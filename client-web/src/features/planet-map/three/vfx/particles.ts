/**
 * GPU 粒子系统（3A 画质 · vfx 分支 · HDR 辉光 + 逐粒子旋转 + 跨帧平滑混合升级）。
 *
 * 设计要点（docs/guide/3A画质.md §2）：
 * - **运动在顶点着色器里按 (t − 发射时刻) 解析计算**：CPU 只在发射时写一次粒子属性，
 *   之后不再逐帧更新缓冲；绘制调用按混合模式固定 2 个（additive / alpha）。
 * - 环形缓冲 + 上限：池满时最旧的槽位被新发射覆盖（不抛错、不增长内存）。
 * - 冻结确定性：时间由场景传入（`?freeze=1` 时传固定相位），随机数全部来自
 *   `common.ts` 的哈希（同 seed 同发射序列），画面是时间的纯函数。
 * - 利用已有 `seed` 属性实现逐粒子确定性 UV 旋转/自旋 + 4 帧图集平滑跨帧混合，
 *   并按 `hdr` 标定粒子自发光能量，让火焰/火花/闪光精准越过 bloom 阈值（1.18）而烟雾绝不误泛光。
 */

import * as THREE from 'three';

import { ATLAS_FRAMES, ATLAS_GRID, atlasTexture, onAtlasReady, type AtlasKind } from './atlas';
import { clamp01, rand, randSigned, smoothstep, type VfxQualitySettings } from './common';

/** 一种粒子外观（决定贴图行、混合模式、尺寸/颜色随寿命的曲线）。 */
export interface ParticleStyle {
  kind: AtlasKind;
  /** 混合模式：additive 用于火/光/火花，alpha 用于烟/尘。 */
  blend: 'additive' | 'alpha';
  /** 初始尺寸（格）。 */
  size: number;
  /** 末尺寸 / 初尺寸。 */
  growth: number;
  /** 初始颜色（线性 RGB，0..1）。 */
  colorFrom: [number, number, number];
  /** 末颜色（线性 RGB，0..1）。 */
  colorTo: [number, number, number];
  /** 初始不透明度。 */
  opacity: number;
  /** 重力（格/秒²，沿表面法线：正值落向地面，负值上飘）。 */
  gravity: number;
  /** 空气阻力（1/秒，速度按 e^{-drag·t} 衰减）。 */
  drag: number;
  /** 速度随机扰动（格/秒，各轴 ±）。 */
  spread: number;
  /** 是否沿表面法线抬升（真 = 相对球面法线，假 = 世界 Y）。 */
  surface: boolean;
  /** HDR 线性亮度倍率（仅 additive 发光类越过 1.18 bloom 阈值；alpha 烟尘恒为 1）。 */
  hdr?: number;
}

/** 一次发射：位置、法线、基准速度与数量。 */
export interface ParticleBurst {
  /** 发射点（world 组局部坐标，球面半径附近）。 */
  position: THREE.Vector3;
  /** 表面法线（单位向量）。 */
  normal: THREE.Vector3;
  /**
   * 平均速度（**格/秒**，沿 normal 与切向）。
   * `ParticleSystem.emit` 是唯一乘格宽的地方（换算成世界单位/秒）；调用方不要再乘一次。
   */
  velocity: THREE.Vector3;
  /** 速度抖动倍率（叠加 style.spread）。 */
  spread?: number;
  /** 发射数量（会乘档位 emissionScale）。 */
  count: number;
  /** 寿命（秒）。 */
  life: number;
  /** 尺寸倍率。 */
  scale?: number;
  /** 随机种子（同一发射点重复触发时用不同种子）。 */
  seed: number;
  /** 色调倍率（RGB，默认 1）。 */
  tint?: [number, number, number];
}

export const MAX_BURSTS_PER_FRAME = 512;

/** 单批（一个混合模式）的 GPU 缓冲与材质。 */
class ParticleBatch {
  readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly geometry: THREE.BufferGeometry;
  private readonly material: THREE.ShaderMaterial;
  private readonly capacity: number;
  /** 环形缓冲写指针：池满时从最旧槽位继续覆盖。 */
  private cursor = 0;
  private time = 0;
  private live = 0;

  constructor(
    capacity: number,
    blend: 'additive' | 'alpha',
    private readonly getTexture: () => THREE.Texture | null,
  ) {
    this.capacity = capacity;
    this.geometry = new THREE.BufferGeometry();
    const emitTime = new Float32Array(capacity).fill(-1e6);
    const birth = new Float32Array(capacity * 3);
    // three 的 Points 以 `position` 作为顶点位置属性（没有时整批被剔除）；它的值不参与
    // 运动计算（着色器用 birth + 解析位移），但必须存在且与 birth 同步，否则视锥剔除/绘制异常。
    const position = new Float32Array(capacity * 3);
    const velocity = new Float32Array(capacity * 3);
    const params = new Float32Array(capacity * 4); // life, size, growth, opacity
    const colorFrom = new Float32Array(capacity * 3);
    const colorTo = new Float32Array(capacity * 3);
    const style = new Float32Array(capacity * 4); // gravity, drag, frameStart, surface
    const frames = new Float32Array(capacity);
    const seed = new Float32Array(capacity);
    // 表面法线：重力沿 -normal（星球表面向下），不能沿世界 Y（行星任意位置的法线都不同）。
    const normals = new Float32Array(capacity * 3);
    for (const [name, array, size] of [
      ['position', position, 3], ['emitTime', emitTime, 1], ['birth', birth, 3], ['velocity', velocity, 3], ['params', params, 4],
      ['colorFrom', colorFrom, 3], ['colorTo', colorTo, 3], ['style', style, 4], ['frames', frames, 1], ['seed', seed, 1],
      ['surfaceNormal', normals, 3],
    ] as const) {
      this.geometry.setAttribute(name, new THREE.BufferAttribute(array, size).setUsage(THREE.DynamicDrawUsage));
    }
    this.geometry.setDrawRange(0, 0);
    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: blend === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending,
      vertexShader: VERTEX_SHADER,
      fragmentShader: FRAGMENT_SHADER,
      uniforms: {
        uTime: { value: 0 },
        uTexture: { value: getTexture() },
        uHasTexture: { value: getTexture() ? 1 : 0 },
        uFadeNear: { value: 2.2 },
        uFadeFar: { value: 90 },
        uGrid: { value: ATLAS_GRID },
        uAdditive: { value: blend === 'additive' ? 1 : 0 },
        // 占位：ParticleSystem.setWorldScale 按「格宽 × 屏幕高度」更新。
        uPixelScale: { value: 650 },
      },
    });
    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = blend === 'additive' ? 16 : 15;
    this.points.name = `vfx-particles-${blend}`;
  }

  /**
   * 写一批粒子（覆盖最旧的槽位）。count 由调用方按档位缩过。
   * 整批一次性写入，属性各标记一次 needsUpdate（一次上传，不逐粒子）。
   */
  emit(burst: ParticleBurst, style: ParticleStyle, count: number, emitTimeOverride?: number, tileSize = 1): number {
    if (count <= 0) return 0;
    const scale = burst.scale ?? 1;
    const spread = (burst.spread ?? 1) * style.spread;
    const emitTime = this.geometry.getAttribute('emitTime') as THREE.BufferAttribute;
    const birth = this.geometry.getAttribute('birth') as THREE.BufferAttribute;
    const positionAttr = this.geometry.getAttribute('position') as THREE.BufferAttribute;
    const velocity = this.geometry.getAttribute('velocity') as THREE.BufferAttribute;
    const params = this.geometry.getAttribute('params') as THREE.BufferAttribute;
    const colorFromAttr = this.geometry.getAttribute('colorFrom') as THREE.BufferAttribute;
    const colorToAttr = this.geometry.getAttribute('colorTo') as THREE.BufferAttribute;
    const styleAttr = this.geometry.getAttribute('style') as THREE.BufferAttribute;
    const frames = this.geometry.getAttribute('frames') as THREE.BufferAttribute;
    const seeds = this.geometry.getAttribute('seed') as THREE.BufferAttribute;
    const normalAttr = this.geometry.getAttribute('surfaceNormal') as THREE.BufferAttribute;
    const tint = burst.tint ?? [1, 1, 1];
    const frame = ATLAS_FRAMES[style.kind];
    // HDR 辉光能量：仅 additive 发光粒子越过 1.18 bloom 阈值，初生炽热、尾段自然冷却。
    const hdrFrom = style.blend === 'additive' ? (style.hdr ?? 1) : 1;
    const hdrTo = style.blend === 'additive' ? Math.max(0.55, hdrFrom * 0.42) : 1;
    for (let i = 0; i < count; i++) {
      const index = this.cursor;
      this.cursor = (this.cursor + 1) % this.capacity;
      const seed = (burst.seed + i * 977) | 0;
      const jitter = Math.sqrt(rand(seed, 1)) * spread;
      const angle = rand(seed, 2) * Math.PI * 2;
      const lift = randSigned(seed, 3) * spread * 0.35;
      const nx = burst.normal.x, ny = burst.normal.y, nz = burst.normal.z;
      const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = Math.abs(nx) < 0.9 ? 0 : 1;
      const tx = ny * 0 - nz * ay, ty = nz * ax - nx * 0, tz = nx * ay - ny * ax;
      const tlen = Math.hypot(tx, ty, tz) || 1;
      const ux = tx / tlen, uy = ty / tlen, uz = tz / tlen;
      const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
      const cx = Math.cos(angle) * jitter, cy = Math.sin(angle) * jitter;
      birth.setXYZ(index,
        burst.position.x + (ux * cx + vx * cy) * 0.12 * tileSize,
        burst.position.y + (uy * cx + vy * cy) * 0.12 * tileSize,
        burst.position.z + (uz * cx + vz * cy) * 0.12 * tileSize);
      positionAttr.setXYZ(index, birth.getX(index), birth.getY(index), birth.getZ(index));
      velocity.setXYZ(index,
        (burst.velocity.x + ux * cx + vx * cy + nx * lift) * tileSize,
        (burst.velocity.y + uy * cx + vy * cy + ny * lift) * tileSize,
        (burst.velocity.z + uz * cx + vz * cy + nz * lift) * tileSize);
      const lifeJitter = 0.8 + rand(seed, 4) * 0.4;
      const sizeJitter = 0.78 + rand(seed, 5) * 0.44;
      emitTime.setX(index, emitTimeOverride ?? this.time);
      params.setXYZW(index, burst.life * lifeJitter, style.size * scale * sizeJitter, style.growth, style.opacity);
      const colorVar = 0.92 + rand(seed, 6) * 0.16;
      colorFromAttr.setXYZ(index,
        style.colorFrom[0] * tint[0] * hdrFrom * colorVar,
        style.colorFrom[1] * tint[1] * hdrFrom * colorVar,
        style.colorFrom[2] * tint[2] * hdrFrom * colorVar);
      colorToAttr.setXYZ(index,
        style.colorTo[0] * tint[0] * hdrTo,
        style.colorTo[1] * tint[1] * hdrTo,
        style.colorTo[2] * tint[2] * hdrTo);
      styleAttr.setXYZW(index, style.gravity * tileSize, style.drag, frame.start, style.surface ? 1 : 0);
      frames.setX(index, frame.count);
      seeds.setX(index, rand(seed, 7));
      normalAttr.setXYZ(index, nx, ny, nz);
    }
    emitTime.needsUpdate = true;
    birth.needsUpdate = true;
    positionAttr.needsUpdate = true;
    velocity.needsUpdate = true;
    params.needsUpdate = true;
    colorFromAttr.needsUpdate = true;
    colorToAttr.needsUpdate = true;
    styleAttr.needsUpdate = true;
    frames.needsUpdate = true;
    seeds.needsUpdate = true;
    normalAttr.needsUpdate = true;
    this.live = Math.min(this.capacity, this.live + count);
    this.geometry.setDrawRange(0, this.live);
    return count;
  }

  /** 推进时间（秒）：只更新 uniform，不动缓冲。 */
  setTime(seconds: number): void {
    this.time = seconds;
    this.material.uniforms.uTime.value = seconds;
  }

  setPixelScale(scale: number): void {
    this.material.uniforms.uPixelScale.value = scale;
  }

  setTexture(texture: THREE.Texture | null): void {
    this.material.uniforms.uTexture.value = texture;
    this.material.uniforms.uHasTexture.value = texture ? 1 : 0;
  }

  /** 相机距离淡出（按相机高度）：近处不糊屏、远处不闪烁。 */
  setFade(near: number, far: number): void {
    this.material.uniforms.uFadeNear.value = near;
    this.material.uniforms.uFadeFar.value = far;
  }

  /** 已写入的槽位数（上限 = 容量；池满后不再增长）。 */
  aliveCount(): number {
    return this.live;
  }

  get capacitySize(): number { return this.capacity; }

  debugInfo(): Record<string, unknown> {
    return {
      capacity: this.capacity, cursor: this.cursor, live: this.live,
      drawRange: this.geometry.drawRange, visible: this.points.visible,
      uTime: this.material.uniforms.uTime.value,
      uHasTexture: this.material.uniforms.uHasTexture.value,
      uPixelScale: this.material.uniforms.uPixelScale.value,
    };
  }

  dispose(): void {
    this.points.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}

const VERTEX_SHADER = /* glsl */ `
  // position 由 three 自动提供（= birth 的副本，只用于顶点数量与包围盒，不参与运动）。
  attribute float emitTime;
  attribute vec3 birth;
  attribute vec3 velocity;
  attribute vec4 params;   // life, size, growth, opacity
  attribute vec3 colorFrom;
  attribute vec3 colorTo;
  attribute vec4 style;    // gravity, drag, frameStart, surface
  attribute float frames;  // 帧数
  attribute float seed;
  attribute vec3 surfaceNormal;

  uniform float uTime;
  uniform float uFadeNear;
  uniform float uFadeFar;
  uniform float uGrid;
  uniform float uPixelScale;

  varying vec3 vColor;
  varying float vAlpha;
  varying vec4 vFrame;   // frame0, frame1, blendFactor, grid
  varying float vAngle;
  varying float vLifeT;

  void main() {
    float age = uTime - emitTime;
    float life = max(params.x, 0.0001);
    float t = age / life;
    if (t < 0.0 || t > 1.0) {
      // 死粒子：推到裁剪外（GPU 侧剔除，不写缓冲）。
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      gl_PointSize = 0.0;
      vAlpha = 0.0;
      vColor = vec3(0.0);
      vFrame = vec4(0.0, 0.0, 0.0, uGrid);
      vAngle = 0.0;
      vLifeT = 0.0;
      return;
    }
    // 解析运动：v(t) = v0·e^{-drag·t}；位移积分后叠加重力。
    float drag = style.y;
    float k = drag > 0.0001 ? (1.0 - exp(-drag * age)) / drag : age;
    vec3 pos = birth + velocity * k;
    // 重力沿表面法线向下（负值 = 向上飘：火焰/烟），不是世界 +Y。
    pos -= surfaceNormal * (0.5 * style.x * age * age);

    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mv;
    float dist = max(-mv.z, 0.001);
    float fade = smoothstep(uFadeNear, uFadeNear + 1.0, dist) * (1.0 - smoothstep(uFadeFar * 0.6, uFadeFar, dist));
    float sizeT = mix(1.0, params.z, pow(t, 0.78));
    gl_PointSize = clamp(params.y * sizeT * uPixelScale / dist, 1.0, 220.0);

    // 颜色曲线：初段保持炽热、后段快速冷却，避免火球中段变成暗泥色。
    vColor = mix(colorFrom, colorTo, smoothstep(0.05, 0.92, t));
    // 淡入淡出：前 12% 快速淡入，后 45% 淡出（与 particleOpacity 测试一致）。
    float fadeIn = smoothstep(0.0, 0.12, t);
    float fadeOut = 1.0 - smoothstep(0.55, 1.0, t);
    vAlpha = params.w * fadeIn * fadeOut * fade;
    vLifeT = t;

    // 确定性逐粒子随机朝向与温和自旋（完全由 seed 与 age 决定，?freeze=1 下像素恒定）。
    float spin = (fract(seed * 17.31) * 2.0 - 1.0) * 1.45;
    vAngle = seed * 6.2831853 + spin * age;

    // 序列帧平滑插值：消除 4 帧图集跳变感。
    float fPos = clamp(t * max(frames - 1.0, 0.0), 0.0, max(frames - 1.0, 0.0));
    float f0 = floor(fPos);
    float f1 = min(f0 + 1.0, max(frames - 1.0, 0.0));
    vFrame = vec4(style.z + f0, style.z + f1, fract(fPos), uGrid);
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uTexture;
  uniform float uHasTexture;
  uniform float uAdditive;
  varying vec3 vColor;
  varying float vAlpha;
  varying vec4 vFrame;   // frame0, frame1, blendFactor, grid
  varying float vAngle;
  varying float vLifeT;

  vec4 sampleCell(float frameIdx, float cols, vec2 localUv) {
    float col = mod(frameIdx, cols);
    float row = floor(frameIdx / cols);
    vec2 uv = (localUv + vec2(col, row)) / cols;
    return texture2D(uTexture, uv);
  }

  void main() {
    if (vAlpha <= 0.001) discard;
    vec2 centered = gl_PointCoord - 0.5;
    float radial = length(centered) * 2.0;
    // 柔边圆窗裁剪：旋转四角绝不越界串格。
    float radialMask = 1.0 - smoothstep(0.84, 1.0, radial);
    if (radialMask <= 0.002) discard;

    float cs = cos(vAngle);
    float sn = sin(vAngle);
    vec2 rotUv = vec2(centered.x * cs - centered.y * sn, centered.x * sn + centered.y * cs) + 0.5;
    vec2 safeUv = clamp(rotUv, 0.02, 0.98);

    vec4 texel;
    if (uHasTexture > 0.5) {
      vec4 t0 = sampleCell(vFrame.x, vFrame.w, safeUv);
      vec4 t1 = sampleCell(vFrame.y, vFrame.w, safeUv);
      texel = mix(t0, t1, vFrame.z);
      texel.a *= radialMask;
    } else {
      float a = pow(max(0.0, 1.0 - radial), 2.0);
      texel = vec4(1.0, 1.0, 1.0, a);
    }

    vec3 rgb = vColor * texel.rgb;
    if (uAdditive > 0.5) {
      // 发光粒子白热核增益：初段中心轻微白炽化，外缘保持饱和色相（精准触发选择性 bloom）。
      float hotCore = exp(-radial * radial * 5.2) * (1.0 - vLifeT * 0.72);
      float lum = max(max(vColor.r, vColor.g), vColor.b);
      rgb += vec3(1.0, 0.97, 0.92) * (hotCore * max(0.0, lum - 1.1) * 0.28 * texel.a);
    }
    gl_FragColor = vec4(rgb, texel.a * vAlpha);
    if (gl_FragColor.a <= 0.002) discard;
  }
`;

/**
 * 粒子系统：两批（additive / alpha）+ 全局环形缓冲。
 *
 * 用法：`emit(style, burst)` 写入；每帧 `setTime(t)`；相机高度变化时 `setCamera(height)`。
 * 冻结时调用方传固定时间（如 0.6s），画面静止且确定。
 */
export class ParticleSystem {
  readonly group = new THREE.Group();
  private readonly additive: ParticleBatch;
  private readonly alpha: ParticleBatch;
  private readonly settings: VfxQualitySettings;
  private readonly unsubscribeAtlas: () => void;
  private time = 0;
  private pending = 0;
  private frozen: boolean;
  private tileSize = 1;

  constructor(parent: THREE.Object3D, settings: VfxQualitySettings, frozen = false) {
    this.settings = settings;
    this.frozen = frozen;
    this.group.name = 'vfx-particles';
    const addCap = Math.max(64, Math.floor(settings.particleLimit * 0.6));
    const alphaCap = Math.max(64, settings.particleLimit - addCap);
    this.additive = new ParticleBatch(addCap, 'additive', atlasTexture);
    this.alpha = new ParticleBatch(alphaCap, 'alpha', atlasTexture);
    this.group.add(this.additive.points, this.alpha.points);
    parent.add(this.group);
    this.unsubscribeAtlas = onAtlasReady((texture) => {
      this.additive.setTexture(texture);
      this.alpha.setTexture(texture);
    });
  }

  /**
   * 发射一批粒子。超过单帧发射预算（`MAX_BURSTS_PER_FRAME`）的批次静默丢弃（不抛错、不掉帧）。
   * 发射数量按档位 `emissionScale` 缩放，至少 1 颗（只要传入 `count > 0`）。
   */
  emit(style: ParticleStyle, burst: ParticleBurst, at?: number): number {
    if (burst.count <= 0) return 0;
    if (!this.frozen && at === undefined) {
      if (this.pending >= MAX_BURSTS_PER_FRAME) return 0;
      this.pending += 1;
    }
    const batch = style.blend === 'additive' ? this.additive : this.alpha;
    const count = Math.max(1, Math.round(burst.count * this.settings.emissionScale));
    const emitTime = at ?? (this.frozen ? this.time - burst.life * 0.35 : this.time);
    return batch.emit(burst, style, count, emitTime, this.tileSize);
  }

  /** 冻结开关（场景构造时传入；夹具注入时也用它）。 */
  setFrozen(frozen: boolean): void { this.frozen = frozen; }

  /**
   * 世界尺度：`pixelScale` = 「1 格在屏幕 1 世界距离处的像素数」（`tileSize × screenHeight / (2·tan(fov/2))`），
   * `tileSize` = 1 格的世界长度。每次 resize 或行星面数变化时由场景更新。
   */
  setWorldScale(pixelScale: number, tileSize: number): void {
    this.tileSize = Math.max(1e-4, tileSize);
    const value = Math.max(1, pixelScale);
    this.additive.setPixelScale(value);
    this.alpha.setPixelScale(value);
  }

  /** 每帧推进统一时钟（秒）并清空本帧发射计数。 */
  setTime(seconds: number): void {
    this.time = seconds;
    this.pending = 0;
    this.additive.setTime(seconds);
    this.alpha.setTime(seconds);
  }

  /** 相机高度淡出。 */
  setCamera(height: number): void {
    const near = Math.max(0.4, height * 0.02);
    const far = Math.max(180, height * 6);
    this.additive.setFade(near, far);
    this.alpha.setFade(near, far);
  }

  /** 存活粒子数（测试/诊断）。 */
  counts(): { additive: number; alpha: number; total: number } {
    const a = this.additive.aliveCount(), b = this.alpha.aliveCount();
    return { additive: a, alpha: b, total: a + b };
  }

  debugInfo(): { additive: Record<string, unknown>; alpha: Record<string, unknown> } {
    return { additive: this.additive.debugInfo(), alpha: this.alpha.debugInfo() };
  }

  /** 当前时间（秒，冻结下由调用方固定）。 */
  get currentTime(): number { return this.time; }

  dispose(): void {
    this.unsubscribeAtlas();
    this.additive.dispose();
    this.alpha.dispose();
    this.group.removeFromParent();
  }
}

/** 常用样式（线性 RGB + HDR 标定，与 EMISSIVE_TIERS 对齐：暖白火/金火花/冷青己方）。 */
export const PARTICLE_STYLES = {
  /** 火焰：白热 → 熔橙红，越过 bloom 阈值（hdr=2.6），上飘扩散。 */
  fire: {
    kind: 'fire', blend: 'additive', size: 0.28, growth: 2.35, colorFrom: [1, 0.93, 0.7], colorTo: [0.98, 0.28, 0.05],
    opacity: 0.58, gravity: -0.55, drag: 2.1, spread: 0.28, surface: true, hdr: 2.6,
  } satisfies ParticleStyle,
  /** 烟：深灰 → 浅灰，缓慢上升并扩散（alpha 混合，不进 bloom）。 */
  smoke: {
    kind: 'smoke', blend: 'alpha', size: 0.55, growth: 3.0, colorFrom: [0.28, 0.28, 0.3], colorTo: [0.64, 0.66, 0.68],
    opacity: 0.5, gravity: -0.55, drag: 0.9, spread: 0.35, surface: true, hdr: 1,
  } satisfies ParticleStyle,
  /** 白色蒸汽：比烟更亮、更快消散（alpha 混合，不进 bloom）。 */
  steam: {
    kind: 'smoke', blend: 'alpha', size: 0.24, growth: 2.8, colorFrom: [0.72, 0.78, 0.82], colorTo: [0.9, 0.93, 0.95],
    opacity: 0.3, gravity: -1.1, drag: 1.4, spread: 0.3, surface: true, hdr: 1,
  } satisfies ParticleStyle,
  /** 火花：细长炽热条，弹跳感（重力下坠 + 高 HDR 触发清脆星芒辉光）。 */
  spark: {
    kind: 'spark', blend: 'additive', size: 0.32, growth: 0.45, colorFrom: [1, 0.92, 0.62], colorTo: [1, 0.34, 0.06],
    opacity: 0.95, gravity: 3.2, drag: 0.55, spread: 1.1, surface: true, hdr: 4.2,
  } satisfies ParticleStyle,
  /** 焊花：冷白偏青（装配台焊接，Rec.709 青色补偿）。 */
  weld: {
    kind: 'spark', blend: 'additive', size: 0.19, growth: 0.48, colorFrom: [0.92, 0.99, 1], colorTo: [0.36, 0.88, 1],
    opacity: 0.92, gravity: 2.4, drag: 1.2, spread: 0.8, surface: true, hdr: 3.4,
  } satisfies ParticleStyle,
  /** 尘土：采矿机扬尘（alpha，不进 bloom）。 */
  dust: {
    kind: 'smoke', blend: 'alpha', size: 0.2, growth: 2.4, colorFrom: [0.44, 0.4, 0.33], colorTo: [0.62, 0.58, 0.5],
    opacity: 0.34, gravity: -0.5, drag: 1.6, spread: 0.4, surface: true, hdr: 1,
  } satisfies ParticleStyle,
  /** 碎屑：小而硬的颗粒，抛物线飞出，带微弱热金属反光。 */
  debris: {
    kind: 'spark', blend: 'additive', size: 0.16, growth: 0.85, colorFrom: [0.85, 0.74, 0.58], colorTo: [0.42, 0.3, 0.22],
    opacity: 0.82, gravity: -5.5, drag: 0.35, spread: 1.6, surface: true, hdr: 1.45,
  } satisfies ParticleStyle,
  /** 全息光粒：缓慢上升的青色光点（研究站/护盾散点）。 */
  holo: {
    kind: 'glow', blend: 'additive', size: 0.13, growth: 0.72, colorFrom: [0.42, 0.94, 1], colorTo: [0.16, 0.55, 0.98],
    opacity: 0.8, gravity: -0.55, drag: 1.6, spread: 0.16, surface: true, hdr: 2.6,
  } satisfies ParticleStyle,
  /** 瞬态核心闪光：爆炸/枪口白炽高能闪光，精准驱动 HDR 辉光。 */
  flash: {
    kind: 'glow', blend: 'additive', size: 0.42, growth: 1.65, colorFrom: [1, 0.96, 0.82], colorTo: [1, 0.46, 0.12],
    opacity: 0.68, gravity: 0, drag: 3.5, spread: 0.1, surface: true, hdr: 5.4,
  } satisfies ParticleStyle,
} as const;

/** 供测试使用：把 age 映射到不透明度（与 shader 同一条曲线）。 */
export function particleOpacity(t: number): number {
  return clamp01(smoothstep(0, 0.12, t) * (1 - smoothstep(0.55, 1, t)));
}

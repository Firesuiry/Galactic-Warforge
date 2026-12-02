/**
 * GPU 粒子系统（Round 2 巨型工厂升级：帧末合并上传 + 行星风场烟柱弯曲 + 精雕工业 HDR 标定）。
 *
 * 设计要点（docs/guide/3A画质.md §2）：
 * - **运动在顶点着色器里按 (t − 发射时刻) 解析计算**：CPU 只在发射时写一次粒子属性，
 *   之后不再逐帧更新缓冲；绘制调用按混合模式固定 2 个（additive / alpha）。
 * - **帧末合并 GPU 上传（`flush()` / `endFrame()`）**：单帧内即使发射数百批粒子，
 *   11 条 BufferAttribute 也只在帧末统一标记一次 `needsUpdate = true`，消除每批重复上传开销。
 * - **行星风场切面夹带（Stokes entrainment）**：浮力烟雾/蒸汽从烟囱口竖直喷出，随升空平滑顺风弯曲
 *   并叠加确定性涡旋摆动，与云影风向严格一致。
 * - 环形缓冲 + 上限：池满时最旧的槽位被新发射覆盖（不抛错、不增长内存）。
 * - 冻结确定性：时间由场景传入（`?freeze=1` 时传固定相位），随机数全部来自
 *   `common.ts` 的哈希（同 seed 同发射序列），画面是时间的纯函数。
 */

import * as THREE from 'three';

import { ATLAS_FRAMES, ATLAS_GRID, atlasTexture, onAtlasReady, type AtlasKind } from './atlas';
import { clamp01, PLANETARY_WIND, rand, randSigned, smoothstep, VFX_HDR, type VfxQualitySettings } from './common';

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
  /** HDR 线性亮度倍率（仅 additive 发光类越过 1.20 bloom 阈值；alpha 烟尘恒为 1）。 */
  hdr?: number;
  /** 行星风场夹带系数（0 = 不受风，1 = 完整顺风弯曲烟柱）。 */
  wind?: number;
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
  private readonly attributes: THREE.BufferAttribute[];
  private readonly emitTimeAttr: THREE.BufferAttribute;
  private readonly birthAttr: THREE.BufferAttribute;
  private readonly positionAttr: THREE.BufferAttribute;
  private readonly velocityAttr: THREE.BufferAttribute;
  private readonly paramsAttr: THREE.BufferAttribute;
  private readonly colorFromAttr: THREE.BufferAttribute;
  private readonly colorToAttr: THREE.BufferAttribute;
  private readonly styleAttr: THREE.BufferAttribute;
  private readonly framesAttr: THREE.BufferAttribute;
  private readonly seedsAttr: THREE.BufferAttribute;
  private readonly normalAttr: THREE.BufferAttribute;
  /** 环形缓冲写指针：池满时从最旧槽位继续覆盖。 */
  private cursor = 0;
  private time = 0;
  private live = 0;
  /** 合并上传脏标记：单帧多次 emit 只置脏，帧末 flush() 统一标记一次 needsUpdate。 */
  private dirty = false;
  private flushCount = 0;

  constructor(
    capacity: number,
    blend: 'additive' | 'alpha',
    getTexture: () => THREE.Texture | null,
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
    const style = new Float32Array(capacity * 4); // gravity, drag, frameStart, windFactor
    const frames = new Float32Array(capacity);
    const seed = new Float32Array(capacity);
    // 表面法线：重力沿 -normal（星球表面向下），不能沿世界 Y（行星任意位置的法线都不同）。
    const normals = new Float32Array(capacity * 3);
    this.positionAttr = new THREE.BufferAttribute(position, 3).setUsage(THREE.DynamicDrawUsage);
    this.emitTimeAttr = new THREE.BufferAttribute(emitTime, 1).setUsage(THREE.DynamicDrawUsage);
    this.birthAttr = new THREE.BufferAttribute(birth, 3).setUsage(THREE.DynamicDrawUsage);
    this.velocityAttr = new THREE.BufferAttribute(velocity, 3).setUsage(THREE.DynamicDrawUsage);
    this.paramsAttr = new THREE.BufferAttribute(params, 4).setUsage(THREE.DynamicDrawUsage);
    this.colorFromAttr = new THREE.BufferAttribute(colorFrom, 3).setUsage(THREE.DynamicDrawUsage);
    this.colorToAttr = new THREE.BufferAttribute(colorTo, 3).setUsage(THREE.DynamicDrawUsage);
    this.styleAttr = new THREE.BufferAttribute(style, 4).setUsage(THREE.DynamicDrawUsage);
    this.framesAttr = new THREE.BufferAttribute(frames, 1).setUsage(THREE.DynamicDrawUsage);
    this.seedsAttr = new THREE.BufferAttribute(seed, 1).setUsage(THREE.DynamicDrawUsage);
    this.normalAttr = new THREE.BufferAttribute(normals, 3).setUsage(THREE.DynamicDrawUsage);
    const entries: [string, THREE.BufferAttribute][] = [
      ['position', this.positionAttr],
      ['emitTime', this.emitTimeAttr],
      ['birth', this.birthAttr],
      ['velocity', this.velocityAttr],
      ['params', this.paramsAttr],
      ['colorFrom', this.colorFromAttr],
      ['colorTo', this.colorToAttr],
      ['style', this.styleAttr],
      ['frames', this.framesAttr],
      ['seed', this.seedsAttr],
      ['surfaceNormal', this.normalAttr],
    ];
    this.attributes = entries.map(([name, attr]) => {
      this.geometry.setAttribute(name, attr);
      return attr;
    });
    this.geometry.setDrawRange(0, 0);
    const windDir = new THREE.Vector3(
      PLANETARY_WIND.objectDirection[0],
      PLANETARY_WIND.objectDirection[1],
      PLANETARY_WIND.objectDirection[2],
    ).normalize();
    this.material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      depthTest: true,
      // additive 发光粒子绝不吃大气雾（防止远景火花/焊花被雾洗白或暗化）。
      fog: false,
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
        uTileSize: { value: 1 },
        uWindObject: { value: windDir },
        uWindSpeed: { value: PLANETARY_WIND.plumeSpeedTilesPerSec },
      },
    });
    this.points = new THREE.Points(this.geometry, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = blend === 'additive' ? 16 : 15;
    this.points.name = `vfx-particles-${blend}`;
  }

  /**
   * 写一批粒子（覆盖最旧的槽位）。count 由调用方按档位缩过。
   * 只写 CPU 缓冲并置脏；GPU `needsUpdate` 由每帧一次 `flush()` 统一提交。
   */
  emit(burst: ParticleBurst, style: ParticleStyle, count: number, emitTimeOverride?: number, tileSize = 1): number {
    if (count <= 0) return 0;
    const scale = burst.scale ?? 1;
    const spread = (burst.spread ?? 1) * style.spread;
    const tint = burst.tint ?? [1, 1, 1];
    const frame = ATLAS_FRAMES[style.kind];
    const windFactor = style.wind ?? 0;
    // HDR 辉光能量：仅 additive 发光粒子越过 1.20 bloom 阈值，初生炽热、尾段自然冷却。
    const hdrFrom = style.blend === 'additive' ? (style.hdr ?? 1) : 1;
    const hdrTo = style.blend === 'additive' ? Math.max(0.5, hdrFrom * 0.4) : 1;
    const nx = burst.normal.x;
    const ny = burst.normal.y;
    const nz = burst.normal.z;
    const ax = Math.abs(nx) < 0.9 ? 1 : 0;
    const ay = Math.abs(nx) < 0.9 ? 0 : 1;
    const tx = -nz * ay;
    const ty = nz * ax;
    const tz = nx * ay - ny * ax;
    const tlen = Math.hypot(tx, ty, tz) || 1;
    const ux = tx / tlen;
    const uy = ty / tlen;
    const uz = tz / tlen;
    const vx = ny * uz - nz * uy;
    const vy = nz * ux - nx * uz;
    const vz = nx * uy - ny * ux;
    const emittedAt = emitTimeOverride ?? this.time;

    for (let i = 0; i < count; i++) {
      const index = this.cursor;
      this.cursor = (this.cursor + 1) % this.capacity;
      const seed = (burst.seed + i * 977) | 0;
      const jitter = Math.sqrt(rand(seed, 1)) * spread;
      const angle = rand(seed, 2) * Math.PI * 2;
      const lift = randSigned(seed, 3) * spread * 0.35;
      const cx = Math.cos(angle) * jitter;
      const cy = Math.sin(angle) * jitter;
      const bx = burst.position.x + (ux * cx + vx * cy) * 0.12 * tileSize;
      const by = burst.position.y + (uy * cx + vy * cy) * 0.12 * tileSize;
      const bz = burst.position.z + (uz * cx + vz * cy) * 0.12 * tileSize;
      this.birthAttr.setXYZ(index, bx, by, bz);
      this.positionAttr.setXYZ(index, bx, by, bz);
      this.velocityAttr.setXYZ(
        index,
        (burst.velocity.x + ux * cx + vx * cy + nx * lift) * tileSize,
        (burst.velocity.y + uy * cx + vy * cy + ny * lift) * tileSize,
        (burst.velocity.z + uz * cx + vz * cy + nz * lift) * tileSize,
      );
      const lifeJitter = 0.8 + rand(seed, 4) * 0.4;
      const sizeJitter = 0.78 + rand(seed, 5) * 0.44;
      this.emitTimeAttr.setX(index, emittedAt);
      this.paramsAttr.setXYZW(index, burst.life * lifeJitter, style.size * scale * sizeJitter, style.growth, style.opacity);
      const colorVar = 0.92 + rand(seed, 6) * 0.16;
      this.colorFromAttr.setXYZ(
        index,
        style.colorFrom[0] * tint[0] * hdrFrom * colorVar,
        style.colorFrom[1] * tint[1] * hdrFrom * colorVar,
        style.colorFrom[2] * tint[2] * hdrFrom * colorVar,
      );
      this.colorToAttr.setXYZ(
        index,
        style.colorTo[0] * tint[0] * hdrTo,
        style.colorTo[1] * tint[1] * hdrTo,
        style.colorTo[2] * tint[2] * hdrTo,
      );
      this.styleAttr.setXYZW(index, style.gravity * tileSize, style.drag, frame.start, windFactor);
      this.framesAttr.setX(index, frame.count);
      this.seedsAttr.setX(index, rand(seed, 7));
      this.normalAttr.setXYZ(index, nx, ny, nz);
    }
    this.dirty = true;
    this.live = Math.min(this.capacity, this.live + count);
    this.geometry.setDrawRange(0, this.live);
    return count;
  }

  /** 每帧合并上传：本帧有任何写入才统一标记一次 `needsUpdate = true`。 */
  flush(): boolean {
    if (!this.dirty) return false;
    for (let i = 0; i < this.attributes.length; i++) {
      this.attributes[i].needsUpdate = true;
    }
    this.dirty = false;
    this.flushCount += 1;
    return true;
  }

  /** 清空粒子槽位（用于冻结模式重定位相机后干净预发射，防止旧视角残留污染环形缓冲）。 */
  reset(): void {
    (this.emitTimeAttr.array as Float32Array).fill(-1e6);
    this.cursor = 0;
    this.live = 0;
    this.geometry.setDrawRange(0, 0);
    this.dirty = true;
  }

  /** 推进时间（秒）：只更新 uniform，不动缓冲。 */
  setTime(seconds: number): void {
    this.time = seconds;
    this.material.uniforms.uTime.value = seconds;
  }

  setWorldScale(pixelScale: number, tileSize: number, windSpeedTilesPerSec: number): void {
    this.material.uniforms.uPixelScale.value = pixelScale;
    this.material.uniforms.uTileSize.value = tileSize;
    this.material.uniforms.uWindSpeed.value = tileSize * windSpeedTilesPerSec;
  }

  setWind(direction: readonly [number, number, number], speedTilesPerSec: number, tileSize: number): void {
    (this.material.uniforms.uWindObject.value as THREE.Vector3)
      .set(direction[0], direction[1], direction[2])
      .normalize();
    this.material.uniforms.uWindSpeed.value = tileSize * speedTilesPerSec;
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

  get isDirty(): boolean { return this.dirty; }

  debugInfo(): Record<string, unknown> {
    return {
      capacity: this.capacity,
      cursor: this.cursor,
      live: this.live,
      flushes: this.flushCount,
      dirty: this.dirty,
      drawRange: this.geometry.drawRange,
      visible: this.points.visible,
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
  attribute vec4 style;    // gravity, drag, frameStart, windFactor
  attribute float frames;  // 帧数
  attribute float seed;
  attribute vec3 surfaceNormal;

  uniform float uTime;
  uniform float uFadeNear;
  uniform float uFadeFar;
  uniform float uGrid;
  uniform float uPixelScale;
  uniform float uTileSize;
  uniform vec3 uWindObject;
  uniform float uWindSpeed;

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
    // 重力沿表面法线向下（正值下坠：火花/碎屑；负值上飘：烟/蒸汽/火焰），不是世界 +Y。
    pos -= surfaceNormal * (0.5 * style.x * age * age);

    // 行星风场夹带：烟/蒸汽从烟囱口竖直喷出，随 age 增长按 Stokes 曲线平滑弯向下风向并带柔和涡旋。
    float windFactor = style.w;
    if (windFactor > 0.001 && uWindSpeed > 0.00001) {
      vec3 windTan = uWindObject - surfaceNormal * dot(uWindObject, surfaceNormal);
      float windLen = length(windTan);
      vec3 windDir = windLen > 0.001
        ? (windTan / windLen)
        : normalize(cross(vec3(0.0, 1.0, 0.0), surfaceNormal) + vec3(0.0001, 0.0, 0.0));
      float entrain = age - (1.0 - exp(-1.55 * age)) / 1.55;
      float drift = uWindSpeed * windFactor * entrain * 1.6;
      vec3 perp = normalize(cross(surfaceNormal, windDir));
      float eddy = sin(age * 2.15 + seed * 6.2831853) * 0.24 * uTileSize * windFactor * smoothstep(0.18, 1.4, age);
      pos += windDir * drift + perp * eddy;
    }

    vec4 mv = modelViewMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * mv;
    float dist = max(-mv.z, 0.001);
    float fade = smoothstep(uFadeNear, uFadeNear + 1.0, dist) * (1.0 - smoothstep(uFadeFar * 0.65, uFadeFar, dist));
    float sizeT = mix(1.0, params.z, pow(t, 0.78));
    gl_PointSize = clamp(params.y * sizeT * uPixelScale / dist, 1.0, 180.0);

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
      float hotCore = exp(-radial * radial * 5.6) * (1.0 - vLifeT * 0.72);
      float lum = max(max(vColor.r, vColor.g), vColor.b);
      rgb += vec3(1.0, 0.97, 0.92) * (hotCore * max(0.0, lum - 1.15) * 0.24 * texel.a);
    }
    gl_FragColor = vec4(rgb, texel.a * vAlpha);
    if (gl_FragColor.a <= 0.002) discard;
  }
`;

/**
 * 粒子系统：两批（additive / alpha）+ 全局环形缓冲 + 帧末合并 GPU 上传。
 *
 * 用法：`emit(style, burst)` 写入；每帧 `setTime(t)`、更新发射器后调一次 `flush()` / `endFrame()`；
 * 相机高度变化时 `setCamera(height)`。冻结时调用方传固定时间，画面静止且确定。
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
  private windSpeedTilesPerSec: number = PLANETARY_WIND.plumeSpeedTilesPerSec;

  constructor(parent: THREE.Object3D, settings: VfxQualitySettings, frozen = false) {
    this.settings = settings;
    this.frozen = frozen;
    this.group.name = 'vfx-particles';
    // 工业烟雾/蒸汽占比更高：55% additive / 45% alpha，保证烟柱与火花双池均衡。
    const addCap = Math.max(64, Math.floor(settings.particleLimit * 0.55));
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

  /** 帧末合并提交：本帧所有 `emit()` 写入统一做一次 GPU `needsUpdate` 上传。 */
  flush(): boolean {
    const a = this.additive.flush();
    const b = this.alpha.flush();
    return a || b;
  }

  /** `flush()` 语义别名（对应帧末调用习惯）。 */
  endFrame(): boolean {
    return this.flush();
  }

  /** 清空双池缓冲（冻结下切换聚焦或重建活动源时避免旧粒子残留）。 */
  reset(): void {
    this.additive.reset();
    this.alpha.reset();
    this.pending = 0;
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
    this.additive.setWorldScale(value, this.tileSize, this.windSpeedTilesPerSec);
    this.alpha.setWorldScale(value, this.tileSize, this.windSpeedTilesPerSec);
  }

  /** 同步行星风向与烟柱风速（与 `clouds.ts` 的 `PLANETARY_WIND` 保持同向同频）。 */
  setWind(direction: readonly [number, number, number], speedTilesPerSec: number): void {
    this.windSpeedTilesPerSec = Math.max(0, speedTilesPerSec);
    this.additive.setWind(direction, this.windSpeedTilesPerSec, this.tileSize);
    this.alpha.setWind(direction, this.windSpeedTilesPerSec, this.tileSize);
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
    const far = Math.max(220, height * 7.5);
    this.additive.setFade(near, far);
    this.alpha.setFade(near, far);
  }

  /** 存活粒子数与总容量（测试/诊断）。 */
  counts(): { additive: number; alpha: number; total: number; capacity: number } {
    const a = this.additive.aliveCount();
    const b = this.alpha.aliveCount();
    return {
      additive: a,
      alpha: b,
      total: a + b,
      capacity: this.additive.capacitySize + this.alpha.capacitySize,
    };
  }

  /** 粒子池容量。 */
  get capacity(): number {
    return this.additive.capacitySize + this.alpha.capacitySize;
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

/** 常用样式（线性 RGB + HDR 标定，与 EMISSIVE_TIERS 对齐：紧致熔炉余烬 + 顺风弯曲烟柱 + 清脆焊花）。 */
export const PARTICLE_STYLES = {
  /** 熔炉口炽焰余烬：紧致克制（绝不糊成大橙球），仅炉口微光越过 bloom 阈值。 */
  fire: {
    kind: 'fire', blend: 'additive', size: 0.16, growth: 1.28, colorFrom: [1, 0.88, 0.56], colorTo: [0.95, 0.24, 0.04],
    opacity: 0.44, gravity: -0.48, drag: 2.7, spread: 0.14, surface: true, hdr: 2.15, wind: 0.22,
  } satisfies ParticleStyle,
  /** 工业排烟：深灰岩/暖煤烟，细长顺风弯曲飘散（alpha 混合，绝不进 bloom）。 */
  smoke: {
    kind: 'smoke', blend: 'alpha', size: 0.30, growth: 2.45, colorFrom: [0.24, 0.26, 0.30], colorTo: [0.54, 0.57, 0.62],
    opacity: 0.44, gravity: -0.78, drag: 1.15, spread: 0.18, surface: true, hdr: 1, wind: 1.0,
  } satisfies ParticleStyle,
  /** 化工/炼油冷白蒸汽：轻盈顺风飘散（alpha 混合，不进 bloom）。 */
  steam: {
    kind: 'smoke', blend: 'alpha', size: 0.22, growth: 2.45, colorFrom: [0.76, 0.84, 0.90], colorTo: [0.92, 0.95, 0.98],
    opacity: 0.34, gravity: -0.95, drag: 1.35, spread: 0.20, surface: true, hdr: 1, wind: 1.08,
  } satisfies ParticleStyle,
  /** 熔炉火星：细小炽热颗粒，重力抛物线下坠，对齐 machinery 档位。 */
  spark: {
    kind: 'spark', blend: 'additive', size: 0.16, growth: 0.38, colorFrom: [1, 0.90, 0.56], colorTo: [0.98, 0.32, 0.06],
    opacity: 0.92, gravity: 3.4, drag: 0.65, spread: 0.88, surface: true, hdr: VFX_HDR.machinery, wind: 0.14,
  } satisfies ParticleStyle,
  /** 装配台微焊花：清脆青白/琥珀电弧点，短促利落。 */
  weld: {
    kind: 'spark', blend: 'additive', size: 0.14, growth: 0.42, colorFrom: [0.88, 0.98, 1], colorTo: [0.32, 0.84, 1],
    opacity: 0.90, gravity: 2.8, drag: 1.15, spread: 0.72, surface: true, hdr: VFX_HDR.machinery, wind: 0.08,
  } satisfies ParticleStyle,
  /** 分拣器电磁夹微闪：抓放瞬间清脆的青/琥珀火花。 */
  clamp: {
    kind: 'spark', blend: 'additive', size: 0.11, growth: 0.36, colorFrom: [0.92, 0.98, 1], colorTo: [0.36, 0.88, 1],
    opacity: 0.84, gravity: 1.8, drag: 1.8, spread: 0.45, surface: true, hdr: 1.85, wind: 0.05,
  } satisfies ParticleStyle,
  /** 采矿扬尘：暖矿石粉尘，贴地顺风扩散（alpha，不进 bloom）。 */
  dust: {
    kind: 'smoke', blend: 'alpha', size: 0.22, growth: 2.15, colorFrom: [0.45, 0.40, 0.33], colorTo: [0.64, 0.59, 0.51],
    opacity: 0.34, gravity: -0.32, drag: 1.75, spread: 0.32, surface: true, hdr: 1, wind: 0.75,
  } satisfies ParticleStyle,
  /** 碎屑：正重力抛物线下坠（修复原先 -5.5 反向倒飞 Bug），微弱热金属反光。 */
  debris: {
    kind: 'spark', blend: 'additive', size: 0.14, growth: 0.75, colorFrom: [0.88, 0.76, 0.58], colorTo: [0.46, 0.32, 0.22],
    opacity: 0.82, gravity: 5.5, drag: 0.35, spread: 1.35, surface: true, hdr: VFX_HDR.beacon, wind: 0.04,
  } satisfies ParticleStyle,
  /** 全息数据光粒：研究站顶冠缓升的棱镜微光点（克制不泛滥）。 */
  holo: {
    kind: 'glow', blend: 'additive', size: 0.11, growth: 0.65, colorFrom: [0.44, 0.94, 1], colorTo: [0.22, 0.60, 0.98],
    opacity: 0.76, gravity: -0.52, drag: 1.5, spread: 0.14, surface: true, hdr: 1.85, wind: 0.15,
  } satisfies ParticleStyle,
  /** 瞬态核心闪光：爆炸/枪口白炽高能闪光，精准驱动 HDR 辉光（weapon 档）。 */
  flash: {
    kind: 'glow', blend: 'additive', size: 0.40, growth: 1.6, colorFrom: [1, 0.96, 0.82], colorTo: [1, 0.46, 0.12],
    opacity: 0.68, gravity: 0, drag: 3.5, spread: 0.1, surface: true, hdr: VFX_HDR.weapon, wind: 0,
  } satisfies ParticleStyle,
} as const;

/** 供测试使用：把 age 映射到不透明度（与 shader 同一条曲线）。 */
export function particleOpacity(t: number): number {
  return clamp01(smoothstep(0, 0.12, t) * (1 - smoothstep(0.55, 1, t)));
}

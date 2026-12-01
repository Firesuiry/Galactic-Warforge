/**
 * 战斗视觉层：把 `combat-vfx-specs` 的指令落成 Three 对象（AAA 着色器升级版）。
 *
 * 组成：
 * - 粒子：交给共享的 `ParticleSystem`（火焰/烟/火花/闪光/碎屑）；
 * - HDR 曳光光束：自定义 plasma/laser 着色器（白炽轴核 + 能量鞘 + 沿程推进脉冲 + 柔边收尖）；
 * - 地面焦痕：256×256 放射冲击焦坑贴图 + 初段熔岩余烬冷却着色器；
 * - 冲击波：高压锋面着色器（炽亮前沿 + 柔和热浪尾迹 + 微弱角向湍流）；
 * - 护盾命中：每实例独立材质（修复共享材质串扰 bug）的 3D 六边形能量网格菲涅尔护盾 + 冲击波纹；
 * - 碎片：暗色带微弱余热边缘的金属碎块抛物线飞出；
 * - 点光源：池化（上限由档位决定，low 档 0 个）。
 */

import * as THREE from 'three';

import { clamp01, rand, randSigned, VFX_HDR } from './common';
import { ParticleSystem } from './particles';
import {
  wreckSmoke,
  type CombatVfxSpecs, type VfxBurst, type VfxDebris, type VfxDecal, type VfxLight,
  type VfxShield, type VfxShockwave, type VfxTracer, type VfxWreck,
} from './combat-vfx-specs';

export const COMBAT_VFX_LIMITS = {
  tracers: 48,
  shockwaves: 16,
  lights: 4,
  debris: 96,
  shields: 12,
  wrecks: 10,
} as const;

/** 残骸冒烟的发射间隔（秒）：同一具残骸 0.45s 冒一次，共 4.2s。 */
export const WRECK_SMOKE_INTERVAL = 0.45;

/** 冲击波锋面 HDR 亮度增益（对齐 UnrealBloomPass threshold=1.18 与 weapon 档位）。 */
export const SHOCKWAVE_GAIN = 4.6;

/** 曳光宽度：远景（相机高度 > `TRACER_PIXEL_FLOOR_ALTITUDE`）不再加宽，按像素下限保持。 */
export const TRACER_WIDTH_TILES = 0.2;
export const TRACER_PIXEL_FLOOR_ALTITUDE = 20;
export const TRACER_MIN_PIXELS = 1.5;

/** 把 VfxBurst 的 at/normal/velocity 换算成粒子系统需要的 Vector3。 */
function burstFrom(spec: VfxBurst) {
  return {
    position: new THREE.Vector3(spec.at.x, spec.at.y, spec.at.z),
    normal: new THREE.Vector3(spec.normal.x, spec.normal.y, spec.normal.z),
    velocity: new THREE.Vector3(spec.velocity.x, spec.velocity.y, spec.velocity.z),
    count: spec.count,
    life: spec.life,
    scale: spec.scale,
    spread: spec.spread,
    seed: spec.seed,
    tint: spec.tint,
  };
}

interface Timed { elapsed: number; duration: number }
interface TracerFx extends Timed {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  from: THREE.Vector3;
  to: THREE.Vector3;
  width: number;
  direction: THREE.Vector3;
}
interface DecalFx extends Timed { mesh: THREE.Mesh; material: THREE.ShaderMaterial; size: number; opacity: number }
interface ShockwaveFx extends Timed { mesh: THREE.Mesh; material: THREE.ShaderMaterial; size: number }
interface LightFx extends Timed { light: THREE.PointLight; base: number; active: boolean }
interface DebrisFx { mesh: THREE.Mesh; elapsed: number; duration: number; origin: THREE.Vector3; velocity: THREE.Vector3; normal: THREE.Vector3; spin: THREE.Vector3; size: number }
interface DelayedBurst { burst: VfxBurst; remaining: number }
interface ShieldFx extends Timed { mesh: THREE.Mesh; material: THREE.ShaderMaterial; size: number }
interface WreckFx extends Timed { at: THREE.Vector3; normal: THREE.Vector3; seed: number; next: number }

const Z_AXIS = new THREE.Vector3(0, 0, 1);
const Y_AXIS = new THREE.Vector3(0, 1, 0);

/**
 * 战斗视觉层：粒子 + HDR 曳光 + 焦痕余烬 + 冲击波 + 六边形护盾 + 点光源。
 * 挂到 world 组（随星球旋转），`update(dt, time)` 每帧推进。
 */
export class CombatVfx {
  readonly group = new THREE.Group();
  private readonly particles: ParticleSystem;
  private readonly tracers: TracerFx[] = [];
  private readonly freeTracers: TracerFx[] = [];
  private readonly decals: DecalFx[] = [];
  private readonly freeDecals: DecalFx[] = [];
  private readonly shockwaves: ShockwaveFx[] = [];
  private readonly freeShockwaves: ShockwaveFx[] = [];
  private readonly lights: LightFx[] = [];
  private readonly debris: DebrisFx[] = [];
  private readonly freeDebris: DebrisFx[] = [];
  private readonly delayed: DelayedBurst[] = [];
  private readonly shields: ShieldFx[] = [];
  private readonly freeShields: ShieldFx[] = [];
  private readonly wrecks: WreckFx[] = [];
  private readonly tracerGeometry = new THREE.PlaneGeometry(1, 1);
  private readonly decalGeometry = new THREE.CircleGeometry(1, 32);
  // 宽环面（0.52..1.0）：由着色器绘制锐利冲击锋面 + 柔和内侧热浪衰减，不再是扁平细线框。
  private readonly shockGeometry = new THREE.RingGeometry(0.52, 1, 72);
  /** 碎块：暗色金属残片，带极克制余热红晕。 */
  private readonly debrisGeometry = new THREE.OctahedronGeometry(1, 0);
  /** 护盾气泡：单位球，每实例独立六边形菲涅尔 shader。 */
  private readonly shieldGeometry = new THREE.SphereGeometry(1, 28, 18);
  private readonly debrisMaterial = new THREE.MeshStandardMaterial({
    color: 0x2c2722, emissive: 0x3b1204, emissiveIntensity: 0.65,
    roughness: 0.86, metalness: 0.24, flatShading: true,
  });
  private readonly decalTexture: THREE.CanvasTexture;
  private readonly maxLights: number;
  /** 焦痕池容量（按档位：low 12 / balanced 24 / high 32）。 */
  private readonly maxDecals: number;

  constructor(
    parent: THREE.Object3D,
    particles: ParticleSystem,
    maxLights: number = COMBAT_VFX_LIMITS.lights,
    /** 一格的世界长度：贴花/冲击波/曳光尺寸以「格」给出，落成 mesh 时要换算。 */
    private readonly tileScale: () => number = () => 1,
    maxDecals = 32,
  ) {
    this.particles = particles;
    this.maxLights = maxLights;
    this.maxDecals = Math.max(0, maxDecals);
    this.group.name = 'combat-vfx';
    parent.add(this.group);
    this.decalTexture = makeDecalTexture();
  }

  /** 应用一条事件的全部视觉指令。 */
  spawn(specs: CombatVfxSpecs): void {
    for (const burst of specs.bursts) {
      if (burst.delay && burst.delay > 0) this.delayed.push({ burst, remaining: burst.delay });
      else this.emitBurst(burst);
    }
    for (const tracer of specs.tracers) this.spawnTracer(tracer);
    for (const decal of specs.decals) this.spawnDecal(decal);
    for (const wave of specs.shockwaves) this.spawnShockwave(wave);
    for (const light of specs.lights) this.flashLight(light);
    for (const debris of specs.debris) this.spawnDebris(debris);
    for (const shield of specs.shields) this.spawnShield(shield);
    for (const wreck of specs.wrecks) this.spawnWreck(wreck);
  }

  /** 护盾命中：独立材质的六边形菲涅尔气泡（池化，上限 `shields`，互不串扰）。 */
  private spawnShield(spec: VfxShield): void {
    if (this.shields.length >= COMBAT_VFX_LIMITS.shields) {
      const oldest = this.shields.shift()!;
      oldest.mesh.removeFromParent();
      this.freeShields.push(oldest);
    }
    let fx = this.freeShields.pop();
    if (!fx) {
      const material = makeShieldMaterial();
      fx = {
        mesh: new THREE.Mesh(this.shieldGeometry, material),
        material,
        size: 1, elapsed: 0, duration: spec.life,
      };
    }
    const normal = new THREE.Vector3(spec.normal.x, spec.normal.y, spec.normal.z).normalize();
    fx.mesh.position.set(spec.at.x, spec.at.y, spec.at.z);
    fx.mesh.quaternion.setFromUnitVectors(Z_AXIS, normal);
    fx.mesh.renderOrder = 13;
    fx.size = spec.size * this.tileScale();
    fx.mesh.scale.setScalar(fx.size * 0.9);
    fx.material.uniforms.uOpacity.value = 1;
    fx.material.uniforms.uProgress.value = 0;
    fx.elapsed = 0;
    fx.duration = spec.life;
    this.group.add(fx.mesh);
    this.shields.push(fx);
  }

  /** 残骸冒烟：登记一具残骸，`update` 里按间隔从 `wreckSmoke` 取烟。 */
  private spawnWreck(spec: VfxWreck): void {
    if (this.wrecks.length >= COMBAT_VFX_LIMITS.wrecks) this.wrecks.shift();
    this.wrecks.push({
      at: new THREE.Vector3(spec.at.x, spec.at.y, spec.at.z),
      normal: new THREE.Vector3(spec.normal.x, spec.normal.y, spec.normal.z).normalize(),
      seed: spec.seed, elapsed: 0, duration: spec.life, next: 0,
    });
  }

  private emitBurst(spec: VfxBurst): void {
    this.particles.emit(spec.style, burstFrom(spec));
  }

  private spawnTracer(spec: VfxTracer): void {
    if (this.tracers.length >= COMBAT_VFX_LIMITS.tracers) {
      const oldest = this.tracers.shift()!;
      this.releaseTracer(oldest);
    }
    let fx = this.freeTracers.pop();
    if (!fx) {
      const material = makeTracerMaterial(spec.color);
      fx = {
        mesh: new THREE.Mesh(this.tracerGeometry, material),
        material,
        from: new THREE.Vector3(), to: new THREE.Vector3(), width: 1, direction: new THREE.Vector3(),
        elapsed: 0, duration: spec.life,
      };
    }
    const color = new THREE.Color(spec.color);
    // 冷色（青/品红）按 Rec.709 亮度做 ~1.25× 补偿，确保与防御塔金光同样有清脆 HDR bloom。
    const isCool = spec.tone !== 'defense';
    fx.material.uniforms.uColor.value.copy(color);
    fx.material.uniforms.uGain.value = isCool ? VFX_HDR.weapon * VFX_HDR.coolBoost : VFX_HDR.weapon;
    fx.material.uniforms.uProgress.value = 0;
    fx.material.uniforms.uOpacity.value = 1;
    fx.from.set(spec.from.x, spec.from.y, spec.from.z);
    fx.to.set(spec.to.x, spec.to.y, spec.to.z);
    fx.width = spec.width;
    fx.elapsed = 0;
    fx.duration = spec.life;
    fx.mesh.renderOrder = 14;
    this.group.add(fx.mesh);
    this.tracers.push(fx);
    this.poseTracer(fx, 0);
  }

  /** 相机（billboard 用）：由场景每帧传入，未传时退化为世界对齐。 */
  private camera?: THREE.Camera;
  setCamera(camera: THREE.Camera): void { this.camera = camera; }

  /** 曳光：放在两点中点，沿方向拉伸，法线朝向相机（billboard 绕轴旋转）。 */
  private poseTracer(fx: TracerFx, t: number): void {
    fx.direction.subVectors(fx.to, fx.from);
    const length = fx.direction.length() || 0.0001;
    fx.mesh.position.copy(fx.from).addScaledVector(fx.direction, 0.5);
    fx.direction.normalize();
    this.tracerCamera.copy(this.camera ? this.camera.position : Y_AXIS);
    this.tracerCamera.sub(fx.mesh.position).normalize();
    this.tracerSide.crossVectors(fx.direction, this.tracerCamera);
    if (this.tracerSide.lengthSq() < 1e-6) this.tracerSide.set(1, 0, 0);
    this.tracerSide.normalize();
    this.tracerNormal.crossVectors(this.tracerSide, fx.direction).normalize();
    this.tracerBasis.makeBasis(this.tracerSide, fx.direction, this.tracerNormal);
    fx.mesh.quaternion.setFromRotationMatrix(this.tracerBasis);
    // 宽度（格 → 世界）：着色器包含外层柔晕，适当放宽包络（核心仍锐利细长）。
    const tile = this.tileScale();
    let width = fx.width * 1.45 * tile * (1 - t * 0.3);
    if (this.cameraHeight > TRACER_PIXEL_FLOOR_ALTITUDE && this.pixelScale > 0) {
      const distance = this.camera ? this.camera.position.distanceTo(fx.mesh.position) : this.cameraHeight;
      const minWorld = (TRACER_MIN_PIXELS * 1.35 * distance) / this.pixelScale;
      width = Math.max(width, minWorld);
    }
    fx.mesh.scale.set(width, length, 1);
    fx.material.uniforms.uProgress.value = t;
    fx.material.uniforms.uOpacity.value = Math.pow(1 - t, 0.85);
  }

  private readonly tracerCamera = new THREE.Vector3();
  private readonly tracerSide = new THREE.Vector3();
  private readonly tracerNormal = new THREE.Vector3();
  private readonly tracerBasis = new THREE.Matrix4();
  /** 相机高度与粒子像素换算系数（由 `update` 传入，曳光的像素下限用）。 */
  private cameraHeight = 0;
  private pixelScale = 0;
  setPixelScale(scale: number): void { this.pixelScale = Math.max(0, scale); }

  private releaseTracer(fx: TracerFx): void {
    fx.mesh.removeFromParent();
    this.freeTracers.push(fx);
  }

  private spawnDecal(spec: VfxDecal): void {
    if (this.maxDecals <= 0) return;
    if (this.decals.length >= this.maxDecals) this.releaseDecal(this.decals.shift()!);
    let fx = this.freeDecals.pop();
    if (!fx) {
      const material = makeDecalMaterial(this.decalTexture);
      fx = {
        mesh: new THREE.Mesh(this.decalGeometry, material),
        material,
        size: 1, elapsed: 0, duration: spec.life, opacity: 0.68,
      };
    }
    const normal = new THREE.Vector3(spec.normal.x, spec.normal.y, spec.normal.z).normalize();
    fx.mesh.position.set(spec.at.x, spec.at.y, spec.at.z);
    fx.mesh.quaternion.setFromUnitVectors(Z_AXIS, normal);
    fx.mesh.renderOrder = 9;
    fx.size = spec.size * this.tileScale();
    fx.elapsed = 0;
    fx.duration = spec.life;
    fx.opacity = 0.68;
    fx.material.uniforms.uOpacity.value = fx.opacity;
    fx.material.uniforms.uHeat.value = spec.life >= 5 ? 1.0 : 0.45;
    fx.mesh.scale.setScalar(fx.size);
    this.group.add(fx.mesh);
    this.decals.push(fx);
  }

  private releaseDecal(fx: DecalFx): void {
    fx.mesh.removeFromParent();
    this.freeDecals.push(fx);
  }

  /**
   * 冲击波：`spec.size` 是**最终半径（格）**，0.35s 内从 .15 扩到 1，
   * 锐利 HDR 压力锋面 + 柔和内侧热浪衰减，不写深度、不挡地面。
   */
  private spawnShockwave(spec: VfxShockwave): void {
    if (this.shockwaves.length >= COMBAT_VFX_LIMITS.shockwaves) {
      const oldest = this.shockwaves.shift()!;
      oldest.mesh.removeFromParent();
      this.freeShockwaves.push(oldest);
    }
    let fx = this.freeShockwaves.pop();
    if (!fx) {
      const material = makeShockwaveMaterial();
      fx = {
        mesh: new THREE.Mesh(this.shockGeometry, material),
        material,
        size: 1, elapsed: 0, duration: spec.life,
      };
    }
    const normal = new THREE.Vector3(spec.normal.x, spec.normal.y, spec.normal.z).normalize();
    fx.mesh.position.set(spec.at.x, spec.at.y, spec.at.z);
    fx.mesh.quaternion.setFromUnitVectors(Z_AXIS, normal);
    fx.mesh.renderOrder = 12;
    fx.size = spec.size * this.tileScale();
    fx.elapsed = 0;
    fx.duration = spec.life;
    fx.mesh.scale.setScalar(fx.size * 0.15);
    fx.material.uniforms.uOpacity.value = 1;
    fx.material.uniforms.uProgress.value = 0;
    this.group.add(fx.mesh);
    this.shockwaves.push(fx);
  }

  /**
   * 碎片：暗色带微弱余热的小块沿抛物线飞出、落地后停住并淡出（池化，上限 `debris`）。
   */
  private spawnDebris(spec: VfxDebris): void {
    const normal = new THREE.Vector3(spec.normal.x, spec.normal.y, spec.normal.z).normalize();
    const tangentA = new THREE.Vector3().crossVectors(normal, new THREE.Vector3(0, 1, 0));
    if (tangentA.lengthSq() < 1e-6) tangentA.set(1, 0, 0);
    tangentA.normalize();
    const tangentB = new THREE.Vector3().crossVectors(normal, tangentA).normalize();
    const tile = this.tileScale();
    for (let i = 0; i < spec.count; i++) {
      if (this.debris.length >= COMBAT_VFX_LIMITS.debris) {
        const oldest = this.debris.shift()!;
        oldest.mesh.removeFromParent();
        this.freeDebris.push(oldest);
      }
      const seed = spec.seed + i * 613;
      const angle = rand(seed, 1) * Math.PI * 2;
      const speed = (0.8 + rand(seed, 2) * 2.4) * tile;
      const fx = this.freeDebris.pop() ?? {
        mesh: new THREE.Mesh(this.debrisGeometry, this.debrisMaterial),
        elapsed: 0, duration: spec.life, origin: new THREE.Vector3(), velocity: new THREE.Vector3(),
        normal: new THREE.Vector3(), spin: new THREE.Vector3(), size: 1,
      };
      fx.mesh.material = this.debrisMaterial;
      fx.origin.set(spec.at.x, spec.at.y, spec.at.z).addScaledVector(normal, tile * 0.05);
      fx.normal.copy(normal);
      fx.velocity.copy(tangentA).multiplyScalar(Math.cos(angle) * speed)
        .addScaledVector(tangentB, Math.sin(angle) * speed)
        .addScaledVector(normal, (0.7 + rand(seed, 3) * 1.2) * tile);
      fx.spin.set(randSigned(seed, 4) * 9, randSigned(seed, 5) * 9, randSigned(seed, 6) * 9);
      fx.size = spec.size * tile * (0.7 + rand(seed, 7) * 0.7);
      fx.mesh.scale.set(fx.size * 1.3, fx.size * 0.65, fx.size);
      fx.mesh.position.copy(fx.origin);
      fx.mesh.renderOrder = 10;
      fx.elapsed = 0;
      fx.duration = spec.life;
      this.group.add(fx.mesh);
      this.debris.push(fx);
    }
  }

  /** 点光源池：超限时顶掉最旧的；low 档 maxLights=0 直接跳过（不进池）。 */
  private flashLight(spec: VfxLight): void {
    if (this.maxLights <= 0) return;
    let fx = this.lights.find((entry) => !entry.active);
    if (!fx) {
      if (this.lights.length >= this.maxLights) {
        fx = this.lights.shift()!;
      } else {
        const light = new THREE.PointLight(0xffffff, 0, 4, 2);
        this.group.add(light);
        fx = { light, base: 0, active: false, elapsed: 0, duration: 1 };
        this.lights.push(fx);
      }
    }
    fx.light.color.setHex(spec.color);
    fx.light.position.set(spec.at.x, spec.at.y, spec.at.z);
    fx.light.distance = spec.distance;
    fx.base = spec.intensity;
    fx.light.intensity = spec.intensity;
    fx.active = true;
    fx.elapsed = 0;
    fx.duration = spec.life;
    if (!this.lights.includes(fx)) this.lights.push(fx);
  }

  /** 夹具定格：只拨粒子时钟（曳光/焦痕按 dt 推进，夹具里 dt=0 即停在首帧）。 */
  setTime(seconds: number): void {
    this.particles.setTime(seconds);
  }

  update(dt: number, time: number, cameraHeight: number): void {
    this.particles.setTime(time);
    this.particles.setCamera(cameraHeight);
    this.cameraHeight = cameraHeight;
    const step = Math.max(0, dt);
    if (this.delayed.length) {
      for (let i = this.delayed.length - 1; i >= 0; i--) {
        this.delayed[i].remaining -= step;
        if (this.delayed[i].remaining > 0) continue;
        this.emitBurst(this.delayed[i].burst);
        this.delayed.splice(i, 1);
      }
    }
    this.advance(this.tracers, step, (fx) => this.releaseTracer(fx), (fx, t) => this.poseTracer(fx, t));
    if (this.camera && this.tracers.length) {
      for (const fx of this.tracers) this.poseTracer(fx, Math.min(fx.elapsed / fx.duration, 1));
    }
    this.advance(this.decals, step, (fx) => this.releaseDecal(fx), (fx, t) => {
      fx.mesh.scale.setScalar(fx.size * (1 + t * 0.1));
      fx.material.uniforms.uOpacity.value = fx.opacity * (1 - clamp01((t - 0.7) / 0.3)) ** 1.2;
      // 焦坑中心熔岩余烬在前 22% 寿命内从炽橙冷却至暗灰。
      const cool = 1 - clamp01(t / 0.22);
      fx.material.uniforms.uHeat.value = (fx.duration >= 5 ? 1.0 : 0.45) * cool * cool;
    });
    this.advance(this.shockwaves, step, (fx) => { fx.mesh.removeFromParent(); this.freeShockwaves.push(fx); }, (fx, t) => {
      // 快扩慢收的压力波曲线（ease-out）。
      const ease = 1 - (1 - t) * (1 - t);
      fx.mesh.scale.setScalar(fx.size * (0.15 + ease * 0.85));
      fx.material.uniforms.uProgress.value = t;
      fx.material.uniforms.uOpacity.value = (1 - t) ** 1.45;
    });
    this.advanceDebris(step);
    this.advance(this.shields, step, (fx) => { fx.mesh.removeFromParent(); this.freeShields.push(fx); }, (fx, t) => {
      fx.material.uniforms.uProgress.value = t;
      fx.material.uniforms.uOpacity.value = (1 - t) ** 1.3;
      fx.mesh.scale.setScalar(fx.size * (0.88 + t * 0.32));
    });
    this.advanceWrecks(step);
    for (const fx of this.lights) {
      if (!fx.active) continue;
      fx.elapsed += step;
      const t = clamp01(fx.elapsed / fx.duration);
      fx.light.intensity = fx.base * (1 - t) ** 2;
      if (t >= 1) { fx.active = false; fx.light.intensity = 0; }
    }
  }

  /** 碎片：解析抛物线（沿法线的上抛 + 表面重力），落地后贴地停住并淡出。 */
  private advanceDebris(dt: number): void {
    if (!this.debris.length) return;
    const tile = this.tileScale();
    const gravity = 9.5 * tile;
    for (let i = this.debris.length - 1; i >= 0; i--) {
      const fx = this.debris[i];
      fx.elapsed += dt;
      const t = fx.elapsed;
      const normalSpeed = fx.velocity.dot(fx.normal);
      this.debrisTangent.copy(fx.velocity).addScaledVector(fx.normal, -normalSpeed);
      const tangentialSpeed = this.debrisTangent.length();
      const landAt = normalSpeed > 0 ? (2 * normalSpeed) / gravity : 0;
      const flown = Math.min(t, landAt);
      const lift = Math.max(0, normalSpeed * flown - 0.5 * gravity * flown * flown);
      this.debrisPosition.copy(fx.origin)
        .addScaledVector(this.debrisTangent, tangentialSpeed > 1e-6 ? flown : 0)
        .addScaledVector(fx.normal, lift);
      fx.mesh.position.copy(this.debrisPosition);
      fx.mesh.rotation.set(fx.spin.x * flown, fx.spin.y * flown, fx.spin.z * flown);
      const fade = clamp01((fx.elapsed - fx.duration * 0.6) / (fx.duration * 0.4));
      const scale = fx.size * (1 - fade * 0.7);
      fx.mesh.scale.set(scale * 1.3, scale * 0.65, scale);
      if (fx.elapsed >= fx.duration) {
        fx.mesh.removeFromParent();
        this.debris.splice(i, 1);
        this.freeDebris.push(fx);
      }
    }
  }

  /** 残骸冒烟：按 `WRECK_SMOKE_INTERVAL` 从 `wreckSmoke` 取一批烟，寿命到了就停。 */
  private advanceWrecks(dt: number): void {
    for (let i = this.wrecks.length - 1; i >= 0; i--) {
      const wreck = this.wrecks[i];
      wreck.elapsed += dt;
      if (wreck.elapsed >= wreck.duration) { this.wrecks.splice(i, 1); continue; }
      if (wreck.elapsed < wreck.next) continue;
      wreck.next = wreck.elapsed + WRECK_SMOKE_INTERVAL;
      const burst = wreckSmoke(wreck.at, wreck.normal, wreck.seed, wreck.elapsed);
      if (burst) this.emitBurst(burst);
    }
  }

  private readonly debrisTangent = new THREE.Vector3();
  private readonly debrisPosition = new THREE.Vector3();

  private advance<T extends Timed>(list: T[], dt: number, release: (fx: T) => void, step: (fx: T, t: number) => void): T[] {
    return list.filter((fx) => {
      fx.elapsed += dt;
      const t = Math.min(fx.elapsed / fx.duration, 1);
      if (t >= 1) { release(fx); return false; }
      step(fx, t);
      return true;
    });
  }

  /** 存活计数（测试/诊断）。 */
  counts() {
    return {
      tracers: this.tracers.length,
      decals: this.decals.length,
      shockwaves: this.shockwaves.length,
      lights: this.lights.filter((fx) => fx.active).length,
      debris: this.debris.length,
      shields: this.shields.length,
      wrecks: this.wrecks.length,
      delayed: this.delayed.length,
      particles: this.particles.counts(),
    };
  }

  get particleSystem(): ParticleSystem { return this.particles; }

  dispose(): void {
    for (const fx of [...this.tracers, ...this.freeTracers]) { fx.mesh.removeFromParent(); fx.material.dispose(); }
    for (const fx of [...this.decals, ...this.freeDecals]) { fx.mesh.removeFromParent(); fx.material.dispose(); }
    for (const fx of [...this.shockwaves, ...this.freeShockwaves]) { fx.mesh.removeFromParent(); fx.material.dispose(); }
    for (const fx of this.debris) fx.mesh.removeFromParent();
    for (const fx of [...this.shields, ...this.freeShields]) { fx.mesh.removeFromParent(); fx.material.dispose(); }
    for (const fx of this.lights) fx.light.removeFromParent();
    this.tracers.length = 0; this.freeTracers.length = 0;
    this.decals.length = 0; this.freeDecals.length = 0;
    this.shockwaves.length = 0; this.freeShockwaves.length = 0;
    this.debris.length = 0; this.freeDebris.length = 0;
    this.shields.length = 0; this.freeShields.length = 0;
    this.wrecks.length = 0; this.delayed.length = 0;
    this.lights.length = 0;
    this.tracerGeometry.dispose();
    this.decalGeometry.dispose();
    this.shockGeometry.dispose();
    this.debrisGeometry.dispose();
    this.shieldGeometry.dispose();
    this.debrisMaterial.dispose();
    this.decalTexture.dispose();
    this.group.removeFromParent();
  }
}

/**
 * HDR 等离子/激光曳光着色器：白炽内轴核 + 饱和能量鞘 + 沿程推进的高能弹头脉冲。
 * `vUv.y = 0` 为枪口端，`vUv.y = 1` 为命中端；`uProgress` 驱动弹头从 0 → 1 划过整条弹道。
 */
function makeTracerMaterial(colorHex: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color(colorHex) },
      uGain: { value: VFX_HDR.weapon },
      uProgress: { value: 0 },
      uOpacity: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uGain;
      uniform float uProgress;
      uniform float uOpacity;
      varying vec2 vUv;

      void main() {
        // 横向距离（0 = 轴心，1 = 边缘）
        float rx = abs(vUv.x - 0.5) * 2.0;
        // 纵向收尖：枪口与命中端平滑收束，避免硬矩形边。
        float endFade = smoothstep(0.0, 0.08, vUv.y) * (1.0 - smoothstep(0.92, 1.0, vUv.y));
        // 高能弹头：沿弹道从 0.15 → 1.02 推进，前方锐利、后方留下电离尾迹。
        float headPos = mix(0.16, 1.04, clamp(uProgress * 1.25, 0.0, 1.0));
        float distBehind = headPos - vUv.y;
        float bolt = smoothstep(-0.08, 0.0, distBehind) * exp(-max(0.0, distBehind) * 2.4);
        // 整条光束保留轻电离余迹，弹头区亮度飙升。
        float beamProfile = 0.28 + bolt * 1.15;

        float core = exp(-rx * rx * 28.0);
        float sheath = exp(-rx * rx * 5.2);
        float energy = (core * 1.35 + sheath * 0.65) * beamProfile * endFade * uOpacity;
        if (energy <= 0.004) discard;

        // 白热核心混合饱和色外鞘：进入 UnrealBloomPass 时产生中心炽白 + 外圈阵营色辉光。
        vec3 col = mix(uColor, vec3(1.0, 0.99, 0.96), clamp(core * 0.85, 0.0, 1.0));
        gl_FragColor = vec4(col * uGain * energy, clamp(energy, 0.0, 1.0));
      }
    `,
  });
}

/** 冲击波压力环着色器：锐利炽热前沿 + 柔和内侧热浪衰减 + 确定性角向微扰。 */
function makeShockwaveMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color(0xffcfa0) },
      uGain: { value: SHOCKWAVE_GAIN },
      uProgress: { value: 0 },
      uOpacity: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vPos;
      void main() {
        vPos = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uGain;
      uniform float uProgress;
      uniform float uOpacity;
      varying vec2 vPos;

      void main() {
        float r = length(vPos);
        float angle = atan(vPos.y, vPos.x);
        // 确定性角向微扰（无随机）：模拟真实爆炸气浪的细微起伏。
        float ripple = 0.9 + 0.1 * sin(angle * 11.0 + uProgress * 6.0) * cos(angle * 7.0 - 1.3);
        // 锐利外锋（r ≈ 0.94）+ 柔和内侧尾迹（0.52 → 0.92）。
        float front = exp(-pow((r - 0.94) * 26.0, 2.0));
        float trail = smoothstep(0.52, 0.93, r) * (1.0 - smoothstep(0.95, 1.0, r)) * 0.42;
        float energy = (front + trail) * ripple * uOpacity;
        if (energy <= 0.004) discard;
        vec3 col = mix(uColor, vec3(1.0, 0.97, 0.9), front * 0.72);
        gl_FragColor = vec4(col * uGain * energy, clamp(energy, 0.0, 1.0));
      }
    `,
  });
}

/** 护盾命中着色器：3D 六边形能量网格 + 强菲涅尔边缘 + 受击扩张波纹（每实例独立）。 */
function makeShieldMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color('#4be9ff') },
      uGain: { value: VFX_HDR.core * VFX_HDR.coolBoost },
      uProgress: { value: 0 },
      uOpacity: { value: 1 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormal;
      varying vec3 vView;
      varying vec3 vLocal;
      void main() {
        vLocal = normalize(position);
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vView = -mv.xyz;
        vNormal = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uGain;
      uniform float uProgress;
      uniform float uOpacity;
      varying vec3 vNormal;
      varying vec3 vView;
      varying vec3 vLocal;

      // 解析六边形蜂窝距离场（零贴图、绝对确定性）。
      float hexEdge(vec2 p) {
        p *= 7.5;
        vec2 r = vec2(1.0, 1.7320508);
        vec2 h = r * 0.5;
        vec2 a = mod(p, r) - h;
        vec2 b = mod(p - h, r) - h;
        vec2 gv = dot(a, a) < dot(b, b) ? a : b;
        float d = max(abs(gv.x), dot(abs(gv), normalize(r)));
        return smoothstep(0.41, 0.49, d);
      }

      void main() {
        float ndv = abs(dot(normalize(vNormal), normalize(vView)));
        float rim = pow(1.0 - ndv, 2.3);
        // 球面球坐标映射到六边形蜂窝。
        vec2 sph = vec2(atan(vLocal.y, vLocal.x) * 0.6366, acos(clamp(vLocal.z, -1.0, 1.0)) * 0.6366);
        float hex = hexEdge(sph);
        // 受击扩张波纹：从顶部极点（法线 +Z）沿罩面向底座扩散。
        float polar = acos(clamp(vLocal.z, -1.0, 1.0)) / 3.14159;
        float wave = exp(-pow((polar - uProgress * 1.15) * 9.5, 2.0));
        float intensity = (rim * 0.85 + hex * (0.28 + wave * 0.85) + wave * 0.42 + 0.04) * uOpacity;
        if (intensity <= 0.004) discard;
        vec3 col = mix(uColor, vec3(0.92, 0.99, 1.0), clamp(rim * 0.55 + wave * 0.6, 0.0, 1.0));
        gl_FragColor = vec4(col * uGain * intensity * 0.62, clamp(intensity, 0.0, 1.0));
      }
    `,
  });
}

/** 焦痕贴花着色器：深炭黑放射焦坑 + 初段冷却熔岩余烬核心。 */
function makeDecalMaterial(texture: THREE.CanvasTexture): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    uniforms: {
      uMap: { value: texture },
      uOpacity: { value: 0.68 },
      uHeat: { value: 1.0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform float uOpacity;
      uniform float uHeat;
      varying vec2 vUv;

      void main() {
        vec4 mask = texture2D(uMap, vUv);
        float alpha = mask.a * uOpacity;
        if (alpha <= 0.004) discard;
        float r = length(vUv - 0.5) * 2.0;
        // 中心熔岩余烬：仅在初段 uHeat > 0 时点亮，随后冷却成深炭焦痕。
        float ember = exp(-r * r * 11.0) * mask.r * uHeat;
        vec3 charCol = vec3(0.055, 0.048, 0.042);
        vec3 emberCol = vec3(2.4, 0.62, 0.12) * ember;
        gl_FragColor = vec4(charCol + emberCol, alpha);
      }
    `,
  });
}

/** 256×256 放射冲击焦坑贴图（确定性程序生成，含放射烟熏射线与中心裂纹亮度）。 */
function makeDecalTexture(): THREE.CanvasTexture {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (context && typeof context.createRadialGradient === 'function') {
    const c = size / 2;
    const gradient = context.createRadialGradient(c, c, 6, c, c, c - 8);
    gradient.addColorStop(0, 'rgba(255,255,255,0.98)');
    gradient.addColorStop(0.32, 'rgba(220,220,220,0.85)');
    gradient.addColorStop(0.65, 'rgba(180,180,180,0.45)');
    gradient.addColorStop(1, 'rgba(180,180,180,0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);

    // 放射状爆轰烟痕（确定性角度）。
    context.save();
    context.translate(c, c);
    for (let i = 0; i < 24; i++) {
      const angle = (i * 2.3999632) % (Math.PI * 2);
      const len = c * (0.58 + (i % 5) * 0.085);
      const width = 4 + (i % 4) * 2.5;
      context.rotate(angle);
      if (typeof context.createLinearGradient === "function") {
        const ray = context.createLinearGradient(0, 0, len, 0);
        ray.addColorStop(0, "rgba(255,255,255,0.5)");
        ray.addColorStop(0.6, "rgba(200,200,200,0.22)");
        ray.addColorStop(1, "rgba(200,200,200,0)");
        context.fillStyle = ray;
      } else {
        context.fillStyle = "rgba(220,220,220,0.28)";
      }
      context.beginPath();
      context.moveTo(4, -width * 0.35);
      context.lineTo(len, -width * 0.12);
      context.lineTo(len, width * 0.12);
      context.lineTo(4, width * 0.35);
      context.closePath();
      context.fill();
      context.rotate(-angle);
    }
    context.restore();

    // 边缘不规则碎缺口（确定性位置）。
    context.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 28; i++) {
      const angle = (i * 1.7182818) % (Math.PI * 2);
      const radius = c * (0.72 + ((i * 7) % 9) * 0.028);
      context.beginPath();
      context.arc(c + Math.cos(angle) * radius, c + Math.sin(angle) * radius, 8 + (i % 5) * 3, 0, Math.PI * 2);
      context.fill();
    }
    context.globalCompositeOperation = 'source-over';
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

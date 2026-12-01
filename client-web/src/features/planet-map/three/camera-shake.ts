/**
 * 镜头震动（3A 画质 vfx 分支 · Trauma-Squared 噪声升级）。
 *
 * 契约（plan.md 步骤 5）：
 * - 接口 `add(strength 0..1, durationMs)` + `apply(camera) → restore()`；
 * - 在 `animate` 里 `composer.render()` 前后各一行接入；
 * - 爆炸按距画面中心的距离与规模触发；
 * - freeze / reduced-motion 下无效（`add` 直接返回，`apply` 是空操作）。
 *
 * AAA 升级点：
 * - Trauma² 阻尼包络 + 45ms 初瞬冲击脉冲（impact punch），更有爆炸钝击感；
 * - 确定性多倍频 1D 平滑值噪声（零 Math.random），取代机械周期正弦晃动；
 * - 按相机离地高度自动缩放位移幅度（近景不穿模、高空依然有冲击力），无需改调用签名。
 */

import * as THREE from 'three';

/** 同时生效的震动源上限（爆炸密集时只保留最强的几条）。 */
export const SHAKE_SOURCES = 6;

interface ShakeSource {
  strength: number;
  duration: number;
  elapsed: number;
  /** 相位种子：确定性抖动（不随机），冻结下也不动。 */
  seed: number;
}

/** 基准最大位移（世界单位）：参考高度约 16 单位；实际随相机离地高度自适应缩放。 */
export const SHAKE_TRANSLATION = 0.095;
/** 基准最大旋转（弧度）：含轻微滚转（roll）增强冲击重量感。 */
export const SHAKE_ROTATION = 0.0042;
/** 行星参考半径（与 planet-three-scene RADIUS=100 对齐，用于从 camera.position 推导离地高度）。 */
const PLANET_RADIUS_REF = 100;

function hashInt(n: number): number {
  let h = Math.imul((n | 0) ^ 0x9e3779b9, 374761393) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return (((h ^ (h >>> 16)) >>> 0) / 4294967296) * 2 - 1;
}

/** 确定性 1D 平滑值噪声（[-1, 1]，Hermite 三次插值，无随机）。 */
export function shakeNoise1D(x: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hashInt(i) * (1 - u) + hashInt(i + 1) * u;
}

/** 两倍频确定性震动噪声：低频厚重余震 + 高频爆裂碎震。 */
function shakeFbm(t: number, seed: number): number {
  const low = shakeNoise1D(t * 14 + seed * 31.7);
  const high = shakeNoise1D(t * 37 + seed * 97.3 + 11.4);
  return low * 0.65 + high * 0.35;
}

/**
 * 离地高度自适应缩放：从 `camera.position.length()` 推导相机高度，
 * 让近景（altitude≈3）克制不穿地、战术高度（altitude≈18）干脆有力、高空（altitude≈80）依然可感知。
 * 退化/测试相机（距离原点远小于球半径）保持 1.0。
 */
export function altitudeShakeScale(cameraDistance: number, planetRadius = PLANET_RADIUS_REF): number {
  if (!Number.isFinite(cameraDistance) || cameraDistance <= planetRadius * 0.5) return 1;
  const altitude = Math.max(0.6, cameraDistance - planetRadius);
  // 参考高度 16 处为 1.0；按 sqrt 比例缩放并夹取在 [0.28, 3.6]。
  return THREE.MathUtils.clamp(Math.sqrt(altitude / 16), 0.28, 3.6);
}

/**
 * 镜头震动。`enabled()` 由场景提供（freeze / reduced-motion 时为 false）。
 */
export class CameraShake {
  private readonly sources: ShakeSource[] = [];
  private seed = 1;
  private readonly offset = new THREE.Vector3();
  private readonly rotation = new THREE.Euler();
  private readonly shakeQuat = new THREE.Quaternion();
  private savedPosition = new THREE.Vector3();
  private savedQuaternion = new THREE.Quaternion();
  private saved = false;

  constructor(private readonly enabled: () => boolean = () => true) {}

  /** 叠加一次震动（strength 0..1，durationMs 毫秒）。不满足门控时直接忽略。 */
  add(strength: number, durationMs: number): void {
    if (!this.enabled()) return;
    if (!(strength > 0) || !(durationMs > 0)) return;
    const clamped = Math.min(1, strength);
    if (this.sources.length >= SHAKE_SOURCES) {
      // 顶掉最弱的（同等时最旧的）。
      let weakest = 0;
      for (let i = 1; i < this.sources.length; i++) {
        if (this.sources[i].strength < this.sources[weakest].strength) weakest = i;
      }
      if (this.sources[weakest].strength >= clamped) return;
      this.sources.splice(weakest, 1);
    }
    this.sources.push({ strength: clamped, duration: durationMs / 1000, elapsed: 0, seed: this.seed++ * 1.6180339 });
  }

  /** 推进一帧（秒）。 */
  update(dt: number): void {
    if (this.sources.length === 0) return;
    const step = Math.max(0, dt);
    for (let i = this.sources.length - 1; i >= 0; i--) {
      this.sources[i].elapsed += step;
      if (this.sources[i].elapsed >= this.sources[i].duration) this.sources.splice(i, 1);
    }
  }

  /** 当前合成强度（0..1，测试用）。 */
  get intensity(): number {
    let total = 0;
    for (const source of this.sources) {
      const t = Math.min(source.elapsed / source.duration, 1);
      total += source.strength * (1 - t) * (1 - t);
    }
    return Math.min(1, total);
  }

  /**
   * 渲染前把震动叠到相机上；返回 `restore`，渲染后调用即可还原。
   * 没有震动源时两者都是空操作（不写相机）。
   */
  apply(camera: THREE.Camera): () => void {
    if (this.sources.length === 0 || !this.enabled()) return () => {};
    this.savedPosition.copy(camera.position);
    this.savedQuaternion.copy(camera.quaternion);
    this.saved = true;

    // Trauma² 曲线：大爆炸非线性增强、尾段干净利落。
    const rawIntensity = this.intensity;
    const traumaGain = 0.35 * rawIntensity + 0.65 * rawIntensity * rawIntensity;
    const altScale = altitudeShakeScale(camera.position.length());

    let x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0;
    for (const source of this.sources) {
      const t = Math.min(source.elapsed / source.duration, 1);
      const decay = (1 - t) * (1 - t);
      // 初瞬 45ms 冲击脉冲：让击毁瞬间有「顿一下」的爆炸重量感。
      const punch = Math.exp(-source.elapsed / 0.028) * 0.55;
      const envelope = (decay + punch) * source.strength;
      const et = source.elapsed;
      const s = source.seed;
      x += shakeFbm(et, s + 1.1) * envelope;
      y += shakeFbm(et, s + 2.7) * envelope;
      z += shakeFbm(et, s + 4.3) * envelope * 0.65;
      rx += shakeFbm(et, s + 6.1) * envelope;
      ry += shakeFbm(et, s + 8.3) * envelope;
      rz += shakeFbm(et, s + 11.7) * envelope * 1.45;
    }

    // 限制叠加后的单轴位移，保证多爆炸同发时画面仍可读且绝不穿地。
    const clampAxis = (v: number) => THREE.MathUtils.clamp(v, -1.35, 1.35);
    const transScale = SHAKE_TRANSLATION * altScale * traumaGain;
    const rotScale = SHAKE_ROTATION * traumaGain;
    this.offset.set(clampAxis(x), clampAxis(y), clampAxis(z)).multiplyScalar(transScale);
    this.rotation.set(clampAxis(rx) * rotScale, clampAxis(ry) * rotScale, clampAxis(rz) * rotScale);
    camera.position.add(this.offset);
    this.shakeQuat.setFromEuler(this.rotation);
    camera.quaternion.multiply(this.shakeQuat);
    camera.updateMatrixWorld();
    return () => this.restore(camera);
  }

  /** 还原相机（`apply` 的返回值也调它；重复调用安全）。 */
  restore(camera?: THREE.Camera): void {
    if (!this.saved || !camera) return;
    camera.position.copy(this.savedPosition);
    camera.quaternion.copy(this.savedQuaternion);
    camera.updateMatrixWorld();
    this.saved = false;
  }

  /** 清空（场景 destroy / 切档）。 */
  clear(): void {
    this.sources.length = 0;
    this.saved = false;
  }
}

/**
 * 爆炸 → 震动强度：规模越大、离画面中心越近越强（屏幕外/背后的爆炸不震）。
 * `distance` 与 `radius` 为世界单位；`falloff` 内满强度、之外平方衰减到 0。
 */
export function shakeFromExplosion(scale: number, distance: number, radius = 18): number {
  if (!(scale > 0) || !(radius > 0)) return 0;
  if (distance >= radius) return 0;
  const proximity = 1 - distance / radius;
  return Math.min(1, Math.max(0, 0.28 + scale * 0.36) * proximity * proximity);
}

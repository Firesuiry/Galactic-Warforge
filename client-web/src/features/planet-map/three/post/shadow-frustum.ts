import * as THREE from 'three';

/**
 * 黄金时刻斜视阴影视锥计算（纯函数，单测与 `planet-three-scene.ts` 共用）：
 *
 * 1. **光照投影空间 `(u, v)` 纹素对齐**：把目标点投到方向光正交相机的 `(lightX, lightY)` 基上，
 *    严格按 `texelWorld` 量化后再还原回世界坐标，彻底消除平推/俯仰时的阴影边缘爬行抖动；
 * 2. **低仰角斜视前移（`forwardBias` 至 `0.50–0.54 * range`）**：支持 `tilt` 最高 `1.24 rad`，
 *    让远景 60×60–88×88 大规模工厂方块与主总线远端全程保有锐利长阴影；
 * 3. **自适应 `normalBias` / `bias` / `shadowRadius`**：严格随 `texelWorld` 动态标定，
 *    近景特写（`alt=3.5`）零悬空漏光，宽景全景（`alt=42`）零平顶/地面阴影粉刺。
 */

export interface ShadowFrustumInput {
  altitude: number;
  tilt: number;
  groundView: boolean;
  shadowMapSize: number;
  softShadows: boolean;
  planetRadius: number;
  sunOffset: readonly [number, number, number];
}

export interface ShadowFrustumResult {
  range: number;
  texelWorld: number;
  forwardBias: number;
  normalBias: number;
  bias: number;
  radius: number;
  near: number;
  far: number;
  mapSize: number;
  target: [number, number, number];
  position: [number, number, number];
  /** 目标点在光源正交投影平面 `(u, v)` 上的对齐坐标（严格为 `texelWorld` 整数倍）。 */
  lightSpaceUV: [number, number];
}

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const FALLBACK_UP = new THREE.Vector3(1, 0, 0);

export function computeObliqueShadowFrustum(input: ShadowFrustumInput): ShadowFrustumResult {
  const tilt = Math.max(0, input.tilt);
  const altitude = Math.max(0.05, input.altitude);
  const mapSize = Math.max(1, Math.round(input.shadowMapSize));

  // 低仰角（tilt 0.75–1.24）显著拉长视线纵深，额外放大视锥并把阴影中心前推至 0.50–0.54 * range。
  const tiltBoost = 1 + tilt * 1.18 + Math.max(0, tilt - 0.75) * 0.95;
  const rawRange = Math.min(115, Math.max(2.2, altitude * 0.72 * tiltBoost));
  const range = Math.min(115, Math.max(2.2, Math.ceil(rawRange * 4) / 4));
  const texelWorld = (range * 2) / mapSize;

  const obliqueFrac = THREE.MathUtils.smoothstep(tilt, 0.25, 1.15);
  const forwardBias = input.groundView
    ? Math.min(range * 0.54, Math.max(tilt * altitude * 0.42, range * 0.52 * obliqueFrac))
    : 0;

  const [sx, sy, sz] = input.sunOffset;
  const sunDist = Math.hypot(sx, sy, sz);
  const lightZ = new THREE.Vector3(sx, sy, sz).divideScalar(Math.max(sunDist, 1e-6));
  const upRef = Math.abs(lightZ.dot(WORLD_UP)) > 0.99 ? FALLBACK_UP : WORLD_UP;
  // 与 Three.js `Matrix4.lookAt(eye, target, up)` 完全一致的光源正交相机基：
  // x = normalize(up × z), y = z × x。
  const lightX = new THREE.Vector3().crossVectors(upRef, lightZ).normalize();
  const lightY = new THREE.Vector3().crossVectors(lightZ, lightX).normalize();

  const rawTarget = new THREE.Vector3(0, forwardBias, input.planetRadius);
  const rawU = rawTarget.dot(lightX);
  const rawV = rawTarget.dot(lightY);
  const rawW = rawTarget.dot(lightZ);

  const snappedU = Math.round(rawU / texelWorld) * texelWorld;
  const snappedV = Math.round(rawV / texelWorld) * texelWorld;

  const target = new THREE.Vector3()
    .addScaledVector(lightX, snappedU)
    .addScaledVector(lightY, snappedV)
    .addScaledVector(lightZ, rawW);
  const position = new THREE.Vector3(target.x + sx, target.y + sy, target.z + sz);

  // 自适应阴影偏置与柔和半径：严格绑定 texelWorld，消除宽景粉刺与近景悬空。
  const normalBias = THREE.MathUtils.clamp(texelWorld * 1.45, 0.0022, 0.075);
  const bias = -THREE.MathUtils.clamp(0.00008 + texelWorld * 0.004, 0.00008, 0.00035);
  const radius = input.softShadows
    ? THREE.MathUtils.lerp(2.4, 1.35, THREE.MathUtils.smoothstep(texelWorld, 0.004, 0.03))
    : 1;

  const near = Math.max(10, sunDist - range * 1.55 - 24);
  const far = sunDist + range * 1.55 + 32;

  return {
    range,
    texelWorld,
    forwardBias,
    normalBias,
    bias,
    radius,
    near,
    far,
    mapSize,
    target: [target.x, target.y, target.z],
    position: [position.x, position.y, position.z],
    lightSpaceUV: [snappedU, snappedV],
  };
}

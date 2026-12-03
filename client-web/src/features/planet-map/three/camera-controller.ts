import * as THREE from 'three';

import {
  cinematicFovForAltitude,
  cinematicTiltForAltitude,
  computeBlendedLookTarget,
  computeOrbitBlend,
  dampValue,
  MAX_CAMERA_TILT,
} from './camera-motion';

/**
 * AAA 球面相机控制器（标杆：戴森球计划 DSP）：
 *
 * 与 `PlanetThreeScene` 解耦的纯数学 + 轻量状态机，负责所有连续用户输入：
 * 1. Geodesic WASD / 方向键大圆平滑平移（临界阻尼加减速 + 高度自适应角速度）；
 * 2. Q / E 绕当前地表中心法线（`+Z`）连续航向旋转；
 * 3. 右键拖拽 / 中键拖拽俯仰 + 航向轨道旋转（实时更新 `baseTilt ∈ [0, MAX_CAMERA_TILT]`）；
 * 4. 光标锚定滚轮缩放数学助手（`computeCursorAnchoredZoomDelta`）：缩放前后光标下地形点零漂移；
 * 5. 地表锚定轨迹球左键拖拽数学助手（`computeSurfaceArcballDragDelta`）：消除高倾角纵向透视打滑；
 * 6. 严格遵守 `?freeze=1` 与 `prefers-reduced-motion`（确定性瞬时响应、零惯性尾迹、零随机性）。
 */

const FRONT = new THREE.Vector3(0, 0, 1);
const UP = new THREE.Vector3(0, 1, 0);
const IDENTITY_QUAT = new THREE.Quaternion();

/** 默认行星半径（与 planet-three-scene.ts 的 RADIUS 保持一致）。 */
export const DEFAULT_PLANET_RADIUS = 100;

/** 射线-球面相交结果（位于相机外层世界坐标系，未乘 world.quaternion⁻¹）。 */
export interface SphereRayHit {
  /** 命中点单位法线（`point / radius`）。 */
  normal: THREE.Vector3;
  /** 命中点世界坐标。 */
  point: THREE.Vector3;
  /** 入射角余弦 `-rayDir · normal ∈ [0, 1]`：1 = 垂直俯视，0 = 掠过地平线切点。 */
  cosIncidence: number;
}

/** 计算相机射线与球面求交所用的纯姿态描述（不依赖挂载中的 Three 场景）。 */
export interface PlanetCameraPoseInput {
  altitude: number;
  tilt: number;
  fov: number;
  aspect: number;
  radius?: number;
  orbitBlend?: number;
}

/** 键盘连续输入状态（由调用方按 keydown / keyup 聚合后写入）。 */
export interface CameraControllerInput {
  /** 屏幕水平方向：-1 (A/Left) .. +1 (D/Right)。 */
  panX: number;
  /** 屏幕垂直方向：-1 (S/Down) .. +1 (W/Up)。 */
  panY: number;
  /** 绕地表中心法线的航向旋转：-1 (Q / 逆时针) .. +1 (E / 顺时针)。 */
  yaw: number;
  /** Shift 加速档。 */
  fast: boolean;
}

/** 每帧 `step()` 输出到场景的增量（只写入本帧发生变化的字段）。 */
export interface CameraControllerStepOutput {
  /** 增量大圆/航向旋转：场景执行 `world.quaternion.premultiply(out.quaternionDelta)`。 */
  quaternionDelta?: THREE.Quaternion;
  /** RMB/MMB 轨道俯仰更新后的用户基准俯仰角（已钳位到 `[0, MAX_CAMERA_TILT]`）。 */
  baseTilt?: number;
  /** 若调用方传入 `tileScale`，同时给出经连续 DSP 高度曲线计算后的推荐渲染俯仰角。 */
  tilt?: number;
}

/** 表面锚定左键拖拽计算结果。 */
export interface SurfaceDragResult {
  /** 本步世界增量四元数：`world.quaternion.premultiply(result.quaternionDelta)`。 */
  quaternionDelta: THREE.Quaternion;
  /** 等价惯性角速度（rad/s，与 `CameraMotion.startInertia(vx, vy)` 同口径；未传 dtSec 时为 0）。 */
  vx: number;
  vy: number;
  /** 是否命中球面精确锚定；false 表示指针在太空/极低地平线边缘而走了倾角补偿回退。 */
  anchored: boolean;
}

export interface SphereCameraControllerOptions {
  radius?: number;
  /** `?freeze=1` 冻结模式：瞬时落位、零惯性滑行。 */
  frozen?: boolean;
  /** `prefers-reduced-motion: reduce`：与冻结同口径，瞬时落位、零惯性滑行。 */
  reducedMotion?: boolean;
  /** WASD 按下加速的临界阻尼时间常数（秒，默认 0.085s）。 */
  panAccelTime?: number;
  /** WASD 松手滑行的临界阻尼时间常数（秒，默认 0.14s）。 */
  panDecelTime?: number;
  /** Q/E 连续航向旋转角速度（rad/s，默认 1.65）。 */
  yawSpeed?: number;
  /** Q/E 加速/减速时间常数（秒）。 */
  yawAccelTime?: number;
  yawDecelTime?: number;
  /** RMB/MMB 拖拽航向灵敏度（rad/px，默认 0.0055）。 */
  orbitYawSensitivity?: number;
  /** RMB/MMB 拖拽俯仰灵敏度（rad/px，默认 0.0045）。 */
  orbitPitchSensitivity?: number;
  /** RMB/MMB 拖拽平滑响应速率（1/s，默认 28，~95% in 100ms 既跟手又滤除鼠标抖动）。 */
  orbitDampLambda?: number;
}

export interface CriticallyDampedResult {
  value: number;
  rate: number;
}

/**
 * 解析临界阻尼弹簧（Game Programming Gems 4 Ch 1.10）：
 * 无过冲、帧率无关、严格收敛，用于 WASD / Q-E 速度加减速与滑行。
 */
export function criticallyDampedSpring(
  current: number,
  target: number,
  rate: number,
  smoothTime: number,
  dt: number,
): CriticallyDampedResult {
  if (!(dt > 0) || !Number.isFinite(dt)) {
    return { value: current, rate };
  }
  const safeSmooth = Math.max(smoothTime, 1e-4);
  const omega = 2 / safeSmooth;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const delta = current - target;
  const temp = (rate + omega * delta) * dt;
  const nextRate = (rate - omega * temp) * exp;
  const nextValue = target + (delta + temp) * exp;
  return { value: nextValue, rate: nextRate };
}

/**
 * 高度自适应大圆平移角速度（rad/s）：
 * 近地与视口宽度成正比（精细操控不窜屏），高空顺滑提速并设角速度上限（全球浏览不晕眩）。
 */
export function panAngularSpeedForAltitude(
  altitude: number,
  radius = DEFAULT_PLANET_RADIUS,
  fast = false,
): number {
  const safeRadius = Math.max(Number.isFinite(radius) ? radius : DEFAULT_PLANET_RADIUS, 1);
  const safeAlt = Math.max(Number.isFinite(altitude) ? altitude : 16, 0.05);
  const ratio = THREE.MathUtils.clamp(safeAlt / safeRadius, 0.002, 1.75);
  const baseSpeed = ratio * 0.92;
  return fast ? baseSpeed * 1.8 : baseSpeed;
}

/** 构造与 `PlanetThreeScene.updateCamera` 完全一致的相机位置、前向/右向/上向正交基。 */
function buildCameraBasis(pose: PlanetCameraPoseInput): {
  origin: THREE.Vector3;
  forward: THREE.Vector3;
  right: THREE.Vector3;
  up: THREE.Vector3;
  tanHalfFov: number;
  aspect: number;
  radius: number;
  orbitBlend: number;
  effectiveTilt: number;
} {
  const radius = Math.max(pose.radius ?? DEFAULT_PLANET_RADIUS, 1);
  const altitude = Math.max(Number.isFinite(pose.altitude) ? pose.altitude : 16, 0.01);
  const orbitBlend = pose.orbitBlend !== undefined
    ? THREE.MathUtils.clamp(pose.orbitBlend, 0, 1)
    : computeOrbitBlend(altitude);
  const effectiveTilt = THREE.MathUtils.clamp(
    (Number.isFinite(pose.tilt) ? pose.tilt : 0) * (1 - orbitBlend),
    0,
    MAX_CAMERA_TILT,
  );
  const origin = new THREE.Vector3(
    0,
    -Math.sin(effectiveTilt) * altitude,
    radius + Math.cos(effectiveTilt) * altitude,
  );
  const target = computeBlendedLookTarget(pose.tilt, altitude, radius, orbitBlend);
  const forward = new THREE.Vector3(0, target.y - origin.y, target.z - origin.z).normalize();
  const right = new THREE.Vector3().crossVectors(forward, UP).normalize();
  const up = new THREE.Vector3().crossVectors(right, forward).normalize();
  const fovDeg = THREE.MathUtils.clamp(Number.isFinite(pose.fov) ? pose.fov : 43, 5, 140);
  const tanHalfFov = Math.tan(THREE.MathUtils.degToRad(fovDeg * 0.5));
  const aspect = Math.max(Number.isFinite(pose.aspect) ? pose.aspect : 16 / 9, 0.05);
  return { origin, forward, right, up, tanHalfFov, aspect, radius, orbitBlend, effectiveTilt };
}

/**
 * 解析求交：屏幕 NDC `(ndcX, ndcY) ∈ [-1, 1]²` 发射的相机射线与行星球面（中心原点、半径 `radius`）
 * 的最近正面交点。纯数学零场景依赖，精度达到浮点极限。
 */
export function intersectNdcWithSphere(
  ndcX: number,
  ndcY: number,
  pose: PlanetCameraPoseInput,
): SphereRayHit | null {
  if (!Number.isFinite(ndcX) || !Number.isFinite(ndcY)) return null;
  const { origin, forward, right, up, tanHalfFov, aspect, radius } = buildCameraBasis(pose);
  const rayDir = forward.clone()
    .addScaledVector(right, ndcX * tanHalfFov * aspect)
    .addScaledVector(up, ndcY * tanHalfFov)
    .normalize();

  // 射线 P(s) = origin + s * rayDir 与 ||P||² = radius² 求交
  const b = origin.dot(rayDir);
  const c = origin.lengthSq() - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const s = -b - Math.sqrt(disc);
  if (s <= 0) return null;

  const point = origin.clone().addScaledVector(rayDir, s);
  const normal = point.clone().divideScalar(radius);
  const cosIncidence = THREE.MathUtils.clamp(-rayDir.dot(normal), 0, 1);
  return { normal, point, cosIncidence };
}

/**
 * 光标锚定滚轮缩放数学助手（DSP 核心手感）：
 *
 * 给定缩放前相机姿态 `fromPose`、缩放后姿态 `toPose` 与鼠标 NDC `(ndcX, ndcY)`：
 * 1. 求出缩放前光标下的球面单位法线 `u0`；
 * 2. 求出缩放后同一光标位置对应的球面单位法线 `u1`；
 * 3. 最短大圆四元数 `deltaQ = setFromUnitVectors(u0, u1)` 使得 `world.quaternion.premultiply(deltaQ)` 后，
 *    原先位于 `u0` 的地表点精确落回 `u1`——即继续钉死在光标正下方！
 *
 * 边界处理：
 * - 光标落在太空（未命中球面）→ 返回 `null`（优雅退化为中心缩放）；
 * - 缩小拉远进入轨道过渡区（`toAlt > fromAlt && toOrbitBlend > 0`）→ 按 `1 - toOrbitBlend` 平滑减弱锚定，
 *   让星球自然居中归位到屏幕中央，不偏挂在角落；
 * - 放大拉近（哪怕从全球轨道俯冲向某个偏心大陆）→ 保持 100% 精准锚定，直落光标所指区域；
 * - 掠过极端地平线边缘时钳制单步最大转角（`0.65 rad`），防止镜头甩飞。
 */
export function computeCursorAnchoredZoomDelta(
  ndcX: number,
  ndcY: number,
  fromPose: PlanetCameraPoseInput,
  toPose: PlanetCameraPoseInput,
  out = new THREE.Quaternion(),
): THREE.Quaternion | null {
  const hitBefore = intersectNdcWithSphere(ndcX, ndcY, fromPose);
  const hitAfter = intersectNdcWithSphere(ndcX, ndcY, toPose);
  if (!hitBefore || !hitAfter) return null;

  // 极端掠射地平线保护：接近切点时跳过剧烈位移。
  if (hitBefore.cosIncidence < 0.08 || hitAfter.cosIncidence < 0.08) return null;

  out.setFromUnitVectors(hitBefore.normal, hitAfter.normal);
  const rawAngle = IDENTITY_QUAT.angleTo(out);
  if (rawAngle < 1e-7) return null;

  const zoomingOut = toPose.altitude > fromPose.altitude;
  const toOrbitBlend = toPose.orbitBlend !== undefined
    ? THREE.MathUtils.clamp(toPose.orbitBlend, 0, 1)
    : computeOrbitBlend(toPose.altitude);

  let weight = zoomingOut ? 1 - toOrbitBlend : 1;
  const maxStepAngle = 0.65;
  if (rawAngle * weight > maxStepAngle) {
    weight = maxStepAngle / rawAngle;
  }
  if (weight <= 1e-4) return null;
  if (weight < 1) {
    out.slerp(IDENTITY_QUAT, 1 - weight);
  }
  return out;
}

export interface AnchoredZoomTiltInput {
  ndcX: number;
  ndcY: number;
  fromPose: PlanetCameraPoseInput;
  targetAltitude: number;
  desiredTilt: number;
  baseTilt: number;
  tileScale: number;
}

/**
 * 光标锚定滚轮缩放的目标俯仰角解算（防止上半屏滚轮放大时近地自动抬镜把目标推入天空）：
 * - 仅在拉近放大（`targetAltitude < fromPose.altitude`）且光标在缩放前有效命中球面时生效；
 * - 当光标位于视口上半区（`ndcY > 0`）或目标俯仰使光标射线接近地平线/射出球面时，
 *   柔化超过 `baseTilt` 的自动抬镜增量，并通过二分求取能保证目标高度下光标射线仍稳健命中球面
 *   （`cosIncidence >= minSafeCos` 且单步锚定转角不超限）的最大安全俯仰角。
 */
export function resolveAnchoredZoomTilt(input: AnchoredZoomTiltInput): number {
  const { ndcX, ndcY, fromPose, targetAltitude, desiredTilt, baseTilt, tileScale } = input;
  const safeDesired = THREE.MathUtils.clamp(
    Number.isFinite(desiredTilt) ? desiredTilt : fromPose.tilt,
    0,
    MAX_CAMERA_TILT,
  );
  // 仅在严格缩小拉远（targetAltitude > fromPose.altitude）时走原始连续回正曲线；
  // 放大拉近（含触底 minAltitude 后的继续滚入）必须保护光标不因自动抬镜掉出地平线。
  if (targetAltitude > fromPose.altitude) {
    return safeDesired;
  }
  const hitBefore = intersectNdcWithSphere(ndcX, ndcY, fromPose);
  if (!hitBefore || hitBefore.cosIncidence < 0.08) {
    return safeDesired;
  }

  const radius = Math.max(fromPose.radius ?? DEFAULT_PLANET_RADIUS, 1);
  const targetOrbitBlend = computeOrbitBlend(targetAltitude);
  const safeBase = THREE.MathUtils.clamp(Number.isFinite(baseTilt) ? baseTilt : 0.65, 0, MAX_CAMERA_TILT);

  // 上半屏光标放大时柔化超出 baseTilt 的自动抬镜增幅，避免地平线快速上压与玩家抢视野。
  let candidate = safeDesired;
  if (ndcY > 0 && candidate > safeBase) {
    const upperAtten = 1 - THREE.MathUtils.smoothstep(ndcY, 0, 0.38);
    const softenedBoost = (candidate - safeBase) * upperAtten;
    const floorTilt = Math.min(fromPose.tilt, candidate);
    candidate = Math.max(floorTilt, safeBase + softenedBoost);
  }

  const minSafeCos = Math.max(0.16, Math.min(0.28, hitBefore.cosIncidence * 0.85));
  const makeToPose = (tilt: number): PlanetCameraPoseInput => {
    const effTilt = THREE.MathUtils.clamp(tilt * (1 - targetOrbitBlend), 0, MAX_CAMERA_TILT);
    return {
      altitude: targetAltitude,
      tilt,
      fov: cinematicFovForAltitude(targetAltitude, tileScale, targetOrbitBlend < 0.999, effTilt),
      aspect: fromPose.aspect,
      radius,
      orbitBlend: targetOrbitBlend,
    };
  };

  const isTiltSafe = (tilt: number): boolean => {
    const toPose = makeToPose(tilt);
    const hitAfter = intersectNdcWithSphere(ndcX, ndcY, toPose);
    if (!hitAfter || hitAfter.cosIncidence < minSafeCos) return false;
    const stepAngle = Math.acos(THREE.MathUtils.clamp(hitBefore.normal.dot(hitAfter.normal), -1, 1));
    return stepAngle <= 0.60;
  };

  if (isTiltSafe(candidate)) {
    return candidate;
  }

  let lo = 0;
  let hi = candidate;
  if (!isTiltSafe(lo)) {
    return Math.min(fromPose.tilt, candidate);
  }
  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) * 0.5;
    if (isTiltSafe(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** 从小角度增量四元数还原 `(vx, vy)` 惯性角速度分量（与 `CameraMotion.startInertia` 同口径）。 */
function extractInertiaVelocity(delta: THREE.Quaternion, dtSec?: number): { vx: number; vy: number } {
  if (!(dtSec && dtSec > 0) || !Number.isFinite(dtSec)) return { vx: 0, vy: 0 };
  const sign = delta.w < 0 ? -1 : 1;
  const w = THREE.MathUtils.clamp(delta.w * sign, -1, 1);
  const angle = 2 * Math.acos(w);
  const sinHalf = Math.sqrt(Math.max(0, 1 - w * w));
  if (sinHalf < 1e-7 || angle < 1e-7) return { vx: 0, vy: 0 };
  const scale = angle / (sinHalf * dtSec);
  const rx = delta.x * sign * scale;
  const ry = delta.y * sign * scale;
  // CameraMotion.sample 惯性用 Euler(vy * scale, vx * scale, 0) → vx 对应绕 Y 轴，vy 对应绕 X 轴。
  return { vx: ry, vy: rx };
}

/**
 * 地表锚定轨迹球左键拖拽数学助手：
 *
 * 给定相邻两帧鼠标 NDC `(prevNdcX, prevNdcY) → (currNdcX, currNdcY)` 与当前相机姿态：
 * - 两端点均有效命中球面（`minCos >= 0.18`）时，直接用 `setFromUnitVectors(uPrev, uCurr)`
 *   把抓起的地表点精确拖到当前鼠标位置——无论倾角 `tilt = 0` 还是 `1.24`，纵向零打滑！
 * - 落在太空或极低地平线边缘时，回退到倾角补偿切平面拖拽（消除高倾角纵向透视压缩）。
 */
export function computeSurfaceArcballDragDelta(
  prevNdcX: number,
  prevNdcY: number,
  currNdcX: number,
  currNdcY: number,
  pose: PlanetCameraPoseInput,
  dtSec?: number,
): SurfaceDragResult {
  const delta = new THREE.Quaternion();
  if (
    !Number.isFinite(prevNdcX) || !Number.isFinite(prevNdcY)
    || !Number.isFinite(currNdcX) || !Number.isFinite(currNdcY)
  ) {
    return { quaternionDelta: delta, vx: 0, vy: 0, anchored: false };
  }
  const dNdcX = currNdcX - prevNdcX;
  const dNdcY = currNdcY - prevNdcY;
  if (Math.hypot(dNdcX, dNdcY) < 1e-7) {
    return { quaternionDelta: delta, vx: 0, vy: 0, anchored: false };
  }

  const hitPrev = intersectNdcWithSphere(prevNdcX, prevNdcY, pose);
  const hitCurr = intersectNdcWithSphere(currNdcX, currNdcY, pose);
  const minIncidence = hitPrev && hitCurr ? Math.min(hitPrev.cosIncidence, hitCurr.cosIncidence) : 0;

  if (hitPrev && hitCurr && minIncidence >= 0.18) {
    delta.setFromUnitVectors(hitPrev.normal, hitCurr.normal);
    const angle = IDENTITY_QUAT.angleTo(delta);
    const maxStep = 0.45;
    if (angle > maxStep) {
      delta.slerp(IDENTITY_QUAT, 1 - maxStep / angle);
    }
    const { vx, vy } = extractInertiaVelocity(delta, dtSec);
    return { quaternionDelta: delta, vx, vy, anchored: true };
  }

  // 回退路径：鼠标拖在太空或地平线极浅切角区域，用倾角补偿的平滑球面转角。
  const basis = buildCameraBasis(pose);
  const visibleHalfHeight = basis.tanHalfFov * Math.max(pose.altitude, 0.05);
  const angularHeight = Math.min(1.4, visibleHalfHeight / basis.radius);
  const tiltCompensation = 1 / Math.max(Math.cos(basis.effectiveTilt), 0.38);
  const yawAngle = dNdcX * angularHeight * basis.aspect;
  // NDC +Y 朝上，拖向下（dNdcY < 0）对应正绕 X 轴旋转（与屏幕 dy > 0 一致）。
  const pitchAngle = -dNdcY * angularHeight * Math.min(tiltCompensation, 2.2);
  const axis = new THREE.Vector3(pitchAngle, yawAngle, 0);
  const mag = axis.length();
  if (mag > 1e-7) {
    delta.setFromAxisAngle(axis.divideScalar(mag), Math.min(mag, 0.45));
  }
  const { vx, vy } = extractInertiaVelocity(delta, dtSec);
  return { quaternionDelta: delta, vx, vy, anchored: false };
}

/**
 * 连续用户输入球面相机控制器：
 * 统一管理 WASD/方向键大圆平移、Q/E 航向旋转、RMB/MMB 俯仰+航向轨道拖拽，
 * 每帧由场景调用 `step(dt, state, out)` 获取无 GC 分配的增量四元数与基准俯仰。
 */
export class SphereCameraController {
  private readonly radius: number;
  private deterministic: boolean;
  private readonly panAccelTime: number;
  private readonly panDecelTime: number;
  private readonly yawSpeed: number;
  private readonly yawAccelTime: number;
  private readonly yawDecelTime: number;
  private readonly orbitYawSensitivity: number;
  private readonly orbitPitchSensitivity: number;
  private readonly orbitDampLambda: number;

  private input: CameraControllerInput = { panX: 0, panY: 0, yaw: 0, fast: false };

  // 临界阻尼速度状态（角速度 rad/s 及其一阶变化率）
  private panVx = 0;
  private panVxRate = 0;
  private panVy = 0;
  private panVyRate = 0;
  private yawVel = 0;
  private yawVelRate = 0;

  // RMB / MMB 轨道拖拽阻尼缓冲
  private orbitTargetBaseTilt: number | null = null;
  private orbitPendingYaw = 0;

  // 热循环零分配 scratch
  private readonly scratchAxis = new THREE.Vector3();
  private readonly scratchPanQuat = new THREE.Quaternion();
  private readonly scratchYawQuat = new THREE.Quaternion();
  private readonly scratchCombinedQuat = new THREE.Quaternion();

  constructor(options: SphereCameraControllerOptions = {}) {
    this.radius = Math.max(options.radius ?? DEFAULT_PLANET_RADIUS, 1);
    this.deterministic = Boolean(options.frozen || options.reducedMotion);
    this.panAccelTime = options.panAccelTime ?? 0.085;
    this.panDecelTime = options.panDecelTime ?? 0.14;
    this.yawSpeed = options.yawSpeed ?? 1.65;
    this.yawAccelTime = options.yawAccelTime ?? 0.08;
    this.yawDecelTime = options.yawDecelTime ?? 0.13;
    this.orbitYawSensitivity = options.orbitYawSensitivity ?? 0.0055;
    this.orbitPitchSensitivity = options.orbitPitchSensitivity ?? 0.0045;
    this.orbitDampLambda = options.orbitDampLambda ?? 28;
  }

  /** 动态更新确定性模式（`?freeze=1` 或 `prefers-reduced-motion` 变更）。 */
  setDeterministic(deterministic: boolean): void {
    this.deterministic = deterministic;
    if (deterministic) {
      this.panVx = 0;
      this.panVxRate = 0;
      this.panVy = 0;
      this.panVyRate = 0;
      this.yawVel = 0;
      this.yawVelRate = 0;
    }
  }

  /** 更新键盘持续输入（WASD / Arrows / Q-E / Shift）。 */
  setKeyInput(partial: Partial<CameraControllerInput>): void {
    if (partial.panX !== undefined) this.input.panX = THREE.MathUtils.clamp(partial.panX, -1, 1);
    if (partial.panY !== undefined) this.input.panY = THREE.MathUtils.clamp(partial.panY, -1, 1);
    if (partial.yaw !== undefined) this.input.yaw = THREE.MathUtils.clamp(partial.yaw, -1, 1);
    if (partial.fast !== undefined) this.input.fast = Boolean(partial.fast);
  }

  /** 清空全部按键与速度状态（窗口失焦 / 场景切换 / 外部强制中断）。 */
  clearInputs(): void {
    this.input = { panX: 0, panY: 0, yaw: 0, fast: false };
    this.panVx = 0;
    this.panVxRate = 0;
    this.panVy = 0;
    this.panVyRate = 0;
    this.yawVel = 0;
    this.yawVelRate = 0;
    this.orbitTargetBaseTilt = null;
    this.orbitPendingYaw = 0;
  }

  /** 外部显式修改 `baseTilt`（如设置滑条或 `setTilt`）时同步取消挂起的轨道俯仰阻尼。 */
  syncBaseTilt(baseTilt: number): void {
    if (this.orbitTargetBaseTilt !== null) {
      this.orbitTargetBaseTilt = THREE.MathUtils.clamp(baseTilt, 0, MAX_CAMERA_TILT);
    }
  }

  /**
   * 消费一次 RMB / MMB 轨道拖拽像素增量：
   * - 水平右拖（`dxPx > 0`）→ 顺时针观察（世界绕 `+Z` 正转）；
   * - 垂直上拖（`dyPx < 0`）→ 视角压低望向地平线（`baseTilt` 增大），下拖（`dyPx > 0`）→ 抬高俯视。
   * 返回本次计算出的目标 `baseTilt` 与 `deltaYaw`（阻尼平滑将在 `step()` 中应用）。
   */
  applyOrbitDrag(
    dxPx: number,
    dyPx: number,
    currentBaseTilt: number,
  ): { deltaYaw: number; targetBaseTilt: number } {
    const safeDx = Number.isFinite(dxPx) ? dxPx : 0;
    const safeDy = Number.isFinite(dyPx) ? dyPx : 0;
    const base = this.orbitTargetBaseTilt ?? THREE.MathUtils.clamp(currentBaseTilt, 0, MAX_CAMERA_TILT);
    const deltaYaw = safeDx * this.orbitYawSensitivity;
    const targetBaseTilt = THREE.MathUtils.clamp(base - safeDy * this.orbitPitchSensitivity, 0, MAX_CAMERA_TILT);
    this.orbitPendingYaw += deltaYaw;
    this.orbitTargetBaseTilt = targetBaseTilt;
    return { deltaYaw, targetBaseTilt };
  }

  /** 结束一次 RMB/MMB 轨道拖拽（若希望立刻定格可传 `snap = true`）。 */
  endOrbitDrag(snap = false): void {
    if (snap) {
      this.orbitTargetBaseTilt = null;
      this.orbitPendingYaw = 0;
    }
  }

  get panVelocity(): { x: number; y: number } {
    return { x: this.panVx, y: this.panVy };
  }

  get yawVelocity(): number {
    return this.yawVel;
  }

  /** 是否存在未结算的键盘输入、滑行惯性或轨道拖拽阻尼。 */
  get active(): boolean {
    return (
      this.input.panX !== 0
      || this.input.panY !== 0
      || this.input.yaw !== 0
      || Math.hypot(this.panVx, this.panVy) > 1e-5
      || Math.abs(this.yawVel) > 1e-5
      || Math.abs(this.orbitPendingYaw) > 1e-6
      || this.orbitTargetBaseTilt !== null
    );
  }

  /**
   * 推进一帧连续相机控制，写入 `out` 并返回本帧是否产生有效变化。
   *
   * 确定性模式（`?freeze=1` / `prefers-reduced-motion`）：
   * - 按键有输入时直接按目标角速度步进，松手即刻归零无滑行；
   * - RMB/MMB 轨道拖拽直接一步到位无延迟尾迹。
   */
  step(
    dt: number,
    state: { altitude: number; baseTilt: number; tileScale?: number },
    out: CameraControllerStepOutput,
  ): boolean {
    if (!(dt > 0) || !Number.isFinite(dt)) return false;
    const clampedDt = Math.min(dt, 0.1);
    let changed = false;

    // 1. 归一化 WASD / 方向键目标角速度
    let dirX = this.input.panX;
    let dirY = this.input.panY;
    const dirLen = Math.hypot(dirX, dirY);
    if (dirLen > 1) {
      dirX /= dirLen;
      dirY /= dirLen;
    }
    const maxPanSpeed = panAngularSpeedForAltitude(state.altitude, this.radius, this.input.fast);
    const targetVx = dirX * maxPanSpeed;
    const targetVy = dirY * maxPanSpeed;

    if (this.deterministic) {
      this.panVx = targetVx;
      this.panVxRate = 0;
      this.panVy = targetVy;
      this.panVyRate = 0;
    } else {
      const panSmooth = dirLen > 0 ? this.panAccelTime : this.panDecelTime;
      const sx = criticallyDampedSpring(this.panVx, targetVx, this.panVxRate, panSmooth, clampedDt);
      const sy = criticallyDampedSpring(this.panVy, targetVy, this.panVyRate, panSmooth, clampedDt);
      this.panVx = sx.value;
      this.panVxRate = sx.rate;
      this.panVy = sy.value;
      this.panVyRate = sy.rate;
      if (dirLen === 0 && Math.hypot(this.panVx, this.panVy) < 1e-5 && Math.hypot(this.panVxRate, this.panVyRate) < 1e-4) {
        this.panVx = 0;
        this.panVxRate = 0;
        this.panVy = 0;
        this.panVyRate = 0;
      }
    }

    // 2. Q / E 航向角速度
    const targetYawVel = this.input.yaw * this.yawSpeed * (this.input.fast ? 1.5 : 1);
    if (this.deterministic) {
      this.yawVel = targetYawVel;
      this.yawVelRate = 0;
    } else {
      const yawSmooth = this.input.yaw !== 0 ? this.yawAccelTime : this.yawDecelTime;
      const syaw = criticallyDampedSpring(this.yawVel, targetYawVel, this.yawVelRate, yawSmooth, clampedDt);
      this.yawVel = syaw.value;
      this.yawVelRate = syaw.rate;
      if (this.input.yaw === 0 && Math.abs(this.yawVel) < 1e-5 && Math.abs(this.yawVelRate) < 1e-4) {
        this.yawVel = 0;
        this.yawVelRate = 0;
      }
    }

    // 3. RMB / MMB 轨道航向 + 俯仰阻尼
    let orbitYawStep = 0;
    if (Math.abs(this.orbitPendingYaw) > 1e-7) {
      if (this.deterministic) {
        orbitYawStep = this.orbitPendingYaw;
        this.orbitPendingYaw = 0;
      } else {
        const remaining = dampValue(this.orbitPendingYaw, 0, this.orbitDampLambda, clampedDt);
        orbitYawStep = this.orbitPendingYaw - remaining;
        this.orbitPendingYaw = Math.abs(remaining) < 1e-6 ? 0 : remaining;
      }
    }

    if (this.orbitTargetBaseTilt !== null) {
      const targetTilt = this.orbitTargetBaseTilt;
      let nextBaseTilt: number;
      if (this.deterministic) {
        nextBaseTilt = targetTilt;
        this.orbitTargetBaseTilt = null;
      } else {
        nextBaseTilt = dampValue(state.baseTilt, targetTilt, this.orbitDampLambda, clampedDt);
        if (Math.abs(nextBaseTilt - targetTilt) < 1e-4) {
          nextBaseTilt = targetTilt;
          this.orbitTargetBaseTilt = null;
        }
      }
      out.baseTilt = nextBaseTilt;
      if (state.tileScale !== undefined) {
        out.tilt = cinematicTiltForAltitude(state.altitude, nextBaseTilt, state.tileScale);
      }
      changed = true;
    }

    // 4. 合成大圆平移 + 绕地表法线航向增量四元数
    // 相机向 (+X右, +Y上) 移动时，世界绕轴 (+panVy, -panVx, 0) 旋转（与 PlanetThreeScene 坐标系严格对齐）。
    const panAngle = Math.hypot(this.panVx, this.panVy) * clampedDt;
    const totalYawAngle = this.yawVel * clampedDt + orbitYawStep;
    const hasPan = panAngle > 1e-7;
    const hasYaw = Math.abs(totalYawAngle) > 1e-7;

    if (hasPan || hasYaw) {
      this.scratchCombinedQuat.identity();
      if (hasPan) {
        this.scratchAxis.set(this.panVy, -this.panVx, 0).normalize();
        this.scratchPanQuat.setFromAxisAngle(this.scratchAxis, panAngle);
        this.scratchCombinedQuat.premultiply(this.scratchPanQuat);
      }
      if (hasYaw) {
        this.scratchYawQuat.setFromAxisAngle(FRONT, totalYawAngle);
        this.scratchCombinedQuat.premultiply(this.scratchYawQuat);
      }
      out.quaternionDelta = (out.quaternionDelta ?? new THREE.Quaternion()).copy(this.scratchCombinedQuat);
      changed = true;
    }

    return changed;
  }
}

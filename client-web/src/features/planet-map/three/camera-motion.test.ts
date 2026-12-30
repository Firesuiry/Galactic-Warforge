import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import {
  CameraMotion,
  cinematicFovForAltitude,
  cinematicTiltForAltitude,
  computeBlendedLookTarget,
  computeHorizonLookAhead,
  computeOrbitBlend,
  computeWheelZoomFactor,
  dampValue,
  EASING,
  HORIZON_LOOKAHEAD_START_TILT,
  MAX_CAMERA_TILT,
  MOTION,
  ORBIT_BLEND_END_ALTITUDE,
  ORBIT_BLEND_START_ALTITUDE,
  type MotionOutput,
} from './camera-motion';

/** 用固定步长把补间跑完，返回每帧的采样（3A §9：测试钩子立即生效，只有 UI 路径走这里）。 */
function run(motion: CameraMotion, out: MotionOutput, from: number, to: number, stepMs: number) {
  const frames: MotionOutput[] = [];
  for (let now = from; now <= to; now += stepMs) {
    const frame: MotionOutput = {};
    motion.sample(now, stepMs / 1000, frame);
    frames.push({ ...frame });
  }
  void out;
  return frames;
}

describe('镜头手感（3A §9 + AAA/DSP 连续轨道过渡）', () => {
  it('滚轮缩放：180ms 内从起点缓动到终点，结束即停', () => {
    const motion = new CameraMotion();
    motion.tweenAltitude(10, 20, 0);
    const frames = run(motion, {}, 0, 260, 16);
    const values = frames.map(f => f.altitude).filter((v): v is number => v !== undefined);
    // 单调递增、首帧不到终点、180ms 后落位。
    for (let i = 1; i < values.length; i++) expect(values[i]).toBeGreaterThanOrEqual(values[i - 1]);
    expect(values[0]).toBeLessThan(20);
    expect(values.at(-1)).toBeCloseTo(20, 5);
    expect(motion.active).toBe(false);
  });

  it('缓动曲线单调且两端为 0/1', () => {
    for (const ease of [EASING.outCubic, EASING.outQuart, EASING.inOutCubic]) {
      expect(ease(0)).toBeCloseTo(0, 6);
      expect(ease(1)).toBeCloseTo(1, 6);
      let previous = 0;
      for (let i = 1; i <= 10; i++) {
        const value = ease(i / 10);
        expect(value).toBeGreaterThanOrEqual(previous);
        previous = value;
      }
    }
  });

  it('视角切换：600ms 内高度/俯仰/朝向一起插值，groundView 在补间期间固定', () => {
    const motion = new CameraMotion();
    const from = { altitude: 10, tilt: 0, groundView: false, quaternion: new THREE.Quaternion() };
    const to = { altitude: 300, tilt: 1.1, groundView: true, quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2) };
    motion.tweenView(from, to, 0);
    const frames = run(motion, {}, 0, 700, 16);
    const mid = frames[10];
    expect(mid.altitude).toBeGreaterThan(10);
    expect(mid.altitude).toBeLessThan(300);
    expect(mid.groundView).toBe(true);
    const lastAltitude = frames.map(f => f.altitude).filter((v): v is number => v !== undefined).at(-1);
    const lastTilt = frames.map(f => f.tilt).filter((v): v is number => v !== undefined).at(-1);
    expect(lastAltitude).toBeCloseTo(300, 5);
    expect(lastTilt).toBeCloseTo(1.1, 5);
    expect(motion.active).toBe(false);
  });

  it('拖拽惯性：约 300ms 后停止，且总转角有界', () => {
    const motion = new CameraMotion();
    motion.startInertia(2, 1, 0);
    let total = 0;
    const identity = new THREE.Quaternion();
    for (let now = 0; now <= 400; now += 16) {
      const out: MotionOutput = {};
      motion.sample(now, 0.016, out);
      // 惯性是增量（审查 P0-1）：绝不能写绝对姿态 quaternion。
      expect(out.quaternion).toBeUndefined();
      if (out.quaternionDelta) total += identity.angleTo(out.quaternionDelta);
    }
    expect(total).toBeGreaterThan(0);
    // 角速度 2 rad/s、τ=0.1s：积分上界约 0.3 rad，留余量。
    expect(total).toBeLessThan(0.5);
    expect(motion.active).toBe(false);
  });

  it('惯性每帧转角等于解析值 v·τ·(e^{-t/τ}−e^{-(t+dt)/τ})（审查 P0-2：不得被自乘）', () => {
    const motion = new CameraMotion();
    const vx = 2;
    motion.startInertia(vx, 0, 0);
    const identity = new THREE.Quaternion();
    const decay = (t: number) => Math.exp(-t / MOTION.inertiaTau);
    for (let i = 0; i < 5; i++) {
      const now = i * 16;
      const out: MotionOutput = {};
      motion.sample(now, 0.016, out);
      const expected = vx * MOTION.inertiaTau * (decay(now / 1000) - decay((now + 16) / 1000));
      expect(identity.angleTo(out.quaternionDelta!)).toBeCloseTo(expected, 5);
    }
  });

  it('拖拽松手后第一帧只转动增量，不重置已有姿态（审查 P0-1）', () => {
    const motion = new CameraMotion();
    const world = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 1.2);
    const before = world.clone();
    motion.startInertia(2, 1, 0);
    const out: MotionOutput = {};
    motion.sample(0, 0.016, out);
    if (out.quaternion) world.copy(out.quaternion);
    if (out.quaternionDelta) world.premultiply(out.quaternionDelta);
    expect(before.angleTo(world)).toBeLessThan(0.05);
    expect(before.angleTo(world)).toBeGreaterThan(0);
  });

  it('多帧惯性每帧转角等于解析增量，姿态单调累积（审查 P0-1/P0-2 的逐帧断言）', () => {
    const motion = new CameraMotion();
    const world = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.4, 1.2, -0.3));
    motion.startInertia(1.5, 0.7, 0);
    const decay = (t: number) => Math.exp(-t / MOTION.inertiaTau);
    const expected: number[] = [];
    let previous = world.clone();
    for (let i = 0; i < 8; i++) {
      const now = i * 16;
      const out: MotionOutput = {};
      motion.sample(now, 0.016, out);
      expect(out.quaternion).toBeUndefined();
      world.premultiply(out.quaternionDelta!);
      const step = previous.angleTo(world);
      const expectedStep = Math.hypot(1.5, 0.7) * MOTION.inertiaTau * (decay(now / 1000) - decay((now + 16) / 1000));
      expect(step).toBeCloseTo(expectedStep, 4);
      expect(step).toBeLessThan(0.05);
      expected.push(step);
      previous = world.clone();
    }
    for (let i = 1; i < expected.length; i++) expect(expected[i]).toBeLessThan(expected[i - 1]);
  });

  it('取消后不再驱动任何字段', () => {
    const motion = new CameraMotion();
    motion.tweenAltitude(10, 300, 0);
    motion.startInertia(3, 3, 0);
    motion.cancel();
    const out: MotionOutput = {};
    expect(motion.sample(100, 0.016, out)).toBe(false);
    expect(out).toEqual({});
    expect(motion.active).toBe(false);
    expect(MOTION.view).toBe(600);
  });

  it('连续滚轮 retargetAltitude 累积目标且不丢行程，outQuart 单调收敛', () => {
    expect(EASING.outQuart(0)).toBe(0);
    expect(EASING.outQuart(1)).toBe(1);
    expect(EASING.outQuart(0.5)).toBeGreaterThan(EASING.outCubic(0.5));
    const motion = new CameraMotion();
    const firstTarget = motion.retargetAltitude(40, 1.25, 4, 300, 0);
    expect(firstTarget).toBeCloseTo(32, 5);
    expect(motion.pendingAltitudeTarget).toBeCloseTo(32, 5);
    const secondTarget = motion.retargetAltitude(38, 1.25, 4, 300, 40);
    expect(secondTarget).toBeCloseTo(32 / 1.25, 5);
    expect(secondTarget).toBeLessThan(firstTarget);
  });

  it('retargetAltitude 绝不打断正在进行的拖拽惯性与视角朝向飞行', () => {
    const motion = new CameraMotion();
    motion.startInertia(1.8, -0.9, 0);
    expect(motion.hasInertia).toBe(true);
    motion.retargetAltitude(40, 1.25, 4, 300, 32);
    expect(motion.hasInertia).toBe(true);
    const outInertia: MotionOutput = {};
    expect(motion.sample(48, 0.016, outInertia)).toBe(true);
    expect(outInertia.altitude).toBeDefined();
    expect(outInertia.quaternionDelta).toBeDefined();

    // 正在执行 tweenView 朝向补间时滚轮缩放，rotation 不被打断
    const motion2 = new CameraMotion();
    motion2.tweenView(
      { altitude: 200, tilt: 0, groundView: false, quaternion: new THREE.Quaternion() },
      { altitude: 20, tilt: 0.65, groundView: true, quaternion: new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 1) },
      0,
    );
    expect(motion2.hasRotationTween).toBe(true);
    motion2.retargetAltitude(120, 1.4, 4, 300, 100);
    expect(motion2.hasRotationTween).toBe(true);
    const outRot: MotionOutput = {};
    expect(motion2.sample(150, 0.016, outRot)).toBe(true);
    expect(outRot.quaternion).toBeDefined();
    expect(outRot.altitude).toBeDefined();
  });

  it('computeOrbitBlend 在 115..205 连续平滑过渡，两端严格 0/1', () => {
    expect(computeOrbitBlend(0)).toBe(0);
    expect(computeOrbitBlend(ORBIT_BLEND_START_ALTITUDE)).toBe(0);
    expect(computeOrbitBlend(160)).toBeCloseTo(0.5, 4);
    expect(computeOrbitBlend(ORBIT_BLEND_END_ALTITUDE)).toBe(1);
    expect(computeOrbitBlend(400)).toBe(1);
    expect(computeOrbitBlend(Number.NaN)).toBe(0);
    let prev = 0;
    for (let alt = 115; alt <= 205; alt += 5) {
      const b = computeOrbitBlend(alt);
      expect(b).toBeGreaterThanOrEqual(prev);
      prev = b;
    }
  });

  it('连续 DSP 高度→俯仰曲线（1.12 → 0.65 → 0）无僵死平台且兼容多种 tileScale', () => {
    const tileScale = 1;
    const base = 0.62;
    expect(cinematicTiltForAltitude(30, base, tileScale)).toBeCloseTo(base, 6);
    const mid = cinematicTiltForAltitude(12, base, tileScale);
    const low = cinematicTiltForAltitude(3, base, tileScale);
    expect(mid).toBeGreaterThan(base);
    expect(low).toBeGreaterThan(mid);
    expect(low).toBeLessThanOrEqual(MOTION.pitchCurveMax);
    expect(dampValue(10, 20, 8, 0.016)).toBeGreaterThan(10);
    expect(dampValue(10, 20, 8, 0)).toBe(10);

    // 默认 baseTilt=0.65：近地达 1.12 → 中景 0.65 → 高空平滑回正到 0（不僵死在 0.65）
    expect(cinematicTiltForAltitude(3.5, 0.65, 1)).toBeCloseTo(1.12, 4);
    expect(cinematicTiltForAltitude(35, 0.65, 1)).toBeCloseTo(0.65, 4);
    const highAltTilt = cinematicTiltForAltitude(110, 0.65, 1);
    expect(highAltTilt).toBeLessThan(0.65);
    expect(highAltTilt).toBeGreaterThan(0);
    expect(cinematicTiltForAltitude(205, 0.65, 1)).toBeCloseTo(0, 6);
    expect(cinematicTiltForAltitude(300, 0.65, 1)).toBeCloseTo(0, 6);

    // 全程单调非递增（含大 tileScale=10 的小星球场景）
    for (const scale of [1, 2.5, 10]) {
      let previous = Infinity;
      for (let alt = 2; alt <= 260; alt += 4) {
        const tilt = cinematicTiltForAltitude(alt, 0.65, scale);
        expect(tilt).toBeLessThanOrEqual(previous + 1e-6);
        previous = tilt;
      }
      expect(cinematicTiltForAltitude(220, 0.65, scale)).toBeCloseTo(0, 6);
    }
  });

  it('computeBlendedLookTarget 在地面→轨道连续过渡，杜绝第 1 帧 lookAt 跳变', () => {
    const ground = computeBlendedLookTarget(1.0, 12, 100);
    expect(ground.y).toBeGreaterThan(0);
    expect(ground.z).toBeGreaterThan(100);

    const mid = computeBlendedLookTarget(0.5, 160, 100);
    expect(mid.z).toBeGreaterThan(0);
    expect(mid.z).toBeLessThan(100);

    const orbit = computeBlendedLookTarget(0.65, 220, 100);
    expect(orbit).toEqual({ y: 0, z: 0 });
  });

  it('computeWheelZoomFactor 高空加速缩放：6–8 格滚轮从常规地面拉至全球轨道', () => {
    const lowFactor = computeWheelZoomFactor(120, 5);
    const highFactor = computeWheelZoomFactor(120, 120);
    // 缩小时 factor < 1，且高空每格缩放比例更大（factor 更小）
    expect(lowFactor).toBeLessThan(1);
    expect(highFactor).toBeLessThan(lowFactor);

    // 从默认战术高度 16 出发，8 格标准滚轮（deltaY=120）内直达全球轨道（≥205）
    let alt = 16;
    let ticks = 0;
    while (alt < 205 && ticks < 20) {
      alt = Math.min(430, alt / computeWheelZoomFactor(120, alt));
      ticks++;
    }
    expect(ticks).toBeGreaterThanOrEqual(4);
    expect(ticks).toBeLessThanOrEqual(8);

    // 即使从极近地表 4.2 出发，8 格 120px 滚轮也到达全球轨道
    let closeAlt = 4.2;
    for (let i = 0; i < 8; i++) {
      closeAlt = Math.min(430, closeAlt / computeWheelZoomFactor(120, closeAlt));
    }
    expect(closeAlt).toBeGreaterThanOrEqual(205);
  });

  it('滚轮防飞逸：单次异常峰值 deltaY 与短时高频连发不会瞬间从地表冲顶到整星视图', () => {
    // 异常大 deltaY（如触控板峰值 1200）被钳制在 wheelMaxSingleDelta，单步不会直接跳成整星
    const spikeFactor = computeWheelZoomFactor(1200, 16, 2.5, 430);
    expect(16 / spikeFactor).toBeLessThan(40);

    // 同一帧/几十毫秒内高频连发 10 次滚轮事件，目标高度受 wheelMaxLeadRatio 限制不会瞬间飞到 300+
    const motion = new CameraMotion();
    let target = 16;
    for (let i = 0; i < 10; i++) {
      target = motion.retargetWheelAltitude(16, 240, 2.5, 430, i * 8);
    }
    expect(target).toBeLessThanOrEqual(16 * MOTION.wheelMaxLeadRatio + 1e-6);
    expect(target).toBeLessThan(60);
  });

  it('地平线前视偏移：tilt ≤ 0.7 或全球视角恒为 0，高倾角（0.7..1.24）平滑单调展开', () => {
    expect(MAX_CAMERA_TILT).toBeCloseTo(1.24, 6);
    expect(computeHorizonLookAhead(0.65, 10, true)).toEqual({ forwardY: 0, liftZ: 0 });
    expect(computeHorizonLookAhead(HORIZON_LOOKAHEAD_START_TILT, 10, true)).toEqual({ forwardY: 0, liftZ: 0 });
    expect(computeHorizonLookAhead(1.24, 300, false)).toEqual({ forwardY: 0, liftZ: 0 });

    const hero = computeHorizonLookAhead(0.90, 8, true);
    const bus = computeHorizonLookAhead(1.04, 8, true);
    const epic = computeHorizonLookAhead(1.10, 8, true);
    const max = computeHorizonLookAhead(MAX_CAMERA_TILT, 8, true);
    expect(hero.forwardY).toBeGreaterThan(0);
    expect(bus.forwardY).toBeGreaterThan(hero.forwardY);
    expect(epic.forwardY).toBeGreaterThan(bus.forwardY);
    expect(max.forwardY).toBeGreaterThan(epic.forwardY);
    expect(max.liftZ).toBeGreaterThan(0);
  });

  it('高度自适应 FOV：近景紧凑建筑感、远景宏大宽幅、全球视角平稳收敛回 43°', () => {
    const closeFov = cinematicFovForAltitude(4, 1, true, 0.9);
    const midFov = cinematicFovForAltitude(18, 1, true, 0.7);
    const wideFov = cinematicFovForAltitude(70, 1, true, 0.6);
    const epicFov = cinematicFovForAltitude(70, 1, true, 1.24);
    const orbitFov = cinematicFovForAltitude(300, 1, false, 0);
    expect(closeFov).toBeLessThan(midFov);
    expect(wideFov).toBeGreaterThan(midFov);
    expect(epicFov).toBeGreaterThanOrEqual(wideFov);
    expect(epicFov).toBeLessThanOrEqual(48);
    expect(orbitFov).toBeCloseTo(43, 6);
  });
});

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import {
  computeCursorAnchoredZoomDelta,
  computeSurfaceArcballDragDelta,
  criticallyDampedSpring,
  DEFAULT_PLANET_RADIUS,
  intersectNdcWithSphere,
  panAngularSpeedForAltitude,
  resolveAnchoredZoomTilt,
  SphereCameraController,
  type CameraControllerStepOutput,
  type PlanetCameraPoseInput,
} from './camera-controller';
import {
  cinematicFovForAltitude,
  cinematicTiltForAltitude,
  computeBlendedLookTarget,
  computeOrbitBlend,
  computeWheelZoomFactor,
  MAX_CAMERA_TILT,
} from './camera-motion';

const FRONT = new THREE.Vector3(0, 0, 1);

/** 用真实 Three PerspectiveCamera 按场景完全一致的规则投影球面外层点到 NDC。 */
function projectOuterNormalToNdc(normal: THREE.Vector3, pose: PlanetCameraPoseInput): { x: number; y: number } {
  const radius = pose.radius ?? DEFAULT_PLANET_RADIUS;
  const blend = pose.orbitBlend ?? computeOrbitBlend(pose.altitude);
  const effTilt = pose.tilt * (1 - blend);
  const camera = new THREE.PerspectiveCamera(pose.fov, pose.aspect, 0.01, 2000);
  camera.position.set(0, -Math.sin(effTilt) * pose.altitude, radius + Math.cos(effTilt) * pose.altitude);
  const look = computeBlendedLookTarget(pose.tilt, pose.altitude, radius, blend);
  camera.lookAt(0, look.y, look.z);
  camera.updateMatrixWorld();
  camera.updateProjectionMatrix();
  const projected = normal.clone().multiplyScalar(radius).project(camera);
  return { x: projected.x, y: projected.y };
}

describe('SphereCameraController 与 AAA 球面数学助手', () => {
  it('临界阻尼弹簧无过冲、单调收敛到目标值', () => {
    let value = 0;
    let rate = 0;
    for (let i = 0; i < 60; i++) {
      const next = criticallyDampedSpring(value, 1, rate, 0.085, 0.016);
      expect(next.value).toBeGreaterThanOrEqual(value - 1e-6);
      expect(next.value).toBeLessThanOrEqual(1.0001);
      value = next.value;
      rate = next.rate;
    }
    expect(value).toBeCloseTo(1, 3);
  });

  it('WASD 大圆平移：高度自适应速度、对角线归一化、松手平滑滑行并最终停止', () => {
    const lowSpeed = panAngularSpeedForAltitude(6, 100);
    const highSpeed = panAngularSpeedForAltitude(80, 100);
    const boostSpeed = panAngularSpeedForAltitude(16, 100, true);
    expect(highSpeed).toBeGreaterThan(lowSpeed * 5);
    expect(boostSpeed).toBeGreaterThan(panAngularSpeedForAltitude(16, 100, false));

    const ctrl = new SphereCameraController({ radius: 100 });
    const world = new THREE.Quaternion();
    // 按下 W（panY = +1）：镜头上移，地表法线应朝 -Y 旋入中心（屏幕上方格移到中心）
    ctrl.setKeyInput({ panY: 1, panX: 0 });
    for (let i = 0; i < 15; i++) {
      const out: CameraControllerStepOutput = {};
      expect(ctrl.step(0.016, { altitude: 20, baseTilt: 0.65 }, out)).toBe(true);
      expect(out.quaternionDelta).toBeDefined();
      world.premultiply(out.quaternionDelta!);
    }
    // 检验旋转方向：先前在 +Y 偏北的球面点旋转后更靠近 FRONT(+Z)
    const northPoint = new THREE.Vector3(0, 0.2, Math.sqrt(1 - 0.04));
    const movedNorth = northPoint.clone().applyQuaternion(world);
    expect(movedNorth.z).toBeGreaterThan(northPoint.z);

    // 松手后仍有滑行惯性，但最终平稳衰减归零
    ctrl.setKeyInput({ panY: 0, panX: 0 });
    const firstGlide: CameraControllerStepOutput = {};
    expect(ctrl.step(0.016, { altitude: 20, baseTilt: 0.65 }, firstGlide)).toBe(true);
    expect(firstGlide.quaternionDelta).toBeDefined();

    for (let i = 0; i < 120; i++) {
      ctrl.step(0.016, { altitude: 20, baseTilt: 0.65 }, {});
    }
    expect(ctrl.active).toBe(false);
    expect(ctrl.panVelocity).toEqual({ x: 0, y: 0 });

    // 对角线 W+D 归一化：速度模长不超过单轴最大速度
    const diag = new SphereCameraController({ radius: 100 });
    diag.setKeyInput({ panX: 1, panY: 1 });
    for (let i = 0; i < 40; i++) diag.step(0.016, { altitude: 20, baseTilt: 0.65 }, {});
    const diagMag = Math.hypot(diag.panVelocity.x, diag.panVelocity.y);
    expect(diagMag).toBeCloseTo(panAngularSpeedForAltitude(20, 100), 2);
  });

  it('Q / E 绕局部地表法线（+Z）连续平滑旋转，保持焦点中心不动', () => {
    const ctrl = new SphereCameraController({ radius: 100 });
    const world = new THREE.Quaternion();
    ctrl.setKeyInput({ yaw: 1 }); // E：顺时针观察（世界绕 +Z 正转）
    for (let i = 0; i < 20; i++) {
      const out: CameraControllerStepOutput = {};
      ctrl.step(0.016, { altitude: 20, baseTilt: 0.65 }, out);
      if (out.quaternionDelta) world.premultiply(out.quaternionDelta);
    }
    // 中心法线 FRONT 严格保持不变
    const centerAfter = FRONT.clone().applyQuaternion(world);
    expect(centerAfter.distanceTo(FRONT)).toBeLessThan(1e-5);
    // 非中心参考点已绕 +Z 旋转
    const refAfter = new THREE.Vector3(1, 0, 0).applyQuaternion(world);
    expect(refAfter.y).toBeGreaterThan(0.2);
  });

  it('RMB/MMB 轨道拖拽：实时阻尼更新 baseTilt（钳位 0..MAX_CAMERA_TILT）并产生航向增量', () => {
    const ctrl = new SphereCameraController({ radius: 100 });
    let baseTilt = 0.65;
    // 上拖 dy=-80 → 俯仰增大；右拖 dx=+60 → 航向旋转
    const preview = ctrl.applyOrbitDrag(60, -80, baseTilt);
    expect(preview.targetBaseTilt).toBeGreaterThan(0.65);
    expect(preview.targetBaseTilt).toBeLessThanOrEqual(MAX_CAMERA_TILT);
    expect(preview.deltaYaw).toBeGreaterThan(0);

    let totalYaw = 0;
    const id = new THREE.Quaternion();
    for (let i = 0; i < 40; i++) {
      const out: CameraControllerStepOutput = {};
      ctrl.step(0.016, { altitude: 20, baseTilt, tileScale: 1 }, out);
      if (out.baseTilt !== undefined) baseTilt = out.baseTilt;
      if (out.quaternionDelta) totalYaw += id.angleTo(out.quaternionDelta);
    }
    expect(baseTilt).toBeCloseTo(preview.targetBaseTilt, 3);
    expect(totalYaw).toBeCloseTo(preview.deltaYaw, 2);

    // 极端拖拽严格钳位到 [0, MAX_CAMERA_TILT]
    const clampedHigh = ctrl.applyOrbitDrag(0, -10_000, baseTilt);
    expect(clampedHigh.targetBaseTilt).toBe(MAX_CAMERA_TILT);
    const clampedLow = ctrl.applyOrbitDrag(0, 10_000, baseTilt);
    expect(clampedLow.targetBaseTilt).toBe(0);
  });

  it('光标锚定滚轮缩放：不同倾角与屏幕偏心点缩放前后，光标下地形点投影误差 < 1e-4 NDC', () => {
    const cases: Array<{ ndcX: number; ndcY: number; tilt: number; fromAlt: number; toAlt: number }> = [
      { ndcX: 0.45, ndcY: -0.25, tilt: 0, fromAlt: 40, toAlt: 15 },
      { ndcX: -0.52, ndcY: 0.30, tilt: 0.65, fromAlt: 36, toAlt: 12 },
      { ndcX: 0.35, ndcY: -0.35, tilt: 1.05, fromAlt: 24, toAlt: 8 },
      { ndcX: -0.4, ndcY: 0.2, tilt: 0.65, fromAlt: 12, toAlt: 36 },
      // 从全球轨道向偏心大陆俯冲缩放
      { ndcX: 0.25, ndcY: 0.15, tilt: 0.65, fromAlt: 260, toAlt: 80 },
    ];

    for (const c of cases) {
      const fromPose: PlanetCameraPoseInput = { altitude: c.fromAlt, tilt: c.tilt, fov: 43, aspect: 16 / 9, radius: 100 };
      const toPose: PlanetCameraPoseInput = { altitude: c.toAlt, tilt: c.tilt, fov: 43, aspect: 16 / 9, radius: 100 };
      const hitBefore = intersectNdcWithSphere(c.ndcX, c.ndcY, fromPose);
      expect(hitBefore).not.toBeNull();

      const deltaQ = computeCursorAnchoredZoomDelta(c.ndcX, c.ndcY, fromPose, toPose);
      expect(deltaQ).not.toBeNull();

      // 验证应用 deltaQ 后，原先处于 hitBefore.normal 的地形点在 toPose 下仍精确投影回 (ndcX, ndcY)
      const movedNormal = hitBefore!.normal.clone().applyQuaternion(deltaQ!);
      const ndcAfter = projectOuterNormalToNdc(movedNormal, toPose);
      expect(ndcAfter.x).toBeCloseTo(c.ndcX, 4);
      expect(ndcAfter.y).toBeCloseTo(c.ndcY, 4);
    }

    // 光标落在球外太空时优雅返回 null（退化为中心缩放）
    const spacePose: PlanetCameraPoseInput = { altitude: 300, tilt: 0, fov: 43, aspect: 16 / 9, radius: 100 };
    expect(computeCursorAnchoredZoomDelta(0.95, 0.95, spacePose, { ...spacePose, altitude: 220 })).toBeNull();
  });

  it('地表锚定轨迹球 LMB 拖拽：高倾角（tilt = 0.95）下抓起的地表点紧跟指针无纵向打滑', () => {
    const pose: PlanetCameraPoseInput = { altitude: 18, tilt: 0.95, fov: 43, aspect: 16 / 9, radius: 100 };
    const prevNdc = { x: -0.2, y: -0.35 };
    const currNdc = { x: 0.12, y: 0.08 };
    const hitStart = intersectNdcWithSphere(prevNdc.x, prevNdc.y, pose);
    expect(hitStart).not.toBeNull();

    const drag = computeSurfaceArcballDragDelta(prevNdc.x, prevNdc.y, currNdc.x, currNdc.y, pose, 0.016);
    expect(drag.anchored).toBe(true);
    // 校验应用增量后，抓起的地形点精确落到 currNdc
    const draggedNormal = hitStart!.normal.clone().applyQuaternion(drag.quaternionDelta);
    const projected = projectOuterNormalToNdc(draggedNormal, pose);
    expect(projected.x).toBeCloseTo(currNdc.x, 4);
    expect(projected.y).toBeCloseTo(currNdc.y, 4);

    // 校验惯性速度符号：右拖 (+dNdcX) → vx > 0；上拖 (+dNdcY) → vy < 0
    expect(drag.vx).toBeGreaterThan(0);
    expect(drag.vy).toBeLessThan(0);

    // 指针落在太空时走倾角补偿回退，仍然返回有效四元数且 anchored=false
    const orbitPose: PlanetCameraPoseInput = { altitude: 300, tilt: 0, fov: 43, aspect: 16 / 9, radius: 100 };
    const fallback = computeSurfaceArcballDragDelta(0.9, 0.9, 0.95, 0.85, orbitPose, 0.016);
    expect(fallback.anchored).toBe(false);
    expect(new THREE.Quaternion().angleTo(fallback.quaternionDelta)).toBeGreaterThan(0);
  });

  it('?freeze=1 / reduced-motion 确定性模式：瞬时响应、松手零惯性尾迹', () => {
    const ctrl = new SphereCameraController({ radius: 100, frozen: true });
    ctrl.setKeyInput({ panX: 1, yaw: -1 });
    const outActive: CameraControllerStepOutput = {};
    expect(ctrl.step(0.016, { altitude: 20, baseTilt: 0.65 }, outActive)).toBe(true);
    expect(outActive.quaternionDelta).toBeDefined();
    expect(ctrl.panVelocity.x).toBeCloseTo(panAngularSpeedForAltitude(20, 100), 6);

    // 松手即刻归零，下一帧零滑动
    ctrl.setKeyInput({ panX: 0, yaw: 0 });
    const outRelease: CameraControllerStepOutput = {};
    expect(ctrl.step(0.016, { altitude: 20, baseTilt: 0.65 }, outRelease)).toBe(false);
    expect(outRelease.quaternionDelta).toBeUndefined();
    expect(ctrl.active).toBe(false);

    // 轨道拖拽在确定性模式下一步到位
    const preview = ctrl.applyOrbitDrag(50, -40, 0.65);
    const outOrbit: CameraControllerStepOutput = {};
    expect(ctrl.step(0.016, { altitude: 20, baseTilt: 0.65 }, outOrbit)).toBe(true);
    expect(outOrbit.baseTilt).toBeCloseTo(preview.targetBaseTilt, 6);
    expect(ctrl.active).toBe(false);
  });

  it('上半屏光标锚定连续放大：柔化近地自动抬镜，连续 6 格滚轮绝不把目标推入天空且零漂移', () => {
    const aspect = 1440 / 900;
    const tileScale = 1.0;
    const baseTilt = 0.65;
    // 复现实测点 (440, 320) 在 1440×900 下的 NDC 坐标（视口上半区）
    const ndcX = (440 / 1440) * 2 - 1;
    const ndcY = -(320 / 900) * 2 + 1;

    let altitude = 20;
    let tilt = cinematicTiltForAltitude(altitude, baseTilt, tileScale);
    const makePose = (alt: number, t: number): PlanetCameraPoseInput => {
      const blend = computeOrbitBlend(alt);
      const eff = t * (1 - blend);
      return {
        altitude: alt,
        tilt: t,
        fov: cinematicFovForAltitude(alt, tileScale, blend < 0.999, eff),
        aspect,
        radius: 100,
        orbitBlend: blend,
      };
    };

    const initialPose = makePose(altitude, tilt);
    const initialHit = intersectNdcWithSphere(ndcX, ndcY, initialPose);
    expect(initialHit).not.toBeNull();

    const world = new THREE.Quaternion();
    for (let step = 0; step < 6; step++) {
      const fromPose = makePose(altitude, tilt);
      const factor = computeWheelZoomFactor(-120, altitude, 2.5, 430);
      const nextAlt = Math.max(2.5, altitude / factor);
      const desiredTilt = cinematicTiltForAltitude(nextAlt, baseTilt, tileScale);
      const nextTilt = resolveAnchoredZoomTilt({
        ndcX,
        ndcY,
        fromPose,
        targetAltitude: nextAlt,
        desiredTilt,
        baseTilt,
        tileScale,
      });
      const toPose = makePose(nextAlt, nextTilt);
      const hitAfter = intersectNdcWithSphere(ndcX, ndcY, toPose);
      expect(hitAfter).not.toBeNull();
      expect(hitAfter!.cosIncidence).toBeGreaterThanOrEqual(0.20);

      const deltaQ = computeCursorAnchoredZoomDelta(ndcX, ndcY, fromPose, toPose);
      if (nextAlt < altitude || Math.abs(nextTilt - tilt) > 1e-5) {
        expect(deltaQ).not.toBeNull();
      }
      if (deltaQ) world.premultiply(deltaQ);
      altitude = nextAlt;
      tilt = nextTilt;
    }

    expect(altitude).toBeLessThan(5);
    // 经过 6 格连续滚轮放大后，最初悬停的地表点仍精确钉在 (ndcX, ndcY) 下方
    const finalPose = makePose(altitude, tilt);
    const anchoredNormal = initialHit!.normal.clone().applyQuaternion(world);
    const projected = projectOuterNormalToNdc(anchoredNormal, finalPose);
    expect(projected.x).toBeCloseTo(ndcX, 3);
    expect(projected.y).toBeCloseTo(ndcY, 3);

    // 下半屏 (500, 560) 放大仍保留完整电影感近地自动抬镜（接近 1.12 rad）
    const lowerNdcX = (500 / 1440) * 2 - 1;
    const lowerNdcY = -(560 / 900) * 2 + 1;
    const lowerDesired = cinematicTiltForAltitude(3.5, baseTilt, tileScale);
    const lowerTilt = resolveAnchoredZoomTilt({
      ndcX: lowerNdcX,
      ndcY: lowerNdcY,
      fromPose: makePose(12, cinematicTiltForAltitude(12, baseTilt, tileScale)),
      targetAltitude: 3.5,
      desiredTilt: lowerDesired,
      baseTilt,
      tileScale,
    });
    expect(lowerTilt).toBeCloseTo(lowerDesired, 3);
  });
});

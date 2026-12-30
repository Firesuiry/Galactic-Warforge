import { describe, expect, it } from 'vitest';

import { surfaceNormal, surfaceStep } from '@shared/surface';

import {
  findLocalPath,
  UnitMotionEngine,
  type UnitAuthoritativeInput,
  type UnitMotionWorld,
} from './unit-motion';

function makeWorld(overrides: Partial<UnitMotionWorld> = {}): UnitMotionWorld {
  return {
    faceSize: 16,
    tickRate: 10,
    isTileBlocked: () => false,
    ...overrides,
  };
}

function makeUnit(
  id: string,
  x: number,
  y: number,
  overrides: Partial<UnitAuthoritativeInput> = {},
): UnitAuthoritativeInput {
  return {
    id,
    position: { x, y },
    authoritativeTile: { x, y },
    moveSpeed: 0.5,
    ...overrides,
  };
}

function normalAngle(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  const d = Math.max(-1, Math.min(1, a.x * b.x + a.y * b.y + a.z * b.z));
  return Math.acos(d);
}

describe('findLocalPath', () => {
  it('routes around blocked obstacles on a single face', () => {
    const blocked = new Set(['5,4', '5,5', '5,6']);
    const world = makeWorld({
      faceSize: 16,
      isTileBlocked: (x, y) => blocked.has(`${x},${y}`),
    });
    const path = findLocalPath({ x: 3, y: 5 }, { x: 7, y: 5 }, world);
    expect(path).not.toBeNull();
    expect(path![0]).toEqual({ x: 3, y: 5 });
    expect(path![path!.length - 1]).toEqual({ x: 7, y: 5 });
    for (const step of path!) {
      expect(blocked.has(`${step.x},${step.y}`)).toBe(false);
    }
    expect(path!.length).toBeGreaterThan(5);
  });

  it('routes across cube-sphere face boundaries seamlessly', () => {
    const world = makeWorld({ faceSize: 16 });
    const start = { x: 15, y: 8 }; // face 0 (+Z) 东边缘
    const stepped = surfaceStep(start, 'east', 16).tile; // 进入 face 1 (+X)
    const goal = surfaceStep(stepped, 'east', 16).tile;
    const path = findLocalPath(start, goal, world);
    expect(path).not.toBeNull();
    expect(path!.length).toBe(3);
    expect(path![0]).toEqual(start);
    expect(path![1]).toEqual(stepped);
    expect(path![2]).toEqual(goal);
  });

  it('lands on a walkable neighbor within nearRadius when goal is blocked', () => {
    const world = makeWorld({
      faceSize: 16,
      isTileBlocked: (x, y) => x === 8 && y === 8,
    });
    const path = findLocalPath({ x: 4, y: 8 }, { x: 8, y: 8 }, world, { nearRadius: 2 });
    expect(path).not.toBeNull();
    const last = path![path!.length - 1];
    expect(last).not.toEqual({ x: 8, y: 8 });
    const dist = Math.abs(last.x - 8) + Math.abs(last.y - 8);
    expect(dist).toBeLessThanOrEqual(2);
  });

  it('ignores ground obstacles for air units', () => {
    const world = makeWorld({
      faceSize: 16,
      isTileBlocked: (x, y) => x === 5 && y >= 0 && y < 16,
    });
    const path = findLocalPath({ x: 3, y: 5 }, { x: 7, y: 5 }, world, { air: true });
    expect(path).not.toBeNull();
    expect(path!.length).toBe(5);
  });

  it('respects maxNodes budget without hanging on unreachable targets', () => {
    const world = makeWorld({
      faceSize: 32,
      // 围住目标点及其半径 2 邻域
      isTileBlocked: (x, y) => Math.abs(x - 20) <= 3 && Math.abs(y - 20) <= 3,
    });
    const path = findLocalPath({ x: 2, y: 2 }, { x: 20, y: 20 }, world, { maxNodes: 64, nearRadius: 2 });
    // 预算耗尽后回退到最接近目标的局部路径，且不会死循环
    expect(path === null || path.length <= 65).toBe(true);
  });
});

describe('UnitMotionEngine', () => {
  it('starts moving immediately on predictMove (zero RTT latency) at 60fps', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    engine.syncAuthoritative([makeUnit('mecha-1', 4, 4, { moveSpeed: 0.6 })], world, false);

    const before = engine.getSample('mecha-1')!;
    expect(before.moving).toBe(false);
    expect(before.predicting).toBe(false);

    const ok = engine.predictMove('mecha-1', { x: 10, y: 4 }, world, 'cmd-1', false);
    expect(ok).toBe(true);

    // 单帧 16.7ms 立即产生平滑位移
    engine.step(1 / 60, false);
    const after1 = engine.getSample('mecha-1')!;
    expect(after1.predicting).toBe(true);
    expect(after1.moving).toBe(true);
    expect(after1.tile.x).toBeGreaterThan(4.05);
    expect(after1.tile.x).toBeLessThan(4.25);
    // 向东 (+x) 移动，atan2(dx, dy) ≈ +PI/2
    expect(after1.heading).toBeGreaterThan(0);

    // 连续 10 帧位移单调递增、无跳格
    let prevX = after1.tile.x;
    for (let i = 0; i < 10; i++) {
      engine.step(1 / 60, false);
      const sample = engine.getSample('mecha-1')!;
      const delta = sample.tile.x - prevX;
      expect(delta).toBeGreaterThan(0.05);
      expect(delta).toBeLessThan(0.2);
      prevX = sample.tile.x;
    }
  });

  it('soft-reconciles without snapping backward when server confirms prediction slightly behind', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    engine.syncAuthoritative([makeUnit('u1', 4, 4, { moveSpeed: 0.5 })], world, false);

    engine.predictMove('u1', { x: 10, y: 4 }, world, 'cmd-2', false);
    // 本地先跑 200ms（约前进 1 格到 x≈5.0）
    for (let i = 0; i < 12; i++) engine.step(1 / 60, false);
    const beforeConfirm = engine.getSample('u1')!;
    expect(beforeConfirm.tile.x).toBeGreaterThan(4.8);

    // 服务端此时才刚确认路径，权威位置仍在 x=4、pathIndex=1、moveProgress=0.2
    const serverPath = [
      { x: 4, y: 4 },
      { x: 5, y: 4 },
      { x: 6, y: 4 },
      { x: 7, y: 4 },
      { x: 8, y: 4 },
      { x: 9, y: 4 },
      { x: 10, y: 4 },
    ];
    engine.syncAuthoritative(
      [
        makeUnit('u1', 4, 4, {
          moveSpeed: 0.5,
          path: serverPath,
          pathIndex: 1,
          moveProgress: 0.2,
          orderPos: { x: 10, y: 4 },
        }),
      ],
      world,
      false,
    );
    const rightAfterSync = engine.getSample('u1')!;
    // 禁止回弹跳变
    expect(rightAfterSync.tile.x).toBeGreaterThanOrEqual(beforeConfirm.tile.x - 0.05);
    expect(rightAfterSync.predicting).toBe(false);

    // 继续前进：柔减速等待权威，不倒车
    engine.step(1 / 60, false);
    const nextStep = engine.getSample('u1')!;
    expect(nextStep.tile.x).toBeGreaterThanOrEqual(rightAfterSync.tile.x);
  });

  it('cancels prediction and smoothly returns to authority when command is rejected', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    engine.syncAuthoritative([makeUnit('u1', 4, 4, { moveSpeed: 0.5 })], world, false);

    engine.predictMove('u1', { x: 10, y: 4 }, world, 'cmd-reject', false);
    for (let i = 0; i < 10; i++) engine.step(1 / 60, false);
    expect(engine.getSample('u1')!.tile.x).toBeGreaterThan(4.5);

    engine.cancelPrediction('cmd-reject');
    expect(engine.getSample('u1')!.predicting).toBe(false);

    // 经过足够帧数后完全回归权威位置 (4, 4)
    for (let i = 0; i < 60; i++) engine.step(1 / 60, false);
    const settled = engine.getSample('u1')!;
    expect(settled.tile.x).toBeCloseTo(4, 2);
    expect(settled.tile.y).toBeCloseTo(4, 2);
    expect(settled.moving).toBe(false);
  });

  it('snaps directly on large authoritative teleport/respawn jumps', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    engine.syncAuthoritative([makeUnit('u1', 2, 2)], world, false);
    engine.predictMove('u1', { x: 6, y: 2 }, world, 'cmd-tp', false);
    engine.step(0.1, false);

    // 权威突然传送到另一个面 (30, 8)
    engine.syncAuthoritative([makeUnit('u1', 30, 8)], world, false);
    const sample = engine.getSample('u1')!;
    expect(sample.predicting).toBe(false);
    expect(sample.tile.x).toBeCloseTo(30, 2);
    expect(sample.tile.y).toBeCloseTo(8, 2);
  });

  it('enforces 100% deterministic authority snapping when frozen=true', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    const authUnit = makeUnit('mecha-1', 5, 7, {
      moveSpeed: 0.8,
      path: [
        { x: 5, y: 7 },
        { x: 6, y: 7 },
        { x: 7, y: 7 },
      ],
      pathIndex: 1,
      moveProgress: 0.75,
      preferredHeading: 1.2,
    });
    engine.syncAuthoritative([authUnit], world, true);
    const expectedNormal = surfaceNormal({ x: 5, y: 7 }, 16);

    // frozen=true 时拒绝 predictMove，且 step 不产生任何漂移
    expect(engine.predictMove('mecha-1', { x: 10, y: 7 }, world, 'cmd-frozen', true)).toBe(false);
    engine.step(0.05, true);
    engine.step(0.05, true);

    const sample = engine.getSample('mecha-1')!;
    expect(normalAngle(sample.normal, expectedNormal)).toBeLessThan(1e-6);
    expect(sample.tile).toEqual({ x: 5, y: 7 });
    expect(sample.heading).toBeCloseTo(1.2, 6);
    expect(sample.moving).toBe(false);
    expect(sample.predicting).toBe(false);
  });

  it('smoothly interpolates across cube-sphere face boundaries without seams', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    const start = { x: 15, y: 8 };
    const next = surfaceStep(start, 'east', 16).tile;
    engine.syncAuthoritative([makeUnit('u1', start.x, start.y, { moveSpeed: 0.5 })], world, false);

    expect(engine.predictMove('u1', next, world, 'cmd-seam', false)).toBe(true);
    const startNormal = surfaceNormal(start, 16);
    const endNormal = surfaceNormal(next, 16);
    const totalAngle = normalAngle(startNormal, endNormal);

    let prevDistToEnd = totalAngle;
    for (let i = 0; i < 15; i++) {
      engine.step(1 / 60, false);
      const cur = engine.getSample('u1')!;
      const distToEnd = normalAngle(cur.normal, endNormal);
      expect(distToEnd).toBeLessThanOrEqual(prevDistToEnd + 1e-6);
      prevDistToEnd = distToEnd;
    }
    expect(prevDistToEnd).toBeLessThan(1e-3);
  });

  it('removes despawned units on syncAuthoritative and clears state on clear()', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    engine.syncAuthoritative([makeUnit('u1', 3, 3), makeUnit('u2', 4, 4)], world, false);
    expect(engine.getSample('u1')).toBeDefined();
    expect(engine.getSample('u2')).toBeDefined();

    engine.syncAuthoritative([makeUnit('u1', 3, 3)], world, false);
    expect(engine.getSample('u1')).toBeDefined();
    expect(engine.getSample('u2')).toBeUndefined();

    engine.clear();
    expect(engine.getSample('u1')).toBeUndefined();
  });

  it('drives mecha continuously at 60fps with WASD direct control and emits throttled sync targets', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    engine.syncAuthoritative([makeUnit('mecha-1', 6, 6, { moveSpeed: 0.6 })], world, false);

    engine.setDirectControl('mecha-1', { moveX: 1, moveY: 0 }, world, false);
    engine.step(1 / 60, false);

    const s1 = engine.getSample('mecha-1')!;
    expect(s1.directControlled).toBe(true);
    expect(s1.moving).toBe(true);
    expect(s1.flight).toBe(false);
    expect(s1.altitudeOffset).toBe(0);
    expect(s1.tile.x).toBeGreaterThan(6.05);
    // 首次步进立刻产出前瞻同步目标格
    const firstSync = engine.consumeSyncTarget('mecha-1');
    expect(firstSync).not.toBeNull();
    expect(firstSync!.x).toBeGreaterThan(6);
    // 同一帧内重复消费返回 null（节流）
    expect(engine.consumeSyncTarget('mecha-1')).toBeNull();

    // 继续按住 250ms 后再次产出同步目标
    for (let i = 0; i < 15; i++) engine.step(1 / 60, false);
    const secondSync = engine.consumeSyncTarget('mecha-1');
    expect(secondSync).not.toBeNull();
    expect(secondSync!.x).toBeGreaterThan(firstSync!.x);

    // 松键停步并产出最终停步同步格
    engine.setDirectControl('mecha-1', null, world, false);
    const stopSync = engine.consumeSyncTarget('mecha-1');
    expect(stopSync).not.toBeNull();
    engine.step(1 / 60, false);
    const stopped = engine.getSample('mecha-1')!;
    expect(stopped.directControlled).toBe(false);
    expect(stopped.moving).toBe(false);
  });

  it('smoothly elevates altitude, pitches forward, and flies over obstacles in flight mode', () => {
    const blocked = new Set(['7,6', '8,6']);
    const world = makeWorld({
      faceSize: 16,
      tickRate: 10,
      isTileBlocked: (x, y) => blocked.has(`${x},${y}`),
    });
    const engine = new UnitMotionEngine();
    engine.syncAuthoritative([makeUnit('mecha-1', 6, 6, { moveSpeed: 0.6 })], world, false);

    // 步行模式直接撞墙无法进入 (7,6)
    engine.setDirectControl('mecha-1', { moveX: 1, moveY: 0 }, world, false);
    for (let i = 0; i < 20; i++) engine.step(1 / 60, false);
    const walked = engine.getSample('mecha-1')!;
    expect(walked.tile.x).toBeLessThan(6.6);
    expect(walked.altitudeOffset).toBe(0);

    // 切换飞行模式（Space）：离地抬升、机身前倾、且可自由飞越障碍
    expect(engine.toggleFlightMode('mecha-1', false)).toBe(true);
    for (let i = 0; i < 30; i++) engine.step(1 / 60, false);
    const flying = engine.getSample('mecha-1')!;
    expect(flying.flight).toBe(true);
    expect(flying.altitudeOffset).toBeGreaterThan(1.0);
    expect(flying.pitch).toBeGreaterThan(0.1);
    expect(flying.tile.x).toBeGreaterThan(7.5);

    // 降落回地面后高度平滑回落至 0
    expect(engine.toggleFlightMode('mecha-1', false)).toBe(false);
    engine.setDirectControl('mecha-1', null, world, false);
    for (let i = 0; i < 60; i++) engine.step(1 / 60, false);
    const landed = engine.getSample('mecha-1')!;
    expect(landed.flight).toBe(false);
    expect(landed.altitudeOffset).toBeLessThan(0.05);
    expect(landed.pitch).toBeCloseTo(0, 2);
  });

  it('keeps flight and direct control strictly disabled when frozen=true', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    engine.syncAuthoritative([makeUnit('mecha-1', 5, 5)], world, false);
    engine.setFlightMode('mecha-1', true, false);
    engine.setDirectControl('mecha-1', { moveX: 1, moveY: 0 }, world, false);
    engine.step(0.1, false);
    expect(engine.getSample('mecha-1')!.altitudeOffset).toBeGreaterThan(0);

    // 切入 frozen=true 时立即归零飞行/操控态并 100% 对齐权威位置
    engine.step(0.05, true);
    const frozenSample = engine.getSample('mecha-1')!;
    expect(frozenSample.tile).toEqual({ x: 5, y: 5 });
    expect(frozenSample.flight).toBe(false);
    expect(frozenSample.altitudeOffset).toBe(0);
    expect(frozenSample.pitch).toBe(0);
    expect(frozenSample.bank).toBe(0);
    expect(frozenSample.directControlled).toBe(false);
    expect(frozenSample.moving).toBe(false);
  });

  it('accepts direct spherical tangent moveDir in setDirectControl', () => {
    const engine = new UnitMotionEngine();
    const world = makeWorld({ faceSize: 16, tickRate: 10 });
    engine.syncAuthoritative([makeUnit('mecha-1', 8, 8, { moveSpeed: 0.6 })], world, false);

    // face 0 (+Z) 上 +X 即正东方向
    engine.setDirectControl('mecha-1', { moveDir: { x: 1, y: 0, z: 0 } }, world, false);
    for (let i = 0; i < 6; i++) engine.step(1 / 60, false);
    const sample = engine.getSample('mecha-1')!;
    expect(sample.directControlled).toBe(true);
    expect(sample.moving).toBe(true);
    expect(sample.tile.x).toBeGreaterThan(8.4);
  });
});

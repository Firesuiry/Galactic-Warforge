import { beforeEach, describe, expect, it } from 'vitest';
import type { PlanetRuntimeView, PlanetSceneView } from '@shared/types';

import type { PlanetRenderView } from './model';
import {
  hasPendingOptimisticBuildAt,
  isOptimisticallyDemolished,
  OPTIMISTIC_REJECT_FIZZLE_MS,
  OPTIMISTIC_TTL_MS,
  resetOptimisticActionsStore,
  useOptimisticActionsStore,
} from './optimistic-actions';

function makePlanet(
  buildings: Array<{ id: string; type: string; x: number; y: number; elevation?: number; demolishing?: boolean }>,
  bounds?: { x: number; y: number; width: number; height: number },
): PlanetRenderView {
  const base = {
    planet_id: 'planet-1-1',
    discovered: true,
    surface: { topology: 'cube_sphere' as const, face_size: 16 },
    map_width: 48,
    map_height: 32,
    tick: 100,
    terrain: [],
    buildings: Object.fromEntries(buildings.map((b) => [
      b.id,
      {
        id: b.id,
        type: b.type,
        owner_id: 'p1',
        position: { x: b.x, y: b.y, z: 0 },
        hp: 100,
        max_hp: 100,
        ...(b.elevation !== undefined ? { conveyor: { output: 'east', elevation: b.elevation } } : {}),
        ...(b.demolishing ? { job: { type: 'demolish' } } : {}),
      },
    ])),
    units: {},
    resources: [],
  };
  return (bounds ? { ...base, bounds } : base) as unknown as PlanetRenderView;
}

function makeRuntime(
  tasks: Array<{ id: string; type: string; x: number; y: number; state?: string; elevation?: number }>,
): PlanetRuntimeView {
  return {
    planet_id: 'planet-1-1',
    tick: 100,
    construction_tasks: tasks.map((t) => ({
      id: t.id,
      player_id: 'p1',
      building_type: t.type,
      position: { x: t.x, y: t.y, z: 0 },
      state: t.state ?? 'pending',
      enqueue_tick: 99,
      ...(t.elevation !== undefined ? { elevation: t.elevation } : {}),
    })),
  } as unknown as PlanetRuntimeView;
}

describe('optimistic-actions：0ms 乐观建造/拆除与确定性对账', () => {
  beforeEach(() => {
    resetOptimisticActionsStore();
  });

  it('单格与批量乐观建造支持同格同层去重，并规范化旋转与层高', () => {
    const store = useOptimisticActionsStore.getState();
    const first = store.addOptimisticBuild({
      buildingType: 'wind_turbine',
      tile: { x: 5, y: 6 },
      rotation: 90,
      costSummary: '铁块 ×6',
    }, 1000);
    expect(first).toMatchObject({
      buildingType: 'wind_turbine',
      tile: { x: 5, y: 6 },
      rotation: 90,
      elevation: 0,
      status: 'pending',
      createdAt: 1000,
      costSummary: '铁块 ×6',
    });
    expect(hasPendingOptimisticBuildAt({ x: 5, y: 6 }, 0, useOptimisticActionsStore.getState().optimisticBuilds)).toBe(true);
    expect(hasPendingOptimisticBuildAt({ x: 5, y: 6 }, 1, useOptimisticActionsStore.getState().optimisticBuilds)).toBe(false);

    // 重复点击同一格同层替换旧 pending，不堆叠双份鬼影
    store.addOptimisticBuild({ buildingType: 'wind_turbine', tile: { x: 5, y: 6 }, rotation: 180 }, 1100);
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toHaveLength(1);
    expect(useOptimisticActionsStore.getState().optimisticBuilds[0].rotation).toBe(180);

    // 批量添加高架带（共享 batchId）
    const batch = store.addOptimisticBuildBatch([
      { buildingType: 'conveyor_belt_mk1', tile: { x: 5, y: 6 }, direction: 'east', elevation: 2 },
      { buildingType: 'conveyor_belt_mk1', tile: { x: 6, y: 6 }, direction: 'east', elevation: 2 },
    ], 1200);
    expect(batch.entries).toHaveLength(2);
    expect(batch.entries.every((e) => e.batchId === batch.batchId)).toBe(true);
    // 不同层不冲突：地面 (5,6)@0 + 高架 (5,6)@2 + (6,6)@2 共 3 条
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toHaveLength(3);
  });

  it('服务端 planet.buildings 或 runtime.construction_tasks 出现对应格/层时立刻消账', () => {
    const store = useOptimisticActionsStore.getState();
    const bGround = store.addOptimisticBuild({ buildingType: 'wind_turbine', tile: { x: 3, y: 4 }, elevation: 0 }, 1000);
    const bHigh = store.addOptimisticBuild({ buildingType: 'conveyor_belt_mk1', tile: { x: 3, y: 4 }, elevation: 2 }, 1000);
    const bTask = store.addOptimisticBuild({ buildingType: 'arc_smelter', tile: { x: 8, y: 8 }, elevation: 0 }, 1000);
    const bKeep = store.addOptimisticBuild({ buildingType: 'tesla_tower', tile: { x: 12, y: 12 }, elevation: 0 }, 1000);

    // 地面建筑落地 + (8,8) 施工任务入队；(12,12) 是已取消的任务不应消账；高架 (3,4)@2 尚未落地
    const res = store.reconcile({
      planet: makePlanet([{ id: 'b-1', type: 'wind_turbine', x: 3, y: 4 }]),
      runtime: makeRuntime([
        { id: 'ct-1', type: 'arc_smelter', x: 8, y: 8, state: 'pending' },
        { id: 'ct-cancel', type: 'tesla_tower', x: 12, y: 12, state: 'cancelled' },
      ]),
      now: 1300,
    });

    expect(res.changed).toBe(true);
    expect(res.reconciledBuildIds).toEqual([bGround.id, bTask.id]);
    expect(useOptimisticActionsStore.getState().optimisticBuilds.map((e) => e.id)).toEqual([bHigh.id, bKeep.id]);

    // 高架带施工任务出现后才消掉 bHigh
    const res2 = store.reconcile({
      runtime: makeRuntime([{ id: 'ct-2', type: 'conveyor_belt_mk1', x: 3, y: 4, elevation: 2, state: 'in_progress' }]),
      now: 1400,
    });
    expect(res2.reconciledBuildIds).toEqual([bHigh.id]);
    expect(useOptimisticActionsStore.getState().optimisticBuilds.map((e) => e.id)).toEqual([bKeep.id]);

    // 无变化时不触发无意义更新
    const prevRef = useOptimisticActionsStore.getState().optimisticBuilds;
    const noop = store.reconcile({ now: 1500 });
    expect(noop.changed).toBe(false);
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toBe(prevRef);
  });

  it('6 秒 TTL 自动兜底清理未落账的乐观建造', () => {
    const store = useOptimisticActionsStore.getState();
    store.addOptimisticBuild({ buildingType: 'wind_turbine', tile: { x: 2, y: 2 } }, 10_000);

    store.pruneExpired(10_000 + OPTIMISTIC_TTL_MS - 1);
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toHaveLength(1);

    const expired = store.pruneExpired(10_000 + OPTIMISTIC_TTL_MS);
    expect(expired.expiredBuildIds).toHaveLength(1);
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toHaveLength(0);
  });

  it('命令失败回执标记 rejected，保留 650ms 红色消散窗口后再清理', () => {
    const store = useOptimisticActionsStore.getState();
    const { batchId } = store.addOptimisticBuildBatch([
      { buildingType: 'conveyor_belt_mk1', tile: { x: 1, y: 1 } },
      { buildingType: 'conveyor_belt_mk1', tile: { x: 2, y: 1 } },
    ], 5000);
    store.bindBatchRequestId(batchId, 'req-42');

    // 通过服务端 requestId 拒绝整批
    const matched = store.rejectBatch('req-42', '材料不足', 5120);
    expect(matched).toBe(2);
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toHaveLength(2);
    expect(useOptimisticActionsStore.getState().optimisticBuilds[0]).toMatchObject({
      status: 'rejected',
      rejectedAt: 5120,
      rejectReason: '材料不足',
    });

    // 649ms 时仍处于红色消散窗口
    store.pruneExpired(5120 + OPTIMISTIC_REJECT_FIZZLE_MS - 1);
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toHaveLength(2);

    // 650ms 后自动清除
    const cleaned = store.pruneExpired(5120 + OPTIMISTIC_REJECT_FIZZLE_MS);
    expect(cleaned.expiredBuildIds).toHaveLength(2);
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toHaveLength(0);
  });

  it('乐观拆除：视口内消失或进入 demolish 作业时消账，视口外不误消账，支持拒绝回滚', () => {
    const store = useOptimisticActionsStore.getState();
    const d1 = store.addOptimisticDemolish({ buildingId: 'b-gone', tile: { x: 5, y: 5 }, buildingType: 'wind_turbine' }, 2000);
    const d2 = store.addOptimisticDemolish({ buildingId: 'b-job', tile: { x: 6, y: 6 } }, 2000);
    const dOut = store.addOptimisticDemolish({ buildingId: 'b-far', tile: { x: 30, y: 20 } }, 2000);
    const dFail = store.addOptimisticDemolish({ buildingId: 'b-deny', tile: { x: 7, y: 7 } }, 2000);

    expect(isOptimisticallyDemolished('b-gone', useOptimisticActionsStore.getState().optimisticDemolishes)).toBe(true);

    // 视口仅覆盖 (0,0)-(15,15)：b-gone 已消失、b-job 进入 demolishing、b-far 在视口外不该误消账
    const sceneView = makePlanet(
      [
        { id: 'b-job', type: 'wind_turbine', x: 6, y: 6, demolishing: true },
        { id: 'b-deny', type: 'wind_turbine', x: 7, y: 7 },
      ],
      { x: 0, y: 0, width: 16, height: 16 },
    ) as PlanetSceneView;

    const res = store.reconcile({ planet: sceneView, now: 2200 });
    expect(res.reconciledDemolishIds).toEqual([d1.id, d2.id]);
    expect(useOptimisticActionsStore.getState().optimisticDemolishes.map((e) => e.id)).toEqual([dOut.id, dFail.id]);

    // 拒绝 b-deny：不再处于 pending 消隐态，650ms 后清除
    expect(store.rejectDemolish('b-deny', '不可拆除', 2300)).toBe(true);
    expect(isOptimisticallyDemolished('b-deny', useOptimisticActionsStore.getState().optimisticDemolishes)).toBe(false);
    store.pruneExpired(2300 + OPTIMISTIC_REJECT_FIZZLE_MS);
    expect(useOptimisticActionsStore.getState().optimisticDemolishes.map((e) => e.id)).toEqual([dOut.id]);
  });
});

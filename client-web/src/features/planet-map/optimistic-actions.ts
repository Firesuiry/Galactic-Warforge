/**
 * 0 毫秒乐观建造 / 拆除状态库（Optimistic Actions Store）。
 *
 * 解决点击建造后 300–1890ms「空地死等」手感问题：
 * - 点击瞬间（t = 0ms）写入 `optimisticBuilds` / `optimisticDemolishes`，驱动 3D 全息落地动画与即时消隐。
 * - 自动对账（`reconcile`）：
 *   1. `planet.buildings` 或 `runtime.construction_tasks` 出现对应格/层实体时立即消账；
 *   2. 超过 `OPTIMISTIC_TTL_MS`（6000ms）兜底清理；
 *   3. 收到服务端拒绝回执时切为 `status: 'rejected'`，保留 `OPTIMISTIC_REJECT_FIZZLE_MS`（650ms）
 *      供 3D 播放红色消散故障特效后再移除。
 * - 纯函数内核 + Zustand 存储，支持外部时钟注入，确定性单测零抖动。
 */

import { create } from 'zustand';

import type { Direction } from '@shared/api';
import type { SurfacePoint } from '@shared/surface';
import type { ConstructionTaskView, PlanetRuntimeView, PlanetSceneView } from '@shared/types';

import { beltElevation, clampBeltElevation } from './logistics-tier';
import { getBuildingList, type PlanetRenderView } from './model';

export const OPTIMISTIC_TTL_MS = 6_000;
export const OPTIMISTIC_REJECT_FIZZLE_MS = 650;

export type OptimisticStatus = 'pending' | 'rejected';
export type OptimisticRotation = 0 | 90 | 180 | 270;

export interface OptimisticBuild {
  id: string;
  batchId: string;
  buildingType: string;
  tile: SurfacePoint;
  rotation: OptimisticRotation;
  direction?: Direction;
  elevation: number;
  createdAt: number;
  rejectedAt?: number;
  status: OptimisticStatus;
  rejectReason?: string;
  costSummary?: string;
  requestId?: string;
}

export interface OptimisticDemolish {
  id: string;
  batchId: string;
  buildingId: string;
  buildingType?: string;
  tile: SurfacePoint;
  createdAt: number;
  rejectedAt?: number;
  status: OptimisticStatus;
  rejectReason?: string;
  requestId?: string;
}

export interface AddOptimisticBuildInput {
  buildingType: string;
  tile: SurfacePoint;
  rotation?: number;
  direction?: Direction;
  elevation?: number;
  costSummary?: string;
  requestId?: string;
  batchId?: string;
}

export interface AddOptimisticDemolishInput {
  buildingId: string;
  buildingType?: string;
  tile: SurfacePoint;
  requestId?: string;
  batchId?: string;
}

export interface ReconcileInput {
  planet?: PlanetRenderView;
  runtime?: PlanetRuntimeView;
  now?: number;
}

export interface ReconcileResult {
  optimisticBuilds: OptimisticBuild[];
  optimisticDemolishes: OptimisticDemolish[];
  reconciledBuildIds: string[];
  expiredBuildIds: string[];
  reconciledDemolishIds: string[];
  expiredDemolishIds: string[];
  changed: boolean;
}

let nextSequence = 1;

function nextId(prefix: string): string {
  const id = `${prefix}-${nextSequence}`;
  nextSequence += 1;
  return id;
}

function normalizeRotation(rotation: number | undefined): OptimisticRotation {
  const turns = ((Math.round((rotation ?? 0) / 90) % 4) + 4) % 4;
  return (turns * 90) as OptimisticRotation;
}

function normalizeTile(tile: SurfacePoint): SurfacePoint {
  return { x: Math.round(tile.x), y: Math.round(tile.y) };
}

function taskElevation(task: ConstructionTaskView): number {
  return clampBeltElevation((task as ConstructionTaskView & { elevation?: number }).elevation ?? 0);
}

function isSceneView(planet: PlanetRenderView): planet is PlanetSceneView {
  return 'bounds' in planet && Boolean((planet as PlanetSceneView).bounds);
}

function tileInSceneBounds(tile: SurfacePoint, planet: PlanetRenderView): boolean {
  if (!isSceneView(planet)) return true;
  const bounds = planet.bounds;
  return tile.x >= bounds.x
    && tile.x < bounds.x + bounds.width
    && tile.y >= bounds.y
    && tile.y < bounds.y + bounds.height;
}

/**
 * 纯函数对账引擎：对比乐观队列与服务端最新 `planet` / `runtime` 及当前时钟。
 */
export function reconcileOptimisticState(
  state: {
    optimisticBuilds: readonly OptimisticBuild[];
    optimisticDemolishes: readonly OptimisticDemolish[];
  },
  input: ReconcileInput,
): ReconcileResult {
  const now = input.now ?? Date.now();
  const buildings = input.planet ? getBuildingList(input.planet) : null;
  const buildingById = buildings ? new Map(buildings.map((building) => [building.id, building])) : null;

  const occupiedBuildLayers = new Set<string>();
  if (buildings) {
    for (const building of buildings) {
      const level = beltElevation(building);
      occupiedBuildLayers.add(`${Math.round(building.position.x)}:${Math.round(building.position.y)}@${level}`);
    }
  }
  const activeTaskLayers = new Set<string>();
  for (const task of input.runtime?.construction_tasks ?? []) {
    if (task.state === 'cancelled') continue;
    const level = taskElevation(task);
    activeTaskLayers.add(`${Math.round(task.position.x)}:${Math.round(task.position.y)}@${level}`);
  }

  const nextBuilds: OptimisticBuild[] = [];
  const reconciledBuildIds: string[] = [];
  const expiredBuildIds: string[] = [];

  for (const entry of state.optimisticBuilds) {
    if (entry.status === 'rejected') {
      const rejectedAt = entry.rejectedAt ?? entry.createdAt;
      if (now - rejectedAt >= OPTIMISTIC_REJECT_FIZZLE_MS) {
        expiredBuildIds.push(entry.id);
        continue;
      }
      nextBuilds.push(entry);
      continue;
    }

    const layerKey = `${entry.tile.x}:${entry.tile.y}@${entry.elevation}`;
    if (occupiedBuildLayers.has(layerKey) || activeTaskLayers.has(layerKey)) {
      reconciledBuildIds.push(entry.id);
      continue;
    }
    if (now - entry.createdAt >= OPTIMISTIC_TTL_MS) {
      expiredBuildIds.push(entry.id);
      continue;
    }
    nextBuilds.push(entry);
  }

  const nextDemolishes: OptimisticDemolish[] = [];
  const reconciledDemolishIds: string[] = [];
  const expiredDemolishIds: string[] = [];

  for (const entry of state.optimisticDemolishes) {
    if (entry.status === 'rejected') {
      const rejectedAt = entry.rejectedAt ?? entry.createdAt;
      if (now - rejectedAt >= OPTIMISTIC_REJECT_FIZZLE_MS) {
        expiredDemolishIds.push(entry.id);
        continue;
      }
      nextDemolishes.push(entry);
      continue;
    }

    if (input.planet && buildingById) {
      const existing = buildingById.get(entry.buildingId);
      if (existing?.job?.type === 'demolish') {
        reconciledDemolishIds.push(entry.id);
        continue;
      }
      if (!existing && tileInSceneBounds(entry.tile, input.planet)) {
        reconciledDemolishIds.push(entry.id);
        continue;
      }
    }

    if (now - entry.createdAt >= OPTIMISTIC_TTL_MS) {
      expiredDemolishIds.push(entry.id);
      continue;
    }
    nextDemolishes.push(entry);
  }

  const changed = nextBuilds.length !== state.optimisticBuilds.length
    || nextDemolishes.length !== state.optimisticDemolishes.length;

  return {
    optimisticBuilds: changed ? nextBuilds : (state.optimisticBuilds as OptimisticBuild[]),
    optimisticDemolishes: changed ? nextDemolishes : (state.optimisticDemolishes as OptimisticDemolish[]),
    reconciledBuildIds,
    expiredBuildIds,
    reconciledDemolishIds,
    expiredDemolishIds,
    changed,
  };
}

/** 快速判断某建筑当前是否处于乐观拆除中（供 3D 渲染与选择过滤）。 */
export function isOptimisticallyDemolished(
  buildingId: string,
  demolishes: readonly OptimisticDemolish[],
): boolean {
  return demolishes.some((entry) => entry.buildingId === buildingId && entry.status === 'pending');
}

/** 快速判断某格某层是否已有未落账的乐观建造（防连点重复下单）。 */
export function hasPendingOptimisticBuildAt(
  tile: SurfacePoint,
  elevation: number,
  builds: readonly OptimisticBuild[],
): boolean {
  const tx = Math.round(tile.x);
  const ty = Math.round(tile.y);
  const level = clampBeltElevation(elevation);
  return builds.some(
    (entry) => entry.status === 'pending'
      && entry.tile.x === tx
      && entry.tile.y === ty
      && entry.elevation === level,
  );
}

export interface OptimisticActionsState {
  optimisticBuilds: OptimisticBuild[];
  optimisticDemolishes: OptimisticDemolish[];
  addOptimisticBuild: (item: AddOptimisticBuildInput, now?: number) => OptimisticBuild;
  addOptimisticBuildBatch: (items: readonly AddOptimisticBuildInput[], now?: number) => {
    batchId: string;
    entries: OptimisticBuild[];
  };
  addOptimisticDemolish: (item: AddOptimisticDemolishInput, now?: number) => OptimisticDemolish;
  addOptimisticDemolishBatch: (items: readonly AddOptimisticDemolishInput[], now?: number) => {
    batchId: string;
    entries: OptimisticDemolish[];
  };
  bindBatchRequestId: (batchId: string, requestId: string) => void;
  rejectBatch: (batchIdOrRequestId: string, reason?: string, now?: number) => number;
  rejectBuild: (id: string, reason?: string, now?: number) => boolean;
  rejectDemolish: (idOrBuildingId: string, reason?: string, now?: number) => boolean;
  reconcile: (input: ReconcileInput) => ReconcileResult;
  pruneExpired: (now?: number) => ReconcileResult;
  clear: () => void;
}

export const useOptimisticActionsStore = create<OptimisticActionsState>((set, get) => ({
  optimisticBuilds: [],
  optimisticDemolishes: [],

  addOptimisticBuild: (item, now = Date.now()) => {
    const batchId = item.batchId ?? nextId('opt-batch');
    const entry: OptimisticBuild = {
      id: nextId('opt-build'),
      batchId,
      buildingType: item.buildingType,
      tile: normalizeTile(item.tile),
      rotation: normalizeRotation(item.rotation),
      ...(item.direction ? { direction: item.direction } : {}),
      elevation: clampBeltElevation(item.elevation ?? 0),
      createdAt: now,
      status: 'pending',
      ...(item.costSummary ? { costSummary: item.costSummary } : {}),
      ...(item.requestId ? { requestId: item.requestId } : {}),
    };
    set((state) => ({
      optimisticBuilds: [
        ...state.optimisticBuilds.filter(
          (existing) => !(
            existing.status === 'pending'
            && existing.tile.x === entry.tile.x
            && existing.tile.y === entry.tile.y
            && existing.elevation === entry.elevation
          ),
        ),
        entry,
      ],
    }));
    return entry;
  },

  addOptimisticBuildBatch: (items, now = Date.now()) => {
    const batchId = nextId('opt-batch');
    const entries: OptimisticBuild[] = items.map((item) => ({
      id: nextId('opt-build'),
      batchId: item.batchId ?? batchId,
      buildingType: item.buildingType,
      tile: normalizeTile(item.tile),
      rotation: normalizeRotation(item.rotation),
      ...(item.direction ? { direction: item.direction } : {}),
      elevation: clampBeltElevation(item.elevation ?? 0),
      createdAt: now,
      status: 'pending',
      ...(item.costSummary ? { costSummary: item.costSummary } : {}),
      ...(item.requestId ? { requestId: item.requestId } : {}),
    }));
    const replacingKeys = new Set(entries.map((entry) => `${entry.tile.x}:${entry.tile.y}@${entry.elevation}`));
    set((state) => ({
      optimisticBuilds: [
        ...state.optimisticBuilds.filter(
          (existing) => !(
            existing.status === 'pending'
            && replacingKeys.has(`${existing.tile.x}:${existing.tile.y}@${existing.elevation}`)
          ),
        ),
        ...entries,
      ],
    }));
    return { batchId, entries };
  },

  addOptimisticDemolish: (item, now = Date.now()) => {
    const batchId = item.batchId ?? nextId('opt-batch');
    const entry: OptimisticDemolish = {
      id: nextId('opt-demolish'),
      batchId,
      buildingId: item.buildingId,
      ...(item.buildingType ? { buildingType: item.buildingType } : {}),
      tile: normalizeTile(item.tile),
      createdAt: now,
      status: 'pending',
      ...(item.requestId ? { requestId: item.requestId } : {}),
    };
    set((state) => ({
      optimisticDemolishes: [
        ...state.optimisticDemolishes.filter(
          (existing) => !(existing.status === 'pending' && existing.buildingId === entry.buildingId),
        ),
        entry,
      ],
    }));
    return entry;
  },

  addOptimisticDemolishBatch: (items, now = Date.now()) => {
    const batchId = nextId('opt-batch');
    const entries: OptimisticDemolish[] = items.map((item) => ({
      id: nextId('opt-demolish'),
      batchId: item.batchId ?? batchId,
      buildingId: item.buildingId,
      ...(item.buildingType ? { buildingType: item.buildingType } : {}),
      tile: normalizeTile(item.tile),
      createdAt: now,
      status: 'pending',
      ...(item.requestId ? { requestId: item.requestId } : {}),
    }));
    const replacingIds = new Set(entries.map((entry) => entry.buildingId));
    set((state) => ({
      optimisticDemolishes: [
        ...state.optimisticDemolishes.filter(
          (existing) => !(existing.status === 'pending' && replacingIds.has(existing.buildingId)),
        ),
        ...entries,
      ],
    }));
    return { batchId, entries };
  },

  bindBatchRequestId: (batchId, requestId) => {
    set((state) => ({
      optimisticBuilds: state.optimisticBuilds.map((entry) => (
        entry.batchId === batchId ? { ...entry, requestId } : entry
      )),
      optimisticDemolishes: state.optimisticDemolishes.map((entry) => (
        entry.batchId === batchId ? { ...entry, requestId } : entry
      )),
    }));
  },

  rejectBatch: (batchIdOrRequestId, reason, now = Date.now()) => {
    let matched = 0;
    set((state) => {
      const optimisticBuilds = state.optimisticBuilds.map((entry) => {
        if (entry.status === 'pending' && (entry.batchId === batchIdOrRequestId || entry.requestId === batchIdOrRequestId)) {
          matched += 1;
          return { ...entry, status: 'rejected' as const, rejectedAt: now, ...(reason ? { rejectReason: reason } : {}) };
        }
        return entry;
      });
      const optimisticDemolishes = state.optimisticDemolishes.map((entry) => {
        if (entry.status === 'pending' && (entry.batchId === batchIdOrRequestId || entry.requestId === batchIdOrRequestId)) {
          matched += 1;
          return { ...entry, status: 'rejected' as const, rejectedAt: now, ...(reason ? { rejectReason: reason } : {}) };
        }
        return entry;
      });
      return matched > 0 ? { optimisticBuilds, optimisticDemolishes } : state;
    });
    return matched;
  },

  rejectBuild: (id, reason, now = Date.now()) => {
    let hit = false;
    set((state) => {
      const optimisticBuilds = state.optimisticBuilds.map((entry) => {
        if (entry.id === id && entry.status === 'pending') {
          hit = true;
          return { ...entry, status: 'rejected' as const, rejectedAt: now, ...(reason ? { rejectReason: reason } : {}) };
        }
        return entry;
      });
      return hit ? { optimisticBuilds } : state;
    });
    return hit;
  },

  rejectDemolish: (idOrBuildingId, reason, now = Date.now()) => {
    let hit = false;
    set((state) => {
      const optimisticDemolishes = state.optimisticDemolishes.map((entry) => {
        if (entry.status === 'pending' && (entry.id === idOrBuildingId || entry.buildingId === idOrBuildingId)) {
          hit = true;
          return { ...entry, status: 'rejected' as const, rejectedAt: now, ...(reason ? { rejectReason: reason } : {}) };
        }
        return entry;
      });
      return hit ? { optimisticDemolishes } : state;
    });
    return hit;
  },

  reconcile: (input) => {
    const current = get();
    const result = reconcileOptimisticState(current, input);
    if (result.changed) {
      set({
        optimisticBuilds: result.optimisticBuilds,
        optimisticDemolishes: result.optimisticDemolishes,
      });
    }
    return result;
  },

  pruneExpired: (now = Date.now()) => get().reconcile({ now }),

  clear: () => {
    set({ optimisticBuilds: [], optimisticDemolishes: [] });
  },
}));

/** 单测复位：清空乐观队列并重置确定性 ID 序列。 */
export function resetOptimisticActionsStore(): void {
  nextSequence = 1;
  useOptimisticActionsStore.getState().clear();
}

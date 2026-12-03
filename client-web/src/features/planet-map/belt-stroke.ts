import { surfaceFace, surfaceNormal, surfaceStep, type SurfaceDirection, type SurfacePoint } from '@shared/surface';
import type { Building, CatalogView, ItemAmount, ItemInventory, PlanetRuntimeView } from '@shared/types';

import {
  assessBuildTiles,
  compareBuildItems,
  describeBuildBlock,
  shouldBlockBuildLocally,
  type BuildItemShortage,
  type BuildTileAssessment,
} from './build-workflow';
import { OPPOSITE_DIRECTION } from './logistics-direction';
import { beltElevation, clampBeltElevation, occupiesGround } from './logistics-tier';
import {
  getBuildingCatalogEntry,
  getBuildingDisplayName,
  getBuildingFootprint,
  getItemDisplayName,
  tileContainsBuilding,
  toTilePoint,
  type PlanetRenderView,
} from './model';
import { conveyorAllowedInputs } from './sorter-filter';

export interface BeltPlacement { tile: SurfacePoint; direction: SurfaceDirection }

/** 拖拽铺带的一格：方向 + 该格落成后的高度（第 19 轮 §3.5）。 */
export interface BeltElevationPlacement extends BeltPlacement { elevation: number }

/** 上游带子判定需要的最小建筑字段（避免把 model 的类型拖进纯函数）。 */
export interface ExistingBeltLike {
  position: { x: number; y: number; z?: number };
  type: string;
  owner_id?: string;
  conveyor?: { input?: string; output?: string; elevation?: number };
}

/** 端点磁吸判定需要的建筑字段（兼容完整 Building 与精简测试 mock）。 */
export interface BeltSnapBuildingLike extends ExistingBeltLike {
  id?: string;
  rotation?: Building['rotation'];
  runtime?: Building['runtime'];
  splitter?: Building['splitter'];
}

export interface BeltPathOptions {
  /** false（默认）= 先水平后垂直（X→Y）；true = 先垂直后水平（Y→X，Tab 翻转拐角）。 */
  cornerFlip?: boolean;
  /** 单次追踪最大步数（默认 64）。 */
  maxSteps?: number;
}

export interface BeltSnapResult {
  /** 传送带落脚格（或被吸合的端点格）。 */
  tile: SurfacePoint;
  /** 建议的传送带输出方向。 */
  direction: SurfaceDirection;
  /** 吸合对象类型：已有传送带或建筑物流端口。 */
  kind: 'belt' | 'port';
  buildingId?: string;
  buildingType?: string;
  /** 被吸合的邻接目标格（直连同格时等于 tile）。 */
  targetTile?: SurfacePoint;
  elevation: number;
}

export interface BeltSnapOptions {
  playerId?: string;
  elevation?: number;
  /** 优先匹配的方向（例如当前段前进方向，避免贴近多口建筑时乱拐）。 */
  preferredDirection?: SurfaceDirection;
}

export interface PlanBeltLPathInput {
  startTile: SurfacePoint;
  endTile: SurfacePoint;
  faceSize: number;
  cornerFlip?: boolean;
  fallbackDirection?: SurfaceDirection;
  startElevation?: number;
  targetElevation?: number;
  buildings?: readonly BeltSnapBuildingLike[];
  playerId?: string;
  /** 是否开启端口/邻接带磁吸（有 buildings 时默认开启）。 */
  snapToPorts?: boolean;
  maxSteps?: number;
}

export interface BeltLPathPlan {
  placements: BeltElevationPlacement[];
  startSnap: BeltSnapResult | null;
  endSnap: BeltSnapResult | null;
  cornerTile: SurfacePoint | null;
  cornerFlip: boolean;
  turns: number;
}

export interface BeltPathTileEvaluation {
  placement: BeltElevationPlacement;
  valid: boolean;
  spatiallyValid: boolean;
  affordable: boolean;
  reason?: string;
  assessment?: BuildTileAssessment;
}

export interface EvaluateBeltPathInput {
  placements: readonly BeltElevationPlacement[];
  catalog?: CatalogView;
  buildingType: string;
  planet: PlanetRenderView;
  playerId?: string;
  inventory?: ItemInventory;
  runtime?: PlanetRuntimeView;
  mechaUnbound?: boolean;
  itemName?: (itemId: string) => string;
  buildingName?: (buildingType: string) => string;
}

export interface BeltPathEvaluation {
  tiles: BeltPathTileEvaluation[];
  totalCount: number;
  validCount: number;
  invalidCount: number;
  affordableCount: number;
  allValid: boolean;
  totalCost: ItemAmount[];
  validCost: ItemAmount[];
  missingItems: BuildItemShortage[];
  costSummary: string;
}

const DIRECTIONS: readonly SurfaceDirection[] = ['north', 'east', 'south', 'west'];
const DEFAULT_MAX_STEPS = 64;

function tileKey(tile: SurfacePoint): string {
  return `${tile.x}:${tile.y}`;
}

function sameTile(a: SurfacePoint, b: SurfacePoint): boolean {
  return a.x === b.x && a.y === b.y;
}

function turnLeft(direction: SurfaceDirection): SurfaceDirection {
  const index = DIRECTIONS.indexOf(direction);
  return DIRECTIONS[(index + 3) % 4];
}

function turnRight(direction: SurfaceDirection): SurfaceDirection {
  const index = DIRECTIONS.indexOf(direction);
  return DIRECTIONS[(index + 1) % 4];
}

/** 同立方体面内的严格正交 L 形路径（最多 1 个 90° 拐角，永不走锯齿阶梯）。 */
function traceSameFaceLPath(
  from: SurfacePoint,
  to: SurfacePoint,
  size: number,
  cornerFlip: boolean,
  maxSteps: number,
): BeltPlacement[] {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const totalSteps = Math.abs(dx) + Math.abs(dy);
  if (totalSteps === 0 || totalSteps > maxSteps) return [];

  const legs: Array<{ direction: SurfaceDirection; count: number }> = [];
  const horiz = dx !== 0 ? { direction: (dx > 0 ? 'east' : 'west') as SurfaceDirection, count: Math.abs(dx) } : null;
  const vert = dy !== 0 ? { direction: (dy > 0 ? 'south' : 'north') as SurfaceDirection, count: Math.abs(dy) } : null;

  if (cornerFlip) {
    if (vert) legs.push(vert);
    if (horiz) legs.push(horiz);
  } else {
    if (horiz) legs.push(horiz);
    if (vert) legs.push(vert);
  }

  const result: BeltPlacement[] = [];
  let current: SurfacePoint = { x: from.x, y: from.y };
  let lastCarriedDirection: SurfaceDirection = legs[0].direction;

  for (const leg of legs) {
    let dir = leg.direction;
    for (let step = 0; step < leg.count; step += 1) {
      result.push({ tile: current, direction: dir });
      const next = surfaceStep(current, dir, size);
      current = next.tile;
      dir = next.direction;
      lastCarriedDirection = dir;
    }
  }
  result.push({ tile: current, direction: lastCarriedDirection });
  return result;
}

/** 跨立方体面时尝试严格 0/1 拐角正交路径（保持携带朝向穿过面接缝）。 */
function probeCrossFaceLPath(
  from: SurfacePoint,
  to: SurfacePoint,
  size: number,
  firstDirections: readonly SurfaceDirection[],
  maxSteps: number,
): BeltPlacement[] | null {
  let best: BeltPlacement[] | null = null;
  let bestLength = maxSteps + 2;

  for (const startDir of firstDirections) {
    const leg1: BeltPlacement[] = [];
    const seen1 = new Set<string>([tileKey(from)]);
    let cur1: SurfacePoint = { x: from.x, y: from.y };
    let dir1: SurfaceDirection = startDir;

    for (let k = 1; k <= maxSteps && k + 1 < bestLength; k += 1) {
      const step1 = surfaceStep(cur1, dir1, size);
      leg1.push({ tile: cur1, direction: dir1 });
      cur1 = step1.tile;
      dir1 = step1.direction;
      if (sameTile(cur1, to)) {
        const candidate = [...leg1, { tile: cur1, direction: dir1 }];
        if (candidate.length < bestLength) {
          best = candidate;
          bestLength = candidate.length;
        }
        break;
      }
      const key1 = tileKey(cur1);
      if (seen1.has(key1)) break;
      seen1.add(key1);

      const remaining = Math.min(maxSteps - k, bestLength - k - 2);
      if (remaining <= 0) continue;

      for (const turnDir of [turnLeft(dir1), turnRight(dir1)]) {
        const leg2: BeltPlacement[] = [];
        let cur2 = cur1;
        let dir2 = turnDir;
        let blocked = false;
        for (let j = 1; j <= remaining; j += 1) {
          const step2 = surfaceStep(cur2, dir2, size);
          leg2.push({ tile: cur2, direction: dir2 });
          cur2 = step2.tile;
          dir2 = step2.direction;
          if (sameTile(cur2, to)) {
            const candidate = [...leg1, ...leg2, { tile: cur2, direction: dir2 }];
            if (candidate.length < bestLength) {
              best = candidate;
              bestLength = candidate.length;
            }
            break;
          }
          if (seen1.has(tileKey(cur2))) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;
      }
    }
  }
  return best;
}

/** 跨三面角点等无法 1 拐角直达时的兜底：带拐角惩罚的最短正交路径（避免锯齿）。 */
function traceMinTurnFallback(
  from: SurfacePoint,
  to: SurfacePoint,
  size: number,
  cornerFlip: boolean,
  maxSteps: number,
): BeltPlacement[] {
  const goal = surfaceNormal(to, size);
  const preferredOrder: SurfaceDirection[] = cornerFlip
    ? ['north', 'south', 'east', 'west']
    : ['east', 'west', 'north', 'south'];

  interface Node {
    tile: SurfacePoint;
    incomingDir: SurfaceDirection | null;
    steps: number;
    cost: number;
    path: BeltPlacement[];
    visited: Set<string>;
  }

  const startKey = tileKey(from);
  const bestCost = new Map<string, number>();
  const queue: Node[] = [{
    tile: from,
    incomingDir: null,
    steps: 0,
    cost: 0,
    path: [],
    visited: new Set([startKey]),
  }];

  const MAX_EXPANSIONS = 1200;
  let expansions = 0;

  while (queue.length > 0 && expansions < MAX_EXPANSIONS) {
    let bestIdx = 0;
    for (let i = 1; i < queue.length; i += 1) {
      if (queue[i].cost < queue[bestIdx].cost) bestIdx = i;
    }
    const current = queue.splice(bestIdx, 1)[0];
    expansions += 1;

    if (current.steps >= maxSteps) continue;

    for (let orderIdx = 0; orderIdx < preferredOrder.length; orderIdx += 1) {
      const dir = preferredOrder[orderIdx];
      const next = surfaceStep(current.tile, dir, size);
      const nextKey = tileKey(next.tile);
      if (current.visited.has(nextKey)) continue;

      const isTurn = current.incomingDir !== null && current.incomingDir !== dir;
      const stepPenalty = 10 + (isTurn ? 4 : 0) + orderIdx * 0.01;
      const gCost = current.steps * 10 + (isTurn ? 4 : 0);
      const nextSteps = current.steps + 1;

      if (sameTile(next.tile, to)) {
        return [
          ...current.path,
          { tile: current.tile, direction: dir },
          { tile: next.tile, direction: next.direction },
        ];
      }

      const stateKey = `${nextKey}|${next.direction}`;
      const recorded = bestCost.get(stateKey);
      if (recorded !== undefined && recorded <= gCost) continue;
      bestCost.set(stateKey, gCost);

      const n = surfaceNormal(next.tile, size);
      const chordDist = Math.hypot(n.x - goal.x, n.y - goal.y, n.z - goal.z);
      const heuristic = chordDist * size * 6;
      const nextVisited = new Set(current.visited);
      nextVisited.add(nextKey);
      queue.push({
        tile: next.tile,
        incomingDir: next.direction,
        steps: nextSteps,
        cost: current.cost + stepPenalty + heuristic * 0.25,
        path: [...current.path, { tile: current.tile, direction: dir }],
        visited: nextVisited,
      });
    }
  }
  return [];
}

/**
 * DSP 正交 L 形传送带寻路（同面严格 2 段 L 拐角，跨面自动沿球面切向延续，绝不产生锯齿阶梯）。
 * 保持与旧 3 参签名完全兼容；第 4 参 `options.cornerFlip` 供 Tab 键实时翻转拐角方向。
 */
export function traceBeltStroke(
  from: SurfacePoint,
  to: SurfacePoint,
  size: number,
  options?: BeltPathOptions,
): BeltPlacement[] {
  if (sameTile(from, to)) return [];
  const cornerFlip = options?.cornerFlip ?? false;
  const maxSteps = Math.max(1, options?.maxSteps ?? DEFAULT_MAX_STEPS);

  if (surfaceFace(from, size) === surfaceFace(to, size)) {
    return traceSameFaceLPath(from, to, size, cornerFlip, maxSteps);
  }

  const primaryAxes: readonly SurfaceDirection[] = cornerFlip ? ['north', 'south'] : ['east', 'west'];
  const secondaryAxes: readonly SurfaceDirection[] = cornerFlip ? ['east', 'west'] : ['north', 'south'];

  const primary = probeCrossFaceLPath(from, to, size, primaryAxes, maxSteps);
  const secondary = probeCrossFaceLPath(from, to, size, secondaryAxes, maxSteps);
  if (primary && secondary) {
    if (primary.length !== secondary.length) {
      return primary.length < secondary.length ? primary : secondary;
    }
    const pTurns = countBeltPathTurns(primary);
    const sTurns = countBeltPathTurns(secondary);
    if (pTurns !== sTurns) return pTurns < sTurns ? primary : secondary;
    return primary;
  }
  if (primary) return primary;
  if (secondary) return secondary;

  return traceMinTurnFallback(from, to, size, cornerFlip, maxSteps);
}

/** 统计路径中的 90° 转弯次数。 */
export function countBeltPathTurns(path: readonly BeltPlacement[]): number {
  let turns = 0;
  for (let index = 1; index < path.length - 1; index += 1) {
    if (path[index].direction !== path[index - 1].direction) turns += 1;
  }
  return turns;
}

/** 返回 L 路径的第一个拐角格（直行路径返回 null）。 */
export function findBeltCornerTile(path: readonly BeltPlacement[]): SurfacePoint | null {
  for (let index = 1; index < path.length - 1; index += 1) {
    if (path[index].direction !== path[index - 1].direction) {
      return path[index].tile;
    }
  }
  return null;
}

/**
 * 指针从 `from` 移到 `to` 后更新拖拽路径（逐格处理笔迹，第 19 轮 §3.5 / B3–B5）。
 *
 * 保留既有逐格回拖截断与跨面步进契约，供增量拖拽调用方与回归单测复用。
 */
export function applyBeltStrokeStep(
  path: readonly BeltElevationPlacement[],
  from: SurfacePoint,
  to: SurfacePoint,
  size: number,
  options?: BeltPathOptions,
): BeltElevationPlacement[] | null {
  const segment = traceBeltStroke(from, to, size, options);
  if (segment.length === 0) return null;
  const next = path.map(part => ({ ...part }));
  for (let index = 1; index < segment.length; index += 1) {
    const part = segment[index];
    const stepDirection = segment[index - 1].direction;
    const revisited = next.findIndex(entry => entry.tile.x === part.tile.x && entry.tile.y === part.tile.y);
    if (revisited >= 0) {
      next.length = revisited + 1;
      if (revisited > 0) next[revisited] = { ...next[revisited], direction: next[revisited - 1].direction };
      continue;
    }
    const previous = next[next.length - 1];
    next[next.length - 1] = { ...previous, direction: stepDirection };
    next.push({ tile: part.tile, direction: stepDirection, elevation: previous.elevation });
  }
  return next;
}

function isCardinal(direction: string | undefined): direction is SurfaceDirection {
  return direction === 'north' || direction === 'east' || direction === 'south' || direction === 'west';
}

/**
 * 建造模式给的朝向是不是明确四向（`Direction` 里的 'auto' 不算）。
 * 拖拽铺带第一格与单格放置都要用它区分「玩家选了方向」与「交给建造模式兜底」。
 */
export function isCardinalDirection(direction: string | undefined): direction is SurfaceDirection {
  return isCardinal(direction);
}

/**
 * 拖拽铺带第一格的高度（§3.5）：
 * 相邻若有一条现成带子正对着这一格输出（它的 output 方向步进一格 = 本格），
 * 取那条带子的高度（多条取最高，保证接着往上叠而不是往下钻）；否则取目标高度。
 */
export function resolveBeltStartElevation(
  tile: SurfacePoint,
  targetElevation: number,
  belts: readonly ExistingBeltLike[],
  size: number,
  playerId?: string,
  isSingle = false,
): number {
  let upstream: number | undefined;
  for (const belt of belts) {
    if (!belt.type.startsWith('conveyor_belt_')) continue;
    if (playerId && belt.owner_id !== playerId) continue;
    if (!isCardinal(belt.conveyor?.output)) continue;
    const origin = { x: Math.round(belt.position.x), y: Math.round(belt.position.y) };
    const next = surfaceStep(origin, belt.conveyor.output, size).tile;
    if (next.x !== tile.x || next.y !== tile.y) continue;
    const elevation = clampBeltElevation(belt.conveyor?.elevation ?? 0);
    upstream = upstream === undefined ? elevation : Math.max(upstream, elevation);
  }
  const target = clampBeltElevation(targetElevation);
  if (upstream === undefined) return target;
  return isSingle && target > upstream ? target : upstream;
}

/**
 * 下一格高度（§3.5）：
 * - 与上一格同方向（直行）→ 向目标高度走 1 步（每格最多 ±1）；
 * - 转弯 → 保持上一格高度（坡道上不许转弯，服务端坡道也只认直行延续）。
 */
export function stepBeltElevation(
  previous: Pick<BeltElevationPlacement, 'direction' | 'elevation'>,
  next: Pick<BeltPlacement, 'direction'>,
  targetElevation: number,
): number {
  const current = clampBeltElevation(previous.elevation);
  if (previous.direction !== next.direction) return current;
  const target = clampBeltElevation(targetElevation);
  if (target === current) return current;
  return clampBeltElevation(current + Math.sign(target - current));
}

/** 整条拖拽路径逐格定高（纯函数，拖拽预览与单测共用）。 */
export function assignBeltElevations(
  stroke: readonly BeltPlacement[],
  startElevation: number,
  targetElevation: number,
): BeltElevationPlacement[] {
  const result: BeltElevationPlacement[] = [];
  for (let index = 0; index < stroke.length; index += 1) {
    const elevation = index === 0
      ? clampBeltElevation(startElevation)
      : stepBeltElevation(result[index - 1], stroke[index], targetElevation);
    result.push({ ...stroke[index], elevation });
  }
  return result;
}

function buildingMatchesLayer(building: BeltSnapBuildingLike, targetElevation: number): boolean {
  const isBelt = building.type.startsWith('conveyor_belt_');
  if (targetElevation > 0) {
    return isBelt && clampBeltElevation(building.conveyor?.elevation ?? 0) === targetElevation;
  }
  if (isBelt) {
    return clampBeltElevation(building.conveyor?.elevation ?? 0) === 0;
  }
  return occupiesGround({
    type: building.type,
    position: { x: building.position.x, y: building.position.y, z: building.position.z ?? 0 },
    conveyor: building.conveyor as Building['conveyor'],
  });
}

function buildingHasTile(building: BeltSnapBuildingLike, tile: SurfacePoint, faceSize: number): boolean {
  const bx = Math.round(building.position.x);
  const by = Math.round(building.position.y);
  if (bx === tile.x && by === tile.y) return true;
  if (!building.runtime?.params?.footprint) return false;
  return tileContainsBuilding(building as Building, tile.x, tile.y, faceSize);
}

function hasPortDirection(building: BeltSnapBuildingLike, wanted: 'input' | 'output'): boolean {
  const ports = building.runtime?.params?.io_ports ?? [];
  return ports.some((port) => port.direction === wanted || port.direction === 'both');
}

/**
 * 磁吸传送带起点/终点到相邻已有传送带或建筑物流端口。
 *
 * - `role === 'start'`：优先识别指向本格的上游传送带（沿其流向延伸），其次识别邻接建筑输出口（背离建筑引出）。
 * - `role === 'end'`：优先识别同格/邻接且可接受插入的下游传送带，其次识别邻接建筑输入口（指向建筑汇入）。
 */
export function snapBeltEndpoint(
  tile: SurfacePoint,
  role: 'start' | 'end',
  buildings: readonly BeltSnapBuildingLike[],
  faceSize: number,
  options?: BeltSnapOptions,
): BeltSnapResult | null {
  const targetElevation = clampBeltElevation(options?.elevation ?? 0);
  const playerId = options?.playerId;
  const preferred = options?.preferredDirection;

  const eligible = buildings.filter((building) => {
    if (playerId && building.owner_id && building.owner_id !== playerId) return false;
    return buildingMatchesLayer(building, targetElevation);
  });

  // 1. 落点格本身已有同层传送带（衔接/分叉）
  for (const building of eligible) {
    if (!building.type.startsWith('conveyor_belt_')) continue;
    if (!buildingHasTile(building, tile, faceSize)) continue;
    if (isCardinal(building.conveyor?.output)) {
      return {
        tile,
        direction: building.conveyor.output,
        kind: 'belt',
        buildingId: building.id,
        buildingType: building.type,
        targetTile: toTilePoint({ x: building.position.x, y: building.position.y, z: 0 }),
        elevation: targetElevation,
      };
    }
  }

  interface ScoredCandidate {
    result: BeltSnapResult;
    priority: number;
  }
  const candidates: ScoredCandidate[] = [];

  for (const stepDir of DIRECTIONS) {
    const neighborStep = surfaceStep(tile, stepDir, faceSize);
    const neighborTile = neighborStep.tile;
    const carriedIntoNeighbor = neighborStep.direction;
    const neighborBuildings = eligible.filter((building) => buildingHasTile(building, neighborTile, faceSize));

    for (const neighbor of neighborBuildings) {
      const isBelt = neighbor.type.startsWith('conveyor_belt_') || Boolean(neighbor.conveyor);
      if (role === 'start') {
        if (isBelt && isCardinal(neighbor.conveyor?.output)) {
          const origin = { x: Math.round(neighbor.position.x), y: Math.round(neighbor.position.y) };
          const upstreamOut = surfaceStep(origin, neighbor.conveyor.output, faceSize);
          if (sameTile(upstreamOut.tile, tile)) {
            const dir = upstreamOut.direction;
            candidates.push({
              priority: (preferred && dir === preferred ? 0 : 1),
              result: {
                tile,
                direction: dir,
                kind: 'belt',
                buildingId: neighbor.id,
                buildingType: neighbor.type,
                targetTile: neighborTile,
                elevation: clampBeltElevation(neighbor.conveyor?.elevation ?? targetElevation),
              },
            });
          }
        } else if (!isBelt && targetElevation === 0 && (hasPortDirection(neighbor, 'output') || neighbor.splitter)) {
          // 建筑在 stepDir 侧，传送带从本格背离建筑引出（OPPOSITE_DIRECTION[stepDir]）
          const dir = OPPOSITE_DIRECTION[stepDir];
          candidates.push({
            priority: 10 + (preferred && dir === preferred ? 0 : 1),
            result: {
              tile,
              direction: dir,
              kind: 'port',
              buildingId: neighbor.id,
              buildingType: neighbor.type,
              targetTile: neighborTile,
              elevation: 0,
            },
          });
        }
      } else {
        // role === 'end': 末端指向 neighbor（方向 = stepDir），从 neighbor 看来是从 OPPOSITE_DIRECTION[carriedIntoNeighbor] 侧插入
        if (isBelt && neighbor.conveyor) {
          const allowed = conveyorAllowedInputs(neighbor.conveyor, neighbor.splitter);
          const insertSide = OPPOSITE_DIRECTION[carriedIntoNeighbor];
          if (allowed.has(insertSide)) {
            candidates.push({
              priority: (preferred && stepDir === preferred ? 0 : 1),
              result: {
                tile,
                direction: stepDir,
                kind: 'belt',
                buildingId: neighbor.id,
                buildingType: neighbor.type,
                targetTile: neighborTile,
                elevation: clampBeltElevation(neighbor.conveyor?.elevation ?? targetElevation),
              },
            });
          }
        } else if (!isBelt && targetElevation === 0 && hasPortDirection(neighbor, 'input')) {
          candidates.push({
            priority: 10 + (preferred && stepDir === preferred ? 0 : 1),
            result: {
              tile,
              direction: stepDir,
              kind: 'port',
              buildingId: neighbor.id,
              buildingType: neighbor.type,
              targetTile: neighborTile,
              elevation: 0,
            },
          });
        }
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((left, right) => left.priority - right.priority);
  return candidates[0].result;
}

/**
 * DSP 拖拽铺带一体化规划：正交 L 路径 + Tab 拐角翻转 + 首尾磁吸 + 分层爬坡定高。
 */
export function planBeltLPath(input: PlanBeltLPathInput): BeltLPathPlan {
  const cornerFlip = input.cornerFlip ?? false;
  const targetElevation = clampBeltElevation(input.targetElevation ?? 0);
  const buildings = input.buildings ?? [];
  const snapEnabled = input.snapToPorts !== false && buildings.length > 0;
  const fallbackDirection: SurfaceDirection = input.fallbackDirection ?? 'east';

  const startElevation = input.startElevation !== undefined
    ? clampBeltElevation(input.startElevation)
    : resolveBeltStartElevation(
      input.startTile,
      targetElevation,
      buildings,
      input.faceSize,
      input.playerId,
      sameTile(input.startTile, input.endTile),
    );

  const startSnap = snapEnabled
    ? snapBeltEndpoint(input.startTile, 'start', buildings, input.faceSize, {
      playerId: input.playerId,
      elevation: startElevation,
      preferredDirection: fallbackDirection,
    })
    : null;

  let baseStroke: BeltPlacement[];
  if (sameTile(input.startTile, input.endTile)) {
    const endSnapSingle = snapEnabled
      ? snapBeltEndpoint(input.endTile, 'end', buildings, input.faceSize, {
        playerId: input.playerId,
        elevation: startElevation,
        preferredDirection: startSnap?.direction ?? fallbackDirection,
      })
      : null;
    const singleDir = endSnapSingle?.direction ?? startSnap?.direction ?? fallbackDirection;
    const placements = assignBeltElevations([{ tile: input.startTile, direction: singleDir }], startElevation, targetElevation);
    return {
      placements,
      startSnap,
      endSnap: endSnapSingle,
      cornerTile: null,
      cornerFlip,
      turns: 0,
    };
  }

  baseStroke = traceBeltStroke(input.startTile, input.endTile, input.faceSize, {
    cornerFlip,
    maxSteps: input.maxSteps,
  });

  if (baseStroke.length === 0) {
    const placements = assignBeltElevations(
      [{ tile: input.startTile, direction: startSnap?.direction ?? fallbackDirection }],
      startElevation,
      targetElevation,
    );
    return { placements, startSnap, endSnap: null, cornerTile: null, cornerFlip, turns: 0 };
  }

  const tail = baseStroke[baseStroke.length - 1];
  const prelim = assignBeltElevations(baseStroke, startElevation, targetElevation);
  const tailElevation = prelim[prelim.length - 1]?.elevation ?? targetElevation;

  const endSnap = snapEnabled
    ? snapBeltEndpoint(tail.tile, 'end', buildings, input.faceSize, {
      playerId: input.playerId,
      elevation: tailElevation,
      preferredDirection: tail.direction,
    })
    : null;

  // 若终点磁吸到邻接下游传送带或输入端口（且不掉头指回倒数第二格），自动对准末格输出方向
  if (endSnap) {
    const prevTile = baseStroke.length >= 2 ? baseStroke[baseStroke.length - 2].tile : null;
    const snappedTarget = surfaceStep(tail.tile, endSnap.direction, input.faceSize).tile;
    const wouldReverseIntoSelf = prevTile !== null && sameTile(snappedTarget, prevTile);
    if (!wouldReverseIntoSelf) {
      baseStroke = [
        ...baseStroke.slice(0, -1),
        { tile: tail.tile, direction: endSnap.direction },
      ];
    }
  }

  const placements = assignBeltElevations(baseStroke, startElevation, targetElevation);
  return {
    placements,
    startSnap,
    endSnap,
    cornerTile: findBeltCornerTile(baseStroke),
    cornerFlip,
    turns: countBeltPathTurns(baseStroke),
  };
}

function scaleCost(unitItems: readonly ItemAmount[], count: number): ItemAmount[] {
  if (count <= 0 || unitItems.length === 0) return [];
  return unitItems.map((item) => ({ item_id: item.item_id, quantity: item.quantity * count }));
}

function formatCostSummary(
  items: readonly ItemAmount[],
  itemName: (itemId: string) => string,
): string {
  if (items.length === 0) return '';
  return items.map((item) => `${itemName(item.item_id)} ×${item.quantity}`).join(' · ');
}

/**
 * 逐格评估整条传送带路径的建造合法性与累计耗材（供 3D 幽灵逐格染红/染绿与光标 HUD 显示）。
 */
export function evaluateBeltPath(input: EvaluateBeltPathInput): BeltPathEvaluation {
  const entry = getBuildingCatalogEntry(input.catalog, input.buildingType);
  const unitCost = entry?.build_cost?.items ?? [];
  const itemName = input.itemName ?? ((itemId: string) => getItemDisplayName(input.catalog, itemId));
  const buildingName = input.buildingName ?? ((type: string) => getBuildingDisplayName(input.catalog, type));

  const remainingInventory: ItemInventory | undefined = input.inventory
    ? { ...input.inventory }
    : undefined;

  const tiles: BeltPathTileEvaluation[] = [];
  const seenKeys = new Set<string>();
  let validCount = 0;
  let affordableCount = 0;

  for (const placement of input.placements) {
    const layerKey = `${placement.tile.x}:${placement.tile.y}@${placement.elevation}`;
    const duplicate = seenKeys.has(layerKey);
    seenKeys.add(layerKey);

    const assessment = assessBuildTiles(
      input.catalog,
      input.buildingType,
      input.planet,
      { x: placement.tile.x, y: placement.tile.y, z: 0 },
      input.playerId,
      undefined,
      undefined,
      input.runtime,
      placement.elevation,
      input.mechaUnbound,
    );

    const spatiallyValid = !duplicate && !shouldBlockBuildLocally(assessment);
    let affordable = !input.mechaUnbound;
    let stepShortages: BuildItemShortage[] = [];

    if (!input.mechaUnbound && remainingInventory) {
      stepShortages = compareBuildItems(entry, remainingInventory)
        .filter((item) => item.short)
        .map(({ short: _short, ...item }) => item);
      affordable = stepShortages.length === 0;
      if (spatiallyValid && affordable) {
        for (const costItem of unitCost) {
          remainingInventory[costItem.item_id] = Math.max(
            0,
            (remainingInventory[costItem.item_id] ?? 0) - costItem.quantity,
          );
        }
        affordableCount += 1;
      }
    } else if (spatiallyValid && affordable) {
      affordableCount += 1;
    }

    const valid = spatiallyValid && affordable;
    if (valid) validCount += 1;

    let reason: string | undefined;
    if (duplicate) {
      reason = '路径格重复';
    } else if (!spatiallyValid && assessment) {
      reason = describeBuildBlock(assessment, itemName, buildingName) || '无法建造';
    } else if (!affordable && stepShortages.length > 0) {
      reason = `缺少 ${stepShortages.map((item) => `${itemName(item.item_id)} ${item.quantity - item.owned}`).join('、')}`;
    } else if (input.mechaUnbound && assessment) {
      reason = describeBuildBlock(assessment, itemName, buildingName);
    }

    tiles.push({
      placement,
      valid,
      spatiallyValid,
      affordable,
      ...(reason ? { reason } : {}),
      assessment,
    });
  }

  const totalCount = input.placements.length;
  const totalCost = scaleCost(unitCost, totalCount);
  const validCost = scaleCost(unitCost, validCount);
  const missingItems: BuildItemShortage[] = input.inventory
    ? totalCost
      .map((item) => ({
        item_id: item.item_id,
        quantity: item.quantity,
        owned: input.inventory?.[item.item_id] ?? 0,
      }))
      .filter((item) => item.owned < item.quantity)
    : [];

  return {
    tiles,
    totalCount,
    validCount,
    invalidCount: totalCount - validCount,
    affordableCount,
    allValid: totalCount > 0 && validCount === totalCount,
    totalCost,
    validCost,
    missingItems,
    costSummary: formatCostSummary(totalCost, itemName),
  };
}

/** Helper re-export so callers inspecting building footprints on multi-tile snap targets stay aligned. */
export { getBuildingFootprint, beltElevation };

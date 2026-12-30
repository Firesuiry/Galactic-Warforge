import {
  surfaceCoordinate,
  surfaceFace,
  surfaceNormal,
  surfaceStep,
  surfaceTile,
  type SurfaceDirection,
  type SurfaceVector,
} from '@shared/surface';

export interface UnitMotionWorld {
  faceSize: number;
  tickRate: number;
  /** 地面单位是否被地形或建筑阻挡（含视口内已知障碍）；空中单位自动忽略。 */
  isTileBlocked: (x: number, y: number) => boolean;
}

export interface UnitAuthoritativeInput {
  id: string;
  /** 权威渲染锚点（含 squadLayouts 槽位偏移或 unit.position；原始格坐标也在 authoritativeTile 给出）。 */
  position: { x: number; y: number };
  authoritativeTile: { x: number; y: number };
  domain?: string;
  moveSpeed?: number;
  path?: readonly { x: number; y: number }[];
  pathIndex?: number;
  moveProgress?: number;
  blockedTicks?: number;
  orderPos?: { x: number; y: number } | null;
  /** 来自 unitHeading（锁定目标/军团朝向等优先朝向），非移动或交火时优先采用。 */
  preferredHeading?: number | null;
  /** 静止默认朝向（基于 hashUnitId）。 */
  idleHeading?: number;
}

export interface DirectControlInput {
  /** 屏幕水平输入：-1 (A) .. +1 (D)（提供 moveDir 时可省略）。 */
  moveX?: number;
  /** 屏幕垂直输入：+1 (W) .. -1 (S)（提供 moveDir 时可省略）。 */
  moveY?: number;
  /** 可选：调用方已投影到星球局部坐标系的切向移动方向向量（优先采用）。 */
  moveDir?: SurfaceVector;
  /** 当前相机在星球局部坐标系下的右向量（缺省按本地正东）。 */
  cameraRight?: SurfaceVector;
  /** 当前相机在星球局部坐标系下的上向量（缺省按本地正北）。 */
  cameraUp?: SurfaceVector;
}

export interface UnitMotionSample {
  /** 连续球面单位法线（已归一化，场景乘 RADIUS 即可放置，支持跨面无缝平滑）。 */
  normal: { x: number; y: number; z: number };
  /** 连续网格坐标（用于选框、朝向/调试采样）。 */
  tile: { x: number; y: number };
  /** 平滑偏航角（弧度，与 unitHeading 同口径：atan2(dx, dy)，0 = 朝南）。 */
  heading: number;
  /** 当前是否在移动（供步态摇摆 sway 使用；freeze=true 时恒 false）。 */
  moving: boolean;
  /** 是否处于本地预测中（供调试/测试校验）。 */
  predicting: boolean;
  /** 是否处于飞行/悬停模式（freeze=true 时恒 false）。 */
  flight: boolean;
  /** 平滑离地高度偏移（格宽倍数，地面为 0，飞行悬停约 1.35；freeze=true 时恒 0）。 */
  altitudeOffset: number;
  /** 机身前倾俯仰角（弧度，飞行加速时前倾；freeze=true 时恒 0）。 */
  pitch: number;
  /** 机身转向侧倾角（弧度，飞行转向时微倾；freeze=true 时恒 0）。 */
  bank: number;
  /** 当前是否处于 WASD 直接操控状态（freeze=true 时恒 false）。 */
  directControlled: boolean;
}

export interface LocalPathOptions {
  air?: boolean;
  /** 单次本地寻路扩展节点上限，避免长距离或死路卡帧。 */
  maxNodes?: number;
  /** 终点被阻挡时允许落入的邻域半径（对齐服务端 targetNearRadius）。 */
  nearRadius?: number;
}

interface TileCoord {
  x: number;
  y: number;
}

interface ActivePrediction {
  token?: string;
  target: TileCoord;
  startedAuthTile: TileCoord;
  startedOrderPos: TileCoord | null;
  age: number;
}

interface DirectControlState {
  moveX: number;
  moveY: number;
  moveDir?: SurfaceVector;
  cameraRight?: SurfaceVector;
  cameraUp?: SurfaceVector;
  active: boolean;
  /** 松键后的宽限倒计时（秒），避免刚松键就被旧快照拉回。 */
  releaseGrace: number;
  /** 距离上次吐出 syncTarget 的累计时间（秒）。 */
  syncCooldown: number;
  lastSyncTile: TileCoord | null;
  lastSyncHeading: number | null;
  pendingSyncTarget: TileCoord | null;
}

interface UnitTrackState {
  id: string;
  air: boolean;
  moveSpeed: number;
  /** 权威渲染锚点（可能含编队槽位微偏）。 */
  authPosition: TileCoord;
  /** 权威所在整数格。 */
  authTile: TileCoord;
  /** 权威连续法线（结合 moveProgress 或渲染锚点）。 */
  authNormal: SurfaceVector;
  /** 服务端权威路径（完整数组）。 */
  authPath: readonly TileCoord[];
  authPathIndex: number;
  authMoveProgress: number;
  authBlockedTicks: number;
  authOrderPos: TileCoord | null;
  /** 权威锚点是否与整数格重合（非编队偏移时可沿路径做逐格推进）。 */
  followsTilePath: boolean;
  preferredHeading: number | null;
  idleHeading: number;
  /** 当前视觉单位球法线。 */
  visualNormal: SurfaceVector;
  /** 当前视觉连续格坐标。 */
  visualTile: TileCoord;
  /** 当前平滑偏航角。 */
  heading: number;
  /** 当前是否处于运动状态。 */
  moving: boolean;
  /** 飞行模式状态与姿态平滑量。 */
  flight: boolean;
  altitudeOffset: number;
  pitch: number;
  bank: number;
  /** WASD 直接操控状态。 */
  direct: DirectControlState | null;
  /** 当前驱动视觉推进的路径（本地预测路径或服务端路径）。 */
  activePath: TileCoord[];
  /** 当前正在走向 activePath[activeIndex]；fromNormal -> activePath[activeIndex]。 */
  activeIndex: number;
  segmentFrom: SurfaceVector;
  segmentTo: SurfaceVector;
  segmentProgress: number;
  /** 本地预测上下文。 */
  prediction: ActivePrediction | null;
}

const DIRECTIONS: readonly SurfaceDirection[] = ['north', 'east', 'south', 'west'];
const DEFAULT_MOVE_SPEED = 0.5;
const DEFAULT_TICK_RATE = 10;
const DEFAULT_MAX_NODES = 4096;
const DEFAULT_NEAR_RADIUS = 2;
/** 软纠偏阈值（格）：<= 该值只微调速度，禁止回弹。 */
const SOFT_RECONCILE_CELLS = 2.5;
/** 硬对齐阈值（格）：超过该值直接瞬移对齐权威位置（传送/复活/换星）。 */
const HARD_SNAP_CELLS = 8;
/** 本地预测等待服务端确认的最大宽限时长（秒）。 */
const PREDICTION_TIMEOUT_SECONDS = 1.8;
/** 本地预测允许相对权威位置最大超前格数。 */
const MAX_PREDICTION_LEAD_CELLS = 6;
/** 球面位置吸附容差（格）。 */
const SNAP_EPSILON_CELLS = 0.015;
/** 朝向平滑速率（1/s）。 */
const HEADING_SMOOTH_RATE = 10;
/** 单帧最大 dt（秒），避免切后台回来一次跨过半个星球。 */
const MAX_STEP_DT = 0.1;
/** 飞行模式目标离地高度（tileScale 倍数）。 */
const FLIGHT_ALTITUDE_OFFSET = 1.35;
/** 飞行模式速度倍率（相比地面步行）。 */
const FLIGHT_SPEED_MULTIPLIER = 1.45;
/** 飞行加速前倾角（弧度）。 */
const FLIGHT_FORWARD_PITCH = 0.26;
/** 飞行转向最大侧倾角（弧度）。 */
const FLIGHT_MAX_BANK = 0.32;
/** WASD 同步服务端目标格的最小节流间隔（秒）。 */
const DIRECT_SYNC_INTERVAL_SECONDS = 0.2;
/** WASD 前瞻落点距离（格）。 */
const DIRECT_SYNC_LOOKAHEAD_CELLS = 4;
/** WASD 松键后等待服务端追平的宽限时长（秒）。 */
const DIRECT_RELEASE_GRACE_SECONDS = 0.9;
/** WASD 操控允许相对权威最大超前格数（防断网/被挡时无限漂移）。 */
const DIRECT_MAX_LEAD_CELLS = 10;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function dot3(a: SurfaceVector, b: SurfaceVector): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function normalize3(v: SurfaceVector): SurfaceVector {
  const len = Math.hypot(v.x, v.y, v.z);
  if (len <= 1e-12) return { x: 0, y: 0, z: 1 };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function cross3(a: SurfaceVector, b: SurfaceVector): SurfaceVector {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function projectTangent(vec: SurfaceVector, normal: SurfaceVector): SurfaceVector | null {
  const d = dot3(vec, normal);
  const tx = vec.x - normal.x * d;
  const ty = vec.y - normal.y * d;
  const tz = vec.z - normal.z * d;
  const len = Math.hypot(tx, ty, tz);
  if (len < 1e-6) return null;
  return { x: tx / len, y: ty / len, z: tz / len };
}

function angleBetween(a: SurfaceVector, b: SurfaceVector): number {
  return Math.acos(clamp(dot3(a, b), -1, 1));
}

/** 球面线性插值（单位向量）。 */
function slerpNormal(from: SurfaceVector, to: SurfaceVector, t: number): SurfaceVector {
  const alpha = clamp(t, 0, 1);
  if (alpha <= 0) return { x: from.x, y: from.y, z: from.z };
  if (alpha >= 1) return { x: to.x, y: to.y, z: to.z };
  const d = clamp(dot3(from, to), -1, 1);
  if (d > 0.999999) {
    return normalize3({
      x: from.x + (to.x - from.x) * alpha,
      y: from.y + (to.y - from.y) * alpha,
      z: from.z + (to.z - from.z) * alpha,
    });
  }
  const theta = Math.acos(d);
  const sinTheta = Math.sin(theta);
  if (sinTheta < 1e-6) {
    return normalize3({
      x: from.x + (to.x - from.x) * alpha,
      y: from.y + (to.y - from.y) * alpha,
      z: from.z + (to.z - from.z) * alpha,
    });
  }
  const w0 = Math.sin((1 - alpha) * theta) / sinTheta;
  const w1 = Math.sin(alpha * theta) / sinTheta;
  return normalize3({
    x: from.x * w0 + to.x * w1,
    y: from.y * w0 + to.y * w1,
    z: from.z * w0 + to.z * w1,
  });
}

/** 沿球面切向量推进指定弧度角，返回新单位法线。 */
function advanceOnSphere(normal: SurfaceVector, tangentUnit: SurfaceVector, radians: number): SurfaceVector {
  if (radians <= 1e-9) return { x: normal.x, y: normal.y, z: normal.z };
  const c = Math.cos(radians);
  const s = Math.sin(radians);
  return normalize3({
    x: normal.x * c + tangentUnit.x * s,
    y: normal.y * c + tangentUnit.y * s,
    z: normal.z * c + tangentUnit.z * s,
  });
}

/** 两个球面法线之间的大圆距离换算为近似格数。 */
function sphereDistanceCells(a: SurfaceVector, b: SurfaceVector, faceSize: number): number {
  return angleBetween(a, b) * ((2 * faceSize) / Math.PI);
}

function cellsToRadians(cells: number, faceSize: number): number {
  return cells * (Math.PI / (2 * faceSize));
}

function isInAtlasBounds(x: number, y: number, faceSize: number): boolean {
  return x >= 0 && x < faceSize * 3 && y >= 0 && y < faceSize * 2;
}

function tileKey(x: number, y: number, atlasWidth: number): number {
  return y * atlasWidth + x;
}

function sameTile(a: TileCoord | null | undefined, b: TileCoord | null | undefined): boolean {
  if (!a || !b) return false;
  return Math.round(a.x) === Math.round(b.x) && Math.round(a.y) === Math.round(b.y);
}

function localEastSouth(normal: SurfaceVector, faceSize: number): { east: SurfaceVector; south: SurfaceVector } {
  const coord = surfaceCoordinate(normal, faceSize);
  const face = surfaceFace(coord, faceSize);
  const eastSample = surfaceNormal({ x: coord.x + 0.001, y: coord.y }, faceSize, face);
  const east = projectTangent(eastSample, normal) ?? { x: 1, y: 0, z: 0 };
  const south = normalize3(cross3(east, normal));
  return { east, south };
}

/** 在球面某点计算局部东/南切向量，并与 unitHeading（atan2(dx, dy)，0=朝南）保持完全同口径。 */
function tangentHeading(from: SurfaceVector, to: SurfaceVector, faceSize: number): number | null {
  const d = dot3(from, to);
  if (d > 0.99999999) return null;
  const tangent = projectTangent(to, from);
  if (!tangent) return null;
  return tangentVectorHeading(from, tangent, faceSize);
}

function tangentVectorHeading(normal: SurfaceVector, tangentUnit: SurfaceVector, faceSize: number): number | null {
  const { east, south } = localEastSouth(normal, faceSize);
  const eastComp = dot3(tangentUnit, east);
  const southComp = dot3(tangentUnit, south);
  if (eastComp * eastComp + southComp * southComp < 1e-14) return null;
  return Math.atan2(eastComp, southComp);
}

function angleDiff(from: number, to: number): number {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

function stepAngle(current: number, target: number, dt: number): number {
  const rawDiff = angleDiff(current, target);
  if (Math.abs(rawDiff) < 0.002) return target;
  const amount = 1 - Math.exp(-dt * HEADING_SMOOTH_RATE);
  return current + rawDiff * amount;
}

function dampScalar(current: number, target: number, rate: number, dt: number): number {
  const next = current + (target - current) * (1 - Math.exp(-dt * rate));
  return Math.abs(next - target) < 1e-4 ? target : next;
}

/** 二叉最小堆，用于 A* 寻路。 */
class MinHeap {
  private readonly keys: number[] = [];
  private readonly scores: number[] = [];

  get size(): number {
    return this.keys.length;
  }

  push(key: number, score: number): void {
    let idx = this.keys.length;
    this.keys.push(key);
    this.scores.push(score);
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.scores[parent] <= score) break;
      this.keys[idx] = this.keys[parent];
      this.scores[idx] = this.scores[parent];
      idx = parent;
    }
    this.keys[idx] = key;
    this.scores[idx] = score;
  }

  pop(): number {
    const top = this.keys[0];
    const lastKey = this.keys.pop()!;
    const lastScore = this.scores.pop()!;
    const len = this.keys.length;
    if (len > 0) {
      let idx = 0;
      while (true) {
        const left = (idx << 1) + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && this.scores[left] < lastScore) smallest = left;
        if (right < len && this.scores[right] < (smallest === idx ? lastScore : this.scores[left])) {
          smallest = right;
        }
        if (smallest === idx) break;
        this.keys[idx] = this.keys[smallest];
        this.scores[idx] = this.scores[smallest];
        idx = smallest;
      }
      this.keys[idx] = lastKey;
      this.scores[idx] = lastScore;
    }
    return top;
  }
}

/**
 * 立方体球面本地 A* 寻路（支持跨面、障碍绕行、终点被占邻域落点与节点预算上限）。
 * 返回包含起点的路径数组；若起点四周完全被堵死则返回 null。
 */
export function findLocalPath(
  start: { x: number; y: number },
  goal: { x: number; y: number },
  world: Pick<UnitMotionWorld, 'faceSize' | 'isTileBlocked'>,
  options?: LocalPathOptions,
): { x: number; y: number }[] | null {
  const faceSize = Math.max(1, Math.floor(world.faceSize));
  const atlasWidth = faceSize * 3;
  const startTile: TileCoord = { x: Math.round(start.x), y: Math.round(start.y) };
  const goalTile: TileCoord = { x: Math.round(goal.x), y: Math.round(goal.y) };

  if (!isInAtlasBounds(startTile.x, startTile.y, faceSize) || !isInAtlasBounds(goalTile.x, goalTile.y, faceSize)) {
    return null;
  }
  if (startTile.x === goalTile.x && startTile.y === goalTile.y) {
    return [startTile];
  }

  const air = Boolean(options?.air);
  const maxNodes = Math.max(16, Math.floor(options?.maxNodes ?? DEFAULT_MAX_NODES));
  const nearRadius = Math.max(0, Math.floor(options?.nearRadius ?? DEFAULT_NEAR_RADIUS));
  const isBlocked = (x: number, y: number): boolean => (!air && world.isTileBlocked(x, y));

  const startKey = tileKey(startTile.x, startTile.y, atlasWidth);
  const goalKey = tileKey(goalTile.x, goalTile.y, atlasWidth);
  const goalWalkable = !isBlocked(goalTile.x, goalTile.y);

  // 终点不可进入时，收集终点邻域内可进入格（与服务端 targetNearRadius 对齐）。
  let nearGoals: Set<number> | null = null;
  if (!goalWalkable && nearRadius > 0) {
    nearGoals = new Set<number>();
    const seen = new Set<number>([goalKey]);
    const queue: { tile: TileCoord; depth: number }[] = [{ tile: goalTile, depth: 0 }];
    for (let i = 0; i < queue.length; i++) {
      const { tile, depth } = queue[i];
      if (depth > 0 && !isBlocked(tile.x, tile.y)) {
        nearGoals.add(tileKey(tile.x, tile.y, atlasWidth));
      }
      if (depth >= nearRadius) continue;
      for (const dir of DIRECTIONS) {
        const next = surfaceStep(tile, dir, faceSize).tile;
        if (!isInAtlasBounds(next.x, next.y, faceSize)) continue;
        const k = tileKey(next.x, next.y, atlasWidth);
        if (!seen.has(k)) {
          seen.add(k);
          queue.push({ tile: next, depth: depth + 1 });
        }
      }
    }
    if (nearGoals.has(startKey)) {
      return [startTile];
    }
    if (nearGoals.size === 0) {
      return null;
    }
  } else if (!goalWalkable) {
    return null;
  }

  const goalNormal = surfaceNormal(goalTile, faceSize);
  const heuristicScale = (2 * faceSize) / Math.PI * 0.92;
  const heuristic = (x: number, y: number): number => {
    const n = surfaceNormal({ x, y }, faceSize);
    return angleBetween(n, goalNormal) * heuristicScale;
  };

  const gScore = new Map<number, number>([[startKey, 0]]);
  const parent = new Map<number, number>([[startKey, startKey]]);
  const closed = new Set<number>();
  const open = new MinHeap();

  const startH = heuristic(startTile.x, startTile.y);
  open.push(startKey, startH);

  let hitKey = -1;
  let bestKey = startKey;
  let bestH = startH;
  let expanded = 0;

  while (open.size > 0) {
    const curKey = open.pop();
    if (closed.has(curKey)) continue;
    closed.add(curKey);

    if (goalWalkable ? curKey === goalKey : nearGoals!.has(curKey)) {
      hitKey = curKey;
      break;
    }

    expanded++;
    if (expanded >= maxNodes) {
      break;
    }

    const curX = curKey % atlasWidth;
    const curY = (curKey - curX) / atlasWidth;
    const curG = gScore.get(curKey)!;
    const curTile = { x: curX, y: curY };

    for (const dir of DIRECTIONS) {
      const next = surfaceStep(curTile, dir, faceSize).tile;
      if (!isInAtlasBounds(next.x, next.y, faceSize)) continue;
      const nextKey = tileKey(next.x, next.y, atlasWidth);
      if (closed.has(nextKey)) continue;
      if (isBlocked(next.x, next.y)) continue;

      const tentativeG = curG + 1;
      const prevG = gScore.get(nextKey);
      if (prevG === undefined || tentativeG < prevG) {
        gScore.set(nextKey, tentativeG);
        parent.set(nextKey, curKey);
        const h = heuristic(next.x, next.y);
        if (h < bestH) {
          bestH = h;
          bestKey = nextKey;
        }
        open.push(nextKey, tentativeG + h);
      }
    }
  }

  const endKey = hitKey >= 0 ? hitKey : bestKey !== startKey ? bestKey : -1;
  if (endKey < 0) return null;

  const reversed: TileCoord[] = [];
  let cursor = endKey;
  while (true) {
    const x = cursor % atlasWidth;
    const y = (cursor - x) / atlasWidth;
    reversed.push({ x, y });
    const p = parent.get(cursor);
    if (p === undefined || p === cursor) break;
    cursor = p;
  }
  reversed.reverse();
  return reversed;
}

/** 在目标格周围做有限半径 BFS，寻找最近的可步行格（用于地面服务端兼容同步）。 */
function findNearestWalkableTile(
  origin: TileCoord,
  faceSize: number,
  isBlocked: (x: number, y: number) => boolean,
  maxRadius = 4,
): TileCoord | null {
  if (!isInAtlasBounds(origin.x, origin.y, faceSize)) return null;
  if (!isBlocked(origin.x, origin.y)) return origin;
  const atlasWidth = faceSize * 3;
  const seen = new Set<number>([tileKey(origin.x, origin.y, atlasWidth)]);
  const queue: { tile: TileCoord; depth: number }[] = [{ tile: origin, depth: 0 }];
  for (let i = 0; i < queue.length; i++) {
    const { tile, depth } = queue[i];
    if (depth >= maxRadius) continue;
    for (const dir of DIRECTIONS) {
      const next = surfaceStep(tile, dir, faceSize).tile;
      if (!isInAtlasBounds(next.x, next.y, faceSize)) continue;
      const k = tileKey(next.x, next.y, atlasWidth);
      if (seen.has(k)) continue;
      if (!isBlocked(next.x, next.y)) return next;
      seen.add(k);
      queue.push({ tile: next, depth: depth + 1 });
    }
  }
  return null;
}

/**
 * 在一条路径上寻找离指定法线最近的节点索引（从 minIndex 起查），返回索引和格距。
 */
function findNearestWaypointIndex(
  path: readonly TileCoord[],
  minIndex: number,
  normal: SurfaceVector,
  faceSize: number,
): { index: number; distCells: number } {
  let bestIndex = clamp(minIndex, 0, Math.max(0, path.length - 1));
  let bestDist = Number.POSITIVE_INFINITY;
  const start = clamp(minIndex, 0, path.length);
  for (let i = start; i < path.length; i++) {
    const d = sphereDistanceCells(normal, surfaceNormal(path[i], faceSize), faceSize);
    if (d < bestDist) {
      bestDist = d;
      bestIndex = i;
    }
  }
  return { index: bestIndex, distCells: bestDist };
}

/**
 * 计算服务端权威连续法线（未编队偏移且在途时结合 moveProgress 提前插值到下一格）。
 */
function computeAuthoritativeNormal(input: UnitAuthoritativeInput, faceSize: number, followsTilePath: boolean): SurfaceVector {
  const base = surfaceNormal(input.position, faceSize);
  const path = input.path;
  const pathIndex = input.pathIndex ?? 0;
  const progress = input.moveProgress ?? 0;
  const blocked = (input.blockedTicks ?? 0) > 0;
  if (followsTilePath && !blocked && path && pathIndex >= 0 && pathIndex < path.length && progress > 0) {
    const next = surfaceNormal(path[pathIndex], faceSize);
    return slerpNormal(base, next, clamp(progress, 0, 1));
  }
  return base;
}

/**
 * 纯客户端单位/机甲本地预测、WASD 直接操控 + 飞行模式、60fps 球面平滑插值与软纠偏引擎。
 */
export class UnitMotionEngine {
  private readonly tracks = new Map<string, UnitTrackState>();
  private faceSize = 16;
  private tickRate = DEFAULT_TICK_RATE;
  private isTileBlocked: (x: number, y: number) => boolean = () => false;

  /** 每次 /scene 更新时全量同步存活单位，自动清理消失单位；frozen=true 时 100% 直贴权威位。 */
  syncAuthoritative(units: readonly UnitAuthoritativeInput[], world: UnitMotionWorld, frozen: boolean): void {
    const nextFaceSize = Math.max(1, Math.floor(world.faceSize));
    if (this.tracks.size > 0 && nextFaceSize !== this.faceSize) {
      // 换星/网格规格变更时清空旧轨道，防止跨星插值。
      this.tracks.clear();
    }
    this.faceSize = nextFaceSize;
    this.tickRate = world.tickRate > 0 ? world.tickRate : DEFAULT_TICK_RATE;
    this.isTileBlocked = world.isTileBlocked;

    const alive = new Set<string>();
    for (const input of units) {
      alive.add(input.id);
      const existing = this.tracks.get(input.id);
      if (!existing) {
        this.tracks.set(input.id, this.createTrack(input, frozen));
      } else {
        this.reconcileTrack(existing, input, frozen);
      }
    }
    for (const id of this.tracks.keys()) {
      if (!alive.has(id)) {
        this.tracks.delete(id);
      }
    }
  }

  /** 毫秒 0 触发本地预测移动（发令即走）；带 commandToken 便于拒绝时精准回滚。 */
  predictMove(
    unitId: string,
    target: { x: number; y: number },
    world: UnitMotionWorld,
    commandToken?: string,
    frozen = false,
  ): boolean {
    if (frozen) return false;
    const track = this.tracks.get(unitId);
    if (!track) return false;

    this.faceSize = Math.max(1, Math.floor(world.faceSize));
    if (world.tickRate > 0) this.tickRate = world.tickRate;
    this.isTileBlocked = world.isTileBlocked;

    // 点地移动指令接管时结束 WASD 直接操控。
    if (track.direct) {
      track.direct.active = false;
      track.direct.releaseGrace = 0;
      track.direct.pendingSyncTarget = null;
    }

    const startTile = surfaceTile(track.visualNormal, this.faceSize);
    const targetTile: TileCoord = { x: Math.round(target.x), y: Math.round(target.y) };
    const path = findLocalPath(startTile, targetTile, world, { air: track.air || track.flight });
    if (!path || path.length < 2) {
      return false;
    }

    track.prediction = {
      token: commandToken,
      target: targetTile,
      startedAuthTile: { ...track.authTile },
      startedOrderPos: track.authOrderPos ? { ...track.authOrderPos } : null,
      age: 0,
    };
    track.activePath = path;
    track.activeIndex = 1;
    track.segmentFrom = { ...track.visualNormal };
    track.segmentTo = surfaceNormal(path[1], this.faceSize);
    track.segmentProgress = 0;
    track.moving = true;

    const initialHeading = tangentHeading(track.segmentFrom, track.segmentTo, this.faceSize);
    if (initialHeading !== null) {
      track.heading = stepAngle(track.heading, initialHeading, 0.05);
    }
    return true;
  }

  /**
   * 设置/更新某单位（通常为玩家机甲）的 WASD 连续操控输入。
   * 传 null 或 moveX=0 && moveY=0 表示松键停止；松键时会生成一个最终同步目标格。
   */
  setDirectControl(
    unitId: string,
    input: DirectControlInput | null,
    world?: UnitMotionWorld,
    frozen = false,
  ): void {
    if (world) {
      this.faceSize = Math.max(1, Math.floor(world.faceSize));
      if (world.tickRate > 0) this.tickRate = world.tickRate;
      this.isTileBlocked = world.isTileBlocked;
    }
    const track = this.tracks.get(unitId);
    if (!track) return;
    if (frozen) {
      track.direct = null;
      this.snapTrackToAuthority(track);
      return;
    }

    const rawDir = input?.moveDir;
    const dirMag = rawDir ? Math.hypot(rawDir.x, rawDir.y, rawDir.z) : 0;
    const rawX = input?.moveX ?? 0;
    const rawY = input?.moveY ?? 0;
    const axisMag = Math.hypot(rawX, rawY);
    if (!input || (dirMag < 1e-4 && axisMag < 1e-4)) {
      if (track.direct && track.direct.active) {
        track.direct.active = false;
        track.direct.moveX = 0;
        track.direct.moveY = 0;
        track.direct.moveDir = undefined;
        track.direct.releaseGrace = DIRECT_RELEASE_GRACE_SECONDS;
        // 松键时向服务端同步最终停步格，避免服务端停在前一次前瞻点。
        const stopTile = this.resolveSyncTile(surfaceTile(track.visualNormal, this.faceSize), track);
        if (stopTile && !sameTile(stopTile, track.direct.lastSyncTile)) {
          track.direct.pendingSyncTarget = stopTile;
          track.direct.lastSyncTile = stopTile;
        }
      }
      return;
    }

    // 激活 WASD 直接操控：清掉旧点击预测路径。
    track.prediction = null;
    track.activePath = [];
    track.activeIndex = 0;

    const nx = axisMag >= 1e-4 ? rawX / axisMag : 0;
    const ny = axisMag >= 1e-4 ? rawY / axisMag : 0;
    const normalizedDir = dirMag >= 1e-4 && rawDir
      ? { x: rawDir.x / dirMag, y: rawDir.y / dirMag, z: rawDir.z / dirMag }
      : undefined;
    if (!track.direct) {
      track.direct = {
        moveX: nx,
        moveY: ny,
        moveDir: normalizedDir,
        cameraRight: input.cameraRight ? { ...input.cameraRight } : undefined,
        cameraUp: input.cameraUp ? { ...input.cameraUp } : undefined,
        active: true,
        releaseGrace: 0,
        syncCooldown: 0,
        lastSyncTile: null,
        lastSyncHeading: null,
        pendingSyncTarget: null,
      };
    } else {
      track.direct.moveX = nx;
      track.direct.moveY = ny;
      track.direct.moveDir = normalizedDir;
      track.direct.cameraRight = input.cameraRight ? { ...input.cameraRight } : undefined;
      track.direct.cameraUp = input.cameraUp ? { ...input.cameraUp } : undefined;
      track.direct.active = true;
      track.direct.releaseGrace = 0;
    }
  }

  /** 设置某单位飞行/悬停模式（Space 起飞/降落）。 */
  setFlightMode(unitId: string, enabled: boolean, frozen = false): boolean {
    const track = this.tracks.get(unitId);
    if (!track) return false;
    if (frozen) {
      track.flight = false;
      track.altitudeOffset = 0;
      track.pitch = 0;
      track.bank = 0;
      return false;
    }
    track.flight = enabled;
    return track.flight;
  }

  /** 切换某单位飞行/悬停模式，返回切换后的状态。 */
  toggleFlightMode(unitId: string, frozen = false): boolean {
    const track = this.tracks.get(unitId);
    if (!track) return false;
    return this.setFlightMode(unitId, !track.flight, frozen);
  }

  /**
   * 取出并消费 WASD 直接操控节流生成的服务端同步目标格。
   * 无待同步目标时返回 null。
   */
  consumeSyncTarget(unitId: string): { x: number; y: number } | null {
    const track = this.tracks.get(unitId);
    if (!track?.direct?.pendingSyncTarget) return null;
    const target = track.direct.pendingSyncTarget;
    track.direct.pendingSyncTarget = null;
    return { x: target.x, y: target.y };
  }

  /** HTTP 错或 command_result 失败时取消对应预测，回滚对齐权威位置。 */
  cancelPrediction(commandToken: string): void {
    for (const track of this.tracks.values()) {
      if (!track.prediction) continue;
      if (track.prediction.token !== commandToken) continue;
      track.prediction = null;
      this.adoptAuthoritativePath(track, false);
    }
  }

  /** 换星/重置时清空所有状态。 */
  clear(): void {
    this.tracks.clear();
  }

  /** 每帧推进（dt 单位秒）；frozen=true 时直接输出权威位，零漂移。 */
  step(dt: number, frozen: boolean): void {
    if (frozen) {
      for (const track of this.tracks.values()) {
        this.snapTrackToAuthority(track);
      }
      return;
    }
    const safeDt = clamp(Number.isFinite(dt) ? dt : 0, 0, MAX_STEP_DT);
    if (safeDt <= 0) return;

    for (const track of this.tracks.values()) {
      this.stepTrack(track, safeDt);
    }
  }

  /** 读取某单位当前平滑态。 */
  getSample(unitId: string): UnitMotionSample | undefined {
    const track = this.tracks.get(unitId);
    if (!track) return undefined;
    return {
      normal: { x: track.visualNormal.x, y: track.visualNormal.y, z: track.visualNormal.z },
      tile: { x: track.visualTile.x, y: track.visualTile.y },
      heading: track.heading,
      moving: track.moving,
      predicting: track.prediction !== null,
      flight: track.flight,
      altitudeOffset: track.altitudeOffset,
      pitch: track.pitch,
      bank: track.bank,
      directControlled: Boolean(track.direct?.active),
    };
  }

  private createTrack(input: UnitAuthoritativeInput, frozen: boolean): UnitTrackState {
    const followsTilePath =
      Math.abs(input.position.x - input.authoritativeTile.x) < 0.05 &&
      Math.abs(input.position.y - input.authoritativeTile.y) < 0.05;
    const authNormal = frozen
      ? surfaceNormal(input.position, this.faceSize)
      : computeAuthoritativeNormal(input, this.faceSize, followsTilePath);
    const initialHeading = input.preferredHeading ?? input.idleHeading ?? 0;
    const track: UnitTrackState = {
      id: input.id,
      air: input.domain === 'air',
      moveSpeed: input.moveSpeed && input.moveSpeed > 0 ? input.moveSpeed : DEFAULT_MOVE_SPEED,
      authPosition: { x: input.position.x, y: input.position.y },
      authTile: { x: input.authoritativeTile.x, y: input.authoritativeTile.y },
      authNormal,
      authPath: input.path ?? [],
      authPathIndex: input.pathIndex ?? 0,
      authMoveProgress: input.moveProgress ?? 0,
      authBlockedTicks: input.blockedTicks ?? 0,
      authOrderPos: input.orderPos ? { x: input.orderPos.x, y: input.orderPos.y } : null,
      followsTilePath,
      preferredHeading: input.preferredHeading ?? null,
      idleHeading: input.idleHeading ?? 0,
      visualNormal: { ...authNormal },
      visualTile: { x: input.position.x, y: input.position.y },
      heading: initialHeading,
      moving: false,
      flight: false,
      altitudeOffset: 0,
      pitch: 0,
      bank: 0,
      direct: null,
      activePath: [],
      activeIndex: 0,
      segmentFrom: { ...authNormal },
      segmentTo: { ...authNormal },
      segmentProgress: 0,
      prediction: null,
    };
    if (!frozen) {
      this.adoptAuthoritativePath(track, true);
    }
    return track;
  }

  private reconcileTrack(track: UnitTrackState, input: UnitAuthoritativeInput, frozen: boolean): void {
    const prevAuthNormal = track.authNormal;
    const followsTilePath =
      Math.abs(input.position.x - input.authoritativeTile.x) < 0.05 &&
      Math.abs(input.position.y - input.authoritativeTile.y) < 0.05;

    track.air = input.domain === 'air';
    track.moveSpeed = input.moveSpeed && input.moveSpeed > 0 ? input.moveSpeed : DEFAULT_MOVE_SPEED;
    track.authPosition = { x: input.position.x, y: input.position.y };
    track.authTile = { x: input.authoritativeTile.x, y: input.authoritativeTile.y };
    track.authPath = input.path ?? [];
    track.authPathIndex = input.pathIndex ?? 0;
    track.authMoveProgress = input.moveProgress ?? 0;
    track.authBlockedTicks = input.blockedTicks ?? 0;
    track.authOrderPos = input.orderPos ? { x: input.orderPos.x, y: input.orderPos.y } : null;
    track.followsTilePath = followsTilePath;
    track.preferredHeading = input.preferredHeading ?? null;
    track.idleHeading = input.idleHeading ?? track.idleHeading;
    track.authNormal = frozen
      ? surfaceNormal(input.position, this.faceSize)
      : computeAuthoritativeNormal(input, this.faceSize, followsTilePath);

    if (frozen) {
      this.snapTrackToAuthority(track);
      return;
    }

    // 权威位置本身发生远距瞬移（传送/复活）：清掉预测与直控直接硬对齐。
    const authJump = sphereDistanceCells(prevAuthNormal, track.authNormal, this.faceSize);
    if (authJump > HARD_SNAP_CELLS) {
      this.snapTrackToAuthority(track);
      this.adoptAuthoritativePath(track, true);
      return;
    }

    // WASD 直接操控期间或松键宽限期内不让旧权威快照打断手控。
    if (track.direct && (track.direct.active || track.direct.releaseGrace > 0)) {
      return;
    }

    if (track.prediction) {
      if (this.shouldKeepPrediction(track)) {
        return;
      }
      // 服务端已确认或预测失效：交接给权威路径（保留视觉位置防回弹）。
      track.prediction = null;
    }

    const errorCells = sphereDistanceCells(track.visualNormal, track.authNormal, this.faceSize);
    if (errorCells > HARD_SNAP_CELLS) {
      this.snapTrackToAuthority(track);
      this.adoptAuthoritativePath(track, true);
      return;
    }

    this.adoptAuthoritativePath(track, false);
  }

  /** 判断本地预测是否继续保持（尚未被服务端确认、也未被阻挡或覆盖）。 */
  private shouldKeepPrediction(track: UnitTrackState): boolean {
    const pred = track.prediction;
    if (!pred) return false;

    const hasAuthPath = track.authPath.length > 0 && track.authPathIndex < track.authPath.length;
    if (hasAuthPath) {
      const authEnd = track.authPath[track.authPath.length - 1];
      const endDist = sphereDistanceCells(
        surfaceNormal(authEnd, this.faceSize),
        surfaceNormal(pred.target, this.faceSize),
        this.faceSize,
      );
      if (endDist <= DEFAULT_NEAR_RADIUS + 1) {
        return false;
      }
    }
    if (track.authOrderPos) {
      const orderDist = sphereDistanceCells(
        surfaceNormal(track.authOrderPos, this.faceSize),
        surfaceNormal(pred.target, this.faceSize),
        this.faceSize,
      );
      if (orderDist <= DEFAULT_NEAR_RADIUS + 1) {
        return false;
      }
      if (!sameTile(track.authOrderPos, pred.startedOrderPos)) {
        return false;
      }
    }
    if (!sameTile(track.authTile, pred.startedAuthTile)) {
      const startToGoal = sphereDistanceCells(
        surfaceNormal(pred.startedAuthTile, this.faceSize),
        surfaceNormal(pred.target, this.faceSize),
        this.faceSize,
      );
      const nowToGoal = sphereDistanceCells(
        surfaceNormal(track.authTile, this.faceSize),
        surfaceNormal(pred.target, this.faceSize),
        this.faceSize,
      );
      if (nowToGoal < startToGoal - 0.5 || nowToGoal <= DEFAULT_NEAR_RADIUS + 0.5) {
        return false;
      }
    }
    if (track.authBlockedTicks > 0 || pred.age >= PREDICTION_TIMEOUT_SECONDS) {
      return false;
    }
    return true;
  }

  /** 将服务端权威路径同步为 activePath，并在可能时从当前视觉位置平滑衔接。 */
  private adoptAuthoritativePath(track: UnitTrackState, resetVisualSegment: boolean): void {
    const hasAuthPath =
      track.followsTilePath &&
      track.authBlockedTicks === 0 &&
      track.authPath.length > 0 &&
      track.authPathIndex < track.authPath.length;

    if (!hasAuthPath) {
      track.activePath = [];
      track.activeIndex = 0;
      track.segmentProgress = 0;
      return;
    }

    const copied: TileCoord[] = track.authPath.map((p) => ({ x: p.x, y: p.y }));
    track.activePath = copied;

    if (resetVisualSegment) {
      track.activeIndex = clamp(track.authPathIndex, 0, copied.length - 1);
      track.segmentFrom = { ...track.visualNormal };
      track.segmentTo = surfaceNormal(copied[track.activeIndex], this.faceSize);
      track.segmentProgress = 0;
      return;
    }

    const searchStart = Math.max(0, track.authPathIndex - 1);
    const nearest = findNearestWaypointIndex(copied, searchStart, track.visualNormal, this.faceSize);
    let nextIndex = nearest.index;
    if (nextIndex < copied.length - 1) {
      const curNodeNormal = surfaceNormal(copied[nextIndex], this.faceSize);
      const nextNodeNormal = surfaceNormal(copied[nextIndex + 1], this.faceSize);
      const distToCur = sphereDistanceCells(track.visualNormal, curNodeNormal, this.faceSize);
      const distToNext = sphereDistanceCells(track.visualNormal, nextNodeNormal, this.faceSize);
      if (distToCur < 0.35 || distToNext < 1.0) {
        nextIndex = nextIndex + 1;
      }
    }
    if (nextIndex < track.authPathIndex && nearest.distCells > SOFT_RECONCILE_CELLS) {
      nextIndex = track.authPathIndex;
    }

    track.activeIndex = clamp(nextIndex, 0, copied.length - 1);
    track.segmentFrom = { ...track.visualNormal };
    track.segmentTo = surfaceNormal(copied[track.activeIndex], this.faceSize);
    track.segmentProgress = 0;
  }

  private snapTrackToAuthority(track: UnitTrackState): void {
    track.prediction = null;
    track.direct = null;
    track.activePath = [];
    track.activeIndex = 0;
    track.segmentProgress = 0;
    track.visualNormal = { ...track.authNormal };
    track.visualTile = { x: track.authPosition.x, y: track.authPosition.y };
    track.heading = track.preferredHeading ?? track.idleHeading ?? 0;
    track.moving = false;
    track.flight = false;
    track.altitudeOffset = 0;
    track.pitch = 0;
    track.bank = 0;
  }

  private stepTrack(track: UnitTrackState, dt: number): void {
    const baseCellsPerSec = Math.max(0.05, track.moveSpeed * this.tickRate);

    // 平滑更新飞行高度（地面 0 <-> 飞行悬停 FLIGHT_ALTITUDE_OFFSET）。
    const targetAltitude = track.flight ? FLIGHT_ALTITUDE_OFFSET : 0;
    track.altitudeOffset = dampScalar(track.altitudeOffset, targetAltitude, 7, dt);

    // WASD 直接操控状态机优先执行。
    if (track.direct) {
      if (track.direct.active) {
        this.stepDirectControl(track, baseCellsPerSec, dt);
        return;
      }
      if (track.direct.releaseGrace > 0) {
        track.direct.releaseGrace = Math.max(0, track.direct.releaseGrace - dt);
        track.moving = false;
        track.pitch = dampScalar(track.pitch, 0, 8, dt);
        track.bank = dampScalar(track.bank, 0, 8, dt);
        if (track.direct.releaseGrace === 0) {
          this.adoptAuthoritativePath(track, false);
        }
        return;
      }
    }

    if (track.prediction) {
      track.prediction.age += dt;
      if (track.prediction.age >= PREDICTION_TIMEOUT_SECONDS) {
        track.prediction = null;
        this.adoptAuthoritativePath(track, false);
      }
    }

    const hasActivePath = track.activePath.length > 0 && track.activeIndex < track.activePath.length;
    const flightMultiplier = track.flight ? FLIGHT_SPEED_MULTIPLIER : 1;

    if (track.prediction) {
      if (hasActivePath) {
        const lead = sphereDistanceCells(track.visualNormal, track.authNormal, this.faceSize);
        let speedFactor = 1;
        if (lead >= MAX_PREDICTION_LEAD_CELLS) {
          speedFactor = 0.05;
        } else if (lead > MAX_PREDICTION_LEAD_CELLS * 0.7) {
          speedFactor = 0.45;
        }
        const prevHeading = track.heading;
        const moved = this.advanceAlongActivePath(track, baseCellsPerSec * flightMultiplier * speedFactor * dt, dt);
        track.moving = moved || track.activeIndex < track.activePath.length;
        track.visualTile = surfaceCoordinate(track.visualNormal, this.faceSize);
        this.updateFlightAttitude(track, prevHeading, track.moving, dt);
      } else {
        track.moving = false;
        if (track.preferredHeading !== null) {
          track.heading = stepAngle(track.heading, track.preferredHeading, dt);
        }
        this.updateFlightAttitude(track, track.heading, false, dt);
      }
      return;
    }

    if (hasActivePath) {
      const speedFactor = this.computeReconcileSpeedFactor(track);
      const prevHeading = track.heading;
      const moved = this.advanceAlongActivePath(track, baseCellsPerSec * flightMultiplier * speedFactor * dt, dt);
      const remainingToAuth = sphereDistanceCells(track.visualNormal, track.authNormal, this.faceSize);
      const stillHasPath = track.activeIndex < track.activePath.length;
      track.moving = moved || stillHasPath || remainingToAuth > SNAP_EPSILON_CELLS;
      track.visualTile = surfaceCoordinate(track.visualNormal, this.faceSize);
      this.updateFlightAttitude(track, prevHeading, track.moving, dt);
      return;
    }

    // 无路径状态：向权威位置（含编队槽位/停步位置）平滑收敛。
    const distToAuth = sphereDistanceCells(track.visualNormal, track.authNormal, this.faceSize);
    if (distToAuth <= SNAP_EPSILON_CELLS) {
      track.visualNormal = { ...track.authNormal };
      track.visualTile = { x: track.authPosition.x, y: track.authPosition.y };
      track.moving = false;
      if (track.preferredHeading !== null) {
        track.heading = stepAngle(track.heading, track.preferredHeading, dt);
      }
      this.updateFlightAttitude(track, track.heading, false, dt);
      return;
    }

    if (distToAuth > HARD_SNAP_CELLS) {
      this.snapTrackToAuthority(track);
      return;
    }

    const prevHeading = track.heading;
    const moveStepCells = Math.min(distToAuth, Math.max(baseCellsPerSec, distToAuth * 8) * dt);
    const alpha = clamp(moveStepCells / distToAuth, 0, 1);
    const moveHeading = tangentHeading(track.visualNormal, track.authNormal, this.faceSize);
    track.visualNormal = slerpNormal(track.visualNormal, track.authNormal, alpha);
    track.visualTile = surfaceCoordinate(track.visualNormal, this.faceSize);
    track.moving = true;

    const wantedHeading = moveHeading ?? track.preferredHeading;
    if (wantedHeading !== null) {
      track.heading = stepAngle(track.heading, wantedHeading, dt);
    }
    this.updateFlightAttitude(track, prevHeading, true, dt);
  }

  /** WASD 球面连续推进 + 地面贴墙滑行 / 飞行越障 + 节流服务端同步目标生成。 */
  private stepDirectControl(track: UnitTrackState, baseCellsPerSec: number, dt: number): void {
    const direct = track.direct!;
    const moveDir = this.resolveDirectMoveTangent(track.visualNormal, direct);
    if (!moveDir) {
      track.moving = false;
      this.updateFlightAttitude(track, track.heading, false, dt);
      return;
    }

    const canFlyOver = track.air || track.flight;
    const speedMul = track.flight ? FLIGHT_SPEED_MULTIPLIER : 1;
    const lead = sphereDistanceCells(track.visualNormal, track.authNormal, this.faceSize);
    const leadScale = lead >= DIRECT_MAX_LEAD_CELLS ? 0.1 : lead > DIRECT_MAX_LEAD_CELLS * 0.75 ? 0.5 : 1;
    const stepCells = baseCellsPerSec * speedMul * leadScale * dt;
    const stepRad = cellsToRadians(stepCells, this.faceSize);

    const candidate = advanceOnSphere(track.visualNormal, moveDir, stepRad);
    let nextNormal: SurfaceVector | null = candidate;

    if (!canFlyOver) {
      const candidateTile = surfaceTile(candidate, this.faceSize);
      const currentTile = surfaceTile(track.visualNormal, this.faceSize);
      const enteringBlocked =
        !sameTile(candidateTile, currentTile) && this.isTileBlocked(candidateTile.x, candidateTile.y);
      if (enteringBlocked) {
        // 步行遇障时尝试沿切平面正交分量贴墙滑行，手感类似戴森球。
        nextNormal = this.trySlideOnSurface(track.visualNormal, moveDir, stepRad, currentTile);
      }
    }

    const prevHeading = track.heading;
    const wantedHeading = tangentVectorHeading(track.visualNormal, moveDir, this.faceSize);
    if (wantedHeading !== null) {
      track.heading = stepAngle(track.heading, wantedHeading, dt);
    }

    if (nextNormal) {
      track.visualNormal = nextNormal;
      track.visualTile = surfaceCoordinate(track.visualNormal, this.faceSize);
      track.moving = true;
    } else {
      track.moving = false;
    }

    this.updateFlightAttitude(track, prevHeading, track.moving, dt);

    // 节流输出服务端同步目标格（每 ~200ms 或朝向显著变化时）。
    direct.syncCooldown -= dt;
    const headingChanged =
      wantedHeading !== null &&
      direct.lastSyncHeading !== null &&
      Math.abs(angleDiff(direct.lastSyncHeading, wantedHeading)) > 0.55;
    if (direct.syncCooldown <= 0 || headingChanged) {
      const lookaheadRad = cellsToRadians(DIRECT_SYNC_LOOKAHEAD_CELLS, this.faceSize);
      const rawLookahead = surfaceTile(advanceOnSphere(track.visualNormal, moveDir, lookaheadRad), this.faceSize);
      const syncTile = this.resolveSyncTile(rawLookahead, track);
      if (syncTile && !sameTile(syncTile, direct.lastSyncTile)) {
        direct.pendingSyncTarget = syncTile;
        direct.lastSyncTile = syncTile;
      }
      direct.lastSyncHeading = wantedHeading;
      direct.syncCooldown = DIRECT_SYNC_INTERVAL_SECONDS;
    }
  }

  /** 把 moveDir 或屏幕 (moveX, moveY) 与相机基向量投影到单位所在球面切平面。 */
  private resolveDirectMoveTangent(normal: SurfaceVector, direct: DirectControlState): SurfaceVector | null {
    if (direct.moveDir) {
      return projectTangent(direct.moveDir, normal);
    }
    const fallback = localEastSouth(normal, this.faceSize);
    const right = (direct.cameraRight ? projectTangent(direct.cameraRight, normal) : null) ?? fallback.east;
    const defaultForward = { x: -fallback.south.x, y: -fallback.south.y, z: -fallback.south.z };
    const forward = (direct.cameraUp ? projectTangent(direct.cameraUp, normal) : null) ?? defaultForward;

    const combined = {
      x: right.x * direct.moveX + forward.x * direct.moveY,
      y: right.y * direct.moveX + forward.y * direct.moveY,
      z: right.z * direct.moveX + forward.z * direct.moveY,
    };
    return projectTangent(combined, normal);
  }

  /** 步行遇障时尝试沿东/南切向分量滑行，避免擦边卡死。 */
  private trySlideOnSurface(
    normal: SurfaceVector,
    moveDir: SurfaceVector,
    stepRad: number,
    currentTile: TileCoord,
  ): SurfaceVector | null {
    const { east, south } = localEastSouth(normal, this.faceSize);
    const candidates: { dir: SurfaceVector; weight: number }[] = [
      { dir: east, weight: dot3(moveDir, east) },
      { dir: south, weight: dot3(moveDir, south) },
    ];
    candidates.sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
    for (const c of candidates) {
      if (Math.abs(c.weight) < 0.2) continue;
      const signedDir = c.weight >= 0 ? c.dir : { x: -c.dir.x, y: -c.dir.y, z: -c.dir.z };
      const slid = advanceOnSphere(normal, signedDir, stepRad * Math.abs(c.weight));
      const slidTile = surfaceTile(slid, this.faceSize);
      if (sameTile(slidTile, currentTile) || !this.isTileBlocked(slidTile.x, slidTile.y)) {
        return slid;
      }
    }
    return null;
  }

  /** 生成服务端可接受的同步目标格（空中单位直传，地面单位自动回退最近可走格）。 */
  private resolveSyncTile(rawTarget: TileCoord, track: UnitTrackState): TileCoord | null {
    if (track.air) return rawTarget;
    return findNearestWalkableTile(rawTarget, this.faceSize, this.isTileBlocked, 4);
  }

  /** 飞行模式机身俯仰与转向侧倾平滑更新。 */
  private updateFlightAttitude(track: UnitTrackState, prevHeading: number, moving: boolean, dt: number): void {
    if (!track.flight) {
      track.pitch = dampScalar(track.pitch, 0, 10, dt);
      track.bank = dampScalar(track.bank, 0, 10, dt);
      return;
    }
    const targetPitch = moving ? FLIGHT_FORWARD_PITCH : 0;
    const turnRate = dt > 1e-4 ? angleDiff(prevHeading, track.heading) / dt : 0;
    const targetBank = moving ? clamp(-turnRate * 0.12, -FLIGHT_MAX_BANK, FLIGHT_MAX_BANK) : 0;
    track.pitch = dampScalar(track.pitch, targetPitch, 8, dt);
    track.bank = dampScalar(track.bank, targetBank, 8, dt);
  }

  private computeReconcileSpeedFactor(track: UnitTrackState): number {
    const visualRemaining = this.remainingPathCells(track);
    const authRemaining = Math.max(
      0,
      track.authPath.length - track.authPathIndex - clamp(track.authMoveProgress, 0, 1),
    );
    const lead = authRemaining - visualRemaining;
    if (lead < -SOFT_RECONCILE_CELLS) {
      return clamp(1 + (-lead) * 0.45, 1.5, 3.0);
    }
    if (lead < -0.15) {
      return clamp(1 + (-lead) * 0.4, 1.0, 1.85);
    }
    if (lead <= 0.15) {
      return 1.0;
    }
    if (lead <= SOFT_RECONCILE_CELLS) {
      return clamp(1 - lead * 0.32, 0.3, 1.0);
    }
    return 0.08;
  }

  private remainingPathCells(track: UnitTrackState): number {
    if (track.activeIndex >= track.activePath.length) return 0;
    const distToNext = sphereDistanceCells(track.visualNormal, track.segmentTo, this.faceSize);
    const restSegments = Math.max(0, track.activePath.length - 1 - track.activeIndex);
    return distToNext + restSegments;
  }

  /** 沿 activePath 前进指定格数，返回本帧是否产生了有效位移。 */
  private advanceAlongActivePath(track: UnitTrackState, stepCells: number, dt: number): boolean {
    let remaining = stepCells;
    let moved = false;
    let lastHeading: number | null = null;

    while (remaining > 1e-6 && track.activeIndex < track.activePath.length) {
      const targetNormal = track.segmentTo;
      const segDist = sphereDistanceCells(track.visualNormal, targetNormal, this.faceSize);

      if (segDist <= 1e-4) {
        track.visualNormal = { ...targetNormal };
        track.activeIndex++;
        if (track.activeIndex < track.activePath.length) {
          track.segmentFrom = { ...track.visualNormal };
          track.segmentTo = surfaceNormal(track.activePath[track.activeIndex], this.faceSize);
          track.segmentProgress = 0;
        }
        continue;
      }

      const dirHeading = tangentHeading(track.visualNormal, targetNormal, this.faceSize);
      if (dirHeading !== null) lastHeading = dirHeading;

      if (remaining >= segDist) {
        track.visualNormal = { ...targetNormal };
        remaining -= segDist;
        moved = true;
        track.activeIndex++;
        if (track.activeIndex < track.activePath.length) {
          track.segmentFrom = { ...track.visualNormal };
          track.segmentTo = surfaceNormal(track.activePath[track.activeIndex], this.faceSize);
          track.segmentProgress = 0;
        }
      } else {
        const alpha = clamp(remaining / segDist, 0, 1);
        track.visualNormal = slerpNormal(track.visualNormal, targetNormal, alpha);
        remaining = 0;
        moved = true;
      }
    }

    if (lastHeading !== null) {
      track.heading = stepAngle(track.heading, lastHeading, dt);
    } else if (track.preferredHeading !== null) {
      track.heading = stepAngle(track.heading, track.preferredHeading, dt);
    }
    return moved;
  }
}

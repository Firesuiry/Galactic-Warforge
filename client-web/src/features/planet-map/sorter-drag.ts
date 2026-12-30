/**
 * DSP 一笔拖拽连接分拣器求解器（Source → Target 单手势自动落位与定朝向）。
 *
 * 与服务端 `model.SorterFacing` / `gamecore.sorterFindEndpoint` 严格同口径：
 * - rotation: 0=北、90=东、180=南、270=西（正面 = 放货端，背面 = 取货端）。
 * - 服务端沿朝向轴前后各扫 `range` 格（默认 3），**第一个被占用的地面格**即为端点；
 *   因此分拣器落脚格与源/目标之间不能有其他地面建筑阻挡。
 * - 支持多格建筑（例如 3×3 熔炉/采矿机）：无论玩家从建筑占地的哪一格起拖或落笔，
 *   自动遍历源/目标占地边缘格寻找最短、最贴近拖拽线且可建造的正交连接位。
 */

import { surfaceFace, surfaceNormal, surfaceOffset, type SurfaceDirection, type SurfacePoint } from '@shared/surface';
import type { Building, CatalogView, ConstructionTaskView, ItemInventory, PlanetRuntimeView } from '@shared/types';

import {
  assessBuildTiles,
  describeBuildBlock,
  shouldBlockBuildLocally,
  type BuildTileAssessment,
} from './build-workflow';
import {
  OPPOSITE_DIRECTION,
  ROTATION_FACING,
  isSorterBuilding,
  rotationTurns,
  stepTile,
  type CardinalDirection,
} from './logistics-direction';
import { occupiesGround } from './logistics-tier';
import {
  getBuildingCatalogEntry,
  getBuildingDisplayName,
  getBuildingFootprint,
  getBuildingList,
  getItemDisplayName,
  toTilePoint,
  type PlanetRenderView,
} from './model';
import { conveyorAllowedInputs } from './sorter-filter';

export type SorterRotation = 0 | 90 | 180 | 270;

export const SORTER_MAX_RANGE = 3;
export const SORTER_MAX_SPAN = 3;

export const DIRECTION_TO_SORTER_ROTATION: Record<CardinalDirection, SorterRotation> = {
  north: 0,
  east: 90,
  south: 180,
  west: 270,
};

const CARDINALS: readonly CardinalDirection[] = ['north', 'east', 'south', 'west'];

export function isSorterType(buildingType: string | undefined): boolean {
  return Boolean(buildingType && isSorterBuilding({ type: buildingType }));
}

export function sorterRotationFromDirection(direction: CardinalDirection): SorterRotation {
  return DIRECTION_TO_SORTER_ROTATION[direction];
}

export function sorterDirectionFromRotation(rotation: number | undefined): CardinalDirection {
  return ROTATION_FACING[rotationTurns(rotation)] ?? 'north';
}

/** 分拣器档位速度与跨度精简说明（供光标 HUD 与建造提示使用）。 */
export function sorterSpeedSummary(buildingType: string): string {
  switch (buildingType) {
    case 'sorter_mk2':
      return '高速 Mk.II · 2× 速 · 跨度 1–3 格';
    case 'sorter_mk3':
      return '极速 Mk.III · 3× 速 · 跨度 1–3 格';
    case 'pile_sorter':
      return '集装分拣器 · 整堆搬运 · 跨度 1–3 格';
    default:
      return 'Mk.I · 跨度 1–3 格';
  }
}

export interface SolveSorterDragInput {
  startTile: SurfacePoint;
  endTile: SurfacePoint;
  planet: PlanetRenderView;
  catalog?: CatalogView;
  buildingType?: string;
  playerId?: string;
  inventory?: ItemInventory;
  runtime?: PlanetRuntimeView;
  mechaUnbound?: boolean;
  /** 单侧最大探测步数（默认 3，与 buildings.yaml sorter.range 一致）。 */
  maxRange?: number;
  /** 最大跨度（源与目标间空格数，默认 3，对应 DSP 1..3 格分拣器）。 */
  maxSpan?: number;
}

export interface SorterDragSolution {
  valid: boolean;
  /** 分拣器落脚格（非法时为预览回退格，供 3D 红色预览弧定位）。 */
  tile: SurfacePoint;
  /** 精确服务端朝向度数：0=北、90=东、180=南、270=西（背面取货、正面放货）。 */
  rotation: SorterRotation;
  /** 分拣器跨度（1..3；对应服务端往返周期系数 max(1, takeSteps + dropSteps - 1)）。 */
  span: number;
  /** 从落脚格沿背面扫到源建筑的步数（1..maxRange；未连接时 0）。 */
  takeSteps: number;
  /** 从落脚格沿正面扫到目标建筑的步数（1..maxRange；未连接时 0）。 */
  dropSteps: number;
  /** 正面（放货）方向。 */
  direction: CardinalDirection;
  reason?: string;
  sourceId?: string;
  targetId?: string;
  sourceLabel?: string;
  targetLabel?: string;
  /** 实际连接的源/目标占地格（供 3D 弧线锚点对齐边缘）。 */
  sourceTile: SurfacePoint;
  targetTile: SurfacePoint;
  startTile: SurfacePoint;
  endTile: SurfacePoint;
  assessment?: BuildTileAssessment;
}

function tileKey(tile: SurfacePoint): string {
  return `${tile.x}:${tile.y}`;
}

function sameTile(a: SurfacePoint, b: SurfacePoint): boolean {
  return a.x === b.x && a.y === b.y;
}

function expandBuildingCells(building: Building, faceSize: number): SurfacePoint[] {
  const footprint = getBuildingFootprint(building);
  const origin = toTilePoint(building.position);
  const cells: SurfacePoint[] = [];
  for (let dy = 0; dy < footprint.height; dy += 1) {
    for (let dx = 0; dx < footprint.width; dx += 1) {
      cells.push(surfaceOffset(origin, dx, dy, faceSize));
    }
  }
  return cells;
}

function pendingTaskToBuilding(
  task: ConstructionTaskView,
  catalog: CatalogView | undefined,
): Building | null {
  if (task.state === 'cancelled' || task.state === 'completed') return null;
  if ((task.elevation ?? 0) > 0 || (task.position.z ?? 0) > 0) return null;
  if (task.building_type === 'foundation' || task.building_type === 'logistics_distributor') {
    return null;
  }
  const entry = getBuildingCatalogEntry(catalog, task.building_type);
  const rawFootprint = entry?.footprint ?? { width: 1, height: 1 };
  const rot = Number(task.rotation ?? 0);
  const footprint = rot === 90 || rot === 270
    ? { width: rawFootprint.height, height: rawFootprint.width }
    : { width: rawFootprint.width, height: rawFootprint.height };
  const isBelt = task.building_type.startsWith('conveyor_belt');
  const isSplitter = task.building_type === 'splitter';
  const isSorter = isSorterType(task.building_type);
  const beltOutput = task.conveyor_direction && task.conveyor_direction !== 'auto'
    ? task.conveyor_direction
    : 'auto';
  const beltInput = beltOutput !== 'auto' ? OPPOSITE_DIRECTION[beltOutput] : 'auto';

  return {
    id: `pending:${task.id}`,
    type: task.building_type,
    owner_id: task.player_id,
    position: { x: Math.round(task.position.x), y: Math.round(task.position.y), z: 0 },
    rotation: task.rotation,
    hp: 1,
    max_hp: 1,
    level: 1,
    vision_range: 0,
    runtime: {
      params: {
        energy_consume: 0,
        energy_generate: 0,
        capacity: 0,
        footprint,
        ...(entry?.runtime_params?.io_ports ? { io_ports: entry.runtime_params.io_ports } : {}),
      },
      state: 'running',
    },
    ...(isBelt ? { conveyor: { input: beltInput, output: beltOutput } } : {}),
    ...(isSplitter ? { splitter: { input_directions: [], output_directions: [], input_cursor: 0, output_cursor: 0, transferred_items: 0, last_transfer_tick: 0 } } : {}),
    ...(isSorter ? { sorter: { range: SORTER_MAX_RANGE, cycle_ticks: 6 } } : {}),
  } as unknown as Building;
}

function buildGroundIndex(
  buildings: readonly Building[],
  faceSize: number,
  options?: {
    runtime?: PlanetRuntimeView;
    catalog?: CatalogView;
    playerId?: string;
  },
): Map<string, Building> {
  const index = new Map<string, Building>();
  for (const building of buildings) {
    if (!occupiesGround(building)) continue;
    for (const cell of expandBuildingCells(building, faceSize)) {
      index.set(tileKey(cell), building);
    }
  }
  const tasks = options?.runtime?.construction_tasks ?? [];
  for (const task of tasks) {
    if (options?.playerId && task.player_id !== options.playerId) continue;
    const synthetic = pendingTaskToBuilding(task, options?.catalog);
    if (!synthetic) continue;
    for (const cell of expandBuildingCells(synthetic, faceSize)) {
      const key = tileKey(cell);
      if (!index.has(key)) {
        index.set(key, synthetic);
      }
    }
  }
  return index;
}

export interface SorterEndpointHoverInfo {
  /** 该格上存在地面建筑/传送带（含己方排队/建造中的施工任务）。 */
  hasOccupant: boolean;
  /** 是否可作为分拣器连接起点（己方有效建筑或传送带）。 */
  canStart: boolean;
  buildingId?: string;
  buildingType?: string;
  label?: string;
  /** 存在建筑但不可作为起点时的具体原因（如敌方建筑、分流器、分拣器、无输出口）。 */
  reason?: string;
}

/**
 * 检测指定格是否可作为分拣器连接起点（供悬停胶囊与两步点击选起点共用，避免误报「该格已有传送带」）。
 */
export function inspectSorterStartTile(input: {
  tile: SurfacePoint;
  planet: PlanetRenderView;
  catalog?: CatalogView;
  playerId?: string;
  runtime?: PlanetRuntimeView;
}): SorterEndpointHoverInfo {
  const faceSize = input.planet.surface?.face_size ?? input.planet.map_width / 3;
  const buildings = getBuildingList(input.planet);
  const ground = buildGroundIndex(buildings, faceSize, {
    runtime: input.runtime,
    catalog: input.catalog,
    playerId: input.playerId,
  });
  const rounded: SurfacePoint = { x: Math.round(input.tile.x), y: Math.round(input.tile.y) };
  const occupant = ground.get(tileKey(rounded));
  if (!occupant) {
    return { hasOccupant: false, canStart: false };
  }
  const label = getBuildingDisplayName(input.catalog, occupant.type);
  const error = validateEndpointRole(occupant, 'source', input.catalog, input.playerId);
  return {
    hasOccupant: true,
    canStart: error === null,
    buildingId: occupant.id,
    buildingType: occupant.type,
    label,
    ...(error ? { reason: error } : {}),
  };
}

function guessDragDirection(from: SurfacePoint, to: SurfacePoint, faceSize: number): CardinalDirection {
  if (sameTile(from, to)) return 'east';
  if (surfaceFace(from, faceSize) === surfaceFace(to, faceSize)) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 'east' : 'west';
    return dy >= 0 ? 'south' : 'north';
  }
  const goal = surfaceNormal(to, faceSize);
  let bestDir: CardinalDirection = 'east';
  let bestDist = Infinity;
  for (const dir of CARDINALS) {
    const next = stepTile(from, dir, faceSize).tile;
    const n = surfaceNormal(next, faceSize);
    const dist = (n.x - goal.x) ** 2 + (n.y - goal.y) ** 2 + (n.z - goal.z) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      bestDir = dir;
    }
  }
  return bestDir;
}

function midpointFallbackTile(from: SurfacePoint, to: SurfacePoint, dir: CardinalDirection, faceSize: number): SurfacePoint {
  if (sameTile(from, to)) return from;
  const next = stepTile(from, dir, faceSize).tile;
  return sameTile(next, to) ? from : next;
}

function validateEndpointRole(
  building: Building,
  role: 'source' | 'target',
  catalog: CatalogView | undefined,
  playerId: string | undefined,
): string | null {
  if (playerId && building.owner_id !== playerId) {
    return role === 'source'
      ? '来源建筑不属于你（分拣器只服务己方建筑）'
      : '目标建筑不属于你（分拣器只服务己方建筑）';
  }
  if (building.splitter || building.type === 'splitter') {
    return role === 'source'
      ? '分拣器不能直接从分流器取货'
      : '分拣器不能直接向分流器放货';
  }
  if (building.sorter || isSorterBuilding(building)) {
    return '分拣器不能直接连接另一个分拣器';
  }
  if (building.conveyor) {
    return null;
  }
  const ports = building.runtime?.params?.io_ports
    ?? getBuildingCatalogEntry(catalog, building.type)?.runtime_params?.io_ports
    ?? [];
  if (ports.length === 0) {
    return null;
  }
  const wanted: 'output' | 'input' = role === 'source' ? 'output' : 'input';
  const hasPort = ports.some((port) => port.direction === wanted || port.direction === 'both');
  if (!hasPort) {
    return role === 'source' ? '来源建筑没有输出口' : '目标建筑没有输入口';
  }
  return null;
}

function tileDistanceScore(a: SurfacePoint, b: SurfacePoint, faceSize: number): number {
  if (surfaceFace(a, faceSize) === surfaceFace(b, faceSize)) {
    return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
  }
  const na = surfaceNormal(a, faceSize);
  const nb = surfaceNormal(b, faceSize);
  return Math.hypot(na.x - nb.x, na.y - nb.y, na.z - nb.z) * faceSize;
}

interface CandidatePlacement {
  tile: SurfacePoint;
  direction: CardinalDirection;
  rotation: SorterRotation;
  span: number;
  takeSteps: number;
  dropSteps: number;
  sourceTile: SurfacePoint;
  targetTile: SurfacePoint;
  valid: boolean;
  reason?: string;
  assessment?: BuildTileAssessment;
  dragAlignmentCost: number;
  balanceCost: number;
}

/**
 * 根据拖拽起点（源建筑/传送带）与终点（目标建筑/传送带）求解精确分拣器落位与服务端朝向。
 */
export function solveSorterDrag(input: SolveSorterDragInput): SorterDragSolution {
  const faceSize = input.planet.surface?.face_size ?? input.planet.map_width / 3;
  const buildingType = input.buildingType ?? 'sorter_mk1';
  const maxRange = Math.max(1, input.maxRange ?? SORTER_MAX_RANGE);
  const maxSpan = Math.max(1, Math.min(input.maxSpan ?? SORTER_MAX_SPAN, maxRange * 2 - 1));
  const buildings = getBuildingList(input.planet);
  const builtGround = buildGroundIndex(buildings, faceSize);
  const endpointGround = buildGroundIndex(buildings, faceSize, {
    runtime: input.runtime,
    catalog: input.catalog,
    playerId: input.playerId,
  });

  const startTile: SurfacePoint = { x: Math.round(input.startTile.x), y: Math.round(input.startTile.y) };
  const endTile: SurfacePoint = { x: Math.round(input.endTile.x), y: Math.round(input.endTile.y) };

  const source = endpointGround.get(tileKey(startTile));
  const target = endpointGround.get(tileKey(endTile));
  const sourceLabel = source ? getBuildingDisplayName(input.catalog, source.type) : undefined;
  const targetLabel = target ? getBuildingDisplayName(input.catalog, target.type) : undefined;

  const fallbackDir = guessDragDirection(startTile, endTile, faceSize);
  const fallbackTile = midpointFallbackTile(startTile, endTile, fallbackDir, faceSize);
  const invalid = (reason: string, extra?: Partial<SorterDragSolution>): SorterDragSolution => ({
    valid: false,
    tile: fallbackTile,
    rotation: sorterRotationFromDirection(fallbackDir),
    span: 0,
    takeSteps: 0,
    dropSteps: 0,
    direction: fallbackDir,
    reason,
    ...(source ? { sourceId: source.id, sourceLabel } : {}),
    ...(target ? { targetId: target.id, targetLabel } : {}),
    sourceTile: startTile,
    targetTile: endTile,
    startTile,
    endTile,
    ...extra,
  });

  if (!source) {
    return invalid('起点需要选中己方建筑或传送带');
  }
  const sourceError = validateEndpointRole(source, 'source', input.catalog, input.playerId);
  if (sourceError) {
    return invalid(sourceError);
  }
  if (!target) {
    return invalid('终点需要指向己方建筑或传送带');
  }
  if (source.id === target.id) {
    return invalid('起点与终点不能是同一建筑');
  }
  const targetError = validateEndpointRole(target, 'target', input.catalog, input.playerId);
  if (targetError) {
    return invalid(targetError);
  }

  const sourceCells = expandBuildingCells(source, faceSize);
  const sourceCellKeys = new Set(sourceCells.map(tileKey));
  const targetCells = expandBuildingCells(target, faceSize);
  const targetCellKeys = new Set(targetCells.map(tileKey));

  const candidates: CandidatePlacement[] = [];
  let sawTouching = false;
  let sawTooFar = false;
  let sawObstructed = false;
  let sawBeltRejectedDirection = false;

  // 允许探测超过 maxSpan 的一段额外距离，以便区分「超出 3 格跨度」与「根本未正交对齐」。
  const probeLimit = Math.max(maxSpan + 4, 8);

  for (const srcCell of sourceCells) {
    for (const dir of CARDINALS) {
      const firstStep = stepTile(srcCell, dir, faceSize);
      // 跳过建筑内部格：只从朝向该方向的外边缘出发
      if (sourceCellKeys.has(tileKey(firstStep.tile))) continue;

      const emptyChain: Array<{ tile: SurfacePoint; direction: CardinalDirection }> = [];
      let cursorTile = srcCell;
      let cursorDir = dir;

      for (let step = 1; step <= probeLimit + 1; step += 1) {
        const stepped = stepTile(cursorTile, cursorDir, faceSize);
        cursorTile = stepped.tile;
        cursorDir = stepped.direction;
        const key = tileKey(cursorTile);
        const hitTarget = targetCellKeys.has(key);
        const hit = hitTarget ? target : builtGround.get(key);

        if (!hit) {
          emptyChain.push({ tile: cursorTile, direction: cursorDir });
          continue;
        }

        if (hitTarget || hit.id === target.id) {
          const gap = emptyChain.length;
          if (gap === 0) {
            sawTouching = true;
            break;
          }
          if (gap > maxSpan) {
            sawTooFar = true;
            break;
          }

          // 若目标是传送带，检查它是否接受从 OPPOSITE_DIRECTION[cursorDir] 侧插入
          if (target.conveyor) {
            const allowed = conveyorAllowedInputs(target.conveyor, target.splitter);
            const insertSide = OPPOSITE_DIRECTION[cursorDir];
            if (!allowed.has(insertSide)) {
              sawBeltRejectedDirection = true;
              break;
            }
          }

          const dragAlignmentCost =
            tileDistanceScore(srcCell, startTile, faceSize)
            + tileDistanceScore(cursorTile, endTile, faceSize);

          for (let idx = 0; idx < gap; idx += 1) {
            const takeSteps = idx + 1;
            const dropSteps = gap - idx;
            if (takeSteps > maxRange || dropSteps > maxRange) continue;

            const slot = emptyChain[idx];
            const rotation = sorterRotationFromDirection(slot.direction);
            const assessment = assessBuildTiles(
              input.catalog,
              buildingType,
              input.planet,
              { x: slot.tile.x, y: slot.tile.y, z: 0 },
              input.playerId,
              rotation,
              input.inventory,
              input.runtime,
              0,
              input.mechaUnbound,
            );
            const blocked = shouldBlockBuildLocally(assessment);
            const reason = blocked && assessment
              ? describeBuildBlock(
                assessment,
                (itemId) => getItemDisplayName(input.catalog, itemId),
                (type) => getBuildingDisplayName(input.catalog, type),
              )
              : undefined;

            candidates.push({
              tile: slot.tile,
              direction: slot.direction,
              rotation,
              span: gap,
              takeSteps,
              dropSteps,
              sourceTile: srcCell,
              targetTile: cursorTile,
              valid: !blocked,
              reason,
              assessment,
              dragAlignmentCost,
              balanceCost: Math.abs(takeSteps - dropSteps),
            });
          }
          break;
        }

        // 命中了第三方建筑/传送带：再向后看是否本来正对着目标，以给出精准的「中间阻挡」文案
        let behindTile = cursorTile;
        let behindDir = cursorDir;
        for (let look = step + 1; look <= maxSpan + 1; look += 1) {
          const nextBehind = stepTile(behindTile, behindDir, faceSize);
          behindTile = nextBehind.tile;
          behindDir = nextBehind.direction;
          if (targetCellKeys.has(tileKey(behindTile))) {
            sawObstructed = true;
            break;
          }
        }
        break;
      }
    }
  }

  if (candidates.length === 0) {
    if (sawBeltRejectedDirection) {
      return invalid('目标传送带输出侧不接收该方向插入');
    }
    if (sawObstructed) {
      return invalid('路径中间被其他建筑阻挡');
    }
    if (sawTooFar) {
      return invalid(`超出分拣器最大跨度（最多 ${maxSpan} 格）`);
    }
    if (sawTouching) {
      return invalid('起点与终点紧贴，中间没有空间放置分拣器');
    }
    return invalid('起点与终点未对齐（需水平或垂直正交）');
  }

  candidates.sort((left, right) => {
    if (left.valid !== right.valid) return left.valid ? -1 : 1;
    if (left.span !== right.span) return left.span - right.span;
    if (left.dragAlignmentCost !== right.dragAlignmentCost) {
      return left.dragAlignmentCost - right.dragAlignmentCost;
    }
    if (left.balanceCost !== right.balanceCost) return left.balanceCost - right.balanceCost;
    return left.takeSteps - right.takeSteps;
  });

  const best = candidates[0];
  return {
    valid: best.valid,
    tile: best.tile,
    rotation: best.rotation,
    span: best.span,
    takeSteps: best.takeSteps,
    dropSteps: best.dropSteps,
    direction: best.direction,
    ...(best.valid ? {} : { reason: best.reason || '该落位无法建造分拣器' }),
    sourceId: source.id,
    targetId: target.id,
    sourceLabel,
    targetLabel,
    sourceTile: best.sourceTile,
    targetTile: best.targetTile,
    startTile,
    endTile,
    assessment: best.assessment,
  };
}

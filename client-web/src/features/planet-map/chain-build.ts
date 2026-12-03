/**
 * DSP Shift+拖拽 直线连建求解器（Chain-Build Solver）。
 *
 * 能力：
 * 1. 从锚点格向光标格正交对齐为水平或垂直直线（支持跨立方体面接缝）。
 * 2. 智能自动间距：
 *    - 生产/发电/炮塔等建筑按旋转后的占地宽高紧密排布（例如 2×2 风机步距 2，3×3 太阳能板步距 3）；
 *    - 电网节点（`tesla_tower` 12 / `wireless_power_tower` 18 / `satellite_substation` 30）
 *      在 `auto` 或 `power_link` 模式下按无线连接最大间距自动排布，拉一条电线杆不断电！
 *    - 支持手动 `spacingMode: 'footprint'` 或 `customSpacing` / `extraGap` 覆写。
 * 3. 逐座运行 `assessBuildTiles` + 累计背包材料预算追踪（`affordableCount` / `validCount`）。
 */

import { CUBE_FACES, surfaceFace, surfaceNormal, surfaceOffset, surfaceStep, type SurfaceDirection, type SurfacePoint } from '@shared/surface';
import type { CatalogView, ItemAmount, ItemInventory, PlanetRuntimeView } from '@shared/types';

import {
  assessBuildTiles,
  compareBuildItems,
  describeBuildBlock,
  shouldBlockBuildLocally,
  type BuildItemShortage,
  type BuildTileAssessment,
} from './build-workflow';
import {
  getBuildingCatalogEntry,
  getBuildingDisplayName,
  getItemDisplayName,
  type PlanetRenderView,
} from './model';

export type ChainRotation = 0 | 90 | 180 | 270;
export type ChainSpacingMode = 'auto' | 'footprint' | 'power_link';
export type ChainSpacingKind = 'footprint' | 'power_link' | 'custom';

/** 与服务端 `server/internal/model/power_grid.go` 及 `buildings.yaml` 对齐的电网节点最大无线连接间距。 */
export const POWER_POLE_DEFAULT_SPACING: Readonly<Record<string, number>> = {
  tesla_tower: 12,
  wireless_power_tower: 18,
  satellite_substation: 30,
};

export const DEFAULT_CHAIN_MAX_COUNT = 40;
export const DEFAULT_CHAIN_MAX_DISTANCE = 96;

export interface ChainBuildPlacement {
  index: number;
  tile: SurfacePoint;
  rotation: ChainRotation;
  valid: boolean;
  spatiallyValid: boolean;
  affordable: boolean;
  reason?: string;
  assessment?: BuildTileAssessment;
}

export interface PlanChainBuildInput {
  anchorTile: SurfacePoint;
  cursorTile: SurfacePoint;
  buildingType: string;
  planet: PlanetRenderView;
  catalog?: CatalogView;
  playerId?: string;
  rotation?: ChainRotation;
  inventory?: ItemInventory;
  runtime?: PlanetRuntimeView;
  mechaUnbound?: boolean;
  /** auto（默认）：电杆走电网最大连距，其余走占地宽/高；footprint：强制紧凑；power_link：强制电杆连距。 */
  spacingMode?: ChainSpacingMode;
  /** 显式自定义间距（格数，至少不小于建筑占地步距）。 */
  customSpacing?: number;
  /** 在自动占地步距基础上额外留空几格（默认 0；如留 1 格通道放传送带）。 */
  extraGap?: number;
  /** 单次连建最大座数上限（默认 40）。 */
  maxCount?: number;
  /** 跨面直线追踪的最大步距上限（默认 96）。 */
  maxDistance?: number;
  itemName?: (itemId: string) => string;
  buildingName?: (buildingType: string) => string;
}

export interface ChainBuildPlan {
  buildingType: string;
  anchorTile: SurfacePoint;
  endTile: SurfacePoint;
  direction: SurfaceDirection;
  spacing: number;
  spacingKind: ChainSpacingKind;
  placements: ChainBuildPlacement[];
  totalCount: number;
  validCount: number;
  invalidCount: number;
  affordableCount: number;
  totalCost: ItemAmount[];
  validCost: ItemAmount[];
  missingItems: BuildItemShortage[];
  costSummary: string;
}

function normalizeRotation(rotation: number | undefined): ChainRotation {
  const turns = ((Math.round((rotation ?? 0) / 90) % 4) + 4) % 4;
  return (turns * 90) as ChainRotation;
}

/** 建筑是否为电网节点（电线杆 / 无线输电塔 / 卫星配电站或目录声明 power_range > 0）。 */
export function isPowerPoleBuilding(buildingType: string, catalog?: CatalogView): boolean {
  if (buildingType in POWER_POLE_DEFAULT_SPACING) return true;
  const entry = getBuildingCatalogEntry(catalog, buildingType);
  return (entry?.power_range ?? 0) > 0;
}

/** 根据建筑占地、旋转、电网无线距离与间距模式解析步进间距。 */
export function resolveChainSpacing(options: {
  buildingType: string;
  catalog?: CatalogView;
  rotation?: number;
  direction: SurfaceDirection;
  spacingMode?: ChainSpacingMode;
  customSpacing?: number;
  extraGap?: number;
}): { spacing: number; kind: ChainSpacingKind; footprint: { width: number; height: number } } {
  const entry = getBuildingCatalogEntry(options.catalog, options.buildingType);
  const rotation = normalizeRotation(options.rotation);
  let width = Math.max(1, entry?.footprint?.width ?? 1);
  let height = Math.max(1, entry?.footprint?.height ?? 1);
  if (rotation === 90 || rotation === 270) {
    [width, height] = [height, width];
  }
  const footprintStep = options.direction === 'east' || options.direction === 'west' ? width : height;
  const extraGap = Math.max(0, Math.round(options.extraGap ?? 0));

  if (options.customSpacing !== undefined && Number.isFinite(options.customSpacing)) {
    return {
      spacing: Math.max(footprintStep, Math.round(options.customSpacing)),
      kind: 'custom',
      footprint: { width, height },
    };
  }

  const mode = options.spacingMode ?? 'auto';
  const powerRange = entry?.power_range ?? POWER_POLE_DEFAULT_SPACING[options.buildingType] ?? 0;
  if ((mode === 'power_link' || (mode === 'auto' && isPowerPoleBuilding(options.buildingType, options.catalog))) && powerRange > 0) {
    return {
      spacing: Math.max(footprintStep, powerRange),
      kind: 'power_link',
      footprint: { width, height },
    };
  }

  return {
    spacing: footprintStep + extraGap,
    kind: 'footprint',
    footprint: { width, height },
  };
}

/** 将锚点到光标的偏移捕捉为最近正交方向与直线步数（兼容同面与跨面）。 */
export function snapChainAxis(
  anchorTile: SurfacePoint,
  cursorTile: SurfacePoint,
  faceSize: number,
  maxDistance = DEFAULT_CHAIN_MAX_DISTANCE,
): { direction: SurfaceDirection; distance: number } {
  if (anchorTile.x === cursorTile.x && anchorTile.y === cursorTile.y) {
    return { direction: 'east', distance: 0 };
  }
  const anchorFace = surfaceFace(anchorTile, faceSize);
  const cursorFace = surfaceFace(cursorTile, faceSize);

  if (anchorFace === cursorFace) {
    const dx = cursorTile.x - anchorTile.x;
    const dy = cursorTile.y - anchorTile.y;
    if (Math.abs(dx) >= Math.abs(dy)) {
      return {
        direction: dx >= 0 ? 'east' : 'west',
        distance: Math.min(Math.abs(dx), maxDistance),
      };
    }
    return {
      direction: dy >= 0 ? 'south' : 'north',
      distance: Math.min(Math.abs(dy), maxDistance),
    };
  }

  // 跨面：将目标法线差分投影到锚点所在面的局部切向 (u=东, v=南)
  const nFrom = surfaceNormal(anchorTile, faceSize);
  const nTo = surfaceNormal(cursorTile, faceSize);
  const delta = [nTo.x - nFrom.x, nTo.y - nFrom.y, nTo.z - nFrom.z] as const;
  const face = CUBE_FACES[anchorFace];
  const projU = delta[0] * face.u[0] + delta[1] * face.u[1] + delta[2] * face.u[2];
  const projV = delta[0] * face.v[0] + delta[1] * face.v[1] + delta[2] * face.v[2];
  const direction: SurfaceDirection = Math.abs(projU) >= Math.abs(projV)
    ? (projU >= 0 ? 'east' : 'west')
    : (projV >= 0 ? 'south' : 'north');

  // 沿选定方向步进直到离 cursorTile 的球面距离不再缩小
  let curTile = anchorTile;
  let curDir = direction;
  let bestDistSq = (nFrom.x - nTo.x) ** 2 + (nFrom.y - nTo.y) ** 2 + (nFrom.z - nTo.z) ** 2;
  let bestSteps = 0;

  for (let step = 1; step <= maxDistance; step += 1) {
    const next = surfaceStep(curTile, curDir, faceSize);
    curTile = next.tile;
    curDir = next.direction;
    const n = surfaceNormal(curTile, faceSize);
    const distSq = (n.x - nTo.x) ** 2 + (n.y - nTo.y) ** 2 + (n.z - nTo.z) ** 2;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestSteps = step;
    } else if (step > bestSteps + 2) {
      break;
    }
  }
  return { direction, distance: bestSteps };
}

function scaleCost(unitItems: readonly ItemAmount[], count: number): ItemAmount[] {
  if (count <= 0 || unitItems.length === 0) return [];
  return unitItems.map((item) => ({ item_id: item.item_id, quantity: item.quantity * count }));
}

function formatCostSummary(items: readonly ItemAmount[], itemName: (itemId: string) => string): string {
  if (items.length === 0) return '';
  return items.map((item) => `${itemName(item.item_id)} ×${item.quantity}`).join(' · ');
}

/**
 * 规划 Shift+拖拽 直线连建队列：自动正交对齐、智能间距、逐座校验、实时库存预算。
 */
export function planChainBuild(input: PlanChainBuildInput): ChainBuildPlan {
  const faceSize = input.planet.surface?.face_size ?? input.planet.map_width / 3;
  const rotation = normalizeRotation(input.rotation);
  const anchorTile: SurfacePoint = { x: Math.round(input.anchorTile.x), y: Math.round(input.anchorTile.y) };
  const cursorTile: SurfacePoint = { x: Math.round(input.cursorTile.x), y: Math.round(input.cursorTile.y) };
  const maxCount = Math.max(1, input.maxCount ?? DEFAULT_CHAIN_MAX_COUNT);
  const maxDistance = Math.max(1, input.maxDistance ?? DEFAULT_CHAIN_MAX_DISTANCE);

  const { direction, distance } = snapChainAxis(anchorTile, cursorTile, faceSize, maxDistance);
  const { spacing, kind: spacingKind, footprint } = resolveChainSpacing({
    buildingType: input.buildingType,
    catalog: input.catalog,
    rotation,
    direction,
    spacingMode: input.spacingMode,
    customSpacing: input.customSpacing,
    extraGap: input.extraGap,
  });

  // 沿直线按 spacing 采样落点格
  const sampledTiles: SurfacePoint[] = [anchorTile];
  let curTile = anchorTile;
  let curDir = direction;
  for (let step = 1; step <= distance && sampledTiles.length < maxCount; step += 1) {
    const next = surfaceStep(curTile, curDir, faceSize);
    curTile = next.tile;
    curDir = next.direction;
    if (step % spacing === 0) {
      sampledTiles.push(curTile);
    }
  }

  const entry = getBuildingCatalogEntry(input.catalog, input.buildingType);
  const unitCost = entry?.build_cost?.items ?? [];
  const itemName = input.itemName ?? ((itemId: string) => getItemDisplayName(input.catalog, itemId));
  const buildingName = input.buildingName ?? ((type: string) => getBuildingDisplayName(input.catalog, type));

  const remainingInventory: ItemInventory | undefined = input.inventory
    ? { ...input.inventory }
    : undefined;
  const reservedFootprintCells = new Set<string>();

  const placements: ChainBuildPlacement[] = [];
  let validCount = 0;
  let affordableCount = 0;

  for (let index = 0; index < sampledTiles.length; index += 1) {
    const tile = sampledTiles[index];
    const cells: SurfacePoint[] = [];
    let selfOverlap = false;
    for (let dy = 0; dy < footprint.height; dy += 1) {
      for (let dx = 0; dx < footprint.width; dx += 1) {
        const cell = surfaceOffset(tile, dx, dy, faceSize);
        cells.push(cell);
        if (reservedFootprintCells.has(`${cell.x}:${cell.y}`)) {
          selfOverlap = true;
        }
      }
    }

    const assessment = assessBuildTiles(
      input.catalog,
      input.buildingType,
      input.planet,
      { x: tile.x, y: tile.y, z: 0 },
      input.playerId,
      rotation,
      undefined,
      input.runtime,
      0,
      input.mechaUnbound,
    );

    const spatiallyValid = !selfOverlap && !shouldBlockBuildLocally(assessment);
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
    if (valid) {
      validCount += 1;
      for (const cell of cells) {
        reservedFootprintCells.add(`${cell.x}:${cell.y}`);
      }
    }

    let reason: string | undefined;
    if (selfOverlap) {
      reason = '与队列中前一座建筑占地重叠';
    } else if (!spatiallyValid && assessment) {
      reason = describeBuildBlock(assessment, itemName, buildingName) || '无法建造';
    } else if (!affordable && stepShortages.length > 0) {
      reason = `缺少 ${stepShortages.map((item) => `${itemName(item.item_id)} ${item.quantity - item.owned}`).join('、')}`;
    } else if (input.mechaUnbound && assessment) {
      reason = describeBuildBlock(assessment, itemName, buildingName);
    }

    placements.push({
      index,
      tile,
      rotation,
      valid,
      spatiallyValid,
      affordable,
      ...(reason ? { reason } : {}),
      assessment,
    });
  }

  const totalCount = placements.length;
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
    buildingType: input.buildingType,
    anchorTile,
    endTile: sampledTiles[sampledTiles.length - 1] ?? anchorTile,
    direction,
    spacing,
    spacingKind,
    placements,
    totalCount,
    validCount,
    invalidCount: totalCount - validCount,
    affordableCount,
    totalCost,
    validCost,
    missingItems,
    costSummary: formatCostSummary(totalCost, itemName),
  };
}

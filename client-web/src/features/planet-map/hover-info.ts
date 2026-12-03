/**
 * 地图悬停提示（2D/3D 共用）：格子上的单位/建筑/敌军/资源 → 简洁中文文案 + DSP 建筑遥测摘要。
 * 优先级：单位 > 建筑 > 敌军兵力 > 资源（交战时最常需要看单位血量）。
 */

import type { Building, CatalogView, PlanetNetworksView, PlanetRuntimeView } from '@shared/types';

import { translateUnitType } from '@/i18n/translate';
import {
  getBuildingDisplayName,
  getBuildingList,
  getItemDisplayName,
  getRecipeDisplayName,
  getResourceList,
  getUnitList,
  tileContainsBuilding,
  toTilePoint,
  type PlanetRenderView,
  type TilePoint,
} from '@/features/planet-map/model';
import { beltElevation } from '@/features/planet-map/logistics-tier';
import { FACTION_LABEL, unitFaction, type UnitFaction } from '@/features/planet-map/rts-commands';
import { describeHaul } from '@/features/planet-map/transport-haul';

export interface HoverInfo {
  title: string;
  /** 归属（资源无归属）。 */
  faction?: UnitFaction;
  ownerLabel?: string;
  detail?: string;
  /** 正在运行的配方中文名（生产建筑）。 */
  recipeName?: string;
  /** 供电/运行状态摘要（如「发电 +10/tick」「供电正常」「无电力」「未接入电网」）。 */
  powerStatus?: string;
  /** 仓库/缓存/传送带货物精简摘要（如「铁块 12 · 齿轮 4」）。 */
  storageSummary?: string;
  /** 采集建筑锁定的开采矿种中文名（如「铁矿」）。 */
  miningOre?: string;
  /** 上下文操作微提示（己方建筑提供 `['Q 吸取', 'X 拆除']`）。 */
  actionHints?: readonly string[];
}

export interface HoverContext {
  planet: PlanetRenderView;
  runtime?: PlanetRuntimeView;
  networks?: PlanetNetworksView;
  catalog?: CatalogView;
  playerId: string;
  darkFogHostile: boolean;
}

const at = (position: { x: number; y: number }, tile: TilePoint) => {
  const point = toTilePoint({ x: position.x, y: position.y, z: 0 });
  return point.x === tile.x && point.y === tile.y;
};

const hp = (current: number, max: number) => `血量 ${Math.max(0, Math.round(current))}/${Math.round(max)}`;

function describeBuildingPowerStatus(
  building: Building,
  networks?: PlanetNetworksView,
): string | undefined {
  const coverage = networks?.power_coverage?.find((item) => item.building_id === building.id);
  const state = building.runtime?.state;
  const reason = (building.runtime as { state_reason?: string } | undefined)?.state_reason;
  const energyGenerate = building.runtime?.params?.energy_generate ?? 0;
  const energyConsume = building.runtime?.params?.energy_consume ?? 0;

  if (state === 'no_power') {
    if (reason === 'power_out_of_range' || reason === 'power_no_provider' || coverage?.connected === false) {
      return '未接入电网';
    }
    return '电力不足';
  }
  if (coverage && coverage.connected === false && (energyConsume > 0 || energyGenerate > 0)) {
    return '未接入电网';
  }
  if (state === 'paused') return '已暂停';
  if (state === 'error') return '运行异常';
  if (state === 'running') {
    if (energyGenerate > 0) return `发电 +${Math.round(energyGenerate)}`;
    if (energyConsume > 0) return '供电正常';
  }
  if (state === 'idle' && energyConsume > 0) {
    return '待机';
  }
  return undefined;
}

function describeBuildingStorageSummary(
  building: Building,
  catalog?: CatalogView,
): string | undefined {
  const totals = new Map<string, number>();
  const addMap = (map: Record<string, number> | undefined) => {
    if (!map) return;
    for (const [itemId, qty] of Object.entries(map)) {
      if (qty > 0) totals.set(itemId, (totals.get(itemId) ?? 0) + qty);
    }
  };

  if (building.conveyor?.buffer?.length) {
    for (const stack of building.conveyor.buffer) {
      if (stack.item_id && stack.quantity > 0) {
        totals.set(stack.item_id, (totals.get(stack.item_id) ?? 0) + stack.quantity);
      }
    }
  }
  if (building.storage) {
    addMap(building.storage.inventory);
    addMap(building.storage.output_buffer);
    addMap(building.storage.input_buffer);
  }

  if (totals.size === 0) {
    const cap = building.storage?.capacity ?? 0;
    if (cap > 0 && (building.type.startsWith('depot_') || building.type.includes('storage'))) {
      return `空仓 0/${Math.round(cap)}`;
    }
    return undefined;
  }

  const sorted = [...totals.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  const preview = sorted
    .slice(0, 2)
    .map(([itemId, qty]) => `${getItemDisplayName(catalog, itemId)} ×${Math.round(qty)}`)
    .join(' · ');
  return sorted.length > 2 ? `${preview} 等${sorted.length}种` : preview;
}

export function describeHover(context: HoverContext, tile: TilePoint): HoverInfo | null {
  const { planet, runtime, networks, catalog, playerId, darkFogHostile } = context;
  const unit = getUnitList(planet).find((candidate) => at(candidate.position, tile));
  if (unit) {
    const faction = unitFaction(unit, playerId, darkFogHostile);
    // 运输机器人（§2.1）：悬停直接给模式/任务 + 已送达 + 载货，不用点开详情才知道在干什么。
    const haul = describeHaul(
      unit,
      (itemId) => getItemDisplayName(catalog, itemId),
      (buildingId) => {
        const building = getBuildingList(planet).find((candidate) => candidate.id === buildingId);
        return building ? getBuildingDisplayName(catalog, building.type) : undefined;
      },
    );
    return {
      title: translateUnitType(unit.type),
      faction,
      ownerLabel: FACTION_LABEL[faction],
      detail: haul ? `${hp(unit.hp, unit.max_hp)} · ${haul}` : hp(unit.hp, unit.max_hp),
    };
  }
  // §3.5：悬停优先认高架带（场景侧按高度拾取）；这里按层高从高到低找，再兜底地面。
  const buildingsAtTile = getBuildingList(planet).filter((candidate) => tileContainsBuilding(candidate, tile.x, tile.y, planet.map_width / 3));
  const building = buildingsAtTile
    .filter((candidate) => beltElevation(candidate) > 0)
    .sort((left, right) => beltElevation(right) - beltElevation(left))[0]
    ?? buildingsAtTile.find((candidate) => beltElevation(candidate) === 0);
  if (building) {
    const faction = unitFaction({ owner_id: building.owner_id, type: building.type as never }, playerId, darkFogHostile);
    const elevation = beltElevation(building);
    const recipeName = building.production?.recipe_id
      ? getRecipeDisplayName(catalog, building.production.recipe_id)
      : undefined;
    const powerStatus = describeBuildingPowerStatus(building, networks);
    const storageSummary = describeBuildingStorageSummary(building, catalog);
    const miningOre = building.mining_item
      ? getItemDisplayName(catalog, building.mining_item)
      : undefined;
    const actionHints = faction === 'own' ? ['Q 吸取', 'X 拆除'] : undefined;

    return {
      title: getBuildingDisplayName(catalog, building.type),
      faction,
      ownerLabel: FACTION_LABEL[faction],
      detail: elevation > 0 ? `${hp(building.hp, building.max_hp)} · 高度 ${elevation} 层` : hp(building.hp, building.max_hp),
      ...(recipeName ? { recipeName } : {}),
      ...(powerStatus ? { powerStatus } : {}),
      ...(storageSummary ? { storageSummary } : {}),
      ...(miningOre ? { miningOre } : {}),
      ...(actionHints ? { actionHints } : {}),
    };
  }
  const force = (runtime?.enemy_forces ?? []).find((candidate) => at(candidate.position, tile));
  if (force) {
    const faction: UnitFaction = darkFogHostile ? 'fog_hostile' : 'fog_neutral';
    return { title: '黑雾兵力', faction, ownerLabel: FACTION_LABEL[faction], detail: `强度 ${Math.round(force.strength)}` };
  }
  const resource = getResourceList(planet).find((candidate) => at(candidate.position, tile));
  if (resource) {
    const remaining = resource.remaining === undefined
      ? undefined
      : resource.max_amount
        ? `剩余 ${Math.round(resource.remaining)}/${Math.round(resource.max_amount)}`
        : `剩余 ${Math.round(resource.remaining)}`;
    return { title: getItemDisplayName(catalog, resource.kind), detail: remaining };
  }
  return null;
}

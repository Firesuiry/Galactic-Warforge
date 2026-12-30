/**
 * 场景 ↔ VFX 层的桥接：把场景数据整理成 VFX 层需要的输入（纯函数，可单测）。
 *
 * - `buildSelectionItems`：选中建筑 → **一个**以占地中心为圆心的四角括号 + 地面光晕，
 *   选中单位 → 细环 + 方向三角，悬停 → 同款更淡；
 * - `buildHoloTasks`：施工任务 → 全息模型输入（建筑类型、占地、进度）；
 * - `buildSupplyAuras`：补给站/补给车 → 补给光环条目（判定口径与旧 `updateStaticMarks` 一致）；
 * - `buildPowerGridLinks`：权威 `networks.power_links` → 垂链高压缆线输入（附带建筑类型、占地与通电状态）；
 * - `buildLogisticsHubs`：可见物流枢纽 → 巡航无人机航廊节点。
 */

import type { PlanetThreeData } from '../../planet-three-scene';
import { getBuildingFootprint, getItemCatalogEntry, toTilePoint, type SelectedEntity, type TilePoint } from '../../model';
import { getItemColorValue } from '../../item-colors';
import type { Building, CatalogView, ConstructionTaskView, ItemInventory } from '@shared/types';
import { constructionBarProgress, footprintCenterTile } from '../../three/tactical-overlays';
import { logisticsFlightNormal } from '../logistics-flight';
import { tileNormal } from '../projection';
import { surfaceOffset } from '@shared/surface';
import { SELECTION_COLORS, type MarqueeCandidate, type SelectionItem } from './selection';
import type { HoloTask } from './construction-holo';
import { supplyAurasFrom, type SupplyAuraItem } from './supply-aura';
import {
  isLogisticsHubType,
  type AuthoritativeLogisticsUnitInput,
  type LogisticsHubNode,
  type PowerGridLinkInput,
} from './factory-vfx';

interface SelectionInteraction {
  selected: SelectedEntity | null;
  selectedUnits?: string[];
  hoveredTile: TilePoint | null;
  interactionMode: { kind: string };
  layers: { selection: boolean; logistics: boolean; buildings: boolean };
}

/** 建筑朝向 → 单位方向（0° = +Z 正面）。 */
function facingOf(rotation: unknown): { x: number; y: number } {
  const degrees = Number(rotation ?? 0);
  const radians = (degrees * Math.PI) / 180;
  // 与场景 `group.rotateY(-rot)` 同口径：0° 朝 +Z（南），90° 朝 +X（东）。
  return { x: Math.sin(-radians), y: Math.cos(-radians) };
}

/** 选中/悬停 → VFX 选中项（冻结时括号直接收拢完成）。 */
export function buildSelectionItems(
  data: PlanetThreeData,
  interaction: SelectionInteraction,
): SelectionItem[] {
  const items: SelectionItem[] = [];
  if (!interaction.layers.selection) return items;
  const faceSize = data.planet.surface.face_size;
  const selected = interaction.selected;
  if (selected?.kind === 'building') {
    const building = data.planet.buildings?.[selected.id];
    if (building && building.hp > 0) {
      const footprint = getBuildingFootprint(building);
      const origin = toTilePoint(building.position);
      const tiles: TilePoint[] = [];
      for (let dy = 0; dy < footprint.height; dy++) for (let dx = 0; dx < footprint.width; dx++) {
        const cell = surfaceOffset(origin, dx, dy, faceSize);
        tiles.push({ x: Math.round(cell.x), y: Math.round(cell.y) });
      }
      // 括号中心 = **占地中心**（`position` 是占地原点，直接用会让 3×3/5×5 的括号偏到左上角），
      // 尺寸 = 占地格数。只画一个括号网格，不再逐格画。
      items.push({
        key: `selected:${selected.id}`, tile: footprintCenterTile(origin, footprint, faceSize),
        color: SELECTION_COLORS.footprint, kind: 'building', opacity: 0.95,
        footprint: tiles, footprintSize: footprint,
      });
    }
  } else if (selected?.kind === 'unit') {
    const unit = data.planet.units?.[selected.id];
    if (unit && unit.hp > 0) {
      items.push({
        key: `selected:${selected.id}`, tile: { x: Math.round(unit.position.x), y: Math.round(unit.position.y) },
        color: SELECTION_COLORS.primary, kind: 'unit', unitId: selected.id, opacity: 0.95,
        direction: facingOf((unit as unknown as { rotation?: number }).rotation),
      });
    }
  }
  // 多选单位：每个单位一个细环（主选中之外追加）。
  for (const unitId of interaction.selectedUnits ?? []) {
    if (selected?.kind === 'unit' && selected.id === unitId) continue;
    const unit = data.planet.units?.[unitId];
    if (!unit || unit.hp <= 0) continue;
    items.push({
      key: `multi:${unitId}`, tile: { x: Math.round(unit.position.x), y: Math.round(unit.position.y) },
      color: SELECTION_COLORS.multi, kind: 'unit', unitId, opacity: 0.8, direction: facingOf((unit as unknown as { rotation?: number }).rotation),
    });
  }
  // 悬停：建造/攻击模式由既有色带表达（绿/红），其它模式给更淡的同款细环。
  if (interaction.hoveredTile && interaction.interactionMode.kind !== 'build' && interaction.interactionMode.kind !== 'attack') {
    items.push({
      key: 'hover', tile: interaction.hoveredTile,
      color: SELECTION_COLORS.hover, kind: 'hover', opacity: 0.45,
    });
  }
  return items;
}

/** 框选拖拽候选单位 ID 列表 → 3D 实时高亮条目（过滤已死亡/不存在单位）。 */
export function buildMarqueeCandidates(
  data: PlanetThreeData,
  unitIds: readonly string[],
): MarqueeCandidate[] {
  const candidates: MarqueeCandidate[] = [];
  const units = data.planet.units ?? {};
  for (const unitId of unitIds) {
    const unit = units[unitId];
    if (!unit || unit.hp <= 0) continue;
    candidates.push({
      id: unitId,
      tile: { x: Math.round(unit.position.x), y: Math.round(unit.position.y) },
      kind: 'unit',
    });
  }
  return candidates;
}

/** 施工任务 → 全息输入（含传送带、分拣器与分流器，确保施工期间持续可见、无空白真空期）。 */
export function buildHoloTasks(
  tasks: readonly ConstructionTaskView[],
  catalog: CatalogView | undefined,
  faceSize: number,
  known: (task: ConstructionTaskView) => boolean,
): HoloTask[] {
  void faceSize;
  const result: HoloTask[] = [];
  for (const task of tasks) {
    if (!known(task)) continue;
    const definition = catalog?.buildings?.find((entry) => entry.id === task.building_type);
    const width = definition?.footprint?.width ?? 1;
    const height = definition?.footprint?.height ?? 1;
    result.push({
      id: task.id,
      buildingType: task.building_type,
      position: { x: Math.round(task.position.x), y: Math.round(task.position.y) },
      rotation: Number(task.rotation ?? 0),
      width, height,
      progress: constructionBarProgress(task),
    });
  }
  return result;
}

/** 补给光环条目（补给站按 catalog.supply_radius；补给车同理）。 */
export function buildSupplyAuras(data: PlanetThreeData): SupplyAuraItem[] {
  const buildingRadius = new Map<string, number>(data.catalog?.buildings?.map((entry) => [entry.id, entry.supply_radius ?? 0] as [string, number]) ?? []);
  const unitRadius = new Map<string, number>(data.catalog?.world_units?.map((entry) => [entry.id, entry.supply_radius ?? 0] as [string, number]) ?? []);
  return supplyAurasFrom(
    Object.values(data.planet.buildings ?? {}) as (Building & { hp: number })[],
    Object.values(data.planet.units ?? []),
    data.playerId,
    (type, kind) => (kind === 'building' ? buildingRadius.get(type) ?? 0 : unitRadius.get(type) ?? 0),
  );
}

/** 权威电网连线 → 垂链高压缆线输入（按两端建筑类型/占地定位冠顶挂点，过滤未探索格）。 */
export function buildPowerGridLinks(
  data: PlanetThreeData,
  known: (tile: TilePoint) => boolean,
): PowerGridLinkInput[] {
  const links = data.networks?.power_links ?? [];
  if (links.length === 0) return [];
  const buildings = data.planet.buildings ?? {};
  const result: PowerGridLinkInput[] = [];
  for (const link of links) {
    if (!known(link.from_position) || !known(link.to_position)) continue;
    const fromB = link.from_building_id ? buildings[link.from_building_id] : undefined;
    const toB = link.to_building_id ? buildings[link.to_building_id] : undefined;
    const powered = fromB?.runtime?.state !== 'no_power' && toB?.runtime?.state !== 'no_power';
    result.push({
      from: { x: link.from_position.x, y: link.from_position.y },
      to: { x: link.to_position.x, y: link.to_position.y },
      fromType: fromB?.type,
      toType: toB?.type,
      fromFootprint: fromB ? getBuildingFootprint(fromB) : undefined,
      toFootprint: toB ? getBuildingFootprint(toB) : undefined,
      powered,
    });
  }
  return result;
}

/** 可见物流枢纽 → 巡航无人机航廊节点（PLS / ILS / 补给站 / 储物仓 Mk.II）。 */
export function buildLogisticsHubs(
  data: PlanetThreeData,
  visible: (tile: TilePoint) => boolean,
): LogisticsHubNode[] {
  const buildings = data.planet.buildings ?? {};
  const hubs: LogisticsHubNode[] = [];
  for (const building of Object.values(buildings)) {
    if (!isLogisticsHubType(building.type)) continue;
    if (building.hp !== undefined && building.hp <= 0) continue;
    if (building.owner_id !== data.playerId && !visible(building.position)) continue;
    const state = building.runtime?.state;
    const active = state !== 'no_power' && state !== 'paused';
    hubs.push({
      id: building.id,
      type: building.type,
      position: { x: building.position.x, y: building.position.y },
      footprint: getBuildingFootprint(building),
      active,
    });
  }
  return hubs;
}

function primaryCargoColor(cargo: ItemInventory | undefined, catalog: CatalogView | undefined): string | undefined {
  if (!cargo) return undefined;
  for (const [itemId, quantity] of Object.entries(cargo)) {
    if (quantity > 0) {
      return getItemColorValue(itemId, getItemCatalogEntry(catalog, itemId)?.color);
    }
  }
  return undefined;
}

/**
 * 权威运行态物流载具（`logistics_drones` / `logistics_ships` / `logistics_bots`）→
 * 批量实例化渲染输入（保留准确可见性、星际巡航过滤、抛物线飞行高度与底挂货物色）。
 */
export function buildLogisticsUnits(
  data: PlanetThreeData,
  visible: (tile: TilePoint) => boolean,
): AuthoritativeLogisticsUnitInput[] {
  const runtime = data.runtime;
  if (!runtime) return [];
  const { planet, playerId, catalog } = data;
  const faceSize = planet.surface.face_size;
  const result: AuthoritativeLogisticsUnitInput[] = [];

  for (const drone of [...(runtime.logistics_drones ?? []), ...(runtime.logistics_ships ?? [])]) {
    if (!visible(drone.position)) continue;
    if ('current_planet_id' in drone && drone.current_planet_id && drone.current_planet_id !== planet.planet_id) continue;
    const isShip = 'warp_speed' in drone || 'target_planet_id' in drone;
    const interplanetary = 'target_planet_id' in drone && Boolean(drone.target_planet_id) && drone.target_planet_id !== planet.planet_id;
    // 星际运输船进入跨星系巡航段后离开本行星地表。
    if (interplanetary && drone.status === 'in_flight') continue;

    const airborne = drone.status === 'takeoff' || drone.status === 'in_flight' || drone.status === 'landing';
    const normal = interplanetary ? tileNormal(drone.position, faceSize) : logisticsFlightNormal(drone, faceSize);
    const targetNormal = !interplanetary && drone.target_pos ? tileNormal(drone.target_pos, faceSize) : undefined;

    let altitude = 0.55;
    if (airborne) {
      if (interplanetary) {
        altitude = drone.status === 'takeoff' ? 2.4 : 1.65;
      } else if (drone.status === 'in_flight' && drone.travel_ticks > 0 && targetNormal) {
        const progress = Math.max(0, Math.min(1, 1 - drone.remaining_ticks / drone.travel_ticks));
        const startNormal = tileNormal(drone.position, faceSize);
        const spanTiles = (startNormal.angleTo(targetNormal) / (Math.PI * 0.5)) * faceSize;
        const arcLift = Math.min(4.2, Math.max(1.2, spanTiles * 0.14));
        altitude = 1.55 + Math.sin(progress * Math.PI) * arcLift;
      } else {
        altitude = 1.65;
      }
    }

    result.push({
      id: `logistics:${drone.id}`,
      kind: isShip ? 'ship' : 'drone',
      faction: drone.owner_id === playerId ? 'own' : 'enemy',
      normal,
      targetNormal,
      altitude,
      airborne,
      verticalLaunch: interplanetary && airborne,
      cargoColor: primaryCargoColor(drone.cargo, catalog),
    });
  }

  for (const bot of runtime.logistics_bots ?? []) {
    if (bot.status === 'idle' || !visible(bot.position)) continue;
    const airborne = bot.status === 'takeoff' || bot.status === 'in_flight' || bot.status === 'landing';
    const normal = tileNormal(bot.position, faceSize);
    const targetNormal = bot.target_pos ? tileNormal(bot.target_pos, faceSize) : undefined;
    const altitude = bot.status === 'stranded' ? 0.08 : bot.status === 'in_flight' ? 1.15 : 0.72;
    result.push({
      id: `logistics-bot:${bot.id}`,
      kind: 'bot',
      faction: bot.owner_id === playerId ? 'own' : 'enemy',
      normal,
      targetNormal,
      altitude,
      airborne,
      cargoColor: primaryCargoColor(bot.cargo, catalog),
    });
  }

  return result;
}

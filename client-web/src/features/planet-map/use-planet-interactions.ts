/**
 * 地图直操交互（C1 + AAA/DSP 触感与 0ms 乐观建造/批量指令）：
 * - 左键模式点击：build/demolish/move/attack/unit_order/haul/squad_order → 命令提交；
 * - 批量下单（`buildBatch` / `demolishBatch`）：传送带 L 路径、Shift 连建、拆除框选统一走
 *   单次 `POST /commands`（`submitPlanetCommandBatch`）+ 毫秒 0 乐观全息落位/即时消隐 + 浮字反馈；
 * - 吸管（`pipetteAtTile`）：采样建筑 + 朝向 + 高度 + 配方，激活建造模式并播放 `sfx.pipette()`；
 * - 右键情境指令与全部 RTS 编队指令均带 `sfx.orderMove()` / `sfx.orderAttack()`（`silentOk: true` 消除双响）
 *   及己方单位起点坐标（驱动 3D 测地线命令光束）。
 */

import { useCallback } from 'react';

import type { Direction } from '@shared/api';
import { surfaceNormal } from '@shared/surface';
import type {
  Building,
  CatalogView,
  Command,
  ItemInventory,
  PlanetRuntimeView,
  Position,
  Unit,
  WarTaskForceView,
} from '@shared/types';

import { sfx } from '@/engine/audio';
import { buildComboAudio, footprintTileCount } from '@/features/audio/build-sfx';
import { useApiClient } from '@/hooks/use-api-client';
import { useSessionSnapshot } from '@/hooks/use-session';
import {
  assessBuildTiles,
  describeBuildBlock,
  initialBuildDirection,
  isConveyorBeltBuilding,
  shouldBlockBuildLocally,
} from '@/features/planet-map/build-workflow';
import { isPowerPoleBuilding, POWER_POLE_DEFAULT_SPACING } from '@/features/planet-map/chain-build';
import { emitCommandMarker } from '@/features/planet-map/command-markers';
import {
  createOptimisticMoveCommandId,
  emitOptimisticMove,
  watchCommandRejection,
} from '@/features/planet-map/optimistic-move';
import { useFloatingFeedbackStore } from '@/features/planet-map/FloatingBuildFeedback';
import { isCardinalDirection } from '@/features/planet-map/logistics-direction';
import { beltElevation } from '@/features/planet-map/logistics-tier';
import {
  getBuildingCatalogEntry,
  getBuildingDisplayName,
  getBuildingList,
  getItemDisplayName,
  tileContainsBuilding,
  type PlanetRenderView,
  type TilePoint,
} from '@/features/planet-map/model';
import { useOptimisticActionsStore } from '@/features/planet-map/optimistic-actions';
import {
  commandableUnitIds,
  orderEligibleUnitIds,
  resolveContextCommand,
} from '@/features/planet-map/rts-commands';
import { resolveSquadDeploy } from '@/features/planet-map/squad-commands';
import { usePlanetViewStore } from '@/features/planet-map/store';
import { isTransportRobot, type HaulRouteDraft } from '@/features/planet-map/transport-haul';
import {
  submitPlanetCommand,
  submitPlanetCommandBatch,
  type BatchCommandClient,
} from '@/features/planet-commands/executor';
import { reportLocalPreflightBlock } from '@/features/planet-commands/local-preflight';
import { PLANET_COMMAND_RECOVERY_EVENT_TYPES } from '@/features/planet-commands/store';

function reportLocalBlock(commandType: string, planetId: string, message: string, focus?: { buildingType?: string; position?: Position }) {
  reportLocalPreflightBlock(commandType, planetId, message, focus);
}

/**
 * 点到的格子上属于哪个建筑（按 footprint 命中；多占建筑取第一个）。
 * §3.5：只认地面层——高架带（elevation > 0）由场景 onPick 的 buildingId 直接选中，
 * 这里的按格兜底必须忽略它们，否则点高架带下方会选中「上面那条带」。
 */
export function buildingAtTile(planet: PlanetRenderView, tile: TilePoint) {
  const faceSize = planet.surface?.face_size ?? planet.map_width / 3;
  return Object.values(planet.buildings ?? {}).find((building) =>
    beltElevation(building) === 0 && tileContainsBuilding(building, tile.x, tile.y, faceSize),
  );
}

/** 按格查任意层建筑（吸管/拆除优先认高架带再回退地面，与悬停卡片一致）。 */
function anyBuildingAtTile(planet: PlanetRenderView, tile: TilePoint, buildingId?: string): Building | undefined {
  if (buildingId && planet.buildings?.[buildingId]) {
    return planet.buildings[buildingId];
  }
  const faceSize = planet.surface?.face_size ?? planet.map_width / 3;
  const matches = getBuildingList(planet).filter((building) =>
    tileContainsBuilding(building, tile.x, tile.y, faceSize),
  );
  return matches
    .filter((building) => beltElevation(building) > 0)
    .sort((left, right) => beltElevation(right) - beltElevation(left))[0]
    ?? matches.find((building) => beltElevation(building) === 0);
}

/** 运输机器人选择器：己方 + type=transport_robot（服务端只受理这类单位的 haul 指令）。 */
export function selectedTransportRobotIds(
  planet: PlanetRenderView,
  selectedUnits: readonly string[],
  playerId: string,
  knownOwnUnits?: ReadonlyMap<string, Unit>,
  excludeIds?: ReadonlySet<string>,
): string[] {
  return commandableUnitIds(planet, selectedUnits, playerId, knownOwnUnits, excludeIds)
    .filter((id) => isTransportRobot(planet.units?.[id] ?? knownOwnUnits?.get(id)));
}

/** 在指定 tile 上寻找攻击目标：优先敌军势力，其次非己方单位。 */
export function resolveAttackTargetAtTile(
  planet: PlanetRenderView,
  runtime: PlanetRuntimeView | undefined,
  playerId: string,
  tile: TilePoint,
): { id: string; label: string } | null {
  const command = resolveContextCommand(planet, runtime, playerId, tile);
  return command.type === 'attack' ? { id: command.targetId, label: command.targetLabel } : null;
}

/** 守卫（G）模式点选目标：tile 上的单位/建筑实体 id（敌我不限，守卫对象可以是己方）。 */
export function resolveGuardTargetAtTile(
  planet: PlanetRenderView,
  tile: TilePoint,
): { id: string; label: string } | null {
  const unit = Object.values(planet.units ?? {}).find((candidate: Unit) => {
    const pos = { x: Math.round(candidate.position.x), y: Math.round(candidate.position.y) };
    return pos.x === tile.x && pos.y === tile.y;
  });
  if (unit) {
    return { id: unit.id, label: unit.type };
  }
  const building = Object.values(planet.buildings ?? {}).find((candidate) => {
    const pos = { x: Math.round(candidate.position.x), y: Math.round(candidate.position.y) };
    return pos.x === tile.x && pos.y === tile.y;
  });
  return building ? { id: building.id, label: building.type } : null;
}

function collectUnitOrigins(
  planet: PlanetRenderView,
  selector: readonly string[],
  knownOwnUnits?: ReadonlyMap<string, Unit>,
): TilePoint[] {
  const origins: TilePoint[] = [];
  for (const id of selector) {
    const unit = planet.units?.[id] ?? knownOwnUnits?.get(id);
    if (!unit) continue;
    origins.push({ x: Math.round(unit.position.x), y: Math.round(unit.position.y) });
  }
  return origins;
}

function formatBuildCostDelta(catalog: CatalogView | undefined, buildingType: string, count = 1): string | undefined {
  const items = getBuildingCatalogEntry(catalog, buildingType)?.build_cost?.items ?? [];
  if (items.length === 0 || count <= 0) return undefined;
  return items
    .slice(0, 2)
    .map((item) => `-${item.quantity * count} ${getItemDisplayName(catalog, item.item_id)}`)
    .join(' · ');
}

function hasPowerLinkCandidateNearby(
  planet: PlanetRenderView,
  catalog: CatalogView | undefined,
  tile: TilePoint,
  buildingType: string,
  playerId: string,
): boolean {
  if (!isPowerPoleBuilding(buildingType, catalog)) return false;
  const faceSize = planet.surface?.face_size ?? planet.map_width / 3;
  const ownRange = getBuildingCatalogEntry(catalog, buildingType)?.power_range ?? POWER_POLE_DEFAULT_SPACING[buildingType] ?? 0;
  const fromN = surfaceNormal(tile, faceSize);
  const radToTiles = faceSize / (Math.PI * 0.5);

  for (const building of Object.values(planet.buildings ?? {})) {
    if (building.owner_id !== playerId || !isPowerPoleBuilding(building.type, catalog)) continue;
    const otherRange = getBuildingCatalogEntry(catalog, building.type)?.power_range ?? POWER_POLE_DEFAULT_SPACING[building.type] ?? 0;
    const maxRange = Math.max(ownRange, otherRange);
    if (maxRange <= 0) continue;
    const toN = surfaceNormal({ x: Math.round(building.position.x), y: Math.round(building.position.y) }, faceSize);
    const dot = Math.max(-1, Math.min(1, fromN.x * toN.x + fromN.y * toN.y + fromN.z * toN.z));
    const dist = Math.acos(dot) * radToTiles;
    if (dist >= 0.5 && dist <= maxRange + 0.5) return true;
  }
  return false;
}

function normalizeRotation(rotation: number | undefined): 0 | 90 | 180 | 270 {
  const turns = ((Math.round((rotation ?? 0) / 90) % 4) + 4) % 4;
  return (turns * 90) as 0 | 90 | 180 | 270;
}

export interface BuildBatchItem {
  tile: TilePoint;
  buildingType?: string;
  direction?: Direction;
  rotation?: 0 | 90 | 180 | 270;
  elevation?: number;
  recipeId?: string;
}

interface UsePlanetInteractionsInput {
  catalog?: CatalogView;
  /** 玩家背包：建造前本地校验物品造价。 */
  inventory?: ItemInventory;
  /** 发令者未绑定机甲：建造由机甲执行，本地直接拦（服务端会回 EXECUTOR_UNAVAILABLE）。 */
  mechaUnbound?: boolean;
  planet?: PlanetRenderView;
  runtime?: PlanetRuntimeView;
  /** 跨窗口累积的己方单位（id → Unit，见 own-entity-cache）。 */
  knownOwnUnits?: ReadonlyMap<string, Unit>;
  /** 本玩家名下、已绑定给其他发令者的机甲（契约 §3.1）。 */
  foreignMechaIds?: ReadonlySet<string>;
  /** C4：任务群列表（小队右键部署的归属解析；缺省时小队右键给出编组提示）。 */
  taskForces?: WarTaskForceView[];
  /** C4：小队部署命令提交后的回调（调用侧据此失效/重取任务群查询）。 */
  onTaskForceDeployed?: () => void;
  /** 格 → 屏幕像素投影函数（用于建造/吸管/拆除屏幕浮字定位）。 */
  projectTileToScreen?: (tile: TilePoint) => { x: number; y: number; visible: boolean } | null;
}

export interface PlanetInteractions {
  /**
   * build/demolish/move/attack/unit_order 模式的左键点击。
   * 拖拽铺带/分拣器可显式覆盖 `direction` / `elevation` / `rotation`；拆除模式可带 `buildingId`。
   */
  interactTile: (
    tile: TilePoint,
    placement?: { direction?: Direction; elevation?: number; rotation?: 0 | 90 | 180 | 270; buildingId?: string },
  ) => void;
  /** 批量建造（传送带 L 路径 / Shift+拖拽连建）：单次 POST /commands + 0ms 乐观全息落位。 */
  buildBatch?: (items: readonly BuildBatchItem[], options?: { label?: string; buildingType?: string }) => void;
  /** 批量拆除（拆除点击 / 框选批量拆除）：单次 POST /commands + 0ms 乐观消隐与溶解。 */
  demolishBatch?: (buildingIds: readonly string[]) => number;
  /** DSP 吸管（Q / 中键）：采样指定格或建筑的类型、朝向、层高与配方，激活建造模式。 */
  pipetteAtTile?: (tile: TilePoint, buildingId?: string) => boolean;
  /** 右键情境指令：有批量命令下达时返回 true（调用侧据此抑制"取消模式"）。 */
  contextTile: (tile: TilePoint) => boolean;
  /** 攻击移动（A 模式）到该格：缩略图右键在攻击交互模式下走这条路径。 */
  attackMove: (tile: TilePoint) => boolean;
  /**
   * WASD 驱动默认机甲（executor）：按当前屏幕朝向朝 `position` 走（点按一次、按住连走）。
   * 与右键移动共用同一条 `move` 命令链路，只是目标格由键盘按屏幕方向推算。
   */
  /** WASD 驱动默认机甲向指定格移动；`silent` 用于连续直控节流同步（不播音效/不覆盖本地预测）。 */
  driveMecha: (unitId: string, position: Position, options?: { silent?: boolean }) => boolean;
  /** 立即指令（stop/hold），快捷键 S/H 与多选面板共用。 */
  orderNow: (order: 'stop' | 'hold') => void;
}

/**
 * 地图交互命令中枢：planet 未加载完成时所有入口为空操作。
 */
export function usePlanetInteractions({
  catalog,
  foreignMechaIds,
  inventory,
  mechaUnbound,
  planet,
  runtime,
  knownOwnUnits,
  taskForces,
  onTaskForceDeployed,
  projectTileToScreen,
}: UsePlanetInteractionsInput): PlanetInteractions {
  const client = useApiClient();
  const session = useSessionSnapshot();

  const pushFloatingAt = useCallback(
    (tile: TilePoint, text: string, tone: 'build' | 'cost' | 'pipette' | 'demolish' | 'error', subtext?: string) => {
      const screen = projectTileToScreen?.(tile);
      if (!screen?.visible) return;
      useFloatingFeedbackStore.getState().push({
        x: screen.x,
        y: screen.y - 18,
        text,
        subtext,
        tone,
      });
    },
    [projectTileToScreen],
  );

  const submitMove = useCallback(
    (selector: string[], position: Position) => {
      if (!planet) return;
      sfx.orderMove();
      const commandId = createOptimisticMoveCommandId();
      emitOptimisticMove({
        type: 'predict',
        commandId,
        planetId: planet.planet_id,
        unitIds: selector,
        target: { x: position.x, y: position.y },
      });
      emitCommandMarker({
        kind: 'move',
        orderKind: 'move',
        position,
        origins: collectUnitOrigins(planet, selector, knownOwnUnits),
      });
      const cancelPrediction = () => {
        emitOptimisticMove({ type: 'cancel', commandId, unitIds: selector });
      };
      void Promise.resolve(
        submitPlanetCommand({
          commandType: 'move',
          planetId: planet.planet_id,
          silentOk: true,
          focus: { entityId: selector[0], position },
          execute: () => client.cmdMove(selector, position),
          fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
            event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
            limit: 50,
          }),
        }),
      ).then((response) => {
        if (!response || !response.accepted) {
          cancelPrediction();
          return;
        }
        if (response.request_id) {
          watchCommandRejection(response.request_id, cancelPrediction);
        }
      }).catch(() => {
        cancelPrediction();
      });
    },
    [client, knownOwnUnits, planet],
  );

  const submitAttack = useCallback(
    (selector: string[], targetId: string, position: Position) => {
      if (!planet) return;
      sfx.orderAttack();
      emitCommandMarker({
        kind: 'attack',
        orderKind: 'attack',
        position,
        origins: collectUnitOrigins(planet, selector, knownOwnUnits),
      });
      void submitPlanetCommand({
        commandType: 'attack',
        planetId: planet.planet_id,
        silentOk: true,
        focus: { entityId: selector[0], position },
        execute: () => client.cmdAttack(selector, targetId),
        fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
          event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
          limit: 50,
        }),
      });
    },
    [client, knownOwnUnits, planet],
  );

  const submitUnitOrder = useCallback(
    (selector: string[], order: 'attack_move' | 'patrol' | 'guard' | 'hold' | 'stop', options: { position?: Position; targetEntityId?: string }) => {
      if (!planet) return;
      if (order === 'attack_move') sfx.orderAttack();
      else sfx.orderMove();
      let predictCommandId: string | null = null;
      if ((order === 'attack_move' || order === 'patrol') && options.position) {
        predictCommandId = createOptimisticMoveCommandId();
        emitOptimisticMove({
          type: 'predict',
          commandId: predictCommandId,
          planetId: planet.planet_id,
          unitIds: selector,
          target: { x: options.position.x, y: options.position.y },
        });
      } else if (order === 'stop' || order === 'hold') {
        emitOptimisticMove({ type: 'cancel', commandId: '*', unitIds: selector });
      }
      if (options.position) {
        emitCommandMarker({
          kind: order === 'attack_move' ? 'attack' : 'move',
          orderKind: order === 'attack_move' ? 'attack_move' : order === 'patrol' ? 'patrol' : 'move',
          position: options.position,
          origins: collectUnitOrigins(planet, selector, knownOwnUnits),
        });
      }
      const cancelPrediction = predictCommandId
        ? () => emitOptimisticMove({ type: 'cancel', commandId: predictCommandId!, unitIds: selector })
        : null;
      void Promise.resolve(
        submitPlanetCommand({
          commandType: 'unit_order',
          planetId: planet.planet_id,
          silentOk: true,
          focus: { entityId: selector[0], position: options.position },
          execute: () => client.cmdUnitOrder(selector, order, options),
          fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
            event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
            limit: 50,
          }),
        }),
      ).then((response) => {
        if (!cancelPrediction) return;
        if (!response || !response.accepted) {
          cancelPrediction();
          return;
        }
        if (response.request_id) {
          watchCommandRejection(response.request_id, cancelPrediction);
        }
      }).catch(() => {
        cancelPrediction?.();
      });
    },
    [client, knownOwnUnits, planet],
  );

  const submitHaulOrder = useCallback(
    (selector: string[], route: HaulRouteDraft) => {
      if (!planet) return;
      sfx.orderMove();
      void submitPlanetCommand({
        commandType: 'unit_order',
        planetId: planet.planet_id,
        silentOk: true,
        focus: { entityId: selector[0] },
        execute: () => client.cmdHaul(selector, route.fromBuildingId, route.toBuildingId, route.itemId, planet.planet_id),
        fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
          event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
          limit: 50,
        }),
      });
    },
    [client, planet],
  );

  const demolishBatch = useCallback(
    (buildingIds: readonly string[]): number => {
      if (!planet || buildingIds.length === 0) return 0;
      const seen = new Set<string>();
      const targets: Building[] = [];
      for (const id of buildingIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const building = planet.buildings?.[id];
        if (!building || building.owner_id !== session.playerId) continue;
        targets.push(building);
      }
      if (targets.length === 0) return 0;

      const optStore = useOptimisticActionsStore.getState();
      const { batchId, entries } = optStore.addOptimisticDemolishBatch(
        targets.map((building) => ({
          buildingId: building.id,
          buildingType: building.type,
          tile: { x: Math.round(building.position.x), y: Math.round(building.position.y) },
        })),
      );
      buildComboAudio.playDismantleStep();

      const anchorTile = entries[entries.length - 1].tile;
      const feedbackText = targets.length === 1
        ? `已拆除 ${getBuildingDisplayName(catalog, targets[0].type)}`
        : `已拆除 ×${targets.length}`;
      pushFloatingAt(anchorTile, feedbackText, 'demolish');

      const commands: Command[] = targets.map((building) => ({
        type: 'demolish',
        target: {
          layer: 'planet',
          entity_id: building.id,
          planet_id: planet.planet_id,
        },
      }));

      const batchClient = client as unknown as Partial<BatchCommandClient>;
      if (typeof batchClient.sendCommands === 'function') {
        void submitPlanetCommandBatch(batchClient as BatchCommandClient, commands, {
          commandType: 'demolish',
          planetId: planet.planet_id,
          summaryLabel: targets.length > 1 ? `批量拆除 ×${targets.length}` : undefined,
          silentOk: true,
          focus: {
            entityId: targets[0].id,
            position: { x: anchorTile.x, y: anchorTile.y, z: 0 },
          },
          fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
            event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
            limit: 50,
          }),
        }).then((result) => {
          if (result.requestId) optStore.bindBatchRequestId(batchId, result.requestId);
          if (result.failedIndices.length > 0) {
            for (const idx of result.failedIndices) {
              const entry = entries[idx];
              if (entry) optStore.rejectDemolish(entry.id, result.errorMessage);
            }
            sfx.invalidPlace();
          }
        });
      } else {
        for (const [index, building] of targets.entries()) {
          void submitPlanetCommand({
            commandType: 'demolish',
            planetId: planet.planet_id,
            silentOk: true,
            focus: { entityId: building.id, position: building.position },
            execute: () => client.cmdDemolish(building.id, planet.planet_id),
            fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
              event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
              limit: 50,
            }),
          }).then((response) => {
            if (response !== undefined && !response.accepted) {
              optStore.rejectDemolish(entries[index].id);
              sfx.invalidPlace();
            }
          });
        }
      }
      return targets.length;
    },
    [catalog, client, planet, pushFloatingAt, session.playerId],
  );

  const pipetteAtTile = useCallback(
    (tile: TilePoint, buildingId?: string): boolean => {
      if (!planet) return false;
      const building = anyBuildingAtTile(planet, tile, buildingId);
      if (!building) return false;
      const catalogEntry = getBuildingCatalogEntry(catalog, building.type);
      if (catalog && !catalogEntry) return false;

      const rotation = normalizeRotation(Number(building.rotation ?? 0));
      const isBelt = isConveyorBeltBuilding(building.type);
      const beltOutput = building.conveyor?.output;
      const direction: Direction = isBelt
        ? (isCardinalDirection(beltOutput) ? beltOutput : initialBuildDirection(building.type))
        : initialBuildDirection(building.type);
      const elevation = isBelt ? beltElevation(building) : 0;
      const recipeId = building.production?.recipe_id || undefined;

      usePlanetViewStore.getState().beginBuild({
        kind: 'build',
        buildingType: building.type,
        direction,
        rotation,
        ...(elevation > 0 ? { elevation } : {}),
        ...(recipeId ? { recipeId } : {}),
      });
      sfx.pipette();
      pushFloatingAt(
        tile,
        `已吸取：${getBuildingDisplayName(catalog, building.type)}`,
        'pipette',
      );
      return true;
    },
    [catalog, planet, pushFloatingAt],
  );

  const interactTile = useCallback(
    (
      tile: TilePoint,
      placement?: { direction?: Direction; elevation?: number; rotation?: 0 | 90 | 180 | 270; buildingId?: string },
    ) => {
      if (!planet) return;
      const store = usePlanetViewStore.getState();
      const mode = store.interactionMode;
      const position: Position = { x: tile.x, y: tile.y, z: 0 };

      if (mode.kind === 'demolish') {
        const building = anyBuildingAtTile(planet, tile, placement?.buildingId);
        if (!building || building.owner_id !== session.playerId) {
          reportLocalBlock('demolish', planet.planet_id, '此处没有可拆除的己方建筑', { position });
          return;
        }
        demolishBatch([building.id]);
        return;
      }

      // §4 运输机器人「设置运输」：依次点起点建筑、终点建筑（同一格只认建筑）。
      if (mode.kind === 'haul') {
        const selector = selectedTransportRobotIds(planet, store.selectedUnits, session.playerId, knownOwnUnits, foreignMechaIds);
        if (selector.length === 0) {
          reportLocalBlock('unit_order', planet.planet_id, '没有选中的运输机器人', { position });
          store.exitInteractionMode();
          return;
        }
        const building = buildingAtTile(planet, tile);
        if (!building) {
          reportLocalBlock('unit_order', planet.planet_id, '请点击建筑（起点/终点必须是建筑）', { position });
          return;
        }
        if (!mode.fromBuildingId) {
          store.setInteractionMode({ ...mode, fromBuildingId: building.id });
          return;
        }
        if (building.id === mode.fromBuildingId) {
          reportLocalBlock('unit_order', planet.planet_id, '终点不能与起点相同', { position });
          return;
        }
        submitHaulOrder(selector, { fromBuildingId: mode.fromBuildingId, toBuildingId: building.id, itemId: mode.itemId });
        store.exitInteractionMode();
        return;
      }

      if (mode.kind === 'build') {
        const elevation = placement?.elevation ?? mode.elevation ?? 0;
        const direction = placement?.direction ?? mode.direction;
        const rotation = normalizeRotation(placement?.rotation ?? mode.rotation ?? 0);
        const assessment = assessBuildTiles(
          catalog,
          mode.buildingType,
          planet,
          position,
          session.playerId,
          rotation,
          inventory,
          runtime,
          elevation,
          mechaUnbound,
        );
        if (shouldBlockBuildLocally(assessment)) {
          const reasons = describeBuildBlock(
            assessment!,
            (itemId) => getItemDisplayName(catalog, itemId),
            (buildingType) => getBuildingDisplayName(catalog, buildingType),
          );
          reportLocalBlock('build', planet.planet_id, `无法建造：${reasons}`, {
            buildingType: mode.buildingType,
            position,
          });
          return;
        }

        const catalogEntry = getBuildingCatalogEntry(catalog, mode.buildingType);
        const footprintTiles = footprintTileCount(assessment?.footprint ?? catalogEntry?.footprint);
        if (mode.buildingType.startsWith('conveyor_belt_')) {
          sfx.beltPlace();
        } else {
          buildComboAudio.playBuildPlace(footprintTiles);
        }
        if (hasPowerLinkCandidateNearby(planet, catalog, tile, mode.buildingType, session.playerId)) {
          sfx.powerLink();
        }

        const optEntry = useOptimisticActionsStore.getState().addOptimisticBuild({
          buildingType: mode.buildingType,
          tile,
          rotation,
          direction,
          elevation,
        });
        pushFloatingAt(
          tile,
          `+1 ${getBuildingDisplayName(catalog, mode.buildingType)}`,
          'build',
          formatBuildCostDelta(catalog, mode.buildingType, 1),
        );

        void Promise.resolve(submitPlanetCommand({
          commandType: 'build',
          planetId: planet.planet_id,
          silentOk: true,
          focus: { buildingType: mode.buildingType, position },
          execute: () => client.cmdBuild(position, mode.buildingType, {
            direction,
            rotation,
            autoApproach: true,
            planetId: planet.planet_id,
            ...(elevation > 0 ? { elevation } : {}),
            ...(mode.recipeId ? { recipeId: mode.recipeId } : {}),
          }),
          fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
            event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
            limit: 50,
          }),
        })).then((response) => {
          if (response !== undefined && !response.accepted) {
            useOptimisticActionsStore.getState().rejectBuild(optEntry.id);
            sfx.invalidPlace();
          }
        }).catch(() => {
          useOptimisticActionsStore.getState().rejectBuild(optEntry.id);
          sfx.invalidPlace();
        });
        return;
      }

      if (mode.kind === 'move') {
        const selector = commandableUnitIds(planet, store.selectedUnits, session.playerId, knownOwnUnits, foreignMechaIds);
        if (selector.length === 0) {
          reportLocalBlock('move', planet.planet_id, '没有选中的己方单位', { position });
          store.exitInteractionMode();
          return;
        }
        submitMove(selector, position);
        store.exitInteractionMode();
        return;
      }

      if (mode.kind === 'attack') {
        const selector = commandableUnitIds(planet, store.selectedUnits, session.playerId, knownOwnUnits, foreignMechaIds);
        if (selector.length === 0) {
          reportLocalBlock('attack', planet.planet_id, '没有选中的己方单位', { position });
          store.exitInteractionMode();
          return;
        }
        const target = resolveAttackTargetAtTile(planet, runtime, session.playerId, tile);
        if (!target) {
          reportLocalBlock('attack', planet.planet_id, '该位置没有可攻击目标', { position });
          return;
        }
        submitAttack(selector, target.id, position);
        store.exitInteractionMode();
        return;
      }

      if (mode.kind === 'squad_order') {
        if (mode.order === 'attack') sfx.orderAttack();
        else sfx.orderMove();
        emitCommandMarker({ kind: mode.order === 'attack' ? 'attack' : 'move', position });
        void submitPlanetCommand({
          commandType: 'squad_order',
          planetId: planet.planet_id,
          silentOk: true,
          focus: { position },
          execute: () => client.cmdSquadOrder(mode.squadId, mode.order, position, planet.planet_id),
          fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
            event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
            limit: 50,
          }),
        });
        store.exitInteractionMode();
        return;
      }

      if (mode.kind === 'unit_order') {
        const selector = orderEligibleUnitIds(planet, store.selectedUnits, session.playerId, knownOwnUnits, foreignMechaIds);
        if (selector.length === 0) {
          reportLocalBlock('unit_order', planet.planet_id, '没有可接受指令的单位（执行体不受理编队指令）', { position });
          store.exitInteractionMode();
          return;
        }
        if (mode.order === 'guard') {
          const target = resolveGuardTargetAtTile(planet, tile);
          if (!target) {
            reportLocalBlock('unit_order', planet.planet_id, '该位置没有可守卫的目标', { position });
            return;
          }
          submitUnitOrder(selector, 'guard', { targetEntityId: target.id });
        } else {
          submitUnitOrder(selector, mode.order, { position });
        }
        store.exitInteractionMode();
      }
    },
    [
      catalog,
      client,
      demolishBatch,
      foreignMechaIds,
      inventory,
      knownOwnUnits,
      mechaUnbound,
      planet,
      pushFloatingAt,
      runtime,
      session.playerId,
      submitAttack,
      submitHaulOrder,
      submitMove,
      submitUnitOrder,
    ],
  );

  const buildBatch = useCallback(
    (items: readonly BuildBatchItem[], options?: { label?: string; buildingType?: string }) => {
      if (!planet || items.length === 0) return;
      const store = usePlanetViewStore.getState();
      const mode = store.interactionMode;
      const defaultType = options?.buildingType ?? (mode.kind === 'build' ? mode.buildingType : undefined);
      const defaultDirection = mode.kind === 'build' ? mode.direction : undefined;
      const defaultRotation = mode.kind === 'build' ? normalizeRotation(mode.rotation) : 0;
      const defaultRecipeId = mode.kind === 'build' ? mode.recipeId : undefined;
      if (!defaultType && !items[0]?.buildingType) return;

      const validItems: {
        tile: TilePoint;
        buildingType: string;
        direction?: Direction;
        rotation: 0 | 90 | 180 | 270;
        elevation: number;
        recipeId?: string;
      }[] = [];
      const seenKeys = new Set<string>();
      let firstBlockedReason: { buildingType: string; position: Position; reason: string } | null = null;

      for (const item of items) {
        const buildingType = item.buildingType ?? defaultType!;
        const elevation = item.elevation ?? 0;
        const rotation = normalizeRotation(item.rotation ?? defaultRotation);
        const direction = item.direction ?? defaultDirection;
        const recipeId = item.recipeId ?? defaultRecipeId;
        const key = `${item.tile.x}:${item.tile.y}@${elevation}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const position: Position = { x: item.tile.x, y: item.tile.y, z: 0 };
        const assessment = assessBuildTiles(
          catalog,
          buildingType,
          planet,
          position,
          session.playerId,
          rotation,
          inventory,
          runtime,
          elevation,
          mechaUnbound,
        );
        if (shouldBlockBuildLocally(assessment)) {
          if (!firstBlockedReason) {
            firstBlockedReason = {
              buildingType,
              position,
              reason: describeBuildBlock(
                assessment!,
                (itemId) => getItemDisplayName(catalog, itemId),
                (type) => getBuildingDisplayName(catalog, type),
              ),
            };
          }
          continue;
        }
        validItems.push({ tile: item.tile, buildingType, direction, rotation, elevation, recipeId });
      }

      if (validItems.length === 0) {
        if (firstBlockedReason) {
          reportLocalBlock('build', planet.planet_id, `无法建造：${firstBlockedReason.reason}`, {
            buildingType: firstBlockedReason.buildingType,
            position: firstBlockedReason.position,
          });
        }
        return;
      }

      const primaryType = validItems[0].buildingType;
      const catalogEntry = getBuildingCatalogEntry(catalog, primaryType);
      const footprintTiles = footprintTileCount(catalogEntry?.footprint);
      if (primaryType.startsWith('conveyor_belt_')) {
        sfx.beltPlace();
      } else {
        buildComboAudio.playBuildPlace(footprintTiles);
      }
      if (validItems.some((item) => hasPowerLinkCandidateNearby(planet, catalog, item.tile, item.buildingType, session.playerId))) {
        sfx.powerLink();
      }

      const optStore = useOptimisticActionsStore.getState();
      const { batchId, entries } = optStore.addOptimisticBuildBatch(
        validItems.map((item) => ({
          buildingType: item.buildingType,
          tile: item.tile,
          rotation: item.rotation,
          direction: item.direction,
          elevation: item.elevation,
        })),
      );

      const lastTile = validItems[validItems.length - 1].tile;
      pushFloatingAt(
        lastTile,
        `+${validItems.length} ${getBuildingDisplayName(catalog, primaryType)}`,
        'build',
        formatBuildCostDelta(catalog, primaryType, validItems.length),
      );

      const commands: Command[] = validItems.map((item) => ({
        type: 'build',
        target: {
          layer: 'planet',
          position: { x: item.tile.x, y: item.tile.y, z: 0 },
          planet_id: planet.planet_id,
        },
        payload: {
          building_type: item.buildingType,
          rotation: item.rotation,
          auto_approach: true,
          ...(item.direction ? { direction: item.direction } : {}),
          ...(item.recipeId ? { recipe_id: item.recipeId } : {}),
          ...(item.elevation > 0 ? { elevation: item.elevation } : {}),
        },
      }));

      const batchClient = client as unknown as Partial<BatchCommandClient>;
      if (typeof batchClient.sendCommands === 'function') {
        const buildingLabel = getBuildingDisplayName(catalog, primaryType);
        const summaryLabel = options?.label ?? (validItems.length > 1 ? `批量建造 ${buildingLabel} ×${validItems.length}` : undefined);
        void submitPlanetCommandBatch(batchClient as BatchCommandClient, commands, {
          commandType: 'build',
          planetId: planet.planet_id,
          summaryLabel,
          silentOk: true,
          focus: {
            buildingType: primaryType,
            position: { x: validItems[0].tile.x, y: validItems[0].tile.y, z: 0 },
          },
          fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
            event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
            limit: 50,
          }),
        }).then((result) => {
          if (result.requestId) optStore.bindBatchRequestId(batchId, result.requestId);
          if (result.failedIndices.length > 0) {
            for (const idx of result.failedIndices) {
              const entry = entries[idx];
              if (entry) optStore.rejectBuild(entry.id, result.errorMessage);
            }
            sfx.invalidPlace();
          }
        });
      } else {
        for (const [index, item] of validItems.entries()) {
          const position: Position = { x: item.tile.x, y: item.tile.y, z: 0 };
          void Promise.resolve(submitPlanetCommand({
            commandType: 'build',
            planetId: planet.planet_id,
            silentOk: true,
            focus: { buildingType: item.buildingType, position },
            execute: () => client.cmdBuild(position, item.buildingType, {
              direction: item.direction,
              rotation: item.rotation,
              autoApproach: true,
              planetId: planet.planet_id,
              ...(item.elevation > 0 ? { elevation: item.elevation } : {}),
              ...(item.recipeId ? { recipeId: item.recipeId } : {}),
            }),
            fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
              event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
              limit: 50,
            }),
          })).then((response) => {
            if (response !== undefined && !response.accepted) {
              optStore.rejectBuild(entries[index].id);
              sfx.invalidPlace();
            }
          });
        }
      }
    },
    [catalog, client, inventory, mechaUnbound, planet, pushFloatingAt, runtime, session.playerId],
  );

  const contextTile = useCallback(
    (tile: TilePoint): boolean => {
      if (!planet) return false;
      const store = usePlanetViewStore.getState();
      const selector = commandableUnitIds(planet, store.selectedUnits, session.playerId, knownOwnUnits, foreignMechaIds);
      const position: Position = { x: tile.x, y: tile.y, z: 0 };

      // C4：小队右键部署——按所属任务群分组下达 task_force_deploy 到目标坐标。
      if (selector.length === 0 && store.selectedSquads.length > 0) {
        const resolution = resolveSquadDeploy(taskForces ?? [], store.selectedSquads);
        if (resolution.unassignedSquadIds.length > 0) {
          reportLocalBlock(
            'task_force_deploy',
            planet.planet_id,
            `小队 ${resolution.unassignedSquadIds.join('、')} 未编入任务群：到战争页「战区」面板编组后再部署`,
            { position },
          );
        }
        if (resolution.plans.length > 0) {
          sfx.orderMove();
          emitCommandMarker({ kind: 'move', orderKind: 'move', position });
        }
        resolution.plans.forEach((plan) => {
          void submitPlanetCommand({
            commandType: 'task_force_deploy',
            planetId: planet.planet_id,
            silentOk: true,
            focus: { position },
            execute: () => client.cmdTaskForceDeploy(plan.taskForceId, {
              planetId: planet.planet_id,
              position,
            }),
            fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
              event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
              limit: 50,
            }),
          }).then(() => onTaskForceDeployed?.());
        });
        return resolution.plans.length > 0 || resolution.unassignedSquadIds.length > 0;
      }

      if (selector.length === 0) return false;
      const command = resolveContextCommand(planet, runtime, session.playerId, tile);
      if (command.type === 'attack') {
        submitAttack(selector, command.targetId, { x: tile.x, y: tile.y, z: 0 });
      } else {
        submitMove(selector, command.position);
      }
      return true;
    },
    [client, foreignMechaIds, knownOwnUnits, onTaskForceDeployed, planet, runtime, session.playerId, submitAttack, submitMove, taskForces],
  );

  const orderNow = useCallback(
    (order: 'stop' | 'hold') => {
      if (!planet) return;
      const store = usePlanetViewStore.getState();
      const selector = orderEligibleUnitIds(planet, store.selectedUnits, session.playerId, knownOwnUnits, foreignMechaIds);
      if (selector.length === 0) return;
      submitUnitOrder(selector, order, {});
    },
    [foreignMechaIds, knownOwnUnits, planet, session.playerId, submitUnitOrder],
  );

  const attackMove = useCallback(
    (tile: TilePoint): boolean => {
      if (!planet) return false;
      const store = usePlanetViewStore.getState();
      const selector = orderEligibleUnitIds(planet, store.selectedUnits, session.playerId, knownOwnUnits, foreignMechaIds);
      if (selector.length === 0) return false;
      submitUnitOrder(selector, 'attack_move', { position: { x: tile.x, y: tile.y, z: 0 } });
      return true;
    },
    [foreignMechaIds, knownOwnUnits, planet, session.playerId, submitUnitOrder],
  );

  const driveMecha = useCallback(
    (unitId: string, position: Position, options?: { silent?: boolean }): boolean => {
      if (!planet || !unitId) return false;
      const unit = planet.units?.[unitId] ?? knownOwnUnits?.get(unitId);
      if (!unit || unit.owner_id !== session.playerId) return false;
      if (foreignMechaIds?.has(unitId)) return false;
      if (options?.silent) {
        void submitPlanetCommand({
          commandType: 'move',
          planetId: planet.planet_id,
          silentOk: true,
          focus: { entityId: unitId, position },
          execute: () => client.cmdMove([unitId], position),
          fetchAuthoritativeSnapshot: () => client.fetchEventSnapshot({
            event_types: [...PLANET_COMMAND_RECOVERY_EVENT_TYPES],
            limit: 50,
          }),
        });
        return true;
      }
      submitMove([unitId], position);
      return true;
    },
    [client, foreignMechaIds, knownOwnUnits, planet, session.playerId, submitMove],
  );

  return {
    attackMove,
    buildBatch,
    contextTile,
    demolishBatch,
    driveMecha,
    interactTile,
    orderNow,
    pipetteAtTile,
  };
}

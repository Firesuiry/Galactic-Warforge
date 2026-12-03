/**
 * 统一 DSP + RTS 快捷键接线层（`usePlanetRtsHotkeys`）：
 *
 * 复用 `hotkey-map.ts` 单一仲裁源，无冲突覆盖全部离散快捷键：
 * - RTS：A 攻击移动 / P 巡逻 / G 守卫 / S 停止 / H 坚守（未选单位时 H 开关速查表）、
 *   Ctrl+1..9 记录编队、1..9 选取编队（双击 350ms 内平滑飞向编队）、Tab 切换多选单位子编队；
 * - DSP 建造：PageUp/PageDown 传送带层高、Tab 翻转传送带 L 拐角、Q 吸管吸取、
 *   X 切换拆除模式、Delete/Backspace 拆除选中或进入拆除模式；
 * - 镜头与视角：Space 平滑聚焦基地/机甲、F 平滑聚焦选中目标、M 地面↔轨道平滑切换、
 *   V 行星↔恒星系视图切换、? 快捷键速查弹窗、Ctrl+Shift+D 调试模式；
 * - Esc 分层取消的末层兜底（关闭工作台抽屉）；
 * - 建造分类 F1–F8 / 卡片 1–9 / R 旋转由 PlanetBuildBar 承接，WASD/方向键/Q-E-Z-C 持续平移由
 *   usePlanetCameraKeys 承接，互不冲突、绝不重复拦截。
 */

import { useEffect, useRef } from 'react';

import type { PlanetRuntimeView, Unit } from '@shared/types';

import { sfx } from '@/engine/audio';
import { resolvePlanetHotkey } from '@/features/planet-map/hotkey-map';
import { getBuildingList, tileContainsBuilding, type PlanetRenderView, type TilePoint } from '@/features/planet-map/model';
import {
  commandableUnitIds,
  orderEligibleUnitIds,
  pruneControlGroup,
} from '@/features/planet-map/rts-commands';
import { CONTROL_GROUP_COUNT, usePlanetViewStore } from '@/features/planet-map/store';
import type { PlanetInteractions } from '@/features/planet-map/use-planet-interactions';
import { useSessionSnapshot } from '@/hooks/use-session';

export interface UsePlanetRtsHotkeysInput {
  planet?: PlanetRenderView;
  runtime?: PlanetRuntimeView;
  /** 跨窗口累积的己方单位：单位掉出相机窗口后编队/指令仍能命中（试玩 1010 E）。 */
  knownOwnUnits?: ReadonlyMap<string, Unit>;
  /** 本玩家名下、绑定给其他发令者的机甲：编队/批量指令先剔除（契约 §3.1）。 */
  foreignMechaIds?: ReadonlySet<string>;
  interactions: PlanetInteractions;
  /** Space：平滑聚焦基地/机甲。 */
  onFocusHome?: () => void;
  /** F：平滑聚焦当前选中实体。 */
  onFocusSelected?: () => void;
  /** 双击编队 1..9：平滑飞向指定格。 */
  onFocusTile?: (tile: TilePoint) => void;
  /** M：平滑切换地面视角 ↔ 全球轨道视角。 */
  onToggleOrbitGround?: () => void;
  /** V：切换到恒星系轨道视图。 */
  onToggleSystemView?: () => void;
  /** Q（指向或选中建筑时）：触发 DSP 吸管。 */
  onPipette?: () => void;
  /** 右侧工作台抽屉是否打开（Esc 最外层关闭抽屉）。 */
  drawerOpen?: boolean;
  onCloseDrawer?: () => void;
}

function hasBuildingAtTile(planet: PlanetRenderView, tile: TilePoint | null): boolean {
  if (!tile) return false;
  const faceSize = planet.surface?.face_size ?? planet.map_width / 3;
  return getBuildingList(planet).some((building) => tileContainsBuilding(building, tile.x, tile.y, faceSize));
}

export function usePlanetRtsHotkeys({
  planet,
  knownOwnUnits,
  foreignMechaIds,
  interactions,
  onFocusHome,
  onFocusSelected,
  onFocusTile,
  onToggleOrbitGround,
  onToggleSystemView,
  onPipette,
  drawerOpen,
  onCloseDrawer,
}: UsePlanetRtsHotkeysInput) {
  const session = useSessionSnapshot();
  const lastGroupTapRef = useRef<{ group: number; timestamp: number } | null>(null);
  const callbacksRef = useRef({
    onFocusHome,
    onFocusSelected,
    onFocusTile,
    onToggleOrbitGround,
    onToggleSystemView,
    onPipette,
    drawerOpen,
    onCloseDrawer,
  });
  callbacksRef.current = {
    onFocusHome,
    onFocusSelected,
    onFocusTile,
    onToggleOrbitGround,
    onToggleSystemView,
    onPipette,
    drawerOpen,
    onCloseDrawer,
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!planet) return;
      const store = usePlanetViewStore.getState();
      const playerId = session.playerId;
      const selection = commandableUnitIds(planet, store.selectedUnits, playerId, knownOwnUnits, foreignMechaIds);
      const eligible = orderEligibleUnitIds(planet, store.selectedUnits, playerId, knownOwnUnits, foreignMechaIds);
      const assignedControlGroups = new Set<number>();
      for (let i = 1; i <= CONTROL_GROUP_COUNT; i += 1) {
        if ((store.controlGroups[i]?.length ?? 0) > 0) assignedControlGroups.add(i);
      }

      const hasPipetteTarget = store.selected?.kind === 'building'
        || hasBuildingAtTile(planet, store.hoveredTile);
      const now = Date.now();

      const action = resolvePlanetHotkey(event, {
        interactionKind: store.interactionMode.kind,
        buildBuildingType: store.interactionMode.kind === 'build' ? store.interactionMode.buildingType : undefined,
        hasSelection: Boolean(store.selected || store.selectedUnits.length > 0 || store.selectedSquads.length > 0),
        commandableUnitCount: selection.length,
        orderEligibleUnitCount: eligible.length,
        hasPipetteTarget,
        buildBarOpen: !store.buildBarDocked,
        assignedControlGroups,
        hotkeyHelpOpen: store.hotkeyHelpOpen,
        drawerOpen: Boolean(callbacksRef.current.drawerOpen),
        lastGroupTap: lastGroupTapRef.current,
        now,
      });

      if (!action) return;

      switch (action.type) {
        case 'debug.toggle':
          store.toggleDebugMode();
          event.preventDefault();
          return;

        case 'build.adjustElevation':
          store.adjustBuildElevation(action.delta);
          sfx.uiClick();
          event.preventDefault();
          return;

        case 'belt.flipCorner':
          store.toggleBeltCornerFlip();
          sfx.buildRotate();
          event.preventDefault();
          return;

        case 'rts.assignGroup':
          if (action.group <= CONTROL_GROUP_COUNT) {
            store.setControlGroup(action.group, selection);
            if (selection.length > 0) sfx.unitAck();
            event.preventDefault();
          }
          return;

        case 'rts.selectGroup':
        case 'rts.focusGroup': {
          const group = store.controlGroups[action.group];
          if (group && group.length > 0) {
            const ids = pruneControlGroup(planet, playerId, group);
            if (ids.length > 0) {
              store.setSelectedUnits(ids);
              const first = planet.units?.[ids[0]] ?? knownOwnUnits?.get(ids[0]);
              store.setSelected(first
                ? { kind: 'unit', id: first.id, position: first.position }
                : null);
              sfx.unitSelect();
              if (action.type === 'rts.focusGroup') {
                lastGroupTapRef.current = null;
                if (first) {
                  const tile = { x: Math.round(first.position.x), y: Math.round(first.position.y) };
                  if (callbacksRef.current.onFocusTile) callbacksRef.current.onFocusTile(tile);
                  else store.requestFocus(first.position);
                }
              } else {
                lastGroupTapRef.current = { group: action.group, timestamp: now };
              }
              event.preventDefault();
            }
          }
          return;
        }

        case 'rts.orderMode':
          store.setInteractionMode({ kind: 'unit_order', order: action.order });
          if (action.order === 'attack_move') sfx.orderAttack();
          else sfx.orderMove();
          event.preventDefault();
          return;

        case 'rts.orderNow':
          interactions.orderNow(action.order);
          event.preventDefault();
          return;

        case 'rts.cycleSubgroup': {
          if (selection.length === 0) return;
          const unitLookup = (id: string) => planet.units?.[id] ?? knownOwnUnits?.get(id);
          const typeGroups: string[][] = [];
          const byType = new Map<string, string[]>();
          for (const id of selection) {
            const type = unitLookup(id)?.type ?? 'unknown';
            let bucket = byType.get(type);
            if (!bucket) {
              bucket = [];
              byType.set(type, bucket);
              typeGroups.push(bucket);
            }
            bucket.push(id);
          }
          const currentId = store.selected?.kind === 'unit' ? store.selected.id : selection[0];
          const currentTypeIdx = Math.max(0, typeGroups.findIndex((ids) => ids.includes(currentId)));
          const nextIdx = (currentTypeIdx + (action.reverse ? -1 : 1) + typeGroups.length) % typeGroups.length;
          const nextPrimaryId = typeGroups[nextIdx]?.[0] ?? selection[0];
          const primaryUnit = unitLookup(nextPrimaryId);
          if (primaryUnit) {
            store.setSelected({ kind: 'unit', id: primaryUnit.id, position: primaryUnit.position });
            sfx.unitSelect();
          }
          event.preventDefault();
          return;
        }

        case 'build.pipette':
          if (callbacksRef.current.onPipette) {
            callbacksRef.current.onPipette();
          } else if (store.hoveredTile) {
            interactions.pipetteAtTile?.(store.hoveredTile);
          } else if (store.selected?.kind === 'building') {
            interactions.pipetteAtTile?.(
              { x: Math.round(store.selected.position.x), y: Math.round(store.selected.position.y) },
              store.selected.id,
            );
          }
          event.preventDefault();
          return;

        case 'mode.toggleDemolish':
          store.toggleDemolishMode();
          sfx.uiClick();
          event.preventDefault();
          return;

        case 'demolish.selectedOrMode':
          if (store.selected?.kind === 'building') {
            const building = planet.buildings?.[store.selected.id];
            if (building && building.owner_id === playerId && interactions.demolishBatch) {
              interactions.demolishBatch([building.id]);
              store.setSelected(null);
              event.preventDefault();
              return;
            }
          }
          store.enterDemolishMode();
          sfx.uiClick();
          event.preventDefault();
          return;

        case 'camera.focusHome':
          if (callbacksRef.current.onFocusHome) {
            callbacksRef.current.onFocusHome();
          } else if (store.homeTile) {
            store.requestFocus({ x: store.homeTile.x, y: store.homeTile.y });
          }
          event.preventDefault();
          return;

        case 'camera.focusSelected':
          if (callbacksRef.current.onFocusSelected) {
            callbacksRef.current.onFocusSelected();
          } else if (store.selected?.position) {
            store.requestFocus(store.selected.position);
          } else if (store.selectedUnits.length > 0) {
            const unit = planet.units?.[store.selectedUnits[0]] ?? knownOwnUnits?.get(store.selectedUnits[0]);
            if (unit) store.requestFocus(unit.position);
          }
          event.preventDefault();
          return;

        case 'camera.toggleOrbitGround':
          callbacksRef.current.onToggleOrbitGround?.();
          event.preventDefault();
          return;

        case 'view.toggleSystem':
          callbacksRef.current.onToggleSystemView?.();
          event.preventDefault();
          return;

        case 'ui.toggleHotkeyHelp':
          store.toggleHotkeyHelp();
          sfx.uiClick();
          event.preventDefault();
          return;

        case 'cancel.cheatsheet':
          if (!event.defaultPrevented && store.hotkeyHelpOpen) {
            store.setHotkeyHelpOpen(false);
            event.preventDefault();
          }
          return;

        case 'cancel.drawer':
          if (!event.defaultPrevented && callbacksRef.current.drawerOpen) {
            callbacksRef.current.onCloseDrawer?.();
            event.preventDefault();
          }
          return;

        // 以下交由专用处理器（PlanetBuildBar / PlanetMapThree / usePlanetCameraKeys），不重复拦截。
        case 'build.selectCategory':
        case 'build.selectCard':
        case 'build.rotate':
        case 'camera.pan':
        case 'camera.yaw':
        case 'camera.zoom':
        case 'cancel.drag':
        case 'cancel.mode':
        case 'cancel.selection':
        default:
          return;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [foreignMechaIds, interactions, knownOwnUnits, planet, session.playerId]);
}

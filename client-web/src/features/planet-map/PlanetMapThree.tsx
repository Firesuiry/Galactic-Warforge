import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { Bug, Crosshair, Globe2, House, Layers, Minus, Plus, Settings2 } from 'lucide-react';
import { useShallow } from 'zustand/react/shallow';
import type { AlertEntry, CatalogView, ItemInventory, CombatSquad, FogMapView, PlanetNetworksView, PlanetOverviewView, PlanetRuntimeView, PlanetSceneView, WarTheaterView } from '@shared/types';
import type { PlanetMapCapture, PlanetThreeViewportSnapshot } from './planet-map-capture';
import { getFogState, getBuildingCatalogEntry, getBuildingDisplayName, getBuildingFootprint, isTileUncharted, resolveHomeTile, resolveSelectionAtTile, tileContainsBuilding, toTilePoint, type PlanetRenderView, type TilePoint } from './model';
import { evaluateBeltPath, isCardinalDirection, planBeltLPath, resolveBeltStartElevation, type BeltElevationPlacement } from './belt-stroke';
import { DEFAULT_BELT_DIRECTION, isConveyorBeltBuilding, nextBeltDirection, prevBeltDirection } from './build-workflow';
import { planChainBuild, type ChainBuildPlan } from './chain-build';
import { ROTATION_FACING, rotationTurns } from './logistics-direction';
import { isOptimisticallyDemolished, useOptimisticActionsStore } from './optimistic-actions';
import { exceedsDragThreshold } from './pointer-press';
import { orderEligibleUnitIds, sameTypeOwnUnitsInView } from './rts-commands';
import { inspectSorterStartTile, isSorterType, solveSorterDrag, type SorterDragSolution } from './sorter-drag';
import { usePlanetViewStore } from './store';
import { PlanetLegionLayer } from './PlanetLegionLayer';
import { legionAliveMemberIds } from './legion-model';
import { PlanetSquadLayer } from './PlanetSquadLayer';
import { PlanetTheaterLayer } from './PlanetTheaterLayer';
import { useProjectionFrame } from './use-projection-frame';
import { PlanetThreeScene, type PickMeta } from './planet-three-scene';
import { theaterZoneColor, theaterZoneFromDragRect, type TheaterZoneGeometry } from './squad-commands';
import { describePickNotice, offscreenPickNotice, PICK_MISS_NOTICE, type PickNotice } from './pick-feedback';
import { bindSceneMethods, buildPlanetThreeStatus, cameraZoomLabel, isTypingTarget, readPlanetThreeCameraState, sceneLayerVisibility, toPagePoint, unitsInScreenRect, zoomFactorForKey, type DragModifiers } from './planet-three-status';
import { projectTheaterZoneRing, theaterZoneContainsTile } from './planet-three-zone-ring';
import { PlanetHoverTip } from './PlanetHoverTip';
import { useHudRailTop } from './use-hud-rail-top';
import { describeHover } from './hover-info';
import { usePlanetCameraKeys } from './use-planet-camera-keys';
import { useMechaDriveKeys, type MechaDriveAxis } from './use-mecha-drive-keys';
import type { SurfaceDirection } from '@shared/surface';
import type { BuildBatchItem } from './use-planet-interactions';
import {
  PLANET_RENDER_QUALITIES,
  PLANET_RENDER_QUALITY_META,
  readPlanetRenderQuality,
  setPlanetRenderQuality,
  subscribePlanetRenderQuality,
  type PlanetRenderQuality,
} from './three/render-quality';
import { MAX_CAMERA_TILT } from './three/camera-motion';
import type { DemolishTarget, PathGhostItem } from './three/vfx/build-ghost-holo';
import { reportLocalPreflightBlock } from '@/features/planet-commands/local-preflight';
import { sfx } from '@/engine/audio';
import { buildComboAudio } from '@/features/audio/build-sfx';
import { subscribeBattleEvents } from '@/engine/battle-events';
import { useSessionSnapshot } from '@/hooks/use-session';
import { exposeTestHook } from '@/test-hooks';

/** 点选落空提示的停留时长（ms）：一次点击的回执，不是常驻状态。 */
const PICK_NOTICE_TTL_MS = 2400;

/** 供 PlanetPage 快捷键与小地图漫游调用的 3D 场景平滑相机句柄。 */
export interface PlanetThreeSceneHandle {
  focusSmooth: (tile: TilePoint, close?: boolean, options?: { preserveAltitude?: boolean }) => void;
  orbitSmooth: () => void;
  toggleOrbitGroundSmooth: () => void;
  zoomSmooth: (factor: number) => void;
  projectTileToScreen: (tile: TilePoint) => { x: number; y: number; visible: boolean } | null;
  /** Space 切换机甲步行/飞行模式，返回切换后的飞行状态。 */
  toggleMechaFlight?: (unitId: string) => boolean;
}

/** 拖拽建造/拆除期间推送给 BuildPlacementHint 光标胶囊的实时摘要。 */
export interface BuildDragHudHint {
  beltSegmentCount?: number;
  beltTotalCost?: string;
  cornerFlipHint?: string;
  chainCount?: number;
  sorterHint?: string;
  demolishLabel?: string;
}

interface Props {
  planet: PlanetRenderView;
  /** 当前玩家默认机甲（executor）的 unit id：WASD 按屏幕朝向驱动它行动。 */
  mechaId?: string;
  /** 下达机甲移动指令（由 PlanetPage 接 interactions；WASD 连续操控节流同步时走静默通道）。 */
  onDriveMecha?: (target: { direction?: SurfaceDirection; position: TilePoint; silent?: boolean }) => void;
  catalog?: CatalogView;
  inventory?: ItemInventory;
  /** 发令者未绑定机甲：建造预览标红并给原因（不把「没有背包」当缺料）。 */
  mechaUnbound?: boolean;
  /** 服务端当前仍成立的产线告警：`belt_blocked` 指向带格，画红色短杠（试玩 1016 B1）。 */
  alerts?: AlertEntry[];
  fog?: FogMapView | PlanetSceneView;
  overview?: PlanetOverviewView;
  networks?: PlanetNetworksView;
  runtime?: PlanetRuntimeView;
  /** 服务端每秒 tick 速率（来自 /games/current max_tick_rate，驱动本地平滑预测速度）。 */
  tickRate?: number;
  theaters?: WarTheaterView[];
  onCanvasReady?: (capture: PlanetMapCapture | null) => void;
  /** 建造/拆除/指令点击；拖拽铺带或分拣器一笔连接时带上 direction/elevation/rotation/buildingId。 */
  onInteractTile?: (
    tile: TilePoint,
    placement?: { direction?: 'north' | 'east' | 'south' | 'west'; elevation?: number; rotation?: 0 | 90 | 180 | 270; buildingId?: string },
  ) => void;
  /** 批量建造回调（传送带 L 路径 / Shift+拖拽链建）：单次 POST /commands。 */
  onBuildBatch?: (items: readonly BuildBatchItem[], options?: { label?: string; buildingType?: string }) => void;
  /** 批量拆除回调（拆除模式框选批量拆除）：单次 POST /commands。 */
  onDemolishBatch?: (buildingIds: readonly string[]) => number;
  /** 中键单击吸管回调。 */
  onPipette?: (tile: TilePoint, buildingId?: string) => boolean;
  /** 实时相机状态变化回调（驱动小地图实时准星与视野椭圆）。 */
  onCameraChange?: (state: { lookAt: TilePoint | null; fovRadius: number; altitude: number }) => void;
  /** 拖拽建造/拆除实时光标 HUD 摘要回调。 */
  onDragHintChange?: (hint: BuildDragHudHint | null) => void;
  /** 暴露平滑相机控制句柄给 PlanetPage（Space/F/M/小地图漫游/浮字投影）。 */
  sceneHandleRef?: MutableRefObject<PlanetThreeSceneHandle | null>;
  /** inspect 模式右键情境指令（有批量命令下达时返回 true）。 */
  onContextTile?: (tile: TilePoint) => boolean;
  /** C4 / R20-A ③：theater_zone 模式拖拽矩形松手 → 战区圆几何（圆心+半径）。 */
  onDefineZone?: (zone: TheaterZoneGeometry) => void;
  /** 打开右侧抽屉的「选中对象」页签（与 2D 工具条的同一入口）。 */
  onSelectEntity?: () => void;
  /** 图层与视角浮层的内容（由 PlanetPage 复用 PlanetLayerPanel：与 2D 同一份勾选项）。 */
  layerPanel?: ReactNode;
  /** 战区划定控件（PlanetTheaterControls）。 */
  theaterControls?: ReactNode;
  /** 黑雾是否对当前玩家敌对（summary 玩家 dark_fog.hostile）。 */
  darkFogHostile?: boolean;
  /** 深链 `?tilt=`（R20-A ⑥）：初始俯仰；后续仍由「视角设置」滑杆控制。 */
  initialTilt?: number;
  /** 深链 `?zoom=`（R20-A ⑥）：初始相机高度；scene 有 `getCameraState` 时按相对倍率落到该高度。 */
  initialZoom?: number;
}

export function PlanetMapThree(props: Props) {
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<PlanetThreeScene | null>(null);
  const latest = useRef(props);
  latest.current = props;
  const session = useSessionSnapshot();
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [tilt, setTilt] = useState(() => Math.min(MAX_CAMERA_TILT, Math.max(0, props.initialTilt ?? 0.65)));
  const tiltRef = useRef(tilt);
  tiltRef.current = tilt;
  const [isDraggingCamera, setIsDraggingCamera] = useState(false);
  /** 深链 `?zoom=` 的绝对高度：首次聚焦后重新落回该高度（分享链接的视角优先）。 */
  const initialZoomRef = useRef(props.initialZoom);
  initialZoomRef.current = props.initialZoom;
  /** 最近一次读到的相机高度（R20-A ⑥）：场景就绪前为 null，状态行省略缩放档。 */
  const [cameraAltitude, setCameraAltitude] = useState<number | null>(null);
  const [quality, setQuality] = useState<PlanetRenderQuality>(readPlanetRenderQuality);
  useEffect(() => subscribePlanetRenderQuality(setQuality), []);
  const [fogNotice, setFogNotice] = useState<TilePoint | null>(null);
  const [pickNotice, setPickNotice] = useState<PickNotice | null>(null);
  const [centerUncharted, setCenterUncharted] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [layersOpen, setLayersOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const layersRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  useHudRailTop(railRef, [props.layerPanel, props.onSelectEntity]);

  // 1. DSP 正交 L 形传送带拖拽（支持 Tab 翻转拐角、磁吸端点、PageUp/PageDown 实时升降层高与单次批量下单）。
  const beltDrag = useRef<{
    startTile: TilePoint;
    endTile: TilePoint;
    path: BeltElevationPlacement[];
    startElevation: number;
    hasMoved: boolean;
    snappedStart?: boolean;
  } | null>(null);

  // 2. DSP 分拣器连接（同时支持「按住源→拖向目标松手」与「点击源→点击目标」两步连接）。
  const sorterDrag = useRef<{
    startTile: TilePoint;
    endTile: TilePoint;
    moved: boolean;
    lockedStart?: boolean;
    solution: SorterDragSolution | null;
  } | null>(null);

  // 3. DSP Shift+拖拽 直线智能连建（自动占地/电杆无线连距，单次批量下单）。
  const chainDrag = useRef<{
    anchorTile: TilePoint;
    endTile: TilePoint;
    plan: ChainBuildPlan;
    lastCount: number;
  } | null>(null);

  // 4. DSP 拆除模式（X）框选批量拆除。
  const demolishDrag = useRef<{
    startX: number;
    startY: number;
    active: boolean;
    buildingIds: string[];
  } | null>(null);

  const marqueeRef = useRef<{ startX: number; startY: number; active: boolean } | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<{ x0: number; y0: number; x1: number; y1: number; tone?: 'demolish' } | null>(null);
  const zoneDragRef = useRef<{
    startX: number; startY: number; active: boolean;
    startTile: TilePoint | null; endTile: TilePoint | null;
    geometry: TheaterZoneGeometry | null;
  } | null>(null);
  const [zoneDragGeometry, setZoneDragGeometry] = useState<{ x: number; y: number; radius: number } | null>(null);

  const {
    selected,
    selectedUnits,
    selectedSquads,
    hoveredTile,
    interactionMode,
    layers,
    focusRequest,
    debugMode,
    debugOpen,
    beltCornerFlip,
  } = usePlanetViewStore(useShallow(s => ({
    selected: s.selected,
    selectedUnits: s.selectedUnits,
    selectedSquads: s.selectedSquads,
    hoveredTile: s.hoveredTile,
    interactionMode: s.interactionMode,
    layers: s.layers,
    focusRequest: s.focusRequest,
    debugMode: s.debugMode,
    debugOpen: s.debugOpen,
    beltCornerFlip: s.beltCornerFlip,
  })));

  const { optimisticBuilds, optimisticDemolishes } = useOptimisticActionsStore(useShallow(s => ({
    optimisticBuilds: s.optimisticBuilds,
    optimisticDemolishes: s.optimisticDemolishes,
  })));

  // 服务端 planet / runtime 更新时自动对账清除已落地的乐观条目。
  useEffect(() => {
    useOptimisticActionsStore.getState().reconcile({ planet: props.planet, runtime: props.runtime });
  }, [props.planet, props.runtime]);

  // 将乐观队列同步到 3D 场景（t=0ms 落位动画、拒单故障消散、拆除即时消隐）。
  useEffect(() => {
    if (!ready) return;
    scene.current?.syncOptimisticActions?.(optimisticBuilds, optimisticDemolishes);
  }, [ready, optimisticBuilds, optimisticDemolishes]);

  // 存在未结算乐观条目时定期清理过期 TTL 与故障消散条目。
  useEffect(() => {
    if (optimisticBuilds.length === 0 && optimisticDemolishes.length === 0) return undefined;
    const timer = window.setInterval(() => {
      useOptimisticActionsStore.getState().pruneExpired();
    }, 500);
    return () => window.clearInterval(timer);
  }, [optimisticBuilds.length, optimisticDemolishes.length]);

  const replanBeltDrag = useCallback((drag: NonNullable<typeof beltDrag.current>, playStepAudio: boolean) => {
    const current = latest.current;
    const store = usePlanetViewStore.getState();
    const mode = store.interactionMode;
    const buildingType = mode.kind === 'build' ? mode.buildingType : 'conveyor_belt_mk1';
    const targetElevation = mode.kind === 'build' ? (mode.elevation ?? 0) : 0;
    const modeDirection = mode.kind === 'build' ? mode.direction : undefined;
    const fallbackDirection = isCardinalDirection(modeDirection) ? modeDirection : DEFAULT_BELT_DIRECTION;
    const prevLength = drag.path.length;

    const plan = planBeltLPath({
      startTile: drag.startTile,
      endTile: drag.endTile,
      faceSize: current.planet.surface.face_size,
      buildings: Object.values(current.planet.buildings ?? {}),
      playerId: session.playerId,
      startElevation: drag.startElevation,
      targetElevation,
      cornerFlip: store.beltCornerFlip,
      fallbackDirection,
    });
    const placements = plan.placements;
    drag.snappedStart = Boolean(plan.startSnap);
    drag.path = placements;
    if (playStepAudio && placements.length > prevLength) {
      buildComboAudio.playBeltStep();
    }

    const evaluation = evaluateBeltPath({
      placements,
      buildingType,
      planet: current.planet,
      catalog: current.catalog,
      playerId: session.playerId,
      inventory: current.inventory,
      runtime: current.runtime,
      mechaUnbound: current.mechaUnbound,
    });
    scene.current?.setBeltDragPath(placements);
    scene.current?.setPathPreview?.(
      evaluation.tiles.map<PathGhostItem>((item) => ({
        buildingType,
        tile: item.placement.tile,
        footprint: { width: 1, height: 1 },
        direction: item.placement.direction,
        elevation: item.placement.elevation,
        valid: item.valid,
      })),
    );
    current.onDragHintChange?.({
      beltSegmentCount: evaluation.totalCount,
      beltTotalCost: evaluation.costSummary || undefined,
      cornerFlipHint: store.beltCornerFlip ? '先竖后横' : '先横后竖',
    });

    const tail = placements.at(-1);
    if (tail && mode.kind === 'build' && drag.hasMoved && mode.direction !== tail.direction) {
      store.setInteractionMode({ ...mode, direction: tail.direction });
    }
    return placements;
  }, [session.playerId]);

  // 拖拽中按 PageUp/PageDown 改层高或按 Tab 翻转 L 拐角：无需移动鼠标即刻刷新 3D 预览。
  const buildHeight = interactionMode.kind === 'build' ? (interactionMode.elevation ?? 0) : 0;
  useEffect(() => {
    const drag = beltDrag.current;
    if (!drag) return;
    replanBeltDrag(drag, false);
  }, [buildHeight, beltCornerFlip, replanBeltDrag]);

  // 悬停遥测卡片：透传 networks 显示供电/配方/库存/矿种/操作提示。
  const hoverInfo = useMemo(() => (
    hoveredTile && interactionMode.kind !== 'build' && interactionMode.kind !== 'demolish'
      ? describeHover({
        planet: props.planet,
        runtime: props.runtime,
        networks: props.networks,
        catalog: props.catalog,
        playerId: session.playerId,
        darkFogHostile: props.darkFogHostile ?? false,
      }, hoveredTile)
      : null
  ), [hoveredTile, interactionMode.kind, props.planet, props.runtime, props.networks, props.catalog, props.darkFogHostile, session.playerId]);

  // AAA 键盘持续相机控制（WASD / Arrows / Q-E-Z-C / Shift）。
  const orderEligibleCount = useMemo(
    () => orderEligibleUnitIds(props.planet, selectedUnits, session.playerId).length,
    [props.planet, selectedUnits, session.playerId],
  );
  const hasPipetteTarget = useMemo(() => {
    if (!hoveredTile) return false;
    const faceSize = props.planet.surface?.face_size ?? props.planet.map_width / 3;
    return Object.values(props.planet.buildings ?? {}).some((b) => tileContainsBuilding(b, hoveredTile.x, hoveredTile.y, faceSize));
  }, [hoveredTile, props.planet]);

  const isPipetteTargetLive = useCallback(() => {
    const hovered = usePlanetViewStore.getState().hoveredTile;
    if (!hovered) return false;
    const planet = latest.current.planet;
    const faceSize = planet.surface?.face_size ?? planet.map_width / 3;
    return Object.values(planet.buildings ?? {}).some((b) => tileContainsBuilding(b, hovered.x, hovered.y, faceSize));
  }, []);

  usePlanetCameraKeys({
    enabled: ready,
    orderEligibleUnitCount: orderEligibleCount,
    hasPipetteTarget,
    isPipetteTarget: isPipetteTargetLive,
    onAxisChange: useCallback((input) => {
      scene.current?.setCameraKeyInput?.(input);
    }, []),
    onClear: useCallback(() => {
      scene.current?.clearCameraKeyInputs?.();
    }, []),
  });

  // WASD 0 延迟连续操控机甲（戴森球手感）：实时推送屏幕方向轴给 3D 运动引擎，
  // 由引擎 60fps 推进步行/飞行并节流回传目标格静默同步服务端。
  useMechaDriveKeys({
    enabled: ready,
    mechaId: props.mechaId,
    onAxisChange: useCallback((axis: MechaDriveAxis) => {
      const mechaId = latest.current.mechaId;
      if (!mechaId) return;
      scene.current?.setMechaDriveAxis?.(mechaId, axis);
    }, []),
  });

  const root = useRef<HTMLDivElement>(null);
  const lastRightDragCancelAt = useRef(-Infinity);
  const viewportReader = useRef<(() => PlanetThreeViewportSnapshot) | null>(null);

  function capturePointer(element: Element, pointerId: number) {
    try { element.setPointerCapture(pointerId); } catch { /* 合成指针没有活动 pointer 时忽略。 */ }
  }
  function releasePointer(element: Element, pointerId: number) {
    try { if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId); } catch { /* 同上。 */ }
  }
  const projectTile = useCallback((tile: { x: number; y: number }) => {
    return scene.current?.project({ x: Math.round(tile.x), y: Math.round(tile.y) }) ?? null;
  }, []);
  const projectTileExact = useCallback((tile: { x: number; y: number }) => {
    return scene.current?.project(tile) ?? null;
  }, []);

  function handleSelectSquad(squad: CombatSquad, additive: boolean) {
    const store = usePlanetViewStore.getState();
    if (squad.owner_id !== session.playerId) {
      store.setSelectedSquads([]);
      store.setSelected({ kind: 'squad', id: squad.id, position: squad.position });
      return;
    }
    if (additive) {
      const next = selectedSquads.includes(squad.id)
        ? selectedSquads.filter((id) => id !== squad.id)
        : [...selectedSquads, squad.id];
      store.setSelectedSquads(next);
      const remaining = next.length === 1
        ? props.runtime?.combat_squads?.find((candidate) => candidate.id === next[0])
        : undefined;
      store.setSelected(remaining ? { kind: 'squad', id: remaining.id, position: remaining.position } : null);
      return;
    }
    store.setSelectedSquads([squad.id]);
    store.setSelected({ kind: 'squad', id: squad.id, position: squad.position });
  }

  /** 放弃所有进行中的建造/拆除/战区/框选拖拽预览。 */
  const cancelBeltDrag = useCallback(() => {
    beltDrag.current = null;
    scene.current?.setBeltDragPath(null);
    scene.current?.setPathPreview?.(null);
    latest.current.onDragHintChange?.(null);
    buildComboAudio.resetCombo();
  }, []);

  const cancelSorterDrag = useCallback(() => {
    sorterDrag.current = null;
    scene.current?.setSorterDragArc?.(null);
    latest.current.onDragHintChange?.(null);
  }, []);

  const cancelChainDrag = useCallback(() => {
    chainDrag.current = null;
    scene.current?.setPathPreview?.(null);
    latest.current.onDragHintChange?.(null);
    buildComboAudio.resetCombo();
  }, []);

  const cancelDemolishDrag = useCallback(() => {
    demolishDrag.current = null;
    scene.current?.setDemolishHighlights?.(null);
    setMarqueeRect(null);
    latest.current.onDragHintChange?.(null);
  }, []);

  const cancelZoneDrag = useCallback(() => {
    zoneDragRef.current = null;
    setZoneDragGeometry(null);
  }, []);

  const cancelAllDrags = useCallback((): boolean => {
    const hadAny = Boolean(
      beltDrag.current || sorterDrag.current || chainDrag.current || demolishDrag.current || zoneDragRef.current || marqueeRef.current,
    );
    if (beltDrag.current) cancelBeltDrag();
    if (sorterDrag.current) cancelSorterDrag();
    if (chainDrag.current) cancelChainDrag();
    if (demolishDrag.current) cancelDemolishDrag();
    if (zoneDragRef.current) cancelZoneDrag();
    if (marqueeRef.current) {
      marqueeRef.current = null;
      setMarqueeRect(null);
      scene.current?.setMarqueeUnitIds?.([]);
    }
    return hadAny;
  }, [cancelBeltDrag, cancelChainDrag, cancelDemolishDrag, cancelSorterDrag, cancelZoneDrag]);

  /** 干净右键单击或合成 contextmenu 共用的情境动作：依次取消拖拽 → 退出非勘查模式 → 下达 RTS 情境指令。 */
  const handleContextAction = useCallback((tile: TilePoint | null) => {
    if (cancelAllDrags()) return;
    const store = usePlanetViewStore.getState();
    if (store.interactionMode.kind !== 'inspect') {
      store.exitInteractionMode();
      return;
    }
    if (tile) latest.current.onContextTile?.(tile);
  }, [cancelAllDrags]);
  const handleContextActionRef = useRef(handleContextAction);
  handleContextActionRef.current = handleContextAction;

  // 原生非 passive 捕获阶段滚轮监听：Alt+滚轮旋转建造朝向且不缩放镜头，避免 React 被动监听 console.error。
  useEffect(() => {
    const el = root.current;
    if (!el) return undefined;
    const onAltWheel = (event: WheelEvent) => {
      if (!event.altKey) return;
      const store = usePlanetViewStore.getState();
      const mode = store.interactionMode;
      if (mode.kind !== 'build') return;
      event.preventDefault();
      event.stopPropagation();
      if (isConveyorBeltBuilding(mode.buildingType)) {
        store.setInteractionMode({
          ...mode,
          direction: event.deltaY < 0 ? nextBeltDirection(mode.direction) : prevBeltDirection(mode.direction),
        });
      } else {
        const delta = event.deltaY < 0 ? 90 : 270;
        store.setInteractionMode({ ...mode, rotation: (((mode.rotation ?? 0) + delta) % 360) as 0 | 90 | 180 | 270 });
      }
      sfx.buildRotate();
    };
    el.addEventListener('wheel', onAltWheel, { passive: false, capture: true });
    return () => el.removeEventListener('wheel', onAltWheel, { capture: true });
  }, []);

  useEffect(() => {
    const cancelInteraction = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // 战区拖拽中按 Esc：清预览并同时退出战区模式（既有 R20-A ③ 契约）。
      const hadZoneDrag = Boolean(zoneDragRef.current);
      if (hadZoneDrag) cancelZoneDrag();
      // 严格分层 Esc：1. 活跃建造/拆除/框选拖拽 → 2. 建造/拆除/指令模式 → 3. 选中项（4. 速查表/5. 抽屉由上层处理）。
      if (!hadZoneDrag && cancelAllDrags()) {
        event.preventDefault();
        return;
      }
      const store = usePlanetViewStore.getState();
      if (store.interactionMode.kind !== 'inspect') {
        store.exitInteractionMode();
        event.preventDefault();
        return;
      }
      if (store.selectedUnits.length > 0 || store.selected || store.selectedSquads.length > 0) {
        store.setSelectedUnits([]);
        store.setSelectedSquads([]);
        store.setSelected(null);
        event.preventDefault();
      }
    };
    window.addEventListener('keydown', cancelInteraction);
    return () => window.removeEventListener('keydown', cancelInteraction);
  }, [cancelAllDrags]);

  // 缩放快捷键（+/-）：走场景 zoomSmooth（以画面中心为锚）。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target)) return;
      const factor = zoomFactorForKey(event.key, event);
      if (factor !== null) scene.current?.zoomSmooth(factor);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const activeBuildType = interactionMode.kind === 'build' ? interactionMode.buildingType : '';
  useEffect(() => {
    if (interactionMode.kind !== 'theater_zone') cancelZoneDrag();
    if (interactionMode.kind !== 'demolish') cancelDemolishDrag();
    if (interactionMode.kind !== 'build') {
      if (beltDrag.current) cancelBeltDrag();
      if (sorterDrag.current) cancelSorterDrag();
      if (chainDrag.current) cancelChainDrag();
    } else if (!isSorterType(activeBuildType) && sorterDrag.current) {
      cancelSorterDrag();
    }
  }, [interactionMode.kind, activeBuildType, cancelBeltDrag, cancelChainDrag, cancelDemolishDrag, cancelSorterDrag, cancelZoneDrag]);

  useEffect(() => {
    const onBlur = () => {
      cancelAllDrags();
    };
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [cancelAllDrags]);

  useEffect(() => {
    if (!ready) return undefined;
    const timer = window.setInterval(() => {
      if (document.hidden || !scene.current) return;
      setCameraAltitude(previous => {
        const next = readPlanetThreeCameraState(scene.current!).altitude;
        return previous === next ? previous : next;
      });
    }, 250);
    return () => window.clearInterval(timer);
  }, [ready]);

  /** 多选落库：单选时同步 selected，多选/清空时 selected 置空（与 2D 一致）。 */
  function applyUnitSelection(ids: string[]) {
    const store = usePlanetViewStore.getState();
    store.setSelectedUnits(ids);
    if (ids.length === 1) {
      const unit = latest.current.planet.units?.[ids[0]];
      store.setSelected(unit ? { kind: 'unit', id: unit.id, position: unit.position } : null);
    } else {
      store.setSelected(null);
    }
    if (ids.length > 0) sfx.unitSelect();
  }

  useEffect(() => {
    if (!pickNotice) return undefined;
    const timer = window.setTimeout(() => setPickNotice(null), PICK_NOTICE_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [pickNotice]);

  useEffect(() => {
    if (!host.current) return;
    let renderer: PlanetThreeScene;
    try {
      renderer = new PlanetThreeScene(host.current, (tile, meta: PickMeta) => {
        const current = latest.current;
        const store = usePlanetViewStore.getState();
        const fog = current.fog;
        const kind = store.interactionMode.kind;
        if (kind === 'inspect' && meta.buildingId) {
          const building = current.planet.buildings?.[meta.buildingId];
          store.setSelected({ kind: 'building', id: meta.buildingId, position: building?.position ?? { ...tile, z: 0 } });
          store.setSelectedUnits([]);
          store.setSelectedSquads([]);
          setFogNotice(null);
          setPickNotice(meta.offscreen ? offscreenPickNotice(tile) : null);
          return;
        }
        setPickNotice(meta.offscreen ? offscreenPickNotice(tile) : null);
        if (kind === 'demolish') {
          setFogNotice(null);
          current.onInteractTile?.(tile, meta.buildingId ? { buildingId: meta.buildingId } : undefined);
          return;
        }
        if (kind === 'build' && fog && !getFogState(fog, tile.x, tile.y).visible) {
          setFogNotice(null);
          current.onInteractTile?.(tile);
          return;
        }
        if (kind === 'inspect' && fog && !getFogState(fog, tile.x, tile.y).visible) {
          const hidden = resolveSelectionAtTile(current.planet, tile.x, tile.y);
          if (hidden && hidden.kind !== 'tile') {
            store.setSelected(hidden);
            store.setSelectedUnits(hidden.kind === 'unit' ? [hidden.id] : []);
            store.setSelectedSquads([]);
            if (hidden.kind === 'unit') sfx.unitSelect();
            setFogNotice(null);
            return;
          }
          store.setSelected(null);
          store.setSelectedUnits([]);
          store.setSelectedSquads([]);
          setFogNotice(tile);
          return;
        }
        setFogNotice(null);
        if (store.interactionMode.kind !== 'inspect') current.onInteractTile?.(tile);
        else {
          const selection = resolveSelectionAtTile(current.planet, tile.x, tile.y, store.selected)
            ?? { kind: 'tile', position: { ...tile, z: 0 } } as const;
          store.setSelected(selection);
          store.setSelectedUnits(selection.kind === 'unit' ? [selection.id] : []);
          store.setSelectedSquads([]);
          if (selection.kind === 'unit') sfx.unitSelect();
        }
      }, tile => {
        usePlanetViewStore.getState().setHoveredTile(tile);
        if (tile) {
          const kind = usePlanetViewStore.getState().interactionMode.kind;
          if (kind === 'build' || kind === 'demolish') {
            buildComboAudio.playHoverTick();
          }
        }
      }, () => setPickNotice(PICK_MISS_NOTICE));
    } catch {
      setError('无法启动 3D 画面，请启用浏览器硬件加速后重试。');
      return;
    }
    scene.current = renderer;
    renderer.setOnCameraChange?.((state) => {
      latest.current.onCameraChange?.(state);
    });
    renderer.setOnTiltChange?.((nextBaseTilt) => {
      setTilt(nextBaseTilt);
    });
    renderer.setOnDragStateChange?.((dragging) => {
      setIsDraggingCamera(dragging);
    });
    renderer.setOnMiddleClick?.((tile, buildingId) => {
      latest.current.onPipette?.(tile, buildingId);
    });
    renderer.setOnContextClick?.((tile) => {
      handleContextActionRef.current(tile);
    });
    renderer.setOnMechaSyncTarget?.((_unitId, tile) => {
      latest.current.onDriveMecha?.({ position: tile, silent: true });
    });
    if (latest.current.sceneHandleRef) {
      latest.current.sceneHandleRef.current = {
        focusSmooth: (tile, close = true, options) => renderer.focusSmooth(tile, close, options),
        orbitSmooth: () => renderer.orbitSmooth(),
        toggleOrbitGroundSmooth: () => renderer.toggleOrbitGroundSmooth?.(),
        zoomSmooth: (factor) => renderer.zoomSmooth(factor),
        projectTileToScreen: (tile) => renderer.projectTileToScreen?.(tile) ?? renderer.project(tile),
        toggleMechaFlight: (unitId) => renderer.toggleMechaFlight?.(unitId) ?? false,
      };
    }
    setReady(true);
    const readViewport = (): PlanetThreeViewportSnapshot => {
      const state = readPlanetThreeCameraState(renderer);
      return {
        center: state.center,
        altitude: state.altitude,
        tilt: state.tilt,
        width: host.current?.clientWidth ?? 0,
        height: host.current?.clientHeight ?? 0,
      };
    };
    viewportReader.current = readViewport;
    if (typeof props.initialZoom === 'number' && Number.isFinite(props.initialZoom) && props.initialZoom > 0) {
      renderer.setAltitude(props.initialZoom);
    }
    const exposeHook = exposeTestHook();
    if (exposeHook) installTestApi(renderer);
    const unsubscribeBattle = subscribeBattleEvents((event) => renderer.handleBattleEvent(event));
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      const tile = renderer.getCenterTile();
      if (!tile) return;
      const { planet, fog } = latest.current;
      setCenterUncharted(renderer.isGroundView() && isTileUncharted(fog, tile.x, tile.y));
      const width = Math.min(96, planet.map_width);
      const height = Math.min(96, planet.map_height);
      const next = {
        x: Math.max(0, Math.min(planet.map_width - width, Math.floor(tile.x - width / 2))),
        y: Math.max(0, Math.min(planet.map_height - height, Math.floor(tile.y - height / 2))), width, height,
      };
      const store = usePlanetViewStore.getState();
      if (Math.abs(next.x - store.sceneWindow.x) >= 24 || Math.abs(next.y - store.sceneWindow.y) >= 24
        || width !== store.sceneWindow.width || height !== store.sceneWindow.height) store.setSceneWindow(next);
    }, 500);
    return () => {
      clearInterval(timer);
      viewportReader.current = null;
      if (latest.current.sceneHandleRef) latest.current.sceneHandleRef.current = null;
      unsubscribeBattle();
      renderer.destroy();
      scene.current = null;
      latest.current.onCanvasReady?.(null);
      if (exposeHook) delete (window as unknown as { __planetThree?: unknown }).__planetThree;
    };
  }, []);

  useEffect(() => {
    if (!ready) return;
    scene.current?.setData({ ...props, playerId: session.playerId });
  }, [ready, props.planet, props.fog, props.overview, props.catalog, props.inventory, props.mechaUnbound, props.runtime, props.tickRate, props.networks, props.darkFogHostile, props.alerts, session.playerId]);

  useEffect(() => {
    if (ready) scene.current?.setQuality(quality);
  }, [ready, quality]);

  const onCanvasReadyRef = useRef(props.onCanvasReady);
  onCanvasReadyRef.current = props.onCanvasReady;
  useEffect(() => {
    if (!ready || !scene.current || !host.current) return;
    const element = host.current;
    onCanvasReadyRef.current?.({
      get clientWidth() { return element.clientWidth; },
      get clientHeight() { return element.clientHeight; },
      captureScreenshot: () => scene.current?.capture() ?? null,
      getViewport: () => viewportReader.current?.() ?? null,
      projectTile: (tile) => scene.current?.project(tile) ?? null,
    });
  }, [ready]);

  useEffect(() => {
    scene.current?.setInteraction({ selected, selectedUnits, hoveredTile, interactionMode, layers: sceneLayerVisibility(layers) });
  }, [ready, selected, selectedUnits, hoveredTile, interactionMode, layers]);

  const initiallyFocused = useRef(false);
  useEffect(() => {
    if (!ready || !focusRequest) return;
    const initial = !initiallyFocused.current;
    if (initial) {
      scene.current?.focus(focusRequest.position, true);
    } else {
      // 小地图点击 / 告警跳转 / 生产规划跳转统一平滑飞行，消除硬切瞬移。
      scene.current?.focusSmooth(focusRequest.position, true);
    }
    initiallyFocused.current = true;
    usePlanetViewStore.getState().consumeFocusRequest(focusRequest.nonce);
    if (initial && initialZoomRef.current !== undefined) scene.current?.setAltitude(initialZoomRef.current);
  }, [ready, focusRequest]);

  useEffect(() => {
    if (!settingsOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (!settingsRef.current?.contains(event.target as Node)) setSettingsOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [settingsOpen]);

  useEffect(() => {
    if (!layersOpen) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (!layersRef.current?.contains(event.target as Node)) setLayersOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [layersOpen]);

  const home = () => {
    const tile = usePlanetViewStore.getState().homeTile ?? resolveHomeTile(props.planet, session.playerId);
    if (tile) scene.current?.focusSmooth(tile);
  };

  /** 计算屏幕矩形内包含的己方单位 ID（用于框选实时高亮与松手选中）。 */
  function projectUnitsInRect(rect: { minX: number; maxX: number; minY: number; maxY: number }): string[] {
    const hostRect = host.current?.getBoundingClientRect();
    if (!hostRect || !scene.current) return [];
    const projectedUnits = Object.values(latest.current.planet.units ?? {})
      .filter(unit => unit.owner_id === session.playerId)
      .map(unit => {
        const projected = scene.current?.project({ x: Math.round(unit.position.x), y: Math.round(unit.position.y) });
        return {
          id: unit.id,
          ownerId: unit.owner_id,
          screen: projected?.visible ? { x: hostRect.left + projected.x, y: hostRect.top + projected.y } : null,
        };
      });
    return unitsInScreenRect(projectedUnits, rect);
  }

  /** 计算屏幕矩形内包含的己方建筑（用于 X 拆除模式批量框选）。 */
  function projectOwnBuildingsInRect(rect: { minX: number; maxX: number; minY: number; maxY: number }): DemolishTarget[] {
    const hostRect = host.current?.getBoundingClientRect();
    if (!hostRect || !scene.current) return [];
    const demolishes = useOptimisticActionsStore.getState().optimisticDemolishes;
    const targets: DemolishTarget[] = [];
    for (const building of Object.values(latest.current.planet.buildings ?? {})) {
      if (building.owner_id !== session.playerId || isOptimisticallyDemolished(building.id, demolishes)) continue;
      const footprint = getBuildingFootprint(building);
      const origin = toTilePoint(building.position);
      const center = { x: origin.x + (footprint.width - 1) / 2, y: origin.y + (footprint.height - 1) / 2 };
      const projected = scene.current.project(center);
      if (!projected?.visible) continue;
      const sx = hostRect.left + projected.x;
      const sy = hostRect.top + projected.y;
      if (sx >= rect.minX && sx <= rect.maxX && sy >= rect.minY && sy <= rect.maxY) {
        targets.push({ id: building.id, tile: origin, footprint, buildingType: building.type });
      }
    }
    return targets;
  }

  function pushChainPreview(plan: ChainBuildPlan) {
    const entry = getBuildingCatalogEntry(latest.current.catalog, plan.buildingType);
    const footprint = entry?.footprint ?? { width: 1, height: 1 };
    const items: PathGhostItem[] = plan.placements.map((slot) => ({
      buildingType: plan.buildingType,
      tile: slot.tile,
      footprint,
      rotation: slot.rotation,
      valid: slot.valid,
    }));
    scene.current?.setPathPreview?.(items);
    latest.current.onDragHintChange?.({
      chainCount: plan.totalCount,
      beltTotalCost: plan.costSummary || undefined,
    });
  }

  function handleMarqueeDown(event: React.PointerEvent<HTMLDivElement>) {
    // 拖拽进行中按右键：直接取消当前拖拽预览，不启动相机旋转也不退出建造模式。
    if (event.button === 2 && cancelAllDrags()) {
      lastRightDragCancelAt.current = performance.now();
      event.stopPropagation();
      event.preventDefault();
      return;
    }
    // 导航栏/按钮/HUD 浮层点击绝不误触发任何表面拖拽（传送带/分拣器/连建/拆除/战区/框选）。
    if (!isSurfaceTarget(event.target)) return;

    // 1. 传送带正交 L 形拖拽（左键）
    if (event.button === 0 && interactionMode.kind === 'build' && isConveyorBeltBuilding(interactionMode.buildingType)) {
      const tile = scene.current?.pickAt(event.clientX, event.clientY);
      if (tile) {
        usePlanetViewStore.getState().setHoveredTile(tile);
        const startElevation = resolveBeltStartElevation(
          tile,
          interactionMode.elevation ?? 0,
          Object.values(latest.current.planet.buildings ?? {}),
          props.planet.surface.face_size,
          session.playerId,
        );
        const modeDirection = interactionMode.direction;
        const first: BeltElevationPlacement = {
          tile,
          direction: isCardinalDirection(modeDirection) ? modeDirection : DEFAULT_BELT_DIRECTION,
          elevation: startElevation,
        };
        beltDrag.current = { startTile: tile, endTile: tile, path: [first], startElevation, hasMoved: false };
        replanBeltDrag(beltDrag.current, false);
        capturePointer(event.currentTarget, event.pointerId);
        event.stopPropagation(); event.preventDefault();
      }
      return;
    }

    // 2. 分拣器连接（支持「点起点→点终点」两步连接与「一笔拖拽」连接）
    if (event.button === 0 && interactionMode.kind === 'build' && isSorterType(interactionMode.buildingType)) {
      const tile = scene.current?.pickAt(event.clientX, event.clientY);
      if (tile) {
        usePlanetViewStore.getState().setHoveredTile(tile);
        const current = latest.current;
        const buildingType = interactionMode.buildingType;

        // 若已通过单击锁定起点，本次左键直接作为终点完成连接。
        if (sorterDrag.current?.lockedStart) {
          const drag = sorterDrag.current;
          const solution = solveSorterDrag({
            startTile: drag.startTile,
            endTile: tile,
            planet: current.planet,
            catalog: current.catalog,
            buildingType,
            playerId: session.playerId,
            inventory: current.inventory,
            runtime: current.runtime,
            mechaUnbound: current.mechaUnbound,
          });
          if (solution.valid) {
            usePlanetViewStore.getState().setInteractionMode({ ...interactionMode, rotation: solution.rotation });
            current.onInteractTile?.(solution.tile, { rotation: solution.rotation });
          } else {
            reportLocalPreflightBlock(
              'build',
              current.planet.planet_id,
              `分拣器连接失败：${solution.reason ?? '请从源建筑/传送带连接到目标建筑/传送带'}`,
              { buildingType, position: { x: solution.tile.x, y: solution.tile.y, z: 0 } },
            );
          }
          cancelSorterDrag();
          event.stopPropagation(); event.preventDefault();
          return;
        }

        sorterDrag.current = { startTile: tile, endTile: tile, moved: false, lockedStart: false, solution: null };
        const startInfo = inspectSorterStartTile({
          tile,
          planet: current.planet,
          catalog: current.catalog,
          playerId: session.playerId,
          runtime: current.runtime,
        });
        current.onDragHintChange?.({
          sorterHint: startInfo.canStart
            ? `${startInfo.label ?? '起点'} → 拖向或点击目标建筑/传送带连接`
            : startInfo.hasOccupant && startInfo.reason
              ? startInfo.reason
              : '拖向相邻建筑或传送带连接（单击空地直接放置）',
        });
        capturePointer(event.currentTarget, event.pointerId);
        event.stopPropagation(); event.preventDefault();
      }
      return;
    }

    // 3. Shift+左键拖拽：普通建筑直线智能连建
    if (event.button === 0 && event.shiftKey && interactionMode.kind === 'build') {
      const tile = scene.current?.pickAt(event.clientX, event.clientY);
      if (tile) {
        usePlanetViewStore.getState().setHoveredTile(tile);
        const current = latest.current;
        const plan = planChainBuild({
          anchorTile: tile,
          cursorTile: tile,
          buildingType: interactionMode.buildingType,
          planet: current.planet,
          catalog: current.catalog,
          playerId: session.playerId,
          rotation: (interactionMode.rotation ?? 0) as 0 | 90 | 180 | 270,
          inventory: current.inventory,
          runtime: current.runtime,
          mechaUnbound: current.mechaUnbound,
        });
        chainDrag.current = { anchorTile: tile, endTile: tile, plan, lastCount: plan.placements.length };
        pushChainPreview(plan);
        capturePointer(event.currentTarget, event.pointerId);
        event.stopPropagation(); event.preventDefault();
      }
      return;
    }

    // 4. 拆除模式（X）：左键点击拆除单栋，左键拖拽框选批量拆除
    if (event.button === 0 && interactionMode.kind === 'demolish') {
      demolishDrag.current = { startX: event.clientX, startY: event.clientY, active: false, buildingIds: [] };
      capturePointer(event.currentTarget, event.pointerId);
      event.stopPropagation(); event.preventDefault();
      return;
    }

    // 5. D2 战区划定：theater_zone 模式下左键拖动
    if (event.button === 0 && interactionMode.kind === 'theater_zone') {
      zoneDragRef.current = {
        startX: event.clientX, startY: event.clientY, active: false,
        startTile: scene.current?.pickAt(event.clientX, event.clientY) ?? null,
        endTile: null,
        geometry: null,
      };
      capturePointer(event.currentTarget, event.pointerId);
      event.stopPropagation();
      event.preventDefault();
      return;
    }

    // 6. Shift+左键框选己方单位
    if (event.button !== 0 || !event.shiftKey || interactionMode.kind !== 'inspect') return;
    marqueeRef.current = { startX: event.clientX, startY: event.clientY, active: false };
    capturePointer(event.currentTarget, event.pointerId);
    event.stopPropagation();
    event.preventDefault();
  }

  function handleMarqueeMove(event: React.PointerEvent<HTMLDivElement>) {
    if (beltDrag.current) {
      event.stopPropagation();
      const tile = scene.current?.pickAt(event.clientX, event.clientY);
      if (tile) {
        usePlanetViewStore.getState().setHoveredTile(tile);
        const drag = beltDrag.current;
        if (tile.x !== drag.endTile.x || tile.y !== drag.endTile.y) {
          drag.hasMoved = true;
          drag.endTile = tile;
          replanBeltDrag(drag, true);
        }
      }
      return;
    }

    if (sorterDrag.current) {
      const drag = sorterDrag.current;
      if (!drag.lockedStart) {
        event.stopPropagation();
      }
      const tile = scene.current?.pickAt(event.clientX, event.clientY);
      if (tile) {
        usePlanetViewStore.getState().setHoveredTile(tile);
      }
      if (tile && (tile.x !== drag.endTile.x || tile.y !== drag.endTile.y)) {
        drag.endTile = tile;
        drag.moved = true;
        const current = latest.current;
        const mode = usePlanetViewStore.getState().interactionMode;
        const buildingType = mode.kind === 'build' ? mode.buildingType : 'sorter_mk1';
        const solution = solveSorterDrag({
          startTile: drag.startTile,
          endTile: tile,
          planet: current.planet,
          catalog: current.catalog,
          buildingType,
          playerId: session.playerId,
          inventory: current.inventory,
          runtime: current.runtime,
          mechaUnbound: current.mechaUnbound,
        });
        drag.solution = solution;
        scene.current?.setSorterDragArc?.({
          from: solution.sourceTile,
          to: solution.targetTile,
          valid: solution.valid,
          span: solution.span,
        });
        current.onDragHintChange?.({
          sorterHint: solution.valid
            ? `${solution.sourceLabel ?? '起点'} → ${solution.targetLabel ?? '目标'}（${solution.span} 格）`
            : (solution.reason ?? '拖向或点击目标建筑/传送带连接'),
        });
        buildComboAudio.playHoverTick();
      }
      return;
    }

    if (chainDrag.current) {
      event.stopPropagation();
      const drag = chainDrag.current;
      const tile = scene.current?.pickAt(event.clientX, event.clientY);
      if (tile) {
        usePlanetViewStore.getState().setHoveredTile(tile);
      }
      if (tile && (tile.x !== drag.endTile.x || tile.y !== drag.endTile.y)) {
        const current = latest.current;
        const mode = usePlanetViewStore.getState().interactionMode;
        if (mode.kind !== 'build') return;
        const plan = planChainBuild({
          anchorTile: drag.anchorTile,
          cursorTile: tile,
          buildingType: mode.buildingType,
          planet: current.planet,
          catalog: current.catalog,
          playerId: session.playerId,
          rotation: (mode.rotation ?? 0) as 0 | 90 | 180 | 270,
          inventory: current.inventory,
          runtime: current.runtime,
          mechaUnbound: current.mechaUnbound,
        });
        if (plan.placements.length > drag.lastCount) {
          buildComboAudio.playBeltStep();
        }
        drag.endTile = tile;
        drag.plan = plan;
        drag.lastCount = plan.placements.length;
        pushChainPreview(plan);
      }
      return;
    }

    if (demolishDrag.current) {
      event.stopPropagation();
      const drag = demolishDrag.current;
      if (!drag.active && exceedsDragThreshold(event.clientX - drag.startX, event.clientY - drag.startY)) {
        drag.active = true;
      }
      if (drag.active) {
        const rect = {
          minX: Math.min(drag.startX, event.clientX),
          maxX: Math.max(drag.startX, event.clientX),
          minY: Math.min(drag.startY, event.clientY),
          maxY: Math.max(drag.startY, event.clientY),
        };
        setMarqueeRect({ x0: rect.minX, y0: rect.minY, x1: rect.maxX, y1: rect.maxY, tone: 'demolish' });
        const targets = projectOwnBuildingsInRect(rect);
        drag.buildingIds = targets.map((t) => t.id);
        scene.current?.setDemolishHighlights?.(targets);
        latest.current.onDragHintChange?.({
          demolishLabel: targets.length > 0 ? `${targets.length} 座己方建筑` : undefined,
        });
      }
      return;
    }

    const zoneDrag = zoneDragRef.current;
    if (zoneDrag) {
      event.stopPropagation();
      zoneDrag.endTile = scene.current?.pickAt(event.clientX, event.clientY) ?? zoneDrag.endTile;
      if (!zoneDrag.active && Math.abs(event.clientX - zoneDrag.startX) + Math.abs(event.clientY - zoneDrag.startY) > 4) {
        zoneDrag.active = true;
      }
      if (zoneDrag.active && zoneDrag.startTile && zoneDrag.endTile) {
        const zone = theaterZoneFromDragRect(
          { x: Math.round(zoneDrag.startTile.x), y: Math.round(zoneDrag.startTile.y) },
          { x: Math.round(zoneDrag.endTile.x), y: Math.round(zoneDrag.endTile.y) },
        );
        zoneDrag.geometry = zone;
        setZoneDragGeometry({ x: zone.position.x, y: zone.position.y, radius: zone.radius });
      }
      return;
    }

    const marquee = marqueeRef.current;
    if (!marquee) return;
    event.stopPropagation();
    if (!marquee.active && Math.abs(event.clientX - marquee.startX) + Math.abs(event.clientY - marquee.startY) > 4) {
      marquee.active = true;
    }
    if (marquee.active) {
      const rect = {
        minX: Math.min(marquee.startX, event.clientX),
        maxX: Math.max(marquee.startX, event.clientX),
        minY: Math.min(marquee.startY, event.clientY),
        maxY: Math.max(marquee.startY, event.clientY),
      };
      setMarqueeRect({ x0: rect.minX, y0: rect.minY, x1: rect.maxX, y1: rect.maxY });
      scene.current?.setMarqueeUnitIds?.(projectUnitsInRect(rect));
    }
  }

  function handleMarqueeUp(event: React.PointerEvent<HTMLDivElement>) {
    if (beltDrag.current) {
      event.stopPropagation();
      if (event.button !== 0) return;
      const drag = beltDrag.current;
      const upTile = scene.current?.pickAt(event.clientX, event.clientY);
      if (upTile && (upTile.x !== drag.endTile.x || upTile.y !== drag.endTile.y)) {
        drag.hasMoved = true;
        drag.endTile = upTile;
      }
      const resolvedPath = replanBeltDrag(drag, false);

      if (resolvedPath.length === 1) {
        const mode = usePlanetViewStore.getState().interactionMode;
        const singleElevation = drag.snappedStart
          ? resolvedPath[0].elevation
          : mode.kind === 'build'
            ? resolveBeltStartElevation(
              resolvedPath[0].tile,
              mode.elevation ?? 0,
              Object.values(latest.current.planet.buildings ?? {}),
              props.planet.surface.face_size,
              session.playerId,
              true,
            )
            : resolvedPath[0].elevation;
        const rotation = mode.kind === 'build' ? mode.rotation : undefined;
        const modeDirection = mode.kind === 'build' ? mode.direction : undefined;
        const direction = drag.snappedStart
          ? resolvedPath[0].direction
          : isCardinalDirection(modeDirection)
            ? modeDirection
            : singleElevation > 0 ? ROTATION_FACING[rotationTurns(rotation)] : undefined;
        latest.current.onInteractTile?.(resolvedPath[0].tile, {
          ...(direction ? { direction } : {}),
          elevation: singleElevation,
        });
      } else {
        const seen = new Set<string>();
        const deduped: BeltElevationPlacement[] = [];
        for (const part of resolvedPath) {
          const key = `${part.tile.x},${part.tile.y}`;
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push(part);
        }
        const mode = usePlanetViewStore.getState().interactionMode;
        const buildingType = mode.kind === 'build' ? mode.buildingType : 'conveyor_belt_mk1';
        if (latest.current.onBuildBatch) {
          latest.current.onBuildBatch(
            deduped.map((part) => ({
              tile: part.tile,
              buildingType,
              direction: part.direction,
              elevation: part.elevation,
            })),
            { buildingType },
          );
        } else {
          for (const part of deduped) {
            latest.current.onInteractTile?.(part.tile, { direction: part.direction, elevation: part.elevation });
          }
        }
      }
      cancelBeltDrag();
      releasePointer(event.currentTarget, event.pointerId);
      return;
    }

    if (sorterDrag.current) {
      const drag = sorterDrag.current;
      if (drag.lockedStart) return;
      event.stopPropagation();
      if (event.button !== 0) return;
      const current = latest.current;
      const mode = usePlanetViewStore.getState().interactionMode;
      const buildingType = mode.kind === 'build' ? mode.buildingType : 'sorter_mk1';
      const upTile = scene.current?.pickAt(event.clientX, event.clientY);
      if (upTile && (upTile.x !== drag.startTile.x || upTile.y !== drag.startTile.y)) {
        drag.moved = true;
        drag.endTile = upTile;
      }
      if (drag.moved) {
        const solution = solveSorterDrag({
          startTile: drag.startTile,
          endTile: drag.endTile,
          planet: current.planet,
          catalog: current.catalog,
          buildingType,
          playerId: session.playerId,
          inventory: current.inventory,
          runtime: current.runtime,
          mechaUnbound: current.mechaUnbound,
        });
        if (solution.valid) {
          if (mode.kind === 'build') {
            usePlanetViewStore.getState().setInteractionMode({ ...mode, rotation: solution.rotation });
          }
          current.onInteractTile?.(solution.tile, { rotation: solution.rotation });
        } else {
          reportLocalPreflightBlock(
            'build',
            current.planet.planet_id,
            `分拣器连接失败：${solution.reason ?? '请从源建筑/传送带连接到目标建筑/传送带'}`,
            { buildingType, position: { x: solution.tile.x, y: solution.tile.y, z: 0 } },
          );
        }
        cancelSorterDrag();
        releasePointer(event.currentTarget, event.pointerId);
        return;
      }

      // 单击：若落在可连接的建筑/传送带上，锁定为分拣器起点进入「两步点击连接」；
      // 只有点在空地上时才走传统单格直接放置，避免点击传送带时误报「该格已有传送带」。
      const startInfo = inspectSorterStartTile({
        tile: drag.startTile,
        planet: current.planet,
        catalog: current.catalog,
        playerId: session.playerId,
        runtime: current.runtime,
      });
      if (startInfo.canStart) {
        drag.lockedStart = true;
        current.onDragHintChange?.({
          sorterHint: `${startInfo.label ?? '起点'} 已选定 → 点击目标建筑或传送带连接（右键取消）`,
        });
        releasePointer(event.currentTarget, event.pointerId);
        return;
      }
      if (startInfo.hasOccupant && startInfo.reason) {
        reportLocalPreflightBlock(
          'build',
          current.planet.planet_id,
          `分拣器连接失败：${startInfo.reason}`,
          { buildingType, position: { x: drag.startTile.x, y: drag.startTile.y, z: 0 } },
        );
      } else {
        current.onInteractTile?.(drag.startTile);
      }
      cancelSorterDrag();
      releasePointer(event.currentTarget, event.pointerId);
      return;
    }

    if (chainDrag.current) {
      event.stopPropagation();
      if (event.button !== 0) return;
      const drag = chainDrag.current;
      const current = latest.current;
      const mode = usePlanetViewStore.getState().interactionMode;
      const upTile = scene.current?.pickAt(event.clientX, event.clientY);
      let plan = drag.plan;
      if (upTile && mode.kind === 'build') {
        plan = planChainBuild({
          anchorTile: drag.anchorTile,
          cursorTile: upTile,
          buildingType: mode.buildingType,
          planet: current.planet,
          catalog: current.catalog,
          playerId: session.playerId,
          rotation: (mode.rotation ?? 0) as 0 | 90 | 180 | 270,
          inventory: current.inventory,
          runtime: current.runtime,
          mechaUnbound: current.mechaUnbound,
        });
      }
      const validSlots = plan.placements.filter((slot) => slot.valid);
      const submitSlots = validSlots.length > 0 ? validSlots : plan.placements.slice(0, 1);
      if (submitSlots.length === 1 && !current.onBuildBatch) {
        current.onInteractTile?.(submitSlots[0].tile, { rotation: submitSlots[0].rotation });
      } else if (current.onBuildBatch) {
        current.onBuildBatch(
          submitSlots.map((slot) => ({
            tile: slot.tile,
            buildingType: plan.buildingType,
            rotation: slot.rotation,
          })),
          { buildingType: plan.buildingType },
        );
      } else {
        for (const slot of submitSlots) {
          current.onInteractTile?.(slot.tile, { rotation: slot.rotation });
        }
      }
      cancelChainDrag();
      releasePointer(event.currentTarget, event.pointerId);
      return;
    }

    if (demolishDrag.current) {
      event.stopPropagation();
      if (event.button !== 0) return;
      const drag = demolishDrag.current;
      if (drag.active) {
        const rect = {
          minX: Math.min(drag.startX, event.clientX),
          maxX: Math.max(drag.startX, event.clientX),
          minY: Math.min(drag.startY, event.clientY),
          maxY: Math.max(drag.startY, event.clientY),
        };
        const ids = projectOwnBuildingsInRect(rect).map((t) => t.id);
        if (ids.length > 0) latest.current.onDemolishBatch?.(ids);
      } else {
        const tile = scene.current?.pickAt(event.clientX, event.clientY);
        if (tile) latest.current.onInteractTile?.(tile);
      }
      cancelDemolishDrag();
      releasePointer(event.currentTarget, event.pointerId);
      return;
    }

    const zoneDrag = zoneDragRef.current;
    if (zoneDrag) {
      event.stopPropagation();
      zoneDragRef.current = null;
      setZoneDragGeometry(null);
      releasePointer(event.currentTarget, event.pointerId);
      if (!zoneDrag.active || !zoneDrag.geometry) return;
      latest.current.onDefineZone?.(zoneDrag.geometry);
      return;
    }

    const marquee = marqueeRef.current;
    marqueeRef.current = null;
    if (!marquee) return;
    event.stopPropagation();
    releasePointer(event.currentTarget, event.pointerId);
    setMarqueeRect(null);
    scene.current?.setMarqueeUnitIds?.([]);
    if (!marquee.active || !scene.current) return;
    const rect = {
      minX: Math.min(marquee.startX, event.clientX),
      maxX: Math.max(marquee.startX, event.clientX),
      minY: Math.min(marquee.startY, event.clientY),
      maxY: Math.max(marquee.startY, event.clientY),
    };
    applyUnitSelection(projectUnitsInRect(rect));
  }

  function installTestApi(target: PlanetThreeScene) {
    const hostRect = () => host.current?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const pagePos = (tile: TilePoint) => {
      const rounded = { x: Math.round(tile.x), y: Math.round(tile.y) };
      let projected = target.project(rounded);
      if (!projected?.visible) {
        target.focus(rounded);
        projected = target.project(rounded);
      }
      return projected ? toPagePoint(hostRect(), projected) : null;
    };
    const api: Record<string, unknown> = {
      ...bindSceneMethods(target),
      setQuality: (next: PlanetRenderQuality) => {
        target.setQuality(next);
        setPlanetRenderQuality(next);
      },
      project: (tile: TilePoint) => target.project(tile),
      tileScreenPos: pagePos,
      entityScreenPos: (id: string) => {
        const current = latest.current;
        const building = current.planet.buildings?.[id];
        if (building) {
          const footprint = getBuildingFootprint(building);
          const origin = toTilePoint(building.position);
          return pagePos({ x: origin.x + (footprint.width - 1) / 2, y: origin.y + (footprint.height - 1) / 2 });
        }
        const unit = current.planet.units?.[id];
        return unit ? pagePos(unit.position) : null;
      },
      renderStats: () => target.renderStats,
      vfxPhase: (phase: string, seconds?: number) => target.applyVfxFixturePhase(phase, seconds),
      vfxStats: () => target.vfxStats(),
      lightingDebug: () => target.lightingDebug(),
      aoStats: (region?: { x: number; y: number; width: number; height: number }) => target.aoStats(region),
      clickTile: (tile: TilePoint, button: 0 | 2 = 0) => target.clickTile(tile, { button }),
      dragTiles: (from: TilePoint, to: TilePoint, modifiers: DragModifiers = {}) => {
        const start = pagePos(from);
        const end = pagePos(to);
        if (!start || !end) return false;
        dispatchPointer('pointerdown', start, { button: 0, shiftKey: Boolean(modifiers.shift), ctrlKey: Boolean(modifiers.ctrl), metaKey: Boolean(modifiers.ctrl) });
        for (let step = 1; step <= 4; step++) {
          dispatchPointer('pointermove', { x: start.x + (end.x - start.x) * step / 4, y: start.y + (end.y - start.y) * step / 4 }, { button: 0, shiftKey: Boolean(modifiers.shift), ctrlKey: Boolean(modifiers.ctrl), metaKey: Boolean(modifiers.ctrl) });
        }
        dispatchPointer('pointerup', end, { button: 0, shiftKey: Boolean(modifiers.shift), ctrlKey: Boolean(modifiers.ctrl), metaKey: Boolean(modifiers.ctrl) });
        return true;
      },
    };
    function dispatchPointer(type: string, page: { x: number; y: number }, options: PointerEventInit & { button?: number } = {}) {
      const element = host.current;
      if (!element) return;
      element.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0,
        ...options,
        clientX: page.x, clientY: page.y,
      }));
    }
    (window as unknown as { __planetThree?: typeof api }).__planetThree = api;
  }

  const statusLines = buildPlanetThreeStatus({
    hoveredTile,
    selected,
    selectedUnits,
    selectedSquads,
    interactionMode,
    zoomLabel: cameraAltitude === null ? undefined : cameraZoomLabel(cameraAltitude),
  });

  const projectionFrame = useProjectionFrame(projectTileExact, zoneDragGeometry !== null);
  const zonePreview = useMemo(() => {
    if (!zoneDragGeometry) return null;
    const ring = projectTheaterZoneRing(projectTileExact, { x: zoneDragGeometry.x, y: zoneDragGeometry.y }, zoneDragGeometry.radius);
    if (!ring) return null;
    const color = theaterZoneColor(interactionMode.kind === 'theater_zone' ? interactionMode.zoneType : 'primary');
    return { ring, color };
  }, [zoneDragGeometry, projectionFrame, interactionMode, projectTileExact]);

  const hoveredTheaterId = useMemo(() => {
    if (!hoveredTile) return null;
    for (const theater of props.theaters ?? []) {
      for (const zone of theater.zones ?? []) {
        if (zone.planet_id !== props.planet.planet_id || !zone.position) continue;
        if (theaterZoneContainsTile({ x: zone.position.x, y: zone.position.y }, zone.radius ?? 1, hoveredTile)) {
          return theater.id;
        }
      }
    }
    return null;
  }, [hoveredTile, props.theaters, props.planet.planet_id]);
  const selectedTheaterId = interactionMode.kind === 'theater_zone' ? interactionMode.theaterId : undefined;

  const isSurfaceTarget = (target: EventTarget | null) => {
    const element = target as HTMLElement | null;
    const surface = host.current;
    if (!surface || !element) return false;
    if (element === root.current) return true;
    return element === surface || surface.contains(element);
  };

  // 模式驱动表面光标（CSS data-cursor-mode）。
  const cursorMode = isDraggingCamera
    ? 'grabbing'
    : interactionMode.kind === 'build'
      ? 'build'
      : interactionMode.kind === 'demolish'
        ? 'dismantle'
        : interactionMode.kind === 'attack' || (interactionMode.kind === 'unit_order' && interactionMode.order === 'attack_move')
          ? 'attack'
          : hoverInfo !== null
            ? 'pointer'
            : 'grab';

  const cancelModeLabel = interactionMode.kind === 'build'
    ? '建造'
    : interactionMode.kind === 'demolish'
      ? '拆除'
      : interactionMode.kind === 'move'
        ? '移动'
        : interactionMode.kind === 'attack'
          ? '攻击'
          : interactionMode.kind === 'haul'
            ? '运输设置'
            : '指令';

  return <div className="planet-three" ref={root}
    onPointerDownCapture={event => {
      handleMarqueeDown(event);
    }}
    onPointerMoveCapture={event => {
      handleMarqueeMove(event);
    }}
    onPointerUpCapture={event => {
      handleMarqueeUp(event);
    }}
    onPointerCancelCapture={() => { cancelAllDrags(); }}
    onDoubleClick={event => {
      const tile = scene.current?.pickAt(event.clientX, event.clientY);
      if (!tile) return;
      const hit = resolveSelectionAtTile(latest.current.planet, tile.x, tile.y);
      if (hit?.kind !== 'unit') return;
      const unit = latest.current.planet.units?.[hit.id];
      if (!unit || unit.owner_id !== session.playerId || !scene.current || !host.current) return;
      const hostRect = host.current.getBoundingClientRect();
      const ids = sameTypeOwnUnitsInView(latest.current.planet, session.playerId, hit.id, null).filter(id => {
        const candidate = latest.current.planet.units?.[id];
        if (!candidate) return false;
        const projected = scene.current?.project({ x: Math.round(candidate.position.x), y: Math.round(candidate.position.y) });
        if (!projected?.visible) return false;
        const sx = hostRect.left + projected.x;
        const sy = hostRect.top + projected.y;
        return sx >= hostRect.left && sx <= hostRect.right && sy >= hostRect.top && sy <= hostRect.bottom;
      });
      applyUnitSelection(ids);
    }}
    onContextMenu={event => {
      event.preventDefault();
      // 真实右键按下/轨道拖拽/干净单击均由 PointerPress.onRelease → onContextClick 处理；
      // 避免 Linux/macOS mousedown 派发 contextmenu 误退出建造模式，以及 Windows mouseup 重复派发。
      if (scene.current?.isRightPointerContextSuppressed?.()) return;
      if (performance.now() - lastRightDragCancelAt.current <= 400) return;
      // 仅对无 RMB pointerdown 的合成/键盘 contextmenu 事件走回退分支（兼容 Playwright/RTL 合成测试）。
      handleContextAction(scene.current?.pickAt(event.clientX, event.clientY) ?? null);
    }}>
    <div
      ref={host}
      className="planet-three__surface"
      data-cursor-mode={cursorMode}
      tabIndex={0}
      role="application"
      aria-label="3D 行星地图"
    />
    <PlanetTheaterLayer
      offsetX={0}
      offsetY={0}
      planetId={props.planet.planet_id}
      projectTile={projectTileExact}
      theaters={props.theaters}
      tileSize={1}
      selectedTheaterId={selectedTheaterId}
      hoveredTheaterId={hoveredTheaterId}
      zIndex={5}
    />
    <PlanetLegionLayer
      offsetX={0}
      offsetY={0}
      onSelectLegion={legion => usePlanetViewStore.getState().setSelectedUnits(legionAliveMemberIds(legion, props.planet.units))}
      playerId={session.playerId}
      projectTile={projectTile}
      squads={props.runtime?.combat_squads}
      tileSize={1}
      units={props.planet.units}
    />
    <PlanetSquadLayer
      offsetX={0}
      offsetY={0}
      onSelectSquad={handleSelectSquad}
      playerId={session.playerId}
      projectTile={projectTile}
      selectedSquads={selectedSquads}
      squads={props.runtime?.combat_squads}
      tileSize={1}
    />
    {marqueeRect && host.current ? (
      <div
        aria-hidden="true"
        className={marqueeRect.tone === 'demolish' ? 'planet-three__marquee planet-three__marquee--demolish' : 'planet-three__marquee'}
        style={{
          left: marqueeRect.x0 - host.current.getBoundingClientRect().left,
          top: marqueeRect.y0 - host.current.getBoundingClientRect().top,
          width: marqueeRect.x1 - marqueeRect.x0,
          height: marqueeRect.y1 - marqueeRect.y0,
        }}
      />
    ) : null}
    {zonePreview ? (
      <svg aria-hidden="true" className="planet-three__zone-ring" data-testid="planet-three-zone-ring">
        <path
          d={zonePreview.ring.path}
          fill={zonePreview.color}
          fillOpacity={0.12}
          stroke={zonePreview.color}
          strokeWidth={2}
        />
        {zonePreview.ring.center ? (
          <g stroke={zonePreview.color} strokeWidth={1.5}>
            <line x1={zonePreview.ring.center.x - 7} x2={zonePreview.ring.center.x + 7} y1={zonePreview.ring.center.y} y2={zonePreview.ring.center.y} />
            <line x1={zonePreview.ring.center.x} x2={zonePreview.ring.center.x} y1={zonePreview.ring.center.y - 7} y2={zonePreview.ring.center.y + 7} />
          </g>
        ) : null}
        {zonePreview.ring.center ? (
          <text
            className="planet-three__zone-ring-label"
            fill={zonePreview.color}
            textAnchor="middle"
            x={zonePreview.ring.center.x}
            y={zonePreview.ring.center.y - 16}
          >
            {zonePreview.ring.label}
          </text>
        ) : null}
      </svg>
    ) : null}
    {!marqueeRect && <PlanetHoverTip containerRef={root} info={hoverInfo} />}
    {error && <div role="alert" className="planet-three__error">{error}</div>}
    {pickNotice && !error ? (
      <div className="planet-three__pick-notice" role="status" data-testid="planet-three-pick-notice">
        {describePickNotice(pickNotice)}
      </div>
    ) : null}
    {fogNotice && !error ? (
      <div className="planet-three__fog-notice" role="status">
        该区域尚未探索（{fogNotice.x}, {fogNotice.y}）：不能查看详情或建造，可派单位移动/进攻过去开视野
      </div>
    ) : null}
    {centerUncharted && !error ? (
      <div className="planet-three__uncharted" role="status">
        <span className="planet-three__uncharted-title">未探索区域</span>
        <span className="planet-three__uncharted-text">派单位前往可揭开地形</span>
        <button className="secondary-button" onClick={home} type="button">回到基地</button>
      </div>
    ) : null}
    <div className="planet-three__navigation" aria-label="3D 视角控制">
      <div className="planet-three__nav-rail" ref={railRef}>
        <button className="secondary-button planet-three__nav-btn" title="全球视角 (M)" aria-label="全球视角" onClick={() => scene.current?.orbitSmooth()}>
          <Globe2 size={16} strokeWidth={2} aria-hidden="true" />
        </button>
        <button className="secondary-button planet-three__nav-btn" title="聚焦基地 (Space)" aria-label="聚焦基地" onClick={home}>
          <House size={16} strokeWidth={2} aria-hidden="true" />
        </button>
        <button className="secondary-button planet-three__nav-btn" title="3D 放大 (+)" aria-label="3D 放大" onClick={() => scene.current?.zoomSmooth(1.4)}>
          <Plus size={16} strokeWidth={2} aria-hidden="true" />
        </button>
        <button className="secondary-button planet-three__nav-btn" title="3D 缩小 (-)" aria-label="3D 缩小" onClick={() => scene.current?.zoomSmooth(1 / 1.4)}>
          <Minus size={16} strokeWidth={2} aria-hidden="true" />
        </button>
        {props.layerPanel !== undefined ? (
          <div className="planet-three__nav-settings" ref={layersRef}>
            <button
              aria-expanded={layersOpen}
              aria-label="图层与视角"
              className="secondary-button planet-three__nav-btn"
              onClick={() => setLayersOpen(open => !open)}
              title="图层与视角"
              type="button"
            >
              <Layers size={16} strokeWidth={2} aria-hidden="true" />
            </button>
            {layersOpen ? (
              <div className="panel planet-three__nav-pop" role="dialog" aria-label="图层与视角">
                {props.layerPanel}
              </div>
            ) : null}
          </div>
        ) : null}
        {props.onSelectEntity ? (
          <button
            aria-label="选中对象"
            className="secondary-button planet-three__nav-btn"
            onClick={props.onSelectEntity}
            title="选中对象 (F 聚焦)"
            type="button"
          >
            <Crosshair size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : null}
        <div className="planet-three__nav-settings" ref={settingsRef}>
          <button
            aria-expanded={settingsOpen}
            aria-label="视角设置"
            className="secondary-button planet-three__nav-btn"
            onClick={() => setSettingsOpen(open => !open)}
            title="视角设置（右键/中键拖拽可自由俯仰）"
            type="button"
          >
            <Settings2 size={16} strokeWidth={2} aria-hidden="true" />
          </button>
          {settingsOpen ? (
            <div className="panel planet-three__nav-pop" role="dialog" aria-label="视角设置">
              <label className="planet-three__tilt">镜头俯仰
                <input aria-label="镜头俯仰" type="range" min="0" max={MAX_CAMERA_TILT} step="0.02" value={tilt}
                  onChange={event => { const value = Number(event.target.value); setTilt(value); scene.current?.setTilt(value); }} />
              </label>
              <label className="planet-three__quality">画面质量
                <select aria-label="画面质量" value={quality} onChange={event => {
                  const next = event.target.value as PlanetRenderQuality;
                  setPlanetRenderQuality(next);
                }}>
                  {PLANET_RENDER_QUALITIES.map((tier) => (
                    <option key={tier} value={tier}>{PLANET_RENDER_QUALITY_META[tier].label}</option>
                  ))}
                </select>
              </label>
            </div>
          ) : null}
        </div>
        {props.theaterControls}
        {debugMode ? (
          <button
            aria-expanded={debugOpen}
            aria-label={debugOpen ? "收起调试" : "展开调试"}
            className="secondary-button planet-three__nav-btn"
            onClick={() => usePlanetViewStore.getState().toggleDebugOpen()}
            title={debugOpen ? "收起调试" : "展开调试（Ctrl+Shift+D 隐藏）"}
            type="button"
          >
            <Bug size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      <div className="planet-three__nav-stack">
        {interactionMode.kind !== 'inspect' ? (
          <button className="secondary-button planet-three__nav-cancel" onClick={() => usePlanetViewStore.getState().exitInteractionMode()}>
            取消{cancelModeLabel} · Esc
          </button>
        ) : null}
        <div className="planet-three__nav-status">
          {statusLines.map(line => (
            <small
              className={line.tone ? `planet-three__nav-status-line planet-three__nav-status-line--${line.tone}` : 'planet-three__nav-status-line'}
              key={line.key}
            >
              {line.text}
            </small>
          ))}
        </div>
      </div>
    </div>
  </div>;
}

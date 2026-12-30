/**
 * DSP 光标放置胶囊（BuildPlacementHint）：
 * - 跟随鼠标并自动执行视口边缘钳制（永不裁出右/下边界）；
 * - 覆盖全部建造/拆除场景：矿脉采集（+N 矿脉 · 矿种）、传送带拖拽（N 格 · 总耗材 · Tab 切换拐角）、
 *   Shift 连续建造（连建 ×N · 总耗材）、分拣器拖拽连接（速度档位与朝向）、拆除模式提示、
 *   合法建筑简洁操作胶囊、以及非法落点绯红原因胶囊（缺料时同时保留开采预览）。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { CatalogView, ItemInventory, PlanetRuntimeView } from '@shared/types';

import {
  assessBuildTiles,
  describeBuildBlock,
  isBuildingRotatable,
  isConveyorBeltBuilding,
  shouldBlockBuildLocally,
} from '@/features/planet-map/build-workflow';
import {
  DIRECTION_NAMES,
  isSorterBuilding,
  OPPOSITE_DIRECTION,
  ROTATION_FACING,
  rotationTurns,
} from '@/features/planet-map/logistics-direction';
import { describeMiningCoverage } from '@/features/planet-map/mining-coverage';
import {
  getBuildingCatalogEntry,
  getBuildingDisplayName,
  getBuildingList,
  getItemDisplayName,
  tileContainsBuilding,
  type PlanetRenderView,
} from '@/features/planet-map/model';
import { inspectSorterStartTile } from '@/features/planet-map/sorter-drag';
import { usePlanetViewStore } from '@/features/planet-map/store';

export interface BuildPlacementHintProps {
  catalog?: CatalogView;
  inventory?: ItemInventory;
  /** 发令者未绑定机甲：建造由机甲执行，预览直接给「先去接管」。 */
  mechaUnbound?: boolean;
  planet: PlanetRenderView;
  playerId: string;
  /** 施工任务列表：同一格已有自己的施工任务时给出本地提示（试玩 1010 G）。 */
  runtime?: PlanetRuntimeView;
  /** 覆盖矿脉数量（不传时由 describeMiningCoverage 自动汇总）。 */
  miningVeinCount?: number;
  /** 传送带拖拽段数（>0 时展示长度、总耗材与 Tab 切换拐角）。 */
  beltSegmentCount?: number;
  /** 传送带总耗材文案（不传时按单格造价 × beltSegmentCount 自动计算）。 */
  beltTotalCost?: string;
  /** Shift 连建数量（>1 时展示「连建 ×N · 总耗材」）。 */
  chainCount?: number;
  /** 分拣器附加提示（如连接状态或速度档位）。 */
  sorterHint?: string;
  /** 拆除模式悬停建筑名（不传时自动按 hoveredTile 查找己方建筑）。 */
  demolishLabel?: string;
  /** 当前旋转角度（不传时取 store interactionMode.rotation）。 */
  rotationDeg?: number;
  /** 传送带拐角方向提示（如「先横后竖」/「先竖后横」）。 */
  cornerFlipHint?: string;
}

const DEFAULT_EST_WIDTH = 220;
const DEFAULT_EST_HEIGHT = 36;
const VIEWPORT_MARGIN = 8;

/** 计算视口边界钳制后的胶囊左上角坐标，优先光标右下，触边自动翻转到另一侧。 */
export function clampHintPosition(
  pointerX: number,
  pointerY: number,
  width: number,
  height: number,
  viewportW: number,
  viewportH: number,
): { left: number; top: number } {
  const px = Number.isFinite(pointerX) ? pointerX : 0;
  const py = Number.isFinite(pointerY) ? pointerY : 0;
  const safeW = width > 0 ? width : DEFAULT_EST_WIDTH;
  const safeH = height > 0 ? height : DEFAULT_EST_HEIGHT;
  let left = px + 16;
  let top = py + 14;

  if (viewportW > 0 && left + safeW > viewportW - VIEWPORT_MARGIN) {
    left = px - 12 - safeW;
  }
  if (viewportH > 0 && top + safeH > viewportH - VIEWPORT_MARGIN) {
    top = py - 10 - safeH;
  }

  const maxLeft = viewportW > 0 ? Math.max(VIEWPORT_MARGIN, viewportW - safeW - VIEWPORT_MARGIN) : left;
  const maxTop = viewportH > 0 ? Math.max(VIEWPORT_MARGIN, viewportH - safeH - VIEWPORT_MARGIN) : top;

  return {
    left: Math.round(Math.max(VIEWPORT_MARGIN, Math.min(left, maxLeft))),
    top: Math.round(Math.max(VIEWPORT_MARGIN, Math.min(top, maxTop))),
  };
}

function formatScaledBuildCost(
  catalog: CatalogView | undefined,
  buildingType: string,
  count: number,
): string {
  const entry = getBuildingCatalogEntry(catalog, buildingType);
  const items = entry?.build_cost?.items ?? [];
  if (items.length === 0 || count <= 0) {
    return '';
  }
  return items
    .slice(0, 3)
    .map((item) => `${getItemDisplayName(catalog, item.item_id)} ×${item.quantity * count}`)
    .join(' · ');
}

function resolveSorterSpeedLabel(buildingType: string): string {
  switch (buildingType) {
    case 'sorter_mk1':
      return 'Mk.I · 1.5/s';
    case 'sorter_mk2':
      return 'Mk.II · 3/s';
    case 'sorter_mk3':
      return 'Mk.III · 6/s';
    case 'pile_sorter':
      return '集装 · 12/s';
    case 'splitter':
      return '四向分流';
    default:
      return '';
  }
}

export function BuildPlacementHint({
  catalog,
  inventory,
  mechaUnbound,
  planet,
  playerId,
  runtime,
  miningVeinCount,
  beltSegmentCount,
  beltTotalCost,
  chainCount,
  sorterHint,
  demolishLabel,
  rotationDeg,
  cornerFlipHint,
}: BuildPlacementHintProps) {
  const mode = usePlanetViewStore((state) => state.interactionMode);
  const tile = usePlanetViewStore((state) => state.hoveredTile);
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
  const [clampedPos, setClampedPos] = useState<{ left: number; top: number } | null>(null);
  const hintRef = useRef<HTMLDivElement>(null);
  const active = mode.kind === 'build' || mode.kind === 'demolish';

  useEffect(() => {
    if (!active) return undefined;
    const onMove = (event: PointerEvent) => setPointer({ x: event.clientX, y: event.clientY });
    // 捕获阶段监听 pointermove / pointerdown：即使 3D 画布在捕获拖拽中 stopPropagation 仍实时跟手。
    window.addEventListener('pointermove', onMove, { capture: true });
    window.addEventListener('pointerdown', onMove, { capture: true });
    return () => {
      window.removeEventListener('pointermove', onMove, { capture: true });
      window.removeEventListener('pointerdown', onMove, { capture: true });
    };
  }, [active]);

  useLayoutEffect(() => {
    if (!pointer || !active) {
      setClampedPos(null);
      return;
    }
    const el = hintRef.current;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
    const next = clampHintPosition(
      pointer.x,
      pointer.y,
      el?.offsetWidth ?? 0,
      el?.offsetHeight ?? 0,
      vw,
      vh,
    );
    setClampedPos((prev) => (prev && prev.left === next.left && prev.top === next.top ? prev : next));
  }, [
    active,
    pointer,
    tile,
    mode,
    miningVeinCount,
    beltSegmentCount,
    beltTotalCost,
    chainCount,
    sorterHint,
    demolishLabel,
    rotationDeg,
    cornerFlipHint,
  ]);

  if (!active || !pointer) return null;

  const vw = typeof window !== 'undefined' ? window.innerWidth : 1440;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 900;
  const pos = clampedPos ?? clampHintPosition(pointer.x, pointer.y, 0, 0, vw, vh);
  const style = { left: pos.left, top: pos.top };

  // 拆除模式光标胶囊
  if (mode.kind === 'demolish') {
    const faceSize = planet.map_width / 3;
    const hoveredBuilding = tile
      ? getBuildingList(planet).find(
        (candidate) => candidate.owner_id === playerId && tileContainsBuilding(candidate, tile.x, tile.y, faceSize),
      )
      : undefined;
    const resolvedLabel = demolishLabel
      ?? (hoveredBuilding ? getBuildingDisplayName(catalog, hoveredBuilding.type) : undefined);

    if (!tile && !resolvedLabel) return null;

    return (
      <div
        className="build-placement-hint build-placement-hint--demolish"
        data-testid="build-demolish-hint"
        ref={hintRef}
        role="status"
        style={style}
      >
        {resolvedLabel
          ? `拆除：${resolvedLabel} · 点击或框选批量拆除`
          : '拆除模式 · 点击建筑或框选批量拆除'}
      </div>
    );
  }

  const effectiveRotation = rotationDeg ?? mode.rotation;
  const buildingName = getBuildingDisplayName(catalog, mode.buildingType);
  const isBelt = isConveyorBeltBuilding(mode.buildingType);
  const isSorter = isSorterBuilding({ type: mode.buildingType });
  const elevation = mode.elevation ?? 0;

  // 活跃拖拽胶囊优先于 !tile 与 assessment.buildable 渲染：
  // 传送带 L 拖拽、Shift 连建与分拣器 1-Gesture 连接（起点常在已占用源建筑上）必须全程可见。
  if (isBelt && beltSegmentCount && beltSegmentCount > 0) {
    const totalCost = beltTotalCost ?? formatScaledBuildCost(catalog, mode.buildingType, beltSegmentCount);
    return (
      <div
        className="build-placement-hint build-placement-hint--belt"
        data-testid="build-belt-hint"
        ref={hintRef}
        role="status"
        style={style}
      >
        <span className="build-placement-hint__badge">{beltSegmentCount} 格</span>
        {totalCost ? <span className="build-placement-hint__cost">{totalCost}</span> : null}
        {elevation > 0 ? <span className="build-placement-hint__meta">{elevation} 层</span> : null}
        <span className="build-placement-hint__kbd-tip">
          Tab 切换拐角{cornerFlipHint ? `（${cornerFlipHint}）` : ''}
        </span>
      </div>
    );
  }

  if (chainCount && chainCount > 1) {
    const totalCost = beltTotalCost ?? formatScaledBuildCost(catalog, mode.buildingType, chainCount);
    return (
      <div
        className="build-placement-hint build-placement-hint--chain"
        data-testid="build-chain-hint"
        ref={hintRef}
        role="status"
        style={style}
      >
        <span className="build-placement-hint__badge">连建 ×{chainCount}</span>
        <span>{buildingName}</span>
        {totalCost ? <span className="build-placement-hint__cost">{totalCost}</span> : null}
      </div>
    );
  }

  if (isSorter && sorterHint) {
    const facing = ROTATION_FACING[rotationTurns(effectiveRotation)];
    const speed = resolveSorterSpeedLabel(mode.buildingType);
    return (
      <div
        className="build-placement-hint build-placement-hint--sorter"
        data-testid="build-sorter-hint"
        ref={hintRef}
        role="status"
        style={style}
      >
        <span>{sorterHint}</span>
        {speed ? <span className="build-placement-hint__badge">{speed}</span> : null}
        <span className="build-placement-hint__meta">
          {DIRECTION_NAMES[OPPOSITE_DIRECTION[facing]]}→{DIRECTION_NAMES[facing]}
        </span>
      </div>
    );
  }

  if (!tile) return null;

  const assessment = assessBuildTiles(
    catalog,
    mode.buildingType,
    planet,
    { x: tile.x, y: tile.y, z: 0 },
    playerId,
    effectiveRotation,
    inventory,
    runtime,
    elevation,
    mechaUnbound,
  );
  const describe = (value: NonNullable<typeof assessment>) => describeBuildBlock(
    value,
    (itemId) => getItemDisplayName(catalog, itemId),
    (buildingType) => getBuildingDisplayName(catalog, buildingType),
  );

  // 合法落点
  if (!assessment || assessment.buildable) {
    // 1. 采集建筑：突出显示 +N 矿脉 · 将开采：矿种
    const mining = describeMiningCoverage(catalog, mode.buildingType, planet, { x: tile.x, y: tile.y, z: 0 }, effectiveRotation);
    if (mining) {
      const targetVeinCount = miningVeinCount
        ?? mining.counts.find((c) => c.kind === mining.miningItem)?.count
        ?? mining.counts.reduce((sum, c) => sum + c.count, 0);
      return (
        <div
          className={`build-placement-hint build-placement-hint--mining${mining.mixed ? ' build-placement-hint--mining-mixed' : ''}`}
          data-testid="build-mining-hint"
          ref={hintRef}
          role="status"
          style={style}
        >
          <span className="build-placement-hint__veins">+{targetVeinCount} 矿脉</span>
          <span className="build-placement-hint__sep">·</span>
          <span>{mining.text}</span>
        </div>
      );
    }

    // 2. 分拣器静置悬停（空地）：显示点击/拖拽连接与速度档位
    if (isSorter) {
      const facing = ROTATION_FACING[rotationTurns(effectiveRotation)];
      const speed = resolveSorterSpeedLabel(mode.buildingType);
      return (
        <div
          className="build-placement-hint build-placement-hint--sorter"
          data-testid="build-sorter-hint"
          ref={hintRef}
          role="status"
          style={style}
        >
          <span>分拣器 · 点击/拖拽连接 源→目标</span>
          {speed ? <span className="build-placement-hint__badge">{speed}</span> : null}
          <span className="build-placement-hint__meta">
            {DIRECTION_NAMES[OPPOSITE_DIRECTION[facing]]}→{DIRECTION_NAMES[facing]}
          </span>
        </div>
      );
    }

    // 3. 普通合法落点：轻量光标操作胶囊（非方向建筑不误报 R 旋转）
    const entry = getBuildingCatalogEntry(catalog, mode.buildingType);
    const rotatable = isBuildingRotatable(entry, mode.buildingType);
    const unitCost = formatScaledBuildCost(catalog, mode.buildingType, 1);
    return (
      <div
        className="build-placement-hint build-placement-hint--valid"
        data-testid="build-cursor-pill"
        ref={hintRef}
        style={style}
      >
        <span className="build-placement-hint__name">{buildingName}</span>
        <span className="build-placement-hint__sep">·</span>
        <span className="build-placement-hint__meta">
          {isBelt
            ? `拖拽铺带 · Tab 切换拐角${elevation > 0 ? ` · ${elevation} 层` : ''}`
            : rotatable
              ? 'R 旋转 · Shift 连建'
              : 'Shift 连建'}
        </span>
        {unitCost ? (
          <>
            <span className="build-placement-hint__sep">·</span>
            <span className="build-placement-hint__cost">{unitCost}</span>
          </>
        ) : null}
      </div>
    );
  }

  // 未探索区不本地拦截：中性提示，不说「无法建造」。
  if (!shouldBlockBuildLocally(assessment)) {
    return (
      <div
        className="build-placement-hint build-placement-hint--unknown"
        ref={hintRef}
        role="status"
        style={style}
      >
        {describe(assessment)}
      </div>
    );
  }

  // 分拣器悬停在己方建筑或传送带上：这是合法的连接起点（点击或拖拽至目标后会自动落在中间空位），
  // 不应误报「无法建造：该格已有你的建筑：传送带 Mk.I」。
  if (isSorter && !assessment.mechaUnbound && assessment.missingItems.length === 0) {
    const startInfo = inspectSorterStartTile({
      tile,
      planet,
      catalog,
      playerId,
      runtime,
    });
    if (startInfo.canStart) {
      const facing = ROTATION_FACING[rotationTurns(effectiveRotation)];
      const speed = resolveSorterSpeedLabel(mode.buildingType);
      return (
        <div
          className="build-placement-hint build-placement-hint--sorter"
          data-testid="build-sorter-hint"
          ref={hintRef}
          role="status"
          style={style}
        >
          <span>{startInfo.label ?? '建筑'} · 点击或拖拽至目标连接</span>
          {speed ? <span className="build-placement-hint__badge">{speed}</span> : null}
          <span className="build-placement-hint__meta">
            {DIRECTION_NAMES[OPPOSITE_DIRECTION[facing]]}→{DIRECTION_NAMES[facing]}
          </span>
        </div>
      );
    }
    if (startInfo.hasOccupant && startInfo.reason) {
      return (
        <div
          className="build-placement-hint"
          ref={hintRef}
          role="status"
          style={style}
        >
          <span>无法连接：{startInfo.reason}</span>
        </div>
      );
    }
  }

  // 缺料时同时保留采集预览（试玩 1016 摩擦 2）。
  const shortageOnly = assessment.missingItems.length > 0;
  const mining = shortageOnly
    ? describeMiningCoverage(catalog, mode.buildingType, planet, { x: tile.x, y: tile.y, z: 0 }, effectiveRotation)
    : null;
  const miningVeins = mining
    ? (miningVeinCount
      ?? mining.counts.find((c) => c.kind === mining.miningItem)?.count
      ?? mining.counts.reduce((sum, c) => sum + c.count, 0))
    : 0;

  return (
    <div
      className={`build-placement-hint${mining ? ' build-placement-hint--stacked' : ''}`}
      ref={hintRef}
      role="status"
      style={style}
    >
      <span>无法建造：{describe(assessment)}</span>
      {mining ? (
        <span
          className={`build-placement-hint__mining${mining.mixed ? ' is-mixed build-placement-hint--mining-mixed' : ''}`}
          data-testid="build-mining-hint"
        >
          +{miningVeins} 矿脉 · {mining.text}
        </span>
      ) : null}
    </div>
  );
}

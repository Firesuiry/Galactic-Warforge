import { useEffect, useMemo, useRef, useState } from "react";

import type { FogMapView, PlanetOverviewView, PlanetRuntimeView, PlanetSceneView } from "@shared/types";
import { useShallow } from "zustand/react/shallow";

import {
  getBuildingFootprint,
  getFogState,
  getTerrainTile,
  type PlanetRenderView,
  type TilePoint,
} from "@/features/planet-map/model";
import { isDarkFogUnit } from "@/features/planet-map/rts-commands";
import { INCOMING_WAVE_TTL_MS, usePlanetViewStore } from "@/features/planet-map/store";
import { useSessionSnapshot } from "@/hooks/use-session";

import { MINI_CSS, computeLayout, miniTileAt, type MinimapLayout } from "./minimap-geometry";

/**
 * PlanetMinimap：浮在地图右下角的全图缩略图（AAA 实时视口准星 + 拖拽漫游版）。
 *
 * 数据来源：
 * - 地形/迷雾：复用主场景 planet/fog 的全图 terrain/visible/explored（始终可用）。
 * - 密度热力：当 overview（overviewQuery）存在时叠加资源/建筑/单位密度点。
 * - 实时相机准星：传入 cameraLookAt / cameraFovRadius 时叠加青钛准星与地面视野椭圆（?freeze=1 确定性）。
 *
 * 交互：
 * - 左键点击 → requestFocus(tile) 平滑飞往；
 * - 左键按住拖拽 → 连续平滑拖动漫游（优先走 onScrubTile，回退 requestFocus）；
 * - 右键点击 → RTS 标准移动 / 攻击 / 攻击移动下令。
 */

export interface PlanetMinimapProps {
  planet: PlanetRenderView;
  fog?: FogMapView | PlanetSceneView;
  overview?: PlanetOverviewView;
  /** 敌我标记层数据源（C3）：敌方兵力 marker + 来袭波次以外的实时敌情。 */
  runtime?: PlanetRuntimeView;
  /** 当前 3D 相机注视的地表格坐标（传入时渲染实时青钛准星）。 */
  cameraLookAt?: { x: number; y: number } | null;
  /** 当前 3D 相机视野半径（tile 单位，传入时渲染视野投影椭圆）。 */
  cameraFovRadius?: number;
  /** 按住左键在缩略图上拖动漫游时的实时回调（不传则回退 requestFocus）。 */
  onScrubTile?: (tile: { x: number; y: number }) => void;
  /**
   * RTS 标准「右键缩略图下令」：走与 3D/2D 地图右键完全相同的命令路径。
   */
  onContextTile?: (tile: TilePoint) => boolean;
  /**
   * 当前交互模式为「攻击移动」（unit_order + attack_move）时的目标点下令。
   */
  onAttackMove?: (tile: TilePoint) => boolean;
  /** 无选中单位时的本地提示（复用命令 journal 的失败条目口径）。 */
  onOrderBlocked?: (message: string, tile: TilePoint) => void;
}

const terrainColors: Record<string, string> = {
  buildable: "#27344d",
  blocked: "#0f1625",
  water: "#225b87",
  lava: "#9a4624",
  unknown: "#1a2236",
};

/** 迷雾叠加 alpha（与主地图一致：未探索近全黑，已探索未可见半暗）。 */
const FOG_UNEXPLORED_ALPHA = 0.86;
const FOG_EXPLORED_ALPHA = 0.42;

function terrainFill(tile: string): string {
  return terrainColors[tile] ?? terrainColors.unknown;
}

/** 把 #rrggbb 叠加一层黑色（按 alpha 混合到近黑），用于迷雾压暗地形。 */
function darken(hex: string, alpha: number): string {
  let h = hex;
  if (h.startsWith("#")) {
    h = h.slice(1);
  }
  if (h.length !== 6) {
    return h;
  }
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) {
    return hex;
  }
  const mix = 1 - alpha;
  return `rgb(${Math.round(r * mix)}, ${Math.round(g * mix)}, ${Math.round(b * mix)})`;
}

/**
 * 在小地图上绘制实时相机准星与地面视野椭圆（纯 Canvas 2D，100% 确定性，?freeze=1 安全）。
 */
export function drawCameraReticle(
  context: CanvasRenderingContext2D,
  layout: MinimapLayout,
  lookAt: { x: number; y: number },
  fovRadius?: number,
): void {
  const { scale, offsetX, offsetY, drawWidth, drawHeight } = layout;
  const cx = offsetX + (lookAt.x + 0.5) * scale;
  const cy = offsetY + (lookAt.y + 0.5) * scale;

  context.save?.();
  if (typeof context.rect === "function" && typeof context.clip === "function") {
    context.beginPath?.();
    context.rect(offsetX, offsetY, drawWidth, drawHeight);
    context.clip();
  }

  if (fovRadius && fovRadius > 0) {
    const rx = Math.max(5, Math.min(drawWidth * 0.48, fovRadius * scale));
    const ry = Math.max(4, Math.min(drawHeight * 0.48, fovRadius * scale * 0.72));

    // 地面视野投影椭圆
    context.beginPath?.();
    if (typeof context.ellipse === "function") {
      context.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    } else if (typeof context.arc === "function") {
      context.arc(cx, cy, (rx + ry) / 2, 0, Math.PI * 2);
    }
    context.fillStyle = "rgba(56, 226, 208, 0.09)";
    context.fill?.();
    context.strokeStyle = "rgba(56, 226, 208, 0.86)";
    context.lineWidth = 1.25;
    context.stroke?.();

    // 椭圆四向钛金刻度线
    const tick = 3;
    context.strokeStyle = "rgba(218, 248, 255, 0.85)";
    context.lineWidth = 1;
    context.beginPath?.();
    context.moveTo?.(cx - rx - tick, cy);
    context.lineTo?.(cx - rx + 1, cy);
    context.moveTo?.(cx + rx - 1, cy);
    context.lineTo?.(cx + rx + tick, cy);
    context.moveTo?.(cx, cy - ry - tick);
    context.lineTo?.(cx, cy - ry + 1);
    context.moveTo?.(cx, cy + ry - 1);
    context.lineTo?.(cx, cy + ry + tick);
    context.stroke?.();
  }

  // 中心青钛准星十字
  const gap = 3;
  const arm = 5;
  context.strokeStyle = "rgba(208, 255, 248, 0.95)";
  context.lineWidth = 1;
  context.beginPath?.();
  context.moveTo?.(cx - gap - arm, cy);
  context.lineTo?.(cx - gap, cy);
  context.moveTo?.(cx + gap, cy);
  context.lineTo?.(cx + gap + arm, cy);
  context.moveTo?.(cx, cy - gap - arm);
  context.lineTo?.(cx, cy - gap);
  context.moveTo?.(cx, cy + gap);
  context.lineTo?.(cx, cy + gap + arm);
  context.stroke?.();

  context.fillStyle = "#38e2d0";
  context.beginPath?.();
  context.arc?.(cx, cy, 1.5, 0, Math.PI * 2);
  context.fill?.();

  context.restore?.();
}

export function PlanetMinimap({
  planet,
  fog,
  overview,
  runtime,
  cameraLookAt,
  cameraFovRadius,
  onScrubTile,
  onContextTile,
  onAttackMove,
  onOrderBlocked,
}: PlanetMinimapProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [hoverTile, setHoverTile] = useState<TilePoint | null>(null);
  const [scrubbing, setScrubbing] = useState(false);
  const scrubbingRef = useRef(false);
  const didScrubDragRef = useRef(false);
  const lastScrubTileRef = useRef<TilePoint | null>(null);
  const session = useSessionSnapshot();

  // ?freeze=1（截图测试确定性约定）不闪烁，固定为「亮」态。
  const frozen = typeof window !== "undefined"
    && new URLSearchParams(window.location.search).has("freeze");
  const [blinkOn, setBlinkOn] = useState(true);

  const { requestFocus, incomingWaves } = usePlanetViewStore(
    useShallow((state) => ({
      requestFocus: state.requestFocus,
      incomingWaves: state.incomingWaves,
    })),
  );

  const liveWaves = useMemo(
    () => incomingWaves.filter((wave) => Date.now() - wave.at < INCOMING_WAVE_TTL_MS),
    // blinkOn 参与依赖：每次闪烁重算过期集合
    [incomingWaves, blinkOn],
  );

  useEffect(() => {
    if (frozen || liveWaves.length === 0) {
      return undefined;
    }
    const timer = window.setInterval(() => setBlinkOn((on) => !on), 500);
    return () => window.clearInterval(timer);
  }, [frozen, liveWaves.length]);

  const interactionKind = usePlanetViewStore((state) => state.interactionMode.kind);
  const interactionOrder = usePlanetViewStore((state) => (
    state.interactionMode.kind === 'unit_order' ? state.interactionMode.order : null
  ));

  const mapWidth = planet.map_width;
  const mapHeight = planet.map_height;
  const layout = useMemo(
    () => computeLayout(mapWidth, mapHeight),
    [mapWidth, mapHeight],
  );

  // 底图（地形 + 迷雾 + overview 密度）缓存：仅在 planet/fog/overview 变化时重建。
  useEffect(() => {
    if (mapWidth <= 0 || mapHeight <= 0) {
      return;
    }
    const canvas = baseCanvasRef.current ?? document.createElement("canvas");
    baseCanvasRef.current = canvas;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.floor(MINI_CSS * dpr));
    canvas.height = Math.max(1, Math.floor(MINI_CSS * dpr));
    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, MINI_CSS, MINI_CSS);
    // 太空底
    context.fillStyle = "#05080f";
    context.fillRect(0, 0, MINI_CSS, MINI_CSS);

    const { scale, offsetX, offsetY } = layout;
    const stride = Math.max(1, Math.floor(1 / scale));
    const block = Math.max(scale * stride, 0.75);

    for (let ty = 0; ty < mapHeight; ty += stride) {
      for (let tx = 0; tx < mapWidth; tx += stride) {
        const tile = getTerrainTile(planet, tx, ty);
        const fogState = getFogState(fog, tx, ty);
        let fill = terrainFill(tile);
        if (!fogState.visible) {
          fill = darken(fill, fogState.explored ? FOG_EXPLORED_ALPHA : FOG_UNEXPLORED_ALPHA);
        }
        context.fillStyle = fill;
        context.fillRect(
          offsetX + tx * scale,
          offsetY + ty * scale,
          block,
          block,
        );
      }
    }

    if (overview) {
      const cellsW = overview.cells_width || 0;
      const cellsH = overview.cells_height || 0;
      const step = Math.max(overview.step || 1, 1);
      const cellPx = Math.max(scale * step, 1.25);
      const drawDensity = (counts: number[][] | undefined, color: string) => {
        if (!counts || counts.length === 0) {
          return;
        }
        const max = counts.reduce((best, row) => Math.max(best, ...row), 0);
        if (max <= 0) {
          return;
        }
        for (let cy = 0; cy < cellsH; cy += 1) {
          for (let cx = 0; cx < cellsW; cx += 1) {
            const value = counts[cy]?.[cx] ?? 0;
            if (value <= 0) {
              continue;
            }
            context.globalAlpha = 0.25 + (value / max) * 0.55;
            context.fillStyle = color;
            context.fillRect(
              offsetX + cx * cellPx,
              offsetY + cy * cellPx,
              Math.max(cellPx - 0.5, 1),
              Math.max(cellPx - 0.5, 1),
            );
          }
        }
        context.globalAlpha = 1;
      };
      drawDensity(overview.resource_counts, "#d2c06f");
      drawDensity(overview.building_counts, "#2bd6c6");
      drawDensity(overview.unit_counts, "#91ff70");
    }

    // 全图边框
    context.strokeStyle = "rgba(57, 230, 208, 0.35)";
    context.lineWidth = 1;
    context.strokeRect(offsetX + 0.5, offsetY + 0.5, layout.drawWidth - 1, layout.drawHeight - 1);
  }, [fog, layout, mapHeight, mapWidth, overview, planet]);

  // 主层：清屏 → 贴底图 → 敌我标记（C3）→ 来袭波次 → 相机实时准星。
  useEffect(() => {
    const canvas = canvasRef.current;
    const base = baseCanvasRef.current;
    if (!canvas || !base) {
      return;
    }
    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, MINI_CSS, MINI_CSS);
    context.drawImage(base, 0, 0, MINI_CSS, MINI_CSS);

    const { scale, offsetX, offsetY } = layout;
    const dot = (x: number, y: number, color: string, size = 2) => {
      context.fillStyle = color;
      context.fillRect(offsetX + x * scale - size / 2, offsetY + y * scale - size / 2, size, size);
    };
    const buildingRect = (building: { position: { x: number; y: number; z: number } }, color: string, fallbackSize: number) => {
      const footprint = getBuildingFootprint(building as never);
      const width = footprint.width * scale;
      const height = footprint.height * scale;
      if (width < 2 || height < 2) {
        dot(building.position.x + footprint.width / 2, building.position.y + footprint.height / 2, color, fallbackSize);
        return;
      }
      context.fillStyle = color;
      context.fillRect(
        offsetX + building.position.x * scale,
        offsetY + building.position.y * scale,
        Math.max(width, 1.5),
        Math.max(height, 1.5),
      );
    };

    for (const building of Object.values(planet.buildings ?? {})) {
      if (building.owner_id !== session.playerId) continue;
      if (!getFogState(fog, Math.round(building.position.x), Math.round(building.position.y)).explored) continue;
      buildingRect(building, "#5ef7a1", 2.5);
    }
    for (const unit of Object.values(planet.units ?? {})) {
      const pos = { x: Math.round(unit.position.x), y: Math.round(unit.position.y) };
      if (!getFogState(fog, pos.x, pos.y).visible) continue;
      if (unit.owner_id === session.playerId) {
        dot(unit.position.x, unit.position.y, "#5fb0ff");
      } else if (isDarkFogUnit(unit)) {
        dot(unit.position.x, unit.position.y, "#ff5252", 2.5);
      } else {
        dot(unit.position.x, unit.position.y, "#ffa245");
      }
    }
    for (const force of runtime?.enemy_forces ?? []) {
      const pos = { x: Math.round(force.position.x), y: Math.round(force.position.y) };
      if (!getFogState(fog, pos.x, pos.y).visible) continue;
      dot(force.position.x, force.position.y, "#ff1744", 3);
    }

    for (const wave of liveWaves) {
      const fromX = offsetX + (wave.from.x + 0.5) * scale;
      const fromY = offsetY + (wave.from.y + 0.5) * scale;
      if (wave.target) {
        const toX = offsetX + (wave.target.x + 0.5) * scale;
        const toY = offsetY + (wave.target.y + 0.5) * scale;
        context.strokeStyle = "rgba(255, 23, 68, 0.9)";
        context.lineWidth = 1.25;
        context.beginPath();
        context.moveTo(fromX, fromY);
        context.lineTo(toX, toY);
        context.stroke();
      }
      if (blinkOn) {
        const focus = wave.target ?? wave.from;
        context.fillStyle = "#ff1744";
        context.beginPath();
        context.arc(offsetX + (focus.x + 0.5) * scale, offsetY + (focus.y + 0.5) * scale, 3, 0, Math.PI * 2);
        context.fill();
      }
    }

    // 相机实时准星 + 视野投影椭圆
    if (cameraLookAt) {
      drawCameraReticle(context, layout, cameraLookAt, cameraFovRadius);
    }
  }, [
    blinkOn,
    cameraFovRadius,
    cameraLookAt,
    fog,
    layout,
    liveWaves,
    mapHeight,
    mapWidth,
    planet,
    runtime,
    session.playerId,
  ]);

  /** 缩略图 CSS 坐标 → tile；越界返回 null。 */
  function tileAtClient(clientX: number, clientY: number): TilePoint | null {
    const canvas = canvasRef.current;
    if (!canvas) {
      return null;
    }
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    return miniTileAt(
      ((clientX - rect.left) / rect.width) * MINI_CSS,
      ((clientY - rect.top) / rect.height) * MINI_CSS,
      layout,
      mapWidth,
      mapHeight,
    );
  }

  function tileAt(event: React.MouseEvent<HTMLCanvasElement>): TilePoint | null {
    return tileAtClient(event.clientX, event.clientY);
  }

  function emitScrub(tile: TilePoint) {
    const prev = lastScrubTileRef.current;
    if (prev && prev.x === tile.x && prev.y === tile.y) {
      return;
    }
    lastScrubTileRef.current = tile;
    if (onScrubTile) {
      onScrubTile(tile);
    } else {
      requestFocus(tile);
    }
  }

  function handlePointerDown(event: React.PointerEvent<HTMLCanvasElement>) {
    if (event.button !== 0) {
      return;
    }
    const tile = tileAtClient(event.clientX, event.clientY);
    if (!tile) {
      return;
    }
    scrubbingRef.current = true;
    didScrubDragRef.current = false;
    lastScrubTileRef.current = tile;
    setScrubbing(true);
    setHoverTile(tile);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handlePointerMove(event: React.PointerEvent<HTMLCanvasElement>) {
    const tile = tileAtClient(event.clientX, event.clientY);
    setHoverTile(tile);
    if (!scrubbingRef.current || !tile) {
      return;
    }
    const prev = lastScrubTileRef.current;
    if (!prev || prev.x !== tile.x || prev.y !== tile.y) {
      didScrubDragRef.current = true;
      emitScrub(tile);
    }
  }

  function endScrub(event: React.PointerEvent<HTMLCanvasElement>) {
    if (!scrubbingRef.current) {
      return;
    }
    scrubbingRef.current = false;
    setScrubbing(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  }

  function handleClick(event: React.MouseEvent<HTMLCanvasElement>) {
    if (didScrubDragRef.current) {
      didScrubDragRef.current = false;
      return;
    }
    const tile = tileAt(event);
    if (tile) {
      requestFocus(tile);
    }
  }

  function handleContextMenu(event: React.MouseEvent<HTMLCanvasElement>) {
    event.preventDefault();
    const tile = tileAt(event);
    if (!tile) {
      return;
    }
    if (interactionKind === 'unit_order' && interactionOrder === 'attack_move' && onAttackMove) {
      if (!onAttackMove(tile)) {
        onOrderBlocked?.(`没有可接受攻击移动的单位：右键缩略图 (${tile.x},${tile.y}) 需要先在地图上选中单位`, tile);
      }
      return;
    }
    if (!onContextTile) {
      return;
    }
    if (!onContextTile(tile)) {
      onOrderBlocked?.(`没有选中的己方单位：右键缩略图 (${tile.x},${tile.y}) 需要先在地图上选中单位`, tile);
    }
  }

  // 小地图实测几何写进 CSS 变量（--planet-minimap-height / --planet-minimap-width）。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return undefined;
    }
    function report() {
      if (!root) {
        return;
      }
      const styles = document.documentElement.style;
      styles.setProperty('--planet-minimap-height', `${root.offsetHeight}px`);
      styles.setProperty('--planet-minimap-width', `${root.offsetWidth}px`);
    }
    report();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(report);
      observer.observe(root);
    } else {
      window.addEventListener('resize', report);
    }
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', report);
      const styles = document.documentElement.style;
      styles.removeProperty('--planet-minimap-height');
      styles.removeProperty('--planet-minimap-width');
    };
  }, []);

  if (mapWidth <= 0 || mapHeight <= 0) {
    return null;
  }

  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const devSize = Math.floor(MINI_CSS * dpr);

  return (
    <div
      className="planet-minimap"
      aria-hidden={false}
      ref={rootRef}
      data-planet-minimap
    >
      <div className="planet-minimap__frame">
        <canvas
          aria-label="行星缩略地图"
          className={`planet-minimap__canvas${scrubbing ? ' planet-minimap__canvas--scrubbing' : ''}`}
          height={devSize}
          onClick={handleClick}
          onContextMenu={handleContextMenu}
          onMouseLeave={() => setHoverTile(null)}
          onMouseMove={(event) => setHoverTile(tileAt(event))}
          onPointerCancel={endScrub}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endScrub}
          ref={canvasRef}
          role="img"
          width={devSize}
        />
        <span
          aria-hidden="true"
          className={`planet-minimap__reticle${cameraLookAt ? ' planet-minimap__reticle--subtle' : ''}`}
        />
      </div>
      <div className="planet-minimap__footer">
        <span aria-hidden="true" className={`planet-minimap__pip${liveWaves.length > 0 ? ' planet-minimap__pip--alert' : ''}`} />
        <span className="planet-minimap__label">
          {hoverTile
            ? `${hoverTile.x}, ${hoverTile.y}`
            : cameraLookAt
              ? `${Math.round(cameraLookAt.x)}, ${Math.round(cameraLookAt.y)}`
              : '缩略'}
        </span>
      </div>
    </div>
  );
}

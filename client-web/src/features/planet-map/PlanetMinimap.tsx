import { useEffect, useMemo, useRef, useState } from "react";

import type {
  FogMapView,
  PlanetOverviewView,
  PlanetRuntimeView,
  PlanetSceneView,
  SceneBounds,
  SurfacePatch,
} from "@shared/types";
import { useShallow } from "zustand/react/shallow";

import {
  getBuildingFootprint,
  getFogState,
  type PlanetRenderView,
  type TilePoint,
} from "@/features/planet-map/model";
import { isDarkFogUnit } from "@/features/planet-map/rts-commands";
import { INCOMING_WAVE_TTL_MS, usePlanetViewStore, type IncomingWave } from "@/features/planet-map/store";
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

const TERRAIN_UNKNOWN = 0;
const TERRAIN_BUILDABLE = 1;
const TERRAIN_BLOCKED = 2;
const TERRAIN_WATER = 3;
const TERRAIN_LAVA = 4;

/** 迷雾位掩码：bit0 = explored，bit1 = visible。 */
const FOG_EXPLORED_BIT = 1;
const FOG_VISIBLE_BIT = 2;

/** 迷雾叠加 alpha（与主地图一致：未探索近全黑，已探索未可见半暗）。 */
const FOG_UNEXPLORED_ALPHA = 0.86;
const FOG_EXPLORED_ALPHA = 0.42;

/** 与原色板一一对应的 RGB 三元组（按 TERRAIN_* 索引）。 */
const TERRAIN_RGB: readonly [number, number, number][] = [
  [26, 34, 54],  // unknown:   #1a2236
  [39, 52, 77],  // buildable: #27344d
  [15, 22, 37],  // blocked:   #0f1625
  [34, 91, 135], // water:     #225b87
  [154, 70, 36], // lava:      #9a4624
];

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 0x04;

function packRgba32(r: number, g: number, b: number, a: number): number {
  return IS_LITTLE_ENDIAN
    ? ((a << 24) | (b << 16) | (g << 8) | r) >>> 0
    : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
}

/** 预烘焙调色板：code = (terrainIdx << 2) | fogBits（共 5 × 4 = 20 项）。 */
const PALETTE_RGBA = new Uint8ClampedArray(20 * 4);
const PALETTE_U32 = new Uint32Array(20);
for (let t = 0; t < TERRAIN_RGB.length; t += 1) {
  const [br, bg, bb] = TERRAIN_RGB[t];
  for (let fogBits = 0; fogBits < 4; fogBits += 1) {
    const visible = (fogBits & FOG_VISIBLE_BIT) !== 0;
    const explored = (fogBits & FOG_EXPLORED_BIT) !== 0;
    const mix = visible ? 1 : 1 - (explored ? FOG_EXPLORED_ALPHA : FOG_UNEXPLORED_ALPHA);
    const r = Math.round(br * mix);
    const g = Math.round(bg * mix);
    const b = Math.round(bb * mix);
    const code = (t << 2) | fogBits;
    const off = code * 4;
    PALETTE_RGBA[off] = r;
    PALETTE_RGBA[off + 1] = g;
    PALETTE_RGBA[off + 2] = b;
    PALETTE_RGBA[off + 3] = 255;
    PALETTE_U32[code] = packRgba32(r, g, b, 255);
  }
}

const EMPTY_WAVES: IncomingWave[] = [];

function terrainShiftedCode(tile: string | undefined): number {
  switch (tile) {
    case "buildable": return TERRAIN_BUILDABLE << 2;
    case "blocked": return TERRAIN_BLOCKED << 2;
    case "water": return TERRAIN_WATER << 2;
    case "lava": return TERRAIN_LAVA << 2;
    default: return TERRAIN_UNKNOWN << 2;
  }
}

function boundsKey(bounds: SceneBounds | undefined): string {
  return bounds ? `${bounds.x},${bounds.y},${bounds.width},${bounds.height}` : "full";
}

function paintTerrainRect(
  codes: Uint8Array, gridW: number, gridH: number, mapWidth: number, mapHeight: number,
  stride: number, bx: number, by: number, bw: number, bh: number,
  terrain: string[][] | undefined,
): void {
  const x0 = Math.max(0, bx);
  const y0 = Math.max(0, by);
  const x1 = Math.min(mapWidth, bx + bw);
  const y1 = Math.min(mapHeight, by + bh);
  if (x0 >= x1 || y0 >= y1) return;
  const gx0 = stride === 1 ? x0 : Math.ceil(x0 / stride);
  const gy0 = stride === 1 ? y0 : Math.ceil(y0 / stride);
  const gx1 = Math.min(gridW, stride === 1 ? x1 : Math.ceil(x1 / stride));
  const gy1 = Math.min(gridH, stride === 1 ? y1 : Math.ceil(y1 / stride));
  for (let gy = gy0; gy < gy1; gy += 1) {
    const row = terrain?.[gy * stride - by];
    const rowOff = gy * gridW;
    if (!row) {
      codes.fill(0, rowOff + gx0, rowOff + gx1);
      continue;
    }
    if (stride === 1) {
      for (let gx = gx0; gx < gx1; gx += 1) {
        codes[rowOff + gx] = terrainShiftedCode(row[gx - bx]);
      }
    } else {
      for (let gx = gx0; gx < gx1; gx += 1) {
        codes[rowOff + gx] = terrainShiftedCode(row[gx * stride - bx]);
      }
    }
  }
}

function paintFogRect(
  codes: Uint8Array, gridW: number, gridH: number, mapWidth: number, mapHeight: number,
  stride: number, bx: number, by: number, bw: number, bh: number,
  visible: boolean[][] | undefined, explored: boolean[][] | undefined,
): void {
  const x0 = Math.max(0, bx);
  const y0 = Math.max(0, by);
  const x1 = Math.min(mapWidth, bx + bw);
  const y1 = Math.min(mapHeight, by + bh);
  if (x0 >= x1 || y0 >= y1) return;
  const gx0 = stride === 1 ? x0 : Math.ceil(x0 / stride);
  const gy0 = stride === 1 ? y0 : Math.ceil(y0 / stride);
  const gx1 = Math.min(gridW, stride === 1 ? x1 : Math.ceil(x1 / stride));
  const gy1 = Math.min(gridH, stride === 1 ? y1 : Math.ceil(y1 / stride));
  for (let gy = gy0; gy < gy1; gy += 1) {
    const ly = gy * stride - by;
    const vRow = visible?.[ly];
    const eRow = explored?.[ly];
    const rowOff = gy * gridW;
    if (!vRow && !eRow) {
      for (let gx = gx0; gx < gx1; gx += 1) codes[rowOff + gx] &= ~3;
      continue;
    }
    if (stride === 1) {
      for (let gx = gx0; gx < gx1; gx += 1) {
        const lx = gx - bx;
        const fogBits = (vRow?.[lx] ? FOG_VISIBLE_BIT : 0) | (eRow?.[lx] ? FOG_EXPLORED_BIT : 0);
        codes[rowOff + gx] = (codes[rowOff + gx] & ~3) | fogBits;
      }
    } else {
      for (let gx = gx0; gx < gx1; gx += 1) {
        const lx = gx * stride - bx;
        const fogBits = (vRow?.[lx] ? FOG_VISIBLE_BIT : 0) | (eRow?.[lx] ? FOG_EXPLORED_BIT : 0);
        codes[rowOff + gx] = (codes[rowOff + gx] & ~3) | fogBits;
      }
    }
  }
}

/**
 * 将地形与迷雾按与 getTerrainTile/getFogState 完全一致的优先级光栅化到紧凑编码缓冲：
 * 先写主窗口，再逆序覆写 surface_patches（使靠前补片优先生效，避免逐格 patches.find）。
 */
function rasterizeTerrainAndFog(
  codes: Uint8Array,
  gridW: number,
  gridH: number,
  mapWidth: number,
  mapHeight: number,
  stride: number,
  planetBounds: SceneBounds | undefined,
  planetTerrain: string[][] | undefined,
  planetPatches: SurfacePatch[] | undefined,
  fogBounds: SceneBounds | undefined,
  fogVisible: boolean[][] | undefined,
  fogExplored: boolean[][] | undefined,
  fogPatches: SurfacePatch[] | undefined,
): void {
  codes.fill(0);
  if (planetBounds) {
    paintTerrainRect(
      codes, gridW, gridH, mapWidth, mapHeight, stride,
      planetBounds.x, planetBounds.y, planetBounds.width, planetBounds.height,
      planetTerrain,
    );
    if (planetPatches) {
      for (let i = planetPatches.length - 1; i >= 0; i -= 1) {
        const p = planetPatches[i];
        paintTerrainRect(
          codes, gridW, gridH, mapWidth, mapHeight, stride,
          p.bounds.x, p.bounds.y, p.bounds.width, p.bounds.height,
          p.terrain,
        );
      }
    }
  } else {
    paintTerrainRect(
      codes, gridW, gridH, mapWidth, mapHeight, stride,
      0, 0, mapWidth, mapHeight,
      planetTerrain,
    );
  }

  if (fogBounds) {
    paintFogRect(
      codes, gridW, gridH, mapWidth, mapHeight, stride,
      fogBounds.x, fogBounds.y, fogBounds.width, fogBounds.height,
      fogVisible, fogExplored,
    );
    if (fogPatches) {
      for (let i = fogPatches.length - 1; i >= 0; i -= 1) {
        const p = fogPatches[i];
        paintFogRect(
          codes, gridW, gridH, mapWidth, mapHeight, stride,
          p.bounds.x, p.bounds.y, p.bounds.width, p.bounds.height,
          p.visible, p.explored,
        );
      }
    }
  } else if (fogVisible || fogExplored) {
    paintFogRect(
      codes, gridW, gridH, mapWidth, mapHeight, stride,
      0, 0, mapWidth, mapHeight,
      fogVisible, fogExplored,
    );
  }
}

function codesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  const len = a.length;
  const words = len >>> 2;
  if (words > 0 && a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
    const a32 = new Uint32Array(a.buffer, a.byteOffset, words);
    const b32 = new Uint32Array(b.buffer, b.byteOffset, words);
    for (let i = 0; i < words; i += 1) {
      if (a32[i] !== b32[i]) return false;
    }
  }
  for (let i = words << 2; i < len; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function writeMinimapPixels(target: Uint8ClampedArray, codes: Uint8Array): void {
  const count = codes.length;
  if (target.byteOffset % 4 === 0 && target.byteLength >= count * 4) {
    const out32 = new Uint32Array(target.buffer, target.byteOffset, count);
    for (let i = 0; i < count; i += 1) {
      out32[i] = PALETTE_U32[codes[i]];
    }
    return;
  }
  for (let i = 0; i < count; i += 1) {
    const srcOff = codes[i] * 4;
    const dstOff = i * 4;
    target[dstOff] = PALETTE_RGBA[srcOff];
    target[dstOff + 1] = PALETTE_RGBA[srcOff + 1];
    target[dstOff + 2] = PALETTE_RGBA[srcOff + 2];
    target[dstOff + 3] = 255;
  }
}

function mixHash(h: number, value: number): number {
  return Math.imul(h ^ (value | 0), 0x01000193) >>> 0;
}

function hashDensityMatrix(
  matrix: number[][] | undefined,
  cellsW: number,
  cellsH: number,
  h1: number,
  h2: number,
): [number, number] {
  if (!matrix || matrix.length === 0) {
    return [mixHash(h1, 0x9e3779b9), mixHash(h2, 0x85ebca6b)];
  }
  const rows = Math.min(cellsH, matrix.length);
  for (let cy = 0; cy < rows; cy += 1) {
    const row = matrix[cy];
    if (!row) continue;
    const cols = Math.min(cellsW, row.length);
    for (let cx = 0; cx < cols; cx += 1) {
      const value = row[cx] ?? 0;
      if (value > 0) {
        h1 = mixHash(h1, ((cy << 16) ^ (cx << 8) ^ value) >>> 0);
        h2 = Math.imul(h2 ^ (value + cx * 31 + cy * 131), 0x85ebca6b) >>> 0;
      }
    }
  }
  return [h1, h2];
}

function computeOverviewSignature(overview: PlanetOverviewView | undefined): string {
  if (!overview) return "";
  const cellsW = overview.cells_width || 0;
  const cellsH = overview.cells_height || 0;
  const step = Math.max(overview.step || 1, 1);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  [h1, h2] = hashDensityMatrix(overview.resource_counts, cellsW, cellsH, h1, h2);
  [h1, h2] = hashDensityMatrix(overview.building_counts, cellsW, cellsH, h1, h2);
  [h1, h2] = hashDensityMatrix(overview.unit_counts, cellsW, cellsH, h1, h2);
  return `${cellsW}x${cellsH}@${step}:${h1}:${h2}`;
}

interface BaseLayerCache {
  dpr: number;
  mapWidth: number;
  mapHeight: number;
  gridW: number;
  gridH: number;
  stride: number;
  planetTerrainRef: string[][] | undefined;
  planetBoundsKey: string;
  planetPatchesRef: SurfacePatch[] | undefined;
  fogVisibleRef: boolean[][] | undefined;
  fogExploredRef: boolean[][] | undefined;
  fogBoundsKey: string;
  fogPatchesRef: SurfacePatch[] | undefined;
  codes: Uint8Array;
  overviewRef: PlanetOverviewView | undefined;
  overviewSig: string;
  version: number;
}

interface ForegroundLayerCache {
  canvas: HTMLCanvasElement;
  devSize: number;
  dpr: number;
  baseVersion: number;
  scale: number;
  offsetX: number;
  offsetY: number;
  cameraLookAtX: number | null;
  cameraLookAtY: number | null;
  cameraFovRadius: number;
  blinkFlag: boolean;
  playerId: string;
  buildingsRef: PlanetRenderView["buildings"];
  unitsRef: PlanetRenderView["units"];
  enemyForcesRef: PlanetRuntimeView["enemy_forces"];
  liveWavesRef: IncomingWave[];
  h1: number;
  h2: number;
  count: number;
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
  const terrainCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const terrainImageDataRef = useRef<ImageData | null>(null);
  const scratchCodesRef = useRef<Uint8Array | null>(null);
  const baseCacheRef = useRef<BaseLayerCache | null>(null);
  const fgCacheRef = useRef<ForegroundLayerCache | null>(null);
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

  const liveWaves = useMemo(() => {
    if (incomingWaves.length === 0) {
      return EMPTY_WAVES;
    }
    return incomingWaves.filter((wave) => Date.now() - wave.at < INCOMING_WAVE_TTL_MS);
    // blinkOn 参与依赖：每次闪烁重算过期集合
  }, [incomingWaves, blinkOn]);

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

  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  const devSize = Math.max(1, Math.floor(MINI_CSS * dpr));

  // 拆出真正影响底图的字段，避免 planet/fog 外层对象随 /scene 刷新导致无效重绘。
  const planetTerrain = planet.terrain;
  const planetBounds = "bounds" in planet ? planet.bounds : undefined;
  const planetPatches = "bounds" in planet ? planet.surface_patches : undefined;
  const fogVisible = fog?.visible;
  const fogExplored = fog?.explored;
  const fogBounds = fog && "bounds" in fog ? fog.bounds : undefined;
  const fogPatches = fog && "bounds" in fog ? fog.surface_patches : undefined;

  const planetBuildings = planet.buildings;
  const planetUnits = planet.units;
  const enemyForces = runtime?.enemy_forces;
  const cameraLookAtX = cameraLookAt ? cameraLookAt.x : null;
  const cameraLookAtY = cameraLookAt ? cameraLookAt.y : null;

  // 底图（地形 + 迷雾 + overview 密度）缓存：
  // 1) 通过 ImageData 一次性写入离屏像素缓冲，彻底替代 ~8000 次逐格 fillRect；
  // 2) 对地形/迷雾实际内容编码与 overview 签名做比对，内容无变化时完全跳过底图重绘。
  useEffect(() => {
    if (mapWidth <= 0 || mapHeight <= 0) {
      return;
    }
    const { scale, offsetX, offsetY } = layout;
    const stride = Math.max(1, Math.floor(1 / scale));
    const gridW = Math.max(1, Math.ceil(mapWidth / stride));
    const gridH = Math.max(1, Math.ceil(mapHeight / stride));
    const pixelCount = gridW * gridH;

    const pBoundsKey = boundsKey(planetBounds);
    const fBoundsKey = boundsKey(fogBounds);
    const prev = baseCacheRef.current;

    const sameLayoutAndSize = prev !== null
      && prev.dpr === dpr
      && prev.mapWidth === mapWidth
      && prev.mapHeight === mapHeight
      && prev.gridW === gridW
      && prev.gridH === gridH
      && prev.stride === stride;

    const sameTerrainFogRefs = sameLayoutAndSize
      && prev.planetTerrainRef === planetTerrain
      && prev.planetBoundsKey === pBoundsKey
      && prev.planetPatchesRef === planetPatches
      && prev.fogVisibleRef === fogVisible
      && prev.fogExploredRef === fogExplored
      && prev.fogBoundsKey === fBoundsKey
      && prev.fogPatchesRef === fogPatches;

    const sameOverviewRef = sameLayoutAndSize && prev.overviewRef === overview;

    if (sameTerrainFogRefs && sameOverviewRef) {
      return;
    }

    let terrainFogChanged = !sameLayoutAndSize;
    let activeCodes: Uint8Array;
    if (sameTerrainFogRefs && prev) {
      activeCodes = prev.codes;
    } else {
      let scratch = scratchCodesRef.current;
      if (!scratch || scratch.length !== pixelCount) {
        scratch = new Uint8Array(pixelCount);
        scratchCodesRef.current = scratch;
      }
      rasterizeTerrainAndFog(
        scratch, gridW, gridH, mapWidth, mapHeight, stride,
        planetBounds, planetTerrain, planetPatches,
        fogBounds, fogVisible, fogExplored, fogPatches,
      );
      if (sameLayoutAndSize && prev && codesEqual(prev.codes, scratch)) {
        activeCodes = prev.codes;
        terrainFogChanged = false;
      } else {
        scratchCodesRef.current = prev && prev.codes.length === pixelCount ? prev.codes : null;
        activeCodes = scratch;
        terrainFogChanged = true;
      }
    }

    const overviewSig = sameOverviewRef && prev
      ? prev.overviewSig
      : computeOverviewSignature(overview);
    const overviewChanged = !sameLayoutAndSize || !prev || overviewSig !== prev.overviewSig;

    if (!terrainFogChanged && !overviewChanged && prev) {
      prev.planetTerrainRef = planetTerrain;
      prev.planetBoundsKey = pBoundsKey;
      prev.planetPatchesRef = planetPatches;
      prev.fogVisibleRef = fogVisible;
      prev.fogExploredRef = fogExplored;
      prev.fogBoundsKey = fBoundsKey;
      prev.fogPatchesRef = fogPatches;
      prev.overviewRef = overview;
      return;
    }

    const terrainCanvas = terrainCanvasRef.current ?? document.createElement("canvas");
    terrainCanvasRef.current = terrainCanvas;
    if (terrainFogChanged || terrainCanvas.width !== gridW || terrainCanvas.height !== gridH) {
      if (terrainCanvas.width !== gridW) terrainCanvas.width = gridW;
      if (terrainCanvas.height !== gridH) terrainCanvas.height = gridH;
      const terrainCtx = terrainCanvas.getContext("2d");
      if (
        terrainCtx
        && typeof terrainCtx.createImageData === "function"
        && typeof terrainCtx.putImageData === "function"
      ) {
        let imageData = terrainImageDataRef.current;
        if (!imageData || imageData.width !== gridW || imageData.height !== gridH) {
          imageData = terrainCtx.createImageData(gridW, gridH);
          terrainImageDataRef.current = imageData;
        }
        writeMinimapPixels(imageData.data, activeCodes);
        terrainCtx.putImageData(imageData, 0, 0);
      }
    }

    const canvas = baseCanvasRef.current ?? document.createElement("canvas");
    baseCanvasRef.current = canvas;
    if (canvas.width !== devSize) canvas.width = devSize;
    if (canvas.height !== devSize) canvas.height = devSize;
    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, MINI_CSS, MINI_CSS);
    // 太空底
    context.fillStyle = "#05080f";
    context.fillRect(0, 0, MINI_CSS, MINI_CSS);

    const prevSmoothing = context.imageSmoothingEnabled;
    context.imageSmoothingEnabled = false;
    context.drawImage(
      terrainCanvas,
      0,
      0,
      Math.min(gridW, mapWidth / stride),
      Math.min(gridH, mapHeight / stride),
      offsetX,
      offsetY,
      layout.drawWidth,
      layout.drawHeight,
    );
    context.imageSmoothingEnabled = prevSmoothing;

    if (overview) {
      const cellsW = overview.cells_width || 0;
      const cellsH = overview.cells_height || 0;
      const step = Math.max(overview.step || 1, 1);
      const cellPx = Math.max(scale * step, 1.25);
      const rectSize = Math.max(cellPx - 0.5, 1);
      const drawDensity = (counts: number[][] | undefined, color: string) => {
        if (!counts || counts.length === 0) return;
        const rows = Math.min(cellsH, counts.length);
        let max = 0;
        for (let cy = 0; cy < rows; cy += 1) {
          const row = counts[cy];
          if (!row) continue;
          const cols = Math.min(cellsW, row.length);
          for (let cx = 0; cx < cols; cx += 1) {
            const v = row[cx] ?? 0;
            if (v > max) max = v;
          }
        }
        if (max <= 0) return;
        context.fillStyle = color;
        for (let cy = 0; cy < rows; cy += 1) {
          const row = counts[cy];
          if (!row) continue;
          const cols = Math.min(cellsW, row.length);
          const py = offsetY + cy * cellPx;
          for (let cx = 0; cx < cols; cx += 1) {
            const value = row[cx] ?? 0;
            if (value <= 0) continue;
            context.globalAlpha = 0.25 + (value / max) * 0.55;
            context.fillRect(offsetX + cx * cellPx, py, rectSize, rectSize);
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

    baseCacheRef.current = {
      dpr,
      mapWidth,
      mapHeight,
      gridW,
      gridH,
      stride,
      planetTerrainRef: planetTerrain,
      planetBoundsKey: pBoundsKey,
      planetPatchesRef: planetPatches,
      fogVisibleRef: fogVisible,
      fogExploredRef: fogExplored,
      fogBoundsKey: fBoundsKey,
      fogPatchesRef: fogPatches,
      codes: activeCodes,
      overviewRef: overview,
      overviewSig,
      version: (prev?.version ?? 0) + 1,
    };
  }, [
    devSize,
    dpr,
    fogBounds,
    fogExplored,
    fogPatches,
    fogVisible,
    layout,
    mapHeight,
    mapWidth,
    overview,
    planetBounds,
    planetPatches,
    planetTerrain,
  ]);

  // 主层：清屏 → 贴底图 → 敌我标记（C3）→ 来袭波次 → 相机实时准星。
  useEffect(() => {
    const canvas = canvasRef.current;
    const base = baseCanvasRef.current;
    const baseCache = baseCacheRef.current;
    if (!canvas || !base || !baseCache) {
      return;
    }

    const { scale, offsetX, offsetY } = layout;
    const fovNorm = cameraFovRadius ?? -1;
    const blinkFlag = liveWaves.length > 0 ? blinkOn : true;
    const prevFg = fgCacheRef.current;

    const sameFgScalars = prevFg !== null
      && prevFg.canvas === canvas
      && prevFg.devSize === devSize
      && prevFg.dpr === dpr
      && prevFg.baseVersion === baseCache.version
      && prevFg.scale === scale
      && prevFg.offsetX === offsetX
      && prevFg.offsetY === offsetY
      && prevFg.cameraLookAtX === cameraLookAtX
      && prevFg.cameraLookAtY === cameraLookAtY
      && prevFg.cameraFovRadius === fovNorm
      && prevFg.blinkFlag === blinkFlag
      && prevFg.playerId === session.playerId;

    if (
      sameFgScalars
      && prevFg.buildingsRef === planetBuildings
      && prevFg.unitsRef === planetUnits
      && prevFg.enemyForcesRef === enemyForces
      && prevFg.liveWavesRef === liveWaves
    ) {
      return;
    }

    const useCodeLookup = baseCache.stride === 1;
    const gridW = baseCache.gridW;
    const gridH = baseCache.gridH;
    const codes = baseCache.codes;
    const isExploredAt = (rx: number, ry: number): boolean => {
      if (useCodeLookup && rx >= 0 && ry >= 0 && rx < gridW && ry < gridH) {
        return (codes[ry * gridW + rx] & FOG_EXPLORED_BIT) !== 0;
      }
      return getFogState(fog, rx, ry).explored;
    };
    const isVisibleAt = (rx: number, ry: number): boolean => {
      if (useCodeLookup && rx >= 0 && ry >= 0 && rx < gridW && ry < gridH) {
        return (codes[ry * gridW + rx] & FOG_VISIBLE_BIT) !== 0;
      }
      return getFogState(fog, rx, ry).visible;
    };

    // 轻量前景指纹：静止期 /scene 刷新若建筑/单位/敌情/波次坐标与状态无变化则跳过前景重绘。
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b1;
    let count = 0;

    if (planetBuildings) {
      for (const id in planetBuildings) {
        const building = planetBuildings[id];
        if (building.owner_id !== session.playerId) continue;
        const rx = Math.round(building.position.x);
        const ry = Math.round(building.position.y);
        if (!isExploredAt(rx, ry)) continue;
        const fp = getBuildingFootprint(building as never);
        h1 = mixHash(h1, 1);
        h1 = mixHash(h1, Math.round(building.position.x * 16));
        h1 = mixHash(h1, Math.round(building.position.y * 16));
        h2 = mixHash(h2, (fp.width << 8) | fp.height);
        count += 1;
      }
    }
    if (planetUnits) {
      for (const id in planetUnits) {
        const unit = planetUnits[id];
        const rx = Math.round(unit.position.x);
        const ry = Math.round(unit.position.y);
        if (!isVisibleAt(rx, ry)) continue;
        const kind = unit.owner_id === session.playerId ? 2 : isDarkFogUnit(unit) ? 3 : 4;
        h1 = mixHash(h1, kind);
        h1 = mixHash(h1, Math.round(unit.position.x * 16));
        h2 = mixHash(h2, Math.round(unit.position.y * 16) ^ (kind << 20));
        count += 1;
      }
    }
    if (enemyForces) {
      for (let i = 0; i < enemyForces.length; i += 1) {
        const force = enemyForces[i];
        const rx = Math.round(force.position.x);
        const ry = Math.round(force.position.y);
        if (!isVisibleAt(rx, ry)) continue;
        h1 = mixHash(h1, 5);
        h1 = mixHash(h1, Math.round(force.position.x * 16));
        h2 = mixHash(h2, Math.round(force.position.y * 16));
        count += 1;
      }
    }
    for (let i = 0; i < liveWaves.length; i += 1) {
      const wave = liveWaves[i];
      h1 = mixHash(h1, 6);
      h1 = mixHash(h1, Math.round(wave.from.x * 16));
      h1 = mixHash(h1, Math.round(wave.from.y * 16));
      if (wave.target) {
        h2 = mixHash(h2, Math.round(wave.target.x * 16));
        h2 = mixHash(h2, Math.round(wave.target.y * 16));
      }
      count += 1;
    }

    if (sameFgScalars && prevFg.h1 === h1 && prevFg.h2 === h2 && prevFg.count === count) {
      prevFg.buildingsRef = planetBuildings;
      prevFg.unitsRef = planetUnits;
      prevFg.enemyForcesRef = enemyForces;
      prevFg.liveWavesRef = liveWaves;
      return;
    }

    const context = canvas.getContext("2d");
    if (!context) {
      return;
    }
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    context.clearRect(0, 0, MINI_CSS, MINI_CSS);
    context.drawImage(base, 0, 0, MINI_CSS, MINI_CSS);

    let activeFill = "";
    const setFill = (color: string) => {
      if (activeFill !== color) {
        context.fillStyle = color;
        activeFill = color;
      }
    };
    const dot = (x: number, y: number, color: string, size = 2) => {
      setFill(color);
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
      setFill(color);
      context.fillRect(
        offsetX + building.position.x * scale,
        offsetY + building.position.y * scale,
        Math.max(width, 1.5),
        Math.max(height, 1.5),
      );
    };

    if (planetBuildings) {
      for (const id in planetBuildings) {
        const building = planetBuildings[id];
        if (building.owner_id !== session.playerId) continue;
        if (!isExploredAt(Math.round(building.position.x), Math.round(building.position.y))) continue;
        buildingRect(building, "#5ef7a1", 2.5);
      }
    }
    if (planetUnits) {
      for (const id in planetUnits) {
        const unit = planetUnits[id];
        if (!isVisibleAt(Math.round(unit.position.x), Math.round(unit.position.y))) continue;
        if (unit.owner_id === session.playerId) {
          dot(unit.position.x, unit.position.y, "#5fb0ff");
        } else if (isDarkFogUnit(unit)) {
          dot(unit.position.x, unit.position.y, "#ff5252", 2.5);
        } else {
          dot(unit.position.x, unit.position.y, "#ffa245");
        }
      }
    }
    if (enemyForces) {
      for (let i = 0; i < enemyForces.length; i += 1) {
        const force = enemyForces[i];
        if (!isVisibleAt(Math.round(force.position.x), Math.round(force.position.y))) continue;
        dot(force.position.x, force.position.y, "#ff1744", 3);
      }
    }

    for (let i = 0; i < liveWaves.length; i += 1) {
      const wave = liveWaves[i];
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
        setFill("#ff1744");
        context.beginPath();
        context.arc(offsetX + (focus.x + 0.5) * scale, offsetY + (focus.y + 0.5) * scale, 3, 0, Math.PI * 2);
        context.fill();
      }
    }

    // 相机实时准星 + 视野投影椭圆
    if (cameraLookAtX !== null && cameraLookAtY !== null) {
      drawCameraReticle(context, layout, { x: cameraLookAtX, y: cameraLookAtY }, cameraFovRadius);
    }

    fgCacheRef.current = {
      canvas,
      devSize,
      dpr,
      baseVersion: baseCache.version,
      scale,
      offsetX,
      offsetY,
      cameraLookAtX,
      cameraLookAtY,
      cameraFovRadius: fovNorm,
      blinkFlag,
      playerId: session.playerId,
      buildingsRef: planetBuildings,
      unitsRef: planetUnits,
      enemyForcesRef: enemyForces,
      liveWavesRef: liveWaves,
      h1,
      h2,
      count,
    };
  }, [
    blinkOn,
    cameraFovRadius,
    cameraLookAtX,
    cameraLookAtY,
    devSize,
    dpr,
    enemyForces,
    fog,
    fogBounds,
    fogExplored,
    fogPatches,
    fogVisible,
    layout,
    liveWaves,
    mapHeight,
    mapWidth,
    overview,
    planetBounds,
    planetBuildings,
    planetPatches,
    planetTerrain,
    planetUnits,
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

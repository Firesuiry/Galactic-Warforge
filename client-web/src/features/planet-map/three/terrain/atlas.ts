/**
 * 地表属性图集（第 23 轮 3A 画质地表分支）。
 *
 * 每格烘焙四张 RGBA8 图（全局 overview + 场景窗口 local，同一套通道语义）：
 * - `color`：宏观色（远景/纹理淡出时用，sRGB 编码）；
 * - `properties`：R 水、G 岩、B 已探索、A 可见（与旧版一致）；
 * - `heat`：R 到岩浆的归一化热度、G 到水的归一化距离、B 服务端 height、A 到未知区的格数渐变；
 * - `sdf`：平滑类别场（R 水面 / G 岩性 / B 岩浆 / A 到未知区），格间边界靠它做亚格过渡。
 *
 * 所有值只由玩家可见的服务端数据推导；未知格的 terrain/height 从不写入。
 */
import * as THREE from 'three';
import { surfaceStep, type SurfaceDirection } from '@shared/surface';
import { getFogState, getTerrainTile, type PlanetRenderView } from '../../model';
import type { FogMapView, PlanetSceneView } from '@shared/types';
import { ROCK_TERRAINS, WATER_TERRAINS } from './biome';

export type SurfaceSample = { terrain: string; explored: boolean; visible: boolean; height?: number };
export type SampleAt = (x: number, y: number) => SurfaceSample;

export interface AtlasSet {
  color: THREE.DataTexture;
  properties: THREE.DataTexture;
  heat: THREE.DataTexture;
  /** 平滑类别场（0 为等值线，范围 ±0.5）：R 水面、G 岩性、B 岩浆、A 到未知区。
   *  着色器用它做亚格边界：等值线被均值核磨圆、跨格连续，不再沿格边走方块（L15）。 */
  sdf: THREE.DataTexture;
  /** 增量重建用：三个类别的格级掩码与平滑场（下次构建只重算变化格附近）。 */
  masks?: CategoryMasks;
  waterField?: Float32Array;
  rockField?: Float32Array;
  lavaField?: Float32Array;
  /** 逐格原始数据与逐格字节（增量重建时按脏区拷贝/重算）。 */
  raw?: AtlasRaw;
}

/** 宏观色（线性 0..1）：纹理未就绪/远景时使用；与校准后的电影级矿岩地层同口径，sRGB 编码写进图集。 */
export const FINISH_COLORS: Record<string, [number, number, number]> = {
  buildable: [0.19, 0.22, 0.14], plains: [0.19, 0.22, 0.14], plain: [0.19, 0.22, 0.14],
  grass: [0.22, 0.26, 0.15], grassland: [0.22, 0.26, 0.15], forest: [0.16, 0.21, 0.14],
  blocked: [0.12, 0.12, 0.13], rock: [0.12, 0.12, 0.13], mountain: [0.12, 0.12, 0.13], mountains: [0.12, 0.12, 0.13],
  water: [0.012, 0.055, 0.075], sea: [0.012, 0.055, 0.075], ocean: [0.012, 0.055, 0.075],
  desert: [0.34, 0.30, 0.23], sand: [0.34, 0.30, 0.23],
  ice: [0.62, 0.76, 0.80], snow: [0.86, 0.89, 0.93],
  swamp: [0.16, 0.20, 0.15], lava: [0.62, 0.22, 0.10],
};
export const UNKNOWN_COLOR: [number, number, number] = [0.21, 0.27, 0.33];

/** 土壤类地形的岩性占比（与旧版 FINISHES 的数值一致，供临水沙泥/焦土与岩脊细节按比例混合）。 */
const SOIL_ROCK_FRACTION: Record<string, number> = {
  buildable: 0.15, plains: 0.15, plain: 0.15, grass: 0.1, grassland: 0.1, forest: 0.2,
  desert: 0.3, sand: 0.2, ice: 0.3, snow: 0.3, swamp: 0.1,
};

/**
 * 属性位：水 = 1；岩 = 0..1 的「岩性占比」（着色器按 > 0.5 选玄武岩，其余当土壤）。
 * 只对已探索格写入：未探索格的两个通道恒为 0，否则水/岩位会泄露隐藏地形。
 */
export function finishFlags(terrain: string): { water: number; rock: number } {
  if (WATER_TERRAINS.has(terrain)) return { water: 1, rock: 0 };
  if (ROCK_TERRAINS.has(terrain)) return { water: 0, rock: 1 };
  if (terrain === 'lava') return { water: 0, rock: 1 };
  return { water: 0, rock: SOIL_ROCK_FRACTION[terrain] ?? 0 };
}

/** 单个类别掩码（按格）；1 = 内侧。三个类别各一份，供平滑场与单格保留共用。 */
interface CategoryMasks { water: Uint8Array; rock: Uint8Array; lava: Uint8Array }

/** 每格的超采样倍数：4×4 在保持圆润亚格海岸线的同时减少 75% SDF 计算量与显存。 */
export const SDF_SUPERSAMPLE = 4;

function srgbByte(value: number) {
  const linear = Math.min(1, Math.max(0, value));
  const srgb = linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055;
  return Math.round(srgb * 255);
}

/** 预计算的地形属性查表，消除热循环里的字符串哈希与 Math.pow。 */
const TERRAIN_ID_UNKNOWN = 0;
const TERRAIN_ID_FALLBACK = 12;
const TERRAIN_ID_BY_NAME: Record<string, number> = Object.assign(Object.create(null), {
  unknown: 0,
  buildable: 1, plains: 1, plain: 1,
  grass: 2, grassland: 2,
  forest: 3,
  blocked: 4, rock: 4, mountain: 4, mountains: 4,
  water: 5, sea: 5, ocean: 5,
  desert: 6,
  sand: 7,
  ice: 8,
  snow: 9,
  swamp: 10,
  lava: 11,
});
const TERRAIN_CANONICAL: readonly string[] = [
  'unknown', 'buildable', 'grass', 'forest', 'blocked', 'water',
  'desert', 'sand', 'ice', 'snow', 'swamp', 'lava', '__fallback__',
];
const TERRAIN_WATER_MASK = new Uint8Array(TERRAIN_CANONICAL.length);
const TERRAIN_ROCK_MASK = new Uint8Array(TERRAIN_CANONICAL.length);
const TERRAIN_LAVA_MASK = new Uint8Array(TERRAIN_CANONICAL.length);
const TERRAIN_PROP_R = new Uint8Array(TERRAIN_CANONICAL.length);
const TERRAIN_PROP_G = new Uint8Array(TERRAIN_CANONICAL.length);
const TERRAIN_COLOR_R = new Uint8Array(TERRAIN_CANONICAL.length);
const TERRAIN_COLOR_G = new Uint8Array(TERRAIN_CANONICAL.length);
const TERRAIN_COLOR_B = new Uint8Array(TERRAIN_CANONICAL.length);

for (let id = 0; id < TERRAIN_CANONICAL.length; id++) {
  const name = TERRAIN_CANONICAL[id];
  const color = name === 'unknown' ? UNKNOWN_COLOR : (FINISH_COLORS[name] ?? FINISH_COLORS.buildable);
  const flags = finishFlags(name);
  TERRAIN_WATER_MASK[id] = WATER_TERRAINS.has(name) ? 1 : 0;
  TERRAIN_ROCK_MASK[id] = flags.rock >= 0.5 ? 1 : 0;
  TERRAIN_LAVA_MASK[id] = name === 'lava' ? 1 : 0;
  TERRAIN_PROP_R[id] = Math.round(flags.water * 255);
  TERRAIN_PROP_G[id] = Math.round(flags.rock * 255);
  TERRAIN_COLOR_R[id] = srgbByte(color[0]);
  TERRAIN_COLOR_G[id] = srgbByte(color[1]);
  TERRAIN_COLOR_B[id] = srgbByte(color[2]);
}

const UNKNOWN_COLOR_R = srgbByte(UNKNOWN_COLOR[0]);
const UNKNOWN_COLOR_G = srgbByte(UNKNOWN_COLOR[1]);
const UNKNOWN_COLOR_B = srgbByte(UNKNOWN_COLOR[2]);
const DEFAULT_HEIGHT_BYTE = Math.round(255 * 0.35);

const DIST5_HEAT_BYTE = new Uint8Array(256);
for (let d = 0; d < 256; d++) {
  DIST5_HEAT_BYTE[d] = Math.round(255 * Math.max(0, 1 - (d === 255 ? 5 : d) / 5));
}

/** 单格保留径向核（模块级预计算一次，避免每次构建重复 Math.hypot）。 */
const OWN_CELL_KERNEL = (() => {
  const S = SDF_SUPERSAMPLE;
  const kernel = new Float32Array(S * S);
  for (let ty = 0; ty < S; ty++) {
    for (let tx = 0; tx < S; tx++) {
      const distance = Math.min(1, Math.hypot(tx + 0.5 - S / 2, ty + 0.5 - S / 2) / (S / 2));
      kernel[ty * S + tx] = 0.5 - 0.30 * distance * distance;
    }
  }
  return kernel;
})();

function terrainToId(terrain: string): number {
  const id = TERRAIN_ID_BY_NAME[terrain];
  return id !== undefined ? id : TERRAIN_ID_FALLBACK;
}

/** 复用纹理引用计数：保证无变化/同尺寸增量复用 DataTexture 时调用方安全 disposeAtlas(old)。 */
const textureRefCounts = new WeakMap<THREE.DataTexture, number>();
const disposedAtlases = new WeakSet<AtlasSet>();

function dataTexture(bytes: Uint8Array, width: number, height: number, linear = false) {
  const texture = new THREE.DataTexture(bytes, width, height, THREE.RGBAFormat);
  // Linear values are baked below; data texture rows follow the six-face atlas.
  texture.colorSpace = THREE.NoColorSpace;
  // 逐格类别数据必须最近邻（插值会造出不存在的类别）；SDF 相反——它的亚格边界
  // 完全靠硬件双线性插值，用最近邻就又退回沿格边的方块（L15）。
  texture.minFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  texture.magFilter = linear ? THREE.LinearFilter : THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  textureRefCounts.set(texture, 1);
  return texture;
}

function retainTexture(texture: THREE.DataTexture): THREE.DataTexture {
  const count = textureRefCounts.get(texture) ?? 0;
  textureRefCounts.set(texture, count + 1);
  return texture;
}

function releaseTexture(texture: THREE.DataTexture) {
  const count = textureRefCounts.get(texture);
  if (count === undefined) {
    texture.dispose();
    return;
  }
  if (count <= 1) {
    textureRefCounts.delete(texture);
    texture.dispose();
  } else {
    textureRefCounts.set(texture, count - 1);
  }
}

function isAtlasAlive(atlas: AtlasSet): boolean {
  return !disposedAtlases.has(atlas)
    && (textureRefCounts.get(atlas.color) ?? 0) > 0
    && (textureRefCounts.get(atlas.properties) ?? 0) > 0
    && (textureRefCounts.get(atlas.heat) ?? 0) > 0
    && (textureRefCounts.get(atlas.sdf) ?? 0) > 0;
}

/** 模块级复用缓冲池：消除高频刷新/平移时的 Float32Array 与 BFS 队列分配和 GC 抖动。 */
let scratchSeed = new Float32Array(0);
let scratchBufA = new Float32Array(0);
let scratchBufB = new Float32Array(0);
let scratchColSum = new Float64Array(0);
let scratchBfsQueue = new Int32Array(0);
let scratchTerrainIds = new Uint8Array(0);
let scratchStates = new Uint8Array(0);
let scratchHeights = new Uint8Array(0);
let scratchEdge = new Float32Array(0);
let scratchWaterMask = new Uint8Array(0);
let scratchRockMask = new Uint8Array(0);
let scratchLavaMask = new Uint8Array(0);
let scratchEdgeDist = new Uint8Array(0);
let scratchLocalDist = new Uint8Array(0);

function ensureF32(buf: Float32Array<ArrayBuffer>, len: number): Float32Array<ArrayBuffer> {
  return buf.length >= len ? buf : new Float32Array(len);
}
function ensureF64(buf: Float64Array<ArrayBuffer>, len: number): Float64Array<ArrayBuffer> {
  return buf.length >= len ? buf : new Float64Array(len);
}
function ensureU8(buf: Uint8Array<ArrayBuffer>, len: number): Uint8Array<ArrayBuffer> {
  return buf.length >= len ? buf : new Uint8Array(len);
}
function ensureI32(buf: Int32Array<ArrayBuffer>, len: number): Int32Array<ArrayBuffer> {
  return buf.length >= len ? buf : new Int32Array(len);
}

/**
 * 跨面邻接的距离场（4 邻接 BFS，只在给定矩形内传播；矩形外当作「无数据」不参与）。
 * - 使用复用 Int32Array 索引队列，零临时数组扩容与对象分配；
 * - 面内四邻域直接用整数坐标计算，仅在面边界才调用 surfaceStep。
 */
function distanceFieldFromMask(
  width: number, height: number, boundsX: number, boundsY: number,
  seedMask: Uint8Array, seedValue: number, faceSize: number, maxDistance: number,
  crossFace: boolean, out: Uint8Array,
): Uint8Array {
  const total = width * height;
  out.fill(255, 0, total);
  scratchBfsQueue = ensureI32(scratchBfsQueue, total);
  const queue = scratchBfsQueue;
  let head = 0;
  let tail = 0;
  for (let i = 0; i < total; i++) {
    if (seedMask[i] === seedValue) {
      out[i] = 0;
      queue[tail++] = i;
    }
  }
  if (tail === 0 || tail === total) return out;

  const canFastFace = crossFace && faceSize > 0;
  while (head < tail) {
    const index = queue[head++];
    const current = out[index];
    if (current >= maxDistance) continue;
    const nextDist = current + 1;
    const y = (index / width) | 0;
    const x = index - y * width;

    if (!crossFace) {
      if (y > 0) {
        const n = index - width;
        if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
      }
      if (x + 1 < width) {
        const n = index + 1;
        if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
      }
      if (y + 1 < height) {
        const n = index + width;
        if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
      }
      if (x > 0) {
        const n = index - 1;
        if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
      }
      continue;
    }

    const wx = boundsX + x;
    const wy = boundsY + y;
    if (canFastFace) {
      let fx = Math.floor((wx + 0.5) / faceSize);
      if (fx < 0) fx = 0; else if (fx > 2) fx = 2;
      let fy = Math.floor((wy + 0.5) / faceSize);
      if (fy < 0) fy = 0; else if (fy > 1) fy = 1;
      const localX = wx - fx * faceSize;
      const localY = wy - fy * faceSize;
      const inX = localX >= 0 && localX < faceSize;
      const inY = localY >= 0 && localY < faceSize;

      // north (0, -1)
      if (inX && localY - 1 >= 0 && localY - 1 < faceSize) {
        if (y > 0) {
          const n = index - width;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      } else {
        const tile = surfaceStep({ x: wx, y: wy }, 'north', faceSize).tile;
        const lx = tile.x - boundsX, ly = tile.y - boundsY;
        if (lx >= 0 && ly >= 0 && lx < width && ly < height) {
          const n = ly * width + lx;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      }
      // east (1, 0)
      if (inY && localX + 1 >= 0 && localX + 1 < faceSize) {
        if (x + 1 < width) {
          const n = index + 1;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      } else {
        const tile = surfaceStep({ x: wx, y: wy }, 'east', faceSize).tile;
        const lx = tile.x - boundsX, ly = tile.y - boundsY;
        if (lx >= 0 && ly >= 0 && lx < width && ly < height) {
          const n = ly * width + lx;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      }
      // south (0, 1)
      if (inX && localY + 1 >= 0 && localY + 1 < faceSize) {
        if (y + 1 < height) {
          const n = index + width;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      } else {
        const tile = surfaceStep({ x: wx, y: wy }, 'south', faceSize).tile;
        const lx = tile.x - boundsX, ly = tile.y - boundsY;
        if (lx >= 0 && ly >= 0 && lx < width && ly < height) {
          const n = ly * width + lx;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      }
      // west (-1, 0)
      if (inY && localX - 1 >= 0 && localX - 1 < faceSize) {
        if (x > 0) {
          const n = index - 1;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      } else {
        const tile = surfaceStep({ x: wx, y: wy }, 'west', faceSize).tile;
        const lx = tile.x - boundsX, ly = tile.y - boundsY;
        if (lx >= 0 && ly >= 0 && lx < width && ly < height) {
          const n = ly * width + lx;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      }
    } else {
      const dirs: readonly SurfaceDirection[] = ['north', 'east', 'south', 'west'];
      for (let d = 0; d < 4; d++) {
        const tile = surfaceStep({ x: wx, y: wy }, dirs[d], faceSize).tile;
        const lx = tile.x - boundsX, ly = tile.y - boundsY;
        if (lx >= 0 && ly >= 0 && lx < width && ly < height) {
          const n = ly * width + lx;
          if (out[n] > nextDist) { out[n] = nextDist; queue[tail++] = n; }
        }
      }
    }
  }
  return out;
}

/**
 * 局部变更的距离场增量更新（maxDistance 半径内精确等价于全图 crossFace BFS）：
 * 仅当受影响矩形 aff（脏盒 ± maxDistance）距离所有立方体面缝均严格 >= maxDistance
 * 且面积小于全图一半时启用；否则返回 null 由调用方回退到全图 BFS。
 */
function tryDistanceFieldLocalROI(
  width: number, height: number, boundsX: number, boundsY: number,
  seedMask: Uint8Array, seedValue: number, faceSize: number, maxDistance: number,
  dirtyX0: number, dirtyY0: number, dirtyX1: number, dirtyY1: number,
  out: Uint8Array,
): CellBox | null {
  if (faceSize <= 0) return null;
  const affX0 = Math.max(0, dirtyX0 - maxDistance);
  const affY0 = Math.max(0, dirtyY0 - maxDistance);
  const affX1 = Math.min(width, dirtyX1 + 1 + maxDistance);
  const affY1 = Math.min(height, dirtyY1 + 1 + maxDistance);
  const affW = affX1 - affX0;
  const affH = affY1 - affY0;
  if (affW <= 0 || affH <= 0 || affW * affH * 2 >= width * height) return null;

  // 严格检查：受影响矩形扩展 maxDistance 后仍完全落在同一立方体面内部，确保无任何跨面路径介入。
  const worldLeft = boundsX + affX0 - maxDistance;
  const worldRight = boundsX + affX1 - 1 + maxDistance;
  const worldTop = boundsY + affY0 - maxDistance;
  const worldBottom = boundsY + affY1 - 1 + maxDistance;
  if (worldLeft < 0 || worldTop < 0 || worldRight >= faceSize * 3 || worldBottom >= faceSize * 2) {
    return null;
  }
  const fx = Math.floor(worldLeft / faceSize);
  const fy = Math.floor(worldTop / faceSize);
  if (Math.floor(worldRight / faceSize) !== fx || Math.floor(worldBottom / faceSize) !== fy) {
    return null;
  }

  const roiX0 = Math.max(0, affX0 - maxDistance);
  const roiY0 = Math.max(0, affY0 - maxDistance);
  const roiX1 = Math.min(width, affX1 + maxDistance);
  const roiY1 = Math.min(height, affY1 + maxDistance);
  const roiW = roiX1 - roiX0;
  const roiH = roiY1 - roiY0;
  const roiTotal = roiW * roiH;

  scratchLocalDist = ensureU8(scratchLocalDist, roiTotal);
  scratchBfsQueue = ensureI32(scratchBfsQueue, roiTotal);
  const dist = scratchLocalDist;
  const queue = scratchBfsQueue;
  dist.fill(255, 0, roiTotal);

  let head = 0;
  let tail = 0;
  for (let ly = 0; ly < roiH; ly++) {
    const srcRow = (roiY0 + ly) * width + roiX0;
    const dstRow = ly * roiW;
    for (let lx = 0; lx < roiW; lx++) {
      if (seedMask[srcRow + lx] === seedValue) {
        const idx = dstRow + lx;
        dist[idx] = 0;
        queue[tail++] = idx;
      }
    }
  }

  while (head < tail) {
    const idx = queue[head++];
    const current = dist[idx];
    if (current >= maxDistance) continue;
    const nextDist = current + 1;
    const ly = (idx / roiW) | 0;
    const lx = idx - ly * roiW;
    if (ly > 0) {
      const n = idx - roiW;
      if (dist[n] > nextDist) { dist[n] = nextDist; queue[tail++] = n; }
    }
    if (lx + 1 < roiW) {
      const n = idx + 1;
      if (dist[n] > nextDist) { dist[n] = nextDist; queue[tail++] = n; }
    }
    if (ly + 1 < roiH) {
      const n = idx + roiW;
      if (dist[n] > nextDist) { dist[n] = nextDist; queue[tail++] = n; }
    }
    if (lx > 0) {
      const n = idx - 1;
      if (dist[n] > nextDist) { dist[n] = nextDist; queue[tail++] = n; }
    }
  }

  // 仅回写受影响矩形 aff；roi 边缘环带只用于提供外部种子，不覆盖 out。
  const offX = affX0 - roiX0;
  const offY = affY0 - roiY0;
  for (let y = 0; y < affH; y++) {
    const srcOff = (offY + y) * roiW + offX;
    const dstOff = (affY0 + y) * width + affX0;
    out.set(dist.subarray(srcOff, srcOff + affW), dstOff);
  }

  return { x0: affX0, y0: affY0, x1: affX1, y1: affY1 };
}

/** 到未知区（未探索/无数据）的格数渐变：只在已探索格上有值，未探索格恒为 0。 */
function computeKnownEdgeField(
  width: number, height: number, terrainIds: Uint8Array, states: Uint8Array, out: Float32Array,
): Float32Array {
  const total = width * height;
  scratchEdgeDist = ensureU8(scratchEdgeDist, total);
  const dist = scratchEdgeDist;
  dist.fill(255, 0, total);
  scratchBfsQueue = ensureI32(scratchBfsQueue, total);
  const queue = scratchBfsQueue;
  let head = 0;
  let tail = 0;
  for (let i = 0; i < total; i++) {
    if ((states[i] & 1) === 0 || terrainIds[i] === TERRAIN_ID_UNKNOWN) {
      dist[i] = 0;
      queue[tail++] = i;
    }
  }
  if (tail === 0) {
    out.fill(1, 0, total);
    return out;
  }
  if (tail === total) {
    out.fill(0, 0, total);
    return out;
  }
  // 外部只消费 min(1, d / 3)，因此 BFS 扩散到 maxDistance = 3 即与 maxDistance = 6 完全等价。
  while (head < tail) {
    const index = queue[head++];
    const current = dist[index];
    if (current >= 3) continue;
    const nextDist = current + 1;
    const y = (index / width) | 0;
    const x = index - y * width;
    if (y > 0) {
      const n = index - width;
      if (dist[n] > nextDist) { dist[n] = nextDist; queue[tail++] = n; }
    }
    if (x + 1 < width) {
      const n = index + 1;
      if (dist[n] > nextDist) { dist[n] = nextDist; queue[tail++] = n; }
    }
    if (y + 1 < height) {
      const n = index + width;
      if (dist[n] > nextDist) { dist[n] = nextDist; queue[tail++] = n; }
    }
    if (x > 0) {
      const n = index - 1;
      if (dist[n] > nextDist) { dist[n] = nextDist; queue[tail++] = n; }
    }
  }
  for (let i = 0; i < total; i++) {
    const d = dist[i];
    out[i] = d === 0 ? 0 : d >= 3 ? 1 : d / 3;
  }
  return out;
}

/**
 * 局部区域平滑类别场卷积 + 单格保留（L15）：
 * - 仅对目标格矩形 [cellX0, cellX1) × [cellY0, cellY1) 写入 out，矩形外保持原值；
 * - 精确包含 2 格支撑边界与全局 clamp 语义，结果与整图全量构建逐比特一致；
 * - 全程复用模块级 Float32Array 缓冲池，Y 方向采用行优先滑动和，零临时内存分配。
 */
function convolveRectAndKeepOwn(
  cells: Uint8Array,
  cellWidth: number,
  cellHeight: number,
  out: Float32Array,
  cellX0: number,
  cellY0: number,
  cellX1: number,
  cellY1: number,
) {
  if (cellX1 <= cellX0 || cellY1 <= cellY0) return;
  const S = SDF_SUPERSAMPLE;
  const w = cellWidth * S;
  const h = cellHeight * S;
  const half = S + 1;
  const invWindow = 1 / (2 * half - 1);
  const r = half - 1;

  const rx0 = cellX0 * S;
  const rx1 = cellX1 * S;
  const ry0 = cellY0 * S;
  const ry1 = cellY1 * S;
  const rw = rx1 - rx0;

  const sx0 = Math.max(0, rx0 - 2 * r);
  const sx1 = Math.min(w, rx1 + 2 * r);
  const sy0 = Math.max(0, ry0 - 2 * r);
  const sy1 = Math.min(h, ry1 + 2 * r);
  const sw = sx1 - sx0;
  const sh = sy1 - sy0;

  const scx0 = (sx0 / S) | 0;
  const scx1 = (sx1 / S) | 0;
  const scy0 = (sy0 / S) | 0;
  const scy1 = (sy1 / S) | 0;

  // 均匀区域快退：若支撑区内全 0 或全 1，卷积结果恒为 ±0.5，直接填充免除 4 趟滤波。
  let hasZero = false;
  let hasOne = false;
  for (let cy = scy0; cy < scy1; cy++) {
    const rowOff = cy * cellWidth;
    for (let cx = scx0; cx < scx1; cx++) {
      if (cells[rowOff + cx]) hasOne = true;
      else hasZero = true;
      if (hasZero && hasOne) break;
    }
    if (hasZero && hasOne) break;
  }
  if (!hasOne || !hasZero) {
    const fillVal = hasOne ? 0.5 : -0.5;
    for (let gy = ry0; gy < ry1; gy++) {
      out.fill(fillVal, gy * w + rx0, gy * w + rx1);
    }
    return;
  }

  const ix0 = Math.max(0, rx0 - r);
  const ix1 = Math.min(w, rx1 + r);
  const iy0 = Math.max(0, ry0 - r);
  const iy1 = Math.min(h, ry1 + r);

  const seedLen = sw * sh;
  scratchSeed = ensureF32(scratchSeed, seedLen);
  scratchBufA = ensureF32(scratchBufA, seedLen);
  scratchBufB = ensureF32(scratchBufB, rw * sh);
  scratchColSum = ensureF64(scratchColSum, rw);
  const seed = scratchSeed;
  const bufA = scratchBufA;
  const bufB = scratchBufB;
  const colSum = scratchColSum;

  // Step 0: 展开支撑区内的格级掩码到局部 seed（S = 4 展开写入减少循环开销）
  if (S === 4) {
    for (let cy = scy0; cy < scy1; cy++) {
      const cellRow = cy * cellWidth;
      const r0 = (cy - scy0) * 4 * sw;
      const r1 = r0 + sw;
      const r2 = r1 + sw;
      const r3 = r2 + sw;
      for (let cx = scx0; cx < scx1; cx++) {
        const val = cells[cellRow + cx];
        const lx = (cx - scx0) * 4;
        seed[r0 + lx] = val; seed[r0 + lx + 1] = val; seed[r0 + lx + 2] = val; seed[r0 + lx + 3] = val;
        seed[r1 + lx] = val; seed[r1 + lx + 1] = val; seed[r1 + lx + 2] = val; seed[r1 + lx + 3] = val;
        seed[r2 + lx] = val; seed[r2 + lx + 1] = val; seed[r2 + lx + 2] = val; seed[r2 + lx + 3] = val;
        seed[r3 + lx] = val; seed[r3 + lx + 1] = val; seed[r3 + lx + 2] = val; seed[r3 + lx + 3] = val;
      }
    }
  } else {
    for (let cy = scy0; cy < scy1; cy++) {
      const cellRow = cy * cellWidth;
      const localRowBase = (cy - scy0) * S * sw;
      for (let cx = scx0; cx < scx1; cx++) {
        const val = cells[cellRow + cx];
        const lx = (cx - scx0) * S;
        for (let ty = 0; ty < S; ty++) {
          const off = localRowBase + ty * sw + lx;
          for (let tx = 0; tx < S; tx++) seed[off + tx] = val;
        }
      }
    }
  }

  // Step 1: X 方向第 1 趟（seed -> bufA，精确计算 [ix0, ix1)，内部无分支快循环）
  const maxW = w - 1;
  const iMid0 = Math.max(ix0, r);
  const iMid1 = Math.min(ix1 - 1, maxW - half);
  for (let ly = 0; ly < sh; ly++) {
    const rowOff = ly * sw;
    let sum = 0;
    for (let d = ix0 - r; d <= ix0 + r; d++) {
      const cd = d < 0 ? 0 : d > maxW ? maxW : d;
      sum += seed[rowOff + (cd - sx0)];
    }
    let gx = ix0;
    const leftEnd = iMid0 < ix1 ? iMid0 : ix1;
    for (; gx < leftEnd; gx++) {
      bufA[rowOff + (gx - sx0)] = sum * invWindow;
      if (gx + 1 < ix1) {
        const add = gx + half;
        const drop = gx - r;
        sum += seed[rowOff + ((add > maxW ? maxW : add) - sx0)] - seed[rowOff + ((drop < 0 ? 0 : drop) - sx0)];
      }
    }
    if (gx < iMid1) {
      let outP = rowOff + (gx - sx0);
      let addP = rowOff + (gx + half - sx0);
      let dropP = rowOff + (gx - r - sx0);
      for (; gx < iMid1; gx++, outP++, addP++, dropP++) {
        bufA[outP] = sum * invWindow;
        sum += seed[addP] - seed[dropP];
      }
    }
    for (; gx < ix1; gx++) {
      bufA[rowOff + (gx - sx0)] = sum * invWindow;
      if (gx + 1 < ix1) {
        const add = gx + half;
        const drop = gx - r;
        sum += seed[rowOff + ((add > maxW ? maxW : add) - sx0)] - seed[rowOff + ((drop < 0 ? 0 : drop) - sx0)];
      }
    }
  }

  // Step 2: X 方向第 2 趟（bufA -> bufB，紧凑布局 rw × sh，精确计算 [rx0, rx1)，内部无分支快循环）
  const rMid0 = Math.max(rx0, r);
  const rMid1 = Math.min(rx1 - 1, maxW - half);
  for (let ly = 0; ly < sh; ly++) {
    const srcRow = ly * sw;
    const dstRow = ly * rw;
    let sum = 0;
    for (let d = rx0 - r; d <= rx0 + r; d++) {
      const cd = d < 0 ? 0 : d > maxW ? maxW : d;
      sum += bufA[srcRow + (cd - sx0)];
    }
    let gx = rx0;
    const leftEnd = rMid0 < rx1 ? rMid0 : rx1;
    for (; gx < leftEnd; gx++) {
      bufB[dstRow + (gx - rx0)] = sum * invWindow;
      if (gx + 1 < rx1) {
        const add = gx + half;
        const drop = gx - r;
        sum += bufA[srcRow + ((add > maxW ? maxW : add) - sx0)] - bufA[srcRow + ((drop < 0 ? 0 : drop) - sx0)];
      }
    }
    if (gx < rMid1) {
      let outP = dstRow + (gx - rx0);
      let addP = srcRow + (gx + half - sx0);
      let dropP = srcRow + (gx - r - sx0);
      for (; gx < rMid1; gx++, outP++, addP++, dropP++) {
        bufB[outP] = sum * invWindow;
        sum += bufA[addP] - bufA[dropP];
      }
    }
    for (; gx < rx1; gx++) {
      bufB[dstRow + (gx - rx0)] = sum * invWindow;
      if (gx + 1 < rx1) {
        const add = gx + half;
        const drop = gx - r;
        sum += bufA[srcRow + ((add > maxW ? maxW : add) - sx0)] - bufA[srcRow + ((drop < 0 ? 0 : drop) - sx0)];
      }
    }
  }

  // Step 3: Y 方向第 1 趟（Float64 行优先滑动和，bufB -> bufA，精确计算 [iy0, iy1)）
  const maxH = h - 1;
  colSum.fill(0, 0, rw);
  for (let d = iy0 - r; d <= iy0 + r; d++) {
    const cd = d < 0 ? 0 : d > maxH ? maxH : d;
    const srcRow = (cd - sy0) * rw;
    for (let lx = 0; lx < rw; lx++) colSum[lx] += bufB[srcRow + lx];
  }
  for (let gy = iy0; gy < iy1; gy++) {
    const dstRow = (gy - sy0) * rw;
    for (let lx = 0; lx < rw; lx++) bufA[dstRow + lx] = colSum[lx] * invWindow;
    if (gy + 1 < iy1) {
      const add = gy + half;
      const drop = gy - r;
      const addRow = ((add > maxH ? maxH : add) - sy0) * rw;
      const dropRow = ((drop < 0 ? 0 : drop) - sy0) * rw;
      for (let lx = 0; lx < rw; lx++) colSum[lx] += bufB[addRow + lx] - bufB[dropRow + lx];
    }
  }

  // Step 4: Y 方向第 2 趟（Float64 行优先滑动和，写回 out 目标带并减 0.5）
  colSum.fill(0, 0, rw);
  for (let d = ry0 - r; d <= ry0 + r; d++) {
    const cd = d < 0 ? 0 : d > maxH ? maxH : d;
    const srcRow = (cd - sy0) * rw;
    for (let lx = 0; lx < rw; lx++) colSum[lx] += bufA[srcRow + lx];
  }
  for (let gy = ry0; gy < ry1; gy++) {
    const outRow = gy * w + rx0;
    for (let lx = 0; lx < rw; lx++) out[outRow + lx] = colSum[lx] * invWindow - 0.5;
    if (gy + 1 < ry1) {
      const add = gy + half;
      const drop = gy - r;
      const addRow = ((add > maxH ? maxH : add) - sy0) * rw;
      const dropRow = ((drop < 0 ? 0 : drop) - sy0) * rw;
      for (let lx = 0; lx < rw; lx++) colSum[lx] += bufA[addRow + lx] - bufA[dropRow + lx];
    }
  }

  // Step 5: 单格保留（审查 P2-1）——仅对目标带内自身属于该类别的格执行径向抬升。
  for (let cy = cellY0; cy < cellY1; cy++) {
    const maskRow = cy * cellWidth;
    const baseY = cy * S;
    for (let cx = cellX0; cx < cellX1; cx++) {
      if (!cells[maskRow + cx]) continue;
      const baseX = cx * S;
      for (let ty = 0; ty < S; ty++) {
        const row = (baseY + ty) * w + baseX;
        const kRow = ty * S;
        for (let tx = 0; tx < S; tx++) {
          const idx = row + tx;
          const lifted = OWN_CELL_KERNEL[kRow + tx];
          if (out[idx] < lifted) out[idx] = lifted;
        }
      }
    }
  }
}

function encodeSdfByte(value: number): number {
  const t = value * 255 + 128;
  return t <= 0 ? 0 : t >= 255 ? 255 : t | 0;
}

function encodeSdfRect(
  sdf: Uint8Array,
  waterField: Float32Array,
  rockField: Float32Array,
  lavaField: Float32Array,
  edge: Float32Array,
  cellWidth: number,
  cellX0: number,
  cellY0: number,
  cellX1: number,
  cellY1: number,
) {
  if (cellX1 <= cellX0 || cellY1 <= cellY0) return;
  const S = SDF_SUPERSAMPLE;
  const w = cellWidth * S;
  for (let cy = cellY0; cy < cellY1; cy++) {
    const edgeRow = cy * cellWidth;
    const baseGy = cy * S;
    for (let cx = cellX0; cx < cellX1; cx++) {
      const aByte = encodeSdfByte(edge[edgeRow + cx] * 0.5 - 0.25);
      const baseGx = cx * S;
      for (let ty = 0; ty < S; ty++) {
        let i = (baseGy + ty) * w + baseGx;
        let o = i * 4;
        for (let tx = 0; tx < S; tx++, i++, o += 4) {
          const tw = waterField[i] * 255 + 128;
          const tr = rockField[i] * 255 + 128;
          const tl = lavaField[i] * 255 + 128;
          sdf[o] = tw <= 0 ? 0 : tw >= 255 ? 255 : tw | 0;
          sdf[o + 1] = tr <= 0 ? 0 : tr >= 255 ? 255 : tr | 0;
          sdf[o + 2] = tl <= 0 ? 0 : tl >= 255 ? 255 : tl | 0;
          sdf[o + 3] = aByte;
        }
      }
    }
  }
}

function encodeSdfAlphaCell(sdf: Uint8Array, cellWidth: number, cx: number, cy: number, edgeValue: number) {
  const S = SDF_SUPERSAMPLE;
  const w = cellWidth * S;
  const aByte = encodeSdfByte(edgeValue * 0.5 - 0.25);
  const baseGy = cy * S;
  const baseGx = cx * S;
  for (let ty = 0; ty < S; ty++) {
    let o = ((baseGy + ty) * w + baseGx) * 4 + 3;
    for (let tx = 0; tx < S; tx++, o += 4) sdf[o] = aByte;
  }
}

function copyFieldOverlap(
  src: Float32Array, srcW: number,
  dst: Float32Array, dstW: number,
  safeX0: number, safeY0: number, safeX1: number, safeY1: number,
  dx: number, dy: number,
) {
  const S = SDF_SUPERSAMPLE;
  const srcPixW = srcW * S;
  const dstPixW = dstW * S;
  const gx0 = safeX0 * S;
  const gx1 = safeX1 * S;
  const gy0 = safeY0 * S;
  const gy1 = safeY1 * S;
  const rowLen = gx1 - gx0;
  const dxPix = dx * S;
  const dyPix = dy * S;
  if (src === dst) {
    const delta = dyPix * dstPixW + dxPix;
    if (delta === 0) return;
    if (delta > 0) {
      for (let gy = gy0; gy < gy1; gy++) {
        const dstStart = gy * dstPixW + gx0;
        const srcStart = (gy + dyPix) * srcPixW + gx0 + dxPix;
        dst.copyWithin(dstStart, srcStart, srcStart + rowLen);
      }
    } else {
      for (let gy = gy1 - 1; gy >= gy0; gy--) {
        const dstStart = gy * dstPixW + gx0;
        const srcStart = (gy + dyPix) * srcPixW + gx0 + dxPix;
        dst.copyWithin(dstStart, srcStart, srcStart + rowLen);
      }
    }
  } else {
    for (let gy = gy0; gy < gy1; gy++) {
      const dstStart = gy * dstPixW + gx0;
      const srcStart = (gy + dyPix) * srcPixW + gx0 + dxPix;
      dst.set(src.subarray(srcStart, srcStart + rowLen), dstStart);
    }
  }
}

function copySdfOverlap(
  src: Uint8Array, srcW: number,
  dst: Uint8Array, dstW: number,
  safeX0: number, safeY0: number, safeX1: number, safeY1: number,
  dx: number, dy: number,
) {
  const S = SDF_SUPERSAMPLE;
  const srcPixW = srcW * S;
  const dstPixW = dstW * S;
  const gx0 = safeX0 * S;
  const gx1 = safeX1 * S;
  const gy0 = safeY0 * S;
  const gy1 = safeY1 * S;
  const rowBytes = (gx1 - gx0) * 4;
  const dxPix = dx * S;
  const dyPix = dy * S;
  if (src === dst) {
    const delta = dyPix * dstPixW + dxPix;
    if (delta === 0) return;
    if (delta > 0) {
      for (let gy = gy0; gy < gy1; gy++) {
        const dstStart = (gy * dstPixW + gx0) * 4;
        const srcStart = ((gy + dyPix) * srcPixW + gx0 + dxPix) * 4;
        dst.copyWithin(dstStart, srcStart, srcStart + rowBytes);
      }
    } else {
      for (let gy = gy1 - 1; gy >= gy0; gy--) {
        const dstStart = (gy * dstPixW + gx0) * 4;
        const srcStart = ((gy + dyPix) * srcPixW + gx0 + dxPix) * 4;
        dst.copyWithin(dstStart, srcStart, srcStart + rowBytes);
      }
    }
  } else {
    for (let gy = gy0; gy < gy1; gy++) {
      const dstStart = (gy * dstPixW + gx0) * 4;
      const srcStart = ((gy + dyPix) * srcPixW + gx0 + dxPix) * 4;
      dst.set(src.subarray(srcStart, srcStart + rowBytes), dstStart);
    }
  }
}

interface CellBox { x0: number; y0: number; x1: number; y1: number }

function expandAndClampBox(box: CellBox, margin: number, width: number, height: number): CellBox {
  return {
    x0: Math.max(0, box.x0 - margin),
    y0: Math.max(0, box.y0 - margin),
    x1: Math.min(width, box.x1 + 1 + margin),
    y1: Math.min(height, box.y1 + 1 + margin),
  };
}

function unionBoxes(a: CellBox | null, b: CellBox | null): CellBox | null {
  if (!a) return b;
  if (!b) return a;
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

function writeCellBytes(
  width: number,
  x0: number, y0: number, x1: number, y1: number,
  terrainIds: Uint8Array, states: Uint8Array, heights: Uint8Array,
  lavaDistance: Uint8Array, waterDistance: Uint8Array, edge: Float32Array,
  colors: Uint8Array, properties: Uint8Array, heat: Uint8Array,
) {
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      const idx = row + x;
      const tid = terrainIds[idx];
      const st = states[idx];
      const known = (st & 1) !== 0 && tid !== TERRAIN_ID_UNKNOWN;
      const o = idx * 4;
      if (known) {
        colors[o] = TERRAIN_COLOR_R[tid];
        colors[o + 1] = TERRAIN_COLOR_G[tid];
        colors[o + 2] = TERRAIN_COLOR_B[tid];
        colors[o + 3] = 255;
        properties[o] = TERRAIN_PROP_R[tid];
        properties[o + 1] = TERRAIN_PROP_G[tid];
        properties[o + 2] = 255;
        properties[o + 3] = (st & 2) !== 0 ? 255 : 0;
        heat[o] = DIST5_HEAT_BYTE[lavaDistance[idx]];
        heat[o + 1] = DIST5_HEAT_BYTE[waterDistance[idx]];
        heat[o + 2] = heights[idx];
        heat[o + 3] = Math.round(255 * edge[idx]);
      } else {
        colors[o] = UNKNOWN_COLOR_R;
        colors[o + 1] = UNKNOWN_COLOR_G;
        colors[o + 2] = UNKNOWN_COLOR_B;
        colors[o + 3] = 255;
        properties[o] = 0;
        properties[o + 1] = 0;
        properties[o + 2] = 0;
        properties[o + 3] = 0;
        heat[o] = 0;
        heat[o + 1] = 0;
        heat[o + 2] = 0;
        heat[o + 3] = 0;
      }
    }
  }
}

export interface AtlasOptions {
  width: number; height: number;
  boundsX: number; boundsY: number;
  faceSize: number;
  sample: SampleAt;
  /** 上一次构建的图集：同内容直接零成本复用，局部变更或窗口平移时复用重叠区场数据。 */
  previous?: AtlasSet;
}

/** 图集内部数据：增量重建与平移复用时按脏区/重叠区拷贝或重算。 */
interface AtlasRaw {
  width: number;
  height: number;
  boundsX: number;
  boundsY: number;
  faceSize: number;
  /** 每格地形 ID（精确区分颜色、水/岩/熔岩类别与土壤岩性占比）。 */
  terrainIds: Uint8Array;
  /** 每格状态位：1 已探索、2 可见。 */
  states: Uint8Array;
  /** 每格高度量化值（0..255，无 height 记默认值）。 */
  heights: Uint8Array;
  colors: Uint8Array;
  properties: Uint8Array;
  heat: Uint8Array;
  sdfBytes: Uint8Array;
  edge: Float32Array;
  lavaDistance: Uint8Array;
  waterDistance: Uint8Array;
}

export function buildAtlas({ width, height, boundsX, boundsY, faceSize, sample, previous }: AtlasOptions): AtlasSet {
  const total = width * height;
  const supersample = SDF_SUPERSAMPLE;
  const sdfWidth = width * supersample;
  const sdfHeight = height * supersample;
  const sdfPixels = sdfWidth * sdfHeight;

  scratchTerrainIds = ensureU8(scratchTerrainIds, total);
  scratchStates = ensureU8(scratchStates, total);
  scratchHeights = ensureU8(scratchHeights, total);
  const tids = scratchTerrainIds;
  const sts = scratchStates;
  const hts = scratchHeights;

  const prevRaw = previous?.raw
    && previous.masks && previous.waterField && previous.rockField && previous.lavaField
    && previous.sdf.image.width === previous.raw.width * supersample
    && previous.sdf.image.height === previous.raw.height * supersample
    ? previous.raw : null;

  const sameWindow = prevRaw !== null
    && prevRaw.width === width
    && prevRaw.height === height
    && prevRaw.boundsX === boundsX
    && prevRaw.boundsY === boundsY
    && prevRaw.faceSize === faceSize;

  // 单遍采样：写入复用 scratch 缓冲，若窗口不变同时检测内容是否完全等价。
  let unchanged = sameWindow;
  const prevTids = sameWindow ? prevRaw!.terrainIds : null;
  const prevStates = sameWindow ? prevRaw!.states : null;
  const prevHeights = sameWindow ? prevRaw!.heights : null;

  for (let y = 0; y < height; y++) {
    const wy = boundsY + y;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const cell = sample(boundsX + x, wy);
      const index = row + x;
      const tid = terrainToId(cell.terrain);
      const st = (cell.explored ? 1 : 0) | (cell.visible ? 2 : 0);
      const hVal = cell.height;
      const hByte = hVal === undefined
        ? DEFAULT_HEIGHT_BYTE
        : Math.round(255 * (hVal < 0 ? 0 : hVal > 1 ? 1 : hVal));
      tids[index] = tid;
      sts[index] = st;
      hts[index] = hByte;
      if (unchanged && (prevTids![index] !== tid || prevStates![index] !== st || prevHeights![index] !== hByte)) {
        unchanged = false;
      }
    }
  }

  // 1. 内容级等价快路径：直接复用 previous 的全部纹理与场数据（零重算、零内存分配、零纹理上传）。
  if (unchanged && previous && isAtlasAlive(previous)) {
    return {
      color: retainTexture(previous.color),
      properties: retainTexture(previous.properties),
      heat: retainTexture(previous.heat),
      sdf: retainTexture(previous.sdf),
      masks: previous.masks,
      waterField: previous.waterField,
      rockField: previous.rockField,
      lavaField: previous.lavaField,
      raw: previous.raw,
    };
  }

  // 构建新格级类别掩码到 scratch（避免在对比/搬移旧数据前破坏 prevMasks）。
  scratchWaterMask = ensureU8(scratchWaterMask, total);
  scratchRockMask = ensureU8(scratchRockMask, total);
  scratchLavaMask = ensureU8(scratchLavaMask, total);
  const newWaterMask = scratchWaterMask;
  const newRockMask = scratchRockMask;
  const newLavaMask = scratchLavaMask;
  for (let i = 0; i < total; i++) {
    const tid = tids[i];
    if ((sts[i] & 1) !== 0 && tid !== TERRAIN_ID_UNKNOWN) {
      newWaterMask[i] = TERRAIN_WATER_MASK[tid];
      newRockMask[i] = TERRAIN_ROCK_MASK[tid];
      newLavaMask[i] = TERRAIN_LAVA_MASK[tid];
    } else {
      newWaterMask[i] = 0;
      newRockMask[i] = 0;
      newLavaMask[i] = 0;
    }
  }

  const sameSize = prevRaw !== null && prevRaw.width === width && prevRaw.height === height;
  const reuseTextures = sameSize && isAtlasAlive(previous!);

  // 2. 同窗口局部增量路径：只重算脏类别与脏带。
  if (sameWindow && prevRaw) {
    const prevMasks = previous!.masks!;
    let dx0 = width, dy0 = height, dx1 = -1, dy1 = -1;
    let wx0 = width, wy0 = height, wx1 = -1, wy1 = -1;
    let rx0 = width, ry0 = height, rx1 = -1, ry1 = -1;
    let lx0 = width, ly0 = height, lx1 = -1, ly1 = -1;
    let edgeSeedChanged = false;
    let colorChanged = false;
    let propChanged = false;
    let heightChanged = false;

    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const i = row + x;
        const tid = tids[i];
        const st = sts[i];
        const hb = hts[i];
        const pTid = prevRaw.terrainIds[i];
        const pSt = prevRaw.states[i];
        const pHb = prevRaw.heights[i];
        if (tid === pTid && st === pSt && hb === pHb) continue;

        if (x < dx0) dx0 = x;
        if (y < dy0) dy0 = y;
        if (x > dx1) dx1 = x;
        if (y > dy1) dy1 = y;

        const nowKnown = (st & 1) !== 0 && tid !== TERRAIN_ID_UNKNOWN;
        const prevKnown = (pSt & 1) !== 0 && pTid !== TERRAIN_ID_UNKNOWN;
        if (nowKnown !== prevKnown) edgeSeedChanged = true;
        if (tid !== pTid || nowKnown !== prevKnown) colorChanged = true;
        if (tid !== pTid || st !== pSt) propChanged = true;
        if (hb !== pHb || nowKnown !== prevKnown) heightChanged = true;

        if (newWaterMask[i] !== prevMasks.water[i]) {
          if (x < wx0) wx0 = x;
          if (y < wy0) wy0 = y;
          if (x > wx1) wx1 = x;
          if (y > wy1) wy1 = y;
        }
        if (newRockMask[i] !== prevMasks.rock[i]) {
          if (x < rx0) rx0 = x;
          if (y < ry0) ry0 = y;
          if (x > rx1) rx1 = x;
          if (y > ry1) ry1 = y;
        }
        if (newLavaMask[i] !== prevMasks.lava[i]) {
          if (x < lx0) lx0 = x;
          if (y < ly0) ly0 = y;
          if (x > lx1) lx1 = x;
          if (y > ly1) ly1 = y;
        }
      }
    }

    // 同步最新格级输入与掩码
    prevRaw.terrainIds.set(tids.subarray(0, total));
    prevRaw.states.set(sts.subarray(0, total));
    prevRaw.heights.set(hts.subarray(0, total));
    prevMasks.water.set(newWaterMask.subarray(0, total));
    prevMasks.rock.set(newRockMask.subarray(0, total));
    prevMasks.lava.set(newLavaMask.subarray(0, total));

    const waterMaskChanged = wx1 >= 0;
    const rockMaskChanged = rx1 >= 0;
    const lavaMaskChanged = lx1 >= 0;

    // 距离场仅在对应种子掩码变化时重算；局部且远离面缝时走局部 ROI BFS，仅重写受影响矩形。
    let fullCellBytesDirty = false;
    let bytesDirtyBox: CellBox | null = dx1 >= 0 ? { x0: dx0, y0: dy0, x1: dx1 + 1, y1: dy1 + 1 } : null;

    let lavaDistance = prevRaw.lavaDistance;
    if (lavaMaskChanged) {
      const aff = tryDistanceFieldLocalROI(
        width, height, boundsX, boundsY, prevMasks.lava, 1, faceSize, 5,
        lx0, ly0, lx1, ly1, prevRaw.lavaDistance,
      );
      if (aff) {
        bytesDirtyBox = unionBoxes(bytesDirtyBox, aff);
      } else {
        lavaDistance = distanceFieldFromMask(width, height, boundsX, boundsY, prevMasks.lava, 1, faceSize, 5, true, prevRaw.lavaDistance);
        fullCellBytesDirty = true;
      }
    }

    let waterDistance = prevRaw.waterDistance;
    if (waterMaskChanged) {
      const aff = tryDistanceFieldLocalROI(
        width, height, boundsX, boundsY, prevMasks.water, 1, faceSize, 5,
        wx0, wy0, wx1, wy1, prevRaw.waterDistance,
      );
      if (aff) {
        bytesDirtyBox = unionBoxes(bytesDirtyBox, aff);
      } else {
        waterDistance = distanceFieldFromMask(width, height, boundsX, boundsY, prevMasks.water, 1, faceSize, 5, true, prevRaw.waterDistance);
        fullCellBytesDirty = true;
      }
    }

    let edge = prevRaw.edge;
    let prevEdgeCopy: Float32Array | null = null;
    if (edgeSeedChanged) {
      scratchEdge = ensureF32(scratchEdge, total);
      scratchEdge.set(prevRaw.edge);
      prevEdgeCopy = scratchEdge;
      edge = computeKnownEdgeField(width, height, prevRaw.terrainIds, prevRaw.states, prevRaw.edge);
      fullCellBytesDirty = true;
    }

    const distancesReused = !lavaMaskChanged && !waterMaskChanged && !edgeSeedChanged;
    if (fullCellBytesDirty) {
      writeCellBytes(
        width, 0, 0, width, height,
        prevRaw.terrainIds, prevRaw.states, prevRaw.heights,
        lavaDistance, waterDistance, edge,
        prevRaw.colors, prevRaw.properties, prevRaw.heat,
      );
    } else if (bytesDirtyBox) {
      writeCellBytes(
        width, bytesDirtyBox.x0, bytesDirtyBox.y0, bytesDirtyBox.x1, bytesDirtyBox.y1,
        prevRaw.terrainIds, prevRaw.states, prevRaw.heights,
        lavaDistance, waterDistance, edge,
        prevRaw.colors, prevRaw.properties, prevRaw.heat,
      );
    }

    const waterField = previous!.waterField!;
    const rockField = previous!.rockField!;
    const lavaField = previous!.lavaField!;

    let sdfDirtyBox: CellBox | null = null;
    if (waterMaskChanged) {
      const box = expandAndClampBox({ x0: wx0, y0: wy0, x1: wx1, y1: wy1 }, 2, width, height);
      convolveRectAndKeepOwn(prevMasks.water, width, height, waterField, box.x0, box.y0, box.x1, box.y1);
      sdfDirtyBox = unionBoxes(sdfDirtyBox, box);
    }
    if (rockMaskChanged) {
      const box = expandAndClampBox({ x0: rx0, y0: ry0, x1: rx1, y1: ry1 }, 2, width, height);
      convolveRectAndKeepOwn(prevMasks.rock, width, height, rockField, box.x0, box.y0, box.x1, box.y1);
      sdfDirtyBox = unionBoxes(sdfDirtyBox, box);
    }
    if (lavaMaskChanged) {
      const box = expandAndClampBox({ x0: lx0, y0: ly0, x1: lx1, y1: ly1 }, 2, width, height);
      convolveRectAndKeepOwn(prevMasks.lava, width, height, lavaField, box.x0, box.y0, box.x1, box.y1);
      sdfDirtyBox = unionBoxes(sdfDirtyBox, box);
    }

    let sdfUpdated = false;
    if (sdfDirtyBox) {
      encodeSdfRect(
        prevRaw.sdfBytes, waterField, rockField, lavaField, edge, width,
        sdfDirtyBox.x0, sdfDirtyBox.y0, sdfDirtyBox.x1, sdfDirtyBox.y1,
      );
      sdfUpdated = true;
    }
    if (prevEdgeCopy) {
      for (let y = 0; y < height; y++) {
        const row = y * width;
        for (let x = 0; x < width; x++) {
          const i = row + x;
          if (edge[i] !== prevEdgeCopy[i]) {
            encodeSdfAlphaCell(prevRaw.sdfBytes, width, x, y, edge[i]);
            sdfUpdated = true;
          }
        }
      }
    }

    const heatUpdated = !distancesReused || heightChanged;
    return {
      color: reuseTextures && !colorChanged ? retainTexture(previous!.color) : dataTexture(prevRaw.colors, width, height),
      properties: reuseTextures && !propChanged ? retainTexture(previous!.properties) : dataTexture(prevRaw.properties, width, height),
      heat: reuseTextures && !heatUpdated ? retainTexture(previous!.heat) : dataTexture(prevRaw.heat, width, height),
      sdf: reuseTextures && !sdfUpdated ? retainTexture(previous!.sdf) : dataTexture(prevRaw.sdfBytes, sdfWidth, sdfHeight, true),
      masks: prevMasks, waterField, rockField, lavaField, raw: prevRaw,
    };
  }

  // 3. 窗口平移 / 尺寸变化重叠复用路径
  let safeX0 = 0, safeY0 = 0, safeX1 = 0, safeY1 = 0;
  let dx = 0, dy = 0;
  let hasSafeOverlap = false;
  if (prevRaw && prevRaw.faceSize === faceSize) {
    dx = boundsX - prevRaw.boundsX;
    dy = boundsY - prevRaw.boundsY;
    const prevW = prevRaw.width;
    const prevH = prevRaw.height;
    const ovX0 = Math.max(0, -dx);
    const ovX1 = Math.min(width, prevW - dx);
    const ovY0 = Math.max(0, -dy);
    const ovY1 = Math.min(height, prevH - dy);
    safeX0 = dx === 0 ? 0 : ovX0 + 2;
    safeX1 = dx + width - prevW === 0 ? width : ovX1 - 2;
    safeY0 = dy === 0 ? 0 : ovY0 + 2;
    safeY1 = dy + height - prevH === 0 ? height : ovY1 - 2;
    if (safeX1 > safeX0 && safeY1 > safeY0 && (safeX1 - safeX0) * (safeY1 - safeY0) >= 64) {
      hasSafeOverlap = true;
    }
  }

  if (hasSafeOverlap && prevRaw) {
    const prevW = prevRaw.width;
    const prevH = prevRaw.height;
    const prevMasks = previous!.masks!;
    const ovX0 = Math.max(0, -dx);
    const ovX1 = Math.min(width, prevW - dx);
    const ovY0 = Math.max(0, -dy);
    const ovY1 = Math.min(height, prevH - dy);

    // 检测重叠区内是否存在格掩码变化（例如平移的同时发生了探索或地形变更）
    let owx0 = width, owy0 = height, owx1 = -1, owy1 = -1;
    let orx0 = width, ory0 = height, orx1 = -1, ory1 = -1;
    let olx0 = width, oly0 = height, olx1 = -1, oly1 = -1;
    for (let y = ovY0; y < ovY1; y++) {
      const dstRow = y * width;
      const srcRow = (y + dy) * prevW;
      for (let x = ovX0; x < ovX1; x++) {
        const di = dstRow + x;
        const si = srcRow + x + dx;
        if (newWaterMask[di] !== prevMasks.water[si]) {
          if (x < owx0) owx0 = x;
          if (y < owy0) owy0 = y;
          if (x > owx1) owx1 = x;
          if (y > owy1) owy1 = y;
        }
        if (newRockMask[di] !== prevMasks.rock[si]) {
          if (x < orx0) orx0 = x;
          if (y < ory0) ory0 = y;
          if (x > orx1) orx1 = x;
          if (y > ory1) ory1 = y;
        }
        if (newLavaMask[di] !== prevMasks.lava[si]) {
          if (x < olx0) olx0 = x;
          if (y < oly0) oly0 = y;
          if (x > olx1) olx1 = x;
          if (y > oly1) oly1 = y;
        }
      }
    }

    const terrainIds = sameSize ? prevRaw.terrainIds : new Uint8Array(total);
    const states = sameSize ? prevRaw.states : new Uint8Array(total);
    const heights = sameSize ? prevRaw.heights : new Uint8Array(total);
    const masks: CategoryMasks = sameSize
      ? prevMasks
      : { water: new Uint8Array(total), rock: new Uint8Array(total), lava: new Uint8Array(total) };
    const colors = sameSize ? prevRaw.colors : new Uint8Array(total * 4);
    const properties = sameSize ? prevRaw.properties : new Uint8Array(total * 4);
    const heat = sameSize ? prevRaw.heat : new Uint8Array(total * 4);
    const lavaDistance = sameSize ? prevRaw.lavaDistance : new Uint8Array(total);
    const waterDistance = sameSize ? prevRaw.waterDistance : new Uint8Array(total);
    const waterField = sameSize ? previous!.waterField! : new Float32Array(sdfPixels);
    const rockField = sameSize ? previous!.rockField! : new Float32Array(sdfPixels);
    const lavaField = sameSize ? previous!.lavaField! : new Float32Array(sdfPixels);
    const sdf = sameSize ? prevRaw.sdfBytes : new Uint8Array(sdfPixels * 4);

    // 保留旧 edge 用于与新 edge 对比，仅更新安全重叠区内真正变化了的 A 通道格
    let prevEdgeRef: Float32Array;
    let edge: Float32Array;
    if (sameSize) {
      scratchEdge = ensureF32(scratchEdge, total);
      scratchEdge.set(prevRaw.edge);
      prevEdgeRef = scratchEdge;
      edge = prevRaw.edge;
    } else {
      prevEdgeRef = prevRaw.edge;
      edge = new Float32Array(total);
    }

    // 搬移安全重叠区的平滑场与 SDF 字节（同尺寸原地搬移按行序 memmove，无覆盖冲突）
    copyFieldOverlap(previous!.waterField!, prevW, waterField, width, safeX0, safeY0, safeX1, safeY1, dx, dy);
    copyFieldOverlap(previous!.rockField!, prevW, rockField, width, safeX0, safeY0, safeX1, safeY1, dx, dy);
    copyFieldOverlap(previous!.lavaField!, prevW, lavaField, width, safeX0, safeY0, safeX1, safeY1, dx, dy);
    copySdfOverlap(prevRaw.sdfBytes, prevW, sdf, width, safeX0, safeY0, safeX1, safeY1, dx, dy);

    // 写入新的格级输入与掩码
    terrainIds.set(tids.subarray(0, total));
    states.set(sts.subarray(0, total));
    heights.set(hts.subarray(0, total));
    masks.water.set(newWaterMask.subarray(0, total));
    masks.rock.set(newRockMask.subarray(0, total));
    masks.lava.set(newLavaMask.subarray(0, total));

    // 重算距离场与逐格字节（快速无分配 BFS + 静态查表）
    distanceFieldFromMask(width, height, boundsX, boundsY, masks.lava, 1, faceSize, 5, true, lavaDistance);
    distanceFieldFromMask(width, height, boundsX, boundsY, masks.water, 1, faceSize, 5, true, waterDistance);
    computeKnownEdgeField(width, height, terrainIds, states, edge);
    writeCellBytes(
      width, 0, 0, width, height,
      terrainIds, states, heights,
      lavaDistance, waterDistance, edge,
      colors, properties, heat,
    );

    // 只对安全矩形外的 4 条互不重叠边缘条带重新卷积
    const strips: readonly [number, number, number, number][] = [
      [0, 0, width, safeY0],
      [0, safeY1, width, height],
      [0, safeY0, safeX0, safeY1],
      [safeX1, safeY0, width, safeY1],
    ];
    for (let s = 0; s < strips.length; s++) {
      const [sx0, sy0, sx1, sy1] = strips[s];
      if (sx1 <= sx0 || sy1 <= sy0) continue;
      convolveRectAndKeepOwn(masks.water, width, height, waterField, sx0, sy0, sx1, sy1);
      convolveRectAndKeepOwn(masks.rock, width, height, rockField, sx0, sy0, sx1, sy1);
      convolveRectAndKeepOwn(masks.lava, width, height, lavaField, sx0, sy0, sx1, sy1);
    }

    // 若安全重叠区内夹杂格级掩码变更，额外对内部脏区局部卷积
    let innerSdfBox: CellBox | null = null;
    const clipToSafe = (box: CellBox): CellBox | null => {
      const x0 = Math.max(safeX0, box.x0 - 2);
      const y0 = Math.max(safeY0, box.y0 - 2);
      const x1 = Math.min(safeX1, box.x1 + 3);
      const y1 = Math.min(safeY1, box.y1 + 3);
      return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
    };
    if (owx1 >= 0) {
      const clipped = clipToSafe({ x0: owx0, y0: owy0, x1: owx1, y1: owy1 });
      if (clipped) {
        convolveRectAndKeepOwn(masks.water, width, height, waterField, clipped.x0, clipped.y0, clipped.x1, clipped.y1);
        innerSdfBox = unionBoxes(innerSdfBox, clipped);
      }
    }
    if (orx1 >= 0) {
      const clipped = clipToSafe({ x0: orx0, y0: ory0, x1: orx1, y1: ory1 });
      if (clipped) {
        convolveRectAndKeepOwn(masks.rock, width, height, rockField, clipped.x0, clipped.y0, clipped.x1, clipped.y1);
        innerSdfBox = unionBoxes(innerSdfBox, clipped);
      }
    }
    if (olx1 >= 0) {
      const clipped = clipToSafe({ x0: olx0, y0: oly0, x1: olx1, y1: oly1 });
      if (clipped) {
        convolveRectAndKeepOwn(masks.lava, width, height, lavaField, clipped.x0, clipped.y0, clipped.x1, clipped.y1);
        innerSdfBox = unionBoxes(innerSdfBox, clipped);
      }
    }

    // 编码 4 条新暴露条带 + 可选内部脏块 + 安全区内 edge 发生变化的 A 通道格
    for (let s = 0; s < strips.length; s++) {
      const [sx0, sy0, sx1, sy1] = strips[s];
      if (sx1 <= sx0 || sy1 <= sy0) continue;
      encodeSdfRect(sdf, waterField, rockField, lavaField, edge, width, sx0, sy0, sx1, sy1);
    }
    if (innerSdfBox) {
      encodeSdfRect(
        sdf, waterField, rockField, lavaField, edge, width,
        innerSdfBox.x0, innerSdfBox.y0, innerSdfBox.x1, innerSdfBox.y1,
      );
    }
    for (let y = safeY0; y < safeY1; y++) {
      const dstRow = y * width;
      const srcRow = (y + dy) * prevW;
      for (let x = safeX0; x < safeX1; x++) {
        const val = edge[dstRow + x];
        if (val !== prevEdgeRef[srcRow + x + dx]) {
          encodeSdfAlphaCell(sdf, width, x, y, val);
        }
      }
    }

    const nextRaw: AtlasRaw = sameSize
      ? (prevRaw.boundsX = boundsX, prevRaw.boundsY = boundsY, prevRaw.faceSize = faceSize, prevRaw)
      : {
          width, height, boundsX, boundsY, faceSize,
          terrainIds, states, heights, colors, properties, heat, sdfBytes: sdf,
          edge, lavaDistance, waterDistance,
        };

    return {
      color: dataTexture(colors, width, height),
      properties: dataTexture(properties, width, height),
      heat: dataTexture(heat, width, height),
      sdf: dataTexture(sdf, sdfWidth, sdfHeight, true),
      masks, waterField, rockField, lavaField, raw: nextRaw,
    };
  }

  // 4. 全量首次构建（或无有效重叠时；尺寸相同且旧图集存活时仍复用底层缓冲，避免大数组 GC）
  const terrainIds = sameSize && prevRaw ? prevRaw.terrainIds : new Uint8Array(total);
  const states = sameSize && prevRaw ? prevRaw.states : new Uint8Array(total);
  const heights = sameSize && prevRaw ? prevRaw.heights : new Uint8Array(total);
  terrainIds.set(tids.subarray(0, total));
  states.set(sts.subarray(0, total));
  heights.set(hts.subarray(0, total));

  const masks: CategoryMasks = sameSize && prevRaw
    ? previous!.masks!
    : { water: new Uint8Array(total), rock: new Uint8Array(total), lava: new Uint8Array(total) };
  masks.water.set(newWaterMask.subarray(0, total));
  masks.rock.set(newRockMask.subarray(0, total));
  masks.lava.set(newLavaMask.subarray(0, total));

  const colors = sameSize && prevRaw ? prevRaw.colors : new Uint8Array(total * 4);
  const properties = sameSize && prevRaw ? prevRaw.properties : new Uint8Array(total * 4);
  const heat = sameSize && prevRaw ? prevRaw.heat : new Uint8Array(total * 4);
  const lavaDistance = distanceFieldFromMask(
    width, height, boundsX, boundsY, masks.lava, 1, faceSize, 5, true,
    sameSize && prevRaw ? prevRaw.lavaDistance : new Uint8Array(total),
  );
  const waterDistance = distanceFieldFromMask(
    width, height, boundsX, boundsY, masks.water, 1, faceSize, 5, true,
    sameSize && prevRaw ? prevRaw.waterDistance : new Uint8Array(total),
  );
  const edge = computeKnownEdgeField(
    width, height, terrainIds, states,
    sameSize && prevRaw ? prevRaw.edge : new Float32Array(total),
  );

  writeCellBytes(
    width, 0, 0, width, height,
    terrainIds, states, heights,
    lavaDistance, waterDistance, edge,
    colors, properties, heat,
  );

  const waterField = sameSize && prevRaw ? previous!.waterField! : new Float32Array(sdfPixels);
  const rockField = sameSize && prevRaw ? previous!.rockField! : new Float32Array(sdfPixels);
  const lavaField = sameSize && prevRaw ? previous!.lavaField! : new Float32Array(sdfPixels);
  convolveRectAndKeepOwn(masks.water, width, height, waterField, 0, 0, width, height);
  convolveRectAndKeepOwn(masks.rock, width, height, rockField, 0, 0, width, height);
  convolveRectAndKeepOwn(masks.lava, width, height, lavaField, 0, 0, width, height);

  const sdf = sameSize && prevRaw ? prevRaw.sdfBytes : new Uint8Array(sdfPixels * 4);
  encodeSdfRect(sdf, waterField, rockField, lavaField, edge, width, 0, 0, width, height);

  const nextRaw: AtlasRaw = sameSize && prevRaw
    ? (prevRaw.boundsX = boundsX, prevRaw.boundsY = boundsY, prevRaw.faceSize = faceSize, prevRaw)
    : {
        width, height, boundsX, boundsY, faceSize,
        terrainIds, states, heights, colors, properties, heat, sdfBytes: sdf,
        edge, lavaDistance, waterDistance,
      };

  return {
    color: dataTexture(colors, width, height),
    properties: dataTexture(properties, width, height),
    heat: dataTexture(heat, width, height),
    sdf: dataTexture(sdf, sdfWidth, sdfHeight, true),
    masks, waterField, rockField, lavaField, raw: nextRaw,
  };
}

/** 场景窗口（含 surface_patches）的取样器与打包布局。 */
export function localSampler(planet: PlanetRenderView, fog?: FogMapView | PlanetSceneView) {
  return (x: number, y: number): SurfaceSample => {
    const terrain = getTerrainTile(planet, x, y);
    // 补片（surface_patches）自带 explored/visible：北缝的补片不在窗口图集里，
    // 必须从补片自己的迷雾数据读，不能拿窗口矩形坐标去查。
    const patch = 'bounds' in planet
      ? planet.surface_patches?.find(p => x >= p.bounds.x && y >= p.bounds.y && x < p.bounds.x + p.bounds.width && y < p.bounds.y + p.bounds.height)
      : undefined;
    if (patch) {
      const state = getFogState(patch as PlanetSceneView, x, y);
      const height = planet.height?.length ? patch.height?.[y - patch.bounds.y]?.[x - patch.bounds.x] : undefined;
      return { terrain, explored: state.explored, visible: state.visible, height };
    }
    const state = fog ? getFogState(fog, x, y) : { explored: terrain !== 'unknown', visible: terrain !== 'unknown' };
    return { terrain, explored: state.explored, visible: state.visible, height: terrainHeight(planet, x, y) };
  };
}

function terrainHeight(planet: PlanetRenderView, x: number, y: number) {
  if (!planet.height?.length) return undefined;
  if ('bounds' in planet) {
    return planet.height?.[y - planet.bounds.y]?.[x - planet.bounds.x];
  }
  return planet.height?.[y]?.[x];
}

export function disposeAtlas(atlas: AtlasSet) {
  if (disposedAtlases.has(atlas)) return;
  disposedAtlases.add(atlas);
  releaseTexture(atlas.color);
  releaseTexture(atlas.properties);
  releaseTexture(atlas.heat);
  releaseTexture(atlas.sdf);
}

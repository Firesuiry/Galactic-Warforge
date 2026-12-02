/**
 * 矿脉露头（AAA 视觉升级）：
 *
 * 按资源 kind 赋予一眼可辨的几何轮廓与物理材质特征：
 * - 铁矿：赤铁锈岩座 + 斜插黑亮磁铁矿金属脉板（高金属光泽）；
 * - 铜矿：孔雀石绿青岩座 + 放射状红铜棱条与晶块；
 * - 煤：黑岩座 + 阶梯状高光无烟煤晶块；
 * - 石矿：浅灰花岗岩座 + 层理碎石基座；
 * - 硅矿/稀有晶簇：暗玄武岩扫描矿座 + 多层六角斜棱晶柱 + 校准 HDR 内部微光；
 * - 钛矿：暗板岩矿座 + 锐利银蓝高金属棱片；
 * - 原油/水/硫酸：环状岩脊火山口井缘 + 薄膜干涉虹彩/波纹/冒泡 HDR 液面；
 * - 原木/植物燃料：分离树干与多层树冠 / 灌木枝丛，彻底告别单色三圆锥。
 *
 * 约束（全部保持不变）：
 * - 同 kind + variant 共享几何与材质（模块级缓存，StaticBatches 可合批）；
 * - 确定性摆放（冻结时 `setOreDepositTime(0)` 相位固定）；
 * - 只做表现：拾取仍打在数学球面上。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { getItemColorValue } from '../item-colors';
import { EMISSIVE_TIERS } from './palette';
import { preloadRockMeshes, type RockMeshAsset } from './terrain/rock-meshes';

const UP = new THREE.Vector3(0, 1, 0);

export type OreKind = 'rock' | 'crystal' | 'liquid' | 'tree' | 'bush';
type RockSilhouette = 'iron' | 'copper' | 'coal' | 'stone' | 'titanium';

export interface OreProfile {
  kind: OreKind;
  silhouette?: RockSilhouette;
  /** 岩石 / 树干 / 液池井缘底色（hex）。 */
  base: string;
  /** 晶体 / 金属脉 / 树冠 / 液面色（hex）。 */
  accent: string;
  roughness: number;
  metalness: number;
  accentRoughness?: number;
  accentMetalness?: number;
  translucent?: boolean;
  iridescent?: boolean;
  glow?: number;
}

const PROFILES: Record<string, OreProfile> = {
  iron_ore: {
    kind: 'rock', silhouette: 'iron',
    base: '#7c513c', accent: '#d8b080',
    roughness: 0.78, metalness: 0.28, accentRoughness: 0.24, accentMetalness: 0.88,
    glow: EMISSIVE_TIERS.subtle * 0.55,
  },
  copper_ore: {
    kind: 'rock', silhouette: 'copper',
    base: '#4d6d5f', accent: '#e48d48',
    roughness: 0.76, metalness: 0.26, accentRoughness: 0.22, accentMetalness: 0.90,
    glow: EMISSIVE_TIERS.subtle * 0.65,
  },
  coal: {
    kind: 'rock', silhouette: 'coal',
    base: '#20242a', accent: '#363d47',
    roughness: 0.56, metalness: 0.16, accentRoughness: 0.20, accentMetalness: 0.36,
  },
  stone_ore: {
    kind: 'rock', silhouette: 'stone',
    base: '#94998e', accent: '#c0c2b4',
    roughness: 0.90, metalness: 0.04, accentRoughness: 0.84, accentMetalness: 0.06,
  },
  silicon_ore: {
    kind: 'crystal',
    base: '#344c56', accent: '#8ee8f5',
    roughness: 0.78, metalness: 0.14, accentRoughness: 0.14, accentMetalness: 0.28,
    translucent: true, glow: EMISSIVE_TIERS.indicator * EMISSIVE_TIERS.coolLuminanceBoost,
  },
  titanium_ore: {
    kind: 'rock', silhouette: 'titanium',
    base: '#525d70', accent: '#cde0f5',
    roughness: 0.54, metalness: 0.45, accentRoughness: 0.18, accentMetalness: 0.92,
    glow: EMISSIVE_TIERS.subtle * 0.95,
  },
  crude_oil: {
    kind: 'liquid',
    base: '#2b2832', accent: '#120a1c',
    roughness: 0.84, metalness: 0.12, accentRoughness: 0.06, accentMetalness: 0.55,
    iridescent: true,
  },
  water: {
    kind: 'liquid',
    base: '#4f6266', accent: '#2e88a3',
    roughness: 0.82, metalness: 0.06, accentRoughness: 0.08, accentMetalness: 0.08,
  },
  sulfuric_acid: {
    kind: 'liquid',
    base: '#4d5234', accent: '#c9eb3b',
    roughness: 0.82, metalness: 0.08, accentRoughness: 0.12, accentMetalness: 0.10,
    glow: EMISSIVE_TIERS.indicator,
  },
  log: {
    kind: 'tree',
    base: '#5a3f2b', accent: '#3d6332',
    roughness: 0.90, metalness: 0, accentRoughness: 0.82, accentMetalness: 0,
  },
  plant_fuel: {
    kind: 'bush',
    base: '#44522d', accent: '#769842',
    roughness: 0.90, metalness: 0, accentRoughness: 0.80, accentMetalness: 0,
  },
};

function rareProfile(kind: string): OreProfile {
  const accent = getItemColorValue(kind, '#c9a7ff');
  return {
    kind: 'crystal',
    base: '#332d42', accent,
    roughness: 0.76, metalness: 0.22, accentRoughness: 0.16, accentMetalness: 0.35,
    translucent: true, glow: EMISSIVE_TIERS.indicator * EMISSIVE_TIERS.coolLuminanceBoost,
  };
}

export function oreProfile(kind: string): OreProfile {
  const exact = PROFILES[kind];
  if (exact) return exact;
  if (/oil/.test(kind)) return PROFILES.crude_oil;
  if (/water|acid|fluid|steam/.test(kind)) return kind.includes('acid') ? PROFILES.sulfuric_acid : PROFILES.water;
  if (/log|wood/.test(kind)) return PROFILES.log;
  if (/plant|bush|leaf|fiber/.test(kind)) return PROFILES.plant_fuel;
  if (/iron/.test(kind)) return PROFILES.iron_ore;
  if (/copper/.test(kind)) return PROFILES.copper_ore;
  if (/coal|graphite/.test(kind)) return PROFILES.coal;
  if (/stone|rock|limestone/.test(kind)) return PROFILES.stone_ore;
  if (/silicon/.test(kind)) return PROFILES.silicon_ore;
  if (/titanium/.test(kind)) return PROFILES.titanium_ore;
  return rareProfile(kind);
}

const oreTime = { value: 0 };

/** 推进液面虹彩与微光相位；冻结/减弱动效时传 0 保证逐帧一致。 */
export function setOreDepositTime(seconds: number) {
  oreTime.value = seconds;
}

function hash(variant: number, index: number, salt: number) {
  let value = Math.imul(variant + 131, 374761393) ^ Math.imul(index + 577, 668265263) ^ Math.imul(salt + 19, 1274126177);
  value = Math.imul(value ^ (value >>> 13), 1274126177);
  return ((value ^ (value >>> 16)) >>> 0) / 4294967296;
}

function color(hex: string) {
  return new THREE.Color().setStyle(hex, THREE.SRGBColorSpace);
}

function normalized(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = source.index ? source.toNonIndexed() : source.clone();
  for (const name of Object.keys(geometry.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'uv') geometry.deleteAttribute(name);
  }
  if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
  if (!geometry.getAttribute('uv')) {
    const count = geometry.getAttribute('position').count;
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }
  return geometry;
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const cleaned = parts.map(normalized);
  const merged = mergeGeometries(cleaned, false);
  for (const part of parts) part.dispose();
  for (const part of cleaned) part.dispose();
  merged.computeBoundingSphere();
  return merged;
}

function baked(
  geometry: THREE.BufferGeometry,
  position: [number, number, number],
  scale: [number, number, number],
  rotation: [number, number, number],
) {
  const matrix = new THREE.Matrix4().compose(
    new THREE.Vector3(...position),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(...rotation)),
    new THREE.Vector3(...scale),
  );
  geometry.applyMatrix4(matrix);
  return geometry;
}

let scannedRocks: RockMeshAsset[] = [];
let scannedPromise: Promise<RockMeshAsset[]> | null = null;

/** 场景构造时调用一次：岩石就绪后重建矿点（签名不变也要重建）。 */
export function preloadOreRocks(onReady?: () => void) {
  if (!scannedPromise) {
    scannedPromise = preloadRockMeshes().then((assets) => {
      scannedRocks = assets;
      if (assets.length) onReady?.();
      return assets;
    });
  } else {
    void scannedPromise.then((assets) => { if (assets.length) onReady?.(); });
  }
  return scannedPromise;
}

/**
 * 扫描岩石矿座：1 块 Poly Haven 真实扫描主岩 + 低面数伴生碎岩（按 variant 确定性拼成露头并微嵌地表）。
 * 相比旧版 3 块主岩（~5,400 面/点），保留真实扫描主岩轮廓与微法线细节，同时把单点三角预算降到 ~1,860 面。
 */
function scannedRockGeometry(variant: number, count: number, squashY = 1) {
  const parts: THREE.BufferGeometry[] = [];
  const scannedCount = Math.max(1, Math.min(count, 1));
  for (let index = 0; index < scannedCount; index++) {
    const asset = scannedRocks[(variant + index) % scannedRocks.length];
    const scale = 0.31;
    parts.push(baked(
      asset.geometry.clone(),
      [0, -0.015, 0],
      [scale, scale * squashY * (0.76 + hash(variant, index, 13) * 0.28), scale * (0.86 + hash(variant, index, 17) * 0.26)],
      [0, hash(variant, index, 19) * Math.PI * 2, 0],
    ));
  }
  const screeCount = Math.max(2, count);
  for (let index = 0; index < screeCount; index++) {
    const angle = (index + 1) * 2.399963 + hash(variant, index, 3) * 0.7;
    const spread = 0.16 + hash(variant, index, 7) * 0.14;
    const size = 0.08 + hash(variant, index, 11) * 0.06;
    parts.push(baked(
      new THREE.IcosahedronGeometry(1, 0),
      [Math.cos(angle) * spread, size * 0.22 * squashY, Math.sin(angle) * spread],
      [size, size * squashY * (0.48 + hash(variant, index, 13) * 0.26), size * (0.78 + hash(variant, index, 17) * 0.35)],
      [hash(variant, index, 23) * 0.7, angle, hash(variant, index, 29) * 0.7],
    ));
  }
  return merge(parts);
}

/** 石矿层理岩板伴生件（低面数棱角花岗岩片，替代原先额外 1,800 面的第 4 块扫描岩）。 */
function stoneSlabGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  for (let index = 0; index < 5; index++) {
    const angle = index * 1.26 + hash(variant, index, 241) * 0.45;
    const r = index === 0 ? 0.03 : 0.11 + hash(variant, index, 251) * 0.15;
    const w = 0.13 + hash(variant, index, 257) * 0.08;
    const h = 0.055 + hash(variant, index, 263) * 0.055;
    const d = 0.10 + hash(variant, index, 269) * 0.07;
    parts.push(baked(
      new THREE.BoxGeometry(w, h, d),
      [Math.cos(angle) * r, h * 0.5 + 0.03, Math.sin(angle) * r],
      [1, 1, 1],
      [(hash(variant, index, 271) - 0.5) * 0.24, angle, (hash(variant, index, 277) - 0.5) * 0.24],
    ));
  }
  return merge(parts);
}

/**
 * 被建筑/传送带压盖时的低矮碎矿基床（顶点高度直接烘焙在 <= 0.052，远离传送带带面）：
 * 彻底取代旧版 `group.scale.y *= 0.1` 的 10:1 非均匀压扁，杜绝掠射角法线矩阵奇异与法线贴图 NaN/Inf 爆屏，
 * 同时把被采矿机压住的矿点从数千面扫描岩降到 ~80 面。
 */
function coveredBedGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  // 中心浅矿层基盘（高度 0.036，略微嵌地）
  parts.push(baked(
    new THREE.CylinderGeometry(0.32, 0.37, 0.036, 7),
    [0, 0.014, 0],
    [1, 1, 0.94 + hash(variant, 0, 281) * 0.12],
    [0, hash(variant, 0, 283) * Math.PI * 2, 0],
  ));
  // 4 块低矮外缘碎矿块（顶高 <= 0.052，保留建筑底座边缘的矿脉辨识度）
  for (let index = 0; index < 4; index++) {
    const angle = index * 1.57 + hash(variant, index, 293) * 0.55;
    const radius = 0.18 + hash(variant, index, 307) * 0.14;
    const w = 0.10 + hash(variant, index, 311) * 0.06;
    const h = 0.028 + hash(variant, index, 313) * 0.016;
    const d = 0.08 + hash(variant, index, 317) * 0.05;
    parts.push(baked(
      new THREE.BoxGeometry(w, h, d),
      [Math.cos(angle) * radius, h * 0.5 + 0.006, Math.sin(angle) * radius],
      [1, 1, 1],
      [0, angle, 0],
    ));
  }
  return merge(parts);
}

/** 铁矿脉：斜插出露头的厚重磁铁矿金属脉板与棱块（< 240 面，强轮廓与金属高光）。 */
function ironVeinGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  // 5 块斜插赤铁/磁铁矿棱板
  for (let index = 0; index < 5; index++) {
    const angle = index * 1.28 + hash(variant, index, 61) * 0.45;
    const r = index === 0 ? 0.04 : 0.12 + hash(variant, index, 67) * 0.16;
    const w = 0.065 + hash(variant, index, 71) * 0.055;
    const h = 0.16 + hash(variant, index, 73) * 0.16;
    const d = 0.032 + hash(variant, index, 79) * 0.025;
    parts.push(baked(
      new THREE.BoxGeometry(w, h, d),
      [Math.cos(angle) * r, h * 0.42 + 0.06, Math.sin(angle) * r],
      [1, 1, 1],
      [(hash(variant, index, 83) - 0.5) * 0.55, angle, (hash(variant, index, 89) - 0.5) * 0.55],
    ));
  }
  // 12 颗表面金属晶粒
  for (let index = 0; index < 12; index++) {
    const angle = hash(variant, index, 97) * Math.PI * 2;
    const radius = 0.07 + hash(variant, index, 101) * 0.22;
    const size = 0.022 + hash(variant, index, 103) * 0.022;
    parts.push(baked(
      new THREE.OctahedronGeometry(1, 0),
      [Math.cos(angle) * radius, 0.10 + hash(variant, index, 107) * 0.18, Math.sin(angle) * radius],
      [size, size * 0.85, size],
      [hash(variant, index, 109) * 3, angle, hash(variant, index, 113) * 3],
    ));
  }
  return merge(parts);
}

/** 铜矿脉：放射状斜伸的红铜六角晶柱与氧化铜棱条（< 260 面）。 */
function copperVeinGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  for (let index = 0; index < 7; index++) {
    const angle = index * 2.399963 + hash(variant, index, 127) * 0.5;
    const r = index === 0 ? 0.03 : 0.10 + hash(variant, index, 131) * 0.18;
    const height = index === 0 ? 0.28 : 0.13 + hash(variant, index, 137) * 0.14;
    const radius = 0.032 + hash(variant, index, 139) * 0.024;
    parts.push(baked(
      new THREE.CylinderGeometry(radius * 0.45, radius, height, 6),
      [Math.cos(angle) * r, height * 0.46 + 0.05, Math.sin(angle) * r],
      [1, 1, 1],
      [Math.cos(angle) * 0.42, angle, Math.sin(angle) * 0.42],
    ));
  }
  return merge(parts);
}

/** 钛矿脉：锐利倾斜的银蓝金属棱片阵（< 220 面，一眼区分于铁/铜）。 */
function titaniumBladeGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  for (let index = 0; index < 6; index++) {
    const angle = index * 1.05 + hash(variant, index, 149) * 0.4;
    const r = index === 0 ? 0.02 : 0.09 + hash(variant, index, 151) * 0.17;
    const height = index === 0 ? 0.36 : 0.17 + hash(variant, index, 157) * 0.17;
    const width = index === 0 ? 0.11 : 0.055 + hash(variant, index, 163) * 0.04;
    parts.push(baked(
      new THREE.CylinderGeometry(0.008, width, height, 4),
      [Math.cos(angle) * r, height * 0.46 + 0.04, Math.sin(angle) * r],
      [1.25, 1, 0.42],
      [Math.cos(angle) * 0.34, angle, Math.sin(angle) * 0.34],
    ));
  }
  return merge(parts);
}

/** 无烟煤层：阶梯状高光黑曜棱块，棱面干脆反光（< 240 面）。 */
function coalSeamGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  for (let index = 0; index < 6; index++) {
    const angle = index * 1.15 + hash(variant, index, 173) * 0.5;
    const r = index === 0 ? 0.02 : 0.10 + hash(variant, index, 179) * 0.18;
    const w = 0.12 + hash(variant, index, 181) * 0.09;
    const h = 0.08 + hash(variant, index, 191) * 0.13;
    const d = 0.10 + hash(variant, index, 193) * 0.08;
    parts.push(baked(
      new THREE.BoxGeometry(w, h, d),
      [Math.cos(angle) * r, h * 0.48 + 0.05, Math.sin(angle) * r],
      [1, 1, 1],
      [(hash(variant, index, 197) - 0.5) * 0.28, angle, (hash(variant, index, 199) - 0.5) * 0.28],
    ));
  }
  return merge(parts);
}

/** 通用不规则岩块群（扫描岩石未就绪时的回退）。 */
function rockGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  for (let index = 0; index < 7; index++) {
    const angle = index * 2.399963 + hash(variant, index, 3) * 0.6;
    const spread = index === 0 ? 0 : 0.10 + hash(variant, index, 7) * 0.20;
    const size = index === 0 ? 0.30 : 0.09 + hash(variant, index, 11) * 0.13;
    parts.push(baked(
      new THREE.IcosahedronGeometry(1, 0),
      [Math.cos(angle) * spread, size * (index === 0 ? 0.34 : 0.24), Math.sin(angle) * spread],
      [size, size * (index === 0 ? 0.72 : 0.5 + hash(variant, index, 13) * 0.3), size * (0.75 + hash(variant, index, 17) * 0.4)],
      [hash(variant, index, 19) * 0.9, angle, hash(variant, index, 23) * 0.9],
    ));
  }
  return merge(parts);
}

/** 多层六角晶簇：主峰尖棱柱 + 6 根斜生次晶 + 基底碎晶（带顶部尖锥，轮廓凌厉）。 */
function crystalGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  const spire = (x: number, z: number, radius: number, shaft: number, tip: number, tiltX: number, yaw: number, tiltZ: number) => {
    const body = new THREE.CylinderGeometry(radius * 0.82, radius, shaft, 6);
    body.translate(0, shaft * 0.5, 0);
    const cap = new THREE.ConeGeometry(radius * 0.82, tip, 6);
    cap.translate(0, shaft + tip * 0.5, 0);
    parts.push(baked(body, [x, 0.02, z], [1, 1, 1], [tiltX, yaw, tiltZ]));
    parts.push(baked(cap, [x, 0.02, z], [1, 1, 1], [tiltX, yaw, tiltZ]));
  };
  // 主晶柱
  spire(0, 0, 0.088, 0.31, 0.14, 0.08, hash(variant, 0, 29) * Math.PI, -0.06);
  // 周围次晶柱
  for (let index = 1; index <= 6; index++) {
    const angle = index * 2.399963 + hash(variant, index, 29) * 0.65;
    const spread = 0.09 + hash(variant, index, 31) * 0.14;
    const shaft = 0.13 + hash(variant, index, 37) * 0.14;
    const radius = 0.036 + hash(variant, index, 41) * 0.032;
    const tilt = 0.24 + hash(variant, index, 43) * 0.22;
    spire(Math.cos(angle) * spread, Math.sin(angle) * spread, radius, shaft, shaft * 0.42, Math.sin(angle) * tilt, angle, -Math.cos(angle) * tilt);
  }
  return merge(parts);
}

/** 液池环状岩缘（火山口/渗油坑围岩）：围着液面形成起伏岩脊而不是盖住水面。 */
function craterRimGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  const stones = 9;
  for (let index = 0; index < stones; index++) {
    const angle = (index / stones) * Math.PI * 2 + hash(variant, index, 211) * 0.32;
    const radius = 0.36 + hash(variant, index, 223) * 0.07;
    const sx = 0.11 + hash(variant, index, 227) * 0.07;
    const sy = 0.055 + hash(variant, index, 229) * 0.055;
    const sz = 0.09 + hash(variant, index, 233) * 0.06;
    parts.push(baked(
      new THREE.DodecahedronGeometry(1, 0),
      [Math.cos(angle) * radius, sy * 0.42, Math.sin(angle) * radius],
      [sx, sy, sz],
      [hash(variant, index, 239) * 0.4, angle, hash(variant, index, 241) * 0.4],
    ));
  }
  return merge(parts);
}

/** 液池表面：不规则圆盘，微起伏避免机械圆井观感。 */
function poolGeometry(variant: number) {
  const geometry = new THREE.CircleGeometry(0.41, 24);
  const positions = geometry.attributes.position as THREE.BufferAttribute;
  for (let index = 0; index < positions.count; index++) {
    const x = positions.getX(index), y = positions.getY(index);
    const radius = Math.hypot(x, y);
    if (radius < 0.01) continue;
    const wobble = 0.90 + hash(variant, index, 43) * 0.16;
    positions.setXY(index, x * wobble, y * wobble);
  }
  geometry.computeVertexNormals();
  return baked(geometry, [0, 0.012, 0], [1, 1, 1], [-Math.PI / 2, 0, 0]);
}

/** 树木主干与粗根（与树冠分离着色，告别整棵单色圆锥）。 */
function treeTrunkGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [
    baked(new THREE.CylinderGeometry(0.036, 0.072, 0.44, 7), [0, 0.21, 0], [1, 1, 1], [0.05, hash(variant, 1, 47) * 0.5, -0.04]),
  ];
  for (let i = 0; i < 3; i++) {
    const angle = i * (Math.PI * 2 / 3) + hash(variant, i, 51);
    parts.push(baked(
      new THREE.CylinderGeometry(0.014, 0.034, 0.16, 5),
      [Math.cos(angle) * 0.07, 0.05, Math.sin(angle) * 0.07],
      [1, 1, 1],
      [Math.sin(angle) * 0.85, angle, -Math.cos(angle) * 0.85],
    ));
  }
  return merge(parts);
}

/** 多层非对称有机树冠簇。 */
function treeCanopyGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [
    baked(new THREE.DodecahedronGeometry(0.19, 1), [0, 0.52, 0], [1.15, 0.82, 1.05], [0, hash(variant, 0, 53) * Math.PI, 0]),
  ];
  for (let index = 0; index < 4; index++) {
    const angle = index * 1.57 + hash(variant, index, 55) * 0.5;
    const r = 0.11 + hash(variant, index, 57) * 0.06;
    const s = 0.11 + hash(variant, index, 59) * 0.055;
    parts.push(baked(
      new THREE.DodecahedronGeometry(s, 0),
      [Math.cos(angle) * r, 0.43 + (index % 2) * 0.12, Math.sin(angle) * r],
      [1.1, 0.78, 1.0],
      [0.2, angle, 0.15],
    ));
  }
  return merge(parts);
}

/** 灌木底座与嫩叶冠层分离。 */
function bushBaseGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  for (let index = 0; index < 4; index++) {
    const angle = index * 2.399963 + hash(variant, index, 61) * 0.4;
    const size = 0.12 + hash(variant, index, 63) * 0.06;
    parts.push(baked(
      new THREE.DodecahedronGeometry(1, 0),
      [Math.cos(angle) * 0.11, size * 0.52, Math.sin(angle) * 0.11],
      [size * 1.15, size * 0.72, size * 1.1],
      [0, angle, 0],
    ));
  }
  return merge(parts);
}

function bushAccentGeometry(variant: number) {
  const parts: THREE.BufferGeometry[] = [];
  for (let index = 0; index < 5; index++) {
    const angle = index * 1.25 + hash(variant, index, 67) * 0.5;
    const size = 0.075 + hash(variant, index, 71) * 0.045;
    parts.push(baked(
      new THREE.DodecahedronGeometry(1, 0),
      [Math.cos(angle) * 0.09, 0.13 + hash(variant, index, 73) * 0.08, Math.sin(angle) * 0.09],
      [size * 1.1, size * 0.85, size],
      [0.2, angle, 0.2],
    ));
  }
  return merge(parts);
}

const depletedCache = new Map<string, THREE.MeshStandardMaterial>();
function depletedMaterial(kind: string, profile: OreProfile) {
  const cached = depletedCache.get(kind);
  if (cached) return cached;
  const material = new THREE.MeshStandardMaterial({
    color: color(profile.base).multiplyScalar(0.42),
    roughness: 0.96, metalness: 0, flatShading: true,
  });
  material.name = `ore-${kind}-depleted`;
  depletedCache.set(kind, material);
  return material;
}

const coveredMaterialCache = new Map<string, THREE.MeshStandardMaterial>();
const coveredGeometryCache = new Map<number, THREE.BufferGeometry>();

/** 被建筑压盖时的无 normalMap 哑光矿床材质（保留矿种辨识度，杜绝切空间偏导奇异）。 */
function coveredMaterial(kind: string, profile: OreProfile) {
  const cached = coveredMaterialCache.get(kind);
  if (cached) return cached;
  const blended = color(profile.base).lerp(color(profile.accent), 0.28);
  const material = new THREE.MeshStandardMaterial({
    color: blended,
    roughness: Math.max(0.84, profile.roughness),
    metalness: Math.min(profile.metalness, 0.32),
    flatShading: true,
  });
  material.name = `ore-${kind}-covered`;
  coveredMaterialCache.set(kind, material);
  return material;
}

function coveredGeometry(variant: number) {
  const slot = variant % VARIANTS;
  const cached = coveredGeometryCache.get(slot);
  if (cached) return cached;
  const geometry = coveredBedGeometry(slot);
  coveredGeometryCache.set(slot, geometry);
  return geometry;
}

interface OreAssets {
  base: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
  baseGeometry: THREE.BufferGeometry;
  accentGeometry: THREE.BufferGeometry;
}

const assetCache = new Map<string, OreAssets>();
const VARIANTS = 3;

function materialFor(profile: OreProfile, accent: boolean) {
  const hex = accent ? profile.accent : profile.base;
  const roughness = accent && profile.accentRoughness !== undefined ? profile.accentRoughness : profile.roughness;
  const metalness = accent && profile.accentMetalness !== undefined ? profile.accentMetalness : profile.metalness;
  const shouldGlow = Boolean(profile.glow && (accent || profile.kind === 'liquid'));
  const material = new THREE.MeshStandardMaterial({
    color: color(hex),
    roughness,
    metalness,
    flatShading: profile.kind === 'bush' || (accent && (profile.kind === 'crystal' || profile.silhouette === 'coal' || profile.silhouette === 'titanium')),
    transparent: Boolean(accent && profile.translucent),
    opacity: accent && profile.translucent ? 0.88 : 1,
    emissive: shouldGlow ? color(hex) : new THREE.Color(0x000000),
    emissiveIntensity: shouldGlow ? (profile.glow ?? 0) : 0,
  });
  if (accent && profile.kind === 'liquid') {
    material.roughness = roughness;
    material.metalness = metalness;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.swOreTime = oreTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 swOreWorld;\nvarying vec2 swOreLocal;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nswOreWorld = (modelMatrix * vec4(position, 1.0)).xyz;\nswOreLocal = position.xz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float swOreTime;\nvarying vec3 swOreWorld;\nvarying vec2 swOreLocal;')
        .replace('#include <emissivemap_fragment>', /* glsl */`
          #include <emissivemap_fragment>
          float swPoolR = length(swOreLocal) * 2.5;
          float swRipple = sin(swPoolR * 12.0 - swOreTime * 1.4) * 0.5 + 0.5;
          ${profile.iridescent ? `
          // 原油薄膜干涉虹彩：紫/青/琥珀色带缓慢漂移，油面高光有层次。
          float swFilm = sin(swOreWorld.x * 19.0 + swOreWorld.z * 11.0 + swOreTime * 0.25 + swRipple * 1.8) * 0.5 + 0.5;
          float swFilm2 = sin(swOreWorld.z * 27.0 - swOreWorld.x * 13.0 - swOreTime * 0.19) * 0.5 + 0.5;
          vec3 swOilRainbow = mix(vec3(0.22, 0.08, 0.36), vec3(0.06, 0.30, 0.34), swFilm);
          swOilRainbow = mix(swOilRainbow, vec3(0.32, 0.22, 0.06), swFilm2 * 0.45);
          totalEmissiveRadiance += swOilRainbow * (0.35 + 0.65 * swRipple);
          ` : `
          // 酸液/水池：同心波纹与脉冲微光（swOreTime = 0 冻结相位固定）。
          float swPulse = 0.68 + 0.32 * sin(swOreWorld.x * 9.0 + swOreWorld.z * 7.0 + swOreTime * 0.95);
          totalEmissiveRadiance *= swPulse * (0.78 + 0.36 * swRipple);
          `}
        `);
    };
    material.customProgramCacheKey = () => `ore-liquid-${profile.iridescent ? 'oil' : 'acid'}-v2`;
  }
  if (!accent && (profile.kind === 'rock' || profile.kind === 'crystal') && scannedRocks.length) {
    const detail = scannedRocks[0].material.map;
    if (detail) {
      const tiled = detail.clone();
      tiled.wrapS = tiled.wrapT = THREE.RepeatWrapping;
      tiled.repeat.set(6, 6);
      tiled.needsUpdate = true;
      material.map = neutralizedDetail(tiled);
      material.roughness = Math.max(0.68, profile.roughness);
    }
    if (scannedRocks[0].material.normalMap) {
      material.normalMap = scannedRocks[0].material.normalMap;
      material.normalScale = new THREE.Vector2(0.65, 0.65);
    }
  }
  material.name = `ore-${accent ? 'accent' : 'base'}`;
  return material;
}

function neutralizedDetail(source: THREE.Texture): THREE.Texture {
  const image = source.image as { width?: number; height?: number } | undefined;
  if (typeof document === 'undefined' || !image?.width || !image?.height) return source;
  const canvas = document.createElement('canvas');
  canvas.width = image.width; canvas.height = image.height;
  const context = canvas.getContext('2d');
  if (!context) return source;
  context.drawImage(image as CanvasImageSource, 0, 0);
  const data = context.getImageData(0, 0, canvas.width, canvas.height);
  const sums = [0, 0, 0];
  for (let i = 0; i < data.data.length; i += 4) { sums[0] += data.data[i]; sums[1] += data.data[i + 1]; sums[2] += data.data[i + 2]; }
  const count = data.data.length / 4;
  const means = sums.map(sum => Math.max(1, sum / count));
  for (let i = 0; i < data.data.length; i += 4) {
    for (let channel = 0; channel < 3; channel++) data.data[i + channel] = Math.min(255, Math.round(data.data[i + channel] * 230 / means[channel]));
  }
  context.putImageData(data, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.copy(source.repeat);
  texture.needsUpdate = true;
  return texture;
}

/** 取（并缓存）某 kind 的共享几何与材质；`variant` 决定岩块摆位。 */
export function oreAssets(kind: string, variant = 0): OreAssets {
  const profile = oreProfile(kind);
  const key = `${kind}:${variant % VARIANTS}`;
  const cached = assetCache.get(key);
  if (cached) return cached;
  let baseGeometry: THREE.BufferGeometry;
  let accentGeometry: THREE.BufferGeometry;
  switch (profile.kind) {
    case 'crystal':
      baseGeometry = scannedRocks.length ? scannedRockGeometry(variant, 1, 0.72) : rockGeometry(variant);
      accentGeometry = crystalGeometry(variant);
      break;
    case 'liquid':
      baseGeometry = craterRimGeometry(variant);
      accentGeometry = poolGeometry(variant);
      break;
    case 'tree':
      baseGeometry = treeTrunkGeometry(variant);
      accentGeometry = treeCanopyGeometry(variant);
      break;
    case 'bush':
      baseGeometry = bushBaseGeometry(variant);
      accentGeometry = bushAccentGeometry(variant);
      break;
    default: {
      baseGeometry = scannedRocks.length ? scannedRockGeometry(variant, 1) : rockGeometry(variant);
      switch (profile.silhouette) {
        case 'iron': accentGeometry = ironVeinGeometry(variant); break;
        case 'copper': accentGeometry = copperVeinGeometry(variant); break;
        case 'titanium': accentGeometry = titaniumBladeGeometry(variant); break;
        case 'coal': accentGeometry = coalSeamGeometry(variant); break;
        default:
          accentGeometry = stoneSlabGeometry(variant);
          break;
      }
      break;
    }
  }
  const assets: OreAssets = {
    base: materialFor(profile, false),
    accent: materialFor(profile, true),
    baseGeometry,
    accentGeometry,
  };
  assetCache.set(key, assets);
  return assets;
}

export interface OreDepositOptions {
  /** 位置决定的变体号（0..2），让相邻矿点轮廓不完全一样。 */
  variant?: number;
  /** 矿脉是否被建筑（采矿机/传送带等）压在底下：压扁成矿层露头，不穿透建筑。 */
  covered?: boolean;
  /** 矿脉是否已枯竭（有限矿剩余为 0）：退成低矮灰暗的采空区。 */
  depleted?: boolean;
}

/** 构造单个矿脉露头组；同 kind/variant 共享几何与材质，可被 StaticBatches 直接合批。 */
export function createOreDeposit(kind: string, options: OreDepositOptions = {}): THREE.Group {
  const profile = oreProfile(kind);
  const variant = Math.abs(options.variant ?? 0) % VARIANTS;
  const group = new THREE.Group();
  group.name = `ore-deposit-${kind}`;

  // 被建筑/传送带压盖的非液态矿点：改用直接烘焙的低矮碎矿基床（无 normalMap、无 0.1 极端压扁），
  // 根治掠射角法线奇异导致 HDR NaN/Inf 污染 Bloom，并把被压矿点面数降到 ~80 面。
  if (options.covered && (profile.kind !== 'liquid' || options.depleted)) {
    const material = options.depleted ? depletedMaterial(kind, profile) : coveredMaterial(kind, profile);
    const bed = new THREE.Mesh(coveredGeometry(variant), material);
    bed.castShadow = false;
    bed.receiveShadow = true;
    group.add(bed);
    group.userData.oreKind = profile.kind;
    return group;
  }

  const assets = oreAssets(kind, variant);
  // 只有高耸的树木投射阴影；低矮岩块/晶簇/灌木仅接收阴影（吃 GTAO 接触影与建筑长影），省下 500k+ 阴影面。
  const castsShadow = profile.kind === 'tree' && !options.covered;
  const base = new THREE.Mesh(assets.baseGeometry, assets.base);
  base.castShadow = castsShadow;
  base.receiveShadow = true;
  group.add(base);
  if (!options.depleted) {
    const accent = new THREE.Mesh(assets.accentGeometry, assets.accent);
    accent.castShadow = castsShadow;
    accent.receiveShadow = true;
    if (profile.kind === 'liquid') {
      accent.position.y = 0.014;
    } else if (profile.kind === 'crystal') {
      accent.position.y = 0.04;
    }
    group.add(accent);
  }
  if (options.depleted) {
    group.scale.set(1, 0.42, 1);
    const depleted = depletedMaterial(kind, profile);
    group.traverse((object) => {
      if (object instanceof THREE.Mesh) object.material = depleted;
    });
  } else if (options.covered) {
    // 液态井口无 normalMap：使用安全比例 0.42（顶高 <= 0.065，无 10:1 奇异压扁）保留油/水井视觉。
    group.scale.y *= 0.42;
  }
  group.userData.oreKind = profile.kind;
  return group;
}

/** 释放模块级共享几何/材质（场景销毁时调用；正在使用的实例必须先移除）。 */
export function disposeOreDeposits() {
  for (const assets of assetCache.values()) {
    assets.baseGeometry.dispose();
    assets.accentGeometry.dispose();
    assets.base.map?.dispose();
    assets.accent.map?.dispose();
    // normalMap 属于 scannedRocks 共享，不在此处销毁。
    assets.base.dispose();
    assets.accent.dispose();
  }
  assetCache.clear();
  for (const material of depletedCache.values()) material.dispose();
  depletedCache.clear();
  for (const material of coveredMaterialCache.values()) material.dispose();
  coveredMaterialCache.clear();
  for (const geometry of coveredGeometryCache.values()) geometry.dispose();
  coveredGeometryCache.clear();
}

export { UP };

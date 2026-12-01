import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

import type { UnitFaction } from '../rts-commands';

import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { EMISSIVE_TIERS, FACTION, GLOW, UNIT_PAINT } from './palette';

/**
 * 现成 3D 模型库：两批素材。
 *
 * - Kenney CC0（City Kit Industrial + Space Kit，`city/`、`space/`，见 public/assets/models/THIRD_PARTY.md）：
 *   有彩贴图，进场景靠 `TINT` 的**光乘系数**压到本作阵营色；
 * - Sketchfab CC-BY（`sketchfab/`，见 `client-web/public/assets/models/sketchfab/THIRD_PARTY.md`）：
 *   规整阶段已把贴图去饱和到 35%、均值拉到中灰，进场景直接**乘阵营主色**（`palette.FACTION`），
 *   发光件（emissive 贴图平均亮度 > 阈值）换成阵营发光色。
 *
 * 为什么要这一层：`IndustrialModels.building()` / `unit()` 是同步 API，每帧可能被调用，
 * 而 GLB 加载是异步的。这里把两件事彻底分开：
 * - `preloadIndustrialGltf()`：场景起来时加载一次（模块级单例，所有场景共用同一份模板）；
 * - `instantiateBuilding()` / `instantiateUnit()`：同步返回克隆，没加载完返回 null，
 *   调用方回退现有程序化模型。加载完成后场景调用 `IndustrialModels.reloadTemplates()` 重建一次。
 *
 * 材质：Kenney 的 GLB 里材质是共享的（Space Kit 还用 `KHR_materials_unlit`），
 * 直接改色会污染模板和别的实例。这里在**加载时**按阵营各准备一份模板，
 * 每份模板的材质是独立克隆；实例之间再共享这份阵营材质，静态合批（StaticBatches）
 * 才能按 geometry/material 归并成 InstancedMesh。
 */

export interface GltfModelSpec {
  /** public/assets/models/ 下的相对路径。 */
  file: string;
  /** 归一化之后的尺寸系数（默认 1）。建筑按占地归一，单位按 `UNIT_HEIGHT` 归一，系数只做微调。 */
  scale?: number;
  /** 绕 Y 的朝向修正（弧度，默认 0）。 */
  yaw?: number;
  /** 内置附挂件：模板阶段用程序化几何挂上去，不额外加载 GLB（也不撑大归一化包围盒）。
   * - `rifle`：士兵的步枪；
   * - `hardhat`：工兵的安全帽 + 工具包（与士兵同框时靠轮廓区分，审查 P2 附带项）。 */
  attach?: 'rifle' | 'hardhat';
  /**
   * 贴图已按本作口径预处理过（去饱和 + 均值归一，见 `develop_tools/sketchfab/normalize.mjs`）：
   * 底色直接乘阵营主色，而不是 Kenney 的「光乘系数」。
   */
  tinted?: 'palette';
  /**
   * 发光件的取色覆盖（sRGB）：默认按阵营取 `GLOW.<阵营>`。共用同一 GLB 的两个类型
   * （`plasma_turret` / `sr_plasma_turret`）靠它 + `scale` 区分，模板也按它分开缓存。
   */
  glow?: string;
}

/**
 * 建筑映射：键是服务端 `building.type`，只覆盖原来走通用 `factory()` 兜底的类型。
 * 已经有专属程序化模型的类型（研究站、矿机、熔炉、带子、分拣器、炮塔、发电、仓储、
 * 物流站等）继续用程序化模型，不进这张表。
 */
export const BUILDING_GLTF: Record<string, GltfModelSpec> = {
  // —— Kenney CC0（City Kit Industrial / Space Kit）——
  assembling_machine_mk1: { file: 'city/building-b.glb' },
  assembling_machine_mk2: { file: 'city/building-e.glb' },
  assembling_machine_mk3: { file: 'city/building-d.glb' },
  recomposing_assembler: { file: 'city/building-c.glb' },
  chemical_plant: { file: 'city/building-l.glb' },
  quantum_chemical_plant: { file: 'city/building-m.glb' },
  barracks: { file: 'city/building-a.glb' },
  supply_station: { file: 'city/building-g.glb' },

  water_pump: { file: 'city/water-tower.glb' },
  automatic_piler: { file: 'space/barrels.glb' },


  em_rail_ejector: { file: 'space/rocket_baseA.glb' },
  jammer_tower: { file: 'space/machine_wireless.glb' },
  signal_tower: { file: 'space/satelliteDish_detailed.glb' },
  orbital_collector: { file: 'space/machine_generator.glb' },
  planetary_shield_generator: { file: 'space/structure_detailed.glb' },

  // —— Sketchfab CC-BY（规整后已按本作口径去饱和，直接乘阵营主色）——
  airfield: { file: 'sketchfab/airfield.glb', tinted: 'palette' },
  artificial_star: { file: 'sketchfab/artificial_star.glb', tinted: 'palette' },
  ray_receiver: { file: 'sketchfab/ray_receiver.glb', tinted: 'palette' },
  vehicle_factory: { file: 'sketchfab/vehicle_factory.glb', tinted: 'palette' },
  // 没换的：battlefield_analysis_base / matrix_lab（俯视读不出功能）、mining_machine（是钻探车）、
  // em_rail_ejector（规整后只剩一根线）、barracks（条纹平板读不出兵营）——见 tmp/3a-models/report2.md。
  accumulator: { file: 'sketchfab/accumulator.glb', tinted: 'palette' },
  oil_extractor: { file: 'sketchfab/oil_extractor.glb', tinted: 'palette' },
  oil_refinery: { file: 'sketchfab/oil_refinery.glb', tinted: 'palette' },
  storage_tank: { file: 'sketchfab/storage_tank.glb', tinted: 'palette' },
  tesla_tower: { file: 'sketchfab/tesla_tower.glb', tinted: 'palette' },
  thermal_power_plant: { file: 'sketchfab/thermal_power_plant.glb', tinted: 'palette' },
  vertical_launching_silo: { file: 'sketchfab/vertical_launching_silo.glb', tinted: 'palette' },
  // 五种炮塔的 GLB 带 `turret-barrel` 子节点（炮管朝 +Z），场景按最近敌人写它的 rotation.y。
  gauss_turret: { file: 'sketchfab/gauss_turret.glb', tinted: 'palette' },
  laser_turret: { file: 'sketchfab/laser_turret.glb', tinted: 'palette' },
  missile_turret: { file: 'sketchfab/missile_turret.glb', tinted: 'palette' },
  plasma_turret: { file: 'sketchfab/plasma_turret.glb', tinted: 'palette' },
  // 与 plasma_turret 共用 GLB（同一份几何/材质）：放大 15% + 换成更亮的品青发光，读作更重的型号。
  sr_plasma_turret: { file: 'sketchfab/plasma_turret.glb', scale: 1.15, glow: GLOW.plasmaHeavy, tinted: 'palette' },
  anti_air_turret: { file: 'sketchfab/anti_air_turret.glb', tinted: 'palette' },
};

/**
 * 单位映射：键是服务端 `unit.type`。
 *
 * 不在表里的类型继续用程序化模型：
 * - `logistics_bot` / `transport_robot`：场景按名字找 `logistics-bot-cargo` /
 *   `transport-robot-cargo` 节点做载货显隐与逐单位上色，还依赖转子动画；
 * - `ship` 之外的星图标记沿用同一份 GLB。
 */
export const UNIT_GLTF: Record<string, GltfModelSpec> = {
  // —— Sketchfab CC-BY（第 23 轮 3A models 分支）——
  // 尺寸按 `UNIT_HEIGHT` 的**渲染高度**归一（不是水平最长边）：扁平载具/飞行器按水平边归一会被压到
  // 0.14 格高，几乎看不见；按高度归一后每种单位的视觉体量稳定、俯视轮廓仍由模型自身的宽深决定。
  // 每个模型的「正面」由 `GltfModelSpec.yaw` 统一到 +Z（画廊与转台核对，见 tmp/3a-models/report2.md）。
  executor: { file: 'sketchfab/executor.glb', tinted: 'palette' },
  mecha: { file: 'sketchfab/mecha.glb', yaw: Math.PI / 2, tinted: 'palette' },
  soldier: { file: 'sketchfab/soldier.glb', attach: 'rifle', tinted: 'palette' },
  worker: { file: 'sketchfab/worker.glb', attach: 'hardhat', tinted: 'palette' },
  scout: { file: 'sketchfab/scout.glb', tinted: 'palette' },
  attack_drone: { file: 'sketchfab/attack_drone.glb', tinted: 'palette' },
  artillery: { file: 'sketchfab/artillery.glb', tinted: 'palette' },
  missile_vehicle: { file: 'sketchfab/missile_vehicle.glb', yaw: Math.PI / 2, tinted: 'palette' },
  repair_vehicle: { file: 'sketchfab/repair_vehicle.glb', yaw: Math.PI, tinted: 'palette' },
  supply_truck: { file: 'sketchfab/supply_truck.glb', yaw: Math.PI, tinted: 'palette' },
  dark_fog: { file: 'sketchfab/dark_fog.glb', tinted: 'palette' },
  // 物流无人机/运输船在场景里统一按 `'ship'` 渲染（planet-three-scene 的 runtime.logistics_drones /
  // logistics_ships 共用一个类型），星图上的舰队标记用 `'cargo_ship'`。
  ship: { file: 'sketchfab/ship.glb', tinted: 'palette' },
  cargo_ship: { file: 'sketchfab/cargo_ship.glb', tinted: 'palette' },
};

/**
 * 单位**渲染高度**（格，1 格 = 一个地块）。`fitUnit` 按它把模型等比缩放，所以这是每种单位
 * 在画面里的体量口径，改这里就等于改全部同类单位的视觉尺寸。
 *
 * 取值依据（默认聚焦高度下轮廓可辨）：机甲最高（executor 0.81、mecha 0.73）、工兵略高于步兵
 * （安全帽/工具包让它在同框里不被压住）、黑雾地面单位 = 士兵 × 1.4（压迫感，审查 P3 口径：
 * 原先按水平边归一被放大到 1.3 格，是士兵的 2.5 倍）、车辆 0.14–0.24、飞行器 0.16–0.33。
 */
export const UNIT_HEIGHT: Record<string, number> = {
  executor: 0.81,
  mecha: 0.73,
  soldier: 0.65,
  worker: 0.68,
  scout: 0.29,
  attack_drone: 0.19,
  artillery: 0.14,
  missile_vehicle: 0.19,
  repair_vehicle: 0.19,
  supply_truck: 0.24,
  dark_fog: 0.91,
  ship: 0.16,
  cargo_ship: 0.33,
};

const ROOT = '/assets/models/';
// Sketchfab 那批 GLB 用 EXT_meshopt_compression 压缩（25 MB → 21 MB），GLTFLoader 必须配解码器。
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);

/** 阵营涂装：与 `IndustrialModels` 的 UNIT_FINISH 同义（己方白蓝、敌方橙、黑雾紫/暗红）。 */
type TintKey = UnitFaction | 'own-building' | 'enemy-building';
/**
 * 底色系数。Kenney City Kit 的墙体是中性灰（colormap 里约 #8e95b3 / #667a99），
 * 直接搬进场景会比现有「白陶瓷」暗一档，所以己方建筑把底色提亮到 >1（线性空间允许），
 * 只留深灰窗与结构线，深灰占比才压得住。
 *
 * 光乘系数不够：屋顶在 colormap 里是最深的一档灰，乘 1.5 仍偏暗，俯视时整栋读成「未通电」。
 * 所以己方建筑再叠一个亮度下限（`MIN_BRIGHTNESS`），把深灰抬到中灰偏白，同时保留明暗层次。
 */
const TINT: Record<TintKey, { body: [number, number, number]; accent: number }> = {
  'own-building': { body: [1.34, 1.36, 1.40], accent: 0x3fe6ff },
  'enemy-building': { body: [1.26, 0.98, 0.88], accent: 0xff5a36 },
  own: { body: [1.16, 1.18, 1.22], accent: 0x3fe6ff },
  enemy: { body: [1.26, 0.94, 0.84], accent: 0xff5a36 },
  fog_neutral: { body: [0.76, 0.70, 0.92], accent: 0x8b6dff },
  fog_hostile: { body: [0.98, 0.52, 0.52], accent: 0xff3b6e },
};
const FACTION_KEYS: TintKey[] = ['own', 'enemy', 'fog_neutral', 'fog_hostile'];

interface Prepared {
  /** 已居中、底部贴 Y=0、按阵营上色的模板。 */
  group: THREE.Group;
  size: THREE.Vector3;
}

const templates = new Map<string, Map<TintKey, Prepared>>();
/** 标准化单几何属性为非交错 Float32（与 GLB 同口径，便于 StaticBatches 合并）。 */
function normalizeStaticGeometry(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  for (const name of Object.keys(geometry.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'uv') geometry.deleteAttribute(name);
  }
  if (!geometry.getAttribute('uv')) {
    geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(geometry.getAttribute('position').count * 2), 2));
  }
  return geometry;
}

/** 阵营识别件与接地地基共享几何（全场复用于合批）。 */
const accentGeometry = normalizeStaticGeometry(new THREE.BoxGeometry(1, 1, 1));
const padBevelGeometry = normalizeStaticGeometry(new RoundedBoxGeometry(1, 1, 1, 1, 0.08));
/** 士兵步枪：全场共用一个几何/材质（合批后只多 1 个绘制调用）。 */
const rifleGeometry = normalizeStaticGeometry(new THREE.BoxGeometry(1, 1, 1));
let rifleShared: THREE.MeshStandardMaterial | undefined;
function rifleMaterial() {
  rifleShared ??= new THREE.MeshStandardMaterial({ color: 0x26363e, roughness: 0.34, metalness: 0.78 });
  return rifleShared;
}
let padSkirtShared: THREE.MeshStandardMaterial | undefined;
let padDeckShared: THREE.MeshStandardMaterial | undefined;
function padMaterials() {
  padSkirtShared ??= new THREE.MeshStandardMaterial({ color: FACTION.own.graphite, roughness: 0.62, metalness: 0.42 });
  padDeckShared ??= new THREE.MeshStandardMaterial({ color: FACTION.own.alloy, roughness: 0.36, metalness: 0.82 });
  return { skirt: padSkirtShared, deck: padDeckShared };
}
const accentMaterials = new Map<number, THREE.MeshStandardMaterial>();
let loading: Promise<void> | undefined;

function accentMaterial(color: number): THREE.MeshStandardMaterial {
  let material = accentMaterials.get(color);
  if (!material) {
    const c = new THREE.Color(color);
    const cool = c.b > c.r * 1.15;
    const warmRed = c.r > c.g * 1.45 && c.r > c.b * 1.45;
    // 纯蓝青与深绯红在 Rec.709 亮度权重都偏低，同步补偿让敌我识别件在中景同等清晰。
    const boost = cool ? EMISSIVE_TIERS.coolLuminanceBoost : warmRed ? 1.45 : 1;
    material = new THREE.MeshStandardMaterial({
      color, emissive: color,
      emissiveIntensity: EMISSIVE_TIERS.indicator * boost,
      roughness: 0.28, metalness: 0.25,
    });
    accentMaterials.set(color, material);
  }
  return material;
}

/**
 * 士兵的步枪：按**模板局部坐标**拼三个方块（枪身 / 枪管 / 弹匣），由 `instantiateUnit` 挂到
 * 已缩放的实例上——这样尺寸跟着模板包围盒走，不会撑大归一化包围盒，也不用再加载一个 GLB。
 */
function rifleMesh(size: THREE.Vector3): THREE.Group {
  const rifle = new THREE.Group();
  const material = rifleMaterial();
  const stock = new THREE.Mesh(rifleGeometry, material);
  stock.scale.set(size.y * 0.1, size.y * 0.1, size.y * 0.42);
  const barrel = new THREE.Mesh(rifleGeometry, material);
  barrel.scale.set(size.y * 0.045, size.y * 0.045, size.y * 0.3);
  barrel.position.set(0, size.y * 0.02, size.y * 0.34);
  const magazine = new THREE.Mesh(rifleGeometry, material);
  magazine.scale.set(size.y * 0.06, size.y * 0.16, size.y * 0.08);
  magazine.position.set(0, -size.y * 0.11, size.y * 0.02);
  rifle.add(stock, barrel, magazine);
  // 端在身前：宇航员模型正面朝 +Z，枪管朝前上方伸出轮廓外，等距视角下才读得出来。
  rifle.position.set(size.x * 0.12, size.y * 0.42, size.z * 0.42);
  rifle.rotation.set(-0.12, 0.2, -0.18);
  for (const mesh of rifle.children) { mesh.castShadow = true; mesh.receiveShadow = true; }
  return rifle;
}

/**
 * 工兵的安全帽 + 工具包：按模板局部坐标拼（帽子是半球 + 帽檐，工具包是腰后的小方箱 + 背带）。
 * 与士兵的步枪一样挂在**已缩放**的实例上，不参与归一化包围盒。
 */
function hardHatMesh(size: THREE.Vector3): THREE.Group {
  const kit = new THREE.Group();
  const shell = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2), hatMaterial(0xffb04a));
  shell.scale.set(size.y * 0.115, size.y * 0.085, size.y * 0.12);
  shell.position.set(0, size.y * 0.905, size.y * 0.01);
  const brim = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 0.18, 16), hatMaterial(0xd99a3c));
  brim.scale.set(size.y * 0.135, size.y * 0.02, size.y * 0.14);
  brim.position.set(0, size.y * 0.9, size.y * 0.02);
  // 工具包：腰后的小方箱 + 两条背带（深色，和白色机体拉开明暗）。
  const box = new THREE.Mesh(rifleGeometry, hatMaterial(0x2b3a42));
  box.scale.set(size.y * 0.2, size.y * 0.13, size.y * 0.09);
  box.position.set(0, size.y * 0.44, -size.y * 0.2);
  const strap = new THREE.Mesh(rifleGeometry, hatMaterial(0x2b3a42));
  strap.scale.set(size.y * 0.05, size.y * 0.3, size.y * 0.03);
  strap.position.set(size.y * 0.1, size.y * 0.62, -size.y * 0.12);
  strap.rotation.z = 0.35;
  kit.add(shell, brim, box, strap);
  for (const mesh of kit.children) { mesh.castShadow = true; mesh.receiveShadow = true; }
  return kit;
}

/** 安全帽/工具包共用材质（同色只建一次，合批后绘制调用不涨）。 */
const hatMaterials = new Map<number, THREE.MeshStandardMaterial>();
function hatMaterial(color: number): THREE.MeshStandardMaterial {
  let material = hatMaterials.get(color);
  if (!material) {
    material = new THREE.MeshStandardMaterial({ color, roughness: 0.55, metalness: 0.1 });
    hatMaterials.set(color, material);
  }
  return material;
}

/**
 * 模板准备：转成标准材质（Kenney Space Kit 是 unlit，进场景没有明暗会像贴纸）、
 * 按阵营乘底色、居中落地。只在加载时做一次。
 *
 * 同一个源材质在一份模板里只克隆一次：`batchStatic` 按材质归并，
 * 每个网格各克隆一份材质的话合并会失效，绘制调用会翻好几倍。
 */
/**
 * Sketchfab 素材的阵营涂装色（sRGB）：底色直接取 `palette.FACTION.<阵营>.ceramic`，
 * 发光件取 `palette.GLOW`。贴图在规整阶段已去饱和到 35%、均值拉到中灰，所以这里
 * 是「乘主色」而不是 Kenney 的「光乘系数」。
 */
/**
 * 材质是否「发光件」：
 * - 有 emissive 贴图：8×8 采样均值 > `EMISSIVE_MEAN_THRESHOLD`（作者常把整张 albedo 塞进 emissive 槽，
 *   整张全黑/全亮都不算）；
 * - 只有 emissiveFactor（`thermal_power_plant` 的蓝色核心、`worker` 的红色指示灯）：factor 亮度 > 0.05 即算。
 *   这类材质的 emissive 是作者对**单个零件**的意图，不会像贴图那样铺满全身，保留它是安全的；
 *   规整管线已经把「整块 albedo 复制进 emissive」的高亮度材质（> 0.6）清零了。
 */
export function isGlowMaterial(source: THREE.MeshStandardMaterial, mean?: number): boolean {
  if (source.emissiveMap) {
    if (mean !== undefined) return mean > EMISSIVE_MEAN_THRESHOLD;
    const stats = emissiveStats(source.emissiveMap);
    // 1. 整体较亮（反应堆/灯箱）→ 真发光件；
    // 2. 局部高亮点（机甲目镜/能量核/推进器喷口：高 max + 占比 0.2%–42%，过滤掉暗淡整张 albedo 误塞）。
    return stats.mean > EMISSIVE_MEAN_THRESHOLD
      || (stats.max >= 115 && stats.brightFraction >= 0.002 && stats.brightFraction <= 0.42);
  }
  const { r, g, b } = source.emissive;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.05;
}

/** 发光判定缓存（源材质 → 是否发光件）。同一 GLB 的 4 个阵营模板共用，只采样一次。 */
const glowingSourceMaterials = new WeakMap<THREE.Material, boolean>();

const PALETTE_TINT: Record<TintKey, { armor: string; glow: string; lift?: number }> = {
  'own-building': { armor: FACTION.own.ceramic, glow: GLOW.own, lift: 1.12 },
  'enemy-building': { armor: FACTION.enemy.ceramic, glow: GLOW.enemy, lift: 1.22 },
  // 去掉旧版全机自发光 floor（会抹平方向光阴影与 GTAO），靠接地 PMREM IBL + 适度漫反射抬升保层次。
  // 敌方绯红（fog_hostile #6e2228）与橙灰（enemy）按 Rec.709 亮度差异分别校准，中景背光面清晰可读且不破 Bloom。
  own: { armor: UNIT_PAINT.own.armor, glow: UNIT_PAINT.own.light, lift: 1.24 },
  enemy: { armor: UNIT_PAINT.enemy.armor, glow: UNIT_PAINT.enemy.light, lift: 1.28 },
  fog_neutral: { armor: UNIT_PAINT.fog_neutral.armor, glow: UNIT_PAINT.fog_neutral.light, lift: 1.14 },
  fog_hostile: { armor: UNIT_PAINT.fog_hostile.armor, glow: UNIT_PAINT.fog_hostile.light, lift: 1.56 },
};

const EMISSIVE_MEAN_THRESHOLD = 20;

/** 32×32 采样 emissive 贴图的均值、峰值与高亮像素占比（保留机甲目镜/反应堆等局部真发光件）。 */
function emissiveStats(map: THREE.Texture): { mean: number; max: number; brightFraction: number } {
  const image = map.image as (HTMLImageElement | ImageBitmap | undefined);
  if (!image || typeof document === 'undefined') return { mean: 0, max: 0, brightFraction: 0 };
  try {
    const size = 32;
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) return { mean: 0, max: 0, brightFraction: 0 };
    context.drawImage(image as CanvasImageSource, 0, 0, size, size);
    const { data } = context.getImageData(0, 0, size, size);
    let sum = 0, max = 0, bright = 0;
    const pixels = data.length / 4;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      sum += luma;
      if (luma > max) max = luma;
      if (luma >= 96) bright++;
    }
    return { mean: sum / pixels, max, brightFraction: bright / pixels };
  } catch {
    return { mean: 0, max: 0, brightFraction: 0 };
  }
}

/**
 * `palette` 涂装（Sketchfab 素材）：底色**直接乘阵营主色**（贴图已去饱和到 35%、
 * 均值拉到中灰），发光件换成阵营发光色。
 *
 * 发光件判定见 `EMISSIVE_MEAN_THRESHOLD`：只有「有 emissive 贴图且确实亮」的材质才换发光色，
 * 其余一律上装甲色——否则作者把 albedo 塞进 emissive 槽的模型会整机染色。
 */
function preparePalette(scene: THREE.Object3D, faction: TintKey, spec: GltfModelSpec): Prepared {
  const root = scene.clone(true);
  const host = new THREE.Box3().setFromObject(root);
  const size = host.getSize(new THREE.Vector3());
  const center = host.getCenter(new THREE.Vector3());
  const { armor, lift } = PALETTE_TINT[faction];
  const glow = spec.glow ?? PALETTE_TINT[faction].glow;
  const armorColor = new THREE.Color(armor);
  if (faction === 'fog_hostile') armorColor.offsetHSL(0, 0.06, 0.06);
  if (lift) armorColor.multiplyScalar(lift);
  const glowColor = new THREE.Color(glow);
  const coolGlow = glowColor.b > glowColor.r * 1.1;
  const warmRedGlow = glowColor.r > glowColor.g * 1.45 && glowColor.r > glowColor.b * 1.45;
  const glowBoost = coolGlow ? EMISSIVE_TIERS.coolLuminanceBoost : warmRedGlow ? 1.58 : 1;
  const isHostileCrimson = faction === 'fog_hostile' || faction === 'enemy';
  const materials = new Map<THREE.Material, THREE.Material>();
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    object.castShadow = true;
    object.receiveShadow = true;
    const source = object.material as THREE.Material;
    let material = materials.get(source);
    if (!material) {
      material = source.clone();
      if (material instanceof THREE.MeshStandardMaterial) {
        material.color.copy(armorColor);
        const glowing = glowingSourceMaterials.has(source) ? glowingSourceMaterials.get(source)! : (() => {
          const value = isGlowMaterial(source as THREE.MeshStandardMaterial);
          glowingSourceMaterials.set(source, value);
          return value;
        })();
        if (glowing) {
          // 发光件走共享 HDR core 档位（纯青/品红/深红按视觉亮度补偿），有 emissiveMap 时仅局部发光。
          material.emissive.copy(glowColor);
          material.emissiveIntensity = EMISSIVE_TIERS.core * glowBoost;
        } else {
          material.emissive.setRGB(0, 0, 0);
          material.emissiveIntensity = 0;
        }
        // 解锁 Sketchfab 规整阶段压扁的金属/粗糙动态范围：接地 PMREM IBL 下金属倒角与装甲面拉开质感层次；
        // 敌方绯红/暗红单位略收金属度，让背光面吃进更多半球漫反射而不发黑。
        const metalScale = faction === 'fog_hostile' ? 0.78 : isHostileCrimson ? 0.88 : 1;
        if (material.metalnessMap) {
          material.metalness = Math.min(0.82, Math.max(0.42, material.metalness * 1.95)) * metalScale;
        } else {
          material.metalness = Math.min(0.68, Math.max(0.18, material.metalness * 1.35)) * metalScale;
        }
        if (material.roughnessMap) {
          material.roughness = Math.max(0.28, Math.min(0.76, material.roughness * 0.78));
        } else {
          material.roughness = Math.max(0.32, Math.min(0.66, material.roughness * 0.85));
        }
      }
      if (material instanceof THREE.MeshStandardMaterial) {
        for (const map of [material.map, material.emissiveMap]) {
          if (map) map.colorSpace = THREE.SRGBColorSpace;
        }
      }
      materials.set(source, material);
    }
    object.material = material;
    // 合并静态网格要求所有几何的属性集合一致：统一成 position/normal/uv（且都是 Float32）。
    const geometry = object.geometry as THREE.BufferGeometry;
    for (const name of Object.keys(geometry.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'uv') geometry.deleteAttribute(name);
    }
    for (const name of ['position', 'normal', 'uv']) {
      const attribute = geometry.getAttribute(name);
      if (!attribute) continue;
      if (!(attribute.array instanceof Float32Array) || (attribute as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) {
        geometry.setAttribute(name, floatify(attribute as THREE.BufferAttribute));
      }
    }
    if (!geometry.getAttribute('uv')) {
      geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(geometry.getAttribute('position').count * 2), 2));
    }
  });
  root.position.set(-center.x, -host.min.y, -center.z);
  const wrapper = new THREE.Group();
  wrapper.add(root);
  return { group: wrapper, size };
}

/** 把顶点属性统一成 Float32 非交错数组。
 * meshopt 压缩的 GLB 里 UV 常是 Uint16 归一化、位置也可能是量化整数；`StaticBatches` 按
 * position/normal/uv 合并几何时要求各实例的属性数组类型一致，否则 mergeGeometries 直接失败
 * （worker / cargo_ship 就是这样，合批退化成逐网格绘制）。 */
function floatify(attribute: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): THREE.BufferAttribute {
  const itemSize = attribute.itemSize;
  const array = new Float32Array(attribute.count * itemSize);
  for (let i = 0; i < attribute.count; i++) {
    for (let k = 0; k < itemSize; k++) array[i * itemSize + k] = attribute.getComponent(i, k);
  }
  // `normalized` 也必须一致：否则 mergeGeometries 仍会拒绝（worker 的 uv 是归一化 Uint16）。
  return new THREE.BufferAttribute(array, itemSize, false);
}

function prepare(scene: THREE.Object3D, tint: readonly [number, number, number], _raiseDark: boolean): Prepared {
  const root = scene.clone(true);
  // 先量主体：附挂件不参与归一化，否则一把枪会把整个人缩小。
  const host = new THREE.Box3().setFromObject(root);
  const size = host.getSize(new THREE.Vector3());
  const center = host.getCenter(new THREE.Vector3());
  const materials = new Map<THREE.Material, THREE.Material>();
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    object.castShadow = true;
    object.receiveShadow = true;
    const source = object.material as THREE.Material;
    let material = materials.get(source);
    if (!material) {
      if (source instanceof THREE.MeshBasicMaterial) {
        material = new THREE.MeshStandardMaterial({ color: source.color.clone(), map: source.map, side: source.side, roughness: 0.42, metalness: 0.34 });
      } else {
        material = source.clone();
        if (material instanceof THREE.MeshStandardMaterial) {
          // 解锁工业涂装与金属件的粗糙/金属对比，去掉旧版全机自发光 OWN_LIFT（恢复真实阴影与 AO 层次）。
          material.roughness = Math.max(0.32, Math.min(material.roughness * 0.62, 0.58));
          material.metalness = Math.max(0.18, Math.min(material.metalness + 0.16, 0.58));
        }
      }
      if (material instanceof THREE.MeshStandardMaterial) {
        material.color.multiply(new THREE.Color(...tint));
        material.emissive.setRGB(0, 0, 0);
        material.emissiveIntensity = 0;
      }
      materials.set(source, material);
    }
    object.material = material;
    // 合并静态网格要求所有几何的属性集合一致：统一成 position/normal/uv（且都是 Float32）。
    const geometry = object.geometry as THREE.BufferGeometry;
    for (const name of Object.keys(geometry.attributes)) {
      if (name !== 'position' && name !== 'normal' && name !== 'uv') geometry.deleteAttribute(name);
    }
    for (const name of ['position', 'normal', 'uv']) {
      const attribute = geometry.getAttribute(name);
      if (!attribute) continue;
      if (!(attribute.array instanceof Float32Array) || (attribute as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute) {
        geometry.setAttribute(name, floatify(attribute as THREE.BufferAttribute));
      }
    }
    if (!geometry.getAttribute('uv')) {
      geometry.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(geometry.getAttribute('position').count * 2), 2));
    }
  });
  root.position.set(-center.x, -host.min.y, -center.z);
  const wrapper = new THREE.Group();
  wrapper.add(root);
  return { group: wrapper, size };
}

/** 模板键：主体文件 + 附挂件 + 发光色覆盖（同主体不同附挂件/发光色要分开缓存，
 * 否则士兵会拿到工兵的模板、sr_plasma 会拿到 plasma 的发光色）。 */
export function templateKey(spec: GltfModelSpec) {
  return [spec.file, spec.attach, spec.glow].filter(Boolean).join('+');
}

/** 同一文件只加载一次：`plasma_turret` / `sr_plasma_turret` 共用 GLB，但模板键不同（发光色不同），
 * 文件级缓存让两者共享同一份 `loadAsync` 结果（解析后的场景仍按阵营各克隆一次）。 */
const loadedScenes = new Map<string, Promise<THREE.Object3D>>();

async function prepareSpec(spec: GltfModelSpec, building: boolean) {
  const key = templateKey(spec);
  if (templates.has(key)) return;
  let pending = loadedScenes.get(spec.file);
  if (!pending) {
    pending = loader.loadAsync(ROOT + spec.file).then((gltf) => gltf.scene);
    loadedScenes.set(spec.file, pending);
  }
  const scene = await pending;
  const variants = new Map<TintKey, Prepared>();
  for (const faction of FACTION_KEYS) {
    // Sketchfab 素材：贴图已预处理，直接按调色板乘阵营主色。
    if (spec.tinted === 'palette') { variants.set(faction, preparePalette(scene, faction, spec)); continue; }
    // 只有己方**建筑**提亮暗部（屋顶在俯视时是主视觉面）；敌方/黑雾与单位保持原本的明暗对比。
    variants.set(faction, prepare(scene, TINT[faction].body, building && faction === 'own'));
  }
  templates.set(key, variants);
}

/** 加载建筑/单位用到的全部 GLB；重复调用返回同一个 promise。
 *
 * `?procedural-models` 跳过加载，用来做「程序化模型 / 现成模型」同机位对照
 * （固定机位脚本 `scripts/playtest-shots/models.mjs` 靠它拍修前图，不用切分支）。 */
export function preloadIndustrialGltf(): Promise<void> {
  if (!loading && new URLSearchParams(window.location.search).has('procedural-models')) loading = Promise.resolve();
  if (!loading) {
    const specs = new Map<string, { spec: GltfModelSpec; building: boolean }>();
    for (const spec of Object.values(BUILDING_GLTF)) specs.set(templateKey(spec), { spec, building: true });
    for (const spec of Object.values(UNIT_GLTF)) specs.set(templateKey(spec), { spec, building: false });
    // `allSettled`：单个 GLB 失败只影响它自己的类型（`templates` 里没有该键 → 实例化返回 null →
    // 回退程序化模型），其余模型照常加载。29 个文件 21 MB，单文件失败的概率比 Kenney 高。
    loading = Promise.allSettled([...specs.values()].map(({ spec, building }) => prepareSpec(spec, building)))
      .then((results) => {
        const failed = results.filter((result) => result.status === 'rejected');
        if (failed.length) console.warn(`[industrial-gltf] ${failed.length} 个模型加载失败，相关类型回退程序化`, failed.map((result) => (result as PromiseRejectedResult).reason));
      });
  }
  return loading;
}

/** 模型是否已就绪（同步查询，供调用方决定要不要重建模板）。 */
export function gltfReady(): boolean {
  return templates.size > 0;
}

function fit(prepared: Prepared, spec: GltfModelSpec, width: number, depth: number): THREE.Group {
  const group = prepared.group.clone(true);
  const scale = Math.min(width / Math.max(prepared.size.x, 1e-4), depth / Math.max(prepared.size.z, 1e-4)) * (spec.scale ?? 1);
  group.scale.setScalar(scale);
  if (spec.yaw) group.rotateY(spec.yaw);
  return group;
}

/** 单位缩放系数：把模型包围盒高度缩到 `UNIT_HEIGHT[type]`（再乘 `spec.scale` 微调）。
 * 与建筑不同，单位**不按水平边**归一：扁平载具/飞行器按水平边会矮到读不出轮廓，
 * 而按高度归一时同类的俯视轮廓仍由模型自身的宽深比决定。 */
export function unitScale(sizeY: number, type: string, spec?: GltfModelSpec): number {
  const height = UNIT_HEIGHT[type] ?? 0.5;
  return height / Math.max(sizeY, 1e-4) * (spec?.scale ?? 1);
}

/** 单位实例：按渲染高度归一（见 `UNIT_HEIGHT`），再按 `spec.yaw` 对齐正面。 */
function fitUnit(prepared: Prepared, spec: GltfModelSpec, type: string): THREE.Group {
  const group = prepared.group.clone(true);
  group.scale.setScalar(unitScale(prepared.size.y, type, spec));
  if (spec.yaw) group.rotateY(spec.yaw);
  return group;
}

/**
 * 同步实例化建筑模型：没加载完或该类型没有现成模型时返回 null（调用方回退程序化模型）。
 *
 * `width/depth` 是局部单位下的占地（`footprint * .86`）：模型按包围盒等比缩进占地内，
 * 高度不额外拉伸，所以 5×5 的基站不会被放大成 25 格。
 */
export function instantiateBuilding(type: string, width: number, depth: number, own: boolean): THREE.Group | null {
  const spec = BUILDING_GLTF[type];
  const prepared = spec && templates.get(templateKey(spec))?.get(own ? 'own' : 'enemy');
  if (!spec || !prepared) return null;
  const wrapper = new THREE.Group();
  wrapper.name = `gltf-${type}`;
  const model = fit(prepared, spec, width * 0.88, depth * 0.88);
  const padHeight = Math.min(0.08, Math.max(0.045, Math.min(width, depth) * 0.045));
  model.position.y = padHeight * 0.85;
  wrapper.add(model);

  // 接地底座裙边（倒角石墨基座 + 拉丝合金台面 + 四角锚固压块 + 嵌入式阵营发光饰条），
  // 向下探入地表 -0.04 格以吃掉球面弧度，杜绝建筑悬空感；全部使用共享几何/材质，StaticBatches 自动合批。
  const { skirt, deck } = padMaterials();
  const padW = width * 0.94;
  const padD = depth * 0.94;
  const skirtMesh = new THREE.Mesh(padBevelGeometry, skirt);
  skirtMesh.scale.set(padW, padHeight + 0.04, padD);
  skirtMesh.position.set(0, (padHeight - 0.04) * 0.5, 0);
  skirtMesh.castShadow = true;
  skirtMesh.receiveShadow = true;
  wrapper.add(skirtMesh);

  const deckMesh = new THREE.Mesh(padBevelGeometry, deck);
  deckMesh.scale.set(padW * 0.91, padHeight * 0.36, padD * 0.91);
  deckMesh.position.set(0, padHeight * 0.88, 0);
  deckMesh.castShadow = false;
  deckMesh.receiveShadow = true;
  wrapper.add(deckMesh);

  const anchorW = Math.min(0.14, padW * 0.14);
  const anchorD = Math.min(0.14, padD * 0.14);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const anchor = new THREE.Mesh(padBevelGeometry, skirt);
    anchor.scale.set(anchorW, padHeight * 1.25, anchorD);
    anchor.position.set(sx * (padW * 0.44), padHeight * 0.62, sz * (padD * 0.44));
    anchor.castShadow = true;
    anchor.receiveShadow = true;
    wrapper.add(anchor);
  }

  const trimMat = accentMaterial(TINT[own ? 'own-building' : 'enemy-building'].accent);
  for (const sz of [-1, 1]) {
    const trim = new THREE.Mesh(accentGeometry, trimMat);
    trim.scale.set(padW * 0.34, padHeight * 0.24, Math.min(0.032, padD * 0.03));
    trim.position.set(0, padHeight * 0.72, sz * (padD * 0.485));
    trim.castShadow = false;
    trim.receiveShadow = false;
    wrapper.add(trim);
  }
  return wrapper;
}

/** 同步实例化单位模型：涂装按阵营取材质变体，同样不写共享材质。 */
/** 飞行器/舰船尾部推进器发光核（与阵营色同步，提供航行辨识与 HDR 辉光）。 */
function thrusterMesh(size: THREE.Vector3, faction: UnitFaction): THREE.Mesh {
  const mesh = new THREE.Mesh(accentGeometry, accentMaterial(TINT[faction].accent));
  mesh.scale.set(size.x * 0.24, size.y * 0.18, size.z * 0.10);
  mesh.position.set(0, size.y * 0.48, -size.z * 0.50);
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  return mesh;
}

export function instantiateUnit(type: string, faction: UnitFaction): THREE.Group | null {
  const spec = UNIT_GLTF[type];
  const prepared = spec && templates.get(templateKey(spec))?.get(faction);
  if (!spec || !prepared) return null;
  const group = fitUnit(prepared, spec, type);
  group.name = `gltf-unit-${type}`;
  if (spec.attach === 'rifle') group.add(rifleMesh(prepared.size));
  if (spec.attach === 'hardhat') group.add(hardHatMesh(prepared.size));
  if (type === 'ship' || type === 'cargo_ship' || type === 'attack_drone') {
    group.add(thrusterMesh(prepared.size, faction));
  }
  return group;
}

import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { IndustrialSurfaces } from './industrial-surfaces';
import { preloadIndustrialMaterials } from './industrial-materials';
import { ensureIndustrialGltf, hasGltfSpec, instantiateBuilding, instantiateUnit, preloadIndustrialGltf, scheduleIdleIndustrialGltf, type IdleGltfPreloadOptions } from './industrial-gltf';
import type { UnitFaction } from '../rts-commands';
import type { SurfaceKey } from './industrial-surfaces';
import { EMISSIVE_TIERS } from './palette';

type Finish =
  | 'ceramic' | 'alloy' | 'graphite' | 'plate' | 'plastic' | 'rubber'
  | 'titanium' | 'armorDark' | 'steel' | 'panelLight' | 'enemyArmor'
  | 'amberTrim' | 'cobaltTrim' | 'goldTrim' | 'solarCell'
  | 'copper' | 'copperDark' | 'glass'
  | 'blue' | 'orange' | 'quantumGlow' | 'chemGlow' | 'starCore' | 'beaconRed'
  | 'hostile' | 'fog' | 'fogGlow' | 'fogHostile' | 'fogHostileGlow' | 'warning' | 'hazard';

/** 材质池键：程序化模型用到的 finish 名映射到 `industrial-surfaces.ts` 的表面族。 */
const SURFACE_KEY: Record<Finish, SurfaceKey> = {
  ceramic: 'ceramic', alloy: 'alloy', graphite: 'graphite', plate: 'plate', plastic: 'plastic',
  titanium: 'titanium', armorDark: 'armorDark', steel: 'steel', panelLight: 'panelLight', enemyArmor: 'enemyArmor',
  amberTrim: 'amberTrim', cobaltTrim: 'cobaltTrim', goldTrim: 'goldTrim', solarCell: 'solarCell',
  copper: 'copper', copperDark: 'copperDark', blue: 'blue', orange: 'orange',
  quantumGlow: 'quantumGlow', chemGlow: 'chemGlow', starCore: 'starCore', beaconRed: 'beaconRed',
  glass: 'glass', rubber: 'rubber', hostile: 'enemyCeramic', fog: 'fogCeramic', fogGlow: 'fogGlow',
  fogHostile: 'fogCeramic', fogHostileGlow: 'fogHostileGlow', warning: 'warning', hazard: 'hazard',
};

/** 单位涂装：己方亮白蓝、敌方玩家橙、黑雾中立暗紫灰、黑雾敌对暗红。 */
const UNIT_FINISH: Record<UnitFaction, { armor: Finish; light: Finish; plate: string }> = {
  own: { armor: 'ceramic', light: 'blue', plate: '#39b9e0' },
  enemy: { armor: 'hostile', light: 'orange', plate: '#d96f28' },
  fog_neutral: { armor: 'fog', light: 'fogGlow', plate: '#a04d80' },
  fog_hostile: { armor: 'fogHostile', light: 'fogHostileGlow', plate: '#c03b3b' },
};

/** 实例化机械动画描述（挂在 `object.userData.industrialRotation` 供 StaticBatches/DynamicBatches 识别）。 */
export type IndustrialMotionSpec =
  | { kind?: 'spin'; axis: 'x' | 'y' | 'z'; speed: number }
  | { kind: 'reciprocate'; axis: 'x' | 'y' | 'z'; amplitude: number; frequency: number; phase?: number }
  | { kind: 'nod'; axis: 'x' | 'y' | 'z'; amplitude: number; frequency: number; phase?: number };

interface MotionEntry {
  object: THREE.Object3D;
  spec: IndustrialMotionSpec;
  elapsed: number;
  basePos: number;
  baseRot: number;
}

/** 建筑关键锚点（归一化局部坐标，+Y 为高度，+Z 为正面；乘以占地缩放即格空间偏移）。 */
export interface BuildingAnchorSpec {
  /** 模型主体顶高（归一化局部 Y）。 */
  topY: number;
  /** 悬链线电网挂载点（电塔冠顶 / 建筑高压接入柱）。 */
  powerCrown?: [number, number, number];
  /** 工业特效发射口（烟囱口 / 钻头扬尘 / 焊花工位 / 全息冠顶）。 */
  vfxAnchor?: [number, number, number];
  /** 物流站起降甲板中心。 */
  landingDeck?: [number, number, number];
}

/** `IndustrialModels.building()` 使用的竖向缩放系数（输入为 `footprint * 0.86` 后的局部宽高）。 */
export function buildingVerticalScale(width: number, depth: number): number {
  return Math.max(0.8, Math.min(width, depth) * 0.72);
}

/** 建筑归一化锚点表（供 `vfx-camera-v2` 对齐悬链线电网、无人机起降甲板与排烟口，以及 `status-lights.ts` 对齐状态灯）。 */
export const BUILDING_ANCHORS: Record<string, BuildingAnchorSpec> = {
  // 矿机与萃取
  mining_machine: { topY: 0.96, vfxAnchor: [0, 0.28, 0.22], powerCrown: [0, 0.92, -0.14] },
  advanced_mining_machine: { topY: 1.06, vfxAnchor: [0, 0.34, 0.0], powerCrown: [0, 1.04, 0] },
  oil_extractor: { topY: 1.18, vfxAnchor: [0.24, 1.06, -0.22], powerCrown: [-0.24, 0.88, -0.22] },
  water_pump: { topY: 0.92, vfxAnchor: [0, 0.78, 0], powerCrown: [0, 0.88, -0.2] },
  // 熔炉家族
  arc_smelter: { topY: 1.24, vfxAnchor: [-0.24, 1.24, -0.20], powerCrown: [0.24, 1.06, -0.20] },
  plane_smelter: { topY: 1.30, vfxAnchor: [0, 1.24, 0], powerCrown: [0, 1.18, -0.22] },
  negentropy_smelter: { topY: 1.44, vfxAnchor: [0, 1.38, 0], powerCrown: [0, 1.38, 0] },
  // 制造台家族（Mk.I → Mk.II → Mk.III → 重组）
  assembling_machine_mk1: { topY: 0.96, vfxAnchor: [0, 0.62, 0.06], powerCrown: [0.30, 0.92, -0.26] },
  assembling_machine_mk2: { topY: 1.08, vfxAnchor: [0, 0.68, 0.04], powerCrown: [0.30, 1.02, -0.26] },
  assembling_machine_mk3: { topY: 1.20, vfxAnchor: [0, 0.78, 0], powerCrown: [0, 1.16, -0.24] },
  recomposing_assembler: { topY: 1.38, vfxAnchor: [0, 1.02, 0], powerCrown: [0, 1.32, 0] },
  // 矩阵研究站家族
  matrix_lab: { topY: 1.66, vfxAnchor: [0, 1.62, 0], powerCrown: [0, 1.56, 0] },
  self_evolution_lab: { topY: 1.94, vfxAnchor: [0, 1.90, 0], powerCrown: [0, 1.86, 0] },
  research_station: { topY: 1.66, vfxAnchor: [0, 1.62, 0], powerCrown: [0, 1.56, 0] },
  // 发电家族
  wind_turbine: { topY: 1.64, powerCrown: [0, 1.44, -0.06] },
  thermal_power_plant: { topY: 1.48, vfxAnchor: [-0.20, 1.48, -0.18], powerCrown: [0.26, 0.96, -0.22] },
  solar_panel: { topY: 0.66, powerCrown: [0, 0.50, -0.14] },
  mini_fusion_power_plant: { topY: 1.18, vfxAnchor: [0, 1.12, 0], powerCrown: [0, 1.14, 0] },
  artificial_star: { topY: 1.68, vfxAnchor: [0, 1.10, 0], powerCrown: [0, 1.64, 0] },
  geothermal_power_station: { topY: 1.12, vfxAnchor: [0, 1.08, 0], powerCrown: [0, 1.02, -0.22] },
  // 电网与储能
  tesla_tower: { topY: 1.32, powerCrown: [0, 1.26, 0] },
  wireless_power_tower: { topY: 1.68, powerCrown: [0, 1.62, 0] },
  satellite_substation: { topY: 1.78, powerCrown: [0, 1.70, 0] },
  accumulator: { topY: 0.96, powerCrown: [0, 0.92, 0] },
  accumulator_full: { topY: 0.98, powerCrown: [0, 0.94, 0] },
  energy_exchanger: { topY: 1.10, powerCrown: [0, 1.06, 0] },
  // 物流站与仓储
  planetary_logistics_station: { topY: 1.64, landingDeck: [0, 1.38, 0], powerCrown: [0.24, 1.56, -0.16] },
  interstellar_logistics_station: { topY: 2.42, landingDeck: [0, 1.98, 0], powerCrown: [0, 2.38, 0] },
  logistics_station: { topY: 1.64, landingDeck: [0, 1.38, 0], powerCrown: [0.24, 1.56, -0.16] },
  depot_mk1: { topY: 0.58, powerCrown: [0, 0.58, 0] },
  depot_mk2: { topY: 0.78, landingDeck: [0, 0.60, 0], powerCrown: [0.30, 0.78, -0.28] },
  logistics_distributor: { topY: 0.44, landingDeck: [0, 0.16, 0] },
  supply_station: { topY: 0.96, landingDeck: [0, 0.46, 0.14], powerCrown: [0.24, 0.92, -0.24] },
  // 石化、化工与对撞机
  oil_refinery: { topY: 1.54, vfxAnchor: [-0.20, 1.54, -0.08], powerCrown: [0.20, 1.22, -0.08] },
  chemical_plant: { topY: 1.14, vfxAnchor: [0, 1.10, -0.06], powerCrown: [0.28, 1.04, -0.24] },
  quantum_chemical_plant: { topY: 1.34, vfxAnchor: [0, 1.30, 0], powerCrown: [0, 1.28, 0] },
  storage_tank: { topY: 1.20, powerCrown: [0, 1.16, 0] },
  fractionator: { topY: 1.12, vfxAnchor: [0, 1.04, 0], powerCrown: [0.24, 0.96, -0.16] },
  miniature_particle_collider: { topY: 1.04, vfxAnchor: [0, 0.78, 0], powerCrown: [0, 0.98, 0] },
  // 基地、兵营与带面附件
  battlefield_analysis_base: { topY: 1.32, powerCrown: [0.22, 1.28, -0.24] },
  headquarters: { topY: 1.32, powerCrown: [0.22, 1.28, -0.24] },
  barracks: { topY: 0.96, powerCrown: [0.26, 0.94, -0.22] },
  spray_coater: { topY: 0.78, powerCrown: [0, 0.76, 0] },
  automatic_piler: { topY: 0.86, powerCrown: [0, 0.84, 0] },
  traffic_monitor: { topY: 1.14, powerCrown: [0.22, 1.12, 0] },
  splitter: { topY: 0.56, powerCrown: [0, 0.54, 0] },
  // 防卫炮塔家族（7 型均含同轴 `turret-barrel` 转向节点）
  gauss_turret: { topY: 0.92, powerCrown: [0, 0.40, -0.26] },
  laser_turret: { topY: 0.98, powerCrown: [0, 0.44, -0.24] },
  missile_turret: { topY: 1.04, powerCrown: [0, 0.42, -0.28] },
  plasma_turret: { topY: 1.06, powerCrown: [0, 0.44, -0.26] },
  sr_plasma_turret: { topY: 1.26, powerCrown: [0, 0.52, -0.30] },
  anti_air_turret: { topY: 1.14, powerCrown: [0, 0.46, -0.24] },
  implosion_cannon: { topY: 1.12, powerCrown: [0, 0.46, -0.28] },
  // 巨构地标与空间设施（Phase 3.5 从 20k 面 GLB / Kenney Space 毕业）
  ray_receiver: { topY: 1.56, vfxAnchor: [0, 1.36, 0], powerCrown: [0, 1.48, 0] },
  airfield: { topY: 1.16, landingDeck: [0.10, 0.16, 0], powerCrown: [0.28, 1.12, -0.26] },
  vehicle_factory: { topY: 1.08, vfxAnchor: [-0.22, 1.04, -0.18], powerCrown: [0.26, 0.96, -0.22] },
  vertical_launching_silo: { topY: 1.54, vfxAnchor: [0, 0.52, 0], powerCrown: [0.30, 1.48, -0.24] },
  em_rail_ejector: { topY: 1.44, vfxAnchor: [0, 1.24, 0.24], powerCrown: [-0.28, 0.88, -0.24] },
  planetary_shield_generator: { topY: 1.52, vfxAnchor: [0, 1.16, 0], powerCrown: [0, 1.46, 0] },
  signal_tower: { topY: 1.62, powerCrown: [0, 1.58, 0] },
  jammer_tower: { topY: 1.46, powerCrown: [0, 1.42, 0] },
  orbital_collector: { topY: 1.24, powerCrown: [0, 1.20, 0] },
};

const DEFAULT_ANCHOR: BuildingAnchorSpec = { topY: 0.96, powerCrown: [0, 0.92, 0], vfxAnchor: [0, 0.90, 0] };

/** 查询某类建筑的归一化局部锚点；未单独登记的类型按合理默认值返回。 */
export function getBuildingAnchors(type: string): BuildingAnchorSpec {
  return BUILDING_ANCHORS[type] ?? DEFAULT_ANCHOR;
}

const UP = new THREE.Vector3(0, 1, 0);
/** 停机建筑的发光件亮度系数（M5：停机降到 30%）。 */
export const STOPPED_GLOW = 0.3;

/** 无需投射阴影的表面族（发光件/玻璃/警示）：按材质统一关 `castShadow`，省去整批阴影趟绘制与三角面且不拆批。 */
const NON_SHADOW_FINISHES = new Set<Finish>([
  'glass', 'blue', 'orange', 'quantumGlow', 'chemGlow', 'starCore',
  'beaconRed', 'warning', 'fogGlow', 'fogHostileGlow', 'hazard',
]);

/** Original, shared industrial assets. Coordinates: +Y up, X/Z footprint, ground at Y=0.
 * All motion is cosmetic; no resource production or unit simulation happens here.
 */
export class IndustrialModels {
  private readonly geometry = new Map<string, THREE.BufferGeometry>();
  private readonly material = new Map<string, THREE.MeshStandardMaterial>();
  private readonly motions: MotionEntry[] = [];
  private readonly merged = new Set<THREE.BufferGeometry>();
  private disposed = false;
  private readonly templates = new Map<string, THREE.Group>();
  /** 单兵底座的哑光阵营材质（按色缓存；与发光件无关，不随呼吸脉动）。 */
  private readonly plateMaterials = new Map<string, THREE.MeshStandardMaterial>();
  /** 表面材质池（PBR 贴图就绪前用程序纹理，就绪后 `upgradeSurfaces()` 换掉并重建模板）。 */
  private readonly surfaces = new IndustrialSurfaces();
  /** 运行发光件——构造时登记，`pulseGlow()` 逐帧呼吸，停机时由 StaticBatches 逐栋压暗至 30%。 */
  private readonly glowing: Finish[] = ['blue', 'orange', 'quantumGlow', 'chemGlow', 'starCore', 'beaconRed'];
  private pulseMaterials = new Set<THREE.MeshStandardMaterial>();

  constructor() {
    this.bindSurfaces();
    // 共享低面高精度硬科幻基础几何池：所有建筑部件复用此池，严格控制每栋三角面在 400–1500 面区间。
    // 管件用开口柱体省去埋在节点内的端盖面，圆环/穹顶/风叶采用视觉无损精简段数，363 栋巨厂单趟再省 ~120k 面。
    this.geometry.set('box', new RoundedBoxGeometry(1, 1, 1, 1, 0.06));
    this.geometry.set('slab', new THREE.BoxGeometry(1, 1, 1));
    this.geometry.set('cylinder', new THREE.CylinderGeometry(0.5, 0.5, 1, 10));
    this.geometry.set('tube', new THREE.CylinderGeometry(0.5, 0.5, 1, 6, 1, true));
    this.geometry.set('panel', new THREE.PlaneGeometry(1, 1));
    this.geometry.set('cone', new THREE.CylinderGeometry(0.08, 0.5, 1, 10));
    this.geometry.set('hex', new THREE.CylinderGeometry(0.5, 0.5, 1, 6));
    this.geometry.set('oct', new THREE.CylinderGeometry(0.5, 0.5, 1, 8));
    this.geometry.set('dome', new THREE.SphereGeometry(0.5, 10, 5, 0, Math.PI * 2, 0, Math.PI / 2));
    this.geometry.set('ring', new THREE.TorusGeometry(0.5, 0.032, 4, 14));
    this.geometry.set('unitRing', new THREE.TorusGeometry(0.5, 0.042, 4, 14));
    this.geometry.set('octa', new THREE.OctahedronGeometry(0.5, 0));
    this.geometry.set('rock', new THREE.IcosahedronGeometry(0.5, 0));
    this.geometry.set('crystal', new THREE.CylinderGeometry(0, 0.5, 1, 5));
    const blade = new THREE.Shape();
    blade.moveTo(-0.024, 0); blade.lineTo(-0.056, 0.26); blade.lineTo(-0.032, 0.50);
    blade.lineTo(0.008, 0.58); blade.lineTo(0.025, 0.22); blade.lineTo(0.025, 0); blade.closePath();
    const bladeGeometry = new THREE.ExtrudeGeometry(blade, { depth: 0.018, bevelEnabled: false, steps: 1 });
    this.geometry.set('blade', bladeGeometry);
  }

  /** 材质池键 → 共享材质。所有 finish 都从 `IndustrialSurfaces` 取，不在模型里写死色值。 */
  private bindSurfaces() {
    for (const finish of Object.keys(SURFACE_KEY) as Finish[]) {
      if (this.glowing.includes(finish)) continue;
      this.material.set(finish, this.surfaces.get(SURFACE_KEY[finish]));
    }
    for (const finish of this.glowing) {
      const material = this.surfaces.get(SURFACE_KEY[finish]);
      material.userData.glowFinish = finish;
      this.material.set(finish, material);
      this.pulseMaterials.add(material);
    }
  }

  private registerMotion(object: THREE.Object3D, spec: IndustrialMotionSpec) {
    object.userData.industrialRotation = spec;
    this.motions.push({
      object,
      spec,
      elapsed: 0,
      basePos: object.position[spec.axis],
      baseRot: object.rotation[spec.axis],
    });
  }

  private registerRotation(object: THREE.Object3D, axis: 'x' | 'y' | 'z', speed: number) {
    this.registerMotion(object, { kind: 'spin', axis, speed });
  }

  private registerReciprocate(object: THREE.Object3D, axis: 'x' | 'y' | 'z', amplitude: number, frequency: number, phase = 0) {
    this.registerMotion(object, { kind: 'reciprocate', axis, amplitude, frequency, phase });
  }

  private registerNod(object: THREE.Object3D, axis: 'x' | 'y' | 'z', amplitude: number, frequency: number, phase = 0) {
    this.registerMotion(object, { kind: 'nod', axis, amplitude, frequency, phase });
  }

  private cached(key: string): THREE.Group | undefined {
    const template = this.templates.get(key);
    if (!template) return;
    const group = template.clone(true);
    group.traverse((object) => {
      const spec = object.userData.industrialRotation as IndustrialMotionSpec | undefined;
      if (spec) {
        this.motions.push({
          object,
          spec,
          elapsed: 0,
          basePos: object.position[spec.axis],
          baseRot: object.rotation[spec.axis],
        });
      }
    });
    this.detachIndependentMaterials(group);
    return group;
  }

  private detachIndependentMaterials(group: THREE.Group) {
    group.traverse((object) => {
      if (object.userData.independentMaterial && object instanceof THREE.Mesh) {
        object.material = (object.material as THREE.Material).clone();
      }
    });
  }

  private remember(key: string, group: THREE.Group): THREE.Group {
    const template = group.clone(true);
    this.detachIndependentMaterials(template);
    this.templates.set(key, template);
    this.detachIndependentMaterials(group);
    return group;
  }

  private part(parent: THREE.Object3D, shape: string, finish: Finish, size: [number, number, number], position: [number, number, number], rotation?: [number, number, number]) {
    const mesh = new THREE.Mesh(this.geometry.get(shape)!, this.material.get(finish)!);
    mesh.scale.set(...size); mesh.position.set(...position);
    if (rotation) mesh.rotation.set(...rotation);
    mesh.castShadow = !NON_SHADOW_FINISHES.has(finish);
    mesh.receiveShadow = true; parent.add(mesh);
    return mesh;
  }

  /** 主体倒角盒（薄件自动降级 12 面 `slab` 保持超低三角面预算）。 */
  private box(parent: THREE.Object3D, finish: Finish, size: [number, number, number], position: [number, number, number], rotation?: [number, number, number]) {
    const thin = Math.min(...size) <= Math.max(...size) * 0.34;
    return this.part(parent, thin ? 'slab' : 'box', finish, size, position, rotation);
  }

  /** 12 面方角结构件：肋板、支架、护板、框架、散热片，视觉锐利且极度省面。 */
  private slab(parent: THREE.Object3D, finish: Finish, size: [number, number, number], position: [number, number, number], rotation?: [number, number, number]) {
    return this.part(parent, 'slab', finish, size, position, rotation);
  }

  private pipe(parent: THREE.Object3D, finish: Finish, a: [number, number, number], b: [number, number, number], radius = 0.018) {
    const from = new THREE.Vector3(...a), to = new THREE.Vector3(...b), d = to.clone().sub(from);
    const len = d.length();
    if (len < 1e-5) return this.slab(parent, finish, [radius * 2, radius * 2, radius * 2], a);
    const mesh = this.part(parent, 'tube', finish, [radius * 2, len, radius * 2], [0, 0, 0]);
    mesh.position.copy(from.add(to).multiplyScalar(0.5)); mesh.quaternion.setFromUnitVectors(UP, d.normalize());
    return mesh;
  }

  private decal(parent: THREE.Object3D, finish: Finish, size: [number, number], position: [number, number, number], rotation?: [number, number, number]) {
    const mesh = new THREE.Mesh(this.geometry.get('panel')!, this.material.get(finish)!);
    mesh.scale.set(size[0], size[1], 1); mesh.position.set(...position);
    if (rotation) mesh.rotation.set(...rotation);
    mesh.castShadow = false; mesh.receiveShadow = true;
    parent.add(mesh);
    return mesh;
  }

  private ring(parent: THREE.Object3D, finish: Finish, radius: number, y: number, x = 0, z = 0, rx = Math.PI / 2, rz = 0) {
    return this.part(parent, 'ring', finish, [radius * 2, radius * 2, radius * 2], [x, y, z], [rx, 0, rz]);
  }

  private bolts(parent: THREE.Object3D, radius: number, y: number, count = 6, finish: Finish = 'steel', scale = 0.018) {
    for (let i = 0; i < count; i++) {
      const a = i * Math.PI * 2 / count;
      this.part(parent, 'hex', finish, [scale, scale * 0.6, scale], [Math.cos(a) * radius, y, Math.sin(a) * radius]);
    }
  }

  /**
   * 接地重型工业混凝土/装甲底座：下探地表 -0.04 吃掉星球曲率（零悬空感），
   * 四角带倒角锚固压块与工业锁紧螺栓，边缘配细窄阵营微光与铜线槽。
   */
  private foundation(group: THREE.Group, light: Finish, accent: Finish = 'steel') {
    this.slab(group, 'armorDark', [0.92, 0.095, 0.90], [0, 0.008, 0]);
    this.slab(group, 'plate', [0.80, 0.036, 0.78], [0, 0.068, 0]);
    for (const x of [-0.40, 0.40]) for (const z of [-0.39, 0.39]) {
      this.slab(group, 'armorDark', [0.16, 0.115, 0.16], [x, 0.042, z]);
      this.slab(group, accent, [0.11, 0.022, 0.11], [x, 0.106, z]);
    }
    for (const z of [-0.448, 0.448]) {
      this.slab(group, light, [0.24, 0.014, 0.014], [0, 0.056, z]);
    }
    for (const x of [-0.445, 0.445]) {
      this.slab(group, 'copper', [0.016, 0.018, 0.44], [x, 0.066, 0]);
    }
  }

  private vents(group: THREE.Group, x: number, y: number, z: number, count = 5) {
    this.slab(group, 'armorDark', [0.20, 0.024, 0.28], [x, y, z]);
    for (let i = 0; i < count; i++) {
      this.slab(group, 'steel', [0.18, 0.028, 0.016], [x, y + 0.014, z - 0.11 + i * 0.22 / Math.max(1, count - 1)]);
    }
  }

  private tank(group: THREE.Group, x: number, z: number, y: number, height: number, radius: number, finish: Finish = 'titanium') {
    this.part(group, 'cylinder', finish, [radius * 2, height, radius * 2], [x, y + height / 2, z]);
    this.part(group, 'dome', finish, [radius * 2, radius * 1.05, radius * 2], [x, y + height, z]);
    this.ring(group, 'steel', radius * 1.04, y + 0.04, x, z);
    this.ring(group, 'copper', radius * 1.03, y + height * 0.72, x, z);
  }

  // =========================================================================
  // BAY 01: 矿机、大型采矿机、原油萃取站、抽水站
  // =========================================================================

  /** 采矿机：重型龙门双臂钻架 + 往复震动液压套 + 高速螺旋钻头 + 矿石料斗。 */
  private miner(group: THREE.Group, light: Finish, hull: Finish) {
    this.slab(group, 'armorDark', [0.64, 0.16, 0.62], [0, 0.16, -0.02]);
    this.slab(group, 'plate', [0.54, 0.022, 0.52], [0, 0.252, -0.02]);
    // 两侧重型斜撑龙门柱 + 琥珀涂装护板 + 液压油缸
    for (const x of [-0.30, 0.30]) {
      this.slab(group, hull, [0.14, 0.44, 0.44], [x, 0.36, -0.06]);
      this.slab(group, 'amberTrim', [0.155, 0.085, 0.30], [x, 0.46, -0.06]);
      this.pipe(group, 'steel', [x, 0.26, 0.14], [x, 0.80, -0.12], 0.026);
      this.pipe(group, 'copper', [x + Math.sign(x) * 0.075, 0.20, -0.14], [x + Math.sign(x) * 0.075, 0.58, -0.14], 0.011);
      this.slab(group, light, [0.022, 0.18, 0.024], [x + Math.sign(x) * 0.074, 0.38, 0.06]);
    }
    // 顶部龙门横梁 + 警示条 + 散热肋 + 铜驱动鼓
    this.box(group, hull, [0.74, 0.16, 0.26], [0, 0.82, -0.12]);
    this.decal(group, 'hazard', [0.54, 0.055], [0, 0.82, 0.013]);
    for (let i = 0; i < 4; i++) this.slab(group, 'steel', [0.52, 0.032, 0.018], [0, 0.915, -0.20 + i * 0.05]);
    this.part(group, 'cylinder', 'copper', [0.24, 0.18, 0.24], [0, 0.78, 0.08], [Math.PI / 2, 0, 0]);
    this.slab(group, 'warning', [0.05, 0.04, 0.05], [0.28, 0.94, -0.12]);

    // 往复下压液压滑块（reciprocate Y）+ 旋转螺旋钻头（spin Y）
    const collar = new THREE.Group(); collar.position.set(0, 0.62, 0.22); group.add(collar);
    this.part(collar, 'oct', 'armorDark', [0.22, 0.11, 0.22], [0, 0, 0]);
    this.ring(collar, 'amberTrim', 0.125, 0);
    this.registerReciprocate(collar, 'y', 0.028, 4.4);

    const drill = new THREE.Group(); drill.position.set(0, 0.34, 0.22); group.add(drill);
    this.part(drill, 'cone', 'steel', [0.24, 0.44, 0.24], [0, 0, 0], [Math.PI, 0, 0]);
    for (let i = 0; i < 5; i++) {
      const t = i / 4;
      this.part(drill, 'hex', i % 2 ? 'armorDark' : 'copper', [0.09 + t * 0.18, 0.04, 0.09 + t * 0.18], [0, -0.16 + t * 0.34, 0], [0, i * 0.65, 0]);
    }
    this.registerRotation(drill, 'y', 2.6);

    // 尾部装甲矿石料斗 + 输送滑槽
    this.slab(group, 'armorDark', [0.28, 0.22, 0.20], [0, 0.34, -0.30]);
    this.slab(group, 'steel', [0.30, 0.025, 0.22], [0, 0.46, -0.30]);
    this.slab(group, light, [0.14, 0.022, 0.016], [0, 0.32, -0.405]);
  }

  /** 大型采矿机（Advanced）：四向量子悬臂拱门 + 双层反转等离子激光采集环 + 中央晶束井。 */
  private advancedMiner(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.84, 0.12, 0.84], [0, 0.14, 0]);
    this.part(group, 'oct', 'plate', [0.58, 0.04, 0.58], [0, 0.21, 0]);
    this.ring(group, light, 0.24, 0.235);
    // 四向斜拱悬臂塔架（钴蓝 + 金色高阶涂装）
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, hull, [0.15, 0.48, 0.18], [ca * 0.34, 0.38, sa * 0.34], [0, -a, 0]);
      this.slab(group, 'cobaltTrim', [0.17, 0.14, 0.10], [ca * 0.36, 0.54, sa * 0.36], [0, -a, 0]);
      this.pipe(group, 'steel', [ca * 0.34, 0.58, sa * 0.34], [ca * 0.16, 0.94, sa * 0.16], 0.024);
      this.slab(group, 'goldTrim', [0.05, 0.20, 0.05], [ca * 0.28, 0.72, sa * 0.28], [0, -a, 0]);
    }
    // 顶部量子聚焦冠 + 两侧矿仓
    this.part(group, 'oct', hull, [0.40, 0.14, 0.40], [0, 0.96, 0]);
    this.part(group, 'oct', 'goldTrim', [0.26, 0.05, 0.26], [0, 1.045, 0]);
    this.part(group, 'cone', light, [0.12, 0.28, 0.12], [0, 0.72, 0], [Math.PI, 0, 0]);
    for (const x of [-0.36, 0.36]) {
      this.tank(group, x, -0.02, 0.18, 0.36, 0.085, 'armorDark');
    }
    // 双层反转量子采集环
    const outerRing = new THREE.Group(); outerRing.position.set(0, 0.46, 0); group.add(outerRing);
    this.ring(outerRing, light, 0.28, 0);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2;
      this.slab(outerRing, 'goldTrim', [0.04, 0.05, 0.09], [Math.cos(a) * 0.28, 0, Math.sin(a) * 0.28], [0, -a, 0]);
    }
    this.registerRotation(outerRing, 'y', 1.55);

    const innerRing = new THREE.Group(); innerRing.position.set(0, 0.62, 0); group.add(innerRing);
    this.ring(innerRing, 'cobaltTrim', 0.19, 0);
    this.part(innerRing, 'octa', light, [0.16, 0.20, 0.16], [0, -0.08, 0]);
    this.registerRotation(innerRing, 'y', -2.15);
  }

  /** 原油萃取站（从 20k 面 GLB 毕业）：硬科幻游梁抽油机（点头驴头摇臂）+ 旋转曲柄配重 + 油气分离罐 + 火炬栈。 */
  private oilExtractor(group: THREE.Group, light: Finish, hull: Finish) {
    // 井口承压底座与防喷器
    this.part(group, 'oct', 'armorDark', [0.36, 0.18, 0.36], [0, 0.18, 0.22]);
    this.ring(group, 'amberTrim', 0.19, 0.26, 0, 0.22);
    this.part(group, 'cylinder', 'copper', [0.12, 0.24, 0.12], [0, 0.34, 0.22]);

    // A 字型重型钢支架（Samson Post）
    for (const x of [-0.14, 0.14]) {
      this.pipe(group, 'steel', [x, 0.12, 0.06], [x * 0.55, 0.78, -0.02], 0.024);
      this.pipe(group, 'steel', [x, 0.12, -0.22], [x * 0.55, 0.78, -0.02], 0.024);
    }
    this.slab(group, hull, [0.24, 0.09, 0.14], [0, 0.78, -0.02]);

    // 游梁驴头摇臂（nod X 往复俯仰，直观读出抽油机运作！）
    const beam = new THREE.Group(); beam.position.set(0, 0.84, -0.02); group.add(beam);
    this.slab(beam, hull, [0.11, 0.09, 0.68], [0, 0, 0.02]);
    this.slab(beam, 'amberTrim', [0.13, 0.03, 0.56], [0, 0.055, 0.02]);
    // 前端弧形驴头
    this.box(beam, 'amberTrim', [0.14, 0.24, 0.15], [0, -0.04, 0.33]);
    this.pipe(beam, 'steel', [0, -0.14, 0.35], [0, -0.46, 0.35], 0.013);
    // 尾部连杆配重端
    this.slab(beam, 'armorDark', [0.16, 0.11, 0.12], [0, 0, -0.32]);
    this.registerNod(beam, 'x', 0.22, 2.0);

    // 后端旋转曲柄配重轮（spin X）
    const crank = new THREE.Group(); crank.position.set(0, 0.34, -0.28); group.add(crank);
    this.part(crank, 'cylinder', 'armorDark', [0.16, 0.26, 0.16], [0, 0, 0], [0, 0, Math.PI / 2]);
    for (const x of [-0.14, 0.14]) {
      this.slab(crank, 'amberTrim', [0.045, 0.30, 0.10], [x, 0.04, 0]);
      this.slab(crank, 'steel', [0.055, 0.12, 0.14], [x, -0.11, 0]);
    }
    this.registerRotation(crank, 'x', 2.0);

    // 侧挂卧式油气分离罐 + 警示条 + 火炬排气栈
    this.tank(group, -0.30, 0.02, 0.14, 0.44, 0.11, hull);
    this.pipe(group, 'copper', [-0.30, 0.32, 0.14], [0, 0.32, 0.22], 0.018);
    this.pipe(group, 'armorDark', [0.26, 0.14, -0.22], [0.26, 1.04, -0.22], 0.026);
    this.ring(group, 'copper', 0.036, 0.84, 0.26, -0.22);
    this.part(group, 'octa', 'orange', [0.075, 0.10, 0.075], [0.26, 1.11, -0.22]);
    this.decal(group, 'hazard', [0.28, 0.045], [0, 0.18, 0.41]);
    this.slab(group, light, [0.08, 0.03, 0.02], [-0.30, 0.40, 0.14]);
  }

  /** 抽水站（从 Kenney 水塔毕业）：重型进水涡轮泵站 + 透明稳压筒 + 旋转叶轮。 */
  private waterPump(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.74, 0.16, 0.74], [0, 0.16, 0]);
    this.part(group, 'cylinder', 'glass', [0.46, 0.42, 0.46], [0, 0.46, -0.04]);
    this.part(group, 'cylinder', light, [0.24, 0.34, 0.24], [0, 0.46, -0.04]);
    this.part(group, 'dome', hull, [0.50, 0.20, 0.50], [0, 0.68, -0.04]);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.pipe(group, 'steel', [Math.cos(a) * 0.28, 0.20, Math.sin(a) * 0.28 - 0.04], [Math.cos(a) * 0.25, 0.72, Math.sin(a) * 0.25 - 0.04], 0.022);
    }
    // 顶部旋转进水叶轮（spin Y）
    const impeller = new THREE.Group(); impeller.position.set(0, 0.80, -0.04); group.add(impeller);
    this.part(impeller, 'cylinder', 'steel', [0.12, 0.08, 0.12], [0, 0, 0]);
    this.slab(impeller, 'cobaltTrim', [0.36, 0.025, 0.055], [0, 0.02, 0]);
    this.slab(impeller, 'cobaltTrim', [0.055, 0.025, 0.36], [0, 0.02, 0]);
    this.registerRotation(impeller, 'y', 2.8);
    // 两侧高压输水铜管
    for (const x of [-0.28, 0.28]) {
      this.pipe(group, 'copper', [x, 0.24, -0.04], [x, 0.24, 0.36], 0.032);
      this.slab(group, hull, [0.14, 0.20, 0.16], [x, 0.24, 0.26]);
    }
    this.decal(group, 'hazard', [0.26, 0.04], [0, 0.20, 0.37]);
  }

  // =========================================================================
  // BAY 02: 电弧熔炉 / 位面熔炉 / 负熵熔炉（三档鲜明轮廓升级）
  // =========================================================================

  /** 电弧熔炉：重装甲八角高炉 + 炽热熔渣格栅窗 + 双工业排烟烟囱 + 旋转电磁感应冠。 */
  private arcSmelter(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.76, 0.44, 0.72], [0, 0.32, 0]);
    this.part(group, 'oct', 'steel', [0.78, 0.04, 0.74], [0, 0.16, 0]);
    this.part(group, 'cylinder', 'copper', [0.46, 0.56, 0.46], [0, 0.50, -0.02]);
    // 八面装甲护肋与熔融橘红观火窗
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4;
      this.slab(group, hull, [0.085, 0.42, 0.11], [Math.cos(a) * 0.29, 0.48, Math.sin(a) * 0.29 - 0.02], [0, -a, 0]);
      this.slab(group, 'orange', [0.032, 0.28, 0.04], [Math.cos(a) * 0.24, 0.49, Math.sin(a) * 0.24 - 0.02], [0, -a, 0]);
    }
    this.ring(group, 'steel', 0.27, 0.74, 0, -0.02);
    this.part(group, 'oct', 'armorDark', [0.38, 0.16, 0.38], [0, 0.82, -0.02]);
    this.part(group, 'cylinder', 'orange', [0.26, 0.07, 0.26], [0, 0.90, -0.02]);
    // 炉顶旋转电磁搅拌感应环
    const crown = new THREE.Group(); crown.position.set(0, 0.94, -0.02); group.add(crown);
    this.ring(crown, 'orange', 0.17, 0);
    this.slab(crown, 'steel', [0.30, 0.026, 0.045], [0, 0.01, 0]);
    this.slab(crown, 'steel', [0.045, 0.026, 0.30], [0, 0.01, 0]);
    this.registerRotation(crown, 'y', 1.5);
    // 正面出渣炉门 + 警示条
    this.slab(group, 'armorDark', [0.28, 0.22, 0.20], [0, 0.22, 0.32]);
    this.slab(group, 'orange', [0.18, 0.09, 0.022], [0, 0.25, 0.425]);
    for (const x of [-0.145, 0.145]) this.decal(group, 'hazard', [0.04, 0.16], [x, 0.22, 0.425]);
    this.slab(group, light, [0.10, 0.026, 0.024], [0, 0.35, 0.41]);
    // 双工业折流排烟烟囱（锚点 [-0.24, 1.24, -0.20]）
    for (const [sx, sh] of [[-0.24, 1.22], [0.24, 1.04]] as const) {
      this.pipe(group, 'armorDark', [sx, 0.26, -0.20], [sx, sh, -0.20], 0.044);
      this.ring(group, 'copper', 0.052, sh - 0.10, sx, -0.20);
      this.ring(group, 'steel', 0.054, sh - 0.24, sx, -0.20);
      this.part(group, 'cylinder', 'armorDark', [0.105, 0.05, 0.105], [sx, sh + 0.01, -0.20]);
    }
  }

  /** 位面熔炉（Plane Smelter）：流线型六角等离子炉体 + 双倾斜反转等离子约束光环 + 悬臂散热翅片。 */
  private planeSmelter(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'hex', 'armorDark', [0.76, 0.24, 0.76], [0, 0.22, 0]);
    this.part(group, 'hex', hull, [0.56, 0.34, 0.56], [0, 0.48, 0]);
    this.part(group, 'oct', 'cobaltTrim', [0.62, 0.07, 0.62], [0, 0.35, 0]);
    // 四向斜掠散热翅片塔肩
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, hull, [0.10, 0.54, 0.22], [ca * 0.33, 0.52, sa * 0.33], [0, -a, 0]);
      this.slab(group, 'steel', [0.12, 0.05, 0.24], [ca * 0.33, 0.80, sa * 0.33], [0, -a, 0]);
      this.slab(group, light, [0.025, 0.34, 0.04], [ca * 0.39, 0.54, sa * 0.39], [0, -a, 0]);
    }
    // 中央高温悬浮等离子熔核
    this.part(group, 'cylinder', 'orange', [0.22, 0.30, 0.22], [0, 0.84, 0]);
    this.part(group, 'octa', 'orange', [0.26, 0.30, 0.26], [0, 0.90, 0]);

    // 双倾斜反转等离子约束环（视觉辨识度极强！）
    const tiltA = new THREE.Group(); tiltA.position.set(0, 0.90, 0); tiltA.rotation.set(0.36, 0, 0.28); group.add(tiltA);
    const ringA = new THREE.Group(); tiltA.add(ringA);
    this.ring(ringA, light, 0.30, 0);
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      this.slab(ringA, 'steel', [0.05, 0.04, 0.08], [Math.cos(a) * 0.30, 0, Math.sin(a) * 0.30], [0, -a, 0]);
    }
    this.registerRotation(ringA, 'y', 1.8);

    const tiltB = new THREE.Group(); tiltB.position.set(0, 0.90, 0); tiltB.rotation.set(-0.36, 0, -0.28); group.add(tiltB);
    const ringB = new THREE.Group(); tiltB.add(ringB);
    this.ring(ringB, 'orange', 0.23, 0);
    this.registerRotation(ringB, 'y', -1.45);

    // 双斜掠侧排气口
    for (const x of [-0.24, 0.24]) {
      this.pipe(group, 'steel', [x, 0.36, -0.24], [x * 1.15, 1.18, -0.26], 0.032);
      this.ring(group, 'cobaltTrim', 0.04, 1.10, x * 1.12, -0.26);
    }
  }

  /** 负熵熔炉（Negentropy Smelter）：黑曜石金饰三塔约束奇点炉 + 悬浮旋转晶核 + 紫青量子环。 */
  private negentropySmelter(group: THREE.Group, light: Finish) {
    this.part(group, 'hex', 'armorDark', [0.82, 0.26, 0.82], [0, 0.22, 0]);
    this.part(group, 'hex', 'goldTrim', [0.68, 0.05, 0.68], [0, 0.37, 0]);
    // 三座高耸向内收拢的黑曜石约束塔柱
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3 - Math.PI / 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, 'armorDark', [0.16, 0.72, 0.16], [ca * 0.32, 0.58, sa * 0.32], [0, -a, 0]);
      this.pipe(group, 'goldTrim', [ca * 0.32, 0.92, sa * 0.32], [ca * 0.14, 1.38, sa * 0.14], 0.026);
      this.slab(group, 'quantumGlow', [0.035, 0.48, 0.04], [ca * 0.24, 0.66, sa * 0.24], [0, -a, 0]);
      this.part(group, 'octa', light, [0.08, 0.10, 0.08], [ca * 0.14, 1.40, sa * 0.14]);
    }
    // 悬浮自转负熵奇点晶核（旋转 + 上下悬浮微动）
    const core = new THREE.Group(); core.position.set(0, 0.84, 0); group.add(core);
    this.part(core, 'octa', 'quantumGlow', [0.30, 0.42, 0.30], [0, 0, 0]);
    this.ring(core, 'goldTrim', 0.24, 0);
    this.registerRotation(core, 'y', 2.2);

    const outer = new THREE.Group(); outer.position.set(0, 0.84, 0); group.add(outer);
    this.ring(outer, light, 0.32, 0, 0, 0, Math.PI / 2, 0);
    this.registerReciprocate(outer, 'y', 0.045, 2.2);
  }

  // =========================================================================
  // BAY 03: 制造台 Mk.I / Mk.II / Mk.III / 重组式制造台（彻底告别 Kenney 白房子！）
  // =========================================================================

  /** 制造台 Mk.I：开放式重型冲压装配龙门 + 琥珀涂装安全架 + 往复冲压焊头 + 发光工装台。 */
  private assemblerMk1(group: THREE.Group, light: Finish, hull: Finish) {
    // 开放工装底座与照明工作台
    this.slab(group, 'armorDark', [0.76, 0.16, 0.72], [0, 0.17, 0]);
    this.slab(group, 'plate', [0.58, 0.04, 0.50], [0, 0.27, 0.02]);
    this.slab(group, light, [0.34, 0.018, 0.26], [0, 0.295, 0.02]);
    // 四角重型立柱 + 琥珀 Mk.I 识别梁
    for (const x of [-0.34, 0.34]) for (const z of [-0.30, 0.30]) {
      this.slab(group, hull, [0.12, 0.64, 0.12], [x, 0.50, z]);
      this.slab(group, 'amberTrim', [0.135, 0.10, 0.135], [x, 0.76, z]);
    }
    // 顶部前后双主横梁与安全警示条
    for (const z of [-0.30, 0.30]) {
      this.slab(group, hull, [0.78, 0.11, 0.12], [0, 0.84, z]);
    }
    for (const x of [-0.34, 0.34]) {
      this.slab(group, 'steel', [0.09, 0.08, 0.66], [x, 0.84, 0]);
    }
    this.decal(group, 'hazard', [0.52, 0.05], [0, 0.84, 0.364]);
    // 侧挂液压伺服鼓与散热片
    this.tank(group, -0.34, -0.02, 0.24, 0.38, 0.085, 'armorDark');
    this.vents(group, 0.30, 0.90, -0.08, 4);

    // 往复上下冲压滑架（reciprocate Y）
    const press = new THREE.Group(); press.position.set(0, 0.66, 0.02); group.add(press);
    this.slab(press, 'amberTrim', [0.56, 0.075, 0.16], [0, 0.08, 0]);
    this.part(press, 'cylinder', 'steel', [0.14, 0.20, 0.14], [0, -0.04, 0]);
    this.slab(press, 'copper', [0.22, 0.05, 0.18], [0, -0.15, 0]);
    this.slab(press, 'orange', [0.12, 0.025, 0.10], [0, -0.18, 0]);
    this.registerReciprocate(press, 'y', 0.055, 3.2);
  }

  /** 制造台 Mk.II：双拱强化钛岩精工舱 + 钴蓝高能导轨 + 双相向往复机械焊臂滑架。 */
  private assemblerMk2(group: THREE.Group, light: Finish, hull: Finish) {
    this.slab(group, 'armorDark', [0.78, 0.18, 0.74], [0, 0.18, 0]);
    this.slab(group, 'plate', [0.62, 0.04, 0.56], [0, 0.29, 0]);
    this.slab(group, light, [0.42, 0.02, 0.30], [0, 0.315, 0]);
    // 双重斜切拱门框架 + 钴蓝 Mk.II 涂装
    for (const z of [-0.28, 0.28]) {
      for (const x of [-0.34, 0.34]) {
        this.slab(group, hull, [0.13, 0.72, 0.14], [x, 0.56, z]);
        this.slab(group, 'cobaltTrim', [0.145, 0.26, 0.15], [x, 0.74, z]);
      }
      this.box(group, hull, [0.80, 0.14, 0.16], [0, 0.96, z]);
      this.slab(group, light, [0.56, 0.026, 0.026], [0, 0.96, z + Math.sign(z) * 0.085]);
    }
    // 两侧冷却铜管与伺服箱
    for (const x of [-0.36, 0.36]) {
      this.pipe(group, 'steel', [x, 0.96, -0.28], [x, 0.96, 0.28], 0.026);
      this.slab(group, 'armorDark', [0.12, 0.26, 0.36], [x * 1.06, 0.38, 0]);
      this.pipe(group, 'copper', [x * 1.08, 0.52, -0.14], [x * 1.08, 0.84, -0.14], 0.015);
    }
    // 顶部双往复滑架（相反相位沿 X 轴穿梭焊接）
    for (const [zOff, phase] of [[-0.12, 0], [0.12, Math.PI]] as const) {
      const carriage = new THREE.Group(); carriage.position.set(0, 0.80, zOff); group.add(carriage);
      this.slab(carriage, 'cobaltTrim', [0.16, 0.09, 0.14], [0, 0.05, 0]);
      this.pipe(carriage, 'steel', [0, 0, 0], [0, -0.24, 0], 0.024);
      this.slab(carriage, 'copper', [0.09, 0.07, 0.09], [0, -0.24, 0]);
      this.slab(carriage, light, [0.05, 0.04, 0.05], [0, -0.29, 0]);
      this.registerReciprocate(carriage, 'x', 0.15, 2.2, phase);
    }
  }

  /** 制造台 Mk.III：高阶钛金四向斜撑穹架 + 旋转精密分度转台 + 顶部反转三爪激光焊冠。 */
  private assemblerMk3(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.82, 0.18, 0.82], [0, 0.18, 0]);
    this.part(group, 'oct', 'steel', [0.68, 0.04, 0.68], [0, 0.29, 0]);
    // 四向斜撑钛金拱臂（钴蓝 + 金色 Mk.III 尊贵质感）
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, hull, [0.15, 0.54, 0.16], [ca * 0.35, 0.44, sa * 0.35], [0, -a, 0]);
      this.pipe(group, 'goldTrim', [ca * 0.34, 0.66, sa * 0.34], [ca * 0.16, 1.08, sa * 0.16], 0.028);
      this.slab(group, 'cobaltTrim', [0.17, 0.14, 0.09], [ca * 0.36, 0.56, sa * 0.36], [0, -a, 0]);
      this.slab(group, light, [0.03, 0.34, 0.03], [ca * 0.28, 0.72, sa * 0.28], [0, -a, 0]);
    }
    // 顶部激光汇总冠
    this.part(group, 'oct', hull, [0.42, 0.14, 0.42], [0, 1.10, 0]);
    this.ring(group, 'goldTrim', 0.22, 1.18);

    // 旋转精密工装转台（spin Y +1.35）
    const table = new THREE.Group(); table.position.set(0, 0.33, 0); group.add(table);
    this.part(table, 'oct', 'plate', [0.48, 0.05, 0.48], [0, 0, 0]);
    this.ring(table, light, 0.22, 0.03);
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      this.slab(table, 'goldTrim', [0.09, 0.07, 0.09], [Math.cos(a) * 0.15, 0.05, Math.sin(a) * 0.15], [0, -a, 0]);
    }
    this.registerRotation(table, 'y', 1.35);

    // 顶部反转三爪激光焊头（spin Y -1.85）
    const spider = new THREE.Group(); spider.position.set(0, 0.88, 0); group.add(spider);
    this.part(spider, 'hex', 'armorDark', [0.22, 0.10, 0.22], [0, 0.04, 0]);
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      this.pipe(spider, 'steel', [0, 0.02, 0], [Math.cos(a) * 0.22, -0.18, Math.sin(a) * 0.22], 0.018);
      this.part(spider, 'octa', light, [0.07, 0.09, 0.07], [Math.cos(a) * 0.22, -0.22, Math.sin(a) * 0.22]);
    }
    this.registerRotation(spider, 'y', -1.85);
  }

  /** 重组式制造台（Recomposing Assembler）：黑曜石金饰四向分子投影塔 + 全息三环反转核。 */
  private recomposingAssembler(group: THREE.Group, light: Finish) {
    this.part(group, 'oct', 'armorDark', [0.84, 0.20, 0.84], [0, 0.19, 0]);
    this.part(group, 'oct', 'goldTrim', [0.70, 0.04, 0.70], [0, 0.31, 0]);
    this.ring(group, 'quantumGlow', 0.30, 0.34);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, 'armorDark', [0.14, 0.62, 0.16], [ca * 0.35, 0.56, sa * 0.35], [0, -a, 0]);
      this.pipe(group, 'goldTrim', [ca * 0.35, 0.84, sa * 0.35], [ca * 0.16, 1.32, sa * 0.16], 0.024);
      this.slab(group, 'quantumGlow', [0.03, 0.42, 0.03], [ca * 0.26, 0.68, sa * 0.26], [0, -a, 0]);
      this.part(group, 'octa', light, [0.07, 0.09, 0.07], [ca * 0.16, 1.34, sa * 0.16]);
    }
    // 悬浮分子重组双层反转全息环 + 中央紫青晶核
    const coreA = new THREE.Group(); coreA.position.set(0, 0.78, 0); group.add(coreA);
    this.ring(coreA, 'quantumGlow', 0.26, 0);
    this.part(coreA, 'octa', 'quantumGlow', [0.22, 0.28, 0.22], [0, 0, 0]);
    this.registerRotation(coreA, 'y', 1.65);

    const tilt = new THREE.Group(); tilt.position.set(0, 0.78, 0); tilt.rotation.set(0.55, 0, 0.4); group.add(tilt);
    const coreB = new THREE.Group(); tilt.add(coreB);
    this.ring(coreB, light, 0.20, 0);
    this.ring(coreB, 'goldTrim', 0.29, 0);
    this.registerRotation(coreB, 'y', -2.05);
  }

  // =========================================================================
  // BAY 04: 矩阵研究站 / 自演化研究站（高耸晶体核尖塔，彻底告别扁煎饼！）
  // =========================================================================

  /** 矩阵研究站：六角钛岩重基座 + 六肋外骨骼笼 + 高透玻璃约束柱 + 悬浮旋转晶棱核 + 全息扫描冠。 */
  private matrixLab(group: THREE.Group, light: Finish, hull: Finish, evolution: boolean) {
    const height = evolution ? 1.56 : 1.28;
    const accent: Finish = evolution ? 'goldTrim' : 'cobaltTrim';
    const coreGlow: Finish = evolution ? 'quantumGlow' : light;

    this.part(group, 'hex', 'armorDark', [0.82, 0.18, 0.82], [0, 0.18, 0]);
    this.part(group, 'hex', 'steel', [0.76, 0.05, 0.76], [0, 0.29, 0]);
    // 中心玻璃约束圆柱 + 多层发光相环
    this.part(group, 'cylinder', 'glass', [0.44, height - 0.16, 0.44], [0, 0.28 + (height - 0.16) / 2, 0]);
    const tiers = evolution ? 5 : 4;
    for (let i = 0; i < tiers; i++) {
      const y = 0.40 + i * ((height - 0.22) / (tiers - 1));
      this.part(group, 'hex', hull, [0.64 - i * 0.025, 0.05, 0.64 - i * 0.025], [0, y, 0]);
      this.ring(group, i % 2 === 0 ? light : coreGlow, 0.26 - i * 0.01, y - 0.032);
    }
    // 六根竖直外骨骼钛柱（拉出高耸科幻尖塔轮廓）
    for (let i = 0; i < 6; i++) {
      const a = i * Math.PI / 3;
      const r = 0.31;
      this.pipe(group, i % 2 === 0 ? 'armorDark' : accent, [Math.cos(a) * r, 0.26, Math.sin(a) * r], [Math.cos(a) * (r - 0.03), height + 0.18, Math.sin(a) * (r - 0.03)], 0.024);
    }
    // 自演化研究站专属：双外展量子拱翼 + 更高尖顶
    if (evolution) {
      for (const side of [-1, 1]) {
        this.pipe(group, 'goldTrim', [side * 0.40, 0.28, 0], [side * 0.44, 1.02, 0], 0.022);
        this.pipe(group, 'goldTrim', [side * 0.44, 1.02, 0], [side * 0.18, height + 0.28, 0], 0.022);
        this.slab(group, 'quantumGlow', [0.03, 0.56, 0.04], [side * 0.45, 0.72, 0]);
      }
    }
    // 顶部装甲穹盖 + 全息发射冠
    this.part(group, 'dome', hull, [0.50, 0.22, 0.50], [0, height + 0.16, 0]);
    this.ring(group, accent, 0.24, height + 0.16);

    // 内部悬浮旋转多面晶体矩阵核（spin Y）
    const core = new THREE.Group(); core.position.set(0, 0.30 + (height - 0.16) / 2, 0); group.add(core);
    const crystalCount = evolution ? 4 : 3;
    for (let i = 0; i < crystalCount; i++) {
      const cy = (i - (crystalCount - 1) / 2) * 0.28;
      this.part(core, 'octa', i % 2 === 0 ? coreGlow : light, [0.22, 0.24, 0.22], [0, cy, 0], [0, i * 0.6, 0]);
    }
    this.registerRotation(core, 'y', evolution ? -1.25 : -0.95);

    // 塔顶全息发射器旋转环（spin Y）
    const scanner = new THREE.Group(); scanner.position.set(0, height + 0.30, 0); group.add(scanner);
    this.pipe(scanner, 'steel', [0, -0.06, 0], [0, 0.10, 0], 0.016);
    this.ring(scanner, coreGlow, evolution ? 0.22 : 0.16, 0.04);
    this.slab(scanner, 'armorDark', [evolution ? 0.52 : 0.42, 0.028, 0.05], [0, 0.04, 0]);
    this.part(scanner, 'octa', light, [0.075, 0.095, 0.075], [0, 0.12, 0]);
    this.registerRotation(scanner, 'y', 0.72);

    // 侧挂数据服务器机柜 + 冷却铜管
    this.slab(group, 'armorDark', [0.14, 0.38, 0.18], [0.33, 0.38, 0.22]);
    this.decal(group, light, [0.08, 0.18], [0.405, 0.40, 0.22], [0, Math.PI / 2, 0]);
    this.pipe(group, 'copper', [-0.34, 0.22, -0.22], [-0.34, 0.96, -0.22], 0.014);
  }

  // =========================================================================
  // BAY 05: 风电 / 火电 / 光伏 / 聚变 / 人造恒星 / 地热
  // =========================================================================

  /** 风力涡轮机：流线型深岩钛钢塔筒 + 散热机舱 + 平滑旋转三叶气动转子。 */
  private turbine(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.34, 0.16, 0.34], [0, 0.16, 0]);
    this.part(group, 'cone', hull, [0.19, 1.24, 0.19], [0, 0.82, 0]);
    this.ring(group, 'steel', 0.085, 0.56);
    this.ring(group, 'copper', 0.065, 1.06);
    this.box(group, 'armorDark', [0.18, 0.14, 0.34], [0, 1.44, 0.0]);
    this.slab(group, 'panelLight', [0.16, 0.06, 0.28], [0, 1.515, -0.02]);
    this.slab(group, light, [0.08, 0.024, 0.03], [0, 1.48, -0.175]);
    const rotor = new THREE.Group(); rotor.position.set(0, 1.44, 0.19); rotor.scale.setScalar(0.88); group.add(rotor);
    this.part(rotor, 'cylinder', 'steel', [0.13, 0.10, 0.13], [0, 0, 0], [Math.PI / 2, 0, 0]);
    this.part(rotor, 'cone', 'armorDark', [0.11, 0.11, 0.11], [0, 0, 0.07], [Math.PI / 2, 0, 0]);
    for (let i = 0; i < 3; i++) {
      const blade = new THREE.Group(); blade.rotation.z = i * Math.PI * 2 / 3; rotor.add(blade);
      this.part(blade, 'blade', 'panelLight', [1, 1, 1], [0, 0.045, 0.01]);
      this.slab(blade, 'amberTrim', [0.032, 0.08, 0.022], [-0.008, 0.49, 0.018], [0, 0, 0.03]);
    }
    this.registerRotation(rotor, 'z', 1.35);
    // 地面变压器小箱 + 铜引线
    this.slab(group, 'armorDark', [0.20, 0.18, 0.18], [0.24, 0.18, -0.20]);
    this.pipe(group, 'copper', [0.08, 0.14, 0], [0.24, 0.14, -0.20], 0.018);
  }

  /** 火力发电厂（从 20k 面 GLB 毕业）：重装甲锅炉房 + 炽热炉膛视窗 + 双高耸折流烟囱 + 旋转汽轮机飞轮！ */
  private thermalPowerPlant(group: THREE.Group, light: Finish, hull: Finish) {
    // 装甲主锅炉厂房
    this.box(group, hull, [0.58, 0.46, 0.56], [-0.06, 0.34, 0.04]);
    this.slab(group, 'armorDark', [0.62, 0.08, 0.60], [-0.06, 0.58, 0.04]);
    // 正面炽热锅炉观火栅格 + 警示条
    this.slab(group, 'armorDark', [0.40, 0.24, 0.05], [-0.06, 0.34, 0.325]);
    this.slab(group, 'orange', [0.34, 0.16, 0.025], [-0.06, 0.34, 0.348]);
    for (let i = 0; i < 4; i++) this.slab(group, 'steel', [0.018, 0.18, 0.035], [-0.18 + i * 0.08, 0.34, 0.355]);
    this.decal(group, 'hazard', [0.44, 0.045], [-0.06, 0.16, 0.335]);
    // 高压铜制蒸汽总管连通锅炉与汽轮机室
    this.pipe(group, 'copper', [-0.06, 0.64, 0.04], [0.28, 0.64, 0.04], 0.038);
    this.pipe(group, 'copper', [0.28, 0.64, 0.04], [0.28, 0.42, 0.04], 0.034);
    // 右侧开放式汽轮机舱 + 旋转高速飞轮（spin Z）
    this.slab(group, 'armorDark', [0.26, 0.22, 0.44], [0.28, 0.22, 0.04]);
    const turbineRotor = new THREE.Group(); turbineRotor.position.set(0.28, 0.38, 0.04); group.add(turbineRotor);
    this.part(turbineRotor, 'cylinder', 'steel', [0.24, 0.26, 0.24], [0, 0, 0], [Math.PI / 2, 0, 0]);
    this.slab(turbineRotor, 'amberTrim', [0.28, 0.04, 0.22], [0, 0, 0]);
    this.slab(turbineRotor, 'copper', [0.04, 0.28, 0.22], [0, 0, 0]);
    this.registerRotation(turbineRotor, 'z', 3.1);
    // 双高耸工业排烟冷却烟囱（锚点 [-0.20, 1.48, -0.18]）
    for (const [sx, sh] of [[-0.20, 1.46], [0.06, 1.32]] as const) {
      this.part(group, 'cone', 'armorDark', [0.16, sh - 0.36, 0.16], [sx, 0.36 + (sh - 0.36) / 2, -0.18]);
      this.ring(group, 'amberTrim', 0.072, sh - 0.16, sx, -0.18);
      this.ring(group, 'steel', 0.078, sh - 0.34, sx, -0.18);
      this.part(group, 'cylinder', 'armorDark', [0.13, 0.06, 0.13], [sx, sh, -0.18]);
    }
    this.slab(group, light, [0.12, 0.03, 0.02], [0.28, 0.30, 0.27]);
  }

  /** 太阳能板：深蓝靛光伏电池阵（哑光低反光，零眩光过曝）+ 液压追日支架。 */
  private solarPanel(group: THREE.Group, light: Finish) {
    this.part(group, 'hex', 'armorDark', [0.30, 0.10, 0.30], [0, 0.12, 0]);
    this.pipe(group, 'steel', [0, 0.14, 0], [0, 0.44, 0], 0.048);
    this.slab(group, 'armorDark', [0.22, 0.10, 0.16], [0, 0.44, 0]);
    this.pipe(group, 'copper', [0.14, 0.36, -0.14], [0.24, 0.14, -0.24], 0.015);
    const array = new THREE.Group(); array.position.set(0, 0.48, 0); array.rotation.x = -0.28; group.add(array);
    this.slab(array, 'armorDark', [0.86, 0.036, 0.76], [0, 0, 0]);
    // 4×3 深蓝光伏硅片阵（solarCell 材质 roughness 0.36 杜绝镜面炸白）
    for (let x = 0; x < 4; x++) for (let z = 0; z < 3; z++) {
      this.slab(array, 'solarCell', [0.185, 0.016, 0.215], [-0.30 + x * 0.20, 0.024, -0.23 + z * 0.23]);
    }
    for (const x of [-0.20, 0, 0.20]) this.slab(array, 'steel', [0.012, 0.022, 0.70], [x, 0.028, 0]);
    this.slab(array, 'amberTrim', [0.82, 0.016, 0.026], [0, 0.026, 0.365]);
    this.slab(array, light, [0.12, 0.018, 0.02], [0, 0.028, -0.365]);
  }

  /** 微型聚变发电站：装甲托卡马克环形约束室 + 八组超导铜线圈 + 旋转青色等离子环！ */
  private fusionPlant(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.82, 0.20, 0.82], [0, 0.18, 0]);
    this.part(group, 'cylinder', 'armorDark', [0.32, 0.76, 0.32], [0, 0.58, 0]);
    this.part(group, 'dome', hull, [0.36, 0.22, 0.36], [0, 0.96, 0]);
    this.part(group, 'octa', light, [0.12, 0.14, 0.12], [0, 1.12, 0]);
    // 外环装甲壳与 8 组径向超导线圈
    this.ring(group, 'armorDark', 0.31, 0.56);
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, i % 2 === 0 ? hull : 'cobaltTrim', [0.10, 0.32, 0.14], [ca * 0.31, 0.56, sa * 0.31], [0, -a, 0]);
      this.slab(group, 'copper', [0.11, 0.05, 0.16], [ca * 0.31, 0.73, sa * 0.31], [0, -a, 0]);
    }
    // 旋转等离子约束环（spin Y 2.4）
    const plasma = new THREE.Group(); plasma.position.set(0, 0.56, 0); group.add(plasma);
    this.ring(plasma, light, 0.30, 0);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2;
      this.part(plasma, 'octa', light, [0.08, 0.08, 0.08], [Math.cos(a) * 0.30, 0, Math.sin(a) * 0.30]);
    }
    this.registerRotation(plasma, 'y', 2.4);
    // 后侧双散热器翅片塔
    for (const x of [-0.30, 0.30]) {
      this.slab(group, 'steel', [0.14, 0.52, 0.12], [x, 0.54, -0.32]);
      this.slab(group, 'copper', [0.15, 0.04, 0.13], [x, 0.78, -0.32]);
    }
  }

  /** 人造恒星（从 20k 面 GLB 毕业）：黑曜石钛金戴森约束堡垒 + 双层反转陀螺约束环 + 炽亮微缩恒星核！ */
  private artificialStar(group: THREE.Group, light: Finish) {
    this.part(group, 'oct', 'armorDark', [0.88, 0.24, 0.88], [0, 0.20, 0]);
    this.part(group, 'oct', 'goldTrim', [0.76, 0.05, 0.76], [0, 0.34, 0]);
    this.part(group, 'oct', 'armorDark', [0.42, 0.22, 0.42], [0, 0.44, 0]);
    // 四座斜拱重型磁约束塔柱
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, 'armorDark', [0.16, 0.58, 0.18], [ca * 0.36, 0.56, sa * 0.36], [0, -a, 0]);
      this.pipe(group, 'goldTrim', [ca * 0.36, 0.82, sa * 0.36], [ca * 0.20, 1.54, sa * 0.20], 0.030);
      this.slab(group, light, [0.035, 0.36, 0.04], [ca * 0.30, 0.64, sa * 0.30], [0, -a, 0]);
      this.part(group, 'octa', 'starCore', [0.08, 0.10, 0.08], [ca * 0.20, 1.58, sa * 0.20]);
    }
    // 中央炽亮微缩恒星核
    this.part(group, 'octa', 'starCore', [0.34, 0.34, 0.34], [0, 1.06, 0]);
    this.part(group, 'octa', 'orange', [0.38, 0.38, 0.38], [0, 1.06, 0], [Math.PI / 4, Math.PI / 4, 0]);

    // 双层反转陀螺约束环（Y + X 轴）
    const outerGyro = new THREE.Group(); outerGyro.position.set(0, 1.06, 0); group.add(outerGyro);
    this.ring(outerGyro, 'goldTrim', 0.34, 0);
    this.ring(outerGyro, 'starCore', 0.30, 0);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2;
      this.slab(outerGyro, 'armorDark', [0.07, 0.07, 0.11], [Math.cos(a) * 0.34, 0, Math.sin(a) * 0.34], [0, -a, 0]);
    }
    this.registerRotation(outerGyro, 'y', 1.05);

    const innerGyro = new THREE.Group(); innerGyro.position.set(0, 1.06, 0); group.add(innerGyro);
    this.ring(innerGyro, 'steel', 0.25, 0, 0, 0, 0, 0);
    this.ring(innerGyro, light, 0.23, 0, 0, 0, 0, 0);
    this.registerRotation(innerGyro, 'x', -0.95);
  }

  /** 地热发电站：深岩岩浆井箍 + 炽热熔岩核心 + 六向冷凝翅片 + 旋转蒸汽涡轮。 */
  private geothermalStation(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.80, 0.22, 0.80], [0, 0.18, 0]);
    this.part(group, 'cylinder', 'orange', [0.36, 0.18, 0.36], [0, 0.26, 0]);
    this.ring(group, 'amberTrim', 0.24, 0.32);
    for (let i = 0; i < 6; i++) {
      const a = i * Math.PI / 3;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, hull, [0.08, 0.56, 0.20], [ca * 0.30, 0.54, sa * 0.30], [0, -a, 0]);
      this.pipe(group, 'copper', [ca * 0.28, 0.80, sa * 0.28], [ca * 0.14, 0.96, sa * 0.14], 0.018);
    }
    this.part(group, 'oct', 'armorDark', [0.38, 0.16, 0.38], [0, 0.96, 0]);
    const rotor = new THREE.Group(); rotor.position.set(0, 1.06, 0); group.add(rotor);
    this.ring(rotor, 'orange', 0.18, 0);
    this.slab(rotor, 'steel', [0.34, 0.03, 0.055], [0, 0, 0]);
    this.slab(rotor, 'steel', [0.055, 0.03, 0.34], [0, 0, 0]);
    this.registerRotation(rotor, 'y', 2.5);
    this.slab(group, light, [0.12, 0.03, 0.025], [0, 0.32, 0.40]);
  }

  // =========================================================================
  // BAY 06: 电力感应塔 / 无线输电塔 / 卫星配电站 / 蓄电器 / 能量枢纽
  // =========================================================================

  /** 电力感应塔（从 20k 面白瓷棋子 GLB 毕业！）：深枪灰桁架铁塔 + 石墨绝缘盘 + 铜感应线圈 + 青色等离子环冠！ */
  private teslaTower(group: THREE.Group, light: Finish) {
    this.part(group, 'oct', 'armorDark', [0.56, 0.14, 0.56], [0, 0.14, 0]);
    this.part(group, 'oct', 'titanium', [0.44, 0.12, 0.44], [0, 0.25, 0]);
    // 四向收缩钢结构桁架塔腿 + 交叉斜撑
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.pipe(group, 'steel', [ca * 0.24, 0.24, sa * 0.24], [ca * 0.075, 0.98, sa * 0.075], 0.022);
      this.pipe(group, 'armorDark', [ca * 0.20, 0.34, sa * 0.20], [Math.cos(a + Math.PI / 2) * 0.15, 0.62, Math.sin(a + Math.PI / 2) * 0.15], 0.011);
    }
    // 中心铜感应芯与多层绝缘盘（含 `copper` #bb7842 保持质感与单测契约）
    this.part(group, 'cylinder', 'armorDark', [0.11, 0.72, 0.11], [0, 0.64, 0]);
    for (const y of [0.58, 0.74, 0.90]) {
      this.part(group, 'oct', 'copper', [0.24, 0.042, 0.24], [0, y, 0]);
    }
    this.part(group, 'oct', 'armorDark', [0.28, 0.07, 0.28], [0, 1.02, 0]);
    // 顶部旋转等离子电晕环 + 尖端放电晶核（锚点 [0, 1.26, 0]）
    const corona = new THREE.Group(); corona.position.set(0, 1.12, 0); group.add(corona);
    this.ring(corona, light, 0.19, 0);
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      this.slab(corona, 'copper', [0.036, 0.04, 0.085], [Math.cos(a) * 0.19, 0, Math.sin(a) * 0.19], [0, -a, 0]);
    }
    this.registerRotation(corona, 'y', 1.4);
    this.pipe(group, 'steel', [0, 1.06, 0], [0, 1.26, 0], 0.018);
    this.part(group, 'octa', light, [0.11, 0.13, 0.11], [0, 1.27, 0]);
  }

  /** 无线输电塔：更高更壮的高压中继尖塔 + 三层铜绕组 + 双定向波束翼 + 金青发散冠。 */
  private wirelessPowerTower(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.64, 0.18, 0.64], [0, 0.16, 0]);
    this.part(group, 'oct', hull, [0.50, 0.18, 0.50], [0, 0.32, 0]);
    this.decal(group, 'hazard', [0.24, 0.045], [0, 0.26, 0.26]);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.pipe(group, 'steel', [ca * 0.28, 0.30, sa * 0.28], [ca * 0.09, 1.28, sa * 0.09], 0.024);
      this.slab(group, 'cobaltTrim', [0.05, 0.28, 0.14], [ca * 0.24, 0.78, sa * 0.24], [0, -a, 0]);
    }
    this.part(group, 'cylinder', 'armorDark', [0.14, 1.06, 0.14], [0, 0.84, 0]);
    for (const y of [0.70, 0.88, 1.06, 1.22]) {
      this.part(group, 'oct', 'copper', [0.28 - (y - 0.7) * 0.12, 0.046, 0.28 - (y - 0.7) * 0.12], [0, y, 0]);
    }
    this.part(group, 'oct', 'armorDark', [0.34, 0.10, 0.34], [0, 1.34, 0]);
    const crown = new THREE.Group(); crown.position.set(0, 1.48, 0); group.add(crown);
    this.ring(crown, light, 0.23, 0);
    this.ring(crown, 'goldTrim', 0.16, 0.08);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2;
      this.slab(crown, 'goldTrim', [0.036, 0.10, 0.06], [Math.cos(a) * 0.23, 0.02, Math.sin(a) * 0.23], [0, -a, 0]);
    }
    this.registerRotation(crown, 'y', 1.15);
    this.part(group, 'octa', light, [0.13, 0.16, 0.13], [0, 1.62, 0]);
  }

  /** 卫星配电站（3×3）：八角重型变电基座 + 四角电容塔 + 高耸桁架主桅 + 慢速旋转轨道微波接收碟！ */
  private satelliteSubstation(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.84, 0.22, 0.84], [0, 0.19, 0]);
    this.part(group, 'oct', hull, [0.70, 0.14, 0.70], [0, 0.36, 0]);
    // 四角电容储能柱
    for (const x of [-0.30, 0.30]) for (const z of [-0.30, 0.30]) {
      this.part(group, 'cylinder', 'armorDark', [0.16, 0.56, 0.16], [x, 0.48, z]);
      this.ring(group, 'copper', 0.09, 0.62, x, z);
      this.slab(group, light, [0.03, 0.34, 0.03], [x + Math.sign(x) * 0.07, 0.50, z + Math.sign(z) * 0.07]);
      this.pipe(group, 'steel', [x, 0.74, z], [0, 1.24, 0], 0.018);
    }
    // 中央主钢桅
    this.part(group, 'oct', 'steel', [0.20, 1.16, 0.20], [0, 0.96, 0]);
    this.ring(group, 'goldTrim', 0.16, 1.26);
    this.ring(group, light, 0.18, 1.48);
    // 顶部旋转轨道接收碟 + 发光冠（spin Y 0.48）
    const dish = new THREE.Group(); dish.position.set(0, 1.56, 0); group.add(dish);
    this.part(dish, 'cone', 'panelLight', [0.46, 0.16, 0.46], [0, 0.04, 0], [Math.PI + 0.26, 0, 0]);
    this.ring(dish, 'goldTrim', 0.24, 0.09, 0, 0, Math.PI / 2 + 0.26, 0);
    this.part(dish, 'octa', light, [0.12, 0.14, 0.12], [0, 0.16, 0.05]);
    this.registerRotation(dish, 'y', 0.48);
  }

  /** 蓄电器 / 满电蓄电器（从 8k 面 GLB 毕业）：双柱超级电容储能笼 + 发光液态电量柱。 */
  private accumulator(group: THREE.Group, light: Finish, hull: Finish, full: boolean) {
    this.slab(group, 'armorDark', [0.76, 0.16, 0.68], [0, 0.17, 0]);
    this.slab(group, hull, [0.78, 0.09, 0.70], [0, 0.84, 0]);
    // 四角重型保护框架
    for (const x of [-0.34, 0.34]) for (const z of [-0.28, 0.28]) {
      this.slab(group, 'steel', [0.08, 0.64, 0.08], [x, 0.52, z]);
    }
    // 双透明电容储能柱
    const chargeHeight = full ? 0.52 : 0.24;
    const chargeFinish: Finish = full ? light : 'amberTrim';
    for (const x of [-0.18, 0.18]) {
      this.part(group, 'cylinder', 'glass', [0.28, 0.58, 0.28], [x, 0.52, 0]);
      this.part(group, 'cylinder', chargeFinish, [0.18, chargeHeight, 0.18], [x, 0.25 + chargeHeight / 2, 0]);
      this.part(group, 'cylinder', 'copper', [0.22, 0.07, 0.22], [x, 0.90, 0]);
      this.ring(group, 'armorDark', 0.155, 0.52, x, 0);
    }
    if (full) {
      this.ring(group, light, 0.24, 0.93);
    }
    this.decal(group, 'hazard', [0.34, 0.04], [0, 0.18, 0.345]);
  }

  /** 能量枢纽（Energy Exchanger）：双蓄电接驳坞 + 悬浮电磁传输桥与旋转能量转子。 */
  private energyExchanger(group: THREE.Group, light: Finish, hull: Finish) {
    this.slab(group, 'armorDark', [0.84, 0.18, 0.78], [0, 0.18, 0]);
    for (const x of [-0.28, 0.28]) {
      this.slab(group, hull, [0.26, 0.54, 0.62], [x, 0.48, 0]);
      this.slab(group, 'cobaltTrim', [0.28, 0.10, 0.50], [x, 0.68, 0]);
      this.part(group, 'cylinder', 'copper', [0.16, 0.18, 0.16], [x, 0.82, 0]);
      this.slab(group, light, [0.03, 0.36, 0.04], [x, 0.48, 0.315]);
    }
    // 中央磁传输拱桥
    this.slab(group, 'armorDark', [0.46, 0.12, 0.32], [0, 0.96, 0]);
    const rotor = new THREE.Group(); rotor.position.set(0, 0.62, 0); group.add(rotor);
    this.ring(rotor, light, 0.20, 0, 0, 0, 0, 0);
    this.part(rotor, 'octa', 'quantumGlow', [0.16, 0.18, 0.16], [0, 0, 0]);
    this.registerRotation(rotor, 'y', 1.9);
  }

  // =========================================================================
  // BAY 07: 行星物流站 (PLS) / 星际物流站 (ILS) / 储物仓 Mk.I & Mk.II / 配送器 / 补给站
  // =========================================================================

  /**
   * 物流塔（PLS & ILS）：彻底消灭光滑白色奶瓶！
   * - 深钛岩八角装甲堡垒 + 四向凹陷发光无人机机库 + 竖向推进导引光肋 + 装甲八角停机坪 + 旋转雷达；
   * - ILS 显著更高更宏伟（约高出 50%！），配四根冲天星际运输船对接塔臂、金色钛饰与红色航空信标！
   */
  private logisticsTower(group: THREE.Group, light: Finish, hull: Finish, interstellar: boolean) {
    const bodyH = interstellar ? 1.56 : 1.06;
    const deckY = 0.24 + bodyH;
    const trim: Finish = interstellar ? 'goldTrim' : 'cobaltTrim';

    // 厚重八角装甲底层（含地面传送带接驳口）
    this.part(group, 'oct', 'armorDark', [0.88, 0.24, 0.88], [0, 0.20, 0]);
    this.part(group, 'oct', 'steel', [0.84, 0.05, 0.84], [0, 0.34, 0]);
    // 装甲主塔身（分阶收腰，塑造巨构工业轮廓）
    this.part(group, 'oct', 'armorDark', [0.72, bodyH * 0.56, 0.72], [0, 0.34 + bodyH * 0.28, 0]);
    this.part(group, 'oct', hull, [0.64, bodyH * 0.48, 0.64], [0, 0.34 + bodyH * 0.74, 0]);
    // 束腰金属箍环
    this.ring(group, 'copper', 0.38, 0.34 + bodyH * 0.32);
    this.ring(group, trim, 0.35, 0.34 + bodyH * 0.68);
    if (interstellar) {
      this.ring(group, 'steel', 0.34, 0.34 + bodyH * 0.92);
    }

    // 八面重型斜撑肋柱 + 凹陷无人机机库 + 竖向推进导引光带
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.slab(group, hull, [0.10, bodyH * 0.88, 0.11], [ca * 0.34, 0.34 + bodyH * 0.45, sa * 0.34], [0, -a, 0]);
      if (i % 2 === 0) {
        // 四大主向凹陷发光无人机机库舱口 + 底部装卸口
        this.slab(group, 'armorDark', [0.06, 0.26, 0.22], [ca * 0.38, 0.56, sa * 0.38], [0, -a, 0]);
        this.slab(group, light, [0.03, 0.14, 0.16], [ca * 0.395, 0.56, sa * 0.395], [0, -a, 0]);
        this.decal(group, 'hazard', [0.16, 0.036], [ca * 0.41, 0.72, sa * 0.41], [0, -a + Math.PI / 2, 0]);
        this.slab(group, 'steel', [0.10, 0.16, 0.16], [ca * 0.42, 0.22, sa * 0.42], [0, -a, 0]);
      } else {
        // 斜向竖直导引光肋
        this.slab(group, light, [0.026, bodyH * 0.66, 0.035], [ca * 0.365, 0.36 + bodyH * 0.46, sa * 0.365], [0, -a, 0]);
      }
    }

    // 顶部大尺寸装甲八角停机坪甲板 + 发光着陆导引环 + V 形停机标识
    this.part(group, 'oct', hull, [0.80, 0.10, 0.80], [0, deckY + 0.04, 0]);
    this.part(group, 'oct', 'plate', [0.68, 0.03, 0.68], [0, deckY + 0.10, 0]);
    this.part(group, 'oct', 'panelLight', [0.52, 0.02, 0.52], [0, deckY + 0.115, 0]);
    this.ring(group, light, 0.24, deckY + 0.13);
    this.bolts(group, 0.32, deckY + 0.11, 8, 'steel', 0.02);

    if (interstellar) {
      // ILS 专属：四根冲天重型星际运输船对接塔臂 + 红色航空警示信标 + 冠顶轨道通信尖塔！
      for (let i = 0; i < 4; i++) {
        const a = i * Math.PI / 2 + Math.PI / 4;
        const ca = Math.cos(a), sa = Math.sin(a);
        this.slab(group, 'armorDark', [0.11, 0.92, 0.14], [ca * 0.39, deckY - 0.18, sa * 0.39], [0, -a, 0]);
        this.pipe(group, 'goldTrim', [ca * 0.39, deckY + 0.22, sa * 0.39], [ca * 0.34, deckY + 0.54, sa * 0.34], 0.024);
        this.slab(group, light, [0.03, 0.44, 0.03], [ca * 0.42, deckY - 0.08, sa * 0.42], [0, -a, 0]);
        this.part(group, 'octa', 'beaconRed', [0.065, 0.085, 0.065], [ca * 0.34, deckY + 0.56, sa * 0.34]);
      }
      // 双环着陆圈 + 高耸偏置轨道管制尖塔 + 旋转长距雷达
      this.ring(group, 'goldTrim', 0.30, deckY + 0.13);
      this.pipe(group, 'steel', [0.22, deckY + 0.10, -0.20], [0.22, deckY + 0.62, -0.20], 0.020);
      this.part(group, 'octa', 'beaconRed', [0.07, 0.09, 0.07], [0.22, deckY + 0.64, -0.20]);
      const radar = new THREE.Group(); radar.position.set(-0.22, deckY + 0.30, -0.20); group.add(radar);
      this.pipe(group, 'steel', [-0.22, deckY + 0.10, -0.20], [-0.22, deckY + 0.30, -0.20], 0.016);
      this.slab(radar, 'panelLight', [0.34, 0.06, 0.035], [0, 0.03, 0]);
      this.slab(radar, light, [0.24, 0.02, 0.042], [0, 0.03, 0]);
      this.registerRotation(radar, 'y', 0.52);
    } else {
      // PLS 专属：低矮装甲导航控制亭 + 旋转近距调度雷达
      this.slab(group, 'armorDark', [0.16, 0.14, 0.16], [0.24, deckY + 0.17, -0.20]);
      this.pipe(group, 'steel', [0.24, deckY + 0.24, -0.20], [0.24, deckY + 0.38, -0.20], 0.012);
      this.part(group, 'octa', 'warning', [0.055, 0.07, 0.055], [0.24, deckY + 0.40, -0.20]);
      const radar = new THREE.Group(); radar.position.set(-0.24, deckY + 0.24, -0.18); group.add(radar);
      this.pipe(group, 'steel', [-0.24, deckY + 0.10, -0.18], [-0.24, deckY + 0.24, -0.18], 0.014);
      this.part(radar, 'cone', 'steel', [0.18, 0.07, 0.18], [0, 0.02, 0], [0.36, 0, 0]);
      this.slab(radar, light, [0.035, 0.035, 0.035], [0, 0.06, 0.02]);
      this.registerRotation(radar, 'y', 0.78);
    }
  }

  /** 储物仓 Mk.I / Mk.II：重装强化集装箱库（保留 y=0.59 屋顶挂载净空以完美承托屋顶物流配送器！）。 */
  private storageDepot(group: THREE.Group, light: Finish, hull: Finish, mk2: boolean) {
    const trim: Finish = mk2 ? 'cobaltTrim' : 'amberTrim';
    // 双联厚重装甲货舱箱体（顶面齐平 y = 0.58，不埋没屋顶配送器）
    for (const x of [-0.20, 0.20]) {
      this.slab(group, 'armorDark', [0.36, 0.22, 0.64], [x, 0.22, 0]);
      this.slab(group, hull, [0.34, 0.22, 0.62], [x, 0.45, 0]);
      for (const z of [-0.22, 0, 0.22]) {
        this.slab(group, 'steel', [0.37, 0.44, 0.032], [x, 0.34, z]);
      }
      this.slab(group, trim, [0.22, 0.045, 0.024], [x, 0.46, 0.316]);
      this.slab(group, 'copper', [0.14, 0.024, 0.024], [x, 0.24, 0.326]);
    }
    this.slab(group, 'plate', [0.74, 0.026, 0.60], [0, 0.575, 0]);
    this.slab(group, light, [0.24, 0.028, 0.022], [0, 0.34, 0.328]);
    this.decal(group, 'hazard', [0.26, 0.036], [0, 0.16, 0.328]);
    if (mk2) {
      // Mk.II 专属外围高阶强化角框与上层护栏（中央仍留出 y=0.58 供屋顶配送器落位）
      for (const x of [-0.36, 0.36]) for (const z of [-0.30, 0.30]) {
        this.slab(group, 'armorDark', [0.09, 0.68, 0.09], [x, 0.44, z]);
        this.slab(group, 'goldTrim', [0.10, 0.05, 0.10], [x, 0.77, z]);
      }
      for (const x of [-0.36, 0.36]) this.slab(group, 'cobaltTrim', [0.045, 0.045, 0.60], [x, 0.72, 0]);
    }
  }

  /** 储液罐（从 6k 面 GLB 毕业）：装甲骨架承压巨型储液筒 + 透明发光液位视镜 + 铜制阀门总管。 */
  private storageTank(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.76, 0.14, 0.76], [0, 0.14, 0]);
    this.part(group, 'cylinder', hull, [0.56, 0.74, 0.56], [0, 0.58, 0]);
    this.part(group, 'dome', 'panelLight', [0.56, 0.26, 0.56], [0, 0.95, 0]);
    for (const y of [0.34, 0.58, 0.82]) this.ring(group, 'steel', 0.295, y);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(group, 'armorDark', [0.075, 0.82, 0.09], [Math.cos(a) * 0.30, 0.56, Math.sin(a) * 0.30], [0, -a, 0]);
    }
    // 正面竖直发光液位视镜
    this.slab(group, 'armorDark', [0.12, 0.56, 0.05], [0, 0.58, 0.28]);
    this.slab(group, 'glass', [0.08, 0.50, 0.03], [0, 0.58, 0.295]);
    this.slab(group, light, [0.055, 0.34, 0.025], [0, 0.50, 0.308]);
    // 顶部压力阀与铜制进出管路
    this.part(group, 'cylinder', 'copper', [0.14, 0.10, 0.14], [0, 1.12, 0]);
    this.ring(group, 'steel', 0.18, 1.05);
    this.pipe(group, 'copper', [-0.36, 0.24, 0.26], [0.36, 0.24, 0.26], 0.028);
    this.decal(group, 'hazard', [0.22, 0.04], [0, 0.22, 0.33]);
  }

  /** 屋顶物流配送器（保持紧凑 < 0.5 高、< 0.7 宽的单测契约）。 */
  private distributor(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.64, 0.085, 0.64], [0, 0.045, 0]);
    this.part(group, 'oct', 'steel', [0.56, 0.032, 0.56], [0, 0.102, 0]);
    this.ring(group, light, 0.22, 0.126);
    for (const x of [-0.27, 0.27]) {
      this.slab(group, hull, [0.09, 0.17, 0.36], [x, 0.13, 0]);
      this.slab(group, light, [0.015, 0.035, 0.22], [x, 0.225, 0]);
    }
    this.slab(group, hull, [0.36, 0.22, 0.12], [0, 0.17, -0.25]);
    this.slab(group, 'copper', [0.22, 0.05, 0.024], [0, 0.22, -0.18]);
    this.pipe(group, 'steel', [0.20, 0.18, -0.24], [0.20, 0.42, -0.24], 0.012);
    this.slab(group, light, [0.035, 0.035, 0.035], [0.20, 0.44, -0.24]);
  }

  /** 军事补给站（从 Kenney 白房子毕业）：装甲弹药燃料库 + 补给坪 + 旋转战术通讯雷达。 */
  private supplyStation(group: THREE.Group, light: Finish, hull: Finish) {
    this.box(group, hull, [0.76, 0.32, 0.44], [0, 0.27, -0.14]);
    this.slab(group, 'armorDark', [0.80, 0.07, 0.48], [0, 0.45, -0.14]);
    this.slab(group, 'amberTrim', [0.64, 0.05, 0.025], [0, 0.38, 0.09]);
    // 两侧圆柱弹药/能源补给罐
    for (const x of [-0.30, 0.30]) {
      this.tank(group, x, -0.14, 0.46, 0.22, 0.10, 'armorDark');
    }
    // 前侧发光补给装卸坪 + 警示条
    this.slab(group, 'plate', [0.68, 0.04, 0.34], [0, 0.12, 0.22]);
    this.ring(group, light, 0.14, 0.15, 0, 0.22);
    this.decal(group, 'hazard', [0.56, 0.045], [0, 0.145, 0.38], [-Math.PI / 2, 0, 0]);
    this.pipe(group, 'copper', [-0.28, 0.26, 0.08], [-0.28, 0.26, 0.32], 0.022);
    // 屋顶旋转战术雷达（spin Y 0.85）
    const radar = new THREE.Group(); radar.position.set(0.22, 0.72, -0.14); group.add(radar);
    this.pipe(group, 'steel', [0.22, 0.48, -0.14], [0.22, 0.72, -0.14], 0.016);
    this.slab(radar, 'panelLight', [0.26, 0.08, 0.03], [0, 0.04, 0]);
    this.slab(radar, light, [0.18, 0.025, 0.038], [0, 0.04, 0]);
    this.registerRotation(radar, 'y', 0.85);
    this.part(group, 'octa', 'beaconRed', [0.05, 0.065, 0.05], [-0.28, 0.88, -0.14]);
  }

  // =========================================================================
  // BAY 08: 传送带原件 / 分流器 / 监测器 / 喷涂机
  // =========================================================================

  private conveyor(group: THREE.Group, light: Finish) {
    this.slab(group, 'armorDark', [0.53, 0.085, 0.89], [0, 0.16, 0]);
    this.slab(group, 'rubber', [0.46, 0.022, 0.86], [0, 0.205, 0]);
    for (const x of [-0.28, 0.28]) {
      this.slab(group, 'steel', [0.055, 0.10, 0.91], [x, 0.20, 0]);
      this.slab(group, 'copper', [0.059, 0.024, 0.81], [x, 0.258, 0]);
    }
    for (let i = 0; i < 8; i++) this.slab(group, 'steel', [0.44, 0.012, 0.03], [0, 0.22, -0.35 + i * 0.10]);
    this.slab(group, light, [0.15, 0.018, 0.045], [0, 0.231, 0.33]);
    for (const x of [-0.22, 0.22]) for (const z of [-0.33, 0.33]) this.slab(group, 'armorDark', [0.075, 0.15, 0.09], [x, 0.075, z]);
  }

  private splitter(group: THREE.Group, light: Finish, hull: Finish) {
    this.slab(group, 'armorDark', [0.50, 0.14, 0.50], [0, 0.18, 0]);
    for (const rotation of [0, Math.PI / 2, Math.PI, Math.PI * 1.5]) {
      const port = new THREE.Group(); port.rotation.y = rotation; group.add(port);
      for (const side of [-1, 1]) this.slab(port, hull, [0.06, 0.16, 0.24], [side * 0.23, 0.25, 0.31]);
      this.slab(port, 'amberTrim', [0.48, 0.05, 0.075], [0, 0.35, 0.40]);
    }
    this.part(group, 'oct', hull, [0.40, 0.14, 0.40], [0, 0.40, 0]);
    this.part(group, 'oct', 'armorDark', [0.26, 0.055, 0.26], [0, 0.49, 0]);
    this.ring(group, light, 0.135, 0.525);
    const vane = new THREE.Group(); vane.position.set(0, 0.535, 0); group.add(vane);
    this.slab(vane, 'steel', [0.05, 0.02, 0.22], [0, 0, 0]);
    this.slab(vane, 'steel', [0.22, 0.02, 0.05], [0, 0, 0]);
    this.registerRotation(vane, 'y', 1.6);
  }

  private trafficMonitor(group: THREE.Group, light: Finish, hull: Finish) {
    this.slab(group, 'armorDark', [0.16, 0.48, 0.16], [0, 0.36, 0]);
    this.box(group, hull, [0.64, 0.42, 0.18], [0, 0.74, 0]);
    this.slab(group, 'glass', [0.52, 0.30, 0.02], [0, 0.74, 0.10]);
    for (let i = 0; i < 5; i++) this.slab(group, light, [0.036, 0.05 + i * 0.036, 0.024], [-0.18 + i * 0.09, 0.67 + i * 0.018, 0.118]);
    this.part(group, 'cylinder', 'copper', [0.08, 0.14, 0.08], [0.24, 1.00, 0]);
    this.part(group, 'dome', light, [0.11, 0.09, 0.11], [0.24, 1.08, 0]);
  }

  private sprayCoater(group: THREE.Group, light: Finish, hull: Finish) {
    this.slab(group, 'armorDark', [0.91, 0.075, 0.42], [0, 0.17, 0]);
    for (const z of [-0.24, 0.24]) {
      this.slab(group, 'steel', [0.92, 0.065, 0.048], [0, 0.23, z]);
      this.slab(group, hull, [0.15, 0.52, 0.12], [0, 0.40, z]);
    }
    for (let i = 0; i < 7; i++) this.slab(group, 'steel', [0.025, 0.014, 0.40], [-0.36 + i * 0.12, 0.212, 0]);
    this.box(group, hull, [0.24, 0.14, 0.62], [0, 0.68, 0]);
    for (const z of [-0.14, 0, 0.14]) this.part(group, 'cone', 'copper', [0.055, 0.09, 0.055], [0, 0.56, z], [Math.PI, 0, 0]);
    this.tank(group, 0.24, -0.26, 0.12, 0.34, 0.10, 'glass');
    this.part(group, 'cylinder', 'chemGlow', [0.11, 0.24, 0.11], [0.24, 0.26, -0.26]);
    this.pipe(group, 'steel', [0.24, 0.44, -0.26], [0, 0.68, -0.22], 0.02);
    this.slab(group, light, [0.14, 0.035, 0.016], [0, 0.68, 0.315]);
  }

  /** 自动集装机（跨带液压堆叠龙门架 + 往复压块，告别 Kenney 油桶）。 */
  private automaticPiler(group: THREE.Group, light: Finish, hull: Finish) {
    this.slab(group, 'armorDark', [0.92, 0.06, 0.38], [0, 0.16, 0]);
    for (const z of [-0.26, 0.26]) {
      this.slab(group, 'armorDark', [0.40, 0.14, 0.12], [0, 0.12, z]);
      this.slab(group, hull, [0.22, 0.54, 0.12], [0, 0.42, z]);
      this.slab(group, 'amberTrim', [0.24, 0.055, 0.13], [0, 0.56, z]);
    }
    this.decal(group, 'hazard', [0.20, 0.045], [0, 0.20, 0.325]);
    this.decal(group, 'hazard', [0.20, 0.045], [0, 0.20, -0.325], [0, Math.PI, 0]);
    // 顶置液压龙门桥 + 状态灯带
    this.box(group, hull, [0.34, 0.16, 0.66], [0, 0.72, 0]);
    this.slab(group, 'armorDark', [0.26, 0.06, 0.56], [0, 0.83, 0]);
    this.slab(group, light, [0.20, 0.028, 0.02], [0, 0.72, 0.335]);
    this.slab(group, light, [0.20, 0.028, 0.02], [0, 0.72, -0.335]);
    // 往复升降液压集装压头（reciprocate Y）
    const press = new THREE.Group(); press.position.set(0, 0.50, 0); group.add(press);
    this.slab(press, 'steel', [0.24, 0.045, 0.34], [0, 0, 0]);
    this.slab(press, 'copper', [0.06, 0.16, 0.06], [0, 0.10, 0]);
    this.slab(press, 'amberTrim', [0.26, 0.024, 0.05], [0, -0.025, 0.16]);
    this.slab(press, 'amberTrim', [0.26, 0.024, 0.05], [0, -0.025, -0.16]);
    this.registerReciprocate(press, 'y', 0.065, 4.2, 0.5);
  }

  // =========================================================================
  // BAY 09: 原油精炼厂 / 化工厂 / 量子化工厂 / 分馏塔 / 微型粒子对撞机
  // =========================================================================

  /** 原油精炼厂（从 16k 面 GLB 毕业）：双非对称高耸分馏裂化塔 + 铜冷凝环 + 过桥栈道 + 航空信标！ */
  private oilRefinery(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.80, 0.12, 0.72], [0, 0.13, -0.02]);
    // 双非对称高耸分馏裂化塔（y = 1.50 与 1.16）
    for (const [x, h, r] of [[-0.20, 1.24, 0.15], [0.20, 0.90, 0.13]] as const) {
      this.part(group, 'cylinder', hull, [r * 2, h, r * 2], [x, 0.16 + h / 2, -0.08]);
      this.part(group, 'dome', 'panelLight', [r * 2, r * 0.9, r * 2], [x, 0.16 + h, -0.08]);
      for (let i = 0; i < 4; i++) {
        this.ring(group, i % 2 === 0 ? 'copper' : 'steel', r * 1.08, 0.28 + i * h * 0.22, x, -0.08);
      }
      // 检修竖梯与航空信标
      this.pipe(group, 'steel', [x + r + 0.02, 0.20, -0.08], [x + r + 0.02, 0.14 + h, -0.08], 0.009);
      this.pipe(group, 'steel', [x, 0.16 + h + r * 0.85, -0.08], [x, 0.16 + h + 0.18, -0.08], 0.016);
      this.part(group, 'octa', x < 0 ? 'beaconRed' : 'warning', [0.06, 0.075, 0.06], [x, 0.16 + h + 0.21, -0.08]);
    }
    // 高空连通栈道桥与卧式高压分离罐
    this.slab(group, 'armorDark', [0.44, 0.035, 0.12], [0, 0.82, -0.08]);
    this.pipe(group, 'copper', [-0.20, 0.96, -0.08], [0.20, 0.96, -0.08], 0.032);
    this.part(group, 'cylinder', 'armorDark', [0.22, 0.56, 0.22], [0, 0.28, 0.24], [0, 0, Math.PI / 2]);
    this.ring(group, 'amberTrim', 0.12, 0.28, -0.14, 0.24, 0, Math.PI / 2);
    this.pipe(group, 'copper', [-0.20, 0.28, -0.08], [-0.20, 0.28, 0.24], 0.028);
    this.pipe(group, 'steel', [0.20, 0.28, -0.08], [0.20, 0.28, 0.24], 0.028);
    this.slab(group, light, [0.16, 0.04, 0.02], [0, 0.30, 0.355]);
    this.decal(group, 'hazard', [0.26, 0.04], [0, 0.17, 0.355]);
  }

  /** 化工厂（从 Kenney 白仓库毕业）：钢构龙门内嵌双承压玻璃反应釜（翠绿发光试剂柱）+ 旋转搅拌器 + 空中管桥。 */
  private chemicalPlant(group: THREE.Group, light: Finish, hull: Finish) {
    this.slab(group, 'armorDark', [0.80, 0.16, 0.74], [0, 0.17, 0]);
    // 外骨骼重钢框与顶层空中栈道管架
    for (const x of [-0.34, 0.34]) for (const z of [-0.28, 0.28]) {
      this.slab(group, hull, [0.09, 0.78, 0.09], [x, 0.56, z]);
    }
    this.slab(group, 'armorDark', [0.76, 0.06, 0.64], [0, 0.92, 0]);
    // 双承压玻璃反应釜 + 翠绿发光化学液柱
    for (const x of [-0.18, 0.18]) {
      this.part(group, 'cylinder', 'glass', [0.28, 0.62, 0.28], [x, 0.56, -0.04]);
      this.part(group, 'cylinder', 'chemGlow', [0.18, 0.44, 0.18], [x, 0.52, -0.04]);
      this.part(group, 'dome', 'steel', [0.28, 0.14, 0.28], [x, 0.87, -0.04]);
      this.ring(group, 'copper', 0.155, 0.42, x, -0.04);
      this.ring(group, 'steel', 0.155, 0.70, x, -0.04);
    }
    // 顶部过桥管路与旋转中央搅拌涡轮（spin Y 1.8）
    this.pipe(group, 'copper', [-0.18, 1.02, -0.04], [0.18, 1.02, -0.04], 0.028);
    const agitator = new THREE.Group(); agitator.position.set(0, 1.04, -0.04); group.add(agitator);
    this.ring(agitator, 'chemGlow', 0.13, 0);
    this.slab(agitator, 'steel', [0.24, 0.025, 0.04], [0, 0.01, 0]);
    this.registerRotation(agitator, 'y', 1.8);
    // 前侧控制终端与警示条
    this.slab(group, 'armorDark', [0.32, 0.24, 0.14], [0, 0.28, 0.28]);
    this.slab(group, light, [0.20, 0.08, 0.02], [0, 0.32, 0.355]);
    this.decal(group, 'hazard', [0.28, 0.04], [0, 0.17, 0.355]);
  }

  /** 量子化工厂（从 Kenney 白仓库毕业）：黑曜石钛金三联斜置量子反应釜 + 反转量子催化光环！ */
  private quantumChemicalPlant(group: THREE.Group, light: Finish) {
    this.part(group, 'hex', 'armorDark', [0.84, 0.18, 0.84], [0, 0.18, 0]);
    this.part(group, 'hex', 'goldTrim', [0.72, 0.045, 0.72], [0, 0.29, 0]);
    // 三联放射状承压量子合成柱（交错紫青与翠绿发光核）
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3 - Math.PI / 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.part(group, 'cylinder', 'glass', [0.24, 0.68, 0.24], [ca * 0.25, 0.62, sa * 0.25]);
      this.part(group, 'cylinder', i === 0 ? 'quantumGlow' : 'chemGlow', [0.15, 0.52, 0.15], [ca * 0.25, 0.60, sa * 0.25]);
      this.part(group, 'dome', 'armorDark', [0.25, 0.13, 0.25], [ca * 0.25, 0.96, sa * 0.25]);
      this.ring(group, 'goldTrim', 0.135, 0.74, ca * 0.25, sa * 0.25);
      this.pipe(group, 'steel', [ca * 0.25, 1.04, sa * 0.25], [0, 1.24, 0], 0.020);
    }
    // 中央催化尖塔 + 反转量子催化环
    this.part(group, 'hex', 'armorDark', [0.24, 0.96, 0.24], [0, 0.78, 0]);
    this.part(group, 'octa', 'quantumGlow', [0.14, 0.18, 0.14], [0, 1.30, 0]);
    const halo = new THREE.Group(); halo.position.set(0, 0.88, 0); group.add(halo);
    this.ring(halo, 'quantumGlow', 0.34, 0);
    this.ring(halo, light, 0.28, 0.12);
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      this.slab(halo, 'goldTrim', [0.05, 0.08, 0.07], [Math.cos(a) * 0.34, 0, Math.sin(a) * 0.34], [0, -a, 0]);
    }
    this.registerRotation(halo, 'y', -1.65);
  }

  /** 分馏塔：重装暗钛离心主筒 + 高速旋转发光磁悬浮离心环 + 双进出加速管。 */
  private fractionator(group: THREE.Group, light: Finish, hull: Finish) {
    this.tank(group, -0.14, -0.08, 0.12, 0.74, 0.20, hull);
    this.tank(group, 0.26, -0.08, 0.12, 0.46, 0.11, 'armorDark');
    for (const y of [0.30, 0.46, 0.62, 0.76]) this.ring(group, 'copper', 0.215, y, -0.14, -0.08);
    this.pipe(group, 'steel', [-0.42, 0.24, 0], [-0.14, 0.24, -0.08], 0.042);
    this.pipe(group, 'steel', [-0.14, 0.76, -0.08], [0.26, 0.76, -0.08], 0.032);
    this.pipe(group, 'copper', [0.26, 0.26, -0.08], [0.44, 0.26, 0], 0.040);
    this.slab(group, 'armorDark', [0.22, 0.28, 0.14], [0.16, 0.28, 0.24]);
    this.slab(group, light, [0.14, 0.10, 0.02], [0.16, 0.32, 0.315]);
    // 高速旋转离心光环（spin Y 3.2）
    const centrifuge = new THREE.Group(); centrifuge.position.set(-0.14, 0.98, -0.08); group.add(centrifuge);
    this.ring(centrifuge, light, 0.20, 0);
    this.slab(centrifuge, 'steel', [0.38, 0.026, 0.042], [0, 0, 0]);
    this.slab(centrifuge, 'cobaltTrim', [0.042, 0.026, 0.38], [0, 0, 0]);
    this.registerRotation(centrifuge, 'y', 3.2);
  }

  /** 微型粒子对撞机（5×5）：八角超导加速主环 + 8 组电磁制冷舱 + 高速反转等离子束环 + 中央对撞穹室！ */
  private particleCollider(group: THREE.Group, light: Finish, hull: Finish) {
    this.ring(group, 'armorDark', 0.37, 0.28);
    this.ring(group, 'steel', 0.36, 0.36);
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4, x = Math.cos(a) * 0.36, z = Math.sin(a) * 0.36;
      this.slab(group, i % 2 === 0 ? hull : 'cobaltTrim', [0.14, 0.22, 0.14], [x, 0.36, z], [0, -a, 0]);
      this.slab(group, 'copper', [0.08, 0.03, 0.16], [x, 0.49, z], [0, -a, 0]);
    }
    // 高速旋转等离子加速环（spin Y 2.3）
    const plasmaRing = new THREE.Group(); plasmaRing.position.y = 0.42; group.add(plasmaRing);
    this.ring(plasmaRing, light, 0.32, 0);
    this.ring(plasmaRing, 'quantumGlow', 0.26, 0.04);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2;
      this.part(plasmaRing, 'octa', light, [0.07, 0.07, 0.07], [Math.cos(a) * 0.32, 0, Math.sin(a) * 0.32]);
    }
    this.registerRotation(plasmaRing, 'y', 2.3);
    // 中央对撞约束室
    this.part(group, 'oct', 'armorDark', [0.30, 0.26, 0.30], [0, 0.28, 0]);
    this.part(group, 'dome', 'glass', [0.28, 0.22, 0.28], [0, 0.41, 0]);
    this.part(group, 'octa', 'quantumGlow', [0.14, 0.14, 0.14], [0, 0.48, 0]);
    for (const side of [-1, 1]) {
      this.slab(group, hull, [0.20, 0.26, 0.24], [side * 0.32, 0.25, -0.32]);
      this.vents(group, side * 0.32, 0.39, -0.32, 3);
      this.pipe(group, 'steel', [side * 0.32, 0.26, -0.32], [side * 0.12, 0.26, 0], 0.024);
    }
  }

  // =========================================================================
  // BAY 10: 战场分析基站 (HQ) / 兵营 / 兜底炮塔与通用工业舱
  // =========================================================================

  /** 战场分析基站（5×5）：深钛岩六角指挥堡垒 + 玻璃雷达穹顶 + 双侧维修翼 + 旋转战术雷达碟。 */
  private headquarters(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'hex', 'armorDark', [0.86, 0.24, 0.82], [0, 0.22, 0]);
    this.part(group, 'hex', 'steel', [0.82, 0.05, 0.78], [0, 0.36, 0]);
    this.part(group, 'hex', hull, [0.76, 0.14, 0.72], [0, 0.45, 0]);
    this.part(group, 'hex', 'plate', [0.62, 0.03, 0.58], [0, 0.53, 0]);
    for (const x of [-0.13, 0.13]) this.decal(group, 'hazard', [0.06, 0.16], [x, 0.21, 0.405], [-0.26, 0, 0]);
    // 中央指挥穹顶 + 放射状钛肋
    this.part(group, 'cylinder', 'glass', [0.44, 0.24, 0.44], [0, 0.65, -0.04]);
    this.ring(group, 'steel', 0.24, 0.58, 0, -0.04);
    this.part(group, 'dome', hull, [0.50, 0.28, 0.50], [0, 0.77, -0.04]);
    this.ring(group, light, 0.23, 0.75, 0, -0.04);
    for (let i = 0; i < 6; i++) {
      const a = i * Math.PI / 3;
      this.pipe(group, 'steel', [Math.cos(a) * 0.23, 0.78, Math.sin(a) * 0.23 - 0.04], [Math.cos(a) * 0.05, 0.92, Math.sin(a) * 0.05 - 0.04], 0.009);
    }
    this.part(group, 'oct', 'armorDark', [0.12, 0.06, 0.12], [0, 0.92, -0.04]);
    this.ring(group, 'goldTrim', 0.065, 0.955, 0, -0.04);
    // 双侧无人机维修与分析翼
    for (const x of [-0.30, 0.30]) {
      this.slab(group, hull, [0.18, 0.28, 0.48], [x, 0.37, 0.02]);
      this.slab(group, 'cobaltTrim', [0.19, 0.04, 0.49], [x, 0.52, 0.02]);
      this.vents(group, x, 0.54, -0.04, 4);
      this.slab(group, light, [0.024, 0.12, 0.024], [x + Math.sign(x) * 0.095, 0.40, 0.24]);
    }
    // 正面装甲入口
    this.slab(group, 'armorDark', [0.26, 0.22, 0.10], [0, 0.28, 0.36]);
    this.slab(group, light, [0.20, 0.025, 0.03], [0, 0.41, 0.418]);
    // 通讯主桅与航空红标
    this.pipe(group, 'steel', [0.22, 0.52, -0.24], [0.22, 1.24, -0.24], 0.014);
    this.slab(group, 'steel', [0.22, 0.025, 0.025], [0.22, 1.06, -0.24]);
    this.part(group, 'octa', 'beaconRed', [0.06, 0.08, 0.06], [0.22, 1.28, -0.24]);
    // 旋转战术雷达碟（spin Y 0.68）
    const radar = new THREE.Group(); radar.position.set(-0.22, 0.98, -0.24); group.add(radar);
    this.pipe(group, 'steel', [-0.22, 0.52, -0.24], [-0.22, 0.98, -0.24], 0.014);
    this.part(radar, 'cone', 'panelLight', [0.22, 0.08, 0.22], [0, 0.02, 0], [Math.PI * 0.24, 0, 0]);
    this.slab(radar, light, [0.036, 0.036, 0.036], [0, 0.07, 0.03]);
    this.registerRotation(radar, 'y', 0.68);
  }

  /** 兵营（从 Kenney 白房子毕业）：硬科幻装甲驻军堡垒 + 倾角防爆门 + 旋转警戒传感塔。 */
  private barracks(group: THREE.Group, light: Finish, hull: Finish) {
    this.box(group, hull, [0.78, 0.36, 0.62], [0, 0.29, -0.02]);
    this.slab(group, 'armorDark', [0.82, 0.08, 0.66], [0, 0.50, -0.02]);
    this.slab(group, 'cobaltTrim', [0.74, 0.055, 0.04], [0, 0.44, 0.30]);
    // 正面装甲出兵闸门 + 发光门楣
    this.slab(group, 'armorDark', [0.34, 0.28, 0.10], [0, 0.26, 0.32]);
    this.slab(group, light, [0.28, 0.028, 0.024], [0, 0.41, 0.375]);
    for (const x of [-0.22, 0.22]) this.decal(group, 'hazard', [0.045, 0.20], [x, 0.26, 0.32]);
    // 顶部通风栅格 + 双通讯天线 + 旋转警戒雷达
    this.vents(group, -0.18, 0.55, -0.04, 4);
    this.pipe(group, 'steel', [0.26, 0.54, -0.22], [0.26, 0.92, -0.22], 0.012);
    this.part(group, 'octa', light, [0.05, 0.065, 0.05], [0.26, 0.94, -0.22]);
    const sensor = new THREE.Group(); sensor.position.set(0.16, 0.64, 0.06); group.add(sensor);
    this.slab(sensor, 'armorDark', [0.20, 0.07, 0.08], [0, 0, 0]);
    this.slab(sensor, light, [0.06, 0.03, 0.09], [0.06, 0, 0]);
    this.registerRotation(sensor, 'y', 0.9);
  }

  // =========================================================================
  // BAY 10B: 七型可转向防卫炮塔（均含 `turret-base` + 同轴朝 +Z 的 `turret-barrel`）
  // =========================================================================

  /** 炮塔共用底座骨架工厂：返回静态 `turret-base` 与可由场景转向的同轴 `turret-barrel`。 */
  private turretShell(group: THREE.Group, pivotY: number): { base: THREE.Group; barrel: THREE.Group } {
    const base = new THREE.Group();
    base.name = 'turret-base';
    group.add(base);
    const barrel = new THREE.Group();
    barrel.name = 'turret-barrel';
    barrel.position.set(0, pivotY, 0);
    group.add(barrel);
    this.registerRotation(barrel, 'y', 0);
    return { base, barrel };
  }

  /** 高斯机枪塔（Tier 1 速射动能双联转管炮，琥珀弹鼓 + 散热孔套管）。 */
  private gaussTurret(group: THREE.Group, light: Finish, hull: Finish) {
    const { base, barrel } = this.turretShell(group, 0.44);
    this.part(base, 'oct', 'armorDark', [0.76, 0.16, 0.76], [0, 0.17, 0]);
    this.part(base, 'oct', 'plate', [0.68, 0.04, 0.68], [0, 0.265, 0]);
    this.part(base, 'cylinder', 'steel', [0.44, 0.14, 0.44], [0, 0.34, 0]);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(base, 'amberTrim', [0.10, 0.16, 0.18], [Math.cos(a) * 0.33, 0.18, Math.sin(a) * 0.33], [0, -a, 0]);
    }
    this.decal(base, 'hazard', [0.32, 0.045], [0, 0.17, 0.39]);
    // 旋转装甲炮室 + 顶部弹鼓 + 双联高斯导轨炮管（朝 +Z）
    this.box(barrel, hull, [0.46, 0.24, 0.44], [0, 0.08, -0.04]);
    this.slab(barrel, 'armorDark', [0.50, 0.06, 0.46], [0, 0.22, -0.04]);
    this.slab(barrel, 'amberTrim', [0.38, 0.16, 0.14], [0, 0.08, -0.30]);
    this.part(barrel, 'cylinder', 'amberTrim', [0.22, 0.18, 0.22], [0, 0.30, -0.10], [0, 0, Math.PI / 2]);
    this.slab(barrel, 'glass', [0.10, 0.08, 0.05], [-0.19, 0.22, 0.16]);
    this.slab(barrel, light, [0.06, 0.04, 0.025], [-0.19, 0.22, 0.195]);
    this.slab(barrel, light, [0.16, 0.03, 0.025], [0, 0.16, -0.375]);
    for (const x of [-0.11, 0.11]) {
      this.slab(barrel, 'armorDark', [0.10, 0.12, 0.26], [x, 0.09, 0.24]);
      this.pipe(barrel, 'steel', [x, 0.10, 0.16], [x, 0.10, 0.58], 0.036);
      this.slab(barrel, 'copper', [0.085, 0.085, 0.06], [x, 0.10, 0.36]);
      this.slab(barrel, 'armorDark', [0.085, 0.085, 0.08], [x, 0.10, 0.56]);
    }
  }

  /** 激光塔（Tier 2 聚能晶体光学炮，钴蓝散热鳍 + 铜电容 + 发光准直镜腔）。 */
  private laserTurret(group: THREE.Group, light: Finish, hull: Finish) {
    const { base, barrel } = this.turretShell(group, 0.48);
    this.part(base, 'hex', 'armorDark', [0.74, 0.18, 0.74], [0, 0.18, 0]);
    this.part(base, 'hex', hull, [0.58, 0.16, 0.58], [0, 0.34, 0]);
    this.ring(base, 'cobaltTrim', 0.27, 0.27);
    this.ring(base, light, 0.23, 0.42);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(base, 'copper', [0.055, 0.22, 0.14], [Math.cos(a) * 0.30, 0.26, Math.sin(a) * 0.30], [0, -a, 0]);
    }
    // 旋转光学聚能发射头（朝 +Z）
    this.box(barrel, hull, [0.42, 0.24, 0.46], [0, 0.10, -0.02]);
    this.slab(barrel, 'cobaltTrim', [0.46, 0.06, 0.44], [0, 0.24, -0.04]);
    for (const x of [-0.25, 0.25]) {
      this.part(barrel, 'cylinder', 'copper', [0.12, 0.38, 0.12], [x, 0.10, -0.02], [Math.PI / 2, 0, 0]);
      this.slab(barrel, light, [0.025, 0.035, 0.30], [x + Math.sign(x) * 0.062, 0.10, -0.02]);
    }
    // 中央激光准直筒 + 发光水晶聚焦镜
    this.part(barrel, 'oct', 'armorDark', [0.22, 0.38, 0.22], [0, 0.11, 0.32], [Math.PI / 2, 0, 0]);
    this.ring(barrel, 'steel', 0.12, 0.11, 0, 0.46, 0, 0);
    this.part(barrel, 'cylinder', light, [0.11, 0.22, 0.11], [0, 0.11, 0.38], [Math.PI / 2, 0, 0]);
    this.part(barrel, 'dome', 'glass', [0.15, 0.10, 0.15], [0, 0.11, 0.49], [Math.PI / 2, 0, 0]);
    // 顶置测距棱镜
    this.slab(barrel, 'armorDark', [0.12, 0.09, 0.20], [0, 0.31, 0.04]);
    this.slab(barrel, light, [0.08, 0.04, 0.025], [0, 0.31, 0.15]);
  }

  /** 导弹防御塔（Tier 2 六联装仰角战术导弹匣 + 鲜明红/琥珀导引头 + 顶部搜索雷达条）。 */
  private missileTurret(group: THREE.Group, light: Finish, hull: Finish) {
    const { base, barrel } = this.turretShell(group, 0.44);
    this.box(base, 'armorDark', [0.76, 0.18, 0.76], [0, 0.18, 0]);
    this.part(base, 'oct', hull, [0.58, 0.14, 0.58], [0, 0.33, 0]);
    for (const x of [-0.34, 0.34]) this.slab(base, 'amberTrim', [0.08, 0.18, 0.50], [x, 0.19, 0]);
    this.decal(base, 'hazard', [0.42, 0.05], [0, 0.18, 0.39]);
    // 旋转双耳装甲托架 + 仰角 6 联装导弹箱（朝 +Z 上扬）
    for (const x of [-0.26, 0.26]) {
      this.slab(barrel, hull, [0.09, 0.30, 0.36], [x, 0.16, -0.02]);
      this.slab(barrel, 'amberTrim', [0.10, 0.05, 0.38], [x, 0.31, -0.02]);
    }
    const pod = new THREE.Group();
    pod.position.set(0, 0.24, 0.02);
    pod.rotation.x = -0.28;
    barrel.add(pod);
    this.box(pod, 'armorDark', [0.46, 0.30, 0.48], [0, 0, 0]);
    this.slab(pod, hull, [0.48, 0.05, 0.44], [0, 0.16, -0.01]);
    this.slab(pod, 'steel', [0.40, 0.22, 0.04], [0, 0, -0.24]);
    // 3×2 导弹发射管与高亮导引弹头
    for (const row of [-0.065, 0.065]) {
      for (const col of [-0.13, 0, 0.13]) {
        this.part(pod, 'cylinder', 'steel', [0.088, 0.08, 0.088], [col, row, 0.22], [Math.PI / 2, 0, 0]);
        this.part(pod, 'cone', row > 0 ? 'beaconRed' : 'warning', [0.068, 0.09, 0.068], [col, row, 0.27], [Math.PI / 2, 0, 0]);
      }
    }
    // 顶置火控搜索雷达横梁
    this.pipe(barrel, 'steel', [0, 0.38, -0.14], [0, 0.52, -0.14], 0.018);
    this.slab(barrel, 'panelLight', [0.34, 0.06, 0.035], [0, 0.54, -0.14]);
    this.slab(barrel, light, [0.24, 0.025, 0.042], [0, 0.54, -0.14]);
  }

  /** 等离子塔（Tier 2.5 双轨磁约束等离子炮，上下超导导轨 + 铜加速环 + 发光电浆腔）。 */
  private plasmaTurret(group: THREE.Group, light: Finish, hull: Finish) {
    const { base, barrel } = this.turretShell(group, 0.48);
    this.part(base, 'oct', 'armorDark', [0.78, 0.20, 0.78], [0, 0.19, 0]);
    this.part(base, 'oct', hull, [0.62, 0.16, 0.62], [0, 0.36, 0]);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(base, 'cobaltTrim', [0.12, 0.24, 0.20], [Math.cos(a) * 0.34, 0.23, Math.sin(a) * 0.34], [0, -a, 0]);
      this.slab(base, light, [0.03, 0.16, 0.04], [Math.cos(a) * 0.41, 0.23, Math.sin(a) * 0.41], [0, -a, 0]);
    }
    // 旋转磁约束电浆炮身（朝 +Z）
    this.box(barrel, hull, [0.46, 0.28, 0.46], [0, 0.12, -0.06]);
    for (const x of [-0.27, 0.27]) {
      this.slab(barrel, 'armorDark', [0.08, 0.22, 0.42], [x, 0.13, -0.02]);
      this.slab(barrel, 'cobaltTrim', [0.09, 0.055, 0.38], [x, 0.24, -0.02]);
    }
    // 上下磁轨 + 双铜感应环 + 中央高压电浆芯
    this.slab(barrel, 'steel', [0.15, 0.055, 0.48], [0, 0.22, 0.32]);
    this.slab(barrel, 'steel', [0.15, 0.055, 0.48], [0, 0.04, 0.32]);
    this.part(barrel, 'cylinder', light, [0.085, 0.44, 0.085], [0, 0.13, 0.30], [Math.PI / 2, 0, 0]);
    for (const z of [0.24, 0.44]) {
      this.ring(barrel, 'copper', 0.13, 0.13, 0, z, 0, 0);
    }
    this.slab(barrel, 'armorDark', [0.18, 0.08, 0.10], [0, 0.29, -0.06]);
    this.slab(barrel, light, [0.14, 0.03, 0.025], [0, 0.16, -0.30]);
  }

  /** 磁化等离子炮（Tier 3 重型超导磁轨等离子要塞炮：更高大、鎏金重甲 + 量子紫青双核加速环）。 */
  private srPlasmaTurret(group: THREE.Group, light: Finish, hull: Finish) {
    const { base, barrel } = this.turretShell(group, 0.56);
    this.part(base, 'oct', 'armorDark', [0.88, 0.24, 0.88], [0, 0.21, 0]);
    this.part(base, 'oct', hull, [0.72, 0.20, 0.72], [0, 0.41, 0]);
    this.ring(base, 'goldTrim', 0.36, 0.33);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(base, 'goldTrim', [0.14, 0.30, 0.24], [Math.cos(a) * 0.38, 0.26, Math.sin(a) * 0.38], [0, -a, 0]);
      this.slab(base, 'quantumGlow', [0.036, 0.20, 0.04], [Math.cos(a) * 0.46, 0.26, Math.sin(a) * 0.46], [0, -a, 0]);
    }
    // 重型两段式超导磁化等离子炮体（朝 +Z，明显高于/长于标准等离子塔）
    this.box(barrel, 'armorDark', [0.54, 0.34, 0.54], [0, 0.16, -0.08]);
    this.slab(barrel, 'goldTrim', [0.22, 0.08, 0.50], [0, 0.36, -0.06]);
    for (const x of [-0.32, 0.32]) {
      this.slab(barrel, hull, [0.12, 0.28, 0.48], [x, 0.16, -0.04]);
      this.slab(barrel, 'goldTrim', [0.13, 0.05, 0.46], [x, 0.31, -0.04]);
      this.slab(barrel, 'quantumGlow', [0.028, 0.04, 0.36], [x + Math.sign(x) * 0.065, 0.16, -0.02]);
    }
    // 延长双轨磁约束加速管 + 三重铜/金电磁加速环 + 双色高能芯
    for (const y of [0.27, 0.07]) {
      this.slab(barrel, 'steel', [0.18, 0.06, 0.62], [0, y, 0.38]);
      this.slab(barrel, 'goldTrim', [0.19, 0.024, 0.14], [0, y, 0.64]);
    }
    this.part(barrel, 'cylinder', 'quantumGlow', [0.11, 0.54, 0.11], [0, 0.17, 0.34], [Math.PI / 2, 0, 0]);
    this.part(barrel, 'cylinder', light, [0.065, 0.62, 0.065], [0, 0.17, 0.38], [Math.PI / 2, 0, 0]);
    for (const [z, finish] of [[0.22, 'goldTrim'], [0.40, 'copper'], [0.56, 'goldTrim']] as const) {
      this.ring(barrel, finish, 0.155, 0.17, 0, z, 0, 0);
    }
    this.part(barrel, 'octa', 'quantumGlow', [0.12, 0.12, 0.12], [0, 0.44, -0.14]);
  }

  /** 防空炮（Tier 2 高仰角四联装对空速射炮 + 侧挂搜索雷达碟 + 双侧圆弹鼓）。 */
  private antiAirTurret(group: THREE.Group, light: Finish, hull: Finish) {
    const { base, barrel } = this.turretShell(group, 0.50);
    this.part(base, 'cylinder', 'armorDark', [0.70, 0.22, 0.70], [0, 0.20, 0]);
    this.part(base, 'cylinder', hull, [0.54, 0.18, 0.54], [0, 0.39, 0]);
    this.ring(base, 'steel', 0.28, 0.47);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2;
      this.slab(base, 'amberTrim', [0.09, 0.20, 0.16], [Math.cos(a) * 0.34, 0.20, Math.sin(a) * 0.34], [0, -a, 0]);
    }
    // 旋转高射炮座 + 2×2 四联装高仰角防空炮管（朝 +Z 仰角 34°）
    this.box(barrel, hull, [0.44, 0.24, 0.40], [0, 0.10, -0.02]);
    for (const x of [-0.26, 0.26]) {
      this.part(barrel, 'cylinder', 'amberTrim', [0.22, 0.10, 0.22], [x, 0.14, -0.02], [0, 0, Math.PI / 2]);
    }
    const flak = new THREE.Group();
    flak.position.set(0, 0.18, 0.04);
    flak.rotation.x = -0.56;
    barrel.add(flak);
    this.slab(flak, 'armorDark', [0.34, 0.20, 0.24], [0, 0, 0.06]);
    for (const x of [-0.11, 0.11]) {
      for (const y of [-0.055, 0.055]) {
        this.pipe(flak, 'steel', [x, y, 0.08], [x, y, 0.56], 0.024);
        this.slab(flak, 'armorDark', [0.055, 0.055, 0.06], [x, y, 0.54]);
      }
    }
    // 左侧对空追踪雷达碟（宽口朝前上方 +Z/+Y）
    this.pipe(barrel, 'steel', [-0.24, 0.24, -0.10], [-0.24, 0.46, -0.10], 0.016);
    this.part(barrel, 'cone', 'panelLight', [0.24, 0.09, 0.24], [-0.24, 0.50, -0.06], [-Math.PI * 0.65, 0, 0]);
    this.slab(barrel, light, [0.045, 0.045, 0.045], [-0.24, 0.54, 0.02]);
  }

  /** 聚爆加农炮（Tier 3 重装大口径磁爆迫击要塞炮，鎏金护盾 + 恒星核心磁环）。 */
  private implosionCannon(group: THREE.Group, light: Finish, hull: Finish) {
    const { base, barrel } = this.turretShell(group, 0.48);
    this.part(base, 'oct', 'armorDark', [0.84, 0.22, 0.84], [0, 0.20, 0]);
    this.part(base, 'oct', hull, [0.66, 0.16, 0.66], [0, 0.38, 0]);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(base, 'goldTrim', [0.14, 0.24, 0.20], [Math.cos(a) * 0.36, 0.22, Math.sin(a) * 0.36], [0, -a, 0]);
    }
    this.box(barrel, hull, [0.50, 0.30, 0.48], [0, 0.14, -0.06]);
    this.slab(barrel, 'goldTrim', [0.52, 0.06, 0.44], [0, 0.30, -0.06]);
    const mortar = new THREE.Group();
    mortar.position.set(0, 0.18, 0.04);
    mortar.rotation.x = -0.42;
    barrel.add(mortar);
    this.part(mortar, 'oct', 'armorDark', [0.26, 0.56, 0.26], [0, 0, 0.24], [Math.PI / 2, 0, 0]);
    for (const z of [0.18, 0.38]) this.ring(mortar, 'copper', 0.155, 0, 0, z, 0, 0);
    this.ring(mortar, 'starCore', 0.14, 0, 0, 0.50, 0, 0);
    for (const x of [-0.16, 0.16]) this.pipe(mortar, 'steel', [x, -0.06, 0.02], [x, -0.06, 0.34], 0.024);
    this.slab(barrel, light, [0.16, 0.04, 0.025], [0, 0.16, -0.31]);
  }

  // =========================================================================
  // BAY 11: 巨构地标与空间设施（射线接收站 / 机场 / 战车厂 / 发射井 / 弹射器 / 护盾 / 信号塔）
  // =========================================================================

  /** 射线接收站（5×5，告别 20k 面 GLB）：八角聚能基座 + 宽幅阶梯光子抛物碟 + 三脚焦点尖塔与旋转聚能环！ */
  private rayReceiver(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.88, 0.22, 0.88], [0, 0.20, 0]);
    this.part(group, 'oct', hull, [0.76, 0.16, 0.76], [0, 0.38, 0]);
    this.ring(group, 'goldTrim', 0.40, 0.30);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(group, 'cobaltTrim', [0.14, 0.30, 0.22], [Math.cos(a) * 0.38, 0.26, Math.sin(a) * 0.38], [0, -a, 0]);
      this.slab(group, light, [0.036, 0.20, 0.036], [Math.cos(a) * 0.45, 0.26, Math.sin(a) * 0.45], [0, -a, 0]);
    }
    // 宽幅戴森光子接收抛物盘（太阳能晶格层 + 双同心集能环 + 放射肋）
    this.part(group, 'oct', 'armorDark', [0.84, 0.12, 0.84], [0, 0.52, 0]);
    this.part(group, 'oct', 'solarCell', [0.76, 0.05, 0.76], [0, 0.60, 0]);
    this.ring(group, 'goldTrim', 0.39, 0.64);
    this.ring(group, 'steel', 0.24, 0.66);
    for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4;
      this.pipe(group, 'steel', [Math.cos(a) * 0.12, 0.62, Math.sin(a) * 0.12], [Math.cos(a) * 0.40, 0.70, Math.sin(a) * 0.40], 0.015);
    }
    // 三脚支撑波导尖塔 + 悬停发光戴森光子核 + 旋转集能环
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3 - Math.PI / 2;
      this.pipe(group, 'steel', [Math.cos(a) * 0.32, 0.64, Math.sin(a) * 0.32], [Math.cos(a) * 0.08, 1.38, Math.sin(a) * 0.08], 0.022);
      this.pipe(group, 'copper', [Math.cos(a) * 0.22, 0.62, Math.sin(a) * 0.22], [Math.cos(a) * 0.06, 1.18, Math.sin(a) * 0.06], 0.014);
    }
    this.part(group, 'cylinder', 'armorDark', [0.16, 0.46, 0.16], [0, 0.86, 0]);
    this.part(group, 'octa', 'starCore', [0.18, 0.24, 0.18], [0, 1.32, 0]);
    this.part(group, 'oct', 'goldTrim', [0.16, 0.08, 0.16], [0, 1.50, 0]);
    const collector = new THREE.Group();
    collector.position.set(0, 1.24, 0);
    group.add(collector);
    this.ring(collector, light, 0.24, 0);
    this.ring(collector, 'goldTrim', 0.28, -0.06);
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      this.slab(collector, 'cobaltTrim', [0.05, 0.10, 0.08], [Math.cos(a) * 0.28, -0.03, Math.sin(a) * 0.28], [0, -a, 0]);
    }
    this.registerRotation(collector, 'y', 0.95);
  }

  /** 机场（5×5，告别 20k 面 GLB）：装甲双跑道甲板 + 引导灯列 + 双机库 + 带旋转空管雷达的控制塔！ */
  private airfield(group: THREE.Group, light: Finish, hull: Finish) {
    // 宽幅装甲飞行甲板与双跑道标线
    this.slab(group, 'armorDark', [0.88, 0.08, 0.86], [0, 0.13, 0]);
    for (const x of [0.02, 0.28]) {
      this.slab(group, 'plate', [0.20, 0.022, 0.80], [x, 0.18, 0]);
      this.decal(group, 'hazard', [0.16, 0.05], [x, 0.195, 0.36], [-Math.PI / 2, 0, 0]);
      this.slab(group, 'amberTrim', [0.018, 0.018, 0.62], [x, 0.192, -0.02]);
      // 跑道尾焰偏流板
      this.slab(group, 'steel', [0.16, 0.09, 0.03], [x, 0.22, -0.34], [0.42, 0, 0]);
      for (const z of [-0.24, 0, 0.24]) {
        this.slab(group, light, [0.016, 0.02, 0.04], [x - 0.105, 0.195, z]);
        this.slab(group, light, [0.016, 0.02, 0.04], [x + 0.105, 0.195, z]);
      }
    }
    // 西侧双联装甲无人机机库
    for (const z of [-0.20, 0.20]) {
      this.box(group, hull, [0.30, 0.26, 0.32], [-0.28, 0.28, z]);
      this.slab(group, 'cobaltTrim', [0.32, 0.05, 0.34], [-0.28, 0.43, z]);
      this.slab(group, 'armorDark', [0.05, 0.18, 0.22], [-0.125, 0.25, z]);
      this.slab(group, light, [0.024, 0.025, 0.20], [-0.118, 0.36, z]);
    }
    this.vents(group, -0.28, 0.46, 0, 4);
    // 东北角空管指挥塔 + 环景玻璃窗 + 旋转空管雷达
    this.slab(group, 'armorDark', [0.20, 0.56, 0.20], [-0.28, 0.72, -0.26]);
    this.box(group, hull, [0.26, 0.14, 0.26], [-0.28, 0.88, -0.26]);
    this.slab(group, 'glass', [0.27, 0.10, 0.27], [-0.28, 0.99, -0.26]);
    this.slab(group, 'cobaltTrim', [0.28, 0.05, 0.28], [-0.28, 1.07, -0.26]);
    this.part(group, 'octa', 'beaconRed', [0.05, 0.065, 0.05], [-0.36, 1.16, -0.32]);
    const atc = new THREE.Group();
    atc.position.set(-0.24, 1.15, -0.22);
    group.add(atc);
    this.slab(atc, 'panelLight', [0.24, 0.06, 0.035], [0, 0, 0]);
    this.slab(atc, light, [0.16, 0.022, 0.042], [0, 0, 0]);
    this.registerRotation(atc, 'y', 1.35);
  }

  /** 战车工厂（5×5，告别 7.2k 面 GLB）：重型装甲总装厂房 + 双出车巨闸 + 往复跨坪龙门吊！ */
  private vehicleFactory(group: THREE.Group, light: Finish, hull: Finish) {
    // 主总装重甲厂房
    this.box(group, hull, [0.84, 0.44, 0.54], [0, 0.32, -0.14]);
    this.slab(group, 'armorDark', [0.88, 0.10, 0.58], [0, 0.58, -0.14]);
    for (const x of [-0.34, 0, 0.34]) {
      this.slab(group, 'amberTrim', [0.07, 0.46, 0.58], [x, 0.36, -0.14]);
    }
    this.vents(group, -0.18, 0.65, -0.14, 4);
    this.vents(group, 0.18, 0.65, -0.14, 4);
    // 顶部排烟洗气双烟囱
    for (const x of [-0.28, -0.14]) {
      this.part(group, 'cylinder', 'armorDark', [0.10, 0.42, 0.10], [x, 0.82, -0.28]);
      this.ring(group, 'amberTrim', 0.058, 0.98, x, -0.28);
    }
    // 双联重装出车闸门 + 发光门楣 + 警示地坪
    for (const x of [-0.20, 0.20]) {
      this.slab(group, 'armorDark', [0.28, 0.30, 0.08], [x, 0.27, 0.14]);
      this.slab(group, light, [0.24, 0.032, 0.03], [x, 0.44, 0.18]);
      this.decal(group, 'hazard', [0.26, 0.045], [x, 0.13, 0.39], [-Math.PI / 2, 0, 0]);
    }
    this.slab(group, 'plate', [0.76, 0.04, 0.28], [0, 0.11, 0.28]);
    // 前坪跨距龙门吊轨 + 往复吊装小车
    for (const x of [-0.38, 0.38]) {
      this.slab(group, 'steel', [0.05, 0.52, 0.06], [x, 0.36, 0.38]);
      this.pipe(group, 'steel', [x, 0.62, 0.12], [x, 0.62, 0.38], 0.022);
    }
    this.slab(group, 'amberTrim', [0.80, 0.06, 0.08], [0, 0.62, 0.28]);
    const trolley = new THREE.Group();
    trolley.position.set(0, 0.54, 0.28);
    group.add(trolley);
    this.slab(trolley, 'armorDark', [0.16, 0.10, 0.12], [0, 0, 0]);
    this.slab(trolley, 'warning', [0.05, 0.04, 0.13], [0, 0.06, 0]);
    this.pipe(trolley, 'steel', [0, -0.04, 0], [0, -0.18, 0], 0.014);
    this.slab(trolley, 'copper', [0.10, 0.04, 0.06], [0, -0.19, 0]);
    this.registerReciprocate(trolley, 'x', 0.22, 1.4, 0.3);
  }

  /** 垂直发射井（5×5）：重型八角抗爆掩体 + 双排焰沟 + 井中待发戴森运载火箭 + 双脐带塔！ */
  private verticalLaunchingSilo(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.88, 0.26, 0.88], [0, 0.22, 0]);
    this.part(group, 'oct', hull, [0.78, 0.16, 0.78], [0, 0.41, 0]);
    this.ring(group, 'amberTrim', 0.34, 0.50);
    // 双侧导焰排烟沟 + 警示标线
    for (const side of [-1, 1]) {
      this.slab(group, 'armorDark', [0.24, 0.16, 0.18], [0, 0.18, side * 0.40]);
      this.slab(group, 'steel', [0.20, 0.08, 0.04], [0, 0.18, side * 0.48]);
      this.decal(group, 'hazard', [0.24, 0.05], [0, 0.29, side * 0.42]);
    }
    // 四片张开的防爆井盖护盾
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(group, 'steel', [0.20, 0.14, 0.05], [Math.cos(a) * 0.30, 0.54, Math.sin(a) * 0.30], [0, -a, 0]);
    }
    // 井芯发光尾焰预热坑 + 待发重型戴森运载火箭
    this.part(group, 'cylinder', 'starCore', [0.34, 0.06, 0.34], [0, 0.48, 0]);
    this.part(group, 'cylinder', 'panelLight', [0.22, 0.68, 0.22], [0, 0.84, 0]);
    this.part(group, 'cylinder', 'goldTrim', [0.23, 0.10, 0.23], [0, 0.96, 0]);
    this.part(group, 'cone', 'panelLight', [0.22, 0.28, 0.22], [0, 1.32, 0]);
    this.part(group, 'cone', 'amberTrim', [0.09, 0.10, 0.09], [0, 1.49, 0]);
    // 双侧高耸桁架脐带发射服务塔 + 航空信标
    for (const side of [-1, 1]) {
      const tx = side * 0.30;
      this.slab(group, 'steel', [0.10, 0.96, 0.10], [tx, 0.96, -0.22]);
      this.slab(group, 'amberTrim', [0.12, 0.06, 0.12], [tx, 1.24, -0.22]);
      this.pipe(group, 'steel', [tx, 1.06, -0.22], [side * 0.12, 1.06, -0.06], 0.018);
      this.part(group, 'octa', 'beaconRed', [0.05, 0.065, 0.05], [tx, 1.48, -0.22]);
    }
    // 顶部遥测雷达碟（宽口朝前上方 +Z/+Y）
    const dish = new THREE.Group();
    dish.position.set(0.30, 0.62, 0.24);
    group.add(dish);
    this.part(dish, 'cone', 'panelLight', [0.18, 0.07, 0.18], [0, 0.04, 0], [-Math.PI * 0.65, 0, 0]);
    this.slab(dish, light, [0.036, 0.036, 0.036], [0, 0.08, 0.05]);
    this.registerRotation(dish, 'y', 0.72);
  }

  /** 电磁轨道弹射器（5×5）：圆形回转基座 + 仰角 36° 双导轨质量投射器 + 五重铜电磁加速轭与蓝光弹道！ */
  private emRailEjector(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'cylinder', 'armorDark', [0.84, 0.20, 0.84], [0, 0.19, 0]);
    this.part(group, 'cylinder', hull, [0.68, 0.14, 0.68], [0, 0.35, 0]);
    this.ring(group, 'cobaltTrim', 0.36, 0.29);
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.slab(group, 'armorDark', [0.16, 0.22, 0.18], [Math.cos(a) * 0.36, 0.22, Math.sin(a) * 0.36], [0, -a, 0]);
      this.slab(group, light, [0.04, 0.14, 0.03], [Math.cos(a) * 0.44, 0.22, Math.sin(a) * 0.44], [0, -a, 0]);
    }
    // 缓慢扫描仰角电磁投射主架（nod Y 微幅摆扫）
    const turret = new THREE.Group();
    turret.position.set(0, 0.44, 0);
    group.add(turret);
    this.box(turret, hull, [0.46, 0.24, 0.50], [0, 0.10, -0.08]);
    for (const x of [-0.26, 0.26]) {
      this.slab(turret, 'cobaltTrim', [0.08, 0.24, 0.42], [x, 0.14, -0.04]);
    }
    const rail = new THREE.Group();
    rail.position.set(0, 0.24, -0.06);
    rail.rotation.x = -0.62;
    turret.add(rail);
    for (const x of [-0.11, 0.11]) {
      this.slab(rail, 'steel', [0.065, 0.08, 0.96], [x, 0, 0.36]);
      this.slab(rail, 'armorDark', [0.08, 0.04, 0.88], [x, -0.055, 0.34]);
    }
    this.slab(rail, light, [0.065, 0.03, 0.90], [0, 0, 0.36]);
    for (let i = 0; i < 5; i++) {
      const z = 0.06 + i * 0.18;
      this.slab(rail, i % 2 === 0 ? 'copper' : 'cobaltTrim', [0.30, 0.13, 0.05], [0, 0, z]);
    }
    this.registerNod(turret, 'y', 0.28, 0.45, 0.2);
  }

  /** 行星护盾发生器（5×5）：八角重甲力场堡垒 + 四向聚焦塔柱 + 双轴反转陀螺护盾光环！ */
  private planetaryShieldGenerator(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.86, 0.22, 0.86], [0, 0.20, 0]);
    this.part(group, 'oct', hull, [0.72, 0.16, 0.72], [0, 0.38, 0]);
    this.ring(group, 'cobaltTrim', 0.38, 0.30);
    // 四座向心倾斜力场投射塔柱
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.pipe(group, 'steel', [ca * 0.36, 0.36, sa * 0.36], [ca * 0.18, 1.32, sa * 0.18], 0.044);
      this.pipe(group, 'copper', [ca * 0.30, 0.42, sa * 0.30], [ca * 0.14, 1.16, sa * 0.14], 0.020);
      this.slab(group, light, [0.035, 0.42, 0.035], [ca * 0.27, 0.78, sa * 0.27]);
    }
    // 中央悬浮护盾核心 + 双反转陀螺场环
    this.part(group, 'octa', light, [0.22, 0.26, 0.22], [0, 1.06, 0]);
    this.part(group, 'dome', 'glass', [0.34, 0.24, 0.34], [0, 0.46, 0]);
    const outer = new THREE.Group(); outer.position.set(0, 1.06, 0); group.add(outer);
    this.ring(outer, 'cobaltTrim', 0.32, 0, 0, 0, Math.PI / 2 + 0.35, 0);
    this.ring(outer, light, 0.28, 0, 0, 0, Math.PI / 2 + 0.35, 0);
    this.registerRotation(outer, 'y', 1.15);
    const inner = new THREE.Group(); inner.position.set(0, 1.06, 0); group.add(inner);
    this.ring(inner, 'quantumGlow', 0.23, 0, 0, 0, Math.PI / 2 - 0.55, 0.4);
    this.registerRotation(inner, 'y', -1.85);
    this.part(group, 'oct', 'cobaltTrim', [0.16, 0.08, 0.16], [0, 1.46, 0]);
  }

  /** 信号塔（2×2，告别 Kenney Space 卫星锅）：高耸暗钢通讯桁架塔 + 双发光遥测环 + 旋转抛物天线！ */
  private signalTower(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'oct', 'armorDark', [0.68, 0.18, 0.68], [0, 0.18, 0]);
    this.box(group, hull, [0.46, 0.22, 0.46], [0, 0.36, 0]);
    this.slab(group, 'amberTrim', [0.50, 0.05, 0.50], [0, 0.49, 0]);
    // 四向斜撑主塔桁架
    for (let i = 0; i < 4; i++) {
      const a = i * Math.PI / 2 + Math.PI / 4;
      this.pipe(group, 'steel', [Math.cos(a) * 0.22, 0.48, Math.sin(a) * 0.22], [Math.cos(a) * 0.06, 1.44, Math.sin(a) * 0.06], 0.022);
    }
    this.part(group, 'cylinder', 'armorDark', [0.12, 0.96, 0.12], [0, 0.96, 0]);
    this.ring(group, light, 0.16, 0.88);
    this.ring(group, light, 0.12, 1.24);
    this.part(group, 'octa', 'beaconRed', [0.06, 0.08, 0.06], [0, 1.56, 0]);
    // 顶部旋转偏轴通讯锅（宽口朝前上方 +Z/+Y）
    const radar = new THREE.Group(); radar.position.set(0, 1.38, 0); group.add(radar);
    this.part(radar, 'cone', 'panelLight', [0.34, 0.12, 0.34], [0, 0.02, 0.06], [-Math.PI * 0.65, 0, 0]);
    this.slab(radar, light, [0.045, 0.045, 0.045], [0, 0.07, 0.18]);
    this.registerRotation(radar, 'y', 0.82);
  }

  /** 干扰塔（2×2）：重甲电子对抗尖塔 + 双反转量子干扰翼环。 */
  private jammerTower(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'hex', 'armorDark', [0.70, 0.20, 0.70], [0, 0.19, 0]);
    this.part(group, 'hex', hull, [0.50, 0.22, 0.50], [0, 0.39, 0]);
    this.ring(group, 'goldTrim', 0.26, 0.49);
    this.part(group, 'hex', 'armorDark', [0.18, 0.86, 0.18], [0, 0.92, 0]);
    this.part(group, 'octa', 'quantumGlow', [0.12, 0.16, 0.12], [0, 1.42, 0]);
    for (const [y, speed, r] of [[0.82, 1.45, 0.26], [1.14, -2.0, 0.20]] as const) {
      const ring = new THREE.Group(); ring.position.set(0, y, 0); group.add(ring);
      this.ring(ring, 'quantumGlow', r, 0);
      for (let i = 0; i < 3; i++) {
        const a = i * Math.PI * 2 / 3;
        this.slab(ring, 'goldTrim', [0.045, 0.14, 0.07], [Math.cos(a) * r, 0, Math.sin(a) * r], [0, -a, 0]);
      }
      this.registerRotation(ring, 'y', speed);
    }
    this.slab(group, light, [0.16, 0.04, 0.03], [0, 0.38, 0.26]);
  }

  /** 轨道采集器：重型六角气态巨星采集环 + 三联吸气推进舱 + 旋转核心涡轮。 */
  private orbitalCollector(group: THREE.Group, light: Finish, hull: Finish) {
    this.part(group, 'hex', 'armorDark', [0.80, 0.22, 0.80], [0, 0.22, 0]);
    this.part(group, 'hex', hull, [0.66, 0.24, 0.66], [0, 0.44, 0]);
    this.ring(group, 'goldTrim', 0.36, 0.48);
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      const ca = Math.cos(a), sa = Math.sin(a);
      this.part(group, 'cylinder', 'steel', [0.22, 0.56, 0.22], [ca * 0.32, 0.58, sa * 0.32]);
      this.ring(group, 'copper', 0.12, 0.72, ca * 0.32, sa * 0.32);
      this.slab(group, light, [0.03, 0.30, 0.03], [ca * 0.43, 0.56, sa * 0.43]);
    }
    const rotor = new THREE.Group(); rotor.position.set(0, 0.86, 0); group.add(rotor);
    this.ring(rotor, light, 0.24, 0);
    for (let i = 0; i < 3; i++) {
      const a = i * Math.PI * 2 / 3;
      this.slab(rotor, 'goldTrim', [0.05, 0.04, 0.46], [0, 0, 0], [0, a, 0]);
    }
    this.registerRotation(rotor, 'y', 1.8);
    this.part(group, 'octa', light, [0.16, 0.20, 0.16], [0, 1.14, 0]);
  }

  /** 通用硬科幻制造厂房兜底（避免任何未知建筑退化成简陋方块）。 */
  private factory(group: THREE.Group, light: Finish, hull: Finish) {
    this.box(group, 'armorDark', [0.74, 0.34, 0.68], [0, 0.28, 0]);
    this.slab(group, hull, [0.78, 0.12, 0.72], [0, 0.50, 0]);
    for (const x of [-0.30, 0.30]) {
      this.slab(group, hull, [0.11, 0.38, 0.72], [x, 0.30, 0]);
      this.slab(group, 'amberTrim', [0.12, 0.045, 0.74], [x, 0.43, 0]);
    }
    this.slab(group, 'glass', [0.38, 0.12, 0.025], [0, 0.39, 0.345]);
    this.slab(group, light, [0.32, 0.018, 0.026], [0, 0.32, 0.348]);
    this.vents(group, -0.18, 0.58, -0.02, 4);
    this.tank(group, 0.20, -0.14, 0.56, 0.18, 0.10, hull);
    const arm = new THREE.Group(); arm.position.set(0.10, 0.62, 0.20); group.add(arm);
    this.part(arm, 'cylinder', 'steel', [0.11, 0.09, 0.11], [0, 0, 0]);
    this.slab(arm, 'copper', [0.05, 0.22, 0.05], [0, 0.14, 0]);
    this.slab(arm, hull, [0.24, 0.05, 0.06], [0.09, 0.24, 0]);
    this.registerRotation(arm, 'y', 0.55);
  }

  building(type: string, width: number, depth: number, own: boolean): THREE.Group {
    const key = `building:${type}:${width}:${depth}:${own}`;
    const cached = this.cached(key); if (cached) return cached;
    const light: Finish = own ? 'blue' : 'orange';
    const ready = instantiateBuilding(type, width, depth, own);
    if (ready) {
      const barrel = ready.getObjectByName('turret-barrel');
      if (barrel) this.registerRotation(barrel, 'y', 0);
      this.batchStatic(ready);
      return this.remember(key, ready);
    }
    const group = new THREE.Group(); group.name = `industrial-${type}`;
    const hull: Finish = own ? 'titanium' : 'enemyArmor';
    const skipFoundation = type === 'foundation' || type === 'splitter' || type === 'logistics_distributor'
      || type === 'automatic_piler' || /conveyor/.test(type) || /sorter/.test(type);
    if (!skipFoundation) {
      const accent: Finish = /mk3|recomposing|self_evolution|negentropy|interstellar|quantum|artificial_star|sr_plasma|implosion|ray_receiver|vertical_launching|orbital_collector|jammer/.test(type)
        ? 'goldTrim'
        : /mk2|plane|advanced|wireless|satellite|laser_turret|plasma_turret|airfield|em_rail|planetary_shield/.test(type)
          ? 'cobaltTrim'
          : 'steel';
      this.foundation(group, light, accent);
    }

    if (type === 'foundation') {
      this.slab(group, 'armorDark', [0.98, 0.036, 0.98], [0, 0.012, 0]);
      this.slab(group, 'plate', [0.92, 0.012, 0.92], [0, 0.032, 0]);
    } else if (/conveyor/.test(type)) this.conveyor(group, light);
    else if (type === 'traffic_monitor') this.trafficMonitor(group, light, hull);
    else if (type === 'splitter') this.splitter(group, light, hull);
    else if (type === 'automatic_piler') this.automaticPiler(group, light, hull);
    else if (type === 'fractionator') this.fractionator(group, light, hull);
    else if (type === 'miniature_particle_collider') this.particleCollider(group, light, hull);
    else if (type === 'spray_coater') this.sprayCoater(group, light, hull);
    else if (/sorter/.test(type)) { /* sorter-rig */ }
    // Bay 01: 矿机与萃取
    else if (type === 'advanced_mining_machine') this.advancedMiner(group, light, hull);
    else if (type === 'oil_extractor') this.oilExtractor(group, light, hull);
    else if (type === 'water_pump') this.waterPump(group, light, hull);
    else if (/mining|miner|extractor/.test(type)) this.miner(group, light, hull);
    // Bay 02: 熔炉三阶
    else if (type === 'negentropy_smelter') this.negentropySmelter(group, light);
    else if (type === 'plane_smelter') this.planeSmelter(group, light, hull);
    else if (/smelt|furnace/.test(type)) this.arcSmelter(group, light, hull);
    // Bay 03: 制造台四阶
    else if (type === 'assembling_machine_mk1') this.assemblerMk1(group, light, hull);
    else if (type === 'assembling_machine_mk2') this.assemblerMk2(group, light, hull);
    else if (type === 'assembling_machine_mk3') this.assemblerMk3(group, light, hull);
    else if (type === 'recomposing_assembler') this.recomposingAssembler(group, light);
    // Bay 04: 研究站二阶
    else if (type === 'self_evolution_lab') this.matrixLab(group, light, hull, true);
    else if (/lab|research|matrix/.test(type)) this.matrixLab(group, light, hull, false);
    // Bay 05: 发电六类
    else if (/wind/.test(type)) this.turbine(group, light, hull);
    else if (type === 'thermal_power_plant') this.thermalPowerPlant(group, light, hull);
    else if (/solar/.test(type)) this.solarPanel(group, light);
    else if (type === 'mini_fusion_power_plant' || /fusion/.test(type)) this.fusionPlant(group, light, hull);
    else if (type === 'artificial_star') this.artificialStar(group, light);
    else if (type === 'geothermal_power_station' || /geothermal/.test(type)) this.geothermalStation(group, light, hull);
    // Bay 06: 电网五类
    else if (type === 'tesla_tower') this.teslaTower(group, light);
    else if (type === 'wireless_power_tower') this.wirelessPowerTower(group, light, hull);
    else if (type === 'satellite_substation' || /substation/.test(type)) this.satelliteSubstation(group, light, hull);
    else if (type === 'accumulator_full') this.accumulator(group, light, hull, true);
    else if (/accumulator/.test(type)) this.accumulator(group, light, hull, false);
    else if (type === 'energy_exchanger') this.energyExchanger(group, light, hull);
    // Bay 07: 物流塔与仓储
    else if (type === 'logistics_distributor') this.distributor(group, light, hull);
    else if (type === 'interstellar_logistics_station') this.logisticsTower(group, light, hull, true);
    else if (type === 'vertical_launching_silo') this.verticalLaunchingSilo(group, light, hull);
    else if (type === 'planetary_logistics_station' || /logistics|launch|silo/.test(type)) this.logisticsTower(group, light, hull, false);
    else if (type === 'supply_station') this.supplyStation(group, light, hull);
    else if (type === 'depot_mk2' || type === 'storage_mk2') this.storageDepot(group, light, hull, true);
    else if (type === 'storage_tank' || /tank|liquid/.test(type)) this.storageTank(group, light, hull);
    else if (/storage|warehouse|depot/.test(type)) this.storageDepot(group, light, hull, false);
    // Bay 09: 化工与精炼
    else if (type === 'oil_refinery') this.oilRefinery(group, light, hull);
    else if (type === 'quantum_chemical_plant') this.quantumChemicalPlant(group, light);
    else if (type === 'chemical_plant' || /chemical/.test(type)) this.chemicalPlant(group, light, hull);
    // Bay 10 & 11: 基地、兵营、七型可转向炮塔、巨构地标与空间设施
    else if (type === 'barracks') this.barracks(group, light, hull);
    else if (type === 'ray_receiver') this.rayReceiver(group, light, hull);
    else if (type === 'airfield') this.airfield(group, light, hull);
    else if (type === 'vehicle_factory') this.vehicleFactory(group, light, hull);
    else if (type === 'em_rail_ejector') this.emRailEjector(group, light, hull);
    else if (type === 'planetary_shield_generator') this.planetaryShieldGenerator(group, light, hull);
    else if (type === 'signal_tower') this.signalTower(group, light, hull);
    else if (type === 'jammer_tower') this.jammerTower(group, light, hull);
    else if (type === 'orbital_collector') this.orbitalCollector(group, light, hull);
    else if (type === 'sr_plasma_turret') this.srPlasmaTurret(group, light, hull);
    else if (type === 'plasma_turret') this.plasmaTurret(group, light, hull);
    else if (type === 'laser_turret') this.laserTurret(group, light, hull);
    else if (type === 'missile_turret') this.missileTurret(group, light, hull);
    else if (type === 'anti_air_turret') this.antiAirTurret(group, light, hull);
    else if (type === 'implosion_cannon') this.implosionCannon(group, light, hull);
    else if (type === 'gauss_turret' || /turret|missile|cannon|defense/.test(type)) this.gaussTurret(group, light, hull);
    else if (/base|hub|command|core/.test(type)) this.headquarters(group, light, hull);
    else if (/power|energy/.test(type)) this.teslaTower(group, light);
    else this.factory(group, light, hull);

    group.scale.set(width, buildingVerticalScale(width, depth), depth);
    this.batchStatic(group);
    return this.remember(key, group);
  }

  private unitPlateMaterial(color: string): THREE.MeshStandardMaterial {
    const key = `unit-plate:${color}`;
    let material = this.plateMaterials.get(key);
    if (!material) {
      material = new THREE.MeshStandardMaterial({
        color, roughness: 0.45, metalness: 0.3,
        emissive: color, emissiveIntensity: EMISSIVE_TIERS.subtle * 1.5,
      });
      this.plateMaterials.set(key, material);
    }
    return material;
  }

  private unitPlate(group: THREE.Group, rimColor: string, modelScale: number, type: string) {
    if (/ship|drone|logistics_bot/.test(type)) return;
    const radius = 0.34 / Math.max(modelScale, 1e-3);
    const material = this.unitPlateMaterial(rimColor);
    const ring = new THREE.Mesh(this.geometry.get('unitRing')!, material);
    ring.rotation.x = Math.PI / 2;
    ring.scale.set(radius * 1.85, radius * 1.85, 0.32);
    ring.position.set(0, 0.012, 0);
    const tick = new THREE.Mesh(this.geometry.get('slab')!, material);
    tick.scale.set(radius * 0.26, 0.016, radius * 0.28);
    tick.position.set(0, 0.015, radius * 0.96);
    tick.rotation.y = Math.PI / 4;
    for (const mesh of [ring, tick]) { mesh.castShadow = false; mesh.receiveShadow = false; group.add(mesh); }
  }

  unit(type: string, faction: UnitFaction): THREE.Group {
    const key = `unit:${type}:${faction}`;
    const cached = this.cached(key); if (cached) return cached;
    const ready = instantiateUnit(type, faction);
    if (ready) {
      this.batchStatic(ready);
      this.unitPlate(ready, UNIT_FINISH[faction].plate, ready.scale.x, type);
      return this.remember(key, ready);
    }
    const group = new THREE.Group(); group.name = `industrial-unit-${type}`;
    const { armor, light } = UNIT_FINISH[faction];
    if (type === 'logistics_bot') {
      this.box(group, armor, [0.40, 0.16, 0.30], [0, 0.20, 0]);
      this.slab(group, 'steel', [0.42, 0.02, 0.32], [0, 0.285, 0]);
      this.slab(group, 'glass', [0.23, 0.065, 0.025], [0, 0.235, 0.16]);
      this.decal(group, 'graphite', [0.30, 0.012], [0, 0.292, 0], [-Math.PI / 2, 0, 0]);
      this.vents(group, 0, 0.16, -0.12, 3);
      for (const x of [-0.26, 0.26]) for (const z of [-0.20, 0.20]) {
        this.pipe(group, 'steel', [0, 0.20, 0], [x, 0.21, z], 0.025);
        this.ring(group, 'armorDark', 0.105, 0.21, x, z);
        const rotor = new THREE.Group(); rotor.position.set(x, 0.22, z); group.add(rotor);
        this.slab(rotor, 'steel', [0.18, 0.012, 0.025], [0, 0, 0]);
        this.slab(rotor, 'armorDark', [0.05, 0.014, 0.05], [0, 0, 0]);
        this.registerRotation(rotor, 'y', 24);
        this.slab(group, light, [0.045, 0.025, 0.045], [x, 0.19, z]);
      }
      for (const x of [-0.16, 0.16]) this.slab(group, 'armorDark', [0.025, 0.13, 0.19], [x, 0.055, 0]);
      for (const z of [-0.08, 0.08]) this.slab(group, 'steel', [0.26, 0.016, 0.02], [0, 0.03, z]);
    } else if (type === 'transport_robot') {
      for (const side of [-1, 1]) {
        this.slab(group, 'armorDark', [0.055, 0.12, 0.36], [side * 0.17, 0.10, 0]);
        for (const z of [-0.12, 0.12]) this.part(group, 'cylinder', 'rubber', [0.13, 0.06, 0.13], [side * 0.18, 0.065, z], [0, 0, Math.PI / 2]);
      }
      this.slab(group, armor, [0.40, 0.10, 0.44], [0, 0.18, 0]);
      this.slab(group, 'armorDark', [0.34, 0.016, 0.34], [0, 0.238, 0]);
      for (const x of [-0.15, 0.15]) for (const z of [-0.15, 0.15]) this.slab(group, 'steel', [0.03, 0.03, 0.03], [x, 0.25, z]);
      this.slab(group, 'glass', [0.18, 0.05, 0.02], [0, 0.21, 0.225], [-0.16, 0, 0]);
      for (const x of [-0.15, 0.15]) this.slab(group, light, [0.05, 0.03, 0.02], [x, 0.155, 0.225]);
      this.slab(group, light, [0.34, 0.016, 0.02], [0, 0.24, -0.22]);
      this.pipe(group, 'steel', [0.10, 0.24, -0.10], [0.10, 0.38, -0.10], 0.005);
      for (const side of [-1, 1]) this.decal(group, 'hazard', [0.24, 0.018], [side * 0.201, 0.17, 0], [0, side * Math.PI / 2, 0]);
      this.slab(group, 'armorDark', [0.36, 0.035, 0.03], [0, 0.13, 0.235]);
    } else if (type === 'executor' || /mech|mecha/.test(type)) {
      for (const side of [-1, 1]) {
        this.slab(group, 'armorDark', [0.14, 0.26, 0.16], [side * 0.13, 0.16, 0]);
        this.slab(group, armor, [0.12, 0.13, 0.13], [side * 0.13, 0.39, 0]);
        this.part(group, 'cylinder', 'steel', [0.075, 0.11, 0.075], [side * 0.13, 0.02, 0], [0, 0, Math.PI / 2]);
      }
      this.box(group, armor, [0.42, 0.30, 0.28], [0, 0.42, 0]);
      this.slab(group, 'glass', [0.24, 0.11, 0.035], [0, 0.52, 0.145], [-0.15, 0, 0]);
      this.slab(group, light, [0.18, 0.028, 0.022], [0, 0.53, 0.16], [-0.15, 0, 0]);
      this.part(group, 'cylinder', light, [0.11, 0.08, 0.11], [0, 0.42, 0.14], [Math.PI / 2, 0, 0]);
      this.part(group, 'cylinder', light, [0.10, 0.07, 0.10], [0, 0.69, 0], [Math.PI / 2, 0, 0]);
      for (const side of [-1, 1]) {
        this.slab(group, armor, [0.13, 0.12, 0.20], [side * 0.30, 0.53, 0]);
        this.pipe(group, 'steel', [side * 0.31, 0.54, 0.06], [side * 0.31, 0.54, 0.30], 0.024);
      }
    } else if (/ship|vessel|drone|fighter|space|fleet|transport/.test(type)) {
      this.slab(group, 'armorDark', [0.28, 0.13, 0.67], [0, 0.12, 0]);
      this.slab(group, armor, [0.26, 0.16, 0.43], [0, 0.19, -0.05]);
      this.part(group, 'cone', armor, [0.26, 0.31, 0.18], [0, 0.16, 0.30], [Math.PI / 2, 0, 0]);
      this.slab(group, 'glass', [0.18, 0.065, 0.15], [0, 0.28, 0.09], [0.2, 0, 0]);
      for (const side of [-1, 1]) {
        this.slab(group, armor, [0.25, 0.045, 0.25], [side * 0.22, 0.12, -0.06], [0, side * 0.3, 0]);
        this.slab(group, 'armorDark', [0.115, 0.11, 0.34], [side * 0.27, 0.13, -0.15]);
        this.part(group, 'cylinder', 'steel', [0.10, 0.10, 0.10], [side * 0.27, 0.13, -0.35], [Math.PI / 2, 0, 0]);
        this.part(group, 'cone', light, [0.075, 0.18, 0.075], [side * 0.27, 0.13, -0.46], [Math.PI / 2, 0, 0]);
        this.slab(group, 'copper', [0.022, 0.025, 0.17], [side * 0.32, 0.18, -0.12]);
      }
    } else {
      for (const side of [-1, 1]) {
        this.slab(group, 'rubber', [0.135, 0.15, 0.49], [side * 0.22, 0.105, 0]);
        for (let i = 0; i < 4; i++) this.part(group, 'cylinder', 'steel', [0.09, 0.145, 0.09], [side * 0.225, 0.105, -0.17 + i * 0.113], [0, 0, Math.PI / 2]);
        this.slab(group, armor, [0.15, 0.055, 0.51], [side * 0.22, 0.21, 0]);
      }
      this.slab(group, 'armorDark', [0.37, 0.15, 0.44], [0, 0.18, 0]);
      this.slab(group, armor, [0.31, 0.16, 0.28], [0, 0.30, -0.045]);
      this.slab(group, 'glass', [0.23, 0.075, 0.02], [0, 0.32, 0.106], [-0.12, 0, 0]);
      for (const x of [-0.14, 0.14]) this.slab(group, light, [0.045, 0.038, 0.023], [x, 0.225, 0.234]);
      this.pipe(group, 'steel', [0.10, 0.37, -0.10], [0.10, 0.58, -0.10], 0.005);
      if (/tank|combat|assault|gun|battle/.test(type)) this.pipe(group, 'steel', [0, 0.36, 0.04], [0, 0.38, 0.37], 0.028);
      else this.slab(group, 'copper', [0.20, 0.055, 0.10], [0, 0.40, -0.06]);
    }
    this.batchStatic(group);
    this.unitPlate(group, UNIT_FINISH[faction].plate, 1, type);
    if (type === 'logistics_bot') {
      const cargo = this.slab(group, 'copper', [0.22, 0.15, 0.19], [0, 0.035, 0]);
      cargo.name = 'logistics-bot-cargo';
      cargo.visible = false;
    }
    if (type === 'transport_robot') {
      const cargo = this.slab(group, 'copper', [0.30, 0.14, 0.30], [0, 0.33, 0]);
      cargo.name = 'transport-robot-cargo';
      cargo.material = (cargo.material as THREE.MeshStandardMaterial).clone();
      cargo.userData.independentMaterial = true;
      cargo.visible = false;
    }
    return this.remember(key, group);
  }

  static preload(): Promise<void> {
    return Promise.all([preloadIndustrialGltf(), preloadIndustrialMaterials()]).then(() => undefined);
  }

  /** 仅加载共享工业 PBR 表面贴图（不抢先下载全部单位 GLB）。 */
  static preloadMaterials(): Promise<boolean> {
    return preloadIndustrialMaterials();
  }

  /** 按当前场景出现的建筑/单位类型按需加载对应 GLB。 */
  static ensureGltfTypes(types: { buildings?: Iterable<string>; units?: Iterable<string> }): Promise<boolean> {
    return ensureIndustrialGltf(types);
  }

  /** 空闲时段分批低并发懒加载其余 GLB；返回取消函数。 */
  static scheduleIdleGltf(options?: IdleGltfPreloadOptions): () => void {
    return scheduleIdleIndustrialGltf(options);
  }

  static hasGltfModel(kind: 'building' | 'unit', type: string): boolean {
    return hasGltfSpec(kind, type);
  }

  upgradeSurfaces(): boolean {
    if (this.disposed || !this.surfaces.upgrade()) return false;
    this.material.clear();
    this.pulseMaterials.clear();
    this.bindSurfaces();
    this.templates.clear();
    return true;
  }

  reloadTemplates(): void {
    this.templates.clear();
  }

  /**
   * 按材质合并同一模板里的静态网格（同时保持建筑局部坐标烘焙，满足 `ConstructionHolo`
   * 的高度扫描契约）；所有带 `industrialRotation` 标记的动态子树保持原样共享基础几何。
   */
  private batchStatic(group: THREE.Group) {
    const batches = new Map<THREE.Material, { geometries: THREE.BufferGeometry[]; meshes: THREE.Mesh[]; castShadow: boolean }>();
    const rootScale = group.scale.clone(); group.scale.setScalar(1); group.updateMatrixWorld(true);
    const collect = (object: THREE.Object3D) => {
      if (object.userData.industrialRotation) return;
      if (object instanceof THREE.Mesh) {
        const material = object.material as THREE.Material;
        let batch = batches.get(material);
        if (!batch) { batch = { geometries: [], meshes: [], castShadow: object.castShadow }; batches.set(material, batch); }
        batch.castShadow = batch.castShadow || object.castShadow;
        const geometry = object.geometry.clone(); geometry.applyMatrix4(object.matrixWorld);
        batch.geometries.push(geometry); batch.meshes.push(object);
      }
      for (const child of object.children) collect(child);
    };
    collect(group);
    for (const [material, batch] of batches) {
      const normalized = batch.geometries.map((geometry) => geometry.index ? geometry.toNonIndexed() : geometry);
      const geometry = mergeGeometries(normalized, false);
      normalized.forEach((item) => item.dispose()); batch.geometries.forEach((item) => item.dispose());
      if (!geometry) continue;
      this.merged.add(geometry);
      const mesh = new THREE.Mesh(geometry, material);
      mesh.castShadow = batch.castShadow;
      mesh.receiveShadow = true;
      batch.meshes.forEach((original) => original.removeFromParent());
      group.add(mesh);
    }
    group.scale.copy(rootScale);
  }

  animate(_time: number, delta: number): void {
    const step = Math.min(delta, 0.08);
    if (step <= 0) return;
    for (const entry of this.motions) {
      const { object, spec } = entry;
      let parent: THREE.Object3D | null = object;
      let active = true;
      while (parent) { if (parent.userData.industryActive === false) { active = false; break; } parent = parent.parent; }
      if (!active) continue;
      if (!spec.kind || spec.kind === 'spin') {
        if (spec.speed !== 0) object.rotation[spec.axis] += step * spec.speed;
      } else if (spec.kind === 'reciprocate') {
        entry.elapsed += step;
        object.position[spec.axis] = entry.basePos + Math.sin(entry.elapsed * spec.frequency + (spec.phase ?? 0)) * spec.amplitude;
      } else if (spec.kind === 'nod') {
        entry.elapsed += step;
        object.rotation[spec.axis] = entry.baseRot + Math.sin(entry.elapsed * spec.frequency + (spec.phase ?? 0)) * spec.amplitude;
      }
    }
  }

  pulseGlow(time: number, frozen = false) {
    if (!this.pulseMaterials.size) return;
    const breathe = frozen ? 1 : 0.84 + 0.16 * Math.sin(time * 2.2);
    for (const material of this.pulseMaterials) {
      const base = material.userData.baseEmissive ?? (material.userData.baseEmissive = material.emissiveIntensity);
      material.emissiveIntensity = base * breathe;
    }
  }

  releaseAnimations(group: THREE.Object3D): void {
    const objects = new Set<THREE.Object3D>();
    group.traverse(object => objects.add(object));
    for (let index = this.motions.length - 1; index >= 0; index--) {
      if (objects.has(this.motions[index].object)) this.motions.splice(index, 1);
    }
  }

  clearAnimations(): void {
    this.motions.length = 0;
  }

  dispose(): void {
    this.disposed = true;
    this.clearAnimations();
    for (const geometry of this.merged) geometry.dispose();
    this.merged.clear(); this.templates.clear();
    for (const geometry of this.geometry.values()) geometry.dispose();
    for (const material of this.plateMaterials.values()) material.dispose();
    this.plateMaterials.clear();
    this.surfaces.dispose();
    this.geometry.clear(); this.material.clear();
  }
}

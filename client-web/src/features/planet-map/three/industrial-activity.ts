import * as THREE from 'three';
import { EMISSIVE_TIERS } from './palette';
import { surfaceStep } from '@shared/surface';
import type { ConveyorDirection } from '@shared/types';
import type { PlanetThreeData } from '../planet-three-scene';
import { getFogState, type TilePoint } from '../model';
import { getItemColorValue } from '../item-colors';
import { beltVisualSpeed, logisticsTier } from '../logistics-tier';
import { tileNormal, tileFrame, surfaceTileSize } from './projection';
import { conveyorPaths, BELT_DECK_TOP, type ConveyorPath } from './conveyor-geometry';
import { logisticsFlightNormal } from './logistics-flight';

export interface ActivityOptions {
  paused?: boolean;
  reducedMotion?: boolean;
  buildings?: boolean;
  logistics?: boolean;
  power?: boolean;
}
export interface ActivitySource {
  id: string;
  /**
   * `heat` = 熔炉/高炉在跑配方（火光 + 火花 + 轻烟）；
   * `process` = 其它生产建筑（制造台 / 化工 / 炼油）在跑配方，或研究模式的研究站——
   * 具体表现按建筑类型分流（焊花 / 蒸汽 / 全息光粒），见 `vfx/emitters.ts`。
   */
  kind: 'cargo' | 'energy' | 'mining' | 'heat' | 'process' | 'flight';
  position: TilePoint;
  active: boolean;
  direction?: ConveyorDirection;
  itemId?: string;
  quantity?: number;
  buildingId?: string;
  color: string;
  normal?: THREE.Vector3;
  altitude?: number;
  /** 该建的吞吐（服务端口径，诊断用；带上物品流速按档位走 beltVisualSpeed）。 */
  throughput?: number;
  /**
   * 带上有货但连续多少 tick 没动出去（服务端 conveyor.blocked_ticks 直出）。
   * 3D 物品用它判断「堵在输出端」，比只看 dead-end 拓扑更准：带子正对分拣器时
   * 拓扑上不连任何带体，但分拣器照样从带上取货，不能画成堵死。
   */
  blockedTicks?: number;
}

/**
 * 物品配色 hex → `THREE.Color`（线性工作色）。
 *
 * `new THREE.Color(hex)` 走的是 `setHex(hex, SRGBColorSpace)`（three r152+ 的默认），
 * 写进 `setColorAt` 前必须显式按 sRGB 解释一次；否则同一物品在带上（实例色）
 * 与详情面板色块（CSS）会是两个颜色。这里统一成一个入口，避免两处写法漂移。
 */
export function itemColor(hex: string): THREE.Color {
  if (typeof hex !== 'string') {
    throw new TypeError(`itemColor 只接受 hex 字符串，收到 ${Object.prototype.toString.call(hex)}：` +
      '把已经转换过的 THREE.Color 再传进来会做第二次 sRGB → 线性转换，浅色物品会被压成纯白。');
  }
  return new THREE.Color().setStyle(hex, THREE.SRGBColorSpace);
}

/** No synthetic production: these fields come from Building runtime/conveyor and runtime logistics views. */
export function collectActivity(data: PlanetThreeData): ActivitySource[] {
  const sources: ActivitySource[] = [];
  const fog = data.fog ?? ('bounds' in data.planet ? data.planet : undefined);
  const visible = (position: TilePoint) => Boolean(fog && getFogState(fog, Math.round(position.x), Math.round(position.y)).visible);
  // 物品配色走客户端配色表（item-colors）：服务端目录只按大类给色，矿石/材料各自同色，
  // 细分网格后带上每格都要能分辨物品，不能再用目录色。目录色作为兜底。
  // 这里只产出 hex 字符串；sRGB → 线性的转换在 update() 里由 itemColor() 统一做一次
  // （转换两次会把线性值再当 sRGB 解释一遍，浅色物品直接裁到纯白）。
  const itemColors = new Map(data.catalog?.items?.map(item => [item.id, getItemColorValue(item.id, item.color)]));
  const definitions = new Map(data.catalog?.buildings?.map(building => [building.id, building]));
  const resources = new Map(data.planet.resources?.map(resource => [`${resource.position.x}:${resource.position.y}`, resource]));
  for (const building of Object.values(data.planet.buildings ?? {})) {
    if (!visible(building.position)) continue;
    const running = building.runtime?.state === 'running';
    // 表面法线随源一起给：工业氛围发射器要沿法线抬高发射口；缺了它只能拿图集坐标猜，
    // 位置会偏到别的格（vfx 分支实测熔炉的烟飘到了隔壁）。
    const base = { position: building.position, active: running, buildingId: building.id, normal: tileNormal(building.position, data.planet.surface.face_size) };
    // One cube per authoritative nonempty stack (quantity is retained, not multiplied into invented items).
    // Splitter buffers are enclosed; no authoritative per-item route is exposed,
    // so do not show their stock moving along an arbitrary branch.
    for (const [index, stack] of (building.type === 'splitter' ? [] : building.conveyor?.buffer ?? []).entries()) {
      if (stack.quantity > 0) sources.push({ ...base, id: `${building.id}:cargo:${index}`, kind: 'cargo',
        itemId: stack.item_id, quantity: stack.quantity, direction: building.conveyor?.output, buildingId: building.id,
        throughput: building.conveyor?.throughput, blockedTicks: building.conveyor?.blocked_ticks,
        color: itemColors.get(stack.item_id) ?? '#d8ae67' });
    }    if (!running) continue;
    const functions = building.runtime.functions;
    if ((functions?.energy?.output_per_tick ?? 0) > 0) sources.push({ ...base, id: `${building.id}:energy`, kind: 'energy', color: '#bfe7ff' });
    const definition = definitions.get(building.type);
    const resource = resources.get(`${building.position.x}:${building.position.y}`);
    // Mirrors rules.go mineResource: finite/renewable require remaining stock;
    // decay resources (oil) depend on current yield, not remaining. Running
    // only means powered: the server leaves an exhausted miner in that state.
    const resourceProducing = resource && (resource.current_yield ?? 0) > 0
      && (resource.behavior === 'decay' || (['finite', 'renewable'].includes(resource.behavior) && (resource.remaining ?? 0) > 0));
    const collecting = definition && (!definition.requires_resource_node || resourceProducing);
    if ((functions?.collect?.yield_per_tick ?? 0) > 0 && collecting) sources.push({ ...base, id: `${building.id}:mining`, kind: 'mining', color: '#e3bc7f' });
    // Recipe in progress, not merely an installed production module or cached input inventory.
    // 熔炉类走 heat（火光 + 火花 + 轻烟），其它生产建筑走 process（按类型分流成焊花/蒸汽/光粒）。
    const processing = (building.production?.remaining_ticks ?? 0) > 0;
    if (functions?.production && processing && /smelt|furnace/.test(building.type)) {
      sources.push({ ...base, id: `${building.id}:heat`, kind: 'heat', color: '#ff9856' });
    } else if (functions?.production && processing) {
      sources.push({ ...base, id: `${building.id}:process`, kind: 'process', color: '#ffd9a0' });
    } else if (functions?.research && !(building.production?.recipe_id ?? '')) {
      // 研究模式（未设配方）的研究站：服务端 `isResearchLab` 同一口径；running 即已通电运转。
      sources.push({ ...base, id: `${building.id}:process`, kind: 'process', color: '#8fe8ff' });
    }
  }
  for (const drone of [...(data.runtime?.logistics_drones ?? []), ...(data.runtime?.logistics_ships ?? [])]) {
    if ('current_planet_id' in drone && drone.current_planet_id && drone.current_planet_id !== data.planet.planet_id) continue;
    if ('target_planet_id' in drone && drone.target_planet_id && drone.target_planet_id !== data.planet.planet_id && drone.status === 'in_flight') continue;
    if (['takeoff', 'in_flight', 'landing'].includes(drone.status) && visible(drone.position)) sources.push({ id: `flight:${drone.id}`, kind: 'flight',
      position: drone.position, normal: logisticsFlightNormal(drone, data.planet.surface.face_size), active: true, color: '#9dcfff' });
  }
  for (const bot of data.runtime?.logistics_bots ?? []) {
    if (!['takeoff', 'in_flight', 'landing'].includes(bot.status) || !visible(bot.position)) continue;
    sources.push({ id: `bot-flight:${bot.id}`, kind: 'flight', position: bot.position,
      normal: tileNormal(bot.position, data.planet.surface.face_size), active: true, color: '#73f0d1',
      altitude: bot.status === 'in_flight' ? 1.05 : .66 });
  }
  return sources;
}

/** 7 类低面数高辨识 3D 传送带货物轮廓原型。 */
export const CARGO_ARCHETYPES = [
  'ingot',
  'coil',
  'circuit',
  'gear',
  'matrix',
  'canister',
  'ore',
] as const;

export type CargoArchetype = (typeof CARGO_ARCHETYPES)[number];

/** 超级工厂总货位上限（支持 64×64+ 全线满载 12,288+ 件货物零丢件）。 */
export const CARGO_TOTAL_LIMIT = 16384;
const INITIAL_BUCKET_CAPACITY = 2048;

interface CargoEntry {
  source: ActivitySource;
  archetype: CargoArchetype;
  color: THREE.Color;
  glow: number;
  normal: THREE.Vector3;
  tangent: THREE.Vector3;
  size: number;
  /** 该物料在这一格带子上的序号（0 = 队首，离输出端最近）与这格画出的总数。 */
  cargoOrdinal: number;
  beltCargoCount: number;
  /** 带上货物堵住了：不前进，向输出端排队堆叠。 */
  blocked: boolean;
  path?: ConveyorPath;
}

/**
 * 单格物料的目标基准尺度（cell）：DSP 式「带上的小物件」——0.24 cell，远小于带面宽（0.48 cell），
 * 一格内密排 4 个、朝流动方向、底面严格坐在带面上。
 */
export const BELT_CARGO_CELL = .24;

function beltTier(type: string): 1 | 2 | 3 {
  const tier = logisticsTier(type);
  return tier === 'pile' ? 1 : tier;
}
/** 单堆最多画几个实体：一格 1 cell 的行程里 0.24 cell 的货物按 .25 间距密排，正好 4 个。 */
export const BELT_CARGO_MAX_PER_STACK = 4;
/** 物品局部中心离带体中心线的高度 = 带面顶 + 半尺度（所有原型几何底面均严格落在 y = -0.5）。 */
const BELT_CARGO_LIFT = BELT_DECK_TOP + BELT_CARGO_CELL / 2;

/** 将 `item_id` 映射到 7 类 3D 工业轮廓原型（明确矿石优先，兜底落回矿石块）。 */
export function classifyCargoArchetype(itemId?: string): CargoArchetype {
  if (!itemId) return 'ore';
  const id = itemId.toLowerCase();
  // 1. 原始矿石优先（避免 silicon_ore / titanium_ore / grating_crystal 被归到芯片或矩阵）
  if (/(^|_)ore$|(^|_)coal($|_)|stone_ore|^stone$|fire_ice|kimberlite|spiniform|fractal_silicon|grating_crystal|unipolar_magnet/.test(id)) {
    return 'ore';
  }
  // 2. 能量矩阵 / 量子晶体核心（注意 crystal 用词边界避免误匹配 microcrystalline_component）
  if (/matrix|photon|antimatter|strange_matter|casimir|graviton|warper|(^|_)crystal($|_)/.test(id)) {
    return 'matrix';
  }
  // 3. 燃料棒 / 流体压力罐 / 反应釜容器（注意 oil 用词边界避免误匹配 magnetic_coil）
  if (/hydrogen|deuterium|sulfuric|(^|_)acid($|_)|(^|_)oil($|_)|(^|_)water($|_)|plasma|fuel|capsule|canister|tank|barrel|plastic|particle_container|(^|_)cell($|_)|(^|_)rod($|_)/.test(id)) {
    return 'canister';
  }
  // 4. 齿轮 / 涡轮 / 推进器 / 机械构件 / 弹药
  if (/gear|turbine|thruster|frame_material|engine|rotor|propeller|ammo|missile|bullet|logistics_bot|logistics_drone|logistics_vessel|foundation/.test(id)) {
    return 'gear';
  }
  // 5. 电磁线圈 / 磁环 / 电机
  if (/coil|magnet|(^|_)ring($|_)|motor|annihilation/.test(id)) {
    return 'coil';
  }
  // 6. 电路板 / 处理器 / 晶圆 / 光学玻璃棱镜
  if (/circuit|processor|microcrystalline|quantum_chip|(^|_)chip($|_)|wafer|board|glass|prism|diamond|lens|mirror|sail|^silicon$/.test(id)) {
    return 'circuit';
  }
  // 7. 金属锭 / 钢梁 / 合金板 / 砖块 / 石墨烯
  if (/ingot|steel|alloy|brick|graphite|graphene|(^|_)bar($|_)|plate|beam|dyson_sphere/.test(id)) {
    return 'ingot';
  }
  return 'ore';
}

/** 高能/矩阵类物品在传送带上触发克制 HDR 发光（与矩阵研究站/能源体系一致）。 */
function cargoGlowFactor(itemId?: string): number {
  if (!itemId) return 0;
  if (/matrix|photon|antimatter|deuteron|graviton|strange_matter|quantum|casimir|fuel_rod|plasma|energy|cell|warper/.test(itemId)) {
    return EMISSIVE_TIERS.indicator * 0.88;
  }
  if (/circuit|processor|microcrystalline|coil|electromagnetic|super_magnetic/.test(itemId)) {
    return EMISSIVE_TIERS.subtle * 0.72;
  }
  return 0;
}

interface PartSpec {
  geometry: THREE.BufferGeometry;
  shade: number;
  emissiveMask?: number;
}

/** 将多个低面数零件合并为一份非索引 BufferGeometry，携带 per-part 质感明暗与发光遮罩。 */
function mergeCargoParts(parts: PartSpec[]): THREE.BufferGeometry {
  const expanded = parts.map((part) => {
    const geom = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
    if (!geom.getAttribute('normal')) geom.computeVertexNormals();
    part.geometry.dispose();
    return { geom, shade: part.shade, emissiveMask: part.emissiveMask ?? 1 };
  });
  let totalVertices = 0;
  for (const item of expanded) totalVertices += item.geom.getAttribute('position').count;
  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const shades = new Float32Array(totalVertices);
  const emissiveMasks = new Float32Array(totalVertices);
  let cursor = 0;
  for (const item of expanded) {
    const pos = item.geom.getAttribute('position');
    const norm = item.geom.getAttribute('normal');
    for (let i = 0; i < pos.count; i++) {
      const dst = (cursor + i) * 3;
      positions[dst] = pos.getX(i);
      positions[dst + 1] = pos.getY(i);
      positions[dst + 2] = pos.getZ(i);
      normals[dst] = norm.getX(i);
      normals[dst + 1] = norm.getY(i);
      normals[dst + 2] = norm.getZ(i);
      shades[cursor + i] = item.shade;
      emissiveMasks[cursor + i] = item.emissiveMask;
    }
    cursor += pos.count;
    item.geom.dispose();
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('aPartShade', new THREE.BufferAttribute(shades, 1));
  merged.setAttribute('aPartEmissive', new THREE.BufferAttribute(emissiveMasks, 1));
  merged.computeBoundingSphere();
  return merged;
}

/** 梯形铸锭单条几何：顶面收窄成铸造拔模斜度，近景/斜视角一眼辨识。 */
function castIngotBar(length: number, width: number, height: number): THREE.BufferGeometry {
  const geom = new THREE.BoxGeometry(length, height, width).toNonIndexed();
  const pos = geom.getAttribute('position');
  for (let i = 0; i < pos.count; i++) {
    if (pos.getY(i) > 0) {
      pos.setX(i, pos.getX(i) * 0.80);
      pos.setZ(i, pos.getZ(i) * 0.72);
    }
  }
  pos.needsUpdate = true;
  geom.computeVertexNormals();
  return geom;
}

/** 7 类独立低面数 3D 原型几何（所有原型底面严格位于 y = -0.5，贴合带面零穿模零悬空）。 */
function buildArchetypeBaseGeometry(archetype: CargoArchetype): THREE.BufferGeometry {
  switch (archetype) {
    case 'ingot': {
      // 三锭交错金字塔叠垛（底 2 根平行铸锭 + 顶 1 根居中铸锭）
      const left = castIngotBar(1.06, 0.37, 0.32);
      left.translate(0, -0.5 + 0.16, -0.22);
      const right = castIngotBar(1.06, 0.37, 0.32);
      right.translate(0, -0.5 + 0.16, 0.22);
      const top = castIngotBar(1.00, 0.36, 0.32);
      top.translate(0, -0.5 + 0.32 + 0.16, 0);
      return mergeCargoParts([
        { geometry: left, shade: 0.94, emissiveMask: 0.8 },
        { geometry: right, shade: 0.94, emissiveMask: 0.8 },
        { geometry: top, shade: 1.12, emissiveMask: 1.0 },
      ]);
    }
    case 'coil': {
      // 水平绕线磁环线圈 + 深色钢芯筒 + 上下压环
      const torus = new THREE.TorusGeometry(0.32, 0.16, 7, 14);
      torus.rotateX(Math.PI / 2);
      torus.translate(0, -0.5 + 0.17, 0);
      const bobbin = new THREE.CylinderGeometry(0.15, 0.15, 0.36, 10);
      bobbin.translate(0, -0.5 + 0.18, 0);
      const bottomFlange = new THREE.CylinderGeometry(0.24, 0.25, 0.05, 10);
      bottomFlange.translate(0, -0.5 + 0.025, 0);
      const topFlange = new THREE.CylinderGeometry(0.24, 0.24, 0.04, 10);
      topFlange.translate(0, -0.5 + 0.34, 0);
      return mergeCargoParts([
        { geometry: torus, shade: 1.08, emissiveMask: 1.0 },
        { geometry: bobbin, shade: 0.42, emissiveMask: 0.15 },
        { geometry: bottomFlange, shade: 0.50, emissiveMask: 0.15 },
        { geometry: topFlange, shade: 0.54, emissiveMask: 0.2 },
      ]);
    }
    case 'circuit': {
      // 精密阶梯式 PCB 电路板 / 硅晶圆 + 中央处理器封装 + 金手指排针
      const board = new THREE.BoxGeometry(0.98, 0.14, 0.86);
      board.translate(0, -0.5 + 0.07, 0);
      const mainDie = new THREE.BoxGeometry(0.42, 0.12, 0.42);
      mainDie.translate(-0.08, -0.5 + 0.14 + 0.06, 0);
      const capA = new THREE.BoxGeometry(0.20, 0.09, 0.22);
      capA.translate(0.28, -0.5 + 0.14 + 0.045, -0.20);
      const capB = new THREE.BoxGeometry(0.20, 0.09, 0.22);
      capB.translate(0.28, -0.5 + 0.14 + 0.045, 0.20);
      const pins = new THREE.BoxGeometry(0.10, 0.05, 0.68);
      pins.translate(-0.43, -0.5 + 0.14 + 0.025, 0);
      return mergeCargoParts([
        { geometry: board, shade: 0.82, emissiveMask: 0.4 },
        { geometry: mainDie, shade: 1.18, emissiveMask: 1.0 },
        { geometry: capA, shade: 0.48, emissiveMask: 0.3 },
        { geometry: capB, shade: 0.48, emissiveMask: 0.3 },
        { geometry: pins, shade: 1.24, emissiveMask: 0.9 },
      ]);
    }
    case 'gear': {
      // 8 齿工业机械齿轮（本体轮盘 + 凸起轴套 + 8 枚径向轮齿）
      const parts: PartSpec[] = [];
      const disc = new THREE.CylinderGeometry(0.33, 0.33, 0.26, 12);
      disc.translate(0, -0.5 + 0.13, 0);
      parts.push({ geometry: disc, shade: 0.96, emissiveMask: 0.6 });
      const hub = new THREE.CylinderGeometry(0.14, 0.16, 0.38, 10);
      hub.translate(0, -0.5 + 0.19, 0);
      parts.push({ geometry: hub, shade: 0.50, emissiveMask: 0.2 });
      for (let t = 0; t < 8; t++) {
        const angle = (t / 8) * Math.PI * 2;
        const tooth = new THREE.BoxGeometry(0.17, 0.24, 0.12);
        tooth.rotateY(-angle);
        tooth.translate(Math.cos(angle) * 0.38, -0.5 + 0.12, Math.sin(angle) * 0.38);
        parts.push({ geometry: tooth, shade: 1.14, emissiveMask: 0.8 });
      }
      return mergeCargoParts(parts);
    }
    case 'matrix': {
      // 能量矩阵晶体：深钛六角底座 + 发光多面体能量八面体水晶
      const cradle = new THREE.CylinderGeometry(0.35, 0.42, 0.14, 6);
      cradle.translate(0, -0.5 + 0.07, 0);
      const crystal = new THREE.OctahedronGeometry(0.41, 0);
      crystal.scale(0.96, 1.08, 0.96);
      crystal.rotateY(Math.PI / 4);
      crystal.translate(0, -0.5 + 0.14 + 0.42, 0);
      return mergeCargoParts([
        { geometry: cradle, shade: 0.32, emissiveMask: 0.0 },
        { geometry: crystal, shade: 1.16, emissiveMask: 1.0 },
      ]);
    }
    case 'canister': {
      // 工业压力罐/燃料棒：底环 + 柱体 + 穹顶封盖 + 顶阀 + 双道暗金属加强箍
      const base = new THREE.CylinderGeometry(0.32, 0.35, 0.10, 10);
      base.translate(0, -0.5 + 0.05, 0);
      const body = new THREE.CylinderGeometry(0.30, 0.30, 0.62, 10);
      body.translate(0, -0.5 + 0.40, 0);
      const dome = new THREE.CylinderGeometry(0.16, 0.30, 0.16, 10);
      dome.translate(0, -0.5 + 0.79, 0);
      const valve = new THREE.CylinderGeometry(0.10, 0.10, 0.08, 8);
      valve.translate(0, -0.5 + 0.91, 0);
      const bandLow = new THREE.CylinderGeometry(0.33, 0.33, 0.06, 10);
      bandLow.translate(0, -0.5 + 0.24, 0);
      const bandHigh = new THREE.CylinderGeometry(0.33, 0.33, 0.06, 10);
      bandHigh.translate(0, -0.5 + 0.58, 0);
      return mergeCargoParts([
        { geometry: base, shade: 0.44, emissiveMask: 0.0 },
        { geometry: body, shade: 1.06, emissiveMask: 1.0 },
        { geometry: dome, shade: 0.92, emissiveMask: 0.6 },
        { geometry: valve, shade: 0.46, emissiveMask: 0.0 },
        { geometry: bandLow, shade: 0.40, emissiveMask: 0.0 },
        { geometry: bandHigh, shade: 0.40, emissiveMask: 0.0 },
      ]);
    }
    case 'ore':
    default: {
      // 不规则多面体矿石簇（主矿岩 + 伴生矿块 + 晶粒碎石，锐利棱面）
      const deformRock = (raw: THREE.BufferGeometry, seed: number, offset: [number, number, number]): THREE.BufferGeometry => {
        const geom = raw.index ? raw.toNonIndexed() : raw.clone();
        const pos = geom.getAttribute('position');
        for (let i = 0; i < pos.count; i++) {
          const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
          const jitter = 1.0 + 0.18 * Math.sin(x * 7.3 + y * 11.1 + seed) * Math.cos(z * 9.7 - seed);
          const ny = Math.max(-0.5, y * jitter * 0.88 + offset[1]);
          pos.setXYZ(i, x * jitter + offset[0], ny, z * jitter + offset[2]);
        }
        pos.needsUpdate = true;
        geom.computeVertexNormals();
        raw.dispose();
        return geom;
      };
      const mainChunk = deformRock(new THREE.DodecahedronGeometry(0.38, 0), 1.3, [-0.08, -0.5 + 0.30, -0.05]);
      const sideChunk = deformRock(new THREE.DodecahedronGeometry(0.24, 0), 4.7, [0.25, -0.5 + 0.19, 0.18]);
      const shard = deformRock(new THREE.OctahedronGeometry(0.17, 0), 8.2, [-0.24, -0.5 + 0.14, 0.24]);
      return mergeCargoParts([
        { geometry: mainChunk, shade: 1.00, emissiveMask: 0.4 },
        { geometry: sideChunk, shade: 0.84, emissiveMask: 0.3 },
        { geometry: shard, shade: 1.12, emissiveMask: 0.6 },
      ]);
    }
  }
}

const ARCHETYPE_ROUGHNESS: Record<CargoArchetype, number> = {
  ingot: 0.38,
  coil: 0.40,
  circuit: 0.34,
  gear: 0.38,
  matrix: 0.24,
  canister: 0.42,
  ore: 0.78,
};

function createArchetypeMaterial(archetype: CargoArchetype): THREE.MeshStandardMaterial {
  // 保持 metalness <= 0.1（保留物品固有色高辨识度），通过每类原型粗糙度 + 部件明暗 + 克制 HDR 发光拉出工业层次。
  const material = new THREE.MeshStandardMaterial({
    roughness: ARCHETYPE_ROUGHNESS[archetype],
    metalness: 0.08,
  });
  const previous = material.onBeforeCompile.bind(material);
  const previousKey = material.customProgramCacheKey.bind(material);
  material.onBeforeCompile = (shader, renderer) => {
    previous(shader, renderer);
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        '#include <common>\nattribute float aPartShade;\nattribute float aPartEmissive;\nattribute float aCargoGlow;\nvarying float vPartShade;\nvarying float vPartEmissive;\nvarying float vCargoGlow;',
      )
      .replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvPartShade = aPartShade;\nvPartEmissive = aPartEmissive;\nvCargoGlow = aCargoGlow;',
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying float vPartShade;\nvarying float vPartEmissive;\nvarying float vCargoGlow;',
      )
      .replace(
        '#include <color_fragment>',
        '#include <color_fragment>\ndiffuseColor.rgb *= vPartShade;',
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        if (vCargoGlow > 0.01 && vPartEmissive > 0.01) {
          totalEmissiveRadiance += diffuseColor.rgb * vCargoGlow * vPartEmissive;
        }`,
      );
  };
  material.customProgramCacheKey = () => `${previousKey()}|sw-cargo-archetype-v4-${archetype}`;
  return material;
}

interface CargoBucket {
  archetype: CargoArchetype;
  baseGeometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  capacity: number;
  glow: Float32Array;
  mesh: THREE.InstancedMesh;
  count: number;
}

/**
 * 权威传送带 3D 物料合批渲染器：
 * - 按 7 类低面数工业轮廓原型（铸锭/线圈/电路板/齿轮/能量矩阵/压力罐/矿石块）分别实例化合批；
 * - 零实例的桶自动隐藏（0 draw call），支持 16,384 货位动态扩容；
 * - 移除旧版建筑上方模糊光点云（THREE.Points），由独立 GPU VFX 粒子系统接管生产氛围。
 */
export class IndustrialActivity {
  private readonly group = new THREE.Group();
  private readonly buckets: Record<CargoArchetype, CargoBucket>;
  private readonly matrix = new THREE.Matrix4();
  private readonly frame = new THREE.Matrix4();
  private readonly rotation = new THREE.Quaternion();
  private readonly position = new THREE.Vector3();
  private readonly scale = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly flowTangent = new THREE.Vector3();
  private readonly flowSide = new THREE.Vector3();
  private readonly slopeUp = new THREE.Vector3();
  private entries: CargoEntry[] = [];
  private time = 0;
  /**
   * 每档一条共享的带面行程（格）：同档带子同一相位，直段上物品才连成一条密排的流；
   * 速度与带面箭头滚速同源（`beltVisualSpeed`，1 : 2 : 5），物品看起来是「贴在带面上走」。
   */
  private readonly beltTravel: Record<1 | 2 | 3, number> = { 1: 0, 2: 0, 3: 0 };

  constructor(world: THREE.Group, private readonly radius = 100) {
    this.group.name = 'authoritative-industrial-activity';
    const buckets = {} as Record<CargoArchetype, CargoBucket>;
    for (const archetype of CARGO_ARCHETYPES) {
      const baseGeometry = buildArchetypeBaseGeometry(archetype);
      const material = createArchetypeMaterial(archetype);
      const bucket = this.createBucket(archetype, baseGeometry, material, INITIAL_BUCKET_CAPACITY);
      buckets[archetype] = bucket;
      this.group.add(bucket.mesh);
    }
    this.buckets = buckets;
    world.add(this.group);
  }

  private createBucket(
    archetype: CargoArchetype,
    baseGeometry: THREE.BufferGeometry,
    material: THREE.MeshStandardMaterial,
    capacity: number,
  ): CargoBucket {
    const geometry = baseGeometry.clone();
    const glow = new Float32Array(capacity);
    geometry.setAttribute('aCargoGlow', new THREE.InstancedBufferAttribute(glow, 1).setUsage(THREE.DynamicDrawUsage));
    const mesh = new THREE.InstancedMesh(geometry, material, capacity);
    mesh.name = `cargo-${archetype}`;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.visible = false;
    return { archetype, baseGeometry, material, capacity, glow, mesh, count: 0 };
  }

  private ensureBucketCapacity(bucket: CargoBucket, needed: number) {
    if (needed <= bucket.capacity) return;
    let nextCapacity = bucket.capacity;
    while (nextCapacity < needed && nextCapacity < CARGO_TOTAL_LIMIT) {
      nextCapacity = Math.min(CARGO_TOTAL_LIMIT, nextCapacity * 2);
    }
    const oldMesh = bucket.mesh;
    oldMesh.geometry.dispose();
    oldMesh.dispose();
    oldMesh.removeFromParent();
    const resized = this.createBucket(bucket.archetype, bucket.baseGeometry, bucket.material, nextCapacity);
    bucket.capacity = resized.capacity;
    bucket.glow = resized.glow;
    bucket.mesh = resized.mesh;
    this.group.add(bucket.mesh);
  }

  /** 按原型查询对应的 InstancedMesh（诊断/测试用）。 */
  getCargoMesh(archetype: CargoArchetype): THREE.InstancedMesh {
    return this.buckets[archetype].mesh;
  }

  /** 返回全部 7 个货物原型的 InstancedMesh。 */
  getCargoMeshes(): THREE.InstancedMesh[] {
    return CARGO_ARCHETYPES.map((archetype) => this.buckets[archetype].mesh);
  }

  /** 当前活跃渲染的货物总实例数。 */
  totalCargoCount(): number {
    let total = 0;
    for (const archetype of CARGO_ARCHETYPES) total += this.buckets[archetype].mesh.count;
    return total;
  }

  update(data: PlanetThreeData) {
    const faceSize = data.planet.surface.face_size;
    const sources = collectActivity(data);
    const fog = data.fog ?? ('bounds' in data.planet ? data.planet : undefined);
    const buildings = Object.values(data.planet.buildings ?? {}).filter(building =>
      building.owner_id === data.playerId || Boolean(fog && getFogState(fog, building.position.x, building.position.y).visible));
    const buildingTiles = new Set(Object.values(data.planet.buildings ?? {}).map(building => `${building.position.x}:${building.position.y}`));
    // 一条带子可能有多条路线（侧汇入/分拣器分支）；带上物品跟「主路线」走（第一条），
    // 否则同一格上的货物会在两条路线之间来回跳。
    const paths = new Map<string, ConveyorPath>();
    for (const path of conveyorPaths(buildings, faceSize, this.radius)) if (!paths.has(path.building.id)) paths.set(path.building.id, path);
    // 每格带子上画出的实体总数（堵住时按这个总数排队，队首贴输出端）。
    const cubeTotals = new Map<string, number>();
    for (const source of sources) {
      if (source.kind !== 'cargo') continue;
      // 同一格可能叠着地面带与高架带：按建筑 id 分开计数。
      const key = source.buildingId ?? `${source.position.x}:${source.position.y}`;
      cubeTotals.set(key, (cubeTotals.get(key) ?? 0) + Math.max(1, Math.min(source.quantity ?? 1, BELT_CARGO_MAX_PER_STACK)));
    }
    const ordinals = new Map<string, number>();
    const archetypeCounts: Record<CargoArchetype, number> = {
      ingot: 0, coil: 0, circuit: 0, gear: 0, matrix: 0, canister: 0, ore: 0,
    };
    const entries: CargoEntry[] = [];
    for (const source of sources) {
      if (source.kind !== 'cargo') continue;
      if (entries.length >= CARGO_TOTAL_LIMIT) break;
      const normal = source.normal ?? tileNormal(source.position, faceSize);
      const { east, south } = tileFrame(source.position, faceSize);
      const tangent = source.direction === 'north' ? south.negate() : source.direction === 'south' ? south
        : source.direction === 'west' ? east.negate() : east;
      const size = surfaceTileSize(this.radius, faceSize);
      const key = source.buildingId ?? `${source.position.x}:${source.position.y}`;
      const path = source.buildingId ? paths.get(source.buildingId) : undefined;
      // 堵塞判定：停机、服务端 blocked_ticks（带上有货却一直没动出去）、或输出方向是
      // 死头（既没有连接的带体，也没有建筑能接货）。正对分拣器的带子拓扑上不连带体，
      // 但分拣器会从带上取货，不能画成堵死。
      const deadEnd = path !== undefined && !path.connected.has(path.output)
        && !buildingTiles.has(neighborTile(path, faceSize));
      const blocked = !source.active || (source.blockedTicks ?? 0) > 0 || deadEnd;
      const ordinal = ordinals.get(key) ?? 0;
      const quantity = Math.max(1, Math.min(source.quantity ?? 1, BELT_CARGO_MAX_PER_STACK));
      const archetype = classifyCargoArchetype(source.itemId);
      const color = itemColor(source.color);
      const glow = cargoGlowFactor(source.itemId);
      const beltCargoCount = cubeTotals.get(key) ?? 1;
      for (let cargoIndex = 0; cargoIndex < quantity; cargoIndex++) {
        if (entries.length >= CARGO_TOTAL_LIMIT) break;
        entries.push({
          source, archetype, color, glow, normal, tangent, size, path,
          cargoOrdinal: ordinal + cargoIndex, beltCargoCount, blocked,
        });
        archetypeCounts[archetype]++;
      }
      ordinals.set(key, ordinal + quantity);
    }
    for (const archetype of CARGO_ARCHETYPES) {
      this.ensureBucketCapacity(this.buckets[archetype], archetypeCounts[archetype]);
    }
    this.entries = entries;
  }

  animate(dt: number, _time: number, options: ActivityOptions = {}) {
    const step = Math.min(Math.max(dt, 0), .1);
    if (!options.paused && !options.reducedMotion) {
      this.time += step;
      for (const tier of [1, 2, 3] as const) {
        this.beltTravel[tier] = (this.beltTravel[tier] + step * beltVisualSpeed(`conveyor_belt_mk${tier}`)) % 1;
      }
    }
    for (const archetype of CARGO_ARCHETYPES) this.buckets[archetype].count = 0;

    if (options.buildings !== false) {
      for (const entry of this.entries) {
        const bucket = this.buckets[entry.archetype];
        if (bucket.count >= bucket.capacity) continue;
        const { source, color, glow, normal, tangent, size } = entry;
        const total = Math.max(1, entry.beltCargoCount);
        // 堵塞：不前进，向后堆到输出端：队首（ordinal 0）离输出端口最近。
        const phase = entry.blocked ? 1 - (entry.cargoOrdinal + .5) / total
          : (this.beltTravel[beltTier(entry.path?.building.type ?? '')] + entry.cargoOrdinal / total) % 1;
        if (entry.path) {
          const u = phase, p = entry.path.point(u);
          const up = p.clone().normalize();
          // 朝向随流向：弯道与立交坡道上沿切向平滑对准，物品紧贴带面坡度。
          const before = entry.path.point(Math.max(0, u - .002));
          const after = entry.path.point(Math.min(1, u + .002));
          this.flowTangent.copy(after).sub(before);
          if (this.flowTangent.lengthSq() < 1e-12) this.flowTangent.copy(entry.path.point(1)).sub(entry.path.point(0));
          this.flowTangent.normalize();
          this.flowSide.crossVectors(this.flowTangent, up).normalize();
          this.slopeUp.crossVectors(this.flowSide, this.flowTangent).normalize();
          this.position.copy(p).addScaledVector(this.slopeUp, size * BELT_CARGO_LIFT);
          this.frame.makeBasis(this.flowTangent, this.slopeUp, this.flowSide);
          this.rotation.setFromRotationMatrix(this.frame);
        } else {
          // 非带体建筑（conveyor buffer）：沿输出方向在地面上排开，堵住时同样堆到放货端。
          const moving = !entry.blocked && Boolean(source.direction) && !['auto', ''].includes(source.direction!);
          const offset = moving ? phase - .5 : .5 - (entry.cargoOrdinal + .5) / total;
          this.position.copy(normal).multiplyScalar(this.radius + size * .29).addScaledVector(tangent, offset * size * .95);
          this.rotation.setFromUnitVectors(this.up, normal);
        }
        this.scale.setScalar(size * BELT_CARGO_CELL);
        this.matrix.compose(this.position, this.rotation, this.scale);
        const slot = bucket.count++;
        bucket.glow[slot] = glow;
        bucket.mesh.setMatrixAt(slot, this.matrix);
        bucket.mesh.setColorAt(slot, color);
      }
    }

    for (const archetype of CARGO_ARCHETYPES) {
      const bucket = this.buckets[archetype];
      bucket.mesh.count = bucket.count;
      bucket.mesh.visible = bucket.count > 0;
      if (bucket.count > 0) {
        bucket.mesh.instanceMatrix.needsUpdate = true;
        if (bucket.mesh.instanceColor) bucket.mesh.instanceColor.needsUpdate = true;
        const glowAttr = bucket.mesh.geometry.getAttribute('aCargoGlow');
        if (glowAttr) glowAttr.needsUpdate = true;
      }
    }
  }

  destroy() {
    this.group.removeFromParent();
    for (const archetype of CARGO_ARCHETYPES) {
      const bucket = this.buckets[archetype];
      bucket.mesh.geometry.dispose();
      bucket.mesh.dispose();
      bucket.baseGeometry.dispose();
      bucket.material.dispose();
    }
    this.entries = [];
  }
}

/** 带子在输出方向上的邻居格（处理旋转立方体接缝）。 */
function neighborTile(path: ConveyorPath, faceSize: number): string {
  const step = surfaceStep(path.building.position, path.output, faceSize);
  return `${step.tile.x}:${step.tile.y}`;
}

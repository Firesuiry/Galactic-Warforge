import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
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

interface SourcePosition {
  source: ActivitySource;
  color: THREE.Color;
  normal: THREE.Vector3;
  tangent: THREE.Vector3;
  size: number;
  /** 该方块在这一格带子上的序号（0 = 队首，离输出端最近）与这格画出的方块总数。 */
  cargoOrdinal: number;
  beltCargoCount: number;
  /** 带上货物堵住了：不前进，向输出端排队堆叠。 */
  blocked: boolean;
  prior?: THREE.Vector3;
  path?: ConveyorPath;
}
const LIMIT = 4096;
/**
 * 单格物料方块的目标边长（cell）：DSP 式「带上的小物件」——0.24 cell，远小于带面宽（0.47 cell），
 * 一格内密排 4 个、朝流动方向、坐在带面上。
 */
export const BELT_CARGO_CELL = .24;

function beltTier(type: string): 1 | 2 | 3 {
  const tier = logisticsTier(type);
  return tier === 'pile' ? 1 : tier;
}
/** 单堆最多画几个方块：一格 1 cell 的行程里 0.24 cell 的方块按 .25 间距密排，正好 4 个。 */
export const BELT_CARGO_MAX_PER_STACK = 4;
/** 物品中心离带体中心线的高度 = 带面顶 + 半边长（坐在带面上，不能陷进带面）。 */
const BELT_CARGO_LIFT = BELT_DECK_TOP + BELT_CARGO_CELL / 2;

/** 高能/矩阵类物品在传送带上触发克制 HDR 发光（与矩阵研究站/能源体系一致）。 */
function cargoGlowFactor(itemId?: string): number {
  if (!itemId) return 0;
  if (/matrix|photon|antimatter|deuteron|graviton|strange_matter|quantum|casimir|fuel_rod|plasma|energy|cell|warper/.test(itemId)) {
    return EMISSIVE_TIERS.indicator;
  }
  if (/circuit|processor|microcrystalline|coil|electromagnetic/.test(itemId)) {
    return EMISSIVE_TIERS.subtle * 0.65;
  }
  return 0;
}

/** 物品形状编码（写入每实例 attribute，零额外 draw call 实现按品类的轮廓辨识）。 */
function cargoShapeCode(itemId?: string): number {
  if (!itemId) return 0;
  if (/matrix|photon|antimatter|deuteron|graviton|strange_matter|quantum|casimir|circuit|processor|chip|lens|warper/.test(itemId)) return 3;
  if (/coil|ring|gear|motor|turbine|canister|barrel|tank|fuel|cell|plasma/.test(itemId)) return 2;
  if (/ingot|plate|steel|beam|glass|stone_brick|magnet|silicon|titanium_alloy/.test(itemId)) return 1;
  return 0;
}

function createCargoGeometry(styleArray: Float32Array): THREE.BufferGeometry {
  // 倒角工业货箱/料块几何：取代尖锐普通方盒，近景捕捉倒角高光；每实例按 aCargoStyle 变形为矿块/金属锭/圆柱筒/矩阵核。
  const geometry = new RoundedBoxGeometry(1, 1, 1, 2, 0.14);
  geometry.setAttribute('aCargoStyle', new THREE.InstancedBufferAttribute(styleArray, 2).setUsage(THREE.DynamicDrawUsage));
  return geometry;
}

function createCargoMaterial(): THREE.MeshStandardMaterial {
  // 保持 metalness <= 0.1（保留物品固有色辨识度），降低粗糙度 + 按品类轮廓变形 + 凹槽/边棱高光 + 矩阵/能源 HDR 发光。
  const material = new THREE.MeshStandardMaterial({ roughness: .42, metalness: .08 });
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aCargoStyle;\nvarying vec3 vCargoLocal;\nvarying vec2 vCargoStyle;')
      .replace('#include <begin_vertex>', /* glsl */`
        #include <begin_vertex>
        vCargoLocal = position;
        vCargoStyle = aCargoStyle;
        float cShape = aCargoStyle.y;
        // 所有变形保持底面 (-0.5) 严格贴合带面顶，不浮空不穿模。
        if (cShape > 0.5 && cShape < 1.5) {
          // 金属锭/板材：扁长梯形棱柱（顶面略收窄，一眼区分锭与矿块）
          float topTaper = mix(1.0, 0.86, clamp(transformed.y + 0.5, 0.0, 1.0));
          transformed.x *= 1.12 * topTaper;
          transformed.z *= 0.78 * topTaper;
          transformed.y = -0.5 + (transformed.y + 0.5) * 0.68;
        } else if (cShape >= 1.5 && cShape < 2.5) {
          // 线圈/齿轮/燃料罐：将方截面平滑拉圆为工业圆柱筒
          float rMax = max(abs(transformed.x), abs(transformed.z));
          float rLen = max(length(transformed.xz), 0.0001);
          transformed.xz = mix(transformed.xz, transformed.xz * (rMax / rLen), 0.78) * 0.94;
          transformed.y = -0.5 + (transformed.y + 0.5) * 0.92;
        } else if (cShape >= 2.5) {
          // 矩阵/芯片/能源核心：规整精密立方体（微缩居中凸显棱框）
          transformed.xz *= 0.94;
          transformed.y = -0.5 + (transformed.y + 0.5) * 0.94;
        } else {
          // 原始矿石：顶部微敛的自然矿块轮廓
          float oreTaper = mix(1.02, 0.78, clamp(transformed.y + 0.5, 0.0, 1.0));
          transformed.xz *= oreTaper;
          transformed.y = -0.5 + (transformed.y + 0.5) * 0.86;
        }
      `);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vCargoLocal;\nvarying vec2 vCargoStyle;')
      .replace('#include <color_fragment>', /* glsl */`
        #include <color_fragment>
        vec3 cAbs = abs(vCargoLocal);
        float cEdge = smoothstep(0.32, 0.49, max(cAbs.x, max(cAbs.y, cAbs.z)));
        float cShape = vCargoStyle.y;
        float cBand = 1.0 - smoothstep(0.05, 0.12, abs(vCargoLocal.y));
        float cSide = 1.0 - smoothstep(0.36, 0.46, cAbs.y);
        float cGroove = cBand * cSide;
        if (cShape >= 2.5) {
          // 矩阵/芯片：外框偏暗钛金属、中心窗透出高亮色
          float cFrame = smoothstep(0.28, 0.42, max(cAbs.x, max(cAbs.y, cAbs.z)));
          diffuseColor.rgb *= mix(1.12, 0.62, cFrame * 0.78);
        } else if (cShape >= 1.5) {
          // 圆柱/线圈：双道金属箍筋高光
          float cRib = 1.0 - smoothstep(0.04, 0.09, abs(abs(vCargoLocal.y) - 0.24));
          diffuseColor.rgb *= mix(0.95, 1.18, cRib * 0.65) * mix(1.0, 0.74, cGroove * 0.55);
        } else if (cShape >= 0.5) {
          // 金属锭：顶部压印微槽 + 边缘拉丝高光
          float cStamp = (1.0 - smoothstep(0.18, 0.28, cAbs.x)) * (1.0 - smoothstep(0.16, 0.24, cAbs.z)) * smoothstep(0.35, 0.48, vCargoLocal.y);
          diffuseColor.rgb *= mix(0.96, 1.15, cEdge * 0.58) * mix(1.0, 0.78, cStamp * 0.65);
        } else {
          // 矿石块：粗砺微棱明暗对比
          float cFacet = sin(vCargoLocal.x * 13.0 + vCargoLocal.z * 9.0) * sin(vCargoLocal.y * 11.0);
          diffuseColor.rgb *= (0.94 + cFacet * 0.10) * mix(0.92, 1.08, cEdge * 0.45);
        }
      `)
      .replace('#include <emissivemap_fragment>', /* glsl */`
        #include <emissivemap_fragment>
        if (vCargoStyle.x > 0.01) {
          // diffuseColor.rgb 已包含 InstancedMesh 物品线性色，矩阵/高能件顶部核心与边槽透出克制 HDR 辉光。
          float cCore = smoothstep(0.42, 0.10, length(vCargoLocal.xz));
          totalEmissiveRadiance += diffuseColor.rgb * vCargoStyle.x * (0.55 + 0.70 * cCore);
        }
      `);
  };
  material.customProgramCacheKey = () => 'industrial-belt-cargo-v3';
  return material;
}

/** Two draw calls at most: instanced physical cargo plus a single soft particle cloud. */
export class IndustrialActivity {
  private readonly group = new THREE.Group();
  private readonly cargoStyle = new Float32Array(LIMIT * 2);
  private readonly cargo = new THREE.InstancedMesh(createCargoGeometry(this.cargoStyle), createCargoMaterial(), LIMIT);
  private readonly particles: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private readonly positions = new Float32Array(LIMIT * 3);
  private readonly colors = new Float32Array(LIMIT * 3);
  private readonly sizes = new Float32Array(LIMIT);
  private readonly matrix = new THREE.Matrix4();
  private readonly frame = new THREE.Matrix4();
  private readonly rotation = new THREE.Quaternion();
  private readonly position = new THREE.Vector3();
  private readonly scale = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly flowTangent = new THREE.Vector3();
  private readonly flowSide = new THREE.Vector3();
  private entries: SourcePosition[] = [];
  private observations = new Map<string, THREE.Vector3>();
  private time = 0;
  /**
   * 每档一条共享的带面行程（格）：同档带子同一相位，直段上物品才连成一条密排的流；
   * 速度与带面箭头滚速同源（`beltVisualSpeed`，1 : 2 : 5），物品看起来是「贴在带面上走」。
   */
  private readonly beltTravel: Record<1 | 2 | 3, number> = { 1: 0, 2: 0, 3: 0 };
  private readonly slopeUp = new THREE.Vector3();
  private snapshotAge = 0;
  private lastTick: number | undefined;

  constructor(world: THREE.Group, private readonly radius = 100) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(this.colors, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('particleSize', new THREE.BufferAttribute(this.sizes, 1).setUsage(THREE.DynamicDrawUsage));
    const material = new THREE.ShaderMaterial({
      vertexColors: true, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
      vertexShader: `attribute float particleSize; varying vec3 tint; void main(){ tint=color; vec4 view=modelViewMatrix*vec4(position,1.); gl_Position=projectionMatrix*view; gl_PointSize=clamp(particleSize*650./max(.01,-view.z),1.,24.); }`,
      fragmentShader: `varying vec3 tint; void main(){ float r=length(gl_PointCoord-.5)*2.; if(r>1.) discard; gl_FragColor=vec4(tint,pow(1.-r,2.)*.7); }`,
    });
    this.particles = new THREE.Points(geometry, material);
    this.particles.frustumCulled = false;
    this.cargo.frustumCulled = false;
    this.cargo.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.cargo.count = 0;
    geometry.setDrawRange(0, 0);
    this.group.name = 'authoritative-industrial-activity';
    this.group.add(this.cargo, this.particles);
    world.add(this.group);
  }

  update(data: PlanetThreeData) {
    const faceSize = data.planet.surface.face_size;
    const tick = data.runtime?.tick ?? ('tick' in data.planet ? data.planet.tick as number : undefined);
    const newSnapshot = tick !== this.lastTick;
    const nextObservations = new Map<string, THREE.Vector3>();
    const sources = collectActivity(data).slice(0, LIMIT);
    const fog = data.fog ?? ('bounds' in data.planet ? data.planet : undefined);
    const buildings = Object.values(data.planet.buildings ?? {}).filter(building =>
      building.owner_id === data.playerId || Boolean(fog && getFogState(fog, building.position.x, building.position.y).visible));
    const buildingTiles = new Set(Object.values(data.planet.buildings ?? {}).map(building => `${building.position.x}:${building.position.y}`));
    // 一条带子可能有多条路线（侧汇入/分拣器分支）；带上物品跟「主路线」走（第一条），
    // 否则同一格上的货物会在两条路线之间来回跳。
    const paths = new Map<string, ConveyorPath>();
    for (const path of conveyorPaths(buildings, faceSize, this.radius)) if (!paths.has(path.building.id)) paths.set(path.building.id, path);
    // 每格带子上画出的方块总数（堵住时按这个总数排队，队首贴输出端）。
    const cubeTotals = new Map<string, number>();
    for (const source of sources) if (source.kind === 'cargo') {
      // 同一格可能叠着地面带与高架带：按建筑 id 分开计数。
      const key = source.buildingId ?? `${source.position.x}:${source.position.y}`;
      cubeTotals.set(key, (cubeTotals.get(key) ?? 0) + Math.max(1, Math.min(source.quantity ?? 1, BELT_CARGO_MAX_PER_STACK)));
    }
    const ordinals = new Map<string, number>();
    const entries: SourcePosition[] = [];
    for (const source of sources) {
      const normal = source.normal ?? tileNormal(source.position, faceSize);
      const { east, south } = tileFrame(source.position, faceSize);
      const tangent = source.direction === 'north' ? south.negate() : source.direction === 'south' ? south
        : source.direction === 'west' ? east.negate() : east;
      const size = surfaceTileSize(this.radius, faceSize);
      // 同一格可能叠着地面带与高架带：按建筑 id 分开计数。
      const key = source.buildingId ?? `${source.position.x}:${source.position.y}`;
      const prior = this.observations.get(source.id);
      if (source.kind === 'flight') nextObservations.set(source.id, normal.clone());
      const path = source.buildingId ? paths.get(source.buildingId) : undefined;
      const base = { source, color: itemColor(source.color), normal, tangent, size, path,
        prior: source.kind === 'flight' && prior && prior.distanceToSquared(normal) > 1e-12 ? prior : undefined };
      if (source.kind !== 'cargo') { entries.push({ ...base, cargoOrdinal: 0, beltCargoCount: 1, blocked: false }); continue; }
      // 堵塞判定：停机、服务端 blocked_ticks（带上有货却一直没动出去）、或输出方向是
      // 死头（既没有连接的带体，也没有建筑能接货）。正对分拣器的带子拓扑上不连带体，
      // 但分拣器会从带上取货，不能画成堵死。
      const deadEnd = path !== undefined && !path.connected.has(path.output)
        && !buildingTiles.has(neighborTile(path, faceSize));
      const blocked = !source.active || (source.blockedTicks ?? 0) > 0 || deadEnd;
      const ordinal = ordinals.get(key) ?? 0;
      const quantity = Math.max(1, Math.min(source.quantity ?? 1, BELT_CARGO_MAX_PER_STACK));
      for (let cargoIndex = 0; cargoIndex < quantity; cargoIndex++) {
        entries.push({ ...base, cargoOrdinal: ordinal + cargoIndex, beltCargoCount: cubeTotals.get(key) ?? 1, blocked });
      }
      ordinals.set(key, ordinal + quantity);
    }
    this.entries = entries;
    if (newSnapshot) { this.observations = nextObservations; this.snapshotAge = 0; this.lastTick = tick; }
  }

  animate(dt: number, _time: number, options: ActivityOptions = {}) {
    const step = Math.min(Math.max(dt, 0), .1);
    if (!options.paused && !options.reducedMotion) {
      this.time += step;
      for (const tier of [1, 2, 3] as const) this.beltTravel[tier] = (this.beltTravel[tier] + step * beltVisualSpeed(`conveyor_belt_mk${tier}`)) % 1;
    }
    if (!options.paused) this.snapshotAge += Math.max(0, dt);
    let cargoCount = 0, particleCount = 0;
    const point = (position: THREE.Vector3, color: THREE.Color, size: number) => {
      if (particleCount >= LIMIT) return;
      position.toArray(this.positions, particleCount * 3);
      color.toArray(this.colors, particleCount * 3);
      this.sizes[particleCount++] = size;
    };
    for (const entry of this.entries) {
      const { source, color, normal, tangent, size } = entry;
      if (source.kind === 'flight' ? options.logistics === false : options.buildings === false) continue;
      if (source.kind === 'energy' && options.power === false) continue;
      if (source.kind === 'cargo') {
        const total = Math.max(1, entry.beltCargoCount);
        // 堵塞：不前进，向后堆到输出端：队首（ordinal 0）离输出端口最近。
        const phase = entry.blocked ? 1 - (entry.cargoOrdinal + .5) / total
          : (this.beltTravel[beltTier(entry.path?.building.type ?? '')] + entry.cargoOrdinal / total) % 1;
        if (entry.path) {
          const u = phase, p = entry.path.point(u);
          const up = p.clone().normalize();
          // 朝向随流向：弯道上用 u±ε 的切向，物品不能还是正南正北的方盒。
          const before = entry.path.point(Math.max(0, u - .002));
          const after = entry.path.point(Math.min(1, u + .002));
          this.flowTangent.copy(after).sub(before);
          if (this.flowTangent.lengthSq() < 1e-12) this.flowTangent.copy(entry.path.point(1)).sub(entry.path.point(0));
          this.flowTangent.normalize();
          // 坡道上切向带径向分量：物品跟着带面倾斜（局部 +X 沿流向、+Y 垂直带面），平段上退化成水平。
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
        this.cargoStyle[cargoCount * 2] = cargoGlowFactor(source.itemId);
        this.cargoStyle[cargoCount * 2 + 1] = cargoShapeCode(source.itemId);
        this.cargo.setMatrixAt(cargoCount, this.matrix);
        this.cargo.setColorAt(cargoCount++, color);
      } else if (source.kind === 'flight') {
        // Exhaust follows the authoritative flight phase. Tapered wake uses only observed displacement,
        // expires after one second without new state, and never predicts a target or creates cargo.
        const alt = this.radius + size * (source.altitude ?? .5);
        point(this.position.copy(normal).multiplyScalar(alt), color, size * .20);
        if (entry.prior && this.snapshotAge < 1 && !options.reducedMotion) for (let i = 1; i <= 6; i++) {
          const fade = 1 - i / 7;
          point(this.position.copy(normal).lerp(entry.prior, i / 9).normalize().multiplyScalar(alt), color, size * .16 * fade * fade);
        }
      } else {
        const pulse = .7 + Math.sin(this.time * 2.8) * .3;
        const count = options.reducedMotion ? 1 : source.kind === 'energy' ? 2 : 3;
        for (let i = 0; i < count; i++) {
          const drift = (this.time * .35 + i / count) % 1;
          const hot = source.kind === 'heat' || source.kind === 'process';
          const height = hot ? .8 + drift * .65 : source.kind === 'mining' ? .2 + drift * .25 : .65 + i * .14;
          this.position.copy(normal).multiplyScalar(this.radius + size * height);
          if (source.kind !== 'energy') this.position.addScaledVector(tangent, Math.sin(i * 3 + this.time) * size * .1);
          point(this.position, color, size * (hot ? .3 : .14) * pulse);
        }
      }
    }
    this.cargo.count = cargoCount;
    this.cargo.instanceMatrix.needsUpdate = true;
    if (this.cargo.instanceColor) this.cargo.instanceColor.needsUpdate = true;
    const styleAttr = this.cargo.geometry.getAttribute('aCargoStyle');
    if (styleAttr) styleAttr.needsUpdate = true;
    for (const attribute of ['position', 'color', 'particleSize']) this.particles.geometry.getAttribute(attribute).needsUpdate = true;
    this.particles.geometry.setDrawRange(0, particleCount);
  }

  destroy() {
    this.group.removeFromParent();
    this.cargo.geometry.dispose();
    (this.cargo.material as THREE.Material).dispose();
    this.cargo.dispose();
    this.particles.geometry.dispose();
    this.particles.material.dispose();
    this.entries = [];
    this.observations.clear();
  }
}

/** 带子在输出方向上的邻居格（处理旋转立方体接缝）。 */
function neighborTile(path: ConveyorPath, faceSize: number): string {
  const step = surfaceStep(path.building.position, path.output, faceSize);
  return `${step.tile.x}:${step.tile.y}`;
}

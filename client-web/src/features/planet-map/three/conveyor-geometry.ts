import * as THREE from 'three';
import { surfaceFace, surfaceOffset, surfaceStep, type SurfaceDirection } from '@shared/surface';
import type { Building, ConveyorDirection, PortDirection } from '@shared/types';
import type { TilePoint } from '../model';
import { getBuildingFootprint } from '../model';
import { BELT_LEVEL_HEIGHT, MAX_BELT_ELEVATION, beltElevation, beltVisualSpeed, logisticsTier, occupiesGround } from '../logistics-tier';
import { beltDeckTexture, getLogisticsTextureAnisotropy, setLogisticsTextureAnisotropy } from './logistics-marks';
import { createPbrMaterial, industrialMaterialsReady, materialTextures, onIndustrialMaterialsReady } from './industrial-materials';
import { surfaceTileSize, tileFrame, tileNormal } from './projection';

const directions: SurfaceDirection[] = ['north', 'east', 'south', 'west'];
const opposite: Record<SurfaceDirection, SurfaceDirection> = { north: 'south', east: 'west', south: 'north', west: 'east' };
const offsets = { north: [0, -1], east: [1, 0], south: [0, 1], west: [-1, 0] } as const;
const cardinal = (direction: ConveyorDirection | undefined): direction is SurfaceDirection => directions.includes(direction as SurfaceDirection);
const key = (tile: TilePoint, elevation = 0) => `${tile.x}:${tile.y}@${elevation}`;
const isPureBelt = (building: Pick<Building, 'type'>) => building.type.startsWith('conveyor_belt_');
const isTransportBuilding = (building: Pick<Building, 'type' | 'conveyor'>) => Boolean(building.conveyor && (isPureBelt(building) || building.type === 'automatic_piler' || building.type === 'splitter'));

/**
 * DSP 式带体剖面（第 19 轮，单位 cell，带体中心线 x=0、带体基准 y=0）。
 *
 * DSP 的带子是**低矮的金属带体**：两侧只比带面高一点点的金属边，带面上滚动分档色箭头。
 * 第 18 轮的高白护栏 + 白横条读成「水槽」，本轮压矮：侧栏只比带面高 .038，侧栏顶一条亮金属边
 * 是远景的识别线，带面上的档位色 chevron 是流向与档位的识别。
 */
export const BELT_BODY_HALF = .30;        // 带体外沿半宽
export const BELT_BODY_BOTTOM = -.02;     // 带体底面（略入地）
export const BELT_SKIRT_HALF = .285;      // 底部收边（向内收一点，侧面不显方盒）
export const BELT_SKIRT_TOP = .035;       // 收边上沿 = 侧壁下沿
export const BELT_RAIL_INNER = .255;      // 侧栏内沿
export const BELT_RAIL_OUTER = .30;       // 侧栏外沿
export const BELT_RAIL_TOP = .128;        // 侧栏顶（亮金属边）
export const BELT_DECK_HALF = .24;        // 带面半宽
export const BELT_DECK_TOP = .09;         // 带面上表面（物品坐在这个高度）
/** 带体总宽，略窄于 1 cell 的 .86 建筑占地。 */
export const BELT_TOTAL_WIDTH = BELT_RAIL_OUTER * 2;
/** 带体基准离球面半径的高度：底面 = .045 − .02 = .025，与建筑底座同一地面（旧值 .19 让带子悬空 .17 格）。 */
export const BELT_BASE_LIFT = .045;
/** 侧面汇入开口的半宽（= 支带外沿半宽）：主带侧栏在这段被切开。 */
const MERGE_OPENING_HALF = BELT_RAIL_OUTER;
/** 支带带面探进主带带面的长度（盖住主带带面边缘的深色边带）。 */
const MERGE_DECK_TONGUE = .05;

export interface ConveyorPath {
  building: Building;
  input: SurfaceDirection;
  output: SurfaceDirection;
  connected: ReadonlySet<SurfaceDirection>;
  /** 本格所在层（0 = 地面）。 */
  elevation: number;
  /** Surface-space centerline (incl. elevation/ramps); both adjacent tiles return the exact same boundary point. */
  point: (fraction: number) => THREE.Vector3;
  side: (fraction: number) => THREE.Vector3;
}

/** 一条带的下游/上游链接：方向是本格自己的面内方向，elevation 是对端所在层。 */
interface BeltLink { direction: SurfaceDirection; elevation: number }

/**
 * 端盖只画在真正的端点：输入/输出方向和邻居（或建筑端口）断开时封口，
 * 连接方向透传给邻居带体（相邻两格端口严丝合缝，不能有夹在中间的挡板）。
 */
export function conveyorCaps(path: ConveyorPath) {
  return { start: !path.connected.has(path.input), end: !path.connected.has(path.output) };
}

/** The server accepts side merges unless input explicitly specifies a turn. */
function allowsInput(building: Building, direction: SurfaceDirection) {
  if (building.splitter) return building.splitter.input_directions.includes(direction);
  const { input, output } = building.conveyor!;
  if (cardinal(input) && input !== output && (!cardinal(output) || input !== opposite[output])) return direction === input;
  return direction !== output;
}

/**
 * 带与带之间的链接（第 19 轮契约 §3.3，与服务端同一算法）：
 *
 * 1. 同层：邻格同一层的运输建筑接受这一侧输入 → 连；
 * 2. 坡道（同层没连上时，源是任意运输建筑）：邻格 a−1、a+1 层的**纯传送带**，且它的输出方向就是本次行进方向
 *    （直行延续，坡道上不转弯、不侧汇）并接受来自背后的输入 → 连；
 * 3. 否则死头。
 *
 * 地面层（0）之外只有纯传送带；分流器/集装机/建筑 IO 都只在地面层。
 */
function resolveBeltLinks(belts: readonly Building[], faceSize: number) {
  const byLayer = new Map<string, Building>();
  for (const building of belts) byLayer.set(key(building.position, beltElevation(building)), building);
  const inputs = new Map<string, BeltLink[]>(), outputs = new Map<string, BeltLink[]>();
  for (const building of belts) { inputs.set(building.id, []); outputs.set(building.id, []); }
  for (const building of belts) {
    const elevation = beltElevation(building);
    const output = building.conveyor!.output;
    for (const direction of directions) {
      if (building.splitter ? !building.splitter.output_directions.includes(direction) : cardinal(output) && output !== direction) continue;
      const step = surfaceStep(building.position, direction, faceSize);
      const back = opposite[step.direction];
      let target: Building | undefined;
      const level = byLayer.get(key(step.tile, elevation));
      if (level && level.owner_id === building.owner_id && allowsInput(level, back)
        // auto 输出不回灌给正对着自己输出的邻居。
        && !(!building.splitter && !cardinal(output) && !level.splitter && cardinal(level.conveyor!.output) && level.conveyor!.output === back)) {
        target = level;
      } else {
        // 源不限（分流器/集装机/auto 带都能接坡道），只约束目标 B 是直行延续的纯传送带（服务端 conveyorDownstreamAt）。
        for (const ramp of [elevation - 1, elevation + 1]) {
          if (ramp < 0 || ramp > MAX_BELT_ELEVATION) continue;
          const candidate = byLayer.get(key(step.tile, ramp));
          if (!candidate || !isPureBelt(candidate) || candidate.owner_id !== building.owner_id) continue;
          if (candidate.conveyor!.output !== step.direction || !allowsInput(candidate, back)) continue;
          target = candidate;
          break;
        }
      }
      if (!target) continue;
      outputs.get(building.id)!.push({ direction, elevation: beltElevation(target) });
      inputs.get(target.id)!.push({ direction: back, elevation });
    }
  }
  return { inputs, outputs };
}

/** Callers pass ONLY player-owned or currently visible buildings. Never infer an unseen belt. */
export function conveyorPaths(buildings: readonly Building[], faceSize: number, radius = 100): ConveyorPath[] {
  return conveyorLayout(buildings, faceSize, radius).paths;
}

interface SideMerge { path: ConveyorPath; direction: SurfaceDirection }

/** 路线 + 侧面汇入（汇入只在同层，渲染成 T 形接头，不再画成一条穿过主带的弯道）。 */
function conveyorLayout(buildings: readonly Building[], faceSize: number, radius = 100) {
  const belts = buildings.filter(building => isTransportBuilding(building));
  const { inputs, outputs } = resolveBeltLinks(belts, faceSize);
  const groundBelts = new Map(belts.filter(building => beltElevation(building) === 0).map(building => [`${building.position.x}:${building.position.y}`, building]));
  const machinePorts = new Map<string, Set<SurfaceDirection>>(belts.map(building => [building.id, new Set()]));
  // Building I/O is real transport too. Match its public ports and ownership,
  // including offset ports and rotated cube seams, instead of capping the belt
  // short of a connected miner, factory or depot. Sorters keep their arm gap.
  for (const machine of buildings) {
    if (isTransportBuilding(machine)) continue;
    const ports: { offset: TilePoint; direction: PortDirection; side?: SurfaceDirection }[] = [];
    const fractionation = machine.fractionation, coater = machine.spray_coater;
    if (machine.logistics_station) {
      for (const [side, port] of Object.entries(machine.logistics_station.belt_ports ?? {})) {
        if (port) ports.push({ offset: { x: 0, y: 0 }, direction: port.mode, side: side as SurfaceDirection });
      }
    } else if (fractionation) {
      ports.push({ offset: { x: 0, y: 0 }, direction: 'input', side: fractionation.input_direction },
        { offset: { x: 0, y: 0 }, direction: 'output', side: fractionation.hydrogen_direction },
        { offset: { x: 0, y: 0 }, direction: 'output', side: fractionation.deuterium_direction });
    } else if (coater) {
      ports.push({ offset: { x: 0, y: 0 }, direction: 'input', side: coater.input_direction },
        { offset: { x: 0, y: 0 }, direction: 'input', side: coater.reagent_direction },
        { offset: { x: 0, y: 0 }, direction: 'output', side: coater.output_direction });
    } else if (machine.storage) ports.push(...(machine.runtime?.params?.io_ports ?? []));
    for (const port of ports) {
      const origin = surfaceOffset(machine.position, port.offset.x, port.offset.y, faceSize);
      for (const direction of port.side ? [port.side] : directions) {
        const step = surfaceStep(origin, direction, faceSize);
        const belt = groundBelts.get(`${step.tile.x}:${step.tile.y}`);
        if (!belt || belt.splitter || belt.owner_id !== machine.owner_id) continue;
        const towardMachine = opposite[step.direction];
        const feedsMachine = port.direction !== 'output' && (belt.conveyor!.output === towardMachine
          || Boolean(port.side && belt.conveyor!.output === 'auto'));
        const feedsBelt = port.direction !== 'input' && allowsInput(belt, towardMachine);
        if (!feedsMachine && !feedsBelt) continue;
        const list = (feedsMachine ? outputs : inputs).get(belt.id)!;
        if (!list.some(link => link.direction === towardMachine)) list.push({ direction: towardMachine, elevation: 0 });
        machinePorts.get(belt.id)!.add(towardMachine);
      }
    }
  }
  const paths: ConveyorPath[] = [];
  const merges: SideMerge[] = [];
  const size = surfaceTileSize(radius, faceSize);
  const base = radius + size * BELT_BASE_LIFT;
  for (const building of belts) {
    const incoming = inputs.get(building.id)!, outgoing = outputs.get(building.id)!;
    const elevation = beltElevation(building);
    const output = cardinal(building.conveyor!.output) ? building.conveyor!.output : outgoing[0]?.direction ?? 'east';
    const incomingDirections = incoming.map(link => link.direction);
    const configured = building.conveyor!.input;
    // 主输入：直行优先（背后来的），其次是显式配置的转弯输入，再其次第一条汇入；其余同层汇入都是侧面汇入。
    const main = incomingDirections.includes(opposite[output]) ? opposite[output]
      : cardinal(configured) && incomingDirections.includes(configured) ? configured
      : incomingDirections[0] ?? (cardinal(configured) && configured !== output ? configured : opposite[output]);
    const connected = new Set([...incomingDirections, ...outgoing.map(link => link.direction)]);
    const linkedElevation = (direction: SurfaceDirection) =>
      [...incoming, ...outgoing].find(link => link.direction === direction)?.elevation ?? elevation;
    const routes: [SurfaceDirection, SurfaceDirection][] = building.splitter
      ? building.splitter.input_directions.flatMap(start => building.splitter!.output_directions.map(end => [start, end] as [SurfaceDirection, SurfaceDirection]))
      : [[main, output]];
    const sides: SurfaceDirection[] = [];
    if (!building.splitter) {
      for (const port of incomingDirections) if (port !== main && port !== output && !sides.includes(port)) sides.push(port);
      for (const link of outgoing) if (link.direction !== output && link.direction !== main) routes.push([main, link.direction]);
    }
    const face = surfaceFace(building.position, faceSize);
    const heightOf = (level: number) => level * BELT_LEVEL_HEIGHT;
    const port = (direction: SurfaceDirection, distance?: number) => {
      const [dx, dy] = offsets[direction];
      // 端口距离统一 .5（格边界）；只有建筑 IO 端口才探进邻居格 .64。
      // 断开的一端也落在格边界上：一格带体就是一整格，端点由端盖封口。
      const reach = distance ?? (machinePorts.get(building.id)!.has(direction) ? .64 : .5);
      const tile = { x: building.position.x + dx * reach, y: building.position.y + dy * reach };
      const normal = tileNormal(tile, faceSize, face);
      const side = tileNormal({ x: tile.x - dy * .001, y: tile.y + dx * .001 }, faceSize, face).sub(tileNormal({ x: tile.x + dy * .001, y: tile.y - dx * .001 }, faceSize, face)).normalize();
      // 坡道：端口高度取两层的均值，相邻两格在边界处同高同斜率。
      return { normal, side, height: (heightOf(elevation) + heightOf(linkedElevation(direction))) / 2 };
    };
    const center = tileNormal(building.position, faceSize);
    const centerHeight = heightOf(elevation);
    const makePath = (start: SurfaceDirection, end: SurfaceDirection, a: ReturnType<typeof port>, b: ReturnType<typeof port>, control: THREE.Vector3, controlHeight: number): ConveyorPath => {
      // Quadratic turns meet straight neighbor sections tangentially; normalization
      // follows the sphere instead of cutting a chord below its surface. Height follows
      // the same Bézier so ramps stay tangent-continuous across cell boundaries.
      const point = (t: number) => {
        const lift = (1 - t) ** 2 * a.height + 2 * t * (1 - t) * controlHeight + t * t * b.height;
        return a.normal.clone().multiplyScalar((1 - t) ** 2).addScaledVector(control, 2 * t * (1 - t)).addScaledVector(b.normal, t * t)
          .normalize().multiplyScalar(base + lift * size);
      };
      const side = (t: number) => {
        const p = point(t), tangent = point(Math.min(1, t + .0001)).sub(point(Math.max(0, t - .0001))).normalize();
        const lateral = new THREE.Vector3().crossVectors(p.clone().normalize(), tangent).normalize();
        if (t === 0 || t === 1) {
          const edge = (t === 0 ? a.side : b.side).clone();
          return edge.multiplyScalar(edge.dot(lateral) < 0 ? -1 : 1);
        }
        return lateral;
      };
      return { building, input: start, output: end, connected, elevation, point, side };
    };
    for (const [start, end] of routes) paths.push(makePath(start, end, port(start), port(end), center, centerHeight));
    // 侧面汇入：从格边界直伸到主带带面边缘（T 形接头），主带在这一侧的侧栏开口。
    for (const direction of sides) {
      const a = port(direction);
      // 支带内端在**局部切平面**里离主带中心线 BELT_DECK_HALF（带面半宽也是按局部量的）；
      // 按图集格坐标偏移 .24 在 tan 映射下会停在主带带面边缘之外，接缝露出一道暗缝。
      const inward = a.normal.clone().sub(center);
      inward.addScaledVector(center, -inward.dot(center)).normalize();
      const b = { normal: center.clone().multiplyScalar(base).addScaledVector(inward, BELT_DECK_HALF * size).normalize(), side: a.side, height: centerHeight };
      const control = a.normal.clone().add(b.normal).normalize();
      merges.push({ direction, path: makePath(direction, opposite[direction], a, b, control, centerHeight) });
    }
  }
  return { paths, merges, belts };
}

interface MeshBuffer { positions: number[]; tiles: number[]; uvs: number[] }
type Profile = readonly { material: number; from: readonly [number, number]; to: readonly [number, number] }[];

/**
 * 带体剖面：从带面边缘向外、再向下到底面中心的一条折线（右半边）。
 * 顺序即「沿实体边界行走」方向（内侧在左），因此每个四边形 (t0p0,t1p0,t1p1,t0p1)
 * 的绕序天然给出朝外的法线。左半边镜像 + 反向即可。
 * 材质：0 深色机身 / 1 中灰金属侧壁 / 2 亮金属侧栏顶边。
 */
const RAIL_PROFILE: Profile = [
  { material: 0, from: [BELT_DECK_HALF, BELT_DECK_TOP], to: [BELT_RAIL_INNER, BELT_RAIL_TOP] },        // 侧栏内斜面
  { material: 2, from: [BELT_RAIL_INNER, BELT_RAIL_TOP], to: [BELT_RAIL_OUTER, BELT_RAIL_TOP] },       // 侧栏顶边
  { material: 1, from: [BELT_RAIL_OUTER, BELT_RAIL_TOP], to: [BELT_RAIL_OUTER, BELT_SKIRT_TOP] },      // 侧壁
];
const BODY_PROFILE: Profile = [
  { material: 0, from: [BELT_RAIL_OUTER, BELT_SKIRT_TOP], to: [BELT_SKIRT_HALF, BELT_BODY_BOTTOM] },  // 底部收边
  { material: 0, from: [BELT_SKIRT_HALF, BELT_BODY_BOTTOM], to: [0, BELT_BODY_BOTTOM] },             // 底面
];
const PROFILE: Profile = [...RAIL_PROFILE, ...BODY_PROFILE];

/** 端盖轮廓（[横向, 高度]）：带面 + 右半边剖面 + 左半边镜像，闭合后三角化封口。 */
function capContour(): [number, number][] {
  const contour: [number, number][] = [[0, BELT_DECK_TOP], [BELT_DECK_HALF, BELT_DECK_TOP]];
  for (const part of PROFILE) contour.push([part.to[0], part.to[1]]);
  for (let index = PROFILE.length - 1; index >= 0; index--) contour.push([-PROFILE[index].from[0], PROFILE[index].from[1]]);
  return contour;
}
/** 支带侧栏在汇入端的小端盖（只封侧栏截面，带面敞开接主带）。 */
function railCapContour(): [number, number][] {
  return [[BELT_DECK_HALF, BELT_DECK_TOP], [BELT_RAIL_INNER, BELT_RAIL_TOP], [BELT_RAIL_OUTER, BELT_RAIL_TOP], [BELT_RAIL_OUTER, BELT_SKIRT_TOP], [BELT_DECK_HALF, BELT_SKIRT_TOP]];
}

/** 立柱/底座/横托的 5 个面（底面朝地不画），角点按 (±along, ±up, ±across) 排。 */
type Corner = [number, number, number];
const BOX_FACES: [Corner, Corner, Corner, Corner][] = [
  [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1]], [[1, -1, 1], [-1, -1, 1], [-1, 1, 1], [1, 1, 1]],
  [[-1, -1, 1], [-1, -1, -1], [-1, 1, -1], [-1, 1, 1]], [[1, -1, -1], [1, -1, 1], [1, 1, 1], [1, 1, -1]],
  [[-1, 1, -1], [1, 1, -1], [1, 1, 1], [-1, 1, 1]],
];

/** 档位 → 带面 mesh 序号（每档一张滚动贴图，滚速 1 : 2 : 5）。 */
const DECK_TIERS = [1, 2, 3] as const;
/** 建造预览（ghost）色：与分拣器 ghost、可放置描边同一系绿。 */
export const CONVEYOR_GHOST_COLOR = '#7df7b0';

/**
 * 传送带 GPU 着色器全局时钟（秒）。
 * - 默认为 0（`?freeze=1` 确定性固定相位）；
 * - 场景主循环每帧调用 `updateConveyorShaderTime(elapsedSec)` 驱动带面金属防滑板条与流向箭头丝滑滚动。
 */
const uConveyorTime = { value: 0 };
let conveyorShaderTimeDriven = false;
const activeConveyorRenderers = new Set<ConveyorGeometry>();

/** 场景动画循环每帧调用：驱动全部传送带 GPU 板条与箭头流向着色器（`?freeze=1` 传 0 保持确定性）。 */
export function updateConveyorShaderTime(elapsedSec: number): void {
  conveyorShaderTimeDriven = true;
  uConveyorTime.value = Number.isFinite(elapsedSec) ? elapsedSec : 0;
}

/** 读取当前传送带着色器时钟（诊断/测试用）。 */
export function conveyorShaderTime(): number {
  return uConveyorTime.value;
}

/** 同步全部传送带与物流贴图的各向异性过滤上限（与渲染画质档位联动）。 */
export function setConveyorAnisotropy(cap: number): void {
  const clamped = Math.max(1, Math.min(16, Math.floor(Number.isFinite(cap) ? cap : 1)));
  setLogisticsTextureAnisotropy(clamped);
  for (const renderer of activeConveyorRenderers) {
    renderer.applyAnisotropy(clamped);
  }
}

/** 三档传送带的 LED 导轨主色与箭头亮心色（sRGB hex → 线性空间传给着色器，克制 HDR 不冲破 Bloom）。 */
const BELT_TIER_PALETTE: Record<1 | 2 | 3, { primary: string; secondary: string }> = {
  // Mk.I：工业暖琥珀
  1: { primary: '#f5b942', secondary: '#ffe08a' },
  // Mk.II：工业青绿（衔接 DSP 二档绿与工业青光带）
  2: { primary: '#26dfb5', secondary: '#8af7e8' },
  // Mk.III：超导钴蓝 + 熔金箭头亮心
  3: { primary: '#3ea6ff', secondary: '#ffd15c' },
};

const BELT_DECK_VERTEX_PARS = /* glsl */ `
varying vec2 vSwBeltUv;
`;

const BELT_DECK_VERTEX_BODY = /* glsl */ `
#if defined( USE_UV ) || defined( USE_MAP )
  vSwBeltUv = uv;
#else
  vSwBeltUv = vec2(0.0);
#endif
`;

const BELT_DECK_FRAGMENT_PARS = /* glsl */ `
uniform float uBeltTime;
uniform float uBeltDeltaOffset;
uniform float uBeltSpeed;
uniform float uBeltTier;
uniform vec3 uBeltPrimary;
uniform vec3 uBeltSecondary;
varying vec2 vSwBeltUv;
`;

const BELT_DECK_FRAGMENT_MAP = /* glsl */ `
  vec2 swBeltFw = max(fwidth(vSwBeltUv), vec2(1e-4));
  float swBeltTravel = uBeltTime * uBeltSpeed + uBeltDeltaOffset;
  float swBeltU = vSwBeltUv.x - swBeltTravel;
  float swBeltV = vSwBeltUv.y;
  float swBeltVc = abs(swBeltV - 0.5);

  // 1) 频带受限（fwidth）的金属/橡胶互锁防滑板条（每格 8 条，远景自动平滑过渡到均值，零摩尔纹闪烁）
  float swSlatFreqPx = swBeltFw.x * 8.0;
  float swSlatDetail = 1.0 - smoothstep(0.14, 0.38, swSlatFreqPx);
  float swSlatPhase = fract(swBeltU * 8.0);
  float swAaSlat = max(0.03, swSlatFreqPx * 1.35);
  float swGrooveRaw = 1.0 - smoothstep(0.06, 0.06 + swAaSlat, swSlatPhase) * (1.0 - smoothstep(0.94 - swAaSlat, 0.94, swSlatPhase));
  float swSlatBevel = smoothstep(0.10, 0.28, swSlatPhase) * (1.0 - smoothstep(0.28, 0.54, swSlatPhase));
  float swTreadMask = 1.0 - smoothstep(0.355, 0.405, swBeltVc);
  float swBeltGroove = swGrooveRaw * swTreadMask * swSlatDetail;
  float swBeltSlatRidge = mix(0.46, (1.0 - swGrooveRaw) * (0.66 + 0.34 * swSlatBevel), swSlatDetail) * swTreadMask;

  // 2) GPU 实时滚动流向箭头（每格 2 枚，沿 +U 指向，fwidth 抗锯齿 + 远景能量守恒无闪烁）
  float swChevFreqPx = swBeltFw.x * 2.0;
  float swChevDetail = 1.0 - smoothstep(0.22, 0.55, swChevFreqPx);
  float swChevEnergy = min(1.0, 0.14 / max(0.14, swChevFreqPx));
  float swCellU = fract(swBeltU * 2.0) - 0.5;
  float swChevCenterU = 0.16 - swBeltVc * 1.22;
  float swDu = swCellU - swChevCenterU;
  swDu -= floor(swDu + 0.5);
  float swChevLat = 1.0 - smoothstep(0.235, 0.29, swBeltVc);
  float swAaChev = max(0.022, (swChevFreqPx + swBeltFw.y * 1.22) * 1.15);
  float swChevStroke = (1.0 - smoothstep(0.066 - swAaChev * 0.45, 0.066 + swAaChev, abs(swDu))) * swChevLat;
  float swChevCore = (1.0 - smoothstep(0.020, 0.020 + swAaChev, abs(swDu))) * swChevLat;
  float swChevMask = swChevStroke * swChevDetail * swChevEnergy;

  // 前向流动动能波（在 12 车道主总线上呈现出清晰向前的脉冲律动）
  float swWavePhase = (vSwBeltUv.x - swBeltTravel * 1.35) * 6.2831853;
  float swFlowWave = 0.5 + 0.5 * sin(swWavePhase);
  float swChevPulse = mix(0.74, 1.16, swFlowWave * swFlowWave);
  float swFarGuide = (1.0 - swChevDetail) * (1.0 - smoothstep(0.06, 0.22, swBeltVc)) * 0.26;

  // 3) 两侧细长档位色 LED 导轨条（位于金属护栏内肩，子像素能量守恒抗闪烁）
  float swDistLed = abs(swBeltVc - 0.435);
  float swAaLed = max(0.012, swBeltFw.y * 1.15);
  float swLedRaw = 1.0 - smoothstep(0.023, 0.023 + swAaLed, swDistLed);
  float swLedEnergy = min(1.0, 0.048 / max(0.048, swBeltFw.y * 1.1));
  float swLedDashDetail = 1.0 - smoothstep(0.06, 0.18, swBeltFw.x * 4.0);
  float swLedDash = mix(1.0, 0.86 + 0.14 * sin((vSwBeltUv.x - swBeltTravel * 0.65) * 25.13274), swLedDashDetail);
  float swLedMask = swLedRaw * swLedEnergy * swLedDash;

  // 4) 深邃哑光阳极氧化板岩/橡胶带面底色 + 侧沟阴影（杜绝白色反光过曝）
  vec3 swBedDark = vec3(0.020, 0.026, 0.034);
  vec3 swBedSlat = vec3(0.044, 0.055, 0.068);
  vec3 swBedColor = mix(swBedDark, swBedSlat, swBeltSlatRidge);
  float swTrenchAo = 1.0 - 0.52 * smoothstep(0.455, 0.50, swBeltVc) - 0.34 * (1.0 - smoothstep(0.0, 0.028, abs(swBeltVc - 0.39)));
  swBedColor *= clamp(swTrenchAo, 0.35, 1.0);
  // Mk.III 箭头中心叠加一点暖金高光，辨识超高速主干带
  float swCoreMix = uBeltTier > 2.5 ? 0.72 : 0.42;
  vec3 swChevTint = mix(uBeltPrimary, uBeltSecondary, swChevCore * swCoreMix);
  swBedColor = mix(swBedColor, swChevTint * 0.38, clamp(swChevMask * 0.72 + swLedMask * 0.62, 0.0, 0.82));
  diffuseColor.rgb = swBedColor;

  // 5) 克制 HDR 自发光（仅作用于细 LED 导轨与箭头亮心，~1.1–1.35，带面本身为 0，绝不糊成白斑）
  vec3 swLedGlow = uBeltPrimary * swLedMask * (1.12 + 0.18 * swFlowWave);
  vec3 swChevGlow = swChevTint * (swChevMask * (0.94 + 0.34 * swChevCore) * swChevPulse + swFarGuide * (0.76 + 0.24 * swFlowWave));
  vec3 swBeltEmissive = swLedGlow + swChevGlow;
`;

const BELT_DECK_FRAGMENT_ROUGHNESS = /* glsl */ `
  float swRoughMicro = clamp(roughnessFactor / max(roughness, 0.001), 0.80, 1.12);
  roughnessFactor = clamp(mix(0.76, 0.68, swBeltSlatRidge) * swRoughMicro + swBeltGroove * 0.08, 0.68, 0.86);
`;

const BELT_DECK_FRAGMENT_METALNESS = /* glsl */ `
  metalnessFactor = clamp(mix(0.15, 0.28, swBeltSlatRidge) * (1.0 - swBeltGroove * 0.65), 0.12, 0.28);
`;

const BELT_DECK_FRAGMENT_EMISSIVE = /* glsl */ `
  totalEmissiveRadiance = swBeltEmissive;
`;

function applyBeltDeckShader(
  material: THREE.MeshStandardMaterial,
  tier: 1 | 2 | 3,
  deltaOffset: { value: number },
): void {
  const palette = BELT_TIER_PALETTE[tier];
  const speed = beltVisualSpeed(`conveyor_belt_mk${tier}`);
  const primary = new THREE.Color(palette.primary);
  const secondary = new THREE.Color(palette.secondary);
  const previous = material.onBeforeCompile.bind(material);
  const previousKey = material.customProgramCacheKey.bind(material);

  material.userData.swBeltDeck = { tier, speed, deltaOffset, time: uConveyorTime };
  material.onBeforeCompile = (shader, renderer) => {
    previous(shader, renderer);
    shader.uniforms.uBeltTime = uConveyorTime;
    shader.uniforms.uBeltDeltaOffset = deltaOffset;
    shader.uniforms.uBeltSpeed = { value: speed };
    shader.uniforms.uBeltTier = { value: tier };
    shader.uniforms.uBeltPrimary = { value: primary };
    shader.uniforms.uBeltSecondary = { value: secondary };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${BELT_DECK_VERTEX_PARS}`)
      .replace('#include <uv_vertex>', `#include <uv_vertex>\n${BELT_DECK_VERTEX_BODY}`);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${BELT_DECK_FRAGMENT_PARS}`)
      .replace('#include <map_fragment>', `#include <map_fragment>\n${BELT_DECK_FRAGMENT_MAP}`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>\n${BELT_DECK_FRAGMENT_ROUGHNESS}`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>\n${BELT_DECK_FRAGMENT_METALNESS}`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${BELT_DECK_FRAGMENT_EMISSIVE}`);
  };
  material.customProgramCacheKey = () => `${previousKey()}|sw-belt-deck-v2-mk${tier}`;
  material.needsUpdate = true;
}

export interface ConveyorGeometryOptions {
  ghost?: boolean;
  /** PBR 贴图异步就绪并完成材质替换后触发（场景侧据此重挂 `fog.applyTo(conveyors.group)`）。 */
  onMaterialsUpgraded?: (materials: THREE.MeshStandardMaterial[]) => void;
}

/** Merged draws for the entire visible network (3 structure + ≤3 tier decks), with triangle-to-tile picking. */
export class ConveyorGeometry {
  readonly group = new THREE.Group();
  private signature = '';
  /** 最近一次布局（换材质时用它原地重建，不用等场景下一次 setData）。 */
  private layout?: { buildings: readonly Building[]; faceSize: number; radius: number };
  private tiles: TilePoint[] = [];
  private ids: string[] = [];
  // 哑光深枪灰金属护栏与骨架：压低亮度并拉高粗糙度，根治斜视角太阳镜面刺眼白条。
  private materials: THREE.MeshStandardMaterial[];
  /** 带面：哑光深色橡胶板岩 + GPU 频带受限滚动板条与分档 LED 箭头。 */
  private deckMaterials: THREE.MeshStandardMaterial[];
  /** 未接入全局 shader 时钟时的增量滚动补偿（`update(dt)` 驱动）。 */
  private readonly deckDeltaOffsets: { value: number }[] = DECK_TIERS.map(() => ({ value: 0 }));
  /** 当前是否已经用上 PBR 贴图（构造时贴图未就绪则为 false，加载完成后 `upgradeMaterials()` 原地换）。 */
  private pbr = false;
  private disposed = false;
  private onMaterialsUpgraded?: (materials: THREE.MeshStandardMaterial[]) => void;

  /** `ghost`：建造预览用的半透明绿色带体（拖拽铺带时整条路径按将要建成的样子画，含坡道/桥墩）。 */
  constructor(private readonly options: ConveyorGeometryOptions = {}) {
    this.group.name = options.ghost ? 'conveyor-ghost' : 'continuous-conveyors';
    this.onMaterialsUpgraded = options.onMaterialsUpgraded;
    this.pbr = !options.ghost && industrialMaterialsReady();
    this.materials = [];
    this.deckMaterials = [];
    this.buildMaterials();
    activeConveyorRenderers.add(this);
    // 贴图异步就绪：原地换材质并重建带体（不用等场景下一次 setData）。
    if (!options.ghost && !this.pbr) onIndustrialMaterialsReady(() => this.upgradeMaterials());
  }

  /** 注册/清除 PBR 材质异步升级完成回调（`upgradeMaterials()` 替换材质并重建网格后立即触发）。 */
  setOnMaterialsUpgraded(cb: ((materials: THREE.MeshStandardMaterial[]) => void) | null | undefined): void {
    this.onMaterialsUpgraded = cb ?? undefined;
  }

  /** 当前所有结构与分档带面材质副本（供场景在材质升级后幂等重挂空气透视雾等着色器钩子）。 */
  allMaterials(): THREE.MeshStandardMaterial[] {
    return [...this.materials, ...this.deckMaterials];
  }

  /** 结构件材质（深枪灰拉丝护栏 + 阳极氧化石墨机架，彻底消除低斜角高光白斑）。 */
  private buildStructureMaterials(): THREE.MeshStandardMaterial[] {
    if (this.options.ghost) {
      const ghost = (opacity: number) => ({ color: CONVEYOR_GHOST_COLOR, transparent: true, opacity, depthWrite: false, roughness: .5, metalness: .1 });
      return [.28, .36, .55].map(opacity => new THREE.MeshStandardMaterial({ ...ghost(opacity), side: THREE.DoubleSide }));
    }
    const pbr = (family: 'graphite' | 'alloy', color: string, parameters: THREE.MeshStandardMaterialParameters) =>
      createPbrMaterial(family, color, { ...parameters, side: THREE.DoubleSide }, 1)
      ?? new THREE.MeshStandardMaterial({ ...parameters, color, side: THREE.DoubleSide });
    return [
      // 0 机身/内斜面/底面/端盖/桥墩基座与横梁：深阳极氧化石墨机架。
      pbr('graphite', '#1d252d', { roughness: .66, metalness: .30 }),
      // 1 侧壁 + 高架支撑钢柱：拉丝暗枪灰钢（roughness 0.54 / metalness 0.62，沉稳不刺眼）。
      pbr('alloy', '#3a4652', { roughness: .54, metalness: .62 }),
      // 2 侧栏顶边：拉丝深枪灰导轨收边（告别旧版 #c6d1d6 亮银反光镜，杜绝主总线核爆白条）。
      pbr('alloy', '#505e6b', { roughness: .50, metalness: .65 }),
    ];
  }

  /** 带面材质：深色哑光橡胶板岩（roughness 0.68–0.78）+ GPU 滚动防滑板条、流向箭头与细 LED 导轨。 */
  private buildDeckMaterials(): THREE.MeshStandardMaterial[] {
    const ghost = (opacity: number) => ({ color: CONVEYOR_GHOST_COLOR, transparent: true, opacity, depthWrite: false, roughness: .5, metalness: .1 });
    const rubber = this.options.ghost ? undefined : materialTextures('rubber');
    const anisotropy = getLogisticsTextureAnisotropy();
    return DECK_TIERS.map((tier, index) => {
      const map = beltDeckTexture(tier);
      const material = this.options.ghost
        ? new THREE.MeshStandardMaterial({ ...ghost(.6), map, emissiveMap: map, emissive: '#ffffff', emissiveIntensity: .35 })
        : new THREE.MeshStandardMaterial({
          map, emissiveMap: map, emissive: '#ffffff', emissiveIntensity: 1.0,
          roughness: .74, metalness: .22,
          ...(rubber ? { normalMap: rubber.normal, roughnessMap: rubber.orm, normalScale: new THREE.Vector2(.35, .35) } : {}),
        });
      if (rubber) {
        // 带面几何自带 UV（u 沿流向、v 横跨带面），克隆贴图避免跨实例污染 repeat/offset/anisotropy。
        const normal = rubber.normal.clone(); normal.needsUpdate = true;
        const orm = rubber.orm.clone(); orm.needsUpdate = true;
        for (const texture of [normal, orm]) {
          texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
          texture.repeat.set(1, 1);
          texture.anisotropy = anisotropy;
        }
        material.normalMap = normal;
        material.roughnessMap = orm;
      }
      if (!this.options.ghost) {
        applyBeltDeckShader(material, tier, this.deckDeltaOffsets[index]);
      }
      material.polygonOffset = true;
      material.polygonOffsetFactor = -2;
      return material;
    });
  }

  /** 更新当前带面克隆贴图的各向异性过滤上限（由 `setConveyorAnisotropy` 调用）。 */
  applyAnisotropy(cap: number): void {
    for (const material of this.deckMaterials) {
      if (material.normalMap) {
        material.normalMap.anisotropy = cap;
        material.normalMap.needsUpdate = true;
      }
      if (material.roughnessMap) {
        material.roughnessMap.anisotropy = cap;
        material.roughnessMap.needsUpdate = true;
      }
    }
  }

  private buildMaterials() {
    this.materials = this.buildStructureMaterials();
    this.deckMaterials = this.buildDeckMaterials();
  }

  /**
   * PBR 贴图加载完成后调用（场景 `reloadModels()` 时机）：原地换成带贴图的材质并重建带体网格。
   * 返回是否切换（贴图未就绪/已切换过/ghost 返回 false）。
   */
  private disposeDeckTextures(materials: THREE.MeshStandardMaterial[]) {
    for (const material of materials) {
      material.normalMap?.dispose();
      material.roughnessMap?.dispose();
    }
  }

  upgradeMaterials(): boolean {
    if (this.disposed || this.options.ghost || this.pbr || !industrialMaterialsReady()) return false;
    const previousStructure = [...this.materials];
    const previousDecks = [...this.deckMaterials];
    this.pbr = true;
    this.buildMaterials();
    this.disposeDeckTextures(previousDecks);
    [...previousStructure, ...previousDecks].forEach(material => material.dispose());
    const layout = this.layout;
    if (layout) {
      this.signature = '';
      this.refresh(layout.buildings, layout.faceSize, layout.radius);
    }
    this.onMaterialsUpgraded?.(this.allMaterials());
    return true;
  }

  /**
   * 带面贴图与橡胶胎纹法线/粗糙度同步滚动（1 : 2 : 5）。
   * 若外部尚未接入 `updateConveyorShaderTime`，同时推进着色器增量偏移，保证板条与货物同速前进；
   * 接入 `updateConveyorShaderTime(elapsedSec)` 后着色器直接使用精确全局时钟（`?freeze=1` 时为 0）。
   */
  update(deltaSeconds: number) {
    if (deltaSeconds <= 0) return;
    DECK_TIERS.forEach((tier, index) => {
      const material = this.deckMaterials[index];
      const speed = beltVisualSpeed(`conveyor_belt_mk${tier}`);
      const map = material.map;
      if (map) {
        const next = (map.offset.x - deltaSeconds * speed) % 1;
        map.offset.x = next;
        if (material.normalMap) material.normalMap.offset.x = next;
        if (material.roughnessMap) material.roughnessMap.offset.x = next;
      }
      if (!conveyorShaderTimeDriven) {
        this.deckDeltaOffsets[index].value = (this.deckDeltaOffsets[index].value + deltaSeconds * speed) % 1000;
      }
    });
  }

  refresh(buildings: readonly Building[], faceSize: number, radius = 100) {
    const signature = JSON.stringify([faceSize, radius, buildings.map(b => [b.id, b.owner_id, b.position, b.type,
      b.conveyor?.input, b.conveyor?.output, b.conveyor?.elevation, b.splitter?.input_directions, b.splitter?.output_directions,
      b.logistics_station?.belt_ports,
      b.fractionation && [b.fractionation.input_direction, b.fractionation.hydrogen_direction, b.fractionation.deuterium_direction],
      b.spray_coater && [b.spray_coater.input_direction, b.spray_coater.output_direction, b.spray_coater.reagent_direction],
      Boolean(b.storage), b.runtime?.params?.io_ports])]);
    this.layout = { buildings, faceSize, radius };
    if (signature === this.signature) return false;
    this.signature = signature;
    this.clear();
    const { paths, merges, belts } = conveyorLayout(buildings, faceSize, radius);
    const size = surfaceTileSize(radius, faceSize);
    const buffers: MeshBuffer[] = this.materials.map(() => ({ positions: [], tiles: [], uvs: [] }));
    const decks: MeshBuffer[] = DECK_TIERS.map(() => ({ positions: [], tiles: [], uvs: [] }));
    this.tiles = belts.map(building => ({ x: building.position.x, y: building.position.y }));
    this.ids = belts.map(building => building.id);
    const indices = new Map(belts.map((building, index) => [building.id, index]));
    const append = (buffer: MeshBuffer, tile: number, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3,
      u0 = 0, u1 = 1, v0 = 0, v1 = 1) => {
      const corners: [THREE.Vector3, number, number][] = [[a, u0, v0], [b, u1, v0], [c, u1, v1], [a, u0, v0], [c, u1, v1], [d, u0, v1]];
      for (const [point, u, v] of corners) {
        buffer.positions.push(point.x, point.y, point.z);
        buffer.uvs.push(u, v);
        buffer.tiles.push(tile);
      }
    };
    const triangle = (buffer: MeshBuffer, tile: number, a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3) => {
      buffer.positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      buffer.tiles.push(tile, tile, tile);
      buffer.uvs.push(0, 0, 0, 0, 0, 0);
    };
    const contour = capContour();
    const capTriangles = THREE.ShapeUtils.triangulateShape(contour.map(([x, y]) => new THREE.Vector2(x, y)), []);
    const railContour = railCapContour();
    const railTriangles = THREE.ShapeUtils.triangulateShape(railContour.map(([x, y]) => new THREE.Vector2(x, y)), []);
    // 每格的侧面汇入方向：主带在这些方向上的侧栏要开口。
    const openings = new Map<string, SurfaceDirection[]>();
    for (const merge of merges) {
      const list = openings.get(merge.path.building.id) ?? [];
      list.push(merge.direction); openings.set(merge.path.building.id, list);
    }
    const groundTiles = groundOccupancy(buildings, faceSize);
    // 区分地面纯传送带与实体地面建筑：高架桥跨越地面带时在车道间隙立门式桥墩，跨建筑时绝不穿模立柱。
    const groundBeltAxis = new Map<string, 'ew' | 'ns'>();
    const groundSolidTiles = new Set<string>();
    for (const building of buildings) {
      if (!occupiesGround(building)) continue;
      if (isPureBelt(building)) {
        const dir = building.conveyor?.output;
        const axis: 'ew' | 'ns' = (dir === 'north' || dir === 'south') ? 'ns' : 'ew';
        groundBeltAxis.set(`${building.position.x}:${building.position.y}`, axis);
      } else {
        const footprint = getBuildingFootprint(building);
        for (let dy = 0; dy < footprint.height; dy++) for (let dx = 0; dx < footprint.width; dx++) {
          const tile = surfaceOffset(building.position, dx, dy, faceSize);
          groundSolidTiles.add(`${tile.x}:${tile.y}`);
        }
      }
    }
    type Ribbon = { path: ConveyorPath; tile: number; steps: number; capStart: boolean; capEnd: boolean;
      railCapEnd?: boolean; deck: number; uScale?: number; deckTongue?: number; cut?: (local: THREE.Vector2) => boolean };
    const ribbon = ({ path, tile, steps, capStart, capEnd, railCapEnd, deck, uScale = 1, deckTongue = 0, cut }: Ribbon) => {
      const frames = Array.from({ length: steps + 1 }, (_, index) => {
        const t = index / steps, p = path.point(t);
        return { p, up: p.clone().normalize(), side: path.side(t) };
      });
      const tangentAt = (index: number) => frames[Math.min(steps, index + 1)].p.clone().sub(frames[Math.max(0, index - 1)].p).normalize();
      const at = (index: number, lateral: number, height: number) => frames[index].p.clone()
        .addScaledVector(frames[index].side, lateral * size).addScaledVector(frames[index].up, height * size);
      // 主带侧栏开口判定用格内平面坐标（east/south，单位 cell）。
      const frame = tileFrame(path.building.position, faceSize);
      const origin = tileNormal(path.building.position, faceSize).multiplyScalar(radius + size * BELT_BASE_LIFT);
      const local = (point: THREE.Vector3) => {
        const offset = point.clone().sub(origin);
        return new THREE.Vector2(offset.dot(frame.east) / size, offset.dot(frame.south) / size);
      };
      for (const part of PROFILE) for (const sign of [1, -1] as const) {
        const from: [number, number] = [part.from[0] * sign, part.from[1]];
        const to: [number, number] = [part.to[0] * sign, part.to[1]];
        // 左半边把折线方向反过来，绕序仍然朝外。
        const [p0, p1] = sign > 0 ? [from, to] : [to, from];
        const rail = RAIL_PROFILE.includes(part);
        for (let index = 0; index < steps; index++) {
          const a = at(index, p0[0], p0[1]), b = at(index + 1, p0[0], p0[1]);
          const c = at(index + 1, p1[0], p1[1]), d = at(index, p1[0], p1[1]);
          if (rail && cut?.(local(a.clone().add(c).multiplyScalar(.5)))) continue;
          append(buffers[part.material], tile, a, b, c, d);
        }
      }
      // 带面：UV.u 沿流向（每格 0→1，相邻格无缝），UV.v 横跨带面（滚动着色器见 applyBeltDeckShader）。
      for (let index = 0; index < steps; index++) {
        append(decks[deck], tile,
          at(index, -BELT_DECK_HALF, BELT_DECK_TOP), at(index + 1, -BELT_DECK_HALF, BELT_DECK_TOP),
          at(index + 1, BELT_DECK_HALF, BELT_DECK_TOP), at(index, BELT_DECK_HALF, BELT_DECK_TOP),
          index / steps * uScale, (index + 1) / steps * uScale, 0, 1);
      }
      // 支带带面再往主带带面里探一小段（略抬高）：盖住主带带面边缘的深色边带，接缝处不留一道黑线。
      if (deckTongue > 0) {
        const last = frames[steps], forward = tangentAt(steps).multiplyScalar(deckTongue * size);
        const edge = (lateral: number, ahead: boolean) => last.p.clone().add(ahead ? forward : new THREE.Vector3())
          .addScaledVector(last.side, lateral * size).addScaledVector(last.up, (BELT_DECK_TOP + .002) * size);
        append(decks[deck], tile, edge(-BELT_DECK_HALF, false), edge(-BELT_DECK_HALF, true), edge(BELT_DECK_HALF, true), edge(BELT_DECK_HALF, false),
          uScale, uScale + deckTongue, 0, 1);
      }
      const capAt = (edge: number, shape: [number, number][], triangles: number[][], mirror: boolean) => {
        const frameAt = frames[edge], tangent = tangentAt(edge).multiplyScalar(edge === 0 ? -1 : 1);
        // 缩进 .004 格，两端带体对头时不会 z-fight。
        const center = frameAt.p.clone().addScaledVector(tangent, -.004 * size);
        for (const sign of mirror ? [1, -1] : [1]) {
          const place = (lateral: number, height: number) => center.clone()
            .addScaledVector(frameAt.side, sign * lateral * size).addScaledVector(frameAt.up, height * size);
          for (const tri of triangles) {
            const a = place(shape[tri[0]][0], shape[tri[0]][1]);
            let b = place(shape[tri[1]][0], shape[tri[1]][1]);
            let c = place(shape[tri[2]][0], shape[tri[2]][1]);
            // 端盖法线朝带体外侧（顶点绕序按需求翻面）。
            if (new THREE.Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a)).dot(tangent) < 0) [b, c] = [c, b];
            triangle(buffers[0], tile, a, b, c);
          }
        }
      };
      if (capStart) capAt(0, contour, capTriangles, false);
      if (capEnd) capAt(steps, contour, capTriangles, false);
      if (railCapEnd) capAt(steps, railContour, railTriangles, true);
      return frames;
    };
    const baseRadius = radius + size * BELT_BASE_LIFT;
    for (const path of paths) {
      const tile = indices.get(path.building.id)!;
      const straight = path.input === opposite[path.output];
      const cuts = path.building.splitter ? [] : openings.get(path.building.id) ?? [];
      // 有侧面汇入的格加密到 .05 格一段，开口两端正好落在段边界上；弯道 16 段避免护栏折角。
      const steps = cuts.length ? (straight ? 20 : 24) : straight ? 4 : 16;
      const caps = conveyorCaps(path);
      const cut = cuts.length ? (point: THREE.Vector2) => cuts.some(direction => {
        const [dx, dy] = offsets[direction];
        const along = point.x * dx + point.y * dy, across = Math.abs(point.x * dy - point.y * dx);
        return along > .05 && across < MERGE_OPENING_HALF - 1e-4;
      }) : undefined;
      const deck = DECK_TIERS.indexOf(tierOf(path.building));
      const frames = ribbon({ path, tile, steps, capStart: caps.start, capEnd: caps.end, deck, cut });
      const midFrame = frames[Math.floor(frames.length / 2)];
      const midElevation = (midFrame.p.length() - baseRadius) / size;
      if (path.elevation > 0 || midElevation > 0.15) pillars(path, frames, size);
    }
    for (const merge of merges) {
      const tile = indices.get(merge.path.building.id)!;
      // 支带：u 只走 .5 − .24 = .26 格，箭头尺寸与整格一致，并接上游带体的相位。
      ribbon({ path: merge.path, tile, steps: 4, capStart: false, capEnd: false, railCapEnd: true,
        deck: DECK_TIERS.indexOf(tierOf(merge.path.building)), uScale: .5 - BELT_DECK_HALF, deckTongue: MERGE_DECK_TONGUE });
    }
    /**
     * 高架立交桥工程支撑系统（全部合批进静态结构 buffer，零额外 draw call）：
     * 1. 地面为空：双柱工业 H 型暗钢桥墩 + 螺栓地脚墩 + 顶部托梁（高层加中横撑），直落星球表面；
     * 2. 地面仅有传送带（跨主总线立交）：
     *    - 垂直跨带：在平行车道间 0.40 格空隙落双腿门式桥墩 + 纵梁，零穿模零挡货；
     *    - 平行叠带：跨幅门架（±0.39 格宽，完整避开下层 ±0.30 格带体）；
     * 3. 地面有实体建筑（熔炉/分拣器/电塔等）：仅保留桥底纵梁，不立穿模竖柱。
     */
    function pillars(path: ConveyorPath, frames: { p: THREE.Vector3; up: THREE.Vector3; side: THREE.Vector3 }[], cell: number) {
      const mid = frames[Math.floor(frames.length / 2)];
      const tangent = frames[frames.length - 1].p.clone().sub(frames[0].p).normalize();
      const groundRadius = radius + cell * (BELT_BASE_LIFT + BELT_BODY_BOTTOM);
      const bottom = mid.up.clone().multiplyScalar(groundRadius);
      const top = mid.p.clone().addScaledVector(mid.up, BELT_BODY_BOTTOM * cell);
      const height = top.distanceTo(bottom) / cell;
      if (height <= 0.15) return;
      const tile = indices.get(path.building.id)!;
      const tileKey = `${path.building.position.x}:${path.building.position.y}`;
      const box = (center: THREE.Vector3, along: number, across: number, high: number, material: number) => {
        const x = tangent.clone().multiplyScalar(along / 2 * cell), z = mid.side.clone().multiplyScalar(across / 2 * cell);
        const y = mid.up.clone().multiplyScalar(high / 2 * cell);
        const corner = (sx: number, sy: number, sz: number) => center.clone().addScaledVector(x, sx).addScaledVector(y, sy).addScaledVector(z, sz);
        for (const [a, b, c, d] of BOX_FACES) append(buffers[material], tile, corner(...a), corner(...b), corner(...c), corner(...d));
      };
      // 桥底纵梁（所有高架段均有暗钢箱梁脊，消除悬空薄片感，同时保留地面带货物净空）
      if (path.elevation > 0) {
        box(top.clone().addScaledVector(mid.up, -0.022 * cell), 0.96, 0.24, 0.044, 0);
      }
      // 地面有实体设施建筑：绝不立穿模竖柱。
      if (groundSolidTiles.has(tileKey)) return;

      const underBeltAxis = groundBeltAxis.get(tileKey);
      if (!groundTiles.has(tileKey)) {
        // 情况 A：地面完全空闲 → 工程级双柱 H 型暗钢桥墩 + 地脚基座 + 顶部马鞍横梁
        const colHalf = 0.205;
        const colCenter = bottom.clone().lerp(top, 0.5);
        for (const sideSign of [-1, 1] as const) {
          const offset = mid.side.clone().multiplyScalar(sideSign * colHalf * cell);
          // 暗钢立柱（0.095×0.095，远中景清晰可读）
          box(colCenter.clone().add(offset), 0.095, 0.095, height, 1);
          // 螺栓地脚墩
          box(bottom.clone().add(offset).addScaledVector(mid.up, 0.024 * cell), 0.20, 0.16, 0.048, 0);
        }
        // 地脚连系梁 + 顶部马鞍托梁
        box(bottom.clone().addScaledVector(mid.up, 0.016 * cell), 0.11, colHalf * 2 + 0.10, 0.032, 0);
        box(top.clone().addScaledVector(mid.up, -0.028 * cell), 0.16, 0.58, 0.056, 0);
        // 2 层及以上高架增设中段横向拉杆，强化钢桁架工业感
        if (height > 0.55) {
          box(colCenter, 0.06, colHalf * 2 - 0.06, 0.05, 1);
        }
        return;
      }

      if (!underBeltAxis) return;
      const myAxis: 'ew' | 'ns' = (path.output === 'north' || path.output === 'south') ? 'ns' : 'ew';
      if (underBeltAxis !== myAxis) {
        // 情况 B1：垂直跨越地面传送带（如跨越 8/12 车道主总线）→ 隔格在车道 0.40 格空隙落双腿门式桥墩
        if ((path.building.position.x + path.building.position.y) % 2 !== 0) return;
        const nextStep = surfaceStep(path.building.position, path.output, faceSize);
        const nextKey = `${nextStep.tile.x}:${nextStep.tile.y}`;
        if (groundSolidTiles.has(nextKey)) return;
        const pierShift = tangent.clone().multiplyScalar(0.45 * cell);
        const pierBottom = bottom.clone().add(pierShift);
        const pierTop = top.clone().add(pierShift);
        const pierMid = pierBottom.clone().lerp(pierTop, 0.5);
        for (const sideSign of [-1, 1] as const) {
          const offset = mid.side.clone().multiplyScalar(sideSign * 0.22 * cell);
          box(pierMid.clone().add(offset), 0.072, 0.078, height, 1);
          box(pierBottom.clone().add(offset).addScaledVector(mid.up, 0.02 * cell), 0.12, 0.13, 0.04, 0);
        }
        box(pierTop.clone().addScaledVector(mid.up, -0.025 * cell), 0.11, 0.56, 0.05, 0);
      } else {
        // 情况 B2：平行叠在地面带正上方 → 宽跨门式支架（腿落 ±0.39 格，完全避开地面带 ±0.30 格宽度）
        const straddleHalf = 0.39;
        const colMid = bottom.clone().lerp(top, 0.5);
        for (const sideSign of [-1, 1] as const) {
          const offset = mid.side.clone().multiplyScalar(sideSign * straddleHalf * cell);
          box(colMid.clone().add(offset), 0.068, 0.068, height, 1);
          box(bottom.clone().add(offset).addScaledVector(mid.up, 0.018 * cell), 0.13, 0.11, 0.036, 0);
        }
        box(top.clone().addScaledVector(mid.up, -0.024 * cell), 0.11, straddleHalf * 2 + 0.08, 0.048, 0);
      }
    }
    buffers.forEach((buffer, index) => {
      if (!buffer.positions.length) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(buffer.positions, 3));
      geometry.setAttribute('tileIndex', new THREE.Uint32BufferAttribute(buffer.tiles, 1));
      geometry.computeVertexNormals(); geometry.computeBoundingSphere();
      const mesh = new THREE.Mesh(geometry, this.materials[index]);
      mesh.castShadow = mesh.receiveShadow = !this.options.ghost;
      if (this.options.ghost) mesh.renderOrder = 20;
      this.group.add(mesh);
    });
    decks.forEach((deck, index) => {
      if (!deck.positions.length) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(deck.positions, 3));
      geometry.setAttribute('uv', new THREE.Float32BufferAttribute(deck.uvs, 2));
      geometry.setAttribute('tileIndex', new THREE.Uint32BufferAttribute(deck.tiles, 1));
      geometry.computeVertexNormals(); geometry.computeBoundingSphere();
      const mesh = new THREE.Mesh(geometry, this.deckMaterials[index]);
      mesh.name = `conveyor-deck-mk${DECK_TIERS[index]}`;
      mesh.receiveShadow = !this.options.ghost;
      mesh.renderOrder = this.options.ghost ? 21 : 6;
      this.group.add(mesh);
    });
    return true;
  }

  resolveHit(hit: THREE.Intersection): TilePoint | null {
    const index = this.hitIndex(hit);
    return index !== null && this.tiles[index] ? { ...this.tiles[index] } : null;
  }

  /** 命中的带子 id（同一格上可能叠着地面带与高架带，选中要精确到那一条）。 */
  resolveBuilding(hit: THREE.Intersection): string | null {
    const index = this.hitIndex(hit);
    return index !== null ? this.ids[index] ?? null : null;
  }

  private hitIndex(hit: THREE.Intersection): number | null {
    if (hit.object.parent !== this.group || !(hit.object instanceof THREE.Mesh) || hit.faceIndex == null) return null;
    return hit.object.geometry.getAttribute('tileIndex').getX(hit.faceIndex * 3);
  }

  private clear() {
    for (const child of [...this.group.children]) {
      if (child instanceof THREE.Mesh) child.geometry.dispose();
      child.removeFromParent();
    }
  }
  dispose() {
    this.disposed = true;
    this.onMaterialsUpgraded = undefined;
    activeConveyorRenderers.delete(this);
    this.clear();
    this.disposeDeckTextures(this.deckMaterials);
    this.materials.forEach(material => material.dispose());
    this.deckMaterials.forEach(material => material.dispose());
    this.group.removeFromParent();
  }
}

function tierOf(building: Pick<Building, 'type'>): 1 | 2 | 3 {
  const tier = logisticsTier(building.type);
  return tier === 'pile' ? 1 : tier;
}

/** 地面被占的格（footprint 展开），高架带下不立柱用。 */
export function groundOccupancy(buildings: readonly Building[], faceSize: number) {
  const tiles = new Set<string>();
  for (const building of buildings) {
    if (!occupiesGround(building)) continue;
    const footprint = getBuildingFootprint(building);
    for (let dy = 0; dy < footprint.height; dy++) for (let dx = 0; dx < footprint.width; dx++) {
      const tile = surfaceOffset(building.position, dx, dy, faceSize);
      tiles.add(`${tile.x}:${tile.y}`);
    }
  }
  return tiles;
}

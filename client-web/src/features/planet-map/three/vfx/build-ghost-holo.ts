/**
 * 3D 全息建造预览系统（DSP 标杆 · `BuildGhostHolo`）：
 *
 * 全面替代平面绿色格子，提供 6 个独立可组合的 3D 全息战术预览子层：
 * 1. **3D 建筑全息剪影**：复用 `IndustrialModels` + `HoloMaterials`（菲涅尔 + 六边形全息网 + 扫描线），
 *    按 `(buildingType, width, height)` 缓存模板，跨格悬停零几何重建；支持平滑弹簧 90° 旋转（`?freeze=1` 瞬时对齐）
 *    与 ACESFilmic 标定的翠青（合法）/ 绯红（非法）着色；
 * 2. **3D 物流端口箭头**：青色输入 / 琥珀色输出 3D 立体箭头，仅在真正具备方向/物流端口的建筑上显示
 *    （风力涡轮机、感应塔、研究站等非方向建筑不显示任何误导箭头）；
 * 3. **3D 矿脉覆盖高亮**：在矿机覆盖的每处 `coveredTiles` 上投射翠绿-金脉冲环与悬浮棱镜标记；
 * 4. **候选电网连线弧**：悬停电塔/用电建筑时，向射程内邻近电塔拉出虚线全息垂链预连线与塔冠脉冲环；
 * 5. **多格传送带与链式建造预览**：池化渲染整条路径上的 3D 全息剪影与逐格合法（翠青）/ 非法（绯红）状态；
 * 6. **3D 分拣器一拖连接弧 & 拆除模式绯红线框笼**：支持 1-gesture 分拣器拖拽拱形能量弧 + 流动箭头，
 *    以及 `X` 拆除模式下悬停/框选建筑的脉冲绯红 3D 线框包围盒。
 *
 * 严格遵守 `?freeze=1` 确定性（无 `Math.random()`、冻结时旋转立即到位、动效相位固定）。
 */

import * as THREE from 'three';

import { surfaceOffset } from '@shared/surface';
import type { TilePoint } from '../../model';
import { BELT_LEVEL_HEIGHT, clampBeltElevation } from '../../logistics-tier';
import {
  ROTATION_FACING,
  rotationTurns,
  type CardinalDirection,
} from '../../logistics-direction';
import { tileFrame, tileNormal } from '../projection';
import { footprintCenterTile } from '../tactical-overlays';
import { ribbonGeometry } from '../surface-ribbon';
import { buildingVerticalScale, getBuildingAnchors } from '../industrial-models';
import { HoloMaterials } from './construction-holo';
import { crownHeightForBuilding } from './factory-vfx';

/** 全息预览配色（严格标定于 ACESFilmic exposure=0.92, bloomThreshold=1.20，通透锐利不过曝）。 */
export const BUILD_GHOST_COLORS = {
  validBody: '#1fe8be',
  validEdge: '#9effef',
  validFrame: '#3ef5c5',
  invalidBody: '#ff3449',
  invalidEdge: '#ff9ca6',
  invalidFrame: '#ff4d5e',
  inputPort: '#35e4ff',
  outputPort: '#ffb536',
  veinRing: '#4ef59f',
  veinPrism: '#ffdc64',
  powerArc: '#42e8ff',
  powerArcInvalid: '#ff9b42',
  sorterArcValid: '#38f5d6',
  sorterArcInvalid: '#ff3b4f',
  demolish: '#ff2b42',
} as const;

export interface BuildingPortSpec {
  hasInput: boolean;
  hasOutput: boolean;
}

const INPUT_OUTPUT_PORT_REGEX = /(?:^conveyor_belt|^sorter_|^pile_sorter$|^splitter$|^automatic_piler$|^traffic_monitor$|^spray_coater$|^fractionator$|^assembling_machine_|^recomposing_assembler$|smelter|furnace|^oil_refinery$|chemical_plant|^miniature_particle_collider$)/;
const OUTPUT_ONLY_PORT_REGEX = /(?:^mining_machine$|^advanced_mining_machine$|^water_pump$|^oil_extractor$)/;

/**
 * 判断建筑是否具备真实物流/方向端口（决定是否渲染 3D 青色输入 / 琥珀色输出箭头）。
 * 非方向建筑（如 `wind_turbine`、`solar_panel`、`tesla_tower`、`matrix_lab`、`depot_mk1`、炮塔等）均返回 false。
 */
export function getBuildingPortSpec(buildingType: string): BuildingPortSpec {
  if (INPUT_OUTPUT_PORT_REGEX.test(buildingType)) {
    return { hasInput: true, hasOutput: true };
  }
  if (OUTPUT_ONLY_PORT_REGEX.test(buildingType)) {
    return { hasInput: false, hasOutput: true };
  }
  return { hasInput: false, hasOutput: false };
}

/** 方向名 → 旋转角度（度，0=北, 90=东, 180=南, 270=西）。 */
export function directionToRotationDeg(direction: CardinalDirection): number {
  const index = ROTATION_FACING.indexOf(direction);
  return index >= 0 ? index * 90 : 0;
}

/**
 * 90° 平滑弹簧旋转推进（最短角差路径；`frozen=true` 时立即对齐目标角度）。
 */
export function stepRotationSpring(
  currentRad: number,
  targetRad: number,
  velocityRad: number,
  dtSec: number,
  frozen = false,
): { angle: number; velocity: number; settled: boolean } {
  if (frozen || dtSec <= 0) {
    return { angle: targetRad, velocity: 0, settled: true };
  }
  const diff = Math.atan2(Math.sin(targetRad - currentRad), Math.cos(targetRad - currentRad));
  if (Math.abs(diff) < 1e-4 && Math.abs(velocityRad) < 1e-4) {
    return { angle: targetRad, velocity: 0, settled: true };
  }
  // 适度阻尼谐振子（omega=28, zeta=0.80）：~150ms 内干脆到位且带轻微机械锁定质感。
  const omega = 28;
  const zeta = 0.80;
  const step = Math.min(dtSec, 0.033);
  const accel = diff * omega * omega - 2 * zeta * omega * velocityRad;
  const nextVel = velocityRad + accel * step;
  const nextAngle = currentRad + nextVel * step;
  const rem = Math.atan2(Math.sin(targetRad - nextAngle), Math.cos(targetRad - nextAngle));
  if (Math.abs(rem) < 1e-4 && Math.abs(nextVel) < 1e-3) {
    return { angle: targetRad, velocity: 0, settled: true };
  }
  return { angle: nextAngle, velocity: nextVel, settled: false };
}

/** 单建筑建造全息预览输入。 */
export interface SingleGhostSpec {
  buildingType: string;
  /** 占地原点格（与 `assessBuildTiles` 一致）。 */
  tile: TilePoint;
  footprint: { width: number; height: number };
  /** 旋转角度（度：0 | 90 | 180 | 270）。 */
  rotation: number;
  /** 传送带显式方向（存在时覆盖 rotation）。 */
  direction?: CardinalDirection | null;
  /** 高架传送带层高（0..4）。 */
  elevation?: number;
  valid: boolean;
  faceSize: number;
}

/** 候选电网预连线端点。 */
export interface PowerLinkEndpoint {
  tile: TilePoint;
  buildingType?: string;
  footprint?: { width: number; height: number };
  valid?: boolean;
}

/** 多格路径预览条目（传送带拖拽 / Shift+拖拽链式建造）。 */
export interface PathGhostItem {
  buildingType: string;
  tile: TilePoint;
  footprint?: { width: number; height: number };
  rotation?: number;
  direction?: CardinalDirection | null;
  elevation?: number;
  valid: boolean;
}

/** 1-Gesture 分拣器拖拽连接弧输入。 */
export interface SorterDragArcSpec {
  from: TilePoint;
  to: TilePoint;
  valid: boolean;
  span?: number;
}

/** 拆除模式高亮目标建筑输入。 */
export interface DemolishTarget {
  id: string;
  tile: TilePoint;
  footprint: { width: number; height: number };
  buildingType?: string;
}

export interface BuildGhostHoloOptions {
  radius: number;
  scale: () => number;
  models: { building(type: string, width: number, depth: number, own: boolean): THREE.Object3D };
  normalOf?: (tile: TilePoint) => THREE.Vector3;
  /** 可复用 `VfxLayer.holo`；未传入时内部自建并在 `dispose()` 时销毁。 */
  holo?: HoloMaterials;
  frozen?: boolean;
}

/** 构造 3D 端口指向箭头几何（沿 -Z 指向，尖端在 z = -0.34，尾端在 z = +0.18，带实体立体厚边）。 */
function makePortArrow3DGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  // 在 XY 平面画出尖端朝 +Y 的锐利箭头，再绕 X 转 -90° 使其平铺于 XZ 平面且尖端指向 -Z。
  shape.moveTo(0, 0.34);
  shape.lineTo(0.19, 0.06);
  shape.lineTo(0.08, 0.09);
  shape.lineTo(0.08, -0.18);
  shape.lineTo(0, -0.12);
  shape.lineTo(-0.08, -0.18);
  shape.lineTo(-0.08, 0.09);
  shape.lineTo(-0.19, 0.06);
  shape.closePath();

  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: 0.06,
    bevelEnabled: false,
  });
  geom.rotateX(-Math.PI / 2);
  geom.translate(0, -0.03, 0);
  geom.computeVertexNormals();
  return geom;
}

/** 构造分拣器 3D 门型全息剪影（`IndustrialModels.building('sorter_*')` 为空组时的精致兜底模型）。 */
function makeSorterSilhouetteGroup(): THREE.Group {
  const group = new THREE.Group();
  group.name = 'holo-sorter-fallback';
  const dummyMat = new THREE.MeshBasicMaterial();
  const baseA = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.24), dummyMat);
  baseA.position.set(0, 0.09, 0.30);
  const baseB = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.24), dummyMat);
  baseB.position.set(0, 0.09, -0.30);
  const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.10, 0.72), dummyMat);
  bridge.position.set(0, 0.25, 0);
  const carriage = new THREE.Mesh(new THREE.BoxGeometry(0.30, 0.14, 0.22), dummyMat);
  carriage.position.set(0, 0.34, -0.04);
  group.add(baseA, baseB, bridge, carriage);
  return group;
}

/** 通用非空建筑模型兜底（防止测试假模型或空组返回零网格）。 */
function makeGenericSilhouetteGroup(width: number, depth: number): THREE.Group {
  const group = new THREE.Group();
  group.name = 'holo-generic-fallback';
  const dummyMat = new THREE.MeshBasicMaterial();
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(width * 0.78, Math.max(0.45, Math.min(width, depth) * 0.55), depth * 0.78),
    dummyMat,
  );
  body.position.y = Math.max(0.225, Math.min(width, depth) * 0.275);
  group.add(body);
  return group;
}

function hasAnyMesh(root: THREE.Object3D): boolean {
  let found = false;
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) found = true;
  });
  return found;
}

/** 创建全息虚线能量弧着色器（候选电网连线 & 分拣器一拖弧共用）。 */
function createHoloArcMaterial(colorHex: string, dashed: boolean, speed: number, opacity: number): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color(colorHex).multiplyScalar(1.48) },
      uTime: { value: 0 },
      uOpacity: { value: opacity },
      uDashed: { value: dashed ? 1 : 0 },
      uSpeed: { value: speed },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uTime;
      uniform float uOpacity;
      uniform float uDashed;
      uniform float uSpeed;
      varying vec2 vUv;
      void main() {
        float across = abs(vUv.y);
        float core = exp(-across * across * 6.5);
        float edge = 1.0 - smoothstep(0.68, 1.0, across);
        float pulse = fract(vUv.x * 1.05 - uTime * uSpeed);
        float wave = smoothstep(0.45, 0.85, pulse) * (1.0 - smoothstep(0.85, 0.99, pulse));
        float dash = smoothstep(0.14, 0.24, pulse) * (1.0 - smoothstep(0.58, 0.68, pulse));
        float energy = mix(0.38 + core * 0.45 + wave * 0.72, dash * (0.58 + core * 0.42), uDashed);
        float alpha = energy * edge * uOpacity;
        if (alpha <= 0.006) discard;
        vec3 col = mix(uColor, vec3(0.95, 1.0, 1.0), clamp(wave * 0.42 + core * 0.22, 0.0, 0.65));
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.95));
      }
    `,
  });
}

/** 构造贴合球面弧线的法向切面彩带几何。 */
function buildArcRibbonGeometry(
  points: readonly THREE.Vector3[],
  distances: readonly number[],
  halfWidth: number,
): THREE.BufferGeometry {
  const count = points.length;
  const positions = new Float32Array(count * 2 * 3);
  const uvs = new Float32Array(count * 2 * 2);
  const indices: number[] = [];

  const tangent = new THREE.Vector3();
  const radial = new THREE.Vector3();
  const side = new THREE.Vector3();
  const fallback = new THREE.Vector3(0, 1, 0);

  for (let i = 0; i < count; i++) {
    const curr = points[i];
    if (i === 0) tangent.subVectors(points[1], curr);
    else if (i === count - 1) tangent.subVectors(curr, points[i - 1]);
    else tangent.subVectors(points[i + 1], points[i - 1]);
    if (tangent.lengthSq() < 1e-10) tangent.set(1, 0, 0);
    else tangent.normalize();

    radial.copy(curr).normalize();
    side.crossVectors(tangent, radial);
    if (side.lengthSq() < 1e-8) side.crossVectors(tangent, fallback);
    side.normalize().multiplyScalar(halfWidth);

    const pIdx = i * 6;
    positions[pIdx] = curr.x - side.x;
    positions[pIdx + 1] = curr.y - side.y;
    positions[pIdx + 2] = curr.z - side.z;
    positions[pIdx + 3] = curr.x + side.x;
    positions[pIdx + 4] = curr.y + side.y;
    positions[pIdx + 5] = curr.z + side.z;

    const uIdx = i * 4;
    uvs[uIdx] = distances[i];
    uvs[uIdx + 1] = -1;
    uvs[uIdx + 2] = distances[i];
    uvs[uIdx + 3] = 1;

    if (i < count - 1) {
      const a = i * 2;
      indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/** 占地外框球面细带几何（沿 footprint 四角闭合）。 */
function buildFootprintFrameGeometry(
  origin: TilePoint,
  footprint: { width: number; height: number },
  faceSize: number,
  radius: number,
  tileSize: number,
  liftTiles: number,
): THREE.BufferGeometry {
  const centerTile = footprintCenterTile(origin, footprint, faceSize);
  const { normal, east, south } = tileFrame(centerTile, faceSize);
  const tileAngle = Math.PI / (2 * faceSize);
  const hw = footprint.width * 0.48 * tileAngle;
  const hh = footprint.height * 0.48 * tileAngle;
  const corner = (u: number, v: number) =>
    normal.clone().addScaledVector(east, u * hw).addScaledVector(south, v * hh).normalize();
  const loop = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
  return ribbonGeometry(loop, radius + tileSize * liftTiles, Math.max(tileSize * 0.032, 0.008));
}

const Z_AXIS = new THREE.Vector3(0, 0, 1);
const Y_AXIS = new THREE.Vector3(0, 1, 0);

interface SorterArcAnimState {
  points: THREE.Vector3[];
  tangents: THREE.Vector3[];
  normals: THREE.Vector3[];
  chevrons: THREE.Mesh[];
}

export class BuildGhostHolo {
  readonly group = new THREE.Group();
  private readonly singleGroup = new THREE.Group();
  private readonly singleHolder = new THREE.Group();
  private readonly singlePivot = new THREE.Group();
  private readonly singleModelSlot = new THREE.Group();
  private readonly singlePortsGroup = new THREE.Group();
  private readonly veinsGroup = new THREE.Group();
  private readonly powerArcsGroup = new THREE.Group();
  private readonly pathGroup = new THREE.Group();
  private readonly sorterArcGroup = new THREE.Group();
  private readonly demolishGroup = new THREE.Group();

  private readonly holo: HoloMaterials;
  private readonly ownsHolo: boolean;
  private readonly validMaterial: THREE.ShaderMaterial;
  private readonly invalidMaterial: THREE.ShaderMaterial;
  private readonly validFrameMaterial: THREE.MeshBasicMaterial;
  private readonly invalidFrameMaterial: THREE.MeshBasicMaterial;
  private readonly inputPortMaterial: THREE.MeshBasicMaterial;
  private readonly outputPortMaterial: THREE.MeshBasicMaterial;
  private readonly veinRingMaterial: THREE.MeshBasicMaterial;
  private readonly veinPrismMaterial: THREE.MeshBasicMaterial;
  private readonly powerArcMaterial: THREE.ShaderMaterial;
  private readonly powerCrownMaterial: THREE.MeshBasicMaterial;
  private readonly sorterArcValidMaterial: THREE.ShaderMaterial;
  private readonly sorterArcInvalidMaterial: THREE.ShaderMaterial;
  private readonly sorterChevronValidMaterial: THREE.MeshBasicMaterial;
  private readonly sorterChevronInvalidMaterial: THREE.MeshBasicMaterial;
  private readonly demolishEdgeMaterial: THREE.LineBasicMaterial;
  private readonly demolishFrameMaterial: THREE.MeshBasicMaterial;

  // 共享几何体（零逐帧/跨格分配）
  private readonly portArrowGeom: THREE.BufferGeometry;
  private readonly veinRingGeom = new THREE.RingGeometry(0.28, 0.42, 24);
  private readonly veinPrismGeom = new THREE.OctahedronGeometry(0.14, 0);
  private readonly crownRingGeom = new THREE.RingGeometry(0.16, 0.26, 20);
  private readonly unitBoxEdgesGeom = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
  private readonly sorterChevronGeom: THREE.BufferGeometry;

  // 模板池：按 buildingType:width:height 缓存单建筑全息克隆，悬停跨格零重建
  private readonly singleTemplateCache = new Map<string, THREE.Group>();
  // 多格路径池：按 buildingType:width:height 复用 3D 全息剪影实例
  private readonly pathModelPool = new Map<string, THREE.Group[]>();
  private readonly activePathModels: { key: string; model: THREE.Group; holder: THREE.Group }[] = [];
  private readonly pathFrameMeshes: THREE.Mesh[] = [];

  private singleFrameMesh: THREE.Mesh | null = null;
  private singleFrameSig = '';
  private singleActiveKey = '';
  private singleActiveSpec: SingleGhostSpec | null = null;
  private singleActiveModel: THREE.Group | null = null;
  private singleCurrentYaw = 0;
  private singleTargetYaw = 0;
  private singleYawVelocity = 0;
  private singleValid = true;
  private inputPortMesh: THREE.Mesh | null = null;
  private outputPortMesh: THREE.Mesh | null = null;

  private veinSignature = '';
  private veinPrisms: { mesh: THREE.Mesh; normal: THREE.Vector3; baseRadius: number; phase: number }[] = [];
  private veinRings: THREE.Mesh[] = [];

  private powerArcSignature = '';
  private powerArcMeshes: THREE.Mesh[] = [];

  private pathSignature = '';

  private sorterArcSignature = '';
  private sorterArcMeshes: THREE.Mesh[] = [];
  private sorterArcAnim: SorterArcAnimState | null = null;

  private demolishSignature = '';
  private demolishObjects: (THREE.LineSegments | THREE.Mesh)[] = [];

  private readonly radius: number;
  private readonly scale: () => number;
  private readonly models: BuildGhostHoloOptions['models'];
  private readonly normalOfFn?: (tile: TilePoint) => THREE.Vector3;
  private frozen: boolean;
  private timeSeconds = 0;

  constructor(parent: THREE.Object3D, options: BuildGhostHoloOptions) {
    this.radius = options.radius;
    this.scale = options.scale;
    this.models = options.models;
    this.normalOfFn = options.normalOf;
    this.frozen = Boolean(options.frozen);

    this.ownsHolo = !options.holo;
    this.holo = options.holo ?? new HoloMaterials();

    this.validMaterial = this.holo.get('build-ghost-valid', '__build_ghost_valid');
    this.validMaterial.uniforms.uProgress.value = 1.15;
    this.validMaterial.uniforms.uColor.value.set(BUILD_GHOST_COLORS.validBody).multiplyScalar(1.08);
    this.validMaterial.uniforms.uEdge.value.set(BUILD_GHOST_COLORS.validEdge).multiplyScalar(1.32);
    this.validMaterial.uniforms.uScan.value = 24;

    this.invalidMaterial = this.holo.get('build-ghost-invalid', '__build_ghost_invalid');
    this.invalidMaterial.uniforms.uProgress.value = 1.15;
    this.invalidMaterial.uniforms.uColor.value.set(BUILD_GHOST_COLORS.invalidBody).multiplyScalar(1.18);
    this.invalidMaterial.uniforms.uEdge.value.set(BUILD_GHOST_COLORS.invalidEdge).multiplyScalar(1.38);
    this.invalidMaterial.uniforms.uScan.value = 32;

    this.validFrameMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.validFrame).multiplyScalar(1.35),
      transparent: true,
      opacity: 0.84,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.invalidFrameMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.invalidFrame).multiplyScalar(1.42),
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.inputPortMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.inputPort).multiplyScalar(1.5),
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.outputPortMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.outputPort).multiplyScalar(1.48),
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.veinRingMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.veinRing).multiplyScalar(1.42),
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.veinPrismMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.veinPrism).multiplyScalar(1.5),
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });

    this.powerArcMaterial = createHoloArcMaterial(BUILD_GHOST_COLORS.powerArc, true, 1.9, 0.82);
    this.powerCrownMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.powerArc).multiplyScalar(1.55),
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.sorterArcValidMaterial = createHoloArcMaterial(BUILD_GHOST_COLORS.sorterArcValid, false, 2.4, 0.92);
    this.sorterArcInvalidMaterial = createHoloArcMaterial(BUILD_GHOST_COLORS.sorterArcInvalid, true, 2.0, 0.88);
    this.sorterChevronValidMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.sorterArcValid).multiplyScalar(1.65),
      transparent: true,
      opacity: 0.94,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    this.sorterChevronInvalidMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.sorterArcInvalid).multiplyScalar(1.65),
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.demolishEdgeMaterial = new THREE.LineBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.demolish).multiplyScalar(1.55),
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });
    this.demolishFrameMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(BUILD_GHOST_COLORS.demolish).multiplyScalar(1.45),
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.portArrowGeom = makePortArrow3DGeometry();
    this.sorterChevronGeom = makePortArrow3DGeometry();

    this.group.name = 'build-ghost-holo';
    this.singleGroup.name = 'build-ghost-single';
    this.veinsGroup.name = 'build-ghost-veins';
    this.powerArcsGroup.name = 'build-ghost-power-arcs';
    this.pathGroup.name = 'build-ghost-path';
    this.sorterArcGroup.name = 'build-ghost-sorter-arc';
    this.demolishGroup.name = 'build-ghost-demolish';

    this.singlePivot.add(this.singleModelSlot, this.singlePortsGroup);
    this.singleHolder.add(this.singlePivot);
    this.singleGroup.add(this.singleHolder);
    this.singleGroup.visible = false;

    this.group.add(
      this.singleGroup,
      this.veinsGroup,
      this.powerArcsGroup,
      this.pathGroup,
      this.sorterArcGroup,
      this.demolishGroup,
    );
    parent.add(this.group);
  }

  setFrozen(frozen: boolean): void {
    this.frozen = frozen;
    if (frozen && this.singleActiveSpec) {
      this.singleCurrentYaw = this.singleTargetYaw;
      this.singleYawVelocity = 0;
      this.singlePivot.rotation.y = this.singleCurrentYaw;
    }
  }

  private resolveNormal(tile: TilePoint, faceSize: number): THREE.Vector3 {
    return this.normalOfFn ? this.normalOfFn(tile).clone().normalize() : tileNormal(tile, faceSize);
  }

  private createHoloClone(buildingType: string, width: number, height: number, material: THREE.Material): THREE.Group {
    const raw = this.models.building(buildingType, width * 0.86, height * 0.86, true);
    let clone: THREE.Group;
    if (hasAnyMesh(raw)) {
      clone = raw.clone(true) as THREE.Group;
    } else if (/sorter/.test(buildingType)) {
      clone = makeSorterSilhouetteGroup();
    } else {
      clone = makeGenericSilhouetteGroup(width, height);
    }
    clone.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.material = material;
      obj.castShadow = false;
      obj.receiveShadow = false;
      obj.renderOrder = 22;
      obj.raycast = () => {};
    });
    return clone;
  }

  private applyMaterialToTree(root: THREE.Object3D, material: THREE.Material): void {
    root.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.material = material;
      }
    });
  }

  private computeCenterNormal(origin: TilePoint, footprint: { width: number; height: number }, faceSize: number): THREE.Vector3 {
    if (footprint.width <= 1 && footprint.height <= 1) {
      return this.resolveNormal(origin, faceSize);
    }
    const sum = new THREE.Vector3();
    for (let dy = 0; dy < footprint.height; dy++) {
      for (let dx = 0; dx < footprint.width; dx++) {
        sum.add(this.resolveNormal(surfaceOffset(origin, dx, dy, faceSize), faceSize));
      }
    }
    return sum.normalize();
  }

  private basisQuaternion(centerTile: TilePoint, centerNormal: THREE.Vector3, faceSize: number): THREE.Quaternion {
    const { east } = tileFrame(centerTile, faceSize);
    const tangentEast = east.clone().addScaledVector(centerNormal, -east.dot(centerNormal)).normalize();
    const tangentSouth = new THREE.Vector3().crossVectors(tangentEast, centerNormal).normalize();
    return new THREE.Quaternion().setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(tangentEast, centerNormal, tangentSouth),
    );
  }

  /**
   * 1. 设置单建筑 3D 全息预览（传 `null` 隐藏）。
   * 相同建筑跨格移动零模型/几何重建；旋转自动走弹簧插值（freeze 下瞬时对齐）。
   */
  setSingleGhost(spec: SingleGhostSpec | null): void {
    if (!spec) {
      this.singleActiveSpec = null;
      this.singleGroup.visible = false;
      if (this.singleFrameMesh) this.singleFrameMesh.visible = false;
      return;
    }

    const wasHidden = !this.singleGroup.visible || !this.singleActiveSpec;
    const width = Math.max(1, Math.round(spec.footprint.width));
    const height = Math.max(1, Math.round(spec.footprint.height));
    const cacheKey = `${spec.buildingType}:${width}:${height}`;
    const targetMat = spec.valid ? this.validMaterial : this.invalidMaterial;

    const changedType = cacheKey !== this.singleActiveKey;
    if (changedType) {
      if (this.singleActiveModel) this.singleActiveModel.removeFromParent();
      let cached = this.singleTemplateCache.get(cacheKey);
      if (!cached) {
        cached = this.createHoloClone(spec.buildingType, width, height, targetMat);
        this.singleTemplateCache.set(cacheKey, cached);
      } else {
        this.applyMaterialToTree(cached, targetMat);
      }
      this.singleActiveModel = cached;
      this.singleModelSlot.add(cached);
      this.singleActiveKey = cacheKey;
      this.singleValid = spec.valid;
      this.rebuildSinglePortArrows(spec.buildingType, width, height);
    } else if (this.singleValid !== spec.valid && this.singleActiveModel) {
      this.applyMaterialToTree(this.singleActiveModel, targetMat);
      this.singleValid = spec.valid;
    }

    const rotationDeg = spec.direction
      ? directionToRotationDeg(spec.direction)
      : rotationTurns(spec.rotation) * 90;
    const targetYaw = -(rotationDeg * Math.PI) / 180;
    this.singleTargetYaw = targetYaw;
    if (wasHidden || changedType || this.frozen) {
      this.singleCurrentYaw = targetYaw;
      this.singleYawVelocity = 0;
    }

    const ts = Math.max(this.scale(), 1e-4);
    const elevation = clampBeltElevation(spec.elevation ?? 0);
    const lift = 0.03 + elevation * BELT_LEVEL_HEIGHT;
    const centerTile = footprintCenterTile(spec.tile, { width, height }, spec.faceSize);
    const centerNormal = this.computeCenterNormal(spec.tile, { width, height }, spec.faceSize);

    this.singleHolder.position.copy(centerNormal).multiplyScalar(this.radius + ts * lift);
    this.singleHolder.quaternion.copy(this.basisQuaternion(centerTile, centerNormal, spec.faceSize));
    this.singleHolder.scale.setScalar(ts);
    this.singlePivot.rotation.y = this.singleCurrentYaw;
    this.singleGroup.visible = true;
    this.singleActiveSpec = spec;

    // 占地底座细框（仅当坐标/尺寸/高度/faceSize 变化时重建几何，合法切换只换材质指针）。
    const frameSig = `${spec.faceSize}|${spec.tile.x},${spec.tile.y}|${width}x${height}|${elevation}`;
    const frameMat = spec.valid ? this.validFrameMaterial : this.invalidFrameMaterial;
    if (frameSig !== this.singleFrameSig || !this.singleFrameMesh) {
      if (this.singleFrameMesh) {
        this.singleFrameMesh.removeFromParent();
        this.singleFrameMesh.geometry.dispose();
      }
      const frameGeom = buildFootprintFrameGeometry(
        spec.tile,
        { width, height },
        spec.faceSize,
        this.radius,
        ts,
        0.045 + elevation * BELT_LEVEL_HEIGHT,
      );
      this.singleFrameMesh = new THREE.Mesh(frameGeom, frameMat);
      this.singleFrameMesh.name = 'build-ghost-footprint-frame';
      this.singleFrameMesh.renderOrder = 21;
      this.singleFrameMesh.raycast = () => {};
      this.singleGroup.add(this.singleFrameMesh);
      this.singleFrameSig = frameSig;
    } else {
      this.singleFrameMesh.material = frameMat;
    }
    this.singleFrameMesh.visible = true;
  }

  private rebuildSinglePortArrows(buildingType: string, width: number, height: number): void {
    if (this.inputPortMesh) {
      this.inputPortMesh.removeFromParent();
      this.inputPortMesh = null;
    }
    if (this.outputPortMesh) {
      this.outputPortMesh.removeFromParent();
      this.outputPortMesh = null;
    }
    const spec = getBuildingPortSpec(buildingType);
    if (!spec.hasInput && !spec.hasOutput) return;

    // 输出端在正面 (-Z)，输入端在背面 (+Z)，均位于占地边缘外侧，随 pivot 同步弹簧旋转。
    const edgeOffset = Math.max(width, height) * 0.5 + 0.34;
    const arrowScale = Math.min(1.25, 0.78 + Math.min(width, height) * 0.14);
    const arrowY = 0.22;

    if (spec.hasOutput) {
      const outMesh = new THREE.Mesh(this.portArrowGeom, this.outputPortMaterial);
      outMesh.name = 'build-ghost-port-output';
      outMesh.position.set(0, arrowY, -edgeOffset);
      outMesh.scale.setScalar(arrowScale);
      outMesh.renderOrder = 24;
      outMesh.raycast = () => {};
      this.singlePortsGroup.add(outMesh);
      this.outputPortMesh = outMesh;
    }

    if (spec.hasInput) {
      const inMesh = new THREE.Mesh(this.portArrowGeom, this.inputPortMaterial);
      inMesh.name = 'build-ghost-port-input';
      // 位于背面 +Z，指向 -Z（朝建筑内部流入）。
      inMesh.position.set(0, arrowY, edgeOffset);
      inMesh.scale.setScalar(arrowScale);
      inMesh.renderOrder = 24;
      inMesh.raycast = () => {};
      this.singlePortsGroup.add(inMesh);
      this.inputPortMesh = inMesh;
    }
  }

  /**
   * 2. 设置矿机覆盖矿脉的 3D 翠绿-金脉冲高亮标记。
   */
  setMiningVeins(tiles: readonly TilePoint[], faceSize: number, valid = true): void {
    const sig = tiles.length === 0
      ? ''
      : `${faceSize}|${valid ? 1 : 0}|` + tiles.map((t) => `${Math.round(t.x)},${Math.round(t.y)}`).join(';');
    if (sig === this.veinSignature) return;
    this.veinSignature = sig;
    this.clearVeins();
    if (tiles.length === 0) return;

    const ts = Math.max(this.scale(), 1e-4);
    this.veinRingMaterial.color.set(valid ? BUILD_GHOST_COLORS.veinRing : BUILD_GHOST_COLORS.invalidFrame).multiplyScalar(1.42);
    this.veinPrismMaterial.color.set(valid ? BUILD_GHOST_COLORS.veinPrism : BUILD_GHOST_COLORS.invalidEdge).multiplyScalar(1.5);

    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const normal = this.resolveNormal(tile, faceSize);

      const ring = new THREE.Mesh(this.veinRingGeom, this.veinRingMaterial);
      ring.position.copy(normal).multiplyScalar(this.radius + ts * 0.065);
      ring.quaternion.setFromUnitVectors(Z_AXIS, normal);
      ring.scale.setScalar(ts);
      ring.renderOrder = 23;
      ring.raycast = () => {};
      this.veinsGroup.add(ring);
      this.veinRings.push(ring);

      const prism = new THREE.Mesh(this.veinPrismGeom, this.veinPrismMaterial);
      const baseRadius = this.radius + ts * 0.44;
      prism.position.copy(normal).multiplyScalar(baseRadius);
      prism.quaternion.setFromUnitVectors(Y_AXIS, normal);
      prism.scale.set(ts * 0.75, ts * 1.45, ts * 0.75);
      prism.renderOrder = 24;
      prism.raycast = () => {};
      this.veinsGroup.add(prism);
      this.veinPrisms.push({ mesh: prism, normal, baseRadius, phase: i * 0.65 });
    }
  }

  /**
   * 3. 设置悬停电力建筑/电塔的候选电网预连线全息垂链弧。
   */
  setPowerLinkCandidates(
    from: PowerLinkEndpoint | null,
    targets: readonly PowerLinkEndpoint[],
    faceSize: number,
  ): void {
    const sig = !from || targets.length === 0
      ? ''
      : `${faceSize}|${from.tile.x},${from.tile.y},${from.buildingType ?? ''}:${from.valid === false ? 0 : 1}|`
        + targets.map((t) => `${t.tile.x},${t.tile.y},${t.buildingType ?? ''}`).join(';');
    if (sig === this.powerArcSignature) return;
    this.powerArcSignature = sig;
    this.clearPowerArcs();
    if (!from || targets.length === 0) return;

    const ts = Math.max(this.scale(), 1e-4);
    const fromCenter = from.footprint && (from.footprint.width > 1 || from.footprint.height > 1)
      ? footprintCenterTile(from.tile, from.footprint, faceSize)
      : from.tile;
    const dirA = this.resolveNormal(fromCenter, faceSize);
    const hA = crownHeightForBuilding(from.buildingType, from.footprint);
    const halfWidth = Math.max(ts * 0.055, 0.01);

    this.powerArcMaterial.uniforms.uColor.value
      .set(from.valid === false ? BUILD_GHOST_COLORS.powerArcInvalid : BUILD_GHOST_COLORS.powerArc)
      .multiplyScalar(1.48);

    const scratch = new THREE.Vector3();
    for (const target of targets) {
      const toCenter = target.footprint && (target.footprint.width > 1 || target.footprint.height > 1)
        ? footprintCenterTile(target.tile, target.footprint, faceSize)
        : target.tile;
      const dirB = this.resolveNormal(toCenter, faceSize);
      const hB = crownHeightForBuilding(target.buildingType, target.footprint);
      const chordTiles = (dirA.distanceTo(dirB) * this.radius) / ts;
      if (chordTiles < 0.05) continue;

      const segments = THREE.MathUtils.clamp(Math.ceil(chordTiles * 2), 10, 28);
      const minCrown = Math.min(hA, hB);
      const sagDepth = THREE.MathUtils.clamp(chordTiles * 0.06, 0.08, Math.min(minCrown * 0.36, 0.9));
      const sagFloor = Math.min(minCrown * 0.85, 0.52);

      const points: THREE.Vector3[] = [];
      const distances: number[] = [];
      let accum = 0;
      for (let s = 0; s <= segments; s++) {
        const t = s / segments;
        const hLin = hA + (hB - hA) * t;
        const h = Math.max(sagFloor, hLin - sagDepth * 4 * t * (1 - t));
        scratch.copy(dirA).lerp(dirB, t).normalize().multiplyScalar(this.radius + h * ts);
        const pt = scratch.clone();
        if (s > 0) accum += pt.distanceTo(points[s - 1]) / ts;
        points.push(pt);
        distances.push(accum);
      }

      const arcMesh = new THREE.Mesh(
        buildArcRibbonGeometry(points, distances, halfWidth),
        this.powerArcMaterial,
      );
      arcMesh.renderOrder = 23;
      arcMesh.raycast = () => {};
      this.powerArcsGroup.add(arcMesh);
      this.powerArcMeshes.push(arcMesh);

      // 目标电塔冠顶发光对接环。
      const crownRing = new THREE.Mesh(this.crownRingGeom, this.powerCrownMaterial);
      crownRing.position.copy(points[points.length - 1]);
      crownRing.quaternion.setFromUnitVectors(Z_AXIS, dirB);
      crownRing.scale.setScalar(ts);
      crownRing.renderOrder = 24;
      crownRing.raycast = () => {};
      this.powerArcsGroup.add(crownRing);
      this.powerArcMeshes.push(crownRing);
    }
  }

  /**
   * 4. 设置多格路径 3D 全息预览（传送带拖拽路径 / Shift+拖拽链式建造），逐格着色（翠青合法 / 绯红非法）。
   */
  setPathPreview(items: readonly PathGhostItem[], faceSize: number): void {
    const sig = items.length === 0
      ? ''
      : `${faceSize}|` + items.map((item) => (
        `${item.buildingType}:${item.tile.x},${item.tile.y}:${item.footprint?.width ?? 1}x${item.footprint?.height ?? 1}:${item.direction ?? ''}:${item.rotation ?? 0}:${item.elevation ?? 0}:${item.valid ? 1 : 0}`
      )).join(';');
    if (sig === this.pathSignature) return;
    this.pathSignature = sig;
    this.releasePathModels();
    if (items.length === 0) return;

    const ts = Math.max(this.scale(), 1e-4);
    for (const item of items) {
      const width = Math.max(1, Math.round(item.footprint?.width ?? 1));
      const height = Math.max(1, Math.round(item.footprint?.height ?? 1));
      const key = `${item.buildingType}:${width}:${height}`;
      const mat = item.valid ? this.validMaterial : this.invalidMaterial;

      const pool = this.pathModelPool.get(key);
      let model = pool?.pop();
      if (!model) {
        model = this.createHoloClone(item.buildingType, width, height, mat);
      } else {
        this.applyMaterialToTree(model, mat);
      }

      const elevation = clampBeltElevation(item.elevation ?? 0);
      const lift = 0.03 + elevation * BELT_LEVEL_HEIGHT;
      const centerTile = footprintCenterTile(item.tile, { width, height }, faceSize);
      const centerNormal = this.computeCenterNormal(item.tile, { width, height }, faceSize);
      const rotationDeg = item.direction
        ? directionToRotationDeg(item.direction)
        : rotationTurns(item.rotation) * 90;

      const holder = new THREE.Group();
      holder.position.copy(centerNormal).multiplyScalar(this.radius + ts * lift);
      holder.quaternion.copy(this.basisQuaternion(centerTile, centerNormal, faceSize));
      holder.rotateY(-(rotationDeg * Math.PI) / 180);
      holder.scale.setScalar(ts);
      holder.add(model);
      this.pathGroup.add(holder);
      this.activePathModels.push({ key, model, holder });

      const frameGeom = buildFootprintFrameGeometry(
        item.tile,
        { width, height },
        faceSize,
        this.radius,
        ts,
        0.045 + elevation * BELT_LEVEL_HEIGHT,
      );
      const frame = new THREE.Mesh(
        frameGeom,
        item.valid ? this.validFrameMaterial : this.invalidFrameMaterial,
      );
      frame.renderOrder = 21;
      frame.raycast = () => {};
      this.pathGroup.add(frame);
      this.pathFrameMeshes.push(frame);
    }
  }

  /**
   * 5. 设置 1-Gesture 分拣器拖拽连接全息能量弧 + 流动方向箭头。
   */
  setSorterDragArc(arc: SorterDragArcSpec | null, faceSize: number): void {
    const sig = !arc
      ? ''
      : `${faceSize}|${arc.from.x},${arc.from.y}>${arc.to.x},${arc.to.y}:${arc.valid ? 1 : 0}:${arc.span ?? 0}`;
    if (sig === this.sorterArcSignature) return;
    this.sorterArcSignature = sig;
    this.clearSorterArc();
    if (!arc) return;

    const ts = Math.max(this.scale(), 1e-4);
    const dirA = this.resolveNormal(arc.from, faceSize);
    const dirB = this.resolveNormal(arc.to, faceSize);
    const spanTiles = Math.max(0.2, (dirA.distanceTo(dirB) * this.radius) / ts);
    const segments = 24;
    const apexLift = THREE.MathUtils.clamp(0.45 + spanTiles * 0.16, 0.55, 1.35);

    const points: THREE.Vector3[] = [];
    const distances: number[] = [];
    const normals: THREE.Vector3[] = [];
    let accum = 0;

    for (let i = 0; i <= segments; i++) {
      const t = i / segments;
      const n = dirA.clone().lerp(dirB, t).normalize();
      const lift = 0.24 + Math.sin(t * Math.PI) * apexLift;
      const pt = n.clone().multiplyScalar(this.radius + lift * ts);
      if (i > 0) accum += pt.distanceTo(points[i - 1]) / ts;
      points.push(pt);
      distances.push(accum);
      normals.push(n);
    }

    const tangents: THREE.Vector3[] = points.map((pt, i) => {
      const tVec = i < points.length - 1
        ? points[i + 1].clone().sub(pt)
        : pt.clone().sub(points[i - 1]);
      return tVec.lengthSq() > 1e-10 ? tVec.normalize() : new THREE.Vector3(1, 0, 0);
    });

    const arcMesh = new THREE.Mesh(
      buildArcRibbonGeometry(points, distances, Math.max(ts * 0.11, 0.015)),
      arc.valid ? this.sorterArcValidMaterial : this.sorterArcInvalidMaterial,
    );
    arcMesh.name = 'build-ghost-sorter-arc-ribbon';
    arcMesh.renderOrder = 25;
    arcMesh.raycast = () => {};
    this.sorterArcGroup.add(arcMesh);
    this.sorterArcMeshes.push(arcMesh);

    // 起点（青）与终点（琥珀/绯红）锚点环。
    const fromRing = new THREE.Mesh(this.veinRingGeom, this.inputPortMaterial);
    fromRing.position.copy(dirA).multiplyScalar(this.radius + ts * 0.08);
    fromRing.quaternion.setFromUnitVectors(Z_AXIS, dirA);
    fromRing.scale.setScalar(ts * 1.08);
    fromRing.renderOrder = 24;
    fromRing.raycast = () => {};

    const toRing = new THREE.Mesh(
      this.veinRingGeom,
      arc.valid ? this.outputPortMaterial : this.invalidFrameMaterial,
    );
    toRing.position.copy(dirB).multiplyScalar(this.radius + ts * 0.08);
    toRing.quaternion.setFromUnitVectors(Z_AXIS, dirB);
    toRing.scale.setScalar(ts * 1.12);
    toRing.renderOrder = 24;
    toRing.raycast = () => {};
    this.sorterArcGroup.add(fromRing, toRing);
    this.sorterArcMeshes.push(fromRing, toRing);

    // 沿弧线流动的 4 枚 3D 方向箭头。
    const chevrons: THREE.Mesh[] = [];
    const chevronMat = arc.valid ? this.sorterChevronValidMaterial : this.sorterChevronInvalidMaterial;
    for (let i = 0; i < 4; i++) {
      const mesh = new THREE.Mesh(this.sorterChevronGeom, chevronMat);
      mesh.scale.setScalar(ts * 0.85);
      mesh.renderOrder = 26;
      mesh.raycast = () => {};
      this.sorterArcGroup.add(mesh);
      chevrons.push(mesh);
    }
    this.sorterArcAnim = { points, tangents, normals, chevrons };
    this.positionSorterChevrons(this.frozen ? 0 : this.timeSeconds);
  }

  private positionSorterChevrons(timeSec: number): void {
    const anim = this.sorterArcAnim;
    if (!anim) return;
    const count = anim.chevrons.length;
    const maxIdx = anim.points.length - 1;
    const side = new THREE.Vector3();
    const up = new THREE.Vector3();
    const basis = new THREE.Matrix4();

    for (let i = 0; i < count; i++) {
      // 冻结时停在均匀确定位置 (0.2, 0.4, 0.6, 0.8)；实时态向前流畅滑动。
      const phase = this.frozen
        ? (i + 1) / (count + 1)
        : ((i / count + timeSec * 0.85) % 1 + 1) % 1;
      const fIdx = phase * maxIdx;
      const idx0 = Math.min(maxIdx, Math.floor(fIdx));
      const idx1 = Math.min(maxIdx, idx0 + 1);
      const frac = fIdx - idx0;

      const mesh = anim.chevrons[i];
      mesh.position.copy(anim.points[idx0]).lerp(anim.points[idx1], frac);
      const forward = anim.tangents[idx0].clone().lerp(anim.tangents[idx1], frac).normalize();
      const radial = anim.normals[idx0].clone().lerp(anim.normals[idx1], frac).normalize();
      // 箭头几何指向局部 -Z，因此局部 +Z = -forward，+Y = radial，+X = Y × Z。
      const localZ = forward.clone().negate();
      side.crossVectors(radial, localZ);
      if (side.lengthSq() < 1e-8) side.set(1, 0, 0);
      else side.normalize();
      up.crossVectors(localZ, side).normalize();
      basis.makeBasis(side, up, localZ);
      mesh.quaternion.setFromRotationMatrix(basis);
    }
  }

  /**
   * 6. 设置拆除模式（`X`）绯红 3D 线框包围盒与地面警告框高亮（支持悬停单体或框选多体）。
   */
  setDemolishHighlights(targets: readonly DemolishTarget[], faceSize: number): void {
    const sig = targets.length === 0
      ? ''
      : `${faceSize}|` + targets.map((t) => `${t.id}:${t.tile.x},${t.tile.y}:${t.footprint.width}x${t.footprint.height}:${t.buildingType ?? ''}`).join(';');
    if (sig === this.demolishSignature) return;
    this.demolishSignature = sig;
    this.clearDemolish();
    if (targets.length === 0) return;

    const ts = Math.max(this.scale(), 1e-4);
    for (const target of targets) {
      const width = Math.max(1, Math.round(target.footprint.width));
      const height = Math.max(1, Math.round(target.footprint.height));
      const centerTile = footprintCenterTile(target.tile, { width, height }, faceSize);
      const centerNormal = this.computeCenterNormal(target.tile, { width, height }, faceSize);
      const sy = buildingVerticalScale(width * 0.86, height * 0.86);
      const anchorTop = target.buildingType ? getBuildingAnchors(target.buildingType).topY : 0.96;
      const boxHeightTiles = Math.max(0.55, anchorTop * sy + 0.14);

      const cage = new THREE.LineSegments(this.unitBoxEdgesGeom, this.demolishEdgeMaterial);
      cage.name = `demolish-cage:${target.id}`;
      cage.position.copy(centerNormal).multiplyScalar(this.radius + ts * (boxHeightTiles * 0.5 + 0.04));
      cage.quaternion.copy(this.basisQuaternion(centerTile, centerNormal, faceSize));
      cage.scale.set(width * 0.96 * ts, boxHeightTiles * ts, height * 0.96 * ts);
      cage.renderOrder = 26;
      cage.raycast = () => {};
      this.demolishGroup.add(cage);
      this.demolishObjects.push(cage);

      const frameGeom = buildFootprintFrameGeometry(
        target.tile,
        { width, height },
        faceSize,
        this.radius,
        ts,
        0.055,
      );
      const frame = new THREE.Mesh(frameGeom, this.demolishFrameMaterial);
      frame.renderOrder = 25;
      frame.raycast = () => {};
      this.demolishGroup.add(frame);
      this.demolishObjects.push(frame);
    }
  }

  /**
   * 每帧推进：驱动弹簧 90° 旋转、全息扫描线、矿脉棱镜呼吸、电网/分拣器弧脉冲与拆除线框脉动。
   */
  update(dtSeconds: number, timeSeconds: number, frozen = this.frozen): void {
    this.frozen = frozen;
    const shaderTime = frozen ? 0 : timeSeconds;
    this.timeSeconds = shaderTime;

    if (this.ownsHolo) {
      this.holo.setTime(shaderTime);
    }

    // 1. 单建筑平滑弹簧旋转
    if (this.singleGroup.visible && this.singleActiveSpec) {
      const next = stepRotationSpring(
        this.singleCurrentYaw,
        this.singleTargetYaw,
        this.singleYawVelocity,
        dtSeconds,
        frozen,
      );
      this.singleCurrentYaw = next.angle;
      this.singleYawVelocity = next.velocity;
      this.singlePivot.rotation.y = this.singleCurrentYaw;

      // 端口箭头柔和脉动
      if (!frozen) {
        const pulse = 0.05 * Math.sin(shaderTime * 5.2);
        const edgeOffset = Math.max(
          this.singleActiveSpec.footprint.width,
          this.singleActiveSpec.footprint.height,
        ) * 0.5 + 0.34;
        if (this.outputPortMesh) this.outputPortMesh.position.z = -(edgeOffset + pulse);
        if (this.inputPortMesh) this.inputPortMesh.position.z = edgeOffset - pulse;
      }
    }

    // 2. 矿脉悬浮棱镜缓升呼吸与自旋
    if (this.veinPrisms.length > 0) {
      const ts = Math.max(this.scale(), 1e-4);
      for (const entry of this.veinPrisms) {
        const bob = frozen ? 0 : Math.sin(shaderTime * 3.4 + entry.phase) * ts * 0.09;
        entry.mesh.position.copy(entry.normal).multiplyScalar(entry.baseRadius + bob);
        if (!frozen) {
          entry.mesh.rotateOnAxis(Y_AXIS, dtSeconds * 1.4);
        }
      }
    }

    // 3. 候选电网弧 & 分拣器拖连弧流动着色器
    this.powerArcMaterial.uniforms.uTime.value = shaderTime;
    this.sorterArcValidMaterial.uniforms.uTime.value = shaderTime;
    this.sorterArcInvalidMaterial.uniforms.uTime.value = shaderTime;
    if (this.sorterArcAnim) {
      this.positionSorterChevrons(shaderTime);
    }

    // 4. 拆除线框脉冲
    const demolishPulse = frozen ? 0.92 : 0.68 + 0.28 * (0.5 + 0.5 * Math.sin(shaderTime * 7.5));
    this.demolishEdgeMaterial.opacity = demolishPulse;
    this.demolishFrameMaterial.opacity = demolishPulse * 0.88;
  }

  /** 读取当前单建筑全息旋转角度（弧度，便于单测验证弹簧收拢与冻结瞬时对齐）。 */
  get currentSingleYaw(): number {
    return this.singleCurrentYaw;
  }

  /** 遥测统计（供单测及调试面板查看缓存与活跃图元状态）。 */
  stats() {
    return {
      singleVisible: this.singleGroup.visible,
      singleHasInputPort: Boolean(this.inputPortMesh),
      singleHasOutputPort: Boolean(this.outputPortMesh),
      cachedTemplates: this.singleTemplateCache.size,
      veinCount: this.veinPrisms.length,
      powerArcCount: Math.floor(this.powerArcMeshes.length / 2),
      pathCount: this.activePathModels.length,
      sorterArcActive: Boolean(this.sorterArcAnim),
      demolishCount: Math.floor(this.demolishObjects.length / 2),
    };
  }

  /** 清空全部活跃预览（保留缓存模板与共享材质以便瞬时复用）。 */
  clear(): void {
    this.setSingleGhost(null);
    this.setMiningVeins([], 1);
    this.setPowerLinkCandidates(null, [], 1);
    this.setPathPreview([], 1);
    this.setSorterDragArc(null, 1);
    this.setDemolishHighlights([], 1);
  }

  private clearVeins(): void {
    for (const ring of this.veinRings) ring.removeFromParent();
    for (const prism of this.veinPrisms) prism.mesh.removeFromParent();
    this.veinRings.length = 0;
    this.veinPrisms.length = 0;
  }

  private clearPowerArcs(): void {
    for (const mesh of this.powerArcMeshes) {
      mesh.removeFromParent();
      if (mesh.geometry !== this.crownRingGeom) mesh.geometry.dispose();
    }
    this.powerArcMeshes.length = 0;
  }

  private releasePathModels(): void {
    for (const entry of this.activePathModels) {
      entry.model.removeFromParent();
      entry.holder.removeFromParent();
      let pool = this.pathModelPool.get(entry.key);
      if (!pool) {
        pool = [];
        this.pathModelPool.set(entry.key, pool);
      }
      if (pool.length < 48) pool.push(entry.model);
    }
    this.activePathModels.length = 0;
    for (const frame of this.pathFrameMeshes) {
      frame.removeFromParent();
      frame.geometry.dispose();
    }
    this.pathFrameMeshes.length = 0;
  }

  private clearSorterArc(): void {
    for (const mesh of this.sorterArcMeshes) {
      mesh.removeFromParent();
      if (mesh.geometry !== this.veinRingGeom) mesh.geometry.dispose();
    }
    this.sorterArcMeshes.length = 0;
    if (this.sorterArcAnim) {
      for (const chevron of this.sorterArcAnim.chevrons) chevron.removeFromParent();
      this.sorterArcAnim = null;
    }
  }

  private clearDemolish(): void {
    for (const obj of this.demolishObjects) {
      obj.removeFromParent();
      if (obj instanceof THREE.Mesh && obj.geometry !== this.unitBoxEdgesGeom) {
        obj.geometry.dispose();
      }
    }
    this.demolishObjects.length = 0;
  }

  dispose(): void {
    this.clear();
    if (this.singleFrameMesh) {
      this.singleFrameMesh.removeFromParent();
      this.singleFrameMesh.geometry.dispose();
      this.singleFrameMesh = null;
    }
    if (this.singleActiveModel) {
      this.singleActiveModel.removeFromParent();
      this.singleActiveModel = null;
    }
    this.singleTemplateCache.clear();
    this.pathModelPool.clear();

    if (this.ownsHolo) {
      this.holo.dispose();
    } else {
      this.holo.release('__build_ghost_valid');
      this.holo.release('__build_ghost_invalid');
    }

    this.validFrameMaterial.dispose();
    this.invalidFrameMaterial.dispose();
    this.inputPortMaterial.dispose();
    this.outputPortMaterial.dispose();
    this.veinRingMaterial.dispose();
    this.veinPrismMaterial.dispose();
    this.powerArcMaterial.dispose();
    this.powerCrownMaterial.dispose();
    this.sorterArcValidMaterial.dispose();
    this.sorterArcInvalidMaterial.dispose();
    this.sorterChevronValidMaterial.dispose();
    this.sorterChevronInvalidMaterial.dispose();
    this.demolishEdgeMaterial.dispose();
    this.demolishFrameMaterial.dispose();

    this.portArrowGeom.dispose();
    this.veinRingGeom.dispose();
    this.veinPrismGeom.dispose();
    this.crownRingGeom.dispose();
    this.unitBoxEdgesGeom.dispose();
    this.sorterChevronGeom.dispose();

    this.group.removeFromParent();
  }
}

/**
 * 选中 / 悬停反馈（3A 画质 vfx 分支 · 全息战术光环与 3D 角落信标升级）。
 *
 * - 选中建筑 = 占地四角 HDR 发光括号（每实例独立材质、收拢动画、不串扰）+ 4 根垂直全息角标光柱 + 战术地面光晕盘；
 * - 选中单位 = 分段旋转全息战术准星环（freeze 定格）+ 发光方向箭头；
 * - 悬停 = 柔和轻盈全息细环。
 *
 * 颜色沿用现有语义（主选中 `#fff1a8`、多选单位 `#9ef7c9`、建筑占地 `#ffd166`、
 * 悬停 `#5ef7dc`）；`bracketGeometry` 与 `SelectionOverlay.animate` 透明度口径 100% 兼容现有单测。
 */

import * as THREE from 'three';

import { ribbonGeometry } from '../surface-ribbon';
import { tileFrame, surfaceTileSize } from '../projection';
import type { TilePoint } from '../../model';

/** 颜色语义（与场景旧口径一致；追加实时框选候选高光青色）。 */
export const SELECTION_COLORS = {
  primary: '#fff1a8',
  multi: '#9ef7c9',
  footprint: '#ffd166',
  hover: '#5ef7dc',
  marquee: '#7cf7ff',
} as const;

/** 括号臂长（格，占一格的比例）。 */
export const BRACKET_ARM = 0.22;
/** 括号相对建筑模型的外扩（模型按占地 ×.86 建，括号略外一圈才不贴模型边）。 */
export const BRACKET_SPAN = 0.9;
/** 收拢动画时长（秒）。 */
export const BRACKET_SNAP_SECONDS = 0.22;

/** 括号围住的尺寸（格）：`tile` 是**占地中心**，`width/height` 是占地格数。 */
export interface BracketFootprint { width: number; height: number }

/**
 * 四角括号：以**占地中心**为圆心、按整块占地尺寸画在四角（不是逐格）。
 */
export function bracketGeometry(
  center: TilePoint, faceSize: number, radius: number, lineWidth: number, inset: number,
  footprint: BracketFootprint = { width: 1, height: 1 },
): THREE.BufferGeometry {
  const { normal, east, south } = tileFrame(center, faceSize);
  const tileAngle = Math.PI / (2 * faceSize);
  const width = Math.max(1, footprint.width), height = Math.max(1, footprint.height);
  const halfW = width * 0.5 * BRACKET_SPAN * tileAngle;
  const halfH = height * 0.5 * BRACKET_SPAN * tileAngle;
  const arm = Math.max(0.06, Math.min(width, height) * BRACKET_ARM * (1 - inset)) * tileAngle;
  const at = (u: number, v: number) => normal.clone()
    .addScaledVector(east, u).addScaledVector(south, v).normalize();
  const positions: number[] = [];
  const indices: number[] = [];
  let base = 0;
  const pushQuad = (a: THREE.Vector3, b: THREE.Vector3) => {
    const ribbon = ribbonGeometry([a, b], radius, lineWidth);
    const array = ribbon.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < array.count; i++) positions.push(array.getX(i), array.getY(i), array.getZ(i));
    indices.push(base, base + 1, base + 2, base + 2, base + 1, base + 3);
    base += 4;
    ribbon.dispose();
  };
  for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const corner = at(u * halfW, v * halfH);
    const armH = corner.clone().addScaledVector(east, -Math.sign(u) * arm).normalize();
    const armV = corner.clone().addScaledVector(south, -Math.sign(v) * arm).normalize();
    pushQuad(corner, armH);
    pushQuad(corner, armV);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * 建筑四角垂直全息信标（4 根十字交叉细光针，底亮顶透，增强 3D 空间锚定感）。
 */
function cornerBeaconsGeometry(
  center: TilePoint, faceSize: number, radius: number, tileSize: number,
  footprint: BracketFootprint = { width: 1, height: 1 },
): THREE.BufferGeometry {
  const { normal, east, south } = tileFrame(center, faceSize);
  const tileAngle = Math.PI / (2 * faceSize);
  const width = Math.max(1, footprint.width), height = Math.max(1, footprint.height);
  const halfW = width * 0.5 * BRACKET_SPAN * tileAngle;
  const halfH = height * 0.5 * BRACKET_SPAN * tileAngle;
  const pinHeight = Math.min(1.15, 0.32 + Math.min(width, height) * 0.08) * tileSize;
  const pinHalfW = Math.max(tileSize * 0.022, 0.008);
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  let base = 0;

  const pushStrip = (origin: THREE.Vector3, up: THREE.Vector3, side: THREE.Vector3) => {
    const b0 = origin.clone().addScaledVector(side, -pinHalfW);
    const b1 = origin.clone().addScaledVector(side, pinHalfW);
    const t0 = origin.clone().addScaledVector(up, pinHeight).addScaledVector(side, -pinHalfW * 0.35);
    const t1 = origin.clone().addScaledVector(up, pinHeight).addScaledVector(side, pinHalfW * 0.35);
    positions.push(...b0.toArray(), ...b1.toArray(), ...t0.toArray(), ...t1.toArray());
    colors.push(1, 1, 1, 0.85, 1, 1, 1, 0.85, 1, 1, 1, 0, 1, 1, 1, 0);
    indices.push(base, base + 1, base + 2, base + 2, base + 1, base + 3);
    base += 4;
  };

  for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const cornerNormal = normal.clone()
      .addScaledVector(east, u * halfW)
      .addScaledVector(south, v * halfH)
      .normalize();
    const origin = cornerNormal.clone().multiplyScalar(radius + tileSize * 0.05);
    pushStrip(origin, cornerNormal, east);
    pushStrip(origin, cornerNormal, south);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
  geometry.setIndex(indices);
  return geometry;
}

/** 单位细环（贴地），供单位选中/悬停。 */
export function ringGeometry(tile: TilePoint, faceSize: number, radius: number, lineWidth: number, ringRadius = 0.36): THREE.BufferGeometry {
  const { normal, east, south } = tileFrame(tile, faceSize);
  const angle = (ringRadius * surfaceTileSize(radius, faceSize)) / radius;
  const segments = 48;
  const loop = Array.from({ length: segments }, (_, i) => {
    const a = (i / segments) * Math.PI * 2;
    return normal.clone().multiplyScalar(Math.cos(angle))
      .addScaledVector(east, Math.sin(angle) * Math.cos(a))
      .addScaledVector(south, Math.sin(angle) * Math.sin(a))
      .normalize();
  });
  return ribbonGeometry(loop, radius + surfaceTileSize(radius, faceSize) * 0.04, lineWidth);
}

/** 单位全息分段准星盘：带极坐标 UV，由着色器绘制旋转四段弧 + 刻度。 */
function unitReticleQuad(tile: TilePoint, faceSize: number, radius: number, spanTiles: number): THREE.BufferGeometry {
  const { normal, east, south } = tileFrame(tile, faceSize);
  const tileSize = surfaceTileSize(radius, faceSize);
  const lift = radius + tileSize * 0.048;
  const half = spanTiles * tileSize;
  const p = (u: number, v: number) => normal.clone().multiplyScalar(lift)
    .addScaledVector(east, u * half)
    .addScaledVector(south, v * half);
  const p0 = p(-1, -1), p1 = p(1, -1), p2 = p(1, 1), p3 = p(-1, 1);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    ...p0.toArray(), ...p1.toArray(), ...p2.toArray(), ...p3.toArray(),
  ], 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([
    -1, -1, 1, -1, 1, 1, -1, 1,
  ], 2));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  return geometry;
}

/** 方向小三角（单位朝向前方的短箭头），贴地。 */
export function directionTriangle(tile: TilePoint, faceSize: number, radius: number, direction: { x: number; y: number }, size = 0.14): THREE.BufferGeometry {
  const { normal, east, south } = tileFrame(tile, faceSize);
  const tileSize = surfaceTileSize(radius, faceSize);
  const len = Math.hypot(direction.x, direction.y) || 1;
  const dx = direction.x / len, dy = direction.y / len;
  const forward = east.clone().multiplyScalar(dx).addScaledVector(south, dy).normalize();
  const right = new THREE.Vector3().crossVectors(normal, forward).normalize();
  const lift = radius + tileSize * 0.055;
  const tip = normal.clone().multiplyScalar(lift).addScaledVector(forward, tileSize * (0.44 + size * 1.15));
  const left = normal.clone().multiplyScalar(lift).addScaledVector(forward, tileSize * 0.42).addScaledVector(right, -tileSize * size * 0.72);
  const rightPt = normal.clone().multiplyScalar(lift).addScaledVector(forward, tileSize * 0.42).addScaledVector(right, tileSize * size * 0.72);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    ...tip.toArray(), ...left.toArray(), ...rightPt.toArray(),
  ], 3));
  geometry.setIndex([0, 1, 2]);
  return geometry;
}

/** 柔和地面光晕：中心亮、边缘透明的贴地圆盘（带极坐标 UV 供全息脉冲使用）。 */
export function glowDisc(tile: TilePoint, faceSize: number, radius: number, sizeTiles: number): THREE.BufferGeometry {
  const { normal, east, south } = tileFrame(tile, faceSize);
  const tileSize = surfaceTileSize(radius, faceSize);
  const angle = (sizeTiles * tileSize) / radius;
  const segments = 44;
  const positions: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];
  positions.push(...normal.clone().multiplyScalar(radius + tileSize * 0.03).toArray());
  colors.push(1, 1, 1, 1);
  uvs.push(0, 0);
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const point = normal.clone().multiplyScalar(Math.cos(angle))
      .addScaledVector(east, Math.sin(angle) * Math.cos(a))
      .addScaledVector(south, Math.sin(angle) * Math.sin(a))
      .normalize()
      .multiplyScalar(radius + tileSize * 0.03);
    positions.push(...point.toArray());
    colors.push(0, 0, 0, 0);
    uvs.push(Math.cos(a), Math.sin(a));
  }
  const indices: number[] = [];
  for (let i = 1; i <= segments; i++) indices.push(0, i, i + 1);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

/** 单位/悬停全息分段准星着色器：四段旋转外弧 + 精密内环 + 柔和光晕。 */
function makeUnitReticleMaterial(color: string, opacity: number, isHover: boolean): THREE.ShaderMaterial {
  const col = new THREE.Color(color).multiplyScalar(isHover ? 1.15 : 1.5);
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: col },
      uOpacity: { value: opacity },
      uTime: { value: 0 },
      uHover: { value: isHover ? 1 : 0 },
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
      uniform float uOpacity;
      uniform float uTime;
      uniform float uHover;
      varying vec2 vUv;
      void main() {
        float r = length(vUv);
        if (r > 1.0) discard;
        float a = atan(vUv.y, vUv.x);
        // 主细环 + 4 段缓慢旋转的外弧括号。
        float innerRing = exp(-pow((r - 0.68) * 24.0, 2.0));
        float outerRing = exp(-pow((r - 0.88) * 20.0, 2.0));
        float segMask = smoothstep(0.18, 0.32, abs(sin((a + uTime * 0.55) * 2.0)));
        float ticks = smoothstep(0.92, 0.98, abs(cos((a - uTime * 0.25) * 4.0))) * smoothstep(0.66, 0.72, r) * (1.0 - smoothstep(0.92, 0.97, r));
        float fill = (1.0 - smoothstep(0.0, 0.72, r)) * (uHover > 0.5 ? 0.08 : 0.14);
        float alpha = (innerRing * (uHover > 0.5 ? 0.58 : 0.92) + outerRing * segMask * (uHover > 0.5 ? 0.35 : 0.82) + ticks * 0.55 + fill) * uOpacity;
        if (alpha <= 0.004) discard;
        vec3 col = mix(uColor, vec3(1.0, 0.99, 0.94), innerRing * 0.35);
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }
    `,
  });
}

/** 建筑地面全息光晕盘着色器：中心柔和亮斑 + 同心淡细环。 */
function makeGroundPadMaterial(color: string): THREE.ShaderMaterial {
  const col = new THREE.Color(color).multiplyScalar(1.2);
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: col },
      uTime: { value: 0 },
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
      varying vec2 vUv;
      void main() {
        float r = length(vUv);
        if (r > 1.0) discard;
        float glow = pow(1.0 - r, 2.2) * 0.2;
        float ring = exp(-pow((r - 0.86) * 22.0, 2.0)) * 0.18;
        float pulse = 0.88 + 0.12 * sin(uTime * 2.4);
        float alpha = (glow + ring) * pulse;
        if (alpha <= 0.003) discard;
        gl_FragColor = vec4(uColor, alpha);
      }
    `,
  });
}

export interface SelectionItem {
  key: string;
  /** 建筑 = 占地**中心格**（`footprintCenterTile`），单位/悬停 = 实体所在格。 */
  tile: TilePoint;
  color: string;
  kind: 'building' | 'unit' | 'hover';
  /** 关联的单位 ID（用于每帧平滑跟随单位实时球面位置与朝向）。 */
  unitId?: string;
  /** 单位朝向（可选）：给方向小三角用。 */
  direction?: { x: number; y: number };
  /** 建筑占地格列表（地面光晕按它铺满整块；括号尺寸取 `footprintSize`）。 */
  footprint?: TilePoint[];
  /** 建筑占地格数（括号按整块画，1×1/3×3/5×5 各一档）。 */
  footprintSize?: BracketFootprint;
  opacity: number;
}

/** 框选拖拽中的实时候选高亮条目（支持单位圈与建筑括号）。 */
export interface MarqueeCandidate {
  id: string;
  tile: TilePoint;
  kind?: 'unit' | 'building';
  footprintSize?: BracketFootprint;
}

/** 框选拖拽候选用共享脉冲青色准星着色器（所有候选单位共用 1 份材质，0 额外编译）。 */
function makeMarqueeReticleMaterial(): THREE.ShaderMaterial {
  const col = new THREE.Color(SELECTION_COLORS.marquee).multiplyScalar(1.45);
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: col },
      uTime: { value: 0 },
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
      varying vec2 vUv;
      void main() {
        float r = length(vUv);
        if (r > 1.0) discard;
        float a = atan(vUv.y, vUv.x);
        float pulse = 0.82 + 0.18 * sin(uTime * 6.0);
        float ring = exp(-pow((r - 0.78) * 26.0, 2.0));
        float outerDash = exp(-pow((r - 0.93) * 24.0, 2.0)) * smoothstep(0.15, 0.35, sin((a - uTime * 2.2) * 4.0));
        float fill = (1.0 - smoothstep(0.0, 0.76, r)) * 0.16;
        float alpha = (ring * 0.92 + outerDash * 0.78 + fill) * pulse;
        if (alpha <= 0.004) discard;
        vec3 col = mix(uColor, vec3(0.95, 1.0, 1.0), ring * 0.4);
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }
    `,
  });
}

/** 局部空间单位全息准星盘（XZ 平面，法线 +Y，前向 +Z）：支持每帧零分配跟随移动单位。 */
function localUnitReticleQuad(tileSize: number, spanTiles: number): THREE.BufferGeometry {
  const half = spanTiles * tileSize;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    -half, 0, -half,
    half, 0, -half,
    half, 0, half,
    -half, 0, half,
  ], 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([
    -1, -1, 1, -1, 1, 1, -1, 1,
  ], 2));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  return geometry;
}

/** 局部空间单位方向小三角（XZ 平面，指向 +Z 前方）。 */
function localDirectionTriangle(tileSize: number, size = 0.14): THREE.BufferGeometry {
  const lift = tileSize * 0.007;
  const tipZ = tileSize * (0.44 + size * 1.15);
  const baseZ = tileSize * 0.42;
  const halfW = tileSize * size * 0.72;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([
    0, lift, tipZ,
    -halfW, lift, baseZ,
    halfW, lift, baseZ,
  ], 3));
  geometry.setIndex([0, 1, 2]);
  return geometry;
}

const _selUp = new THREE.Vector3(0, 1, 0);
const _selNormal = new THREE.Vector3();
const _selEast = new THREE.Vector3();
const _selSouth = new THREE.Vector3();
const _selBasis = new THREE.Matrix4();
const _selYaw = new THREE.Quaternion();

/** 单位局部坐标系（+Y=法线，+Z=南，绕 +Y 偏航 heading 弧度）。 */
function applyUnitPoseToObject(
  object: THREE.Object3D,
  normal: THREE.Vector3,
  radius: number,
  tileSize: number,
  heading?: number,
  baseFrame?: { east: THREE.Vector3; south: THREE.Vector3 },
): void {
  _selNormal.copy(normal).normalize();
  object.position.copy(_selNormal).multiplyScalar(radius + tileSize * 0.048);
  if (baseFrame) {
    _selBasis.makeBasis(baseFrame.east, _selNormal, baseFrame.south);
    object.quaternion.setFromRotationMatrix(_selBasis);
  } else {
    const refY = Math.abs(_selNormal.y) < 0.99 ? _selUp : new THREE.Vector3(0, 0, 1);
    _selEast.crossVectors(refY, _selNormal).normalize();
    _selSouth.crossVectors(_selEast, _selNormal).normalize();
    _selBasis.makeBasis(_selEast, _selNormal, _selSouth);
    object.quaternion.setFromRotationMatrix(_selBasis);
  }
  if (heading !== undefined && Number.isFinite(heading)) {
    _selYaw.setFromAxisAngle(_selUp, heading);
    object.quaternion.multiply(_selYaw);
  }
}

/**
 * 选中/悬停反馈层：HDR 四角括号 + 3D 角落信标（建筑）、旋转分段准星 + 方向箭头（单位）、悬停全息环，
 * 以及 Shift+左键框选拖拽时的实时候选高亮层（独立 sibling 组，不干扰既有 `group.children` 索引）。
 */
export class SelectionOverlay {
  readonly group = new THREE.Group();
  readonly marqueeGroup = new THREE.Group();
  private readonly beaconMaterial = new THREE.MeshBasicMaterial({
    color: 0xffffff, transparent: true, opacity: 0.72, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide, vertexColors: true, toneMapped: false,
  });
  private readonly marqueeUnitMaterial = makeMarqueeReticleMaterial();
  private readonly marqueeBracketMaterial = new THREE.MeshBasicMaterial({
    color: new THREE.Color(SELECTION_COLORS.marquee).multiplyScalar(1.4),
    transparent: true,
    opacity: 0.88,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
  private entries = new Map<string, {
    mesh: THREE.Mesh;
    kind: SelectionItem['kind'];
    unitId?: string;
    color: string;
    born: number;
    tile: TilePoint;
    footprint?: TilePoint[];
    footprintSize?: BracketFootprint;
    ownMaterial: boolean;
  }>();
  private unitEntries = new Map<string, THREE.Mesh[]>();
  private extras: { mesh: THREE.Mesh; ownMaterial: boolean; animatedShader?: THREE.ShaderMaterial }[] = [];
  private marqueeMeshes: THREE.Mesh[] = [];
  private marqueeSignature = '';
  private radius: number;
  private scale: () => number;
  private signature = '';

  constructor(parent: THREE.Object3D, radius: number, scale: () => number) {
    this.radius = radius;
    this.scale = scale;
    this.group.name = 'selection-overlay';
    this.marqueeGroup.name = 'selection-marquee-overlay';
    parent.add(this.group);
    parent.add(this.marqueeGroup);
  }

  private createBracketMaterial(color: string, opacity: number): THREE.MeshBasicMaterial {
    // 独立克隆（修复共享材质被 animate 互改 bug），轻微 HDR 增益让括号清晰发光且精确遵守 opacity 曲线。
    const boosted = new THREE.Color(color).multiplyScalar(1.42);
    return new THREE.MeshBasicMaterial({
      color: boosted, transparent: true, opacity, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
    });
  }

  /** 同步选中/悬停项（签名不变直接返回）。 */
  sync(items: readonly SelectionItem[], faceSize: number, now: number): void {
    const signature = JSON.stringify(items.map((item) => [
      item.key, item.tile.x, item.tile.y, item.color, item.kind,
      item.footprint?.length ?? 0, item.footprintSize?.width ?? 0, item.footprintSize?.height ?? 0, item.opacity,
    ]));
    if (signature === this.signature) return;
    this.signature = signature;
    for (const entry of this.entries.values()) {
      entry.mesh.removeFromParent();
      entry.mesh.geometry.dispose();
      if (entry.ownMaterial) (entry.mesh.material as THREE.Material).dispose();
    }
    this.entries.clear();
    this.unitEntries.clear();
    for (const extra of this.extras) {
      extra.mesh.removeFromParent();
      extra.mesh.geometry.dispose();
      if (extra.ownMaterial) (extra.mesh.material as THREE.Material).dispose();
    }
    this.extras = [];

    const tileSize = this.scale();
    for (const item of items) {
      const worldWidth = Math.max(tileSize * 0.022, 0.007);
      if (item.kind === 'building') {
        const material = this.createBracketMaterial(item.color, item.opacity);
        const geometry = bracketGeometry(item.tile, faceSize, this.radius + tileSize * 0.05, worldWidth, 0, item.footprintSize);
        const mesh = new THREE.Mesh(geometry, material);
        mesh.renderOrder = 12;
        this.group.add(mesh);
        this.entries.set(item.key, {
          mesh, kind: item.kind, color: item.color, born: now, tile: item.tile,
          footprint: item.footprint, footprintSize: item.footprintSize, ownMaterial: true,
        });
        // 3D 角落垂直全息信标：让建筑选框拥有立体空间锚定感。
        const beaconMat = this.beaconMaterial.clone();
        beaconMat.color.set(item.color).multiplyScalar(1.35);
        const beacon = new THREE.Mesh(cornerBeaconsGeometry(item.tile, faceSize, this.radius, tileSize, item.footprintSize), beaconMat);
        beacon.renderOrder = 12;
        this.group.add(beacon);
        this.extras.push({ mesh: beacon, ownMaterial: true });

        if (item.footprint?.length) {
          const span = Math.sqrt(item.footprint.length) * 0.78;
          const padMat = makeGroundPadMaterial(item.color);
          const pad = new THREE.Mesh(glowDisc(item.tile, faceSize, this.radius, Math.max(0.9, span)), padMat);
          pad.renderOrder = 10;
          this.group.add(pad);
          this.extras.push({ mesh: pad, ownMaterial: true, animatedShader: padMat });
        }
      } else if (item.kind === 'unit') {
        const reticleMat = makeUnitReticleMaterial(item.color, item.opacity, false);
        const reticle = new THREE.Mesh(localUnitReticleQuad(tileSize, 0.48), reticleMat);
        reticle.renderOrder = 12;
        const frame = tileFrame(item.tile, faceSize);
        const initialHeading = item.direction ? Math.atan2(item.direction.x, item.direction.y) : 0;
        applyUnitPoseToObject(reticle, frame.normal, this.radius, tileSize, initialHeading, frame);
        this.group.add(reticle);
        this.entries.set(item.key, {
          mesh: reticle, kind: item.kind, unitId: item.unitId, color: item.color, born: now, tile: item.tile, ownMaterial: true,
        });
        if (item.unitId) {
          const list = this.unitEntries.get(item.unitId);
          if (list) list.push(reticle);
          else this.unitEntries.set(item.unitId, [reticle]);
        }
        if (item.direction) {
          const triMat = this.createBracketMaterial(item.color, item.opacity);
          const triangle = new THREE.Mesh(localDirectionTriangle(tileSize), triMat);
          triangle.renderOrder = 13;
          reticle.add(triangle);
          this.extras.push({ mesh: triangle, ownMaterial: true });
        }
      } else {
        const reticleMat = makeUnitReticleMaterial(item.color, item.opacity, true);
        const reticle = new THREE.Mesh(unitReticleQuad(item.tile, faceSize, this.radius, 0.56), reticleMat);
        reticle.renderOrder = 11;
        this.group.add(reticle);
        this.entries.set(item.key, {
          mesh: reticle, kind: item.kind, color: item.color, born: now, tile: item.tile, ownMaterial: true,
        });
      }
    }
  }

  /**
   * 实时框选候选高亮（Shift+LMB 拖拽过程中实时更新候选单位/建筑；签名不变不重建几何）。
   */
  setMarqueeHighlights(candidates: readonly MarqueeCandidate[], faceSize: number): void {
    const signature = candidates.length === 0
      ? ''
      : `${faceSize}|` + candidates.map((c) => `${c.id}:${Math.round(c.tile.x)},${Math.round(c.tile.y)}:${c.kind ?? 'unit'}:${c.footprintSize?.width ?? 1}x${c.footprintSize?.height ?? 1}`).join(';');
    if (signature === this.marqueeSignature) return;
    this.marqueeSignature = signature;

    for (const mesh of this.marqueeMeshes) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
    }
    this.marqueeMeshes = [];
    if (candidates.length === 0) return;

    const tileSize = this.scale();
    const worldWidth = Math.max(tileSize * 0.024, 0.008);
    for (const candidate of candidates) {
      if (candidate.kind === 'building') {
        const geometry = bracketGeometry(
          candidate.tile,
          faceSize,
          this.radius + tileSize * 0.055,
          worldWidth,
          0,
          candidate.footprintSize ?? { width: 1, height: 1 },
        );
        const mesh = new THREE.Mesh(geometry, this.marqueeBracketMaterial);
        mesh.renderOrder = 14;
        this.marqueeGroup.add(mesh);
        this.marqueeMeshes.push(mesh);
      } else {
        const geometry = unitReticleQuad(candidate.tile, faceSize, this.radius + tileSize * 0.01, 0.56);
        const mesh = new THREE.Mesh(geometry, this.marqueeUnitMaterial);
        mesh.renderOrder = 14;
        this.marqueeGroup.add(mesh);
        this.marqueeMeshes.push(mesh);
      }
    }
  }

  /** 清空实时框选候选高亮。 */
  clearMarqueeHighlights(): void {
    this.setMarqueeHighlights([], 1);
  }

  get marqueeCount(): number {
    return this.marqueeMeshes.length;
  }

  /**
   * 选中动画：建筑括号 220ms 收拢增亮（精确保持 `0.95 * (0.55 + eased * 0.45)` 单测契约）；
   * 单位准星、地面光晕与框选高亮在非冻结态缓慢旋转呼吸，冻结时停在固定相位 `0`。
   */
  animate(seconds: number, frozen: boolean): void {
    const shaderTime = frozen ? 0 : seconds;
    for (const entry of this.entries.values()) {
      if (entry.kind === 'building') {
        const t = frozen ? 1 : Math.min(1, Math.max(0, (seconds - entry.born) / BRACKET_SNAP_SECONDS));
        const eased = 1 - (1 - t) ** 3;
        (entry.mesh.material as THREE.MeshBasicMaterial).opacity = 0.95 * (0.55 + eased * 0.45);
      } else if (entry.mesh.material instanceof THREE.ShaderMaterial) {
        entry.mesh.material.uniforms.uTime.value = shaderTime;
      }
    }
    for (const extra of this.extras) {
      if (extra.animatedShader) extra.animatedShader.uniforms.uTime.value = shaderTime;
    }
    this.marqueeUnitMaterial.uniforms.uTime.value = shaderTime;
    this.marqueeBracketMaterial.opacity = frozen ? 0.88 : 0.72 + 0.2 * Math.sin(shaderTime * 6);
  }

  /** 每帧零分配同步选中单位的实时球面位置与朝向（使选框环与方向箭头紧贴机甲底座）。 */
  updateUnitPose(unitId: string, normal: THREE.Vector3, baseQuaternion?: THREE.Quaternion): void {
    const meshes = this.unitEntries.get(unitId);
    if (!meshes || meshes.length === 0) return;
    const liftRadius = this.radius + this.scale() * 0.048;
    _selNormal.copy(normal).normalize();
    for (const mesh of meshes) {
      mesh.position.copy(_selNormal).multiplyScalar(liftRadius);
      if (baseQuaternion) {
        mesh.quaternion.copy(baseQuaternion);
      }
    }
  }

  get count(): number { return this.entries.size; }

  dispose(): void {
    for (const entry of this.entries.values()) {
      entry.mesh.removeFromParent();
      entry.mesh.geometry.dispose();
      if (entry.ownMaterial) (entry.mesh.material as THREE.Material).dispose();
    }
    this.entries.clear();
    this.unitEntries.clear();
    for (const extra of this.extras) {
      extra.mesh.removeFromParent();
      extra.mesh.geometry.dispose();
      if (extra.ownMaterial) (extra.mesh.material as THREE.Material).dispose();
    }
    this.extras = [];
    for (const mesh of this.marqueeMeshes) {
      mesh.removeFromParent();
      mesh.geometry.dispose();
    }
    this.marqueeMeshes = [];
    this.marqueeSignature = '';
    this.marqueeUnitMaterial.dispose();
    this.marqueeBracketMaterial.dispose();
    this.beaconMaterial.dispose();
    this.marqueeGroup.removeFromParent();
    this.group.removeFromParent();
  }
}

import * as THREE from 'three';

import {
  CommandMarkerTrack,
  crosshairPose,
  rippleRings,
  type CommandMarker,
  type CommandMarkerKind,
  type CommandMarkerSpec,
} from '../command-markers';

/** 扩展 RTS 命令标记类型（向后兼容 `CommandMarkerKind`）。 */
export type ExtendedCommandMarkerKind = CommandMarkerKind | 'patrol' | 'attack_move';

export interface ExtendedCommandMarkerSpec {
  kind: ExtendedCommandMarkerKind;
  position: { x: number; y: number };
}

/** 测地线命令路径类型。 */
export type OrderPathKind = 'move' | 'attack' | 'attack_move' | 'patrol';

/** 单条单位 → 目标格的测地线命令路径。 */
export interface OrderPathItem {
  id: string;
  from: { x: number; y: number };
  to: { x: number; y: number };
  kind: OrderPathKind;
}

/** 悬停命令预览（从已选单位集合到当前悬停目标格的虚线预览路径）。 */
export interface OrderPathPreview {
  origins: readonly { x: number; y: number }[];
  target: { x: number; y: number };
  kind: OrderPathKind;
}

/** HDR 增益配色（标定于 ACESFilmic exposure=0.92, bloomThreshold=1.20）。 */
export const ORDER_MARKER_COLORS: Record<ExtendedCommandMarkerKind, number> = {
  move: 0x4ff6d8,
  attack: 0xff384f,
  attack_move: 0xff6b3d,
  patrol: 0xffcf4d,
};

const Z = new THREE.Vector3(0, 0, 1);

/** 根据相机高度计算标记/路径的可读性放大系数（贴地 ≈1.05×，高空轨道平滑增至 3.4×）。 */
export function commandMarkerScaleFactor(altitude: number, tileSize: number): number {
  const ts = Math.max(tileSize, 1e-4);
  if (!Number.isFinite(altitude) || altitude <= 0) return 1;
  return THREE.MathUtils.clamp(1.05 + Math.max(0, altitude - ts * 12) / (ts * 55), 1.05, 3.4);
}

/**
 * 球面测地线弧采样（从起点法线沿大圆平滑拱起至终点法线，避开地面建筑/传送带穿模）。
 */
export function geodesicArcPoints(
  fromNormal: THREE.Vector3,
  toNormal: THREE.Vector3,
  radius: number,
  tileSize: number,
  liftBase = 0.14,
): { points: THREE.Vector3[]; distances: number[]; spanTiles: number } {
  const dirA = fromNormal.clone().normalize();
  const dirB = toNormal.clone().normalize();
  const ts = Math.max(tileSize, 1e-4);
  const angle = Math.acos(THREE.MathUtils.clamp(dirA.dot(dirB), -1, 1));
  const spanTiles = (angle * radius) / ts;
  const segments = THREE.MathUtils.clamp(Math.ceil(spanTiles * 2), 10, 48);
  const arcLift = THREE.MathUtils.clamp(spanTiles * 0.035, 0.05, 0.55);

  const points: THREE.Vector3[] = [];
  const distances: number[] = [];
  const scratch = new THREE.Vector3();
  let accum = 0;

  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    scratch.copy(dirA).lerp(dirB, t);
    if (scratch.lengthSq() < 1e-10) {
      // 极端对跖点兜底：取正交轴绕行
      scratch.set(-dirA.y, dirA.x, dirA.z).normalize();
    } else {
      scratch.normalize();
    }
    const lift = liftBase + Math.sin(t * Math.PI) * arcLift;
    const pt = scratch.clone().multiplyScalar(radius + lift * ts);
    if (i > 0) accum += pt.distanceTo(points[i - 1]) / ts;
    points.push(pt);
    distances.push(accum);
  }
  return { points, distances, spanTiles };
}

/** 将球面折线展开为贴球切向彩带几何（UV.x = 沿程格数，UV.y = 横向 -1..1）。 */
function buildGeodesicRibbonGeometry(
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

    const pLeftX = curr.x - side.x;
    const pLeftY = curr.y - side.y;
    const pLeftZ = curr.z - side.z;
    const pRightX = curr.x + side.x;
    const pRightY = curr.y + side.y;
    const pRightZ = curr.z + side.z;

    const pIdx = i * 6;
    positions[pIdx] = pLeftX;
    positions[pIdx + 1] = pLeftY;
    positions[pIdx + 2] = pLeftZ;
    positions[pIdx + 3] = pRightX;
    positions[pIdx + 4] = pRightY;
    positions[pIdx + 5] = pRightZ;

    const uIdx = i * 4;
    const dist = distances[i];
    uvs[uIdx] = dist;
    uvs[uIdx + 1] = -1;
    uvs[uIdx + 2] = dist;
    uvs[uIdx + 3] = 1;

    if (i < count - 1) {
      const a = i * 2;
      const b = a + 1;
      const c = a + 2;
      const d = a + 3;
      indices.push(a, b, c, b, d, c);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

const ORDER_PATH_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const ORDER_PATH_FRAGMENT = /* glsl */ `
  uniform vec3 uColor;
  uniform float uTime;
  uniform float uOpacity;
  uniform float uDashed;
  uniform float uFlowSpeed;

  varying vec2 vUv;

  void main() {
    float across = abs(vUv.y);
    float core = exp(-across * across * 7.5);
    float edgeSoft = 1.0 - smoothstep(0.65, 1.0, across);

    // 方向前进 V 型流动光纹（从单位流向目标格）
    float chevronPhase = fract((vUv.x - across * 0.42) * 0.85 - uTime * uFlowSpeed);
    float chevron = smoothstep(0.55, 0.88, chevronPhase) * (1.0 - smoothstep(0.88, 0.99, chevronPhase));

    // 悬停预览：锐利行进虚线；生效命令：连续半透明光轨 + 流动箭头脉冲
    float dashPhase = fract(vUv.x * 1.15 - uTime * (uFlowSpeed * 0.95));
    float dashMask = smoothstep(0.12, 0.22, dashPhase) * (1.0 - smoothstep(0.62, 0.72, dashPhase));

    float pattern = mix(0.32 + core * 0.42 + chevron * 0.78, dashMask * (0.55 + core * 0.45), uDashed);
    float alpha = pattern * edgeSoft * uOpacity;
    if (alpha <= 0.008) discard;

    vec3 col = mix(uColor, vec3(0.96, 1.0, 1.0), clamp(chevron * 0.45 + core * 0.25, 0.0, 0.7));
    gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.96));
  }
`;

function createOrderPathMaterial(kind: OrderPathKind, dashed: boolean, opacity: number): THREE.ShaderMaterial {
  const hdrGain = dashed ? 1.45 : 1.75;
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color(ORDER_MARKER_COLORS[kind]).multiplyScalar(hdrGain) },
      uTime: { value: 0 },
      uOpacity: { value: opacity },
      uDashed: { value: dashed ? 1 : 0 },
      uFlowSpeed: { value: dashed ? 1.85 : 2.35 },
    },
    vertexShader: ORDER_PATH_VERTEX,
    fragmentShader: ORDER_PATH_FRAGMENT,
  });
}

interface TransientTether {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  ring: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  elapsedMs: number;
  durationMs: number;
}

/**
 * 3D 测地线 RTS 命令路径与悬停虚线预览叠加层：
 * - `setOrderPaths`：已选单位 → 当前目标格的动态测地线流动路径；
 * - `setPreviewPath`：处于 move/attack/attack_move/patrol 模式时的实时虚线预览路径；
 * - `spawnTransientTethers`：右键下令瞬间（t=0ms）的衰减光束反馈，消除服务端 1s 启动延迟的空窗感；
 * - 完整 `?freeze=1` 确定性（冻结时锁定 uTime=0 且跳过瞬态衰减）。
 */
export class OrderPathOverlay {
  readonly group = new THREE.Group();
  private readonly orderGroup = new THREE.Group();
  private readonly previewGroup = new THREE.Group();
  private readonly transientGroup = new THREE.Group();
  private readonly waypointGeom = new THREE.RingGeometry(0.24, 0.38, 32);
  private readonly orderMeshes: { mesh: THREE.Mesh; ownMaterial: boolean }[] = [];
  private readonly previewMeshes: { mesh: THREE.Mesh; ownMaterial: boolean }[] = [];
  private readonly transientTethers: TransientTether[] = [];
  private readonly animatedMaterials = new Set<THREE.ShaderMaterial>();
  private orderSignature = '';
  private previewSignature = '';
  private orderCount = 0;
  private previewCount = 0;
  private cameraAltitude = 0;
  private timeSeconds = 0;

  constructor(
    private readonly parent: THREE.Object3D,
    private readonly normalOf: (tile: { x: number; y: number }) => THREE.Vector3 | null,
    private readonly radius: number,
    private readonly scaleHint: () => number,
    attachImmediately = true,
  ) {
    this.group.name = 'rts-order-paths';
    this.orderGroup.name = 'rts-order-paths-active';
    this.previewGroup.name = 'rts-order-paths-preview';
    this.transientGroup.name = 'rts-order-paths-transient';
    this.group.add(this.orderGroup, this.previewGroup, this.transientGroup);
    if (attachImmediately) this.parent.add(this.group);
  }

  /** 更新相机高度（高空时略加宽测地线以保持清晰可读）。 */
  setCameraAltitude(altitude: number): void {
    this.cameraAltitude = altitude;
  }

  private ribbonHalfWidth(dashed: boolean): number {
    const ts = Math.max(this.scaleHint(), 1e-4);
    const altScale = this.cameraAltitude > 0 ? commandMarkerScaleFactor(this.cameraAltitude, ts) : 1;
    const base = dashed ? 0.085 : 0.105;
    return Math.max(ts * base * Math.min(altScale, 2.4), 0.012);
  }

  private syncAttachment(lazyAttach: boolean): void {
    if (!lazyAttach) return;
    const hasContent = this.orderCount > 0 || this.previewCount > 0 || this.transientTethers.length > 0;
    if (hasContent && this.group.parent !== this.parent) {
      this.parent.add(this.group);
    } else if (!hasContent && this.group.parent === this.parent) {
      this.group.removeFromParent();
    }
  }

  /** 设置当前生效的单位命令路径（签名未变不重建几何）。 */
  setOrderPaths(paths: readonly OrderPathItem[], lazyAttach = false): void {
    const sig = paths.length === 0
      ? ''
      : paths.map((p) => `${p.id}:${p.kind}:${Math.round(p.from.x)},${Math.round(p.from.y)}>${Math.round(p.to.x)},${Math.round(p.to.y)}`).join(';');
    if (sig === this.orderSignature) return;
    this.orderSignature = sig;
    this.clearBucket(this.orderMeshes);
    this.orderCount = 0;

    const ts = Math.max(this.scaleHint(), 1e-4);
    const halfWidth = this.ribbonHalfWidth(false);
    const drawnTargets = new Set<string>();

    for (const item of paths) {
      const nFrom = this.normalOf(item.from);
      const nTo = this.normalOf(item.to);
      if (!nFrom || !nTo) continue;
      const { points, distances, spanTiles } = geodesicArcPoints(nFrom, nTo, this.radius, ts, 0.14);
      if (spanTiles < 0.08) continue;

      const mat = createOrderPathMaterial(item.kind, false, 0.88);
      mat.uniforms.uTime.value = this.timeSeconds;
      const mesh = new THREE.Mesh(buildGeodesicRibbonGeometry(points, distances, halfWidth), mat);
      mesh.renderOrder = 26;
      mesh.raycast = () => {};
      this.orderGroup.add(mesh);
      this.orderMeshes.push({ mesh, ownMaterial: true });
      this.animatedMaterials.add(mat);
      this.orderCount += 1;

      const tKey = `${item.kind}:${Math.round(item.to.x)},${Math.round(item.to.y)}`;
      if (!drawnTargets.has(tKey)) {
        drawnTargets.add(tKey);
        const ringMat = new THREE.MeshBasicMaterial({
          color: new THREE.Color(ORDER_MARKER_COLORS[item.kind]).multiplyScalar(1.65),
          transparent: true,
          opacity: 0.85,
          depthWrite: false,
          blending: THREE.AdditiveBlending,
          side: THREE.DoubleSide,
          toneMapped: false,
        });
        const ring = new THREE.Mesh(this.waypointGeom, ringMat);
        const targetNorm = nTo.clone().normalize();
        ring.position.copy(targetNorm).multiplyScalar(this.radius + ts * 0.085);
        ring.quaternion.setFromUnitVectors(Z, targetNorm);
        ring.scale.setScalar(ts * 1.1);
        ring.renderOrder = 27;
        ring.raycast = () => {};
        this.orderGroup.add(ring);
        this.orderMeshes.push({ mesh: ring, ownMaterial: true });
      }
    }
    this.syncAttachment(lazyAttach);
  }

  /** 设置命令模式下的实时悬停虚线预览路径（传入 `null` 清除）。 */
  setPreviewPath(preview: OrderPathPreview | null, lazyAttach = false): void {
    const sig = !preview || preview.origins.length === 0
      ? ''
      : `${preview.kind}:${Math.round(preview.target.x)},${Math.round(preview.target.y)}|`
        + preview.origins.map((o) => `${Math.round(o.x)},${Math.round(o.y)}`).join(';');
    if (sig === this.previewSignature) return;
    this.previewSignature = sig;
    this.clearBucket(this.previewMeshes);
    this.previewCount = 0;

    if (!preview || preview.origins.length === 0) {
      this.syncAttachment(lazyAttach);
      return;
    }

    const nTo = this.normalOf(preview.target);
    if (!nTo) {
      this.syncAttachment(lazyAttach);
      return;
    }
    const ts = Math.max(this.scaleHint(), 1e-4);
    const halfWidth = this.ribbonHalfWidth(true);

    // 上限 16 条预览弧，避免选中整支大军团时过度堆叠。
    const limit = Math.min(preview.origins.length, 16);
    for (let i = 0; i < limit; i++) {
      const origin = preview.origins[i];
      const nFrom = this.normalOf(origin);
      if (!nFrom) continue;
      const { points, distances, spanTiles } = geodesicArcPoints(nFrom, nTo, this.radius, ts, 0.16);
      if (spanTiles < 0.08) continue;

      const mat = createOrderPathMaterial(preview.kind, true, 0.74);
      mat.uniforms.uTime.value = this.timeSeconds;
      const mesh = new THREE.Mesh(buildGeodesicRibbonGeometry(points, distances, halfWidth), mat);
      mesh.renderOrder = 25;
      mesh.raycast = () => {};
      this.previewGroup.add(mesh);
      this.previewMeshes.push({ mesh, ownMaterial: true });
      this.animatedMaterials.add(mat);
      this.previewCount += 1;
    }

    if (this.previewCount > 0) {
      const ringMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(ORDER_MARKER_COLORS[preview.kind]).multiplyScalar(1.55),
        transparent: true,
        opacity: 0.78,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const ring = new THREE.Mesh(this.waypointGeom, ringMat);
      const targetNorm = nTo.clone().normalize();
      ring.position.copy(targetNorm).multiplyScalar(this.radius + ts * 0.09);
      ring.quaternion.setFromUnitVectors(Z, targetNorm);
      ring.scale.setScalar(ts * 1.35);
      ring.renderOrder = 26;
      ring.raycast = () => {};
      this.previewGroup.add(ring);
      this.previewMeshes.push({ mesh: ring, ownMaterial: true });
    }
    this.syncAttachment(lazyAttach);
  }

  /**
   * 发射毫秒 0 的命令确认瞬态测地线光束（弥补服务端响应延迟，自动平滑淡出；freeze 下静默跳过）。
   */
  spawnTransientTethers(
    origins: readonly { x: number; y: number }[],
    target: { x: number; y: number },
    kind: OrderPathKind,
    options: { durationMs?: number; frozen?: boolean; lazyAttach?: boolean } = {},
  ): void {
    if (options.frozen || origins.length === 0) return;
    const nTo = this.normalOf(target);
    if (!nTo) return;

    const ts = Math.max(this.scaleHint(), 1e-4);
    const halfWidth = this.ribbonHalfWidth(false) * 1.15;
    const durationMs = options.durationMs ?? 1350;
    const limit = Math.min(origins.length, 12);

    // 限制同时在场瞬态连线总数（上限 24），超出时回收最旧条目。
    while (this.transientTethers.length + limit > 24 && this.transientTethers.length > 0) {
      this.disposeTransient(this.transientTethers.shift()!);
    }

    const targetNorm = nTo.clone().normalize();
    for (let i = 0; i < limit; i++) {
      const nFrom = this.normalOf(origins[i]);
      if (!nFrom) continue;
      const { points, distances, spanTiles } = geodesicArcPoints(nFrom, nTo, this.radius, ts, 0.16);
      if (spanTiles < 0.08) continue;

      const mat = createOrderPathMaterial(kind, false, 0.94);
      mat.uniforms.uTime.value = this.timeSeconds;
      const mesh = new THREE.Mesh(buildGeodesicRibbonGeometry(points, distances, halfWidth), mat);
      mesh.renderOrder = 28;
      mesh.raycast = () => {};

      const ringMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(ORDER_MARKER_COLORS[kind]).multiplyScalar(1.85),
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const ring = new THREE.Mesh(this.waypointGeom, ringMat);
      ring.position.copy(targetNorm).multiplyScalar(this.radius + ts * 0.095);
      ring.quaternion.setFromUnitVectors(Z, targetNorm);
      ring.scale.setScalar(ts * 1.25);
      ring.renderOrder = 28;
      ring.raycast = () => {};

      this.transientGroup.add(mesh, ring);
      this.animatedMaterials.add(mat);
      this.transientTethers.push({ mesh, ring, elapsedMs: 0, durationMs });
    }
    this.syncAttachment(Boolean(options.lazyAttach));
  }

  /** 推进流动相位与瞬态光束衰减（freeze 下固定 uTime=0）。 */
  update(dtMs: number, frozen = false, lazyAttach = false): void {
    const dtSec = frozen ? 0 : Math.max(0, dtMs) * 0.001;
    this.timeSeconds = frozen ? 0 : this.timeSeconds + dtSec;
    for (const mat of this.animatedMaterials) {
      mat.uniforms.uTime.value = this.timeSeconds;
    }

    if (this.transientTethers.length > 0) {
      for (let i = this.transientTethers.length - 1; i >= 0; i--) {
        const entry = this.transientTethers[i];
        entry.elapsedMs += frozen ? 0 : Math.max(0, dtMs);
        const t = Math.min(1, entry.elapsedMs / Math.max(1, entry.durationMs));
        if (t >= 1) {
          this.disposeTransient(entry);
          this.transientTethers.splice(i, 1);
        } else {
          const fade = (1 - t) * (1 - t);
          entry.mesh.material.uniforms.uOpacity.value = 0.94 * fade;
          entry.ring.material.opacity = 0.9 * fade;
        }
      }
      this.syncAttachment(lazyAttach);
    }
  }

  stats(): { orderPaths: number; previewPaths: number; transientPaths: number } {
    return {
      orderPaths: this.orderCount,
      previewPaths: this.previewCount,
      transientPaths: this.transientTethers.length,
    };
  }

  private disposeTransient(entry: TransientTether): void {
    this.animatedMaterials.delete(entry.mesh.material);
    entry.mesh.removeFromParent();
    entry.mesh.geometry.dispose();
    entry.mesh.material.dispose();
    entry.ring.removeFromParent();
    entry.ring.material.dispose();
  }

  private clearBucket(bucket: { mesh: THREE.Mesh; ownMaterial: boolean }[]): void {
    for (const item of bucket) {
      item.mesh.removeFromParent();
      if (item.mesh.geometry !== this.waypointGeom) item.mesh.geometry.dispose();
      if (item.ownMaterial) {
        if (item.mesh.material instanceof THREE.ShaderMaterial) {
          this.animatedMaterials.delete(item.mesh.material);
        }
        (item.mesh.material as THREE.Material).dispose();
      }
    }
    bucket.length = 0;
  }

  dispose(): void {
    this.clearBucket(this.orderMeshes);
    this.clearBucket(this.previewMeshes);
    while (this.transientTethers.length > 0) {
      this.disposeTransient(this.transientTethers.pop()!);
    }
    this.orderSignature = '';
    this.previewSignature = '';
    this.orderCount = 0;
    this.previewCount = 0;
    this.waypointGeom.dispose();
    this.group.removeFromParent();
  }
}

interface MarkerView {
  kind: ExtendedCommandMarkerKind;
  /** 外层：贴地朝向与 tile 尺寸；inner：准星收拢/旋转。 */
  group: THREE.Group;
  inner: THREE.Group;
  parts: THREE.Mesh[];
  anchor?: THREE.Mesh;
  anchorMaterial?: THREE.MeshBasicMaterial;
  chevrons?: THREE.Mesh[];
  chevronMaterials?: THREE.MeshBasicMaterial[];
  beacon?: THREE.Mesh;
  beaconMaterial?: THREE.MeshBasicMaterial;
  material: THREE.MeshBasicMaterial;
  echo?: THREE.MeshBasicMaterial;
}

/** 构造 3D 下指箭头（V 形双翼 chevron，局部 XY 平面、尖端朝 -Y，绕 X 90° 竖立于表面法线 +Z）。 */
function makeChevronGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  const w = 0.32, h = 0.21, thick = 0.075;
  const positions = [
    0, 0, 0,
    -w, h, 0,
    -w, h + thick, 0,
    0, thick * 1.4, 0,
    w, h + thick, 0,
    w, h, 0,
  ];
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setIndex([0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5]);
  geom.computeVertexNormals();
  return geom;
}

/** 构造 4 角收拢式攻击瞄准 L 括号几何（局部 XY 平面）。 */
function makeCornerBracketGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  const arm = 0.38, thick = 0.092;
  const positions = [
    0, 0, 0,
    -arm, 0, 0,
    -arm, -thick, 0,
    -thick, -thick, 0,
    -thick, -arm, 0,
    0, -arm, 0,
  ];
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setIndex([0, 1, 2, 0, 2, 3, 0, 3, 4, 0, 4, 5]);
  geom.computeVertexNormals();
  return geom;
}

/**
 * 3D 命令落点（AAA 战术全息版 + 高度自适应 + 测地线路径联动）：
 * - `move` = 地面战术锚点菱形 + 双圈高可读全息扩散涟漪 + 3 枚立体十字下坠发光 V 形箭头；
 * - `patrol` = 琥珀金双圈脉冲环 + 地面战术锚点 + 3 枚下坠巡逻箭头；
 * - `attack` / `attack_move` = 旋转瞄准内环 + 4 角向心锁定括号 + 地面锚点 + 垂直炽红锁定菱形信标；
 * - 视图按种类进池复用，几何全局共享；路径叠加层按需挂载，空载时不污染父组子节点数。
 */
export class CommandMarkerMeshes {
  private readonly track = new CommandMarkerTrack();
  private readonly views = new Map<number, MarkerView>();
  private readonly markerKinds = new Map<number, ExtendedCommandMarkerKind>();
  private readonly free: Record<ExtendedCommandMarkerKind, MarkerView[]> = {
    move: [],
    attack: [],
    attack_move: [],
    patrol: [],
  };
  private readonly ring = new THREE.RingGeometry(0.76, 1, 48);
  private readonly reticle = new THREE.RingGeometry(0.54, 0.70, 44);
  private readonly anchorDiamond = new THREE.CircleGeometry(0.19, 4);
  private readonly cornerBracket = makeCornerBracketGeometry();
  private readonly chevron = makeChevronGeometry();
  private readonly diamondBeacon = new THREE.OctahedronGeometry(0.15, 0);
  private cameraAltitude = 0;
  private pathOverlay: OrderPathOverlay | null = null;

  constructor(
    private readonly parent: THREE.Group,
    /** tile → 世界组局部单位法线；无数据时返回 null。 */
    private readonly normalOf: (tile: { x: number; y: number }) => THREE.Vector3 | null,
    private readonly radius: number,
    private readonly scaleHint: () => number,
  ) {}

  /** 更新相机高度：地面与高空轨道都能看清命令落点与路径。 */
  setCameraAltitude(altitude: number): void {
    this.cameraAltitude = altitude;
    this.pathOverlay?.setCameraAltitude(altitude);
    const scale = this.markerScale();
    for (const view of this.views.values()) {
      view.group.scale.setScalar(scale);
    }
  }

  private markerScale(): number {
    const ts = this.scaleHint();
    return this.cameraAltitude > 0 ? ts * commandMarkerScaleFactor(this.cameraAltitude, ts) : ts;
  }

  private ensurePathOverlay(): OrderPathOverlay {
    if (!this.pathOverlay) {
      this.pathOverlay = new OrderPathOverlay(this.parent, this.normalOf, this.radius, this.scaleHint, false);
      this.pathOverlay.setCameraAltitude(this.cameraAltitude);
    }
    return this.pathOverlay;
  }

  /** 设置已选单位的持续测地线命令路径。 */
  setOrderPaths(paths: readonly OrderPathItem[]): void {
    if (paths.length === 0 && !this.pathOverlay) return;
    this.ensurePathOverlay().setOrderPaths(paths, true);
  }

  /** 设置命令模式下的实时悬停虚线预览路径。 */
  setPreviewPath(preview: OrderPathPreview | null): void {
    if (!preview && !this.pathOverlay) return;
    this.ensurePathOverlay().setPreviewPath(preview, true);
  }

  /** 一站式下令视觉反馈：立即生成地面落点标记 + 单位到目标的瞬态测地线脉冲光束。 */
  spawnOrderFeedback(spec: {
    kind: OrderPathKind;
    target: { x: number; y: number };
    origins?: readonly { x: number; y: number }[];
    frozen?: boolean;
  }): void {
    this.spawn({ kind: spec.kind, position: spec.target });
    if (spec.origins && spec.origins.length > 0 && !spec.frozen) {
      this.ensurePathOverlay().spawnTransientTethers(spec.origins, spec.target, spec.kind, {
        frozen: spec.frozen,
        lazyAttach: true,
      });
    }
  }

  spawn(spec: CommandMarkerSpec | ExtendedCommandMarkerSpec): void {
    const normal = this.normalOf(spec.position);
    if (!normal) return;
    const before = new Set(this.track.active().map((marker) => marker.id));
    const trackKind: CommandMarkerKind = spec.kind === 'attack' || spec.kind === 'attack_move' ? 'attack' : 'move';
    const marker = this.track.spawn({ kind: trackKind, position: spec.position });
    const alive = new Set(this.track.active().map((item) => item.id));
    for (const id of before) if (!alive.has(id)) this.release(id);

    const extKind: ExtendedCommandMarkerKind = spec.kind;
    this.markerKinds.set(marker.id, extKind);
    const view = this.free[extKind].pop() ?? this.create(extKind);
    view.group.position.copy(normal).multiplyScalar(this.radius + this.scaleHint() * 0.08);
    view.group.quaternion.setFromUnitVectors(Z, normal);
    view.group.scale.setScalar(this.markerScale());
    this.parent.add(view.group);
    this.views.set(marker.id, view);
    this.pose(marker, view);
  }

  update(dtMs: number, frozen = false): void {
    for (const done of this.track.advance(dtMs)) this.release(done.id);
    for (const marker of this.track.active()) {
      const view = this.views.get(marker.id);
      if (view) this.pose(marker, view);
    }
    this.pathOverlay?.update(dtMs, frozen, true);
  }

  get activeCount(): number {
    return this.views.size;
  }

  pathStats(): { orderPaths: number; previewPaths: number; transientPaths: number } {
    return this.pathOverlay?.stats() ?? { orderPaths: 0, previewPaths: 0, transientPaths: 0 };
  }

  private create(kind: ExtendedCommandMarkerKind): MarkerView {
    const group = new THREE.Group();
    const inner = new THREE.Group();
    group.add(inner);
    // 标定到 ACESFilmic 0.92 + bloom 1.20：清晰发光不糊屏，地面与轨道视角皆锐利。
    const hdrGain = kind === 'attack' ? 1.95 : 1.78;
    const hdrColor = new THREE.Color(ORDER_MARKER_COLORS[kind]).multiplyScalar(hdrGain);
    const material = new THREE.MeshBasicMaterial({
      color: hdrColor, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
    });
    group.renderOrder = 30;

    // 地面中心锚点（锐利亮菱形，精确钉住目标格中心）。
    const anchorMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(ORDER_MARKER_COLORS[kind]).lerp(new THREE.Color(0xffffff), 0.38).multiplyScalar(1.65),
      transparent: true,
      opacity: 0.95,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const anchor = new THREE.Mesh(this.anchorDiamond, anchorMaterial);
    anchor.position.z = 0.015;
    group.add(anchor);

    if (kind === 'move' || kind === 'patrol') {
      const echo = material.clone();
      const parts = [new THREE.Mesh(this.ring, material), new THREE.Mesh(this.ring, echo)];
      inner.add(...parts);
      // 3 枚十字交叉下坠全息 V 形箭头，从任意斜视角及高空都立体清晰。
      const chevrons: THREE.Mesh[] = [];
      const chevronMaterials: THREE.MeshBasicMaterial[] = [];
      for (let i = 0; i < 3; i++) {
        const cm = material.clone();
        chevronMaterials.push(cm);
        const cross = new THREE.Group();
        const a = new THREE.Mesh(this.chevron, cm);
        const b = new THREE.Mesh(this.chevron, cm);
        a.rotation.x = Math.PI / 2;
        b.rotation.x = Math.PI / 2;
        b.rotation.y = Math.PI / 2;
        cross.add(a, b);
        group.add(cross);
        chevrons.push(a);
        a.userData.holder = cross;
      }
      return { kind, group, inner, parts, anchor, anchorMaterial, chevrons, chevronMaterials, material, echo };
    }

    // attack / attack_move：旋转瞄准环 + 4 角向心锁定 L 括号 + 垂直炽红锁定菱形信标。
    const parts: THREE.Mesh[] = [new THREE.Mesh(this.reticle, material)];
    for (let i = 0; i < 4; i++) {
      const bracket = new THREE.Mesh(this.cornerBracket, material);
      const angle = i * Math.PI / 2 + Math.PI / 4;
      bracket.position.set(Math.cos(angle) * 0.96, Math.sin(angle) * 0.96, 0);
      bracket.rotation.z = angle - Math.PI / 4;
      parts.push(bracket);
    }
    const dot = new THREE.Mesh(this.reticle, material);
    dot.scale.setScalar(0.2);
    parts.push(dot);
    inner.add(...parts);

    const beaconMaterial = material.clone();
    const beacon = new THREE.Mesh(this.diamondBeacon, beaconMaterial);
    beacon.scale.set(0.82, 0.82, 2.0);
    beacon.position.set(0, 0, 0.68);
    group.add(beacon);
    return { kind, group, inner, parts, anchor, anchorMaterial, beacon, beaconMaterial, material };
  }

  private pose(marker: CommandMarker, view: MarkerView): void {
    const progress = marker.durationMs > 0 ? Math.min(1, Math.max(0, marker.elapsedMs / marker.durationMs)) : 1;
    if (view.anchor && view.anchorMaterial) {
      const anchorFade = progress < 0.55 ? 1 : 1 - (progress - 0.55) / 0.45;
      const anchorPulse = 0.82 + 0.28 * Math.sin(progress * Math.PI * 3);
      view.anchor.scale.setScalar(anchorPulse);
      view.anchorMaterial.opacity = Math.max(0, anchorFade * 0.96);
    }
    if (view.kind === 'move' || view.kind === 'patrol') {
      const rings = rippleRings(progress);
      view.parts.forEach((mesh, index) => {
        const ring = rings[index];
        mesh.visible = Boolean(ring);
        if (!ring) return;
        mesh.scale.setScalar(ring.scale * 1.15);
        const mat = index === 0 ? view.material : view.echo!;
        mat.opacity = ring.alpha;
      });
      // 3 枚下坠 V 形箭头：阶梯相位沿局部 +Z（地表法线）自上而下脉冲收敛到地面锚点。
      view.chevrons?.forEach((chevron, index) => {
        const holder = chevron.userData.holder as THREE.Group;
        const p = Math.min(1, Math.max(0, progress * 1.45 - index * 0.16));
        const ease = 1 - (1 - p) * (1 - p);
        holder.position.z = 1.05 * (1 - ease) + 0.06;
        const s = 0.78 + (1 - p) * 0.38;
        holder.scale.setScalar(s);
        const alpha = Math.sin(Math.min(1, p) * Math.PI) * (1 - progress * 0.5);
        holder.visible = alpha > 0.01;
        view.chevronMaterials![index].opacity = alpha;
      });
      return;
    }
    const pose = crosshairPose(progress);
    view.inner.scale.setScalar(pose.scale * 1.08);
    const lockSpin = 1 - Math.min(progress / 0.35, 1);
    view.inner.rotation.z = lockSpin * lockSpin * 0.45;
    view.material.opacity = pose.alpha;
    if (view.beacon && view.beaconMaterial) {
      const drop = 1 - (1 - progress) ** 3;
      view.beacon.position.z = 0.92 - drop * 0.45;
      view.beacon.rotation.z = progress * Math.PI * 2.5;
      view.beaconMaterial.opacity = pose.alpha * 0.95;
    }
  }

  private release(id: number): void {
    const view = this.views.get(id);
    if (!view) return;
    this.views.delete(id);
    this.markerKinds.delete(id);
    view.group.removeFromParent();
    this.free[view.kind].push(view);
  }

  dispose(): void {
    const all = [
      ...this.views.values(),
      ...this.free.move,
      ...this.free.attack,
      ...this.free.attack_move,
      ...this.free.patrol,
    ];
    for (const view of all) {
      view.group.removeFromParent();
      view.material.dispose();
      view.echo?.dispose();
      view.anchorMaterial?.dispose();
      view.beaconMaterial?.dispose();
      view.chevronMaterials?.forEach((mat) => mat.dispose());
    }
    this.views.clear();
    this.markerKinds.clear();
    this.free.move.length = 0;
    this.free.attack.length = 0;
    this.free.attack_move.length = 0;
    this.free.patrol.length = 0;
    this.track.clear();
    this.pathOverlay?.dispose();
    this.pathOverlay = null;
    this.ring.dispose();
    this.reticle.dispose();
    this.anchorDiamond.dispose();
    this.cornerBracket.dispose();
    this.chevron.dispose();
    this.diamondBeacon.dispose();
  }
}

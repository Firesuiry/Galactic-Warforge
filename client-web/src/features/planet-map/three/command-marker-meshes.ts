import * as THREE from 'three';

import {
  CommandMarkerTrack,
  crosshairPose,
  rippleRings,
  type CommandMarker,
  type CommandMarkerKind,
  type CommandMarkerSpec,
} from '../command-markers';

/** HDR 增益配色：青绿移动指令 + 炽红攻击锁定指令，越过 bloom 阈值清晰醒目。 */
const COLORS: Record<CommandMarkerKind, number> = { move: 0x5ef7dc, attack: 0xff3b52 };
const Z = new THREE.Vector3(0, 0, 1);

interface MarkerView {
  kind: CommandMarkerKind;
  /** 外层：贴地朝向与 tile 尺寸；inner：准星收拢/旋转。 */
  group: THREE.Group;
  inner: THREE.Group;
  parts: THREE.Mesh[];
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
  const w = 0.28, h = 0.18, thick = 0.065;
  // 左翼 + 右翼两个四边形（4 个三角形），尖端在 (0, 0, 0)，双翼向上张开到 (±w, h, 0)。
  const positions = [
    0, 0, 0,
    -w, h, 0,
    -w, h + thick, 0,
    0, thick * 1.35, 0,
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
  const arm = 0.34, thick = 0.08;
  // 单个 L 括号：顶点在 (0, 0)，向 -X 与 -Y 延伸。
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
 * 3D 命令落点（AAA 战术全息版）：
 * - move = 双圈全息扩散涟漪 + 3 枚下坠式 3D 发光箭头脉冲（SC2/Homeworld 经典移动落点）；
 * - attack = 旋转瞄准内环 + 4 角向心收拢锁定括号 + 垂直炽红锁定菱形信标。
 * 视图按种类进池复用，几何全局共享。
 */
export class CommandMarkerMeshes {
  private readonly track = new CommandMarkerTrack();
  private readonly views = new Map<number, MarkerView>();
  private readonly free: Record<CommandMarkerKind, MarkerView[]> = { move: [], attack: [] };
  private readonly ring = new THREE.RingGeometry(0.84, 1, 48);
  private readonly reticle = new THREE.RingGeometry(0.56, 0.68, 44);
  private readonly cornerBracket = makeCornerBracketGeometry();
  private readonly chevron = makeChevronGeometry();
  private readonly diamondBeacon = new THREE.OctahedronGeometry(0.14, 0);

  constructor(
    private readonly parent: THREE.Group,
    /** tile → 世界组局部单位法线；无数据时返回 null。 */
    private readonly normalOf: (tile: { x: number; y: number }) => THREE.Vector3 | null,
    private readonly radius: number,
    private readonly scaleHint: () => number,
  ) {}

  spawn(spec: CommandMarkerSpec): void {
    const normal = this.normalOf(spec.position);
    if (!normal) return;
    const before = new Set(this.track.active().map((marker) => marker.id));
    const marker = this.track.spawn(spec);
    const alive = new Set(this.track.active().map((item) => item.id));
    for (const id of before) if (!alive.has(id)) this.release(id);
    const view = this.free[spec.kind].pop() ?? this.create(spec.kind);
    view.group.position.copy(normal).multiplyScalar(this.radius + this.scaleHint() * 0.08);
    view.group.quaternion.setFromUnitVectors(Z, normal);
    view.group.scale.setScalar(this.scaleHint());
    this.parent.add(view.group);
    this.views.set(marker.id, view);
    this.pose(marker, view);
  }

  update(dtMs: number): void {
    for (const done of this.track.advance(dtMs)) this.release(done.id);
    for (const marker of this.track.active()) {
      const view = this.views.get(marker.id);
      if (view) this.pose(marker, view);
    }
  }

  get activeCount(): number {
    return this.views.size;
  }

  private create(kind: CommandMarkerKind): MarkerView {
    const group = new THREE.Group();
    const inner = new THREE.Group();
    group.add(inner);
    const hdrColor = new THREE.Color(COLORS[kind]).multiplyScalar(2.1);
    const material = new THREE.MeshBasicMaterial({
      color: hdrColor, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
    });
    group.renderOrder = 30;
    if (kind === 'move') {
      const echo = material.clone();
      const parts = [new THREE.Mesh(this.ring, material), new THREE.Mesh(this.ring, echo)];
      inner.add(...parts);
      // 3 枚十字交叉下坠全息 V 形箭头，从任意斜视角都立体清晰。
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
        // 把容器挂到 a.userData.holder，方便 pose 更新 Z 高度。
        a.userData.holder = cross;
      }
      return { kind, group, inner, parts, chevrons, chevronMaterials, material, echo };
    }

    // attack：旋转瞄准环 + 4 角向心锁定 L 括号 + 垂直炽红锁定菱形信标。
    const parts: THREE.Mesh[] = [new THREE.Mesh(this.reticle, material)];
    for (let i = 0; i < 4; i++) {
      const bracket = new THREE.Mesh(this.cornerBracket, material);
      const angle = i * Math.PI / 2 + Math.PI / 4;
      bracket.position.set(Math.cos(angle) * 0.96, Math.sin(angle) * 0.96, 0);
      bracket.rotation.z = angle - Math.PI / 4;
      parts.push(bracket);
    }
    const dot = new THREE.Mesh(this.reticle, material);
    dot.scale.setScalar(0.18);
    parts.push(dot);
    inner.add(...parts);

    const beaconMaterial = material.clone();
    const beacon = new THREE.Mesh(this.diamondBeacon, beaconMaterial);
    beacon.scale.set(0.75, 0.75, 1.85);
    beacon.position.set(0, 0, 0.65);
    group.add(beacon);
    return { kind, group, inner, parts, beacon, beaconMaterial, material };
  }

  private pose(marker: CommandMarker, view: MarkerView): void {
    const progress = marker.durationMs > 0 ? Math.min(1, Math.max(0, marker.elapsedMs / marker.durationMs)) : 1;
    if (view.kind === 'move') {
      const rings = rippleRings(progress);
      view.parts.forEach((mesh, index) => {
        const ring = rings[index];
        mesh.visible = Boolean(ring);
        if (!ring) return;
        mesh.scale.setScalar(ring.scale);
        const mat = index === 0 ? view.material : view.echo!;
        mat.opacity = ring.alpha;
      });
      // 3 枚下坠 V 形箭头：阶梯相位沿局部 +Z（地表法线）自上而下脉冲收敛到落点。
      view.chevrons?.forEach((chevron, index) => {
        const holder = chevron.userData.holder as THREE.Group;
        const p = Math.min(1, Math.max(0, progress * 1.45 - index * 0.16));
        const ease = 1 - (1 - p) * (1 - p);
        holder.position.z = 0.92 * (1 - ease) + 0.06;
        const s = 0.72 + (1 - p) * 0.35;
        holder.scale.setScalar(s);
        const alpha = Math.sin(Math.min(1, p) * Math.PI) * (1 - progress * 0.55);
        holder.visible = alpha > 0.01;
        view.chevronMaterials![index].opacity = alpha;
      });
      return;
    }
    const pose = crosshairPose(progress);
    view.inner.scale.setScalar(pose.scale);
    const lockSpin = 1 - Math.min(progress / 0.35, 1);
    view.inner.rotation.z = lockSpin * lockSpin * 0.45;
    view.material.opacity = pose.alpha;
    if (view.beacon && view.beaconMaterial) {
      const drop = 1 - (1 - progress) ** 3;
      view.beacon.position.z = 0.85 - drop * 0.42;
      view.beacon.rotation.z = progress * Math.PI * 2.5;
      view.beaconMaterial.opacity = pose.alpha * 0.95;
    }
  }

  private release(id: number): void {
    const view = this.views.get(id);
    if (!view) return;
    this.views.delete(id);
    view.group.removeFromParent();
    this.free[view.kind].push(view);
  }

  dispose(): void {
    const all = [...this.views.values(), ...this.free.move, ...this.free.attack];
    for (const view of all) {
      view.group.removeFromParent();
      view.material.dispose();
      view.echo?.dispose();
      view.beaconMaterial?.dispose();
      view.chevronMaterials?.forEach((mat) => mat.dispose());
    }
    this.views.clear();
    this.free.move.length = 0;
    this.free.attack.length = 0;
    this.track.clear();
    this.ring.dispose();
    this.reticle.dispose();
    this.cornerBracket.dispose();
    this.chevron.dispose();
    this.diamondBeacon.dispose();
  }
}

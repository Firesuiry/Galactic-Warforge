/**
 * 巨型工厂专属批量特效层（Round 2）：
 * 1. `PowerGridCatenary`：将数百条 1px 穿模 `THREE.Line` 合并为 1 个垂链管线网格 + 1 个塔冠绝缘子
 *    `InstancedMesh`（仅 2 次绘制调用），锚定在真实电塔/建筑冠顶高度，深枪钢/暖铜外鞘配克制电流脉冲；
 * 2. `LogisticsDroneSwarm`：当场景存在 ≥2 座活跃物流枢纽（PLS / ILS / 补给站 / 仓储 Mk.II）时，
 *    用 2 个 `InstancedMesh`（机身 + 尾焰/航灯，仅 2 次绘制调用）绘制沿高抛物线/贝塞尔航廊巡航的
 *    工业物流无人机群，速度切向精准定姿；
 * 3. `InstancedLogisticsUnits`：将全部权威运行态 `logistics_drones`、`logistics_ships` 与
 *    `logistics_bots`（含物品配色货箱）合并为至多 5 个 `InstancedMesh`（替代原先每架克隆独立
 *    `THREE.Group` 造成的 ~600 次绘制调用），精准保留权威坐标、航向与货运色，冻结完全确定。
 *
 * 所有管线均严格遵守 `?freeze=1` 确定性（画面是 `time` 的纯函数，零 `Math.random()`）与
 * `?live=1` 丝滑连续动效，并支持一键 `dispose()` 与完整 `stats()` 遥测。
 */

import * as THREE from 'three';

import { tileNormal } from '../projection';
import { footprintCenterTile } from '../tactical-overlays';
import { buildingVerticalScale, getBuildingAnchors } from '../industrial-models';
import { hash01, rand, smoothstep, VFX_HDR } from './common';

/** 一条权威高压电网连线的输入（由 `scene-bridge.ts` 从 `networks.power_links` 构造）。 */
export interface PowerGridLinkInput {
  from: { x: number; y: number };
  to: { x: number; y: number };
  fromType?: string;
  toType?: string;
  fromFootprint?: { width: number; height: number };
  toFootprint?: { width: number; height: number };
  /** 是否通电（缺电节点绘制为暗钢离线缆线、无能量脉冲）。 */
  powered?: boolean;
}

/** 一座活跃物流枢纽节点（用于推导高空物流无人机巡航航廊）。 */
export interface LogisticsHubNode {
  id: string;
  type: string;
  position: { x: number; y: number };
  footprint?: { width: number; height: number };
  active: boolean;
}

/** 缺省建筑占地（调用方未传 footprint 时用于按真实模型高度换算锚点）。 */
const DEFAULT_ANCHOR_FOOTPRINTS: Record<string, { width: number; height: number }> = {
  interstellar_logistics_station: { width: 5, height: 5 },
  planetary_logistics_station: { width: 5, height: 5 },
  logistics_station: { width: 5, height: 5 },
  artificial_star: { width: 5, height: 5 },
  battlefield_analysis_base: { width: 5, height: 5 },
  satellite_substation: { width: 3, height: 3 },
  thermal_power_plant: { width: 3, height: 3 },
  mini_fusion_power_plant: { width: 3, height: 3 },
  geothermal_power_station: { width: 3, height: 3 },
  oil_refinery: { width: 3, height: 3 },
  matrix_lab: { width: 3, height: 3 },
  self_evolution_lab: { width: 3, height: 3 },
  supply_station: { width: 3, height: 3 },
  energy_exchanger: { width: 3, height: 3 },
  solar_panel: { width: 2, height: 2 },
  depot_mk2: { width: 2, height: 2 },
  storage_mk2: { width: 2, height: 2 },
  accumulator: { width: 1, height: 1 },
  accumulator_full: { width: 1, height: 1 },
  tesla_tower: { width: 1, height: 1 },
  wireless_power_tower: { width: 1, height: 1 },
};

/** 属于高干线级塔架的建筑类型（连线半径更粗、脉冲略亮）。 */
const TRUNK_PYLON_TYPES = new Set([
  'tesla_tower',
  'wireless_power_tower',
  'satellite_substation',
  'interstellar_logistics_station',
  'planetary_logistics_station',
  'artificial_star',
]);

/** 物流无人机巡航枢纽建筑类型集合。 */
export const LOGISTICS_HUB_TYPES = new Set([
  'interstellar_logistics_station',
  'planetary_logistics_station',
  'supply_station',
  'storage_mk2',
  'depot_mk2',
]);

const MAJOR_HUB_TYPES = new Set([
  'interstellar_logistics_station',
  'planetary_logistics_station',
]);

function resolvedFootprint(type?: string, footprint?: { width: number; height: number }): { width: number; height: number } {
  if (footprint) return footprint;
  if (type && Object.prototype.hasOwnProperty.call(DEFAULT_ANCHOR_FOOTPRINTS, type)) {
    return DEFAULT_ANCHOR_FOOTPRINTS[type];
  }
  return { width: 1, height: 1 };
}

/**
 * 建筑类型 + 占地 → 电力挂线冠顶高度（格）：直接对齐 `industrial-models.ts` 的权威
 * `BUILDING_ANCHORS.powerCrown` × `buildingVerticalScale`，让电缆精准落到电塔线圈与建筑冠顶。
 */
export function crownHeightForBuilding(type?: string, footprint?: { width: number; height: number }): number {
  const fp = resolvedFootprint(type, footprint);
  const sy = buildingVerticalScale(fp.width * 0.86, fp.height * 0.86);
  const anchor = type ? getBuildingAnchors(type) : undefined;
  const normY = anchor?.powerCrown?.[1] ?? anchor?.topY ?? 1.05;
  return Math.max(0.45, normY * sy + 0.025);
}

/** 物流枢纽起降停机坪高度（格）：直接对齐 `industrial-models.ts` 的 `landingDeck` 高度。 */
export function hubLandingHeight(type: string, footprint?: { width: number; height: number }): number {
  const fp = resolvedFootprint(type, footprint);
  const sy = buildingVerticalScale(fp.width * 0.86, fp.height * 0.86);
  const anchor = getBuildingAnchors(type);
  const normY = anchor.landingDeck?.[1] ?? anchor.topY;
  return Math.max(0.85, normY * sy + 0.05);
}

/** 判断建筑类型是否可作为物流无人机枢纽。 */
export function isLogisticsHubType(type: string): boolean {
  return LOGISTICS_HUB_TYPES.has(type);
}

/** 垂链分段数（12 段 = 13 环，平滑自然且总顶点数极低）。 */
const CATENARY_SEGMENTS = 12;
/** 3 边形闭口细管（任意俯视/平视/斜视角度皆有稳定体积感，不会侧视消失）。 */
const TUBE_SIDES = 3;
/** 新接通电缆时的青金能量涌流脉冲时长（秒）。 */
export const POWER_SURGE_DURATION = 0.85;

/** 电网无向边规范键（用于识别新接通的电缆以触发能量涌流）。 */
function canonicalPowerEdgeKey(from: { x: number; y: number }, to: { x: number; y: number }): string {
  const ax = Math.round(from.x), ay = Math.round(from.y);
  const bx = Math.round(to.x), by = Math.round(to.y);
  return ax < bx || (ax === bx && ay <= by)
    ? `${ax},${ay}|${bx},${by}`
    : `${bx},${by}|${ax},${ay}`;
}

const CATENARY_VERTEX = /* glsl */ `
  attribute vec3 aRadial;  // 径向单位法线 × 基础半径
  attribute vec4 aMeta;    // x: uAlong (0..1), y: spanTiles, z: phaseSeed (0..1), w: powerLevel (0 offline / 0.68 feeder / 1.0 trunk)
  attribute float aSurgeStart; // 新接通边涌流起始时间（< -50 表示无涌流）

  uniform float uTileSize;

  varying float vAlong;
  varying float vSpan;
  varying float vPhase;
  varying float vPowerLevel;
  varying float vRadialShade;
  varying float vCamFade;
  varying float vSurgeStart;

  void main() {
    // 远景最小屏幕可读厚度自适应：近景保持纤细实体电缆，远景全景避免亚像素断线闪烁与粗面条感。
    vec4 mvCenter = modelViewMatrix * vec4(position, 1.0);
    float camDist = max(-mvCenter.z, 0.01);
    float distBoost = clamp(camDist / max(uTileSize * 28.0, 0.01), 1.0, 2.15);
    vec3 worldPos = position + aRadial * distBoost;

    vec4 mv = modelViewMatrix * vec4(worldPos, 1.0);
    gl_Position = projectionMatrix * mv;

    vAlong = aMeta.x;
    vSpan = aMeta.y;
    vPhase = aMeta.z;
    vPowerLevel = aMeta.w;
    vSurgeStart = aSurgeStart;
    // 远距地平线柔和衰减：保证大远景构图电缆融入空气透视、不刺穿远景薄雾。
    vCamFade = 1.0 - 0.38 * smoothstep(uTileSize * 48.0, uTileSize * 135.0, camDist);
    // 伪圆柱明暗：基于径向偏移与表面高度产生深金属与暖铜高光层次。
    vec3 radialDir = normalize(aRadial + vec3(1e-5));
    vRadialShade = 0.62 + 0.38 * clamp(dot(radialDir, normalize(position)), -1.0, 1.0);
  }
`;

const CATENARY_FRAGMENT = /* glsl */ `
  uniform float uTime;
  uniform float uPulseHdr;
  uniform float uSurgeDuration;
  uniform float uSurgeHdr;
  uniform float uSurgeEnabled;

  varying float vAlong;
  varying float vSpan;
  varying float vPhase;
  varying float vPowerLevel;
  varying float vRadialShade;
  varying float vCamFade;
  varying float vSurgeStart;

  void main() {
    float poweredMask = step(0.1, vPowerLevel);
    // 建筑感深枪钢/暖铜编织高压电缆外鞘：常驻显示下清晰稳重，迎光面带金属暖铜光泽，绝无霓虹蜘蛛网杂乱感。
    vec3 offColor = vec3(0.11, 0.12, 0.14) * vRadialShade;
    vec3 gunmetal = vec3(0.14, 0.16, 0.20) * vRadialShade;
    vec3 copperSheath = vec3(0.34, 0.23, 0.15) * (0.72 + 0.36 * vRadialShade);
    vec3 cableBody = mix(gunmetal, copperSheath, smoothstep(0.58, 0.96, vRadialShade) * 0.68);
    vec3 pulseCyan = vec3(0.32, 0.88, 1.0);
    vec3 pulseAmber = vec3(1.0, 0.72, 0.34);

    // 沿线克制流动的高压能量脉冲包：紧凑利落，冻结时定格在确定性相位。
    float repeats = clamp(vSpan * 0.12, 1.0, 3.0);
    float travel = fract(vAlong * repeats - uTime * 0.42 + vPhase);
    float head = smoothstep(0.84, 0.96, travel) * (1.0 - smoothstep(0.96, 1.0, travel));
    float tail = smoothstep(0.56, 0.94, travel) * 0.14;
    float pulse = (head + tail) * vPowerLevel;

    // 塔冠挂点绝缘子微辉光（电缆两端接口处微亮）。
    float crownGlow = (1.0 - smoothstep(0.0, 0.065, vAlong) * smoothstep(0.0, 0.065, 1.0 - vAlong)) * 0.32 * vPowerLevel;

    // 新接通电缆青金涌流闪脉冲（0 额外 draw call，freeze 下关闭）。
    float surgeAge = uTime - vSurgeStart;
    float surgeActive = uSurgeEnabled * poweredMask * step(0.0, surgeAge) * step(surgeAge, uSurgeDuration) * step(-50.0, vSurgeStart);
    float surgeP = clamp(surgeAge / max(uSurgeDuration, 0.001), 0.0, 1.0);
    float wavePos = 1.0 - pow(1.0 - surgeP, 2.2);
    float surgeDist = abs(vAlong - wavePos);
    float surgeFront = exp(-surgeDist * surgeDist * 85.0);
    float surgeTrail = smoothstep(wavePos - 0.36, wavePos, vAlong) * (1.0 - smoothstep(wavePos, wavePos + 0.04, vAlong)) * 0.44;
    float surgeEnv = sin(surgeP * 3.14159265) * (1.0 - 0.2 * surgeP);
    float surgeIntensity = (surgeFront + surgeTrail) * surgeEnv * surgeActive;
    vec3 surgeCol = mix(vec3(0.32, 0.96, 1.0), vec3(1.0, 0.86, 0.42), clamp(surgeFront * 0.85, 0.0, 1.0));

    // 轻微青/琥珀色相混合：干线脉冲带暖金核心，其余为电光青。
    vec3 pulseTint = mix(pulseCyan, pulseAmber, smoothstep(0.55, 0.96, head) * 0.48);

    vec3 baseCol = mix(offColor, cableBody, poweredMask);
    // 只有紧凑的能量脉冲峰值略微激发 Bloom，整条缆线本体保持深邃锐利的实体感。
    vec3 finalCol = baseCol
      + pulseTint * (pulse * uPulseHdr * vCamFade)
      + pulseCyan * (crownGlow * 0.58 * vCamFade)
      + surgeCol * (surgeIntensity * uSurgeHdr * vCamFade);
    float alpha = mix(0.68, 0.94, clamp(poweredMask * 0.55 + pulse * 0.45 + crownGlow * 0.22 + surgeIntensity * 0.45, 0.0, 1.0)) * vCamFade;
    gl_FragColor = vec4(finalCol, alpha);
  }
`;

/**
 * 批量高压垂链电网：
 * - 1 个合并 `Mesh` 渲染全星球所有垂链能量缆线（含新接通青金涌流脉冲，0 额外 draw call）；
 * - 1 个 `InstancedMesh` 渲染去重后的塔冠绝缘子发光环；
 * 总计 2 次绘制调用（替代旧实现 150–300+ 条 `THREE.Line`）。
 */
export class PowerGridCatenary {
  readonly group = new THREE.Group();
  private cableMesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial> | null = null;
  private readonly cableMaterial: THREE.ShaderMaterial;
  private readonly crownGeometry: THREE.BufferGeometry;
  private readonly crownMaterial: THREE.MeshBasicMaterial;
  private crownMesh: THREE.InstancedMesh | null = null;
  private signature = '';
  private linkCount = 0;
  private crownCount = 0;
  private visible = true;
  private initialized = false;
  private frozen = false;
  private currentTime = 0;
  private knownEdges = new Set<string>();
  private readonly activeSurges = new Map<string, number>();

  constructor(
    parent: THREE.Object3D,
    private readonly radius: number,
    private readonly scale: () => number,
    private readonly normalOf: (tile: { x: number; y: number }) => THREE.Vector3 = (tile) => tileNormal(tile, 1),
  ) {
    this.group.name = 'vfx-power-grid';
    this.cableMaterial = new THREE.ShaderMaterial({
      vertexShader: CATENARY_VERTEX,
      fragmentShader: CATENARY_FRAGMENT,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      fog: false,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uTileSize: { value: 1 },
        uPulseHdr: { value: Math.min(VFX_HDR.beacon, 1.28) },
        uSurgeDuration: { value: POWER_SURGE_DURATION },
        uSurgeHdr: { value: Math.min(VFX_HDR.machinery, 2.25) },
        uSurgeEnabled: { value: 1 },
      },
    });
    // 绝缘子冠环：低面数八面体棱柱（8 三角），视觉利落且 GPU 开销忽略不计。
    this.crownGeometry = new THREE.OctahedronGeometry(0.088, 0);
    this.crownMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    parent.add(this.group);
  }

  /** 冻结开关（`?freeze=1` 下禁用新连线涌流脉冲，保证画面确定性）。 */
  setFrozen(frozen: boolean): void {
    this.frozen = frozen;
    this.cableMaterial.uniforms.uSurgeEnabled.value = frozen ? 0 : 1;
    if (frozen) this.activeSurges.clear();
  }

  /** 当前处于青金涌流期的新接通电缆边数量（空闲或冻结时恒为 0）。 */
  get activeSurgeCount(): number {
    return this.frozen ? 0 : this.activeSurges.size;
  }

  /** 同步权威高压电网拓扑（签名未变时不重建几何；新接通边自动触发青金能量涌流）。 */
  sync(links: readonly PowerGridLinkInput[], faceSize: number, options?: { frozen?: boolean }): void {
    if (options?.frozen !== undefined) this.setFrozen(options.frozen);
    const tileSize = Math.max(1e-4, this.scale());
    this.cableMaterial.uniforms.uTileSize.value = tileSize;
    const sig = `${faceSize}|${tileSize.toFixed(4)}|` + links.map((l) =>
      `${l.from.x},${l.from.y},${l.fromType ?? ''}>${l.to.x},${l.to.y},${l.toType ?? ''}:${l.powered === false ? 0 : 1}`,
    ).join(';');
    if (sig === this.signature) return;
    this.signature = sig;

    this.pruneExpiredSurges(this.currentTime);
    const nextEdges = new Set<string>();
    for (const link of links) {
      const edgeKey = canonicalPowerEdgeKey(link.from, link.to);
      nextEdges.add(edgeKey);
      if (this.initialized && !this.frozen && link.powered !== false && !this.knownEdges.has(edgeKey)) {
        this.activeSurges.set(edgeKey, this.currentTime);
      }
    }
    for (const edgeKey of [...this.activeSurges.keys()]) {
      if (!nextEdges.has(edgeKey)) this.activeSurges.delete(edgeKey);
    }
    this.knownEdges = nextEdges;
    this.initialized = true;

    this.clearMeshes();
    this.linkCount = links.length;
    this.crownCount = 0;
    if (links.length === 0) return;

    const ringsPerLink = CATENARY_SEGMENTS + 1;
    const vertsPerLink = ringsPerLink * TUBE_SIDES;
    const trisPerLink = CATENARY_SEGMENTS * TUBE_SIDES * 2;
    const totalVerts = links.length * vertsPerLink;
    const totalIndices = links.length * trisPerLink * 3;

    const positions = new Float32Array(totalVerts * 3);
    const radials = new Float32Array(totalVerts * 3);
    const metas = new Float32Array(totalVerts * 4);
    const surgeStarts = new Float32Array(totalVerts);
    const indices = totalVerts > 65535 ? new Uint32Array(totalIndices) : new Uint16Array(totalIndices);

    const crownNodes = new Map<string, { pos: THREE.Vector3; normal: THREE.Vector3; powered: boolean; trunk: boolean }>();

    const dirA = new THREE.Vector3();
    const dirB = new THREE.Vector3();
    const point = new THREE.Vector3();
    const nextPoint = new THREE.Vector3();
    const tangent = new THREE.Vector3();
    const sideA = new THREE.Vector3();
    const sideB = new THREE.Vector3();
    const centerPoints: THREE.Vector3[] = Array.from({ length: ringsPerLink }, () => new THREE.Vector3());

    let vCursor = 0;
    let iCursor = 0;

    for (let li = 0; li < links.length; li++) {
      const link = links[li];
      const edgeKey = canonicalPowerEdgeKey(link.from, link.to);
      const surgeStart = !this.frozen && link.powered !== false
        ? (this.activeSurges.get(edgeKey) ?? -100)
        : -100;
      const fromTile = link.fromFootprint && (link.fromFootprint.width > 1 || link.fromFootprint.height > 1)
        ? footprintCenterTile(link.from, link.fromFootprint, faceSize)
        : link.from;
      const toTile = link.toFootprint && (link.toFootprint.width > 1 || link.toFootprint.height > 1)
        ? footprintCenterTile(link.to, link.toFootprint, faceSize)
        : link.to;

      dirA.copy(this.normalOf(fromTile)).normalize();
      dirB.copy(this.normalOf(toTile)).normalize();
      const hA = crownHeightForBuilding(link.fromType, link.fromFootprint);
      const hB = crownHeightForBuilding(link.toType, link.toFootprint);
      const chordDist = dirA.distanceTo(dirB) * this.radius;
      const spanTiles = Math.max(0.5, chordDist / tileSize);
      const minCrown = Math.min(hA, hB);
      // 真实物理垂链下垂量：随跨距自然加深，同时保留高于传送带的清晰净空。
      const sagDepth = THREE.MathUtils.clamp(spanTiles * 0.062, 0.08, Math.min(minCrown * 0.36, 0.92));
      const sagFloor = Math.min(minCrown * 0.85, 0.56);
      const trunk = (link.fromType ? TRUNK_PYLON_TYPES.has(link.fromType) : false)
        && (link.toType ? TRUNK_PYLON_TYPES.has(link.toType) : false);
      const cableRadius = tileSize * (trunk ? 0.030 : 0.020);
      const powered = link.powered === false ? 0 : 1;
      const powerLevel = powered > 0.5 ? (trunk ? 1.0 : 0.68) : 0;
      const seedKey = Math.imul(Math.round(fromTile.x * 31) ^ Math.round(toTile.x * 17), 2654435761)
        + Math.imul(Math.round(fromTile.y * 23) ^ Math.round(toTile.y * 13), 2246822519);
      const phase = hash01(seedKey ^ li);

      for (let s = 0; s < ringsPerLink; s++) {
        const t = s / CATENARY_SEGMENTS;
        const hLin = hA + (hB - hA) * t;
        const sag = sagDepth * 4 * t * (1 - t);
        const h = Math.max(sagFloor, hLin - sag);
        point.copy(dirA).lerp(dirB, t).normalize().multiplyScalar(this.radius + h * tileSize);
        centerPoints[s].copy(point);
      }

      // 登记两端去重塔冠节点，用于 1 次 InstancedMesh 绘制绝缘子冠环。
      const fromKey = `${Math.round(fromTile.x * 2)}:${Math.round(fromTile.y * 2)}`;
      const toKey = `${Math.round(toTile.x * 2)}:${Math.round(toTile.y * 2)}`;
      if (!crownNodes.has(fromKey)) {
        crownNodes.set(fromKey, {
          pos: centerPoints[0].clone(),
          normal: dirA.clone(),
          powered: powered > 0.5,
          trunk: Boolean(link.fromType && TRUNK_PYLON_TYPES.has(link.fromType)),
        });
      }
      if (!crownNodes.has(toKey)) {
        crownNodes.set(toKey, {
          pos: centerPoints[ringsPerLink - 1].clone(),
          normal: dirB.clone(),
          powered: powered > 0.5,
          trunk: Boolean(link.toType && TRUNK_PYLON_TYPES.has(link.toType)),
        });
      }

      const baseVertex = vCursor;
      for (let s = 0; s < ringsPerLink; s++) {
        const curr = centerPoints[s];
        if (s < ringsPerLink - 1) {
          tangent.copy(centerPoints[s + 1]).sub(curr);
        } else {
          tangent.copy(curr).sub(centerPoints[s - 1]);
        }
        if (tangent.lengthSq() < 1e-10) tangent.set(1, 0, 0);
        else tangent.normalize();

        // 局部垂直于缆线的双正交基底（sideA 近似径向向上，sideB 横向水平）。
        nextPoint.copy(curr).normalize();
        sideB.crossVectors(tangent, nextPoint);
        if (sideB.lengthSq() < 1e-8) sideB.crossVectors(tangent, new THREE.Vector3(0, 1, 0));
        sideB.normalize();
        sideA.crossVectors(sideB, tangent).normalize();

        const t = s / CATENARY_SEGMENTS;
        for (let k = 0; k < TUBE_SIDES; k++) {
          const angle = (k / TUBE_SIDES) * Math.PI * 2;
          const ca = Math.cos(angle) * cableRadius;
          const sa = Math.sin(angle) * cableRadius;
          const v3 = vCursor * 3;
          const v4 = vCursor * 4;
          positions[v3] = curr.x;
          positions[v3 + 1] = curr.y;
          positions[v3 + 2] = curr.z;
          radials[v3] = sideA.x * ca + sideB.x * sa;
          radials[v3 + 1] = sideA.y * ca + sideB.y * sa;
          radials[v3 + 2] = sideA.z * ca + sideB.z * sa;
          metas[v4] = t;
          metas[v4 + 1] = spanTiles;
          metas[v4 + 2] = phase;
          metas[v4 + 3] = powerLevel;
          surgeStarts[vCursor] = surgeStart;
          vCursor += 1;
        }
      }

      for (let s = 0; s < CATENARY_SEGMENTS; s++) {
        const ring0 = baseVertex + s * TUBE_SIDES;
        const ring1 = baseVertex + (s + 1) * TUBE_SIDES;
        for (let k = 0; k < TUBE_SIDES; k++) {
          const kn = (k + 1) % TUBE_SIDES;
          const a = ring0 + k;
          const b = ring0 + kn;
          const c = ring1 + k;
          const d = ring1 + kn;
          indices[iCursor++] = a;
          indices[iCursor++] = c;
          indices[iCursor++] = b;
          indices[iCursor++] = b;
          indices[iCursor++] = c;
          indices[iCursor++] = d;
        }
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('aRadial', new THREE.BufferAttribute(radials, 3));
    geometry.setAttribute('aMeta', new THREE.BufferAttribute(metas, 4));
    geometry.setAttribute('aSurgeStart', new THREE.BufferAttribute(surgeStarts, 1));
    geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    geometry.computeBoundingSphere();

    this.cableMesh = new THREE.Mesh(geometry, this.cableMaterial);
    this.cableMesh.name = 'vfx-power-catenary-cables';
    this.cableMesh.frustumCulled = false;
    this.cableMesh.renderOrder = 11;
    this.cableMesh.raycast = () => {};
    this.group.add(this.cableMesh);

    // 塔冠绝缘子发光节点：1 次 InstancedMesh 覆盖全部节点。
    const nodeList = [...crownNodes.values()];
    this.crownCount = nodeList.length;
    if (nodeList.length > 0) {
      const inst = new THREE.InstancedMesh(this.crownGeometry, this.crownMaterial, nodeList.length);
      inst.name = 'vfx-power-crown-nodes';
      inst.frustumCulled = false;
      inst.renderOrder = 12;
      inst.raycast = () => {};
      const matrix = new THREE.Matrix4();
      const quat = new THREE.Quaternion();
      const up = new THREE.Vector3(0, 1, 0);
      const scaleVec = new THREE.Vector3();
      const color = new THREE.Color();
      for (let i = 0; i < nodeList.length; i++) {
        const node = nodeList[i];
        quat.setFromUnitVectors(up, node.normal);
        const s = tileSize * (node.trunk ? 1.05 : 0.72);
        scaleVec.set(s, s * 0.72, s);
        matrix.compose(node.pos, quat, scaleVec);
        inst.setMatrixAt(i, matrix);
        if (node.powered) {
          if (node.trunk) {
            // 干线电塔/枢纽冠顶：紧致电青微辉光（克制不过曝，突出电网骨干）。
            const boost = 1.30;
            color.setRGB(0.28 * boost, 0.85 * boost, 0.98 * boost);
          } else {
            // 普通厂房接线柱：暖铜金属绝缘帽，融入建筑屋顶而不产生密密麻麻的霓虹光点。
            color.setRGB(0.74, 0.52, 0.30);
          }
        } else {
          color.setRGB(0.18, 0.21, 0.26);
        }
        inst.setColorAt(i, color);
      }
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      this.crownMesh = inst;
      this.group.add(inst);
    }

    this.group.visible = this.visible;
  }

  private pruneExpiredSurges(timeSeconds: number): void {
    for (const [edgeKey, startTime] of [...this.activeSurges.entries()]) {
      if (timeSeconds - startTime > POWER_SURGE_DURATION || timeSeconds < startTime) {
        this.activeSurges.delete(edgeKey);
      }
    }
  }

  /** 每帧推进能量脉冲与新连线涌流相位（冻结时传固定相位 `FROZEN_TIME`）。 */
  update(timeSeconds: number, frozen?: boolean): void {
    if (frozen !== undefined) this.setFrozen(frozen);
    this.currentTime = timeSeconds;
    this.pruneExpiredSurges(timeSeconds);
    this.cableMaterial.uniforms.uTime.value = timeSeconds;
    this.cableMaterial.uniforms.uTileSize.value = Math.max(1e-4, this.scale());
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.group.visible = visible;
  }

  stats(): { powerLinks: number; crownNodes: number; drawCalls: number } {
    const drawCalls = (this.cableMesh && this.visible ? 1 : 0) + (this.crownMesh && this.visible ? 1 : 0);
    return {
      powerLinks: this.linkCount,
      crownNodes: this.crownCount,
      drawCalls,
    };
  }

  private clearMeshes(): void {
    if (this.cableMesh) {
      this.cableMesh.removeFromParent();
      this.cableMesh.geometry.dispose();
      this.cableMesh = null;
    }
    if (this.crownMesh) {
      this.crownMesh.removeFromParent();
      this.crownMesh.dispose();
      this.crownMesh = null;
    }
  }

  dispose(): void {
    this.clearMeshes();
    this.cableMaterial.dispose();
    this.crownGeometry.dispose();
    this.crownMaterial.dispose();
    this.group.removeFromParent();
  }
}

interface DroneRoute {
  fromNormal: THREE.Vector3;
  toNormal: THREE.Vector3;
  fromHeight: number;
  toHeight: number;
  apexHeight: number;
  spanTiles: number;
  duration: number;
  phaseOffset: number;
  laneSide: number;
  express: boolean;
}

/** 合并若干基础几何体为一个单一低面数缓冲几何体（不依赖外部工具，支持单次 InstancedMesh 绘制）。 */
function mergePartGeometries(
  parts: readonly { geometry: THREE.BufferGeometry; matrix: THREE.Matrix4; color: [number, number, number] }[],
): THREE.BufferGeometry {
  let totalVerts = 0;
  const expanded = parts.map((part) => {
    const g = part.geometry.index ? part.geometry.toNonIndexed() : part.geometry.clone();
    g.applyMatrix4(part.matrix);
    g.computeVertexNormals();
    const pos = g.getAttribute('position');
    totalVerts += pos.count;
    return { g, count: pos.count, color: part.color };
  });

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  let cursor = 0;
  for (const item of expanded) {
    const pos = item.g.getAttribute('position');
    const norm = item.g.getAttribute('normal');
    for (let i = 0; i < item.count; i++) {
      const o = cursor * 3;
      positions[o] = pos.getX(i);
      positions[o + 1] = pos.getY(i);
      positions[o + 2] = pos.getZ(i);
      normals[o] = norm.getX(i);
      normals[o + 1] = norm.getY(i);
      normals[o + 2] = norm.getZ(i);
      colors[o] = item.color[0];
      colors[o + 1] = item.color[1];
      colors[o + 2] = item.color[2];
      cursor += 1;
    }
    item.g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.computeBoundingSphere();
  return merged;
}

/** 构建硬科幻双发三角翼工业物流无人机机身（朝向 +Z 为机头，+Y 为机背）。 */
function createDroneBodyGeometry(): THREE.BufferGeometry {
  const hull = new THREE.BoxGeometry(0.36, 0.14, 0.72);
  const nose = new THREE.ConeGeometry(0.20, 0.34, 4);
  const wingL = new THREE.BoxGeometry(0.46, 0.05, 0.28);
  const wingR = new THREE.BoxGeometry(0.46, 0.05, 0.28);
  const podL = new THREE.CylinderGeometry(0.065, 0.075, 0.42, 6);
  const podR = new THREE.CylinderGeometry(0.065, 0.075, 0.42, 6);
  const cargo = new THREE.BoxGeometry(0.26, 0.13, 0.34);

  const m = (tx: number, ty: number, tz: number, rx = 0, ry = 0, rz = 0) =>
    new THREE.Matrix4().compose(
      new THREE.Vector3(tx, ty, tz),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
      new THREE.Vector3(1, 1, 1),
    );

  const merged = mergePartGeometries([
    { geometry: hull, matrix: m(0, 0.02, 0), color: [0.22, 0.26, 0.32] },
    { geometry: nose, matrix: m(0, 0.02, 0.50, Math.PI / 2, Math.PI / 4, 0), color: [0.76, 0.82, 0.88] },
    { geometry: wingL, matrix: m(-0.34, 0.03, -0.06, 0, -0.32, -0.06), color: [0.34, 0.40, 0.48] },
    { geometry: wingR, matrix: m(0.34, 0.03, -0.06, 0, 0.32, 0.06), color: [0.34, 0.40, 0.48] },
    { geometry: podL, matrix: m(-0.48, 0.01, -0.14, Math.PI / 2, 0, 0), color: [0.16, 0.20, 0.25] },
    { geometry: podR, matrix: m(0.48, 0.01, -0.14, Math.PI / 2, 0, 0), color: [0.16, 0.20, 0.25] },
    { geometry: cargo, matrix: m(0, -0.10, -0.02), color: [0.64, 0.50, 0.32] },
  ]);

  hull.dispose();
  nose.dispose();
  wingL.dispose();
  wingR.dispose();
  podL.dispose();
  podR.dispose();
  cargo.dispose();
  return merged;
}

/** 构建无人机发光件（双尾焰锥 + 细长离子尾迹条 + 双翼尖航灯 + 机头导引灯），单次 InstancedMesh 绘制。 */
function createDroneGlowGeometry(): THREE.BufferGeometry {
  const thrustL = new THREE.ConeGeometry(0.06, 0.52, 5);
  const thrustR = new THREE.ConeGeometry(0.06, 0.52, 5);
  const trail = new THREE.BoxGeometry(0.05, 0.025, 1.35);
  const strobeL = new THREE.OctahedronGeometry(0.065, 0);
  const strobeR = new THREE.OctahedronGeometry(0.065, 0);
  const visor = new THREE.BoxGeometry(0.20, 0.045, 0.10);

  const m = (tx: number, ty: number, tz: number, rx = 0, ry = 0, rz = 0) =>
    new THREE.Matrix4().compose(
      new THREE.Vector3(tx, ty, tz),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
      new THREE.Vector3(1, 1, 1),
    );

  const merged = mergePartGeometries([
    { geometry: thrustL, matrix: m(-0.48, 0.01, -0.58, -Math.PI / 2, 0, 0), color: [1, 1, 1] },
    { geometry: thrustR, matrix: m(0.48, 0.01, -0.58, -Math.PI / 2, 0, 0), color: [1, 1, 1] },
    { geometry: trail, matrix: m(0, 0.01, -1.02), color: [0.55, 0.72, 0.82] },
    { geometry: strobeL, matrix: m(-0.56, 0.05, -0.12), color: [1, 0.92, 0.75] },
    { geometry: strobeR, matrix: m(0.56, 0.05, -0.12), color: [1, 0.92, 0.75] },
    { geometry: visor, matrix: m(0, 0.075, 0.30), color: [1, 1, 1] },
  ]);

  thrustL.dispose();
  thrustR.dispose();
  trail.dispose();
  strobeL.dispose();
  strobeR.dispose();
  visor.dispose();
  return merged;
}

/**
 * 实例化巡航物流无人机群：
 * - 当存在 ≥2 座活跃物流枢纽时自动生成高空抛物线航廊；
 * - 固定 2 次绘制调用（`bodyMesh` + `glowMesh`）；
 * - 确定性相位（`?freeze=1` 稳态悬停在天际线弧上，`?live=1` 沿切向俯仰流畅巡航）。
 */
export class LogisticsDroneSwarm {
  readonly group = new THREE.Group();
  private readonly bodyGeometry: THREE.BufferGeometry;
  private readonly glowGeometry: THREE.BufferGeometry;
  private readonly bodyMaterial: THREE.MeshStandardMaterial;
  private readonly glowMaterial: THREE.MeshBasicMaterial;
  private readonly bodyMesh: THREE.InstancedMesh;
  private readonly glowMesh: THREE.InstancedMesh;
  private readonly maxDrones: number;
  private routes: DroneRoute[] = [];
  private signature = '';
  private visible = true;
  private lastTime = 0;

  // 零分配每帧姿态演算复用向量
  private readonly posNow = new THREE.Vector3();
  private readonly posNext = new THREE.Vector3();
  private readonly posPrev = new THREE.Vector3();
  private readonly tangent = new THREE.Vector3();
  private readonly radialUp = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly orthoUp = new THREE.Vector3();
  private readonly sideVec = new THREE.Vector3();
  private readonly basisMat = new THREE.Matrix4();
  private readonly scaleVec = new THREE.Vector3();
  private readonly instanceMat = new THREE.Matrix4();

  constructor(
    parent: THREE.Object3D,
    private readonly radius: number,
    private readonly scale: () => number,
    maxDrones: number,
    private readonly normalOf: (tile: { x: number; y: number }) => THREE.Vector3 = (tile) => tileNormal(tile, 1),
  ) {
    this.maxDrones = Math.max(2, maxDrones);
    this.group.name = 'vfx-logistics-drones';

    this.bodyGeometry = createDroneBodyGeometry();
    this.glowGeometry = createDroneGlowGeometry();

    this.bodyMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.44,
      metalness: 0.65,
    });
    this.glowMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      vertexColors: true,
      transparent: true,
      opacity: 0.88,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });

    this.bodyMesh = new THREE.InstancedMesh(this.bodyGeometry, this.bodyMaterial, this.maxDrones);
    this.bodyMesh.name = 'vfx-logistics-drone-bodies';
    this.bodyMesh.count = 0;
    this.bodyMesh.frustumCulled = false;
    this.bodyMesh.castShadow = false;
    this.bodyMesh.receiveShadow = false;
    this.bodyMesh.raycast = () => {};

    this.glowMesh = new THREE.InstancedMesh(this.glowGeometry, this.glowMaterial, this.maxDrones);
    this.glowMesh.name = 'vfx-logistics-drone-glows';
    this.glowMesh.count = 0;
    this.glowMesh.frustumCulled = false;
    this.glowMesh.renderOrder = 14;
    this.glowMesh.raycast = () => {};

    this.group.add(this.bodyMesh, this.glowMesh);
    this.group.visible = false;
    parent.add(this.group);
  }

  /** 根据场景活跃物流枢纽重建无人机航廊（<2 座枢纽时隐藏并清零绘制计数）。 */
  syncHubs(hubs: readonly LogisticsHubNode[], faceSize: number): void {
    const active = hubs
      .filter((hub) => hub.active && isLogisticsHubType(hub.type))
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id));

    const tileSize = Math.max(1e-4, this.scale());
    const sig = `${faceSize}|${tileSize.toFixed(4)}|` + active.map((h) => `${h.id}:${h.type}@${h.position.x},${h.position.y}`).join(';');
    if (sig === this.signature) return;
    this.signature = sig;

    this.routes = [];
    if (active.length < 2) {
      this.bodyMesh.count = 0;
      this.glowMesh.count = 0;
      this.group.visible = false;
      return;
    }

    const prepared = active.map((hub) => {
      const center = hub.footprint && (hub.footprint.width > 1 || hub.footprint.height > 1)
        ? footprintCenterTile(hub.position, hub.footprint, faceSize)
        : hub.position;
      return {
        hub,
        center,
        normal: this.normalOf(center).clone().normalize(),
        height: hubLandingHeight(hub.type, hub.footprint),
        major: MAJOR_HUB_TYPES.has(hub.type),
      };
    });

    // 构建确定性去重航廊对：优先大枢纽互联，再补充邻近次级枢纽。
    const pairs: { a: typeof prepared[number]; b: typeof prepared[number]; spanTiles: number; priority: number }[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < prepared.length; i++) {
      const a = prepared[i];
      const candidates = prepared
        .filter((_, j) => j !== i)
        .map((b) => {
          const spanTiles = (a.normal.distanceTo(b.normal) * this.radius) / tileSize;
          return { b, spanTiles };
        })
        .filter((item) => item.spanTiles >= 2.5 && item.spanTiles <= 135)
        .sort((x, y) => {
          // 大枢纽优先配对大枢纽，同级按距离排序。
          const xMajor = a.major && x.b.major ? 0 : 1;
          const yMajor = a.major && y.b.major ? 0 : 1;
          if (xMajor !== yMajor) return xMajor - yMajor;
          return x.spanTiles - y.spanTiles;
        })
        .slice(0, a.major ? 3 : 2);

      for (const { b, spanTiles } of candidates) {
        const key = a.hub.id < b.hub.id ? `${a.hub.id}|${b.hub.id}` : `${b.hub.id}|${a.hub.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const priority = (a.major ? 2 : 1) + (b.major ? 2 : 1);
        pairs.push({ a, b, spanTiles, priority });
      }
    }

    pairs.sort((x, y) => (y.priority - x.priority) || (x.spanTiles - y.spanTiles));

    const color = new THREE.Color();
    let droneIndex = 0;
    for (let p = 0; p < pairs.length && droneIndex < this.maxDrones; p++) {
      const pair = pairs[p];
      const express = pair.a.major || pair.b.major;
      // 枢纽越少时单条航廊适当多配 1 架（保证 07-hero-logistics-stations 的 2-3 座塔也有充盈编队）。
      const desired = pairs.length <= 3 ? (express ? 3 : 2) : (pair.a.major && pair.b.major ? 3 : express ? 2 : 1);
      const count = Math.min(desired, this.maxDrones - droneIndex);
      const apexHeight = Math.max(pair.a.height, pair.b.height) + THREE.MathUtils.clamp(pair.spanTiles * 0.25, 2.8, 8.4);
      const duration = THREE.MathUtils.clamp(6.5 + pair.spanTiles * 0.26, 7.2, 22.0);
      const baseSeed = hash01(Math.imul(p + 1, 2654435761) ^ Math.round(pair.spanTiles * 97));

      for (let k = 0; k < count; k++) {
        const phaseOffset = (baseSeed + (k + 0.35) / count) % 1;
        const laneSide = k % 2 === 0 ? 1 : -1;
        this.routes.push({
          fromNormal: pair.a.normal,
          toNormal: pair.b.normal,
          fromHeight: pair.a.height,
          toHeight: pair.b.height,
          apexHeight,
          spanTiles: pair.spanTiles,
          duration,
          phaseOffset,
          laneSide,
          express,
        });

        // 尾焰/航灯色：PLS/ILS 干线用冷电青，仓储/补给支线用暖琥珀金（HDR 对齐 beacon/machinery 档）。
        const hdr = express ? 1.78 : 1.55;
        if (express && k % 3 !== 2) {
          color.setRGB(0.26 * hdr, 0.90 * hdr, 1.0 * hdr);
        } else {
          color.setRGB(1.0 * hdr, 0.68 * hdr, 0.24 * hdr);
        }
        this.glowMesh.setColorAt(droneIndex, color);
        droneIndex += 1;
      }
    }

    this.bodyMesh.count = this.routes.length;
    this.glowMesh.count = this.routes.length;
    if (this.glowMesh.instanceColor) this.glowMesh.instanceColor.needsUpdate = true;
    this.group.visible = this.visible && this.routes.length > 0;
    if (this.routes.length > 0) this.update(this.lastTime);
  }

  /** 解析计算一条航廊在归一化循环相位 `cycle ∈ [0, 1)` 处的球面高空贝塞尔坐标。 */
  private sampleRoute(route: DroneRoute, cycle: number, tileSize: number, out: THREE.Vector3): void {
    const wrapped = ((cycle % 1) + 1) % 1;
    const outbound = wrapped < 0.5;
    const linear = outbound ? wrapped * 2 : (wrapped - 0.5) * 2;
    // 起降缓和、巡航轻快：35% smoothstep + 65% linear。
    const u = 0.35 * smoothstep(0, 1, linear) + 0.65 * linear;

    const a = outbound ? route.fromNormal : route.toNormal;
    const b = outbound ? route.toNormal : route.fromNormal;
    const hA = outbound ? route.fromHeight : route.toHeight;
    const hB = outbound ? route.toHeight : route.fromHeight;

    // 球面归一化插值 + 左右航道微偏移（去返航道分离，绝不空中对撞）。
    out.copy(a).lerp(b, u).normalize();
    this.sideVec.crossVectors(a, b);
    if (this.sideVec.lengthSq() > 1e-10) {
      this.sideVec.normalize();
      const laneOffset = (outbound ? 1 : -1) * route.laneSide * Math.sin(u * Math.PI) * 0.42 * tileSize;
      out.multiplyScalar(this.radius).addScaledVector(this.sideVec, laneOffset).normalize();
    }

    // 二次贝塞尔高度弧：从起飞塔冠柔和拉升到高空顶点，再平滑降落至目标塔冠。
    const oneMinus = 1 - u;
    const height = oneMinus * oneMinus * hA + 2 * oneMinus * u * route.apexHeight + u * u * hB;
    out.multiplyScalar(this.radius + height * tileSize);
  }

  /** 每帧更新所有实例化无人机的位置与速度切向姿态（纯函数，冻结确定、实时流畅）。 */
  update(timeSeconds: number): void {
    this.lastTime = timeSeconds;
    const count = this.routes.length;
    if (count === 0) return;
    const tileSize = Math.max(1e-4, this.scale());
    const eps = 0.0035;

    for (let i = 0; i < count; i++) {
      const route = this.routes[i];
      const cycle = route.phaseOffset + timeSeconds / route.duration;
      this.sampleRoute(route, cycle, tileSize, this.posNow);
      this.sampleRoute(route, cycle + eps, tileSize, this.posNext);
      this.sampleRoute(route, cycle - eps, tileSize, this.posPrev);

      this.tangent.copy(this.posNext).sub(this.posPrev);
      if (this.tangent.lengthSq() < 1e-10) this.tangent.set(0, 0, 1);
      else this.tangent.normalize();

      this.radialUp.copy(this.posNow).normalize();
      this.right.crossVectors(this.tangent, this.radialUp);
      if (this.right.lengthSq() < 1e-10) this.right.set(1, 0, 0);
      else this.right.normalize();
      this.orthoUp.crossVectors(this.right, this.tangent).normalize();

      // 构建正交基（X=right, Y=orthoUp, Z=tangent 朝机头飞行方向）。
      const droneScale = tileSize * (route.express ? 1.18 : 0.92);
      // 轻微起降呼吸感（纯确定性）：起飞段略放大航灯，巡航稳态。
      this.basisMat.makeBasis(this.right, this.orthoUp, this.tangent);
      this.scaleVec.set(droneScale, droneScale, droneScale);
      this.instanceMat.copy(this.basisMat).scale(this.scaleVec);
      this.instanceMat.setPosition(this.posNow);

      this.bodyMesh.setMatrixAt(i, this.instanceMat);
      this.glowMesh.setMatrixAt(i, this.instanceMat);
    }

    this.bodyMesh.instanceMatrix.needsUpdate = true;
    this.glowMesh.instanceMatrix.needsUpdate = true;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.group.visible = visible && this.routes.length > 0;
  }

  /** 读取某架无人机当前姿态矩阵（供单测校验确定性、飞行位移与速度切向定姿）。 */
  getDroneMatrix(index: number, out = new THREE.Matrix4()): boolean {
    if (index < 0 || index >= this.routes.length) return false;
    this.bodyMesh.getMatrixAt(index, out);
    return true;
  }

  stats(): { drones: number; routes: number; drawCalls: number } {
    const active = this.visible && this.routes.length > 0;
    return {
      drones: this.routes.length,
      routes: this.routes.length,
      drawCalls: active ? 2 : 0,
    };
  }

  dispose(): void {
    this.bodyMesh.removeFromParent();
    this.glowMesh.removeFromParent();
    this.bodyMesh.dispose();
    this.glowMesh.dispose();
    this.bodyGeometry.dispose();
    this.glowGeometry.dispose();
    this.bodyMaterial.dispose();
    this.glowMaterial.dispose();
    this.group.removeFromParent();
  }
}

/** 一架权威运行态物流载具（运输无人机 / 星际运输船 / 配送小机）的批量渲染输入。 */
export interface AuthoritativeLogisticsUnitInput {
  id: string;
  kind: 'drone' | 'ship' | 'bot';
  faction: 'own' | 'enemy';
  /** 当前权威单位球面法线。 */
  normal: THREE.Vector3;
  /** 目的地单位球面法线（用于航向切向定姿）。 */
  targetNormal?: THREE.Vector3;
  /** 离地高度（格）。 */
  altitude: number;
  /** 是否在空中执行飞行任务（控制尾焰/旋翼光效与微悬停）。 */
  airborne: boolean;
  /** 跨星际起飞/降落姿态（机头径向仰起）。 */
  verticalLaunch?: boolean;
  /** 携带货物的物品主色（缺省则不渲染底挂货箱）。 */
  cargoColor?: string;
}

interface TrackedLogisticsUnit {
  id: string;
  kind: 'drone' | 'ship' | 'bot';
  faction: 'own' | 'enemy';
  currentNormal: THREE.Vector3;
  targetPosNormal: THREE.Vector3;
  destNormal: THREE.Vector3 | null;
  lastForward: THREE.Vector3;
  currentAltitude: number;
  targetAltitude: number;
  airborne: boolean;
  verticalLaunch: boolean;
  cargoColor: THREE.Color | null;
  phase: number;
}

/** 稳定字符串哈希，供权威物流单位确定性悬停相位使用。 */
function hashStringId(value: string): number {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return hash01(h);
}

/** 构建紧凑硬科幻四旋翼工业物流配送机（`logistics_bot`）机身。 */
function createLogisticsBotBodyGeometry(): THREE.BufferGeometry {
  const core = new THREE.CylinderGeometry(0.24, 0.28, 0.18, 6);
  const dome = new THREE.CylinderGeometry(0.12, 0.21, 0.10, 6);
  const armA = new THREE.BoxGeometry(0.82, 0.045, 0.075);
  const armB = new THREE.BoxGeometry(0.82, 0.045, 0.075);
  const clampL = new THREE.BoxGeometry(0.055, 0.14, 0.20);
  const clampR = new THREE.BoxGeometry(0.055, 0.14, 0.20);
  const shroud = new THREE.CylinderGeometry(0.14, 0.15, 0.065, 8);

  const m = (tx: number, ty: number, tz: number, rx = 0, ry = 0, rz = 0) =>
    new THREE.Matrix4().compose(
      new THREE.Vector3(tx, ty, tz),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
      new THREE.Vector3(1, 1, 1),
    );

  const parts: { geometry: THREE.BufferGeometry; matrix: THREE.Matrix4; color: [number, number, number] }[] = [
    { geometry: core, matrix: m(0, 0.04, 0), color: [0.24, 0.29, 0.36] },
    { geometry: dome, matrix: m(0, 0.17, 0), color: [0.68, 0.74, 0.80] },
    { geometry: armA, matrix: m(0, 0.06, 0, 0, Math.PI / 4, 0), color: [0.18, 0.22, 0.27] },
    { geometry: armB, matrix: m(0, 0.06, 0, 0, -Math.PI / 4, 0), color: [0.18, 0.22, 0.27] },
    { geometry: clampL, matrix: m(-0.18, -0.09, 0), color: [0.58, 0.44, 0.26] },
    { geometry: clampR, matrix: m(0.18, -0.09, 0), color: [0.58, 0.44, 0.26] },
  ];

  const rotorOffset = 0.29;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      parts.push({
        geometry: shroud,
        matrix: m(sx * rotorOffset, 0.08, sz * rotorOffset),
        color: [0.15, 0.19, 0.24],
      });
    }
  }

  const merged = mergePartGeometries(parts);
  core.dispose();
  dome.dispose();
  armA.dispose();
  armB.dispose();
  clampL.dispose();
  clampR.dispose();
  shroud.dispose();
  return merged;
}

/** 构建四旋翼配送机旋翼发光环与顶部遥测灯（空中飞行时点亮）。 */
function createLogisticsBotGlowGeometry(): THREE.BufferGeometry {
  const rotorGlow = new THREE.CylinderGeometry(0.095, 0.095, 0.025, 6);
  const beacon = new THREE.OctahedronGeometry(0.065, 0);

  const m = (tx: number, ty: number, tz: number) =>
    new THREE.Matrix4().makeTranslation(tx, ty, tz);

  const parts: { geometry: THREE.BufferGeometry; matrix: THREE.Matrix4; color: [number, number, number] }[] = [
    { geometry: beacon, matrix: m(0, 0.25, 0), color: [1.0, 0.92, 0.72] },
  ];
  const rotorOffset = 0.29;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      parts.push({
        geometry: rotorGlow,
        matrix: m(sx * rotorOffset, 0.075, sz * rotorOffset),
        color: [1, 1, 1],
      });
    }
  }

  const merged = mergePartGeometries(parts);
  rotorGlow.dispose();
  beacon.dispose();
  return merged;
}

function nextPowerOfTwo(n: number, min = 64): number {
  let cap = min;
  while (cap < n) cap *= 2;
  return cap;
}

/**
 * 批量实例化权威物流载具渲染器（`logistics_drones` + `logistics_ships` + `logistics_bots` + 载货箱）：
 * - 以至多 5 次 `InstancedMesh` 绘制调用替代旧实现每架克隆独立 `THREE.Group`（在巨型工厂立减 ~600 DCs）；
 * - 精准保留权威位置、`logisticsFlightNormal` 球面插值、航向切向定姿、物品配色底挂货箱与图层可见性；
 * - `?freeze=1` 瞬间落位且矩阵零抖动，实时模式沿球面丝滑插值并附轻微悬停呼吸。
 */
export class InstancedLogisticsUnits {
  readonly group = new THREE.Group();
  private readonly droneBodyGeometry: THREE.BufferGeometry;
  private readonly droneGlowGeometry: THREE.BufferGeometry;
  private readonly botBodyGeometry: THREE.BufferGeometry;
  private readonly botGlowGeometry: THREE.BufferGeometry;
  private readonly cargoGeometry: THREE.BufferGeometry;

  private readonly droneBodyMaterial: THREE.MeshStandardMaterial;
  private readonly droneGlowMaterial: THREE.MeshBasicMaterial;
  private readonly botBodyMaterial: THREE.MeshStandardMaterial;
  private readonly botGlowMaterial: THREE.MeshBasicMaterial;
  private readonly cargoMaterial: THREE.MeshStandardMaterial;

  private droneBodyMesh!: THREE.InstancedMesh;
  private droneGlowMesh!: THREE.InstancedMesh;
  private botBodyMesh!: THREE.InstancedMesh;
  private botGlowMesh!: THREE.InstancedMesh;
  private cargoMesh!: THREE.InstancedMesh;

  private droneCapacity = 0;
  private botCapacity = 0;
  private cargoCapacity = 0;

  private readonly byId = new Map<string, TrackedLogisticsUnit>();
  private ordered: TrackedLogisticsUnit[] = [];
  private visible = true;
  private dirty = true;
  private lastTime = 0;
  private lastTileSize = -1;

  private pureDroneCount = 0;
  private shipCount = 0;
  private botCount = 0;
  private cargoCount = 0;

  // 帧更新零分配工作向量与矩阵。
  private readonly posNow = new THREE.Vector3();
  private readonly cargoPos = new THREE.Vector3();
  private readonly radialUp = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly orthoUp = new THREE.Vector3();
  private readonly basisMat = new THREE.Matrix4();
  private readonly instanceMat = new THREE.Matrix4();
  private readonly scaleVec = new THREE.Vector3();
  private readonly rotQuat = new THREE.Quaternion();
  private readonly identityQuat = new THREE.Quaternion();
  private readonly colorScratch = new THREE.Color();

  constructor(
    parent: THREE.Object3D,
    private readonly radius: number,
    private readonly scale: () => number,
  ) {
    this.group.name = 'vfx-logistics-units';

    this.droneBodyGeometry = createDroneBodyGeometry();
    this.droneGlowGeometry = createDroneGlowGeometry();
    this.botBodyGeometry = createLogisticsBotBodyGeometry();
    this.botGlowGeometry = createLogisticsBotGlowGeometry();
    this.cargoGeometry = new THREE.BoxGeometry(0.34, 0.22, 0.28);

    // 实体机身与货箱保持 `fog: true`，接入 `AtmosphericFog` 空气透视与 Specular AA。
    this.droneBodyMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.44,
      metalness: 0.46,
    });
    this.droneGlowMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    this.botBodyMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.46,
      metalness: 0.48,
    });
    this.botGlowMaterial = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      fog: false,
      toneMapped: false,
    });
    this.cargoMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.42,
      metalness: 0.26,
    });

    this.ensureCapacity(64, 64, 64);
    this.group.visible = false;
    parent.add(this.group);
  }

  private createBatch(
    name: string,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    capacity: number,
    renderOrder: number,
  ): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geometry, material, capacity);
    mesh.name = name;
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = renderOrder;
    mesh.raycast = () => {};
    return mesh;
  }

  private ensureCapacity(dronesNeeded: number, botsNeeded: number, cargoNeeded: number): void {
    const nextDroneCap = dronesNeeded > this.droneCapacity ? nextPowerOfTwo(dronesNeeded, 64) : this.droneCapacity;
    const nextBotCap = botsNeeded > this.botCapacity ? nextPowerOfTwo(botsNeeded, 64) : this.botCapacity;
    const nextCargoCap = cargoNeeded > this.cargoCapacity ? nextPowerOfTwo(cargoNeeded, 64) : this.cargoCapacity;

    if (nextDroneCap !== this.droneCapacity) {
      if (this.droneBodyMesh) { this.droneBodyMesh.removeFromParent(); this.droneBodyMesh.dispose(); }
      if (this.droneGlowMesh) { this.droneGlowMesh.removeFromParent(); this.droneGlowMesh.dispose(); }
      this.droneCapacity = nextDroneCap;
      this.droneBodyMesh = this.createBatch('vfx-auth-drone-bodies', this.droneBodyGeometry, this.droneBodyMaterial, nextDroneCap, 13);
      this.droneGlowMesh = this.createBatch('vfx-auth-drone-glows', this.droneGlowGeometry, this.droneGlowMaterial, nextDroneCap, 14);
      this.group.add(this.droneBodyMesh, this.droneGlowMesh);
    }

    if (nextBotCap !== this.botCapacity) {
      if (this.botBodyMesh) { this.botBodyMesh.removeFromParent(); this.botBodyMesh.dispose(); }
      if (this.botGlowMesh) { this.botGlowMesh.removeFromParent(); this.botGlowMesh.dispose(); }
      this.botCapacity = nextBotCap;
      this.botBodyMesh = this.createBatch('vfx-auth-bot-bodies', this.botBodyGeometry, this.botBodyMaterial, nextBotCap, 13);
      this.botGlowMesh = this.createBatch('vfx-auth-bot-glows', this.botGlowGeometry, this.botGlowMaterial, nextBotCap, 14);
      this.group.add(this.botBodyMesh, this.botGlowMesh);
    }

    if (nextCargoCap !== this.cargoCapacity) {
      if (this.cargoMesh) { this.cargoMesh.removeFromParent(); this.cargoMesh.dispose(); }
      this.cargoCapacity = nextCargoCap;
      this.cargoMesh = this.createBatch('vfx-auth-logistics-cargo', this.cargoGeometry, this.cargoMaterial, nextCargoCap, 13);
      this.group.add(this.cargoMesh);
    }
  }

  /** 同步权威物流载具清单，保留已有载具的平滑插值轨迹。 */
  sync(units: readonly AuthoritativeLogisticsUnitInput[], frozen: boolean): void {
    let dronesNeeded = 0;
    let botsNeeded = 0;
    let cargoNeeded = 0;
    for (const u of units) {
      if (u.kind === 'bot') botsNeeded += 1;
      else dronesNeeded += 1;
      if (u.cargoColor) cargoNeeded += 1;
    }
    this.ensureCapacity(dronesNeeded, botsNeeded, cargoNeeded);

    const seen = new Set<string>();
    const nextOrdered: TrackedLogisticsUnit[] = [];
    for (const input of units) {
      seen.add(input.id);
      let tracked = this.byId.get(input.id);
      const norm = input.normal.clone().normalize();
      if (!tracked) {
        tracked = {
          id: input.id,
          kind: input.kind,
          faction: input.faction,
          currentNormal: norm.clone(),
          targetPosNormal: norm,
          destNormal: input.targetNormal ? input.targetNormal.clone().normalize() : null,
          lastForward: new THREE.Vector3(),
          currentAltitude: input.altitude,
          targetAltitude: input.altitude,
          airborne: input.airborne,
          verticalLaunch: Boolean(input.verticalLaunch),
          cargoColor: input.cargoColor ? new THREE.Color(input.cargoColor) : null,
          phase: hashStringId(input.id),
        };
        this.byId.set(input.id, tracked);
      } else {
        tracked.kind = input.kind;
        tracked.faction = input.faction;
        tracked.targetPosNormal.copy(norm);
        if (input.targetNormal) {
          if (!tracked.destNormal) tracked.destNormal = input.targetNormal.clone().normalize();
          else tracked.destNormal.copy(input.targetNormal).normalize();
        } else {
          tracked.destNormal = null;
        }
        tracked.targetAltitude = input.altitude;
        tracked.airborne = input.airborne;
        tracked.verticalLaunch = Boolean(input.verticalLaunch);
        if (input.cargoColor) {
          if (!tracked.cargoColor) tracked.cargoColor = new THREE.Color(input.cargoColor);
          else tracked.cargoColor.set(input.cargoColor);
        } else {
          tracked.cargoColor = null;
        }
        if (frozen) {
          tracked.currentNormal.copy(tracked.targetPosNormal);
          tracked.currentAltitude = tracked.targetAltitude;
        }
      }
      nextOrdered.push(tracked);
    }

    for (const id of this.byId.keys()) {
      if (!seen.has(id)) this.byId.delete(id);
    }
    this.ordered = nextOrdered;
    this.dirty = true;
    this.stampMatrices(0, this.lastTime, frozen);
  }

  /** 每帧推进位置平滑与悬停动效（冻结时零额外写入、100% 确定性）。 */
  update(dt: number, timeSeconds: number, frozen: boolean): void {
    this.lastTime = timeSeconds;
    if (this.ordered.length === 0) return;
    const tileSize = Math.max(1e-4, this.scale());
    if (frozen && !this.dirty && Math.abs(tileSize - this.lastTileSize) < 1e-6) return;
    this.stampMatrices(dt, timeSeconds, frozen);
  }

  private stampMatrices(dt: number, timeSeconds: number, frozen: boolean): void {
    const count = this.ordered.length;
    if (count === 0) {
      this.pureDroneCount = 0;
      this.shipCount = 0;
      this.botCount = 0;
      this.cargoCount = 0;
      this.droneBodyMesh.count = 0;
      this.droneGlowMesh.count = 0;
      this.botBodyMesh.count = 0;
      this.botGlowMesh.count = 0;
      this.cargoMesh.count = 0;
      this.droneBodyMesh.visible = false;
      this.droneGlowMesh.visible = false;
      this.botBodyMesh.visible = false;
      this.botGlowMesh.visible = false;
      this.cargoMesh.visible = false;
      this.group.visible = false;
      this.dirty = false;
      return;
    }

    const tileSize = Math.max(1e-4, this.scale());
    const amount = frozen ? 1 : 1 - Math.exp(-Math.max(0, dt) * 12);

    let droneIdx = 0;
    let droneGlowIdx = 0;
    let botIdx = 0;
    let botGlowIdx = 0;
    let cargoIdx = 0;
    let pureDrones = 0;
    let ships = 0;

    for (let i = 0; i < count; i++) {
      const unit = this.ordered[i];
      if (frozen) {
        unit.currentNormal.copy(unit.targetPosNormal);
        unit.currentAltitude = unit.targetAltitude;
      } else if (dt > 0) {
        const distSq = unit.currentNormal.distanceToSquared(unit.targetPosNormal);
        if (distSq > 1e-10) {
          if (distSq < 1.44) {
            this.rotQuat.setFromUnitVectors(unit.currentNormal, unit.targetPosNormal).slerp(this.identityQuat, 1 - amount);
            unit.currentNormal.applyQuaternion(this.rotQuat).normalize();
          } else {
            unit.currentNormal.copy(unit.targetPosNormal);
          }
        }
        unit.currentAltitude += (unit.targetAltitude - unit.currentAltitude) * amount;
      }

      const hoverBob = !frozen && unit.airborne
        ? Math.sin(timeSeconds * 3.6 + unit.phase * Math.PI * 2) * 0.045
        : 0;
      this.radialUp.copy(unit.currentNormal).normalize();
      this.posNow.copy(this.radialUp).multiplyScalar(this.radius + (unit.currentAltitude + hoverBob) * tileSize);

      if (unit.verticalLaunch) {
        // 星际飞船离地/着陆：机头垂直指向轨道法线方向。
        this.forward.copy(this.radialUp);
        if (Math.abs(this.radialUp.y) < 0.9) this.right.set(0, 1, 0).cross(this.forward).normalize();
        else this.right.set(1, 0, 0).cross(this.forward).normalize();
        this.orthoUp.crossVectors(this.right, this.forward).normalize();
      } else {
        let resolvedForward = false;
        if (unit.destNormal) {
          this.forward.copy(unit.destNormal).sub(this.radialUp);
          this.forward.addScaledVector(this.radialUp, -this.forward.dot(this.radialUp));
          if (this.forward.lengthSq() > 1e-10) {
            this.forward.normalize();
            unit.lastForward.copy(this.forward);
            resolvedForward = true;
          }
        }
        if (!resolvedForward && unit.lastForward.lengthSq() > 0.25) {
          this.forward.copy(unit.lastForward);
          this.forward.addScaledVector(this.radialUp, -this.forward.dot(this.radialUp));
          if (this.forward.lengthSq() > 1e-10) {
            this.forward.normalize();
            resolvedForward = true;
          }
        }
        if (!resolvedForward) {
          if (Math.abs(this.radialUp.y) < 0.9) this.forward.set(0, 1, 0).cross(this.radialUp).normalize();
          else this.forward.set(1, 0, 0).cross(this.radialUp).normalize();
          unit.lastForward.copy(this.forward);
        }
        this.right.crossVectors(this.forward, this.radialUp);
        if (this.right.lengthSq() < 1e-10) this.right.set(1, 0, 0);
        else this.right.normalize();
        this.orthoUp.crossVectors(this.right, this.forward).normalize();
      }

      const unitScale = tileSize * (unit.kind === 'ship' ? 1.08 : unit.kind === 'drone' ? 0.84 : 0.58);
      this.basisMat.makeBasis(this.right, this.orthoUp, this.forward);
      this.scaleVec.set(unitScale, unitScale, unitScale);
      this.instanceMat.copy(this.basisMat).scale(this.scaleVec);
      this.instanceMat.setPosition(this.posNow);

      const isEnemy = unit.faction === 'enemy';
      if (unit.kind === 'bot') {
        this.botBodyMesh.setMatrixAt(botIdx, this.instanceMat);
        if (isEnemy) this.colorScratch.setRGB(1.18, 0.72, 0.68);
        else this.colorScratch.setRGB(1.0, 1.0, 1.0);
        this.botBodyMesh.setColorAt(botIdx, this.colorScratch);
        botIdx += 1;

        if (unit.airborne) {
          this.botGlowMesh.setMatrixAt(botGlowIdx, this.instanceMat);
          const hdr = 1.48;
          if (isEnemy) this.colorScratch.setRGB(1.0 * hdr, 0.36 * hdr, 0.26 * hdr);
          else this.colorScratch.setRGB(0.28 * hdr, 0.92 * hdr, 0.84 * hdr);
          this.botGlowMesh.setColorAt(botGlowIdx, this.colorScratch);
          botGlowIdx += 1;
        }
      } else {
        if (unit.kind === 'ship') ships += 1;
        else pureDrones += 1;

        this.droneBodyMesh.setMatrixAt(droneIdx, this.instanceMat);
        if (isEnemy) this.colorScratch.setRGB(1.18, 0.72, 0.68);
        else this.colorScratch.setRGB(1.0, 1.0, 1.0);
        this.droneBodyMesh.setColorAt(droneIdx, this.colorScratch);
        droneIdx += 1;

        if (unit.airborne) {
          this.droneGlowMesh.setMatrixAt(droneGlowIdx, this.instanceMat);
          const hdr = unit.kind === 'ship' ? 1.72 : 1.58;
          if (isEnemy) this.colorScratch.setRGB(1.0 * hdr, 0.36 * hdr, 0.28 * hdr);
          else if (unit.kind === 'ship') this.colorScratch.setRGB(1.0 * hdr, 0.72 * hdr, 0.28 * hdr);
          else this.colorScratch.setRGB(0.26 * hdr, 0.88 * hdr, 1.0 * hdr);
          this.droneGlowMesh.setColorAt(droneGlowIdx, this.colorScratch);
          droneGlowIdx += 1;
        }
      }

      if (unit.cargoColor) {
        const drop = unit.kind === 'bot' ? 0.16 : 0.13;
        const cScale = unitScale * (unit.kind === 'bot' ? 0.92 : 0.72);
        this.cargoPos.copy(this.posNow).addScaledVector(this.orthoUp, -drop * unitScale);
        this.scaleVec.set(cScale, cScale, cScale);
        this.instanceMat.copy(this.basisMat).scale(this.scaleVec);
        this.instanceMat.setPosition(this.cargoPos);
        this.cargoMesh.setMatrixAt(cargoIdx, this.instanceMat);
        this.cargoMesh.setColorAt(cargoIdx, unit.cargoColor);
        cargoIdx += 1;
      }
    }

    this.pureDroneCount = pureDrones;
    this.shipCount = ships;
    this.botCount = botIdx;
    this.cargoCount = cargoIdx;

    const finalize = (mesh: THREE.InstancedMesh, meshCount: number) => {
      mesh.count = meshCount;
      mesh.visible = meshCount > 0;
      if (meshCount > 0) {
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      }
    };
    finalize(this.droneBodyMesh, droneIdx);
    finalize(this.droneGlowMesh, droneGlowIdx);
    finalize(this.botBodyMesh, botIdx);
    finalize(this.botGlowMesh, botGlowIdx);
    finalize(this.cargoMesh, cargoIdx);

    this.group.visible = this.visible && count > 0;
    this.dirty = false;
    this.lastTileSize = tileSize;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.group.visible = visible && this.ordered.length > 0;
  }

  /** 读取指定权威载具当前实例矩阵（供单测核对坐标、朝向、确定性与平滑位移）。 */
  getUnitMatrix(id: string, out = new THREE.Matrix4()): boolean {
    let droneIdx = 0;
    let botIdx = 0;
    for (const unit of this.ordered) {
      if (unit.kind === 'bot') {
        if (unit.id === id) {
          this.botBodyMesh.getMatrixAt(botIdx, out);
          return true;
        }
        botIdx += 1;
      } else {
        if (unit.id === id) {
          this.droneBodyMesh.getMatrixAt(droneIdx, out);
          return true;
        }
        droneIdx += 1;
      }
    }
    return false;
  }

  stats(): { drones: number; ships: number; bots: number; cargo: number; total: number; drawCalls: number } {
    const active = this.visible && this.ordered.length > 0;
    const drawCalls = active
      ? (this.droneBodyMesh.count > 0 ? 1 : 0)
        + (this.droneGlowMesh.count > 0 ? 1 : 0)
        + (this.botBodyMesh.count > 0 ? 1 : 0)
        + (this.botGlowMesh.count > 0 ? 1 : 0)
        + (this.cargoMesh.count > 0 ? 1 : 0)
      : 0;
    return {
      drones: this.pureDroneCount,
      ships: this.shipCount,
      bots: this.botCount,
      cargo: this.cargoCount,
      total: this.ordered.length,
      drawCalls,
    };
  }

  dispose(): void {
    for (const mesh of [this.droneBodyMesh, this.droneGlowMesh, this.botBodyMesh, this.botGlowMesh, this.cargoMesh]) {
      if (!mesh) continue;
      mesh.removeFromParent();
      mesh.dispose();
    }
    this.droneBodyGeometry.dispose();
    this.droneGlowGeometry.dispose();
    this.botBodyGeometry.dispose();
    this.botGlowGeometry.dispose();
    this.cargoGeometry.dispose();
    this.droneBodyMaterial.dispose();
    this.droneGlowMaterial.dispose();
    this.botBodyMaterial.dispose();
    this.botGlowMaterial.dispose();
    this.cargoMaterial.dispose();
    this.byId.clear();
    this.ordered = [];
    this.group.removeFromParent();
  }
}

/** 保持 deterministic 排序工具不依赖外部：对路由/枢纽微调保留 rand 引用。 */
void rand;

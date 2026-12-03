/**
 * 毫秒 0 乐观放置与触感反馈特效层（`OptimisticVfx`）：
 *
 * 彻底消除点击建造后 487ms–1.89s 的视觉空窗期：
 * - `spawnPlacement` / `spawnBatchPlacement`：在点击当下（t=0ms）立即落位 3D 全息投影，
 *   配合 180ms 弹性挤压着陆动画（`scaleY: 1.18 -> 0.92 -> 1.0`）、贴地 HDR 径向冲击波环、
 *   `ParticleSystem` 焊接火花爆发以及按占地质量缩放的 `onTrauma` 镜头微震；
 * - `confirmPlacement`：服务端权威建筑或施工任务到达时无缝接管移除；
 * - `rejectPlacement`：服务端拒绝时播放 340ms 绯红全息故障闪裂消散（拒绝生硬闪消失）；
 * - `spawnDemolish`：拆除下令瞬间播放半透明急速收缩溶解 + 金属碎屑火花爆发；
 * - 严格 `?freeze=1` 安全：冻结模式下跳过瞬态动画/粒子/震动，保持确定性静态画面。
 */

import * as THREE from 'three';

import { surfaceOffset } from '@shared/surface';
import type { TilePoint } from '../../model';
import { BELT_LEVEL_HEIGHT, clampBeltElevation } from '../../logistics-tier';
import { rotationTurns } from '../../logistics-direction';
import { tileFrame, tileNormal } from '../projection';
import { footprintCenterTile } from '../tactical-overlays';
import { HoloMaterials } from './construction-holo';
import { PARTICLE_STYLES, type ParticleSystem } from './particles';
import { clamp01, hash01, VFX_HDR } from './common';

/** 落地弹性挤压动画总时长（秒：180ms）。 */
export const DROP_IN_DURATION_SEC = 0.18;
/** 服务端拒绝时的绯红故障消散时长（秒）。 */
export const FIZZLE_DURATION_SEC = 0.34;
/** 乐观拆除瞬时收缩溶解时长（秒）。 */
export const DEMOLISH_DISSOLVE_SEC = 0.28;
/** 贴地径向冲击波扩散时长（秒）。 */
export const SHOCKWAVE_DURATION_SEC = 0.36;
/** 乐观投影兜底过期时间（秒），防止极端丢包导致幽灵永驻。 */
export const OPTIMISTIC_TTL_SEC = 12.0;

/**
 * 弹性挤压着陆曲线（`scaleY: 1.18 -> 0.92 -> 1.0`, `180ms`），体积守恒同步挤压水平缩放。
 * `frozen=true` 或超时后精确返回 `{ scaleX: 1, scaleY: 1, scaleZ: 1 }`。
 */
export function dropInSquashScale(
  elapsedSec: number,
  frozen = false,
): { scaleX: number; scaleY: number; scaleZ: number } {
  if (frozen || elapsedSec >= DROP_IN_DURATION_SEC) {
    return { scaleX: 1, scaleY: 1, scaleZ: 1 };
  }
  const t = clamp01(elapsedSec / DROP_IN_DURATION_SEC);
  let scaleY: number;
  if (t < 0.36) {
    // 0 -> 0.36：垂直拉伸下砸到最低压缩态 1.18 -> 0.92
    const u = t / 0.36;
    const ease = u * u * (3 - 2 * u);
    scaleY = 1.18 + (0.92 - 1.18) * ease;
  } else if (t < 0.72) {
    // 0.36 -> 0.72：轻快回弹 0.92 -> 1.04
    const u = (t - 0.36) / 0.36;
    const ease = 1 - (1 - u) * (1 - u);
    scaleY = 0.92 + (1.04 - 0.92) * ease;
  } else {
    // 0.72 -> 1.0：精准落定 1.04 -> 1.00
    const u = (t - 0.72) / 0.28;
    const ease = 1 - (1 - u) * (1 - u);
    scaleY = 1.04 + (1.0 - 1.04) * ease;
  }
  const lateral = 1 / Math.sqrt(Math.max(0.5, scaleY));
  return { scaleX: lateral, scaleY, scaleZ: lateral };
}

/** 按建筑占地面积缩放微震动强度（1×1 轻敲 0.025 → 5×5 重型沉落 0.14）。 */
export function traumaForFootprint(width: number, height: number): number {
  const area = Math.max(1, Math.round(width) * Math.round(height));
  if (area <= 1) return 0.025;
  if (area <= 4) return 0.055;
  if (area <= 9) return 0.09;
  return 0.14;
}

/** 服务端拒绝时的确定性绯红故障闪裂状态（无 Math.random）。 */
export function fizzleGlitchState(
  elapsedSec: number,
  seed: number,
): { opacity: number; scaleXZ: number; scaleY: number; glitchOffset: number } {
  const t = clamp01(elapsedSec / FIZZLE_DURATION_SEC);
  const step = Math.floor(elapsedSec * 42);
  const flicker = hash01(seed ^ (step * 2654435761)) > 0.28 ? 1 : 0.32;
  const fade = (1 - t) * (1 - t);
  const glitchOffset = (hash01((seed + 17) ^ (step * 2246822519)) - 0.5) * 0.14 * (1 - t * 0.4);
  return {
    opacity: fade * flicker,
    scaleXZ: 1.0 - t * 0.18,
    scaleY: Math.max(0.25, 1.0 - t * 0.72),
    glitchOffset,
  };
}

export interface OptimisticPlacementSpec {
  id: string;
  buildingType: string;
  tile: TilePoint;
  footprint: { width: number; height: number };
  rotation?: number;
  elevation?: number;
  faceSize: number;
  /** 默认 true；大批量铺带时可隔格关闭以避免过多冲击波叠屏。 */
  emitJuice?: boolean;
}

export interface OptimisticDemolishSpec {
  id: string;
  buildingType: string;
  tile: TilePoint;
  footprint: { width: number; height: number };
  rotation?: number;
  faceSize: number;
}

export interface OptimisticVfxOptions {
  radius: number;
  scale: () => number;
  models: { building(type: string, width: number, depth: number, own: boolean): THREE.Object3D };
  normalOf?: (tile: TilePoint) => THREE.Vector3;
  holo?: HoloMaterials;
  particles?: ParticleSystem;
  frozen?: boolean;
  reducedMotion?: boolean;
  /** 可选镜头微震动回调（按占地质量缩放 trauma 与时长）。 */
  onTrauma?: (amount: number, durationMs: number) => void;
  /** 未确认投影的兜底回收 TTL（秒，默认 12s）。 */
  ttlSeconds?: number;
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}

function hasAnyMesh(root: THREE.Object3D): boolean {
  let found = false;
  root.traverse((obj) => { if (obj instanceof THREE.Mesh) found = true; });
  return found;
}

function makeSorterFallback(): THREE.Group {
  const group = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial();
  const baseA = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.24), mat);
  baseA.position.set(0, 0.09, 0.30);
  const baseB = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.18, 0.24), mat);
  baseB.position.set(0, 0.09, -0.30);
  const bridge = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.10, 0.72), mat);
  bridge.position.set(0, 0.25, 0);
  group.add(baseA, baseB, bridge);
  return group;
}

function makeBoxFallback(width: number, height: number): THREE.Group {
  const group = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial();
  const h = Math.max(0.45, Math.min(width, height) * 0.55);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(width * 0.76, h, height * 0.76), mat);
  mesh.position.y = h * 0.5;
  group.add(mesh);
  return group;
}

function createShockwaveMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color('#42f5d8') },
      uGain: { value: Math.min(VFX_HDR.machinery, 2.05) },
      uProgress: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vPos;
      void main() {
        vPos = position.xy;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uGain;
      uniform float uProgress;
      varying vec2 vPos;
      void main() {
        float r = length(vPos);
        if (r > 1.0) discard;
        float mainRing = exp(-pow((r - 0.91) * 22.0, 2.0));
        float innerRing = exp(-pow((r - 0.64) * 18.0, 2.0)) * 0.48;
        float fade = pow(max(0.0, 1.0 - uProgress), 1.65);
        float energy = (mainRing + innerRing) * fade;
        if (energy <= 0.005) discard;
        vec3 col = mix(uColor, vec3(0.95, 1.0, 1.0), mainRing * 0.45) * uGain * energy * 0.78;
        gl_FragColor = vec4(col, clamp(energy, 0.0, 0.95));
      }
    `,
  });
}

interface PlacementEntry {
  id: string;
  spec: OptimisticPlacementSpec;
  holder: THREE.Group;
  inner: THREE.Group;
  normal: THREE.Vector3;
  baseRadius: number;
  baseScale: number;
  ageSec: number;
  state: 'active' | 'fizzling';
  fizzleElapsed: number;
  fizzleMaterial: THREE.MeshBasicMaterial | null;
  seed: number;
}

interface DemolishEntry {
  holder: THREE.Group;
  inner: THREE.Group;
  material: THREE.MeshBasicMaterial;
  baseScale: number;
  elapsedSec: number;
}

interface ShockwaveEntry {
  mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  material: THREE.ShaderMaterial;
  elapsedSec: number;
  durationSec: number;
  baseSpan: number;
}

const Z_AXIS = new THREE.Vector3(0, 0, 1);
const MAX_SHOCKWAVES = 16;

export class OptimisticVfx {
  readonly group = new THREE.Group();
  private readonly placementGroup = new THREE.Group();
  private readonly demolishGroup = new THREE.Group();
  private readonly shockwaveGroup = new THREE.Group();

  private readonly holo: HoloMaterials;
  private readonly ownsHolo: boolean;
  private readonly placementMaterial: THREE.ShaderMaterial;
  private readonly shockwaveGeom = new THREE.RingGeometry(0.18, 1.0, 44);
  private readonly shockwaves: ShockwaveEntry[] = [];
  private readonly placements = new Map<string, PlacementEntry>();
  private readonly demolishes: DemolishEntry[] = [];

  private readonly radius: number;
  private readonly scale: () => number;
  private readonly models: OptimisticVfxOptions['models'];
  private readonly normalOfFn?: (tile: TilePoint) => THREE.Vector3;
  private readonly particles?: ParticleSystem;
  private readonly onTrauma?: (amount: number, durationMs: number) => void;
  private readonly ttlSeconds: number;
  private frozen: boolean;
  private reducedMotion: boolean;

  constructor(parent: THREE.Object3D, options: OptimisticVfxOptions) {
    this.radius = options.radius;
    this.scale = options.scale;
    this.models = options.models;
    this.normalOfFn = options.normalOf;
    this.particles = options.particles;
    this.onTrauma = options.onTrauma;
    this.ttlSeconds = options.ttlSeconds ?? OPTIMISTIC_TTL_SEC;
    this.frozen = Boolean(options.frozen);
    this.reducedMotion = Boolean(options.reducedMotion);

    this.ownsHolo = !options.holo;
    this.holo = options.holo ?? new HoloMaterials();
    this.placementMaterial = this.holo.get('optimistic-placement', '__optimistic_placement_holo');
    this.placementMaterial.uniforms.uProgress.value = 1.15;
    this.placementMaterial.uniforms.uColor.value.set('#28ecce').multiplyScalar(1.15);
    this.placementMaterial.uniforms.uEdge.value.set('#a8fff4').multiplyScalar(1.38);
    this.placementMaterial.uniforms.uScan.value = 26;

    this.group.name = 'optimistic-vfx';
    this.placementGroup.name = 'optimistic-placements';
    this.demolishGroup.name = 'optimistic-demolishes';
    this.shockwaveGroup.name = 'optimistic-shockwaves';
    this.group.add(this.placementGroup, this.demolishGroup, this.shockwaveGroup);
    parent.add(this.group);
  }

  setFrozen(frozen: boolean): void {
    this.frozen = frozen;
    if (frozen) {
      // 冻结时立即把所有活跃投影定格在完整落定态，并清理瞬态冲击波/拆除残影。
      for (const [id, entry] of [...this.placements.entries()]) {
        if (entry.state === 'fizzling') {
          this.removePlacementEntry(id);
        } else {
          entry.inner.scale.set(1, 1, 1);
          entry.inner.position.set(0, 0, 0);
        }
      }
      this.clearDemolishes();
      for (const wave of this.shockwaves) {
        wave.elapsedSec = wave.durationSec;
        wave.mesh.visible = false;
      }
    }
  }

  private resolveNormal(tile: TilePoint, faceSize: number): THREE.Vector3 {
    return this.normalOfFn ? this.normalOfFn(tile).clone().normalize() : tileNormal(tile, faceSize);
  }

  private computeCenterNormal(origin: TilePoint, footprint: { width: number; height: number }, faceSize: number): THREE.Vector3 {
    if (footprint.width <= 1 && footprint.height <= 1) return this.resolveNormal(origin, faceSize);
    const sum = new THREE.Vector3();
    for (let dy = 0; dy < footprint.height; dy++) {
      for (let dx = 0; dx < footprint.width; dx++) {
        sum.add(this.resolveNormal(surfaceOffset(origin, dx, dy, faceSize), faceSize));
      }
    }
    return sum.normalize();
  }

  private createSilhouette(buildingType: string, width: number, height: number, material: THREE.Material): THREE.Group {
    const raw = this.models.building(buildingType, width * 0.86, height * 0.86, true);
    let clone: THREE.Group;
    if (hasAnyMesh(raw)) {
      clone = raw.clone(true) as THREE.Group;
    } else if (/sorter/.test(buildingType)) {
      clone = makeSorterFallback();
    } else {
      clone = makeBoxFallback(width, height);
    }
    clone.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.material = material;
      obj.castShadow = false;
      obj.receiveShadow = false;
      obj.renderOrder = 20;
      obj.raycast = () => {};
    });
    return clone;
  }

  private buildHolderTransform(
    tile: TilePoint,
    footprint: { width: number; height: number },
    rotation: number | undefined,
    elevation: number,
    faceSize: number,
  ): { holder: THREE.Group; normal: THREE.Vector3; baseRadius: number; tileSize: number } {
    const tileSize = Math.max(this.scale(), 1e-4);
    const centerTile = footprintCenterTile(tile, footprint, faceSize);
    const normal = this.computeCenterNormal(tile, footprint, faceSize);
    const { east } = tileFrame(centerTile, faceSize);
    const tangentEast = east.clone().addScaledVector(normal, -east.dot(normal)).normalize();
    const tangentSouth = new THREE.Vector3().crossVectors(tangentEast, normal).normalize();

    const baseRadius = this.radius + tileSize * (0.025 + elevation * BELT_LEVEL_HEIGHT);
    const holder = new THREE.Group();
    holder.position.copy(normal).multiplyScalar(baseRadius);
    holder.quaternion.setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(tangentEast, normal, tangentSouth),
    );
    holder.rotateY(-(rotationTurns(rotation) * 90 * Math.PI) / 180);
    holder.scale.setScalar(tileSize);
    return { holder, normal, baseRadius, tileSize };
  }

  /**
   * 毫秒 0 立即渲染乐观建筑全息投影，并触发挤压落位、冲击波、焊接火花与镜头微震。
   */
  spawnPlacement(spec: OptimisticPlacementSpec): void {
    if (this.placements.has(spec.id)) {
      this.removePlacementEntry(spec.id);
    }
    const width = Math.max(1, Math.round(spec.footprint.width));
    const height = Math.max(1, Math.round(spec.footprint.height));
    const elevation = clampBeltElevation(spec.elevation ?? 0);

    const { holder, normal, baseRadius, tileSize } = this.buildHolderTransform(
      spec.tile,
      { width, height },
      spec.rotation,
      elevation,
      spec.faceSize,
    );
    const inner = new THREE.Group();
    const clone = this.createSilhouette(spec.buildingType, width, height, this.placementMaterial);
    inner.add(clone);
    holder.add(inner);

    const staticMode = this.frozen || this.reducedMotion;
    const initScale = dropInSquashScale(0, staticMode);
    inner.scale.set(initScale.scaleX, initScale.scaleY, initScale.scaleZ);

    this.placementGroup.add(holder);
    const seed = hashString(spec.id);
    this.placements.set(spec.id, {
      id: spec.id,
      spec,
      holder,
      inner,
      normal,
      baseRadius,
      baseScale: tileSize,
      ageSec: 0,
      state: 'active',
      fizzleElapsed: 0,
      fizzleMaterial: null,
      seed,
    });

    if (!staticMode && spec.emitJuice !== false) {
      const span = Math.max(width, height);
      this.spawnShockwave(normal, '#42f5d8', span, elevation);
      this.emitWeldingSparks(normal, baseRadius, span, seed);
      const trauma = traumaForFootprint(width, height);
      this.onTrauma?.(trauma, 140 + Math.min(width * height, 25) * 6);
    }
  }

  /**
   * 批量乐观落位（传送带拖拽 / 链式建造）：全量 t=0 落位，节流合并微震与火花以防掉帧。
   */
  spawnBatchPlacement(specs: readonly OptimisticPlacementSpec[]): void {
    if (specs.length === 0) return;
    const staticMode = this.frozen || this.reducedMotion;
    let maxArea = 1;
    let maxW = 1;
    let maxH = 1;
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const area = Math.max(1, s.footprint.width * s.footprint.height);
      if (area > maxArea) {
        maxArea = area;
        maxW = s.footprint.width;
        maxH = s.footprint.height;
      }
      // 超过 4 格的批量铺带隔格发冲击波与火花，并禁用单格 trauma（末尾统一触发 1 次）。
      const emitLocalJuice = specs.length <= 4 || i === 0 || i === specs.length - 1 || i % 2 === 0;
      this.spawnPlacement({ ...s, emitJuice: false });
      if (!staticMode && s.emitJuice !== false && emitLocalJuice) {
        const entry = this.placements.get(s.id);
        if (entry) {
          const span = Math.max(s.footprint.width, s.footprint.height);
          this.spawnShockwave(entry.normal, '#42f5d8', span, clampBeltElevation(s.elevation ?? 0));
          this.emitWeldingSparks(entry.normal, entry.baseRadius, span, entry.seed, 5);
        }
      }
    }
    if (!staticMode) {
      const boost = Math.min(1.45, 1 + Math.log2(specs.length) * 0.14);
      this.onTrauma?.(Math.min(0.16, traumaForFootprint(maxW, maxH) * boost), 170);
    }
  }

  /** 服务端权威建筑/施工任务已落地，静默摘除乐观投影。 */
  confirmPlacement(id: string): boolean {
    if (!this.placements.has(id)) return false;
    this.removePlacementEntry(id);
    return true;
  }

  /**
   * 服务端拒绝该乐观建造：触发 340ms 绯红故障闪裂消散 + 红光震波（冻结时直接移除）。
   */
  rejectPlacement(id: string): boolean {
    const entry = this.placements.get(id);
    if (!entry) return false;
    if (this.frozen || this.reducedMotion) {
      this.removePlacementEntry(id);
      return true;
    }
    if (entry.state === 'fizzling') return true;
    entry.state = 'fizzling';
    entry.fizzleElapsed = 0;
    const fizzleMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#ff3348').multiplyScalar(1.6),
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    entry.fizzleMaterial = fizzleMat;
    entry.inner.traverse((obj) => {
      if (obj instanceof THREE.Mesh) obj.material = fizzleMat;
    });
    const span = Math.max(entry.spec.footprint.width, entry.spec.footprint.height);
    this.spawnShockwave(entry.normal, '#ff3348', span * 0.9, clampBeltElevation(entry.spec.elevation ?? 0));
    this.emitRejectSparks(entry.normal, entry.baseRadius, entry.seed);
    return true;
  }

  /**
   * 毫秒 0 乐观拆除：瞬间半透明急速收缩溶解 + 金属碎屑火花爆发（freeze 下静默跳过）。
   */
  spawnDemolish(spec: OptimisticDemolishSpec): void {
    if (this.frozen || this.reducedMotion) return;
    const width = Math.max(1, Math.round(spec.footprint.width));
    const height = Math.max(1, Math.round(spec.footprint.height));
    const { holder, normal, baseRadius, tileSize } = this.buildHolderTransform(
      spec.tile,
      { width, height },
      spec.rotation,
      0,
      spec.faceSize,
    );
    const mat = new THREE.MeshBasicMaterial({
      color: new THREE.Color('#ff7248').multiplyScalar(1.45),
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    const inner = this.createSilhouette(spec.buildingType, width, height, mat);
    holder.add(inner);
    this.demolishGroup.add(holder);
    this.demolishes.push({
      holder,
      inner,
      material: mat,
      baseScale: tileSize,
      elapsedSec: 0,
    });

    const seed = hashString(`demolish:${spec.id}`);
    this.emitDemolishDebris(normal, baseRadius, Math.max(width, height), seed);
    this.onTrauma?.(traumaForFootprint(width, height) * 0.65, 130);
  }

  hasPlacement(id: string): boolean {
    return this.placements.has(id);
  }

  private spawnShockwave(normal: THREE.Vector3, colorHex: string, spanTiles: number, elevation: number): void {
    let entry = this.shockwaves.find((item) => item.elapsedSec >= item.durationSec);
    if (!entry) {
      if (this.shockwaves.length >= MAX_SHOCKWAVES) {
        entry = this.shockwaves.shift()!;
        this.shockwaves.push(entry);
      } else {
        const material = createShockwaveMaterial();
        const mesh = new THREE.Mesh(this.shockwaveGeom, material);
        mesh.renderOrder = 23;
        mesh.raycast = () => {};
        this.shockwaveGroup.add(mesh);
        entry = { mesh, material, elapsedSec: 0, durationSec: SHOCKWAVE_DURATION_SEC, baseSpan: 1 };
        this.shockwaves.push(entry);
      }
    }
    const ts = Math.max(this.scale(), 1e-4);
    entry.material.uniforms.uColor.value.set(colorHex);
    entry.material.uniforms.uProgress.value = 0;
    entry.elapsedSec = 0;
    entry.durationSec = SHOCKWAVE_DURATION_SEC;
    entry.baseSpan = Math.max(1, spanTiles);
    entry.mesh.position.copy(normal).multiplyScalar(this.radius + ts * (0.055 + elevation * BELT_LEVEL_HEIGHT));
    entry.mesh.quaternion.setFromUnitVectors(Z_AXIS, normal);
    entry.mesh.scale.setScalar(ts * entry.baseSpan * 0.45);
    entry.mesh.visible = true;
  }

  private emitWeldingSparks(
    normal: THREE.Vector3,
    baseRadius: number,
    spanTiles: number,
    seed: number,
    overrideCount?: number,
  ): void {
    if (!this.particles) return;
    const pos = normal.clone().multiplyScalar(baseRadius + this.scale() * 0.14);
    const vel = normal.clone().multiplyScalar(1.9 + spanTiles * 0.25);
    const count = overrideCount ?? Math.min(16, 6 + spanTiles * 2);
    this.particles.emit(PARTICLE_STYLES.spark, {
      position: pos,
      normal,
      velocity: vel,
      count,
      life: 0.42,
      scale: 0.85 + spanTiles * 0.1,
      spread: 1.4,
      seed,
      tint: [0.55, 1.0, 0.94],
    });
  }

  private emitRejectSparks(normal: THREE.Vector3, baseRadius: number, seed: number): void {
    if (!this.particles) return;
    const pos = normal.clone().multiplyScalar(baseRadius + this.scale() * 0.22);
    const vel = normal.clone().multiplyScalar(1.5);
    this.particles.emit(PARTICLE_STYLES.spark, {
      position: pos,
      normal,
      velocity: vel,
      count: 8,
      life: 0.32,
      scale: 0.9,
      spread: 1.8,
      seed: seed ^ 0x517cc1b7,
      tint: [1.0, 0.28, 0.34],
    });
  }

  private emitDemolishDebris(normal: THREE.Vector3, baseRadius: number, spanTiles: number, seed: number): void {
    if (!this.particles) return;
    const pos = normal.clone().multiplyScalar(baseRadius + this.scale() * 0.28);
    const vel = normal.clone().multiplyScalar(2.2 + spanTiles * 0.22);
    this.particles.emit(PARTICLE_STYLES.debris, {
      position: pos,
      normal,
      velocity: vel,
      count: Math.min(18, 7 + spanTiles * 3),
      life: 0.52,
      scale: 0.95 + spanTiles * 0.12,
      spread: 1.85,
      seed,
    });
    this.particles.emit(PARTICLE_STYLES.spark, {
      position: pos,
      normal,
      velocity: vel.clone().multiplyScalar(0.85),
      count: Math.min(12, 5 + spanTiles * 2),
      life: 0.36,
      scale: 0.85,
      spread: 1.6,
      seed: seed ^ 0x2f6e2b1,
      tint: [1.0, 0.72, 0.35],
    });
  }

  /** 每帧推进挤压落位、冲击波扩散、故障闪裂与拆除溶解（冻结时零瞬态推进）。 */
  update(dtSeconds: number, timeSeconds: number, frozen = this.frozen): void {
    if (frozen !== this.frozen) this.setFrozen(frozen);
    const dt = this.frozen || this.reducedMotion ? 0 : Math.max(0, dtSeconds);
    if (this.ownsHolo) {
      this.holo.setTime(this.frozen ? 0 : timeSeconds);
    }

    // 1. 乐观放置投影（落位挤压 + TTL 兜底 + 拒绝故障闪裂）
    for (const [id, entry] of [...this.placements.entries()]) {
      if (entry.state === 'active') {
        entry.ageSec += dt;
        const sq = dropInSquashScale(entry.ageSec, this.frozen || this.reducedMotion);
        entry.inner.scale.set(sq.scaleX, sq.scaleY, sq.scaleZ);
        if (!this.frozen && entry.ageSec >= this.ttlSeconds) {
          this.removePlacementEntry(id);
        }
      } else {
        entry.fizzleElapsed += dt;
        if (entry.fizzleElapsed >= FIZZLE_DURATION_SEC || this.frozen) {
          this.removePlacementEntry(id);
        } else {
          const g = fizzleGlitchState(entry.fizzleElapsed, entry.seed);
          entry.inner.scale.set(g.scaleXZ, g.scaleY, g.scaleXZ);
          entry.inner.position.set(g.glitchOffset, 0, -g.glitchOffset * 0.7);
          if (entry.fizzleMaterial) entry.fizzleMaterial.opacity = g.opacity * 0.92;
        }
      }
    }

    // 2. 乐观拆除收缩溶解
    for (let i = this.demolishes.length - 1; i >= 0; i--) {
      const entry = this.demolishes[i];
      entry.elapsedSec += dt;
      const t = clamp01(entry.elapsedSec / DEMOLISH_DISSOLVE_SEC);
      if (t >= 1 || this.frozen) {
        entry.holder.removeFromParent();
        entry.material.dispose();
        this.demolishes.splice(i, 1);
      } else {
        const shrink = 1 - t * 0.85;
        entry.inner.scale.set(shrink, Math.max(0.1, shrink * (1 - t * 0.3)), shrink);
        entry.material.opacity = 0.78 * (1 - t) * (1 - t);
      }
    }

    // 3. 贴地径向冲击波环
    const ts = Math.max(this.scale(), 1e-4);
    for (const wave of this.shockwaves) {
      if (wave.elapsedSec >= wave.durationSec) {
        wave.mesh.visible = false;
        continue;
      }
      wave.elapsedSec += dt;
      const t = clamp01(wave.elapsedSec / wave.durationSec);
      if (t >= 1) {
        wave.mesh.visible = false;
      } else {
        const ease = 1 - (1 - t) * (1 - t);
        wave.mesh.scale.setScalar(ts * wave.baseSpan * (0.45 + ease * 1.25));
        wave.material.uniforms.uProgress.value = t;
      }
    }
  }

  stats(): { placements: number; fizzling: number; demolishing: number; shockwaves: number } {
    let fizzling = 0;
    for (const entry of this.placements.values()) {
      if (entry.state === 'fizzling') fizzling += 1;
    }
    const shockwaves = this.shockwaves.filter((w) => w.mesh.visible && w.elapsedSec < w.durationSec).length;
    return {
      placements: this.placements.size,
      fizzling,
      demolishing: this.demolishes.length,
      shockwaves,
    };
  }

  private removePlacementEntry(id: string): void {
    const entry = this.placements.get(id);
    if (!entry) return;
    entry.holder.removeFromParent();
    entry.fizzleMaterial?.dispose();
    this.placements.delete(id);
  }

  private clearDemolishes(): void {
    for (const entry of this.demolishes) {
      entry.holder.removeFromParent();
      entry.material.dispose();
    }
    this.demolishes.length = 0;
  }

  clear(): void {
    for (const id of [...this.placements.keys()]) this.removePlacementEntry(id);
    this.clearDemolishes();
    for (const wave of this.shockwaves) {
      wave.elapsedSec = wave.durationSec;
      wave.mesh.visible = false;
    }
  }

  dispose(): void {
    this.clear();
    for (const wave of this.shockwaves) {
      wave.mesh.removeFromParent();
      wave.material.dispose();
    }
    this.shockwaves.length = 0;
    this.shockwaveGeom.dispose();
    if (this.ownsHolo) {
      this.holo.dispose();
    } else {
      this.holo.release('__optimistic_placement_holo');
    }
    this.group.removeFromParent();
  }
}

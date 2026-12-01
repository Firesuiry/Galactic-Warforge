import * as THREE from 'three';

import type { TilePoint } from '../model';
import { surfaceOffset } from '@shared/surface';
import type { RangeCircleSpec } from '../range-circles';
import { RANGE_CIRCLE_COLORS } from '../range-circles';
import { normalTile, surfaceTileSize, tileFrame, tileNormal } from './projection';
import { circleLoop } from './surface-ribbon';
import {
  DASH_RING,
  createDashRingMaterial,
  createRadarFillMaterial,
  dashFlowPhase,
  dashedRingGeometry,
  radarSweepAngle,
  radialDiscGeometry,
} from './vfx/range-ring';

/**
 * 3D 行星面的战术叠加层（第 20 轮 R20-B + AAA 全息升级）：
 *
 * - 射程圈：建造 ghost / 选中防御建筑的攻击射程与供电覆盖；HDR 细虚线环 + 全息雷达扫描渐变盘；
 * - 侦测点：双圈声呐脉冲（平滑淡出，消除旧版周期突跳）+ 中心告警菱形 + 垂直战术信标针；
 * - 施工进度：256×32 高清倒角科幻进度条，带进度尖端辉光与微刻度。
 */

export const RANGE_CIRCLE_WIDTH_TILES = DASH_RING.width;
export const RANGE_CIRCLE_OPACITY = 0.55;
export const RANGE_CIRCLE_FILL_OPACITY = DASH_RING.fillEdge;

/** 侦测点圆环配色、脉冲周期（秒）与尺寸（格）。 */
export const DETECTION_COLOR = '#ffa53d';
export const DETECTION_PULSE_SECONDS = 1.6;
export const DETECTION_OPACITY = 0.62;

/** 进度条配色与尺寸（格）。 */
export const CONSTRUCTION_BAR_BG = '#252b33';
export const CONSTRUCTION_BAR_FG = '#7df7b0';
export const CONSTRUCTION_BAR_WIDTH_TILES = 0.8;
export const CONSTRUCTION_BAR_HEIGHT_TILES = 0.08;
/** 进度条离地高度（格）：脚手架立柱 0.65 格 + 顶部留白。 */
export const CONSTRUCTION_BAR_LIFT_TILES = 0.82;

export function rangeCircleAngle(radiusTiles: number, faceSize: number, radius: number): number {
  if (!(radiusTiles > 0) || !(faceSize > 0) || !(radius > 0)) return 0;
  return (radiusTiles * surfaceTileSize(radius, faceSize)) / radius;
}

export function circleQuaternion(tile: TilePoint, faceSize: number): THREE.Quaternion {
  const { normal, east, south } = tileFrame(tile, faceSize);
  const basis = new THREE.Matrix4().makeBasis(east, south.clone().negate(), normal);
  return new THREE.Quaternion().setFromRotationMatrix(basis);
}

export function footprintCenterTile(origin: TilePoint, footprint: { width: number; height: number }, faceSize: number): TilePoint {
  const width = Math.max(1, Math.round(footprint.width)), height = Math.max(1, Math.round(footprint.height));
  const sum = new THREE.Vector3();
  for (let dy = 0; dy < height; dy++) for (let dx = 0; dx < width; dx++) {
    sum.add(tileNormal(surfaceOffset(origin, dx, dy, faceSize), faceSize));
  }
  return normalTile(sum.normalize(), faceSize);
}

export function constructionBarProgress(task: { state: string; remaining_ticks?: number; total_ticks?: number }): number | null {
  if (task.state === 'completed') return 1;
  const total = task.total_ticks, remaining = task.remaining_ticks;
  if (typeof total !== 'number' || typeof remaining !== 'number' || !(total > 0) || !Number.isFinite(remaining)) return null;
  return THREE.MathUtils.clamp(1 - remaining / total, 0, 1);
}

export function detectionPhase(tile: TilePoint): number {
  let hash = 2166136261;
  for (const value of [Math.round(tile.x), Math.round(tile.y)]) {
    hash = (hash ^ (value & 0xffff)) >>> 0;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return (hash % 1000) / 1000;
}

export interface RangeCircleItem {
  key: string;
  center: TilePoint;
  spec: RangeCircleSpec;
}

const CIRCLE_SEGMENTS = 128;

/**
 * 射程圈叠加层。几何按半径缓存；mesh 按 item.key 复用，移动只更新四元数。
 */
export class RangeCircleOverlay {
  readonly group = new THREE.Group();
  private readonly meshes = new Map<string, { holder: THREE.Group; edge: THREE.Mesh; fill: THREE.Mesh; radius: number; kind: RangeCircleSpec['kind']; base?: THREE.Quaternion; normal?: THREE.Vector3 }>();
  private readonly geometries = new Map<string, { edge: THREE.BufferGeometry; fill: THREE.BufferGeometry }>();
  private readonly materials: Record<RangeCircleSpec['kind'], { edge: THREE.MeshBasicMaterial; fill: THREE.ShaderMaterial }>;
  private faceSize = 0;
  private flow = 0;

  constructor(private readonly radius: number) {
    this.group.name = 'range-circles';
    this.materials = {
      combat: {
        edge: createDashRingMaterial(RANGE_CIRCLE_COLORS.combat, RANGE_CIRCLE_OPACITY),
        fill: createRadarFillMaterial(RANGE_CIRCLE_COLORS.combat, RANGE_CIRCLE_FILL_OPACITY, 1),
      },
      power: {
        edge: createDashRingMaterial(RANGE_CIRCLE_COLORS.power, RANGE_CIRCLE_OPACITY),
        fill: createRadarFillMaterial(RANGE_CIRCLE_COLORS.power, RANGE_CIRCLE_FILL_OPACITY, 0.7),
      },
    };
  }

  private geometry(spec: RangeCircleSpec) {
    const key = `${this.faceSize}:${spec.radiusTiles}`;
    let cached = this.geometries.get(key);
    if (cached) return cached;
    const ts = surfaceTileSize(this.radius, this.faceSize);
    const angle = rangeCircleAngle(spec.radiusTiles, this.faceSize, this.radius);
    const center = new THREE.Vector3(0, 0, 1);
    const east = new THREE.Vector3(1, 0, 0);
    const south = new THREE.Vector3(0, -1, 0);
    const loop = circleLoop(center, east, south, angle, CIRCLE_SEGMENTS);
    cached = {
      edge: dashedRingGeometry(center, east, south, angle, this.radius + ts * 0.07, Math.max(ts * RANGE_CIRCLE_WIDTH_TILES / 2, 0.012), spec.radiusTiles),
      fill: radialDiscGeometry(loop, center, this.radius + ts * 0.045, RANGE_CIRCLE_FILL_OPACITY),
    };
    this.geometries.set(key, cached);
    return cached;
  }

  sync(items: RangeCircleItem[], faceSize: number) {
    if (faceSize !== this.faceSize) {
      this.faceSize = faceSize;
      for (const geometry of this.geometries.values()) { geometry.edge.dispose(); geometry.fill.dispose(); }
      this.geometries.clear();
      for (const entry of this.meshes.values()) { entry.holder.removeFromParent(); }
      this.meshes.clear();
    }
    const live = new Set(items.map(item => item.key));
    for (const [key, entry] of this.meshes) {
      if (live.has(key)) continue;
      entry.holder.removeFromParent();
      this.meshes.delete(key);
    }
    for (const item of items) {
      if (!(item.spec.radiusTiles > 0) || !(faceSize > 0)) continue;
      let entry = this.meshes.get(item.key);
      if (entry && (entry.radius !== item.spec.radiusTiles || entry.kind !== item.spec.kind)) {
        entry.holder.removeFromParent();
        this.meshes.delete(item.key);
        entry = undefined;
      }
      if (!entry) {
        const geometry = this.geometry(item.spec);
        const material = this.materials[item.spec.kind];
        const holder = new THREE.Group();
        const fill = new THREE.Mesh(geometry.fill, material.fill);
        const edge = new THREE.Mesh(geometry.edge, material.edge);
        fill.renderOrder = 10; edge.renderOrder = 11;
        holder.add(fill, edge);
        this.group.add(holder);
        entry = { holder, edge, fill, radius: item.spec.radiusTiles, kind: item.spec.kind };
        this.meshes.set(item.key, entry);
      }
      entry.holder.quaternion.copy(circleQuaternion(item.center, faceSize));
      entry.base = entry.holder.quaternion.clone();
      entry.normal = tileNormal(item.center, faceSize);
    }
  }

  /** 虚线流动 + 全息雷达扫描（冻结时由场景传固定相位）。 */
  animate(seconds: number, frozen: boolean): void {
    const phase = dashFlowPhase(seconds, frozen);
    const swing = (phase - 0.5) * 0.09;
    this.flow = swing;
    const sweep = radarSweepAngle(seconds, frozen);
    this.materials.combat.fill.uniforms.uSweepAngle.value = sweep;
    this.materials.power.fill.uniforms.uSweepAngle.value = sweep * 0.7;
    for (const entry of this.meshes.values()) {
      if (!entry.base) continue;
      entry.holder.quaternion.setFromAxisAngle(entry.normal!, this.flow).multiply(entry.base);
    }
  }

  dispose() {
    for (const entry of this.meshes.values()) entry.holder.removeFromParent();
    this.meshes.clear();
    for (const geometry of this.geometries.values()) { geometry.edge.dispose(); geometry.fill.dispose(); }
    this.geometries.clear();
    this.materials.combat.edge.dispose(); this.materials.combat.fill.dispose();
    this.materials.power.edge.dispose(); this.materials.power.fill.dispose();
    this.group.removeFromParent();
  }
}

/** 侦测声呐脉冲着色器：双圈扩散 + 中心高亮威胁菱形 + 周期末尾平滑淡出至 0（无突跳）。 */
function createDetectionMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color(DETECTION_COLOR).multiplyScalar(1.6) },
      uOpacity: { value: DETECTION_OPACITY },
      uPhase: { value: 0.45 },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv * 2.0 - 1.0;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      uniform float uPhase;
      varying vec2 vUv;
      void main() {
        float r = length(vUv);
        if (r > 1.0) discard;
        // 主声呐扩散圈 + 半周期延迟副圈，双圈均平滑淡出至 0。
        float p1 = uPhase;
        float p2 = fract(uPhase + 0.5);
        float r1 = mix(0.24, 0.96, p1);
        float r2 = mix(0.24, 0.96, p2);
        float ring1 = exp(-pow((r - r1) * 18.0, 2.0)) * pow(1.0 - p1, 1.55);
        float ring2 = exp(-pow((r - r2) * 18.0, 2.0)) * pow(1.0 - p2, 1.55) * 0.65;
        // 中心静态告警菱形（曼哈顿距离）。
        float diamond = 1.0 - smoothstep(0.14, 0.21, abs(vUv.x) + abs(vUv.y));
        float energy = (ring1 + ring2 + diamond * 0.9) * uOpacity;
        if (energy <= 0.004) discard;
        vec3 col = mix(uColor, vec3(1.0, 0.96, 0.85), clamp(diamond * 0.65 + ring1 * 0.3, 0.0, 1.0));
        gl_FragColor = vec4(col, clamp(energy, 0.0, 1.0));
      }
    `,
  });
}

/**
 * 侦测点叠加层：双圈平滑淡出橙色声呐脉冲 + 垂直战术警示细针；冻结/减弱动效时静止。
 */
export class DetectionOverlay {
  readonly group = new THREE.Group();
  private readonly geometry = new THREE.PlaneGeometry(1, 1);
  private readonly pinGeometry = (() => {
    const geom = new THREE.PlaneGeometry(0.055, 0.52);
    geom.translate(0, 0.26, 0);
    return geom;
  })();
  private readonly pinMaterial = new THREE.MeshBasicMaterial({
    color: new THREE.Color(DETECTION_COLOR).multiplyScalar(1.45),
    transparent: true, opacity: 0.72, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
  });
  private readonly entries = new Map<string, { holder: THREE.Group; mesh: THREE.Mesh; material: THREE.ShaderMaterial; pinA: THREE.Mesh; pinB: THREE.Mesh; phase: number }>();
  private tileSize = 1;

  constructor(private readonly radius: number) {
    this.group.name = 'detection-marks';
  }

  sync(positions: TilePoint[], faceSize: number) {
    this.tileSize = surfaceTileSize(this.radius, faceSize);
    const live = new Set<string>();
    for (const position of positions) {
      const tile = { x: Math.round(position.x), y: Math.round(position.y) };
      const key = `${tile.x}:${tile.y}`;
      if (live.has(key)) continue;
      live.add(key);
      let entry = this.entries.get(key);
      if (!entry) {
        const holder = new THREE.Group();
        const material = createDetectionMaterial();
        const mesh = new THREE.Mesh(this.geometry, material);
        mesh.rotation.x = -Math.PI / 2;
        mesh.renderOrder = 12;
        const pinA = new THREE.Mesh(this.pinGeometry, this.pinMaterial);
        const pinB = new THREE.Mesh(this.pinGeometry, this.pinMaterial);
        pinB.rotation.y = Math.PI / 2;
        pinA.renderOrder = 12;
        pinB.renderOrder = 12;
        holder.add(mesh, pinA, pinB);
        const { normal, east, south } = tileFrame(tile, faceSize);
        holder.position.copy(normal).multiplyScalar(this.radius + this.tileSize * 0.055);
        holder.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, normal, south));
        this.group.add(holder);
        entry = { holder, mesh, material, pinA, pinB, phase: detectionPhase(tile) };
        this.entries.set(key, entry);
      }
      entry.mesh.scale.setScalar(this.tileSize * 1.15);
      entry.pinA.scale.setScalar(this.tileSize);
      entry.pinB.scale.setScalar(this.tileSize);
    }
    for (const [key, entry] of this.entries) {
      if (live.has(key)) continue;
      entry.holder.removeFromParent();
      entry.material.dispose();
      this.entries.delete(key);
    }
  }

  /** 声呐脉冲：按 `DETECTION_PULSE_SECONDS` 周期平滑向外扩散并淡出；暂停时固定在中间态。 */
  animate(seconds: number, paused: boolean) {
    for (const entry of this.entries.values()) {
      const phase = paused ? 0.45 : ((seconds / DETECTION_PULSE_SECONDS) + entry.phase) % 1;
      entry.material.uniforms.uPhase.value = phase;
    }
  }

  dispose() {
    for (const entry of this.entries.values()) {
      entry.holder.removeFromParent();
      entry.material.dispose();
    }
    this.entries.clear();
    this.geometry.dispose();
    this.pinGeometry.dispose();
    this.pinMaterial.dispose();
    this.group.removeFromParent();
  }
}

export interface ConstructionProgressItem {
  id: string;
  tile: TilePoint;
  progress: number | null;
}

/**
 * 施工进度条：脚手架上方朝相机的 256×32 高清科幻进度条 Sprite，宽 0.8 格、高 0.08 格。
 */
export class ConstructionProgressOverlay {
  readonly group = new THREE.Group();
  private readonly entries = new Map<string, { sprite: THREE.Sprite; canvas: HTMLCanvasElement; texture: THREE.CanvasTexture; drawn: number }>();

  constructor(private readonly radius: number) {
    this.group.name = 'construction-progress';
  }

  private draw(canvas: HTMLCanvasElement, progress: number) {
    const context = canvas.getContext('2d');
    if (!context) return;
    const { width, height } = canvas;
    context.clearRect(0, 0, width, height);
    // 暗黑全息底槽 + 极细外框。
    context.fillStyle = CONSTRUCTION_BAR_BG;
    context.globalAlpha = 0.92;
    context.fillRect(1, 3, width - 2, height - 6);
    context.globalAlpha = 1;
    context.strokeStyle = 'rgba(125, 247, 176, 0.35)';
    context.lineWidth = 2;
    context.strokeRect(1, 3, width - 2, height - 6);

    const fillW = Math.max(0, Math.round((width - 8) * progress));
    if (fillW > 0) {
      if (typeof context.createLinearGradient === 'function') {
        const grad = context.createLinearGradient(4, 0, Math.max(8, 4 + fillW), 0);
        grad.addColorStop(0, '#36c98e');
        grad.addColorStop(0.85, CONSTRUCTION_BAR_FG);
        grad.addColorStop(1, '#e6fff2');
        context.fillStyle = grad;
      } else {
        context.fillStyle = CONSTRUCTION_BAR_FG;
      }
      context.fillRect(4, 6, fillW, height - 12);
      // 进度前沿高光尖端。
      context.fillStyle = '#ffffff';
      context.fillRect(Math.max(4, 4 + fillW - 3), 5, 3, height - 10);
    }
    // 细微 25% 刻度线。
    context.fillStyle = 'rgba(10, 16, 22, 0.45)';
    for (const frac of [0.25, 0.5, 0.75]) {
      context.fillRect(Math.round(4 + (width - 8) * frac), 6, 2, height - 12);
    }
  }

  sync(items: ConstructionProgressItem[], faceSize: number) {
    const ts = surfaceTileSize(this.radius, faceSize);
    const live = new Set<string>();
    for (const item of items) {
      if (item.progress === null) continue;
      live.add(item.id);
      let entry = this.entries.get(item.id);
      if (!entry) {
        const canvas = document.createElement('canvas');
        canvas.width = 256; canvas.height = 32;
        const texture = new THREE.CanvasTexture(canvas);
        texture.colorSpace = THREE.SRGBColorSpace;
        const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, toneMapped: false });
        const sprite = new THREE.Sprite(material);
        sprite.renderOrder = 22;
        this.group.add(sprite);
        entry = { sprite, canvas, texture, drawn: -1 };
        this.entries.set(item.id, entry);
      }
      const drawn = Math.round(item.progress * 64) / 64;
      if (drawn !== entry.drawn) {
        this.draw(entry.canvas, drawn);
        entry.texture.needsUpdate = true;
        entry.drawn = drawn;
      }
      entry.sprite.scale.set(ts * CONSTRUCTION_BAR_WIDTH_TILES, ts * CONSTRUCTION_BAR_HEIGHT_TILES, 1);
      const normal = tileNormal(item.tile, faceSize);
      entry.sprite.position.copy(normal).multiplyScalar(this.radius + ts * CONSTRUCTION_BAR_LIFT_TILES);
    }
    for (const [id, entry] of this.entries) {
      if (live.has(id)) continue;
      entry.sprite.removeFromParent();
      entry.texture.dispose();
      entry.sprite.material.dispose();
      this.entries.delete(id);
    }
  }

  dispose() {
    for (const entry of this.entries.values()) {
      entry.sprite.removeFromParent();
      entry.texture.dispose();
      entry.sprite.material.dispose();
    }
    this.entries.clear();
    this.group.removeFromParent();
  }
}

/**
 * 3A 画质 vfx 层总入口：把粒子、战斗视觉、工业氛围、垂链高压电网、巡航物流无人机、
 * 施工全息、选中反馈、镜头震动组合成一个场景可调用的模块。
 *
 * 场景侧的接入面（只在这里，不散落）：
 * - 构造：`new VfxLayer(world, { radius, scale, quality, frozen, reducedMotion })`
 * - 数据：`setActivity(sources)`、`syncPowerGrid(links, faceSize)`、`syncLogisticsHubs(hubs, faceSize)`、`syncConstruction(tasks)`
 * - 事件：`combatEvent(event, resolve)`、`emitSorterFlashes(flashes, count, focusNormal, altitude)`
 * - 每帧：`update(dt, cameraHeight, faceSize, focusNormal?)`（帧末自动合并粒子 GPU 上传）
 * - 销毁：`dispose()`
 *
 * 冻结（`?freeze=1`）下时间固定为 `FROZEN_TIME`，所有粒子/脉冲/无人机/扫描线停在固定相位。
 */

import * as THREE from 'three';

import type { BattleEvent } from '@/engine/battle-events';
import type { PlanetRenderQuality } from '../render-quality';
import { CameraShake, shakeFromExplosion } from '../camera-shake';
import { collectActivity, type ActivitySource } from '../industrial-activity';
import type { PlanetThreeData } from '../../planet-three-scene';
import { getBuildingFootprint } from '../../model';
import { VFX_QUALITY, type VfxQualitySettings } from './common';
import { PARTICLE_STYLES, ParticleSystem } from './particles';
import { CombatVfx } from './combat-vfx';
import { combatVfxFromEvent, type CombatPointLike } from './combat-vfx-specs';
import { IndustryEmitters, registerBuildingType } from './emitters';
import { ConstructionFlash, ConstructionHolo, HoloMaterials, type HoloTask } from './construction-holo';
import { SelectionOverlay, type MarqueeCandidate, type SelectionItem } from './selection';
import { SupplyAuraLayer, type SupplyAuraItem } from './supply-aura';
import {
  InstancedLogisticsUnits,
  LogisticsDroneSwarm,
  PowerGridCatenary,
  type AuthoritativeLogisticsUnitInput,
  type LogisticsHubNode,
  type PowerGridLinkInput,
} from './factory-vfx';
import { ensureAtlas } from './atlas';

/** 冻结下的固定时间（秒）：所有动画停在这个相位。 */
export const FROZEN_TIME = 1.35;

/** 分拣器电磁夹抓放瞬间微闪输入（兼容数组元组或 THREE.Vector3，零分配消费）。 */
export interface SorterFlashInput {
  position: readonly [number, number, number] | THREE.Vector3;
  normal: readonly [number, number, number] | THREE.Vector3;
  tier?: 1 | 2 | 3;
}

export interface VfxLayerOptions {
  radius: number;
  scale: () => number;
  /** 建筑模型工厂（`IndustrialModels`，与实物共享几何）。 */
  models: { building(type: string, width: number, depth: number, own: boolean): THREE.Object3D };
  /** 建筑**占地**（格）：模型按占地归一化，发射口高度要按同一份占地算（1×1 与 3×3 模型高度差 3 倍）。 */
  footprintOf?: (buildingId: string) => { width: number; height: number } | undefined;
  /** 格 → 世界组局部单位法线。 */
  normalOf: (tile: { x: number; y: number }) => THREE.Vector3;
  quality: PlanetRenderQuality;
  frozen: boolean;
  reducedMotion: boolean;
  /** 爆炸震动的门控（freeze / reduced-motion 时由场景传 false）。 */
  shakeEnabled?: () => boolean;
}

const _flashPos = new THREE.Vector3();
const _flashNorm = new THREE.Vector3();
const _flashVel = new THREE.Vector3();

const SORTER_TIER_TINTS: Record<1 | 2 | 3, [number, number, number]> = {
  1: [1.0, 0.78, 0.36], // Mk.I 暖琥珀
  2: [0.38, 0.94, 1.0], // Mk.II 工业青
  3: [0.64, 0.80, 1.0], // Mk.III 钴蓝金白
};

export class VfxLayer {
  readonly particles: ParticleSystem;
  readonly combat: CombatVfx;
  readonly shake: CameraShake;
  readonly holo = new HoloMaterials();
  readonly constructionFlash: ConstructionFlash;
  readonly construction: ConstructionHolo;
  readonly selection: SelectionOverlay;
  readonly auras: SupplyAuraLayer;
  readonly powerGrid: PowerGridCatenary;
  readonly drones: LogisticsDroneSwarm;
  readonly logisticsUnits: InstancedLogisticsUnits;
  private readonly emitters: IndustryEmitters;
  private readonly settings: VfxQualitySettings;
  private readonly radius: number;
  private readonly scale: () => number;
  private readonly frozen: boolean;
  private readonly reducedMotion: boolean;
  private sources: ActivitySource[] = [];
  private time = 0;
  private flashSeed = 1;
  /** 冻结相位（夹具可覆盖；每帧 update 都用它，避免被 animate 循环重置）。 */
  private frozenPhase = FROZEN_TIME;
  /** 上一帧的相机高度（夹具推进短命对象时沿用，避免淡出距离跳变）。 */
  private lastCameraHeight = 1;

  constructor(parent: THREE.Object3D, options: VfxLayerOptions) {
    this.settings = VFX_QUALITY[options.quality];
    this.radius = options.radius;
    this.scale = options.scale;
    this.frozen = options.frozen;
    this.reducedMotion = options.reducedMotion;
    ensureAtlas();
    this.particles = new ParticleSystem(parent, this.settings, this.frozen);
    this.combat = new CombatVfx(parent, this.particles, this.settings.dynamicLights, options.scale, this.settings.decals);
    this.shake = new CameraShake(options.shakeEnabled ?? (() => !options.frozen && !options.reducedMotion));
    this.emitters = new IndustryEmitters(this.particles, this.settings, options.scale, options.radius, options.normalOf, options.footprintOf);
    this.constructionFlash = new ConstructionFlash(parent, options.radius, options.scale);
    this.construction = new ConstructionHolo(parent, options.models, this.holo, options.radius, options.scale, this.constructionFlash, options.normalOf);
    this.selection = new SelectionOverlay(parent, options.radius, options.scale);
    this.auras = new SupplyAuraLayer(options.radius);
    parent.add(this.auras.group);
    this.powerGrid = new PowerGridCatenary(parent, options.radius, options.scale, options.normalOf);
    this.powerGrid.setFrozen(this.frozen || this.reducedMotion);
    this.drones = new LogisticsDroneSwarm(parent, options.radius, options.scale, this.settings.maxDrones, options.normalOf);
    this.logisticsUnits = new InstancedLogisticsUnits(parent, options.radius, options.scale);
  }

  /** 补给光环（运行/停机语义不变，画法换成细虚线 + 极淡渐变）。 */
  syncAuras(items: readonly SupplyAuraItem[], faceSize: number): void {
    this.auras.sync(items, faceSize);
  }

  /** 选中/悬停反馈（括号 / 细环 / 方向三角）。 */
  syncSelection(items: readonly SelectionItem[], faceSize: number, now: number): void {
    this.selection.sync(items, faceSize, now);
  }

  /** 每帧零分配贴合移动单位的实时球面位置与朝向。 */
  updateSelectedUnitPose(unitId: string, normal: THREE.Vector3, baseQuaternion?: THREE.Quaternion): void {
    this.selection.updateUnitPose(unitId, normal, baseQuaternion);
  }

  /** 实时框选候选高亮（Shift+拖拽框选期间实时标记待选单位/建筑）。 */
  syncMarqueeHighlights(candidates: readonly MarqueeCandidate[], faceSize: number): void {
    this.selection.setMarqueeHighlights(candidates, faceSize);
  }

  clearMarqueeHighlights(): void {
    this.selection.clearMarqueeHighlights();
  }

  /** 施工全息（目标模型 + 按进度溶解）。 */
  syncConstruction(tasks: readonly HoloTask[], faceSize: number): void {
    this.construction.sync(tasks, faceSize);
  }

  /** 批量高压垂链电网（替代旧 150–300+ 条 `THREE.Line`）。 */
  syncPowerGrid(links: readonly PowerGridLinkInput[], faceSize: number): void {
    this.powerGrid.sync(links, faceSize, { frozen: this.frozen || this.reducedMotion });
  }

  /** 电力图层可见性联动。 */
  setPowerGridVisible(visible: boolean): void {
    this.powerGrid.setVisible(visible);
  }

  /** 巡航物流无人机群枢纽同步（≥2 座活跃枢纽时自动起飞高空航廊）。 */
  syncLogisticsHubs(hubs: readonly LogisticsHubNode[], faceSize: number): void {
    this.drones.syncHubs(hubs, faceSize);
  }

  /** 同步权威运行态物流载具（运输无人机 / 运输船 / 配送小机，≤5 次 InstancedMesh 绘制调用）。 */
  syncLogisticsUnits(units: readonly AuthoritativeLogisticsUnitInput[]): void {
    this.logisticsUnits.sync(units, this.frozen || this.reducedMotion);
  }

  /** 当前是否存在由 `LogisticsDroneSwarm` 驱动的高空巡航航廊。 */
  hasActiveLogisticsSwarm(): boolean {
    return this.drones.stats().routes > 0;
  }

  /** 物流图层可见性联动（同时控制高空航廊无人机群与权威物流载具实例）。 */
  setLogisticsDronesVisible(visible: boolean): void {
    this.drones.setVisible(visible);
    this.logisticsUnits.setVisible(visible);
  }

  /** 同步行星风向与烟柱漂移速率（与 `clouds.ts` 的 `PLANETARY_WIND` 一致）。 */
  setWind(direction: readonly [number, number, number], speedTilesPerSec: number): void {
    this.particles.setWind(direction, speedTilesPerSec);
  }

  /**
   * 消费来自 `SorterRigs` 的分拣器抓放脉冲，发射紧致电磁夹微闪（带距离 LOD 限流）。
   * 冻结或减弱动效下不发射（保持时间纯函数确定性）。
   */
  emitSorterFlashes(
    flashes: readonly SorterFlashInput[],
    count = flashes.length,
    focusNormal?: THREE.Vector3,
    altitude = this.lastCameraHeight,
  ): number {
    if (this.frozen || this.reducedMotion || !this.settings.industry || count <= 0) return 0;
    const tileSize = Math.max(1e-4, this.scale());
    // 高空全景下分拣器微闪小于半像素，自动静默省预算。
    if (altitude > tileSize * 46) return 0;
    const maxAngle = Math.min(0.65, (altitude / this.radius) * 1.9 + 0.08);
    const minDot = Math.cos(maxAngle);
    const maxPerFrame = Math.min(count, 24);
    let emitted = 0;

    for (let i = 0; i < count && emitted < maxPerFrame; i++) {
      const flash = flashes[i];
      if (!flash) continue;
      if (Array.isArray(flash.position)) {
        _flashPos.set(flash.position[0], flash.position[1], flash.position[2]);
      } else {
        _flashPos.copy(flash.position as THREE.Vector3);
      }
      if (Array.isArray(flash.normal)) {
        _flashNorm.set(flash.normal[0], flash.normal[1], flash.normal[2]).normalize();
      } else {
        _flashNorm.copy(flash.normal as THREE.Vector3).normalize();
      }
      if (focusNormal && _flashNorm.dot(focusNormal) < minDot) continue;

      const tier: 1 | 2 | 3 = flash.tier === 3 ? 3 : flash.tier === 2 ? 2 : 1;
      _flashVel.copy(_flashNorm).multiplyScalar(0.95);
      const written = this.particles.emit(PARTICLE_STYLES.clamp, {
        position: _flashPos,
        normal: _flashNorm,
        velocity: _flashVel,
        count: 2,
        life: 0.22,
        scale: 0.9,
        spread: 0.55,
        seed: (this.flashSeed = (this.flashSeed + 1013) | 0),
        tint: SORTER_TIER_TINTS[tier],
      });
      if (written > 0) emitted += 1;
    }
    return emitted;
  }

  get qualitySettings(): VfxQualitySettings { return this.settings; }

  /**
   * 权威活动源（`collectActivity` 的输出）：工业氛围只认这里的 active 标记。
   * `enabled` 是场景当前的图层开关（建筑层关掉时不冒烟）。
   */
  setActivity(data: PlanetThreeData, enabled: { buildings?: boolean; power?: boolean } = {}): ActivitySource[] {
    for (const building of Object.values(data.planet.buildings ?? {})) registerBuildingType(building.id, building.type, getBuildingFootprint(building));
    this.sources = collectActivity(data).filter((source) => {
      if (source.kind === 'energy') return enabled.power !== false;
      if (source.kind === 'cargo' || source.kind === 'flight') return false;
      return enabled.buildings !== false;
    });
    return this.sources;
  }

  /** 直接喂活动源（切档重建后恢复用：场景已按图层过滤过一遍）。 */
  setSources(sources: ActivitySource[]): void {
    this.sources = sources;
  }

  /** 战斗事件 → 视觉（保持 `specsFromCombatEvent` 的事件口径）。 */
  combatEvent(event: BattleEvent, resolve: (id: string | undefined | null) => CombatPointLike | null, center: THREE.Vector3): void {
    const specs = combatVfxFromEvent(event, resolve);
    // 冻结（`?freeze=1` / 截图夹具）下战斗事件不演出：画面必须是时间的纯函数，
    // 否则每来一条事件就多一批永久存在的粒子（实测冻结夹具里粒子池被灌满）。
    if (this.frozen || this.reducedMotion) return;
    this.combat.spawn(specs);
    // 爆炸按距画面中心的距离与规模触发震动。
    for (const wave of specs.shockwaves) {
      const point = new THREE.Vector3(wave.at.x, wave.at.y, wave.at.z);
      const distance = point.distanceTo(center);
      const strength = shakeFromExplosion(wave.size, distance, 26);
      if (strength > 0.02) this.shake.add(strength, 320 + wave.size * 90);
    }
  }

  /** 世界尺度：粒子尺寸（格）→ 屏幕像素的换算系数。 */
  setWorldScale(pixelScale: number, tileSize: number): void {
    this.particles.setWorldScale(pixelScale, tileSize);
    // 曳光的远景像素下限用同一换算系数。
    this.combat.setPixelScale(pixelScale);
  }

  /** 相机（曳光 billboard 用）；场景在构造后与 resize 时各调一次即可。 */
  setCamera(camera: THREE.Camera): void {
    this.combat.setCamera(camera);
  }

  /** 每帧推进（`dt` 秒；冻结时内部固定时间；帧末合并提交粒子 GPU 缓冲）。 */
  update(dt: number, cameraHeight: number, faceSize: number, focusNormal?: THREE.Vector3): void {
    if (this.frozen) {
      this.time = this.frozenPhase;
    } else if (!this.reducedMotion) {
      this.time += Math.max(0, dt);
    }
    this.lastCameraHeight = cameraHeight;
    this.combat.update(this.frozen ? 0 : dt, this.time, cameraHeight);
    this.shake.update(dt);
    this.holo.setTime(this.time);
    this.constructionFlash.update(this.frozen ? 0 : dt);
    this.selection.animate(this.time, this.frozen);
    this.auras.animate(this.time, this.frozen);
    this.powerGrid.update(this.time, this.frozen || this.reducedMotion);
    this.drones.update(this.time);
    this.logisticsUnits.update(this.frozen ? 0 : dt, this.time, this.frozen || this.reducedMotion);
    const lod = focusNormal ? { focusNormal, altitude: cameraHeight } : undefined;
    this.emitters.update(this.sources, dt, this.time, faceSize, this.frozen, lod);
    // 帧末合并上传：把本帧所有战斗/工业/分拣火花写入合并为至多 1 次 BufferAttribute needsUpdate。
    this.particles.flush();
  }

  /**
   * 夹具定格：把**短命对象**（曳光/焦痕/冲击波/点光源）推进指定秒数。
   * 冻结时 `update()` 的 dt 恒为 0（画面必须是时间的纯函数），只有夹具需要把它们
   * 停在「爆发后 N 秒」的样子。
   */
  advanceTimed(dt: number): void {
    this.combat.update(Math.max(0, dt), this.time, this.lastCameraHeight);
    this.particles.flush();
  }

  /**
   * 夹具定格：把 VFX 时钟拨到指定相位（冻结截图用；真机不调用）。
   * 粒子/曳光/冲击波/电网脉冲/无人机都按 `uTime` 解析求值，拨时钟后立刻处于该相位。
   */
  setFrozenPhase(seconds: number): void {
    this.frozenPhase = seconds;
    this.time = seconds;
    this.particles.setTime(seconds);
    this.combat.setTime(seconds);
    this.holo.setTime(seconds);
    this.powerGrid.update(seconds, true);
    this.drones.update(seconds);
    this.logisticsUnits.update(0, seconds, true);
  }

  /** 当前时间（秒，冻结下固定）。 */
  get currentTime(): number { return this.time; }

  /** 诊断：粒子 / 战斗 / 电网 / 巡航无人机 / 权威物流载具完整遥测。 */
  stats() {
    const power = this.powerGrid.stats();
    const droneStats = this.drones.stats();
    const unitStats = this.logisticsUnits.stats();
    return {
      time: this.time,
      particles: this.particles.counts(),
      combat: this.combat.counts(),
      emitters: this.emitters.activeEmitters,
      emitterLod: this.emitters.lodStats(),
      sources: this.sources.length,
      powerLinks: power.powerLinks,
      powerCrownNodes: power.crownNodes,
      powerDrawCalls: power.drawCalls,
      drones: droneStats.drones,
      droneDrawCalls: droneStats.drawCalls,
      logisticsUnits: unitStats,
      debug: this.particles.debugInfo(),
    };
  }

  /** 诊断：活动源集合（切档重建后核对用）。 */
  get activitySources(): readonly ActivitySource[] { return this.sources; }

  dispose(): void {
    this.combat.dispose();
    this.particles.dispose();
    this.powerGrid.dispose();
    this.drones.dispose();
    this.logisticsUnits.dispose();
    this.constructionFlash.dispose();
    this.construction.dispose();
    this.selection.dispose();
    this.auras.dispose();
    this.holo.dispose();
    this.shake.clear();
  }
}

export type { AuthoritativeLogisticsUnitInput, PowerGridLinkInput, LogisticsHubNode } from './factory-vfx';

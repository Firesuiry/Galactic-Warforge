/**
 * 工业氛围发射器（Round 2 巨型工厂升级：距离/视锥分级 LOD + 轮转公平调度 + 均衡冻结预发射 + 顺风烟柱）。
 *
 * 数据 → 发射（信息诚实 §2.1）：设备暂停 / 缺电 / 矿点枯竭时对应活动源根本不存在，
 * 这里也就不会发射；不存在「为了好看凭空冒烟」的路径。
 *
 * 每种建筑有一个**局部坐标发射点表**（类型 → 发射口位置，单位 = 格，+Y 为表面法线方向，
 * +Z 为建筑正面）。表里没有的类型按占地中心顶部发射。
 */

import * as THREE from 'three';

import type { ActivitySource } from '../industrial-activity';
import { buildingVerticalScale, getBuildingAnchors } from '../industrial-models';
import { tileFrame, tileNormal } from '../projection';
import { footprintCenterTile } from '../tactical-overlays';
import { rand, type VfxQualitySettings } from './common';
import { MAX_BURSTS_PER_FRAME, PARTICLE_STYLES, type ParticleBurst, type ParticleStyle, type ParticleSystem } from './particles';

/**
 * 局部发射口：x/z 为格内偏移（格），y 为离地高度（**格**，按建筑占地缩放）。
 *
 * 建筑模型按占地归一化（`industrial.building(type, w*0.86, d*0.86)`）：3×3 的熔炉
 * 模型顶面约 1.6 格、1×1 的火电约 0.9 格。表里的高度以「1×1 占地」为基准写，
 * 实际乘占地系数（`footprintScale`），否则 3×3 的炉口会埋进模型、1×1 的烟囱口会飘在半空。
 */
export interface EmitterOffset { x: number; y: number; z: number }

/** 距离分级 LOD 上下文（相机聚焦法线与高度，供大规模巨型工厂按距衰减、避免池饱和）。 */
export interface EmitterLodContext {
  /** 当前镜头中心对应的星球局部单位法线（world 组局部空间）。 */
  focusNormal: THREE.Vector3;
  /** 相机离地高度（世界单位）。 */
  altitude: number;
}

/** 类型 → 发射口偏移表（按 `collectActivity` 的 kind 分组）。 */
export const EMITTER_OFFSETS: Record<string, EmitterOffset> = {
  // 熔炉：烟囱与炉口（紧致余烬 + 顺风烟柱）。
  arc_smelter: { x: 0, y: 0.88, z: 0 },
  plane_smelter: { x: 0, y: 0.86, z: 0 },
  negentropy_smelter: { x: 0, y: 0.90, z: 0 },
  smelter: { x: 0, y: 0.85, z: 0 },
  // 发电：高烟囱 / 冷却口。
  thermal_power_plant: { x: 0.12, y: 1.02, z: -0.1 },
  mini_fusion_power_plant: { x: 0, y: 0.92, z: -0.08 },
  geothermal_power_station: { x: 0.05, y: 0.95, z: 0 },
  artificial_star: { x: 0, y: 1.15, z: 0 },
  // 化工 / 炼油：塔顶蒸汽与火炬塔。
  chemical_plant: { x: 0, y: 0.96, z: 0 },
  quantum_chemical_plant: { x: 0, y: 0.98, z: 0 },
  oil_refinery: { x: 0.1, y: 1.05, z: -0.05 },
  fractionator: { x: 0, y: 0.95, z: 0 },
  // 采矿机 / 抽油机：钻头与开采口扬尘。
  mining_machine: { x: 0, y: 0.42, z: 0.12 },
  advanced_mining_machine: { x: 0, y: 0.48, z: 0.08 },
  oil_extractor: { x: 0, y: 0.55, z: 0.05 },
  water_pump: { x: 0, y: 0.45, z: 0 },
  // 装配台：开放工位焊接弧光。
  assembling_machine_mk1: { x: 0.16, y: 0.82, z: 0.16 },
  assembling_machine_mk2: { x: 0.16, y: 0.84, z: 0.16 },
  assembling_machine_mk3: { x: 0.16, y: 0.86, z: 0.16 },
  recomposing_assembler: { x: 0.14, y: 0.90, z: 0.14 },
  // 研究站：全息塔顶冠（`research_station` 是旧目录 id，保留兜底）。
  matrix_lab: { x: 0, y: 1.02, z: 0 },
  self_evolution_lab: { x: 0, y: 1.08, z: 0 },
  research_station: { x: 0, y: 0.95, z: 0 },
};

/** 单条子样式定义。 */
export interface IndustryStyleEntry {
  style: ParticleStyle;
  count: number;
  life: number;
  scale: number;
  speed: number;
  tint: [number, number, number];
  /** 可选交替色调（如装配台在冷青/暖琥珀焊花间交替）。 */
  altTint?: [number, number, number];
  /** 远景（Far LOD）是否保留：烟柱/全息顶冠保留，微火花远景省略。 */
  keepAtFar?: boolean;
}

/** 建筑类型 → 工业活动表现（kind 来自权威活动源）。 */
export interface IndustryProfile {
  /** 每秒发射次数（high 档）。 */
  rate: number;
  styles: IndustryStyleEntry[];
}

function profile(rate: number, ...styles: IndustryStyleEntry[]): IndustryProfile {
  return { rate, styles };
}

export const INDUSTRY_PROFILES: Record<string, IndustryProfile> = {
  // 熔炉运行：炉口紧致炽焰余烬 + 弹跳火星 + 高挑细长顺风暗岩烟柱（绝不糊成大橙球）。
  heat: profile(
    3.2,
    { style: PARTICLE_STYLES.fire, count: 2, life: 0.36, scale: 0.72, speed: 1.1, tint: [1, 0.92, 0.75], keepAtFar: false },
    { style: PARTICLE_STYLES.spark, count: 3, life: 0.56, scale: 0.85, speed: 1.75, tint: [1, 0.84, 0.55], keepAtFar: false },
    { style: PARTICLE_STYLES.smoke, count: 2, life: 2.85, scale: 1.50, speed: 0.78, tint: [0.44, 0.43, 0.45], keepAtFar: true },
  ),
  // 发电：高耸顺风冷灰烟柱 / 冷却蒸汽。
  energy: profile(
    2.6,
    { style: PARTICLE_STYLES.smoke, count: 2, life: 3.1, scale: 1.60, speed: 0.95, tint: [0.70, 0.74, 0.80], keepAtFar: true },
  ),
  // 采矿：贴地矿尘 + 下坠碎屑火星。
  mining: profile(
    2.8,
    { style: PARTICLE_STYLES.dust, count: 2, life: 1.15, scale: 1.45, speed: 0.42, tint: [1, 1, 1], keepAtFar: true },
    { style: PARTICLE_STYLES.debris, count: 2, life: 0.46, scale: 0.95, speed: 1.35, tint: [1, 0.90, 0.74], keepAtFar: false },
  ),
};

/** 化工：纯白蒸汽（单测要求 chemical_plant 只发 kind='smoke'）。 */
const CHEM_STEAM_TYPES = /chemical_plant|fractionator/;
/** 炼油：节律蒸汽 + 火炬塔引燃微焰。 */
const REFINERY_TYPES = /oil_refinery/;
/** 装配台：冷青/暖琥珀微焊花。 */
const ASSEMBLER_TYPES = /assembling_machine|recomposing_assembler/;
/** 研究站：全息棱镜数据光粒。 */
const RESEARCH_TYPES = /matrix_lab|research_station|self_evolution_lab/;

const CHEM_PROFILE = profile(
  2.2,
  { style: PARTICLE_STYLES.steam, count: 2, life: 2.25, scale: 1.55, speed: 0.76, tint: [1, 1, 1], keepAtFar: true },
);

const REFINERY_PROFILE = profile(
  2.4,
  { style: PARTICLE_STYLES.steam, count: 2, life: 2.35, scale: 1.55, speed: 0.80, tint: [0.96, 0.98, 1], keepAtFar: true },
  { style: PARTICLE_STYLES.fire, count: 1, life: 0.30, scale: 0.52, speed: 0.95, tint: [1, 0.76, 0.36], keepAtFar: false },
);

const ASSEMBLER_PROFILE = profile(
  1.35,
  {
    style: PARTICLE_STYLES.weld,
    count: 2,
    life: 0.38,
    scale: 0.96,
    speed: 1.35,
    tint: [0.84, 0.98, 1],
    altTint: [1, 0.78, 0.42],
    keepAtFar: false,
  },
);

const RESEARCH_PROFILE = profile(
  1.5,
  {
    style: PARTICLE_STYLES.holo,
    count: 2,
    life: 1.85,
    scale: 1.12,
    speed: 0.56,
    tint: [0.82, 0.98, 1],
    altTint: [0.68, 0.82, 1],
    keepAtFar: true,
  },
);

/** 一次发射的时间窗（秒）：同一活动源在窗口内只发一次，相位由 seed 决定（冻结可复现）。 */
export const INDUSTRY_INTERVAL = 0.28;

/** 冻结预发射补的轮数（稳态截面的长度 ≈ PRIME_ROUNDS × interval）。 */
export const PRIME_ROUNDS = 6;

/** 单帧最多补发的窗口数（掉帧/暂停恢复时防止一次写几千个粒子）。 */
export const MAX_CATCHUP_WINDOWS = 4;

type LodTier = 'near' | 'mid' | 'far' | 'culled';

interface EmitterState {
  /** 上次发射的相位（按 interval 计）。 */
  lastPhase: number;
  seed: number;
}

interface PreparedSource {
  source: ActivitySource;
  profile: IndustryProfile;
  tier: LodTier;
  arcTiles: number;
  center: { x: number; y: number };
  normal: THREE.Vector3;
  footprintScale: number;
}

/**
 * 工业氛围：每帧从活动源集合里按距离分级 LOD 与轮转预算发射。
 *
 * `active` 集合由场景从 `IndustrialActivity` 的 entries 推导（权威数据）；
 * 调用方传入 `frozen` 时相位固定（画面静止且确定），且按轮次均衡铺满全部可见建筑。
 */
export class IndustryEmitters {
  private readonly states = new Map<string, EmitterState>();
  /**
   * 冻结模式下的预发射签名（含活动源列表与量化镜头焦点），保证数据晚到或镜头切区后都能干净重铺。
   */
  private primed = '';
  private readonly scale: () => number;
  private readonly radius: number;
  /** 实时模式轮转起点：避免巨型工厂超过单帧预算时尾部建筑永远被饿死。 */
  private roundRobin = 0;
  private lastVisibleCount = 0;
  private lastCulledCount = 0;

  constructor(
    private readonly particles: ParticleSystem,
    private readonly settings: VfxQualitySettings,
    scale: () => number,
    radius: number,
    /** 格 → 场景 world 组局部单位法线（与建筑模型同一套投影）。 */
    private readonly normalOf: (tile: { x: number; y: number }) => THREE.Vector3 = (tile) => tileNormal(tile, 1),
    /** 建筑占地（格）：模型按占地归一化，发射口高度随之缩放。 */
    private readonly footprintOf: (buildingId: string) => { width: number; height: number } | undefined = () => undefined,
  ) {
    this.scale = scale;
    this.radius = radius;
  }

  /** 设备类型 → 发射口偏移（格）；未登记的类型返回 null（不发射，宁缺毋滥）。 */
  static offsetFor(type: string): EmitterOffset | null {
    return Object.prototype.hasOwnProperty.call(EMITTER_OFFSETS, type) ? EMITTER_OFFSETS[type] : null;
  }

  /**
   * 某种建筑的工业表现：先按**活动源 kind**（能量/采集/熔炉）选，再按**建筑类型**细分
   * `process`（制造台焊花 / 化工蒸汽 / 炼油蒸汽+火炬 / 研究站光粒）。
   */
  static profileFor(kind: ActivitySource['kind'], buildingType: string): IndustryProfile | null {
    if (!IndustryEmitters.offsetFor(buildingType)) return null;
    if (kind === 'energy') return INDUSTRY_PROFILES.energy;
    if (kind === 'mining') return INDUSTRY_PROFILES.mining;
    if (kind === 'heat') return INDUSTRY_PROFILES.heat;
    if (kind !== 'process') return null;
    if (REFINERY_TYPES.test(buildingType)) return REFINERY_PROFILE;
    if (CHEM_STEAM_TYPES.test(buildingType)) return CHEM_PROFILE;
    if (ASSEMBLER_TYPES.test(buildingType)) return ASSEMBLER_PROFILE;
    if (RESEARCH_TYPES.test(buildingType)) return RESEARCH_PROFILE;
    return null;
  }

  /**
   * 逐帧推进：`sources` 是当前帧的权威活动源（已含 active 标记），
   * `frozen` 时所有相位固定（不发射新粒子，按均衡轮次预发射稳态烟柱）。
   */
  update(
    sources: readonly ActivitySource[],
    dt: number,
    time: number,
    faceSize: number,
    frozen: boolean,
    lod?: EmitterLodContext,
  ): void {
    void dt;
    if (!this.settings.industry) return;
    const tileSize = Math.max(1e-4, this.scale());

    if (frozen) {
      // 冻结签名：包含活动源列表 + 量化焦距焦点（约每 ~8 格一档），保证夹具 focus 落位后一定重铺。
      const focusKey = lod
        ? `@${Math.round(lod.focusNormal.x * 20)},${Math.round(lod.focusNormal.y * 20)},${Math.round(lod.focusNormal.z * 20)},${Math.round(lod.altitude)}`
        : '';
      const signature = sources.map((source) => source.id).join('|') + focusKey;
      if (signature !== this.primed) {
        this.primed = signature;
        // 清理旧相位/旧聚焦残留粒子，再均衡预发射。
        if (typeof this.particles.reset === 'function') this.particles.reset();
        this.emitFrozenBalanced(sources, time, faceSize, tileSize, lod);
      }
      return;
    }

    this.primed = '';
    const prepared = this.prepareSources(sources, faceSize, tileSize, lod);
    const total = prepared.length;
    if (total === 0) {
      this.pruneStates(sources);
      return;
    }

    // 工业氛围占用单帧发射预算上限的 75%，为战斗/分拣火花预留充足余量；轮转起点消除尾部饿死。
    const burstBudget = Math.max(16, Math.floor(MAX_BURSTS_PER_FRAME * 0.75));
    let usedBursts = 0;
    const startIdx = this.roundRobin % total;
    let processed = 0;

    for (let offset = 0; offset < total; offset++) {
      if (usedBursts >= burstBudget) break;
      const item = prepared[(startIdx + offset) % total];
      processed += 1;
      const { source, profile, tier } = item;
      const key = source.id;
      let state = this.states.get(key);
      if (!state) {
        // 确定性初始相位偏置，让大片工厂自然错峰呼吸而非同帧齐射。
        const seed = hashString(key);
        const phaseOffset = rand(seed, 0);
        state = { lastPhase: -phaseOffset, seed };
        this.states.set(key, state);
      }
      const lodIntervalScale = tier === 'near' ? 1.0 : tier === 'mid' ? 1.75 : 3.2;
      const interval = (INDUSTRY_INTERVAL / Math.max(0.1, profile.rate / 3.2)) * lodIntervalScale;
      const phase = time / interval;
      const windows = Math.floor(phase - state.lastPhase);
      if (windows < 1) continue;
      state.lastPhase = windows > MAX_CATCHUP_WINDOWS ? phase : state.lastPhase + windows;
      const countScale = tier === 'near' ? 1.0 : tier === 'mid' ? 0.65 : 0.5;
      usedBursts += this.emitPrepared(item, state.seed + Math.floor(time * 1000), faceSize, tileSize, countScale, tier === 'far');
    }

    this.roundRobin = (startIdx + Math.max(1, processed)) % total;
    this.pruneStates(sources);
  }

  /**
   * 均衡冻结预发射：
   * 1. 按距聚焦点距离分类 LOD（near / mid / far / culled）；
   * 2. 改为「外层轮次、内层建筑」顺序发射，确保即使有 300+ 建筑也先全覆盖第 0 轮烟柱再逐轮拔高；
   * 3. 严格控制在粒子池 78% 容量以内，彻底杜绝 5000/5000 饱和顶掉早期建筑。
   */
  private emitFrozenBalanced(
    sources: readonly ActivitySource[],
    time: number,
    faceSize: number,
    tileSize: number,
    lod?: EmitterLodContext,
  ): void {
    const prepared = this.prepareSources(sources, faceSize, tileSize, lod);
    if (prepared.length === 0) return;
    // 近景优先排序，确保中心英雄建筑最先拿到完整烟柱深度。
    prepared.sort((a, b) => a.arcTiles - b.arcTiles);
    for (const item of prepared) {
      if (!this.states.has(item.source.id)) {
        this.states.set(item.source.id, { lastPhase: 0, seed: hashString(item.source.id) });
      }
    }

    const poolCap = Math.max(256, this.settings.particleLimit);
    const softBudget = Math.floor(poolCap * 0.78);
    // 估算整批每轮平均粒子数，决定是否压缩轮次或数量系数以防溢池。
    let estimatedTotal = 0;
    for (const item of prepared) {
      const rounds = this.roundsForTier(item.tier);
      const farOnly = item.tier === 'far';
      for (const s of item.profile.styles) {
        if (farOnly && s.keepAtFar === false) continue;
        estimatedTotal += s.count * rounds;
      }
    }
    const densityScale = estimatedTotal > softBudget ? Math.max(0.45, softBudget / Math.max(1, estimatedTotal)) : 1.0;

    let emittedParticles = 0;
    for (let round = 0; round < PRIME_ROUNDS; round++) {
      for (const item of prepared) {
        if (round >= this.roundsForTier(item.tier)) continue;
        // 至少允许所有可见建筑完成第 0 轮，之后达到软预算即平滑收止。
        if (round > 0 && emittedParticles >= softBudget) return;
        const interval = INDUSTRY_INTERVAL / Math.max(0.1, item.profile.rate / 3.2);
        const at = time - round * interval;
        if (at <= 0) continue;
        const tierScale = (item.tier === 'near' ? 1.0 : item.tier === 'mid' ? 0.7 : 0.5) * densityScale;
        const seed = hashString(item.source.id) + round * 7919;
        emittedParticles += this.emitPrepared(item, seed, faceSize, tileSize, tierScale, item.tier === 'far', at, true);
      }
    }
  }

  private roundsForTier(tier: LodTier): number {
    if (tier === 'near') return PRIME_ROUNDS;
    if (tier === 'mid') return Math.max(2, Math.round(PRIME_ROUNDS * 0.65));
    if (tier === 'far') return Math.max(1, Math.round(PRIME_ROUNDS * 0.4));
    return 0;
  }

  /** 过滤、计算几何位置并分级 LOD。 */
  private prepareSources(
    sources: readonly ActivitySource[],
    faceSize: number,
    tileSize: number,
    lod?: EmitterLodContext,
  ): PreparedSource[] {
    const result: PreparedSource[] = [];
    let culled = 0;
    // 可见视野半径（格）：随高度线性扩展，确保远景全景与近景特写均无缝覆盖视口。
    const viewRadiusTiles = lod ? Math.max(28, (lod.altitude / tileSize) * 2.35) : Infinity;

    for (const source of sources) {
      const profile = this.profileOf(source);
      if (!profile) continue;
      const footprint = this.footprintOf(source.buildingId ?? '') ?? buildingFootprints.get(source.buildingId ?? '');
      const center = footprint && (footprint.width > 1 || footprint.height > 1)
        ? footprintCenterTile(source.position, footprint, faceSize)
        : source.position;
      const normal = this.normalOf(center);
      const footprintScale = 0.5 + 0.5 * Math.max(1, footprint?.width ?? 1, footprint?.height ?? 1);

      let tier: LodTier = 'near';
      let arcTiles = 0;
      if (lod) {
        const dot = THREE.MathUtils.clamp(normal.dot(lod.focusNormal), -1, 1);
        if (dot < 0.12) {
          culled += 1;
          continue;
        }
        arcTiles = (Math.acos(dot) * this.radius) / tileSize;
        if (arcTiles > viewRadiusTiles * 1.45) {
          culled += 1;
          continue;
        }
        if (arcTiles <= viewRadiusTiles * 0.48) tier = 'near';
        else if (arcTiles <= viewRadiusTiles * 0.95) tier = 'mid';
        else tier = 'far';
      }

      result.push({ source, profile, tier, arcTiles, center, normal, footprintScale });
    }

    this.lastVisibleCount = result.length;
    this.lastCulledCount = culled;
    return result;
  }

  private pruneStates(sources: readonly ActivitySource[]): void {
    if (this.states.size > sources.length) {
      const live = new Set(sources.map((source) => source.id));
      for (const key of this.states.keys()) if (!live.has(key)) this.states.delete(key);
    }
  }

  /** 某个活动源的发射口与样式（类型未登记 / 无表现时返回 null）。 */
  private profileOf(source: ActivitySource): IndustryProfile | null {
    if (source.kind === 'cargo' || source.kind === 'flight') return null;
    if (!source.active || !source.buildingId) return null;
    const type = buildingTypeOf(source);
    if (!IndustryEmitters.offsetFor(type)) return null;
    return IndustryEmitters.profileFor(source.kind, type);
  }

  private emitPrepared(
    item: PreparedSource,
    seed: number,
    faceSize: number,
    tileSize: number,
    countScale: number,
    farOnly: boolean,
    at?: number,
    returnParticleCount = false,
  ): number {
    const type = buildingTypeOf(item.source);
    const offset = IndustryEmitters.offsetFor(type);
    if (!offset) return 0;

    // 优先使用 `industrial-models.ts` 导出的精确模型排烟/钻头/全息锚点，让烟柱与火星精准从真实烟囱口喷出。
    const footprint = this.footprintOf(item.source.buildingId ?? '') ?? buildingFootprints.get(item.source.buildingId ?? '');
    const fpW = (footprint?.width ?? 1) * 0.86;
    const fpD = (footprint?.height ?? 1) * 0.86;
    const anchor = getBuildingAnchors(type).vfxAnchor;
    const verticalTiles = anchor
      ? anchor[1] * buildingVerticalScale(fpW, fpD) + 0.025
      : offset.y * item.footprintScale;
    const offsetEastTiles = anchor ? anchor[0] * fpW : offset.x;
    const offsetSouthTiles = anchor ? anchor[2] * fpD : offset.z;

    const base = item.normal.clone().multiplyScalar(this.radius + tileSize * verticalTiles);
    const { east, south } = tileFrame(item.center, faceSize);
    base.addScaledVector(east, offsetEastTiles * tileSize).addScaledVector(south, offsetSouthTiles * tileSize);
    const normal = base.clone().normalize();

    let bursts = 0;
    let totalParticles = 0;
    for (const [index, entry] of item.profile.styles.entries()) {
      if (farOnly && entry.keepAtFar === false) continue;
      const jitter = rand(seed, index) * 0.5 + 0.75;
      const tint = entry.altTint && rand(seed, index + 29) > 0.52 ? entry.altTint : entry.tint;
      const count = Math.max(1, Math.round(entry.count * countScale * jitter));
      const burst: ParticleBurst = {
        position: base,
        normal: new THREE.Vector3(normal.x, normal.y, normal.z),
        // 单位契约：`ParticleBurst.velocity` 是**格/秒**，由 `ParticleSystem.emit` 统一乘格宽换算成世界单位。
        velocity: new THREE.Vector3(normal.x, normal.y, normal.z).multiplyScalar(entry.speed),
        count,
        life: entry.life,
        scale: entry.scale,
        spread: 0.7,
        seed: seed + index * 131,
        tint,
      };
      const emitted = this.particles.emit(entry.style, burst, at);
      if (emitted > 0) {
        bursts += 1;
        totalParticles += emitted;
      }
    }
    return returnParticleCount ? totalParticles : bursts;
  }

  /** 当前登记的发射器数量（测试/诊断）。 */
  get activeEmitters(): number { return this.states.size; }

  /** LOD 统计：可见/裁剪发射器计数。 */
  lodStats(): { registered: number; visible: number; culled: number } {
    return {
      registered: this.states.size,
      visible: this.lastVisibleCount,
      culled: this.lastCulledCount,
    };
  }
}

/** 场景侧给活动源带上建筑类型与占地（`collectActivity` 的 source 不带这两项）。 */
const buildingTypes = new Map<string, string>();
const buildingFootprints = new Map<string, { width: number; height: number }>();
export function registerBuildingType(buildingId: string, type: string, footprint?: { width: number; height: number }): void {
  buildingTypes.set(buildingId, type);
  if (footprint) buildingFootprints.set(buildingId, footprint);
}
function buildingTypeOf(source: ActivitySource): string {
  return buildingTypes.get(source.buildingId ?? '') ?? '';
}

function hashString(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return hash >>> 0;
}

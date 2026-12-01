/**
 * 战斗演出指令（C2 扩展，3A 画质 vfx 分支 · 定向枪口/命中弹射/多阶段爆炸升级）。
 *
 * 纯函数：BattleEvent + 实体解析 → 特效指令列表（位置已由场景侧解析成 world 组局部坐标）。
 * 与 `combat-effects.ts` 的 `specsFromCombatEvent` 同口径：**事件来源与上限不变**，
 * 这里只负责把同一批事件展开成粒子/贴花/光照层的发射参数。
 *
 * 新增的事件口径（不虚构、不改服务端）：
 * - damage_applied：定向枪口焰 + HDR 曳光光束 + 弹射命中火花 + 地面焦痕 + 护盾六边形菲涅尔气泡；
 * - entity_destroyed：炽热闪光核 + 分层火球 + 上升余烬 + 延迟深烟 + 碎片 + 冲击波 + 残骸冒烟。
 */

import type { BattleEvent } from '@/engine/battle-events';

import type { FireTone, HitTone, Vec3Like } from '../combat-effects';
import { PARTICLE_STYLES, type ParticleStyle } from './particles';

export type CombatPointLike = Vec3Like & { owner: 'own' | 'enemy' | 'darkfog'; kind: 'building' | 'unit' };

/** 枪口/曳光配色（与 palette.ts 阵营发光色同源：己方青、防御塔暖金、黑雾炽品红）。 */
export const FIRE_TINTS: Record<FireTone, [number, number, number]> = {
  unit: [0.46, 0.94, 1],
  defense: [1, 0.84, 0.48],
  darkfog: [1, 0.24, 0.48],
};

export const HIT_TINTS: Record<HitTone, [number, number, number]> = {
  own_hit: [1, 0.72, 0.32],
  enemy_hit: [1, 0.44, 0.36],
};

/** 一条粒子发射指令（场景侧把它交给 ParticleSystem）。 */
export interface VfxBurst {
  style: ParticleStyle;
  /** 发射点（world 组局部坐标，球面半径处）。 */
  at: Vec3Like;
  /** 表面法线（单位向量）。 */
  normal: Vec3Like;
  /** 速度（格/秒，沿法线与切向）。 */
  velocity: Vec3Like;
  count: number;
  life: number;
  scale: number;
  spread: number;
  seed: number;
  tint: [number, number, number];
  /** 延迟发射（秒）：爆炸的烟要「接在火球之后」，不是同一瞬间一起出现。 */
  delay?: number;
}

/** 地面焦痕贴花（淡出）。 */
export interface VfxDecal { at: Vec3Like; normal: Vec3Like; size: number; life: number }

/** 点光源闪光（点光源池 ≤ 档位上限）。 */
export interface VfxLight { at: Vec3Like; color: number; intensity: number; life: number; distance: number }

/** 冲击波环（贴地网格环，扩开淡出；`size` 是**最终半径（格）**）。 */
export interface VfxShockwave { at: Vec3Like; normal: Vec3Like; size: number; life: number }

/** 碎片（暗色小块，抛物线落地；数量 6–12）。 */
export interface VfxDebris { at: Vec3Like; normal: Vec3Like; count: number; size: number; life: number; seed: number }

/** 曳光条（拉伸 billboard，从 from 到 to）。`width` 单位是格。 */
export interface VfxTracer { from: Vec3Like; to: Vec3Like; color: number; life: number; width: number; tone?: FireTone }

/** 残骸冒烟源（击毁后残骸在 `life` 秒内周期性冒烟）。 */
export interface VfxWreck { at: Vec3Like; normal: Vec3Like; life: number; seed: number }

/** 护盾命中：菲涅尔气泡（`size` 是半径，格）。 */
export interface VfxShield { at: Vec3Like; normal: Vec3Like; size: number; life: number }

export interface CombatVfxSpecs {
  bursts: VfxBurst[];
  decals: VfxDecal[];
  lights: VfxLight[];
  shockwaves: VfxShockwave[];
  tracers: VfxTracer[];
  debris: VfxDebris[];
  wrecks: VfxWreck[];
  shields: VfxShield[];
}

const EMPTY: CombatVfxSpecs = {
  bursts: [], decals: [], lights: [], shockwaves: [], tracers: [], debris: [], wrecks: [], shields: [],
};

function specs(): CombatVfxSpecs {
  return { bursts: [], decals: [], lights: [], shockwaves: [], tracers: [], debris: [], wrecks: [], shields: [] };
}

function normalOf(point: Vec3Like): { x: number; y: number; z: number } {
  const length = Math.hypot(point.x, point.y, point.z) || 1;
  return { x: point.x / length, y: point.y / length, z: point.z / length };
}

function add(a: Vec3Like, n: Vec3Like, amount: number): Vec3Like {
  return { x: a.x + n.x * amount, y: a.y + n.y * amount, z: a.z + n.z * amount };
}

/** 切向基（与法线正交的两个单位向量）。 */
function tangentBasis(normal: Vec3Like): [{ x: number; y: number; z: number }, { x: number; y: number; z: number }] {
  const { x: nx, y: ny, z: nz } = normal;
  const ax = Math.abs(nx) < 0.9 ? 1 : 0, ay = Math.abs(nx) < 0.9 ? 0 : 1;
  let tx = ny * 0 - nz * ay, ty = nz * ax - nx * 0, tz = nx * ay - ny * ax;
  const length = Math.hypot(tx, ty, tz) || 1;
  tx /= length; ty /= length; tz /= length;
  const ux = ny * tz - nz * ty, uy = nz * tx - nx * tz, uz = nx * ty - ny * tx;
  return [{ x: tx, y: ty, z: tz }, { x: ux, y: uy, z: uz }];
}

/** 从 `from` 指向 `to` 并投影到 `normal` 切平面的单位方向（同点时回退到切向基）。 */
function aimTangent(from: Vec3Like, to: Vec3Like, normal: Vec3Like): { x: number; y: number; z: number } {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  const dot = dx * normal.x + dy * normal.y + dz * normal.z;
  const px = dx - normal.x * dot, py = dy - normal.y * dot, pz = dz - normal.z * dot;
  const len = Math.hypot(px, py, pz);
  if (len > 1e-5) return { x: px / len, y: py / len, z: pz / len };
  return tangentBasis(normal)[0];
}

/**
 * damage_applied → 定向枪口焰、HDR 曳光、命中火花、焦痕、护盾气泡。
 * 目标解析不到时不演出（与 `specsFromCombatEvent` 同一前置条件）。
 */
export function combatVfxFromEvent(
  event: BattleEvent,
  resolve: (id: string | undefined | null) => CombatPointLike | null,
): CombatVfxSpecs {
  const { payload } = event;
  if (event.type !== 'damage_applied' && event.type !== 'entity_destroyed') return EMPTY;
  const targetId = typeof payload.target_id === 'string' ? payload.target_id
    : typeof payload.entity_id === 'string' ? payload.entity_id : undefined;
  const target = resolve(targetId);
  if (!target) return EMPTY;
  const seed = event.seq * 7919 + (targetId ? targetId.length * 31 : 0);
  const normal = normalOf(target);

  if (event.type === 'damage_applied') {
    const out = specs();
    const attacker = resolve(typeof payload.attacker_id === 'string' ? payload.attacker_id : undefined);
    const attackerType = typeof payload.attacker_type === 'string' ? payload.attacker_type : undefined;
    const tone: FireTone = attacker?.owner === 'darkfog' ? 'darkfog'
      : attacker && (attacker.kind === 'building' || attackerType === 'turret' || attackerType === 'defense' || attackerType === 'defense_tower') ? 'defense'
        : 'unit';
    const tint = FIRE_TINTS[tone];
    let backDir: { x: number; y: number; z: number } | null = null;
    if (attacker) {
      const muzzleNormal = normalOf(attacker);
      const aimDir = aimTangent(attacker, target, muzzleNormal);
      backDir = aimTangent(target, attacker, normal);
      // 定向枪口焰：沿真实瞄准方向喷出锥形火花 + 炽热闪光核。
      out.bursts.push({
        style: PARTICLE_STYLES.spark,
        at: add(attacker, muzzleNormal, 0.08),
        normal: muzzleNormal,
        velocity: {
          x: aimDir.x * 2.6 + muzzleNormal.x * 0.45,
          y: aimDir.y * 2.6 + muzzleNormal.y * 0.45,
          z: aimDir.z * 2.6 + muzzleNormal.z * 0.45,
        },
        count: 6, life: 0.18, scale: 0.95, spread: 1.05, seed, tint,
      });
      out.bursts.push({
        style: PARTICLE_STYLES.flash,
        at: add(attacker, muzzleNormal, 0.09),
        normal: muzzleNormal,
        velocity: { x: aimDir.x * 0.4, y: aimDir.y * 0.4, z: aimDir.z * 0.4 },
        count: 1, life: 0.11, scale: 0.85, spread: 0, seed: seed + 1, tint,
      });
      const beamHex = tone === 'darkfog' ? 0xff3676 : tone === 'defense' ? 0xffd170 : 0x5ef0ff;
      out.lights.push({ at: add(attacker, muzzleNormal, 0.28), color: beamHex, intensity: 12, life: 0.13, distance: 3.8 });
      // HDR 曳光光束：枪口 → 命中点（width 保持 TRACER_WIDTH_TILES = 0.2）。
      out.tracers.push({
        from: add(attacker, muzzleNormal, 0.12), to: add(target, normal, 0.12),
        color: beamHex, life: 0.22, width: 0.2, tone,
      });
    }
    // 命中火花：沿法线与来弹反弹方向飞散 + 瞬态命中闪光。
    const hitTint = HIT_TINTS[target.owner === 'own' ? 'own_hit' : 'enemy_hit'];
    out.bursts.push({
      style: PARTICLE_STYLES.spark,
      at: add(target, normal, 0.09),
      normal,
      velocity: {
        x: normal.x * 2.3 + (backDir ? backDir.x * 1.1 : 0),
        y: normal.y * 2.3 + (backDir ? backDir.y * 1.1 : 0),
        z: normal.z * 2.3 + (backDir ? backDir.z * 1.1 : 0),
      },
      count: 7, life: 0.34, scale: 1.05, spread: 2.1, seed: seed + 2, tint: hitTint,
    });
    out.bursts.push({
      style: PARTICLE_STYLES.flash,
      at: add(target, normal, 0.1),
      normal,
      velocity: { x: 0, y: 0, z: 0 },
      count: 1, life: 0.12, scale: 0.65, spread: 0, seed: seed + 9, tint: hitTint,
    });
    out.bursts.push({
      style: PARTICLE_STYLES.smoke,
      at: add(target, normal, 0.1),
      normal,
      velocity: { x: normal.x * 0.5, y: normal.y * 0.5, z: normal.z * 0.5 },
      count: 2, life: 0.72, scale: 0.55, spread: 0.8, seed: seed + 3, tint: [0.46, 0.46, 0.48],
    });
    // 地面焦痕：只落在建筑/单位脚下的地面（命中点即表面点）。
    out.decals.push({ at: add(target, normal, 0.005), normal, size: 0.46, life: 2.6 });
    const shieldAbsorbed = typeof payload.shield_absorbed === 'number' ? payload.shield_absorbed : 0;
    if (shieldAbsorbed > 0) {
      // 护盾：六边形菲涅尔能量罩（`CombatVfx` 独立池实例）+ 一层青色能量散点。
      out.shields.push({ at: add(target, normal, 0.18), normal, size: 0.68, life: 0.45 });
      out.bursts.push({
        style: PARTICLE_STYLES.holo,
        at: add(target, normal, 0.32),
        normal,
        velocity: { x: normal.x * 0.45, y: normal.y * 0.45, z: normal.z * 0.45 },
        count: 10, life: 0.52, scale: 1.15, spread: 2.6, seed: seed + 4, tint: [0.45, 0.94, 1],
      });
    }
    return out;
  }

  // entity_destroyed：闪光核 + 分层火球 + 飞溅火星 + 延迟深烟 + 碎片 + 冲击波 + 点光源 + 焦痕 + 残骸冒烟。
  const scale = target.kind === 'building' ? 1.6 : 1;
  const out = specs();
  // 1) 火球：多层尺寸（内焰白炽紧密、外焰滚涌扩散），叠出体积层次。
  out.bursts.push({
    style: PARTICLE_STYLES.fire, at: add(target, normal, 0.12), normal,
    velocity: { x: normal.x * 0.55, y: normal.y * 0.55, z: normal.z * 0.55 },
    count: Math.round(38 * scale), life: 0.82, scale: scale * 0.58, spread: 2.35, seed, tint: [1, 1, 1],
  });
  out.bursts.push({
    style: PARTICLE_STYLES.flash, at: add(target, normal, 0.14), normal,
    velocity: { x: 0, y: 0, z: 0 },
    count: Math.round(4 * scale), life: 0.46, scale: scale * 1.45, spread: 0.18, seed: seed + 5, tint: [1, 0.68, 0.28],
  });
  // 2) 定向喷射余烬火星（数量严格 ≤ 10，遵循单测不刷屏约束）。
  out.bursts.push({
    style: PARTICLE_STYLES.spark, at: add(target, normal, 0.14), normal,
    velocity: { x: normal.x * 2.8, y: normal.y * 2.8, z: normal.z * 2.8 },
    count: Math.min(10, Math.round(7 * scale)), life: 0.72, scale: 1.05 * scale, spread: 2.8, seed: seed + 8, tint: [1, 0.86, 0.48],
  });
  // 3) 烟：**接在火球之后**（delay），深灰不发光（alpha 混合），1.5–2.5s 上升扩散。
  out.bursts.push({
    style: PARTICLE_STYLES.smoke, at: add(target, normal, 0.2), normal,
    velocity: { x: normal.x * 0.32, y: normal.y * 0.32, z: normal.z * 0.32 },
    count: Math.round(22 * scale), life: 1.6, scale: scale * 1.02, spread: 1.0, seed: seed + 1,
    tint: EXPLOSION_SMOKE_TINT, delay: 0.06,
  });
  out.bursts.push({
    style: PARTICLE_STYLES.smoke, at: add(target, normal, 0.26), normal,
    velocity: { x: normal.x * 0.4, y: normal.y * 0.4, z: normal.z * 0.4 },
    count: Math.round(12 * scale), life: 2.4, scale: scale * 1.48, spread: 0.72, seed: seed + 6,
    tint: EXPLOSION_SMOKE_TINT, delay: 0.2,
  });
  // 4) 碎片：6–12 片暗色小块，抛物线落地。
  out.debris.push({
    at: add(target, normal, 0.12), normal,
    count: Math.min(12, Math.max(6, Math.round(8 * scale))),
    size: 0.038 * scale, life: 1.5, seed: seed + 2,
  });
  // 5) 瞬态白炽中心闪光。
  out.bursts.push({
    style: PARTICLE_STYLES.flash, at: add(target, normal, 0.14), normal,
    velocity: { x: 0, y: 0, z: 0 },
    count: 1, life: 0.13, scale: 0.65 * scale, spread: 0, seed: seed + 3, tint: [1, 0.94, 0.78],
  });
  // 6) 冲击波压力环（unit 1.5 格 / building 3 格，0.35s 扩开淡出）。
  out.shockwaves.push({ at: add(target, normal, 0.045), normal, size: target.kind === 'building' ? 3 : 1.5, life: 0.35 });
  // 7) 瞬态动态点光源（照亮周围建筑金属高光与地表）。
  out.lights.push({ at: add(target, normal, 0.65), color: 0xffa855, intensity: 32 * scale, life: 0.32, distance: 7.5 * scale });
  // 8) 地面焦痕：深色放射焦坑 + 初段余烬红核，8s 淡出。
  out.decals.push({ at: add(target, normal, 0.004), normal, size: target.kind === 'building' ? 1.5 : 0.85, life: 8 });
  // 9) 残骸冒烟：击毁后 4.2s 内周期性冒烟。
  out.wrecks.push({ at: add(target, normal, 0.06), normal, life: 4.2, seed: seed + 7 });
  return out;
}

/** 爆炸烟的色调（乘在 `smoke` 样式的线性色上，落成 #3a3530 量级的深灰）。 */
export const EXPLOSION_SMOKE_TINT: [number, number, number] = [0.16, 0.15, 0.13];

/** 残骸冒烟：随时间衰减的烟（残骸存在期间周期性发射；由 `CombatVfx` 的残骸池调用）。 */
export function wreckSmoke(at: Vec3Like, normal: Vec3Like, seed: number, age: number): VfxBurst | null {
  if (age > 4.2) return null;
  const fade = 1 - age / 4.2;
  return {
    style: PARTICLE_STYLES.smoke,
    at: add(at, normal, 0.18), normal,
    velocity: { x: normal.x * 0.45, y: normal.y * 0.45, z: normal.z * 0.45 },
    count: 2, life: 1.4 + fade, scale: 0.7 + (1 - fade) * 0.6, spread: 0.5,
    seed: seed + Math.floor(age * 10), tint: [0.36, 0.35, 0.34],
  };
}

import * as THREE from 'three';
import type { Building } from '@shared/types';
import { logisticsTier } from '../logistics-tier';

/**
 * 分拣器搬运节拍（四段式：取货 pick → 抬升携货翻转 lift/sweep → 放货 drop → 空载翻回）。
 *
 * | 阶段 | 占比 | 动作 |
 * | --- | --- | --- |
 * | 取货 | 0–.10 | 夹爪下探到取货点（`lift` 1→0），物品从 .10 起挂在夹爪下 |
 * | 携货翻转 | .10–.55 | `swing` 0→1：双节机械臂从取货端翻过头顶落到放货端 |
 * | 放货 | .55–.65 | 夹爪下探，物品在 .62 释放 |
 * | 空载翻回 | .65–1.0 | `swing` 1→0，夹爪抬起 |
 *
 * 数据源：`building.sorter.last_transfer` 是服务端已完成搬运的权威记录。
 * - 历史记录（首次观察已超 `RECENT_TICKS`）不重放；
 * - 首次观察到刚发生不久的搬运（`0 < tick - transfer.tick <= RECENT_TICKS`）按序列号确定性
 *   定格在搬运中段相位，确保 `?freeze=1` 截图确定且自然呈现作业姿态，`?live=1` 立即平滑挥臂；
 * - 若权威快照标记了 `next_trip_tick > tick`（服务端已排定下一拍搬运且尚未收到更新快照），
 *   在运行且未冻结时按档位节拍持续平滑衔接，绝不在停机或过期快照下伪造动作。
 */

/** 阶段边界（cycle 占比）：取货结束 / 携带翻转结束 / 放货结束。 */
export const PICKUP_END = .10;
export const CARRY_END = .55;
export const DROP_END = .65;
/** 物品在放货段中段释放（夹爪还在下探）。 */
export const RELEASE_AT = .62;
/** tick/s 兜底：快照里拿不到差值时按 4 tick/s 估 cycle 时长。 */
const FALLBACK_TICK_RATE = 4;
/** 一次往返的播放时长上下限（秒）：兼顾 Mk.III/集装高速节拍与长跨度机械重量感。 */
const MIN_CYCLE = .42;
const MAX_CYCLE = 4.5;
/** 迟到太多 tick 的记录是历史回放，不当成当前活动（只对首次观察生效）。 */
const RECENT_TICKS = 20;

function defaultCycleTicksForType(type: string | undefined): number {
  const tier = logisticsTier(type ?? '');
  if (tier === 3 || tier === 'pile') return 2;
  if (tier === 2) return 3;
  return 6;
}

export interface SorterPose {
  /** 0 = 取货端，1 = 放货端（门控摆臂的翻转进度）。 */
  swing: number;
  /** 1 = 夹爪抬起（悬停），0 = 下探到取/放点。 */
  lift: number;
  /** 夹爪下是否挂着物品。 */
  carrying: boolean;
  /** 本周期搬的物品（配色用）。 */
  itemId?: string;
}

export class SorterMotion {
  private observedSequence = 0;
  private playedSequence = 0;
  /** 本周期已播秒数；`>= cycle` 表示空闲（停在取货端、夹爪抬起）。 */
  private elapsed = Number.POSITIVE_INFINITY;
  private cycle = 1;
  private enabled = false;
  /** 当前权威快照已排定下一拍（`next_trip_tick > tick`），未收到后续停机快照前可平滑续拍。 */
  private scheduledNextTrip = false;
  private itemId?: string;
  private pendingItemId?: string;
  /** 快照 tick 差估算的 tick/s。 */
  private tickRate = FALLBACK_TICK_RATE;
  private rateTick?: number;
  private rateTime?: number;
  private current: SorterPose = { swing: 0, lift: 1, carrying: false };

  /**
   * 同步一条权威快照：停机冻结；新的 `last_transfer` 排队播放一次。
   * `lengthUnits` = 服务端往返周期的长度系数 `max(1, 取端步数 + 放端步数 − 1)`。
   */
  sync(building: Building, tick: number, now = clock(), lengthUnits = 1) {
    this.tickRate = this.estimateTickRate(tick, now);
    this.enabled = building.runtime?.state === 'running';
    if (!this.enabled) {
      // 停机/无电/停工：整机冻结在原姿态，只把物品藏掉。
      this.current = { ...this.current, carrying: false };
      this.playedSequence = this.observedSequence;
      this.elapsed = Number.POSITIVE_INFINITY;
      this.scheduledNextTrip = false;
      return;
    }
    const nextTripTick = building.sorter?.next_trip_tick;
    this.scheduledNextTrip = typeof nextTripTick === 'number' && nextTripTick > tick;

    const transfer = building.sorter?.last_transfer;
    if (!transfer || transfer.quantity <= 0 || transfer.sequence <= this.observedSequence || tick < transfer.tick) return;
    const firstObservation = this.observedSequence === 0;
    const ageTicks = tick - transfer.tick;
    // 只有**首次**观察到的历史记录不重放（读档/首次进场时 last_transfer 可能是几十秒前的）。
    // 之后只看 sequence 是否前进：挂机产线里 last_transfer 可能迟到十几~几十 tick（1018 联调实测）。
    if (firstObservation && ageTicks > RECENT_TICKS) {
      this.observedSequence = this.playedSequence = transfer.sequence;
      this.scheduledNextTrip = false;
      return;
    }
    const cycleTicks = building.sorter?.cycle_ticks ?? defaultCycleTicksForType(building.type);
    this.observedSequence = transfer.sequence;
    this.pendingItemId = transfer.item_id;
    this.cycle = THREE.MathUtils.clamp(cycleTicks * Math.max(1, lengthUnits) / this.tickRate, MIN_CYCLE, MAX_CYCLE);

    // 首次观察到刚发生（1..RECENT_TICKS tick 前）的活跃搬运：按 sequence 确定性落在搬运中段，
    // 冻结截图呈现自然交错的携货摆臂姿态，非冻结帧从该相位无缝继续摆动。
    if (firstObservation && ageTicks > 0) {
      const golden = (transfer.sequence * 0.61803398875) % 1;
      const initialPhase = 0.12 + golden * 0.46;
      this.playedSequence = transfer.sequence;
      this.itemId = transfer.item_id;
      this.elapsed = initialPhase * this.cycle;
      this.current = poseAt(initialPhase, this.itemId);
    }
  }

  /** 每帧推进（`active` = 整机运行且场景不冻结）。 */
  advance(delta: number, active = true): SorterPose {
    if (!this.enabled || !active) return this.current;
    const dt = Math.min(.1, Math.max(0, delta));
    if (this.elapsed >= this.cycle) {
      if (this.playedSequence !== this.observedSequence) {
        this.playedSequence = this.observedSequence;
        this.itemId = this.pendingItemId;
        this.elapsed = 0;
      } else if (this.scheduledNextTrip && this.observedSequence > 0) {
        this.elapsed = 0;
      } else {
        return this.current = { swing: 0, lift: 1, carrying: false, itemId: this.itemId };
      }
    }
    this.elapsed = Math.min(this.cycle, this.elapsed + dt);
    if (this.elapsed >= this.cycle && this.scheduledNextTrip && this.playedSequence === this.observedSequence) {
      // 连续排程：越过终点立即平滑折返下一周期起点，消除单帧停顿。
      this.elapsed = 0;
    }
    return this.current = poseAt(this.elapsed / this.cycle, this.itemId);
  }

  pose(): SorterPose { return this.current; }

  /**
   * 用「≥ .5 秒窗口内的 tick 差 / 墙钟差」估算 tick/s，再平滑。
   * 快照回调很密（~20 次/秒），相邻两次的 Δt 会因 tick 量化严重虚高，所以窗口跨过 .5s 才采样。
   */
  private estimateTickRate(tick: number, now: number) {
    if (this.rateTick === undefined || this.rateTime === undefined) {
      this.rateTick = tick; this.rateTime = now;
      return this.tickRate;
    }
    const seconds = (now - this.rateTime) / 1000;
    if (seconds < .5) return this.tickRate;
    const ticks = tick - this.rateTick;
    this.rateTick = tick; this.rateTime = now;
    if (ticks <= 0) return this.tickRate;
    return this.tickRate * .5 + THREE.MathUtils.clamp(ticks / seconds, .5, 30) * .5;
  }
}

/** 周期内某一时刻的姿态（纯函数，测试与 ghost 预览共用）。 */
export function poseAt(phase: number, itemId?: string): SorterPose {
  const p = THREE.MathUtils.clamp(phase, 0, 1);
  const smooth = THREE.MathUtils.smoothstep;
  const swing = p < PICKUP_END ? 0
    : p < CARRY_END ? smooth(p, PICKUP_END, CARRY_END)
    : p < DROP_END ? 1
    : 1 - smooth(p, DROP_END, 1);
  // 取货段压爪 → 抬起搬运 → 放货段再压爪 → 空载回摆抬起。
  const lift = p < PICKUP_END ? 1 - smooth(p, 0, PICKUP_END)
    : p < .18 ? smooth(p, PICKUP_END, .18)
    : p < CARRY_END ? 1
    : p < DROP_END ? 1 - smooth(p, CARRY_END, DROP_END)
    : smooth(p, DROP_END, .8);
  return { swing, lift, carrying: p >= PICKUP_END && p < RELEASE_AT, itemId };
}

function clock() {
  return typeof performance === 'undefined' ? Date.now() : performance.now();
}

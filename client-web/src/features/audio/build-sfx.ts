/**
 * DSP 风格五声音阶连击建造音效引擎（Wave 1 Track 2）。
 *
 * - 连拖传送带（`playBeltStep`）、连续放置建筑（`playBuildPlace`）、连续拆除（`playDismantleStep`）
 *   沿五声音阶 `[0, 2, 4, 7, 9, 12, 14, 16, 19]` 顺滑爬升，1200ms 静默后自动回落。
 * - 中大型建筑（占地 ≥ 4 格，如 2×2 / 3×3 / 5×5）自动叠加重型液压低频冲击（`buildHeavyPlace`），
 *   赋予工业落地的体量感。
 * - 网格悬停（`playHoverTick`）内置 45ms 最小间隔节流，快速扫格永不蜂鸣刺耳。
 * - 静音或音频尚未 unlock 时严格静默 no-op，不推进连击计数、不触发任何 AudioContext 调用。
 */

import {
  isMuted as engineIsMuted,
  isUnlocked as engineIsUnlocked,
  PENTATONIC_SEMITONES,
  sfx,
  type PitchPlayOptions,
} from '@/engine/audio';

export const BUILD_COMBO_SEMITONES = PENTATONIC_SEMITONES;
export const DEFAULT_COMBO_DECAY_MS = 1200;
export const DEFAULT_HOVER_THROTTLE_MS = 45;
export const HEAVY_FOOTPRINT_TILES = 4;

type ComboLane = 'belt' | 'build' | 'dismantle';

export interface BuildComboAudioSink {
  beltDragTick: (stepIndex?: number, options?: PitchPlayOptions) => void;
  buildPlace: (options?: PitchPlayOptions) => void;
  buildHeavyPlace: (options?: PitchPlayOptions) => void;
  dismantleTick: (stepIndex?: number, options?: PitchPlayOptions) => void;
  buildHoverTick: () => void;
}

export interface BuildComboAudioOptions {
  /** 连击衰减窗口（ms），超过此时长未触发则音阶重置回 0；默认 1200ms。 */
  decayMs?: number;
  /** 悬停微滴答最小间隔（ms）；默认 45ms。 */
  hoverThrottleMs?: number;
  /** 半音阶表；默认五声音阶 `[0, 2, 4, 7, 9, 12, 14, 16, 19]`。 */
  semitones?: readonly number[];
  /** 可注入时钟（默认 Date.now），便于确定性单元测试。 */
  now?: () => number;
  /** 可注入静音/解锁检查（默认直连 engine/audio）。 */
  isMuted?: () => boolean;
  isUnlocked?: () => boolean;
  /** 可注入底层 sfx 接收器（默认 engine/audio.sfx）。 */
  sink?: BuildComboAudioSink;
}

/** 占地尺寸 → 格数（至少 1 格），供调用侧喂给 `playBuildPlace(footprintTiles)`。 */
export function footprintTileCount(footprint?: { width: number; height: number } | null): number {
  if (!footprint) return 1;
  const width = Number.isFinite(footprint.width) && footprint.width > 0 ? footprint.width : 1;
  const height = Number.isFinite(footprint.height) && footprint.height > 0 ? footprint.height : 1;
  return Math.max(1, Math.round(width * height));
}

export class BuildComboAudio {
  private readonly decayMs: number;

  private readonly hoverThrottleMs: number;

  private readonly semitones: readonly number[];

  private readonly now: () => number;

  private readonly checkMuted: () => boolean;

  private readonly checkUnlocked: () => boolean;

  private readonly sink: BuildComboAudioSink;

  private comboStep = 0;

  private lastLane: ComboLane | null = null;

  private lastComboAt: number | null = null;

  private lastHoverAt: number | null = null;

  constructor(options: BuildComboAudioOptions = {}) {
    this.decayMs = options.decayMs ?? DEFAULT_COMBO_DECAY_MS;
    this.hoverThrottleMs = options.hoverThrottleMs ?? DEFAULT_HOVER_THROTTLE_MS;
    this.semitones = options.semitones && options.semitones.length > 0
      ? options.semitones
      : BUILD_COMBO_SEMITONES;
    this.now = options.now ?? (() => Date.now());
    this.checkMuted = options.isMuted ?? engineIsMuted;
    this.checkUnlocked = options.isUnlocked ?? engineIsUnlocked;
    this.sink = options.sink ?? sfx;
  }

  /** 当前已累积的连击步数（只读，测试/探针可用）。 */
  getComboStep(): number {
    return this.comboStep;
  }

  /** 当前是否允许发声（未静音且已完成用户手势解锁）。 */
  canPlay(): boolean {
    return !this.checkMuted() && this.checkUnlocked();
  }

  /** 拖拽传送带每前进一格调用：沿五声音阶递增播放晶莹机械声。 */
  playBeltStep(options?: PitchPlayOptions): number | null {
    if (!this.canPlay()) return null;
    const { stepIndex, semitones } = this.advanceCombo('belt');
    const resolvedSemitones = options?.semitones ?? semitones;
    this.sink.beltDragTick(stepIndex, {
      ...options,
      semitones: resolvedSemitones,
    });
    return resolvedSemitones;
  }

  /**
   * 放置建筑时调用：按连击音阶播放 `buildPlace`；
   * 中大型建筑（`footprintTiles >= 4`，如 2×2 / 3×3 / 5×5）额外叠加低频液压冲击 `buildHeavyPlace`。
   */
  playBuildPlace(footprintTiles = 1, options?: PitchPlayOptions): number | null {
    if (!this.canPlay()) return null;
    const { semitones } = this.advanceCombo('build');
    const resolvedSemitones = options?.semitones ?? semitones;
    this.sink.buildPlace({
      ...options,
      semitones: resolvedSemitones,
    });
    if (footprintTiles >= HEAVY_FOOTPRINT_TILES) {
      // 超大建筑（3×3 / 5×5）低频更沉；连击半音按 0.35 倍温和跟随，保住低频厚重度。
      const massRate = footprintTiles >= 9 ? 0.88 : 1;
      const baseRate = options?.pitchRate ?? 1;
      this.sink.buildHeavyPlace({
        ...options,
        pitchRate: baseRate * massRate,
        semitones: Math.round(resolvedSemitones * 0.35),
      });
    }
    return resolvedSemitones;
  }

  /** 快速/拖拽拆除每清掉一座建筑调用：沿五声音阶递增播放机械拆解声。 */
  playDismantleStep(options?: PitchPlayOptions): number | null {
    if (!this.canPlay()) return null;
    const { stepIndex, semitones } = this.advanceCombo('dismantle');
    const resolvedSemitones = options?.semitones ?? semitones;
    this.sink.dismantleTick(stepIndex, {
      ...options,
      semitones: resolvedSemitones,
    });
    return resolvedSemitones;
  }

  /** 建造模式移动光标掠过新格时调用：45ms 节流的超轻全息网格微滴答。 */
  playHoverTick(): boolean {
    if (!this.canPlay()) return false;
    const currentTime = this.now();
    if (this.lastHoverAt !== null && currentTime - this.lastHoverAt < this.hoverThrottleMs) {
      return false;
    }
    this.lastHoverAt = currentTime;
    this.sink.buildHoverTick();
    return true;
  }

  /** 主动清零连击（如松开拖拽、退出建造模式或切换工具时）。 */
  resetCombo(): void {
    this.comboStep = 0;
    this.lastLane = null;
    this.lastComboAt = null;
  }

  private advanceCombo(lane: ComboLane): { stepIndex: number; semitones: number } {
    const currentTime = this.now();
    const expired = this.lastComboAt === null || currentTime - this.lastComboAt > this.decayMs;
    if (this.lastLane !== lane || expired) {
      this.comboStep = 0;
    }
    const stepIndex = this.comboStep;
    const clampedIndex = Math.min(stepIndex, this.semitones.length - 1);
    const semitones = this.semitones[clampedIndex] ?? 0;
    this.comboStep = stepIndex + 1;
    this.lastLane = lane;
    this.lastComboAt = currentTime;
    return { stepIndex, semitones };
  }
}

/** 全局默认建造连击音效单例。 */
export const buildComboAudio = new BuildComboAudio();

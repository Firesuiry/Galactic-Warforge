/**
 * 游戏音频引擎（第 23 轮 3A 音频分支）。
 *
 * 结构：
 * - **总线**：master ← music / ambient / sfx / ui，各自一个 GainNode（设置面板的五个滑条）；
 *   另有 spatial 总线下挂到 sfx，空间衰减与全球视角整体压低只改它。
 * - **采样**：public/assets/audio 下的 Opus 成品（见 develop_tools/audio/build.mjs 与
 *   THIRD_PARTY.md），按需 `decodeAudioData` 懒加载并缓存；同一音效有多个变体，随机挑一个
 *   并做 ±4% 音高 / ±2 dB 音量扰动。
 * - **回退**：采样未加载完（或加载失败）时用程序合成音顶上（`buildSoundSpecs` 的旧语义
 *   原样保留），所以 jsdom / 首帧 / 弱网都不会「没声音」或报错。
 * - **循环声床**：每层（风 / 基地嗡鸣 / 轨道低频）各一路 BufferSource(loop=true) + GainNode，
 *   同时播放、各自增益；消失的层淡出（1.5s）。配乐同机制，切换 3s 交叉淡化。
 *
 * 设计约束（与旧版一致，测试依赖）：
 * - 惰性创建 AudioContext，首次用户手势（pointerdown/keydown 捕获阶段）后 unlock，
 *   unlock 之前所有播放调用静默丢弃。
 * - 静音持久化到 localStorage（sw.audio.muted），音量存 sw.audio.mix。
 * - 同类音效 50ms 窗口内最多播 3 次；静音 / 无 AudioContext / 采样失败都不抛错。
 */

import { AUDIO_MANIFEST } from './audio-manifest';

// ---------- 程序合成规格（回退路径，纯数据） ----------

export interface ToneSpec {
  kind: 'tone';
  freq: number;
  freqEnd?: number;
  type: OscillatorType;
  /** 秒。 */
  duration: number;
  /** 秒，默认 0.005。 */
  attack?: number;
  /** 秒，包络末尾的释放时长，默认整段指数衰减。 */
  release?: number;
  /** 峰值音量（线性，0..1）。 */
  gain: number;
  /** 音分偏移（随机防机械感用）。 */
  detune?: number;
  /** 相对当前的起播延迟（秒），用于和弦/琶音/双脉冲。 */
  delay?: number;
}

export interface NoiseSpec {
  kind: 'noise';
  duration: number;
  filterFreq: number;
  filterEnd?: number;
  filterType?: BiquadFilterType;
  gain: number;
  attack?: number;
  release?: number;
  delay?: number;
}

export type SoundSpec = ToneSpec | NoiseSpec;

/** 语义音效名（保留旧名 + 第 23 轮扩充 + AAA/DSP 建造触感层）。 */
export type SoundName =
  // 旧名（保持映射语义，测试仍覆盖）
  | 'fire'
  | 'explosion'
  | 'intercept'
  | 'commandOk'
  | 'commandFail'
  | 'buildComplete'
  | 'researchComplete'
  | 'alert'
  | 'uiClick'
  // 开火按炮塔类型
  | 'fireGauss'
  | 'fireLaser'
  | 'fireMissile'
  | 'firePlasma'
  | 'fireGeneric'
  // 战斗
  | 'explosionNear'
  | 'explosionFar'
  | 'hit'
  // 建造与 DSP 触感
  | 'buildPlace'
  | 'buildHeavyPlace'
  | 'buildRotate'
  | 'buildHoverTick'
  | 'beltPlace'
  | 'beltDragTick'
  | 'demolish'
  | 'dismantleTick'
  | 'pipette'
  | 'invalidPlace'
  | 'powerLink'
  | 'constructionComplete'
  // 单位与指令
  | 'unitSelect'
  | 'unitAck'
  | 'orderMove'
  | 'orderAttack'
  | 'notify'
  // UI
  | 'uiHover'
  | 'uiPanelOpen'
  | 'uiPanelClose';

/** DSP 五声音阶递增半音表（用于传送带拖拽、连建与连拆的悦耳音阶爬升）。 */
export const PENTATONIC_SEMITONES = [0, 2, 4, 7, 9, 12, 14, 16, 19] as const;

/** 将步数映射到五声音阶半音偏移（超出表长时钳位到最高音，避免尖锐刺耳）。 */
export function pentatonicSemitone(stepIndex: number): number {
  const safeIndex = Number.isFinite(stepIndex) ? Math.floor(stepIndex) : 0;
  const clamped = Math.min(Math.max(0, safeIndex), PENTATONIC_SEMITONES.length - 1);
  return PENTATONIC_SEMITONES[clamped] ?? 0;
}

/** 计算最终音高倍率：`pitchRate * 2^(semitones / 12)`。 */
export function computePitchMultiplier(pitchRate = 1, semitones = 0): number {
  const safeRate = Number.isFinite(pitchRate) && pitchRate > 0 ? pitchRate : 1;
  const safeSemitones = Number.isFinite(semitones) ? semitones : 0;
  return safeRate * Math.pow(2, safeSemitones / 12);
}

/** 音效 → 采样清单键（AUDIO_MANIFEST 的 sfx / ui 分组）。 */
export const SAMPLE_KEY: Record<SoundName, { bus: 'sfx' | 'ui'; key: string }> = {
  fire: { bus: 'sfx', key: 'fire-generic' },
  explosion: { bus: 'sfx', key: 'explosion-near' },
  intercept: { bus: 'sfx', key: 'intercept' },
  commandOk: { bus: 'sfx', key: 'command-ok' },
  commandFail: { bus: 'sfx', key: 'command-fail' },
  buildComplete: { bus: 'sfx', key: 'construction-complete' },
  researchComplete: { bus: 'sfx', key: 'research-complete' },
  alert: { bus: 'sfx', key: 'alert' },
  uiClick: { bus: 'ui', key: 'click' },
  fireGauss: { bus: 'sfx', key: 'fire-gauss' },
  fireLaser: { bus: 'sfx', key: 'fire-laser' },
  fireMissile: { bus: 'sfx', key: 'fire-missile' },
  firePlasma: { bus: 'sfx', key: 'fire-plasma' },
  fireGeneric: { bus: 'sfx', key: 'fire-generic' },
  explosionNear: { bus: 'sfx', key: 'explosion-near' },
  explosionFar: { bus: 'sfx', key: 'explosion-far' },
  hit: { bus: 'sfx', key: 'hit' },
  buildPlace: { bus: 'sfx', key: 'build-place' },
  buildHeavyPlace: { bus: 'sfx', key: 'build-place' },
  buildRotate: { bus: 'ui', key: 'click' },
  buildHoverTick: { bus: 'ui', key: 'hover' },
  demolish: { bus: 'sfx', key: 'demolish' },
  dismantleTick: { bus: 'sfx', key: 'demolish' },
  beltPlace: { bus: 'sfx', key: 'belt-place' },
  beltDragTick: { bus: 'sfx', key: 'belt-place' },
  pipette: { bus: 'ui', key: 'click' },
  invalidPlace: { bus: 'sfx', key: 'build-place' },
  powerLink: { bus: 'sfx', key: 'notify' },
  constructionComplete: { bus: 'sfx', key: 'construction-complete' },
  unitSelect: { bus: 'sfx', key: 'unit-select' },
  unitAck: { bus: 'sfx', key: 'unit-ack' },
  orderMove: { bus: 'sfx', key: 'order-move' },
  orderAttack: { bus: 'sfx', key: 'order-attack' },
  notify: { bus: 'sfx', key: 'notify' },
  uiHover: { bus: 'ui', key: 'hover' },
  uiPanelOpen: { bus: 'ui', key: 'panel-open' },
  uiPanelClose: { bus: 'ui', key: 'panel-close' },
};

export interface BuildSoundOptions {
  /** explosion 专用：大爆炸（击毁）更久更沉。 */
  big?: boolean;
  /** 注入随机源便于测试（默认 Math.random）。 */
  random?: () => number;
}

/** 战斗音效的随机 detune 幅度（±30 音分）。 */
const COMBAT_DETUNE_CENTS = 30;

/**
 * 语义音效 → 合成参数映射（纯函数，采样缺失时的回退）。
 * 音量克制：单音 peak 均 ≤ 0.22；除大爆炸（0.8s）外所有音效总时长 < 1s。
 */
export function buildSoundSpecs(name: SoundName, options: BuildSoundOptions = {}): SoundSpec[] {
  const random = options.random ?? Math.random;
  const combatDetune = () => Math.round((random() - 0.5) * 2 * COMBAT_DETUNE_CENTS);

  switch (name) {
    case 'fire':
    case 'fireGeneric':
    case 'fireGauss':
    case 'fireLaser':
    case 'fireMissile':
    case 'firePlasma':
      // 开火：短促下滑音（各类型只在音高/波形上区分）
      return [
        {
          kind: 'tone',
          type: name === 'firePlasma' ? 'square' : 'sawtooth',
          freq: name === 'fireGauss' ? 900 : name === 'fireLaser' ? 1250 : name === 'firePlasma' ? 480 : 720,
          freqEnd: 160,
          duration: 0.15,
          gain: 0.16,
          detune: combatDetune(),
        },
      ];
    case 'explosion':
    case 'explosionNear':
    case 'explosionFar': {
      const big = options.big === true;
      const far = name === 'explosionFar';
      const specs: SoundSpec[] = [
        {
          kind: 'noise',
          duration: big ? 0.8 : far ? 0.55 : 0.4,
          filterFreq: big ? 4200 : far ? 1400 : 2600,
          filterEnd: big ? 120 : far ? 180 : 240,
          filterType: 'lowpass',
          gain: big ? 0.2 : 0.18,
        },
      ];
      if (big) {
        specs.push({ kind: 'tone', type: 'sine', freq: 110, freqEnd: 38, duration: 0.6, gain: 0.18 });
      }
      return specs;
    }
    case 'intercept':
      return [
        { kind: 'tone', type: 'square', freq: 2400, freqEnd: 1700, duration: 0.08, gain: 0.1, detune: combatDetune() },
      ];
    case 'hit':
      return [
        { kind: 'noise', duration: 0.12, filterFreq: 3200, filterEnd: 900, filterType: 'bandpass', gain: 0.14 },
      ];
    case 'commandOk':
      return [
        { kind: 'tone', type: 'sine', freq: 660, duration: 0.07, gain: 0.14 },
        { kind: 'tone', type: 'sine', freq: 880, duration: 0.1, gain: 0.14, delay: 0.07 },
      ];
    case 'commandFail':
      return [
        { kind: 'tone', type: 'square', freq: 200, freqEnd: 95, duration: 0.24, gain: 0.14 },
      ];
    case 'buildComplete':
    case 'constructionComplete':
      return [523.25, 659.25, 783.99].map((freq): ToneSpec => ({
        kind: 'tone', type: 'sine', freq, duration: 0.35, gain: 0.07,
      }));
    case 'researchComplete':
      return [523.25, 659.25, 783.99, 1046.5].map((freq, index): ToneSpec => ({
        kind: 'tone', type: 'triangle', freq, duration: 0.1, gain: 0.12, delay: index * 0.08,
      }));
    case 'alert':
      return [0, 0.16].map((delay): ToneSpec => ({
        kind: 'tone', type: 'square', freq: 740, duration: 0.09, gain: 0.13, delay,
      }));
    case 'notify':
      return [{ kind: 'tone', type: 'sine', freq: 880, duration: 0.12, gain: 0.1 }];
    case 'buildPlace':
      return [
        { kind: 'noise', duration: 0.085, filterFreq: 1850, filterEnd: 680, filterType: 'lowpass', gain: 0.12, attack: 0.002 },
        { kind: 'tone', type: 'triangle', freq: 330, freqEnd: 215, duration: 0.068, attack: 0.003, gain: 0.09 },
      ];
    case 'buildHeavyPlace':
      // 重型建筑（2×2 / 3×3 / 5×5）：深沉液压下潜 + 金属锁扣共鸣
      return [
        { kind: 'tone', type: 'sine', freq: 116, freqEnd: 40, duration: 0.24, attack: 0.004, gain: 0.18 },
        { kind: 'noise', duration: 0.13, filterFreq: 950, filterEnd: 220, filterType: 'lowpass', gain: 0.14, attack: 0.003 },
        { kind: 'tone', type: 'triangle', freq: 340, freqEnd: 235, duration: 0.12, attack: 0.004, delay: 0.024, gain: 0.085 },
      ];
    case 'buildRotate':
      // 机械棘轮清脆咔哒 + 轻微高频金属微光
      return [
        { kind: 'noise', duration: 0.026, filterFreq: 3200, filterEnd: 1400, filterType: 'bandpass', gain: 0.095, attack: 0.002 },
        { kind: 'tone', type: 'triangle', freq: 1480, freqEnd: 1960, duration: 0.032, attack: 0.002, gain: 0.07 },
        { kind: 'tone', type: 'sine', freq: 2640, freqEnd: 3120, duration: 0.042, attack: 0.002, delay: 0.008, gain: 0.05 },
      ];
    case 'buildHoverTick':
      // 极轻全息网格微滴答（低音量、高频短促，不刺耳）
      return [
        { kind: 'tone', type: 'sine', freq: 1680, freqEnd: 1920, duration: 0.02, attack: 0.002, gain: 0.032 },
        { kind: 'noise', duration: 0.014, filterFreq: 4800, filterEnd: 3200, filterType: 'bandpass', gain: 0.018, attack: 0.002 },
      ];
    case 'beltPlace':
      return [
        { kind: 'noise', duration: 0.08, filterFreq: 2100, filterEnd: 820, filterType: 'lowpass', gain: 0.11, attack: 0.002 },
        { kind: 'tone', type: 'triangle', freq: 520, freqEnd: 660, duration: 0.055, attack: 0.002, gain: 0.075 },
      ];
    case 'beltDragTick':
      // DSP 标志性晶莹五声音阶拖拽声（机械扣合 + D5/A5 晶莹泛音）
      return [
        { kind: 'noise', duration: 0.035, filterFreq: 2600, filterEnd: 1100, filterType: 'bandpass', gain: 0.085, attack: 0.002 },
        { kind: 'tone', type: 'triangle', freq: 587.33, freqEnd: 594, duration: 0.08, attack: 0.002, gain: 0.085 },
        { kind: 'tone', type: 'sine', freq: 880, duration: 0.07, attack: 0.002, delay: 0.005, gain: 0.05 },
      ];
    case 'demolish':
      return [
        { kind: 'noise', duration: 0.09, filterFreq: 1800, filterEnd: 700, filterType: 'lowpass', gain: 0.12 },
      ];
    case 'dismantleTick':
      // 机械拆解清脆酥裂 + 气动弹开（支持连拆音阶递进）
      return [
        { kind: 'noise', duration: 0.055, filterFreq: 2100, filterEnd: 700, filterType: 'bandpass', gain: 0.1, attack: 0.002 },
        { kind: 'tone', type: 'triangle', freq: 440, freqEnd: 245, duration: 0.06, attack: 0.002, delay: 0.008, gain: 0.085 },
        { kind: 'tone', type: 'sine', freq: 170, freqEnd: 95, duration: 0.048, attack: 0.003, gain: 0.065 },
      ];
    case 'pipette':
      // 吸管/声呐取样双音上扬短啾
      return [
        { kind: 'tone', type: 'sine', freq: 784, freqEnd: 1175, duration: 0.048, attack: 0.003, gain: 0.085 },
        { kind: 'tone', type: 'sine', freq: 1568, duration: 0.055, attack: 0.002, delay: 0.032, gain: 0.065 },
      ];
    case 'invalidPlace':
      // 柔和低沉双闷响（纯正弦 + 轻低通，绝不用刺耳方波蜂鸣）
      return [
        { kind: 'tone', type: 'sine', freq: 158, freqEnd: 94, duration: 0.068, attack: 0.005, gain: 0.13 },
        { kind: 'tone', type: 'sine', freq: 124, freqEnd: 74, duration: 0.085, attack: 0.005, delay: 0.078, gain: 0.11 },
        { kind: 'noise', duration: 0.045, filterFreq: 380, filterEnd: 140, filterType: 'lowpass', gain: 0.045, attack: 0.004 },
      ];
    case 'powerLink':
      // 电力感应塔连网：轻电弧咔嗒 + 谐波嗡鸣
      return [
        { kind: 'noise', duration: 0.038, filterFreq: 3600, filterEnd: 1700, filterType: 'bandpass', gain: 0.07, attack: 0.002 },
        { kind: 'tone', type: 'sine', freq: 220, freqEnd: 330, duration: 0.15, attack: 0.006, gain: 0.075 },
        { kind: 'tone', type: 'triangle', freq: 660, freqEnd: 880, duration: 0.095, attack: 0.004, delay: 0.014, gain: 0.055 },
      ];
    case 'unitSelect':
      // 单位/小队选中：清脆战术确认双谐波短啾
      return [
        { kind: 'tone', type: 'sine', freq: 880, freqEnd: 1175, duration: 0.045, attack: 0.002, gain: 0.085 },
        { kind: 'tone', type: 'sine', freq: 1760, duration: 0.038, attack: 0.002, delay: 0.02, gain: 0.05 },
      ];
    case 'unitAck':
      return [{ kind: 'tone', type: 'sine', freq: 990, duration: 0.05, gain: 0.08 }];
    case 'orderMove':
    case 'orderAttack':
      return [{ kind: 'tone', type: 'triangle', freq: 720, freqEnd: 900, duration: 0.08, gain: 0.1 }];
    case 'uiClick':
    case 'uiHover':
      return [
        { kind: 'tone', type: 'square', freq: 1250, duration: 0.03, gain: 0.07 },
      ];
    case 'uiPanelOpen':
    case 'uiPanelClose':
      return [
        { kind: 'tone', type: 'sine', freq: 520, freqEnd: 780, duration: 0.08, gain: 0.08 },
      ];
  }
}

/** 叠加在 .ogg 采样上的程序合成层（保证有/无资源文件时都有丰富触感与体量）。 */
const TACTILE_SYNTH_LAYERS = {
  buildRotate: [
    { kind: 'noise', duration: 0.022, filterFreq: 3400, filterEnd: 1650, filterType: 'bandpass', gain: 0.07, attack: 0.002 },
    { kind: 'tone', type: 'triangle', freq: 2180, freqEnd: 2760, duration: 0.038, attack: 0.002, gain: 0.055 },
  ],
  beltDragTick: [
    { kind: 'tone', type: 'triangle', freq: 587.33, freqEnd: 594, duration: 0.075, attack: 0.002, gain: 0.068 },
    { kind: 'tone', type: 'sine', freq: 880, duration: 0.065, attack: 0.002, delay: 0.004, gain: 0.042 },
  ],
  buildHeavyPlace: [
    { kind: 'tone', type: 'sine', freq: 116, freqEnd: 40, duration: 0.24, attack: 0.004, gain: 0.18 },
    { kind: 'tone', type: 'triangle', freq: 185, freqEnd: 68, duration: 0.14, attack: 0.003, gain: 0.1 },
    { kind: 'tone', type: 'triangle', freq: 340, freqEnd: 235, duration: 0.12, attack: 0.004, delay: 0.024, gain: 0.075 },
  ],
  pipette: [
    { kind: 'tone', type: 'sine', freq: 784, freqEnd: 1175, duration: 0.048, attack: 0.003, gain: 0.08 },
    { kind: 'tone', type: 'sine', freq: 1568, duration: 0.055, attack: 0.002, delay: 0.032, gain: 0.06 },
  ],
  dismantleTick: [
    { kind: 'noise', duration: 0.052, filterFreq: 2100, filterEnd: 700, filterType: 'bandpass', gain: 0.075, attack: 0.002 },
    { kind: 'tone', type: 'triangle', freq: 440, freqEnd: 245, duration: 0.058, attack: 0.002, delay: 0.008, gain: 0.068 },
  ],
  unitSelect: [
    { kind: 'tone', type: 'sine', freq: 1320, freqEnd: 1760, duration: 0.036, attack: 0.002, delay: 0.012, gain: 0.04 },
  ],
} as const satisfies Record<string, readonly SoundSpec[]>;

// ---------- 限流（纯逻辑，便于测试） ----------

export interface SoundRateLimiter {
  /** nowMs 时刻 key 类音效是否允许播放（窗口内计数 +1）；可覆盖窗口/次数。 */
  allow(key: string, nowMs: number, windowMs?: number, maxPlays?: number): boolean;
}

/** 同类音效 windowMs 毫秒内最多播 maxPlays 次，超出的直接丢弃。 */
export function createRateLimiter(windowMs = 50, maxPlays = 3): SoundRateLimiter {
  const buckets = new Map<string, { windowStart: number; count: number }>();
  return {
    allow(key, nowMs, customWindowMs, customMaxPlays) {
      const window = customWindowMs ?? windowMs;
      const max = customMaxPlays ?? maxPlays;
      const bucket = buckets.get(key);
      if (!bucket || nowMs - bucket.windowStart >= window) {
        buckets.set(key, { windowStart: nowMs, count: 1 });
        return true;
      }
      if (bucket.count >= max) {
        return false;
      }
      bucket.count += 1;
      return true;
    },
  };
}

// ---------- 混音设置 ----------

export type MixBus = 'master' | 'music' | 'ambient' | 'sfx' | 'ui';

export interface MixSettings {
  master: number;
  music: number;
  ambient: number;
  sfx: number;
  ui: number;
}

/** 默认混音：音乐 .35（契约 §7），其余 1。 */
export const DEFAULT_MIX: MixSettings = { master: 1, music: 0.35, ambient: 0.6, sfx: 1, ui: 0.8 };

const MIX_STORAGE_KEY = 'sw.audio.mix';
const MUTED_STORAGE_KEY = 'sw.audio.muted';
const MIN_GAIN = 0.0001;

function readPersistedMix(): MixSettings {
  try {
    const raw = globalThis.localStorage?.getItem(MIX_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_MIX };
    const parsed = JSON.parse(raw) as Partial<MixSettings>;
    return {
      master: clamp01(parsed.master ?? DEFAULT_MIX.master),
      music: clamp01(parsed.music ?? DEFAULT_MIX.music),
      ambient: clamp01(parsed.ambient ?? DEFAULT_MIX.ambient),
      sfx: clamp01(parsed.sfx ?? DEFAULT_MIX.sfx),
      ui: clamp01(parsed.ui ?? DEFAULT_MIX.ui),
    };
  } catch {
    return { ...DEFAULT_MIX };
  }
}

function clamp01(value: number) {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | undefined {
  const scope = globalThis as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

function isAudioSupported(): boolean {
  return getAudioContextCtor() !== undefined;
}

function readPersistedMuted(): boolean {
  try {
    return globalThis.localStorage?.getItem(MUTED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function persistMuted(next: boolean) {
  try {
    globalThis.localStorage?.setItem(MUTED_STORAGE_KEY, next ? '1' : '0');
  } catch {
    // 隐私模式等 localStorage 不可用时静默忽略
  }
}

function persistMix(next: MixSettings) {
  try {
    globalThis.localStorage?.setItem(MIX_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 同上
  }
}

let context: AudioContext | null = null;
let masterGain: GainNode | null = null;
/** 五条总线（master 之外的四条挂到 master 上；spatial 挂到 sfx 上）。 */
let busGains: Record<Exclude<MixBus, 'master'>, GainNode> | null = null;
let spatialGain: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
let unlocked = false;
let muted = readPersistedMuted();
let mix: MixSettings = readPersistedMix();
/** 空间化总衰减（dB）：全球视角整体 −10 dB，贴地视角 0。 */
let spatialTrimDb = 0;
const limiter = createRateLimiter();
/** 播放诊断计数（window.__swAudio.diag）。 */
let sceneTicks = 0;
/** 音频场景 hook 每次 apply 调一次（诊断用）。 */
export function noteSceneTick() {
  sceneTicks += 1;
}
export interface AudioPlayRecord {
  name: SoundName;
  at: number;
  pitchRate: number;
  semitones: number;
  playbackRate: number;
  viaSample: boolean;
  hasSynthLayer: boolean;
}

const MAX_RECENT_PLAYS = 64;
const playCounts: Partial<Record<SoundName, number>> = {};
const recentPlays: AudioPlayRecord[] = [];

function recordPlay(entry: AudioPlayRecord) {
  playCounts[entry.name] = (playCounts[entry.name] ?? 0) + 1;
  recentPlays.push(entry);
  if (recentPlays.length > MAX_RECENT_PLAYS) {
    recentPlays.shift();
  }
}

const diag = {
  playCalls: 0,
  skippedUnsupported: 0,
  skippedMuted: 0,
  skippedLocked: 0,
  skippedLimited: 0,
  skippedSuspended: 0,
  samplePlays: 0,
  sampleMisses: 0,
  skippedInaudible: 0,
  synthLayerPlays: 0,
};
/** 采样缓存：路径 → 已解码 AudioBuffer；解码中 / 失败的路径记在下面两张表里。 */
const sampleCache = new Map<string, AudioBuffer>();
const samplesLoading = new Set<string>();
const samplesFailed = new Set<string>();

function now(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function dbToGain(db: number) {
  return 10 ** (db / 20);
}

function ensureContext(): AudioContext | null {
  if (context) {
    return context;
  }
  const Ctor = getAudioContextCtor();
  if (!Ctor) {
    return null;
  }
  context = new Ctor();
  masterGain = context.createGain();
  masterGain.connect(context.destination);
  busGains = {
    music: context.createGain(),
    ambient: context.createGain(),
    sfx: context.createGain(),
    ui: context.createGain(),
  };
  for (const gain of Object.values(busGains)) gain.connect(masterGain);
  spatialGain = context.createGain();
  spatialGain.connect(busGains.sfx);
  applyMixGains();
  return context;
}

/** 把 mix 设置写到各总线（master 乘静音）。 */
function applyMixGains() {
  if (!masterGain || !busGains) return;
  masterGain.gain.value = muted ? 0 : mix.master;
  busGains.music.gain.value = mix.music;
  busGains.ambient.gain.value = mix.ambient;
  busGains.sfx.gain.value = mix.sfx;
  busGains.ui.gain.value = mix.ui;
  if (spatialGain) spatialGain.gain.value = dbToGain(spatialTrimDb);
}

// ---------- 对外控制 API ----------

export function setMuted(next: boolean) {
  muted = next;
  persistMuted(next);
  applyMixGains();
}

export function isMuted(): boolean {
  return muted;
}

export function getMix(): MixSettings {
  return { ...mix };
}

export function setMix(patch: Partial<MixSettings>) {
  mix = {
    master: clamp01(patch.master ?? mix.master),
    music: clamp01(patch.music ?? mix.music),
    ambient: clamp01(patch.ambient ?? mix.ambient),
    sfx: clamp01(patch.sfx ?? mix.sfx),
    ui: clamp01(patch.ui ?? mix.ui),
  };
  persistMix(mix);
  applyMixGains();
  if (musicCurrent) applyMusicLevel();
}

/** 空间化总衰减：全球视角 −10 dB（见 features/audio/spatial.ts）。 */
export function setSpatialTrimDb(db: number) {
  spatialTrimDb = db;
  if (spatialGain) spatialGain.gain.value = dbToGain(spatialTrimDb);
}

/**
 * 用户手势内调用：创建（如需）并 resume AudioContext。
 * 之后所有 sfx.* 播放才生效；未调用前播放一律静默丢弃。
 */
export function unlockAudio() {
  const ctx = ensureContext();
  if (!ctx) {
    return;
  }
  const wasUnlocked = unlocked;
  unlocked = true;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  // 首次解锁后补起已经「想要」的声床/配乐：离开行星页时 hook 已经 setAmbientLayers 过
  // （用户在银河/恒星系页第一次点击才解锁），reconcile 在解锁前是 no-op，这里要补一次。
  if (!wasUnlocked) tickAudioLoops();
}

export function isUnlocked() {
  return unlocked;
}

// ---------- 合成原语（回退路径） ----------

/** 指数包络：attack 升到 peak → 保持到 duration-release → 释放到 ~0。 */
function applyEnvelope(
  param: AudioParam,
  startAt: number,
  peak: number,
  duration: number,
  attack?: number,
  release?: number,
) {
  const attackTime = Math.min(Math.max(attack ?? 0.005, 0.002), duration);
  const releaseTime = Math.min(Math.max(release ?? duration, 0.01), duration);
  const peakGain = Math.max(peak, MIN_GAIN);
  param.setValueAtTime(MIN_GAIN, startAt);
  param.exponentialRampToValueAtTime(peakGain, startAt + attackTime);
  param.setValueAtTime(peakGain, startAt + Math.max(attackTime, duration - releaseTime));
  param.exponentialRampToValueAtTime(MIN_GAIN, startAt + duration);
}

function getNoiseBuffer(ctx: AudioContext): AudioBuffer {
  if (!noiseBuffer) {
    const buffer = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < channel.length; i += 1) {
      channel[i] = Math.random() * 2 - 1;
    }
    noiseBuffer = buffer;
  }
  return noiseBuffer;
}

function scheduleTone(
  ctx: AudioContext,
  spec: ToneSpec,
  destination: AudioNode,
  pitchMultiplier = 1,
  gainScale = 1,
) {
  const startAt = ctx.currentTime + (spec.delay ?? 0);
  const oscillator = ctx.createOscillator();
  oscillator.type = spec.type;
  const freq = Math.max(1, spec.freq * pitchMultiplier);
  oscillator.frequency.setValueAtTime(freq, startAt);
  if (spec.freqEnd !== undefined) {
    const freqEnd = Math.max(1, spec.freqEnd * pitchMultiplier);
    oscillator.frequency.exponentialRampToValueAtTime(freqEnd, startAt + spec.duration);
  }
  if (spec.detune) {
    oscillator.detune.setValueAtTime(spec.detune, startAt);
  }
  const gain = ctx.createGain();
  const peak = gainScale === 1 ? spec.gain : Math.min(0.4, Math.max(MIN_GAIN, spec.gain * gainScale));
  applyEnvelope(gain.gain, startAt, peak, spec.duration, spec.attack, spec.release);
  oscillator.connect(gain);
  gain.connect(destination);
  oscillator.start(startAt);
  oscillator.stop(startAt + spec.duration + 0.05);
  oscillator.onended = () => {
    oscillator.disconnect();
    gain.disconnect();
  };
}

function scheduleNoiseBurst(
  ctx: AudioContext,
  spec: NoiseSpec,
  destination: AudioNode,
  pitchMultiplier = 1,
  gainScale = 1,
) {
  const startAt = ctx.currentTime + (spec.delay ?? 0);
  const source = ctx.createBufferSource();
  source.buffer = getNoiseBuffer(ctx);
  source.loop = true;
  const filter = ctx.createBiquadFilter();
  filter.type = spec.filterType ?? 'lowpass';
  const filterScale = pitchMultiplier === 1 ? 1 : Math.sqrt(pitchMultiplier);
  const filterFreq = Math.min(16000, Math.max(10, spec.filterFreq * filterScale));
  filter.frequency.setValueAtTime(filterFreq, startAt);
  if (spec.filterEnd !== undefined) {
    const filterEnd = Math.min(16000, Math.max(10, spec.filterEnd * filterScale));
    filter.frequency.exponentialRampToValueAtTime(filterEnd, startAt + spec.duration);
  }
  const gain = ctx.createGain();
  const peak = gainScale === 1 ? spec.gain : Math.min(0.4, Math.max(MIN_GAIN, spec.gain * gainScale));
  applyEnvelope(gain.gain, startAt, peak, spec.duration, spec.attack, spec.release);
  source.connect(filter);
  filter.connect(gain);
  gain.connect(destination);
  source.start(startAt);
  source.stop(startAt + spec.duration + 0.05);
  source.onended = () => {
    source.disconnect();
    filter.disconnect();
    gain.disconnect();
  };
}

function scheduleSynthSpecs(
  ctx: AudioContext,
  specs: readonly SoundSpec[],
  destination: AudioNode,
  pitchMultiplier = 1,
  volumeDb = 0,
  pan = 0,
) {
  if (specs.length === 0) return;
  const gainScale = volumeDb === 0 ? 1 : dbToGain(volumeDb);
  let target: AudioNode = destination;
  let panner: StereoPannerNode | null = null;
  if (pan !== 0 && typeof ctx.createStereoPanner === 'function') {
    panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-1, Math.min(1, pan));
    panner.connect(destination);
    target = panner;
  }
  specs.forEach((spec) => {
    if (spec.kind === 'tone') {
      scheduleTone(ctx, spec, target, pitchMultiplier, gainScale);
    } else {
      scheduleNoiseBurst(ctx, spec, target, pitchMultiplier, gainScale);
    }
  });
}

// ---------- 采样加载 ----------

/** 已加载的采样数 / 已发起加载数（调试与测试用）。 */
let samplesLoaded = 0;
let samplesRequested = 0;

/**
 * 取一条采样的 AudioBuffer；未加载时发起加载并返回 null（调用方回退合成音）。
 * 加载失败只记一次警告、之后不再重试，避免弱网下每次播放都打一发请求。
 */
function getSample(ctx: AudioContext, path: string): AudioBuffer | null {
  const cached = sampleCache.get(path);
  if (cached) return cached;
  if (samplesLoading.has(path) || samplesFailed.has(path)) return null;
  samplesLoading.add(path);
  samplesRequested += 1;
  void (async () => {
    try {
      const response = await fetch(path);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      // 显式 copy：部分浏览器下 fetch 的 ArrayBuffer 是 detachable，decodeAudioData 会
      // 把它转移走，后续同 buffer 复用会报「已 detach」——这里给解码器一份独立副本。
      sampleCache.set(path, await ctx.decodeAudioData(bytes.slice(0)));
      samplesLoaded += 1;
    } catch (error) {
      samplesFailed.add(path);
      console.warn(`[audio] 采样加载失败，回退合成音：${path}`, error);
    } finally {
      samplesLoading.delete(path);
    }
  })();
  return null;
}

/** 预加载若干采样（页面切换时调，避免首次播放回退）。 */
export function preloadSamples(paths: readonly string[]) {
  const ctx = ensureContext();
  if (!ctx) return;
  for (const path of paths) getSample(ctx, path);
}

/**
 * 调试探针（E2E/真机排查用）：`window.__swAudio` 暴露解锁/采样/循环/空间与触感播放状态。
 * 只读；生产构建也在（几十字节，试玩驱动依赖它核对「音频真的在跑」）。
 */
function publishProbe() {
  if (typeof window === 'undefined') return;
  (window as unknown as { __swAudio?: unknown }).__swAudio = {
    get unlocked() { return unlocked; },
    get muted() { return muted; },
    get contextState() { return context?.state ?? null; },
    get mix() { return { ...mix }; },
    get samples() { return { loaded: samplesLoaded, requested: samplesRequested }; },
    get ambient() { return ambientCurrent.map((voice) => voice.name); },
    get music() { return musicCurrent?.name ?? null; },
    /** 想要（等待采样）的声床/配乐（加载完成前 ambient/music 仍是空的）。 */
    get wantedAmbient() { return ambientWanted.map((layer) => layer.name); },
    /** 各声床层的实际电平（验收：贴地 + 40 台运行建筑时风与机械都 > 0）。 */
    get ambientLevels() { return getAmbientLevels(); },
    /** 场景 hook 调过几次 apply（排查「hook 没跑」与「采样没就绪」）。 */
    get sceneTicks() { return sceneTicks; },
    get wantedMusic() { return musicWanted?.name ?? null; },
    get spatialTrimDb() { return spatialTrimDb; },
    /** 已缓存的采样路径（验收：页面切过去后应当有 sfx/ui/ambient/music）。 */
    get cachedSamples() { return [...sampleCache.keys()].map((path) => path.replace(/^\/assets\/audio\//, '')); },
    get diag() { return { ...diag }; },
    /** 语义音效 API 引用与方法清单（E2E 验收可用）。 */
    get sfx() { return sfx; },
    get sfxMethods() { return Object.keys(sfx); },
    /** 按语义音效名统计的实际播放次数（不含被静音/未解锁/限流拦截的调用）。 */
    get counts() { return { ...playCounts }; },
    /** 最近 64 次实际播放记录（含音高半音与 playbackRate，便于 E2E 校验音阶递进与无双声）。 */
    get recentPlays() { return [...recentPlays]; },
    get lastPlay() { return recentPlays.at(-1) ?? null; },
    resetPlayLog() {
      recentPlays.length = 0;
      (Object.keys(playCounts) as SoundName[]).forEach((key) => {
        delete playCounts[key];
      });
    },
  };
}

publishProbe();

/** 测试用：清空采样缓存与统计。 */
export function resetSampleCacheForTests() {
  sampleCache.clear();
  samplesLoading.clear();
  samplesFailed.clear();
  samplesLoaded = 0;
  samplesRequested = 0;
}

function manifestPaths(bus: 'sfx' | 'ui', key: string): readonly string[] {
  const group = bus === 'sfx' ? AUDIO_MANIFEST.sfx : AUDIO_MANIFEST.ui;
  return (group as Record<string, readonly string[]>)[key] ?? [];
}

// ---------- 播放入口 ----------

export interface PitchPlayOptions {
  /**
   * 空间参数（由 features/audio/spatial.ts 算好）——仅 sfx 用；缺省为非空间音。
   * `audible: false` = 超过 60 格，引擎直接丢弃（不占限流窗口以外的资源）。
   * 没有 tile（实体反查不到、按画面外处理）时只套用 volumeDb / pan。
   */
  spatial?: {
    audible?: boolean;
    tile?: { x: number; y: number };
    volumeDb: number;
    pan: number;
    distance?: number;
  } | null;
  /** 线性播放速率倍率（默认 1，最终 `playbackRate = pitchRate * 2^(semitones / 12)`）。 */
  pitchRate?: number;
  /** 半音偏移（相对 pitchRate 再乘 `2^(semitones / 12)`，用于五声音阶连击）。 */
  semitones?: number;
  /** 额外音量增益（dB，默认 0）。 */
  volumeDb?: number;
}

export interface PlayOptions extends PitchPlayOptions {
  /** 覆盖总线（默认按 SAMPLE_KEY）。 */
  bus?: 'sfx' | 'ui';
  /** 命中 .ogg 采样时同步叠加的程序合成层（低频液压冲击 / 金属微光 / 晶莹泛音）。 */
  synthLayer?: readonly SoundSpec[];
  /** 强制只走程序合成（不触发旧 .ogg 采样，确保柔和双闷响等提示音纯净无杂音）。 */
  synthOnly?: boolean;
}

interface InternalPlayOptions extends PlayOptions {
  big?: boolean;
  /** 仅微调 .ogg 采样层的电平（dB），不压低叠加的 `synthLayer` 或回退合成音。 */
  sampleVolumeDb?: number;
  /** 覆盖默认限流窗口与次数（如连拖传送带放宽窗口、悬停收紧窗口）。 */
  rateLimit?: { windowMs: number; maxPlays: number };
}

/** 走 spatial 子总线（受全球视角 −10 dB）的战斗音效。 */
const COMBAT_SOUNDS: ReadonlySet<SoundName> = new Set<SoundName>([
  'fire', 'fireGauss', 'fireLaser', 'fireMissile', 'firePlasma', 'fireGeneric',
  'explosion', 'explosionNear', 'explosionFar', 'intercept', 'hit',
]);

/** 爆炸近/远分档的距离阈值（格，距画面中心）。 */
export const EXPLOSION_NEAR_TILES = 12;

/** 随机扰动幅度（契约：音高 ±4%，音量 ±2 dB）。 */
const PITCH_JITTER = 0.04;
const VOLUME_JITTER_DB = 2;

function playSample(
  ctx: AudioContext,
  _path: string,
  buffer: AudioBuffer,
  destination: AudioNode,
  random: () => number,
  volumeDb: number,
  pan: number,
  pitchOptions?: { pitchRate?: number; semitones?: number; pitchJitter?: number },
): number {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const baseRate = computePitchMultiplier(pitchOptions?.pitchRate, pitchOptions?.semitones);
  const hasExplicitPitch = pitchOptions?.pitchRate !== undefined || pitchOptions?.semitones !== undefined;
  const jitterAmount = pitchOptions?.pitchJitter ?? (hasExplicitPitch ? 0 : PITCH_JITTER);
  const playbackRate = Math.max(
    0.25,
    Math.min(4, baseRate * (1 + (random() - 0.5) * 2 * jitterAmount)),
  );
  source.playbackRate.value = playbackRate;
  const gain = ctx.createGain();
  const volumeJitter = jitterAmount > 0 ? (random() - 0.5) * 2 * VOLUME_JITTER_DB : 0;
  gain.gain.value = dbToGain(volumeDb + volumeJitter);
  source.connect(gain);
  let panner: StereoPannerNode | null = null;
  if (typeof ctx.createStereoPanner === 'function') {
    panner = ctx.createStereoPanner();
    panner.pan.value = Math.max(-1, Math.min(1, pan));
    gain.connect(panner);
    panner.connect(destination);
  } else {
    gain.connect(destination);
  }
  source.start();
  source.onended = () => {
    source.disconnect();
    gain.disconnect();
    panner?.disconnect();
  };
  return playbackRate;
}

function play(name: SoundName, options?: InternalPlayOptions) {
  // 诊断计数（window.__swAudio.diag）：排查「点了没声」是没解锁 / 静音 / 限流还是采样没就绪。
  diag.playCalls += 1;
  if (!isAudioSupported()) { diag.skippedUnsupported += 1; return; }
  if (muted) { diag.skippedMuted += 1; return; }
  if (!unlocked) { diag.skippedLocked += 1; return; }
  if (!limiter.allow(name, now(), options?.rateLimit?.windowMs, options?.rateLimit?.maxPlays)) {
    diag.skippedLimited += 1;
    return;
  }
  const ctx = ensureContext();
  if (!ctx || !busGains) {
    return;
  }
  if (ctx.state === 'suspended') {
    // 非手势上下文 resume 可能被拒；本次播放丢弃，下个手势可恢复
    diag.skippedSuspended += 1;
    void ctx.resume().catch(() => {});
    return;
  }
  const target = SAMPLE_KEY[name];
  const resolvedBus = options?.bus ?? target.bus;
  const spatial = options?.spatial ?? null;
  // 全球视角的 −10 dB 只作用于**战斗音**（引擎内的 combat 音效）：这些走 spatial 子总线；
  // 建造 chime / 指令音 / 通知等直接走 sfx 总线，不被压低。
  const destination = resolvedBus === 'ui'
    ? busGains.ui
    : COMBAT_SOUNDS.has(name)
      ? spatialGain ?? busGains.sfx
      : busGains.sfx;
  // 超过 60 格：spatial.ts 给 audible=false，这里直接丢弃（不是「压低到听不见」）。
  if (spatial && resolvedBus === 'sfx' && spatial.audible === false) {
    diag.skippedInaudible += 1;
    return;
  }
  const pitchRate = options?.pitchRate ?? 1;
  const semitones = options?.semitones ?? 0;
  const pitchMultiplier = computePitchMultiplier(pitchRate, semitones);
  const baseVolumeDb = (spatial?.volumeDb ?? 0) + (options?.volumeDb ?? 0);
  const pan = spatial?.pan ?? 0;
  const paths = options?.synthOnly ? [] : manifestPaths(target.bus, target.key);
  if (paths.length > 0) {
    const path = paths[Math.floor(Math.random() * paths.length)] ?? paths[0];
    const buffer = getSample(ctx, path);
    if (buffer) {
      diag.samplePlays += 1;
      const sampleDb = baseVolumeDb + (options?.sampleVolumeDb ?? 0);
      const playbackRate = playSample(
        ctx,
        path,
        buffer,
        destination,
        Math.random,
        sampleDb,
        pan,
        { pitchRate: options?.pitchRate, semitones: options?.semitones },
      );
      const hasSynthLayer = Boolean(options?.synthLayer && options.synthLayer.length > 0);
      if (hasSynthLayer && options?.synthLayer) {
        diag.synthLayerPlays += 1;
        scheduleSynthSpecs(ctx, options.synthLayer, destination, pitchMultiplier, baseVolumeDb, pan);
      }
      recordPlay({
        name,
        at: now(),
        pitchRate,
        semitones,
        playbackRate,
        viaSample: true,
        hasSynthLayer,
      });
      return;
    }
    diag.sampleMisses += 1;
  }
  // 采样未就绪或 synthOnly：程序合成路径（同样遵循音高倍率与音量控制）。
  scheduleSynthSpecs(ctx, buildSoundSpecs(name, options), destination, pitchMultiplier, baseVolumeDb, pan);
  recordPlay({
    name,
    at: now(),
    pitchRate,
    semitones,
    playbackRate: pitchMultiplier,
    viaSample: false,
    hasSynthLayer: false,
  });
}

/** 语义化音效 API：每个都是调好参数的短函数。 */
export const sfx = {
  /** 通用开火（旧名；具体炮塔用 fireGauss/fireLaser/fireMissile/firePlasma）。 */
  fire(spatial?: PlayOptions['spatial']) {
    play('fire', { spatial });
  },
  fireGauss(spatial?: PlayOptions['spatial']) {
    play('fireGauss', { spatial });
  },
  fireLaser(spatial?: PlayOptions['spatial']) {
    play('fireLaser', { spatial });
  },
  fireMissile(spatial?: PlayOptions['spatial']) {
    play('fireMissile', { spatial });
  },
  firePlasma(spatial?: PlayOptions['spatial']) {
    play('firePlasma', { spatial });
  },
  fireGeneric(spatial?: PlayOptions['spatial']) {
    play('fireGeneric', { spatial });
  },
  /** 爆炸；big = 击毁级大爆炸。 */
  explosion(big = false, spatial?: PlayOptions['spatial']) {
    play('explosion', { big, spatial });
  },
  /** 近距爆炸。 */
  explosionNear(spatial?: PlayOptions['spatial']) {
    play('explosionNear', { spatial });
  },
  /** 远距爆炸（低频闷响）。 */
  explosionFar(spatial?: PlayOptions['spatial']) {
    play('explosionFar', { spatial });
  },
  /** 按距画面中心格距分档的爆炸：≤ 12 格近、更远用闷响远档；big 只影响合成回退。 */
  explosionAt(distance: number, spatial?: PlayOptions['spatial'], big = false) {
    play(distance <= EXPLOSION_NEAR_TILES ? 'explosionNear' : 'explosionFar', { big, spatial });
  },
  /** 点防拦截：高频咔哒。 */
  intercept(spatial?: PlayOptions['spatial']) {
    play('intercept', { spatial });
  },
  /** 命中：短促金属声。 */
  hit(spatial?: PlayOptions['spatial']) {
    play('hit', { spatial });
  },
  /** 指令成功：双音上行。 */
  commandOk() {
    play('commandOk');
  },
  /** 指令失败：低音方波下行。 */
  commandFail() {
    play('commandFail');
  },
  /** 建造完成：三音和弦 chime（旧名，等同 constructionComplete）。 */
  buildComplete() {
    play('buildComplete');
  },
  /** 施工完成（落成）。 */
  constructionComplete() {
    play('constructionComplete');
  },
  /** 研究完成：上行琶音。 */
  researchComplete() {
    play('researchComplete');
  },
  /** 告警：双脉冲警示音。 */
  alert() {
    play('alert');
  },
  /** 通知提示。 */
  notify() {
    play('notify');
  },
  /** 建造放置（ghost 确认；支持半音/音高微调用于连建爬升）。 */
  buildPlace(options?: PitchPlayOptions) {
    play('buildPlace', {
      ...options,
      rateLimit: { windowMs: 50, maxPlays: 6 },
    });
  },
  /** 重型建筑落地（2×2 / 3×3 / 5×5）：低频液压冲击 + 金属锁扣共鸣。 */
  buildHeavyPlace(options?: PitchPlayOptions) {
    play('buildHeavyPlace', {
      pitchRate: 0.78,
      ...options,
      synthLayer: TACTILE_SYNTH_LAYERS.buildHeavyPlace,
      rateLimit: { windowMs: 50, maxPlays: 6 },
    });
  },
  /** 旋转建造蓝图（R / Shift+R）：清脆机械棘轮咔哒 + 轻微高频金属微光。 */
  buildRotate(options?: PitchPlayOptions) {
    play('buildRotate', {
      pitchRate: 1.24,
      sampleVolumeDb: -4.5,
      ...options,
      synthLayer: TACTILE_SYNTH_LAYERS.buildRotate,
    });
  },
  /** 建造模式掠过网格：45ms 限流的极轻全息微滴答，永不蜂鸣。 */
  buildHoverTick() {
    if (!limiter.allow('buildHoverTick-slow', now(), 45, 1)) return;
    play('buildHoverTick', { synthOnly: true });
  },
  /** 拆除。 */
  demolish(options?: PitchPlayOptions) {
    play('demolish', options);
  },
  /** 连续/拖拽拆除：清脆机械拆解酥裂 + 音阶递增。 */
  dismantleTick(stepIndex?: number, options?: PitchPlayOptions) {
    const semitones = options?.semitones ?? (stepIndex !== undefined ? pentatonicSemitone(stepIndex) : 0);
    play('dismantleTick', {
      ...options,
      semitones,
      sampleVolumeDb: -3,
      synthLayer: TACTILE_SYNTH_LAYERS.dismantleTick,
      rateLimit: { windowMs: 50, maxPlays: 12 },
    });
  },
  /** 传送带放置。 */
  beltPlace(options?: PitchPlayOptions) {
    play('beltPlace', {
      ...options,
      rateLimit: { windowMs: 50, maxPlays: 8 },
    });
  },
  /** 传送带拖拽步进：DSP 标志性五声音阶递增晶莹机械声。 */
  beltDragTick(stepIndex?: number, options?: PitchPlayOptions) {
    const semitones = options?.semitones ?? (stepIndex !== undefined ? pentatonicSemitone(stepIndex) : 0);
    play('beltDragTick', {
      ...options,
      semitones,
      sampleVolumeDb: -2,
      synthLayer: TACTILE_SYNTH_LAYERS.beltDragTick,
      rateLimit: { windowMs: 50, maxPlays: 12 },
    });
  },
  /** 吸管取样（Q / 中键吸取建筑蓝图）：清脆声呐短啾。 */
  pipette(options?: PitchPlayOptions) {
    play('pipette', {
      pitchRate: 1.42,
      sampleVolumeDb: -6,
      ...options,
      synthLayer: TACTILE_SYNTH_LAYERS.pipette,
    });
  },
  /** 非法落点 / 本地预检拦截：柔和低沉双闷响（绝不用刺耳方波蜂鸣）。 */
  invalidPlace(options?: PitchPlayOptions) {
    play('invalidPlace', { synthOnly: true, ...options });
  },
  /** 电网连接（电线杆接入供电网）：轻电弧咔嗒 + 谐波嗡鸣。 */
  powerLink(options?: PitchPlayOptions) {
    play('powerLink', { synthOnly: true, ...options });
  },
  /** 单位/小队选中：清脆战术确认短啾。 */
  unitSelect(options?: PitchPlayOptions) {
    play('unitSelect', {
      ...options,
      synthLayer: TACTILE_SYNTH_LAYERS.unitSelect,
    });
  },
  /** 单位应答。 */
  unitAck() {
    play('unitAck');
  },
  /** 移动指令。 */
  orderMove() {
    play('orderMove');
  },
  /** 攻击指令。 */
  orderAttack() {
    play('orderAttack');
  },
  /** UI 点按：极短 tick。 */
  uiClick() {
    play('uiClick');
  },
  /** UI 悬停。 */
  uiHover() {
    // 悬停是高频事件：限流窗口更宽（同 50ms 3 次对扫过按钮列太密）。
    if (!limiter.allow('uiHover-slow', now(), 120, 1)) return;
    play('uiHover');
  },
  /** 打开面板。 */
  uiPanelOpen() {
    play('uiPanelOpen');
  },
  /** 关闭面板。 */
  uiPanelClose() {
    play('uiPanelClose');
  },
} as const;

/** 编译期契约：每个 SoundName 都必须有对应的 sfx 方法（notifications 等按名字索引）。 */
const SOUND_API_COVERAGE: Record<SoundName, unknown> = sfx;
void SOUND_API_COVERAGE;

// ---------- 循环声床与配乐 ----------

export type AmbientName = 'wind' | 'factory' | 'space';
export type MusicName = 'calm' | 'tense' | 'combat';

interface LoopVoice {
  source: AudioBufferSourceNode;
  gain: GainNode;
}

/** 正在播放的一路声床（风 / 基地嗡鸣 / 轨道低频各占一路，挂同一个 ambient 总线）。 */
interface AmbientVoice {
  name: AmbientName;
  voice: LoopVoice;
  level: number;
}

/** 想要的声床层（采样未就绪时只记下，tickAudioLoops 补起）。 */
export interface AmbientLayerWanted {
  name: AmbientName;
  level: number;
}

let ambientCurrent: AmbientVoice[] = [];
let musicCurrent: { name: MusicName; voice: LoopVoice; level: number } | null = null;
/** 目标声床层 / 配乐（即使采样未就绪也记下，加载完由 tickAudioLoops 起播）。 */
let ambientWanted: AmbientLayerWanted[] = [];
let musicWanted: { name: MusicName; level: number } | null = null;
let musicTargetLevel = 1;
/** 页面切换交叉淡化（1.5s）/ 配乐状态切换（3s）。 */
export const AMBIENT_CROSSFADE_SECONDS = 1.5;
export const MUSIC_CROSSFADE_SECONDS = 3;

function loopPath(bus: 'ambient' | 'music', name: string) {
  const group = bus === 'ambient' ? AUDIO_MANIFEST.ambient : AUDIO_MANIFEST.music;
  return (group as Record<string, readonly string[]>)[name]?.[0] ?? null;
}

function startLoop(ctx: AudioContext, bus: 'ambient' | 'music', name: string, level: number): LoopVoice | null {
  const path = loopPath(bus, name);
  if (!path) return null;
  const buffer = getSample(ctx, path);
  if (!buffer) return null; // 未就绪：等加载完下一次 setX 再起（调用方每 500ms 刷新一次状态）
  const destination = bus === 'ambient' ? busGains!.ambient : busGains!.music;
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  const gain = ctx.createGain();
  gain.gain.value = 0;
  source.connect(gain);
  gain.connect(destination);
  source.start();
  // 淡入（交叉淡化的一半；旧声床在 fadeOutLoop 里同时淡出）
  gain.gain.linearRampToValueAtTime(level, ctx.currentTime + (bus === 'ambient' ? AMBIENT_CROSSFADE_SECONDS : MUSIC_CROSSFADE_SECONDS));
  return { source, gain };
}

function fadeOutLoop(ctx: AudioContext, voice: LoopVoice, seconds: number) {
  voice.gain.gain.cancelScheduledValues(ctx.currentTime);
  voice.gain.gain.setValueAtTime(voice.gain.gain.value, ctx.currentTime);
  voice.gain.gain.linearRampToValueAtTime(0, ctx.currentTime + seconds);
  voice.source.stop(ctx.currentTime + seconds + 0.05);
  // 循环节点停止后断开：每次切声床/配乐/页面都会换一对节点，不断开会一直挂在总线上。
  voice.source.onended = () => {
    voice.source.disconnect();
    voice.gain.disconnect();
  };
}

function applyMusicLevel() {
  const ctx = context;
  if (!ctx || !musicCurrent) return;
  musicCurrent.level = musicTargetLevel;
  musicCurrent.voice.gain.gain.setTargetAtTime(musicTargetLevel, ctx.currentTime, 0.2);
}

/**
 * 设置环境声床层（空数组 = 停止）。每层各占一路 BufferSource + GainNode，
 * 同时播放、各自增益（贴地时风与基地嗡鸣叠加）；消失的层 1.5s 淡出，新层 1.5s 淡入。
 */
export function setAmbientLayers(layers: readonly AmbientLayerWanted[]) {
  ambientWanted = layers.map((layer) => ({ name: layer.name, level: clamp01(layer.level) }));
  reconcileAmbient();
}

/**
 * 让实际声床跟上 ambientWanted：采样未就绪时先什么都不做，
 * 由 tickAudioLoops（调用方每 500ms 一次）在加载完后补起。
 */
function reconcileAmbient() {
  if (!isAudioSupported() || !unlocked) return;
  const ctx = ensureContext();
  if (!ctx || !busGains) return;
  const wantedNames = new Set(ambientWanted.map((layer) => layer.name));
  ambientCurrent = ambientCurrent.filter((voice) => {
    if (wantedNames.has(voice.name)) return true;
    fadeOutLoop(ctx, voice.voice, AMBIENT_CROSSFADE_SECONDS);
    return false;
  });
  for (const layer of ambientWanted) {
    const existing = ambientCurrent.find((voice) => voice.name === layer.name);
    if (existing) {
      existing.level = layer.level;
      existing.voice.gain.gain.setTargetAtTime(layer.level, ctx.currentTime, 0.2);
      continue;
    }
    const voice = startLoop(ctx, 'ambient', layer.name, layer.level);
    if (voice) ambientCurrent.push({ name: layer.name, voice, level: layer.level });
  }
}

/** 设置配乐状态（null = 停止）；状态切换走 3s 交叉淡化。 */
export function setMusic(name: MusicName | null, level = 1) {
  musicTargetLevel = name ? clamp01(level) : 0;
  musicWanted = name ? { name, level: musicTargetLevel } : null;
  reconcileMusic();
}

function reconcileMusic() {
  if (!isAudioSupported() || !unlocked) return;
  const ctx = ensureContext();
  if (!ctx || !busGains) return;
  const wanted = musicWanted;
  if (musicCurrent?.name === (wanted?.name ?? null)) {
    applyMusicLevel();
    return;
  }
  if (musicCurrent) {
    fadeOutLoop(ctx, musicCurrent.voice, MUSIC_CROSSFADE_SECONDS);
    musicCurrent = null;
  }
  if (wanted) {
    // 配乐懒加载：进入该状态时才取（low 档不预载，见 features/audio/quality.ts）。
    const voice = startLoop(ctx, 'music', wanted.name, musicTargetLevel);
    if (voice) musicCurrent = { name: wanted.name, voice, level: musicTargetLevel };
  }
}

/**
 * 周期调用（与场景状态刷新同频）：采样加载完成后补起目标声床 / 配乐。
 * 未 unlock / 无 AudioContext 时是 no-op。
 */
export function tickAudioLoops() {
  if (!unlocked) return;
  reconcileAmbient();
  reconcileMusic();
}

export function getAmbientNames(): AmbientName[] {
  return ambientCurrent.map((voice) => voice.name);
}

/** 各声床层当前的目标电平（风 / 机械 / 轨道各一路，测试与探针用）。 */
export function getAmbientLevels(): Partial<Record<AmbientName, number>> {
  return Object.fromEntries(ambientCurrent.map((voice) => [voice.name, voice.level]));
}

export function getMusicName(): MusicName | null {
  return musicCurrent?.name ?? null;
}

/** 测试用：当前声床/配乐状态重置（模块级单例）。 */
export function resetLoopsForTests() {
  ambientCurrent = [];
  musicCurrent = null;
  ambientWanted = [];
  musicWanted = null;
  musicTargetLevel = 1;
  spatialTrimDb = 0;
}

// ---------- 自动播放策略：首次手势解锁 ----------

function handleFirstGesture() {
  unlockAudio();
  if (unlocked && typeof window !== 'undefined') {
    window.removeEventListener('pointerdown', handleFirstGesture, { capture: true });
    window.removeEventListener('keydown', handleFirstGesture, { capture: true });
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', handleFirstGesture, { capture: true });
  window.addEventListener('keydown', handleFirstGesture, { capture: true });
}

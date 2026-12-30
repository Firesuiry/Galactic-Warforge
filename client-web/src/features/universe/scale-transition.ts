import { create } from 'zustand';

export type UniverseScaleLayer = 'planet' | 'system' | 'galaxy';
export type ScaleTransitionDirection = 'in' | 'out';

export interface ScaleBoundaryChargeConfig {
  /** 触发切层所需的累计滚轮增量（标准化像素单位）。 */
  threshold: number;
  /** 停止滚动后蓄力衰减归零的时间窗口（ms）。 */
  decayMs: number;
  /** 单次滚轮事件计入蓄力的最大步进，避免鼠标一格猛滚直接误触。 */
  maxStepPerEvent: number;
  /** 切层后的强制冷却时间（ms），防止一次惯性滚轮穿透两层。 */
  cooldownMs: number;
  /** 冷却期后仍判定为同一次惯性滚轮的最大事件间隔（ms）。 */
  inertiaGapMs: number;
  /** 惯性锁的最长持续时间（ms），确保短暂停顿或超时后可正常再次切层。 */
  maxInertiaLockMs: number;
}

export const DEFAULT_SCALE_CHARGE_CONFIG: ScaleBoundaryChargeConfig = {
  threshold: 220,
  decayMs: 380,
  maxStepPerEvent: 120,
  cooldownMs: 450,
  inertiaGapMs: 110,
  maxInertiaLockMs: 950,
};

export interface ScaleWheelSample {
  /** 标准化后的滚轮 deltaY（>0 缩小/拉远 out，<0 放大/钻入 in）。 */
  deltaY: number;
  /** 当前相机是否处于可切层的边界状态。 */
  atBoundary: boolean;
  /** 允许触发的方向（out=拉远升层，in=放大钻入）。 */
  boundaryDirection: ScaleTransitionDirection;
  /** 当前时间戳（ms）。 */
  nowMs: number;
  /** `?freeze=1` 冻结模式：完全禁用自动切层。 */
  frozen?: boolean;
  /** 修饰键（如 Alt+Wheel 建造旋转）或非画布面板滚动时禁用。 */
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  inPanel?: boolean;
}

export interface ScaleWheelResult {
  progress: number;
  direction: ScaleTransitionDirection | null;
  triggered: boolean;
  blockedByCooldown: boolean;
}

export interface UniverseEntryHandoff {
  from: UniverseScaleLayer;
  to: UniverseScaleLayer;
  direction: ScaleTransitionDirection;
  planetId?: string;
  systemId?: string;
  atMs: number;
}

export interface UniverseTransitionEffect {
  from: UniverseScaleLayer;
  to: UniverseScaleLayer;
  direction: ScaleTransitionDirection;
  seq: number;
}

export interface UniverseChargeHudState {
  progress: number;
  direction: ScaleTransitionDirection;
  label: string;
}

/** 将不同 deltaMode 的浏览器滚轮事件标准化为像素级 deltaY。 */
export function normalizeWheelDeltaY(event: Pick<WheelEvent, 'deltaY' | 'deltaMode'>): number {
  if (!Number.isFinite(event.deltaY)) return 0;
  if (event.deltaMode === 1) return event.deltaY * 32;
  if (event.deltaMode === 2) return event.deltaY * 400;
  return event.deltaY;
}

/** 检查 URL 是否处于 `?freeze=1` 确定性冻结模式。 */
export function isUniverseTransitionFrozen(search?: string): boolean {
  const raw = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  return new URLSearchParams(raw).has('freeze');
}

/** 检查系统是否偏好减少动效。 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const PANEL_EXCLUDE_SELECTOR = [
  '[role="dialog"]',
  '[role="menu"]',
  'aside',
  'nav',
  'input',
  'textarea',
  'select',
  '.map-drawer',
  '.planet-sidebar',
  '.planet-title-chip',
  '.planet-build-bar',
  '.planet-minimap',
  '.planet-layer-panel',
  '.starmap-card',
  '.starmap-hud__top',
  '.starmap-fleet-bar-wrap',
  '.system-orbit__selection',
  '.system-orbit__telemetry',
  '.system-orbit__bodies',
  '.system-orbit__tools',
  '.system-orbit__heading',
  '.top-nav',
].join(', ');

/**
 * 判定滚轮事件是否落在可触发跨层缩放的纯地图画布上：
 * - 排除修饰键（Alt+Wheel 建造旋转 / Ctrl+Wheel / Meta+Wheel）；
 * - 排除侧边面板、弹窗、抽屉、HUD 卡片与可滚动容器。
 */
export function isCanvasWheelEligible(
  event: Pick<WheelEvent, 'target' | 'altKey' | 'ctrlKey' | 'metaKey'>,
  surfaceElement: HTMLElement | null,
): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  if (!surfaceElement) return false;
  const target = event.target as HTMLElement | null;
  if (!target) return false;
  if (target !== surfaceElement && !surfaceElement.contains(target)) return false;
  if (typeof target.closest === 'function' && target.closest(PANEL_EXCLUDE_SELECTOR)) {
    return false;
  }
  return true;
}

/**
 * 跨层冷却与惯性滚轮防穿透门控（进程内共享单源，亦可独立实例化用于单测）：
 * - 切层后至少冷却 `cooldownMs`（默认 450ms）；
 * - 若冷却期内持续收到同向滚轮事件（触控板/自由滚轮惯性尾迹），沿 `inertiaGapMs` 吸收直到短暂停顿或达到 `maxInertiaLockMs`。
 */
export class ScaleTransitionGate {
  private lastTransitionAt = -Infinity;
  private lastTransitionDirection: ScaleTransitionDirection | null = null;
  private lastInertiaWheelAt = -Infinity;
  private readonly config: Pick<ScaleBoundaryChargeConfig, 'cooldownMs' | 'inertiaGapMs' | 'maxInertiaLockMs'>;

  constructor(config?: Partial<ScaleBoundaryChargeConfig>) {
    this.config = {
      cooldownMs: config?.cooldownMs ?? DEFAULT_SCALE_CHARGE_CONFIG.cooldownMs,
      inertiaGapMs: config?.inertiaGapMs ?? DEFAULT_SCALE_CHARGE_CONFIG.inertiaGapMs,
      maxInertiaLockMs: config?.maxInertiaLockMs ?? DEFAULT_SCALE_CHARGE_CONFIG.maxInertiaLockMs,
    };
  }

  markTransition(direction: ScaleTransitionDirection, nowMs: number): void {
    this.lastTransitionAt = nowMs;
    this.lastTransitionDirection = direction;
    this.lastInertiaWheelAt = nowMs;
  }

  /** 检查当前滚轮是否应被冷却或惯性防穿透拦截。 */
  isBlocked(direction: ScaleTransitionDirection, nowMs: number): boolean {
    const elapsed = nowMs - this.lastTransitionAt;
    if (elapsed < 0) return false;
    if (elapsed < this.config.cooldownMs) {
      if (direction === this.lastTransitionDirection) {
        this.lastInertiaWheelAt = nowMs;
      }
      return true;
    }
    if (
      direction === this.lastTransitionDirection
      && elapsed < this.config.maxInertiaLockMs
      && nowMs - this.lastInertiaWheelAt <= this.config.inertiaGapMs
    ) {
      this.lastInertiaWheelAt = nowMs;
      return true;
    }
    return false;
  }

  reset(): void {
    this.lastTransitionAt = -Infinity;
    this.lastTransitionDirection = null;
    this.lastInertiaWheelAt = -Infinity;
  }
}

/** 全局共享冷却门控，确保跨路由卸载/挂载后仍能防连穿。 */
export const sharedScaleTransitionGate = new ScaleTransitionGate();

/**
 * 滚轮越界阻尼蓄力状态机（纯逻辑，零 DOM/WebGL 依赖）：
 * - 到达边界后继续同向滚动才开始蓄力，防止轻微滑过边界误切层；
 * - 反向滚动、离开边界、超时停顿自动回退归零；
 * - 触发后自动通知门控进入冷却，避免连穿两层或反复横跳。
 */
export class ScaleBoundaryCharger {
  private charge = 0;
  private direction: ScaleTransitionDirection | null = null;
  private lastWheelAt = -Infinity;
  private readonly config: ScaleBoundaryChargeConfig;
  private readonly gate: ScaleTransitionGate;

  constructor(
    config?: Partial<ScaleBoundaryChargeConfig>,
    gate: ScaleTransitionGate = sharedScaleTransitionGate,
  ) {
    this.config = { ...DEFAULT_SCALE_CHARGE_CONFIG, ...config };
    this.gate = gate;
  }

  feed(sample: ScaleWheelSample): ScaleWheelResult {
    if (sample.frozen) {
      this.reset();
      return { progress: 0, direction: null, triggered: false, blockedByCooldown: false };
    }
    if (sample.altKey || sample.ctrlKey || sample.metaKey || sample.inPanel) {
      return { progress: this.peekProgress(sample.nowMs), direction: this.direction, triggered: false, blockedByCooldown: false };
    }
    if (!Number.isFinite(sample.deltaY) || Math.abs(sample.deltaY) < 0.5) {
      return { progress: this.peekProgress(sample.nowMs), direction: this.direction, triggered: false, blockedByCooldown: false };
    }

    const wheelDirection: ScaleTransitionDirection = sample.deltaY > 0 ? 'out' : 'in';

    if (this.gate.isBlocked(wheelDirection, sample.nowMs)) {
      this.reset();
      return { progress: 0, direction: null, triggered: false, blockedByCooldown: true };
    }

    if (!sample.atBoundary || wheelDirection !== sample.boundaryDirection) {
      this.reset();
      return { progress: 0, direction: null, triggered: false, blockedByCooldown: false };
    }

    if (this.direction !== wheelDirection) {
      this.charge = 0;
      this.direction = wheelDirection;
    } else if (Number.isFinite(this.lastWheelAt)) {
      const gap = Math.max(0, sample.nowMs - this.lastWheelAt);
      if (gap >= this.config.decayMs) {
        this.charge = 0;
      } else if (gap > 80) {
        const decayRatio = 1 - (gap - 80) / Math.max(1, this.config.decayMs - 80);
        this.charge *= Math.max(0, Math.min(1, decayRatio));
      }
    }

    const step = Math.min(Math.abs(sample.deltaY), this.config.maxStepPerEvent);
    this.charge += step;
    this.lastWheelAt = sample.nowMs;

    const progress = Math.min(1, this.charge / Math.max(1, this.config.threshold));
    if (this.charge >= this.config.threshold) {
      this.reset();
      this.gate.markTransition(wheelDirection, sample.nowMs);
      return { progress: 1, direction: wheelDirection, triggered: true, blockedByCooldown: false };
    }

    return { progress, direction: wheelDirection, triggered: false, blockedByCooldown: false };
  }

  /** 读取当前经过时间衰减后的进度（用于 UI 平滑回退）。 */
  peekProgress(nowMs: number): number {
    if (this.charge <= 0 || !Number.isFinite(this.lastWheelAt)) return 0;
    const gap = Math.max(0, nowMs - this.lastWheelAt);
    if (gap >= this.config.decayMs) {
      this.reset();
      return 0;
    }
    const factor = gap <= 80 ? 1 : 1 - (gap - 80) / Math.max(1, this.config.decayMs - 80);
    return Math.max(0, Math.min(1, (this.charge / Math.max(1, this.config.threshold)) * factor));
  }

  reset(): void {
    this.charge = 0;
    this.direction = null;
    this.lastWheelAt = -Infinity;
  }
}

interface UniverseTransitionStoreState {
  pendingEntry: UniverseEntryHandoff | null;
  effect: UniverseTransitionEffect | null;
  chargeHud: UniverseChargeHudState | null;
  beginTransition: (handoff: Omit<UniverseEntryHandoff, 'atMs'>, nowMs?: number) => void;
  consumeEntry: (expectedLayer: UniverseScaleLayer, maxAgeMs?: number, nowMs?: number) => UniverseEntryHandoff | null;
  clearEffect: (seq?: number) => void;
  setChargeHud: (hud: UniverseChargeHudState | null) => void;
  resetAll: () => void;
}

let transitionSeq = 0;

export const useUniverseTransitionStore = create<UniverseTransitionStoreState>((set, get) => ({
  pendingEntry: null,
  effect: null,
  chargeHud: null,
  beginTransition: (handoff, nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()) => {
    transitionSeq += 1;
    const frozen = isUniverseTransitionFrozen();
    const reduced = prefersReducedMotion();
    set({
      pendingEntry: { ...handoff, atMs: nowMs },
      effect: frozen || reduced
        ? null
        : {
          from: handoff.from,
          to: handoff.to,
          direction: handoff.direction,
          seq: transitionSeq,
        },
      chargeHud: null,
    });
  },
  consumeEntry: (expectedLayer, maxAgeMs = 4000, nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()) => {
    const entry = get().pendingEntry;
    if (!entry || entry.to !== expectedLayer) return null;
    set({ pendingEntry: null });
    if (nowMs - entry.atMs > maxAgeMs) return null;
    return entry;
  },
  clearEffect: (seq) => {
    const current = get().effect;
    if (!current) return;
    if (seq !== undefined && current.seq !== seq) return;
    set({ effect: null });
  },
  setChargeHud: (chargeHud) => {
    set({ chargeHud });
  },
  resetAll: () => {
    sharedScaleTransitionGate.reset();
    set({ pendingEntry: null, effect: null, chargeHud: null });
  },
}));

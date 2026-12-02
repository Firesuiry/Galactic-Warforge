import * as THREE from 'three';

/**
 * 镜头手感（第 23 轮 3A §9 + AAA 阻尼扩展）：**只服务用户输入路径**的阻尼与补间。
 *
 * 测试钩子（`focus/setTilt/zoom/setAltitude/orbit/rotateView`）与夹具/深链仍走立即生效的
 * 场景方法——截图与 e2e 依赖「调用后状态立刻是目标值」。这里的补间只由 UI 路径调用
 * （拖拽松手惯性、滚轮、缩放/回家/全球按钮），`?freeze=1` 与 reduced-motion 下由调用方
 * 直接落到目标值，不经过本模块。
 *
 * 本模块只做「数值/四元数随时间的插值」，不碰相机与场景：每帧场景取一次
 * `sample(now, dt, out)`，把 out 里出现的字段写回 altitude / tilt / world.quaternion。
 */

/** 缓动曲线（时长见 3A §9：拖拽 300ms、滚轮 180ms、视角切换 600ms）。 */
export const EASING = {
  /** 滚轮缩放：快出慢收。 */
  outCubic: (t: number) => 1 - (1 - t) ** 3,
  /** 连续滚轮重定目标：更丝滑的尾部阻尼。 */
  outQuart: (t: number) => 1 - (1 - t) ** 4,
  /** 全球 ↔ 地面：两头慢、中间快。 */
  inOutCubic: (t: number) => (t < .5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
};

/** 低倾角最大俯仰角（rad）：从 1.1 扩展到 1.24，支持史诗地平线掠地天际线构图。 */
export const MAX_CAMERA_TILT = 1.24;

/** 触发前向地平线凝视偏移的起始俯仰角（rad）：≤0.7 保持垂直/战术居中，>0.7 平滑抬望天际线。 */
export const HORIZON_LOOKAHEAD_START_TILT = 0.7;

export const MOTION = {
  dragInertia: 300,
  wheel: 180,
  view: 600,
  /** 惯性的指数衰减时间常数（秒）：300ms 后残余 < 5%。 */
  inertiaTau: 0.1,
  /** 近地俯仰曲线参数（格高阈值与最大俯仰增量，保证电影感近景同时不遮挡地面操作）。 */
  pitchCurveStartTiles: 22,
  pitchCurveEndTiles: 3.5,
  pitchCurveBoost: 0.28,
  pitchCurveMax: 1.12,
};

/** 帧率无关指数阻尼插值（dt 秒，lambda 为响应速率 1/s）。 */
export function dampValue(current: number, target: number, lambda: number, dt: number): number {
  if (!(dt > 0) || !(lambda > 0)) return current;
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

/**
 * 低倾角渐进地平线前视偏移（纯函数、确定性）：
 * - `tilt <= 0.7` 或全球视角：偏移恒为 0，战术/俯视画面严格居中；
 * - `tilt > 0.7`：随俯仰平滑向前推进视点目标并轻微抬升天际线视高，让主总线/物流天际线/
 *   史诗地平线机位自然望向弯曲行星地平线与高塔剪影，同时保留聚焦点在画面下三分之一黄金线内。
 */
export function computeHorizonLookAhead(
  tilt: number,
  altitude: number,
  groundView: boolean,
  radius = 100,
): { forwardY: number; liftZ: number } {
  if (!groundView || !Number.isFinite(tilt) || !Number.isFinite(altitude) || !(altitude > 0)) {
    return { forwardY: 0, liftZ: 0 };
  }
  if (tilt <= HORIZON_LOOKAHEAD_START_TILT) return { forwardY: 0, liftZ: 0 };
  const raw = THREE.MathUtils.clamp(
    (tilt - HORIZON_LOOKAHEAD_START_TILT) / (MAX_CAMERA_TILT - HORIZON_LOOKAHEAD_START_TILT),
    0,
    1,
  );
  const smooth = raw * raw * (3 - 2 * raw);
  // 幂次缓起：0.88–0.92 单体英雄特写仅轻微前移保持居中，1.04–1.24 史诗低倾角充分展开地平线。
  const shaped = Math.pow(smooth, 1.55);
  return {
    forwardY: Math.min(radius * 0.42, altitude * 0.92 * shaped),
    liftZ: Math.min(radius * 0.08, altitude * 0.08 * shaped),
  };
}

/**
 * 高度自适应电影感视野角 FOV（度，纯函数、确定性）：
 * - 近景建筑特写（≤8 格）：紧凑建筑长焦感 `39.5°`，减少边角畸变、凸显单体气势；
 * - 中景生产区（~18 格）：标准 `43°`；
 * - 宏大全景与低倾角地平线：平滑拓宽至 `46.5°–48°`，强化巨型工厂的宏大纵深；
 * - 全球轨道视角：平滑收敛回 `43°`，星球球体比例端正无鱼眼。
 */
export function cinematicFovForAltitude(
  altitude: number,
  tileScale: number,
  groundView: boolean,
  tilt = 0,
): number {
  const baseOrbitFov = 43;
  if (!groundView || !Number.isFinite(altitude) || !(altitude > 0) || !(tileScale > 0)) {
    return baseOrbitFov;
  }
  const altTiles = altitude / tileScale;
  const closeToWide = THREE.MathUtils.smoothstep(altTiles, 8, 64);
  const groundFov = THREE.MathUtils.lerp(39.5, 46.5, closeToWide);
  const tiltBonus = THREE.MathUtils.smoothstep(tilt, 0.85, MAX_CAMERA_TILT) * 1.8;
  // 逼近轨道视角高度（120..190）时平滑收回标准 43°，消除地面↔全球跳变。
  const orbitBlend = THREE.MathUtils.smoothstep(altitude, 120, 190);
  return THREE.MathUtils.lerp(Math.min(48, groundFov + tiltBonus), baseOrbitFov, orbitBlend);
}

/**
 * 近地俯仰曲线：战术高度（≥ 22 格）保持 `baseTilt` 不变；
 * 缩放靠近地表（22 → 3.5 格）时平滑压低仰角（增大 tilt，最高 `maxTilt`），
 * 获得类似 DSP / Homeworld 的低角景深与地平线构图。纯函数、确定性。
 */
export function cinematicTiltForAltitude(
  altitude: number,
  baseTilt: number,
  tileScale: number,
  maxTilt = MOTION.pitchCurveMax,
): number {
  const safeBase = THREE.MathUtils.clamp(Number.isFinite(baseTilt) ? baseTilt : 0.65, 0, maxTilt);
  if (!(tileScale > 0) || !Number.isFinite(altitude)) return safeBase;
  const hi = tileScale * MOTION.pitchCurveStartTiles;
  const lo = tileScale * MOTION.pitchCurveEndTiles;
  if (altitude >= hi) return safeBase;
  const raw = THREE.MathUtils.clamp((hi - altitude) / Math.max(hi - lo, 1e-4), 0, 1);
  const smooth = raw * raw * (3 - 2 * raw);
  const ceiling = Math.min(maxTilt, Math.max(safeBase, safeBase + MOTION.pitchCurveBoost));
  return safeBase + (ceiling - safeBase) * smooth;
}

/** 本帧要写回的镜头字段（只含本帧被运动驱动的字段）。 */
export interface MotionOutput {
  altitude?: number;
  tilt?: number;
  groundView?: boolean;
  /** **绝对**姿态（视角切换补间用）：场景直接 `world.quaternion.copy(...)`。 */
  quaternion?: THREE.Quaternion;
  /**
   * **增量**姿态（拖拽惯性用）：场景必须 `world.quaternion.premultiply(...)`，
   * 不能当绝对姿态覆盖——否则松手后第一帧就把星球朝向重置成「上一帧的微小转角」。
   */
  quaternionDelta?: THREE.Quaternion;
}

interface Tween {
  from: number;
  to: number;
  start: number;
  duration: number;
  ease: (t: number) => number;
}

export class CameraMotion {
  private altitude: Tween | null = null;
  private tilt: Tween | null = null;
  private rotation: { from: THREE.Quaternion; to: THREE.Quaternion; start: number; duration: number } | null = null;
  private inertia: { vx: number; vy: number; start: number } | null = null;
  /** 视角切换期间固定的 groundView（不按高度阈值逐帧重算，避免中途跳变）。 */
  private groundView: boolean | null = null;
  /** 输出容器（绝对姿态）。 */
  private readonly scratchOut = new THREE.Quaternion();
  /** 增量容器（惯性）：与输出容器分开，否则会拿增量自乘（审查 P0-2）。 */
  private readonly scratchDelta = new THREE.Quaternion();
  /** 增量输出容器（与增量计算容器分开，两个 scratch 不互相覆盖）。 */
  private readonly scratchDeltaOut = new THREE.Quaternion();
  private readonly scratchEuler = new THREE.Euler();

  /** 是否有未完成的运动。 */
  get active(): boolean {
    return Boolean(this.altitude || this.tilt || this.rotation || this.inertia);
  }

  /** 当前正在逼近的目标高度（无补间时返回 null）。 */
  get pendingAltitudeTarget(): number | null {
    return this.altitude ? this.altitude.to : null;
  }

  /** 绝对高度的补间（滚轮 / 缩放按钮）。 */
  tweenAltitude(from: number, to: number, now: number, duration = MOTION.wheel, ease = EASING.outCubic): void {
    if (Math.abs(to - from) < 1e-6) {
      this.altitude = null;
      return;
    }
    this.altitude = { from, to, start: now, duration, ease };
  }

  /**
   * 累积式滚轮缩放重定目标：在已有高度补间未结束时，基于 `pendingAltitudeTarget`
   * 乘倍率累积新目标（而非丢弃剩余行程），让快速连续滚轮手感顺滑连贯。
   * 返回夹取后的最终目标高度，供场景侧同步计算 groundView 与俯仰补间。
   */
  retargetAltitude(
    currentAltitude: number,
    factor: number,
    minAltitude: number,
    maxAltitude: number,
    now: number,
    duration = MOTION.wheel,
  ): number {
    const base = this.altitude ? this.altitude.to : currentAltitude;
    const target = THREE.MathUtils.clamp(base / factor, minAltitude, maxAltitude);
    this.inertia = null;
    this.rotation = null;
    this.groundView = null;
    this.tweenAltitude(currentAltitude, target, now, duration, EASING.outQuart);
    return target;
  }

  /** 俯仰补间（缩放跨过地面/全球阈值或近地俯仰曲线时，视线抬起/放下与高度一起走）。 */
  tweenTilt(from: number, to: number, now: number, duration = MOTION.wheel, ease = EASING.outCubic): void {
    if (Math.abs(to - from) < 1e-6) {
      this.tilt = null;
      return;
    }
    this.tilt = { from, to, start: now, duration, ease };
  }

  /** 视角切换（全球 ↔ 地面）：高度 + 俯仰 + 朝向一起 600ms ease-in-out。 */
  tweenView(
    from: { altitude: number; tilt: number; groundView: boolean; quaternion: THREE.Quaternion },
    to: { altitude: number; tilt: number; groundView: boolean; quaternion: THREE.Quaternion },
    now: number,
  ): void {
    this.altitude = { from: from.altitude, to: to.altitude, start: now, duration: MOTION.view, ease: EASING.inOutCubic };
    this.tilt = { from: from.tilt, to: to.tilt, start: now, duration: MOTION.view, ease: EASING.inOutCubic };
    this.rotation = { from: from.quaternion.clone(), to: to.quaternion.clone(), start: now, duration: MOTION.view };
    this.groundView = to.groundView;
    this.inertia = null;
  }

  /** 拖拽松手：按松手时的角速度继续转，约 300ms 内指数衰减到静止。 */
  startInertia(vx: number, vy: number, now: number): void {
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || Math.hypot(vx, vy) < 1e-3) return;
    this.inertia = { vx, vy, start: now };
    this.altitude = null;
    this.tilt = null;
    this.rotation = null;
    this.groundView = null;
  }

  /** 用户开始新的操作：取消进行中的补间与惯性。 */
  cancel(): void {
    this.altitude = null;
    this.tilt = null;
    this.rotation = null;
    this.inertia = null;
    this.groundView = null;
  }

  /**
   * 取本帧的镜头状态，写进 `out`（只写本帧被驱动的字段），返回是否有变化。
   * 全部补间结束后自动清空，`active` 变 false。
   */
  sample(now: number, dt: number, out: MotionOutput): boolean {
    let changed = false;
    const progress = (tween: Tween) => {
      const raw = tween.duration <= 0 ? 1 : Math.min(1, Math.max(0, (now - tween.start) / tween.duration));
      return { value: tween.from + (tween.to - tween.from) * tween.ease(raw), done: raw >= 1 };
    };
    if (this.altitude) {
      const { value, done } = progress(this.altitude);
      out.altitude = value;
      changed = true;
      if (done) this.altitude = null;
    }
    if (this.tilt) {
      const { value, done } = progress(this.tilt);
      out.tilt = value;
      changed = true;
      if (done) this.tilt = null;
    }
    if (this.rotation) {
      const raw = Math.min(1, Math.max(0, (now - this.rotation.start) / this.rotation.duration));
      out.quaternion = (out.quaternion ?? this.scratchOut.identity()).copy(this.rotation.from).slerp(this.rotation.to, EASING.inOutCubic(raw));
      changed = true;
      if (raw >= 1) this.rotation = null;
    }
    if (this.groundView !== null) {
      out.groundView = this.groundView;
      changed = true;
      if (!this.altitude && !this.tilt && !this.rotation) this.groundView = null;
    }
    if (this.inertia) {
      const elapsed = (now - this.inertia.start) / 1000;
      const span = MOTION.dragInertia / 1000;
      if (elapsed >= span) {
        this.inertia = null;
      } else {
        // 指数衰减的解析积分：本帧转过的角度 = v·τ·(e^{-t/τ} − e^{-(t+dt)/τ})。
        const decay = (t: number) => Math.exp(-Math.min(t, span) / MOTION.inertiaTau);
        const scale = MOTION.inertiaTau * (decay(elapsed) - decay(elapsed + dt));
        this.scratchEuler.set(this.inertia.vy * scale, this.inertia.vx * scale, 0);
        this.scratchDelta.setFromEuler(this.scratchEuler);
        out.quaternionDelta = (out.quaternionDelta ?? this.scratchDeltaOut.identity()).copy(this.scratchDelta);
        changed = true;
      }
    }
    return changed;
  }
}

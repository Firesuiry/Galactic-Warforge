/**
 * 左/中/右键「按下」状态、5px 欧氏拖拽判定与指针捕获：3D 行星地图点击/拖拽判定的基础。
 *
 * 为什么单独成类：canvas 上的 pointerup 只在「按下与抬起都落在 canvas」时才触发。
 * 抬起落在 HUD/建造栏/抽屉、canvas 被重建、指针捕获丢失时，canvas 收不到 pointerup，
 * 按下状态就一直挂着，之后每次按下都被当成「拖拽中」，点击全部失效（试玩 1014 问题 1）。
 *
 * 升级后的多键语义：
 * - LMB (`button === 0`)：地面拖动 / 点选（超过 5px 欧氏距离判为拖拽）；
 * - MMB (`button === 1`)：轨道俯仰+航向旋转（阻止浏览器默认中键滚屏）；
 * - RMB (`button === 2`)：拖动 > 5px 为轨道旋转并自动抑制紧随其后的原生 `contextmenu`，
 *   未拖动（clean tap）则照常触发 RTS 情境指令 / 取消建造。
 *
 * 这里统一收尾，任何异常序列都不会让后续点击粘死：
 * - window 捕获阶段兜底 pointerup（目标在画布外也能收尾）；
 * - pointercancel / lostpointercapture / window blur 一律清状态；
 * - setPointerCapture / releasePointerCapture 失败不抛（jsdom、合成事件、浏览器拒绝捕获）。
 */

/** 统一拖拽判定欧氏距离阈值（像素）。 */
export const POINTER_DRAG_THRESHOLD_PX = 5;

/** 支持跟踪的鼠标键：0 = 左键，1 = 中键，2 = 右键。 */
export type PointerButton = 0 | 1 | 2;

export interface PointerPressState {
  /** 按下时的初始指针坐标（用于 5px 欧氏拖拽阈值判定）。 */
  startX: number;
  startY: number;
  /** 最近一次按下/拖动时的指针坐标。 */
  x: number;
  y: number;
  /** 触发本次按下的鼠标键：0=LMB, 1=MMB, 2=RMB。 */
  button: PointerButton;
  /** 本次按下是否已判定为拖拽（移动欧氏距离超过阈值或显式 markMoved 置位）。 */
  moved: boolean;
}

export interface PointerPressOptions {
  /** 欧氏拖拽阈值（px），默认 5px。 */
  dragThresholdPx?: number;
  /** 允许跟踪的鼠标键集合，默认 `[0, 1, 2]`（LMB + MMB + RMB）。 */
  buttons?: readonly PointerButton[];
  /** RMB 拖拽结束后是否自动拦截紧随其后的 `contextmenu`（默认 `true`）。 */
  suppressContextMenuAfterRightDrag?: boolean;
}

/** 欧氏距离是否严格超过拖拽阈值（默认 5px）。 */
export function exceedsDragThreshold(
  dx: number,
  dy: number,
  thresholdPx = POINTER_DRAG_THRESHOLD_PX,
): boolean {
  return dx * dx + dy * dy > thresholdPx * thresholdPx;
}

/** 右键拖拽后抑制原生 contextmenu 的最长窗口（ms），避免意外吞掉很久以后的合成右键事件。 */
const RIGHT_DRAG_CONTEXTMENU_TTL_MS = 400;

export class PointerPress {
  private state: PointerPressState | null = null;
  private capturedPointerId: number | null = null;
  private activePointerId: number | null = null;
  private readonly dragThresholdPx: number;
  private readonly allowedButtons: ReadonlySet<number>;
  private readonly suppressContextMenuAfterRightDrag: boolean;
  private suppressContextMenuUntil = 0;

  constructor(
    private readonly element: HTMLElement,
    /** 收尾回调：tap = 按下后未拖动；button = 本次触发收尾的鼠标键（0/1/2）。 */
    private readonly onRelease: (event: PointerEvent, tap: boolean, button: PointerButton) => void,
    options: PointerPressOptions = {},
  ) {
    this.dragThresholdPx = options.dragThresholdPx ?? POINTER_DRAG_THRESHOLD_PX;
    this.allowedButtons = new Set<number>(options.buttons ?? [0, 1, 2]);
    this.suppressContextMenuAfterRightDrag = options.suppressContextMenuAfterRightDrag ?? true;
  }

  attach() {
    this.element.addEventListener('pointerdown', this.onDown);
    this.element.addEventListener('pointercancel', this.cancel);
    this.element.addEventListener('lostpointercapture', this.cancel);
    window.addEventListener('pointerup', this.onWindowUp, true);
    window.addEventListener('blur', this.cancel);
    if (this.suppressContextMenuAfterRightDrag) {
      window.addEventListener('contextmenu', this.onWindowContextMenu, true);
    }
  }

  detach() {
    this.element.removeEventListener('pointerdown', this.onDown);
    this.element.removeEventListener('pointercancel', this.cancel);
    this.element.removeEventListener('lostpointercapture', this.cancel);
    window.removeEventListener('pointerup', this.onWindowUp, true);
    window.removeEventListener('blur', this.cancel);
    if (this.suppressContextMenuAfterRightDrag) {
      window.removeEventListener('contextmenu', this.onWindowContextMenu, true);
    }
  }

  /** 当前按下状态（null = 未按下）。 */
  get press(): PointerPressState | null {
    return this.state;
  }

  /** 本次拖拽判定使用的欧氏阈值（像素）。 */
  get thresholdPx(): number {
    return this.dragThresholdPx;
  }

  /**
   * 用最新指针坐标更新拖拽状态：
   * 若尚未进入拖拽态，仅当距初始按下点 `(startX, startY)` 的欧氏距离 > `thresholdPx`
   * 才切换为 `moved = true`；一旦进入拖拽态即更新 `(x, y)` 并返回 `true`。
   */
  updateMove(x: number, y: number): boolean {
    if (!this.state) return false;
    if (!this.state.moved) {
      if (!exceedsDragThreshold(x - this.state.startX, y - this.state.startY, this.dragThresholdPx)) {
        return false;
      }
      this.state.moved = true;
    }
    this.state.x = x;
    this.state.y = y;
    return true;
  }

  /** 拖动判定：超过阈值后由调用方显式调用，记录最新坐标并置 moved。 */
  markMoved(x: number, y: number) {
    if (!this.state) return;
    this.state.moved = true;
    this.state.x = x;
    this.state.y = y;
  }

  /** 检查并消费一次「刚完成 RMB 拖拽需抑制 contextmenu」标记（供调用方自检）。 */
  consumeSuppressedContextMenu(now = performance.now()): boolean {
    if (this.suppressContextMenuUntil > 0 && now <= this.suppressContextMenuUntil) {
      this.suppressContextMenuUntil = 0;
      return true;
    }
    this.suppressContextMenuUntil = 0;
    return false;
  }

  private onDown = (event: PointerEvent) => {
    if (!this.allowedButtons.has(event.button)) return;
    // 已有按键按下时不覆写（避免多键同时按下破坏当前拖拽收尾）。
    if (this.state) return;
    const button = event.button as PointerButton;
    // 阻止中键触发浏览器默认自动滚屏图标。
    if (button === 1) event.preventDefault();
    this.suppressContextMenuUntil = 0;
    this.state = {
      startX: event.clientX,
      startY: event.clientY,
      x: event.clientX,
      y: event.clientY,
      button,
      moved: false,
    };
    this.activePointerId = event.pointerId;
    this.capturedPointerId = event.pointerId;
    // 捕获失败不能影响点击落地：window 兜底监听会接住 pointerup。
    try {
      this.element.setPointerCapture(event.pointerId);
    } catch {
      this.capturedPointerId = null;
    }
  };

  private onWindowUp = (event: PointerEvent) => {
    if (!this.state) return;
    // 多键/多指并按时只收尾匹配当前按钮的抬起事件。
    if (event.button !== this.state.button) return;
    if (this.activePointerId !== null && event.pointerId !== undefined && event.pointerId !== this.activePointerId) {
      return;
    }
    const { moved, button } = this.state;
    const tap = !moved;
    if (button === 2 && !tap && this.suppressContextMenuAfterRightDrag) {
      this.suppressContextMenuUntil = performance.now() + RIGHT_DRAG_CONTEXTMENU_TTL_MS;
    }
    this.reset();
    this.onRelease(event, tap, button);
  };

  private onWindowContextMenu = (event: MouseEvent) => {
    // 1. RMB 拖拽中（例如 macOS 在按下/移动阶段派发 contextmenu）直接拦截；
    if (this.state?.button === 2 && this.state.moved) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    // 2. RMB 拖拽刚抬起（Linux/Windows 在 pointerup 后紧跟派发 contextmenu）：抑制本次，不误触发 RTS/菜单。
    if (this.suppressContextMenuUntil > 0) {
      const active = performance.now() <= this.suppressContextMenuUntil;
      this.suppressContextMenuUntil = 0;
      if (active) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
  };

  private cancel = () => {
    this.reset();
  };

  private reset() {
    this.state = null;
    this.activePointerId = null;
    const pointerId = this.capturedPointerId;
    this.capturedPointerId = null;
    if (pointerId === null) return;
    try {
      if (this.element.hasPointerCapture(pointerId)) this.element.releasePointerCapture(pointerId);
    } catch { /* 捕获已丢失，无需释放。 */ }
  }
}

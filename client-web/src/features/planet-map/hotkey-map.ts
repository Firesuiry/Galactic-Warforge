/**
 * 统一无冲突 DSP + RTS 快捷键仲裁器（Hotkey Arbiter）。
 *
 * 设计目标：
 * - 集中 `isEditableTarget` 输入框守卫与 `ctrl/meta/alt` 修饰键隔离（杜绝 Ctrl+R 触发旋转等泄漏）。
 * - 离散开关类快捷键统一拦截 `event.repeat`，持续类按键（方向键/缩放/层高）允许连发。
 * - 零冲突优先级解析：
 *   - 方向键始终平移镜头；WASD 在「未选中可受理战斗指令的单位」时平移镜头，
 *     选中战斗单位时 100% 保留既有 `A/P/G/S/H` RTS 指令契约。
 *   - `Q` 在悬停/选中建筑时为 DSP 吸管（采样建筑+朝向+配方），空地或 `Shift+Q` 为镜头左偏航；
 *     `E` 与 `Z/C` 随时可偏航，无死角。
 *   - `F1–F8` 切换建造分类，`1–9` 在无对应 RTS 编队且建造栏打开时直选建筑卡片；
 *     `Ctrl+1–9` 记录编队，双击 `1–9` 平滑飞向编队。
 *   - `Esc` 按「活跃拖拽 → 建造/拆除/指令模式 → 选中项 → 速查弹窗 → 侧边抽屉」严格分层退出。
 */

export const DOUBLE_TAP_WINDOW_MS = 350;
export const KEYBOARD_ZOOM_IN_FACTOR = 1.4;
export const KEYBOARD_ZOOM_OUT_FACTOR = 1 / 1.4;

export type CameraPanDirection = 'north' | 'east' | 'south' | 'west';
export type RtsOrderModeKind = 'attack_move' | 'patrol' | 'guard';
export type RtsImmediateOrderKind = 'stop' | 'hold';

export interface HotkeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  target?: EventTarget | null;
}

export interface HotkeyContext {
  /** 当前交互模式 kind（inspect / build / demolish / move / attack / unit_order / haul / squad_order / theater_zone）。 */
  interactionKind: string;
  /** 建造模式当前建筑类型（用于判定传送带专属的 PageUp/PageDown 与 Tab）。 */
  buildBuildingType?: string;
  /** 当前是否存在进行中的拖拽（铺带/连建/分拣器/战区/框选）。 */
  hasActiveDrag?: boolean;
  /** 当前是否有任意选中项（单位/建筑/小队/格子）。 */
  hasSelection?: boolean;
  /** 当前选中的可发令己方单位数（commandableUnitIds.length）。 */
  commandableUnitCount?: number;
  /** 当前选中的可受理 unit_order 的战斗单位数（orderEligibleUnitIds.length）。 */
  orderEligibleUnitCount?: number;
  /** 是否悬停或选中了建筑（决定 Q 为吸管还是镜头左偏航）。 */
  hasPipetteTarget?: boolean;
  /** 底部建造栏是否处于展开状态（未收起）。 */
  buildBarOpen?: boolean;
  /** 已绑定非空成员的 RTS 编队号集合（1..9）。 */
  assignedControlGroups?: ReadonlySet<number>;
  /** 快捷键速查弹窗是否打开。 */
  hotkeyHelpOpen?: boolean;
  /** 侧边详情/功能抽屉是否打开。 */
  drawerOpen?: boolean;
  /** 上一次按 1..9 选中编队的记录（用于双击平滑飞向编队）。 */
  lastGroupTap?: { group: number; timestamp: number } | null;
  /** 当前时间戳（ms），供双击检测与单测固定时钟注入。 */
  now?: number;
}

export type HotkeyAction =
  | { type: 'debug.toggle'; preventDefault: true }
  | { type: 'rts.assignGroup'; group: number; preventDefault: true }
  | { type: 'rts.selectGroup'; group: number; preventDefault: true }
  | { type: 'rts.focusGroup'; group: number; preventDefault: true }
  | { type: 'rts.orderMode'; order: RtsOrderModeKind; preventDefault: true }
  | { type: 'rts.orderNow'; order: RtsImmediateOrderKind; preventDefault: true }
  | { type: 'rts.cycleSubgroup'; reverse: boolean; preventDefault: true }
  | { type: 'build.selectCategory'; index: number; preventDefault: true }
  | { type: 'build.selectCard'; index: number; preventDefault: true }
  | { type: 'build.rotate'; delta: 1 | -1; direction: 'cw' | 'ccw'; preventDefault: true }
  | { type: 'build.adjustElevation'; delta: 1 | -1; preventDefault: true }
  | { type: 'build.pipette'; preventDefault: true }
  | { type: 'belt.flipCorner'; preventDefault: true }
  | { type: 'mode.toggleDemolish'; preventDefault: true }
  | { type: 'demolish.selectedOrMode'; preventDefault: true }
  | { type: 'camera.pan'; direction: CameraPanDirection; preventDefault: boolean }
  | { type: 'camera.yaw'; direction: -1 | 1; preventDefault: boolean }
  | { type: 'camera.zoom'; factor: number; preventDefault: true }
  | { type: 'camera.focusHome'; preventDefault: true }
  | { type: 'camera.focusSelected'; preventDefault: true }
  | { type: 'camera.toggleOrbitGround'; preventDefault: true }
  | { type: 'view.toggleSystem'; preventDefault: true }
  | { type: 'ui.toggleHotkeyHelp'; preventDefault: true }
  | { type: 'cancel.drag'; preventDefault: true }
  | { type: 'cancel.mode'; preventDefault: true }
  | { type: 'cancel.selection'; preventDefault: true }
  | { type: 'cancel.cheatsheet'; preventDefault: true }
  | { type: 'cancel.drawer'; preventDefault: true };

/** 统一的输入元素守卫：输入框/文本域/下拉框/可编辑区域聚焦时不劫持游戏快捷键。 */
export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const element = target as {
    tagName?: string;
    isContentEditable?: boolean;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => unknown;
  };
  const tag = element.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (element.isContentEditable) return true;
  if (typeof element.getAttribute === 'function') {
    const attr = element.getAttribute('contenteditable');
    if (attr === '' || attr === 'true') return true;
  }
  if (typeof element.closest === 'function' && element.closest('[contenteditable="true"]')) {
    return true;
  }
  return false;
}

/** Esc 键严格分层取消判定：拖拽 → 交互模式 → 选中项 → 速查弹窗 → 抽屉。 */
export function resolveEscapeLayer(
  ctx: Pick<HotkeyContext, 'hasActiveDrag' | 'interactionKind' | 'hasSelection' | 'hotkeyHelpOpen' | 'drawerOpen'>,
):
  | { type: 'cancel.drag'; preventDefault: true }
  | { type: 'cancel.mode'; preventDefault: true }
  | { type: 'cancel.selection'; preventDefault: true }
  | { type: 'cancel.cheatsheet'; preventDefault: true }
  | { type: 'cancel.drawer'; preventDefault: true }
  | null {
  if (ctx.hasActiveDrag) return { type: 'cancel.drag', preventDefault: true };
  if (ctx.interactionKind !== 'inspect') return { type: 'cancel.mode', preventDefault: true };
  if (ctx.hasSelection) return { type: 'cancel.selection', preventDefault: true };
  if (ctx.hotkeyHelpOpen) return { type: 'cancel.cheatsheet', preventDefault: true };
  if (ctx.drawerOpen) return { type: 'cancel.drawer', preventDefault: true };
  return null;
}

/**
 * 统一解析行星页单次 keydown 事件。返回 `null` 表示交还浏览器默认行为，绝不误拦截。
 */
export function resolvePlanetHotkey(
  event: HotkeyEventLike,
  ctx: HotkeyContext,
): HotkeyAction | null {
  if (isEditableTarget(event.target)) return null;

  const key = event.key;
  const lower = key.toLowerCase();
  const hasCtrlOrMeta = Boolean(event.ctrlKey || event.metaKey);
  const hasAlt = Boolean(event.altKey);
  const hasShift = Boolean(event.shiftKey);
  const isRepeat = Boolean(event.repeat);

  // 1. Ctrl/Meta+Shift+D：调试模式开关
  if (hasCtrlOrMeta && hasShift && !hasAlt && lower === 'd') {
    if (isRepeat) return null;
    return { type: 'debug.toggle', preventDefault: true };
  }

  // 2. Ctrl/Meta+1..9：记录 RTS 编队
  if (hasCtrlOrMeta && !hasAlt && !hasShift && /^[1-9]$/.test(key)) {
    if (isRepeat) return null;
    return { type: 'rts.assignGroup', group: Number(key), preventDefault: true };
  }

  // 3. Alt+1..9：快捷切换建造分类（F1–F8 的备选方案）
  if (hasAlt && !hasCtrlOrMeta && !hasShift && /^[1-9]$/.test(key)) {
    if (isRepeat) return null;
    return { type: 'build.selectCategory', index: Number(key) - 1, preventDefault: true };
  }

  // 修饰键屏障：其余任何 Ctrl/Meta/Alt 组合交还浏览器/操作系统（防止 Ctrl+R 旋转等）
  if (hasCtrlOrMeta || hasAlt) {
    return null;
  }

  // 4. Esc：严格分层取消
  if (key === 'Escape') {
    if (isRepeat) return null;
    return resolveEscapeLayer(ctx);
  }

  // 5. PageUp / PageDown：仅传送带建造模式升降层高，其他模式不拦截默认行为
  if (key === 'PageUp' || key === 'PageDown') {
    if (ctx.interactionKind === 'build' && ctx.buildBuildingType?.startsWith('conveyor_belt')) {
      return { type: 'build.adjustElevation', delta: key === 'PageUp' ? 1 : -1, preventDefault: true };
    }
    return null;
  }

  // 6. F1–F8：切换建造栏分类
  const fMatch = /^F([1-8])$/.exec(key);
  if (fMatch && !hasShift) {
    if (isRepeat) return null;
    return { type: 'build.selectCategory', index: Number(fMatch[1]) - 1, preventDefault: true };
  }

  // 7. 1–9：优先已绑定的 RTS 编队（支持双击平滑飞向），否则在建造栏展开时直选建筑卡片
  if (/^[1-9]$/.test(key) && !hasShift) {
    if (isRepeat) return null;
    const group = Number(key);
    if (ctx.assignedControlGroups?.has(group)) {
      const now = ctx.now ?? Date.now();
      const isDoubleTap = Boolean(
        ctx.lastGroupTap
        && ctx.lastGroupTap.group === group
        && now - ctx.lastGroupTap.timestamp <= DOUBLE_TAP_WINDOW_MS
        && now >= ctx.lastGroupTap.timestamp,
      );
      return isDoubleTap
        ? { type: 'rts.focusGroup', group, preventDefault: true }
        : { type: 'rts.selectGroup', group, preventDefault: true };
    }
    if (ctx.buildBarOpen) {
      return { type: 'build.selectCard', index: group - 1, preventDefault: true };
    }
    return null;
  }

  // 8. 方向键：无条件平移镜头
  if (key === 'ArrowUp') return { type: 'camera.pan', direction: 'north', preventDefault: true };
  if (key === 'ArrowDown') return { type: 'camera.pan', direction: 'south', preventDefault: true };
  if (key === 'ArrowLeft') return { type: 'camera.pan', direction: 'west', preventDefault: true };
  if (key === 'ArrowRight') return { type: 'camera.pan', direction: 'east', preventDefault: true };

  // 9. 缩放键 +/-
  if (key === '+' || key === '=') {
    return { type: 'camera.zoom', factor: KEYBOARD_ZOOM_IN_FACTOR, preventDefault: true };
  }
  if (key === '-' || key === '_') {
    return { type: 'camera.zoom', factor: KEYBOARD_ZOOM_OUT_FACTOR, preventDefault: true };
  }

  // 10. ? 快捷键速查（US 键盘 Shift+/ 产生 '?'）
  if (key === '?') {
    if (isRepeat) return null;
    return { type: 'ui.toggleHotkeyHelp', preventDefault: true };
  }

  // 11. R / Shift+R：建造模式顺/逆时针旋转（已过修饰键屏障，且拦截 repeat）
  if (lower === 'r') {
    if (isRepeat || ctx.interactionKind !== 'build') return null;
    return hasShift
      ? { type: 'build.rotate', delta: -1, direction: 'ccw', preventDefault: true }
      : { type: 'build.rotate', delta: 1, direction: 'cw', preventDefault: true };
  }

  // 12. Tab：传送带建造模式翻转 L 拐角；否则选中单位时切换子编队
  if (key === 'Tab') {
    if (isRepeat) return null;
    if (ctx.interactionKind === 'build' && ctx.buildBuildingType?.startsWith('conveyor_belt')) {
      return { type: 'belt.flipCorner', preventDefault: true };
    }
    if ((ctx.commandableUnitCount ?? 0) > 0) {
      return { type: 'rts.cycleSubgroup', reverse: hasShift, preventDefault: true };
    }
    return null;
  }

  // 13. X / Delete / Backspace：拆除模式 / 拆除选中
  if (lower === 'x' && !hasShift) {
    if (isRepeat) return null;
    return { type: 'mode.toggleDemolish', preventDefault: true };
  }
  if (key === 'Delete' || key === 'Backspace') {
    if (isRepeat) return null;
    return { type: 'demolish.selectedOrMode', preventDefault: true };
  }

  // 14. Q / E / Z / C：Q 在建筑上吸取，空地或 Shift+Q 偏航；E、Z、C 始终偏航
  if (lower === 'q') {
    if (!hasShift && ctx.hasPipetteTarget) {
      if (isRepeat) return null;
      return { type: 'build.pipette', preventDefault: true };
    }
    return { type: 'camera.yaw', direction: -1, preventDefault: false };
  }
  if (lower === 'e') {
    return { type: 'camera.yaw', direction: 1, preventDefault: false };
  }
  if (lower === 'z' && !hasShift) {
    return { type: 'camera.yaw', direction: -1, preventDefault: false };
  }
  if (lower === 'c' && !hasShift) {
    return { type: 'camera.yaw', direction: 1, preventDefault: false };
  }

  // 15. 镜头与视角快捷跳转：Space / F / M / V
  if (key === ' ' && !hasShift) {
    if (isRepeat) return null;
    return { type: 'camera.focusHome', preventDefault: true };
  }
  if (lower === 'f' && !hasShift) {
    if (isRepeat) return null;
    return { type: 'camera.focusSelected', preventDefault: true };
  }
  if (lower === 'm' && !hasShift) {
    if (isRepeat) return null;
    return { type: 'camera.toggleOrbitGround', preventDefault: true };
  }
  if (lower === 'v' && !hasShift) {
    if (isRepeat) return null;
    return { type: 'view.toggleSystem', preventDefault: true };
  }

  // 16. RTS 单位指令（A/P/G/S/H）与 WASD 镜头平移零冲突仲裁
  const hasOrderEligibleUnits = (ctx.orderEligibleUnitCount ?? 0) > 0;
  const hasCommandableUnits = (ctx.commandableUnitCount ?? 0) > 0;

  if (lower === 'h' && !hasShift) {
    if (isRepeat) return null;
    if (hasOrderEligibleUnits || hasCommandableUnits) {
      return { type: 'rts.orderNow', order: 'hold', preventDefault: true };
    }
    return { type: 'ui.toggleHotkeyHelp', preventDefault: true };
  }

  if (hasOrderEligibleUnits && !hasShift) {
    if (lower === 'a') {
      if (isRepeat) return null;
      return { type: 'rts.orderMode', order: 'attack_move', preventDefault: true };
    }
    if (lower === 'p') {
      if (isRepeat) return null;
      return { type: 'rts.orderMode', order: 'patrol', preventDefault: true };
    }
    if (lower === 'g') {
      if (isRepeat) return null;
      return { type: 'rts.orderMode', order: 'guard', preventDefault: true };
    }
    if (lower === 's') {
      if (isRepeat) return null;
      return { type: 'rts.orderNow', order: 'stop', preventDefault: true };
    }
    // 选中战斗单位时 W/D 不做半残平移（方向键始终可平移）
    return null;
  }

  // 无战斗单位选中时，WASD 全功能平滑平移镜头
  if (!hasShift) {
    if (lower === 'w') return { type: 'camera.pan', direction: 'north', preventDefault: false };
    if (lower === 's') return { type: 'camera.pan', direction: 'south', preventDefault: false };
    if (lower === 'a') return { type: 'camera.pan', direction: 'west', preventDefault: false };
    if (lower === 'd') return { type: 'camera.pan', direction: 'east', preventDefault: false };
  }

  return null;
}

export interface CameraAxisInput {
  /** -1 = 西(左), +1 = 东(右) */
  panX: number;
  /** -1 = 北(上), +1 = 南(下) */
  panY: number;
  /** -1 = 逆时针(左), +1 = 顺时针(右) */
  yaw: number;
}

/**
 * 逐帧相机持续输入向量：根据当前按住的键集合计算归一化平移与偏航轴向，
 * 遵守与 `resolvePlanetHotkey` 完全一致的 WASD / Q 吸管零冲突规则。
 */
export function computeCameraAxisInput(
  pressedKeys: ReadonlySet<string>,
  ctx: Pick<HotkeyContext, 'orderEligibleUnitCount' | 'hasPipetteTarget'>,
): CameraAxisInput {
  const has = (key: string) => pressedKeys.has(key) || pressedKeys.has(key.toLowerCase()) || pressedKeys.has(key.toUpperCase());
  const allowWasd = (ctx.orderEligibleUnitCount ?? 0) === 0;

  let panX = 0;
  let panY = 0;
  if (pressedKeys.has('ArrowLeft') || (allowWasd && has('a'))) panX -= 1;
  if (pressedKeys.has('ArrowRight') || (allowWasd && has('d'))) panX += 1;
  if (pressedKeys.has('ArrowUp') || (allowWasd && has('w'))) panY -= 1;
  if (pressedKeys.has('ArrowDown') || (allowWasd && has('s'))) panY += 1;

  // 对角线归一化，避免斜向平移比正交快 √2 倍
  const len = Math.hypot(panX, panY);
  if (len > 1) {
    panX /= len;
    panY /= len;
  }

  let yaw = 0;
  if (has('z') || (!ctx.hasPipetteTarget && has('q'))) yaw -= 1;
  if (has('c') || has('e')) yaw += 1;
  yaw = Math.max(-1, Math.min(1, yaw));

  return { panX, panY, yaw };
}

export interface HotkeyLegendItem {
  keys: readonly string[];
  label: string;
  note?: string;
}

export interface HotkeyLegendGroup {
  id: string;
  title: string;
  items: readonly HotkeyLegendItem[];
}

/** 结构化快捷键速查表数据（供 `HotkeyCheatsheetModal` 直接渲染）。 */
export const HOTKEY_LEGEND_GROUPS: readonly HotkeyLegendGroup[] = [
  {
    id: 'camera',
    title: '镜头与视角',
    items: [
      { keys: ['W', 'A', 'S', 'D'], label: '平滑平移球面镜头', note: '选中战斗单位时自动让位于指令，方向键始终有效' },
      { keys: ['↑', '↓', '←', '→'], label: '方向键平移镜头', note: '任意状态下始终可用' },
      { keys: ['右键拖拽', '中键拖拽'], label: '自由旋转俯仰与方位角' },
      { keys: ['滚轮'], label: '光标锚定平滑缩放' },
      { keys: ['Q', 'E'], label: '水平旋转镜头', note: '指向建筑时 Q 为吸管；Z/C 或 Shift+Q 随时可旋转' },
      { keys: ['Z', 'C'], label: '专用水平偏航旋转' },
      { keys: ['Space'], label: '平滑聚焦基地 / 机甲' },
      { keys: ['F'], label: '平滑聚焦当前选中目标' },
      { keys: ['M'], label: '地面视角 ↔ 轨道全景切换' },
      { keys: ['V'], label: '行星表面 ↔ 恒星系轨道切换' },
      { keys: ['+', '-'], label: '键盘阶梯缩放' },
    ],
  },
  {
    id: 'construction',
    title: '工业建造',
    items: [
      { keys: ['F1–F8'], label: '切换建造栏分类', note: '亦支持 Alt+1–9' },
      { keys: ['1–9'], label: '快速选定当前分类建筑卡片', note: '已绑定的编队号优先选队' },
      { keys: ['R'], label: '顺时针旋转 90°' },
      { keys: ['Shift', 'R'], label: '逆时针旋转 90°' },
      { keys: ['Shift', '左键拖拽'], label: '直线智能连建', note: '自动按占地或电网连距排布' },
      { keys: ['Q'], label: '吸管吸取建筑、朝向与配方', note: '悬停或选中建筑时触发' },
      { keys: ['X'], label: '切换拆除模式', note: '点击或框选批量拆除' },
      { keys: ['Delete'], label: '拆除当前选中或进入拆除模式', note: 'Backspace 同效' },
    ],
  },
  {
    id: 'logistics',
    title: '传送带与分拣器',
    items: [
      { keys: ['左键拖拽'], label: '铺设正交 L 形传送带', note: '端点自动磁吸至邻接传送带或端口' },
      { keys: ['Tab'], label: '翻转传送带 L 拐角方向', note: 'X→Y 与 Y→X 实时切换' },
      { keys: ['PageUp', 'PageDown'], label: '升降传送带目标层高 (0–4 层)' },
      { keys: ['左键拖拽'], label: '分拣器源→目标一笔连接', note: '自动求解落位、跨度与服务端朝向' },
    ],
  },
  {
    id: 'rts',
    title: '战术与编队',
    items: [
      { keys: ['Ctrl', '1–9'], label: '记录当前选中单位为编队' },
      { keys: ['1–9'], label: '选取编队', note: '双击平滑飞向编队位置' },
      { keys: ['A'], label: '攻击移动', note: '选中战斗单位时生效' },
      { keys: ['P'], label: '巡逻' },
      { keys: ['G'], label: '守卫目标' },
      { keys: ['S'], label: '立即停止' },
      { keys: ['H'], label: '原地坚守', note: '未选单位时打开快捷键速查' },
      { keys: ['Tab'], label: '切换多选单位子编队' },
      { keys: ['Shift', '左键拖拽'], label: '框选己方单位' },
    ],
  },
  {
    id: 'ui',
    title: '界面与系统',
    items: [
      { keys: ['?'], label: '打开 / 关闭快捷键速查表', note: '未选单位时 H 键同效' },
      { keys: ['Esc'], label: '分层取消', note: '拖拽 → 建造/拆除/指令模式 → 选中 → 弹窗/抽屉' },
      { keys: ['Ctrl', 'Shift', 'D'], label: '切换调试模式' },
    ],
  },
];

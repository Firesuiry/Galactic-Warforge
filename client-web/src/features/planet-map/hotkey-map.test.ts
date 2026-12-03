import { describe, expect, it } from 'vitest';

import {
  computeCameraAxisInput,
  DOUBLE_TAP_WINDOW_MS,
  HOTKEY_LEGEND_GROUPS,
  isEditableTarget,
  KEYBOARD_ZOOM_IN_FACTOR,
  KEYBOARD_ZOOM_OUT_FACTOR,
  resolveEscapeLayer,
  resolvePlanetHotkey,
  type HotkeyContext,
  type HotkeyEventLike,
} from './hotkey-map';

const baseCtx: HotkeyContext = {
  interactionKind: 'inspect',
  buildBarOpen: true,
  hasPipetteTarget: false,
  commandableUnitCount: 0,
  orderEligibleUnitCount: 0,
};

function evt(key: string, overrides: Partial<HotkeyEventLike> = {}): HotkeyEventLike {
  return { key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...overrides };
}

describe('isEditableTarget 输入框守卫', () => {
  it('识别原生表单控件、contentEditable 与空目标', () => {
    expect(isEditableTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'textarea' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', getAttribute: (n: string) => (n === 'contenteditable' ? 'true' : null) } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(undefined)).toBe(false);
  });

  it('输入框聚焦时一切快捷键均不拦截', () => {
    const input = { tagName: 'INPUT' } as unknown as EventTarget;
    expect(resolvePlanetHotkey(evt('r', { target: input }), { ...baseCtx, interactionKind: 'build' })).toBeNull();
    expect(resolvePlanetHotkey(evt('Escape', { target: input }), { ...baseCtx, hasActiveDrag: true })).toBeNull();
    expect(resolvePlanetHotkey(evt('d', { ctrlKey: true, shiftKey: true, target: input }), baseCtx)).toBeNull();
  });
});

describe('修饰键隔离与 repeat 守卫', () => {
  it('Ctrl/Meta/Alt 绝不泄漏到 R/Q/X/WASD 等单键动作（彻底修复 Ctrl+R 误旋转）', () => {
    const buildCtx: HotkeyContext = { ...baseCtx, interactionKind: 'build', hasPipetteTarget: true };
    expect(resolvePlanetHotkey(evt('r', { ctrlKey: true }), buildCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('r', { metaKey: true }), buildCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('r', { altKey: true }), buildCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('q', { ctrlKey: true }), buildCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('x', { ctrlKey: true }), buildCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('w', { ctrlKey: true }), baseCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('a', { altKey: true }), { ...baseCtx, orderEligibleUnitCount: 2 })).toBeNull();
  });

  it('显式保留的组合键正常工作：Ctrl+Shift+D、Ctrl+1..9、Alt+1..9', () => {
    expect(resolvePlanetHotkey(evt('D', { ctrlKey: true, shiftKey: true }), baseCtx)).toEqual({ type: 'debug.toggle', preventDefault: true });
    expect(resolvePlanetHotkey(evt('3', { ctrlKey: true }), baseCtx)).toEqual({ type: 'rts.assignGroup', group: 3, preventDefault: true });
    expect(resolvePlanetHotkey(evt('2', { metaKey: true }), baseCtx)).toEqual({ type: 'rts.assignGroup', group: 2, preventDefault: true });
    expect(resolvePlanetHotkey(evt('4', { altKey: true }), baseCtx)).toEqual({ type: 'build.selectCategory', index: 3, preventDefault: true });
  });

  it('离散开关键忽略 event.repeat，持续键（方向键/缩放/层高）允许 repeat', () => {
    const beltCtx: HotkeyContext = { ...baseCtx, interactionKind: 'build', buildBuildingType: 'conveyor_belt_mk1', hasPipetteTarget: true };
    expect(resolvePlanetHotkey(evt('r', { repeat: true }), beltCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('R', { shiftKey: true, repeat: true }), beltCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('q', { repeat: true }), beltCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('x', { repeat: true }), beltCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('Tab', { repeat: true }), beltCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt(' ', { repeat: true }), baseCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('f', { repeat: true }), baseCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('m', { repeat: true }), baseCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('v', { repeat: true }), baseCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('?', { shiftKey: true, repeat: true }), baseCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('Escape', { repeat: true }), { ...baseCtx, hasActiveDrag: true })).toBeNull();

    // 持续键允许 repeat
    expect(resolvePlanetHotkey(evt('PageUp', { repeat: true }), beltCtx)).toEqual({ type: 'build.adjustElevation', delta: 1, preventDefault: true });
    expect(resolvePlanetHotkey(evt('+', { repeat: true }), baseCtx)).toEqual({ type: 'camera.zoom', factor: KEYBOARD_ZOOM_IN_FACTOR, preventDefault: true });
    expect(resolvePlanetHotkey(evt('ArrowUp', { repeat: true }), baseCtx)).toEqual({ type: 'camera.pan', direction: 'north', preventDefault: true });
    expect(resolvePlanetHotkey(evt('w', { repeat: true }), baseCtx)).toEqual({ type: 'camera.pan', direction: 'north', preventDefault: false });
  });
});

describe('WASD 镜头平移 vs RTS 战斗指令零冲突仲裁', () => {
  it('未选战斗单位时（含仅选中机甲），WASD 与方向键均可平移镜头', () => {
    for (const ctx of [baseCtx, { ...baseCtx, commandableUnitCount: 1, orderEligibleUnitCount: 0 }]) {
      expect(resolvePlanetHotkey(evt('w'), ctx)).toEqual({ type: 'camera.pan', direction: 'north', preventDefault: false });
      expect(resolvePlanetHotkey(evt('a'), ctx)).toEqual({ type: 'camera.pan', direction: 'west', preventDefault: false });
      expect(resolvePlanetHotkey(evt('s'), ctx)).toEqual({ type: 'camera.pan', direction: 'south', preventDefault: false });
      expect(resolvePlanetHotkey(evt('d'), ctx)).toEqual({ type: 'camera.pan', direction: 'east', preventDefault: false });
      expect(resolvePlanetHotkey(evt('ArrowLeft'), ctx)).toEqual({ type: 'camera.pan', direction: 'west', preventDefault: true });
    }
  });

  it('选中战斗单位时 100% 保留 A/P/G/S/H RTS 契约，方向键仍始终平移镜头', () => {
    const rtsCtx: HotkeyContext = { ...baseCtx, commandableUnitCount: 3, orderEligibleUnitCount: 3 };
    expect(resolvePlanetHotkey(evt('a'), rtsCtx)).toEqual({ type: 'rts.orderMode', order: 'attack_move', preventDefault: true });
    expect(resolvePlanetHotkey(evt('p'), rtsCtx)).toEqual({ type: 'rts.orderMode', order: 'patrol', preventDefault: true });
    expect(resolvePlanetHotkey(evt('g'), rtsCtx)).toEqual({ type: 'rts.orderMode', order: 'guard', preventDefault: true });
    expect(resolvePlanetHotkey(evt('s'), rtsCtx)).toEqual({ type: 'rts.orderNow', order: 'stop', preventDefault: true });
    expect(resolvePlanetHotkey(evt('h'), rtsCtx)).toEqual({ type: 'rts.orderNow', order: 'hold', preventDefault: true });
    expect(resolvePlanetHotkey(evt('w'), rtsCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('d'), rtsCtx)).toBeNull();
    // 方向键无条件平移
    expect(resolvePlanetHotkey(evt('ArrowUp'), rtsCtx)).toEqual({ type: 'camera.pan', direction: 'north', preventDefault: true });
    expect(resolvePlanetHotkey(evt('ArrowDown'), rtsCtx)).toEqual({ type: 'camera.pan', direction: 'south', preventDefault: true });
  });

  it('未选单位时 H 与 ? 均切换快捷键速查表', () => {
    expect(resolvePlanetHotkey(evt('h'), baseCtx)).toEqual({ type: 'ui.toggleHotkeyHelp', preventDefault: true });
    expect(resolvePlanetHotkey(evt('?', { shiftKey: true }), baseCtx)).toEqual({ type: 'ui.toggleHotkeyHelp', preventDefault: true });
  });
});

describe('DSP 建造、吸管、拆除、分类、编队双击与分层 Esc', () => {
  it('Q 在建筑上触发吸管，空地或 Shift+Q 触发左偏航，E/Z/C 随时偏航', () => {
    expect(resolvePlanetHotkey(evt('q'), { ...baseCtx, hasPipetteTarget: true })).toEqual({ type: 'build.pipette', preventDefault: true });
    expect(resolvePlanetHotkey(evt('Q', { shiftKey: true }), { ...baseCtx, hasPipetteTarget: true })).toEqual({ type: 'camera.yaw', direction: -1, preventDefault: false });
    expect(resolvePlanetHotkey(evt('q'), { ...baseCtx, hasPipetteTarget: false })).toEqual({ type: 'camera.yaw', direction: -1, preventDefault: false });
    expect(resolvePlanetHotkey(evt('e'), { ...baseCtx, hasPipetteTarget: true })).toEqual({ type: 'camera.yaw', direction: 1, preventDefault: false });
    expect(resolvePlanetHotkey(evt('z'), { ...baseCtx, hasPipetteTarget: true })).toEqual({ type: 'camera.yaw', direction: -1, preventDefault: false });
    expect(resolvePlanetHotkey(evt('c'), { ...baseCtx, hasPipetteTarget: true })).toEqual({ type: 'camera.yaw', direction: 1, preventDefault: false });
  });

  it('R/Shift+R 旋转，X/Delete/Backspace 拆除，Tab 翻转拐角或切子编队，PageUp/PageDown 限传送带', () => {
    const buildCtx: HotkeyContext = { ...baseCtx, interactionKind: 'build', buildBuildingType: 'wind_turbine' };
    const beltCtx: HotkeyContext = { ...baseCtx, interactionKind: 'build', buildBuildingType: 'conveyor_belt_mk1' };

    expect(resolvePlanetHotkey(evt('r'), buildCtx)).toEqual({ type: 'build.rotate', delta: 1, direction: 'cw', preventDefault: true });
    expect(resolvePlanetHotkey(evt('R', { shiftKey: true }), buildCtx)).toEqual({ type: 'build.rotate', delta: -1, direction: 'ccw', preventDefault: true });
    expect(resolvePlanetHotkey(evt('r'), baseCtx)).toBeNull();

    expect(resolvePlanetHotkey(evt('x'), baseCtx)).toEqual({ type: 'mode.toggleDemolish', preventDefault: true });
    expect(resolvePlanetHotkey(evt('Delete'), baseCtx)).toEqual({ type: 'demolish.selectedOrMode', preventDefault: true });
    expect(resolvePlanetHotkey(evt('Backspace'), baseCtx)).toEqual({ type: 'demolish.selectedOrMode', preventDefault: true });

    expect(resolvePlanetHotkey(evt('Tab'), beltCtx)).toEqual({ type: 'belt.flipCorner', preventDefault: true });
    expect(resolvePlanetHotkey(evt('Tab'), { ...baseCtx, commandableUnitCount: 2 })).toEqual({ type: 'rts.cycleSubgroup', reverse: false, preventDefault: true });
    expect(resolvePlanetHotkey(evt('Tab', { shiftKey: true }), { ...baseCtx, commandableUnitCount: 2 })).toEqual({ type: 'rts.cycleSubgroup', reverse: true, preventDefault: true });
    expect(resolvePlanetHotkey(evt('Tab'), baseCtx)).toBeNull();

    expect(resolvePlanetHotkey(evt('PageUp'), beltCtx)).toEqual({ type: 'build.adjustElevation', delta: 1, preventDefault: true });
    expect(resolvePlanetHotkey(evt('PageDown'), beltCtx)).toEqual({ type: 'build.adjustElevation', delta: -1, preventDefault: true });
    expect(resolvePlanetHotkey(evt('PageUp'), buildCtx)).toBeNull();
    expect(resolvePlanetHotkey(evt('PageDown'), baseCtx)).toBeNull();
  });

  it('F1–F8 选分类；1–9 在已绑编队时选队/双击飞往，未绑编队且建造栏打开时选建筑卡片', () => {
    expect(resolvePlanetHotkey(evt('F1'), baseCtx)).toEqual({ type: 'build.selectCategory', index: 0, preventDefault: true });
    expect(resolvePlanetHotkey(evt('F8'), baseCtx)).toEqual({ type: 'build.selectCategory', index: 7, preventDefault: true });
    expect(resolvePlanetHotkey(evt('F9'), baseCtx)).toBeNull();

    const groups = new Set([2]);
    // 1 未绑编队 → 选建筑卡片 0
    expect(resolvePlanetHotkey(evt('1'), { ...baseCtx, assignedControlGroups: groups, buildBarOpen: true }))
      .toEqual({ type: 'build.selectCard', index: 0, preventDefault: true });
    // 建造栏关闭时 1 不做动作
    expect(resolvePlanetHotkey(evt('1'), { ...baseCtx, assignedControlGroups: groups, buildBarOpen: false })).toBeNull();

    // 2 已绑编队 → 首次选队，窗口内双击平滑飞向编队，超时回退选队
    expect(resolvePlanetHotkey(evt('2'), { ...baseCtx, assignedControlGroups: groups, now: 1000 }))
      .toEqual({ type: 'rts.selectGroup', group: 2, preventDefault: true });
    expect(resolvePlanetHotkey(evt('2'), { ...baseCtx, assignedControlGroups: groups, lastGroupTap: { group: 2, timestamp: 1000 }, now: 1000 + DOUBLE_TAP_WINDOW_MS }))
      .toEqual({ type: 'rts.focusGroup', group: 2, preventDefault: true });
    expect(resolvePlanetHotkey(evt('2'), { ...baseCtx, assignedControlGroups: groups, lastGroupTap: { group: 2, timestamp: 1000 }, now: 1000 + DOUBLE_TAP_WINDOW_MS + 1 }))
      .toEqual({ type: 'rts.selectGroup', group: 2, preventDefault: true });
  });

  it('Space / F / M / V / +/- 快捷视角与缩放', () => {
    expect(resolvePlanetHotkey(evt(' '), baseCtx)).toEqual({ type: 'camera.focusHome', preventDefault: true });
    expect(resolvePlanetHotkey(evt('f'), baseCtx)).toEqual({ type: 'camera.focusSelected', preventDefault: true });
    expect(resolvePlanetHotkey(evt('m'), baseCtx)).toEqual({ type: 'camera.toggleOrbitGround', preventDefault: true });
    expect(resolvePlanetHotkey(evt('v'), baseCtx)).toEqual({ type: 'view.toggleSystem', preventDefault: true });
    expect(resolvePlanetHotkey(evt('='), baseCtx)).toEqual({ type: 'camera.zoom', factor: KEYBOARD_ZOOM_IN_FACTOR, preventDefault: true });
    expect(resolvePlanetHotkey(evt('-'), baseCtx)).toEqual({ type: 'camera.zoom', factor: KEYBOARD_ZOOM_OUT_FACTOR, preventDefault: true });
  });

  it('Esc 严格按 拖拽 → 模式 → 选中 → 速查弹窗 → 抽屉 分层取消', () => {
    expect(resolveEscapeLayer({ hasActiveDrag: true, interactionKind: 'build', hasSelection: true, hotkeyHelpOpen: true, drawerOpen: true }))
      .toEqual({ type: 'cancel.drag', preventDefault: true });
    expect(resolveEscapeLayer({ hasActiveDrag: false, interactionKind: 'demolish', hasSelection: true, hotkeyHelpOpen: true, drawerOpen: true }))
      .toEqual({ type: 'cancel.mode', preventDefault: true });
    expect(resolveEscapeLayer({ hasActiveDrag: false, interactionKind: 'inspect', hasSelection: true, hotkeyHelpOpen: true, drawerOpen: true }))
      .toEqual({ type: 'cancel.selection', preventDefault: true });
    expect(resolveEscapeLayer({ hasActiveDrag: false, interactionKind: 'inspect', hasSelection: false, hotkeyHelpOpen: true, drawerOpen: true }))
      .toEqual({ type: 'cancel.cheatsheet', preventDefault: true });
    expect(resolveEscapeLayer({ hasActiveDrag: false, interactionKind: 'inspect', hasSelection: false, hotkeyHelpOpen: false, drawerOpen: true }))
      .toEqual({ type: 'cancel.drawer', preventDefault: true });
    expect(resolveEscapeLayer({ hasActiveDrag: false, interactionKind: 'inspect', hasSelection: false, hotkeyHelpOpen: false, drawerOpen: false }))
      .toBeNull();
  });

  it('computeCameraAxisInput 归一化斜向向量并遵守 WASD/Q 隔离规则', () => {
    const diag = computeCameraAxisInput(new Set(['w', 'd']), { orderEligibleUnitCount: 0, hasPipetteTarget: false });
    expect(diag.panX).toBeCloseTo(Math.SQRT1_2, 5);
    expect(diag.panY).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(diag.yaw).toBe(0);

    // 选中战斗单位时 WASD 不驱动相机，但方向键照常驱动
    const rtsHeld = computeCameraAxisInput(new Set(['w', 'a', 'ArrowRight', 'e']), { orderEligibleUnitCount: 2, hasPipetteTarget: true });
    expect(rtsHeld).toEqual({ panX: 1, panY: 0, yaw: 1 });

    // 指向建筑时 Q 不偏航，Z 仍可偏航
    expect(computeCameraAxisInput(new Set(['q']), { orderEligibleUnitCount: 0, hasPipetteTarget: true }).yaw).toBe(0);
    expect(computeCameraAxisInput(new Set(['q']), { orderEligibleUnitCount: 0, hasPipetteTarget: false }).yaw).toBe(-1);
    expect(computeCameraAxisInput(new Set(['z']), { orderEligibleUnitCount: 0, hasPipetteTarget: true }).yaw).toBe(-1);
  });

  it('HOTKEY_LEGEND_GROUPS 覆盖全部 5 大分类且条目完整', () => {
    expect(HOTKEY_LEGEND_GROUPS.map((g) => g.id)).toEqual(['camera', 'construction', 'logistics', 'rts', 'ui']);
    for (const group of HOTKEY_LEGEND_GROUPS) {
      expect(group.title.length).toBeGreaterThan(0);
      expect(group.items.length).toBeGreaterThan(0);
      for (const item of group.items) {
        expect(item.keys.length).toBeGreaterThan(0);
        expect(item.label.length).toBeGreaterThan(0);
      }
    }
  });
});

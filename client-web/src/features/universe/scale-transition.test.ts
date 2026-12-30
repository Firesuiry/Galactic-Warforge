import { describe, expect, it, beforeEach } from 'vitest';

import {
  DEFAULT_SCALE_CHARGE_CONFIG,
  isCanvasWheelEligible,
  isUniverseTransitionFrozen,
  normalizeWheelDeltaY,
  ScaleBoundaryCharger,
  ScaleTransitionGate,
  useUniverseTransitionStore,
} from './scale-transition';

describe('scale-transition 宇宙三层滚轮无缝切层状态机', () => {
  beforeEach(() => {
    useUniverseTransitionStore.getState().resetAll();
  });

  it('越界同向滚轮需超过阻尼阈值才触发，单次大步进不会一帧误触', () => {
    const gate = new ScaleTransitionGate();
    const charger = new ScaleBoundaryCharger(undefined, gate);

    // 第一次滚轮（即便 deltaY 很大，也受 maxStepPerEvent 限制，仅给出蓄力进度不直接切层）
    const first = charger.feed({
      deltaY: 300,
      atBoundary: true,
      boundaryDirection: 'out',
      nowMs: 1000,
    });
    expect(first.triggered).toBe(false);
    expect(first.direction).toBe('out');
    expect(first.progress).toBeGreaterThan(0.4);
    expect(first.progress).toBeLessThan(1);

    // 第二次同向滚轮累加越过阈值 → 触发切层
    const second = charger.feed({
      deltaY: 120,
      atBoundary: true,
      boundaryDirection: 'out',
      nowMs: 1040,
    });
    expect(second.triggered).toBe(true);
    expect(second.direction).toBe('out');
    expect(second.progress).toBe(1);
  });

  it('反向滚轮、离开边界或停顿超时后蓄力自动清零，防止误触', () => {
    const gate = new ScaleTransitionGate();
    const charger = new ScaleBoundaryCharger(undefined, gate);

    const r1 = charger.feed({ deltaY: 110, atBoundary: true, boundaryDirection: 'out', nowMs: 1000 });
    expect(r1.progress).toBeCloseTo(0.5, 2);

    // 反向滚轮立即清零
    const r2 = charger.feed({ deltaY: -80, atBoundary: true, boundaryDirection: 'out', nowMs: 1030 });
    expect(r2.progress).toBe(0);
    expect(r2.triggered).toBe(false);

    // 重新蓄力后离开边界立即清零
    charger.feed({ deltaY: -110, atBoundary: true, boundaryDirection: 'in', nowMs: 1100 });
    const r3 = charger.feed({ deltaY: -110, atBoundary: false, boundaryDirection: 'in', nowMs: 1130 });
    expect(r3.progress).toBe(0);
    expect(r3.triggered).toBe(false);

    // 停顿超过 decayMs 后蓄力归零
    charger.feed({ deltaY: -110, atBoundary: true, boundaryDirection: 'in', nowMs: 1200 });
    expect(charger.peekProgress(1200 + DEFAULT_SCALE_CHARGE_CONFIG.decayMs + 10)).toBe(0);
    const r4 = charger.feed({
      deltaY: -110,
      atBoundary: true,
      boundaryDirection: 'in',
      nowMs: 1200 + DEFAULT_SCALE_CHARGE_CONFIG.decayMs + 20,
    });
    expect(r4.triggered).toBe(false);
    expect(r4.progress).toBeCloseTo(0.5, 2);
  });

  it('切层后进入冷却，并拦截持续高频同向惯性滚轮防连穿两层', () => {
    const gate = new ScaleTransitionGate({ cooldownMs: 450, inertiaGapMs: 110, maxInertiaLockMs: 900 });
    const chargerA = new ScaleBoundaryCharger(undefined, gate);
    const chargerB = new ScaleBoundaryCharger(undefined, gate);

    // A 层触发向外切层
    chargerA.feed({ deltaY: 120, atBoundary: true, boundaryDirection: 'out', nowMs: 1000 });
    const fired = chargerA.feed({ deltaY: 120, atBoundary: true, boundaryDirection: 'out', nowMs: 1030 });
    expect(fired.triggered).toBe(true);

    // 冷却期内（+200ms）新层级 B 收到同向滚轮被拦截
    const duringCooldown = chargerB.feed({ deltaY: 120, atBoundary: true, boundaryDirection: 'out', nowMs: 1230 });
    expect(duringCooldown.blockedByCooldown).toBe(true);
    expect(duringCooldown.triggered).toBe(false);

    // 冷却期临近结束仍有高频惯性尾迹（间隔 80ms < inertiaGapMs）→ 继续拦截不穿透
    chargerB.feed({ deltaY: 120, atBoundary: true, boundaryDirection: 'out', nowMs: 1450 });
    const inertiaTail = chargerB.feed({ deltaY: 120, atBoundary: true, boundaryDirection: 'out', nowMs: 1530 });
    expect(inertiaTail.blockedByCooldown).toBe(true);
    expect(inertiaTail.triggered).toBe(false);

    // 短暂停顿超过 inertiaGapMs 后，主动再次滚动可正常触发
    const deliberate1 = chargerB.feed({ deltaY: 120, atBoundary: true, boundaryDirection: 'out', nowMs: 1720 });
    expect(deliberate1.blockedByCooldown).toBe(false);
    expect(deliberate1.triggered).toBe(false);
    const deliberate2 = chargerB.feed({ deltaY: 120, atBoundary: true, boundaryDirection: 'out', nowMs: 1760 });
    expect(deliberate2.triggered).toBe(true);
  });

  it('支持双向切层（in/out）并在 ?freeze=1 或修饰键/面板内滚动时禁用', () => {
    const gate = new ScaleTransitionGate();
    const charger = new ScaleBoundaryCharger(undefined, gate);

    // ?freeze=1 下完全禁用
    const frozen1 = charger.feed({ deltaY: 240, atBoundary: true, boundaryDirection: 'out', nowMs: 1000, frozen: true });
    const frozen2 = charger.feed({ deltaY: 240, atBoundary: true, boundaryDirection: 'out', nowMs: 1020, frozen: true });
    expect(frozen1.triggered).toBe(false);
    expect(frozen2.triggered).toBe(false);
    expect(frozen2.progress).toBe(0);

    // Alt+Wheel（建造旋转）与面板内滚动不蓄力不触发
    const altRes = charger.feed({ deltaY: 240, atBoundary: true, boundaryDirection: 'out', nowMs: 1100, altKey: true });
    expect(altRes.triggered).toBe(false);
    expect(altRes.progress).toBe(0);
    const panelRes = charger.feed({ deltaY: 240, atBoundary: true, boundaryDirection: 'out', nowMs: 1120, inPanel: true });
    expect(panelRes.triggered).toBe(false);
    expect(panelRes.progress).toBe(0);

    // 反向钻入（in, deltaY < 0）可正常触发
    charger.feed({ deltaY: -120, atBoundary: true, boundaryDirection: 'in', nowMs: 2000 });
    const drillIn = charger.feed({ deltaY: -120, atBoundary: true, boundaryDirection: 'in', nowMs: 2040 });
    expect(drillIn.triggered).toBe(true);
    expect(drillIn.direction).toBe('in');
  });

  it('isCanvasWheelEligible 拒绝侧边面板/弹窗/Alt 组合键，放行纯画布表面', () => {
    const host = document.createElement('div');
    const canvas = document.createElement('canvas');
    const aside = document.createElement('aside');
    const drawer = document.createElement('div');
    drawer.className = 'map-drawer';
    const drawerItem = document.createElement('div');
    drawer.appendChild(drawerItem);
    host.appendChild(canvas);
    host.appendChild(aside);
    host.appendChild(drawer);

    expect(isCanvasWheelEligible({ target: canvas, altKey: false, ctrlKey: false, metaKey: false }, host)).toBe(true);
    expect(isCanvasWheelEligible({ target: canvas, altKey: true, ctrlKey: false, metaKey: false }, host)).toBe(false);
    expect(isCanvasWheelEligible({ target: aside, altKey: false, ctrlKey: false, metaKey: false }, host)).toBe(false);
    expect(isCanvasWheelEligible({ target: drawerItem, altKey: false, ctrlKey: false, metaKey: false }, host)).toBe(false);
    expect(isCanvasWheelEligible({ target: document.createElement('div'), altKey: false, ctrlKey: false, metaKey: false }, host)).toBe(false);
  });

  it('标准化滚轮 deltaMode 与 freeze 查询判定、跨层镜头衔接一次性消费', () => {
    expect(normalizeWheelDeltaY({ deltaY: 3, deltaMode: 1 })).toBe(96);
    expect(normalizeWheelDeltaY({ deltaY: 1, deltaMode: 2 })).toBe(400);
    expect(normalizeWheelDeltaY({ deltaY: -42, deltaMode: 0 })).toBe(-42);
    expect(isUniverseTransitionFrozen('?freeze=1')).toBe(true);
    expect(isUniverseTransitionFrozen('?planet=p1')).toBe(false);

    const store = useUniverseTransitionStore.getState();
    store.beginTransition({ from: 'planet', to: 'system', direction: 'out', planetId: 'p-1', systemId: 's-1' }, 5000);
    // 目标层不匹配时不消费
    expect(store.consumeEntry('galaxy', 4000, 5100)).toBeNull();
    // 目标层匹配时一次性消费
    const entry = store.consumeEntry('system', 4000, 5100);
    expect(entry).toMatchObject({ from: 'planet', to: 'system', direction: 'out', planetId: 'p-1', systemId: 's-1' });
    expect(store.consumeEntry('system', 4000, 5120)).toBeNull();
  });
});

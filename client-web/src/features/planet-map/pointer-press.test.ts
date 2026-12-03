import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { exceedsDragThreshold, POINTER_DRAG_THRESHOLD_PX, PointerPress } from './pointer-press';

/**
 * jsdom 不实现 PointerEvent / setPointerCapture，这里补最小实现：
 * setPointerCapture 可被替换成抛错（浏览器在指针已释放时会抛 NotFoundError）。
 */
function installPointerSupport(options: { captureThrows?: boolean } = {}) {
  class TestPointerEvent extends MouseEvent {
    pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
    }
  }
  vi.stubGlobal('PointerEvent', TestPointerEvent);
  const captured = new Set<number>();
  Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
    configurable: true,
    value(this: HTMLElement, id: number) {
      if (options.captureThrows) throw new DOMException('InvalidPointerId', 'NotFoundError');
      captured.add(id);
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', {
    configurable: true,
    value: (id: number) => captured.has(id),
  });
  Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', {
    configurable: true,
    value: (id: number) => { captured.delete(id); },
  });
  return captured;
}

function pointer(type: string, init: PointerEventInit = {}) {
  return new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, ...init });
}

describe('PointerPress：LMB/MMB/RMB 按下抬起、5px 欧氏阈值与右键菜单抑制', () => {
  let element: HTMLElement;
  let onRelease: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    installPointerSupport();
    element = document.createElement('canvas');
    document.body.appendChild(element);
    onRelease = vi.fn();
  });

  afterEach(() => {
    element.remove();
  });

  it('画布内按下抬起：收尾一次且 tap=true，捕获已释放', () => {
    const press = new PointerPress(element, onRelease);
    press.attach();
    element.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 20 }));
    expect(press.press).toMatchObject({ startX: 10, startY: 20, x: 10, y: 20, button: 0, moved: false });
    element.dispatchEvent(pointer('pointerup', { clientX: 10, clientY: 20 }));
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(onRelease.mock.calls[0][1]).toBe(true);
    expect(onRelease.mock.calls[0][2]).toBe(0);
    expect(press.press).toBeNull();
    expect(element.hasPointerCapture(1)).toBe(false);
    press.detach();
  });

  it('5px 欧氏拖拽阈值：斜移 (3,4) 恰好 5px 仍为点击，(4,4) ≈ 5.66px 判为拖拽', () => {
    expect(POINTER_DRAG_THRESHOLD_PX).toBe(5);
    expect(exceedsDragThreshold(3, 4)).toBe(false);
    expect(exceedsDragThreshold(4, 4)).toBe(true);

    const press = new PointerPress(element, onRelease);
    press.attach();
    element.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100 }));
    // (103, 104) 距起点欧氏距离 = 5px → 仍在死区内，不判拖拽
    expect(press.updateMove(103, 104)).toBe(false);
    expect(press.press?.moved).toBe(false);
    element.dispatchEvent(pointer('pointerup', { clientX: 103, clientY: 104 }));
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(onRelease.mock.calls[0][1]).toBe(true);

    // (104, 104) 距起点欧氏距离 ≈ 5.66px > 5px → 判为拖拽
    element.dispatchEvent(pointer('pointerdown', { clientX: 100, clientY: 100 }));
    expect(press.updateMove(104, 104)).toBe(true);
    expect(press.press?.moved).toBe(true);
    element.dispatchEvent(pointer('pointerup', { clientX: 104, clientY: 104 }));
    expect(onRelease).toHaveBeenCalledTimes(2);
    expect(onRelease.mock.calls[1][1]).toBe(false);
    press.detach();
  });

  it('支持 MMB (button=1) 与 RMB (button=2) 独立点击/拖拽区分，且 MMB 按下阻止默认滚动', () => {
    const press = new PointerPress(element, onRelease);
    press.attach();

    // MMB 按下应 preventDefault() 阻止浏览器自动滚屏
    const mmbDown = pointer('pointerdown', { button: 1, clientX: 50, clientY: 50 });
    element.dispatchEvent(mmbDown);
    expect(mmbDown.defaultPrevented).toBe(true);
    expect(press.press?.button).toBe(1);
    expect(press.updateMove(80, 50)).toBe(true);
    window.dispatchEvent(pointer('pointerup', { button: 1, clientX: 80, clientY: 50 }));
    expect(onRelease).toHaveBeenLastCalledWith(expect.anything(), false, 1);

    // 干净的 RMB 点击：tap=true, button=2，且不拦截紧随其后的 contextmenu（交由 RTS/取消建造处理）
    const parentCtx = vi.fn();
    element.addEventListener('contextmenu', parentCtx);
    element.dispatchEvent(pointer('pointerdown', { button: 2, clientX: 20, clientY: 20 }));
    expect(press.updateMove(22, 22)).toBe(false);
    window.dispatchEvent(pointer('pointerup', { button: 2, clientX: 22, clientY: 22 }));
    expect(onRelease).toHaveBeenLastCalledWith(expect.anything(), true, 2);

    const cleanCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    element.dispatchEvent(cleanCtx);
    expect(parentCtx).toHaveBeenCalledTimes(1);

    // RMB 拖拽（> 5px）：tap=false, button=2，且自动抑制随后的原生 contextmenu
    element.dispatchEvent(pointer('pointerdown', { button: 2, clientX: 20, clientY: 20 }));
    expect(press.updateMove(40, 20)).toBe(true);
    window.dispatchEvent(pointer('pointerup', { button: 2, clientX: 40, clientY: 20 }));
    expect(onRelease).toHaveBeenLastCalledWith(expect.anything(), false, 2);

    const draggedCtx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    element.dispatchEvent(draggedCtx);
    expect(draggedCtx.defaultPrevented).toBe(true);
    expect(parentCtx).toHaveBeenCalledTimes(1); // 未穿透到 RTS contextmenu 监听
    press.detach();
  });

  it('多键并发互不串扰：按住左键时抬起右键不会提前结束左键按下', () => {
    const press = new PointerPress(element, onRelease);
    press.attach();
    element.dispatchEvent(pointer('pointerdown', { button: 0, clientX: 10, clientY: 10 }));
    window.dispatchEvent(pointer('pointerup', { button: 2, clientX: 10, clientY: 10 }));
    expect(press.press).not.toBeNull();
    expect(onRelease).not.toHaveBeenCalled();
    window.dispatchEvent(pointer('pointerup', { button: 0, clientX: 10, clientY: 10 }));
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(onRelease.mock.calls[0][2]).toBe(0);
    press.detach();
  });

  it('抬起落在画布外（pointerup 只到 window）：仍然收尾且 tap=true', () => {
    const press = new PointerPress(element, onRelease);
    press.attach();
    element.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 20 }));
    window.dispatchEvent(pointer('pointerup', { clientX: 10, clientY: 20 }));
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(onRelease.mock.calls[0][1]).toBe(true);
    expect(press.press).toBeNull();
    press.detach();
  });

  it('拖拽（超过阈值）后抬起：tap=false，不会误触发落点', () => {
    const press = new PointerPress(element, onRelease);
    press.attach();
    element.dispatchEvent(pointer('pointerdown', { clientX: 10, clientY: 20 }));
    press.markMoved(40, 60);
    window.dispatchEvent(pointer('pointerup', { clientX: 40, clientY: 60 }));
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(onRelease.mock.calls[0][1]).toBe(false);
    press.detach();
  });

  it('setPointerCapture 抛错（浏览器拒绝/合成事件）：点击仍然收尾落地', () => {
    installPointerSupport({ captureThrows: true });
    const press = new PointerPress(element, onRelease);
    press.attach();
    expect(() => element.dispatchEvent(pointer('pointerdown'))).not.toThrow();
    expect(press.press).not.toBeNull();
    window.dispatchEvent(pointer('pointerup'));
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(press.press).toBeNull();
    press.detach();
  });

  it('pointercancel / lostpointercapture / window blur 都清掉按下状态，后续点击不受影响', () => {
    const press = new PointerPress(element, onRelease);
    press.attach();
    for (const interrupt of [
      () => element.dispatchEvent(pointer('pointercancel')),
      () => element.dispatchEvent(pointer('lostpointercapture')),
      () => window.dispatchEvent(new Event('blur')),
    ]) {
      element.dispatchEvent(pointer('pointerdown', { clientX: 1, clientY: 1 }));
      interrupt();
      expect(press.press).toBeNull();
      expect(onRelease).not.toHaveBeenCalled();
      element.dispatchEvent(pointer('pointerdown', { clientX: 5, clientY: 5 }));
      window.dispatchEvent(pointer('pointerup', { clientX: 5, clientY: 5 }));
      expect(onRelease).toHaveBeenCalledTimes(1);
      onRelease.mockClear();
    }
    press.detach();
  });

  it('没有按下时的指针抬起不产生落点', () => {
    const press = new PointerPress(element, onRelease);
    press.attach();
    window.dispatchEvent(pointer('pointerup'));
    expect(onRelease).not.toHaveBeenCalled();
    press.detach();
  });

  it('detach 后不再响应任何指针事件（场景销毁）', () => {
    const press = new PointerPress(element, onRelease);
    press.attach();
    element.dispatchEvent(pointer('pointerdown'));
    press.detach();
    window.dispatchEvent(pointer('pointerup'));
    expect(onRelease).not.toHaveBeenCalled();
    expect(press.press).not.toBeNull();
  });
});

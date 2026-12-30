import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

import {
  isMechaDriveIdle,
  resolveMechaDriveAxis,
  useMechaDriveKeys,
} from '@/features/planet-map/use-mecha-drive-keys';

function dispatchKey(type: 'keydown' | 'keyup', key: string, options: KeyboardEventInit = {}, target?: EventTarget) {
  const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...options });
  (target ?? window).dispatchEvent(event);
  return event;
}

describe('resolveMechaDriveAxis（屏幕方向轴聚合）', () => {
  it('WASD 映射到屏幕上下左右，对向同时按下归零', () => {
    expect(resolveMechaDriveAxis(new Set(['w']))).toEqual({ x: 0, y: 1 });
    expect(resolveMechaDriveAxis(new Set(['s']))).toEqual({ x: 0, y: -1 });
    expect(resolveMechaDriveAxis(new Set(['a']))).toEqual({ x: -1, y: 0 });
    expect(resolveMechaDriveAxis(new Set(['d']))).toEqual({ x: 1, y: 0 });
    expect(resolveMechaDriveAxis(new Set(['w', 'd']))).toEqual({ x: 1, y: 1 });
    expect(resolveMechaDriveAxis(new Set(['w', 's']))).toEqual({ x: 0, y: 0 });
    expect(isMechaDriveIdle(resolveMechaDriveAxis(new Set(['w', 's'])))).toBe(true);
    expect(isMechaDriveIdle(resolveMechaDriveAxis(new Set()))).toBe(true);
  });
});

describe('useMechaDriveKeys（WASD 驱动默认机甲）', () => {
  it('按下立即下达一次，抬起后停止；按住期间按间隔续发', () => {
    vi.useFakeTimers();
    const onDrive = vi.fn();
    const resolveTarget = vi.fn((axis: { x: number; y: number }) => ({
      direction: axis.y > 0 ? ('north' as const) : ('south' as const),
      position: { x: 10, y: 10 + axis.y },
    }));
    renderHook(() => useMechaDriveKeys({ enabled: true, mechaId: 'u-2', resolveTarget, onDrive }));

    dispatchKey('keydown', 'w');
    expect(onDrive).toHaveBeenCalledTimes(1);
    expect(onDrive).toHaveBeenLastCalledWith({ direction: 'north', position: { x: 10, y: 11 } });

    // 同键 repeat 不重复触发
    dispatchKey('keydown', 'w', { repeat: true });
    expect(onDrive).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(600);
    expect(onDrive.mock.calls.length).toBeGreaterThan(1);

    const before = onDrive.mock.calls.length;
    dispatchKey('keyup', 'w');
    vi.advanceTimersByTime(1200);
    expect(onDrive.mock.calls.length).toBe(before);
    vi.useRealTimers();
  });

  it('无机甲 id、输入框聚焦、Ctrl/Meta/Alt 组合键与窗口失焦一律不发指令', () => {
    const onDrive = vi.fn();
    const resolveTarget = vi.fn(() => ({ direction: 'north' as const, position: { x: 1, y: 1 } }));
    const { rerender } = renderHook(
      ({ mechaId }: { mechaId?: string }) => useMechaDriveKeys({ enabled: true, mechaId, resolveTarget, onDrive }),
      { initialProps: { mechaId: undefined as string | undefined } },
    );

    dispatchKey('keydown', 'w');
    expect(onDrive).not.toHaveBeenCalled();

    rerender({ mechaId: 'u-2' });
    const input = document.createElement('input');
    document.body.appendChild(input);
    dispatchKey('keydown', 'w', {}, input);
    expect(onDrive).not.toHaveBeenCalled();
    input.remove();

    dispatchKey('keydown', 'd', { ctrlKey: true });
    dispatchKey('keydown', 'a', { metaKey: true });
    dispatchKey('keydown', 's', { altKey: true });
    expect(onDrive).not.toHaveBeenCalled();

    dispatchKey('keydown', 'w');
    expect(onDrive).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('blur'));
    vi.useFakeTimers();
    vi.advanceTimersByTime(2000);
    expect(onDrive).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it('resolveTarget 返回 null（机甲位置未知/不可走）时不下达指令', () => {
    const onDrive = vi.fn();
    renderHook(() => useMechaDriveKeys({
      enabled: true,
      mechaId: 'u-2',
      resolveTarget: () => null,
      onDrive,
    }));
    dispatchKey('keydown', 'd');
    expect(onDrive).not.toHaveBeenCalled();
  });

  it('onAxisChange 在 WASD 按下/组合/抬起/失焦时实时推送方向轴（0 延迟连续操控）', () => {
    const onAxisChange = vi.fn();
    renderHook(() => useMechaDriveKeys({ enabled: true, mechaId: 'u-2', onAxisChange }));

    dispatchKey('keydown', 'w');
    expect(onAxisChange).toHaveBeenLastCalledWith({ x: 0, y: 1 });

    dispatchKey('keydown', 'd');
    expect(onAxisChange).toHaveBeenLastCalledWith({ x: 1, y: 1 });

    dispatchKey('keyup', 'w');
    expect(onAxisChange).toHaveBeenLastCalledWith({ x: 1, y: 0 });

    window.dispatchEvent(new Event('blur'));
    expect(onAxisChange).toHaveBeenLastCalledWith({ x: 0, y: 0 });
  });
});

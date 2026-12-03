import { describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

import {
  resolveCameraControllerInput,
  usePlanetCameraKeys,
} from '@/features/planet-map/use-planet-camera-keys';
import type { CameraControllerInput } from '@/features/planet-map/three/camera-controller';

function dispatchKey(type: 'keydown' | 'keyup', key: string, options: KeyboardEventInit = {}, target?: EventTarget) {
  const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...options });
  (target ?? window).dispatchEvent(event);
  return event;
}

describe('resolveCameraControllerInput（坐标系与无冲突映射）', () => {
  it('W/ArrowUp 映射到 panY=+1，S/ArrowDown 映射到 panY=-1，对角归一化', () => {
    expect(resolveCameraControllerInput(new Set(['w']), { orderEligibleUnitCount: 0, hasPipetteTarget: false }))
      .toEqual({ panX: 0, panY: 1, yaw: 0, fast: false });
    expect(resolveCameraControllerInput(new Set(['s']), { orderEligibleUnitCount: 0, hasPipetteTarget: false }))
      .toEqual({ panX: 0, panY: -1, yaw: 0, fast: false });
    expect(resolveCameraControllerInput(new Set(['a']), { orderEligibleUnitCount: 0, hasPipetteTarget: false }))
      .toEqual({ panX: -1, panY: 0, yaw: 0, fast: false });
    expect(resolveCameraControllerInput(new Set(['d']), { orderEligibleUnitCount: 0, hasPipetteTarget: false }))
      .toEqual({ panX: 1, panY: 0, yaw: 0, fast: false });

    const diag = resolveCameraControllerInput(new Set(['w', 'd']), { orderEligibleUnitCount: 0, hasPipetteTarget: false });
    expect(diag.panX).toBeCloseTo(Math.SQRT1_2, 5);
    expect(diag.panY).toBeCloseTo(Math.SQRT1_2, 5);
  });

  it('选中战斗单位时 WASD 让位于 RTS 指令，方向键仍始终平移', () => {
    expect(resolveCameraControllerInput(new Set(['w', 'a']), { orderEligibleUnitCount: 2, hasPipetteTarget: false }))
      .toEqual({ panX: 0, panY: 0, yaw: 0, fast: false });
    const arrows = resolveCameraControllerInput(new Set(['ArrowUp', 'ArrowLeft']), { orderEligibleUnitCount: 2, hasPipetteTarget: false });
    expect(arrows.panX).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(arrows.panY).toBeCloseTo(Math.SQRT1_2, 5);
  });

  it('指向建筑时 Q 让位于吸管，Shift+Q / E / Z / C 仍可连续偏航', () => {
    expect(resolveCameraControllerInput(new Set(['q']), { orderEligibleUnitCount: 0, hasPipetteTarget: true }))
      .toEqual({ panX: 0, panY: 0, yaw: 0, fast: false });
    expect(resolveCameraControllerInput(new Set(['q', 'shift']), { orderEligibleUnitCount: 0, hasPipetteTarget: true }))
      .toEqual({ panX: 0, panY: 0, yaw: -1, fast: true });
    expect(resolveCameraControllerInput(new Set(['e']), { orderEligibleUnitCount: 0, hasPipetteTarget: true }))
      .toEqual({ panX: 0, panY: 0, yaw: 1, fast: false });
    expect(resolveCameraControllerInput(new Set(['z']), { orderEligibleUnitCount: 0, hasPipetteTarget: true }))
      .toEqual({ panX: 0, panY: 0, yaw: -1, fast: false });
    expect(resolveCameraControllerInput(new Set(['c']), { orderEligibleUnitCount: 0, hasPipetteTarget: true }))
      .toEqual({ panX: 0, panY: 0, yaw: 1, fast: false });
  });
});

describe('usePlanetCameraKeys（持续键盘相机控制 Hook）', () => {
  it('按下/抬起 WASD、方向键与 Shift 实时推送输入，方向键 preventDefault', () => {
    const onAxisChange = vi.fn<(input: CameraControllerInput) => void>();
    const onClear = vi.fn();
    renderHook(() => usePlanetCameraKeys({
      enabled: true,
      orderEligibleUnitCount: 0,
      hasPipetteTarget: false,
      onAxisChange,
      onClear,
    }));

    dispatchKey('keydown', 'w');
    expect(onAxisChange).toHaveBeenLastCalledWith({ panX: 0, panY: 1, yaw: 0, fast: false });

    dispatchKey('keydown', 'Shift', { shiftKey: true });
    expect(onAxisChange).toHaveBeenLastCalledWith({ panX: 0, panY: 1, yaw: 0, fast: true });

    dispatchKey('keyup', 'w', { shiftKey: true });
    expect(onAxisChange).toHaveBeenLastCalledWith({ panX: 0, panY: 0, yaw: 0, fast: true });

    const arrowEvent = dispatchKey('keydown', 'ArrowRight');
    expect(arrowEvent.defaultPrevented).toBe(true);
    expect(onAxisChange).toHaveBeenLastCalledWith({ panX: 1, panY: 0, yaw: 0, fast: false });

    dispatchKey('keyup', 'ArrowRight');
    expect(onAxisChange).toHaveBeenLastCalledWith({ panX: 0, panY: 0, yaw: 0, fast: false });
  });

  it('输入框聚焦、Ctrl/Meta/Alt 组合键不拦截；窗口失焦立刻清空防粘键', () => {
    const onAxisChange = vi.fn();
    const onClear = vi.fn();
    renderHook(() => usePlanetCameraKeys({
      enabled: true,
      orderEligibleUnitCount: 0,
      hasPipetteTarget: false,
      onAxisChange,
      onClear,
    }));

    const input = document.createElement('input');
    document.body.appendChild(input);
    dispatchKey('keydown', 'w', {}, input);
    expect(onAxisChange).not.toHaveBeenCalled();
    input.remove();

    dispatchKey('keydown', 'd', { ctrlKey: true });
    dispatchKey('keydown', 'q', { altKey: true });
    expect(onAxisChange).not.toHaveBeenCalled();

    dispatchKey('keydown', 'a');
    expect(onAxisChange).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('blur'));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('按住 W 期间选中战斗单位：立刻把平移归零，避免镜头继续漂移', () => {
    const onAxisChange = vi.fn();
    const { rerender } = renderHook(
      ({ count }: { count: number }) => usePlanetCameraKeys({
        enabled: true,
        orderEligibleUnitCount: count,
        hasPipetteTarget: false,
        onAxisChange,
      }),
      { initialProps: { count: 0 } },
    );

    dispatchKey('keydown', 'w');
    expect(onAxisChange).toHaveBeenLastCalledWith({ panX: 0, panY: 1, yaw: 0, fast: false });

    rerender({ count: 3 });
    expect(onAxisChange).toHaveBeenLastCalledWith({ panX: 0, panY: 0, yaw: 0, fast: false });
  });

  it('悬停建筑上按 Q（吸管）零偏航泄漏：即使随后悬停离开也不触发 yaw，Shift+Q 仍可偏航', () => {
    let hoveringBuilding = true;
    const onAxisChange = vi.fn();
    const { rerender } = renderHook(
      ({ hasPipetteTarget }: { hasPipetteTarget: boolean }) => usePlanetCameraKeys({
        enabled: true,
        orderEligibleUnitCount: 0,
        hasPipetteTarget,
        isPipetteTarget: () => hoveringBuilding,
        onAxisChange,
      }),
      { initialProps: { hasPipetteTarget: true } },
    );

    // 悬停建筑时按 Q：不得入队也不得触发任何 yaw（0.00° 泄漏）
    dispatchKey('keydown', 'q');
    expect(onAxisChange).not.toHaveBeenCalled();

    // 吸管进入建造模式或鼠标移离建筑后：因为 q 未入队，rerender 也不会漏出偏航
    hoveringBuilding = false;
    rerender({ hasPipetteTarget: false });
    expect(onAxisChange).not.toHaveBeenCalled();
    dispatchKey('keyup', 'q');
    expect(onAxisChange).not.toHaveBeenCalled();

    // 悬停建筑时按 Shift+Q：仍显式触发加速偏航
    hoveringBuilding = true;
    rerender({ hasPipetteTarget: true });
    dispatchKey('keydown', 'Q', { shiftKey: true });
    expect(onAxisChange).toHaveBeenLastCalledWith({ panX: 0, panY: 0, yaw: -1, fast: true });
    dispatchKey('keyup', 'Q', { shiftKey: false });
  });
});

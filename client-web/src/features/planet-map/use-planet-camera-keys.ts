/**
 * AAA 球面相机键盘持续控制 Hook（`usePlanetCameraKeys`）：
 *
 * 将按住中的键盘状态映射为 `SphereCameraController` 的连续归一化输入：
 * - `WASD`：未选中可受理战斗指令单位时大圆平滑平移（选中战斗单位时自动让位于 RTS `A/P/G/S/H`）；
 * - 方向键 `↑↓←→`：任意状态下始终平移镜头（并阻止页面滚动）；
 * - `Q/E`、`Z/C`：绕地表中心法线连续航向偏航（指向建筑时 `Q` 让位于 DSP 吸管，`Shift+Q`/`E`/`Z`/`C` 始终有效）；
 * - `Shift`：加速档；
 * - 输入框聚焦、带 `Ctrl/Meta/Alt` 修饰键、窗口失焦或页面隐藏时自动归零，绝不粘键。
 */

import { useEffect, useRef } from 'react';

import { computeCameraAxisInput, isEditableTarget } from '@/features/planet-map/hotkey-map';
import type { CameraControllerInput } from '@/features/planet-map/three/camera-controller';

export interface UsePlanetCameraKeysInput {
  /** 3D 场景就绪后启用（未就绪时保持静默）。 */
  enabled?: boolean;
  /** 当前选中的可受理 unit_order 战斗单位数（>0 时 WASD 自动让位于 RTS 指令）。 */
  orderEligibleUnitCount: number;
  /** 当前是否悬停在建筑上（Q 键为吸管时抑制 Q 偏航；Shift+Q / E / Z / C 不受影响）。 */
  hasPipetteTarget: boolean;
  /** 可选同步实时判定（直接读 store.hoveredTile，消除 React 渲染滞后造成的 Q 偏航泄漏）。 */
  isPipetteTarget?: () => boolean;
  /** 推送归一化相机输入到 `PlanetThreeScene.setCameraKeyInput`。 */
  onAxisChange: (input: CameraControllerInput) => void;
  /** 失焦 / 禁用 / 卸载时彻底清空按键与惯性（`PlanetThreeScene.clearCameraKeyInputs`）。 */
  onClear?: () => void;
}

const CAMERA_KEY_SET = new Set([
  'w', 'a', 's', 'd',
  'q', 'e', 'z', 'c',
  'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
  'shift',
]);

function normalizeTrackedKey(key: string): string | null {
  if (key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight') {
    return key;
  }
  const lower = key.toLowerCase();
  return CAMERA_KEY_SET.has(lower) ? lower : null;
}

/**
 * 纯函数：把当前按住的键集合转为 `SphereCameraController` 输入坐标系
 *（`hotkey-map` 的 `panY=-1` 为北/上，而 `SphereCameraController` 的 `panY=+1` 为屏幕上/北）。
 */
export function resolveCameraControllerInput(
  pressedKeys: ReadonlySet<string>,
  ctx: { orderEligibleUnitCount: number; hasPipetteTarget: boolean },
): CameraControllerInput {
  const fast = pressedKeys.has('shift');
  const axis = computeCameraAxisInput(pressedKeys, {
    orderEligibleUnitCount: ctx.orderEligibleUnitCount,
    hasPipetteTarget: ctx.hasPipetteTarget && !fast,
  });
  return {
    panX: axis.panX,
    panY: axis.panY === 0 ? 0 : -axis.panY,
    yaw: axis.yaw,
    fast,
  };
}

export function usePlanetCameraKeys({
  enabled = true,
  orderEligibleUnitCount,
  hasPipetteTarget,
  isPipetteTarget,
  onAxisChange,
  onClear,
}: UsePlanetCameraKeysInput): void {
  const pressedRef = useRef<Set<string>>(new Set());
  const ctxRef = useRef({ orderEligibleUnitCount, hasPipetteTarget, isPipetteTarget });
  ctxRef.current = { orderEligibleUnitCount, hasPipetteTarget, isPipetteTarget };
  const callbacksRef = useRef({ onAxisChange, onClear });
  callbacksRef.current = { onAxisChange, onClear };

  // 选中战斗单位或悬停建筑变化时立即重算当前按住键的映射（例如按住 W 时突然选中单位立即停滑）。
  useEffect(() => {
    if (!enabled || pressedRef.current.size === 0) return;
    callbacksRef.current.onAxisChange(resolveCameraControllerInput(pressedRef.current, {
      orderEligibleUnitCount,
      hasPipetteTarget,
    }));
  }, [enabled, orderEligibleUnitCount, hasPipetteTarget]);

  useEffect(() => {
    if (!enabled) {
      if (pressedRef.current.size > 0) {
        pressedRef.current.clear();
      }
      callbacksRef.current.onClear?.();
      return undefined;
    }

    const emit = () => {
      const pipetteActive = ctxRef.current.isPipetteTarget
        ? ctxRef.current.isPipetteTarget()
        : ctxRef.current.hasPipetteTarget;
      callbacksRef.current.onAxisChange(resolveCameraControllerInput(pressedRef.current, {
        orderEligibleUnitCount: ctxRef.current.orderEligibleUnitCount,
        hasPipetteTarget: pipetteActive,
      }));
    };

    const clearAll = () => {
      if (pressedRef.current.size === 0) return;
      pressedRef.current.clear();
      if (callbacksRef.current.onClear) {
        callbacksRef.current.onClear();
      } else {
        callbacksRef.current.onAxisChange({ panX: 0, panY: 0, yaw: 0, fast: false });
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isEditableTarget(event.target)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const tracked = normalizeTrackedKey(event.key);
      if (!tracked) return;
      // 悬停建筑上按 Q（无 Shift）由 DSP 吸管独占：绝不把 q 记入按住集合，彻底杜绝 0° 以上偏航泄漏。
      if (tracked === 'q' && !event.shiftKey) {
        const pipetteActive = ctxRef.current.isPipetteTarget
          ? ctxRef.current.isPipetteTarget()
          : ctxRef.current.hasPipetteTarget;
        if (pipetteActive) return;
      }
      if (tracked.startsWith('Arrow')) {
        event.preventDefault();
      }
      const had = pressedRef.current.has(tracked);
      pressedRef.current.add(tracked);
      if (event.shiftKey || tracked === 'shift') pressedRef.current.add('shift');
      else pressedRef.current.delete('shift');
      if (!had || tracked === 'shift') emit();
    };

    const onKeyUp = (event: KeyboardEvent) => {
      const tracked = normalizeTrackedKey(event.key);
      if (!tracked) return;
      const changed = pressedRef.current.delete(tracked);
      if (!event.shiftKey) pressedRef.current.delete('shift');
      if (changed) emit();
    };

    const onVisibilityChange = () => {
      if (document.hidden) clearAll();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearAll);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', clearAll);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pressedRef.current.clear();
      callbacksRef.current.onClear?.();
    };
  }, [enabled]);
}

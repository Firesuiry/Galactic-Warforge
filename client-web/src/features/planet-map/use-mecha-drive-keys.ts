/**
 * WASD 驱动默认机甲（executor）行动。
 *
 * 语义（用户需求 3）：WASD 不再平移镜头，而是按「当前屏幕朝向」给当前默认机甲下达
 * 移动指令——方向键与鼠标拖拽仍负责镜头。
 * - 按下瞬间立刻下达一次；按住期间每隔 `REPEAT_INTERVAL_MS` 续发一次，形成连续行走。
 * - 屏幕上下左右先按相机朝向换算成球面四向之一（取主轴），再从机甲当前格向外走
 *   `STEP_TILES` 格作为目标格（服务端会自行寻路与拒绝不可达格）。
 * - 输入框聚焦 / Ctrl-Meta-Alt 修饰键 / 窗口失焦 / 页面隐藏时一律不发指令，绝不粘键。
 */

import { useEffect, useRef } from 'react';

import { isEditableTarget } from '@/features/planet-map/hotkey-map';
import type { SurfaceDirection } from '@shared/surface';

export const MECHA_DRIVE_KEYS = ['w', 'a', 's', 'd'] as const;
/** 按住时的续发间隔（ms）：约 4 tick/s 的服务端节奏下足够跟手又不刷爆命令队列。 */
export const MECHA_DRIVE_REPEAT_INTERVAL_MS = 260;
/** 每次指令向外走的格数：太小会被建筑卡住、太大容易走过头。 */
export const MECHA_DRIVE_STEP_TILES = 4;

export interface MechaDriveAxis {
  /** 屏幕水平方向：-1 (A) .. +1 (D)。 */
  x: number;
  /** 屏幕垂直方向：+1 (W) .. -1 (S)。 */
  y: number;
}

const KEY_AXIS: Record<string, MechaDriveAxis> = {
  w: { x: 0, y: 1 },
  s: { x: 0, y: -1 },
  a: { x: -1, y: 0 },
  d: { x: 1, y: 0 },
};

function normalizeTrackedKey(key: string): string | null {
  const lower = key.toLowerCase();
  return lower in KEY_AXIS ? lower : null;
}

/** 把按住键集合聚合成屏幕方向轴（对角线保留主轴由调用方取整）。 */
export function resolveMechaDriveAxis(pressedKeys: ReadonlySet<string>): MechaDriveAxis {
  let x = 0;
  let y = 0;
  for (const key of pressedKeys) {
    const axis = KEY_AXIS[key.toLowerCase()];
    if (!axis) continue;
    x += axis.x;
    y += axis.y;
  }
  return { x: Math.sign(x), y: Math.sign(y) };
}

/** 屏幕方向轴是否为空（没有任何 WASD 按住）。 */
export function isMechaDriveIdle(axis: MechaDriveAxis): boolean {
  return axis.x === 0 && axis.y === 0;
}

export interface UseMechaDriveKeysInput {
  enabled?: boolean;
  /** 当前玩家默认机甲（executor）的 unit id；缺省时静默。 */
  mechaId?: string;
  /**
   * 实时方向轴回调（0 延迟驱动 3D 连续步行/飞行引擎）：
   * 按下/抬起/失焦时立刻推送 `{ x, y }`。
   */
  onAxisChange?: (axis: MechaDriveAxis) => void;
  /**
   * 把屏幕方向轴换算成球面方向与目标格（离散模式使用）。
   * 返回 null 表示这一步不该发指令（例如机甲位置未知）。
   */
  resolveTarget?: (axis: MechaDriveAxis) => { direction: SurfaceDirection; position: { x: number; y: number } } | null;
  /** 下达一次机甲移动指令（离散模式使用）。 */
  onDrive?: (target: { direction: SurfaceDirection; position: { x: number; y: number } }) => void;
}

export function useMechaDriveKeys({ enabled = true, mechaId, onAxisChange, resolveTarget, onDrive }: UseMechaDriveKeysInput): void {
  const pressedRef = useRef<Set<string>>(new Set());
  const lastAxisRef = useRef<MechaDriveAxis>({ x: 0, y: 0 });
  const ctxRef = useRef({ mechaId, onAxisChange, resolveTarget, onDrive });
  ctxRef.current = { mechaId, onAxisChange, resolveTarget, onDrive };

  useEffect(() => {
    const emitAxis = (next: MechaDriveAxis) => {
      const prev = lastAxisRef.current;
      if (prev.x === next.x && prev.y === next.y) return;
      lastAxisRef.current = next;
      ctxRef.current.onAxisChange?.(next);
    };

    if (!enabled) {
      pressedRef.current.clear();
      emitAxis({ x: 0, y: 0 });
      return undefined;
    }

    const fire = () => {
      const { mechaId: id, resolveTarget: resolve, onDrive: drive } = ctxRef.current;
      if (!id || !resolve || !drive) return;
      const axis = resolveMechaDriveAxis(pressedRef.current);
      if (isMechaDriveIdle(axis)) return;
      const target = resolve(axis);
      if (!target) return;
      drive(target);
    };

    const clearAll = () => {
      if (pressedRef.current.size === 0) return;
      pressedRef.current.clear();
      emitAxis({ x: 0, y: 0 });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (isEditableTarget(event.target)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const tracked = normalizeTrackedKey(event.key);
      if (!tracked) return;
      if (!ctxRef.current.mechaId) return;
      const had = pressedRef.current.has(tracked);
      pressedRef.current.add(tracked);
      emitAxis(resolveMechaDriveAxis(pressedRef.current));
      if (!had) fire();
    };

    const onKeyUp = (event: KeyboardEvent) => {
      const tracked = normalizeTrackedKey(event.key);
      if (!tracked) return;
      if (!pressedRef.current.delete(tracked)) return;
      emitAxis(resolveMechaDriveAxis(pressedRef.current));
    };

    const onVisibilityChange = () => {
      if (document.hidden) clearAll();
    };

    const timer = window.setInterval(() => {
      if (pressedRef.current.size > 0) fire();
    }, MECHA_DRIVE_REPEAT_INTERVAL_MS);

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', clearAll);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', clearAll);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      pressedRef.current.clear();
      emitAxis({ x: 0, y: 0 });
    };
  }, [enabled]);
}

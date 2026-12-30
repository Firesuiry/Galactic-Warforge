/**
 * 0 毫秒乐观移动事件总线与失败回滚监听：
 *
 * - 下达 move / attack_move / patrol 命令瞬间（t = 0ms）通过 `emitOptimisticMove` 推送到 3D 场景，
 *   让 `UnitMotionEngine` 立即本地寻路并开走，不等 HTTP 往返；
 * - 若 HTTP 立即报错/拒绝，或后续 SSE `command_result` / 快照补拉标记该 `requestId` 失败，
 *   立刻发 `cancel` 事件回滚对应预测，保持服务端权威。
 */

import { usePlanetCommandStore } from '@/features/planet-commands/store';

export type OptimisticMoveEvent =
  | {
      type: 'predict';
      commandId: string;
      planetId: string;
      unitIds: string[];
      target: { x: number; y: number };
    }
  | {
      type: 'cancel';
      commandId: string;
      unitIds?: string[];
    };

type Listener = (event: OptimisticMoveEvent) => void;
const listeners = new Set<Listener>();
let nextCommandSeq = 1;

/** 生成本次乐观移动的唯一 commandId（供拒绝时精准取消，不误伤后续新指令）。 */
export function createOptimisticMoveCommandId(): string {
  const id = `opt-move-${nextCommandSeq}`;
  nextCommandSeq += 1;
  return id;
}

export function emitOptimisticMove(event: OptimisticMoveEvent): void {
  listeners.forEach((listener) => listener(event));
}

export function subscribeOptimisticMove(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * 订阅命令日志，等待 `requestId` 权威结算：
 * - 状态转为 `failed` 时立即回调 `onRejected` 并清理；
 * - 状态转为 `succeeded` 或超过 `timeoutMs` 自动清理，不泄漏订阅。
 */
export function watchCommandRejection(
  requestId: string,
  onRejected: () => void,
  timeoutMs = 15_000,
): () => void {
  let done = false;
  let unsubscribe: () => void = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = () => {
    if (done) return;
    done = true;
    unsubscribe();
    if (timer !== undefined) clearTimeout(timer);
  };

  const check = () => {
    if (done) return;
    const entry = usePlanetCommandStore
      .getState()
      .journal.find((item) => item.requestId === requestId);
    if (!entry) return;
    if (entry.status === 'failed') {
      finish();
      onRejected();
    } else if (entry.status === 'succeeded') {
      finish();
    }
  };

  check();
  if (!done) {
    unsubscribe = usePlanetCommandStore.subscribe(check);
    timer = setTimeout(finish, timeoutMs);
  }

  return finish;
}

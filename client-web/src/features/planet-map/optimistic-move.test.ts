import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePlanetCommandStore } from '@/features/planet-commands/store';
import {
  createOptimisticMoveCommandId,
  emitOptimisticMove,
  subscribeOptimisticMove,
  watchCommandRejection,
  type OptimisticMoveEvent,
} from './optimistic-move';

describe('optimistic-move', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    usePlanetCommandStore.getState().resetForPlanet('planet-1-1');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('emitOptimisticMove / subscribeOptimisticMove 正确推送与退订', () => {
    const received: OptimisticMoveEvent[] = [];
    const unsub = subscribeOptimisticMove((event) => received.push(event));
    const commandId = createOptimisticMoveCommandId();

    emitOptimisticMove({
      type: 'predict',
      commandId,
      planetId: 'planet-1-1',
      unitIds: ['u-1'],
      target: { x: 10, y: 12 },
    });
    emitOptimisticMove({ type: 'cancel', commandId, unitIds: ['u-1'] });
    unsub();
    emitOptimisticMove({ type: 'cancel', commandId });

    expect(received).toHaveLength(2);
    expect(received[0]).toMatchObject({ type: 'predict', commandId, unitIds: ['u-1'], target: { x: 10, y: 12 } });
    expect(received[1]).toEqual({ type: 'cancel', commandId, unitIds: ['u-1'] });
  });

  it('watchCommandRejection 在权威 command_result 失败时立即触发回滚回调', () => {
    usePlanetCommandStore.getState().addJournalEntry({
      requestId: 'req-fail',
      commandType: 'move',
      planetId: 'planet-1-1',
      status: 'pending',
      acceptedMessage: '移动已提交',
    });
    const onRejected = vi.fn();
    watchCommandRejection('req-fail', onRejected);
    expect(onRejected).not.toHaveBeenCalled();

    usePlanetCommandStore.getState().reconcileAuthoritativeEvent({
      event_id: 'ev-1',
      tick: 11,
      event_type: 'command_result',
      visibility_scope: 'p1',
      payload: {
        request_id: 'req-fail',
        command_type: 'move',
        status: 'failed',
        code: 'UNREACHABLE',
        message: '目标不可达',
      },
    });

    expect(onRejected).toHaveBeenCalledTimes(1);
  });

  it('watchCommandRejection 在命令成功或超时后自动清理，不触发回滚', () => {
    usePlanetCommandStore.getState().addJournalEntry({
      requestId: 'req-ok',
      commandType: 'move',
      planetId: 'planet-1-1',
      status: 'pending',
      acceptedMessage: '移动已提交',
    });
    const onRejected = vi.fn();
    watchCommandRejection('req-ok', onRejected, 5000);

    usePlanetCommandStore.getState().reconcileAuthoritativeEvent({
      event_id: 'ev-2',
      tick: 12,
      event_type: 'command_result',
      visibility_scope: 'p1',
      payload: {
        request_id: 'req-ok',
        command_type: 'move',
        status: 'executed',
        code: 'OK',
      },
    });

    expect(onRejected).not.toHaveBeenCalled();

    const onTimeoutRejected = vi.fn();
    watchCommandRejection('req-missing', onTimeoutRejected, 3000);
    vi.advanceTimersByTime(3500);
    usePlanetCommandStore.getState().addJournalEntry({
      requestId: 'req-missing',
      commandType: 'move',
      planetId: 'planet-1-1',
      status: 'failed',
      acceptedMessage: '移动失败',
    });
    expect(onTimeoutRejected).not.toHaveBeenCalled();
  });
});

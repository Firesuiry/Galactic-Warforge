import { createElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '@shared/api';
import type { SseStatus } from '@shared/sse';
import type { SseEvent } from '@shared/types';

import { INVALIDATION_DEBOUNCE_MS } from './realtime-invalidation';
import {
  RUNTIME_HEARTBEAT_MS,
  SCENE_HEARTBEAT_MS,
  STATS_HEARTBEAT_MS,
  SUMMARY_HEARTBEAT_MS,
  SYSTEM_RUNTIME_HEARTBEAT_MS,
  usePlanetRealtimeSync,
} from './use-planet-realtime';

const sseListeners = new Set<(message: SseEvent) => void>();
const statusListeners = new Set<(status: SseStatus) => void>();

vi.mock('@shared/sse', () => ({
  createSseClient: () => ({
    subscribe: (listener: (message: SseEvent) => void) => {
      sseListeners.add(listener);
      return () => sseListeners.delete(listener);
    },
    subscribeStatus: (listener: (status: SseStatus) => void) => {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    start: () => {
      statusListeners.forEach((listener) => listener('connected'));
    },
    stop: () => {
      statusListeners.forEach((listener) => listener('stopped'));
    },
  }),
}));

function emitGameEvent(eventType: string, tick: number, payload: Record<string, unknown> = {}) {
  const message: SseEvent = {
    type: 'game',
    event: {
      event_id: `evt-${eventType}-${tick}`,
      tick,
      event_type: eventType as never,
      visibility_scope: 'all',
      payload,
    },
  };
  sseListeners.forEach((listener) => listener(message));
}

describe('usePlanetRealtimeSync：tick 心跳节流与离散事件即时响应', () => {
  let queryClient: QueryClient;
  let unsubscribers: Array<() => void>;
  const serverUrl = 'http://game';
  const playerId = 'p1';
  const planetId = 'planet-1-1';
  const systemId = 'sys-1';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T00:00:00Z'));
    sseListeners.clear();
    statusListeners.clear();
    unsubscribers = [];
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      },
    });
  });

  afterEach(() => {
    unsubscribers.forEach((fn) => fn());
    queryClient.clear();
    vi.useRealTimers();
  });

  function observeKey(queryKey: readonly unknown[]) {
    let fetches = 0;
    const observer = new QueryObserver(queryClient, {
      queryKey,
      initialData: { ok: true },
      queryFn: async () => {
        fetches += 1;
        return { ok: true, fetches };
      },
    });
    unsubscribers.push(observer.subscribe(() => {}));
    return {
      fetches: () => fetches,
      setUpdatedNow: () => {
        queryClient.setQueryData(queryKey, { ok: true, external: true });
      },
    };
  }

  function mountRealtime() {
    const client = {
      fetchEventSnapshot: vi.fn().mockResolvedValue({ events: [], has_more: false, next_event_id: '' }),
    } as unknown as ApiClient;
    const wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children);
    return renderHook(
      () =>
        usePlanetRealtimeSync({
          client,
          serverUrl,
          playerId,
          playerKey: 'key-1',
          planetId,
          systemId,
        }),
      { wrapper },
    );
  }

  it('静止 5 秒连续 50 个 tick_completed（10Hz）总失效请求 <= 5 次且不打穿 /scene', async () => {
    const scene = observeKey(['planet-view', serverUrl, playerId, planetId, 0, 0, 160, 160]);
    const runtime = observeKey(['planet-runtime', serverUrl, playerId, planetId]);
    const systemRuntime = observeKey(['system-runtime', serverUrl, playerId, systemId]);
    const summary = observeKey(['summary', serverUrl, playerId]);
    const stats = observeKey(['stats', serverUrl, playerId]);

    const { unmount } = mountRealtime();

    // 模拟 10 tick/s 连续空转 5 秒（共 50 个 tick_completed）
    for (let tick = 1; tick <= 50; tick += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        emitGameEvent('tick_completed', tick);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INVALIDATION_DEBOUNCE_MS + 50);
    });

    expect(scene.fetches()).toBeLessThanOrEqual(1);
    expect(runtime.fetches()).toBeLessThanOrEqual(2);
    expect(summary.fetches()).toBeLessThanOrEqual(1);
    expect(stats.fetches()).toBe(0);
    expect(systemRuntime.fetches()).toBe(0);

    const total =
      scene.fetches() +
      runtime.fetches() +
      systemRuntime.fetches() +
      summary.fetches() +
      stats.fetches();
    expect(total).toBeLessThanOrEqual(5);

    // 继续空转到 10 秒：stats 与 systemRuntime 按长心跳正常补刷一次
    const extraTicks = Math.ceil(
      Math.max(STATS_HEARTBEAT_MS, SYSTEM_RUNTIME_HEARTBEAT_MS, SCENE_HEARTBEAT_MS, SUMMARY_HEARTBEAT_MS, RUNTIME_HEARTBEAT_MS) / 100,
    );
    for (let tick = 51; tick <= 50 + extraTicks; tick += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
        emitGameEvent('tick_completed', tick);
      });
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INVALIDATION_DEBOUNCE_MS + 50);
    });
    expect(stats.fetches()).toBeGreaterThanOrEqual(1);
    expect(systemRuntime.fetches()).toBeGreaterThanOrEqual(1);

    unmount();
  });

  it('建造/告警/机甲状态等真实事件不受心跳节流阻塞，立即失效对应查询', async () => {
    const scene = observeKey(['planet-view', serverUrl, playerId, planetId, 0, 0, 160, 160]);
    const runtime = observeKey(['planet-runtime', serverUrl, playerId, planetId]);
    const networks = observeKey(['planet-networks', serverUrl, playerId, planetId]);
    const summary = observeKey(['summary', serverUrl, playerId]);
    const alerts = observeKey(['alerts-snapshot', serverUrl, playerId, planetId]);
    const shellAlerts = observeKey(['shell-alerts', serverUrl, playerId]);

    const { unmount } = mountRealtime();

    await act(async () => {
      emitGameEvent('entity_created', 1, { planet_id: planetId });
      emitGameEvent('mecha_state_changed', 1, { planet_id: planetId });
      emitGameEvent('production_alert', 1, { planet_id: planetId });
      await vi.advanceTimersByTimeAsync(INVALIDATION_DEBOUNCE_MS + 50);
    });

    expect(scene.fetches()).toBe(1);
    expect(runtime.fetches()).toBe(1);
    expect(networks.fetches()).toBe(1);
    expect(summary.fetches()).toBe(1);
    expect(alerts.fetches()).toBe(1);
    expect(shellAlerts.fetches()).toBe(1);

    unmount();
  });

  it('外部壳层刚刷新过 summary 时，tick 心跳跳过重复拉取', async () => {
    const summary = observeKey(['summary', serverUrl, playerId]);
    const { unmount } = mountRealtime();

    // 在 4 秒时模拟 TopNav 刚刷新过 ['summary', ...]
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
      summary.setUpdatedNow();
      await vi.advanceTimersByTimeAsync(1_200);
      emitGameEvent('tick_completed', 52);
      await vi.advanceTimersByTimeAsync(INVALIDATION_DEBOUNCE_MS + 50);
    });

    expect(summary.fetches()).toBe(0);

    unmount();
  });
});

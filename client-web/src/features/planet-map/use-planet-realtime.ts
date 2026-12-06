import { useEffect, useMemo, useRef } from 'react';

import { useQueryClient } from '@tanstack/react-query';

import { ALL_EVENT_TYPES } from '@shared/config';
import { createSseClient } from '@shared/sse';
import type { ApiClient } from '@shared/api';
import type { PlanetSceneView } from '@shared/types';

import { notifyCombatAlert } from '@/features/planet-map/attack-alerts';
import {
  extractAlertFromEvent,
  shouldRefreshAlerts,
  shouldRefreshFog,
  shouldRefreshPlanet,
  shouldRefreshStats,
  shouldRefreshSummary,
  shouldFullRefresh,
} from '@/features/planet-map/model';
import { forwardGameEventToBattleBus } from '@/engine/battle-events';
import { playPlanetEventAudio } from '@/features/audio/planet-audio';
import { noteTenseEvent } from '@/features/audio/use-planet-audio-scene';
import { notifyGameEvent } from '@/features/notifications/notify';
import { usePlanetCommandStore } from '@/features/planet-commands/store';
import { usePlanetViewStore } from '@/features/planet-map/store';
import { createPlanetInvalidationScheduler } from '@/features/planet-map/realtime-invalidation';

/** 空闲产线场景心跳刷新间隔（ms）：比 SSE 事件刷新慢，但保证分拣器/带上物品数据不冻住。 */
export const SCENE_HEARTBEAT_MS = 5_000;
/** 行星运行时（无人机/飞船/建造/敌军）空转心跳节流间隔（ms）。 */
export const RUNTIME_HEARTBEAT_MS = 2_500;
/** 恒星系运行时（戴森球/太空）空转心跳节流间隔（ms）。 */
export const SYSTEM_RUNTIME_HEARTBEAT_MS = 10_000;
/** 摘要（tick/资源/机甲）空转心跳节流间隔（ms），与顶栏轮询互补去重。 */
export const SUMMARY_HEARTBEAT_MS = 5_000;
/** 统计（产能/电力/物流）空转心跳节流间隔（ms），与顶栏 10s 轮询互补去重。 */
export const STATS_HEARTBEAT_MS = 10_000;

interface TickHeartbeatState {
  scene: number;
  runtime: number;
  systemRuntime: number;
  summary: number;
  stats: number;
}

function createTickHeartbeatState(now: number): TickHeartbeatState {
  return {
    scene: now,
    runtime: now,
    systemRuntime: now,
    summary: now,
    stats: now,
  };
}

interface UsePlanetRealtimeSyncOptions {
  client: ApiClient;
  fetchFn?: typeof fetch;
  serverUrl: string;
  playerId: string;
  playerKey: string;
  planetId: string;
  systemId?: string;
}

export function usePlanetRealtimeSync(options: UsePlanetRealtimeSyncOptions) {
  const queryClient = useQueryClient();
  const syncGenerationRef = useRef(0);
  const hasConnectedRef = useRef(false);
  /**
   * `tick_completed` 高频心跳节流：离散状态事件（建造/移动/战斗/资源/命令回执/告警等）
   * 仍然立即失效对应查询；静止空转仅按各通道独立心跳间隔低频兜底，并参考 QueryCache
   * 最近更新时间避免与顶栏壳层轮询撞车重拉。
   */
  const tickHeartbeatsRef = useRef<TickHeartbeatState>(createTickHeartbeatState(0));
  const latestQueryScopeRef = useRef({
    serverUrl: options.serverUrl,
    playerId: options.playerId,
    planetId: options.planetId,
    systemId: options.systemId ?? '',
  });

  latestQueryScopeRef.current = {
    serverUrl: options.serverUrl,
    playerId: options.playerId,
    planetId: options.planetId,
    systemId: options.systemId ?? '',
  };

  const invalidations = useMemo(() => createPlanetInvalidationScheduler(
    queryClient,
    () => latestQueryScopeRef.current,
    () => usePlanetViewStore.getState().markFullSync(),
  ), [queryClient]);

  const sseClient = useMemo(
    () => createSseClient({
      fetchFn: options.fetchFn,
      serverUrl: options.serverUrl,
    }),
    [options.fetchFn, options.serverUrl],
  );

  async function pullMissedEvents() {
    const generation = syncGenerationRef.current;
    const state = usePlanetViewStore.getState();
    let nextCursor = state.lastEventId || undefined;
    let pagesLeft = 4;
    let sawEvent = false;

    while (pagesLeft > 0) {
      const response = await options.client.fetchEventSnapshot({
        event_types: [...ALL_EVENT_TYPES],
        after_event_id: nextCursor,
        limit: 50,
      });

      if (generation !== syncGenerationRef.current) return;

      if (response.events.length === 0) {
        break;
      }

      sawEvent = true;
      const store = usePlanetViewStore.getState();
      store.hydrateRecentEvents(response.events);
      response.events.forEach((event) => {
        usePlanetCommandStore.getState().ingestEvent(event);
        const alert = extractAlertFromEvent(event);
        if (alert) {
          store.appendRecentAlert(alert);
        }
      });

      const lastEvent = response.events[response.events.length - 1];
      const nextEventId = response.next_event_id || lastEvent?.event_id || '';
      if (nextEventId) {
        store.setLastEventId(nextEventId);
      }
      nextCursor = nextEventId || undefined;

      if (!response.has_more) {
        break;
      }
      pagesLeft -= 1;
    }

    if (sawEvent) {
      tickHeartbeatsRef.current = createTickHeartbeatState(Date.now());
      invalidations.schedule({
        scene: true,
        runtime: true,
        networks: true,
        systemRuntime: true,
        summary: true,
        stats: true,
        alerts: true,
      });
    }
  }

  useEffect(() => {
    if (!options.playerKey || !options.planetId) {
      return undefined;
    }

    syncGenerationRef.current++;
    tickHeartbeatsRef.current = createTickHeartbeatState(Date.now());
    const unsubscribeEvent = sseClient.subscribe((message) => {
      if (message.type !== 'game') {
        return;
      }

      const event = message.event;
      const store = usePlanetViewStore.getState();
      store.appendRecentEvent(event);
      store.setLastEventId(event.event_id);
      usePlanetCommandStore.getState().ingestEvent(event);

      // 行星事件音效分流（建造完成/研究完成/产线告警/火箭发射/黑雾敌对…），内部按 event_id 去重
      playPlanetEventAudio(event);
      // 配乐「紧张」信号（黑雾被激怒 / 波次来袭）：交给音频场景 hook 的模块级窗口。
      noteTenseEvent(event, event.tick);

      // 全局事件通知 toast（内部 event_id 去重；?freeze=1 不弹）
      notifyGameEvent(event);

      // 战斗事件总线分流（damage_applied 等瞬时战斗事件 → 行星地图特效演出）。
      // use-war-realtime 挂在 /war 路由、本 hook 挂在 /planet 路由，二者不会同页
      // 共存，同一事件不会被双转发；场景订阅侧另有 seq 去重兜底。
      forwardGameEventToBattleBus(event);

      // 受袭警报（C3）：己方建筑/单位被打聚合告警 + 黑雾袭击预警（内部 event_id 去重）。
      // 归属判定取当前行星 scene 缓存（任一窗口即可，取最新一份）。
      const scope = latestQueryScopeRef.current;
      const planetView = queryClient.getQueriesData<PlanetSceneView>({
        queryKey: ['planet-view', scope.serverUrl, scope.playerId, scope.planetId],
      }).find(([, data]) => data !== undefined)?.[1];
      notifyCombatAlert(event, {
        planet: planetView,
        playerId: scope.playerId,
        planetId: scope.planetId,
      });

      const alert = extractAlertFromEvent(event);
      if (alert) {
        store.appendRecentAlert(alert);
      }

      const now = Date.now();
      const refreshPlanet = shouldRefreshPlanet(event, options.planetId);
      const refreshFog = shouldRefreshFog(event, options.planetId);
      const refreshSummary = shouldRefreshSummary(event);
      const refreshStats = shouldRefreshStats(event);
      // 快进结束：快进期间的高频事件被服务端降采样过，这里一次性全量重拉
      //（与 pullMissedEvents 同一套 flag），把降采样丢掉的部分补齐。
      const refreshAll = shouldFullRefresh(event);

      const eventScene = refreshAll || refreshPlanet || refreshFog;
      const eventRuntime = refreshAll || refreshPlanet || refreshStats || refreshSummary;
      const eventNetworks = refreshAll || refreshPlanet || event.event_type === 'building_state_changed';
      const eventSystemRuntime = refreshAll || refreshSummary || event.event_type === 'rocket_launched';
      const eventSummary = refreshAll || refreshSummary;
      const eventStats = refreshAll || refreshStats;
      const eventAlerts = refreshAll || shouldRefreshAlerts(event);

      const heartbeats = tickHeartbeatsRef.current;
      let sceneHeartbeat = false;
      let runtimeHeartbeat = false;
      let systemRuntimeHeartbeat = false;
      let summaryHeartbeat = false;
      let statsHeartbeat = false;

      if (event.event_type === 'tick_completed' && !refreshAll) {
        const latestUpdatedAt = (queryKey: readonly unknown[]) => {
          const queries = queryClient.getQueryCache().findAll({ queryKey, type: 'active' });
          let latest = 0;
          for (const query of queries) {
            if (query.state.dataUpdatedAt > latest) latest = query.state.dataUpdatedAt;
          }
          return latest;
        };

        if (!eventScene) {
          const last = Math.max(
            heartbeats.scene,
            latestUpdatedAt(['planet-view', scope.serverUrl, scope.playerId, scope.planetId]),
          );
          if (now - last >= SCENE_HEARTBEAT_MS) {
            heartbeats.scene = now;
            sceneHeartbeat = true;
          }
        }
        if (!eventRuntime) {
          const last = Math.max(
            heartbeats.runtime,
            latestUpdatedAt(['planet-runtime', scope.serverUrl, scope.playerId, scope.planetId]),
          );
          if (now - last >= RUNTIME_HEARTBEAT_MS) {
            heartbeats.runtime = now;
            runtimeHeartbeat = true;
          }
        }
        if (!eventSystemRuntime && scope.systemId) {
          const last = Math.max(
            heartbeats.systemRuntime,
            latestUpdatedAt(['system-runtime', scope.serverUrl, scope.playerId, scope.systemId]),
          );
          if (now - last >= SYSTEM_RUNTIME_HEARTBEAT_MS) {
            heartbeats.systemRuntime = now;
            systemRuntimeHeartbeat = true;
          }
        }
        if (!eventSummary) {
          const last = Math.max(
            heartbeats.summary,
            latestUpdatedAt(['summary', scope.serverUrl, scope.playerId]),
          );
          if (now - last >= SUMMARY_HEARTBEAT_MS) {
            heartbeats.summary = now;
            summaryHeartbeat = true;
          }
        }
        if (!eventStats) {
          const last = Math.max(
            heartbeats.stats,
            latestUpdatedAt(['stats', scope.serverUrl, scope.playerId]),
          );
          if (now - last >= STATS_HEARTBEAT_MS) {
            heartbeats.stats = now;
            statsHeartbeat = true;
          }
        }
      }

      if (eventScene) heartbeats.scene = now;
      if (eventRuntime) heartbeats.runtime = now;
      if (eventSystemRuntime) heartbeats.systemRuntime = now;
      if (eventSummary) heartbeats.summary = now;
      if (eventStats) heartbeats.stats = now;

      invalidations.schedule({
        scene: eventScene || sceneHeartbeat,
        runtime: eventRuntime || runtimeHeartbeat,
        networks: eventNetworks,
        systemRuntime: eventSystemRuntime || systemRuntimeHeartbeat,
        summary: eventSummary || summaryHeartbeat,
        stats: eventStats || statsHeartbeat,
        alerts: eventAlerts,
      });
    });

    const unsubscribeStatus = sseClient.subscribeStatus((status) => {
      usePlanetViewStore.getState().setSseStatus(status);

      if (status === 'connected') {
        if (hasConnectedRef.current) {
          void pullMissedEvents();
        }
        hasConnectedRef.current = true;
      }
    });

    sseClient.start({
      playerKey: options.playerKey,
      eventTypes: [...ALL_EVENT_TYPES],
    });

    return () => {
      syncGenerationRef.current++;
      invalidations.reset();
      unsubscribeEvent();
      unsubscribeStatus();
      sseClient.stop();
      hasConnectedRef.current = false;
    };
  }, [options.planetId, options.playerId, options.playerKey, sseClient, invalidations]);

  return {
    pullMissedEvents,
  };
}

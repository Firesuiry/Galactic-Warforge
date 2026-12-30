import { useEffect, useRef, type MutableRefObject } from 'react';

import type { PlanetMapCapture } from '@/features/planet-map/planet-map-capture';
import {
  isCanvasWheelEligible,
  isUniverseTransitionFrozen,
  normalizeWheelDeltaY,
  ScaleBoundaryCharger,
  useUniverseTransitionStore,
} from './scale-transition';

/** 星球 3D 最大高度为 430；达到 405+ 即视为已到整星外缘，可开始蓄力切往恒星系。 */
export const PLANET_EXIT_ALTITUDE_THRESHOLD = 405;

export interface UsePlanetScaleTransitionOptions {
  /** 实际挂载后的行星地图壳节点（用 callback ref/state 传入，避免早返回首帧为 null 时漏绑）。 */
  shellElement: HTMLElement | null;
  captureRef: MutableRefObject<PlanetMapCapture | null>;
  altitudeRef: MutableRefObject<number>;
  planetId: string;
  systemId: string;
  systemName?: string;
  frozen?: boolean;
  onExitToSystem: (systemId: string, planetId: string) => void;
}

/**
 * 星球 3D 视口外缘持续缩小切入恒星系：
 * - 仅响应落在 `.planet-three__surface` 画布上的无修饰键滚轮，忽略 `Alt+Wheel` 旋转与侧边面板/抽屉滚动；
 * - 严格遵守 `?freeze=1` 冻结确定性。
 */
export function usePlanetScaleTransition(options: UsePlanetScaleTransitionOptions): void {
  const latest = useRef(options);
  latest.current = options;
  const chargerRef = useRef<ScaleBoundaryCharger | null>(null);
  if (!chargerRef.current) { chargerRef.current = new ScaleBoundaryCharger(); }

  useEffect(() => {
    const shell = options.shellElement;
    if (!shell) return undefined;

    let clearTimer: number | null = null;
    const scheduleClear = () => {
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      clearTimer = window.setTimeout(() => {
        clearTimer = null;
        useUniverseTransitionStore.getState().setChargeHud(null);
      }, 360);
    };

    const onWheel = (event: WheelEvent) => {
      const current = latest.current;
      const frozen = current.frozen ?? isUniverseTransitionFrozen();
      if (frozen || !current.systemId || !current.planetId) return;

      const surface = shell.querySelector<HTMLElement>('.planet-three__surface') ?? shell;
      if (!isCanvasWheelEligible(event, surface)) return;

      const deltaY = normalizeWheelDeltaY(event);
      if (Math.abs(deltaY) < 0.5) return;

      const altitude = current.captureRef.current?.getViewport?.()?.altitude ?? current.altitudeRef.current;
      const atOuterBoundary = Number.isFinite(altitude) && altitude >= PLANET_EXIT_ALTITUDE_THRESHOLD;

      const res = chargerRef.current!.feed({
        deltaY,
        atBoundary: atOuterBoundary,
        boundaryDirection: 'out',
        nowMs: performance.now(),
        frozen,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      });

      if (res.triggered) {
        if (clearTimer !== null) {
          window.clearTimeout(clearTimer);
          clearTimer = null;
        }
        useUniverseTransitionStore.getState().setChargeHud(null);
        useUniverseTransitionStore.getState().beginTransition({
          from: 'planet',
          to: 'system',
          direction: 'out',
          planetId: current.planetId,
          systemId: current.systemId,
        });
        current.onExitToSystem(current.systemId, current.planetId);
        return;
      }

      if (res.progress > 0.08) {
        const label = current.systemName
          ? `继续缩小 · 切至 ${current.systemName}`
          : '继续缩小 · 切至恒星系';
        useUniverseTransitionStore.getState().setChargeHud({
          progress: res.progress,
          direction: 'out',
          label,
        });
        scheduleClear();
      } else {
        useUniverseTransitionStore.getState().setChargeHud(null);
      }
    };

    shell.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      shell.removeEventListener('wheel', onWheel);
      if (clearTimer !== null) window.clearTimeout(clearTimer);
      chargerRef.current?.reset();
      useUniverseTransitionStore.getState().setChargeHud(null);
    };
  }, [options.shellElement, options.planetId, options.systemId]);
}

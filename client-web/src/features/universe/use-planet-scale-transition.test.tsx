import { fireEvent, render } from '@testing-library/react';
import { useRef, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlanetMapCapture } from '@/features/planet-map/planet-map-capture';
import { useUniverseTransitionStore } from './scale-transition';
import { PLANET_EXIT_ALTITUDE_THRESHOLD, usePlanetScaleTransition } from './use-planet-scale-transition';

function Harness({
  altitude,
  frozen = false,
  mounted = true,
  onExit,
}: {
  altitude: number;
  frozen?: boolean;
  mounted?: boolean;
  onExit: (sysId: string, planetId: string) => void;
}) {
  const [shellElement, setShellElement] = useState<HTMLElement | null>(null);
  const captureRef = useRef<PlanetMapCapture | null>({
    clientWidth: 1280,
    clientHeight: 720,
    captureScreenshot: () => null,
    getViewport: () => ({ center: { x: 0, y: 0 }, altitude, tilt: 0, width: 1280, height: 720 }),
    projectTile: () => null,
  });
  const altitudeRef = useRef(altitude);
  usePlanetScaleTransition({
    shellElement,
    captureRef,
    altitudeRef,
    planetId: 'planet-1-1',
    systemId: 'sys-1',
    systemName: 'Helios',
    frozen,
    onExitToSystem: onExit,
  });
  if (!mounted) return <div data-testid="loading">loading</div>;
  return (
    <div ref={setShellElement} data-testid="shell">
      <div className="planet-three__surface" data-testid="surface" />
      <aside className="planet-sidebar" data-testid="sidebar" />
    </div>
  );
}

describe('usePlanetScaleTransition 星球外缘滚轮切至恒星系', () => {
  beforeEach(() => {
    useUniverseTransitionStore.getState().resetAll();
  });

  it('首次加载早返回后延迟挂载壳节点时，仍能可靠绑定 wheel 并触发切层', () => {
    const onExit = vi.fn();
    const { getByTestId, rerender } = render(
      <Harness altitude={PLANET_EXIT_ALTITUDE_THRESHOLD + 20} mounted={false} onExit={onExit} />,
    );
    expect(getByTestId('loading')).toBeTruthy();

    rerender(<Harness altitude={PLANET_EXIT_ALTITUDE_THRESHOLD + 20} mounted onExit={onExit} />);
    const surface = getByTestId('surface');

    fireEvent.wheel(surface, { deltaY: 120 });
    expect(onExit).not.toHaveBeenCalled();
    expect(useUniverseTransitionStore.getState().chargeHud?.direction).toBe('out');

    fireEvent.wheel(surface, { deltaY: 120 });
    expect(onExit).toHaveBeenCalledWith('sys-1', 'planet-1-1');
    expect(useUniverseTransitionStore.getState().pendingEntry).toMatchObject({
      from: 'planet',
      to: 'system',
      direction: 'out',
      planetId: 'planet-1-1',
      systemId: 'sys-1',
    });
  });

  it('高度未到整星外缘、Alt+Wheel、侧边面板滚动或 frozen 模式下均不触发切层', () => {
    const onExit = vi.fn();
    const { getByTestId, rerender } = render(<Harness altitude={120} onExit={onExit} />);
    const surface = getByTestId('surface');
    const sidebar = getByTestId('sidebar');

    // 低空不触发
    fireEvent.wheel(surface, { deltaY: 200 });
    fireEvent.wheel(surface, { deltaY: 200 });
    expect(onExit).not.toHaveBeenCalled();

    // 高空但 Alt+Wheel（建造旋转）与侧边面板滚动不触发
    rerender(<Harness altitude={430} onExit={onExit} />);
    fireEvent.wheel(surface, { deltaY: 200, altKey: true });
    fireEvent.wheel(surface, { deltaY: 200, altKey: true });
    fireEvent.wheel(sidebar, { deltaY: 200 });
    fireEvent.wheel(sidebar, { deltaY: 200 });
    expect(onExit).not.toHaveBeenCalled();

    // frozen=true 下完全禁用
    rerender(<Harness altitude={430} frozen onExit={onExit} />);
    fireEvent.wheel(surface, { deltaY: 200 });
    fireEvent.wheel(surface, { deltaY: 200 });
    expect(onExit).not.toHaveBeenCalled();
  });
});

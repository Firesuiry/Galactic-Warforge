import { createRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { clampHoverTipPosition, PlanetHoverTip } from '@/features/planet-map/PlanetHoverTip';

describe('PlanetHoverTip', () => {
  it('renders faction modifier class and telemetry detail inside tooltip', () => {
    const containerRef = createRef<HTMLDivElement>();
    render(
      <div ref={containerRef}>
        <PlanetHoverTip
          containerRef={containerRef}
          info={{
            title: '采矿机',
            ownerLabel: '己方',
            faction: 'own',
            detail: 'HP 100/100',
          }}
        />
      </div>,
    );

    const tip = screen.getByRole('tooltip');
    expect(tip.className).toContain('planet-hover-tip--own');
    expect(tip).toHaveTextContent('采矿机');
    expect(tip).toHaveTextContent('己方');
    expect(tip).toHaveTextContent('HP 100/100');
  });

  it('renders rich DSP telemetry chips and Q/X action micro-hints', () => {
    const containerRef = createRef<HTMLDivElement>();
    render(
      <div ref={containerRef}>
        <PlanetHoverTip
          containerRef={containerRef}
          info={{
            title: '制造台 Mk.I',
            ownerLabel: '己方',
            faction: 'own',
            detail: '血量 250/250',
            recipeName: '齿轮',
            powerStatus: '供电正常 270kW',
            storageSummary: '18/60',
            miningOre: '铁矿',
            actionHints: ['Q 吸取', 'X 拆除'],
          }}
        />
      </div>,
    );

    const chips = screen.getByTestId('planet-hover-tip-chips');
    expect(chips).toHaveTextContent('开采 · 铁矿');
    expect(chips).toHaveTextContent('配方 · 齿轮');
    expect(chips).toHaveTextContent('供电正常 270kW');
    expect(chips).toHaveTextContent('库存 · 18/60');

    const hints = screen.getByTestId('planet-hover-tip-hints');
    expect(hints).toHaveTextContent('Q 吸取');
    expect(hints).toHaveTextContent('X 拆除');
  });

  it('re-clamps position inside container when info changes near right/bottom edge', () => {
    const clamped = clampHoverTipPosition({ x: 780, y: 580 }, 200, 90, 800, 600);
    expect(clamped.x).toBeLessThanOrEqual(800 - 200 - 6);
    expect(clamped.y).toBeLessThanOrEqual(600 - 90 - 6);

    const containerRef = createRef<HTMLDivElement>();
    const { rerender } = render(
      <div ref={containerRef}>
        <PlanetHoverTip containerRef={containerRef} info={null} />
      </div>,
    );
    const container = containerRef.current!;
    Object.defineProperty(container, 'clientWidth', { configurable: true, value: 400 });
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: 300 });
    container.getBoundingClientRect = () => ({
      x: 0, y: 0, left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300, toJSON: () => ({}),
    }) as DOMRect;

    container.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 390, clientY: 290 }));

    rerender(
      <div ref={containerRef}>
        <PlanetHoverTip
          containerRef={containerRef}
          info={{
            title: '制造台 Mk.I',
            faction: 'own',
            ownerLabel: '己方',
            recipeName: '电路板',
            actionHints: ['Q 吸取', 'X 拆除'],
          }}
        />
      </div>,
    );

    const tip = screen.getByRole('tooltip');
    Object.defineProperty(tip, 'offsetWidth', { configurable: true, value: 180 });
    Object.defineProperty(tip, 'offsetHeight', { configurable: true, value: 80 });
    // Trigger another info update so layoutEffect sees the measured tip dimensions
    rerender(
      <div ref={containerRef}>
        <PlanetHoverTip
          containerRef={containerRef}
          info={{
            title: '制造台 Mk.I',
            faction: 'own',
            ownerLabel: '己方',
            recipeName: '磁线圈',
            actionHints: ['Q 吸取', 'X 拆除'],
          }}
        />
      </div>,
    );
    // Clamped inside [6, 214] × [6, 214], NOT naive translate(406px, 308px)
    expect(tip.style.transform).toBe('translate(198px, 200px)');
  });

  it('returns null when info is null', () => {
    const containerRef = createRef<HTMLDivElement>();
    render(
      <div ref={containerRef}>
        <PlanetHoverTip containerRef={containerRef} info={null} />
      </div>,
    );
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

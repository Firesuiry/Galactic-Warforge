import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PlanetHoverTip } from '@/features/planet-map/PlanetHoverTip';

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

import { describe, expect, it } from 'vitest';

import { collectActivity } from '@/features/planet-map/three/industrial-activity';
import { conveyorPaths } from '@/features/planet-map/three/conveyor-geometry';
import { groundBuildingMap, sorterSpan } from '@/features/planet-map/three/sorter-rig';
import type { PlanetThreeData } from '@/features/planet-map/planet-three-scene';
import { buildHeroGalleryFixture } from '@/stories/fixtures/hero-gallery-fixture';
import { buildMegafactoryFixture } from '@/stories/fixtures/megafactory-fixture';

describe('Round 2 Hero Gallery & Megafactory Fixtures', () => {
  it('builds a collision-free Hero Building Gallery with all active machinery, belts, and connected sorters', () => {
    const { fixture, stats } = buildHeroGalleryFixture();
    expect(stats.facilityBuildings).toBeGreaterThanOrEqual(45);
    expect(stats.belts).toBeGreaterThanOrEqual(120);
    expect(stats.sorters).toBeGreaterThanOrEqual(25);
    expect(stats.powerLinks).toBeGreaterThanOrEqual(30);
    expect(stats.drones + stats.bots).toBeGreaterThanOrEqual(4);

    const buildings = Object.values(fixture.planet.buildings ?? {});
    const faceSize = fixture.planet.surface.face_size;
    const paths = conveyorPaths(buildings, faceSize, 100);
    expect(paths.some((p) => p.elevation === 1)).toBe(true);

    const ground = groundBuildingMap(buildings, faceSize);
    const sorters = buildings.filter((b) => b.type.startsWith('sorter_') || b.type === 'pile_sorter');
    const disconnected = sorters.filter((s) => {
      const span = sorterSpan(s, ground, faceSize);
      return span.pickup.kind === null || span.drop.kind === null;
    });
    expect(disconnected.map((s) => `${s.id}@(${s.position.x},${s.position.y})`)).toEqual([]);

    const activity = collectActivity({
      planet: fixture.planet,
      catalog: fixture.catalog,
      runtime: fixture.runtime,
      networks: fixture.networks,
      playerId: 'p1',
    } as unknown as PlanetThreeData);
    const kinds = new Set(activity.map((a) => a.kind));
    expect(kinds.has('cargo')).toBe(true);
    expect(kinds.has('heat')).toBe(true);
    expect(kinds.has('process')).toBe(true);
    expect(kinds.has('mining')).toBe(true);
    expect(kinds.has('energy')).toBe(true);
    expect(kinds.has('flight')).toBe(true);
  });

  it('builds a collision-free 88x88 Megafactory Empire with connected sorters, overpasses, and safe BEFORE cargo budget', () => {
    const { fixture, stats } = buildMegafactoryFixture();
    expect(stats.facilityBuildings).toBeGreaterThanOrEqual(340);
    expect(stats.totalBuildings).toBeGreaterThanOrEqual(2100);
    expect(stats.belts).toBeGreaterThanOrEqual(1500);
    expect(stats.sorters).toBeGreaterThanOrEqual(320);
    expect(stats.cargoItems).toBeGreaterThanOrEqual(2500);
    // Keep strictly below 3f5eb21e IndustrialActivity LIMIT=4096 so BEFORE baseline has zero WebGL buffer overflow.
    expect(stats.cargoItems).toBeLessThan(3900);
    expect(stats.powerLinks).toBeGreaterThanOrEqual(150);
    expect(stats.drones + stats.bots).toBeGreaterThanOrEqual(28);

    const buildings = Object.values(fixture.planet.buildings ?? {});
    const faceSize = fixture.planet.surface.face_size;
    const paths = conveyorPaths(buildings, faceSize, 100);
    expect(paths.filter((p) => p.elevation === 1).length).toBeGreaterThanOrEqual(50);

    const ground = groundBuildingMap(buildings, faceSize);
    const sorters = buildings.filter((b) => b.type.startsWith('sorter_') || b.type === 'pile_sorter');
    const disconnected = sorters.filter((s) => {
      const span = sorterSpan(s, ground, faceSize);
      return span.pickup.kind === null || span.drop.kind === null;
    });
    expect(disconnected.map((s) => `${s.id}@(${s.position.x},${s.position.y})`)).toEqual([]);

    const activity = collectActivity({
      planet: fixture.planet,
      catalog: fixture.catalog,
      runtime: fixture.runtime,
      networks: fixture.networks,
      playerId: 'p1',
    } as unknown as PlanetThreeData);
    const kinds = new Set(activity.map((a) => a.kind));
    expect(kinds.has('cargo')).toBe(true);
    expect(kinds.has('heat')).toBe(true);
    expect(kinds.has('process')).toBe(true);
    expect(kinds.has('mining')).toBe(true);
    expect(kinds.has('energy')).toBe(true);
    expect(kinds.has('flight')).toBe(true);
  });
});

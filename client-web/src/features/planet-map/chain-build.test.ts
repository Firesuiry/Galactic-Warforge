import { describe, expect, it } from 'vitest';
import { surfaceStep } from '@shared/surface';
import type { CatalogView, PlanetRuntimeView } from '@shared/types';

import {
  isPowerPoleBuilding,
  planChainBuild,
  POWER_POLE_DEFAULT_SPACING,
  resolveChainSpacing,
  snapChainAxis,
} from './chain-build';
import type { PlanetRenderView } from './model';

const catalog = {
  buildings: [
    {
      id: 'wind_turbine',
      name: '风力涡轮机',
      buildable: true,
      footprint: { width: 2, height: 2 },
      build_cost: { items: [{ item_id: 'iron_ingot', quantity: 6 }, { item_id: 'magnetic_coil', quantity: 3 }] },
    },
    {
      id: 'solar_panel',
      name: '太阳能板',
      buildable: true,
      footprint: { width: 3, height: 3 },
      build_cost: { items: [{ item_id: 'silicon_ingot', quantity: 10 }] },
    },
    {
      id: 'rect_factory',
      name: '长条工厂',
      buildable: true,
      footprint: { width: 3, height: 1 },
      build_cost: { items: [{ item_id: 'iron_ingot', quantity: 2 }] },
    },
    {
      id: 'tesla_tower',
      name: '电力感应塔',
      buildable: true,
      footprint: { width: 1, height: 1 },
      power_range: 12,
      build_cost: { items: [{ item_id: 'iron_ingot', quantity: 2 }, { item_id: 'magnetic_coil', quantity: 1 }] },
    },
    {
      id: 'wireless_power_tower',
      name: '无线输电塔',
      buildable: true,
      footprint: { width: 1, height: 1 },
      power_range: 18,
      build_cost: { items: [{ item_id: 'plasma_exciter', quantity: 3 }] },
    },
    {
      id: 'satellite_substation',
      name: '卫星配电站',
      buildable: true,
      footprint: { width: 3, height: 3 },
      power_range: 30,
      build_cost: { items: [{ item_id: 'frame_material', quantity: 2 }] },
    },
  ],
  items: [
    { id: 'iron_ingot', name: '铁块' },
    { id: 'magnetic_coil', name: '磁线圈' },
    { id: 'silicon_ingot', name: '高纯硅块' },
    { id: 'plasma_exciter', name: '电浆激发器' },
    { id: 'frame_material', name: '框架材料' },
  ],
} as unknown as CatalogView;

function makePlanet(options?: {
  faceSize?: number;
  blockedTerrain?: Array<{ x: number; y: number }>;
  buildings?: Record<string, unknown>;
}): PlanetRenderView {
  const faceSize = options?.faceSize ?? 40;
  const width = faceSize * 3;
  const height = faceSize * 2;
  const terrain = Array.from({ length: height }, () => Array.from({ length: width }, () => 'buildable'));
  for (const tile of options?.blockedTerrain ?? []) {
    terrain[tile.y][tile.x] = 'water';
  }
  return {
    planet_id: 'planet-1-1',
    discovered: true,
    surface: { topology: 'cube_sphere', face_size: faceSize },
    map_width: width,
    map_height: height,
    tick: 10,
    terrain,
    buildings: (options?.buildings ?? {}) as PlanetRenderView['buildings'],
    units: {},
    resources: [],
  } as unknown as PlanetRenderView;
}

describe('chain-build：正交捕捉与自动间距', () => {
  it('斜向拖拽捕捉到主导正交轴', () => {
    expect(snapChainAxis({ x: 5, y: 5 }, { x: 13, y: 8 }, 40)).toEqual({ direction: 'east', distance: 8 });
    expect(snapChainAxis({ x: 5, y: 5 }, { x: 7, y: 14 }, 40)).toEqual({ direction: 'south', distance: 9 });
    expect(snapChainAxis({ x: 10, y: 10 }, { x: 3, y: 8 }, 40)).toEqual({ direction: 'west', distance: 7 });
    expect(snapChainAxis({ x: 10, y: 10 }, { x: 9, y: 2 }, 40)).toEqual({ direction: 'north', distance: 8 });
    expect(snapChainAxis({ x: 5, y: 5 }, { x: 5, y: 5 }, 40)).toEqual({ direction: 'east', distance: 0 });
  });

  it('生产/发电建筑按占地自动排布，旋转 90° 交换宽一步距', () => {
    const planet = makePlanet();
    const turbines = planChainBuild({
      anchorTile: { x: 2, y: 2 },
      cursorTile: { x: 12, y: 4 }, // 捕捉向东 10 格
      buildingType: 'wind_turbine',
      planet,
      catalog,
      playerId: 'p1',
    });
    expect(turbines.direction).toBe('east');
    expect(turbines.spacing).toBe(2);
    expect(turbines.spacingKind).toBe('footprint');
    expect(turbines.placements.map((p) => p.tile)).toEqual([
      { x: 2, y: 2 }, { x: 4, y: 2 }, { x: 6, y: 2 }, { x: 8, y: 2 }, { x: 10, y: 2 }, { x: 12, y: 2 },
    ]);
    expect(turbines.validCount).toBe(6);

    const panels = planChainBuild({
      anchorTile: { x: 2, y: 2 },
      cursorTile: { x: 2, y: 11 },
      buildingType: 'solar_panel',
      planet,
      catalog,
      playerId: 'p1',
    });
    expect(panels.spacing).toBe(3);
    expect(panels.placements.map((p) => p.tile)).toEqual([
      { x: 2, y: 2 }, { x: 2, y: 5 }, { x: 2, y: 8 }, { x: 2, y: 11 },
    ]);

    // 3×1 建筑：rot 0 向东步距 3，rot 90 变 1×3 后向东步距 1、向南步距 3
    expect(resolveChainSpacing({ buildingType: 'rect_factory', catalog, rotation: 0, direction: 'east' }).spacing).toBe(3);
    expect(resolveChainSpacing({ buildingType: 'rect_factory', catalog, rotation: 90, direction: 'east' }).spacing).toBe(1);
    expect(resolveChainSpacing({ buildingType: 'rect_factory', catalog, rotation: 90, direction: 'south' }).spacing).toBe(3);
  });

  it('电网节点自动走最大无线连距（12 / 18 / 30），并支持切换为紧凑 footprint 或自定义间距', () => {
    expect(isPowerPoleBuilding('tesla_tower', catalog)).toBe(true);
    expect(isPowerPoleBuilding('wind_turbine', catalog)).toBe(false);
    expect(POWER_POLE_DEFAULT_SPACING).toEqual({
      tesla_tower: 12,
      wireless_power_tower: 18,
      satellite_substation: 30,
    });

    const planet = makePlanet({ faceSize: 40 });
    const poles = planChainBuild({
      anchorTile: { x: 2, y: 5 },
      cursorTile: { x: 27, y: 5 }, // 东向 25 格 → 0, 12, 24
      buildingType: 'tesla_tower',
      planet,
      catalog,
      playerId: 'p1',
    });
    expect(poles.spacing).toBe(12);
    expect(poles.spacingKind).toBe('power_link');
    expect(poles.placements.map((p) => p.tile)).toEqual([
      { x: 2, y: 5 }, { x: 14, y: 5 }, { x: 26, y: 5 },
    ]);

    const wireless = resolveChainSpacing({ buildingType: 'wireless_power_tower', catalog, direction: 'east' });
    expect(wireless).toMatchObject({ spacing: 18, kind: 'power_link' });

    const sub = resolveChainSpacing({ buildingType: 'satellite_substation', catalog, direction: 'east' });
    expect(sub).toMatchObject({ spacing: 30, kind: 'power_link' });

    const tightPoles = planChainBuild({
      anchorTile: { x: 2, y: 5 },
      cursorTile: { x: 5, y: 5 },
      buildingType: 'tesla_tower',
      planet,
      catalog,
      spacingMode: 'footprint',
    });
    expect(tightPoles.spacing).toBe(1);
    expect(tightPoles.spacingKind).toBe('footprint');
    expect(tightPoles.totalCount).toBe(4);

    // customSpacing 不得小于占地宽度
    const clamped = resolveChainSpacing({ buildingType: 'solar_panel', catalog, direction: 'east', customSpacing: 1 });
    expect(clamped).toMatchObject({ spacing: 3, kind: 'custom' });

    // extraGap 留通道
    const gapped = resolveChainSpacing({ buildingType: 'wind_turbine', catalog, direction: 'east', extraGap: 1 });
    expect(gapped).toMatchObject({ spacing: 3, kind: 'footprint' });
  });
});

describe('chain-build：库存预算追踪、障碍物跳过与跨面连建', () => {
  it('障碍格不扣减预算，有限库存精准标记前 N 座可建、后续缺料', () => {
    // 5 座风机位：x = 2, 4, 6, 8, 10；其中 (4,2) 是水体，(8,2) 有施工任务
    // 背包仅够建 2 座风机（12 铁块 + 6 磁线圈）→ 应覆盖 (2,2) 和 (6,2)，而 (10,2) 缺料！
    const planet = makePlanet({ blockedTerrain: [{ x: 4, y: 2 }] });
    const runtime = {
      planet_id: 'planet-1-1',
      tick: 10,
      construction_tasks: [
        { id: 'ct-1', player_id: 'p1', building_type: 'wind_turbine', position: { x: 8, y: 2, z: 0 }, state: 'pending', enqueue_tick: 1 },
      ],
    } as unknown as PlanetRuntimeView;

    const plan = planChainBuild({
      anchorTile: { x: 2, y: 2 },
      cursorTile: { x: 10, y: 2 },
      buildingType: 'wind_turbine',
      planet,
      catalog,
      playerId: 'p1',
      runtime,
      inventory: { iron_ingot: 12, magnetic_coil: 6 },
    });

    expect(plan.totalCount).toBe(5);
    expect(plan.affordableCount).toBe(2);
    expect(plan.validCount).toBe(2);
    expect(plan.invalidCount).toBe(3);

    expect(plan.placements[0]).toMatchObject({ tile: { x: 2, y: 2 }, valid: true, spatiallyValid: true, affordable: true });
    expect(plan.placements[1]).toMatchObject({ tile: { x: 4, y: 2 }, valid: false, spatiallyValid: false });
    expect(plan.placements[1].reason).toContain('地形');
    expect(plan.placements[2]).toMatchObject({ tile: { x: 6, y: 2 }, valid: true, spatiallyValid: true, affordable: true });
    expect(plan.placements[3]).toMatchObject({ tile: { x: 8, y: 2 }, valid: false, spatiallyValid: false });
    expect(plan.placements[3].reason).toContain('施工任务');
    expect(plan.placements[4]).toMatchObject({ tile: { x: 10, y: 2 }, valid: false, spatiallyValid: true, affordable: false });
    expect(plan.placements[4].reason).toContain('缺少');

    expect(plan.totalCost).toEqual([
      { item_id: 'iron_ingot', quantity: 30 },
      { item_id: 'magnetic_coil', quantity: 15 },
    ]);
    expect(plan.validCost).toEqual([
      { item_id: 'iron_ingot', quantity: 12 },
      { item_id: 'magnetic_coil', quantity: 6 },
    ]);
    expect(plan.costSummary).toBe('铁块 ×30 · 磁线圈 ×15');
    expect(plan.missingItems).toEqual([
      { item_id: 'iron_ingot', quantity: 30, owned: 12 },
      { item_id: 'magnetic_coil', quantity: 15, owned: 6 },
    ]);
  });

  it('支持 maxCount 封顶与跨立方体面接缝直线连建', () => {
    const planet = makePlanet({ faceSize: 8 });
    const start = { x: 6, y: 3 };
    let cursor = start;
    let dir: 'east' | 'north' | 'south' | 'west' = 'east';
    for (let i = 0; i < 4; i += 1) {
      const next = surfaceStep(cursor, dir, 8);
      cursor = next.tile;
      dir = next.direction;
    }

    const cross = planChainBuild({
      anchorTile: start,
      cursorTile: cursor,
      buildingType: 'tesla_tower',
      spacingMode: 'footprint',
      planet,
      catalog,
      playerId: 'p1',
      maxCount: 3,
    });
    expect(cross.totalCount).toBe(3);
    expect(cross.placements[0].tile).toEqual(start);
    expect(cross.placements[2].tile).toEqual(surfaceStep(surfaceStep(start, 'east', 8).tile, 'east', 8).tile);
  });
});

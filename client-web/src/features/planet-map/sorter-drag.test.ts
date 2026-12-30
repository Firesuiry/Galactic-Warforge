import { describe, expect, it } from 'vitest';
import { surfaceStep } from '@shared/surface';
import type { Building, CatalogView, PlanetRuntimeView } from '@shared/types';

import type { PlanetRenderView } from './model';
import {
  DIRECTION_TO_SORTER_ROTATION,
  inspectSorterStartTile,
  isSorterType,
  solveSorterDrag,
  sorterDirectionFromRotation,
  sorterRotationFromDirection,
  sorterSpeedSummary,
} from './sorter-drag';
import { sorterEndpointStatuses } from './sorter-filter';

const catalog = {
  buildings: [
    {
      id: 'sorter_mk1',
      name: '分拣器 Mk.I',
      buildable: true,
      footprint: { width: 1, height: 1 },
      build_cost: { items: [{ item_id: 'iron_ingot', quantity: 1 }, { item_id: 'circuit_board', quantity: 1 }] },
    },
    {
      id: 'sorter_mk2',
      name: '高速分拣器 Mk.II',
      buildable: true,
      footprint: { width: 1, height: 1 },
      build_cost: { items: [{ item_id: 'motor', quantity: 1 }] },
    },
    { id: 'conveyor_belt_mk1', name: '传送带 Mk.I', buildable: true, footprint: { width: 1, height: 1 } },
    { id: 'arc_smelter', name: '电弧熔炉', buildable: true, footprint: { width: 3, height: 3 } },
    { id: 'mining_machine', name: '采矿机', buildable: true, footprint: { width: 3, height: 3 } },
    { id: 'depot_mk1', name: '储物仓 Mk.I', buildable: true, footprint: { width: 1, height: 1 } },
    { id: 'splitter', name: '四向分流器', buildable: true, footprint: { width: 1, height: 1 } },
  ],
  items: [
    { id: 'iron_ingot', name: '铁块' },
    { id: 'circuit_board', name: '电路板' },
    { id: 'motor', name: '电动机' },
  ],
} as unknown as CatalogView;

function makeBelt(
  id: string,
  x: number,
  y: number,
  output: 'north' | 'east' | 'south' | 'west',
  ownerId = 'p1',
  input = 'auto',
): Building {
  return {
    id,
    type: 'conveyor_belt_mk1',
    owner_id: ownerId,
    position: { x, y, z: 0 },
    hp: 100,
    max_hp: 100,
    level: 1,
    vision_range: 2,
    runtime: {
      params: { energy_consume: 0, energy_generate: 0, capacity: 0, footprint: { width: 1, height: 1 } },
      state: 'running',
    },
    conveyor: { input, output },
  } as unknown as Building;
}

function makeMachine(
  id: string,
  type: string,
  x: number,
  y: number,
  options?: {
    ownerId?: string;
    width?: number;
    height?: number;
    ports?: Array<{ id: string; direction: 'input' | 'output' | 'both' }>;
  },
): Building {
  const width = options?.width ?? 1;
  const height = options?.height ?? 1;
  const ports = options?.ports ?? [
    { id: 'in-0', direction: 'input' },
    { id: 'out-0', direction: 'output' },
  ];
  return {
    id,
    type,
    owner_id: options?.ownerId ?? 'p1',
    position: { x, y, z: 0 },
    hp: 200,
    max_hp: 200,
    level: 1,
    vision_range: 2,
    runtime: {
      params: {
        energy_consume: 1,
        energy_generate: 0,
        capacity: 10,
        footprint: { width, height },
        io_ports: ports.map((port) => ({ ...port, offset: { x: 0, y: 0 }, capacity: 2 })),
      },
      state: 'running',
    },
    storage: { capacity: 20, inventory: {} },
  } as unknown as Building;
}

function makePlanet(
  buildings: Building[],
  options?: { faceSize?: number; blockedTerrain?: Array<{ x: number; y: number }> },
): PlanetRenderView {
  const faceSize = options?.faceSize ?? 16;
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
    buildings: Object.fromEntries(buildings.map((building) => [building.id, building])),
    units: {},
    resources: [],
  } as unknown as PlanetRenderView;
}

describe('sorter-drag 基础工具函数', () => {
  it('朝向与服务端 rotation 互转与 SorterFacing 完全一致', () => {
    expect(DIRECTION_TO_SORTER_ROTATION).toEqual({ north: 0, east: 90, south: 180, west: 270 });
    expect(sorterRotationFromDirection('north')).toBe(0);
    expect(sorterRotationFromDirection('east')).toBe(90);
    expect(sorterRotationFromDirection('south')).toBe(180);
    expect(sorterRotationFromDirection('west')).toBe(270);
    expect(sorterDirectionFromRotation(0)).toBe('north');
    expect(sorterDirectionFromRotation(90)).toBe('east');
    expect(sorterDirectionFromRotation(180)).toBe('south');
    expect(sorterDirectionFromRotation(270)).toBe('west');
    expect(isSorterType('sorter_mk1')).toBe(true);
    expect(isSorterType('pile_sorter')).toBe(true);
    expect(isSorterType('conveyor_belt_mk1')).toBe(false);
    expect(sorterSpeedSummary('sorter_mk3')).toContain('Mk.III');
    expect(sorterSpeedSummary('pile_sorter')).toContain('集装');
  });
});

describe('solveSorterDrag：四向朝向与 1–3 格跨度', () => {
  it.each([
    { label: '西→东 (rot 90)', src: [4, 6], dst: [6, 6], expectTile: { x: 5, y: 6 }, expectRot: 90, expectDir: 'east' },
    { label: '东→西 (rot 270)', src: [6, 6], dst: [4, 6], expectTile: { x: 5, y: 6 }, expectRot: 270, expectDir: 'west' },
    { label: '南→北 (rot 0)', src: [6, 7], dst: [6, 5], expectTile: { x: 6, y: 6 }, expectRot: 0, expectDir: 'north' },
    { label: '北→南 (rot 180)', src: [6, 5], dst: [6, 7], expectTile: { x: 6, y: 6 }, expectRot: 180, expectDir: 'south' },
  ] as const)('$label 求解精确落位，并与服务端 sorterEndpointStatuses 双向验证通过', ({ src, dst, expectTile, expectRot, expectDir }) => {
    const source = makeMachine('m-src', 'depot_mk1', src[0], src[1]);
    const target = makeMachine('m-dst', 'depot_mk1', dst[0], dst[1]);
    const planet = makePlanet([source, target]);
    const result = solveSorterDrag({
      startTile: { x: src[0], y: src[1] },
      endTile: { x: dst[0], y: dst[1] },
      planet,
      catalog,
      playerId: 'p1',
    });

    expect(result.valid).toBe(true);
    expect(result.tile).toEqual(expectTile);
    expect(result.rotation).toBe(expectRot);
    expect(result.direction).toBe(expectDir);
    expect(result.span).toBe(1);
    expect(result.takeSteps).toBe(1);
    expect(result.dropSteps).toBe(1);
    expect(result.sourceLabel).toBe('储物仓 Mk.I');
    expect(result.targetLabel).toBe('储物仓 Mk.I');

    // 用服务端同口径的 sorterEndpointStatuses 反向验收：两端均 ok === true 且命中正确的源/目标
    const placedSorter = {
      id: 'placed',
      type: 'sorter_mk1',
      owner_id: 'p1',
      position: { x: result.tile.x, y: result.tile.y, z: 0 },
      rotation: String(result.rotation),
      runtime: { params: { energy_consume: 1, energy_generate: 0, capacity: 0, footprint: { width: 1, height: 1 } }, state: 'running' },
      sorter: { cycle_ticks: 6, range: 3 },
    } as unknown as Building;
    const statuses = sorterEndpointStatuses(placedSorter, [placedSorter, source, target], 16);
    expect(statuses[0]).toMatchObject({ side: 'take', ok: true, buildingId: 'm-src' });
    expect(statuses[1]).toMatchObject({ side: 'drop', ok: true, buildingId: 'm-dst' });
  });

  it('跨度 2 格与 3 格自动选择居中平衡落点，中点不可建时自动避让到有效格', () => {
    const belt = makeBelt('b1', 4, 5, 'south');
    const machine2 = makeMachine('m2', 'depot_mk1', 7, 5); // 中间 2 格：(5,5), (6,5)
    const sol2 = solveSorterDrag({
      startTile: { x: 4, y: 5 },
      endTile: { x: 7, y: 5 },
      planet: makePlanet([belt, machine2]),
      catalog,
      playerId: 'p1',
    });
    expect(sol2.valid).toBe(true);
    expect(sol2.span).toBe(2);
    expect(sol2.rotation).toBe(90);
    expect(sol2.tile).toEqual({ x: 5, y: 5 });
    expect(sol2.takeSteps).toBe(1);
    expect(sol2.dropSteps).toBe(2);

    const machine3 = makeMachine('m3', 'depot_mk1', 8, 5); // 中间 3 格：(5,5), (6,5), (7,5)
    const sol3 = solveSorterDrag({
      startTile: { x: 4, y: 5 },
      endTile: { x: 8, y: 5 },
      planet: makePlanet([belt, machine3]),
      catalog,
      playerId: 'p1',
    });
    expect(sol3.valid).toBe(true);
    expect(sol3.span).toBe(3);
    expect(sol3.tile).toEqual({ x: 6, y: 5 }); // 居中 (take=2, drop=2)
    expect(sol3.takeSteps).toBe(2);
    expect(sol3.dropSteps).toBe(2);

    // 若中点 (6,5) 是水体，自动退选可建的 (5,5)（take=1, drop=3）
    const solAvoidWater = solveSorterDrag({
      startTile: { x: 4, y: 5 },
      endTile: { x: 8, y: 5 },
      planet: makePlanet([belt, machine3], { blockedTerrain: [{ x: 6, y: 5 }] }),
      catalog,
      playerId: 'p1',
    });
    expect(solAvoidWater.valid).toBe(true);
    expect(solAvoidWater.tile).toEqual({ x: 5, y: 5 });
    expect(solAvoidWater.takeSteps).toBe(1);
    expect(solAvoidWater.dropSteps).toBe(3);
  });

  it('多格建筑（3×3 熔炉）从中心或任意角起拖，自动对齐与目标带正交的边缘格', () => {
    const smelter = makeMachine('sm-1', 'arc_smelter', 4, 4, { width: 3, height: 3 }); // 占地 4..6 × 4..6
    const belt = makeBelt('b-1', 8, 5, 'north');
    // 玩家从熔炉左上角 (4,4) 拖到右侧传送带 (8,5)
    const sol = solveSorterDrag({
      startTile: { x: 4, y: 4 },
      endTile: { x: 8, y: 5 },
      planet: makePlanet([smelter, belt]),
      catalog,
      playerId: 'p1',
    });
    expect(sol.valid).toBe(true);
    expect(sol.tile).toEqual({ x: 7, y: 5 });
    expect(sol.rotation).toBe(90);
    expect(sol.span).toBe(1);
    expect(sol.sourceTile).toEqual({ x: 6, y: 5 });
    expect(sol.targetTile).toEqual({ x: 8, y: 5 });
  });

  it('跨立方体面接缝连接时保持正确携带朝向', () => {
    const faceSize = 6;
    const srcTile = { x: 5, y: 2 };
    const midStep = surfaceStep(srcTile, 'east', faceSize);
    const dstStep = surfaceStep(midStep.tile, midStep.direction, faceSize);
    const source = makeMachine('m-seam-src', 'depot_mk1', srcTile.x, srcTile.y);
    const target = makeMachine('m-seam-dst', 'depot_mk1', dstStep.tile.x, dstStep.tile.y);
    const sol = solveSorterDrag({
      startTile: srcTile,
      endTile: dstStep.tile,
      planet: makePlanet([source, target], { faceSize }),
      catalog,
      playerId: 'p1',
    });
    expect(sol.valid).toBe(true);
    expect(sol.tile).toEqual(midStep.tile);
    expect(sol.direction).toBe(midStep.direction);
    expect(sol.rotation).toBe(sorterRotationFromDirection(midStep.direction));
    expect(sol.span).toBe(1);
  });
});

describe('solveSorterDrag：各类非法连接的精确原因', () => {
  it('空起点 / 空终点 / 同建筑 / 敌方建筑 / 分流器', () => {
    const m1 = makeMachine('m1', 'depot_mk1', 4, 5);
    const enemy = makeMachine('m2', 'depot_mk1', 6, 5, { ownerId: 'p2' });
    const splitter = {
      ...makeBelt('sp', 6, 7, 'east'),
      type: 'splitter',
      splitter: { input_directions: ['west'], output_directions: ['east'], input_cursor: 0, output_cursor: 0, transferred_items: 0, last_transfer_tick: 0 },
    } as unknown as Building;
    const planet = makePlanet([m1, enemy, splitter]);

    expect(solveSorterDrag({ startTile: { x: 1, y: 1 }, endTile: { x: 4, y: 5 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ valid: false, reason: expect.stringContaining('起点') });
    expect(solveSorterDrag({ startTile: { x: 4, y: 5 }, endTile: { x: 1, y: 1 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ valid: false, reason: expect.stringContaining('终点') });
    expect(solveSorterDrag({ startTile: { x: 4, y: 5 }, endTile: { x: 4, y: 5 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ valid: false, reason: expect.stringContaining('同一建筑') });
    expect(solveSorterDrag({ startTile: { x: 4, y: 5 }, endTile: { x: 6, y: 5 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ valid: false, reason: expect.stringContaining('不属于你') });
    expect(solveSorterDrag({ startTile: { x: 4, y: 5 }, endTile: { x: 6, y: 7 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ valid: false, reason: expect.stringContaining('分流器') });
  });

  it('目标传送带输出侧正对分拣器时按服务端规则拒收', () => {
    const source = makeMachine('m1', 'depot_mk1', 4, 5);
    // 东侧传送带向西输出（输出侧对着分拣器方向）→ 服务端不接受从西侧插入
    const beltFacingBack = makeBelt('b1', 6, 5, 'west');
    const sol = solveSorterDrag({
      startTile: { x: 4, y: 5 },
      endTile: { x: 6, y: 5 },
      planet: makePlanet([source, beltFacingBack]),
      catalog,
      playerId: 'p1',
    });
    expect(sol.valid).toBe(false);
    expect(sol.reason).toContain('输出侧不接收');
  });

  it('缺少对应 IO 口 / 紧贴 / 超跨度 / 中间阻挡 / 非正交 / 施工预留与缺料', () => {
    const outputOnly = makeMachine('out', 'mining_machine', 2, 5, { ports: [{ id: 'out-0', direction: 'output' }] });
    const inputOnly = makeMachine('in', 'depot_mk1', 4, 5, { ports: [{ id: 'in-0', direction: 'input' }] });
    // 反向从只有输入口的建筑取货 → 拒绝
    expect(solveSorterDrag({
      startTile: { x: 4, y: 5 },
      endTile: { x: 2, y: 5 },
      planet: makePlanet([outputOnly, inputOnly]),
      catalog,
      playerId: 'p1',
    })).toMatchObject({ valid: false, reason: expect.stringContaining('没有输出口') });

    // 紧贴（gap = 0）
    const adj1 = makeMachine('a1', 'depot_mk1', 2, 2);
    const adj2 = makeMachine('a2', 'depot_mk1', 3, 2);
    expect(solveSorterDrag({
      startTile: { x: 2, y: 2 },
      endTile: { x: 3, y: 2 },
      planet: makePlanet([adj1, adj2]),
      catalog,
      playerId: 'p1',
    })).toMatchObject({ valid: false, reason: expect.stringContaining('紧贴') });

    // 超出 3 格跨度（gap = 4）
    const far1 = makeMachine('f1', 'depot_mk1', 2, 2);
    const far2 = makeMachine('f2', 'depot_mk1', 7, 2);
    expect(solveSorterDrag({
      startTile: { x: 2, y: 2 },
      endTile: { x: 7, y: 2 },
      planet: makePlanet([far1, far2]),
      catalog,
      playerId: 'p1',
    })).toMatchObject({ valid: false, reason: expect.stringContaining('最大跨度') });

    // 中间被另一条传送带阻挡
    const midBlock = makeBelt('mid', 4, 2, 'north');
    const end4 = makeMachine('e4', 'depot_mk1', 5, 2);
    expect(solveSorterDrag({
      startTile: { x: 2, y: 2 },
      endTile: { x: 5, y: 2 },
      planet: makePlanet([far1, midBlock, end4]),
      catalog,
      playerId: 'p1',
    })).toMatchObject({ valid: false, reason: expect.stringContaining('阻挡') });

    // 斜向未对齐
    const diag = makeMachine('d1', 'depot_mk1', 5, 6);
    expect(solveSorterDrag({
      startTile: { x: 2, y: 2 },
      endTile: { x: 5, y: 6 },
      planet: makePlanet([far1, diag]),
      catalog,
      playerId: 'p1',
    })).toMatchObject({ valid: false, reason: expect.stringContaining('未对齐') });

    // 唯一落脚格被施工任务预留或背包缺料
    const good1 = makeMachine('g1', 'depot_mk1', 2, 2);
    const good2 = makeMachine('g2', 'depot_mk1', 4, 2);
    const runtime = {
      planet_id: 'planet-1-1',
      tick: 10,
      construction_tasks: [{ id: 'ct-1', player_id: 'p1', building_type: 'sorter_mk1', position: { x: 3, y: 2, z: 0 }, state: 'pending', enqueue_tick: 1 }],
    } as unknown as PlanetRuntimeView;
    expect(solveSorterDrag({
      startTile: { x: 2, y: 2 },
      endTile: { x: 4, y: 2 },
      planet: makePlanet([good1, good2]),
      catalog,
      playerId: 'p1',
      runtime,
    })).toMatchObject({ valid: false, reason: expect.stringContaining('施工任务') });

    expect(solveSorterDrag({
      startTile: { x: 2, y: 2 },
      endTile: { x: 4, y: 2 },
      planet: makePlanet([good1, good2]),
      catalog,
      playerId: 'p1',
      inventory: { iron_ingot: 0, circuit_board: 0 },
    })).toMatchObject({ valid: false, reason: expect.stringContaining('缺少') });
  });
});

describe('inspectSorterStartTile 与施工中端点支持', () => {
  it('己方传送带、采矿机、熔炉均识别为合法分拣器连接起点；敌方/分流器/空地按规则区分', () => {
    const belt = makeBelt('b1', 5, 5, 'east');
    const miner = makeMachine('m1', 'mining_machine', 1, 4, { width: 3, height: 3, ports: [{ id: 'out-0', direction: 'output' }] });
    const smelter = makeMachine('sm1', 'arc_smelter', 7, 4, { width: 3, height: 3 });
    const enemyBelt = makeBelt('b-enemy', 12, 5, 'east', 'p2');
    const splitter = {
      ...makeBelt('sp', 13, 5, 'east'),
      type: 'splitter',
      splitter: { input_directions: ['west'], output_directions: ['east'], input_cursor: 0, output_cursor: 0, transferred_items: 0, last_transfer_tick: 0 },
    } as unknown as Building;
    const planet = makePlanet([belt, miner, smelter, enemyBelt, splitter]);

    expect(inspectSorterStartTile({ tile: { x: 5, y: 5 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ hasOccupant: true, canStart: true, label: '传送带 Mk.I' });
    expect(inspectSorterStartTile({ tile: { x: 2, y: 5 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ hasOccupant: true, canStart: true, label: '采矿机' });
    expect(inspectSorterStartTile({ tile: { x: 8, y: 5 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ hasOccupant: true, canStart: true, label: '电弧熔炉' });
    expect(inspectSorterStartTile({ tile: { x: 12, y: 5 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ hasOccupant: true, canStart: false, reason: expect.stringContaining('不属于你') });
    expect(inspectSorterStartTile({ tile: { x: 13, y: 5 }, planet, catalog, playerId: 'p1' }))
      .toMatchObject({ hasOccupant: true, canStart: false, reason: expect.stringContaining('分流器') });
    expect(inspectSorterStartTile({ tile: { x: 0, y: 0 }, planet, catalog, playerId: 'p1' }))
      .toEqual({ hasOccupant: false, canStart: false });
  });

  it('支持直接连接施工中（pending）的传送带与熔炉，并自动落在中间空位', () => {
    const smelter = makeMachine('sm1', 'arc_smelter', 7, 4, { width: 3, height: 3 });
    const runtime = {
      planet_id: 'planet-1-1',
      tick: 10,
      construction_tasks: [{
        id: 'ct-belt',
        player_id: 'p1',
        building_type: 'conveyor_belt_mk1',
        position: { x: 5, y: 5, z: 0 },
        conveyor_direction: 'south',
        state: 'pending',
        enqueue_tick: 1,
      }],
    } as unknown as PlanetRuntimeView;
    const planet = makePlanet([smelter]);

    expect(inspectSorterStartTile({ tile: { x: 5, y: 5 }, planet, catalog, playerId: 'p1', runtime }))
      .toMatchObject({ hasOccupant: true, canStart: true, label: '传送带 Mk.I' });

    const sol = solveSorterDrag({
      startTile: { x: 5, y: 5 },
      endTile: { x: 8, y: 5 },
      planet,
      catalog,
      playerId: 'p1',
      runtime,
    });
    expect(sol.valid).toBe(true);
    expect(sol.tile).toEqual({ x: 6, y: 5 });
    expect(sol.rotation).toBe(90);
    expect(sol.span).toBe(1);
  });
});

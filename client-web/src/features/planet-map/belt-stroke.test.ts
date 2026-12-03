import { describe, expect, it } from 'vitest';
import { surfaceStep } from '@shared/surface';

import type { CatalogView, PlanetRuntimeView } from '@shared/types';
import type { PlanetRenderView } from './model';
import {
  applyBeltStrokeStep,
  countBeltPathTurns,
  evaluateBeltPath,
  findBeltCornerTile,
  planBeltLPath,
  snapBeltEndpoint,
  type BeltSnapBuildingLike,
  assignBeltElevations,
  resolveBeltStartElevation,
  stepBeltElevation,
  traceBeltStroke,
  type BeltElevationPlacement,
  type BeltPlacement,
  type ExistingBeltLike,
} from './belt-stroke';

describe('belt stroke', () => {
 it('fills skipped pointer tiles and turns continuously', () => {
  const path=traceBeltStroke({x:2,y:2},{x:5,y:4},16);
  expect(path[0].tile).toEqual({x:2,y:2});
  expect(path.at(-1)?.tile).toEqual({x:5,y:4});
  for(let i=0;i<path.length-1;i++) expect(surfaceStep(path[i].tile,path[i].direction,16).tile).toEqual(path[i+1].tile);
 });
 it('carries direction across cube faces', () => {
  const from={x:3,y:1};
  const edge=surfaceStep(from,'east',4);
  const path=traceBeltStroke(from,edge.tile,4);
  expect(path).toEqual([{tile:from,direction:'east'},{tile:edge.tile,direction:edge.direction}]);
 });
 it('does not place duplicate tiles for a stationary pointer', () => {
  expect(traceBeltStroke({x:2,y:2},{x:2,y:2},16)).toEqual([]);
 });
});

/** 一条向东的直线路径：tile 0..n-1，每格输出方向都是 east。 */
function straightEast(count: number, startX = 0, y = 0): BeltPlacement[] {
  return Array.from({ length: count }, (_, index) => ({ tile: { x: startX + index, y }, direction: 'east' as const }));
}

describe('拖拽铺带高度（§3.5）', () => {
  const belts: ExistingBeltLike[] = [
    // 地面带 (4,0) 向东输出 → 下一格 (5,0)
    { position: { x: 4, y: 0 }, type: 'conveyor_belt_mk1', conveyor: { output: 'east', elevation: 0 } },
    // 高架带 (4,2) 向东输出 → 下一格 (5,2)
    { position: { x: 4, y: 2 }, type: 'conveyor_belt_mk2', conveyor: { output: 'east', elevation: 2 } },
    // 反向的带子（向西输出，指向 (3,4)，不指向 (5,0)）
    { position: { x: 4, y: 4 }, type: 'conveyor_belt_mk1', conveyor: { output: 'west', elevation: 3 } },
    // 非传送带
    { position: { x: 3, y: 0 }, type: 'sorter_mk1', conveyor: { output: 'east', elevation: 4 } },
  ];

  it('第一格无上游直接取目标高度', () => {
    expect(resolveBeltStartElevation({ x: 20, y: 20 }, 2, belts, 16)).toBe(2);
  });

  it('第一格接现成上游带的高度（地面带 → 从 0 起）', () => {
    expect(resolveBeltStartElevation({ x: 5, y: 0 }, 2, belts, 16)).toBe(0);
    expect(resolveBeltStartElevation({ x: 5, y: 2 }, 0, belts, 16)).toBe(2);
  });

  it('单格架高（isSingle）目标高于上游时取目标高度（不被地面带拽回地面）', () => {
    // 上游地面带 (4,0) → 本格 (5,0)，玩家目标 1 层：直接放 1 层（高架压地面带允许）。
    expect(resolveBeltStartElevation({ x: 5, y: 0 }, 1, belts, 16, undefined, true)).toBe(1);
    expect(resolveBeltStartElevation({ x: 5, y: 0 }, 2, belts, 16, 'p1', true)).toBe(2);
    // 上游比目标高：仍接上游（不能从高架带掉到地面层）。
    expect(resolveBeltStartElevation({ x: 5, y: 2 }, 0, belts, 16, undefined, true)).toBe(2);
    // 拖拽（isSingle 缺省）保持 §3.5 的「第一格接上游」。
    expect(resolveBeltStartElevation({ x: 5, y: 0 }, 2, belts, 16)).toBe(0);
  });

  it('他人的带子不决定起始高度（只看己方上游带）', () => {
    const mixed: ExistingBeltLike[] = [
      { ...belts[0], owner_id: 'enemy' },      // (4,0) 向东输出，(5,0) 是别人的带子
      { position: { x: 4, y: 2 }, type: 'conveyor_belt_mk2', owner_id: 'p1', conveyor: { output: 'east', elevation: 2 } },
    ];
    // 别人的带子（0 层）不参与 → 取目标高度 2，而不是 0
    expect(resolveBeltStartElevation({ x: 5, y: 0 }, 2, mixed, 16, 'p1')).toBe(2);
    // 己方的带子照旧决定起始高度
    expect(resolveBeltStartElevation({ x: 5, y: 2 }, 0, mixed, 16, 'p1')).toBe(2);
    // 不给 playerId 时保持旧行为（几何判定，不看归属）
    expect(resolveBeltStartElevation({ x: 5, y: 0 }, 2, mixed, 16)).toBe(0);
  });

  it('从地面带接着拉到 2 层：第一格 0，之后直行每格 +1', () => {
    const start = resolveBeltStartElevation({ x: 5, y: 0 }, 2, belts, 16);
    const path = assignBeltElevations(straightEast(6, 5, 0), start, 2);
    expect(path.map(part => part.elevation)).toEqual([0, 1, 2, 2, 2, 2]);
  });

  it('拖拽中途把目标降回 0：后续直行格自动落坡，每格 -1', () => {
    const path = assignBeltElevations(straightEast(6), 3, 0);
    expect(path.map(part => part.elevation)).toEqual([3, 2, 1, 0, 0, 0]);
  });

  it('转弯格保持上一格高度（坡道上不转弯）', () => {
    const stroke: BeltPlacement[] = [
      { tile: { x: 0, y: 0 }, direction: 'east' },
      { tile: { x: 1, y: 0 }, direction: 'east' },
      { tile: { x: 2, y: 0 }, direction: 'south' },
      { tile: { x: 2, y: 1 }, direction: 'south' },
    ];
    const path = assignBeltElevations(stroke, 0, 4);
    // 第一格 0；直行 +1；转弯格保持 1；转弯后直行继续 +1。
    expect(path.map(part => part.elevation)).toEqual([0, 1, 1, 2]);
  });

  it('同方向但已到目标高度时不再变化；目标越界被钳到 0–4', () => {
    expect(stepBeltElevation({ direction: 'east', elevation: 2 }, { direction: 'east' }, 2)).toBe(2);
    expect(stepBeltElevation({ direction: 'east', elevation: 4 }, { direction: 'east' }, 9)).toBe(4);
    expect(stepBeltElevation({ direction: 'east', elevation: 0 }, { direction: 'east' }, -3)).toBe(0);
    expect(assignBeltElevations(straightEast(2), 0, 9).map(part => part.elevation)).toEqual([0, 1]);
  });

  it('每格最多 ±1：从 0 到 4 需要 4 格直行', () => {
    const path = assignBeltElevations(straightEast(5), 0, 4);
    expect(path.map(part => part.elevation)).toEqual([0, 1, 2, 3, 4]);
  });
});

/**
 * 回拖/自交（第 19 轮 §3.5 验收 1–2、R19-WEB-FIX2）：逐格笔迹更新路径。
 * 每个用例都断言 tiles 序列、每格方向，并校验相邻性（surfaceStep(dir) 必须走到下一格）。
 */
describe('拖拽笔迹逐格更新路径（回拖/自交）', () => {
  const SIZE = 8;
  /** 每格方向必须能步进到下一格（末格方向不参与相邻性校验）。 */
  function expectConnected(path: BeltPlacement[]) {
    for (let index = 0; index < path.length - 1; index++) {
      expect(surfaceStep(path[index].tile, path[index].direction, SIZE).tile).toEqual(path[index + 1].tile);
    }
  }
  /** 从 (3,3) 向东拖到 (6,3) 的路径（与 3D 组件里的逐格笔迹同口径）。 */
  function eastLine(): BeltElevationPlacement[] {
    let path: BeltElevationPlacement[] = [{ tile: { x: 3, y: 3 }, direction: 'east', elevation: 0 }];
    const grown = applyBeltStrokeStep(path, { x: 3, y: 3 }, { x: 6, y: 3 }, SIZE);
    expect(grown).not.toBeNull();
    return grown!;
  }

  it('复现 1：回拖笔迹跨过已有格时截断到该格，不生成跳格路径', () => {
    const path = eastLine();
    expect(path.map(part => part.tile)).toEqual([{ x: 3, y: 3 }, { x: 4, y: 3 }, { x: 5, y: 3 }, { x: 6, y: 3 }]);
    // 指针移到 (5,2)：笔迹经过已有的 (5,3)，旧实现会得到 3,3→4,3→5,3→6,3→5,2 的跳格。
    const next = applyBeltStrokeStep(path, { x: 6, y: 3 }, { x: 5, y: 2 }, SIZE)!;
    expect(next.map(part => part.tile)).toEqual([{ x: 3, y: 3 }, { x: 4, y: 3 }, { x: 5, y: 3 }, { x: 5, y: 2 }]);
    expect(next.map(part => part.direction)).toEqual(['east', 'east', 'north', 'north']);
    expectConnected(next);
  });

  it('复现 2a：回拖到 (4,3) 后转向北：截断处方向刷新，不留指向已截掉格的断链', () => {
    const backed = applyBeltStrokeStep(eastLine(), { x: 6, y: 3 }, { x: 4, y: 3 }, SIZE)!;
    expect(backed.map(part => part.tile)).toEqual([{ x: 3, y: 3 }, { x: 4, y: 3 }]);
    expect(backed.map(part => part.direction)).toEqual(['east', 'east']);
    const north = applyBeltStrokeStep(backed, { x: 4, y: 3 }, { x: 4, y: 1 }, SIZE)!;
    expect(north.map(part => part.tile)).toEqual([{ x: 3, y: 3 }, { x: 4, y: 3 }, { x: 4, y: 2 }, { x: 4, y: 1 }]);
    // 旧实现留在 (4,3) 的 east 会指向已截掉的 (5,3)；这里必须刷新成 north。
    expect(north.map(part => part.direction)).toEqual(['east', 'north', 'north', 'north']);
    expectConnected(north);
  });

  it('复现 2b：回拖越过起点到 (2,3)：截断到起点后向前延伸，不跳格', () => {
    const over = applyBeltStrokeStep(eastLine(), { x: 6, y: 3 }, { x: 2, y: 3 }, SIZE)!;
    expect(over.map(part => part.tile)).toEqual([{ x: 3, y: 3 }, { x: 2, y: 3 }]);
    expect(over.map(part => part.direction)).toEqual(['west', 'west']);
    expectConnected(over);
  });

  it('U 形绕回穿过自己：穿过已有 (4,3) 后继续到 (4,2)，路径保持首尾相接', () => {
    let path = eastLine();
    path = applyBeltStrokeStep(path, { x: 6, y: 3 }, { x: 6, y: 5 }, SIZE)!;   // 南下
    path = applyBeltStrokeStep(path, { x: 6, y: 5 }, { x: 4, y: 5 }, SIZE)!;   // 西折
    expect(path.map(part => part.tile)).toEqual([
      { x: 3, y: 3 }, { x: 4, y: 3 }, { x: 5, y: 3 }, { x: 6, y: 3 }, { x: 6, y: 4 }, { x: 6, y: 5 }, { x: 5, y: 5 }, { x: 4, y: 5 },
    ]);
    // 北上，经过已有的 (4,3)（截断）再走到新格 (4,2)。
    const crossed = applyBeltStrokeStep(path, { x: 4, y: 5 }, { x: 4, y: 2 }, SIZE)!;
    expect(crossed.map(part => part.tile)).toEqual([{ x: 3, y: 3 }, { x: 4, y: 3 }, { x: 4, y: 2 }]);
    expect(crossed.map(part => part.direction)).toEqual(['east', 'north', 'north']);
    expectConnected(crossed);
  });

  it('指针没动（笔迹为空）时返回 null，调用方保持原路径', () => {
    const path = eastLine();
    expect(applyBeltStrokeStep(path, { x: 6, y: 3 }, { x: 6, y: 3 }, SIZE)).toBeNull();
  });
});

describe('跨面笔迹（立方体接缝）', () => {
  it('跨面追加的格与上一格仍按 surfaceStep 相邻，方向取源面步进方向', () => {
    const size = 8;
    // (20,7) 向南跨到另一面 (19,15)；traceBeltStroke 携带的朝向在目标面会翻转。
    const path: BeltElevationPlacement[] = [{ tile: { x: 20, y: 7 }, direction: 'south', elevation: 0 }];
    const next = applyBeltStrokeStep(path, { x: 20, y: 7 }, { x: 19, y: 15 }, size)!;
    expect(next.map(part => part.tile)).toEqual([{ x: 20, y: 7 }, { x: 19, y: 15 }]);
    expect(next.map(part => part.direction)).toEqual(['south', 'south']);
    expect(surfaceStep(next[0].tile, next[0].direction, size).tile).toEqual(next[1].tile);
  });
});

describe('DSP 正交 L 形拐角与 Tab 翻转（belt-stroke）', () => {
  it('斜向拖拽生成严格 2 段正交 L 路径，绝不产生锯齿阶梯，且 Tab 翻转拐角准确', () => {
    const xy = traceBeltStroke({ x: 2, y: 2 }, { x: 6, y: 5 }, 16, { cornerFlip: false });
    expect(xy.map((p) => p.tile)).toEqual([
      { x: 2, y: 2 }, { x: 3, y: 2 }, { x: 4, y: 2 }, { x: 5, y: 2 }, { x: 6, y: 2 },
      { x: 6, y: 3 }, { x: 6, y: 4 }, { x: 6, y: 5 },
    ]);
    // 拐角格 (6,2) 必须朝向南（指向下一格 (6,3)）
    expect(xy.map((p) => p.direction)).toEqual([
      'east', 'east', 'east', 'east', 'south', 'south', 'south', 'south',
    ]);
    expect(countBeltPathTurns(xy)).toBe(1);
    expect(findBeltCornerTile(xy)).toEqual({ x: 6, y: 2 });

    const yx = traceBeltStroke({ x: 2, y: 2 }, { x: 6, y: 5 }, 16, { cornerFlip: true });
    expect(yx.map((p) => p.tile)).toEqual([
      { x: 2, y: 2 }, { x: 2, y: 3 }, { x: 2, y: 4 }, { x: 2, y: 5 },
      { x: 3, y: 5 }, { x: 4, y: 5 }, { x: 5, y: 5 }, { x: 6, y: 5 },
    ]);
    expect(yx.map((p) => p.direction)).toEqual([
      'south', 'south', 'south', 'east', 'east', 'east', 'east', 'east',
    ]);
    expect(countBeltPathTurns(yx)).toBe(1);
    expect(findBeltCornerTile(yx)).toEqual({ x: 2, y: 5 });
  });

  it('直线拖拽 0 拐角，跨立方体面接缝 L 路径保持逐格首尾相接且最多 1 拐角', () => {
    const straight = traceBeltStroke({ x: 2, y: 4 }, { x: 7, y: 4 }, 16);
    expect(countBeltPathTurns(straight)).toBe(0);
    expect(findBeltCornerTile(straight)).toBeNull();

    // 跨面接缝 L 形：从面 0 的 (6,3) 东跨过接缝 2 格再南折 2 格
    const size = 8;
    const s1 = surfaceStep({ x: 6, y: 3 }, 'east', size);
    const s2 = surfaceStep(s1.tile, s1.direction, size);
    const s3 = surfaceStep(s2.tile, 'south', size);
    const s4 = surfaceStep(s3.tile, s3.direction, size);
    const cross = traceBeltStroke({ x: 6, y: 3 }, s4.tile, size, { cornerFlip: false });
    expect(cross[0].tile).toEqual({ x: 6, y: 3 });
    expect(cross.at(-1)?.tile).toEqual(s4.tile);
    expect(countBeltPathTurns(cross)).toBeLessThanOrEqual(1);
    for (let i = 0; i < cross.length - 1; i += 1) {
      expect(surfaceStep(cross[i].tile, cross[i].direction, size).tile).toEqual(cross[i + 1].tile);
    }
  });
});

describe('磁吸端点（snapBeltEndpoint）与一体化规划（planBeltLPath）', () => {
  const buildings: BeltSnapBuildingLike[] = [
    // 上游带 (3,5) 朝东输出到 (4,5)
    { id: 'b-up', type: 'conveyor_belt_mk1', owner_id: 'p1', position: { x: 3, y: 5 }, conveyor: { output: 'east', elevation: 1 } },
    // 下游带 (9,7) 朝南输出（北/西/东侧可插入，南侧不可）
    { id: 'b-down', type: 'conveyor_belt_mk1', owner_id: 'p1', position: { x: 9, y: 7 }, conveyor: { output: 'south', elevation: 0 } },
    // 反向拒收带 (9,3) 朝西输出（西侧是输出端，从 (8,3) 往东推应拒吸）
    { id: 'b-reject', type: 'conveyor_belt_mk1', owner_id: 'p1', position: { x: 9, y: 3 }, conveyor: { output: 'west', elevation: 0 } },
    // 敌方带子（传 playerId 时忽略）
    { id: 'b-enemy', type: 'conveyor_belt_mk1', owner_id: 'p2', position: { x: 1, y: 1 }, conveyor: { output: 'east', elevation: 0 } },
    // 带输入口的建筑 (6,9)
    {
      id: 'm-in',
      type: 'arc_smelter',
      owner_id: 'p1',
      position: { x: 6, y: 9 },
      runtime: {
        params: {
          energy_consume: 1,
          energy_generate: 0,
          capacity: 10,
          footprint: { width: 1, height: 1 },
          io_ports: [{ id: 'in', direction: 'input', offset: { x: 0, y: 0 }, capacity: 2 }],
        },
        state: 'running',
      },
    },
    // 带输出口的建筑 (2,9)
    {
      id: 'm-out',
      type: 'mining_machine',
      owner_id: 'p1',
      position: { x: 2, y: 9 },
      runtime: {
        params: {
          energy_consume: 1,
          energy_generate: 0,
          capacity: 10,
          footprint: { width: 1, height: 1 },
          io_ports: [{ id: 'out', direction: 'output', offset: { x: 0, y: 0 }, capacity: 2 }],
        },
        state: 'running',
      },
    },
  ];

  it('起点磁吸上游带与输出口，终点磁吸下游带与输入口，并忽略输出侧与敌方建筑', () => {
    expect(snapBeltEndpoint({ x: 4, y: 5 }, 'start', buildings, 16, { playerId: 'p1', elevation: 1 }))
      .toMatchObject({ kind: 'belt', direction: 'east', buildingId: 'b-up', elevation: 1 });
    expect(snapBeltEndpoint({ x: 3, y: 9 }, 'start', buildings, 16, { playerId: 'p1' }))
      .toMatchObject({ kind: 'port', direction: 'east', buildingId: 'm-out' });
    expect(snapBeltEndpoint({ x: 8, y: 7 }, 'end', buildings, 16, { playerId: 'p1' }))
      .toMatchObject({ kind: 'belt', direction: 'east', buildingId: 'b-down' });
    expect(snapBeltEndpoint({ x: 6, y: 8 }, 'end', buildings, 16, { playerId: 'p1' }))
      .toMatchObject({ kind: 'port', direction: 'south', buildingId: 'm-in' });
    // 输出侧对着 (8,3) 的带子不可插入
    expect(snapBeltEndpoint({ x: 8, y: 3 }, 'end', buildings, 16, { playerId: 'p1' })).toBeNull();
    // 敌方带子被过滤
    expect(snapBeltEndpoint({ x: 2, y: 1 }, 'start', buildings, 16, { playerId: 'p1' })).toBeNull();
  });

  it('planBeltLPath 组合 L 路径、Tab 翻转与终点自动转向对接端口', () => {
    // 从 (3,8) 拉到 (6,8)：主干向东，但 (6,9) 是输入口 → 末端 (6,8) 自动南折接入建筑
    const plan = planBeltLPath({
      startTile: { x: 3, y: 8 },
      endTile: { x: 6, y: 8 },
      faceSize: 16,
      buildings,
      playerId: 'p1',
    });
    expect(plan.endSnap).toMatchObject({ kind: 'port', direction: 'south', buildingId: 'm-in' });
    expect(plan.placements.at(-1)).toMatchObject({ tile: { x: 6, y: 8 }, direction: 'south' });
  });
});

describe('evaluateBeltPath：逐格合法性与累计耗材评估', () => {
  const catalog = {
    buildings: [
      {
        id: 'conveyor_belt_mk1',
        name: '传送带 Mk.I',
        buildable: true,
        footprint: { width: 1, height: 1 },
        build_cost: { items: [{ item_id: 'iron_ingot', quantity: 2 }, { item_id: 'gear', quantity: 1 }] },
      },
    ],
    items: [
      { id: 'iron_ingot', name: '铁块' },
      { id: 'gear', name: '齿轮' },
    ],
  } as unknown as CatalogView;

  it('精确标出地形/施工任务阻挡格，并按剩余背包预算判定可建格数与总耗材', () => {
    const terrain = Array.from({ length: 16 }, () => Array.from({ length: 24 }, () => 'buildable'));
    terrain[2][4] = 'water';
    const planet = {
      planet_id: 'planet-1-1',
      discovered: true,
      surface: { topology: 'cube_sphere', face_size: 8 },
      map_width: 24,
      map_height: 16,
      tick: 10,
      terrain,
      buildings: {},
      units: {},
      resources: [],
    } as unknown as PlanetRenderView;
    const runtime = {
      planet_id: 'planet-1-1',
      tick: 10,
      construction_tasks: [
        { id: 'ct-1', player_id: 'p1', building_type: 'conveyor_belt_mk1', position: { x: 5, y: 2, z: 0 }, state: 'pending', enqueue_tick: 1 },
      ],
    } as unknown as PlanetRuntimeView;

    // 5 格传送带 (2,2)..(6,2)：(4,2) 水体，(5,2) 施工任务；背包只够 2 格（4 铁块 + 2 齿轮）
    // → (2,2), (3,2) 可建，(4,2) 地形阻挡不扣料，(5,2) 施工阻挡不扣料，(6,2) 缺料！
    const placements: BeltElevationPlacement[] = [2, 3, 4, 5, 6].map((x) => ({
      tile: { x, y: 2 },
      direction: 'east' as const,
      elevation: 0,
    }));
    const evaluation = evaluateBeltPath({
      placements,
      catalog,
      buildingType: 'conveyor_belt_mk1',
      planet,
      playerId: 'p1',
      runtime,
      inventory: { iron_ingot: 4, gear: 2 },
    });

    expect(evaluation.totalCount).toBe(5);
    expect(evaluation.validCount).toBe(2);
    expect(evaluation.invalidCount).toBe(3);
    expect(evaluation.affordableCount).toBe(2);
    expect(evaluation.allValid).toBe(false);
    expect(evaluation.tiles[0].valid).toBe(true);
    expect(evaluation.tiles[1].valid).toBe(true);
    expect(evaluation.tiles[2]).toMatchObject({ valid: false, spatiallyValid: false });
    expect(evaluation.tiles[2].reason).toContain('地形');
    expect(evaluation.tiles[3]).toMatchObject({ valid: false, spatiallyValid: false });
    expect(evaluation.tiles[3].reason).toContain('施工任务');
    expect(evaluation.tiles[4]).toMatchObject({ valid: false, spatiallyValid: true, affordable: false });
    expect(evaluation.tiles[4].reason).toContain('缺少');
    expect(evaluation.costSummary).toBe('铁块 ×10 · 齿轮 ×5');
    expect(evaluation.validCost).toEqual([
      { item_id: 'iron_ingot', quantity: 4 },
      { item_id: 'gear', quantity: 2 },
    ]);
  });
});

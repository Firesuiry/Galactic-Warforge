import type { Building } from '@shared/types';

import type { Fixture } from '@/stories/fixtures/FixtureStage';
import { FactoryFixtureBuilder, type FixtureStats, type TerrainKind } from '@/stories/fixtures/factory-fixture-builder';

/**
 * Round 2 大规模流水线帝国夹具（76×76 工业复合体，全区已探索且可见）：
 * - 北区矿场（铁/铜/硅/煤/钛/原油矿脉 + 采矿机/大型采矿机/抽油机）
 * - 中央 8 车道主总线（Mk.I/II/III 混合高速主干 + 6 座 Mk.III 高架立交跨桥 + 分流器/集装机/监测器）
 * - 西区双侧熔炉冶炼阵（电弧/位面/负熵熔炉 + 双臂高速分拣器群）与石化炼油带
 * - 东区制造台与化工巨型阵列（Mk.I–Mk.III / 重组式制造台 / 化工 / 量子化工）
 * - 东南矩阵研究站塔林（矩阵研究站 / 自演化研究站 + 彩色矩阵回流环）
 * - 西南能源与电网天际线（风电岭 / 光伏阵 / 火电 / 聚变 / 人造恒星 / 蓄电 / 感应塔 / 无线输电塔 / 卫星配电站）
 * - 物流枢纽与防线（PLS / ILS 星际物流塔 / 储物仓群 / 30 架在飞物流无人机与配送机器人 / 炮塔与巡检机甲）
 */
export const MEGAFACTORY_VIEWS = {
  panoramaWide: { focus: { x: 61, y: 150 }, tilt: 0.60, zoom: 1, altitude: 42 },
  mainBusLowOblique: { focus: { x: 60.5, y: 155 }, tilt: 1.04, zoom: 1.32, rotate: -0.18 },
  foundryMidZoom: { focus: { x: 44, y: 145 }, tilt: 0.84, zoom: 1.15 },
  assemblerLabsMidZoom: { focus: { x: 79, y: 152 }, tilt: 0.80, zoom: 1.05 },
  powerLabsMotion: { focus: { x: 58, y: 168 }, tilt: 0.88, zoom: 0.96, rotate: 0.24 },
  logisticsSkyline: { focus: { x: 60, y: 173 }, tilt: 0.96, zoom: 0.92, rotate: -0.20 },
  horizonEpic: { focus: { x: 61, y: 161 }, tilt: 1.10, zoom: 0.78, rotate: 0.14 },
} as const;

export function buildMegafactoryFixture(): { fixture: Fixture; stats: FixtureStats } {
  const bounds = { x: 18, y: 106, width: 88, height: 88 };
  const b = new FactoryFixtureBuilder(bounds, (x, y): { kind: TerrainKind; height?: number } => {
    // 外围边角点缀自然火山岩与海岸浅水，全景与地平线构图更具行星实感；所有工厂占格会自动切回 buildable。
    if (x <= 21 && y <= 110) return { kind: 'lava', height: 0 };
    if ((x <= 22 && y <= 113) || (x >= 102 && y <= 113)) return { kind: 'rock', height: 2 };
    if (x >= 101 && y >= 188) return { kind: 'water', height: 0 };
    return { kind: 'buildable', height: 0 };
  });

  const powerTowers: Building[] = [];
  const registerTower = (tower: Building) => {
    powerTowers.push(tower);
    return tower;
  };

  // =========================================================================
  // 1. 中央 8 车道主总线（x = 57..64, y = 123..175）+ 6 座高架立交桥
  // =========================================================================
  const busSpecs: {
    x: number;
    tier: 1 | 2 | 3;
    dir: 'south' | 'north';
    items: string[];
    qty: number;
    pilerAtY?: number;
  }[] = [
    { x: 57, tier: 1, dir: 'south', items: ['iron_ingot'], qty: 2 },
    { x: 58, tier: 1, dir: 'south', items: ['copper_ingot'], qty: 2 },
    { x: 59, tier: 2, dir: 'south', items: ['gear', 'magnet'], qty: 2, pilerAtY: 147 },
    { x: 60, tier: 2, dir: 'south', items: ['magnetic_coil'], qty: 2 },
    { x: 61, tier: 2, dir: 'south', items: ['circuit_board'], qty: 2 },
    { x: 62, tier: 3, dir: 'south', items: ['silicon_ingot', 'titanium_ingot'], qty: 2, pilerAtY: 155 },
    { x: 63, tier: 3, dir: 'north', items: ['processor', 'super_magnetic_ring'], qty: 2 },
    {
      x: 64,
      tier: 3,
      dir: 'south',
      items: ['electromagnetic_matrix', 'energy_matrix', 'structure_matrix', 'information_matrix', 'gravity_matrix'],
      qty: 2,
    },
  ];

  for (const lane of busSpecs) {
    const startY = lane.dir === 'south' ? 123 : 175;
    const endY = lane.dir === 'south' ? 175 : 123;
    const step = lane.dir === 'south' ? 1 : -1;
    let idx = 0;
    for (let y = startY; y !== endY + step; y += step) {
      if (lane.pilerAtY === y) {
        b.addPiler(lane.x, y, lane.dir === 'south' ? 'north' : 'south', lane.dir, lane.items[0]);
      } else {
        b.addBelt(
          lane.x,
          y,
          lane.dir === 'south' ? 'north' : 'south',
          lane.dir,
          {
            tier: lane.tier,
            itemId: lane.items[idx % lane.items.length],
            quantity: lane.qty,
          },
        );
      }
      idx++;
    }
  }

  // 主总线两侧的平行辅助快线（x = 55 与 x = 66，在立交坡道格处留空由坡道穿过）
  const overpassRows = [129, 136, 143, 150, 157, 164];
  const overpassItems: [string[], 2 | 3][] = [
    [['iron_ingot', 'copper_ingot'], 2],
    [['copper_ingot', 'gear'], 2],
    [['silicon_ingot', 'titanium_ingot'], 3],
    [['circuit_board', 'magnetic_coil'], 3],
    [['processor', 'graphene'], 3],
    [['electromagnetic_matrix', 'structure_matrix', 'energy_matrix'], 3],
  ];

  // 6 座 Mk.II/III 高架立交桥：x = 55 (el=0 坡起) → x = 56..65 (el=1 跨越 8 车道主总线) → x = 66 (el=0 落坡)
  overpassRows.forEach((y, idx) => {
    const [items, tier] = overpassItems[idx];
    b.addBelt(55, y, 'west', 'east', { tier, elevation: 0, itemId: items[0], quantity: 2 });
    for (let x = 56; x <= 65; x++) {
      b.addBelt(x, y, 'west', 'east', { tier, elevation: 1, itemId: items[x % items.length], quantity: 2 });
    }
    b.addBelt(66, y, 'west', 'east', { tier, elevation: 0, itemId: items[1 % items.length], quantity: 2 });
  });

  // 沿主总线两侧布置 4 台流速监测器 + 6 座电力感应塔（落在立交间隙处）
  for (const y of [126, 140, 154, 168]) {
    b.addBuilding('traffic_monitor', 55, y);
    b.addBuilding('traffic_monitor', 66, y);
  }
  for (const y of [124, 133, 147, 161, 171]) {
    registerTower(b.addBuilding('tesla_tower', 56, y));
    registerTower(b.addBuilding('tesla_tower', 65, y));
  }

  // =========================================================================
  // 2. 北区矿场（y = 114..121）：6 片矿脉 + 16 座采矿机/大型采矿机 + 集矿主带
  // =========================================================================
  const minerSpecs: { x: number; type: 'mining_machine' | 'advanced_mining_machine'; ore: string; tier: 1 | 2 | 3 }[] = [
    { x: 31, type: 'mining_machine', ore: 'iron_ore', tier: 1 },
    { x: 35, type: 'mining_machine', ore: 'iron_ore', tier: 1 },
    { x: 39, type: 'advanced_mining_machine', ore: 'iron_ore', tier: 2 },
    { x: 43, type: 'mining_machine', ore: 'copper_ore', tier: 1 },
    { x: 47, type: 'mining_machine', ore: 'copper_ore', tier: 2 },
    { x: 51, type: 'advanced_mining_machine', ore: 'copper_ore', tier: 2 },
    { x: 55, type: 'mining_machine', ore: 'silicon_ore', tier: 2 },
    { x: 59, type: 'advanced_mining_machine', ore: 'silicon_ore', tier: 3 },
    { x: 63, type: 'mining_machine', ore: 'silicon_ore', tier: 2 },
    { x: 68, type: 'mining_machine', ore: 'coal', tier: 2 },
    { x: 72, type: 'mining_machine', ore: 'coal', tier: 2 },
    { x: 76, type: 'advanced_mining_machine', ore: 'titanium_ore', tier: 3 },
    { x: 80, type: 'mining_machine', ore: 'titanium_ore', tier: 3 },
    { x: 84, type: 'mining_machine', ore: 'stone_ore', tier: 1 },
  ];

  // 铺设矿脉簇 + 采矿机 + 集矿横带（y = 120）与双臂分拣器（y = 119）
  b.addBeltPath([{ x: 30, y: 120 }, { x: 88, y: 120 }], {
    tier: 2,
    items: ['iron_ore', 'copper_ore', 'silicon_ore', 'titanium_ore', 'coal'],
    quantityAt: () => 2,
  });
  // 北部平行二号线（y = 121）分流进主总线北端
  b.addBeltPath([{ x: 30, y: 121 }, { x: 88, y: 121 }], {
    tier: 3,
    items: ['iron_ore', 'copper_ore', 'silicon_ore', 'coal'],
    quantityAt: () => 2,
  });
  for (const m of minerSpecs) {
    b.addResourceCluster(m.ore, [
      [m.x, 116], [m.x + 1, 116], [m.x + 2, 116],
      [m.x, 117], [m.x + 1, 117], [m.x + 2, 117],
      [m.x + 1, 118],
    ]);
    b.addBuilding(m.type, m.x, 116);
    b.addSorter(m.x, 119, 'south', m.ore, m.tier);
    b.addSorter(m.x + 2, 119, 'south', m.ore, m.tier);
  }
  for (const tx of [34, 46, 58, 71, 83]) {
    registerTower(b.addBuilding('wireless_power_tower', tx, 114));
  }

  // =========================================================================
  // 3. 西区双侧熔炉冶炼阵（x = 34..54, y = 123..170）：35 座熔炉 + 140 台连接分拣器
  // =========================================================================
  const foundryBlocks: {
    yTopBelt: number;
    topType: 'arc_smelter' | 'plane_smelter' | 'negentropy_smelter';
    botType?: 'arc_smelter' | 'plane_smelter' | 'negentropy_smelter';
    inItem: string;
    outItem: string;
    inTier: 1 | 2 | 3;
    outTier: 1 | 2 | 3;
    sorterTier: 1 | 2 | 3;
  }[] = [
    { yTopBelt: 123, topType: 'arc_smelter', botType: 'arc_smelter', inItem: 'iron_ore', outItem: 'iron_ingot', inTier: 1, outTier: 2, sorterTier: 1 },
    { yTopBelt: 137, topType: 'arc_smelter', botType: 'arc_smelter', inItem: 'copper_ore', outItem: 'copper_ingot', inTier: 1, outTier: 2, sorterTier: 2 },
    { yTopBelt: 151, topType: 'plane_smelter', botType: 'negentropy_smelter', inItem: 'silicon_ore', outItem: 'silicon_ingot', inTier: 2, outTier: 3, sorterTier: 3 },
  ];

  const smelterCols = [35, 39, 43, 47, 51];
  for (const blk of foundryBlocks) {
    const yInTop = blk.yTopBelt;
    const yOutMid = blk.yTopBelt + 6;
    const yInBot = blk.yTopBelt + 12;
    // 三条平行长传送带横贯西区，中央输出带直抵 x = 54 衔接高架跨桥坡道 x = 55！
    b.addBeltPath([{ x: 34, y: yInTop }, { x: 54, y: yInTop }], { tier: blk.inTier, items: [blk.inItem], quantityAt: () => 2 });
    b.addBeltPath([{ x: 34, y: yOutMid }, { x: 54, y: yOutMid }], { tier: blk.outTier, items: [blk.outItem], quantityAt: () => 2 });
    b.addBeltPath([{ x: 34, y: yInBot }, { x: 54, y: yInBot }], { tier: blk.inTier, items: [blk.inItem], quantityAt: () => 2 });

    for (const sx of smelterCols) {
      // 上排熔炉 (yInTop+2 .. yInTop+4)
      b.addBuilding(blk.topType, sx, yInTop + 2, { recipeId: blk.outItem });
      b.addSorter(sx, yInTop + 1, 'south', blk.inItem, blk.sorterTier);
      b.addSorter(sx + 2, yInTop + 1, 'south', blk.inItem, blk.sorterTier);
      b.addSorter(sx, yInTop + 5, 'south', blk.outItem, blk.sorterTier);
      b.addSorter(sx + 2, yInTop + 5, 'south', blk.outItem, blk.sorterTier);

      // 下排熔炉 (yInTop+8 .. yInTop+10)
      if (blk.botType) {
        b.addBuilding(blk.botType, sx, yInTop + 8, { recipeId: blk.outItem });
        b.addSorter(sx, yInTop + 7, 'north', blk.outItem, blk.sorterTier);
        b.addSorter(sx + 2, yInTop + 7, 'north', blk.outItem, blk.sorterTier);
        b.addSorter(sx, yInTop + 11, 'north', blk.inItem, blk.sorterTier);
        b.addSorter(sx + 2, yInTop + 11, 'north', blk.inItem, blk.sorterTier);
      }
    }
    // 每个熔炉区块配 2 座感应塔
    registerTower(b.addBuilding('tesla_tower', 38, yInTop + 3));
    registerTower(b.addBuilding('tesla_tower', 46, yInTop + 9));
  }

  // 西区南侧第 4 排高阶熔炉（y = 166..168，连接 y = 164 输出带与 y = 170 输入带）
  b.addBeltPath([{ x: 34, y: 164 }, { x: 54, y: 164 }], { tier: 3, items: ['titanium_ingot', 'steel'], quantityAt: () => 2 });
  b.addBeltPath([{ x: 34, y: 170 }, { x: 54, y: 170 }], { tier: 2, items: ['titanium_ore', 'iron_ingot'], quantityAt: () => 2 });
  for (const sx of smelterCols) {
    b.addBuilding(sx % 2 === 0 ? 'negentropy_smelter' : 'plane_smelter', sx, 166, { recipeId: 'titanium_ingot' });
    b.addSorter(sx, 165, 'north', 'titanium_ingot', 3);
    b.addSorter(sx + 2, 165, 'north', 'titanium_ingot', 3);
    b.addSorter(sx, 169, 'north', 'titanium_ore', 2);
    b.addSorter(sx + 2, 169, 'north', 'titanium_ore', 2);
  }

  // =========================================================================
  // 4. 远西石化炼油与风电岭（x = 25..33, y = 123..184）
  // =========================================================================
  b.addResourceCluster('crude_oil', [[26, 123], [27, 123], [26, 124], [30, 123], [31, 123]], 'decay');
  const oil1 = b.addBuilding('oil_extractor', 26, 123);
  const oil2 = b.addBuilding('oil_extractor', 30, 123);
  const ref1 = b.addBuilding('oil_refinery', 26, 128, { recipeId: 'refined_oil' });
  const ref2 = b.addBuilding('oil_refinery', 30, 128, { recipeId: 'refined_oil' });
  const ref3 = b.addBuilding('oil_refinery', 26, 133, { recipeId: 'hydrogen' });
  const ref4 = b.addBuilding('oil_refinery', 30, 133, { recipeId: 'hydrogen' });
  const tank1 = b.addBuilding('storage_tank', 26, 138);
  const tank2 = b.addBuilding('storage_tank', 30, 138);
  const frac1 = b.addBuilding('fractionator', 26, 143);
  const frac2 = b.addBuilding('fractionator', 30, 143);
  const colliderW = b.addBuilding('miniature_particle_collider', 26, 148, { recipeId: 'deuterium' });
  b.addPipeline(oil1, ref1, 'crude_oil');
  b.addPipeline(oil2, ref2, 'crude_oil');
  b.addPipeline(ref1, ref3, 'refined_oil');
  b.addPipeline(ref2, ref4, 'refined_oil');
  b.addPipeline(ref3, tank1, 'hydrogen');
  b.addPipeline(ref4, tank2, 'hydrogen');
  b.addPipeline(tank1, frac1, 'hydrogen');
  b.addPipeline(tank2, frac2, 'hydrogen');
  b.addPipeline(frac1, colliderW, 'deuterium');
  // 远西竖向石化产品传送带（x = 33, y = 126..153）
  b.addBeltPath([{ x: 33, y: 126 }, { x: 33, y: 153 }], {
    tier: 2,
    items: ['refined_oil', 'hydrogen', 'deuterium', 'plastic'],
    quantityAt: () => 2,
  });

  // 远西风电岭（20 座风力涡轮机，沿西坡整齐排布成天际线）
  for (let row = 0; row < 10; row++) {
    const wy = 156 + row * 3;
    b.addBuilding('wind_turbine', 25, wy);
    b.addBuilding('wind_turbine', 28, wy);
  }
  registerTower(b.addBuilding('wireless_power_tower', 31, 158));
  registerTower(b.addBuilding('wireless_power_tower', 31, 168));
  registerTower(b.addBuilding('wireless_power_tower', 31, 178));

  // =========================================================================
  // 5. 东区制造台与化工巨型阵列（x = 67..90, y = 123..163）：30 座精密制造/化工 + 120 台分拣器
  // =========================================================================
  const eastBlocks: {
    yTopBelt: number;
    topType: string;
    botType: string;
    inItem: string;
    outItem: string;
    inTier: 1 | 2 | 3;
    outTier: 1 | 2 | 3;
    sorterTier: 1 | 2 | 3;
  }[] = [
    { yTopBelt: 123, topType: 'assembling_machine_mk1', botType: 'assembling_machine_mk2', inItem: 'iron_ingot', outItem: 'gear', inTier: 1, outTier: 2, sorterTier: 1 },
    { yTopBelt: 137, topType: 'assembling_machine_mk3', botType: 'recomposing_assembler', inItem: 'magnetic_coil', outItem: 'circuit_board', inTier: 2, outTier: 3, sorterTier: 3 },
    { yTopBelt: 151, topType: 'chemical_plant', botType: 'quantum_chemical_plant', inItem: 'refined_oil', outItem: 'processor', inTier: 2, outTier: 3, sorterTier: 3 },
  ];

  const eastCols = [68, 72, 76, 80, 84];
  for (const blk of eastBlocks) {
    const yInTop = blk.yTopBelt;
    const yOutMid = blk.yTopBelt + 6;
    const yInBot = blk.yTopBelt + 12;
    b.addBeltPath([{ x: 67, y: yInTop }, { x: 88, y: yInTop }], { tier: blk.inTier, items: [blk.inItem], quantityAt: () => 2 });
    b.addBeltPath([{ x: 67, y: yOutMid }, { x: 88, y: yOutMid }], { tier: blk.outTier, items: [blk.outItem], quantityAt: () => 2 });
    b.addBeltPath([{ x: 67, y: yInBot }, { x: 88, y: yInBot }], { tier: blk.inTier, items: [blk.inItem], quantityAt: () => 2 });

    for (const ax of eastCols) {
      b.addBuilding(blk.topType, ax, yInTop + 2, { recipeId: blk.outItem });
      b.addSorter(ax, yInTop + 1, 'south', blk.inItem, blk.sorterTier);
      b.addSorter(ax + 2, yInTop + 1, 'south', blk.inItem, blk.sorterTier);
      b.addSorter(ax, yInTop + 5, 'south', blk.outItem, blk.sorterTier);
      b.addSorter(ax + 2, yInTop + 5, 'south', blk.outItem, blk.sorterTier);

      b.addBuilding(blk.botType, ax, yInTop + 8, { recipeId: blk.outItem });
      b.addSorter(ax, yInTop + 7, 'north', blk.outItem, blk.sorterTier);
      b.addSorter(ax + 2, yInTop + 7, 'north', blk.outItem, blk.sorterTier);
      b.addSorter(ax, yInTop + 11, 'north', blk.inItem, blk.sorterTier);
      b.addSorter(ax + 2, yInTop + 11, 'north', blk.inItem, blk.sorterTier);
    }
    registerTower(b.addBuilding('tesla_tower', 71, yInTop + 3));
    registerTower(b.addBuilding('tesla_tower', 79, yInTop + 9));
    registerTower(b.addBuilding('tesla_tower', 87, yInTop + 3));
  }

  // 东侧南北收集快线（x = 89, y = 123..163）+ 2 座喷涂机
  b.addBeltPath([{ x: 89, y: 123 }, { x: 89, y: 163 }], {
    tier: 3,
    items: ['gear', 'magnetic_coil', 'circuit_board', 'processor', 'quantum_chip'],
    quantityAt: () => 2,
  });

  // =========================================================================
  // 6. 东南矩阵研究站塔林（x = 67..92, y = 164..185）：24 座发光研究塔 + 4 条彩色矩阵快线
  // =========================================================================
  const labCols = [68, 72, 76, 80, 84, 88];
  const labRows: { yLab: number; yIn: number; yOut: number; type: 'matrix_lab' | 'self_evolution_lab'; matrix: string }[] = [
    { yIn: 164, yLab: 166, yOut: 170, type: 'matrix_lab', matrix: 'electromagnetic_matrix' },
    { yIn: 170, yLab: 172, yOut: 176, type: 'matrix_lab', matrix: 'energy_matrix' },
    { yIn: 176, yLab: 178, yOut: 182, type: 'self_evolution_lab', matrix: 'structure_matrix' },
  ];
  b.addBeltPath([{ x: 67, y: 164 }, { x: 91, y: 164 }], { tier: 3, items: ['electromagnetic_matrix', 'energy_matrix'], quantityAt: () => 2 });
  b.addBeltPath([{ x: 67, y: 170 }, { x: 91, y: 170 }], { tier: 3, items: ['energy_matrix', 'structure_matrix'], quantityAt: () => 2 });
  b.addBeltPath([{ x: 67, y: 176 }, { x: 91, y: 176 }], { tier: 3, items: ['structure_matrix', 'information_matrix'], quantityAt: () => 2 });
  b.addBeltPath([{ x: 67, y: 182 }, { x: 91, y: 182 }], { tier: 3, items: ['gravity_matrix', 'universe_matrix'], quantityAt: () => 2 });

  for (const r of labRows) {
    for (const lx of labCols) {
      b.addBuilding(r.type, lx, r.yLab, { researchMode: true });
      b.addSorter(lx + 1, r.yIn + 1, 'south', r.matrix, 3);
      b.addSorter(lx + 1, r.yOut - 1, 'south', r.matrix, 3);
    }
  }
  registerTower(b.addBuilding('satellite_substation', 92, 167));
  registerTower(b.addBuilding('satellite_substation', 92, 174));

  // =========================================================================
  // 7. 西南能源发电场与配电天际线（x = 34..53, y = 172..186）
  // =========================================================================
  // 5 座火力发电厂 + 2 座微型聚变站 + 1 座人造恒星 + 12 座太阳能板 + 10 座蓄电器 + 2 座卫星配电站
  for (let i = 0; i < 5; i++) {
    b.addBuilding('thermal_power_plant', 34 + i * 4, 172);
  }
  b.addBuilding('mini_fusion_power_plant', 34, 176);
  b.addBuilding('mini_fusion_power_plant', 38, 176);
  b.addBuilding('artificial_star', 42, 176);
  b.addBuilding('geothermal_power_station', 48, 176);
  // 光伏阵列 + 蓄电器阵列（位于人造恒星 5×5 占地 y=176..180 之下）
  for (let i = 0; i < 4; i++) {
    b.addBuilding('solar_panel', 34 + i * 3, 181);
    b.addBuilding('solar_panel', 34 + i * 3, 184);
  }
  for (let i = 0; i < 4; i++) {
    b.addBuilding(i % 2 === 0 ? 'accumulator_full' : 'accumulator', 46 + i * 2, 181);
    b.addBuilding(i % 2 === 1 ? 'accumulator_full' : 'accumulator', 46 + i * 2, 184);
  }
  registerTower(b.addBuilding('satellite_substation', 51, 176));
  registerTower(b.addBuilding('wireless_power_tower', 33, 174));
  registerTower(b.addBuilding('wireless_power_tower', 33, 182));

  // =========================================================================
  // 8. 物流枢纽（PLS / ILS 塔群 + 储物仓 + 在飞无人机航廊）与外围防御
  // =========================================================================
  const stations: Building[] = [];
  // 南端主总线出口：双座星际物流运输站 (ILS 5×5) 对峙成门户！
  const ilsSouthW = b.addBuilding('interstellar_logistics_station', 55, 178);
  const ilsSouthE = b.addBuilding('interstellar_logistics_station', 61, 178);
  stations.push(ilsSouthW, ilsSouthE);

  // 东翼与北翼行星内/星际物流站 (PLS/ILS 5×5)
  const plsEastN = b.addBuilding('planetary_logistics_station', 91, 126);
  const ilsEastM = b.addBuilding('interstellar_logistics_station', 91, 138);
  const plsEastS = b.addBuilding('planetary_logistics_station', 91, 150);
  const plsNorthE = b.addBuilding('planetary_logistics_station', 90, 114);
  stations.push(plsEastN, ilsEastM, plsEastS, plsNorthE);

  // 仓储与物流配送器（附挂在储物仓顶面）
  const distributors: Building[] = [];
  const depotCoords: [number, number, 'depot_mk1' | 'depot_mk2', boolean][] = [
    [91, 132, 'depot_mk2', true],
    [91, 144, 'depot_mk2', true],
    [91, 156, 'depot_mk2', true],
    [94, 132, 'depot_mk1', false],
    [94, 144, 'depot_mk1', false],
    [94, 156, 'depot_mk1', false],
    [68, 184, 'depot_mk2', true],
    [72, 184, 'depot_mk1', false],
    [76, 184, 'depot_mk2', false],
    [80, 184, 'depot_mk1', false],
    [84, 184, 'depot_mk2', false],
    [88, 184, 'depot_mk1', false],
  ];
  for (const [dx, dy, kind, withDist] of depotCoords) {
    const dep = b.addBuilding(kind, dx, dy);
    if (withDist) {
      distributors.push(b.addBuilding('logistics_distributor', dx, dy, { hostBuildingId: dep.id }));
    }
  }

  // 20 架在飞物流运输机（logistics_drones）在 6 座 PLS/ILS 塔之间构成纵横空域航廊！
  const droneRoutes: [Building, Building, number][] = [
    [ilsSouthW, plsEastN, 0.18], [ilsSouthW, plsEastN, 0.56], [ilsSouthW, plsEastN, 0.84],
    [ilsSouthE, ilsEastM, 0.25], [ilsSouthE, ilsEastM, 0.68],
    [ilsSouthE, plsEastS, 0.34], [ilsSouthE, plsEastS, 0.78],
    [plsEastN, ilsSouthW, 0.42], [ilsEastM, ilsSouthW, 0.62],
    [plsEastS, ilsSouthE, 0.48], [plsNorthE, ilsSouthE, 0.30], [plsNorthE, ilsSouthW, 0.72],
    [ilsSouthW, plsNorthE, 0.52], [plsEastN, plsEastS, 0.38], [plsEastS, plsNorthE, 0.65],
    [ilsEastM, plsNorthE, 0.44], [ilsSouthW, ilsSouthE, 0.50], [plsEastN, ilsEastM, 0.55],
    [ilsSouthE, plsNorthE, 0.15], [plsEastS, plsEastN, 0.82],
  ];
  for (const [from, to, progress] of droneRoutes) {
    b.addDrone(from, to, progress);
  }

  // 10 架在飞小型物流配送无人机（logistics_bots）盘旋于储物仓与制造/研究区之间
  const botFlights: [{ x: number; y: number }, { x: number; y: number }, string][] = [
    [{ x: 91, y: 132 }, { x: 78, y: 130 }, 'gear'],
    [{ x: 91, y: 144 }, { x: 80, y: 142 }, 'circuit_board'],
    [{ x: 91, y: 156 }, { x: 76, y: 156 }, 'processor'],
    [{ x: 68, y: 184 }, { x: 74, y: 172 }, 'electromagnetic_matrix'],
    [{ x: 68, y: 184 }, { x: 82, y: 174 }, 'structure_matrix'],
    [{ x: 91, y: 132 }, { x: 60, y: 138 }, 'iron_ingot'],
    [{ x: 91, y: 144 }, { x: 62, y: 152 }, 'magnetic_coil'],
    [{ x: 91, y: 156 }, { x: 58, y: 162 }, 'titanium_ingot'],
    [{ x: 68, y: 184 }, { x: 52, y: 174 }, 'energy_matrix'],
    [{ x: 91, y: 132 }, { x: 84, y: 148 }, 'quantum_chip'],
  ];
  botFlights.forEach(([pos, target, item], idx) => {
    const dist = distributors[idx % distributors.length];
    b.addLogisticsBot(dist.id, pos, target, item);
  });

  // 指挥基站 + 巨型地标建筑（电磁轨道弹射器/射线接收站/垂直发射井/行星护盾/战车厂/机场）+ 外围炮塔与双环物流高速
  const bab = b.addBuilding('battlefield_analysis_base', 25, 117);
  b.addBuilding('em_rail_ejector', 19, 123);
  b.addBuilding('ray_receiver', 19, 130);
  b.addBuilding('vertical_launching_silo', 19, 137);
  b.addBuilding('planetary_shield_generator', 19, 144);
  b.addBuilding('vehicle_factory', 19, 151);
  b.addBuilding('airfield', 19, 158);
  b.addBuilding('energy_exchanger', 20, 165);
  b.addBuilding('energy_exchanger', 20, 169);

  // 外围风电扩建岭（西缘 x=20..23 + 北缘 y=109..112，增配 20 座风机 + 12 座光伏 + 10 座蓄电）
  for (let row = 0; row < 5; row++) {
    b.addBuilding('wind_turbine', 20, 173 + row * 3);
    b.addBuilding('wind_turbine', 22, 173 + row * 3);
  }
  for (let i = 0; i < 6; i++) {
    b.addBuilding('wind_turbine', 30 + i * 4, 110);
    b.addBuilding('solar_panel', 56 + i * 4, 109);
  }
  // 南翼大规模光伏与蓄电扩展带（y = 188..191）
  for (let i = 0; i < 8; i++) {
    b.addBuilding('solar_panel', 26 + i * 3, 188);
  }
  for (let i = 0; i < 8; i++) {
    b.addBuilding(i % 2 === 0 ? 'accumulator_full' : 'accumulator', 70 + i * 3, 188);
  }
  // 东翼高阶精炼/制造扩展带（x = 99..101）：补齐 10 座生产/研究/储物设施 + 兵营 + 炮塔防线
  const eastAnnexTypes = [
    'plane_smelter', 'negentropy_smelter', 'assembling_machine_mk3', 'recomposing_assembler',
    'quantum_chemical_plant', 'matrix_lab', 'self_evolution_lab', 'depot_mk2', 'supply_station', 'assembling_machine_mk2',
  ] as const;
  eastAnnexTypes.forEach((type, idx) => {
    const ay = 118 + idx * 6;
    b.addBuilding(type, 99, ay);
    b.addSorter(98, ay + 1, 'east', idx % 2 === 0 ? 'titanium_ingot' : 'circuit_board', 3);
    b.addSorter(98, ay + 2, 'west', idx % 2 === 0 ? 'processor' : 'electromagnetic_matrix', 3);
  });
  b.addBuilding('barracks', 99, 178);

  // 东翼双车道高速环线（x = 97 承载南北快线喂给东翼扩展带，x = 103 承载外环回流）
  b.addBeltPath([{ x: 97, y: 116 }, { x: 97, y: 180 }], {
    tier: 3,
    items: ['titanium_ingot', 'circuit_board', 'processor', 'electromagnetic_matrix'],
    quantityAt: (i) => (i % 2 === 0 ? 2 : 1),
  });
  // 西翼与南北外环高速物流动脉（+320 格传送带，远景形成恢弘的工厂外廓环路）
  b.addBeltPath([{ x: 24, y: 122 }, { x: 24, y: 186 }], {
    tier: 2,
    items: ['iron_ingot', 'copper_ingot', 'steel', 'coal'],
    quantityAt: (i) => (i % 2 === 0 ? 2 : 1),
  });
  b.addBeltPath([{ x: 25, y: 113 }, { x: 97, y: 113 }], {
    tier: 3,
    items: ['iron_ore', 'copper_ore', 'silicon_ore', 'titanium_ore'],
    quantityAt: (i) => (i % 2 === 0 ? 2 : 1),
  });
  b.addBeltPath([{ x: 25, y: 187 }, { x: 96, y: 187 }], {
    tier: 3,
    items: ['electromagnetic_matrix', 'energy_matrix', 'structure_matrix', 'information_matrix', 'processor'],
    quantityAt: (i) => (i % 2 === 0 ? 2 : 1),
  });
  // 北翼二次集矿快线（y = 112）+ 南翼双线快道（y = 192）
  b.addBeltPath([{ x: 28, y: 108 }, { x: 95, y: 108 }], {
    tier: 2,
    items: ['gear', 'magnetic_coil', 'circuit_board'],
    quantityAt: () => 1,
  });
  b.addBeltPath([{ x: 26, y: 192 }, { x: 96, y: 192 }], {
    tier: 3,
    items: ['titanium_alloy', 'super_magnetic_ring', 'gravity_matrix', 'universe_matrix'],
    quantityAt: () => 1,
  });

  const turretTypes = ['gauss_turret', 'laser_turret', 'missile_turret', 'plasma_turret', 'sr_plasma_turret', 'anti_air_turret'] as const;
  const turretSpots: [number, number][] = [
    [25, 114], [28, 114], [89, 110], [93, 110],
    [103, 120], [103, 128], [103, 136], [103, 144], [103, 152], [103, 160], [103, 168], [103, 176],
    [54, 184], [58, 184], [62, 184], [66, 184],
  ];
  turretSpots.forEach(([tx, ty], i) => {
    b.addBuilding(turretTypes[i % turretTypes.length], tx, ty);
  });
  // 北缘宏大风电地平线阵（y = 106..107，24 座风力涡轮机沿北脊列阵，位于 y=108 外环带之北）
  for (let i = 0; i < 24; i++) {
    b.addBuilding('wind_turbine', 26 + i * 3, 106);
  }
  // 东缘炮塔间隙增配 8 座蓄电器 + 8 座电塔 + 南缘 6 座信号塔，强化天际线密度
  for (let i = 0; i < 8; i++) {
    const ey = 123 + i * 8;
    b.addBuilding(i % 2 === 0 ? 'accumulator_full' : 'accumulator', 103, ey);
    registerTower(b.addBuilding(i % 2 === 0 ? 'tesla_tower' : 'wireless_power_tower', 103, ey + 3));
  }
  for (const sx of [28, 34, 46, 58, 66, 82]) {
    b.addBuilding('signal_tower', sx, 191);
  }

  for (const [tx, ty, kind] of [
    [98, 115, 'tesla_tower'], [98, 122, 'tesla_tower'], [98, 134, 'tesla_tower'], [98, 146, 'tesla_tower'],
    [98, 158, 'tesla_tower'], [98, 170, 'tesla_tower'], [98, 182, 'wireless_power_tower'],
    [23, 129, 'wireless_power_tower'], [23, 143, 'wireless_power_tower'], [23, 157, 'tesla_tower'], [23, 168, 'tesla_tower'],
    [60, 184, 'wireless_power_tower'],
    [40, 191, 'tesla_tower'], [52, 191, 'wireless_power_tower'], [76, 191, 'tesla_tower'], [88, 191, 'wireless_power_tower'],
    [36, 109, 'tesla_tower'], [52, 109, 'wireless_power_tower'], [67, 110, 'tesla_tower'], [82, 109, 'wireless_power_tower'],
  ] as const) {
    registerTower(b.addBuilding(kind, tx, ty));
  }

  // 主总线南端巡检机甲与运输机器人
  b.addUnit('mecha', 59, 177, 'p1', 'Architect');
  b.addUnit('executor', 63, 177);
  b.addUnit('transport_robot', 56, 176);
  b.addUnit('transport_robot', 65, 176);

  // =========================================================================
  // 9. 全厂高压电网拓扑（最近邻网格连线，~170+ 条权威 power_links）
  // =========================================================================
  const linked = new Set<string>();
  const linkOnce = (u: Building, v: Building) => {
    if (u.id === v.id) return;
    const key = u.id < v.id ? `${u.id}|${v.id}` : `${v.id}|${u.id}`;
    if (linked.has(key)) return;
    linked.add(key);
    b.addPowerLink(u, v);
  };

  // 电塔骨干网：每座塔连向最近 3 座邻塔（距离 ≤ 18 格）
  for (const tower of powerTowers) {
    const neighbors = powerTowers
      .filter((other) => other.id !== tower.id)
      .map((other) => ({
        other,
        dist: Math.hypot(other.position.x - tower.position.x, other.position.y - tower.position.y),
      }))
      .filter((item) => item.dist <= 18)
      .sort((a, c) => a.dist - c.dist)
      .slice(0, 3);
    for (const { other } of neighbors) linkOnce(tower, other);
  }

  // 每座大型地标（物流站 / 发电厂 / 研究站代表 / 指挥基站）连向最近电塔，形成壮阔电网蛛网
  const landmarkTypes = new Set([
    'planetary_logistics_station',
    'interstellar_logistics_station',
    'thermal_power_plant',
    'mini_fusion_power_plant',
    'artificial_star',
    'wind_turbine',
    'solar_panel',
    'oil_refinery',
    'miniature_particle_collider',
    'self_evolution_lab',
    'battlefield_analysis_base',
  ]);
  for (const building of Object.values(b.buildings)) {
    if (!landmarkTypes.has(building.type)) continue;
    let nearest: Building | undefined;
    let bestDist = Infinity;
    for (const tower of powerTowers) {
      const d = Math.hypot(tower.position.x - building.position.x, tower.position.y - building.position.y);
      if (d < bestDist) {
        bestDist = d;
        nearest = tower;
      }
    }
    if (nearest && bestDist <= 16) linkOnce(building, nearest);
  }
  // 额外直连指挥基站至北翼无线塔
  linkOnce(bab, powerTowers[0]);
  // 物流站之间也做电力骨干连接
  for (let i = 0; i + 1 < stations.length; i++) {
    const d = Math.hypot(
      stations[i + 1].position.x - stations[i].position.x,
      stations[i + 1].position.y - stations[i].position.y,
    );
    if (d <= 22) linkOnce(stations[i], stations[i + 1]);
  }

  return { fixture: b.build(), stats: b.stats() };
}

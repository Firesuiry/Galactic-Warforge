import type { Fixture } from '@/stories/fixtures/FixtureStage';
import { FactoryFixtureBuilder, type FixtureStats } from '@/stories/fixtures/factory-fixture-builder';

/**
 * 单体建筑英雄展示夹具（Round 2 Group A `01`–`10`）：
 * 将全套核心工业/电力/物流/防御建筑按 10 个独立展台成排陈列于明亮可建工业坪，
 * 每个展台均配备真实的运行态配方、连通的传送带货流、分拣器、电力连线与在飞无人机，
 * 用于高倍率特写对比 Round 2 前后各个单体模型的轮廓、PBR 材质与机械动效。
 */
export const HERO_BAY_CENTERS = {
  miners: { x: 29, y: 129 },
  smelters: { x: 47, y: 129 },
  assemblers: { x: 67, y: 129 },
  matrixLabs: { x: 87, y: 129 },
  powerGen: { x: 108, y: 129 },
  powerGrid: { x: 29, y: 151 },
  logisticsStations: { x: 51, y: 151 },
  beltsSorters: { x: 73, y: 151 },
  chemRefinery: { x: 94, y: 151 },
  defenseMecha: { x: 112, y: 151 },
} as const;

export function buildHeroGalleryFixture(): { fixture: Fixture; stats: FixtureStats } {
  const b = new FactoryFixtureBuilder({ x: 18, y: 118, width: 108, height: 48 });

  // ── 01: HeroMiners (x: 22..36, y: 124..134) ──
  b.addResourceCluster('iron_ore', [[23, 127], [24, 127], [25, 127], [23, 128], [24, 128], [25, 128], [24, 129]]);
  b.addResourceCluster('copper_ore', [[28, 127], [29, 127], [30, 127], [28, 128], [29, 128], [30, 128], [29, 129]]);
  b.addResourceCluster('silicon_ore', [[33, 127], [34, 127], [35, 127], [33, 128], [34, 128], [35, 128], [34, 129]]);
  b.addResourceCluster('crude_oil', [[29, 132], [30, 132], [29, 133]], 'decay');

  const m1 = b.addBuilding('mining_machine', 23, 127);
  const m2 = b.addBuilding('advanced_mining_machine', 28, 127);
  const m3 = b.addBuilding('mining_machine', 33, 127);
  const oil = b.addBuilding('oil_extractor', 28, 132);
  // 矿机输出传送带 + 分拣器
  b.addBeltPath([{ x: 22, y: 131 }, { x: 36, y: 131 }], { tier: 2, items: ['iron_ore', 'copper_ore', 'silicon_ore'], quantityAt: () => 2 });
  b.addSorter(24, 130, 'south', 'iron_ore', 2);
  b.addSorter(29, 130, 'south', 'copper_ore', 3);
  b.addSorter(34, 130, 'south', 'silicon_ore', 2);

  // ── 02: HeroSmelters (x: 41..54, y: 124..134) ──
  const s1 = b.addBuilding('arc_smelter', 42, 128, { recipeId: 'iron_ingot' });
  const s2 = b.addBuilding('plane_smelter', 46, 128, { recipeId: 'copper_ingot' });
  const s3 = b.addBuilding('negentropy_smelter', 50, 128, { recipeId: 'titanium_ingot' });
  // 上侧原矿输入带，下侧金属锭输出带，每座熔炉进出各一台分拣器
  b.addBeltPath([{ x: 41, y: 126 }, { x: 54, y: 126 }], { tier: 1, items: ['iron_ore', 'copper_ore', 'titanium_ore'], quantityAt: () => 2 });
  b.addBeltPath([{ x: 41, y: 132 }, { x: 54, y: 132 }], { tier: 2, items: ['iron_ingot', 'copper_ingot', 'titanium_ingot'], quantityAt: () => 2 });
  b.addSorter(43, 127, 'south', 'iron_ore', 1);
  b.addSorter(47, 127, 'south', 'copper_ore', 2);
  b.addSorter(51, 127, 'south', 'titanium_ore', 3);
  b.addSorter(43, 131, 'south', 'iron_ingot', 1);
  b.addSorter(47, 131, 'south', 'copper_ingot', 2);
  b.addSorter(51, 131, 'south', 'titanium_ingot', 3);

  // ── 03: HeroAssemblers (x: 60..75, y: 124..134) ──
  const a1 = b.addBuilding('assembling_machine_mk1', 60, 128, { recipeId: 'gear' });
  const a2 = b.addBuilding('assembling_machine_mk2', 64, 128, { recipeId: 'magnetic_coil' });
  const a3 = b.addBuilding('assembling_machine_mk3', 68, 128, { recipeId: 'circuit_board' });
  const a4 = b.addBuilding('recomposing_assembler', 72, 128, { recipeId: 'processor' });
  b.addBeltPath([{ x: 59, y: 126 }, { x: 76, y: 126 }], { tier: 2, items: ['iron_ingot', 'copper_ingot', 'magnet'], quantityAt: () => 2 });
  b.addBeltPath([{ x: 59, y: 132 }, { x: 76, y: 132 }], { tier: 3, items: ['gear', 'magnetic_coil', 'circuit_board', 'processor'], quantityAt: () => 2 });
  for (const [sx, inItem, outItem, tier] of [
    [61, 'iron_ingot', 'gear', 1],
    [65, 'copper_ingot', 'magnetic_coil', 2],
    [69, 'magnet', 'circuit_board', 3],
    [73, 'circuit_board', 'processor', 3],
  ] as const) {
    b.addSorter(sx, 127, 'south', inItem, tier);
    b.addSorter(sx, 131, 'south', outItem, tier);
  }

  // ── 04: HeroMatrixLabs (x: 81..94, y: 124..134) ──
  const l1 = b.addBuilding('matrix_lab', 82, 127, { researchMode: true });
  const l2 = b.addBuilding('matrix_lab', 86, 127, { researchMode: true });
  const l3 = b.addBuilding('self_evolution_lab', 90, 127, { researchMode: true });
  const l4 = b.addBuilding('matrix_lab', 86, 131, { researchMode: false, recipeId: 'electromagnetic_matrix' });
  b.addBeltPath([{ x: 81, y: 125 }, { x: 94, y: 125 }], {
    tier: 3,
    items: ['electromagnetic_matrix', 'energy_matrix', 'structure_matrix', 'information_matrix'],
    quantityAt: () => 2,
  });
  b.addBeltPath([{ x: 81, y: 135 }, { x: 94, y: 135 }], {
    tier: 3,
    items: ['gravity_matrix', 'universe_matrix', 'electromagnetic_matrix', 'structure_matrix'],
    quantityAt: () => 2,
  });
  b.addSorter(83, 126, 'south', 'electromagnetic_matrix', 3);
  b.addSorter(87, 126, 'south', 'energy_matrix', 3);
  b.addSorter(91, 126, 'south', 'structure_matrix', 3);
  b.addSorter(87, 134, 'south', 'electromagnetic_matrix', 3);

  // ── 05: HeroPowerGen (x: 100..118, y: 123..136) ──
  const w1 = b.addBuilding('wind_turbine', 101, 126);
  const w2 = b.addBuilding('wind_turbine', 101, 130);
  const th1 = b.addBuilding('thermal_power_plant', 104, 125);
  const sol1 = b.addBuilding('solar_panel', 104, 129);
  const sol2 = b.addBuilding('solar_panel', 104, 133);
  const fus = b.addBuilding('mini_fusion_power_plant', 108, 125);
  const star = b.addBuilding('artificial_star', 112, 126);
  const geo = b.addBuilding('geothermal_power_station', 108, 130);
  // 燃料带喂给火电与聚变站
  b.addBeltPath([{ x: 103, y: 123 }, { x: 114, y: 123 }], { tier: 2, items: ['coal', 'energetic_graphite', 'deuterium_fuel_rod'], quantityAt: () => 2 });
  b.addSorter(105, 124, 'south', 'coal', 2);
  b.addSorter(109, 124, 'south', 'deuterium_fuel_rod', 3);

  // ── 06: HeroPowerGrid (x: 22..36, y: 146..156) ──
  const t1 = b.addBuilding('tesla_tower', 24, 149);
  const t2 = b.addBuilding('tesla_tower', 27, 153);
  const wp1 = b.addBuilding('wireless_power_tower', 29, 149);
  const sub1 = b.addBuilding('satellite_substation', 32, 148);
  const acc1 = b.addBuilding('accumulator', 24, 152);
  const acc2 = b.addBuilding('accumulator_full', 29, 153);
  const exch = b.addBuilding('energy_exchanger', 33, 152);
  b.addPowerLink(t1, wp1);
  b.addPowerLink(t1, t2);
  b.addPowerLink(t1, acc1);
  b.addPowerLink(wp1, sub1);
  b.addPowerLink(wp1, acc2);
  b.addPowerLink(t2, acc2);
  b.addPowerLink(sub1, exch);
  b.addPowerLink(acc2, exch);

  // ── 07: HeroLogisticsStations (x: 43..60, y: 145..158) ──
  const pls = b.addBuilding('planetary_logistics_station', 44, 148);
  const ils = b.addBuilding('interstellar_logistics_station', 52, 148);
  const dep1 = b.addBuilding('depot_mk1', 45, 155);
  const dep2 = b.addBuilding('depot_mk2', 50, 155);
  const dist = b.addBuilding('logistics_distributor', 50, 155, { hostBuildingId: dep2.id });
  // 连接 PLS/ILS 与仓储的传送带
  b.addBeltPath([{ x: 43, y: 154 }, { x: 58, y: 154 }], { tier: 3, items: ['titanium_alloy', 'processor', 'electromagnetic_turbine'], quantityAt: () => 2 });
  b.addBeltPath([{ x: 46, y: 146 }, { x: 55, y: 146 }], { tier: 2, items: ['iron_ingot', 'copper_ingot', 'circuit_board'], quantityAt: () => 2 });
  b.addSorter(46, 153, 'south', 'titanium_alloy', 3);
  b.addSorter(54, 153, 'south', 'processor', 3);
  b.addDrone(pls, ils, 0.32);
  b.addDrone(ils, pls, 0.68);
  b.addLogisticsBot(dist.id, { x: 51, y: 155 }, { x: 46, y: 150 }, 'circuit_board');
  b.addLogisticsBot(dist.id, { x: 48, y: 153 }, { x: 54, y: 150 }, 'processor');

  // ── 08: HeroBeltsSorters (x: 65..81, y: 145..158) ──
  // 三条平行不同档位传送带（直段 + 弯道 + 分流器 + 集装机 + 喷涂机 + 监测器）+ 高架 1 层立交桥 + Mk1/2/3/集装分拣器
  b.addBeltPath([{ x: 66, y: 148 }, { x: 80, y: 148 }], { tier: 1, items: ['iron_ore', 'iron_ingot', 'gear'], quantityAt: () => 2 });
  b.addBeltPath([{ x: 66, y: 150 }, { x: 71, y: 150 }], { tier: 2, items: ['copper_ingot', 'magnetic_coil'], quantityAt: () => 2, endOutput: 'east' });
  b.addSplitter(72, 150, ['west'], ['east', 'south']);
  b.addBeltPath([{ x: 73, y: 150 }, { x: 75, y: 150 }], { tier: 2, items: ['copper_ingot', 'magnetic_coil'], quantityAt: () => 2, startInput: 'west', endOutput: 'east' });
  b.addPiler(76, 150, 'west', 'east', 'magnetic_coil');
  b.addBeltPath([{ x: 77, y: 150 }, { x: 80, y: 150 }], { tier: 2, items: ['magnetic_coil', 'circuit_board'], quantityAt: () => 2, startInput: 'west' });
  b.addBeltPath([{ x: 66, y: 152 }, { x: 80, y: 152 }], {
    tier: 3,
    items: ['electromagnetic_matrix', 'energy_matrix', 'structure_matrix', 'information_matrix'],
    quantityAt: () => 2,
  });
  // 南向立交高架桥（穿过 y=148/150/152 三条主带，y=154..155 落坡）
  b.addBeltPath(
    [
      { x: 70, y: 145, elevation: 0 },
      { x: 70, y: 146, elevation: 0 },
      { x: 70, y: 147, elevation: 1 },
      { x: 70, y: 153, elevation: 1 },
      { x: 70, y: 154, elevation: 0 },
      { x: 70, y: 155, elevation: 0 },
    ],
    { tier: 3, items: ['processor', 'quantum_chip', 'deuterium_fuel_rod'], quantityAt: () => 2 },
  );
  // 弯道 + 集装/分拣器阵列
  b.addBeltPath(
    [{ x: 66, y: 154 }, { x: 68, y: 154 }, { x: 68, y: 157 }, { x: 80, y: 157 }],
    { tier: 2, items: ['silicon_ingot', 'titanium_ingot', 'diamond'], quantityAt: () => 2 },
  );
  b.addBuilding('traffic_monitor', 79, 154);
  b.addBuilding('spray_coater', 74, 153);
  // Mk1 / Mk2 / Mk3 / pile 分拣器在两条主带之间搬运
  b.addSorter(67, 149, 'south', 'iron_ingot', 1);
  b.addSorter(74, 149, 'south', 'gear', 2);
  b.addSorter(78, 149, 'south', 'iron_ingot', 3);
  b.addSorter(67, 151, 'south', 'magnetic_coil', 2);
  b.addSorter(74, 151, 'south', 'circuit_board', 3);
  b.addSorter(78, 151, 'south', 'circuit_board', 'pile');

  // ── 09: HeroChemRefinery (x: 86..103, y: 145..158) ──
  const ref1 = b.addBuilding('oil_refinery', 87, 147, { recipeId: 'refined_oil' });
  const chem1 = b.addBuilding('chemical_plant', 91, 147, { recipeId: 'plastic' });
  const chem2 = b.addBuilding('quantum_chemical_plant', 95, 147, { recipeId: 'graphene' });
  const tank1 = b.addBuilding('storage_tank', 87, 152);
  const frac = b.addBuilding('fractionator', 91, 152);
  const collider = b.addBuilding('miniature_particle_collider', 96, 151, { recipeId: 'deuterium' });
  b.addPipeline(ref1, tank1, 'refined_oil');
  b.addPipeline(tank1, frac, 'hydrogen');
  b.addBeltPath([{ x: 86, y: 151 }, { x: 95, y: 151 }], { tier: 2, items: ['hydrogen', 'deuterium', 'plastic', 'graphene'], quantityAt: () => 2 });
  b.addSorter(88, 150, 'south', 'refined_oil', 2);
  b.addSorter(92, 150, 'south', 'plastic', 2);
  b.addSorter(96, 150, 'south', 'graphene', 3);

  // ── 10: HeroDefenseMecha (x: 105..122, y: 145..158) ──
  const bab = b.addBuilding('battlefield_analysis_base', 109, 147);
  b.addBuilding('gauss_turret', 106, 153);
  b.addBuilding('laser_turret', 109, 153);
  b.addBuilding('missile_turret', 112, 153);
  b.addBuilding('plasma_turret', 115, 153);
  b.addBuilding('sr_plasma_turret', 118, 153);
  b.addBuilding('anti_air_turret', 115, 148);
  b.addBuilding('supply_station', 118, 148);
  // 英雄机甲 + 执行者 + 士兵小队
  b.addUnit('mecha', 112, 156, 'p1', 'Commander');
  b.addUnit('executor', 115, 156);
  b.addUnit('soldier', 108, 156);
  b.addUnit('soldier', 110, 156);
  b.addUnit('transport_robot', 117, 156);

  // 跨展台主干电网（让每个展台都有电塔连线贯穿背景）
  const spineTowers = [
    b.addBuilding('tesla_tower', 38, 129),
    b.addBuilding('tesla_tower', 56, 129),
    b.addBuilding('tesla_tower', 78, 129),
    b.addBuilding('tesla_tower', 97, 129),
    b.addBuilding('wireless_power_tower', 39, 151),
    b.addBuilding('wireless_power_tower', 62, 151),
    b.addBuilding('wireless_power_tower', 83, 151),
    b.addBuilding('tesla_tower', 104, 151),
  ];
  for (let i = 0; i < 3; i++) b.addPowerLink(spineTowers[i], spineTowers[i + 1]);
  for (let i = 4; i < 7; i++) b.addPowerLink(spineTowers[i], spineTowers[i + 1]);
  b.addPowerLink(spineTowers[0], spineTowers[4]);
  b.addPowerLink(spineTowers[1], spineTowers[5]);
  b.addPowerLink(spineTowers[2], spineTowers[6]);
  b.addPowerLink(spineTowers[3], spineTowers[7]);
  b.addPowerLink(m1, spineTowers[0]);
  b.addPowerLink(m2, spineTowers[0]);
  b.addPowerLink(m3, spineTowers[0]);
  b.addPowerLink(oil, spineTowers[0]);
  b.addPowerLink(s1, spineTowers[0]);
  b.addPowerLink(s2, spineTowers[1]);
  b.addPowerLink(s3, spineTowers[1]);
  b.addPowerLink(a1, spineTowers[1]);
  b.addPowerLink(a2, spineTowers[1]);
  b.addPowerLink(a3, spineTowers[2]);
  b.addPowerLink(a4, spineTowers[2]);
  b.addPowerLink(l1, spineTowers[2]);
  b.addPowerLink(l2, spineTowers[2]);
  b.addPowerLink(l3, spineTowers[3]);
  b.addPowerLink(l4, spineTowers[3]);
  b.addPowerLink(w1, spineTowers[3]);
  b.addPowerLink(w2, spineTowers[3]);
  b.addPowerLink(th1, spineTowers[3]);
  b.addPowerLink(sol1, spineTowers[3]);
  b.addPowerLink(sol2, spineTowers[3]);
  b.addPowerLink(fus, spineTowers[3]);
  b.addPowerLink(star, spineTowers[3]);
  b.addPowerLink(geo, spineTowers[3]);
  b.addPowerLink(pls, spineTowers[4]);
  b.addPowerLink(ils, spineTowers[5]);
  b.addPowerLink(dep1, spineTowers[4]);
  b.addPowerLink(dep2, spineTowers[5]);
  b.addPowerLink(ref1, spineTowers[6]);
  b.addPowerLink(chem1, spineTowers[6]);
  b.addPowerLink(chem2, spineTowers[6]);
  b.addPowerLink(collider, spineTowers[7]);
  b.addPowerLink(bab, spineTowers[7]);

  return { fixture: b.build(), stats: b.stats() };
}

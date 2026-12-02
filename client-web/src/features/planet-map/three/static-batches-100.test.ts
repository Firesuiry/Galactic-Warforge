import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { IndustrialModels } from './industrial-models';
import { StaticBatches, type StaticBatchEntry } from './static-batches';

/**
 * 边界用例（plan §边界用例）：同类建筑 100 栋，静态批次数与单栋同量级
 * （同类共享几何/材质，不随实例数增长）。
 */
describe('100 identical buildings keep a constant static batch count', () => {
  const count = (entries: StaticBatchEntry[]) => {
    const batches = new StaticBatches();
    batches.refresh(entries);
    const stats = batches.stats;
    batches.dispose();
    return stats;
  };

  it('one building and one hundred buildings produce the same batch count', () => {
    const models = new IndustrialModels();
    const layer = new THREE.Group();
    const build = (n: number) => Array.from({ length: n }, (_, index) => {
      const root = models.building('arc_smelter', 1, 1, true);
      root.position.set(index * 2, 0, 0);
      layer.add(root);
      return { root, layer, tile: { x: index, y: 0 } };
    });
    const one = count(build(1));
    const hundred = count(build(100));
    expect(hundred.batches).toBe(one.batches);
    expect(hundred.instances).toBe(one.instances * 100);
    // 每栋的静态网格全部进了实例批（没有留在场景里逐栋绘制）。
    expect(hundred.sourceMeshes).toBe(one.sourceMeshes * 100);
    models.dispose();
  });

  it('mixed building types stay within a small constant number of batches', () => {
    const models = new IndustrialModels();
    const layer = new THREE.Group();
    const types = ['headquarters', 'arc_smelter', 'mining_machine', 'wind_turbine'];
    const entries = Array.from({ length: 100 }, (_, index) => {
      const root = models.building(types[index % types.length], 1, 1, true);
      root.position.set(index * 2, 0, 0);
      layer.add(root);
      return { root, layer, tile: { x: index, y: 0 } };
    });
    const stats = count(entries);
    // 4 种建筑 × 每种的静态材质族（≤ 7 种共享材质）——远小于 100。
    expect(stats.batches).toBeLessThan(30);
    models.dispose();
  });
});

describe('stopped buildings dim their glow per building (M5)', () => {
  it('splits only the glow batch and writes 30% instance colours for stopped roots', () => {
    const models = new IndustrialModels();
    const layer = new THREE.Group();
    const roots = [0, 1].map(index => {
      const root = models.building('arc_smelter', 1, 1, true);
      root.position.set(index * 2, 0, 0);
      root.userData.industryActive = index === 0;
      layer.add(root);
      return root;
    });
    const entries = roots.map((root, index) => ({ root, layer, tile: { x: index, y: 0 } }));
    const batches = new StaticBatches();
    batches.refresh(entries, root => root.userData.industryActive === false);
    const meshes = layer.children.filter(child => child instanceof THREE.InstancedMesh) as THREE.InstancedMesh[];
    const dimmed = meshes.filter(mesh => mesh.instanceColor);
    expect(dimmed.length).toBeGreaterThan(0);
    // 只有发光件批有实例色（停机 0.3 灰）；非发光件批不带 instanceColor。
    for (const mesh of dimmed) {
      expect(mesh.count).toBe(1);
      const color = new THREE.Color(); mesh.getColorAt(0, color);
      expect(color.r).toBeCloseTo(0.3, 6);
      expect(color.g).toBeCloseTo(0.3, 6);
      expect(color.b).toBeCloseTo(0.3, 6);
    }
    // 运行中的建筑没有额外实例色批（共享材质照常呼吸）。
    const before = batches.stats;
    const runningOnly = new StaticBatches();
    runningOnly.refresh(entries.slice(0, 1), () => false);
    expect(runningOnly.stats.batches).toBeLessThan(before.batches);
    // 状态切换（运行 → 停机）会重建批并写实例色；同一状态重复同步不重建。
    expect(batches.refresh(entries, root => root.userData.industryActive === false)).toBe(false);
    roots[1].userData.industryActive = true;
    expect(batches.refresh(entries, root => root.userData.industryActive === false)).toBe(true);
    const nowDimmed = (layer.children.filter(child => child instanceof THREE.InstancedMesh) as THREE.InstancedMesh[])
      .filter(mesh => mesh.instanceColor);
    expect(nowDimmed).toHaveLength(0);
    batches.dispose(); runningOnly.dispose(); models.dispose();
  });
});

describe('co-material consolidation slashes megafactory static batches while preserving raycasting', () => {
  it('consolidates 30+ diverse building types well below 120 static batches and resolves exact hit tiles', () => {
    const models = new IndustrialModels();
    const layer = new THREE.Group();
    const diverseTypes = [
      'mining_machine', 'advanced_mining_machine', 'oil_extractor', 'water_pump',
      'arc_smelter', 'plane_smelter', 'negentropy_smelter',
      'assembling_machine_mk1', 'assembling_machine_mk2', 'assembling_machine_mk3', 'recomposing_assembler',
      'matrix_lab', 'self_evolution_lab',
      'wind_turbine', 'thermal_power_plant', 'solar_panel', 'mini_fusion_power_plant', 'artificial_star', 'geothermal_power_station',
      'tesla_tower', 'wireless_power_tower', 'satellite_substation', 'accumulator', 'accumulator_full', 'energy_exchanger',
      'planetary_logistics_station', 'interstellar_logistics_station', 'depot_mk1', 'depot_mk2', 'storage_tank', 'supply_station',
      'oil_refinery', 'chemical_plant', 'quantum_chemical_plant', 'fractionator', 'miniature_particle_collider',
      'battlefield_analysis_base', 'barracks', 'spray_coater', 'traffic_monitor', 'splitter',
    ];
    const entries: StaticBatchEntry[] = [];
    // 模拟巨型工厂：每种建筑 2–40 栋不等（共 ~240 栋建筑）
    diverseTypes.forEach((type, idx) => {
      const copies = type === 'wind_turbine' ? 40 : type === 'tesla_tower' ? 28 : type === 'arc_smelter' ? 20 : 3;
      for (let c = 0; c < copies; c++) {
        const root = models.building(type, 2.58, 2.58, true);
        root.position.set(idx * 5, 0, c * 5);
        layer.add(root);
        entries.push({ root, layer, tile: { x: idx + 100, y: c + 200 } });
      }
    });
    const batches = new StaticBatches();
    batches.refresh(entries);
    expect(batches.stats.batches).toBeLessThan(80);

    // 验证合并批上的射线拾取仍精确命中对应的权威地块
    layer.updateMatrixWorld(true);
    const meshes = layer.children.filter(child => child instanceof THREE.InstancedMesh) as THREE.InstancedMesh[];
    const sampleEntry = entries[0];
    const target = sampleEntry.root.position.clone().add(new THREE.Vector3(0, 0.25, 0));
    const ray = new THREE.Raycaster(target.clone().add(new THREE.Vector3(0, 10, 0)), new THREE.Vector3(0, -1, 0));
    const hits = ray.intersectObjects(meshes, false);
    expect(hits.length).toBeGreaterThan(0);
    expect(batches.resolveHit(hits[0])).toEqual(sampleEntry.tile);

    batches.dispose();
    models.dispose();
  });
});

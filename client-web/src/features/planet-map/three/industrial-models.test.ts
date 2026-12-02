import { expect, it } from 'vitest';
import * as THREE from 'three';
import { BUILDING_ANCHORS, IndustrialModels, buildingVerticalScale, getBuildingAnchors } from './industrial-models';

it('stops mechanical production animation when authoritative runtime is not running and resumes without replacing the model', () => {
  const assets = new IndustrialModels();
  const machine = assets.building('mining_machine',1,1,true);
  let rotor: THREE.Object3D | undefined;
  machine.traverse(object=>{if(object.userData.industrialRotation)rotor=object;});
  expect(rotor).toBeDefined();
  machine.userData.industryActive=false;
  const stopped=rotor!.rotation.toArray();
  assets.animate(1,.04);
  expect(rotor!.rotation.toArray()).toEqual(stopped);
  machine.userData.industryActive=true;
  assets.animate(2,.04);
  expect(rotor!.rotation.toArray()).not.toEqual(stopped);
  assets.releaseAnimations(machine);
  const removed=rotor!.rotation.toArray();assets.animate(3,.04);
  expect(rotor!.rotation.toArray()).toEqual(removed);
  assets.dispose();
});

it('renders a compact rooftop distributor and independently visible bot cargo', () => {
  const assets = new IndustrialModels();
  const distributor = assets.building('logistics_distributor', .86, .86, true);
  const size = new THREE.Box3().setFromObject(distributor).getSize(new THREE.Vector3());
  expect(size.y).toBeLessThan(.5);
  expect(size.x).toBeLessThan(.7);
  const carrying = assets.unit('logistics_bot', 'own');
  const empty = assets.unit('logistics_bot', 'own');
  const carryingCargo = carrying.getObjectByName('logistics-bot-cargo')!;
  const emptyCargo = empty.getObjectByName('logistics-bot-cargo')!;
  expect(carryingCargo).toBeDefined();
  expect(emptyCargo.visible).toBe(false);
  carryingCargo.visible = true;
  expect(emptyCargo.visible).toBe(false);
  let rotors = 0;
  carrying.traverse(object => { if (object.userData.industrialRotation) rotors++; });
  expect(rotors).toBe(4);
  assets.dispose();
});

it('gives every transport robot its own cargo material so per-unit item colour never leaks', () => {
  const assets = new IndustrialModels();
  const first = assets.unit('transport_robot', 'own');
  const second = assets.unit('transport_robot', 'own');
  const cargoOf = (group: THREE.Group) => group.getObjectByName('transport-robot-cargo') as THREE.Mesh;
  const a = cargoOf(first), b = cargoOf(second);
  expect(a.visible).toBe(false);
  expect(b.visible).toBe(false);
  // 车顶货箱必须自带材质：写进共享材质池会把全场铜件（炮塔/仓库/熔炉）一起染色。
  expect(a.material).not.toBe(b.material);
  // 上色只影响这一台（同型号的另一台不受影响）。
  (a.material as THREE.MeshStandardMaterial).color.set('#f08a45');
  expect((b.material as THREE.MeshStandardMaterial).color.getHexString()).not.toBe('f08a45');
  // 共享材质池没有被污染：另建一台运输机器人 + 一座铜件建筑，铜色仍是池里的原色。
  const other = assets.unit('transport_robot', 'own');
  const tower = assets.building('tesla_tower', 2, 2, true);
  const copperColors = new Set<string>();
  for (const root of [other, tower]) root.traverse((object) => {
    if (object instanceof THREE.Mesh) copperColors.add((object.material as THREE.MeshStandardMaterial).color.getHexString());
  });
  expect(copperColors.has('f08a45')).toBe(false);
  expect(copperColors.has('bb7842')).toBe(true);
  assets.dispose();
});

it('breathes running glow pieces and freezes at a fixed phase', () => {
  const assets = new IndustrialModels();
  const materials = (assets as unknown as { material: Map<string, THREE.MeshStandardMaterial> }).material;
  assets.building('arc_smelter', .86, .86, true);
  const glow = materials.get('blue')!;
  // 发光件材质带标记：合批时据此把停机建筑的实例色乘进自发光（M5）。
  expect(glow.userData.glowFinish).toBe('blue');
  const base = glow.emissiveIntensity;
  assets.pulseGlow(0.3); const a = glow.emissiveIntensity;
  assets.pulseGlow(0.9); const b = glow.emissiveIntensity;
  expect(a).not.toBe(b);
  expect(a).toBeLessThanOrEqual(base + 1e-6);
  // 冻结：任何时间都返回同一亮度。
  assets.pulseGlow(1.2, true); const frozenA = glow.emissiveIntensity;
  assets.pulseGlow(5.7, true); const frozenB = glow.emissiveIntensity;
  expect(frozenA).toBe(frozenB);
  // 发光材质的自发光会乘实例色（逐栋调暗的前提）。
  const shader = { uniforms: {}, vertexShader: '#include <common>', fragmentShader: '#include <emissivemap_fragment>' };
  glow.onBeforeCompile(shader as never, {} as never);
  expect(shader.fragmentShader).toContain('totalEmissiveRadiance *= vColor.rgb');
  assets.dispose();
});

it('keeps every procedural building inside the lean triangle budget and distinguishes tier silhouettes', () => {
  const assets = new IndustrialModels();
  const types = [
    'headquarters', 'battlefield_analysis_base', 'barracks',
    'mining_machine', 'advanced_mining_machine', 'oil_extractor', 'water_pump',
    'arc_smelter', 'plane_smelter', 'negentropy_smelter',
    'assembling_machine_mk1', 'assembling_machine_mk2', 'assembling_machine_mk3', 'recomposing_assembler',
    'matrix_lab', 'self_evolution_lab',
    'wind_turbine', 'thermal_power_plant', 'solar_panel', 'mini_fusion_power_plant', 'artificial_star', 'geothermal_power_station',
    'tesla_tower', 'wireless_power_tower', 'satellite_substation', 'accumulator', 'accumulator_full', 'energy_exchanger',
    'planetary_logistics_station', 'interstellar_logistics_station', 'depot_mk1', 'depot_mk2', 'storage_tank', 'supply_station',
    'oil_refinery', 'chemical_plant', 'quantum_chemical_plant', 'fractionator', 'miniature_particle_collider',
    'ray_receiver', 'airfield', 'vehicle_factory', 'vertical_launching_silo',
    'em_rail_ejector', 'planetary_shield_generator', 'signal_tower', 'jammer_tower', 'automatic_piler', 'orbital_collector',
    'gauss_turret', 'laser_turret', 'missile_turret', 'plasma_turret', 'sr_plasma_turret', 'anti_air_turret', 'implosion_cannon',
    'gun_turret', 'spray_coater', 'traffic_monitor', 'splitter', 'conveyor_belt_mk1', 'logistics_distributor',
  ];
  const triangles = (group: THREE.Group) => {
    let total = 0;
    group.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const geometry = object.geometry as THREE.BufferGeometry;
      total += (geometry.index ? geometry.index.count : geometry.getAttribute('position').count) / 3;
    });
    return total;
  };
  const heightOf = (type: string, fp = 3) => {
    const group = assets.building(type, fp * 0.86, fp * 0.86, true);
    return new THREE.Box3().setFromObject(group).getSize(new THREE.Vector3()).y;
  };
  for (const type of types) {
    const group = assets.building(type, 3, 3, true);
    expect(triangles(group), type).toBeLessThanOrEqual(2500);
    expect(triangles(group), type).toBeGreaterThan(20);
  }
  // 阶梯轮廓高度差：ILS 明显高于 PLS，自演化研究站高于矩阵研究站，无线输电塔高于感应塔，磁化等离子炮高于普通等离子塔。
  expect(heightOf('interstellar_logistics_station', 5)).toBeGreaterThan(heightOf('planetary_logistics_station', 5) * 1.3);
  expect(heightOf('self_evolution_lab', 3)).toBeGreaterThan(heightOf('matrix_lab', 3) * 1.12);
  expect(heightOf('wireless_power_tower', 1)).toBeGreaterThan(heightOf('tesla_tower', 1) * 1.18);
  expect(heightOf('sr_plasma_turret', 2)).toBeGreaterThan(heightOf('plasma_turret', 2) * 1.12);
  // 锚点助手覆盖核心建筑与毕业地标，且竖向缩放口径一致。
  expect(getBuildingAnchors('interstellar_logistics_station').landingDeck).toBeDefined();
  expect(getBuildingAnchors('airfield').landingDeck).toBeDefined();
  expect(getBuildingAnchors('ray_receiver').vfxAnchor).toBeDefined();
  expect(getBuildingAnchors('tesla_tower').powerCrown).toBeDefined();
  expect(BUILDING_ANCHORS.arc_smelter.vfxAnchor).toBeDefined();
  expect(buildingVerticalScale(0.86, 0.86)).toBeCloseTo(0.8, 6);
  assets.dispose();
});

it('gives every procedural turret a centered aimable turret-barrel node and disables shadow casting on emissive/glass parts', () => {
  const assets = new IndustrialModels();
  for (const type of [
    'gauss_turret', 'laser_turret', 'missile_turret', 'plasma_turret',
    'sr_plasma_turret', 'anti_air_turret', 'implosion_cannon',
  ]) {
    const turret = assets.building(type, 2 * 0.86, 2 * 0.86, true);
    const base = turret.getObjectByName('turret-base');
    const barrel = turret.getObjectByName('turret-barrel');
    expect(base, `${type} 缺 turret-base`).toBeDefined();
    expect(barrel, `${type} 缺 turret-barrel`).toBeDefined();
    // 旋转轴严格位于中心 XZ = (0, 0)，由 DynamicBatches 接管且不受自动自旋影响（speed === 0）。
    expect(barrel!.position.x, type).toBe(0);
    expect(barrel!.position.z, type).toBe(0);
    expect(barrel!.userData.industrialRotation).toEqual({ kind: 'spin', axis: 'y', speed: 0 });
    let hasSolidCaster = false;
    turret.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const mat = object.material as THREE.MeshStandardMaterial;
      if (mat.userData.glowFinish || mat.transparent) {
        expect(object.castShadow, `${type} 发光/玻璃件不应投射阴影`).toBe(false);
      } else if (object.castShadow) {
        hasSolidCaster = true;
      }
    });
    expect(hasSolidCaster, `${type} 主体装甲应投射建筑阴影`).toBe(true);
  }
  assets.dispose();
});

it('animates spin, reciprocating gantry, and nodding pumpjack assemblies and pauses cleanly when inactive', () => {
  const assets = new IndustrialModels();
  const assembler1 = assets.building('assembling_machine_mk1', 2.58, 2.58, true);
  const assembler2 = assets.building('assembling_machine_mk2', 2.58, 2.58, true);
  const pumpjack = assets.building('oil_extractor', 2.58, 2.58, true);

  const findMotion = (root: THREE.Group, kind: string) => {
    let found: THREE.Object3D | undefined;
    root.traverse((obj) => { if (obj.userData.industrialRotation?.kind === kind) found = obj; });
    return found;
  };
  const press = findMotion(assembler1, 'reciprocate');
  const carriage = findMotion(assembler2, 'reciprocate');
  const beam = findMotion(pumpjack, 'nod');
  expect(press).toBeDefined();
  expect(carriage).toBeDefined();
  expect(beam).toBeDefined();

  const pressY0 = press!.position.y;
  const carriageX0 = carriage!.position.x;
  const beamRot0 = beam!.rotation.x;

  // 停机时冻结不动
  assembler1.userData.industryActive = false;
  assembler2.userData.industryActive = false;
  pumpjack.userData.industryActive = false;
  assets.animate(1, 0.05);
  expect(press!.position.y).toBe(pressY0);
  expect(carriage!.position.x).toBe(carriageX0);
  expect(beam!.rotation.x).toBe(beamRot0);

  // 启动后平滑往复/点头运动
  assembler1.userData.industryActive = true;
  assembler2.userData.industryActive = true;
  pumpjack.userData.industryActive = true;
  assets.animate(2, 0.05);
  expect(press!.position.y).not.toBe(pressY0);
  expect(carriage!.position.x).not.toBe(carriageX0);
  expect(beam!.rotation.x).not.toBe(beamRot0);
  assets.dispose();
});

import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import {
  crownHeightForBuilding,
  InstancedLogisticsUnits,
  isLogisticsHubType,
  LogisticsDroneSwarm,
  POWER_SURGE_DURATION,
  PowerGridCatenary,
  type AuthoritativeLogisticsUnitInput,
  type LogisticsHubNode,
  type PowerGridLinkInput,
} from './factory-vfx';
import { VfxLayer } from './index';
import { buildLogisticsHubs, buildLogisticsUnits, buildPowerGridLinks } from './scene-bridge';
import { tileNormal } from '../projection';
import { getItemColorValue } from '../../item-colors';
import { resetPlanetViewStore, usePlanetViewStore } from '../../store';
import type { PlanetThreeData } from '../../planet-three-scene';

const RADIUS = 100;
const FACE = 288;
const TILE = 0.386;

describe('PowerGridCatenary（批量高压垂链电网）', () => {
  it('建筑冠顶高度分层合理且远高于传送带净空', () => {
    expect(crownHeightForBuilding('satellite_substation')).toBeGreaterThan(crownHeightForBuilding('wireless_power_tower'));
    expect(crownHeightForBuilding('wireless_power_tower')).toBeGreaterThan(crownHeightForBuilding('tesla_tower'));
    expect(crownHeightForBuilding('tesla_tower')).toBeGreaterThan(crownHeightForBuilding('solar_panel'));
    expect(crownHeightForBuilding('solar_panel')).toBeGreaterThan(0.5);
  });

  it('200 条高压连线合并为至多 2 次绘制调用，且中点呈真实物理垂链下垂并高于最低净空', () => {
    const parent = new THREE.Group();
    const grid = new PowerGridCatenary(parent, RADIUS, () => TILE, (tile) => tileNormal(tile, FACE));

    const links: PowerGridLinkInput[] = [];
    for (let i = 0; i < 200; i++) {
      const col = i % 20;
      const row = Math.floor(i / 20);
      links.push({
        from: { x: 30 + col * 3, y: 120 + row * 4 },
        to: { x: 34 + col * 3, y: 120 + row * 4 },
        fromType: i % 3 === 0 ? 'wireless_power_tower' : 'tesla_tower',
        toType: 'tesla_tower',
        powered: i % 10 !== 0,
      });
    }

    grid.sync(links, FACE);
    grid.update(1.35);

    const stats = grid.stats();
    expect(stats.powerLinks).toBe(200);
    expect(stats.drawCalls).toBe(2); // 1 合并电缆网格 + 1 绝缘子冠环 InstancedMesh
    expect(stats.crownNodes).toBeGreaterThan(0);

    // 验证第一条连线的顶点高度：两端位于冠顶、中点低于弦高（存在垂链弧）但仍 > 最低净空 0.68 格。
    const cableMesh = grid.group.getObjectByName('vfx-power-catenary-cables') as THREE.Mesh;
    expect(cableMesh).toBeDefined();
    const pos = cableMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const hAtRing = (ringIdx: number) => {
      const vIdx = ringIdx * 3; // TUBE_SIDES = 3
      const dist = Math.hypot(pos.getX(vIdx), pos.getY(vIdx), pos.getZ(vIdx));
      return (dist - RADIUS) / TILE;
    };
    const hStart = hAtRing(0);
    const hMid = hAtRing(6);
    const hEnd = hAtRing(12);
    expect(hStart).toBeCloseTo(crownHeightForBuilding('wireless_power_tower'), 2);
    expect(hEnd).toBeCloseTo(crownHeightForBuilding('tesla_tower'), 2);
    expect(hMid).toBeLessThan((hStart + hEnd) / 2);
    expect(hMid).toBeGreaterThanOrEqual(0.55);

    // 签名未变时不重建几何对象。
    const geomBefore = cableMesh.geometry;
    grid.sync(links, FACE);
    expect((grid.group.getObjectByName('vfx-power-catenary-cables') as THREE.Mesh).geometry).toBe(geomBefore);

    // 图层隐藏后 drawCalls 归零，销毁后从父节点摘除。
    grid.setVisible(false);
    expect(grid.stats().drawCalls).toBe(0);
    grid.dispose();
    expect(parent.children).toHaveLength(0);
  });

  it('新接通电缆触发青金能量涌流（首帧存量不闪、新边触发、0 额外 draw call、freeze 安全、超时自动归零）', () => {
    const parent = new THREE.Group();
    const grid = new PowerGridCatenary(parent, RADIUS, () => TILE, (tile) => tileNormal(tile, FACE));

    const existing: PowerGridLinkInput = {
      from: { x: 20, y: 120 },
      to: { x: 26, y: 120 },
      fromType: 'tesla_tower',
      toType: 'tesla_tower',
      powered: true,
    };
    const added: PowerGridLinkInput = {
      from: { x: 26, y: 120 },
      to: { x: 32, y: 120 },
      fromType: 'tesla_tower',
      toType: 'wireless_power_tower',
      powered: true,
    };

    // 首次同步：存量电网不触发涌流。
    grid.update(1.0, false);
    grid.sync([existing], FACE);
    expect(grid.activeSurgeCount).toBe(0);
    expect(grid.stats().drawCalls).toBe(2);

    // 新增连线：仅新边获得涌流起始时间，旧边保持 < -50，drawCalls 仍为 2。
    grid.update(2.0, false);
    grid.sync([existing, added], FACE);
    expect(grid.activeSurgeCount).toBe(1);
    expect(grid.stats().drawCalls).toBe(2);

    const cableMesh = grid.group.getObjectByName('vfx-power-catenary-cables') as THREE.Mesh;
    const surgeAttr = cableMesh.geometry.getAttribute('aSurgeStart') as THREE.BufferAttribute;
    expect(surgeAttr).toBeDefined();
    // 每条连线 13 * 3 = 39 个顶点：第 0 条（存量）无涌流，第 1 条（新接通）起点为 2.0。
    expect(surgeAttr.getX(0)).toBeLessThan(-50);
    expect(surgeAttr.getX(39)).toBeCloseTo(2.0, 5);

    // 推进超过涌流时长后自动归零。
    grid.update(2.0 + POWER_SURGE_DURATION + 0.1, false);
    expect(grid.activeSurgeCount).toBe(0);

    // freeze 模式：新增连线不触发任何涌流。
    const frozenAdded: PowerGridLinkInput = {
      from: { x: 32, y: 120 },
      to: { x: 38, y: 120 },
      fromType: 'wireless_power_tower',
      toType: 'tesla_tower',
      powered: true,
    };
    grid.sync([existing, added, frozenAdded], FACE, { frozen: true });
    expect(grid.activeSurgeCount).toBe(0);
    const mat = cableMesh.material as THREE.ShaderMaterial;
    expect(mat.uniforms.uSurgeEnabled.value).toBe(0);

    grid.dispose();
  });
});

describe('LogisticsDroneSwarm（实例化巡航物流无人机群）', () => {
  const sampleHubs: LogisticsHubNode[] = [
    { id: 'ils-1', type: 'interstellar_logistics_station', position: { x: 55, y: 178 }, footprint: { width: 5, height: 5 }, active: true },
    { id: 'ils-2', type: 'interstellar_logistics_station', position: { x: 65, y: 178 }, footprint: { width: 5, height: 5 }, active: true },
    { id: 'pls-1', type: 'planetary_logistics_station', position: { x: 91, y: 150 }, footprint: { width: 5, height: 5 }, active: true },
    { id: 'dep-1', type: 'depot_mk2', position: { x: 68, y: 184 }, footprint: { width: 2, height: 2 }, active: true },
  ];

  it('少于 2 座活跃枢纽时不生成无人机（0 draw call）', () => {
    const parent = new THREE.Group();
    const swarm = new LogisticsDroneSwarm(parent, RADIUS, () => TILE, 48, (tile) => tileNormal(tile, FACE));
    swarm.syncHubs([sampleHubs[0]], FACE);
    expect(swarm.stats().drones).toBe(0);
    expect(swarm.stats().drawCalls).toBe(0);
    expect(swarm.group.visible).toBe(false);
    swarm.dispose();
  });

  it('≥2 座活跃枢纽时生成高空弧线无人机编队（固定 2 次绘制调用），冻结确定、实时推进明显位移', () => {
    const parent = new THREE.Group();
    const swarm = new LogisticsDroneSwarm(parent, RADIUS, () => TILE, 48, (tile) => tileNormal(tile, FACE));
    swarm.syncHubs(sampleHubs, FACE);

    const stats = swarm.stats();
    expect(stats.drones).toBeGreaterThanOrEqual(4);
    expect(stats.drones).toBeLessThanOrEqual(48);
    expect(stats.drawCalls).toBe(2);
    expect(swarm.group.visible).toBe(true);

    // 冻结确定性：同一时间求值两次，位置与姿态矩阵完全一致。
    swarm.update(1.35);
    const mA = new THREE.Matrix4();
    const mB = new THREE.Matrix4();
    expect(swarm.getDroneMatrix(0, mA)).toBe(true);
    swarm.update(1.35);
    expect(swarm.getDroneMatrix(0, mB)).toBe(true);
    expect(mA.elements).toEqual(mB.elements);

    // 高空巡航：所有无人机距球心半径均显著高于星球地表。
    const pos0 = new THREE.Vector3().setFromMatrixPosition(mA);
    expect((pos0.length() - RADIUS) / TILE).toBeGreaterThan(1.2);

    // 实时推进（?live=1）：推进 1.5s 后无人机明显沿航廊前进。
    swarm.update(2.85);
    const mLater = new THREE.Matrix4();
    swarm.getDroneMatrix(0, mLater);
    const posLater = new THREE.Vector3().setFromMatrixPosition(mLater);
    expect(posLater.distanceTo(pos0)).toBeGreaterThan(TILE * 0.5);

    expect(isLogisticsHubType('interstellar_logistics_station')).toBe(true);
    expect(isLogisticsHubType('supply_station')).toBe(true);
    expect(isLogisticsHubType('arc_smelter')).toBe(false);

    swarm.dispose();
    expect(parent.children).toHaveLength(0);
  });
});

describe('scene-bridge 电网/物流桥接与 VfxLayer 综合遥测', () => {
  it('buildPowerGridLinks 与 buildLogisticsHubs 正确提取建筑类型、通电与活跃枢纽', () => {
    const data = {
      playerId: 'p1',
      planet: {
        planet_id: 'p',
        surface: { topology: 'cube_sphere', face_size: FACE },
        buildings: {
          t1: { id: 't1', type: 'tesla_tower', owner_id: 'p1', hp: 100, position: { x: 24, y: 149, z: 0 }, runtime: { state: 'running' } },
          wp1: { id: 'wp1', type: 'wireless_power_tower', owner_id: 'p1', hp: 100, position: { x: 29, y: 149, z: 0 }, runtime: { state: 'no_power' } },
          pls1: { id: 'pls1', type: 'planetary_logistics_station', owner_id: 'p1', hp: 100, position: { x: 44, y: 148, z: 0 }, runtime: { state: 'running', params: { footprint: { width: 5, height: 5 } } } },
          ils1: { id: 'ils1', type: 'interstellar_logistics_station', owner_id: 'p1', hp: 100, position: { x: 52, y: 148, z: 0 }, runtime: { state: 'running', params: { footprint: { width: 5, height: 5 } } } },
        },
        units: {},
        resources: [],
      },
      networks: {
        power_links: [
          { from_building_id: 't1', to_building_id: 'wp1', from_position: { x: 24, y: 149, z: 0 }, to_position: { x: 29, y: 149, z: 0 } },
        ],
      },
    } as unknown as PlanetThreeData;

    const links = buildPowerGridLinks(data, () => true);
    expect(links).toHaveLength(1);
    expect(links[0].fromType).toBe('tesla_tower');
    expect(links[0].toType).toBe('wireless_power_tower');
    expect(links[0].powered).toBe(false);

    const hubs = buildLogisticsHubs(data, () => true);
    expect(hubs).toHaveLength(2);
    expect(hubs.every((h) => h.active)).toBe(true);
  });

  it('VfxLayer 统一报告 powerLinks / drones / particles，并支持分拣器微闪发射', () => {
    const parent = new THREE.Group();
    const vfx = new VfxLayer(parent, {
      radius: RADIUS,
      scale: () => TILE,
      models: { building: () => new THREE.Group() },
      normalOf: (tile) => tileNormal(tile, FACE),
      quality: 'high',
      frozen: false,
      reducedMotion: false,
    });

    vfx.syncPowerGrid([
      { from: { x: 24, y: 149 }, to: { x: 29, y: 149 }, fromType: 'tesla_tower', toType: 'wireless_power_tower', powered: true },
    ], FACE);
    vfx.syncLogisticsHubs([
      { id: 'pls-a', type: 'planetary_logistics_station', position: { x: 44, y: 148 }, active: true },
      { id: 'ils-b', type: 'interstellar_logistics_station', position: { x: 52, y: 148 }, active: true },
    ], FACE);

    vfx.syncLogisticsUnits([
      {
        id: 'logistics:d-1',
        kind: 'drone',
        faction: 'own',
        normal: tileNormal({ x: 48, y: 148 }, FACE),
        targetNormal: tileNormal({ x: 52, y: 148 }, FACE),
        altitude: 2.2,
        airborne: true,
        cargoColor: '#66d9ef',
      },
    ]);

    const focus = tileNormal({ x: 48, y: 148 }, FACE);
    const pos = focus.clone().multiplyScalar(RADIUS + TILE * 0.4);
    const flashed = vfx.emitSorterFlashes(
      [{ position: [pos.x, pos.y, pos.z], normal: [focus.x, focus.y, focus.z], tier: 2 }],
      1,
      focus,
      6,
    );
    expect(flashed).toBe(1);

    vfx.update(0.016, 6, FACE, focus);
    const stats = vfx.stats();
    expect(stats.powerLinks).toBe(1);
    expect(stats.powerDrawCalls).toBe(2);
    expect(stats.drones).toBeGreaterThan(0);
    expect(stats.droneDrawCalls).toBe(2);
    expect(stats.logisticsUnits.drones).toBe(1);
    expect(stats.logisticsUnits.cargo).toBe(1);
    expect(stats.logisticsUnits.drawCalls).toBeLessThanOrEqual(5);
    expect(vfx.hasActiveLogisticsSwarm()).toBe(true);
    expect(stats.particles.total).toBeGreaterThan(0);

    vfx.setLogisticsDronesVisible(false);
    expect(vfx.stats().droneDrawCalls).toBe(0);
    expect(vfx.stats().logisticsUnits.drawCalls).toBe(0);

    vfx.dispose();
  });

  it('默认电力图层 layers.power 为 true，垂链电网开箱即见', () => {
    resetPlanetViewStore();
    expect(usePlanetViewStore.getState().layers.power).toBe(true);
  });
});

describe('InstancedLogisticsUnits 与 buildLogisticsUnits（批量权威物流载具）', () => {
  it('20 架无人机 + 2 艘运输船 + 10 架带货配送机合并为 ≤5 次绘制调用，冻结确定且支持平滑位移与扩容', () => {
    const parent = new THREE.Group();
    const renderer = new InstancedLogisticsUnits(parent, RADIUS, () => TILE);

    const inputs: AuthoritativeLogisticsUnitInput[] = [];
    for (let i = 0; i < 20; i++) {
      inputs.push({
        id: `logistics:drone-${i}`,
        kind: 'drone',
        faction: i === 0 ? 'enemy' : 'own',
        normal: tileNormal({ x: 40 + i, y: 145 }, FACE),
        targetNormal: tileNormal({ x: 60 + i, y: 155 }, FACE),
        altitude: 2.6,
        airborne: true,
      });
    }
    for (let i = 0; i < 2; i++) {
      inputs.push({
        id: `logistics:ship-${i}`,
        kind: 'ship',
        faction: 'own',
        normal: tileNormal({ x: 55 + i * 4, y: 178 }, FACE),
        altitude: 2.4,
        airborne: true,
        verticalLaunch: true,
      });
    }
    for (let i = 0; i < 10; i++) {
      inputs.push({
        id: `logistics-bot:bot-${i}`,
        kind: 'bot',
        faction: 'own',
        normal: tileNormal({ x: 68 + i, y: 162 }, FACE),
        targetNormal: tileNormal({ x: 74 + i, y: 150 }, FACE),
        altitude: 1.15,
        airborne: true,
        cargoColor: '#e8a84a',
      });
    }

    renderer.sync(inputs, true);
    const stats = renderer.stats();
    expect(stats.drones).toBe(20);
    expect(stats.ships).toBe(2);
    expect(stats.bots).toBe(10);
    expect(stats.cargo).toBe(10);
    expect(stats.total).toBe(32);
    expect(stats.drawCalls).toBe(5);

    // 冻结确定性：多次 update 后矩阵完全一致。
    const mA = new THREE.Matrix4();
    const mB = new THREE.Matrix4();
    expect(renderer.getUnitMatrix('logistics:drone-3', mA)).toBe(true);
    renderer.update(0.25, 1.35, true);
    renderer.update(0.25, 4.5, true);
    expect(renderer.getUnitMatrix('logistics:drone-3', mB)).toBe(true);
    expect(mA.elements).toEqual(mB.elements);

    // 实时模式：目标更新后按平滑插值逐步趋近新坐标。
    const moved = inputs.map((u) => (u.id === 'logistics:drone-3'
      ? { ...u, normal: tileNormal({ x: 46, y: 147 }, FACE) }
      : u));
    renderer.sync(moved, false);
    const posBefore = new THREE.Vector3().setFromMatrixPosition(mA);
    renderer.update(0.1, 1.5, false);
    const mMid = new THREE.Matrix4();
    renderer.getUnitMatrix('logistics:drone-3', mMid);
    const posMid = new THREE.Vector3().setFromMatrixPosition(mMid);
    expect(posMid.distanceTo(posBefore)).toBeGreaterThan(TILE * 0.1);

    // 动态扩容：超过默认 64 容量时安全重建且不丢失实例。
    const huge: AuthoritativeLogisticsUnitInput[] = Array.from({ length: 72 }, (_, idx) => ({
      id: `logistics:burst-${idx}`,
      kind: 'drone',
      faction: 'own',
      normal: tileNormal({ x: 30 + (idx % 30), y: 130 + Math.floor(idx / 30) }, FACE),
      altitude: 2.0,
      airborne: true,
    }));
    renderer.sync(huge, true);
    expect(renderer.stats().drones).toBe(72);
    expect(renderer.stats().drawCalls).toBe(2); // 仅无人机机身 + 尾焰（无 bot / cargo）

    renderer.setVisible(false);
    expect(renderer.stats().drawCalls).toBe(0);
    renderer.dispose();
    expect(parent.children).toHaveLength(0);
  });

  it('buildLogisticsUnits 过滤跨星际巡航船与空闲配送机，保留抛物线高度与货物色', () => {
    const data = {
      playerId: 'p1',
      planet: {
        planet_id: 'planet-1-1',
        surface: { topology: 'cube_sphere', face_size: FACE },
        buildings: {},
        units: {},
        resources: [],
      },
      catalog: {
        items: [{ id: 'circuit_board', color: '#44dd88' }],
      },
      runtime: {
        logistics_drones: [
          {
            id: 'd1',
            owner_id: 'p1',
            status: 'in_flight',
            position: { x: 40, y: 140, z: 0 },
            target_pos: { x: 60, y: 140, z: 0 },
            remaining_ticks: 50,
            travel_ticks: 100,
            cargo: { circuit_board: 8 },
          },
        ],
        logistics_ships: [
          {
            id: 's-away',
            owner_id: 'p1',
            status: 'in_flight',
            current_planet_id: 'planet-1-1',
            target_planet_id: 'planet-1-2',
            position: { x: 42, y: 142, z: 0 },
            remaining_ticks: 10,
            travel_ticks: 20,
          },
          {
            id: 's-takeoff',
            owner_id: 'p1',
            status: 'takeoff',
            current_planet_id: 'planet-1-1',
            target_planet_id: 'planet-1-2',
            position: { x: 44, y: 142, z: 0 },
            remaining_ticks: 18,
            travel_ticks: 20,
          },
        ],
        logistics_bots: [
          {
            id: 'b-idle',
            owner_id: 'p1',
            status: 'idle',
            position: { x: 50, y: 150, z: 0 },
          },
          {
            id: 'b-fly',
            owner_id: 'p1',
            status: 'in_flight',
            position: { x: 52, y: 150, z: 0 },
            target_pos: { x: 58, y: 152, z: 0 },
            cargo: { circuit_board: 4 },
          },
        ],
      },
    } as unknown as PlanetThreeData;

    const units = buildLogisticsUnits(data, () => true);
    const expectedCircuitColor = getItemColorValue('circuit_board', '#44dd88');
    expect(units.map((u) => u.id)).toEqual(['logistics:d1', 'logistics:s-takeoff', 'logistics-bot:b-fly']);
    expect(units[0].altitude).toBeGreaterThan(2.5); // 飞行中点抛物线拉升
    expect(units[0].cargoColor).toBe(expectedCircuitColor);
    expect(units[1].kind).toBe('ship');
    expect(units[1].verticalLaunch).toBe(true);
    expect(units[2].kind).toBe('bot');
    expect(units[2].cargoColor).toBe(expectedCircuitColor);
  });
});

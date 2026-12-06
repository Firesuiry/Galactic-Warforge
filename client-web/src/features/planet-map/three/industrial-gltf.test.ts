import { statSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import * as THREE from 'three';

import {
  BUILDING_GLTF,
  UNIT_GLTF,
  UNIT_HEIGHT,
  __setGltfLoaderForTests,
  ensureIndustrialGltf,
  instantiateBuilding,
  instantiateUnit,
  isGltfLoaded,
  isGlowMaterial,
  scheduleIdleIndustrialGltf,
  templateKey,
  unitScale,
} from './industrial-gltf';

const MODELS = resolve(__dirname, '../../../../public/assets/models');

describe('industrial GLB mapping', () => {
  it('points every mapped type at a file that exists in public/assets/models', () => {
    const specs = [...Object.entries(BUILDING_GLTF), ...Object.entries(UNIT_GLTF)];
    expect(specs.length).toBeGreaterThanOrEqual(13);
    for (const [type, spec] of specs) {
      const file = resolve(MODELS, spec.file);
      expect(() => statSync(file), `${type} → ${spec.file}`).not.toThrow();
      expect(statSync(file).size, `${type} → ${spec.file}`).toBeGreaterThan(1000);
    }
  });

  it('graduates all buildings (factories, landmarks, space towers, and turrets) into unified hard-sci-fi procedural models', () => {
    for (const graduated of [
      'assembling_machine_mk1', 'assembling_machine_mk2', 'assembling_machine_mk3', 'recomposing_assembler',
      'chemical_plant', 'quantum_chemical_plant', 'supply_station', 'barracks', 'water_pump',
      'tesla_tower', 'thermal_power_plant', 'oil_extractor', 'oil_refinery', 'storage_tank', 'accumulator', 'artificial_star',
      'ray_receiver', 'airfield', 'vehicle_factory', 'vertical_launching_silo',
      'em_rail_ejector', 'planetary_shield_generator', 'signal_tower', 'jammer_tower', 'automatic_piler', 'orbital_collector',
      'gauss_turret', 'laser_turret', 'missile_turret', 'plasma_turret', 'sr_plasma_turret', 'anti_air_turret',
    ]) {
      expect(BUILDING_GLTF[graduated], `${graduated} 应走硬科幻程序化英雄模型`).toBeUndefined();
    }
    expect(Object.keys(BUILDING_GLTF)).toHaveLength(0);
  });

  it('marks every Sketchfab asset as palette-tinted and keeps Kenney assets on the light-multiply path', () => {
    for (const [type, spec] of [...Object.entries(BUILDING_GLTF), ...Object.entries(UNIT_GLTF)]) {
      const sketchfab = spec.file.startsWith('sketchfab/');
      expect(spec.tinted === 'palette', `${type} → ${spec.file}`).toBe(sketchfab);
    }
  });

  it('covers the unit types that used to fall back to procedural models', () => {
    for (const type of ['executor', 'mecha', 'soldier', 'worker', 'scout', 'attack_drone',
      'artillery', 'missile_vehicle', 'repair_vehicle', 'supply_truck', 'dark_fog', 'ship', 'cargo_ship']) {
      expect(UNIT_GLTF[type], type).toBeDefined();
    }
    // 有模型外契约（载货节点 / 转子）的类型仍走程序化模型。
    expect(UNIT_GLTF.logistics_bot).toBeUndefined();
    expect(UNIT_GLTF.transport_robot).toBeUndefined();
  });

  it('scales every unit to its declared render height (not to the horizontal longest edge)', () => {
    for (const type of Object.keys(UNIT_GLTF)) {
      expect(UNIT_HEIGHT[type], `${type} 缺渲染高度`).toBeGreaterThan(0);
    }
    // 高度归一：模型高度为 h 时，缩放后高度必须等于 UNIT_HEIGHT[type]（±1e-6）。
    for (const [type, height] of Object.entries(UNIT_HEIGHT)) {
      expect(unitScale(height * 2, type) * (height * 2), type).toBeCloseTo(height, 6);
    }
    // dark_fog 是士兵的 1.4 倍（审查 P3 口径：地面黑雾单位不应压过机甲）。
    expect(UNIT_HEIGHT.dark_fog / UNIT_HEIGHT.soldier).toBeCloseTo(1.4, 2);
    // 机甲最高、载具/飞行器明显更矮（按水平边归一的话扁模型会矮到看不见）。
    expect(UNIT_HEIGHT.executor).toBeGreaterThan(UNIT_HEIGHT.mecha);
    expect(UNIT_HEIGHT.artillery).toBeLessThan(UNIT_HEIGHT.soldier / 2);
    expect(UNIT_HEIGHT.attack_drone).toBeLessThan(UNIT_HEIGHT.soldier / 2);
  });

  it('distinguishes template keys when attach or glow overrides differ', () => {
    expect(templateKey(UNIT_GLTF.worker)).not.toBe(templateKey(UNIT_GLTF.soldier));
    expect(templateKey({ file: 'sketchfab/mecha.glb', glow: '#3fe6ff' }))
      .not.toBe(templateKey({ file: 'sketchfab/mecha.glb', glow: '#ff5a36' }));
  });

  it('gives the worker a hard hat so it reads differently from the soldier', () => {
    expect(UNIT_GLTF.worker.attach).toBe('hardhat');
    expect(UNIT_GLTF.soldier.attach).toBe('rifle');
  });

  it('treats factor-only emissive materials as glow parts (thermal core, worker light)', () => {
    const standard = (emissive: [number, number, number]) => new THREE.MeshStandardMaterial({ emissive: new THREE.Color(...emissive) });
    // 只有 emissiveFactor 的材质：作者对单个零件的意图（thermal 蓝核心 / worker 红灯）。
    expect(isGlowMaterial(standard([0.01, 0.08, 0.92]))).toBe(true);
    expect(isGlowMaterial(standard([0.5, 0, 0]))).toBe(true);
    // 全黑（无自发光）不算。
    expect(isGlowMaterial(standard([0, 0, 0]))).toBe(false);
    // 有 emissive 贴图时只看采样均值：低亮度贴图不算发光件（dark_fog 躯体 13.7 < 20）。
    const mapped = standard([0.5, 0.5, 0.5]);
    mapped.emissiveMap = new THREE.Texture();
    expect(isGlowMaterial(mapped, 13.7)).toBe(false);
    expect(isGlowMaterial(mapped, 40)).toBe(true);
  });

  it('falls back to the procedural model before the GLB templates are loaded', () => {
    // 模块级模板表为空（测试环境没有 WebGL / GLTFLoader），同步实例化必须返回 null，
    // 调用方（IndustrialModels.building/unit）据此回退程序化模型，不出现空建筑。
    expect(instantiateBuilding('gauss_turret', 2, 2, true)).toBeNull();
    expect(instantiateUnit('executor', 'own')).toBeNull();
  });
});

describe('industrial GLB on-demand & idle preloading', () => {
  afterEach(() => {
    __setGltfLoaderForTests(null);
    vi.useRealTimers();
  });

  function makeStubModel() {
    const group = new THREE.Group();
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 2, 1),
      new THREE.MeshStandardMaterial({ color: 0x8899aa }),
    );
    group.add(mesh);
    return group;
  }

  it('ensureIndustrialGltf only fetches GLBs for requested mapped unit types and caches them', async () => {
    const requestedUrls: string[] = [];
    __setGltfLoaderForTests(async (url) => {
      requestedUrls.push(url);
      return makeStubModel();
    });

    expect(isGltfLoaded('unit', 'worker')).toBe(false);
    expect(isGltfLoaded('unit', 'executor')).toBe(false);

    const loadedFirst = await ensureIndustrialGltf({
      buildings: ['assembling_machine_mk1'],
      units: ['worker', 'logistics_bot'],
    });
    expect(loadedFirst).toBe(true);
    expect(requestedUrls).toHaveLength(1);
    expect(requestedUrls[0]).toContain('sketchfab/worker.glb');
    expect(isGltfLoaded('unit', 'worker')).toBe(true);
    expect(isGltfLoaded('unit', 'executor')).toBe(false);
    expect(instantiateUnit('worker', 'own')).not.toBeNull();
    expect(instantiateUnit('executor', 'own')).toBeNull();

    // 重复请求同一类型不再触发下载
    const loadedAgain = await ensureIndustrialGltf({ units: ['worker'] });
    expect(loadedAgain).toBe(false);
    expect(requestedUrls).toHaveLength(1);
  });

  it('scheduleIdleIndustrialGltf loads in low-concurrency batches and stops cleanly when cancelled', async () => {
    vi.useFakeTimers();
    const requestedUrls: string[] = [];
    __setGltfLoaderForTests(async (url) => {
      requestedUrls.push(url);
      return makeStubModel();
    });

    const onBatchLoaded = vi.fn();
    const cancel = scheduleIdleIndustrialGltf({
      batchSize: 2,
      initialDelayMs: 500,
      batchDelayMs: 400,
      onBatchLoaded,
    });

    // 首帧期内不抢占带宽
    await vi.advanceTimersByTimeAsync(200);
    expect(requestedUrls).toHaveLength(0);

    // 到达延迟并进入第一批空闲调度后，只加载 batchSize 个 GLB
    await vi.advanceTimersByTimeAsync(600);
    expect(requestedUrls.length).toBeGreaterThan(0);
    expect(requestedUrls.length).toBeLessThanOrEqual(2);
    expect(onBatchLoaded).toHaveBeenCalledTimes(1);

    // 取消后不再继续加载剩余批次
    const countAfterFirstBatch = requestedUrls.length;
    cancel();
    await vi.advanceTimersByTimeAsync(5000);
    expect(requestedUrls).toHaveLength(countAfterFirstBatch);
  });
});

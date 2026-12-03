import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';

import {
  DEMOLISH_DISSOLVE_SEC,
  DROP_IN_DURATION_SEC,
  FIZZLE_DURATION_SEC,
  OptimisticVfx,
  SHOCKWAVE_DURATION_SEC,
  dropInSquashScale,
  fizzleGlitchState,
  traumaForFootprint,
} from './optimistic-vfx';
import { HoloMaterials } from './construction-holo';
import { ParticleSystem } from './particles';
import { VFX_QUALITY } from './common';

const FACE = 16;
const RADIUS = 100;
const TILE = 0.4;

function mockModels() {
  return {
    building: vi.fn((type: string, width: number, depth: number, _own: boolean) => {
      const group = new THREE.Group();
      if (!/sorter/.test(type)) {
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.8, 0.6, 0.8), new THREE.MeshBasicMaterial());
        mesh.position.y = 0.3;
        group.add(mesh);
        group.scale.set(width, 1, depth);
      }
      return group;
    }),
  };
}

describe('OptimisticVfx（毫秒 0 乐观放置、挤压弹性、故障消散与拆除碎屑）', () => {
  it('dropInSquashScale 严格遵循 1.18 -> 0.92 -> 1.0（180ms）并在 freeze 下直接为 1.0', () => {
    const start = dropInSquashScale(0, false);
    expect(start.scaleY).toBeCloseTo(1.18, 4);
    expect(start.scaleX).toBeLessThan(1);

    const squash = dropInSquashScale(DROP_IN_DURATION_SEC * 0.36, false);
    expect(squash.scaleY).toBeCloseTo(0.92, 4);
    expect(squash.scaleX).toBeGreaterThan(1);

    const end = dropInSquashScale(DROP_IN_DURATION_SEC, false);
    expect(end).toEqual({ scaleX: 1, scaleY: 1, scaleZ: 1 });

    // 冻结模式在 t=0 也直接为 1.0。
    expect(dropInSquashScale(0, true)).toEqual({ scaleX: 1, scaleY: 1, scaleZ: 1 });
  });

  it('traumaForFootprint 随占地质量递增，fizzleGlitchState 确定性收敛', () => {
    expect(traumaForFootprint(1, 1)).toBeLessThan(traumaForFootprint(2, 2));
    expect(traumaForFootprint(2, 2)).toBeLessThan(traumaForFootprint(3, 3));
    expect(traumaForFootprint(3, 3)).toBeLessThan(traumaForFootprint(5, 5));

    const gA = fizzleGlitchState(0.12, 42);
    const gB = fizzleGlitchState(0.12, 42);
    expect(gA).toEqual(gB);
    expect(gA.scaleY).toBeLessThan(1);
    expect(fizzleGlitchState(FIZZLE_DURATION_SEC, 42).opacity).toBeCloseTo(0, 6);
  });

  it('t=0 乐观放置立即生成全息投影、冲击波、焊花与镜头微震；confirmPlacement 无缝回收', () => {
    const parent = new THREE.Group();
    const particles = new ParticleSystem(parent, VFX_QUALITY.high, false);
    const holo = new HoloMaterials();
    const onTrauma = vi.fn();
    const vfx = new OptimisticVfx(parent, {
      radius: RADIUS,
      scale: () => TILE,
      models: mockModels(),
      holo,
      particles,
      onTrauma,
    });

    vfx.spawnPlacement({
      id: 'opt-1',
      buildingType: 'wind_turbine',
      tile: { x: 6, y: 6 },
      footprint: { width: 2, height: 2 },
      rotation: 0,
      faceSize: FACE,
    });

    expect(vfx.hasPlacement('opt-1')).toBe(true);
    expect(vfx.stats()).toEqual({ placements: 1, fizzling: 0, demolishing: 0, shockwaves: 1 });
    expect(particles.counts().total).toBeGreaterThan(0);
    expect(onTrauma).toHaveBeenCalledTimes(1);
    expect(onTrauma.mock.calls[0][0]).toBeCloseTo(traumaForFootprint(2, 2), 5);

    // 推进超过冲击波时长后，冲击波归零但乐观投影保留等待服务端确认。
    vfx.update(SHOCKWAVE_DURATION_SEC + 0.05, 0.45, false);
    expect(vfx.stats()).toEqual({ placements: 1, fizzling: 0, demolishing: 0, shockwaves: 0 });

    // 权威确认后立即摘除。
    expect(vfx.confirmPlacement('opt-1')).toBe(true);
    expect(vfx.hasPlacement('opt-1')).toBe(false);
    expect(vfx.stats().placements).toBe(0);

    vfx.dispose();
    particles.dispose();
    holo.dispose();
    expect(parent.children).toHaveLength(0);
  });

  it('rejectPlacement 触发绯红故障闪裂消散，结束后自动清理', () => {
    const parent = new THREE.Group();
    const vfx = new OptimisticVfx(parent, {
      radius: RADIUS,
      scale: () => TILE,
      models: mockModels(),
    });

    vfx.spawnPlacement({
      id: 'opt-bad',
      buildingType: 'sorter_mk1',
      tile: { x: 4, y: 4 },
      footprint: { width: 1, height: 1 },
      rotation: 90,
      faceSize: FACE,
    });
    expect(vfx.rejectPlacement('opt-bad')).toBe(true);
    expect(vfx.stats().fizzling).toBe(1);

    vfx.update(FIZZLE_DURATION_SEC * 0.5, 0.2, false);
    expect(vfx.stats().fizzling).toBe(1);

    vfx.update(FIZZLE_DURATION_SEC * 0.6, 0.5, false);
    expect(vfx.stats().placements).toBe(0);
    expect(vfx.stats().fizzling).toBe(0);

    vfx.dispose();
  });

  it('spawnBatchPlacement 支持 8 格传送带批量 t=0 落位并节流 trauma（仅触发 1 次），spawnDemolish 溶解并爆发碎屑', () => {
    const parent = new THREE.Group();
    const particles = new ParticleSystem(parent, VFX_QUALITY.high, false);
    const onTrauma = vi.fn();
    const vfx = new OptimisticVfx(parent, {
      radius: RADIUS,
      scale: () => TILE,
      models: mockModels(),
      particles,
      onTrauma,
    });

    const batch = Array.from({ length: 8 }, (_, i) => ({
      id: `belt-${i}`,
      buildingType: 'conveyor_belt_mk1',
      tile: { x: 2 + i, y: 4 },
      footprint: { width: 1, height: 1 },
      rotation: 90,
      faceSize: FACE,
    }));
    vfx.spawnBatchPlacement(batch);
    expect(vfx.stats().placements).toBe(8);
    expect(onTrauma).toHaveBeenCalledTimes(1);

    // 乐观拆除：触发收缩溶解 + 碎屑粒子 + 微震。
    vfx.spawnDemolish({
      id: 'b-old',
      buildingType: 'arc_smelter',
      tile: { x: 5, y: 5 },
      footprint: { width: 3, height: 3 },
      faceSize: FACE,
    });
    expect(vfx.stats().demolishing).toBe(1);
    expect(onTrauma).toHaveBeenCalledTimes(2);

    vfx.update(DEMOLISH_DISSOLVE_SEC + 0.05, 0.4, false);
    expect(vfx.stats().demolishing).toBe(0);

    vfx.dispose();
    particles.dispose();
  });

  it('freeze 模式严格安全：跳过粒子、冲击波、震动、拆除溶解与故障动画，保持静态确定性', () => {
    const parent = new THREE.Group();
    const particles = new ParticleSystem(parent, VFX_QUALITY.high, true);
    const onTrauma = vi.fn();
    const vfx = new OptimisticVfx(parent, {
      radius: RADIUS,
      scale: () => TILE,
      models: mockModels(),
      particles,
      onTrauma,
      frozen: true,
    });

    vfx.spawnPlacement({
      id: 'opt-frozen',
      buildingType: 'wind_turbine',
      tile: { x: 5, y: 5 },
      footprint: { width: 2, height: 2 },
      faceSize: FACE,
    });
    vfx.spawnDemolish({
      id: 'dem-frozen',
      buildingType: 'wind_turbine',
      tile: { x: 8, y: 8 },
      footprint: { width: 2, height: 2 },
      faceSize: FACE,
    });

    expect(vfx.stats()).toEqual({ placements: 1, fizzling: 0, demolishing: 0, shockwaves: 0 });
    expect(particles.counts().total).toBe(0);
    expect(onTrauma).not.toHaveBeenCalled();

    // 冻结下 rejectPlacement 立即清除，无闪裂动画。
    expect(vfx.rejectPlacement('opt-frozen')).toBe(true);
    expect(vfx.stats().placements).toBe(0);

    vfx.dispose();
    particles.dispose();
  });
});

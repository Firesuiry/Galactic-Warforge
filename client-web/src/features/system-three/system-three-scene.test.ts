import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import {
  computePlanetFocusPose,
  computeSystemOverviewPose,
  planetKindProfile,
  resolveSystemOrbitShortcut,
  starSpectralColor,
  SYSTEM_FLY_TO_DURATION_MS,
  SystemCameraFlyTo,
  systemHasRings,
} from './system-three-scene';

describe('SystemThreeScene 天体视觉参数与镜头交互（纯函数确定性）', () => {
  it('恒星光谱色按有效温度从低温红橙过渡到高温蓝白', () => {
    expect(starSpectralColor(3200)).toBe('#ff7a42');
    expect(starSpectralColor(5800)).toBe('#ffd79e');
    expect(starSpectralColor(12000)).toBe('#9ecaff');
    expect(starSpectralColor(undefined)).toBe(starSpectralColor(5800));
  });

  it('行星公开类别映射至互异的视觉档案且仅依赖 public kind', () => {
    const gas = planetKindProfile('gas_giant');
    const ice = planetKindProfile('ice');
    const lava = planetKindProfile('lava');
    const desert = planetKindProfile('desert');
    const terrestrial = planetKindProfile('terrestrial');
    expect(new Set([gas.kindCode, ice.kindCode, lava.kindCode, desert.kindCode, terrestrial.kindCode]).size).toBe(5);
    expect(lava.atmosphereColor).not.toBe(ice.atmosphereColor);
    expect(terrestrial.roughness).toBeLessThan(desert.roughness);
  });

  it('气态巨行星恒有环、类地无环、冰巨星按 planetId 确定性判定', () => {
    expect(systemHasRings('planet-1', 'gas_giant')).toBe(true);
    expect(systemHasRings('planet-2', 'terrestrial')).toBe(false);
    expect(systemHasRings('planet-3', 'lava')).toBe(false);
    expect(systemHasRings('ice-alpha', 'ice_giant')).toBe(systemHasRings('ice-alpha', 'ice_giant'));
  });

  it('SystemCameraFlyTo 平滑弧线飞行：中点抬升避开恒星、终点精确落位且可随时取消', () => {
    const from = computePlanetFocusPose({ position: new THREE.Vector3(24, 0, 0), radius: 1 });
    const to = computePlanetFocusPose({ position: new THREE.Vector3(-24, 0, 0), radius: 1.2 });
    const fly = new SystemCameraFlyTo();
    fly.start(from, to, 1000, SYSTEM_FLY_TO_DURATION_MS);
    expect(fly.active).toBe(true);

    const cam = new THREE.Vector3();
    const target = new THREE.Vector3();
    // 中点：线性插值 Y 约 4.95，弧线抬升后应高于线性中点，且 target 经过原点附近
    expect(fly.sample(1000 + SYSTEM_FLY_TO_DURATION_MS / 2, cam, target)).toBe(true);
    const linearMidY = (from.cameraPos.y + to.cameraPos.y) / 2;
    expect(cam.y).toBeGreaterThan(linearMidY + 1);
    expect(target.x).toBeCloseTo(0, 4);

    // 终点精确落位，active 归 false
    expect(fly.sample(1000 + SYSTEM_FLY_TO_DURATION_MS, cam, target)).toBe(true);
    expect(cam.distanceTo(to.cameraPos)).toBeLessThan(1e-5);
    expect(target.distanceTo(to.target)).toBeLessThan(1e-5);
    expect(fly.active).toBe(false);

    // 取消飞行后不再驱动
    const overview = computeSystemOverviewPose(35);
    fly.start(to, overview, 2000);
    expect(fly.active).toBe(true);
    fly.cancel();
    expect(fly.active).toBe(false);
    expect(fly.sample(2200, cam, target)).toBe(false);
  });

  it('恒星系键盘快捷键解析：1–9 聚焦、Space/R 重置、Esc 取消、Enter 进入，且不抢输入框/按钮/组合键', () => {
    const baseCtx = { planetCount: 3, hasSelectedPlanet: true, hasSelection: true };
    const mk = (key: string, overrides: Partial<KeyboardEvent> = {}) => ({
      key,
      code: key === ' ' ? 'Space' : `Key${key.toUpperCase()}`,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      target: document.createElement('div'),
      ...overrides,
    });

    expect(resolveSystemOrbitShortcut(mk('1'), baseCtx)).toEqual({ kind: 'focus-planet', index: 0 });
    expect(resolveSystemOrbitShortcut(mk('3'), baseCtx)).toEqual({ kind: 'focus-planet', index: 2 });
    expect(resolveSystemOrbitShortcut(mk('4'), baseCtx)).toBeNull();
    expect(resolveSystemOrbitShortcut(mk(' '), baseCtx)).toEqual({ kind: 'reset-view' });
    expect(resolveSystemOrbitShortcut(mk('r'), baseCtx)).toEqual({ kind: 'reset-view' });
    expect(resolveSystemOrbitShortcut(mk('R'), baseCtx)).toEqual({ kind: 'reset-view' });
    expect(resolveSystemOrbitShortcut(mk('Escape'), baseCtx)).toEqual({ kind: 'deselect' });
    expect(resolveSystemOrbitShortcut(mk('Escape'), { ...baseCtx, hasSelection: false })).toBeNull();
    expect(resolveSystemOrbitShortcut(mk('Enter'), baseCtx)).toEqual({ kind: 'enter-selected' });
    expect(resolveSystemOrbitShortcut(mk('Enter'), { ...baseCtx, hasSelectedPlanet: false })).toBeNull();

    // 组合键 / 输入框 / 焦点位于按钮或链接时不劫持
    expect(resolveSystemOrbitShortcut(mk('r', { ctrlKey: true }), baseCtx)).toBeNull();
    expect(resolveSystemOrbitShortcut(mk('1', { metaKey: true }), baseCtx)).toBeNull();
    expect(resolveSystemOrbitShortcut(mk('1', { target: document.createElement('input') }), baseCtx)).toBeNull();
    expect(resolveSystemOrbitShortcut(mk('Enter', { target: document.createElement('button') }), baseCtx)).toBeNull();
    expect(resolveSystemOrbitShortcut(mk(' ', { target: document.createElement('a') }), baseCtx)).toBeNull();
  });
});

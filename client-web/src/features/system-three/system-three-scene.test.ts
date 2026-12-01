import { describe, expect, it } from 'vitest';

import { planetKindProfile, starSpectralColor, systemHasRings } from './system-three-scene';

describe('SystemThreeScene 天体视觉参数（纯函数确定性）', () => {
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
});

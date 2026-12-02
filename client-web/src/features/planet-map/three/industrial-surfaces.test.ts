import { describe, expect, it } from 'vitest';
import { IndustrialSurfaces, industrialAnisotropy, setIndustrialAnisotropy, type SurfaceKey } from './industrial-surfaces';

describe('industrial hard-sci-fi surfaces and anisotropy control', () => {
  it('updates anisotropy across live and newly created surface pools with clamping', () => {
    const poolA = new IndustrialSurfaces();
    const titaniumA = poolA.get('titanium');
    const hazardA = poolA.get('hazard');

    setIndustrialAnisotropy(8);
    expect(industrialAnisotropy()).toBe(8);
    expect(titaniumA.map?.anisotropy).toBe(8);
    expect(titaniumA.normalMap?.anisotropy).toBe(8);
    expect(hazardA.map?.anisotropy).toBe(8);

    const poolB = new IndustrialSurfaces();
    expect(poolB.get('armorDark').map?.anisotropy).toBe(8);

    // 边界钳位 [1, 16]
    setIndustrialAnisotropy(64);
    expect(industrialAnisotropy()).toBe(16);
    expect(titaniumA.map?.anisotropy).toBe(16);
    setIndustrialAnisotropy(0);
    expect(industrialAnisotropy()).toBe(1);
    expect(poolB.get('armorDark').map?.anisotropy).toBe(1);

    // 恢复默认值
    setIndustrialAnisotropy(4);
    poolA.dispose();
    poolB.dispose();
  });

  it('keeps primary architectural hull surfaces matte enough to prevent grazing whiteout glare', () => {
    const surfaces = new IndustrialSurfaces();
    const opaqueHulls: SurfaceKey[] = ['titanium', 'armorDark', 'steel', 'panelLight', 'amberTrim', 'cobaltTrim', 'goldTrim', 'solarCell'];
    for (const key of opaqueHulls) {
      const mat = surfaces.get(key);
      // 程序纹理回退模式下 roughnessMap 接管 roughness=1；非程序贴图或 PBR 下 roughness >= 0.34。
      expect(mat.roughness, key).toBeGreaterThanOrEqual(0.34);
    }
    surfaces.dispose();
  });
});

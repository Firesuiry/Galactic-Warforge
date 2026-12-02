import * as THREE from 'three';
import { createOreDeposit, disposeOreDeposits, oreAssets, oreProfile, setOreDepositTime } from './ore-deposits';

// 扫描岩石在 jsdom 里没法真加载（fetch + Image）：用一个可辨识的替身网格，
// 验证「岩石类矿座改用扫描网格 + 金属类伴生件是闪点」这条契约。
vi.mock('./terrain/rock-meshes', () => {
  const geometry = new THREE.IcosahedronGeometry(1, 3);   // 320 面/块，远高于程序化岩块的 20 面
  geometry.translate(0, 0.5, 0);
  return {
    ROCK_MESH_NAMES: ['test_a'],
    preloadRockMeshes: () => Promise.resolve([
      { name: 'test_a', geometry, material: new THREE.MeshStandardMaterial(), faces: 1280 },
    ]),
  };
});

function meshes(group: THREE.Object3D) {
  const result: THREE.Mesh[] = [];
  group.traverse((object) => { if (object instanceof THREE.Mesh) result.push(object); });
  return result;
}

describe('ore deposits', () => {
  afterEach(() => disposeOreDeposits());

  it('picks distinct profiles for the catalog resource kinds', () => {
    expect(oreProfile('iron_ore').kind).toBe('rock');
    expect(oreProfile('silicon_ore').kind).toBe('crystal');
    expect(oreProfile('crude_oil').kind).toBe('liquid');
    expect(oreProfile('water').kind).toBe('liquid');
    expect(oreProfile('sulfuric_acid').kind).toBe('liquid');
    expect(oreProfile('log').kind).toBe('tree');
    expect(oreProfile('plant_fuel').kind).toBe('bush');
    // 未知稀有矿：走晶体变体，颜色来自物品配色表而不是随机色。
    expect(oreProfile('fire_ice').kind).toBe('crystal');
    expect(oreProfile('unknown_thing').kind).toBe('crystal');
  });

  it('shares geometry and materials between instances of the same kind (batchable)', () => {
    const first = createOreDeposit('iron_ore', { variant: 1 });
    const second = createOreDeposit('iron_ore', { variant: 1 });
    const [a] = meshes(first), [b] = meshes(second);
    expect(a.geometry).toBe(b.geometry);
    expect(a.material).toBe(b.material);
    // 不同 kind 不能共享。
    const copper = createOreDeposit('copper_ore', { variant: 1 });
    expect(meshes(copper)[0].geometry).not.toBe(a.geometry);
  });

  it('is deterministic for a given kind and variant', () => {
    const first = createOreDeposit('silicon_ore', { variant: 2 });
    const second = createOreDeposit('silicon_ore', { variant: 2 });
    const positions = (group: THREE.Group) => meshes(group).map(mesh => Array.from(mesh.geometry.attributes.position.array as Float32Array));
    expect(positions(first)).toEqual(positions(second));
  });

  it('keeps the outcrop below the belt deck without extreme non-uniform squash or normalMap when covered', () => {
    const open = createOreDeposit('stone_ore');
    const covered = createOreDeposit('stone_ore', { covered: true });
    const openHeight = new THREE.Box3().setFromObject(open).max.y;
    const coveredHeight = new THREE.Box3().setFromObject(covered).max.y;
    expect(coveredHeight).toBeLessThan(0.08);
    expect(coveredHeight).toBeLessThan(openHeight * 0.35);
    // 禁止 0.1 极端非均匀压扁，杜绝掠射角法线矩阵奇异与 Bloom NaN/Inf 爆屏。
    expect(covered.scale.y).toBeGreaterThanOrEqual(0.38);
    for (const mesh of meshes(covered)) {
      const mat = mesh.material as THREE.MeshStandardMaterial;
      expect(mat.normalMap).toBeNull();
      expect(mesh.castShadow).toBe(false);
      expect(mesh.receiveShadow).toBe(true);
    }
    // 液态井口被覆盖时同样使用安全比例（>= 0.38）且无 normalMap。
    const coveredOil = createOreDeposit('crude_oil', { covered: true });
    expect(coveredOil.scale.y).toBeGreaterThanOrEqual(0.38);
    for (const mesh of meshes(coveredOil)) {
      expect((mesh.material as THREE.MeshStandardMaterial).normalMap).toBeNull();
      expect(mesh.castShadow).toBe(false);
    }
  });

  it('disables shadow casting on low ground ores while keeping tall trees shadow-casting', () => {
    for (const kind of ['iron_ore', 'copper_ore', 'coal', 'stone_ore', 'silicon_ore', 'crude_oil', 'plant_fuel']) {
      for (const mesh of meshes(createOreDeposit(kind))) {
        expect(mesh.castShadow).toBe(false);
        expect(mesh.receiveShadow).toBe(true);
      }
    }
    for (const mesh of meshes(createOreDeposit('log'))) {
      expect(mesh.castShadow).toBe(true);
    }
  });

  it('drops the crystal/liquid layer when depleted and keeps a shared depleted material', () => {
    const full = createOreDeposit('silicon_ore');
    const depleted = createOreDeposit('silicon_ore', { depleted: true });
    expect(meshes(full)).toHaveLength(2);
    expect(meshes(depleted)).toHaveLength(1);
    expect(meshes(createOreDeposit('silicon_ore', { depleted: true }))[0].material).toBe(meshes(depleted)[0].material);
    expect(depleted.scale.y).toBeLessThan(1);
  });

  it('drives liquid shimmer from a freeze-safe time uniform', () => {
    const group = createOreDeposit('crude_oil');
    const material = meshes(group)[1].material as THREE.MeshStandardMaterial;
    expect(material.customProgramCacheKey()).toContain('ore-liquid-oil');
    const shader = { uniforms: {}, vertexShader: '#include <common>\n#include <begin_vertex>', fragmentShader: '#include <common>\n#include <emissivemap_fragment>' } as unknown as Parameters<typeof material.onBeforeCompile>[0];
    material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    expect(shader.uniforms.swOreTime).toBeDefined();
    setOreDepositTime(3.5);
    expect(shader.uniforms.swOreTime.value).toBe(3.5);
    setOreDepositTime(0);
    expect(shader.uniforms.swOreTime.value).toBe(0);
  });

  it('uses scanned Poly Haven rocks for stone/iron/copper/coal/titanium once loaded', async () => {
    // 扫描岩石异步加载：就绪后岩石类矿座改用 1 块真实扫描主岩 + 伴生碎岩（320+40=360 面，远高于程序化 140 面，
    // 同时大幅低于旧版 3 块叠加的 960 面），金属类（铁/铜/钛）的伴生件是闪点而不是第二块岩。
    const { preloadOreRocks, oreAssets: assets } = await import('./ore-deposits');
    await preloadOreRocks();
    const faces = (kind: string) => {
      const entry = assets(kind, 0) as unknown as { baseGeometry: THREE.BufferGeometry; accentGeometry: THREE.BufferGeometry };
      return (entry.baseGeometry.index?.count ?? entry.baseGeometry.attributes.position.count) / 3;
    };
    expect(faces('stone_ore')).toBeGreaterThan(300);
    expect(faces('stone_ore')).toBeLessThan(500);
    expect(faces('coal')).toBeGreaterThan(300);
    // 石矿伴生岩板为低面数棱角花岗岩片，不再额外叠第 4 块高面扫描岩。
    const stone = assets('stone_ore', 0) as unknown as { accentGeometry: THREE.BufferGeometry };
    const stoneAccent = (stone.accentGeometry.index?.count ?? stone.accentGeometry.attributes.position.count) / 3;
    expect(stoneAccent).toBeLessThan(150);
    // 被建筑压盖的矿点走低面数碎矿基床（< 120 面），不再在矿机底下渲染数千面扫描岩。
    const coveredStone = meshes(createOreDeposit('stone_ore', { covered: true }))[0].geometry;
    const coveredFaces = (coveredStone.index?.count ?? coveredStone.attributes.position.count) / 3;
    expect(coveredFaces).toBeLessThan(120);
    // 铁：矿座是扫描岩石，闪点是细碎八面体（三角数远小于矿座）。
    const iron = assets('iron_ore', 0) as unknown as { baseGeometry: THREE.BufferGeometry; accentGeometry: THREE.BufferGeometry };
    const ironAccent = (iron.accentGeometry.index?.count ?? iron.accentGeometry.attributes.position.count) / 3;
    expect(ironAccent).toBeLessThan(400);
    expect(faces('iron_ore')).toBeGreaterThan(300);
    // 钛矿按造型归到岩石类（不再用晶簇）。
    expect(oreProfile('titanium_ore').kind).toBe('rock');
  });

  it('reuses one asset cache entry per kind/variant and disposes it', () => {
    const a = oreAssets('coal', 0), b = oreAssets('coal', 0);
    expect(a).toBe(b);
    disposeOreDeposits();
    expect(oreAssets('coal', 0)).not.toBe(a);
  });
});

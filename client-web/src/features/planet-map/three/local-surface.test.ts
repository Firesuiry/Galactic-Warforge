import { it, expect } from 'vitest';
import * as THREE from 'three';
import type { PlanetSceneView } from '@shared/types';
import { createLocalSurface, createTerrainRelief } from './local-surface';
import { createPlanetSurface, setPlanetSurfaceFog, updatePlanetSurface } from './terrain';
import { normalTile, tileNormal } from './projection';

it('keeps the local surface on the sphere even when the scene carries authoritative height', () => {
  const planet: PlanetSceneView = {
    planet_id: 'p', discovered: true, tick: 1, surface: { topology: 'cube_sphere', face_size: 200 }, map_width: 600, map_height: 400,
    bounds: { x: 0, y: 0, width: 4, height: 4 },
    terrain: [['buildable', 'buildable', 'buildable', 'buildable'], ['buildable', 'blocked', 'buildable', 'buildable'], ['buildable', 'buildable', 'buildable', 'buildable'], ['buildable', 'buildable', 'buildable', 'buildable']],
    height: [[0, 0, 0, 0], [0, 1, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]],
    explored: [[true, true, true, true], [true, true, true, true], [true, true, true, true], [true, true, true, true]],
  };
  const mesh = createLocalSurface(planet, 100, new THREE.MeshStandardMaterial())!;
  expect(mesh).not.toBeNull();
  const positions = mesh.geometry.getAttribute('position');
  for (let i = 0; i < positions.count; i++) {
    expect(new THREE.Vector3().fromBufferAttribute(positions, i).length()).toBeCloseTo(100, 4);
  }
  mesh.geometry.dispose();
  mesh.material.dispose();
});

it('keeps a 10000² planet near-pole colony grounded within 2% of a tile height', () => {
  const p: PlanetSceneView = { planet_id:'p', discovered:true, tick:1, surface: { topology: 'cube_sphere' as const, face_size: 15000 / 3 }, map_width:15000, map_height:10000, bounds:{x:0,y:0,width:96,height:96} };
  const material = new THREE.MeshStandardMaterial();
  const mesh = createLocalSurface(p,100,material)!;
  for (const tile of [{x:10,y:10},{x:10.25,y:10.25},{x:40.4,y:30.6}]) {
    const normal = tileNormal(tile,5000);
    const ray = new THREE.Raycaster(normal.clone().multiplyScalar(101),normal.clone().negate());
    const hit = ray.intersectObject(mesh)[0];
    expect(hit).toBeDefined();
    const tileSize = 2*Math.PI*100/10000*Math.sqrt(1-normal.y*normal.y);
    expect(Math.abs(hit.point.length()-100)).toBeLessThan(tileSize*.02);
  }
  mesh.geometry.dispose(); material.dispose();
});

it('raises only explored rock cells, leaving buildable, water and uncharted cells on the sphere', () => {
  const planet: PlanetSceneView = {
    planet_id: 'p', discovered: true, tick: 1, surface: { topology: 'cube_sphere' as const, face_size: 12 / 3 }, map_width: 12, map_height: 8,
    bounds: { x: 0, y: 0, width: 4, height: 4 },
    terrain: [['buildable', 'buildable', 'buildable', 'buildable'], ['buildable', 'blocked', 'water', 'buildable'], ['buildable', 'buildable', 'blocked', 'buildable'], ['buildable', 'buildable', 'buildable', 'buildable']],
    explored: [[true, true, true, true], [true, true, true, true], [true, true, false, true], [true, true, true, true]],
  };
  const mesh = createTerrainRelief({ planet }, 100)!;
  expect(mesh).not.toBeNull();
  const positions = mesh.geometry.getAttribute('position');
  // 岩脊是连续掩码：抬升只出现在阻挡格及其一格过渡带内；离岩区两格以上的顶点严格在球面上。
  const rocks = new Set(['1:1', '2:2']);
  const nearRock = (tile: { x: number; y: number }, distance: number) =>
    [...rocks].some(key => {
      const [rx, ry] = key.split(':').map(Number);
      return Math.max(Math.abs(rx - tile.x), Math.abs(ry - tile.y)) <= distance;
    });
  let raised = 0, boundary = 0;
  for (let i = 0; i < positions.count; i++) {
    const point = new THREE.Vector3().fromBufferAttribute(positions, i);
    const tile = normalTile(point.clone().normalize(), 4);
    if (point.length() > 100.0001) {
      expect(nearRock(tile, 1)).toBe(true);
      raised++;
    } else {
      // 未抬升的顶点必须在数学球面上（可建造/水/未探索格）；岩区过渡带允许 < 1e-4 的残差。
      expect(Math.abs(point.length() - 100)).toBeLessThan(0.0001);
      boundary++;
    }
  }
  expect(raised).toBeGreaterThan(0);
  expect(boundary).toBeGreaterThan(0);
  const direction = tileNormal({ x: 1, y: 1 }, 4);
  expect(new THREE.Raycaster(direction.clone().multiplyScalar(200), direction.negate()).intersectObject(mesh)).toHaveLength(0);
  mesh.geometry.dispose(); mesh.material.dispose();
});

it('does not place raised terrain beneath authoritative resource entities', () => {
  const planet: PlanetSceneView = {
    planet_id: 'p', discovered: true, tick: 1, surface: { topology: 'cube_sphere' as const, face_size: 12 / 3 }, map_width: 12, map_height: 8,
    bounds: { x: 1, y: 1, width: 1, height: 1 }, terrain: [['blocked']], explored: [[true]],
    resources: [{ id: 'ore', planet_id: 'p', kind: 'iron_ore', behavior: 'finite', position: { x: 1, y: 1, z: 0 } }],
  };
  expect(createTerrainRelief({ planet }, 100)).toBeNull();
});

it('joins geometric face boundaries without atlas-spanning triangles and includes streamed neighbor patches',()=>{
  const n=512;
  const planet:PlanetSceneView={planet_id:'p',discovered:true,tick:1,surface: { topology: 'cube_sphere' as const, face_size: 3*n / 3 }, map_width:3*n,map_height:2*n,bounds:{x:n-2,y:n/2,width:4,height:4},surface_patches:[{bounds:{x:n+100,y:n,width:4,height:4}}]};
  const mesh=createLocalSurface(planet,100,new THREE.MeshStandardMaterial())!;
  const vertices=mesh.geometry.getAttribute('position'),indices=mesh.geometry.getIndex()!;
  const a=new THREE.Vector3(),b=new THREE.Vector3();
  for(let i=0;i<indices.count;i+=3) {
    a.fromBufferAttribute(vertices,indices.getX(i));
    b.fromBufferAttribute(vertices,indices.getX(i+1));
    expect(a.distanceTo(b)).toBeLessThan(.5);
  }
  const normal=tileNormal({x:n+101,y:n+1},n);
  expect(new THREE.Raycaster(normal.clone().multiplyScalar(101),normal.clone().negate()).intersectObject(mesh)).not.toHaveLength(0);
  mesh.geometry.dispose();mesh.material.dispose();
});

it('局部曲面与全球球面共用材质：迷雾图层开关同时作用于大行星的局部曲面', () => {
  const n = 512;
  const planet: PlanetSceneView = { planet_id: 'p', discovered: true, tick: 1, surface: { topology: 'cube_sphere' as const, face_size: n }, map_width: 3 * n, map_height: 2 * n, bounds: { x: 100, y: 100, width: 8, height: 8 } };
  const surface = createPlanetSurface(100);
  const shader = { uniforms: {}, vertexShader: '', fragmentShader: '' } as Parameters<typeof surface.material.onBeforeCompile>[0];
  surface.material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  // 大行星才会生成局部曲面（face_size × 3 > 512）；它复用全球球面的材质。
  const mesh = createLocalSurface(planet, 100, surface.material)!;
  expect(mesh.material).toBe(surface.material);
  setPlanetSurfaceFog(surface, false);
  expect(shader.uniforms.swFog.value).toBe(0);
  // setData 每次重建局部曲面后也要带上图层开关（scene.setData 传 fogLayer）。
  updatePlanetSurface(surface, { planet, fogLayer: true });
  expect(shader.uniforms.swFog.value).toBe(1);
  updatePlanetSurface(surface, { planet, fogLayer: false });
  expect(shader.uniforms.swFog.value).toBe(0);
  mesh.geometry.dispose();
  surface.geometry.dispose();
  surface.material.dispose();
});

it('按四档画质控制局部曲面网格密度并设置 renderOrder = -1 启用硬件 Early-Z 消除双倍 Overdraw', () => {
  const n = 512;
  const planet: PlanetSceneView = {
    planet_id: 'p', discovered: true, tick: 1,
    surface: { topology: 'cube_sphere' as const, face_size: n },
    map_width: 3 * n, map_height: 2 * n,
    bounds: { x: 100, y: 100, width: 140, height: 140 },
  };
  const surface = createPlanetSurface(100, 'balanced');
  const lowMesh = createLocalSurface(planet, 100, surface.material, 'low')!;
  const balMesh = createLocalSurface(planet, 100, surface.material, 'balanced')!;
  const highMesh = createLocalSurface(planet, 100, surface.material, 'high')!;
  const ultraMesh = createLocalSurface(planet, 100, surface.material, 'ultra')!;

  const triCount = (m: THREE.Mesh) => m.geometry.getIndex()!.count / 3;
  expect(triCount(lowMesh)).toBeLessThanOrEqual(64 * 64 * 2);
  expect(triCount(lowMesh)).toBeLessThan(triCount(balMesh));
  expect(triCount(balMesh)).toBeLessThan(triCount(highMesh));
  expect(triCount(highMesh)).toBeLessThan(triCount(ultraMesh));

  // 所有档位的局部曲面均早于基底球（renderOrder = 0）绘制，确保 Early-Z 剔除基底球重叠片元。
  for (const m of [lowMesh, balMesh, highMesh, ultraMesh]) {
    expect(m.renderOrder).toBe(-1);
    expect(m.renderOrder).toBeLessThan(surface.renderOrder);
  }
  expect(lowMesh.receiveShadow).toBe(false);
  expect(balMesh.receiveShadow).toBe(true);

  for (const m of [lowMesh, balMesh, highMesh, ultraMesh]) m.geometry.dispose();
  surface.geometry.dispose();
  surface.material.dispose();
});

it('低配局部曲面在 10000² 大星球极地附近依然保持 < 2% 格高贴地精度', () => {
  const p: PlanetSceneView = {
    planet_id: 'p', discovered: true, tick: 1,
    surface: { topology: 'cube_sphere' as const, face_size: 5000 },
    map_width: 15000, map_height: 10000,
    bounds: { x: 0, y: 0, width: 96, height: 96 },
  };
  const material = new THREE.MeshStandardMaterial();
  const mesh = createLocalSurface(p, 100, material, 'low')!;
  for (const tile of [{ x: 10, y: 10 }, { x: 40.4, y: 30.6 }]) {
    const normal = tileNormal(tile, 5000);
    const ray = new THREE.Raycaster(normal.clone().multiplyScalar(101), normal.clone().negate());
    const hit = ray.intersectObject(mesh)[0];
    expect(hit).toBeDefined();
    const tileSize = 2 * Math.PI * 100 / 10000 * Math.sqrt(1 - normal.y * normal.y);
    expect(Math.abs(hit.point.length() - 100)).toBeLessThan(tileSize * 0.02);
  }
  mesh.geometry.dispose();
  material.dispose();
});

import * as THREE from 'three';
import {
  FINISH_COLORS,
  SDF_SUPERSAMPLE,
  UNKNOWN_COLOR,
  buildAtlas,
  disposeAtlas,
  finishFlags,
  localSampler,
  type AtlasSet,
  type SurfaceSample,
} from './atlas';

function bytesOf(texture: THREE.DataTexture): Uint8Array {
  return texture.image.data as Uint8Array;
}

function expectAtlasBytesEqual(actual: AtlasSet, expected: AtlasSet) {
  expect(actual.color.image.width).toBe(expected.color.image.width);
  expect(actual.color.image.height).toBe(expected.color.image.height);
  expect(actual.sdf.image.width).toBe(expected.sdf.image.width);
  expect(actual.sdf.image.height).toBe(expected.sdf.image.height);
  expect(Buffer.from(bytesOf(actual.color)).equals(Buffer.from(bytesOf(expected.color)))).toBe(true);
  expect(Buffer.from(bytesOf(actual.properties)).equals(Buffer.from(bytesOf(expected.properties)))).toBe(true);
  expect(Buffer.from(bytesOf(actual.heat)).equals(Buffer.from(bytesOf(expected.heat)))).toBe(true);
  expect(Buffer.from(bytesOf(actual.sdf)).equals(Buffer.from(bytesOf(expected.sdf)))).toBe(true);
}

function sdfAtCellCentre(texture: THREE.DataTexture, cellX: number, cellY: number, channel: number) {
  const width = texture.image.width;
  const height = texture.image.height;
  const bytes = bytesOf(texture);
  const S = SDF_SUPERSAMPLE;
  const u = (cellX + 0.5) * S - 0.5;
  const v = (cellY + 0.5) * S - 0.5;
  const x0 = Math.floor(u);
  const y0 = Math.floor(v);
  const fx = u - x0;
  const fy = v - y0;
  const at = (x: number, y: number) => {
    const cx = Math.min(width - 1, Math.max(0, x));
    const cy = Math.min(height - 1, Math.max(0, y));
    return bytes[(cy * width + cx) * 4 + channel] / 255 - 0.5;
  };
  return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy)
    + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
}

/** 构造贴近真实星球的确定性世界采样函数（含水系、山脉、岩浆池、多土壤群落与探索前沿）。 */
function makeWorldSampler(options?: { unexploredCorner?: boolean; faceSize?: number }) {
  const unexploredCorner = options?.unexploredCorner ?? true;
  return (x: number, y: number): SurfaceSample => {
    if (unexploredCorner && x + y > 260) {
      return { terrain: 'water', explored: false, visible: false, height: 0.9 };
    }
    const h = (((x * 31 + y * 17) & 127) / 127);
    const wave = Math.sin(x * 0.17) + Math.cos(y * 0.13);
    let terrain = 'buildable';
    if (wave > 1.15) terrain = 'water';
    else if (wave < -1.25) terrain = 'blocked';
    else if (((x * 13 + y * 29) & 63) === 7) terrain = 'lava';
    else if (((x * 7 + y * 11) & 15) === 3) terrain = 'desert';
    else if (((x * 5 + y * 19) & 15) === 9) terrain = 'snow';
    return {
      terrain,
      explored: true,
      visible: ((x + y) & 3) !== 0,
      height: h,
    };
  };
}

describe('terrain atlas 4x4 SDF、缓存复用与平移增量', () => {
  it('SDF_SUPERSAMPLE 为 4，输出尺寸与单格保留、未知格信息诚实与边缘 clamp 均正确', () => {
    expect(SDF_SUPERSAMPLE).toBe(4);
    const width = 24;
    const height = 18;
    const atlas = buildAtlas({
      width,
      height,
      boundsX: 0,
      boundsY: 0,
      faceSize: 64,
      sample: (x, y) => {
        if (x === 0 && y === 0) return { terrain: 'water', explored: true, visible: true, height: 0.2 };
        if (x === width - 1 && y === height - 1) return { terrain: 'lava', explored: true, visible: true, height: 0.9 };
        if (x === 10 && y === 8) return { terrain: 'water', explored: true, visible: true };
        if (x === 14 && y === 9) return { terrain: 'lava', explored: false, visible: false, height: 1.0 };
        return { terrain: 'buildable', explored: true, visible: true, height: 0.4 };
      },
    });

    expect(atlas.color.image.width).toBe(width);
    expect(atlas.color.image.height).toBe(height);
    expect(atlas.properties.image.width).toBe(width);
    expect(atlas.heat.image.width).toBe(width);
    expect(atlas.sdf.image.width).toBe(width * 4);
    expect(atlas.sdf.image.height).toBe(height * 4);

    // 孤立 1 格水与四角边界格在 4×4 超采样下格心仍被保留在内侧（> 0.45）
    expect(sdfAtCellCentre(atlas.sdf, 10, 8, 0)).toBeGreaterThan(0.45);
    expect(sdfAtCellCentre(atlas.sdf, 9, 8, 0)).toBeLessThan(0.45);
    expect(sdfAtCellCentre(atlas.sdf, 0, 0, 0)).toBeGreaterThan(0.45);
    expect(sdfAtCellCentre(atlas.sdf, width - 1, height - 1, 2)).toBeGreaterThan(0.45);

    // 未探索格严格隐藏地形与高度（信息诚实）
    const hiddenIdx = (9 * width + 14) * 4;
    expect(Array.from(bytesOf(atlas.properties).slice(hiddenIdx, hiddenIdx + 4))).toEqual([0, 0, 0, 0]);
    expect(Array.from(bytesOf(atlas.heat).slice(hiddenIdx, hiddenIdx + 4))).toEqual([0, 0, 0, 0]);
    expect(sdfAtCellCentre(atlas.sdf, 14, 9, 2)).toBeLessThan(0);

    // 确认基础颜色/标志导出兼容
    expect(FINISH_COLORS.water).toBeDefined();
    expect(UNKNOWN_COLOR.length).toBe(3);
    expect(finishFlags('lava')).toEqual({ water: 0, rock: 1 });

    disposeAtlas(atlas);
  });

  it('内容级等价快路径：新采样函数但内容不变时直接复用纹理与场数据、零上传且安全 dispose', () => {
    const sampleA = makeWorldSampler();
    // 新建一个独立函数引用模拟每 1.2~5s 新 /scene JSON 对象
    const sampleB = (x: number, y: number) => ({ ...sampleA(x, y) });
    const opts = { width: 48, height: 48, boundsX: 20, boundsY: 16, faceSize: 512 };

    const first = buildAtlas({ ...opts, sample: sampleA });
    const versionsBefore = [first.color.version, first.properties.version, first.heat.version, first.sdf.version];
    const disposedSpies = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
    first.color.addEventListener('dispose', disposedSpies[0]);
    first.properties.addEventListener('dispose', disposedSpies[1]);
    first.heat.addEventListener('dispose', disposedSpies[2]);
    first.sdf.addEventListener('dispose', disposedSpies[3]);

    const second = buildAtlas({ ...opts, sample: sampleB, previous: first });

    // 纹理与场全部零拷贝复用，不递增 version（零 GPU 上传）
    expect(second.color).toBe(first.color);
    expect(second.properties).toBe(first.properties);
    expect(second.heat).toBe(first.heat);
    expect(second.sdf).toBe(first.sdf);
    expect(second.waterField).toBe(first.waterField);
    expect(second.rockField).toBe(first.rockField);
    expect(second.lavaField).toBe(first.lavaField);
    expect([second.color.version, second.properties.version, second.heat.version, second.sdf.version]).toEqual(versionsBefore);

    // 模拟 terrain.ts 无条件 disposeAtlas(previous)：旧壳释放不会销毁正在被 second 使用的纹理
    disposeAtlas(first);
    for (const spy of disposedSpies) expect(spy).not.toHaveBeenCalled();

    // 重复释放 first 幂等
    disposeAtlas(first);
    for (const spy of disposedSpies) expect(spy).not.toHaveBeenCalled();

    // 最终释放 second 时，四张纹理恰好各自 dispose 一次
    disposeAtlas(second);
    for (const spy of disposedSpies) expect(spy).toHaveBeenCalledOnce();
  });

  it('局部单格变更增量（含土壤子类型/边缘/仅可见或高度/探索前沿）与全量构建逐字节一致', () => {
    const width = 40;
    const height = 36;
    const base = makeWorldSampler();
    const opts = { width, height, boundsX: 12, boundsY: 8, faceSize: 512 };

    // 1. 仅改变同一土壤大类里的具体地形（buildable -> snow）：不能被误判为无变化，但 SDF 掩码未变可零重算复用
    let soilX = opts.boundsX;
    let soilY = opts.boundsY;
    for (let y = opts.boundsY; y < opts.boundsY + height; y++) {
      for (let x = opts.boundsX; x < opts.boundsX + width; x++) {
        if (base(x, y).terrain === 'buildable' && base(x, y).explored) {
          soilX = x;
          soilY = y;
          break;
        }
      }
    }
    let prev = buildAtlas({ ...opts, sample: base });
    const soilChanged = (x: number, y: number): SurfaceSample => (
      x === soilX && y === soilY ? { terrain: 'snow', explored: true, visible: true, height: 0.5 } : base(x, y)
    );
    const incSoil = buildAtlas({ ...opts, sample: soilChanged, previous: prev });
    const fullSoil = buildAtlas({ ...opts, sample: soilChanged });
    expectAtlasBytesEqual(incSoil, fullSoil);
    expect(incSoil.sdf).toBe(prev.sdf); // 土壤子类型切换不改变水/岩/熔岩掩码，SDF 零重算零上传
    disposeAtlas(prev);
    disposeAtlas(fullSoil);
    prev = incSoil;

    // 2. 仅改变 height 与 visible：SDF 保持原纹理且 version 不变
    const sdfVersionBefore = prev.sdf.version;
    const visChanged = (x: number, y: number): SurfaceSample => {
      const cell = soilChanged(x, y);
      return x === 30 && y === 20 ? { ...cell, visible: !cell.visible, height: 0.91 } : cell;
    };
    const incVis = buildAtlas({ ...opts, sample: visChanged, previous: prev });
    const fullVis = buildAtlas({ ...opts, sample: visChanged });
    expectAtlasBytesEqual(incVis, fullVis);
    expect(incVis.sdf).toBe(prev.sdf);
    expect(incVis.sdf.version).toBe(sdfVersionBefore);
    disposeAtlas(prev);
    disposeAtlas(fullVis);
    prev = incVis;

    // 3. 角落格改为岩浆 + 新探索一片未知格
    const cornerAndFog = (x: number, y: number): SurfaceSample => {
      if (x === opts.boundsX && y === opts.boundsY) return { terrain: 'lava', explored: true, visible: true, height: 0.8 };
      if (x === opts.boundsX + width - 1 && y === opts.boundsY + height - 1) return { terrain: 'water', explored: true, visible: true, height: 0.1 };
      return visChanged(x, y);
    };
    const incCorner = buildAtlas({ ...opts, sample: cornerAndFog, previous: prev });
    const fullCorner = buildAtlas({ ...opts, sample: cornerAndFog });
    expectAtlasBytesEqual(incCorner, fullCorner);
    disposeAtlas(prev);
    disposeAtlas(incCorner);
    disposeAtlas(fullCorner);
  });

  it('窗口平移重叠区复用：四方向、四斜向、变尺寸、跨面及夹杂内部变更均与全量构建逐字节一致', () => {
    const world = makeWorldSampler({ unexploredCorner: true });
    const baseOpts = { width: 64, height: 64, boundsX: 80, boundsY: 70, faceSize: 512 };

    const shifts: Array<{ label: string; dx: number; dy: number; w?: number; h?: number }> = [
      { label: '右移 18 格', dx: 18, dy: 0 },
      { label: '左移 18 格', dx: -18, dy: 0 },
      { label: '下移 16 格', dx: 0, dy: 16 },
      { label: '上移 16 格', dx: 0, dy: -16 },
      { label: '右下斜移 (+18, +14)', dx: 18, dy: 14 },
      { label: '左下斜移 (-18, +14)', dx: -18, dy: 14 },
      { label: '右上斜移 (+18, -14)', dx: 18, dy: -14 },
      { label: '左上斜移 (-18, -14)', dx: -18, dy: -14 },
      { label: '贴边缩窄平移 (+12, -10, 52×58)', dx: 12, dy: -10, w: 52, h: 58 },
    ];

    for (const s of shifts) {
      const prev = buildAtlas({ ...baseOpts, sample: world });
      const nextOpts = {
        width: s.w ?? baseOpts.width,
        height: s.h ?? baseOpts.height,
        boundsX: baseOpts.boundsX + s.dx,
        boundsY: baseOpts.boundsY + s.dy,
        faceSize: baseOpts.faceSize,
      };
      const shifted = buildAtlas({ ...nextOpts, sample: world, previous: prev });
      const fresh = buildAtlas({ ...nextOpts, sample: world });
      expectAtlasBytesEqual(shifted, fresh);
      disposeAtlas(prev);
      disposeAtlas(shifted);
      disposeAtlas(fresh);
    }

    // 平移的同时重叠区内部发生单格地形变化与探索变化
    const prev = buildAtlas({ ...baseOpts, sample: world });
    const mutatedWorld = (x: number, y: number): SurfaceSample => {
      if (x === 110 && y === 100) return { terrain: 'lava', explored: true, visible: true, height: 0.95 };
      if (x === 115 && y === 102) return { terrain: 'water', explored: true, visible: true, height: 0.1 };
      return world(x, y);
    };
    const nextOpts = { ...baseOpts, boundsX: baseOpts.boundsX + 16, boundsY: baseOpts.boundsY + 12 };
    const shiftedMut = buildAtlas({ ...nextOpts, sample: mutatedWorld, previous: prev });
    const freshMut = buildAtlas({ ...nextOpts, sample: mutatedWorld });
    expectAtlasBytesEqual(shiftedMut, freshMut);
    disposeAtlas(prev);
    disposeAtlas(shiftedMut);
    disposeAtlas(freshMut);

    // 跨立方体面边界平移（boundsX 跨过 faceSize = 64 接缝）
    const crossFacePrev = buildAtlas({ width: 48, height: 48, boundsX: 40, boundsY: 16, faceSize: 64, sample: world });
    const crossFaceShifted = buildAtlas({ width: 48, height: 48, boundsX: 52, boundsY: 20, faceSize: 64, sample: world, previous: crossFacePrev });
    const crossFaceFresh = buildAtlas({ width: 48, height: 48, boundsX: 52, boundsY: 20, faceSize: 64, sample: world });
    expectAtlasBytesEqual(crossFaceShifted, crossFaceFresh);
    disposeAtlas(crossFacePrev);
    disposeAtlas(crossFaceShifted);
    disposeAtlas(crossFaceFresh);
  });

  it('连续多次平移再回到原点，无状态漂移且与全量构建一致', () => {
    const world = makeWorldSampler();
    const base = { width: 64, height: 64, boundsX: 40, boundsY: 40, faceSize: 512 };
    const originFull = buildAtlas({ ...base, sample: world });
    let cur = buildAtlas({ ...base, sample: world });
    const path: Array<[number, number]> = [
      [56, 40], [72, 52], [72, 68], [56, 68], [40, 54], [40, 40],
    ];
    for (const [bx, by] of path) {
      const next = buildAtlas({ ...base, boundsX: bx, boundsY: by, sample: world, previous: cur });
      disposeAtlas(cur);
      cur = next;
    }
    expectAtlasBytesEqual(cur, originFull);
    disposeAtlas(cur);
    disposeAtlas(originFull);
  });

  it('128×128 窗口性能基准：首次全量与平移/局部/无变化增量保持稳定加速比', () => {
    const width = 128;
    const height = 128;
    const faceSize = 512;
    const gen = makeWorldSampler({ unexploredCorner: false });
    const gridSize = 256;
    const worldGrid: SurfaceSample[][] = Array.from({ length: gridSize }, (_, y) =>
      Array.from({ length: gridSize }, (_, x) => gen(x, y)),
    );
    const world = (x: number, y: number): SurfaceSample => worldGrid[y][x];

    // V8 预热（含首次缓冲池扩容与全量/平移/无变化/局部增量四条路径）
    const orig104 = worldGrid[104][104];
    const warm = buildAtlas({ width, height, boundsX: 40, boundsY: 40, faceSize, sample: world });
    const warmShift = buildAtlas({ width, height, boundsX: 64, boundsY: 40, faceSize, sample: world, previous: warm });
    const warmSame = buildAtlas({ width, height, boundsX: 64, boundsY: 40, faceSize, sample: world, previous: warmShift });
    worldGrid[104][104] = { terrain: 'lava', explored: true, visible: true, height: 0.7 };
    const warmLocal = buildAtlas({ width, height, boundsX: 64, boundsY: 40, faceSize, sample: world, previous: warmSame });
    worldGrid[104][104] = orig104;
    disposeAtlas(warm);
    disposeAtlas(warmShift);
    disposeAtlas(warmSame);
    disposeAtlas(warmLocal);

    // 1. 首次全量构建（取 5 次中位/最优值避免 CI 抖动）
    let firstBest = Infinity;
    let firstAtlas!: AtlasSet;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const a = buildAtlas({ width, height, boundsX: 40, boundsY: 40, faceSize, sample: world });
      const dt = performance.now() - t0;
      if (dt < firstBest) firstBest = dt;
      if (firstAtlas) disposeAtlas(firstAtlas);
      firstAtlas = a;
    }

    // 2. 无变化快路径
    let sameBest = Infinity;
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const next = buildAtlas({ width, height, boundsX: 40, boundsY: 40, faceSize, sample: world, previous: firstAtlas });
      const dt = performance.now() - t0;
      if (dt < sameBest) sameBest = dt;
      disposeAtlas(firstAtlas);
      firstAtlas = next;
    }

    // 3. 局部单格变更增量
    let localBest = Infinity;
    for (let i = 0; i < 8; i++) {
      const toggle = i % 2 === 0;
      worldGrid[104][104] = { terrain: toggle ? 'lava' : 'water', explored: true, visible: true, height: 0.7 };
      const t0 = performance.now();
      const next = buildAtlas({ width, height, boundsX: 40, boundsY: 40, faceSize, sample: world, previous: firstAtlas });
      const dt = performance.now() - t0;
      if (dt < localBest) localBest = dt;
      disposeAtlas(firstAtlas);
      firstAtlas = next;
    }
    worldGrid[104][104] = orig104;

    // 4. 窗口平移 24 格增量复用（来回平移）
    let panBest = Infinity;
    let panX = 40;
    for (let i = 0; i < 6; i++) {
      panX = i % 2 === 0 ? 64 : 40;
      const t0 = performance.now();
      const next = buildAtlas({ width, height, boundsX: panX, boundsY: 40, faceSize, sample: world, previous: firstAtlas });
      const dt = performance.now() - t0;
      if (dt < panBest) panBest = dt;
      disposeAtlas(firstAtlas);
      firstAtlas = next;
    }

    disposeAtlas(firstAtlas);

    console.log(
      `[atlas 128x128 bench] full=${firstBest.toFixed(2)}ms pan24=${panBest.toFixed(2)}ms singleCell=${localBest.toFixed(2)}ms unchanged=${sameBest.toFixed(2)}ms`,
    );

    // 全量单测并行执行时存在 CPU 争抢，兼顾绝对上限与相对 full 的加速比防护
    expect(firstBest).toBeLessThan(60);
    expect(panBest).toBeLessThan(Math.max(16, firstBest * 0.65));
    expect(localBest).toBeLessThan(Math.max(8, firstBest * 0.3));
    expect(sameBest).toBeLessThan(Math.max(4, firstBest * 0.15));
  });

  it('已 dispose 的旧图集传入 previous 时安全重建，不复用已销毁纹理', () => {
    const world = makeWorldSampler();
    const opts = { width: 24, height: 24, boundsX: 0, boundsY: 0, faceSize: 128 };
    const dead = buildAtlas({ ...opts, sample: world });
    const deadSdf = dead.sdf;
    disposeAtlas(dead);

    const rebuilt = buildAtlas({ ...opts, sample: world, previous: dead });
    expect(rebuilt.sdf === deadSdf).toBe(false);
    const fresh = buildAtlas({ ...opts, sample: world });
    expectAtlasBytesEqual(rebuilt, fresh);
    disposeAtlas(rebuilt);
    disposeAtlas(fresh);
  });

  it('同窗口局部水/岩浆增删（面内 ROI 增量与面缝跨面回退）与全量构建逐字节一致', () => {
    const world = makeWorldSampler({ unexploredCorner: false });
    // 1) 面内局部 ROI：64×64 窗口远离面缝，交替新增与移除水/岩浆
    const innerOpts = { width: 64, height: 64, boundsX: 32, boundsY: 32, faceSize: 256 };
    let prev = buildAtlas({ ...innerOpts, sample: world });
    const addLava = (x: number, y: number): SurfaceSample => (
      x === 64 && y === 64 ? { terrain: 'lava', explored: true, visible: true, height: 0.4 } : world(x, y)
    );
    const incAdd = buildAtlas({ ...innerOpts, sample: addLava, previous: prev });
    const fullAdd = buildAtlas({ ...innerOpts, sample: addLava });
    expectAtlasBytesEqual(incAdd, fullAdd);
    disposeAtlas(prev);
    disposeAtlas(fullAdd);

    const removeToWater = (x: number, y: number): SurfaceSample => (
      x === 64 && y === 64 ? { terrain: 'water', explored: true, visible: true, height: 0.4 } : world(x, y)
    );
    const incSwap = buildAtlas({ ...innerOpts, sample: removeToWater, previous: incAdd });
    const fullSwap = buildAtlas({ ...innerOpts, sample: removeToWater });
    expectAtlasBytesEqual(incSwap, fullSwap);
    disposeAtlas(incAdd);
    disposeAtlas(fullSwap);

    const incRevert = buildAtlas({ ...innerOpts, sample: world, previous: incSwap });
    const fullRevert = buildAtlas({ ...innerOpts, sample: world });
    expectAtlasBytesEqual(incRevert, fullRevert);
    disposeAtlas(incSwap);
    disposeAtlas(incRevert);
    disposeAtlas(fullRevert);

    // 2) 面缝跨面回退：在 faceSize=64 面缝（x=63 / x=64）处变更岩浆，验证跨面距离场回退精确一致
    const seamOpts = { width: 40, height: 32, boundsX: 48, boundsY: 16, faceSize: 64 };
    const seamBase = buildAtlas({ ...seamOpts, sample: world });
    const seamMut = (x: number, y: number): SurfaceSample => (
      x === 63 && y === 30 ? { terrain: 'lava', explored: true, visible: true, height: 0.8 } : world(x, y)
    );
    const seamInc = buildAtlas({ ...seamOpts, sample: seamMut, previous: seamBase });
    const seamFull = buildAtlas({ ...seamOpts, sample: seamMut });
    expectAtlasBytesEqual(seamInc, seamFull);
    disposeAtlas(seamBase);
    disposeAtlas(seamInc);
    disposeAtlas(seamFull);
  });

  it('localSampler 正确读取主窗口与 surface_patches 的地形、迷雾与高度', () => {
    const planet = {
      planet_id: 'p1',
      discovered: true,
      tick: 1,
      surface: { topology: 'cube_sphere' as const, face_size: 64 },
      map_width: 192,
      map_height: 128,
      bounds: { x: 10, y: 10, width: 2, height: 2 },
      terrain: [['water', 'buildable'], ['blocked', 'lava']],
      explored: [[true, true], [true, false]],
      visible: [[true, false], [true, false]],
      height: [[0.2, 0.4], [0.6, 0.8]],
      surface_patches: [{
        bounds: { x: 50, y: 20, width: 1, height: 1 },
        terrain: [['lava']],
        explored: [[true]],
        visible: [[true]],
        height: [[0.9]],
      }],
    };
    const sample = localSampler(planet, planet);
    expect(sample(10, 10)).toEqual({ terrain: 'water', explored: true, visible: true, height: 0.2 });
    expect(sample(11, 11)).toEqual({ terrain: 'lava', explored: false, visible: false, height: 0.8 });
    expect(sample(50, 20)).toEqual({ terrain: 'lava', explored: true, visible: true, height: 0.9 });
  });
});

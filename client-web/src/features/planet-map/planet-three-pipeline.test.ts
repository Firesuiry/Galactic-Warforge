import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  disposeRockMeshes,
  hasLoadedRockMeshes,
  scheduleDeferredRockMeshes,
} from './three/terrain/rock-meshes';

const PLANET_SCENE_SRC = readFileSync(resolve(__dirname, 'planet-three-scene.ts'), 'utf8');
const SYSTEM_SCENE_SRC = readFileSync(resolve(__dirname, '../system-three/system-three-scene.ts'), 'utf8');

describe('3D WebGL 渲染管线与截图/预加载护栏', () => {
  afterEach(() => {
    vi.useRealTimers();
    disposeRockMeshes([]);
  });

  it('行星与星系场景默认关闭 preserveDrawingBuffer，且 capture() 同步渲染当前帧', () => {
    expect(PLANET_SCENE_SRC).toContain('preserveDrawingBuffer: false');
    expect(PLANET_SCENE_SRC).not.toContain('preserveDrawingBuffer: true');
    expect(SYSTEM_SCENE_SRC).toContain('preserveDrawingBuffer: false');
    expect(SYSTEM_SCENE_SRC).not.toContain('preserveDrawingBuffer: true');

    // capture() 必须在返回 domElement 前按档位同步渲染
    expect(PLANET_SCENE_SRC).toMatch(/capture\(\)\s*\{[\s\S]*?this\.renderFrame\(\);[\s\S]*?return this\.renderer\.domElement;/);
    expect(SYSTEM_SCENE_SRC).toMatch(/capture\(\)\s*\{[\s\S]*?this\.composer\.render\(\);[\s\S]*?return this\.renderer\.domElement;/);
  });

  it('low 档走 renderer.render() 直出并关闭阴影映射，高档位走 composer.render()', () => {
    expect(PLANET_SCENE_SRC).toMatch(/private renderFrame\(\)\s*\{[\s\S]*?if\s*\(this\.settings\.useComposer\)\s*\{[\s\S]*?this\.composer\.render\(\);[\s\S]*?\}\s*else\s*\{[\s\S]*?this\.renderer\.render\(this\.scene,\s*this\.camera\);/);
    expect(PLANET_SCENE_SRC).toContain('const shadowsEnabled = settings.shadowMapSize > 0;');
    expect(PLANET_SCENE_SRC).toContain('this.renderer.shadowMap.enabled = shadowsEnabled;');
    expect(PLANET_SCENE_SRC).toContain('this.sunlight.castShadow = shadowsEnabled;');
  });

  it('启动期不再全量预热 IndustrialModels.preload()，改为按实体按需加载 + 非 low 空闲分批懒加载', () => {
    expect(PLANET_SCENE_SRC).not.toContain('IndustrialModels.preload(');
    expect(PLANET_SCENE_SRC).toContain('IndustrialModels.ensureGltfTypes(');
    expect(PLANET_SCENE_SRC).toContain('IndustrialModels.scheduleIdleGltf(');
    expect(PLANET_SCENE_SRC).toContain('scheduleDeferredRockMeshes(');
  });

  it('scheduleDeferredRockMeshes 延迟启动且取消后不触发任何网络拉取', async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const handle = scheduleDeferredRockMeshes({ delayMs: 800 });
    await vi.advanceTimersByTimeAsync(300);
    expect(fetchSpy).not.toHaveBeenCalled();

    handle.cancel();
    const result = await handle.promise;
    expect(result).toEqual([]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(hasLoadedRockMeshes()).toBe(false);
    vi.unstubAllGlobals();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLANET_RENDER_QUALITIES,
  PLANET_RENDER_QUALITY_META,
  RENDER_QUALITY_STORAGE_KEY,
  isSoftwareWebGLRenderer,
  nextPlanetRenderQuality,
  parseRenderQuality,
  readPlanetRenderQuality,
  renderQualitySettings,
  setPlanetRenderQuality,
  subscribePlanetRenderQuality,
} from './render-quality';

describe('planet rendering budget (4 tiers)', () => {
  beforeEach(() => {
    localStorage.clear();
    window.history.replaceState({}, '', '/');
    delete document.documentElement.dataset.renderQuality;
  });

  afterEach(() => {
    localStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('parses all four tiers and falls back to balanced for absent or invalid values', () => {
    expect(PLANET_RENDER_QUALITIES).toEqual(['low', 'balanced', 'high', 'ultra']);
    expect(parseRenderQuality(null)).toBe('balanced');
    expect(parseRenderQuality('invalid')).toBe('balanced');
    expect(parseRenderQuality('low')).toBe('low');
    expect(parseRenderQuality('balanced')).toBe('balanced');
    expect(parseRenderQuality('high')).toBe('high');
    expect(parseRenderQuality('ultra')).toBe('ultra');
    expect(nextPlanetRenderQuality('low')).toBe('balanced');
    expect(nextPlanetRenderQuality('balanced')).toBe('high');
    expect(nextPlanetRenderQuality('high')).toBe('ultra');
    expect(nextPlanetRenderQuality('ultra')).toBe('low');
    expect(PLANET_RENDER_QUALITY_META.low.label).toBe('低配（流畅）');
    expect(PLANET_RENDER_QUALITY_META.balanced.label).toBe('中配（均衡）');
    expect(PLANET_RENDER_QUALITY_META.high.label).toBe('高配（高清）');
    expect(PLANET_RENDER_QUALITY_META.ultra.label).toBe('极高（极致）');
  });

  it('configures low tier for direct rendering (no composer, no shadows, 1.0 DPR)', () => {
    expect(renderQualitySettings('low', 1920, 3, 4)).toEqual({
      pixelRatio: 1,
      samples: 0,
      useComposer: false,
      shadowMapSize: 0,
      bloom: false,
      ao: 'off',
      grade: false,
      flare: false,
      softShadows: false,
      envSize: 128,
      cloudShadows: false,
      chromaticAberration: false,
      smaa: false,
      anisotropy: 1,
    });
  });

  it('configures balanced tier for 1.25 DPR, 1024 hard shadows, no GTAO/SMAA', () => {
    const expectedBalanced = {
      pixelRatio: 1.25,
      samples: 0,
      useComposer: true,
      shadowMapSize: 1024,
      bloom: true,
      ao: 'off' as const,
      grade: true,
      flare: false,
      softShadows: false,
      envSize: 256,
      cloudShadows: true,
      chromaticAberration: false,
      smaa: false,
      anisotropy: 4,
    };
    expect(renderQualitySettings('balanced', 1920, 3, 4)).toEqual(expectedBalanced);
    expect(renderQualitySettings('balanced', 390, 3, 4)).toEqual(expectedBalanced);
  });

  it('configures high and ultra tiers progressively for discrete and flagship GPUs', () => {
    expect(renderQualitySettings('high', 1920, 3, 4)).toEqual({
      pixelRatio: 1.5,
      samples: 0,
      useComposer: true,
      shadowMapSize: 2048,
      bloom: true,
      ao: 'half',
      grade: true,
      flare: true,
      softShadows: true,
      envSize: 256,
      cloudShadows: true,
      chromaticAberration: false,
      smaa: true,
      anisotropy: 8,
    });
    expect(renderQualitySettings('ultra', 1920, 3, 4)).toEqual({
      pixelRatio: 2,
      samples: 0,
      useComposer: true,
      shadowMapSize: 4096,
      bloom: true,
      ao: 'full',
      grade: true,
      flare: true,
      softShadows: true,
      envSize: 512,
      cloudShadows: true,
      chromaticAberration: true,
      smaa: true,
      anisotropy: 16,
    });
    expect(renderQualitySettings('ultra', 1920, 1, 0).samples).toBe(0);
  });

  it('gracefully degrades balanced/low on software WebGL while honoring explicit high/ultra', () => {
    const swLow = renderQualitySettings('low', 1920, 2, 4, { software: true });
    expect(swLow.useComposer).toBe(false);
    expect(swLow.shadowMapSize).toBe(0);

    const swBalanced = renderQualitySettings('balanced', 1920, 2, 4, { software: true });
    expect(swBalanced).toEqual({
      pixelRatio: 1,
      samples: 0,
      useComposer: true,
      shadowMapSize: 1024,
      bloom: false,
      ao: 'off',
      grade: true,
      flare: false,
      softShadows: false,
      envSize: 128,
      cloudShadows: false,
      chromaticAberration: false,
      smaa: false,
      anisotropy: 2,
    });

    const swHigh = renderQualitySettings('high', 1920, 2, 4, { software: true });
    expect(swHigh.ao).toBe('half');
    expect(swHigh.bloom).toBe(true);
    expect(swHigh.anisotropy).toBe(8);

    const swUltra = renderQualitySettings('ultra', 1920, 2, 4, { software: true });
    expect(swUltra.ao).toBe('full');
    expect(swUltra.shadowMapSize).toBe(4096);
    expect(swUltra.anisotropy).toBe(16);
  });

  it('persists quality, syncs documentElement.dataset.renderQuality, and broadcasts to subscribers', () => {
    const seen: string[] = [];
    const unsubscribe = subscribePlanetRenderQuality((q) => seen.push(q));
    try {
      expect(readPlanetRenderQuality()).toBe('balanced');
      expect(document.documentElement.dataset.renderQuality).toBe('balanced');

      setPlanetRenderQuality('low');
      expect(localStorage.getItem(RENDER_QUALITY_STORAGE_KEY)).toBe('low');
      expect(document.documentElement.dataset.renderQuality).toBe('low');
      expect(readPlanetRenderQuality()).toBe('low');

      setPlanetRenderQuality('ultra');
      expect(localStorage.getItem(RENDER_QUALITY_STORAGE_KEY)).toBe('ultra');
      expect(document.documentElement.dataset.renderQuality).toBe('ultra');
      expect(seen).toEqual(['low', 'ultra']);

      // URL 带 ?quality= 时，显式切换同步更新 URL 参数使刷新后保持选择
      window.history.replaceState({}, '', '/planet/p-1?quality=high');
      expect(readPlanetRenderQuality()).toBe('high');
      expect(document.documentElement.dataset.renderQuality).toBe('high');
      setPlanetRenderQuality('low');
      expect(new URLSearchParams(window.location.search).get('quality')).toBe('low');
      expect(readPlanetRenderQuality()).toBe('low');
    } finally {
      unsubscribe();
    }
  });

  it('syncs cross-tab storage events to subscribers and dataset', () => {
    const listener = vi.fn();
    const unsubscribe = subscribePlanetRenderQuality(listener);
    try {
      window.dispatchEvent(new StorageEvent('storage', { key: RENDER_QUALITY_STORAGE_KEY, newValue: 'high' }));
      expect(listener).toHaveBeenCalledWith('high');
      expect(document.documentElement.dataset.renderQuality).toBe('high');
    } finally {
      unsubscribe();
    }
  });

  it('detects SwiftShader / llvmpipe via WebGL renderer info safely', () => {
    const fakeGl = (name: string) => ({
      RENDERER: 0x1f01,
      getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 0x9246 }),
      getParameter: () => name,
    }) as unknown as WebGL2RenderingContext;
    expect(isSoftwareWebGLRenderer(fakeGl('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)))'))).toBe(true);
    expect(isSoftwareWebGLRenderer(fakeGl('llvmpipe (LLVM 15.0.7, 256 bits)'))).toBe(true);
    expect(isSoftwareWebGLRenderer(fakeGl('ANGLE (NVIDIA, Vulkan 1.3 (NVIDIA GeForce RTX 2080 Ti))'))).toBe(false);
    expect(isSoftwareWebGLRenderer(null)).toBe(false);
  });
});

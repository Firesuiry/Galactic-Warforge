import { describe, expect, it } from 'vitest';
import { isSoftwareWebGLRenderer, parseRenderQuality, renderQualitySettings } from './render-quality';

describe('planet rendering budget', () => {
  it('falls back to balanced for absent or invalid saved settings', () => {
    expect(parseRenderQuality(null)).toBe('balanced');
    expect(parseRenderQuality('ultra')).toBe('balanced');
    expect(parseRenderQuality('high')).toBe('high');
  });

  it('caps mobile offscreen pixel count and keeps multisample off (GTAO 需要可解析的深度)', () => {
    const mobile = renderQualitySettings('balanced', 390, 3, 4);
    expect(mobile).toEqual({
      pixelRatio: 1.25, samples: 0, shadowMapSize: 1024, bloom: true,
      ao: 'half', grade: true, flare: false, softShadows: true, envSize: 256,
      cloudShadows: true, chromaticAberration: false, smaa: true, anisotropy: 8,
    });
    // 三档都走 SMAA：composer 目标不开 MSAA，抗锯齿由后处理链的 SMAA 负责。
    expect(renderQualitySettings('balanced', 1920, 3, 4).samples).toBe(0);
  });

  it('respects hardware limits and keeps high resolution explicitly opt-in', () => {
    expect(renderQualitySettings('high', 390, 3, 2)).toEqual({
      pixelRatio: 2, samples: 0, shadowMapSize: 4096, bloom: true,
      ao: 'full', grade: true, flare: true, softShadows: true, envSize: 512,
      cloudShadows: true, chromaticAberration: true, smaa: true, anisotropy: 16,
    });
    expect(renderQualitySettings('high', 1920, 1, 0).samples).toBe(0);
    expect(renderQualitySettings('low', 1920, 3, 4)).toEqual({
      pixelRatio: 1, samples: 0, shadowMapSize: 1024, bloom: false,
      ao: 'off', grade: true, flare: false, softShadows: false, envSize: 128,
      cloudShadows: false, chromaticAberration: false, smaa: true, anisotropy: 2,
    });
  });

  it('low 档保留便宜但出效果的项，重负载效果按档位递进', () => {
    for (const quality of ['low', 'balanced', 'high'] as const) {
      const settings = renderQualitySettings(quality, 1200, 1, 4);
      expect(settings.grade).toBe(true);
    }
    expect(renderQualitySettings('low', 1200, 1, 4).ao).toBe('off');
    expect(renderQualitySettings('balanced', 1200, 1, 4).ao).toBe('half');
    expect(renderQualitySettings('high', 1200, 1, 4).ao).toBe('full');
    expect(renderQualitySettings('balanced', 1200, 1, 4).flare).toBe(false);
    expect(renderQualitySettings('high', 1200, 1, 4).flare).toBe(true);
    expect(renderQualitySettings('low', 1200, 1, 4).cloudShadows).toBe(false);
    expect(renderQualitySettings('balanced', 1200, 1, 4).cloudShadows).toBe(true);
    expect(renderQualitySettings('balanced', 1200, 1, 4).chromaticAberration).toBe(false);
    expect(renderQualitySettings('high', 1200, 1, 4).chromaticAberration).toBe(true);
  });

  it('gracefully degrades balanced/low on software WebGL while still honoring explicit high', () => {
    const swBalanced = renderQualitySettings('balanced', 1920, 2, 4, { software: true });
    expect(swBalanced).toEqual({
      pixelRatio: 1, samples: 0, shadowMapSize: 1024, bloom: false,
      ao: 'off', grade: true, flare: false, softShadows: false, envSize: 128,
      cloudShadows: false, chromaticAberration: false, smaa: false, anisotropy: 2,
    });
    const swHigh = renderQualitySettings('high', 1920, 2, 4, { software: true });
    expect(swHigh.ao).toBe('full');
    expect(swHigh.bloom).toBe(true);
    expect(swHigh.anisotropy).toBe(16);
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

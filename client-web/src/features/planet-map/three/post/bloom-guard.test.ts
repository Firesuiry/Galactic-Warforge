import * as THREE from 'three';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { describe, expect, it } from 'vitest';

import { BLOOM_MAX_HDR_RADIANCE, hardenBloomHighPass, hardenOutputPass } from './bloom-guard';

describe('HDR bloom & output NaN/Inf/spike guard', () => {
  it('patches UnrealBloomPass high-pass shader idempotently with finite check and 16.0 radiance cap', () => {
    const bloom = new UnrealBloomPass(new THREE.Vector2(16, 16), 0.44, 0.42, 1.2);
    expect(hardenBloomHighPass(bloom)).toBe(true);
    const internals = bloom as unknown as {
      highPassUniforms: Record<string, { value: unknown }>;
      materialHighPassFilter: { uniforms: Record<string, { value: unknown }>; fragmentShader: string };
    };
    const shader = internals.materialHighPassFilter.fragmentShader;
    expect(shader).toContain('swSanitizeBloomHdr');
    expect(shader).toContain('isnan( c.r ) || isinf( c.r )');
    expect(shader).toContain('texel.rgb = swSanitizeBloomHdr( texel.rgb, swBloomMaxRadiance );');
    expect(internals.materialHighPassFilter.uniforms.swBloomMaxRadiance.value).toBe(BLOOM_MAX_HDR_RADIANCE);
    expect(internals.highPassUniforms.swBloomMaxRadiance.value).toBe(16);

    // 幂等：重复调用不会重复拼接 helper，且允许覆盖上限。
    expect(hardenBloomHighPass(bloom, 12)).toBe(true);
    expect(internals.materialHighPassFilter.fragmentShader.match(/vec3 swSanitizeBloomHdr/g)).toHaveLength(1);
    expect(internals.materialHighPassFilter.uniforms.swBloomMaxRadiance.value).toBe(12);
    bloom.dispose();
  });

  it('patches OutputPass RawShaderMaterial with GLSL-100-safe IEEE finite guard before tone mapping', () => {
    const pass = new OutputPass();
    expect(hardenOutputPass(pass)).toBe(true);
    const shader = (pass as unknown as { material: { fragmentShader: string } }).material.fragmentShader;
    expect(shader).toContain('gl_FragColor.r >= 0.0 && gl_FragColor.r <= 65000.0');
    // OutputPass 是 RawShaderMaterial（GLSL ES 1.00），绝不能出现 GLSL 300 专属 isnan/isinf。
    expect(shader).not.toContain('isnan(');
    expect(shader).not.toContain('isinf(');
    // 幂等校验
    expect(hardenOutputPass(pass)).toBe(true);
    expect(shader.match(/gl_FragColor\.r <= 65000\.0/g)).toHaveLength(1);
    pass.dispose();
  });
});

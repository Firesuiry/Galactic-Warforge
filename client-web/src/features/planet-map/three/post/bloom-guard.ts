import type { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import type { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';

/**
 * Bloom 高通提取上限（线性 HDR 辐射度）：
 * 远高于所有合法自发光档位（`EMISSIVE_TIERS.weapon = 4.0` 与太阳日冕），
 * 同时截断任何极端 HalfFloat 尖峰（如 `65504`）与 `NaN`/`Inf`，防止单颗异常像素污染 5 级高斯金字塔导致整屏泛蓝/泛白。
 */
export const BLOOM_MAX_HDR_RADIANCE = 16.0;

const BLOOM_SANITIZE_HELPER = /* glsl */ `
uniform float swBloomMaxRadiance;

vec3 swSanitizeBloomHdr( vec3 c, float maxRadiance ) {
  #if __VERSION__ >= 300
    c = vec3(
      ( isnan( c.r ) || isinf( c.r ) ) ? 0.0 : max( c.r, 0.0 ),
      ( isnan( c.g ) || isinf( c.g ) ) ? 0.0 : max( c.g, 0.0 ),
      ( isnan( c.b ) || isinf( c.b ) ) ? 0.0 : max( c.b, 0.0 )
    );
  #else
    c = vec3(
      ( c.r >= 0.0 && c.r <= 65000.0 ) ? c.r : 0.0,
      ( c.g >= 0.0 && c.g <= 65000.0 ) ? c.g : 0.0,
      ( c.b >= 0.0 && c.b <= 65000.0 ) ? c.b : 0.0
    );
  #endif
  float peak = max( c.r, max( c.g, c.b ) );
  if ( peak > maxRadiance ) {
    c *= maxRadiance / peak;
  }
  return c;
}
`;

const OUTPUT_SANITIZE_SNIPPET = /* glsl */ `
gl_FragColor = texture2D( tDiffuse, vUv );
// OutputPass 是 RawShaderMaterial（GLSL ES 1.00），用 IEEE 范围判断在 ACES 色调映射前拦截 NaN/Inf，
// 防止 Inf/Inf 产生 NaN 像素并顺带保护下游 SMAAPass 边缘检测。
gl_FragColor.rgb = vec3(
  ( gl_FragColor.r >= 0.0 && gl_FragColor.r <= 65000.0 ) ? gl_FragColor.r : 0.0,
  ( gl_FragColor.g >= 0.0 && gl_FragColor.g <= 65000.0 ) ? gl_FragColor.g : 0.0,
  ( gl_FragColor.b >= 0.0 && gl_FragColor.b <= 65000.0 ) ? gl_FragColor.b : 0.0
);
`;

interface BloomHighPassInternals {
  highPassUniforms?: Record<string, { value: unknown }>;
  materialHighPassFilter?: {
    uniforms: Record<string, { value: unknown }>;
    fragmentShader: string;
    needsUpdate: boolean;
  };
}

/**
 * 加固 `UnrealBloomPass` 高通提取着色器：零额外 Pass / RT 开销，在进入 5 级 Mip 高斯模糊前
 * 拦截 `NaN`/`Inf`/负值并按保色相方式将峰值辐射度压至 `maxRadiance` 以内。
 */
export function hardenBloomHighPass(bloom: UnrealBloomPass, maxRadiance = BLOOM_MAX_HDR_RADIANCE): boolean {
  const internals = bloom as unknown as BloomHighPassInternals;
  const material = internals.materialHighPassFilter;
  if (!material || typeof material.fragmentShader !== 'string') return false;
  const uniform = { value: maxRadiance };
  material.uniforms.swBloomMaxRadiance = uniform;
  if (internals.highPassUniforms) {
    internals.highPassUniforms.swBloomMaxRadiance = uniform;
  }
  if (material.fragmentShader.includes('swSanitizeBloomHdr')) {
    return true;
  }
  const texelLine = 'vec4 texel = texture2D( tDiffuse, vUv );';
  if (!material.fragmentShader.includes(texelLine) || !material.fragmentShader.includes('void main()')) {
    return false;
  }
  material.fragmentShader = material.fragmentShader
    .replace('void main()', `${BLOOM_SANITIZE_HELPER}\nvoid main()`)
    .replace(
      texelLine,
      `${texelLine}\n\t\t\ttexel.rgb = swSanitizeBloomHdr( texel.rgb, swBloomMaxRadiance );`,
    );
  material.needsUpdate = true;
  return true;
}

interface OutputPassInternals {
  material?: {
    fragmentShader: string;
    needsUpdate: boolean;
  };
}

/**
 * 加固 `OutputPass`（ACES 色调映射前拦截非有限 HDR 像素，兼容 GLSL ES 1.00 RawShaderMaterial）。
 */
export function hardenOutputPass(outputPass: OutputPass): boolean {
  const internals = outputPass as unknown as OutputPassInternals;
  const material = internals.material;
  if (!material || typeof material.fragmentShader !== 'string') return false;
  if (material.fragmentShader.includes('gl_FragColor.r <= 65000.0')) {
    return true;
  }
  const sampleLine = 'gl_FragColor = texture2D( tDiffuse, vUv );';
  if (!material.fragmentShader.includes(sampleLine)) return false;
  material.fragmentShader = material.fragmentShader.replace(sampleLine, OUTPUT_SANITIZE_SNIPPET.trim());
  material.needsUpdate = true;
  return true;
}

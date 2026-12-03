import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import {
  AtmosphericFog,
  FOG_HORIZON_LINEAR,
  FOG_TUNING,
  SPECULAR_AA_PATCH,
  SPECULAR_GLARE_GUARD,
  canReceiveFog,
  createFogUniforms,
  fogDensityAtAltitude,
  fogStrengthAtAltitude,
} from './atmospheric-fog';
import { SKY_HORIZON_LINEAR } from './atmosphere';

/** three 的 ACES（曝光 .92）+ sRGB，用于把线性雾色换算回显示色（审查 P2-6 的判据）。 */
function acesToDisplay(color: readonly number[], exposure = 0.92): number[] {
  const input = [
    [0.59719, 0.35458, 0.04823],
    [0.07600, 0.90834, 0.01566],
    [0.02840, 0.13383, 0.83777],
  ];
  const output = [
    [1.60475, -0.53108, -0.07367],
    [-0.10208, 1.10813, -0.00605],
    [-0.00327, -0.07276, 1.07602],
  ];
  const mul = (m: number[][], v: number[]) => m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);
  const rrt = (v: number[]) => v.map((x) => {
    const a = x * (x + 0.0245786) - 0.000090537;
    const b = x * (0.983729 * x + 0.432951) + 0.238081;
    return a / b;
  });
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  const srgb = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);
  const linear = mul(output, rrt(mul(input, color.map((x) => x * exposure / 0.6)))).map(clamp);
  return linear.map((x) => Math.round(srgb(x) * 255));
}

describe('空气透视雾（审查 P2-6 / P2-7 / P2-8）', () => {
  it('雾色按线性空间给：经 ACES 后是目标显示色 #b9d3e6（185/211/230）', () => {
    expect(acesToDisplay(FOG_HORIZON_LINEAR)).toEqual([185, 211, 230]);
  });

  it('地平线处地面雾色与天空地平线色的显示差 < 5/255（不再有灰带）', () => {
    const fog = acesToDisplay(FOG_HORIZON_LINEAR);
    const sky = acesToDisplay(SKY_HORIZON_LINEAR);
    for (let i = 0; i < 3; i++) expect(Math.abs(fog[i] - sky[i])).toBeLessThan(5);
  });

  it('浓度契约：中心建筑（d=8）< 5%、地平线（d=39）在 50–70%', () => {
    const density = FOG_TUNING.density;
    const at = (distance: number) => 1 - Math.exp(-((density * distance) ** 2));
    expect(at(8)).toBeLessThan(0.05);
    expect(at(39)).toBeGreaterThanOrEqual(0.5);
    expect(at(39)).toBeLessThanOrEqual(0.7);
    // 贴地（聚焦高度）取的就是参考浓度。
    expect(fogDensityAtAltitude(FOG_TUNING.referenceAltitude)).toBeCloseTo(density, 10);
  });

  it('浓度随高度变淡：中空 60 比贴地淡、全球 300 更淡但强度已为 0', () => {
    expect(fogDensityAtAltitude(60)).toBeLessThan(fogDensityAtAltitude(7.7));
    expect(fogDensityAtAltitude(300)).toBeLessThan(fogDensityAtAltitude(60));
    expect(fogStrengthAtAltitude(7.7)).toBe(1);
    expect(fogStrengthAtAltitude(60)).toBe(1);
    expect(fogStrengthAtAltitude(160)).toBe(0);
    expect(fogStrengthAtAltitude(300)).toBe(0);
  });

  it('additive 特效与自定义 ShaderMaterial 不接雾（审查 P2-8）', () => {
    const additive = new THREE.MeshBasicMaterial({ blending: THREE.AdditiveBlending, fog: false });
    const shader = new THREE.ShaderMaterial({});
    const standard = new THREE.MeshStandardMaterial();
    expect(canReceiveFog(additive)).toBe(false);
    expect(canReceiveFog(shader)).toBe(false);
    expect(canReceiveFog(standard)).toBe(true);

    const fog = new AtmosphericFog('high');
    fog.apply([additive, shader, standard]);
    expect(additive.userData.swFog).toBeUndefined();
    expect(shader.userData.swFog).toBeUndefined();
    expect(standard.userData.swFog).toBe(fog.uniforms);
  });

  it('uniform 是共享引用：改一次高度，所有已接入材质都拿到新值', () => {
    const fog = new AtmosphericFog('high');
    const standard = new THREE.MeshStandardMaterial();
    fog.apply(standard);
    const uniforms = createFogUniforms();
    // 场景侧写的就是这份对象（apply 时按引用注入）。
    fog.setAltitude(39);
    expect(fog.uniforms.density.value).toBeLessThan(FOG_TUNING.density);
    expect(uniforms.density.value).toBe(FOG_TUNING.density);
    expect(standard.userData.swFog).toBe(fog.uniforms);
  });

  it('云影开关与冻结确定性：low 档关闭，balanced/high 按高度同步时间与逆旋转', () => {
    const fog = new AtmosphericFog('high');
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, -0.5, 0.2));
    fog.setCloudShadows(12.5, 80, q);
    expect(fog.uniforms.cloudShadowTime.value).toBe(12.5);
    expect(fog.uniforms.cloudShadowStrength.value).toBeGreaterThan(0.7);
    // 冻结：传 0 即固定相位。
    fog.setCloudShadows(0, 7.7, q);
    expect(fog.uniforms.cloudShadowTime.value).toBe(0);
    expect(fog.uniforms.cloudShadowStrength.value).toBeCloseTo(0.45, 3);
    // low / 软渲染：云影强度归零。
    fog.setQuality('low', false);
    fog.setCloudShadows(5, 80, q);
    expect(fog.uniforms.cloudShadowStrength.value).toBe(0);
  });

  it('Round 2：fogDensityAtAltitude 在 altitude 20..48 平滑过渡（无 alt=25 突变），云影底色随高空微加深', () => {
    // 消除旧版 altitude > 25 时的 42% 突变跳变。
    const at25 = fogDensityAtAltitude(25);
    const at25_1 = fogDensityAtAltitude(25.1);
    expect(Math.abs(at25 - at25_1) / at25).toBeLessThan(0.01);
    expect(fogDensityAtAltitude(48)).toBeLessThan(fogDensityAtAltitude(20));

    const fog = new AtmosphericFog('high');
    fog.setTileScale(0.386);
    expect(fog.uniforms.tileScale.value).toBeCloseTo(0.386, 5);
    fog.setCloudShadows(0, 7.7);
    expect(fog.uniforms.cloudShadowFloor.value).toBeCloseTo(0.74, 3);
    fog.setCloudShadows(0, 70);
    expect(fog.uniforms.cloudShadowFloor.value).toBeCloseTo(0.68, 3);
  });

  it('Round 2：在 PBR 材质中链式注入高度分层谷雾、Toksvig/Kaplanyan Specular AA 与防眩光软膝，并生成独立缓存键', () => {
    const fog = new AtmosphericFog('high');
    const standard = new THREE.MeshStandardMaterial();
    const prevCalled: string[] = [];
    standard.onBeforeCompile = (shader) => {
      prevCalled.push('prev');
      shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\n// custom-prev');
    };
    standard.customProgramCacheKey = () => 'custom-pbr-v1';

    fog.apply(standard);
    expect(standard.customProgramCacheKey()).toBe('custom-pbr-v1|sw-atmosphere-fog-v4');

    const shader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: '#include <fog_pars_vertex>\n#include <fog_vertex>',
      fragmentShader: '#include <common>\n#include <fog_pars_fragment>\n#include <shadowmap_pars_fragment>\n#include <lights_physical_fragment>\n#include <lights_fragment_begin>\n#include <lights_fragment_end>\n#include <fog_fragment>',
    } as unknown as THREE.WebGLProgramParametersWithUniforms;

    standard.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    expect(prevCalled).toEqual(['prev']);
    expect(shader.fragmentShader).toContain('// custom-prev');
    expect(shader.fragmentShader).toContain('swAltAboveGround');
    expect(shader.fragmentShader).toContain('swValleyWeight');
    expect(shader.fragmentShader).toContain('roughnessFactor = clamp( sqrt( roughnessFactor * roughnessFactor + swKappa )');
    expect(shader.fragmentShader).toContain('swSpecHeadroom');
    expect(shader.uniforms.swFogTileScale).toBe(fog.uniforms.tileScale);
    expect(shader.uniforms.swCloudShadowFloor).toBe(fog.uniforms.cloudShadowFloor);
    expect(SPECULAR_AA_PATCH).toContain('#include <lights_physical_fragment>');
    expect(SPECULAR_AA_PATCH).toContain('any( isnan( normal ) ) || any( isinf( normal ) )');
    expect(SPECULAR_GLARE_GUARD).toContain('#include <lights_fragment_end>');
    expect(SPECULAR_GLARE_GUARD).toContain('any( isnan( reflectedLight.directSpecular ) )');

    // 非 PBR 材质（无 lights_physical_fragment）只接雾，不注入 PBR Specular AA。
    const basic = new THREE.MeshBasicMaterial();
    fog.apply(basic);
    const basicShader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: '#include <fog_pars_vertex>\n#include <fog_vertex>',
      fragmentShader: '#include <fog_pars_fragment>\n#include <fog_fragment>',
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    basic.onBeforeCompile(basicShader, {} as THREE.WebGLRenderer);
    expect(basicShader.fragmentShader).toContain('swValleyWeight');
    expect(basicShader.fragmentShader).not.toContain('swKappa');
    expect(basicShader.fragmentShader).not.toContain('swSpecHeadroom');
  });

  it('跨场景重建幂等性（System -> Planet 复用 GLTF 缓存材质 CHASIS_P/S）：绝不重复声明 swCloudShadowTime / swShadowFade', () => {
    const cachedMaterial = new THREE.MeshStandardMaterial({ name: 'CHASIS_P' });
    cachedMaterial.customProgramCacheKey = () => 'gltf-chasis-p';

    const fogMount1 = new AtmosphericFog('high');
    fogMount1.setAltitude(20);
    fogMount1.apply(cachedMaterial);

    // 模拟从恒星系返回行星：新建 AtmosphericFog 实例并再次 apply 到同一模块缓存材质。
    const fogMount2 = new AtmosphericFog('high');
    fogMount2.setAltitude(45);
    fogMount2.apply(cachedMaterial);
    // 再次重复调用同样幂等。
    fogMount2.apply(cachedMaterial);

    // 缓存键只附加一次后缀，绝不堆叠。
    expect(cachedMaterial.customProgramCacheKey()).toBe('gltf-chasis-p|sw-atmosphere-fog-v4');
    expect(cachedMaterial.userData.swFog).toBe(fogMount2.uniforms);

    const makeShader = () => ({
      uniforms: {} as Record<string, unknown>,
      vertexShader: '#include <fog_pars_vertex>\n#include <fog_vertex>',
      fragmentShader: '#include <common>\n#include <fog_pars_fragment>\n#include <shadowmap_pars_fragment>\n#include <lights_physical_fragment>\n#include <lights_fragment_begin>\n#include <lights_fragment_end>\n#include <fog_fragment>',
    } as unknown as THREE.WebGLProgramParametersWithUniforms);

    const shader = makeShader();
    cachedMaterial.onBeforeCompile(shader, {} as THREE.WebGLRenderer);

    // uniform 必须指向最新挂载场景（fogMount2）的活跃 uniforms。
    expect(shader.uniforms.swCloudShadowTime).toBe(fogMount2.uniforms.cloudShadowTime);
    expect(shader.uniforms.swFogDensity).toBe(fogMount2.uniforms.density);

    // 关键符号声明均只出现一次，彻底杜绝 WebGL GLSL 重复定义编译错误。
    expect(shader.fragmentShader.match(/uniform float swCloudShadowTime;/g)).toHaveLength(1);
    expect(shader.fragmentShader.match(/float swShadowFade\(/g)).toHaveLength(1);
    expect(shader.fragmentShader.match(/uniform vec3 swFogColor;/g)).toHaveLength(1);
    expect(shader.fragmentShader.match(/float swNormalVar/g)).toHaveLength(1);
    expect(shader.fragmentShader.match(/float swSpecHeadroom/g)).toHaveLength(1);
    expect(shader.vertexShader.match(/varying float vFogDepth;/g)).toHaveLength(1);

    // 即使同一 shader 对象被再次传入 onBeforeCompile，也不会二次拼接声明。
    cachedMaterial.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
    expect(shader.fragmentShader.match(/uniform float swCloudShadowTime;/g)).toHaveLength(1);
    expect(shader.fragmentShader.match(/float swShadowFade\(/g)).toHaveLength(1);

    // material.clone() 产生的新材质实例应可正常接种雾补丁（不被旧 userData 误判为已包装）。
    const cloned = cachedMaterial.clone();
    fogMount2.apply(cloned);
    const clonedShader = makeShader();
    cloned.onBeforeCompile(clonedShader, {} as THREE.WebGLRenderer);
    expect(clonedShader.fragmentShader.match(/uniform float swCloudShadowTime;/g)).toHaveLength(1);
    expect(clonedShader.uniforms.swCloudShadowTime).toBe(fogMount2.uniforms.cloudShadowTime);
  });
});

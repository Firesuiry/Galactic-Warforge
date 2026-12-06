import * as THREE from 'three';
import type { PlanetRenderQuality } from './render-quality';

/**
 * 空气透视雾 + 高度分层谷雾 + 阴影边缘渐隐 + 程序化地表云影 + 全场景 PBR 镜面抗锯齿与防眩光（Round 2 AAA）。
 *
 * - 用 `onBeforeCompile` 替换 three 自带的 `fog_fragment`，实现双瓣 Mie 太阳内散射与高度分层谷雾：
 *   近中景（d=8）< 5% 通透明锐，地平线（d=39）平滑融入天空地平线色（50–70%，色差 < 3/255），
 *   中远景贴地主总线与厂区底部汇聚轻柔暖雾、高耸地标（ILS/矩阵研究站/风电塔）穿透雾层保持锐利剪影；
 * - 在 `#include <lights_physical_fragment>` 注入 Kaplanyan-Hill / Toksvig 扰动法线 Specular AA +
 *   远景微粗糙度平滑，并在 `#include <lights_fragment_end>` 注入保色相高光软膝，彻底根除斜角传送带/屋顶白屏眩光与摩尔纹闪烁；
 * - 在 `lights_fragment_begin` 方向光阴影补丁中同时叠加：
 *   1. 阴影视锥边缘 15% 渐隐（`swShadowFade`，无硬切线）；
 *   2. 与 `clouds.ts` 同频同向的动态程序化地表云影（`swCloudGroundShadow`）：只衰减太阳直射光，
 *      不压暗环境光/自发光，零额外绘制调用，且 100% 信息诚实（纯坐标噪声）、`?freeze=1` 确定性（time=0）。
 */

export interface FogUniforms {
  /** 视线方向的雾霾色（地平线色）。 */
  color: THREE.Color;
  /** 朝向太阳的内散射色。 */
  sunColor: THREE.Color;
  /** 太阳方向（世界空间）。 */
  sunDirection: THREE.Vector3;
  /** 数值型参数一律用 uniform 对象引用，改一次全局生效。 */
  density: { value: number };
  /** 高度衰减（0 = 关闭）。 */
  strength: { value: number };
  /** 视线方向偏暖量。 */
  sunScatter: { value: number };
  /** 当前星球的单格世界尺度：用于把离地高度换算成建筑格高，驱动高度分层谷雾。 */
  tileScale: { value: number };
  /** 动态云影时间（秒，冻结时为 0）。 */
  cloudShadowTime: { value: number };
  /** 动态云影强度（0 = 关闭，low / 软渲染置 0）。 */
  cloudShadowStrength: { value: number };
  /** 动态云影压暗下限（近景 0.74 轻柔、宽景 0.68 宏伟日光切块）。 */
  cloudShadowFloor: { value: number };
  /** world 旋转的逆矩阵（把世界坐标转回星球对象空间，保证云影随星球一起旋转）。 */
  cloudInvWorld: { value: THREE.Matrix3 };
}

/**
 * 贴地雾的默认参数（契约：中心建筑 d=8 < 5%、地平线 d=39 在 50–70%）。
 * density = 0.0225：
 * - d=8：1 - exp(-(0.0225·8)²) = 3.19%（< 5% ✔，中近景更通透明锐）
 * - d=39：1 - exp(-(0.0225·39)²) = 53.7%（50–70% ✔，消除灰白浑汤感）
 */
export const FOG_TUNING = {
  /** 参考高度（聚焦机位）下的浓度。 */
  density: 0.0225,
  /** 参考高度：浓度按 sqrt(参考高度 / 相机高度) 缩放，见 `fogDensityAtAltitude`。 */
  referenceAltitude: 7.7,
  /** 中空 / 远景（altitude 20→48 平滑过渡）的浓度倍率：读作清透空气透视。 */
  highAltitudeScale: 0.58,
  /** 太阳方向内散射强度（0–1）。 */
  sunScatter: 0.48,
};

/**
 * 雾浓度随相机高度的换算：按 `density ∝ 1/sqrt(altitude)` 缩放，并在 `altitude 20..48`
 * 平滑过渡到 `highAltitudeScale`（消除旧版 `altitude > 25` 的 42% 突变跳变）。
 */
export function fogDensityAtAltitude(altitude: number): number {
  const height = Math.max(altitude, FOG_TUNING.referenceAltitude);
  const scale = THREE.MathUtils.lerp(
    1,
    FOG_TUNING.highAltitudeScale,
    THREE.MathUtils.smoothstep(altitude, 20, 48),
  );
  return FOG_TUNING.density * Math.sqrt(FOG_TUNING.referenceAltitude / height) * scale;
}

/**
 * 雾强度随相机高度的淡出：≤ 60 全强度（中空仍保留轻微空气透视），≥ 160 关闭，
 * 全球视角（300）完全关闭。贴地（≤ 25）不淡出。
 */
export function fogStrengthAtAltitude(altitude: number): number {
  return 1 - THREE.MathUtils.smoothstep(altitude, 60, 160);
}

/**
 * 雾色（线性 HDR）：目标显示色 #b9d3e6（185/211/230），按 ACES（曝光 .92）+ sRGB 反解。
 * 与天空地平线 `SKY_HORIZON_LINEAR`（0.3906/0.7212/1.2695 → 188/211/230）几乎同值，
 * 地平线处地面与天空显示色差 < 3/255（审查 P2-6）。
 */
export const FOG_HORIZON_LINEAR = [0.3620, 0.7211, 1.2704] as const;
/** 内散射色（线性）：黄金时刻暖金太阳前向散射色（克制，避免洗成米灰）。 */
export const FOG_SUN_LINEAR = [1.38, 1.04, 0.72] as const;

export function createFogUniforms(): FogUniforms {
  return {
    color: new THREE.Color().setRGB(...FOG_HORIZON_LINEAR, THREE.LinearSRGBColorSpace),
    sunColor: new THREE.Color().setRGB(...FOG_SUN_LINEAR, THREE.LinearSRGBColorSpace),
    sunDirection: new THREE.Vector3(-146, 118, 104).normalize(),
    density: { value: FOG_TUNING.density },
    strength: { value: 0 },
    sunScatter: { value: FOG_TUNING.sunScatter },
    tileScale: { value: 0.4 },
    cloudShadowTime: { value: 0 },
    cloudShadowStrength: { value: 0 },
    cloudShadowFloor: { value: 0.74 },
    cloudInvWorld: { value: new THREE.Matrix3() },
  };
}

const FOG_PARS = /* glsl */ `
  // 注意：不能用 fogColor 这个名字——three 每帧会把 scene.fog.color 刷进同名 uniform。
  uniform vec3 swFogColor;
  uniform vec3 swFogSunColor;
  uniform vec3 swFogSunDirection;
  uniform float swFogDensity;
  uniform float swFogStrength;
  uniform float swFogSunScatter;
  uniform float swFogTileScale;
  varying float vFogDepth;
  varying vec3 vFogWorldDirection;
  varying vec3 vFogWorldPos;
`;

const FOG_FRAGMENT = /* glsl */ `
  // 在线性 HDR RT 中运行，之后由 OutputPass 的 ACES + sRGB 统一处理。
  if (swFogStrength > 0.001) {
    float fogDistance = max(vFogDepth, 0.0);
    // 高度分层谷雾：将片元离行星地表（R=100）的高度折算为格高，
    // 低空主总线与厂区基座（0–1.5 格）柔和汇聚暖金/冷灰谷雾，高耸 ILS/矩阵塔/风电塔穿透雾层保持锐利剪影。
    float swAltAboveGround = max(length(vFogWorldPos) - 100.0, 0.0);
    float swHeightTiles = swAltAboveGround / max(swFogTileScale, 0.05);
    float swValleyWeight = exp(-swHeightTiles * 0.34);
    float swHeightAtten = mix(0.62, 1.0, swValleyWeight);
    float fogFactor = 1.0 - exp(-swFogDensity * swFogDensity * fogDistance * fogDistance * swHeightAtten);
    // 中远景低空薄谷雾（d > 8 起平滑显形，保证近景英雄特写 100% 锐利），拉开前景主总线 / 中景冶炼 / 远景天际线层次。
    float swValleyBand = (1.0 - exp(-max(fogDistance - 8.0, 0.0) * swFogDensity * 0.85)) * swValleyWeight * 0.20;
    float swTotalFog = clamp(fogFactor + swValleyBand * (1.0 - fogFactor), 0.0, 1.0);
    // 双瓣光学 Mie 内散射 + 冷石板背光空气透视 + 暖阳谷雾微偏。
    vec3 dir = normalize(vFogWorldDirection);
    float sunCos = max(dot(dir, swFogSunDirection), 0.0);
    float sunAmount = pow(sunCos, 8.0) * 0.62 + pow(sunCos, 32.0) * 0.48;
    vec3 coolAerial = swFogColor * mix(vec3(0.84, 0.90, 0.98), vec3(1.0), smoothstep(0.0, 0.55, fogFactor));
    float warmMix = clamp(sunAmount * swFogSunScatter + swValleyBand * (0.30 + 0.45 * sunCos), 0.0, 0.85);
    vec3 fogTint = mix(coolAerial, swFogSunColor, warmMix);
    gl_FragColor.rgb = mix(gl_FragColor.rgb, fogTint, swTotalFog * swFogStrength);
  }
`;

/** 顶点侧：输出深度、世界视线方向与世界位置（兼容 StaticBatches 实例化合批）。 */
const FOG_VERTEX_PARS = /* glsl */ `
  varying float vFogDepth;
  varying vec3 vFogWorldDirection;
  varying vec3 vFogWorldPos;
`;

const FOG_VERTEX = /* glsl */ `
  vFogDepth = - mvPosition.z;
  // 世界空间视线方向与世界位置：通过 viewMatrix 旋转转置反推，自动包含 InstancedMesh 实例矩阵。
  vFogWorldDirection = transpose(mat3(viewMatrix)) * mvPosition.xyz;
  vFogWorldPos = cameraPosition + vFogWorldDirection;
`;

/**
 * Kaplanyan-Hill / Toksvig 扰动法线几何 Specular AA + 远景微粗糙度平滑：
 * 注入在 `#include <lights_physical_fragment>` 之前，自动保护全场景所有 `MeshStandardMaterial`
 * （含法线贴图、细窄金属传送带护栏与密集建筑屋顶），消除斜角闪烁噪点与摩尔纹。
 */
export const SPECULAR_AA_PATCH = /* glsl */ `
  {
    // 防止掠射退化切空间产生 NaN/Inf 法线污染粗糙度与镜面反射。
    #if __VERSION__ >= 300
      if ( any( isnan( normal ) ) || any( isinf( normal ) ) ) {
        vec3 swFallbackN = normalize( nonPerturbedNormal );
        normal = ( any( isnan( swFallbackN ) ) || any( isinf( swFallbackN ) ) ) ? vec3( 0.0, 0.0, 1.0 ) : swFallbackN;
      }
    #endif
    vec3 swDndu = dFdx( normal );
    vec3 swDndv = dFdy( normal );
    float swRawVar = ( dot( swDndu, swDndu ) + dot( swDndv, swDndv ) ) * 0.35;
    #if __VERSION__ >= 300
      if ( isnan( swRawVar ) || isinf( swRawVar ) ) swRawVar = 0.28;
    #endif
    float swNormalVar = clamp( swRawVar, 0.0, 0.28 );
    float swDistWiden = smoothstep( 10.0, 56.0, max( vFogDepth, 0.0 ) ) * 0.16;
    float swKappa = swNormalVar + swDistWiden * swDistWiden;
    roughnessFactor = clamp( sqrt( roughnessFactor * roughnessFactor + swKappa ), 0.08, 1.0 );
  }
  #include <lights_physical_fragment>
`;

/**
 * 保色相高光软膝防爆补丁（注入在 `#include <lights_fragment_end>` 之后，仅对 PBR 材质生效）：
 * 把非自发光表面的直射/环境镜面高光平滑收敛到 `1.12 < bloomThreshold (1.20)` 以下，
 * 并在源头拦截任何 NaN/Inf 辐射度，保留清晰的金属高光锐度，同时从数学上杜绝斜角传送带/屋顶/矿岩冲破 Bloom 阈值酿成白屏/蓝屏眩光。
 * 真实 HDR 自发光走 `totalEmissiveRadiance`，完全不受影响。
 */
export const SPECULAR_GLARE_GUARD = /* glsl */ `
  #include <lights_fragment_end>
  {
    #if __VERSION__ >= 300
      if ( any( isnan( reflectedLight.directDiffuse ) ) || any( isinf( reflectedLight.directDiffuse ) ) ) reflectedLight.directDiffuse = vec3( 0.0 );
      if ( any( isnan( reflectedLight.indirectDiffuse ) ) || any( isinf( reflectedLight.indirectDiffuse ) ) ) reflectedLight.indirectDiffuse = vec3( 0.0 );
      if ( any( isnan( reflectedLight.directSpecular ) ) || any( isinf( reflectedLight.directSpecular ) ) ) reflectedLight.directSpecular = vec3( 0.0 );
      if ( any( isnan( reflectedLight.indirectSpecular ) ) || any( isinf( reflectedLight.indirectSpecular ) ) ) reflectedLight.indirectSpecular = vec3( 0.0 );
    #endif
    vec3 swDiff = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse;
    vec3 swSpec = reflectedLight.directSpecular + reflectedLight.indirectSpecular;
    float swDiffLuma = dot( swDiff, vec3( 0.2126, 0.7152, 0.0722 ) );
    float swSpecLuma = dot( swSpec, vec3( 0.2126, 0.7152, 0.0722 ) );
    float swTotalLuma = swDiffLuma + swSpecLuma;
    if ( swTotalLuma > 0.72 ) {
      float swExcess = swTotalLuma - 0.72;
      float swSpan = 0.40;
      float swTargetLuma = 0.72 + swSpan * ( swExcess / ( swExcess + swSpan ) );
      if ( swDiffLuma > 0.96 ) {
        float swDiffExcess = swDiffLuma - 0.96;
        float swDiffTarget = 0.96 + 0.12 * ( swDiffExcess / ( swDiffExcess + 0.12 ) );
        float swDiffScale = swDiffTarget / max( swDiffLuma, 1e-4 );
        reflectedLight.directDiffuse *= swDiffScale;
        reflectedLight.indirectDiffuse *= swDiffScale;
        swDiffLuma = swDiffTarget;
      }
      if ( swSpecLuma > 1e-4 ) {
        float swSpecHeadroom = max( swTargetLuma - swDiffLuma, 0.0 );
        float swSpecScale = clamp( swSpecHeadroom / swSpecLuma, 0.0, 1.0 );
        reflectedLight.directSpecular *= swSpecScale;
        reflectedLight.indirectSpecular *= swSpecScale;
      }
    }
  }
`;

/**
 * 阴影视锥边缘渐隐（15%）+ 与 clouds.ts 同频同向的程序化地表云影投影（零额外 draw call）。
 * 云影仅衰减太阳直射光，不压暗环境 IBL 或自发光，且完全由对象空间坐标噪声决定（信息诚实）。
 */
const SHADOW_FADE = /* glsl */ `
  uniform float swCloudShadowTime;
  uniform float swCloudShadowStrength;
  uniform float swCloudShadowFloor;
  uniform mat3 swCloudInvWorld;

  float swShadowFade(vec4 coord) {
    vec2 c = coord.xy / max(coord.w, 1e-5);
    float edge = min(min(c.x, 1.0 - c.x), min(c.y, 1.0 - c.y));
    return smoothstep(0.0, 0.15, edge);
  }

  float swCsHash(vec3 p) {
    p = fract(p * 0.3183099 + vec3(0.17, 0.43, 0.71));
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }

  float swCsNoise(vec3 p) {
    vec3 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(swCsHash(i), swCsHash(i + vec3(1.0, 0.0, 0.0)), f.x),
          mix(swCsHash(i + vec3(0.0, 1.0, 0.0)), swCsHash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
      mix(mix(swCsHash(i + vec3(0.0, 0.0, 1.0)), swCsHash(i + vec3(1.0, 0.0, 1.0)), f.x),
          mix(swCsHash(i + vec3(0.0, 1.0, 1.0)), swCsHash(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
      f.z
    );
  }

  float swCloudGroundShadow() {
    if (swCloudShadowStrength <= 0.001) return 1.0;
    vec3 pObj = normalize(swCloudInvWorld * vFogWorldPos);
    float band = 0.74 + 0.26 * smoothstep(0.78, 0.14, abs(pObj.y));
    vec3 dA = pObj * 5.2 + vec3(swCloudShadowTime * 0.012, 0.0, swCloudShadowTime * 0.008);
    vec3 dB = pObj * 11.4 + vec3(-swCloudShadowTime * 0.017, swCloudShadowTime * 0.004, 0.0);
    float n = swCsNoise(dA) * 0.68 + swCsNoise(dB) * 0.32;
    float cover = smoothstep(0.50, 0.76, n * band);
    return mix(1.0, swCloudShadowFloor, cover * swCloudShadowStrength);
  }
`;

const SHADOW_LINE = 'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';

const SHADOW_LINE_FADED = `{
      float swShadow = ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;
      float swSunFactor = mix(1.0, swShadow, swShadowFade(vDirectionalShadowCoord[ i ]));
      directLight.color *= swSunFactor * swCloudGroundShadow();
    }`;

const LIGHTS_BEGIN_PATCHED = THREE.ShaderChunk.lights_fragment_begin.replace(SHADOW_LINE, SHADOW_LINE_FADED);

/**
 * 材质是否**真的**能被雾注入：必须是 three 内建、带 `#include <fog_fragment>` 的材质。
 */
export function canReceiveFog(material: THREE.Material): boolean {
  const probe = material as THREE.Material & { fog?: boolean; isShaderMaterial?: boolean; isRawShaderMaterial?: boolean };
  if (probe.fog === false) return false;
  if (probe.isShaderMaterial || probe.isRawShaderMaterial) return false;
  return true;
}

const FOG_CACHE_KEY_TAG = '|sw-atmosphere-fog-v4';

/** 记录已由 `applyAtmosphericFog` 包装过的 `onBeforeCompile` 引用（跨场景重建幂等，且不受 `material.clone()` 污染）。 */
const PATCHED_FOG_WRAPPERS = new WeakMap<
  THREE.Material,
  (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => void
>();

/**
 * 把空气透视雾、高度分层谷雾、阴影渐隐、云影以及 PBR Specular AA / 防眩光软膝注入材质。
 * 所有材质共享同一份 `FogUniforms`，严格链式调用既有 `onBeforeCompile`、区分缓存键，
 * 并保证跨场景重建（如恒星系 -> 行星复用 GLTF 缓存材质 `CHASIS_P` / `CHASIS_S`）严格幂等，
 * 永不重复声明 `swCloudShadowTime` / `swShadowFade` 或叠加多余的 `onBeforeCompile` 包装层。
 */
export function applyAtmosphericFog(material: THREE.Material, uniforms: FogUniforms): void {
  const target = material as THREE.Material & {
    onBeforeCompile: (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => void;
    userData: Record<string, unknown>;
  };
  const previousUniforms = target.userData.swFog as FogUniforms | undefined;
  target.userData.swFog = uniforms;

  // 同一材质已被本函数包装过且外部未覆写 onBeforeCompile：直接切换活跃 uniforms 即可，避免重复注入。
  if (PATCHED_FOG_WRAPPERS.get(target) === target.onBeforeCompile) {
    if (previousUniforms !== uniforms) target.needsUpdate = true;
    return;
  }

  const previous = target.onBeforeCompile.bind(target);
  const wrapped = (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => {
    previous(shader, renderer);

    const active = (target.userData.swFog as FogUniforms | undefined) ?? uniforms;
    shader.uniforms.swFogColor = { value: active.color };
    shader.uniforms.swFogSunColor = { value: active.sunColor };
    shader.uniforms.swFogSunDirection = { value: active.sunDirection };
    shader.uniforms.swFogDensity = active.density;
    shader.uniforms.swFogStrength = active.strength;
    shader.uniforms.swFogSunScatter = active.sunScatter;
    shader.uniforms.swFogTileScale = active.tileScale;
    shader.uniforms.swCloudShadowTime = active.cloudShadowTime;
    shader.uniforms.swCloudShadowStrength = active.cloudShadowStrength;
    shader.uniforms.swCloudShadowFloor = active.cloudShadowFloor;
    shader.uniforms.swCloudInvWorld = active.cloudInvWorld;

    if (!shader.vertexShader.includes('varying float vFogDepth;')) {
      shader.vertexShader = shader.vertexShader
        .replace('#include <fog_pars_vertex>', FOG_VERTEX_PARS)
        .replace('#include <fog_vertex>', FOG_VERTEX);
    }

    let fragment = shader.fragmentShader;
    if (!fragment.includes('uniform vec3 swFogColor;')) {
      fragment = fragment
        .replace('#include <fog_pars_fragment>', FOG_PARS)
        .replace('#include <fog_fragment>', FOG_FRAGMENT);
    }
    if (!fragment.includes('uniform float swCloudShadowTime;') && !fragment.includes('float swShadowFade(')) {
      fragment = fragment
        .replace('#include <shadowmap_pars_fragment>', `#include <shadowmap_pars_fragment>\n${SHADOW_FADE}`)
        .replace('#include <lights_fragment_begin>', LIGHTS_BEGIN_PATCHED);
    }
    if (fragment.includes('#include <lights_physical_fragment>')) {
      if (!fragment.includes('swNormalVar')) {
        fragment = fragment.replace('#include <lights_physical_fragment>', SPECULAR_AA_PATCH);
      }
      if (!fragment.includes('swSpecHeadroom')) {
        fragment = fragment.replace('#include <lights_fragment_end>', SPECULAR_GLARE_GUARD);
      }
    }
    shader.fragmentShader = fragment;
  };
  target.onBeforeCompile = wrapped;
  PATCHED_FOG_WRAPPERS.set(target, wrapped);

  const previousKey = target.customProgramCacheKey.bind(target);
  target.customProgramCacheKey = () => {
    const base = previousKey();
    return base.includes(FOG_CACHE_KEY_TAG) ? base : `${base}${FOG_CACHE_KEY_TAG}`;
  };
  target.needsUpdate = true;
}

/**
 * 场景级雾与云影驱动。
 */
const CLOUD_SHADOW_QUALITY_SCALE: Record<PlanetRenderQuality, number> = {
  low: 0,
  balanced: 0.85,
  high: 1,
  ultra: 1,
};

export class AtmosphericFog {
  readonly uniforms = createFogUniforms();
  /** 只为让 three 保留 fog 编译路径（实际着色由替换 chunk 完成）。 */
  readonly sceneFog = new THREE.Fog(0xffffff, 1, 2000);
  private readonly bound = new WeakSet<THREE.Material>();
  private readonly invQuat = new THREE.Quaternion();
  private readonly invMat4 = new THREE.Matrix4();
  private quality: PlanetRenderQuality;
  private cloudShadowsEnabled: boolean;

  constructor(quality: PlanetRenderQuality) {
    this.quality = quality;
    this.cloudShadowsEnabled = quality !== 'low';
  }

  setQuality(quality: PlanetRenderQuality, cloudShadowsEnabled = quality !== 'low') {
    this.quality = quality;
    this.cloudShadowsEnabled = cloudShadowsEnabled;
    if (!this.cloudShadowsEnabled) this.uniforms.cloudShadowStrength.value = 0;
  }

  /** 把一个材质接入空气透视（幂等：同一材质只接一次；不能接的材质直接跳过）。 */
  apply(material: THREE.Material | THREE.Material[]) {
    for (const item of Array.isArray(material) ? material : [material]) {
      if (!item || this.bound.has(item) || !canReceiveFog(item)) continue;
      this.bound.add(item);
      applyAtmosphericFog(item, this.uniforms);
    }
  }

  /** 场景初始化后把整棵树接上（新加的建筑/单位在 `material()` 缓存处已经接过）。 */
  applyTo(root: THREE.Object3D) {
    root.traverse((object) => {
      if (!(object instanceof THREE.Mesh) && !(object instanceof THREE.Sprite) && !(object instanceof THREE.Points)) return;
      this.apply(object.material);
    });
  }

  setSunDirection(direction: THREE.Vector3) {
    this.uniforms.sunDirection.copy(direction).normalize();
  }

  setHorizon(color: THREE.Color) {
    this.uniforms.color.copy(color);
  }

  /** 同步星球单格世界尺度，让高度分层谷雾在不同 `face_size` 下按统一建筑高度工作。 */
  setTileScale(tileScale: number) {
    if (Number.isFinite(tileScale) && tileScale > 0) {
      this.uniforms.tileScale.value = tileScale;
    }
  }

  /** 同步云影时间（冻结时传 0）与星球旋转逆矩阵。 */
  setCloudShadows(seconds: number, altitude: number, worldQuaternion?: THREE.Quaternion) {
    this.uniforms.cloudShadowTime.value = seconds;
    if (!this.cloudShadowsEnabled) {
      this.uniforms.cloudShadowStrength.value = 0;
      return;
    }
    // 贴地轻柔斑驳（0.45）、中空至轨道清晰投影（0.85）；中远景适度加深云影底色（0.74→0.68）增强大尺度日光切块感。
    const orbitalWeight = THREE.MathUtils.smoothstep(altitude, 18, 75);
    this.uniforms.cloudShadowStrength.value = THREE.MathUtils.lerp(0.45, 0.85, orbitalWeight) * CLOUD_SHADOW_QUALITY_SCALE[this.quality];
    this.uniforms.cloudShadowFloor.value = THREE.MathUtils.lerp(
      0.74,
      0.68,
      THREE.MathUtils.smoothstep(altitude, 18, 65),
    );
    if (worldQuaternion) {
      this.invQuat.copy(worldQuaternion).invert();
      this.invMat4.makeRotationFromQuaternion(this.invQuat);
      this.uniforms.cloudInvWorld.value.setFromMatrix4(this.invMat4);
    }
  }

  /** 相机高度：强度 ≤60 全开、≥160 关闭；浓度按 `fogDensityAtAltitude` 随高度平滑变淡。 */
  setAltitude(altitude: number) {
    this.uniforms.strength.value = fogStrengthAtAltitude(altitude);
    this.uniforms.density.value = fogDensityAtAltitude(altitude);
    this.sceneFog.near = 1;
    this.sceneFog.far = 2000;
  }
}

import * as THREE from 'three';
import type { PlanetRenderQuality } from './render-quality';

/**
 * 空气透视雾 + 阴影边缘渐隐 + 程序化地表云影（AAA 视觉升级）。
 *
 * - 用 `onBeforeCompile` 替换 three 自带的 `fog_fragment`，实现双瓣 Mie 太阳内散射空气透视：
 *   近中景（d=8）< 5% 通透明锐，地平线（d=39）平滑融入天空地平线色（50–70%，色差 < 3/255）；
 * - 在已有的 `lights_fragment_begin` 方向光阴影补丁中同时叠加：
 *   1. 阴影视锥边缘 15% 渐隐（`swShadowFade`，无硬切线）；
 *   2. 与 `clouds.ts` 同频同向的动态程序化地表云影（`swCloudShadow`）：只衰减太阳直射光，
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
  /** 动态云影时间（秒，冻结时为 0）。 */
  cloudShadowTime: { value: number };
  /** 动态云影强度（0 = 关闭，low / 软渲染置 0）。 */
  cloudShadowStrength: { value: number };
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
  /** 中空 / 远景（高度 > 25）的浓度倍率：同一口径下再淡一些，读作「轻微空气透视」。 */
  highAltitudeScale: 0.58,
  /** 太阳方向内散射强度（0–1）。 */
  sunScatter: 0.48,
};

/**
 * 雾浓度随相机高度的换算：按 `density ∝ 1/sqrt(altitude)` 缩放，各地平线处雾化比例大致恒定。
 */
export function fogDensityAtAltitude(altitude: number): number {
  const height = Math.max(altitude, FOG_TUNING.referenceAltitude);
  const scale = altitude > 25 ? FOG_TUNING.highAltitudeScale : 1;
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
/** 内散射色（线性）：暖金太阳前向散射色（克制，避免洗成米灰）。 */
export const FOG_SUN_LINEAR = [1.38, 1.06, 0.76] as const;

export function createFogUniforms(): FogUniforms {
  return {
    color: new THREE.Color().setRGB(...FOG_HORIZON_LINEAR, THREE.LinearSRGBColorSpace),
    sunColor: new THREE.Color().setRGB(...FOG_SUN_LINEAR, THREE.LinearSRGBColorSpace),
    sunDirection: new THREE.Vector3(-0.36, 0.5, 0.82).normalize(),
    density: { value: FOG_TUNING.density },
    strength: { value: 0 },
    sunScatter: { value: FOG_TUNING.sunScatter },
    cloudShadowTime: { value: 0 },
    cloudShadowStrength: { value: 0 },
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
  varying float vFogDepth;
  varying vec3 vFogWorldDirection;
  varying vec3 vFogWorldPos;
`;

const FOG_FRAGMENT = /* glsl */ `
  // 在线性 HDR RT 中运行，之后由 OutputPass 的 ACES + sRGB 统一处理。
  if (swFogStrength > 0.001) {
    float fogDistance = max(vFogDepth, 0.0);
    float fogFactor = 1.0 - exp(-swFogDensity * swFogDensity * fogDistance * fogDistance);
    // 双瓣光学 Mie 内散射：仅在朝向太阳方向集中提暖，背光/侧景保持清澈冷蓝空气透视。
    vec3 dir = normalize(vFogWorldDirection);
    float sunCos = max(dot(dir, swFogSunDirection), 0.0);
    float sunAmount = pow(sunCos, 8.0) * 0.62 + pow(sunCos, 32.0) * 0.48;
    vec3 fogTint = mix(swFogColor, swFogSunColor, clamp(sunAmount * swFogSunScatter, 0.0, 0.85));
    gl_FragColor.rgb = mix(gl_FragColor.rgb, fogTint, fogFactor * swFogStrength);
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
 * 阴影视锥边缘渐隐（15%）+ 与 clouds.ts 同频同向的程序化地表云影投影（零额外 draw call）。
 * 云影仅衰减太阳直射光，不压暗环境 IBL 或自发光，且完全由对象空间坐标噪声决定（信息诚实）。
 */
const SHADOW_FADE = /* glsl */ `
  uniform float swCloudShadowTime;
  uniform float swCloudShadowStrength;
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
    return mix(1.0, 0.74, cover * swCloudShadowStrength);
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

/**
 * 把空气透视雾、阴影渐隐与云影注入材质。所有材质共享同一份 `FogUniforms`。
 */
export function applyAtmosphericFog(material: THREE.Material, uniforms: FogUniforms): void {
  const target = material as THREE.Material & {
    onBeforeCompile: (shader: THREE.WebGLProgramParametersWithUniforms) => void;
    userData: Record<string, unknown>;
  };
  target.userData.swFog = uniforms;
  const previous = target.onBeforeCompile.bind(target);
  target.onBeforeCompile = (shader) => {
    previous(shader);

    shader.uniforms.swFogColor = { value: uniforms.color };
    shader.uniforms.swFogSunColor = { value: uniforms.sunColor };
    shader.uniforms.swFogSunDirection = { value: uniforms.sunDirection };
    shader.uniforms.swFogDensity = uniforms.density;
    shader.uniforms.swFogStrength = uniforms.strength;
    shader.uniforms.swFogSunScatter = uniforms.sunScatter;
    shader.uniforms.swCloudShadowTime = uniforms.cloudShadowTime;
    shader.uniforms.swCloudShadowStrength = uniforms.cloudShadowStrength;
    shader.uniforms.swCloudInvWorld = uniforms.cloudInvWorld;
    shader.vertexShader = shader.vertexShader
      .replace('#include <fog_pars_vertex>', FOG_VERTEX_PARS)
      .replace('#include <fog_vertex>', FOG_VERTEX);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <fog_pars_fragment>', FOG_PARS)
      .replace('#include <fog_fragment>', FOG_FRAGMENT)
      .replace('#include <shadowmap_pars_fragment>', `#include <shadowmap_pars_fragment>\n${SHADOW_FADE}`)
      .replace('#include <lights_fragment_begin>', LIGHTS_BEGIN_PATCHED);
  };
  const previousKey = target.customProgramCacheKey.bind(target);
  target.customProgramCacheKey = () => `${previousKey()}|sw-atmosphere-fog-v3`;
  target.needsUpdate = true;
}

/**
 * 场景级雾与云影驱动。
 */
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

  /** 同步云影时间（冻结时传 0）与星球旋转逆矩阵。 */
  setCloudShadows(seconds: number, altitude: number, worldQuaternion?: THREE.Quaternion) {
    this.uniforms.cloudShadowTime.value = seconds;
    if (!this.cloudShadowsEnabled) {
      this.uniforms.cloudShadowStrength.value = 0;
      return;
    }
    // 贴地轻柔斑驳（0.45）、中空至轨道清晰投影（0.85），避免近景过度压暗工业细节。
    const orbitalWeight = THREE.MathUtils.smoothstep(altitude, 18, 75);
    this.uniforms.cloudShadowStrength.value = THREE.MathUtils.lerp(0.45, 0.85, orbitalWeight);
    if (worldQuaternion) {
      this.invQuat.copy(worldQuaternion).invert();
      this.invMat4.makeRotationFromQuaternion(this.invQuat);
      this.uniforms.cloudInvWorld.value.setFromMatrix4(this.invMat4);
    }
  }

  /** 相机高度：强度 ≤60 全开、≥160 关闭；浓度按 `fogDensityAtAltitude` 随高度变淡。 */
  setAltitude(altitude: number) {
    this.uniforms.strength.value = fogStrengthAtAltitude(altitude);
    this.uniforms.density.value = fogDensityAtAltitude(altitude);
    this.sceneFog.near = 1;
    this.sceneFog.far = 2000;
  }
}

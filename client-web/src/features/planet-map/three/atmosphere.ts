import * as THREE from 'three';
import type { PlanetRenderQuality } from './render-quality';
import { FOG_HORIZON_LINEAR } from './atmospheric-fog';

/**
 * 物理天空 / 大气 / 接地 IBL（AAA 视觉升级）：
 *
 * - `SkyDome`：
 *   1. 贴地大气散射（双尺度地平线雾霾 + 深钴蓝天顶 + 紧致光学 Mie 太阳光晕 + 高空日光云带），
 *      地平线 `aboveHorizon == 0` 处与 `FOG_HORIZON_LINEAR` 严格无缝对齐，向上快速过渡到清澈钴蓝，
 *      消除「灰米色浑汤」；
 *   2. 太空背景（`altitude >= 60`）：3 层抗锯齿黑体光谱星场 + 克制的倾斜银道星尘带与深海蓝星云，
 *      且太阳圆盘与真空日冕在太空视角下保持可见（仅被星球球体遮挡、IBL 烘焙时置 0）；
 *   3. 接地 PMREM IBL（`iblMode = 1`）：地平线以下渲染真实暗地表漫反射下半球（不再把亮天空反射到建筑底部），
 *      地平线以上保留清晰的天地分界线与柔和太阳高光瓣，让拉丝钛/铜/钢板/玻璃展现真实的金属高光对比。
 * - `AtmosphereShell`：双层瑞利边缘光 + 暖珊瑚明暗交界散射 + 背光前向 Mie 弧光 + 薄大气面纱，支持群落配色。
 * - 所有噪声与星场均为方向的确定性纯函数，云带仅依赖 `cloudTime`（`?freeze=1` 时为 0）。
 */

const SKY_RADIUS = 1800;

export type AtmosphereBiome = 'temperate' | 'ice';

export interface SkyUniforms {
  sunDirection: THREE.Vector3;
  zenith: THREE.Color;
  /** 地平线附近的天空色（HDR，穹顶自身用）。 */
  horizon: THREE.Color;
  /**
   * 地平线雾霾的**线性**色（目标显示色 #b9d3e6 的 ACES 反解值，见 atmospheric-fog 的
   * `FOG_HORIZON_LINEAR`）：世界渲染进 HalfFloat RT 时雾 chunk 在线性空间执行、之后才被
   * OutputPass 的 ACES 处理一次，贴地远景地面与地平线天空同色（审查 P2-6）。
   */
  horizonColor: THREE.Color;
  sunColor: THREE.Color;
  /** IBL 烘焙时下半球的地表漫反射基色（线性）。 */
  groundColor: THREE.Color;
  /** 0 = 纯太空，1 = 完整贴地大气。 */
  atmosphere: { value: number };
  /** 星空可见度（0–1，随大气浓度衰减）。 */
  stars: { value: number };
  /** 大气浓度：控制地平线雾霾与太阳光晕厚度。 */
  haze: { value: number };
  /** 太阳圆盘 + 日冕开关（IBL 烘焙时置 0，避免与主光叠加过曝）。 */
  sunDisc: { value: number };
  /** 0 = 正常天空渲染，1 = PMREM IBL 烘焙（启用暗地表下半球与柔和太阳高光瓣）。 */
  iblMode: { value: number };
  /** 贴地高空云带时间（秒；`?freeze=1` 置 0）。 */
  cloudTime: { value: number };
  /** 画质细节等级（0=low 跳过高空云/星云 FBM 与多层星场，1=balanced，2=high，3=ultra）。 */
  detail: { value: number };
}

export const SKY_DETAIL_BY_QUALITY: Record<PlanetRenderQuality, number> = {
  low: 0,
  balanced: 1,
  high: 2,
  ultra: 3,
};

const SKY_SEGMENTS_BY_QUALITY: Record<PlanetRenderQuality, readonly [number, number]> = {
  low: [24, 16],
  balanced: [36, 24],
  high: [48, 32],
  ultra: [64, 40],
};

const SHELL_SEGMENTS_BY_QUALITY: Record<PlanetRenderQuality, readonly [number, number]> = {
  low: [40, 28],
  balanced: [64, 48],
  high: [96, 64],
  ultra: [128, 96],
};

/** 群落天空线性色预设：temperate 保持精确 ACES 反解值，ice 偏清冽极地蓝青。 */
export const SKY_ZENITH_LINEAR = [0.0488, 0.1575, 0.3627] as const;
export const SKY_HORIZON_LINEAR = [0.3906, 0.7212, 1.2695] as const;

export const SKY_BIOME_PRESETS: Record<AtmosphereBiome, {
  zenith: readonly [number, number, number];
  horizon: readonly [number, number, number];
  horizonFog: readonly [number, number, number];
  ground: readonly [number, number, number];
  sun: string;
}> = {
  temperate: {
    zenith: SKY_ZENITH_LINEAR,
    horizon: SKY_HORIZON_LINEAR,
    horizonFog: FOG_HORIZON_LINEAR,
    ground: [0.082, 0.094, 0.106],
    sun: '#ffdcb0',
  },
  ice: {
    zenith: [0.032, 0.135, 0.385],
    horizon: [0.34, 0.70, 1.32],
    horizonFog: [0.32, 0.69, 1.31],
    ground: [0.125, 0.155, 0.205],
    sun: '#eef6ff',
  },
};

const SKY_VERTEX = /* glsl */ `
  varying vec3 vDirection;
  void main() {
    vDirection = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SKY_FRAGMENT = /* glsl */ `
  varying vec3 vDirection;
  uniform vec3 sunDirection;
  uniform vec3 zenith;
  uniform vec3 horizon;
  uniform vec3 sunColor;
  uniform vec3 groundColor;
  uniform vec3 planetCenter;
  uniform float planetRadius;
  uniform float atmosphere;
  uniform float stars;
  uniform float haze;
  uniform float sunDisc;
  uniform float iblMode;
  uniform float cloudTime;
  uniform float detail;

  float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.yzx + 33.33);
    return fract((p.x + p.y) * p.z);
  }

  vec3 hash33(vec3 p) {
    p = fract(p * vec3(0.1031, 0.1030, 0.0973));
    p += dot(p, p.yxz + 33.33);
    return fract((p.xxy + p.yxx) * p.zyx);
  }

  float noise3(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash13(i), hash13(i + vec3(1.0, 0.0, 0.0)), f.x),
          mix(hash13(i + vec3(0.0, 1.0, 0.0)), hash13(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
      mix(mix(hash13(i + vec3(0.0, 0.0, 1.0)), hash13(i + vec3(1.0, 0.0, 1.0)), f.x),
          mix(hash13(i + vec3(0.0, 1.0, 1.0)), hash13(i + vec3(1.0, 1.0, 1.0)), f.x), f.y),
      f.z
    );
  }

  float fbm3(vec3 p) {
    float v = 0.0;
    v += noise3(p) * 0.54;
    v += noise3(p * 2.07 + 13.7) * 0.27;
    v += noise3(p * 4.13 + 29.1) * 0.13;
    v += noise3(p * 8.21 + 47.3) * 0.06;
    return v;
  }

  // 黑体光谱星色（O/B 蓝白 → A/F 纯白 → G 暖白 → K/M 浅琥珀）。
  vec3 spectralTint(float t) {
    if (t < 0.28) return vec3(0.68, 0.84, 1.15);
    if (t < 0.68) return vec3(0.95, 0.97, 1.02);
    if (t < 0.88) return vec3(1.08, 0.96, 0.80);
    return vec3(1.12, 0.80, 0.62);
  }

  // 抗锯齿 3D 单元格球面星点：圆形柔点 + 确定性光谱色，无马赛克方格。
  vec3 starLayer(vec3 dir, float scale, float threshold, float radius, float brightness) {
    vec3 p = dir * scale;
    vec3 cell = floor(p);
    vec3 f = fract(p);
    vec3 rnd = hash33(cell);
    float present = step(threshold, rnd.x);
    vec3 center = 0.2 + 0.6 * hash33(cell + 17.3);
    float d = length(f - center);
    float core = smoothstep(radius, radius * 0.15, d);
    float mag = (0.35 + 0.65 * rnd.y * rnd.y) * brightness;
    return spectralTint(rnd.z) * (core * core * mag * present);
  }

  void main() {
    vec3 d = normalize(vDirection);
    float sunDot = dot(d, sunDirection);

    // 视线相对星球地平线的有符号仰角（> 0 天空，< 0 指向地表）。
    vec3 toCenter = normalize(planetCenter - cameraPosition);
    vec3 localUp = -toCenter;
    float fromCenter = acos(clamp(dot(d, toCenter), -1.0, 1.0));
    float distanceToCenter = max(length(cameraPosition - planetCenter), planetRadius + 0.001);
    float grazing = asin(clamp(planetRadius / distanceToCenter, 0.0, 1.0));
    float signedElevation = fromCenter - grazing;
    float aboveHorizon = max(signedElevation, 0.0);

    // 双尺度大气过渡：贴近地平线（0°）严格等于 horizon（与空气透视雾无缝衔接），
    // 向上 2°–8° 迅速进入清冽钴蓝中空，天顶沉入深邃高空靛蓝（消除灰米色浑汤）。
    float horizonMist = exp(-aboveHorizon / 0.025);
    float midScatter = exp(-aboveHorizon / 0.17);
    vec3 deepZenith = zenith * vec3(0.58, 0.70, 0.84);
    vec3 midSky = mix(deepZenith, zenith * vec3(1.08, 1.24, 1.42), midScatter);
    vec3 sky = mix(midSky, horizon, horizonMist);

    // 克制而清晰的光学 Mie 太阳光晕 + 黄金时刻地平线暖金带（聚焦太阳方位，不把背光天空刷成米灰）。
    float mieTight = pow(max(sunDot, 0.0), 64.0) * 0.52;
    float mieHalo = pow(max(sunDot, 0.0), 14.0) * 0.19 * (0.45 + 0.55 * horizonMist);
    float goldenBelt = pow(max(sunDot, 0.0), 4.0) * horizonMist * 0.16;
    vec3 solarTint = sunColor * vec3(1.06, 0.94, 0.80);
    sky += solarTint * (mieHalo + mieTight + goldenBelt) * haze;

    // 贴地高空薄云带（仅正常渲染，IBL 烘焙中用微弱天幕云纹丰富金属反射）。
    if (atmosphere > 0.01 && aboveHorizon > 0.004 && detail >= 0.5) {
      vec3 refAxis = abs(localUp.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
      vec3 east = normalize(cross(refAxis, localUp));
      vec3 north = cross(localUp, east);
      float sinEl = max(aboveHorizon, 0.015);
      // 透视投影到高空云平面：近天顶舒展，近地平线自然透视压缩。
      vec2 cloudPlane = vec2(dot(d, east), dot(d, north)) / (sinEl + 0.14);
      vec3 cp = vec3(cloudPlane * 0.42 + vec2(cloudTime * 0.0035, cloudTime * 0.0014), 1.3);
      float warp = fbm3(cp * 0.65 + vec3(4.1, 2.3, 0.0));
      float baseCloud = fbm3(cp + vec3(warp * 0.85, -warp * 0.45, 0.0));
      float wisps = fbm3(cp * vec3(2.4, 1.1, 1.0) + vec3(11.2, 5.7, 0.0));
      float cMask = smoothstep(0.50, 0.78, baseCloud * 0.72 + wisps * 0.28);
      // 靠地平线渐隐融入雾霾，高仰角轻透如卷云。
      float cFade = smoothstep(0.012, 0.085, aboveHorizon) * (1.0 - smoothstep(0.65, 1.35, aboveHorizon) * 0.45);
      float cloudAlpha = cMask * cFade * (iblMode > 0.5 ? 0.18 : 0.48);
      // 太阳侧银金镶边 + 背光侧冷灰蓝云底。
      float silverLining = pow(max(sunDot, 0.0), 7.0) * 0.65 + pow(max(sunDot, 0.0), 32.0) * 0.45;
      vec3 cloudBase = mix(zenith * vec3(1.45, 1.48, 1.55), vec3(0.86, 0.92, 0.98), 0.52 + 0.35 * max(sunDot, 0.0));
      vec3 cloudLit = cloudBase + solarTint * silverLining * 0.85;
      sky = mix(sky, cloudLit, cloudAlpha);
    }

    // IBL 烘焙模式：地平线以下渲染真实地表漫反射下半球 + 柔和地平过渡带 + 上半球太阳高光瓣。
    if (iblMode > 0.5) {
      float groundBlend = smoothstep(0.02, -0.10, signedElevation);
      float sunBounce = 0.68 + 0.32 * max(dot(d, sunDirection), 0.0);
      vec3 groundHemi = groundColor * sunBounce;
      // 地平线处保留一道柔和的冷白反射带，让垂直暗色装甲侧面反射出细腻的面板层次与倒角高光。
      float horizonRim = exp(-abs(signedElevation) / 0.048) * 0.34;
      vec3 iblSky = mix(sky, groundHemi, groundBlend) + horizon * horizonRim * (1.0 - groundBlend * 0.65);
      // 柔和的太阳镜面反射瓣（无 26x 过曝圆盘，只提供清晰的 PBR 镜面高光方向性）。
      float specLobe = (pow(max(sunDot, 0.0), 28.0) * 0.95 + pow(max(sunDot, 0.0), 140.0) * 2.1) * (1.0 - groundBlend);
      iblSky += sunColor * specLobe;
      gl_FragColor = vec4(iblSky, 1.0);
      return;
    }

    // 深空背景：仅在太空/平流层或高天顶可见时采样星场与星云，贴地白天直接跳过 3 次 3D FBM。
    vec3 spaceBase = vec3(0.0022, 0.0046, 0.011);
    vec3 nebula = vec3(0.0);
    vec3 starField = vec3(0.0);
    float skyStarMask = smoothstep(0.22, 0.95, aboveHorizon);
    bool needSpace = atmosphere < 0.995;
    bool needStars = needSpace || (stars > 0.01 && skyStarMask > 0.01);
    if (needStars) {
      vec3 galNormal = normalize(vec3(0.32, 0.86, 0.39));
      float galDist = abs(dot(d, galNormal));
      float galBand = exp(-galDist * 5.2);
      if (needSpace && detail >= 0.5) {
        float nebWarp = fbm3(d * 2.4 + vec3(3.1, -1.7, 5.4));
        float nebMain = fbm3(d * 3.8 + vec3(nebWarp * 1.15));
        float dustLane = smoothstep(0.44, 0.72, fbm3(d * 6.5 + vec3(12.3, 4.1, 8.7)));
        vec3 nebulaTint = mix(vec3(0.008, 0.018, 0.038), vec3(0.016, 0.044, 0.064), smoothstep(0.38, 0.76, nebMain));
        nebula = nebulaTint * galBand * smoothstep(0.28, 0.78, nebMain) * (1.0 - dustLane * 0.62);
      }
      starField = starLayer(d, 68.0, 0.986, 0.24, 1.35);
      if (detail >= 0.5) {
        starField +=
          starLayer(d, 152.0, 0.982, 0.22, 0.68) +
          starLayer(d, 290.0, 0.976, 0.20, 0.28 + 0.42 * galBand);
      }
    }

    // 贴地高天顶隐约可见星，靠近地平线被雾霾洗掉。
    sky += starField * stars * 0.55 * skyStarMask;

    vec3 space = spaceBase + nebula + starField * (0.45 + 0.85 * stars);
    vec3 finalColor = mix(space, sky, atmosphere);

    // 太阳圆盘 + 日冕：贴地与轨道太空均可见（仅被星球球体遮挡，IBL 烘焙置 0）。
    float unoccluded = smoothstep(grazing - 0.012, grazing + 0.004, fromCenter);
    float disc = smoothstep(0.99976, 0.99993, sunDot);
    float innerCorona = pow(max(sunDot, 0.0), 1100.0) * 2.2;
    float outerCorona = pow(max(sunDot, 0.0), 160.0) * 0.42 + pow(max(sunDot, 0.0), 36.0) * 0.07;
    vec3 discColor = mix(vec3(1.0, 0.96, 0.89), sunColor, atmosphere);
    finalColor += discColor * (disc * 26.0 + innerCorona + outerCorona) * sunDisc * unoccluded;

    gl_FragColor = vec4(finalColor, 1.0);
    // 离屏 HalfFloat RT / PMREM 烘焙时 three 自动保持线性无色调映射；low 档直出画布时自动走 ACES + sRGB。
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export function createSkyUniforms(quality: PlanetRenderQuality): SkyUniforms {
  const preset = SKY_BIOME_PRESETS.temperate;
  return {
    sunDirection: new THREE.Vector3(-0.36, 0.5, 0.82).normalize(),
    zenith: new THREE.Color().setRGB(...SKY_ZENITH_LINEAR, THREE.LinearSRGBColorSpace),
    horizon: new THREE.Color().setRGB(...SKY_HORIZON_LINEAR, THREE.LinearSRGBColorSpace),
    // 目标显示色 #b9d3e6（与 3A画质.md 的地平线雾霾同口径）的 ACES 反解线性值。
    horizonColor: new THREE.Color().setRGB(...FOG_HORIZON_LINEAR, THREE.LinearSRGBColorSpace),
    sunColor: new THREE.Color(preset.sun),
    groundColor: new THREE.Color().setRGB(...preset.ground, THREE.LinearSRGBColorSpace),
    atmosphere: { value: 1 },
    stars: { value: 0.5 },
    haze: { value: 1 },
    sunDisc: { value: 1 },
    iblMode: { value: 0 },
    cloudTime: { value: 0 },
    detail: { value: SKY_DETAIL_BY_QUALITY[quality] },
  };
}

/** 贴地天空穹顶（挂 scene，不随世界旋转：太阳相对相机固定，天空也相对相机固定）。 */
export class SkyDome {
  readonly mesh: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  readonly uniforms: SkyUniforms;
  /** 星球球心 / 半径：地平线（掠射角）按它算。 */
  private readonly planetCenter = new THREE.Vector3();
  private planetRadius = 100;
  private biome: AtmosphereBiome = 'temperate';

  constructor(quality: PlanetRenderQuality) {
    this.uniforms = createSkyUniforms(quality);
    const material = new THREE.ShaderMaterial({
      uniforms: {
        sunDirection: { value: this.uniforms.sunDirection },
        zenith: { value: this.uniforms.zenith },
        horizon: { value: this.uniforms.horizon },
        sunColor: { value: this.uniforms.sunColor },
        groundColor: { value: this.uniforms.groundColor },
        planetCenter: { value: this.planetCenter },
        planetRadius: { value: this.planetRadius },
        atmosphere: this.uniforms.atmosphere,
        stars: this.uniforms.stars,
        haze: this.uniforms.haze,
        sunDisc: this.uniforms.sunDisc,
        iblMode: this.uniforms.iblMode,
        cloudTime: this.uniforms.cloudTime,
        detail: this.uniforms.detail,
      },
      vertexShader: SKY_VERTEX,
      fragmentShader: SKY_FRAGMENT,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: false,
      fog: false,
    });
    const [segW, segH] = SKY_SEGMENTS_BY_QUALITY[quality];
    this.mesh = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, segW, segH), material);
    this.mesh.name = 'atmosphere-sky';
    this.mesh.renderOrder = -1000;
    this.mesh.frustumCulled = false;
  }

  setSunDirection(direction: THREE.Vector3) {
    this.uniforms.sunDirection.copy(direction).normalize();
  }

  /** 按星球群落切换天顶 / 地平线 / 太阳 / 地表反射色（冰原更清冽，温带火山保持默认口径）。 */
  setBiome(biome: AtmosphereBiome) {
    this.biome = biome;
    const preset = SKY_BIOME_PRESETS[biome];
    this.uniforms.zenith.setRGB(...preset.zenith, THREE.LinearSRGBColorSpace);
    this.uniforms.horizon.setRGB(...preset.horizon, THREE.LinearSRGBColorSpace);
    this.uniforms.horizonColor.setRGB(...preset.horizonFog, THREE.LinearSRGBColorSpace);
    this.uniforms.groundColor.setRGB(...preset.ground, THREE.LinearSRGBColorSpace);
    this.uniforms.sunColor.set(preset.sun);
  }

  get currentBiome(): AtmosphereBiome {
    return this.biome;
  }

  /** 动态切换天空细节档位（low 跳过云/星云 FBM 与多层星场）。 */
  setQuality(quality: PlanetRenderQuality) {
    this.uniforms.detail.value = SKY_DETAIL_BY_QUALITY[quality];
  }

  /** 高空云带时间（秒；冻结时传 0）。 */
  setTime(seconds: number) {
    this.uniforms.cloudTime.value = seconds;
  }

  /**
   * 穹顶跟随相机（方向 = 视线方向）：地平线角度在片元里按「相机到地心」算，
   * 这里只需要把穹顶中心搬到相机位置。
   */
  followCamera(camera: THREE.PerspectiveCamera) {
    this.mesh.position.copy(camera.position);
  }

  /** 星球球心与半径（默认原点 / 100）。 */
  setPlanet(center: THREE.Vector3, radius: number) {
    this.planetCenter.copy(center);
    this.planetRadius = radius;
    (this.mesh.material.uniforms.planetRadius.value as number) = radius;
  }

  /**
   * 按相机高度在天空与太空之间过渡：altitude ≤ 40 全日光天空，60 为平流层大气弧过渡，≥ 75 纯太空。
   * 宽景大规模工厂（altitude 32–48）保留丰沛日光天幕，不再过早发黑。
   */
  setAltitude(altitude: number) {
    const t = 1 - THREE.MathUtils.smoothstep(altitude, 40, 75);
    this.uniforms.atmosphere.value = t;
    // 星点：天空里被大气洗淡，太空中恢复。
    this.uniforms.stars.value = THREE.MathUtils.lerp(0.24, 0.72, 1 - t);
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

const SHELL_BIOME_COLORS: Record<AtmosphereBiome, {
  dayColor: string;
  dayWhite: string;
  horizonColor: string;
  nightColor: string;
  veilCool: string;
  veilWarm: string;
}> = {
  temperate: {
    dayColor: '#6db3f5',
    dayWhite: '#e6f3ff',
    horizonColor: '#ff8a4c',
    nightColor: '#0b192c',
    veilCool: '#4684c4',
    veilWarm: '#cce6ff',
  },
  ice: {
    dayColor: '#76d0ff',
    dayWhite: '#f0fbff',
    horizonColor: '#a6c8ff',
    nightColor: '#09182b',
    veilCool: '#559ed6',
    veilWarm: '#dff4ff',
  },
};

/**
 * 散射壳（全球 / 中空视角）：双层瑞利边缘光、明暗交界暖珊瑚散射、背光 Mie 弧光、夜面冷轮廓。
 *
 * 两层：
 * - `rim`（BackSide，半径 1.028R）：星球轮廓外紧致内圈 + 柔和外散射的大气边缘光；
 * - `veil`（FrontSide，半径 1.024R）：盖在星球圆盘上的薄大气（日面为主），越靠轮廓越厚。
 *
 * **太阳方向是星球局部空间**：两层都挂在 `world` 下（随星球旋转），`setSunDirection(sceneSun, worldQuaternion)`
 * 把场景主光方向换算到局部空间，保证明暗交界与真实光照严格对齐。
 */
export class AtmosphereShell {
  /** 两层壳的父节点（场景只开关整组可见性）。 */
  readonly mesh: THREE.Group;
  private readonly radius: number;
  private quality: PlanetRenderQuality;
  private readonly rim: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  private readonly veil: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial>;
  /** 局部空间的太阳方向（uniform 的持有者）。 */
  private readonly sunDirection = new THREE.Vector3(-0.36, 0.5, 0.82).normalize();
  private readonly shared: {
    sunDirection: { value: THREE.Vector3 };
    dayColor: { value: THREE.Color };
    dayWhite: { value: THREE.Color };
    horizonColor: { value: THREE.Color };
    nightColor: { value: THREE.Color };
    veilCool: { value: THREE.Color };
    veilWarm: { value: THREE.Color };
    veilStrength: { value: number };
  };

  constructor(radius: number, sunDirection: THREE.Vector3, quality: PlanetRenderQuality = 'balanced') {
    this.radius = radius;
    this.quality = quality;
    this.setSunDirection(sunDirection);
    const colors = SHELL_BIOME_COLORS.temperate;
    this.shared = {
      sunDirection: { value: this.sunDirection },
      dayColor: { value: new THREE.Color(colors.dayColor) },
      dayWhite: { value: new THREE.Color(colors.dayWhite) },
      horizonColor: { value: new THREE.Color(colors.horizonColor) },
      nightColor: { value: new THREE.Color(colors.nightColor) },
      veilCool: { value: new THREE.Color(colors.veilCool) },
      veilWarm: { value: new THREE.Color(colors.veilWarm) },
      /** 薄大气整体强度：全球视角 1，中空视角减弱（免得把已探索地表刷成蓝色）。 */
      veilStrength: { value: 1 },
    };
    const vertexShader = /* glsl */ `
      varying vec3 vNormal;
      varying vec3 vObjectNormal;
      varying vec3 vViewPosition;
      varying vec3 vViewSun;
      uniform vec3 sunDirection;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vNormal = normalize(normalMatrix * normal);
        vObjectNormal = normalize(normal);
        vViewPosition = -mv.xyz;
        vViewSun = normalize(normalMatrix * sunDirection);
        gl_Position = projectionMatrix * mv;
      }
    `;
    const rimMaterial = new THREE.ShaderMaterial({
      uniforms: this.shared,
      vertexShader,
      fragmentShader: /* glsl */ `
        uniform vec3 sunDirection;
        uniform vec3 dayColor;
        uniform vec3 dayWhite;
        uniform vec3 horizonColor;
        uniform vec3 nightColor;
        varying vec3 vNormal;
        varying vec3 vObjectNormal;
        varying vec3 vViewPosition;
        varying vec3 vViewSun;
        void main() {
          vec3 normal = -normalize(vNormal);
          vec3 viewDir = normalize(vViewPosition);
          float fresnel = 1.0 - max(dot(normal, viewDir), 0.0);
          // 内圈紧致瑞利亮带 + 外层柔和外逸层散射，比单一 pow 更具轨道摄影层次感。
          float rimInner = pow(fresnel, 4.2);
          float rimOuter = pow(fresnel, 1.85) * 0.36;
          float rim = clamp(rimInner + rimOuter, 0.0, 1.0);

          float sun = dot(normalize(vObjectNormal), sunDirection);
          float day = smoothstep(-0.20, 0.45, sun);
          // 明暗交界暖珊瑚散射带（瑞利长光程红移）。
          float terminator = smoothstep(0.42, 0.0, abs(sun + 0.02)) * smoothstep(-0.34, 0.16, sun);
          // 视线掠过背光边缘时的前向 Mie 弧光。
          float forwardMie = pow(max(dot(-viewDir, normalize(vViewSun)), 0.0), 4.0) * 0.45;

          vec3 color = mix(nightColor, dayColor, day);
          color = mix(color, dayWhite, smoothstep(0.28, 0.92, sun) * 0.58 + forwardMie * 0.35);
          color = mix(color, horizonColor, terminator * 0.72);
          // 向阳边缘轻微跨入 HDR 1.15–1.30，让轨道大气边带在 Bloom 下呈现细腻光晕。
          color *= 1.0 + rimInner * day * 0.38;
          color += nightColor * rim * 0.45;
          float alpha = rim * (0.11 + 0.86 * day + forwardMie * 0.25);
          gl_FragColor = vec4(color, clamp(alpha, 0.0, 0.96));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      toneMapped: true,
      fog: false,
    });
    const veilMaterial = new THREE.ShaderMaterial({
      uniforms: this.shared,
      vertexShader,
      fragmentShader: /* glsl */ `
        uniform vec3 sunDirection;
        uniform vec3 veilCool;
        uniform vec3 veilWarm;
        uniform vec3 horizonColor;
        uniform float veilStrength;
        varying vec3 vNormal;
        varying vec3 vObjectNormal;
        varying vec3 vViewPosition;
        void main() {
          vec3 normal = normalize(vNormal);
          vec3 viewDir = normalize(vViewPosition);
          float facing = max(dot(normal, viewDir), 0.0);
          float thickness = pow(1.0 - facing, 1.85);
          float sun = dot(normalize(vObjectNormal), sunDirection);
          float day = smoothstep(-0.16, 0.48, sun);
          float terminator = smoothstep(0.32, 0.0, abs(sun + 0.02)) * smoothstep(-0.25, 0.15, sun);
          vec3 color = mix(veilCool, veilWarm, smoothstep(0.18, 0.90, sun));
          color = mix(color, horizonColor, terminator * 0.42);
          color = mix(color, color * 0.45, 1.0 - day);
          float sunward = smoothstep(-0.08, 0.92, sun);
          float alpha = (0.015 + day * (0.025 + 0.30 * thickness + 0.11 * sunward)) * veilStrength;
          gl_FragColor = vec4(color, clamp(alpha, 0.0, 0.48));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      side: THREE.FrontSide,
      blending: THREE.AdditiveBlending,
      toneMapped: true,
      fog: false,
    });
    const [segW, segH] = SHELL_SEGMENTS_BY_QUALITY[quality];
    const rimGeometry = new THREE.SphereGeometry(radius * 1.028, segW, segH);
    const veilGeometry = new THREE.SphereGeometry(radius * 1.024, segW, segH);
    this.rim = new THREE.Mesh(rimGeometry, rimMaterial);
    this.rim.name = 'atmosphere-shell-rim';
    this.rim.renderOrder = 10;
    this.veil = new THREE.Mesh(veilGeometry, veilMaterial);
    this.veil.name = 'atmosphere-shell-veil';
    this.veil.renderOrder = 11;
    this.mesh = new THREE.Group();
    this.mesh.name = 'atmosphere-shell';
    this.mesh.add(this.rim, this.veil);
  }

  /**
   * 同步场景主光方向到星球局部空间。
   * 传 `worldQuaternion` 时做逆旋转（挂在 `world` 下必传）；不传则原样使用（单测/未旋转场景）。
   */
  setSunDirection(direction: THREE.Vector3, worldQuaternion?: THREE.Quaternion) {
    this.sunDirection.copy(direction);
    if (worldQuaternion) this.sunDirection.applyQuaternion(worldQuaternion.clone().invert());
    this.sunDirection.normalize();
  }

  /** 切换群落大气壳色板。 */
  setBiome(biome: AtmosphereBiome) {
    const colors = SHELL_BIOME_COLORS[biome];
    this.shared.dayColor.value.set(colors.dayColor);
    this.shared.dayWhite.value.set(colors.dayWhite);
    this.shared.horizonColor.value.set(colors.horizonColor);
    this.shared.nightColor.value.set(colors.nightColor);
    this.shared.veilCool.value.set(colors.veilCool);
    this.shared.veilWarm.value.set(colors.veilWarm);
  }

  /** 当前 shader 使用的太阳方向（星球局部空间）。 */
  get sunDirectionLocal() { return this.sunDirection; }

  /** 按画质档位调整大气壳球面分段数。 */
  setQuality(quality: PlanetRenderQuality) {
    if (this.quality === quality) return;
    const prev = SHELL_SEGMENTS_BY_QUALITY[this.quality];
    const next = SHELL_SEGMENTS_BY_QUALITY[quality];
    this.quality = quality;
    if (prev[0] === next[0] && prev[1] === next[1]) return;
    const oldRim = this.rim.geometry;
    const oldVeil = this.veil.geometry;
    this.rim.geometry = new THREE.SphereGeometry(this.radius * 1.028, next[0], next[1]);
    this.veil.geometry = new THREE.SphereGeometry(this.radius * 1.024, next[0], next[1]);
    oldRim.dispose();
    oldVeil.dispose();
  }

  /** 薄大气强度（全球视角 1；中空视角按高度减弱）。 */
  setVeilStrength(strength: number) {
    this.shared.veilStrength.value = strength;
  }

  dispose() {
    this.rim.geometry.dispose();
    this.veil.geometry.dispose();
    this.rim.material.dispose();
    this.veil.material.dispose();
  }
}

/**
 * 接地天空 IBL 的色度与强度标定：
 * 拥有真实暗地表下半球后，建筑底部/阴影不再被亮天空染青，因此可以显著恢复天光能量与色度，
 * 让金属材质（拉丝钛、铜、花纹钢板、玻璃）反射出清晰的天地分界与镜面高光。
 */
export const SKY_IBL_DESATURATION = 0.38;
export const SKY_IBL_INTENSITY = 0.86;
export const SKY_IBL_RED = 1.0;
export const SKY_IBL_GREEN = 0.92;

/**
 * 天空 shader 的「高出地平线角度 → 地平线雾霾权重」解析式：
 * 球心烘焙时 `aboveHorizon` 处处是 90°（地平线白丢失），地表上方烘焙时地平线处接近 1。
 */
export function skyHorizonFactor(
  direction: THREE.Vector3,
  cameraPos: THREE.Vector3,
  planetCenter: THREE.Vector3,
  radius: number,
): number {
  const d = direction.clone().normalize();
  if (cameraPos.distanceToSquared(planetCenter) < 1e-8) return 0;
  const toCenter = planetCenter.clone().sub(cameraPos).normalize();
  const fromCenter = Math.acos(THREE.MathUtils.clamp(d.dot(toCenter), -1, 1));
  const distanceToCenter = Math.max(cameraPos.distanceTo(planetCenter), radius + 0.001);
  const grazing = Math.asin(THREE.MathUtils.clamp(radius / distanceToCenter, 0, 1));
  const aboveHorizon = Math.max(fromCenter - grazing, 0);
  return Math.exp(-aboveHorizon / 0.055);
}

/**
 * IBL 的烘焙观察点：相机沿 +Z 悬在地表上方 `altitude` 处（不能在球心，见审查 P1-5）。
 */
export function skyIblObserver(radius: number, altitude: number): THREE.Vector3 {
  return new THREE.Vector3(0, 0, radius + Math.max(altitude, 3.5));
}

export function createSkyEnvironment(
  renderer: THREE.WebGLRenderer,
  sunDirection: THREE.Vector3,
  envSize: number,
  /** 烘焙位置（世界坐标）：应在星球表面（相机高度附近），不能是球心（见 `skyIblObserver`）。 */
  observer = skyIblObserver(100, 3.5),
  planetRadius = 100,
  biome: AtmosphereBiome = 'temperate',
): THREE.WebGLRenderTarget {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const scene = new THREE.Scene();
  const dome = new SkyDome('high');
  dome.setBiome(biome);
  dome.setSunDirection(sunDirection);
  dome.setPlanet(new THREE.Vector3(0, 0, 0), planetRadius);
  dome.mesh.position.copy(observer);
  dome.uniforms.atmosphere.value = 1;
  dome.uniforms.stars.value = 0;
  dome.uniforms.iblMode.value = 1;
  dome.uniforms.sunDisc.value = 0;
  // 适度去饱和并保留真实天光能量，避免金属表面发灰或暗部偏绿。
  const balance = (color: THREE.Color) => {
    const luma = color.r * 0.2126 + color.g * 0.7152 + color.b * 0.0722;
    color.lerp(new THREE.Color(luma, luma, luma), SKY_IBL_DESATURATION);
    color.multiplyScalar(SKY_IBL_INTENSITY);
    color.r *= SKY_IBL_RED;
    color.g *= SKY_IBL_GREEN;
  };
  balance(dome.uniforms.zenith);
  balance(dome.uniforms.horizon);
  scene.add(dome.mesh);
  const target = pmrem.fromScene(scene, 0.015, 0.1, 4000, { size: envSize, position: observer.clone() });
  dome.dispose();
  pmrem.dispose();
  return target;
}

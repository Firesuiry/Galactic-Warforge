import * as THREE from 'three';
import type { FogMapView, PlanetOverviewView, PlanetSceneView } from '@shared/types';
import { getFogState, getTerrainTile, type PlanetRenderView } from '../model';
import type { PlanetRenderQuality } from './render-quality';
import { SHADER_COLOR, SHADER_HEADER } from './terrain/surface-shader';
import { buildAtlas, disposeAtlas, localSampler, SDF_SUPERSAMPLE, type AtlasSet } from './terrain/atlas';
import { biomeProfile } from './terrain/biome';
import { loadTerrainTextures, createPlaceholderTerrainTextures, setTerrainTexturesAnisotropy, type TerrainTextures } from './terrain/texture-library';

export { SHADER_COLOR, SHADER_HEADER };

export type PlanetSurface = THREE.Mesh<THREE.SphereGeometry, THREE.MeshStandardMaterial>;
/** 兼容四档画质字符串（不依赖兄弟 worker 对 PlanetRenderQuality 的修改时序）。 */
export type PlanetSurfaceQuality = PlanetRenderQuality | 'low' | 'balanced' | 'high' | 'ultra';
export type TerrainQualityLevel = 0 | 1 | 2 | 3;

export function terrainQualityLevel(quality: PlanetSurfaceQuality = 'balanced'): TerrainQualityLevel {
  if (quality === 'low') return 0;
  if (quality === 'high') return 2;
  if (quality === 'ultra') return 3;
  return 1;
}

const SPHERE_SEGMENTS: Record<TerrainQualityLevel, readonly [number, number]> = {
  0: [96, 64],
  1: [128, 96],
  2: [160, 112],
  3: [192, 128],
};

export interface PlanetSurfaceData {
  planet: PlanetRenderView;
  overview?: PlanetOverviewView;
  fog?: FogMapView | PlanetSceneView;
  /** 图层「迷雾」开关（与 `setPlanetSurfaceFog` 同一个值）：建面/刷新时同步到 uniform。 */
  fogLayer?: boolean;
}

interface SurfaceState {
  radius: number;
  qualityLevel: TerrainQualityLevel;
  overview: AtlasSet;
  local: AtlasSet;
  /** 单补片时的 local 图集本体（增量重建的上一版）；多补片为 undefined。 */
  localPatches?: AtlasSet[];
  uniforms: {
    swOverviewColor: { value: THREE.DataTexture };
    swOverviewProperties: { value: THREE.DataTexture };
    swLocalColor: { value: THREE.DataTexture };
    swLocalProperties: { value: THREE.DataTexture };
    swOverviewHeat: { value: THREE.DataTexture };
    swLocalHeat: { value: THREE.DataTexture };
    swOverviewSdf: { value: THREE.DataTexture };
    swLocalSdf: { value: THREE.DataTexture };
    swMapDimensions: { value: THREE.Vector2 };
    swLocalDimensions: { value: THREE.Vector2 };
    swOverviewDimensions: { value: THREE.Vector2 };
    swSdfSupersample: { value: number };
    swTime: { value: number };
    /** 迷雾/测绘面纱开关（R20-A 图层「迷雾」）：0 = 不盖面纱，未探索格按已知地形显示。 */
    swFog: { value: number };
    swPatchBounds: { value: THREE.Vector4[] };
    swPatchUV: { value: THREE.Vector4[] };
    swWaterNormal: { value: THREE.Texture | null };
    swAlbedoArray: { value: THREE.DataArrayTexture };
    swPackedArray: { value: THREE.DataArrayTexture };
    swLavaEmissionMap: { value: THREE.Texture | null };
    swNoiseTex: { value: THREE.DataTexture };
    swSoilWeights: { value: THREE.Vector3 };
    swBiomeTint: { value: THREE.Color };
    swBiomeSaturation: { value: number };
    swBiomeBrightness: { value: number };
    swBiomeIce: { value: number };
    swSeed: { value: number };
    swDebug: { value: number };
    swSunObject: { value: THREE.Vector3 };
    swCameraObject: { value: THREE.Vector3 };
  };
  source?: unknown[];
}
const states = new WeakMap<PlanetSurface, SurfaceState>();

/** 纹理库只加载一次（同一页面内所有星球/曲面共用同一组 DataArrayTexture）。 */
let terrainTexturesPromise: Promise<TerrainTextures> | null = null;
const textureListeners = new Set<(textures: TerrainTextures) => void>();
/**
 * 页面内共享的一套占位纹理：所有曲面从一开始就用它，真实像素加载完成后原地填入
 * （同一组 DataArrayTexture，不需要换引用），所以每个场景不再各自占 92 MB（审查 P2-4）。
 */
let sharedPlaceholder: TerrainTextures | null = null;
function placeholderTerrainTextures() {
  if (!sharedPlaceholder) sharedPlaceholder = createPlaceholderTerrainTextures();
  return sharedPlaceholder;
}
function sharedTerrainTextures() {
  if (!terrainTexturesPromise) {
    terrainTexturesPromise = loadTerrainTextures(placeholderTerrainTextures(), (textures) => {
      for (const listener of textureListeners) listener(textures);
    });
  }
  return terrainTexturesPromise;
}

/**
 * 256×256 预烘焙可平铺双通道 3D 噪声纹理（页面内共享单例，仅 256 KB 显存）：
 * - R/G 分别存主白噪声平面及其 (+37, +17) 平移副本，着色器 1 次双线性采样即可算连续 3D Value Noise；
 * - B/A 存第二组独立白噪声平面及其 (+37, +17) 副本，1 次采样可同时取 2 路独立 3D 噪声。
 */
let noiseTextureSingleton: THREE.DataTexture | null = null;
function noiseHashByte(x: number, y: number, salt: number): number {
  let h = Math.imul(x + 374761393, 668265263) ^ Math.imul(y + 1274126177, 2246822519) ^ salt;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) & 0xff;
}
function sharedNoiseTexture(): THREE.DataTexture {
  if (!noiseTextureSingleton) {
    const size = 256;
    const mask = size - 1;
    const planeA = new Uint8Array(size * size);
    const planeB = new Uint8Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const idx = y * size + x;
        planeA[idx] = noiseHashByte(x, y, 0x9e3779b9);
        planeB[idx] = noiseHashByte(x, y, 0x85ebca6b);
      }
    }
    const rgba = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y++) {
      const yShift = (y + 17) & mask;
      for (let x = 0; x < size; x++) {
        const xShift = (x + 37) & mask;
        const src = y * size + x;
        const shifted = yShift * size + xShift;
        const out = src * 4;
        rgba[out] = planeA[src];
        rgba[out + 1] = planeA[shifted];
        rgba[out + 2] = planeB[src];
        rgba[out + 3] = planeB[shifted];
      }
    }
    const tex = new THREE.DataTexture(rgba, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.colorSpace = THREE.NoColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    noiseTextureSingleton = tex;
  }
  return noiseTextureSingleton;
}

/** 水法线贴图（512² webp）：独立于 DataArrayTexture 的普通 2D 图。 */
let neutralNormalTexture: THREE.DataTexture | null = null;
function neutralWaterNormal() {
  if (!neutralNormalTexture) {
    neutralNormalTexture = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1, THREE.RGBAFormat);
    neutralNormalTexture.colorSpace = THREE.NoColorSpace;
    neutralNormalTexture.wrapS = neutralNormalTexture.wrapT = THREE.RepeatWrapping;
    neutralNormalTexture.needsUpdate = true;
  }
  return neutralNormalTexture;
}

/** 岩浆自发光默认 1×1 黑图：避免贴图加载完成前 sampler 为 null，加载完后直接替换 uniform 无需重编着色器。 */
let neutralLavaTexture: THREE.DataTexture | null = null;
function neutralLavaEmission() {
  if (!neutralLavaTexture) {
    neutralLavaTexture = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, THREE.RGBAFormat);
    neutralLavaTexture.colorSpace = THREE.SRGBColorSpace;
    neutralLavaTexture.wrapS = neutralLavaTexture.wrapT = THREE.RepeatWrapping;
    neutralLavaTexture.needsUpdate = true;
  }
  return neutralLavaTexture;
}

let waterNormalPromise: Promise<THREE.Texture | null> | null = null;
/** 最近一次场景下发的地表各向异性上限（供异步加载完成的水法线/岩浆贴图复用）。 */
let terrainAnisotropyCap = 4;
function loadWaterNormal() {
  if (!waterNormalPromise) {
    waterNormalPromise = new Promise((resolve) => {
      const image = new Image();
      image.onload = () => {
        const texture = new THREE.Texture(image);
        texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
        texture.minFilter = THREE.LinearMipmapLinearFilter; texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = true;
        // 掠射角下水纹沿视线拉伸，按渲染器与画质档位上限启用各向异性过滤。
        texture.anisotropy = terrainAnisotropyCap;
        texture.colorSpace = THREE.NoColorSpace;
        texture.needsUpdate = true;
        resolve(texture);
      };
      image.onerror = () => resolve(null);
      image.src = `${import.meta.env.BASE_URL ?? '/'}assets/textures/terrain/water_normal.webp`;
    });
  }
  return waterNormalPromise;
}

export function createPlanetSurface(radius: number, quality: PlanetSurfaceQuality = 'balanced'): PlanetSurface {
  const qualityLevel = terrainQualityLevel(quality);
  const empty = () => buildAtlas({ width: 1, height: 1, boundsX: 0, boundsY: 0, faceSize: 1, sample: () => ({ terrain: 'unknown', explored: false, visible: false }) });
  const overview = empty(), local = empty();
  const textures = placeholderTerrainTextures();
  const uniforms = {
    swPatchBounds: { value: Array.from({ length: 7 }, () => new THREE.Vector4()) },
    swPatchUV: { value: Array.from({ length: 7 }, () => new THREE.Vector4()) },
    swOverviewColor: { value: overview.color }, swOverviewProperties: { value: overview.properties },
    swLocalColor: { value: local.color }, swLocalProperties: { value: local.properties },
    swOverviewHeat: { value: overview.heat }, swLocalHeat: { value: local.heat },
    swOverviewSdf: { value: overview.sdf }, swLocalSdf: { value: local.sdf },
    swAlbedoArray: { value: textures.albedo }, swPackedArray: { value: textures.packed },
    swWaterNormal: { value: neutralWaterNormal() as THREE.Texture | null },
    swLavaEmissionMap: { value: (textures.lavaEmissive ?? neutralLavaEmission()) as THREE.Texture | null },
    swNoiseTex: { value: sharedNoiseTexture() },
    swMapDimensions: { value: new THREE.Vector2(3, 2) }, swLocalDimensions: { value: new THREE.Vector2(1, 1) }, swOverviewDimensions: { value: new THREE.Vector2(3, 2) },
    swSdfSupersample: { value: SDF_SUPERSAMPLE },
    swTime: { value: 0 }, swFog: { value: 1 },
    swSoilWeights: { value: new THREE.Vector3(0.55, 0.25, 0.2) }, swBiomeTint: { value: new THREE.Color(1, 1, 1) },
    swBiomeSaturation: { value: 1 }, swBiomeBrightness: { value: 1 }, swBiomeIce: { value: 0 }, swSeed: { value: 0 },
    // 测试钩子（?terrainDebug=1 时 = 1）：把 swKnown / swWater / swLava / swTexDetail / swBiomeNoise 直接输出成颜色。
    swDebug: { value: 0 },
    swSunObject: { value: new THREE.Vector3(0, 1, 0) }, swCameraObject: { value: new THREE.Vector3(0, 0, 200) },
  };
  // 陆地/湿沙/冰面由天空 IBL 与打包粗糙度驱动真实物理高光；水面反射由解析本地天顶天空 + 太阳高光负责。
  const material = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.88, metalness: 0.0, envMapIntensity: 0.52 });
  material.defines = { SW_TERRAIN_QUALITY: qualityLevel };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 swSurfacePosition;\nvarying vec3 swSurfaceWorldNormal;\nvarying vec3 swObjToView0;\nvarying vec3 swObjToView1;\nvarying vec3 swObjToView2;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nswSurfacePosition = position;\nswSurfaceWorldNormal = normal;\nswObjToView0 = normalize(normalMatrix * vec3(1.0, 0.0, 0.0));\nswObjToView1 = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));\nswObjToView2 = normalize(normalMatrix * vec3(0.0, 0.0, 1.0));');
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', '#include <common>\n' + SHADER_HEADER)
      .replace('#include <map_fragment>', SHADER_COLOR)
      // 每像素物理粗糙度：草土 0.76–0.95、玄武岩 0.60–0.84、湿沙 0.24、蓝冰 0.20–0.38、未探索 0.94。
      .replace('#include <roughnessmap_fragment>', /* glsl */`
        #include <roughnessmap_fragment>
        roughnessFactor = mix(0.94, swSurfaceRough, swKnown);
      `)
      .replace('#include <metalnessmap_fragment>', /* glsl */`
        #include <metalnessmap_fragment>
        metalnessFactor = mix(0.0, swWaterMetal, swWaterMask);
      `)
      // 岩浆 HDR 自发光 + 水面本地天顶解析天空反射与太阳高光。
      .replace('#include <emissivemap_fragment>', /* glsl */`
        #include <emissivemap_fragment>
        totalEmissiveRadiance += swLavaEmissive + swWaterSky * swWaterMask;
      `)
      // 物理镜面项：陆地按材质微调（草土克制、岩/湿沙/冰面有清晰质感），水面改走 swWaterSky 解析高光。
      .replace('#include <lights_physical_fragment>', /* glsl */`
        #include <lights_physical_fragment>
        float swSpecScale = mix(0.18, swLandSpecular, swKnown);
        material.specularColor *= mix(swSpecScale, 0.0, swWaterMask);
      `)
      .replace('#include <lights_fragment_end>', /* glsl */`
        #include <lights_fragment_end>
        reflectedLight.indirectSpecular *= mix(1.0, 0.0, swWaterMask);
        reflectedLight.indirectDiffuse *= mix(1.0, 0.55, swWaterMask);
        reflectedLight.directSpecular *= mix(1.0, 0.0, swWaterMask);
      `)
      .replace('#include <normal_fragment_maps>', /* glsl */`
        #include <normal_fragment_maps>
        #if SW_TERRAIN_QUALITY > 0
        // 1. 打包法线贴图（对象空间三平面微法线）经星球旋转基转到视图空间。
        if (dot(swSurfaceNormalPerturb, swSurfaceNormalPerturb) > 1e-6) {
          vec3 swObjN = normalize(swP + swSurfaceNormalPerturb * 0.65);
          normal = normalize(swObjToView0 * swObjN.x + swObjToView1 * swObjN.y + swObjToView2 * swObjN.z);
        }
        // 2. 叠加宏观起伏与未探索面纱浅浮雕。
        vec3 swDx = dFdx(-vViewPosition), swDy = dFdy(-vViewPosition);
        vec3 swR1 = cross(swDy, normal), swR2 = cross(normal, swDx);
        float swDet = dot(swDx, swR1);
        vec3 swGradient = sign(swDet) * (dFdx(swHeightField) * swR1 + dFdy(swHeightField) * swR2);
        swGradient *= mix(0.65, swBumpDetail * 0.55, swKnown);
        normal = normalize(abs(swDet) * normal - swGradient);
        #endif
        // 3. 水面：滚动波纹（通过星球旋转基转到视图空间，任意旋转下光照准确）。
        if (swWaterMask > 0.001) {
          float swStrength = mix(0.16, 0.58, swWaveDetailOut);
          vec3 swWaterObjN = normalize(swP + swWaterNormalPerturb * swStrength);
          vec3 swWaterViewN = normalize(swObjToView0 * swWaterObjN.x + swObjToView1 * swWaterObjN.y + swObjToView2 * swWaterObjN.z);
          normal = normalize(mix(normal, swWaterViewN, swWaterMask));
        }
      `);
  };
  material.customProgramCacheKey = () => `siliconworld-planet-surface-v9-q${material.defines?.SW_TERRAIN_QUALITY ?? 1}`;
  const [widthSegments, heightSegments] = SPHERE_SEGMENTS[qualityLevel];
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, widthSegments, heightSegments), material);
  // 阴影自遮挡会在球面斜角处把地表压成大面积灰绿斑（近景整片发暗），地表不接受阴影；
  // 建筑/单位仍正常投影到彼此上。
  mesh.receiveShadow = false;
  mesh.castShadow = false;
  // 基底球 renderOrder = 0，晚于 local-curved-surface (renderOrder = -1) 绘制，利用硬件 Early-Z 消除局部重叠区双倍片元着色。
  mesh.renderOrder = 0;
  mesh.name = 'player-visible-planet-surface';
  const state: SurfaceState = { radius, qualityLevel, overview, local, uniforms };
  states.set(mesh, state);
  // 纹理异步加载：同一个 DataArrayTexture 原地换数据，不需要重建材质，也不需要重编着色器。
  void sharedTerrainTextures().then(() => {
    if (sharedPlaceholder) setTerrainTexturesAnisotropy(sharedPlaceholder, terrainAnisotropyCap);
    if (sharedPlaceholder?.lavaEmissive) {
      uniforms.swLavaEmissionMap.value = sharedPlaceholder.lavaEmissive;
    }
  });
  const refresh = (loaded: TerrainTextures) => {
    setTerrainTexturesAnisotropy(loaded, terrainAnisotropyCap);
    uniforms.swAlbedoArray.value = loaded.albedo;
    uniforms.swPackedArray.value = loaded.packed;
    if (loaded.lavaEmissive) uniforms.swLavaEmissionMap.value = loaded.lavaEmissive;
  };
  textureListeners.add(refresh);
  mesh.userData.terrainTextureRefresh = refresh;
  void loadWaterNormal().then((texture) => {
    if (texture) {
      texture.anisotropy = terrainAnisotropyCap;
      uniforms.swWaterNormal.value = texture;
    }
  });
  if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('terrainDebug') === '1') {
    uniforms.swDebug.value = 1;
  }
  return mesh;
}

/**
 * 切换地表渲染画质档位（low=0 / balanced=1 / high=2 / ultra=3）：
 * 通过 `material.defines.SW_TERRAIN_QUALITY` + 动态 `customProgramCacheKey` 触发编译期分支切换，
 * 并同步调整基底球体网格分段数。同档重复调用为安全 no-op。
 */
export function setPlanetSurfaceQuality(surface: THREE.Mesh, quality: PlanetSurfaceQuality): void {
  const planetMesh = surface as PlanetSurface;
  const state = states.get(planetMesh);
  if (!state) return;
  const nextLevel = terrainQualityLevel(quality);
  if (state.qualityLevel === nextLevel) return;
  state.qualityLevel = nextLevel;
  const material = planetMesh.material;
  material.defines = { ...(material.defines ?? {}), SW_TERRAIN_QUALITY: nextLevel };
  material.needsUpdate = true;

  const [widthSegments, heightSegments] = SPHERE_SEGMENTS[nextLevel];
  const params = planetMesh.geometry.parameters;
  if (params.widthSegments !== widthSegments || params.heightSegments !== heightSegments) {
    const previousGeometry = planetMesh.geometry;
    planetMesh.geometry = new THREE.SphereGeometry(state.radius, widthSegments, heightSegments);
    previousGeometry.dispose();
  }
}

export function updatePlanetSurface(mesh: PlanetSurface, { planet, overview, fog, fogLayer }: PlanetSurfaceData) {
  const state = states.get(mesh);
  if (!state || planet.map_width < 1 || planet.map_height < 1) return;
  // 迷雾开关是 uniform，不受地形源签名短路影响（局部曲面每次 setData 重建也靠这里接上）。
  if (fogLayer !== undefined) state.uniforms.swFog.value = fogLayer ? 1 : 0;
  const bounds = 'bounds' in planet ? planet.bounds : { x: 0, y: 0, width: planet.map_width, height: planet.map_height };
  const effectiveFog = fog ?? ('bounds' in planet ? planet : undefined);
  const source = [planet.terrain, planet.map_width, planet.map_height, bounds.x, bounds.y, effectiveFog?.explored, effectiveFog?.visible,
    'surface_patches' in planet ? planet.surface_patches : null, overview?.terrain, overview?.explored, overview?.visible, overview?.step,
    planet.kind, planet.height];
  if (state.source?.every((value, i) => value === source[i])) return;
  state.source = source;
  const unknown = { terrain: 'unknown', explored: false, visible: false };
  const overviewWidth = Math.max(1, overview?.cells_width ?? 3);
  const overviewHeight = Math.max(1, overview?.cells_height ?? 2);
  const sampleOverview = (x: number, y: number) => overview ? {
    terrain: overview.terrain?.[y]?.[x] ?? 'unknown',
    explored: Boolean(overview.explored?.[y]?.[x]), visible: Boolean(overview.visible?.[y]?.[x]),
  } : unknown;
  // 增量重建（审查 P2-3）：把上一版图集交给 buildAtlas，只重算变化格附近（内容未变时可能直接复用原对象）。
  const globalAtlas = buildAtlas({ width: overviewWidth, height: overviewHeight, boundsX: 0, boundsY: 0, faceSize: overviewWidth / 3, sample: sampleOverview, previous: state.overview });
  const patches = [{ bounds, terrain: planet.terrain, explored: effectiveFog?.explored, visible: effectiveFog?.visible, height: planet.height }, ...('surface_patches' in planet ? planet.surface_patches ?? [] : [])].slice(0, 7);
  const localWidth = Math.max(1, ...patches.map(p => p.bounds.width));
  const localHeight = Math.max(1, patches.reduce((sum, p) => sum + p.bounds.height, 0));
  let offset = 0;
  const packed = patches.map(p => { const result = { ...p, offset }; offset += p.bounds.height; return result; });
  const sampleLocal = localSampler(planet, effectiveFog);
  // 多补片窗口：每个补片单独建图集，再按行拼进一张 local 图集（通道语义相同）。
  // 单补片且尺寸未变时复用上一版 local 图集做增量；多补片是拼接出来的新纹理，
  // 每个补片图集单独建（成本本来就小），不做增量。
  const previousLocal = state.localPatches && packed.length === 1 ? state.localPatches[0] : undefined;
  const localAtlases = packed.map((patch, index) => buildAtlas({
    width: patch.bounds.width, height: patch.bounds.height, boundsX: patch.bounds.x, boundsY: patch.bounds.y,
    faceSize: planet.surface.face_size,
    previous: index === 0 ? previousLocal : undefined,
    sample: (x, y) => {
      const row = y - patch.bounds.y;
      const terrain = patch.terrain?.[row]?.[x - patch.bounds.x] ?? 'unknown';
      const explored = patch.explored ? Boolean(patch.explored[row]?.[x - patch.bounds.x]) : terrain !== 'unknown';
      const visible = patch.visible ? Boolean(patch.visible[row]?.[x - patch.bounds.x]) : terrain !== 'unknown';
      return { terrain, explored, visible, height: patch.height?.[row]?.[x - patch.bounds.x] ?? sampleLocal(x, y).height };
    },
  }));
  const localAtlas = combineAtlases(localAtlases, packed, localWidth, localHeight);
  // 单补片时 combineAtlases 直接返回补片图集本身：这时它就是 local，不能 dispose（审查 P2-2）。
  if (localAtlas !== localAtlases[0]) {
    for (const atlas of localAtlases) {
      if (atlas !== state.local) disposeAtlas(atlas);
    }
  }
  state.localPatches = localAtlas === localAtlases[0] ? [localAtlas] : undefined;
  state.uniforms.swPatchBounds.value.forEach((v, i) => {
    const p = packed[i];
    if (!p) { v.set(0, 0, 0, 0); return; }
    v.set(p.bounds.x / planet.map_width, p.bounds.y / planet.map_height, p.bounds.width / planet.map_width, p.bounds.height / planet.map_height);
    state.uniforms.swPatchUV.value[i].set(0, p.offset / localHeight, p.bounds.width / localWidth, p.bounds.height / localHeight);
  });
  // 若 buildAtlas 走内容等价快路径直接复用 previous，严禁误 dispose 当前仍在用的纹理！
  if (globalAtlas !== state.overview) disposeAtlas(state.overview);
  if (localAtlas !== state.local) disposeAtlas(state.local);
  state.overview = globalAtlas;
  state.local = localAtlas;
  state.uniforms.swOverviewColor.value = globalAtlas.color;
  state.uniforms.swOverviewProperties.value = globalAtlas.properties;
  state.uniforms.swLocalColor.value = localAtlas.color;
  state.uniforms.swLocalProperties.value = localAtlas.properties;
  state.uniforms.swOverviewHeat.value = globalAtlas.heat;
  state.uniforms.swLocalHeat.value = localAtlas.heat;
  state.uniforms.swOverviewSdf.value = globalAtlas.sdf;
  state.uniforms.swLocalSdf.value = localAtlas.sdf;
  state.uniforms.swMapDimensions.value.set(planet.map_width, planet.map_height);
  state.uniforms.swLocalDimensions.value.set(localWidth, localHeight);
  state.uniforms.swOverviewDimensions.value.set(overviewWidth, overviewHeight);
  state.uniforms.swSdfSupersample.value = SDF_SUPERSAMPLE;
  // 群落（按星球 kind + ID 种子）：不同星球在沉稳矿岩基底上呈现克制的冷暖微偏（修复旧版 hue≈0 落到纯红橙的偏色）。
  const profile = biomeProfile(planet.kind, planet.planet_id);
  state.uniforms.swSoilWeights.value.set(...profile.soilWeights);
  const shift = profile.hueShift;
  const tint = profile.kind === 'ice'
    ? new THREE.Color(0.96 - shift * 0.3, 0.99, 1.03 + shift * 0.3)
    : new THREE.Color(0.96 + shift * 0.45, 0.985 + shift * 0.15, 0.995 - shift * 0.35);
  state.uniforms.swBiomeTint.value.set(tint.r, tint.g, tint.b);
  state.uniforms.swBiomeSaturation.value = profile.saturation;
  state.uniforms.swBiomeBrightness.value = profile.brightness;
  state.uniforms.swBiomeIce.value = profile.kind === 'ice' ? 1 : 0;
  state.uniforms.swSeed.value = planetSeedValue(planet.planet_id);
}

/** 把多补片图集按行拼成一张（每张 RGBA8 1024 级像素；仅在地表数据变化时调用）。 */
function combineAtlases(atlases: AtlasSet[], packed: { offset: number; bounds: { width: number; height: number } }[], width: number, height: number): AtlasSet {
  if (atlases.length === 1) return atlases[0];
  // 逐格图集（最近邻）与 SDF（按 SDF_SUPERSAMPLE 超采样、线性过滤）分辨率不同，分开拼。
  const make = (pick: (atlas: AtlasSet) => THREE.DataTexture, scale: number, linear: boolean) => {
    const bytes = new Uint8Array(width * scale * height * scale * 4);
    atlases.forEach((atlas, index) => {
      const source = pick(atlas).image.data as Uint8Array;
      const patch = packed[index];
      const rowBytes = patch.bounds.width * scale * 4;
      for (let row = 0; row < patch.bounds.height * scale; row++) {
        const target = ((patch.offset * scale + row) * width * scale) * 4;
        bytes.set(source.subarray(row * rowBytes, row * rowBytes + rowBytes), target);
      }
    });
    const texture = new THREE.DataTexture(bytes, width * scale, height * scale, THREE.RGBAFormat);
    texture.colorSpace = THREE.NoColorSpace;
    const filter = linear ? THREE.LinearFilter : THREE.NearestFilter;
    texture.minFilter = filter; texture.magFilter = filter;
    texture.generateMipmaps = false; texture.needsUpdate = true;
    return texture;
  };
  return {
    color: make(a => a.color, 1, false), properties: make(a => a.properties, 1, false),
    heat: make(a => a.heat, 1, false),
    sdf: make(a => a.sdf, SDF_SUPERSAMPLE, true),
  };
}

function planetSeedValue(planetId: string) {
  let hash = 2166136261;
  for (let i = 0; i < planetId.length; i++) { hash ^= planetId.charCodeAt(i); hash = Math.imul(hash, 16777619); }
  return ((hash >>> 0) % 1000) / 1000;
}

export function disposePlanetSurface(mesh: PlanetSurface) {
  const state = states.get(mesh);
  if (state) {
    disposeAtlas(state.overview); disposeAtlas(state.local);
    const refresh = mesh.userData.terrainTextureRefresh as ((textures: TerrainTextures) => void) | undefined;
    if (refresh) textureListeners.delete(refresh);
    // 纹理库与预烘焙噪声图是跨星球共享的：这里不 dispose，只解除监听。
    states.delete(mesh);
  }
  mesh.geometry.dispose();
  mesh.material.dispose();
}

/** Water motion is presentation time, independent of the authoritative simulation tick. */
/** 迷雾图层开关（R20-A D5）：0 = 关闭测绘面纱/未探索遮罩，1 = 开启。 */
export function setPlanetSurfaceFog(mesh: PlanetSurface, enabled: boolean) {
  const state = states.get(mesh);
  if (!state) return;
  state.uniforms.swFog.value = enabled ? 1 : 0;
}

export function updatePlanetSurfaceTime(mesh: PlanetSurface, seconds: number) {
  const state = states.get(mesh);
  if (state) state.uniforms.swTime.value = seconds;
}

/** 水面反射/高光需要对象空间的太阳方向与相机位置（每帧或相机变化时写一次）。 */
export function updatePlanetSurfaceView(mesh: PlanetSurface, sunObject: THREE.Vector3, cameraObject: THREE.Vector3) {
  const state = states.get(mesh);
  if (!state) return;
  state.uniforms.swSunObject.value.copy(sunObject);
  state.uniforms.swCameraObject.value.copy(cameraObject);
}

/** 同步地表三平面纹理与水法线的各向异性过滤（不触发 88MB DataArrayTexture 重新上传）。 */
export function setPlanetSurfaceAnisotropy(mesh: PlanetSurface, anisotropy: number) {
  const cap = Math.max(1, Math.round(anisotropy));
  terrainAnisotropyCap = cap;
  if (sharedPlaceholder) setTerrainTexturesAnisotropy(sharedPlaceholder, cap);
  const state = states.get(mesh);
  const waterNormal = state?.uniforms.swWaterNormal.value;
  if (waterNormal && waterNormal.anisotropy !== cap) {
    waterNormal.anisotropy = cap;
  }
}

/** 测试钩子：当前状态（图集与 uniform）便于断言纹理通道语义。 */
export function terrainUniforms(mesh: PlanetSurface) {
  return states.get(mesh)?.uniforms;
}

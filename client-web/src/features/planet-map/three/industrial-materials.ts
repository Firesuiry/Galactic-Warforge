import * as THREE from 'three';

/** 材质族 → 贴图组名（`public/assets/textures/materials/<组>-{albedo,orm,normal}.webp`）。 */
export type PbrFamily = 'ceramic' | 'alloy' | 'graphite' | 'plate' | 'rubber' | 'plastic';
const FILES: Record<PbrFamily, string> = {
  ceramic: 'painted_metal',
  alloy: 'brushed_metal',
  graphite: 'plate_metal',
  plate: 'diamond_plate',
  rubber: 'rubber',
  plastic: 'plastic',
};

const ROOT = '/assets/textures/materials/';
/**
 * 各套 albedo 的平均色（sRGB，1024² 取样均值）。贴图是「中性」细节层：
 * 材质把 `albedo * tint` 画出来，tint = 目标色 / 均值，于是平均色正好等于调色板的阵营色，
 * 换贴图只需要改这张表（assets 改动时重算一次）。
 */
export const MEAN_ALBEDO: Record<PbrFamily, string> = {
  ceramic: '#c2e3e8',
  alloy: '#848b92',
  graphite: '#80858c',
  plate: '#767c7e',
  rubber: '#1a1c1d',
  plastic: '#eeeae9',
};
/**
 * 纹素密度（M1）：**每格 1 次重复**，与 `face_size` 无关。
 *
 * 三平面映射的采样坐标是着色器里的 `transformed`（含实例矩阵）。静态/动态合批的实例矩阵是
 * **图层空间**（`inverse(layer.matrixWorld) × root.matrixWorld`），1 格 = `tileScale` 个图层单位
 * （face 288 约 0.386，face 816 约 0.153）。所以 uniform = `repeat / tileScale` 才是「每格 1 次」；
 * 场景在 `setData` 时用 `setIndustrialTileScale()` 把当前地图的 `tileScale` 写进来。
 */
let tileScale = 1;
/** 已建的三平面材质：地图换 face_size 时统一改 uniform（不重编译着色器）。 */
const triplanarScales = new Set<{ uniform: { value: number }; repeat: number }>();

/** 场景同步地图尺寸时调用：所有三平面材质的重复密度按当前格边长换算。 */
export function setIndustrialTileScale(value: number) {
  tileScale = value > 0 ? value : 1;
  for (const entry of triplanarScales) entry.uniform.value = entry.repeat / tileScale;
}

/** 当前每格对应的重复次数（测试钩子：材质 `uTriScale × tileScale` 应恒为 repeat）。 */
export function industrialTileScale() { return tileScale; }

interface LoadedSet {
  albedo: THREE.Texture;
  orm: THREE.Texture;
  normal: THREE.Texture;
}

const textures = new Map<PbrFamily, LoadedSet>();
let loading: Promise<boolean> | undefined;
const readyCallbacks: (() => void)[] = [];

function textureOf(image: THREE.Texture, colorSpace: THREE.ColorSpace) {
  image.wrapS = image.wrapT = THREE.RepeatWrapping;
  image.colorSpace = colorSpace;
  image.anisotropy = 4;
  image.generateMipmaps = true;
  image.minFilter = THREE.LinearMipmapLinearFilter;
  image.magFilter = THREE.LinearFilter;
  image.needsUpdate = true;
  return image;
}

/**
 * 预加载 PBR 材质贴图（异步，模块级单例）。与 GLB 预加载同一模式：
 * 期间继续用程序纹理，完成后场景调 `reloadModels()` 重建实体。
 * 单套失败只回退该材质族的程序纹理，不抛错（`?procedural-textures` 可整体跳过）。
 */
export function preloadIndustrialMaterials(): Promise<boolean> {
  if (loading) return loading;
  if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('procedural-textures')) {
    loading = Promise.resolve(false);
    return loading;
  }
  const loader = new THREE.TextureLoader();
  const load = (file: string, colorSpace: THREE.ColorSpace) => new Promise<THREE.Texture>((resolve, reject) => {
    loader.load(`${ROOT}${file}`, (texture) => resolve(textureOf(texture, colorSpace)), undefined, () => reject(new Error(file)));
  });
  loading = Promise.all((Object.keys(FILES) as PbrFamily[]).map(async (family) => {
    const file = FILES[family];
    try {
      const [albedo, orm, normal] = await Promise.all([
        load(`${file}-albedo.webp`, THREE.SRGBColorSpace),
        load(`${file}-orm.webp`, THREE.NoColorSpace),
        load(`${file}-normal.webp`, THREE.NoColorSpace),
      ]);
      textures.set(family, { albedo, orm, normal });
    } catch {
      // 单套失败：该族回退程序纹理（`materialTextures()` 返回 undefined）。
    }
  })).then(() => {
    const callbacks = readyCallbacks.splice(0);
    for (const callback of callbacks) callback();
    return textures.size > 0;
  });
  return loading;
}

/**
 * 贴图加载完成回调（传送带 / 分拣器用：它们在场景构造时先建了纯色材质，
 * 贴图就绪后自己换掉，不必让场景再记一处调用）。已就绪时同步执行。
 */
export function onIndustrialMaterialsReady(callback: () => void) {
  if (textures.size > 0) callback();
  else readyCallbacks.push(callback);
}

/** 某材质族的贴图组（未就绪返回 undefined；调用方回退程序纹理）。 */
export function materialTextures(family: PbrFamily): { albedo: THREE.Texture; orm: THREE.Texture; normal: THREE.Texture } | undefined {
  return textures.get(family);
}

/** 贴图是否就绪（同步查询）。 */
export function industrialMaterialsReady(): boolean {
  return textures.size > 0;
}

/**
 * 三平面映射注入：不依赖几何 UV，按对象空间位置采样三张贴图并按法线混合，
 * 所以任意几何体（RoundedBox、圆柱、挤出刀片、GLB）的纹素密度一致（1 格 = 1 次重复）。
 *
 * 用 `onBeforeCompile` 改 `MeshStandardMaterial` 的着色器；uniform 存在
 * `material.userData.triplanar` 里，材质共享时所有实例共用同一组 uniform（同一材质族）。
 * `instanceMatrix` 在 `begin_vertex` 之前已乘进 `transformed`（three 的 project_vertex 之前），
 * 所以这里拿到的对象坐标已含实例矩阵，同类实例的纹理相位一致。
 */
export function applyTriplanar(material: THREE.MeshStandardMaterial, set: LoadedSet, repeat = 1) {
  const uniforms = {
    uTriAlbedo: { value: set.albedo },
    uTriOrm: { value: set.orm },
    uTriNormal: { value: set.normal },
    uTriScale: { value: repeat / tileScale },
    uTriTint: { value: new THREE.Color(1, 1, 1) },
  };
  material.userData.triplanar = uniforms;
  const entry = { uniform: uniforms.uTriScale, repeat };
  triplanarScales.add(entry);
  material.addEventListener('dispose', () => triplanarScales.delete(entry));
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        varying vec3 vTriPosition;
        varying vec3 vTriNormal;
        varying vec3 vTriViewX;
        varying vec3 vTriViewY;
        varying vec3 vTriViewZ;`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        // 对象/图层坐标与法线（同步乘 instanceMatrix），三平面采样空间与法线朝向严格一致。
        vTriPosition = transformed;
        vec3 triObjNormal = objectNormal;
        #ifdef USE_INSTANCING
          vTriPosition = (instanceMatrix * vec4(transformed, 1.0)).xyz;
          triObjNormal = mat3(instanceMatrix) * triObjNormal;
        #endif
        vTriNormal = normalize(triObjNormal);
        // 连续三轴视图空间基：消除 45° 倒角/圆柱面的切线跳变。
        vTriViewX = normalize(normalMatrix * vec3(1.0, 0.0, 0.0));
        vTriViewY = normalize(normalMatrix * vec3(0.0, 1.0, 0.0));
        vTriViewZ = normalize(normalMatrix * vec3(0.0, 0.0, 1.0));`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform sampler2D uTriAlbedo;
        uniform sampler2D uTriOrm;
        uniform sampler2D uTriNormal;
        uniform float uTriScale;
        uniform vec3 uTriTint;
        varying vec3 vTriPosition;
        varying vec3 vTriNormal;
        varying vec3 vTriViewX;
        varying vec3 vTriViewY;
        varying vec3 vTriViewZ;
        vec4 triplanarSample(sampler2D tex, vec3 weights) {
          vec3 p = vTriPosition * uTriScale;
          vec4 x = texture2D(tex, p.zy);
          vec4 y = texture2D(tex, p.xz);
          vec4 z = texture2D(tex, p.xy);
          return x * weights.x + y * weights.y + z * weights.z;
        }`)
      .replace('#include <map_fragment>', `
        vec3 triGeoN = normalize(vTriNormal);
        vec3 triWeights = pow(abs(triGeoN), vec3(4.5));
        triWeights /= max(triWeights.x + triWeights.y + triWeights.z, 1e-4);
        vec4 triAlbedo = triplanarSample(uTriAlbedo, triWeights);
        vec4 triOrm = triplanarSample(uTriOrm, triWeights);
        // 启用 ORM.R 通道的环境光遮蔽（面板缝、铆钉、花纹钢板凹槽立体感）。
        float triOcclusion = mix(0.58, 1.0, clamp(triOrm.r, 0.0, 1.0));
        diffuseColor.rgb *= triAlbedo.rgb * uTriTint * mix(0.76, 1.0, triOcclusion);`)
      .replace('#include <roughnessmap_fragment>', `
        float roughnessFactor = clamp(roughness * mix(0.72, 1.15, triOrm.g), 0.16, 0.96);`)
      .replace('#include <metalnessmap_fragment>', `
        float metalnessFactor = clamp(metalness * mix(0.82, 1.12, triOrm.b), 0.0, 0.96);`)
      .replace('#include <normal_fragment_maps>', `
        vec3 triP = vTriPosition * uTriScale;
        vec2 triNX = texture2D(uTriNormal, triP.zy).xy * 2.0 - 1.0;
        vec2 triNY = texture2D(uTriNormal, triP.xz).xy * 2.0 - 1.0;
        vec2 triNZ = texture2D(uTriNormal, triP.xy).xy * 2.0 - 1.0;
        // 连续三轴切线空间扰动并投影到几何切平面，避免倒角/圆面 45° 接缝硬跳变。
        vec3 triPert = vec3(0.0, triNX.y, triNX.x) * triWeights.x
          + vec3(triNY.x, 0.0, triNY.y) * triWeights.y
          + vec3(triNZ.x, triNZ.y, 0.0) * triWeights.z;
        triPert -= triGeoN * dot(triPert, triGeoN);
        vec3 triObjMapped = normalize(triGeoN + triPert * 0.85);
        vec3 triMapped = normalize(vTriViewX * triObjMapped.x + vTriViewY * triObjMapped.y + vTriViewZ * triObjMapped.z);
        #ifdef DOUBLE_SIDED
          triMapped *= faceDirection;
        #endif
        normal = triMapped;`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        reflectedLight.indirectDiffuse *= triOcclusion;
        reflectedLight.indirectSpecular *= mix(0.65, 1.0, triOcclusion);`);
  };
  material.customProgramCacheKey = () => 'industrial-triplanar';
}

/**
 * 构造一个带 PBR 贴图的工业材质（同一材质族只建一次，所有建筑/单位共享）。
 * 贴图未就绪或该族加载失败时返回 null，调用方回退程序纹理（`industrial-finishes.ts`）。
 */
/**
 * 阵营色 tint = 目标色 / 贴图均值（线性空间，各算一次）。
 * `new THREE.Color(hex)` 在 three r152+ 已按 sRGB 解析到工作色彩空间（`ColorManagement` 默认开启），
 * 不能再 `convertSRGBToLinear()`：二次压缩会把白陶瓷推成过曝暖白（审查 M2）。
 */
export function pbrTint(family: PbrFamily, color: string): THREE.Color {
  const target = new THREE.Color(color);
  const mean = new THREE.Color(MEAN_ALBEDO[family]);
  return new THREE.Color(
    target.r / Math.max(mean.r, 1e-3),
    target.g / Math.max(mean.g, 1e-3),
    target.b / Math.max(mean.b, 1e-3),
  );
}

export function createPbrMaterial(
  family: PbrFamily,
  color: string,
  parameters: Omit<THREE.MeshStandardMaterialParameters, 'color' | 'map' | 'roughnessMap' | 'metalnessMap' | 'normalMap'> = {},
  repeat = 1,
): THREE.MeshStandardMaterial | null {
  const set = textures.get(family);
  if (!set) return null;
  const material = new THREE.MeshStandardMaterial({ ...parameters, color: 0xffffff });
  applyTriplanar(material, set, repeat);
  const uniforms = material.userData.triplanar as { uTriTint: { value: THREE.Color } };
  uniforms.uTriTint.value.copy(pbrTint(family, color));
  return material;
}

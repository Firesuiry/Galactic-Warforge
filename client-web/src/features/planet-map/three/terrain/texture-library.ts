/**
 * 地表纹理库（第 23 轮 3A 画质地表分支 + GPU 性能优化）。
 *
 * 素材：`client-web/public/assets/textures/terrain/`（ambientCG CC0，1K → 1024² webp），
 * 见该目录 `THIRD_PARTY.md`。每层两张图：
 * - `*_albedo.webp`（sRGB，RGBA8 以便 WebGL2 按 sRGB 上传）；
 * - `*_packed.webp`：R = 法线 x，G = 法线 y（OpenGL 约定），B = 粗糙度，A = 高度。
 *
 * 加载后画进一张 `DataArrayTexture`（一层一张 1024² 图），着色器里用 `texture(sampler2DArray, …)`
 * 按群落层号取样——比 N 个 sampler2D 省采样器槽位，也便于在同一材质里混 5–8 层。
 * 纹理未就绪时（首帧、离线夹具）着色器按层号用程序化近似色，不会出现白/黑地形。
 */
import * as THREE from 'three';

export const TERRAIN_LAYER_NAMES = [
  'moss_grass', 'grass', 'volcanic_soil', 'gravel', 'mud', 'sand_mud',
  'basalt', 'lichen_rock', 'snow', 'ice', 'lava',
] as const;
export type TerrainLayerName = typeof TERRAIN_LAYER_NAMES[number];
export const TERRAIN_LAYER = Object.fromEntries(TERRAIN_LAYER_NAMES.map((name, index) => [name, index])) as Record<TerrainLayerName, number>;

/** 程序化近似色：纹理未加载时用（与校准后的电影级矿岩地层一致，避免闪白或橘斑）。 */
export const TERRAIN_LAYER_TINT: [number, number, number][] = [
  [0.20, 0.24, 0.14], // moss_grass
  [0.23, 0.27, 0.15], // grass
  [0.16, 0.15, 0.13], // volcanic_soil
  [0.21, 0.20, 0.19], // gravel
  [0.14, 0.13, 0.10], // mud
  [0.29, 0.26, 0.20], // sand_mud
  [0.10, 0.10, 0.11], // basalt
  [0.15, 0.17, 0.13], // lichen_rock
  [0.86, 0.89, 0.93], // snow
  [0.62, 0.76, 0.80], // ice
  [0.62, 0.22, 0.10], // lava
];

export interface TerrainTextures {
  /** 每层 RGBA：albedo.rgb（sRGB 编码）+ 占位 alpha。 */
  albedo: THREE.DataArrayTexture;
  /** 每层 RGBA：法线 xy、粗糙度、高度（线性）。 */
  packed: THREE.DataArrayTexture;
  /** 真实像素（原地更新：纹理对象与 GPU 上传分开，便于「占位 → 真实」只上传一次）。 */
  albedoPixels: Uint8Array;
  packedPixels: Uint8Array;
  /** 岩浆自发光（层号 = `TERRAIN_LAYER.lava` 的层；单独一张 2D 图）。 */
  lavaEmissive: THREE.Texture | null;
  dispose(): void;
}

const DEFAULT_SIZE = 1024;
const BASE = `${import.meta.env.BASE_URL ?? '/'}assets/textures/terrain`;

/** 线性 0..1 → sRGB 字节（占位层与真实 albedo 一样按 sRGB 编码存放）。 */
function srgbByte(value: number) {
  const linear = Math.min(1, Math.max(0, value));
  return Math.round((linear <= 0.0031308 ? linear * 12.92 : 1.055 * Math.pow(linear, 1 / 2.4) - 0.055) * 255);
}

/** 打包小端 RGBA 4 字节为单个 Uint32，配合 Uint32Array.fill 瞬间填满单层像素。 */
function packRGBA(r: number, g: number, b: number, a: number): number {
  return ((a & 0xff) << 24) | ((b & 0xff) << 16) | ((g & 0xff) << 8) | (r & 0xff);
}

/** 占位层写进整块数组的指定层（albedo 是 sRGB 字节，占位色按 sRGB 编码）。 */
function tintLayer(target: Uint8Array, layer: number, size: number, rgb: [number, number, number]) {
  const pixelCount = size * size;
  const [r, g, b] = rgb.map(srgbByte);
  const view = new Uint32Array(target.buffer, target.byteOffset + layer * pixelCount * 4, pixelCount);
  view.fill(packRGBA(r, g, b, 255));
}

/** 原地填充 packed 占位层（避免为每层额外分配 4MB 临时 Uint8Array）。 */
function fillPlaceholderPackedLayer(target: Uint8Array, layer: number, size: number, rough: number, height: number) {
  const pixelCount = size * size;
  const view = new Uint32Array(target.buffer, target.byteOffset + layer * pixelCount * 4, pixelCount);
  view.fill(packRGBA(128, 128, Math.round(rough * 255), Math.round(height * 255)));
}

/** 程序化占位层：纹理加载完成前/失败时的安全底色（与真实 albedo 平均色同量级）。 */
export function createPlaceholderTerrainTextures(size: number = DEFAULT_SIZE): TerrainTextures {
  const texSize = Math.max(64, Math.round(size));
  const layers = TERRAIN_LAYER_NAMES.length;
  const albedoData = new Uint8Array(texSize * texSize * 4 * layers);
  const packedData = new Uint8Array(texSize * texSize * 4 * layers);
  const roughness = [0.92, 0.9, 0.88, 0.9, 0.9, 0.86, 0.8, 0.85, 0.72, 0.4, 0.62];
  TERRAIN_LAYER_NAMES.forEach((_, layer) => {
    tintLayer(albedoData, layer, texSize, TERRAIN_LAYER_TINT[layer]);
    fillPlaceholderPackedLayer(packedData, layer, texSize, roughness[layer], 0.5);
  });
  const albedo = new THREE.DataArrayTexture(albedoData, texSize, texSize, layers);
  albedo.format = THREE.RGBAFormat; albedo.type = THREE.UnsignedByteType;
  // 必须是 sRGB：纹理存储不可变（texStorage3D），首帧就以 SRGB8_ALPHA8 分配，
  // 之后原地换真实像素也继续走 sRGB 解码；先线性后改 sRGB 会得到「发灰发白」的地表。
  albedo.colorSpace = THREE.SRGBColorSpace;
  albedo.minFilter = THREE.LinearMipmapLinearFilter; albedo.magFilter = THREE.LinearFilter;
  albedo.generateMipmaps = true; albedo.wrapS = albedo.wrapT = THREE.RepeatWrapping; albedo.needsUpdate = true;
  const packed = new THREE.DataArrayTexture(packedData, texSize, texSize, layers);
  packed.format = THREE.RGBAFormat; packed.type = THREE.UnsignedByteType;
  packed.colorSpace = THREE.NoColorSpace;
  packed.minFilter = THREE.LinearMipmapLinearFilter; packed.magFilter = THREE.LinearFilter;
  packed.generateMipmaps = true; packed.wrapS = packed.wrapT = THREE.RepeatWrapping; packed.needsUpdate = true;
  return {
    albedo, packed, albedoPixels: albedoData, packedPixels: packedData, lavaEmissive: null,
    dispose() { albedo.dispose(); packed.dispose(); },
  };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.decoding = 'async';
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`纹理加载失败：${url}`));
    image.src = url;
  });
}

/**
 * 调色（第 23 轮第二轮 L17）：把每层 albedo 的**平均色**校正到美术方向的指定色，
 * 同时保留纹理自身的明暗/色相变化（按像素相对均值做比例缩放，压缩到 0.62 次方）。
 *
 * 不这么做的话，ambientCG 的原图各自偏色：火山土平均色 (152,147,87) 是暖黄，
 * 大面积铺开会让整块地表读成黄绿色、亮度也压不住。校正后地表的主色由这里定，
 * 纹理只贡献「起伏与斑驳」。
 */
const LAYER_TARGET: Partial<Record<TerrainLayerName, [number, number, number]>> = {
  // 可建造地（Round 2 电影级行星矿岩地层）：压低刺眼暖黄/橘斑，统一明度区间为沉稳苔灰橄榄 +
  // 铁板岩火山土 + 细腻玄武碎石，让金属工厂、建筑长阴影与彩色传送带获得戏剧性的主客体分离。
  moss_grass: [0.425, 0.468, 0.342],
  grass: [0.462, 0.502, 0.358],
  volcanic_soil: [0.388, 0.368, 0.336],
  gravel: [0.436, 0.428, 0.412],
  mud: [0.348, 0.326, 0.288],
  sand_mud: [0.495, 0.468, 0.414],
  // 阻挡格：冷调深玄武岩与风化地衣岩，稳固托底。
  basalt: [0.255, 0.260, 0.278],
  lichen_rock: [0.338, 0.356, 0.320],
};

const srgbToLinear = (value: number) => (value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4));
const linearToSrgb = (value: number) => (value <= 0.0031308 ? value * 12.92 : 1.055 * Math.pow(value, 1 / 2.4) - 0.055);

/** 256 级 sRGB 字节 → 线性值查找表，避免对每层 1024²×3 像素做数百万次 Math.pow。 */
const SRGB_TO_LINEAR_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  SRGB_TO_LINEAR_LUT[i] = srgbToLinear(i / 255);
}

/** 按层校正平均色到目标值；`data` 是该层的 sRGB 字节（原地修改，256 级 LUT 加速）。 */
function calibrateLayer(name: TerrainLayerName, data: Uint8Array, offset: number, length: number) {
  const target = LAYER_TARGET[name];
  if (!target) return;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  const end = offset + length;
  for (let i = offset; i < end; i += 4) {
    sumR += SRGB_TO_LINEAR_LUT[data[i]];
    sumG += SRGB_TO_LINEAR_LUT[data[i + 1]];
    sumB += SRGB_TO_LINEAR_LUT[data[i + 2]];
  }
  const count = length / 4;
  const meanR = Math.max(1e-4, sumR / count);
  const meanG = Math.max(1e-4, sumG / count);
  const meanB = Math.max(1e-4, sumB / count);
  const targetR = srgbToLinear(target[0]);
  const targetG = srgbToLinear(target[1]);
  const targetB = srgbToLinear(target[2]);

  // 为 R/G/B 各构建 256 项映射表：将每层 300 万+ 次 Math.pow 降至 768 次，结果逐字节等价。
  const lutR = new Uint8Array(256);
  const lutG = new Uint8Array(256);
  const lutB = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    const lin = Math.max(1e-4, SRGB_TO_LINEAR_LUT[v]);
    lutR[v] = Math.round(Math.min(1, Math.max(0, linearToSrgb(targetR * Math.pow(lin / meanR, 0.62)))) * 255);
    lutG[v] = Math.round(Math.min(1, Math.max(0, linearToSrgb(targetG * Math.pow(lin / meanG, 0.62)))) * 255);
    lutB[v] = Math.round(Math.min(1, Math.max(0, linearToSrgb(targetB * Math.pow(lin / meanB, 0.62)))) * 255);
  }

  for (let i = offset; i < end; i += 4) {
    data[i] = lutR[data[i]];
    data[i + 1] = lutG[data[i + 1]];
    data[i + 2] = lutB[data[i + 2]];
  }
}

/**
 * 统一设置地表纹理阵列的各向异性过滤（由渲染器硬件上限与画质档位决定）。
 *
 * 关键性能约定（Three.js r186 WebGLTextures）：
 * `getTextureCacheKey(texture)` 包含 `anisotropy`，若在修改 `anisotropy` 后给
 * 11 层 1024² `DataArrayTexture` 置 `needsUpdate = true`（递增 `version` 与 `source.version`），
 * 会触发新建 WebGLTexture + `texStorage3D` + 88MB `texSubImage3D` + 11 层 `generateMipmap` 全量重传。
 * 因此此处只更新 `.anisotropy` 属性、绝不置 `needsUpdate = true`：
 * - 首帧上传前调用时（占位纹理 `version === 1` 尚未上传），首次上传会自动带上最新 `anisotropy`；
 * - 真实 WebP 加载完毕时，`loadTerrainTextures` 的单次 `needsUpdate = true` 会带上最新 `anisotropy`；
 * - 运行时切画质档位不再触发 88MB GPU 全量重传卡顿。
 */
export function setTerrainTexturesAnisotropy(textures: TerrainTextures, anisotropy: number) {
  const cap = Math.max(1, Math.round(anisotropy));
  if (textures.albedo.anisotropy !== cap) {
    textures.albedo.anisotropy = cap;
  }
  if (textures.packed.anisotropy !== cap) {
    textures.packed.anisotropy = cap;
  }
  if (textures.lavaEmissive && textures.lavaEmissive.anisotropy !== cap) {
    textures.lavaEmissive.anisotropy = cap;
  }
}

/** 复用同一个临时 canvas 把 webp 绘入目标层，避免为 22 张图反复创建/销毁 1024² canvas 缓冲。 */
function drawLayer(
  context: CanvasRenderingContext2D,
  size: number,
  image: HTMLImageElement,
  target: Uint8Array,
  layer: number,
  name: TerrainLayerName,
  calibrate = true,
) {
  context.drawImage(image, 0, 0, size, size);
  const pixels = context.getImageData(0, 0, size, size).data;
  const layerBytes = size * size * 4;
  const offset = layer * layerBytes;
  target.set(pixels, offset);
  if (calibrate) calibrateLayer(name, target, offset, layerBytes);
}

/**
 * 异步加载全部地表层。返回的纹理对象立即可用（先占位层），加载完成后原地换数据。
 * `onReady` 在真实纹理写入后调用一次（调用方据此更新非阵列辅助贴图引用）。
 */
export async function loadTerrainTextures(
  placeholder: TerrainTextures = createPlaceholderTerrainTextures(),
  onReady?: (textures: TerrainTextures) => void,
): Promise<TerrainTextures> {
  // 占位层由调用方提供（页面内共享一套）：真实像素原地填入同一组 DataArrayTexture，
  // 不再另建一套 11 层 × 1024² × RGBA 的数组（审查 P2-4）。
  const textures = placeholder;
  const albedoData = textures.albedoPixels;
  const packedData = textures.packedPixels;
  const texSize = textures.albedo.image.width || DEFAULT_SIZE;

  const canvas = document.createElement('canvas');
  canvas.width = texSize;
  canvas.height = texSize;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) {
    canvas.width = 0;
    canvas.height = 0;
    return textures;
  }
  context.imageSmoothingEnabled = true;

  try {
    const jobs: Promise<void>[] = [];
    TERRAIN_LAYER_NAMES.forEach((name, layer) => {
      jobs.push(
        loadImage(`${BASE}/${name}_albedo.webp`).then((image) =>
          drawLayer(context, texSize, image, albedoData, layer, name, true)),
      );
      // packed 图是数据（法线/粗糙/高度），不参与调色。
      jobs.push(
        loadImage(`${BASE}/${name}_packed.webp`).then((image) =>
          drawLayer(context, texSize, image, packedData, layer, name, false)),
      );
    });
    await Promise.all(jobs);
  } catch (error) {
    // 缺图时保留占位层：画面仍有正确群落色，只是没有细节。
    console.warn('[terrain] 地表纹理加载不完整，使用占位层', error);
    return textures;
  } finally {
    // 立即释放临时 2D canvas 的后备缓冲。
    canvas.width = 0;
    canvas.height = 0;
  }

  // 真实 albedo 与占位层同为 sRGB 字节；纹理已按 SRGB8_ALPHA8 分配，直接原地单次上传真实像素。
  textures.albedo.needsUpdate = true;
  textures.packed.needsUpdate = true;

  try {
    const emissive = await loadImage(`${BASE}/lava_emissive.webp`);
    const texture = new THREE.Texture(emissive);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.minFilter = THREE.LinearMipmapLinearFilter; texture.magFilter = THREE.LinearFilter;
    texture.anisotropy = textures.albedo.anisotropy;
    texture.generateMipmaps = true;
    texture.needsUpdate = true;
    textures.lavaEmissive = texture;
  } catch {
    textures.lavaEmissive = null;
  }
  onReady?.(textures);
  return textures;
}

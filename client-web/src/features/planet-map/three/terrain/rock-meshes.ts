/**
 * 扫描岩石资源加载（第 23 轮 3A 画质地表分支）。
 *
 * 资产：`client-web/public/assets/models/rocks/*.bin`（Poly Haven CC0，减面到 ≤1.8k 三角，
 * 来源与改动见该目录 `THIRD_PARTY.md`）。格式是自定义紧凑二进制，不是 GLB：
 *   uint32 头长 + JSON 头 + uint32 索引数 + uint32 索引 + float32 顶点（pos3, normal3, uv2）
 *
 * 加载是异步的：场景构造后调用一次 `preloadRockMeshes()`，完成前地表装饰用程序化碎石，
 * 完成后回调重建。同一几何/材质在实例间共享（InstancedMesh 合批）。
 */
import * as THREE from 'three';

export interface RockMeshAsset {
  name: string;
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  faces: number;
}

const BASE = `${import.meta.env.BASE_URL ?? '/'}assets/models/rocks`;
export const ROCK_MESH_NAMES = ['boulder_a', 'boulder_b', 'boulder_c'] as const;

async function loadBinary(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`岩石资源加载失败：${url}`);
  return response.arrayBuffer();
}

function loadTexture(url: string, colorSpace: THREE.ColorSpace) {
  return new Promise<THREE.Texture>((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const texture = new THREE.Texture(image);
      texture.colorSpace = colorSpace;
      texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      texture.generateMipmaps = true;
      texture.needsUpdate = true;
      resolve(texture);
    };
    image.onerror = () => reject(new Error(`岩石贴图加载失败：${url}`));
    image.src = url;
  });
}

/** 解析自定义岩石二进制。 */
export function parseRockBinary(buffer: ArrayBuffer, name: string): { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array; faces: number } {
  const view = new DataView(buffer);
  let offset = 0;
  const headerLength = view.getUint32(offset, true); offset += 4;
  offset += headerLength; // JSON 头（faces/verts/license），渲染不需要
  const indexCount = view.getUint32(offset, true); offset += 4;
  // JSON 头长度不保证 4 字节对齐，不能直接在原 buffer 上建 typed array 视图：
  // 先拷贝到对齐的独立 buffer 再解析（fetch 拿到的 ArrayBuffer 可能带 byteOffset 语义）。
  const indices = new Uint32Array(indexCount);
  for (let i = 0; i < indexCount; i++) indices[i] = view.getUint32(offset + i * 4, true);
  offset += indexCount * 4;
  const vertexCount = indexCount > 0 ? (buffer.byteLength - offset) / 8 / 4 : 0;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  for (let i = 0; i < vertexCount; i++) {
    const base = offset + i * 32;
    positions[i * 3] = view.getFloat32(base, true); positions[i * 3 + 1] = view.getFloat32(base + 4, true); positions[i * 3 + 2] = view.getFloat32(base + 8, true);
    normals[i * 3] = view.getFloat32(base + 12, true); normals[i * 3 + 1] = view.getFloat32(base + 16, true); normals[i * 3 + 2] = view.getFloat32(base + 20, true);
    uvs[i * 2] = view.getFloat32(base + 24, true); uvs[i * 2 + 1] = view.getFloat32(base + 28, true);
  }
  return { positions, normals, uvs, indices, faces: indexCount / 3 };
}

let rockPromise: Promise<RockMeshAsset[]> | null = null;
let loadedRockAssets: RockMeshAsset[] = [];

export function hasLoadedRockMeshes(): boolean {
  return loadedRockAssets.length > 0;
}

export function getLoadedRockMeshes(): RockMeshAsset[] {
  return loadedRockAssets;
}

function yieldMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 从 `*_packed.webp`（RG=法线XY, B=粗糙度）解包标准法线图与粗糙度图，释放岩面立体微细节。 */
function unpackRockMaps(image: HTMLImageElement): { normalMap: THREE.Texture; roughnessMap: THREE.Texture } | null {
  if (typeof document === 'undefined') return null;
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (!width || !height) return null;
  try {
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = width; srcCanvas.height = height;
    const srcCtx = srcCanvas.getContext('2d');
    if (!srcCtx) return null;
    srcCtx.drawImage(image, 0, 0, width, height);
    const src = srcCtx.getImageData(0, 0, width, height).data;
    const normalBytes = new Uint8Array(width * height * 4);
    const roughBytes = new Uint8Array(width * height * 4);
    for (let i = 0; i < src.length; i += 4) {
      const nx = (src[i] / 255) * 2 - 1;
      const ny = (src[i + 1] / 255) * 2 - 1;
      const nz = Math.sqrt(Math.max(0.01, 1 - nx * nx - ny * ny));
      normalBytes[i] = src[i];
      normalBytes[i + 1] = src[i + 1];
      normalBytes[i + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normalBytes[i + 3] = 255;
      // three 的 roughnessMap 读 G 通道；映射到 0.58–0.94，让受光岩棱有细腻矿物质感又不泛塑料光。
      const rough = Math.round((0.58 + (src[i + 2] / 255) * 0.36) * 255);
      roughBytes[i] = rough; roughBytes[i + 1] = rough; roughBytes[i + 2] = rough; roughBytes[i + 3] = 255;
    }
    const makeTex = (bytes: Uint8Array) => {
      const tex = new THREE.DataTexture(bytes, width, height, THREE.RGBAFormat, THREE.UnsignedByteType);
      tex.colorSpace = THREE.NoColorSpace;
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = true;
      tex.needsUpdate = true;
      return tex;
    };
    return { normalMap: makeTex(normalBytes), roughnessMap: makeTex(roughBytes) };
  } catch {
    return null;
  }
}

function loadImageOptional(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = url;
  });
}

async function loadSingleRockMesh(name: (typeof ROCK_MESH_NAMES)[number]): Promise<RockMeshAsset> {
  const [binary, albedo, packedImage] = await Promise.all([
    loadBinary(`${BASE}/${name}.bin`),
    loadTexture(`${BASE}/${name}_albedo.webp`, THREE.SRGBColorSpace),
    loadImageOptional(`${BASE}/${name}_packed.webp`),
  ]);
  const parsed = parseRockBinary(binary, name);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(parsed.positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(parsed.normals, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(parsed.uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(parsed.indices, 1));
  geometry.computeBoundingSphere();
  const unpacked = packedImage ? unpackRockMaps(packedImage) : null;
  const material = new THREE.MeshStandardMaterial({
    map: albedo,
    roughness: unpacked ? 1.0 : 0.84,
    metalness: 0.04,
    ...(unpacked ? { normalMap: unpacked.normalMap, normalScale: new THREE.Vector2(0.85, 0.85), roughnessMap: unpacked.roughnessMap } : {}),
  });
  material.name = `rock-${name}`;
  return { name, geometry, material, faces: parsed.faces };
}

/** 串行分片加载扫描岩石（只加载一次，跨场景共享），每块之间让出主线程避免解包尖刺。 */
export function preloadRockMeshes(): Promise<RockMeshAsset[]> {
  if (rockPromise) return rockPromise;
  rockPromise = (async () => {
    const assets: RockMeshAsset[] = [];
    for (let i = 0; i < ROCK_MESH_NAMES.length; i++) {
      if (i > 0) await yieldMainThread();
      assets.push(await loadSingleRockMesh(ROCK_MESH_NAMES[i]));
    }
    loadedRockAssets = assets;
    return assets;
  })().catch((error) => {
    console.warn('[terrain] 扫描岩石加载失败，使用程序化碎石', error);
    rockPromise = null;
    return [];
  });
  return rockPromise;
}

/**
 * 延后/空闲加载扫描岩石：避开首帧渲染高峰；取消后不再触发网络下载。
 */
export function scheduleDeferredRockMeshes(options?: { delayMs?: number; immediate?: boolean }): {
  promise: Promise<RockMeshAsset[]>;
  cancel: () => void;
} {
  if (loadedRockAssets.length > 0) {
    return { promise: Promise.resolve(loadedRockAssets), cancel: () => {} };
  }
  if (options?.immediate) {
    return { promise: preloadRockMeshes(), cancel: () => {} };
  }
  let cancelled = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let idleId: number | null = null;
  let finish: (assets: RockMeshAsset[]) => void = () => {};

  const promise = new Promise<RockMeshAsset[]>((resolve) => {
    finish = resolve;
    const kick = () => {
      if (cancelled) { resolve([]); return; }
      void preloadRockMeshes().then((assets) => resolve(cancelled ? [] : assets));
    };
    timerId = setTimeout(() => {
      timerId = null;
      if (cancelled) { resolve([]); return; }
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        idleId = window.requestIdleCallback(() => {
          idleId = null;
          kick();
        }, { timeout: 2500 });
      } else {
        kick();
      }
    }, Math.max(0, options?.delayMs ?? 900));
  });

  return {
    promise,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      if (timerId !== null) { clearTimeout(timerId); timerId = null; }
      if (idleId !== null && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleId);
        idleId = null;
      }
      finish([]);
    },
  };
}

export function disposeRockMeshes(assets: RockMeshAsset[]) {
  for (const asset of assets) {
    asset.geometry.dispose();
    asset.material.map?.dispose();
    asset.material.normalMap?.dispose();
    asset.material.roughnessMap?.dispose();
    asset.material.dispose();
  }
  loadedRockAssets = [];
  rockPromise = null;
}

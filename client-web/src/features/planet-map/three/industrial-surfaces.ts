import * as THREE from 'three';

/**
 * 建筑/单位表面材质（Round 2 3A 硬科幻英雄材质库）：
 *
 * 设计要点：
 * - **硬科幻统一质感**：深阳极氧化枪灰/钛岩主装甲（`titanium` / `armorDark`）、拉丝结构钢（`steel`）、
 *   哑光工业点缀漆面（`amberTrim` / `cobaltTrim` / `goldTrim`）、克制 HDR 发光核（对齐 `EMISSIVE_TIERS`，
 *   大面积平面粗糙度 ≥ 0.34，杜绝斜射镜面过曝白条）。
 * - **材质族共享**：同一材质键全场只建一份材质，所有建筑实例共享，`StaticBatches` 才能按材质归并。
 * - **三平面映射**：PBR 贴图按对象空间采样（`industrial-materials.ts`），未就绪时回退程序纹理。
 * - **各向异性统一管控**：导出 `setIndustrialAnisotropy(cap)`，同步更新全部缓存程序纹理、警示贴图与 PBR 贴图。
 */

import { createIndustrialFinishes, type IndustrialFinishes } from './industrial-finishes';
import { setGltfAnisotropy } from './industrial-gltf';
import { createPbrMaterial, industrialMaterialsReady, materialTextures, type PbrFamily } from './industrial-materials';
import { ACCENT_METAL, BUILDING_MATERIALS, EMISSIVE_TIERS, GLOW, SURFACE, STATUS_LIGHT } from './palette';

/** 材质池的键：材质族 + 阵营 + 硬科幻英雄阶梯涂装与克制发光核。 */
export type SurfaceKey =
  | 'ceramic' | 'graphite' | 'alloy' | 'plate' | 'plastic' | 'rubber'
  | 'enemyCeramic' | 'fogCeramic'
  | 'titanium' | 'armorDark' | 'steel' | 'panelLight' | 'enemyArmor'
  | 'amberTrim' | 'cobaltTrim' | 'goldTrim' | 'solarCell'
  | 'copper' | 'copperDark' | 'glass'
  | 'blue' | 'orange' | 'quantumGlow' | 'chemGlow' | 'starCore' | 'beaconRed'
  | 'fogGlow' | 'fogHostileGlow' | 'warning' | 'hazard';

interface SurfaceSpec {
  family?: PbrFamily;
  color: string;
  roughness: number;
  metalness: number;
  emissive?: string;
  emissiveIntensity?: number;
  /** 旧程序纹理族（贴图未就绪时的细节来源）。 */
  procedural?: 'ceramic' | 'alloy' | 'graphite';
  /** 三平面重复密度（每格几次重复；1 = 默认）：小件用更细的纹理。 */
  repeat?: number;
}

const OWN = BUILDING_MATERIALS.own, ENEMY = BUILDING_MATERIALS.enemy, FOG = BUILDING_MATERIALS.fog;
const PBR_FAMILIES: readonly PbrFamily[] = ['ceramic', 'alloy', 'graphite', 'plate', 'rubber', 'plastic'];

/** 克制的机械 HDR 自发光标定：对齐 Round 2 规范（beacon ~1.45, machinery ~2.35）。 */
const MACHINERY_GLOW = Math.min(EMISSIVE_TIERS.core, 2.35);
const BEACON_GLOW = Math.min(EMISSIVE_TIERS.indicator, 1.48);

const SPEC: Record<SurfaceKey, SurfaceSpec> = {
  // —— 保留既有材质族键值与调色板语义（兼容单位、测试与回退）——
  ceramic: { family: 'ceramic', color: OWN.ceramic.color, ...SURFACE.ceramic, procedural: 'ceramic' },
  graphite: { family: 'graphite', color: OWN.graphite.color, ...SURFACE.graphite, procedural: 'graphite' },
  alloy: { family: 'alloy', color: OWN.alloy.color, roughness: Math.max(0.36, SURFACE.alloy.roughness), metalness: Math.min(0.84, SURFACE.alloy.metalness), procedural: 'alloy' },
  plate: { family: 'plate', color: OWN.plate.color, ...SURFACE.plate },
  plastic: { family: 'plastic', color: OWN.plastic.color, ...SURFACE.plastic },
  rubber: { family: 'rubber', color: '#18242a', ...SURFACE.rubber },
  enemyCeramic: { family: 'ceramic', color: ENEMY.ceramic.color, ...SURFACE.ceramic, procedural: 'ceramic' },
  fogCeramic: { family: 'ceramic', color: FOG.ceramic.color, roughness: 0.5, metalness: 0.3, procedural: 'ceramic' },

  // —— Round 2 硬科幻英雄工业装甲色系（枪灰钛岩 + 拉丝结构钢 + 阶梯金属点缀，杜绝塑料奶瓶与白光过曝）——
  titanium: { family: 'ceramic', color: '#4c5966', roughness: 0.48, metalness: 0.64, procedural: 'ceramic' },
  armorDark: { family: 'graphite', color: '#242b33', roughness: 0.56, metalness: 0.58, procedural: 'graphite' },
  steel: { family: 'alloy', color: '#84919e', roughness: 0.42, metalness: 0.76, procedural: 'alloy' },
  panelLight: { family: 'ceramic', color: '#a2afb9', roughness: 0.48, metalness: 0.48, procedural: 'ceramic' },
  enemyArmor: { family: 'ceramic', color: '#3e3538', roughness: 0.50, metalness: 0.60, procedural: 'ceramic' },
  amberTrim: { family: 'ceramic', color: '#cc7f2e', roughness: 0.46, metalness: 0.46, procedural: 'ceramic' },
  cobaltTrim: { family: 'ceramic', color: '#2f6594', roughness: 0.44, metalness: 0.62, procedural: 'ceramic' },
  goldTrim: { family: 'alloy', color: '#bd9748', roughness: 0.38, metalness: 0.78, procedural: 'alloy', repeat: 1.2 },
  solarCell: { color: '#11294a', roughness: 0.36, metalness: 0.66, emissive: '#0a2b54', emissiveIntensity: 0.24 },

  // 铜/黄铜管线与感应线圈：保留高金属质感，提高粗糙度下限防止强日照刺眼。
  copper: { family: 'alloy', color: ACCENT_METAL.copper, roughness: 0.34, metalness: 0.82, repeat: 1.2 },
  copperDark: { family: 'alloy', color: ACCENT_METAL.copperDark, roughness: 0.46, metalness: 0.70, repeat: 1.2 },
  glass: { color: '#113447', roughness: 0.26, metalness: 0.74, emissive: '#0c3f56', emissiveIntensity: EMISSIVE_TIERS.subtle },

  // —— 克制 HDR 自发光核心（仅真能量核心/信标越过 Bloom 阈值）——
  blue: { color: '#a8f4ff', roughness: 0.28, metalness: 0.22, emissive: GLOW.own, emissiveIntensity: MACHINERY_GLOW * EMISSIVE_TIERS.coolLuminanceBoost },
  orange: { color: '#ffd18c', roughness: 0.32, metalness: 0.22, emissive: '#ff7d26', emissiveIntensity: MACHINERY_GLOW },
  quantumGlow: { color: '#d4baff', roughness: 0.26, metalness: 0.20, emissive: '#9361ff', emissiveIntensity: MACHINERY_GLOW * 1.12 },
  chemGlow: { color: '#9cfde0', roughness: 0.28, metalness: 0.18, emissive: '#22e39c', emissiveIntensity: 1.85 },
  starCore: { color: '#fff4d6', roughness: 0.22, metalness: 0.10, emissive: '#ffbe4a', emissiveIntensity: 2.85 },
  beaconRed: { color: '#ff9c9c', roughness: 0.30, metalness: 0.15, emissive: '#ff3b3b', emissiveIntensity: BEACON_GLOW * 1.15 },
  fogGlow: { color: '#c4b0ff', roughness: 0.28, metalness: 0.2, emissive: '#7d5cff', emissiveIntensity: BEACON_GLOW * EMISSIVE_TIERS.coolLuminanceBoost },
  fogHostileGlow: { color: '#ff8ea8', roughness: 0.25, metalness: 0.2, emissive: GLOW.fog, emissiveIntensity: MACHINERY_GLOW * EMISSIVE_TIERS.coolLuminanceBoost },
  warning: { color: STATUS_LIGHT.idle, roughness: 0.42, metalness: 0.25, emissive: GLOW.warning, emissiveIntensity: BEACON_GLOW },
  hazard: { color: '#ffffff', roughness: 0.54, metalness: 0.18, emissive: GLOW.warning, emissiveIntensity: EMISSIVE_TIERS.subtle },
};

let currentAnisotropyCap = 4;
const livePools = new Set<IndustrialSurfaces>();

function clampAnisotropy(cap: number): number {
  if (!Number.isFinite(cap)) return 4;
  return Math.max(1, Math.min(16, Math.floor(cap)));
}

function applyTextureAnisotropy(texture: THREE.Texture | null | undefined, cap: number) {
  if (!texture || texture.anisotropy === cap) return;
  texture.anisotropy = cap;
  texture.needsUpdate = true;
}

/**
 * 统一设置所有工业建筑材质贴图的各向异性上限（供渲染质量/设备能力层调用）。
 * 同步更新：活跃 `IndustrialSurfaces` 程序纹理、警示条贴图、已加载 PBR 三平面贴图以及 GLB 贴图。
 */
export function setIndustrialAnisotropy(cap: number): void {
  const clamped = clampAnisotropy(cap);
  currentAnisotropyCap = clamped;
  for (const family of PBR_FAMILIES) {
    const set = materialTextures(family);
    if (!set) continue;
    applyTextureAnisotropy(set.albedo, clamped);
    applyTextureAnisotropy(set.orm, clamped);
    applyTextureAnisotropy(set.normal, clamped);
  }
  for (const pool of livePools) {
    pool.applyAnisotropy(clamped);
  }
  setGltfAnisotropy(clamped);
}

/** 当前生效的工业材质各向异性上限（测试与遥测读取）。 */
export function industrialAnisotropy(): number {
  return currentAnisotropyCap;
}

/**
 * 警示条纹贴图（斜向琥珀/石墨条带，64² DataTexture）：几何上的薄片贴花，
 * 所有建筑的警示条共用同一材质（合批后 1 个绘制调用）。不用 canvas，测试环境也能生成。
 */
function hazardTexture(anisotropy: number): THREE.DataTexture {
  const size = 64, data = new Uint8Array(size * size * 4);
  const amber = [245, 166, 62], dark = [26, 30, 36];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const band = ((x + y) % 32) < 16;
    const color = band ? amber : dark;
    const wear = ((Math.imul(x * 73856093 ^ y * 19349663, 0x45d9f3b) >>> 16) & 15) / 15 * 0.14;
    const offset = (y * size + x) * 4;
    data[offset] = Math.round(color[0] * (1 - wear));
    data[offset + 1] = Math.round(color[1] * (1 - wear));
    data[offset + 2] = Math.round(color[2] * (1 - wear));
    data[offset + 3] = 255;
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  texture.name = 'industrial-hazard';
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = anisotropy;
  texture.needsUpdate = true;
  return texture;
}

/**
 * 一个 `IndustrialModels` 实例的表面材质池。贴图就绪前后都可以构造：
 * `upgrade()` 在贴图加载完成后把带贴图的材质换进池里（旧的程序材质保留给已发出的实例，
 * 场景随后会重建实体，旧实例随 `dispose()` 释放）。
 */
export class IndustrialSurfaces {
  private readonly materials = new Map<string, THREE.MeshStandardMaterial>();
  private readonly finishes: IndustrialFinishes;
  private readonly procedural = new Set<THREE.MeshStandardMaterial>();
  private readonly owned: THREE.Texture[] = [];
  private anisotropy: number;
  private pbr = false;
  private disposed = false;
  private hazard?: THREE.Texture;

  constructor(anisotropy = currentAnisotropyCap) {
    this.anisotropy = clampAnisotropy(anisotropy);
    this.finishes = createIndustrialFinishes({ anisotropy: this.anisotropy });
    livePools.add(this);
    this.pbr = industrialMaterialsReady();
    if (this.pbr) this.syncPbrAnisotropy();
    this.rebuild();
  }

  /** 当前是否用 PBR 贴图（false = 程序纹理回退）。 */
  get usingPbr() { return this.pbr; }

  /** 原地更新此池内所有程序纹理与缓存材质贴图的各向异性。 */
  applyAnisotropy(cap: number): void {
    if (this.disposed) return;
    const clamped = clampAnisotropy(cap);
    this.anisotropy = clamped;
    for (const family of ['ceramic', 'alloy', 'graphite'] as const) {
      const maps = this.finishes[family];
      applyTextureAnisotropy(maps.map, clamped);
      applyTextureAnisotropy(maps.roughnessMap, clamped);
      applyTextureAnisotropy(maps.normalMap, clamped);
    }
    for (const texture of this.owned) applyTextureAnisotropy(texture, clamped);
    for (const material of this.materials.values()) {
      applyTextureAnisotropy(material.map, clamped);
      applyTextureAnisotropy(material.roughnessMap, clamped);
      applyTextureAnisotropy(material.normalMap, clamped);
      applyTextureAnisotropy(material.emissiveMap, clamped);
    }
  }

  private syncPbrAnisotropy(): void {
    for (const family of PBR_FAMILIES) {
      const set = materialTextures(family);
      if (!set) continue;
      applyTextureAnisotropy(set.albedo, this.anisotropy);
      applyTextureAnisotropy(set.orm, this.anisotropy);
      applyTextureAnisotropy(set.normal, this.anisotropy);
    }
  }

  /**
   * 取材质。`variant` = 逐建筑调亮度用的副本（M5：停机建筑的发光件要单独调暗，不能改共享材质）；
   * 变体按 `key:variant` 缓存，每栋建筑仍只建一份（合批不受影响）。
   */
  get(key: SurfaceKey, variant?: string): THREE.MeshStandardMaterial {
    const cacheKey = variant ? `${key}:${variant}` : key;
    let material = this.materials.get(cacheKey);
    if (!material) { material = this.build(key); this.materials.set(cacheKey, material); }
    return material;
  }

  /** 贴图加载完成后调用：换用带 PBR 贴图的材质。返回是否切换成功。 */
  upgrade(): boolean {
    if (this.pbr || this.disposed || !industrialMaterialsReady()) return false;
    this.releaseMaterials();
    this.pbr = true;
    this.syncPbrAnisotropy();
    this.rebuild();
    return true;
  }

  /** 清空材质池，按需懒建（`get()`）：没有模型用到的材质族不建。 */
  private rebuild() {
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
  }

  private build(key: SurfaceKey): THREE.MeshStandardMaterial {
    const spec = SPEC[key];
    if (key === 'hazard') {
      if (!this.hazard) { this.hazard = hazardTexture(this.anisotropy); this.owned.push(this.hazard); }
      const material = new THREE.MeshStandardMaterial({
        map: this.hazard, roughness: spec.roughness, metalness: spec.metalness,
        emissive: GLOW.warning, emissiveIntensity: spec.emissiveIntensity, emissiveMap: this.hazard,
      });
      material.name = 'industrial-hazard';
      this.applyEmissiveTint(material);
      this.procedural.add(material);
      return material;
    }
    const base: THREE.MeshStandardMaterialParameters = {
      color: spec.color,
      roughness: spec.roughness,
      metalness: spec.metalness,
      emissive: spec.emissive ?? '#000000',
      emissiveIntensity: spec.emissiveIntensity ?? 0,
    };
    if (this.pbr && spec.family) {
      const material = createPbrMaterial(spec.family, spec.color, base, spec.repeat);
      if (material) {
        material.name = `industrial-${key}`;
        this.applyEmissiveTint(material);
        return material;
      }
    }
    const finish = spec.procedural ? this.finishes[spec.procedural] : undefined;
    const material = new THREE.MeshStandardMaterial({ ...base, ...(finish ?? {}) });
    material.name = `industrial-${key}`;
    this.applyEmissiveTint(material);
    this.procedural.add(material);
    return material;
  }

  /**
   * 发光件（M5）：给发光材质注入 `totalEmissiveRadiance *= vColor.rgb`，
   * 合批时停机建筑的实例色写成 0.3 灰，即可逐栋调暗自发光而不破坏共享材质合批。
   */
  private applyEmissiveTint(material: THREE.MeshStandardMaterial) {
    if (!(material.emissiveIntensity > 0)) return;
    const previous = material.onBeforeCompile;
    const previousKey = material.customProgramCacheKey?.bind(material);
    material.onBeforeCompile = (shader, renderer) => {
      previous.call(material, shader, renderer);
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n#if defined( USE_COLOR )\n\ttotalEmissiveRadiance *= vColor.rgb;\n#endif',
      );
    };
    material.customProgramCacheKey = () => `${previousKey?.() ?? ''}:emissive-tint`;
  }

  private releaseMaterials() {
    for (const material of this.procedural) material.dispose();
    this.procedural.clear();
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    livePools.delete(this);
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
    this.procedural.clear();
    for (const texture of this.owned) texture.dispose();
    this.owned.length = 0;
    this.finishes.dispose();
  }
}

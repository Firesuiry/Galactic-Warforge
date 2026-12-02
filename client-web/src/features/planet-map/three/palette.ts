/**
 * 3A 画质调色板（第 23 轮）：阵营色、发光色、粗糙/金属参数集中在这里。
 *
 * 规则来源：`docs/guide/3A画质.md` §1「美术方向」。所有工业资产（程序化模型、
 * GLB 阵营涂装、状态灯、传送带/分拣器）取色都从这里读，不再各自写十六进制。
 *
 * 颜色是 sRGB 十六进制；材质参数（roughness/metalness）是线性标量，供
 * `MeshStandardMaterial` 直接使用。
 */

/** 三套材质族的表面参数（粗糙 / 金属度）。纹理细节由 `industrial-materials.ts` 叠加。 */
export interface SurfaceStyle {
  roughness: number;
  metalness: number;
}

/**
 * 材质族（与 `industrial-materials.ts` 的 PBR 贴图一一对应）：
 * - `ceramic`  白色涂装金属面板（己方主装甲 / 壳体）
 * - `alloy`    拉丝钛（结构件、支架、炮管）
 * - `graphite` 石墨色金属板（底座、机架、暗部）
 * - `plate`    花纹钢板（地基、踏板、平台）
 * - `rubber`   橡胶（传送带带面、轮子）
 * - `plastic`  哑光塑料（线缆槽、按钮座、非金属小件）
 */
export type MaterialFamily = 'ceramic' | 'alloy' | 'graphite' | 'plate' | 'rubber' | 'plastic';

export const SURFACE: Record<MaterialFamily, SurfaceStyle> = {
  ceramic: { roughness: 0.45, metalness: 0.12 },
  alloy: { roughness: 0.35, metalness: 0.9 },
  graphite: { roughness: 0.6, metalness: 0.3 },
  plate: { roughness: 0.52, metalness: 0.72 },
  rubber: { roughness: 0.88, metalness: 0.04 },
  plastic: { roughness: 0.62, metalness: 0.05 },
};

/** 阵营底色（sRGB）。 */
export const FACTION = {
  own: {
    ceramic: '#e9edf0',
    graphite: '#2a3036',
    alloy: '#9aa3ab',
  },
  enemy: {
    ceramic: '#3b3f45',
    graphite: '#24282c',
    alloy: '#6d757d',
  },
  fog: {
    ceramic: '#120c16',
    graphite: '#0b070e',
    alloy: '#3a3040',
  },
} as const;

/** 发光色（sRGB）：己方青、敌方锈橙、黑雾品红；琥珀只作警示点缀。 */
export const GLOW = {
  own: '#3fe6ff',
  enemy: '#e0662a',
  fog: '#ff2a6a',
  warning: '#ffb04a',
  /** `sr_plasma_turret`（与 `plasma_turret` 共用 GLB）：更亮的品青，靠发光色区分两者。 */
  plasmaHeavy: '#9f6bff',
} as const;

/** 状态灯三态（`status-lights.ts`）：运行青、空闲/缺料琥珀、缺电红。 */
export const STATUS_LIGHT = {
  running: GLOW.own,
  idle: GLOW.warning,
  noPower: '#ff3b3b',
} as const;

/** 地表/环境常量（光照分支也会引用，这里只记录与工业资产共用的部分）。 */
export const ENVIRONMENT = {
  sun: '#ffd9a8',
  sunIce: '#eef6ff',
  sky: '#9cc7ff',
  rim: '#8ec2ff',
  rimIce: '#a8d8ff',
} as const;

/**
 * 黄金时刻建筑级主光 / 轮廓光几何（相对地表焦点 `(0, 0, RADIUS)`）：
 * - 主光 `offset = [-146, 118, 104]`：仰角 `atan2(104, hypot(146, 118)) ≈ 29.0°`，
 *   建筑投射约 `1.80×` 自身高度的修长斜角阴影，侧逆 51° 方位角切开主总线与厂房沟壑，
 *   同时避开低仰角斜视镜面反射正冲相机的炫光陷阱；
 * - 轮廓光 `rimOffset = [155, -110, 52]`：背向主光、低掠角 `~15.3°` 冷钢蓝补边。
 */
export const SUN_RIG = {
  offset: [-146, 118, 104] as readonly [number, number, number],
  rimOffset: [155, -110, 52] as readonly [number, number, number],
  sunIntensity: 4.25,
  rimIntensity: 0.82,
  hemiIntensity: 0.42,
} as const;

/** 铜/黄铜小件（管线接头、铜环）：保留金属高光，但比旧值暗一档，避免近景读成 LED。 */
export const ACCENT_METAL = {
  copper: '#bb7842',
  copperDark: '#7d4a24',
} as const;

export type FactionKey = keyof typeof FACTION;

/** 把 sRGB 十六进制转成 THREE 可用的线性 Color 数值（three 的 Color 构造器默认按 sRGB 解析）。 */
export function colorOf(hex: string): number {
  return Number.parseInt(hex.replace('#', ''), 16);
}

/**
 * 程序化材质库的完整材质表（键名是 `industrial-models.ts` 的 Finish 名）。
 * 未列出的键由 `industrial-materials.ts` 按需构造（玻璃、发光、黑雾等）。
 */
export interface PaletteEntry {
  color: string;
  family?: MaterialFamily;
  emissive?: string;
  emissiveIntensity?: number;
}

export const BUILDING_MATERIALS: Record<'own' | 'enemy' | 'fog', Record<'ceramic' | 'graphite' | 'alloy' | 'plate' | 'plastic', PaletteEntry>> = {
  own: {
    ceramic: { color: FACTION.own.ceramic, family: 'ceramic' },
    graphite: { color: FACTION.own.graphite, family: 'graphite' },
    alloy: { color: FACTION.own.alloy, family: 'alloy' },
    plate: { color: '#7d858c', family: 'plate' },
    plastic: { color: '#1d2429', family: 'plastic' },
  },
  enemy: {
    ceramic: { color: FACTION.enemy.ceramic, family: 'ceramic' },
    graphite: { color: FACTION.enemy.graphite, family: 'graphite' },
    alloy: { color: FACTION.enemy.alloy, family: 'alloy' },
    plate: { color: '#4a5057', family: 'plate' },
    plastic: { color: '#16191c', family: 'plastic' },
  },
  fog: {
    ceramic: { color: FACTION.fog.ceramic, family: 'ceramic' },
    graphite: { color: FACTION.fog.graphite, family: 'graphite' },
    alloy: { color: FACTION.fog.alloy, family: 'alloy' },
    plate: { color: '#2a2230', family: 'plate' },
    plastic: { color: '#0d0910', family: 'plastic' },
  },
};

/** 单位涂装：己方亮白（比建筑陶瓷再亮一档，小模型俯视才读得出）、
 * 敌方浅暖灰（橙只留给描边/发光件，机身过暗会读成黑雾）、黑雾中立暗紫灰、黑雾敌对暗红。 */
export const UNIT_PAINT = {
  own: { armor: '#f4f8fb', light: GLOW.own },
  enemy: { armor: '#cfc6b8', light: GLOW.enemy },
  fog_neutral: { armor: FACTION.fog.ceramic, light: GLOW.fog },
  fog_hostile: { armor: '#6e2228', light: '#ff4444' },
} as const;

/**
 * 统一 HDR 自发光强度档位（配合 ACESFilmic 曝光 0.92 + UnrealBloomPass threshold 1.2）：
 * - `subtle`：低于 Bloom 阈值（警示条、带面箭头、玻璃微光、矿石微闪），保持锐利不发糊；
 * - `beacon`：高密度微光信标（400+ 状态灯针脚、电力弧线导管），点状锐亮不糊成一片；
 * - `indicator`：刚好跨过阈值（状态灯、信标、通电饰条、矿脉发光），紧致柔光不溢出；
 * - `machinery`：工业主力自发光（熔炉炉窗、运行制造台焊光、发光能量/矩阵货物）；
 * - `core`：天际线英雄焦点（矩阵研究站尖塔、星际物流塔冠、机甲核心、能量导管、护盾）；
 * - `weapon` / `weaponPeak`：战斗爆发与瞬间焊花（激光/等离子束、枪口焰、冲击波、激光焊缝）。
 * 纯青/纯蓝/品红（Rec.709 亮度权重较低）建议乘以 `coolLuminanceBoost` 或加入亮白内核。
 */
export const EMISSIVE_TIERS = {
  subtle: 0.40,
  beacon: 1.45,
  indicator: 1.65,
  machinery: 2.35,
  core: 3.40,
  weapon: 6.50,
  weaponPeak: 8.50,
  coolLuminanceBoost: 1.25,
} as const;

/**
 * 渲染器、色调映射、Bloom 与环境光统一标定参数（跨 lighting-post / terrain-assets / vfx-camera 共享）。
 */
export const LIGHTING_CALIBRATION = {
  exposure: 0.92,
  bloomThreshold: 1.2,
  bloomSmoothWidth: 0.24,
  /** 近景英雄特写 Bloom 强度与半径（柔润电影光晕）。 */
  bloomStrength: 0.44,
  bloomRadius: 0.42,
  /** 宽景大规模工厂高空收敛目标（400+ 发光建筑保持宝石般锐利，绝不晕成奶白雾）。 */
  bloomStrengthWide: 0.34,
  bloomRadiusWide: 0.26,
  /** 5 级 Bloom Mip 权重：压低 1/16 与 1/32 粗级权重，防止全屏海量发光体叠加发糊。 */
  bloomMipFactors: [1.0, 0.80, 0.54, 0.28, 0.12] as readonly [number, number, number, number, number],
  /** 非自发光受光地表/装甲的线性亮度上限：确保不会误触发 Bloom。 */
  maxDiffuseLinear: 1.05,
  /** 接地 PMREM IBL 强度（含真实暗地表下半球反射，金属高光清晰且不染蓝阴影）。 */
  environmentIntensity: 0.78,
} as const;

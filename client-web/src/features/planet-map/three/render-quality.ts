export type PlanetRenderQuality = 'low' | 'balanced' | 'high' | 'ultra';

/** 四档画质有序列表（从低到高，供 UI 分段器与快捷循环共用）。 */
export const PLANET_RENDER_QUALITIES: readonly PlanetRenderQuality[] = ['low', 'balanced', 'high', 'ultra'];

export interface PlanetRenderQualityMeta {
  value: PlanetRenderQuality;
  /** 紧凑短文案（顶栏徽章与分段按钮）：低配 / 中配 / 高配 / 极高。 */
  shortLabel: string;
  /** 完整中文文案：低配（流畅）/ 中配（均衡）/ 高配（高清）/ 极高（极致）。 */
  label: string;
  /** 硬件定位简述。 */
  description: string;
}

export const PLANET_RENDER_QUALITY_META: Record<PlanetRenderQuality, PlanetRenderQualityMeta> = {
  low: { value: 'low', shortLabel: '低配', label: '低配（流畅）', description: '核显流畅' },
  balanced: { value: 'balanced', shortLabel: '中配', label: '中配（均衡）', description: '默认均衡' },
  high: { value: 'high', shortLabel: '高配', label: '高配（高清）', description: '独显高清' },
  ultra: { value: 'ultra', shortLabel: '极高', label: '极高（极致）', description: '旗舰极致' },
};

/** 画质档位的持久化键（顶栏、视角设置、行星 3D 与音频共用）。 */
export const RENDER_QUALITY_STORAGE_KEY = 'siliconworld-planet-quality';

export function isPlanetRenderQuality(value: unknown): value is PlanetRenderQuality {
  return value === 'low' || value === 'balanced' || value === 'high' || value === 'ultra';
}

export function parseRenderQuality(value: string | null | undefined): PlanetRenderQuality {
  return isPlanetRenderQuality(value) ? value : 'balanced';
}

export function nextPlanetRenderQuality(current: PlanetRenderQuality): PlanetRenderQuality {
  const index = PLANET_RENDER_QUALITIES.indexOf(current);
  return PLANET_RENDER_QUALITIES[(index + 1) % PLANET_RENDER_QUALITIES.length];
}

/**
 * 将当前画质档位同步到 `<html data-render-quality="...">`，
 * 供全局样式按 `:root[data-render-quality="low"]` / `"balanced"` 联动开关或收敛 HUD 毛玻璃。
 */
export function syncDocumentRenderQuality(quality: PlanetRenderQuality): void {
  if (typeof document === 'undefined' || !document.documentElement) return;
  if (document.documentElement.dataset.renderQuality !== quality) {
    document.documentElement.dataset.renderQuality = quality;
  }
}

/**
 * 当前画质档位：URL `?quality=`（深链截图）优先，其次 localStorage，缺省 balanced。
 * 唯一定义处（TopNav、PlanetMapThree、PlanetThreeScene、SystemThreeScene 与 features/audio/quality 都读这里）。
 */
export function readPlanetRenderQuality(): PlanetRenderQuality {
  if (typeof window === 'undefined') return 'balanced';
  let resolved: PlanetRenderQuality = 'balanced';
  const query = new URLSearchParams(window.location.search).get('quality');
  if (isPlanetRenderQuality(query)) {
    resolved = query;
  } else {
    try {
      const saved = window.localStorage.getItem(RENDER_QUALITY_STORAGE_KEY);
      if (isPlanetRenderQuality(saved)) resolved = saved;
    } catch {
      // 隐私模式下 localStorage 不可用：按缺省档
    }
  }
  syncDocumentRenderQuality(resolved);
  return resolved;
}

type QualityListener = (quality: PlanetRenderQuality) => void;
const qualityListeners = new Set<QualityListener>();
let storageListenerAttached = false;

function notifyQualityListeners(quality: PlanetRenderQuality): void {
  for (const listener of qualityListeners) {
    listener(quality);
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === 'undefined') return;
  storageListenerAttached = true;
  window.addEventListener('storage', (event) => {
    if (event.key !== RENDER_QUALITY_STORAGE_KEY) return;
    const next = parseRenderQuality(event.newValue);
    syncDocumentRenderQuality(next);
    notifyQualityListeners(next);
  });
}

/**
 * 全局切换画质档位：写 localStorage、同步 `<html data-render-quality>`、更新已有的 `?quality=` 参数并广播给全部订阅者。
 */
export function setPlanetRenderQuality(quality: PlanetRenderQuality): PlanetRenderQuality {
  const next = parseRenderQuality(quality);
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(RENDER_QUALITY_STORAGE_KEY, next);
    } catch {
      // 隐私模式下忽略持久化失败
    }
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.has('quality') && params.get('quality') !== next) {
        params.set('quality', next);
        const search = params.toString();
        const url = `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`;
        window.history.replaceState(window.history.state, '', url);
      }
    } catch {
      // 忽略受限环境下的 history 更新失败
    }
  }
  syncDocumentRenderQuality(next);
  notifyQualityListeners(next);
  return next;
}

/** 订阅全局画质档位变更（含跨标签页 localStorage 同步），返回取消订阅函数。 */
export function subscribePlanetRenderQuality(listener: QualityListener): () => void {
  ensureStorageListener();
  qualityListeners.add(listener);
  return () => {
    qualityListeners.delete(listener);
  };
}

// 模块加载时立即同步一次根节点 dataset，避免首帧 CSS 尚未拿到 data-render-quality。
if (typeof document !== 'undefined') {
  readPlanetRenderQuality();
}

/** 环境光遮蔽：off 不渲染 GTAO；half = 半分辨率（降采样后合成）；full = 全分辨率。 */
export type AmbientOcclusion = 'off' | 'half' | 'full';

export interface PlanetRenderSettings {
  pixelRatio: number;
  samples: number;
  /** 是否走 EffectComposer 后处理链；low 档为 false，直出 `renderer.render()` 跳过全部离屏 FBO 与后处理 Pass。 */
  useComposer: boolean;
  /** 太阳方向光阴影贴图分辨率；0 表示关闭阴影 Pass。 */
  shadowMapSize: number;
  bloom: boolean;
  /** 环境光遮蔽档位：low/balanced 关、high 半分辨率、ultra 全分辨率。 */
  ao: AmbientOcclusion;
  /** 调色 pass（lift/gamma/gain、饱和、对比、分离色调、暗角、颗粒）：low 档关闭，其余开启。 */
  grade: boolean;
  /** 太阳镜头光晕：high / ultra 开。 */
  flare: boolean;
  /** 软阴影：low 无阴影、balanced 硬阴影（PCF）、high/ultra 用 PCF + shadowRadius。 */
  softShadows: boolean;
  /** 天空 IBL 的 PMREM 立方体边长（low 128、balanced/high 256、ultra 512）。 */
  envSize: number;
  /** 地表/建筑上的动态云影投影（balanced/high/ultra 开，low 与软渲染关）。 */
  cloudShadows: boolean;
  /** 极轻的屏幕边缘色散（仅 ultra 开，中心 75% 为 0 不糊文字与网格）。 */
  chromaticAberration: boolean;
  /** 后处理 SMAA 抗锯齿（high / ultra 开；low / balanced 与软件 WebGL 关闭保帧率）。 */
  smaa: boolean;
  /** 纹理各向异性过滤上限（实际使用时再按 GPU `getMaxAnisotropy()` 夹紧）。 */
  anisotropy: number;
}

export interface RenderQualityOptions {
  /** 软件 WebGL 回退（SwiftShader / llvmpipe 等）：未显式指定 high/ultra 时自动收敛重开销 pass。 */
  software?: boolean;
}

const SOFTWARE_RENDERER_RE = /swiftshader|llvmpipe|softpipe|software|microsoft basic render/i;

/**
 * 识别软件 WebGL 渲染器（如无 Vulkan 驱动的 headless Chromium SwiftShader）。
 * 纯查询，不抛出；无上下文或查询受限时安全返回 false。
 */
export function isSoftwareWebGLRenderer(gl: WebGLRenderingContext | WebGL2RenderingContext | null | undefined): boolean {
  if (!gl) return false;
  try {
    const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = debugExt
      ? String(gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL) ?? '')
      : String(gl.getParameter(gl.RENDERER) ?? '');
    return SOFTWARE_RENDERER_RE.test(renderer);
  } catch {
    return false;
  }
}

/**
 * 按四档画质（low / balanced / high / ultra）生成硬件开销配置：
 * - `low`：直出渲染（无 EffectComposer / 无阴影 / 1.0 DPR / 各向异性 1），面向核显与入门独显；
 * - `balanced`（默认）：1.25 DPR + 1024 硬阴影 + Bloom/Grade/云影（关闭 GTAO 与 SMAA），兼顾流畅与质感；
 * - `high`：1.5 DPR + 2048 软阴影 + 半分辨率 GTAO + SMAA + 光晕，面向主流独显；
 * - `ultra`：2.0 DPR + 4096 软阴影 + 全分辨率 GTAO + 512 IBL + 轻微色散，面向旗舰独显。
 */
export function renderQualitySettings(
  quality: PlanetRenderQuality,
  width: number,
  devicePixelRatio: number,
  maxSamples: number,
  options?: RenderQualityOptions,
): PlanetRenderSettings {
  const compact = width < 768;
  const effectiveSamples = Math.max(0, Math.min(0, maxSamples));
  const dpr = Math.max(1, devicePixelRatio || 1);

  if (quality === 'low') {
    return {
      pixelRatio: 1,
      samples: effectiveSamples,
      useComposer: false,
      shadowMapSize: 0,
      bloom: false,
      ao: 'off',
      grade: false,
      flare: false,
      softShadows: false,
      envSize: 128,
      cloudShadows: false,
      chromaticAberration: false,
      smaa: false,
      anisotropy: 1,
    };
  }

  // 软件 WebGL 回退（SwiftShader 等）在非显式 high/ultra 档时自动降级重负载，保证 Playwright/无独显环境流畅。
  if (options?.software && quality === 'balanced') {
    return {
      pixelRatio: 1,
      samples: effectiveSamples,
      useComposer: true,
      shadowMapSize: 1024,
      bloom: false,
      ao: 'off',
      grade: true,
      flare: false,
      softShadows: false,
      envSize: 128,
      cloudShadows: false,
      chromaticAberration: false,
      smaa: false,
      anisotropy: 2,
    };
  }

  if (quality === 'balanced') {
    return {
      pixelRatio: Math.min(dpr, 1.25),
      samples: effectiveSamples,
      useComposer: true,
      shadowMapSize: 1024,
      bloom: true,
      ao: 'off',
      grade: true,
      flare: false,
      softShadows: false,
      envSize: 256,
      cloudShadows: true,
      chromaticAberration: false,
      smaa: false,
      anisotropy: 4,
    };
  }

  if (quality === 'high') {
    return {
      pixelRatio: Math.min(dpr, compact ? 1.25 : 1.5),
      samples: effectiveSamples,
      useComposer: true,
      shadowMapSize: compact ? 1024 : 2048,
      bloom: true,
      ao: 'half',
      grade: true,
      flare: true,
      softShadows: true,
      envSize: 256,
      cloudShadows: true,
      chromaticAberration: false,
      smaa: effectiveSamples === 0,
      anisotropy: 8,
    };
  }

  // ultra（极高）
  return {
    pixelRatio: Math.min(dpr, 2),
    samples: effectiveSamples,
    useComposer: true,
    shadowMapSize: 4096,
    bloom: true,
    ao: 'full',
    grade: true,
    flare: true,
    softShadows: true,
    envSize: 512,
    cloudShadows: true,
    chromaticAberration: true,
    smaa: effectiveSamples === 0,
    anisotropy: 16,
  };
}

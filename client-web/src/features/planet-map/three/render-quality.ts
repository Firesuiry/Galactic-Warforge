export type PlanetRenderQuality = 'low' | 'balanced' | 'high';

/** 画质档位的持久化键（PlanetMapThree 的下拉与音频预载共用）。 */
export const RENDER_QUALITY_STORAGE_KEY = 'siliconworld-planet-quality';

export function parseRenderQuality(value: string | null): PlanetRenderQuality {
  return value === 'low' || value === 'high' ? value : 'balanced';
}

/**
 * 当前画质档位：URL `?quality=`（深链截图）优先，其次 localStorage，缺省 balanced。
 * 唯一定义处（PlanetMapThree 与 features/audio/quality 都读这里）。
 */
export function readPlanetRenderQuality(): PlanetRenderQuality {
  if (typeof window === 'undefined') return 'balanced';
  const query = new URLSearchParams(window.location.search).get('quality');
  if (query === 'low' || query === 'balanced' || query === 'high') return query;
  try {
    const saved = window.localStorage.getItem(RENDER_QUALITY_STORAGE_KEY);
    if (saved === 'low' || saved === 'balanced' || saved === 'high') return saved;
  } catch {
    // 隐私模式下 localStorage 不可用：按缺省档
  }
  return 'balanced';
}

/** 环境光遮蔽：off 不渲染 GTAO；half = 半分辨率（降采样后合成）；full = 全分辨率。 */
export type AmbientOcclusion = 'off' | 'half' | 'full';

export interface PlanetRenderSettings {
  pixelRatio: number;
  samples: number;
  shadowMapSize: number;
  bloom: boolean;
  /** 环境光遮蔽档位：low 关、balanced 半分辨率、high 全分辨率。 */
  ao: AmbientOcclusion;
  /** 调色 pass（lift/gamma/gain、饱和、对比、分离色调、暗角、颗粒）：三档都开。 */
  grade: boolean;
  /** 太阳镜头光晕：只有 high 开。 */
  flare: boolean;
  /** 软阴影：low 用硬阴影（PCF），balanced/high 用 PCF + shadowRadius（接触处柔和）。 */
  softShadows: boolean;
  /** 天空 IBL 的 PMREM 立方体边长（low 128、balanced 256、high 512）。 */
  envSize: number;
  /** 地表/建筑上的动态云影投影（balanced/high 开，low 与软渲染关）。 */
  cloudShadows: boolean;
  /** 极轻的屏幕边缘色散（仅 high 开，中心 75% 为 0 不糊文字与网格）。 */
  chromaticAberration: boolean;
  /** 后处理 SMAA 抗锯齿（硬渲染下 samples==0 时开启；软件 WebGL 回退时关闭保帧率）。 */
  smaa: boolean;
  /** 纹理各向异性过滤上限（实际使用时再按 GPU `getMaxAnisotropy()` 夹紧）。 */
  anisotropy: number;
}

export interface RenderQualityOptions {
  /** 软件 WebGL 回退（SwiftShader / llvmpipe 等）：未显式指定 high 时自动收敛重开销 pass。 */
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
 * Bound offscreen color/depth memory on dense displays, especially mobile.
 *
 * 把「便宜但出效果」的项（物理天空、雾、调色、接地 IBL）放在三档都开，
 * 只按档位与软渲染回退收敛高开销项（GTAO 分辨率、光晕、云影、IBL 分辨率、SMAA、像素比）。
 */
export function renderQualitySettings(
  quality: PlanetRenderQuality,
  width: number,
  devicePixelRatio: number,
  maxSamples: number,
  options?: RenderQualityOptions,
): PlanetRenderSettings {
  const compact = width < 768;
  const samples = 0;
  // 软件 WebGL 回退（SwiftShader 等）在非显式 high 档时自动降级重负载，保证 Playwright/低配机流畅。
  if (options?.software && quality !== 'high') {
    return {
      pixelRatio: 1,
      samples: Math.max(0, Math.min(samples, maxSamples)),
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
  const pixelRatioCap = quality === 'high' ? 2 : quality === 'low' ? 1 : compact ? 1.25 : 1.75;
  // GTAO 需要 RenderPass 的深度纹理；MSAA 目标在 three 里同时挂 depthTexture 时，深度不会
  // 解析回纹理（r186 的限制），AO 会整屏失效。这里让 composer 目标不开 MSAA，抗锯齿交给
  // SMAAPass（samples == 0 时启用），代价是约 1 个全屏 pass，换来 AO 与像素比解耦。
  const effectiveSamples = Math.max(0, Math.min(samples, maxSamples));
  return {
    pixelRatio: Math.min(Math.max(1, devicePixelRatio || 1), pixelRatioCap),
    samples: effectiveSamples,
    shadowMapSize: quality === 'high' ? 4096 : quality === 'low' || compact ? 1024 : 2048,
    bloom: quality !== 'low',
    ao: quality === 'low' ? 'off' : quality === 'high' ? 'full' : 'half',
    grade: true,
    flare: quality === 'high',
    // low 用硬阴影（PCF）；balanced/high 用 PCF + shadowRadius（接触处柔和、无 VSM 的漏光与粉刺）。
    softShadows: quality !== 'low',
    envSize: quality === 'high' ? 512 : quality === 'low' ? 128 : 256,
    cloudShadows: quality !== 'low',
    chromaticAberration: quality === 'high',
    smaa: effectiveSamples === 0,
    anisotropy: quality === 'high' ? 16 : quality === 'low' ? 2 : 8,
  };
}

/**
 * 画质档位对音频的影响：
 *
 * 档位读取复用行星 3D 的 `readPlanetRenderQuality`（`?quality=` → localStorage → balanced）。
 * - `low`：绝不自动预载/预解码未播放配乐，仅在用户交互且进入对应状态时按需加载当前曲目；
 * - `balanced` / `high` / `ultra`：同样不在页面挂载时抢先并发下载全部配乐，
 *   仅在用户交互解锁音频之后按空闲时机温和预载其余曲目，减少切曲卡顿。
 */

import {
  readPlanetRenderQuality,
  type PlanetRenderQuality,
} from '@/features/planet-map/three/render-quality';

/** 与 PlanetMapThree / TopNav 的画质选择同一个键（`siliconworld-planet-quality`）。 */
export const AUDIO_QUALITY_STORAGE_KEY = 'siliconworld-planet-quality';

export const AUDIO_MUSIC_PRELOAD_BY_QUALITY: Record<PlanetRenderQuality, boolean> = {
  low: false,
  balanced: true,
  high: true,
  ultra: true,
};

/** 当前画质档位（URL `?quality=` 优先，其次 localStorage，缺省 balanced）。 */
export function readAudioQuality(): PlanetRenderQuality {
  return readPlanetRenderQuality();
}

/** 该档位是否允许在音频解锁后空闲预载其余配乐（low 档始终按需懒加载）。 */
export function shouldPreloadMusic(quality: PlanetRenderQuality): boolean {
  return AUDIO_MUSIC_PRELOAD_BY_QUALITY[quality];
}

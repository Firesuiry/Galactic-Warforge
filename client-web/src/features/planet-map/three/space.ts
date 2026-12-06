import * as THREE from 'three';
import { AtmosphereShell, SkyDome, type AtmosphereBiome } from './atmosphere';
import type { PlanetRenderQuality } from './render-quality';

/**
 * 空间背景与大气入口：
 * - `sky`：物理天空穹顶 / 3 层光谱深空星场与银道星云 / 太阳圆盘与日冕（挂 scene）；
 * - `shell`：全球与中空视角的双层瑞利大气壳（挂 world，随星球旋转）。
 */
export function createSpace(
  radius: number,
  sunDirection: THREE.Vector3,
  quality: PlanetRenderQuality,
  biome: AtmosphereBiome = 'temperate',
) {
  const sky = new SkyDome(quality);
  sky.setBiome(biome);
  sky.setSunDirection(sunDirection);
  const shell = new AtmosphereShell(radius, sunDirection, quality);
  shell.setBiome(biome);
  return { sky, shell };
}

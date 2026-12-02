import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import { SUN_RIG } from '../palette';
import { computeObliqueShadowFrustum } from './shadow-frustum';

describe('oblique texel-snapped shadow frustum', () => {
  it('snaps target in light-projection (u, v) texel space and keeps sun direction exact', () => {
    const sunVec = new THREE.Vector3(...SUN_RIG.offset);
    const lightZ = sunVec.clone().normalize();
    const lightX = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), lightZ).normalize();
    const lightY = new THREE.Vector3().crossVectors(lightZ, lightX).normalize();

    for (const [altitude, tilt] of [[3.5, 0.65], [5.1, 1.04], [14.2, 1.24], [42, 0.60]] as const) {
      const frustum = computeObliqueShadowFrustum({
        altitude,
        tilt,
        groundView: true,
        shadowMapSize: 4096,
        softShadows: true,
        planetRadius: 100,
        sunOffset: SUN_RIG.offset,
      });

      const target = new THREE.Vector3(...frustum.target);
      const pos = new THREE.Vector3(...frustum.position);
      const actualOffset = pos.clone().sub(target);
      expect(actualOffset.x).toBeCloseTo(SUN_RIG.offset[0], 5);
      expect(actualOffset.y).toBeCloseTo(SUN_RIG.offset[1], 5);
      expect(actualOffset.z).toBeCloseTo(SUN_RIG.offset[2], 5);

      // 目标点在光源正交投影平面 (u, v) 上的坐标必须是 texelWorld 整数倍（零阴影爬行）。
      const uTexels = target.dot(lightX) / frustum.texelWorld;
      const vTexels = target.dot(lightY) / frustum.texelWorld;
      expect(Math.abs(uTexels - Math.round(uTexels))).toBeLessThan(1e-5);
      expect(Math.abs(vTexels - Math.round(vTexels))).toBeLessThan(1e-5);
      expect(target.dot(lightX)).toBeCloseTo(frustum.lightSpaceUV[0], 5);
      expect(target.dot(lightY)).toBeCloseTo(frustum.lightSpaceUV[1], 5);
    }
  });

  it('expands oblique forwardBias to 0.50–0.54 * range at low-oblique tilts up to 1.24 rad', () => {
    const lowOblique = computeObliqueShadowFrustum({
      altitude: 8.6,
      tilt: 1.15,
      groundView: true,
      shadowMapSize: 4096,
      softShadows: true,
      planetRadius: 100,
      sunOffset: SUN_RIG.offset,
    });
    expect(lowOblique.forwardBias / lowOblique.range).toBeGreaterThanOrEqual(0.5);
    expect(lowOblique.forwardBias / lowOblique.range).toBeLessThanOrEqual(0.55);

    const maxTilt = computeObliqueShadowFrustum({
      altitude: 12,
      tilt: 1.24,
      groundView: true,
      shadowMapSize: 4096,
      softShadows: true,
      planetRadius: 100,
      sunOffset: SUN_RIG.offset,
    });
    expect(maxTilt.forwardBias / maxTilt.range).toBeGreaterThanOrEqual(0.5);
    expect(maxTilt.forwardBias / maxTilt.range).toBeLessThanOrEqual(0.55);

    const orbit = computeObliqueShadowFrustum({
      altitude: 300,
      tilt: 0,
      groundView: false,
      shadowMapSize: 4096,
      softShadows: true,
      planetRadius: 100,
      sunOffset: SUN_RIG.offset,
    });
    expect(orbit.forwardBias).toBe(0);
  });

  it('adapts normalBias and shadowRadius to texelWorld across hero close-up and megafactory panorama', () => {
    const close = computeObliqueShadowFrustum({
      altitude: 3.5,
      tilt: 0.65,
      groundView: true,
      shadowMapSize: 4096,
      softShadows: true,
      planetRadius: 100,
      sunOffset: SUN_RIG.offset,
    });
    const wide = computeObliqueShadowFrustum({
      altitude: 42,
      tilt: 0.60,
      groundView: true,
      shadowMapSize: 4096,
      softShadows: true,
      planetRadius: 100,
      sunOffset: SUN_RIG.offset,
    });
    // 近景低 normalBias 防细护栏悬空，宽景高 normalBias 防平顶粉刺。
    expect(close.normalBias).toBeLessThan(0.008);
    expect(wide.normalBias).toBeGreaterThan(close.normalBias * 4);
    // 宽景收紧柔和半径防远景高塔阴影糊成灰团。
    expect(wide.radius).toBeLessThan(close.radius);

    const hard = computeObliqueShadowFrustum({
      altitude: 10,
      tilt: 0.7,
      groundView: true,
      shadowMapSize: 1024,
      softShadows: false,
      planetRadius: 100,
      sunOffset: SUN_RIG.offset,
    });
    expect(hard.radius).toBe(1);
  });
});

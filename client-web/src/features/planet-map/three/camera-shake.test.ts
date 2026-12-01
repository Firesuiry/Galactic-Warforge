import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import {
  altitudeShakeScale,
  CameraShake,
  SHAKE_SOURCES,
  shakeFromExplosion,
  shakeNoise1D,
} from './camera-shake';

describe('镜头震动（Trauma² + 确定性噪声 + 高度自适应）', () => {
  it('shakeNoise1D 确定性且严格落在 [-1, 1]', () => {
    for (let i = 0; i < 40; i++) {
      const x = i * 0.37 - 5.2;
      const a = shakeNoise1D(x);
      const b = shakeNoise1D(x);
      expect(a).toBe(b);
      expect(a).toBeGreaterThanOrEqual(-1);
      expect(a).toBeLessThanOrEqual(1);
    }
  });

  it('altitudeShakeScale 随离地高度单调增且有界，退化相机返回 1', () => {
    expect(altitudeShakeScale(10)).toBe(1);
    const near = altitudeShakeScale(102);
    const mid = altitudeShakeScale(116);
    const far = altitudeShakeScale(180);
    expect(near).toBeLessThan(mid);
    expect(mid).toBeCloseTo(1, 5);
    expect(far).toBeGreaterThan(mid);
    expect(altitudeShakeScale(1000)).toBeLessThanOrEqual(3.6);
  });

  it('apply 施加位移与旋转，restore 精确还原相机姿态；freeze/disabled 下无操作', () => {
    const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 1000);
    camera.position.set(0, 0, 116);
    camera.quaternion.setFromEuler(new THREE.Euler(0.2, 0.4, 0));
    const origPos = camera.position.clone();
    const origQuat = camera.quaternion.clone();

    const disabled = new CameraShake(() => false);
    disabled.add(0.9, 400);
    expect(disabled.intensity).toBe(0);
    const restoreDisabled = disabled.apply(camera);
    expect(camera.position.equals(origPos)).toBe(true);
    restoreDisabled();

    const shake = new CameraShake(() => true);
    shake.add(0.85, 360);
    shake.update(0.02);
    expect(shake.intensity).toBeGreaterThan(0.5);
    const restore = shake.apply(camera);
    expect(camera.position.distanceTo(origPos)).toBeGreaterThan(0);
    expect(camera.quaternion.angleTo(origQuat)).toBeGreaterThan(0);
    restore();
    expect(camera.position.distanceTo(origPos)).toBeCloseTo(0, 6);
    expect(camera.quaternion.angleTo(origQuat)).toBeCloseTo(0, 6);
  });

  it('震动源上限截断、时间归零自动清除、爆炸距离衰减正确', () => {
    const shake = new CameraShake(() => true);
    for (let i = 0; i < SHAKE_SOURCES + 5; i++) shake.add(0.2 + i * 0.05, 250);
    expect(shake.intensity).toBeLessThanOrEqual(1);
    shake.update(0.3);
    expect(shake.intensity).toBe(0);

    const nearBig = shakeFromExplosion(2.0, 2, 18);
    const nearSmall = shakeFromExplosion(0.5, 2, 18);
    const farOut = shakeFromExplosion(2.0, 20, 18);
    expect(nearBig).toBeGreaterThan(nearSmall);
    expect(farOut).toBe(0);
  });
});

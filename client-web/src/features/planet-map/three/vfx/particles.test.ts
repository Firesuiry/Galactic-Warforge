import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import { MAX_BURSTS_PER_FRAME, ParticleSystem, PARTICLE_STYLES } from './particles';
import { VFX_HDR, VFX_QUALITY } from './common';
import { EMISSIVE_TIERS, LIGHTING_CALIBRATION } from '../palette';

function burst(count: number, seed = 1) {
  return {
    position: new THREE.Vector3(0, 0, 100),
    normal: new THREE.Vector3(0, 0, 1),
    velocity: new THREE.Vector3(0, 0, 1),
    count, life: 1, scale: 1, spread: 1, seed,
  };
}

describe('GPU 粒子系统（ParticleSystem）', () => {
  it('每帧只更新 uniform；发射只写缓冲（不逐帧 CPU 运动）', () => {
    const parent = new THREE.Group();
    const system = new ParticleSystem(parent, VFX_QUALITY.ultra);
    expect(system.emit(PARTICLE_STYLES.fire, burst(10))).toBe(10);
    const before = system.counts();
    system.setTime(0.4);
    expect(system.counts()).toEqual(before);
    expect(system.group.children).toHaveLength(2); // additive + alpha 两个 draw
    system.dispose();
    expect(parent.children).toHaveLength(0);
  });

  it('池满：环形缓冲覆盖最旧槽位，计数不增长、不抛错', () => {
    const parent = new THREE.Group();
    const system = new ParticleSystem(parent, VFX_QUALITY.low);
    const capacity = VFX_QUALITY.low.particleLimit;
    for (let i = 0; i < 40; i++) system.emit(PARTICLE_STYLES.smoke, burst(500, i + 1));
    const counts = system.counts();
    expect(counts.total).toBeLessThanOrEqual(capacity);
    // 再次发射仍然正常。
    expect(system.emit(PARTICLE_STYLES.fire, burst(10))).toBeGreaterThan(0);
    system.dispose();
  });

  it('档位表：ultra > high > balanced > low（数量与点光源），low 不启用点光源', () => {
    expect(VFX_QUALITY.ultra.particleLimit).toBeGreaterThan(VFX_QUALITY.high.particleLimit);
    expect(VFX_QUALITY.high.particleLimit).toBeGreaterThan(VFX_QUALITY.balanced.particleLimit);
    expect(VFX_QUALITY.balanced.particleLimit).toBeGreaterThan(VFX_QUALITY.low.particleLimit);
    expect(VFX_QUALITY.ultra.emissionScale).toBeGreaterThan(VFX_QUALITY.high.emissionScale);
    expect(VFX_QUALITY.high.emissionScale).toBeGreaterThan(VFX_QUALITY.balanced.emissionScale);
    expect(VFX_QUALITY.balanced.emissionScale).toBeGreaterThan(VFX_QUALITY.low.emissionScale);
    expect(VFX_QUALITY.low.dynamicLights).toBe(0);
    expect(VFX_QUALITY.ultra.dynamicLights).toBeLessThanOrEqual(4);
  });

  it('冻结：发射时刻前移（画面停在爆发中段），且同一发射序列两次结果一致', () => {
    const parent = new THREE.Group();
    const frozen = new ParticleSystem(parent, VFX_QUALITY.high, true);
    frozen.setTime(2);
    frozen.emit(PARTICLE_STYLES.fire, burst(5, 7));
    const attribute = (frozen.group.children[0] as THREE.Points).geometry.getAttribute('emitTime') as THREE.BufferAttribute;
    expect(attribute.getX(0)).toBeCloseTo(2 - 1 * 0.35, 6);
    const second = new ParticleSystem(new THREE.Group(), VFX_QUALITY.high, true);
    second.setTime(2);
    second.emit(PARTICLE_STYLES.fire, burst(5, 7));
    const other = (second.group.children[0] as THREE.Points).geometry.getAttribute('emitTime') as THREE.BufferAttribute;
    expect(other.getX(0)).toBeCloseTo(attribute.getX(0), 6);
    frozen.dispose();
    second.dispose();
  });

  it('世界尺度：速度按格宽换算（同参数、不同格宽 → 位移不同）', () => {
    const make = (tileSize: number) => {
      const system = new ParticleSystem(new THREE.Group(), VFX_QUALITY.high);
      system.setWorldScale(650, tileSize);
      system.emit(PARTICLE_STYLES.spark, { ...burst(1), velocity: new THREE.Vector3(0, 0, 2), spread: 0 });
      const velocity = (system.group.children[0] as THREE.Points).geometry.getAttribute('velocity') as THREE.BufferAttribute;
      const value = velocity.getZ(0);
      system.dispose();
      return value;
    };
    expect(make(0.5)).toBeCloseTo(1, 6);
    expect(make(1)).toBeCloseTo(2, 6);
  });
});

describe('单帧发射预算（MAX_BURSTS_PER_FRAME）', () => {
  it('超出预算的批次被丢弃，下一次 setTime 后恢复', () => {
    const system = new ParticleSystem(new THREE.Group(), VFX_QUALITY.high);
    const perBurst = 2;
    let accepted = 0;
    for (let i = 0; i < MAX_BURSTS_PER_FRAME + 50; i++) {
      if (system.emit(PARTICLE_STYLES.spark, burst(perBurst, i + 1)) > 0) accepted += 1;
    }
    expect(accepted).toBe(MAX_BURSTS_PER_FRAME);
    expect(system.counts().total).toBeLessThanOrEqual(MAX_BURSTS_PER_FRAME * perBurst);
    // 新的一帧（setTime 清空预算）后可以继续发射。
    system.setTime(1);
    expect(system.emit(PARTICLE_STYLES.spark, burst(1))).toBe(1);
    system.dispose();
  });
});

describe('HDR 选择性泛光标定（与 lighting-post 共享阈值对齐）', () => {
  it('VFX_HDR 与 EMISSIVE_TIERS 保持一致；发光粒子越过 bloom 阈值、烟尘绝不误泛光', () => {
    expect(VFX_HDR.core).toBe(EMISSIVE_TIERS.core);
    expect(VFX_HDR.weapon).toBe(EMISSIVE_TIERS.weapon);
    expect((PARTICLE_STYLES.fire.hdr ?? 1)).toBeGreaterThan(LIGHTING_CALIBRATION.bloomThreshold);
    expect((PARTICLE_STYLES.spark.hdr ?? 1)).toBeGreaterThan(LIGHTING_CALIBRATION.bloomThreshold);
    expect((PARTICLE_STYLES.flash.hdr ?? 1)).toBeGreaterThan(LIGHTING_CALIBRATION.bloomThreshold);
    expect(PARTICLE_STYLES.smoke.hdr ?? 1).toBeLessThanOrEqual(1);
    expect(PARTICLE_STYLES.steam.hdr ?? 1).toBeLessThanOrEqual(1);
    expect(PARTICLE_STYLES.dust.hdr ?? 1).toBeLessThanOrEqual(1);
  });

  it('帧末合并 GPU 上传：单帧 50 次发射只在 flush() 时递增 1 次 attribute.version', () => {
    const system = new ParticleSystem(new THREE.Group(), VFX_QUALITY.high);
    const points = system.group.children[0] as THREE.Points;
    const emitTime = points.geometry.getAttribute('emitTime') as THREE.BufferAttribute;
    const versionBefore = emitTime.version;

    for (let i = 0; i < 50; i++) system.emit(PARTICLE_STYLES.spark, burst(2, i + 1));
    // 发射期间未逐批触发 GPU needsUpdate。
    expect(emitTime.version).toBe(versionBefore);

    expect(system.flush()).toBe(true);
    expect(emitTime.version).toBe(versionBefore + 1);
    // 无新写入时再次 flush 是空操作。
    expect(system.flush()).toBe(false);
    expect(emitTime.version).toBe(versionBefore + 1);
    system.dispose();
  });

  it('碎屑重力方向修正为正值下坠，additive 材质关闭大气雾，容量随 ultra/high/balanced/low 四档梯度扩展', () => {
    expect(PARTICLE_STYLES.debris.gravity).toBeCloseTo(5.5, 6);
    expect(VFX_QUALITY.ultra.particleLimit).toBe(8000);
    expect(VFX_QUALITY.high.particleLimit).toBe(5000);
    expect(VFX_QUALITY.balanced.particleLimit).toBe(2400);
    expect(VFX_QUALITY.low.particleLimit).toBe(600);

    const system = new ParticleSystem(new THREE.Group(), VFX_QUALITY.high);
    const additiveMat = (system.group.children[0] as THREE.Points).material as THREE.ShaderMaterial;
    expect(additiveMat.fog).toBe(false);
    system.setWind([-0.83205, 0, -0.5547], 0.75);
    expect((additiveMat.uniforms.uWindObject.value as THREE.Vector3).length()).toBeCloseTo(1, 5);
    system.dispose();
  });
});

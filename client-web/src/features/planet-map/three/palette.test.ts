import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { BUILDING_MATERIALS, EMISSIVE_TIERS, ENVIRONMENT, FACTION, GLOW, LIGHTING_CALIBRATION, STATUS_LIGHT, SUN_RIG, SURFACE, colorOf } from './palette';

describe('3A palette', () => {
  it('matches the art-direction constants from docs/guide/3A画质.md §1', () => {
    expect(FACTION.own.ceramic).toBe('#e9edf0');
    expect(FACTION.own.graphite).toBe('#2a3036');
    expect(FACTION.own.alloy).toBe('#9aa3ab');
    expect(GLOW.own).toBe('#3fe6ff');
    expect(GLOW.warning).toBe('#ffb04a');
    expect(FACTION.enemy.ceramic).toBe('#3b3f45');
    expect(GLOW.enemy).toBe('#e0662a');
    expect(FACTION.fog.ceramic).toBe('#120c16');
    expect(GLOW.fog).toBe('#ff2a6a');
    expect(SURFACE.ceramic).toEqual({ roughness: 0.45, metalness: 0.12 });
    expect(SURFACE.graphite.roughness).toBeCloseTo(0.6);
    expect(SURFACE.alloy.metalness).toBeCloseTo(0.9);
    expect(STATUS_LIGHT.running).toBe(GLOW.own);
    expect(STATUS_LIGHT.idle).toBe(GLOW.warning);
  });

  it('exposes every faction surface through the building material table', () => {
    for (const faction of ['own', 'enemy', 'fog'] as const) {
      for (const key of ['ceramic', 'graphite', 'alloy', 'plate', 'plastic'] as const) {
        expect(BUILDING_MATERIALS[faction][key].color).toMatch(/^#[0-9a-f]{6}$/);
      }
    }
    expect(colorOf('#ffb04a')).toBe(0xffb04a);
    // 颜色能被 three 解析（sRGB 十六进制）。
    expect(new THREE.Color(GLOW.own).getHexString()).toBe('3fe6ff');
  });

  it('exports calibrated HDR emissive tiers aligned with ACES exposure and bloom threshold', () => {
    expect(LIGHTING_CALIBRATION.exposure).toBeCloseTo(0.92, 4);
    expect(LIGHTING_CALIBRATION.bloomThreshold).toBeCloseTo(1.2, 4);
    expect(LIGHTING_CALIBRATION.maxDiffuseLinear).toBeLessThan(LIGHTING_CALIBRATION.bloomThreshold);
    expect(EMISSIVE_TIERS.subtle).toBeLessThan(LIGHTING_CALIBRATION.bloomThreshold);
    expect(EMISSIVE_TIERS.beacon).toBeCloseTo(1.45, 4);
    expect(EMISSIVE_TIERS.beacon).toBeGreaterThan(LIGHTING_CALIBRATION.bloomThreshold);
    expect(EMISSIVE_TIERS.indicator).toBeGreaterThan(EMISSIVE_TIERS.beacon);
    expect(EMISSIVE_TIERS.machinery).toBeCloseTo(2.35, 4);
    expect(EMISSIVE_TIERS.machinery).toBeGreaterThan(EMISSIVE_TIERS.indicator);
    expect(EMISSIVE_TIERS.core).toBeGreaterThan(EMISSIVE_TIERS.machinery);
    expect(EMISSIVE_TIERS.weapon).toBeGreaterThan(EMISSIVE_TIERS.core);
    expect(EMISSIVE_TIERS.weaponPeak).toBeGreaterThanOrEqual(EMISSIVE_TIERS.weapon);
    expect(LIGHTING_CALIBRATION.bloomStrengthWide).toBeLessThan(LIGHTING_CALIBRATION.bloomStrength);
    expect(LIGHTING_CALIBRATION.bloomRadiusWide).toBeLessThan(LIGHTING_CALIBRATION.bloomRadius);
    expect(LIGHTING_CALIBRATION.bloomMipFactors).toHaveLength(5);
    expect(LIGHTING_CALIBRATION.bloomMipFactors[4]).toBeLessThan(0.18);
  });

  it('positions the golden-hour key light at ~28–30° elevation (~1.8x architectural shadows) with cool rim', () => {
    const [sx, sy, sz] = SUN_RIG.offset;
    const horiz = Math.hypot(sx, sy);
    const elevationDeg = THREE.MathUtils.radToDeg(Math.atan2(sz, horiz));
    const shadowRatio = horiz / sz;
    expect(elevationDeg).toBeGreaterThanOrEqual(27.5);
    expect(elevationDeg).toBeLessThanOrEqual(30.0);
    expect(shadowRatio).toBeGreaterThanOrEqual(1.7);
    expect(shadowRatio).toBeLessThanOrEqual(1.95);
    expect(ENVIRONMENT.sun).toMatch(/^#[0-9a-f]{6}$/);
    expect(ENVIRONMENT.rim).toMatch(/^#[0-9a-f]{6}$/);
  });
});

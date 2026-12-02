import * as THREE from 'three';
import {
  CLOUD_RADIUS,
  PLANETARY_WIND,
  PLANETARY_WIND_OBJECT,
  createClouds,
  disposeClouds,
  planetaryWindTangent,
  updateClouds,
} from './clouds';

function uniforms(clouds: ReturnType<typeof createClouds>) {
  return clouds.material.uniforms as Record<string, { value: unknown }>;
}

describe('planet clouds', () => {
  it('sits between the surface and the atmosphere shell and never takes picks', () => {
    const clouds = createClouds(100);
    expect(clouds.geometry.parameters.radius).toBeCloseTo(CLOUD_RADIUS, 3);
    expect(CLOUD_RADIUS).toBeGreaterThan(100);
    expect(CLOUD_RADIUS).toBeLessThan(102.5);
    expect(clouds.raycast({} as never, [] as never)).toBeUndefined();
    disposeClouds(clouds);
  });

  it('is transparent at ground level and fully visible high up, without time in the shader uniforms', () => {
    const shader = (createClouds(100).material as THREE.ShaderMaterial).fragmentShader;
    // 高度淡入：38 以下透明（宽景全景不被遮挡）、95 以上满显。
    expect(shader).toContain('smoothstep(38.0, 95.0, swCloudAltitude)');
    // 云只由时间 uniform 驱动；覆盖率不读任何图集/迷雾纹理（不泄露信息）。
    expect(shader).toContain('swCloudTime');
    expect(shader).not.toContain('swLocalProperties');
    expect(shader).not.toContain('swOverview');
  });

  it('freezes to a fixed phase and tracks altitude', () => {
    const clouds = createClouds(100);
    updateClouds(clouds, { seconds: 12.5, altitude: 300 });
    expect(uniforms(clouds).swCloudTime.value).toBe(12.5);
    expect(uniforms(clouds).swCloudAltitude.value).toBe(300);
    // 冻结：场景传 0，画面是时间的纯函数。
    updateClouds(clouds, { seconds: 0, altitude: 300 });
    expect(uniforms(clouds).swCloudTime.value).toBe(0);
    updateClouds(clouds, { seconds: 0, altitude: 20 });
    expect(uniforms(clouds).swCloudAltitude.value).toBe(20);
    disposeClouds(clouds);
  });

  it('orients the lit side from the sun direction in object space', () => {
    const clouds = createClouds(100);
    updateClouds(clouds, { seconds: 0, altitude: 300, sun: new THREE.Vector3(0, 0, 4) });
    expect((uniforms(clouds).swCloudSun.value as THREE.Vector3).toArray()).toEqual([0, 0, 1]);
    disposeClouds(clouds);
  });

  it('uses object-space normal lighting (not view-space normalMatrix) and FrontSide', () => {
    const clouds = createClouds(100);
    expect(clouds.material.side).toBe(THREE.FrontSide);
    expect(clouds.material.vertexShader).toContain('swCloudObjectNormal = normalize(position)');
    expect(clouds.material.fragmentShader).toContain('dot(nObj, sun)');
    expect(clouds.material.fragmentShader).toContain('nightCol');
    disposeClouds(clouds);
  });

  it('exports the locked planetary wind contract and projects clean tangent vectors even at collinear poles', () => {
    expect(PLANETARY_WIND_OBJECT).toEqual([-0.83205, 0, -0.5547]);
    expect(PLANETARY_WIND.objectDirection).toBe(PLANETARY_WIND_OBJECT);
    expect(PLANETARY_WIND.plumeSpeedTilesPerSec).toBe(0.75);

    const windLen = Math.hypot(...PLANETARY_WIND_OBJECT);
    expect(windLen).toBeCloseTo(1, 4);

    const out = new THREE.Vector3();
    const normals = [
      new THREE.Vector3(0, 0, 1),
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(0, -1, 0),
      new THREE.Vector3(0.4, 0.7, -0.5).normalize(),
      // 与风向完全共线：必须走正交兜底，不返回零向量或 NaN。
      new THREE.Vector3(...PLANETARY_WIND_OBJECT).normalize(),
      new THREE.Vector3(...PLANETARY_WIND_OBJECT).negate().normalize(),
    ];
    for (const normal of normals) {
      const tangent = planetaryWindTangent(normal, out);
      expect(tangent).toBe(out);
      expect(Number.isFinite(tangent.x) && Number.isFinite(tangent.y) && Number.isFinite(tangent.z)).toBe(true);
      expect(tangent.length()).toBeCloseTo(1, 5);
      expect(Math.abs(tangent.dot(normal))).toBeLessThan(1e-5);
    }
  });
});

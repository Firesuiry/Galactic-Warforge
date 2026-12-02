/**
 * 双层行星云壳（积云层 + 高空卷云层，含对象空间太阳光照、单步体自阴影与明暗交界晚霞色）。
 *
 * 半径 101.2（位于地表 100 与大气壳 102.4–102.8 之间）。
 * 约束：
 * - **信息诚实**：覆盖率只由世界/对象坐标确定性噪声决定，与探索/迷雾/地形无关；
 * - **冻结确定性**：仅依赖 `swCloudTime`，冻结时传 0（固定相位）；
 * - **相机高度淡入**：贴地与大规模全景（altitude < 38）全透明，中空至全球（95 以上）满显；
 * - **对象空间光照修复**：法线取 `normalize(position)`（对象空间），与 `swCloudSun` 同空间，
 *   夜面沉入深蓝夜影不再泛灰白，采用 `FrontSide` 消除背面浪费。
 */
import * as THREE from 'three';

/** 云壳半径（相对行星半径 100）。 */
export const CLOUD_RADIUS = 101.2;

/** 与 atmospheric-fog.ts 地表云影共享的漂移速度常数，保证轨道云层与地表投影同向同频。 */
export const CLOUD_DRIFT_A = [0.012, 0.0, 0.008] as const;
export const CLOUD_DRIFT_B = [-0.017, 0.004, 0.0] as const;

/** 行星对象空间盛行风单位向量（与低层积云视觉漂移 `-CLOUD_DRIFT_A` 严格一致）。 */
export const PLANETARY_WIND_OBJECT = [-0.83205, 0, -0.55470] as const;

/** 与 VFX 烟羽/蒸汽共享的行星盛行风契约（零循环依赖，冻结时保持确定性方向）。 */
export const PLANETARY_WIND = {
  objectDirection: PLANETARY_WIND_OBJECT,
  plumeSpeedTilesPerSec: 0.75,
} as const;

/**
 * 把行星对象空间盛行风投影到地表指定法线 `normal` 的局部切平面并归一化；
 * 在与风向共线（或极点退化）时给出确定性切向兜底，保证零 NaN。
 */
export function planetaryWindTangent(
  normal: THREE.Vector3,
  out = new THREE.Vector3(),
): THREE.Vector3 {
  const nLenSq = normal.lengthSq();
  if (nLenSq < 1e-10) {
    return out.set(PLANETARY_WIND_OBJECT[0], PLANETARY_WIND_OBJECT[1], PLANETARY_WIND_OBJECT[2]).normalize();
  }
  const invN = 1 / Math.sqrt(nLenSq);
  const ux = normal.x * invN;
  const uy = normal.y * invN;
  const uz = normal.z * invN;
  const wx = PLANETARY_WIND_OBJECT[0];
  const wy = PLANETARY_WIND_OBJECT[1];
  const wz = PLANETARY_WIND_OBJECT[2];
  const proj = wx * ux + wy * uy + wz * uz;
  out.set(wx - ux * proj, wy - uy * proj, wz - uz * proj);
  if (out.lengthSq() < 1e-8) {
    // 共线兜底：取与法线非共线的确定性参考轴做叉积得到稳定切向量。
    const rx = Math.abs(uy) < 0.9 ? 0 : 1;
    const ry = Math.abs(uy) < 0.9 ? 1 : 0;
    const rz = 0;
    out.set(ry * uz - rz * uy, rz * ux - rx * uz, rx * uy - ry * ux);
  }
  return out.normalize();
}

export interface CloudOptions {
  /** 太阳方向（对象空间，场景每帧写入）：控制向阳面、自阴影、晚霞交界与夜面衰减。 */
  sun?: THREE.Vector3;
}

const VERTEX = /* glsl */`
  varying vec3 swCloudPosition;
  varying vec3 swCloudObjectNormal;
  varying vec3 swCloudViewNormal;
  varying vec3 swCloudViewPos;
  void main() {
    swCloudPosition = position;
    // 对象空间单位法线：与 swCloudSun（对象空间）严格同空间，旋转星球/俯仰相机光照绝不漂移。
    swCloudObjectNormal = normalize(position);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    swCloudViewNormal = normalize(normalMatrix * normal);
    swCloudViewPos = -mv.xyz;
    gl_Position = projectionMatrix * mv;
  }
`;

const FRAGMENT = /* glsl */`
  uniform float swCloudTime;
  uniform float swCloudAltitude;
  uniform vec3 swCloudSun;
  varying vec3 swCloudPosition;
  varying vec3 swCloudObjectNormal;
  varying vec3 swCloudViewNormal;
  varying vec3 swCloudViewPos;

  float swCloudHash(vec3 p) {
    p = fract(p * 0.3183099 + vec3(0.17, 0.43, 0.71));
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }
  float swCloudNoise(vec3 p) {
    vec3 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(swCloudHash(i), swCloudHash(i + vec3(1,0,0)), f.x),
      mix(swCloudHash(i + vec3(0,1,0)), swCloudHash(i + vec3(1,1,0)), f.x), f.y),
      mix(mix(swCloudHash(i + vec3(0,0,1)), swCloudHash(i + vec3(1,0,1)), f.x),
      mix(swCloudHash(i + vec3(0,1,1)), swCloudHash(i + vec3(1,1,1)), f.x), f.y), f.z);
  }
  float swCloudFbm(vec3 p) {
    return swCloudNoise(p) * 0.52 + swCloudNoise(p * 2.07 + 11.3) * 0.28
      + swCloudNoise(p * 4.11 + 27.9) * 0.14 + swCloudNoise(p * 8.3) * 0.06;
  }

  float swCloudDensityAt(vec3 p, float band) {
    // 域扭曲涡旋：模拟行星级信风与气旋云带，不携带任何地形/迷雾信息。
    vec3 swirl = vec3(
      swCloudNoise(p * 3.1 + vec3(swCloudTime * 0.005, 1.7, 0.0)),
      swCloudNoise(p * 3.1 + vec3(0.0, 5.3, -swCloudTime * 0.005)),
      swCloudNoise(p * 3.1 + vec3(9.2, 0.0, swCloudTime * 0.004))
    ) - 0.5;
    vec3 pw = p + swirl * 0.16;
    vec3 driftA = pw * 5.2 + vec3(swCloudTime * 0.012, 0.0, swCloudTime * 0.008);
    vec3 driftB = pw * 11.4 + vec3(-swCloudTime * 0.017, swCloudTime * 0.004, 0.0);
    float cumulus = swCloudFbm(driftA) * 0.68 + swCloudFbm(driftB) * 0.32;
    return smoothstep(0.47, 0.74, cumulus * band);
  }

  void main() {
    vec3 p = normalize(swCloudPosition);
    vec3 nObj = normalize(swCloudObjectNormal);
    vec3 sun = normalize(swCloudSun);
    float latitude = p.y;
    // 纬度带：热带辐合带与中纬气旋多云、两极稀薄。
    float band = 0.74 + 0.26 * smoothstep(0.78, 0.14, abs(latitude));

    // 低层积云 + 单步朝向太阳的体自阴影采样（云顶受光发亮、云底偏冷灰蓝）。
    float cumulus = swCloudDensityAt(p, band);
    cumulus *= 0.58 + 0.42 * smoothstep(0.32, 0.80, swCloudFbm(p * 24.0 + 3.7));
    vec3 sunTangent = sun - nObj * dot(sun, nObj);
    float sunTanLen = length(sunTangent);
    vec3 shadowOffset = sunTanLen > 0.001 ? (sunTangent / sunTanLen) * 0.016 : vec3(0.0);
    float litSample = swCloudDensityAt(normalize(p + shadowOffset), band);
    float selfShadow = clamp(1.0 - max(litSample - cumulus, 0.0) * 1.45, 0.42, 1.0);

    // 高层喷流卷云：细长拉丝、更快顺风漂移，赋予双层视差层次。
    vec3 cirrusP = vec3(p.x * 9.5 + swCloudTime * 0.022, p.y * 22.0, p.z * 9.5 + swCloudTime * 0.015);
    float cirrus = smoothstep(0.56, 0.82, swCloudFbm(cirrusP)) * 0.45 * band;

    float coverage = clamp(cumulus + cirrus * (1.0 - cumulus * 0.65), 0.0, 1.0);

    // 相机高度淡入：贴地与宽景全景（< 38）全透明不遮挡工厂，中空至轨道（95 以上）满显。
    float altitude = smoothstep(38.0, 95.0, swCloudAltitude);

    // 物理日夜光照：向阳暖白、云底冷蓝、明暗交界暖橘晚霞、夜面深邃暗夜（不再泛灰）。
    float ndl = dot(nObj, sun);
    float day = smoothstep(-0.14, 0.34, ndl);
    float terminator = smoothstep(0.30, 0.0, abs(ndl - 0.02)) * smoothstep(-0.20, 0.14, ndl);
    float directLit = clamp(ndl * 0.65 + 0.35, 0.0, 1.0) * selfShadow;

    vec3 shadowCol = vec3(0.28, 0.38, 0.54);
    vec3 sunCol = vec3(1.02, 0.98, 0.93);
    vec3 sunsetCol = vec3(1.04, 0.54, 0.32);
    vec3 nightCol = vec3(0.012, 0.020, 0.036);

    vec3 dayColor = mix(shadowCol, sunCol, directLit);
    dayColor = mix(dayColor, sunsetCol, terminator * 0.68);
    vec3 color = mix(nightCol, dayColor, day);

    // 球面轮廓边缘微微增厚并衰减过硬截断，柔和贴合大气壳。
    float viewFacing = max(dot(normalize(swCloudViewNormal), normalize(swCloudViewPos)), 0.0);
    float limbSoft = smoothstep(0.02, 0.22, viewFacing);
    float alpha = coverage * altitude * limbSoft * (0.28 + 0.72 * day);
    if (alpha < 0.004) discard;
    gl_FragColor = vec4(color, alpha * 0.88);
  }
`;

/** 创建云壳（`radius` 为行星半径，云壳固定在其 1.012 倍处）。 */
export function createClouds(radius: number, options: CloudOptions = {}) {
  const material = new THREE.ShaderMaterial({
    uniforms: {
      swCloudTime: { value: 0 },
      swCloudAltitude: { value: 300 },
      swCloudSun: { value: (options.sun ?? new THREE.Vector3(0.4, 0.7, 0.6)).clone().normalize() },
    },
    vertexShader: VERTEX,
    fragmentShader: FRAGMENT,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius * CLOUD_RADIUS / 100, 128, 96), material);
  mesh.name = 'planet-clouds';
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  // 纯装饰：拾取永远打在数学球面上。
  mesh.raycast = () => {};
  return mesh;
}

export type PlanetClouds = ReturnType<typeof createClouds>;

/** 每帧更新（冻结时 `seconds = 0`，`altitude` 用当前相机高度）。 */
export function updateClouds(clouds: PlanetClouds, { seconds, altitude, sun }: { seconds: number; altitude: number; sun?: THREE.Vector3 }) {
  const uniforms = clouds.material.uniforms;
  uniforms.swCloudTime.value = seconds;
  uniforms.swCloudAltitude.value = altitude;
  if (sun) uniforms.swCloudSun.value.copy(sun).normalize();
}

export function disposeClouds(clouds: PlanetClouds) {
  clouds.geometry.dispose();
  clouds.material.dispose();
}

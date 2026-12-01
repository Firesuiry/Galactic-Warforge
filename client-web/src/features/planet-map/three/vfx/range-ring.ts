/**
 * 范围圈重画（3A 画质 vfx 分支 · 全息雷达扫描盘 + HDR 虚线环升级）。
 *
 * 补给光环 / 射程圈统一为：
 * - ≤ 0.06 格宽的 HDR 微发光虚线环（沿圆周缓慢流动，freeze 定格）；
 * - 内部全息雷达渐变盘（边缘菲涅尔亮边 + 50%/75% 精密同心刻度 + 柔和旋转雷达扫描扇面，
 *   停机态关闭扫描扇面，freeze 定格在确定性相位）。
 */

import * as THREE from 'three';

import { ribbonGeometry } from '../surface-ribbon';

/** 虚线环参数（格）。 */
export const DASH_RING = {
  /** 线宽（格）：硬约束 ≤ .06。 */
  width: 0.055,
  /** 一段虚线的弧长（格）。 */
  dash: 0.42,
  /** 段间距（格）。 */
  gap: 0.26,
  opacity: 0.62,
  /** 填充不透明度：中心 0 → 边缘 0.05。 */
  fillEdge: 0.05,
  /** 虚线流动速度（圈/秒），freeze 下为 0。 */
  flow: 0.06,
} as const;

/** 雷达扫描速度（弧度/秒）；freeze 下定格在固定角。 */
export const RADAR_SWEEP_SPEED = 0.72;
export const RADAR_FROZEN_ANGLE = 0.85;

/**
 * 虚线环几何（贴球面）：按弧长把环切成「dash + gap」的周期，每段虚线单独一条细带。
 */
export function dashedRingGeometry(
  center: THREE.Vector3, east: THREE.Vector3, south: THREE.Vector3, angle: number,
  radius: number, halfWidth: number, radiusTiles: number,
): THREE.BufferGeometry {
  const circumference = Math.max(0.001, 2 * Math.PI * radiusTiles);
  const periods = Math.max(3, Math.round(circumference / (DASH_RING.dash + DASH_RING.gap)));
  const segments = Math.min(2048, Math.max(96, periods * 6));
  const loop = Array.from({ length: segments }, (_, i) => {
    const a = (i / segments) * Math.PI * 2;
    return center.clone().multiplyScalar(Math.cos(angle))
      .addScaledVector(east, Math.sin(angle) * Math.cos(a))
      .addScaledVector(south, Math.sin(angle) * Math.sin(a))
      .normalize();
  });
  const pointsPerPeriod = segments / periods;
  const dashPoints = Math.max(3, Math.round(pointsPerPeriod * (DASH_RING.dash / (DASH_RING.dash + DASH_RING.gap))));
  const positions: number[] = [];
  const indices: number[] = [];
  let base = 0;
  for (let period = 0; period < periods; period++) {
    const from = Math.round(period * pointsPerPeriod);
    const to = Math.min(segments - 1, from + dashPoints);
    if (to - from < 1) continue;
    const segment = loop.slice(from, to + 1);
    const ribbon = ribbonGeometry(segment, radius, halfWidth);
    const array = ribbon.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < array.count; i++) positions.push(array.getX(i), array.getY(i), array.getZ(i));
    for (let i = 0; i < segment.length - 1; i++) {
      const a = base + i * 2, b = base + (i + 1) * 2;
      indices.push(a, a + 1, b, b, a + 1, b + 1);
    }
    base += segment.length * 2;
    ribbon.dispose();
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setIndex(indices);
  return geometry;
}

/** 径向渐变盘：中心 alpha 0 → 边缘 `edgeAlpha`，同时写入极坐标 UV 供雷达扫描着色器使用。 */
export function radialDiscGeometry(loop: THREE.Vector3[], center: THREE.Vector3, radius: number, edgeAlpha: number): THREE.BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const uvs: number[] = [];
  positions.push(...center.clone().setLength(radius).toArray());
  colors.push(1, 1, 1, 0);
  uvs.push(0, 0);
  const count = loop.length;
  loop.forEach((normal, i) => {
    const a = (i / Math.max(1, count)) * Math.PI * 2;
    positions.push(...normal.clone().setLength(radius).toArray());
    colors.push(1, 1, 1, edgeAlpha);
    uvs.push(Math.cos(a), Math.sin(a));
  });
  const indices: number[] = [];
  for (let i = 0; i < count; i++) indices.push(0, i + 1, ((i + 1) % count) + 1);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return geometry;
}

export function createDashRingMaterial(color: string, opacity: number = DASH_RING.opacity): THREE.MeshBasicMaterial {
  // 适度提升线性亮度（~1.35×）使细虚线环在强日照与深色地表上都具有清脆的全息辉光边缘。
  const boosted = new THREE.Color(color).multiplyScalar(1.35);
  return new THREE.MeshBasicMaterial({
    color: boosted, transparent: true, opacity, depthWrite: false,
    blending: THREE.AdditiveBlending, side: THREE.DoubleSide, toneMapped: false,
  });
}

export function createRadialFillMaterial(color: string): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color, transparent: true, opacity: 1, depthWrite: false,
    side: THREE.DoubleSide, vertexColors: true, toneMapped: false,
  });
}

/**
 * 全息雷达渐变盘着色器：柔和指数边缘提亮 + 同心 50%/75% 战术刻度 + 旋转雷达扫描扇面。
 * 保持极低中心填充，绝不遮挡地形与建筑可读性。
 */
export function createRadarFillMaterial(color: string, edgeAlpha: number = DASH_RING.fillEdge, sweepStrength = 1): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color(color).multiplyScalar(1.28) },
      uEdgeAlpha: { value: edgeAlpha },
      uSweepAngle: { value: RADAR_FROZEN_ANGLE },
      uSweepStrength: { value: sweepStrength },
    },
    vertexShader: /* glsl */ `
      varying vec2 vPolar;
      void main() {
        vPolar = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uEdgeAlpha;
      uniform float uSweepAngle;
      uniform float uSweepStrength;
      varying vec2 vPolar;

      void main() {
        float r = length(vPolar);
        if (r > 1.0) discard;
        // 指数渐变外缘 + 紧贴外圈的细亮晕。
        float grad = pow(r, 2.2) * uEdgeAlpha;
        float rimGlow = exp(-pow((r - 0.985) * 32.0, 2.0)) * (uEdgeAlpha * 2.2);
        // 50% / 75% 极克制的战术距离刻度圈。
        float tick50 = exp(-pow((r - 0.5) * 95.0, 2.0)) * (uEdgeAlpha * 0.55);
        float tick75 = exp(-pow((r - 0.75) * 95.0, 2.0)) * (uEdgeAlpha * 0.55);
        // 柔和旋转雷达扫描尾迹（顺时针衰减扇面）。
        float angle = atan(vPolar.y, vPolar.x);
        float delta = mod(uSweepAngle - angle + 6.2831853, 6.2831853);
        float wedge = exp(-delta * 2.6) * smoothstep(0.08, 0.25, r) * (uEdgeAlpha * 1.65) * uSweepStrength;
        float leadLine = exp(-delta * 42.0) * smoothstep(0.12, 0.25, r) * (uEdgeAlpha * 2.1) * uSweepStrength;

        float alpha = grad + rimGlow + tick50 + tick75 + wedge + leadLine;
        if (alpha <= 0.002) discard;
        vec3 col = mix(uColor, vec3(0.95, 1.0, 1.0), clamp(leadLine * 3.5 + rimGlow * 2.0, 0.0, 0.6));
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.42));
      }
    `,
  });
}

/** 补给光环配色（运行 / 停机 / 补给车）——语义与旧版一致。 */
export const SUPPLY_AURA_COLORS = {
  running: '#5ff0b0',
  stopped: '#e0727f',
  truck: '#7dc5f4',
} as const;

/** 虚线流动相位（0..1，冻结时由调用方给固定值）。 */
export function dashFlowPhase(seconds: number, frozen: boolean): number {
  return frozen ? 0.25 : (seconds * DASH_RING.flow) % 1;
}

/** 雷达扫描角度（弧度，冻结时定格在确定性角度）。 */
export function radarSweepAngle(seconds: number, frozen: boolean): number {
  return frozen ? RADAR_FROZEN_ANGLE : (seconds * RADAR_SWEEP_SPEED) % (Math.PI * 2);
}

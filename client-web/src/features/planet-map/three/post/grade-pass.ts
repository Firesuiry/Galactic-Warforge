import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';

/**
 * 电影级调色 pass（AAA 视觉升级）：在 `OutputPass → SMAAPass` 之后、显示空间（sRGB）里工作。
 *
 * 管线顺序：`RenderPass → GTAO → Bloom → OutputPass (ACES + sRGB) → SMAAPass → GradePass`。
 * 放在 SMAA 之后彻底消除「胶片颗粒干扰 SMAA 边缘检测」的模糊与闪烁问题：
 * - 极低暗部抬升（lift 0.002）+ 柔和胶片 S 曲线对比（1.09）+ 适度饱和（1.07），彻底消除灰白洗淡感；
 * - 清晰可辨的高光暖金 / 暗部冷钢蓝分离色调（splitTone 0.45）；
 * - 支持按视角动态调节的椭圆暗角（贴地 0.16、太空轨道 0.25）；
 * - 仅在 high 档启用的极克制外缘光学色散（中心 75% 严格为 0，绝不糊 UI/文字/网格）；
 * - 按真实视口分辨率 `resolution` 采样的像素级胶片颗粒（`?freeze=1` 时固定相位，逐帧字节一致）。
 */

export interface GradeOptions {
  lift: number;
  gamma: number;
  gain: number;
  saturation: number;
  contrast: number;
  /** 分离色调：高光暖金 / 暗部冷钢蓝强度（0–1）。 */
  splitTone: number;
  /** 暗角强度（0–1）。 */
  vignette: number;
  /** 颗粒强度（0–1，0.012 为细腻胶片颗粒）。 */
  grain: number;
  /** 极轻外缘光学色散偏移量（0 关闭，high 档约 0.0007）。 */
  chromaticAberration: number;
}

export const GRADE_TUNING: GradeOptions = {
  lift: 0.003,
  gamma: 0.965,
  gain: 1.02,
  saturation: 1.03,
  contrast: 1.07,
  splitTone: 0.48,
  vignette: 0.17,
  grain: 0.012,
  chromaticAberration: 0,
};

const VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const FRAGMENT = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform vec2 resolution;
  uniform float lift;
  uniform float gamma;
  uniform float gain;
  uniform float saturation;
  uniform float contrast;
  uniform float splitTone;
  uniform float vignette;
  uniform float grain;
  uniform float chromaticAberration;
  uniform float frame;
  uniform float frozen;
  varying vec2 vUv;

  float hash(vec2 p) {
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }

  void main() {
    vec2 centered = vUv - 0.5;
    float edgeRadius = length(centered * vec2(1.15, 1.0)) * 1.6;

    // 极克制的光学外缘色散：仅作用于画面最外 25% 边缘，中心 75% 零偏移保证文字/建筑锐利。
    vec3 color;
    if (chromaticAberration > 0.00001) {
      float caWeight = smoothstep(0.55, 1.15, edgeRadius);
      vec2 offset = centered * (chromaticAberration * caWeight);
      color = vec3(
        texture2D(tDiffuse, vUv + offset).r,
        texture2D(tDiffuse, vUv).g,
        texture2D(tDiffuse, vUv - offset).b
      );
    } else {
      color = texture2D(tDiffuse, vUv).rgb;
    }

    // 终极非有限像素护栏：无论上游经过何种极端掠射/后处理，调色输出永不出现 NaN/Inf。
    #if __VERSION__ >= 300
      color = vec3(
        (isnan(color.r) || isinf(color.r)) ? 0.0 : clamp(color.r, 0.0, 1.0),
        (isnan(color.g) || isinf(color.g)) ? 0.0 : clamp(color.g, 0.0, 1.0),
        (isnan(color.b) || isinf(color.b)) ? 0.0 : clamp(color.b, 0.0, 1.0)
      );
    #else
      color = vec3(
        (color.r >= 0.0 && color.r <= 65000.0) ? clamp(color.r, 0.0, 1.0) : 0.0,
        (color.g >= 0.0 && color.g <= 65000.0) ? clamp(color.g, 0.0, 1.0) : 0.0,
        (color.b >= 0.0 && color.b <= 65000.0) ? clamp(color.b, 0.0, 1.0) : 0.0
      );
    #endif

    // ASC CDL 风格 lift / gamma / gain：深沉稳固的阴影底色 + 饱满中调 + 明亮日光高光。
    color = pow(max(color + lift * (1.0 - color), vec3(0.0)), vec3(gamma));
    color *= gain;

    // 柔和胶片 S 曲线对比：保护暗部装甲层次（不在黑位硬截断），同时保持中调与高光张力。
    vec3 sCurve = color * color * (3.0 - 2.0 * color);
    color = mix(color, sCurve, clamp((contrast - 1.0) * 1.35, 0.0, 0.30));
    vec3 linearContrast = (color - 0.5) * (1.0 + (contrast - 1.0) * 0.35) + 0.5;
    float toeProtect = smoothstep(0.02, 0.24, dot(color, vec3(0.2126, 0.7152, 0.0722)));
    color = mix(color, linearContrast, toeProtect);
    color = clamp(color, 0.0, 1.0);

    // 饱和度（高亮发光区微微收敛，防止纯色过饱和断层）。
    float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    float satWeight = mix(saturation, 1.0 + (saturation - 1.0) * 0.4, smoothstep(0.75, 1.0, luma));
    color = mix(vec3(luma), color, satWeight);

    // 电影级分离色调：暗部沉稳冷钢蓝、高光清透暖金。
    float luma2 = dot(color, vec3(0.2126, 0.7152, 0.0722));
    vec3 warm = vec3(0.020, 0.009, -0.012);
    vec3 cool = vec3(-0.012, -0.002, 0.018);
    float shadowMask = 1.0 - smoothstep(0.04, 0.42, luma2);
    float highlightMask = smoothstep(0.48, 0.90, luma2);
    color += (cool * shadowMask + warm * highlightMask) * splitTone;

    // 椭圆暗角（引导视线聚焦战场中心）。
    float edge = smoothstep(0.55, 1.12, edgeRadius);
    color *= 1.0 - edge * vignette;

    // 像素级胶片颗粒（随实际分辨率缩放；冻结时固定相位，逐帧字节一致）。
    vec2 grainUv = vUv * resolution + (frozen > 0.5 ? vec2(17.0, 31.0) : vec2(mod(frame, 64.0) * 13.0, mod(frame, 61.0) * 7.0));
    float noise = hash(floor(grainUv)) - 0.5;
    float grainWeight = clamp(1.0 - abs(luma2 - 0.48) * 1.5, 0.15, 1.0);
    color += noise * grain * grainWeight;

    gl_FragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
  }
`;

export class GradePass {
  /** 与 EffectComposer 的 Pass 接口兼容（不继承 three 的 Pass 类，避免类型/模块耦合）。 */
  readonly isPass = true;
  enabled = true;
  needsSwap = true;
  clear = false;
  renderToScreen = false;
  readonly options: GradeOptions;
  private readonly material: THREE.ShaderMaterial;
  private readonly quad: FullScreenQuad;
  private frame = 0;
  private frozen: boolean;

  constructor(options: Partial<GradeOptions> = {}, frozen = false) {
    this.options = { ...GRADE_TUNING, ...options };
    this.frozen = frozen;
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null },
        resolution: { value: new THREE.Vector2(1920, 1080) },
        lift: { value: this.options.lift },
        gamma: { value: this.options.gamma },
        gain: { value: this.options.gain },
        saturation: { value: this.options.saturation },
        contrast: { value: this.options.contrast },
        splitTone: { value: this.options.splitTone },
        vignette: { value: this.options.vignette },
        grain: { value: this.options.grain },
        chromaticAberration: { value: this.options.chromaticAberration },
        frame: { value: 0 },
        frozen: { value: frozen ? 1 : 0 },
      },
      vertexShader: VERTEX,
      fragmentShader: FRAGMENT,
      depthTest: false,
      depthWrite: false,
    });
    this.quad = new FullScreenQuad(this.material);
  }

  setFrozen(frozen: boolean) {
    this.frozen = frozen;
    this.material.uniforms.frozen.value = frozen ? 1 : 0;
  }

  /** 颗粒强度（0 关闭，调试用）。 */
  setGrain(value: number) {
    this.material.uniforms.grain.value = value;
  }

  /** 动态暗角强度（贴地清爽、太空轨道更有电影包围感）。 */
  setVignette(value: number) {
    this.material.uniforms.vignette.value = value;
  }

  /** 极轻外缘色散（仅 high 档开启，balanced/low 置 0）。 */
  setChromaticAberration(enabled: boolean) {
    this.material.uniforms.chromaticAberration.value = enabled ? 0.0007 : 0;
  }

  setSize(width: number, height: number) {
    if (width > 0 && height > 0) {
      (this.material.uniforms.resolution.value as THREE.Vector2).set(width, height);
    }
  }

  render(renderer: THREE.WebGLRenderer, writeBuffer: THREE.WebGLRenderTarget, readBuffer: THREE.WebGLRenderTarget) {
    if (!this.frozen) this.frame += 1;
    this.material.uniforms.frame.value = this.frame % 4096;
    this.material.uniforms.tDiffuse.value = readBuffer.texture;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    this.quad.render(renderer);
  }

  dispose() {
    this.material.dispose();
    this.quad.dispose();
  }
}

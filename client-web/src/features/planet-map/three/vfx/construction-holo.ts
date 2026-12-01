/**
 * 施工全息（3A 画质 vfx 分支 · 六边形全息网 + HDR 激光焊接建造前沿升级）。
 *
 * - 进度线以下：青色半透明全息本体 + 六边形全息微纹 + 流动扫描线 + 菲涅尔轮廓边；
 * - 进度前沿：炽亮 HDR 激光焊接扫描缝（`VFX_HDR.core * 1.25`，精准触发选择性 bloom）；
 * - 进度线以上：极淡蓝图轮廓预览（让玩家在低进度下也能清晰辨认目标建筑外形）；
 * - 完工闪光：HDR 双环冲击光晕 + 中心辉光脉冲。
 */

import * as THREE from 'three';

import { VFX_HDR } from './common';

/** 全息主色（己方发光青）与边光。 */
export const HOLO_COLOR = new THREE.Color('#32e0ff');
export const HOLO_EDGE = new THREE.Color('#b6fbff');
/** 扫描线密度（世界单位，每格几条）。 */
export const HOLO_SCANLINES = 28;

/** 全息材质工厂：按任务 key 独立缓存，共享模型几何，进度只写 uniform。 */
export class HoloMaterials {
  private readonly materials = new Map<string, THREE.ShaderMaterial>();

  get(type: string, key = type): THREE.ShaderMaterial {
    let material = this.materials.get(key);
    if (material) return material;
    material = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
      uniforms: {
        uProgress: { value: 0 },
        uTime: { value: 0 },
        uColor: { value: HOLO_COLOR.clone() },
        uEdge: { value: HOLO_EDGE.clone() },
        uScan: { value: HOLO_SCANLINES },
        uSeamGain: { value: VFX_HDR.core * VFX_HDR.coolBoost },
        uHeight: { value: 0.62 },
      },
      vertexShader: HOLO_VERTEX,
      fragmentShader: HOLO_FRAGMENT,
    });
    material.name = `holo:${type}`;
    if (key === type) material.userData.shared = true;
    this.materials.set(key, material);
    return material;
  }

  /** 释放某个实例的材质（施工完成/取消）。共享键（= 类型）不释放。 */
  release(key: string): void {
    const material = this.materials.get(key);
    if (!material || material.userData.shared) return;
    material.dispose();
    this.materials.delete(key);
  }

  setTime(seconds: number): void {
    for (const material of this.materials.values()) material.uniforms.uTime.value = seconds;
  }

  dispose(): void {
    for (const material of this.materials.values()) material.dispose();
    this.materials.clear();
  }
}

const HOLO_VERTEX = /* glsl */ `
  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vLocal;

  void main() {
    vLocal = position;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vView = -mv.xyz;
    vNormal = normalize(normalMatrix * normal);
    gl_Position = projectionMatrix * mv;
  }
`;

const HOLO_FRAGMENT = /* glsl */ `
  uniform float uProgress;
  uniform float uTime;
  uniform vec3 uColor;
  uniform vec3 uEdge;
  uniform float uScan;
  uniform float uSeamGain;
  uniform float uHeight;

  varying vec3 vNormal;
  varying vec3 vView;
  varying vec3 vLocal;

  float hexPattern(vec2 p) {
    vec2 r = vec2(1.0, 1.7320508);
    vec2 h = r * 0.5;
    vec2 a = mod(p, r) - h;
    vec2 b = mod(p - h, r) - h;
    vec2 gv = dot(a, a) < dot(b, b) ? a : b;
    float d = max(abs(gv.x), dot(abs(gv), normalize(r)));
    return smoothstep(0.42, 0.49, d);
  }

  void main() {
    float height = clamp(vLocal.y / max(uHeight, 0.05), 0.0, 1.0);
    float ndv = abs(dot(normalize(vNormal), normalize(vView)));
    float fresnel = pow(1.0 - ndv, 2.7);

    // 进度前沿：自下而上显形；前沿上方保留极淡蓝图轮廓线（高菲涅尔处可见）。
    float reveal = smoothstep(height - 0.01, height + 0.07, uProgress);
    float ghostOutline = (1.0 - reveal) * fresnel * 0.065;

    // 激光焊接建造前沿亮缝（正落在 uProgress 高度处，HDR 越过 bloom 阈值产生清脆光带）。
    float seamDist = abs(height - uProgress);
    float seam = exp(-seamDist * seamDist * 1450.0) * step(0.01, uProgress) * step(uProgress, 0.995);

    // 扫描线 + 精细六边形全息微纹（用模型坐标投影，冻结时 uTime 固定 → 像素完全确定）。
    float scan = 0.5 + 0.5 * smoothstep(0.45, 1.0, sin((vLocal.y * uScan) - uTime * 4.8) * 0.5 + 0.5);
    float hex = hexPattern(vec2((vLocal.x + vLocal.z) * 7.0, vLocal.y * 7.0 - uTime * 0.35));

    vec3 baseCol = mix(uColor, uEdge, fresnel * 0.72 + scan * 0.28 + hex * 0.25);
    float bodyAlpha = (0.025 + fresnel * 0.19 + scan * 0.04 + hex * 0.045) * reveal + ghostOutline;
    vec3 finalRgb = baseCol * (1.25 + fresnel * 0.6) * bodyAlpha + vec3(0.86, 0.99, 1.0) * (seam * uSeamGain * 0.48);
    float finalAlpha = clamp(bodyAlpha + seam * 0.65, 0.0, 0.72);
    if (finalAlpha <= 0.003) discard;
    gl_FragColor = vec4(finalRgb, finalAlpha);
  }
`;

/**
 * 完工闪光 + 光环：HDR 双环全息冲击闪光（场景在任务从列表消失时触发）。
 * 池上限 4 个。
 */
export class ConstructionFlash {
  readonly group = new THREE.Group();
  private readonly disc = new THREE.RingGeometry(0.18, 1.0, 48);
  private readonly pool: { mesh: THREE.Mesh; material: THREE.ShaderMaterial; elapsed: number; duration: number; normal: THREE.Vector3 }[] = [];
  private readonly radius: number;
  private readonly scale: () => number;

  constructor(parent: THREE.Object3D, radius: number, scale: () => number) {
    this.radius = radius;
    this.scale = scale;
    this.group.name = 'construction-flash';
    parent.add(this.group);
  }

  private createMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
      uniforms: {
        uColor: { value: HOLO_EDGE.clone() },
        uGain: { value: VFX_HDR.core * VFX_HDR.coolBoost },
        uProgress: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vPos;
        void main() {
          vPos = position.xy;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uGain;
        uniform float uProgress;
        varying vec2 vPos;
        void main() {
          float r = length(vPos);
          float outer = exp(-pow((r - 0.94) * 20.0, 2.0));
          float inner = exp(-pow((r - 0.64) * 16.0, 2.0)) * 0.5;
          float fade = pow(max(0.0, 1.0 - uProgress), 1.5);
          float energy = (outer + inner) * fade;
          if (energy <= 0.004) discard;
          gl_FragColor = vec4(uColor * uGain * energy * 0.72, clamp(energy, 0.0, 1.0));
        }
      `,
    });
  }

  /** 在格上触发一次闪光。 */
  spawn(tile: THREE.Vector3, normal: THREE.Vector3): void {
    let entry = this.pool.find((item) => item.elapsed >= item.duration);
    if (!entry) {
      if (this.pool.length >= 4) entry = this.pool.shift()!;
      else {
        const material = this.createMaterial();
        entry = { mesh: new THREE.Mesh(this.disc, material), material, elapsed: 0, duration: 0.72, normal: new THREE.Vector3() };
        entry.mesh.renderOrder = 15;
        this.pool.push(entry);
        this.group.add(entry.mesh);
      }
    }
    entry.normal.copy(normal).normalize();
    entry.mesh.position.copy(tile).normalize().multiplyScalar(this.radius + this.scale() * 0.05);
    entry.mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), entry.normal);
    entry.elapsed = 0;
    entry.duration = 0.72;
    entry.material.uniforms.uProgress.value = 0;
    entry.mesh.visible = true;
  }

  update(dt: number): void {
    for (const entry of this.pool) {
      if (entry.elapsed >= entry.duration) { entry.mesh.visible = false; continue; }
      entry.elapsed += Math.max(0, dt);
      const t = Math.min(entry.elapsed / entry.duration, 1);
      const ease = 1 - (1 - t) * (1 - t);
      entry.mesh.scale.setScalar(this.scale() * (0.65 + ease * 1.95));
      entry.material.uniforms.uProgress.value = t;
    }
  }

  dispose(): void {
    for (const entry of this.pool) { entry.mesh.removeFromParent(); entry.material.dispose(); }
    this.pool.length = 0;
    this.disc.dispose();
    this.group.removeFromParent();
  }
}

/** 场景侧的施工任务输入（进度已按 `constructionBarProgress` 归一）。 */
export interface HoloTask {
  id: string;
  buildingType: string;
  position: { x: number; y: number };
  rotation?: number;
  /** 占地（格）。 */
  width: number;
  height: number;
  /** 0..1；null = 无法计算进度（只画边光轮廓，不溶解）。 */
  progress: number | null;
}

/**
 * 施工全息层：按任务 id 复用模型与材质；进度只写 uniform。
 */
export class ConstructionHolo {
  readonly group = new THREE.Group();
  private readonly entries = new Map<string, { holder: THREE.Group; material: THREE.ShaderMaterial; task: HoloTask }>();

  constructor(
    parent: THREE.Object3D,
    private readonly models: { building(type: string, width: number, depth: number, own: boolean): THREE.Object3D },
    private readonly materials: HoloMaterials,
    private readonly radius: number,
    private readonly scale: () => number,
    private readonly flash: ConstructionFlash,
    private readonly normalOf: (tile: { x: number; y: number }) => THREE.Vector3,
  ) {
    this.group.name = 'construction-holo';
    parent.add(this.group);
  }

  /** 同步任务集合（签名不变时只更新进度 uniform）。 */
  sync(tasks: readonly HoloTask[], faceSize: number): void {
    void faceSize;
    const live = new Set<string>();
    for (const task of tasks) {
      live.add(task.id);
      let entry = this.entries.get(task.id);
      if (!entry || entry.task.buildingType !== task.buildingType || entry.task.width !== task.width || entry.task.height !== task.height) {
        if (entry) { entry.holder.removeFromParent(); this.materials.release(`task:${task.id}`); }
        entry = this.create(task);
        this.entries.set(task.id, entry);
      }
      entry.task = task;
      const progress = task.progress ?? 0;
      entry.material.uniforms.uProgress.value = progress;
      const normal = this.normalOf(task.position);
      const ts = this.scale();
      const center = new THREE.Vector3();
      for (let dy = 0; dy < task.height; dy++) for (let dx = 0; dx < task.width; dx++) {
        center.add(this.normalOf({ x: task.position.x + dx, y: task.position.y + dy }));
      }
      center.normalize();
      entry.holder.position.copy(center).multiplyScalar(this.radius + ts * 0.025);
      const east = this.normalOf({ x: task.position.x + 0.001, y: task.position.y }).sub(normal);
      east.addScaledVector(normal, -east.dot(normal)).normalize();
      const south = new THREE.Vector3().crossVectors(east, normal).normalize();
      entry.holder.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, normal, south));
      entry.holder.rotateY(-Number(task.rotation ?? 0) * Math.PI / 180);
      entry.holder.scale.setScalar(ts);
    }
    for (const [id, entry] of this.entries) {
      if (live.has(id)) continue;
      this.flash.spawn(entry.holder.position.clone(), this.normalOf(entry.task.position));
      entry.holder.removeFromParent();
      this.materials.release(`task:${id}`);
      this.entries.delete(id);
    }
  }

  private create(task: HoloTask): { holder: THREE.Group; material: THREE.ShaderMaterial; task: HoloTask } {
    const holder = new THREE.Group();
    const model = this.models.building(task.buildingType, task.width * 0.86, task.height * 0.86, true);
    const material = this.materials.get(task.buildingType, `task:${task.id}`);
    const clone = model.clone(true);
    clone.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.material = material;
      object.renderOrder = 14;
    });
    holder.add(clone);
    const rootScale = clone.scale.clone();
    clone.scale.setScalar(1);
    clone.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(clone);
    clone.scale.copy(rootScale);
    clone.updateMatrixWorld(true);
    material.uniforms.uHeight.value = Math.max(0.05, box.max.y);
    this.group.add(holder);
    return { holder, material, task };
  }

  get count(): number { return this.entries.size; }

  dispose(): void {
    for (const [id, entry] of this.entries) {
      entry.holder.removeFromParent();
      this.materials.release(`task:${id}`);
    }
    this.entries.clear();
    this.group.removeFromParent();
  }
}

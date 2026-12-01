import * as THREE from 'three';

/**
 * 太阳镜头光晕（AAA 科幻光学重构，`flare` 档 = high）：
 *
 * - 修复了 `z = -near * 3.9` 与 `halfHeight = tan(fov/2) * near` 深度口径不一致导致的 3.9× 屏幕偏移 bug，
 *   主光晕与横向变形光束现在精确对齐天空中的太阳圆盘，且精灵尺寸按 `halfHeight` 归一化，
 *   从贴地（altitude 0.5）到全球轨道（altitude 430）视觉比例始终稳定；
 * - 新增硬科幻标志性的横向冷青/暖金变形光束（anamorphic streak）、六边形光圈散景 ghost、色散光环，
 *   并按星球边缘掠射角平滑衰减遮挡；
 * - 全部挂在相机下（`camera.add(group)`），`?freeze=1` 下无随机抖动、逐帧完全一致。
 */

interface FlareGhostSpec {
  t: number;
  size: number;
  color: string;
  opacity: number;
  kind: 'soft' | 'hex' | 'ring';
}

const GHOSTS: FlareGhostSpec[] = [
  { t: 0.28, size: 0.14, color: '#ffddb0', opacity: 0.17, kind: 'hex' },
  { t: 0.52, size: 0.09, color: '#8fd2ff', opacity: 0.14, kind: 'soft' },
  { t: 0.78, size: 0.21, color: '#ffb578', opacity: 0.10, kind: 'ring' },
  { t: 1.14, size: 0.12, color: '#a8dcff', opacity: 0.11, kind: 'hex' },
  { t: 1.42, size: 0.075, color: '#ffe8c2', opacity: 0.15, kind: 'soft' },
  { t: 1.72, size: 0.16, color: '#78bfff', opacity: 0.08, kind: 'ring' },
];

function glowTexture(inner: string, outer: string) {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) {
    const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    gradient.addColorStop(0, inner);
    gradient.addColorStop(0.32, outer);
    gradient.addColorStop(1, 'rgba(0,0,0,0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function ringTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) {
    const c = size / 2;
    const gradient = context.createRadialGradient(c, c, c * 0.45, c, c, c);
    gradient.addColorStop(0, 'rgba(0,0,0,0)');
    gradient.addColorStop(0.45, 'rgba(130,205,255,0.22)');
    gradient.addColorStop(0.68, 'rgba(255,236,198,0.48)');
    gradient.addColorStop(0.84, 'rgba(255,165,110,0.20)');
    gradient.addColorStop(1, 'rgba(0,0,0,0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, size, size);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function hexApertureTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const context = canvas.getContext('2d');
  if (context) {
    const c = size / 2;
    const r = size * 0.42;
    context.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3 + Math.PI / 6;
      const x = c + Math.cos(a) * r;
      const y = c + Math.sin(a) * r;
      if (i === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    }
    context.closePath();
    const gradient = context.createRadialGradient(c, c, r * 0.1, c, c, r);
    gradient.addColorStop(0, 'rgba(255,248,236,0.42)');
    gradient.addColorStop(0.72, 'rgba(255,235,205,0.26)');
    gradient.addColorStop(1, 'rgba(255,220,175,0.58)');
    context.fillStyle = gradient;
    context.fill();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

interface FlareElement {
  sprite: THREE.Sprite;
  t: number;
  base: number;
  /** 以视口半高（`halfHeight`）为单位的宽/高，缩放时随相机近平面自动归一化。 */
  scaleX: number;
  scaleY: number;
}

export class SunFlare {
  readonly group = new THREE.Group();
  private readonly ghosts: FlareElement[] = [];
  private readonly textures: THREE.Texture[] = [];
  private readonly sunScreen = new THREE.Vector3();
  private readonly worldSun = new THREE.Vector3();
  private readonly cameraForward = new THREE.Vector3();
  private readonly toCenter = new THREE.Vector3();
  private facing = 0;
  private readonly ray = new THREE.Ray();
  private readonly sphere = new THREE.Sphere(new THREE.Vector3(), 100);
  enabled = true;

  constructor(
    private readonly camera: THREE.PerspectiveCamera,
    /** 太阳在世界空间的方向（与主光方向一致）。 */
    private readonly sunDirection = new THREE.Vector3(-0.36, 0.5, 0.82),
  ) {
    const soft = glowTexture('rgba(255,246,230,1)', 'rgba(255,198,132,0.34)');
    const ring = ringTexture();
    const hex = hexApertureTexture();
    this.textures.push(soft, ring, hex);

    // 1. 太阳主光晕（精确落于太阳中心 t=0）。
    const core = new THREE.Sprite(new THREE.SpriteMaterial({
      map: soft, color: 0xfff3de, transparent: true, depthTest: false, depthWrite: false,
      blending: THREE.AdditiveBlending, opacity: 0.48, fog: false,
    }));
    this.group.add(core);
    this.ghosts.push({ sprite: core, t: 0, base: 0.48, scaleX: 0.68, scaleY: 0.68 });

    // 2. 硬科幻横向变形镜头光束（冷青外缘 + 暖金内束，Homeworld / DSP 经典光学质感）。
    const anamorphicOuter = new THREE.Sprite(new THREE.SpriteMaterial({
      map: soft, color: 0x7fd2ff, transparent: true, depthTest: false, depthWrite: false,
      blending: THREE.AdditiveBlending, opacity: 0.22, fog: false,
    }));
    this.group.add(anamorphicOuter);
    this.ghosts.push({ sprite: anamorphicOuter, t: 0, base: 0.22, scaleX: 2.35, scaleY: 0.048 });

    const anamorphicCore = new THREE.Sprite(new THREE.SpriteMaterial({
      map: soft, color: 0xffe9c6, transparent: true, depthTest: false, depthWrite: false,
      blending: THREE.AdditiveBlending, opacity: 0.30, fog: false,
    }));
    this.group.add(anamorphicCore);
    this.ghosts.push({ sprite: anamorphicCore, t: 0, base: 0.30, scaleX: 1.45, scaleY: 0.022 });

    // 3. 柔和四向星芒。
    for (const angle of [Math.PI / 2, Math.PI / 4, -Math.PI / 4]) {
      const mat = new THREE.SpriteMaterial({
        map: soft, color: 0xffe8c8, transparent: true, depthTest: false, depthWrite: false,
        blending: THREE.AdditiveBlending, opacity: 0.14, fog: false,
      });
      mat.rotation = angle;
      const sprite = new THREE.Sprite(mat);
      this.group.add(sprite);
      this.ghosts.push({
        sprite,
        t: 0,
        base: 0.14,
        scaleX: angle === Math.PI / 2 ? 0.95 : 0.72,
        scaleY: 0.024,
      });
    }

    // 4. 沿「太阳 → 画面中心」分布的光学鬼影与六边形光圈散景。
    for (const ghost of GHOSTS) {
      const map = ghost.kind === 'hex' ? hex : ghost.kind === 'ring' ? ring : soft;
      const material = new THREE.SpriteMaterial({
        map,
        color: ghost.color, transparent: true, depthTest: false, depthWrite: false,
        blending: THREE.AdditiveBlending, opacity: ghost.opacity, fog: false,
      });
      const sprite = new THREE.Sprite(material);
      this.group.add(sprite);
      this.ghosts.push({ sprite, t: ghost.t, base: ghost.opacity, scaleX: ghost.size, scaleY: ghost.size });
    }

    this.group.visible = false;
    this.group.renderOrder = 2000;
    camera.add(this.group);
  }

  /** 每帧（或镜头变化后）调用：把太阳精确投到深度为 `-near * 3.9` 的相机平面上。 */
  update(planetCenter: THREE.Vector3, radius: number) {
    if (!this.enabled) { this.group.visible = false; return; }
    this.worldSun.copy(this.sunDirection).normalize();
    this.camera.getWorldDirection(this.cameraForward);
    const facing = this.worldSun.dot(this.cameraForward);
    this.facing = facing;
    this.sunScreen.copy(this.camera.position).addScaledVector(this.worldSun, 1500);
    this.sunScreen.project(this.camera);
    const onScreen = facing > 0 && Math.abs(this.sunScreen.x) < 1.25 && Math.abs(this.sunScreen.y) < 1.25;

    // 星球遮挡 + 地平线掠射平滑衰减（避免太阳刚越过球面边缘时生硬跳变）。
    let occluded = false;
    let limbFade = 1;
    if (onScreen) {
      this.sphere.center.copy(planetCenter);
      this.sphere.radius = radius;
      this.ray.set(this.camera.position, this.worldSun);
      occluded = this.ray.intersectsSphere(this.sphere);
      if (!occluded) {
        const dist = this.camera.position.distanceTo(planetCenter);
        if (dist > radius) {
          this.toCenter.copy(planetCenter).sub(this.camera.position).normalize();
          const angleFromCenter = Math.acos(THREE.MathUtils.clamp(this.worldSun.dot(this.toCenter), -1, 1));
          const grazing = Math.asin(THREE.MathUtils.clamp(radius / dist, 0, 1));
          limbFade = THREE.MathUtils.smoothstep(angleFromCenter - grazing, 0.0, 0.035);
        }
      }
    }
    this.group.visible = onScreen && !occluded && limbFade > 0.005;
    if (!this.group.visible) return;

    // 与精灵实际放置平面 `z = -depth` 严格同口径求 `halfHeight / halfWidth`，消除 3.9× 屏幕偏移！
    const aspect = this.camera.aspect;
    const near = Math.max(this.camera.near, 0.001);
    const depth = near * 3.9;
    const halfHeight = Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)) * depth;
    const halfWidth = halfHeight * aspect;
    const sx = this.sunScreen.x * halfWidth;
    const sy = this.sunScreen.y * halfHeight;
    const edgeFade = 1 - THREE.MathUtils.smoothstep(Math.max(Math.abs(this.sunScreen.x), Math.abs(this.sunScreen.y)), 0.72, 1.25);
    const visibility = edgeFade * limbFade;
    for (const ghost of this.ghosts) {
      const x = sx * (1 - ghost.t);
      const y = sy * (1 - ghost.t);
      ghost.sprite.position.set(x, y, -depth);
      ghost.sprite.scale.set(ghost.scaleX * halfHeight, ghost.scaleY * halfHeight, 1);
      const material = ghost.sprite.material as THREE.SpriteMaterial;
      material.opacity = ghost.base * visibility;
    }
  }

  /** 调试探针（只读）：本帧的太阳朝向与屏幕投影。 */
  debug() {
    return {
      visible: this.group.visible,
      facing: Number(this.facing.toFixed(3)),
      screen: [Number(this.sunScreen.x.toFixed(3)), Number(this.sunScreen.y.toFixed(3))],
      inScene: this.group.parent !== null && this.camera.parent !== null,
    };
  }

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
    if (!enabled) this.group.visible = false;
  }

  dispose() {
    this.group.removeFromParent();
    for (const ghost of this.ghosts) ghost.sprite.material.dispose();
    for (const texture of this.textures) texture.dispose();
  }
}

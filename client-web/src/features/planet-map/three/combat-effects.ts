/**
 * 3D 行星战斗演出（C2 · 与 AAA `VfxLayer.combat` 协同升级版）：
 * 战斗事件总线 → HDR 能量弹头 / 星芒枪口与命中闪光 / 高清伤害飘字 /
 * 地表六边形护盾涟漪 / 瞬态爆核闪光 / 冷却余烬金属残骸。
 *
 * 保持 `specsFromCombatEvent`、`COMBAT_FX_LIMITS`、对象池复用与 `activeCount` 口径 100% 不变，
 * 同时消除旧版低模二十面体球/灰方块与 `VfxLayer.combat` 叠画产生的视觉冲突。
 */

import * as THREE from 'three';

import type { BattleEvent } from '@/engine/battle-events';
import { VFX_HDR } from './vfx/common';

// ---------- 纯逻辑：事件 → 特效指令 ----------

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface CombatPoint extends Vec3Like {
  /** 相对当前玩家的归属：own=己方，enemy=其他玩家，darkfog=黑雾。 */
  owner: 'own' | 'enemy' | 'darkfog';
  kind: 'building' | 'unit';
}

export type CombatResolve = (entityId: string | undefined | null) => CombatPoint | null;

/** 弹道/枪口配色基调：普通单位青白、防御塔黄白、黑雾炽品红。 */
export type FireTone = 'unit' | 'defense' | 'darkfog';
/** 伤害飘字配色基调：敌方受击红、己方受击橙。 */
export type HitTone = 'own_hit' | 'enemy_hit';

export const PROJECTILE_MS = 240;
export const MUZZLE_FLASH_MS = 130;
export const HIT_FLASH_MS = 170;
export const DAMAGE_FLOAT_MS = 850;
export const SHIELD_RIPPLE_MS = 460;
export const EXPLOSION_MS = 520;
export const WRECK_MS = 4200;

export type CombatEffectSpec =
  | { kind: 'projectile'; from: Vec3Like; to: Vec3Like; tone: FireTone; durationMs: number }
  | { kind: 'muzzle'; at: Vec3Like; tone: FireTone; durationMs: number }
  | { kind: 'hit_flash'; at: Vec3Like; durationMs: number }
  | { kind: 'damage_float'; at: Vec3Like; targetId: string; amount: number; tone: HitTone; durationMs: number }
  | { kind: 'shield_ripple'; at: Vec3Like; durationMs: number }
  | { kind: 'explosion'; at: Vec3Like; scale: number; durationMs: number }
  | { kind: 'wreck'; at: Vec3Like; scale: number; durationMs: number };

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 与 2D（planet-effects）一致的防御塔判定：attacker_type 显式声明或节点为建筑。 */
const DEFENSE_ATTACKER_TYPES: ReadonlySet<string> = new Set([
  'turret',
  'defense',
  'defense_tower',
]);

/**
 * damage_applied → 弹道 + 枪口火光 + 命中闪光 + 伤害飘字（+护盾波纹）；
 * entity_destroyed → 爆炸 + 残骸。目标解析不到（不在当前渲染集合）时不演出。
 */
export function specsFromCombatEvent(
  event: BattleEvent,
  resolve: CombatResolve,
): CombatEffectSpec[] {
  const { payload } = event;

  if (event.type === 'damage_applied') {
    const targetId = asString(payload.target_id);
    const target = resolve(targetId);
    if (!target || !targetId) {
      return [];
    }
    const specs: CombatEffectSpec[] = [];
    const attackerType = asString(payload.attacker_type);
    const attacker = resolve(asString(payload.attacker_id));
    if (attacker) {
      const tone: FireTone = attacker.owner === 'darkfog'
        ? 'darkfog'
        : ((attackerType !== undefined && DEFENSE_ATTACKER_TYPES.has(attackerType)) || attacker.kind === 'building'
          ? 'defense'
          : 'unit');
      specs.push({ kind: 'projectile', from: attacker, to: target, tone, durationMs: PROJECTILE_MS });
      specs.push({ kind: 'muzzle', at: attacker, tone, durationMs: MUZZLE_FLASH_MS });
    }
    specs.push({ kind: 'hit_flash', at: target, durationMs: HIT_FLASH_MS });
    const damage = asNumber(payload.damage);
    if (damage !== undefined && damage > 0) {
      specs.push({
        kind: 'damage_float',
        at: target,
        targetId,
        amount: damage,
        tone: target.owner === 'own' ? 'own_hit' : 'enemy_hit',
        durationMs: DAMAGE_FLOAT_MS,
      });
    }
    const shieldAbsorbed = asNumber(payload.shield_absorbed) ?? 0;
    if (shieldAbsorbed > 0) {
      specs.push({ kind: 'shield_ripple', at: target, durationMs: SHIELD_RIPPLE_MS });
    }
    return specs;
  }

  if (event.type === 'entity_destroyed') {
    const entityType = asString(payload.entity_type);
    if (entityType !== 'unit' && entityType !== 'building' && entityType !== 'enemy_force' && entityType !== 'combat_squad') {
      return [];
    }
    const target = resolve(asString(payload.entity_id) ?? asString(payload.target_id));
    if (!target) {
      return [];
    }
    const scale = target.kind === 'building' ? 1.6 : 1;
    return [
      { kind: 'explosion', at: target, scale, durationMs: EXPLOSION_MS },
      { kind: 'wreck', at: target, scale, durationMs: WRECK_MS },
    ];
  }

  return [];
}

// ---------- Three.js 对象池与逐帧推进 ----------

/** 同类特效并发上限：超限时丢弃新增（飘字超限顶掉最旧，保证最新伤害可见）。 */
export const COMBAT_FX_LIMITS = {
  projectiles: 64,
  flashes: 64,
  damageFloats: 24,
  ripples: 24,
  explosions: 16,
  wrecks: 24,
} as const;

/** 同一目标在此毫秒窗口内连续受击时合并为一个飘字并累加数值。 */
export const DAMAGE_MERGE_MS = 280;

export const FIRE_TONE_COLORS: Record<FireTone, number> = {
  unit: 0x5ef0ff,
  defense: 0xffd170,
  darkfog: 0xff3676,
};

export const HIT_TONE_COLORS: Record<HitTone, string> = {
  own_hit: '#ffb84d',
  enemy_hit: '#ff6666',
};

/** 伤害飘字字体：Orbitron 只含拉丁字形，数字与负号全在其中；中文兜底系统字体。 */
const DAMAGE_FONT_STACK = '"Orbitron", "PingFang SC", "Microsoft YaHei", sans-serif';

interface Timed {
  elapsed: number;
  duration: number;
}

interface ProjectileFx extends Timed {
  mesh: THREE.Mesh;
  from: THREE.Vector3;
  mid: THREE.Vector3;
  to: THREE.Vector3;
}

interface FlashFx extends Timed {
  sprite: THREE.Sprite;
  baseScale: number;
}

interface DamageFloatFx extends Timed {
  sprite: THREE.Sprite;
  canvas: HTMLCanvasElement;
  texture: THREE.CanvasTexture;
  targetId: string;
  amount: number;
  tone: HitTone;
  base: THREE.Vector3;
  width: number;
  rise: number;
}

interface RippleFx extends Timed {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  baseScale: number;
}

interface ExplosionFx extends Timed {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  flash: THREE.Sprite;
  baseScale: number;
}

interface WreckFx extends Timed {
  group: THREE.Group;
  materials: THREE.MeshStandardMaterial[];
  normal: THREE.Vector3;
  sink: number;
}

/** 128×128 四角星芒闪光贴图（替代旧版糊状圆点，提供锋利枪口/命中高光）。 */
function makeFlashTexture(): THREE.Texture {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext('2d');
  if (context && typeof context.createRadialGradient === 'function') {
    const c = size / 2;
    const core = context.createRadialGradient(c, c, 1, c, c, c * 0.48);
    core.addColorStop(0, 'rgba(255,255,255,1)');
    core.addColorStop(0.28, 'rgba(255,250,235,0.85)');
    core.addColorStop(0.65, 'rgba(255,235,200,0.22)');
    core.addColorStop(1, 'rgba(255,220,180,0)');
    context.fillStyle = core;
    context.fillRect(0, 0, size, size);

    // 十字锐利衍射星芒。
    for (const angle of [0, Math.PI / 2, Math.PI / 4, -Math.PI / 4]) {
      const main = angle === 0 || angle === Math.PI / 2;
      const len = main ? c * 0.94 : c * 0.56;
      const halfW = main ? 4.5 : 2.6;
      context.save();
      context.translate(c, c);
      context.rotate(angle);
      if (typeof context.createLinearGradient === "function") {
        const ray = context.createLinearGradient(-len, 0, len, 0);
        ray.addColorStop(0, "rgba(255,255,255,0)");
        ray.addColorStop(0.5, main ? "rgba(255,255,255,0.92)" : "rgba(255,255,255,0.52)");
        ray.addColorStop(1, "rgba(255,255,255,0)");
        context.fillStyle = ray;
      } else {
        context.fillStyle = main ? "rgba(255,255,255,0.8)" : "rgba(255,255,255,0.45)";
      }
      context.beginPath();
      context.moveTo(-len, 0);
      context.lineTo(0, -halfW);
      context.lineTo(len, 0);
      context.lineTo(0, halfW);
      context.closePath();
      context.fill();
      context.restore();
    }
  }
  return new THREE.CanvasTexture(canvas);
}

/** 256×96 高清伤害飘字（Orbitron 粗体 + 暗描边 + 轻辉光阴影）。 */
function drawDamageText(canvas: HTMLCanvasElement, text: string, tone: HitTone): void {
  const context = canvas.getContext('2d');
  if (!context || typeof context.strokeText !== 'function') return;
  const cx = canvas.width / 2;
  const cy = canvas.height / 2;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.font = `700 54px ${DAMAGE_FONT_STACK}`;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.save();
  context.shadowColor = HIT_TONE_COLORS[tone];
  context.shadowBlur = 10;
  context.strokeStyle = 'rgba(4,9,16,0.94)';
  context.lineWidth = 11;
  context.lineJoin = 'round';
  context.strokeText(text, cx, cy);
  context.shadowBlur = 0;
  context.fillStyle = HIT_TONE_COLORS[tone];
  context.fillText(text, cx, cy);
  context.restore();
}

/** HDR 等离子弹头着色器（前尖炽白 + 尾部饱和能量色，沿速度方向拉伸）。 */
function makeBoltMaterial(tone: FireTone): THREE.ShaderMaterial {
  const color = new THREE.Color(FIRE_TONE_COLORS[tone]);
  const gain = tone === 'defense' ? VFX_HDR.weapon : VFX_HDR.weapon * VFX_HDR.coolBoost;
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
    uniforms: {
      uColor: { value: color },
      uGain: { value: gain },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormal;
      varying vec3 vView;
      varying float vAlong;
      void main() {
        vAlong = clamp(position.z * 0.5 + 0.5, 0.0, 1.0);
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vView = -mv.xyz;
        vNormal = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor;
      uniform float uGain;
      varying vec3 vNormal;
      varying vec3 vView;
      varying float vAlong;
      void main() {
        float core = pow(max(0.0, abs(dot(normalize(vNormal), normalize(vView)))), 0.7);
        float tip = smoothstep(0.0, 0.78, vAlong);
        vec3 col = mix(uColor, vec3(1.0, 0.99, 0.96), clamp(core * 0.65 + tip * 0.35, 0.0, 1.0));
        gl_FragColor = vec4(col * uGain * (0.45 + tip * 0.65), clamp(0.45 + tip * 0.55, 0.0, 1.0));
      }
    `,
  });
}

/** 贴地护盾波纹着色器（与 `CombatVfx` 3D 球形护盾分层互补，呈锐利六边形能量冲击圈）。 */
function makeRippleMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
    toneMapped: false,
    uniforms: {
      uColor: { value: new THREE.Color(0x5ae8ff) },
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
        float r = length(vPos) * 2.0;
        float a = atan(vPos.y, vPos.x);
        float seg = 0.72 + 0.28 * smoothstep(-0.2, 0.6, cos(a * 6.0));
        float ring = exp(-pow((r - 0.92) * 18.0, 2.0)) + exp(-pow((r - 0.74) * 20.0, 2.0)) * 0.45;
        float fade = (1.0 - uProgress) * (1.0 - uProgress);
        float energy = ring * seg * fade;
        if (energy <= 0.004) discard;
        vec3 col = mix(uColor, vec3(0.95, 0.99, 1.0), ring * 0.55);
        gl_FragColor = vec4(col * uGain * energy * 0.75, clamp(energy, 0.0, 1.0));
      }
    `,
  });
}

/** 爆炸瞬态内闪核着色器（前 28% 快速炽闪后透明，绝不再用不透明橙球遮挡粒子火球）。 */
function makeExplosionCoreMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    toneMapped: false,
    uniforms: {
      uProgress: { value: 0 },
      uGain: { value: VFX_HDR.weapon },
    },
    vertexShader: /* glsl */ `
      varying vec3 vNormal;
      varying vec3 vView;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vView = -mv.xyz;
        vNormal = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uProgress;
      uniform float uGain;
      varying vec3 vNormal;
      varying vec3 vView;
      void main() {
        float fade = pow(max(0.0, 1.0 - uProgress * 2.3), 1.8);
        if (fade <= 0.003) discard;
        float ndv = abs(dot(normalize(vNormal), normalize(vView)));
        float core = pow(ndv, 1.8);
        vec3 col = mix(vec3(1.0, 0.48, 0.12), vec3(1.0, 0.97, 0.85), core);
        gl_FragColor = vec4(col * uGain * core * fade * 0.65, core * fade);
      }
    `,
  });
}

/** 推进一组定时特效：到期的交给 release 回收，返回存活列表。 */
function advance<T extends Timed>(list: T[], dt: number, release: (fx: T) => void, step: (fx: T, t: number) => void): T[] {
  return list.filter((fx) => {
    fx.elapsed += dt;
    const t = Math.min(fx.elapsed / fx.duration, 1);
    if (t >= 1) {
      release(fx);
      return false;
    }
    step(fx, t);
    return true;
  });
}

/**
 * 战斗特效池：spawn 即加入 parent（world 组），生命周期结束移出并回到自由表。
 */
export class CombatEffects {
  private projectiles: ProjectileFx[] = [];
  private readonly freeProjectiles: ProjectileFx[] = [];
  private flashes: FlashFx[] = [];
  private readonly freeFlashes: FlashFx[] = [];
  private floats: DamageFloatFx[] = [];
  private readonly freeFloats: DamageFloatFx[] = [];
  private ripples: RippleFx[] = [];
  private readonly freeRipples: RippleFx[] = [];
  private explosions: ExplosionFx[] = [];
  private readonly freeExplosions: ExplosionFx[] = [];
  private wrecks: WreckFx[] = [];
  private readonly freeWrecks: WreckFx[] = [];
  // 沿 +Z 拉伸的锐利等离子弹头几何（替代旧版圆球）。
  private readonly projectileGeometry = (() => {
    const geom = new THREE.OctahedronGeometry(0.32, 0);
    geom.scale(0.55, 0.55, 2.8);
    return geom;
  })();
  private readonly explosionGeometry = new THREE.SphereGeometry(0.42, 16, 12);
  private readonly rippleGeometry = new THREE.RingGeometry(0.28, 0.5, 48);
  // 尖角装甲残骸块（替代旧版规整正方体）。
  private readonly wreckGeometry = new THREE.OctahedronGeometry(0.55, 0);
  private readonly flashTexture = makeFlashTexture();
  private readonly projectileMaterials = new Map<FireTone, THREE.ShaderMaterial>();
  private readonly scratchTangent = new THREE.Vector3();

  constructor(
    private readonly parent: THREE.Group,
    /** 场景 tileScale（特效尺寸基准，随行星面尺寸变化）。 */
    private readonly scaleHint: () => number,
  ) {}

  private projectileMaterial(tone: FireTone): THREE.ShaderMaterial {
    let material = this.projectileMaterials.get(tone);
    if (!material) {
      material = makeBoltMaterial(tone);
      this.projectileMaterials.set(tone, material);
    }
    return material;
  }

  spawnSpecs(specs: CombatEffectSpec[]): void {
    for (const spec of specs) {
      switch (spec.kind) {
        case 'projectile':
          this.spawnProjectile(spec);
          break;
        case 'muzzle':
          this.spawnFlash(spec.at, FIRE_TONE_COLORS[spec.tone], 0.36, spec.durationMs, 0.42);
          break;
        case 'hit_flash':
          this.spawnFlash(spec.at, 0xfff4d8, 0.46, spec.durationMs, 0.65);
          break;
        case 'damage_float':
          this.spawnDamageFloat(spec);
          break;
        case 'shield_ripple':
          this.spawnRipple(spec);
          break;
        case 'explosion':
          this.spawnExplosion(spec);
          break;
        case 'wreck':
          this.spawnWreck(spec);
          break;
      }
    }
  }

  private surfacePoint(point: Vec3Like, liftTiles: number, out: THREE.Vector3): THREE.Vector3 {
    out.set(point.x, point.y, point.z);
    const length = out.length() || 1;
    return out.multiplyScalar((length + this.scaleHint() * liftTiles) / length);
  }

  private spawnProjectile(spec: Extract<CombatEffectSpec, { kind: 'projectile' }>): void {
    if (this.projectiles.length >= COMBAT_FX_LIMITS.projectiles) return;
    const fx = this.freeProjectiles.pop() ?? {
      mesh: new THREE.Mesh(this.projectileGeometry, this.projectileMaterial(spec.tone)),
      from: new THREE.Vector3(),
      mid: new THREE.Vector3(),
      to: new THREE.Vector3(),
      elapsed: 0,
      duration: spec.durationMs,
    };
    fx.mesh.material = this.projectileMaterial(spec.tone);
    this.surfacePoint(spec.from, 0.28, fx.from);
    this.surfacePoint(spec.to, 0.28, fx.to);
    fx.mid.copy(fx.from).add(fx.to).multiplyScalar(0.5);
    const arcLift = Math.min(fx.from.distanceTo(fx.to) * 0.14, this.scaleHint() * 0.9);
    fx.mid.normalize().multiplyScalar(fx.from.length() + arcLift);
    fx.elapsed = 0;
    fx.duration = spec.durationMs;
    fx.mesh.position.copy(fx.from);
    fx.mesh.lookAt(fx.mid);
    fx.mesh.scale.setScalar(this.scaleHint() * 0.24);
    fx.mesh.renderOrder = 15;
    this.parent.add(fx.mesh);
    this.projectiles.push(fx);
  }

  private spawnFlash(at: Vec3Like, color: number, liftTiles: number, durationMs: number, scaleTiles: number): void {
    if (this.flashes.length >= COMBAT_FX_LIMITS.flashes) return;
    const fx = this.freeFlashes.pop() ?? {
      sprite: new THREE.Sprite(new THREE.SpriteMaterial({
        map: this.flashTexture,
        color,
        blending: THREE.AdditiveBlending,
        fog: false,
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      })),
      baseScale: 1,
      elapsed: 0,
      duration: durationMs,
    };
    const material = fx.sprite.material as THREE.SpriteMaterial;
    material.color.setHex(color).multiplyScalar(2.4);
    material.opacity = 1;
    fx.baseScale = this.scaleHint() * scaleTiles;
    fx.elapsed = 0;
    fx.duration = durationMs;
    this.surfacePoint(at, liftTiles, fx.sprite.position);
    fx.sprite.scale.setScalar(fx.baseScale);
    fx.sprite.renderOrder = 16;
    this.parent.add(fx.sprite);
    this.flashes.push(fx);
  }

  private spawnDamageFloat(spec: Extract<CombatEffectSpec, { kind: 'damage_float' }>): void {
    const merged = this.floats.find((fx) => fx.targetId === spec.targetId && fx.tone === spec.tone && fx.elapsed < DAMAGE_MERGE_MS);
    if (merged) {
      merged.amount += spec.amount;
      merged.elapsed = 0;
      merged.sprite.position.copy(merged.base);
      drawDamageText(merged.canvas, `-${merged.amount}`, merged.tone);
      merged.texture.needsUpdate = true;
      return;
    }
    if (this.floats.length >= COMBAT_FX_LIMITS.damageFloats) {
      const oldest = this.floats.shift()!;
      this.releaseFloat(oldest);
    }
    let fx = this.freeFloats.pop();
    if (!fx) {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 96;
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      fx = {
        sprite: new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false, toneMapped: false })),
        canvas,
        texture,
        targetId: '',
        amount: 0,
        tone: spec.tone,
        base: new THREE.Vector3(),
        width: 1,
        rise: 0,
        elapsed: 0,
        duration: spec.durationMs,
      };
    }
    fx.targetId = spec.targetId;
    fx.amount = spec.amount;
    fx.tone = spec.tone;
    fx.elapsed = 0;
    fx.duration = spec.durationMs;
    fx.width = this.scaleHint() * 1.15;
    fx.rise = this.scaleHint() * 0.92;
    drawDamageText(fx.canvas, `-${fx.amount}`, fx.tone);
    fx.texture.needsUpdate = true;
    this.surfacePoint(spec.at, 0.8, fx.base);
    fx.sprite.position.copy(fx.base);
    fx.sprite.scale.set(fx.width, fx.width * 0.375, 1);
    fx.sprite.renderOrder = 25;
    (fx.sprite.material as THREE.SpriteMaterial).opacity = 1;
    this.parent.add(fx.sprite);
    this.floats.push(fx);
  }

  private releaseFloat(fx: DamageFloatFx): void {
    fx.sprite.removeFromParent();
    this.freeFloats.push(fx);
  }

  private spawnRipple(spec: Extract<CombatEffectSpec, { kind: 'shield_ripple' }>): void {
    if (this.ripples.length >= COMBAT_FX_LIMITS.ripples) return;
    let fx = this.freeRipples.pop();
    if (!fx) {
      const material = makeRippleMaterial();
      fx = {
        mesh: new THREE.Mesh(this.rippleGeometry, material),
        material,
        baseScale: 1,
        elapsed: 0,
        duration: spec.durationMs,
      };
    }
    const normal = new THREE.Vector3(spec.at.x, spec.at.y, spec.at.z).normalize();
    this.surfacePoint(spec.at, 0.14, fx.mesh.position);
    fx.mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal);
    fx.baseScale = this.scaleHint() * 1.75;
    fx.elapsed = 0;
    fx.duration = spec.durationMs;
    fx.material.uniforms.uProgress.value = 0;
    fx.mesh.scale.setScalar(fx.baseScale * 0.3);
    fx.mesh.renderOrder = 13;
    this.parent.add(fx.mesh);
    this.ripples.push(fx);
  }

  private spawnExplosion(spec: Extract<CombatEffectSpec, { kind: 'explosion' }>): void {
    if (this.explosions.length >= COMBAT_FX_LIMITS.explosions) return;
    let fx = this.freeExplosions.pop();
    if (!fx) {
      const material = makeExplosionCoreMaterial();
      fx = {
        mesh: new THREE.Mesh(this.explosionGeometry, material),
        material,
        flash: new THREE.Sprite(new THREE.SpriteMaterial({
          map: this.flashTexture,
          color: new THREE.Color(0xfff4cf).multiplyScalar(3.2),
          blending: THREE.AdditiveBlending,
          fog: false,
          transparent: true,
          depthWrite: false,
          toneMapped: false,
        })),
        baseScale: 1,
        elapsed: 0,
        duration: spec.durationMs,
      };
    }
    fx.baseScale = this.scaleHint() * spec.scale;
    fx.elapsed = 0;
    fx.duration = spec.durationMs;
    this.surfacePoint(spec.at, 0.25, fx.mesh.position);
    fx.mesh.scale.setScalar(fx.baseScale * 0.3);
    fx.material.uniforms.uProgress.value = 0;
    fx.mesh.renderOrder = 15;
    fx.flash.position.copy(fx.mesh.position);
    fx.flash.scale.setScalar(fx.baseScale * 1.45);
    fx.flash.renderOrder = 17;
    (fx.flash.material as THREE.SpriteMaterial).opacity = 1;
    this.parent.add(fx.mesh, fx.flash);
    this.explosions.push(fx);
  }

  private spawnWreck(spec: Extract<CombatEffectSpec, { kind: 'wreck' }>): void {
    if (this.wrecks.length >= COMBAT_FX_LIMITS.wrecks) return;
    let fx = this.freeWrecks.pop();
    if (!fx) {
      const group = new THREE.Group();
      const materials: THREE.MeshStandardMaterial[] = [];
      for (let i = 0; i < 4; i += 1) {
        const material = new THREE.MeshStandardMaterial({
          color: i === 0 ? 0x22262c : 0x2d323a,
          emissive: 0xff4612,
          emissiveIntensity: i < 2 ? 2.1 : 0.9,
          roughness: 0.78,
          metalness: 0.45,
          flatShading: true,
          transparent: true,
        });
        materials.push(material);
        group.add(new THREE.Mesh(this.wreckGeometry, material));
      }
      fx = { group, materials, normal: new THREE.Vector3(), sink: 0, elapsed: 0, duration: spec.durationMs };
    }
    fx.normal.set(spec.at.x, spec.at.y, spec.at.z).normalize();
    this.surfacePoint(spec.at, 0.1, fx.group.position);
    fx.group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), fx.normal);
    const size = this.scaleHint() * 0.42 * spec.scale;
    fx.group.children.forEach((debris, i) => {
      const angle = i * 1.57 + 0.35;
      const dist = i === 0 ? 0 : size * (0.36 + (i % 2) * 0.24);
      debris.scale.set(
        size * (0.55 + (i % 2) * 0.35),
        size * (0.24 + (i === 0 ? 0.16 : 0)),
        size * (0.4 + ((i + 1) % 2) * 0.35),
      );
      debris.position.set(Math.cos(angle) * dist, size * 0.12, Math.sin(angle) * dist);
      debris.rotation.set((i % 2) * 0.38, i * 1.45, ((i + 1) % 2) * 0.42);
    });
    fx.materials.forEach((material, i) => {
      material.opacity = 1;
      material.emissiveIntensity = i < 2 ? 2.1 : 0.9;
    });
    fx.sink = this.scaleHint() * 0.26;
    fx.elapsed = 0;
    fx.duration = spec.durationMs;
    this.parent.add(fx.group);
    this.wrecks.push(fx);
  }

  /** 逐帧推进（dtMs 毫秒）；完成的特效移除并回到自由表。 */
  update(dtMs: number): void {
    const dt = Math.max(dtMs, 0);

    this.projectiles = advance(this.projectiles, dt, (fx) => {
      fx.mesh.removeFromParent();
      this.freeProjectiles.push(fx);
    }, (fx, t) => {
      // 二次贝塞尔：from → mid → to，同时对齐切线方向。
      const u = 1 - t;
      const a = u * u;
      const b = 2 * u * t;
      const c = t * t;
      fx.mesh.position.set(
        a * fx.from.x + b * fx.mid.x + c * fx.to.x,
        a * fx.from.y + b * fx.mid.y + c * fx.to.y,
        a * fx.from.z + b * fx.mid.z + c * fx.to.z,
      );
      // 贝塞尔一阶导数（切线方向）
      this.scratchTangent.set(
        2 * u * (fx.mid.x - fx.from.x) + 2 * t * (fx.to.x - fx.mid.x),
        2 * u * (fx.mid.y - fx.from.y) + 2 * t * (fx.to.y - fx.mid.y),
        2 * u * (fx.mid.z - fx.from.z) + 2 * t * (fx.to.z - fx.mid.z),
      );
      if (this.scratchTangent.lengthSq() > 1e-8) {
        fx.mesh.lookAt(
          fx.mesh.position.x + this.scratchTangent.x,
          fx.mesh.position.y + this.scratchTangent.y,
          fx.mesh.position.z + this.scratchTangent.z,
        );
      }
    });

    this.flashes = advance(this.flashes, dt, (fx) => {
      fx.sprite.removeFromParent();
      this.freeFlashes.push(fx);
    }, (fx, t) => {
      const pop = 0.55 + 0.85 * Math.sin(t * Math.PI);
      fx.sprite.scale.setScalar(fx.baseScale * pop);
      (fx.sprite.material as THREE.SpriteMaterial).opacity = (1 - t) * (1 - t);
    });

    this.floats = advance(this.floats, dt, (fx) => this.releaseFloat(fx), (fx, t) => {
      const pop = t < 0.14 ? 1 + (0.14 - t) * 2.2 : 1;
      fx.sprite.scale.set(fx.width * pop, fx.width * 0.375 * pop, 1);
      const length = fx.base.length() || 1;
      const easeRise = 1 - (1 - t) * (1 - t);
      fx.sprite.position.copy(fx.base).multiplyScalar((length + fx.rise * easeRise) / length);
      (fx.sprite.material as THREE.SpriteMaterial).opacity = t < 0.6 ? 1 : 1 - (t - 0.6) / 0.4;
    });

    this.ripples = advance(this.ripples, dt, (fx) => {
      fx.mesh.removeFromParent();
      this.freeRipples.push(fx);
    }, (fx, t) => {
      const ease = 1 - (1 - t) * (1 - t);
      fx.mesh.scale.setScalar(fx.baseScale * (0.35 + ease * 1.15));
      fx.material.uniforms.uProgress.value = t;
    });

    this.explosions = advance(this.explosions, dt, (fx) => {
      fx.mesh.removeFromParent();
      fx.flash.removeFromParent();
      this.freeExplosions.push(fx);
    }, (fx, t) => {
      const grow = 1 - (1 - t) * (1 - t);
      fx.mesh.scale.setScalar(fx.baseScale * (0.35 + grow * 0.95));
      fx.material.uniforms.uProgress.value = t;
      fx.flash.scale.setScalar(fx.baseScale * (1.45 + grow * 0.85));
      (fx.flash.material as THREE.SpriteMaterial).opacity = Math.max(0, 1 - t * 2.6) ** 1.4;
    });

    this.wrecks = advance(this.wrecks, dt, (fx) => {
      fx.group.removeFromParent();
      this.freeWrecks.push(fx);
    }, (fx, t) => {
      // 前 55% 寿命内炽红残骸余热自然冷却，后 35% 沉降淡出。
      const cool = Math.max(0, 1 - t / 0.55) ** 1.6;
      const fade = t < 0.65 ? 1 : 1 - (t - 0.65) / 0.35;
      fx.materials.forEach((material, i) => {
        material.opacity = fade;
        material.emissiveIntensity = (i < 2 ? 2.1 : 0.9) * cool;
      });
      if (t > 0.65) {
        const sinkStep = (dt / (fx.duration * 0.35)) * fx.sink;
        fx.group.position.addScaledVector(fx.normal, -sinkStep);
      }
    });
  }

  /** 当前活跃特效总数（用于测试与调试面板）。 */
  get activeCount(): number {
    return this.projectiles.length + this.flashes.length + this.floats.length
      + this.ripples.length + this.explosions.length + this.wrecks.length;
  }

  /** 按类别统计活跃数（验证上限与回收用）。 */
  counts() {
    return {
      projectiles: this.projectiles.length,
      flashes: this.flashes.length,
      damageFloats: this.floats.length,
      ripples: this.ripples.length,
      explosions: this.explosions.length,
      wrecks: this.wrecks.length,
    };
  }

  /** 当前活跃的伤害飘字快照（单测验证合并累加用）。 */
  damageFloats(): Array<{ targetId: string; amount: number; tone: HitTone }> {
    return this.floats.map((fx) => ({ targetId: fx.targetId, amount: fx.amount, tone: fx.tone }));
  }

  dispose(): void {
    for (const fx of [...this.projectiles, ...this.freeProjectiles]) fx.mesh.removeFromParent();
    for (const fx of [...this.flashes, ...this.freeFlashes]) {
      fx.sprite.removeFromParent();
      (fx.sprite.material as THREE.SpriteMaterial).dispose();
    }
    for (const fx of [...this.floats, ...this.freeFloats]) {
      fx.sprite.removeFromParent();
      fx.texture.dispose();
      (fx.sprite.material as THREE.SpriteMaterial).dispose();
    }
    for (const fx of [...this.ripples, ...this.freeRipples]) {
      fx.mesh.removeFromParent();
      fx.material.dispose();
    }
    for (const fx of [...this.explosions, ...this.freeExplosions]) {
      fx.mesh.removeFromParent();
      fx.flash.removeFromParent();
      fx.material.dispose();
      (fx.flash.material as THREE.SpriteMaterial).dispose();
    }
    for (const fx of [...this.wrecks, ...this.freeWrecks]) {
      fx.group.removeFromParent();
      fx.materials.forEach((material) => material.dispose());
    }
    this.projectiles = []; this.freeProjectiles.length = 0;
    this.flashes = []; this.freeFlashes.length = 0;
    this.floats = []; this.freeFloats.length = 0;
    this.ripples = []; this.freeRipples.length = 0;
    this.explosions = []; this.freeExplosions.length = 0;
    this.wrecks = []; this.freeWrecks.length = 0;
    this.projectileMaterials.forEach((material) => material.dispose());
    this.projectileMaterials.clear();
    this.projectileGeometry.dispose();
    this.explosionGeometry.dispose();
    this.rippleGeometry.dispose();
    this.wreckGeometry.dispose();
    this.flashTexture.dispose();
  }
}

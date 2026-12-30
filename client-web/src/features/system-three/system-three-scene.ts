import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { IndustrialModels } from '../planet-map/three/industrial-models';
import { EASING } from '../planet-map/three/camera-motion';
import { EMISSIVE_TIERS, LIGHTING_CALIBRATION } from '../planet-map/three/palette';
import {
  isSoftwareWebGLRenderer,
  readPlanetRenderQuality,
  renderQualitySettings,
  subscribePlanetRenderQuality,
  type PlanetRenderQuality,
} from '../planet-map/three/render-quality';
import {
  isCanvasWheelEligible,
  normalizeWheelDeltaY,
  ScaleBoundaryCharger,
  type ScaleTransitionDirection,
} from '../universe/scale-transition';
import {
  displayOrbitRadius,
  dysonPoint,
  layoutPlanets,
  orbitPoint,
  publicFleets,
  resolvedDysonFrames,
  stablePhase,
  visibleDysonLayers,
  type OrbitalPlanet,
  type SystemThreeData,
} from './model';
export type { SystemThreeData } from './model';

export interface SystemHoverTarget {
  kind: 'planet' | 'fleet';
  id: string;
}

export interface SystemScaleChargeHint {
  progress: number;
  direction: ScaleTransitionDirection;
  planetId?: string;
}

export interface SystemThreeCallbacks {
  onSelectPlanet(id: string): void;
  onSelectFleet(id: string): void;
  /** 双击或持续放大钻入行星进入地表视图（可选）。 */
  onEnterPlanet?(id: string, source?: 'dblclick' | 'wheel'): void;
  /** 持续缩小越过外缘边界切回银河视图（可选）。 */
  onExitToGalaxy?(): void;
  /** 滚轮越界蓄力进度变化（用于轻量化 HUD 提示）。 */
  onScaleChargeChange?(hint: SystemScaleChargeHint | null): void;
  /** 悬停星体/舰队变化通知（可选）。 */
  onHoverChange?(target: SystemHoverTarget | null): void;
}

export interface SystemCameraPose {
  cameraPos: THREE.Vector3;
  target: THREE.Vector3;
}

/** 恒星系平滑飞行的默认时长（ms）。 */
export const SYSTEM_FLY_TO_DURATION_MS = 560;

/** 聚焦单颗行星的目标相机姿态（同步与平滑共用同一真源）。 */
export function computePlanetFocusPose(planet: Pick<OrbitalPlanet, 'position' | 'radius'>): SystemCameraPose {
  return {
    target: planet.position.clone(),
    cameraPos: planet.position.clone().add(new THREE.Vector3(0, planet.radius * 4.5, planet.radius * 7)),
  };
}

/** 全系总览的目标相机姿态（同步与平滑共用同一真源）。 */
export function computeSystemOverviewPose(extent: number): SystemCameraPose {
  const safeExtent = Math.max(10, Number.isFinite(extent) ? extent : 35);
  return {
    target: new THREE.Vector3(0, 0, 0),
    cameraPos: new THREE.Vector3(safeExtent * 0.4, safeExtent * 1.3, safeExtent * 2),
  };
}

/**
 * 恒星系 3D 平滑镜头飞行（纯状态机，可单测）：
 * 沿 `easeInOutCubic` 同时插值 `camera.position` 与 `controls.target`，
 * 长距离跨星系飞行时在 +Y 方向施加柔和抛物弧抬升，避免直穿中央恒星。
 */
export class SystemCameraFlyTo {
  private from: SystemCameraPose | null = null;
  private to: SystemCameraPose | null = null;
  private startMs = 0;
  private durationMs = SYSTEM_FLY_TO_DURATION_MS;
  private arcLift = 0;

  get active(): boolean {
    return this.from !== null && this.to !== null;
  }

  start(from: SystemCameraPose, to: SystemCameraPose, nowMs: number, durationMs = SYSTEM_FLY_TO_DURATION_MS): void {
    const travel = from.cameraPos.distanceTo(to.cameraPos) + from.target.distanceTo(to.target);
    if (travel < 1e-4 || durationMs <= 0) {
      this.from = null;
      this.to = null;
      return;
    }
    this.from = { cameraPos: from.cameraPos.clone(), target: from.target.clone() };
    this.to = { cameraPos: to.cameraPos.clone(), target: to.target.clone() };
    this.startMs = nowMs;
    this.durationMs = durationMs;
    const dist = from.cameraPos.distanceTo(to.cameraPos);
    this.arcLift = dist > 6 ? Math.min(12, dist * 0.14) : 0;
  }

  cancel(): void {
    this.from = null;
    this.to = null;
  }

  sample(nowMs: number, outCameraPos: THREE.Vector3, outTarget: THREE.Vector3): boolean {
    if (!this.from || !this.to) return false;
    const raw = Math.min(1, Math.max(0, (nowMs - this.startMs) / this.durationMs));
    const eased = EASING.inOutCubic(raw);
    outCameraPos.lerpVectors(this.from.cameraPos, this.to.cameraPos, eased);
    if (this.arcLift > 0 && raw < 1) {
      outCameraPos.y += Math.sin(Math.PI * eased) * this.arcLift;
    }
    outTarget.lerpVectors(this.from.target, this.to.target, eased);
    if (raw >= 1) {
      outCameraPos.copy(this.to.cameraPos);
      outTarget.copy(this.to.target);
      this.from = null;
      this.to = null;
    }
    return true;
  }
}

export type SystemOrbitShortcutAction =
  | { kind: 'focus-planet'; index: number }
  | { kind: 'reset-view' }
  | { kind: 'deselect' }
  | { kind: 'enter-selected' };

/**
 * 恒星系视图键盘快捷键纯解析器（可单测）：
 * - `1–9`：聚焦第 1–9 颗已发现行星；
 * - `Space` / `R`：平滑复位全系视角；
 * - `Escape`：取消当前星体/舰队选中；
 * - `Enter`：进入当前选中的行星。
 * 忽略输入框及带 Ctrl/Meta/Alt 修饰的组合键；焦点位于按钮/链接时不抢 Space/Enter。
 */
export function resolveSystemOrbitShortcut(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'target'>,
  context: { planetCount: number; hasSelectedPlanet: boolean; hasSelection: boolean },
): SystemOrbitShortcutAction | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const target = event.target as HTMLElement | null;
  if (target) {
    const tag = target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
      return null;
    }
  }
  const onInteractiveControl = Boolean(target && (target.tagName === 'BUTTON' || target.tagName === 'A'));
  if (event.key === 'Escape') {
    return context.hasSelection ? { kind: 'deselect' } : null;
  }
  if (event.key === 'Enter') {
    if (onInteractiveControl || !context.hasSelectedPlanet) return null;
    return { kind: 'enter-selected' };
  }
  if (event.key === ' ' || event.code === 'Space') {
    if (onInteractiveControl) return null;
    return { kind: 'reset-view' };
  }
  if (event.key === 'r' || event.key === 'R') {
    return { kind: 'reset-view' };
  }
  if (event.key >= '1' && event.key <= '9') {
    const index = Number(event.key) - 1;
    if (index < context.planetCount) {
      return { kind: 'focus-planet', index };
    }
  }
  return null;
}

export interface PlanetVisualProfile {
  /** 0=terrestrial, 1=gas, 2=ice, 3=lava, 4=desert/barren */
  kindCode: number;
  baseColor: string;
  secondaryColor: string;
  atmosphereColor: string;
  roughness: number;
  metalness: number;
  atmosphereStrength: number;
  ringPrimary: string;
  ringSecondary: string;
}

/** 恒星有效温度（K）→ 光谱主色（O/B 蓝白 → G 暖金 → K/M 橙红）。 */
export function starSpectralColor(temperatureK?: number): string {
  const t = Number.isFinite(temperatureK) ? Number(temperatureK) : 5800;
  if (t >= 11000) return '#9ecaff';
  if (t >= 8500) return '#c0e1ff';
  if (t >= 6600) return '#eef5ff';
  if (t >= 5200) return '#ffd79e';
  if (t >= 4100) return '#ffae63';
  return '#ff7a42';
}

/** 行星公开类别 → 抽象天体外观参数（严格仅依据 public kind，不泄露地表拓扑）。 */
export function planetKindProfile(kind?: string): PlanetVisualProfile {
  const k = (kind ?? '').toLowerCase();
  if (/gas|giant/.test(k) && !/ice/.test(k)) {
    return {
      kindCode: 1,
      baseColor: '#cfa97e',
      secondaryColor: '#7a5136',
      atmosphereColor: '#e6be8a',
      roughness: 0.72,
      metalness: 0.04,
      atmosphereStrength: 0.52,
      ringPrimary: '#d7be9b',
      ringSecondary: '#7e6650',
    };
  }
  if (/ice_giant/.test(k)) {
    return {
      kindCode: 1,
      baseColor: '#7dc5d6',
      secondaryColor: '#3f7699',
      atmosphereColor: '#9ce6f7',
      roughness: 0.68,
      metalness: 0.06,
      atmosphereStrength: 0.62,
      ringPrimary: '#9ecde0',
      ringSecondary: '#58829c',
    };
  }
  if (/ice|frozen/.test(k)) {
    return {
      kindCode: 2,
      baseColor: '#9ac3d8',
      secondaryColor: '#4c728a',
      atmosphereColor: '#a8e4ff',
      roughness: 0.56,
      metalness: 0.08,
      atmosphereStrength: 0.66,
      ringPrimary: '#b8e0f0',
      ringSecondary: '#6b94aa',
    };
  }
  if (/lava|volcanic/.test(k)) {
    return {
      kindCode: 3,
      baseColor: '#563c37',
      secondaryColor: '#ff6e26',
      atmosphereColor: '#ff8a47',
      roughness: 0.84,
      metalness: 0.08,
      atmosphereStrength: 0.7,
      ringPrimary: '#b07a5c',
      ringSecondary: '#5c3c2f',
    };
  }
  if (/desert|barren|rocky/.test(k)) {
    return {
      kindCode: 4,
      baseColor: '#ab9473',
      secondaryColor: '#69543e',
      atmosphereColor: '#d9b588',
      roughness: 0.88,
      metalness: 0.05,
      atmosphereStrength: 0.34,
      ringPrimary: '#b8a282',
      ringSecondary: '#705e48',
    };
  }
  return {
    kindCode: 0,
    baseColor: '#386f8c',
    secondaryColor: '#6d9478',
    atmosphereColor: '#62c4f5',
    roughness: 0.62,
    metalness: 0.08,
    atmosphereStrength: 0.78,
    ringPrimary: '#9fc8d8',
    ringSecondary: '#58788a',
  };
}

/** 气态巨行星恒有行星环，冰巨星按 planetId 确定性哈希有一半带精致薄环。 */
export function systemHasRings(planetId: string, kind?: string): boolean {
  const k = (kind ?? '').toLowerCase();
  if (/gas_giant/.test(k)) return true;
  if (/ice_giant|giant/.test(k)) return stablePhase(planetId) < Math.PI;
  return false;
}

const NOISE = /* glsl */`
float swHash3(vec3 p) {
  p = fract(p * 0.3183099 + vec3(0.13, 0.37, 0.71));
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float swNoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(
      mix(swHash3(i), swHash3(i + vec3(1.0, 0.0, 0.0)), f.x),
      mix(swHash3(i + vec3(0.0, 1.0, 0.0)), swHash3(i + vec3(1.0, 1.0, 0.0)), f.x),
      f.y
    ),
    mix(
      mix(swHash3(i + vec3(0.0, 0.0, 1.0)), swHash3(i + vec3(1.0, 0.0, 1.0)), f.x),
      mix(swHash3(i + vec3(0.0, 1.0, 1.0)), swHash3(i + vec3(1.0, 1.0, 1.0)), f.x),
      f.y
    ),
    f.z
  );
}
float swFbm3(vec3 p) {
  float sum = 0.0;
  float amp = 0.54;
  sum += swNoise3(p) * amp; p = p * 2.03 + vec3(7.1, 3.3, 5.7); amp *= 0.5;
  sum += swNoise3(p) * amp; p = p * 2.07 + vec3(13.7, 11.2, 2.9); amp *= 0.5;
  sum += swNoise3(p) * amp; p = p * 2.05 + vec3(5.3, 19.1, 8.4); amp *= 0.5;
  sum += swNoise3(p) * amp;
  return sum;
}
`;

function hash01(index: number): number {
  let h = Math.imul((index + 1) ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** An interactive public-system diagram. It does not simulate orbital positions or reveal ground terrain. */
export class SystemThreeScene {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(42, 1, 0.05, 2200);
  private readonly renderer: THREE.WebGLRenderer;
  private readonly composer: EffectComposer;
  private readonly bloom: UnrealBloomPass;
  private readonly output = new OutputPass();
  private readonly controls: OrbitControls;
  private readonly observer: ResizeObserver;
  private readonly environment: THREE.WebGLRenderTarget;
  private readonly celestial = new THREE.Group();
  private readonly megastructure = new THREE.Group();
  private readonly fleetLayer = new THREE.Group();
  private readonly fleetDecor = new THREE.Group();
  private readonly sky = new THREE.Group();
  private readonly planetObjects = new Map<string, THREE.Group>();
  private readonly planetSpinMeshes: Array<{ mesh: THREE.Mesh; speed: number }> = [];
  private readonly planets = new Map<string, OrbitalPlanet>();
  private readonly fleetObjects = new Map<string, THREE.Group>();
  private readonly industrial = new IndustrialModels();
  private readonly raycaster = new THREE.Raycaster();
  private readonly starTime = { value: 0 };
  private readonly sun = new THREE.PointLight(0xffdcc0, 260, 0, 1.18);
  private starHalo?: THREE.Mesh;
  private selection?: THREE.Group;
  private selectionSpinner?: THREE.Object3D;
  private hoverReticle?: THREE.Group;
  private hoverRing?: THREE.LineLoop;
  private hoveredTarget: SystemHoverTarget | null = null;
  private lastHoverPickMs = 0;
  private selectedPlanet?: string;
  private selectedFleet?: string;
  private signatures = { system: '', dyson: '', fleets: '' };
  private extent = 35;
  private frame = 0;
  private lastFrameMs = 0;
  private destroyed = false;
  private pointer?: { x: number; y: number; moved: boolean };
  private readonly flyTo = new SystemCameraFlyTo();
  private readonly scaleCharger = new ScaleBoundaryCharger();
  private scaleChargeClearTimer: number | null = null;
  private pendingEntryHandoff: { from: 'planet' | 'galaxy'; planetId?: string } | null = null;
  private readonly reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)') ?? { matches: false };
  private readonly frozen = new URLSearchParams(window.location.search).has('freeze');
  private readonly softwareRenderer: boolean;
  private quality: PlanetRenderQuality = readPlanetRenderQuality();
  private readonly unsubscribeQuality: () => void;

  constructor(private readonly host: HTMLElement, private readonly callbacks: SystemThreeCallbacks) {
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    this.softwareRenderer = isSoftwareWebGLRenderer(this.renderer.getContext());
    const initialSettings = renderQualitySettings(
      this.quality,
      window.innerWidth,
      window.devicePixelRatio,
      this.renderer.capabilities.maxSamples,
      { software: this.softwareRenderer },
    );
    this.renderer.setPixelRatio(initialSettings.pixelRatio);
    this.renderer.setClearColor('#02060f');
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = LIGHTING_CALIBRATION.exposure + 0.04;

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const room = new RoomEnvironment();
    this.environment = pmrem.fromScene(room, 0.08);
    room.dispose();
    pmrem.dispose();
    this.scene.environment = this.environment.texture;
    this.scene.environmentIntensity = 0.24;

    // 柔和深空冷色环境补光 + 中心主恒星点光源（保持星体昼夜强对比）
    this.scene.add(new THREE.HemisphereLight(0x527aa8, 0x101c2e, 0.34), this.sun);
    this.scene.add(this.celestial, this.megastructure, this.fleetLayer, this.fleetDecor, this.sky);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(
      new THREE.Vector2(1, 1),
      0.52,
      0.56,
      LIGHTING_CALIBRATION.bloomThreshold,
    );
    this.bloom.enabled = initialSettings.bloom;
    this.composer.addPass(this.bloom);
    this.composer.addPass(this.output);
    this.composer.setPixelRatio(initialSettings.pixelRatio);
    this.unsubscribeQuality = subscribePlanetRenderQuality((next) => {
      if (this.destroyed) return;
      this.applyQuality(next);
    });

    this.renderer.domElement.style.cssText = 'display:block;width:100%;height:100%;touch-action:none;outline:none;cursor:grab';
    this.renderer.domElement.setAttribute('aria-label', '3D 恒星系态势图：拖动旋转，滚轮缩放，点击行星或舰队，双击进入行星');
    host.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.075;
    this.controls.rotateSpeed = 0.82;
    this.controls.zoomSpeed = 0.95;
    this.controls.minDistance = 3.5;
    this.controls.maxDistance = 240;
    this.controls.maxPolarAngle = Math.PI * 0.87;
    this.controls.enablePan = true;
    this.controls.addEventListener('start', this.cancelFlyTo);

    this.addSky();
    this.resetView();

    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(host);
    this.resize();

    this.renderer.domElement.addEventListener('pointerdown', this.pointerDown);
    this.renderer.domElement.addEventListener('pointermove', this.pointerMove);
    this.renderer.domElement.addEventListener('pointerup', this.pointerUp);
    this.renderer.domElement.addEventListener('pointercancel', this.pointerCancel);
    this.renderer.domElement.addEventListener('pointerleave', this.pointerLeave);
    this.renderer.domElement.addEventListener('dblclick', this.doubleClick);
    this.renderer.domElement.addEventListener('wheel', this.onWheel, { passive: true, capture: true });
    this.animate(0);
  }

  setData(data: SystemThreeData) {
    const systemSignature = JSON.stringify([
      data.system.system_id,
      data.system.discovered,
      data.system.discovered ? data.system.star : undefined,
      (data.system.planets ?? []).filter(planet => planet.discovered),
    ]);
    if (systemSignature !== this.signatures.system) {
      const initial = !this.signatures.system;
      this.signatures.system = systemSignature;
      this.disposeGroup(this.celestial);
      this.planetObjects.clear();
      this.planetSpinMeshes.length = 0;
      this.planets.clear();
      this.starHalo = undefined;
      if (data.system.discovered) {
        this.addStar(data.system.star);
        for (const planet of layoutPlanets(data.system)) {
          this.planets.set(planet.planet.planet_id, planet);
          this.addPlanet(planet);
        }
      }
      this.extent = Math.max(10, ...[...this.planets.values()].map(planet => planet.orbitRadius + 3));
      this.controls.maxDistance = Math.max(100, this.extent * 5);
      if (initial) {
        if (this.pendingEntryHandoff) {
          const handoff = this.pendingEntryHandoff;
          this.pendingEntryHandoff = null;
          this.applyEntryHandoff(handoff);
        } else {
          this.resetView();
        }
      }
    }

    const layers = visibleDysonLayers(data);
    this.extent = Math.max(this.extent, ...layers.map(layer => displayOrbitRadius(layer.orbit_radius) + 3));
    const sails = data.system.discovered && data.runtime?.discovered && data.runtime.available
      ? data.runtime.solar_sail_orbit?.sails ?? []
      : [];
    const dysonSignature = JSON.stringify([
      layers.map(layer => [
        layer.layer_index,
        layer.orbit_radius,
        layer.nodes?.map(node => [node.id, node.latitude, node.longitude, node.built]),
        layer.frames?.map(frame => [frame.id, frame.node_a_id, frame.node_b_id, frame.built]),
        layer.shells?.map(shell => [shell.id, shell.latitude_min, shell.latitude_max, shell.coverage, shell.built]),
      ]),
      sails.map(sail => [sail.id, sail.orbit_radius, sail.inclination]),
    ]);
    if (dysonSignature !== this.signatures.dyson) {
      this.signatures.dyson = dysonSignature;
      this.disposeGroup(this.megastructure);
      this.addDyson(data);
    }

    const fleets = publicFleets(data);
    const fleetSignature = JSON.stringify([
      systemSignature,
      fleets.map(fleet => [fleet.fleet_id, fleet.owner_id, fleet.target?.planet_id, fleet.state, fleet.units]),
    ]);
    if (fleetSignature !== this.signatures.fleets) {
      this.signatures.fleets = fleetSignature;
      this.fleetLayer.clear();
      this.disposeGroup(this.fleetDecor);
      this.fleetObjects.clear();
      for (let index = 0; index < fleets.length; index++) {
        const fleet = fleets[index];
        const target = fleet.target?.planet_id ? this.planets.get(fleet.target.planet_id) : undefined;
        const angle = stablePhase(fleet.fleet_id);
        const pos = target
          ? target.position.clone().add(new THREE.Vector3(Math.cos(angle) * 2.4, 1.1 + (index % 3) * 0.25, Math.sin(angle) * 2.4))
          : orbitPoint(this.extent * 0.73, 0.12, angle).add(new THREE.Vector3(0, 2, 0));

        const marker = this.industrial.unit('cargo_ship', 'own');
        marker.scale.setScalar(0.72);
        marker.position.copy(pos);
        marker.rotation.y = -angle;
        marker.userData.fleetId = fleet.fleet_id;
        this.fleetLayer.add(marker);
        this.fleetObjects.set(fleet.fleet_id, marker);

        // 舰队全息态势底座 + HDR 离子推进尾焰（单独放在 fleetDecor，销毁时不伤及 IndustrialModels 共享几何）
        const decor = new THREE.Group();
        decor.position.copy(pos);
        decor.rotation.y = -angle;
        const attacking = fleet.state === 'attacking';
        const accentHex = attacking ? '#ff5468' : '#3ee8d8';
        const ringColor = new THREE.Color(accentHex).multiplyScalar(EMISSIVE_TIERS.indicator);
        const baseRing = new THREE.Mesh(
          new THREE.RingGeometry(0.58, 0.68, 32),
          new THREE.MeshBasicMaterial({
            color: ringColor,
            side: THREE.DoubleSide,
            transparent: true,
            opacity: 0.72,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
          }),
        );
        baseRing.rotation.x = -Math.PI / 2;
        baseRing.position.y = -0.32;
        decor.add(baseRing);

        const plumeColor = new THREE.Color(attacking ? '#ff7c44' : '#58e2ff').multiplyScalar(EMISSIVE_TIERS.core);
        const plume = new THREE.Mesh(
          new THREE.ConeGeometry(0.14, 0.85, 10, 1, true),
          new THREE.MeshBasicMaterial({
            color: plumeColor,
            transparent: true,
            opacity: 0.75,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.DoubleSide,
          }),
        );
        plume.rotation.x = Math.PI / 2;
        plume.position.set(0, 0.02, -0.78);
        decor.add(plume);
        this.fleetDecor.add(decor);
      }
    }
    this.refreshSelection();
  }

  private addSky() {
    // 1. 多星等光谱星场（抗锯齿圆形辉光点 + 轻微闪烁，告别像素方块）
    const starCount = 3800;
    const positions = new Float32Array(starCount * 3);
    const colors = new Float32Array(starCount * 3);
    const sizes = new Float32Array(starCount);
    const phases = new Float32Array(starCount);
    const palette = ['#9fc5ff', '#c9dfff', '#f5f8ff', '#ffe6bc', '#ffbe82', '#9ef0ff'];

    for (let i = 0; i < starCount; i++) {
      const y = 1 - (i + 0.5) / (starCount * 0.5);
      const r = Math.sqrt(Math.max(0, 1 - y * y));
      const a = i * 2.39996323;
      const dist = 820 + hash01(i * 17 + 3) * 180;
      positions[i * 3] = Math.cos(a) * r * dist;
      positions[i * 3 + 1] = y * dist;
      positions[i * 3 + 2] = Math.sin(a) * r * dist;

      const hMag = hash01(i * 31 + 7);
      const bright = Math.pow(hMag, 2.2);
      const tint = new THREE.Color(palette[i % palette.length]);
      const intensity = 0.24 + bright * 0.96;
      colors[i * 3] = tint.r * intensity;
      colors[i * 3 + 1] = tint.g * intensity;
      colors[i * 3 + 2] = tint.b * intensity;
      sizes[i] = 1.6 + bright * 4.4;
      phases[i] = hash01(i * 53 + 11) * Math.PI * 2;
    }

    const starGeometry = new THREE.BufferGeometry();
    starGeometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    starGeometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    starGeometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    starGeometry.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));
    const starMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uTime: this.starTime,
        uPixelRatio: { value: this.renderer.getPixelRatio() },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */`
        attribute float aSize;
        attribute float aPhase;
        attribute vec3 color;
        uniform float uTime;
        uniform float uPixelRatio;
        varying vec3 vColor;
        varying float vTwinkle;
        void main() {
          vColor = color;
          vTwinkle = 0.86 + 0.14 * sin(uTime * 1.4 + aPhase * 6.2831);
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(aSize * uPixelRatio, 1.2, 7.0);
        }
      `,
      fragmentShader: /* glsl */`
        varying vec3 vColor;
        varying float vTwinkle;
        void main() {
          vec2 uv = gl_PointCoord - 0.5;
          float d = length(uv) * 2.0;
          if (d > 1.0) discard;
          float core = exp(-d * d * 7.5);
          float halo = exp(-d * 3.0) * 0.42;
          float alpha = clamp(core + halo, 0.0, 1.0);
          gl_FragColor = vec4(vColor * vTwinkle * (1.0 + core * 0.65), alpha);
        }
      `,
    });
    this.sky.add(new THREE.Points(starGeometry, starMaterial));

    // 2. 深空银河尘带与星云穹顶（域扭曲暗尘丝 + 暖金银核 + 青靛外旋臂）
    const haze = new THREE.Mesh(
      new THREE.SphereGeometry(1050, 48, 32),
      new THREE.ShaderMaterial({
        side: THREE.BackSide,
        depthWrite: false,
        vertexShader: /* glsl */`
          varying vec3 vDir;
          void main() {
            vDir = position;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: NOISE + /* glsl */`
          varying vec3 vDir;
          void main() {
            vec3 d = normalize(vDir);
            // 倾斜银道面
            float plane = d.y * 0.82 + d.x * 0.34 - d.z * 0.24 + 0.08;
            float broadBand = exp(-plane * plane * 11.0);
            float tightBand = exp(-plane * plane * 44.0);
            vec3 warp = vec3(
              swFbm3(d * 3.6 + vec3(1.4, 2.2, 0.8)),
              swFbm3(d * 3.6 + vec3(5.2, 1.3, 4.1)),
              swFbm3(d * 3.6 + vec3(2.8, 6.7, 3.3))
            );
            float nebula = swFbm3(d * 5.8 + warp * 1.45);
            float dust = smoothstep(0.46, 0.72, swFbm3(d * 9.5 - warp * 1.2));
            float coreDir = pow(max(0.0, dot(d, normalize(vec3(0.72, -0.18, -0.66)))), 3.0);

            vec3 baseSpace = vec3(0.004, 0.009, 0.020);
            vec3 coolArm = vec3(0.026, 0.056, 0.112) * broadBand * (0.45 + nebula * 1.15);
            vec3 tealWisp = vec3(0.016, 0.068, 0.095) * tightBand * smoothstep(0.32, 0.82, nebula);
            vec3 warmCore = vec3(0.085, 0.055, 0.032) * broadBand * coreDir * (0.5 + nebula * 0.9);
            vec3 col = baseSpace + (coolArm + tealWisp + warmCore) * (1.0 - dust * 0.56);
            gl_FragColor = vec4(col, 1.0);
          }
        `,
      }),
    );
    this.sky.add(haze);

    // 3. 黄道平面极坐标星图刻度网格（极柔和青蓝，强化 3D 轨道倾角与纵深空间感）
    const gridPos: number[] = [];
    const rings = [10, 20, 34, 52, 76, 108];
    const segs = 128;
    for (const radius of rings) {
      for (let i = 0; i < segs; i++) {
        // 虚线式精密刻度（每 2 段空 1 段），减少线条视觉噪点
        if (i % 4 === 3) continue;
        const a0 = (i / segs) * Math.PI * 2;
        const a1 = ((i + 1) / segs) * Math.PI * 2;
        gridPos.push(
          Math.cos(a0) * radius, -0.04, Math.sin(a0) * radius,
          Math.cos(a1) * radius, -0.04, Math.sin(a1) * radius,
        );
      }
    }
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const inner = i % 3 === 0 ? 6 : 16;
      const outer = i % 3 === 0 ? 112 : 76;
      gridPos.push(
        Math.cos(a) * inner, -0.04, Math.sin(a) * inner,
        Math.cos(a) * outer, -0.04, Math.sin(a) * outer,
      );
    }
    const gridGeo = new THREE.BufferGeometry();
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(gridPos, 3));
    const gridLines = new THREE.LineSegments(
      gridGeo,
      new THREE.LineBasicMaterial({
        color: '#467ba0',
        transparent: true,
        opacity: 0.13,
        depthWrite: false,
      }),
    );
    gridLines.name = 'ecliptic-grid';
    this.sky.add(gridLines);
  }

  private addStar(star?: Record<string, unknown>) {
    const temperature = Number(star?.temperature_k ?? 5800);
    const color = new THREE.Color(starSpectralColor(temperature));
    const hotCore = color.clone().lerp(new THREE.Color('#ffffff'), 0.55);
    const coolEdge = color.clone().multiply(new THREE.Color('#c84418'));
    const radius = THREE.MathUtils.clamp(Math.pow(Number(star?.radius_solar ?? 1), 0.22) * 2.25, 1.7, 3.6);

    this.sun.color.copy(color);
    this.sun.intensity = 260;

    // 1. 恒星光球层：多尺度对流米粒 + 活跃光斑 + 黑子群 + 临边昏暗 + HDR 辉光峰值
    const sphere = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 80, 48),
      new THREE.ShaderMaterial({
        uniforms: {
          time: this.starTime,
          tint: { value: color },
          hotCore: { value: hotCore },
          coolEdge: { value: coolEdge },
        },
        vertexShader: /* glsl */`
          varying vec3 vPos;
          varying vec3 vNorm;
          varying vec3 vEye;
          void main() {
            vPos = position;
            vNorm = normalize(normalMatrix * normal);
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            vEye = -mv.xyz;
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: NOISE + /* glsl */`
          uniform float time;
          uniform vec3 tint;
          uniform vec3 hotCore;
          uniform vec3 coolEdge;
          varying vec3 vPos;
          varying vec3 vNorm;
          varying vec3 vEye;
          void main() {
            vec3 q = normalize(vPos);
            float t = time * 0.045;
            float warp = swFbm3(q * 6.5 + vec3(t, -t * 0.6, t * 0.4));
            float cells = swFbm3(q * 18.0 + vec3(warp * 1.4 + t * 0.8, warp * 0.9, -t * 0.5));
            float fine = swNoise3(q * 42.0 - vec3(t * 1.6, 0.0, t));
            float spots = smoothstep(0.67, 0.81, swFbm3(q * 7.5 + vec3(17.2, 4.1, 9.8)));
            float faculae = smoothstep(0.64, 0.82, cells) * (1.0 - spots);
            float ndotv = max(dot(normalize(vNorm), normalize(vEye)), 0.0);
            float limb = pow(ndotv, 0.34);

            vec3 plasma = mix(coolEdge * 1.15, tint * 1.75, smoothstep(0.24, 0.72, cells));
            plasma = mix(plasma, hotCore * 2.45, faculae * 0.85 + fine * 0.16);
            plasma *= 0.86 + warp * 0.46;
            plasma *= 1.0 - spots * 0.66;
            // 边缘暖色色球层提亮 + 临边昏暗，立体感强
            vec3 rimGlow = tint * 1.9 * pow(1.0 - ndotv, 3.2);
            vec3 finalCol = plasma * (0.46 + limb * 0.62) + rimGlow * 0.55;
            gl_FragColor = vec4(finalCol, 1.0);
          }
        `,
      }),
    );
    sphere.name = 'public-system-star';
    this.celestial.add(sphere);

    // 2. 色球层日珥菲涅尔壳（边缘等离子体丝缕）
    const coronaShell = new THREE.Mesh(
      new THREE.SphereGeometry(radius * 1.065, 64, 40),
      new THREE.ShaderMaterial({
        uniforms: { time: this.starTime, tint: { value: color } },
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        vertexShader: /* glsl */`
          varying vec3 vPos;
          varying vec3 vNorm;
          varying vec3 vView;
          void main() {
            vPos = position;
            vec4 mv = modelViewMatrix * vec4(position, 1.0);
            vNorm = normalize(normalMatrix * normal);
            vView = -mv.xyz;
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: NOISE + /* glsl */`
          uniform float time;
          uniform vec3 tint;
          varying vec3 vPos;
          varying vec3 vNorm;
          varying vec3 vView;
          void main() {
            float fresnel = pow(1.0 - max(dot(normalize(vNorm), normalize(vView)), 0.0), 2.8);
            float prominences = 0.6 + 0.7 * swFbm3(normalize(vPos) * 11.0 + vec3(time * 0.09, -time * 0.07, 0.0));
            gl_FragColor = vec4(tint * 2.4, fresnel * prominences * 0.52);
          }
        `,
      }),
    );
    this.celestial.add(coronaShell);

    // 3. 体积日冕射线 + 柔和科幻水平变形光斑（billboard 对准相机）
    this.starHalo = new THREE.Mesh(
      new THREE.PlaneGeometry(radius * 14, radius * 14),
      new THREE.ShaderMaterial({
        uniforms: { time: this.starTime, tint: { value: color } },
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        vertexShader: /* glsl */`
          varying vec2 vUv;
          void main() {
            vUv = uv;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */`
          uniform float time;
          uniform vec3 tint;
          varying vec2 vUv;
          void main() {
            vec2 p = vUv - 0.5;
            float d = length(p) * 7.0;
            float a = atan(p.y, p.x);
            float ray1 = pow(abs(sin(a * 13.0 + sin(a * 5.0 + time * 0.04))), 7.0);
            float ray2 = pow(abs(cos(a * 7.0 - time * 0.025)), 11.0);
            float coreHalo = exp(-d * 2.65) * 0.34 + exp(-pow((d - 0.52) * 7.5, 2.0)) * 0.20;
            float streamers = (ray1 * 0.09 + ray2 * 0.06) * exp(-d * 3.1);
            // 细微水平变形镜头眩光（电影感但不抢画面）
            float anamorphic = exp(-abs(p.y) * 58.0) * exp(-abs(p.x) * 4.4) * 0.24;
            float innerMask = smoothstep(0.42, 0.52, d);
            float glow = (coreHalo + streamers) * innerMask + anamorphic;
            vec3 col = mix(tint * 1.45, vec3(1.0, 0.98, 0.94) * 1.6, clamp(anamorphic * 2.5, 0.0, 0.65));
            gl_FragColor = vec4(col, clamp(glow, 0.0, 0.92));
          }
        `,
      }),
    );
    this.starHalo.name = 'stellar-corona';
    this.celestial.add(this.starHalo);

    // 4. 内圈黄道热尘辉盘（给中心恒星提供黄道面空间锚定感）
    const dustDisc = new THREE.Mesh(
      new THREE.RingGeometry(radius * 1.3, radius * 4.6, 72),
      new THREE.ShaderMaterial({
        uniforms: { tint: { value: color } },
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
        vertexShader: /* glsl */`
          varying vec2 vUv;
          varying vec3 vPos;
          void main() {
            vUv = uv;
            vPos = position;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */`
          uniform vec3 tint;
          varying vec3 vPos;
          void main() {
            float r = length(vPos.xy);
            float norm = clamp((r - ${(radius * 1.3).toFixed(3)}) / ${(radius * 3.3).toFixed(3)}, 0.0, 1.0);
            float fade = smoothstep(0.0, 0.18, norm) * pow(1.0 - norm, 2.2);
            gl_FragColor = vec4(tint * 0.9, fade * 0.15);
          }
        `,
      }),
    );
    dustDisc.rotation.x = -Math.PI / 2;
    this.celestial.add(dustDisc);
  }

  private addPlanet(layout: OrbitalPlanet) {
    const { planet, position, radius, orbitRadius, inclination } = layout;
    const profile = planetKindProfile(planet.kind);
    const seed = stablePhase(planet.planet_id) * 1.73;

    const material = new THREE.MeshStandardMaterial({
      color: new THREE.Color(profile.baseColor),
      roughness: profile.roughness,
      metalness: profile.metalness,
    });
    // Abstract mineral/cloud finish derived solely from public kind, never a surface map.
    material.onBeforeCompile = shader => {
      shader.uniforms.swSysKind = { value: profile.kindCode };
      shader.uniforms.swSysSeed = { value: seed };
      shader.uniforms.swSysSecondary = { value: new THREE.Color(profile.secondaryColor) };
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 swSysPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nswSysPos = position;');
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          `#include <common>
varying vec3 swSysPos;
uniform float swSysKind;
uniform float swSysSeed;
uniform vec3 swSysSecondary;
${NOISE}`,
        )
        .replace(
          '#include <map_fragment>',
          /* glsl */`#include <map_fragment>
vec3 swQ = normalize(swSysPos);
vec3 swSeedOff = vec3(swSysSeed, swSysSeed * 0.71, swSysSeed * 1.37);
float swN = swFbm3(swQ * 5.6 + swSeedOff);
float swDetail = swFbm3(swQ * 14.0 - swSeedOff * 0.5);
float swPole = smoothstep(0.70, 0.94, abs(swQ.y) + swN * 0.14);
float swRoughMod = 0.0;
if (swSysKind > 0.5 && swSysKind < 1.5) {
  // 气态 / 冰巨星：湍流纬向气带 + 反气旋风暴带
  float swWarp = swFbm3(swQ * 4.2 + swSeedOff);
  float swBand = sin(swQ.y * 28.0 + swWarp * 5.8 + swDetail * 1.8) * 0.5 + 0.5;
  float swFineBand = sin(swQ.y * 62.0 - swWarp * 3.4) * 0.5 + 0.5;
  diffuseColor.rgb = mix(swSysSecondary, diffuseColor.rgb * 1.18, smoothstep(0.18, 0.85, swBand));
  diffuseColor.rgb *= 0.86 + swFineBand * 0.22;
} else if (swSysKind > 1.5 && swSysKind < 2.5) {
  // 冰冻行星：冰原裂隙 + 高光霜原
  float swCrack = smoothstep(0.47, 0.53, abs(swDetail - 0.5) * 2.0);
  diffuseColor.rgb = mix(swSysSecondary, diffuseColor.rgb * 1.15, swCrack);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.92, 0.97, 1.0), swPole * 0.45);
  swRoughMod = -0.22 * (1.0 - swCrack);
} else if (swSysKind > 2.5 && swSysKind < 3.5) {
  // 熔岩行星：玄武岩暗壳 + 炽热岩浆裂隙（自发光在 emissivemap_fragment 叠加）
  float swPlate = swFbm3(swQ * 7.2 + swSeedOff);
  diffuseColor.rgb *= 0.58 + swPlate * 0.55;
} else if (swSysKind > 3.5) {
  // 沙漠 / 荒漠岩石行星：风化岩层 + 撞击坑斑驳
  float swStrata = sin(swQ.y * 16.0 + swN * 4.0) * 0.5 + 0.5;
  diffuseColor.rgb = mix(swSysSecondary, diffuseColor.rgb * 1.12, smoothstep(0.25, 0.80, swN));
  diffuseColor.rgb *= 0.88 + swStrata * 0.16 + (swDetail - 0.5) * 0.24;
} else {
  // 类地 / 海洋行星：深海高光 + 抽象陆地轮廓 + 抽象旋涡云带 + 极冠
  float swLand = smoothstep(0.49, 0.57, swN + (swDetail - 0.5) * 0.18);
  float swClouds = smoothstep(0.56, 0.78, swFbm3(swQ * 8.0 + vec3(swN * 1.8, swSysSeed * 2.1, -swN)));
  diffuseColor.rgb = mix(diffuseColor.rgb * 0.86, swSysSecondary * 1.08, swLand);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.93, 0.96, 1.0), swPole * 0.65);
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.95, 0.98, 1.0), swClouds * 0.58);
  swRoughMod = mix(-0.32, 0.22, swLand) + swClouds * 0.25;
}`,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          '#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + swRoughMod, 0.18, 0.96);',
        )
        .replace(
          '#include <emissivemap_fragment>',
          /* glsl */`#include <emissivemap_fragment>
if (swSysKind > 2.5 && swSysKind < 3.5) {
  float swCrackField = abs(swFbm3(normalize(swSysPos) * 8.5 + vec3(swSysSeed, 1.7, swSysSeed)) - 0.5);
  float swLava = 1.0 - smoothstep(0.015, 0.085, swCrackField);
  totalEmissiveRadiance += swSysSecondary * (swLava * 3.1 + pow(swLava, 3.0) * 2.4);
}`,
        );
    };
    material.customProgramCacheKey = () => 'system-kind-finish-v2';

    const group = new THREE.Group();
    group.position.copy(position);
    group.userData.planetId = planet.planet_id;

    const sphere = new THREE.Mesh(new THREE.SphereGeometry(radius, 56, 36), material);
    group.add(sphere);
    this.planetSpinMeshes.push({ mesh: sphere, speed: 0.065 + (stablePhase(planet.planet_id) % 0.06) });

    // 日照侧瑞利大气散射边缘（背阳面自然融入宇宙暗影）
    const atmosphere = new THREE.Mesh(
      new THREE.SphereGeometry(radius * 1.055, 48, 32),
      new THREE.ShaderMaterial({
        uniforms: {
          tint: { value: new THREE.Color(profile.atmosphereColor) },
          strength: { value: profile.atmosphereStrength },
        },
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        vertexShader: /* glsl */`
          varying vec3 vNorm;
          varying vec3 vView;
          varying vec3 vWorldPos;
          varying vec3 vWorldNorm;
          void main() {
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vWorldPos = wp.xyz;
            vWorldNorm = normalize(mat3(modelMatrix) * normal);
            vec4 mv = viewMatrix * wp;
            vNorm = normalize(normalMatrix * normal);
            vView = -mv.xyz;
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: /* glsl */`
          uniform vec3 tint;
          uniform float strength;
          varying vec3 vNorm;
          varying vec3 vView;
          varying vec3 vWorldPos;
          varying vec3 vWorldNorm;
          void main() {
            float ndotv = max(dot(normalize(vNorm), normalize(vView)), 0.0);
            float rim = pow(1.0 - ndotv, 3.3);
            vec3 toSun = normalize(-vWorldPos);
            float dayLit = smoothstep(-0.32, 0.55, dot(normalize(vWorldNorm), toSun));
            float glow = rim * (0.20 + dayLit * 0.95) * strength;
            gl_FragColor = vec4(tint * (1.15 + dayLit * 0.55), glow);
          }
        `,
      }),
    );
    group.add(atmosphere);

    // 气态巨行星 / 部分冰巨星：半透明多层卡西尼环带
    if (systemHasRings(planet.planet_id, planet.kind)) {
      const innerR = radius * 1.38;
      const outerR = radius * 2.28;
      const ringGeo = new THREE.RingGeometry(innerR, outerR, 96, 1);
      const ringMat = new THREE.ShaderMaterial({
        uniforms: {
          cPrimary: { value: new THREE.Color(profile.ringPrimary) },
          cSecondary: { value: new THREE.Color(profile.ringSecondary) },
          uInner: { value: innerR },
          uOuter: { value: outerR },
          uPlanetRadius: { value: radius },
          uPlanetPos: { value: position.clone() },
        },
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
        vertexShader: /* glsl */`
          varying vec3 vLocal;
          varying vec3 vWorld;
          void main() {
            vLocal = position;
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vWorld = wp.xyz;
            gl_Position = projectionMatrix * viewMatrix * wp;
          }
        `,
        fragmentShader: /* glsl */`
          uniform vec3 cPrimary;
          uniform vec3 cSecondary;
          uniform float uInner;
          uniform float uOuter;
          uniform float uPlanetRadius;
          uniform vec3 uPlanetPos;
          varying vec3 vLocal;
          varying vec3 vWorld;
          void main() {
            float r = length(vLocal.xy);
            float t = clamp((r - uInner) / max(0.001, uOuter - uInner), 0.0, 1.0);
            float edge = smoothstep(0.0, 0.09, t) * smoothstep(1.0, 0.88, t);
            // 卡西尼环缝 + 细微同心尘带
            float cassini = 1.0 - smoothstep(0.03, 0.06, abs(t - 0.62)) * 0.0;
            float gap = smoothstep(0.025, 0.055, abs(t - 0.62)) * (0.45 + 0.55 * smoothstep(0.015, 0.035, abs(t - 0.34)));
            float fine = 0.72 + 0.28 * sin(t * 95.0) * cos(t * 27.0);
            vec3 col = mix(cSecondary, cPrimary, smoothstep(0.1, 0.9, sin(t * 14.0) * 0.5 + 0.5)) * fine;
            // 行星本影遮挡（太阳在原点）
            vec3 sunDir = normalize(uPlanetPos);
            vec3 rel = vWorld - uPlanetPos;
            float along = dot(rel, sunDir);
            float perp = length(rel - sunDir * along);
            float shadow = along > 0.0 ? smoothstep(uPlanetRadius * 0.92, uPlanetRadius * 1.12, perp) : 1.0;
            float alpha = edge * gap * 0.62 * (0.35 + 0.65 * shadow);
            gl_FragColor = vec4(col * (0.38 + 0.85 * shadow) * cassini, alpha);
          }
        `,
      });
      const ringMesh = new THREE.Mesh(ringGeo, ringMat);
      ringMesh.rotation.x = -Math.PI / 2 + 0.28;
      ringMesh.rotation.y = (stablePhase(planet.planet_id) % 1.2) - 0.6;
      group.add(ringMesh);
    }

    // 底部轨道星体定位环
    const marker = new THREE.Mesh(
      new THREE.RingGeometry(radius * 1.32, radius * 1.37, 48),
      new THREE.MeshBasicMaterial({
        color: '#6ec4d8',
        side: THREE.DoubleSide,
        transparent: true,
        opacity: 0.34,
        depthWrite: false,
      }),
    );
    marker.rotation.x = -Math.PI / 2;
    marker.position.y = -radius * 1.08;
    group.add(marker);

    this.planetObjects.set(planet.planet_id, group);
    this.celestial.add(group);

    // 渐亮尾迹轨道线（行星当前相位后方最亮，其余保持清爽精细暗青）
    const phase = stablePhase(planet.planet_id);
    const orbitSegments = 192;
    const points: THREE.Vector3[] = [];
    const orbitColors: number[] = [];
    const dimColor = new THREE.Color('#3b5a72');
    const wakeColor = new THREE.Color('#80ecff');
    const tmpColor = new THREE.Color();
    for (let i = 0; i <= orbitSegments; i++) {
      const angle = (i / orbitSegments) * Math.PI * 2;
      points.push(orbitPoint(orbitRadius, inclination, angle));
      // 计算沿轨道落后于当前行星相位的距离 [0, 2π)
      let delta = (phase - angle) % (Math.PI * 2);
      if (delta < 0) delta += Math.PI * 2;
      const wake = Math.exp(-delta * 1.75) * (delta < Math.PI * 1.15 ? 1 : 0.08);
      tmpColor.copy(dimColor).lerp(wakeColor, wake);
      orbitColors.push(tmpColor.r, tmpColor.g, tmpColor.b);
    }
    const orbitGeo = new THREE.BufferGeometry().setFromPoints(points);
    orbitGeo.setAttribute('color', new THREE.Float32BufferAttribute(orbitColors, 3));
    const orbit = new THREE.Line(
      orbitGeo,
      new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.48,
        depthWrite: false,
      }),
    );
    orbit.name = `orbit-${planet.planet_id}`;
    this.celestial.add(orbit);

    // 倾斜轨道的黄道投影垂线 + 脚点十字（让轨道倾角一目了然）
    if (Math.abs(position.y) > 0.25) {
      const dropGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(position.x, position.y - Math.sign(position.y) * radius * 1.1, position.z),
        new THREE.Vector3(position.x, 0, position.z),
      ]);
      const dropLine = new THREE.Line(
        dropGeo,
        new THREE.LineBasicMaterial({ color: '#589ab8', transparent: true, opacity: 0.3, depthWrite: false }),
      );
      this.celestial.add(dropLine);

      const foot = new THREE.Mesh(
        new THREE.RingGeometry(0.14, 0.24, 16),
        new THREE.MeshBasicMaterial({ color: '#64c6e0', side: THREE.DoubleSide, transparent: true, opacity: 0.4, depthWrite: false }),
      );
      foot.rotation.x = -Math.PI / 2;
      foot.position.set(position.x, 0.01, position.z);
      this.celestial.add(foot);
    }
  }

  private addDyson(data: SystemThreeData) {
    for (const layer of visibleDysonLayers(data)) {
      const radius = displayOrbitRadius(layer.orbit_radius);
      const nodes = layer.nodes ?? [];
      for (const built of [true, false]) {
        const subset = nodes.filter(node => node.built === built);
        if (!subset.length) continue;
        const geometry = new THREE.IcosahedronGeometry(built ? 0.16 : 0.14, 0);
        const material = new THREE.MeshStandardMaterial({
          color: built ? '#d7ecee' : '#5f7688',
          emissive: built ? '#48e4ff' : '#1b2c3a',
          emissiveIntensity: built ? EMISSIVE_TIERS.core * 0.85 : 0.35,
          metalness: 0.82,
          roughness: 0.24,
          wireframe: !built,
        });
        const instances = new THREE.InstancedMesh(geometry, material, subset.length);
        const dummy = new THREE.Object3D();
        subset.forEach((node, index) => {
          dummy.position.copy(dysonPoint(radius, node.latitude, node.longitude));
          dummy.lookAt(0, 0, 0);
          dummy.updateMatrix();
          instances.setMatrixAt(index, dummy.matrix);
        });
        instances.name = built ? 'built-dyson-nodes' : 'planned-dyson-nodes';
        instances.computeBoundingSphere();
        this.megastructure.add(instances);
      }

      const frameSegments: number[][] = [[], []];
      const frameTubes: THREE.BufferGeometry[] = [];
      for (const { frame, a, b } of resolvedDysonFrames(layer)) {
        const start = dysonPoint(1, a.latitude, a.longitude);
        const end = dysonPoint(1, b.latitude, b.longitude);
        // Spherical interpolation keeps frame segments at their actual shell radius.
        const rotation = new THREE.Quaternion().setFromUnitVectors(start, end);
        const points = Array.from({ length: 25 }, (_, i) =>
          start.clone().applyQuaternion(new THREE.Quaternion().slerp(rotation, i / 24)).multiplyScalar(radius),
        );
        const segments = frameSegments[frame.built ? 0 : 1];
        for (let i = 1; i < points.length; i++) segments.push(...points[i - 1].toArray(), ...points[i].toArray());
        if (frame.built) frameTubes.push(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(points), 24, 0.044, 6, false));
      }
      frameSegments.forEach((positions, index) => {
        if (!positions.length) return;
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
        const material = new THREE.LineBasicMaterial({
          color: index === 0 ? '#a8f0f5' : '#516c7c',
          transparent: true,
          opacity: index === 0 ? 0.95 : 0.36,
        });
        const lines = new THREE.LineSegments(geometry, material);
        lines.name = index === 0 ? 'built-dyson-frames' : 'planned-dyson-frames';
        this.megastructure.add(lines);
      });
      if (frameTubes.length) {
        const geometry = mergeGeometries(frameTubes, false);
        frameTubes.forEach(tube => tube.dispose());
        if (geometry) {
          this.megastructure.add(
            new THREE.Mesh(
              geometry,
              new THREE.MeshStandardMaterial({
                color: '#7da1ad',
                metalness: 0.85,
                roughness: 0.28,
                emissive: '#35bfd6',
                emissiveIntensity: EMISSIVE_TIERS.indicator * 0.75,
              }),
            ),
          );
        }
      }

      for (const shell of layer.shells ?? []) {
        const coverage = THREE.MathUtils.clamp(shell.coverage, 0, 1);
        const low = THREE.MathUtils.clamp(shell.latitude_min, -90, 90);
        const high = THREE.MathUtils.clamp(shell.latitude_max, -90, 90);
        if (!coverage || high <= low) continue;
        // API gives latitude band + total coverage, not panel coordinates: a sector
        // visualizes that exact coverage. It never fills an unreported whole sphere.
        const geometry = new THREE.SphereGeometry(
          radius,
          Math.max(4, Math.ceil(96 * coverage)),
          Math.max(2, Math.ceil((high - low) / 3)),
          0,
          Math.PI * 2 * coverage,
          THREE.MathUtils.degToRad(90 - high),
          THREE.MathUtils.degToRad(high - low),
        );
        const material = new THREE.MeshStandardMaterial({
          color: '#4e7588',
          metalness: 0.86,
          roughness: 0.28,
          side: THREE.DoubleSide,
          wireframe: !shell.built,
          transparent: true,
          opacity: shell.built ? 0.82 : 0.24,
          emissive: '#1e6e85',
          emissiveIntensity: shell.built ? 0.78 : 0.3,
        });
        material.onBeforeCompile = shader => {
          shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec2 swDysonUV;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nswDysonUV = uv;');
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nvarying vec2 swDysonUV;')
            .replace(
              '#include <map_fragment>',
              /* glsl */`#include <map_fragment>
vec2 swCell = abs(fract(swDysonUV * vec2(96.0, 32.0)) - 0.5);
vec2 swMacro = abs(fract(swDysonUV * vec2(16.0, 8.0)) - 0.5);
float swSeam = smoothstep(0.45, 0.495, max(swCell.x, swCell.y));
float swRib = smoothstep(0.46, 0.495, max(swMacro.x, swMacro.y));
// 蓝金光伏阵列单元格 + 深色桁架骨线
vec3 swGoldTint = vec3(0.86, 0.72, 0.42);
diffuseColor.rgb = mix(diffuseColor.rgb, swGoldTint, 0.24 * (1.0 - swSeam));
diffuseColor.rgb *= mix(1.0, 0.22, max(swSeam, swRib));`,
            )
            .replace(
              '#include <emissivemap_fragment>',
              /* glsl */`#include <emissivemap_fragment>
vec2 swConduit = abs(fract(swDysonUV * vec2(16.0, 8.0)) - 0.5);
float swGlowLine = smoothstep(0.47, 0.498, max(swConduit.x, swConduit.y));
totalEmissiveRadiance += vec3(0.28, 0.92, 1.0) * swGlowLine * 1.45;`,
            );
        };
        material.customProgramCacheKey = () => 'system-dyson-panels-v2';
        const mesh = new THREE.Mesh(geometry, material);
        mesh.name = `dyson-shell-${shell.id}`;
        mesh.userData.coverage = coverage;
        this.megastructure.add(mesh);
      }
    }

    const sails = data.system.discovered && data.runtime?.discovered && data.runtime.available
      ? data.runtime.solar_sail_orbit?.sails ?? []
      : [];
    if (sails.length) {
      const geometry = new THREE.CircleGeometry(0.16, 6);
      const material = new THREE.MeshBasicMaterial({
        color: new THREE.Color('#ffd98a').multiplyScalar(1.55),
        side: THREE.DoubleSide,
      });
      const instances = new THREE.InstancedMesh(geometry, material, sails.length);
      const dummy = new THREE.Object3D();
      sails.forEach((sail, index) => {
        dummy.position.copy(orbitPoint(displayOrbitRadius(sail.orbit_radius), THREE.MathUtils.degToRad(sail.inclination), stablePhase(sail.id)));
        dummy.lookAt(0, 0, 0);
        dummy.updateMatrix();
        instances.setMatrixAt(index, dummy.matrix);
      });
      instances.name = 'server-solar-sails';
      instances.computeBoundingSphere();
      this.megastructure.add(instances);
    }
  }

  setSelection(planetId: string | null, fleetId: string | null) {
    this.selectedPlanet = planetId ?? undefined;
    this.selectedFleet = planetId ? undefined : fleetId ?? undefined;
    this.refreshSelection();
  }

  /** 瞬时同步聚焦行星（供 E2E 测试钩子 `window.__systemThree.focusPlanet` 与冻结模式使用）。 */
  focusPlanet(id: string) {
    const planet = this.planets.get(id);
    if (!planet) return;
    this.flyTo.cancel();
    this.selectedPlanet = id;
    this.selectedFleet = undefined;
    const pose = computePlanetFocusPose(planet);
    this.controls.target.copy(pose.target);
    this.camera.position.copy(pose.cameraPos);
    this.controls.update();
    this.refreshSelection();
  }

  /** 平滑飞行聚焦行星（用户点击/快捷键路径；`?freeze=1` 或 reduced-motion 下自动退化为瞬时 `focusPlanet`）。 */
  focusPlanetSmooth(id: string, durationMs = SYSTEM_FLY_TO_DURATION_MS) {
    const planet = this.planets.get(id);
    if (!planet) return;
    if (this.frozen || this.reducedMotion.matches) {
      this.focusPlanet(id);
      return;
    }
    this.selectedPlanet = id;
    this.selectedFleet = undefined;
    this.refreshSelection();
    const targetPose = computePlanetFocusPose(planet);
    this.flyTo.start(
      { cameraPos: this.camera.position, target: this.controls.target },
      targetPose,
      performance.now(),
      durationMs,
    );
  }

  /** 瞬时同步复位全系总览（初始化与冻结/测试路径）。 */
  resetView() {
    this.flyTo.cancel();
    const pose = computeSystemOverviewPose(this.extent);
    this.controls?.target.copy(pose.target);
    this.camera.position.copy(pose.cameraPos);
    this.camera.lookAt(pose.target);
    this.controls?.update();
  }

  /** 平滑飞行复位全系总览（UI 按钮 / Space / R；`?freeze=1` 或 reduced-motion 下自动瞬时复位）。 */
  resetViewSmooth(durationMs = SYSTEM_FLY_TO_DURATION_MS) {
    if (this.frozen || this.reducedMotion.matches) {
      this.resetView();
      return;
    }
    const targetPose = computeSystemOverviewPose(this.extent);
    this.flyTo.start(
      { cameraPos: this.camera.position, target: this.controls.target },
      targetPose,
      performance.now(),
      durationMs,
    );
  }

  projectPlanet(id: string) {
    const object = this.planetObjects.get(id);
    if (!object) return null;
    this.camera.updateMatrixWorld();
    const point = object.position.clone().project(this.camera);
    return {
      x: ((point.x + 1) / 2) * this.host.clientWidth,
      y: ((1 - point.y) / 2) * this.host.clientHeight,
      visible: point.z > -1 && point.z < 1 && Math.abs(point.x) < 1 && Math.abs(point.y) < 1,
    };
  }

  private cancelFlyTo = () => {
    this.flyTo.cancel();
  };

  private clearSelectionMesh() {
    if (!this.selection) return;
    this.disposeGroup(this.selection);
    this.selection.removeFromParent();
    this.selection = undefined;
    this.selectionSpinner = undefined;
  }

  private clearHoverMesh() {
    if (!this.hoverReticle) return;
    this.disposeGroup(this.hoverReticle);
    this.hoverReticle.removeFromParent();
    this.hoverReticle = undefined;
    this.hoverRing = undefined;
  }

  private setHoveredTarget(next: SystemHoverTarget | null) {
    const prev = this.hoveredTarget;
    if (prev?.kind === next?.kind && prev?.id === next?.id) return;
    this.hoveredTarget = next;
    this.refreshHover();
    this.updateCanvasCursor();
    this.callbacks.onHoverChange?.(next);
  }

  private updateCanvasCursor() {
    const canvas = this.renderer.domElement;
    if (this.pointer?.moved) {
      canvas.style.cursor = 'grabbing';
    } else if (this.hoveredTarget) {
      canvas.style.cursor = 'pointer';
    } else {
      canvas.style.cursor = 'grab';
    }
  }

  private refreshHover() {
    this.clearHoverMesh();
    const target = this.hoveredTarget;
    if (!target) return;
    const object = target.kind === 'planet'
      ? this.planetObjects.get(target.id)
      : this.fleetObjects.get(target.id);
    if (!object) {
      this.hoveredTarget = null;
      this.updateCanvasCursor();
      this.callbacks.onHoverChange?.(null);
      return;
    }

    const alreadySelected = (target.kind === 'planet' && this.selectedPlanet === target.id)
      || (target.kind === 'fleet' && this.selectedFleet === target.id);
    const baseRadius = target.kind === 'planet'
      ? (this.planets.get(target.id)?.radius ?? 1) * (alreadySelected ? 2.15 : 1.54)
      : (alreadySelected ? 1.42 : 0.98);

    const group = new THREE.Group();
    group.position.copy(object.position);
    const pts = Array.from({ length: 64 }, (_, i) => {
      const a = (i / 64) * Math.PI * 2;
      return new THREE.Vector3(Math.cos(a) * baseRadius, 0, Math.sin(a) * baseRadius);
    });
    const ring = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({
        color: new THREE.Color(target.kind === 'planet' ? '#8bf8ff' : '#ffd27d').multiplyScalar(EMISSIVE_TIERS.indicator),
        transparent: true,
        opacity: alreadySelected ? 0.45 : 0.72,
        depthWrite: false,
      }),
    );
    group.add(ring);
    this.hoverReticle = group;
    this.hoverRing = ring;
    this.scene.add(group);
  }

  private refreshSelection() {
    this.clearSelectionMesh();
    const planet = this.selectedPlanet && this.planetObjects.get(this.selectedPlanet);
    const fleet = this.selectedFleet && this.fleetObjects.get(this.selectedFleet);
    const object = planet || fleet;
    if (!object) {
      if (this.hoveredTarget) this.refreshHover();
      return;
    }

    const radius = planet ? (this.planets.get(this.selectedPlanet!)?.radius ?? 1) * 1.72 : 1.15;
    const reticle = new THREE.Group();
    reticle.position.copy(object.position);

    // 内圈精细 HDR 青色定标环
    const innerPts = Array.from({ length: 72 }, (_, i) => {
      const a = (i / 72) * Math.PI * 2;
      return new THREE.Vector3(Math.cos(a) * radius, 0, Math.sin(a) * radius);
    });
    const innerRing = new THREE.LineLoop(
      new THREE.BufferGeometry().setFromPoints(innerPts),
      new THREE.LineBasicMaterial({
        color: new THREE.Color('#70f6f0').multiplyScalar(EMISSIVE_TIERS.indicator),
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
      }),
    );
    reticle.add(innerRing);

    // 外圈旋转 4 段战术括号弧 + 4 向基准刻度
    const spinner = new THREE.Group();
    const outerRadius = radius * 1.16;
    const bracketMat = new THREE.LineBasicMaterial({
      color: new THREE.Color('#ffbe5c').multiplyScalar(EMISSIVE_TIERS.indicator),
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
    });
    for (let q = 0; q < 4; q++) {
      const baseAngle = q * (Math.PI / 2) + 0.22;
      const arcPts: THREE.Vector3[] = [];
      const span = Math.PI / 2 - 0.44;
      for (let s = 0; s <= 12; s++) {
        const a = baseAngle + (s / 12) * span;
        arcPts.push(new THREE.Vector3(Math.cos(a) * outerRadius, 0, Math.sin(a) * outerRadius));
      }
      spinner.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(arcPts), bracketMat));
      const tickAngle = q * (Math.PI / 2);
      const tickPts = [
        new THREE.Vector3(Math.cos(tickAngle) * radius * 0.92, 0, Math.sin(tickAngle) * radius * 0.92),
        new THREE.Vector3(Math.cos(tickAngle) * outerRadius * 1.09, 0, Math.sin(tickAngle) * outerRadius * 1.09),
      ];
      spinner.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(tickPts), bracketMat));
    }
    reticle.add(spinner);

    this.selection = reticle;
    this.selectionSpinner = spinner;
    this.scene.add(reticle);
    if (this.hoveredTarget) this.refreshHover();
  }

  private applyQuality(next: PlanetRenderQuality) {
    this.quality = next;
    const settings = renderQualitySettings(
      this.quality,
      window.innerWidth,
      window.devicePixelRatio,
      this.renderer.capabilities.maxSamples,
      { software: this.softwareRenderer },
    );
    this.renderer.setPixelRatio(settings.pixelRatio);
    this.composer.setPixelRatio(settings.pixelRatio);
    this.bloom.enabled = settings.bloom;
    this.resize();
  }

  capture() {
    // preserveDrawingBuffer 已关闭：toDataURL 前同步渲染当前帧。
    this.composer.render();
    return this.renderer.domElement;
  }

  private resize = () => {
    const width = Math.max(1, this.host.clientWidth);
    const height = Math.max(1, this.host.clientHeight);
    this.renderer.setSize(width, height, false);
    this.composer.setSize(width, height);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  };

  private pickInteractiveAt(clientX: number, clientY: number): SystemHoverTarget | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (!(rect.width > 0 && rect.height > 0)) return null;
    this.camera.updateMatrixWorld();
    this.scene.updateMatrixWorld(true);
    this.raycaster.setFromCamera(
      new THREE.Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((clientY - rect.top) / rect.height) * 2,
      ),
      this.camera,
    );
    const hits = this.raycaster.intersectObjects([...this.planetObjects.values(), ...this.fleetObjects.values()], true);
    for (const hit of hits) {
      let object: THREE.Object3D | null = hit.object;
      while (object && !object.userData.planetId && !object.userData.fleetId) object = object.parent;
      if (object?.userData.planetId) {
        return { kind: 'planet', id: object.userData.planetId as string };
      }
      if (object?.userData.fleetId) {
        return { kind: 'fleet', id: object.userData.fleetId as string };
      }
    }
    return null;
  }

  private pointerDown = (event: PointerEvent) => {
    this.flyTo.cancel();
    if (event.button === 0) this.pointer = { x: event.clientX, y: event.clientY, moved: false };
  };

  private pointerMove = (event: PointerEvent) => {
    if (this.pointer) {
      if (!this.pointer.moved && Math.hypot(event.clientX - this.pointer.x, event.clientY - this.pointer.y) > 5) {
        this.pointer.moved = true;
        this.setHoveredTarget(null);
      }
      this.updateCanvasCursor();
      return;
    }
    const now = performance.now();
    if (now - this.lastHoverPickMs < 32) return;
    this.lastHoverPickMs = now;
    this.setHoveredTarget(this.pickInteractiveAt(event.clientX, event.clientY));
  };

  private pointerCancel = () => {
    this.pointer = undefined;
    this.updateCanvasCursor();
  };

  private pointerLeave = () => {
    this.pointer = undefined;
    this.setHoveredTarget(null);
  };

  private pointerUp = (event: PointerEvent) => {
    const pointer = this.pointer;
    this.pointer = undefined;
    this.updateCanvasCursor();
    if (!pointer || pointer.moved) return;
    const hit = this.pickInteractiveAt(event.clientX, event.clientY);
    if (!hit) return;
    if (hit.kind === 'planet') {
      this.selectedPlanet = hit.id;
      this.selectedFleet = undefined;
      this.refreshSelection();
      this.callbacks.onSelectPlanet(hit.id);
      return;
    }
    this.selectedFleet = hit.id;
    this.selectedPlanet = undefined;
    this.refreshSelection();
    this.callbacks.onSelectFleet(hit.id);
  };

  /**
   * 跨层落地镜头衔接：
   * - 从星球拉出：镜头先落在该行星近景位，再平滑微退至舒适观测态；
   * - 从银河钻入：镜头先落在外缘远景位，再平滑拉近至全系总览。
   * 若数据尚未到达，暂存并在首次 `setData` 时应用。
   */
  prepareEntryHandoff(handoff: { from: 'planet' | 'galaxy'; planetId?: string }) {
    if (!this.signatures.system) {
      this.pendingEntryHandoff = handoff;
      return;
    }
    this.applyEntryHandoff(handoff);
  }

  private applyEntryHandoff(handoff: { from: 'planet' | 'galaxy'; planetId?: string }) {
    if (handoff.from === 'planet' && handoff.planetId) {
      const planet = this.planets.get(handoff.planetId);
      if (planet) {
        this.selectedPlanet = handoff.planetId;
        this.selectedFleet = undefined;
        this.refreshSelection();
        const endPose = computePlanetFocusPose(planet);
        if (this.frozen || this.reducedMotion.matches) {
          this.flyTo.cancel();
          this.controls.target.copy(endPose.target);
          this.camera.position.copy(endPose.cameraPos);
          this.camera.lookAt(endPose.target);
          this.controls.update();
          return;
        }
        const startPose: SystemCameraPose = {
          target: planet.position.clone(),
          cameraPos: planet.position.clone().add(new THREE.Vector3(0, planet.radius * 2.1, planet.radius * 3.4)),
        };
        this.controls.target.copy(startPose.target);
        this.camera.position.copy(startPose.cameraPos);
        this.camera.lookAt(startPose.target);
        this.controls.update();
        this.flyTo.start(startPose, endPose, performance.now(), 480);
        return;
      }
    }
    if (handoff.from === 'galaxy') {
      const endPose = computeSystemOverviewPose(this.extent);
      if (this.frozen || this.reducedMotion.matches) {
        this.resetView();
        return;
      }
      const startPose: SystemCameraPose = {
        target: new THREE.Vector3(0, 0, 0),
        cameraPos: endPose.cameraPos.clone().multiplyScalar(1.95),
      };
      this.controls.target.copy(startPose.target);
      this.camera.position.copy(startPose.cameraPos);
      this.camera.lookAt(startPose.target);
      this.controls.update();
      this.flyTo.start(startPose, endPose, performance.now(), 520);
      return;
    }
    this.resetView();
  }

  /** 供调试/测试读取当前相机距离边界状态。 */
  getCameraDistanceState() {
    const distance = this.camera.position.distanceTo(this.controls.target);
    return {
      distance,
      minDistance: this.controls.minDistance,
      maxDistance: this.controls.maxDistance,
      selectedPlanet: this.selectedPlanet ?? null,
    };
  }

  private doubleClick = (event: MouseEvent) => {
    const hit = this.pickInteractiveAt(event.clientX, event.clientY);
    if (hit?.kind === 'planet') {
      this.callbacks.onEnterPlanet?.(hit.id, 'dblclick');
    }
  };

  private scheduleClearScaleCharge() {
    if (this.scaleChargeClearTimer !== null) window.clearTimeout(this.scaleChargeClearTimer);
    this.scaleChargeClearTimer = window.setTimeout(() => {
      this.scaleChargeClearTimer = null;
      this.callbacks.onScaleChargeChange?.(null);
    }, 360);
  }

  private onWheel = (event: WheelEvent) => {
    if (this.frozen) return;
    if (!isCanvasWheelEligible(event, this.renderer.domElement)) return;
    const deltaY = normalizeWheelDeltaY(event);
    if (Math.abs(deltaY) < 0.5) return;

    const nowMs = performance.now();
    const orbitDist = this.camera.position.distanceTo(this.controls.target);

    if (deltaY > 0) {
      const atOuterBoundary = orbitDist >= this.controls.maxDistance * 0.94;
      const res = this.scaleCharger.feed({
        deltaY,
        atBoundary: atOuterBoundary,
        boundaryDirection: 'out',
        nowMs,
        frozen: this.frozen,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      });
      if (res.triggered) {
        this.callbacks.onScaleChargeChange?.(null);
        this.callbacks.onExitToGalaxy?.();
        return;
      }
      if (res.progress > 0.08) {
        this.callbacks.onScaleChargeChange?.({ progress: res.progress, direction: 'out' });
        this.scheduleClearScaleCharge();
      } else {
        this.callbacks.onScaleChargeChange?.(null);
      }
      return;
    }

    // 放大钻入行星：优先指针命中的行星，其次当前选中的行星
    const hoveredHit = this.hoveredTarget?.kind === 'planet'
      ? this.hoveredTarget
      : this.pickInteractiveAt(event.clientX, event.clientY);
    const candidatePlanetId = (hoveredHit?.kind === 'planet' ? hoveredHit.id : null) ?? this.selectedPlanet ?? null;
    const candidatePlanet = candidatePlanetId ? this.planets.get(candidatePlanetId) : undefined;
    const distToPlanet = candidatePlanet ? this.camera.position.distanceTo(candidatePlanet.position) : Infinity;
    const atNearBoundary = Boolean(
      candidatePlanet
      && (
        distToPlanet <= Math.max(candidatePlanet.radius * 8.5, 7.5)
        || (this.selectedPlanet === candidatePlanetId && orbitDist <= this.controls.minDistance * 1.75)
      ),
    );

    const res = this.scaleCharger.feed({
      deltaY,
      atBoundary: atNearBoundary,
      boundaryDirection: 'in',
      nowMs,
      frozen: this.frozen,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
    });
    if (res.triggered && candidatePlanetId) {
      this.callbacks.onScaleChargeChange?.(null);
      this.callbacks.onEnterPlanet?.(candidatePlanetId, 'wheel');
      return;
    }
    if (res.progress > 0.08 && candidatePlanetId) {
      this.callbacks.onScaleChargeChange?.({ progress: res.progress, direction: 'in', planetId: candidatePlanetId });
      this.scheduleClearScaleCharge();
    } else {
      this.callbacks.onScaleChargeChange?.(null);
    }
  };

  private animate = (time: number) => {
    if (this.destroyed) return;
    const now = time > 0 ? time : performance.now();
    const dt = this.lastFrameMs > 0 ? Math.min(0.05, Math.max(0, (time - this.lastFrameMs) / 1000)) : 0;
    this.lastFrameMs = time;
    if (this.flyTo.active && this.flyTo.sample(now, this.camera.position, this.controls.target)) {
      this.camera.lookAt(this.controls.target);
    }
    this.controls.update();
    if (!document.hidden) {
      const motionAllowed = !this.frozen && !this.reducedMotion.matches;
      if (motionAllowed) {
        this.starTime.value = time / 1000;
        for (const item of this.planetSpinMeshes) {
          item.mesh.rotation.y += item.speed * dt;
        }
        if (this.selectionSpinner) {
          this.selectionSpinner.rotation.y += dt * 0.36;
        }
        if (this.hoverRing) {
          const pulse = 1 + Math.sin((time / 1000) * 3.8) * 0.035;
          this.hoverRing.scale.setScalar(pulse);
        }
      }
      if (this.starHalo) this.starHalo.quaternion.copy(this.camera.quaternion);
      this.composer.render();
    }
    this.frame = requestAnimationFrame(this.animate);
  };

  private disposeGroup(group: THREE.Group) {
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    group.traverse(object => {
      if (object instanceof THREE.InstancedMesh) object.dispose();
      if (object instanceof THREE.Mesh || object instanceof THREE.Line || object instanceof THREE.Points) {
        geometries.add(object.geometry);
        (Array.isArray(object.material) ? object.material : [object.material]).forEach(material => materials.add(material));
      }
    });
    geometries.forEach(geometry => geometry.dispose());
    materials.forEach(material => material.dispose());
    group.clear();
  }

  destroy() {
    this.destroyed = true;
    this.unsubscribeQuality();
    this.flyTo.cancel();
    cancelAnimationFrame(this.frame);
    this.observer.disconnect();
    this.controls.removeEventListener('start', this.cancelFlyTo);
    this.controls.dispose();
    const canvas = this.renderer.domElement;
    canvas.removeEventListener('pointerdown', this.pointerDown);
    canvas.removeEventListener('pointermove', this.pointerMove);
    canvas.removeEventListener('pointerup', this.pointerUp);
    canvas.removeEventListener('pointercancel', this.pointerCancel);
    if (this.scaleChargeClearTimer !== null) {
      window.clearTimeout(this.scaleChargeClearTimer);
      this.scaleChargeClearTimer = null;
    }
    this.callbacks.onScaleChargeChange?.(null);
    canvas.removeEventListener('pointerleave', this.pointerLeave);
    canvas.removeEventListener('dblclick', this.doubleClick);
    canvas.removeEventListener('wheel', this.onWheel, { capture: true });
    this.disposeGroup(this.celestial);
    this.disposeGroup(this.megastructure);
    this.disposeGroup(this.fleetDecor);
    this.disposeGroup(this.sky);
    this.fleetLayer.clear();
    this.industrial.dispose();
    this.clearSelectionMesh();
    this.clearHoverMesh();
    this.environment.dispose();
    this.bloom.dispose();
    this.output.dispose();
    this.composer.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    canvas.remove();
  }
}

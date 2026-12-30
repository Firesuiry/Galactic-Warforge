/**
 * 星图 Pixi 场景（3A 银河星图与星系态势升级版）：
 * 银河层（深空旋臂尘云 + 极坐标星图网格 + 双层发光超空间航线 + 衍射星芒恒星）
 * 与恒星系层（光球/衍射星芒 + 双层轨道刻度 + 大气光晕/行星环）共用一台相机。
 *
 * 交互：拖拽平移、滚轮连续缩放、点击选中、双击/缩放下钻恒星系、系内缩小返回银河。
 * 舰队覆盖层（setFleets）：非跃迁舰队按星系画徽标（菱形战术盾徽 + glow + 数量角标，
 * attacking 红色脉冲）；attacking 星系的相连航线做战火双层光束流动（frozen 冻结）；
 * 跃迁中舰队画为航线上按 transit 进度插值的渐变拖尾跃迁彗星（数据驱动定位）。
 */

import {
  Application,
  Container,
  Graphics,
  Sprite,
  Text,
  Texture,
  TilingSprite,
  type FederatedPointerEvent,
} from 'pixi.js';

import { Camera2D, type ViewportSize } from '@/engine/camera';
import { HOLO_ACCENT, HOLO_AMBER, HOLO_BG_1, HOLO_DANGER, HOLO_TEXT } from '@/engine/palette';
import {
  getGlowTexture,
  getNebulaTexture,
  getPlanetTexture,
  getStarTexture,
  getStarfieldTexture,
} from '@/engine/textures';
import {
  computeSystemLanes,
  galaxyWorldRect,
  layoutSystemOrbits,
  planetColorOf,
  selectWarLanes,
  starColorOf,
  summarizeFleetsBySystem,
  systemGlyphScale,
  transitFleetRenders,
  type FleetSystemPresence,
  type PlanetOrbitLayout,
  type SystemLane,
  type TransitFleetRender,
} from '@/features/starmap/model';
import {
  isCanvasWheelEligible,
  normalizeWheelDeltaY,
  ScaleBoundaryCharger,
  type ScaleTransitionDirection,
} from '@/features/universe/scale-transition';
import type { FleetRuntimeView, GalaxyView, PlanetRef, SystemRef, SystemView } from '@shared/types';

/** 银河层放大到该倍数且指针附近有恒星系时，自动进入该系。 */
const ENTER_SYSTEM_ZOOM = 2.6;
/** 进入恒星系时吸附判定：指针距恒星系的世界距离上限（随缩放放宽）。 */
const ENTER_SYSTEM_SNAP_WORLD = 60;
/** 恒星系层缩放到 fit 值的该比例以下时返回银河。 */
const EXIT_SYSTEM_ZOOM_RATIO = 0.85;
/** 双击判定间隔（ms）。 */
const DOUBLE_TAP_MS = 350;
/** 点击/拖拽判定的位移阈值（屏幕 px）。 */
const DRAG_THRESHOLD_PX = 6;

const STAR_CORE_RADIUS = 9;
const SYSTEM_STAR_RADIUS = 46;

/** 舰队徽标配色：attacking danger 红 / 驻留 teal（己方语义，对齐战场图与 tokens.css）。 */
const COLOR_FLEET_IDLE = HOLO_ACCENT;
const COLOR_FLEET_ATTACKING = HOLO_DANGER;
/** 跃迁光点：青金色（与驻留/交战区分），拖尾同色渐隐。 */
const COLOR_FLEET_TRANSIT = 0x7ef9d2;
/** 战火航线：流动亮点遍历整条航线的周期（秒）与每条航线亮点数。 */
const WAR_LANE_TRAVEL_SECONDS = 1.65;
const WAR_LANE_DOT_COUNT = 3;
/** 和平超空间航线环境光流周期（秒）。 */
const AMBIENT_LANE_TRAVEL_SECONDS = 5.4;
/** 徽标/星系脉冲相位差个数（确定性，不用随机，保证 frozen 截图稳定）。 */
const FLEET_PULSE_PHASE_STEP = (Math.PI * 2) / 7;

const localTextureCache = new Map<string, Texture>();

function rgbCss(color: number, alpha: number): string {
  const r = (color >> 16) & 0xff;
  const g = (color >> 8) & 0xff;
  const b = color & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/** 程序化 4 芒衍射星芒纹理（让恒星呈现珠宝般精致光斑而非平淡圆点）。 */
function getStarSpikeTexture(color: number, size = 128): Texture {
  const key = `starmap-spike:${color}:${size}`;
  const hit = localTextureCache.get(key);
  if (hit) return hit;

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return getStarTexture(color, size);

  const half = size / 2;
  // 柔和径向光晕底
  const halo = ctx.createRadialGradient(half, half, 0, half, half, half * 0.72);
  halo.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
  halo.addColorStop(0.14, rgbCss(color, 0.72));
  halo.addColorStop(0.42, rgbCss(color, 0.18));
  halo.addColorStop(1, rgbCss(color, 0));
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, size, size);

  // 十字主星芒 + 45° 微副星芒
  const drawRay = (angle: number, len: number, width: number, alpha: number) => {
    ctx.save();
    ctx.translate(half, half);
    ctx.rotate(angle);
    const grad = ctx.createLinearGradient(-len, 0, len, 0);
    grad.addColorStop(0, rgbCss(color, 0));
    grad.addColorStop(0.38, rgbCss(color, alpha * 0.45));
    grad.addColorStop(0.5, `rgba(255, 255, 255, ${alpha})`);
    grad.addColorStop(0.62, rgbCss(color, alpha * 0.45));
    grad.addColorStop(1, rgbCss(color, 0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(-len, 0);
    ctx.lineTo(0, -width);
    ctx.lineTo(len, 0);
    ctx.lineTo(0, width);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };

  drawRay(0, half * 0.96, 2.3, 0.88);
  drawRay(Math.PI / 2, half * 0.96, 2.3, 0.88);
  drawRay(Math.PI / 4, half * 0.46, 1.4, 0.42);
  drawRay(-Math.PI / 4, half * 0.46, 1.4, 0.42);

  const texture = Texture.from(canvas);
  localTextureCache.set(key, texture);
  return texture;
}

/** 银河旋臂尘云与深空星团背景纹理（确定性 xorshift32，无闪烁）。 */
function getGalacticBackdropTexture(size = 768): Texture {
  const key = `starmap-galaxy-backdrop:${size}`;
  const hit = localTextureCache.get(key);
  if (hit) return hit;

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return getNebulaTexture(0x3f5cff, 9001, 512);

  const cx = size * 0.5;
  const cy = size * 0.5;
  let state = 0x51a7f319;
  const rand = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0xffffffff;
  };

  // 倾斜双旋臂云团
  for (let arm = 0; arm < 2; arm += 1) {
    const baseAngle = arm * Math.PI + 0.35;
    for (let i = 0; i < 32; i += 1) {
      const t = i / 31;
      const theta = baseAngle + t * 2.35;
      const radius = size * (0.04 + t * 0.42);
      const jitterX = (rand() - 0.5) * size * 0.09;
      const jitterY = (rand() - 0.5) * size * 0.09;
      const x = cx + Math.cos(theta) * radius + jitterX;
      const y = cy + Math.sin(theta) * radius * 0.66 + jitterY;
      const puffR = size * (0.09 + (1 - t) * 0.08 + rand() * 0.06);
      const palette = t < 0.25 ? 0xf5b978 : t < 0.65 ? 0x3b78ff : 0x2fd6cf;
      const alpha = (1 - t * 0.55) * 0.058;
      const grad = ctx.createRadialGradient(x, y, 0, x, y, puffR);
      grad.addColorStop(0, rgbCss(palette, alpha));
      grad.addColorStop(0.5, rgbCss(palette, alpha * 0.35));
      grad.addColorStop(1, rgbCss(palette, 0));
      ctx.fillStyle = grad;
      ctx.fillRect(x - puffR, y - puffR, puffR * 2, puffR * 2);
    }
  }

  // 细腻彩色深空星尘
  const dustPalette = [0x9dc2ff, 0x76e8e0, 0xffd7a3, 0xd8dfff];
  for (let i = 0; i < 160; i += 1) {
    const t = rand();
    const arm = i % 2;
    const theta = arm * Math.PI + 0.35 + t * 2.4 + (rand() - 0.5) * 0.7;
    const r = size * (0.04 + t * 0.44);
    const x = cx + Math.cos(theta) * r;
    const y = cy + Math.sin(theta) * r * 0.68;
    const dotR = 0.6 + rand() * 1.1;
    ctx.fillStyle = rgbCss(dustPalette[i % dustPalette.length]!, 0.14 + rand() * 0.32);
    ctx.beginPath();
    ctx.arc(x, y, dotR, 0, Math.PI * 2);
    ctx.fill();
  }

  const texture = Texture.from(canvas);
  localTextureCache.set(key, texture);
  return texture;
}

export interface StarmapScaleChargeHint {
  progress: number;
  direction: ScaleTransitionDirection;
  systemId?: string;
}

export interface StarmapSceneCallbacks {
  onSelectSystem: (systemId: string | null) => void;
  onSelectPlanet: (planetId: string | null) => void;
  /** 舰队徽标点选：传星系 id（徽标按星系聚合）；空地点击传 null 取消选中。 */
  onSelectFleet: (systemId: string | null) => void;
  onEnterSystem: (systemId: string) => void;
  /** 银河层滚轮持续放大越界切入 3D 恒星系（未提供时回退 onEnterSystem）。 */
  onZoomIntoSystem?: (systemId: string) => void;
  onExitToGalaxy: () => void;
  onOpenPlanet: (planetId: string) => void;
  /** 滚轮越界蓄力进度变化（用于轻量化 HUD 提示）。 */
  onScaleChargeChange?: (hint: StarmapScaleChargeHint | null) => void;
}

export interface StarmapSceneOptions {
  /** 冻结动画（脉冲/公转/飞行），供截图测试与确定性渲染。 */
  frozen?: boolean;
}

interface SystemNode {
  system: SystemRef;
  container: Container;
  glow: Sprite;
  spike: Sprite | null;
  core: Sprite;
  ring: Graphics;
  label: Text;
  pulsePhase: number;
}

interface PlanetNode {
  layout: PlanetOrbitLayout;
  container: Container;
  sprite: Sprite;
  label: Text;
}

interface FleetBadgeNode {
  presence: FleetSystemPresence;
  container: Container;
  /** 脉冲部分（glow + 菱形），数量角标不参与脉冲。 */
  pulseTarget: Container;
  glow: Sprite;
  /** 选中高亮环（frozen 下静止，不参与脉冲缩放）。 */
  ring: Graphics;
  pulsePhase: number;
}

/** 航线流动亮点：沿定向航线 from→to 循环。 */
interface LaneDot {
  lane: SystemLane;
  sprite: Sprite;
  phase: number;
}

/** 跃迁舰队光点：位置由 transit 进度插值（数据驱动），glow 轻微呼吸。 */
interface TransitDotNode {
  render: TransitFleetRender;
  container: Container;
  glow: Sprite;
  pulsePhase: number;
}

export class StarmapScene {
  private readonly app: Application;
  private readonly callbacks: StarmapSceneCallbacks;
  private readonly camera: Camera2D;
  private readonly frozen: boolean;

  private readonly background: Container;
  private readonly world: Container;
  private readonly astrometricGrid: Graphics;
  private readonly lanesLayer: Graphics;
  private readonly ambientLanesLayer: Container;
  private readonly warLanesLayer: Container;
  private readonly transitLayer: Container;
  private readonly galaxyLayer: Container;
  private readonly fleetBadgeLayer: Container;
  private readonly systemLayer: Container;

  private galaxy: GalaxyView | null = null;
  private systemNodes = new Map<string, SystemNode>();
  private planetNodes: PlanetNode[] = [];
  private orbitRings: Graphics[] = [];
  private systemStar: Sprite | null = null;
  private systemSelectionRing: Graphics | null = null;
  private currentLanes: SystemLane[] = [];
  private fleetList: FleetRuntimeView[] = [];
  private fleetSummary: FleetSystemPresence[] = [];
  private fleetSignature = '';
  private fleetBadgeNodes: FleetBadgeNode[] = [];
  private ambientLaneDots: LaneDot[] = [];
  private warLaneDots: LaneDot[] = [];
  private transitDotNodes: TransitDotNode[] = [];

  private focusedSystemId: string | null = null;
  private selectedSystemId: string | null = null;
  private selectedPlanetId: string | null = null;
  /** 直选舰队所在星系（徽标按星系聚合，高亮环画在对应徽标上）。 */
  private selectedFleetSystemId: string | null = null;
  private discoveredOnly = false;
  private systemFitZoom = 1;
  private galaxyFitZoom = 1;
  private elapsedMs = 0;
  private lastTapAt = 0;
  private lastTapTarget = '';
  private disposed = false;
  private readonly scaleCharger = new ScaleBoundaryCharger();
  private scaleChargeClearTimer: number | null = null;
  private pendingEntrySystemId: string | null = null;

  private dragState: {
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  } | null = null;

  constructor(app: Application, callbacks: StarmapSceneCallbacks, options: StarmapSceneOptions = {}) {
    this.app = app;
    this.callbacks = callbacks;
    this.frozen = options.frozen ?? false;
    this.camera = new Camera2D({ x: 0, y: 0, zoom: 1 }, { minZoom: 0.05, maxZoom: 60 });

    this.background = new Container();
    this.world = new Container();
    this.astrometricGrid = new Graphics();
    this.lanesLayer = new Graphics();
    this.ambientLanesLayer = new Container();
    this.warLanesLayer = new Container();
    this.transitLayer = new Container();
    this.galaxyLayer = new Container();
    this.fleetBadgeLayer = new Container();
    this.systemLayer = new Container();

    this.app.stage.addChild(this.background);
    this.app.stage.addChild(this.world);
    this.world.addChild(this.astrometricGrid);
    this.world.addChild(this.lanesLayer);
    this.world.addChild(this.ambientLanesLayer);
    this.world.addChild(this.warLanesLayer);
    this.world.addChild(this.transitLayer);
    this.world.addChild(this.galaxyLayer);
    this.world.addChild(this.fleetBadgeLayer);
    this.world.addChild(this.systemLayer);

    this.buildBackground();
    this.bindPointerEvents();
    this.app.ticker.add(this.tick);
  }

  destroy() {
    this.disposed = true;
    if (this.scaleChargeClearTimer !== null) {
      window.clearTimeout(this.scaleChargeClearTimer);
      this.scaleChargeClearTimer = null;
    }
    this.callbacks.onScaleChargeChange?.(null);
    this.app.ticker.remove(this.tick);
    this.unbindPointerEvents();
  }

  // ---------- 数据输入 ----------

  setGalaxy(galaxy: GalaxyView | null) {
    const firstData = !this.galaxy && galaxy;
    this.galaxy = galaxy;
    this.rebuildGalaxyLayer();
    if (firstData && galaxy) {
      const rect = galaxyWorldRect(galaxy);
      this.galaxyFitZoom = this.fitZoom(rect.width, rect.height, 0.9);
      if (this.pendingEntrySystemId) {
        const targetSystemId = this.pendingEntrySystemId;
        this.pendingEntrySystemId = null;
        this.applyEntryFromSystem(targetSystemId);
      } else {
        this.camera.jumpTo({
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
          zoom: this.galaxyFitZoom,
        });
      }
    }
  }

  setDiscoveredOnly(value: boolean) {
    this.discoveredOnly = value;
    this.rebuildGalaxyLayer();
  }

  setSelectedSystem(systemId: string | null) {
    this.selectedSystemId = systemId;
    this.updateSelectionRings();
  }

  setSelectedPlanet(planetId: string | null) {
    this.selectedPlanetId = planetId;
    this.updateSelectionRings();
  }

  /** 直选舰队高亮：传舰队所在星系 id（徽标聚合粒度），null 取消。 */
  setSelectedFleet(systemId: string | null) {
    this.selectedFleetSystemId = systemId;
    this.updateFleetSelectionRings();
  }

  /** 进入/离开恒星系。system 数据可能尚在加载（传 null 先画中心恒星占位）。 */
  showSystem(systemId: string, system: SystemView | null) {
    this.focusedSystemId = systemId;
    this.rebuildSystemLayer(system);
    this.astrometricGrid.visible = false;
    this.galaxyLayer.visible = false;
    this.lanesLayer.visible = false;
    this.ambientLanesLayer.visible = false;
    this.warLanesLayer.visible = false;
    this.transitLayer.visible = false;
    this.fleetBadgeLayer.visible = false;
    this.systemLayer.visible = true;

    const worldPos = this.systemWorldPosition(systemId, system);
    const maxOrbit = Math.max(
      ...this.planetNodes.map((node) => node.layout.orbitRadius),
      200,
    );
    this.systemFitZoom = this.fitZoom(maxOrbit * 2.4, maxOrbit * 2.4, 1);
    if (this.frozen) {
      this.camera.jumpTo({ x: worldPos.x, y: worldPos.y, zoom: this.systemFitZoom });
    } else {
      this.camera.flyTo({ x: worldPos.x, y: worldPos.y, zoom: this.systemFitZoom }, 520);
    }
  }

  /** 恒星系数据到达后刷新系内布局（不重复飞行）。 */
  updateSystem(system: SystemView | null) {
    if (!this.focusedSystemId) {
      return;
    }
    this.rebuildSystemLayer(system);
  }

  showGalaxy() {
    this.focusedSystemId = null;
    this.systemLayer.visible = false;
    this.astrometricGrid.visible = true;
    this.galaxyLayer.visible = true;
    this.lanesLayer.visible = true;
    this.ambientLanesLayer.visible = true;
    this.warLanesLayer.visible = true;
    this.transitLayer.visible = true;
    this.fleetBadgeLayer.visible = true;
    if (this.galaxy) {
      const rect = galaxyWorldRect(this.galaxy);
      const pose = {
        x: rect.x + rect.width / 2,
        y: rect.y + rect.height / 2,
        zoom: this.galaxyFitZoom,
      };
      if (this.frozen) {
        this.camera.jumpTo(pose);
      } else {
        this.camera.flyTo(pose, 520);
      }
    }
  }

  // ---------- 场景构建 ----------

  private buildBackground() {
    const far = new TilingSprite({
      texture: getStarfieldTexture(1337, 240),
      width: this.app.screen.width,
      height: this.app.screen.height,
    });
    far.alpha = 0.48;
    const near = new TilingSprite({
      texture: getStarfieldTexture(4242, 120),
      width: this.app.screen.width,
      height: this.app.screen.height,
    });
    near.alpha = 0.88;
    far.label = 'starfield-far';
    near.label = 'starfield-near';
    this.background.addChild(far);
    this.background.addChild(near);

    // 居中螺旋银河尘带层（深空质感核心）
    const galacticDust = new Sprite(getGalacticBackdropTexture(768));
    galacticDust.anchor.set(0.5);
    galacticDust.position.set(this.app.screen.width * 0.5, this.app.screen.height * 0.5);
    galacticDust.scale.set(Math.max(this.app.screen.width, this.app.screen.height) / 560);
    galacticDust.alpha = 0.92;
    galacticDust.blendMode = 'add';
    this.background.addChild(galacticDust);

    const nebulaColors = [0x3b6dff, 0x2fd6cf, 0x9b4dff];
    const nebulas: Sprite[] = [];
    nebulaColors.forEach((color, i) => {
      const nebula = new Sprite(getNebulaTexture(color, 9000 + i * 77));
      nebula.anchor.set(0.5);
      nebula.position.set(
        this.app.screen.width * (0.22 + i * 0.28),
        this.app.screen.height * (0.28 + (i % 2) * 0.42),
      );
      nebula.scale.set(2.15);
      nebula.alpha = 0.68;
      nebula.blendMode = 'add';
      this.background.addChild(nebula);
      nebulas.push(nebula);
    });

    this.app.renderer.on('resize', (width: number, height: number) => {
      far.width = width;
      far.height = height;
      near.width = width;
      near.height = height;
      galacticDust.position.set(width * 0.5, height * 0.5);
      galacticDust.scale.set(Math.max(width, height) / 560);
      nebulas.forEach((nebula, i) => {
        nebula.position.set(width * (0.22 + i * 0.28), height * (0.28 + (i % 2) * 0.42));
      });
    });
  }

  private rebuildAstrometricGrid(galaxy: GalaxyView) {
    this.astrometricGrid.clear();
    const rect = galaxyWorldRect(galaxy);
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    const maxRadius = Math.hypot(rect.width, rect.height) * 0.56;

    // 精密极坐标星区范围环
    for (let i = 1; i <= 4; i += 1) {
      const r = (maxRadius * i) / 4;
      this.astrometricGrid
        .circle(cx, cy, r)
        .stroke({ width: 1, color: 0x4b87b8, alpha: i === 2 ? 0.12 : 0.075 });
    }
    // 8 方位星图参考射线与外环刻度
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      const inner = i % 2 === 0 ? maxRadius * 0.08 : maxRadius * 0.25;
      this.astrometricGrid
        .moveTo(cx + Math.cos(a) * inner, cy + Math.sin(a) * inner)
        .lineTo(cx + Math.cos(a) * maxRadius, cy + Math.sin(a) * maxRadius)
        .stroke({ width: 0.9, color: 0x4b87b8, alpha: i % 2 === 0 ? 0.095 : 0.055 });
    }
  }

  private rebuildGalaxyLayer() {
    this.galaxyLayer.removeChildren().forEach((child) => child.destroy({ children: true }));
    this.ambientLanesLayer.removeChildren().forEach((child) => child.destroy({ children: true }));
    this.systemNodes.clear();
    this.lanesLayer.clear();
    this.astrometricGrid.clear();
    this.currentLanes = [];
    this.ambientLaneDots = [];
    if (!this.galaxy || this.focusedSystemId) {
      this.rebuildFleetOverlay();
      return;
    }

    this.rebuildAstrometricGrid(this.galaxy);

    const systems = (this.galaxy.systems ?? []).filter((system) => (
      system.position && (!this.discoveredOnly || system.discovered)
    ));
    const discoveredSet = new Set(systems.filter((s) => s.discovered).map((s) => s.system_id));

    this.currentLanes = computeSystemLanes(systems);
    this.currentLanes.forEach((lane, idx) => {
      const bothDiscovered = discoveredSet.has(lane.fromId) && discoveredSet.has(lane.toId);
      // 外层能量晕染
      this.lanesLayer
        .moveTo(lane.from.x, lane.from.y)
        .lineTo(lane.to.x, lane.to.y)
        .stroke({
          width: bothDiscovered ? 4.4 : 2.8,
          color: bothDiscovered ? 0x369dff : 0x3b648f,
          alpha: bothDiscovered ? 0.085 : 0.04,
        });
      // 内层高精航道主丝
      this.lanesLayer
        .moveTo(lane.from.x, lane.from.y)
        .lineTo(lane.to.x, lane.to.y)
        .stroke({
          width: bothDiscovered ? 1.35 : 1.0,
          color: bothDiscovered ? 0x86dcff : 0x5d84ae,
          alpha: bothDiscovered ? 0.34 : 0.14,
        });

      // 已探明航道上的细微能量物流脉冲（frozen 时定格在确定性相位）
      if (bothDiscovered && idx % 2 === 0) {
        const dot = new Sprite(getGlowTexture(0x88ebff));
        dot.anchor.set(0.5);
        dot.scale.set(0.065);
        dot.blendMode = 'add';
        const phase = ((idx * 0.37) % 1);
        dot.position.set(
          lane.from.x + (lane.to.x - lane.from.x) * phase,
          lane.from.y + (lane.to.y - lane.from.y) * phase,
        );
        dot.alpha = Math.sin(Math.PI * phase) * 0.45;
        this.ambientLanesLayer.addChild(dot);
        this.ambientLaneDots.push({ lane, sprite: dot, phase });
      }
    });

    systems.forEach((system, index) => {
      const node = this.createSystemNode(system, index);
      this.systemNodes.set(system.system_id, node);
      this.galaxyLayer.addChild(node.container);
    });
    this.updateSelectionRings();
    this.rebuildFleetOverlay();
  }

  // ---------- 舰队徽标 + 战火航线 ----------

  /**
   * 舰队数据输入（war-fleets 查询结果）：非跃迁舰队按 system_id 聚合成徽标，
   * attacking 星系的相连航线做战火流动；跃迁中舰队画为航线上的移动光点
   * （位置按 transit 进度插值，数据驱动，frozen 下静止）。规模小，数据变化时全量重建。
   */
  setFleets(fleets: FleetRuntimeView[] | null) {
    const next = fleets ?? [];
    const signature = JSON.stringify(
      next.map((f) => [
        f.fleet_id,
        f.system_id,
        f.state,
        f.transit ? [f.transit.from_system_id, f.transit.target_system_id, f.transit.remaining_ticks, f.transit.total_ticks] : null,
      ]),
    );
    if (signature === this.fleetSignature) {
      return;
    }
    this.fleetSignature = signature;
    this.fleetList = next;
    this.fleetSummary = summarizeFleetsBySystem(this.fleetList);
    this.rebuildFleetOverlay();
  }

  private rebuildFleetOverlay() {
    this.fleetBadgeLayer.removeChildren().forEach((child) => child.destroy({ children: true }));
    this.warLanesLayer.removeChildren().forEach((child) => child.destroy({ children: true }));
    this.transitLayer.removeChildren().forEach((child) => child.destroy({ children: true }));
    this.fleetBadgeNodes = [];
    this.warLaneDots = [];
    this.transitDotNodes = [];
    if (!this.galaxy || this.focusedSystemId) {
      return;
    }
    this.rebuildTransitDots();
    if (this.fleetSummary.length === 0) {
      return;
    }

    let pulseIndex = 0;
    this.fleetSummary.forEach((presence) => {
      const systemNode = this.systemNodes.get(presence.systemId);
      if (!systemNode) {
        return; // 星系当前不可见（仅看已发现过滤/无坐标）
      }
      const badge = this.createFleetBadge(presence, pulseIndex * FLEET_PULSE_PHASE_STEP);
      badge.container.position.set(
        systemNode.container.position.x + 16,
        systemNode.container.position.y - 16,
      );
      if (presence.attacking > 0) {
        pulseIndex += 1;
      }
      this.fleetBadgeNodes.push(badge);
      this.fleetBadgeLayer.addChild(badge.container);
    });
    this.updateFleetSelectionRings();

    const attackingIds = new Set(
      this.fleetSummary
        .filter((presence) => presence.attacking > 0 && this.systemNodes.has(presence.systemId))
        .map((presence) => presence.systemId),
    );
    if (attackingIds.size === 0) {
      return;
    }

    const base = new Graphics();
    this.warLanesLayer.addChild(base);
    selectWarLanes(this.currentLanes, attackingIds).forEach((lane) => {
      // 双层高能战火走廊
      base
        .moveTo(lane.from.x, lane.from.y)
        .lineTo(lane.to.x, lane.to.y)
        .stroke({ width: 5.5, color: COLOR_FLEET_ATTACKING, alpha: 0.16 });
      base
        .moveTo(lane.from.x, lane.from.y)
        .lineTo(lane.to.x, lane.to.y)
        .stroke({ width: 1.8, color: COLOR_FLEET_ATTACKING, alpha: 0.56 });
      for (let i = 0; i < WAR_LANE_DOT_COUNT; i += 1) {
        const dot = new Sprite(getGlowTexture(0xffc9b8));
        dot.anchor.set(0.5);
        dot.scale.set(0.11);
        dot.blendMode = 'add';
        const phase = i / WAR_LANE_DOT_COUNT;
        dot.position.set(
          lane.from.x + (lane.to.x - lane.from.x) * phase,
          lane.from.y + (lane.to.y - lane.from.y) * phase,
        );
        dot.alpha = Math.sin(Math.PI * phase) * 0.92;
        this.warLanesLayer.addChild(dot);
        this.warLaneDots.push({ lane, sprite: dot, phase });
      }
    });
  }

  /**
   * 跃迁舰队光点：transit 中的舰队沿起止星系直线插值定位（progress =
   * 1-remaining/total，来自 server tick 数据），带三段式渐隐跃迁滑流尾迹与航向箭头。
   */
  private rebuildTransitDots() {
    if (!this.galaxy) {
      return;
    }
    const visibleSystems = (this.galaxy.systems ?? []).filter((system) => (
      system.position && (!this.discoveredOnly || system.discovered)
    ));
    transitFleetRenders(this.fleetList, visibleSystems).forEach((render, index) => {
      if (!this.systemNodes.has(render.fromSystemId) || !this.systemNodes.has(render.toSystemId)) {
        return;
      }
      const node = this.createTransitDot(render, index * FLEET_PULSE_PHASE_STEP);
      this.transitDotNodes.push(node);
      this.transitLayer.addChild(node.container);
    });
  }

  private createTransitDot(render: TransitFleetRender, pulsePhase: number): TransitDotNode {
    const dx = render.to.x - render.from.x;
    const dy = render.to.y - render.from.y;
    const px = render.from.x + dx * render.progress;
    const py = render.from.y + dy * render.progress;
    const heading = Math.atan2(dy, dx);

    const container = new Container();
    container.position.set(px, py);

    // 三段渐变滑流拖尾（外柔晕 + 中主尾 + 炽白近尾）
    const trail = new Graphics();
    const stages = [
      { span: 0.11, width: 3.4, alpha: 0.16, color: COLOR_FLEET_TRANSIT },
      { span: 0.075, width: 2.0, alpha: 0.45, color: COLOR_FLEET_TRANSIT },
      { span: 0.032, width: 1.2, alpha: 0.85, color: 0xeaffff },
    ];
    for (const s of stages) {
      const tailT = Math.max(0, render.progress - s.span);
      trail
        .moveTo(render.from.x + dx * tailT - px, render.from.y + dy * tailT - py)
        .lineTo(0, 0)
        .stroke({ width: s.width, color: s.color, alpha: s.alpha });
    }
    container.addChild(trail);

    const glow = new Sprite(getGlowTexture(COLOR_FLEET_TRANSIT));
    glow.anchor.set(0.5);
    glow.scale.set(0.2);
    glow.alpha = 0.9;
    glow.blendMode = 'add';
    container.addChild(glow);

    // 指向航向的战术跃迁箭头核心
    const chevron = new Graphics();
    chevron
      .poly([5.2, 0, -3.2, -3.2, -1.4, 0, -3.2, 3.2], true)
      .fill({ color: 0xf8ffff, alpha: 0.96 });
    chevron.rotation = heading;
    container.addChild(chevron);

    return { render, container, glow, pulsePhase };
  }

  /** 舰队徽标：双层精雕菱形战术徽章 + 微 glow（对齐战场图舰队标记），多艘聚合成数量角标。 */
  private createFleetBadge(presence: FleetSystemPresence, pulsePhase: number): FleetBadgeNode {
    const attacking = presence.attacking > 0;
    const color = attacking ? COLOR_FLEET_ATTACKING : COLOR_FLEET_IDLE;

    const container = new Container();
    container.eventMode = 'static';
    container.cursor = 'pointer';
    container.hitArea = {
      contains: (x: number, y: number) => x * x + y * y <= 15 * 15,
    };
    const pulseTarget = new Container();
    container.addChild(pulseTarget);

    const glow = new Sprite(getGlowTexture(color));
    glow.anchor.set(0.5);
    glow.scale.set(0.34);
    glow.alpha = attacking ? 0.82 : 0.56;
    glow.blendMode = 'add';
    pulseTarget.addChild(glow);

    const emblem = new Graphics();
    emblem
      .poly([0, -7, 9, 0, 0, 7, -9, 0], true)
      .fill({ color, alpha: 0.95 })
      .stroke({ width: 1.2, color: 0xffffff, alpha: 0.72 })
      .poly([0, -3.4, 4.4, 0, 0, 3.4, -4.4, 0], true)
      .fill({ color: 0xffffff, alpha: 0.42 });
    pulseTarget.addChild(emblem);

    // 选中高亮分段环（默认隐藏，setSelectedFleet 控制；不参与徽标脉冲）
    const ring = new Graphics();
    this.drawRing(ring, HOLO_AMBER, 13.5);
    ring.visible = false;
    container.addChild(ring);

    if (presence.total > 1) {
      const count = new Text({
        text: String(presence.total),
        style: {
          fontFamily: 'Inter, "PingFang SC", sans-serif',
          fontSize: 10,
          fontWeight: '700',
          fill: HOLO_TEXT,
          stroke: { color: HOLO_BG_1, width: 2.5 },
        },
      });
      count.anchor.set(0, 0.5);
      count.position.set(10.5, 0);
      container.addChild(count);
    }

    container.on('pointertap', (event: FederatedPointerEvent) => {
      if (this.dragState?.moved) {
        return;
      }
      this.callbacks.onSelectFleet(presence.systemId);
      event.stopPropagation();
    });

    return { presence, container, pulseTarget, glow, ring, pulsePhase };
  }

  /** 舰队徽标选中环刷新（覆盖层重建后/选中变化时调用）。 */
  private updateFleetSelectionRings() {
    this.fleetBadgeNodes.forEach((node) => {
      node.ring.visible = node.presence.systemId === this.selectedFleetSystemId;
    });
  }

  private createSystemNode(system: SystemRef, phaseIndex = 0): SystemNode {
    const color = starColorOf(typeof system.star?.type === 'string' ? system.star.type : undefined);
    const scale = systemGlyphScale(system);
    const container = new Container();
    container.position.set(system.position!.x, system.position!.y);
    container.eventMode = 'static';
    container.cursor = 'pointer';
    container.hitArea = {
      contains: (x: number, y: number) => x * x + y * y <= 30 * 30,
    };

    const glow = new Sprite(getGlowTexture(color));
    glow.anchor.set(0.5);
    glow.scale.set((STAR_CORE_RADIUS * 6.4 * scale) / 64);
    glow.blendMode = 'add';

    let spike: Sprite | null = null;
    if (system.discovered) {
      spike = new Sprite(getStarSpikeTexture(color));
      spike.anchor.set(0.5);
      spike.scale.set((STAR_CORE_RADIUS * 4.4 * scale) / 64);
      spike.alpha = 0.88;
      spike.blendMode = 'add';
    }

    const core = new Sprite(getStarTexture(color));
    core.anchor.set(0.5);
    core.scale.set((STAR_CORE_RADIUS * 2.7 * scale) / 64);
    core.blendMode = 'add';

    // 精密星图基座环（已探明为细腻全息标定圈，未探明为暗蓝虚弧）
    const orbitMarker = new Graphics();
    const markerR = STAR_CORE_RADIUS * (system.discovered ? 1.55 : 1.25) * scale;
    if (system.discovered) {
      orbitMarker
        .circle(0, 0, markerR)
        .stroke({ width: 0.9, color, alpha: 0.28 });
      for (let q = 0; q < 4; q += 1) {
        const a = q * (Math.PI / 2);
        orbitMarker
          .moveTo(Math.cos(a) * (markerR - 1.2), Math.sin(a) * (markerR - 1.2))
          .lineTo(Math.cos(a) * (markerR + 2.4), Math.sin(a) * (markerR + 2.4))
          .stroke({ width: 0.9, color, alpha: 0.42 });
      }
    } else {
      glow.alpha = 0.38;
      core.alpha = 0.48;
      for (let q = 0; q < 4; q += 1) {
        const a0 = q * (Math.PI / 2) + 0.3;
        const a1 = (q + 1) * (Math.PI / 2) - 0.3;
        orbitMarker
          .arc(0, 0, markerR, a0, a1)
          .stroke({ width: 0.85, color: 0x5c7599, alpha: 0.35 });
      }
    }

    const ring = new Graphics();
    this.drawRing(ring, HOLO_AMBER, STAR_CORE_RADIUS * 2.2);
    ring.visible = false;

    const label = new Text({
      text: system.discovered ? (system.name || system.system_id) : '未探明星系',
      style: {
        fontFamily: 'Inter, "PingFang SC", sans-serif',
        fontSize: 13,
        fontWeight: system.discovered ? '600' : '400',
        fill: system.discovered ? 0xe5f1ff : 0x6b81a3,
        stroke: { color: 0x050b16, width: 3.5 },
      },
    });
    label.anchor.set(0.5, 0);
    label.position.set(0, STAR_CORE_RADIUS * 1.85);
    label.alpha = system.discovered ? 0.96 : 0.62;

    container.addChild(glow);
    if (spike) container.addChild(spike);
    container.addChild(core);
    container.addChild(orbitMarker);
    container.addChild(ring);
    container.addChild(label);

    container.on('pointertap', (event: FederatedPointerEvent) => {
      if (this.dragState?.moved) {
        return;
      }
      const now = performance.now();
      const isDouble = this.lastTapTarget === system.system_id && now - this.lastTapAt < DOUBLE_TAP_MS;
      this.lastTapAt = now;
      this.lastTapTarget = system.system_id;
      if (isDouble) {
        this.callbacks.onEnterSystem(system.system_id);
      } else {
        this.callbacks.onSelectSystem(system.system_id);
      }
      event.stopPropagation();
    });

    return {
      system,
      container,
      glow,
      spike,
      core,
      ring,
      label,
      pulsePhase: phaseIndex * FLEET_PULSE_PHASE_STEP,
    };
  }

  private rebuildSystemLayer(system: SystemView | null) {
    this.systemLayer.removeChildren().forEach((child) => child.destroy({ children: true }));
    this.planetNodes = [];
    this.orbitRings = [];
    this.systemStar = null;
    this.systemSelectionRing = null;
    if (!this.focusedSystemId) {
      return;
    }

    const origin = this.systemWorldPosition(this.focusedSystemId, system);
    const starType = typeof system?.star?.type === 'string' ? system.star.type : undefined;
    const color = starColorOf(starType);

    // 中心恒星多层光冕 + 4 芒衍射星芒
    const starHalo = new Sprite(getGlowTexture(color));
    starHalo.anchor.set(0.5);
    starHalo.position.copyFrom(origin);
    starHalo.scale.set((SYSTEM_STAR_RADIUS * 5.2) / 64);
    starHalo.alpha = 0.62;
    starHalo.blendMode = 'add';
    this.systemLayer.addChild(starHalo);

    const starSpike = new Sprite(getStarSpikeTexture(color));
    starSpike.anchor.set(0.5);
    starSpike.position.copyFrom(origin);
    starSpike.scale.set((SYSTEM_STAR_RADIUS * 3.8) / 64);
    starSpike.alpha = 0.82;
    starSpike.blendMode = 'add';
    this.systemLayer.addChild(starSpike);

    const star = new Sprite(getStarTexture(color));
    star.anchor.set(0.5);
    star.position.copyFrom(origin);
    star.scale.set((SYSTEM_STAR_RADIUS * 2.2) / 64);
    this.systemStar = star;
    this.systemLayer.addChild(star);

    const planets: PlanetRef[] = system?.planets ?? [];
    layoutSystemOrbits(planets).forEach((layout, order) => {
      // 双层轨道环（柔和外晕 + 精密主轨 + 方位微刻度）
      const ringGraphics = new Graphics();
      ringGraphics
        .circle(origin.x, origin.y, layout.orbitRadius)
        .stroke({ width: 3.0, color: 0x5698cc, alpha: 0.06 })
        .circle(origin.x, origin.y, layout.orbitRadius)
        .stroke({ width: 1.0, color: 0x90b4dc, alpha: 0.24 });
      if (order % 2 === 0) {
        for (let q = 0; q < 4; q += 1) {
          const a = q * (Math.PI / 2);
          ringGraphics
            .moveTo(origin.x + Math.cos(a) * (layout.orbitRadius - 3), origin.y + Math.sin(a) * (layout.orbitRadius - 3))
            .lineTo(origin.x + Math.cos(a) * (layout.orbitRadius + 3), origin.y + Math.sin(a) * (layout.orbitRadius + 3))
            .stroke({ width: 1, color: 0x9ec8ed, alpha: 0.32 });
        }
      }
      this.orbitRings.push(ringGraphics);
      this.systemLayer.addChild(ringGraphics);

      const planet = layout.planet;
      const [baseColor, bandColor] = planetColorOf(planet.kind);
      const container = new Container();
      container.eventMode = 'static';
      container.cursor = 'pointer';
      container.hitArea = {
        contains: (x: number, y: number) => (
          (x - layout.radius) ** 2 + (y - layout.radius) ** 2 <= (layout.radius * 2.2) ** 2
        ),
      };

      // 行星大气边缘辉光
      if (planet.discovered) {
        const atmo = new Sprite(getGlowTexture(baseColor));
        atmo.anchor.set(0.5);
        atmo.position.set(layout.radius, layout.radius);
        atmo.scale.set((layout.radius * 3.4) / 64);
        atmo.alpha = 0.42;
        atmo.blendMode = 'add';
        container.addChild(atmo);
      }

      const sprite = new Sprite(getPlanetTexture(planet.discovered ? baseColor : 0x3a4358, 64, bandColor));
      sprite.anchor.set(0.5);
      sprite.position.set(layout.radius, layout.radius);
      sprite.scale.set((layout.radius * 2) / 64);
      if (!planet.discovered) {
        sprite.alpha = 0.6;
      }
      container.addChild(sprite);

      // 气态巨星 / 冰巨星倾斜星环
      if (planet.discovered && (planet.kind === 'gas_giant' || planet.kind === 'ice_giant')) {
        const ring = new Graphics();
        ring
          .ellipse(0, 0, layout.radius * 1.95, layout.radius * 0.56)
          .stroke({ width: 2.1, color: bandColor ?? baseColor, alpha: 0.45 })
          .ellipse(0, 0, layout.radius * 1.62, layout.radius * 0.45)
          .stroke({ width: 1.0, color: 0xffffff, alpha: 0.25 });
        ring.position.set(layout.radius, layout.radius);
        ring.rotation = -0.32;
        container.addChild(ring);
      }

      const label = new Text({
        text: planet.discovered ? (planet.name || planet.planet_id) : '未探明',
        style: {
          fontFamily: 'Inter, "PingFang SC", sans-serif',
          fontSize: 12,
          fontWeight: planet.discovered ? '600' : '400',
          fill: planet.discovered ? 0xe5f1ff : 0x6b81a3,
          stroke: { color: 0x050b16, width: 3 },
        },
      });
      label.anchor.set(0.5, 0);
      label.position.set(layout.radius, layout.radius * 2 + 5);
      container.addChild(label);

      container.on('pointertap', () => {
        if (this.dragState?.moved) {
          return;
        }
        const now = performance.now();
        const isDouble = this.lastTapTarget === planet.planet_id && now - this.lastTapAt < DOUBLE_TAP_MS;
        this.lastTapAt = now;
        this.lastTapTarget = planet.planet_id;
        if (isDouble && planet.discovered) {
          this.callbacks.onOpenPlanet(planet.planet_id);
        } else {
          this.callbacks.onSelectPlanet(planet.planet_id);
        }
      });

      this.planetNodes.push({ layout, container, sprite, label });
      this.systemLayer.addChild(container);
    });

    const selectionRing = new Graphics();
    selectionRing.visible = false;
    this.systemSelectionRing = selectionRing;
    this.systemLayer.addChild(selectionRing);
    this.updateSelectionRings();
  }

  // ---------- 选中态 ----------

  /** 精密分段全息准星环（内发光圈 + 4 段外括号弧 + 4 向刻度线）。 */
  private drawRing(target: Graphics, color: number, radius: number) {
    target.clear();
    target.circle(0, 0, radius).stroke({ width: 1.4, color, alpha: 0.72 });
    const outer = radius + 4.5;
    for (let q = 0; q < 4; q += 1) {
      const a0 = q * (Math.PI / 2) + 0.24;
      const a1 = (q + 1) * (Math.PI / 2) - 0.24;
      target.arc(0, 0, outer, a0, a1).stroke({ width: 1.5, color, alpha: 0.92 });
      const tick = q * (Math.PI / 2);
      target
        .moveTo(Math.cos(tick) * (radius - 2), Math.sin(tick) * (radius - 2))
        .lineTo(Math.cos(tick) * (outer + 2.5), Math.sin(tick) * (outer + 2.5))
        .stroke({ width: 1.1, color, alpha: 0.85 });
    }
  }

  private updateSelectionRings() {
    this.systemNodes.forEach((node) => {
      const selected = node.system.system_id === this.selectedSystemId;
      node.ring.visible = selected;
    });
    if (this.systemSelectionRing) {
      const selectedNode = this.planetNodes.find(
        (node) => node.layout.planet.planet_id === this.selectedPlanetId,
      );
      this.systemSelectionRing.clear();
      if (selectedNode) {
        const { layout } = selectedNode;
        this.drawRing(this.systemSelectionRing, HOLO_AMBER, layout.radius * 1.75);
        this.systemSelectionRing.position.set(
          selectedNode.container.position.x + layout.radius,
          selectedNode.container.position.y + layout.radius,
        );
        this.systemSelectionRing.visible = true;
      } else {
        this.systemSelectionRing.visible = false;
      }
    }
  }

  // ---------- 交互 ----------

  private readonly onPointerDown = (event: FederatedPointerEvent) => {
    this.dragState = {
      pointerId: event.pointerId,
      startX: event.global.x,
      startY: event.global.y,
      lastX: event.global.x,
      lastY: event.global.y,
      moved: false,
    };
  };

  private readonly onPointerMove = (event: FederatedPointerEvent) => {
    const drag = this.dragState;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.global.x - drag.lastX;
    const dy = event.global.y - drag.lastY;
    if (!drag.moved
      && Math.hypot(event.global.x - drag.startX, event.global.y - drag.startY) > DRAG_THRESHOLD_PX) {
      drag.moved = true;
    }
    if (drag.moved) {
      this.camera.panBy(dx, dy);
    }
    drag.lastX = event.global.x;
    drag.lastY = event.global.y;
  };

  private readonly onPointerUp = (event: FederatedPointerEvent) => {
    const drag = this.dragState;
    this.dragState = null;
    if (drag && !drag.moved && event.target === this.app.stage) {
      // 点击空白：取消选中；恒星系层双击空白返回银河。
      this.callbacks.onSelectSystem(null);
      this.callbacks.onSelectPlanet(null);
      this.callbacks.onSelectFleet(null);
      if (this.focusedSystemId) {
        const now = performance.now();
        if (this.lastTapTarget === '__space__' && now - this.lastTapAt < DOUBLE_TAP_MS) {
          this.callbacks.onExitToGalaxy();
        }
        this.lastTapAt = now;
        this.lastTapTarget = '__space__';
      }
    }
  };

  /**
   * 从恒星系拉远回到银河时的镜头衔接：
   * 初始落在原恒星系近景，再平滑外退到包含该恒星系周边航道的舒适视野。
   */
  prepareEntryFromSystem(systemId: string) {
    if (!this.galaxy) {
      this.pendingEntrySystemId = systemId;
      return;
    }
    this.applyEntryFromSystem(systemId);
  }

  /** 银河层自适应钻入恒星系的缩放阈值（兼顾大小银河图，确保放大 2~3 次即可进入蓄力）。 */
  private enterSystemZoomThreshold(): number {
    return Math.max(1.6, Math.min(ENTER_SYSTEM_ZOOM, this.galaxyFitZoom * 2.2));
  }

  private applyEntryFromSystem(systemId: string) {
    const system = this.galaxy?.systems?.find((s) => s.system_id === systemId);
    if (!system?.position) {
      if (this.galaxy) {
        const rect = galaxyWorldRect(this.galaxy);
        this.camera.jumpTo({
          x: rect.x + rect.width / 2,
          y: rect.y + rect.height / 2,
          zoom: this.galaxyFitZoom,
        });
      }
      return;
    }
    const enterZoom = this.enterSystemZoomThreshold();
    const endZoom = Math.min(enterZoom * 0.85, Math.max(this.galaxyFitZoom * 1.25, 1.25));
    if (this.frozen) {
      this.camera.jumpTo({ x: system.position.x, y: system.position.y, zoom: endZoom });
      return;
    }
    const startZoom = Math.max(endZoom * 1.45, enterZoom * 0.96);
    this.camera.jumpTo({ x: system.position.x, y: system.position.y, zoom: startZoom });
    this.camera.flyTo({ x: system.position.x, y: system.position.y, zoom: endZoom }, 420);
  }

  private scheduleClearScaleCharge() {
    if (this.scaleChargeClearTimer !== null) window.clearTimeout(this.scaleChargeClearTimer);
    this.scaleChargeClearTimer = window.setTimeout(() => {
      this.scaleChargeClearTimer = null;
      this.callbacks.onScaleChargeChange?.(null);
    }, 360);
  }

  private readonly onWheel = (event: WheelEvent) => {
    if (!isCanvasWheelEligible(event, this.app.canvas)) return;
    event.preventDefault();
    const deltaY = normalizeWheelDeltaY(event);
    const factor = Math.exp(-deltaY * 0.0016);
    const rect = this.app.canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const viewport = this.viewport();
    const nowMs = performance.now();

    if (this.focusedSystemId) {
      // 2D 恒星系层：缩小越过阈值需轻微蓄力后返回银河（?freeze=1 禁用自动切层）。
      const atExitBoundary = factor < 1 && this.camera.zoom * factor < this.systemFitZoom * EXIT_SYSTEM_ZOOM_RATIO;
      if (atExitBoundary && !this.frozen) {
        const res = this.scaleCharger.feed({
          deltaY,
          atBoundary: true,
          boundaryDirection: 'out',
          nowMs,
          frozen: this.frozen,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
        });
        if (res.triggered) {
          this.callbacks.onScaleChargeChange?.(null);
          this.callbacks.onExitToGalaxy();
          return;
        }
        if (res.progress > 0.08) {
          this.callbacks.onScaleChargeChange?.({ progress: res.progress, direction: 'out' });
          this.scheduleClearScaleCharge();
        }
        return;
      }
      this.scaleCharger.reset();
      this.callbacks.onScaleChargeChange?.(null);
      this.camera.zoomAt(sx, sy, factor, viewport);
      return;
    }

    this.camera.zoomAt(sx, sy, factor, viewport);
    // 银河层：放大越过阈值且指针附近或已选中某已发现恒星系 → 蓄力后顺滑切入该系。
    if (factor > 1 && !this.frozen) {
      const worldPoint = this.camera.screenToWorld(sx, sy, viewport);
      const snapDistance = ENTER_SYSTEM_SNAP_WORLD * (1 / Math.max(this.camera.zoom, 0.25)) * 3.2;
      let best: { id: string; d: number } | null = null;
      for (const [id, node] of this.systemNodes) {
        if (!node.system.discovered) continue;
        const d = Math.hypot(
          node.container.position.x - worldPoint.x,
          node.container.position.y - worldPoint.y,
        );
        if (d < snapDistance && (!best || d < best.d)) {
          best = { id, d };
        }
      }
      const selectedNode = this.selectedSystemId ? this.systemNodes.get(this.selectedSystemId) : undefined;
      const candidateId = best?.id ?? (selectedNode?.system.discovered ? this.selectedSystemId : null);
      const enterZoom = this.enterSystemZoomThreshold();
      const atEnterBoundary = Boolean(candidateId && this.camera.zoom >= enterZoom);
      const res = this.scaleCharger.feed({
        deltaY,
        atBoundary: atEnterBoundary,
        boundaryDirection: 'in',
        nowMs,
        frozen: this.frozen,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
      });
      if (res.triggered && candidateId) {
        this.callbacks.onScaleChargeChange?.(null);
        if (this.callbacks.onZoomIntoSystem) {
          this.callbacks.onZoomIntoSystem(candidateId);
        } else {
          this.callbacks.onEnterSystem(candidateId);
        }
        return;
      }
      if (res.progress > 0.08 && candidateId) {
        this.callbacks.onScaleChargeChange?.({ progress: res.progress, direction: 'in', systemId: candidateId });
        this.scheduleClearScaleCharge();
      } else {
        this.callbacks.onScaleChargeChange?.(null);
      }
    } else {
      this.scaleCharger.reset();
      this.callbacks.onScaleChargeChange?.(null);
    }
  };

  private bindPointerEvents() {
    this.app.stage.eventMode = 'static';
    this.app.stage.hitArea = this.app.screen;
    this.app.stage.on('pointerdown', this.onPointerDown);
    this.app.stage.on('pointermove', this.onPointerMove);
    this.app.stage.on('pointerup', this.onPointerUp);
    this.app.stage.on('pointerupoutside', this.onPointerUp);
    this.app.canvas.addEventListener('wheel', this.onWheel, { passive: false });
  }

  private unbindPointerEvents() {
    this.app.stage.off('pointerdown', this.onPointerDown);
    this.app.stage.off('pointermove', this.onPointerMove);
    this.app.stage.off('pointerup', this.onPointerUp);
    this.app.stage.off('pointerupoutside', this.onPointerUp);
    this.app.canvas.removeEventListener('wheel', this.onWheel);
  }

  // ---------- 帧循环 ----------

  private readonly tick = (ticker: { deltaMS: number }) => {
    if (this.disposed) {
      return;
    }
    const dt = ticker.deltaMS;
    if (!this.frozen) {
      this.elapsedMs += dt;
      this.camera.update(dt);
    }

    // 相机 → 世界变换
    this.world.position.set(
      -this.camera.x * this.camera.zoom + this.app.screen.width / 2,
      -this.camera.y * this.camera.zoom + this.app.screen.height / 2,
    );
    this.world.scale.set(this.camera.zoom);

    // 背景视差
    const [far, near] = this.background.children;
    if (far instanceof TilingSprite && near instanceof TilingSprite) {
      far.tilePosition.set(-this.camera.x * 0.12, -this.camera.y * 0.12);
      near.tilePosition.set(-this.camera.x * 0.3, -this.camera.y * 0.3);
    }

    // 恒星呼吸
    const t = this.elapsedMs / 1000;
    if (this.galaxyLayer.visible) {
      this.systemNodes.forEach((node) => {
        const pulse = 1 + 0.08 * Math.sin(t * 1.6 + node.pulsePhase);
        const scale = systemGlyphScale(node.system);
        node.glow.scale.set((STAR_CORE_RADIUS * 6.4 * scale * pulse) / 64);
        if (node.spike) {
          node.spike.scale.set((STAR_CORE_RADIUS * 4.4 * scale * (0.96 + 0.05 * Math.cos(t * 1.9 + node.pulsePhase))) / 64);
        }
        // 文字保持屏幕空间大小（随缩放反向缩放），缩得过小则隐藏
        node.label.visible = this.camera.zoom > 0.45;
        const inv = 1 / Math.max(this.camera.zoom, 0.2);
        node.label.scale.set(inv);
      });

      // 和平航道环境能量光流（frozen 时保持确定性位置）
      if (!this.frozen) {
        this.ambientLaneDots.forEach((dot) => {
          const p = ((t / AMBIENT_LANE_TRAVEL_SECONDS) + dot.phase) % 1;
          dot.sprite.position.set(
            dot.lane.from.x + (dot.lane.to.x - dot.lane.from.x) * p,
            dot.lane.from.y + (dot.lane.to.y - dot.lane.from.y) * p,
          );
          dot.sprite.alpha = Math.sin(Math.PI * p) * 0.45;
        });
      }

      // 舰队徽标：attacking 红色脉冲（alpha/缩放 sin），idle 静止微光
      this.fleetBadgeNodes.forEach((node) => {
        if (node.presence.attacking === 0) {
          return;
        }
        const pulse = 1 + 0.16 * Math.sin(t * 4 + node.pulsePhase);
        node.pulseTarget.scale.set(pulse);
        node.glow.alpha = 0.54 + 0.3 * Math.sin(t * 4 + node.pulsePhase);
      });

      // 舰队/星系选中环：轻盈旋转与呼吸（frozen 门控，截图基线稳定）
      if (!this.frozen) {
        this.fleetBadgeNodes.forEach((node) => {
          if (!node.ring.visible) {
            return;
          }
          const pulse = 1 + 0.06 * Math.sin(t * 3 + node.pulsePhase);
          node.ring.scale.set(pulse);
          node.ring.rotation = t * 0.45;
        });
        this.systemNodes.forEach((node) => {
          if (node.ring.visible) {
            node.ring.alpha = 0.78 + 0.22 * Math.sin(t * 2.6);
            node.ring.rotation = t * 0.32;
          }
        });
      }

      // 战火航线：亮点沿定向航线循环流动（两端渐隐），frozen 时 t 冻结保持静止
      this.warLaneDots.forEach((dot) => {
        const p = ((t / WAR_LANE_TRAVEL_SECONDS) + dot.phase) % 1;
        dot.sprite.position.set(
          dot.lane.from.x + (dot.lane.to.x - dot.lane.from.x) * p,
          dot.lane.from.y + (dot.lane.to.y - dot.lane.from.y) * p,
        );
        dot.sprite.alpha = Math.sin(Math.PI * p) * 0.92;
      });

      // 跃迁光点：位置由 transit 进度驱动（rebuild 时定位），此处只做 glow 呼吸
      this.transitDotNodes.forEach((node) => {
        const pulse = 1 + 0.18 * Math.sin(t * 5 + node.pulsePhase);
        node.glow.scale.set(0.2 * pulse);
      });
    }

    // 行星公转（系内层）
    if (this.systemLayer.visible && this.focusedSystemId) {
      const origin = this.systemWorldPosition(this.focusedSystemId, null);
      const inv = 1 / Math.max(this.camera.zoom, 0.2);
      this.planetNodes.forEach((node) => {
        const periodDays = node.layout.planet.orbit?.period_days;
        // period_days 以"天"为单位太大，映射为 40~120s 一圈的观赏速度。
        const secondsPerOrbit = typeof periodDays === 'number' && periodDays > 0
          ? Math.min(Math.max(periodDays / 3, 40), 180)
          : 60 + node.layout.orbitRadius * 0.35;
        if (!this.frozen) {
          node.layout.angle += (dt / 1000) * ((Math.PI * 2) / secondsPerOrbit);
        }
        const px = origin.x + Math.cos(node.layout.angle) * node.layout.orbitRadius;
        const py = origin.y + Math.sin(node.layout.angle) * node.layout.orbitRadius * 0.98;
        node.container.position.set(px, py);
        // 标签保持屏幕空间大小
        node.label.scale.set(inv);
      });
      if (this.systemSelectionRing && this.selectedPlanetId) {
        const selectedNode = this.planetNodes.find(
          (node) => node.layout.planet.planet_id === this.selectedPlanetId,
        );
        if (selectedNode) {
          this.systemSelectionRing.position.set(
            selectedNode.container.position.x + selectedNode.layout.radius,
            selectedNode.container.position.y + selectedNode.layout.radius,
          );
        }
        // 行星选中环：轻盈旋转与呼吸（frozen 冻结供截图基线）
        if (!this.frozen && this.systemSelectionRing.visible) {
          this.systemSelectionRing.alpha = 0.78 + 0.22 * Math.sin(t * 2.6);
          this.systemSelectionRing.rotation = t * 0.38;
        }
      }
    }
  };

  // ---------- 工具 ----------

  /** 调试/自动化测试：恒星系当前屏幕坐标（银河层）。 */
  systemScreenPosition(systemId: string) {
    const node = this.systemNodes.get(systemId);
    if (!node) {
      return null;
    }
    return this.camera.worldToScreen(
      node.container.position.x,
      node.container.position.y,
      this.viewport(),
    );
  }

  /** 调试/自动化测试：行星当前屏幕坐标（恒星系层）。 */
  planetScreenPosition(planetId: string) {
    const node = this.planetNodes.find((n) => n.layout.planet.planet_id === planetId);
    if (!node) {
      return null;
    }
    return this.camera.worldToScreen(
      node.container.position.x,
      node.container.position.y,
      this.viewport(),
    );
  }

  private viewport(): ViewportSize {
    return { width: this.app.screen.width, height: this.app.screen.height };
  }

  private fitZoom(worldWidth: number, worldHeight: number, fill: number) {
    const { width, height } = this.viewport();
    return Math.min(width / Math.max(worldWidth, 1), height / Math.max(worldHeight, 1)) * fill;
  }

  private systemWorldPosition(systemId: string, system: SystemView | null) {
    if (system?.position) {
      return { x: system.position.x, y: system.position.y };
    }
    const fromGalaxy = this.galaxy?.systems?.find((s) => s.system_id === systemId)?.position;
    if (fromGalaxy) {
      return { x: fromGalaxy.x, y: fromGalaxy.y };
    }
    return { x: this.camera.x, y: this.camera.y };
  }
}

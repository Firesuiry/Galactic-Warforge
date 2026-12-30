import { surfaceFace, surfaceOffset } from '@shared/surface';
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { GTAOPass } from 'three/examples/jsm/postprocessing/GTAOPass.js';
import { SMAAPass } from 'three/examples/jsm/postprocessing/SMAAPass.js';
import { createPlanetSurface, updatePlanetSurface, updatePlanetSurfaceTime, updatePlanetSurfaceView, disposePlanetSurface, setPlanetSurfaceFog, setPlanetSurfaceAnisotropy, setPlanetSurfaceQuality } from './three/terrain';
import { IndustrialModels } from './three/industrial-models';
import { CombatEffects, specsFromCombatEvent, type CombatPoint } from './three/combat-effects';
import { createSpace } from './three/space';
import { createClouds, disposeClouds, PLANETARY_WIND, updateClouds } from './three/clouds';
import { createSkyEnvironment, skyIblObserver, type AtmosphereBiome } from './three/atmosphere';
import { AtmosphericFog, canReceiveFog } from './three/atmospheric-fog';
import {
  CameraMotion,
  cinematicFovForAltitude,
  cinematicTiltForAltitude,
  computeBlendedLookTarget,
  computeOrbitBlend,
  computeWheelZoomFactor,
  EASING,
  MAX_CAMERA_TILT,
  MOTION,
  type MotionOutput,
} from './three/camera-motion';
import {
  computeCursorAnchoredZoomDelta,
  computeSurfaceArcballDragDelta,
  resolveAnchoredZoomTilt,
  SphereCameraController,
  type CameraControllerInput,
  type CameraControllerStepOutput,
  type PlanetCameraPoseInput,
} from './three/camera-controller';
import { ENVIRONMENT, LIGHTING_CALIBRATION, SUN_RIG } from './three/palette';
import { hardenBloomHighPass, hardenOutputPass } from './three/post/bloom-guard';
import { GradePass } from './three/post/grade-pass';
import { SunFlare } from './three/post/sun-flare';
import { aoDepthBoundToReadBuffer, bindAoDepth } from './three/post/ao-depth';
import { useDeterministicAoNoise } from './three/post/ao-noise';
import { AoProbe, type AoStats } from './three/post/ao-probe';
import { computeObliqueShadowFrustum } from './three/post/shadow-frustum';
import { isSoftwareWebGLRenderer, readPlanetRenderQuality, renderQualitySettings, syncDocumentRenderQuality, type PlanetRenderQuality, type PlanetRenderSettings } from './three/render-quality';
import { tileNormal, tileQuad, normalTile, tileFrame, surfaceTileSize } from './three/projection';
import { groundViewAtAltitude } from './planet-three-status';
import { ghostArrowGeometry, ghostArrowTransform, sorterGhostArrowGeometry } from './three/ghost-arrow';
import { SORTER_GHOST_COLOR, SorterRigs, groundBuildingMap, type SorterTransferFlash } from './three/sorter-rig';
import { createOreDeposit, disposeOreDeposits, preloadOreRocks, setOreDepositTime } from './three/ore-deposits';
import { createSurfaceDressing, disposeSurfaceDressing, dressingVisibleAt } from './three/surface-dressing';
import { getLoadedRockMeshes, scheduleDeferredRockMeshes, type RockMeshAsset } from './three/terrain/rock-meshes';
import { createLocalSurface } from './three/local-surface';
import { IndustrialActivity, type ActivitySource } from './three/industrial-activity';
import { StaticBatches } from './three/static-batches';
import { DynamicBatches } from './three/dynamic-batches';
import { StatusLights } from './three/status-lights';
import { onIndustrialMaterialsReady, setIndustrialTileScale } from './three/industrial-materials';
import { setIndustrialAnisotropy } from './three/industrial-surfaces';
import { ConveyorGeometry, setConveyorAnisotropy, updateConveyorShaderTime } from './three/conveyor-geometry';
import { BELT_LEVEL_HEIGHT, MAX_BELT_ELEVATION, beltElevation } from './logistics-tier';
import { LogisticsDirectionMarks, disposeLogisticsTextures } from './three/logistics-marks';
import { beltDeadEnds } from './sorter-filter';
import { blockedBeltMarks } from './belt-blocked-marks';
import { logisticsArrows, stepTile, buildGhostDirection, directionVector, isCardinalDirection, sorterGhostDirections, type CardinalDirection } from './logistics-direction';
import { resolveCollectorBeltStart } from './belt-stroke';
import { assessBuildTiles, shouldBlockBuildLocally } from './build-workflow';
import { isPowerPoleBuilding, POWER_POLE_DEFAULT_SPACING } from './chain-build';
import { describeMiningCoverage } from './mining-coverage';
import type { OptimisticBuild, OptimisticDemolish } from './optimistic-actions';
import { PointerPress } from './pointer-press';
import type { AlertEntry, Building, CatalogView, FogMapView, ItemInventory, PlanetNetworksView, PlanetOverviewView, PlanetRuntimeView, PlanetSceneView, Position, Unit } from '@shared/types';
import { getBuildingCatalogEntry, getBuildingFootprint, getFogState, getItemCatalogEntry, getItemDisplayName, getTerrainTile, type PlanetLayerVisibility, type PlanetRenderView, type SelectedEntity, type TilePoint } from './model';
import { getItemColorValue } from './item-colors';
import { isOwnStalledBuilding } from './power-status';
import { FACTION_COLOR, unitFaction, type UnitFaction } from './rts-commands';
import { describeAutoHaul, haulPhaseLabel, transportCargo, transportHaulMode, transportHaulTask } from './transport-haul';
import { subscribeCommandMarkers } from './command-markers';
import { CommandMarkerMeshes, type OrderPathKind, type OrderPathPreview } from './three/command-marker-meshes';
import { VfxLayer } from './three/vfx';
import { BuildGhostHolo, type DemolishTarget, type PathGhostItem, type PowerLinkEndpoint, type SorterDragArcSpec } from './three/vfx/build-ghost-holo';
import { OptimisticVfx } from './three/vfx/optimistic-vfx';
import type { ParticleSystem } from './three/vfx/particles';
import { hashUnitId, squadLayouts, unitHeading, unitSways } from './three/unit-formation';
import { UnitMotionEngine, type UnitAuthoritativeInput, type UnitMotionSample, type UnitMotionWorld } from './three/unit-motion';
import { subscribeOptimisticMove } from './optimistic-move';
import { buildSelectionItems, buildMarqueeCandidates, buildHoloTasks, buildSupplyAuras, buildPowerGridLinks, buildLogisticsHubs, buildLogisticsUnits } from './three/vfx/scene-bridge';
import { ribbonGeometry } from './three/surface-ribbon';
import { ConstructionProgressOverlay, DetectionOverlay, RangeCircleOverlay, constructionBarProgress, footprintCenterTile, type RangeCircleItem } from './three/tactical-overlays';
import { buildingCoveringTile } from './three/pick-targets';
import { resolveGhostRangeCircles, resolveSelectedCombatRange } from './range-circles';
import type { BattleEvent } from '@/engine/battle-events';
import type { PlanetInteractionMode } from './store';

/**
 * 点选回调的附加信息（§3.5）：`offscreen` = 按格派发时目标格不在视野内（场景已聚焦）；
 * `buildingId` = 命中的高架带（场景侧负责在拾取时给出，消费端直接按 id 选中）。
 */
export interface PickMeta { offscreen: boolean; buildingId?: string; /** 触发这次派发的鼠标键：0 = 左键、2 = 右键（情境指令）。 */ button?: 0 | 2 }

export interface PlanetThreeData {
  planet: PlanetRenderView;
  fog?: FogMapView | PlanetSceneView;
  overview?: PlanetOverviewView;
  runtime?: PlanetRuntimeView;
  /** 服务端每秒 tick 速率（/games/current max_tick_rate，驱动本地预测步进速度）。 */
  tickRate?: number;
  networks?: PlanetNetworksView;
  catalog?: CatalogView;
  playerId?: string;
  /** 黑雾是否对当前玩家敌对（summary 玩家 dark_fog.hostile）：决定黑雾单位涂装。 */
  darkFogHostile?: boolean;
  /** 玩家背包：建造预览缺料时标红。 */
  inventory?: ItemInventory;
  /** 发令者未绑定机甲：建造预览直接标红并给「先去接管」。 */
  mechaUnbound?: boolean;
  /** 服务端当前仍成立的产线告警：`belt_blocked` 指向带格，画红色短杠（试玩 1016 B1）。 */
  alerts?: AlertEntry[];
}
/** 拖拽铺带的一格（第 19 轮契约 §3.5）：方向缺省时按相邻格推，高度缺省 0。 */
export interface BeltDragCell { tile: TilePoint; direction?: CardinalDirection; elevation?: number }

/** 分拣器（含集装分拣器），不含分流器：由 `SorterRigs` 画，不走 IndustrialModels。 */
function isSorter(building: Pick<Building, 'type' | 'sorter' | 'splitter'>) {
  return !building.splitter && (Boolean(building.sorter) || /sorter/.test(building.type));
}

export interface PlanetThreeInteraction {
  selected: SelectedEntity | null;
  /** 多选单位（框选/编队/双击同类）：每个单位画一个选中标记。 */
  selectedUnits?: string[];
  hoveredTile: TilePoint | null;
  interactionMode: PlanetInteractionMode;
  layers: PlanetLayerVisibility;
}
const RADIUS = 100;
const CAMERA_CHANGE_THROTTLE_MS = 50;
const refIds = new WeakMap<object, number>();
let nextRefId = 1;
/** 对象引用 → 稳定编号（签名里代替大数组内容）。 */
function refId(value: object | undefined | null) {
  if (!value) return 0;
  let id = refIds.get(value);
  if (!id) { id = nextRefId++; refIds.set(value, id); }
  return id;
}
const FRONT = new THREE.Vector3(0, 0, 1);
/** 单位朝向/行军摆动的局部轴（每帧复用，不新建对象）。 */
const UP_AXIS = new THREE.Vector3(0, 1, 0);
const RIGHT_AXIS = new THREE.Vector3(1, 0, 0);
const FORWARD_AXIS = new THREE.Vector3(0, 0, 1);
/** 星球球心（世界原点）：太阳光晕的遮挡测试用。 */
const PLANET_CENTER = new THREE.Vector3(0, 0, 0);
/** 传送带 ghost 的流向箭头色（沿用旧版的琥珀色）。 */
const GHOST_ARROW_COLOR = '#ffd76a';
/** 传送带 ghost 箭头相对旧版缩小到 .5 倍：细箭头只作流向提示，不抢带体本身。 */
const GHOST_BELT_ARROW_SCALE = .5;
/** 分拣器 ghost 的扫描跨度（契约 §1：所有档位 1–3 格）。 */
const SORTER_GHOST_RANGE = 3;

/**
 * 地图上的移动实体（单位/物流）渲染状态：
 * - `yaw/yawTarget`：局部 +Z 朝向的平滑偏航（部队观感，0 = 朝南）；
 * - `sway`：行军摆动幅度系数（人形 1、载具 0）；
 * - `pitch`：当前已叠加的前后倾角（摆动按增量后乘，避免与 up 纠正叠加漂移）；
 * - `phase`：id 哈希的摆动/抖动相位。
 */
interface MovingEntry {
  group: THREE.Group;
  target: THREE.Vector3;
  signature: string;
  baseScale: THREE.Vector3;
  /** 对应 planet.units 中的单位 ID（由 UnitMotionEngine 驱动球面平滑移动与本地预测）。 */
  unitId?: string;
  yaw?: number;
  yawTarget?: number;
  sway?: number;
  pitch?: number;
  phase?: number;
  bar?: { bg: THREE.Sprite; fg: THREE.Sprite; tag?: THREE.Sprite };
  operatorTag?: { sprite: THREE.Sprite; text: string };
  /** 飞行模式底部推进器微光（按需创建，贴地/冻结时隐藏）。 */
  thruster?: THREE.Mesh;
}

/** 相邻两格的行进方向（拖拽路径缺方向时补）。跨面边界上 dx/dy 不是 ±1，按主轴取近似。 */
function stepDirection(from: TilePoint, to: TilePoint): CardinalDirection | null {
  const dx = to.x - from.x, dy = to.y - from.y;
  if (dx === 0 && dy === 0) return null;
  return Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? 'east' : 'west') : (dy > 0 ? 'south' : 'north');
}
/** Presentation only: all entities and terrain are sourced from player-visible server views. */
export class PlanetThreeScene {
  private readonly scene = new THREE.Scene();
  private readonly world = new THREE.Group();
  private readonly content = new THREE.Group();
  private readonly marks = new THREE.Group();
  private readonly camera = new THREE.PerspectiveCamera(43, 1, 1, 3000);
  private readonly renderer: THREE.WebGLRenderer;
  private readonly raycaster = new THREE.Raycaster();
  private readonly surface: THREE.Mesh<THREE.SphereGeometry, THREE.MeshStandardMaterial>;
  private readonly observer: ResizeObserver;
  private data?: PlanetThreeData;
  private interaction?: PlanetThreeInteraction;
  private frame = 0;
  private destroyed = false;
  private altitude = 300;
  /** 左键按下/抬起与指针捕获（画布外抬起、捕获丢失等异常序列的兜底收尾）。 */
  private readonly press: PointerPress;
  private readonly composer: EffectComposer;
  private readonly bloom: UnrealBloomPass;
  /** GTAO（环境光遮蔽）：low 档禁用，balanced 半分辨率，high 全分辨率。 */
  private readonly gtao: GTAOPass;
  /** AO 验收探针（只读，见 aoStats）。 */
  private readonly aoProbe = new AoProbe();
  /** 调色（显示空间）：lift/gamma/gain、饱和、对比、分离色调、暗角、颗粒。 */
  private readonly grade: GradePass;
  /** SMAA：samples == 0（low 档）时给后处理链补抗锯齿。 */
  private readonly smaa: SMAAPass;
  /** 太阳镜头光晕（high 档）。 */
  private readonly flare: SunFlare;
  /** 天空 IBL：只在换星球 / 换档位时重建（不逐帧）。 */
  private environment: THREE.WebGLRenderTarget | null = null;
  /** IBL 的烘焙观察点（地表上方，见 rebuildEnvironment）。 */
  private readonly environmentObserver = new THREE.Vector3(0, 0, RADIUS + 3.5);
  /** 当前档位的完整设置（render-quality.ts），构造与 updateQuality 共用。 */
  private settings: PlanetRenderSettings;
  /** 是否运行在软件 WebGL（SwiftShader / llvmpipe）回退下。 */
  private readonly softwareRenderer: boolean;
  /** 当前行星的大气群落（换星球时同步天空/雾/IBL/太阳色）。 */
  private atmosphereBiome: AtmosphereBiome = 'temperate';
  /** 当前实际生效的硬件各向异性上限（按画质档位与 GPU `getMaxAnisotropy()` 夹紧）。 */
  private effectiveAnisotropy = 8;
  /** 最近一次阴影视锥标定参数（供 `lightingDebug()` 遥测输出）。 */
  private shadowDebug = { range: 20, texelWorld: 0.01, normalBias: 0.015, mapSize: 2048, forwardBias: 0, radius: 2.0 };
  /** 贴地半球光（方向严格对齐局部地表天顶 +Z，冷天光补阴影 + 沉稳矿岩地表反弹）。 */
  private readonly hemisphere = new THREE.HemisphereLight(0x8fbef0, 0x333840, SUN_RIG.hemiIntensity);
  /** 掠射冷钢蓝轮廓光（位于地表切平面上方 ~15°、背对主光一侧，为建筑/机甲暗面勾出冷钢轮廓）。 */
  private readonly rimLight = new THREE.DirectionalLight(ENVIRONMENT.rim, SUN_RIG.rimIntensity);
  /** 空气透视雾（自定义 fog chunk）：颜色取视线方向的地平线色 + 朝向太阳的内散射。 */
  private readonly fog: AtmosphericFog;
  /** 贴地天空穹顶（物理天空 / 太空背景，按相机高度过渡）。 */
  private sky!: ReturnType<typeof createSpace>['sky'];
  /** 全球视角的散射壳（挂 world，随星球旋转）。 */
  private atmosphereShell!: ReturnType<typeof createSpace>['shell'];
  private readonly industrial = new IndustrialModels();
  private readonly staticBatches = new StaticBatches();
  private readonly dynamicBatches = new DynamicBatches();
  private readonly conveyors = new ConveyorGeometry();
  /** 门控式分拣器：全部分拣器共用十几个 InstancedMesh，臂长按真实取/放端点伸展（第 19 轮 §4.1）。 */
  private readonly sorterRigs = new SorterRigs();
  /** 建造预览：分拣器 ghost（同一套 rig，半透明，循环演示一次搬运）与铺带 ghost（含坡道/桥墩，按将要建成的样子画）。 */
  private readonly sorterGhost = new SorterRigs({ ghost: true });
  /** 本次 setData 的地面占用图（实物分拣器与分拣器 ghost 共用，悬停时不再重建）。 */
  private groundMap?: ReadonlyMap<string, Building>;
  private readonly conveyorGhost = new ConveyorGeometry({ ghost: true });
  /** 分拣器/分流器顶面方向箭头（全网络合并 1 draw）+ 过滤物品标签。 */
  private readonly logisticsMarks = new LogisticsDirectionMarks();
  private lastVisibleBuildings: Building[] = [];
  private readonly activity = new IndustrialActivity(this.world, RADIUS);
  // 太阳：黄金时刻暖琥珀主光（~29° 仰角，1.8× 建筑长阴影），搭配冷钢蓝轮廓光与接地 IBL 雕塑工厂群宏伟体量。
  private readonly sunlight = new THREE.DirectionalLight(ENVIRONMENT.sun, SUN_RIG.sunIntensity);
  private clouds!: ReturnType<typeof createClouds>;
  private dressing?: THREE.Group;
  private dressingSignature = '';
  private dressingRocks: RockMeshAsset[] = [];
  private readonly dressingTime = { value: 0 };
  private localSurface: ReturnType<typeof createLocalSurface> = null;
  private localSurfaceKey = '';
  /** 战术叠加层输入签名（悬停/选中/图层/数据未变时跳过重建）。 */
  private tacticalOverlaySignature = '';
  private groundView = false;
  private tilt = .65;
  /** 用户主动设定的基准俯仰角（近地自动俯仰曲线以此为基准，拉远后平滑复原）。 */
  private baseTilt = .65;
  /**
   * 镜头手感（3A §9 + AAA 球面阻尼）：只服务 UI 输入路径（拖拽惯性 / 滚轮 / 缩放、回家、全球按钮）。
   * 测试钩子与夹具仍走立即生效的 focus/zoom/setAltitude/orbit，不经过这里。
   */
  private readonly motion = new CameraMotion();
  private readonly motionOut: MotionOutput = {};
  /** AAA 球面相机连续控制器：WASD/方向键大圆平移、Q/E/Z/C 偏航、RMB/MMB 俯仰与环视。 */
  private readonly cameraController: SphereCameraController;
  private readonly controllerOut: CameraControllerStepOutput = {};
  /** 滚轮缩放光标 NDC 锚点：在平滑缩放补间期间保持光标下地形点零漂移。 */
  private wheelAnchorNdc: { x: number; y: number } | null = null;
  /** 相机状态变更回调（驱动小地图实时准星与视野椭圆）。 */
  private onCameraChangeCb: ((state: { lookAt: TilePoint | null; fovRadius: number; altitude: number }) => void) | null = null;
  private onTiltChangeCb: ((baseTilt: number) => void) | null = null;
  private onDragStateChangeCb: ((dragging: boolean) => void) | null = null;
  private onMiddleClickCb: ((tile: TilePoint, buildingId?: string) => void) | null = null;
  private onContextClickCb: ((tile: TilePoint | null) => void) | null = null;
  private onMechaSyncTargetCb: ((unitId: string, tile: TilePoint) => void) | null = null;
  private lastRightPointerUpAt = -Infinity;
  private pointerDragging = false;
  private lastCameraEmitAt = 0;
  private lastCameraEmitSig = '';
  /** 大气壳太阳方向换算用的临时向量（每帧复用）。 */
  private readonly sunDirectionScratch = new THREE.Vector3();
  /** 拖拽角速度（rad/s），松手时交给惯性。 */
  private dragVelocity = { x: 0, y: 0, at: 0 };
  private readonly moving = new Map<string, MovingEntry>();
  /** 纯客户端单位本地预测 + 60fps 球面平滑插值与软纠偏引擎。 */
  private readonly unitMotion = new UnitMotionEngine();
  private readonly activeMoveTokens = new Map<string, string>();
  private lastMotionPlanetId = '';
  /** WASD 连续直控机甲状态（由 PlanetMapThree 实时写入，animate 帧循环按当前相机朝向喂入引擎）。 */
  private mechaDrive: { unitId: string; x: number; y: number } | null = null;
  /** 最近一次由 WASD 操控的机甲 ID（用于消费松键后的最终同步格与平滑镜头跟随）。 */
  private activeDirectMechaId: string | null = null;
  /** 是否启用机甲相机平滑跟随（WASD 按下自动开启，手动拖拽/方向键平移时自动让出控制权）。 */
  private followDirectMecha = false;
  private readonly staticEntities = new Map<string, { group: THREE.Group; signature: string }>();
  private readonly linkSignatures = new Map<string, string>();
  private frozen = new URLSearchParams(window.location.search).has('freeze');
  private readonly geometries = new Map<string, THREE.BufferGeometry>();
  private readonly materials = new Map<string, THREE.Material>();
  private readonly groupByLayer = new Map<string, THREE.Group>();
  private lastTime = 0;
  private quality = readPlanetRenderQuality();
  private cancelIdleGltf: (() => void) | null = null;
  private cancelDeferredRocks: (() => void) | null = null;
  private materialsPreloadTimer: ReturnType<typeof setTimeout> | null = null;
  private rocksLoadedOrScheduled = false;
  private readonly requestedGltfKeys = new Set<string>();
  private reloadModelsQueued = false;
  /** C2 战斗演出：弹道/枪口/命中/飘字/护盾波纹/爆炸/残骸（挂 world 随星球旋转）。 */
  private readonly combat = new CombatEffects(this.world, () => this.tileScale());
  /**
   * 3A 画质 VFX 层（vfx 分支）：GPU 粒子、战斗演出、工业氛围、施工全息、选中反馈、
   * 补给光环、镜头震动。全部由这一处接入，场景其余部分只调它的几个入口。
   */
  private vfx: VfxLayer;
  /** 上一帧的 VFX 数据（切档重建 VFX 层时用来恢复活动源/选中/施工，不丢一帧状态）。 */
  private lastVfxActivity: ActivitySource[] = [];
  /** 战斗事件总线 seq 去重（StrictMode 双挂载/多重转发只演出一次）。 */
  private lastBattleSeq = 0;
  /** 炮塔转向跟踪：模型拆出的独立炮管组 + 当前/目标偏航角。 */
  private turretAims: { id: string; group: THREE.Group; barrel: THREE.Object3D; yaw: number; targetYaw: number }[] = [];
  private aimRetargetAt = 0;
  /** 单位头顶 billboard 共享材质（destroy 时统一释放）。 */
  private readonly spriteMaterials = new Map<string, THREE.SpriteMaterial>();
  /** 低频变化的地表标记（补给光环、网格），按签名重建；hover/选中不触发。 */
  private readonly staticMarks = new THREE.Group();
  /** 缺电/停机建筑头顶的 billboard 角标（试玩 1010 F）：按建筑 id 复用，随数据增删。 */
  private readonly powerAlertMarks = new Map<string, THREE.Sprite>();
  private readonly powerAlertMarksGroup = new THREE.Group();
  private staticMarksSignature = '';
  /** 地表标记共享材质（按颜色/透明度缓存，色带几何每次重建、材质复用）。 */
  private readonly markMaterials = new Map<string, THREE.MeshBasicMaterial>();
  /** 运输机器人往返路线（选中时画起点→终点虚线）：签名驱动的独立层。 */
  private readonly haulRoutes = new THREE.Group();
  private haulRouteSignature = '';
  /** 阶段胶囊标签：随机器人移动每帧重贴位置（只重建于路线签名变化时）。 */
  private haulLabels: { sprite: THREE.Sprite; unitId: string }[] = [];
  /** 右键/军团命令落点反馈（涟漪/准星 + 测地线路径光束）。 */
  private readonly commandMarkers = new CommandMarkerMeshes(this.world, tile => this.data ? this.normal(tile.x, tile.y) : null, RADIUS, () => this.tileScale());
  private readonly unsubscribeCommandMarkers = subscribeCommandMarkers(spec => {
    if (this.destroyed) return;
    this.commandMarkers.spawnOrderFeedback({
      kind: spec.orderKind ?? spec.kind,
      target: spec.position,
      origins: spec.origins,
      frozen: this.frozen || this.reducedMotion.matches,
    });
  });
  private readonly unsubscribeOptimisticMove = subscribeOptimisticMove(event => {
    if (this.destroyed || !this.data) return;
    if (event.type === 'predict') {
      if (this.data.planet.planet_id !== event.planetId) return;
      const world = this.buildUnitMotionWorld();
      for (const unitId of event.unitIds) {
        const started = this.unitMotion.predictMove(unitId, event.target, world, event.commandId, this.frozen);
        if (started) this.activeMoveTokens.set(unitId, event.commandId);
      }
      return;
    }
    if (event.commandId === '*') {
      for (const unitId of event.unitIds ?? []) {
        const token = this.activeMoveTokens.get(unitId);
        if (token) {
          this.unitMotion.cancelPrediction(token);
          this.activeMoveTokens.delete(unitId);
        }
      }
      return;
    }
    this.unitMotion.cancelPrediction(event.commandId);
    for (const [unitId, token] of this.activeMoveTokens) {
      if (token === event.commandId) this.activeMoveTokens.delete(unitId);
    }
  });
  /** 3D 建筑全息建造预览（单建筑剪影、端口箭头、矿脉高亮、候选电网弧、多格路径、分拣器弧、拆除线框）。 */
  private readonly buildGhostHolo: BuildGhostHolo;
  /** 毫秒 0 乐观放置与拆除反馈层（弹性挤压落位、HDR 冲击波、焊接火花、故障消散）。 */
  private readonly optimisticVfx: OptimisticVfx;
  /** 多格路径 3D 全息预览（传送带 L 拐角拖拽 / Shift+拖拽链式建造）。 */
  private pathPreviewItems: PathGhostItem[] | null = null;
  /** 1-Gesture 分拣器拖拽连接弧预览。 */
  private sorterDragArcSpec: SorterDragArcSpec | null = null;
  /** 拆除模式框选批量高亮目标（空时自动高亮悬停己方建筑）。 */
  private demolishOverrideTargets: DemolishTarget[] | null = null;
  /** 乐观动作对账状态缓存（驱动 0ms 落位、拒单故障消散与拆除即时消隐）。 */
  private knownOptBuildStatus = new Map<string, 'pending' | 'rejected'>();
  private knownOptDemolishIds = new Set<string>();
  private hiddenDemolishIds = new Set<string>();
  /** 建造 ghost 朝向箭头（保留空组兼容销毁路径，实际预览全面交由 BuildGhostHolo 渲染）。 */
  private readonly ghostMarks = new THREE.Group();
  /**
   * 战术叠加（第 20 轮 R20-B，契约 D4）：建造 ghost 射程圈 / 选中防御建筑射程圈、
   * 侦测点脉冲圆环、施工脚手架上方进度条。几何按半径缓存、mesh 按 key 复用（ghost 移动只改朝向）。
   */
  private readonly rangeCircles = new RangeCircleOverlay(RADIUS);
  private readonly detectionMarks = new DetectionOverlay(RADIUS);
  private readonly constructionBars = new ConstructionProgressOverlay(RADIUS);
  /** 建筑状态灯（3A）：全场 2 个 InstancedMesh。 */
  private readonly statusLights = new StatusLights(() => this.tileScale());
  /** 拖拽铺带路径（PlanetMapThree 拖动时写入）：ghost 逐格显示方向与高度（坡道），松手清空。 */
  private beltDragPath: BeltDragCell[] = [];

  /** 第 19 轮契约 §3.5：每格带方向与高度；旧调用方只传格子时按相邻格推方向、高度 0。 */
  setBeltDragPath(path: readonly (BeltDragCell | TilePoint)[] | null) {
    this.beltDragPath = path ? path.map(cell => 'tile' in cell
      ? { tile: { x: cell.tile.x, y: cell.tile.y }, direction: cell.direction, elevation: cell.elevation }
      : { tile: { x: cell.x, y: cell.y } }) : [];
    if (!path) this.pathPreviewItems = null;
    this.updateBuildGhost();
  }
  /** 设置多格 3D 全息路径预览（带逐格合法/非法着色，供 L 传送带拖拽与 Shift+拖拽链建使用）。 */
  setPathPreview(items: readonly PathGhostItem[] | null) {
    this.pathPreviewItems = items && items.length > 0 ? [...items] : null;
    this.updateBuildGhost();
  }
  /** 设置 1-Gesture 分拣器拖拽能量弧预览（非空时自动压制单建筑幽灵）。 */
  setSorterDragArc(arc: SorterDragArcSpec | null) {
    this.sorterDragArcSpec = arc;
    this.updateBuildGhost();
  }
  /** 设置拆除模式批量高亮目标（框选拖拽时传入，松手传 null 恢复悬停单选高亮）。 */
  setDemolishHighlights(targets: readonly DemolishTarget[] | null) {
    this.demolishOverrideTargets = targets && targets.length > 0 ? [...targets] : null;
    this.updateBuildGhost();
  }
  /** 实时框选候选单位 3D 高亮（Shift+拖拽框选期间每帧/指针移动刷新）。 */
  setMarqueeUnitIds(unitIds: readonly string[]) {
    if (!this.data) return;
    if (unitIds.length === 0) {
      this.vfx.clearMarqueeHighlights();
      return;
    }
    this.vfx.syncMarqueeHighlights(buildMarqueeCandidates(this.data, unitIds), this.data.planet.surface.face_size);
  }
  /** 同步 0ms 乐观建造/拆除状态到 3D 乐观特效层与实体显隐。 */
  syncOptimisticActions(
    builds: readonly OptimisticBuild[],
    demolishes: readonly OptimisticDemolish[],
  ) {
    if (!this.data) return;
    const faceSize = this.data.planet.surface.face_size;
    const activeBuildIds = new Set<string>();
    const newSpecs: {
      id: string;
      buildingType: string;
      tile: TilePoint;
      footprint: { width: number; height: number };
      rotation: number;
      elevation: number;
      faceSize: number;
    }[] = [];

    for (const entry of builds) {
      activeBuildIds.add(entry.id);
      const prevStatus = this.knownOptBuildStatus.get(entry.id);
      if (!prevStatus) {
        this.knownOptBuildStatus.set(entry.id, entry.status);
        if (entry.status === 'pending') {
          const catalogEntry = getBuildingCatalogEntry(this.data.catalog, entry.buildingType);
          const footprint = catalogEntry?.footprint ?? { width: 1, height: 1 };
          newSpecs.push({
            id: entry.id,
            buildingType: entry.buildingType,
            tile: entry.tile,
            footprint,
            rotation: entry.rotation,
            elevation: entry.elevation,
            faceSize,
          });
        }
      } else if (prevStatus === 'pending' && entry.status === 'rejected') {
        this.knownOptBuildStatus.set(entry.id, 'rejected');
        this.optimisticVfx.rejectPlacement(entry.id);
      }
    }

    if (newSpecs.length === 1) {
      this.optimisticVfx.spawnPlacement(newSpecs[0]);
    } else if (newSpecs.length > 1) {
      this.optimisticVfx.spawnBatchPlacement(newSpecs);
    }

    for (const [id] of [...this.knownOptBuildStatus.entries()]) {
      if (!activeBuildIds.has(id)) {
        this.knownOptBuildStatus.delete(id);
        this.optimisticVfx.confirmPlacement(id);
      }
    }

    const nextHidden = new Set<string>();
    const activeDemolishIds = new Set<string>();
    for (const entry of demolishes) {
      activeDemolishIds.add(entry.id);
      if (entry.status === 'pending') {
        nextHidden.add(entry.buildingId);
        if (!this.knownOptDemolishIds.has(entry.id)) {
          this.knownOptDemolishIds.add(entry.id);
          const existing = this.data.planet.buildings?.[entry.buildingId];
          const footprint = existing
            ? getBuildingFootprint(existing)
            : (getBuildingCatalogEntry(this.data.catalog, entry.buildingType ?? '')?.footprint ?? { width: 1, height: 1 });
          this.optimisticVfx.spawnDemolish({
            id: entry.id,
            buildingType: entry.buildingType ?? existing?.type ?? 'wind_turbine',
            tile: existing ? { x: Math.round(existing.position.x), y: Math.round(existing.position.y) } : entry.tile,
            footprint,
            rotation: existing ? Number(existing.rotation ?? 0) : 0,
            faceSize,
          });
        }
      }
    }
    for (const id of [...this.knownOptDemolishIds]) {
      if (!activeDemolishIds.has(id)) this.knownOptDemolishIds.delete(id);
    }

    let hiddenChanged = nextHidden.size !== this.hiddenDemolishIds.size;
    if (!hiddenChanged) {
      for (const id of nextHidden) {
        if (!this.hiddenDemolishIds.has(id)) { hiddenChanged = true; break; }
      }
    }
    if (hiddenChanged) {
      this.hiddenDemolishIds = nextHidden;
      this.buildEntities();
      this.fog.applyTo(this.world);
    }
  }
  /** 悬停拾取：建造/指令模式解析球面 0 节流 60fps 实时追踪，勘查模式走 rAF 合并。 */
  private hoverPoint: { x: number; y: number } | null = null;
  private hoverRaf = 0;
  private lastHover: TilePoint | null = null;
  private readonly reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  private readonly motionScratch = { from: new THREE.Vector3(), to: new THREE.Vector3(), up: new THREE.Vector3(), rotation: new THREE.Quaternion(), identity: new THREE.Quaternion(), yaw: new THREE.Quaternion(), pitch: new THREE.Quaternion(), roll: new THREE.Quaternion(), basis: new THREE.Matrix4(), baseQuat: new THREE.Quaternion(), camRight: new THREE.Vector3(), camUp: new THREE.Vector3(), worldInv: new THREE.Quaternion() };
  private readonly surfaceViewScratch = { sun: new THREE.Vector3(), camera: new THREE.Vector3(), inverse: new THREE.Quaternion() };
  /** 分拣器电磁夹抓放脉冲零分配消费队列与当前镜头聚焦法线（world 局部空间）。 */
  private readonly sorterFlashScratch: SorterTransferFlash[] = [];
  private readonly vfxFocusScratch = new THREE.Vector3(0, 0, 1);


  constructor(
    private readonly host: HTMLElement,
    /**
     * 点选回调。`offscreen` = 这次点击是「按格派发」（`clickTile`）且该格当时不在视野内，
     * 场景已把镜头聚焦过去；调用侧据此给玩家一条可见提示（试玩 1016 B4：不能静默丢弃）。
     */
    private readonly onPick: (tile: TilePoint, meta: PickMeta) => void,
    private readonly onHover: (tile: TilePoint | null) => void,
    /** 点击处不在星球表面（射线没打中球面）：调用侧给提示，避免「点了没反应」。 */
    private readonly onMiss?: () => void,
  ) {
    syncDocumentRenderQuality(this.quality);
    this.renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
    this.softwareRenderer = isSoftwareWebGLRenderer(this.renderer.getContext());
    const quality = renderQualitySettings(this.quality, window.innerWidth, window.devicePixelRatio, this.renderer.capabilities.maxSamples, { software: this.softwareRenderer });
    this.settings = quality;
    this.renderer.setPixelRatio(quality.pixelRatio);
    this.renderer.setClearColor('#030912');
    // 每帧自己重置绘制统计（composer 会多次 render，autoReset 只保留最后一趟的数字）。
    this.renderer.info.autoReset = false;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = LIGHTING_CALIBRATION.exposure;
    const shadowsEnabled = quality.shadowMapSize > 0;
    this.renderer.shadowMap.enabled = shadowsEnabled;
    // r186 起 PCFSoftShadowMap 已移除（会退化成 PCF 并打警告）；软阴影靠 PCF 的 shadowRadius。
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    // 空气透视雾 + 阴影边缘渐隐 + 程序化地表云影；scene.fog 只作 USE_FOG 编译开关。
    this.fog = new AtmosphericFog(this.quality);
    this.fog.setQuality(this.quality, quality.cloudShadows);
    this.scene.fog = this.fog.sceneFog;
    // 接地 PMREM IBL（含真实暗地表下半球反射），让金属/玻璃呈现清晰高光对比而不染青阴影。
    this.scene.environmentIntensity = LIGHTING_CALIBRATION.environmentIntensity;
    // Default-canvas antialiasing does not reach postprocessing render targets.
    // GTAO 需要 RenderPass 的深度纹理；带 MSAA 的目标在 r186 里深度不会解析回纹理，
    // 所以 composer 目标不开 MSAA（samples 恒 0），抗锯齿由后处理链末尾的 SMAA 负责。
    // 深度纹理给 GTAO 直接复用 RenderPass 的那一份：省掉 GTAO 自己再渲染一遍整棵树
    // （贴地机位约 280 次绘制）。composer 目标不开 MSAA 正是为了让深度能解析回纹理。
    const depthTexture = new THREE.DepthTexture(1, 1);
    depthTexture.type = THREE.UnsignedIntType;
    const renderTarget = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 0, depthTexture });
    this.composer = new EffectComposer(this.renderer, renderTarget);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    // 后处理链（3A §5）：AO → Bloom → Output（ACES + sRGB）→ 调色 →（samples==0）SMAA。
    // GTAO 用自带的深度/法线 GBuffer（构造时不传 depthTexture 即自动建）：
    // composer 目标的深度纹理在带 MSAA 时不解析，自带 GBuffer 与 MSAA 设置无关。
    this.gtao = new GTAOPass(this.scene, this.camera, 1, 1);
    // @types/three 的 GTAOPass 声明落后于 r186 实现（少了 ao/pd 参数），这里用实现里的方法配参。
    const gtao = this.gtao as unknown as {
      updateGtaoMaterial(parameters: Record<string, number>): void;
      updatePdMaterial(parameters: Record<string, number>): void;
      blendIntensity: number;
      output: number;
    };
    gtao.updateGtaoMaterial({ radius: .55, distanceExponent: 1.35, thickness: 1.25, distanceFallOff: 0.95, scale: 1.05 });
    gtao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 6, rings: 2, samples: 12 });
    // 降噪噪声换成固定种子（`fix/3a-freeze-determinism`）：GTAOPass 构造时用 Math.random()
    // 填 SimplexNoise 的置乱表，同一场景跨两次运行截图会差 2–18% 像素。冻结下画面必须是
    // 时间的纯函数；非冻结时观感不变（噪声只决定降噪采样的逐像素旋转角，图案不可见）。
    useDeterministicAoNoise(this.gtao as unknown as Parameters<typeof useDeterministicAoNoise>[0]);
    // 法线从深度重建（NORMAL_VECTOR_TYPE=0，同 three 自带 SSAOPass 的做法）：GTAO 不再需要
    // 自己那趟「法线 + 深度」预渲染，直接吃 RenderPass 的深度纹理。平直地表上重建法线足够，
    // 且与深度缓冲严格一致、不会漏 AO 缝。GTAOPass 没有公开参数，直接改它内部材质。
    //
    // 深度纹理**每帧**按 composer.readBuffer 重绑（见 animate）：composer 有两块 RT
    // （RT2 是 RT1 的 clone，深度纹理也是克隆），RenderPass 写的是当时的 readBuffer；
    // 构造时绑死 RT1 的深度会让 AO 永远读一块全 0 的纹理（审查 P1-3）。
    this.gtao.setGBuffer(depthTexture, undefined);
    const gtaoInternals = this.gtao as unknown as {
      gtaoMaterial: { defines: Record<string, number>; needsUpdate: boolean };
      pdMaterial: { defines: Record<string, number>; needsUpdate: boolean };
    };
    gtaoInternals.gtaoMaterial.defines.NORMAL_VECTOR_TYPE = 0;
    gtaoInternals.gtaoMaterial.needsUpdate = true;
    gtaoInternals.pdMaterial.defines.NORMAL_VECTOR_TYPE = 0;
    gtaoInternals.pdMaterial.needsUpdate = true;
    gtao.output = GTAOPass.OUTPUT.Default;
    gtao.blendIntensity = .85;
    this.gtao.enabled = quality.ao !== 'off';
    this.composer.addPass(this.gtao);
    // 选择性软拐点 HDR Bloom（threshold=1.2，smoothWidth=0.24 + 压低粗级 Mip 权重 + 随高度收敛）：
    // 只让真实 HDR 自发光（EMISSIVE_TIERS）产生丝滑电影光晕，400+ 大规模工厂远景保持宝石般锐利。
    this.bloom = new UnrealBloomPass(
      new THREE.Vector2(1, 1),
      LIGHTING_CALIBRATION.bloomStrength,
      LIGHTING_CALIBRATION.bloomRadius,
      LIGHTING_CALIBRATION.bloomThreshold,
    );
    const bloomInternals = this.bloom as unknown as {
      highPassUniforms?: { smoothWidth?: { value: number } };
      compositeMaterial?: { uniforms?: { bloomFactors?: { value: number[] } } };
    };
    if (bloomInternals.highPassUniforms?.smoothWidth) {
      bloomInternals.highPassUniforms.smoothWidth.value = LIGHTING_CALIBRATION.bloomSmoothWidth;
    }
    if (bloomInternals.compositeMaterial?.uniforms?.bloomFactors) {
      bloomInternals.compositeMaterial.uniforms.bloomFactors.value = [...LIGHTING_CALIBRATION.bloomMipFactors];
    }
    // 零额外 Pass 加固 Bloom 高通与 OutputPass：拦截 NaN/Inf 及 >16 极端 HDR 尖峰，防止单像素污染 5 级模糊金字塔。
    hardenBloomHighPass(this.bloom);
    this.bloom.enabled = quality.bloom;
    this.composer.addPass(this.bloom);
    const outputPass = new OutputPass();
    hardenOutputPass(outputPass);
    this.composer.addPass(outputPass);
    // 顺序修复：SMAA 必须在 GradePass 之前执行，避免胶片颗粒干扰边缘检测或被抗锯齿抹糊。
    this.smaa = new SMAAPass();
    this.smaa.enabled = quality.smaa;
    this.composer.addPass(this.smaa);
    this.grade = new GradePass({}, this.frozen);
    this.grade.enabled = quality.grade;
    this.grade.setChromaticAberration(quality.chromaticAberration);
    this.composer.addPass(this.grade);
    this.renderer.domElement.setAttribute('aria-label', '3D 行星地图：拖动旋转，滚轮缩放，点击地块操作');
    this.renderer.domElement.style.cssText = 'width:100%;height:100%;display:block;touch-action:none;outline:none';
    this.renderer.domElement.tabIndex = 0;
    host.appendChild(this.renderer.domElement);
    this.scene.add(this.world);
    this.world.add(this.content, this.staticMarks, this.marks);
    this.world.add(this.powerAlertMarksGroup);
    this.world.add(this.logisticsMarks.group, this.ghostMarks, this.haulRoutes, this.sorterGhost.group, this.conveyorGhost.group);
    this.world.add(this.rangeCircles.group, this.detectionMarks.group, this.constructionBars.group);
    this.surface = createPlanetSurface(RADIUS, this.quality);
    setPlanetSurfaceQuality(this.surface, this.quality);
    this.surface.receiveShadow = true;
    this.effectiveAnisotropy = Math.min(quality.anisotropy, Math.max(1, this.renderer.capabilities.getMaxAnisotropy()));
    setPlanetSurfaceAnisotropy(this.surface, this.effectiveAnisotropy);
    setIndustrialAnisotropy(this.effectiveAnisotropy);
    setConveyorAnisotropy(this.effectiveAnisotropy);
    this.world.add(this.surface);
    // 半球光方向严格对齐当前视区星球法线 +Z（修复旧版默认 +Y 导致南北墙明暗错位）。
    this.hemisphere.position.set(0, 0, 1);
    this.scene.add(this.hemisphere);
    this.sunlight.position.set(SUN_RIG.offset[0], SUN_RIG.offset[1], RADIUS + SUN_RIG.offset[2]);
    this.sunlight.target.position.set(0, 0, RADIUS);
    this.sunlight.castShadow = shadowsEnabled;
    if (shadowsEnabled) {
      this.sunlight.shadow.mapSize.set(quality.shadowMapSize, quality.shadowMapSize);
    } else {
      this.sunlight.shadow.mapSize.set(0, 0);
    }
    this.sunlight.shadow.bias = -.00012;
    this.sunlight.shadow.normalBias = .022;
    this.sunlight.shadow.radius = quality.softShadows ? 2.4 : 1;
    this.sunlight.shadow.camera.near = 80;
    this.sunlight.shadow.camera.far = 360;
    this.scene.add(this.sunlight, this.sunlight.target);
    // 掠射冷钢蓝轮廓光：位于地表切平面上方 ~15°、背对主光一侧，为暗面装甲/机甲/炮塔勾出硬朗轮廓。
    this.rimLight.position.set(SUN_RIG.rimOffset[0], SUN_RIG.rimOffset[1], RADIUS + SUN_RIG.rimOffset[2]);
    this.rimLight.target.position.set(0, 0, RADIUS);
    this.scene.add(this.rimLight, this.rimLight.target);
    const sunDirection = this.sunlight.position.clone().sub(this.sunlight.target.position).normalize();
    const { sky, shell } = createSpace(RADIUS, sunDirection, this.quality);
    this.sky = sky;
    this.atmosphereShell = shell;
    // 天空穹顶：跟随相机的方向由材质里的 uniform 提供（见 atmosphere.ts），
    // 这里用 onBeforeRender 每帧同步（任何渲染路径——包括 GTAO 的法线预渲染——都会走到）。
    sky.mesh.onBeforeRender = () => sky.followCamera(this.camera);
    this.scene.add(sky.mesh); this.world.add(shell.mesh);
    // 云壳：大气壳（≈102.5）之内、地表之上；随世界一起转，覆盖率与探索无关。
    this.clouds = createClouds(RADIUS, { sun: sunDirection });
    this.world.add(this.clouds);
    this.fog.setSunDirection(sunDirection);
    this.fog.setHorizon(sky.uniforms.horizonColor);
    sky.setPlanet(PLANET_CENTER, RADIUS);
    this.rebuildEnvironment();
    this.flare = new SunFlare(this.camera, sunDirection);
    this.flare.setEnabled(quality.flare);
    // 光晕 sprite 挂在相机下：相机必须进场景，子节点才会被渲染（审查 P1-4 第 2 条）。
    this.scene.add(this.camera);
    // 3A 画质 VFX 层（vfx 分支）：粒子/战斗/工业/全息/选中/光环/震动。
    this.vfx = this.createVfxLayer(this.quality);
    this.vfx.setCamera(this.camera);
    this.cameraController = new SphereCameraController({
      radius: RADIUS,
      frozen: this.frozen,
      reducedMotion: this.reducedMotion.matches,
    });
    this.buildGhostHolo = new BuildGhostHolo(this.world, {
      radius: RADIUS,
      scale: () => this.tileScale(),
      models: this.industrial,
      normalOf: tile => this.data ? this.normal(tile.x, tile.y) : new THREE.Vector3(0, 0, 1),
      frozen: this.frozen || this.reducedMotion.matches,
    });
    this.optimisticVfx = new OptimisticVfx(this.world, {
      radius: RADIUS,
      scale: () => this.tileScale(),
      models: this.industrial,
      normalOf: tile => this.data ? this.normal(tile.x, tile.y) : new THREE.Vector3(0, 0, 1),
      particles: {
        emit: (...args: Parameters<ParticleSystem['emit']>) => this.vfx.particles.emit(...args),
      } as unknown as ParticleSystem,
      frozen: this.frozen,
      reducedMotion: this.reducedMotion.matches,
      onTrauma: (amount, durationMs) => this.vfx.shake.add(amount, durationMs),
    });
    this.updateCamera();
    this.press = new PointerPress(this.renderer.domElement, (event, tap, button) => {
      if (this.pointerDragging) {
        this.pointerDragging = false;
        this.onDragStateChangeCb?.(false);
      }
      // RMB / MMB 轨道拖拽结束；中键干净单击走吸管回调；右键干净单击直派 onContextClickCb
      //（避免 Linux/macOS 在 mousedown 即派发的原生 contextmenu 误取消建造模式或重复触发指令）。
      if (button === 1 || button === 2) {
        this.cameraController.endOrbitDrag(this.frozen || this.reducedMotion.matches);
        if (button === 2) {
          this.lastRightPointerUpAt = performance.now();
          if (tap) {
            const target = this.pickTargetAtCoords(event.clientX, event.clientY);
            this.onContextClickCb?.(target ? target.tile : null);
          }
        } else if (button === 1 && tap) {
          const target = this.pickTargetAtCoords(event.clientX, event.clientY);
          if (target) this.onMiddleClickCb?.(target.tile, target.buildingId);
        }
        return;
      }
      // LMB 松手惯性（3A §9）：拖动结束后按最后一段的角速度继续转 ~300ms。
      if (!tap) {
        if (!this.frozen && !this.reducedMotion.matches) this.motion.startInertia(this.dragVelocity.x, this.dragVelocity.y, performance.now());
        this.dragVelocity = { x: 0, y: 0, at: 0 };
        return;
      }
      // 命中高架带/分拣器时带上建筑 id：同一格可能叠着地面带与高架带（契约 §3.5）。
      // 用抬起时刻的坐标**重新拾取**（不用节流后的 hover 结果）：指针在按下与抬起之间
      // 微移时，旧 hover 可能是相邻格/上一帧的格，多格建筑会因此「点两次才选中」（试玩 1019 C）。
      const target = this.pickTargetAtCoords(event.clientX, event.clientY);
      if (target) {
        const meta: PickMeta = { offscreen: false, button: 0 };
        if (target.buildingId) meta.buildingId = target.buildingId;
        this.onPick(target.tile, meta);
      } else this.onMiss?.();
    });
    const canvas = this.renderer.domElement;
    canvas.addEventListener('pointermove', this.pointerMove);
    canvas.addEventListener('pointerleave', this.pointerLeave);
    canvas.addEventListener('wheel', this.wheel, { passive: false });
    // 左键按下/抬起状态与指针捕获由 PointerPress 统一收尾（画布外抬起、捕获丢失、window blur
    // 都不会让按下状态粘住——粘住会让之后所有点击被当成拖拽，见 pointer-press.ts）。
    this.press.attach();
    this.observer = new ResizeObserver(this.resize);
    this.observer.observe(host);
    this.resize();
    this.animate(0);
    // 传送带与分拣器在工业 PBR 贴图异步就绪后原地换材质：立刻补挂空气透视、Specular AA 与云影。
    this.conveyors.setOnMaterialsUpgraded((materials) => {
      if (this.destroyed) return;
      this.fog.apply(materials);
      this.fog.applyTo(this.conveyors.group);
    });
    onIndustrialMaterialsReady(() => {
      if (this.destroyed) return;
      this.fog.apply(this.conveyors.allMaterials());
      this.fog.applyTo(this.sorterRigs.group);
      this.fog.applyTo(this.world);
    });
    // 不再在挂载第 1 帧抢先并发下载全部 GLB 与扫描岩石：
    // 1) 共享工业 PBR 表面贴图延后到首帧之后加载；
    // 2) GLB 改为在 setData 时按场景实际出现的类型按需加载，非 low 档在空闲时段分批低并发预热剩余类型；
    // 3) 扫描岩石在非 low 档延后/空闲分片加载，low 档保持轻量程序化岩石零额外下载与解包开销。
    this.dressingRocks = getLoadedRockMeshes();
    this.scheduleMaterialsPreload();
    this.syncIdleAssetPreloads();
  }

  /** 首帧之后再启动轻量共享 PBR 贴图加载（避免阻塞挂载首帧）。 */
  private scheduleMaterialsPreload() {
    if (this.materialsPreloadTimer !== null) return;
    const delayMs = this.frozen ? 0 : this.quality === 'low' ? 1200 : 180;
    this.materialsPreloadTimer = setTimeout(() => {
      this.materialsPreloadTimer = null;
      if (this.destroyed) return;
      void IndustrialModels.preloadMaterials().then((upgraded) => {
        if (!upgraded || this.destroyed) return;
        this.scheduleReloadModels();
      }).catch((error: unknown) => console.warn('工业 PBR 贴图加载失败，继续使用程序化材质', error));
    }, delayMs);
  }

  /** 根据当前画质档位启停空闲 GLB 分批预加载与延后扫描岩石加载（low 档不主动预加载未出现模型与扫描岩石）。 */
  private syncIdleAssetPreloads() {
    if (this.destroyed) return;
    if (this.quality === 'low') {
      this.cancelIdleGltf?.();
      this.cancelIdleGltf = null;
      if (this.cancelDeferredRocks) {
        this.cancelDeferredRocks();
        this.cancelDeferredRocks = null;
      }
      if (!this.dressingRocks.length) {
        (window as unknown as { __dressingAssetsReady?: Promise<boolean> }).__dressingAssetsReady = Promise.resolve(false);
      }
      return;
    }

    if (!this.cancelIdleGltf) {
      this.cancelIdleGltf = IndustrialModels.scheduleIdleGltf({
        batchSize: 2,
        initialDelayMs: this.frozen ? 0 : 2200,
        batchDelayMs: 900,
        onBatchLoaded: () => {
          if (!this.destroyed) this.scheduleReloadModels();
        },
      });
    }

    if (!this.rocksLoadedOrScheduled) {
      this.rocksLoadedOrScheduled = true;
      const immediate = this.frozen || import.meta.env.VITE_E2E === '1';
      const task = scheduleDeferredRockMeshes({ delayMs: 900, immediate });
      this.cancelDeferredRocks = () => {
        task.cancel();
        this.rocksLoadedOrScheduled = false;
      };
      const dressingAssets = task.promise.then((rocks) => {
        this.cancelDeferredRocks = null;
        if (this.destroyed || !rocks.length) return false;
        this.dressingRocks = rocks;
        this.rebuildDressing();
        void preloadOreRocks(() => {
          if (this.destroyed) return;
          for (const [key, entry] of this.staticEntities) {
            if (!key.startsWith('resource:')) continue;
            this.removeModel(entry.group);
            this.staticEntities.delete(key);
          }
          disposeOreDeposits();
          this.buildEntities();
          this.fog.applyTo(this.world);
        });
        return true;
      }).catch(() => false);
      (window as unknown as { __dressingAssetsReady?: Promise<boolean> }).__dressingAssetsReady = dressingAssets;
    }
  }

  /** 按当前场景实际出现的单位/建筑类型按需加载对应 GLB（不拉取未出现模型）。 */
  private ensureSceneGltfAssets(data: PlanetThreeData) {
    const buildings: string[] = [];
    const units: string[] = [];
    for (const building of Object.values(data.planet.buildings ?? {})) {
      const key = `b:${building.type}`;
      if (this.requestedGltfKeys.has(key) || !IndustrialModels.hasGltfModel('building', building.type)) continue;
      this.requestedGltfKeys.add(key);
      buildings.push(building.type);
    }
    for (const unit of Object.values(data.planet.units ?? {})) {
      const key = `u:${unit.type}`;
      if (this.requestedGltfKeys.has(key) || !IndustrialModels.hasGltfModel('unit', unit.type)) continue;
      this.requestedGltfKeys.add(key);
      units.push(unit.type);
    }
    if ((data.runtime?.logistics_drones?.length || data.runtime?.logistics_ships?.length)
      && !this.requestedGltfKeys.has('u:ship') && IndustrialModels.hasGltfModel('unit', 'ship')) {
      this.requestedGltfKeys.add('u:ship');
      units.push('ship');
    }
    if (!buildings.length && !units.length) return;
    void IndustrialModels.ensureGltfTypes({ buildings, units }).then((loadedAny) => {
      if (loadedAny && !this.destroyed) this.scheduleReloadModels();
    }).catch((error: unknown) => console.warn('按需 3D 模型加载失败，继续使用程序化模型', error));
  }

  /** 合并同帧多次异步模型/贴图就绪回调，避免连续重复重建实体。 */
  private scheduleReloadModels() {
    if (this.reloadModelsQueued || this.destroyed) return;
    this.reloadModelsQueued = true;
    queueMicrotask(() => {
      this.reloadModelsQueued = false;
      if (!this.destroyed) this.reloadModels();
    });
  }

  /** 重建地表装饰（草/岩石/卵石）；岩石资源就绪与数据签名变化都走这里。 */
  private rebuildDressing() {
    if (!this.data) return;
    if (this.dressing) {
      const shared = new Set<THREE.Material | THREE.BufferGeometry>();
      for (const rock of this.dressingRocks) { shared.add(rock.geometry); shared.add(rock.material); }
      disposeSurfaceDressing(this.dressing, shared);
      this.world.remove(this.dressing);
    }
    this.dressing = createSurfaceDressing(this.data, RADIUS, { quality: this.quality, time: this.dressingTime, rocks: this.dressingRocks });
    this.dressing.visible = this.groundView && dressingVisibleAt(this.altitude);
    this.world.add(this.dressing);
    this.fog.applyTo(this.dressing);
  }

  getQuality() { return this.quality; }

  /**
   * 夹具：按 `?vfxPhase=` 在固定位置注入合成特效并定格到指定相位。
   * 只在测试构建（`window.__planetThree` 存在）里由故事壳调用；真机不触发。
   * 返回注入的指令条数（测试用）。
   *
   * `fixture-hooks` 是**动态导入**：静态导入会把 `fx-target` / `fx-construction` 打进
   * 生产 bundle（审查 L4）。调用方在 `exposeTestHook()` 分支里才会走到这里。
   */
  async applyVfxFixturePhase(phase: string, seconds?: number): Promise<number> {
    // 构建期常量门控：生产构建里下面整个分支被常量折叠删掉，动态 import 的 chunk
    // 也就不会产出（`dist/` 里 grep 不到 `fx-target`，审查 L4）。
    if (!import.meta.env.DEV && import.meta.env.VITE_E2E !== '1') return 0;
    if (this.destroyed) return 0;
    const { applyFixturePhase } = await import('./three/vfx/fixture-hooks');
    return applyFixturePhase(this.vfx, phase, seconds, {
      normal: (x, y) => this.normal(x, y),
      radius: RADIUS,
      scale: this.tileScale(),
      faceSize: this.data?.planet.surface.face_size ?? 16,
      buildings: this.data?.planet.buildings,
      catalog: this.data?.catalog,
    });
  }

  /** 夹具/诊断：VFX 层计数（粒子、战斗对象、发射器）。 */
  vfxStats() {
    return this.vfx.stats();
  }

  /**
   * 重建天空 IBL：只含天空的临时场景 → `PMREMGenerator.fromScene`。
   * 只在换星球 / 换档位时调用（不逐帧）。天空色/太阳方向变化不重建（IBL 是低频环境光）。
   */
  private rebuildEnvironment() {
    this.environment?.dispose();
    const sunDirection = this.sunlight.position.clone().sub(this.sunlight.target.position).normalize();
    // 烘焙位置：地表上方（不能放在球心，审查 P1-5），结合暗地表下半球提供真实金属反射。
    this.environmentObserver.copy(skyIblObserver(RADIUS, this.altitude));
    this.environment = createSkyEnvironment(
      this.renderer,
      sunDirection,
      this.settings.envSize,
      this.environmentObserver,
      RADIUS,
      this.atmosphereBiome,
    );
    this.scene.environment = this.environment.texture;
    this.scene.environmentIntensity = LIGHTING_CALIBRATION.environmentIntensity;
  }

  /** 绘制调用/三角面统计（视觉验收用：模型换素材前后对比，不参与游戏逻辑）。
   * 取上一帧的 `renderer.info.render`，要在动画跑过一帧之后再读。 */
  get renderStats() {
    const { render, memory } = this.renderer.info;
    return {
      calls: render.calls, triangles: render.triangles,
      geometries: memory.geometries, textures: memory.textures,
      static: this.staticBatches.stats, dynamic: this.dynamicBatches.stats,
    };
  }

  /**
   * 画面调试探针（只读，3A 画质迭代用）：天空 / 雾 / 环境光 / 太阳的当前取值。
   * 不参与游戏逻辑，也不改变任何状态。
   */
  lightingDebug() {
    return {
      altitude: this.altitude,
      quality: this.quality,
      biome: this.atmosphereBiome,
      softwareRenderer: this.softwareRenderer,
      sky: {
        atmosphere: this.sky.uniforms.atmosphere.value,
        stars: this.sky.uniforms.stars.value,
        zenith: `#${this.sky.uniforms.zenith.getHexString()}`,
        horizon: `#${this.sky.uniforms.horizon.getHexString()}`,
        sunDirection: this.sky.uniforms.sunDirection.toArray().map(v => Number(v.toFixed(3))),
      },
      fog: {
        materialAudit: (() => {
          const isVisible = (node: THREE.Object3D): boolean => {
            for (let cur: THREE.Object3D | null = node; cur && cur !== this.world; cur = cur.parent) {
              if (!cur.visible) return false;
            }
            return true;
          };
          let meshes = 0; let fogged = 0; let skippedHidden = 0; let skippedNonFog = 0; const missing: string[] = [];
          this.world.traverse((o) => {
            if (!(o instanceof THREE.Mesh)) return;
            if (!isVisible(o)) { skippedHidden += 1; return; }
            const list = Array.isArray(o.material) ? o.material : [o.material];
            for (const m of list) {
              if (!canReceiveFog(m)) { skippedNonFog += 1; continue; }
              meshes += 1;
              if ((m.userData as Record<string, unknown>).swFog) fogged += 1;
              else if (missing.length < 12) missing.push(`${o.name || o.type}:${m.name || m.type}:${(m as THREE.Material & { fog?: boolean }).fog}`);
            }
          });
          return { meshes, fogged, missing, skippedHidden, skippedNonFog };
        })(),
        strength: this.fog.uniforms.strength.value,
        density: this.fog.uniforms.density.value,
        color: `#${this.fog.uniforms.color.getHexString()}`,
        // 编译审计：所有可见且支持雾的材质是否真的拿到了注入后的雾（onBeforeCompile 跑到了、uniform 也被 three 收下）。
        compiled: (() => {
          let withFog = 0; let total = 0; let nonFogCompiled = 0;
          const materials = new Set<THREE.Material>();
          this.world.traverse((o) => {
            if (!(o instanceof THREE.Mesh)) return;
            for (const m of Array.isArray(o.material) ? o.material : [o.material]) materials.add(m);
          });
          for (const m of materials) {
            const uniforms = (this.renderer.properties.get(m) as { uniforms?: Record<string, unknown> | null }).uniforms;
            if (!uniforms) continue;
            if (!canReceiveFog(m)) { nonFogCompiled += 1; continue; }
            total += 1;
            if ('swFogDensity' in uniforms) withFog += 1;
          }
          return { total, withFog, nonFogCompiled };
        })(),
      },
      sun: { color: `#${this.sunlight.color.getHexString()}`, intensity: this.sunlight.intensity },
      shadow: { ...this.shadowDebug },
      bloom: {
        strength: Number(this.bloom.strength.toFixed(3)),
        radius: Number(this.bloom.radius.toFixed(3)),
        threshold: Number(this.bloom.threshold.toFixed(3)),
      },
      anisotropy: this.effectiveAnisotropy,
      exposure: this.renderer.toneMappingExposure,
      environmentIntensity: this.scene.environmentIntensity,
      passes: {
        useComposer: this.settings.useComposer,
        shadowMap: this.renderer.shadowMap.enabled,
        gtao: this.settings.useComposer && this.gtao.enabled,
        aoBlend: (this.gtao as unknown as { blendIntensity: number }).blendIntensity,
        // AO 深度是否指向本帧 readBuffer（审查 P1-3 的常驻断言）。
        aoDepthOnReadBuffer: aoDepthBoundToReadBuffer((this.gtao as unknown as { depthTexture?: unknown }).depthTexture, this.composer),
        bloom: this.settings.useComposer && this.bloom.enabled,
        grade: this.settings.useComposer && this.grade.enabled,
        smaa: this.settings.useComposer && this.smaa.enabled,
        flare: this.flare.enabled,
        flareDebug: this.flare.debug(),
      },
      shellVisible: this.atmosphereShell.mesh.visible,
      shellSunLocal: this.atmosphereShell.sunDirectionLocal.toArray().map(v => Number(v.toFixed(3))),
      shellSunScene: this.atmosphereShell.sunDirectionLocal.clone().applyQuaternion(this.world.quaternion).toArray().map(v => Number(v.toFixed(3))),
      worldQuaternion: this.world.quaternion.toArray().map(v => Number(v.toFixed(3))),
      sunScene: this.sunlight.position.clone().sub(this.sunlight.target.position).normalize().toArray().map(v => Number(v.toFixed(3))),
    };
  }

  /**
   * AO 探针（审查 P1-3 验收）：读 GTAO 降噪后的 AO 贴图统计。
   * `region` 是归一化屏幕区域（0–1，左下原点），默认全屏；AO 关闭时返回 null。
   * 只读：渲染目标用完恢复，不改变场景状态。
   */
  aoStats(region?: Partial<AoStats['region']>): AoStats | null {
    if (!this.gtao.enabled) return null;
    const texture = (this.gtao as unknown as { gtaoMap?: THREE.Texture }).gtaoMap ?? null;
    return this.aoProbe.measure(this.renderer, texture, region);
  }

  setQuality(quality: PlanetRenderQuality) {
    const changed = quality !== this.quality;
    this.quality = quality;
    syncDocumentRenderQuality(this.quality);
    if (changed) {
      // 档位变了：植被/岩石实例预算与局部地形网格分辨率都跟着变。
      this.dressingSignature = '';
      this.localSurfaceKey = '';
    }
    this.resize();
    if (changed) {
      // 档位表（粒子上限 / 发射率 / 点光源 / 焦痕池）在 VFX 层构造时固化：
      // 切档必须重建整层，否则 UI 里切 high→low 后这些上限都不变（审查 M2）。
      this.rebuildVfxLayer();
      this.syncIdleAssetPreloads();
      if (this.data) {
        this.syncLocalSurface(this.data);
        this.rebuildDressing();
      }
    }
  }

  private createVfxLayer(quality: PlanetRenderQuality): VfxLayer {
    const layer = new VfxLayer(this.world, {
      radius: RADIUS,
      scale: () => this.tileScale(),
      models: this.industrial,
      normalOf: (tile) => this.data ? this.normal(tile.x, tile.y) : new THREE.Vector3(0, 0, 1),
      footprintOf: (buildingId) => {
        const building = this.data?.planet.buildings?.[buildingId];
        return building ? getBuildingFootprint(building) : undefined;
      },
      quality,
      frozen: this.frozen,
      reducedMotion: this.reducedMotion.matches,
      shakeEnabled: () => !this.frozen && !this.reducedMotion.matches,
    });
    layer.setWind(PLANETARY_WIND.objectDirection, PLANETARY_WIND.plumeSpeedTilesPerSec);
    return layer;
  }

  /** 切档：销毁旧层、按新档位重建，并恢复活动源、垂链电网、巡航无人机与选中/光环。 */
  private rebuildVfxLayer(): void {
    if (this.destroyed) return;
    this.vfx.dispose();
    this.vfx = this.createVfxLayer(this.quality);
    this.vfx.setCamera(this.camera);
    this.vfx.setSources(this.lastVfxActivity);
    if (this.data) {
      const faceSize = this.data.planet.surface.face_size;
      this.vfx.syncPowerGrid(buildPowerGridLinks(this.data, pos => this.known(pos)), faceSize);
      this.vfx.setPowerGridVisible(this.interaction?.layers.power ?? true);
      this.vfx.syncLogisticsHubs(buildLogisticsHubs(this.data, pos => this.visible(pos)), faceSize);
      this.vfx.syncLogisticsUnits(buildLogisticsUnits(this.data, pos => this.visible(pos)));
      this.vfx.setLogisticsDronesVisible(this.interaction?.layers.logistics ?? true);
    }
    this.syncVfxSelection();
    this.syncTacticalOverlays();
    this.fog.applyTo(this.world);
  }

  private updateQuality() {
    const settings = renderQualitySettings(
      this.quality,
      window.innerWidth,
      window.devicePixelRatio,
      this.renderer.capabilities.maxSamples,
      { software: this.softwareRenderer },
    );
    const previous = this.settings;
    this.settings = settings;
    if (this.renderer.getPixelRatio() !== settings.pixelRatio) {
      this.renderer.setPixelRatio(settings.pixelRatio);
    }
    if (settings.useComposer) {
      this.composer.setPixelRatio(settings.pixelRatio);
      for (const target of [this.composer.renderTarget1, this.composer.renderTarget2]) {
        if (target.samples !== settings.samples) {
          target.samples = settings.samples;
          target.dispose();
        }
      }
    } else if (previous?.useComposer) {
      // 切回 low 档直出模式时收缩离屏后处理缓冲至 1×1，释放 HalfFloat / Bloom / GTAO 显存。
      this.composer.setPixelRatio(1);
      this.composer.setSize(1, 1);
    }
    const shadowsEnabled = settings.shadowMapSize > 0;
    const shadowsChanged = this.renderer.shadowMap.enabled !== shadowsEnabled;
    this.renderer.shadowMap.enabled = shadowsEnabled;
    this.sunlight.castShadow = shadowsEnabled;
    if (!shadowsEnabled) {
      if (this.sunlight.shadow.map) {
        this.sunlight.shadow.map.dispose();
        this.sunlight.shadow.map = null;
      }
      this.sunlight.shadow.mapSize.set(0, 0);
    } else if (this.sunlight.shadow.mapSize.x !== settings.shadowMapSize || shadowsChanged) {
      this.sunlight.shadow.map?.dispose();
      this.sunlight.shadow.map = null;
      this.sunlight.shadow.mapSize.set(settings.shadowMapSize, settings.shadowMapSize);
      this.sunlight.shadow.needsUpdate = true;
    }
    setPlanetSurfaceQuality(this.surface, this.quality);
    this.sky.setQuality(this.quality);
    this.atmosphereShell.setQuality(this.quality);
    this.effectiveAnisotropy = Math.min(settings.anisotropy, Math.max(1, this.renderer.capabilities.getMaxAnisotropy()));
    setPlanetSurfaceAnisotropy(this.surface, this.effectiveAnisotropy);
    setIndustrialAnisotropy(this.effectiveAnisotropy);
    setConveyorAnisotropy(this.effectiveAnisotropy);
    this.bloom.enabled = settings.useComposer && settings.bloom;
    this.syncAltitudeBloom();
    this.syncShadowFrustum();
    if (shadowsEnabled) this.renderer.shadowMap.needsUpdate = true;
    this.syncAltitudeAo();
    this.grade.enabled = settings.useComposer && settings.grade;
    this.grade.setChromaticAberration(settings.chromaticAberration);
    this.smaa.enabled = settings.useComposer && settings.smaa;
    this.flare.setEnabled(settings.flare);
    this.fog.setQuality(this.quality, settings.cloudShadows);
    // 换档位时重建 IBL（环境贴图分辨率变了）。
    if (!previous || previous.envSize !== settings.envSize) this.rebuildEnvironment();
  }

  /** 按相机高度自适应缩放 GTAO 半径（近景精细接触遮蔽 → 宽景宏观工厂街区接地），高空轨道（> 82）关闭。 */
  private syncAltitudeAo() {
    if (!this.settings.useComposer || this.settings.ao === 'off') {
      this.gtao.enabled = false;
      return;
    }
    const fade = 1 - THREE.MathUtils.smoothstep(this.altitude, 52, 82);
    this.gtao.enabled = fade > 0.01;
    if (!this.gtao.enabled) return;
    const gtao = this.gtao as unknown as {
      updateGtaoMaterial(parameters: Record<string, number>): void;
      blendIntensity: number;
    };
    const macroT = THREE.MathUtils.smoothstep(this.altitude, 8, 44);
    const radiusMul = THREE.MathUtils.lerp(0.68, 1.65, macroT);
    const radius = THREE.MathUtils.clamp(this.tileScale() * radiusMul, 0.38, 1.45);
    gtao.blendIntensity = THREE.MathUtils.lerp(0.92, 0.82, macroT) * fade;
    gtao.updateGtaoMaterial({ radius });
  }

  /** 按相机高度自适应收敛 Bloom 强度与扩散半径：近景柔润光晕，宽景大规模工厂锐利不发糊。 */
  private syncAltitudeBloom() {
    const wide = THREE.MathUtils.smoothstep(this.altitude, 10, 48);
    this.bloom.strength = THREE.MathUtils.lerp(
      LIGHTING_CALIBRATION.bloomStrength,
      LIGHTING_CALIBRATION.bloomStrengthWide,
      wide,
    );
    this.bloom.radius = THREE.MathUtils.lerp(
      LIGHTING_CALIBRATION.bloomRadius,
      LIGHTING_CALIBRATION.bloomRadiusWide,
      wide,
    );
    this.bloom.threshold = LIGHTING_CALIBRATION.bloomThreshold;
  }

  /** 按当前高度/俯仰/阴影分辨率更新光源投影空间纹素对齐的斜视阴影视锥。 */
  private syncShadowFrustum() {
    if (this.settings.shadowMapSize <= 0) {
      this.sunlight.target.position.set(0, 0, RADIUS);
      this.sunlight.position.set(SUN_RIG.offset[0], SUN_RIG.offset[1], RADIUS + SUN_RIG.offset[2]);
      this.shadowDebug = { range: 0, texelWorld: 0, normalBias: 0, mapSize: 0, forwardBias: 0, radius: 0 };
      return;
    }
    const tilt = this.groundView ? this.tilt : 0;
    const frustum = computeObliqueShadowFrustum({
      altitude: this.altitude,
      tilt,
      groundView: this.groundView,
      shadowMapSize: this.settings.shadowMapSize,
      softShadows: this.settings.softShadows,
      planetRadius: RADIUS,
      sunOffset: SUN_RIG.offset,
    });
    this.sunlight.target.position.set(...frustum.target);
    this.sunlight.position.set(...frustum.position);
    this.sunlight.shadow.normalBias = frustum.normalBias;
    this.sunlight.shadow.bias = frustum.bias;
    this.sunlight.shadow.radius = frustum.radius;
    const shadowCamera = this.sunlight.shadow.camera;
    shadowCamera.left = -frustum.range;
    shadowCamera.right = frustum.range;
    shadowCamera.top = frustum.range;
    shadowCamera.bottom = -frustum.range;
    shadowCamera.near = frustum.near;
    shadowCamera.far = frustum.far;
    shadowCamera.updateProjectionMatrix();
    this.shadowDebug = {
      range: Number(frustum.range.toFixed(3)),
      texelWorld: Number(frustum.texelWorld.toFixed(5)),
      normalBias: Number(frustum.normalBias.toFixed(5)),
      mapSize: frustum.mapSize,
      forwardBias: Number(frustum.forwardBias.toFixed(3)),
      radius: Number(frustum.radius.toFixed(3)),
    };
  }

  /** 换星球时按 planet.kind 同步天空/大气壳/雾/光照与 IBL。 */
  private syncAtmosphereBiome(kind: string | undefined) {
    const next: AtmosphereBiome = kind === 'ice' ? 'ice' : 'temperate';
    if (next === this.atmosphereBiome) return;
    this.atmosphereBiome = next;
    this.sky.setBiome(next);
    this.atmosphereShell.setBiome(next);
    this.fog.setHorizon(this.sky.uniforms.horizonColor);
    this.sunlight.color.set(next === 'ice' ? ENVIRONMENT.sunIce : ENVIRONMENT.sun);
    this.hemisphere.color.set(next === 'ice' ? 0xb8dcff : 0x8fbef0);
    this.hemisphere.groundColor.set(next === 'ice' ? 0x324256 : 0x333840);
    this.rimLight.color.set(next === 'ice' ? ENVIRONMENT.rimIce : ENVIRONMENT.rim);
    this.rebuildEnvironment();
  }

  setData(data: PlanetThreeData) {
    this.data = data;
    this.syncAtmosphereBiome(data.planet.kind);
    // 三平面纹素密度与高度分层谷雾按格同步（M1）：换 face_size 的地图就更新 uniform。
    const tileScale = this.tileScale();
    setIndustrialTileScale(tileScale);
    this.fog.setTileScale(tileScale);
    this.syncAltitudeAo();
    // 大行星的局部曲面与全球球面共用 surface.material（同一个 swFog uniform），
    // 这里把图层开关一起喂进去，重建局部曲面后迷雾开关同样生效。
    updatePlanetSurface(this.surface, { ...data, fogLayer: this.interaction?.layers.fog });
    this.syncLocalSurface(data);
    this.ensureSceneGltfAssets(data);
    // 地形/迷雾大数组按引用比较（查询层结构共享保证未变时引用不变），避免每次实时更新都序列化整张地形。
    const dressingSignature = JSON.stringify([refId(data.planet.terrain), 'bounds' in data.planet ? [data.planet.bounds, refId(data.planet.surface_patches)] : null,
      Object.values(data.planet.buildings ?? {}).map(b => [b.position, getBuildingFootprint(b)]), refId(data.fog?.visible)]);
    if (dressingSignature !== this.dressingSignature) {
      this.rebuildDressing();
      this.dressingSignature = dressingSignature;
    }
    this.buildEntities();
    this.activity.update(data);
    this.updateMarks();
    // 新建筑/单位/传送带货物/地表装饰/标记的材质统一接入空气透视（已接入的材质走 WeakSet 跳过）。
    this.fog.apply(this.surface.material);
    this.fog.applyTo(this.world);
  }

  /** 按当前地形窗口与画质档位同步局部高精度曲面网格（切档或窗口变更时重建）。 */
  private syncLocalSurface(data: PlanetThreeData) {
    const localKey = JSON.stringify([this.quality, data.planet.map_width, data.planet.map_height, 'bounds' in data.planet ? [data.planet.bounds, data.planet.surface_patches?.map(p => [p.bounds, p.height?.length ?? 0]), data.planet.height?.length ?? 0] : null]);
    if (localKey === this.localSurfaceKey) return;
    if (this.localSurface) { this.world.remove(this.localSurface); this.localSurface.geometry.dispose(); }
    this.localSurface = createLocalSurface(data.planet, RADIUS, this.surface.material, this.quality);
    if (this.localSurface) this.world.add(this.localSurface);
    this.localSurfaceKey = localKey;
  }

  setInteraction(interaction: PlanetThreeInteraction) {
    this.interaction = interaction;
    // 图层「迷雾」：关闭时去掉未探索测绘面纱（R20-A D5；开关与 2D 的 layers.fog 同义）。
    // 局部曲面与全球球面共用同一份材质/uniform，这一处同时覆盖两者。
    setPlanetSurfaceFog(this.surface, interaction.layers.fog);
    for (const [layer, group] of this.groupByLayer) group.visible = interaction.layers[layer as keyof PlanetLayerVisibility] ?? true;
    this.vfx.setPowerGridVisible(interaction.layers.power);
    this.vfx.setLogisticsDronesVisible(interaction.layers.logistics);
    if (this.data) {
      const highlightCollectorPorts = interaction.interactionMode.kind === 'build' && interaction.interactionMode.buildingType.startsWith('conveyor_belt');
      this.logisticsMarks.refresh(this.lastVisibleBuildings, this.data.planet.surface.face_size, RADIUS, highlightCollectorPorts);
    }
    this.updateMarks();
    this.renderer.domElement.style.cursor = interaction.interactionMode.kind === 'inspect' ? 'grab' : 'crosshair';
  }

  private normal(x: number, y: number) {
    const p = this.data!.planet;
    return tileNormal({ x, y }, p.surface.face_size);
  }

  private tileFromNormal(n: THREE.Vector3): TilePoint | null {
    return this.data ? normalTile(n, this.data.planet.surface.face_size) : null;
  }

  /**
   * 粒子尺寸（格）→ 屏幕像素的换算：格宽 × (绘制缓冲高/2) / tan(fov/2)。
   *
   * `gl_PointSize` 的单位是**绘制缓冲像素**，不是 CSS 像素：HiDPI 屏（pixelRatio 上限 2）
   * 不乘 DPR 会让粒子与曳光的像素下限只有一半尺寸（审查 M5）。用 `clientHeight ×
   * renderer.getPixelRatio()` 而不是 drawingBufferHeight（后者在 resize 当帧可能还没更新）。
   */
  private particlePixelScale() {
    const fov = THREE.MathUtils.degToRad(this.camera.fov) / 2;
    const bufferHeight = this.host.clientHeight * this.renderer.getPixelRatio();
    return this.tileScale() * (bufferHeight / 2) / Math.max(0.0001, Math.tan(fov));
  }

  private tileScale() {
    const p = this.data?.planet;
    return p ? surfaceTileSize(RADIUS, p.surface.face_size) : 1;
  }

  private known(position: TilePoint) {
    if (!this.data) return false;
    const fog = this.data.fog ?? ('bounds' in this.data.planet ? this.data.planet : undefined);
    return fog ? getFogState(fog, Math.round(position.x), Math.round(position.y)).explored : getTerrainTile(this.data.planet, Math.round(position.x), Math.round(position.y)) !== 'unknown';
  }

  private visible(position: TilePoint) {
    if (!this.data) return false;
    const fog = this.data.fog ?? ('bounds' in this.data.planet ? this.data.planet : undefined);
    return fog ? getFogState(fog, Math.round(position.x), Math.round(position.y)).visible : this.known(position);
  }

  private geometry(kind: string) {
    if (!this.geometries.has(kind)) {
      const geometry = kind === 'cylinder' ? new THREE.CylinderGeometry(0.5, 0.5, 1, 12) : kind === 'cone' ? new THREE.ConeGeometry(0.5, 1, 6) : kind === 'orb' ? new THREE.IcosahedronGeometry(0.5, 1) : new THREE.BoxGeometry(1, 1, 1);
      this.geometries.set(kind, geometry);
    }
    return this.geometries.get(kind)!;
  }

  private material(color: string, emissive = false) {
    const key = color + emissive;
    if (!this.materials.has(key)) {
      const material = new THREE.MeshStandardMaterial({ color, roughness: emissive ? 0.35 : 0.58, metalness: 0.45, emissive: emissive ? color : '#000000', emissiveIntensity: emissive ? 1.3 : 0 });
      // 空气透视：新材质创建时就接入（合批共享材质只接一次）。
      this.fog.apply(material);
      this.materials.set(key, material);
    }
    return this.materials.get(key)!;
  }

  /**
   * 太阳镜头光晕（`flare` 档）：每帧按相机矩阵把太阳投到屏幕。
   * 冻结时不闪动（位置只由相机决定），逐帧一致。
   */
  private updateSunFlare() {
    if (!this.flare.enabled) return;
    this.flare.update(PLANET_CENTER, RADIUS);
  }

  /**
   * 大气壳的太阳方向换算到星球局部空间（3A 第二轮 §14）：`world` 会被拖拽/聚焦旋转，
   * 壳挂在 `world` 下、shader 用物体空间法线，所以必须把场景空间的主光方向反向旋转。
   * 每帧一次（几个向量运算），旋转后立即生效、不用等拖拽结束。
   */
  private syncAtmosphereSun() {
    this.sunDirectionScratch.copy(this.sunlight.position).sub(this.sunlight.target.position).normalize();
    this.atmosphereShell.setSunDirection(this.sunDirectionScratch, this.world.quaternion);
  }

  private part(parent: THREE.Group, kind: string, color: string, size: [number, number, number], position: [number, number, number], glow = false) {
    const mesh = new THREE.Mesh(this.geometry(kind), this.material(color, glow));
    mesh.scale.set(...size);
    mesh.position.set(...position);
    parent.add(mesh);
    return mesh;
  }

  private layer(name: string) {
    let group = this.groupByLayer.get(name);
    if (!group) {
      group = new THREE.Group();
      group.visible = this.interaction?.layers[name as keyof PlanetLayerVisibility] ?? true;
      this.content.add(group);
      this.groupByLayer.set(name, group);
    }
    return group;
  }

  private place(group: THREE.Group, position: Position | TilePoint, layer: string, scale = 1) {
    const n = this.normal(position.x, position.y);
    group.position.copy(n).multiplyScalar(RADIUS + this.tileScale() * 0.025);
    const { east, south } = tileFrame(position, this.data!.planet.surface.face_size);
    group.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, n, south));
    const size = this.tileScale();
    group.scale.multiplyScalar(size * scale);
    group.userData.tile = { x: Math.round(position.x), y: Math.round(position.y) };
    this.layer(layer).add(group);
  }

  private buildEntities() {
    if (!this.data) return;
    const { planet, playerId, runtime, networks } = this.data;
    // 细分网格：模型局部单位 = 1 cell（`building(w, d)` 的 .86 就是格内留缝），
    // 场景侧只按 tileScale 统一缩放，不乘 footprint——否则 5×5 的 HQ 会被放大成 25 格。
    const visibleBuildings = Object.values(planet.buildings ?? {}).filter(building =>
      !this.hiddenDemolishIds.has(building.id) && (building.owner_id === playerId || this.visible(building.position)),
    );
    this.conveyors.refresh(visibleBuildings, planet.surface.face_size, RADIUS);
    this.layer('buildings').add(this.conveyors.group);
    // 分拣器/分流器顶面箭头与采集建筑专属出料口标识：铺带模式高亮出料接口，合并成 1 个 draw。
    this.lastVisibleBuildings = visibleBuildings;
    const highlightCollectorPorts = this.interaction?.interactionMode.kind === 'build'
      && this.interaction.interactionMode.buildingType.startsWith('conveyor_belt');
    this.logisticsMarks.refresh(visibleBuildings, planet.surface.face_size, RADIUS, Boolean(highlightCollectorPorts));
    this.logisticsMarks.refreshLabels(visibleBuildings, planet.surface.face_size, RADIUS, itemId => {
      const entry = getItemCatalogEntry(this.data?.catalog, itemId);
      const name = getItemDisplayName(this.data?.catalog, itemId);
      if (!name) return null;
      return { text: name.slice(0, 1), color: entry?.color || '#ffc76a' };
    });
    this.layer('logistics').add(this.logisticsMarks.group);
    const dimensions = [planet.surface.face_size];
    const staticKeys = new Set<string>();
    const occupiedTiles = new Set<string>();
    // Only rendering inputs enter the signature. Production inventories, health,
    // research progress and network allocation do not change a model's structure.
    const retain = (key: string, appearance: unknown[], create: () => THREE.Group | null) => {
      staticKeys.add(key);
      const signature = JSON.stringify([dimensions, ...appearance]);
      const previous = this.staticEntities.get(key);
      if (previous?.signature === signature) return;
      if (previous) this.removeModel(previous.group);
      const group = create();
      if (group) this.staticEntities.set(key, { signature, group });
    };
    const sorters: Building[] = [];
    for (const building of visibleBuildings) {
      const footprint = getBuildingFootprint(building);
      const host = building.distributor ? planet.buildings?.[building.distributor.host_building_id] : undefined;
      const placement = host ?? building;
      const placementFootprint = getBuildingFootprint(placement);
      const mountHeight = host ? .59 * Math.max(.8, Math.min(placementFootprint.width, placementFootprint.height) * .86 * .72) : 0;
      for (let y = 0; y < footprint.height; y++) for (let x = 0; x < footprint.width; x++) {
        const tile = surfaceOffset(building.position, x, y, planet.surface.face_size);
        occupiedTiles.add(`${tile.x}:${tile.y}`);
      }
      if (building.conveyor && building.type.startsWith('conveyor_belt_')) continue;
      if (isSorter(building)) { sorters.push(building); continue; }
      retain(`building:${building.id}`, [building.type, building.owner_id === playerId, building.position, footprint, building.rotation, building.conveyor?.output, host?.position, placementFootprint], () => {
        const group = this.industrial.building(building.type, footprint.width * .86, footprint.height * .86, building.owner_id === playerId);
        this.place(group, placement.position, 'buildings');
        group.rotateY(-Number(building.rotation ?? 0) * Math.PI / 180);
        const center = new THREE.Vector3();
        for(let y=0;y<placementFootprint.height;y++) for(let x=0;x<placementFootprint.width;x++) {
          const cell=surfaceOffset(placement.position,x,y,planet.surface.face_size);
          center.add(this.normal(cell.x,cell.y));
        }
        group.position.copy(center.normalize()).multiplyScalar(RADIUS+this.tileScale()*(.025+mountHeight));
        group.userData.tile = { x: Math.round(building.position.x), y: Math.round(building.position.y) };
        return group;
      });
    }
    for (const building of Object.values(planet.buildings ?? {})) {
      const model = this.staticEntities.get(`building:${building.id}`)?.group;
      if (model) model.userData.industryActive = building.runtime?.state === 'running';
    }
    this.groundMap = groundBuildingMap(visibleBuildings, planet.surface.face_size);
    // 工业氛围只认权威活动源（暂停/缺电/矿点枯竭时源不存在 → 不发射）。
    this.lastVfxActivity = this.vfx.setActivity({ ...this.data!, planet }, {
      buildings: this.interaction?.layers.buildings,
      power: this.interaction?.layers.power,
    });
    this.sorterRigs.refresh(sorters, this.groundMap, planet.surface.face_size, RADIUS, ('tick' in planet ? planet.tick : runtime?.tick) ?? 0);
    this.layer('buildings').add(this.sorterRigs.group);
    // 炮塔转向跟踪（C2）：重建可转向炮管列表（保留已有偏航角，模型重建时不跳变）。
    const previousAims = new Map(this.turretAims.map((aim) => [aim.id, aim]));
    this.turretAims = [];
    for (const building of visibleBuildings) {
      if (!/turret|missile|cannon|defense/.test(building.type)) continue;
      const model = this.staticEntities.get(`building:${building.id}`)?.group;
      const barrel = model?.getObjectByName('turret-barrel');
      if (!model || !barrel) continue;
      const previous = previousAims.get(building.id);
      this.turretAims.push({ id: building.id, group: model, barrel, yaw: previous?.yaw ?? 0, targetYaw: previous?.targetYaw ?? 0 });
    }
    for (const resource of planet.resources ?? []) {
      if (!this.known(resource.position)) continue;
      const covered = occupiedTiles.has(`${resource.position.x}:${resource.position.y}`);
      // 造型按 kind + 位置变体 + 枯竭/被占地状态重建；剩余量只影响枯竭标志，不逐帧换模型。
      const depleted = Boolean(resource.depleted) || (resource.behavior === 'finite' && resource.remaining === 0);
      const variant = (Math.abs(Math.round(resource.position.x)) * 7 + Math.abs(Math.round(resource.position.y)) * 13) % 3;
      retain(`resource:${resource.kind}:${resource.position.x}:${resource.position.y}`, [resource.kind, resource.position.x, resource.position.y, covered, depleted, variant], () => {
        const group = createOreDeposit(resource.kind, { variant, covered, depleted });
        this.place(group, resource.position, 'resources');
        return group;
      });
    }
    // 施工：3A 画质起不再画四角脚手架，改由 VFX 层的全息分身表达（`syncConstruction`，
    // 目标模型 + 青色全息 + 按进度自下而上溶解）；进度条 billboard 仍由 tactical-overlays 画。
    for (const [key, entry] of this.staticEntities) {
      if (!staticKeys.has(key)) { this.removeModel(entry.group); this.staticEntities.delete(key); }
    }
    this.syncPowerAlertMarks(visibleBuildings);
    // 状态灯只挂己方建筑（不暴露对方产线），状态只取权威 runtime.state。
    this.statusLights.sync(visibleBuildings, playerId, id => this.staticEntities.get(`building:${id}`)?.group, this.layer('buildings'));
    const batchEntries = [...this.staticEntities.values()].map(({ group }) => ({
      root: group, layer: group.parent!, tile: group.userData.tile as TilePoint,
    }));
    this.staticBatches.refresh(batchEntries, group => group.userData.industryActive === false);
    this.dynamicBatches.refresh(batchEntries);

    const movingKeys = new Set<string>();
    const move = (id: string, type: string, faction: UnitFaction, position: Position, layer: string, scale: number, airborne = false, normal?: THREE.Vector3, altitude?: number, motion?: { heading?: number | null; sway?: number; phase?: number; unitId?: string }) => {
      movingKeys.add(id);
      this.trackMotion(id, type, faction, position, layer, scale, airborne, normal, altitude, motion);
    };
    const fogHostile = this.data.darkFogHostile ?? false;
    if (planet.planet_id !== this.lastMotionPlanetId) {
      this.unitMotion.clear();
      this.activeMoveTokens.clear();
      this.mechaDrive = null;
      this.activeDirectMechaId = null;
      this.followDirectMecha = false;
      this.lastMotionPlanetId = planet.planet_id;
    }
    const motionInputs: UnitAuthoritativeInput[] = [];
    // 部队观感：行军军团（attack/retreat 有目标）按成员名单排出楔形槽位；
    // 交火中的单位（attack_target / combat_anchor）不吃槽位，保持真实站位。
    const layouts = squadLayouts(planet.units ?? {}, runtime?.combat_squads);
    for (const unit of Object.values(planet.units ?? {})) {
      if (unit.owner_id === playerId || this.visible(unit.position)) {
        const faction = unitFaction(unit, playerId, fogHostile);
        const layout = layouts.get(unit.id);
        const engaged = Boolean(unit.attack_target || unit.combat_anchor);
        const phase = hashUnitId(unit.id);
        const heading = unitHeading(unit, {
          target: this.resolveAttackTargetPosition(unit.attack_target) ?? unit.combat_anchor,
          slotHeading: layout?.heading,
        });
        // 细分网格：单位占 1 cell（士兵站在小格里，不再占旧的一大格），模型按 cell 的 .72 缩放。
        // 编队偏移是纯渲染：authority position 不动，点击/选择/战斗锚点仍按真位置走。
        const renderPosition = layout && !engaged ? layout.slot : unit.position;
        motionInputs.push({
          id: unit.id,
          position: { x: renderPosition.x, y: renderPosition.y },
          authoritativeTile: { x: Math.round(unit.position.x), y: Math.round(unit.position.y) },
          domain: unit.domain,
          moveSpeed: unit.move_speed,
          path: unit.path,
          pathIndex: unit.path_index,
          moveProgress: unit.move_progress,
          blockedTicks: unit.blocked_ticks,
          orderPos: unit.order_pos ?? null,
          preferredHeading: heading,
          idleHeading: (phase - 0.5) * 0.5,
        });
        move(`unit:${unit.id}`, unit.type, faction, renderPosition, 'units', .72, false, undefined, undefined, {
          heading,
          sway: unitSways(unit.type) ? 1 : 0,
          phase,
          unitId: unit.id,
        });
        // 血条（C2）：头顶 billboard，受击比例实时更新，按阵营着色；中立黑雾头顶挂「中立」标签
        this.syncUnitBar(this.moving.get(`unit:${unit.id}`), unit, faction);
        // 机甲 operator 名牌（第 22 轮 §5）：让每个代理「宣传自己在操作」。
        this.syncMechaOperatorTag(this.moving.get(`unit:${unit.id}`), unit);
        // 运输机器人车顶货物方块：载货期间（装货/运送/卸货）都显示，颜色取物品配色表。
        const robot = this.moving.get(`unit:${unit.id}`)?.group.getObjectByName('transport-robot-cargo');
        if (robot instanceof THREE.Mesh) {
          const cargo = transportCargo(unit);
          robot.visible = Boolean(cargo);
          if (cargo) {
            // 货箱材质是这台机器人独有的（IndustrialModels.unit 里为运输机器人单独克隆），
            // 直接写色不会波及底盘/全场铜件——共享材质池被写色过一次，全场都会跟着变。
            const material = robot.material as THREE.MeshStandardMaterial;
            material.color.set(getItemColorValue(cargo.item_id, getItemCatalogEntry(this.data.catalog, cargo.item_id)?.color));
          }
        }
      }
    }
    this.unitMotion.syncAuthoritative(motionInputs, this.buildUnitMotionWorld(), this.frozen);
    for (const input of motionInputs) {
      const entry = this.moving.get(`unit:${input.id}`);
      const sample = this.unitMotion.getSample(input.id);
      if (entry && sample) {
        this.applyUnitMotionSample(entry, sample, 0, 0, this.reducedMotion.matches);
      }
    }
    for (const enemy of runtime?.enemy_forces ?? []) {
      if (this.visible(enemy.position)) move(`enemy:${enemy.id}`, enemy.type, fogHostile ? 'fog_hostile' : 'fog_neutral', enemy.position, 'threat', 1);
    }
    for (const [id, entry] of this.moving) {
      if (!movingKeys.has(id)) { this.removeModel(entry.group); this.moving.delete(id); }
    }
    // 高压电网由 VFX 层批量垂链电缆 + 塔冠绝缘子渲染（2 次 draw call 替代旧 150–300+ 条 THREE.Line）。
    this.vfx.syncPowerGrid(buildPowerGridLinks(this.data, pos => this.known(pos)), planet.surface.face_size);
    this.vfx.setPowerGridVisible(this.interaction?.layers.power ?? true);
    // 巡航物流无人机群 + 权威物流载具（logistics_drones / ships / bots）全部合并实例化（总计 ≤7 次 draw call，消除 ~600 零散绘制调用）。
    this.vfx.syncLogisticsHubs(buildLogisticsHubs(this.data, pos => this.visible(pos)), planet.surface.face_size);
    this.vfx.syncLogisticsUnits(buildLogisticsUnits(this.data, pos => this.visible(pos)));
    this.vfx.setLogisticsDronesVisible(this.interaction?.layers.logistics ?? true);
    // 当 `LogisticsDroneSwarm` 已渲染高空抛物线航廊时隐藏旧直线 1px 青丝（清除 07/15 画面杂线）；
    // 仅在 <2 座枢纽的早期小据点保留单次合并 `LineSegments` 航迹。
    const legacyLogisticsLinks: { from: Position; to: Position }[] = [];
    if (!this.vfx.hasActiveLogisticsSwarm()) {
      for (const drone of [...(runtime?.logistics_drones ?? []), ...(runtime?.logistics_ships ?? [])]) {
        if (!this.visible(drone.position)) continue;
        if ('current_planet_id' in drone && drone.current_planet_id && drone.current_planet_id !== planet.planet_id) continue;
        const interplanetary = 'target_planet_id' in drone && drone.target_planet_id && drone.target_planet_id !== planet.planet_id;
        if (!interplanetary && ['takeoff', 'in_flight', 'landing'].includes(drone.status) && drone.target_pos) {
          legacyLogisticsLinks.push({ from: drone.position, to: drone.target_pos });
        }
      }
      for (const bot of runtime?.logistics_bots ?? []) {
        if (bot.status !== 'idle' && this.visible(bot.position) && ['takeoff', 'in_flight', 'landing'].includes(bot.status) && bot.target_pos) {
          legacyLogisticsLinks.push({ from: bot.position, to: bot.target_pos });
        }
      }
    }
    this.syncLinks('logistics', '#7dc5d2', legacyLogisticsLinks);
    this.syncLinks('pipelines', '#76baef', (networks?.pipeline_segments ?? []).map(link => ({ from: link.from_position, to: link.to_position })));
    // 确保每次实体构建/异步换模/矿点重建后，所有新网格与合批材质都挂上空气透视 + Specular AA + 云影。
    this.fog.applyTo(this.world);
  }

  /** 现成 GLB 就绪后重建实体：模型签名不变，所以必须显式丢掉程序化模板与已建实例，
   * 否则 `retain` 会认为「外观没变」而不重建。血条/标签 sprite 挂在实例组上，随组一起换。 */
  private reloadModels() {
    // PBR 贴图与 GLB 同一时机就绪：先换共享材质，再丢模板缓存重建实体。
    this.industrial.upgradeSurfaces();
    this.industrial.reloadTemplates();
    for (const entry of this.staticEntities.values()) this.removeModel(entry.group);
    this.staticEntities.clear();
    for (const entry of this.moving.values()) this.removeModel(entry.group);
    this.moving.clear();
    this.buildEntities();
    this.fog.applyTo(this.world);
  }

  private removeModel(group: THREE.Group) {
    this.industrial.releaseAnimations(group);
    group.removeFromParent();
    // Model geometry/material are cached and shared by the asset library; bar/tag sprites use shared materials.
  }

  /** 头顶 billboard 共享材质：血条底色、各阵营血条色、「中立」标签（全部单位复用，不随单位创建/销毁）。 */
  private spriteMaterial(key: 'bar-bg' | UnitFaction | 'neutral-tag') {
    let material = this.spriteMaterials.get(key);
    if (material) return material;
    // 深度测试开启（不写深度）：球体背面的单位血条/标签不再透过星球显示。
    if (key === 'bar-bg') material = new THREE.SpriteMaterial({ color: 0x11161f, transparent: true, opacity: 0.78, depthWrite: false });
    else if (key === 'neutral-tag') {
      const canvas = document.createElement('canvas');
      canvas.width = 96; canvas.height = 40;
      const context = canvas.getContext('2d');
      if (context && typeof context.fillText === 'function') {
        context.fillStyle = 'rgba(28,22,40,0.82)';
        context.strokeStyle = 'rgba(185,166,230,0.9)';
        context.lineWidth = 2;
        context.beginPath(); context.roundRect?.(3, 3, 90, 34, 8); context.fill(); context.stroke();
        context.font = '600 22px "PingFang SC", "Microsoft YaHei", sans-serif';
        context.textAlign = 'center'; context.textBaseline = 'middle';
        context.fillStyle = '#d9cdf5';
        context.fillText('中立', 48, 21);
      }
      const texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
    } else material = new THREE.SpriteMaterial({ color: FACTION_COLOR[key], transparent: true, depthWrite: false });
    this.spriteMaterials.set(key, material);
    return material;
  }

  /**
   * 缺电/停机建筑头顶的 billboard 角标（试玩 1010 F）：黄底黑闪电 + 红斜杠，
   * 与 2D 视图的缺电角标同一语义。己方建筑才画；随数据出现/消失。
   */
  private syncPowerAlertMarks(buildings: Building[]) {
    const playerId = this.data?.playerId;
    const material = this.powerAlertMaterial();
    const live = new Set<string>();
    for (const building of buildings) {
      if (!isOwnStalledBuilding(building, playerId ?? '')) continue;
      live.add(building.id);
      let sprite = this.powerAlertMarks.get(building.id);
      if (!sprite) {
        sprite = new THREE.Sprite(material);
        sprite.renderOrder = 23;
        this.powerAlertMarksGroup.add(sprite);
        this.powerAlertMarks.set(building.id, sprite);
      }
      // 角标按格宽取 0.42：与单位数量徽标同一量级，醒目但不盖住建筑本体。
      const mark = this.tileScale() * .42;
      sprite.scale.set(mark, mark, 1);
      const normal = this.normal(building.position.x, building.position.y);
      const height = Math.max(.8, getBuildingFootprint(building).height * .86);
      sprite.position.copy(normal).multiplyScalar(RADIUS + this.tileScale() * (height + .45));
    }
    for (const [id, sprite] of this.powerAlertMarks) {
      if (!live.has(id)) { sprite.removeFromParent(); this.powerAlertMarks.delete(id); }
    }
  }

  /** 缺电角标共享材质（懒建，destroy 时统一释放）。 */
  private powerAlertMaterial() {
    let material = this.spriteMaterials.get('power-alert');
    if (material) return material;
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const context = canvas.getContext('2d');
    if (context) {
      const center = size / 2;
      context.beginPath();
      context.arc(center, center, size * 0.46, 0, Math.PI * 2);
      context.fillStyle = 'rgba(255, 176, 32, 0.95)';
      context.fill();
      context.lineWidth = size * 0.06;
      context.strokeStyle = 'rgba(18, 12, 4, 0.9)';
      context.stroke();
      const bolt = size * 0.56;
      context.beginPath();
      context.moveTo(center + 0.16 * bolt, center - 0.5 * bolt);
      context.lineTo(center - 0.24 * bolt, center + 0.04 * bolt);
      context.lineTo(center + 0.02 * bolt, center + 0.04 * bolt);
      context.lineTo(center - 0.14 * bolt, center + 0.5 * bolt);
      context.lineTo(center + 0.26 * bolt, center - 0.06 * bolt);
      context.lineTo(center, center - 0.06 * bolt);
      context.closePath();
      context.fillStyle = 'rgba(24, 16, 2, 0.96)';
      context.fill();
      context.lineCap = 'round';
      context.lineWidth = size * 0.1;
      context.strokeStyle = 'rgba(12, 8, 6, 0.9)';
      context.beginPath(); context.moveTo(size * 0.2, size * 0.82); context.lineTo(size * 0.84, size * 0.2); context.stroke();
      context.lineWidth = size * 0.055;
      context.strokeStyle = 'rgba(255, 86, 70, 0.98)';
      context.beginPath(); context.moveTo(size * 0.2, size * 0.82); context.lineTo(size * 0.84, size * 0.2); context.stroke();
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
    this.spriteMaterials.set('power-alert', material);
    return material;
  }

  /** 单位头顶 billboard：受损时显示血条（阵营色），中立黑雾常驻「中立」标签。 */
  private syncUnitBar(entry: { group: THREE.Group; bar?: { bg: THREE.Sprite; fg: THREE.Sprite; tag?: THREE.Sprite } } | undefined, unit: Unit, faction: UnitFaction) {
    if (!entry) return;
    if (!entry.bar) {
      const bg = new THREE.Sprite(this.spriteMaterial('bar-bg'));
      const fg = new THREE.Sprite(this.spriteMaterial(faction));
      bg.renderOrder = 20;
      fg.renderOrder = 21;
      bg.center.set(0.5, 0.5);
      fg.center.set(0, 0.5);
      bg.scale.set(0.84, 0.1, 1);
      bg.position.set(0, 1.02, 0);
      fg.position.set(-0.4, 1.02, 0);
      entry.group.add(bg, fg);
      entry.bar = { bg, fg };
    }
    const ratio = Math.max(0, Math.min(unit.hp / Math.max(unit.max_hp, 1), 1));
    entry.bar.fg.material = this.spriteMaterial(faction);
    entry.bar.fg.scale.set(Math.max(0.8 * ratio, 0.001), 0.07, 1);
    const damaged = ratio < 0.999;
    entry.bar.bg.visible = damaged;
    entry.bar.fg.visible = damaged;
    if (faction === 'fog_neutral' && !entry.bar.tag) {
      const tag = new THREE.Sprite(this.spriteMaterial('neutral-tag'));
      tag.renderOrder = 22;
      tag.scale.set(0.6, 0.25, 1);
      tag.position.set(0, 1.28, 0);
      entry.group.add(tag);
      entry.bar.tag = tag;
    }
    if (entry.bar.tag) entry.bar.tag.visible = faction === 'fog_neutral';
  }

  /**
   * 机甲头顶的 operator 名牌（第 22 轮 §5）：让每个代理「宣传自己在操作」。
   * `operator == ""`（空闲机甲）不画；等于自己玩家 ID 显示「我」，否则原样显示
   * operator（agent 名）。名牌挂在血条上方，和「中立」标签同一种 billboard。
   */
  private syncMechaOperatorTag(entry: { group: THREE.Group; operatorTag?: { sprite: THREE.Sprite; text: string } } | undefined, unit: Unit) {
    if (!entry) return;
    const operators = this.data?.planet.mecha_operators;
    const operator = operators?.[unit.id] ?? '';
    if (!operator) {
      if (entry.operatorTag) entry.operatorTag.sprite.visible = false;
      return;
    }
    const playerId = this.data?.playerId ?? '';
    const text = operator === playerId ? '我' : operator;
    if (!entry.operatorTag) {
      const sprite = new THREE.Sprite(this.operatorTagMaterial(text));
      sprite.renderOrder = 23;
      sprite.center.set(0.5, 0.5);
      // 尺寸与「中立」标签（0.6×0.25）同量级，宽高比跟画布 128:44 一致。
      sprite.scale.set(0.82, 0.28, 1);
      sprite.position.set(0, 1.3, 0);
      entry.group.add(sprite);
      entry.operatorTag = { sprite, text };
      return;
    }
    if (entry.operatorTag.text !== text) {
      const material = this.operatorTagMaterial(text);
      const previous = entry.operatorTag.sprite.material as THREE.SpriteMaterial;
      entry.operatorTag.sprite.material = material;
      // 名牌材质按文本缓存，切换文本时不释放旧材质（可能还有别的机甲在用）。
      entry.operatorTag.text = text;
      entry.operatorTag.sprite.visible = true;
    }
    entry.operatorTag.sprite.visible = true;
  }

  /** operator 名牌材质：按文本缓存（同一 agent 的多台机甲共用一张贴图）。 */
  private operatorTagMaterial(text: string): THREE.SpriteMaterial {
    const key = `mecha-operator:${text}`;
    const cached = this.spriteMaterials.get(key);
    if (cached) return cached;
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 44;
    const context = canvas.getContext('2d');
    if (context && typeof context.fillText === 'function') {
      context.fillStyle = 'rgba(16,30,26,0.82)';
      context.strokeStyle = 'rgba(126,247,176,0.9)';
      context.lineWidth = 2;
      context.beginPath();
      context.roundRect?.(3, 3, 122, 38, 9);
      context.fill();
      context.stroke();
      context.font = '600 22px "PingFang SC", "Microsoft YaHei", sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillStyle = '#c8ffdd';
      context.fillText(text, 64, 23);
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
    this.spriteMaterials.set(key, material);
    return material;
  }

  /**
   * 消费一条战斗事件总线事件（C2：damage_applied → 弹道/枪口/命中/飘字/护盾波纹；
   * entity_destroyed → 爆炸/残骸）。seq 去重与 2D 一致；frozen 模式不演出。
   */
  handleBattleEvent(event: BattleEvent) {
    if (this.destroyed || this.frozen) return;
    if (event.seq <= this.lastBattleSeq) return;
    this.lastBattleSeq = event.seq;
    this.combat.spawnSpecs(specsFromCombatEvent(event, (entityId) => this.resolveCombatPoint(entityId)));
    // 3A 画质：同一批事件展开成粒子/曳光/焦痕/冲击波/点光源（事件口径不变）。
    this.vfx.combatEvent(
      event,
      (entityId) => this.resolveCombatPoint(entityId),
      this.camera.position.clone().normalize().multiplyScalar(RADIUS),
    );
  }

  /** 实体 id → 战斗演出锚点（建筑取模型位置，单位取平滑后的实时位置；小队未在 3D 渲染，解析为 null）。 */
  private resolveCombatPoint(entityId: string | undefined | null): CombatPoint | null {
    if (!entityId || !this.data) return null;
    const playerId = this.data.playerId;
    const ownerOf = (ownerId: string | undefined): CombatPoint['owner'] => (
      ownerId === playerId ? 'own' : ownerId === 'dark_fog' ? 'darkfog' : 'enemy'
    );
    const building = this.staticEntities.get(`building:${entityId}`)?.group;
    if (building) {
      const data = this.data.planet.buildings?.[entityId];
      return { x: building.position.x, y: building.position.y, z: building.position.z, owner: ownerOf(data?.owner_id), kind: 'building' };
    }
    const unit = this.moving.get(`unit:${entityId}`)?.group;
    if (unit) {
      const data = this.data.planet.units?.[entityId];
      return { x: unit.position.x, y: unit.position.y, z: unit.position.z, owner: ownerOf(data?.owner_id), kind: 'unit' };
    }
    const enemy = this.moving.get(`enemy:${entityId}`)?.group;
    if (enemy) {
      return { x: enemy.position.x, y: enemy.position.y, z: enemy.position.z, owner: 'darkfog', kind: 'unit' };
    }
    return null;
  }

  /** 炮塔转向：每 0.3s 重选最近敌对目标，逐帧平滑转到目标方位（无目标保持当前朝向）。 */
  private updateTurretAims(dt: number, now: number) {
    if (this.turretAims.length === 0 || !this.data) return;
    if (now >= this.aimRetargetAt) {
      this.aimRetargetAt = now + 300;
      const playerId = this.data.playerId;
      const hostiles: THREE.Vector3[] = [];
      for (const unit of Object.values(this.data.planet.units ?? {})) {
        if (unit.owner_id !== playerId && unit.hp > 0) hostiles.push(this.normal(unit.position.x, unit.position.y).multiplyScalar(RADIUS));
      }
      for (const force of this.data.runtime?.enemy_forces ?? []) {
        hostiles.push(this.normal(force.position.x, force.position.y).multiplyScalar(RADIUS));
      }
      const maxRange = this.tileScale() * 26;
      for (const aim of this.turretAims) {
        let best: THREE.Vector3 | null = null;
        let bestDistance = maxRange;
        for (const hostile of hostiles) {
          const distance = hostile.distanceTo(aim.group.position);
          if (distance < bestDistance) {
            bestDistance = distance;
            best = hostile;
          }
        }
        if (best) {
          const local = best.clone().sub(aim.group.position).applyQuaternion(aim.group.quaternion.clone().invert());
          aim.targetYaw = Math.atan2(local.x, local.z);
        }
      }
    }
    for (const aim of this.turretAims) {
      // 最短角差插值（~5rad/s 上限），避免 180° 反转抽搐
      let delta = aim.targetYaw - aim.yaw;
      delta = Math.atan2(Math.sin(delta), Math.cos(delta));
      aim.yaw += THREE.MathUtils.clamp(delta, -dt * 5, dt * 5);
      aim.barrel.rotation.y = aim.yaw;
    }
  }

  /** 实体 id → 朝向参考点（单位取真位置，建筑取占地中心；查不到返回 null）。 */
  private resolveAttackTargetPosition(entityId: string | undefined): Position | null {
    if (!entityId || !this.data) return null;
    const unit = this.data.planet.units?.[entityId];
    if (unit && unit.hp > 0) return unit.position;
    const building = this.data.planet.buildings?.[entityId];
    if (building) {
      const tile = footprintCenterTile(building.position, getBuildingFootprint(building), this.data.planet.surface.face_size);
      return { x: tile.x, y: tile.y, z: 0 };
    }
    return null;
  }

  private buildUnitMotionWorld(): UnitMotionWorld {
    const data = this.data!;
    const planet = data.planet;
    const groundMap = this.groundMap;
    return {
      faceSize: planet.surface.face_size,
      tickRate: data.tickRate && data.tickRate > 0 ? data.tickRate : 10,
      isTileBlocked: (x: number, y: number): boolean => {
        const rx = Math.round(x);
        const ry = Math.round(y);
        if (groundMap?.has(`${rx}:${ry}`)) return true;
        const terrain = getTerrainTile(planet, rx, ry);
        return terrain === 'water' || terrain === 'blocked' || terrain === 'lava';
      },
    };
  }

  private applyUnitMotionSample(
    entry: MovingEntry,
    sample: UnitMotionSample,
    dt: number,
    seconds: number,
    reducedMotion: boolean,
  ) {
    if (!this.data) return;
    const faceSize = this.data.planet.surface.face_size;
    const tileScale = this.tileScale();
    const { from, yaw, pitch, roll, basis, baseQuat } = this.motionScratch;
    from.set(sample.normal.x, sample.normal.y, sample.normal.z).normalize();
    const altitudeLift = this.frozen ? 0 : Math.max(0, sample.altitudeOffset);
    const radius = RADIUS + tileScale * (0.025 + altitudeLift);
    entry.group.position.copy(from).multiplyScalar(radius);
    entry.target.copy(entry.group.position);
    const frame = tileFrame(sample.tile, faceSize);
    const { to: eastProj, up: southProj } = this.motionScratch;
    eastProj.copy(frame.east).addScaledVector(from, -frame.east.dot(from)).normalize();
    southProj.crossVectors(eastProj, from).normalize();
    basis.makeBasis(eastProj, from, southProj);
    baseQuat.setFromRotationMatrix(basis);
    baseQuat.multiply(yaw.setFromAxisAngle(UP_AXIS, sample.heading));
    entry.yaw = sample.heading;
    entry.yawTarget = sample.heading;
    entry.group.quaternion.copy(baseQuat);

    // 飞行模式采用引擎输出的加速前倾 pitch 与转向侧倾 bank；贴地步行保留步态摇摆 sway。
    if (!this.frozen && !reducedMotion && (sample.flight || altitudeLift > 0.05)) {
      if (Math.abs(sample.pitch) > 1e-5) {
        entry.group.quaternion.multiply(pitch.setFromAxisAngle(RIGHT_AXIS, sample.pitch));
      }
      if (Math.abs(sample.bank) > 1e-5) {
        entry.group.quaternion.multiply(roll.setFromAxisAngle(FORWARD_AXIS, sample.bank));
      }
      entry.pitch = 0;
    } else if (entry.sway) {
      const wanted = this.frozen || reducedMotion
        ? 0
        : sample.moving
          ? Math.sin(seconds * 6 + (entry.phase ?? 0) * Math.PI * 2) * 0.085
          : 0;
      let next = dt > 0
        ? (entry.pitch ?? 0) + (wanted - (entry.pitch ?? 0)) * Math.min(1, dt * 10)
        : wanted;
      if (Math.abs(next - wanted) < 1e-4) next = wanted;
      entry.pitch = next;
      if (Math.abs(next) > 1e-6) {
        entry.group.quaternion.multiply(pitch.setFromAxisAngle(RIGHT_AXIS, next));
      }
    }

    this.syncFlightThruster(entry, sample, altitudeLift, seconds, reducedMotion);

    if (entry.unitId) {
      this.vfx.updateSelectedUnitPose(entry.unitId, from, baseQuat);
    }
  }

  /** 飞行模式底部推进器微光：随飞行高度与移动状态平滑显现/脉冲，贴地或冻结时完全隐藏。 */
  private syncFlightThruster(
    entry: MovingEntry,
    sample: UnitMotionSample,
    altitudeLift: number,
    seconds: number,
    reducedMotion: boolean,
  ) {
    const visible = !this.frozen && (sample.flight || altitudeLift > 0.06);
    if (!visible) {
      if (entry.thruster) entry.thruster.visible = false;
      return;
    }
    if (!entry.thruster) {
      const geom = new THREE.ConeGeometry(0.22, 0.55, 10, 1, true);
      geom.rotateX(Math.PI);
      geom.translate(0, -0.28, 0);
      const mat = new THREE.MeshBasicMaterial({
        color: 0x5cecff,
        transparent: true,
        opacity: 0.78,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const mesh = new THREE.Mesh(geom, mat);
      mesh.name = 'mecha-flight-thruster';
      mesh.renderOrder = 14;
      entry.group.add(mesh);
      entry.thruster = mesh;
    }
    entry.thruster.visible = true;
    const intensity = Math.min(1, Math.max(0.25, altitudeLift / 1.35));
    const pulse = reducedMotion ? 1 : 0.88 + 0.16 * Math.sin(seconds * 22 + (entry.phase ?? 0) * 6.28);
    const boost = sample.moving ? 1.25 : 0.85;
    entry.thruster.scale.set(0.95 * intensity, intensity * boost * pulse, 0.95 * intensity);
    (entry.thruster.material as THREE.MeshBasicMaterial).opacity = 0.72 * intensity;
  }

  /** 只读查询单位当前平滑视觉状态（供调试/自动化验证采样）。 */
  getUnitVisualState(unitId: string): (UnitMotionSample & { worldPos: [number, number, number] }) | null {
    const sample = this.unitMotion.getSample(unitId);
    if (!sample) return null;
    const entry = this.moving.get(`unit:${unitId}`);
    const pos = entry?.group.position;
    return {
      ...sample,
      worldPos: pos ? [pos.x, pos.y, pos.z] : [sample.normal.x * RADIUS, sample.normal.y * RADIUS, sample.normal.z * RADIUS],
    };
  }

  private trackMotion(id: string, type: string, faction: UnitFaction, position: Position, layer: string, scale: number, airborne: boolean, normal?: THREE.Vector3, altitude?: number, motion?: { heading?: number | null; sway?: number; phase?: number; unitId?: string }) {
    const signature = JSON.stringify([type, faction, layer]);
    let entry = this.moving.get(id);
    if (entry && entry.signature !== signature) { this.removeModel(entry.group); this.moving.delete(id); entry = undefined; }
    const previousPosition = entry?.group.position.clone();
    if (!entry) {
      const group = this.industrial.unit(type, faction);
      entry = { group, target: new THREE.Vector3(), signature, baseScale: group.scale.clone(), unitId: motion?.unitId };
      // 无朝向的单位按 id 给一点静止朝向抖动，避免整排同向罚站（新建即写入）。
      if (motion?.heading == null && motion?.phase != null) entry.yaw = (motion.phase - 0.5) * 0.5;
      this.moving.set(id, entry);
    }
    if (motion?.unitId !== undefined) entry.unitId = motion.unitId;
    if (motion?.heading != null) entry.yawTarget = motion.heading;
    if (motion?.sway != null) entry.sway = motion.sway;
    if (motion?.phase != null) entry.phase = motion.phase;
    // 新建单位（还没转过朝向）直接贴目标朝向，不等逐帧平滑甩头。
    if (entry.yaw === undefined && entry.yawTarget !== undefined) entry.yaw = entry.yawTarget;
    const group = entry.group;
    group.scale.copy(entry.baseScale);
    this.place(group, position, layer, scale);
    // 已平滑到的朝向/行军摆动要重新叠上（place 每轮按格坐标重建局部坐标系，会清掉旋转）。
    if (entry.yaw) group.quaternion.multiply(this.motionScratch.yaw.setFromAxisAngle(UP_AXIS, entry.yaw));
    if (entry.pitch) group.quaternion.multiply(this.motionScratch.pitch.setFromAxisAngle(RIGHT_AXIS, entry.pitch));
    if (normal) {
      group.position.copy(normal).multiplyScalar(RADIUS + this.tileScale() * .025);
      group.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), normal);
    }
    if (airborne) group.position.normalize().multiplyScalar(RADIUS + this.tileScale() * .4);
    if (altitude !== undefined) group.position.normalize().multiplyScalar(RADIUS + this.tileScale() * altitude);
    entry.target.copy(group.position);
    if (previousPosition && !this.frozen && previousPosition.distanceTo(entry.target) < RADIUS) group.position.copy(previousPosition);
  }

  private syncLinks(layer: string, color: string, links: { from: Position; to: Position }[]) {
    const visible = links.filter(link => this.known(link.from) && this.known(link.to));
    const signature = JSON.stringify([this.data!.planet.surface.face_size,
      visible.map(link => [link.from.x, link.from.y, link.to.x, link.to.y])]);
    if (this.linkSignatures.get(layer) === signature) return;
    this.linkSignatures.set(layer, signature);
    const group = this.layer(layer);
    for (const child of [...group.children]) {
      if (!(child instanceof THREE.Line)) continue;
      child.geometry.dispose();
      (Array.isArray(child.material) ? child.material : [child.material]).forEach(material => material.dispose());
      child.removeFromParent();
    }
    if (visible.length === 0) return;
    // 将整层全部连线合并为单个 THREE.LineSegments（固定 1 次 draw call 替代 N 条 THREE.Line）。
    const segsPerLink = 16;
    const positions = new Float32Array(visible.length * segsPerLink * 2 * 3);
    const liftRadius = RADIUS + this.tileScale() * 0.18;
    const pPrev = new THREE.Vector3();
    const pCurr = new THREE.Vector3();
    let cursor = 0;
    for (const link of visible) {
      const a = this.normal(link.from.x, link.from.y);
      const b = this.normal(link.to.x, link.to.y);
      pPrev.copy(a).normalize().multiplyScalar(liftRadius);
      for (let i = 1; i <= segsPerLink; i++) {
        pCurr.copy(a).lerp(b, i / segsPerLink).normalize().multiplyScalar(liftRadius);
        positions[cursor++] = pPrev.x;
        positions[cursor++] = pPrev.y;
        positions[cursor++] = pPrev.z;
        positions[cursor++] = pCurr.x;
        positions[cursor++] = pCurr.y;
        positions[cursor++] = pCurr.z;
        pPrev.copy(pCurr);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.computeBoundingSphere();
    const segments = new THREE.LineSegments(
      geometry,
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.8 }),
    );
    segments.name = `links-${layer}`;
    segments.raycast = () => {};
    group.add(segments);
  }

  /** 地表标记共享材质（userData.shared：清理标记时只释放几何）。 */
  private markMaterial(color: string, opacity: number) {
    const key = `${color}:${opacity}`;
    let material = this.markMaterials.get(key);
    if (!material) {
      material = new THREE.MeshBasicMaterial({ color, transparent: true, opacity, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
      material.userData.shared = true;
      this.fog.apply(material);
      this.markMaterials.set(key, material);
    }
    return material;
  }

  /** 地块描边：贴地色带（WebGL 线宽恒 1px，近景几乎看不见）。 */
  private tileOutline(tile: TilePoint, color: string) {
    const size = this.data!.planet.surface.face_size;
    // 四角 = 相邻 cell 中心方向（tileQuad）：框就是 1 cell，不多不少。
    const loop = tileQuad(tile, size);
    const mesh = new THREE.Mesh(ribbonGeometry(loop, RADIUS + this.tileScale() * 0.06, this.tileScale() * 0.045), this.markMaterial(color, 0.95));
    mesh.renderOrder = 12;
    return mesh;
  }

  private clearMarks(group: THREE.Group) {
    group.traverse((o) => {
      if (o instanceof THREE.Mesh || o instanceof THREE.Line) {
        // 共享几何（ghost 箭头等按模块缓存的几何）不随重建释放。
        if (!o.geometry.userData.shared) o.geometry.dispose();
        for (const material of Array.isArray(o.material) ? o.material : [o.material]) if (!material.userData.shared) material.dispose();
      } else if (o instanceof THREE.Sprite && !o.material.userData.shared) {
        o.material.map?.dispose();
        o.material.dispose();
      }
    });
    group.clear();
  }

  /** 补给光环与网格：只在其输入变化时重建（hover/选中变化不触发）。 */
  private updateStaticMarks() {
    const data = this.data!, layers = this.interaction!.layers;
    // 3A 画质：补给光环改由 VFX 层的 `SupplyAuraLayer` 画（细虚线 + 极淡渐变），
    // 这里不再生成粗色带；签名只保留网格，避免无谓重建。
    const grids = layers.grid && 'bounds' in data.planet ? [data.planet.bounds, ...(data.planet.surface_patches ?? []).map(p => p.bounds)] : [];
    const size = data.planet.surface.face_size;
    const signature = JSON.stringify([size, grids]);
    if (signature === this.staticMarksSignature) return;
    this.staticMarksSignature = signature;
    this.clearMarks(this.staticMarks);
    for (const b of grids) {
      const stride = Math.max(1, Math.ceil(Math.max(b.width, b.height) / 64));
      const points: THREE.Vector3[] = [];
      for (let y = b.y; y < b.y + b.height; y += stride) for (let x = b.x; x < b.x + b.width; x += stride) {
        const face = surfaceFace({ x, y }, size);
        const right = Math.min(x + stride, (face % 3 + 1) * size, b.x + b.width);
        const bottom = Math.min(y + stride, (Math.floor(face / 3) + 1) * size, b.y + b.height);
        const corners = [[x-.5,y-.5],[right-.5,y-.5],[right-.5,bottom-.5],[x-.5,bottom-.5]];
        const normals = corners.map(([cx,cy]) => tileNormal({x:cx,y:cy}, size, face).multiplyScalar(RADIUS+.001));
        for(let i=0;i<4;i++) points.push(normals[i],normals[(i+1)%4]);
      }
      this.staticMarks.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(points), new THREE.LineBasicMaterial({ color: '#85bec6', transparent: true, opacity: 0.16 })));
    }
  }

  private updateMarks() {
    this.clearMarks(this.marks);
    if (!this.data || !this.interaction) return;
    this.updateStaticMarks();
    const add = (tile: TilePoint, color: string) => {
      this.marks.add(this.tileOutline(tile, color));
    };
    // 传送带死端（试玩 1016 U7）：带尾对着空地且带上还压着货——货推到带尾就走不动，
    // 只会堆满后堵回上游（玩家看到的是「熔炉产物阻塞」）。在带尾前方画一道红色短杠。
    if (this.interaction.layers.logistics) {
      const faceSize = this.data.planet.surface.face_size;
      for (const deadEnd of beltDeadEnds(Object.values(this.data.planet.buildings ?? {}), faceSize)) {
        const { east, south } = tileFrame(deadEnd.tile, faceSize);
        const vector = directionVector(deadEnd.direction);
        // 短杠垂直于流向：在格平面内沿 (east, south) 基底的 (-v.y, v.x) 方向铺一条细带。
        // 注意 loop 是**单位法线**，偏移量是弧度 = 世界长度 / RADIUS（写 0.3 会得到 30 格长的线）。
        const ts = this.tileScale();
        const half = (ts * .3) / RADIUS;
        // 紧挨带尾端口（格边外推 .2 格，避开端盖遮挡），像一道挡板；画在前方格中心会和带子脱开半格。
        const reach = (ts * .7) / RADIUS;
        const normal = tileNormal(deadEnd.tile, faceSize)
          .addScaledVector(east, reach * vector.x)
          .addScaledVector(south, reach * vector.y)
          .normalize();
        const loop = [-half, 0, half].map(offset => normal.clone()
          .addScaledVector(south, offset * vector.x)
          .addScaledVector(east, -offset * vector.y)
          .normalize());
        // 高架带：短杠抬到该层带面高度（悬在带尾前方），不贴地。
        const mesh = new THREE.Mesh(ribbonGeometry(loop, RADIUS + ts * (.07 + deadEnd.elevation * BELT_LEVEL_HEIGHT), Math.max(ts * .07, .02)), this.markMaterial('#ff5757', .95));
        mesh.renderOrder = 13;
        this.marks.add(mesh);
      }
    }
    // 传送带堵塞（试玩 1016 B1）：服务端 belt_blocked 告警指向被堵的带格本身
    // （上游矿机的「产物阻塞」只是症状）。与死端同一道红杠、同一位置口径，
    // 判定见 blockedBeltMarks（只标本行星上确实存在、且告警仍成立的带格）。
    if (this.interaction.layers.logistics && this.data.alerts?.length) {
      const faceSize = this.data.planet.surface.face_size;
      const ts = this.tileScale();
      for (const mark of blockedBeltMarks(this.data.alerts, Object.values(this.data.planet.buildings ?? {}))) {
        const { east, south } = tileFrame(mark.tile, faceSize);
        const normal = tileNormal(mark.tile, faceSize);
        const output = mark.belt.conveyor?.output;
        const vector = isCardinalDirection(output) ? directionVector(output) : { x: 1, y: 0 };
        const half = (ts * .3) / RADIUS;
        const loop = [-half, 0, half].map(offset => normal.clone()
          .addScaledVector(south, offset * vector.x)
          .addScaledVector(east, -offset * vector.y)
          .normalize());
        const mesh = new THREE.Mesh(ribbonGeometry(loop, RADIUS + ts * (.07 + beltElevation(mark.belt) * BELT_LEVEL_HEIGHT), Math.max(ts * .07, .02)), this.markMaterial('#ff5757', .95));
        mesh.renderOrder = 14;
        this.marks.add(mesh);
      }
    }
    // 3A 画质：选中/悬停反馈由 VFX 层画（建筑 = 四角括号 + 地面光晕，单位 = 细环 + 方向三角），
    // 不再用每格一条粗色带。颜色语义沿用旧口径（SELECTION_COLORS）。
    this.syncVfxSelection();
    // 运输机器人：选中时画起点→终点虚线（可一次多选，同一路线只画一条）。
    this.updateHaulRoutes();
    if (this.interaction.hoveredTile) {
      const tile = this.interaction.hoveredTile;
      if (this.interaction.interactionMode.kind === 'attack') add(tile, '#ff6666');
    }
    this.syncOrderPreviewPath();
    this.updateBuildGhost();
    this.syncTacticalOverlays();
    this.fog.applyTo(this.ghostMarks);
    this.fog.applyTo(this.sorterGhost.group);
    this.fog.applyTo(this.conveyorGhost.group);
    this.fog.applyTo(this.rangeCircles.group);
    this.fog.applyTo(this.detectionMarks.group);
  }

  /** 指令模式悬停测地线预览（move / attack / attack_move / patrol）：从已选己方单位连向悬停格。 */
  private syncOrderPreviewPath() {
    const data = this.data, interaction = this.interaction;
    if (!data || !interaction || !interaction.hoveredTile) {
      this.commandMarkers.setPreviewPath(null);
      return;
    }
    const mode = interaction.interactionMode;
    let kind: OrderPathKind | null = null;
    if (mode.kind === 'move') kind = 'move';
    else if (mode.kind === 'attack') kind = 'attack';
    else if (mode.kind === 'unit_order' && (mode.order === 'attack_move' || mode.order === 'patrol')) {
      kind = mode.order;
    }
    if (!kind) {
      this.commandMarkers.setPreviewPath(null);
      return;
    }
    const ids = new Set<string>(interaction.selectedUnits ?? []);
    if (interaction.selected?.kind === 'unit') ids.add(interaction.selected.id);
    const origins: TilePoint[] = [];
    for (const id of ids) {
      const unit = data.planet.units?.[id];
      if (!unit || unit.hp <= 0 || unit.owner_id !== data.playerId) continue;
      origins.push({ x: Math.round(unit.position.x), y: Math.round(unit.position.y) });
    }
    if (origins.length === 0) {
      this.commandMarkers.setPreviewPath(null);
      return;
    }
    const preview: OrderPathPreview = { origins, target: interaction.hoveredTile, kind };
    this.commandMarkers.setPreviewPath(preview);
  }

  /**
   * 射程圈 / 侦测点 / 施工进度（第 20 轮 R20-B）。
   *
   * 射程圈：建造模式悬停格 → catalog 的 combat_range/power_range（圆心 = 占地中心）；
   * 选中防御建筑 → runtime.functions.combat.range（圆心 = 占地中心）。判定纯函数在 range-circles。
   * 侦测点：runtime.detections[].detected_positions（与 2D 同源），随敌情图层开关。
   * 施工进度：runtime.construction_tasks 的 remaining/total，画在脚手架上方的 billboard。
   */
  private syncTacticalOverlays() {
    const data = this.data, interaction = this.interaction;
    if (!data || !interaction) return;
    // 补给光环不参与下面的签名短路：图层/数据变化（运行/停机）必须立刻反映到环上。
    this.vfx.syncAuras(interaction.layers.logistics ? buildSupplyAuras(data) : [], data.planet.surface.face_size);
    const faceSize = data.planet.surface.face_size;
    const mode = interaction.interactionMode;
    const hovered = interaction.hoveredTile;
    // 输入签名短路：updateMarks 在每次悬停/选中/数据刷新时都会调用，叠加层输入没变就
    // 不重建（hover 变化只影响建造 ghost 的射程圈，其余两项与 hover 无关）。
    const selectedBuilding = interaction.selected?.kind === 'building'
      ? data.planet.buildings?.[interaction.selected.id]
      : undefined;
    const signature = JSON.stringify([
      faceSize,
      interaction.layers.selection, interaction.layers.threat, interaction.layers.construction,
      mode.kind === 'build' ? mode.buildingType : null,
      mode.kind === 'build' ? hovered : null,
      interaction.selected?.kind === 'building' ? interaction.selected.id : null,
      selectedBuilding?.position ?? null,
      // runtime（侦测点/施工进度）与 catalog（射程圈）按引用比较：查询层结构共享，
      // 未变时引用不变（2s 轮询/事件刷新才换引用）。
      refId(data.runtime), refId(data.catalog), refId(selectedBuilding), refId(data.planet.buildings),
    ]);
    if (signature === this.tacticalOverlaySignature) return;
    this.tacticalOverlaySignature = signature;
    const circles: RangeCircleItem[] = [];
    if (mode.kind === 'build' && hovered && interaction.layers.selection) {
      const footprint = getBuildingCatalogEntry(data.catalog, mode.buildingType)?.footprint ?? { width: 1, height: 1 };
      const center = footprintCenterTile(hovered, footprint, faceSize);
      for (const spec of resolveGhostRangeCircles(data.catalog, mode.buildingType)) {
        circles.push({ key: `ghost:${spec.kind}`, center, spec });
      }
    }
    if (interaction.layers.selection && interaction.selected?.kind === 'building') {
      const building = data.planet.buildings?.[interaction.selected.id];
      const range = resolveSelectedCombatRange(building);
      if (building && range !== undefined) {
        const center = footprintCenterTile({ x: Math.round(building.position.x), y: Math.round(building.position.y) }, getBuildingFootprint(building), faceSize);
        circles.push({ key: `selected:${building.id}`, center, spec: { kind: 'combat', radiusTiles: range } });
      }
    }
    this.rangeCircles.sync(circles, faceSize);

    // 侦测点/施工进度只画已探索格（与施工脚手架同一口径）：未探索区域连地形都没有。
    const detections = interaction.layers.threat
      ? (data.runtime?.available ? data.runtime.detections ?? [] : []).flatMap(detection => detection.detected_positions ?? [])
        .filter(position => this.known(position))
      : [];
    this.detectionMarks.sync(detections, faceSize);

    const bars = (data.runtime?.available ? data.runtime.construction_tasks ?? [] : []).map(task => ({
      id: task.id,
      tile: { x: Math.round(task.position.x), y: Math.round(task.position.y) },
      progress: constructionBarProgress(task),
    })).filter(bar => this.known(bar.tile));
    this.constructionBars.sync(interaction.layers.construction ? bars : [], faceSize);
    // 施工全息（目标模型 + 按进度溶解）：与进度条同一份 tasks/进度口径。
    this.vfx.syncConstruction(
      interaction.layers.construction
        ? buildHoloTasks(data.runtime?.available ? data.runtime.construction_tasks ?? [] : [], data.catalog, faceSize, task => this.known(task.position))
        : [],
      faceSize,
    );
  }

  /** 选中/悬停反馈（VFX 层）：括号/细环/方向三角，颜色沿用旧语义。 */
  private syncVfxSelection() {
    const data = this.data, interaction = this.interaction;
    if (!data || !interaction) return;
    // 收拢动画的时间基必须与 `SelectionOverlay.animate` 同一个时钟（`VfxLayer.currentTime`），
    // 否则页面时间（几十秒）与场景累计 dt 恒差一个 t0，括号永远停在最暗、收拢不播（审查 H2）。
    this.vfx.syncSelection(
      buildSelectionItems(data, interaction),
      data.planet.surface.face_size,
      this.vfx.currentTime,
    );
    // 同步选框重建后立刻贴合移动中单位的平滑姿态，避免单帧闪回权威格。
    const selectedUnitIds = new Set<string>(interaction.selectedUnits ?? []);
    if (interaction.selected?.kind === 'unit') selectedUnitIds.add(interaction.selected.id);
    for (const unitId of selectedUnitIds) {
      const entry = this.moving.get(`unit:${unitId}`);
      const sample = this.unitMotion.getSample(unitId);
      if (entry && sample) {
        this.applyUnitMotionSample(entry, sample, 0, 0, this.reducedMotion.matches);
      }
    }
  }

  /**
   * 3D 全息建造与拆除预览（DSP 标杆 · `BuildGhostHolo`）：
   * 全面替代旧平面色带 / 2D 箭头 / 重复 ghost 网格，零重影叠画：
   * - 拆除模式：悬停或框选己方建筑渲染脉冲绯红 3D 线框笼；
   * - 分拣器 1-Gesture 拖拽：发光 3D 能量连接弧；
   * - 传送带 L 路径拖拽 / Shift+拖拽链建：逐格合法（翠青）/ 非法（绯红）3D 全息剪影；
   * - 单建筑悬停：3D 菲涅尔全息剪影 + 弹簧 90° 旋转 + 方向建筑青/琥珀端口箭头 + 矿脉高亮 + 候选电网预连线弧。
   */
  private updateBuildGhost() {
    this.clearMarks(this.ghostMarks);
    const data = this.data;
    const faceSize = data?.planet.surface.face_size ?? 1;
    // 清理旧版 2D/独立 ghost 通道，避免与 BuildGhostHolo 产生双重重叠渲染。
    this.sorterGhost.refresh([], [], faceSize, RADIUS);
    this.conveyorGhost.refresh([], faceSize, RADIUS);

    const interaction = this.interaction;
    const mode = interaction?.interactionMode;
    if (!data || !interaction || !mode) {
      this.buildGhostHolo.clear();
      return;
    }

    if (mode.kind === 'demolish') {
      this.buildGhostHolo.setSingleGhost(null);
      this.buildGhostHolo.setMiningVeins([], faceSize);
      this.buildGhostHolo.setPowerLinkCandidates(null, [], faceSize);
      this.buildGhostHolo.setPathPreview([], faceSize);
      this.buildGhostHolo.setSorterDragArc(null, faceSize);
      if (this.demolishOverrideTargets && this.demolishOverrideTargets.length > 0) {
        this.buildGhostHolo.setDemolishHighlights(this.demolishOverrideTargets, faceSize);
        return;
      }
      const hovered = interaction.hoveredTile;
      if (!hovered) {
        this.buildGhostHolo.setDemolishHighlights([], faceSize);
        return;
      }
      const buildingId = this.buildingCoveringTile(hovered);
      const building = buildingId ? data.planet.buildings?.[buildingId] : undefined;
      if (building && building.owner_id === data.playerId && !this.hiddenDemolishIds.has(building.id)) {
        this.buildGhostHolo.setDemolishHighlights([{
          id: building.id,
          tile: { x: Math.round(building.position.x), y: Math.round(building.position.y) },
          footprint: getBuildingFootprint(building),
          buildingType: building.type,
        }], faceSize);
      } else {
        this.buildGhostHolo.setDemolishHighlights([], faceSize);
      }
      return;
    }

    this.buildGhostHolo.setDemolishHighlights([], faceSize);

    if (mode.kind !== 'build') {
      this.buildGhostHolo.clear();
      return;
    }

    if (this.sorterDragArcSpec) {
      this.buildGhostHolo.setSingleGhost(null);
      this.buildGhostHolo.setMiningVeins([], faceSize);
      this.buildGhostHolo.setPowerLinkCandidates(null, [], faceSize);
      this.buildGhostHolo.setPathPreview([], faceSize);
      this.buildGhostHolo.setSorterDragArc(this.sorterDragArcSpec, faceSize);
      return;
    }

    this.buildGhostHolo.setSorterDragArc(null, faceSize);

    if (this.pathPreviewItems && this.pathPreviewItems.length > 0) {
      this.buildGhostHolo.setSingleGhost(null);
      this.buildGhostHolo.setMiningVeins([], faceSize);
      this.buildGhostHolo.setPowerLinkCandidates(null, [], faceSize);
      this.buildGhostHolo.setPathPreview(this.pathPreviewItems, faceSize);
      return;
    }

    if (this.beltDragPath.length > 0) {
      this.buildGhostHolo.setSingleGhost(null);
      this.buildGhostHolo.setMiningVeins([], faceSize);
      this.buildGhostHolo.setPowerLinkCandidates(null, [], faceSize);
      const fallbackDir = buildGhostDirection(mode.buildingType, mode.direction, mode.rotation) ?? 'east';
      const items: PathGhostItem[] = this.beltDragPath.map((cell, index) => {
        const next = this.beltDragPath[index + 1]?.tile;
        const prev = this.beltDragPath[index - 1]?.tile;
        const dir = cell.direction ?? (next ? stepDirection(cell.tile, next) : prev ? stepDirection(prev, cell.tile) : null) ?? fallbackDir;
        const elevation = THREE.MathUtils.clamp(Math.round(cell.elevation ?? 0), 0, MAX_BELT_ELEVATION);
        const assessment = assessBuildTiles(data.catalog, mode.buildingType, data.planet, { ...cell.tile, z: 0 }, data.playerId, mode.rotation, data.inventory, data.runtime, elevation, data.mechaUnbound);
        return {
          buildingType: mode.buildingType,
          tile: cell.tile,
          footprint: { width: 1, height: 1 },
          direction: dir,
          elevation,
          valid: !shouldBlockBuildLocally(assessment),
        };
      });
      this.buildGhostHolo.setPathPreview(items, faceSize);
      return;
    }

    this.buildGhostHolo.setPathPreview([], faceSize);

    const hovered = interaction.hoveredTile;
    if (!hovered) {
      this.buildGhostHolo.setSingleGhost(null);
      this.buildGhostHolo.setMiningVeins([], faceSize);
      this.buildGhostHolo.setPowerLinkCandidates(null, [], faceSize);
      return;
    }

    // 修复 runtime 透传缺陷：施工预留任务（runtime.construction_tasks）同样把 3D 全息幽灵染红。
    const isBeltGhost = mode.buildingType.startsWith('conveyor_belt');
    const rawElevation = mode.elevation ?? 0;
    const collectorSnap = isBeltGhost && rawElevation === 0
      ? resolveCollectorBeltStart(hovered, Object.values(data.planet.buildings ?? {}), faceSize, data.playerId, 0)
      : null;
    const ghostTile = collectorSnap ? collectorSnap.tile : hovered;
    const elevation = collectorSnap ? 0 : rawElevation;
    const assessment = assessBuildTiles(
      data.catalog,
      mode.buildingType,
      data.planet,
      { ...ghostTile, z: 0 },
      data.playerId,
      mode.rotation,
      data.inventory,
      data.runtime,
      elevation,
      data.mechaUnbound,
    );
    const catalogEntry = getBuildingCatalogEntry(data.catalog, mode.buildingType);
    const footprint = assessment?.footprint ?? catalogEntry?.footprint ?? { width: 1, height: 1 };
    const valid = !shouldBlockBuildLocally(assessment);
    const ghostDirection = collectorSnap
      ? collectorSnap.direction
      : buildGhostDirection(mode.buildingType, mode.direction, mode.rotation);

    this.buildGhostHolo.setSingleGhost({
      buildingType: mode.buildingType,
      tile: ghostTile,
      footprint,
      rotation: mode.rotation ?? 0,
      direction: isBeltGhost ? ghostDirection : null,
      elevation,
      valid,
      faceSize,
    });

    const mining = describeMiningCoverage(data.catalog, mode.buildingType, data.planet, { ...hovered, z: 0 });
    this.buildGhostHolo.setMiningVeins(mining?.coveredTiles ?? [], faceSize, valid);

    // 候选电网预连线弧：悬停电塔/配电站或非物流建筑时，向射程内邻近己方电塔拉出虚线全息弧。
    const powerTargets = this.computePowerLinkCandidates(hovered, mode.buildingType, footprint, faceSize);
    if (powerTargets.length > 0) {
      this.buildGhostHolo.setPowerLinkCandidates(
        { tile: hovered, buildingType: mode.buildingType, footprint, valid },
        powerTargets,
        faceSize,
      );
    } else {
      this.buildGhostHolo.setPowerLinkCandidates(null, [], faceSize);
    }
  }

  /** 计算悬停建造位射程内的候选电网对接电塔列表（按球面距离由近及远取前 6 个）。 */
  private computePowerLinkCandidates(
    tile: TilePoint,
    buildingType: string,
    footprint: { width: number; height: number },
    faceSize: number,
  ): PowerLinkEndpoint[] {
    const data = this.data;
    if (!data) return [];
    // 传送带、分拣器与分流器不参与高压电网连线预览。
    if (buildingType.startsWith('conveyor_belt') || buildingType.includes('sorter') || buildingType === 'splitter') {
      return [];
    }
    const isPole = isPowerPoleBuilding(buildingType, data.catalog);
    const hoveredEntry = getBuildingCatalogEntry(data.catalog, buildingType);
    const hoveredRange = hoveredEntry?.power_range ?? POWER_POLE_DEFAULT_SPACING[buildingType] ?? 0;
    const fromCenter = footprintCenterTile(tile, footprint, faceSize);
    const fromNormal = this.normal(fromCenter.x, fromCenter.y);
    const radToTiles = faceSize / (Math.PI * 0.5);

    const candidates: { dist: number; endpoint: PowerLinkEndpoint }[] = [];
    for (const building of Object.values(data.planet.buildings ?? {})) {
      if (building.owner_id !== data.playerId || this.hiddenDemolishIds.has(building.id)) continue;
      if (!isPowerPoleBuilding(building.type, data.catalog)) continue;
      const otherEntry = getBuildingCatalogEntry(data.catalog, building.type);
      const otherRange = otherEntry?.power_range ?? POWER_POLE_DEFAULT_SPACING[building.type] ?? 0;
      const maxRange = isPole ? Math.max(hoveredRange, otherRange) : otherRange;
      if (maxRange <= 0) continue;
      const otherFootprint = getBuildingFootprint(building);
      const otherTile = { x: Math.round(building.position.x), y: Math.round(building.position.y) };
      const otherCenter = footprintCenterTile(otherTile, otherFootprint, faceSize);
      const dist = fromNormal.angleTo(this.normal(otherCenter.x, otherCenter.y)) * radToTiles;
      if (dist < 0.5 || dist > maxRange + 0.5) continue;
      candidates.push({
        dist,
        endpoint: { tile: otherTile, buildingType: building.type, footprint: otherFootprint },
      });
    }
    candidates.sort((a, b) => a.dist - b.dist);
    return candidates.slice(0, isPole ? 6 : 3).map((item) => item.endpoint);
  }

  /**
   * 运输机器人任务虚线：选中（单选或多选集合）的机器人若有当前任务（自动模式的
   * 派单任务或固定路线），画起点建筑 → 终点建筑的贴地虚线（同一条任务只画一次，
   * 颜色取机器人阵营色），并在机器人旁挂一颗中文胶囊（自动模式：「自动：送 铁矿 → 电弧熔炉」）。
   * 签名只含端点、阵营与文案，数据刷新不重建几何。
   */
  private updateHaulRoutes() {
    const planet = this.data?.planet;
    const interaction = this.interaction;
    if (!planet || !interaction || !interaction.layers.selection) {
      if (this.haulRouteSignature !== '') { this.clearMarks(this.haulRoutes); this.haulRouteSignature = ''; this.haulLabels = []; }
      return;
    }
    const selectedIds = new Set<string>(interaction.selectedUnits ?? []);
    if (interaction.selected?.kind === 'unit') selectedIds.add(interaction.selected.id);
    const routes: { from: Position | null; to: Position; color: string; label: string; unitId: string }[] = [];
    const seen = new Set<string>();
    for (const id of selectedIds) {
      const unit = planet.units?.[id];
      const task = transportHaulTask(unit);
      if (!task || !unit) continue;
      const key = `${task.from_building_id}->${task.to_building_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const to = planet.buildings?.[task.to_building_id];
      if (!to) continue;
      // 自动模式车上带货改派时没有取货端：只画终点与胶囊。
      const from = task.from_building_id ? planet.buildings?.[task.from_building_id] : undefined;
      if (task.from_building_id && !from) continue;
      const mode = transportHaulMode(unit);
      const label = mode === 'auto'
        ? describeAutoHaul(unit, (itemId) => this.data?.catalog?.items?.find((item) => item.id === itemId)?.name ?? itemId,
            (buildingId) => {
              const building = planet.buildings?.[buildingId];
              return building ? this.data?.catalog?.buildings?.find((entry) => entry.id === building.type)?.name ?? building.type : undefined;
            })
        : haulPhaseLabel(task.phase);
      routes.push({
        from: from ? from.position : null,
        to: to.position,
        color: `#${FACTION_COLOR[unitFaction(unit, this.data?.playerId, this.data?.darkFogHostile ?? false)].toString(16).padStart(6, '0')}`,
        label,
        unitId: id,
      });
    }
    const signature = JSON.stringify(routes.map(route => [route.from?.x ?? -1, route.from?.y ?? -1, route.to.x, route.to.y, route.color, route.label]));
    if (signature === this.haulRouteSignature) return;
    this.haulRouteSignature = signature;
    this.clearMarks(this.haulRoutes);
    this.haulLabels = [];
    const size = this.tileScale();
    for (const route of routes) {
      const b = this.normal(route.to.x, route.to.y);
      if (route.from) {
        const a = this.normal(route.from.x, route.from.y);
        // 贴地弧线：沿球面插值并抬 0.12 格，避免埋进地形/建筑底座。
        const points = Array.from({ length: 33 }, (_, i) => a.clone().lerp(b, i / 32).normalize().multiplyScalar(RADIUS + size * .12));
        // 虚线：LineDashedMaterial 需要 computeLineDistances，段长按 cell 尺寸给。
        const geometry = new THREE.BufferGeometry().setFromPoints(points);
        const line = new THREE.Line(geometry, new THREE.LineDashedMaterial({
          color: route.color, dashSize: size * .55, gapSize: size * .35, transparent: true, opacity: .95, depthWrite: false, toneMapped: false,
        }));
        line.computeLineDistances();
        line.renderOrder = 18;
        this.haulRoutes.add(line);
      }
      // 端点建筑占地框：有取货端就框两端，改派任务只框终点。
      const endpoints = route.from ? [route.from, route.to] : [route.to];
      for (const endpoint of endpoints) {
        this.haulRoutes.add(this.tileOutline({ x: Math.round(endpoint.x), y: Math.round(endpoint.y) }, route.color));
      }
      // 任务中文（自动模式「自动：送 铁矿 → 电弧熔炉」/ 固定路线阶段）：机器人旁的小号
      // 胶囊标签（字号与单位名牌同量级）；位置每帧跟着机器人走（见 updateHaulLabels）。
      if (route.label) {
        const sprite = new THREE.Sprite(this.haulLabelMaterial(route.label));
        sprite.renderOrder = 24;
        // 胶囊锚点在左端：贴着机器人向右展开，像单位名牌一样不盖住机器人本体。
        sprite.center.set(0, .5);
        sprite.scale.set(size * Math.max(.64, route.label.length * .19), size * .16, 1);
        this.haulRoutes.add(sprite);
        this.haulLabels.push({ sprite, unitId: route.unitId });
      }
    }
    this.updateHaulLabels();
  }

  /** 阶段标签跟随机器人（移动组每帧插值，标签也每帧贴到它头顶右侧）。 */
  private updateHaulLabels() {
    if (this.haulLabels.length === 0) return;
    const size = this.tileScale();
    for (const { sprite, unitId } of this.haulLabels) {
      const group = this.moving.get(`unit:${unitId}`)?.group;
      if (!group) { sprite.visible = false; continue; }
      sprite.visible = true;
      // 高度对齐单位名牌（血条 0.73 cell、中立标签 0.92 cell），贴在机器人右上方。
      sprite.position.copy(group.position).normalize().multiplyScalar(RADIUS + size * .95);
    }
  }

  /** 阶段标签共享材质：按文本缓存（阶段只有 6 种，画布一次）。 */
  private haulLabelMaterial(text: string) {
    const key = `haul-label:${text}`;
    const cached = this.spriteMaterials.get(key);
    if (cached) return cached;
    // 画布比例 16:4 = 世界 0.64×0.16 cell；字号占画布高约 45%，
    // 与 3D 单位名牌（0.6×0.25 cell 的「中立」标签）同一量级。
    const canvas = document.createElement('canvas');
    canvas.width = 256; canvas.height = 64;
    const context = canvas.getContext('2d');
    if (context) {
      context.fillStyle = 'rgba(10, 22, 26, 0.86)';
      context.strokeStyle = 'rgba(145, 255, 112, 0.9)';
      context.lineWidth = 3;
      context.beginPath();
      context.roundRect?.(3, 3, 250, 58, 14);
      context.fill();
      context.stroke();
      context.font = '600 30px "PingFang SC", "Microsoft YaHei", sans-serif';
      context.textAlign = 'center';
      context.textBaseline = 'middle';
      context.fillStyle = '#dffcf6';
      context.fillText(text, 128, 34);
    }
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false });
    this.spriteMaterials.set(key, material);
    return material;
  }

  /**
   * 传送带/朝向建筑的贴地细箭头（缩到 .5 倍）：指示铺带流向。
   * 几何是「细杆 + 三角箭头」（`three/ghost-arrow`），不再有粗 chevron 纹理。
   */
  private ghostArrow(tile: TilePoint, direction: CardinalDirection) {
    // 朝向类建筑（非传送带）的贴地箭头；传送带 ghost 的方向由带面 chevron 表达。
    this.ghostMarks.add(this.ghostArrowMesh(tile, direction, ghostArrowGeometry(this.tileScale(), GHOST_BELT_ARROW_SCALE), GHOST_ARROW_COLOR, .1));
  }

  /**
   * 贴地细箭头 mesh：抬 `lift` 格、平铺在格平面、朝向 direction。
   *
   * `overlay = true`（分拣器方向箭头）时关掉深度测试：箭头要压在**半透明机体**（立柱/横臂）
   * 和地面上方，否则穿过立柱的那一段会被机体遮住、读不出「从取货端指向放货端」。
   */
  private ghostArrowMesh(
    tile: TilePoint,
    direction: CardinalDirection,
    geometry: THREE.BufferGeometry,
    color: string,
    lift: number,
    overlay = false,
  ) {
    const mesh = new THREE.Mesh(geometry, overlay
      ? new THREE.MeshBasicMaterial({ color, transparent: true, opacity: .95, depthWrite: false, depthTest: false, toneMapped: false, side: THREE.DoubleSide })
      : this.markMaterial(color, .92));
    const { position, quaternion } = ghostArrowTransform(tile, direction, this.data!.planet.surface.face_size, RADIUS, {
      size: this.tileScale(),
      lift,
    });
    mesh.position.copy(position);
    mesh.quaternion.copy(quaternion);
    mesh.renderOrder = 20;
    return mesh;
  }

  setCameraKeyInput(partial: Partial<CameraControllerInput>) {
    this.cameraController.setKeyInput(partial);
    if ((partial.panX ?? 0) !== 0 || (partial.panY ?? 0) !== 0 || (partial.yaw ?? 0) !== 0) {
      this.followDirectMecha = false;
      this.motion.cancelMotionKeepingAltitude();
    }
  }
  clearCameraKeyInputs() {
    this.cameraController.clearInputs();
  }
  setOnCameraChange(cb: ((state: { lookAt: TilePoint | null; fovRadius: number; altitude: number }) => void) | null) {
    this.onCameraChangeCb = cb;
    if (cb) this.emitCameraChange(true);
  }
  setOnTiltChange(cb: ((baseTilt: number) => void) | null) {
    this.onTiltChangeCb = cb;
  }
  setOnDragStateChange(cb: ((dragging: boolean) => void) | null) {
    this.onDragStateChangeCb = cb;
  }
  setOnMiddleClick(cb: ((tile: TilePoint, buildingId?: string) => void) | null) {
    this.onMiddleClickCb = cb;
  }
  setOnContextClick(cb: ((tile: TilePoint | null) => void) | null) {
    this.onContextClickCb = cb;
  }
  setOnMechaSyncTarget(cb: ((unitId: string, tile: TilePoint) => void) | null) {
    this.onMechaSyncTargetCb = cb;
  }
  /** 实时写入 WASD 机甲连续操控轴（0 延迟推进步行/飞行，自动开启镜头跟随）。 */
  setMechaDriveAxis(unitId: string, axis: { x: number; y: number }) {
    if (this.destroyed || !this.data) return;
    const active = axis.x !== 0 || axis.y !== 0;
    this.activeDirectMechaId = unitId;
    if (active) {
      this.mechaDrive = { unitId, x: axis.x, y: axis.y };
      this.followDirectMecha = !this.frozen;
      this.motion.cancelMotionKeepingAltitude();
      this.pushDirectControlToEngine(unitId, axis.x, axis.y);
    } else {
      if (this.mechaDrive?.unitId === unitId) this.mechaDrive = null;
      this.unitMotion.setDirectControl(unitId, null, this.buildUnitMotionWorld(), this.frozen);
      const stopTarget = this.unitMotion.consumeSyncTarget(unitId);
      if (stopTarget) this.onMechaSyncTargetCb?.(unitId, stopTarget);
    }
  }
  /** Space 切换机甲步行/飞行模式，返回切换后的飞行状态。 */
  toggleMechaFlight(unitId: string): boolean {
    if (this.destroyed || !this.data) return false;
    this.activeDirectMechaId = unitId;
    return this.unitMotion.toggleFlightMode(unitId, this.frozen);
  }
  private pushDirectControlToEngine(unitId: string, moveX: number, moveY: number) {
    if (!this.data) return;
    const { camRight, camUp, worldInv } = this.motionScratch;
    worldInv.copy(this.world.quaternion).invert();
    camRight.set(1, 0, 0).applyQuaternion(this.camera.quaternion).applyQuaternion(worldInv);
    camUp.set(0, 1, 0).applyQuaternion(this.camera.quaternion).applyQuaternion(worldInv);
    this.unitMotion.setDirectControl(
      unitId,
      {
        moveX,
        moveY,
        cameraRight: { x: camRight.x, y: camRight.y, z: camRight.z },
        cameraUp: { x: camUp.x, y: camUp.y, z: camUp.z },
      },
      this.buildUnitMotionWorld(),
      this.frozen,
    );
  }
  /** 当前是否处于真实右键手势中或刚结束右键手势（供组件 onContextMenu 区分原生右键与合成/键盘 contextmenu）。 */
  isRightPointerContextSuppressed(now = performance.now()): boolean {
    if (this.press.press?.button === 2) return true;
    return now - this.lastRightPointerUpAt <= 400;
  }
  projectTileToScreen(tile: TilePoint) {
    return this.project(tile);
  }
  toggleOrbitGroundSmooth() {
    if (this.groundView && computeOrbitBlend(this.altitude) < 0.5) {
      this.orbitSmooth();
      return;
    }
    const center = this.getCenterTile();
    if (center) this.focusSmooth(center, true);
    else this.zoomSmooth(4);
  }

  private currentCameraPose(altitude = this.altitude, tilt = this.tilt): PlanetCameraPoseInput {
    const orbitBlend = computeOrbitBlend(altitude);
    const effectiveTilt = THREE.MathUtils.clamp(tilt * (1 - orbitBlend), 0, MAX_CAMERA_TILT);
    const fov = cinematicFovForAltitude(altitude, this.tileScale(), orbitBlend < 0.999, effectiveTilt);
    const width = Math.max(this.host.clientWidth, 1);
    const height = Math.max(this.host.clientHeight, 1);
    return {
      altitude,
      tilt,
      fov,
      aspect: width / height,
      radius: RADIUS,
      orbitBlend,
    };
  }

  focus(tile: TilePoint, close = true) {
    if (!this.data) return;
    this.motion.cancel();
    this.cameraController.endOrbitDrag(true);
    this.wheelAnchorNdc = null;
    this.world.quaternion.setFromUnitVectors(this.normal(tile.x, tile.y), FRONT);
    this.groundView = true;
    // 聚焦高度按格宽定：约 16 格高时地面视角能看清半径 ~15 格（建筑仍可辨），
    // 旧的 9 格只看得到 5 格内，远一点的格子都点不到（试玩 1011 D）。
    this.altitude = close ? Math.min(75, Math.max(this.tileScale() * 16, .08)) : Math.min(75, Math.max(this.tileScale() * 18, .1));
    this.tilt = this.baseTilt;
    this.updateCamera(true);
  }
  orbit() {
    this.motion.cancel();
    this.cameraController.endOrbitDrag(true);
    this.wheelAnchorNdc = null;
    this.groundView = false;
    this.altitude = 300;
    this.updateCamera(true);
  }
  /** 绕视线轴（屏幕中心法线）转画面：固定机位脚本的侧视/斜视用。 */
  rotateView(radians: number) {
    this.motion.cancel();
    this.world.quaternion.premultiply(new THREE.Quaternion().setFromAxisAngle(FRONT, radians));
    this.updateCamera(true);
  }
  /** 是否处于地面视角（全球视角下不需要「未探索区域」这类贴地提示）。 */
  isGroundView() { return this.groundView; }
  setTilt(value: number) {
    this.motion.cancel();
    this.tilt = THREE.MathUtils.clamp(value, 0, MAX_CAMERA_TILT);
    this.baseTilt = this.tilt;
    this.cameraController.syncBaseTilt(this.baseTilt);
    this.groundView = true;
    this.updateCamera(true);
  }
  /** 当前俯仰角（0–1.24，与 `setTilt` 入参同口径；全球视角下仍返回设置值）。 */
  getTilt() { return this.tilt; }
  project(tile: TilePoint) {
    if (!this.data) return null;
    this.world.updateMatrixWorld(true);
    const normal = this.normal(tile.x, tile.y).applyQuaternion(this.world.quaternion);
    const point = normal.clone().multiplyScalar(RADIUS);
    const facing = normal.dot(this.camera.position.clone().sub(point)) > 0;
    point.project(this.camera);
    return { x: (point.x + 1) / 2 * this.host.clientWidth, y: (1 - point.y) / 2 * this.host.clientHeight, visible: facing && Math.abs(point.x) <= 1 && Math.abs(point.y) <= 1 };
  }
  zoom(factor: number) {
    if (!(factor > 0)) return;
    this.motion.cancel();
    this.wheelAnchorNdc = null;
    this.setAltitude(this.altitude / factor);
  }
  /**
   * 用户路径的缩放（缩放按钮 / +/- 快捷键）：与 `zoom()` 同口径，但走 180ms 缓动，
   * 连续使用 `cinematicTiltForAltitude` 与 `computeOrbitBlend` 杜绝轨道阈值卡死或跳变。
   * `?freeze=1` 与 reduced-motion 下直接落位。
   */
  zoomSmooth(factor: number) {
    if (!(factor > 0)) return;
    const minAltitude = Math.max(this.tileScale() * 2.5, 0.03);
    this.wheelAnchorNdc = null;
    if (this.frozen || this.reducedMotion.matches) {
      this.motion.cancel();
      const target = THREE.MathUtils.clamp(this.altitude / factor, minAltitude, 430);
      this.tilt = cinematicTiltForAltitude(target, this.baseTilt, this.tileScale());
      this.setAltitude(target);
      return;
    }
    const now = performance.now();
    const target = this.motion.retargetAltitude(this.altitude, factor, minAltitude, 430, now);
    const toTilt = cinematicTiltForAltitude(target, this.baseTilt, this.tileScale());
    if (Math.abs(toTilt - this.tilt) > 1e-4) this.motion.tweenTilt(this.tilt, toTilt, now);
  }
  /**
   * 用户路径的聚焦（回家按钮 / 小地图点击 / 编队双击）：高度与朝向 600ms ease-in-out 补间。
   * 依托 `computeOrbitBlend` 连续过渡 `lookAt` 与 `effectiveTilt`，彻底消除第 1 帧跳变。
   */
  focusSmooth(tile: TilePoint, close = true, options?: { preserveAltitude?: boolean }) {
    if (!this.data) return;
    this.wheelAnchorNdc = null;
    const minAltitude = Math.max(this.tileScale() * 2.5, 0.03);
    const defaultAlt = close ? Math.min(75, Math.max(this.tileScale() * 16, .08)) : Math.min(75, Math.max(this.tileScale() * 18, .1));
    const targetAlt = options?.preserveAltitude && this.groundView && this.altitude < 115
      ? THREE.MathUtils.clamp(this.altitude, minAltitude, 95)
      : defaultAlt;
    if (this.frozen || this.reducedMotion.matches) {
      this.motion.cancel();
      this.world.quaternion.setFromUnitVectors(this.normal(tile.x, tile.y), FRONT);
      this.groundView = true;
      this.altitude = targetAlt;
      this.tilt = cinematicTiltForAltitude(targetAlt, this.baseTilt, this.tileScale());
      this.updateCamera(true);
      return;
    }
    const target = this.normal(tile.x, tile.y);
    const targetQuaternion = new THREE.Quaternion().setFromUnitVectors(target, FRONT);
    const toTilt = cinematicTiltForAltitude(targetAlt, this.baseTilt, this.tileScale());
    this.motion.tweenView({
      altitude: this.altitude,
      tilt: this.tilt,
      groundView: this.groundView,
      quaternion: this.world.quaternion,
    }, {
      altitude: targetAlt,
      tilt: toTilt,
      groundView: true,
      quaternion: targetQuaternion,
    }, performance.now());
  }
  /** 用户路径的「全球视角」：高度 + 俯仰 + 朝向 600ms ease-in-out，零第 1 帧跳变。 */
  orbitSmooth() {
    this.wheelAnchorNdc = null;
    if (this.frozen || this.reducedMotion.matches) {
      this.motion.cancel();
      this.orbit();
      return;
    }
    this.motion.tweenView({
      altitude: this.altitude,
      tilt: this.tilt,
      groundView: this.groundView,
      quaternion: this.world.quaternion,
    }, {
      altitude: 300,
      tilt: 0,
      groundView: false,
      quaternion: this.world.quaternion.clone(),
    }, performance.now());
  }
  /**
   * 把 CameraMotion 的本帧结果写回镜头状态并更新相机：
   * - 支持滚轮光标锚定缩放（`wheelAnchorNdc`）同时不打断惯性；
   * - 高度越过 130/190 阈值时自动同步 `groundView`，绝不卡死。
   */
  private applyMotion(now: number, dt: number) {
    const out = this.motionOut;
    out.altitude = undefined; out.tilt = undefined; out.groundView = undefined;
    out.orbitBlend = undefined; out.quaternion = undefined; out.quaternionDelta = undefined;
    const fromPose = this.wheelAnchorNdc && !this.motion.hasRotationTween
      ? this.currentCameraPose(this.altitude, this.tilt)
      : null;
    if (!this.motion.sample(now, dt, out)) {
      if (this.motion.pendingAltitudeTarget === null) this.wheelAnchorNdc = null;
      return;
    }
    if (out.altitude !== undefined) {
      this.altitude = out.altitude;
      if (out.groundView === undefined) {
        this.groundView = groundViewAtAltitude(this.altitude, this.groundView);
      }
    }
    if (out.tilt !== undefined) this.tilt = out.tilt;
    if (out.groundView !== undefined) this.groundView = out.groundView;
    if (out.quaternion !== undefined) this.world.quaternion.copy(out.quaternion);
    if (out.quaternionDelta !== undefined) this.world.quaternion.premultiply(out.quaternionDelta);
    if (fromPose && this.wheelAnchorNdc && (out.altitude !== undefined || out.tilt !== undefined)) {
      const toPose = this.currentCameraPose(this.altitude, this.tilt);
      const anchorDelta = computeCursorAnchoredZoomDelta(this.wheelAnchorNdc.x, this.wheelAnchorNdc.y, fromPose, toPose);
      if (anchorDelta) this.world.quaternion.premultiply(anchorDelta);
    }
    if (this.motion.pendingAltitudeTarget === null) this.wheelAnchorNdc = null;
    this.updateCamera();
  }
  /**
   * 绝对高度入口（深链 `?zoom=`）：与 `zoom(factor)` 同一套 190/130 阈值决定地面视角，
   * 全球高度（300）读回 `groundView === false`，贴地高度读回 true。
   */
  setAltitude(altitude: number) {
    if (!Number.isFinite(altitude)) return;
    this.altitude = THREE.MathUtils.clamp(altitude, Math.max(this.tileScale() * 2.5, 0.03), 430);
    this.groundView = groundViewAtAltitude(this.altitude, this.groundView);
    this.updateCamera(true);
  }
  private updateCamera(forceEmit = false) {
    const orbitBlend = computeOrbitBlend(this.altitude);
    const effectiveTilt = THREE.MathUtils.clamp(this.tilt * (1 - orbitBlend), 0, MAX_CAMERA_TILT);
    const inGround = orbitBlend < 0.999;
    this.camera.fov = cinematicFovForAltitude(this.altitude, this.tileScale(), inGround, effectiveTilt);
    this.camera.near = Math.max(0.0001, this.altitude * 0.05);
    this.camera.updateProjectionMatrix();
    if (this.dressing) this.dressing.visible = orbitBlend < 0.85 && dressingVisibleAt(this.altitude);
    this.camera.position.set(0, -Math.sin(effectiveTilt) * this.altitude, RADIUS + Math.cos(effectiveTilt) * this.altitude);
    const lookTarget = computeBlendedLookTarget(this.tilt, this.altitude, RADIUS, orbitBlend);
    this.camera.lookAt(0, lookTarget.y, lookTarget.z);
    // 命令标记高度自适应缩放（地面 ~1.05x，轨道平滑增至 3.4x）。
    this.commandMarkers.setCameraAltitude(this.altitude);
    // 光源投影空间 (u, v) 纹素对齐 + 低仰角前推斜视阴影视锥 + 自适应偏置与柔和半径。
    this.syncShadowFrustum();
    // 天空 / 雾 / GTAO / Bloom / 电影暗角按相机高度自适应联动。
    this.sky.setAltitude(this.altitude);
    this.fog.setAltitude(this.altitude);
    this.syncAltitudeAo();
    this.syncAltitudeBloom();
    this.grade.setVignette(THREE.MathUtils.lerp(0.16, 0.25, THREE.MathUtils.smoothstep(this.altitude, 40, 140)));
    // 散射壳：全球视角与中空视角都可见（贴地时相机在壳内，壳会盖住地表）。
    this.atmosphereShell.mesh.visible = orbitBlend > 0.01 || this.altitude >= 60;
    this.atmosphereShell.setVeilStrength(THREE.MathUtils.smoothstep(this.altitude, 45, 100));
    this.syncAtmosphereSun();
    this.camera.updateMatrixWorld();
    this.emitCameraChange(forceEmit);
  }
  private emitCameraChange(force = false) {
    if (!this.onCameraChangeCb || !this.data) return;
    const now = performance.now();
    if (!force && now - this.lastCameraEmitAt < CAMERA_CHANGE_THROTTLE_MS) return;
    const lookAt = this.getCenterTile();
    const ts = Math.max(this.tileScale(), 1e-4);
    const halfFovRad = THREE.MathUtils.degToRad(this.camera.fov * 0.5);
    const fovRadius = THREE.MathUtils.clamp(
      (Math.tan(halfFovRad) * this.altitude) / ts,
      2,
      Math.max(4, this.data.planet.map_width * 0.45),
    );
    const sig = `${lookAt?.x ?? -1},${lookAt?.y ?? -1},${Math.round(fovRadius)},${Math.round(this.altitude)}`;
    if (!force && sig === this.lastCameraEmitSig) return;
    this.lastCameraEmitSig = sig;
    this.lastCameraEmitAt = now;
    this.onCameraChangeCb({ lookAt, fovRadius, altitude: this.altitude });
  }
  getCenterTile() {
    return this.data ? this.tileFromNormal(FRONT.clone().applyQuaternion(this.world.quaternion.clone().invert())) : null;
  }
  /**
   * 相机状态（R20-A ④/⑥ 的调试面板视口快照与分享链接）：
   * - center：画面中心格；
   * - altitude：相机离地高度（世界单位，与 `zoom()` 的夹取范围同一量纲）；
   * - zoom：与 `altitude` 同一口径的当前高度（`zoom(factor)` 是**相对倍率**，
   *   分享链接里的 `?zoom=` 按 `altitude` 存，恢复时用 `zoom(current / target)`，见 PlanetMapThree）；
   * - tilt：俯仰（0–1.1，全球视角恒 0）；groundView：是否地面视角。
   */
  /**
   * 把「屏幕方向轴」（x: -1 左 .. +1 右，y: +1 上 .. -1 下）换算成当前视角下的球面四向之一。
   * 做法：取画面中心格，在它的 (east, south) 切平面基底下求屏幕右/上方向，取主轴后落到
   * north/east/south/west。用于 WASD 驱动默认机甲——按屏幕朝向走而不是按固定地图北。
   */
  screenAxisToSurfaceDirection(x: number, y: number): CardinalDirection | null {
    if (!this.data || (x === 0 && y === 0)) return null;
    const center = this.getCenterTile();
    if (!center) return null;
    const faceSize = this.data.planet.surface.face_size;
    const { normal, east, south } = tileFrame(center, faceSize);
    // 屏幕右 = 相机 +X，世界空间下把相机右向量换回地表局部坐标；屏幕上 = 相机 -Y。
    const worldInv = this.world.quaternion.clone().invert();
    const right = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion).applyQuaternion(worldInv);
    const up = new THREE.Vector3(0, -1, 0).applyQuaternion(this.camera.quaternion).applyQuaternion(worldInv);
    const rightE = right.dot(east), rightS = right.dot(south);
    const upE = up.dot(east), upS = up.dot(south);
    const world = new THREE.Vector3().addScaledVector(east, x * rightE + y * upE).addScaledVector(south, x * rightS + y * upS);
    world.addScaledVector(normal, -world.dot(normal));
    if (world.lengthSq() < 1e-8) return null;
    const e = world.dot(east);
    const s = world.dot(south);
    if (Math.abs(e) >= Math.abs(s)) return e >= 0 ? 'east' : 'west';
    return s >= 0 ? 'south' : 'north';
  }

  getCameraState(): { center: { x: number; y: number } | null; altitude: number; zoom: number; tilt: number; groundView: boolean } {
    return {
      center: this.getCenterTile(),
      altitude: this.altitude,
      zoom: this.altitude,
      tilt: this.groundView ? this.tilt : 0,
      groundView: this.groundView,
    };
  }
  /** 统一单帧渲染：low 档直出 `renderer.render()` 跳过全部后处理，其余档位走 EffectComposer。 */
  private renderFrame() {
    if (this.settings.useComposer) {
      if (this.gtao.enabled) bindAoDepth(this.gtao, this.composer);
      this.composer.render();
    } else {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene, this.camera);
    }
  }
  capture() {
    // preserveDrawingBuffer 已关闭：导出 PNG / toDataURL 前同步渲染一帧即可读到完整像素。
    this.renderFrame();
    return this.renderer.domElement;
  }
  private resize = () => {
    this.updateQuality();
    const width = Math.max(this.host.clientWidth, 1), height = Math.max(this.host.clientHeight, 1);
    this.renderer.setSize(width, height, false);
    if (this.settings.useComposer) {
      this.composer.setSize(width, height);
      if (this.settings.ao !== 'off') {
        // GTAO 按档位降采样（high 半分辨率 / ultra 全分辨率）：setSize 后要重新按分辨率设置一次。
        // 深度纹理来自 composer 目标（全分辨率），降采样时 GTAO 的 tDepth 采样仍按全分辨率 UV，
        // 所以半分辨率只影响 AO 与降噪缓冲，深度保持全分辨率、不会错位。
        const aoScale = this.settings.ao === 'full' ? 1 : .5;
        this.gtao.setSize(Math.max(1, Math.round(width * this.renderer.getPixelRatio() * aoScale)), Math.max(1, Math.round(height * this.renderer.getPixelRatio() * aoScale)));
      }
    }
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  };
  /** 屏幕坐标 → tile 拾取（右键情境指令/双击选同类等 React 侧交互用）。 */
  pickAt(clientX: number, clientY: number) {
    return this.pickAtCoords(clientX, clientY);
  }

  /**
   * 按格派发一次点击（试玩驱动 `clickTile`、迷你地图「点缩略图给该格下令」等）。
   *
   * 目标格投影不在视野内时（`project().visible === false`）先聚焦镜头再派发，
   * 并以 `offscreen: true` 通知调用侧给提示——旧实现直接 return，命令既没下发也没有
   * 任何反馈，驱动脚本白丢过两次建造（试玩 1016 B4）。
   * 返回 `{ dispatched, offscreen }`，调用侧据此判断命令是否真的走了同一条点击路径。
   */
  clickTile(tile: TilePoint, options: { focus?: boolean; button?: 0 | 2 } = {}): { dispatched: boolean; offscreen: boolean } {
    if (!this.data) return { dispatched: false, offscreen: false };
    const rounded = { x: Math.round(tile.x), y: Math.round(tile.y) };
    const projected = this.project(rounded);
    const offscreen = !projected?.visible;
    if (offscreen && options.focus !== false) this.focus(rounded);
    if (options.button === 2) {
      // 右键（R20-A 测试接口 `__planetThree.clickTile(tile, 2)`）：在画布上合成一次
      // contextmenu，走**真实右键同一条路径**（组件的 onContextMenu → pickAt → onContextTile：
      // 情境指令/退出模式）。合成事件冒泡到画布父节点，React 的 onContextMenu 照常收到。
      this.lastRightPointerUpAt = -Infinity;
      const projectedPoint = this.project(rounded);
      const canvas = this.renderer.domElement;
      const rect = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2,
        clientX: rect.left + (projectedPoint?.x ?? rect.width / 2),
        clientY: rect.top + (projectedPoint?.y ?? rect.height / 2),
      }));
      return { dispatched: true, offscreen };
    }
    const buildingId = this.buildingCoveringTile(rounded);
    this.onPick(rounded, { offscreen, ...(buildingId ? { buildingId } : {}) });
    return { dispatched: true, offscreen };
  }
  /**
   * 按格找命中的建筑（`clickTile` 与批量实例拾取用）：扫描占地含该格的建筑，
   * 取离该格最近的一个（多格建筑点在任意一格都返回同一栋，避免落到相邻格选错对象）。
   */
  private buildingCoveringTile(tile: TilePoint): string | undefined {
    const planet = this.data?.planet;
    return planet ? buildingCoveringTile(planet.buildings, tile, planet.surface.face_size) : undefined;
  }
  private pickAtCoords(clientX: number, clientY: number): TilePoint | null {
    return this.pickTargetAtCoords(clientX, clientY)?.tile ?? null;
  }
  /** 拾取格 + 命中的物流建筑 id（传送带按带子精确到层、分拣器按 rig 实例）。 */
  private pickTargetAtCoords(clientX: number, clientY: number): { tile: TilePoint; buildingId?: string } | null {
    if (!this.data) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.raycaster.setFromCamera(new THREE.Vector2((clientX - rect.left) / rect.width * 2 - 1, -(clientY - rect.top) / rect.height * 2 + 1), this.camera);
    this.world.updateMatrixWorld(true);
    // 落点类命令只关心地面格：直接与数学球面求交，不受实体遮挡、迷雾或未知格影响。
    const mode = this.interaction?.interactionMode;
    if (mode && (mode.kind === 'build' || mode.kind === 'move' || mode.kind === 'squad_order' || mode.kind === 'theater_zone' || (mode.kind === 'unit_order' && mode.order !== 'guard'))) {
      const point = this.raycaster.ray.intersectSphere(new THREE.Sphere(new THREE.Vector3(), RADIUS), new THREE.Vector3());
      const tile = point ? this.tileFromNormal(this.world.worldToLocal(point).normalize()) : null;
      return tile ? { tile } : null;
    }
    // 两遍拾取：**先看所有实体命中**（建筑/传送带/分拣器/资源），再看地形。
    // 旧实现按射线距离取第一个命中——建筑底座/影子边缘没盖住的像素先打中地面，
    // 于是 3×3/5×5 建筑点边角会落到相邻格，玩家感觉「要点两次」（试玩 1019 C）。
    const hits = this.raycaster.intersectObjects([this.surface, this.content], true);
    let surfaceTile: TilePoint | null = null;
    for (const hit of hits) {
      if (!hit.object.visible) continue;
      let object: THREE.Object3D | null = hit.object;
      let hidden = false;
      while (object && object !== this.world) { if (!object.visible) hidden = true; object = object.parent; }
      if (hidden) continue;
      const beltTile = this.conveyors.resolveHit(hit);
      if (beltTile) return { tile: beltTile, buildingId: this.conveyors.resolveBuilding(hit) ?? undefined };
      const sorter = this.sorterRigs.resolveHit(hit);
      if (sorter) return { tile: sorter.tile, buildingId: sorter.id };
      // 批量实例（建筑/资源）按**实例所属建筑**回 id（不是实例所在格）：3×3/5×5 建筑点边角
      // 也要选中整栋，而不是落到相邻格或只给格坐标（试玩 1019 C：补给站要点两次）。
      const batchTile = this.staticBatches.resolveHit(hit) ?? this.dynamicBatches.resolveHit(hit);
      if (batchTile) {
        // 资源点/装饰实例：只记格，等实体遍扫完仍无建筑时再用。
        surfaceTile ??= batchTile;
        continue;
      }
      object = hit.object;
      while (object && object !== this.world) {
        if (object.userData.tile) {
          surfaceTile ??= object.userData.tile as TilePoint;
          break;
        }
        object = object.parent;
      }
      if (hit.object === this.surface || hit.object.userData.terrain) {
        const exact = this.raycaster.ray.intersectSphere(new THREE.Sphere(new THREE.Vector3(), RADIUS), new THREE.Vector3());
        const tile = this.tileFromNormal(this.world.worldToLocal(exact ?? hit.point.clone()).normalize());
        if (tile) surfaceTile ??= tile;
      }
    }
    // 遍扫完仍没有精确建筑命中：如果这次射线落点在某个建筑占地内（底座/影子没盖住的边角），
    // 选整栋；否则退回最近的资源/地形格（点空地/资源仍要能选中）。
    if (surfaceTile) {
      const buildingId = this.buildingCoveringTile(surfaceTile);
      if (buildingId) return { tile: surfaceTile, buildingId };
      return { tile: surfaceTile };
    }
    return null;
  }
  private pick(event: { clientX: number; clientY: number }) {
    return this.pickAtCoords(event.clientX, event.clientY);
  }
  private usesAnalyticSpherePick(): boolean {
    const mode = this.interaction?.interactionMode;
    return Boolean(
      mode && (
        mode.kind === 'build'
        || mode.kind === 'move'
        || mode.kind === 'squad_order'
        || mode.kind === 'theater_zone'
        || (mode.kind === 'unit_order' && mode.order !== 'guard')
      ),
    );
  }
  private pointerMove = (event: PointerEvent) => {
    const press = this.press.press;
    if (press) {
      const prevX = press.x;
      const prevY = press.y;
      if (this.press.updateMove(event.clientX, event.clientY)) {
        if (!this.pointerDragging) {
          this.pointerDragging = true;
          this.onDragStateChangeCb?.(true);
          this.motion.cancelMotionKeepingAltitude();
        }
        const dx = event.clientX - prevX;
        const dy = event.clientY - prevY;
        if (press.button === 1 || press.button === 2) {
          this.cameraController.applyOrbitDrag(dx, dy, this.baseTilt);
          this.emitHover(null);
        } else if (press.button === 0) {
          const rect = this.renderer.domElement.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) {
            const prevNdcX = ((prevX - rect.left) / rect.width) * 2 - 1;
            const prevNdcY = -((prevY - rect.top) / rect.height) * 2 + 1;
            const currNdcX = ((event.clientX - rect.left) / rect.width) * 2 - 1;
            const currNdcY = -((event.clientY - rect.top) / rect.height) * 2 + 1;
            const now = performance.now();
            const dtSec = Math.max(8, now - (this.dragVelocity.at || now)) / 1000;
            const drag = computeSurfaceArcballDragDelta(
              prevNdcX,
              prevNdcY,
              currNdcX,
              currNdcY,
              this.currentCameraPose(),
              dtSec,
            );
            this.world.quaternion.premultiply(drag.quaternionDelta);
            this.dragVelocity = { x: drag.vx, y: drag.vy, at: now };
            this.updateCamera();
          }
          this.emitHover(null);
        }
      }
    } else {
      this.hoverPoint = { x: event.clientX, y: event.clientY };
      if (this.usesAnalyticSpherePick()) {
        if (this.hoverRaf) { cancelAnimationFrame(this.hoverRaf); this.hoverRaf = 0; }
        this.emitHover(this.pickAtCoords(event.clientX, event.clientY));
      } else if (!this.hoverRaf) {
        this.hoverRaf = requestAnimationFrame(this.flushHover);
      }
    }
  };
  /** 合并到 60fps 帧步调的悬停拾取（建造/指令模式已走 0 节流解析球面拾取）。 */
  private flushHover = () => {
    this.hoverRaf = 0;
    if (this.destroyed || !this.hoverPoint || this.press.press?.moved) return;
    this.emitHover(this.pickAtCoords(this.hoverPoint.x, this.hoverPoint.y));
  };
  private emitHover(tile: TilePoint | null) {
    if (tile?.x === this.lastHover?.x && tile?.y === this.lastHover?.y) return;
    this.lastHover = tile;
    this.onHover(tile);
  }
  private pointerLeave = () => {
    this.hoverPoint = null;
    if (this.hoverRaf) { cancelAnimationFrame(this.hoverRaf); this.hoverRaf = 0; }
    this.emitHover(null);
  };
  private wheel = (event: WheelEvent) => {
    event.preventDefault();
    const minAltitude = Math.max(this.tileScale() * 2.5, 0.03);
    const rect = this.renderer.domElement.getBoundingClientRect();
    const hasRect = rect.width > 0 && rect.height > 0;
    const ndcX = hasRect ? ((event.clientX - rect.left) / rect.width) * 2 - 1 : 0;
    const ndcY = hasRect ? -((event.clientY - rect.top) / rect.height) * 2 + 1 : 0;
    if (this.frozen || this.reducedMotion.matches) {
      this.motion.cancel();
      const fromPose = this.currentCameraPose();
      const factor = computeWheelZoomFactor(event.deltaY, this.altitude, minAltitude, 430);
      const target = THREE.MathUtils.clamp(this.altitude / factor, minAltitude, 430);
      const rawTilt = cinematicTiltForAltitude(target, this.baseTilt, this.tileScale());
      const toTilt = hasRect
        ? resolveAnchoredZoomTilt({
          ndcX,
          ndcY,
          fromPose,
          targetAltitude: target,
          desiredTilt: rawTilt,
          baseTilt: this.baseTilt,
          tileScale: this.tileScale(),
        })
        : rawTilt;
      const toPose = this.currentCameraPose(target, toTilt);
      if (hasRect) {
        const anchorDelta = computeCursorAnchoredZoomDelta(ndcX, ndcY, fromPose, toPose);
        if (anchorDelta) this.world.quaternion.premultiply(anchorDelta);
      }
      this.tilt = toTilt;
      this.setAltitude(target);
      return;
    }
    const now = performance.now();
    this.wheelAnchorNdc = hasRect ? { x: ndcX, y: ndcY } : null;
    const fromPose = this.currentCameraPose();
    const target = this.motion.retargetWheelAltitude(this.altitude, event.deltaY, minAltitude, 430, now);
    const rawTilt = cinematicTiltForAltitude(target, this.baseTilt, this.tileScale());
    const toTilt = hasRect
      ? resolveAnchoredZoomTilt({
        ndcX,
        ndcY,
        fromPose,
        targetAltitude: target,
        desiredTilt: rawTilt,
        baseTilt: this.baseTilt,
        tileScale: this.tileScale(),
      })
      : rawTilt;
    if (Math.abs(toTilt - this.tilt) > 1e-4) {
      this.motion.tweenTilt(this.tilt, toTilt, now, MOTION.wheel, EASING.outQuart);
    }
  };
  private animate = (time: number) => {
    if (this.destroyed) return;
    const dt = Math.min((time - this.lastTime) / 1000, 0.05); this.lastTime = time;
    const reducedMotion = this.reducedMotion.matches;
    if (!document.hidden && !this.frozen && !reducedMotion) this.industrial.animate(time / 1000, dt);
    // 运行发光件呼吸；冻结定格在最亮相位。
    if (!document.hidden) this.industrial.pulseGlow(time / 1000, this.frozen || reducedMotion);
    if (!document.hidden) {
      this.cameraController.setDeterministic(this.frozen || reducedMotion);
      if (this.cameraController.active) {
        this.controllerOut.quaternionDelta = undefined;
        this.controllerOut.baseTilt = undefined;
        this.controllerOut.tilt = undefined;
        if (this.cameraController.step(dt, { altitude: this.altitude, baseTilt: this.baseTilt, tileScale: this.tileScale() }, this.controllerOut)) {
          if (this.controllerOut.quaternionDelta) this.world.quaternion.premultiply(this.controllerOut.quaternionDelta);
          if (this.controllerOut.baseTilt !== undefined) {
            this.baseTilt = this.controllerOut.baseTilt;
            this.onTiltChangeCb?.(this.baseTilt);
          }
          if (this.controllerOut.tilt !== undefined) this.tilt = this.controllerOut.tilt;
          this.updateCamera();
        }
      }
      if (this.motion.active && !this.frozen && !reducedMotion) this.applyMotion(time, dt);
      this.dynamicBatches.update({ paused: this.frozen || reducedMotion });
      // 状态灯：运行/空闲常亮，缺电慢闪；冻结时定格。
      this.statusLights.update(time / 1000, this.frozen || reducedMotion);
      if (!this.frozen && !reducedMotion) updatePlanetSurfaceTime(this.surface, time / 1000);
      // 草摆：冻结/减弱动效时固定相位（截图可复现）。
      this.dressingTime.value = this.frozen || reducedMotion ? 0 : time / 1000;
      // 矿脉液面虹彩/酸液微光：与草摆同一个时间源，冻结时固定相位。
      setOreDepositTime(this.frozen || reducedMotion ? 0 : time / 1000);
      // 水面反射/高光：太阳方向与相机位置换算到对象空间（世界旋转时高光跟着转）。
      this.surfaceViewScratch.sun.copy(this.sunlight.position).sub(this.sunlight.target.position).normalize()
        .applyQuaternion(this.surfaceViewScratch.inverse.copy(this.world.quaternion).invert());
      this.surfaceViewScratch.camera.copy(this.camera.position).applyQuaternion(this.surfaceViewScratch.inverse);
      updatePlanetSurfaceView(this.surface, this.surfaceViewScratch.sun, this.surfaceViewScratch.camera);
      const cloudSeconds = this.frozen || reducedMotion ? 0 : time / 1000;
      // 高空天空云带、轨道双层云壳与地表程序化云影共享同一时间源（冻结时恒为 0）。
      this.sky.setTime(cloudSeconds);
      this.fog.setCloudShadows(cloudSeconds, this.altitude, this.world.quaternion);
      updateClouds(this.clouds, {
        seconds: cloudSeconds,
        altitude: this.altitude,
        sun: this.surfaceViewScratch.sun,
      });
      this.activity.animate(dt, time / 1000, { paused: this.frozen, reducedMotion, buildings: this.interaction?.layers.buildings, logistics: this.interaction?.layers.logistics, power: this.interaction?.layers.power });
      // 带面防滑板条与流向箭头按档位平滑滚动（冻结/减弱动效时时钟恒为 0）。
      updateConveyorShaderTime(cloudSeconds);
      this.conveyors.update(this.frozen || reducedMotion ? 0 : dt);
      this.sorterRigs.animate(dt, !this.frozen && !reducedMotion);
      this.sorterGhost.animate(dt, !this.frozen && !reducedMotion);
      this.buildGhostHolo.update(dt, time / 1000, this.frozen || reducedMotion);
      this.optimisticVfx.update(dt, time / 1000, this.frozen || reducedMotion);
      this.commandMarkers.update(this.frozen ? 0 : dt * 1000, this.frozen || reducedMotion);
      if (!this.frozen) {
        this.combat.update(dt * 1000);
        this.updateTurretAims(dt, time);
      }
      // 3A 画质 VFX：粒子/距离 LOD 工业氛围/分拣器电磁夹微闪/垂链电网脉冲/巡航物流无人机/全息/选中/光环。
      this.vfxFocusScratch.copy(FRONT).applyQuaternion(this.surfaceViewScratch.inverse);
      const flashCount = this.sorterRigs.consumeTransferFlashes(this.sorterFlashScratch);
      if (flashCount > 0) {
        this.vfx.emitSorterFlashes(this.sorterFlashScratch, flashCount, this.vfxFocusScratch, this.altitude);
      }
      this.vfx.setWorldScale(this.particlePixelScale(), this.tileScale());
      this.vfx.update(dt, this.altitude, this.data?.planet.surface.face_size ?? 16, this.vfxFocusScratch);
      this.rangeCircles.animate(time / 1000, this.frozen || reducedMotion);
      this.detectionMarks.animate(time / 1000, this.frozen || reducedMotion);
      if (this.data) {
        if (this.mechaDrive) {
          this.pushDirectControlToEngine(this.mechaDrive.unitId, this.mechaDrive.x, this.mechaDrive.y);
        }
        this.unitMotion.step(dt, this.frozen);
        if (this.activeDirectMechaId) {
          const syncTile = this.unitMotion.consumeSyncTarget(this.activeDirectMechaId);
          if (syncTile) this.onMechaSyncTargetCb?.(this.activeDirectMechaId, syncTile);
          if (this.followDirectMecha && !this.frozen && !this.pointerDragging && !this.cameraController.active && !this.motion.hasRotationTween) {
            const followSample = this.unitMotion.getSample(this.activeDirectMechaId);
            if (followSample && (followSample.directControlled || (followSample.flight && followSample.moving))) {
              const { from: followNorm, rotation: followRot, identity: followId } = this.motionScratch;
              followNorm.set(followSample.normal.x, followSample.normal.y, followSample.normal.z).applyQuaternion(this.world.quaternion).normalize();
              if (followNorm.distanceToSquared(FRONT) > 1e-8) {
                const followAlpha = 1 - Math.exp(-dt * 6);
                followRot.setFromUnitVectors(followNorm, FRONT).slerp(followId, 1 - followAlpha);
                this.world.quaternion.premultiply(followRot);
                this.updateCamera();
              }
            }
          }
        }
      }
      // 单位沿球面平滑趋近目标位置（复用临时向量，交战时几百个单位每帧不产生垃圾对象）。
      const amount = 1 - Math.exp(-dt * 12);
      const yawAmount = 1 - Math.exp(-dt * 7);
      const { from, to, up, rotation, identity, yaw, pitch } = this.motionScratch;
      const seconds = time / 1000;
      for (const entry of this.moving.values()) {
        if (entry.unitId) {
          const sample = this.unitMotion.getSample(entry.unitId);
          if (sample) {
            this.applyUnitMotionSample(entry, sample, dt, seconds, reducedMotion);
            continue;
          }
        }
        const { group, target } = entry;
        if (group.position.distanceToSquared(target) >= 1e-10) {
          const radius = target.length();
          from.copy(group.position).normalize(); to.copy(target).normalize();
          rotation.setFromUnitVectors(from, to).slerp(identity, 1 - amount);
          group.position.copy(from.applyQuaternion(rotation)).multiplyScalar(radius);
          up.set(0, 1, 0).applyQuaternion(group.quaternion);
          group.quaternion.premultiply(rotation.setFromUnitVectors(up, to.copy(group.position).normalize()));
        }
        // 朝向平滑：局部 +Z 朝 yawTarget（锁定目标/行军方向/军团朝向），最短角差插值；
        // 差值 <0.1° 直接吸附，收敛后不再往四元数上叠加旋转（冻结截图必须是时间的纯函数）。
        if (entry.yaw !== undefined && entry.yawTarget !== undefined && !this.frozen) {
          let delta = entry.yawTarget - entry.yaw;
          delta = Math.atan2(Math.sin(delta), Math.cos(delta)) * yawAmount;
          if (Math.abs(entry.yawTarget - entry.yaw) < 0.002) {
            delta = entry.yawTarget - entry.yaw;
            entry.yaw = entry.yawTarget;
          } else {
            entry.yaw += delta;
          }
          if (Math.abs(delta) > 1e-6) group.quaternion.multiply(yaw.setFromAxisAngle(UP_AXIS, delta));
        }
        // 行军摆动：人形单位在位移未到位时前后微摇（步态感），停稳归零。
        if (entry.sway) {
          const moving = group.position.distanceToSquared(target) > 1e-8;
          const wanted = this.frozen || reducedMotion ? 0 : moving ? Math.sin(seconds * 6 + (entry.phase ?? 0) * Math.PI * 2) * 0.085 : 0;
          let next = (entry.pitch ?? 0) + (wanted - (entry.pitch ?? 0)) * Math.min(1, dt * 10);
          if (Math.abs(next - wanted) < 1e-4) next = wanted;
          const dp = next - (entry.pitch ?? 0);
          if (Math.abs(dp) > 1e-6) group.quaternion.multiply(pitch.setFromAxisAngle(RIGHT_AXIS, dp));
          entry.pitch = next;
        }
      }
      // 阶段标签贴机器人（机器人移动是每帧插值的，标签跟着走才不脱节）。
      this.updateHaulLabels();
      this.updateSunFlare();
      // 拖拽旋转后大气壳的太阳方向要跟着换算（每帧几个向量运算，壳可见时才做）。
      if (this.atmosphereShell.mesh.visible) this.syncAtmosphereSun();
      this.renderer.info.reset();
      const restoreShake = this.vfx.shake.apply(this.camera);
      this.renderFrame();
      restoreShake();
    }
    this.frame = requestAnimationFrame(this.animate);
  };
  destroy() {
    this.destroyed = true;
    if (this.materialsPreloadTimer !== null) {
      clearTimeout(this.materialsPreloadTimer);
      this.materialsPreloadTimer = null;
    }
    this.cancelIdleGltf?.();
    this.cancelIdleGltf = null;
    this.cancelDeferredRocks?.();
    this.cancelDeferredRocks = null;
    cancelAnimationFrame(this.frame);
    if (this.hoverRaf) cancelAnimationFrame(this.hoverRaf);
    this.unsubscribeCommandMarkers();
    this.unsubscribeOptimisticMove();
    this.unitMotion.clear();
    this.activeMoveTokens.clear();
    this.mechaDrive = null;
    this.activeDirectMechaId = null;
    this.followDirectMecha = false;
    this.commandMarkers.dispose();
    this.buildGhostHolo.dispose();
    this.optimisticVfx.dispose();
    this.observer.disconnect();
    const canvas = this.renderer.domElement;
    this.press.detach();
    canvas.removeEventListener('pointermove', this.pointerMove);
    canvas.removeEventListener('pointerleave', this.pointerLeave);
    canvas.removeEventListener('wheel', this.wheel);
    this.staticBatches.dispose();
    this.dynamicBatches.dispose();
    this.statusLights.dispose();
    this.conveyors.dispose();
    this.conveyorGhost.dispose();
    this.sorterRigs.dispose();
    this.sorterGhost.dispose();
    this.logisticsMarks.dispose();
    this.clearMarks(this.ghostMarks);
    this.ghostMarks.removeFromParent();
    this.rangeCircles.dispose();
    this.detectionMarks.dispose();
    this.constructionBars.dispose();
    disposeLogisticsTextures();
    this.combat.dispose();
    this.vfx.dispose();
    this.spriteMaterials.forEach((material) => { material.map?.dispose(); material.dispose(); });
    this.spriteMaterials.clear();
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    this.scene.traverse((o) => { if (o instanceof THREE.InstancedMesh) o.dispose(); if (o instanceof THREE.Mesh || o instanceof THREE.Line || o instanceof THREE.Points) { geometries.add(o.geometry); (Array.isArray(o.material) ? o.material : [o.material]).forEach((m: THREE.Material) => materials.add(m)); } });
    this.geometries.forEach((g) => geometries.add(g));
    this.materials.forEach((m) => materials.add(m));
    this.markMaterials.forEach((m) => materials.add(m));
    geometries.forEach((g) => g.dispose()); materials.forEach((m) => m.dispose());
    this.activity.destroy(); this.industrial.dispose(); disposeOreDeposits();
    disposeClouds(this.clouds); disposePlanetSurface(this.surface);
    this.sky.dispose(); this.atmosphereShell.dispose(); this.flare.dispose();
    this.gtao.dispose(); this.aoProbe.dispose(); this.grade.dispose(); this.smaa.dispose();
    this.environment?.dispose(); this.bloom.dispose(); this.composer.dispose(); this.renderer.dispose(); this.renderer.forceContextLoss(); canvas.remove();
  }
}

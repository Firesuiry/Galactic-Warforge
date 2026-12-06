import type { GameSummary } from './game.js';
// Mirror of Go model structs

export interface Position {
  x: number;
  y: number;
  z: number;
}

export type BuildingType = string;
export type UnitType = 'worker' | 'soldier' | 'mecha' | 'executor' | 'scout' | 'artillery' | 'missile_vehicle' | 'repair_vehicle' | 'supply_truck' | 'attack_drone' | 'transport_robot' | 'dark_fog';

export type BuildingWorkState = 'idle' | 'running' | 'paused' | 'no_power' | 'error';
export type ConnectionKind = 'power' | 'transport' | 'logistics';
export type PortDirection = 'input' | 'output' | 'both';

export interface Footprint {
  width: number;
  height: number;
}

export interface GridOffset {
  x: number;
  y: number;
}

export interface ConnectionPoint {
  id: string;
  kind: ConnectionKind;
  offset: GridOffset;
  capacity: number;
}

export interface IOPort {
  id: string;
  direction: PortDirection;
  offset: GridOffset;
  capacity: number;
  allowed_items?: string[];
}

export interface BuildingRuntimeParams {
  energy_consume: number;
  energy_generate: number;
  power_priority?: number;
  capacity: number;
  footprint: Footprint;
  connection_points?: ConnectionPoint[];
  io_ports?: IOPort[];
}

export interface ProductionModule {
  throughput: number;
  recipe_slots: number;
}

export interface CollectModule {
  resource_kind?: string;
  yield_per_tick: number;
}

export interface TransportModule {
  throughput: number;
  stack_limit?: number;
}

export interface SprayModule {
  throughput: number;
  max_level: number;
}

export interface StorageModule {
  capacity: number;
  slots?: number;
  buffer?: number;
  input_priority?: number;
  output_priority?: number;
}

export interface EnergyModule {
  output_per_tick: number;
  consume_per_tick: number;
  buffer: number;
}

export interface ResearchModule {
  research_per_tick: number;
}

export interface CombatModule {
  attack: number;
  range: number;
  fire_rate?: number;
  ammo_item?: string;
  ammo_consume?: number;
  last_fire_tick?: number;
}

export interface PowerGridModule {
  wireless_range: number;
}

/** 蓄电器能量枢纽模块，镜像 model.EnergyExchangerModule。 */
export interface EnergyExchangerModule {
  hub: boolean;
  mode?: EnergyExchangerMode;
  energy_per_item: number;
  items_per_tick: number;
  empty_item_id: string;
  full_item_id: string;
}

export interface BuildingFunctionModules {
  production?: ProductionModule;
  collect?: CollectModule;
  transport?: TransportModule;
  spray?: SprayModule;
  storage?: StorageModule;
  energy?: EnergyModule;
  research?: ResearchModule;
  combat?: CombatModule;
  power_grid?: PowerGridModule;
  orbital?: Record<string, unknown>;
  sorter?: Record<string, unknown>;
  ray_receiver?: Record<string, unknown>;
  energy_exchanger?: EnergyExchangerModule;
  energy_storage?: Record<string, unknown>;
  launch?: Record<string, unknown>;
}

export interface BuildingRuntime {
  params: BuildingRuntimeParams;
  functions?: BuildingFunctionModules;
  state: BuildingWorkState;
  state_reason?: string;
}

export type BuildingJobType = 'upgrade' | 'demolish';

export interface BuildingJob {
  type: BuildingJobType;
  remaining_ticks: number;
  target_level?: number;
  refund_rate?: number;
}

/** 传输缓存（传送带、分流器及集装设备共用）。 */
export interface SprayState { level: number; remaining_uses: number }
export interface ItemStack extends ItemAmount { spray?: SprayState }

export interface BuildingFractionationState {
  input_buffer: ItemStack[] | null;
  hydrogen_buffer: ItemStack[] | null;
  deuterium_buffer: number;
  buffer_capacity: number;
  throughput: number;
  input_direction: CardinalDirection;
  hydrogen_direction: CardinalDirection;
  deuterium_direction: CardinalDirection;
  state: BuildingWorkState | 'blocked';
  attempts: number;
  converted: number;
  returned_hydrogen: number;
  last_process_tick: number;
  last_probability: number;
  last_spray_level: number;
  rng_state: number;
}

export interface BuildingSprayCoaterState {
  input_buffer: ItemStack[] | null;
  output_buffer: ItemStack[] | null;
  buffer_capacity: number;
  throughput: number;
  input_direction: CardinalDirection;
  output_direction: CardinalDirection;
  reagent_direction: CardinalDirection;
  state: BuildingWorkState | 'blocked' | 'no_proliferator';
  coated_items: number;
  consumed_proliferator: number;
  last_spray_tick: number;
  spray_item_id: string;
  spray_units: number;
  spray_effect?: SprayState;
}

export interface BuildingConveyorState {
  input: ConveyorDirection;
  output: ConveyorDirection;
  /** 带内物品堆（server ConveyorState.buffer 直出，队首 = 即将送出的一端；供地图货流动画）。 */
  buffer?: ItemStack[];
  max_stack?: number;
  throughput?: number;
  /**
   * 带上有货却连续多少 tick 一件都没动出去（服务端 `settleBeltBlockAlerts` 的计数，
   * 清空或动过就归零）。达阈值（300 tick）时服务端另发 `belt_blocked` 告警。
   */
  blocked_ticks?: number;
  /** 第 19 轮多层传送带：0 = 地面，1–4 = 高架层（服务端 omitempty，缺省 0）。 */
  elevation?: number;
}

/** 服务端最近一次实际搬运；空转时保留旧记录，按 tick / sequence 判断工作动画。 */
export interface SorterTransfer {
  tick: number;
  sequence: number;
  source_id: string;
  target_id: string;
  source_position: Position;
  target_position: Position;
  item_id: string;
  quantity: number;
}

/**
 * 分拣器运行时状态（第 16 轮契约 §2，对齐服务端 `model.SorterState`）。
 *
 * 方向不在状态里：取货端固定为建造朝向 rotation 的背面、放货端为正面，
 * 客户端用 `logistics-direction.ROTATION_FACING` 从 rotation 推导，与服务端
 * `model.SorterFacing` 同一张锚点表。
 */
export interface BuildingSorterState {
  /** 往返周期系数：往返周期 = cycle_ticks × max(1, 取端步数 + 放端步数 − 1)（mk1/mk2/mk3 = 6/3/2）。 */
  cycle_ticks: number;
  /** 沿朝向轴前后各扫几格找端点（第 19 轮起四种分拣器全为 3）。 */
  range: number;
  /** 下一次允许往返的最早 tick（0 = 随时可搬）。 */
  next_trip_tick?: number;
  filter?: {
    mode?: 'allow' | 'deny';
    items?: string[];
    tags?: string[];
  };
  last_transfer?: SorterTransfer;
}

export type CardinalDirection = 'north' | 'east' | 'south' | 'west';
export interface TrafficMonitorConfig {
  target_belt_id: string;
  window_ticks: number;
  minimum_items_per_tick: number;
  alerts_enabled: boolean;
}
export interface BuildingTrafficMonitorState extends TrafficMonitorConfig {
  state: 'unconfigured' | 'sampling' | 'flowing' | 'idle' | 'low_flow' | 'blocked' | 'no_power' | 'paused' | 'error' | 'target_missing' | 'target_inactive';
  samples: { tick: number; items: number; queued_items: number }[] | null;
  sample_count: number;
  window_items: number;
  items_per_tick: number;
  total_items: number;
  last_sample_tick: number;
  alert_active: boolean;
}

export interface SplitterConfig {
  input_directions: CardinalDirection[];
  output_directions: CardinalDirection[];
  input_priority?: CardinalDirection | '';
  output_priority?: CardinalDirection | '';
  output_filters?: Partial<Record<CardinalDirection, string>>;
}
export interface BuildingSplitterState extends SplitterConfig {
  input_cursor: number;
  output_cursor: number;
  transferred_items: number;
  last_transfer_tick: number;
}

export interface Building {
  rotation?: PlanRotation;
 unit_queue?: {unit_type:UnitType;remaining_ticks:number;total_ticks:number}[]; rally_point?:Position;
  id: string;
  type: BuildingType;
  owner_id: string;
  position: Position;
  hp: number;
  max_hp: number;
  level: number;
  vision_range: number;
  runtime: BuildingRuntime;
  storage?: {
    capacity?: number;
    slots?: number;
    buffer_capacity?: number;
    /** 产出预留：主库存顶端必须留出的空位数（服务端 StorageState.Reserve 原样下发）。 */
    reserve?: number;
    priority?: { input?: number; output?: number };
    inventory?: ItemInventory;
    input_buffer?: ItemInventory;
    output_buffer?: ItemInventory;
  };
  conveyor?: BuildingConveyorState;
  sorter?: BuildingSorterState;
  splitter?: BuildingSplitterState;
  traffic_monitor?: BuildingTrafficMonitorState;
  logistics_station?: LogisticsStationState;
  distributor?: DistributorState;
  fractionation?: BuildingFractionationState;
  spray_coater?: BuildingSprayCoaterState;
  production?: {
    recipe_id?: string;
    mode?: string;
    remaining_ticks?: number;
    progress_fraction?: number;
    pending_outputs?: ItemAmount[];
  };
  job?: BuildingJob;
  foundation_terrain?: string[];
  /**
   * 采集建筑（requires_resource_node）建成时定下的**唯一**开采矿种（目录物品 ID，
   * 见 model.MiningItemAt）：覆盖框里数量最多的那种矿，平票取物品 ID 较小者。
   * 覆盖框里混了别的矿种时那些矿脉一格都不采（第 16 轮契约，docs/dev/服务端API.md §5.1）。
   */
  mining_item?: string;
  /** 产线监测快照（服务端 Building 上原样下发）：active_alerts 就是当前仍成立的问题。 */
  production_monitor?: ProductionMonitorView;
}

export interface MechaJob {
  kind: 'mine' | 'craft';
  resource_id?: string;
  recipe_id?: string;
  remaining_ticks: number;
  ticks_per_batch: number;
  remaining_batches: number;
  completed_batches: number;
  /** 每批开工时一次性扣除的核心能量。 */
  energy_per_batch: number;
  /**
   * inventory_full：背包（机甲背包）装不下本批产出，作业停在原地保留进度与
   * 预留原料，腾出空位后自动继续（试玩 1014：手搓产出曾无视旧按件上限 inventory_capacity
   * 把背包顶到 201/200）。
   */
  state: 'running' | 'no_energy' | 'out_of_range' | 'inventory_full';
  reserved_inputs?: ItemAmount[];
}

export interface MechaState {
  logistics_requests?: Record<string, MechaLogisticsRequest>;
  job?: MechaJob;
  /** 背包格数上限（每格按物品 stack_limit 堆叠）。 */
  inventory_slots?: number;
  energy: number;
  max_energy: number;
  fuel_energy: number;
  shield: number;
  max_shield: number;
  attack_energy_cost: number;
  move_energy_cost: number;
  shield_recharge_delay: number;
  last_hit_tick: number;
}

export type UnitStance =
  | 'idle'
  | 'moving'
  | 'attack_move'
  | 'patrol'
  | 'guard'
  | 'hold'
  | 'follow'
  | 'retreat';

/**
 * 运输机器人模式（§2.1）：auto 全局自动（出厂默认）、route 固定路线、idle 停止待命。
 */
export type TransportHaulMode = 'auto' | 'route' | 'idle';

/**
 * 运输机器人往返路线（服务端 unit_order order=haul/auto_haul/stop 的运行时状态）。
 * 无任务时不带 from/to 字段，phase 为 idle。
 */
export type TransportHaulPhase =
  | 'to_source' | 'loading' | 'to_target' | 'unloading' | 'waiting_source' | 'waiting_target' | 'idle';

/** 自动模式的一次在途认领（§2.1）；route/idle 模式下为空。 */
export interface TransportHaulClaim {
  supply_building_id?: string;
  demand_building_id: string;
  item_id: string;
  quantity: number;
}

export interface TransportHaul {
  mode: TransportHaulMode;
  /** 当前任务的取货建筑；自动模式下由派单写入，车上带货改派时为空。 */
  from_building_id: string;
  /** 当前任务的送货建筑。 */
  to_building_id: string;
  /** 玩家指定的物品（route 模式）；自动模式下是认领的物品。 */
  item_id?: string;
  phase: TransportHaulPhase;
  cargo?: ItemAmount;
  delivered_total: number;
  /** 自动模式的在途认领（route/idle 模式不带）。 */
  claim?: TransportHaulClaim;
  /**
   * 自动模式空闲时为什么没活干（仅无任务时有值）：
   * - no_demand：本行星己方没有缺料建筑，或缺料建筑都由分拣器喂料（idle_detail 说明）；
   * - cargo_no_destination：车上有货但无需求、也无能收下它的己方仓储；
   * - no_reachable_demand：有需求（非分拣器喂料）但都到不了/没有可用供给；
   * - last_aborted：上一单被中止（端点消失/不属于本玩家），原因见 idle_detail。
   */
  idle_reason?: TransportHaulIdleReason;
  /** 空闲原因的补充文案（中文，例如上一单的中止原因）。 */
  idle_detail?: string;
}

export type TransportHaulIdleReason =
  | 'no_demand' | 'cargo_no_destination' | 'no_reachable_demand' | 'last_aborted';

export interface Unit {
 squad_id?: string; ammo_class?: string; ammo?: number; ammo_capacity?: number; ammo_item?: string; combat_state?: string; domain?: string; min_attack_range?: number; cargo?: ItemInventory;
  mecha?: MechaState;
  /** 运输机器人往返路线（仅 type=transport_robot 且已设路线时出现）。 */
  haul?: TransportHaul;
  id: string;
  type: UnitType;
  owner_id: string;
  position: Position;
  hp: number;
  max_hp: number;
  attack: number;
  defense: number;
  attack_range: number;
  move_range: number;
  vision_range: number;
  attack_target?: string;
  armor_class?: string;
  weapon_class?: string;
  move_speed?: number;
  path?: Position[];
  path_index?: number;
  /** 当前路径意图：order=玩家 move/attack 命令（机甲边走边打）、task=作业/建造行走（被威胁时暂停去还手）、combat=自动追击。 */
  path_intent?: 'order' | 'task' | 'combat';
  move_progress?: number;
  blocked_ticks?: number;
  stance?: UnitStance;
  order_pos?: Position;
  guard_target_id?: string;
  combat_anchor?: Position;
  last_attacker_id?: string;
  last_attack_tick?: number;
  attack_cooldown_ticks?: number;
  aggro_range?: number;
}

export type WeaponType = 'gun' | 'cannon' | 'missile' | 'laser';

export interface ShieldState {
  level: number;
  max_level: number;
  recharge_rate: number;
  recharge_delay: number;
  last_hit_tick?: number;
}

export interface WeaponState {
  type: WeaponType;
  damage: number;
  fire_rate: number;
  range: number;
  last_fire_tick?: number;
  ammo_cost: number;
}

export interface DurabilityLayerState {
  level: number;
  max_level: number;
}

export interface SpaceWeaponMix {
  direct_fire?: number;
  missile?: number;
  point_defense?: number;
  electronic_warfare?: number;
}

export type SpaceFleetSubsystemStateType = 'operational' | 'degraded' | 'disabled';

export interface SpaceFleetSubsystemStatus {
  integrity: number;
  state: SpaceFleetSubsystemStateType;
  effect?: string;
}

export interface SpaceFleetSubsystemState {
  engine: SpaceFleetSubsystemStatus;
  fire_control: SpaceFleetSubsystemStatus;
  sensors: SpaceFleetSubsystemStatus;
  point_defense: SpaceFleetSubsystemStatus;
}

export interface SpaceMissileSalvoReport {
  fired?: number;
  intercepted?: number;
  penetrated?: number;
  drifted?: number;
  damage?: number;
}

export interface SpaceBattleDamageSummary {
  shield?: number;
  armor?: number;
  structure?: number;
  subsystem?: number;
}

export interface SpaceBattleSubsystemHit {
  subsystem: string;
  state: SpaceFleetSubsystemStateType;
  effect?: string;
}

export interface SpaceBattleReport {
  battle_id: string;
  tick: number;
  system_id: string;
  planet_id?: string;
  fleet_id: string;
  owner_id: string;
  target_id?: string;
  target_type?: string;
  fleet_firepower: SpaceWeaponMix;
  enemy_firepower: SpaceWeaponMix;
  fleet_missile_salvo?: SpaceMissileSalvoReport;
  enemy_missile_salvo?: SpaceMissileSalvoReport;
  fleet_damage?: SpaceBattleDamageSummary;
  target_strength_loss?: number;
  subsystem_hits?: SpaceBattleSubsystemHit[];
  retreat_triggered?: boolean;
  target_destroyed?: boolean;
  lock_quality?: number;
  jamming_penalty?: number;
}

export type CombatSquadState = 'idle' | 'engaging' | 'destroyed';

export type WarSupplyCondition = 'healthy' | 'strained' | 'critical' | 'collapsed';

export type WarSupplySourceType = 'supply_station' | 'supply_truck';

export type WarRepairTier = 'field_repair' | 'frontline_repair_station' | 'overhaul';

/** 三类弹药库存：子弹、炮弹、导弹（各含类内高档弹）。 */
export interface WarSupplyStock {
  ammo?: number;
  shells?: number;
  missiles?: number;
}

export interface WarSupplySourceRef {
  source_id: string;
  source_type: WarSupplySourceType;
  label?: string;
  planet_id?: string;
  system_id?: string;
  building_id?: string;
  unit_id?: string;
}

export interface WarSustainmentState {
  current: WarSupplyStock;
  capacity: WarSupplyStock;
  condition: WarSupplyCondition;
  cohesion?: number;
  damage_penalty?: number;
  retreat_recommended?: boolean;
  shortages?: string[];
  sources?: WarSupplySourceRef[];
  last_resupply_tick?: number;
  last_consumption_tick?: number;
}

export interface WarSupplyNodeView {
  node_id: string;
  source_type: WarSupplySourceType;
  label?: string;
  planet_id?: string;
  system_id?: string;
  building_id?: string;
  unit_id?: string;
  inventory: WarSupplyStock;
  updated_tick?: number;
}

export interface WarSupplyStatusView {
  current: WarSupplyStock;
  capacity: WarSupplyStock;
  condition: WarSupplyCondition;
  cohesion?: number;
  damage_penalty?: number;
  retreat_recommended?: boolean;
  shortages?: string[];
}

export type SquadOrderKind = 'idle' | 'attack' | 'defend' | 'retreat' | 'resupply';

/**
 * 军团（combat_squads）= 指令容器：没有共享血条，血量/弹药/武器都在 member_ids 指向的世界单位上。
 * 敌方军团的 member_ids 只含可见成员，且不返回 target。
 */
export interface CombatSquad {
  id: string;
  owner_id: string;
  planet_id: string;
  name: string;
  member_ids: string[] | null;
  order: SquadOrderKind;
  target?: Position | null;
  state: CombatSquadState;
  position: Position;
  last_order_tick: number;
}

export interface SolarSail {
  id: string;
  orbit_radius: number;
  inclination: number;
  launch_tick: number;
  lifetime_ticks: number;
  energy_per_tick: number;
}

export interface SolarSailOrbitState {
  player_id: string;
  system_id: string;
  sails: SolarSail[];
  total_energy: number;
}

export interface FleetTarget {
  planet_id: string;
  target_id?: string;
}

/** 跃迁（跨星系航行）状态：transit 非空即跃迁中，进度 = 1 - remaining/total。 */
export interface FleetTransitState {
  from_system_id: string;
  target_system_id: string;
  total_ticks: number;
  remaining_ticks: number;
}

export interface FleetUnitStack {
  blueprint_id: string;
  count: number;
}

export type FormationType = 'line' | 'vee' | 'circle' | 'wedge';
export type FleetState = 'idle' | 'attacking';

export type LogisticsScope = 'planetary' | 'interstellar';
export type LogisticsMode = 'none' | 'supply' | 'demand' | 'both';

export interface MechaLogisticsRequest { min: number; max: number }
export interface DistributorConfig {
  item_id: string;
  mode: 'none' | 'supply' | 'demand';
  local_storage: number;
  player_delivery_enabled?: boolean;
  player_collection_enabled?: boolean;
}
export interface DistributorState extends DistributorConfig {
  player_delivery_enabled: boolean;
  player_collection_enabled: boolean;
  host_building_id: string;
  energy: number;
  energy_capacity: number;
  charge_per_tick: number;
  last_charge_tick: number;
  last_charge_amount: number;
  range: number;
  bot_capacity: number;
}
export interface LogisticsBotView {
  id: string;
  owner_id: string;
  distributor_id: string;
  home_pos?: Position;
  position: Position;
  target_pos?: Position;
  target_kind?: 'distributor' | 'mecha';
  target_id?: string;
  trip_kind?: 'delivery' | 'pickup';
  pickup_item_id?: string;
  pickup_quantity?: number;
  cargo?: ItemInventory;
  capacity: number;
  speed: number;
  status: LogisticsDroneStatus;
  returning: boolean;
  remaining_ticks: number;
  travel_ticks: number;
  energy_cost: number;
  energy_remaining: number;
  state_reason?: string;
}

export interface LogisticsDistributorView {
  building_id: string;
  owner_id: string;
  position: Position;
  host_building_id: string;
  host_available: boolean;
  inventory?: ItemInventory;
  state: DistributorState;
  bot_ids?: string[];
}

export interface ConfigureLogisticsStationInterstellarOptions {
  enabled?: boolean;
  warpEnabled?: boolean;
  shipSlots?: number;
}

export interface ConfigureLogisticsStationOptions {
  inputPriority?: number;
  outputPriority?: number;
  droneCapacity?: number;
  beltPorts?: Partial<Record<CardinalDirection, LogisticsBeltPort>>;
  interstellar?: ConfigureLogisticsStationInterstellarOptions;
}

export interface ConfigureLogisticsSlotOptions {
  scope: LogisticsScope;
  itemId: string;
  mode: LogisticsMode;
  localStorage: number;
  remove?: boolean;
}

export type RayReceiverMode = 'power' | 'photon' | 'hybrid';

/** 蓄电器（energy_exchanger）物品循环模式，镜像 model.EnergyExchangerMode。 */
export type EnergyExchangerMode = 'charge' | 'discharge' | 'standby';

/**
 * set_recipe 请求体：recipe_id 省略或为空字符串时研究站切回研究模式、
 * 普通生产建筑转为空闲；非空时必须是建筑类型支持且已研究解锁的配方。
 */
export interface SetRecipePayload {
  recipe_id?: string;
}

/** set_energy_exchanger_mode 请求体。 */
export interface SetEnergyExchangerModePayload {
  building_id: string;
  mode: EnergyExchangerMode;
}

export type CommandType =
  | 'scan_galaxy'
  | 'scan_system'
  | 'scan_planet'
  | 'build'
  | 'move'
  | 'attack'
  | 'unit_order'
  | 'refuel_mecha'
  | 'mine_resource'
  | 'craft_item'
  | 'cancel_mecha_job'
  | 'produce'
  | 'upgrade'
  | 'demolish'
  | 'set_rally_point'
  | 'configure_sorter'
  | 'configure_splitter'
  | 'configure_traffic_monitor'
  | 'configure_logistics_station'
  | 'configure_distributor'
  | 'install_logistics_bot'
  | 'uninstall_logistics_bot'
  | 'configure_mecha_logistics'
  | 'install_logistics_vehicle'
  | 'configure_logistics_slot'
  | 'cancel_construction'
  | 'restore_construction'
  | 'start_research'
  | 'cancel_research'
  | 'set_recipe'
  | 'transfer_item'
  | 'switch_active_planet'
  | 'set_ray_receiver_mode'
  | 'set_energy_exchanger_mode'
  | 'deploy_squad'
  | 'form_squad'
  | 'squad_order'
  | 'dissolve_squad'
  | 'commission_fleet'
  | 'fleet_assign'
  | 'fleet_attack'
  | 'fleet_move'
  | 'fleet_disband'
  | 'task_force_create'
  | 'task_force_assign'
  | 'task_force_set_stance'
  | 'task_force_deploy'
  | 'theater_create'
  | 'theater_define_zone'
  | 'theater_set_objective'
  | 'blockade_planet'
  | 'blueprint_create'
  | 'blueprint_set_component'
  | 'blueprint_validate'
  | 'blueprint_finalize'
  | 'blueprint_variant'
  | 'queue_military_production'
  | 'refit_unit'
  | 'launch_solar_sail'
  | 'launch_rocket'
  | 'build_dyson_node'
  | 'build_dyson_frame'
  | 'build_dyson_shell'
  | 'demolish_dyson'
  | 'assign_mecha'
  | 'dispatch_mecha';

export interface CommandTarget {
  layer: string;
  galaxy_id?: string;
  system_id?: string;
  planet_id?: string;
  entity_id?: string;
  entity_ids?: string[];
  /** 点名由哪台机甲执行本命令（一个发令者可以绑多台机甲）。 */
  mecha_id?: string;
  position?: Position;
}

export interface Command {
  type: CommandType;
  target: CommandTarget;
  payload?: Record<string, unknown>;
}

export interface CommandRequest {
  request_id: string;
  issuer_type: string;
  issuer_id: string;
  commands: Command[];
}

export type CommandIssueCode =
  | 'missing_field'
  | 'invalid_value'
  | 'unknown_command'
  | 'unauthorized'
  | 'duplicate_request'
  | string;

/** Field-level structural validation issue from gateway precheck. */
export interface CommandIssue {
  code: CommandIssueCode;
  field?: string;
  message: string;
  expected?: unknown;
  actual?: unknown;
}

export interface CommandResult {
  command_index: number;
  status: string;
  /** NOT_OPERATOR：单位被别的发令者绑定，不能操作；EXECUTOR_UNAVAILABLE：发令者没有可用的机甲。 */
  code: 'NOT_OPERATOR' | 'EXECUTOR_UNAVAILABLE' | string;
  message: string;
  issues?: CommandIssue[];
  validation?: WarBlueprintValidationResult;
}

export interface CommandResponse {
  request_id: string;
  accepted: boolean;
  enqueue_tick: number;
  results: CommandResult[];
}

/** 下一 tick 执行后的真实结果（来自审计 `stage=execute` 的记录）。 */
export interface ExecutionOutcome {
  command_index: number;
  status: string;
  code: string;
  message: string;
}

export interface Resources {
  /** 电网结余（只读展示，不再是可以花的货币；建造消耗只走物品背包）。 */
  energy: number;
}

export type ItemInventory = Record<string, number>;

export interface TechQueueEntry {
  tech_id: string;
  state: string;
  progress: number;
  total_cost: number;
  current_level?: number;
  required_cost?: ItemAmount[];
  consumed_cost?: Record<string, number>;
  blocked_reason?: string;
  speed_multiplier?: number;
  estimated_ticks_remaining?: number;
  enqueue_tick?: number;
  complete_tick?: number;
}

export interface TechState {
  player_id: string;
  completed_techs?: string[];
  current_research?: TechQueueEntry;
  research_queue?: TechQueueEntry[];
  total_researched?: number;
  /** 本局研究消耗倍率镜像（缺省 1）；与 GET /catalog 的 research_pace 同源。 */
  research_pace?: number;
}

export interface CombatTechItem {
  id: string;
  name: string;
  type: string;
  level: number;
  max_level?: number;
  research_cost?: number;
  effects?: Record<string, unknown>;
}

export interface CombatTechState {
  player_id: string;
  unlocked_techs?: CombatTechItem[];
  current_research?: CombatTechItem;
  research_progress?: number;
}

export interface ProductionStats {
  total_output: number;
  by_building_type: Record<string, number>;
  by_item: Record<string, number>;
  efficiency: number;
}

export interface EnergyStats {
  generation: number;
  consumption: number;
  storage: number;
  current_stored: number;
  shortage_ticks: number;
}

export interface LogisticsStats {
  throughput: number;
  avg_distance: number;
  avg_travel_time: number;
  deliveries: number;
}

export interface CombatStats {
  units_killed: number;
  units_lost: number;
  buildings_destroyed: number;
  buildings_lost: number;
  threat_level: number;
  highest_threat: number;
}

export interface PlayerStatsSnapshot {
  player_id: string;
  tick: number;
  production_stats: ProductionStats;
  energy_stats: EnergyStats;
  logistics_stats: LogisticsStats;
  combat_stats: CombatStats;
}

/** 玩家自己的一台机甲（`GET /state/summary` / `agent-briefing` 的 `mechas[]`）。 */
export interface MechaView {
  unit_id: string;
  planet_id: string;
  /** 绑定的 issuer_id；空字符串 = 空闲。 */
  operator: string;
  alive: boolean;
  respawn_at_tick: number;
  /** 只在 alive 时下发。 */
  position?: Position;
  inventory: ItemInventory;
  inventory_slots_used: number;
  inventory_slots_total: number;
  operate_range: number;
  concurrent_tasks: number;
  construction_active: number;
  construction_pending: number;
  /** 当前异步作业（手搓/采矿）；没有作业时服务端省略该字段。 */
  job?: MechaJobView;
  /** 非空 = 机甲正在行星间飞行（此时没有 position / alive）。 */
  transit?: MechaTransitView;
}

/** 机甲行星间飞行档案：起飞/到达 tick、距离与耗能。 */
export interface MechaTransitView {
  from_planet_id: string;
  to_planet_id: string;
  depart_tick: number;
  arrive_tick: number;
  ticks: number;
  distance: number;
  energy_cost: number;
}

/** 机甲作业的代理视图（完整作业见 inspect 的 `unit.mecha.job`）。 */
export interface MechaJobView {
  kind: 'craft' | 'mine' | string;
  recipe_id?: string;
  resource_id?: string;
  remaining_batches: number;
  state: string;
  /** 被自动防御暂停：进度与预留原料都保留。 */
  paused?: boolean;
}

export interface PlayerState {
  player_id: string;
  team_id?: string;
  role?: string;
  resources?: Resources;
  /** 自己的机甲列表；别人的玩家视图不带。 */
  mechas?: MechaView[];
  permissions?: string[];
  /** F4：玩家自己的视图焦点/默认落点行星。 */
  focus_planet_id?: string;
  tech?: TechState;
  combat_tech?: CombatTechState;
  stats?: PlayerStatsSnapshot;
  war_blueprints?: Record<string, WarBlueprintDetailView>;
  /** 黑雾对该玩家的敌对状态：被攻击后敌对至 hostile_until_tick，之后恢复中立。 */
  dark_fog?: DarkFogStance;
  is_alive: boolean;
}

export interface DarkFogStance {
  hostile: boolean;
  hostile_until_tick: number;
}

export interface StateSummary {
  surface: SurfaceMetadata;
  tick: number;
  players: Record<string, PlayerState>;
  winner?: string;
  active_planet_id: string;
  map_width: number;
  map_height: number;
}

/** Compact research summary embedded in AgentBriefing.self.tech */
export interface AgentBriefingTech {
  completed_count: number;
  completed_techs?: string[];
  current_research?: TechQueueEntry;
  research_queue_len: number;
  total_researched: number;
}

/** Calling player's compact identity + economy + tech for agent briefing. */
export interface AgentBriefingSelf {
  player_id: string;
  team_id?: string;
  role?: string;
  is_alive: boolean;
  resources: Resources;
  /** 自己的机甲列表（同 summary 的 MechaView）。 */
  mechas?: MechaView[];
  tech?: AgentBriefingTech;
  /** F4：玩家自己的视图焦点/默认落点行星。 */
  focus_planet_id?: string;
}

/** Compact own-fleet card in the agent briefing surface. */
export interface AgentBriefingFleet {
  fleet_id: string;
  system_id: string;
  formation: string;
  state: string;
  unit_count: number;
  target?: FleetTarget;
  in_transit?: boolean;
  transit_to?: string;
}

/** Sensor-confirmed enemy force card (same shape as planet runtime). */
export interface EnemyForceView {
  id: string;
  type: string;
  position: Position;
  strength: number;
  spawn_tick?: number;
  last_seen?: number;
  threat_level?: number;
}

/**
 * Aggregated one-shot snapshot for GET /state/agent-briefing.
 * Collapses summary + stats + war + fleets + alerts + command surface.
 */
export interface AgentBriefing {
  surface: SurfaceMetadata;
  tick: number;
  active_planet_id: string;
  map_width: number;
  map_height: number;
  winner?: string;
  victory_reason?: string;
  victory_rule?: string;
  self: AgentBriefingSelf;
  energy_stats: EnergyStats;
  combat_stats: CombatStats;
  recent_alerts: AlertEntry[];
  fleets: AgentBriefingFleet[];
  task_forces: WarTaskForceView[];
  theaters: WarTheaterView[];
  enemy_forces: EnemyForceView[];
  available_commands: string[];
}

export interface OrbitInfo {
  distance_au: number;
  period_days: number;
  inclination_deg: number;
}

export interface PlanetMoon {
  id: string;
  name: string;
  orbit: OrbitInfo;
}

export interface PlanetEnvironment {
  wind_factor?: number;
  light_factor?: number;
  tidal_locked?: boolean;
  day_length_hours?: number;
}

export interface PlanetResource {
  id: string;
  planet_id: string;
  kind: string;
  behavior: string;
  position: Position;
  remaining?: number;
  max_amount?: number;
  base_yield?: number;
  current_yield?: number;
  min_yield?: number;
  regen_per_tick?: number;
  decay_per_tick?: number;
  is_rare?: boolean;
  cluster_id?: string;
  /** 枯竭（服务端 ResourceNodeState.Depleted 原样下发）：枯竭矿脉不参与开采判定。 */
  depleted?: boolean;
}

export interface SurfaceMetadata { topology: 'cube_sphere'; face_size: number }
export interface SurfacePatch { bounds: SceneBounds; terrain?: string[][]; height?: number[][]; visible?: boolean[][]; explored?: boolean[][] }

export interface PlanetSummaryView {
  surface: SurfaceMetadata;
  planet_id: string;
  system_id?: string;
  name?: string;
  discovered: boolean;
  kind?: string;
  map_width: number;
  map_height: number;
  tick: number;
  building_count: number;
  unit_count: number;
  resource_count: number;
}

export interface PlanetView {
  surface: SurfaceMetadata;
  planet_id: string;
  system_id?: string;
  name?: string;
  discovered: boolean;
  kind?: string;
  orbit?: OrbitInfo;
  moons?: PlanetMoon[];
  map_width: number;
  map_height: number;
  terrain?: string[][];
  /** Optional generated elevation in [0,1], same shape as terrain. Old clients ignore it. */
  height?: number[][];
  environment?: PlanetEnvironment;
  tick: number;
  buildings?: Record<string, Building>;
  units?: Record<string, Unit>;
  /** 机甲单位 ID → 操作者（仅本方非空绑定）：3D 场景画 operator 名牌用。 */
  mecha_operators?: Record<string, string>;
  resources?: PlanetResource[];
}

export interface SceneBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlanetSceneView {
  surface_patches?: SurfacePatch[];
  surface: SurfaceMetadata;
  planet_id: string;
  system_id?: string;
  name?: string;
  discovered: boolean;
  kind?: string;
  map_width: number;
  map_height: number;
  tick: number;
  bounds: SceneBounds;
  terrain?: string[][];
  /** Optional generated elevation in [0,1], same shape as terrain. Old clients ignore it. */
  height?: number[][];
  environment?: PlanetEnvironment;
  visible?: boolean[][];
  explored?: boolean[][];
  buildings?: Record<string, Building>;
  units?: Record<string, Unit>;
  /** 机甲单位 ID → 操作者（仅本方非空绑定）：3D 场景画 operator 名牌用。 */
  mecha_operators?: Record<string, string>;
  resources?: PlanetResource[];
  building_count?: number;
  unit_count?: number;
  resource_count?: number;
}

export interface PlanetOverviewView {
  surface: SurfaceMetadata;
  planet_id: string;
  system_id?: string;
  name?: string;
  discovered: boolean;
  kind?: string;
  map_width: number;
  map_height: number;
  tick: number;
  step: number;
  cells_width: number;
  cells_height: number;
  terrain?: string[][];
  visible?: boolean[][];
  explored?: boolean[][];
  resource_counts?: number[][];
  building_counts?: number[][];
  unit_counts?: number[][];
  building_count?: number;
  unit_count?: number;
  resource_count?: number;
}

export type PlanetInspectEntityKind = 'building' | 'unit' | 'resource' | 'sector';

/** 分拣器端点失败原因（服务端 model.SorterEndpointReason*）。 */
export type SorterEndpointReason =
  | 'no_building'
  | 'not_owned'
  | 'blocked_by_sorter'
  | 'splitter'
  | 'conveyor_inactive'
  | 'conveyor_rejects_side'
  | 'no_port'
  | 'no_storage';

/**
 * 分拣器单个端点诊断（第 22 轮，对齐服务端 `model.SorterEndpointView`）。
 *
 * 连上时给 `building_*` / `position` / `steps`；没连上时给 `reason`，
 * 若扫描轴上有建筑（挡住的那个）再给 `blocker_*`。
 */
export interface SorterEndpointView {
  building_id?: string;
  building_type?: string;
  building_name?: string;
  position?: Position;
  direction?: CardinalDirection;
  steps?: number;
  /** 端点来自尚未落成的施工任务（只出现在建造回执预判里）。 */
  pending?: boolean;
  reason?: SorterEndpointReason;
  blocker_id?: string;
  blocker_type?: string;
  blocker_name?: string;
  blocker_position?: Position;
}

/** 分拣器两端诊断：pick = 背面取货端，drop = 正面放货端。 */
export interface SorterEndpointsView {
  pick: SorterEndpointView;
  drop: SorterEndpointView;
}

export interface PlanetInspectView {
  planet_id: string;
  discovered: boolean;
  entity_kind?: PlanetInspectEntityKind;
  entity_id?: string;
  title?: string;
  building?: Building;
  /** 采集建筑唯一开采的矿种（目录物品 ID，见 §5.1 的 mining_item）；非采集建筑为空。 */
  mining_item?: string;
  /** 分拣器两端诊断；非分拣器为空。 */
  sorter_endpoints?: SorterEndpointsView;
  unit?: Unit;
  resource?: PlanetResource;
}

export interface ProductionMonitorView {
  samples?: number;
  idle_samples?: number;
  total_moves?: number;
  last_move_tick?: number;
  last_alert_at?: Record<string, number>;
  active_alerts?: Record<string, boolean>;
  last_stats?: {
    throughput?: number;
    backlog?: number;
    idle_ratio?: number;
    efficiency?: number;
    input_shortage?: boolean;
    output_blocked?: boolean;
    power_state?: string;
  };
}

export interface FogMapView {
  surface: SurfaceMetadata;
  planet_id: string;
  discovered: boolean;
  map_width: number;
  map_height: number;
  visible?: boolean[][];
  explored?: boolean[][];
}

export interface LogisticsStationPriority {
  input: number;
  output: number;
}

export type LogisticsStationMode = 'none' | 'supply' | 'demand' | 'both';

export interface LogisticsStationInterstellarConfig {
  enabled: boolean;
  warp_enabled: boolean;
  ship_slots: number;
  ship_capacity: number;
  ship_speed: number;
  warp_speed: number;
  warp_distance: number;
  energy_per_distance: number;
  warp_energy_multiplier: number;
  warp_item_id?: string;
  warp_item_cost: number;
}

export interface LogisticsStationItemSetting {
  item_id: string;
  mode: LogisticsStationMode;
  local_storage: number;
}

export interface LogisticsStationCapacityCache {
  supply?: ItemInventory;
  demand?: ItemInventory;
  local?: ItemInventory;
}

export interface LogisticsBeltPort {
  mode: 'input' | 'output';
  item_id: string;
}

export interface LogisticsStationState {
  energy: number;
  energy_capacity: number;
  charge_per_tick: number;
  last_charge_tick: number;
  last_charge_amount: number;
  slot_capacity: number;
  item_capacity: number;
  belt_ports?: Partial<Record<CardinalDirection, LogisticsBeltPort>>;
  priority: LogisticsStationPriority;
  settings?: Record<string, LogisticsStationItemSetting>;
  inventory?: ItemInventory;
  drone_capacity: number;
  interstellar: LogisticsStationInterstellarConfig;
  interstellar_settings?: Record<string, LogisticsStationItemSetting>;
  cache?: LogisticsStationCapacityCache;
  interstellar_cache?: LogisticsStationCapacityCache;
}

export type LogisticsDroneStatus = 'idle' | 'takeoff' | 'in_flight' | 'landing' | 'waiting_unload' | 'stranded';

export interface LogisticsDroneView {
  trip_kind?: 'delivery' | 'pickup';
  pickup_item_id?: string;
  pickup_quantity?: number;
  home_pos?: Position;
  returning?: boolean;
  state_reason?: string;
  energy_cost?: number;
  id: string;
  owner_id: string;
  station_id: string;
  target_station_id?: string;
  capacity: number;
  speed: number;
  status: LogisticsDroneStatus;
  position: Position;
  target_pos?: Position;
  remaining_ticks: number;
  travel_ticks: number;
  cargo?: ItemInventory;
}

export type LogisticsShipStatus = 'idle' | 'takeoff' | 'in_flight' | 'landing' | 'waiting_unload' | 'stranded';

export interface LogisticsShipView {
  trip_kind?: 'delivery' | 'pickup';
  pickup_item_id?: string;
  pickup_quantity?: number;
  home_pos?: Position;
  returning?: boolean;
  state_reason?: string;
  current_planet_id?: string;
  id: string;
  owner_id: string;
  station_id: string;
  origin_planet_id?: string;
  target_planet_id?: string;
  target_station_id?: string;
  capacity: number;
  speed: number;
  warp_speed: number;
  warp_distance: number;
  energy_per_distance: number;
  warp_energy_multiplier: number;
  warp_item_id?: string;
  warp_item_cost: number;
  warp_enabled: boolean;
  status: LogisticsShipStatus;
  position: Position;
  target_pos?: Position;
  remaining_ticks: number;
  travel_ticks: number;
  cargo?: ItemInventory;
  warped: boolean;
  energy_cost: number;
  warp_item_spent: number;
}

export interface LogisticsStationView {
  building_id: string;
  building_type: string;
  owner_id: string;
  position: Position;
  state?: LogisticsStationState;
  drone_ids?: string[];
  ship_ids?: string[];
}

export type ConstructionState = 'pending' | 'in_progress' | 'paused' | 'completed' | 'cancelled';

/**
 * 建筑平面旋转（第 16 轮契约：分拣器等建筑的方向完全由它决定）。
 * 服务端 PlanRotation 是度数字符串（"0"/"90"/"180"/"270"），客户端不再自造东南西北枚举。
 */
export type PlanRotation = '0' | '90' | '180' | '270';
export type ConveyorDirection = '' | 'north' | 'east' | 'south' | 'west' | 'auto';

export interface BlueprintParams {
  [key: string]: unknown;
}

export interface BuildCost {
  items: ItemAmount[];
}

export interface ItemAmount {
  item_id: string;
  quantity: number;
}

export interface ConstructionTaskView {
  id: string;
  player_id: string;
  region_id?: string;
  building_type: string;
  position: Position;
  rotation?: PlanRotation;
  blueprint_params?: BlueprintParams;
  conveyor_direction?: ConveyorDirection;
  recipe_id?: string;
  cost?: BuildCost;
  state: ConstructionState;
  /** 传送带施工任务的目标层（第 19 轮契约 §3.2）：0 = 地面（服务端 omitempty 不下发），1–4 = 高架。 */
  elevation?: number;
  /** 建筑中文名（服务端 building_name）。 */
  building_name?: string;
  /** 未开工 / 落成推迟的原因：insufficient_materials / executor_concurrent_limit / region_concurrent_limit / footprint_occupied。 */
  wait_reason?: 'insufficient_materials' | 'executor_concurrent_limit' | 'region_concurrent_limit' | 'footprint_occupied' | string;
  enqueue_tick: number;
  start_tick?: number;
  update_tick?: number;
  queue_index?: number;
  remaining_ticks?: number;
  total_ticks?: number;
  speed_bonus?: number;
  priority?: number;
  error?: string;
  materials_deducted?: boolean;
  /** 采集任务排产时定下的唯一开采矿种（目录物品 ID，见 Building.mining_item）。 */
  mining_item?: string;
  /** 下单时的发令者机甲（预留、扣料、退料都只走这台机甲的背包）。 */
  mecha_id?: string;
}

export interface EnemyForceView {
  id: string;
  type: string;
  position: Position;
  strength: number;
  spawn_tick?: number;
  last_seen?: number;
  threat_level?: number;
}

export interface DetectionView {
  player_id: string;
  vision_range: number;
  known_enemy_count: number;
  detected_positions?: Position[];
}

export type SensorContactLevel =
  | 'unknown_signal'
  | 'classified_contact'
  | 'confirmed_type'
  | 'fully_resolved';

export type SensorContactScope = 'planet' | 'system';
export type SensorContactKind = 'enemy_force' | 'fleet' | 'false_contact';
export type SensorSourceType =
  | 'vision'
  | 'active_radar'
  | 'passive_em'
  | 'infrared'
  | 'signal_tower'
  | 'recon_unit';

export interface SensorContactSource {
  source_type: SensorSourceType;
  source_id: string;
  source_kind?: string;
  strength?: number;
}

export interface SensorContact {
  id: string;
  scope_type: SensorContactScope;
  scope_id: string;
  contact_kind: SensorContactKind;
  entity_id?: string;
  entity_type?: string;
  domain?: string;
  planet_id?: string;
  system_id?: string;
  position?: Position;
  level: SensorContactLevel;
  classification?: string;
  confirmed_type?: string;
  strength_estimate?: number;
  threat_level?: number;
  last_updated_tick: number;
  signal_strength?: number;
  lock_quality?: number;
  jamming_penalty?: number;
  missile_drift_risk?: number;
  false_contact?: boolean;
  sources?: SensorContactSource[];
}

export interface PlanetRuntimeView {
  planet_id: string;
  discovered: boolean;
  available: boolean;
  active_planet_id?: string;
  tick: number;
  combat_squads?: CombatSquad[];
  frontlines?: PlanetaryFrontline[];
  ground_task_forces?: GroundTaskForceRuntime[];
  logistics_stations?: LogisticsStationView[];
  logistics_drones?: LogisticsDroneView[];
  logistics_bots?: LogisticsBotView[];
  logistics_distributors?: LogisticsDistributorView[];
  logistics_ships?: LogisticsShipView[];
  construction_tasks?: ConstructionTaskView[];
  enemy_forces?: EnemyForceView[];
  contacts?: SensorContact[];
  detections?: DetectionView[];
  threat_level: number;
  last_attack_tick?: number;
}

export type PowerGridLinkKind = 'line' | 'wireless';
export type PowerCoverageFailureReason = '' | 'no_connector' | 'no_provider' | 'out_of_range' | 'capacity_full';

export interface PowerConnector {
  building_id: string;
  position: Position;
  kind: 'line' | 'wireless';
  range: number;
  capacity: number;
}

export interface PowerNetworkView {
  id: string;
  owner_id: string;
  supply: number;
  demand: number;
  allocated: number;
  net: number;
  shortage: boolean;
  node_ids?: string[];
}

export interface PowerNodeView {
  building_id: string;
  owner_id: string;
  building_type: string;
  position: Position;
  network_id?: string;
  connectors?: PowerConnector[];
}

export interface PowerLinkView {
  from_building_id: string;
  to_building_id: string;
  kind: PowerGridLinkKind;
  distance: number;
  from_position: Position;
  to_position: Position;
}

export interface PowerCoverageView {
  building_id: string;
  owner_id: string;
  building_type: string;
  position: Position;
  connected: boolean;
  reason?: PowerCoverageFailureReason;
  provider_id?: string;
  network_id?: string;
  demand?: number;
  allocated?: number;
  ratio?: number;
  priority?: number;
}

export interface PipelineNodeView {
  id: string;
  position: Position;
  buffer: number;
  pressure: number;
  fluid_id?: string;
}

export interface PipelineSegmentView {
  id: string;
  from_node_id: string;
  to_node_id: string;
  from_position: Position;
  to_position: Position;
  flow_rate: number;
  pressure: number;
  capacity: number;
  attenuation?: number;
  current_flow: number;
  buffer: number;
  fluid_id?: string;
}

export interface PipelineEndpointView {
  id: string;
  node_id: string;
  building_id: string;
  owner_id: string;
  port_id: string;
  direction: PortDirection;
  position: Position;
  capacity: number;
  allowed_items?: string[];
}

export interface PlanetNetworksView {
  planet_id: string;
  discovered: boolean;
  available: boolean;
  active_planet_id?: string;
  tick: number;
  power_networks?: PowerNetworkView[];
  power_nodes?: PowerNodeView[];
  power_links?: PowerLinkView[];
  power_coverage?: PowerCoverageView[];
  pipeline_nodes?: PipelineNodeView[];
  pipeline_segments?: PipelineSegmentView[];
  pipeline_endpoints?: PipelineEndpointView[];
}

export interface BuildingCatalogEntry {
 supply_radius?:number; supply_rate?:number;
  id: string;
  name: string;
  category: string;
  subcategory: string;
  footprint: Footprint;
  build_cost: BuildCost;
  buildable: boolean;
  default_recipe_id?: string;
  requires_resource_node?: boolean;
  /** 采集建筑占地外再覆盖几圈（服务端 CollectorCoverageCells 同口径）；非采集建筑无此字段。 */
  coverage_radius?: number;
  can_produce_units?: boolean;
  unlock_tech?: string[];
  combat_range?: number;
  power_range?: number;
  /** 1 级运行时参数（耗电/发电、IO 口、连接点）；服务端 /catalog 直出。 */
  runtime_params?: BuildingRuntimeParams;
  icon_key: string;
  color: string;
}

export interface ItemCatalogEntry {
  mecha_fuel_energy?: number;
  id: string;
  name: string;
  category: string;
  form: string;
  stack_limit: number;
  unit_volume: number;
  container_id?: string;
  is_rare?: boolean;
  icon_key: string;
  color: string;
}

export interface RecipeCatalogEntry {
  handcraft_allowed?: boolean;
  id: string;
  name: string;
  inputs: ItemAmount[];
  outputs: ItemAmount[];
  byproducts?: ItemAmount[];
  duration: number;
  energy_cost: number;
  building_types?: string[];
  tech_unlock?: string[];
  icon_key: string;
  color: string;
}

export interface TechUnlock {
  type: string;
  id: string;
  level?: number;
}

export interface TechEffect {
  type: string;
  value: number;
}

export interface TechCatalogEntry {
  id: string;
  name: string;
  name_en?: string;
  category: string;
  type: string;
  level: number;
  prerequisites?: string[];
  /** 后继科技（server 由 prerequisites 反向推导，科技树连线可直接用）。 */
  leads_to?: string[];
  cost?: ItemAmount[];
  unlocks?: TechUnlock[];
  effects?: TechEffect[];
  max_level?: number;
  hidden?: boolean;
  icon_key: string;
  color: string;
}

export interface WorldUnitCatalogEntry {
 cost?:ItemAmount[]; producer?:string; production_ticks?:number; ammo_class?:string; ammo_capacity?:number; min_attack_range?:number; supply_radius?:number; supply_rate?:number; cargo_capacity?:number; repair_rate?:number; unlock_tech?:string;
  id: string;
  name: string;
  domain: string;
  runtime_class: string;
  public: boolean;
  visible_tech_id?: string;
  production_mode: string;
  deploy_command?: string;
  query_scopes?: string[];
  commands?: string[];
  hidden_reason?: string;
  armor_class?: string;
  weapon_class?: string;
  attack?: number;
  attack_range?: number;
  attack_cooldown_tick?: number;
  move_speed?: number;
  max_hp?: number;
}

export interface WarBudgetProfile {
  power_output?: number;
  sustained_draw?: number;
  peak_draw?: number;
  volume_capacity?: number;
  mass_capacity?: number;
  rigidity_capacity?: number;
  heat_capacity?: number;
  maintenance_limit?: number;
  signal_capacity?: number;
}

export interface WarSlotSpec {
  id: string;
  category: string;
  size?: string;
  required?: boolean;
  notes?: string;
}

export interface WarBaseFrameCatalogEntry {
  id: string;
  name: string;
  role?: string;
  description?: string;
  supported_domains?: string[];
  visible_tech_id?: string;
  budgets?: WarBudgetProfile;
  slots?: WarSlotSpec[];
}

export interface WarBaseHullCatalogEntry {
  id: string;
  name: string;
  role?: string;
  description?: string;
  supported_domains?: string[];
  visible_tech_id?: string;
  budgets?: WarBudgetProfile;
  slots?: WarSlotSpec[];
}

export interface WarComponentCatalogEntry {
  id: string;
  name: string;
  category: string;
  slot_kind?: string;
  supported_domains?: string[];
  power_output?: number;
  power_draw?: number;
  volume?: number;
  mass?: number;
  rigidity_load?: number;
  heat_load?: number;
  maintenance?: number;
  signal_load?: number;
  stealth_rating?: number;
  tags?: string[];
}

export interface WarBlueprintComponentSlot {
  slot_id: string;
  component_id: string;
}

export interface WarPublicBlueprintCatalogEntry {
  id: string;
  name: string;
  domain: string;
  source: string;
  base_frame_id?: string;
  base_hull_id?: string;
  visible_tech_id?: string;
  runtime_class: string;
  production_mode: string;
  deploy_command?: string;
  query_scopes?: string[];
  commands?: string[];
  components?: WarBlueprintComponentSlot[];
  armor_class?: string;
  weapon_class?: string;
  attack?: number;
  range?: number;
  max_hp?: number;
}

export interface WarfareCatalogView {
  base_frames?: WarBaseFrameCatalogEntry[];
  base_hulls?: WarBaseHullCatalogEntry[];
  components?: WarComponentCatalogEntry[];
  public_blueprints?: WarPublicBlueprintCatalogEntry[];
}

export type WarBlueprintState =
  | 'draft'
  | 'validated'
  | 'prototype'
  | 'field_tested'
  | 'adopted'
  | 'obsolete';

export interface WarBlueprintBudgetUsage {
  power_output?: number;
  power_draw?: number;
  volume?: number;
  mass?: number;
  rigidity_load?: number;
  heat_load?: number;
  maintenance?: number;
  signal_load?: number;
  stealth_rating?: number;
}

export interface WarBlueprintValidationIssue {
  code: string;
  message: string;
  slot_id?: string;
  component_id?: string;
  actual?: number;
  limit?: number;
}

export interface WarBlueprintValidationResult {
  valid: boolean;
  limits?: WarBudgetProfile;
  usage?: WarBlueprintBudgetUsage;
  issues?: WarBlueprintValidationIssue[];
}

export interface WarBlueprintDetailView {
  id: string;
  owner_id?: string;
  name: string;
  source: string;
  state: WarBlueprintState;
  domain: string;
  base_frame_id?: string;
  base_hull_id?: string;
  parent_blueprint_id?: string;
  allowed_variant_slots?: string[];
  components?: WarBlueprintComponentSlot[];
  validation: WarBlueprintValidationResult;
  allowed_actions?: string[];
}

export interface WarBlueprintListView {
  blueprints: WarBlueprintDetailView[];
}

export type WarOrderStatus = 'queued' | 'in_progress' | 'blocked' | 'completed';

export type WarProductionStage = 'components' | 'assembly' | 'ready';

export type WarRefitUnitKind = 'squad' | 'fleet';

export interface WarProductionOrder {
  id: string;
  factory_building_id: string;
  deployment_hub_id?: string;
  blueprint_id: string;
  domain: string;
  count: number;
  completed_count: number;
  status: WarOrderStatus;
  stage: WarProductionStage;
  stage_remaining_ticks?: number;
  stage_total_ticks?: number;
  component_ticks?: number;
  assembly_ticks?: number;
  retool_ticks?: number;
  repeat_bonus_percent?: number;
  queue_index?: number;
  created_tick?: number;
  updated_tick?: number;
}

export interface WarRefitOrder {
  id: string;
  building_id: string;
  unit_id: string;
  unit_kind: WarRefitUnitKind;
  source_planet_id?: string;
  source_system_id?: string;
  source_building_id?: string;
  source_blueprint_id: string;
  target_blueprint_id: string;
  count?: number;
  fleet_formation?: FormationType;
  status: WarOrderStatus;
  remaining_ticks?: number;
  total_ticks?: number;
  queue_index?: number;
  created_tick?: number;
  updated_tick?: number;
  repair_tier?: WarRepairTier;
}

export interface WarDeploymentHubView {
  building_id: string;
  building_type: string;
  planet_id?: string;
  capacity?: number;
  ready_payloads?: Record<string, number>;
}

export interface WarIndustryView {
  production_orders: WarProductionOrder[];
  refit_orders: WarRefitOrder[];
  deployment_hubs: WarDeploymentHubView[];
  supply_nodes: WarSupplyNodeView[];
}

export type WarTaskForceStance =
  | 'hold'
  | 'patrol'
  | 'escort'
  | 'intercept'
  | 'harass'
  | 'siege'
  | 'bombard'
  | 'retreat_on_losses';

export type WarTaskForceMemberKind = 'squad' | 'fleet';

export type GroundTaskForceOrder =
  | 'occupy'
  | 'advance'
  | 'hold'
  | 'clear_obstacles'
  | 'escort_supply';

export type OrbitalSupportMode = 'none' | 'fire_support' | 'strike';

export type WarTheaterZoneType =
  | 'primary'
  | 'secondary'
  | 'no_entry'
  | 'rally'
  | 'supply_priority';

export type WarCommandCapacitySourceType =
  | 'command_center'
  | 'command_ship'
  | 'battlefield_analysis_base'
  | 'military_ai_core';

export interface WarTaskForceDeployment {
  system_id?: string;
  planet_id?: string;
  position?: Position;
}

export interface WarCommandCapacitySource {
  source_id: string;
  source_type: WarCommandCapacitySourceType;
  label?: string;
  entity_id?: string;
  planet_id?: string;
  system_id?: string;
  capacity: number;
}

export interface WarCommandCapacityStatus {
  total: number;
  used: number;
  over?: number;
  delay_penalty?: number;
  hit_penalty?: number;
  formation_penalty?: number;
  coordination_penalty?: number;
  sources?: WarCommandCapacitySource[];
}

export interface WarTaskForceMemberView {
  kind: WarTaskForceMemberKind;
  entity_id: string;
  planet_id?: string;
  system_id?: string;
  blueprint_ids?: string[];
  count?: number;
  state?: string;
  supply_status?: WarSupplyStatusView;
}

export interface WarTaskForceView {
  id: string;
  name?: string;
  theater_id?: string;
  stance: WarTaskForceStance;
  deployment?: WarTaskForceDeployment;
  members?: WarTaskForceMemberView[];
  command_capacity: WarCommandCapacityStatus;
  supply_status: WarSupplyStatusView;
}

export interface WarTaskForceListView {
  task_forces: WarTaskForceView[];
}

export interface WarTheaterZoneView {
  zone_type: WarTheaterZoneType;
  system_id?: string;
  planet_id?: string;
  position?: Position;
  radius?: number;
  hostile_count: number;
  alerted: boolean;
}

export interface WarTheaterObjectiveView {
  objective_type: string;
  system_id?: string;
  planet_id?: string;
  entity_id?: string;
  description?: string;
}

export interface WarTheaterView {
  id: string;
  name?: string;
  zones?: WarTheaterZoneView[];
  objective?: WarTheaterObjectiveView;
}

export interface WarTheaterListView {
  theaters: WarTheaterView[];
}

export interface OrbitalSuperiorityState {
  system_id: string;
  advantage_player_id?: string;
  contest_intensity?: number;
  last_reason?: string;
  updated_tick?: number;
}

export type PlanetBlockadeStatus = 'planned' | 'active' | 'contested' | 'broken';

export interface PlanetBlockadeState {
  planet_id: string;
  system_id: string;
  owner_id: string;
  task_force_id?: string;
  status: PlanetBlockadeStatus;
  intensity?: number;
  interdicted_supply?: number;
  interdicted_transports?: number;
  last_reason?: string;
  updated_tick?: number;
}

export type PlanetaryFrontlineType = 'outpost';
export type PlanetaryFrontlineStatus = 'secured' | 'contested' | 'destroyed';

export interface PlanetaryFrontline {
  id: string;
  planet_id: string;
  owner_id?: string;
  type: PlanetaryFrontlineType;
  position?: Position;
  status: PlanetaryFrontlineStatus;
  control?: number;
  fortification?: number;
  obstacle_level?: number;
  supply_flow?: number;
  last_orbital_support_tick?: number;
  updated_tick?: number;
}

export type GroundTaskForceStatus =
  | 'staging'
  | 'contesting'
  | 'securing'
  | 'holding'
  | 'clearing'
  | 'supplying'
  | 'blocked';

export interface GroundTaskForceRuntime {
  task_force_id: string;
  owner_id: string;
  planet_id: string;
  frontline_id?: string;
  ground_order?: GroundTaskForceOrder;
  status?: GroundTaskForceStatus;
  progress?: number;
  pressure?: number;
  orbital_support_mode?: OrbitalSupportMode;
  orbital_support_available: boolean;
  orbital_support_cooldown: number;
  orbital_support_blocked_reason?: string;
  last_orbital_support_tick?: number;
  updated_tick?: number;
}

export interface FleetRuntimeView {
  fleet_id: string;
  owner_id: string;
  system_id: string;
  source_building_id?: string;
  formation: FormationType;
  state: FleetState;
  units?: FleetUnitStack[];
  weapons: SpaceWeaponMix;
  sustainment: WarSustainmentState;
  armor: DurabilityLayerState;
  structure: DurabilityLayerState;
  subsystems: SpaceFleetSubsystemState;
  target?: FleetTarget;
  transit?: FleetTransitState;
  last_battle_report_id?: string;
}

export interface FleetDetailView extends FleetRuntimeView {
  weapon: WeaponState;
  shield: ShieldState;
  last_attack_tick?: number;
  last_battle_report?: SpaceBattleReport;
}

export interface DysonNodeView {
  id: string;
  layer_index: number;
  latitude: number;
  longitude: number;
  energy_output: number;
  integrity: number;
  built: boolean;
}

export interface DysonFrameView {
  id: string;
  layer_index: number;
  node_a_id: string;
  node_b_id: string;
  integrity: number;
  built: boolean;
}

export interface DysonShellView {
  id: string;
  layer_index: number;
  latitude_min: number;
  latitude_max: number;
  coverage: number;
  energy_output: number;
  integrity: number;
  built: boolean;
}

export interface DysonLayerView {
  layer_index: number;
  orbit_radius: number;
  nodes?: DysonNodeView[];
  frames?: DysonFrameView[];
  shells?: DysonShellView[];
  energy_output: number;
  rocket_launches?: number;
  construction_bonus?: number;
}

export interface DysonSphereView {
  player_id: string;
  system_id: string;
  layers?: DysonLayerView[];
  total_energy: number;
}

export interface ActivePlanetDysonContextView {
  planet_id: string;
  em_rail_ejector_count: number;
  vertical_launching_silo_count: number;
  ray_receiver_count: number;
  ray_receiver_modes?: Record<string, number>;
}

export interface SystemRuntimeView {
  system_id: string;
  discovered: boolean;
  available: boolean;
  solar_sail_orbit?: SolarSailOrbitState;
  dyson_sphere?: DysonSphereView;
  orbital_superiority?: OrbitalSuperiorityState;
  planet_blockades?: PlanetBlockadeState[];
  active_planet_context?: ActivePlanetDysonContextView;
  fleets?: FleetRuntimeView[];
  contacts?: SensorContact[];
  battle_reports?: SpaceBattleReport[];
}

export interface CatalogView {
  buildings?: BuildingCatalogEntry[];
  items?: ItemCatalogEntry[];
  recipes?: RecipeCatalogEntry[];
  techs?: TechCatalogEntry[];
  world_units?: WorldUnitCatalogEntry[];
  warfare?: WarfareCatalogView;
  /**
   * 本局研究消耗倍率（battlefield.pace_research，缺省 1；服务端总是下发）。
   * `techs[].cost` 已按它缩放为实际成本，与研究结算的
   * `current_research.required_cost/total_cost` 同源；本字段仅作展示。
   */
  research_pace?: number;
  /** weapon_class -> armor_class -> 系数，与结算表同源。 */
  damage_coefficients?: Record<string, Record<string, number>>;
}

/** One public command structural entry from GET /catalog/commands. */
export interface CommandCatalogEntry {
  type: string;
  required_target_fields: string[];
  required_payload_fields: string[];
  optional_payload_fields?: string[];
  required_layer?: string;
  constraints?: string[];
  /** JSON Schema fragment for this command object (type + target + payload). */
  schema: Record<string, unknown>;
}

/** Full public command catalog from GET /catalog/commands. */
export interface CommandCatalogView {
  version: number;
  commands: CommandCatalogEntry[];
  /** Aggregate JSON Schema with oneOf over all public command types. */
  command_schema?: Record<string, unknown>;
}

export interface GameEvent {
  event_id: string;
  tick: number;
  event_type: string;
  visibility_scope: string;
  payload: Record<string, unknown>;
}

export interface ConnectedEvent {
  type: 'connected';
  player_id: string;
  event_types?: string[];
}

export interface GameStreamEvent {
  type: 'game';
  event: GameEvent;
}

export type SseEvent = ConnectedEvent | GameStreamEvent;

export interface SystemRef {
  system_id: string;
  name?: string;
  discovered: boolean;
  position?: {
    x: number;
    y: number;
  };
  star?: Record<string, unknown>;
}

export interface GalaxyView {
  galaxy_id: string;
  name?: string;
  discovered: boolean;
  width?: number;
  height?: number;
  distance_matrix?: number[][];
  systems?: SystemRef[];
}

export interface PlanetRef {
  planet_id: string;
  name?: string;
  discovered: boolean;
  kind?: string;
  orbit?: OrbitInfo;
  moon_count?: number;
}

export interface SystemView {
  system_id: string;
  name?: string;
  discovered: boolean;
  position?: {
    x: number;
    y: number;
  };
  star?: Record<string, unknown>;
  planets?: PlanetRef[];
}

export interface HealthResponse {
  status: string;
  tick: number;
}

export interface MetricsSnapshot {
  tick_count?: number;
  last_tick_dur_ms?: number;
  commands_total?: number;
  sse_connections?: number;
  queue_backlog?: number;
  tick_p95_ms?: number;
  tick_p99_ms?: number;
  [key: string]: unknown;
}

export interface ReplContext {
  currentPlayer: string;
  rl: any;
}

export interface AuditEntry {
  timestamp: string;
  tick: number;
  player_id: string;
  role: string;
  issuer_type: string;
  issuer_id: string;
  request_id: string;
  action: string;
  permission: string;
  permission_granted: boolean;
  permissions: string[];
  details: Record<string, unknown>;
}

export interface AuditResponse {
  count: number;
  entries: AuditEntry[];
}

export interface GameEventDetail {
  event_id: string;
  tick: number;
  event_type: string;
  visibility_scope: string;
  payload: Record<string, unknown>;
}

export interface EventSnapshotResponse {
  event_types?: string[];
  available_from_tick: number;
  since_tick?: number;
  after_event_id?: string;
  next_event_id?: string;
  has_more: boolean;
  events: GameEventDetail[];
}

export interface AlertMetric {
  throughput: number;
  backlog: number;
  idle_ratio: number;
  efficiency: number;
  input_shortage: boolean;
  output_blocked: boolean;
  power_state: string;
}

export interface AlertEntry {
  alert_id: string;
  tick: number;
  /**
   * 服务端 `LastTick`：同一条（建筑 + 类型）告警聚合后的最近一次重复 tick。
   * 缺省 = 没有重复（等于 `tick`）。
   */
  last_tick?: number;
  repeat_count?: number;
  player_id: string;
  building_id: string;
  building_type: string;
  alert_type: string;
  severity: string;
  message: string;
  metrics: AlertMetric;
  details: Record<string, unknown>;
  /**
   * 这条告警现在是否仍然成立（服务端第 16 轮追加）。
   * `false` = 已解除但留在历史里（例如恢复流动的 `belt_blocked`）；
   * 缺省（旧服务端 / 旧存档）= 视为仍然成立（兼容）。
   */
  active?: boolean;
}

export interface AlertSnapshotResponse {
  available_from_tick: number;
  since_tick?: number;
  after_alert_id?: string;
  next_alert_id?: string;
  has_more: boolean;
  alerts: AlertEntry[];
}

/** 狂飙模式（POST /admin/advance）：停止条件三项默认 true，显式 false 才关闭。 */
export interface AdvanceStopOn {
  game_over?: boolean;
  under_attack?: boolean;
  critical_alert?: boolean;
}

/** 快进请求：to_tick 与 ticks 二选一（都给或都不给服务端返回 400）。 */
export interface AdvanceRequest {
  to_tick?: number;
  ticks?: number;
  stop_on?: AdvanceStopOn;
}

export type AdvanceStoppedReason =
  | 'reached'
  | 'game_over'
  | 'under_attack'
  | 'critical_alert'
  | 'cancelled';

export interface AdvanceResponse {
  start_tick: number;
  end_tick: number;
  stopped_reason: AdvanceStoppedReason;
  detail: string;
  elapsed_ms: number;
  ticks_per_sec: number;
}

export interface AdvanceCancelResponse {
  cancelled: boolean;
}

export interface SaveRequest {
  reason?: string;
}

export interface SaveResponse {
  ok: boolean;
  tick: number;
  saved_at: string;
  path: string;
  trigger: string;
}

/** 命名存档点：状态契约的单条谓词（服务端 checkpoint.ContractCheck）。 */
export interface CheckpointContractCheck {
  kind: string;
  player?: string;
  tick?: number;
  tech_id?: string;
  type?: string;
  n?: number;
  item_id?: string;
  bool?: boolean;
}

export interface CheckpointContract {
  checks: CheckpointContractCheck[];
}

export interface CheckpointContractResult {
  check: CheckpointContractCheck;
  passed: boolean;
  actual: string;
  detail?: string;
}

export interface CheckpointContractReport {
  passed: boolean;
  results: CheckpointContractResult[] | null;
}

/** 存档点里记录的玩家身份（含登录 key，测试员用它登录）。 */
export interface CheckpointPlayer {
  player_id: string;
  role: string;
  key: string;
}

export interface CheckpointManifest {
  format_version: number;
  name: string;
  /** regression（默认，契约须全过）| bug（名字以 bug- 开头，只记录结果）。 */
  kind: string;
  parent?: string;
  tick: number;
  map_seed: string;
  players: CheckpointPlayer[];
  commit?: string;
  dirty: boolean;
  created_at: string;
  note?: string;
  contract: CheckpointContract;
  contract_report: CheckpointContractReport;
}

/** GET /checkpoints 的条目：manifest + 相对当前二进制的 stale 标记。 */
export interface CheckpointSummary extends CheckpointManifest {
  stale: boolean;
  /** 非空表示该目录的 manifest 读不出来。 */
  error?: string;
}

export interface CheckpointListView {
  checkpoint_dir: string;
  /** 当前对局的来源存档点名：新局/启动新建为空。 */
  source: string;
  checkpoints: CheckpointSummary[];
}

export interface CheckpointSaveRequest {
  name: string;
  note?: string;
  contract?: CheckpointContract;
  replace?: boolean;
}

export interface CheckpointLoadResult {
  manifest: CheckpointManifest;
  warnings: string[];
  game: GameSummary;
}

export interface ReplayDigest {
  tick: number;
  players: number;
  alive_players: number;
  buildings: number;
  units: number;
  resources: number;
  total_energy: number;
  resource_remaining: number;
  entity_counter: number;
  space_entity_counter: number;
  solar_sail_count: number;
  solar_sail_systems: number;
  solar_sail_total_energy: number;
  hash: string;
}

export interface ReplayResponse {
  from_tick: number;
  to_tick: number;
  snapshot_tick: number;
  replay_from_tick: number;
  replay_to_tick: number;
  applied_ticks: number;
  command_count: number;
  result_mismatch_count?: number;
  duration_ms: number;
  step: boolean;
  speed: number;
  digest: ReplayDigest;
  snapshot_digest?: ReplayDigest;
  drift_detected?: boolean;
  notes?: string[];
}

export interface RollbackResponse {
  from_tick: number;
  to_tick: number;
  snapshot_tick: number;
  replay_from_tick: number;
  replay_to_tick: number;
  applied_ticks: number;
  command_count: number;
  duration_ms: number;
  trimmed_command_log: number;
  trimmed_event_history: number;
  trimmed_alert_history: number;
  trimmed_snapshots: number;
  digest: ReplayDigest;
  notes?: string[];
}

export interface PlanetPathView { planet_id: string; surface: SurfaceMetadata; reachable: boolean; distance: number; /** 终点是否在玩家已探索范围内（目标可以在未探索区，服务端照常按真实地形寻路）。 */ explored: boolean; path: Position[]; waypoints: Position[] }

/**
 * configure_sorter 的载荷（第 16 轮契约 §2）：只配过滤，不含方向——
 * 分拣器朝向由建造时的 rotation 决定（背面取货、正面放货），服务端忽略方向字段。
 */
export interface SorterFilterConfig { filter_mode?: "allow" | "deny"; filter_items?: string[]; }

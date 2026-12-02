import type {
  Building,
  BuildingCatalogEntry,
  CardinalDirection,
  ConveyorDirection,
  LogisticsBotView,
  LogisticsDroneView,
  PipelineSegmentView,
  PowerLinkView,
  Unit,
} from '@shared/types';

import armyShowcaseFixture from '@/stories/fixtures/army-showcase-scene.json';
import type { Fixture } from '@/stories/fixtures/FixtureStage';

export type TerrainKind = 'buildable' | 'water' | 'rock' | 'lava';
type FixtureResourceNode = NonNullable<Fixture['planet']['resources']>[number];

const BASE_FIXTURE = armyShowcaseFixture as unknown as Fixture;
const CATALOG_BUILDINGS = new Map<string, BuildingCatalogEntry>(
  (BASE_FIXTURE.catalog?.buildings ?? []).map((entry) => [entry.id, entry]),
);

export const FIXTURE_TICK = 72000;
export const FACE_SIZE = 288;
export const PLAYER_ID = 'p1';

const OPPOSITE: Record<CardinalDirection, CardinalDirection> = {
  north: 'south',
  east: 'west',
  south: 'north',
  west: 'east',
};

const DELTA: Record<CardinalDirection, [number, number]> = {
  north: [0, -1],
  east: [1, 0],
  south: [0, 1],
  west: [-1, 0],
};

const DIR_TO_ROTATION: Record<CardinalDirection, '0' | '90' | '180' | '270'> = {
  north: '0',
  east: '90',
  south: '180',
  west: '270',
};

export interface FixtureStats {
  totalBuildings: number;
  facilityBuildings: number;
  belts: number;
  sorters: number;
  cargoItems: number;
  resources: number;
  powerLinks: number;
  pipelines: number;
  drones: number;
  bots: number;
  units: number;
}

export interface BuilderBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BeltOptions {
  tier?: 1 | 2 | 3;
  elevation?: number;
  itemId?: string;
  quantity?: number;
  blockedTicks?: number;
}

export interface MachineOptions {
  rotation?: '0' | '90' | '180' | '270';
  recipeId?: string;
  remainingTicks?: number;
  researchMode?: boolean;
  ownerId?: string;
  hostBuildingId?: string;
  beltPorts?: Record<string, { mode: 'input' | 'output' }>;
}

/**
 * 确定性 3D 工厂视觉夹具构造器：复用 `army-showcase-scene.json` 的权威 `catalog`，
 * 追踪每格地面占用以防止建筑/传送带/分拣器重叠，并确保全部设备处于可验证的权威运行态。
 */
export class FactoryFixtureBuilder {
  readonly bounds: BuilderBounds;
  readonly terrain: TerrainKind[][];
  readonly height: number[][];
  readonly visible: boolean[][];
  readonly explored: boolean[][];
  readonly buildings: Record<string, Building> = {};
  readonly units: Record<string, Unit> = {};
  readonly resources: FixtureResourceNode[] = [];
  readonly powerLinks: PowerLinkView[] = [];
  readonly pipelines: PipelineSegmentView[] = [];
  readonly drones: LogisticsDroneView[] = [];
  readonly bots: LogisticsBotView[] = [];
  readonly mechaOperators: Record<string, string> = {};

  private readonly groundOccupied = new Map<string, string>();
  private readonly elevatedOccupied = new Map<string, string>();
  private nextId = 1;
  private nextResId = 1;
  private nextUnitId = 1;
  private nextDroneId = 1;
  private nextBotId = 1;
  private nextTransferSeq = 1000;

  constructor(bounds: BuilderBounds, terrainFn?: (x: number, y: number) => { kind: TerrainKind; height?: number }) {
    this.bounds = bounds;
    this.terrain = [];
    this.height = [];
    this.visible = [];
    this.explored = [];
    for (let dy = 0; dy < bounds.height; dy++) {
      const tRow: TerrainKind[] = [];
      const hRow: number[] = [];
      const vRow: boolean[] = [];
      const eRow: boolean[] = [];
      for (let dx = 0; dx < bounds.width; dx++) {
        const sample = terrainFn?.(bounds.x + dx, bounds.y + dy);
        tRow.push(sample?.kind ?? 'buildable');
        hRow.push(sample?.height ?? 0);
        vRow.push(true);
        eRow.push(true);
      }
      this.terrain.push(tRow);
      this.height.push(hRow);
      this.visible.push(vRow);
      this.explored.push(eRow);
    }
  }

  private tileKey(x: number, y: number, elevation = 0): string {
    return elevation > 0 ? `${x}:${y}@${elevation}` : `${x}:${y}`;
  }

  private assertFree(x: number, y: number, width: number, height: number, elevation = 0, label = '') {
    const map = elevation > 0 ? this.elevatedOccupied : this.groundOccupied;
    for (let dy = 0; dy < height; dy++) {
      for (let dx = 0; dx < width; dx++) {
        const tx = x + dx;
        const ty = y + dy;
        const k = this.tileKey(tx, ty, elevation);
        const existing = map.get(k);
        if (existing) {
          throw new Error(`Fixture overlap at (${tx},${ty},el=${elevation}) placing ${label}: already occupied by ${existing}`);
        }
        // 建筑/传送带落位处强制为 buildable，防止踩到装饰水/岩石。
        const rx = tx - this.bounds.x;
        const ry = ty - this.bounds.y;
        if (ry >= 0 && ry < this.bounds.height && rx >= 0 && rx < this.bounds.width) {
          this.terrain[ry][rx] = 'buildable';
        }
      }
    }
  }

  private markOccupied(id: string, x: number, y: number, width: number, height: number, elevation = 0) {
    const map = elevation > 0 ? this.elevatedOccupied : this.groundOccupied;
    for (let dy = 0; dy < height; dy++) {
      for (let dx = 0; dx < width; dx++) {
        map.set(this.tileKey(x + dx, y + dy, elevation), id);
      }
    }
  }

  footprintOf(type: string): { width: number; height: number } {
    const entry = CATALOG_BUILDINGS.get(type);
    return {
      width: entry?.footprint?.width ?? 1,
      height: entry?.footprint?.height ?? 1,
    };
  }

  /** 放置功能建筑（自动按目录补全占地、io_ports、storage、runtime.functions 与运行配方）。 */
  addBuilding(type: string, x: number, y: number, opts: MachineOptions = {}): Building {
    const id = `b-${this.nextId++}`;
    const fp = this.footprintOf(type);
    const isRoofMounted = type === 'logistics_distributor' && Boolean(opts.hostBuildingId);
    if (!isRoofMounted && type !== 'foundation') {
      this.assertFree(x, y, fp.width, fp.height, 0, `${type}@${id}`);
      this.markOccupied(id, x, y, fp.width, fp.height, 0);
    }

    const isSmelter = /smelt|furnace/.test(type);
    const isAssembler = /assembling_machine|recomposing_assembler/.test(type);
    const isChemOrRefinery = /chemical_plant|oil_refinery|fractionator|miniature_particle_collider/.test(type);
    const isLab = /matrix_lab|self_evolution_lab/.test(type);
    const isMiner = /mining_machine|oil_extractor|water_pump/.test(type);
    const isGenerator = /wind_turbine|solar_panel|thermal_power_plant|mini_fusion_power_plant|artificial_star|geothermal_power_station/.test(type);
    const isLogisticsStation = /logistics_station/.test(type);
    const isStorage = /depot|storage_tank|supply_station/.test(type);
    const isPowerGrid = /tesla_tower|wireless_power_tower|satellite_substation|accumulator|energy_exchanger/.test(type);
    const isTurret = /turret|cannon|jammer/.test(type);

    const functions: Record<string, unknown> = {};
    if (isSmelter || isAssembler || isChemOrRefinery) {
      functions.production = { throughput: 2, recipe_slots: 1 };
    }
    if (isLab) {
      functions.production = { throughput: 2, recipe_slots: 1 };
      functions.research = { research_per_tick: 2 };
    }
    if (isMiner) {
      functions.collect = { yield_per_tick: 6 };
    }
    if (isGenerator) {
      functions.energy = { output_per_tick: 24, consume_per_tick: 0, buffer: 100 };
    } else {
      functions.energy = { output_per_tick: 0, consume_per_tick: 2, buffer: 0 };
    }
    if (isPowerGrid) {
      functions.power_grid = { range: 12 };
    }
    if (isTurret) {
      functions.combat = { range: 12, damage: 25 };
    }

    const isFuelGenerator = /thermal_power_plant|mini_fusion_power_plant|artificial_star/.test(type);
    const hasStorage = isSmelter || isAssembler || isChemOrRefinery || isLab || isMiner || isLogisticsStation || isStorage || isFuelGenerator;
    const ioPorts = hasStorage
      ? [
        { id: 'in-0', direction: 'input' as const, offset: { x: 0, y: 0 }, capacity: 2 },
        { id: 'out-0', direction: 'output' as const, offset: { x: 0, y: 0 }, capacity: 2 },
      ]
      : undefined;

    const building: Building = {
      id,
      type,
      owner_id: opts.ownerId ?? PLAYER_ID,
      position: { x, y, z: isRoofMounted ? 1 : 0 },
      rotation: opts.rotation ?? '0',
      hp: 200,
      max_hp: 200,
      level: 1,
      vision_range: 4,
      runtime: {
        state: 'running',
        params: {
          energy_consume: isGenerator ? 0 : 2,
          energy_generate: isGenerator ? 24 : 0,
          power_priority: 1,
          capacity: hasStorage ? 48 : 0,
          footprint: fp,
          ...(ioPorts ? { io_ports: ioPorts } : {}),
        },
        functions,
      },
      ...(hasStorage
        ? {
          storage: {
            capacity: 48,
            slots: 6,
            buffer_capacity: 16,
            priority: { input: 2, output: 2 },
          },
        }
        : {}),
    } as unknown as Building;

    if (isSmelter || isAssembler || isChemOrRefinery) {
      building.production = {
        recipe_id: opts.recipeId ?? (isSmelter ? 'iron_ingot' : isAssembler ? 'circuit_board' : 'plastic'),
        remaining_ticks: opts.remainingTicks ?? 24,
        total_ticks: 40,
        mode: 'speed',
      } as Building['production'];
    } else if (isLab) {
      if (opts.researchMode === false && opts.recipeId) {
        building.production = {
          recipe_id: opts.recipeId,
          remaining_ticks: opts.remainingTicks ?? 20,
          total_ticks: 40,
          mode: 'speed',
        } as Building['production'];
      } else {
        // 研究模式：不设 recipe_id，collectActivity 视作 running 研究站产出 process 源。
        building.production = { mode: 'speed' } as Building['production'];
      }
    }

    if (isLogisticsStation) {
      building.logistics_station = {
        belt_ports: opts.beltPorts ?? {
          north: { mode: 'input' },
          south: { mode: 'output' },
          east: { mode: 'output' },
          west: { mode: 'input' },
        },
      } as unknown as Building['logistics_station'];
    }

    if (isRoofMounted && opts.hostBuildingId) {
      building.distributor = {
        host_building_id: opts.hostBuildingId,
        mode: 'supply',
      } as unknown as Building['distributor'];
    }

    if (type === 'fractionator') {
      building.fractionation = {
        input_buffer: [],
        hydrogen_buffer: [],
        deuterium_buffer: 4,
        buffer_capacity: 16,
        throughput: 2,
        input_direction: 'west',
        hydrogen_direction: 'east',
        deuterium_direction: 'north',
        state: 'running',
        attempts: 100,
        converted: 6,
        returned_hydrogen: 94,
        last_process_tick: FIXTURE_TICK - 1,
        last_probability: 0.02,
        last_spray_level: 1,
        rng_state: 42,
      };
    }

    if (type === 'spray_coater') {
      building.spray_coater = {
        input_buffer: [],
        output_buffer: [],
        buffer_capacity: 16,
        throughput: 2,
        input_direction: 'west',
        output_direction: 'east',
        reagent_direction: 'north',
        state: 'running',
        coated_items: 120,
        consumed_proliferator: 4,
        last_spray_tick: FIXTURE_TICK - 1,
        spray_item_id: 'proliferator_mk3',
        spray_units: 60,
      };
    }

    this.buildings[id] = building;
    return building;
  }

  /** 放置单格传送带（支持地面 0 层与高架 1..4 层）。 */
  addBelt(
    x: number,
    y: number,
    input: ConveyorDirection,
    output: ConveyorDirection,
    opts: BeltOptions = {},
  ): Building {
    const tier = opts.tier ?? 1;
    const elevation = opts.elevation ?? 0;
    const id = `b-${this.nextId++}`;
    this.assertFree(x, y, 1, 1, elevation, `belt@${id}`);
    this.markOccupied(id, x, y, 1, 1, elevation);
    const type = `conveyor_belt_mk${tier}`;
    const throughput = tier === 3 ? 5 : tier === 2 ? 2 : 1;
    const buffer = opts.itemId && (opts.quantity ?? 1) > 0
      ? [{ item_id: opts.itemId, quantity: opts.quantity ?? 1 }]
      : [];
    const building: Building = {
      id,
      type,
      owner_id: PLAYER_ID,
      position: { x, y, z: elevation },
      rotation: '0',
      hp: 120,
      max_hp: 120,
      level: 1,
      vision_range: 2,
      runtime: {
        state: 'running',
        params: {
          energy_consume: 0,
          energy_generate: 0,
          power_priority: 0,
          capacity: 0,
          footprint: { width: 1, height: 1 },
        },
        functions: { transport: { throughput, stack_limit: 4 } },
      },
      conveyor: {
        input,
        output,
        buffer,
        max_stack: 4,
        throughput,
        blocked_ticks: opts.blockedTicks ?? 0,
        ...(elevation > 0 ? { elevation } : {}),
      },
    } as unknown as Building;
    this.buildings[id] = building;
    return building;
  }

  /** 铺设一条折线传送带（相邻点为曼哈顿直线段），自动连接弯头与端点方向。 */
  addBeltPath(
    waypoints: { x: number; y: number; elevation?: number }[],
    opts: {
      tier?: 1 | 2 | 3;
      items?: string[];
      quantityAt?: (index: number) => number;
      startInput?: CardinalDirection;
      endOutput?: CardinalDirection;
      skipFirst?: boolean;
      skipLast?: boolean;
    } = {},
  ): Building[] {
    const cells: { x: number; y: number; elevation: number }[] = [];
    for (let i = 0; i < waypoints.length; i++) {
      const curr = waypoints[i];
      if (i === 0) {
        cells.push({ x: curr.x, y: curr.y, elevation: curr.elevation ?? 0 });
        continue;
      }
      const prev = waypoints[i - 1];
      const dx = Math.sign(curr.x - prev.x);
      const dy = Math.sign(curr.y - prev.y);
      if (dx !== 0 && dy !== 0) {
        throw new Error(`Belt path segment must be axis-aligned: (${prev.x},${prev.y}) -> (${curr.x},${curr.y})`);
      }
      let cx = prev.x;
      let cy = prev.y;
      const steps = Math.max(Math.abs(curr.x - prev.x), Math.abs(curr.y - prev.y));
      for (let s = 1; s <= steps; s++) {
        cx += dx;
        cy += dy;
        const elev = s === steps ? (curr.elevation ?? prev.elevation ?? 0) : (prev.elevation ?? 0);
        cells.push({ x: cx, y: cy, elevation: elev });
      }
    }

    const dirBetween = (a: { x: number; y: number }, b: { x: number; y: number }): CardinalDirection => {
      if (b.x > a.x) return 'east';
      if (b.x < a.x) return 'west';
      if (b.y > a.y) return 'south';
      return 'north';
    };

    const created: Building[] = [];
    const items = opts.items ?? [];
    for (let i = 0; i < cells.length; i++) {
      if (i === 0 && opts.skipFirst) continue;
      if (i === cells.length - 1 && opts.skipLast) continue;
      const cell = cells[i];
      const outDir: CardinalDirection = i < cells.length - 1
        ? dirBetween(cell, cells[i + 1])
        : (opts.endOutput ?? (i > 0 ? dirBetween(cells[i - 1], cell) : 'east'));
      const inDir: CardinalDirection = i > 0
        ? dirBetween(cell, cells[i - 1])
        : (opts.startInput ?? OPPOSITE[outDir]);
      const qty = opts.quantityAt ? opts.quantityAt(i) : 2;
      const itemId = items.length > 0 ? items[i % items.length] : undefined;
      created.push(this.addBelt(cell.x, cell.y, inDir, outDir, {
        tier: opts.tier ?? 1,
        elevation: cell.elevation,
        itemId,
        quantity: qty,
      }));
    }
    return created;
  }

  /** 放置四向分流器。 */
  addSplitter(
    x: number,
    y: number,
    inputs: CardinalDirection[],
    outputs: CardinalDirection[],
  ): Building {
    const id = `b-${this.nextId++}`;
    this.assertFree(x, y, 1, 1, 0, `splitter@${id}`);
    this.markOccupied(id, x, y, 1, 1, 0);
    const building: Building = {
      id,
      type: 'splitter',
      owner_id: PLAYER_ID,
      position: { x, y, z: 0 },
      rotation: '0',
      hp: 160,
      max_hp: 160,
      level: 1,
      vision_range: 2,
      runtime: {
        state: 'running',
        params: {
          energy_consume: 0,
          energy_generate: 0,
          power_priority: 0,
          capacity: 0,
          footprint: { width: 1, height: 1 },
        },
        functions: { transport: { throughput: 4, stack_limit: 4 } },
      },
      conveyor: {
        input: inputs[0] ?? 'south',
        output: outputs[0] ?? 'north',
        buffer: [],
        max_stack: 4,
        throughput: 4,
        blocked_ticks: 0,
      },
      splitter: {
        input_directions: inputs,
        output_directions: outputs,
      },
    } as unknown as Building;
    this.buildings[id] = building;
    return building;
  }

  /** 放置自动集装机（inline 传送带型 1×1 建筑）。 */
  addPiler(x: number, y: number, input: CardinalDirection, output: CardinalDirection, itemId?: string): Building {
    const id = `b-${this.nextId++}`;
    this.assertFree(x, y, 1, 1, 0, `piler@${id}`);
    this.markOccupied(id, x, y, 1, 1, 0);
    const building: Building = {
      id,
      type: 'automatic_piler',
      owner_id: PLAYER_ID,
      position: { x, y, z: 0 },
      rotation: DIR_TO_ROTATION[output],
      hp: 160,
      max_hp: 160,
      level: 1,
      vision_range: 2,
      runtime: {
        state: 'running',
        params: {
          energy_consume: 1,
          energy_generate: 0,
          power_priority: 1,
          capacity: 0,
          footprint: { width: 1, height: 1 },
        },
        functions: { transport: { throughput: 4, stack_limit: 4 } },
      },
      conveyor: {
        input,
        output,
        buffer: itemId ? [{ item_id: itemId, quantity: 2 }] : [],
        max_stack: 4,
        throughput: 4,
        blocked_ticks: 0,
      },
    } as unknown as Building;
    this.buildings[id] = building;
    return building;
  }

  /** 放置分拣器（`facing` 为放货方向，取货方向为反方向；自动填近期 last_transfer 以触发摆臂动画）。 */
  addSorter(
    x: number,
    y: number,
    facing: CardinalDirection,
    itemId: string,
    tier: 1 | 2 | 3 | 'pile' = 1,
    range = 3,
  ): Building {
    const id = `b-${this.nextId++}`;
    this.assertFree(x, y, 1, 1, 0, `sorter@${id}`);
    this.markOccupied(id, x, y, 1, 1, 0);
    const type = tier === 'pile' ? 'pile_sorter' : `sorter_mk${tier}`;
    const cycleTicks = tier === 'pile' ? 2 : tier === 3 ? 2 : tier === 2 ? 3 : 6;
    const [dx, dy] = DELTA[facing];
    const building: Building = {
      id,
      type,
      owner_id: PLAYER_ID,
      position: { x, y, z: 0 },
      rotation: DIR_TO_ROTATION[facing],
      hp: 120,
      max_hp: 120,
      level: 1,
      vision_range: 2,
      runtime: {
        state: 'running',
        params: {
          energy_consume: 1,
          energy_generate: 0,
          power_priority: 1,
          capacity: 0,
          footprint: { width: 1, height: 1 },
        },
        functions: {
          sorter: { cycle_ticks: cycleTicks, range },
          energy: { output_per_tick: 0, consume_per_tick: 1, buffer: 0 },
        },
      },
      sorter: {
        cycle_ticks: cycleTicks,
        range,
        next_trip_tick: FIXTURE_TICK + 1,
        filter: { mode: 'allow' },
        last_transfer: {
          tick: FIXTURE_TICK - ((this.nextTransferSeq % 6) + 1),
          sequence: this.nextTransferSeq++,
          source_id: `src-${id}`,
          target_id: `dst-${id}`,
          source_position: { x: x - dx, y: y - dy, z: 0 },
          target_position: { x: x + dx, y: y + dy, z: 0 },
          item_id: itemId,
          quantity: 1,
        },
      },
    } as unknown as Building;
    this.buildings[id] = building;
    return building;
  }

  /** 放置矿脉/油井资源节点。 */
  addResourceCluster(
    kind: string,
    tiles: [number, number][],
    behavior: 'finite' | 'decay' | 'renewable' = 'finite',
  ) {
    const clusterId = `cluster-${kind}-${this.nextResId}`;
    for (const [x, y] of tiles) {
      this.resources.push({
        id: `res-${this.nextResId++}`,
        planet_id: 'planet-1-1',
        kind,
        behavior,
        position: { x, y, z: 0 },
        cluster_id: clusterId,
        max_amount: 400000,
        remaining: 360000,
        base_yield: 8,
        current_yield: 8,
        min_yield: 1,
        regen_per_tick: behavior === 'renewable' ? 2 : 0,
        decay_per_tick: 0,
      } as unknown as FixtureResourceNode);
    }
  }

  /** 添加电力连线（按两栋建筑中心连接）。 */
  addPowerLink(a: Building, b: Building, kind: PowerLinkView['kind'] = 'line') {
    const fpA = this.footprintOf(a.type);
    const fpB = this.footprintOf(b.type);
    const fromPos = {
      x: Math.round(a.position.x + (fpA.width - 1) / 2),
      y: Math.round(a.position.y + (fpA.height - 1) / 2),
      z: 0,
    };
    const toPos = {
      x: Math.round(b.position.x + (fpB.width - 1) / 2),
      y: Math.round(b.position.y + (fpB.height - 1) / 2),
      z: 0,
    };
    const dist = Math.hypot(toPos.x - fromPos.x, toPos.y - fromPos.y);
    this.powerLinks.push({
      from_building_id: a.id,
      to_building_id: b.id,
      kind,
      distance: Number(dist.toFixed(2)),
      from_position: fromPos,
      to_position: toPos,
    });
  }

  /** 添加流体管道连线。 */
  addPipeline(a: Building, b: Building, fluidId = 'crude_oil') {
    this.pipelines.push({
      id: `pipe-${this.pipelines.length + 1}`,
      from_node_id: a.id,
      to_node_id: b.id,
      from_position: { ...a.position },
      to_position: { ...b.position },
      flow_rate: 12,
      pressure: 1,
      capacity: 24,
      current_flow: 10,
      buffer: 8,
      fluid_id: fluidId,
    });
  }

  /** 添加在飞物流运输机（in_flight 状态，按 progress 分布于空中航迹）。 */
  addDrone(from: Building, to: Building, progress: number) {
    const id = `drone-${this.nextDroneId++}`;
    const travelTicks = 100;
    const remainingTicks = Math.max(5, Math.min(95, Math.round((1 - progress) * travelTicks)));
    this.drones.push({
      id,
      owner_id: PLAYER_ID,
      station_id: from.id,
      target_station_id: to.id,
      capacity: 50,
      speed: 8,
      status: 'in_flight',
      position: { ...from.position },
      target_pos: { ...to.position },
      home_pos: { ...from.position },
      travel_ticks: travelTicks,
      remaining_ticks: remainingTicks,
      trip_kind: 'delivery',
    } as LogisticsDroneView);
  }

  /** 添加在飞小型物流配送无人机（logistics_bot）。 */
  addLogisticsBot(distributorId: string, pos: { x: number; y: number }, target: { x: number; y: number }, itemId = 'circuit_board') {
    const id = `bot-${this.nextBotId++}`;
    this.bots.push({
      id,
      owner_id: PLAYER_ID,
      distributor_id: distributorId,
      home_pos: { x: pos.x, y: pos.y, z: 0 },
      position: { x: pos.x, y: pos.y, z: 0 },
      target_pos: { x: target.x, y: target.y, z: 0 },
      target_kind: 'distributor',
      cargo: { [itemId]: 6 },
      capacity: 10,
      speed: 6,
      status: 'in_flight',
      returning: false,
    } as LogisticsBotView);
  }

  /** 放置单位（机甲、士兵、执行者、运输机器人等）。 */
  addUnit(type: string, x: number, y: number, ownerId = PLAYER_ID, operator?: string): Unit {
    const id = `u-${this.nextUnitId++}`;
    const unit: Unit = {
      id,
      type,
      owner_id: ownerId,
      position: { x, y, z: 0 },
      hp: 500,
      max_hp: 500,
      status: 'idle',
    } as unknown as Unit;
    this.units[id] = unit;
    if (operator) this.mechaOperators[id] = operator;
    return unit;
  }

  stats(): FixtureStats {
    const all = Object.values(this.buildings);
    let belts = 0;
    let sorters = 0;
    let cargoItems = 0;
    for (const b of all) {
      if (b.type.startsWith('conveyor_belt_')) belts++;
      else if (b.type.startsWith('sorter_') || b.type === 'pile_sorter') sorters++;
      for (const stack of b.conveyor?.buffer ?? []) {
        cargoItems += Math.max(0, Math.min(4, stack.quantity));
      }
    }
    return {
      totalBuildings: all.length,
      facilityBuildings: all.length - belts - sorters,
      belts,
      sorters,
      cargoItems,
      resources: this.resources.length,
      powerLinks: this.powerLinks.length,
      pipelines: this.pipelines.length,
      drones: this.drones.length,
      bots: this.bots.length,
      units: Object.keys(this.units).length,
    };
  }

  build(): Fixture {
    const basePlanet = BASE_FIXTURE.planet;
    const allBuildings = Object.values(this.buildings);
    const powerNodeIds = allBuildings.map((b) => b.id);
    return {
      meta: {
        tick: FIXTURE_TICK,
        window: { ...this.bounds },
      },
      planet: {
        ...basePlanet,
        planet_id: 'planet-1-1',
        system_id: 'sys-1',
        name: 'Silicon Prime',
        discovered: true,
        kind: 'rocky',
        map_width: FACE_SIZE * 3,
        map_height: FACE_SIZE * 2,
        surface: { topology: 'cube_sphere', face_size: FACE_SIZE },
        tick: FIXTURE_TICK,
        bounds: { ...this.bounds },
        terrain: this.terrain,
        height: this.height,
        visible: this.visible,
        explored: this.explored,
        buildings: this.buildings,
        units: this.units,
        mecha_operators: this.mechaOperators,
        resources: this.resources,
        building_count: allBuildings.length,
        unit_count: Object.keys(this.units).length,
        resource_count: this.resources.length,
      },
      catalog: BASE_FIXTURE.catalog,
      runtime: {
        ...BASE_FIXTURE.runtime,
        planet_id: 'planet-1-1',
        discovered: true,
        available: true,
        active_planet_id: 'planet-1-1',
        tick: FIXTURE_TICK,
        threat_level: 0,
        logistics_drones: this.drones,
        logistics_ships: [],
        logistics_bots: this.bots,
        enemy_forces: [],
      },
      networks: {
        ...BASE_FIXTURE.networks,
        planet_id: 'planet-1-1',
        discovered: true,
        available: true,
        active_planet_id: 'planet-1-1',
        tick: FIXTURE_TICK,
        power_networks: [
          {
            id: 'net-main',
            owner_id: PLAYER_ID,
            supply: 2400,
            demand: 1850,
            allocated: 1850,
            net: 550,
            shortage: false,
            node_ids: powerNodeIds,
          },
        ],
        power_links: this.powerLinks,
        pipeline_segments: this.pipelines,
      },
    } as unknown as Fixture;
  }
}

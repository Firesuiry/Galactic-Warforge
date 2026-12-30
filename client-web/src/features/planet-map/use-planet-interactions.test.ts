import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CatalogView } from '@shared/types';

import { resetStarmapViewStore } from '@/features/starmap/store';
import { subscribeOptimisticMove, type OptimisticMoveEvent } from '@/features/planet-map/optimistic-move';
import { usePlanetInteractions } from '@/features/planet-map/use-planet-interactions';
import type { PlanetRenderView } from '@/features/planet-map/model';
import { resetPlanetViewStore, usePlanetViewStore } from '@/features/planet-map/store';
import { usePlanetCommandStore } from '@/features/planet-commands/store';
import { useNotificationsStore } from '@/features/notifications/store';
import { useSessionStore } from '@/stores/session';
import { renderHook } from '@testing-library/react';

const { mockClient, submitMock } = vi.hoisted(() => ({
  mockClient: {
    cmdBuild: vi.fn(),
    cmdMove: vi.fn(),
    cmdAttack: vi.fn(),
    cmdUnitOrder: vi.fn(),
    cmdSquadOrder: vi.fn(),
    cmdTaskForceDeploy: vi.fn(),
    fetchEventSnapshot: vi.fn(),
  },
  // 透传执行 execute，使命令客户端调用可被断言
  submitMock: vi.fn((input: { execute: () => Promise<unknown> }) => input.execute()),
}));

vi.mock('@/hooks/use-api-client', () => ({
  useApiClient: () => mockClient,
}));

vi.mock('@/features/planet-commands/executor', async (importOriginal) => ({
  // notifyLocalBlock 保留真实实现：本地拦截 toast 的合并/节流行为正是本文件的断言对象。
  ...(await importOriginal<typeof import('@/features/planet-commands/executor')>()),
  // 透传执行 execute，使命令客户端调用可被断言
  submitPlanetCommand: (input: { execute: () => Promise<unknown> }) => submitMock(input),
}));

const catalog: CatalogView = {
  buildings: [
    {
      id: 'wind_turbine',
      name: '风机',
      category: 'power',
      footprint: { width: 1, height: 1 },
      build_cost: { items: [] },
      buildable: true,
      icon_key: 'wind_turbine',
      color: '#39e6d0',
    } as never,
    {
      id: 'mining_machine',
      name: '采矿机',
      category: 'collect',
      footprint: { width: 1, height: 1 },
      build_cost: { items: [] },
      buildable: true,
      requires_resource_node: true,
      icon_key: 'mining_machine',
      color: '#c9a06a',
    } as never,
  ],
};

function makeUnit(id: string, type: string, ownerId: string, x: number, y: number, mecha = false) {
  return {
    id,
    type,
    owner_id: ownerId,
    position: { x, y, z: 0 },
    hp: 100,
    max_hp: 100,
    attack: 5,
    defense: 2,
    attack_range: 1,
    move_range: 4,
    vision_range: 5,
    ...(mecha ? { mecha: { energy: 50, max_energy: 100 } } : {}),
  } as never;
}

function makePlanet(): PlanetRenderView {
  return {
    planet_id: 'planet-1-1',
    name: 'Gaia',
    discovered: true,
    surface: { topology: 'cube_sphere' as const, face_size: 24 / 3 }, map_width: 24,
    map_height: 16,
    tick: 10,
    terrain: Array.from({ length: 16 }, (_, y) => Array.from({ length: 24 }, (_, x) => x < 8 && y < 8 ? 'buildable' : 'unknown')),
    buildings: {},
    units: {
      'u-1': makeUnit('u-1', 'executor', 'p1', 1, 1, true),
      'u-2': makeUnit('u-2', 'soldier', 'p1', 2, 2),
      'u-3': makeUnit('u-3', 'soldier', 'p1', 4, 4),
      'u-9': makeUnit('u-9', 'soldier', 'p2', 3, 3),
      'df-1': makeUnit('df-1', 'dark_fog', 'dark_fog', 6, 6),
    },
    resources: [],
  } as PlanetRenderView;
}

function setup() {
  resetPlanetViewStore();
  resetStarmapViewStore();
  useSessionStore.getState().setSession({
    serverUrl: 'http://localhost:5173',
    playerId: 'p1',
    playerKey: 'key_player_1',
  });
  usePlanetCommandStore.getState().resetForPlanet('planet-1-1');
  mockClient.cmdBuild.mockResolvedValue({ accepted: true, request_id: 'r-1' });
  mockClient.cmdMove.mockResolvedValue({ accepted: true, request_id: 'r-2' });
  mockClient.cmdAttack.mockResolvedValue({ accepted: true, request_id: 'r-3' });
  mockClient.cmdUnitOrder.mockResolvedValue({ accepted: true, request_id: 'r-4' });
  mockClient.cmdSquadOrder.mockResolvedValue({ accepted: true, request_id: 'r-5' });
  mockClient.fetchEventSnapshot.mockResolvedValue({ events: [] });

  const planet = makePlanet();
  const { result } = renderHook(() => usePlanetInteractions({
    catalog,
    planet,
    runtime: { planet_id: 'planet-1-1', enemy_forces: [] } as never,
  }));
  return { planet, interactions: result.current };
}

describe('usePlanetInteractions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('squad_order 模式：点地下达军团指令并退出模式', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setInteractionMode({ kind: 'squad_order', squadId: 'sq-1', order: 'attack' });

    interactions.interactTile({ x: 5, y: 6 });

    expect(mockClient.cmdSquadOrder).toHaveBeenCalledWith('sq-1', 'attack', { x: 5, y: 6, z: 0 }, 'planet-1-1');
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');
  });

  it('build 模式：可建位置直接下达建造命令', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });

    interactions.interactTile({ x: 4, y: 4 });

    expect(mockClient.cmdBuild).toHaveBeenCalledWith(
      { x: 4, y: 4, z: 0 },
      'wind_turbine',
      { direction: 'auto', rotation: 0, autoApproach: true, planetId: 'planet-1-1' },
    );
    expect(submitMock).toHaveBeenCalled();
    // 建造模式保持，便于连续放置
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('build');
  });

  it('build 模式：被占用位置本地拦截并写 journal', () => {
    const { interactions, planet } = setup();
    planet.buildings = {
      'b-1': {
        id: 'b-1',
        type: 'tesla_tower',
        owner_id: 'p1',
        position: { x: 4, y: 4, z: 0 },
        hp: 100,
        max_hp: 100,
        level: 1,
        vision_range: 3,
        runtime: {},
      } as never,
    };
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });

    interactions.interactTile({ x: 4, y: 4 });

    expect(mockClient.cmdBuild).not.toHaveBeenCalled();
    const journal = usePlanetCommandStore.getState().journal;
    expect(journal[0]?.status).toBe('failed');
    expect(journal[0]?.authoritativeCode).toBe('LOCAL_PREFLIGHT');
    // 占位文案与服务端 tileOccupiedMessage 同口径（试玩 1011 E）。
    expect(journal[0]?.authoritativeMessage).toBe('无法建造：该格已有你的建筑：电力感应塔');
  });

  it('本地预检拦截也弹全局 danger toast：抽屉关闭时玩家仍看得到（试玩 1014 层 01 P1）', () => {
    const { interactions, planet } = setup();
    planet.buildings = {
      'b-1': {
        id: 'b-1',
        type: 'tesla_tower',
        owner_id: 'p1',
        position: { x: 4, y: 4, z: 0 },
        hp: 100,
        max_hp: 100,
        level: 1,
        vision_range: 3,
        runtime: {},
      } as never,
    };
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });

    interactions.interactTile({ x: 4, y: 4 });

    const toasts = useNotificationsStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toMatchObject({
      kind: 'danger',
      title: '建造失败',
      body: '无法建造：该格已有你的建筑：电力感应塔',
    });
  });

  it('本地预检拦截：同原因连续点按合并计数，不刷屏（试玩 1014 层 01 P1）', () => {
    const { interactions, planet } = setup();
    planet.terrain![12][12] = 'water';
    // 建造模式连续点同一片不可建地形（建造模式保持，可连点）
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });

    interactions.interactTile({ x: 12, y: 12 });
    interactions.interactTile({ x: 12, y: 12 });
    interactions.interactTile({ x: 12, y: 12 });

    const toasts = useNotificationsStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.count).toBe(3);
    expect(toasts[0]?.body).toBe('无法建造：地形不可建造');
  });

  it('未探索区不本地拦截时也不弹 toast（命令照常下发，以服务端回执为准）', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });

    interactions.interactTile({ x: 12, y: 12 });

    expect(useNotificationsStore.getState().toasts).toHaveLength(0);
  });

  it('回归（试玩 1014 层 04 P2）：缺料时点建造卡同样给全局 toast，不再「点了没反应」', () => {
    const planet = makePlanet();
    resetPlanetViewStore();
    resetStarmapViewStore();
    useSessionStore.getState().setSession({
      serverUrl: 'http://localhost:5173',
      playerId: 'p1',
      playerKey: 'key_player_1',
    });
    usePlanetCommandStore.getState().resetForPlanet('planet-1-1');
    mockClient.cmdBuild.mockResolvedValue({ accepted: true, request_id: 'r-1' });
    // 电弧熔炉造价要实物（磁线圈 1）：背包空时本地预检必须拦下并报「缺少 磁线圈 1」
    // ——试玩 1014 层 04 的 (21,46) 首点无反馈就是这条路径（截图底部短缺行同时变红）。
    const costCatalog = {
      ...catalog,
      items: [{ id: 'magnetic_coil', name: '磁线圈', category: 'component' }],
      buildings: [
        ...(catalog.buildings ?? []),
        {
          id: 'arc_smelter',
          name: '电弧熔炉',
          category: 'production',
          footprint: { width: 1, height: 1 },
          build_cost: {
            items: [{ item_id: 'magnetic_coil', quantity: 1 }],
          },
          buildable: true,
          icon_key: 'arc_smelter',
          color: '#e07b4a',
        } as never,
      ],
    } as never;
    const { result } = renderHook(() => usePlanetInteractions({
      catalog: costCatalog,
      planet,
      inventory: {},
      runtime: { planet_id: 'planet-1-1', enemy_forces: [] } as never,
    }));
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'arc_smelter',
      direction: 'auto',
    });

    result.current.interactTile({ x: 4, y: 4 });

    expect(mockClient.cmdBuild).not.toHaveBeenCalled();
    const journal = usePlanetCommandStore.getState().journal;
    expect(journal[0]?.authoritativeCode).toBe('LOCAL_PREFLIGHT');
    expect(journal[0]?.authoritativeMessage).toContain('缺少 磁线圈 1');
    const toasts = useNotificationsStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.kind).toBe('danger');
    expect(toasts[0]?.body).toContain('缺少 磁线圈 1');
  });

  it('build 模式：未探索区（地形 unknown）不本地拦截，命令照常下发（试玩 1009 F）', () => {
    const { interactions } = setup();
    // (12, 12) 在 makePlanet 里是 unknown（客户端没有该格地形数据）。
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });

    interactions.interactTile({ x: 12, y: 12 });

    expect(mockClient.cmdBuild).toHaveBeenCalledWith(
      { x: 12, y: 12, z: 0 },
      'wind_turbine',
      { direction: 'auto', rotation: 0, autoApproach: true, planetId: 'planet-1-1' },
    );
    const journal = usePlanetCommandStore.getState().journal;
    expect(journal.some((entry) => entry.authoritativeCode === 'LOCAL_PREFLIGHT')).toBe(false);
  });

  it('build 模式：确知地形不可建（水）仍本地拦截且原因正确', () => {
    const { interactions, planet } = setup();
    planet.terrain![12][12] = 'water';
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });

    interactions.interactTile({ x: 12, y: 12 });

    expect(mockClient.cmdBuild).not.toHaveBeenCalled();
    const journal = usePlanetCommandStore.getState().journal;
    expect(journal[0]?.authoritativeCode).toBe('LOCAL_PREFLIGHT');
    expect(journal[0]?.authoritativeMessage).toContain('地形不可建造');
  });

  it('move 模式：对多选集合下达批量移动并退出模式', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-1', 'u-2', 'u-3']);
    usePlanetViewStore.getState().setInteractionMode({ kind: 'move' });

    interactions.interactTile({ x: 5, y: 5 });

    // 批量：选择器为 id 数组（服务端走 target.entity_ids）
    expect(mockClient.cmdMove).toHaveBeenCalledWith(['u-1', 'u-2', 'u-3'], { x: 5, y: 5, z: 0 });
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');
  });

  it('move 模式：无选中己方单位时本地拦截', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setInteractionMode({ kind: 'move' });

    interactions.interactTile({ x: 5, y: 5 });

    expect(mockClient.cmdMove).not.toHaveBeenCalled();
    expect(usePlanetCommandStore.getState().journal[0]?.authoritativeMessage).toContain('没有选中');
  });

  it('attack 模式：点击敌方单位对多选集合下达批量攻击', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2', 'u-3']);
    usePlanetViewStore.getState().setInteractionMode({ kind: 'attack' });

    interactions.interactTile({ x: 3, y: 3 });

    expect(mockClient.cmdAttack).toHaveBeenCalledWith(['u-2', 'u-3'], 'u-9');
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');
  });

  it('attack 模式：点击空地本地拦截', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2']);
    usePlanetViewStore.getState().setInteractionMode({ kind: 'attack' });

    interactions.interactTile({ x: 7, y: 7 });

    expect(mockClient.cmdAttack).not.toHaveBeenCalled();
    expect(usePlanetCommandStore.getState().journal[0]?.authoritativeMessage).toContain('没有可攻击目标');
  });

  it('unit_order attack_move：过滤执行体后对士兵下达攻击移动', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-1', 'u-2', 'u-3']);
    usePlanetViewStore.getState().setInteractionMode({ kind: 'unit_order', order: 'attack_move' });

    interactions.interactTile({ x: 8, y: 8 });

    // u-1 是执行体（mecha），不受理 unit_order，选择器只剩士兵
    expect(mockClient.cmdUnitOrder).toHaveBeenCalledWith(['u-2', 'u-3'], 'attack_move', { position: { x: 8, y: 8, z: 0 } });
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');
  });

  it('unit_order guard：点击目标实体下达守卫', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2', 'u-3']);
    usePlanetViewStore.getState().setInteractionMode({ kind: 'unit_order', order: 'guard' });

    interactions.interactTile({ x: 1, y: 1 });

    expect(mockClient.cmdUnitOrder).toHaveBeenCalledWith(['u-2', 'u-3'], 'guard', { targetEntityId: 'u-1' });
  });

  it('unit_order：只有执行体可选时本地拦截', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-1']);
    usePlanetViewStore.getState().setInteractionMode({ kind: 'unit_order', order: 'attack_move' });

    interactions.interactTile({ x: 8, y: 8 });

    expect(mockClient.cmdUnitOrder).not.toHaveBeenCalled();
    expect(usePlanetCommandStore.getState().journal[0]?.authoritativeMessage).toContain('执行体');
  });

  it('右键情境指令：点地下达批量移动', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2', 'u-3']);

    const handled = interactions.contextTile({ x: 7, y: 7 });

    expect(handled).toBe(true);
    expect(mockClient.cmdMove).toHaveBeenCalledWith(['u-2', 'u-3'], { x: 7, y: 7, z: 0 });
  });

  it('右键情境指令：点敌下达批量攻击（含黑雾单位）', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2', 'u-3']);

    const handled = interactions.contextTile({ x: 6, y: 6 });

    expect(handled).toBe(true);
    expect(mockClient.cmdAttack).toHaveBeenCalledWith(['u-2', 'u-3'], 'df-1');
  });

  it('右键情境指令：无选中时不动作', () => {
    const { interactions } = setup();

    const handled = interactions.contextTile({ x: 7, y: 7 });

    expect(handled).toBe(false);
    expect(mockClient.cmdMove).not.toHaveBeenCalled();
  });

  it('右键情境指令：选中单位掉出相机窗口时回退跨窗口缓存并照常下达（试玩 1010 E）', () => {
    const { planet } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2']);
    // 镜头推到远处：/scene 只返回窗口内实体，u-2 不在响应里。
    delete (planet.units as Record<string, unknown>)['u-2'];
    const knownOwnUnits = new Map([['u-2', makeUnit('u-2', 'soldier', 'p1', 2, 2)]]);
    const { result } = renderHook(() => usePlanetInteractions({
      catalog,
      planet,
      runtime: { planet_id: 'planet-1-1', enemy_forces: [] } as never,
      knownOwnUnits,
    }));

    const handled = result.current.contextTile({ x: 7, y: 7 });

    expect(handled).toBe(true);
    expect(mockClient.cmdMove).toHaveBeenCalledWith(['u-2'], { x: 7, y: 7, z: 0 });
  });

  it('orderNow：S/H 立即指令对非执行体选择器下达 stop/hold', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-1', 'u-2']);

    interactions.orderNow('stop');
    expect(mockClient.cmdUnitOrder).toHaveBeenCalledWith(['u-2'], 'stop', {});

    interactions.orderNow('hold');
    expect(mockClient.cmdUnitOrder).toHaveBeenCalledWith(['u-2'], 'hold', {});
  });

  it('C4 小队右键部署：按所属任务群下达 task_force_deploy 到目标坐标', () => {
    resetPlanetViewStore();
    useSessionStore.getState().setSession({ serverUrl: 'http://localhost:5173', playerId: 'p1', playerKey: 'key_player_1' });
    usePlanetCommandStore.getState().resetForPlanet('planet-1-1');
    const planet = makePlanet();
    const taskForces = [{
      id: 'tf-1',
      stance: 'hold',
      members: [{ kind: 'squad' as const, entity_id: 'sq-1' }],
      command_capacity: { total: 10, used: 1 },
      supply_status: { current: {}, capacity: {}, condition: 'healthy' as const },
    }] as never;
    mockClient.cmdTaskForceDeploy.mockResolvedValue({ accepted: true, request_id: 'r-tf' });
    const onDeployed = vi.fn();
    const { result } = renderHook(() => usePlanetInteractions({
      catalog,
      planet,
      runtime: { planet_id: 'planet-1-1', enemy_forces: [] } as never,
      taskForces,
      onTaskForceDeployed: onDeployed,
    }));
    usePlanetViewStore.getState().setSelectedSquads(['sq-1']);

    const handled = result.current.contextTile({ x: 9, y: 8 });

    expect(handled).toBe(true);
    expect(mockClient.cmdTaskForceDeploy).toHaveBeenCalledWith('tf-1', {
      planetId: 'planet-1-1',
      position: { x: 9, y: 8, z: 0 },
    });
    expect(mockClient.cmdMove).not.toHaveBeenCalled();
  });

  it('C4 小队右键部署：未编组小队本地拦截并提示', () => {
    resetPlanetViewStore();
    useSessionStore.getState().setSession({ serverUrl: 'http://localhost:5173', playerId: 'p1', playerKey: 'key_player_1' });
    usePlanetCommandStore.getState().resetForPlanet('planet-1-1');
    const planet = makePlanet();
    const { result } = renderHook(() => usePlanetInteractions({
      catalog,
      planet,
      runtime: { planet_id: 'planet-1-1', enemy_forces: [] } as never,
      taskForces: [],
    }));
    usePlanetViewStore.getState().setSelectedSquads(['sq-free']);

    const handled = result.current.contextTile({ x: 9, y: 8 });

    expect(handled).toBe(true);
    expect(mockClient.cmdTaskForceDeploy).not.toHaveBeenCalled();
    expect(usePlanetCommandStore.getState().journal[0]?.authoritativeMessage).toContain('未编入任务群');
  });
});

describe('usePlanetInteractions 多层传送带（第 19 轮 §3.5）', () => {
  it('拖拽逐格下单：placement 里的 direction/elevation 覆盖建造模式值并随 build 命令下发', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'conveyor_belt_mk1',
      direction: 'east',
      elevation: 3,
    });

    interactions.interactTile({ x: 4, y: 4 }, { direction: 'north', elevation: 1 });

    expect(mockClient.cmdBuild).toHaveBeenCalledWith(
      { x: 4, y: 4, z: 0 },
      'conveyor_belt_mk1',
      { direction: 'north', rotation: 0, autoApproach: true, planetId: 'planet-1-1', elevation: 1 },
    );
  });

  it('地面层 elevation 0 不下发 elevation 字段（保持旧 payload 形状）', () => {
    const { interactions } = setup();
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'conveyor_belt_mk1',
      direction: 'east',
    });

    interactions.interactTile({ x: 4, y: 4 }, { direction: 'east', elevation: 0 });

    expect(mockClient.cmdBuild).toHaveBeenCalledWith(
      { x: 4, y: 4, z: 0 },
      'conveyor_belt_mk1',
      { direction: 'east', rotation: 0, autoApproach: true, planetId: 'planet-1-1' },
    );
  });

  it('高架带压在地面带/分拣器上不本地拦截；同层同格带子仍拦截', () => {
    const { interactions, planet } = setup();
    planet.buildings = {
      'belt-ground': {
        id: 'belt-ground',
        type: 'conveyor_belt_mk1',
        owner_id: 'p1',
        position: { x: 4, y: 4, z: 0 },
        hp: 100,
        max_hp: 100,
        level: 1,
        vision_range: 0,
        runtime: { params: { footprint: { width: 1, height: 1 } } },
        conveyor: { input: 'west', output: 'east', elevation: 0 },
      } as never,
      'belt-high': {
        id: 'belt-high',
        type: 'conveyor_belt_mk1',
        owner_id: 'p1',
        position: { x: 5, y: 4, z: 0 },
        hp: 100,
        max_hp: 100,
        level: 1,
        vision_range: 0,
        runtime: { params: { footprint: { width: 1, height: 1 } } },
        conveyor: { input: 'west', output: 'east', elevation: 2 },
      } as never,
    };
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'conveyor_belt_mk1', direction: 'east' });

    // 压在地面带（0 层）上方 1 层：允许
    interactions.interactTile({ x: 4, y: 4 }, { direction: 'east', elevation: 1 });
    expect(mockClient.cmdBuild).toHaveBeenCalledWith(
      { x: 4, y: 4, z: 0 },
      'conveyor_belt_mk1',
      { direction: 'east', rotation: 0, autoApproach: true, planetId: 'planet-1-1', elevation: 1 },
    );

    // 同层同格（2 层已有带子）再放 2 层：本地拦截
    mockClient.cmdBuild.mockClear();
    interactions.interactTile({ x: 5, y: 4 }, { direction: 'east', elevation: 2 });
    expect(mockClient.cmdBuild).not.toHaveBeenCalled();
    expect(usePlanetCommandStore.getState().journal[0]?.authoritativeMessage).toContain('无法建造');
  });

  it('地面放非 LowLogistics 建筑时，该格有高架带则本地拦截（上方有高架传送带）', () => {
    const { interactions, planet } = setup();
    planet.buildings = {
      'belt-high': {
        id: 'belt-high',
        type: 'conveyor_belt_mk1',
        owner_id: 'p1',
        position: { x: 4, y: 4, z: 0 },
        hp: 100,
        max_hp: 100,
        level: 1,
        vision_range: 0,
        runtime: { params: { footprint: { width: 1, height: 1 } } },
        conveyor: { input: 'west', output: 'east', elevation: 1 },
      } as never,
    };
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'wind_turbine', direction: 'auto' });

    interactions.interactTile({ x: 4, y: 4 });

    expect(mockClient.cmdBuild).not.toHaveBeenCalled();
    expect(usePlanetCommandStore.getState().journal[0]?.authoritativeMessage).toContain('上方有高架传送带');
  });
});

describe('usePlanetInteractions AAA/DSP 触感、乐观层与批量命令', () => {
  it('buildBatch 单次 sendCommands 批量下发并立即写入乐观建造队列与浮字反馈', async () => {
    const { useOptimisticActionsStore } = await import('@/features/planet-map/optimistic-actions');
    const { useFloatingFeedbackStore } = await import('@/features/planet-map/FloatingBuildFeedback');
    useOptimisticActionsStore.getState().clear();
    useFloatingFeedbackStore.getState().clear();

    const sendCommands = vi.fn().mockResolvedValue({
      accepted: true,
      request_id: 'batch-1',
      results: [
        { command_index: 0, status: 'accepted', code: 'OK', message: '' },
        { command_index: 1, status: 'accepted', code: 'OK', message: '' },
      ],
    });
    (mockClient as Record<string, unknown>).sendCommands = sendCommands;

    resetPlanetViewStore();
    useSessionStore.getState().setSession({ serverUrl: 'http://localhost:5173', playerId: 'p1', playerKey: 'key_player_1' });
    usePlanetCommandStore.getState().resetForPlanet('planet-1-1');
    const planet = makePlanet();
    const { result } = renderHook(() => usePlanetInteractions({
      catalog,
      planet,
      runtime: { planet_id: 'planet-1-1', enemy_forces: [] } as never,
      projectTileToScreen: () => ({ x: 120, y: 180, visible: true }),
    }));

    result.current.buildBatch?.([
      { tile: { x: 2, y: 2 }, buildingType: 'wind_turbine', rotation: 90 },
      { tile: { x: 3, y: 2 }, buildingType: 'wind_turbine', rotation: 90 },
    ]);

    expect(sendCommands).toHaveBeenCalledTimes(1);
    expect(sendCommands.mock.calls[0][0]).toHaveLength(2);
    expect(useOptimisticActionsStore.getState().optimisticBuilds).toHaveLength(2);
    expect(useFloatingFeedbackStore.getState().items.at(-1)?.text).toContain('+2');
    delete (mockClient as Record<string, unknown>).sendCommands;
  });

  it('demolishBatch 立即乐观隐藏己方建筑并单次批量下发 demolish', async () => {
    const { isOptimisticallyDemolished, useOptimisticActionsStore } = await import('@/features/planet-map/optimistic-actions');
    useOptimisticActionsStore.getState().clear();
    const sendCommands = vi.fn().mockResolvedValue({
      accepted: true,
      request_id: 'dem-1',
      results: [
        { command_index: 0, status: 'accepted', code: 'OK', message: '' },
        { command_index: 1, status: 'accepted', code: 'OK', message: '' },
      ],
    });
    (mockClient as Record<string, unknown>).sendCommands = sendCommands;

    const { planet } = setup();
    planet.buildings = {
      'b-1': { id: 'b-1', type: 'wind_turbine', owner_id: 'p1', position: { x: 2, y: 2, z: 0 }, hp: 100, max_hp: 100, level: 1, vision_range: 3, runtime: {} } as never,
      'b-2': { id: 'b-2', type: 'wind_turbine', owner_id: 'p1', position: { x: 3, y: 2, z: 0 }, hp: 100, max_hp: 100, level: 1, vision_range: 3, runtime: {} } as never,
      'b-enemy': { id: 'b-enemy', type: 'wind_turbine', owner_id: 'p2', position: { x: 4, y: 2, z: 0 }, hp: 100, max_hp: 100, level: 1, vision_range: 3, runtime: {} } as never,
    };
    const { result } = renderHook(() => usePlanetInteractions({ catalog, planet, runtime: { planet_id: 'planet-1-1', enemy_forces: [] } as never }));

    const count = result.current.demolishBatch?.(['b-1', 'b-2', 'b-enemy']);
    expect(count).toBe(2);
    expect(sendCommands).toHaveBeenCalledTimes(1);
    expect(isOptimisticallyDemolished('b-1', useOptimisticActionsStore.getState().optimisticDemolishes)).toBe(true);
    expect(isOptimisticallyDemolished('b-enemy', useOptimisticActionsStore.getState().optimisticDemolishes)).toBe(false);
    delete (mockClient as Record<string, unknown>).sendCommands;
  });

  it('pipetteAtTile 吸取建筑类型、旋转角度与配方并切入建造模式', async () => {
    const { sfx } = await import('@/engine/audio');
    const spy = vi.spyOn(sfx, 'pipette');
    const { planet } = setup();
    planet.buildings = {
      'b-1': {
        id: 'b-1',
        type: 'wind_turbine',
        owner_id: 'p1',
        position: { x: 4, y: 4, z: 0 },
        rotation: 180,
        hp: 100,
        max_hp: 100,
        level: 1,
        vision_range: 3,
        runtime: {},
        production: { recipe_id: 'iron_ingot' },
      } as never,
    };
    const { result } = renderHook(() => usePlanetInteractions({ catalog, planet, runtime: { planet_id: 'planet-1-1', enemy_forces: [] } as never }));

    expect(result.current.pipetteAtTile?.({ x: 4, y: 4 })).toBe(true);
    expect(usePlanetViewStore.getState().interactionMode).toMatchObject({
      kind: 'build',
      buildingType: 'wind_turbine',
      rotation: 180,
      recipeId: 'iron_ingot',
    });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('右键移动/攻击触发 RTS 指令音效并开启 silentOk 防止双响', async () => {
    const { sfx } = await import('@/engine/audio');
    const moveSpy = vi.spyOn(sfx, 'orderMove');
    const attackSpy = vi.spyOn(sfx, 'orderAttack');
    const { interactions } = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2']);

    interactions.contextTile({ x: 5, y: 5 });
    expect(moveSpy).toHaveBeenCalledTimes(1);
    expect(submitMock).toHaveBeenLastCalledWith(expect.objectContaining({ silentOk: true }));

    interactions.contextTile({ x: 3, y: 3 });
    expect(attackSpy).toHaveBeenCalledTimes(1);
    moveSpy.mockRestore();
    attackSpy.mockRestore();
  });

  it('下达 move 瞬间发出乐观预测事件；HTTP 拒绝或报错时立刻取消预测', async () => {
    const events: OptimisticMoveEvent[] = [];
    const unsub = subscribeOptimisticMove((ev) => events.push(ev));
    try {
      const { interactions } = setup();
      usePlanetViewStore.getState().setSelectedUnits(['u-1']);
      mockClient.cmdMove.mockResolvedValueOnce({ accepted: false, request_id: 'r-rej', results: [] });

      interactions.contextTile({ x: 6, y: 7 });

      // 同步立即发出预测事件（不等 HTTP 返回）
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: 'predict',
        planetId: 'planet-1-1',
        unitIds: ['u-1'],
        target: { x: 6, y: 7 },
      });
      const commandId = events[0].commandId;

      // 等异步拒绝回执落地后，立即发出 cancel
      await Promise.resolve();
      await Promise.resolve();
      expect(events).toHaveLength(2);
      expect(events[1]).toEqual({ type: 'cancel', commandId, unitIds: ['u-1'] });
    } finally {
      unsub();
    }
  });
});

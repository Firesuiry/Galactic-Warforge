import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';

import type { PlanetRuntimeView } from '@shared/types';

import { BuildPlacementHint } from '@/features/planet-map/BuildPlacementHint';
import type { PlanetRenderView } from '@/features/planet-map/model';
import { resetPlanetViewStore, usePlanetViewStore } from '@/features/planet-map/store';

/** 极简行星：全部地形可建、无建筑，只有一格资源。 */
function makePlanet(): PlanetRenderView {
  return {
    planet_id: 'planet-1-1',
    discovered: true,
    surface: { topology: 'cube_sphere', face_size: 8 },
    map_width: 24,
    map_height: 16,
    tick: 10,
    terrain: Array.from({ length: 16 }, () => Array.from({ length: 24 }, () => 'buildable')),
    buildings: {},
    units: {},
    resources: [],
  } as PlanetRenderView;
}

function makeRuntime(tasks: PlanetRuntimeView['construction_tasks']): PlanetRuntimeView {
  return { planet_id: 'planet-1-1', tick: 10, construction_tasks: tasks } as PlanetRuntimeView;
}

/** 让提示定位到指定格（组件依赖 hoveredTile + pointermove 的位置）。 */
function pointAt(tile: { x: number; y: number }) {
  act(() => {
    usePlanetViewStore.getState().setHoveredTile(tile);
    fireEvent.pointerMove(window, { clientX: 120, clientY: 90 });
  });
}

describe('BuildPlacementHint 同格施工任务提示（试玩 1010 G / 1011 E）', () => {
  beforeEach(() => {
    resetPlanetViewStore();
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });
  });

  it('同一格已有自己的施工任务时，文案与服务端 constructionReservationMessage 同口径', () => {
    render(
      <BuildPlacementHint
        planet={makePlanet()}
        playerId="p1"
        runtime={makeRuntime([{
          id: 'ct-1',
          player_id: 'p1',
          building_type: 'wind_turbine',
          position: { x: 5, y: 6, z: 0 },
          state: 'pending',
          enqueue_tick: 1,
        } as never])}
      />,
    );
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByRole('status');
    expect(hint).toHaveTextContent('该格已有你的施工任务：风力涡轮机（排队中）');
    expect(hint).not.toHaveTextContent('已被建筑占用');
    // 进行中 → 建造中
    expect(hint).not.toHaveTextContent('建造中');
  });

  it('别人的施工任务同样按服务端口径提示', () => {
    render(
      <BuildPlacementHint
        planet={makePlanet()}
        playerId="p1"
        runtime={makeRuntime([{
          id: 'ct-2',
          player_id: 'p2',
          building_type: 'wind_turbine',
          position: { x: 5, y: 6, z: 0 },
          state: 'in_progress',
          enqueue_tick: 1,
        } as never])}
      />,
    );
    pointAt({ x: 5, y: 6 });

    expect(screen.getByRole('status')).toHaveTextContent('该格已有其他玩家的施工任务：风力涡轮机（建造中）');
  });

  it('已取消/已完成的施工任务不提示', () => {
    render(
      <BuildPlacementHint
        planet={makePlanet()}
        playerId="p1"
        runtime={makeRuntime([{
          id: 'ct-3',
          player_id: 'p1',
          building_type: 'wind_turbine',
          position: { x: 5, y: 6, z: 0 },
          state: 'cancelled',
          enqueue_tick: 1,
        } as never])}
      />,
    );
    pointAt({ x: 5, y: 6 });

    expect(screen.queryByRole('status')).toBeNull();
  });
});

describe('BuildPlacementHint 未探索区不本地拦截（试玩 1009 F）', () => {
  beforeEach(() => {
    resetPlanetViewStore();
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });
  });

  it('地形未知的格子只给中性提示，不说「无法建造」', () => {
    const planet = makePlanet();
    planet.terrain![6][5] = 'unknown';
    render(<BuildPlacementHint planet={planet} playerId="p1" />);
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByRole('status');
    expect(hint).toHaveTextContent('未探索区域');
    expect(hint).not.toHaveTextContent('无法建造');
  });
});

describe('BuildPlacementHint 采集建筑「将开采哪一种矿」（第 16 轮契约 §5.1）', () => {
  const catalog = {
    buildings: [
      { id: 'mining_machine', name: '采矿机', buildable: true, requires_resource_node: true, coverage_radius: 1, footprint: { width: 3, height: 3 }, build_cost: { items: [{ item_id: 'iron_ore', quantity: 2 }] } },
    ],
    items: [
      { id: 'iron_ore', name: '铁矿' },
      { id: 'copper_ore', name: '铜矿' },
    ],
  } as never;

  /** 3×3 矿机锚点 (5,6)：覆盖框 4..8 × 5..9。 */
  function planetWith(resources: Array<{ kind: string; x: number; y: number }>) {
    const planet = makePlanet();
    planet.resources = resources.map((resource, index) => ({
      id: `res-${index}`,
      planet_id: 'planet-1-1',
      kind: resource.kind,
      behavior: 'finite',
      position: { x: resource.x, y: resource.y, z: 0 },
      remaining: 100,
    })) as never;
    return planet;
  }

  beforeEach(() => {
    resetPlanetViewStore();
    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'mining_machine',
      direction: 'auto',
    });
  });

  it('只有一种矿：绿字「将开采：铁矿」，不带警示', () => {
    render(
      <BuildPlacementHint
        catalog={catalog}
        planet={planetWith([{ kind: 'iron_ore', x: 6, y: 7 }, { kind: 'iron_ore', x: 7, y: 7 }])}
        playerId="p1"
      />,
    );
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByTestId('build-mining-hint');
    expect(hint).toHaveTextContent('将开采：铁矿');
    expect(hint).not.toHaveTextContent('不会开采');
    expect(hint.className).not.toContain('mining-mixed');
  });

  it('覆盖内混了别的矿种：警示色 + 列出不会开采的矿种与格数', () => {
    render(
      <BuildPlacementHint
        catalog={catalog}
        planet={planetWith([
          { kind: 'iron_ore', x: 5, y: 6 },
          { kind: 'copper_ore', x: 6, y: 6 }, { kind: 'copper_ore', x: 7, y: 6 }, { kind: 'copper_ore', x: 8, y: 6 },
        ])}
        playerId="p1"
      />,
    );
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByTestId('build-mining-hint');
    expect(hint).toHaveTextContent('将开采：铜矿（覆盖内还有：铁矿×1，不会开采）');
    expect(hint.className).toContain('build-placement-hint--mining-mixed');
  });

  it('覆盖框里没有矿（预检拦截）时不显示「将开采」，仍报本地原因', () => {
    render(<BuildPlacementHint catalog={catalog} planet={planetWith([])} playerId="p1" />);
    pointAt({ x: 5, y: 6 });

    expect(screen.queryByTestId('build-mining-hint')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('无法建造：需要建在资源点上');
  });

  it('缺料时两行都给：「无法建造：缺少…」与「将开采：铁矿」不互相顶掉（试玩 1016 摩擦 2）', () => {
    render(
      <BuildPlacementHint
        catalog={catalog}
        inventory={{}}
        planet={planetWith([{ kind: 'iron_ore', x: 6, y: 7 }])}
        playerId="p1"
      />,
    );
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByRole('status');
    // 缺料仍是第一行（主原因）
    expect(hint).toHaveTextContent('无法建造：缺少');
    // 开采预览同时在场，玩家能先看落点会采什么矿再决定补料/换位
    const mining = screen.getByTestId('build-mining-hint');
    expect(mining).toHaveTextContent('将开采：铁矿');
    expect(hint).toContainElement(mining);
    // 两行布局走 modifier：单行提示仍保持 nowrap 的旧行为
    expect(hint.className).toContain('build-placement-hint--stacked');
  });

  it('缺料 + 混矿：开采行带混矿警示（不会开采的矿种仍列出）', () => {
    render(
      <BuildPlacementHint
        catalog={catalog}
        inventory={{}}
        planet={planetWith([
          { kind: 'iron_ore', x: 5, y: 6 },
          { kind: 'copper_ore', x: 6, y: 6 }, { kind: 'copper_ore', x: 7, y: 6 },
        ])}
        playerId="p1"
      />,
    );
    pointAt({ x: 5, y: 6 });
    const mining = screen.getByTestId('build-mining-hint');
    expect(mining).toHaveTextContent('不会开采');
    expect(mining.className).toContain('build-placement-hint--mining-mixed');
  });
});

describe('BuildPlacementHint DSP 光标胶囊升级（边缘钳制 / 矿脉计数 / 传送带 / 连建 / 分拣器 / 拆除）', () => {
  const dspCatalog = {
    buildings: [
      { id: 'wind_turbine', name: '风力涡轮机', category: 'power', buildable: true, footprint: { width: 1, height: 1 }, build_cost: { items: [{ item_id: 'iron_ingot', quantity: 6 }] } },
      { id: 'tesla_tower', name: '电力感应塔', category: 'power_grid', buildable: true, footprint: { width: 1, height: 1 }, build_cost: { items: [{ item_id: 'iron_ingot', quantity: 2 }] } },
      { id: 'matrix_lab', name: '矩阵研究站', category: 'research', buildable: true, footprint: { width: 3, height: 3 }, build_cost: { items: [{ item_id: 'iron_ingot', quantity: 8 }] } },
      { id: 'assembling_machine_mk1', name: '制造台 Mk.I', category: 'production', buildable: true, footprint: { width: 3, height: 3 }, build_cost: { items: [{ item_id: 'iron_ingot', quantity: 4 }] } },
      { id: 'mining_machine', name: '采矿机', category: 'collect', buildable: true, requires_resource_node: true, coverage_radius: 1, footprint: { width: 3, height: 3 }, build_cost: { items: [{ item_id: 'iron_ingot', quantity: 4 }] } },
      { id: 'conveyor_belt_mk1', name: '传送带 Mk.I', category: 'transport', buildable: true, footprint: { width: 1, height: 1 }, build_cost: { items: [{ item_id: 'iron_ingot', quantity: 2 }] } },
      { id: 'sorter_mk1', name: '分拣器 Mk.I', category: 'transport', buildable: true, footprint: { width: 1, height: 1 }, build_cost: { items: [{ item_id: 'iron_ingot', quantity: 1 }] } },
    ],
    items: [
      { id: 'iron_ingot', name: '铁块' },
      { id: 'iron_ore', name: '铁矿' },
    ],
  } as never;

  beforeEach(() => {
    resetPlanetViewStore();
  });

  it('矿机合法落点醒目展示 +N 矿脉计数', () => {
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'mining_machine', direction: 'auto' });
    const planet = makePlanet();
    planet.resources = [
      { id: 'r1', planet_id: 'planet-1-1', kind: 'iron_ore', behavior: 'finite', position: { x: 6, y: 7, z: 0 }, remaining: 100 },
      { id: 'r2', planet_id: 'planet-1-1', kind: 'iron_ore', behavior: 'finite', position: { x: 7, y: 7, z: 0 }, remaining: 100 },
      { id: 'r3', planet_id: 'planet-1-1', kind: 'iron_ore', behavior: 'finite', position: { x: 7, y: 6, z: 0 }, remaining: 100 },
    ] as never;
    render(<BuildPlacementHint catalog={dspCatalog} planet={planet} playerId="p1" />);
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByTestId('build-mining-hint');
    expect(hint).toHaveTextContent('+3 矿脉');
    expect(hint).toHaveTextContent('将开采：铁矿');
  });

  it('传送带拖拽展示段数、总耗材与 Tab 切换拐角', () => {
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'conveyor_belt_mk1', direction: 'east' });
    render(
      <BuildPlacementHint
        beltSegmentCount={8}
        catalog={dspCatalog}
        cornerFlipHint="先横后竖"
        planet={makePlanet()}
        playerId="p1"
      />,
    );
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByTestId('build-belt-hint');
    expect(hint).toHaveTextContent('8 格');
    expect(hint).toHaveTextContent('铁块 ×16');
    expect(hint).toHaveTextContent('Tab 切换拐角（先横后竖）');
  });

  it('Shift 连建展示连建数量与总耗材', () => {
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'wind_turbine', direction: 'auto' });
    render(<BuildPlacementHint catalog={dspCatalog} chainCount={5} planet={makePlanet()} playerId="p1" />);
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByTestId('build-chain-hint');
    expect(hint).toHaveTextContent('连建 ×5');
    expect(hint).toHaveTextContent('铁块 ×30');
  });

  it('分拣器展示拖拽连接与速度档位', () => {
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'sorter_mk1', direction: 'auto', rotation: 90 });
    render(<BuildPlacementHint catalog={dspCatalog} planet={makePlanet()} playerId="p1" />);
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByTestId('build-sorter-hint');
    expect(hint).toHaveTextContent('分拣器 · 点击/拖拽连接 源→目标');
    expect(hint).toHaveTextContent('Mk.I · 1.5/s');
    expect(hint).toHaveTextContent('西→东');
  });

  it('拆除模式自动识别悬停己方建筑并显示批量拆除提示', () => {
    usePlanetViewStore.getState().enterDemolishMode();
    const planet = makePlanet();
    planet.buildings = {
      'b-1': {
        id: 'b-1',
        type: 'wind_turbine',
        owner_id: 'p1',
        position: { x: 5, y: 6, z: 0 },
        hp: 100,
        max_hp: 100,
        runtime: { params: { footprint: { width: 1, height: 1 } } },
      } as never,
    };
    render(<BuildPlacementHint catalog={dspCatalog} planet={planet} playerId="p1" />);
    pointAt({ x: 5, y: 6 });

    const hint = screen.getByTestId('build-demolish-hint');
    expect(hint).toHaveTextContent('拆除：风力涡轮机 · 点击或框选批量拆除');
  });

  it('非方向建筑（风力涡轮机/电塔/研究站）省略「R 旋转」，方向建筑显示「R 旋转 · Shift 连建」且贴边钳制', () => {
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'wind_turbine', direction: 'auto' });
    const { rerender } = render(<BuildPlacementHint catalog={dspCatalog} planet={makePlanet()} playerId="p1" />);
    act(() => {
      usePlanetViewStore.getState().setHoveredTile({ x: 5, y: 6 });
      window.dispatchEvent(new MouseEvent('pointermove', {
        bubbles: true,
        clientX: window.innerWidth - 10,
        clientY: window.innerHeight - 10,
      }));
    });

    const pill = screen.getByTestId('build-cursor-pill');
    expect(pill).toHaveTextContent('风力涡轮机');
    expect(pill).toHaveTextContent('Shift 连建');
    expect(pill).not.toHaveTextContent('R 旋转');
    expect(pill).toHaveTextContent('铁块 ×6');
    const left = parseInt(pill.style.left, 10);
    const top = parseInt(pill.style.top, 10);
    expect(left).toBeLessThan(window.innerWidth - 10);
    expect(top).toBeLessThan(window.innerHeight - 10);

    // 电力感应塔 / 矩阵研究站同样省略 R 旋转
    act(() => {
      usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'tesla_tower', direction: 'auto' });
    });
    rerender(<BuildPlacementHint catalog={dspCatalog} planet={makePlanet()} playerId="p1" />);
    expect(screen.getByTestId('build-cursor-pill')).not.toHaveTextContent('R 旋转');

    act(() => {
      usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'matrix_lab', direction: 'auto' });
    });
    rerender(<BuildPlacementHint catalog={dspCatalog} planet={makePlanet()} playerId="p1" />);
    expect(screen.getByTestId('build-cursor-pill')).not.toHaveTextContent('R 旋转');

    // 制造台属于有物流方向的建筑，显示 R 旋转 · Shift 连建
    act(() => {
      usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'assembling_machine_mk1', direction: 'auto' });
    });
    rerender(<BuildPlacementHint catalog={dspCatalog} planet={makePlanet()} playerId="p1" />);
    expect(screen.getByTestId('build-cursor-pill')).toHaveTextContent('R 旋转 · Shift 连建');
  });

  it('活跃拖拽胶囊（传送带 / Shift 连建 / 分拣器一拖连接）在 hoveredTile=null 或起点被占用时仍全程可见', () => {
    const occupiedPlanet = makePlanet();
    occupiedPlanet.buildings = {
      'b-depot': {
        id: 'b-depot',
        type: 'depot_mk1',
        owner_id: 'p1',
        position: { x: 5, y: 6, z: 0 },
        hp: 100,
        max_hp: 100,
        runtime: { params: { footprint: { width: 1, height: 1 } } },
      } as never,
    };

    // 1. 分拣器起点落在已占用建筑上（assessment.buildable === false）：仍显示 build-sorter-hint
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'sorter_mk1', direction: 'auto', rotation: 270 });
    const { rerender } = render(
      <BuildPlacementHint
        catalog={dspCatalog}
        planet={occupiedPlanet}
        playerId="p1"
        sorterHint="小型储物仓 → 传送带（1 格）"
      />,
    );
    pointAt({ x: 5, y: 6 });
    const sorterHint = screen.getByTestId('build-sorter-hint');
    expect(sorterHint).toHaveTextContent('小型储物仓 → 传送带（1 格）');

    // 2. 传送带拖拽中 hoveredTile 为 null 时：仍显示 build-belt-hint（捕获阶段跟踪 pointermove）
    act(() => {
      usePlanetViewStore.getState().setHoveredTile(null);
      usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'conveyor_belt_mk1', direction: 'east' });
    });
    rerender(
      <BuildPlacementHint
        beltSegmentCount={6}
        catalog={dspCatalog}
        cornerFlipHint="先竖后横"
        planet={occupiedPlanet}
        playerId="p1"
      />,
    );
    expect(screen.getByTestId('build-belt-hint')).toHaveTextContent('6 格');
    expect(screen.getByTestId('build-belt-hint')).toHaveTextContent('先竖后横');

    // 3. Shift 连建中 hoveredTile 为 null 或被占用：仍显示 build-chain-hint
    act(() => {
      usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'wind_turbine', direction: 'auto' });
    });
    rerender(
      <BuildPlacementHint
        catalog={dspCatalog}
        chainCount={4}
        planet={occupiedPlanet}
        playerId="p1"
      />,
    );
    expect(screen.getByTestId('build-chain-hint')).toHaveTextContent('连建 ×4');
  });

  it('分拣器悬停在己方传送带或生产建筑上时提示可作为连接起点，不误报「已有传送带」', () => {
    const planet = makePlanet();
    planet.buildings = {
      'b-belt': {
        id: 'b-belt',
        type: 'conveyor_belt_mk1',
        owner_id: 'p1',
        position: { x: 5, y: 6, z: 0 },
        hp: 100,
        max_hp: 100,
        runtime: { params: { footprint: { width: 1, height: 1 } } },
        conveyor: { input: 'west', output: 'east' },
      } as never,
      'b-enemy': {
        id: 'b-enemy',
        type: 'conveyor_belt_mk1',
        owner_id: 'p2',
        position: { x: 6, y: 6, z: 0 },
        hp: 100,
        max_hp: 100,
        runtime: { params: { footprint: { width: 1, height: 1 } } },
        conveyor: { input: 'west', output: 'east' },
      } as never,
    };

    usePlanetViewStore.getState().setInteractionMode({
      kind: 'build',
      buildingType: 'sorter_mk1',
      direction: 'auto',
      rotation: 90,
    });
    render(<BuildPlacementHint catalog={dspCatalog} planet={planet} playerId="p1" />);

    pointAt({ x: 5, y: 6 });
    const beltHint = screen.getByTestId('build-sorter-hint');
    expect(beltHint).toHaveTextContent('传送带 Mk.I · 点击或拖拽至目标连接');
    expect(beltHint).not.toHaveTextContent('已有');

    pointAt({ x: 6, y: 6 });
    const enemyHint = screen.getByRole('status');
    expect(enemyHint).toHaveTextContent('无法连接：来源建筑不属于你');
  });
});

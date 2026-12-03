import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

import type { PlanetRenderView } from '@/features/planet-map/model';
import { resetPlanetViewStore, usePlanetViewStore } from '@/features/planet-map/store';
import { usePlanetRtsHotkeys } from '@/features/planet-map/use-planet-rts-hotkeys';
import type { PlanetInteractions } from '@/features/planet-map/use-planet-interactions';
import { useSessionStore } from '@/stores/session';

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
    discovered: true,
    surface: { topology: 'cube_sphere' as const, face_size: 8 },
    map_width: 24,
    map_height: 16,
    tick: 10,
    terrain: [],
    buildings: {},
    units: {
      'u-1': makeUnit('u-1', 'executor', 'p1', 1, 1, true),
      'u-2': makeUnit('u-2', 'soldier', 'p1', 2, 2),
      'u-3': makeUnit('u-3', 'soldier', 'p1', 4, 4),
    },
    resources: [],
  } as PlanetRenderView;
}

function keydown(key: string, options: KeyboardEventInit = {}, target?: EventTarget) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  (target ?? window).dispatchEvent(event);
  return event;
}

describe('usePlanetRtsHotkeys（C1 快捷键体系）', () => {
  const orderNow = vi.fn();

  function setup() {
    resetPlanetViewStore();
    orderNow.mockClear();
    useSessionStore.getState().setSession({
      serverUrl: 'http://localhost:5173',
      playerId: 'p1',
      playerKey: 'key_player_1',
    });
    const planet = makePlanet();
    const interactions: PlanetInteractions = {
      interactTile: vi.fn(),
      contextTile: vi.fn(() => false),
      attackMove: vi.fn(() => false),
      orderNow,
    };
    renderHook(() => usePlanetRtsHotkeys({ planet, interactions }));
    return planet;
  }

  beforeEach(() => {
    resetPlanetViewStore();
  });

  it('A/P/G 进入对应 unit_order 模式（有可选单位时）', () => {
    setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2', 'u-3']);

    keydown('a');
    expect(usePlanetViewStore.getState().interactionMode).toEqual({ kind: 'unit_order', order: 'attack_move' });
    keydown('p');
    expect(usePlanetViewStore.getState().interactionMode).toEqual({ kind: 'unit_order', order: 'patrol' });
    keydown('g');
    expect(usePlanetViewStore.getState().interactionMode).toEqual({ kind: 'unit_order', order: 'guard' });
  });

  it('只选执行体时 A 不进入指令模式（执行体不受理 unit_order）', () => {
    setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-1']);

    keydown('a');
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');
  });

  it('S/H 立即下达 stop/hold', () => {
    setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2']);

    keydown('s');
    expect(orderNow).toHaveBeenCalledWith('stop');
    keydown('h');
    expect(orderNow).toHaveBeenCalledWith('hold');
  });

  it('Ctrl+数字记录编队，数字键选取编队（过滤阵亡）', () => {
    const planet = setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2', 'u-3']);

    keydown('2', { ctrlKey: true });
    expect(usePlanetViewStore.getState().controlGroups[2]).toEqual(['u-2', 'u-3']);

    // 清空选择后按 2 选回编队
    usePlanetViewStore.getState().setSelectedUnits([]);
    keydown('2');
    expect(usePlanetViewStore.getState().selectedUnits).toEqual(['u-2', 'u-3']);
    expect(usePlanetViewStore.getState().selected).toMatchObject({ kind: 'unit', id: 'u-2' });

    // u-3 阵亡后选编队自动过滤
    delete planet.units!['u-3'];
    usePlanetViewStore.getState().setSelectedUnits([]);
    keydown('2');
    expect(usePlanetViewStore.getState().selectedUnits).toEqual(['u-2']);
  });

  it('Ctrl+Shift+D 切换调试模式（面板与工具条图标同源），普通 D 不触发', () => {
    setup();
    expect(usePlanetViewStore.getState().debugMode).toBe(false);

    keydown('D', { ctrlKey: true, shiftKey: true });
    expect(usePlanetViewStore.getState().debugMode).toBe(true);
    expect(usePlanetViewStore.getState().debugOpen).toBe(true);

    keydown('D', { ctrlKey: true, shiftKey: true });
    expect(usePlanetViewStore.getState().debugMode).toBe(false);
    expect(usePlanetViewStore.getState().debugOpen).toBe(false);

    // 只有 D（无修饰键）不触发调试模式
    keydown('d');
    expect(usePlanetViewStore.getState().debugMode).toBe(false);
  });

  it('Ctrl+Shift+D 在输入框聚焦时不触发', () => {
    setup();
    const input = document.createElement('input');
    document.body.appendChild(input);

    keydown('D', { ctrlKey: true, shiftKey: true }, input);
    expect(usePlanetViewStore.getState().debugMode).toBe(false);
    input.remove();
  });

  it('输入框聚焦时快捷键不生效', () => {
    setup();
    usePlanetViewStore.getState().setSelectedUnits(['u-2']);
    const input = document.createElement('input');
    document.body.appendChild(input);

    keydown('a', {}, input);
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');
    input.remove();
  });

  it('无选中单位时指令键不动作', () => {
    setup();
    keydown('a');
    keydown('s');
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');
    expect(orderNow).not.toHaveBeenCalled();
  });
});

describe('usePlanetRtsHotkeys 传送带高度（§3.5 PageUp/PageDown）', () => {
  const orderNow = vi.fn();

  function setup() {
    resetPlanetViewStore();
    orderNow.mockClear();
    useSessionStore.getState().setSession({
      serverUrl: 'http://localhost:5173',
      playerId: 'p1',
      playerKey: 'key_player_1',
    });
    const interactions: PlanetInteractions = {
      interactTile: vi.fn(),
      contextTile: vi.fn(() => false),
      attackMove: vi.fn(() => false),
      orderNow,
    };
    renderHook(() => usePlanetRtsHotkeys({ planet: makePlanet(), interactions }));
  }

  it('传送带建造模式：PageUp 升、PageDown 降，钳在 0–4', () => {
    setup();
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'conveyor_belt_mk1', direction: 'east' });
    const event = keydown('PageUp');
    expect(event.defaultPrevented).toBe(true);
    expect(usePlanetViewStore.getState().interactionMode).toMatchObject({ elevation: 1 });
    keydown('PageUp');
    keydown('PageUp');
    keydown('PageUp');
    expect(usePlanetViewStore.getState().interactionMode).toMatchObject({ elevation: 4 });
    keydown('PageUp');
    expect(usePlanetViewStore.getState().interactionMode).toMatchObject({ elevation: 4 });
    keydown('PageDown');
    expect(usePlanetViewStore.getState().interactionMode).toMatchObject({ elevation: 3 });
  });

  it('非传送带建造模式/其它模式：PageUp/PageDown 不动作、也不拦截默认行为（L6）', () => {
    setup();
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'wind_turbine', direction: 'auto' });
    // 非传送带模式不 preventDefault：翻页键要保留浏览器/页面默认行为。
    expect(keydown('PageUp').defaultPrevented).toBe(false);
    expect(usePlanetViewStore.getState().interactionMode).toEqual({ kind: 'build', buildingType: 'wind_turbine', direction: 'auto' });
    usePlanetViewStore.getState().setInteractionMode({ kind: 'inspect' });
    expect(keydown('PageDown').defaultPrevented).toBe(false);
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');
  });

  it('输入框聚焦时 PageUp 不触发', () => {
    setup();
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'conveyor_belt_mk1', direction: 'east' });
    const input = document.createElement('input');
    document.body.appendChild(input);
    keydown('PageUp', {}, input);
    const mode = usePlanetViewStore.getState().interactionMode;
    expect(mode.kind === 'build' ? mode.elevation ?? 0 : -1).toBe(0);
    input.remove();
  });
});

describe('usePlanetRtsHotkeys DSP + AAA 统一快捷键集成', () => {
  it('Tab 翻转传送带拐角、X 切换拆除模式、? 切换快捷键速查表、Space/F/M/V 触发相机与视图回调', () => {
    resetPlanetViewStore();
    useSessionStore.getState().setSession({
      serverUrl: 'http://localhost:5173',
      playerId: 'p1',
      playerKey: 'key_player_1',
    });
    const planet = makePlanet();
    const onFocusHome = vi.fn();
    const onFocusSelected = vi.fn();
    const onToggleOrbitGround = vi.fn();
    const onToggleSystemView = vi.fn();
    const onPipette = vi.fn();
    const interactions: PlanetInteractions = {
      interactTile: vi.fn(),
      contextTile: vi.fn(() => false),
      attackMove: vi.fn(() => false),
      orderNow: vi.fn(),
    };
    renderHook(() => usePlanetRtsHotkeys({
      planet,
      interactions,
      onFocusHome,
      onFocusSelected,
      onToggleOrbitGround,
      onToggleSystemView,
      onPipette,
    }));

    // 传送带模式下 Tab 翻转 L 拐角
    usePlanetViewStore.getState().setInteractionMode({ kind: 'build', buildingType: 'conveyor_belt_mk1', direction: 'east' });
    expect(usePlanetViewStore.getState().beltCornerFlip).toBe(false);
    keydown('Tab');
    expect(usePlanetViewStore.getState().beltCornerFlip).toBe(true);

    // X 切换拆除模式
    keydown('x');
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('demolish');
    keydown('x');
    expect(usePlanetViewStore.getState().interactionMode.kind).toBe('inspect');

    // ? 切换速查弹窗
    keydown('?');
    expect(usePlanetViewStore.getState().hotkeyHelpOpen).toBe(true);

    // Space / F / M / V
    keydown(' ');
    keydown('f');
    keydown('m');
    keydown('v');
    expect(onFocusHome).toHaveBeenCalledTimes(1);
    expect(onFocusSelected).toHaveBeenCalledTimes(1);
    expect(onToggleOrbitGround).toHaveBeenCalledTimes(1);
    expect(onToggleSystemView).toHaveBeenCalledTimes(1);

    // 仅选中建筑而光标悬停空地时，Q 不劫持为吸管（交由相机左偏航）；只有光标悬停建筑时 Q 触发吸管
    planet.buildings = {
      'b-1': {
        id: 'b-1',
        type: 'wind_turbine',
        owner_id: 'p1',
        position: { x: 2, y: 2, z: 0 },
        hp: 100,
        max_hp: 100,
        runtime: { params: { footprint: { width: 1, height: 1 } } },
      } as never,
    };
    usePlanetViewStore.getState().setSelected({ kind: 'building', id: 'b-1', position: { x: 2, y: 2, z: 0 } });
    usePlanetViewStore.getState().setHoveredTile({ x: 8, y: 8 });
    keydown('q');
    expect(onPipette).not.toHaveBeenCalled();

    usePlanetViewStore.getState().setHoveredTile({ x: 2, y: 2 });
    keydown('q');
    expect(onPipette).toHaveBeenCalledTimes(1);
  });

  it('双击已绑编队 1..9 平滑飞向编队位置', () => {
    resetPlanetViewStore();
    useSessionStore.getState().setSession({
      serverUrl: 'http://localhost:5173',
      playerId: 'p1',
      playerKey: 'key_player_1',
    });
    const planet = makePlanet();
    const onFocusTile = vi.fn();
    const interactions: PlanetInteractions = {
      interactTile: vi.fn(),
      contextTile: vi.fn(() => false),
      attackMove: vi.fn(() => false),
      orderNow: vi.fn(),
    };
    renderHook(() => usePlanetRtsHotkeys({ planet, interactions, onFocusTile }));

    usePlanetViewStore.getState().setControlGroup(1, ['u-2']);
    keydown('1');
    expect(onFocusTile).not.toHaveBeenCalled();
    keydown('1');
    expect(onFocusTile).toHaveBeenCalledWith({ x: 2, y: 2 });
  });
});

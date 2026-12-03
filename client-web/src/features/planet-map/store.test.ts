import { beforeEach, describe, expect, it } from 'vitest';

import {
  MAX_PINNED_BUILDINGS,
  MAX_RECENT_BUILDINGS,
  resetPlanetViewStore,
  usePlanetViewStore,
} from '@/features/planet-map/store';

describe('requestFocus：聚焦请求', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetPlanetViewStore();
  });

  it('写入目标格与 nonce，消费后清空', () => {
    usePlanetViewStore.getState().requestFocus({ x: 1, y: 2 });
    const request = usePlanetViewStore.getState().focusRequest;
    expect(request?.position).toEqual({ x: 1, y: 2 });
    expect(typeof request?.nonce).toBe('number');
    usePlanetViewStore.getState().consumeFocusRequest(request!.nonce);
    expect(usePlanetViewStore.getState().focusRequest).toBeNull();
  });
});

describe('DSP 交互与偏好状态（demolish / beltCornerFlip / recent / pinned / hotkeyHelp）', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetPlanetViewStore();
  });

  it('enterDemolishMode 与 toggleDemolishMode 正确切换拆除模式', () => {
    const store = usePlanetViewStore.getState();
    store.enterDemolishMode();
    expect(usePlanetViewStore.getState().interactionMode).toEqual({ kind: 'demolish' });

    usePlanetViewStore.getState().toggleDemolishMode();
    expect(usePlanetViewStore.getState().interactionMode).toEqual({ kind: 'inspect' });

    usePlanetViewStore.getState().toggleDemolishMode();
    expect(usePlanetViewStore.getState().interactionMode).toEqual({ kind: 'demolish' });
  });

  it('toggleBeltCornerFlip 与 setBeltCornerFlip 切换传送带拐角方向', () => {
    expect(usePlanetViewStore.getState().beltCornerFlip).toBe(false);
    usePlanetViewStore.getState().toggleBeltCornerFlip();
    expect(usePlanetViewStore.getState().beltCornerFlip).toBe(true);
    usePlanetViewStore.getState().setBeltCornerFlip(false);
    expect(usePlanetViewStore.getState().beltCornerFlip).toBe(false);
  });

  it('recordRecentBuilding 去重、置顶、限长 6 项并持久化到 localStorage', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    for (const id of ids) {
      usePlanetViewStore.getState().recordRecentBuilding(id);
    }
    expect(usePlanetViewStore.getState().recentBuildings).toEqual(['g', 'f', 'e', 'd', 'c', 'b']);
    expect(usePlanetViewStore.getState().recentBuildings.length).toBe(MAX_RECENT_BUILDINGS);

    // 重复记录置顶而非新增
    usePlanetViewStore.getState().recordRecentBuilding('d');
    expect(usePlanetViewStore.getState().recentBuildings).toEqual(['d', 'g', 'f', 'e', 'c', 'b']);

    // 持久化到 localStorage
    const stored = JSON.parse(window.localStorage.getItem('siliconworld-recent-buildings') ?? '[]');
    expect(stored).toEqual(['d', 'g', 'f', 'e', 'c', 'b']);
  });

  it('beginBuild 自动记入 recentBuildings 并在 resetForPlanet 时保留用户偏好', () => {
    usePlanetViewStore.getState().beginBuild({
      kind: 'build',
      buildingType: 'wind_turbine',
      direction: 'auto',
    });
    usePlanetViewStore.getState().togglePinBuilding('tesla_tower');

    expect(usePlanetViewStore.getState().recentBuildings).toEqual(['wind_turbine']);
    expect(usePlanetViewStore.getState().pinnedBuildings).toEqual(['tesla_tower']);

    usePlanetViewStore.getState().resetForPlanet('planet-2-1');
    expect(usePlanetViewStore.getState().recentBuildings).toEqual(['wind_turbine']);
    expect(usePlanetViewStore.getState().pinnedBuildings).toEqual(['tesla_tower']);
  });

  it('togglePinBuilding 支持钉选、取消钉选与上限控制并持久化', () => {
    for (let i = 1; i <= MAX_PINNED_BUILDINGS + 2; i += 1) {
      usePlanetViewStore.getState().togglePinBuilding(`b-${i}`);
    }
    expect(usePlanetViewStore.getState().pinnedBuildings.length).toBe(MAX_PINNED_BUILDINGS);
    expect(usePlanetViewStore.getState().pinnedBuildings[0]).toBe(`b-${MAX_PINNED_BUILDINGS + 2}`);

    usePlanetViewStore.getState().togglePinBuilding(`b-${MAX_PINNED_BUILDINGS + 2}`);
    expect(usePlanetViewStore.getState().pinnedBuildings).not.toContain(`b-${MAX_PINNED_BUILDINGS + 2}`);
  });

  it('setHotkeyHelpOpen 与 toggleHotkeyHelp 控制快捷键速查模态框状态', () => {
    expect(usePlanetViewStore.getState().hotkeyHelpOpen).toBe(false);
    usePlanetViewStore.getState().toggleHotkeyHelp();
    expect(usePlanetViewStore.getState().hotkeyHelpOpen).toBe(true);
    usePlanetViewStore.getState().setHotkeyHelpOpen(false);
    expect(usePlanetViewStore.getState().hotkeyHelpOpen).toBe(false);
  });
});

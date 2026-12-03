import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlanetRenderView } from '@/features/planet-map/model';
import { PlanetMinimap } from '@/features/planet-map/PlanetMinimap';
import { resetPlanetViewStore, usePlanetViewStore } from '@/features/planet-map/store';
import { MINI_CSS, computeLayout } from '@/features/planet-map/minimap-geometry';
import { useSessionStore } from '@/stores/session';

/**
 * 缩略图右键下令（试玩 1011 #2「远处下令太难」）：
 * 右键缩略图必须走与主地图右键同一条 contextTile 路径，落在正确的 tile 上，
 * 没有选中单位时给出提示而不是静默。
 */

function makePlanet(): PlanetRenderView {
  return {
    planet_id: 'planet-1-1',
    discovered: true,
    surface: { topology: 'cube_sphere' as const, face_size: 32 },
    map_width: 96,
    map_height: 64,
    tick: 10,
    terrain: Array.from({ length: 64 }, () => Array.from({ length: 96 }, () => 'buildable')),
    buildings: {},
    units: {},
    resources: [],
  } as unknown as PlanetRenderView;
}

/** 缩略图 canvas 的 getBoundingClientRect 在 jsdom 里恒为 0：补一个 152×152 的框。 */
function stubCanvasRect(canvas: HTMLCanvasElement) {
  canvas.getBoundingClientRect = () => ({
    x: 0, y: 0, left: 0, top: 0, right: MINI_CSS, bottom: MINI_CSS,
    width: MINI_CSS, height: MINI_CSS, toJSON: () => ({}),
  }) as DOMRect;
}

function clickAt(canvas: HTMLCanvasElement, tileX: number, tileY: number, type: 'contextmenu' | 'click') {
  const layout = computeLayout(96, 64);
  const clientX = layout.offsetX + (tileX + 0.5) * layout.scale;
  const clientY = layout.offsetY + (tileY + 0.5) * layout.scale;
  if (type === 'contextmenu') {
    fireEvent.contextMenu(canvas, { clientX, clientY });
  } else {
    fireEvent.click(canvas, { clientX, clientY });
  }
}

describe('PlanetMinimap 右键下令', () => {
  beforeEach(() => {
    resetPlanetViewStore();
    useSessionStore.getState().setSession({
      serverUrl: 'http://localhost:5173',
      playerId: 'p1',
      playerKey: 'key_player_1',
    });
  });

  it('右键缩略图把该格交给 contextTile（与主地图同一条命令路径）', () => {
    const onContextTile = vi.fn((_tile: { x: number; y: number }) => true);
    render(<PlanetMinimap fog={makePlanet()} onContextTile={onContextTile} planet={makePlanet()} />);
    const canvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    stubCanvasRect(canvas);

    clickAt(canvas, 10, 20, 'contextmenu');

    expect(onContextTile).toHaveBeenCalledTimes(1);
    expect(onContextTile.mock.calls[0][0]).toEqual({ x: 10, y: 20 });
  });

  it('右键缩略图始终阻止浏览器默认菜单', () => {
    render(<PlanetMinimap fog={makePlanet()} planet={makePlanet()} />);
    const canvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    stubCanvasRect(canvas);

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    canvas.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it('无选中单位时给出本地提示（contextTile 返回 false）', () => {
    const onContextTile = vi.fn(() => false);
    const onOrderBlocked = vi.fn();
    render(
      <PlanetMinimap
        fog={makePlanet()}
        onContextTile={onContextTile}
        onOrderBlocked={onOrderBlocked}
        planet={makePlanet()}
      />,
    );
    const canvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    stubCanvasRect(canvas);

    clickAt(canvas, 3, 4, 'contextmenu');

    expect(onOrderBlocked).toHaveBeenCalledTimes(1);
    expect(onOrderBlocked.mock.calls[0][0]).toContain('没有选中的己方单位');
    expect(onOrderBlocked.mock.calls[0][1]).toEqual({ x: 3, y: 4 });
  });

  it('攻击移动交互模式下右键缩略图走 attackMove 而不是普通移动', () => {
    const onContextTile = vi.fn((_tile: { x: number; y: number }) => true);
    const onAttackMove = vi.fn(() => true);
    usePlanetViewStore.getState().setInteractionMode({ kind: 'unit_order', order: 'attack_move' });
    render(
      <PlanetMinimap
        fog={makePlanet()}
        onAttackMove={onAttackMove}
        onContextTile={onContextTile}
        planet={makePlanet()}
      />,
    );
    const canvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    stubCanvasRect(canvas);

    clickAt(canvas, 7, 8, 'contextmenu');

    expect(onAttackMove).toHaveBeenCalledWith({ x: 7, y: 8 });
    expect(onContextTile).not.toHaveBeenCalled();
  });

  it('左键仍是移镜头（requestFocus），不影响右键下令', () => {
    const onContextTile = vi.fn((_tile: { x: number; y: number }) => true);
    render(<PlanetMinimap fog={makePlanet()} onContextTile={onContextTile} planet={makePlanet()} />);
    const canvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    stubCanvasRect(canvas);

    clickAt(canvas, 12, 13, 'click');
    expect(usePlanetViewStore.getState().focusRequest?.position).toMatchObject({ x: 12, y: 13 });
    expect(onContextTile).not.toHaveBeenCalled();
  });

  it('hover 显示坐标（与主地图 hover 同口径）', () => {
    render(<PlanetMinimap fog={makePlanet()} planet={makePlanet()} />);
    const canvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    stubCanvasRect(canvas);

    const layout = computeLayout(96, 64);
    fireEvent.mouseMove(canvas, {
      clientX: layout.offsetX + 5.5 * layout.scale,
      clientY: layout.offsetY + 6.5 * layout.scale,
    });
    expect(screen.getByText('5, 6')).toBeInTheDocument();
    fireEvent.mouseLeave(canvas);
    expect(screen.getByText('缩略')).toBeInTheDocument();
  });

  it('把实测占位高度写进 --planet-minimap-height（toast 栈据此避开小地图）', async () => {
    // 试玩 1014 层 14 问题 1：右下角 toast 栈压住小地图吞掉右键。CSS 用
    // --planet-minimap-height 抬高 toast 栈，值必须来自小地图实测高度，
    // 而不是写死常量（label 换行/字号缩放下常量会差几像素重新压住画布）。
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { observers.push(callback); }
      observe() {}
      disconnect() {}
      unobserve() {}
    });
    try {
      const { unmount } = render(<PlanetMinimap fog={makePlanet()} planet={makePlanet()} />);
      const root = document.querySelector('.planet-minimap') as HTMLElement;
      Object.defineProperty(root, 'offsetHeight', { configurable: true, value: 214 });
      await act(async () => {
        for (const notify of observers) notify();
      });
      expect(
        document.documentElement.style.getPropertyValue('--planet-minimap-height'),
      ).toBe('214px');

      unmount();
      expect(
        document.documentElement.style.getPropertyValue('--planet-minimap-height'),
      ).toBe('');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('把实测宽度写进 --planet-minimap-width（底部浮层据此让出右下角走廊）', async () => {
    // 试玩 1014 层 16 问题 1 / 层 15 问题 2：选中条/建造栏（z-index 8）压住小地图
    // （z-index 4）吞掉右键移动令。CSS 用 --planet-minimap-width 让浮层右侧留出走廊，
    // 值同样必须来自实测（宽度随右侧停靠栏/总览栏变化），不能写死。
    const observers: (() => void)[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { observers.push(callback); }
      observe() {}
      disconnect() {}
      unobserve() {}
    });
    try {
      const { unmount } = render(<PlanetMinimap fog={makePlanet()} planet={makePlanet()} />);
      const root = document.querySelector('.planet-minimap') as HTMLElement;
      Object.defineProperty(root, 'offsetWidth', { configurable: true, value: 170 });
      await act(async () => {
        for (const notify of observers) notify();
      });
      expect(
        document.documentElement.style.getPropertyValue('--planet-minimap-width'),
      ).toBe('170px');

      unmount();
      expect(
        document.documentElement.style.getPropertyValue('--planet-minimap-width'),
      ).toBe('');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders tactical radar bezel frame and decorative aria-hidden reticle around canvas', () => {
    const { rerender } = render(<PlanetMinimap fog={makePlanet()} planet={makePlanet()} />);
    expect(document.querySelector('.planet-minimap__frame')).not.toBeNull();
    const reticle = document.querySelector('.planet-minimap__reticle');
    expect(reticle).not.toBeNull();
    expect(reticle).toHaveAttribute('aria-hidden', 'true');
    expect(reticle?.className).not.toContain('planet-minimap__reticle--subtle');
    expect(document.querySelector('.planet-minimap__footer')).not.toBeNull();

    // 实时相机准星激活时弱化外框角标，突出 Canvas 视口准星
    rerender(<PlanetMinimap cameraLookAt={{ x: 12, y: 14 }} cameraFovRadius={10} fog={makePlanet()} planet={makePlanet()} />);
    expect(document.querySelector('.planet-minimap__reticle')?.className).toContain('planet-minimap__reticle--subtle');
  });

  it('左键按住拖拽在小地图上平滑漫游并调用 onScrubTile，不误触发尾随 click', () => {
    const onScrubTile = vi.fn();
    render(<PlanetMinimap fog={makePlanet()} onScrubTile={onScrubTile} planet={makePlanet()} />);
    const canvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    stubCanvasRect(canvas);
    const layout = computeLayout(96, 64);

    act(() => {
      canvas.dispatchEvent(new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: layout.offsetX + 10.5 * layout.scale,
        clientY: layout.offsetY + 10.5 * layout.scale,
      }));
    });
    expect(canvas.className).toContain('planet-minimap__canvas--scrubbing');

    act(() => {
      canvas.dispatchEvent(new MouseEvent('pointermove', {
        bubbles: true,
        clientX: layout.offsetX + 25.5 * layout.scale,
        clientY: layout.offsetY + 18.5 * layout.scale,
      }));
      canvas.dispatchEvent(new MouseEvent('pointermove', {
        bubbles: true,
        clientX: layout.offsetX + 40.5 * layout.scale,
        clientY: layout.offsetY + 30.5 * layout.scale,
      }));
      canvas.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    });
    // 拖拽释放后的 click 应被吞掉，避免重复触发 requestFocus
    fireEvent.click(canvas, {
      clientX: layout.offsetX + 40.5 * layout.scale,
      clientY: layout.offsetY + 30.5 * layout.scale,
    });

    expect(canvas.className).not.toContain('planet-minimap__canvas--scrubbing');
    expect(onScrubTile).toHaveBeenCalledTimes(2);
    expect(onScrubTile).toHaveBeenNthCalledWith(1, { x: 25, y: 18 });
    expect(onScrubTile).toHaveBeenNthCalledWith(2, { x: 40, y: 30 });
    expect(usePlanetViewStore.getState().focusRequest).toBeNull();
  });

  it('传入 cameraLookAt 与 cameraFovRadius 时展示实时坐标并绘制确定性相机准星与视野椭圆', async () => {
    const { drawCameraReticle } = await import('@/features/planet-map/PlanetMinimap');
    const ellipse = vi.fn();
    const arc = vi.fn();
    const stroke = vi.fn();
    const fill = vi.fn();
    const fakeCtx = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      ellipse,
      arc,
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke,
      fill,
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D;

    const layout = computeLayout(96, 64);
    drawCameraReticle(fakeCtx, layout, { x: 48, y: 32 }, 18);
    expect(ellipse).toHaveBeenCalledTimes(1);
    expect(arc).toHaveBeenCalledTimes(1);
    expect(stroke).toHaveBeenCalled();

    render(
      <PlanetMinimap
        cameraFovRadius={18}
        cameraLookAt={{ x: 48, y: 32 }}
        fog={makePlanet()}
        planet={makePlanet()}
      />,
    );
    expect(screen.getByText('48, 32')).toBeInTheDocument();
  });
});

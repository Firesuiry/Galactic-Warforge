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

describe('PlanetMinimap 底图 ImageData 渲染与缓存', () => {
  interface MockCtxRecord {
    canvas: HTMLCanvasElement;
    fillRect: ReturnType<typeof vi.fn>;
    clearRect: ReturnType<typeof vi.fn>;
    drawImage: ReturnType<typeof vi.fn>;
    putImageData: ReturnType<typeof vi.fn>;
    createImageData: ReturnType<typeof vi.fn>;
    strokeRect: ReturnType<typeof vi.fn>;
    lastImageData: { width: number; height: number; data: Uint8ClampedArray } | null;
  }

  function installCanvasTracker() {
    const records = new Map<HTMLCanvasElement, MockCtxRecord>();
    const list: MockCtxRecord[] = [];
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((function (
      this: HTMLCanvasElement,
    ) {
      let rec = records.get(this);
      if (!rec) {
        rec = {
          canvas: this,
          fillRect: vi.fn(),
          clearRect: vi.fn(),
          drawImage: vi.fn(),
          putImageData: vi.fn((img: { width: number; height: number; data: Uint8ClampedArray }) => {
            rec!.lastImageData = img;
          }),
          createImageData: vi.fn((w: number, h: number) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(w * h * 4),
          })),
          strokeRect: vi.fn(),
          lastImageData: null,
        };
        records.set(this, rec);
        list.push(rec);
      }
      return {
        arc: vi.fn(),
        beginPath: vi.fn(),
        clearRect: rec.clearRect,
        clip: vi.fn(),
        closePath: vi.fn(),
        createImageData: rec.createImageData,
        drawImage: rec.drawImage,
        ellipse: vi.fn(),
        fill: vi.fn(),
        fillRect: rec.fillRect,
        fillStyle: '',
        globalAlpha: 1,
        imageSmoothingEnabled: true,
        lineTo: vi.fn(),
        lineWidth: 1,
        moveTo: vi.fn(),
        putImageData: rec.putImageData,
        rect: vi.fn(),
        restore: vi.fn(),
        save: vi.fn(),
        setTransform: vi.fn(),
        stroke: vi.fn(),
        strokeRect: rec.strokeRect,
        strokeStyle: '',
      } as unknown as CanvasRenderingContext2D;
    }) as never);
    return {
      list,
      spy,
      totalPutImageData: () => list.reduce((sum, r) => sum + r.putImageData.mock.calls.length, 0),
      totalFillRect: () => list.reduce((sum, r) => sum + r.fillRect.mock.calls.length, 0),
      getTerrainRecord: () => list.find((r) => r.putImageData.mock.calls.length > 0) ?? null,
      getRecordFor: (canvas: HTMLCanvasElement) => records.get(canvas) ?? null,
    };
  }

  function makeScene(opts?: {
    tick?: number;
    visibleAt?: Array<[number, number]>;
    exploredAt?: Array<[number, number]>;
    terrainOverrides?: Array<[number, number, string]>;
    patch?: {
      x: number;
      y: number;
      width: number;
      height: number;
      terrain: string;
      visible: boolean;
      explored: boolean;
    };
  }): PlanetRenderView {
    const w = 96;
    const h = 64;
    const terrain = Array.from({ length: h }, () => Array.from({ length: w }, () => 'buildable'));
    const visible = Array.from({ length: h }, () => Array.from({ length: w }, () => false));
    const explored = Array.from({ length: h }, () => Array.from({ length: w }, () => false));

    for (const [x, y, kind] of opts?.terrainOverrides ?? []) {
      terrain[y][x] = kind;
    }
    for (const [x, y] of opts?.exploredAt ?? []) {
      explored[y][x] = true;
    }
    for (const [x, y] of opts?.visibleAt ?? []) {
      visible[y][x] = true;
      explored[y][x] = true;
    }

    const patch = opts?.patch;
    const surface_patches = patch
      ? [
          {
            bounds: {
              x: patch.x,
              y: patch.y,
              width: patch.width,
              height: patch.height,
            },
            terrain: Array.from({ length: patch.height }, () =>
              Array.from({ length: patch.width }, () => patch.terrain),
            ),
            visible: Array.from({ length: patch.height }, () =>
              Array.from({ length: patch.width }, () => patch.visible),
            ),
            explored: Array.from({ length: patch.height }, () =>
              Array.from({ length: patch.width }, () => patch.explored),
            ),
          },
        ]
      : undefined;

    return {
      planet_id: 'planet-1-1',
      discovered: true,
      surface: { topology: 'cube_sphere' as const, face_size: 32 },
      map_width: w,
      map_height: h,
      tick: opts?.tick ?? 10,
      bounds: { x: 0, y: 0, width: w, height: h },
      terrain,
      visible,
      explored,
      surface_patches,
      buildings: {},
      units: {},
      resources: [],
    } as unknown as PlanetRenderView;
  }

  function pixelAt(img: { width: number; data: Uint8ClampedArray }, x: number, y: number) {
    const off = (y * img.width + x) * 4;
    return [img.data[off], img.data[off + 1], img.data[off + 2], img.data[off + 3]];
  }

  beforeEach(() => {
    resetPlanetViewStore();
    useSessionStore.getState().setSession({
      serverUrl: 'http://localhost:5173',
      playerId: 'p1',
      playerKey: 'key_player_1',
    });
  });

  it('通过 ImageData 一次性写入底图，消除逐格 fillRect 且像素配色与迷雾/补片完全一致', () => {
    const tracker = installCanvasTracker();
    const scene = makeScene({
      terrainOverrides: [
        [2, 3, 'water'],
        [4, 5, 'lava'],
        [6, 7, 'blocked'],
      ],
      visibleAt: [
        [1, 1],
        [2, 3],
        [4, 5],
      ],
      exploredAt: [[8, 9]],
      patch: {
        x: 20,
        y: 10,
        width: 4,
        height: 4,
        terrain: 'lava',
        visible: true,
        explored: true,
      },
    });

    render(<PlanetMinimap fog={scene as never} planet={scene} />);

    expect(tracker.totalPutImageData()).toBe(1);
    // 仅太空底 1 次 fillRect，不再有 96×64=6144 次逐格 fillRect
    expect(tracker.totalFillRect()).toBe(1);

    const terrainRec = tracker.getTerrainRecord();
    expect(terrainRec?.lastImageData).not.toBeNull();
    const img = terrainRec!.lastImageData!;
    expect(img.width).toBe(96);
    expect(img.height).toBe(64);

    // 可见 buildable (#27344d) / water (#225b87) / lava (#9a4624)
    expect(pixelAt(img, 1, 1)).toEqual([39, 52, 77, 255]);
    expect(pixelAt(img, 2, 3)).toEqual([34, 91, 135, 255]);
    expect(pixelAt(img, 4, 5)).toEqual([154, 70, 36, 255]);
    // 已探索但不可见 buildable（压暗 alpha=0.42 → mix=0.58）
    expect(pixelAt(img, 8, 9)).toEqual([23, 30, 45, 255]);
    // 未探索 buildable（压暗 alpha=0.86 → mix=0.14）
    expect(pixelAt(img, 12, 12)).toEqual([5, 7, 11, 255]);
    // surface_patches 优先覆写区域（20..23, 10..13 为可见 lava）
    expect(pixelAt(img, 21, 11)).toEqual([154, 70, 36, 255]);
  });

  it('同一地形与迷雾下传入新 planet/fog 对象引用（含深拷贝数组）完全跳过底图与前景冗余重绘', () => {
    const tracker = installCanvasTracker();
    const scene1 = makeScene({ tick: 10, visibleAt: [[10, 10]] });
    const { rerender } = render(<PlanetMinimap fog={scene1 as never} planet={scene1} />);

    const mainCanvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    const mainRec = tracker.getRecordFor(mainCanvas)!;
    const initialPut = tracker.totalPutImageData();
    const initialFill = tracker.totalFillRect();
    const initialMainDraw = mainRec.drawImage.mock.calls.length;

    expect(initialPut).toBe(1);
    expect(initialMainDraw).toBe(1);

    // 1) 外层 planet 引用变化（tick 递增），数组引用共享
    const sceneShallow = { ...scene1, tick: 11 };
    rerender(<PlanetMinimap fog={sceneShallow as never} planet={sceneShallow} />);

    // 2) 连续 5 次 /scene 刷新：全新对象 + 全新克隆地形/迷雾数组，但内容一致
    for (let tick = 12; tick <= 16; tick += 1) {
      const cloned = makeScene({ tick, visibleAt: [[10, 10]] });
      rerender(<PlanetMinimap fog={cloned as never} planet={cloned} />);
    }

    expect(tracker.totalPutImageData()).toBe(initialPut);
    expect(tracker.totalFillRect()).toBe(initialFill);
    expect(mainRec.drawImage.mock.calls.length).toBe(initialMainDraw);
  });

  it('迷雾变化（单格探索或可见切换）触发底图重绘并更新像素，overview 仅更新叠加层', () => {
    const tracker = installCanvasTracker();
    const baseScene = makeScene({ tick: 10, visibleAt: [[5, 5]] });
    const { rerender } = render(<PlanetMinimap fog={baseScene as never} planet={baseScene} />);
    const mainCanvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    const mainRec = tracker.getRecordFor(mainCanvas)!;
    const terrainRec = tracker.getTerrainRecord()!;

    expect(tracker.totalPutImageData()).toBe(1);
    expect(pixelAt(terrainRec.lastImageData!, 12, 10)).toEqual([5, 7, 11, 255]);

    // 单格 (12, 10) 从未探索 → 已探索不可见
    const exploredScene = makeScene({ tick: 11, visibleAt: [[5, 5]], exploredAt: [[12, 10]] });
    rerender(<PlanetMinimap fog={exploredScene as never} planet={exploredScene} />);
    expect(tracker.totalPutImageData()).toBe(2);
    expect(pixelAt(terrainRec.lastImageData!, 12, 10)).toEqual([23, 30, 45, 255]);
    expect(mainRec.drawImage.mock.calls.length).toBe(2);

    // 单格 (12, 10) 进一步变为可见
    const visibleScene = makeScene({ tick: 12, visibleAt: [[5, 5], [12, 10]] });
    rerender(<PlanetMinimap fog={visibleScene as never} planet={visibleScene} />);
    expect(tracker.totalPutImageData()).toBe(3);
    expect(pixelAt(terrainRec.lastImageData!, 12, 10)).toEqual([39, 52, 77, 255]);

    // 仅 overview 密度更新：复用离屏地形位图（putImageData 不增加），重绘底图叠加与前景
    const makeOverview = () => ({
      planet_id: 'planet-1-1',
      discovered: true,
      surface: { topology: 'cube_sphere' as const, face_size: 32 },
      map_width: 96,
      map_height: 64,
      tick: 12,
      step: 4,
      cells_width: 4,
      cells_height: 4,
      resource_counts: [
        [2, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ],
      building_counts: [
        [0, 1, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ],
      unit_counts: [],
    });

    const fillBeforeOverview = tracker.totalFillRect();
    rerender(<PlanetMinimap fog={visibleScene as never} overview={makeOverview() as never} planet={visibleScene} />);
    expect(tracker.totalPutImageData()).toBe(3);
    expect(tracker.totalFillRect()).toBe(fillBeforeOverview + 3); // 太空底 1 + 资源 1 + 建筑 1

    // 传入新引用的相同 overview 内容：不重复绘制底图或前景
    const fillAfterOverview = tracker.totalFillRect();
    const mainDrawAfterOverview = mainRec.drawImage.mock.calls.length;
    rerender(<PlanetMinimap fog={visibleScene as never} overview={makeOverview() as never} planet={visibleScene} />);
    expect(tracker.totalFillRect()).toBe(fillAfterOverview);
    expect(mainRec.drawImage.mock.calls.length).toBe(mainDrawAfterOverview);
  });

  it('仅相机位置变化时跳过底图重绘且坐标相同时的新对象引用也不重复绘制前景', () => {
    const tracker = installCanvasTracker();
    const scene = makeScene({ tick: 10, visibleAt: [[20, 20]] });
    const { rerender } = render(
      <PlanetMinimap
        cameraFovRadius={12}
        cameraLookAt={{ x: 20, y: 20 }}
        fog={scene as never}
        planet={scene}
      />,
    );
    const mainCanvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    const mainRec = tracker.getRecordFor(mainCanvas)!;

    expect(tracker.totalPutImageData()).toBe(1);
    expect(mainRec.drawImage.mock.calls.length).toBe(1);

    // 同坐标的新对象引用：前景与底图均不重绘
    rerender(
      <PlanetMinimap
        cameraFovRadius={12}
        cameraLookAt={{ x: 20, y: 20 }}
        fog={scene as never}
        planet={scene}
      />,
    );
    expect(tracker.totalPutImageData()).toBe(1);
    expect(mainRec.drawImage.mock.calls.length).toBe(1);

    // 相机移动：仅前景刷新，底图不重绘
    rerender(
      <PlanetMinimap
        cameraFovRadius={12}
        cameraLookAt={{ x: 28, y: 24 }}
        fog={scene as never}
        planet={scene}
      />,
    );
    expect(tracker.totalPutImageData()).toBe(1);
    expect(mainRec.drawImage.mock.calls.length).toBe(2);
  });

  it('大图 stride>1（384×256）正确下采样至离屏 ImageData 且单位移动仅重绘前景', () => {
    const tracker = installCanvasTracker();
    const w = 384;
    const h = 256;
    const makeLarge = (unitX: number) => {
      const terrain = Array.from({ length: h }, () => Array.from({ length: w }, () => 'buildable'));
      const visible = Array.from({ length: h }, () => Array.from({ length: w }, () => false));
      const explored = Array.from({ length: h }, () => Array.from({ length: w }, () => false));
      terrain[20][40] = 'water';
      visible[20][40] = true;
      explored[20][40] = true;
      visible[10][unitX] = true;
      explored[10][unitX] = true;
      return {
        planet_id: 'planet-big',
        discovered: true,
        surface: { topology: 'cube_sphere' as const, face_size: 64 },
        map_width: w,
        map_height: h,
        tick: 1,
        terrain,
        visible,
        explored,
        buildings: {},
        units: {
          u1: { id: 'u1', owner_id: 'p1', type: 'mecha', position: { x: unitX, y: 10, z: 0 } },
        },
        resources: [],
      } as unknown as PlanetRenderView;
    };

    const big1 = makeLarge(12);
    const { rerender } = render(<PlanetMinimap fog={big1 as never} planet={big1} />);
    const mainCanvas = screen.getByLabelText('行星缩略地图') as HTMLCanvasElement;
    const mainRec = tracker.getRecordFor(mainCanvas)!;
    const terrainRec = tracker.getTerrainRecord()!;

    // MINI_CSS=180, scale=180/384=0.46875 -> stride=2 -> grid 192×128
    expect(tracker.totalPutImageData()).toBe(1);
    expect(terrainRec.lastImageData!.width).toBe(192);
    expect(terrainRec.lastImageData!.height).toBe(128);
    // tile (40, 20) 映射到 grid (20, 10) 为可见 water (#225b87)
    expect(pixelAt(terrainRec.lastImageData!, 20, 10)).toEqual([34, 91, 135, 255]);
    expect(mainRec.drawImage.mock.calls.length).toBe(1);

    // 同一位置单位 + 新 planet 引用：跳过底图与前景
    const big1Clone = makeLarge(12);
    rerender(<PlanetMinimap fog={big1Clone as never} planet={big1Clone} />);
    expect(tracker.totalPutImageData()).toBe(1);
    expect(mainRec.drawImage.mock.calls.length).toBe(1);

    // 单位移动到 (13, 10) 且 (13, 10) 处为奇坐标（不改采样格迷雾但改前景）：底图不重绘、前景重绘
    const bigMoved = {
      ...big1Clone,
      units: {
        u1: { id: 'u1', owner_id: 'p1', type: 'mecha', position: { x: 40, y: 20, z: 0 } },
      },
    } as unknown as PlanetRenderView;
    rerender(<PlanetMinimap fog={big1Clone as never} planet={bigMoved} />);
    expect(tracker.totalPutImageData()).toBe(1);
    expect(mainRec.drawImage.mock.calls.length).toBe(2);
  });
});

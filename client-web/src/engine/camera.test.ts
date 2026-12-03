import { describe, expect, it } from 'vitest';

import { Camera2D, lerpZoomLog } from '@/engine/camera';

const viewport = { width: 800, height: 600 };

describe('Camera2D', () => {
  it('world/screen 坐标互转', () => {
    const cam = new Camera2D({ x: 100, y: 50, zoom: 2 });
    const screen = cam.worldToScreen(100, 50, viewport);
    expect(screen).toEqual({ x: 400, y: 300 });
    const world = cam.screenToWorld(400, 300, viewport);
    expect(world).toEqual({ x: 100, y: 50 });
    const world2 = cam.screenToWorld(500, 400, viewport);
    expect(world2).toEqual({ x: 150, y: 100 });
  });

  it('panBy 以屏幕像素平移（方向与拖拽相反）', () => {
    const cam = new Camera2D({ x: 0, y: 0, zoom: 2 });
    cam.panBy(20, -10);
    expect(cam.x).toBe(-10);
    expect(cam.y).toBe(5);
  });

  it('zoomAt 保持锚点下的世界点不动', () => {
    const cam = new Camera2D({ x: 0, y: 0, zoom: 1 });
    const before = cam.screenToWorld(600, 200, viewport);
    cam.zoomAt(600, 200, 2, viewport);
    expect(cam.zoom).toBe(2);
    const after = cam.screenToWorld(600, 200, viewport);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });

  it('zoom 受 min/max 钳制', () => {
    const cam = new Camera2D({ x: 0, y: 0, zoom: 1 }, { minZoom: 0.5, maxZoom: 4 });
    cam.zoomAt(400, 300, 100, viewport);
    expect(cam.zoom).toBe(4);
    cam.zoomAt(400, 300, 0.0001, viewport);
    expect(cam.zoom).toBe(0.5);
  });

  it('flyTo 使用对数缩放插值，update 推进直到完成', () => {
    expect(lerpZoomLog(1, 16, 0.5)).toBeCloseTo(4, 6);
    const cam = new Camera2D({ x: 0, y: 0, zoom: 1 });
    // 线性缓动 t=0.5 时对数缩放经过几何中点 sqrt(1*16)=4，而非线性中点 8.5
    cam.flyTo({ x: 100, y: 0, zoom: 16 }, 100, (t) => t);
    expect(cam.animating).toBe(true);
    cam.update(50);
    expect(cam.x).toBeCloseTo(50, 5);
    expect(cam.zoom).toBeCloseTo(4, 5);
    cam.update(100);
    expect(cam.animating).toBe(false);
    expect(cam.x).toBe(100);
    expect(cam.zoom).toBe(16);
  });

  it('panBy/zoomAt/jumpTo 会取消进行中的飞行动画', () => {
    const cam = new Camera2D({ x: 0, y: 0, zoom: 1 });
    cam.flyTo({ x: 100 }, 500);
    cam.panBy(10, 0);
    expect(cam.animating).toBe(false);
    cam.flyTo({ x: 100 }, 500);
    cam.jumpTo({ x: 5 });
    expect(cam.animating).toBe(false);
    expect(cam.x).toBe(5);
  });

  it('可选阻尼平移与锚定缩放：中间帧光标下世界点零漂移，并平滑收敛至目标', () => {
    const cam = new Camera2D({ x: 0, y: 0, zoom: 1 }, { dampingLambda: 14 });
    const anchorBefore = cam.screenToWorld(620, 180, viewport);
    cam.zoomAt(620, 180, 4, viewport);
    expect(cam.animating).toBe(true);
    expect(cam.zoom).toBe(1); // 阻尼模式首帧不跳变

    // 推进多帧，验证每一中间帧锚点世界坐标均零漂移
    for (let i = 0; i < 10; i++) {
      cam.update(16);
      const midAnchor = cam.screenToWorld(620, 180, viewport);
      expect(midAnchor.x).toBeCloseTo(anchorBefore.x, 4);
      expect(midAnchor.y).toBeCloseTo(anchorBefore.y, 4);
    }
    expect(cam.zoom).toBeGreaterThan(1);
    expect(cam.zoom).toBeLessThan(4);

    for (let i = 0; i < 80; i++) cam.update(16);
    expect(cam.animating).toBe(false);
    expect(cam.zoom).toBeCloseTo(4, 4);

    // 阻尼平移平滑收敛
    const beforePanX = cam.x;
    cam.panBy(40, 0);
    expect(cam.animating).toBe(true);
    cam.update(16);
    expect(cam.x).toBeLessThan(beforePanX);
    expect(cam.x).toBeGreaterThan(beforePanX - 10);
    for (let i = 0; i < 80; i++) cam.update(16);
    expect(cam.animating).toBe(false);
    expect(cam.x).toBeCloseTo(beforePanX - 10, 4);
  });

  it('freeze 模式（frozen=true / setFrozen）：flyTo、阻尼平移与阻尼缩放全部瞬时落位', () => {
    const cam = new Camera2D({ x: 0, y: 0, zoom: 1 }, { dampingLambda: 14, frozen: true });
    cam.flyTo({ x: 80, y: -40, zoom: 4 }, 500);
    expect(cam.animating).toBe(false);
    expect(cam.x).toBe(80);
    expect(cam.y).toBe(-40);
    expect(cam.zoom).toBe(4);

    cam.panBySmooth(40, 0);
    expect(cam.animating).toBe(false);
    expect(cam.x).toBe(70);

    // 运行中切换 setFrozen(true) 立刻把未完成阻尼落位
    cam.setFrozen(false);
    cam.zoomAtSmooth(400, 300, 2, viewport);
    expect(cam.animating).toBe(true);
    cam.setFrozen(true);
    expect(cam.animating).toBe(false);
    expect(cam.zoom).toBe(8);
  });
});

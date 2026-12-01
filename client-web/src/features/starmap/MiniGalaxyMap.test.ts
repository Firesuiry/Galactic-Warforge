import { describe, expect, it, vi } from 'vitest';

import type { GalaxyView } from '@shared/types';

import { drawMiniGalaxy, projectGalaxyPoint } from './MiniGalaxyMap';

function makeMockCtx() {
  const ops: string[] = [];
  const gradient = { addColorStop: vi.fn() };
  const ctx = {
    clearRect: vi.fn(() => ops.push('clearRect')),
    fillRect: vi.fn(() => ops.push('fillRect')),
    beginPath: vi.fn(() => ops.push('beginPath')),
    moveTo: vi.fn(() => ops.push('moveTo')),
    lineTo: vi.fn(() => ops.push('lineTo')),
    arc: vi.fn(() => ops.push('arc')),
    stroke: vi.fn(() => ops.push('stroke')),
    fill: vi.fn(() => ops.push('fill')),
    createRadialGradient: vi.fn(() => gradient),
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
  } as unknown as CanvasRenderingContext2D;
  return { ctx, ops, gradient };
}

const sampleGalaxy: GalaxyView = {
  galaxy_id: 'gal-1',
  name: 'Orion',
  discovered: true,
  width: 200,
  height: 150,
  systems: [
    { system_id: 'sys-1', name: 'Aster', discovered: true, star: { type: 'G' }, position: { x: 40, y: 50 } },
    { system_id: 'sys-2', name: 'Boreal', discovered: true, star: { type: 'O' }, position: { x: 140, y: 90 } },
    { system_id: 'sys-3', name: 'Unknown', discovered: false, star: { type: 'M' }, position: { x: 110, y: 30 } },
  ],
};

describe('MiniGalaxyMap 确定性星图绘制', () => {
  it('projectGalaxyPoint 保持坐标落在画布内且确定性', () => {
    const p1 = projectGalaxyPoint(sampleGalaxy, 220, 140);
    const p2 = projectGalaxyPoint(sampleGalaxy, 220, 140);
    for (const sys of sampleGalaxy.systems ?? []) {
      const a = p1(sys.position!.x, sys.position!.y);
      const b = p2(sys.position!.x, sys.position!.y);
      expect(a).toEqual(b);
      expect(a[0]).toBeGreaterThanOrEqual(0);
      expect(a[0]).toBeLessThanOrEqual(220);
      expect(a[1]).toBeGreaterThanOrEqual(0);
      expect(a[1]).toBeLessThanOrEqual(140);
    }
  });

  it('drawMiniGalaxy 绘制底景、网格、双层航线、星芒与活跃星系准星且两次调用完全一致', () => {
    const a = makeMockCtx();
    const b = makeMockCtx();
    drawMiniGalaxy(a.ctx, 220, 140, sampleGalaxy, 'sys-1');
    drawMiniGalaxy(b.ctx, 220, 140, sampleGalaxy, 'sys-1');
    expect(a.ops).toEqual(b.ops);
    expect(a.ops.filter((op) => op === 'arc').length).toBeGreaterThan(8);
    expect(a.ops.filter((op) => op === 'stroke').length).toBeGreaterThan(6);
    expect(a.ctx.globalAlpha).toBe(1);
  });

  it('无星系数据时只清空画布不抛错', () => {
    const m = makeMockCtx();
    drawMiniGalaxy(m.ctx, 220, 140, undefined, null);
    expect(m.ops).toEqual(['clearRect']);
  });
});

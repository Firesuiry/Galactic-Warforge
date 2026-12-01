/**
 * MiniGalaxyMap：总览页左栏的 mini 星图（纯 Canvas2D，不嵌 Pixi · 3A 战术星图升级版）。
 *
 * - 数据复用星图模型（galaxyWorldRect / computeSystemLanes / starColorOf），
 *   渲染深空暗角星云底、极坐标战术网格、双层发光超空间航线、衍射微芒恒星点阵与活跃星系准星环。
 * - 纯静态绘制：无动画、无随机（布局由确定性哈希/近邻规则决定），截图稳定。
 * - 画布随容器尺寸与 DPR 重绘；jsdom 等无布局环境下（clientWidth=0）静默跳过。
 */

import { useEffect, useRef } from 'react';

import type { GalaxyView, SystemRef } from '@shared/types';

import {
  computeSystemLanes,
  galaxyWorldRect,
  starColorOf,
} from '@/features/starmap/model';

const ACCENT_CSS = '#39e6d0';

export interface MiniGalaxyMapProps {
  galaxy: GalaxyView | undefined;
  /** 活跃行星所在恒星系（画 accent 定位环）；未知时传 null。 */
  activeSystemId?: string | null;
}

function starCssColor(system: SystemRef): string {
  const starType = typeof system.star?.type === 'string' ? system.star.type : undefined;
  return `#${starColorOf(starType).toString(16).padStart(6, '0')}`;
}

/** 银河世界坐标 → canvas 坐标投影：保持长宽比 fit 并居中。 */
export function projectGalaxyPoint(
  galaxy: GalaxyView,
  width: number,
  height: number,
): (x: number, y: number) => [number, number] {
  const rect = galaxyWorldRect(galaxy);
  const scale = Math.min(width / rect.width, height / rect.height);
  const offsetX = (width - rect.width * scale) / 2;
  const offsetY = (height - rect.height * scale) / 2;
  return (x, y) => [
    offsetX + (x - rect.x) * scale,
    offsetY + (y - rect.y) * scale,
  ];
}

export function drawMiniGalaxy(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  galaxy: GalaxyView | undefined,
  activeSystemId?: string | null,
): void {
  ctx.clearRect(0, 0, width, height);
  const systems = (galaxy?.systems ?? []).filter((system) => system.position);
  if (!galaxy || systems.length === 0) {
    return;
  }
  const project = projectGalaxyPoint(galaxy, width, height);
  const cx = width * 0.5;
  const cy = height * 0.5;
  const diag = Math.hypot(width, height);

  // 1. 深空星云径向底色（与 Obsidian Glass 视觉统一）
  const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, diag * 0.58);
  bg.addColorStop(0, 'rgba(20, 44, 76, 0.34)');
  bg.addColorStop(0.55, 'rgba(9, 19, 36, 0.22)');
  bg.addColorStop(1, 'rgba(3, 7, 15, 0.08)');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // 2. 极柔和战术极坐标刻度（同心圈 + 细微十字轴线）
  const maxRing = Math.min(width, height) * 0.44;
  ctx.strokeStyle = 'rgba(100, 178, 224, 0.085)';
  ctx.lineWidth = 0.8;
  for (const frac of [0.5, 0.95]) {
    ctx.beginPath();
    ctx.arc(cx, cy, maxRing * frac, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(cx - maxRing, cy);
  ctx.lineTo(cx + maxRing, cy);
  ctx.moveTo(cx, cy - maxRing);
  ctx.lineTo(cx, cy + maxRing);
  ctx.stroke();

  // 3. 星座超空间航线（双层：柔晕 + 精细航道，区分已探明与边境）
  const discoveredIds = new Set(systems.filter((s) => s.discovered).map((s) => s.system_id));
  const lanes = computeSystemLanes(systems);
  lanes.forEach((lane) => {
    const [x1, y1] = project(lane.from.x, lane.from.y);
    const [x2, y2] = project(lane.to.x, lane.to.y);
    const explored = discoveredIds.has(lane.fromId) && discoveredIds.has(lane.toId);
    ctx.strokeStyle = explored ? 'rgba(66, 176, 255, 0.10)' : 'rgba(72, 118, 168, 0.05)';
    ctx.lineWidth = explored ? 2.6 : 1.6;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();

    ctx.strokeStyle = explored ? 'rgba(126, 222, 255, 0.30)' : 'rgba(104, 152, 198, 0.13)';
    ctx.lineWidth = explored ? 0.95 : 0.7;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  });

  // 4. 恒星发光点阵：光谱晕 + 精致十字微芒 + 白热星核；未探明星系压暗
  systems.forEach((system) => {
    const position = system.position!;
    const [x, y] = project(position.x, position.y);
    const color = starCssColor(system);
    const glowR = system.discovered ? 8.5 : 5.5;
    ctx.globalAlpha = system.discovered ? 1 : 0.34;

    const glow = ctx.createRadialGradient(x, y, 0, x, y, glowR);
    glow.addColorStop(0, color);
    glow.addColorStop(0.45, color);
    glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(x, y, glowR, 0, Math.PI * 2);
    ctx.fill();

    if (system.discovered) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.75;
      ctx.globalAlpha = 0.45;
      ctx.beginPath();
      ctx.moveTo(x - 5.2, y);
      ctx.lineTo(x + 5.2, y);
      ctx.moveTo(x, y - 5.2);
      ctx.lineTo(x, y + 5.2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, system.discovered ? 2.4 : 1.6, 0, Math.PI * 2);
    ctx.fill();

    if (system.discovered) {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(x, y, 1.05, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  });

  // 5. 活跃行星所在恒星系：发光定位环 + 4 向战术刻度线
  if (activeSystemId) {
    const active = systems.find((system) => system.system_id === activeSystemId);
    if (active?.position) {
      const [x, y] = project(active.position.x, active.position.y);
      const halo = ctx.createRadialGradient(x, y, 6, x, y, 14);
      halo.addColorStop(0, 'rgba(57, 230, 208, 0.24)');
      halo.addColorStop(1, 'rgba(57, 230, 208, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(x, y, 14, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = ACCENT_CSS;
      ctx.lineWidth = 1.35;
      ctx.beginPath();
      ctx.arc(x, y, 9.5, 0, Math.PI * 2);
      ctx.stroke();

      ctx.lineWidth = 1.1;
      for (let q = 0; q < 4; q += 1) {
        const a = q * (Math.PI / 2);
        ctx.beginPath();
        ctx.moveTo(x + Math.cos(a) * 7.5, y + Math.sin(a) * 7.5);
        ctx.lineTo(x + Math.cos(a) * 12.2, y + Math.sin(a) * 12.2);
        ctx.stroke();
      }
    }
  }
}

export function MiniGalaxyMap({ galaxy, activeSystemId }: MiniGalaxyMapProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    const draw = () => {
      const width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width <= 0 || height <= 0) {
        return;
      }
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        return;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawMiniGalaxy(ctx, width, height, galaxy, activeSystemId);
    };

    draw();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => draw());
      observer.observe(canvas);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', draw);
    return () => window.removeEventListener('resize', draw);
  }, [galaxy, activeSystemId]);

  return <canvas ref={canvasRef} className="mini-galaxy-map" aria-hidden="true" />;
}

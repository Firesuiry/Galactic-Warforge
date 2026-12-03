/**
 * DSP 悬停遥测卡片（PlanetHoverTip）：
 * - 内容随 hoveredTile（已节流）变化；位置直接写 DOM transform 跟随鼠标，不触发高频 React 重渲染；
 * - 支持丰富 DSP 遥测字段（配方、供电状态、库存摘要、开采矿种、快捷提示 Q 吸取 · X 拆除）；
 * - 指针移动与 info 内容变化均执行统一的容器边界钳制（修复旧版 info 变化时越界裁切缺陷）。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import type { HoverInfo } from '@/features/planet-map/hover-info';

export interface RichHoverInfo extends HoverInfo {
  recipeName?: string;
  powerStatus?: string;
  storageSummary?: string;
  miningOre?: string;
  actionHints?: readonly string[];
}

export interface PlanetHoverTipProps {
  info: RichHoverInfo | null;
  /** 监听 pointermove 的地图容器（提示框相对它定位）。 */
  containerRef: RefObject<HTMLElement | null>;
}

const EDGE_PAD = 6;

/** 计算容器边界钳制后的悬停卡片位置（优先右下，触边翻转，并钳制在容器内）。 */
export function clampHoverTipPosition(
  point: { x: number; y: number },
  tipWidth: number,
  tipHeight: number,
  containerWidth: number,
  containerHeight: number,
): { x: number; y: number } {
  let x = point.x + 16;
  let y = point.y + 18;

  if (containerWidth > 0 && x + tipWidth > containerWidth - EDGE_PAD) {
    x = point.x - 12 - tipWidth;
  }
  if (containerHeight > 0 && y + tipHeight > containerHeight - EDGE_PAD) {
    y = point.y - 10 - tipHeight;
  }

  const maxX = containerWidth > 0 ? Math.max(EDGE_PAD, containerWidth - tipWidth - EDGE_PAD) : x;
  const maxY = containerHeight > 0 ? Math.max(EDGE_PAD, containerHeight - tipHeight - EDGE_PAD) : y;

  return {
    x: Math.round(Math.max(EDGE_PAD, Math.min(x, maxX))),
    y: Math.round(Math.max(EDGE_PAD, Math.min(y, maxY))),
  };
}

function isPowerWarning(status: string): boolean {
  return /断电|缺电|不足|离线|无电|停机/.test(status);
}

export function PlanetHoverTip({ info, containerRef }: PlanetHoverTipProps) {
  const tipRef = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);

  const place = useCallback(() => {
    const tip = tipRef.current;
    const point = pointer.current;
    const container = containerRef.current;
    if (!tip || !point || !container) return;
    const clamped = clampHoverTipPosition(
      point,
      tip.offsetWidth,
      tip.offsetHeight,
      container.clientWidth,
      container.clientHeight,
    );
    tip.style.transform = `translate(${clamped.x}px, ${clamped.y}px)`;
  }, [containerRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    const move = (event: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      pointer.current = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      place();
    };
    const leave = () => { pointer.current = null; };
    container.addEventListener('pointermove', move);
    container.addEventListener('pointerleave', leave);
    return () => {
      container.removeEventListener('pointermove', move);
      container.removeEventListener('pointerleave', leave);
    };
  }, [containerRef, place]);

  // 内容变更后（尺寸可能拉宽/增高）在绘制前立即重算边界钳制，避免贴边溢出。
  useLayoutEffect(() => {
    place();
  }, [info, place]);

  if (!info) return null;

  const hasChips = Boolean(info.miningOre || info.recipeName || info.powerStatus || info.storageSummary);
  const hints = info.actionHints && info.actionHints.length > 0 ? info.actionHints : null;

  return (
    <div className={`planet-hover-tip${info.faction ? ` planet-hover-tip--${info.faction}` : ''}`} ref={tipRef} role="tooltip">
      <div className="planet-hover-tip__head">
        <strong>{info.title}</strong>
        {info.ownerLabel ? (
          <span className={`planet-hover-tip__owner${info.faction ? ` planet-hover-tip__owner--${info.faction}` : ''}`}>
            {info.ownerLabel}
          </span>
        ) : null}
      </div>
      {info.detail ? <small className="planet-hover-tip__detail">{info.detail}</small> : null}
      {hasChips ? (
        <div className="planet-hover-tip__chips" data-testid="planet-hover-tip-chips">
          {info.miningOre ? (
            <span className="planet-hover-tip__chip planet-hover-tip__chip--ore">开采 · {info.miningOre}</span>
          ) : null}
          {info.recipeName ? (
            <span className="planet-hover-tip__chip planet-hover-tip__chip--recipe">配方 · {info.recipeName}</span>
          ) : null}
          {info.powerStatus ? (
            <span className={`planet-hover-tip__chip ${isPowerWarning(info.powerStatus) ? 'planet-hover-tip__chip--power-warn' : 'planet-hover-tip__chip--power'}`}>
              {info.powerStatus}
            </span>
          ) : null}
          {info.storageSummary ? (
            <span className="planet-hover-tip__chip planet-hover-tip__chip--storage">库存 · {info.storageSummary}</span>
          ) : null}
        </div>
      ) : null}
      {hints ? (
        <div className="planet-hover-tip__hints" data-testid="planet-hover-tip-hints">
          {hints.map((hint, index) => (
            <span className="planet-hover-tip__hint" key={`${index}-${hint}`}>
              {hint}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

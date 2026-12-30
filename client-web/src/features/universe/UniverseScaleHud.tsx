import { useEffect } from 'react';

import {
  isUniverseTransitionFrozen,
  prefersReducedMotion,
  useUniverseTransitionStore,
} from './scale-transition';

const TRANSITION_OVERLAY_MS = 280;

/**
 * 三层宇宙无缝缩放的轻量化 HUD：
 * 1. 边界蓄力进度胶囊（仅在越界蓄力 > 8% 时克制浮现，松手自动淡出）；
 * 2. 切层瞬间 260ms 深空径向缩放微晕（GPU transform/opacity，无白屏闪跳，?freeze=1 禁用）。
 */
export function UniverseScaleHud() {
  const chargeHud = useUniverseTransitionStore((s) => s.chargeHud);
  const effect = useUniverseTransitionStore((s) => s.effect);
  const clearEffect = useUniverseTransitionStore((s) => s.clearEffect);

  useEffect(() => {
    if (!effect) return undefined;
    const seq = effect.seq;
    const timer = window.setTimeout(() => clearEffect(seq), TRANSITION_OVERLAY_MS);
    return () => window.clearTimeout(timer);
  }, [effect, clearEffect]);

  if (isUniverseTransitionFrozen()) return null;

  const showCharge = chargeHud !== null && chargeHud.progress > 0.08;
  const showEffect = effect !== null && !prefersReducedMotion();

  return (
    <>
      {showEffect ? (
        <div
          key={effect.seq}
          className={`universe-warp-veil universe-warp-veil--${effect.direction}`}
          aria-hidden="true"
        />
      ) : null}
      {showCharge ? (
        <div
          className={`universe-scale-charge universe-scale-charge--${chargeHud.direction}`}
          role="status"
          aria-live="polite"
          data-testid="universe-scale-charge"
        >
          <span className="universe-scale-charge__label">{chargeHud.label}</span>
          <span className="universe-scale-charge__track" aria-hidden="true">
            <span
              className="universe-scale-charge__fill"
              style={{ transform: `scaleX(${Math.max(0.05, Math.min(1, chargeHud.progress))})` }}
            />
          </span>
        </div>
      ) : null}
    </>
  );
}

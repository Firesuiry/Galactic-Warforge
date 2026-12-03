/**
 * DSP 风格屏幕投影建造反馈浮字（FloatingBuildFeedback）：
 * - 在操作点上方轻量上浮淡出（"+1 风力涡轮机" / "-6 铁块" / "已吸取：风力涡轮机" / "已拆除 ×3"）；
 * - `?freeze=1` 或 `frozen === true` 时彻底抑制渲染，保证截图测试 100% 确定性；
 * - 支持两种接入方式：外部通过 `items` 声明式传入，或由 `useFloatingFeedbackStore` 推送。
 */

import { create } from 'zustand';

export type FloatingFeedbackTone = 'build' | 'cost' | 'pipette' | 'demolish' | 'error';

export interface FloatingFeedbackItem {
  id: string;
  /** 相对地图容器的屏幕 X 坐标（px）。 */
  x: number;
  /** 相对地图容器的屏幕 Y 坐标（px）。 */
  y: number;
  /** 主文案，如 "+1 风力涡轮机" / "已吸取：风力涡轮机" / "已拆除 ×3"。 */
  text: string;
  /** 可选次行，如 "-6 铁块 · -1 齿轮"。 */
  subtext?: string;
  tone?: FloatingFeedbackTone;
  /** 同点连发时的竖向错位索引（避免多条浮字完全叠在一起）。 */
  stackIndex?: number;
}

export interface PushFloatingFeedbackInput {
  x: number;
  y: number;
  text: string;
  subtext?: string;
  tone?: FloatingFeedbackTone;
  /** 自动清理时长（ms），默认 1100ms（略大于 CSS 950ms 动画）。 */
  ttlMs?: number;
}

interface FloatingFeedbackStoreState {
  items: FloatingFeedbackItem[];
  push: (input: PushFloatingFeedbackInput) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

const MAX_FLOATING_ITEMS = 12;
const DEFAULT_TTL_MS = 1100;
let feedbackCounter = 0;

function isUrlFrozen(): boolean {
  return typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('freeze');
}

export const useFloatingFeedbackStore = create<FloatingFeedbackStoreState>()((set, get) => ({
  items: [],
  push: (input) => {
    feedbackCounter += 1;
    const id = `fb-${feedbackCounter}`;
    const existingNear = get().items.filter(
      (item) => Math.hypot(item.x - input.x, item.y - input.y) < 36,
    );
    const nextItem: FloatingFeedbackItem = {
      id,
      x: input.x,
      y: input.y,
      text: input.text,
      subtext: input.subtext,
      tone: input.tone ?? 'build',
      stackIndex: existingNear.length,
    };
    set((state) => ({
      items: [...state.items, nextItem].slice(-MAX_FLOATING_ITEMS),
    }));
    const ttl = input.ttlMs ?? DEFAULT_TTL_MS;
    if (ttl > 0 && typeof window !== 'undefined') {
      window.setTimeout(() => {
        get().dismiss(id);
      }, ttl);
    }
    return id;
  },
  dismiss: (id) => {
    set((state) => ({
      items: state.items.filter((item) => item.id !== id),
    }));
  },
  clear: () => {
    set({ items: [] });
  },
}));

export interface FloatingBuildFeedbackProps {
  /** 外部声明式列表；不传时自动订阅 `useFloatingFeedbackStore`。 */
  items?: readonly FloatingFeedbackItem[];
  /** 为 true 时完全不渲染（?freeze=1 截图冻结口径）；缺省自动检测 URL ?freeze。 */
  frozen?: boolean;
  /** 单条浮字 CSS 动画结束回调。 */
  onItemComplete?: (id: string) => void;
}

export function FloatingBuildFeedback({ items, frozen, onItemComplete }: FloatingBuildFeedbackProps) {
  const storeItems = useFloatingFeedbackStore((state) => state.items);
  const dismiss = useFloatingFeedbackStore((state) => state.dismiss);
  const isFrozen = frozen ?? isUrlFrozen();
  const list = items ?? storeItems;

  if (isFrozen || list.length === 0) {
    return null;
  }

  return (
    <div
      aria-hidden="true"
      className="floating-build-feedback"
      data-testid="floating-build-feedback"
    >
      {list.map((item) => {
        const tone = item.tone ?? 'build';
        const offsetY = (item.stackIndex ?? 0) * 24;
        return (
          <div
            className={`floating-build-feedback__item floating-build-feedback__item--${tone}`}
            data-feedback-tone={tone}
            key={item.id}
            onAnimationEnd={() => {
              if (onItemComplete) {
                onItemComplete(item.id);
              } else if (!items) {
                dismiss(item.id);
              }
            }}
            style={{
              left: `${Math.round(item.x)}px`,
              top: `${Math.round(item.y - offsetY)}px`,
            }}
          >
            <span className="floating-build-feedback__text">{item.text}</span>
            {item.subtext ? (
              <span className="floating-build-feedback__sub">{item.subtext}</span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

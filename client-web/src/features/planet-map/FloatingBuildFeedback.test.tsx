import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FloatingBuildFeedback,
  useFloatingFeedbackStore,
  type FloatingFeedbackItem,
} from '@/features/planet-map/FloatingBuildFeedback';

describe('FloatingBuildFeedback', () => {
  beforeEach(() => {
    useFloatingFeedbackStore.getState().clear();
  });

  it('渲染屏幕投影建造、吸取、拆除反馈徽章并在动画结束时回调', () => {
    const onComplete = vi.fn();
    const items: FloatingFeedbackItem[] = [
      { id: '1', x: 320, y: 240, text: '+1 风力涡轮机', subtext: '-6 铁块', tone: 'build' },
      { id: '2', x: 400, y: 260, text: '已吸取：风力涡轮机', tone: 'pipette' },
      { id: '3', x: 480, y: 280, text: '已拆除 ×3', tone: 'demolish' },
    ];
    render(<FloatingBuildFeedback frozen={false} items={items} onItemComplete={onComplete} />);

    const container = screen.getByTestId('floating-build-feedback');
    expect(container).toHaveTextContent('+1 风力涡轮机');
    expect(container).toHaveTextContent('-6 铁块');
    expect(container).toHaveTextContent('已吸取：风力涡轮机');
    expect(container).toHaveTextContent('已拆除 ×3');

    const firstBadge = container.querySelector('[data-feedback-tone="build"]')!;
    fireEvent.animationEnd(firstBadge);
    expect(onComplete).toHaveBeenCalledWith('1');
  });

  it('frozen === true 时完全抑制渲染（?freeze=1 确定性保障）', () => {
    const items: FloatingFeedbackItem[] = [
      { id: '1', x: 100, y: 100, text: '+1 采矿机', tone: 'build' },
    ];
    render(<FloatingBuildFeedback frozen items={items} />);
    expect(screen.queryByTestId('floating-build-feedback')).not.toBeInTheDocument();
  });

  it('未传 items 时自动联动 useFloatingFeedbackStore', () => {
    render(<FloatingBuildFeedback frozen={false} />);
    expect(screen.queryByTestId('floating-build-feedback')).not.toBeInTheDocument();

    act(() => {
      useFloatingFeedbackStore.getState().push({
        x: 200,
        y: 180,
        text: '+1 传送带 Mk.I',
        subtext: '-2 铁块',
        tone: 'build',
        ttlMs: 0,
      });
    });

    const container = screen.getByTestId('floating-build-feedback');
    expect(container).toHaveTextContent('+1 传送带 Mk.I');
    expect(container).toHaveTextContent('-2 铁块');

    const badge = container.querySelector('.floating-build-feedback__item')!;
    fireEvent.animationEnd(badge);
    expect(screen.queryByTestId('floating-build-feedback')).not.toBeInTheDocument();
  });
});

import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_HOTKEY_GROUPS,
  HotkeyCheatsheetModal,
} from '@/features/planet-map/HotkeyCheatsheetModal';
import { resetPlanetViewStore, usePlanetViewStore } from '@/features/planet-map/store';

describe('HotkeyCheatsheetModal', () => {
  beforeEach(() => {
    resetPlanetViewStore();
  });

  it('open=false 时不渲染', () => {
    render(<HotkeyCheatsheetModal open={false} />);
    expect(screen.queryByTestId('hotkey-cheatsheet-modal')).not.toBeInTheDocument();
  });

  it('默认分组展示相机、DSP 建造、传送带与战术快捷键及 <kbd> 键帽', () => {
    render(<HotkeyCheatsheetModal open />);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    for (const group of DEFAULT_HOTKEY_GROUPS) {
      expect(dialog).toHaveTextContent(group.title);
    }
    const kbds = dialog.querySelectorAll('kbd');
    expect(kbds.length).toBeGreaterThan(15);
    expect(dialog).toHaveTextContent('F1–F8');
    expect(dialog).toHaveTextContent('吸管吸取');
  });

  it('支持自定义 groups 属性并兼容字符串键帽与 description 字段', () => {
    render(
      <HotkeyCheatsheetModal
        groups={[
          {
            id: 'custom',
            title: '自定义测试组',
            items: [{ keys: 'Ctrl + K / Alt + K', description: '打开命令面板' }],
          },
        ]}
        open
      />,
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('自定义测试组');
    expect(dialog).toHaveTextContent('打开命令面板');
    const keyTexts = [...dialog.querySelectorAll('.hotkey-modal__list kbd')].map((el) => el.textContent);
    expect(keyTexts).toEqual(['Ctrl + K', 'Alt + K']);
  });

  it('Esc 键、点击遮罩、点击关闭按钮均关闭模态框，点击内部卡片不关闭', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<HotkeyCheatsheetModal onClose={onClose} open />);

    // 点击卡片内部不关闭
    await user.click(screen.getByTestId('hotkey-cheatsheet-modal'));
    expect(onClose).not.toHaveBeenCalled();

    // 点击遮罩关闭
    await user.click(screen.getByTestId('hotkey-cheatsheet-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);

    // 按 Esc 关闭
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);

    // 点关闭按钮关闭
    await user.click(screen.getByRole('button', { name: '关闭快捷键速查表' }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('未传 open/onClose 时自动联动 store.hotkeyHelpOpen', () => {
    render(<HotkeyCheatsheetModal />);
    expect(screen.queryByTestId('hotkey-cheatsheet-modal')).not.toBeInTheDocument();

    act(() => {
      usePlanetViewStore.getState().setHotkeyHelpOpen(true);
    });
    expect(screen.getByTestId('hotkey-cheatsheet-modal')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(usePlanetViewStore.getState().hotkeyHelpOpen).toBe(false);
    expect(screen.queryByTestId('hotkey-cheatsheet-modal')).not.toBeInTheDocument();
  });
});

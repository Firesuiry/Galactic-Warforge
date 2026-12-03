/**
 * 黑曜石玻璃快捷键速查模态框（? 键呼出）：
 * - 分组展示相机导航、DSP 建造/拆除、传送带/分拣器、RTS 战术编队快捷键；
 * - 独立可编译（内置 DEFAULT_HOTKEY_GROUPS），同时支持外部传入自定义 `groups`；
 * - Esc 或点击遮罩关闭，不传 open/onClose 时自动联动 store.hotkeyHelpOpen。
 */

import { Keyboard, X } from 'lucide-react';
import { useEffect, useId } from 'react';

import { usePlanetViewStore } from '@/features/planet-map/store';

export interface HotkeyLegendItem {
  /** 键帽文案：字符串（支持 " / " 或 " + " 自动拆分为独立键帽）或字符串数组。 */
  keys: string | readonly string[];
  /** 简短中文说明（与 description 二选一兼容）。 */
  label?: string;
  description?: string;
}

export interface HotkeyLegendGroup {
  id?: string;
  title: string;
  items: readonly HotkeyLegendItem[];
}

export const DEFAULT_HOTKEY_GROUPS: readonly HotkeyLegendGroup[] = [
  {
    id: 'camera',
    title: '相机与视图',
    items: [
      { keys: ['W', 'A', 'S', 'D'], label: '球面平滑漫游（方向键通用）' },
      { keys: ['Q', 'E'], label: '旋转相机航向（未悬停建筑时）' },
      { keys: ['右键拖拽', '中键拖拽'], label: '自由俯仰与轨道环视' },
      { keys: ['滚轮'], label: '光标锚定缩放（地表 ↔ 轨道）' },
      { keys: ['Space'], label: '平滑聚焦基地 / 机甲' },
      { keys: ['F'], label: '平滑聚焦当前选中目标' },
      { keys: ['M'], label: '切换地表 / 全球轨道视角' },
      { keys: ['V'], label: '切换行星 / 恒星系视图' },
    ],
  },
  {
    id: 'construction',
    title: 'DSP 建造与拆除',
    items: [
      { keys: ['F1–F8'], label: '切换建造分类页签（Alt+1–9 通用）' },
      { keys: ['1–9'], label: '直接选取当前分类第 1–9 号建筑' },
      { keys: ['R', 'Shift+R'], label: '顺时针 / 逆时针旋转 90°' },
      { keys: ['Shift+拖拽'], label: '直线连续建造（自动间距）' },
      { keys: ['Q', '中键'], label: '吸管吸取（复制建筑 + 朝向 + 配方）' },
      { keys: ['X', 'Delete'], label: '切换拆除模式 / 拆除选中建筑' },
      { keys: ['右键', 'Esc'], label: '逐层取消当前模式' },
    ],
  },
  {
    id: 'logistics',
    title: '传送带与分拣器',
    items: [
      { keys: ['左键拖拽'], label: '传送带正交 L 型连续铺设' },
      { keys: ['Tab'], label: '翻转传送带 L 型拐角方向' },
      { keys: ['PageUp', 'PageDown'], label: '升降传送带目标高度（0–4 层）' },
      { keys: ['拖拽连接'], label: '分拣器一手连接 源 → 目标' },
    ],
  },
  {
    id: 'rts',
    title: '战术指令与编队',
    items: [
      { keys: ['Shift+左键拖拽'], label: '框选己方作战单位' },
      { keys: ['Ctrl+1–9'], label: '保存当前单位编队' },
      { keys: ['1–9'], label: '选取已绑编队（双击平滑飞往）' },
      { keys: ['右键'], label: '选中单位时情境移动 / 攻击' },
      { keys: ['A', 'P', 'G'], label: '攻击移动 / 巡逻 / 守卫' },
      { keys: ['S', 'H'], label: '停止行动 / 坚守阵地' },
      { keys: ['?'], label: '打开或关闭本快捷键速查表' },
    ],
  },
];

export interface HotkeyCheatsheetModalProps {
  /** 是否打开；不传时自动读取 store.hotkeyHelpOpen。 */
  open?: boolean;
  /** 关闭回调；不传时自动调用 store.setHotkeyHelpOpen(false)。 */
  onClose?: () => void;
  /** 分组快捷键清单；不传时使用内置 DEFAULT_HOTKEY_GROUPS。 */
  groups?: readonly HotkeyLegendGroup[];
}

function normalizeKeys(keys: string | readonly string[]): string[] {
  if (Array.isArray(keys)) {
    return keys.filter((key): key is string => typeof key === 'string' && key.trim().length > 0);
  }
  const raw = String(keys).trim();
  if (!raw) return [];
  return raw.split(/\s*\/\s*/).filter(Boolean);
}

export function HotkeyCheatsheetModal({ open, onClose, groups }: HotkeyCheatsheetModalProps) {
  const storeOpen = usePlanetViewStore((state) => state.hotkeyHelpOpen);
  const setStoreOpen = usePlanetViewStore((state) => state.setHotkeyHelpOpen);
  const titleId = useId();

  const isOpen = open ?? storeOpen;
  const close = onClose ?? (() => setStoreOpen(false));
  const legendGroups = groups && groups.length > 0 ? groups : DEFAULT_HOTKEY_GROUPS;

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [isOpen, close]);

  if (!isOpen) {
    return null;
  }

  return (
    <div
      className="hotkey-modal__backdrop"
      data-testid="hotkey-cheatsheet-backdrop"
      onClick={close}
      role="presentation"
    >
      <div
        aria-labelledby={titleId}
        aria-modal="true"
        className="hotkey-modal"
        data-testid="hotkey-cheatsheet-modal"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
      >
        <header className="hotkey-modal__header">
          <div className="hotkey-modal__title-wrap">
            <Keyboard aria-hidden="true" className="hotkey-modal__icon" size={18} strokeWidth={1.9} />
            <div>
              <h2 id={titleId}>操作快捷键速查</h2>
              <p className="hotkey-modal__subtitle">DSP 工业建造 · 轨道球面相机 · 战术编队</p>
            </div>
          </div>
          <button
            aria-label="关闭快捷键速查表"
            className="hotkey-modal__close"
            onClick={close}
            title="关闭 (Esc)"
            type="button"
          >
            <X aria-hidden="true" size={16} strokeWidth={2} />
          </button>
        </header>

        <div className="hotkey-modal__grid">
          {legendGroups.map((group, groupIndex) => (
            <section className="hotkey-modal__group" key={group.id ?? `${group.title}-${groupIndex}`}>
              <h3 className="hotkey-modal__group-title">{group.title}</h3>
              <ul className="hotkey-modal__list">
                {group.items.map((item, itemIndex) => {
                  const keyList = normalizeKeys(item.keys);
                  const text = item.label ?? item.description ?? '';
                  return (
                    <li className="hotkey-modal__row" key={`${itemIndex}-${text}`}>
                      <span className="hotkey-modal__desc">{text}</span>
                      <span className="hotkey-modal__keys">
                        {keyList.map((keyText, keyIndex) => (
                          <kbd className="hotkey-modal__kbd" key={`${keyIndex}-${keyText}`}>
                            {keyText}
                          </kbd>
                        ))}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>

        <footer className="hotkey-modal__footer">
          <span>按 <kbd className="hotkey-modal__kbd">?</kbd> 或 <kbd className="hotkey-modal__kbd">Esc</kbd> 关闭</span>
        </footer>
      </div>
    </div>
  );
}

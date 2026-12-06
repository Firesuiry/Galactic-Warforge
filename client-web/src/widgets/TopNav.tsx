import { useEffect, useRef, useState } from 'react';

import type { CatalogView, ItemInventory } from '@shared/types';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, ChartColumn, Cpu, Flag, FlaskConical, Hourglass, Monitor, Orbit, Rewind, Save, Settings, Swords, TriangleAlert, Users, Volume2, VolumeX, type LucideIcon } from 'lucide-react';
import { NavLink, useNavigate } from 'react-router-dom';

import { Icon } from '@/common/Icon';
import { getMix, isMuted, setMix, setMuted, sfx, type MixBus, type MixSettings } from '@/engine/audio';
import {
  PLANET_RENDER_QUALITIES,
  PLANET_RENDER_QUALITY_META,
  readPlanetRenderQuality,
  setPlanetRenderQuality,
  subscribePlanetRenderQuality,
  type PlanetRenderQuality,
} from '@/features/planet-map/three/render-quality';
import { isPowerAlertType } from '@/features/notifications/event-toasts';
import { formatInventorySummary, inventoryStackRows, pickKeyItems } from '@/features/inventory-summary';
import { mechaSlotUsage, selectMyMecha } from '@/features/mecha/model';
import { getItemDisplayName } from '@/features/planet-map/model';
import { getFixtureScenario, isFixtureServerUrl, parseFixtureIdFromServerUrl } from '@/fixtures';
import { NotificationBell } from '@/features/notifications/NotificationBell';
import { CreditsDialog } from '@/widgets/CreditsDialog';
import { useShellAlerts } from '@/features/production-alerts-query';
import { useApiClient } from '@/hooks/use-api-client';
import { useSessionSnapshot } from '@/hooks/use-session';
import { translateUi } from '@/i18n/translate';
import { useSessionStore } from '@/stores/session';

const MENU_ITEMS: ReadonlyArray<{ to: string; icon: LucideIcon; label: string }> = [
  { to: '/overview', icon: ChartColumn, label: '总览' },
  { to: '/galaxy', icon: Orbit, label: '星图' },
  { to: '/tech', icon: FlaskConical, label: '科技' },
  { to: '/war', icon: Swords, label: '战争' },
  { to: '/agents', icon: Bot, label: '智能体' },
  { to: '/lobby', icon: Users, label: '对局' },
  { to: '/settlement', icon: Flag, label: '结算' },
  { to: '/replay', icon: Rewind, label: '回放' },
];

export function TopNav() {
  const client = useApiClient();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const session = useSessionSnapshot();
  const clearSession = useSessionStore((state) => state.clearSession);
  const fixtureId = parseFixtureIdFromServerUrl(session.serverUrl);
  const fixtureScenario = fixtureId ? getFixtureScenario(fixtureId) : null;
  const [saveMessage, setSaveMessage] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [qualityOpen, setQualityOpen] = useState(false);
  const [creditsOpen, setCreditsOpen] = useState(false);
  const [audioMuted, setAudioMuted] = useState(() => isMuted());
  const [mix, setMixState] = useState<MixSettings>(() => getMix());
  const [renderQuality, setRenderQualityState] = useState<PlanetRenderQuality>(() => readPlanetRenderQuality());
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const qualityRef = useRef<HTMLDivElement | null>(null);

  // 与行星页/告警条共享 summary 与 stats 缓存键，消除同源重复轮询；壳层以 10s 兜底刷新。
  const summaryQuery = useQuery({
    queryKey: ['summary', session.serverUrl, session.playerId],
    queryFn: () => client.fetchSummary(),
    enabled: Boolean(session.playerId),
    refetchInterval: 10_000,
    staleTime: 4_000,
  });

  const catalogQuery = useQuery({
    queryKey: ['catalog', session.serverUrl, session.playerId],
    queryFn: () => client.fetchCatalog(),
    enabled: Boolean(session.playerId),
    staleTime: 5 * 60 * 1000,
  });

  const statsQuery = useQuery({
    queryKey: ['stats', session.serverUrl, session.playerId],
    queryFn: () => client.fetchStats(),
    enabled: Boolean(session.playerId),
    refetchInterval: 10_000,
    staleTime: 4_000,
  });

  // 产线告警快照：与警报条共用同一份 hook（key/limit/过滤都只有一处定义）。
  const alerts = useShellAlerts().alerts;

  const saveMutation = useMutation({
    mutationFn: () => client.sendSave({ reason: 'manual' }),
    onSuccess: (result) => {
      setSaveMessage(`已保存到 tick ${result.tick}`);
    },
    onError: (error) => {
      setSaveMessage(error instanceof Error ? error.message : '保存失败');
    },
  });

  useEffect(() => subscribePlanetRenderQuality(setRenderQualityState), []);

  useEffect(() => {
    setSaveMessage('');
    setSettingsOpen(false);
    setQualityOpen(false);
  }, [session.playerId, session.playerKey, session.serverUrl]);

  useEffect(() => {
    if (!settingsOpen && !qualityOpen) {
      return undefined;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (settingsOpen && !settingsRef.current?.contains(target)) {
        setSettingsOpen(false);
      }
      if (qualityOpen && !qualityRef.current?.contains(target)) {
        setQualityOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSettingsOpen(false);
        setQualityOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [settingsOpen, qualityOpen]);

  function handleLogout() {
    clearSession();
    queryClient.clear();
    navigate('/login', { replace: true });
  }

  function handleSave() {
    setSaveMessage('');
    saveMutation.mutate();
  }

  function handleMixChange(bus: MixBus, value: number) {
    setMix({ [bus]: value });
    setMixState(getMix());
  }

  function handleQualityChange(next: PlanetRenderQuality) {
    setPlanetRenderQuality(next);
    sfx.uiClick();
  }

  function handleToggleMute() {
    const next = !audioMuted;
    setMuted(next);
    setAudioMuted(next);
    // 解除静音时播一声 tick 确认（本次点击的捕获阶段已完成 audio unlock）；
    // 静音时不播——主增益已归零，播了也听不见
    if (!next) {
      sfx.uiClick();
    }
  }

  const currentPlayer = summaryQuery.data?.players?.[session.playerId];
  // 背包读「我的机甲」（契约 §7.3）：summary.players[me].mechas 里 operator = 自己。
  const myMecha = selectMyMecha(summaryQuery.data, session.playerId);
  const inventorySummary = formatInventorySummary(myMecha?.inventory);
  const energyStats = statsQuery.data?.energy_stats;
  const powerGeneration = energyStats?.generation;
  const powerConsumption = energyStats?.consumption;
  const powerDelta =
    typeof powerGeneration === 'number' && typeof powerConsumption === 'number'
      ? powerGeneration - powerConsumption
      : null;
  const powerClass = powerDelta == null ? '' : powerDelta >= 0 ? 'top-nav__chip--good' : 'top-nav__chip--danger';
  const powerPulse = powerDelta != null && powerDelta < 0 ? ' top-nav__chip--pulse' : '';
  const saveDisabled = isFixtureServerUrl(session.serverUrl) || saveMutation.isPending;

  // 缺电建筑：按 building_id 去重统计断电类告警（试玩报告 F——需要一眼看出  // 有几座建筑缺电，而不是被产线吞吐类告警稀释）。保留每座建筑的**首条**告警
  // （通常带更多 details）用于点击定位。
  const unpoweredByBuilding = new Map<string, (typeof alerts)[number]>();
  for (const alert of alerts) {
    if (isPowerAlertType(alert.alert_type) && !unpoweredByBuilding.has(alert.building_id)) {
      unpoweredByBuilding.set(alert.building_id, alert);
    }
  }
  const unpoweredAlerts = [...unpoweredByBuilding.values()];
  const unpoweredCount = unpoweredAlerts.length;
  const powerAlerting = unpoweredCount > 0;
  // 缺电告警或电力赤字都进 danger/pulse 态（沿用既有 chip 风格）
  const powerDeficit = powerDelta != null && powerDelta < 0;
  const powerChipClass = powerAlerting || powerDeficit ? 'top-nav__chip--danger' : powerClass;
  const powerChipPulse = powerAlerting || powerDeficit ? ' top-nav__chip--pulse' : '';
  const powerChipTitle = powerAlerting
    ? `${unpoweredCount} 座建筑缺电 · 点击定位`
    : '电力 发电/耗电';
  const activePlanetId = summaryQuery.data?.active_planet_id;

  /** 缺电建筑定位：带上 select 深链（行星页据此选中建筑并打开详情页签）。 */
  function handlePowerChipClick() {
    if (!activePlanetId) {
      return;
    }
    const target = unpoweredAlerts[0];
    if (!target) {
      navigate(`/planet/${activePlanetId}`);
      return;
    }
    // 手拼 query（不用 URLSearchParams：它会把 `building:b-1` 里的冒号转义成 %3A，
    // 深链可读性差；行星页 searchParams.get 两种写法都能解析）
    let href = `/planet/${activePlanetId}?select=building:${target.building_id}`;
    // 位置不一定有（服务端断电告警不带坐标）：有才带 x/y，否则只带 select
    const position = alertPosition(target.details);
    if (position) {
      href += `&x=${position.x}&y=${position.y}`;
    }
    navigate(href);
  }

  return (
    <header className="top-nav">
      <div className="top-nav__brand">
        <span className="top-nav__brand-mark" aria-hidden="true">
          <Cpu size={16} strokeWidth={2} />
        </span>
        <div className="top-nav__title">{translateUi('app.command_center')}</div>
      </div>

      <nav className="top-nav__menu" aria-label="主导航">
        {MENU_ITEMS.map((item) => (
          <NavLink
            key={item.to}
            className={({ isActive }) => `top-nav__menu-btn${isActive ? ' top-nav__menu-btn--active' : ''}`}
            to={item.to}
            title={item.label}
            aria-label={item.label}
          >
            <item.icon size={18} strokeWidth={2} aria-hidden="true" />
          </NavLink>
        ))}
      </nav>

      <div className="top-nav__status">
        <span
          className="top-nav__chip top-nav__chip--tick tick-pulse"
          key={`topnav-tick-${summaryQuery.data?.tick ?? 'none'}`}
          title="游戏 tick"
        >
          <Icon iconKey="gear" size={14} />
          <span>tick {summaryQuery.data?.tick ?? '-'}</span>
        </span>
        <span className="top-nav__chip" title={`电网结余（只读展示）· 背包库存：${inventorySummary}`}>
          <Icon iconKey="tesla_tower" color="#ffb454" size={16} />
          <span className="top-nav__chip-value">{currentPlayer?.resources?.energy ?? 0}</span>
        </span>
        <TopNavInventoryChips
          catalog={catalogQuery.data}
          inventory={myMecha?.inventory}
          mechaId={myMecha?.unit_id}
          slots={mechaSlotUsage(myMecha)}
        />
        <button
          className={`top-nav__chip top-nav__chip--button${powerChipClass ? ` ${powerChipClass}` : ''}${powerChipPulse}`}
          type="button"
          title={powerChipTitle}
          onClick={handlePowerChipClick}
        >
          <Icon iconKey="ray_receiver" color="#39e6d0" size={16} />
          <span className="top-nav__chip-value">
            {energyStats ? `${energyStats.generation}/${energyStats.consumption}` : '-'}
          </span>
          {powerDelta != null ? (
            <span className="top-nav__chip-delta">
              {powerDelta >= 0 ? '+' : ''}
              {powerDelta}
            </span>
          ) : null}
          {powerAlerting ? (
            <span className="top-nav__chip-alert" title={`${unpoweredCount} 座建筑缺电`}>
              <TriangleAlert size={12} strokeWidth={2} aria-hidden="true" />
              <span className="top-nav__chip-alert-count">{unpoweredCount}</span>
            </span>
          ) : null}
        </button>
      </div>

      <div className="top-nav__actions">
        <div className="top-nav__quality" ref={qualityRef}>
          <button
            className={`top-nav__quality-btn${qualityOpen ? ' top-nav__quality-btn--open' : ''}`}
            type="button"
            onClick={() => {
              setQualityOpen((open) => !open);
              setSettingsOpen(false);
            }}
            title={`画面质量：${PLANET_RENDER_QUALITY_META[renderQuality].label} · ${PLANET_RENDER_QUALITY_META[renderQuality].description}`}
            aria-label="画面质量"
            aria-expanded={qualityOpen}
            aria-haspopup="menu"
          >
            <Monitor size={14} strokeWidth={2} aria-hidden="true" />
            <span>画质</span>
            <span className="top-nav__quality-value">{PLANET_RENDER_QUALITY_META[renderQuality].shortLabel}</span>
          </button>
          {qualityOpen ? (
            <div
              className="top-nav__quality-pop"
              role="menu"
              aria-label="画面质量选择"
            >
              <div className="top-nav__settings-section-title">画面质量</div>
              <RenderQualitySelector
                quality={renderQuality}
                onChange={(next) => {
                  handleQualityChange(next);
                  setQualityOpen(false);
                }}
              />
            </div>
          ) : null}
        </div>
        <NotificationBell />
        <button
          className="top-nav__icon-btn"
          type="button"
          onClick={handleToggleMute}
          title={audioMuted ? '取消静音' : '静音'}
          aria-label={audioMuted ? '取消静音' : '静音'}
          aria-pressed={audioMuted}
        >
          {audioMuted ? (
            <VolumeX size={18} strokeWidth={2} aria-hidden="true" />
          ) : (
            <Volume2 size={18} strokeWidth={2} aria-hidden="true" />
          )}
        </button>

        <button
          className="top-nav__icon-btn"
          type="button"
          onClick={handleSave}
          disabled={saveDisabled}
          title={saveMutation.isPending ? '保存中...' : '保存'}
          aria-label="保存"
        >
          {saveMutation.isPending ? (
            <Hourglass size={18} strokeWidth={2} aria-hidden="true" />
          ) : (
            <Save size={18} strokeWidth={2} aria-hidden="true" />
          )}
        </button>

        <div className="top-nav__settings" ref={settingsRef}>
          <button
            className="top-nav__icon-btn"
            type="button"
            onClick={() => {
              setSettingsOpen((open) => !open);
              setQualityOpen(false);
            }}
            title="设置"
            aria-label="设置"
            aria-expanded={settingsOpen}
          >
            <Settings size={18} strokeWidth={2} aria-hidden="true" />
          </button>
          {settingsOpen ? (
            <div className="top-nav__settings-pop" role="menu">
              <div className="top-nav__settings-section" aria-label="画面质量">
                <div className="top-nav__settings-section-title">画面质量</div>
                <RenderQualitySelector quality={renderQuality} onChange={handleQualityChange} />
              </div>
              {/* 音量混音（第 23 轮）：五个滑条 + 静音开关，存 localStorage（sw.audio.mix） */}
              <div className="top-nav__settings-section" aria-label="音量">
                <div className="top-nav__settings-section-title">音量</div>
                <AudioMixSliders mix={mix} muted={audioMuted} onChange={handleMixChange} onToggleMute={handleToggleMute} />
              </div>
              <div className="top-nav__settings-row">
                <span className="top-nav__settings-label">玩家</span>
                <span>{session.playerId}</span>
              </div>
              <div className="top-nav__settings-row">
                <span className="top-nav__settings-label">服务</span>
                <span className="top-nav__settings-value">
                  {isFixtureServerUrl(session.serverUrl)
                    ? `样例：${fixtureScenario?.label ?? fixtureId}`
                    : session.serverUrl || '(同源)'}
                </span>
              </div>
              {saveMessage ? (
                <div className="top-nav__settings-row top-nav__settings-row--accent">
                  {saveMessage}
                </div>
              ) : null}
              <button
                className="top-nav__settings-credits"
                type="button"
                onClick={() => { setCreditsOpen(true); setSettingsOpen(false); }}
              >
                鸣谢（第三方素材与许可）
              </button>
              <button
                className="secondary-button top-nav__logout"
                type="button"
                onClick={handleLogout}
              >
                退出登录
              </button>
            </div>
          ) : null}
        </div>
      </div>
      {creditsOpen ? <CreditsDialog onClose={() => setCreditsOpen(false)} /> : null}
    </header>
  );
}

/** 四档画质分段按钮组（顶栏快捷浮层与设置弹窗共用）。 */
export function RenderQualitySelector({ quality, onChange }: {
  quality: PlanetRenderQuality;
  onChange: (next: PlanetRenderQuality) => void;
}) {
  return (
    <div
      className="top-nav__quality-options"
      role="group"
      aria-label="画质档位"
    >
      {PLANET_RENDER_QUALITIES.map((tier) => {
        const meta = PLANET_RENDER_QUALITY_META[tier];
        const active = quality === tier;
        return (
          <button
            key={tier}
            type="button"
            className={`top-nav__quality-option${active ? ' top-nav__quality-option--active' : ''}`}
            data-quality={tier}
            aria-pressed={active}
            title={`${meta.label} · ${meta.description}`}
            onClick={() => onChange(tier)}
          >
            <span className="top-nav__quality-option-title">{meta.shortLabel}</span>
            <span className="top-nav__quality-option-desc">{meta.description}</span>
          </button>
        );
      })}
    </div>
  );
}

/** 音量滑条定义：键 / 文案 / aria-label。 */
const MIX_SLIDERS: ReadonlyArray<{ bus: MixBus; label: string }> = [
  { bus: 'master', label: '主音量' },
  { bus: 'music', label: '音乐' },
  { bus: 'ambient', label: '环境' },
  { bus: 'sfx', label: '音效' },
  { bus: 'ui', label: '界面' },
];

/** 设置面板里的五条音量滑条 + 静音开关（0–100 显示，内部 0..1）。 */
export function AudioMixSliders({ mix, muted, onChange, onToggleMute }: {
  mix: MixSettings;
  muted: boolean;
  onChange: (bus: MixBus, value: number) => void;
  onToggleMute: () => void;
}) {
  return (
    <div className="audio-mix">
      {MIX_SLIDERS.map(({ bus, label }) => (
        <label className="audio-mix__row" key={bus}>
          <span className="audio-mix__label">{label}</span>
          <input
            aria-label={label}
            className="audio-mix__slider"
            max={100}
            min={0}
            onChange={(event) => onChange(bus, Number(event.target.value) / 100)}
            type="range"
            value={Math.round(mix[bus] * 100)}
          />
          <span className="audio-mix__value">{Math.round(mix[bus] * 100)}</span>
        </label>
      ))}
      <button
        aria-pressed={muted}
        className="secondary-button audio-mix__mute"
        onClick={onToggleMute}
        type="button"
      >
        {muted ? '取消静音' : '静音'}
      </button>
    </div>
  );
}

/**
 * 断电告警里的建筑位置：`details.position` / `details.{x,y}` 任一存在才返回。
 * 服务端当前不带位置，此时返回 null（跳转只带 select，不编造坐标）。
 */
function alertPosition(details: Record<string, unknown> | undefined): { x: number; y: number } | null {
  if (!details) {
    return null;
  }
  const nested = details.position;
  const source = (typeof nested === 'object' && nested !== null ? nested : details) as Record<string, unknown>;
  const x = typeof source.x === 'number' && Number.isFinite(source.x) ? source.x : undefined;
  const y = typeof source.y === 'number' && Number.isFinite(source.y) ? source.y : undefined;
  if (x === undefined || y === undefined) {
    return null;
  }
  return { x: Math.round(x), y: Math.round(y) };
}

/** 顶栏关键库存（弹药/电路板/铁块…前 4 项），点击展开完整背包库存。 */
export function TopNavInventoryChips({ catalog, inventory, mechaId, slots }: {
  catalog?: CatalogView;
  inventory?: ItemInventory;
  /** 我的机甲 ID（契约 §7.3：chip 文案「背包 <used>/<total> 格 · <机甲ID>」）。 */
  mechaId?: string;
  /** 背包格数占用（机甲档案的 inventory_slots_used/total）；缺失时不显示容量。 */
  slots?: { used: number; total: number } | null;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open]);
  const keyItems = pickKeyItems(inventory);
  const rows = inventoryStackRows(inventory, catalog);
  if (!mechaId) {
    // 未绑定机甲：灰色只读 chip（悬浮提示去行星上接管），不展开背包面板。
    return (
      <div className="top-nav__inventory" ref={ref}>
        <span
          className="top-nav__chip top-nav__chip--muted"
          title="在行星上选中一台机甲 → 接管"
        >
          <Icon iconKey="iron_ingot" color="#8a94a6" size={14} />
          <span>未绑定机甲</span>
        </span>
      </div>
    );
  }
  const slotText = slots ? `${slots.used}/${slots.total} 格` : '格数未知';
  return (
    <div className="top-nav__inventory" ref={ref}>
      <button
        className="top-nav__inventory-btn"
        type="button"
        aria-expanded={open}
        aria-label="背包库存"
        title={`背包库存 · ${slotText} · 机甲 ${mechaId}（点击展开全部）`}
        onClick={() => setOpen(!open)}
      >
        {/* 格数 + 机甲 ID：契约 §7.3 第 1 条要求可见文案；与关键物品 chip 同属一个按钮，
            点它同样展开完整背包面板。背包为空时不再额外显示「背包空」空态 chip——
            「背包 0/40 格」已经说明了。 */}
        <span className="top-nav__chip top-nav__chip--inventory-summary">
          <span>背包 {slots ? `${slots.used}/${slots.total} 格` : '格数未知'} · {mechaId}</span>
        </span>
        {keyItems.map((item) => (
          <span className="top-nav__chip" key={item.id} title={getItemDisplayName(catalog, item.id)}>
            <Icon iconKey={item.id} size={14} />
            <span className="top-nav__chip-label">{getItemDisplayName(catalog, item.id)}</span>
            <span className="top-nav__chip-value">{item.quantity}</span>
          </span>
        ))}
      </button>
      {open ? (
        <div className="top-nav__inventory-panel" role="dialog" aria-label="完整库存">
          <div className="top-nav__inventory-title">
            背包库存 · {rows.length} 种{slots ? ` · 已用 ${slots.used}/${slots.total} 格` : ''} · 机甲 {mechaId}
          </div>
          {rows.length === 0 ? <div className="top-nav__inventory-empty">背包是空的</div> : (
            <ul>
              {rows.map((item) => (
                <li key={item.id}>
                  <Icon iconKey={item.id} size={14} />
                  <span>{getItemDisplayName(catalog, item.id)}</span>
                  <strong>{item.quantity}</strong>
                  <span className="top-nav__inventory-slots" title={item.stackLimit > 0 ? `每格最多 ${item.stackLimit} 件` : '未知堆叠上限'}>
                    {item.slots} 格
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

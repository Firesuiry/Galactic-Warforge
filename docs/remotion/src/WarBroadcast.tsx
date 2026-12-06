import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Img,
  OffthreadVideo,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import {theme} from './theme';
import battleJson from './data/battle.json';
import broadcastJson from './data/broadcast.json';
import commentaryJson from './data/broadcast-commentary.json';
import commandersJson from './data/commanders.json';

// ─────────────────────────────────────────────────────────────────────────────
// 数据契约（见 tmp/ai-battle-arena/broadcast-plan.md）
// ─────────────────────────────────────────────────────────────────────────────
type RecUnit = {
  id: string;
  o: string;
  t: string;
  x: number;
  y: number;
  hp: number;
  mhp: number;
};
type SeriesRow = {tick: number; [key: string]: number};
type TickEvent = {
  tick: number;
  type: string;
  text: string;
  payload?: Record<string, unknown>;
};
type Quote = {tick: number; speaker: string; text: string};
type BattleStats = {
  duration_ticks: number;
  duration_sec: number;
  units_built: Record<string, number>;
  kills: Record<string, number>;
  lost: Record<string, number>;
  unit_kills?: Record<string, number>;
  building_kills?: Record<string, number>;
  base_hp_end: Record<string, number>;
  last_destroyed: {
    tick: number;
    text: string;
    victim: string;
    killer: string;
    killer_unit?: string;
  } | null;
};
type BattleData = {
  meta: {
    players: {player_id: string; team_id: string; role?: string}[];
    tick_rate: number;
    sample_interval: number;
  };
  frames: unknown[];
  series: SeriesRow[];
  events: TickEvent[];
  victory: {tick: number; winner_id?: string | null; reason?: string | null} | null;
  stats?: BattleStats;
  quotes?: Quote[];
};
type Shot = {
  fromTick: number;
  toTick: number;
  view: string;
  speed: number;
  label: string;
};
type BroadcastView = {
  label: string;
  videoZeroUnixMs?: number;
  tickAtVideoZero: number;
};
type BroadcastData = {
  tickRate: number;
  views: Record<string, BroadcastView>;
  introSec: number;
  outroSec: number;
  shots: Shot[];
  introStills?: Record<string, number>;
};
type Segment = {
  tick?: number;
  at_sec?: number;
  outro_offset?: number;
  text: string;
  audio: string;
  duration_sec: number;
  playback_rate?: number;
};
type Commander = {
  id: string;
  name: string;
  tag: string;
  color: string;
  accent: string;
  style: string;
  persona: string;
  kit: string;
};

const battle = battleJson as unknown as BattleData;
const broadcast = broadcastJson as unknown as BroadcastData;
const commentary = commentaryJson as unknown as Segment[];
const commanders = commandersJson as unknown as Commander[];

const FPS = 30;
const INTRO_SEC = broadcast.introSec ?? 12;
const OUTRO_SEC = broadcast.outroSec ?? 16;
const INTRO_FRAMES = Math.round(INTRO_SEC * FPS);
const OUTRO_FRAMES = Math.round(OUTRO_SEC * FPS);
const TICK_RATE = broadcast.tickRate || battle.meta.tick_rate || 3;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const withAlpha = (color: string, alpha: number): string => {
  if (color.startsWith('#')) {
    const n = parseInt(color.slice(1), 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return `rgba(${r},${g},${b},${alpha})`;
  }
  return color;
};

// ─────────────────────────────────────────────────────────────────────────────
// 镜头表：shots → 正片秒 / 视频帧 / 录像秒
// ─────────────────────────────────────────────────────────────────────────────
type ShotMeta = {
  shot: Shot;
  index: number;
  startSec: number;
  durSec: number;
  startFrame: number;
  frames: number;
  startFootageSec: number;
  endFootageSec: number;
};

const SHOT_META: ShotMeta[] = (() => {
  const shots = [...(broadcast.shots || [])].sort((a, b) => a.fromTick - b.fromTick);
  let acc = 0;
  return shots.map((shot, index) => {
    const speed = shot.speed || 1;
    const durSec = (shot.toTick - shot.fromTick) / TICK_RATE / speed;
    const view = broadcast.views[shot.view];
    const startFootageSec =
      (shot.fromTick - (view?.tickAtVideoZero ?? 0)) / TICK_RATE;
    const endFootageSec = (shot.toTick - (view?.tickAtVideoZero ?? 0)) / TICK_RATE;
    const meta: ShotMeta = {
      shot,
      index,
      startSec: acc,
      durSec,
      startFrame: Math.round(acc * FPS),
      frames: Math.max(1, Math.round(durSec * FPS)),
      startFootageSec,
      endFootageSec,
    };
    acc += durSec;
    return meta;
  });
})();
const MAIN_SEC = SHOT_META.reduce((acc, m) => acc + m.durSec, 0);
const MAIN_FRAMES = Math.max(1, Math.round(MAIN_SEC * FPS));
export const warBroadcastDurationInFrames =
  INTRO_FRAMES + MAIN_FRAMES + OUTRO_FRAMES;

const shotAtSec = (sec: number): ShotMeta => {
  for (const m of SHOT_META) {
    if (sec < m.startSec + m.durSec) return m;
  }
  return SHOT_META[SHOT_META.length - 1];
};
const shotAtTick = (tick: number): ShotMeta => {
  for (const m of SHOT_META) {
    if (tick <= m.shot.toTick) return m;
  }
  return SHOT_META[SHOT_META.length - 1];
};

/** 正片秒 → tick（shot 内分段线性） */
const videoSecToTick = (sec: number): number => {
  if (!SHOT_META.length) return 0;
  if (sec <= 0) return SHOT_META[0].shot.fromTick;
  for (const m of SHOT_META) {
    if (sec < m.startSec + m.durSec) {
      const speed = m.shot.speed || 1;
      return clamp(
        m.shot.fromTick + (sec - m.startSec) * speed * TICK_RATE,
        m.shot.fromTick,
        m.shot.toTick,
      );
    }
  }
  return SHOT_META[SHOT_META.length - 1].shot.toTick;
};

/** tick → 正片秒（shot 内分段线性） */
const tickToVideoSec = (tick: number): number => {
  if (!SHOT_META.length) return 0;
  if (tick <= SHOT_META[0].shot.fromTick) return 0;
  for (const m of SHOT_META) {
    if (tick <= m.shot.toTick) {
      const speed = m.shot.speed || 1;
      return clamp(
        m.startSec + (tick - m.shot.fromTick) / TICK_RATE / speed,
        m.startSec,
        m.startSec + m.durSec,
      );
    }
  }
  return MAIN_SEC;
};

// ─────────────────────────────────────────────────────────────────────────────
// 玩家 / 指挥官
// ─────────────────────────────────────────────────────────────────────────────
const SIDE_ZH = ['蓝方', '红方', '绿方', '黄方'];
const FALLBACK_COLORS = [theme.cyan, theme.coral, theme.mint, theme.gold];
const COMMANDER_BY_ID: Record<string, Commander> = {};
for (const c of commanders) COMMANDER_BY_ID[c.id] = c;

type PlayerInfo = {
  id: string;
  side: string;
  name: string;
  tag: string;
  color: string;
  accent: string;
  style: string;
  persona: string;
  kit: string;
};
const sideForPlayer = (
  p: {player_id: string; team_id: string},
  i: number,
): string => {
  // 服务端 meta.players 顺序不固定，阵营以 player_id / team_id 为准
  if (p.player_id === 'p1' || p.team_id === 'team-1') return '蓝方';
  if (p.player_id === 'p2' || p.team_id === 'team-2') return '红方';
  return SIDE_ZH[i] || `P${i + 1}`;
};

const PLAYER_BY_ID: Record<string, PlayerInfo> = {};
const PLAYERS: PlayerInfo[] = battle.meta.players.map((p, i) => {
  const cmd = COMMANDER_BY_ID[p.player_id];
  const color = cmd?.color || FALLBACK_COLORS[i % FALLBACK_COLORS.length];
  const info: PlayerInfo = {
    id: p.player_id,
    side: sideForPlayer(p, i),
    name: cmd?.name || p.player_id,
    tag: cmd?.tag || p.player_id.toUpperCase(),
    color,
    accent: cmd?.accent || color,
    style: cmd?.style || '',
    persona: cmd?.persona || '',
    kit: cmd?.kit || '',
  };
  PLAYER_BY_ID[p.player_id] = info;
  return info;
});
const P1 = PLAYER_BY_ID['p1'] || PLAYERS[0];
const P2 = PLAYER_BY_ID['p2'] || PLAYERS[1];
const PLAYER_IDS = [P1.id, P2.id];
const viewColor = (view: string) => PLAYER_BY_ID[view]?.color || theme.cyan;
const viewSide = (view: string) => PLAYER_BY_ID[view]?.side || view;
const viewLabel = (view: string) => broadcast.views[view]?.label || view;

// ─────────────────────────────────────────────────────────────────────────────
// 事件 / 语录 / 解说（预计算，避免逐帧 O(n)）
// ─────────────────────────────────────────────────────────────────────────────
const EVENTS = [...battle.events].sort((a, b) => a.tick - b.tick);
const EVENT_TICKS = EVENTS.map((e) => e.tick);

const countEventsUpTo = (tick: number): number => {
  let lo = 0;
  let hi = EVENT_TICKS.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (EVENT_TICKS[mid] <= tick) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const recentEvents = (tick: number, n: number): TickEvent[] => {
  let i = countEventsUpTo(tick);
  const out: TickEvent[] = [];
  let lastText = '';
  while (i > 0 && out.length < n) {
    i -= 1;
    const e = EVENTS[i];
    if (e.text === lastText) continue;
    lastText = e.text;
    out.push(e);
  }
  return out;
};

const eventAbsSec = (tick: number) => INTRO_SEC + tickToVideoSec(tick);

const EVENT_COLORS: Record<string, string> = {
  first_contact: theme.cyan,
  damage_applied: theme.gold,
  base_hp_threshold: theme.rose,
  entity_destroyed: theme.coral,
  victory: theme.mint,
};
const EVENT_ICONS: Record<string, string> = {
  first_contact: '⚔',
  damage_applied: '✦',
  base_hp_threshold: '▮',
  entity_destroyed: '✕',
  victory: '★',
};

// 基地受袭：事件时刻（录像秒） + 当时 HP
const BASE_HITS: Record<string, {sec: number; hp: number}[]> = {};
const BASE_DESTROYED: Record<string, number> = {};
for (const pid of PLAYER_IDS) BASE_HITS[pid] = [];
for (const e of EVENTS) {
  const owner = String(e.payload?.owner ?? '');
  const pid = PLAYER_IDS.find((p) => PLAYER_BY_ID[p].side === owner);
  if (!pid) continue;
  if (e.type === 'damage_applied' && e.text.includes('基地')) {
    BASE_HITS[pid].push({sec: eventAbsSec(e.tick), hp: Number(e.payload?.hp ?? 0)});
  } else if (
    e.type === 'entity_destroyed' &&
    String(e.payload?.entity_type ?? '') === 'battlefield_analysis_base'
  ) {
    BASE_DESTROYED[pid] = eventAbsSec(e.tick);
  }
}
const latestBaseHit = (
  pid: string,
  absSec: number,
): {sec: number; hp: number} | null => {
  const arr = BASE_HITS[pid];
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].sec <= absSec) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? arr[lo - 1] : null;
};
const baseHpNow = (pid: string, tick: number, absSec: number): number | null => {
  const destroyed = BASE_DESTROYED[pid];
  if (destroyed !== undefined && absSec >= destroyed) return 0;
  const hit = latestBaseHit(pid, absSec);
  if (hit) return hit.hp;
  const {idx} = frameIndexAtTick(Math.round(tick));
  const row = battle.series[Math.min(idx, battle.series.length - 1)];
  return row?.[`${pid}_base_hp`] ?? null;
};

// 解说
type ResolvedSegment = Segment & {startSec: number};
const SEGMENTS: ResolvedSegment[] = commentary.map((c) => ({
  ...c,
  startSec:
    c.at_sec !== undefined
      ? c.at_sec
      : c.outro_offset !== undefined
        ? INTRO_SEC + MAIN_SEC + c.outro_offset
        : INTRO_SEC + tickToVideoSec(c.tick ?? 0),
}));
const narrationActiveAt = (absSec: number): boolean =>
  SEGMENTS.some(
    (s) => absSec >= s.startSec - 0.12 && absSec <= s.startSec + s.duration_sec + 0.3,
  );

// 指挥官无线电
type ResolvedQuote = Quote & {
  startSec: number;
  speakerName: string;
  color: string;
};
const QUOTES: ResolvedQuote[] = (battle.quotes || []).map((q) => {
  const p = PLAYER_BY_ID[q.speaker];
  return {
    ...q,
    startSec: INTRO_SEC + tickToVideoSec(q.tick),
    speakerName: p ? `${p.name} · ${p.side}` : q.speaker,
    color: p?.color || theme.cyan,
  };
});
const activeQuoteAt = (absSec: number): ResolvedQuote | null => {
  let active: ResolvedQuote | null = null;
  for (const q of QUOTES) {
    if (absSec >= q.startSec && absSec <= q.startSec + 5) active = q;
  }
  return active;
};

// 采样帧索引
const frameIndexAtTick = (tick: number): {idx: number; frac: number} => {
  const series = battle.series;
  if (!series.length) return {idx: 0, frac: 0};
  if (tick <= series[0].tick) return {idx: 0, frac: 0};
  if (tick >= series[series.length - 1].tick) {
    return {idx: series.length - 1, frac: 0};
  }
  let lo = 0;
  let hi = series.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (series[mid].tick <= tick) lo = mid;
    else hi = mid - 1;
  }
  return {idx: lo, frac: 0};
};

const MAX_ARMY = Math.max(
  4,
  ...battle.series.map((row) =>
    Math.max(...PLAYER_IDS.map((pid) => row[`${pid}_army`] ?? 0)),
  ),
);

// 片头静帧（prepare_broadcast.py 抽取）
const introStill = (view: string) => staticFile(`footage/still-${view}.jpg`);

// ─────────────────────────────────────────────────────────────────────────────
// 通用视觉
// ─────────────────────────────────────────────────────────────────────────────
const ScanLines: React.FC<{opacity?: number}> = ({opacity = 0.4}) => (
  <div
    style={{
      position: 'absolute',
      inset: 0,
      pointerEvents: 'none',
      opacity,
      background:
        'repeating-linear-gradient(0deg, rgba(255,255,255,0.035) 0px, rgba(255,255,255,0.035) 1px, transparent 1px, transparent 4px)',
    }}
  />
);

const LiveDot: React.FC<{frame: number; size?: number}> = ({frame, size = 12}) => {
  const pulse = 0.55 + 0.45 * (0.5 + 0.5 * Math.sin(frame * 0.18));
  return (
    <span
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        background: '#ff3b3b',
        opacity: pulse,
        boxShadow: `0 0 ${size}px #ff3b3b`,
        display: 'inline-block',
        flex: '0 0 auto',
      }}
    />
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 录像镜头（每段 shot 一个 OffthreadVideo，hard cut + 白闪）
// ─────────────────────────────────────────────────────────────────────────────
const CutFlash: React.FC<{frame: number}> = ({frame}) => {
  if (frame > 7) return null;
  const white = interpolate(frame, [0, 1, 5, 7], [0.75, 0.5, 0.12, 0], {
    extrapolateRight: 'clamp',
  });
  return (
    <AbsoluteFill style={{pointerEvents: 'none'}}>
      <div style={{position: 'absolute', inset: 0, background: '#fff', opacity: white}} />
      {[0, 1, 2].map((i) => {
        const top = 120 + i * 250 + ((frame * 37 + i * 61) % 80);
        return (
          <div
            key={i}
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              top,
              height: 8 + ((frame + i * 3) % 18),
              background: withAlpha(i % 2 ? theme.coral : theme.cyan, 0.35),
              opacity: 1 - frame / 8,
            }}
          />
        );
      })}
    </AbsoluteFill>
  );
};

const ShotVideo: React.FC<{meta: ShotMeta}> = ({meta}) => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const trimBefore = Math.round(Math.max(0, meta.startFootageSec) * fps);
  return (
    <>
      <OffthreadVideo
        src={staticFile(`footage/${meta.shot.view}.webm`)}
        trimBefore={trimBefore}
        playbackRate={meta.shot.speed}
        muted
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: 1920,
          height: 1080,
        }}
      />
      {meta.index > 0 && <CutFlash frame={frame} />}
    </>
  );
};

const VideoLayer: React.FC = () => (
  <div
    style={{
      position: 'absolute',
      left: 0,
      top: 0,
      width: 1920,
      height: 892,
      overflow: 'hidden',
      background: '#000',
    }}
  >
    {SHOT_META.map((m) => (
      <Sequence
        key={`shot-${m.index}`}
        from={m.startFrame}
        durationInFrames={m.frames}
        name={`Shot ${m.index + 1} · ${m.shot.view}`}
      >
        <ShotVideo meta={m} />
      </Sequence>
    ))}
  </div>
);

// ─────────────────────────────────────────────────────────────────────────────
// 画面内浮层
// ─────────────────────────────────────────────────────────────────────────────
const CameraName: React.FC<{view: string}> = ({view}) => {
  const color = viewColor(view);
  return (
    <div
      style={{
        position: 'absolute',
        left: 24,
        top: 150,
        display: 'flex',
        alignItems: 'stretch',
        gap: 10,
        padding: '10px 16px 10px 0',
        background: 'rgba(4,8,14,0.62)',
        border: `1px solid ${withAlpha(theme.line, 0.8)}`,
        borderLeft: `4px solid ${color}`,
        borderRadius: 8,
        fontFamily: theme.sans,
        backdropFilter: 'blur(2px)',
      }}
    >
      <div style={{paddingLeft: 12, display: 'flex', flexDirection: 'column', gap: 3}}>
        <span style={{fontSize: 21, fontWeight: 800, color, letterSpacing: 1}}>
          {viewLabel(view)}
        </span>
        <span style={{fontSize: 11, letterSpacing: 3, color: withAlpha(theme.muted, 0.7)}}>
          机位 · 直播信号
        </span>
      </div>
    </div>
  );
};

const TickerChip: React.FC<{event: TickEvent; latest: boolean}> = ({event, latest}) => {
  const color = EVENT_COLORS[event.type] || theme.muted;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '5px 12px',
        borderRadius: 7,
        background: latest ? 'rgba(24,10,12,0.82)' : 'rgba(4,8,14,0.62)',
        border: `1px solid ${latest ? withAlpha(theme.coral, 0.5) : withAlpha(theme.line, 0.6)}`,
        fontFamily: theme.sans,
        alignSelf: 'flex-end',
        maxWidth: 600,
        overflow: 'hidden',
      }}
    >
      <span style={{fontSize: 12, color: latest ? theme.coral : withAlpha(color, 0.9)}}>
        {EVENT_ICONS[event.type] || '·'}
      </span>
      <span
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: 14,
          color: latest ? theme.text : withAlpha(theme.muted, 0.92),
          whiteSpace: 'nowrap',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
        }}
      >
        {event.text}
      </span>
    </div>
  );
};

const EventTicker: React.FC<{tickFloat: number}> = ({tickFloat}) => {
  const recent = recentEvents(Math.round(tickFloat), 3);
  if (!recent.length) return null;
  return (
    <div
      style={{
        position: 'absolute',
        right: 24,
        top: 150,
        width: 600,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        gap: 7,
      }}
    >
      {recent.map((e, i) => (
        <TickerChip key={`${e.tick}-${i}`} event={e} latest={i === 0} />
      ))}
    </div>
  );
};

const RadioCard: React.FC<{quote: ResolvedQuote; frame: number}> = ({quote, frame}) => {
  const bars = 13;
  return (
    <div
      style={{
        position: 'absolute',
        left: 24,
        top: 726,
        width: 468,
        padding: '12px 14px 12px 16px',
        background: 'rgba(4,9,16,0.86)',
        border: `1px solid ${withAlpha(quote.color, 0.45)}`,
        borderLeft: `3px solid ${quote.color}`,
        borderRadius: 9,
        boxShadow: `0 0 22px ${withAlpha(quote.color, 0.2)}`,
        fontFamily: theme.sans,
      }}
    >
      <div style={{display: 'flex', alignItems: 'center', gap: 9}}>
        <span
          style={{
            width: 7,
            height: 7,
            borderRadius: '50%',
            background: quote.color,
            boxShadow: `0 0 8px ${quote.color}`,
          }}
        />
        <span style={{fontSize: 13, letterSpacing: 2, color: quote.color, fontWeight: 700}}>
          {quote.speakerName}
        </span>
        <span style={{fontSize: 11, letterSpacing: 2, color: withAlpha(theme.muted, 0.55)}}>
          无线电
        </span>
        <div style={{marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 2, height: 16}}>
          {Array.from({length: bars}).map((_, i) => {
            const h =
              4 + 9 * Math.abs(Math.sin(frame * 0.24 + i * 0.85 + quote.tick * 0.01));
            return (
              <div
                key={i}
                style={{
                  width: 2,
                  height: h,
                  background: withAlpha(quote.color, 0.8),
                  borderRadius: 1,
                }}
              />
            );
          })}
        </div>
      </div>
      <div
        style={{
          marginTop: 7,
          fontSize: 17,
          lineHeight: 1.45,
          color: withAlpha(theme.text, 0.95),
        }}
      >
        {quote.text}
      </div>
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 底部广播条
// ─────────────────────────────────────────────────────────────────────────────
const ScoreRow: React.FC<{
  player: PlayerInfo;
  row: SeriesRow | undefined;
  tickFloat: number;
  absSec: number;
}> = ({player, row, tickFloat, absSec}) => {
  const hp = Math.max(
    0,
    Math.round(baseHpNow(player.id, tickFloat, absSec) ?? row?.[`${player.id}_base_hp`] ?? 0),
  );
  const mhp = Math.max(
    1,
    Math.round(row?.[`${player.id}_base_mhp`] || 700),
  );
  const pct = clamp(hp / mhp, 0, 1);
  const army = row?.[`${player.id}_army`] ?? 0;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        height: 52,
        fontFamily: theme.sans,
      }}
    >
      <span
        style={{
          width: 9,
          height: 9,
          borderRadius: 2,
          background: player.color,
          boxShadow: `0 0 9px ${player.color}`,
          flex: '0 0 auto',
        }}
      />
      <span style={{width: 66, fontSize: 14, fontWeight: 700, color: player.color}}>
        {player.name}
      </span>
      <span
        style={{
          width: 58,
          fontSize: 26,
          fontWeight: 800,
          color: player.color,
          fontVariantNumeric: 'tabular-nums',
          textAlign: 'right',
        }}
      >
        {hp}
      </span>
      <div
        style={{
          width: 86,
          height: 6,
          borderRadius: 3,
          background: 'rgba(255,255,255,0.1)',
          overflow: 'hidden',
          flex: '0 0 auto',
        }}
      >
        <div
          style={{
            width: `${pct * 100}%`,
            height: '100%',
            background: player.color,
            boxShadow: `0 0 8px ${player.color}`,
          }}
        />
      </div>
      <span style={{display: 'flex', alignItems: 'center', gap: 5, marginLeft: 'auto'}}>
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: '50%',
            background: withAlpha(player.color, 0.9),
          }}
        />
        <span
          style={{
            fontSize: 22,
            fontWeight: 800,
            color: withAlpha(theme.text, 0.95),
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          {army}
        </span>
      </span>
    </div>
  );
};

const BroadcastBar: React.FC<{
  frame: number;
  view: string;
  tickFloat: number;
  absSec: number;
  idx: number;
}> = ({frame, view, tickFloat, absSec, idx}) => {
  const row = battle.series[Math.min(idx, battle.series.length - 1)];
  const active = SEGMENTS.find(
    (s) =>
      absSec >= s.startSec - 0.12 &&
      absSec <= s.startSec + s.duration_sec + 0.45,
  );
  const latest = recentEvents(Math.round(tickFloat), 1)[0];
  const gameSec = tickFloat / TICK_RATE;
  const mm = String(Math.floor(gameSec / 60)).padStart(2, '0');
  const ss = String(Math.floor(gameSec % 60)).padStart(2, '0');
  const color = viewColor(view);

  return (
    <div
      style={{
        position: 'absolute',
        left: 0,
        top: 892,
        width: 1920,
        height: 188,
        background: 'rgba(5,9,16,0.95)',
        fontFamily: theme.sans,
        color: theme.text,
      }}
    >
      <div
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          width: 1920,
          height: 2,
          background: `linear-gradient(90deg, ${theme.coral}, ${theme.cyan} 50%, ${theme.coral})`,
          opacity: 0.85,
        }}
      />
      <div
        style={{
          display: 'flex',
          height: '100%',
          padding: '14px 28px',
          gap: 24,
          boxSizing: 'border-box',
        }}
      >
        {/* 左：LIVE + 机位 */}
        <div style={{width: 420, display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 8}}>
          <div style={{display: 'flex', alignItems: 'center', gap: 12}}>
            <LiveDot frame={frame} size={13} />
            <span style={{fontSize: 27, fontWeight: 900, letterSpacing: 4}}>LIVE</span>
            <span
              style={{
                fontSize: 12,
                letterSpacing: 2,
                color: withAlpha(theme.muted, 0.8),
                border: `1px solid ${withAlpha(theme.line, 0.9)}`,
                padding: '2px 7px',
                borderRadius: 4,
              }}
            >
              战地直播
            </span>
          </div>
          <div style={{fontSize: 12, letterSpacing: 3, color: withAlpha(theme.muted, 0.6)}}>
            SILICONWORLD · 战地直播
          </div>
          <div style={{display: 'flex', alignItems: 'center', gap: 9, marginTop: 2}}>
            <span style={{width: 8, height: 20, background: color, boxShadow: `0 0 10px ${color}`}} />
            <span style={{fontSize: 21, fontWeight: 800, color}}>{viewLabel(view)}</span>
          </div>
        </div>

        {/* 中：解说字幕 */}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <div style={{display: 'flex', alignItems: 'center', gap: 8}}>
            <span style={{width: 22, height: 2, background: active ? theme.cyan : withAlpha(theme.muted, 0.5)}} />
            <span
              style={{
                fontSize: 11,
                letterSpacing: 3,
                color: active ? theme.cyan : withAlpha(theme.muted, 0.5),
              }}
            >
              {active ? '解说' : '战况'}
            </span>
            <span style={{width: 22, height: 2, background: active ? theme.cyan : withAlpha(theme.muted, 0.5)}} />
          </div>
          {active ? (
            <div
              style={{
                marginTop: 2,
                maxWidth: 900,
                fontSize: 34,
                lineHeight: 1.22,
                textAlign: 'center',
                textWrap: 'balance',
                color: theme.text,
                display: '-webkit-box',
                WebkitLineClamp: 2,
                WebkitBoxOrient: 'vertical',
                overflow: 'hidden',
                textShadow: '0 2px 12px rgba(0,0,0,0.9)',
              }}
            >
              {active.text}
            </div>
          ) : (
            <div
              style={{
                marginTop: 2,
                maxWidth: 900,
                fontSize: 25,
                color: withAlpha(theme.muted, 0.93),
                textAlign: 'center',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {latest ? latest.text : '战斗进行中 · 双方正在展开'}
            </div>
          )}
        </div>

        {/* 右：比分牌 */}
        <div style={{width: 600, display: 'flex', alignItems: 'center', gap: 20, justifyContent: 'flex-end'}}>
          <div style={{width: 370, display: 'flex', flexDirection: 'column', gap: 4}}>
            {PLAYER_IDS.map((pid) => (
              <ScoreRow
                key={pid}
                player={PLAYER_BY_ID[pid]}
                row={row}
                tickFloat={tickFloat}
                absSec={absSec}
              />
            ))}
          </div>
          <div
            style={{
              paddingLeft: 20,
              borderLeft: `1px solid ${withAlpha(theme.line, 0.8)}`,
              textAlign: 'right',
              minWidth: 150,
            }}
          >
            <div
              style={{
                fontSize: 42,
                fontWeight: 800,
                letterSpacing: 2,
                lineHeight: 1,
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {mm}:{ss}
            </div>
            <div
              style={{
                marginTop: 6,
                fontSize: 11,
                letterSpacing: 3,
                color: withAlpha(theme.muted, 0.55),
              }}
            >
              比赛时间 · t{Math.round(tickFloat)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 正片
// ─────────────────────────────────────────────────────────────────────────────
const BroadcastMain: React.FC = () => {
  const frame = useCurrentFrame();
  const videoSec = frame / FPS;
  const absSec = INTRO_SEC + videoSec;
  const tickFloat = videoSecToTick(videoSec);
  const tick = Math.round(tickFloat);
  const {idx} = frameIndexAtTick(tick);
  const current = shotAtSec(videoSec);
  const view = current.shot.view;
  const frameInShot = frame - current.startFrame;

  const quote = activeQuoteAt(absSec);

  // 基地受袭 / 基地摧毁
  const baseAlert = (() => {
    for (const pid of PLAYER_IDS) {
      const hit = latestBaseHit(pid, absSec);
      const destroyed = BASE_DESTROYED[pid];
      if (destroyed !== undefined && absSec >= destroyed && absSec - destroyed <= 2.5) {
        return {
          text: `${PLAYER_BY_ID[pid].side}基地被摧毁`,
          hp: 0,
          age: absSec - destroyed,
          color: theme.coral,
        };
      }
      if (hit && absSec - hit.sec <= 2.5) {
        return {
          text: `${PLAYER_BY_ID[pid].side}基地遭袭`,
          hp: hit.hp,
          age: absSec - hit.sec,
          color: theme.coral,
        };
      }
    }
    return null;
  })();

  // 单位/建筑摧毁飘字（1.2s）
  const destroyToast = (() => {
    const end = countEventsUpTo(tick);
    for (let i = end - 1; i >= 0; i -= 1) {
      const e = EVENTS[i];
      const sec = eventAbsSec(e.tick);
      const age = absSec - sec;
      if (age < 0) continue;
      if (age > 1.2) break;
      if (e.type === 'entity_destroyed') return {event: e, age};
    }
    return null;
  })();

  const switchBadge =
    current.index > 0 && frameInShot <= 24 ? viewSide(view) : null;

  return (
    <AbsoluteFill style={{background: '#000', overflow: 'hidden'}}>
      <VideoLayer />
      <ScanLines opacity={0.1} />

      <CameraName view={view} />
      <EventTicker tickFloat={tickFloat} />

      {switchBadge && (
        <div
          style={{
            position: 'absolute',
            top: 64,
            left: '50%',
            transform: 'translateX(-50%)',
            padding: '7px 18px',
            borderRadius: 7,
            background: 'rgba(3,7,12,0.76)',
            border: `1px solid ${withAlpha(theme.cyan, 0.55)}`,
            fontFamily: theme.sans,
            fontSize: 19,
            letterSpacing: 3,
            color: theme.text,
            opacity: 1 - frameInShot / 24,
          }}
        >
          切换 · {switchBadge}视角
        </div>
      )}

      {baseAlert && (
        <div
          style={{
            position: 'absolute',
            top: switchBadge ? 112 : 64,
            left: '50%',
            transform: 'translateX(-50%)',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '7px 18px',
            borderRadius: 7,
            background: 'rgba(40,6,8,0.82)',
            border: `1px solid ${withAlpha(theme.coral, 0.8)}`,
            boxShadow: `0 0 24px ${withAlpha(theme.coral, 0.4)}`,
            fontFamily: theme.sans,
            fontSize: 19,
            letterSpacing: 2,
            color: '#ffd9cf',
            opacity: clamp(1 - baseAlert.age / 2.5, 0.35, 1),
          }}
        >
          <span>⚠</span>
          <span>{baseAlert.text}</span>
          <span style={{color: theme.coral, fontWeight: 800}}>HP {baseAlert.hp}</span>
        </div>
      )}

      {destroyToast && (
        <div
          style={{
            position: 'absolute',
            top: 190,
            left: '50%',
            transform: 'translateX(-50%)',
            padding: '7px 20px',
            borderRadius: 6,
            background: 'rgba(3,7,12,0.72)',
            border: `1px solid ${withAlpha(theme.coral, 0.55)}`,
            fontFamily: theme.sans,
            fontSize: 27,
            letterSpacing: 2,
            color: '#ffd9cf',
            opacity: 0.35 + 0.65 * (1 - destroyToast.age / 1.2),
            textShadow: '0 2px 10px rgba(0,0,0,0.9)',
          }}
        >
          {destroyToast.event.text}
        </div>
      )}

      {quote && <RadioCard quote={quote} frame={frame} />}

      {/* 基地受袭红色边缘脉冲 */}
      {baseAlert && (
        <div
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            width: 1920,
            height: 892,
            pointerEvents: 'none',
            background: `radial-gradient(ellipse at center, transparent 52%, ${withAlpha(
              theme.coral,
              0.42 * clamp(1 - baseAlert.age / 2.5, 0, 1),
            )} 100%)`,
          }}
        />
      )}

      <BroadcastBar
        frame={frame}
        view={view}
        tickFloat={tickFloat}
        absSec={absSec}
        idx={idx}
      />

      {/* 首尾黑场过渡 */}
      <AbsoluteFill
        style={{
          background: '#000',
          opacity: Math.max(
            interpolate(frame, [0, 10], [1, 0], {extrapolateRight: 'clamp'}),
            interpolate(frame, [MAIN_FRAMES - 10, MAIN_FRAMES], [0, 1], {
              extrapolateLeft: 'clamp',
              extrapolateRight: 'clamp',
            }),
          ),
          pointerEvents: 'none',
        }}
      />
    </AbsoluteFill>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 片头 12s
// ─────────────────────────────────────────────────────────────────────────────
const BroadcastIntro: React.FC = () => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const fadeIn = interpolate(frame, [0, 12], [0, 1], {extrapolateRight: 'clamp'});
  const fadeOut = interpolate(frame, [INTRO_FRAMES - 10, INTRO_FRAMES], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const titleSpring = spring({frame: frame - 4, fps, config: {damping: 22}});
  const cardSpring = spring({
    frame: frame - 12,
    fps,
    config: {damping: 18, stiffness: 90, mass: 0.9},
  });

  return (
    <AbsoluteFill style={{background: '#03060b', overflow: 'hidden', fontFamily: theme.sans}}>
      <AbsoluteFill
        style={{
          background:
            'radial-gradient(ellipse at 50% 30%, rgba(18,40,64,0.55) 0%, #03060b 62%)',
        }}
      />
      <ScanLines opacity={0.5} />
      {/* 扫描光带 */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: -240 + ((frame * 4) % (1080 + 480)),
          height: 220,
          background:
            'linear-gradient(180deg, transparent, rgba(119,242,255,0.08), transparent)',
        }}
      />

      <div
        style={{
          position: 'absolute',
          left: 48,
          top: 36,
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          opacity: fadeIn * (1 - fadeOut),
        }}
      >
        <LiveDot frame={frame} size={13} />
        <span style={{fontSize: 26, fontWeight: 900, letterSpacing: 4, color: theme.text}}>
          LIVE
        </span>
        <span style={{fontSize: 13, letterSpacing: 3, color: withAlpha(theme.muted, 0.7)}}>
          SILICONWORLD · 战地直播
        </span>
      </div>

      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: 166,
          textAlign: 'center',
          opacity: fadeIn * (1 - fadeOut),
          transform: `translateY(${interpolate(titleSpring, [0, 1], [28, 0])}px)`,
        }}
      >
        <div style={{fontSize: 84, fontWeight: 900, letterSpacing: 8, color: theme.text, textShadow: `0 0 40px ${withAlpha(theme.cyan, 0.4)}, 0 0 100px rgba(0,0,0,0.9)`}}>
          硅基世界 · 战地直播
        </div>
        <div style={{marginTop: 14, fontSize: 27, letterSpacing: 4, color: withAlpha(theme.muted, 0.92)}}>
          双 AI 指挥官 · 实况对抗
        </div>
        <div style={{marginTop: 22, fontSize: 20, letterSpacing: 3, color: withAlpha(theme.muted, 0.85)}}>
          <span style={{color: P1.color, fontWeight: 700}}>{P1.side} {P1.name}</span>
          <span style={{color: withAlpha(theme.muted, 0.6)}}> vs </span>
          <span style={{color: P2.color, fontWeight: 700}}>{P2.side} {P2.name}</span>
          <span style={{marginLeft: 18, color: withAlpha(theme.muted, 0.5)}}>|</span>
          <span style={{marginLeft: 18}}>摧毁敌方主基地者胜</span>
        </div>
      </div>

      {[P1, P2].map((player, i) => {
        const slide = spring({
          frame: frame - 14 - i * 6,
          fps,
          config: {damping: 18, stiffness: 90, mass: 0.9},
        });
        const fromLeft = i === 0;
        return (
          <div
            key={player.id}
            style={{
              position: 'absolute',
              left: fromLeft ? 150 : 1170,
              top: 470,
              width: 600,
              height: 380,
              opacity: slide,
              transform: `translateX(${interpolate(slide, [0, 1], [fromLeft ? -620 : 620, 0])}px)`,
              borderRadius: 14,
              overflow: 'hidden',
              border: `1px solid ${withAlpha(player.color, 0.5)}`,
              background: 'rgba(6,12,22,0.9)',
              boxShadow: `0 0 46px ${withAlpha(player.color, 0.16)}`,
            }}
          >
            <Img
              src={introStill(player.id)}
              style={{
                width: 600,
                height: 300,
                objectFit: 'cover',
                opacity: 0.92,
                filter: 'saturate(1.05) contrast(1.02)',
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: 0,
                right: 0,
                bottom: 0,
                height: 120,
                background: 'linear-gradient(180deg, transparent, rgba(3,7,12,0.96))',
              }}
            />
            <div style={{position: 'absolute', left: 22, bottom: 16, right: 22}}>
              <div style={{display: 'flex', alignItems: 'baseline', gap: 12}}>
                <span style={{fontSize: 38, fontWeight: 900, color: player.color, letterSpacing: 2}}>
                  {player.name}
                </span>
                <span style={{fontSize: 13, letterSpacing: 4, color: withAlpha(theme.muted, 0.75)}}>
                  {player.tag} · {player.side}
                </span>
              </div>
              <div style={{marginTop: 4, fontSize: 17, color: withAlpha(theme.muted, 0.9)}}>
                {player.style} · 「{player.persona}」
              </div>
            </div>
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                width: 6,
                height: 300,
                background: player.color,
                opacity: 0.9,
              }}
            />
          </div>
        );
      })}

      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 42,
          textAlign: 'center',
          fontSize: 15,
          letterSpacing: 5,
          color: withAlpha(theme.muted, 0.55),
          opacity: fadeIn * (1 - fadeOut),
        }}
      >
        REAL MATCH · TWO AI COMMANDERS · LIVE BROADCAST
      </div>

      <AbsoluteFill
        style={{
          background: '#000',
          opacity: Math.max(1 - fadeIn, fadeOut),
          pointerEvents: 'none',
        }}
      />
    </AbsoluteFill>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 片尾 16s
// ─────────────────────────────────────────────────────────────────────────────
const BroadcastOutro: React.FC = () => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const stats = battle.stats;
  const victory = battle.victory;
  const winner = victory?.winner_id ? PLAYER_BY_ID[victory.winner_id] : null;
  const winnerColor = winner?.color || withAlpha(theme.text, 0.85);
  const fadeIn = interpolate(frame, [0, 18], [0, 1], {extrapolateRight: 'clamp'});
  const fadeOut = interpolate(frame, [OUTRO_FRAMES - 36, OUTRO_FRAMES], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const titleSpring = spring({frame: frame - 6, fps, config: {damping: 20}});
  const cardSpring = spring({frame: frame - 20, fps, config: {damping: 24}});
  const durationSec = stats?.duration_sec ?? 0;
  const mm = String(Math.floor(durationSec / 60)).padStart(2, '0');
  const ss = String(Math.round(durationSec % 60)).padStart(2, '0');
  const built = (pid: string) => stats?.units_built?.[pid] ?? 0;
  const kills = (pid: string) => stats?.kills?.[pid] ?? 0;
  const hpEnd = (pid: string) => stats?.base_hp_end?.[pid] ?? 0;
  const lastKill = stats?.last_destroyed;
  const rows = [
    {label: '出兵总数', a: String(built(P1.id)), b: String(built(P2.id))},
    {label: '击毁数（单位+建筑）', a: String(kills(P1.id)), b: String(kills(P2.id))},
    {label: '基地剩余 HP', a: String(hpEnd(P1.id)), b: String(hpEnd(P2.id))},
  ];

  return (
    <AbsoluteFill style={{background: '#03060b', overflow: 'hidden', fontFamily: theme.sans}}>
      <Img
        src={staticFile('footage/still-outro.jpg')}
        style={{
          position: 'absolute',
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          opacity: 0.32,
          filter: 'brightness(0.42) saturate(0.85) blur(1px)',
        }}
      />
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse at 50% 36%, ${withAlpha(winnerColor, 0.2)} 0%, rgba(4,8,14,0.93) 56%, #02050a 100%)`,
        }}
      />
      <ScanLines opacity={0.35} />

      <AbsoluteFill
        style={{
          alignItems: 'center',
          justifyContent: 'center',
          flexDirection: 'column',
          opacity: Math.max(fadeIn * (1 - fadeOut), fadeOut),
        }}
      >
        <div style={{fontSize: 18, letterSpacing: 14, color: withAlpha(winnerColor, 0.9)}}>
          WINNER
        </div>
        <div
          style={{
            marginTop: 8,
            fontSize: 106,
            fontWeight: 900,
            letterSpacing: 10,
            color: winner ? winnerColor : withAlpha(theme.text, 0.85),
            textShadow: `0 0 44px ${withAlpha(winnerColor, 0.5)}, 0 0 120px rgba(0,0,0,0.9)`,
            transform: `translateY(${interpolate(titleSpring, [0, 1], [28, 0])}px)`,
            lineHeight: 1.1,
          }}
        >
          {winner ? winner.name : '未分胜负'}
        </div>
        <div style={{marginTop: 6, fontSize: 21, letterSpacing: 5, color: withAlpha(theme.muted, 0.9)}}>
          {winner ? `${winner.tag} · ${winner.side} · ${winner.style}` : '双方未能在时限内分出胜负'}
        </div>

        <div
          style={{
            marginTop: 28,
            width: 1120,
            background: 'rgba(6,12,22,0.88)',
            border: `1px solid ${withAlpha(theme.line, 0.95)}`,
            borderRadius: 14,
            padding: '20px 30px 16px',
            boxShadow: '0 0 60px rgba(0,0,0,0.6)',
            opacity: cardSpring,
            transform: `translateY(${interpolate(cardSpring, [0, 1], [34, 0])}px)`,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'baseline',
              paddingBottom: 10,
              borderBottom: `1px solid ${withAlpha(theme.line, 0.8)}`,
            }}
          >
            <span style={{fontSize: 15, letterSpacing: 5, color: withAlpha(theme.muted, 0.8)}}>
              赛后结算
            </span>
            <span style={{marginLeft: 'auto', fontSize: 14, color: withAlpha(theme.muted, 0.7)}}>
              对局时长 {mm}:{ss} · {Math.round(stats?.duration_ticks ?? 0)} ticks
            </span>
          </div>
          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: 84,
              padding: '8px 20px 0',
              fontSize: 12,
              letterSpacing: 2,
              color: withAlpha(theme.muted, 0.7),
            }}
          >
            <span style={{color: P1.color}}>{P1.name} · {P1.side}</span>
            <span style={{color: P2.color}}>{P2.name} · {P2.side}</span>
          </div>
          {rows.map((r) => (
            <div
              key={r.label}
              style={{
                display: 'flex',
                alignItems: 'center',
                height: 54,
                borderBottom: `1px solid ${withAlpha(theme.line, 0.45)}`,
              }}
            >
              <span style={{width: 250, fontSize: 17, color: withAlpha(theme.muted, 0.9)}}>
                {r.label}
              </span>
              <span
                style={{
                  flex: 1,
                  textAlign: 'center',
                  fontSize: 30,
                  fontWeight: 800,
                  color: P1.color,
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {r.a}
              </span>
              <span
                style={{
                  flex: 1,
                  textAlign: 'center',
                  fontSize: 30,
                  fontWeight: 800,
                  color: P2.color,
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {r.b}
              </span>
            </div>
          ))}
          <div style={{display: 'flex', alignItems: 'center', height: 54, fontSize: 16}}>
            <span style={{width: 250, color: withAlpha(theme.muted, 0.9)}}>最后一击</span>
            <span style={{flex: 1, color: withAlpha(theme.text, 0.92)}}>
              {lastKill
                ? `t${lastKill.tick} · ${lastKill.text}${
                    lastKill.killer
                      ? `（${lastKill.killer}${lastKill.killer_unit ?? ''}）`
                      : ''
                  }`
                : '无'}
            </span>
            <span style={{fontSize: 13, letterSpacing: 3, color: withAlpha(theme.muted, 0.6)}}>
              {victory?.reason || ''}
            </span>
          </div>
        </div>

        <div style={{marginTop: 20, fontSize: 15, letterSpacing: 3, color: withAlpha(theme.muted, 0.62)}}>
          本片由两个 AI 指挥官真实对局 · AI 解说 · Remotion 渲染
        </div>
      </AbsoluteFill>

      <AbsoluteFill
        style={{
          background: '#000',
          opacity: Math.max(1 - fadeIn, fadeOut),
          pointerEvents: 'none',
        }}
      />
    </AbsoluteFill>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 主合成
// ─────────────────────────────────────────────────────────────────────────────
export const WarBroadcastVideo: React.FC = () => {
  return (
    <AbsoluteFill style={{background: '#000'}}>
      <Sequence durationInFrames={INTRO_FRAMES} name="Intro">
        <BroadcastIntro />
      </Sequence>
      <Sequence from={INTRO_FRAMES} durationInFrames={MAIN_FRAMES} name="Main">
        <BroadcastMain />
      </Sequence>
      <Sequence
        from={INTRO_FRAMES + MAIN_FRAMES}
        durationInFrames={OUTRO_FRAMES}
        name="Outro"
      >
        <BroadcastOutro />
      </Sequence>

      {SEGMENTS.map((seg, i) => (
        <Sequence
          key={`seg-${i}`}
          from={Math.round(seg.startSec * FPS)}
          durationInFrames={Math.ceil(seg.duration_sec * FPS) + 6}
          name={`Narration ${i + 1}`}
        >
          <Audio
            src={staticFile(seg.audio)}
            volume={1}
            playbackRate={seg.playback_rate ?? 1}
          />
        </Sequence>
      ))}

      {/* BGM：war-room-bed，片头/片尾淡入淡出，旁白时轻微避让 */}
      <Audio
        src={staticFile('audio/bgm/war-room-bed.mp3')}
        loop
        volume={(f) => {
          const sec = f / FPS;
          const total = warBroadcastDurationInFrames / FPS;
          const fadeIn = clamp(sec / 1.5, 0, 1);
          const fadeOut = clamp((total - sec) / 2.0, 0, 1);
          const duck = narrationActiveAt(sec) ? 0.55 : 1;
          return 0.35 * fadeIn * fadeOut * duck;
        }}
      />
    </AbsoluteFill>
  );
};

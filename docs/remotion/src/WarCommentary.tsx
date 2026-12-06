import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Img,
  Sequence,
  interpolate,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import {theme} from './theme';
import battleJson from './data/battle.json';
import commentaryJson from './data/commentary.json';
import commandersJson from './data/commanders.json';

// ─────────────────────────────────────────────────────────────────────────────
// 数据契约（由 scripts/extract_battle.py 产出，见 tmp/ai-battle-arena/video-plan.md）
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
type RecBuilding = RecUnit & {s?: string};
type BattleFrame = {tick: number; units: RecUnit[]; buildings: RecBuilding[]};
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
  unit_lost?: Record<string, number>;
  building_lost?: Record<string, number>;
  base_hp_end: Record<string, number>;
  last_destroyed: {tick: number; text: string; victim: string; killer: string} | null;
};
type BattleData = {
  meta: {
    players: {player_id: string; team_id: string; role?: string}[];
    planet_id: string;
    map: {width: number; height: number};
    viewport: {x: number; y: number; w: number; h: number};
    sample_interval: number;
    tick_rate: number;
    target_main_sec?: number;
  };
  frames: BattleFrame[];
  series: SeriesRow[];
  events: TickEvent[];
  victory: {tick: number; winner_id?: string | null; reason?: string | null} | null;
  pacing: [number, number][];
  stats?: BattleStats;
  quotes?: Quote[];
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
type CommentarySegment = {
  tick?: number;
  at_sec?: number;
  outro_offset?: number;
  text: string;
  audio: string;
  duration_sec: number;
  playback_rate?: number;
};

const battle = battleJson as unknown as BattleData;
const commentary = commentaryJson as unknown as CommentarySegment[];
const commanders = commandersJson as unknown as Commander[];

// ─────────────────────────────────────────────────────────────────────────────
// 常量与时间轴
// ─────────────────────────────────────────────────────────────────────────────
const FPS = 30;
const INTRO_SEC = 14;
const OUTRO_SEC = 18;
const INTRO_FRAMES = INTRO_SEC * FPS;
const OUTRO_FRAMES = OUTRO_SEC * FPS;

// pacing 查表；缺字段时退化为 170 秒线性
const lastFrameTick = battle.frames.length
  ? battle.frames[battle.frames.length - 1].tick
  : 0;
const PACING: [number, number][] =
  battle.pacing && battle.pacing.length
    ? battle.pacing
    : [
        [0, 0],
        [170, lastFrameTick],
      ];
const MAIN_SEC = PACING[PACING.length - 1][0];
const MAIN_FRAMES = Math.max(1, Math.round(MAIN_SEC * FPS));
export const warCommentaryDurationInFrames =
  INTRO_FRAMES + MAIN_FRAMES + OUTRO_FRAMES;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 正片内视频秒 → tick（二分 + 线性插值） */
const tickAtVideoSec = (sec: number): number => {
  if (sec <= PACING[0][0]) return PACING[0][1];
  if (sec >= PACING[PACING.length - 1][0]) return PACING[PACING.length - 1][1];
  let lo = 0;
  let hi = PACING.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (PACING[mid][0] < sec) lo = mid + 1;
    else hi = mid;
  }
  const i = Math.max(1, lo);
  const [s0, t0] = PACING[i - 1];
  const [s1, t1] = PACING[i];
  const frac = s1 <= s0 ? 0 : (sec - s0) / (s1 - s0);
  return t0 + (t1 - t0) * frac;
};

/** tick → 正片内视频秒 */
const videoSecAtTick = (tick: number): number => {
  if (tick <= PACING[0][1]) return PACING[0][0];
  if (tick >= PACING[PACING.length - 1][1]) return PACING[PACING.length - 1][0];
  let lo = 0;
  let hi = PACING.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (PACING[mid][1] < tick) lo = mid + 1;
    else hi = mid;
  }
  const i = Math.max(1, lo);
  const [s0, t0] = PACING[i - 1];
  const [s1, t1] = PACING[i];
  const frac = t1 <= t0 ? 0 : (tick - t0) / (t1 - t0);
  return s0 + (s1 - s0) * frac;
};

/** 状态采样帧下标 + 帧内插值比例 */
const frameIndexAtTick = (tick: number): {idx: number; frac: number} => {
  const frames = battle.frames;
  if (!frames.length) return {idx: 0, frac: 0};
  if (tick <= frames[0].tick) return {idx: 0, frac: 0};
  if (tick >= frames[frames.length - 1].tick) {
    return {idx: frames.length - 1, frac: 0};
  }
  let lo = 0;
  let hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frames[mid].tick <= tick) lo = mid;
    else hi = mid - 1;
  }
  const t0 = frames[lo].tick;
  const t1 = frames[Math.min(lo + 1, frames.length - 1)].tick;
  return {idx: lo, frac: t1 <= t0 ? 0 : (tick - t0) / (t1 - t0)};
};

// ─────────────────────────────────────────────────────────────────────────────
// 玩家 / 指挥官
// ─────────────────────────────────────────────────────────────────────────────
const SIDE_ZH = ['蓝方', '红方', '绿方', '黄方'];
const FALLBACK_COLORS = [theme.cyan, theme.coral, theme.mint, theme.gold];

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

const COMMANDER_BY_ID: Record<string, Commander> = {};
for (const c of commanders) COMMANDER_BY_ID[c.id] = c;

const PLAYERS: PlayerInfo[] = battle.meta.players.map((p, i) => {
  const cmd = COMMANDER_BY_ID[p.player_id];
  const color = cmd?.color || FALLBACK_COLORS[i % FALLBACK_COLORS.length];
  return {
    id: p.player_id,
    side: SIDE_ZH[i] || `P${i + 1}`,
    name: cmd?.name || p.player_id,
    tag: cmd?.tag || p.player_id.toUpperCase(),
    color,
    accent: cmd?.accent || color,
    style: cmd?.style || '',
    persona: cmd?.persona || '',
    kit: cmd?.kit || '',
  };
});
const PLAYER_BY_ID: Record<string, PlayerInfo> = {};
const SIDE_TO_PID: Record<string, string> = {};
for (const p of PLAYERS) {
  PLAYER_BY_ID[p.id] = p;
  SIDE_TO_PID[p.side] = p.id;
}
const playerOf = (pid: string, i: number): PlayerInfo =>
  PLAYER_BY_ID[pid] || {
    id: pid,
    side: SIDE_ZH[i] || pid,
    name: pid,
    tag: pid.toUpperCase(),
    color: FALLBACK_COLORS[i % FALLBACK_COLORS.length],
    accent: FALLBACK_COLORS[i % FALLBACK_COLORS.length],
    style: '',
    persona: '',
    kit: '',
  };
const P1 = playerOf(battle.meta.players[0]?.player_id ?? 'p1', 0);
const P2 = playerOf(battle.meta.players[1]?.player_id ?? 'p2', 1);
const PLAYER_IDS = [P1.id, P2.id];

const TICK_RATE = battle.meta.tick_rate || 3;

// ─────────────────────────────────────────────────────────────────────────────
// 配色 / 工具
// ─────────────────────────────────────────────────────────────────────────────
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

const PLAYER_COLORS: Record<string, string> = {};
PLAYERS.forEach((p) => {
  PLAYER_COLORS[p.id] = p.color;
});

// ─────────────────────────────────────────────────────────────────────────────
// 预计算（避免每帧 O(frames) 重算）
// ─────────────────────────────────────────────────────────────────────────────
const FRAME_POSITIONS: Map<string, {x: number; y: number}>[] = battle.frames.map(
  (fr) => {
    const m = new Map<string, {x: number; y: number}>();
    for (const e of fr.units) m.set(e.id, {x: e.x, y: e.y});
    for (const e of fr.buildings) m.set(e.id, {x: e.x, y: e.y});
    return m;
  },
);

const LAST_KNOWN_POS = (() => {
  const m = new Map<string, {x: number; y: number}>();
  for (const fr of battle.frames) {
    for (const e of [...fr.units, ...fr.buildings]) {
      m.set(e.id, {x: e.x, y: e.y});
    }
  }
  return m;
})();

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

// 双方基地受击（tick + 当时 HP）+ 基地位置 + 基地摧毁时刻
const BASE_HITS: Record<string, {tick: number; hp: number}[]> = {};
const BASE_DESTROYED: Record<string, number | null> = {};
const BASE_POS: Record<string, {x: number; y: number}> = {};
for (const pid of PLAYER_IDS) {
  BASE_HITS[pid] = [];
  BASE_DESTROYED[pid] = null;
}
for (const e of EVENTS) {
  const owner = String(e.payload?.owner ?? '');
  const pid = SIDE_TO_PID[owner];
  if (!pid) continue;
  if (e.type === 'damage_applied' && e.text.includes('基地')) {
    BASE_HITS[pid].push({tick: e.tick, hp: Number(e.payload?.hp ?? 0)});
  } else if (
    e.type === 'entity_destroyed' &&
    String(e.payload?.entity_type ?? '') === 'battlefield_analysis_base'
  ) {
    BASE_DESTROYED[pid] = e.tick;
  }
}
for (const fr of battle.frames) {
  for (const b of fr.buildings) {
    if (b.t === 'battlefield_analysis_base') BASE_POS[b.o] = {x: b.x, y: b.y};
  }
}

const lastBaseHitTick = (pid: string, tick: number): number | null => {
  const arr = BASE_HITS[pid] || [];
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].tick <= tick) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? arr[lo - 1].tick : null;
};

/** 基地 HP 以事件里的实测值为准（比 10 tick 采样更贴近当前时刻） */
const baseHpNow = (pid: string, tick: number): number | null => {
  const destroyed = BASE_DESTROYED[pid];
  if (destroyed !== null && tick >= destroyed) return 0;
  const arr = BASE_HITS[pid] || [];
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].tick <= tick) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? arr[lo - 1].hp : null;
};

const MAX_ARMY = Math.max(
  4,
  ...battle.series.map((row) =>
    Math.max(...PLAYER_IDS.map((pid) => row[`${pid}_army`] ?? 0)),
  ),
);
const MAX_BASE_HP = Math.max(
  700,
  ...battle.series.map((row) =>
    Math.max(...PLAYER_IDS.map((pid) => row[`${pid}_base_mhp`] ?? 0)),
  ),
);

// 解说（tick → 主段起点；at_sec → 绝对视频秒）
type ResolvedSegment = CommentarySegment & {startSec: number};
const SEGMENTS: ResolvedSegment[] = commentary.map((c) => ({
  ...c,
  startSec:
    c.at_sec !== undefined
      ? c.at_sec
      : c.outro_offset !== undefined
        ? INTRO_SEC + MAIN_SEC + c.outro_offset
        : INTRO_SEC + videoSecAtTick(c.tick ?? 0),
}));
const narrationActiveAt = (videoSec: number): boolean =>
  SEGMENTS.some(
    (s) =>
      videoSec >= s.startSec - 0.12 &&
      videoSec <= s.startSec + s.duration_sec + 0.3,
  );

// 指挥官语录（可选）
type ResolvedQuote = Quote & {
  startSec: number;
  speakerName: string;
  color: string;
};
const QUOTES: ResolvedQuote[] = (battle.quotes || [])
  .map((q) => {
    const p = PLAYER_BY_ID[q.speaker];
    return {
      ...q,
      startSec: INTRO_SEC + videoSecAtTick(q.tick),
      speakerName: p ? `${p.name} · ${p.side}` : q.speaker,
      color: p?.color || theme.cyan,
    };
  })
  .filter((q) => q.startSec < INTRO_SEC + MAIN_SEC - 2);
const activeQuoteAt = (videoSec: number): ResolvedQuote | null =>
  QUOTES.find(
    (q) => videoSec >= q.startSec && videoSec <= q.startSec + 5.5,
  ) || null;

// 星空（片头/片尾）
const STARS = (() => {
  let seed = 20261101;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  return Array.from({length: 96}, () => ({
    x: rnd() * 100,
    y: rnd() * 100,
    s: 1 + rnd() * 2.4,
    phase: rnd() * Math.PI * 2,
  }));
})();

// ─────────────────────────────────────────────────────────────────────────────
// 通用小件
// ─────────────────────────────────────────────────────────────────────────────
const StarField: React.FC<{frame: number}> = ({frame}) => (
  <>
    {STARS.map((star, i) => (
      <div
        key={i}
        style={{
          position: 'absolute',
          left: `${star.x}%`,
          top: `${star.y}%`,
          width: star.s,
          height: star.s,
          borderRadius: '50%',
          background: i % 7 === 0 ? theme.cyan : '#dcecff',
          opacity: 0.18 + 0.42 * (0.5 + 0.5 * Math.sin(frame * 0.04 + star.phase)),
          boxShadow:
            i % 7 === 0 ? `0 0 6px ${withAlpha(theme.cyan, 0.8)}` : undefined,
        }}
      />
    ))}
  </>
);

const ScanLines: React.FC<{opacity?: number}> = ({opacity = 0.5}) => (
  <div
    style={{
      position: 'absolute',
      inset: 0,
      pointerEvents: 'none',
      opacity,
      background:
        'repeating-linear-gradient(0deg, rgba(255,255,255,0.030) 0px, rgba(255,255,255,0.030) 1px, transparent 1px, transparent 4px)',
    }}
  />
);

// ─────────────────────────────────────────────────────────────────────────────
// 片头
// ─────────────────────────────────────────────────────────────────────────────
const IntroScene: React.FC = () => {
  const frame = useCurrentFrame();
  const {fps} = useVideoConfig();
  const fadeIn = interpolate(frame, [0, 12], [0, 1], {
    extrapolateRight: 'clamp',
  });
  const fadeOut = interpolate(frame, [INTRO_FRAMES - 14, INTRO_FRAMES], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const titleSpring = spring({frame: frame - 4, fps, config: {damping: 22}});
  const titleY = interpolate(titleSpring, [0, 1], [26, 0]);
  const p1Spring = spring({
    frame: frame - 14,
    fps,
    config: {damping: 18, stiffness: 90, mass: 0.9},
  });
  const p2Spring = spring({
    frame: frame - 20,
    fps,
    config: {damping: 18, stiffness: 90, mass: 0.9},
  });
  const vsSpring = spring({frame: frame - 26, fps, config: {damping: 12}});
  const vsPulse = 1 + 0.035 * Math.sin(frame * 0.12);
  const zoom = 1.04 + frame * 0.00035;
  const sweepTop = -260 + ((frame * 5) % (1080 + 520));

  return (
    <AbsoluteFill style={{background: theme.bg, overflow: 'hidden'}}>
      <Img
        src={staticFile('battle_planet.png')}
        style={{
          position: 'absolute',
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          opacity: 0.42,
          filter: 'brightness(0.45) saturate(0.85)',
          transform: `scale(${zoom})`,
        }}
      />
      <AbsoluteFill
        style={{
          background:
            'radial-gradient(ellipse at 50% 42%, rgba(18,54,92,0.5) 0%, rgba(7,17,31,0.94) 62%, #050b14 100%)',
        }}
      />
      <StarField frame={frame} />
      <ScanLines opacity={0.4} />
      {/* 扫描光带 */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: sweepTop,
          height: 240,
          background:
            'linear-gradient(180deg, transparent 0%, rgba(119,242,255,0.10) 50%, transparent 100%)',
        }}
      />

      {/* 标题 */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: 176,
          textAlign: 'center',
          opacity: fadeIn * (1 - fadeOut),
          transform: `translateY(${titleY}px)`,
        }}
      >
        <div
          style={{
            fontSize: 24,
            letterSpacing: 12,
            color: withAlpha(theme.cyan, 0.85),
            fontFamily: theme.sans,
            textShadow: `0 0 18px ${withAlpha(theme.cyan, 0.5)}`,
          }}
        >
          SILICONWORLD · AI VS AI LIVE CAST
        </div>
        <div
          style={{
            marginTop: 16,
            fontSize: 82,
            fontWeight: 900,
            letterSpacing: 10,
            color: theme.text,
            fontFamily: theme.sans,
            textShadow: `0 0 34px ${withAlpha(theme.cyan, 0.35)}, 0 0 90px rgba(0,0,0,0.8)`,
          }}
        >
          双 AI 指挥官演武场
        </div>
        <div
          style={{
            marginTop: 14,
            fontSize: 25,
            letterSpacing: 3,
            color: theme.muted,
            fontFamily: theme.sans,
          }}
        >
          两个模型，一张地图，一场没有剧本的战争
        </div>
      </div>

      {/* 选手卡 */}
      <div
        style={{
          position: 'absolute',
          left: 150,
          top: 520,
          width: 520,
          height: 380,
          transform: `translateX(${interpolate(p1Spring, [0, 1], [-620, 0])}px)`,
          opacity: p1Spring,
        }}
      >
        <CommanderCard player={P1} frame={frame} side="left" />
      </div>
      <div
        style={{
          position: 'absolute',
          right: 150,
          top: 520,
          width: 520,
          height: 380,
          transform: `translateX(${interpolate(p2Spring, [0, 1], [620, 0])}px)`,
          opacity: p2Spring,
        }}
      >
        <CommanderCard player={P2} frame={frame} side="right" />
      </div>

      {/* VS */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: 650,
          textAlign: 'center',
          opacity: vsSpring,
          transform: `scale(${interpolate(vsSpring, [0, 1], [0.4, 1]) * vsPulse})`,
        }}
      >
        <span
          style={{
            fontSize: 96,
            fontWeight: 900,
            fontStyle: 'italic',
            letterSpacing: 4,
            color: withAlpha(theme.text, 0.9),
            fontFamily: theme.sans,
            textShadow: `0 0 30px ${withAlpha(theme.cyan, 0.55)}, 0 0 60px ${withAlpha(theme.coral, 0.35)}`,
          }}
        >
          VS
        </span>
      </div>

      {/* 底部信息 */}
      <div
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          bottom: 44,
          textAlign: 'center',
          fontSize: 17,
          letterSpacing: 5,
          color: withAlpha(theme.muted, 0.75),
          fontFamily: theme.sans,
          opacity: fadeIn * (1 - fadeOut),
        }}
      >
        REAL MATCH · NO SCRIPT · REAL AI COMMANDERS
      </div>

      {/* 转场压黑 */}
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

const CommanderCard: React.FC<{
  player: PlayerInfo;
  frame: number;
  side: 'left' | 'right';
}> = ({player, frame, side}) => {
  const glow = 0.55 + 0.45 * Math.sin(frame * 0.05 + (side === 'left' ? 0 : 1.7));
  return (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        background:
          'linear-gradient(160deg, rgba(9,22,40,0.94), rgba(6,14,27,0.9))',
        border: `1px solid ${withAlpha(player.color, 0.45)}`,
        borderRadius: 18,
        padding: '28px 32px',
        boxShadow: `0 0 40px ${withAlpha(player.color, 0.16)}, inset 0 0 60px rgba(0,0,0,0.4)`,
        fontFamily: theme.sans,
        color: theme.text,
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          position: 'absolute',
          top: 0,
          [side === 'left' ? 'left' : 'right']: 0,
          width: 220,
          height: 4,
          background: `linear-gradient(90deg, ${withAlpha(player.color, 0)}, ${player.color})`,
          opacity: glow,
        }}
      />
      <div
        style={{
          position: 'absolute',
          right: -40,
          bottom: -60,
          width: 240,
          height: 240,
          borderRadius: '50%',
          background: `radial-gradient(circle, ${withAlpha(player.color, 0.16)} 0%, transparent 70%)`,
        }}
      />
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
        }}
      >
        <span
          style={{
            fontSize: 15,
            letterSpacing: 7,
            color: player.color,
            fontWeight: 700,
          }}
        >
          {player.tag}
        </span>
        <span
          style={{
            fontSize: 14,
            letterSpacing: 3,
            color: withAlpha(theme.muted, 0.8),
          }}
        >
          {player.side} · AI COMMANDER
        </span>
      </div>
      <div
        style={{
          marginTop: 14,
          fontSize: 58,
          fontWeight: 900,
          letterSpacing: 4,
          color: player.color,
          textShadow: `0 0 26px ${withAlpha(player.color, 0.45)}`,
          lineHeight: 1.1,
        }}
      >
        {player.name}
      </div>
      <div style={{marginTop: 8, fontSize: 20, color: theme.text}}>
        {player.style}
      </div>
      <div
        style={{
          marginTop: 18,
          fontSize: 21,
          lineHeight: 1.5,
          color: theme.muted,
          fontStyle: 'italic',
        }}
      >
        「{player.persona}」
      </div>
      <div
        style={{
          marginTop: 20,
          height: 1,
          background: `linear-gradient(90deg, ${withAlpha(player.color, 0.5)}, transparent)`,
        }}
      />
      <div
        style={{
          marginTop: 16,
          display: 'flex',
          gap: 10,
          alignItems: 'center',
          fontSize: 16,
          color: withAlpha(theme.muted, 0.95),
        }}
      >
        <span style={{color: player.color}}>开局编制</span>
        <span>{player.kit}</span>
      </div>
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 战术地图
// ─────────────────────────────────────────────────────────────────────────────
const MAP_SIZE = 840;

const interpPos = (
  id: string,
  idx: number,
  frac: number,
): {x: number; y: number} | null => {
  const a = FRAME_POSITIONS[idx]?.get(id);
  const b = FRAME_POSITIONS[idx + 1]?.get(id);
  if (a && b) {
    return {x: a.x + (b.x - a.x) * frac, y: a.y + (b.y - a.y) * frac};
  }
  return a || b || LAST_KNOWN_POS.get(id) || null;
};

const unitBadge = (t: string): {size: number; shape: 'circle' | 'diamond' | 'triangle' | 'square'} => {
  switch (t) {
    case 'soldier':
      return {size: 13, shape: 'circle'};
    case 'scout':
      return {size: 11, shape: 'circle'};
    case 'mecha':
      return {size: 20, shape: 'diamond'};
    case 'executor':
      return {size: 24, shape: 'diamond'};
    case 'artillery':
      return {size: 18, shape: 'triangle'};
    case 'worker':
      return {size: 10, shape: 'circle'};
    default:
      return {size: 12, shape: 'square'};
  }
};

const isPowerBuilding = (t: string) =>
  [
    'wind_turbine',
    'tesla_tower',
    'wireless_power_tower',
    'satellite_substation',
    'solar_panel',
    'thermal_power_plant',
    'geothermal_power_station',
    'mini_fusion_power_plant',
    'accumulator',
    'ray_receiver',
    'artificial_star',
    'supply_station',
  ].includes(t);

const isMilitaryBuilding = (t: string) =>
  [
    'barracks',
    'vehicle_factory',
    'airfield',
    'gauss_turret',
    'missile_turret',
    'frontline_repair_station',
    'ammo_factory',
  ].includes(t);

const BUILDING_ZH: Record<string, string> = {
  battlefield_analysis_base: '基地',
  wind_turbine: '风电',
  tesla_tower: '电塔',
  wireless_power_tower: '无线输电塔',
  satellite_substation: '卫星变电站',
  solar_panel: '太阳能板',
  thermal_power_plant: '火电厂',
  geothermal_power_station: '地热电站',
  mini_fusion_power_plant: '微型聚变堆',
  accumulator: '储能罐',
  ray_receiver: '射线接收站',
  artificial_star: '人造恒星',
  barracks: '兵营',
  vehicle_factory: '战车工厂',
  airfield: '机场',
  supply_station: '补给站',
  mining_machine: '采矿机',
  advanced_mining_machine: '高级采矿机',
  arc_smelter: '电弧熔炉',
  assembling_machine_mk1: '组装机 I',
  assembling_machine_mk2: '组装机 II',
  assembling_machine_mk3: '组装机 III',
  gauss_turret: '高斯炮塔',
  missile_turret: '导弹塔',
};

const TacticalMap: React.FC<{
  tickFloat: number;
  idx: number;
  frac: number;
  frame: number;
}> = ({tickFloat, idx, frac, frame}) => {
  const vp = battle.meta.viewport;
  const scale = MAP_SIZE / Math.max(vp.w, vp.h);
  const fr = battle.frames[idx];
  const px = (x: number) => (x - vp.x) * scale;
  const py = (y: number) => (y - vp.y) * scale;

  // 最近的伤害 / 摧毁事件（只扫当前 tick 前 30 tick）
  const flashes: {x: number; y: number; age: number}[] = [];
  const destroys: {x: number; y: number; age: number; type: string}[] = [];
  let ei = countEventsUpTo(tickFloat + 0.5);
  while (ei > 0) {
    const e = EVENTS[ei - 1];
    const age = clamp(tickFloat - e.tick, 0, 31);
    if (age > 30) break;
    if (e.type === 'damage_applied' && e.payload) {
      const x = Number(e.payload.x ?? 0);
      const y = Number(e.payload.y ?? 0);
      const pos = (e.payload.target_id && FRAME_POSITIONS[idx]?.get(String(e.payload.target_id))) || {x, y};
      flashes.push({x: pos.x, y: pos.y, age});
    } else if (e.type === 'entity_destroyed' && e.payload) {
      destroys.push({
        x: Number(e.payload.x ?? 0),
        y: Number(e.payload.y ?? 0),
        age,
        type: String(e.payload.entity_type ?? ''),
      });
    }
    ei -= 1;
  }

  // 基地受击红环
  const baseHitRings: {x: number; y: number; age: number; color: string}[] = [];
  for (const pid of PLAYER_IDS) {
    const hit = lastBaseHitTick(pid, tickFloat);
    if (hit === null) continue;
    const age = tickFloat - hit;
    const pos = BASE_POS[pid];
    if (age <= 25 && pos) {
      baseHitRings.push({x: pos.x, y: pos.y, age, color: PLAYER_COLORS[pid]});
    }
  }

  const gridLines = Math.ceil(Math.max(vp.w, vp.h) / 4) + 1;

  return (
    <div
      style={{
        width: MAP_SIZE,
        height: MAP_SIZE,
        position: 'relative',
        background:
          'radial-gradient(circle at 50% 45%, rgba(20,46,78,0.55), rgba(4,10,20,0.97) 78%)',
        border: `1px solid ${theme.line}`,
        borderRadius: 12,
        overflow: 'hidden',
        boxShadow: 'inset 0 0 90px rgba(0,0,0,0.6)',
      }}
    >
      {/* 网格 */}
      {Array.from({length: gridLines}).map((_, i) => (
        <div
          key={`v${i}`}
          style={{
            position: 'absolute',
            left: i * 4 * scale,
            top: 0,
            bottom: 0,
            width: 1,
            background: withAlpha(theme.cyan, i % 5 === 0 ? 0.11 : 0.05),
          }}
        />
      ))}
      {Array.from({length: gridLines}).map((_, i) => (
        <div
          key={`h${i}`}
          style={{
            position: 'absolute',
            top: i * 4 * scale,
            left: 0,
            right: 0,
            height: 1,
            background: withAlpha(theme.cyan, i % 5 === 0 ? 0.11 : 0.05),
          }}
        />
      ))}

      {/* 双方基地光晕 */}
      {PLAYER_IDS.map((pid) => {
        const pos = BASE_POS[pid];
        if (!pos) return null;
        const hit = lastBaseHitTick(pid, tickFloat);
        const hitAge = hit === null ? 999 : tickFloat - hit;
        if (!fr.buildings.some((b) => b.t === 'battlefield_analysis_base' && b.o === pid)) {
          return null;
        }
        const intensity = hitAge < 20 ? 0.5 : 0.28;
        return (
          <div
            key={`glow-${pid}`}
            style={{
              position: 'absolute',
              left: px(pos.x) - 150,
              top: py(pos.y) - 150,
              width: 300,
              height: 300,
              borderRadius: '50%',
              background: `radial-gradient(circle, ${withAlpha(PLAYER_COLORS[pid], intensity)} 0%, ${withAlpha(
                PLAYER_COLORS[pid],
                intensity * 0.25,
              )} 42%, transparent 70%)`,
            }}
          />
        );
      })}

      {/* 基地 */}
      {PLAYER_IDS.map((pid) => {
        const pos = BASE_POS[pid];
        if (!pos) return null;
        const hit = lastBaseHitTick(pid, tickFloat);
        const hitAge = hit === null ? 999 : tickFloat - hit;
        if (!fr.buildings.some((b) => b.t === 'battlefield_analysis_base' && b.o === pid)) {
          return null;
        }
        const player = PLAYER_BY_ID[pid];
        return (
          <div
            key={`base-${pid}`}
            style={{
              position: 'absolute',
              left: px(pos.x) - 23,
              top: py(pos.y) - 23,
              width: 46,
              height: 46,
              background: PLAYER_COLORS[pid],
              borderRadius: 4,
              border: `2px solid ${withAlpha('#ffffff', 0.85)}`,
              boxShadow: `0 0 18px ${PLAYER_COLORS[pid]}, 0 0 40px ${withAlpha(PLAYER_COLORS[pid], 0.6)}`,
              opacity: hitAge < 6 ? 0.65 : 1,
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: -28,
                top: 48,
                width: 100,
                textAlign: 'center',
                fontSize: 14,
                letterSpacing: 2,
                color: PLAYER_COLORS[pid],
                fontWeight: 700,
                textShadow: `0 0 8px ${withAlpha(PLAYER_COLORS[pid], 0.8)}`,
                whiteSpace: 'nowrap',
              }}
            >
              {player.name}
            </div>
          </div>
        );
      })}

      {/* 普通建筑 */}
      {fr.buildings.map((b) => {
        if (b.t === 'battlefield_analysis_base') return null;
        const color = PLAYER_COLORS[b.o] || theme.muted;
        const power = isPowerBuilding(b.t);
        const military = isMilitaryBuilding(b.t);
        const size = military ? 17 : power ? 15 : 15;
        return (
          <div
            key={b.id}
            title={BUILDING_ZH[b.t] || b.t}
            style={{
              position: 'absolute',
              left: px(b.x) - size / 2,
              top: py(b.y) - size / 2,
              width: size,
              height: size,
              background: withAlpha(color, military ? 0.92 : power ? 0.6 : 0.75),
              border: military ? `1px solid ${withAlpha('#ffffff', 0.55)}` : 'none',
              borderRadius: 2,
              opacity: b.s === 'no_power' ? 0.45 : 1,
            }}
          />
        );
      })}

      {/* 单位拖尾（最近 3 个采样位置） */}
      {fr.units.map((u) => {
        const badge = unitBadge(u.t);
        const color = PLAYER_COLORS[u.o] || theme.muted;
        return [1, 2, 3].map((k) => {
          const p = FRAME_POSITIONS[idx - k]?.get(u.id);
          if (!p) return null;
          const s = badge.size * (1 - k * 0.22);
          return (
            <div
              key={`trail-${u.id}-${k}`}
              style={{
                position: 'absolute',
                left: px(p.x) - s / 2,
                top: py(p.y) - s / 2,
                width: s,
                height: s,
                borderRadius: '50%',
                background: color,
                opacity: 0.26 * (4 - k) * 0.33,
              }}
            />
          );
        });
      })}

      {/* 单位 */}
      {fr.units.map((u) => {
        const pos = interpPos(u.id, idx, frac) || {x: u.x, y: u.y};
        const color = PLAYER_COLORS[u.o] || theme.muted;
        const badge = unitBadge(u.t);
        const size = badge.size;
        const damaged = u.mhp > 0 && u.hp < u.mhp;
        const hpPct = u.mhp > 0 ? clamp(u.hp / u.mhp, 0, 1) : 0;
        const transform =
          badge.shape === 'diamond' ? 'rotate(45deg)' : undefined;
        const clipPath =
          badge.shape === 'triangle'
            ? 'polygon(50% 0%, 100% 100%, 0% 100%)'
            : undefined;
        const isExecutor = u.t === 'executor';
        return (
          <div
            key={u.id}
            style={{
              position: 'absolute',
              left: px(pos.x) - size / 2,
              top: py(pos.y) - size / 2,
              width: size,
              height: size,
              background: color,
              borderRadius: badge.shape === 'square' ? 2 : '50%',
              transform,
              clipPath,
              boxShadow: `0 0 ${isExecutor ? 14 : 7}px ${withAlpha(color, 0.9)}`,
            }}
          >
            {isExecutor && (
              <div
                style={{
                  position: 'absolute',
                  inset: -6,
                  border: `2px solid ${withAlpha(color, 0.65)}`,
                  borderRadius: '50%',
                  transform: `rotate(${frame * 2.2}deg)`,
                  boxShadow: `0 0 12px ${withAlpha(color, 0.5)}`,
                }}
              />
            )}
            {damaged && (u.t === 'mecha' || isExecutor) && (
              <div
                style={{
                  position: 'absolute',
                  left: -3,
                  bottom: -7,
                  width: size + 6,
                  height: 3,
                  background: 'rgba(0,0,0,0.55)',
                  borderRadius: 2,
                }}
              >
                <div
                  style={{
                    width: `${hpPct * 100}%`,
                    height: '100%',
                    background: hpPct > 0.35 ? color : theme.coral,
                    borderRadius: 2,
                  }}
                />
              </div>
            )}
          </div>
        );
      })}

      {/* 受击闪光 */}
      {flashes.map((f, i) => {
        const t = clamp(f.age / 30, 0, 1);
        const r = 10 + t * 26;
        return (
          <div
            key={`flash-${i}`}
            style={{
              position: 'absolute',
              left: px(f.x) - r / 2,
              top: py(f.y) - r / 2,
              width: r,
              height: r,
              borderRadius: '50%',
              border: `2px solid ${withAlpha(theme.coral, 0.85 * (1 - t))}`,
              boxShadow: `0 0 ${r}px ${withAlpha(theme.coral, 0.4 * (1 - t))}`,
            }}
          />
        );
      })}

      {/* 基地受击红环 */}
      {baseHitRings.map((r, i) => {
        const t = clamp(r.age / 25, 0, 1);
        const size = 40 + t * 110;
        return (
          <div
            key={`base-ring-${i}`}
            style={{
              position: 'absolute',
              left: px(r.x) - size / 2,
              top: py(r.y) - size / 2,
              width: size,
              height: size,
              borderRadius: '50%',
              border: `2px solid ${withAlpha(theme.coral, 0.75 * (1 - t))}`,
            }}
          />
        );
      })}

      {/* 摧毁 X */}
      {destroys.map((d, i) => {
        const t = clamp(d.age / 30, 0, 1);
        const opacity = 1 - t;
        const s = 16;
        return (
          <div
            key={`destroy-${i}`}
            style={{
              position: 'absolute',
              left: px(d.x) - s / 2,
              top: py(d.y) - s / 2,
              width: s,
              height: s,
              opacity,
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: s / 2 - 1,
                width: s,
                height: 2,
                background: theme.coral,
                transform: 'rotate(45deg)',
                boxShadow: `0 0 8px ${theme.coral}`,
              }}
            />
            <div
              style={{
                position: 'absolute',
                left: 0,
                top: s / 2 - 1,
                width: s,
                height: 2,
                background: theme.coral,
                transform: 'rotate(-45deg)',
                boxShadow: `0 0 8px ${theme.coral}`,
              }}
            />
            {(d.type === 'mecha' || d.type === 'executor') && (
              <div
                style={{
                  position: 'absolute',
                  left: -34,
                  top: -26,
                  width: 84,
                  textAlign: 'center',
                  fontSize: 13,
                  fontWeight: 700,
                  letterSpacing: 1,
                  color: theme.coral,
                  opacity,
                  textShadow: '0 0 8px rgba(0,0,0,0.9)',
                  whiteSpace: 'nowrap',
                }}
              >
                机甲损失
              </div>
            )}
          </div>
        );
      })}

      {/* 四角标记 */}
      {[
        {left: 8, top: 8, borderLeft: true, borderTop: true},
        {right: 8, top: 8, borderRight: true, borderTop: true},
        {left: 8, bottom: 8, borderLeft: true, borderBottom: true},
        {right: 8, bottom: 8, borderRight: true, borderBottom: true},
      ].map((c, i) => (
        <div
          key={`corner-${i}`}
          style={{
            position: 'absolute',
            width: 18,
            height: 18,
            left: c.left,
            right: c.right,
            top: c.top,
            bottom: c.bottom,
            borderLeft: c.borderLeft ? `2px solid ${withAlpha(theme.cyan, 0.5)}` : undefined,
            borderRight: c.borderRight ? `2px solid ${withAlpha(theme.cyan, 0.5)}` : undefined,
            borderTop: c.borderTop ? `2px solid ${withAlpha(theme.cyan, 0.5)}` : undefined,
            borderBottom: c.borderBottom ? `2px solid ${withAlpha(theme.cyan, 0.5)}` : undefined,
          }}
        />
      ))}

      {/* 图例 */}
      <div
        style={{
          position: 'absolute',
          left: 14,
          bottom: 14,
          display: 'flex',
          alignItems: 'center',
          gap: 18,
          padding: '7px 14px',
          background: 'rgba(4,11,22,0.82)',
          border: `1px solid ${withAlpha(theme.line, 0.7)}`,
          borderRadius: 8,
          fontFamily: theme.sans,
          fontSize: 13,
          color: withAlpha(theme.muted, 0.92),
        }}
      >
        <span style={{display: 'flex', alignItems: 'center', gap: 6}}>
          <span style={{width: 10, height: 10, borderRadius: '50%', background: theme.cyan}} />步兵
        </span>
        <span style={{display: 'flex', alignItems: 'center', gap: 6}}>
          <span style={{width: 11, height: 11, background: theme.gold, transform: 'rotate(45deg)'}} />机甲
        </span>
        <span style={{display: 'flex', alignItems: 'center', gap: 6}}>
          <span style={{width: 0, height: 0, borderLeft: '6px solid transparent', borderRight: '6px solid transparent', borderBottom: `11px solid ${theme.violet}`}} />火炮
        </span>
        <span style={{display: 'flex', alignItems: 'center', gap: 6}}>
          <span style={{width: 11, height: 11, borderRadius: 2, background: withAlpha(theme.muted, 0.8)}} />建筑
        </span>
      </div>

      <ScanLines opacity={0.35} />
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 数据面板
// ─────────────────────────────────────────────────────────────────────────────
const PANEL_WIDTH = 940;

const HqCard: React.FC<{
  player: PlayerInfo;
  row: SeriesRow;
  hitAge: number | null;
  hpOverride: number | null;
}> = ({player, row, hitAge, hpOverride}) => {
  const hp = Math.max(0, Math.round(hpOverride ?? row[`${player.id}_base_hp`] ?? 0));
  const mhp = Math.max(1, Math.round(row[`${player.id}_base_mhp`] || MAX_BASE_HP));
  const pct = clamp(hp / mhp, 0, 1);
  const hit = hitAge !== null && hitAge < 18;
  const shake = hit ? Math.sin(hitAge! * 2.4) * 3.2 * (1 - hitAge! / 18) : 0;
  return (
    <div
      style={{
        flex: 1,
        background: hit
          ? 'linear-gradient(160deg, rgba(64,18,20,0.85), rgba(10,24,44,0.92))'
          : theme.surface,
        border: `1px solid ${hit ? withAlpha(theme.coral, 0.75) : theme.line}`,
        borderRadius: 12,
        padding: '14px 18px',
        transform: `translateX(${shake}px)`,
        boxShadow: hit ? `0 0 26px ${withAlpha(theme.coral, 0.28)}` : 'none',
        fontFamily: theme.sans,
      }}
    >
      <div style={{display: 'flex', alignItems: 'baseline', gap: 10}}>
        <span
          style={{
            width: 9,
            height: 9,
            borderRadius: 2,
            background: player.color,
            boxShadow: `0 0 10px ${player.color}`,
            display: 'inline-block',
          }}
        />
        <span style={{fontSize: 24, fontWeight: 800, color: player.color}}>
          {player.name}
        </span>
        <span style={{fontSize: 12, letterSpacing: 3, color: withAlpha(theme.muted, 0.7)}}>
          {player.tag} · {player.side}
        </span>
        <span
          style={{
            marginLeft: 'auto',
            fontSize: 36,
            fontWeight: 800,
            color: hit ? theme.coral : theme.text,
            fontVariantNumeric: 'tabular-nums',
            lineHeight: 1,
          }}
        >
          {hp}
        </span>
      </div>
      <div
        style={{
          marginTop: 12,
          height: 14,
          borderRadius: 7,
          background: 'rgba(255,255,255,0.08)',
          overflow: 'hidden',
          border: `1px solid ${withAlpha(theme.line, 0.5)}`,
        }}
      >
        <div
          style={{
            width: `${pct * 100}%`,
            height: '100%',
            background: `linear-gradient(90deg, ${withAlpha(player.color, 0.9)}, ${player.color})`,
            boxShadow: `0 0 12px ${withAlpha(player.color, 0.7)}`,
          }}
        />
      </div>
      <div
        style={{
          marginTop: 8,
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: 13,
          color: withAlpha(theme.muted, 0.8),
        }}
      >
        <span>HQ 结构完整度</span>
        <span style={{fontVariantNumeric: 'tabular-nums'}}>
          {hp} / {mhp}
        </span>
      </div>
    </div>
  );
};

const COMPOSITION = [
  {key: 'soldiers', label: '步兵', color: null as string | null},
  {key: 'mechas', label: '机甲', color: theme.gold},
  {key: 'executors', label: '执行体', color: theme.mint},
  {key: 'artillery', label: '火炮', color: theme.violet},
];

const ArmyRow: React.FC<{player: PlayerInfo; row: SeriesRow}> = ({player, row}) => {
  const total = row[`${player.id}_army`] ?? 0;
  const parts = COMPOSITION.map((c) => ({
    ...c,
    value: row[`${player.id}_${c.key}`] ?? 0,
  }));
  const rest = Math.max(
    0,
    total - parts.reduce((acc, p) => acc + p.value, 0),
  );
  const segments = [...parts.map((p) => ({
    key: p.key,
    color: p.color || player.color,
    value: p.value,
  })), {key: 'rest', color: 'rgba(255,255,255,0.32)', value: rest}];
  return (
    <div style={{display: 'flex', alignItems: 'center', gap: 16, height: 54}}>
      <div style={{width: 104, display: 'flex', alignItems: 'baseline', gap: 8}}>
        <span style={{fontSize: 15, color: player.color, fontWeight: 700}}>
          {player.side}
        </span>
        <span
          style={{
            fontSize: 38,
            fontWeight: 900,
            color: player.color,
            fontVariantNumeric: 'tabular-nums',
            lineHeight: 1,
          }}
        >
          {total}
        </span>
      </div>
      <div style={{flex: 1}}>
        <div
          style={{
            height: 16,
            borderRadius: 8,
            overflow: 'hidden',
            display: 'flex',
            background: 'rgba(255,255,255,0.07)',
            border: `1px solid ${withAlpha(theme.line, 0.45)}`,
          }}
        >
          {segments.map((s) =>
            s.value > 0 ? (
              <div
                key={s.key}
                style={{
                  width: `${(s.value / Math.max(1, total)) * 100}%`,
                  minWidth: 3,
                  height: '100%',
                  background: s.color,
                  opacity: 0.92,
                }}
              />
            ) : null,
          )}
        </div>
        <div
          style={{
            marginTop: 5,
            fontSize: 12,
            color: withAlpha(theme.muted, 0.8),
            display: 'flex',
            gap: 12,
          }}
        >
          <span>步兵 {row[`${player.id}_soldiers`] ?? 0}</span>
          <span>机甲 {row[`${player.id}_mechas`] ?? 0}</span>
          <span>执行体 {row[`${player.id}_executors`] ?? 0}</span>
          <span>火炮 {row[`${player.id}_artillery`] ?? 0}</span>
          <span style={{marginLeft: 'auto'}}>
            HP {row[`${player.id}_army_hp`] ?? 0} · 建筑{' '}
            {row[`${player.id}_buildings`] ?? 0}
          </span>
        </div>
      </div>
    </div>
  );
};

const ArmyCurve: React.FC<{idx: number; width: number}> = ({idx, width}) => {
  const h = 158;
  const padRight = 34;
  const w = width - padRight;
  const n = Math.max(1, battle.series.length - 1);
  const xOf = (i: number) => (i / n) * w;
  const yOf = (v: number) => h - (clamp(v, 0, MAX_ARMY) / MAX_ARMY) * (h - 14) - 4;
  const upTo = (pid: string) =>
    battle.series
      .slice(0, idx + 1)
      .map(
        (row, i) =>
          `${xOf(i).toFixed(1)},${yOf(row[`${pid}_army`] ?? 0).toFixed(1)}`,
      )
      .join(' ');
  const current = battle.series[Math.min(idx, battle.series.length - 1)];
  const dotX = xOf(Math.min(idx, battle.series.length - 1));

  return (
    <svg width={width} height={h}>
      {[0, 0.5, 1].map((f) => (
        <g key={f}>
          <line
            x1={0}
            x2={w}
            y1={yOf(MAX_ARMY * f) + 4}
            y2={yOf(MAX_ARMY * f) + 4}
            stroke={withAlpha(theme.line, 0.55)}
            strokeDasharray="3 6"
          />
          <text
            x={w + 7}
            y={yOf(MAX_ARMY * f) + 8}
            fill={withAlpha(theme.muted, 0.65)}
            fontSize={11}
            fontFamily={theme.sans}
          >
            {Math.round(MAX_ARMY * f)}
          </text>
        </g>
      ))}
      {PLAYER_IDS.map((pid) => (
        <g key={`line-${pid}`}>
          <polyline
            fill="none"
            stroke={PLAYER_COLORS[pid]}
            strokeWidth={2.8}
            strokeLinejoin="round"
            strokeLinecap="round"
            points={upTo(pid)}
          />
          <circle
            cx={dotX}
            cy={yOf(current?.[`${pid}_army`] ?? 0)}
            r={5}
            fill={PLAYER_COLORS[pid]}
            style={{filter: `drop-shadow(0 0 7px ${PLAYER_COLORS[pid]})`}}
          />
        </g>
      ))}
    </svg>
  );
};

const EventRow: React.FC<{event: TickEvent; latest: boolean}> = ({event, latest}) => {
  const color = EVENT_COLORS[event.type] || theme.muted;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        height: 52,
        padding: '0 12px',
        borderRadius: 8,
        background: latest ? withAlpha(theme.coral, 0.1) : 'rgba(255,255,255,0.025)',
        border: `1px solid ${latest ? withAlpha(theme.coral, 0.45) : 'transparent'}`,
        borderLeft: `3px solid ${latest ? theme.coral : withAlpha(color, 0.6)}`,
      }}
    >
      <span
        style={{
          width: 20,
          fontSize: 16,
          color: latest ? theme.coral : withAlpha(color, 0.9),
          textAlign: 'center',
        }}
      >
        {EVENT_ICONS[event.type] || '·'}
      </span>
      <span
        style={{
          width: 62,
          fontSize: 12,
          color: withAlpha(theme.muted, 0.6),
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        t {event.tick}
      </span>
      <span
        style={{
          flex: 1,
          fontSize: 18,
          color: latest ? theme.text : withAlpha(theme.text, 0.82),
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

const LeadBadge: React.FC<{row: SeriesRow}> = ({row}) => {
  const d = (row[`${P1.id}_army`] ?? 0) - (row[`${P2.id}_army`] ?? 0);
  const lead = d > 0 ? P1 : d < 0 ? P2 : null;
  const color = lead ? lead.color : withAlpha(theme.muted, 0.8);
  return (
    <div
      style={{
        marginLeft: 'auto',
        display: 'flex',
        alignItems: 'center',
        gap: 7,
        padding: '3px 12px',
        borderRadius: 20,
        background: lead ? withAlpha(color, 0.14) : 'rgba(255,255,255,0.05)',
        border: `1px solid ${lead ? withAlpha(color, 0.5) : withAlpha(theme.line, 0.8)}`,
        fontSize: 13,
        letterSpacing: 1,
        color,
        fontWeight: 700,
      }}
    >
      <span
        style={{
          width: 7,
          height: 7,
          borderRadius: '50%',
          background: color,
          boxShadow: `0 0 7px ${color}`,
        }}
      />
      {lead ? `${lead.side}领先 ${Math.abs(d)}` : '势均力敌'}
    </div>
  );
};

const StatsPanel: React.FC<{tickFloat: number; idx: number; frame: number}> = ({
  tickFloat,
  idx,
  frame,
}) => {
  const row = battle.series[Math.min(idx, battle.series.length - 1)] || {
    tick: 0,
  };
  const recent = recentEvents(Math.round(tickFloat), 3);
  const curveWidth = PANEL_WIDTH - 32;
  const hitAge = (pid: string) => {
    const t = lastBaseHitTick(pid, tickFloat);
    return t === null ? null : tickFloat - t;
  };

  return (
    <div
      style={{
        width: PANEL_WIDTH,
        height: MAP_SIZE,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        fontFamily: theme.sans,
        color: theme.text,
      }}
    >
      <div style={{display: 'flex', gap: 12, height: 150}}>
        {PLAYER_IDS.map((pid) => (
          <HqCard
            key={pid}
            player={PLAYER_BY_ID[pid]}
            row={row}
            hitAge={hitAge(pid)}
            hpOverride={baseHpNow(pid, tickFloat)}
          />
        ))}
      </div>

      <div
        style={{
          height: 162,
          background: theme.surface,
          border: `1px solid ${theme.line}`,
          borderRadius: 12,
          padding: '8px 16px',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-around',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            fontSize: 13,
            letterSpacing: 3,
            color: withAlpha(theme.muted, 0.85),
          }}
        >
          兵力对比
          <LeadBadge row={row} />
        </div>
        {PLAYER_IDS.map((pid) => (
          <ArmyRow key={pid} player={PLAYER_BY_ID[pid]} row={row} />
        ))}
      </div>

      <div
        style={{
          height: 214,
          background: theme.surface,
          border: `1px solid ${theme.line}`,
          borderRadius: 12,
          padding: '14px 16px',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'baseline',
            marginBottom: 8,
            fontSize: 14,
            color: withAlpha(theme.muted, 0.85),
          }}
        >
          <span style={{letterSpacing: 3}}>兵力曲线</span>
          <span
            style={{
              marginLeft: 'auto',
              fontSize: 12,
              color: withAlpha(theme.muted, 0.6),
            }}
          >
            峰值 {MAX_ARMY} · 当前 t {Math.round(tickFloat)}
          </span>
        </div>
        <ArmyCurve idx={idx} width={curveWidth} />
      </div>

      <div
        style={{
          flex: 1,
          minHeight: 0,
          background: theme.surface,
          border: `1px solid ${theme.line}`,
          borderRadius: 12,
          padding: '12px 16px',
          display: 'flex',
          flexDirection: 'column',
        }}
      >
        <div
          style={{
            fontSize: 14,
            letterSpacing: 3,
            color: withAlpha(theme.muted, 0.85),
            marginBottom: 10,
          }}
        >
          战场动态
        </div>
        <div style={{display: 'flex', flexDirection: 'column', gap: 8, flex: 1}}>
          {recent.length === 0 ? (
            <div style={{fontSize: 17, color: withAlpha(theme.muted, 0.65)}}>
              双方正在扩张 · 尚未交火
            </div>
          ) : (
            recent.map((e, i) => (
              <EventRow key={`${e.tick}-${i}`} event={e} latest={i === 0} />
            ))
          )}
        </div>
        <div
          style={{
            marginTop: 8,
            fontSize: 11,
            letterSpacing: 2,
            color: withAlpha(theme.muted, 0.4),
            textAlign: 'right',
          }}
        >
          FRAME {frame}
        </div>
      </div>
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 顶栏 / ticker / 字幕 / 语录卡
// ─────────────────────────────────────────────────────────────────────────────
const TopBar: React.FC<{tickFloat: number}> = ({tickFloat}) => {
  const gameSec = tickFloat / TICK_RATE;
  const mm = String(Math.floor(gameSec / 60)).padStart(2, '0');
  const ss = String(Math.floor(gameSec % 60)).padStart(2, '0');
  return (
    <div
      style={{
        position: 'absolute',
        left: 60,
        top: 6,
        width: 1800,
        height: 84,
        display: 'flex',
        alignItems: 'center',
        fontFamily: theme.sans,
        color: theme.text,
        borderBottom: `1px solid ${withAlpha(theme.line, 0.7)}`,
      }}
    >
      <div style={{width: 520, display: 'flex', flexDirection: 'column', gap: 4}}>
        <span style={{fontSize: 20, fontWeight: 700, letterSpacing: 2}}>
          SILICONWORLD · 双 AI 指挥官演武场
        </span>
        <span
          style={{
            fontSize: 12,
            letterSpacing: 4,
            color: withAlpha(theme.muted, 0.6),
          }}
        >
          AI VS AI · {battle.meta.planet_id.toUpperCase()} · ELIMINATION
        </span>
      </div>
      <div
        style={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 18,
          fontSize: 26,
          fontWeight: 800,
        }}
      >
        <span style={{color: P1.color}}>{P1.name}</span>
        <span style={{color: withAlpha(theme.muted, 0.55), fontSize: 18, fontWeight: 500}}>
          {P1.side}
        </span>
        <span style={{color: withAlpha(theme.muted, 0.5), fontSize: 16, letterSpacing: 3}}>
          VS
        </span>
        <span style={{color: withAlpha(theme.muted, 0.55), fontSize: 18, fontWeight: 500}}>
          {P2.side}
        </span>
        <span style={{color: P2.color}}>{P2.name}</span>
      </div>
      <div
        style={{
          width: 420,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-end',
          gap: 18,
          fontVariantNumeric: 'tabular-nums',
        }}
      >
        <div style={{textAlign: 'right'}}>
          <div
            style={{
              fontSize: 34,
              fontWeight: 700,
              letterSpacing: 2,
              lineHeight: 1,
            }}
          >
            {mm}:{ss}
          </div>
          <div
            style={{
              fontSize: 11,
              letterSpacing: 4,
              color: withAlpha(theme.muted, 0.55),
              marginTop: 5,
            }}
          >
            比赛时间
          </div>
        </div>
        <div
          style={{
            paddingLeft: 18,
            borderLeft: `1px solid ${withAlpha(theme.line, 0.8)}`,
            textAlign: 'right',
          }}
        >
          <div style={{fontSize: 22, fontWeight: 600, color: withAlpha(theme.text, 0.9)}}>
            t {Math.round(tickFloat)}
          </div>
          <div
            style={{
              fontSize: 11,
              letterSpacing: 3,
              color: withAlpha(theme.muted, 0.55),
              marginTop: 4,
            }}
          >
            TICK
          </div>
        </div>
      </div>
    </div>
  );
};

const EventChip: React.FC<{event: TickEvent; latest: boolean}> = ({
  event,
  latest,
}) => {
  const color = EVENT_COLORS[event.type] || theme.muted;
  return (
    <div
      style={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        padding: '4px 14px',
        borderRadius: 8,
        background: latest
          ? withAlpha(theme.coral, 0.14)
          : 'rgba(255,255,255,0.035)',
        border: `1px solid ${latest ? withAlpha(theme.coral, 0.45) : withAlpha(theme.line, 0.6)}`,
      }}
    >
      <span
        style={{
          fontSize: 13,
          color: latest ? theme.coral : withAlpha(color, 0.85),
        }}
      >
        {EVENT_ICONS[event.type] || '·'}
      </span>
      <span
        style={{
          fontSize: 15,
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

const Ticker: React.FC<{tickFloat: number}> = ({tickFloat}) => {
  const recent = recentEvents(Math.round(tickFloat), 3).slice().reverse();
  return (
    <div
      style={{
        position: 'absolute',
        left: 160,
        top: 938,
        width: 1600,
        height: 28,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        fontFamily: theme.sans,
      }}
    >
      <span
        style={{
          fontSize: 11,
          letterSpacing: 3,
          color: withAlpha(theme.muted, 0.45),
          whiteSpace: 'nowrap',
        }}
      >
        LIVE
      </span>
      {recent.length === 0 ? (
        <div
          style={{
            padding: '4px 14px',
            borderRadius: 8,
            background: 'rgba(255,255,255,0.03)',
            border: `1px solid ${withAlpha(theme.line, 0.6)}`,
            fontSize: 14,
            color: withAlpha(theme.muted, 0.7),
          }}
        >
          静默推进中 · 双方尚未接触
        </div>
      ) : (
        recent.map((e, i) => (
          <EventChip
            key={`${e.tick}-${i}`}
            event={e}
            latest={i === recent.length - 1}
          />
        ))
      )}
    </div>
  );
};

/** 底部解说条：常驻。有命中旁白显示文本，否则显示战况 ticker，避免大片空白。 */
const SubtitleBar: React.FC<{videoSec: number; tickFloat: number}> = ({
  videoSec,
  tickFloat,
}) => {
  const active = SEGMENTS.find(
    (s) =>
      videoSec >= s.startSec - 0.12 &&
      videoSec <= s.startSec + s.duration_sec + 0.45,
  );
  const recent = recentEvents(Math.round(tickFloat), 3).slice().reverse();
  const {idx} = frameIndexAtTick(tickFloat);
  const row = battle.series[Math.min(idx, battle.series.length - 1)];
  const a1 = row?.[`${P1.id}_army`] ?? 0;
  const a2 = row?.[`${P2.id}_army`] ?? 0;

  let opacity = 1;
  let fontSize = 18;
  if (active) {
    const local = videoSec - active.startSec;
    opacity =
      0.35 +
      0.65 *
        Math.min(
          clamp(local / 0.25, 0, 1),
          clamp(
            (active.startSec + active.duration_sec + 0.45 - videoSec) / 0.3,
            0,
            1,
          ),
        );
    fontSize =
      active.text.length > 52 ? 29 : active.text.length > 40 ? 32 : 36;
  }

  return (
    <div
      style={{
        position: 'absolute',
        left: 160,
        top: 972,
        width: 1600,
        height: 92,
        display: 'flex',
        alignItems: 'center',
        gap: 16,
        padding: '4px 24px',
        background: 'rgba(5,12,24,0.86)',
        border: `1px solid ${withAlpha(theme.line, 0.9)}`,
        borderRadius: 12,
        opacity,
        fontFamily: theme.sans,
        color: theme.text,
      }}
    >
      <div
        style={{
          flex: '0 0 auto',
          padding: '5px 11px',
          borderRadius: 6,
          background: active
            ? withAlpha(theme.cyan, 0.16)
            : 'rgba(255,255,255,0.06)',
          border: `1px solid ${active ? withAlpha(theme.cyan, 0.5) : withAlpha(theme.line, 0.7)}`,
          fontSize: 13,
          letterSpacing: 2,
          color: active ? theme.cyan : withAlpha(theme.muted, 0.8),
        }}
      >
        {active ? '解说' : '战况'}
      </div>
      {active ? (
        <div
          style={{
            flex: 1,
            fontSize,
            lineHeight: 1.22,
            textAlign: 'center',
            display: '-webkit-box',
            WebkitLineClamp: 2,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }}
        >
          {active.text}
        </div>
      ) : (
        <div
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'center',
            gap: 12,
            minWidth: 0,
          }}
        >
          {(() => {
            const d = a1 - a2;
            const lead = d > 0 ? P1 : d < 0 ? P2 : null;
            const leadText = lead
              ? `${lead.side}领先 ${Math.abs(d)}`
              : '双方兵力持平';
            const ended = battle.victory && tickFloat >= battle.victory.tick;
            return (
              <span style={{fontSize: 19, color: withAlpha(theme.text, 0.92)}}>
                <span style={{color: lead ? lead.color : theme.muted, fontWeight: 700}}>
                  {leadText}
                </span>
                <span style={{color: withAlpha(theme.muted, 0.75)}}>
                  {' '}· 蓝方兵力 {a1} · 红方兵力 {a2} ·{' '}
                  {ended ? '对局已结束' : '战斗进行中'}
                </span>
              </span>
            );
          })()}
        </div>
      )}
    </div>
  );
};

const QuoteCard: React.FC<{quote: ResolvedQuote; frame: number}> = ({quote, frame}) => {
  const bars = 14;
  return (
    <div
      style={{
        position: 'absolute',
        left: 78,
        top: 138,
        width: 418,
        padding: '14px 16px 14px 18px',
        background: 'rgba(4,11,22,0.9)',
        border: `1px solid ${withAlpha(quote.color, 0.45)}`,
        borderLeft: `3px solid ${quote.color}`,
        borderRadius: 10,
        boxShadow: `0 0 24px ${withAlpha(quote.color, 0.18)}`,
        fontFamily: theme.sans,
        zIndex: 5,
      }}
    >
      <div style={{display: 'flex', alignItems: 'center', gap: 10}}>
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
        <span style={{fontSize: 11, letterSpacing: 2, color: withAlpha(theme.muted, 0.5)}}>
          指挥频道
        </span>
        <div style={{marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 2, height: 16}}>
          {Array.from({length: bars}).map((_, i) => {
            const h =
              4 +
              9 *
                Math.abs(
                  Math.sin(frame * 0.22 + i * 0.9 + quote.tick * 0.01),
                );
            return (
              <div
                key={i}
                style={{
                  width: 2,
                  height: h,
                  background: withAlpha(quote.color, 0.75),
                  borderRadius: 1,
                }}
              />
            );
          })}
        </div>
      </div>
      <div
        style={{
          marginTop: 9,
          fontSize: 17,
          lineHeight: 1.5,
          color: withAlpha(theme.text, 0.95),
        }}
      >
        {quote.text}
      </div>
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 正片
// ─────────────────────────────────────────────────────────────────────────────
const MainScene: React.FC = () => {
  const frame = useCurrentFrame();
  const videoSec = frame / FPS;
  const absoluteSec = INTRO_SEC + videoSec;
  const tickFloat = tickAtVideoSec(videoSec);
  const {idx, frac} = frameIndexAtTick(Math.round(tickFloat));
  const quote = activeQuoteAt(absoluteSec);

  const fadeIn = interpolate(frame, [0, 14], [1, 0], {
    extrapolateRight: 'clamp',
  });
  const fadeOut = interpolate(frame, [MAIN_FRAMES - 14, MAIN_FRAMES], [0, 1], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  const hitP1 = lastBaseHitTick(P1.id, tickFloat);
  const hitP2 = lastBaseHitTick(P2.id, tickFloat);
  const shakeAge = Math.min(
    hitP1 === null ? 999 : tickFloat - hitP1,
    hitP2 === null ? 999 : tickFloat - hitP2,
  );
  const shake = shakeAge < 10 ? Math.sin(shakeAge * 2.6) * 2.2 : 0;

  return (
    <AbsoluteFill
      style={{
        background:
          'radial-gradient(ellipse at 32% 18%, rgba(15,40,70,0.55) 0%, rgba(7,17,31,0.98) 58%)',
        fontFamily: theme.sans,
        overflow: 'hidden',
      }}
    >
      <ScanLines opacity={0.18} />
      <div
        style={{
          transform: `translate(${shake}px, ${shake * 0.5}px)`,
        }}
      >
        <TopBar tickFloat={tickFloat} />
        <div style={{position: 'absolute', left: 60, top: 96}}>
          <TacticalMap
            tickFloat={tickFloat}
            idx={idx}
            frac={frac}
            frame={frame}
          />
        </div>
        <div style={{position: 'absolute', left: 920, top: 96}}>
          <StatsPanel tickFloat={tickFloat} idx={idx} frame={frame} />
        </div>
        <Ticker tickFloat={tickFloat} />
        <SubtitleBar videoSec={absoluteSec} tickFloat={tickFloat} />
        {quote && <QuoteCard quote={quote} frame={frame} />}
      </div>
      <AbsoluteFill
        style={{
          background: '#000',
          opacity: Math.max(fadeIn, fadeOut),
          pointerEvents: 'none',
        }}
      />
    </AbsoluteFill>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// 片尾
// ─────────────────────────────────────────────────────────────────────────────
const OutroScene: React.FC = () => {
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
  const cardSpring = spring({frame: frame - 22, fps, config: {damping: 24}});
  const durationSec = stats?.duration_sec ?? lastFrameTick / TICK_RATE;
  const mm = String(Math.floor(durationSec / 60)).padStart(2, '0');
  const ss = String(Math.round(durationSec % 60)).padStart(2, '0');
  const built = (pid: string) => stats?.units_built?.[pid] ?? 0;
  const kills = (pid: string) => stats?.kills?.[pid] ?? 0;
  const buildingKills = (pid: string) => stats?.building_kills?.[pid] ?? 0;
  const hpEnd = (pid: string) => stats?.base_hp_end?.[pid] ?? 0;
  const lastKill = stats?.last_destroyed;

  const rows: {label: string; a: string; b: string; full?: string}[] = [
    {
      label: '出兵总数',
      a: String(built(P1.id)),
      b: String(built(P2.id)),
    },
    {
      label: '击毁数（单位+建筑）',
      a: String(kills(P1.id)),
      b: String(kills(P2.id)),
    },
    {
      label: '建筑摧毁',
      a: String(buildingKills(P1.id)),
      b: String(buildingKills(P2.id)),
    },
    {
      label: '基地剩余 HP',
      a: String(hpEnd(P1.id)),
      b: String(hpEnd(P2.id)),
    },
  ];

  return (
    <AbsoluteFill style={{background: theme.bg, overflow: 'hidden'}}>
      <Img
        src={staticFile('battle_planet.png')}
        style={{
          position: 'absolute',
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          opacity: 0.22,
          filter: 'brightness(0.35) saturate(0.7)',
        }}
      />
      <AbsoluteFill
        style={{
          background: `radial-gradient(ellipse at 50% 38%, ${withAlpha(
            winnerColor,
            0.18,
          )} 0%, rgba(7,17,31,0.92) 55%, #050b14 100%)`,
        }}
      />
      <StarField frame={frame} />
      <ScanLines opacity={0.3} />

      <AbsoluteFill
        style={{
          alignItems: 'center',
          justifyContent: 'center',
          flexDirection: 'column',
          opacity: Math.max(fadeIn * (1 - fadeOut), fadeOut),
          fontFamily: theme.sans,
          color: theme.text,
        }}
      >
        <div
          style={{
            fontSize: 20,
            letterSpacing: 14,
            color: withAlpha(winnerColor, 0.9),
            transform: `translateY(${interpolate(titleSpring, [0, 1], [24, 0])}px)`,
          }}
        >
          WINNER
        </div>
        <div
          style={{
            marginTop: 10,
            fontSize: 110,
            fontWeight: 900,
            letterSpacing: 10,
            color: winner ? winnerColor : withAlpha(theme.text, 0.85),
            textShadow: `0 0 40px ${withAlpha(winnerColor, 0.5)}, 0 0 120px rgba(0,0,0,0.9)`,
            transform: `translateY(${interpolate(titleSpring, [0, 1], [30, 0])}px)`,
            lineHeight: 1.1,
          }}
        >
          {winner ? winner.name : '未分胜负'}
        </div>
        <div
          style={{
            marginTop: 8,
            fontSize: 22,
            letterSpacing: 5,
            color: withAlpha(theme.muted, 0.9),
          }}
        >
          {winner ? `${winner.tag} · ${winner.side} · ${winner.style}` : '双方未能在时限内分出胜负'}
        </div>

        <div
          style={{
            marginTop: 34,
            width: 1220,
            background: 'rgba(6,15,28,0.86)',
            border: `1px solid ${withAlpha(theme.line, 0.95)}`,
            borderRadius: 16,
            padding: '24px 34px 20px',
            boxShadow: '0 0 60px rgba(0,0,0,0.55)',
            opacity: cardSpring,
            transform: `translateY(${interpolate(cardSpring, [0, 1], [36, 0])}px)`,
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'baseline',
              paddingBottom: 12,
              borderBottom: `1px solid ${withAlpha(theme.line, 0.8)}`,
            }}
          >
            <span style={{fontSize: 16, letterSpacing: 5, color: withAlpha(theme.muted, 0.8)}}>
              赛后结算
            </span>
            <span style={{marginLeft: 'auto', fontSize: 15, color: withAlpha(theme.muted, 0.7)}}>
              对局时长 {mm}:{ss} · {Math.round(durationSec)} 秒 ·{' '}
              {Math.round(stats?.duration_ticks ?? lastFrameTick)} ticks
            </span>
          </div>

          <div
            style={{
              display: 'flex',
              justifyContent: 'flex-end',
              gap: 90,
              padding: '10px 22px 0',
              fontSize: 13,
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
                height: 58,
                borderBottom: `1px solid ${withAlpha(theme.line, 0.45)}`,
              }}
            >
              <span style={{width: 260, fontSize: 18, color: withAlpha(theme.muted, 0.9)}}>
                {r.label}
              </span>
              <span
                style={{
                  flex: 1,
                  textAlign: 'center',
                  fontSize: 32,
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
                  fontSize: 32,
                  fontWeight: 800,
                  color: P2.color,
                  fontVariantNumeric: 'tabular-nums',
                }}
              >
                {r.b}
              </span>
            </div>
          ))}

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              height: 58,
              fontSize: 17,
            }}
          >
            <span style={{width: 260, color: withAlpha(theme.muted, 0.9)}}>最后一击</span>
            <span style={{flex: 1, color: withAlpha(theme.text, 0.92)}}>
              {lastKill
                ? `t${lastKill.tick} · ${lastKill.text}${
                    lastKill.killer
                      ? `（${lastKill.killer}${lastKill.killer_unit ?? ''}）`
                      : ''
                  }`
                : '无'}
            </span>
            <span
              style={{
                fontSize: 14,
                letterSpacing: 3,
                color: withAlpha(theme.muted, 0.6),
              }}
            >
              {victory?.reason || ''}
            </span>
          </div>
        </div>

        <div
          style={{
            marginTop: 24,
            fontSize: 16,
            letterSpacing: 3,
            color: withAlpha(theme.muted, 0.65),
          }}
        >
          本片由两个 AI 指挥官真实对局 · AI 解说 · Remotion 渲染
        </div>
      </AbsoluteFill>

      <SubtitleBar
        videoSec={(INTRO_FRAMES + MAIN_FRAMES + frame) / FPS}
        tickFloat={lastFrameTick}
      />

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
export const WarCommentaryVideo: React.FC = () => {
  return (
    <AbsoluteFill style={{background: theme.bg}}>
      <Sequence durationInFrames={INTRO_FRAMES} name="Intro">
        <IntroScene />
      </Sequence>

      <Sequence
        from={INTRO_FRAMES}
        durationInFrames={MAIN_FRAMES}
        name="Main"
      >
        <MainScene />
      </Sequence>

      <Sequence
        from={INTRO_FRAMES + MAIN_FRAMES}
        durationInFrames={OUTRO_FRAMES}
        name="Outro"
      >
        <OutroScene />
      </Sequence>

      {/* 解说配音：tick 段映射到正片，at_sec 段用绝对视频时间 */}
      {SEGMENTS.map((seg, i) => {
        const startFrame = Math.round(seg.startSec * FPS);
        const durationFrames = Math.ceil(seg.duration_sec * FPS) + 6;
        return (
          <Sequence
            key={`seg-${i}`}
            from={startFrame}
            durationInFrames={durationFrames}
            name={`Narration ${i + 1}`}
          >
            <Audio src={staticFile(seg.audio)} volume={1} playbackRate={seg.playback_rate ?? 1} />
          </Sequence>
        );
      })}

      {/* BGM：旁白时自动压低 */}
      <Audio
        src={staticFile('audio/bgm/ambient-bed.mp3')}
        loop
        volume={(f) => (narrationActiveAt(f / FPS) ? 0.032 : 0.08)}
      />
    </AbsoluteFill>
  );
};

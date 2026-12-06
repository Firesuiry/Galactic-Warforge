#!/usr/bin/env node
/**
 * 战地直播录制器：两个页面（p1 / p2 视角）同时录屏，镜头由服务端战况录制驱动。
 *
 * - 每 300ms 读一次 `battle.jsonl` 的最新状态采样（服务端全知），为每个玩家算军团取景计划：
 *   本方单位按 6 格半径聚簇（mecha 权重 3、artillery/missile 2.5、soldier 1），取加权最多的簇；
 *   簇 ≥5 个单位时取「簇 bbox 扩 2.5 格 + 附近 10 格内敌人」的 bbox，H=max(1.45·spanY,
 *   0.675·spanX, 9) clamp [9,24]（行军放宽 26），焦点在 bbox 中心；兵不满 5 个时拍军工城
 *   （整座城/兵营排/工厂排 12~15s 轮换，H clamp [12,28]）。
 * - 高度换算：face_size 64 → tileScale=100π/(2·64)/√2≈1.736；43° fov 下
 *   altitude = H·tileScale/(2·tan(21.5°)) ≈ H×2.203。页面 rAF 里焦点 k=0.2、高度 k=0.12
 *   平滑，tilt=0.14。
 * - Playwright 的录像以 webm 落在 out 目录，结束后重命名成 p1.webm / p2.webm，
 *   并写 sync.json（视频零点对应的 wall_ms / tick），供剪辑把 tick 映射到视频秒。
 *   camera-log.jsonl 每次 plan 都记录簇中心 / bbox / H / alt / combat / count，方便按 tick 找镜头。
 *
 * 用法：
 *   node develop_tools/ai-battle-arena/record_broadcast.mjs \
 *     --server http://127.0.0.1:19480 --web http://127.0.0.1:19481 \
 *     --record tmp/ai-battle-arena/battle.jsonl --out tmp/ai-battle-arena/footage \
 *     --max-sec 1500 --face-size 64
 *   # 自测军工城三景别（仅调试用）：追加 --force-city
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const SERVER = arg('server', 'http://127.0.0.1:19480');
const WEB = arg('web', 'http://127.0.0.1:19481');
const RECORD = arg('record', 'tmp/ai-battle-arena/battle.jsonl');
const OUT = arg('out', 'tmp/ai-battle-arena/footage');
const MAX_SEC = Number(arg('max-sec', '2400'));
// 仅用于自测：强制拍军工城（正式录制不要开），验证「整座城/兵营排/工厂排」三种景别。
const FORCE_CITY = argv.includes('--force-city');
// 仅自测：把当前录制的第 0~48s 当作「开局工业巡礼」窗口（正式录制不用）。
const FORCE_OPENING = argv.includes('--force-opening');
// 正式录制用：隐藏游戏 HUD，只留面积最大的 3D canvas
const HIDE_HUD = argv.includes('--hide-hud');
// 仅自测：把当前录制当成建城期（tick<800）验证城景密度
const FORCE_BUILD = argv.includes('--force-build');
// 仅自测：跳过开局巡礼，直接验证建城期城景密度
const SKIP_OPENING = argv.includes('--skip-opening');
// 录制起点（main 里赋值），供开局工业巡礼计时。
let REC_START_WALL = 0;
let START_TICK = 0;
const PLANET = arg('planet', 'planet-1-1');
const VIEW_W = Number(arg('width', '1920'));
const VIEW_H = Number(arg('height', '1080'));
// 行星 face_size：镜头高度按格宽换算。默认 64（军团版大图 192×128）。
// tileScale = 100π/(2·faceSize)/√2（与 client-web surfaceTileSize 同口径）
const FACE_SIZE = Number(arg('face-size', '64'));
const TILE_SCALE = (100 * Math.PI) / (2 * FACE_SIZE) / Math.SQRT2;
const FOV_HALF = (43 * Math.PI) / 180 / 2;
/** 想让画面竖直看到 H 格时的相机绝对高度（世界单位）。 */
const altitudeForH = (H) => (H * TILE_SCALE) / (2 * Math.tan(FOV_HALF));

fs.mkdirSync(OUT, { recursive: true });
const wall = () => Date.now();

async function health() {
  const res = await fetch(`${SERVER}/health`);
  return res.json();
}

async function waitServer() {
  for (let i = 0; i < 120; i++) {
    try {
      const h = await health();
      if (typeof h.tick === 'number') return h;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('server not ready');
}

/** battle.jsonl 增量读取：只解析新增的完整行，返回最新 state / victory。 */
class RecordReader {
  constructor(file) {
    this.file = file;
    this.offset = 0;
    this.pending = '';
    this.state = null;
    this.victory = null;
    this.meta = null;
  }
  poll() {
    if (!fs.existsSync(this.file)) return;
    const size = fs.statSync(this.file).size;
    if (size <= this.offset) return;
    const fd = fs.openSync(this.file, 'r');
    const len = size - this.offset;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, this.offset);
    fs.closeSync(fd);
    this.offset = size;
    const text = this.pending + buf.toString('utf8');
    const lines = text.split('\n');
    this.pending = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row.kind === 'meta') this.meta = row;
      else if (row.kind === 'state') this.state = row;
      else if (row.kind === 'victory') this.victory = row;
    }
  }
}

const UNIT_WEIGHT = { executor: 5, mecha: 3, artillery: 2.5, missile_vehicle: 2.5, soldier: 1, scout: 1, worker: 0.6, repair_vehicle: 0.8, supply_truck: 0.8 };

function stateOf(rec) {
  const ps = (rec.state?.planets ?? {})[PLANET] ?? {};
  const units = ps.units ?? [];
  const buildings = ps.buildings ?? [];
  const byOwner = { p1: [], p2: [] };
  for (const u of units) (byOwner[u.o] ??= []).push(u);
  const bases = { p1: null, p2: null };
  for (const b of buildings) {
    if (b.t === 'battlefield_analysis_base') bases[b.o] = { x: b.x, y: b.y };
  }
  return { units, buildings, byOwner, bases };
}

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;

const bboxOf = (list) => {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const item of list) {
    minX = Math.min(minX, item.x);
    maxX = Math.max(maxX, item.x);
    minY = Math.min(minY, item.y);
    maxY = Math.max(maxY, item.y);
  }
  return { minX, minY, maxX, maxY };
};

/**
 * 军团取景：把本方单位按半径聚成簇（种子星形聚类，不会像单链聚类那样把整条战线串成一坨），
 * 取加权数量最多的簇；簇 ≥5 个单位时按「簇包围盒扩 2~3 格 + 附近 10 格内敌人」取景。
 */
const CLUSTER_RADIUS = 6;
const ENEMY_NEAR = 10;

const clusterBySeed = (units, radius) => {
  const pool = units.slice();
  const clusters = [];
  while (pool.length) {
    let seedIdx = 0;
    for (let i = 1; i < pool.length; i++) {
      if ((UNIT_WEIGHT[pool[i].t] ?? 1) > (UNIT_WEIGHT[pool[seedIdx].t] ?? 1)) seedIdx = i;
    }
    const seed = pool.splice(seedIdx, 1)[0];
    const cluster = [seed];
    for (let i = pool.length - 1; i >= 0; i--) {
      if (dist(seed, pool[i]) <= radius) cluster.push(pool.splice(i, 1)[0]);
    }
    clusters.push(cluster);
  }
  return clusters;
};

function clusterPlan(pid, st) {
  const own = (st.byOwner[pid] ?? []).filter((u) => u.t !== 'dark_fog');
  if (!own.length) return null;
  const enemy = (st.byOwner[pid === 'p1' ? 'p2' : 'p1'] ?? []).filter(
    (u) => u.t !== 'dark_fog',
  );
  const candidates = [];
  for (const units of clusterBySeed(own, CLUSTER_RADIUS)) {
    if (units.length < 5) continue;
    let weight = 0;
    for (const u of units) weight += UNIT_WEIGHT[u.t] ?? 1;
    const box = bboxOf(units);
    candidates.push({
      units,
      weight,
      center: { x: (box.minX + box.maxX) / 2, y: (box.minY + box.maxY) / 2 },
    });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.weight - a.weight || b.units.length - a.units.length);

  // 稳定性：优先留在上一簇附近（权重不低于最强簇的 60%、距离 ≤18 格），
  // 避免两个权重接近的簇让镜头每 300ms 来回跳。
  let best = candidates[0];
  const prev = CLUSTER_PICK[pid];
  if (prev) {
    let nearest = null;
    let nearestDist = Infinity;
    for (const c of candidates) {
      const d = dist(c.center, prev);
      if (d < nearestDist) { nearest = c; nearestDist = d; }
    }
    if (nearest && nearestDist <= 18 && nearest.weight >= candidates[0].weight * 0.6) {
      best = nearest;
    }
  }
  CLUSTER_PICK[pid] = { x: best.center.x, y: best.center.y };

  // 扩 2.5 格的簇包围盒 + 簇 10 格内的敌人
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const u of best.units) {
    minX = Math.min(minX, u.x);
    maxX = Math.max(maxX, u.x);
    minY = Math.min(minY, u.y);
    maxY = Math.max(maxY, u.y);
  }
  minX -= 2.5; maxX += 2.5; minY -= 2.5; maxY += 2.5;
  const nearEnemy = enemy.filter((e) =>
    best.units.some((u) => dist(u, e) <= ENEMY_NEAR),
  );
  for (const e of nearEnemy) {
    minX = Math.min(minX, e.x);
    maxX = Math.max(maxX, e.x);
    minY = Math.min(minY, e.y);
    maxY = Math.max(maxY, e.y);
  }
  const clusterBox = bboxOf(best.units);
  const clusterCenter = {
    x: (clusterBox.minX + clusterBox.maxX) / 2,
    y: (clusterBox.minY + clusterBox.maxY) / 2,
  };
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const combat = nearEnemy.length > 0;
  let H = Math.max(1.45 * spanY, 0.675 * spanX, 9);
  H = Math.min(combat ? 24 : 26, Math.max(9, H));
  return {
    kind: 'cluster',
    x: (minX + maxX) / 2,
    y: (minY + maxY) / 2,
    alt: altitudeForH(H),
    H: round2(H),
    combat,
    count: best.units.length,
    weight: round1(best.weight),
    clusterCenter,
    bbox: { minX, minY, maxX, maxY },
    enemyNear: nearEnemy.length,
  };
}

/** 军工城行/产线 bbox：turbines ≈ y1、barracks ≈ y6、factories ≈ y20（p2 镜像会变）。 */
const ROW_TYPES = {
  turbines: ['wind_turbine'],
  barracks: ['barracks'],
  factories: ['vehicle_factory'],
};
const ROW_CYCLE = ['factories', 'barracks', 'turbines'];
const CITY_SEQUENCE = ['wide', 'dolly', 'wide', 'dolly', 'close'];
const CITY_STATE = { p1: null, p2: null };
const CLUSTER_PICK = { p1: null, p2: null };

const cityDurMs = (min = 9000, max = 12000) =>
  Math.round(min + Math.random() * (max - min));
const rowsHas = (st, pid, type) => st.buildings.some((b) => b.o === pid && b.t === type);

function rowsFor(pid, st) {
  const own = st.buildings.filter((b) => b.o === pid);
  const rows = {};
  for (const [name, types] of Object.entries(ROW_TYPES)) {
    const list = own.filter((b) => types.includes(b.t));
    if (list.length < 2) continue;
    const xs = list.map((b) => b.x).sort((a, b) => a - b);
    const ys = list.map((b) => b.y).sort((a, b) => a - b);
    rows[name] = {
      minX: xs[0],
      maxX: xs[xs.length - 1],
      y: ys[Math.floor(ys.length / 2)],
      count: list.length,
    };
  }
  const prod = own.filter((b) => b.t === 'barracks' || b.t === 'vehicle_factory');
  if (prod.length) {
    const xs = prod.map((b) => b.x);
    const ys = prod.map((b) => b.y);
    rows.production = {
      minX: Math.min(...xs) - 3,
      maxX: Math.max(...xs) + 3,
      centerX: (Math.min(...xs) + Math.max(...xs)) / 2,
      centerY: (Math.min(...ys) + Math.max(...ys)) / 2,
      count: prod.length,
    };
  }
  return rows;
}

/**
 * 军工城 3 景别：
 * - wide：20 条产线 bbox 中心，H=30（clamp 26~34），tilt 0.22，焦点 ±2 格缓慢横移
 * - dolly：沿一排从一端平移到另一端（9~12s 走完），H=16（clamp 14~20），tilt 0.38
 * - close：一排中段，H=11，tilt 0.45
 */
function cityPlanFor(pid, st, now, mode, rowName, start, duration) {
  const rows = rowsFor(pid, st);
  const progress = Math.min(1, Math.max(0, (now - start) / duration));
  if (mode === 'wide') {
    const p = rows.production;
    if (!p) return null;
    const pan = 2 * Math.sin(progress * Math.PI * 2);
    const H = Math.min(34, Math.max(26, 30));
    // 成片只保留源画面顶部 892px，焦点下移 3 格把最下面一排产线抬进画面
    const focusY = p.centerY + 3;
    return {
      kind: 'city',
      mode: 'wide',
      x: p.centerX + pan,
      y: focusY,
      H,
      tilt: 0.22,
      combat: false,
      count: p.count,
      weight: 0,
      bbox: { minX: p.minX, minY: p.centerY, maxX: p.maxX, maxY: p.centerY },
      enemyNear: 0,
      trajectory: { x0: p.centerX - 2, x1: p.centerX + 2, y: focusY },
      progress: round2(progress),
    };
  }
  const row = rowName ? rows[rowName] : null;
  if (!row) return null;
  // 建筑 footprint 中心在 tile 下方 2~3 格；焦点下移让整排进入顶部 892px 画面
  const rowFocusY = row.y + (rowName === 'turbines' ? 1.5 : 2.5);
  if (mode === 'dolly') {
    const x0 = row.minX + 1;
    const x1 = row.maxX - 1;
    const H = Math.min(20, Math.max(14, 16));
    return {
      kind: 'city',
      mode: 'dolly',
      row: rowName,
      x: x0 + (x1 - x0) * progress,
      y: rowFocusY,
      H,
      tilt: 0.38,
      combat: false,
      count: row.count,
      weight: 0,
      bbox: { minX: row.minX, minY: row.y, maxX: row.maxX, maxY: row.y },
      enemyNear: 0,
      trajectory: { x0, x1, y: rowFocusY },
      progress: round2(progress),
    };
  }
  // close
  const cx = (row.minX + row.maxX) / 2;
  return {
    kind: 'city',
    mode: 'close',
    row: rowName,
    x: cx,
    y: rowFocusY,
    H: 11,
    tilt: 0.45,
    combat: false,
    count: row.count,
    weight: 0,
    bbox: { minX: row.minX, minY: row.y, maxX: row.maxX, maxY: row.y },
    enemyNear: 0,
    trajectory: { x0: cx, x1: cx, y: rowFocusY },
    progress: round2(progress),
  };
}

/** 常规轮换：wide → dolly → wide → dolly → close，每段 9~12s。 */
function nextCityPlan(pid, st, now, minMs = 9000, maxMs = 12000) {
  let state = CITY_STATE[pid];
  if (!state) {
    state = CITY_STATE[pid] = { index: 0, start: now, duration: cityDurMs(minMs, maxMs), rowIndex: -1 };
  } else if (now - state.start >= state.duration) {
    state.index = (state.index + 1) % CITY_SEQUENCE.length;
    state.start = now;
    state.duration = cityDurMs(minMs, maxMs);
    if (CITY_SEQUENCE[state.index] === 'dolly') {
      state.rowIndex = (state.rowIndex + 1) % ROW_CYCLE.length;
    }
  }
  const mode = CITY_SEQUENCE[state.index];
  let rowName = null;
  if (mode === 'dolly') rowName = ROW_CYCLE[state.rowIndex % ROW_CYCLE.length];
  else if (mode === 'close') rowName = rowsHas(st, pid, 'vehicle_factory') ? 'factories' : 'barracks';
  const plan = cityPlanFor(pid, st, now, mode, rowName, state.start, state.duration);
  if (plan) {
    plan.modeIndex = state.index;
    plan.modeStartSec = round1((now - state.start) / 1000);
    plan.modeDurationSec = round1(state.duration / 1000);
    plan.endAt = state.start + state.duration;
  }
  return plan;
}

/** 开局工业巡礼：dolly(工厂排) 18s → wide 12s → dolly(兵营排) 18s。 */
function openingCityPlan(pid, st, now) {
  const elapsed = now - REC_START_WALL;
  if (elapsed < 18000) {
    return cityPlanFor(pid, st, now, 'dolly', 'factories', REC_START_WALL, 18000);
  }
  if (elapsed < 30000) {
    return cityPlanFor(pid, st, now, 'wide', null, REC_START_WALL + 18000, 12000);
  }
  return cityPlanFor(pid, st, now, 'dolly', 'barracks', REC_START_WALL + 30000, 18000);
}

function basePlan(pid, st) {
  const base = st.bases[pid];
  if (!base) return null;
  const H = 14;
  return {
    kind: 'base',
    x: base.x,
    y: base.y,
    alt: altitudeForH(H),
    H,
    combat: false,
    count: 0,
    weight: 0,
    bbox: null,
    enemyNear: 0,
  };
}

// 高度低通：簇成员每 300ms 微调会让 H 在 14.5↔21.75 之间抖，先对 H 做 EMA（0.35），
// 再交给页面 rAF 的 k=0.12 平滑，避免镜头一缩一放。
const H_SMOOTH = { p1: null, p2: null };

// 非交战时的军工城插播：每 20~25s 插一段 9~12s 的 city 景别；一交火立刻打断。
const CITY_INTERLUDE = { p1: null, p2: null };
const OPENING_SEEN = { p1: false, p2: false };
const INTERLUDE_GAP_MIN_MS = 20000;
const INTERLUDE_GAP_MAX_MS = 25000;
const interludeGapMs = () =>
  Math.round(
    INTERLUDE_GAP_MIN_MS + Math.random() * (INTERLUDE_GAP_MAX_MS - INTERLUDE_GAP_MIN_MS),
  );
// 建城期（tick<800）：城景更密，每 12~15s 一段 10~12s city
const BUILD_GAP_MIN_MS = 12000;
const BUILD_GAP_MAX_MS = 15000;
const buildGapMs = () =>
  Math.round(BUILD_GAP_MIN_MS + Math.random() * (BUILD_GAP_MAX_MS - BUILD_GAP_MIN_MS));

/** 每个玩家的镜头计划：交火→军团；开局巡礼→city；非交战→军团/定期 city；无兵→city。 */
function planFor(pid, st, now, tick) {
  let plan;
  const cluster = clusterPlan(pid, st);
  // 建城期（tick<800）：城景优先；只有大规模交火才切军团
  const buildPhase = FORCE_BUILD || tick < 800;
  const majorCombat =
    cluster?.combat && (cluster.enemyNear >= 3 || cluster.count >= 8);
  const combatPriority = cluster?.combat && (!buildPhase || majorCombat);
  const gapMs = () => (buildPhase ? buildGapMs() : interludeGapMs());
  const cityMin = buildPhase ? 10000 : 9000;
  const cityMax = buildPhase ? 12000 : 12000;
  // 开局巡礼：录制开始后 48s 内、且 tick 还没跑远（给页面加载留余量）；有交战立刻打断
  const openingActive =
    !FORCE_CITY &&
    !SKIP_OPENING &&
    (FORCE_OPENING || tick < START_TICK + 150) &&
    now - REC_START_WALL < 48000;

  if (combatPriority) {
    // 交火中不插播；正在插播/巡礼的立刻切回军团
    const state = CITY_INTERLUDE[pid];
    if (state) {
      state.until = 0;
      state.nextAt = now + gapMs();
    }
    OPENING_SEEN[pid] = false;
    plan = cluster;
  } else if (openingActive) {
    if (!OPENING_SEEN[pid]) {
      OPENING_SEEN[pid] = true;
      CITY_INTERLUDE[pid] = { until: 0, nextAt: now + gapMs() };
    }
    plan = openingCityPlan(pid, st, now) ?? cluster ?? basePlan(pid, st);
    if (plan) plan.opening = true;
  } else {
    if (OPENING_SEEN[pid] && !FORCE_CITY) {
      // 巡礼刚结束：先回军团一个间隔，再进入常规军工城插播
      CITY_INTERLUDE[pid] = { until: 0, nextAt: now + gapMs() };
    }
    OPENING_SEEN[pid] = false;
    if (FORCE_CITY) {
      plan = nextCityPlan(pid, st, now, cityMin, cityMax) ?? cluster ?? basePlan(pid, st);
    } else if (cluster) {
      let state = CITY_INTERLUDE[pid];
      if (!state) {
        state = CITY_INTERLUDE[pid] = { until: 0, nextAt: now + gapMs() };
      }
      if (now < state.until) {
        const city = nextCityPlan(pid, st, now, cityMin, cityMax);
        plan = city ?? cluster;
        if (city) plan.interlude = true;
      } else if (now >= state.nextAt) {
        const city = nextCityPlan(pid, st, now, cityMin, cityMax);
        if (city) {
          const start = (city.endAt ?? now + cityMax) - city.modeDurationSec * 1000;
          state.until = city.endAt ?? now + cityMax;
          state.nextAt = buildPhase ? start + buildGapMs() : state.until + interludeGapMs();
          city.interlude = true;
        }
        plan = city ?? cluster;
      } else {
        plan = cluster;
      }
    } else {
      plan = nextCityPlan(pid, st, now, cityMin, cityMax) ?? basePlan(pid, st);
    }
  }
  if (!plan) return null;
  const rawH = plan.H;
  const prev = H_SMOOTH[pid];
  const usedH = prev === null ? rawH : prev + (rawH - prev) * 0.35;
  H_SMOOTH[pid] = usedH;
  plan.rawH = rawH;
  plan.Hsmooth = round2(usedH);
  plan.alt = altitudeForH(usedH);
  if (typeof plan.tilt !== 'number') plan.tilt = 0.14;
  return plan;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const startHealth = await waitServer();
  const rec = new RecordReader(RECORD);
  rec.poll();

  const browser = await chromium.launch({
    headless: true,
    args: [
      '--use-angle=vulkan', '--enable-gpu', '--ignore-gpu-blocklist',
      '--disable-dev-shm-usage', '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
    ],
  });
  const pages = {};
  const contexts = {};
  const videoZeroWall = {};
  for (const pid of ['p1', 'p2']) {
    const key = pid === 'p1' ? 'key_player_1' : 'key_player_2';
    // 每个玩家一个独立 context：localStorage 会话互相隔离，录像也各录一份。
    const context = await browser.newContext({
      viewport: { width: VIEW_W, height: VIEW_H },
      deviceScaleFactor: 1,
      recordVideo: { dir: OUT, size: { width: VIEW_W, height: VIEW_H } },
    });
    contexts[pid] = context;
    const page = await context.newPage();
    videoZeroWall[pid] = wall();
    await page.goto(`${WEB}/?as=${pid}&key=${key}`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__planetThree), null, { timeout: 45000 });
    await sleep(1500);
    // 页面内 rAF 相机跟随：主代理只改 target，页面自己把镜头平滑推向目标。
    await page.evaluate(() => {
      const w = window;
      w.__cam = { target: null, cur: null, curAlt: null, curTilt: null };
      const tick = () => {
        const scene = w.__planetThree;
        const cam = w.__cam;
        if (scene && cam.target) {
          // 焦点 k=0.2、高度 k=0.12：高度慢一点，避免军团进出画面时高度跳变
          const cur = cam.cur ?? { x: cam.target.x, y: cam.target.y };
          const k = 0.2;
          cur.x += (cam.target.x - cur.x) * k;
          cur.y += (cam.target.y - cur.y) * k;
          cam.cur = cur;
          const targetAlt = Number(cam.target.alt);
          if (Number.isFinite(targetAlt)) {
            cam.curAlt = cam.curAlt === null
              ? targetAlt
              : cam.curAlt + (targetAlt - cam.curAlt) * 0.12;
          }
          const targetTilt = Number.isFinite(cam.target.tilt) ? cam.target.tilt : 0.14;
          cam.curTilt = cam.curTilt === null
            ? targetTilt
            : cam.curTilt + (targetTilt - cam.curTilt) * 0.08;
          try {
            scene.focus(cur, true);
            if (cam.curAlt !== null) scene.setAltitude(cam.curAlt);
            scene.setTilt(cam.curTilt);
          } catch (e) { /* ignore */ }
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    // 测试局若已结束，先点掉胜利/结算弹窗，避免录进画面（正式对局无此弹窗）
    await page.evaluate(() => {
      const wants = new Set(['知道了', '关闭', '取消']);
      for (const el of document.querySelectorAll('button')) {
        if (wants.has((el.textContent || '').trim())) el.click();
      }
    }).catch(() => {});
    if (HIDE_HUD) {
      // 隐藏游戏 HUD：只留面积最大的 canvas（主 3D 画布），并每秒重插 style 防 React 冲掉 id
      await page.evaluate(() => {
        const w = window;
        const setup = () => {
          let best = null;
          let bestArea = 0;
          for (const c of document.querySelectorAll('canvas')) {
            const r = c.getBoundingClientRect();
            const area = r.width * r.height;
            if (area > bestArea) {
              bestArea = area;
              best = c;
            }
          }
          if (best) best.id = 'sw-main-canvas';
          let style = document.getElementById('sw-hide-hud-style');
          if (!style) {
            style = document.createElement('style');
            style.id = 'sw-hide-hud-style';
            document.head.appendChild(style);
          }
          style.textContent =
            '.app-shell * { visibility: hidden !important; } #sw-main-canvas { visibility: visible !important; }';
        };
        setup();
        if (w.__swHideHudTimer) clearInterval(w.__swHideHudTimer);
        w.__swHideHudTimer = setInterval(setup, 1000);
      });
      console.log(`[rec] ${pid} HUD hidden (largest canvas only)`);
    }
    pages[pid] = page;
    console.log(`[rec] ${pid} page ready, url=${page.url()}`);
  }

  const camera = { p1: { last: null, alt: null, tilt: null, plan: null }, p2: { last: null, alt: null, tilt: null, plan: null } };
  const logPath = path.join(OUT, 'camera-log.jsonl');
  const log = fs.createWriteStream(logPath, { flags: 'w' });
  const startedAt = wall();
  const startTick = (await health()).tick;
  REC_START_WALL = startedAt;
  START_TICK = startTick;
  fs.writeFileSync(
    path.join(OUT, 'sync.json'),
    JSON.stringify({ videoZeroWall, startTick, startWall: startedAt, tickRate: 3, planet: PLANET }, null, 2),
  );
  console.log(`[rec] start tick=${startTick}, out=${OUT}, face=${FACE_SIZE}, tileScale=${TILE_SCALE.toFixed(3)}, altPerH=${altitudeForH(1).toFixed(3)}`);

  let tick = startTick;
  let lastPlanAt = 0;
  let victoryAt = null;

  while (wall() - startedAt < MAX_SEC * 1000) {
    rec.poll();
    const h = await health().catch(() => null);
    if (h) tick = h.tick;
    if (rec.victory && !victoryAt) {
      victoryAt = wall();
      console.log(`[rec] victory at tick ${rec.victory.tick}`);
    }
    const st = stateOf(rec);
    const now = wall();
    const entries = { wall_ms: now, tick, victory: Boolean(rec.victory), hideHud: HIDE_HUD };

    if (now - lastPlanAt >= 300) {
      lastPlanAt = now;
      for (const pid of ['p1', 'p2']) {
        const plan = planFor(pid, st, now, tick);
        if (!plan) continue;
        const cam = camera[pid];
        cam.plan = plan;
        // dolly/wide 的焦点每 300ms 只移动 ~0.5~1.5 格，阈值放小保证平移连续
        const moved = !cam.last || dist(cam.last, plan) > 0.5;
        const altChanged = cam.alt === null || Math.abs(cam.alt - plan.alt) > 1.5;
        const tiltChanged = cam.tilt === null || Math.abs(cam.tilt - plan.tilt) > 0.02;
        if (!moved && !altChanged && !tiltChanged) continue;
        try {
          await pages[pid].evaluate(([p]) => {
            const w = window;
            if (!w.__cam) return;
            w.__cam.target = { x: p.x, y: p.y, alt: p.alt, tilt: p.tilt };
          }, [plan]);
          cam.last = { x: plan.x, y: plan.y };
          cam.alt = plan.alt;
          cam.tilt = plan.tilt;
        } catch (e) {
          /* 页面切换时忽略 */
        }
      }
    }
    // 每次 log 都带上最近一次完整计划（簇中心/bbox/H/alt/combat），方便按 tick 找镜头。
    for (const pid of ['p1', 'p2']) {
      if (camera[pid].plan) entries[`${pid}_plan`] = camera[pid].plan;
    }
    log.write(`${JSON.stringify(entries)}\n`);
    if (rec.victory && wall() - victoryAt > 6000) break;
    await sleep(250);
  }

  const endTick = (await health().catch(() => ({ tick }))).tick;
  log.end();
  fs.writeFileSync(
    path.join(OUT, 'sync.json'),
    JSON.stringify({
      videoZeroWall, startTick, startWall: startedAt, endTick, endWall: wall(), tickRate: 3, planet: PLANET,
    }, null, 2),
  );

  // 录像必须等 context 关闭后才落盘；先存 video 句柄，关掉再改名。
  const handles = {};
  for (const pid of ['p1', 'p2']) handles[pid] = pages[pid].video();
  for (const pid of ['p1', 'p2']) await contexts[pid].close();
  const paths = {};
  for (const pid of ['p1', 'p2']) {
    try {
      const src = await handles[pid].path();
      const dest = path.join(OUT, `${pid}.webm`);
      fs.renameSync(src, dest);
      paths[pid] = dest;
    } catch (e) {
      console.error(`[rec] ${pid} video path failed`, e);
    }
  }
  await browser.close();
  console.log('[rec] done', JSON.stringify({ startTick, endTick, paths }));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

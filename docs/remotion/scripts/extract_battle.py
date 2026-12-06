#!/usr/bin/env python3
"""从服务端战况录制 JSONL 提取解说视频所需的时间轴数据。

输入：battle.jsonl（服务器按 tick 写 meta / event / state / victory 行）
输出：battle.json（供 src/WarCommentary.tsx 直接 import）

输出结构见 tmp/ai-battle-arena/video-plan.md §2.1：
- meta   玩家、行星、地图、视口（只框玩家实体，排除黑雾）、采样间隔、tick_rate
- frames 每次状态采样的单位/建筑快照（位置 + HP，短键压缩）
- series 每帧的兵力/兵种/基地 HP/建筑数聚合曲线
- events 中文事件流（首次交火/摧毁/基地与机甲受击/基地 HP 阈值/胜负）
- victory 胜负结果
- pacing 动态时间压缩查表 [[video_seconds, tick], ...]（§2.4）
- stats  片尾结算数据（出兵/击杀/基地剩余 HP/最后一击）
- quotes 指挥官语录（可选，读 --logs-dir 下的 p1.jsonl/p2.jsonl）

命令行保持兼容：extract_battle.py <record> -o <out> [--planet P]
"""
from __future__ import annotations

import argparse
import bisect
import json
import re
import sys
from pathlib import Path

# ─────────────────────────────────────────────────────────────
# 中文名映射
# ─────────────────────────────────────────────────────────────
UNIT_ZH = {
    "soldier": "士兵",
    "mecha": "机甲",
    "executor": "执行体",
    "scout": "侦察机",
    "artillery": "火炮",
    "missile_vehicle": "导弹车",
    "repair_vehicle": "维修车",
    "supply_truck": "补给车",
    "worker": "工程机",
    "attack_drone": "攻击无人机",
    "transport_robot": "运输机器人",
    "dark_fog": "黑雾",
    "enemy_force": "敌军",
}

BUILDING_ZH = {
    "battlefield_analysis_base": "基地",
    "wind_turbine": "风电",
    "tesla_tower": "电塔",
    "wireless_power_tower": "无线输电塔",
    "satellite_substation": "卫星变电站",
    "solar_panel": "太阳能板",
    "thermal_power_plant": "火电厂",
    "geothermal_power_station": "地热电站",
    "mini_fusion_power_plant": "微型聚变堆",
    "accumulator": "储能罐",
    "ray_receiver": "射线接收站",
    "artificial_star": "人造恒星",
    "barracks": "兵营",
    "vehicle_factory": "战车工厂",
    "airfield": "机场",
    "supply_station": "补给站",
    "mining_machine": "采矿机",
    "advanced_mining_machine": "高级采矿机",
    "arc_smelter": "电弧熔炉",
    "plane_smelter": "平面熔炉",
    "assembling_machine_mk1": "组装机 I",
    "assembling_machine_mk2": "组装机 II",
    "assembling_machine_mk3": "组装机 III",
    "gauss_turret": "高斯炮塔",
    "missile_turret": "导弹塔",
    "jammer_tower": "干扰塔",
    "signal_tower": "信号塔",
    "frontline_repair_station": "前线维修站",
    "ammo_factory": "弹药工厂",
    "conveyor_belt_mk1": "传送带 I",
    "conveyor_belt_mk2": "传送带 II",
    "conveyor_belt_mk3": "传送带 III",
}

BASE_TYPE = "battlefield_analysis_base"
# 计入「兵力」的己方地面战斗单位（不含 worker / 黑雾）
ARMY_TYPES = (
    "soldier",
    "scout",
    "mecha",
    "artillery",
    "missile_vehicle",
    "repair_vehicle",
    "supply_truck",
    "executor",
    "attack_drone",
    "transport_robot",
)
# 兵种构成堆叠条的分类
CATEGORY_KEYS = {
    "soldier": "soldiers",
    "scout": "scouts",
    "mecha": "mechas",
    "artillery": "artillery",
    "missile_vehicle": "missile_vehicles",
    "repair_vehicle": "repair_vehicles",
    "supply_truck": "supply_trucks",
    "executor": "executors",
}
# 「机甲受击才展开」的单位类型
MECHA_LIKE = {"mecha", "executor"}
# 非玩家实体（排除出帧 / 视口）
NEUTRAL_OWNERS = {"dark_fog", "enemy_force", "neutral", ""}
POWER_BUILDINGS = {
    "wind_turbine",
    "tesla_tower",
    "wireless_power_tower",
    "satellite_substation",
    "solar_panel",
    "thermal_power_plant",
    "geothermal_power_station",
    "mini_fusion_power_plant",
    "accumulator",
    "ray_receiver",
    "artificial_star",
}
MILITARY_BUILDINGS = {
    "barracks",
    "vehicle_factory",
    "airfield",
    "gauss_turret",
    "missile_turret",
    "frontline_repair_station",
    "ammo_factory",
}

SIDE_ZH = ["蓝方", "红方", "绿方", "黄方"]
TICK_RATE_CANDIDATE_KEYS = (
    "tick_rate",
    "tickRate",
    "TickRate",
    "max_tick_rate",
    "MaxTickRate",
)


def load_rows(path: Path):
    with path.open() as f:
        for line in f:
            line = line.strip()
            if line:
                yield json.loads(line)


def unit_zh(t: str) -> str:
    return UNIT_ZH.get(t, t)


def building_zh(t: str) -> str:
    return BUILDING_ZH.get(t, t)


def infer_tick_rate(meta: dict, cli_value: float | None) -> float:
    """tick_rate：CLI > meta 字段 > 本机竞技场默认 3（MaxTickRate=3）。"""
    if cli_value and cli_value > 0:
        return float(cli_value)
    for key in TICK_RATE_CANDIDATE_KEYS:
        v = meta.get(key)
        if isinstance(v, (int, float)) and v > 0:
            return float(v)
    cfg = meta.get("gameplay_config")
    if isinstance(cfg, dict):
        for key in TICK_RATE_CANDIDATE_KEYS:
            v = cfg.get(key)
            if isinstance(v, (int, float)) and v > 0:
                return float(v)
    return 3.0


def build_pacing(last_tick: int, event_ticks: list[int], target_sec: int) -> list[list[float]]:
    """动态时间压缩：事件密的 tick 慢放，安静段快进（§2.4）。

    d(t) = 45 tick 窗口内 damage/destroy/base_hit 事件数（再 15 tick 平滑），归一化 [0,1]
    w(t) = 0.10 + 1.0 * d(t)
    video_sec(t) = C(t) / C(last) * target_sec
    每秒采样一个 [video_seconds, tick] 点。
    """
    n = max(2, last_tick + 1)
    raw = [0] * n
    for t in event_ticks:
        if 0 <= t < n:
            raw[t] += 1

    prefix = [0] * (n + 1)
    for i, v in enumerate(raw):
        prefix[i + 1] = prefix[i] + v

    half = 22  # 45 tick 窗口
    win = []
    for t in range(n):
        lo = max(0, t - half)
        hi = min(n, t + half + 1)
        win.append(prefix[hi] - prefix[lo])

    smooth_half = 7  # 15 tick 平滑
    sp = [0] * (n + 1)
    for i, v in enumerate(win):
        sp[i + 1] = sp[i] + v
    dens = []
    for t in range(n):
        lo = max(0, t - smooth_half)
        hi = min(n, t + smooth_half + 1)
        dens.append((sp[hi] - sp[lo]) / (hi - lo))

    peak = max(dens) if dens else 0.0
    weights = [0.10 + (d / peak if peak > 0 else 0.0) for d in dens]

    cum = [0.0] * n
    acc = 0.0
    for i, w in enumerate(weights):
        acc += w
        cum[i] = acc
    total = cum[-1] or 1.0

    out: list[list[float]] = []
    for sec in range(target_sec + 1):
        target = (sec / target_sec) * total
        idx = bisect.bisect_left(cum, target)
        if idx <= 0:
            tick = 0.0
        elif idx >= n:
            tick = float(last_tick)
        else:
            c0, c1 = cum[idx - 1], cum[idx]
            frac = 0.0 if c1 <= c0 else (target - c0) / (c1 - c0)
            tick = (idx - 1) + frac
        out.append([sec, round(min(tick, float(last_tick)), 2)])
    out[0] = [0, 0.0]
    out[-1] = [target_sec, float(last_tick)]
    return out


def parse_quotes(logs_dir: Path, player_ids: list[str]) -> list[dict]:
    """指挥官语录（可选）：读 logs/<pid>.jsonl，容错解析 tick + 一句话文本。

    真实日志格式尚未定型（测试阶段 logs/ 为空），因此这里只认最常见的键：
    tick: tick / game_tick / gameTick / at_tick / t；文本: text / message / content /
    reasoning / summary / thought / decision / note。解析不到 tick 的行直接跳过。
    """
    quotes: list[dict] = []
    if not logs_dir.is_dir():
        return quotes
    text_keys = (
        "text",
        "message",
        "content",
        "reasoning",
        "summary",
        "thought",
        "decision",
        "note",
        "line",
    )
    tick_keys = ("tick", "game_tick", "gameTick", "at_tick", "t")
    for pid in player_ids:
        path = logs_dir / f"{pid}.jsonl"
        if not path.is_file():
            continue
        for row in load_rows(path):
            if not isinstance(row, dict):
                continue
            tick = None
            for key in tick_keys:
                v = row.get(key)
                if isinstance(v, bool):
                    continue
                if isinstance(v, (int, float)):
                    tick = int(v)
                    break
                if isinstance(v, str) and v.strip().isdigit():
                    tick = int(v.strip())
                    break
            if tick is None:
                continue
            text = None
            for key in text_keys:
                v = row.get(key)
                if isinstance(v, str) and v.strip():
                    text = v
                    break
            if not text:
                continue
            text = re.sub(r"\s+", " ", text).strip()
            if not text:
                continue
            quotes.append(
                {"tick": max(0, tick), "speaker": pid, "text": text[:140]}
            )
    quotes.sort(key=lambda q: q["tick"])
    return quotes


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("record", type=Path, help="battle.jsonl 路径")
    ap.add_argument("-o", "--out", type=Path, required=True, help="输出 battle.json 路径")
    ap.add_argument("--planet", default=None, help="只取该行星（默认取 meta.active_planet_id）")
    ap.add_argument(
        "--tick-rate", type=float, default=None,
        help="每秒 tick 数（默认读 meta，读不到按竞技场默认 3）",
    )
    ap.add_argument(
        "--target-sec", type=int, default=170,
        help="正片目标视频秒数（动态压缩归一化用，默认 170）",
    )
    ap.add_argument(
        "--logs-dir", type=Path, default=None,
        help="指挥官日志目录（默认 <record 所在目录>/logs，不存在则 quotes 为空）",
    )
    ap.add_argument(
        "--victory-tail", type=int, default=5,
        help="victory 之后额外保留的 tick 数（爆炸余韵；默认 5）",
    )
    args = ap.parse_args()

    meta = None
    state_rows: list[dict] = []
    raw_events: list[dict] = []
    victory_row = None

    for row in load_rows(args.record):
        kind = row.get("kind")
        if kind == "meta":
            meta = row
        elif kind == "state":
            state_rows.append(row)
        elif kind == "event":
            raw_events.append(row)
        elif kind == "victory":
            victory_row = row

    if meta is None:
        print("error: 录制文件缺少 meta 行", file=sys.stderr)
        return 1
    if not state_rows:
        print("error: 录制文件没有 state 采样", file=sys.stderr)
        return 1

    # ── 正式数据裁剪：victory 之后录制还会继续（战后拆建筑），一律切掉 ──
    victory_tick = int(victory_row.get("tick", 0)) if victory_row is not None else None
    cutoff = victory_tick + max(0, args.victory_tail) if victory_tick is not None else None
    if cutoff is not None:
        state_rows = [r for r in state_rows if int(r["tick"]) <= cutoff]
        raw_events = [r for r in raw_events if int(r.get("tick", 0)) <= cutoff]
        if not state_rows:
            print(f"error: victory({victory_tick}) 之前没有任何 state 采样", file=sys.stderr)
            return 1

    planet_id = args.planet or meta.get("active_planet_id")
    players = meta.get("players") or []
    # 玩家在 meta 里是无序 map 写出的（Go map 迭代），阵营中文必须按 id 排序定，
    # 否则 p1/p2 的「蓝方/红方」会随机反转。
    player_ids = sorted(p["player_id"] for p in players)
    side_of = {pid: SIDE_ZH[i] if i < len(SIDE_ZH) else f"P{i + 1}" for i, pid in enumerate(player_ids)}
    tick_rate = infer_tick_rate(meta, args.tick_rate)

    planet_meta = {}
    for p in meta.get("planets") or []:
        if p.get("planet_id") == planet_id:
            planet_meta = p
            break
    map_w = int(planet_meta.get("width") or 0)
    map_h = int(planet_meta.get("height") or 0)

    # 采样间隔（帧 tick 差的众数）
    state_rows.sort(key=lambda r: r["tick"])
    intervals = [
        state_rows[i + 1]["tick"] - state_rows[i]["tick"]
        for i in range(len(state_rows) - 1)
        if state_rows[i + 1]["tick"] > state_rows[i]["tick"]
    ]
    if intervals:
        sample_interval = max(1, min(intervals))
    else:
        sample_interval = int(meta.get("sample_interval") or 10)

    # ── 事件去重：服务端按可见性 scope 各写一份（同 tick 同 payload）────
    seen: set[tuple] = set()
    events: list[dict] = []
    for row in raw_events:
        payload = row.get("payload") or {}
        sig = (
            int(row.get("tick", 0)),
            row.get("event_type"),
            json.dumps(payload, sort_keys=True, ensure_ascii=False),
        )
        if sig in seen:
            continue
        seen.add(sig)
        events.append(row)
    events.sort(key=lambda r: r.get("tick", 0))

    # ── 帧提取：只保留玩家实体，排除黑雾 / enemy_force ──────────
    out_frames: list[dict] = []
    entity_meta: dict[str, dict] = {}  # id -> {type, kind, owner, x, y}
    for fr in state_rows:
        ps = (fr.get("planets") or {}).get(planet_id)
        if ps is None:
            continue
        units = []
        for u in ps.get("units") or []:
            owner = u.get("o") or u.get("owner_id") or ""
            t = u.get("t") or u.get("type") or ""
            if owner in NEUTRAL_OWNERS or t in NEUTRAL_OWNERS:
                continue
            if player_ids and owner not in player_ids:
                continue
            units.append(
                {
                    "id": u["id"],
                    "o": owner,
                    "t": t,
                    "x": u["x"],
                    "y": u["y"],
                    "hp": u.get("hp", 0),
                    "mhp": u.get("mhp", u.get("max_hp", 0)),
                }
            )
            entity_meta[u["id"]] = {"type": t, "kind": "unit", "owner": owner,
                                    "x": u["x"], "y": u["y"]}
        buildings = []
        for b in ps.get("buildings") or []:
            owner = b.get("o") or b.get("owner_id") or ""
            t = b.get("t") or b.get("type") or ""
            if owner in NEUTRAL_OWNERS or t in NEUTRAL_OWNERS:
                continue
            if player_ids and owner not in player_ids:
                continue
            buildings.append(
                {
                    "id": b["id"],
                    "o": owner,
                    "t": t,
                    "x": b["x"],
                    "y": b["y"],
                    "hp": b.get("hp", 0),
                    "mhp": b.get("mhp", b.get("max_hp", 0)),
                    "s": b.get("s") or b.get("state") or "",
                }
            )
            entity_meta[b["id"]] = {"type": t, "kind": "building", "owner": owner,
                                    "x": b["x"], "y": b["y"]}
        out_frames.append(
            {"tick": fr["tick"], "units": units, "buildings": buildings}
        )

    if not out_frames:
        print(f"error: 行星 {planet_id} 没有任何状态采样", file=sys.stderr)
        return 1

    # 建 / 造记录补全实体信息（含首帧前就消失的实体）
    for ev in events:
        if ev.get("event_type") != "entity_created":
            continue
        p = ev.get("payload") or {}
        eid = p.get("entity_id")
        if not eid or eid in entity_meta:
            continue
        ent = p.get("unit") or p.get("building") or {}
        pos = ent.get("position") or p.get("position") or {}
        entity_meta[eid] = {
            "type": ent.get("type") or p.get("entity_type") or "",
            "kind": p.get("entity_type") or "unit",
            "owner": ent.get("owner_id") or p.get("owner_id") or p.get("scope") or "",
            "x": pos.get("x", 0),
            "y": pos.get("y", 0),
        }

    # ── 视口：玩家实体包围盒 + 边距，正方形并 clamp 到地图 ──────
    xs: list[float] = []
    ys: list[float] = []
    for fr in out_frames:
        for e in fr["units"] + fr["buildings"]:
            xs.append(e["x"])
            ys.append(e["y"])
    if not xs:
        print("error: 没有可用于取景的玩家实体", file=sys.stderr)
        return 1
    min_x, max_x = min(xs), max(xs)
    min_y, max_y = min(ys), max(ys)
    pad = 3
    side = max(max_x - min_x, max_y - min_y) + 2 * pad
    side = max(side, 12.0)
    if map_w > 0 and map_h > 0:
        side = min(side, float(max(map_w, map_h)))
    cx, cy = (min_x + max_x) / 2, (min_y + max_y) / 2
    vx = cx - side / 2
    vy = cy - side / 2
    if map_w > 0:
        vx = max(0.0, min(vx, map_w - side)) if side <= map_w else (map_w - side) / 2
    if map_h > 0:
        vy = max(0.0, min(vy, map_h - side)) if side <= map_h else (map_h - side) / 2
    viewport = {
        "x": round(vx, 2),
        "y": round(vy, 2),
        "w": round(side, 2),
        "h": round(side, 2),
    }

    # ── 聚合曲线 ─────────────────────────────────────────────
    series: list[dict] = []
    for fr in out_frames:
        row: dict = {"tick": fr["tick"]}
        for pid in player_ids:
            own_units = [u for u in fr["units"] if u["o"] == pid]
            army = [u for u in own_units if u["t"] in ARMY_TYPES]
            row[f"{pid}_army"] = len(army)
            row[f"{pid}_army_hp"] = sum(u["hp"] for u in army)
            for utype, key in CATEGORY_KEYS.items():
                row[f"{pid}_{key}"] = len([u for u in own_units if u["t"] == utype])
            bases = [b for b in fr["buildings"] if b["o"] == pid and b["t"] == BASE_TYPE]
            row[f"{pid}_base_hp"] = bases[0]["hp"] if bases else 0
            row[f"{pid}_base_mhp"] = bases[0]["mhp"] if bases else 0
            row[f"{pid}_buildings"] = len(
                [b for b in fr["buildings"] if b["o"] == pid]
            )
        series.append(row)

    # ── 事件 → 中文文本 ──────────────────────────────────────
    last_known: dict[str, dict] = dict(entity_meta)

    def owner_of(eid: str) -> str:
        return last_known.get(eid, {}).get("owner", "")

    def side_label(owner: str) -> str:
        return side_of.get(owner, owner or "未知")

    def name_of(eid: str) -> str:
        ent = last_known.get(eid)
        if not ent:
            return eid
        return unit_zh(ent["type"]) if ent["kind"] == "unit" else building_zh(ent["type"])

    def pos_of(eid: str) -> dict:
        ent = last_known.get(eid) or {}
        return {"x": ent.get("x", 0), "y": ent.get("y", 0)}

    frame_ticks = [fr["tick"] for fr in out_frames]

    def pos_at(tick: int, eid: str) -> dict:
        """事件发生时该实体的位置：取 tick 之前最近的采样帧，避免用终局位置。"""
        i = bisect.bisect_right(frame_ticks, tick) - 1
        if i >= 0:
            for ent in out_frames[i]["units"] + out_frames[i]["buildings"]:
                if ent["id"] == eid:
                    return {"x": ent["x"], "y": ent["y"]}
        return pos_of(eid)

    ticker: list[dict] = []
    pace_ticks: list[int] = []
    first_contact_done = False
    damage_seen: set[tuple[int, str, object]] = set()
    base_last_hp: dict[str, float] = {}
    base_thresholds = [500, 300, 100, 0]
    base_pos: dict[str, dict] = {}
    for fr in out_frames:
        for b in fr["buildings"]:
            if b["t"] == BASE_TYPE:
                base_pos[b["o"]] = {"x": b["x"], "y": b["y"]}

    for ev in events:
        et = ev.get("event_type")
        tick = int(ev.get("tick", 0))
        p = ev.get("payload") or {}
        if et == "damage_applied":
            attacker_id = str(p.get("attacker_id") or "")
            target_id = str(p.get("target_id") or "")
            # 同一 tick 的伤害事件会按 scope 各写一条（event_id 不同），按目标 HP 去重
            dkey = (tick, target_id, p.get("target_hp"))
            if dkey in damage_seen:
                continue
            damage_seen.add(dkey)
            a_owner = owner_of(attacker_id)
            t_owner = owner_of(target_id)
            # 排除黑雾 / 环境伤害
            if not attacker_id and not target_id:
                continue
            if a_owner in NEUTRAL_OWNERS or t_owner in NEUTRAL_OWNERS:
                continue
            if player_ids and (a_owner not in player_ids and t_owner not in player_ids):
                continue
            pace_ticks.append(tick)
            t_ent = last_known.get(target_id) or {}
            t_name = unit_zh(t_ent["type"]) if t_ent.get("kind") == "unit" else building_zh(t_ent.get("type", ""))
            # 首次交火（仅玩家对玩家）
            if (
                not first_contact_done
                and a_owner in player_ids
                and t_owner in player_ids
                and a_owner != t_owner
            ):
                first_contact_done = True
                pos = pos_at(tick, target_id)
                ticker.append(
                    {
                        "tick": tick,
                        "type": "first_contact",
                        "text": f"首次交火！{side_label(a_owner)}与{side_label(t_owner)}在 {pos['x']},{pos['y']} 接火",
                        "payload": {
                            "x": pos["x"],
                            "y": pos["y"],
                            "owner": side_label(a_owner),
                            "target_id": target_id,
                        },
                    }
                )
            # 基地受击 / 机甲受击才展开
            if t_ent.get("kind") == "building" and t_ent.get("type") == BASE_TYPE:
                hp = p.get("target_hp")
                if hp is None:
                    continue
                hp = int(hp)
                prev = base_last_hp.get(t_owner)
                base_last_hp[t_owner] = hp
                pos = pos_at(tick, target_id)
                ticker.append(
                    {
                        "tick": tick,
                        "type": "damage_applied",
                        "text": f"{side_label(t_owner)}基地遭袭 HP {max(0, hp)}",
                        "payload": {
                            "target_id": target_id,
                            "x": pos["x"],
                            "y": pos["y"],
                            "owner": side_label(t_owner),
                            "hp": max(0, hp),
                            "attacker_id": attacker_id,
                        },
                    }
                )
                # 基地 HP 阈值（下跌穿越，含一次跨多档）
                if prev is not None:
                    for th in base_thresholds:
                        if prev > th >= hp:
                            ticker.append(
                                {
                                    "tick": tick,
                                    "type": "base_hp_threshold",
                                    "text": f"{side_label(t_owner)}基地 HP 跌破 {th}（剩余 {max(0, hp)}）",
                                    "payload": {
                                        "target_id": target_id,
                                        "x": pos["x"],
                                        "y": pos["y"],
                                        "owner": side_label(t_owner),
                                        "threshold": th,
                                        "hp": max(0, hp),
                                    },
                                }
                            )
            elif t_ent.get("kind") == "unit" and t_ent.get("type") in MECHA_LIKE:
                hp = p.get("target_hp")
                if hp is None or int(hp) <= 0:
                    # HP 归零的那一下由 entity_destroyed 事件表达，避免重复
                    continue
                pos = pos_at(tick, target_id)
                ticker.append(
                    {
                        "tick": tick,
                        "type": "damage_applied",
                        "text": f"{side_label(t_owner)}{t_name}受击 HP {max(0, int(hp))}",
                        "payload": {
                            "target_id": target_id,
                            "x": pos["x"],
                            "y": pos["y"],
                            "owner": side_label(t_owner),
                            "hp": max(0, int(hp)),
                            "attacker_id": attacker_id,
                        },
                    }
                )
        elif et == "entity_destroyed":
            eid = str(p.get("entity_id") or "")
            # 军团（combat_squad）不是单位/建筑：owner/名字/位置都在 payload.squad 里，
            # 不单独处理会渲染成「未知combat_squad被摧毁」。
            if str(p.get("entity_kind") or p.get("entity_type") or "") == "combat_squad":
                sq = p.get("squad") or {}
                s_owner = sq.get("owner_id") or ""
                s_name = sq.get("name") or eid
                s_pos = sq.get("position") or {}
                pace_ticks.append(tick)
                ticker.append(
                    {
                        "tick": tick,
                        "type": "entity_destroyed",
                        "text": f"{side_label(s_owner)}军团「{s_name}」被击溃",
                        "payload": {
                            "target_id": eid,
                            "x": int(s_pos.get("x") or 0),
                            "y": int(s_pos.get("y") or 0),
                            "owner": side_label(s_owner),
                            "attacker_id": p.get("killed_by") or "",
                            "kind": "combat_squad",
                            "entity_type": "combat_squad",
                        },
                    }
                )
                continue
            ent = last_known.get(eid) or {}
            vt = ent.get("type") or p.get("entity_type") or "unit"
            v_owner = ent.get("owner") or p.get("owner_id") or ""
            if v_owner in NEUTRAL_OWNERS and (p.get("source") or "") == "enemy_force":
                continue
            pace_ticks.append(tick)
            pos = pos_at(tick, eid)
            zh = unit_zh(vt) if ent.get("kind") == "unit" else building_zh(vt)
            ticker.append(
                {
                    "tick": tick,
                    "type": "entity_destroyed",
                    "text": f"{side_label(v_owner)}{zh}被摧毁",
                    "payload": {
                        "target_id": eid,
                        "x": pos["x"],
                        "y": pos["y"],
                        "owner": side_label(v_owner),
                        "attacker_id": p.get("killed_by") or "",
                        "kind": ent.get("kind") or p.get("entity_kind") or "unit",
                        "entity_type": vt,
                    },
                }
            )
        elif et == "victory_declared":
            # 统一在下方按 victory 对象生成一条中文胜利事件，这里跳过避免重复
            continue

    # 基地阈值补扫：按 series 的 HP 下跌补 base_hp_threshold（防止漏采）
    threshold_emitted: set[tuple[str, int]] = {
        (e["payload"].get("owner", ""), e["payload"].get("threshold", -1))
        for e in ticker
        if e["type"] == "base_hp_threshold"
    }
    for pid in player_ids:
        key = f"{pid}_base_hp"
        prev = None
        for row in series:
            hp = row.get(key, 0)
            if prev is None:
                prev = hp
                continue
            for th in base_thresholds:
                if prev > th >= hp and (side_of.get(pid, pid), th) not in threshold_emitted:
                    pos = base_pos.get(pid, {"x": 0, "y": 0})
                    ticker.append(
                        {
                            "tick": row["tick"],
                            "type": "base_hp_threshold",
                            "text": f"{side_of.get(pid, pid)}基地 HP 跌破 {th}（剩余 {max(0, hp)}）",
                            "payload": {
                                "target_id": "",
                                "x": pos["x"],
                                "y": pos["y"],
                                "owner": side_of.get(pid, pid),
                                "threshold": th,
                                "hp": max(0, hp),
                            },
                        }
                    )
                    threshold_emitted.add((side_of.get(pid, pid), th))
            prev = hp

    # ── 胜负 ────────────────────────────────────────────────
    REASON_ZH = {
        "elimination": "歼灭",
        "elimination_rule": "歼灭",
        "timeout": "时间耗尽",
        "surrender": "投降",
        "domination": "控制战场",
    }
    victory = None
    if victory_row is not None:
        vp = victory_row.get("payload") or {}
        raw_reason = vp.get("reason") or vp.get("victory_rule") or vp.get("message")
        victory = {
            "tick": int(victory_row.get("tick", 0)),
            "winner_id": vp.get("winner_id") or vp.get("winner"),
            "reason": REASON_ZH.get(str(raw_reason), raw_reason),
        }
    elif ticker and ticker[-1]["type"] == "victory":
        victory = {"tick": ticker[-1]["tick"], "winner_id": None, "reason": None}

    # 胜利事件统一补进事件流（服务端只写 victory 行或 victory_declared 事件）
    if victory is not None:
        winner_id = str(victory.get("winner_id") or "")
        winner_label = side_of.get(winner_id, "")
        vic_text = f"比赛结束！{winner_label}获胜" if winner_label else "比赛结束！"
        if victory.get("reason"):
            vic_text += f"（{victory['reason']}）"
        ticker.append(
            {
                "tick": victory["tick"],
                "type": "victory",
                "text": vic_text,
                "payload": {"owner": winner_label, "winner_id": winner_id},
            }
        )

    # 裁剪后最后一帧：victory 后保留 tail 做余韵；比赛时长按 victory tick 计
    last_tick = cutoff if cutoff is not None else out_frames[-1]["tick"]
    if cutoff is None and victory and victory["tick"] > last_tick:
        last_tick = victory["tick"]
    duration_tick = victory["tick"] if victory else last_tick

    # ── 片尾结算 ─────────────────────────────────────────────
    units_built = {pid: 0 for pid in player_ids}
    seen_created: set[str] = set()
    for ev in events:
        if ev.get("event_type") != "entity_created":
            continue
        p = ev.get("payload") or {}
        if p.get("entity_type") != "unit":
            continue
        eid = p.get("entity_id")
        if not eid or eid in seen_created:
            continue
        seen_created.add(eid)
        owner = (p.get("unit") or {}).get("owner_id") or p.get("scope") or ""
        if owner in units_built:
            units_built[owner] += 1
    # 初始就存在、没有 entity_created 事件的单位（executor 等）按首帧补
    first_frame = out_frames[0]
    for u in first_frame["units"]:
        if u["id"] not in seen_created and u["o"] in units_built:
            units_built[u["o"]] += 1

    kills = {pid: 0 for pid in player_ids}
    lost = {pid: 0 for pid in player_ids}
    unit_kills = {pid: 0 for pid in player_ids}
    building_kills = {pid: 0 for pid in player_ids}
    unit_lost = {pid: 0 for pid in player_ids}
    building_lost = {pid: 0 for pid in player_ids}
    last_destroyed = None
    for ev in events:
        if ev.get("event_type") != "entity_destroyed":
            continue
        if int(ev.get("tick") or 0) > duration_tick:
            continue  # 跳过 victory 之后的余韵事件
        p = ev.get("payload") or {}
        eid = str(p.get("entity_id") or "")
        victim_ent = last_known.get(eid) or {}
        victim_owner = victim_ent.get("owner") or p.get("owner_id") or ""
        if victim_owner in NEUTRAL_OWNERS:
            continue
        is_building = victim_ent.get("kind") == "building" or p.get("entity_kind") == "building"
        killer_owner = owner_of(str(p.get("killed_by") or ""))
        if victim_owner in lost:
            lost[victim_owner] += 1
            if is_building:
                building_lost[victim_owner] += 1
            else:
                unit_lost[victim_owner] += 1
        if killer_owner in kills:
            kills[killer_owner] += 1
            if is_building:
                building_kills[killer_owner] += 1
            else:
                unit_kills[killer_owner] += 1
        if last_destroyed is None or ev["tick"] >= last_destroyed["tick"]:
            killer_ent = last_known.get(str(p.get("killed_by") or "")) or {}
            killer_unit = (
                unit_zh(killer_ent["type"]) if killer_ent.get("kind") == "unit" else ""
            )
            last_destroyed = {
                "tick": int(ev["tick"]),
                "text": f"{side_label(victim_owner)}{name_of(str(p.get('entity_id') or ''))}被摧毁",
                "victim": side_label(victim_owner),
                "killer": side_label(killer_owner) if killer_owner else "",
                "killer_unit": killer_unit,
            }

    # 基地剩余 HP 取 victory tick 那一帧（不含战后余韵）
    end_row = series[-1]
    for row in series:
        if row["tick"] <= duration_tick:
            end_row = row
    stats = {
        "duration_ticks": duration_tick,
        "duration_sec": round(duration_tick / tick_rate, 1),
        "units_built": units_built,
        "kills": kills,
        "lost": lost,
        "unit_kills": unit_kills,
        "building_kills": building_kills,
        "unit_lost": unit_lost,
        "building_lost": building_lost,
        "base_hp_end": {pid: max(0, int(end_row.get(f"{pid}_base_hp", 0))) for pid in player_ids},
        "last_destroyed": last_destroyed,
    }

    # ── pacing ──────────────────────────────────────────────
    ticker.sort(key=lambda e: (e["tick"], {"first_contact": 0, "damage_applied": 1,
                                           "base_hp_threshold": 2, "entity_destroyed": 3,
                                           "victory": 4}.get(e["type"], 5)))
    pacing = build_pacing(last_tick, pace_ticks, args.target_sec)

    # ── quotes（可选）───────────────────────────────────────
    logs_dir = args.logs_dir or (args.record.parent / "logs")
    quotes = parse_quotes(logs_dir, player_ids)
    if cutoff is not None:
        quotes = [q for q in quotes if q["tick"] <= cutoff]

    out = {
        "meta": {
            "players": players,
            "planet_id": planet_id,
            "map": {"width": map_w, "height": map_h},
            "viewport": viewport,
            "sample_interval": sample_interval,
            "tick_rate": tick_rate,
            "target_main_sec": args.target_sec,
        },
        "frames": out_frames,
        "series": series,
        "events": ticker,
        "victory": victory,
        "pacing": pacing,
        "stats": stats,
        "quotes": quotes,
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
    print(
        f"frames={len(out_frames)} series={len(series)} events={len(ticker)} "
        f"pacing={len(pacing)} quotes={len(quotes)} victory={victory} "
        f"tick_rate={tick_rate} viewport={viewport} "
        f"duration={stats['duration_sec']}s target_main={args.target_sec}s"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""演武场对局速览：从 battle.jsonl 汇总当前局势、兵力、基地血量与最近事件。

用法：python3 develop_tools/ai-battle-arena/watch_match.py [battle.jsonl]
"""
from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

DEFAULT = Path(__file__).resolve().parents[2] / "tmp" / "ai-battle-arena" / "battle.jsonl"


def main() -> int:
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT
    if not path.exists():
        print(f"没有录制文件：{path}")
        return 1

    last_state = None
    meta = None
    victory = None
    events: list[dict] = []
    with path.open() as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            kind = row.get("kind")
            if kind == "meta":
                meta = row
            elif kind == "state":
                last_state = row
            elif kind == "victory":
                victory = row
            elif kind == "event":
                events.append(row)

    if last_state is None:
        print("还没有 state 采样")
        return 0

    tick = last_state["tick"]
    planet = (meta or {}).get("active_planet_id", "planet-1-1")
    ps = (last_state.get("planets") or {}).get(planet) or {}
    units = ps.get("units") or []
    buildings = ps.get("buildings") or []

    print(f"tick={tick}  planet={planet}  real_sec≈{tick / 3:.0f}")
    for pid in ("p1", "p2"):
        own_units = [u for u in units if u.get("o") == pid]
        count = Counter(u.get("t") for u in own_units)
        base = next((b for b in buildings if b.get("o") == pid and b.get("t") == "battlefield_analysis_base"), None)
        own_buildings = [b for b in buildings if b.get("o") == pid]
        print(
            f"  {pid}: army={len(own_units)} {dict(count)} "
            f"base_hp={base['hp'] if base else 0}/700 buildings={len(own_buildings)}"
        )

    interesting = [
        e for e in events
        if e.get("event_type") in ("entity_destroyed", "victory_declared")
        or (e.get("event_type") == "damage_applied")
    ]
    print("  最近事件:")
    for e in interesting[-8:]:
        p = e.get("payload") or {}
        print(f"    t{e['tick']:>6} {e['event_type']:<20} {json.dumps(p, ensure_ascii=False)[:120]}")

    if victory:
        print(f"  胜负: tick={victory['tick']} {json.dumps(victory.get('payload'), ensure_ascii=False)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""准备实况转播（WarBroadcast）素材：拷贝录像到 public/footage、解析 sync、抽片头/片尾静帧。

为什么需要这一步：Remotion 的 staticFile 只能读 docs/remotion/public/ 下的文件，
而录制器把 webm 写在 tmp/ai-battle-arena/footage/。本脚本：

1. 把 broadcast.json 里每个 view 的 `<view>.webm` 拷到 public/footage/；
2. 若 broadcast.json 的 view 没写 `tickAtVideoZero`，用 sync.json 推算并回写：
   tickAtVideoZero = startTick - (videoZeroWall[view] - startWall) * tickRate / 1000
3. 抽片头选手卡静帧：
   - data.introStills[view] 指定的秒数，缺省则取 1s / 视频可用的较晚时刻；
   - 输出 public/footage/still-<view>.jpg
4. 抽片尾背景静帧：最后一段 shot 的 view 在 shot 结束时刻的画面 → public/footage/still-outro.jpg
5. 校验每段 shot 需要的录像区间是否在 webm 时长内（越界给 warning）。

用法：
    python3 scripts/prepare_broadcast.py \
        --footage-dir ../../tmp/ai-battle-arena/footage \
        --broadcast src/data/broadcast.json
    # 自测用 sample：
    python3 scripts/prepare_broadcast.py \
        --footage-dir ../../tmp/ai-battle-arena/footage-sample \
        --broadcast src/data/broadcast.json
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent  # docs/remotion
REPO = PROJECT.parent.parent                      # 仓库根
DEFAULT_FOOTAGE = REPO / "tmp" / "ai-battle-arena" / "footage"
DEFAULT_BROADCAST = PROJECT / "src" / "data" / "broadcast.json"
DEFAULT_OUT = PROJECT / "public" / "footage"


def probe_duration(path: Path) -> float:
    out = subprocess.run(
        [
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "csv=p=0", str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    return float(out.stdout.strip())


def extract_frame(video: Path, sec: float, out: Path) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-ss", f"{max(0.0, sec):.3f}",
            "-i", str(video),
            "-frames:v", "1",
            "-q:v", "3",
            str(out),
        ],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0 or not out.is_file() or out.stat().st_size == 0:
        raise RuntimeError(f"抽帧失败 {video} @ {sec}s: {proc.stderr[:400]}")


def main() -> int:
    ap = argparse.ArgumentParser(description="准备实况转播素材（webm → public、静帧、sync 解析）")
    ap.add_argument("--broadcast", type=Path, default=DEFAULT_BROADCAST, help="broadcast.json")
    ap.add_argument("--footage-dir", type=Path, default=DEFAULT_FOOTAGE, help="录像目录（含 p1.webm/p2.webm/sync.json）")
    ap.add_argument("--sync", type=Path, default=None, help="sync.json（默认 <footage-dir>/sync.json）")
    ap.add_argument("--out-dir", type=Path, default=DEFAULT_OUT, help="输出目录（public/footage）")
    ap.add_argument("--no-write", action="store_true", help="不把推算的 tickAtVideoZero 回写 broadcast.json")
    args = ap.parse_args()

    if not args.broadcast.is_file():
        print(f"error: broadcast.json 不存在: {args.broadcast}", file=sys.stderr)
        return 1
    data = json.loads(args.broadcast.read_text())
    tick_rate = float(data.get("tickRate") or 3)
    views = data.get("views") or {}
    if not views:
        print("error: broadcast.json 缺少 views", file=sys.stderr)
        return 1

    sync_path = args.sync or (args.footage_dir / "sync.json")
    sync = json.loads(sync_path.read_text()) if sync_path.is_file() else None
    args.out_dir.mkdir(parents=True, exist_ok=True)

    changed = False
    info: dict[str, dict] = {}
    for view_id, view in views.items():
        src = args.footage_dir / f"{view_id}.webm"
        if not src.is_file():
            print(f"error: 缺少录像 {src}", file=sys.stderr)
            return 1
        dst = args.out_dir / f"{view_id}.webm"
        if not dst.is_file() or dst.stat().st_mtime < src.stat().st_mtime:
            shutil.copy2(src, dst)
        duration = probe_duration(dst)

        if view.get("tickAtVideoZero") is None:
            if sync is None:
                print(f"error: {view_id} 缺 tickAtVideoZero，且没有 sync.json", file=sys.stderr)
                return 1
            zero_wall = (sync.get("videoZeroWall") or {}).get(view_id)
            if zero_wall is None:
                print(f"error: sync.json 缺少 videoZeroWall.{view_id}", file=sys.stderr)
                return 1
            view["tickAtVideoZero"] = round(
                float(sync["startTick"])
                - (float(zero_wall) - float(sync["startWall"])) * tick_rate / 1000.0,
                3,
            )
            changed = True
        info[view_id] = {
            "duration": duration,
            "tickAtVideoZero": float(view["tickAtVideoZero"]),
        }

    if changed and not args.no_write:
        args.broadcast.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        print(f"已回写 tickAtVideoZero -> {args.broadcast}")

    # ── shot 区间校验 ─────────────────────────────────────────
    shots = data.get("shots") or []
    ok = True
    print(f"tickRate={tick_rate:g}  intro={data.get('introSec')}s  outro={data.get('outroSec')}s")
    for i, shot in enumerate(shots):
        view = shot["view"]
        if view not in info:
            print(f"  shot{i + 1}: view={view} 不在 views 里", file=sys.stderr)
            ok = False
            continue
        speed = float(shot.get("speed") or 1)
        start_sec = (shot["fromTick"] - info[view]["tickAtVideoZero"]) / tick_rate
        end_sec = (shot["toTick"] - info[view]["tickAtVideoZero"]) / tick_rate
        dur_video = (shot["toTick"] - shot["fromTick"]) / tick_rate / speed
        flag = ""
        if start_sec < 0 or end_sec > info[view]["duration"] + 0.05:
            flag = "  ⚠ 超出录像时长"
            ok = False
        print(
            f"  shot{i + 1}: {shot['fromTick']}→{shot['toTick']} {view} x{speed:g}"
            f"  video={dur_video:5.2f}s  footage={start_sec:6.2f}..{end_sec:6.2f}s"
            f" / {info[view]['duration']:.2f}s{flag}"
        )

    # ── 片头静帧 ─────────────────────────────────────────────
    intro_stills = data.get("introStills") or {}
    for view_id in views:
        duration = info[view_id]["duration"]
        sec = intro_stills.get(view_id)
        if sec is None:
            sec = min(1.0, max(0.0, duration - 0.2))
        out = args.out_dir / f"still-{view_id}.jpg"
        extract_frame(args.out_dir / f"{view_id}.webm", float(sec), out)
        print(f"  intro still {view_id}: {float(sec):.2f}s -> {out.relative_to(PROJECT)}")

    # ── 片尾静帧（最后一段 shot 的结束画面）────────────────────
    if shots:
        last = shots[-1]
        view_id = last["view"]
        end_sec = (last["toTick"] - info[view_id]["tickAtVideoZero"]) / tick_rate
        end_sec = max(0.0, min(end_sec, info[view_id]["duration"] - 0.15))
        out = args.out_dir / "still-outro.jpg"
        extract_frame(args.out_dir / f"{view_id}.webm", end_sec, out)
        print(f"  outro still: {view_id} @ {end_sec:.2f}s -> {out.relative_to(PROJECT)}")

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())

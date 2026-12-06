#!/usr/bin/env python3
"""解说旁白 TTS 生成器（离线 piper，中文女声 zh_CN-huayan-medium）。

输入：narration JSON，格式
    {"segments": [{"tick": 120, "text": "..."}, {"at_sec": 0, "text": "..."},
                  {"outro_offset": 6.0, "text": "..."}]}
    （也接受裸数组 [{...}]；每个 segment 必须且只能有 tick / at_sec / outro_offset 之一；
     outro_offset = 主段结束 + N 秒，片尾用）

输出：
- public/audio/cast/seg-XX.wav（piper 合成）
- src/data/commentary.json：
    [{"tick"?, "at_sec"?, "text", "audio", "duration_sec"}]
  duration_sec 用 ffprobe 实测；tick 段由前端按 pacing 映射到正片起点，
  at_sec 段是绝对视频秒（片头/片尾用）。

支持 --force 强制重生成；按 text 的 hash 缓存，未变化且 wav 存在的段落跳过。
同时用 battle.json 的 pacing 或 broadcast.json 的 shots 检查旁白是否叠音（只告警，不阻断）。

实况转播版（WarBroadcast）：传 --broadcast src/data/broadcast.json，tick 段按 shots
分段线性映射（shot 内 videoSec = shotStart + (tick-fromTick)/tickRate/speed），
片头秒数取 broadcast.introSec（默认 12）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parent.parent          # docs/remotion
REPO = PROJECT.parent.parent                              # 仓库根
DEFAULT_MODEL = Path("/tmp/piper-voices/zh_CN-huayan-medium.onnx")
DEFAULT_NARRATION = REPO / "tmp" / "ai-battle-arena" / "narration.json"
DEFAULT_AUDIO_DIR = PROJECT / "public" / "audio" / "cast"
DEFAULT_OUT = PROJECT / "src" / "data" / "commentary.json"
DEFAULT_BATTLE = PROJECT / "src" / "data" / "battle.json"
INTRO_SEC = 14.0  # 片头长度，tick → 视频秒映射要加上它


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


def synth(text: str, out: Path, model: Path, length_scale: float) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            sys.executable, "-m", "piper",
            "--model", str(model),
            "--length_scale", str(length_scale),
            "--output_file", str(out),
        ],
        input=text.encode("utf-8"),
        capture_output=True,
    )
    if proc.returncode != 0 or not out.exists() or out.stat().st_size == 0:
        raise RuntimeError(
            f"piper 合成失败（rc={proc.returncode}）: {proc.stderr.decode('utf-8', 'ignore')[:500]}"
        )


def load_pacing(battle_path: Path):
    if not battle_path.is_file():
        return None
    data = json.loads(battle_path.read_text())
    pacing = data.get("pacing") or []
    return pacing if pacing else None


def load_broadcast_mapping(broadcast_path: Path):
    """返回 (tick→正片秒 mapper, 主段秒数, 片头秒数, 片尾秒数)。"""
    data = json.loads(broadcast_path.read_text())
    tick_rate = float(data.get("tickRate") or 3)
    shots = sorted(data.get("shots") or [], key=lambda s: s["fromTick"])
    if not shots:
        raise ValueError("broadcast.json 没有 shots")
    meta = []
    acc = 0.0
    for shot in shots:
        speed = float(shot.get("speed") or 1)
        dur = (shot["toTick"] - shot["fromTick"]) / tick_rate / speed
        meta.append(
            {
                "from": shot["fromTick"],
                "to": shot["toTick"],
                "start": acc,
                "speed": speed,
            }
        )
        acc += dur

    def mapper(tick: float) -> float:
        for m in meta:
            if m["from"] <= tick <= m["to"]:
                return m["start"] + (tick - m["from"]) / tick_rate / m["speed"]
        return 0.0 if tick < meta[0]["from"] else acc

    return mapper, acc, float(data.get("introSec") or 12), float(data.get("outroSec") or 16)


def tick_to_video_sec(tick: float, pacing) -> float:
    """与前端一致的二分 + 线性插值：main 段内 tick → 秒。"""
    if not pacing:
        return 0.0
    lo, hi = 0, len(pacing) - 1
    if tick <= pacing[0][1]:
        return float(pacing[0][0])
    if tick >= pacing[-1][1]:
        return float(pacing[-1][0])
    while lo < hi:
        mid = (lo + hi) // 2
        if pacing[mid][1] < tick:
            lo = mid + 1
        else:
            hi = mid
    i = max(1, lo)
    t0, t1 = pacing[i - 1][1], pacing[i][1]
    s0, s1 = pacing[i - 1][0], pacing[i][0]
    frac = 0.0 if t1 <= t0 else (tick - t0) / (t1 - t0)
    return float(s0 + (s1 - s0) * frac)


def main() -> int:
    ap = argparse.ArgumentParser(description="解说旁白 piper TTS 生成器")
    ap.add_argument(
        "narration", type=Path, nargs="?", default=DEFAULT_NARRATION,
        help=f"narration JSON 路径（默认 {DEFAULT_NARRATION}）",
    )
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT, help="输出 commentary.json")
    ap.add_argument("--audio-dir", type=Path, default=DEFAULT_AUDIO_DIR, help="wav 输出目录")
    ap.add_argument("--model", type=Path, default=DEFAULT_MODEL, help="piper onnx 模型")
    ap.add_argument(
        "--length-scale", type=float, default=None,
        help="piper 语速参数（默认读 narration.json 的 length_scale，否则 0.95）",
    )
    ap.add_argument("--battle", type=Path, default=DEFAULT_BATTLE, help="battle.json（检查叠音用）")
    ap.add_argument(
        "--broadcast", type=Path, default=None,
        help="broadcast.json（实况转播版镜头表；给了就按 shots 映射 tick，而不是 pacing）",
    )
    ap.add_argument("--force", action="store_true", help="忽略缓存强制重生成")
    args = ap.parse_args()

    if not args.narration.is_file():
        print(f"error: narration 不存在: {args.narration}", file=sys.stderr)
        return 1
    if not args.model.is_file():
        print(f"error: piper 模型不存在: {args.model}", file=sys.stderr)
        return 1

    raw = json.loads(args.narration.read_text())
    segments = raw.get("segments") if isinstance(raw, dict) else raw
    if not isinstance(segments, list) or not segments:
        print("error: narration 为空（需要 segments 数组）", file=sys.stderr)
        return 1
    length_scale = (
        args.length_scale
        if args.length_scale is not None
        else float((raw.get("length_scale") if isinstance(raw, dict) else None) or 0.95)
    )

    broadcast_mapper = None
    intro_sec = INTRO_SEC
    outro_sec = 18.0
    if args.broadcast is not None:
        broadcast_mapper, main_sec, intro_sec, outro_sec = load_broadcast_mapping(args.broadcast)
        pacing = None
    else:
        pacing = load_pacing(args.battle)
        main_sec = float(pacing[-1][0]) if pacing else 170.0

    args.audio_dir.mkdir(parents=True, exist_ok=True)
    # staticFile 路径前缀：audio-dir 相对 public/ 的位置（默认 audio/cast）
    try:
        audio_prefix = args.audio_dir.resolve().relative_to(
            (PROJECT / "public").resolve()
        ).as_posix()
    except ValueError:
        audio_prefix = "audio/cast"
    cache_path = args.audio_dir / ".tts-cache.json"
    cache: dict = {}
    if cache_path.is_file():
        try:
            cache = json.loads(cache_path.read_text())
        except json.JSONDecodeError:
            cache = {}

    manifest: list[dict] = []
    schedule: list[tuple[float, float, str, str]] = []
    total_new = 0.0
    for i, seg in enumerate(segments, start=1):
        if not isinstance(seg, dict) or not isinstance(seg.get("text"), str):
            print(f"error: 第 {i} 段缺少 text", file=sys.stderr)
            return 1
        text = seg["text"].strip()
        if not text:
            print(f"error: 第 {i} 段 text 为空", file=sys.stderr)
            return 1
        keys = [k for k in ("tick", "at_sec", "outro_offset") if k in seg]
        if len(keys) != 1:
            print(
                f"error: 第 {i} 段必须且只能有 tick / at_sec / outro_offset 之一",
                file=sys.stderr,
            )
            return 1
        kind = keys[0]

        slug = f"seg-{i:02d}"
        wav = args.audio_dir / f"{slug}.wav"
        digest = hashlib.sha1(
            f"{text}|{length_scale}|{args.model}".encode("utf-8")
        ).hexdigest()[:16]
        entry = cache.get(slug) or {}
        if (
            not args.force
            and entry.get("hash") == digest
            and entry.get("length_scale") == length_scale
            and wav.is_file()
            and wav.stat().st_size > 0
        ):
            duration = float(entry.get("duration_sec") or probe_duration(wav))
            status = "cached"
        else:
            synth(text, wav, args.model, length_scale)
            duration = probe_duration(wav)
            total_new += duration
            status = "synth"
        cache[slug] = {
            "hash": digest,
            "length_scale": length_scale,
            "duration_sec": round(duration, 3),
        }

        item: dict = {"text": text}
        if kind == "tick":
            item["tick"] = int(seg["tick"])
            if broadcast_mapper is not None:
                start_sec = intro_sec + broadcast_mapper(item["tick"])
            else:
                start_sec = INTRO_SEC + tick_to_video_sec(item["tick"], pacing)
        elif kind == "at_sec":
            item["at_sec"] = float(seg["at_sec"])
            start_sec = item["at_sec"]
        else:
            item["outro_offset"] = float(seg["outro_offset"])
            start_sec = intro_sec + main_sec + item["outro_offset"]
        item["audio"] = f"{audio_prefix}/{slug}.wav"
        item["duration_sec"] = round(duration, 2)
        manifest.append(item)
        schedule.append((start_sec, duration, text, slug, len(manifest) - 1))
        print(
            f"  {slug}: {duration:5.2f}s @{start_sec:6.2f}s [{status}] {text[:32]}"
        )


    # ── 叠音修复：给会被下一段压住的段落加 playbackRate（只加速，不改文案）──
    timeline = sorted(schedule, key=lambda x: x[0])
    for i in range(len(timeline) - 1):
        start, raw_dur, text, slug, idx = timeline[i]
        next_start = timeline[i + 1][0]
        avail = next_start - start - 0.08
        if raw_dur > avail > 0.4:
            rate = min(1.30, raw_dur / avail)
            if rate > 1.005:
                manifest[idx]["playback_rate"] = round(rate, 3)
                manifest[idx]["duration_sec"] = round(raw_dur / rate, 2)
                print(
                    f"  ↻ {slug}: playbackRate x{rate:.3f}"
                    f"（{raw_dur:.2f}s → {raw_dur / rate:.2f}s），避免压到下一段"
                )

    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(manifest, ensure_ascii=False, indent=2))
    cache_path.write_text(json.dumps(cache, ensure_ascii=False, indent=2))

    # ── 时间轴检查：叠音 / 超出片长 / 单段过长 ────────────────
    total_video_sec = intro_sec + main_sec + outro_sec
    if pacing or broadcast_mapper is not None:
        timeline = sorted(
            (start, manifest[idx]["duration_sec"], text, slug)
            for start, _raw, text, slug, idx in schedule
        )
        for (s0, d0, t0, slug0), (s1, d1, t1, slug1) in zip(timeline, timeline[1:]):
            if s0 + d0 > s1 + 0.05:
                print(
                    f"  ⚠ 叠音：{slug0} 结束于 {s0 + d0:6.2f}s，压到 {slug1} 起点 {s1:6.2f}s"
                    f"「{t0[:14]}」/「{t1[:14]}」",
                    file=sys.stderr,
                )
        for start, dur, text, slug in timeline:
            if dur > 9.0:
                print(
                    f"  ⚠ 超长：{slug} 时长 {dur:.1f}s（>9s，可能压画面）：{text[:24]}",
                    file=sys.stderr,
                )
            if start + dur > total_video_sec + 0.05:
                print(
                    f"  ⚠ 越界：{slug} 结束于 {start + dur:6.2f}s，超过片长 {total_video_sec:.1f}s",
                    file=sys.stderr,
                )
        mode = "broadcast shots" if broadcast_mapper is not None else "battle pacing"
        print(
            f"  片长 {total_video_sec:.1f}s（片头 {intro_sec:g}s + 正片 {main_sec:.1f}s + 片尾 {outro_sec:g}s，{mode}），"
            f"旁白 {len(timeline)} 段净时长 {sum(d for _, d, _, _ in timeline):.1f}s"
        )
    else:
        print(f"  （未找到 {args.battle} / broadcast 映射，跳过时间轴检查）", file=sys.stderr)


    print(
        f"commentary.json: {len(manifest)} 段 -> {args.out} "
        f"(新合成 {total_new:.1f}s 音频)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

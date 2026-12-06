# SiliconWorld Remotion 视频

这个目录包含一个用于介绍当前 `SiliconWorld` 游戏项目状态的 Remotion 视频工程。

## 使用方式

```bash
npm install
npm run generate:audio
npm run studio
npm run render:intro
npm run render:design
```

渲染结果默认输出到：

```text
out/siliconworld-intro.mp4
out/galactic-war-factory-design.mp4
```

音频资源会生成在：

```text
public/audio/voiceover/
public/audio/bgm/ambient-bed.mp3
public/audio/design/voiceover/
public/audio/design/bgm/war-room-bed.mp3
```

## 视频内容来源

原始素材（`docs/archive/design/*`、`docs/archive/analysis/server现状详尽分析报告.md`、`docs/process/finished_task/`）已删除，可从 git tag `pre-refactor-2026-10` 找回。当前设计见 [architecture](../dev/architecture.md)。

## AI 对战解说视频（WarCommentary）

把两个 LLM 指挥官的真实对局录制成 Civ6 式解说视频（片头 14s + 正片 170s + 片尾 18s，1920×1080 / 30fps）。

```bash
cd docs/remotion
# 1) 战况录制 → 视频数据（自动裁到 victory、按 payload 去重、中文事件文案、pacing 动态压缩表）
python3 scripts/extract_battle.py ../../tmp/ai-battle-arena/match-001.jsonl -o src/data/battle.json
# 2) 解说文案 → 离线 piper 中文配音（wav 写 public/audio/cast/，ffprobe 实测时长）
python3 scripts/build_commentary.py ../../tmp/ai-battle-arena/narration.json
# 3) 渲染成片
npm run render:war    # -> out/ai-battle-cast.mp4
```

一键管线：`./finalize_war_video.sh [battle.jsonl] [narration.json]`

narration JSON 格式（每段必须且只能有 `tick` / `at_sec` / `outro_offset` 之一）：

```json
{"length_scale": 0.95, "segments": [
  {"at_sec": 2.0, "text": "片头…"},
  {"tick": 264, "text": "按 pacing 映射到正片…"},
  {"outro_offset": 6.0, "text": "主段结束 + 6 秒，片尾…"}
]}
```

- `tick`：对局 tick（本局 3 tick/s），按 `battle.json` 的 `pacing` 查表映射到正片时间；
- `at_sec`：绝对视频秒（片头 / 跨段旁白用）；
- `outro_offset`：主段结束 + N 秒（片尾用）；
- 段落之间若会叠音，`build_commentary.py` 会给前一段写 `playback_rate` 轻微加速并告警；超长/越界也告警。

测试数据可用 `tmp/ai-battle-arena/dryrun-battle.jsonl`（无 victory，片尾显示未分胜负）。

## 实况转播版（WarBroadcast）

用户要「实拍/战争实况转播」时的版本：上方 1920×892 播两个玩家视角的真实 3D 录像（顶部 HUD 保留、底部 HUD 裁掉），下面是 188px 广播条（LIVE / 机位 / 解说字幕 / 比分牌）。镜头表由 `broadcast.json` 驱动，tick 按 shots 分段映射成视频秒。

素材：录制器 `develop_tools/ai-battle-arena/record_broadcast.mjs` 产出 `tmp/ai-battle-arena/footage/{p1,p2}.webm + sync.json`；Remotion 只能读 `public/`，所以要先用 `prepare_broadcast.py` 拷进 `public/footage/`，并把 `tickAtVideoZero` 回写进 `broadcast.json`、抽片头/片尾静帧。

```bash
cd docs/remotion
# 1) 战况录制 → battle.json（overlay 用：事件/语录/比分/结算）
python3 scripts/extract_battle.py ../../tmp/ai-battle-arena/battle.jsonl -o src/data/battle.json
# 2) 录像 → public/footage + 静帧 + 解析 sync
python3 scripts/prepare_broadcast.py     --footage-dir ../../tmp/ai-battle-arena/footage     --broadcast src/data/broadcast.json
# 3) 解说配音（tick 按 broadcast shots 映射，不是 pacing）
python3 scripts/build_commentary.py ../../tmp/ai-battle-arena/narration-broadcast.json     --broadcast src/data/broadcast.json     --audio-dir public/audio/broadcast     --out src/data/broadcast-commentary.json
# 4) 渲染
npm run render:broadcast   # -> out/ai-battle-live.mp4
```

一键：`./finalize_broadcast_video.sh [battle.jsonl] [footage目录] [narration.json]`

`src/data/broadcast.json` 契约：

```json
{
  "tickRate": 3,
  "views": {
    "p1": {"label": "蓝方 · 铁壁", "videoZeroUnixMs": 0, "tickAtVideoZero": 1555.9},
    "p2": {"label": "红方 · 猎手", "videoZeroUnixMs": 0, "tickAtVideoZero": 1558.8}
  },
  "introSec": 12,
  "outroSec": 16,
  "introStills": {"p1": 20, "p2": 20},
  "shots": [
    {"fromTick": 0, "toTick": 240, "view": "p1", "speed": 4, "label": "开局 · 蓝方基地"},
    {"fromTick": 240, "toTick": 330, "view": "p2", "speed": 1, "label": "首次交火 · 红方视角"}
  ]
}
```

- 正片秒/tick 映射：`videoSec = Σ前面shot时长 + (tick - fromTick)/tickRate/speed`；
- 录像秒：`(tick - view.tickAtVideoZero)/tickRate`；
- `tickAtVideoZero` 由 `prepare_broadcast.py` 从 `sync.json` 推算并回写：`startTick - (videoZeroWall[view] - startWall) * tickRate / 1000`。

占位自测：`src/data/broadcast.json` 当前是用 `footage-sample` 的合成镜头表（`tickAtVideoZero=160`，shots 180→264→300），正式素材到位后由主代理替换。


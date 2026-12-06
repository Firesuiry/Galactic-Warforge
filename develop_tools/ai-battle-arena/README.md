# AI 对战演武场 & 解说视频

两个 LLM 指挥官在同一颗行星上真实对战，服务端录制整局，再离线渲染成 Civ6 式解说视频。

## 文件

| 文件 | 说明 |
| --- | --- |
| `map-legion.yaml` | **军团版**地图：单行星、face 64（192×128 图集）、两 HQ 相距约 56 格，给军团留出中场展开空间 |
| `config-legion.yaml` | **军团版**预设：双方对称军工城（6 兵营 + 6 战车工厂 + 2 补给站 + 10 风机 + 5~6 电塔，产线预装原料）；`battle_record_path` 打开战况录制 |
| `map-arena.yaml` / `config-arena.yaml` | 旧的小图双线版（2 兵营 + 2 工厂，镜头单体跟拍） |
| `record_broadcast.mjs` | 实拍转播录制器：两个浏览器 context 同时录 p1/p2 视角；镜头按「军团簇 / 军工城」自动取景（`--face-size` 换算高度，非交战期插军工城巡礼） |
| `watch_match.py` | 对局速览：读 `battle.jsonl`，打印双方兵力、基地血量、最近事件 |
| `../../tmp/ai-battle-arena/` | 运行时产物（录制、日志、报告、点火脚本；tmp 不入库） |

## 1. 起对局

```bash
cd server && GOCACHE=/tmp/gw-go-cache GOTOOLCHAIN=local \
  /home/firesuiry/sdk/go1.25.0/bin/go build -o /tmp/sw-server ./cmd/server

cd ../tmp/ai-battle-arena && rm -rf data battle.jsonl && mkdir -p logs
/tmp/sw-server \
  -config ../../develop_tools/ai-battle-arena/config-legion.yaml \
  -map-config ../../develop_tools/ai-battle-arena/map-legion.yaml
```

军团版一键开局（重启服务端 → 起录制器 → 给双方 12 条产线排满第一轮队列 + 把集结点设到中场）：

```bash
bash tmp/ai-battle-arena/start_legion_match.sh   # 脚本在 tmp（不入库），照上面命令可手搓
python3 tmp/ai-battle-arena/ignite_legion.py http://127.0.0.1:19480 27 27 37 37
```

镜头经验（军团版）：`record_broadcast.mjs --face-size 64`；单位按 6 格半径聚簇取最大簇，
`H = max(1.45·spanY, 0.675·spanX, 9)` 格、clamp 9~24 格，`altitude = H × tileScale / (2·tan(21.5°))`；
无簇/兵未出厂时拍军工城（整城 / 兵营排 / 工厂排轮换），非交战期每 20~25s 插 6.5~8s 巡礼。

服务端在 `:19480`，战况录制写到当前目录的 `battle.jsonl`（每 10 tick 一行状态采样，
把 `battle_record_interval_ticks` 调小可让视频更平滑）。玩家：`p1/key_player_1`、`p2/key_player_2`。

## 2. 两个指挥官

每个代理一份 `tmp/ai-battle-arena/commander-guide.md`（命令、规则、每回合流程、日志格式）。
用两个独立的 Agent 会话分别扮演 p1 / p2，各自：

```bash
SW_SERVER=http://127.0.0.1:19480 SW_PLAYER=p1 SW_KEY=key_player_1 scripts/sw briefing
```

每回合把判断写进 `tmp/ai-battle-arena/logs/p1.jsonl`（`{"tick","speaker","text"}`），
解说视频会把它们当「指挥官语录」用。对局结束（一方 HQ 被拆）后停手，录制文件即素材。

## 3. 出视频（实拍转播版）

对局同时用 `record_broadcast.mjs` 录两个玩家视角：

```bash
# 另开 web dev server（必须 dev 构建才有 window.__planetThree；preview 没有代理）
cd client-web && VITE_SW_PROXY_TARGET=http://127.0.0.1:19480 npx vite --port 19481
# 录制（对局开始时启动，victory 后自动停）
cd .. && node develop_tools/ai-battle-arena/record_broadcast.mjs \
  --server http://127.0.0.1:19480 --web http://127.0.0.1:19481 \
  --record tmp/ai-battle-arena/battle.jsonl --out tmp/ai-battle-arena/footage
```

然后按 `tmp/ai-battle-arena/broadcast-plan.md`：主代理写 `broadcast.json`（shots/introStills）与
`narration-broadcast.json`，跑 `docs/remotion/finalize_broadcast_video.sh` 出
`docs/remotion/out/ai-battle-live.mp4`。镜头经验：低俯仰（tilt≈0.08）、高度 9–14、
锁定单体跟拍（集群形心容易拍到空地）。

## 4. 出视频（旧：数据沙盘版）

```bash
# 1) 录制 → battle.json（事件/曲线/时间压缩 pacing/quotes）
python3 docs/remotion/scripts/extract_battle.py \
  tmp/ai-battle-arena/match-001.jsonl -o docs/remotion/src/data/battle.json

# 2) 解说文案 → 离线 TTS → commentary.json
python3 docs/remotion/scripts/build_commentary.py \
  tmp/ai-battle-arena/narration.json --force

# 3) 渲染
cd docs/remotion && npm run render:war
# 输出 out/ai-battle-cast.mp4
```

`narration.json` 的段落定位：`tick`（按 pacing 映射到正片）、`at_sec`（绝对视频秒）、
`outro_offset`（主段结束 + N 秒）。TTS 用离线 piper 中文模型，不依赖外网。

## 4. 画面约定

- 蓝方 p1「铁壁」`#77f2ff`，红方 p2「猎手」`#ff8c6a`；选手信息在
  `docs/remotion/src/data/commanders.json`。
- 主段 170 秒目标长度，按交战密度做动态时间压缩（安静段快、交火段慢）。
- 地图只画玩家实体包围盒，不画黑雾。

## 5. 已知限制

- 录制的状态采样间隔由 `battle_record_interval_ticks` 决定；本局（match-001）是 10 tick
  （3 tick/s 下约 3.3 秒一帧），画面靠相邻帧插值补间，交火瞬间会略显跳跃。
- 黑雾是第三方噪音，本预设已把威胁增速压到 0.1，仍可能出现少量巢穴。
- 没有科技解锁的高斯炮塔（开局科技表里没有 `weapon_system`），双方都只能靠单位和 HQ 硬抗。

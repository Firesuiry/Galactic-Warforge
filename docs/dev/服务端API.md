# 服务端 API

服务端对外 HTTP / SSE 契约。字段以 `server/internal/gateway` 与 `server/internal/query` 实现为准；改动 API 行为后须同步本文（命令一览由脚本生成，见 [命令一览](#命令一览)）。

## 1. 基础信息

- Base URL：`http://<host>:<port>`（本地默认端口见 [本地环境与测试](本地环境与测试.md)）
- 认证：`Authorization: Bearer <player_key>`；除 `/health`、`/metrics` 外全部接口需要认证。默认玩家 `p1 / key_player_1`、`p2 / key_player_2`。
- 响应：JSON（SSE 除外）；当请求携带 `Accept-Encoding: gzip` 时自动返回 `Content-Encoding: gzip` 与 `Vary: Accept-Encoding`（`/events/stream` SSE 响应不压缩）。
- 错误格式：

```json
{ "error": "message", "code": 400 }
```

| HTTP | 含义 |
| --- | --- |
| 400 | 请求体/参数非法 |
| 401 | 缺少或无效的 Bearer key（热重置后旧 key 也返回 401） |
| 403 | 越权：`issuer_id` 与鉴权玩家不一致；`/save` `/rollback` `/games/new` `/checkpoints` 写接口非 `role=admin` |
| 404 | 实体不存在或对当前玩家不可见 |
| 500 | 存档写盘失败等内部错误 |

### 行星坐标

行星统一为立方体球面六面网格。各查询返回 `surface: {topology: "cube_sphere", face_size: N}`；`map_width = 3N`、`map_height = 2N` 只是存储图集尺寸，x/y 不具有平面邻接语义，距离和方向一律按球面邻接计算（可跨面）。配置只用 `planet.face_size`，旧平面存档拒绝加载。面序与坐标协议见 [3D与画质](../guide/3D与画质.md)。

**细分网格（2026-10-12 起）**：`Position` 的单位从"格"细化为 cell（1 旧格 = 3×3 cell），坐标系不变、仍是一套整数。世界尺度不变，因此地图 `face_size` 与出生点/资源坐标、`units.yaml` 与建筑/战斗数据里的**距离类数值整体 ×3**（`move_speed`、攻击/视野/建造/补给/配送半径、电网覆盖与连接距离、炮塔射程、黑雾与 bot 的各类半径和基地布局偏移）；时间类数值（tick、冷却、生产时长）不变，传送带 `throughput`（件/tick）也不变（视觉上物料按 cell 走，世界速度自然变成原来的 1/3）。旧存档/存档点因坐标语义改变**直接拒绝加载**（存档 `format_version` 1 → 2；随后快照改为只存地形游程与资源差异，`format_version` 2 → 3；第 21 轮机甲档案改为 `mechas` map，`format_version` 3 → 4、检查点 manifest `format_version` 1 → 2），不提供兼容层。

**快照体积（2026-10-12 起）**：网格边长 ×3 后世界状态整体 ×9，整幅地形（遭遇战 49.8 万 cell）与全部资源节点（3.4 万个）的静态字段一度被整表写进快照，tick 0 就有 57MB，自动存档/存档点/读档全被拖垮。现在凡「可由地图配置 + seed 确定性重建」的数据都不进快照：地形只存非 buildable 格的行内游程（实测 2597 条 / 77KB），资源只存与基线的差异（`remaining`/`current_yield`/`depleted`，tick 0 约 14 个节点）。tick 0 快照 132KB、读档后再存 149KB，均在 2MB 软上限内（`snapshot_max_bytes` 未调整）。读档时基线由 `mapgen` 重建的地图模型挂回。

## 2. 启动、存档与场景

### 游戏目录

- `server.data_dir` 是单局工作目录，固定包含 `meta.json` 与 `save.json`。
  - 目录不存在或为空：按本次 `-config` 与 `-map-config` 新建一局，对外服务前先写出首个存档。
  - 两个文件都合法：续档；存档内的 `battlefield`、`players`、`map_config` 优先于外部配置。
  - 只有其一或目录非空但不完整：拒绝启动。
- 续档时仍可被外部覆盖的纯运行参数：`server.port`、`event_history_limit`、`snapshot_max_events`、`alert_history_limit`、`auto_save_interval_seconds`、`tick_rate_override`。
- `scenario_bootstrap.planets[].buildings[]` 的 `x`/`y` 在**加载期**校验是否落在该行星的立方体球面网格内（`mapgen` 生成的 `3×face_size` × `2×face_size` 图集，跨面邻接不影响越界判定）。越界直接拒绝启动（`load runtime: scenario_bootstrap.planets[0].buildings[1] (tesla_tower at 126,132) out of planet-1-1 cube-sphere bounds 144x96`），不 panic、不静默夹紧；错误里的下标就是配置文件里的数组位置。`/games/new` 的热重置与 `checkpointbuild` 的 `cp-root` 重建同样先校验，失败按 `ErrInvalidNewGame` 回执。校验只看配置与地图模型，所以换地图（比如把战争场景套到 N=48 的极区夹具上）时第一时间报错。
- `server.game_data_dir`（可选）：游戏数据目录，放整套 `items/recipes/techs/buildings/units/combat/war.yaml`，非空时替换内置 `server/data/`；启动时做完整引用校验，失败即拒绝启动并列出全部错误。格式见 [数据配置文件](数据配置文件.md)。与 `data_dir`（存档）是两回事。
- 自动保存默认每 60 秒覆盖 `save.json`，`auto_save_interval_seconds = 0` 关闭；只有一个存档槽，手动保存同样覆盖。
- `server.tick_rate_override`（可选，默认 0）：进程级 tick 速率覆盖。0 = 不覆盖，沿用新局或存档里固化的 `battlefield.max_tick_rate`；非 0 时取 1..1000（校验同 `max_tick_rate`），新开局、启动恢复、热加载存档点后的实际 tick 速率以及 `GET /games/current` 的 `max_tick_rate` 都用它。tick 速率是运行参数，覆盖值不写进 `meta.json`，同一个存档点可以用不同速率读档（试玩用 3 慢跑、构建段用 100 快进，见 [存档点回归测试](../guide/存档点回归测试.md) 第 7 节）。
- `save.json` 为 gzip 压缩（按魔数识别，明文旧档可读）。持久化内容包括世界快照、`space` runtime（太阳帆按 `player + system` 分桶）、`winner` / `victory_reason` / `victory_rule` / `victory_tech_id`、结算报告等；不持久化 RNG 状态，续档后随机事件不保证与不停服一致。

### 普通新局（`config-dev.yaml` + `map.yaml`）

```bash
cd server && go run ./cmd/server -config config-dev.yaml -map-config map.yaml
```

- `battlefield.victory_rule`：`elimination` / `mission_complete` / `hybrid` / `sandbox`（永不判胜）；仓库内 `config*.yaml` 默认 `hybrid`（科研胜利与消灭胜同时有效）。
- `battlefield.enemy_difficulty`：`off|easy|normal|hard`（默认 normal，off 为和平模式）。
- 每名玩家只预完成 `dyson_sphere_program`，它直接解锁 `matrix_lab`、`wind_turbine`、`mining_machine`、`arc_smelter`、`tesla_tower`、`conveyor_belt_mk1`、`sorter_mk1`、`assembling_machine_mk1`。
- 启动包：`bootstrap.items`（`gear 32 / circuit_board 15 / iron_ingot 96 / magnetic_coil 22 / stone_brick 3`，直接进背包、绕过背包上限），不送矩阵。第 16 轮起没有 `minerals`/`energy` 启动量：建造只扣背包物品。第一门 `electromagnetism`（10 电磁矩阵）须自产：铁→磁铁→磁线圈，铜→电路板，磁线圈 + 电路板→`electromagnetic_matrix`（配方无需研究，`assembling_machine_mk1` / `matrix_lab` / `self_evolution_lab` 可产）。
- `battlefield_analysis_base` 不发电，先补 `wind_turbine` 否则研究站无电。
- 出生点：每个基地 `spawnMineDistance`（默认 `operate_range-2`，config-dev 为 16）内保证有 `iron_ore` 与 `copper_ore` 有限矿脉（缺失则注入 `Total=2000 / BaseYield=8`）；出生点半径 24 cell 平整为可建地形。基地 HQ 是 5×5 占地，落位用 `FindFootprintOrigin` 找整块可落的原点。
- starter 闭环示例：`build 3 2 wind_turbine` → `build 4 2 tesla_tower` → `build 5 1 mining_machine`；矩阵投产后 `build 2 3 matrix_lab` → `transfer <lab> electromagnetic_matrix 10` → `start_research electromagnetism`。

### 遭遇战预设（`config-skirmish.yaml` + `map-skirmish.yaml`）

```bash
cd server && go run ./cmd/server -config config-skirmish.yaml -map-config map-skirmish.yaml
```

- p1 人类、p2 bot（**easy**）、黑雾 `enemy_difficulty: easy`；`pace_research 2` / `pace_build 2` / `pace_output 2` / `time_limit_ticks 180000` / `threat_growth_scale 1.5`。
  - `pace_research` 只放大研究消耗（目录基准 × 倍率，四舍五入、下限 1），不改 `server/data/techs.yaml` 的目录数字；`GET /catalog` 的 `techs[].cost` 与 `current_research.required_cost` / `total_cost` 都按同一规则缩放，UI 与结算永远一致。
  - 取值依据（`pace_research 2`）：1 台制造台产 1 个电磁矩阵 60 tick（无加速）；无物资包开局下玩家先手搓铺线，脚本节奏（`skirmish_from_zero_test.go`）下电磁学 = 20 个矩阵约 tick 40000 完成，真人走网页 UI 的试玩节奏约为脚本的 2 倍（第一座风机脚本 1413 / 试玩 2589），因此 `bot_first_attack_tick` 按试玩节奏设为 60000——首攻落在「玩家试玩节奏下已有兵营/步兵、武器系统还没起」的位置。回归测试 `TestSkirmishResearchPaceAllowsCoreTechs`。
- `battlefield.dark_fog_calm_ticks`（任何配置可用，默认 6000）：黑雾被激怒后多久恢复中立，见 5.4。
- `battlefield.bot_first_attack_tick`（任何配置可用，默认 0 = 不限）：bot 军团首次主动进攻的最早 tick；遭遇战设 60000（约 100 分钟），之前军团只守家。
- bot 波次冷却（`botTuning.waveCooldown`，代码内定：easy 12000 / normal 6000 / hard 2000 tick）：上一波军团编队出发后至少隔这么久才编下一波，否则散兵一攒够 `attackAt` 门槛就又是一波（试玩 1014 层 11：easy 首攻后每 300–600 tick 连推一波，玩家 8 个步兵被逐波耗光）。冷却锚点 `last_wave_tick` 存在 `PlayerState.Bot`（`model.BotRuntimeState`）上随存档持久化，读档后继续倒计时；旧存档没有该字段 = 零值 = 没发过波，不受限。同轮：军团平均弹药不低、但**任何一名**作战单位弹尽（弹药比 < `resupplyBelowAmmo`）时整队回补给站/基地，不再原地僵持（`botLegionStats` 的 `minAmmo`）。回归测试 `bot_wave_cooldown_test.go`。
- **开局物资包（第 16 轮起为实物，2026-10-15）**：`players[].bootstrap.items` = `gear 32 / circuit_board 15 / iron_ingot 96 / magnetic_coil 22 / stone_brick 3`，够「3 风机 + 2 矿机 + 1 熔炉 + 3 电塔 + 20 传送带 + 4 分拣器」再加约 20% 余量（由 `server/data/buildings.yaml` 的 `build_cost.items` 累加得到）。物资直接进背包（绕过背包上限）。玩家与 bot 同一份，之后靠「手动采矿 → 手搓 → 熔炉产出 → 产线」续料（DSP 式）。
  - 回归测试：`TestSkirmishFromZeroOpeningByTick6000`（空背包开局链不变量：风机/电塔/矿机通电，快）、`TestSkirmishFromZeroChainIsWalkable`（开局链走到兵营/研究站无死锁）、`TestSkirmishFromZeroFullMatch`（两 seed 整局 75000 tick，记录里程碑/首攻/存活，`-short` 跳过；seed 子测试 `t.Parallel()`，2 seed 同时跑）、`TestSkirmishBotOpensAndAttacksInWindow`（bot 起基地、出兵、编军团，`bot_first_attack_tick` 之后首次进攻玩家）、`TestSkirmishDefenseProbe`（从零布防到 tick 75000 的存活探针，2 seed 并行）。整局回归 `TestSkirmishFullMatchRegression`（6 seed，90000 tick）同样按 seed 并行：每个 seed 自建 `GameCore`/`WorldState`，不共享任何可变状态（包级表只读、地图生成用局部 rng）。

### 官方中后期场景（`config-midgame.yaml` + `map-midgame.yaml`）

```bash
cd server && go run ./cmd/server -config config-midgame.yaml -map-config map-midgame.yaml
```

- `battlefield.initial_active_planet_id = planet-1-2`（新局默认焦点行星；续档不覆盖）。`map-midgame.yaml` 用 `overrides.planets.planet-1-2.kind = gas_giant` 强制气态行星。
- `players[].bootstrap`：`items` = `frame_material / deuterium_fuel_rod / quantum_chip / solar_sail` 各 16、`small_carrier_rocket` 4（第 16 轮起原 `minerals 5000` / `energy 3000` 折算成这批实物料）；`completed_techs` 覆盖物流、戴森组件、射线接收、垂直发射、`signal_tower`、`plasma_turret`、`gravity_matrix`、`planetary_shield`、`self_evolution`、`integrated_logistics`、`photon_mining`、`annihilation` 等（直接完成列表，不递归补前置）。
- 故意不预置 `dirac_inversion`、`antimatter_fuel_rod` 与 `prototype` / `precision_drone` / `corvette` / `destroyer`，用于验证 `photon` 模式门禁、人造恒星空燃料边界以及完整军工闭环。
- `scenario_bootstrap.planets[]` 在 `planet-1-2` 通过与正常建造同源的 `completeConstructionTask()` 落 `tesla_tower`、`wind_turbine`、`ray_receiver(power)`、`em_rail_ejector`、`vertical_launching_silo`；`scenario_bootstrap.systems[]` 在 `sys-1` 预置最小戴森层与太阳帆轨道。启动即可在 `planet-1-1` / `planet-1-2` 间切换。

### 官方战争场景（`config-war.yaml` + `map-war.yaml`）

```bash
cd server && go run ./cmd/server -config config-war.yaml -map-config map-war.yaml
```

- 焦点行星 `planet-1-1`；`p1` / `p2` 预置 `battlefield_analysis`、`prototype`、`precision_drone`、`corvette`、`destroyer` 及其依赖科技。
- `planet-1-1` 预置已通电的 `battlefield_analysis_base`（部署枢纽）、`recomposing_assembler`、行星/星际物流站，以及双方各一座装满子弹、炮弹、导弹的 `supply_station`。
- 不预建舰队、任务群或战区；单位仍须走 `blueprint_* → queue_military_production → industry.ready_payloads → deploy_squad | commission_fleet`。
- `map` 配置的 `spawn_points: [{x, y}]` 可钉住出生点（midgame / war 钉在 `(9,9)` 与 `(132,132)`，遭遇战钉在 `(54,144)` 与 `(231,144)`，都是 cell 坐标）；未配置时自动散布、距边缘至少 8 cell 并就近挪到矿脉旁。
  - 配了 `spawn_points` 的地图在生成末尾还会做一次**可玩性连通性保证**（`mapgen.ensurePlayableConnectivity`，试玩报告 1009 阻断 A）：出生点之间、出生点到争夺中心必须有地面通路（必要时沿最短路开一条尽量窄的走廊）；每个出生点地面路径 72 cell 内保证有铁/铜/煤/石四种开局原矿（缺则 15–24 cell 内补一小簇，簇大小取 `planet.resources.cluster_min`，既不铺满整簇也不放远到基地电塔供不上电）；小于 1800 cell 的孤立陆地会被抹掉资源并改为阻挡地形，避免单位走进去被困。通行判定与运行时一致（只有 `buildable` 地形可走，水/岩浆/blocked 均不可通行，跨面按球面邻接）。回归 `mapgen/connectivity_test.go`（100 个 seed，含 `pt1009-g2`）。

### 大银河预设（`config-galaxy.yaml` + `map-galaxy.yaml`）

```bash
cd server && go run ./cmd/server -config config-galaxy.yaml -map-config map-galaxy.yaml
```

- DSP 式多恒星多行星：8 个恒星系 × 4 颗行星（共 32 颗，`face_size` 144、`resource_density` 9）；每个恒星系第 2–4 颗行星按轨道越过雪线掷骰，可能生成气态巨行星 / 冰封行星（系统页行星卡片会标 `气态巨行星` / `ice`）。
- `battlefield.load_all_planets: true`（缺省 false）：新局把整片银河的行星全部装进运行时。默认只装出生星 + 场景预置星；打开后任意行星都能直接 `dispatch_mecha` 投送机甲、`switch_active_planet` 切焦点、两端建星际物流站互运，不需要等运行时动态加载。
- `battlefield.discover_all: true`（缺省 false）：新局把整片银河登记进玩家星图（星系 / 恒星系 / 行星全登记）。浏览器端目前没有扫描入口（`scan_*` 只在 CLI），所以大银河预设给「已知银河」；关掉则按默认口径只登记已加载行星，其余要靠 `scan_galaxy` / `scan_system` / `scan_planet` 逐层发现。
- 沙盒参数：`victory_rule: sandbox`、`enemy_difficulty: off`（32 颗行星同时结算时不引入黑雾战斗负载）；单玩家 `p1 role=admin`（保留 `/save`、`/checkpoints`、`/games/new`）。
- 开局仍然只在 `planet-1-1` 建基站、造机甲、发开局物资；其它 31 颗行星是空的，靠投送机甲过去才站得住脚（第 22 轮契约不变）。地图与地形在 `mapgen` 里本来就为全部行星生成，`load_all_planets` 只是多建 32 份可结算的 `WorldState`。
- 性能（本机实测，8×4、face 144、无黑雾）：启动即写出首档（`save.json` 约 0.2 MB，快照只存相对地图基线的差异）；10 tick/s 稳定，`/metrics` 的 `tick_p95_ms ≈ 6`；常驻内存约 0.75 GB（32 份世界网格 + 资源节点）。默认 `map.yaml` 的 `face_size 816` 不适合配多行星。
- 新档 / 热重置同样生效：`POST /games/new` 用启动时的 `-map-config` 重新生成整片银河，`tick` 归零、出生星重新建据点。
- `scripts/start-local-playtest.sh` 默认已切到大银河预设（数据目录 `.run/local-playtest/server-data-galaxy`）；换回普通新局：`SERVER_CONFIG_TEMPLATE=server/config-dev.yaml MAP_CONFIG=map.yaml SERVER_DATA_DIR=.run/local-playtest/server-data bash scripts/start-local-playtest.sh start`。

## 3. 命令提交 `POST /commands`

请求：

```json
{
  "request_id": "uuid",
  "issuer_type": "player",
  "issuer_id": "p1",
  "commands": [
    {
      "type": "build",
      "target": { "layer": "planet", "planet_id": "planet-1-1", "position": { "x": 10, "y": 12 } },
      "payload": { "building_type": "mining_machine" }
    }
  ]
}
```

- `request_id`、`issuer_type`、`issuer_id`、非空 `commands` 必填。
- 发令者（issuer）规则：
  - `player`：`issuer_id` 必须等于鉴权玩家，否则 403；GUI 与未设代理名的 CLI 用这一种。
  - `agent`：`issuer_id` 须匹配 `^[A-Za-z0-9_.:-]{1,64}$` 且不得等于本玩家 ID，否则 400；子代理 CLI、agent-gateway 智能体用这一种。
  - `bot`：仅服务端内部使用，HTTP 传入一律 400；其它类型 → 400 `issuer_type must be player or agent`。
  - 服务端内部调用（测试、脚本化开局、checkpointbuild）`IssuerID` 为空时按玩家 ID 处理。
- `command_result` 事件的 payload 带 `issuer_type`、`issuer_id`；审计同样记录，`GET /audit?issuer_id=` 可过滤。
- **不再有限流**：`POST /commands` 每秒可提交任意条数（旧的每玩家令牌桶已删除）。
- `target` 可含 `layer`（`galaxy|system|planet`）、`galaxy_id`、`system_id`、`planet_id`、`entity_id`、`entity_ids`、`position {x, y, z?}`；各命令所需字段见 [命令一览](#命令一览)，机器可读版本见 `GET /catalog/commands`。
- 权限：按玩家 `permissions`（`*` 为全部）逐条校验，无权限直接拒绝。

响应（`202`）：

```json
{
  "request_id": "uuid",
  "accepted": true,
  "enqueue_tick": 120,
  "results": [{ "command_index": 0, "status": "accepted", "code": "OK", "message": "已受理，下一 tick 执行" }]
}
```

- `accepted=true` 只表示通过网关预校验并入队到 `enqueue_tick`，**不是最终成功**。最终结果以 SSE `command_result` 为准，用 `payload.request_id + command_index` 对账；重连后可用 `GET /events/snapshot?event_types=command_result` 补账。
- 任一命令预校验失败：仍为 `202`，但 `accepted=false`，整批不入队。
- 重复 `request_id`：`200`，`accepted=false` + `DUPLICATE`，不会再次入队。
- `build` 的 `command_result(OK)` 通常只表示施工任务已创建/排队，建筑落地看 `entity_created`，停机原因看 `building_state_changed`。

### 结构化预校验 `results[].issues[]`

网关用与 `/catalog/commands` 同源的注册表（`model.ValidateCommandStructure`）做字段级校验：

- `code`：`missing_field` / `invalid_value` / `unknown_command` / `unauthorized` / `duplicate_request`
- `field`：出错路径（如 `target.position`、`payload.building_type`）
- `message` / `expected`（合法取值提示）/ `actual`（可选）

运行期失败（tick 内 `command_result`）只给 `code` / `message`。

### 结果码

`OK`、`INVALID_TARGET`、`NOT_OWNER`、`NOT_OPERATOR`、`OUT_OF_RANGE`、`INSUFFICIENT_RESOURCE`、`INSUFFICIENT_ENERGY`（机甲核心能量不足以支付行星间飞行）、`STORAGE_FULL`、`DUPLICATE`、`VALIDATION_FAILED`、`ENTITY_NOT_FOUND`、`POSITION_OCCUPIED`、`INVALID_ELEVATION`、`UNAUTHORIZED`、`EXECUTOR_UNAVAILABLE`、`EXECUTOR_BUSY`、`GAME_FINISHED`。

`STORAGE_FULL`（`transfer_item` 的 `to_building`）：目标建筑当前**一个都装不下**——主库存满、输入缓冲满（按 `storage.buffer_capacity` 与 `priority` 拆分后的输入份额）、产出预留线、物流站物品缓存满，或**物品槽位已满**（建筑只接受 N 种物品）都归这一类。多数情况是暂时状态（腾出空间或等建筑消耗后可原样重试）；储物仓/补给站这类不消耗物品的建筑槽位满了要手动取出一种物品，不会自行恢复。与参数错误的 `VALIDATION_FAILED` 区分。

`NOT_OPERATOR`：`move` / `attack` / `unit_order` 选中了别的发令者绑定的机甲——该单位逐个跳过，其余单位照常执行（命令仍为 `executed`，message 写明跳过了几台）。空闲机甲谁都能动。

`EXECUTOR_UNAVAILABLE`：需要机甲的命令找不到可用的发令者机甲，message 分三种——未绑定（「<issuer> 还没有绑定机甲：先用 assign_mecha 接管一台（mecha list 查看）」）、不在本星球（「你的机甲 <id> 在 <planet>，不在本星球」）、阵亡（「机甲 <id> 已阵亡，tick <n> 复活」）。

`INVALID_ELEVATION`：`build` 的 `elevation` 参数不合法（第 19 轮契约 §3.2）——非传送带给 >0（「只有传送带可以架高」）、越界（「高度只能 0–4 层」）、高架带没给明确方向（「高架传送带必须有明确的输出方向（不能是 auto）」）。`POSITION_OCCUPIED`：同格同层已有带子/施工任务，或高架带下面压着非低矮物流建筑，或地面建筑占地内有高架带；提示会写明层号与占用者。

`GAME_FINISHED`：胜利宣判后对局进入 `finished`，所有常规游戏命令在网关阶段以 `accepted=false` + 该码拒绝，已入队的存量命令执行时也以该码拒绝；管理面（`/save`、`/rollback`、`/games/*`）与查询不受限。

### 行星路由

所有已加载行星每 tick 都完整结算（建造/生产/战斗/黑雾/物流/军工），每名玩家有独立的焦点行星（`players[pid].focus_planet_id`，由 `switch_active_planet` 设置）。行星层命令按以下优先级决定在哪颗行星结算：

1. `target.planet_id` 显式指定（未加载时 `INVALID_TARGET`，message `planet runtime <id> not loaded`）；
2. 命令引用的实体（`target.entity_id(s)`、`payload.building_id`、`payload.task_id` 等）所在行星；
3. **发令者绑定机甲所在行星**；
4. 玩家焦点行星；
5. 全局默认行星 `active_planet_id`（仅冷启动兜底）。

- `build` 无可引用实体，按 `target.planet_id` → 发令者机甲所在行星 → 焦点行星 选落点。
- 不同行星的实体 ID 可能撞号，此时优先命中焦点行星；指挥另一颗行星上的同号实体须显式给 `target.planet_id`（CLI 用 `--planet`）。
- 太空层/玩家级命令（`fleet_*`、`task_force_*`、`theater_*`、`blockade_planet`、`blueprint_*`、戴森系列、研究、扫描）中的 `planet_id` 是作战参数，不参与路由。
- `deploy_squad` 的 `payload.planet_id` 是落点，路由仍由 `payload.building_id` 决定。

## 4. 命令一览

<!-- BEGIN GENERATED COMMANDS -->
<!-- 由 scripts/gen_command_docs.py 生成，勿手改；数据源 GET /catalog/commands 与 shared-client 命令目录 -->

共 66 条公开命令。target 列为 `target` 必填字段；载荷列为 `payload` 字段（可选字段带 `?`）。

| 命令 | 层级 | target 必填 | payload | CLI 动词 | 说明 |
|---|---|---|---|---|---|
| `assign_mecha` | planet | `entity_id` | `operator` | `mecha` | 列出本方机甲（含当前作业；Construction 列 active/pending 中 pending 才是排队/缺料）/ 把机甲绑给发令者（operator 缺省 = 自己；--release 解绑；一个发令者可以绑多台）/ dispatch 把机甲投送到另一颗行星 |
| `attack` | planet | — | `target_entity_id` | `attack` | Attack target entity |
| `blockade_planet` | planet | — | `task_force_id`, `planet_id` | `blockade_planet` | Issue a blockade intent against one planet |
| `blueprint_create` | planet | — | `blueprint_id`, `domain`, `name?`, `base_frame_id?`, `base_hull_id?` | `blueprint_create` | Create a draft warfare blueprint |
| `blueprint_finalize` | planet | — | `blueprint_id`, `target_state?` | `blueprint_finalize` | Advance a warfare blueprint to the next or chosen lifecycle state |
| `blueprint_set_component` | planet | — | `blueprint_id`, `slot_id`, `component_id` | `blueprint_set_component` | Set one component on a draft or validated warfare blueprint |
| `blueprint_validate` | planet | — | `blueprint_id` | `blueprint_validate` | Validate a warfare blueprint and receive structured legality issues |
| `blueprint_variant` | planet | — | `parent_blueprint_id`, `blueprint_id`, `allowed_slot_ids`, `name?` | `blueprint_variant` | Create a controlled variant from a preset or player blueprint |
| `build` | planet | `position` | `building_type`, `recipe_id?`, `direction?`, `rotation?`, `auto_approach?`, `elevation?` | `build` | Build any server-side buildable structure。x,y 是**占地左上角**（不是中心）：占地大小查 catalog.buildings[].footprint，rotation 90/270 时宽高互换；传送带可用 --elevation 架高（0-4，缺省 0） |
| `build_dyson_frame` | system | — | `system_id`, `layer_index`, `node_a_id`, `node_b_id` | `build_dyson_frame` | Build a Dyson sphere frame |
| `build_dyson_node` | system | — | `system_id`, `layer_index`, `latitude`, `longitude`, `orbit_radius?` | `build_dyson_node` | Build a Dyson sphere node |
| `build_dyson_shell` | system | — | `system_id`, `layer_index`, `latitude_min`, `latitude_max`, `coverage` | `build_dyson_shell` | Build a Dyson sphere shell |
| `cancel_construction` | planet | — | `task_id` | `cancel_construction` | Cancel queued or running construction task |
| `cancel_mecha_job` | planet | — | — | `cancel_mecha_job` | 取消我的机甲的作业并返还未完成批次原料 |
| `cancel_research` | planet | — | `tech_id` | `cancel_research` | Cancel a technology in progress or queue |
| `commission_fleet` | system | — | `building_id`, `blueprint_id`, `count`, `system_id`, `fleet_id?` | `commission_fleet` | Consume a fleet payload from a hub and create or reinforce a fleet |
| `configure_distributor` | planet | `entity_id` | `item_id`, `mode`, `local_storage`, `player_delivery_enabled?`, `player_collection_enabled?` | `configure_distributor` | 配置仓库配送器；省略开关保留原值 |
| `configure_logistics_slot` | planet | `entity_id` | `scope`, `item_id`, `mode`, `local_storage`, `remove?` | `configure_logistics_slot` | 配置物流物品槽；remove移除无库存、无端口或在途引用的空槽 |
| `configure_logistics_station` | planet | `entity_id` | `input_priority?`, `output_priority?`, `drone_capacity?`, `interstellar?`, `belt_ports?` | `configure_logistics_station` | Configure logistics station capacity, priority and interstellar switches |
| `configure_mecha_logistics` | planet | — | `requests` | `configure_mecha_logistics` | 替换本发令者机甲（我的机甲）的配送请求，最多 8 项，none 清空 |
| `configure_sorter` | planet | `entity_id` | `filter_mode?`, `filter_items?` | `configure_sorter` | 配置分拣器物品过滤（方向由建造朝向决定） |
| `configure_splitter` | planet | `entity_id` | `input_directions`, `output_directions`, `input_priority?`, `output_priority?`, `output_filters?` | `configure_splitter` | 完整替换分流器端口、优先级和物品过滤；省略可选项即清除 |
| `configure_traffic_monitor` | planet | `entity_id` | `target_belt_id`, `window_ticks`, `minimum_items_per_tick`, `alerts_enabled` | `configure_traffic_monitor` | 监测相邻皮带真实流出量；none 清绑定，配置重置采样 |
| `craft_item` | planet | — | `recipe_id`, `quantity` | `craft_item` | 用我的机甲背包原料进行个人制造，quantity为批数（按发令者机甲所在行星结算）；可用配方见 help craft_item（读 /catalog 的 handcraft_allowed） |
| `demolish` | planet | `entity_id` | — | `demolish` | Demolish building（按建筑所在行星结算） |
| `demolish_dyson` | system | — | `system_id`, `component_type`, `component_id` | `demolish_dyson` | Demolish a Dyson sphere component |
| `deploy_squad` | planet | — | `member_ids?`, `name?`, `building_id?`, `blueprint_id?`, `count?`, `planet_id?` | `deploy_squad` | Consume a squad payload from a hub and create a combat squad |
| `dispatch_mecha` | planet | `planet_id` | — | `dispatch_mecha` | 让发令者的一台机甲自动飞往目标行星（有飞行时间与核心能量消耗）；一个发令者绑了多台机甲时必须点名 mecha_id |
| `dissolve_squad` | planet | — | `squad_id` | `dissolve_squad` | 解散军团，单位保留当前指令 |
| `fleet_assign` | system | — | `fleet_id`, `formation` | `fleet_assign` | Change a fleet formation |
| `fleet_attack` | system | — | `fleet_id`, `planet_id`, `target_id` | `fleet_attack` | Order a fleet to attack a target in the same system |
| `fleet_disband` | system | — | `fleet_id` | `fleet_disband` | Disband a fleet and remove it from runtime |
| `fleet_move` | system | — | `fleet_id`, `target_system_id` | `fleet_move` | Order a fleet to transit to a connected star system |
| `form_squad` | planet | — | `entity_ids`, `name?` | `form_squad` | 选中单位编成军团（可含补给车） |
| `install_logistics_bot` | planet | `entity_id` | `quantity`, `source?` | `install_logistics_bot` | 消耗背包或绑定仓库的机器人安装至配送器 |
| `install_logistics_vehicle` | planet | `entity_id` | `item_id`, `quantity`, `source?` | `install_logistics_vehicle` | 消耗背包或站内成品安装运输器，受站点槽位上限限制 |
| `launch_rocket` | planet | — | `building_id`, `system_id`, `layer_index?`, `count?` | `launch_rocket` | Launch loaded rockets from a Vertical Launching Silo into a Dyson layer |
| `launch_solar_sail` | planet | — | `building_id`, `count?`, `orbit_radius?`, `inclination?` | `launch_solar_sail` | Launch loaded solar sails from an EM Rail Ejector |
| `mine_resource` | planet | — | `resource_id`, `quantity` | `mine_resource` | 用我的机甲手动采集固体资源到机甲背包（按发令者机甲所在行星结算）。resource_id 取自 scene 的 resources[].id（资源节点 id，如 r-12），不是物品 id；矿点须在机甲 6 格内 |
| `move` | planet | `position` | — | `move` | Move entity to position |
| `produce` | planet | `entity_id` | `unit_type` | `produce` | Produce a server-public world unit（按建筑所在行星结算） |
| `queue_military_production` | planet | — | `building_id`, `deployment_hub_id`, `blueprint_id`, `count` | `queue_military_production` | Queue military production and deliver ready payloads into a deployment hub |
| `refit_unit` | planet | — | `building_id`, `unit_id`, `target_blueprint_id` | `refit_unit` | Send a squad or fleet into authoritative refit |
| `refuel_mecha` | planet | — | `item_id`, `count?` | `refuel_mecha` | 给我的机甲补能：烧最多 count 块燃料（缺省 1）直到核心充满 |
| `restore_construction` | planet | — | `task_id` | `restore_construction` | Restore a cancelled construction task |
| `scan_galaxy` | galaxy | `galaxy_id` | — | `scan_galaxy` | 登记星系到星图（不改地表迷雾） |
| `scan_planet` | planet | `planet_id` | — | `scan_planet` | 登记星球到星图（不改地表迷雾） |
| `scan_system` | system | `system_id` | — | `scan_system` | 登记恒星系到星图（不改地表迷雾） |
| `set_energy_exchanger_mode` | planet | — | `building_id`, `mode` | `set_energy_exchanger_mode` | 切换蓄电器能量枢纽模式：charge 电网盈余充蓄电池，discharge 放电回电网，standby 不转换 |
| `set_rally_point` | planet | `entity_id`, `position` | — | `set_rally_point` | 设置出厂单位集结点 |
| `set_ray_receiver_mode` | planet | — | `building_id`, `mode` | `set_ray_receiver_mode` | Switch ray receiver mode（按建筑所在行星结算） |
| `set_recipe` | planet | `entity_id` | `recipe_id?` | `set_recipe` | 原地切换生产建筑/研究站配方；省略 recipe_id 时研究站回研究模式、生产建筑转空闲，切换后进度清零、库存保留 |
| `squad_order` | planet | — | `squad_id`, `order` | `squad_order` | 军团指令；resupply 自动前往最近补给站 |
| `start_research` | planet | — | `tech_id` | `start_research` | Start researching a technology |
| `switch_active_planet` | planet | — | `planet_id` | `switch_active_planet` | 切换自己的视图焦点/默认落点行星（不影响其他玩家；所有已加载行星始终结算） |
| `task_force_assign` | system | — | `task_force_id`, `member_kind`, `member_ids` | `task_force_assign` | Assign one or more squads or fleets into a task force |
| `task_force_create` | planet | — | `task_force_id`, `name?`, `stance?` | `task_force_create` | Create a task force shell for squads and fleets |
| `task_force_deploy` | system | — | `task_force_id`, `theater_id?`, `system_id?`, `planet_id?`, `position?`, `frontline_id?`, `ground_order?`, `support_mode?` | `task_force_deploy` | Set task force deployment intent, frontline order and orbital support mode |
| `task_force_set_stance` | planet | — | `task_force_id`, `stance` | `task_force_set_stance` | Change task force doctrine and engagement posture |
| `theater_create` | planet | — | `theater_id`, `name?` | `theater_create` | Create a theater container for war zoning and objectives |
| `theater_define_zone` | system | — | `theater_id`, `zone_type`, `system_id?`, `planet_id?`, `position?`, `radius?` | `theater_define_zone` | Define or update one theater zone |
| `theater_set_objective` | system | — | `theater_id`, `objective_type`, `system_id?`, `planet_id?`, `entity_id?`, `description?` | `theater_set_objective` | Set a theater objective anchor and description |
| `transfer_item` | planet | — | `building_id`, `item_id`, `quantity`, `direction?` | `transfer` | 装料：默认把机甲背包物品装进建筑本地存储；加 --take 从建筑取进背包（受背包容量限制，按建筑所在行星结算） |
| `uninstall_logistics_bot` | planet | `entity_id` | `quantity` | `uninstall_logistics_bot` | 回收空载停靠的配送机器人至背包 |
| `unit_order` | planet | — | `order`, `target_entity_id?`, `from_building_id?`, `to_building_id?`, `item_id?` | `order` | R5 部队指令：攻击移动/巡逻/守卫/坚守/跟随/撤退/停止（支持逗号分隔批量；--planet 跨行星同 ID 消歧） |
| `upgrade` | planet | `entity_id` | — | `upgrade` | Upgrade building（按建筑所在行星结算） |

**附加约束**（来自目录 `constraints`）：

- `assign_mecha`：target.entity_id = 机甲单位 ID；payload.operator 必填（"" = 解绑）。同玩家的任何发令者都能改绑本方机甲。一个发令者可以绑多台机甲：绑定不会解绑同一 operator 的其它机甲（第 22 轮起取消抢占语义）。
- `attack`：指定攻击目标：单位追击至射程内按冷却开火，不再一次性结算。 F4 行星路由：按施令单位所在行星结算；跨行星同 ID 时用 target.planet_id 消歧。
- `blueprint_create`：exactly one of base_frame_id or base_hull_id
- `build`：F4 行星路由：target.planet_id 选择落点行星；缺省落在玩家焦点行星（switch_active_planet 设定）。 elevation 只对 conveyor_belt_mk1/2/3 有效（0–4，缺省 0 = 地面）；高架带必须有明确 direction（不能 auto），地面占用只能是空地或低矮物流建筑。
- `cancel_mecha_job`：取消发令者绑定机甲的当前作业，未完成部分的原料退回它的背包。
- `configure_sorter`：只配置过滤（全量替换，省略即 allow + 空清单）；分拣器方向由建造朝向决定（背面取货、正面放货），传 input_directions / output_directions 一律拒绝（第 16 轮契约 §2）。
- `configure_traffic_monitor`：Full replacement; empty target_belt_id clears binding. Otherwise bind an adjacent owned Mk.I/II/III belt. Reconfiguration clears observations.
- `craft_item`：由发令者绑定的机甲手搓，原料从它的背包扣。
- `deploy_squad`：exactly one form: member_ids (group existing units) or building_id + blueprint_id [+ count, default 1] (spawn hub payloads as world units, then group them)
- `dispatch_mecha`：让发令者的一台机甲**自动飞往** target.planet_id 指定的已加载行星（第 28 轮起不再是瞬移）。target.planet_id 是目标星球，不是源星球。target.mecha_id 缺省时：发令者只有一台机甲就用它，有多台则必须点名（VALIDATION_FAILED）。
  - 飞行距离与星际物流同源：同恒星系按轨道 AU 差 `4 + round(|ΔAU|×6)`，跨恒星系按两星系在银河里的位置差 `20 + round(hypot(Δ)/30)`。
  - 飞行 tick = `10 + 距离×2`，核心能量消耗 = 距离（距离 4–70 → 20–150 tick、4–70 能量）；起飞时扣能，能量不足报 `INSUFFICIENT_ENERGY`。
  - 起飞即从源行星摘除单位，档案写入 `transit`（保存 HP/弹药/机甲状态与到达 tick，背包一直随档案）；**飞行期间任何机甲命令都被拒**：`EXECUTOR_UNAVAILABLE`「机甲 X 正在飞往 Y（剩余 N tick），到达前不能发命令」。
  - 到达 tick 在目标行星落地（本方基站旁 → 行星中心附近），按起飞时保存的 HP/能量/护盾/弹药重建；落点暂时被占满就下 tick 重试。
  - 飞行档案随存档持久化（读档继续倒计时）；淘汰判定把「飞行中的机甲」算作在场；`summary`/`agent-briefing` 的机甲卡片给 `transit{from_planet_id,to_planet_id,depart_tick,arrive_tick,ticks,distance,energy_cost}`。
- `form_squad`：entity_ids are 1-300 living owned military units (supply trucks may join); units already in a squad are rejected
- `mine_resource`：由发令者绑定的机甲执行；未绑定/不在本星球/阵亡返回 EXECUTOR_UNAVAILABLE。
- `move`：实时移动：命令只下达路径指令，单位每 tick 按移速沿路径推进；entity_ids 支持框选批量。 F4 行星路由：按目标单位所在行星结算；跨行星同 ID 时用 target.planet_id 消歧，缺省优先玩家焦点行星。
- `refit_unit`：改装费从发令者机甲背包扣；机甲须在本星球（不要求距离）。
- `refuel_mecha`：由发令者绑定的机甲给自己补能；payload.count 可选，缺省 1：最多烧几块燃料，烧到核心满为止；背包不足时烧掉现有的。
- `set_energy_exchanger_mode`：mode must be one of charge|discharge|standby; target building must be an owned energy_exchanger
- `set_recipe`：recipe_id omitted or empty switches a research lab back to research mode (or idles a production building); a non-empty recipe_id must be supported by the building type and unlocked by research. Production progress resets on switch; storage contents are kept.
- `switch_active_planet`：F4：只设置该玩家的视图焦点/默认落点行星（focus_planet_id），不再修改全局活动行星；所有已加载行星始终参与结算。目标行星必须已发现、已加载且有 foothold。
- `task_force_deploy`：at least one of system_id, planet_id, position, frontline_id, ground_order is expected at runtime
- `unit_order`：R5 指令集：attack_move/patrol/retreat 需 target.position；guard/follow 需 payload.target_entity_id；stop 用 order=stop。 haul（运输机器人专用）：需 payload.from_building_id + payload.to_building_id，可选 payload.item_id 锁定单一物品；两端须为己方同行星建筑，起点能取货、终点能收货，进入固定路线模式。 auto_haul（运输机器人专用，出厂默认模式）：无参数，切回全局自动搬运——每 10 tick 按本行星缺料建筑打分派单，无需求时原地待命。stop 进入待命（不清空自动模式的出厂默认，但会停止搬运）。 F4 行星路由：按施令单位所在行星结算；跨行星同 ID 时用 target.planet_id 消歧。
<!-- END GENERATED COMMANDS -->

## 5. 命令语义（表格之外的规则）

### 5.1 执行体与建造

- 执行体（机甲）是玩家的星球 `Unit`（`type=executor`），每个玩家可有多台。**需要机甲的命令一律由发令者（`issuer_id`）绑定的那台执行**，不再从 `target.entity_id` 取机甲：`build` / `upgrade` / `demolish` / `transfer_item` / `install_logistics_bot` / `uninstall_logistics_bot` / `install_logistics_vehicle`(source=player) / `mine_resource` / `craft_item` / `cancel_mecha_job` / `refuel_mecha` / `configure_mecha_logistics` / `queue_military_production` / `refit_unit`。
- 一个发令者可以绑多台机甲（第 22 轮），所以这些命令支持 `target.mecha_id` 点名执行；解析顺序：点名（必须本方机甲 → `ENTITY_NOT_FOUND`，必须绑给本发令者 → `NOT_OPERATOR`，必须在本星球 → `EXECUTOR_UNAVAILABLE`）→ 缺省取「本发令者绑定的、`planet_id` 等于当前世界行星的机甲里 unit ID 最小的那台」。一台都没有时：完全没有绑定 → `EXECUTOR_UNAVAILABLE`「<issuer> 还没有绑定机甲：先用 assign_mecha 接管一台（mecha list 查看）」；有绑定但都在别的星球 → `EXECUTOR_UNAVAILABLE`「你的机甲都在别的星球：<ids>（用 dispatch_mecha 投送，或 switch_active_planet 切焦点）」。阵亡仍是 `EXECUTOR_UNAVAILABLE`。
- **路由**：`target.mecha_id` 指定的机甲在某行星时，不带 `target.planet_id` 的命令路由到那台机甲的行星（在「显式 planet_id」之后、实体引用之前生效）。`dispatch_mecha` 例外——它的 `target.planet_id` 是投送目标。
- 开局只在出生星球（`battlefield.initial_active_planet_id`）建基站、造一台绑定的机甲并发放 bootstrap；其它已加载行星什么都不建，`scenario_bootstrap` 显式配置的建筑照旧注入。新行星一开始没有 foothold，`switch_active_planet` 会以 `VALIDATION_FAILED`「目标星球需先建立据点」拒绝，必须先把机甲 `dispatch_mecha` 投送过去（投送过去的机甲本身就算据点）。
- 距离：目标处于己方建造中心（带 `build_radius` 的建筑，目前为 `battlefield_analysis_base`，半径 72 cell）覆盖内即可远程操作；覆盖外要求该机甲在 `units.yaml executor.mecha.operate_range`（18 cell）内，超距 `OUT_OF_RANGE`「超出机甲作业范围：<distance> > <operate_range>」。`queue_military_production` / `refit_unit` 不要求距离，只要求机甲在本星球。
- 并发上限按机甲跨全部行星聚合（每台 `executor.mecha.concurrent_tasks` = 2）：`upgrade`/`demolish` 超限执行失败；`build` 超限进施工队列等待。区域并发建造上限 = 配置值 + `mass_construction` 等级。
- `assign_mecha`：`target.entity_id` = 机甲单位 ID，`payload.operator` 必填（`""` = 解绑；非空须匹配 `^[A-Za-z0-9_.:-]{1,64}$`，可以是本玩家 ID）。一台机甲至多一个操作者；同玩家的任何发令者都能改绑本方机甲。**一个发令者可以绑多台机甲**：绑定只写这一台档案的 `Operator`，不会解绑同一 operator 的其它机甲（第 22 轮取消抢占语义），同一台重复绑同一 operator = 幂等成功。机甲不存在/不是本方 → `ENTITY_NOT_FOUND` / `NOT_OWNER`；复活中的机甲也可以改绑。产出 `entity_updated`：`{mecha_id, operator}`。
- `dispatch_mecha`：把发令者的一台机甲**瞬移**到 `target.planet_id` 指定的已加载行星（本轮不做飞行时间）。`target.planet_id` 是**目标**星球，不是源星球。`target.mecha_id` 缺省时：发令者只有一台机甲就用它，≥2 台 → `VALIDATION_FAILED`「你有 N 台机甲，dispatch_mecha 需要 target.mecha_id 点名」。校验顺序：目标星球运行时未加载 → `INVALID_TARGET`「星球运行时 %s 未加载」；未发现 → `VALIDATION_FAILED`「目标星球未被发现」；已在目标星球 → `VALIDATION_FAILED`「机甲 %s 已在 %s」；作业中（`mecha.job != nil`）→ `VALIDATION_FAILED`「机甲 %s 正在作业，先 cancel_mecha_job」。落点：本方基站旁（多个基站按 ID 升序）→ 行星中心附近空地 → 都没有则 `VALIDATION_FAILED`「%s 上没有机甲落点」。执行后源世界 `units`/`tile_units` 摘除、目标世界用**同一个 unit ID** 重建（满血满能量、空作业），档案 `planet_id` 改为目标行星，背包随档案走，`focus_planet_id` 不变。回执「机甲 %s 已投送到 %s」；产出 `entity_updated`：`{entity_type: "mecha", mecha_id, planet_id, from_planet_id}`（仅该玩家可见）。
- `build`：
  - `direction`（传送带、集装机；默认 `east`，`auto` 允许多向路由）、`rotation`（0/90/180/270，作用于占地、端口、分拣器与物流方向）、`recipe_id`（非空；省略时回退 `default_recipe_id`，仍校验配方解锁）、`auto_approach`（施工先排队，执行体按真实路径耗能移动到范围内后开工；不可达拒绝）。缺料时 `INSUFFICIENT_RESOURCE`，message 一次列出**全部**缺口：「背包缺：铁块 3、齿轮 2」（`upgrade` / `craft_item` 同格式）。
  - **多层传送带（第 19 轮契约 §3）**：`elevation`（0–4，缺省 0 = 地面）只对 `conveyor_belt_mk1/mk2/mk3` 有效；其它建筑给 >0 → `INVALID_ELEVATION`「只有传送带可以架高」，越界同码「高度只能 0–4 层」。高架带方向：`direction` 优先，其次按 `rotation` 推（90=east、180=south、270=west、0=north），都没给时缺省 `east`；显式 `auto` 仍被拒绝（`INVALID_ELEVATION`）。高架格的地面占用只能是空地或低矮物流建筑（`conveyor_belt_*`、`splitter`、`automatic_piler`、`traffic_monitor`、`sorter_*`、`pile_sorter`，含施工中），否则 `POSITION_OCCUPIED`「高架传送带不能架在建筑上方」/「第 N 层该格下方有地面施工任务：<建筑>」；反过来，地面层造非低矮物流建筑时占地内不能有高架带或高架施工任务 → `POSITION_OCCUPIED`「上方有高架传送带」/「该格上方第 N 层已有传送带施工任务：<建筑>」。高架带不占 `TileBuilding`（地面单位可从下面走过，分拣器与建筑直连 IO 只接地面层），建筑 JSON 的 `conveyor.elevation` 表示所在层。连接规则：同层优先；同层没连上时看邻格 `a±1` 层的**纯传送带**，且必须是直行延续（`output == d'`），坡道不许转弯/侧汇；否则死头。
  - **占地（细分网格）**：`position` 是占地原点（左上 cell）。建筑按 `buildings.yaml` 的 `footprint {width, height}` 真实占 1×1 / 2×2 / 3×3 / 5×5 个 cell，旋转 90/270 交换宽高；占地内每一格都必须在界内、可建造（`foundation` 例外，它自己铺地形）且空闲，否则 `INVALID_TARGET`（「占地地块 (x,y) 不可建造」）或 `POSITION_OCCUPIED`。`TileBuilding` 与 `Grid[].BuildingID` 为占地每一格登记，拆除时整块释放；垂直叠层仍按原点 `position.z` 递增。
  - `mining_machine` / `water_pump` / `oil_extractor` 必须建在对应资源点上（不校验枯竭；枯竭点任何建筑都能建）；`orbital_collector` 只能建在气态行星。采矿机覆盖**占地内及外扩 1 圈**的资源 cell（矿脉在生成时按 cell 成簇）。
  - **采集建筑只采一种矿**（DSP 口径，试玩 1016 报告 B2）：下单时按覆盖框里**数量最多的矿种**定死这一台采什么（平票取物品 ID 较小者，结果确定），写进施工任务的 `mining_item`，落成时写进建筑的 `mining_item`（`build` 回执也会写明「施工任务已排队（位置 x,y），将开采「铁矿石」」）。覆盖框里混了别的矿种时那些矿脉一格都不采——不会出现「铜矿先攒满输出缓冲、把整条产线堵死」。校验仍只要求覆盖框里有允许的矿（`INVALID_TARGET`：「<建筑> 占地及外圈没有可开采的资源节点」/「<建筑> 无法开采资源 <kind>」）。
  - 服务端没有独立的「建造预览」接口：客户端 hover 用的「有矿」判定是在本地按 `catalog.buildings[].requires_resource_node` + `coverage_radius` 与 `GET .../scene` 的 `resources[]` 算的。要在 hover 里显示「将开采哪一种矿」，本地按同一条规则数覆盖框（占地 + `max(1, coverage_radius)` 圈）里各矿种的格数、取最多者（平票取物品 ID 字典序较小者）即可与服务端一致；已建成建筑的 `mining_item` 直接读建筑字段。
  - 围堵校验（三层，全部 `INVALID_TARGET`）：
    1. **四邻全堵死（增量）**：若该建筑的占地会让**任何地面单位**（含己方机甲、敌方单位）的四邻全部被堵死，回执「会把<单位名>（x,y）四周完全堵死，最后一个出口（x,y）」。这一层只看**本次落点新堵上的出口**（建造前可通行、建造后被堵死）：四邻在建造前就已经全堵的单位是被更早的建筑/地形困住的（例如建造命令下达后、施工完成前单位自己走进了即将合拢的口袋），与本次落点无关，不再连累别处的建造——否则一台预先被困的单位会让全图任何一处建造都回 `INVALID_TARGET`，玩家与 bot 从此一座建筑都建不出来。单位自身站在建造格上的情况由既有的占位校验处理。
    2. **口袋（增量）**：若建造点 48 cell 内的己方地面单位本可以走到自家主基地、建造后走不到，回执「会把<单位名>（x,y）与基地之间的通路切断（最后通道 x,y），单位会困死在封闭区域里」——防止一圈建筑把自家单位（尤其是执行体）关在封闭区域里（试玩报告 D）。
    3. **基地绝对不变量**：对**所有玩家**，任何建造放下后该玩家的基地（`battlefield_analysis_base`）仍须能沿地面（地形 + 建筑 + 施工预留都算障碍）走到争夺中心（遭遇战地图出生点球面中点的资源簇；没有争夺中心时用对手基地）。不满足即拒绝，回执「会把基地与外界的通路封死（最后通道 x,y）」。与第 2 层不同，这一层不看"增量"，因此能拦住一圈圈逐步收紧的口袋（试玩报告 1010 阻断 A：bot 用 14 座建筑把自家基地封成 126 格口袋，22 个兵与执行体全部困死、整局 0 波进攻）。bot 的选址函数（`botBuildSpotNear` / 矿机点位 / 拉线电塔）复用同一套校验，会自动换格。
  - 占位回执会区分「该格已有你的施工任务：<建筑名>（排队中/建造中）」「该格已有你的建筑：<建筑名>」「该格已有其他玩家的建筑：<建筑名>」「该格已有其他玩家的施工任务：<建筑名>（…）」（试玩报告 1010 一般级 G）。
  - 垂直叠层：对已有同类研究站/生产建筑的格子再 `build` 同类建筑会叠到上层（`position.z` 递增），上限 `1 + vertical_construction` 等级；研究站叠层共享底层库存、吞吐线性叠加。拆除任一层会级联拆除其上所有层，各层分别退款并发 `entity_destroyed`。
  - `foundation` 可在水面、熔岩、阻挡地形施工，完成后改为可建地形并在实体保存原地形；拆除恢复原地形。已有建筑占用或有待建任务时拒绝拆除；同格不能重复铺。planet/scene/overview 反映改造后的运行时地形。
  - `logistics_distributor` 指向己方 `depot_mk1/mk2` 原点，服务器设 `z=1`、不占地面，一仓一个；拆除前须先回收机器人，再拆宿主仓库。
- `upgrade` / `demolish` 受建筑定义规则约束（是否允许、最大等级、耗时、返还率、是否要求停机）；扣料从发令者机甲背包，`duration_ticks > 0` 时生成 `job`（记 `mecha_id`）、建筑置 `paused`，完成时生效；拆除退料进该机甲背包（背包满时超出部分丢弃）。
- `scan_galaxy` / `scan_system` / `scan_planet`：**星图登记**，不是开图。它们把星系/恒星系/星球登记进玩家的星图（`Discovery`），供星图导航与运行时加载使用；**不揭示行星地表的迷雾**（`explored` 掩码只由视野源推进）。回执会写明"已登记到星图"或"本就在星图中（扫描只登记星图，不揭示地表迷雾）"，不要期待它改变 `explored`。
- `set_recipe`：原地切换配方，进度清零（`remaining_ticks`、`progress_fraction`、待产出）、库存保留；省略/空 `recipe_id` 时研究站回研究模式、生产建筑转空闲；校验失败原子拒绝（`recipe_id` 未知 / 该配方不支持此建筑类型 / 配方未研究解锁 / 建筑无 `Production` 模块 / 非本人建筑）。熔炉、制造台建成后随时可用它改配方，无需拆除重建；`target.entity_id` 是建筑 ID（可带 `target.planet_id` 跨行星消歧）。
- `transfer_item`：`direction` 可选 `to_building`（默认，从背包装入，容量不足部分装填、只扣实际量；**一个都装不下**时返回 `STORAGE_FULL` + 原因（「无法接收「铁块」：输入缓冲已满，等建筑消耗后再装入」），腾出空间/等消耗后重试即可；部分装入仍是 `OK` 并在 message 写剩余量与原因）或 `to_player`（从主仓/输出缓存取出，受本行星执行体背包格数限制；只取出装得下的部分，回执写「已取出 N 个」，一个都装不下时 `INSUFFICIENT_RESOURCE` +「背包已满（已用 N/M 格）」）。**装入落点（试玩 1014 层 06/09/10/11/12）**：只有采掘类建筑（`mining_machine` / `advanced_mining_machine` / `water_pump` / `oil_extractor` / `orbital_collector`）会把主库存搬进输出缓存（它们的输出缓存就是出货口）；其余「无配方且无输出准入清单」的建筑（兵营、补给站、炮塔、储物仓 / 储液罐、物流站、研究模式研究站、战场分析基站等）装入的物料**留在主库存 `storage.inventory`**（UI「本地存储」立刻可见，可从详情「取出」），不再搬进 `output_buffer`——旧实现每 tick 无条件搬空主库存，玩家在「本地存储」只看到 0 /「-」，以为装料失败，要展开「输出缓存」才看得到。取货（皮带 / 分拣器 / 管道）走 `ExportableItemQuantity`（= `output_buffer` + `inventory`）、研究结算走 `OutputQuantity`，都不受影响。**背包（机甲背包）容量是硬上限，且按格计（DSP 口径，第 17 轮 U5）**：背包有 `inventory_slots` 格，每种物品每格最多堆叠 `stack_limit` 件（见 `items.yaml`；矿石 100、齿轮/电路板/磁线圈 200、电磁矩阵 200、建筑 50…），占用格数 = 各物品 `ceil(数量/stack_limit)` 之和；所有入包路径（手搓产出、手动采集、取出、拆除/取消返还、配送机器人投递、黑雾战利品、卸下物流机器人）都按格裁剪，超出的部分丢弃而不是溢出；`to_building` 目标建筑须有存储（`storage` 或已初始化的地面物流站），否则 `VALIDATION_FAILED`「目标建筑没有存储」——客户端装料下拉据此只列可接收物品的建筑。`to_player` 的两种失败分开报：「<建筑>里没有可取出的「<物品>」」是建筑里真没有该物品，「背包已满（已用 N/M 格），装不下取出的「<物品>」」是执行体背包装不下（试玩报告 1013 C）。`to_building` 装入**研究模式**（未设配方）的 `matrix_lab` / `self_evolution_lab` 时只接受矩阵类物品，其它物品当场拒绝并说明「…处于研究模式，只接受矩阵（研究耗材）；「…」请送到制造台或仓库」——研究站不会消耗它们，收下只会把背包里的料锁死（试玩报告 1013 B）；把该站切到生产配方后即按普通制造建筑收料。地面物流站须先配物品槽，写入唯一站库 `logistics_station.inventory`；喷涂机只收增产剂；分馏塔与轨道采集器不开放装料。
  **产出预留（试玩 1014 层 04 P1）**：有配方的生产建筑，主库存顶端会按当前配方的一批产出量留出「产出预留」（`storage.reserve`，主库存槽位数），装入 / 皮带 / 分拣器 / 管道送料的主库存可用量都是 `容量 − 预留`，防止原料把成品落货位占满（旧实现把 60 铁矿塞进容量 24 的熔炉后，`pending_outputs` 永远落不下、建筑表面 `running` 却不产出）。装不完的部分**留在背包不扣**，回执写清实际装入量、差额与原因：「已装入 29 个「铁矿」至电弧熔炉，31 个留在背包（主库存 21/24 已到产出预留线（预留 3 个空位给成品「铁块」，先取出成品再装入））」。储物仓等没有配方的建筑 `reserve = 0`，装入仍可吃满容量。
  **原料与成品走两条互不挤占的通道（试玩 1015）**：输入路径（装入 / 皮带 / 分拣器 / 管道 / `PreviewReceive`）只写**输入缓冲**与主库存的「容量 − 产出预留」段；成品路径（配方产物、副产物、采集产物）只写**输出缓冲**与主库存的**产出预留段**，**成品绝不进输入缓冲**。旧实现把成品也塞进输入缓冲，成品把输入缓冲占满后原料再也进不来、成品也落不下：建筑表面 `running`、每 tick `pending_outputs` 落货失败（实测电弧熔炉 `inventory{iron_ore:23}` + `input_buffer{iron_ingot:5}` + `output_buffer{}` + `pending_outputs[{iron_ingot:1}]`）。采集建筑（采矿机 / 抽水机 / 采油机 / 轨道采集器）没有配方、`reserve = 0`，落点同样是「输出缓冲 → 主库存」，但主库存不受预留约束（它的主库存就是出货缓冲，`settleStorage` 每 tick 把它搬进输出缓冲）。

### 5.2 机甲（执行体）

- 数据模型：`PlayerState.mechas`（`map[unit_id]MechaRecord`，`{unit_id, planet_id, operator, inventory, respawn_at_tick}`）；背包挂在机甲档案上，阵亡后保留到复活。`PlayerState` 不再有 `inventory` / `inventory_slots` / `executors`。
- 开局每个玩家一台机甲，`operator = 玩家 ID`，`bootstrap.items` 进它的背包。
- 执行体可制造：`units.yaml executor` 的 `producer: battlefield_analysis_base`、`production_ticks: 600`、成本 16 铁块 + 8 齿轮 + 8 磁线圈 + 8 电路板；走 `produce` 命令，出厂空闲（`operator=""`）、空背包、满能量，登记进 `mechas`。
- `mecha` 字段：`energy` / `max_energy` / `fuel_energy` / `shield` / `max_shield` / `inventory_slots` / `attack_energy_cost` / `move_energy_cost` / `shield_recharge_delay` / `last_hit_tick` / `job` / `logistics_requests`。`inventory_slots` 是背包格数（每格堆叠该物品的 `stack_limit` 件），由 `units.yaml executor.mecha.inventory_slots` + 科技 `mecha_inventory_slots` 决定，玩家所有机甲相同。
- 初始核心 100、护盾容量 0。科技（距离类数值已随细分网格 ×3）：`mecha_core` +10 核心/级；`mecha_engine` 与 `drive_engine` 各 +6 移动范围/级（基础 36 cell）；`energy_shield` +20 护盾/级；`mechanical_frame` +20 生命上限/级（基础 120，不回血）；`inventory_capacity` +5 背包格/级（基础 40 格，满级 75 格；每格按物品 `stack_limit` 堆叠）；`energy_circuit` +20% 电网充电速率/级；`universe_exploration` +3 视野/级（基础 18 cell）。研究只提高上限，不补能。
- 自动交战（`settleMechaAutoFire`）：**机甲不会因为「正在走路」而不还手**（试玩报告 1011 新问题 C：执行移动/建造指令的机甲被 8 个兵从 120 血打到 0、一次没开火）。
  - 有路径时按 `path_intent` 分两类：玩家显式 `move` / `attack` 命令的路径（`order`）**边走边打**——不改路径、不停下，只对 `attack_range` 内的敌对目标（优先 `last_attacker_id`）按冷却开火；作业/建造驱动的行走（`task`，即 `build` + `auto_approach` 的施工自动靠近）附近有威胁时按防御处理——暂停作业、去还手（受接战锚点牵引约束），威胁消失后恢复作业并重新规划施工路径。
  - 无路径（空闲/手搓中）：按 `aggro_range` 索敌（含敌方建筑），目标在射程外就靠近到 `attack_range` 内开火，追击以"接战锚点 + `aggro_range+18`"为上限、超限即放弃并走回锚点（试玩报告 1010 严重 E：敌人在 5 格外拆家，机甲站在射程外一动不动）。手搓中的机甲被自动防御打断时会暂停作业（进度与预留原料保留），威胁消失后自动恢复；采集（`mine`）作业不打断，但仍会在射程内还手。
  - 自动开火不写 `attack_target`，并保留两发的能量。
- 受击满 10 tick 后每 tick 消耗 1 核心恢复最多 2 护盾。
- **被动回能**：`units.yaml` 的 `executor.mecha.energy_regen_ticks`（默认 4）决定每多少 tick 自动回 1 点核心；约 0.25 点/tick，只有行军耗能（1 点/cell、0.5 cell/tick）的一半左右，长途行军不必反复回家补能，但煤（25 点/块）与电网充电仍是有效的补给手段。核心已满时不回能。
- 移动：与普通单位同一套实时移动（沿路径按 `move_speed` 推进），起步按整条路径扣能、能量不足整条拒绝，不再有 `move_range` 限制。攻击：基础攻击 20、防御 8、射程 12 cell，射程外自动靠近，每次成功攻击耗 8 核心；目标机甲护盾先吸收（`damage_applied.shield_absorbed`）。执行体不接受 `unit_order`。
- 自动交战：有显式 `attack` 目标时只打它，射程外自动靠近、射程内按冷却开火；空闲时（无移动路径）先还击范围内最近攻击者，再打范围内最近的敌对目标（敌方玩家单位/建筑、已对本玩家敌对的黑雾），不自动招惹中立黑雾，不写 `attack_target`，核心低于 2 发攻击耗能时不自动开火（此时会先把被打断的手搓恢复掉，避免停在"暂停作业 + 不还手"的死状态）。无作业的机甲只在射程内开火、不追击；**手搓中的机甲会被自动防御打断**——敌对单位/建筑进入 `aggro_range` 就暂停手搓（`job.paused=true`、`job.state=paused_defense`，进度与预留原料保留）、靠近到射程内还手，威胁消失后自动从原进度恢复；追击以第一次被打断的位置为锚点，超出 `aggro_range+18` 就放弃该目标回去手搓。采集（`mine`）作业不打断（离开矿点作业即失效），但采集中的机甲仍在射程内还手。**有路径的机甲不会因为「在走路」而不还手**（试玩报告 1011 新问题 C）：玩家显式 `move`/`attack` 路径（`path_intent=order`）边走边打、不改路径不停下；作业/建造驱动的行走（`path_intent=task`）有威胁时暂停作业去还手，威胁消失后恢复作业并重新规划施工路径。
- `refuel_mecha`：由发令者机甲给自己补能，燃料从它自己的背包扣；`payload.item_id` 必填，`payload.count` 可选（缺省 1，最多烧几块）。仅接受 `/catalog.items[].mecha_fuel_energy > 0` 的物品（煤 25、高能石墨 50、精炼油 40、氢 30、氢燃料棒 100、氘燃料棒 250、反物质燃料棒 1000）；实际消耗 = min(count, 补满所需件数, 背包现有)，背包没有该燃料 `INSUFFICIENT_RESOURCE`；核心满或仍有 `fuel_energy` 缓存时拒绝；多余热值留在缓存，每 tick 最多补 10。
- `mine_resource`：由发令者机甲执行（不带 `target.entity_id`），只支持 `behavior=finite` 且 `form=solid` 的矿点，启动时须在 6 格（cell，细分网格前为 2）内且余量足够；每 10 tick 采 1 件入背包，每件耗 3 核心。
- `craft_item`：由发令者机甲手搓（不带 `target.entity_id`），原料从它的背包扣；配方须 `handcraft_allowed=true`（`smelt_iron`、`smelt_copper`、`smelt_stone`、`smelt_magnet`、`coal_to_graphite`、`gear`、`circuit_board`、`magnetic_coil`）、科技已解锁、输入输出均为固体；启动时一次扣留全部批次原料（不足原子失败），每批 `duration` tick（不受 `pace_output` 影响），每批耗 `max(1, duration/20)` 核心（铁块 3、齿轮 1）；不递归制造前置。
- 个人任务（`mecha.job`：`kind=mine|craft`、`remaining_ticks`、`ticks_per_batch`、`remaining_batches`、`completed_batches`、`energy_per_batch`、`state=running|no_energy|out_of_range|paused_defense|inventory_full`、`paused`、`reserved_inputs`）同时只能有一个；每批开工时一次性扣 `energy_per_batch` 核心，缺能或超距暂停、恢复后继续。`inventory_full` 表示本批产出装不进背包（按格计已满）：该批不结算（矿点不扣量、预留原料不减、`completed_batches` 不变），腾出空位后自动继续，产出与原料都不会丢失（试玩 1014：手搓产出曾无视容量把背包顶满）。`paused_defense` 是自动防御打断手搓的暂停态（`paused=true`），威胁消失后自动恢复为 `running`。`cancel_mecha_job` 返还未完成批次原料，死亡也走同一退款（只退一次）。
- 电网充电（无需命令）：自有运行中的 `wireless_power_tower` 18 cell 内最多 10/tick（塔自耗 1/tick），`tesla_tower` 12 cell 内最多 2/tick；只用塔所在电网的剩余供电，优先保建筑用电；每机甲每 tick 只从一塔受电，优先无线塔。
- 机甲阵亡后等待配置的 `respawn_ticks`，在**档案所在星球**的己方存活 HQ 旁逐台重生（背包保留，能量/作业/护盾重置）；无 HQ 不重生。
- `move` / `attack` / `unit_order` 里选中别人绑定的机甲 → 该单位跳过并记 `NOT_OPERATOR`，其余单位照常；空闲机甲谁都能动。
- 战利品：击杀者是机甲时，存储放不下的部分进它自己的背包；非机甲击杀者丢弃。配送器出发时记下目标机甲 ID，送货/回收只针对那台机甲的背包与 `logistics_requests`；范围内每台有请求的本方机甲都会被服务。

### 5.3 世界单位、军团与生产

- `move` / `attack` / `unit_order` 的单位选择器为 `target.entity_id` 或 `target.entity_ids`（框选批量）。
- 实时移动：单位每 tick 按 `move_speed`（cell/tick）沿 `path` 推进，可被新命令打断；占位不重叠（一 cell 一地面单位 + 一空中单位），被堵先侧移；挡路的是**自家待命单位**（无路径、非 `hold`、非作业中的机甲）时，堵满 3 tick 后请它侧移到不挡路的空邻格让路，一格宽窄口里没有侧移空间就与赶路者互换位置；堵满 20 tick 后把停着不动的单位当障碍绕路重寻路（绕不开再按原路等待，之后每 10 tick 再试一次），**连续被单位阻挡 300 tick 仍走不动则放弃当前路径**（单位停在原地、不瞬移不重叠，姿态与终点保留，由姿态恢复/索敌重新决策），避免一群单位互堵时 `path_index`/`move_progress` 永久不变；不可达返回 `OUT_OF_RANGE`；**单位不能进入任何建筑占地**（占地内每一格都不可通行）。寻路预算上限 4000 cell（细分网格前为 800 格，世界边长 ×3 后按实测放大：遭遇战 face 288 上两基地相距 ~180 cell，跨基地一条 `move` 的路径约 180–280 cell，单次 `move` 的路径上限 `maxMoveRouteTiles = 800` 仍容得下）。`entity_moved` 带 `path` / `arrived`（放弃时 `arrived=false` + `reason=blocked`）。
- 攻击：追击至射程内按 `attack_cooldown_ticks` 开火；自动索敌（`aggro_range`）、还击、守位/追击受 `stance` 与 `combat_anchor` 约束；目标可为单位、建筑、黑雾，PvP 与 PvE 同一套规则（军团只是命令容器，不是攻击目标）。中立黑雾只能显式攻击，自动索敌/炮塔只打已敌对的黑雾。
- `unit_order.order`：`attack_move`（沿途索敌）、`patrol`（往返）、`retreat`（途中不还击）——需 `target.position`（目标可在未探索区，按真实地形寻路）；`guard`、`follow`——需 `payload.target_entity_id`；`hold`（原地坚守）、`stop`（清空命令，运输机器人同时清空运输路线）；`haul`（运输机器人专用）——需 `payload.from_building_id` + `payload.to_building_id`，可选 `payload.item_id` 锁定单一物品。
- `haul`（运输机器人）：只有 `transport_robot` 能执行，其它单位下 haul 一律 `INVALID_TARGET` 并给中文回执。两端必须是己方、同行星、存活的建筑；起点要有可取货的存储、终点要有可收货的存储；`item_id` 必须是已知物品且终点在结构上能收（研究站只收矩阵、喷涂机只收增产剂、物流站需先配槽位）——「终点暂时满了」不算校验失败。机器人走到建筑**占地外圈的相邻空 cell** 装货，装货取 `ExportableItemQuantity`（输出缓存 + 主库存，反馈料除外），卸货走与 `transfer_item to_building` 完全相同的接收规则（含产出预留）。起点无货在起点等、终点收不下在终点等；任一端建筑消失则清空路线、停下并发 `entity_updated`（`order=haul_aborted`，带中文 `message`）。无能耗，可被攻击，bot 不使用。
- 单位战斗字段：`move_speed` / `path` / `path_index` / `path_intent` / `move_progress` / `stance` / `order_pos` / `guard_target_id` / `combat_anchor` / `last_attacker_id` / `last_attack_tick` / `attack_cooldown_ticks` / `aggro_range` / `domain` / `min_attack_range` / `combat_state`。 运输机器人另有 `haul` 字段：`{from_building_id, to_building_id, item_id, phase(to_source|loading|to_target|unloading|waiting_source|waiting_target|idle), cargo:{item_id,quantity}, delivered_total}`，随单位快照持久化；自动模式还带 `unreachable_attempts` / `unreachable_since_tick`（连续规划失败计数）、`unreachable_cooldowns`（`building_id → 冷却结束 tick`，含「到不了」与「任务中止」，见 §5.6 运输机器人自动模式）与 `idle_reason` / `idle_detail`（空闲原因，仅自动模式无任务时有值，见 §5.6）。`path_intent` 标记当前路径意图：`order`（玩家 `move`/`attack` 命令）、`task`（作业/建造驱动的行走）、`combat`（自动交战追击），执行体机甲据此决定被威胁时是边走边打还是暂停作业。攻击无人机无视地形，只有导弹与防空武器能打空中单位。
- 弹药：`ammo_class`（`bullet|shell|missile`，无需弹药为空）/ `ammo` / `ammo_capacity` / `ammo_item`（同类高档弹增伤）；每次开火扣 1 发，打空 `combat_state="no_ammunition"` 停火；出生满弹，黑雾不耗弹。
- 补给：`supply_station`（建筑，`supply_radius=10`、`supply_rate=6`/tick，扣自身库存，需运行）与 `supply_truck`（单位，`supply_radius=5`、`supply_rate=3`/tick，扣自身 `cargo`，容量 180，在补给站光环内自动装货）只给光环内己方单位补弹；物流站、部署枢纽不补弹。维修车独立维修。攻击移动优先打补给站、补给车与弹药产线。
- `produce`：单位由目录 `producer` 分工——兵营（`barracks`）产工程兵/步兵/侦察车，战车工厂（`vehicle_factory`）产机甲/火炮/导弹车/维修车/补给车，机场产攻击无人机，战场分析基站（HQ，`battlefield_analysis_base`）产运输机器人（`transport_robot`，造价铁块×4/齿轮×2/磁线圈×1、300 tick、每玩家上限 20 台，含在产队列）；建筑类型不符 `INVALID_TARGET`，建筑须可运行。造价是实物 `cost[]`，入队时从**生产建筑自身三个存储桶**原子扣除（皮带、分拣器或 `transfer_item` 供料），不足 `INSUFFICIENT_RESOURCE`。队列上限 20，断电暂停，出口堵塞等待空格。建筑视图带 `unit_queue[]`（`unit_type`/`remaining_ticks`/`total_ticks`）与 `rally_point`。
- `set_rally_point`：出厂单位自动寻路到集结点，发 `building_state_changed`（含 `unit_queue`、`rally_point`）。
- `form_squad`：`entity_ids` 为 1–300 个己方存活军事单位（可含补给车/维修车，不含执行体/工程兵，且不在其他军团），`name` 1–40 字符；成功 `message` 为新军团 ID 并发 `squad_deployed`。军团只是指令容器，无共享血条。
- `squad_order`：`attack|defend|retreat` 需 `target.position`，`resupply` 自动前往最近可运行补给站（无则 `INVALID_TARGET`）。服务端按射程站位（远程在后、补给/维修车殿后），`attack` 用攻击移动，其余为撤退姿态，`defend`/`resupply` 到位后坚守；无可达站位 `OUT_OF_RANGE`。`dissolve_squad` 解散军团，成员保留当前指令。bot 对同一 `(order, target)` 不重复下令，但军团到位后全员无路径、无交战目标时会按 `botLegionRefreshTicks`（300 tick）重下发，让成员重新寻路并恢复攻击移动姿态（否则一次性的攻击令会在成员姿态回落 idle 后永久停摆，试玩报告 C）。

### 5.4 防御建筑与黑雾

- 炮塔每 tick 自动选取射程内敌方目标并产生 `damage_applied`，按 `Combat.fire_rate` 冷却：`missile_turret` 耗 `ammo_missile`；`implosion_cannon` 耗 `shell_set`（可装 `crystal_shell_set`）；`plasma_turret` 耗 `plasma_capsule`；`laser_turret` 只耗电；`anti_air_turret`（射程 30 cell，只打空中，耗 `ammo_missile`）还会击落敌方飞行中的物流无人机/配送机器人（`entity_destroyed.reason="shot_down"`，含 `cargo_lost`）；`artillery_turret`（射程 45 cell、最小射程 12 cell，只打地面）耗 `shell_set`/`crystal_shell_set`。缺弹发 `building_state_changed(reason=no_ammunition)` 停火，重装后恢复。
- `jammer_tower`、`sr_plasma_turret`、`planetary_shield_generator` 接入电网后才 `running`。行星护盾先吸收对建筑的所有外部伤害（`damage_applied.shield_absorbed` / `shield_remaining`）。
- 黑雾：巢穴（`enemy_forces[]` 中的 hive，`strength` 即 HP，`level` 为等级）按威胁节奏孵化 `owner_id="dark_fog"` 单位，与玩家单位共用移动/交战结算。威胁值随全行星发电累积，决定巢穴等级、孵化间隔、波次规模和扩张；袭击优先级：电厂 > 矿区 > 物流线 > 炮塔 > 其他。巢穴位置由（行星, 序号）哈希确定性派生。
- 黑雾被动：默认对所有玩家中立——不派进攻波次（只补守军，不发 `enemy_wave_incoming`），黑雾单位、巢穴不攻击中立玩家，新巢只建在离玩家建筑足够远的空地，不吞建筑。**只有「主动挑衅」才会激怒黑雾**：伤害黑雾建筑（巢穴/中继等静态强度点），或攻击一个当时**没有在攻击该玩家**的黑雾单位。**自卫还手不算挑衅**——对正在攻击自己/己方单位/己方建筑的黑雾单位（已锁定该玩家实体，或该玩家单位记着它是 `LastAttackerID`）开火，不新激怒、也不顺延敌对计时；否则黑雾只要在打你，自动还手就会把计时无限续下去，玩家永远回不到中立（试玩 1014 TC-07）。首次主动挑衅时黑雾对该玩家敌对到 `当前 tick + battlefield.dark_fog_calm_ticks`（默认 6000），此后**每次主动挑衅**再顺延，首次转敌对发 `dark_fog_provoked`。敌对期间波次只派向敌对玩家，黑雾单位、巢穴反击只打敌对玩家，玩家单位和炮塔也会自动打黑雾。到期恢复中立、发 `dark_fog_calmed`，奔袭中的黑雾撤销奔袭返回巢穴。bot 不主动攻击中立黑雾。
- 报复强度封顶（试玩 1014 TC-07：level 4 巢穴一次发波就把没有炮塔的基地拆光）：单波进攻队 ≤ `raidWaveCap`、全场在途进攻队 ≤ `raidUnitCap`（easy 4/8，normal 6/12，hard 8/20），巢穴守军补员不受限（被激怒的巢穴仍能补防）。到在途上限后打完一批才放下一批。
- 袭击目标选择确定性：同等优先级、同等距离时按建筑 ID 定序（建筑表是 map，等距必须有 ID 兜底），否则同一存档在不同进程会选出不同目标、回放/读档不再逐 tick 一致。
- 巢穴守军：编制 = 难度基数 + 每级增量（easy 1+1/级 上限 4，normal 2+1/级 上限 6，hard 3+2/级 上限 10），守巢半径随等级 +2/级，不外派，死亡由后续波次补足。
- 巢穴摧毁：掉落数量乘 `1+0.5×(level−1)`（向上取整，`dark_fog_matrix` 保底 level+1），威胁扣 `level×50`（下限 0），广播 `enemy_nest_destroyed`；遗址冷却期内（easy 4000 / normal 3000 / hard 2400 tick）半径（30 / 36 / 42 cell）内不刷新巢。
- 隐藏科技（如 `dark_fog_matrix`）在玩家持有其成本物品前不可见、拒绝研究。

### 5.5 研究与生产规则

- `start_research`：前置满足；至少一个 `running` 且未设 `recipe_id` 的研究站（`matrix_lab` / `self_evolution_lab`）；所需矩阵须已在研究站库存中，tick 内真实消耗矩阵推进进度。`research_speed` 科技在矩阵吞吐中生效。被拒时回执说清是哪一种原因（试玩报告 1013 B）：研究站设了生产配方 → 「<建筑>（x,y）当前设为生产「<配方>」，不算研究站：把它的配方切换为「无配方（研究模式）」后才能研究」；研究站在断电 → 「<建筑>（x,y）已断电，无法研究：先把它接进电网（电塔或无线输电塔的无线覆盖范围内）」；研究站停在其它非运行状态 → 报出该状态；一台研究类建筑都没有时才是「需要至少一台运行中的研究站（matrix_lab 或 self_evolution_lab）」。
- 配方门控：配方声明 `tech_unlock` 或被科技 recipe 解锁引用时，必须完成对应科技才能在建筑或手工中使用；五个高级矩阵配方由同名科技门控。
- 生产周期：`ceil(增产剂调整后的时长 / max(1, throughput))`，最短 1 tick。`production.progress_fraction ∈ [0,1)` 按真实供电比例推进（供电 20/需求 24 时速度 5/6，零供电不推进、不开新批）。输出缓存不足时整批保留在 `production.pending_outputs` / `pending_byproducts`，不部分提交。
- Mk.II/III 制造台继承 Mk.I 配方（Mk.III 支持 `prototype`、`precision_drone`），吞吐 2/3、仓储 48/72、功耗 8/12。
- 精炼厂 `oil_refinery`（耗电 6）：`oil_fractionation`（2 原油 → 2 精炼油 + 1 氢）、`xray_cracking`（1 精炼油 + 2 氢 → 3 氢 + 1 高能石墨）、`reformed_refinement`（2 精炼油 + 1 氢 + 1 煤 → 3 精炼油），均 60 tick。循环配方的原料位于 `storage.inventory` / `input_buffer`，产物位于 `output_buffer`，物流不会提走原料。
- 分馏塔 `fractionator`（`deuterium_fractionation` 解锁，耗电 6，无 `recipe_id`）：西侧皮带进氢、东侧出失败氢、南侧出氘；每件氢 1% 转氘（喷涂 Mk.I/II/III 提升到 1.25%/1.5%/2%，每次尝试耗 1 次喷涂余量），失败氢须经外部皮带回流；任一输出缓存满即停；额定每 tick 最多 6 件。
- 喷涂机 `spray_coater`（`proliferator_mk1` 解锁，耗电 2）：北侧皮带或 `transfer_item` 补增产剂，西进东出。每份 Mk.I/II/III 提供 12/24/60 喷涂单位，每件货物耗 1 单位、获得 4/6/8 次效果；已喷涂货物直接通过；缺剂显示 `no_proliferator` 但货物原样通过。普通制造台的完整增产链路仍待补齐。
- 对撞机 `miniature_particle_collider`（`miniature_collider` 解锁，耗电 24，建造须指定 `recipe_id`）：`deuterium_collision`（10 氢 → 5 氘，300 tick）、`strange_matter`（2 粒子容器 + 10 氘 + 2 铁块 → 1 奇异物质，480 tick，需 `strange_matter`）、`antimatter`（2 临界光子 → 2 反物质 + 2 氢，120 tick，需 `dirac_inversion`）。
- `plasma_capsule`：1 钛合金 + 1 粒子容器 + 2 氢，60 tick，`plasma_turret` 解锁。
- **没有矿物池（第 16 轮起）**：采集建筑只把矿石实物落进自己的输出缓冲（→ 主库存），不再有任何回充。`production_stats.by_item` 只按矿种计数（如 `fire_ice`）。`advanced_mining_machine` 的 `coverage_radius = 2` 可多脉同采。
- **矿脉消耗恒等于实际产出（试玩 1015）**：采集结算先「规划」本 tick 各覆盖矿脉的产量，再把产物按矿种落进本地存储（输出缓冲 → 主库存），**只按实际落地的数量扣矿脉**：不变量「矿脉 `remaining` 的减少量 == 实际产出量」对每种矿都成立。旧实现每 tick 无条件按全速扣矿脉，缓冲满后 8 个节点被抽干到 0 而矿石从未落地（试玩实测 tick 8000 全部枯竭、皮带与熔炉里一块矿石都没有）。**产出落不下就不扣矿脉**：本地存储（主库存 + 输出缓冲）都满时该矿机 `output_blocked`，玩家取出矿石（或接上传送带）后自动恢复挖矿。

### 5.6 物流

- 传送带：`conveyor.buffer` 为带内物品堆（队首为即将送出端）。`conveyor.elevation`（omitempty，缺省 0 = 地面）是所在层（第 19 轮契约 §3）：0 写 `TileBuilding`，1–4 只写 `BeltLayers`（`x:y@e` 索引），地面单位从下面走过、分拣器与建筑直连 IO 只接地面层。施工任务的 `elevation`（omitempty）是目标层，客户端本地预检用它判断高架格能否放置。
- 分拣器（第 16 轮契约 §2，DSP 口径）：**有朝向，跟随建造时的 `rotation`**——背面是取货端、正面是放货端，沿该朝向轴前后各扫 `range` 格（第 19 轮起四种分拣器的 `range` 全为 3）。分拣器耗电（`sorter_mk1/2` 1、`sorter_mk3`/`pile_sorter` 2 点/tick，需接入电网），没电时 `runtime.state = no_power`、不搬运；往返周期 = `cycle_ticks × max(1, 取端步数 + 放端步数 − 1)`（最短布局「带|分拣器|机器」算 1 个长度单位）。取货端是传送带时可以从任意路过的带格上取（不要求带尾正对分拣器）；放货端是传送带时从侧面插入；端点是建筑时接占地内任意一格。
- **取货端是传送带时扫描整段带子**（试玩 1016 报告 B1）：按顺序取第一个「过滤允许 + 放货端收得下」的栈，跳过被过滤掉或目标不收的物品，其余货的顺序不变。旧实现只看队首那一栈——队首是下游不要的矿种时后面的货永远取不到，配上「带尾对着分拣器、下游不收」的布局就是整线死锁（带满 → 上游矿机输出缓冲满 → 矿机停采）。带子长期堵死时另发 `belt_blocked` 告警（见 §6.7）。
- 节拍：**一次往返搬 1 件**（`sorter_cargo_stacking` 每级 +1 每趟栈数，`pile_sorter` 整堆抬），往返周期 = `cycle_ticks × max(1, 取端步数 + 放端步数 − 1)`（最短布局「带|分拣器|机器」算 1 个长度单位），`sorter_mk1/2/3` 的 `cycle_ticks` = 6/3/2、`pile_sorter` = 2。没搬动就不推进周期（`sorter.next_trip_tick` 不变），下一 tick 再试。只往机器里放**当前配方需要、且输入缓冲还没满**的物品（`applyProductionInputLimit`）。仅 `running` 时搬运。
- **从生产建筑取货只拿产物**（试玩 1016 报告 B-2，DSP 口径）：分拣器 / 传送带直连 / 管道 / 运输机器人对带 `production` 功能的建筑（熔炉、制造台、研究站、精炼厂、化工厂……）只导出**输出缓冲**里的成品；主库存 / 输入缓冲里尚未加工的原料不会被抽走（否则输出端分拣器会把刚到货的铁矿搬上产物带，机器永远吃不饱）。仓储类建筑（储物仓、储液罐、补给站、物流站、战场分析基站等无 `production` 功能的建筑）主库存整仓可导出。循环配方的反馈料同样只算输出缓冲里的产物份额。玩家手工取货（`transfer_item` `direction=to_player`）不受此限，仍可取出机器里的原料。
- `configure_sorter` 只配过滤（`allow|deny` + 物品 ID 全量替换，省略即 `allow` + 空清单），失败原子拒绝、不部分生效；传方向字段（`input_directions` / `output_directions`）一律 `VALIDATION_FAILED`——改方向要拆除后按新朝向重建（客户端用 R 旋转）。`sorter.last_transfer`（`tick`、`sequence`、源/目标 ID 与位置、`item_id`、`quantity`）只在实际搬运后更新，客户端不能把 `running` 当成正在搬货。
- 目标建筑收不下（输入缓冲满、容量不足）时跳过本次搬运、不记 `last_transfer`、不消耗往返周期；预览与提交万一不一致，跳过本次搬运、把货退回来源并写日志，不 panic。
- 自动集装机 `automatic_piler`（`integrated_logistics` 解锁，吞吐 2）：把散货压成 2x 堆（`sorter_cargo_integration` 后 4x），出货每吞吐单位一整堆，满仓背压。
- 分流器 `splitter`：独立 runtime 6 件/tick、缓存 24 件；默认西进、东/南/北出。`configure_splitter` **完整替换**配置：省略优先级或传 `""` 清除，省略过滤或传 `{}` 清除；方向仅 `north|east|south|west`，输入输出各非空且互斥。优先级为“可用优先”：优先口不可用时尝试其他合格口；未过滤出口也可接收过滤物品；全部堵塞时留在缓存，不丢不复制。`input_cursor` / `output_cursor` 为轮转游标，`transferred_items` / `last_transfer_tick` 为统计；重配只重置游标。
- `configure_traffic_monitor`（耗电 1）：完整替换配置，绑定球面相邻己方 Mk.I/II/III 皮带（空字符串清绑定），`window_ticks` 1..600，`minimum_items_per_tick` 0..60。`building.traffic_monitor` 含 `state`（`sampling|flowing|idle|low_flow|blocked|unconfigured|no_power|paused|target_missing|target_inactive`）、`samples[]`、`items_per_tick`、`total_items`、`alert_active` 等；告警变化时发 `traffic_monitor_alert`。
- 物流站：建造后为空库存、空电池、无端口、无运输器。行星站 3 槽 × 200、电池 1000、充电 ≤10/tick、基础耗电 1；星际站 5 槽 × 500、电池 10000、充电 ≤30/tick、基础耗电 2。唯一库存为 `logistics_station.inventory`。
  - `configure_logistics_station`：`drone_capacity` 1..10；星际站 `interstellar.enabled` / `warp_enabled` / `ship_slots`（1..5）；容量不能低于已装运输器数。`belt_ports` 省略保持、提供即完整替换（`{}` 清空），如 `{"west":{"mode":"input","item_id":"iron_ore"}}`；物品须已有槽位。
  - `configure_logistics_slot`：`scope=planetary|interstellar`，`mode=none|supply|demand|both`，`local_storage` 为供需保留/目标量；`remove:true`（同时 `mode:"none", local_storage:0`）删槽，有库存、端口引用、在途货物或取货预约时拒绝。
  - `install_logistics_vehicle`：`item_id = logistics_drone`（需 `planetary_logistics` 或 `distribution_logistics`）或 `logistics_vessel`（需 `interstellar_logistics`，仅启用的星际站）；`source=player`（默认，扣背包）或 `station`（扣站库成品）。上限无人机 10、船 5；不会免费生成运输器。配方：`logistics_drone` 2 电动机 + 2 处理器 + 5 铁块，120 tick；`logistics_vessel` 2 电动机 + 10 处理器 + 10 钛合金，300 tick。
  - 皮带口每口 ≤6 件/tick，停电停止皮带 IO 与新航次。带剩余喷涂用途的货物停在入口（站库不保存喷涂）。
  - 调度：供应站运输器送货（`delivery`），需求站空闲运输器可去供应站取货（`pickup`）；供需都扣除在途预约。起飞一次预扣往返能源：无人机 `2*max(1, 距离)`，船普通 `10*距离`、曲速 `30*距离`；开启曲速、距离 ≥ 20、站库有 2 份 `space_warper` 且电池足够时优先曲速。航次 `takeoff → in_flight → landing`，满仓部分卸货，归属站失效时进入 `stranded`（无回收命令）。
  - 科技实时推导：`logistics_carrier_capacity` +100 舱容/级（基础 200）、`logistics_carrier_engine` +1 航速/级（基础 2）、`drone_engine` +3 无人机速度/级（基础 4）。
  - 船按归属星球注册表返回，异星停靠时须查归属星球 runtime 并看 `current_planet_id`。
- 仓库配送器（`target.entity_id` 为己方配送器；机甲请求指向本星球上任意有请求的己方机甲）：
  - `configure_distributor`：单种固体物品，`mode=none|supply|demand`，`local_storage` ≤ 宿主容量；可选 `player_delivery_enabled` / `player_collection_enabled`（省略保留原值）。
  - `install_logistics_bot`：`source=player|storage`，最多 10 个，需 `distribution_logistics`；`uninstall_logistics_bot` 只回收空载停靠机器人。
  - `configure_mecha_logistics`：`requests: {"motor": {"min": 5, "max": 10}}` 整体替换，最多 8 种，`0 ≤ min ≤ max ≤ 1000`；max 钳制到机甲背包容量。
  - 配送范围 36 cell（+15/级 `distribution_range`），机器人每 tick 2 cell、载 10 件（机器人速度是时间类语义——一格一格的推进节奏，不随网格 ×3）；配送器储能 1000、充电 ≤10/tick。机甲背包低于 min 补到 max、高于 max 回收到 max。
  - 事件：配置配送器/装卸机器人发 `entity_updated`，机甲请求发 `mecha_state_changed`，背包变化另发 `resource_changed`。
- 运输机器人自动模式（`auto`，出厂默认）：每 10 tick 给空闲机器人按 §2.1 规则派单（需求缺口 = 目标库存 − 主库存 − 输入缓冲 − 已认领；分 = 到需求建筑距离 + 已服务该建筑的机器人数 × 30，缺料停工距离 ×0.5；同建筑最多 2 台）。派单与收尾规则见 `docs/guide/细分网格与DSP界面.md` §2.1。
  - **只看己方建筑（试玩 1016 严重 1）**：需求、供给、回仓落点、带货改派全部按机器人的 `owner_id` 过滤——绝不给敌方建筑送料，也绝不从敌方仓储/输出缓冲取货。旧实现遍历全图建筑，p1 机器人被派去给 p2 的熔炉送矿，`haulEndpointLost` 每 tick 判「终点不属于本玩家」→ abort → fallback 又选回同一座，永久空转。
  - **中止冷却（试玩 1016 严重 1）**：任务端点失效（建筑消失/被摧毁/易主）时，`abortHaul` 给**失效的那一端**记一条本机器人冷却（与「到不了」共用 `haul.unreachable_cooldowns`，3000 tick），同一座建筑不会被 fallback 立刻重新选中；仍然有效的己方端点不记冷却。
  - **补给站算供给（试玩 1016 U16S 一般 1）**：供给清单的「仓储类」除了储物仓/储液罐/物流站，还包含补给站——它在目录里是 `production` 类（不生产任何东西、只放补给），旧判据只认 `storage` 类，导致出货补给站里的铁块/铜块永远当不了供给，制造台缺料只能报「到不了」。现在与落货点共用 `haulIsStorageSink` 的纯仓储判据。
  - **分拣器喂料的机器不派单（试玩 1016 一般 3）**：某座己方运行中分拣器的放货端对着该建筑（`sorter_output_endpoints` 命中建筑）时，该建筑不进入自动需求清单——DSP 式布局里熔炉本来就被分拣器/带子围死，机器人既挤不进去也不需要进去。这类建筑即使被其它路径选中而放弃，也**不发** `haul_unreachable` 告警（静默 + 冷却），避免告警条被围死的产线刷满。拆掉分拣器后建筑自动回到派单范围。
  - **空闲原因（试玩 1016 一般 2 / U16S 一般 1）**：`haul.idle_reason` / `haul.idle_detail` 说明自动模式空闲时为什么没活干：`no_demand`（己方没有缺料建筑；或缺料的建筑都由分拣器喂料——这类被有意排除在派单外，`idle_detail` 为「没有需要机器人送的（缺料机器都由分拣器喂料）」）、`cargo_no_destination`（车上有货但无需求、也无能收下它的己方仓储）、`no_reachable_demand`（有需求但都到不了/无可用供给；分拣器喂料的建筑不算需求，不会触发这个原因）、`last_aborted`（上一单被中止，`idle_detail` 为中文原因）。有任务时两个字段清空；客户端选中条据此显示「带着 4 铁矿 待命：没有可送的地方」「上一单中止：…」「自动待命：没有需要机器人送的（缺料机器都由分拣器喂料）」。
  - **到不了的建筑（试玩 1016 问题 3）**：机器人连续 3 次（或首次失败后超过 300 tick）仍找不到建筑占地外圈的落点、或落点没有可达路径时，**放弃这一单**：释放需求/供给认领、清空路线、停下；给该建筑记一条只属于这台机器人的冷却 `haul.unreachable_cooldowns[building_id] = 冷却结束 tick`（3000 tick），冷却期内派单跳过该建筑，机器人去服务别的需求（供给端同理，冷却中的供给建筑不作为候选）。车上的货不丢：按 §2.1 收尾规则优先送给另一台缺同种原料的建筑，否则送回最近的仓储。放弃时发 `entity_updated`（`order=auto_haul_unreachable`，带中文 `reason` / `message`），并给该建筑发 `haul_unreachable` 告警（见 §6.7）——**但该建筑已有分拣器喂料时不发告警**（见上条）。机器人**到达**该建筑外圈后失败计数清零、该建筑的冷却删除、告警解除（仅规划出一条路径不解除，避免路通了但实际仍到不了时反复报警）。固定路线（`route`）模式不受影响：走不通时仍原地等待。

### 5.7 电力与能源

- `ray_receiver` 模式：`power` 只回灌电网（停止新光子增量，不清已有光子）、`hybrid` 先发电再转光子、`photon` 只产光子（需 `dirac_inversion`）。
- `set_energy_exchanger_mode`：`charge` 用盈余把空蓄电池充满，`discharge` 放电回电网，`standby` 不转换。
- 燃料型发电（`thermal_power_plant`、`mini_fusion_power_plant`、`artificial_star`）无可达燃料时为 `no_power/no_fuel`；`runtime.state` 反映刚结算完的 tick（最后一根燃料本 tick 用完但已发电仍显示 `running`）。
- 电网与储能充电统一记账，充入机甲/蓄电器/物流站的电量不会再计入玩家余额。

### 5.8 战争（蓝图、军工、舰队、任务群、战区）

设计背景见 [战争系统设计](战争系统设计.md)。

- 蓝图状态机：`draft → validated → prototype → field_tested → adopted → obsolete`。
  - `blueprint_create`：二选一 `base_frame_id` / `base_hull_id`；与公开蓝图或已有蓝图重名拒绝。
  - `blueprint_set_component`：只改 `draft` / `validated`；改型蓝图只能改 `allowed_variant_slots`。
  - `blueprint_validate`：返回结构化 `validation`（功率、体积、质量、刚性、热负荷、信号/隐形、维护、`hardpoint_mismatch` 等），`command_result.payload.validation.issues[]` 可直接展示。
  - `blueprint_finalize`：省略 `target_state` 走默认下一阶段；离开 `validated` 前必须校验通过。
  - `blueprint_variant`：父蓝图可为己方定型蓝图或公开蓝图，复制为新 `draft` 并记录 `parent_blueprint_id`。
- `queue_military_production`：工厂与部署枢纽都须己方、`running`；按 `components → assembly → ready` 推进，成品写入 `industry.deployment_hubs[].ready_payloads`。同蓝图连续生产有 `repeat_bonus_percent`，换蓝图有 `retool_ticks`。
- `refit_unit`：目标为同构 `fleet.id`，目标蓝图须同域同底盘/船体；单位离场翻修，完成后以同 ID 新蓝图返回。
- `deploy_squad` / `commission_fleet`：部署枢纽（公开的是 `battlefield_analysis_base`，需通电）须有足量 `ready_payloads` 且已解锁蓝图 `visible_tech_id`。
- `deploy_squad` 两种形态二选一：`member_ids`（把已有单位编成军团，同 `form_squad`）；或 `building_id` + `blueprint_id` [+ `count`，缺省 1，上限 300]（消耗地面/空中载荷，在枢纽旁空地生成 `count` 个真实世界单位并编成军团，`planet_id` 指向其他已加载行星时落在该星中心附近）。蓝图单位以平台模板（空中 `attack_drone`、带 vehicle/tracked/hover 组件 `scout`、其余 `mecha`）提供移速/视野/弹仓，HP、伤害、射程、射速、武器类别取蓝图运行时档案，护甲按域（空中 `air`，地面 `heavy`）；蓝图护盾不进入世界单位。全部校验通过后才扣载荷；`message` 为军团 ID，事件为每个单位的 `entity_created` 加一条 `squad_deployed`。`commission_fleet` 接受 `corvette` / `destroyer` 与己方 `space|orbital` 定型蓝图；传入已有 `fleet_id` 时追加蓝图栈并重算火力/护盾。
- `fleet_attack`：目标须在同一 `system_id`，`target_id` 取自目标行星 runtime 的 `enemy_forces[].id`。
- `fleet_move`：舰队须 `idle`，目标星系须与当前星系直连（按星图 k 近邻规则导出，每个星系连最近 2 个邻居）；固定 10 tick，期间 `transit` 非空、`state` 仍为 `idle`、不计入制轨评分，`fleet_assign` / `fleet_attack` / `fleet_disband` / 增援均被拒绝；到达发 `fleet_arrived`。
- 同一恒星系内敌对舰队每 tick 自动交火（集火最弱舰队，跃迁中不参战）。
- 任务群：`task_force_create`（默认 `hold`）；`task_force_assign`（`member_kind=squad|fleet`，成员从旧任务群迁移）；`task_force_set_stance`（`hold|patrol|escort|intercept|harass|siege|bombard|retreat_on_losses`，影响目标优先级、交战距离与撤退阈值）；`task_force_deploy` 至少给 `system_id` / `planet_id` / `position` / `frontline_id` / `ground_order` 之一，`ground_order=occupy|advance|hold|clear_obstacles|escort_supply`，`support_mode=none|fire_support|strike`，写入部署意图与前线命令，小队移动通过部署位置下达。
- 战区：`theater_define_zone` 的 `zone_type=primary|secondary|no_entry|rally|supply_priority`；带 `planet_id + position` 的区域会扫描敌情并发 `theater_zone_alert`（300 tick 冷却）。
- `blockade_planet`：任务群须含舰队；同步 `accepted` 只是入队，是否 `active` 取决于后续是否取得制轨优势。封锁生效时该行星的补给节点无法为敌方补给，计入 `planet_blockades[].interdicted_*`。

### 5.9 戴森与太空

- `launch_solar_sail`：可运行的 `em_rail_ejector`，本地已装 `solar_sail`；`count` 默认 1、最多 10，轨道参数须在发射器允许范围；进入发射器所在星系的 `space` runtime，每张帆独立 `entity_id`；失败分支照样扣帆但不生成轨道条目。`solar_sail_life` 每级 +300 tick 寿命（含已发射）。
- `launch_rocket`：`running` 的 `vertical_launching_silo`，本地已装 `small_carrier_rocket`；`layer_index` 默认 0、`count` 默认 1 最多 5；目标层须已有脚手架。每枚火箭 `rocket_launches += 1`，`construction_bonus = min(0.5, rocket_launches × 0.02)`，并把第一个 `coverage < 1` 的壳面推进 0.02。
- `build_dyson_node/frame/shell`：需 `dyson_component`；层不存在时自动补层，半径取 `orbit_radius` 或 `1.0 + 0.5 × layer_index`；frame 的两端节点须已存在。它们是实验性直连入口，不扣材料。
- `demolish_dyson`：`component_type=node|frame|shell`，只移除结构，退款估算写在 `entity_destroyed.payload.refunds`，不回写背包。
- `switch_active_planet`：目标须已发现、已加载、且有己方 `battlefield_analysis_base` 或 `executor`；只改调用者自己的焦点行星。

## 6. 查询接口

### 6.1 运维

**`GET /health`**（无需认证）：`{status, tick}`。

**`GET /metrics`**（无需认证）：`tick_count`、`last_tick_dur_ms`、`commands_total`、`sse_connections`、`queue_backlog`、`dropped_events`（EventBus 因消费过慢丢弃数）、`tick_p95_ms` / `tick_p99_ms`。

**`GET /audit`**：审计日志，默认只返回当前玩家。
- 参数：`player_id`、`issuer_type`、`issuer_id`、`action`（`command` / `victory`）、`request_id`、`permission`（命令类型）、`permission_granted`、`from_tick` / `to_tick`、`from_time` / `to_time`（RFC3339）、`limit`、`order`（`asc` 默认 / `desc`）。
- 响应：`{entries, count}`；记录含 `timestamp` / `tick` / `player_id` / `role` / `issuer_type` / `issuer_id` / `request_id` / `action` / `permission` / `permission_granted` / `permissions` / `details`。`action=command` 的 `details` 含 `command`、`status`、`code`、`message`、`stage`、`enqueue_tick`；`action=victory` 含 `winner_id` / `reason` / `victory_rule`（科研胜利另带 `tech_id`）。

### 6.2 玩家状态

**`GET /state/summary`**
- `tick`、`active_planet_id`（全局兜底行星）、`map_width` / `map_height` / `surface`；已宣判时 `winner` / `victory_reason` / `victory_rule`。
- `players`：所有玩家返回 `player_id` / `team_id` / `role` / `is_alive` / `dark_fog`（`{hostile: bool, hostile_until_tick: int}`，黑雾对该玩家的敌对状态，不敌对时 `hostile_until_tick=0`）；仅自己返回完整状态：`resources`、`permissions`、`focus_planet_id`、`mechas`、`tech`、`combat_tech`、`stats`（同 `/state/stats`）。
- `mechas`（仅自己，按 `unit_id` 排序）：每项 `{unit_id, planet_id, operator, alive, respawn_at_tick, position?, inventory, inventory_slots_used, inventory_slots_total, operate_range, concurrent_tasks, construction_active, construction_pending, job?}`；`operator=""` = 空闲，`position` 只在 `alive` 时给。`job` 是机甲当前的异步作业（`craft_item` / `mine_resource`），有作业时才下发：`{kind, recipe_id?, resource_id?, remaining_batches, state, paused?}`（`kind` = `craft` / `mine`，`state` = `running` 等，`paused=true` 表示被自动防御暂停、进度与预留原料都保留）；没有作业时整个字段省略。完整作业（含 `remaining_ticks` / `reserved_inputs`）仍走 `inspect` 的 `unit.mecha.job`。玩家的原始 `mechas` map 不下发。客户端按自己的 `issuer_id` 找 `operator` 相同的机甲。
- `tech`：`completed_techs`（`{tech_id: level}`）、`current_research`、`research_queue`、`total_researched`。研究条目字段：`tech_id` / `state` / `progress` / `total_cost` / `current_level` / `required_cost` / `consumed_cost` / `blocked_reason`（`waiting_lab` / `waiting_matrix` / `low_power` / `invalid_tech`）/ `speed_multiplier`（供电倍率，1 = 满速）/ `estimated_ticks_remaining` / `enqueue_tick` / `complete_tick`。矩阵 ID 统一为 `electromagnetic_matrix`、`energy_matrix`、`structure_matrix`、`information_matrix`、`gravity_matrix`、`universe_matrix`。
- `combat_tech`：`unlocked_techs` / `current_research` / `research_progress`。
- `resources` 只有 `energy` 一个字段（第 16 轮删除了 `minerals`）：它是电网结余的**只读展示**，不再参与建造/升级/发射的扣费。`resources.energy`、`/state/stats.energy_stats`、`/networks` 共用同一 tick 的 `PowerSettlementSnapshot`。

**`GET /state/stats`**：`player_id`、`tick`，以及：
- `production_stats`：`total_output` / `by_building_type` / `by_item` / `efficiency`。只统计本 tick 真实落库/落站的产出（配方产物与副产物、采集入库、轨道采集）；本 tick 无产出时归零；`efficiency` 是 `ProductionMonitor` 采样均值。
- `energy_stats`：`generation`（电网真实供电，含射线接收与储能放电）/ `consumption`（真实需求）/ `storage` / `current_stored`（储能建筑电量）/ `shortage_ticks`。
- `logistics_stats`：`throughput` / `avg_distance` / `avg_travel_time` / `deliveries`。
- `combat_stats`：`units_killed` / `units_lost` / `buildings_destroyed` / `buildings_lost` / `threat_level` / `highest_threat`。双边计数：受害方为玩家实体计损失，击杀方为不同归属玩家计击杀；击杀黑雾单位计 `units_killed`，摧毁黑雾巢穴计 `buildings_destroyed`（黑雾自身没有战损）；军团不单独计数（按成员单位计）。
- 生产、能源与威胁统计聚合所有已加载行星（同 tick 多行星短缺只计一次）。玩家不存在时返回零值结构。

**`GET /state/agent-briefing`**：agent/GUI 一站式态势。
- 参数：`alert_limit`（默认 20，受 `alert_history_limit` 限制）。
- 字段：`tick` / `active_planet_id` / `map_width` / `map_height` / `surface`；胜负字段；`self`（`player_id` / `team_id` / `role` / `is_alive` / `focus_planet_id` / `resources` / `mechas`（同 `/state/summary`，按 `unit_id` 排序）/ `tech{completed_count, completed_techs[], current_research, research_queue_len, total_researched}`）；`energy_stats` / `combat_stats`；`recent_alerts`；`fleets`（`fleet_id` / `system_id` / `formation` / `state` / `unit_count` / `target` / `in_transit` / `transit_to`）；`task_forces` / `theaters`；`enemy_forces`（传感器已确认敌情）；`available_commands`（按权限过滤的公开命令类型）。不泄露敌方 mechas/tech。

### 6.3 星图

**`GET /world/galaxy`**：`galaxy_id` / `name` / `width` / `height` / `discovered` / `distance_matrix`（未发现为 `-1`，顺序同 `systems`）/ `systems[]`（`position`、`star{type, mass_solar, radius_solar, luminosity_solar, temperature_k}`；未发现时 name 为空）。

**`GET /world/systems/{system_id}`**：`system_id` / `name` / `position` / `star` / `discovered` / `planets[]`（`kind`=`rocky|gas_giant|ice`、`orbit{distance_au, period_days, inclination_deg}`、`moon_count`）。

**`GET /world/systems/{system_id}/runtime`**：恒星系运行态。未发现只返回 `discovered=false`；无 `space` runtime 时 `available=false`。
- `solar_sail_orbit`：`player_id` / `system_id` / `total_energy` / `sails[]{id, orbit_radius, inclination, launch_tick, lifetime_ticks, energy_per_tick}`。
- `dyson_sphere`：`total_energy` / `layers[]{layer_index, orbit_radius, energy_output, rocket_launches, construction_bonus, nodes[], frames[], shells[]}`；节点 `latitude/longitude/energy_output/integrity/built`，框架 `node_a_id/node_b_id`，壳面 `latitude_min/latitude_max/coverage/energy_output`。
- `orbital_superiority`：`advantage_player_id` / `contest_intensity` / `last_reason`（`no_fleet_presence` / `orbit_contested` / `fleet_presence_margin`）/ `updated_tick`。
- `planet_blockades[]`：`planet_id` / `owner_id` / `task_force_id` / `status`（`planned|active|contested|broken`）/ `intensity` / `interdicted_supply` / `interdicted_transports` / `last_reason` / `updated_tick`。
- `active_planet_context`：当前焦点行星属于该系统时返回 `em_rail_ejector_count` / `vertical_launching_silo_count` / `ray_receiver_count` / `ray_receiver_modes`。
- `fleets[]`：己方舰队（字段见 `/world/fleets`）。
- `contacts[]`：情报接触，`level` = `unknown_signal|classified_contact|confirmed_type|fully_resolved`，另含 `classification` / `confirmed_type` / `strength_estimate` / `threat_level` / `signal_strength` / `lock_quality` / `jamming_penalty` / `missile_drift_risk` / `false_contact` / `sources[]`（`vision` / `active_radar` / `passive_em` / `infrared` / `signal_tower` / `recon_unit`）。强 ECM 目标可能产生 `false_contact=true`。
- `battle_reports[]`（最新在前，最多 12）：`battle_id` / `tick` / `fleet_id` / `target_id` / `fleet_firepower` / `enemy_firepower` / `fleet_missile_salvo` / `enemy_missile_salvo`（`fired/intercepted/penetrated/drifted/damage`）/ `fleet_damage`（`shield/armor/structure/subsystem`）/ `subsystem_hits[]` / `retreat_triggered` / `target_destroyed` 等。

**`GET /world/fleets`**：己方舰队数组（无则 `[]`）。**`GET /world/fleets/{fleet_id}`**：单舰队。字段：`fleet_id` / `owner_id` / `system_id` / `source_building_id` / `formation` / `state` / `units` / `weapon` / `weapons{direct_fire, missile, point_defense, electronic_warfare}` / `shield` / `armor` / `structure`（`level/max_level`）/ `subsystems`（`engine/fire_control/sensors/point_defense`，各含 `integrity`、`state=operational|degraded|disabled`、`effect`）/ `sustainment` / `target{planet_id, target_id}` / `transit{from_system_id, target_system_id, total_ticks, remaining_ticks}` / `last_attack_tick` / `last_battle_report`。

`sustainment`（舰队）：`current` / `capacity`（三类弹药 `ammo` / `shells` / `missiles`）/ `condition` / `cohesion` / `damage_penalty` / `retreat_recommended` / `shortages` / `sources[]`（`source_type = supply_station|supply_truck`）/ `last_resupply_tick` / `last_consumption_tick`。

### 6.4 行星

以下接口都按 `{planet_id}` 读取该行星自己的 runtime（不要求是焦点行星）。未发现行星只返回 `discovered=false` 与基础尺寸；已发现但 runtime 未加载时 `available=false` 或回退为静态地形。

**`GET /world/planets/{planet_id}`**：轻量摘要 `planet_id` / `system_id` / `name` / `discovered` / `kind` / `map_width` / `map_height` / `surface` / `tick` / `building_count` / `unit_count`（按可见性）/ `resource_count`。

**`GET /world/planets/{planet_id}/overview`**：全球缩略读模型。
- 参数：`step`（默认请求 100；服务端取不超过请求值的 face_size 最大约数，保证每格不跨面；N=816 时默认实际为 68）。客户端须使用响应中的实际 `step`。
- 字段：`step`、`cells_width = 3·(N/step)`、`cells_height = 2·(N/step)`、`terrain`（主导地形）、`visible` / `explored`（任一 tile 满足即 true）、`resource_counts` / `building_counts` / `unit_counts`，以及整星总数。

**`GET /world/planets/{planet_id}/scene`**：局部场景（附带弱 `ETag` 与 `Cache-Control: private, no-cache`，支持 `If-None-Match` 条件返回 `304 Not Modified`）。
- 参数：`x` / `y` / `width` / `height`（图集窗口，默认 160、最大 257，越界自动裁剪）；可选 `near_x` / `near_y` / `radius`（0..128，非零时中心须为有效地格，否则 400）返回跨面补片。
- 字段：`bounds`、`terrain`、`height`（可选 0..1，未探索为 0 或不下发）、`visible` / `explored`、`buildings`、`units`、`mecha_operators`（机甲单位 ID → 操作者，只含请求玩家自己档案里的非空绑定：3D 场景据此画 operator 名牌）、`resources`、`surface_patches[]{bounds, terrain, height, visible, explored}`（未探索地形为 `unknown`，资源只在已探索格返回；实体合并到主响应并去重），以及整星计数。
- `buildings` 为 `model.Building` 直出，按类型带子结构：`conveyor`（含 `blocked_ticks`，带上有货却连续没动出去的 tick 数）、`splitter`、`sorter`、`production`（含 `progress_fraction`、`pending_outputs`）、`fractionation`、`spray_coater`、`traffic_monitor`、`distributor`、`unit_queue`、`rally_point`、`mining_item`（采集建筑唯一开采的矿种）、`runtime.functions.collect{resource_kind, coverage_radius}` 等。
- `resources[]` 枯竭时带 `depleted: true`，仍保留输出。

**`GET /world/planets/{planet_id}/path?unit_id=&target_x=&target_y=&stop_range=`**：为己方单位规划地表最短路径。**目标格允许落在未探索区**：服务端是权威，寻路按真实地形/建筑阻挡做（只回路线，不回未探索区的地形细节），响应新增 `explored` 表示终点是否在玩家已探索范围内。`stop_range` 0..128（默认 0）；最多 512 步；非法参数或非己方单位 400。响应 `planet_id` / `surface` / `reachable` / `distance` / `explored` / `path`（含起点）/ `waypoints`（不含起点，按单位 `move_range` 切分，供分段展示）。目标被地形阻挡或不可达时 `reachable=false, distance=-1`；实际移动仍按权威障碍校验。
- 参数名是 `unit_id`（单位 ID，取自 `/state/summary` 的 `mechas[].unit_id` 或单位列表），**不是** `entity_id`：传 `entity_id` 会被当成空单位、回 400 `own unit required`（试玩报告 K）。

**`GET /world/planets/{planet_id}/inspect?entity_kind=&entity_id=|sector_id=`**：`entity_kind = building|unit|resource|sector`。返回 `planet_id` / `discovered` / `entity_kind` / `entity_id` / `title` 及对应 `building` / `unit` / `resource`。建筑与单位按可见性校验，不可见 404；资源在 runtime 未加载时回退静态地图。
- 目标 `entity_kind=building` 是采集建筑（采矿机 / 水泵 / 抽油机等）时，另返回 `mining_item`：这台建筑**唯一**开采的矿种（目录物品 ID，见 §5.1 的 `mining_item`）。非采集建筑为空。
- 目标 `entity_kind=building` 是分拣器时，另返回 `sorter_endpoints: {pick, drop}`（背面取货端 / 正面放货端）。每端：连上时给 `building_id` / `building_type` / `building_name` / `position` / `direction`（取货端 = 背面、放货端 = 正面）/ `steps`；没连上时给 `reason`，若扫描轴上有建筑（挡住的那个）再给 `blocker_id` / `blocker_type` / `blocker_name` / `blocker_position` / `steps`。`reason` 取值：`no_building`（3 格内没有建筑）、`not_owned`（不是自己的）、`blocked_by_sorter`（被分拣器挡住）、`splitter`（分流器不能当端点）、`conveyor_inactive`（传送带未运行）、`conveyor_rejects_side`（传送带不接受这一侧插入）、`no_port`（建筑没有对应方向的端口：取货要输出口、放货要输入口）、`no_storage`（建筑没有存储）。判定与真实搬运共用同一份实现（`sorterProbeEndpoint`），不会出现「诊断说连上、实际不搬」。最近一次实际搬运仍看 `building.sorter.last_transfer`。
- `runtime.state = no_power` 时 `state_reason` 为 `under_power`（已接网但分不到电）或 `power_no_connector` / `power_no_provider` / `power_out_of_range` / `power_capacity_full`；燃料型发电机为 `no_fuel`。
- `runtime.state = running` 时 `state_reason` 也可为 `output_blocked`：生产建筑的整批产出在**输出缓冲与产出预留段**两处都放不下（成品不再走输入缓冲，见 §5.1 的两条通道），本 tick 的批次保留待重试（建筑本身仍在 `running`，只是产物出不去）。此时 `production_alerts` 同时报 `output_blocked`；腾出空间（取出成品 / 接上传送带）后下一 tick 自动恢复，`state_reason` 清空（试玩 1014 层 04 P1）。**采集建筑**的 `output_blocked` 判据是「输出缓冲满且主库存也满」（它的主库存就是出货缓冲）。
- 射线接收站逐 tick 电力结算不在 inspect 中暴露，用 summary / stats / networks 验证。

**`GET /world/planets/{planet_id}/runtime`**：行星运行态。
- 通用：`planet_id` / `discovered` / `available` / `active_planet_id` / `tick` / `threat_level` / `last_attack_tick`。
- `combat_squads[]`（军团，命令容器）：己方始终返回，敌方仅在视野内返回。字段 `id` / `owner_id` / `planet_id` / `name` / `member_ids`（敌方军团只含可见成员）/ `state`（`idle|engaging`）/ `position`（领队位置）/ `order`（`idle|attack|defend|retreat|resupply`）/ `target`（敌方不返回）/ `last_order_tick`。血量、弹药、武器都在成员单位上；成员全灭时军团移除并发 `entity_destroyed`（`entity_type=combat_squad`）。
- `frontlines[]`：`type=outpost`，`status=secured|contested|destroyed`，含 `control` / `fortification` / `obstacle_level` / `supply_flow`。
- `ground_task_forces[]`：`ground_order`、`status`（`staging|contesting|securing|holding|clearing|supplying|blocked`）、`progress` / `pressure`、`orbital_support_mode` / `orbital_support_available` / `orbital_support_cooldown` / `orbital_support_blocked_reason`（`no_orbital_superiority` / `planetary_defense_screen` / `frontline_not_found`）。
- `logistics_stations[]`：`building_id` / `building_type` / `position` / `state`（含唯一站库 `inventory`、`slot_capacity` / `item_capacity` / `energy` / `energy_capacity` / `charge_per_tick` / `belt_ports`）/ `drone_ids` / `ship_ids`。
- `logistics_drones[]` / `logistics_ships[]`：`station_id`（归属站）/ `target_station_id` / `capacity` / `speed` / `status` / `position` / `target_pos` / `remaining_ticks` / `cargo` / `trip_kind` / `pickup_item_id` / `pickup_quantity` / `home_pos` / `returning` / `state_reason` / `energy_cost`；船另有 `current_planet_id`、`warp_*`、`warped`、`warp_item_spent`。
- `logistics_distributors[]`（`bot_ids` / `host_available` / `inventory`）与 `logistics_bots[]`（`position` / `home_pos` / `target_pos` / `target_kind` / `trip_kind` / `cargo` / `status` / `returning` / `energy_remaining`）。
- `construction_tasks[]`：`id` / `mecha_id`（下单时的发令者机甲，预留/暂停/扣料/退料都看它）/ `building_type` / `building_name`（中文名）/ `position` / `rotation` / `recipe_id` / `mining_item`（采集任务排产时定下的唯一开采矿种）/ `elevation`（传送带施工任务的目标层，0–4，omitempty；0 = 地面）/ `cost` / `state` / `wait_reason` / `queue_index` / `remaining_ticks` / `total_ticks` / `priority` / `error` / `materials_deducted` 等。`wait_reason` 解释任务为什么还没开工：`insufficient_materials`（缺料）、`executor_concurrent_limit`（该任务所属机甲的 `concurrent_tasks` 已满）、`region_concurrent_limit`（8×8 区域并发上限 `battlefield.construction_region_concurrent_limit` 已满）、`footprint_occupied`（施工已走完，但占地里还站着让不开的地面单位——占地外找不到可站立的空位，落成被推迟到它走开为止，此时任务仍是 `in_progress`）；开工后清空。排队不是失败——`build` 命令本身返回成功。
- `contacts[]`（同 system contacts）、`enemy_forces[]`（至少 `confirmed_type` 的接触：`id` / `type` / `position` / `strength` / `level` / `threat_level`；`id` 是 `fleet_attack` 与自动交战使用的目标 ID；hive 遗址见 `nest_ruins[]`）、`detections[]`（由 contacts 聚合的摘要）。行星传感器源 = 己方建筑（视野 / 雷达 / 信号塔）**加己方单位（含机甲）的车载传感器**（光学 + 红外 + 被动电磁，半径 = 单位 `vision_range`）——把机甲开到黑雾巢穴视野内即可让巢穴升到 `confirmed_type` 并出现在 `enemy_forces` 里（试玩报告 1010 阻断 C：此前只收集建筑传感器，`enemy_forces` 恒为空、黑雾不可见不可打）。

**`GET /world/planets/{planet_id}/networks`**：电网与管网，整体来自同一 tick 的 `PowerSettlementSnapshot`。
- `power_networks[]`：`id` / `owner_id` / `supply` / `demand` / `allocated` / `net` / `shortage` / `node_ids`。
- `power_nodes[]`、`power_links[]`（`kind` / `distance` / 端点位置）。
- `power_coverage[]`：`building_id` / `connected` / `reason` / `provider_id` / `network_id` / `demand` / `allocated` / `ratio` / `priority`；`reason` 与 `building_state_changed.reason` 同口径。
- `pipeline_nodes[]` / `pipeline_segments[]` / `pipeline_endpoints[]`（流量、压力、容量、`fluid_id`、`allowed_items`）。

### 6.5 战争

**`GET /world/warfare/blueprints`**：己方蓝图 `blueprints[]`：`id` / `owner_id` / `name` / `source` / `state` / `domain` / `base_frame_id` / `base_hull_id` / `parent_blueprint_id` / `allowed_variant_slots` / `components` / `validation{valid, limits, usage, issues[]}` / `allowed_actions`。不含公开预置蓝图。

**`GET /world/warfare/blueprints/{blueprint_id}`**：己方蓝图详情；未命中时回退公开预置蓝图（`source=preset`、`state=adopted`）。

**`GET /world/warfare/industry`**：
- `production_orders[]`：`factory_building_id` / `deployment_hub_id` / `blueprint_id` / `count` / `completed_count` / `status` / `stage`（`components|assembly|ready`）/ `stage_remaining_ticks` / `retool_ticks` / `repeat_bonus_percent` 等。
- `refit_orders[]`：`unit_id` / `unit_kind` / `source_blueprint_id` / `target_blueprint_id` / `remaining_ticks` / `repair_tier`（`field_repair|frontline_repair_station|overhaul`）。
- `deployment_hubs[]`：`building_id` / `planet_id` / `capacity` / `ready_payloads`。
- `supply_nodes[]`：只含补给站与补给车，`source_type` / `label` / `inventory{ammo, shells, missiles}` / `updated_tick`。

**`GET /world/warfare/task-forces`**：`task_forces[]`：`id` / `name` / `theater_id` / `stance` / `deployment` / `members[]`（`kind` / `entity_id` / `count` / `state` / `supply_status` / `repair_state`）/ `command_capacity`（`total` / `used` / `over` / 各项惩罚 / `sources[]`，来源 `command_center|command_ship|battlefield_analysis_base|military_ai_core`）/ `supply_status`（成员最差值聚合）。

**`GET /world/warfare/theaters`**：`theaters[]`：`id` / `name` / `zones[]`（`zone_type` / `system_id` / `planet_id` / `position` / `radius` / `hostile_count` / `alerted`）/ `objective`（`objective_type` / `system_id` / `planet_id` / `entity_id` / `description`）。

### 6.6 目录

**`GET /catalog`**：不可变展示元数据，数据来自 `server/data/*.yaml`（或 `game_data_dir`）。
- `buildings[]`：`id` / `name` / `category` / `subcategory` / `footprint` / `build_cost`（第 16 轮起只有 `items[]`：`{item_id, quantity}`，不再有 `minerals`/`energy`）/ `buildable` / `default_recipe_id` / `requires_resource_node` / `can_produce_units` / `unlock_tech`（由科技树反查）/ `combat_range`（战斗建筑）/ `power_range`（无线供电建筑）/ `runtime_params`（1 级运行时参数：`energy_consume` / `energy_generate` / `power_priority` / `footprint` / `connection_points[]` / `io_ports[]`，与建成实例的 `runtime.params` 同源，CLI `catalog building <id>` 用它显示耗电与 IO 口）/ `icon_key` / `color`。`automatic_piler` 以外的主线建筑均 `buildable=true`。
- `items[]`：`id` / `name` / `category` / `form` / `stack_limit` / `unit_volume` / `container_id` / `is_rare` / `mecha_fuel_energy` / 弹种分档 / `icon_key` / `color`。
- `recipes[]`：`id` / `inputs` / `outputs` / `byproducts` / `duration` / `energy_cost` / `building_types` / `tech_unlock` / `handcraft_allowed`。
- `techs[]`：`id` / `name` / `name_en` / `category` / `type` / `level` / `prerequisites` / `cost` / `unlocks` / `effects` / `leads_to`（桥接科技的后继方向）/ `max_level`。只返回公开科技；unlock ID 为 canonical ID；未落地的恒星系/终局配方解锁（如 `proliferator_mk3`、`thruster`、`photon_combiner`、`space_warper`）会被裁掉。**`cost` 是当前局 `battlefield.pace_research` 缩放后的实际成本**（与 `current_research.required_cost` / `total_cost` 同源，取整规则一致），UI 直接显示即可，不要再乘倍率。
- `research_pace`：当前局研究消耗倍率（`battlefield.pace_research` 的归一化值，缺省 1），仅作展示；判断"UI 显示的矩阵数是否够"永远用 `techs[].cost` / `current_research.required_cost`。
- `world_units[]`：`id` / `name` / `domain` / `runtime_class` / `public` / `production_mode` / `producer` / 生产时长 / 物料造价 `cost[]` / 补给参数 / `query_scopes` / `commands` / 战斗数值 `armor_class` / `weapon_class` / `attack` / `attack_range` / `attack_cooldown_tick` / `move_speed` / `max_hp`。是 `produce` 与 CLI 帮助的权威单位边界。
- `damage_coefficients`：`weapon_class(gun|cannon|missile|laser) → armor_class(light|heavy|structure|air|ship) → 系数`，缺项按 1.0。
- `warfare`：`base_frames[]` / `base_hulls[]`（`budgets` 含 `signal_capacity`）、`components[]`（含 `signal_load` / `stealth_rating`）、`public_blueprints[]`（`prototype` / `precision_drone` / `corvette` / `destroyer` 等，含 `deploy_command`、`visible_tech_id` 与结算同源战斗数值）。

**`GET /catalog/commands`**：公开命令结构目录，`model` 注册表是唯一事实源（同时驱动网关预校验）。
- `version`（1）、`commands[]{type, required_target_fields, required_payload_fields, optional_payload_fields, required_layer, constraints, schema}`、`command_schema`（`oneOf` 聚合 JSON Schema）。
- GUI 表单、CLI、agent、skill 应消费此目录，不另维护字段表。

### 6.7 事件、告警与调试

**`GET /events/snapshot`**：断线补拉。
- 参数：`event_types`（必填，逗号分隔或 `all`）、`after_event_id`（推荐）、`since_tick`、`limit`（默认 200）。
- 响应：`event_types` / `since_tick` / `after_event_id` / `available_from_tick` / `next_event_id` / `has_more` / `events[]`。事件按类型独立保留，高频事件不会挤掉 `command_result`。

**`GET /alerts/production/snapshot`**：产线告警补拉。
- 参数：`after_alert_id`（推荐）、`since_tick`、`active_only`（bool，可选）、`limit`（默认 `alert_history_limit`）。
- **排序**：仍成立（`active=true`）的条目在前，其后是已解除的历史条目；两组内都按「最近一次发生」tick（`last_tick`，未重复过回退 `tick`）**倒序**——最新告警永远排最前，客户端只取 `limit=50` 也能看到刚出现的 `haul_unreachable` / `belt_blocked`（试玩 1016 严重 1：旧实现按插入顺序从最老返回，新告警被挤出客户端视野）。
- **`active_only=true`**：只返回仍成立的条目（顶栏计数 / 警报条 / 地图红标 / 选中条提示用）。`limit` 只作用于过滤后的结果，不会被已解除的历史条目挤占；非布尔值返回 400。
- **分页**：`after_alert_id` 是上述顺序里的游标（返回它之后的条目）；`since_tick` 按「最近一次发生」tick 过滤（`last_tick >= since_tick`）；`has_more` / `next_alert_id` 与过滤后的结果一致。游标条目在 `active_only` 视图里恰好被解除时，仍按它在完整顺序里的位置继续，不会从头重拉。
- 响应：`available_from_tick` / `next_alert_id` / `has_more` / `alerts[]`（`alert_id = alert-<tick>-<building_id>-<alert_type>`、`tick`、`last_tick`、`repeat_count`、**`active`**、`resolved_tick`、`planet_id`、`building_id`、`building_type`、`alert_type`、`severity`、`message`、`metrics`、`details`）。
- **`active`（bool，始终出现）**：该告警当前是否仍成立。出现时 `true`；问题解除后变为 `false` 并写入 `resolved_tick`（解除的 tick，之后不再改写）。客户端应只显示/画标记 `active=true` 的条目——历史条目保留在快照里供复盘（试玩 1016 报告问题 2：旧实现只清内部状态，快照条目一直挂着冻结的 `last_tick`，带子恢复流动后红标也不消失）。同一建筑同类问题再次出现时复用原条目（`alert_id` 不变），`active` 恢复为 `true`、`resolved_tick` 清零。所有告警类型（`belt_blocked` / `power_shortage` / `input_shortage` / `output_blocked` / `backlog` / `throughput_drop` / `unit_spawn_blocked`）统一走这条规则。
- 同一行星同一建筑同类告警只保留一条，重复发生时刷新 `severity` / `metrics` / `details` 并累加 `repeat_count`。聚合键是 `planet_id + building_id + alert_type`：建筑 ID 只在行星内唯一，不同行星上的同 ID 建筑各自独立成立/解除。
- **`planet_id`（string，可选）**：告警所在行星。旧存档里的历史条目没有这个字段，缺省不出现。
- `GET /state/agent-briefing` 的 `recent_alerts` 只收 `active=true` 的条目（完整历史走本接口）。
- **建筑消失即解除**：建筑被拆除（命令即时 / 拆除作业完成）或被战斗摧毁时，它名下仍成立的全部产线告警同步变为 `active=false` 并写入 `resolved_tick`（试玩 1016 严重 3：旧实现只在建筑仍存在时结算，拆除后告警条会留下一条「建筑已不存在、地图没有红标、无法修复」的悬挂条目）。对应的 `entity_destroyed` 事件在 `resolved_alert_types` 里列出随之解除的告警类型（无则不出现）。
- `alert_type`：`throughput_drop` / `backlog` / `input_shortage` / `output_blocked` / `power_shortage` / `unit_spawn_blocked` / `belt_blocked` / `haul_unreachable` / `sorter_stalled`；采集建筑只产生 `output_blocked` 与 `power_shortage`。`unit_spawn_blocked` 由单位生产建筑（兵营/战车工厂）在出生点被占满、单位留在队列里等待时发出，message 写「出厂口被占满，『步兵』暂缓出厂等待空位」。生产建筑的 `output_blocked` 与 `runtime.state_reason` 同口径（输出缓冲 + 产出预留段都放不下），采集建筑则要求输出缓冲与主库存同时满，阻塞解除后告警随之停止。`belt_blocked` 指向**传送带格本身**：带上有货却连续 300 tick（`beltBlockedWarnTicks`）一件都没动出去（带尾对着空地、下游分拣器/建筑不收这个物品），message 写「传送带被堵，物品运不出去」，`details` 带 `position` / `queued_items` / `blocked_ticks`；货被取走或开始流动后解除——避免玩家把上游矿机的「产物阻塞」误当成根因（试玩 1016 报告 B1/U7）。`haul_unreachable` 指向**运输机器人到不了的建筑**：自动模式机器人连续多次找不到落点/路径后放弃该目标时发出，message 写「建筑 <id>：运输机器人到不了」，`details` 带 `unit_id` / `building_id` / `position`；同一建筑持续成立期间只发一次，机器人重新到达该建筑（或建筑被拆除）后解除。**已有分拣器喂料的建筑不报**（DSP 式布局里它们本来就被产线围死，机器人不派单也不报警，见 §5.6）。见 §5.6 运输机器人自动模式。

  `sorter_stalled` 指向**分拣器本身**（`building_id` / `building_type` 都是这台分拣器）：分拣器连续 300 tick（`sorterStallWarnTicks`，与 `belt_blocked` 同节奏）没能完成一次搬运时发出，message 写「分拣器 <id>：停工，物品送不到目标」。`details` 带 `position`（**分拣器自己**的坐标）、`building_id`（放货端落到的**目标建筑**，可能缺省）、`target_type` / `target_position`（**目标建筑**的类型与坐标）、`reason`：

  | reason | 含义 |
  | --- | --- |
  | `no_power` | 分拣器断电。第 19 轮起四种分拣器都耗电（`sorter_mk1/2` 1、`sorter_mk3`/`pile_sorter` 2 点/tick），没接电网或电网供电不足时 `runtime.state = no_power`、不搬运，这是产线断料最常见的根因 |
  | `not_running` | 分拣器未运行（暂停、故障 `error`、拆除作业中）。旧存档里的 `paused` 含义相同，客户端按同一文案显示 |
  | `pick_empty` | 取货端没有本分拣器认的货；**只在目标建筑确实因缺料停工**（`input_shortage` 判据）时才报，目标还够料时不刷噪音 |
  | `drop_blocked` | 放货端收不下（目标输入缓冲/主库存满、带子满）；**只在取货端确实有货时才报** |

  选路与 `settleSorters` 共用 `sorterBestRoute`：一次往返只走「取货端步数 + 放货端步数」最短的那一对端点，`reason` / `target_position` 对应实际尝试搬运的那条路线（四种分拣器的 `range` 都是 3，每个方向可能有多个候选端点）。停工计数存在分拣器自己的 `sorter.stall.stalled_ticks`（随快照落盘，读档后继续累计），不复用产线监控的采样计数。

  存在意义：自动运输机器人会跳过「已有分拣器喂料」的建筑（见 §5.6），分拣器一停那台机器就静默断料——机器人不会来救，告警条也不会有任何条目。分拣器**成功转移一件**（`sorter.last_transfer.tick` 前进到当前 tick）即解除；分拣器被拆除/摧毁时与其它告警一样随建筑解除。往返周期内正常的等待（`next_trip_tick` 未到）不累计停工时长；端点缺失（刚放下还没接好）也不累计。

**`POST /save`**（仅 admin）：请求 `{reason?}`；响应 `ok` / `tick` / `saved_at` / `path` / `trigger`。只覆盖当前 `save.json`，写盘失败 500。

**`POST /replay`**：基于最近快照重放命令日志做一致性校验。
- 请求：`from_tick`（0 时取 `to_tick`）、`to_tick`（0 时取当前 tick，不可超过当前）、`step`（只重放到 `from_tick`）、`speed`（ticks/s，0 不节流）、`verify`。
- 响应：`snapshot_tick` / `replay_from_tick`（= 快照 tick + 1）/ `replay_to_tick` / `applied_ticks` / `command_count` / `duration_ms` / `digest` / `drift_detected`；`verify=true` 时另有 `result_mismatch_count`、`snapshot_digest`；`notes` 可选。`digest` 含实体/资源计数、`space_entity_counter`、太阳帆计数与能量、`hash`。

**`POST /rollback`**（仅 admin）：请求 `{to_tick}`（0 为当前 tick，不可超过当前）。响应同 replay 的计数与 `digest`，另含 `trimmed_command_log` / `trimmed_event_history` / `trimmed_alert_history` / `trimmed_snapshots`。

**`POST /admin/advance`**（仅 admin，多人对局另有门禁）：狂飙模式——暂停定时节奏，连续结算 tick 直到目标 tick 或命中停止条件，然后按原速率恢复。

```json
{ "ticks": 500,
  "stop_on": { "game_over": true, "under_attack": true, "critical_alert": false } }
```

- `ticks` 与 `to_tick` **必须且只能给一个**（`to_tick` 必须大于当前 tick，`ticks` 必须为正）；两者都给或都不给 → `400`；未知字段 → `400`。
- `stop_on` 三项**默认全开**，只有显式传 `false` 才关闭：`game_over`（对局宣判结束）、`under_attack`（我方建筑/单位受到伤害或被摧毁；拆除与太阳帆寿终不算）、`critical_alert`（**快进开始后新出现的**高价值产线告警：缺电 `power_shortage`（含欠压停机）、缺料停工 `input_shortage`）。
  - 常态产线告警刻意排除，它们不该打断「一路狂奔」：`output_blocked`（产物阻塞）、`throughput_drop`（产能下降）、`backlog`（堆积升高）、`unit_spawn_blocked`（出厂口被占满）、`belt_blocked`（传送带被堵）、`haul_unreachable`（运输机器人到不了）、`sorter_stalled`（分拣器停工）。
  - 快进开始前就已经成立的高价值告警（同一建筑同一类型）不算「新出现」，不会触发；只有快进期间新冒出来的才停下（`go test ./internal/gamecore/ -run TestAdvanceCriticalAlert` 覆盖）。
- 「我方」口径 = 发起者所属玩家；发起者不在本局玩家表里（纯 admin 账号）时退回本局所有非 bot 玩家。
- 多人门禁：本局非 bot 玩家多于发起者一人时，只有 `role=admin` 能快进，否则 `403` 并在 `error` 里说明原因（快进会一次性推进全局时间线，其他人类玩家没有叫停机会）。
- 响应 `200`：`start_tick` / `end_tick` / `stopped_reason` / `detail` / `elapsed_ms` / `ticks_per_sec`。`stopped_reason` ∈ `reached` / `game_over` / `under_attack` / `critical_alert` / `cancelled`。
- 同时只允许一个快进：已有快进在跑时再调返回 `409`。
- 快进期间查询接口照常可用（世界读锁按 tick 释放）；高频事件被降采样（见 §7），结束时发一条 `fast_forward_finished`。
- 快进只改「什么时候跑 tick」，不改「tick 怎么跑」：每个 tick 照常处理命令队列、发事件、写快照，因此快进前后存读档与回放口径不变（`go test ./internal/gamecore/ -run TestAdvance` 覆盖）。

**`POST /admin/advance/cancel`**（仅 admin）：取消进行中的快进。响应 `{cancelled}`；没有快进时 `cancelled=false`（不是错误，客户端可能在上一次快进刚好结束时按下取消）。被取消的快进以 `stopped_reason=cancelled` 正常返回。


### 6.8 对局管理

**`GET /games/current`**：任意登录玩家可调。
- `map_seed`、`enemy_difficulty`、`victory_mode`、`max_tick_rate`（**实际调度速率**：`server.tick_rate_override` 非 0 时报覆盖值，否则报存档/新局的 `battlefield.max_tick_rate`）、`active_planet_id`、`tick`、`started_at`。
- `origin`：本 session 的来源，`new`（开新局 / 启动新建）、`resume`（进程重启后从 `data_dir` 恢复同一局）、`checkpoint`（热加载存档点）。客户端据此区分「同一局重连」（resume）与「换局」（new / checkpoint，需清缓存：实体 id 会复用）。
- `source_checkpoint`：本局的来源存档点名（随存档持久化，重启后仍在），不是从存档点读出来的局省略。
- `players[]`：`player_id` / `role` / `team_id` / `bot` / `is_alive` / `focus_planet_id`（不含 key）。
- `victory`：`{declared, winner_id?, team_id?, reason?}`；`status`：`running|finished`。
- `settlement`（仅 finished）：宣判瞬间冻结，随存档持久化。`winner_id` / `team_id?` / `reason` / `victory_rule` / `tech_id?` / `start_tick`（0）/ `declared_tick` / `duration_ticks` / `players[]`（按 `player_id` 排序，`is_alive` / `winner?` / 双边战损）。

**`POST /games/new`**（仅 admin）：热重置，丢弃当前对局开新局。

```json
{
  "map_seed": "seed-42",
  "enemy_difficulty": "off",
  "victory_mode": "sandbox",
  "players": [
    { "player_id": "p1", "key": "key_a", "role": "admin" },
    { "player_id": "p2", "key": "key_b", "team_id": "team-b", "bot": "normal",
      "bootstrap": { "items": [{ "item_id": "frame_material", "quantity": 6 }, { "item_id": "circuit_board", "quantity": 20 }] } }
  ]
}
```

- `map_seed` 可选（缺省随机）；地图拓扑沿用启动时的 map 配置，未知字段 400。
- `enemy_difficulty` / `victory_mode` / `players[].role` / `players[].team_id` / `players[].bot` / `players[].bootstrap` 都**缺省继承启动配置**（battlefield 全字段 + 同名玩家的 permissions / bootstrap），只有请求里显式给出的字段才覆盖。所以从大厅开的遭遇战新局会带上 `bot_first_attack_tick`、`dark_fog_calm_ticks`、`time_limit_ticks`、`pace_*` 与双方的开局物资包（`bootstrap.items`）；不传 `bootstrap` 时沿用同名玩家的配置（`config-skirmish.yaml` 里 p1/p2 都是同一份物资包）。
- `players` 必填非空，`player_id` / `key` 必填且唯一；`role=admin|commander|observer`；`team_id` 缺省同名玩家配置，再缺省 `player_id`；`bot=easy|normal|hard`（空为人类，bot 走同一命令接口）；`bootstrap` 结构同 `config.yaml` 的 `players[].bootstrap`。
- 语义：校验通过后先写新局 `meta.json` / `save.json`（失败 500，旧局不变）再原子切换；旧 key 立即 401，旧 SSE 被断开；并发请求串行执行，后到者覆盖。进程级配置不变。
- 响应 `201`，结构同 `GET /games/current`（`tick=0`）。客户端须用新 key 重新登录、重新订阅 SSE 并全量拉取状态。

### 6.9 命名存档点

试玩加速：开局从某个命名存档点读档，跑一段后行为符合预期就存成新的存档点，下次从这里继续。
存档点目录 `server.checkpoint_dir`（每个存档点一个子目录：`meta.json` + `save.json` + `manifest.json`）；未配置时三个接口都返回 `503`。存档点目录只读，读档不会改写它；当前对局的 `data_dir` 才是可写存档。

名字规则：`^[a-z0-9][a-z0-9-]{0,63}$`；以 `bug-` 开头的存档点 `kind=bug`，其余 `kind=regression`。

**`GET /checkpoints`**：任意登录玩家可调。
- 响应：`checkpoint_dir` / `source`（当前对局的来源存档点名，新局与启动新建为空）/ `checkpoints[]`。
- `checkpoints[]` 是 manifest 摘要 + `stale`（存档点的 `commit` 与当前二进制不同，或任一方 `dirty`）；读不出 manifest 的目录只带 `name` 与 `error`。

**`POST /checkpoints`**（仅 admin）：把当前对局固化成命名存档点。

```json
{
  "name": "base-ok",
  "note": "开局 20 分钟后",
  "replace": false,
  "contract": { "checks": [ { "kind": "tick_gte", "tick": 1000 }, { "kind": "item_gte", "player": "p1", "item_id": "iron_ingot", "n": 5 } ] }
}
```

- `name` 必填（规则同上）；同名已存在且未给 `replace` → `409`，`replace:true` 覆盖。
- `contract` 可选，创建瞬间在服务端评估：**regression 存档点有任一谓词未通过就整体拒绝**（`400`，`contract_report` 带逐条 `actual`/`detail`），**bug 存档点只记录结果照存**。
- 响应 `201`，是列表里的同构条目（manifest + `stale`）。manifest 含 `name` / `kind` / `parent`（当前对局的来源存档点名，新局为空）/ `tick` / `map_seed` / `players[]`（`player_id` / `role` / `key`，测试员用它登录）/ `commit` / `dirty`（来自二进制构建信息 `vcs.revision` / `vcs.modified`）/ `created_at` / `note` / `contract` / `contract_report`。

谓词词表（每条可选 `player` 字段；缺省针对全体玩家，任一玩家满足即通过）：

| kind | 字段 | 含义 |
| --- | --- | --- |
| `tick_gte` / `tick_lt` | `tick` | 当前 tick 与给定值比较 |
| `game_not_finished` | — | 对局未宣判结束 |
| `player_alive` | — | 玩家存活 |
| `tech_researched` | `tech_id` | 已完成该科技（等级 > 0） |
| `research_in_progress` | `tech_id`（可选） | 该玩家当前有进行中的研究（`tech.CurrentResearch.state=in_progress`）；给了 `tech_id` 时还要求正在研究的就是它（`actual` 写实际在研究的 `tech_id`，没有进行中的研究时 `actual=false`） |
| `building_count_gte` | `type`, `n` | 存活建筑数 >= n |
| `building_running_gte` | `type`, `n` | 存活且 `runtime.state=running` 的建筑数 >= n（断电 `no_power`、停工 `paused`/`idle`、出错 `error` 都不算；试玩报告 1013 第 5 节：`building_count_gte` 放过了一座整局没电的研究站） |
| `unit_count_gte` | `type`, `n` | 存活单位数 >= n（含机甲 `executor`） |
| `unit_near` | `position`, `radius`, `type?`, `n` | 该玩家在 `position` 半径 `radius` 内（cube-sphere 图距）的存活单位数 >= n；`type` 为空时数所有单位（含机甲）。用于断言「军团确实开到了巢穴外」这类位置契约 |
| `item_gte` | `item_id`, `n` | 玩家可用物资 >= n |
| `building_item_at_gte` / `building_item_at_lt` | `position`, `item_id`, `n` | 该落点（锚点格）上玩家建筑的该物品 >= n / < n（按落点而不是建筑 ID 定位，重建后 ID 会变） |
| `building_item_gte` | `type`, `item_id`, `n` | 玩家该类存活建筑库存里该物品总数 >= n |
| `building_no_alert_since` | `position`, `alert_type?`, `tick` | 该落点建筑自 tick 起没有**仍成立**的该类生产告警（已解除的历史条目不计数；同一条目复用时按首次出现 tick 判） |
| `building_alert_since` | `position`, `alert_type`, `tick` | 与上一条相反：该落点建筑自 tick 起确实出现过至少 1 条**此刻仍成立**的该类生产告警（`actual` 是条数）。用于断言「这种告警真的会发出来」，例如 `cp-haul-unreachable` 的 `haul_unreachable` |
| `no_alert_since` | `alert_type`, `tick`, `type?` | 自 tick 起没有该类型的生产告警（`type` 非空时只看该建筑类型；全局口径，不做「或」展开） |
| `research_progress_gte` | `tech_id?`, `n` | 进行中的研究进度 >= n（证明研究在推进，不是卡在 `waiting_matrix`） |
| `dark_fog_hostile` | `bool` | 黑雾对该玩家是否敌对 |
| `dark_fog_calmed` | `tick` | 自 `tick` 起该玩家出现过 `dark_fog_calmed` 事件（冷静期到期恢复中立）。与 `dark_fog_hostile=false` 配合可证明「是冷静期结算出来的中立」，而不是读档前就没敌对；`actual` 是事件条数 |
| `enemy_attack_seen` | `bool` | 该玩家是否已被**敌方玩家**造成过伤害/损失（黑雾偷袭不算） |
| `mecha_count_gte` | `n` | 该玩家名下的机甲档案数 >= n（按档案计数，阵亡待复活的机甲也算；第 21 轮） |
| `mecha_operator_count` | `operator`, `n` | 绑定到该操作者（`issuer_id`）的机甲数**恰好** = n；`operator` 为空串表示空闲机甲。用相等而不是 >=，多绑一台同样是坏层 |

「玩家可用物资」口径：玩家所有机甲背包之和（`PlayerState.Mechas[*].Inventory`，采矿 / 手搓 / 战利品都落这里，也是 transfer / build 的扣料来源）。第 21 轮背包从玩家挪到机甲档案上，`item_gte` 仍按全部机甲求和；玩家级资源池只剩 `resources.energy`（电网结余的只读展示）。

**`POST /checkpoints/{name}/load`**（仅 admin）：热加载存档点。
- 按存档内的 `battlefield` / `players` 与固化的地图拓扑重建对局，写入 `data_dir` 作为当前局存档，原子替换当前对局（与 `POST /games/new` 同样的互斥与 autosave 处理）。
- 响应 `200`：`manifest` / `warnings[]`（`stale` 时给出警告但**仍然加载**）/ `game`（结构同 `GET /games/current`，`started_at` 是新 Session 的创建时间）。
- 来源存档点名写进 `data_dir` 的 `meta.json`（`source_checkpoint`），重启进程后再存档点，`parent` 仍指向它。
- 与 `/games/new` 不同：**玩家 key 不变**，SSE 连接会被断开（旧 Session 关闭），客户端重新订阅并全量拉取即可。


## 7. SSE `GET /events/stream`

- 参数：`event_types`（必填，逗号分隔或 `all`），只推送显式订阅的类型。
- 帧：`event: connected` + `data: {"player_id":"p1","event_types":[...]}`；之后 `event: game` + `data: <GameEvent>`。
- 心跳：每 25 秒一行注释 `: ping`；超过约 3 个周期无字节应主动重连。
- `/games/new` 成功后旧连接被服务端断开。
- 命令类客户端至少订阅 `command_result`。

GameEvent：

```json
{ "event_id": "evt-123-1", "tick": 123, "event_type": "command_result", "visibility_scope": "p1",
  "payload": { "request_id": "req-001", "command_index": 0, "command_type": "build", "status": "executed", "code": "OK", "message": "construction task c-1 queued at (10,12)" } }
```

### 事件类型

| 类型 | payload 要点 |
| --- | --- |
| `command_result` | `request_id` / `command_index` / `command_type` / `status` / `code` / `message`；蓝图命令可带 `validation` |
| `entity_created` / `entity_updated` / `entity_destroyed` | 实体 ID 与类型；`entity_destroyed` 带 `entity_kind`（`unit` / `building` / `enemy_force` / `fleet` / `combat_squad` / `logistics_drone` / `logistics_bot` / `dyson_component` / `solar_sail`）和 `entity_type`（具体类型，如 `wind_turbine`、`soldier`、`hive`），战斗摧毁带 `owner_id` / `killed_by` / `source`，可带 `reason`（如 `shot_down`、`demolish`）、`refunds` |
| `entity_moved` | `path` / `arrived` |
| `damage_applied` | `damage`（实际 HP 伤害）、`shield_absorbed` / `shield_remaining`（护盾） |
| `building_state_changed` | `building_id` / `building_type` / `prev_state` / `next_state` / `prev_reason` / `reason`；病因变化而状态不变时也发；维护故障带 `cause`；可带 `unit_queue` / `rally_point` / `splitter` |
| `resource_changed` | 资源与背包变化；同 tick 的 `energy` 为最终结算值；机甲任务带 `entity_id` / `items` / `job_kind` / `completed_batches` |
| `mecha_state_changed` | 仅拥有者；`entity_id` + 完整 `mecha` + `move_range` / `attack` / `defense` / `attack_range`；加燃料带 `fuel_item_id` / `fuel_used`；电网充电带 `charging_building_id` / `charging_network_id` / `grid_charge` |
| `tick_completed` | `tick` / `duration_ms` |
- `production_alert` | `alert`（同告警快照）。同一建筑同一类问题只在出现时发一次，持续存在时每 3000 tick 提醒一次，解除后再出现（距上次满 `alert_cooldown_ticks`）才重新发。**采集建筑（采矿机/抽水机等）满仓同样走这条规则**：`output_blocked` 只在开始堵塞时报一次，之后每 3000 tick 提醒一次，不会每采样周期刷屏 |
| `traffic_monitor_alert` | `building_id` / `planet_id` / `target_belt_id` / `state` / `alert_active` / `items_per_tick` / `minimum_items_per_tick` / `tick` |
| `construction_paused` / `construction_resumed` | 施工任务状态 |
| `research_completed` | 科技 ID；`mission_complete` 完成时先于 `victory_declared` |
| `victory_declared` | `winner_id` / `reason` / `victory_rule` / `declared_tick`（宣判 tick），团队胜带 `team_id`，科研胜带 `tech_id` |
| `threat_level_changed` / `loot_dropped` | 威胁等级；战利品 |
| `rocket_launched` | `building_id` / `system_id` / `layer_index` / `count` / `rocket_launches` / `construction_bonus` / `layer_energy_output` |
| `squad_deployed` | `squad_id` / `squad`（伴随 `entity_created`） |
| `fleet_commissioned` / `fleet_assigned` / `fleet_attack_started` / `fleet_move_started` / `fleet_arrived` / `fleet_disbanded` | 舰队生命周期；`fleet_move_started` 带 `from_system_id` / `to_system_id` / `total_ticks` |
| `missile_salvo_fired` / `point_defense_intercept` / `battle_report_generated` | 太空战细节；战报结构同 `battle_reports[]` |
| `orbital_superiority_changed` | `system_id` / `advantage_player_id` / `contest_intensity` / `reason` |
| `theater_zone_alert` | `theater_id` / `zone_type` / `planet_id` / `position` / `radius` / `hostile_count` |
| `supply_line_disrupted` | 预留；封锁拦截计数目前只在 `planet_blockades[]` 中 |
| `dark_fog_provoked` | 全员可见；`player_id` / `until_tick`：黑雾开始对该玩家敌对 |
| `dark_fog_calmed` | 全员可见；`player_id`：黑雾对该玩家恢复中立 |
| `enemy_wave_incoming` | 全员可见；只在有敌对玩家时发；`nest_id` / `planet_id` / `from` / `count`（本波单位总数）/ `guards`（守军补员数）/ `raiders`（进攻队数量，受 `raidWaveCap`/`raidUnitCap` 限制）/ `level` / `threat` / `wave_tick` / `unit_speed` / 目标信息；只补守军的波次不发 |
| `enemy_nest_destroyed` | 全员可见；`nest_id` / `position` / `level` / `killed_by` / `killer_owner` / `source` / `drops[]` / `threat_meter` |
| `fast_forward_finished` | 全员可见；狂飙模式（`POST /admin/advance`）结束：`start_tick` / `end_tick` / `stopped_reason` / `detail` / `elapsed_ms` / `ticks_per_sec`。客户端收到后做一次全量刷新 |

## 8. 关键概念与事实源

- **焦点行星与全局默认行星**：`players[pid].focus_planet_id` 决定该玩家命令的默认落点；`active_planet_id` 只是冷启动兜底。所有已加载行星都在模拟。
- **同一事实源**：summary 的 `resources.energy`、stats 的 `energy_stats`、`/networks` 共享 `PowerSettlementSnapshot`；产出统计（含采集入库）共享 `ProductionSettlementSnapshot`。不同接口之间不会出现中途值分叉。
- **异步命令**：`accepted` ≠ 成功；以 `command_result` 为准，建造再看 `entity_created` 与 `building_state_changed`。
- **分拣器建造回执预判**：`build` 分拣器成功排队时，回执追加当前两端的预判（例：「；取货端：b-55 电弧熔炉（西 1 格），放货端：未连上——东侧 1 格是分拣器 b-181，挡住了」；两端都连上时只写「取货端：b-55 电弧熔炉，放货端：b-105 补给站」）。预判按下单时的世界状态计算，**同玩家排队中 / 建造中的施工任务也计入**（写成「电弧熔炉（施工中，任务 c-7）」）。预判不模拟供电：假定排队中的建筑落成后处于运行状态。
- **可见性**：单位与敌方小队受战争迷雾约束；inspect 不可见返回 404；scene 未探索格不下发地形高度与资源。
- **持久化一致性**：存档、回放、回滚都保留 space runtime、战斗 runtime、机甲任务、配送器、分馏随机状态、结算报告；回放 `digest` 用于校验一致性。

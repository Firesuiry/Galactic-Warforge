package gamecore

import (
	"encoding/json"
	"reflect"
	"testing"

	"siliconworld/internal/model"
	"siliconworld/internal/snapshot"
)

func mechaTestWorld() (*model.WorldState, *model.Unit) {
	ws := newPowerTestWorld()
	ws.Tick = 20
	unit := model.UnitStats(model.UnitTypeExecutor)
	unit.ID, unit.OwnerID, unit.Type = "executor", "p1", model.UnitTypeExecutor
	unit.Position = model.Position{X: 1, Y: 1}
	ws.Units[unit.ID] = &unit
	ws.TileUnits[model.TileKey(1, 1)] = []string{unit.ID}
	registerMecha(ws, "p1", &unit)
	return ws, &unit
}

// mechaTestWorldFar 返回一张更大的地图（细分网格后距离类数值 ×3，24×16 的
// 最小测试面放不下"射程外但可走到"的目标；普通 mechaTestWorld 保留给
// 贴脸场景，避免改动大量既有用例的坐标）。
func mechaTestWorldFar() (*model.WorldState, *model.Unit) {
	ws := model.NewWorldState("p1", 32)
	ws.Players["p1"] = &model.PlayerState{
		PlayerID:  "p1",
		IsAlive:   true,
		Resources: model.Resources{Energy: 20},
	}
	ws.Tick = 20
	unit := model.UnitStats(model.UnitTypeExecutor)
	unit.ID, unit.OwnerID, unit.Type = "executor", "p1", model.UnitTypeExecutor
	unit.Position = model.Position{X: 1, Y: 1}
	ws.Units[unit.ID] = &unit
	ws.TileUnits[model.TileKey(1, 1)] = []string{unit.ID}
	registerMecha(ws, "p1", &unit)
	return ws, &unit
}

func mechaAttackCommand(id string) model.Command {
	return model.Command{Type: model.CmdAttack, Target: model.CommandTarget{EntityID: "executor"}, Payload: map[string]any{"target_entity_id": id}}
}

func TestPlayerMechaAttackConsumesEnergyAndRejectsAtomically(t *testing.T) {
	ws, unit := mechaTestWorld()
	enemy := model.UnitStats(model.UnitTypeSoldier)
	enemy.ID, enemy.OwnerID = "enemy", "p2"
	enemy.Position = model.Position{X: 2, Y: 1}
	ws.Units[enemy.ID] = &enemy
	core := &GameCore{}
	res, _ := execCommand(core, model.CmdAttack, ws, "p1", mechaAttackCommand(enemy.ID))
	if res.Code != model.CodeOK || enemy.HP != 82 || unit.Mecha.Energy != 92 {
		t.Fatalf("attack=%+v target=%+v mecha=%+v", res, enemy, unit.Mecha)
	}
	unit.Mecha.Energy = 7
	ws.Tick += unit.AttackCooldownTick
	res, events := execCommand(core, model.CmdAttack, ws, "p1", mechaAttackCommand(enemy.ID))
	if res.Code != model.CodeInsufficientResource || enemy.HP != 82 || unit.Mecha.Energy != 7 || len(events) != 0 {
		t.Fatalf("failed attack mutated state: %+v", res)
	}
	// 射程外：不再直接拒绝，而是自动靠近（实时路径），随后按冷却开火。
	// 细分网格后机甲射程 ×3（4→12），(1,1)→(7,7) 的图距只有 12，换成更远处。
	unit.Mecha.Energy = 50
	enemy.Position = model.Position{X: 23, Y: 15}
	before := unit.Position
	res, _ = execCommand(core, model.CmdAttack, ws, "p1", mechaAttackCommand(enemy.ID))
	if res.Code != model.CodeOK || !unit.HasPath() || unit.Position != before {
		t.Fatalf("out-of-range attack must approach, not teleport: %+v %+v", res, unit.Position)
	}
	for i := 0; i < 200 && ws.SurfaceDistance(unit.Position, enemy.Position) > unit.AttackRange; i++ {
		ws.Tick++
		settleUnitMovement(ws)
	}
	if ws.SurfaceDistance(unit.Position, enemy.Position) > unit.AttackRange {
		t.Fatalf("mecha never closed to attack range: %+v -> %+v", unit.Position, enemy.Position)
	}
}

// 机甲移动与普通单位同语义：一条命令下达整条路径，按移速逐 tick 推进；
// 起步按整条路径扣能，能量不足整条拒绝（原子性）。
func TestPlayerMechaMovementConsumesPathEnergyAndRejectsAtomically(t *testing.T) {
	ws, unit := mechaTestWorld()
	core := &GameCore{}
	dest := model.Position{X: 4, Y: 1}
	unit.Mecha.Energy = 2
	cmd := model.Command{Type: model.CmdMove, Target: model.CommandTarget{EntityID: unit.ID, Position: &dest}}
	res, _ := execCommand(core, model.CmdMove, ws, "p1", cmd)
	if res.Code != model.CodeInsufficientResource || unit.Position.X != 1 || unit.Mecha.Energy != 2 {
		t.Fatalf("invalid movement mutated state: %+v", res)
	}
	unit.Mecha.Energy = 3
	res, _ = execCommand(core, model.CmdMove, ws, "p1", cmd)
	if res.Code != model.CodeOK || unit.Position != (model.Position{X: 1, Y: 1}) || unit.Mecha.Energy != 0 || !unit.HasPath() {
		t.Fatalf("movement not metered as a real-time path: %+v, %+v", res, unit)
	}
	// 起步时核心 0 能，途中每格耗 1 能；被动回能只在 tick%4==0 补 1 点，
	// 所以走 3 格要跨 4 个回能 tick 才有能量。这里给足 tick 数。
	for i := 0; i < 80 && unit.HasPath(); i++ {
		ws.Tick++
		settleMechas(nil, ws)
		settleUnitMovement(ws)
	}
	if unit.Position != dest {
		t.Fatalf("mecha never reached %+v, at %+v", dest, unit.Position)
	}
}

func TestPlayerMechaRefuelingUsesRealInventoryAndRetainsFuelRemainder(t *testing.T) {
	ws, unit := mechaTestWorld()
	player := ws.Players["p1"]
	starterMecha(ws, player.PlayerID).Inventory = model.ItemInventory{model.ItemCoal: 8, model.ItemAntimatterFuelRod: 1}
	unit.Mecha.Energy = 50
	core := &GameCore{}
	refuel := func(item string, n int) model.CommandResult {
		res, _ := execCommand(core, model.CmdRefuelMecha, ws, "p1", model.Command{Type: model.CmdRefuelMecha, Target: model.CommandTarget{EntityID: unit.ID}, Payload: map[string]any{"item_id": item, "count": n}})
		return res
	}
	if res := refuel(model.ItemCoal, 8); res.Code != model.CodeOK {
		t.Fatal(res)
	}
	if unit.Mecha.Energy != 100 || starterMecha(ws, player.PlayerID).Inventory[model.ItemCoal] != 6 {
		t.Fatal("refueling should only consume two coal")
	}
	if res := refuel(model.ItemCoal, 1); res.Code != model.CodeInvalidTarget || starterMecha(ws, player.PlayerID).Inventory[model.ItemCoal] != 6 {
		t.Fatal("full core consumed fuel")
	}
	unit.Mecha.Energy = 0
	if res := refuel(model.ItemAntimatterFuelRod, 1); res.Code != model.CodeOK {
		t.Fatal(res)
	}
	if unit.Mecha.Energy != 100 || unit.Mecha.FuelEnergy != 900 || starterMecha(ws, player.PlayerID).Inventory[model.ItemAntimatterFuelRod] != 0 {
		t.Fatalf("lost fuel energy: %+v", unit.Mecha)
	}
	unit.Mecha.Energy = 80
	if res := refuel(model.ItemCoal, 1); res.Code != model.CodeInvalidTarget {
		t.Fatal("allowed refuel with stored fuel")
	}
	// mechaTestWorld 的 tick 停在 20（20%4==0，正好是回能 tick），
	// 所以这一 tick 燃料 +10 与被动 +1 同时结算。
	settleMechas(nil, ws)
	if unit.Mecha.Energy != 91 || unit.Mecha.FuelEnergy != 890 {
		t.Fatalf("fuel did not replenish core: %+v", unit.Mecha)
	}
}

// count 缺省 1；多块时烧到满为止，背包不够就烧掉现有的。
func TestPlayerMechaRefuelCountDefaultsToOneAndBurnsUntilFull(t *testing.T) {
	ws, unit := mechaTestWorld()
	player := ws.Players["p1"]
	starterMecha(ws, player.PlayerID).Inventory = model.ItemInventory{model.ItemCoal: 3}
	unit.Mecha.Energy = 0
	core := &GameCore{}
	res, _ := execCommand(core, model.CmdRefuelMecha, ws, "p1", model.Command{Target: model.CommandTarget{EntityID: unit.ID}, Payload: map[string]any{"item_id": model.ItemCoal}})
	if res.Code != model.CodeOK || starterMecha(ws, player.PlayerID).Inventory[model.ItemCoal] != 2 || unit.Mecha.Energy != 25 {
		t.Fatalf("default count must burn one coal: %+v %+v", res, unit.Mecha)
	}
	res, _ = execCommand(core, model.CmdRefuelMecha, ws, "p1", model.Command{Target: model.CommandTarget{EntityID: unit.ID}, Payload: map[string]any{"item_id": model.ItemCoal, "count": 10}})
	if res.Code != model.CodeOK || starterMecha(ws, player.PlayerID).Inventory[model.ItemCoal] != 0 || unit.Mecha.Energy != 75 {
		t.Fatalf("count must burn what is available: %+v %+v", res, unit.Mecha)
	}
}

func TestPlayerMechaRefuelValidationDoesNotConsumeInventory(t *testing.T) {
	ws, unit := mechaTestWorld()
	unit.Mecha.Energy = 0
	starterMecha(ws, "p1").Inventory = model.ItemInventory{model.ItemIronOre: 5, model.ItemCoal: 1}
	core := &GameCore{}
	for _, tc := range []struct {
		owner, item string
		quantity    any
		code        model.ResultCode
	}{
		// 第 21 轮：refuel 忽略 target.entity_id、按发令者解析机甲；
		// p2 不存在 → EXECUTOR_UNAVAILABLE。
		{"p2", model.ItemCoal, 1, model.CodeExecutorUnavailable},
		{"p1", model.ItemIronOre, 1, model.CodeInvalidTarget},
		{"p1", model.ItemCoal, -1, model.CodeValidationFailed},
		{"p1", model.ItemCoal, 1.5, model.CodeValidationFailed},
		{"p1", model.ItemAntimatterFuelRod, 1, model.CodeInsufficientResource},
	} {
		res, _ := execCommand(core, model.CmdRefuelMecha, ws, tc.owner, model.Command{Target: model.CommandTarget{EntityID: unit.ID}, Payload: map[string]any{"item_id": tc.item, "count": tc.quantity}})
		if res.Code != tc.code || unit.Mecha.Energy != 0 || starterMecha(ws, "p1").Inventory[model.ItemCoal] != 1 {
			t.Fatalf("case=%+v result=%+v", tc, res)
		}
	}
}

func TestPlayerMechaShieldAbsorbsAttackThenRechargesUsingEnergy(t *testing.T) {
	ws, unit := mechaTestWorld()
	ws.Players["p1"].Tech = model.NewPlayerTechState("p1")
	ws.Players["p1"].Tech.CompletedTechs["energy_shield"] = 1
	model.SyncMechaCapabilities(unit, ws.Players["p1"])
	unit.Mecha.Shield = 20
	enemy := model.UnitStats(model.UnitTypeSoldier)
	enemy.ID, enemy.OwnerID = "enemy", "p2"
	enemy.Position = model.Position{X: 2, Y: 1}
	ws.Units[enemy.ID] = &enemy
	core := &GameCore{}
	res, _ := execCommand(core, model.CmdAttack, ws, "p2", model.Command{Target: model.CommandTarget{EntityID: enemy.ID}, Payload: map[string]any{"target_entity_id": unit.ID}})
	if res.Code != model.CodeOK {
		t.Fatalf("attack order failed: %+v", res)
	}
	settleUnitCombat(ws, nil)
	// 空闲机甲被打会自动还手（耗能），这里只验证护盾，把能量复位。
	unit.Mecha.Energy = 100
	// 机枪 vs 重甲系数 0.75：(15-8)×0.75=5，护盾 20→15。
	if unit.HP != unit.MaxHP || unit.Mecha.Shield != 15 || unit.Mecha.LastHitTick != 20 {
		t.Fatalf("shield failed: %+v %+v", res, unit)
	}
	ws.Tick = 29
	settleMechas(nil, ws)
	if unit.Mecha.Shield != 15 || unit.Mecha.Energy != 100 {
		t.Fatal("shield regenerated before delay")
	}
	ws.Tick = 30
	settleMechas(nil, ws)
	if unit.Mecha.Shield != 17 || unit.Mecha.Energy != 99 {
		t.Fatal("shield recharge did not use energy")
	}
	unit.Mecha.Energy = 0
	ws.Tick = 31 // 非回能 tick（31%4 != 0），确保这一 tick 完全没有能量来源。
	settleMechas(nil, ws)
	if unit.Mecha.Shield != 17 {
		t.Fatal("shield regenerated without energy")
	}
	damage, absorbed := model.ApplyUnitDamage(unit, 20, ws.Tick)
	if damage != 3 || absorbed != 17 || unit.HP != unit.MaxHP-3 || unit.Mecha.Shield != 0 {
		t.Fatal("shield overflow wrong")
	}
}

func TestPlayerMechaCompletedResearchChangesLiveCapabilitiesWithoutFreeEnergy(t *testing.T) {
	ws, unit := mechaTestWorld()
	player := ws.Players["p1"]
	player.Tech = model.NewPlayerTechState("p1")
	unit.Mecha.Energy = 23
	for _, id := range []string{"mecha_core", "mecha_engine", "energy_shield"} {
		def, _ := model.TechDefinitionByID(id)
		research := &model.PlayerResearch{TechID: id}
		var events []*model.GameEvent
		completeResearch(player, research, def, ws.Tick, &events)
	}
	settleMechas(nil, ws)
	// 研究生效后：能量上限 110、移动范围 42（基础 36 + mecha_engine 6，细分网格
	// 后距离类数值 ×3）、护盾上限 20；护盾回复 1 点耗 1 能。
	// 回能 tick（tick%4==0）额外 +1，两种都合法，这里断言能量落在 [22,24] 且护盾 2。
	if unit.Mecha.MaxEnergy != 110 || unit.MoveRange != 42 || unit.Mecha.MaxShield != 20 || unit.Mecha.Shield != 2 ||
		unit.Mecha.Energy < 22 || unit.Mecha.Energy > 24 {
		t.Fatalf("research not effective: %+v %+v", unit, unit.Mecha)
	}
	// 反复同步不得叠加加成或凭空加能量：先把护盾与能量固定，再同步。
	unit.Mecha.Shield = 0
	unit.Mecha.Energy = 50
	for range 3 {
		model.SyncMechaCapabilities(unit, player)
	}
	if unit.Mecha.MaxEnergy != 110 || unit.MoveRange != 42 || unit.Mecha.Energy != 50 {
		t.Fatal("repeated sync stacks bonuses or adds energy")
	}
}

func TestPlayerMechaSnapshotPreservesIndependentEnergyAndShield(t *testing.T) {
	ws, unit := mechaTestWorld()
	unit.Mecha.Energy, unit.Mecha.FuelEnergy, unit.Mecha.Shield, unit.Mecha.LastHitTick = 17, 83, 9, 23
	saved := snapshot.CaptureWorld(ws)
	saved.Units[unit.ID].Mecha.Energy = 1
	if unit.Mecha.Energy != 17 {
		t.Fatal("snapshot aliases live mecha")
	}
	restoredWorld, err := saved.Restore()
	if err != nil {
		t.Fatal(err)
	}
	restoredWorld.Units[unit.ID].Mecha.FuelEnergy = 0
	if saved.Units[unit.ID].Mecha.FuelEnergy != 83 {
		t.Fatal("restored world aliases snapshot")
	}
	data, err := json.Marshal(unit)
	if err != nil {
		t.Fatal(err)
	}
	var restored model.Unit
	if err = json.Unmarshal(data, &restored); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(restored.Mecha, unit.Mecha) {
		t.Fatalf("restore lost core state: %+v", restored.Mecha)
	}
}

func TestPlayerMechaCoreResearchConsumesLabMatricesBeforeIncreasingCapacity(t *testing.T) {
	core := newE2ETestCore(t)
	ws := core.World()
	player := ws.Players["p1"]
	unit := ws.Units[starterMecha(ws, player.PlayerID).UnitID]
	unit.Mecha.Energy = 23
	lab := newBuilding("mecha-research-lab", model.BuildingTypeMatrixLab, "p1", model.Position{X: 6, Y: 6})
	lab.Runtime.State = model.BuildingWorkRunning
	lab.Runtime.Functions.Research = &model.ResearchModule{ResearchPerTick: 10}
	placeBuilding(ws, lab)
	if _, _, err := lab.Storage.Load(model.ItemElectromagneticMatrix, 10); err != nil {
		t.Fatal(err)
	}
	setResearchLabPowerRatio(ws, lab, 4, 4, 1)
	result, _ := execCommand(core, model.CmdStartResearch, ws, "p1", model.Command{Type: model.CmdStartResearch, Payload: map[string]any{"tech_id": "mecha_core"}})
	if result.Code != model.CodeOK {
		t.Fatal(result)
	}
	settleResearch(core.worlds, 1)
	if player.Tech.CompletedTechs["mecha_core"] != 0 || player.Tech.CurrentResearch.Progress != 10 {
		t.Fatal("research completed without consuming required matrices")
	}
	for range 9 {
		if accepted, _, err := lab.Storage.Load(model.ItemElectromagneticMatrix, 10); err != nil || accepted != 10 {
			t.Fatalf("matrix replenishment failed: %d %v", accepted, err)
		}
		settleResearch(core.worlds, 1)
	}
	settleMechas(nil, ws)
	// 研究完成的这一 tick 若恰好是回能 tick，则被动回能 +1（上限抬到 110 后为 24）；
	// 否则保持 23。两种都合法，断言区间即可。
	if player.Tech.CompletedTechs["mecha_core"] != 1 || lab.Storage.OutputQuantity(model.ItemElectromagneticMatrix) != 0 || unit.Mecha.MaxEnergy != 110 || (unit.Mecha.Energy != 23 && unit.Mecha.Energy != 24) {
		t.Fatalf("core research not backed by consumed matrices: %+v", unit.Mecha)
	}
}

func TestMechaResearchSpeedBonusAffectsRealMatrixConsumption(t *testing.T) {
	core := newE2ETestCore(t)
	ws := core.World()
	player := ws.Players["p1"]
	lab := newBuilding("mecha-speed-lab", model.BuildingTypeMatrixLab, "p1", model.Position{X: 6, Y: 6})
	lab.Runtime.State = model.BuildingWorkRunning
	lab.Runtime.Functions.Research = &model.ResearchModule{ResearchPerTick: 10}
	placeBuilding(ws, lab)
	if _, _, err := lab.Storage.Load(model.ItemElectromagneticMatrix, 30); err != nil {
		t.Fatal(err)
	}
	setResearchLabPowerRatio(ws, lab, 4, 4, 1)
	player.Tech.CompletedTechs["research_speed"] = 1
	result, _ := execCommand(core, model.CmdStartResearch, ws, "p1", model.Command{Type: model.CmdStartResearch, Payload: map[string]any{"tech_id": "mecha_core"}})
	if result.Code != model.CodeOK {
		t.Fatal(result)
	}
	settleResearch(core.worlds, 1)
	if player.Tech.CurrentResearch.Progress != 11 || lab.Storage.OutputQuantity(model.ItemElectromagneticMatrix) != 19 {
		t.Fatalf("research speed did not consume 11 matrices: %+v", player.Tech.CurrentResearch)
	}
}

func TestPlayerMechaShieldAlsoAbsorbsAutomaticTurretFire(t *testing.T) {
	ws, unit := mechaTestWorld()
	player := ws.Players["p1"]
	player.Tech = model.NewPlayerTechState("p1")
	player.Tech.CompletedTechs["energy_shield"] = 1
	model.SyncMechaCapabilities(unit, player)
	unit.Mecha.Shield = 20
	turret := newBuilding("hostile-turret", model.BuildingTypeGaussTurret, "p2", model.Position{X: 2, Y: 1})
	turret.Runtime.State = model.BuildingWorkRunning
	turret.Runtime.Functions.Combat = &model.CombatModule{Attack: 18, Range: 4}
	placeBuilding(ws, turret)
	events := settleTurrets(ws)
	// 加农 vs 重甲系数 1.25：(18-8)×1.25=12，护盾 20→8。
	if unit.HP != unit.MaxHP || unit.Mecha.Shield != 8 || unit.Mecha.LastHitTick != ws.Tick {
		t.Fatalf("turret bypassed shield: %+v", unit.Mecha)
	}
	found := false
	for _, event := range events {
		if event.EventType == model.EvtDamageApplied && event.Payload["target_id"] == unit.ID {
			found = event.Payload["damage"] == 0 && event.Payload["shield_absorbed"] == 12
		}
	}
	if !found {
		t.Fatal("turret damage event did not report shield absorption")
	}
}

func TestPlayerMechaTechSyncEmitsDerivedCapabilityChange(t *testing.T) {
	ws, unit := mechaTestWorld()
	player := ws.Players["p1"]
	player.Tech = model.NewPlayerTechState("p1")
	player.Tech.CompletedTechs["mecha_core"] = 1
	events := settleMechas(nil, ws)
	if unit.Mecha.MaxEnergy != 110 || len(events) != 1 || events[0].EventType != model.EvtMechaStateChanged {
		t.Fatalf("expected capability sync event, unit=%+v events=%v", unit.Mecha, events)
	}
	payload := events[0].Payload
	if payload["move_range"] != 36 || payload["attack"] != 20 {
		t.Fatalf("missing derived fields: %#v", payload)
	}
	// 满能量：被动回能不做任何事，重复同步必须仍然零事件。
	unit.Mecha.Energy = unit.Mecha.MaxEnergy
	if events := settleMechas(nil, ws); len(events) != 0 {
		t.Fatalf("idempotent sync emitted duplicate event: %v", events)
	}
}

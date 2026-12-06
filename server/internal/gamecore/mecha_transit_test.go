package gamecore

import (
	"strings"
	"testing"

	"siliconworld/internal/model"
)

// 第 28 轮：机甲行星间投送改成自动飞行——要时间、要核心能量，飞行中不能发命令，
// 落地后才算据点。
func TestMechaFlightTakesTimeAndEnergy(t *testing.T) {
	core, planetA, planetB := newF4DualPlanetCore(t, "off")
	record := planetB.Players["p1"].MechasByOperator("p1")[0]
	mechaID := record.UnitID
	unit := planetB.Units[mechaID]
	if unit == nil || unit.Mecha == nil {
		t.Fatalf("starter mecha unit missing")
	}
	unit.Mecha.Energy = unit.Mecha.MaxEnergy
	startEnergy := unit.Mecha.Energy
	startTick := planetB.Tick

	res := issueInternalCommandAs(core, "p1", "p1", scvDispatch("planet-1-1", mechaID))
	if res.Code != model.CodeOK {
		t.Fatalf("dispatch failed: %s (%s)", res.Code, res.Message)
	}
	flight := record.Transit
	if flight == nil {
		t.Fatal("dispatch must put the mecha into transit")
	}
	if flight.Ticks <= 0 || flight.EnergyCost <= 0 {
		t.Fatalf("flight must take ticks and energy: %+v", flight)
	}
	if flight.ArriveTick != startTick+int64(flight.Ticks) {
		t.Fatalf("arrive tick = %d, want %d", flight.ArriveTick, startTick+int64(flight.Ticks))
	}
	if flight.Mecha == nil || flight.Mecha.Energy != startEnergy-flight.EnergyCost {
		t.Fatalf("departure must deduct core energy: %+v", flight.Mecha)
	}

	// 飞行中：机甲不在任何世界；任何机甲命令被拒且给出剩余 tick。
	if planetB.Units[mechaID] != nil || planetA.Units[mechaID] != nil {
		t.Fatal("in-transit mecha must not exist in any world")
	}
	pos := f4OpenTileNear(t, planetA, f4BasePos(t, planetA, "p1"))
	res = issueInternalCommandAs(core, "p1", "p1", model.Command{
		Type:   model.CmdBuild,
		Target: model.CommandTarget{Position: &pos},
		Payload: map[string]any{
			"building_type": string(model.BuildingTypeWindTurbine),
		},
	})
	if res.Code != model.CodeExecutorUnavailable || !strings.Contains(res.Message, "正在飞往") {
		t.Fatalf("command during flight must be rejected with 正在飞往, got %s (%s)", res.Code, res.Message)
	}

	// 推到落地 tick：中途不出现，落地 tick 出现在目标行星。
	for core.CurrentTick() < flight.ArriveTick {
		core.processTick()
	}
	arrived := planetA.Units[mechaID]
	if arrived == nil {
		t.Fatal("mecha must arrive on the target planet at the scheduled tick")
	}
	if arrived.HP != arrived.MaxHP {
		t.Fatalf("arrival must preserve HP, got %d/%d", arrived.HP, arrived.MaxHP)
	}
	if want := flight.Mecha.Energy; arrived.Mecha == nil || arrived.Mecha.Energy < want-1 {
		t.Fatalf("arrival must keep the energy left after flight: got %+v, want %d", arrived.Mecha, want)
	}
	if record.Transit != nil {
		t.Fatalf("transit must be cleared after arrival: %+v", record.Transit)
	}
	if record.PlanetID != "planet-1-1" {
		t.Fatalf("dossier planet = %s, want planet-1-1", record.PlanetID)
	}
}

// 核心能量不够支付飞行时拒绝，且不产生任何副作用（机甲还在原地）。
func TestMechaFlightRejectsInsufficientEnergy(t *testing.T) {
	core, _, planetB := newF4DualPlanetCore(t, "off")
	record := planetB.Players["p1"].MechasByOperator("p1")[0]
	mechaID := record.UnitID
	unit := planetB.Units[mechaID]
	unit.Mecha.Energy = 0

	res := issueInternalCommandAs(core, "p1", "p1", scvDispatch("planet-1-1", mechaID))
	if res.Code != model.CodeInsufficientEnergy {
		t.Fatalf("expected INSUFFICIENT_ENERGY, got %s (%s)", res.Code, res.Message)
	}
	if !strings.Contains(res.Message, "核心能量不足") {
		t.Fatalf("message should explain energy shortage, got %q", res.Message)
	}
	if record.Transit != nil {
		t.Fatal("failed dispatch must not start a flight")
	}
	if planetB.Units[mechaID] == nil {
		t.Fatal("failed dispatch must keep the mecha on the source planet")
	}
	if planetA := core.WorldForPlanet("planet-1-1"); planetA.Units[mechaID] != nil {
		t.Fatal("failed dispatch must not create a unit on the target planet")
	}
}

package snapshot

import (
	"testing"

	"siliconworld/internal/model"
)

// 第 28 轮：机甲行星间飞行的 transit 档案必须随快照深拷贝（读档继续倒计时）。
func TestClonePlayerKeepsMechaTransit(t *testing.T) {
	player := &model.PlayerState{
		PlayerID: "p1",
		Mechas: map[string]*model.MechaRecord{
			"u-1": {
				UnitID:   "u-1",
				PlanetID: "planet-1-1",
				Operator: "p1",
				Transit: &model.MechaTransit{
					FromPlanetID: "planet-1-1",
					ToPlanetID:   "planet-3-2",
					DepartTick:   100,
					ArriveTick:   206,
					Distance:     48,
					EnergyCost:   48,
					Ticks:        106,
					HP:           120,
					Ammo:         40,
					Mecha:        &model.MechaState{Energy: 52, MaxEnergy: 100},
				},
			},
		},
	}
	cloned := clonePlayer(player)
	record := cloned.Mechas["u-1"]
	if record == nil || record.Transit == nil {
		t.Fatalf("transit lost in clone: %+v", record)
	}
	if record.Transit.ToPlanetID != "planet-3-2" || record.Transit.ArriveTick != 206 || record.Transit.Mecha.Energy != 52 {
		t.Fatalf("transit fields wrong: %+v", record.Transit)
	}
	// 深拷贝：改副本不能影响原档案。
	record.Transit.ToPlanetID = "planet-9-9"
	record.Transit.Mecha.Energy = 0
	if player.Mechas["u-1"].Transit.ToPlanetID != "planet-3-2" || player.Mechas["u-1"].Transit.Mecha.Energy != 52 {
		t.Fatal("clone must deep-copy the transit record")
	}
}

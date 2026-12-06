package gamecore

import (
	"math"
	"sort"

	"siliconworld/internal/mapmodel"
	"siliconworld/internal/model"
)

// mechaFlightBaseTicks 是行星间飞行的基础 tick；实际 tick = base + 距离×2。
// 距离口径与星际物流 `interstellarDistance` 同源：同恒星系按轨道 AU 差，
// 跨恒星系按两个恒星系在银河里的位置差。它只决定飞行时间/耗能，不参与任何
// 几何命中判定。
const mechaFlightBaseTicks = 10

// mechaFlightPlan 返回 (距离, 飞行 tick, 核心能量消耗)。
func mechaFlightPlan(maps *mapmodel.Universe, from, to *mapmodel.Planet) (distance, ticks, energy int) {
	if from == nil || to == nil || from.ID == to.ID {
		return 1, mechaFlightBaseTicks + 2, 1
	}
	if maps != nil && from.SystemID != "" && from.SystemID == to.SystemID {
		distance = 4 + int(math.Round(math.Abs(from.Orbit.DistanceAU-to.Orbit.DistanceAU)*6))
	} else if maps != nil {
		fromSystem, _ := maps.System(from.SystemID)
		toSystem, _ := maps.System(to.SystemID)
		if fromSystem != nil && toSystem != nil {
			distance = 20 + int(math.Round(math.Hypot(fromSystem.Position.X-toSystem.Position.X, fromSystem.Position.Y-toSystem.Position.Y)/30))
		} else {
			distance = 20
		}
	}
	if distance < 1 {
		distance = 1
	}
	ticks = mechaFlightBaseTicks + distance*2
	energy = distance
	return distance, ticks, energy
}

// settleMechaFlights 结算行星间飞行的机甲：到达 ArriveTick 后在目标行星的
// 落点（本方基站旁 → 行星中心附近）重建单位，恢复起飞时保存的 HP / 机甲
// 状态（能量已扣飞行消耗）。玩家表跨世界共享，每 tick 只结算一次。
func (gc *GameCore) settleMechaFlights(worlds map[string]*model.WorldState, players map[string]*model.PlayerState, tick int64) []*model.GameEvent {
	if len(players) == 0 || len(worlds) == 0 {
		return nil
	}
	playerIDs := make([]string, 0, len(players))
	for playerID := range players {
		playerIDs = append(playerIDs, playerID)
	}
	sort.Strings(playerIDs)
	var events []*model.GameEvent
	for _, playerID := range playerIDs {
		player := players[playerID]
		if player == nil {
			continue
		}
		for _, record := range player.SortedMechas() {
			transit := record.Transit
			if transit == nil || tick < transit.ArriveTick {
				continue
			}
			target := worlds[transit.ToPlanetID]
			if target == nil {
				// 目标行星运行时不在（正常流程不会发生：起飞前已要求已加载），
				// 保持飞行档案，等世界可用再落地，不丢机甲。
				continue
			}
			pos := dispatchLandingTile(target, playerID)
			if pos == nil {
				// 落点被占满/地形不可站：本 tick 落不下，下 tick 再试（能量已在起飞扣除）。
				continue
			}
			unit := model.UnitStats(model.UnitTypeExecutor)
			unit.ID = record.UnitID
			unit.OwnerID = playerID
			unit.Position = *pos
			unit.Mecha = transit.Mecha.Clone()
			if unit.Mecha == nil {
				unit.Mecha = model.NewMechaState()
			}
			model.SyncMechaCapabilities(&unit, player)
			if transit.HP > 0 {
				unit.HP = min(transit.HP, unit.MaxHP)
			}
			if transit.Ammo > 0 {
				unit.Ammo = min(transit.Ammo, unit.AmmoCapacity)
			}
			target.Units[unit.ID] = &unit
			key := model.TileKey(pos.X, pos.Y)
			target.TileUnits[key] = append(target.TileUnits[key], unit.ID)
			record.PlanetID = transit.ToPlanetID
			record.Transit = nil
			events = append(events, &model.GameEvent{
				EventType:       model.EvtEntityUpdated,
				VisibilityScope: playerID,
				Payload: map[string]any{
					"entity_type":    "mecha",
					"mecha_id":       record.UnitID,
					"planet_id":      transit.ToPlanetID,
					"from_planet_id": transit.FromPlanetID,
					"arrived":        true,
				},
			})
		}
	}
	return events
}

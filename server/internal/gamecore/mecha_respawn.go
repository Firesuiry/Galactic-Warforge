package gamecore

import (
	"siliconworld/internal/model"
	"sort"
)

// Respawns retain the mecha identity (unit ID, backpack), but reset combat,
// energy and jobs. A living owned HQ and a free adjacent tile are required.
// 优先落在机甲阵亡星球；该星球没有本方 HQ 时（PvP 敌星阵亡），回落到任意
// 已加载星球上的存活 HQ——档案 PlanetID 随之更新到实际落点，避免敌星卡死。
func settleExecutorRespawns(gc *GameCore, ws *model.WorldState) []*model.GameEvent {
	if ws == nil {
		return nil
	}
	ids := make([]string, 0, len(ws.Players))
	for id := range ws.Players {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var events []*model.GameEvent
	for _, id := range ids {
		p := ws.Players[id]
		if p == nil || !p.IsAlive {
			continue
		}
		for _, record := range p.SortedMechas() {
			if record == nil || record.RespawnAtTick <= 0 || record.RespawnAtTick > ws.Tick || record.PlanetID != ws.PlanetID || ws.Units[record.UnitID] != nil {
				continue
			}
			// 候选世界：先本星，再所有已加载星球（含本方有 HQ 的星球兜底）。
			candidates := []*model.WorldState{ws}
			if gc != nil {
				for _, w := range gc.sortedWorlds() {
					if w != nil && w != ws {
						candidates = append(candidates, w)
					}
				}
			}
			for _, world := range candidates {
				var hqs []*model.Building
				for _, b := range world.Buildings {
					if b != nil && b.OwnerID == id && b.HP > 0 && b.Type == model.BuildingTypeBattlefieldAnalysisBase {
						hqs = append(hqs, b)
					}
				}
				if len(hqs) == 0 {
					continue
				}
				sort.Slice(hqs, func(i, j int) bool { return hqs[i].ID < hqs[j].ID })
				spawned := false
				for _, hq := range hqs {
					// 复活点走与出厂同一个找空位函数：不复用被占格，避免与地面单位堆叠。
					pos := findUnitSpawnTile(world, hq.Position, false, unitSpawnRadius)
					if pos == nil {
						continue
					}
					u := model.UnitStats(model.UnitTypeExecutor)
					u.ID, u.OwnerID, u.Position = record.UnitID, id, *pos
					model.SyncMechaCapabilities(&u, p)
					world.Units[u.ID] = &u
					key := model.TileKey(pos.X, pos.Y)
					world.TileUnits[key] = append(world.TileUnits[key], u.ID)
					record.PlanetID = world.PlanetID
					record.RespawnAtTick = 0
					events = append(events, &model.GameEvent{EventType: model.EvtEntityCreated, VisibilityScope: id, Payload: map[string]any{"entity_type": "unit", "entity_id": u.ID, "unit": u.Clone(), "planet_id": world.PlanetID, "respawn": true}})
					spawned = true
					break
				}
				if spawned {
					break
				}
			}
		}
	}
	return events
}

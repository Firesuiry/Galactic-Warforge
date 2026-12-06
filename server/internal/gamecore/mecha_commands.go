package gamecore

import (
	"fmt"
	"regexp"
	"sort"

	"siliconworld/internal/model"
)

// operatorPattern 是 issuer_id / operator 的合法形态（契约 §1）：1–64 位
// 字母、数字与 _ . : -。
var operatorPattern = regexp.MustCompile(`^[A-Za-z0-9_.:-]{1,64}$`)

// ValidOperatorID 报告一个发令者/操作者 ID 是否合规则。
func ValidOperatorID(id string) bool {
	return operatorPattern.MatchString(id)
}

type assignMechaPayload struct {
	Operator string `json:"operator" payload:"required,allowempty"`
}

// execAssignMecha 绑定/解绑一台本方机甲。同玩家的任何发令者都能改任何本方机甲
// 的绑定（协作关系，不设防）。
//
// 第 22 轮起取消抢占语义：绑定只写这一台档案的 Operator，不会把同 operator 的
// 其它机甲自动解绑——一个发令者可以同时绑多台（契约 §3）。
func (gc *GameCore) execAssignMecha(ws *model.WorldState, playerID string, cmd model.Command, p assignMechaPayload) (model.CommandResult, []*model.GameEvent) {
	res := model.CommandResult{Status: model.StatusFailed}
	player := ws.Players[playerID]
	if player == nil {
		res.Code = model.CodeEntityNotFound
		res.Message = "未找到玩家"
		return res, nil
	}
	mechaID := cmd.Target.EntityID
	if mechaID == "" {
		res.Code = model.CodeValidationFailed
		res.Message = "assign_mecha 缺少 target.entity_id"
		return res, nil
	}
	record := player.MechaByUnitID(mechaID)
	if record == nil {
		if unit := ws.Units[mechaID]; unit != nil {
			if unit.OwnerID != playerID {
				res.Code = model.CodeNotOwner
				res.Message = "不能改绑其他玩家的机甲"
				return res, nil
			}
			res.Code = model.CodeEntityNotFound
			res.Message = fmt.Sprintf("机甲 %s 没有档案", mechaID)
			return res, nil
		}
		res.Code = model.CodeEntityNotFound
		res.Message = fmt.Sprintf("未找到机甲 %s", mechaID)
		return res, nil
	}
	operator := p.Operator
	if operator != "" && !ValidOperatorID(operator) {
		res.Code = model.CodeValidationFailed
		res.Message = "operator 只允许 1–64 位字母、数字与 _ . : -"
		return res, nil
	}
	record.Operator = operator
	events := []*model.GameEvent{{
		EventType:       model.EvtEntityUpdated,
		VisibilityScope: playerID,
		Payload:         map[string]any{"mecha_id": record.UnitID, "operator": operator},
	}}
	res.Status = model.StatusExecuted
	res.Code = model.CodeOK
	if operator == "" {
		res.Message = fmt.Sprintf("机甲 %s 已解绑（空闲）", record.UnitID)
	} else {
		res.Message = fmt.Sprintf("机甲 %s 已绑定给 %s", record.UnitID, operator)
	}
	return res, events
}

// execDispatchMecha 把发令者的一台机甲瞬移到 target.planet_id 指定的已加载行星
// （契约 §2；本轮不做飞行时间）。
//
// 执行者不是 handleMecha：投送时机甲还在源行星，而 handleMecha 是在路由后的
// 目标行星世界里找机甲，必然报「不在本星球」。这里自己解析：目标星球 = ws，
// 源星球 = 档案的 PlanetID。
func (gc *GameCore) execDispatchMecha(ws *model.WorldState, playerID, issuerID string, cmd model.Command, _ noPayload) (model.CommandResult, []*model.GameEvent) {
	fail := func(code model.ResultCode, message string) (model.CommandResult, []*model.GameEvent) {
		return model.CommandResult{Status: model.StatusFailed, Code: code, Message: message}, nil
	}
	if cmd.Target.PlanetID == "" {
		return fail(model.CodeValidationFailed, "dispatch_mecha 缺少 target.planet_id")
	}
	if ws == nil {
		return fail(model.CodeInvalidTarget, fmt.Sprintf("星球运行时 %s 未加载", cmd.Target.PlanetID))
	}
	player := ws.Players[playerID]
	if player == nil {
		return fail(model.CodeEntityNotFound, "未找到玩家")
	}
	// 1) 目标星球必须已被发现。
	if !gc.discovery.IsPlanetDiscovered(playerID, ws.PlanetID) {
		return fail(model.CodeValidationFailed, "目标星球未被发现")
	}

	// 2) 选中要投送的机甲：显式点名，或缺省「只有一台才自动选」。
	var record *model.MechaRecord
	if cmd.Target.MechaID != "" {
		record = player.MechaByUnitID(cmd.Target.MechaID)
		if record == nil {
			return fail(model.CodeEntityNotFound, fmt.Sprintf("未找到机甲 %s", cmd.Target.MechaID))
		}
		if record.Operator != issuerID {
			return fail(model.CodeNotOperator, fmt.Sprintf("机甲 %s 绑定给 %s，不是你", record.UnitID, record.Operator))
		}
	} else {
		bound := player.MechasByOperator(issuerID)
		switch len(bound) {
		case 0:
			return fail(model.CodeExecutorUnavailable, fmt.Sprintf("%s 还没有绑定机甲：先用 assign_mecha 接管一台（mecha list 查看）", issuerID))
		case 1:
			record = bound[0]
		default:
			return fail(model.CodeValidationFailed, fmt.Sprintf("你有 %d 台机甲，dispatch_mecha 需要 target.mecha_id 点名", len(bound)))
		}
	}

	// 2.5) 已经起飞的机甲不能重复投送。
	if record.Transit != nil {
		return fail(model.CodeExecutorUnavailable, fmt.Sprintf("机甲 %s 正在飞往 %s（剩余 %d tick）",
			record.UnitID, record.Transit.ToPlanetID, max(0, record.Transit.ArriveTick-ws.Tick)))
	}

	// 3) 机甲不能已经在这颗行星上。
	sourcePlanetID := record.PlanetID
	if sourcePlanetID == ws.PlanetID {
		return fail(model.CodeValidationFailed, fmt.Sprintf("机甲 %s 已在 %s", record.UnitID, ws.PlanetID))
	}
	source := gc.WorldForPlanet(sourcePlanetID)
	if source == nil {
		return fail(model.CodeExecutorUnavailable, fmt.Sprintf("机甲 %s 所在的 %s 未加载", record.UnitID, sourcePlanetID))
	}
	unit := source.Units[record.UnitID]
	if unit == nil || unit.HP <= 0 {
		if record.RespawnAtTick > 0 {
			return fail(model.CodeExecutorUnavailable, fmt.Sprintf("机甲 %s 已阵亡，tick %d 复活", record.UnitID, record.RespawnAtTick))
		}
		return fail(model.CodeExecutorUnavailable, fmt.Sprintf("机甲 %s 已阵亡，等待复活", record.UnitID))
	}
	// 4) 有未完成作业的机甲不能投送（作业与位置强绑定）。
	if unit.Mecha != nil && unit.Mecha.Job != nil {
		return fail(model.CodeValidationFailed, fmt.Sprintf("机甲 %s 正在作业，先 cancel_mecha_job", record.UnitID))
	}

	// 5) 飞行计划：距离决定飞行 tick 与核心能量消耗（自动飞行，不再是瞬移）。
	sourcePlanet, _ := gc.maps.Planet(sourcePlanetID)
	targetPlanet, _ := gc.maps.Planet(ws.PlanetID)
	distance, flightTicks, energyCost := mechaFlightPlan(gc.maps, sourcePlanet, targetPlanet)
	model.SyncMechaCapabilities(unit, player)
	currentEnergy := 0
	if unit.Mecha != nil {
		currentEnergy = unit.Mecha.Energy
	}
	if currentEnergy < energyCost {
		return fail(model.CodeInsufficientEnergy, fmt.Sprintf(
			"机甲 %s 核心能量不足：飞往 %s 需要 %d，当前 %d（先 refuel_mecha 或回充能塔）",
			record.UnitID, ws.PlanetID, energyCost, currentEnergy))
	}

	// 6) 起飞：从源世界摘除，档案进入 Transit；到达 tick 由结算在目标行星落地
	// （落点：本方基站旁 → 行星中心附近；落地时按保存的 HP/机甲状态重建）。
	mechaState := unit.Mecha.Clone()
	mechaState.Job = nil
	mechaState.Energy = currentEnergy - energyCost
	removeUnitFromTile(source, model.TileKey(unit.Position.X, unit.Position.Y), unit.ID)
	delete(source.Units, unit.ID)
	arriveTick := ws.Tick + int64(flightTicks)
	record.Transit = &model.MechaTransit{
		FromPlanetID: sourcePlanetID,
		ToPlanetID:   ws.PlanetID,
		DepartTick:   ws.Tick,
		ArriveTick:   arriveTick,
		Distance:     distance,
		EnergyCost:   energyCost,
		Ticks:        flightTicks,
		HP:           unit.HP,
		Ammo:         unit.Ammo,
		Mecha:        mechaState,
	}
	return model.CommandResult{
			Status: model.StatusExecuted,
			Code:   model.CodeOK,
			Message: fmt.Sprintf("机甲 %s 已起飞前往 %s（飞行 %d tick，耗能 %d，预计 tick %d 到达）",
				record.UnitID, ws.PlanetID, flightTicks, energyCost, arriveTick),
		}, []*model.GameEvent{{
			EventType:       model.EvtEntityUpdated,
			VisibilityScope: playerID,
			Payload: map[string]any{
				"entity_type":    "mecha",
				"mecha_id":       record.UnitID,
				"planet_id":      ws.PlanetID,
				"from_planet_id": sourcePlanetID,
				"flight_ticks":   flightTicks,
				"energy_cost":    energyCost,
				"arrive_tick":    arriveTick,
			},
		}}
}

// dispatchLandingTile 在目标行星上找投送落点：本方基站旁（多个基站按 ID 升序试），
// 没有基站时用行星中心附近的空地；都找不到返回 nil。
func dispatchLandingTile(ws *model.WorldState, playerID string) *model.Position {
	if ws == nil {
		return nil
	}
	var hqs []*model.Building
	for _, b := range ws.Buildings {
		if b != nil && b.OwnerID == playerID && b.HP > 0 && b.Type == model.BuildingTypeBattlefieldAnalysisBase {
			hqs = append(hqs, b)
		}
	}
	sort.Slice(hqs, func(i, j int) bool { return hqs[i].ID < hqs[j].ID })
	for _, hq := range hqs {
		if pos := findUnitSpawnTile(ws, hq.Position, false, unitSpawnRadius); pos != nil {
			return pos
		}
	}
	center := model.Position{X: ws.MapWidth / 2, Y: ws.MapHeight / 2}
	pos := findNearestOpenTile(ws, center)
	if dispatchTileUsable(ws, pos) {
		return &pos
	}
	// 中心不可用（PvP：目标星无本方 HQ 且中心是水/被占）时，按粗网格锚点
	// 全图扫一圈可站格；找不到就下一 tick 再试。锚点间距 64、搜索半径 8
	// 保证每 tick 成本有界，同时覆盖整张地图而不是卡在单一锚点。
	step := 64
	for y := step / 2; y < ws.MapHeight; y += step {
		for x := step / 2; x < ws.MapWidth; x += step {
			anchor := model.Position{X: x, Y: y}
			if cand := findUnitSpawnTile(ws, anchor, false, 8); cand != nil && dispatchTileUsable(ws, *cand) {
				return cand
			}
		}
	}
	return nil
}

// dispatchTileUsable 报告一格是否真的能站一台地面单位。
func dispatchTileUsable(ws *model.WorldState, pos model.Position) bool {
	if ws == nil || !ws.InBounds(pos.X, pos.Y) {
		return false
	}
	if !ws.Grid[pos.Y][pos.X].Terrain.Buildable() {
		return false
	}
	if ws.TileBuilding[model.TileKey(pos.X, pos.Y)] != "" {
		return false
	}
	return !tileHasLiveUnit(ws, pos, false)
}

// adminGrantItemsPayload：管理员兜底发放。player_id 指定受益玩家；
// items 为 [{item_id, quantity}]；落点二选一：mecha_id 点名机甲（缺省取该
// 玩家本星球上 unit ID 最小的机甲档案），或 building_id 点名建筑（写入
// building.Storage，produce 用料走这里）。
type adminGrantItemsPayload struct {
	PlayerID   string                  `json:"player_id" payload:"required"`
	Items      []model.ItemAmount      `json:"items" payload:"required"`
	MechaID    string                  `json:"mecha_id"`
	BuildingID string                  `json:"building_id"`
	// HubID：把 items 视为 blueprint payload（[{blueprint_id, quantity}]）直接注入
	// 玩家军工部署枢纽的 ready_payloads；PvP 救场/剧本编排用。
	HubID string `json:"hub_id"`
}

func (p adminGrantItemsPayload) entityRefs() entityRefs {
	if p.BuildingID != "" {
		return entityRefs{buildings: []string{p.BuildingID}}
	}
	if p.MechaID != "" {
		return entityRefs{units: []string{p.MechaID}}
	}
	return entityRefs{}
}

// execAdminGrantItems 把物品直接放进目标玩家机甲的背包（绕过背包上限，与
// bootstrap 同口径——这是配置/救场发放，不是游戏内产出）。仅 role=admin。
func (gc *GameCore) execAdminGrantItems(ws *model.WorldState, playerID, _ string, cmd model.Command, p adminGrantItemsPayload) (model.CommandResult, []*model.GameEvent) {
	res := model.CommandResult{Status: model.StatusFailed}
	issuer := ws.Players[playerID]
	if issuer == nil || issuer.Role != "admin" {
		res.Code = model.CodeUnauthorized
		res.Message = "admin_grant_items 需要 role=admin"
		return res, nil
	}
	target := ws.Players[p.PlayerID]
	if target == nil {
		res.Code = model.CodeEntityNotFound
		res.Message = fmt.Sprintf("未找到玩家 %s", p.PlayerID)
		return res, nil
	}
	if len(p.Items) == 0 {
		res.Code = model.CodeValidationFailed
		res.Message = "items 不能为空"
		return res, nil
	}
	granted := make([]model.ItemAmount, 0, len(p.Items))
	for _, it := range p.Items {
		if it.ItemID == "" || it.Quantity <= 0 {
			continue
		}
		if _, ok := model.Item(it.ItemID); !ok {
			continue
		}
		granted = append(granted, model.ItemAmount{ItemID: it.ItemID, Quantity: it.Quantity})
	}
	if len(granted) == 0 {
		res.Code = model.CodeValidationFailed
		res.Message = "items 里没有有效的 {item_id, quantity}"
		return res, nil
	}
	if p.BuildingID != "" {
		b := ws.Buildings[p.BuildingID]
		if b == nil {
			res.Code = model.CodeEntityNotFound
			res.Message = fmt.Sprintf("未找到建筑 %s", p.BuildingID)
			return res, nil
		}
		if b.OwnerID != p.PlayerID {
			res.Code = model.CodeNotOwner
			res.Message = fmt.Sprintf("建筑 %s 不属于玩家 %s", p.BuildingID, p.PlayerID)
			return res, nil
		}
		if b.Storage == nil {
			res.Code = model.CodeValidationFailed
			res.Message = "目标建筑没有存储"
			return res, nil
		}
		inv := b.Storage.EnsureInventory()
		if inv == nil {
			res.Code = model.CodeValidationFailed
			res.Message = "目标建筑没有存储"
			return res, nil
		}
		inv.AddItems(granted, 0)
		res.Status = model.StatusExecuted
		res.Code = model.CodeOK
		res.Message = fmt.Sprintf("已向 %s 的建筑 %s 发放 %d 种物品", p.PlayerID, b.ID, len(granted))
		return res, []*model.GameEvent{{
			EventType:       model.EvtEntityUpdated,
			VisibilityScope: p.PlayerID,
			Payload: map[string]any{
				"entity_type": "building",
				"entity_id":   b.ID,
				"admin_grant": granted,
			},
		}}
	}
	if p.HubID != "" {
		industry := target.EnsureWarIndustry()
		// 需要实际建筑存在且属于该玩家；部署枢纽类型不限——按建筑 ID 直接注入，
		// 不在客户端图层做能力校验（admin 救场通道）。
		b := ws.Buildings[p.HubID]
		if b == nil || b.OwnerID != p.PlayerID {
			res.Code = model.CodeEntityNotFound
			res.Message = fmt.Sprintf("未找到玩家 %s 的枢纽建筑 %s", p.PlayerID, p.HubID)
			return res, nil
		}
		hub := ensureWarDeploymentHubState(industry, p.HubID, 0)
		for _, it := range granted {
			hub.ReadyPayloads[it.ItemID] += it.Quantity
		}
		hub.UpdatedTick = ws.Tick
		res.Status = model.StatusExecuted
		res.Code = model.CodeOK
		res.Message = fmt.Sprintf("已向 %s 的枢纽 %s 注入 %d 种 payload", p.PlayerID, p.HubID, len(granted))
		return res, []*model.GameEvent{{
			EventType:       model.EvtEntityUpdated,
			VisibilityScope: p.PlayerID,
			Payload: map[string]any{
				"entity_type": "war_deployment_hub",
				"entity_id":   p.HubID,
				"admin_grant": granted,
			},
		}}
	}
	var record *model.MechaRecord
	if p.MechaID != "" {
		record = target.MechaByUnitID(p.MechaID)
		if record == nil {
			res.Code = model.CodeEntityNotFound
			res.Message = fmt.Sprintf("玩家 %s 没有机甲 %s", p.PlayerID, p.MechaID)
			return res, nil
		}
	} else {
		for _, r := range target.SortedMechas() {
			if r != nil && r.PlanetID == ws.PlanetID {
				record = r
				break
			}
		}
		if record == nil {
			for _, r := range target.SortedMechas() {
				if r != nil {
					record = r
					break
				}
			}
		}
	}
	if record == nil {
		res.Code = model.CodeEntityNotFound
		res.Message = fmt.Sprintf("玩家 %s 没有机甲档案", p.PlayerID)
		return res, nil
	}
	record.AddItems(granted, 0)
	res.Status = model.StatusExecuted
	res.Code = model.CodeOK
	res.Message = fmt.Sprintf("已向 %s 的机甲 %s 发放 %d 种物品", p.PlayerID, record.UnitID, len(granted))
	return res, []*model.GameEvent{{
		EventType:       model.EvtEntityUpdated,
		VisibilityScope: p.PlayerID,
		Payload: map[string]any{
			"entity_type": "mecha",
			"entity_id":   record.UnitID,
			"admin_grant": granted,
		},
	}}
}

package gamecore

import "siliconworld/internal/model"

type settlementFrame struct {
	currentTick  int64
	currentWorld *model.WorldState
	worlds       []*model.WorldState
}

type settlementPhase struct {
	name string
	run  func(*GameCore, *settlementFrame) []*model.GameEvent
}

type settlementPipeline struct {
	phases []settlementPhase
}

func newSettlementPipeline() settlementPipeline {
	var pipeline settlementPipeline

	pipeline.register("construction", func(gc *GameCore, frame *settlementFrame) []*model.GameEvent {
		var events []*model.GameEvent
		for _, ws := range frame.worlds {
			events = append(events, gc.settleConstructionQueue(ws)...)
			events = append(events, settleBuildingJobs(ws, gc.alertHistory)...)
		}
		return events
	})

	pipeline.register("research_and_dyson", func(gc *GameCore, frame *settlementFrame) []*model.GameEvent {
		events := settleResearch(gc.worlds, gc.researchPace())
		// Refresh research-derived drone speed and sail lifetimes before decay.
		settleTechAssetSync(gc, frame)
		events = append(events, settleWarIndustry(gc, frame.currentWorld, gc.spaceRuntime, frame.currentTick)...)
		events = append(events, settleSolarSails(gc.spaceRuntime, frame.currentTick)...)
		events = append(events, settleDysonSpheres(gc.spaceRuntime, frame.currentTick)...)
		return events
	})

	// 行星间飞行的机甲：到达 ArriveTick 后在目标行星落地（玩家表跨世界共享，
	// 每 tick 只结算一次；放在 planetary_runtime 之前，落地单位同 tick 就能参与结算）。
	pipeline.register("mecha_flights", func(gc *GameCore, frame *settlementFrame) []*model.GameEvent {
		if len(frame.worlds) == 0 {
			return nil
		}
		return gc.settleMechaFlights(gc.worlds, frame.worlds[0].Players, frame.currentTick)
	})

	pipeline.register("planetary_runtime", func(gc *GameCore, frame *settlementFrame) []*model.GameEvent {
		var events []*model.GameEvent
		// Share each system and owner Dyson output across all planets this tick.
		energyBudget := make(map[string]int)
		if len(frame.worlds) > 0 {
			// 玩家表跨世界共享：黑雾冷静期每 tick 只结算一次。
			events = append(events, settleDarkFogCalm(frame.worlds[0].Players, frame.worlds[0].Tick)...)
		}
		// 行星运行时是最重的一段：按子步骤分段计时（同名跨行星累加），
		// 剩余未单列的部分落在 "planetary_runtime" 名下。
		for _, ws := range frame.worlds {
			var resolutions []alertResolution
			ws.DarkFogCalmTicks = gc.cfg.Battlefield.DarkFogCalmTicks
			events = append(events, settleMechas(gc, ws)...)
			ws.ProductionSnapshot = model.NewProductionSettlementSnapshot(ws.Tick)

			env := currentPlanetEnvironment(gc.maps, ws.PlanetID)
			events = append(events, settlePowerGeneration(ws, env)...)
			receiverViews := settleRayReceivers(ws, gc.maps, gc.spaceRuntime, energyBudget)
			settlePlanetaryShields(ws)
			events = append(events, finalizePowerSettlement(ws, receiverViews)...)
			events = append(events, settleResources(ws)...)
			events = append(events, gc.settleAutoLaunch(ws)...)
			events = append(events, settleLogisticsCharging(ws)...)
			gc.prof.mark("power_resources")

			settleOrbitalCollectors(ws, gc.maps)
			ws.ConveyorTraffic = nil
			ensureConveyorTraffic(ws)
			settleConveyors(ws)
			settleSorters(ws)
			settleBuildingIO(ws)
			settlePipelineFlow(ws)
			settlePipelineIO(ws)
			gc.applyOutputPace(ws)
			events = append(events, settleProduction(ws)...)
			settleSprayCoaters(ws)
			events = append(events, settleFractionation(ws)...)
			settleLogisticsStationIO(ws)
			settleStorage(ws)
			gc.prof.mark("logistics_production")
			unitEvents, unitResolved := settleUnitProduction(ws)
			events = append(events, unitEvents...)
			resolutions = append(resolutions, unitResolved...)
			// 出厂口堵塞告警与其他产线告警同口径进历史（解除逻辑才有真实条目可写）。
			if gc.alertHistory != nil {
				for _, evt := range unitEvents {
					if alert, ok := evt.Payload["alert"].(*model.ProductionAlert); ok && alert != nil {
						gc.alertHistory.Record([]*model.ProductionAlert{alert})
					}
				}
			}
			settleAmmunitionSupply(ws)
			events = append(events, settleTurrets(ws)...)
			gc.prof.mark("units_turrets")
			events = append(events, settleUnitMovement(ws)...)
			// 运输机器人（§2）的装卸与路线循环：必须在移动之后，才能看到本 tick
			// 是否走到了建筑外圈。
			haulEvents, haulResolved := settleTransportRobots(ws)
			events = append(events, haulEvents...)
			resolutions = append(resolutions, haulResolved...)
			// haul_unreachable（自动模式到不了目标）与其它产线告警同口径进告警历史。
			if gc.alertHistory != nil {
				for _, evt := range haulEvents {
					if alert, ok := evt.Payload["alert"].(*model.ProductionAlert); ok && alert != nil {
						gc.alertHistory.Record([]*model.ProductionAlert{alert})
					}
				}
			}
			gc.prof.mark("unit_movement")
			events = append(events, settleUnitCombat(ws, gc.alertHistory)...)
			settleCombatTech(ws, gc.spaceRuntime)
			gc.prof.mark("unit_combat")
			events = append(events, gc.settleEnemyForcesWithGrowth(ws)...)
			gc.prof.mark("enemy_forces")
			events = append(events, settleTrafficMonitors(ws)...)

			// 带堵告警要在生产监视器之前统计：本 tick 的「动过没有」由
			// ConveyorTraffic 记账，此刻已经写满（settleConveyors 之后的所有
			// 搬运都会记进去）。
			beltEvents, beltResolved := settleBeltBlockAlerts(ws)
			events = append(events, beltEvents...)
			resolutions = append(resolutions, beltResolved...)
			if gc.alertHistory != nil {
				for _, evt := range beltEvents {
					if alert, ok := evt.Payload["alert"].(*model.ProductionAlert); ok && alert != nil {
						gc.alertHistory.Record([]*model.ProductionAlert{alert})
					}
				}
			}

			// 分拣器停工告警（sorter_stalled）：自动运输机器人跳过「分拣器喂料」
			// 的机器，分拣器断电/暂停/取不到货时那台机器会静默断料。放在生产
			// 结算之后判定（要看目标机器本 tick 是否真的缺料），与带堵告警同
			// 口径进告警历史、同口径解除。
			sorterEvents, sorterResolved := settleSorterStallAlerts(ws)
			events = append(events, sorterEvents...)
			resolutions = append(resolutions, sorterResolved...)
			if gc.alertHistory != nil {
				for _, evt := range sorterEvents {
					if alert, ok := evt.Payload["alert"].(*model.ProductionAlert); ok && alert != nil {
						gc.alertHistory.Record([]*model.ProductionAlert{alert})
					}
				}
			}

			if gc.monitor != nil {
				monEvents, alerts, monResolved := gc.monitor.settleProductionMonitoring(ws, ws.Tick)
				events = append(events, monEvents...)
				resolutions = append(resolutions, monResolved...)
				if gc.alertHistory != nil && len(alerts) > 0 {
					gc.alertHistory.Record(alerts)
				}
			}
			// 解除的告警写回历史：快照里的条目 active=false（试玩 1016 报告问题 2）。
			// 必须在新告警 Record 之后执行，避免同一 tick 先解除再重现时把新条目误标。
			if gc.alertHistory != nil {
				for _, res := range resolutions {
					gc.alertHistory.Resolve(res.playerID, res.planetID, res.buildingID, res.alertType, res.tick)
				}
			}

			settleLogisticsDispatch(ws, gc.worlds)
			settleLogisticsDrones(ws)
			// F4：每颗行星的配送器都完整结算（含该机甲所在行星的机甲配送）。
			settleDistributors(ws)
		}
		return events
	})

	pipeline.register("bots", func(gc *GameCore, frame *settlementFrame) []*model.GameEvent {
		gc.settleBots()
		return nil
	})

	pipeline.register("interstellar_runtime", func(gc *GameCore, frame *settlementFrame) []*model.GameEvent {
		var events []*model.GameEvent
		events = append(events, settleOrbitalWarfare(gc.worlds, gc.maps, gc.spaceRuntime, frame.currentTick)...)
		events = append(events, settlePlanetaryWarfare(gc.worlds, gc.maps, gc.spaceRuntime, frame.currentTick)...)
		events = append(events, settleTheaterWatch(gc.worlds, frame.currentTick)...)
		settleInterstellarDispatch(gc.worlds, gc.maps)
		settleLogisticsShips(gc.worlds)
		settleWarSustainment(gc.worlds, gc.maps, gc.spaceRuntime, frame.currentTick)

		for _, ws := range frame.worlds {
			events = append(events, settleCombatRuntime(ws, ws.Tick)...)
		}
		events = append(events, settleFleetTransit(gc.spaceRuntime)...)
		events = append(events, settleSpaceFleets(gc.worlds, gc.maps, gc.spaceRuntime, frame.currentTick)...)
		events = append(events, settleFleetVsFleet(gc.worlds, gc.spaceRuntime, frame.currentTick)...)
		settleSystemSensorContacts(gc.worlds, gc.maps, gc.spaceRuntime, frame.currentTick)
		return events
	})

	pipeline.register("active_world_runtime", func(gc *GameCore, frame *settlementFrame) []*model.GameEvent {
		activeWorld := gc.resolveActiveWorld(frame.currentWorld)
		if activeWorld == nil {
			return nil
		}

		var events []*model.GameEvent
		gc.settleStats()

		if !gc.Victory().Declared() {
			victory := resolveBattlefieldVictory(gc.cfg.Battlefield.VictoryRule, gc.worlds, frame.currentTick, gc.timeLimitTicks())
			if gc.declareVictory(&victory, frame.currentTick) {
				events = append(events, victoryDeclaredEvent(victory))
				gc.recordVictoryAudit(victory)
			}
		}
		return events
	})

	return pipeline
}

func (p *settlementPipeline) register(name string, run func(*GameCore, *settlementFrame) []*model.GameEvent) {
	p.phases = append(p.phases, settlementPhase{
		name: name,
		run:  run,
	})
}

func (p settlementPipeline) run(gc *GameCore, frame *settlementFrame) []*model.GameEvent {
	var events []*model.GameEvent
	for _, phase := range p.phases {
		events = append(events, phase.run(gc, frame)...)
		gc.prof.mark(phase.name)
	}
	return events
}

func (gc *GameCore) advanceWorldsOneTick() *settlementFrame {
	worlds := gc.sortedWorlds()
	for _, ws := range worlds {
		ws.Tick++
	}

	currentWorld := gc.World()
	if currentWorld == nil {
		activePlanetID := gc.ActivePlanetID()
		currentWorld = gc.WorldForPlanet(activePlanetID)
		if currentWorld != nil {
			gc.setCurrentWorld(activePlanetID, currentWorld)
		}
	}

	currentTick := int64(0)
	if currentWorld != nil {
		currentTick = currentWorld.Tick
	}
	gc.executorUsage = countActiveExecutorUsage(worlds)
	if gc.queue != nil && currentTick > 0 {
		gc.queue.PruneSeen(currentTick)
	}

	return &settlementFrame{
		currentTick:  currentTick,
		currentWorld: currentWorld,
		worlds:       worlds,
	}
}

func (gc *GameCore) runSettlementPipeline(frame *settlementFrame) []*model.GameEvent {
	if gc == nil || frame == nil {
		return nil
	}
	pipeline := newSettlementPipeline()
	return pipeline.run(gc, frame)
}

func (gc *GameCore) resolveActiveWorld(currentWorld *model.WorldState) *model.WorldState {
	activePlanetID := gc.ActivePlanetID()
	activeWorld := gc.WorldForPlanet(activePlanetID)
	if activeWorld == nil {
		activeWorld = currentWorld
	}
	if activeWorld != nil {
		gc.setCurrentWorld(activePlanetID, activeWorld)
	}
	return activeWorld
}

func hasVictoryDeclaredEvent(events []*model.GameEvent) bool {
	for _, evt := range events {
		if evt != nil && evt.EventType == model.EvtVictoryDeclared {
			return true
		}
	}
	return false
}

package gamecore

import (
	"fmt"
	"math"
	"sort"

	"siliconworld/internal/config"
	"siliconworld/internal/mapmodel"
	"siliconworld/internal/model"
	"siliconworld/internal/surface"
	"siliconworld/internal/terrain"
)

type PlanetRuntimeRegistry struct {
	ActivePlanetID string
	Worlds         map[string]*model.WorldState
	SpaceRuntime   *model.SpaceRuntimeState
}

func buildSharedPlayers(cfg *config.Config) map[string]*model.PlayerState {
	players := make(map[string]*model.PlayerState, len(cfg.Players))
	for _, p := range cfg.Players {
		tech := model.NewPlayerTechState(p.PlayerID)
		// 研究倍率镜像：查询层据此把目录成本缩放成实际成本（与结算一致）。
		tech.ResearchPace = model.PaceOrOne(cfg.Battlefield.PaceResearch)
		ps := &model.PlayerState{
			PlayerID: p.PlayerID,
			TeamID:   p.TeamID,
			Role:     p.Role,

			IsAlive: true,
			Tech:    tech,
			Stats:   model.NewPlayerStats(p.PlayerID),
		}
		if p.Bot != "" {
			ps.Bot = &model.BotRuntimeState{}
		}
		ps.SetPermissions(p.Permissions)
		players[p.PlayerID] = ps
	}
	return players
}

func newPlanetWorld(maps *mapmodel.Universe, planetID string, players map[string]*model.PlayerState) *model.WorldState {
	planet, ok := maps.Planet(planetID)
	if !ok || planet == nil {
		return nil
	}
	ws := model.NewWorldState(planet.ID, planet.FaceSize)
	ws.Players = players
	applyPlanetTerrain(ws, planet)
	applyPlanetResources(ws, planet)
	// 可再生矿脉索引：结算每 tick 只扫这些（资源 cell 数在细分网格下是万级）。
	IndexRenewableResources(ws)
	// 资源基线：地图生成 + bootstrap 完成后的初始资源节点。细分网格后全图资源
	// cell 上万，快照只存与基线的差异（见 model.WorldState.ResourceBaseline）。
	ws.SetResourceBaseline()
	return ws
}

// seedPlayerOutposts 给落在本行星（positions 里有坐标的玩家）的每个玩家建基站、
// 造一台开局机甲并发放 bootstrap（契约 §1）。其它玩家什么都不建：新行星要靠
// dispatch_mecha 把机甲投送过去才站得住脚（投送过去的机甲本身就是据点）。
// positions 由 worldSpawnPositions 预计算：显式 spawn.x/y 钉死落点，
// 其余沿用行星 spawn_points/自动散布。
func seedPlayerOutposts(ws *model.WorldState, planet *mapmodel.Planet, players []config.PlayerConfig, positions map[string]model.Position) {
	if ws == nil || len(players) == 0 {
		return
	}
	var members []config.PlayerConfig
	var basePositions []model.Position
	for i := range players {
		pos, ok := positions[players[i].PlayerID]
		if !ok {
			continue
		}
		members = append(members, players[i])
		basePositions = append(basePositions, pos)
	}
	players = members
	if len(players) == 0 {
		return
	}
	for i := range basePositions {
		flattenSpawnArea(ws, planet, basePositions[i], spawnAreaRadius)
		basePositions[i] = findNearestBuildable(ws, basePositions[i])
	}
	// Guarantee iron/copper within mining reach of every final base so the
	// matrix production chain is not blocked by distant mapgen veins.
	ensureStarterResourceNodes(ws, planet, basePositions, spawnMineDistance())
	for i, p := range players {
		ps := ws.Players[p.PlayerID]
		if ps == nil {
			continue
		}

		pos := basePositions[i%len(basePositions)]
		profile := model.BuildingProfileFor(model.BuildingTypeBattlefieldAnalysisBase, 1)
		// 细分网格：HQ 是 5×5 大占地，贴到立方体角会折角自重叠，且占地 25 格
		// 必须整块可建、无占用。把落位从"单格可建"提升为"整块可建"。
		if fixed, ok := ws.FindFootprintOrigin(pos, profile.Runtime.Params.Footprint, model.BuildingTypeBattlefieldAnalysisBase, ""); ok {
			pos = fixed
		}
		id := ws.NextEntityID("b")
		base := &model.Building{
			ID:          id,
			Type:        model.BuildingTypeBattlefieldAnalysisBase,
			OwnerID:     p.PlayerID,
			Position:    pos,
			HP:          profile.MaxHP,
			MaxHP:       profile.MaxHP,
			Level:       1,
			VisionRange: profile.VisionRange,
			Runtime:     profile.Runtime,
		}
		model.InitBuildingStorage(base)
		model.InitBuildingProduction(base)
		model.InitBuildingConveyor(base)
		model.InitBuildingSorter(base)
		model.InitBuildingLogisticsStation(base)
		model.RegisterLogisticsStation(ws, base)
		model.RegisterPowerGridBuilding(ws, base)
		ws.Buildings[id] = base
		// 5×5 的 HQ 必须按占地登记全部 cell（旧的锚点单格登记会让占地里的其余
		// 24 格看起来是空地：单位能走进去、其它建筑能叠上来）。
		if err := ws.IndexBuilding(base); err != nil {
			panic(fmt.Sprintf("starter HQ indexing failed: %v", err))
		}

		// 开局机甲也走统一的找空位函数：不与其它地面单位堆叠。
		execPos := findUnitSpawnTile(ws, pos, false, unitSpawnRadius)
		if execPos == nil {
			fallback := findNearestOpenTile(ws, pos)
			execPos = &fallback
		}
		execStats := model.UnitStats(model.UnitTypeExecutor)
		execID := ws.NextEntityID("u")
		executor := &execStats
		executor.ID = execID
		executor.OwnerID = p.PlayerID
		executor.Position = *execPos
		ws.Units[execID] = executor
		execKey := model.TileKey(execPos.X, execPos.Y)
		ws.TileUnits[execKey] = append(ws.TileUnits[execKey], execID)
		// 开局机甲绑定给玩家本人（人类 GUI / 未设代理名的 CLI 直接用玩家身份
		// 发令），bootstrap 物资进它的背包。一个玩家开局只有这一台机甲。
		record := &model.MechaRecord{UnitID: execID, PlanetID: ws.PlanetID, Operator: p.PlayerID}
		applyPlayerBootstrap(ps, record, p.Bootstrap)
		ps.EnsureMechas()[execID] = record
	}
}

// spawnAreaRadius is the radius around each spawn point flattened to
// buildable terrain so a fresh base always has room to expand.
const spawnAreaRadius = 24

// spawnResourceSearchRadius caps how far an auto spawn may wander when
// looking for a tile with minable resources nearby.
const spawnResourceSearchRadius = 96

// starterResourceKinds are injected near every spawn when missing so the
// opening matrix chain (iron → magnet/coil, copper → circuit) and the mecha
// coal fuel loop stay reachable inside the executor operate range without
// relying on mapgen luck. Coal is guaranteed here (not left to the natural
// palette) so mapgen palette changes cannot shift the deterministic cluster
// sequence and strand the nearest coal vein beyond the mecha move range.
var starterResourceKinds = []mapmodel.ResourceKind{
	mapmodel.ResourceIronOre,
	mapmodel.ResourceCopperOre,
	mapmodel.ResourceCoal,
}

// starterVeinTotal is intentionally above map.yaml natural vein_amount_max
// (200): yield 8 would burn a 200-unit patch in ~25 ticks (~2.5s at 10 tps),
// which is too short for the pre-belt opening loop (build grid → mine → fund
// smelters). Yield stays snappy at 8; total covers a full opening session
// (实测：矿机全程连续开采约 4 小时才会采空 20000，覆盖试玩/录像整场)
const (
	starterVeinTotal = 20000
	starterVeinYield = 8
)

// spawnPositionsFor returns explicit planet spawn points when the map config
// pins them, otherwise spread-out auto positions kept away from map edges and
// nudged next to minable resource nodes so the first mining loop works.
func spawnPositionsFor(ws *model.WorldState, planet *mapmodel.Planet, players []config.PlayerConfig) []model.Position {
	if planet != nil && len(planet.SpawnPoints) > 0 {
		positions := make([]model.Position, 0, len(planet.SpawnPoints))
		for _, p := range planet.SpawnPoints {
			if ws.InBounds(p.X, p.Y) {
				positions = append(positions, model.Position{X: p.X, Y: p.Y})
			}
		}
		if len(positions) > 0 {
			return positions
		}
	}
	positions := computeStartPositions(&config.Config{Players: players}, ws.Surface())
	mineDist := spawnMineDistance()
	for i := range positions {
		positions[i] = relocateSpawnNearResources(ws, positions[i], mineDist)
	}
	return positions
}

// worldSpawnPositions 计算本世界上每名成员的出生落点。
// 成员 = 该玩家 spawn.planet_id（缺省 starterPlanetID）等于本行星的人；
// spawn.x/y 同时给出时钉死落点（须可站），否则沿用行星 spawn_points/自动散布。
func worldSpawnPositions(cfg *config.Config, ws *model.WorldState, planet *mapmodel.Planet, starterPlanetID string) (map[string]model.Position, error) {
	var members []config.PlayerConfig
	var explicit []model.Position
	for i := range cfg.Players {
		p := cfg.Players[i]
		home := p.Spawn.PlanetID
		if home == "" {
			home = starterPlanetID
		}
		if home != ws.PlanetID {
			continue
		}
		if (p.Spawn.X == nil) != (p.Spawn.Y == nil) {
			return nil, fmt.Errorf("玩家 %s 的 spawn 坐标不完整：x/y 必须同时给出", p.PlayerID)
		}
		members = append(members, p)
		if p.Spawn.X != nil {
			explicit = append(explicit, model.Position{X: *p.Spawn.X, Y: *p.Spawn.Y})
		} else {
			explicit = append(explicit, model.Position{X: -1, Y: -1})
		}
	}
	if len(members) == 0 {
		return nil, nil
	}
	auto := spawnPositionsFor(ws, planet, members)
	positions := make(map[string]model.Position, len(members))
	next := 0
	for i, p := range members {
		pos := explicit[i]
		if pos.X < 0 {
			if len(auto) > 0 {
				pos = auto[next%len(auto)]
				next++
			} else {
				pos = model.Position{X: ws.MapWidth / 2, Y: ws.MapHeight / 2}
			}
		} else if !ws.InBounds(pos.X, pos.Y) {
			return nil, fmt.Errorf("玩家 %s 的 spawn 坐标 (%d,%d) 越界 %dx%d", p.PlayerID, pos.X, pos.Y, ws.MapWidth, ws.MapHeight)
		}
		positions[p.PlayerID] = pos
	}
	return positions, nil
}

// spawnMineDistance is the max surface graph distance allowed between a spawn and
// the nearest resource node, leaving room for the executor's adjacent tile.
func spawnMineDistance() int {
	dist := model.ExecutorOperateRange() - 2
	if dist < 1 {
		dist = 1
	}
	return dist
}

// relocateSpawnNearResources nudges an auto spawn to the closest tile that
// has a resource node within dist. The spawn area
// is flattened afterwards, so the node's own terrain does not matter here.
func relocateSpawnNearResources(ws *model.WorldState, start model.Position, dist int) model.Position {
	if ws == nil {
		return start
	}
	for _, tile := range (surface.Grid{Size: ws.MapWidth / 3}).Disc(surface.Tile{X: start.X, Y: start.Y}, spawnResourceSearchRadius) {
		pos := model.Position{X: tile.X, Y: tile.Y}
		if hasResourceNodeWithin(ws, pos, dist) && spawnHasOpenNeighbors(ws, pos) {
			return pos
		}
	}
	return start
}

// Keep early wind/lab placement possible without moving or deleting natural ore.
func spawnHasOpenNeighbors(ws *model.WorldState, pos model.Position) bool {
	free := 0
	for _, neighbor := range ws.SurfaceNeighbors(pos) {
		if ws.Grid[neighbor.Y][neighbor.X].ResourceNodeID == "" {
			free++
		}
	}
	return free >= 2
}

// hasResourceNodeWithin reports whether a resource node sits within surface graph
// dist of center.
func hasResourceNodeWithin(ws *model.WorldState, center model.Position, dist int) bool {
	for _, tile := range (surface.Grid{Size: ws.MapWidth / 3}).Disc(surface.Tile{X: center.X, Y: center.Y}, dist) {
		if ws.Grid[tile.Y][tile.X].ResourceNodeID != "" {
			return true
		}
	}
	return false
}

// ensureStarterResourceNodes places missing starter ore kinds within dist of
// each spawn center so iron/copper for the matrix chain and coal for mecha
// refueling are always operable.
func ensureStarterResourceNodes(ws *model.WorldState, planet *mapmodel.Planet, centers []model.Position, dist int) {
	if ws == nil || len(centers) == 0 || dist < 1 {
		return
	}
	if ws.Resources == nil {
		ws.Resources = make(map[string]*model.ResourceNodeState)
	}
	seen := make(map[model.Position]struct{}, len(centers))
	for _, center := range centers {
		if _, ok := seen[center]; ok {
			continue
		}
		seen[center] = struct{}{}
		for _, kind := range starterResourceKinds {
			if hasResourceKindWithin(ws, center, dist, string(kind)) {
				continue
			}
			pos, ok := findOpenTileForResource(ws, center, dist)
			if !ok {
				continue
			}
			injectResourceNode(ws, planet, pos, kind)
		}
	}
}

// hasResourceKindWithin reports whether a node of the given kind sits within
// surface graph dist of center.
func hasResourceKindWithin(ws *model.WorldState, center model.Position, dist int, kind string) bool {
	if ws == nil || kind == "" {
		return false
	}
	for _, tile := range (surface.Grid{Size: ws.MapWidth / 3}).Disc(surface.Tile{X: center.X, Y: center.Y}, dist) {
		node := ws.Resources[ws.Grid[tile.Y][tile.X].ResourceNodeID]
		if node != nil && node.Kind == kind {
			return true
		}
	}
	return false
}

// findOpenTileForResource picks an empty, non-resource tile inside dist of
// center, preferring ring distance 2..dist so the base tile itself stays free.
func findOpenTileForResource(ws *model.WorldState, center model.Position, dist int) (model.Position, bool) {
	if ws == nil {
		return model.Position{}, false
	}
	grid := surface.Grid{Size: ws.MapWidth / 3}
	origin := surface.Tile{X: center.X, Y: center.Y}
	tiles := grid.Disc(origin, dist)
	for _, minimum := range []int{6, 3, 1} {
		for _, tile := range tiles {
			if grid.Distance(origin, tile) < minimum || ws.Grid[tile.Y][tile.X].ResourceNodeID != "" {
				continue
			}
			if _, occupied := ws.TileBuilding[model.TileKey(tile.X, tile.Y)]; occupied {
				continue
			}
			return model.Position{X: tile.X, Y: tile.Y}, true
		}
	}
	return model.Position{}, false
}

// injectResourceNode writes a finite ore node into the runtime world and, when
// present, the map-model planet so scene/query layers stay consistent.
func injectResourceNode(ws *model.WorldState, planet *mapmodel.Planet, pos model.Position, kind mapmodel.ResourceKind) {
	// 细分网格：一个资源"格"变成 3×3 的一簇 cell（与 mapgen 的矿脉按 cell 成簇
	// 同口径），每格保留原来的储量/产速——世界边长 ×3，矿脉覆盖的世界范围不变，
	// 3×3 采矿机框选整簇时的总产速与采空时间与旧的单格矿一致。
	injectResourceCluster(ws, planet, pos, kind, 3)
}

// injectResourceCluster 在 pos 处放一簇 size×size 的同类矿，每格与旧的单格矿
// 同储量同产速（世界尺度不变）。
func injectResourceCluster(ws *model.WorldState, planet *mapmodel.Planet, pos model.Position, kind mapmodel.ResourceKind, size int) {
	if ws == nil || !ws.InBounds(pos.X, pos.Y) || size < 1 {
		return
	}
	if ws.Grid[pos.Y][pos.X].ResourceNodeID != "" {
		return
	}
	clusterID := ws.NextEntityID("cluster")
	for dy := 0; dy < size; dy++ {
		for dx := 0; dx < size; dx++ {
			cell := ws.SurfaceOffset(pos, dx, dy)
			if !ws.InBounds(cell.X, cell.Y) || ws.Grid[cell.Y][cell.X].ResourceNodeID != "" {
				continue
			}
			id := ws.NextEntityID("res")
			state := &model.ResourceNodeState{
				ID:           id,
				PlanetID:     ws.PlanetID,
				Kind:         string(kind),
				Behavior:     string(mapmodel.ResourceFinite),
				Position:     cell,
				ClusterID:    clusterID,
				MaxAmount:    starterVeinTotal,
				Remaining:    starterVeinTotal,
				BaseYield:    starterVeinYield,
				CurrentYield: starterVeinYield,
			}
			state.SyncDepleted()
			ws.Resources[id] = state
			ws.Grid[cell.Y][cell.X].ResourceNodeID = id
			ws.Grid[cell.Y][cell.X].Terrain = terrain.TileBuildable
			if planet != nil {
				if cell.Y < len(planet.Terrain) && cell.X < len(planet.Terrain[cell.Y]) {
					planet.Terrain[cell.Y][cell.X] = terrain.TileBuildable
				}
				planet.Resources = append(planet.Resources, mapmodel.ResourceNode{
					ID:        id,
					PlanetID:  planet.ID,
					Kind:      kind,
					Behavior:  mapmodel.ResourceFinite,
					Position:  mapmodel.GridPos{X: cell.X, Y: cell.Y},
					ClusterID: clusterID,
					Total:     starterVeinTotal,
					BaseYield: starterVeinYield,
				})
			}
		}
	}
}

// flattenSpawnArea converts non-buildable terrain within radius of center to
// buildable ground. Resource nodes are untouched: they live on a separate
// layer and remain harvestable inside the flattened area. The flattened
// terrain is written to both the runtime world grid and the map model planet,
// keeping the two terrain copies consistent for scene rendering.
func flattenSpawnArea(ws *model.WorldState, planet *mapmodel.Planet, center model.Position, radius int) {
	if ws == nil || radius <= 0 {
		return
	}
	for _, tile := range (surface.Grid{Size: ws.MapWidth / 3}).Disc(surface.Tile{X: center.X, Y: center.Y}, radius) {
		x, y := tile.X, tile.Y
		ws.Grid[y][x].Terrain = terrain.TileBuildable
		if planet != nil && y < len(planet.Terrain) && x < len(planet.Terrain[y]) {
			planet.Terrain[y][x] = terrain.TileBuildable
		}
		if planet != nil && y < len(planet.Elevation) && x < len(planet.Elevation[y]) && planet.Elevation[y][x] < 0.4 {
			planet.Elevation[y][x] = 0.4
		}
	}
}

func bootstrapInitialRuntimeRegistry(cfg *config.Config, maps *mapmodel.Universe) (PlanetRuntimeRegistry, error) {
	activePlanet := maps.PrimaryPlanet()
	if cfg.Battlefield.InitialActivePlanetID != "" {
		if candidate, ok := maps.Planet(cfg.Battlefield.InitialActivePlanetID); ok && candidate != nil {
			activePlanet = candidate
		}
	}
	activePlanetID := ""
	if activePlanet != nil {
		activePlanetID = activePlanet.ID
	}
	players := buildSharedPlayers(cfg)
	spaceRuntime := model.NewSpaceRuntimeState()

	worlds := make(map[string]*model.WorldState)
	// 同一局的所有行星共用一个实体 ID 分配器：ID 跨行星唯一（契约 §6）。
	entityIDs := model.NewEntityIDAllocator()
	planetIDs := []string{}
	if primary := maps.PrimaryPlanet(); primary != nil {
		planetIDs = append(planetIDs, primary.ID)
	}
	if activePlanet != nil && (len(planetIDs) == 0 || planetIDs[0] != activePlanet.ID) {
		planetIDs = append(planetIDs, activePlanet.ID)
	}
	for _, preset := range cfg.ScenarioBootstrap.Planets {
		if preset.PlanetID == "" {
			continue
		}
		planetIDs = append(planetIDs, preset.PlanetID)
	}
	// 大银河预设：整片银河的行星全部装进运行时（地图与地形本来就在 mapgen 里
	// 为每颗行星生成，这里只是多建一份可结算/可查询的 WorldState）。出生据点仍然
	// 只建在出生行星上，其它行星是空的，靠 dispatch_mecha 投送机甲过去站住脚。
	if cfg.Battlefield.LoadAllPlanets {
		planetIDs = append(planetIDs, maps.PlanetOrder...)
	}
	for _, planetID := range planetIDs {
		if _, exists := worlds[planetID]; exists {
			continue
		}
		ws := newPlanetWorld(maps, planetID, players)
		if ws == nil {
			continue
		}
		ws.ShareEntityIDs(entityIDs)
		planet, _ := maps.Planet(planetID)
		spawnPositions, err := worldSpawnPositions(cfg, ws, planet, activePlanetID)
		if err != nil {
			return PlanetRuntimeRegistry{}, err
		}
		seedPlayerOutposts(ws, planet, cfg.Players, spawnPositions)
		// bootstrap 还会注入开局矿簇并整地，基线必须在这之后重建一次，
		// 否则读档会把 bootstrap 注入的矿当成「相对基线的差异」丢掉。
		ws.SetResourceBaseline()
		worlds[planetID] = ws
	}
	if err := applyScenarioBootstrap(cfg, maps, worlds, spaceRuntime); err != nil {
		return PlanetRuntimeRegistry{}, err
	}
	seedWarIndustryAnchors(worlds)

	for _, pc := range cfg.Players {
		ps := players[pc.PlayerID]
		if ps == nil {
			continue
		}
		// F4：新玩家的初始焦点 = 其出生行星；spawn.planet_id 显式指定时以它为准。
		ps.FocusPlanetID = activePlanetID
		if pc.Spawn.PlanetID != "" {
			if worlds[pc.Spawn.PlanetID] == nil {
				return PlanetRuntimeRegistry{}, fmt.Errorf("玩家 %s 的出生行星 %s 未加载（检查 spawn.planet_id 与 battlefield.load_all_planets）", pc.PlayerID, pc.Spawn.PlanetID)
			}
			ps.FocusPlanetID = pc.Spawn.PlanetID
		}
	}

	return PlanetRuntimeRegistry{
		ActivePlanetID: activePlanetID,
		Worlds:         worlds,
		SpaceRuntime:   spaceRuntime,
	}, nil
}

func seedWarIndustryAnchors(worlds map[string]*model.WorldState) {
	for _, ws := range worlds {
		if ws == nil {
			continue
		}
		for _, building := range ws.Buildings {
			if building == nil || building.OwnerID == "" || building.Runtime.Functions.Deployment == nil {
				continue
			}
			player := ws.Players[building.OwnerID]
			if player == nil {
				continue
			}
			industry := player.EnsureWarIndustry()
			ensureWarDeploymentHubState(industry, building.ID, deploymentHubCapacity(building.Runtime.Functions.Deployment))
		}
	}
}

func (gc *GameCore) sortedPlanetIDs() []string {
	if gc == nil || len(gc.worlds) == 0 {
		return nil
	}
	gc.runtimeMu.RLock()
	defer gc.runtimeMu.RUnlock()
	ids := make([]string, 0, len(gc.worlds))
	for planetID := range gc.worlds {
		ids = append(ids, planetID)
	}
	sort.Strings(ids)
	return ids
}

func (gc *GameCore) sortedWorlds() []*model.WorldState {
	ids := gc.sortedPlanetIDs()
	worlds := make([]*model.WorldState, 0, len(ids))
	gc.runtimeMu.RLock()
	defer gc.runtimeMu.RUnlock()
	for _, planetID := range ids {
		if ws := gc.worlds[planetID]; ws != nil {
			worlds = append(worlds, ws)
		}
	}
	return worlds
}

func (gc *GameCore) WorldForPlanet(planetID string) *model.WorldState {
	if gc == nil || planetID == "" {
		return nil
	}
	gc.runtimeMu.RLock()
	defer gc.runtimeMu.RUnlock()
	return gc.worlds[planetID]
}

func (gc *GameCore) Worlds() map[string]*model.WorldState {
	if gc == nil {
		return nil
	}
	return gc.worldMapSnapshot()
}

func (gc *GameCore) worldMapSnapshot() map[string]*model.WorldState {
	gc.runtimeMu.RLock()
	defer gc.runtimeMu.RUnlock()
	out := make(map[string]*model.WorldState, len(gc.worlds))
	for planetID, ws := range gc.worlds {
		out[planetID] = ws
	}
	return out
}

func (gc *GameCore) withLockedWorlds(fn func()) {
	worlds := gc.sortedWorlds()
	for _, ws := range worlds {
		ws.Lock()
	}
	defer func() {
		for i := len(worlds) - 1; i >= 0; i-- {
			worlds[i].Unlock()
		}
	}()
	fn()
}

func (gc *GameCore) setActivePlanet(planetID string) bool {
	if gc == nil {
		return false
	}
	ws := gc.worlds[planetID]
	if ws == nil {
		return false
	}
	gc.setCurrentWorld(planetID, ws)
	return true
}

func playerHasFootholdOnWorld(ws *model.WorldState, playerID string) bool {
	if ws == nil || playerID == "" {
		return false
	}
	for _, building := range ws.Buildings {
		if building == nil || building.OwnerID != playerID {
			continue
		}
		if building.Type == model.BuildingTypeBattlefieldAnalysisBase {
			return true
		}
	}
	for _, unit := range ws.Units {
		if unit != nil && unit.OwnerID == playerID && unit.Type == model.UnitTypeExecutor {
			return true
		}
	}
	return false
}

// computeStartPositions returns N spread-out starting positions
func computeStartPositions(cfg *config.Config, grid surface.Grid) []model.Position {
	n := len(cfg.Players)
	positions := make([]model.Position, n)
	// Opposite face centers keep two-player starts genuinely far apart.
	if n <= 6 {
		faces := []int{0, 2, 4, 5, 1, 3}
		for i := range positions {
			f := faces[i]
			positions[i] = model.Position{X: (f%3)*grid.Size + grid.Size/2, Y: (f/3)*grid.Size + grid.Size/2}
		}
		return positions
	}
	// Fibonacci sphere distributes larger lobbies across the whole planet.
	for i := range positions {
		y := 1 - 2*(float64(i)+0.5)/float64(n)
		r := math.Sqrt(1 - y*y)
		a := float64(i) * math.Pi * (3 - math.Sqrt(5))
		t := grid.FromVector(r*math.Cos(a), y, r*math.Sin(a))
		positions[i] = model.Position{X: t.X, Y: t.Y}
	}
	return positions
}

func applyPlanetTerrain(ws *model.WorldState, planet *mapmodel.Planet) {
	if ws == nil || planet == nil || len(planet.Terrain) == 0 {
		return
	}
	if len(planet.Terrain) != ws.MapHeight {
		return
	}
	for y := 0; y < ws.MapHeight; y++ {
		row := planet.Terrain[y]
		if len(row) != ws.MapWidth {
			return
		}
		for x := 0; x < ws.MapWidth; x++ {
			ws.Grid[y][x].Terrain = row[x]
		}
	}
}

func applyPlanetResources(ws *model.WorldState, planet *mapmodel.Planet) {
	if ws == nil || planet == nil || len(planet.Resources) == 0 {
		return
	}
	if ws.Resources == nil {
		ws.Resources = make(map[string]*model.ResourceNodeState)
	}
	for _, node := range planet.Resources {
		pos := model.Position{X: node.Position.X, Y: node.Position.Y}
		if !ws.InBounds(pos.X, pos.Y) {
			continue
		}
		state := &model.ResourceNodeState{
			ID:           node.ID,
			PlanetID:     node.PlanetID,
			Kind:         string(node.Kind),
			Behavior:     string(node.Behavior),
			Position:     pos,
			ClusterID:    node.ClusterID,
			MaxAmount:    node.Total,
			Remaining:    node.Total,
			BaseYield:    node.BaseYield,
			CurrentYield: node.BaseYield,
			MinYield:     node.MinYield,
			RegenPerTick: node.RegenPerTick,
			DecayPerTick: node.DecayPerTick,
			IsRare:       node.IsRare,
		}
		state.SyncDepleted()
		ws.Resources[node.ID] = state
		ws.MapResourceIDs[node.ID] = true
		ws.Grid[pos.Y][pos.X].ResourceNodeID = node.ID
	}
}

func findNearestBuildable(ws *model.WorldState, start model.Position) model.Position {
	if ws == nil || !ws.InBounds(start.X, start.Y) {
		return start
	}
	queue := []model.Position{start}
	seen := map[model.Position]bool{start: true}
	for head := 0; head < len(queue); head++ {
		p := queue[head]
		if ws.Grid[p.Y][p.X].Terrain.Buildable() {
			return p
		}
		for _, n := range ws.SurfaceNeighbors(p) {
			if !seen[n] {
				seen[n] = true
				queue = append(queue, n)
			}
		}
	}
	return start
}

func findNearestOpenTile(ws *model.WorldState, start model.Position) model.Position {
	if ws == nil || !ws.InBounds(start.X, start.Y) {
		return start
	}
	queue := []model.Position{start}
	seen := map[model.Position]bool{start: true}
	for head := 0; head < len(queue); head++ {
		p := queue[head]
		if ws.Grid[p.Y][p.X].Terrain.Buildable() && ws.TileBuilding[model.TileKey(p.X, p.Y)] == "" {
			return p
		}
		for _, n := range ws.SurfaceNeighbors(p) {
			if !seen[n] {
				seen[n] = true
				queue = append(queue, n)
			}
		}
	}
	return start
}

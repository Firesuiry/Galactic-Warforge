package query

import (
	"sort"

	"siliconworld/internal/mapmodel"
	"siliconworld/internal/mapstate"
	"siliconworld/internal/model"
	"siliconworld/internal/surface"
	"siliconworld/internal/terrain"
	"siliconworld/internal/visibility"
)

// Layer provides read-only queries against the world state.
type Layer struct {
	vis       *visibility.Engine
	maps      *mapmodel.Universe
	discovery *mapstate.Discovery
}

func New(vis *visibility.Engine, maps *mapmodel.Universe, discovery *mapstate.Discovery) *Layer {
	return &Layer{vis: vis, maps: maps, discovery: discovery}
}

// StateSummary is the response for GET /state/summary.
type StateSummary struct {
	Tick           int64                     `json:"tick"`
	Players        map[string]*SummaryPlayer `json:"players"`
	Winner         string                    `json:"winner,omitempty"`
	VictoryReason  string                    `json:"victory_reason,omitempty"`
	VictoryRule    string                    `json:"victory_rule,omitempty"`
	ActivePlanetID string                    `json:"active_planet_id"`
	MapWidth       int                       `json:"map_width"`
	MapHeight      int                       `json:"map_height"`
	Surface        surface.Metadata          `json:"surface"`
}

// SummaryPlayer is a player entry of /state/summary: the player state plus the
// caller's mecha list (only for the requesting player).
type SummaryPlayer struct {
	*model.PlayerState
	// Mechas 是请求者自己的机甲档案视图（按 unit_id 排序）；敌方玩家不下发。
	Mechas []MechaView `json:"mechas,omitempty"`
}

// MechaView 是 summary / agent-briefing 里的机甲卡片。
type MechaView struct {
	UnitID              string              `json:"unit_id"`
	PlanetID            string              `json:"planet_id"`
	Operator            string              `json:"operator"`
	Alive               bool                `json:"alive"`
	RespawnAtTick       int64               `json:"respawn_at_tick"`
	Position            *model.Position     `json:"position,omitempty"`
	Inventory           model.ItemInventory `json:"inventory,omitempty"`
	InventorySlotsUsed  int                 `json:"inventory_slots_used"`
	InventorySlotsTotal int                 `json:"inventory_slots_total"`
	OperateRange        int                 `json:"operate_range"`
	ConcurrentTasks     int                 `json:"concurrent_tasks"`
	ConstructionActive  int                 `json:"construction_active"`
	ConstructionPending int                 `json:"construction_pending"`
	// Job 是机甲当前的异步作业（手搓/采矿）；没有作业时省略。
	Job *MechaJobView `json:"job,omitempty"`
	// Transit 非空表示机甲正在行星间飞行；飞行期间 position/alive 不出现，
	// 到达 tick 由服务端结算落地。
	Transit *MechaTransitView `json:"transit,omitempty"`
}

// MechaTransitView 是机甲飞行档案的代理视图。
type MechaTransitView struct {
	FromPlanetID string `json:"from_planet_id"`
	ToPlanetID   string `json:"to_planet_id"`
	DepartTick   int64  `json:"depart_tick"`
	ArriveTick   int64  `json:"arrive_tick"`
	Ticks        int    `json:"ticks"`
	Distance     int    `json:"distance"`
	EnergyCost   int    `json:"energy_cost"`
}

// MechaJobView 是机甲作业的代理视图：只给判断"机甲忙不忙、在做什么、还要多久"
// 需要的字段，完整的 ReservedInputs 等细节走 inspect <planet> unit <mecha_id>。
type MechaJobView struct {
	Kind             string `json:"kind"`
	RecipeID         string `json:"recipe_id,omitempty"`
	ResourceID       string `json:"resource_id,omitempty"`
	RemainingBatches int    `json:"remaining_batches"`
	State            string `json:"state"`
	Paused           bool   `json:"paused,omitempty"`
}

func newMechaJobView(job *model.MechaJob) *MechaJobView {
	if job == nil {
		return nil
	}
	return &MechaJobView{
		Kind:             job.Kind,
		RecipeID:         job.RecipeID,
		ResourceID:       job.ResourceID,
		RemainingBatches: job.RemainingBatches,
		State:            job.State,
		Paused:           job.Paused,
	}
}

// MechaViews 汇总玩家所有机甲的视图：存活状态、位置、背包与施工占用。
//
// 调用方可能已经持有 ws 的读锁（Summary / AgentBriefing）：Go 的 RWMutex
// 读锁不可重入（有写者排队时递归 RLock 会死锁），所以这里不自己加锁，而是
// 由调用方在每个世界自己的读锁内构造快照（见 lockedMechaViews）。
func MechaViews(player *model.PlayerState, worlds map[string]*model.WorldState) []MechaView {
	if player == nil {
		return nil
	}
	return mechaViewsFrom(player, mechaWorldSnapshots(worlds, player.PlayerID))
}

// mechaWorldSnapshot 是一颗行星上与机甲视图相关的只读快照。
type mechaWorldSnapshot struct {
	construction []constructionTaskSnapshot
	units        map[string]unitSnapshot
}

type constructionTaskSnapshot struct {
	mechaID string
	state   model.ConstructionState
}

type unitSnapshot struct {
	position model.Position
	alive    bool
	job      *model.MechaJob
}

// mechaWorldSnapshots 依次对每个世界单独加读锁取快照。各世界的锁不嵌套：
// 一次只持有一个世界的读锁（与 withLockedWorlds 的写锁顺序无关，不会死锁）。
func mechaWorldSnapshots(worlds map[string]*model.WorldState, playerID string) map[string]mechaWorldSnapshot {
	if len(worlds) == 0 {
		return nil
	}
	planetIDs := make([]string, 0, len(worlds))
	for planetID := range worlds {
		planetIDs = append(planetIDs, planetID)
	}
	sort.Strings(planetIDs)
	out := make(map[string]mechaWorldSnapshot, len(planetIDs))
	for _, planetID := range planetIDs {
		ws := worlds[planetID]
		if ws == nil {
			continue
		}
		out[planetID] = snapshotMechaWorld(ws, playerID)
	}
	return out
}

func snapshotMechaWorld(ws *model.WorldState, playerID string) mechaWorldSnapshot {
	ws.RLock()
	defer ws.RUnlock()
	snap := mechaWorldSnapshot{units: make(map[string]unitSnapshot)}
	if ws.Construction != nil {
		snap.construction = make([]constructionTaskSnapshot, 0, len(ws.Construction.Tasks))
		for _, task := range ws.Construction.Tasks {
			if task == nil || task.PlayerID != playerID || task.MechaID == "" {
				continue
			}
			snap.construction = append(snap.construction, constructionTaskSnapshot{mechaID: task.MechaID, state: task.State})
		}
	}
	for id, unit := range ws.Units {
		if unit == nil {
			continue
		}
		var job *model.MechaJob
		if unit.Mecha != nil {
			job = unit.Mecha.Job.Clone()
		}
		snap.units[id] = unitSnapshot{position: unit.Position, alive: unit.HP > 0, job: job}
	}
	return snap
}

func mechaViewsFrom(player *model.PlayerState, snapshots map[string]mechaWorldSnapshot) []MechaView {
	slots := model.MechaInventorySlots(player)
	active := make(map[string]int)
	pending := make(map[string]int)
	for _, snap := range snapshots {
		for _, task := range snap.construction {
			switch task.state {
			case model.ConstructionInProgress:
				active[task.mechaID]++
			case model.ConstructionPending:
				pending[task.mechaID]++
			}
		}
	}
	views := make([]MechaView, 0, len(player.Mechas))
	for _, record := range player.SortedMechas() {
		view := MechaView{
			UnitID:              record.UnitID,
			PlanetID:            record.PlanetID,
			Operator:            record.Operator,
			RespawnAtTick:       record.RespawnAtTick,
			Inventory:           record.Inventory.Clone(),
			InventorySlotsUsed:  record.Inventory.SlotsUsed(),
			InventorySlotsTotal: slots,
			OperateRange:        model.ExecutorOperateRange(),
			ConcurrentTasks:     model.ExecutorConcurrentTasks(),
			ConstructionActive:  active[record.UnitID],
			ConstructionPending: pending[record.UnitID],
		}
		if record.Transit != nil {
			// 飞行中：单位不在任何行星上，但机甲本身是活的（不是阵亡）。
			view.Alive = true
			t := record.Transit
			view.Transit = &MechaTransitView{
				FromPlanetID: t.FromPlanetID,
				ToPlanetID:   t.ToPlanetID,
				DepartTick:   t.DepartTick,
				ArriveTick:   t.ArriveTick,
				Ticks:        t.Ticks,
				Distance:     t.Distance,
				EnergyCost:   t.EnergyCost,
			}
		}
		if snap, ok := snapshots[record.PlanetID]; ok {
			if unit, ok := snap.units[record.UnitID]; ok && unit.alive {
				view.Alive = true
				pos := unit.position
				view.Position = &pos
				view.Job = newMechaJobView(unit.job)
			}
		}
		views = append(views, view)
	}
	return views
}

// Summary returns a high-level view of the world (no fog clipping for own resources).
func (ql *Layer) Summary(ws *model.WorldState, playerID string, victory model.VictoryState, worlds map[string]*model.WorldState) *StateSummary {
	// 机甲视图包含其它已加载行星的状态：在锁外逐行星取快照（每个世界各自
	// 的读锁内），避免与 withLockedWorlds 的写锁顺序交叉，也不递归持读锁。
	mechaViews := MechaViews(ws.Players[playerID], worlds)

	ws.RLock()
	defer ws.RUnlock()

	// Only expose the requesting player's own resources
	players := make(map[string]*SummaryPlayer)
	for pid, ps := range ws.Players {
		if pid == playerID {
			cp := *ps
			// 原始 mechas map 不下发：只给排序后的视图。
			cp.Mechas = nil
			players[pid] = &SummaryPlayer{
				PlayerState: &cp,
				Mechas:      mechaViews,
			}
		} else {
			// Expose non-sensitive identity fields
			players[pid] = &SummaryPlayer{PlayerState: &model.PlayerState{
				PlayerID: pid,
				TeamID:   ps.TeamID,
				Role:     ps.Role,
				IsAlive:  ps.IsAlive,
				DarkFog:  ps.DarkFog,
			}}
		}
	}

	return &StateSummary{
		Tick:           ws.Tick,
		Players:        players,
		Winner:         victory.WinnerID,
		VictoryReason:  victory.Reason,
		VictoryRule:    victory.VictoryRule,
		ActivePlanetID: ws.PlanetID,
		MapWidth:       ws.MapWidth,
		MapHeight:      ws.MapHeight,
		Surface:        (surface.Grid{Size: ws.MapWidth / 3}).Metadata(),
	}
}

// GalaxyView is a galaxy overview.
type GalaxyView struct {
	GalaxyID       string      `json:"galaxy_id"`
	Name           string      `json:"name,omitempty"`
	Discovered     bool        `json:"discovered"`
	Width          float64     `json:"width,omitempty"`
	Height         float64     `json:"height,omitempty"`
	DistanceMatrix [][]float64 `json:"distance_matrix,omitempty"`
	Systems        []SystemRef `json:"systems,omitempty"`
}

type SystemRef struct {
	SystemID   string         `json:"system_id"`
	Name       string         `json:"name,omitempty"`
	Discovered bool           `json:"discovered"`
	Position   *mapmodel.Vec2 `json:"position,omitempty"`
	Star       *mapmodel.Star `json:"star,omitempty"`
}

// Galaxy returns galaxy overview.
func (ql *Layer) Galaxy(playerID string) *GalaxyView {
	galaxy := ql.maps.PrimaryGalaxy()
	if galaxy == nil {
		return &GalaxyView{Discovered: false}
	}
	discovered := ql.discovery.IsGalaxyDiscovered(playerID, galaxy.ID)
	name := ""
	if discovered {
		name = galaxy.Name
	}
	width := 0.0
	height := 0.0
	if discovered {
		width = galaxy.Width
		height = galaxy.Height
	}
	systems := make([]SystemRef, 0, len(galaxy.SystemIDs))
	for _, sysID := range galaxy.SystemIDs {
		sys := ql.maps.Systems[sysID]
		sysDiscovered := ql.discovery.IsSystemDiscovered(playerID, sysID)
		sysName := ""
		var pos *mapmodel.Vec2
		var star *mapmodel.Star
		if sysDiscovered && sys != nil {
			sysName = sys.Name
			p := sys.Position
			pos = &p
			s := sys.Star
			star = &s
		}
		systems = append(systems, SystemRef{
			SystemID:   sysID,
			Name:       sysName,
			Discovered: sysDiscovered,
			Position:   pos,
			Star:       star,
		})
	}

	return &GalaxyView{
		GalaxyID:       galaxy.ID,
		Name:           name,
		Discovered:     discovered,
		Width:          width,
		Height:         height,
		DistanceMatrix: maskedDistanceMatrix(galaxy.DistanceMatrix, systems, discovered),
		Systems:        systems,
	}
}

// SystemView is a stellar system view.
type SystemView struct {
	SystemID   string         `json:"system_id"`
	Name       string         `json:"name,omitempty"`
	Discovered bool           `json:"discovered"`
	Position   *mapmodel.Vec2 `json:"position,omitempty"`
	Star       *mapmodel.Star `json:"star,omitempty"`
	Planets    []PlanetRef    `json:"planets,omitempty"`
}

type PlanetRef struct {
	PlanetID   string              `json:"planet_id"`
	Name       string              `json:"name,omitempty"`
	Discovered bool                `json:"discovered"`
	Kind       mapmodel.PlanetKind `json:"kind,omitempty"`
	Orbit      *mapmodel.Orbit     `json:"orbit,omitempty"`
	MoonCount  int                 `json:"moon_count,omitempty"`
}

// System returns a single system overview.
func (ql *Layer) System(playerID, systemID string) (*SystemView, bool) {
	sys, ok := ql.maps.System(systemID)
	if !ok {
		return nil, false
	}
	discovered := ql.discovery.IsSystemDiscovered(playerID, systemID)
	view := &SystemView{
		SystemID:   sys.ID,
		Discovered: discovered,
	}
	if !discovered {
		return view, true
	}
	view.Name = sys.Name
	pos := sys.Position
	view.Position = &pos
	star := sys.Star
	view.Star = &star
	planets := make([]PlanetRef, 0, len(sys.PlanetIDs))
	for _, pid := range sys.PlanetIDs {
		planet := ql.maps.Planets[pid]
		pDiscovered := ql.discovery.IsPlanetDiscovered(playerID, pid)
		pName := ""
		var orbit *mapmodel.Orbit
		kind := mapmodel.PlanetKind("")
		moonCount := 0
		if pDiscovered && planet != nil {
			pName = planet.Name
			o := planet.Orbit
			orbit = &o
			kind = planet.Kind
			moonCount = len(planet.Moons)
		}
		planets = append(planets, PlanetRef{
			PlanetID:   pid,
			Name:       pName,
			Discovered: pDiscovered,
			Kind:       kind,
			Orbit:      orbit,
			MoonCount:  moonCount,
		})
	}
	view.Planets = planets
	return view, true
}

// PlanetSummaryView is a lightweight planet snapshot for list/overview usage.
type PlanetSummaryView struct {
	PlanetID      string              `json:"planet_id"`
	SystemID      string              `json:"system_id,omitempty"`
	Name          string              `json:"name,omitempty"`
	Discovered    bool                `json:"discovered"`
	Kind          mapmodel.PlanetKind `json:"kind,omitempty"`
	MapWidth      int                 `json:"map_width"`
	MapHeight     int                 `json:"map_height"`
	Surface       surface.Metadata    `json:"surface"`
	Tick          int64               `json:"tick"`
	BuildingCount int                 `json:"building_count"`
	UnitCount     int                 `json:"unit_count"`
	ResourceCount int                 `json:"resource_count"`
}

// PlanetSummary returns a lightweight planet summary without heavy map payloads.
func (ql *Layer) PlanetSummary(ws *model.WorldState, playerID, planetID string) (*PlanetSummaryView, bool) {
	planet, ok := ql.maps.Planet(planetID)
	if !ok {
		return nil, false
	}
	discovered := ql.discovery.IsPlanetDiscovered(playerID, planetID)
	view := &PlanetSummaryView{
		Surface:    (surface.Grid{Size: planet.FaceSize}).Metadata(),
		PlanetID:   planet.ID,
		SystemID:   planet.SystemID,
		Discovered: discovered,
	}
	if !discovered {
		return view, true
	}

	view.Name = planet.Name
	view.Kind = planet.Kind
	view.MapWidth = planet.Width
	view.MapHeight = planet.Height
	view.Surface = (surface.Grid{Size: planet.FaceSize}).Metadata()

	if ws == nil {
		view.ResourceCount = len(planet.Resources)
		return view, true
	}

	ws.RLock()
	defer ws.RUnlock()
	view.Tick = ws.Tick

	if ws.PlanetID == planetID {
		view.BuildingCount = len(ql.vis.FilterBuildings(ws, playerID))
		view.UnitCount = len(ql.vis.FilterUnits(ws, playerID))
		view.ResourceCount = len(ws.Resources)
		return view, true
	}

	view.ResourceCount = len(planet.Resources)
	return view, true
}

// PlanetView is the detailed planet view including fog-clipped entities.
type PlanetView struct {
	PlanetID    string                      `json:"planet_id"`
	SystemID    string                      `json:"system_id,omitempty"`
	Name        string                      `json:"name,omitempty"`
	Discovered  bool                        `json:"discovered"`
	Kind        mapmodel.PlanetKind         `json:"kind,omitempty"`
	Orbit       *mapmodel.Orbit             `json:"orbit,omitempty"`
	Moons       []mapmodel.Moon             `json:"moons,omitempty"`
	MapWidth    int                         `json:"map_width"`
	MapHeight   int                         `json:"map_height"`
	Surface     surface.Metadata            `json:"surface"`
	Tick        int64                       `json:"tick"`
	Terrain     [][]terrain.TileType        `json:"terrain,omitempty"`
	Environment *mapmodel.PlanetEnvironment `json:"environment,omitempty"`
	Buildings   map[string]*model.Building  `json:"buildings,omitempty"`
	Units       map[string]*model.Unit      `json:"units,omitempty"`
	Resources   []*model.ResourceNodeState  `json:"resources,omitempty"`
}

const (
	defaultSceneWindowSize = 160
	maxSceneWindowSize     = 257
	defaultOverviewStep    = 100
)

type SceneBounds struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type PlanetSceneRequest struct {
	NearX, NearY, Radius int
	X                    int
	Y                    int
	Width                int
	Height               int
}

type SurfacePatch struct {
	Bounds   SceneBounds          `json:"bounds"`
	Terrain  [][]terrain.TileType `json:"terrain"`
	Height   [][]float64          `json:"height,omitempty"`
	Visible  [][]bool             `json:"visible"`
	Explored [][]bool             `json:"explored"`
}

type PlanetSceneView struct {
	SurfacePatches []SurfacePatch              `json:"surface_patches,omitempty"`
	PlanetID       string                      `json:"planet_id"`
	SystemID       string                      `json:"system_id,omitempty"`
	Name           string                      `json:"name,omitempty"`
	Discovered     bool                        `json:"discovered"`
	Kind           mapmodel.PlanetKind         `json:"kind,omitempty"`
	MapWidth       int                         `json:"map_width"`
	MapHeight      int                         `json:"map_height"`
	Surface        surface.Metadata            `json:"surface"`
	Tick           int64                       `json:"tick"`
	Bounds         SceneBounds                 `json:"bounds"`
	Terrain        [][]terrain.TileType        `json:"terrain,omitempty"`
	Height         [][]float64                 `json:"height,omitempty"`
	Environment    *mapmodel.PlanetEnvironment `json:"environment,omitempty"`
	Visible        [][]bool                    `json:"visible,omitempty"`
	Explored       [][]bool                    `json:"explored,omitempty"`
	Buildings      map[string]*model.Building  `json:"buildings,omitempty"`
	Units          map[string]*model.Unit      `json:"units,omitempty"`
	// MechaOperators 是本玩家机甲单位的操作者（unit ID → operator，仅非空项）：
	// 3D 行星场景据此在机甲头顶画 operator 名牌（第 22 轮契约 §5）。
	MechaOperators map[string]string          `json:"mecha_operators,omitempty"`
	Resources      []*model.ResourceNodeState `json:"resources,omitempty"`
	BuildingCount  int                        `json:"building_count,omitempty"`
	UnitCount      int                        `json:"unit_count,omitempty"`
	ResourceCount  int                        `json:"resource_count,omitempty"`
}

type PlanetOverviewRequest struct {
	Step int
}

type PlanetOverviewView struct {
	PlanetID       string               `json:"planet_id"`
	SystemID       string               `json:"system_id,omitempty"`
	Name           string               `json:"name,omitempty"`
	Discovered     bool                 `json:"discovered"`
	Kind           mapmodel.PlanetKind  `json:"kind,omitempty"`
	MapWidth       int                  `json:"map_width"`
	MapHeight      int                  `json:"map_height"`
	Surface        surface.Metadata     `json:"surface"`
	Tick           int64                `json:"tick"`
	Step           int                  `json:"step"`
	CellsWidth     int                  `json:"cells_width"`
	CellsHeight    int                  `json:"cells_height"`
	Terrain        [][]terrain.TileType `json:"terrain,omitempty"`
	Visible        [][]bool             `json:"visible,omitempty"`
	Explored       [][]bool             `json:"explored,omitempty"`
	ResourceCounts [][]int              `json:"resource_counts,omitempty"`
	BuildingCounts [][]int              `json:"building_counts,omitempty"`
	UnitCounts     [][]int              `json:"unit_counts,omitempty"`
	BuildingCount  int                  `json:"building_count,omitempty"`
	UnitCount      int                  `json:"unit_count,omitempty"`
	ResourceCount  int                  `json:"resource_count,omitempty"`
}

func clampSceneBounds(req PlanetSceneRequest, maxWidth, maxHeight int) SceneBounds {
	width := req.Width
	if width <= 0 {
		width = defaultSceneWindowSize
	}
	if width > maxSceneWindowSize {
		width = maxSceneWindowSize
	}
	if maxWidth > 0 && width > maxWidth {
		width = maxWidth
	}

	height := req.Height
	if height <= 0 {
		height = defaultSceneWindowSize
	}
	if height > maxSceneWindowSize {
		height = maxSceneWindowSize
	}
	if maxHeight > 0 && height > maxHeight {
		height = maxHeight
	}

	x := req.X
	y := req.Y
	if x < 0 {
		x = 0
	}
	if y < 0 {
		y = 0
	}
	if maxWidth > 0 && x+width > maxWidth {
		x = maxWidth - width
	}
	if maxHeight > 0 && y+height > maxHeight {
		y = maxHeight - height
	}
	if x < 0 {
		x = 0
	}
	if y < 0 {
		y = 0
	}

	return SceneBounds{
		X:      x,
		Y:      y,
		Width:  width,
		Height: height,
	}
}

func clampOverviewStep(req PlanetOverviewRequest, maxWidth, maxHeight int) int {
	step := req.Step
	if step <= 0 {
		step = defaultOverviewStep
	}
	maxDimension := maxWidth
	if maxHeight > maxDimension {
		maxDimension = maxHeight
	}
	if maxDimension > 0 && step > maxDimension {
		step = maxDimension
	}
	if step < 1 {
		step = 1
	}
	return step
}

func overviewDimensions(mapWidth, mapHeight, step int) (int, int) {
	if step <= 0 {
		return 0, 0
	}
	return (mapWidth + step - 1) / step, (mapHeight + step - 1) / step
}

func makeBoolGrid(width, height int) [][]bool {
	if width <= 0 || height <= 0 {
		return nil
	}
	grid := make([][]bool, height)
	for y := 0; y < height; y++ {
		grid[y] = make([]bool, width)
	}
	return grid
}

func makeCountGrid(width, height int) [][]int {
	if width <= 0 || height <= 0 {
		return nil
	}
	grid := make([][]int, height)
	for y := 0; y < height; y++ {
		grid[y] = make([]int, width)
	}
	return grid
}

func dominantTerrain(counts map[terrain.TileType]int) terrain.TileType {
	if len(counts) == 0 {
		return terrain.TileType("unknown")
	}
	priority := []terrain.TileType{
		terrain.TileBuildable,
		terrain.TileWater,
		terrain.TileLava,
		terrain.TileBlocked,
		terrain.TileType("unknown"),
	}
	best := terrain.TileType("unknown")
	bestCount := -1
	for _, candidate := range priority {
		if counts[candidate] > bestCount {
			best = candidate
			bestCount = counts[candidate]
		}
	}
	return best
}

func aggregateTerrainGrid(terrainGrid [][]terrain.TileType, mapWidth, mapHeight, step int) [][]terrain.TileType {
	cellsWidth, cellsHeight := overviewDimensions(mapWidth, mapHeight, step)
	if cellsWidth == 0 || cellsHeight == 0 {
		return nil
	}
	out := make([][]terrain.TileType, cellsHeight)
	for cellY := 0; cellY < cellsHeight; cellY++ {
		row := make([]terrain.TileType, cellsWidth)
		yStart := cellY * step
		yEnd := yStart + step
		if yEnd > mapHeight {
			yEnd = mapHeight
		}
		for cellX := 0; cellX < cellsWidth; cellX++ {
			xStart := cellX * step
			xEnd := xStart + step
			if xEnd > mapWidth {
				xEnd = mapWidth
			}
			counts := make(map[terrain.TileType]int)
			for y := yStart; y < yEnd && y < len(terrainGrid); y++ {
				sourceRow := terrainGrid[y]
				for x := xStart; x < xEnd && x < len(sourceRow); x++ {
					counts[sourceRow[x]] += 1
				}
			}
			row[cellX] = dominantTerrain(counts)
		}
		out[cellY] = row
	}
	return out
}

func aggregateBoolGrid(grid [][]bool, mapWidth, mapHeight, step int) [][]bool {
	cellsWidth, cellsHeight := overviewDimensions(mapWidth, mapHeight, step)
	out := makeBoolGrid(cellsWidth, cellsHeight)
	for cellY := 0; cellY < cellsHeight; cellY++ {
		yStart := cellY * step
		yEnd := yStart + step
		if yEnd > mapHeight {
			yEnd = mapHeight
		}
		for cellX := 0; cellX < cellsWidth; cellX++ {
			xStart := cellX * step
			xEnd := xStart + step
			if xEnd > mapWidth {
				xEnd = mapWidth
			}
			found := false
			for y := yStart; y < yEnd && y < len(grid) && !found; y++ {
				sourceRow := grid[y]
				for x := xStart; x < xEnd && x < len(sourceRow); x++ {
					if sourceRow[x] {
						out[cellY][cellX] = true
						found = true
						break
					}
				}
			}
		}
	}
	return out
}

func incrementCountCell(grid [][]int, step int, position model.Position) {
	if len(grid) == 0 || step <= 0 {
		return
	}
	cellX := position.X / step
	cellY := position.Y / step
	if cellY < 0 || cellY >= len(grid) {
		return
	}
	if cellX < 0 || cellX >= len(grid[cellY]) {
		return
	}
	grid[cellY][cellX] += 1
}

func aggregateBuildingCounts(buildings map[string]*model.Building, mapWidth, mapHeight, step int) [][]int {
	cellsWidth, cellsHeight := overviewDimensions(mapWidth, mapHeight, step)
	out := makeCountGrid(cellsWidth, cellsHeight)
	for _, building := range buildings {
		if building == nil {
			continue
		}
		incrementCountCell(out, step, building.Position)
	}
	return out
}

func aggregateUnitCounts(units map[string]*model.Unit, mapWidth, mapHeight, step int) [][]int {
	cellsWidth, cellsHeight := overviewDimensions(mapWidth, mapHeight, step)
	out := makeCountGrid(cellsWidth, cellsHeight)
	for _, unit := range units {
		if unit == nil {
			continue
		}
		incrementCountCell(out, step, unit.Position)
	}
	return out
}

func aggregateResourceSliceCounts(resources []*model.ResourceNodeState, mapWidth, mapHeight, step int) [][]int {
	cellsWidth, cellsHeight := overviewDimensions(mapWidth, mapHeight, step)
	out := makeCountGrid(cellsWidth, cellsHeight)
	for _, resource := range resources {
		if resource == nil {
			continue
		}
		incrementCountCell(out, step, resource.Position)
	}
	return out
}

func aggregateResourceMapCounts(resources map[string]*model.ResourceNodeState, mapWidth, mapHeight, step int) [][]int {
	cellsWidth, cellsHeight := overviewDimensions(mapWidth, mapHeight, step)
	out := makeCountGrid(cellsWidth, cellsHeight)
	for _, resource := range resources {
		if resource == nil {
			continue
		}
		incrementCountCell(out, step, resource.Position)
	}
	return out
}

func sliceTerrain(terrainGrid [][]terrain.TileType, bounds SceneBounds) [][]terrain.TileType {
	if bounds.Width <= 0 || bounds.Height <= 0 || len(terrainGrid) == 0 {
		return nil
	}
	out := make([][]terrain.TileType, 0, bounds.Height)
	for y := 0; y < bounds.Height; y++ {
		sourceY := bounds.Y + y
		if sourceY < 0 || sourceY >= len(terrainGrid) {
			break
		}
		row := terrainGrid[sourceY]
		if bounds.X < 0 || bounds.X >= len(row) {
			out = append(out, []terrain.TileType{})
			continue
		}
		endX := bounds.X + bounds.Width
		if endX > len(row) {
			endX = len(row)
		}
		out = append(out, append([]terrain.TileType(nil), row[bounds.X:endX]...))
	}
	return out
}

func pointInBounds(position model.Position, bounds SceneBounds) bool {
	return position.X >= bounds.X &&
		position.X < bounds.X+bounds.Width &&
		position.Y >= bounds.Y &&
		position.Y < bounds.Y+bounds.Height
}

func filterBuildingsInBounds(buildings map[string]*model.Building, bounds SceneBounds) map[string]*model.Building {
	if len(buildings) == 0 {
		return map[string]*model.Building{}
	}
	out := make(map[string]*model.Building)
	for id, building := range buildings {
		if building == nil || !pointInBounds(building.Position, bounds) {
			continue
		}
		// 克隆：视图在响应编码时已经出了世界锁，把活的 Building 指针直接交给
		// json.Encoder 会和结算协程并发读同一个 map（production/conveyor 等），
		// 高 tick 率下就是 "concurrent map iteration and map write" 直接崩服。
		out[id] = building.Clone()
	}
	return out
}

func filterUnitsInBounds(units map[string]*model.Unit, bounds SceneBounds) map[string]*model.Unit {
	if len(units) == 0 {
		return map[string]*model.Unit{}
	}
	out := make(map[string]*model.Unit)
	for id, unit := range units {
		if unit == nil || !pointInBounds(unit.Position, bounds) {
			continue
		}
		out[id] = unit.Clone()
	}
	return out
}

// mechaOperatorsIn 返回可见机甲单位 → 操作者（operator 为空的不进表）。
// 只看请求玩家自己的机甲档案：别人的机甲绑定关系不对外暴露。
func mechaOperatorsIn(units map[string]*model.Unit, player *model.PlayerState) map[string]string {
	if player == nil || len(units) == 0 || len(player.Mechas) == 0 {
		return nil
	}
	out := make(map[string]string)
	for id := range units {
		record := player.Mechas[id]
		if record == nil || record.Operator == "" {
			continue
		}
		out[id] = record.Operator
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func filterResourcesInBounds(resources []*model.ResourceNodeState, bounds SceneBounds) []*model.ResourceNodeState {
	if len(resources) == 0 {
		return []*model.ResourceNodeState{}
	}
	out := make([]*model.ResourceNodeState, 0, len(resources))
	for _, resource := range resources {
		if resource == nil || !pointInBounds(resource.Position, bounds) {
			continue
		}
		out = append(out, resource.Clone())
	}
	return out
}

func filterDynamicResourcesInBounds(resources map[string]*model.ResourceNodeState, bounds SceneBounds) []*model.ResourceNodeState {
	if len(resources) == 0 {
		return []*model.ResourceNodeState{}
	}
	ids := make([]string, 0)
	for id, resource := range resources {
		if resource == nil || !pointInBounds(resource.Position, bounds) {
			continue
		}
		ids = append(ids, id)
	}
	sort.Strings(ids)
	out := make([]*model.ResourceNodeState, 0, len(ids))
	for _, id := range ids {
		out = append(out, resources[id].Clone())
	}
	return out
}

// Planet returns the detailed planet view filtered by player visibility.
func (ql *Layer) Planet(ws *model.WorldState, playerID, planetID string) (*PlanetView, bool) {
	planet, ok := ql.maps.Planet(planetID)
	if !ok {
		return nil, false
	}
	discovered := ql.discovery.IsPlanetDiscovered(playerID, planetID)
	view := &PlanetView{
		Surface:    (surface.Grid{Size: planet.FaceSize}).Metadata(),
		PlanetID:   planet.ID,
		Discovered: discovered,
	}
	if !discovered {
		return view, true
	}

	ws.RLock()
	defer ws.RUnlock()

	view.Name = planet.Name
	view.Kind = planet.Kind
	orbit := planet.Orbit
	view.Orbit = &orbit
	if len(planet.Moons) > 0 {
		view.Moons = append([]mapmodel.Moon(nil), planet.Moons...)
	}
	view.MapWidth = planet.Width
	view.MapHeight = planet.Height
	view.Surface = (surface.Grid{Size: planet.FaceSize}).Metadata()
	view.Tick = ws.Tick
	view.Terrain = planet.Terrain
	env := planet.Environment
	view.Environment = &env

	if ws.PlanetID == planetID {
		view.Terrain = sliceWorldTerrain(ws, SceneBounds{Width: ws.MapWidth, Height: ws.MapHeight})
		// 同 planetSceneWindow：响应编码在世界锁外进行，实体必须克隆后再交给编码器。
		view.Buildings = cloneBuildings(ql.vis.FilterBuildings(ws, playerID))
		view.Units = cloneUnits(ql.vis.FilterUnits(ws, playerID))
		view.Resources = sortedResources(ws)
	} else {
		view.Buildings = map[string]*model.Building{}
		view.Units = map[string]*model.Unit{}
		view.Resources = staticPlanetResources(planet)
	}

	return view, true
}

// cloneBuildings / cloneUnits：把可见性过滤的结果克隆一份，交给锁外的 JSON 编码器。
func cloneBuildings(buildings map[string]*model.Building) map[string]*model.Building {
	out := make(map[string]*model.Building, len(buildings))
	for id, building := range buildings {
		out[id] = building.Clone()
	}
	return out
}

func cloneUnits(units map[string]*model.Unit) map[string]*model.Unit {
	out := make(map[string]*model.Unit, len(units))
	for id, unit := range units {
		out[id] = unit.Clone()
	}
	return out
}

// PlanetScene returns a viewport-sized planet slice for large-map rendering.
func (ql *Layer) planetSceneWindow(ws *model.WorldState, playerID, planetID string, req PlanetSceneRequest) (*PlanetSceneView, bool) {
	planet, ok := ql.maps.Planet(planetID)
	if !ok {
		return nil, false
	}

	discovered := ql.discovery.IsPlanetDiscovered(playerID, planetID)
	bounds := clampSceneBounds(req, planet.Width, planet.Height)
	view := &PlanetSceneView{
		PlanetID:   planet.ID,
		SystemID:   planet.SystemID,
		Discovered: discovered,
		MapWidth:   planet.Width,
		MapHeight:  planet.Height,
		Surface:    (surface.Grid{Size: planet.FaceSize}).Metadata(),
		Bounds:     bounds,
	}
	if !discovered {
		return view, true
	}

	view.Name = planet.Name
	view.Kind = planet.Kind
	env := planet.Environment
	view.Environment = &env
	view.Terrain = sliceTerrain(planet.Terrain, bounds)
	view.Height = sliceHeight(planet.Elevation, bounds)

	if ws == nil {
		return view, true
	}

	ws.RLock()
	defer ws.RUnlock()

	view.Tick = ws.Tick
	if ws.PlanetID == planetID {
		view.Terrain = sliceWorldTerrain(ws, bounds)
		fog := ql.vis.FogRegion(ws, playerID, bounds.X, bounds.Y, bounds.Width, bounds.Height)
		view.Visible = fog.Visible
		view.Explored = fog.Explored
		view.Height = maskHeightToExplored(view.Height, view.Explored)

		visibleBuildings := ql.vis.FilterBuildings(ws, playerID)
		visibleUnits := ql.vis.FilterUnits(ws, playerID)
		view.BuildingCount = len(visibleBuildings)
		view.UnitCount = len(visibleUnits)
		view.ResourceCount = len(ws.Resources)
		view.Buildings = filterBuildingsInBounds(visibleBuildings, bounds)
		view.Units = filterUnitsInBounds(visibleUnits, bounds)
		view.MechaOperators = mechaOperatorsIn(view.Units, ws.Players[playerID])
		view.Resources = filterDynamicResourcesInBounds(ws.Resources, bounds)
		return view, true
	}

	view.Visible = blankFog(bounds.Width, bounds.Height)
	view.Explored = ql.vis.ExploredRegionSnapshot(planet.ID, planet.Width, planet.Height, bounds.X, bounds.Y, bounds.Width, bounds.Height, playerID)
	view.Height = maskHeightToExplored(view.Height, view.Explored)
	view.Buildings = map[string]*model.Building{}
	view.Units = map[string]*model.Unit{}
	allResources := staticPlanetResources(planet)
	view.ResourceCount = len(allResources)
	view.Resources = filterResourcesInBounds(allResources, bounds)
	return view, true
}

// PlanetOverview returns a downsampled whole-planet view for global zoom rendering.
func (ql *Layer) PlanetOverview(ws *model.WorldState, playerID, planetID string, req PlanetOverviewRequest) (*PlanetOverviewView, bool) {
	planet, ok := ql.maps.Planet(planetID)
	if !ok {
		return nil, false
	}

	discovered := ql.discovery.IsPlanetDiscovered(playerID, planetID)
	step := clampOverviewStep(req, planet.Width, planet.Height)
	// Keep every overview bucket inside one cube face.
	step = min(step, planet.FaceSize)
	for step > 1 && planet.FaceSize%step != 0 {
		step--
	}
	cellsWidth, cellsHeight := overviewDimensions(planet.Width, planet.Height, step)
	view := &PlanetOverviewView{
		PlanetID:    planet.ID,
		SystemID:    planet.SystemID,
		Discovered:  discovered,
		MapWidth:    planet.Width,
		MapHeight:   planet.Height,
		Surface:     (surface.Grid{Size: planet.FaceSize}).Metadata(),
		Step:        step,
		CellsWidth:  cellsWidth,
		CellsHeight: cellsHeight,
	}
	if !discovered {
		return view, true
	}

	view.Name = planet.Name
	view.Kind = planet.Kind
	view.Terrain = aggregateTerrainGrid(planet.Terrain, planet.Width, planet.Height, step)
	view.BuildingCounts = makeCountGrid(cellsWidth, cellsHeight)
	view.UnitCounts = makeCountGrid(cellsWidth, cellsHeight)
	view.ResourceCounts = makeCountGrid(cellsWidth, cellsHeight)
	view.Visible = makeBoolGrid(cellsWidth, cellsHeight)
	view.Explored = makeBoolGrid(cellsWidth, cellsHeight)

	if ws == nil {
		return view, true
	}

	ws.RLock()
	defer ws.RUnlock()

	view.Tick = ws.Tick
	if ws.PlanetID == planetID {
		view.Terrain = aggregateTerrainGrid(sliceWorldTerrain(ws, SceneBounds{Width: ws.MapWidth, Height: ws.MapHeight}), ws.MapWidth, ws.MapHeight, step)
		fog := ql.vis.FogState(ws, playerID)
		visibleBuildings := ql.vis.FilterBuildings(ws, playerID)
		visibleUnits := ql.vis.FilterUnits(ws, playerID)

		view.Visible = aggregateBoolGrid(fog.Visible, planet.Width, planet.Height, step)
		view.Explored = aggregateBoolGrid(fog.Explored, planet.Width, planet.Height, step)
		view.BuildingCount = len(visibleBuildings)
		view.UnitCount = len(visibleUnits)
		view.ResourceCount = len(ws.Resources)
		view.BuildingCounts = aggregateBuildingCounts(visibleBuildings, planet.Width, planet.Height, step)
		view.UnitCounts = aggregateUnitCounts(visibleUnits, planet.Width, planet.Height, step)
		view.ResourceCounts = aggregateResourceMapCounts(ws.Resources, planet.Width, planet.Height, step)
		return view, true
	}

	view.Explored = aggregateBoolGrid(
		ql.vis.ExploredSnapshot(planet.ID, planet.Width, planet.Height, playerID),
		planet.Width,
		planet.Height,
		step,
	)
	allResources := staticPlanetResources(planet)
	view.ResourceCount = len(allResources)
	view.ResourceCounts = aggregateResourceSliceCounts(allResources, planet.Width, planet.Height, step)
	return view, true
}

func maskedDistanceMatrix(matrix [][]float64, systems []SystemRef, discovered bool) [][]float64 {
	if !discovered || len(matrix) == 0 || len(systems) == 0 {
		return nil
	}
	size := len(matrix)
	masked := make([][]float64, size)
	for i := 0; i < size; i++ {
		rowSize := len(matrix[i])
		row := make([]float64, rowSize)
		for j := 0; j < rowSize; j++ {
			if i >= len(systems) || j >= len(systems) || !systems[i].Discovered || !systems[j].Discovered {
				row[j] = -1
			} else {
				row[j] = matrix[i][j]
			}
		}
		masked[i] = row
	}
	return masked
}

func sortedResources(ws *model.WorldState) []*model.ResourceNodeState {
	if ws == nil || len(ws.Resources) == 0 {
		return []*model.ResourceNodeState{}
	}
	ids := make([]string, 0, len(ws.Resources))
	for id := range ws.Resources {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	res := make([]*model.ResourceNodeState, 0, len(ids))
	for _, id := range ids {
		res = append(res, ws.Resources[id])
	}
	return res
}

func staticPlanetResources(planet *mapmodel.Planet) []*model.ResourceNodeState {
	if planet == nil || len(planet.Resources) == 0 {
		return []*model.ResourceNodeState{}
	}
	res := make([]*model.ResourceNodeState, 0, len(planet.Resources))
	for i := range planet.Resources {
		node := planet.Resources[i]
		state := &model.ResourceNodeState{
			ID:           node.ID,
			PlanetID:     node.PlanetID,
			Kind:         string(node.Kind),
			Behavior:     string(node.Behavior),
			Position:     model.Position{X: node.Position.X, Y: node.Position.Y},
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
		res = append(res, state)
	}
	sort.Slice(res, func(i, j int) bool {
		return res[i].ID < res[j].ID
	})
	return res
}

func blankFog(w, h int) [][]bool {
	fog := make([][]bool, h)
	for y := range fog {
		fog[y] = make([]bool, w)
	}
	return fog
}

// PlanetScene returns an atlas window plus bounded face-local patches across seams.
func (ql *Layer) PlanetScene(ws *model.WorldState, playerID, planetID string, req PlanetSceneRequest) (*PlanetSceneView, bool) {
	view, ok := ql.planetSceneWindow(ws, playerID, planetID, req)
	if !ok || !view.Discovered || req.Radius <= 0 {
		return view, ok
	}
	grid := surface.Grid{Size: view.Surface.FaceSize}
	center := surface.Tile{X: req.NearX, Y: req.NearY}
	if !grid.Valid(center) {
		return nil, false
	}
	radius := min(req.Radius, 128)
	boxes := map[int]SceneBounds{}
	for _, tile := range grid.Disc(center, radius) {
		face := tile.X/grid.Size + 3*(tile.Y/grid.Size)
		box, exists := boxes[face]
		if !exists {
			boxes[face] = SceneBounds{X: tile.X, Y: tile.Y, Width: 1, Height: 1}
			continue
		}
		maxX, maxY := max(box.X+box.Width-1, tile.X), max(box.Y+box.Height-1, tile.Y)
		box.X = min(box.X, tile.X)
		box.Y = min(box.Y, tile.Y)
		box.Width = maxX - box.X + 1
		box.Height = maxY - box.Y + 1
		boxes[face] = box
	}
	resources := map[string]bool{}
	for _, resource := range view.Resources {
		resources[resource.ID] = true
	}
	for face := 0; face < 6; face++ {
		box, exists := boxes[face]
		if !exists {
			continue
		}
		b := view.Bounds
		if box.X >= b.X && box.Y >= b.Y && box.X+box.Width <= b.X+b.Width && box.Y+box.Height <= b.Y+b.Height {
			continue
		}
		patch, _ := ql.planetSceneWindow(ws, playerID, planetID, PlanetSceneRequest{X: box.X, Y: box.Y, Width: box.Width, Height: box.Height})
		// Supplemental tiles carry no unexplored terrain information.
		for y, row := range patch.Terrain {
			for x := range row {
				if y >= len(patch.Explored) || x >= len(patch.Explored[y]) || !patch.Explored[y][x] {
					row[x] = terrain.TileType("unknown")
					if y < len(patch.Height) && x < len(patch.Height[y]) {
						patch.Height[y][x] = 0
					}
				}
			}
		}
		patch.Height = omitFlatHeight(patch.Height)
		view.SurfacePatches = append(view.SurfacePatches, SurfacePatch{Bounds: patch.Bounds, Terrain: patch.Terrain, Height: patch.Height, Visible: patch.Visible, Explored: patch.Explored})
		if view.Buildings == nil {
			view.Buildings = map[string]*model.Building{}
		}
		if view.Units == nil {
			view.Units = map[string]*model.Unit{}
		}
		for id, b := range patch.Buildings {
			view.Buildings[id] = b
		}
		for id, u := range patch.Units {
			view.Units[id] = u
		}
		for _, resource := range patch.Resources {
			x, y := resource.Position.X-patch.Bounds.X, resource.Position.Y-patch.Bounds.Y
			if y < 0 || y >= len(patch.Explored) || x < 0 || x >= len(patch.Explored[y]) || !patch.Explored[y][x] {
				continue
			}
			if !resources[resource.ID] {
				view.Resources = append(view.Resources, resource)
				resources[resource.ID] = true
			}
		}
	}
	return view, true
}

package gateway_test

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"siliconworld/internal/config"
	"siliconworld/internal/gamecore"
	"siliconworld/internal/gamedir"
	"siliconworld/internal/gateway"
	"siliconworld/internal/mapconfig"
	"siliconworld/internal/mapgen"
	"siliconworld/internal/model"
	"siliconworld/internal/queue"
	"siliconworld/internal/snapshot"
	"siliconworld/internal/startup"
	"siliconworld/internal/visibility"
)

func newTestServer(t *testing.T) (*gateway.Server, *gamecore.GameCore) {
	t.Helper()
	cfg := &config.Config{
		Battlefield: config.BattlefieldConfig{
			MapSeed: "test", MaxTickRate: 10,
		},
		Players: []config.PlayerConfig{
			{PlayerID: "p1", Key: "key1", Role: "admin"},
			{PlayerID: "p2", Key: "key2"},
		},
		Server: config.ServerConfig{Port: 9090},
	}
	mapCfg := &mapconfig.Config{
		Galaxy: mapconfig.GalaxyConfig{SystemCount: 1},
		System: mapconfig.SystemConfig{PlanetsPerSystem: 1},
		Planet: mapconfig.PlanetConfig{FaceSize: 16, ResourceDensity: 12},
	}
	maps := mapgen.Generate(mapCfg, cfg.Battlefield.MapSeed)
	q := queue.New()
	bus := gamecore.NewEventBus()
	core := gamecore.New(cfg, maps, q, bus, nil)
	srv := gateway.New(startup.NewStaticRuntime(startup.NewSession(cfg, maps, core, bus, q, startup.OriginNew)))
	return srv, core
}

func postCommandRequest(t *testing.T, srv *gateway.Server, req model.CommandRequest) model.CommandResponse {
	t.Helper()

	body, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal command request: %v", err)
	}
	httpReq := httptest.NewRequest("POST", "/commands", bytes.NewReader(body))
	httpReq.Header.Set("Authorization", "Bearer key1")
	httpReq.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, httpReq)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d: %s", rec.Code, rec.Body.String())
	}

	var resp model.CommandResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode command response: %v", err)
	}
	return resp
}

func getAuthorizedJSON(t *testing.T, srv *gateway.Server, path string) map[string]any {
	t.Helper()

	req := httptest.NewRequest("GET", path, nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for %s, got %d: %s", path, rec.Code, rec.Body.String())
	}

	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode %s response: %v", path, err)
	}
	return body
}

func waitForCondition(t *testing.T, timeout time.Duration, cond func() bool, failure string) {
	t.Helper()

	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal(failure)
}

func TestHealthEndpoint(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/health", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if body["status"] != "ok" {
		t.Errorf("expected status=ok, got %v", body["status"])
	}
}

func TestUnauthorizedRequest(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/state/summary", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

func TestInvalidKey(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/state/summary", nil)
	req.Header.Set("Authorization", "Bearer invalid-key")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

func TestStateSummaryAuthorized(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/state/summary", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if _, ok := body["tick"]; !ok {
		t.Error("response should include tick")
	}
}

func TestPostCommandsMissingRequestID(t *testing.T) {
	srv, _ := newTestServer(t)

	payload := model.CommandRequest{
		IssuerType: "player",
		IssuerID:   "p1",
		Commands: []model.Command{
			{Type: model.CmdScanGalaxy, Target: model.CommandTarget{GalaxyID: "galaxy-1"}},
		},
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/commands", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer key1")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", rec.Code)
	}
}

func TestPostCommandsValid(t *testing.T) {
	srv, _ := newTestServer(t)

	payload := model.CommandRequest{
		RequestID:  "req-test-001",
		IssuerType: "player",
		IssuerID:   "p1",
		Commands: []model.Command{
			{
				Type: model.CmdScanGalaxy,
				Target: model.CommandTarget{
					Layer:    "galaxy",
					GalaxyID: "galaxy-1",
				},
			},
		},
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/commands", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer key1")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp model.CommandResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if resp.RequestID != "req-test-001" {
		t.Errorf("expected request_id=req-test-001, got %s", resp.RequestID)
	}
	if !resp.Accepted {
		t.Error("expected accepted=true")
	}
}

func TestSwitchActivePlanetCommandUpdatesSummaryEndpoint(t *testing.T) {
	srv, core := newTwoPlanetRuntimeServer(t)
	go core.Run()
	defer core.Stop()

	initialActive := core.ActivePlanetID()

	// 第 22 轮 §1：非出生行星开局没有据点，switch_active_planet 会被拒。
	// 先把机甲投送过去（投送过去的机甲本身就是据点），再切焦点。
	dispatch := postCommandRequest(t, srv, model.CommandRequest{
		RequestID:  "req-dispatch-to-planet-1-1",
		IssuerType: "player",
		IssuerID:   "p1",
		Commands: []model.Command{{
			Type:   model.CmdDispatchMecha,
			Target: model.CommandTarget{Layer: "planet", PlanetID: "planet-1-1"},
		}},
	})
	if !dispatch.Accepted {
		t.Fatalf("expected dispatch_mecha request to be accepted, got %+v", dispatch.Results)
	}
	waitForCondition(t, 20*time.Second, func() bool {
		ws := core.WorldForPlanet("planet-1-1")
		if ws == nil {
			return false
		}
		ws.RLock()
		defer ws.RUnlock()
		for _, unit := range ws.Units {
			if unit != nil && unit.OwnerID == "p1" {
				return true
			}
		}
		return false
	}, "dispatch_mecha was not applied by tick loop")

	resp := postCommandRequest(t, srv, model.CommandRequest{
		RequestID:  "req-switch-active-planet",
		IssuerType: "player",
		IssuerID:   "p1",
		Commands: []model.Command{{
			Type:    model.CmdSwitchActivePlanet,
			Payload: map[string]any{"planet_id": "planet-1-1"},
		}},
	})
	if !resp.Accepted {
		t.Fatalf("expected switch_active_planet request to be accepted, got %+v", resp.Results)
	}

	// F4：switch_active_planet 只改玩家自己的焦点行星，全局活动行星保持不变。
	waitForCondition(t, 2*time.Second, func() bool {
		return core.FocusPlanetIDFor("p1") == "planet-1-1"
	}, "switch_active_planet was not applied by tick loop")
	if core.ActivePlanetID() != initialActive {
		t.Fatalf("expected global active planet to stay %s, got %s", initialActive, core.ActivePlanetID())
	}

	body := getAuthorizedJSON(t, srv, "/state/summary")
	if body["active_planet_id"] != initialActive {
		t.Fatalf("expected summary.active_planet_id to stay %s, got %v", initialActive, body["active_planet_id"])
	}
	players, _ := body["players"].(map[string]any)
	p1, _ := players["p1"].(map[string]any)
	if p1 == nil {
		t.Fatal("expected p1 in summary players")
	}
	if p1["focus_planet_id"] != "planet-1-1" {
		t.Fatalf("expected p1 focus_planet_id planet-1-1, got %v", p1["focus_planet_id"])
	}
}

func TestSetRayReceiverModeCommandUpdatesInspectEndpoint(t *testing.T) {
	srv, core := newTestServer(t)

	profile := model.BuildingProfileFor(model.BuildingTypeRayReceiver, 1)
	receiver := &model.Building{
		ID:          "rr-1",
		Type:        model.BuildingTypeRayReceiver,
		OwnerID:     "p1",
		Position:    model.Position{X: 4, Y: 4},
		HP:          profile.MaxHP,
		MaxHP:       profile.MaxHP,
		Level:       1,
		VisionRange: profile.VisionRange,
		Runtime:     profile.Runtime,
	}
	core.World().Buildings[receiver.ID] = receiver

	go core.Run()
	defer core.Stop()

	resp := postCommandRequest(t, srv, model.CommandRequest{
		RequestID:  "req-set-ray-mode",
		IssuerType: "player",
		IssuerID:   "p1",
		Commands: []model.Command{{
			Type: model.CmdSetRayReceiverMode,
			Payload: map[string]any{
				"building_id": receiver.ID,
				"mode":        "power",
			},
		}},
	})
	if !resp.Accepted {
		t.Fatalf("expected set_ray_receiver_mode request to be accepted, got %+v", resp.Results)
	}

	waitForCondition(t, 2*time.Second, func() bool {
		ws := core.World()
		ws.RLock()
		defer ws.RUnlock()
		return receiver.Runtime.Functions.RayReceiver != nil && receiver.Runtime.Functions.RayReceiver.Mode == model.RayReceiverModePower
	}, "set_ray_receiver_mode was not applied by tick loop")

	body := getAuthorizedJSON(t, srv, "/world/planets/planet-1-1/inspect?entity_kind=building&entity_id=rr-1")
	buildingBody, ok := body["building"].(map[string]any)
	if !ok {
		t.Fatalf("expected inspect response to include building payload, got %v", body)
	}
	runtimeBody, ok := buildingBody["runtime"].(map[string]any)
	if !ok {
		t.Fatalf("expected inspect response to include runtime payload, got %v", buildingBody)
	}
	functionsBody, ok := runtimeBody["functions"].(map[string]any)
	if !ok {
		t.Fatalf("expected inspect response to include runtime.functions, got %v", runtimeBody)
	}
	rayBody, ok := functionsBody["ray_receiver"].(map[string]any)
	if !ok {
		t.Fatalf("expected inspect response to include ray_receiver runtime, got %v", functionsBody)
	}
	if rayBody["mode"] != string(model.RayReceiverModePower) {
		t.Fatalf("expected inspect runtime ray receiver mode power, got %v", rayBody["mode"])
	}
}

func TestPostCommandsMissingIssuerType(t *testing.T) {
	srv, _ := newTestServer(t)

	payload := model.CommandRequest{
		RequestID: "req-missing-issuer-type",
		IssuerID:  "p1",
		Commands: []model.Command{
			{Type: model.CmdScanGalaxy, Target: model.CommandTarget{GalaxyID: "galaxy-1"}},
		},
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/commands", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer key1")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", rec.Code)
	}
}

func TestPostCommandsIssuerMismatch(t *testing.T) {
	srv, _ := newTestServer(t)

	payload := model.CommandRequest{
		RequestID:  "req-issuer-mismatch",
		IssuerType: "player",
		IssuerID:   "p2",
		Commands: []model.Command{
			{Type: model.CmdScanGalaxy, Target: model.CommandTarget{GalaxyID: "galaxy-1"}},
		},
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/commands", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer key1")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", rec.Code)
	}
}

func TestPostCommandsDuplicate(t *testing.T) {
	srv, _ := newTestServer(t)

	payload := model.CommandRequest{
		RequestID:  "req-dup-test",
		IssuerType: "player",
		IssuerID:   "p1",
		Commands: []model.Command{
			{Type: model.CmdScanGalaxy, Target: model.CommandTarget{GalaxyID: "galaxy-1"}},
		},
	}
	body, _ := json.Marshal(payload)

	// First request
	req1 := httptest.NewRequest("POST", "/commands", bytes.NewReader(body))
	req1.Header.Set("Authorization", "Bearer key1")
	req1.Header.Set("Content-Type", "application/json")
	rec1 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec1, req1)

	// Second request with same request_id
	body2, _ := json.Marshal(payload)
	req2 := httptest.NewRequest("POST", "/commands", bytes.NewReader(body2))
	req2.Header.Set("Authorization", "Bearer key1")
	req2.Header.Set("Content-Type", "application/json")
	rec2 := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec2, req2)

	var resp2 model.CommandResponse
	if err := json.Unmarshal(rec2.Body.Bytes(), &resp2); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if resp2.Accepted {
		t.Error("duplicate request should not be accepted")
	}
	if resp2.Results[0].Code != model.CodeDuplicate {
		t.Errorf("expected DUPLICATE code, got %s", resp2.Results[0].Code)
	}
}

func TestPostCommandsPermissionDenied(t *testing.T) {
	cfg := &config.Config{
		Battlefield: config.BattlefieldConfig{
			MapSeed: "test", MaxTickRate: 10,
		},
		Players: []config.PlayerConfig{
			{PlayerID: "p1", Key: "key1", Role: "observer"},
		},
		Server: config.ServerConfig{Port: 9090},
	}
	mapCfg := &mapconfig.Config{
		Galaxy: mapconfig.GalaxyConfig{SystemCount: 1},
		System: mapconfig.SystemConfig{PlanetsPerSystem: 1},
		Planet: mapconfig.PlanetConfig{FaceSize: 16, ResourceDensity: 12},
	}
	maps := mapgen.Generate(mapCfg, cfg.Battlefield.MapSeed)
	q := queue.New()
	bus := gamecore.NewEventBus()
	core := gamecore.New(cfg, maps, q, bus, nil)
	srv := gateway.New(startup.NewStaticRuntime(startup.NewSession(cfg, maps, core, bus, q, startup.OriginNew)))

	payload := model.CommandRequest{
		RequestID:  "req-perm-deny",
		IssuerType: "player",
		IssuerID:   "p1",
		Commands: []model.Command{
			{
				Type: model.CmdBuild,
				Target: model.CommandTarget{
					Position: &model.Position{X: 1, Y: 1},
				},
				Payload: map[string]any{
					"building_type": "mining_machine",
				},
			},
		},
	}
	body, _ := json.Marshal(payload)
	req := httptest.NewRequest("POST", "/commands", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer key1")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp model.CommandResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if resp.Accepted {
		t.Error("expected accepted=false due to permission denial")
	}
	if resp.Results[0].Code != model.CodeUnauthorized {
		t.Errorf("expected UNAUTHORIZED code, got %s", resp.Results[0].Code)
	}
	if len(resp.Results[0].Issues) == 0 || resp.Results[0].Issues[0].Code != model.IssueUnauthorized {
		t.Errorf("expected unauthorized issue, got %+v", resp.Results[0].Issues)
	}
}

func TestPostCommandsStructuredValidationIssues(t *testing.T) {
	srv, _ := newTestServer(t)

	cases := []struct {
		name  string
		cmd   model.Command
		field string
	}{
		{
			name: "build missing position",
			cmd: model.Command{
				Type:    model.CmdBuild,
				Payload: map[string]any{"building_type": "mining_machine"},
			},
			field: "target.position",
		},
		{
			name: "transfer_item missing building_id",
			cmd: model.Command{
				Type:    model.CmdTransferItem,
				Payload: map[string]any{"item_id": model.ItemSolarSail, "quantity": 1},
			},
			field: "payload.building_id",
		},
	}

	for i, cs := range cases {
		resp := postCommandRequest(t, srv, model.CommandRequest{
			RequestID:  "req-struct-issues-" + cs.name,
			IssuerType: "player",
			IssuerID:   "p1",
			Commands:   []model.Command{cs.cmd},
		})
		if resp.Accepted {
			t.Fatalf("case %d (%s): expected accepted=false", i, cs.name)
		}
		if len(resp.Results) != 1 {
			t.Fatalf("case %d (%s): expected 1 result, got %d", i, cs.name, len(resp.Results))
		}
		res := resp.Results[0]
		if res.Status != model.StatusRejected || res.Code != model.CodeValidationFailed {
			t.Fatalf("case %d (%s): expected rejected/VALIDATION_FAILED, got %s/%s", i, cs.name, res.Status, res.Code)
		}
		found := false
		for _, issue := range res.Issues {
			if issue.Field == cs.field && issue.Code == model.IssueMissingField {
				found = true
				if issue.Expected != "required" {
					t.Fatalf("case %d (%s): expected Expected=required, got %#v", i, cs.name, issue.Expected)
				}
				break
			}
		}
		if !found {
			t.Fatalf("case %d (%s): expected missing_field on %s, got %+v", i, cs.name, cs.field, res.Issues)
		}
		if res.Message == "" {
			t.Fatalf("case %d (%s): message should remain human-readable", i, cs.name)
		}
	}
}

func TestGalaxyEndpoint(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/world/galaxy", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if _, ok := body["systems"]; !ok {
		t.Error("galaxy response should include systems")
	}
}

func TestFogMapEndpointIsRemoved(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/world/planets/planet-1-1/fog", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404, got %d", rec.Code)
	}
}

func TestPlanetEndpointReturnsSummaryModel(t *testing.T) {
	srv, core := newTestServer(t)
	ws := core.World()
	ws.Lock()
	ws.Buildings["summary-building"] = &model.Building{
		ID:          "summary-building",
		Type:        model.BuildingTypeMiningMachine,
		OwnerID:     "p1",
		Position:    model.Position{X: 1, Y: 1},
		HP:          100,
		MaxHP:       100,
		Level:       1,
		VisionRange: 4,
	}
	ws.Units["summary-unit"] = &model.Unit{
		ID:          "summary-unit",
		Type:        "worker",
		OwnerID:     "p1",
		Position:    model.Position{X: 2, Y: 2},
		HP:          24,
		MaxHP:       24,
		VisionRange: 3,
	}
	ws.Resources["summary-resource"] = &model.ResourceNodeState{
		ID:       "summary-resource",
		PlanetID: ws.PlanetID,
		Position: model.Position{X: 3, Y: 3},
	}
	vis := visibility.New()
	expectedBuildingCount := len(vis.FilterBuildings(ws, "p1"))
	expectedUnitCount := len(vis.FilterUnits(ws, "p1"))
	expectedResourceCount := len(ws.Resources)
	ws.Unlock()

	req := httptest.NewRequest("GET", "/world/planets/planet-1-1", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if body["building_count"] != float64(expectedBuildingCount) {
		t.Fatalf("unexpected building_count: %v", body["building_count"])
	}
	if body["unit_count"] != float64(expectedUnitCount) {
		t.Fatalf("unexpected unit_count: %v", body["unit_count"])
	}
	if body["resource_count"] != float64(expectedResourceCount) {
		t.Fatalf("unexpected resource_count: %v", body["resource_count"])
	}
	if _, ok := body["terrain"]; ok {
		t.Fatal("planet summary should not expose terrain payload")
	}
	if _, ok := body["buildings"]; ok {
		t.Fatal("planet summary should not expose building payload")
	}
}

func TestPlanetSceneEndpointTranslatesViewportQuery(t *testing.T) {
	srv, core := newTestServer(t)
	ws := core.World()
	ws.Lock()
	ws.Buildings["scene-in"] = &model.Building{
		ID:          "scene-in",
		Type:        model.BuildingTypeMiningMachine,
		OwnerID:     "p1",
		Position:    model.Position{X: 3, Y: 4},
		HP:          100,
		MaxHP:       100,
		Level:       1,
		VisionRange: 4,
	}
	ws.Buildings["scene-out"] = &model.Building{
		ID:          "scene-out",
		Type:        model.BuildingTypeMiningMachine,
		OwnerID:     "p1",
		Position:    model.Position{X: 10, Y: 10},
		HP:          100,
		MaxHP:       100,
		Level:       1,
		VisionRange: 4,
	}
	ws.Unlock()

	req := httptest.NewRequest("GET", "/world/planets/planet-1-1/scene?x=2&y=3&width=4&height=2", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	bounds, ok := body["bounds"].(map[string]any)
	if !ok {
		t.Fatalf("expected bounds object, got %T", body["bounds"])
	}
	if bounds["x"] != float64(2) || bounds["y"] != float64(3) || bounds["width"] != float64(4) || bounds["height"] != float64(2) {
		t.Fatalf("unexpected bounds: %+v", bounds)
	}
	terrainRows, ok := body["terrain"].([]any)
	if !ok || len(terrainRows) != 2 {
		t.Fatalf("expected 2 cropped terrain rows, got %#v", body["terrain"])
	}
	firstRow, ok := terrainRows[0].([]any)
	if !ok || len(firstRow) != 4 {
		t.Fatalf("expected terrain row width 4, got %#v", terrainRows[0])
	}
	buildings, ok := body["buildings"].(map[string]any)
	if !ok {
		t.Fatalf("expected buildings payload, got %T", body["buildings"])
	}
	if _, exists := buildings["scene-in"]; !exists {
		t.Fatal("expected in-bounds building in scene payload")
	}
	if _, exists := buildings["scene-out"]; exists {
		t.Fatal("did not expect out-of-bounds building in scene payload")
	}
}

func TestPlanetInspectEndpointReturnsStructuredEntityPayload(t *testing.T) {
	srv, core := newTestServer(t)
	ws := core.World()
	ws.Lock()
	ws.Buildings["inspect-building"] = &model.Building{
		ID:          "inspect-building",
		Type:        model.BuildingTypeMiningMachine,
		OwnerID:     "p1",
		Position:    model.Position{X: 4, Y: 5},
		HP:          120,
		MaxHP:       150,
		Level:       2,
		VisionRange: 5,
	}
	ws.Unlock()

	req := httptest.NewRequest("GET", "/world/planets/planet-1-1/inspect?entity_kind=building&entity_id=inspect-building", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if body["entity_kind"] != "building" {
		t.Fatalf("unexpected entity_kind: %v", body["entity_kind"])
	}
	if body["entity_id"] != "inspect-building" {
		t.Fatalf("unexpected entity_id: %v", body["entity_id"])
	}
	building, ok := body["building"].(map[string]any)
	if !ok {
		t.Fatalf("expected building payload, got %T", body["building"])
	}
	if building["id"] != "inspect-building" {
		t.Fatalf("unexpected building id: %v", building["id"])
	}
}

func TestPlanetInspectSorterEndpoints(t *testing.T) {
	srv, core := newTestServer(t)
	ws := core.World()
	makeSorter := func(id string, pos model.Position, rotation model.PlanRotation) *model.Building {
		profile := model.BuildingProfileFor(model.BuildingTypeSorterMk1, 1)
		b := &model.Building{
			ID:          id,
			Type:        model.BuildingTypeSorterMk1,
			OwnerID:     "p1",
			Position:    pos,
			Rotation:    rotation,
			HP:          profile.MaxHP,
			MaxHP:       profile.MaxHP,
			Level:       1,
			VisionRange: profile.VisionRange,
			Runtime:     profile.Runtime,
		}
		model.InitBuildingSorter(b)
		b.Runtime.State = model.BuildingWorkRunning
		return b
	}
	makeBelt := func(id string, pos model.Position) *model.Building {
		profile := model.BuildingProfileFor(model.BuildingTypeConveyorBeltMk1, 1)
		b := &model.Building{
			ID:          id,
			Type:        model.BuildingTypeConveyorBeltMk1,
			OwnerID:     "p1",
			Position:    pos,
			HP:          profile.MaxHP,
			MaxHP:       profile.MaxHP,
			Level:       1,
			VisionRange: profile.VisionRange,
			Runtime:     profile.Runtime,
		}
		model.InitBuildingConveyor(b)
		b.Conveyor.Output = model.ConveyorEast
		b.Conveyor.Input = model.ConveyorWest
		b.Runtime.State = model.BuildingWorkRunning
		return b
	}
	ws.Lock()
	// 取货带 (2,4) — 分拣器 (3,4) 正面东 — 放货带 (4,4)。
	ws.Buildings["belt-in"] = makeBelt("belt-in", model.Position{X: 2, Y: 4})
	ws.Buildings["belt-out"] = makeBelt("belt-out", model.Position{X: 4, Y: 4})
	ws.Buildings["sorter-ok"] = makeSorter("sorter-ok", model.Position{X: 3, Y: 4}, model.PlanRotation90)
	// 背面空的同款分拣器（朝北：正面 (3,3) 是空地）。
	ws.Buildings["sorter-empty"] = makeSorter("sorter-empty", model.Position{X: 3, Y: 4 + 2}, model.PlanRotation0)
	notSorterPos := model.Position{X: 20, Y: 20}
	ws.Buildings["not-sorter"] = &model.Building{
		ID: "not-sorter", Type: model.BuildingTypeWindTurbine, OwnerID: "p1",
		Position: notSorterPos, HP: 150, MaxHP: 150, Level: 1, VisionRange: 2,
	}
	for _, id := range []string{"belt-in", "belt-out", "sorter-ok", "sorter-empty"} {
		if err := ws.IndexBuilding(ws.Buildings[id]); err != nil {
			t.Fatalf("index %s: %v", id, err)
		}
	}
	// 非分拣器只登记锚点：地图开局已有建筑，整块占地可能被占。
	ws.TileBuilding[model.TileKey(notSorterPos.X, notSorterPos.Y)] = "not-sorter"
	ws.Unlock()

	get := func(id string) map[string]any {
		req := httptest.NewRequest("GET", "/world/planets/planet-1-1/inspect?entity_kind=building&entity_id="+id, nil)
		req.Header.Set("Authorization", "Bearer key1")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("inspect %s: %d %s", id, rec.Code, rec.Body.String())
		}
		var body map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid json: %v", err)
		}
		return body
	}

	body := get("sorter-ok")
	endpoints, ok := body["sorter_endpoints"].(map[string]any)
	if !ok {
		t.Fatalf("expected sorter_endpoints, got %#v", body["sorter_endpoints"])
	}
	pick, _ := endpoints["pick"].(map[string]any)
	drop, _ := endpoints["drop"].(map[string]any)
	if pick["building_id"] != "belt-in" || pick["direction"] != "west" || pick["steps"] != float64(1) {
		t.Fatalf("unexpected pick endpoint: %#v", pick)
	}
	if drop["building_id"] != "belt-out" || drop["direction"] != "east" {
		t.Fatalf("unexpected drop endpoint: %#v", drop)
	}

	body = get("sorter-empty")
	endpoints, ok = body["sorter_endpoints"].(map[string]any)
	if !ok {
		t.Fatalf("expected sorter_endpoints for empty sorter, got %#v", body["sorter_endpoints"])
	}
	pick, _ = endpoints["pick"].(map[string]any)
	if pick["reason"] != "no_building" {
		t.Fatalf("expected no_building reason, got %#v", pick)
	}

	// 非分拣器不下发该字段。
	body = get("not-sorter")
	if _, exists := body["sorter_endpoints"]; exists {
		t.Fatalf("non-sorter building must not carry sorter_endpoints: %#v", body["sorter_endpoints"])
	}
}

func TestPlanetSceneEndpoint(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/world/planets/planet-1-1/scene?x=2&y=3&width=8&height=6", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if _, ok := body["bounds"]; !ok {
		t.Fatalf("expected bounds in scene response: %v", body)
	}
}

func TestPlanetOverviewEndpoint(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/world/planets/planet-1-1/overview?step=4", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if body["step"] != float64(4) {
		t.Fatalf("expected step=4 in overview response: %v", body)
	}
	if _, ok := body["cells_width"]; !ok {
		t.Fatalf("expected cells_width in overview response: %v", body)
	}
}

func TestMetricsEndpoint(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/metrics", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
}

func TestMetricsEndpointIncludesDroppedEvents(t *testing.T) {
	cfg := &config.Config{
		Battlefield: config.BattlefieldConfig{MapSeed: "metrics-test", MaxTickRate: 10},
		Players: []config.PlayerConfig{
			{PlayerID: "p1", Key: "key1"},
		},
		Server: config.ServerConfig{Port: 9090},
	}
	mapCfg := &mapconfig.Config{
		Galaxy: mapconfig.GalaxyConfig{SystemCount: 1},
		System: mapconfig.SystemConfig{PlanetsPerSystem: 1},
		Planet: mapconfig.PlanetConfig{FaceSize: 16, ResourceDensity: 12},
	}
	maps := mapgen.Generate(mapCfg, cfg.Battlefield.MapSeed)
	q := queue.New()
	bus := gamecore.NewEventBus()
	core := gamecore.New(cfg, maps, q, bus, nil)
	srv := gateway.New(startup.NewStaticRuntime(startup.NewSession(cfg, maps, core, bus, q, startup.OriginNew)))

	ch := bus.Subscribe("metrics-sub", nil)
	defer bus.Unsubscribe("metrics-sub")

	events := make([]*model.GameEvent, 0, 300)
	for i := 0; i < 300; i++ {
		events = append(events, &model.GameEvent{
			EventID:   "evt-metrics",
			Tick:      int64(i + 1),
			EventType: model.EvtTickCompleted,
		})
	}
	bus.Publish(events)

	req := httptest.NewRequest("GET", "/metrics", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}

	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if got := body["dropped_events"]; got != float64(44) {
		t.Fatalf("expected dropped_events=44, got %v", got)
	}

	for i := 0; i < 256; i++ {
		select {
		case <-ch:
		default:
			t.Fatalf("expected event %d to remain buffered", i)
		}
	}
}

func TestEventSnapshotEndpoint(t *testing.T) {
	srv, core := newTestServer(t)
	core.EventHistory().Record([]*model.GameEvent{
		{EventID: "evt-10-1", Tick: 10, EventType: model.EvtTickCompleted, VisibilityScope: "all"},
		{EventID: "evt-10-2", Tick: 10, EventType: model.EvtCommandResult, VisibilityScope: "p1"},
	})

	req := httptest.NewRequest("GET", "/events/snapshot?since_tick=0&event_types=command_result", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var resp model.EventSnapshotResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if len(resp.EventTypes) != 1 || resp.EventTypes[0] != model.EvtCommandResult {
		t.Fatalf("unexpected event_types: %#v", resp.EventTypes)
	}
	if len(resp.Events) != 1 || resp.Events[0].EventType != model.EvtCommandResult {
		t.Fatalf("expected only command_result events, got %#v", resp.Events)
	}
}

func TestEventSnapshotRequiresEventTypes(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/events/snapshot?since_tick=0", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", rec.Code)
	}
}

func TestEventStreamRequiresEventTypes(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/events/stream", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d", rec.Code)
	}
}

func TestProductionAlertSnapshotEndpoint(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/alerts/production/snapshot?since_tick=0", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var resp model.ProductionAlertSnapshotResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if resp.Alerts == nil {
		t.Error("alerts field should be present")
	}
}

// 告警快照必须显式带 active 字段（客户端按它判断是否还要显示/画标记）：
// 未解除的 true，已解除的 false（试玩 1016 报告问题 2）。
func TestProductionAlertSnapshotExposesActiveField(t *testing.T) {
	srv, core := newTestServer(t)
	core.AlertHistory().Record([]*model.ProductionAlert{{
		AlertID: "alert-100-belt-belt_blocked", Tick: 100, Active: true, PlayerID: "p1",
		BuildingID: "belt-1", BuildingType: model.BuildingTypeConveyorBeltMk1,
		AlertType: model.AlertTypeBeltBlocked, Severity: model.AlertSeverityWarning,
	}})
	core.AlertHistory().Record([]*model.ProductionAlert{{
		AlertID: "alert-110-miner-output_blocked", Tick: 110, Active: true, PlayerID: "p1",
		BuildingID: "miner-1", BuildingType: model.BuildingTypeMiningMachine,
		AlertType: model.AlertTypeOutputBlocked, Severity: model.AlertSeverityWarning,
	}})
	core.AlertHistory().Resolve("p1", "", "miner-1", model.AlertTypeOutputBlocked, 200)

	req := httptest.NewRequest("GET", "/alerts/production/snapshot?since_tick=0", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}

	// 原始 JSON 必须带 "active"（不是 omitempty 省略掉）。
	var raw struct {
		Alerts []map[string]any `json:"alerts"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	byID := make(map[string]map[string]any, len(raw.Alerts))
	for _, alert := range raw.Alerts {
		id, _ := alert["alert_id"].(string)
		byID[id] = alert
	}
	blocked, ok := byID["alert-100-belt-belt_blocked"]
	if !ok {
		t.Fatalf("missing belt_blocked alert, got %v", raw.Alerts)
	}
	if active, ok := blocked["active"].(bool); !ok || !active {
		t.Fatalf("belt_blocked must expose active=true, got %v", blocked["active"])
	}
	resolved, ok := byID["alert-110-miner-output_blocked"]
	if !ok {
		t.Fatalf("missing output_blocked alert, got %v", raw.Alerts)
	}
	if active, ok := resolved["active"].(bool); !ok || active {
		t.Fatalf("resolved alert must expose active=false, got %v", resolved["active"])
	}
	if tick, ok := resolved["resolved_tick"].(float64); !ok || int64(tick) != 200 {
		t.Fatalf("resolved alert must expose resolved_tick=200, got %v", resolved["resolved_tick"])
	}
}

// 快照排序 + active_only（试玩 1016 严重 1）：仍成立的在前、最新的在前；
// active_only=true 只返回仍成立的条目，limit 不再被已解除的历史条目挤占。
func TestProductionAlertSnapshotOrdersActiveNewestFirst(t *testing.T) {
	srv, core := newTestServer(t)
	core.AlertHistory().Record([]*model.ProductionAlert{
		{AlertID: "alert-100-old-belt_blocked", Tick: 100, Active: true, PlayerID: "p1",
			BuildingID: "belt-1", BuildingType: model.BuildingTypeConveyorBeltMk1,
			AlertType: model.AlertTypeBeltBlocked, Severity: model.AlertSeverityWarning},
		{AlertID: "alert-21815-new-haul_unreachable", Tick: 21815, Active: true, PlayerID: "p1",
			BuildingID: "smelter-1", BuildingType: model.BuildingTypeArcSmelter,
			AlertType: model.AlertTypeHaulUnreachable, Severity: model.AlertSeverityWarning},
		{AlertID: "alert-300-resolved-backlog", Tick: 300, Active: true, PlayerID: "p1",
			BuildingID: "asm-1", BuildingType: model.BuildingTypeAssemblingMachineMk1,
			AlertType: model.AlertTypeBacklog, Severity: model.AlertSeverityWarning},
	})
	core.AlertHistory().Resolve("p1", "", "asm-1", model.AlertTypeBacklog, 400)

	fetch := func(query string) (model.ProductionAlertSnapshotResponse, []map[string]any) {
		t.Helper()
		req := httptest.NewRequest("GET", "/alerts/production/snapshot"+query, nil)
		req.Header.Set("Authorization", "Bearer key1")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for %s, got %d: %s", query, rec.Code, rec.Body.String())
		}
		var resp model.ProductionAlertSnapshotResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("invalid json: %v", err)
		}
		var raw struct {
			Alerts []map[string]any `json:"alerts"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
			t.Fatalf("invalid json: %v", err)
		}
		return resp, raw.Alerts
	}

	resp, _ := fetch("?limit=50")
	if len(resp.Alerts) != 3 {
		t.Fatalf("expected 3 alerts, got %d", len(resp.Alerts))
	}
	if resp.Alerts[0].AlertID != "alert-21815-new-haul_unreachable" {
		t.Fatalf("最新且仍成立的 haul_unreachable 必须排第一，got %s", resp.Alerts[0].AlertID)
	}
	if resp.Alerts[1].AlertID != "alert-100-old-belt_blocked" || !resp.Alerts[1].Active {
		t.Fatalf("第二条应是仍成立的 belt_blocked，got %s active=%v", resp.Alerts[1].AlertID, resp.Alerts[1].Active)
	}
	if resp.Alerts[2].AlertID != "alert-300-resolved-backlog" || resp.Alerts[2].Active {
		t.Fatalf("已解除条目应排最后，got %s active=%v", resp.Alerts[2].AlertID, resp.Alerts[2].Active)
	}

	activeResp, _ := fetch("?limit=50&active_only=true")
	if len(activeResp.Alerts) != 2 {
		t.Fatalf("active_only 应返回 2 条，got %d", len(activeResp.Alerts))
	}
	for _, alert := range activeResp.Alerts {
		if !alert.Active {
			t.Fatalf("active_only 返回了已解除条目: %s", alert.AlertID)
		}
	}
	if activeResp.Alerts[0].AlertID != "alert-21815-new-haul_unreachable" {
		t.Fatalf("active_only 仍应最新在前，got %s", activeResp.Alerts[0].AlertID)
	}

	// 分页连贯：limit=1 两页按同一顺序拼起来 == 全量顺序。
	first, _ := fetch("?limit=1")
	if !first.HasMore || len(first.Alerts) != 1 || first.Alerts[0].AlertID != "alert-21815-new-haul_unreachable" {
		t.Fatalf("第一页应为最新一条且 has_more=true，got %+v", first)
	}
	second, _ := fetch("?limit=1&after_alert_id=" + first.NextAlertID)
	if len(second.Alerts) != 1 || second.Alerts[0].AlertID != "alert-100-old-belt_blocked" {
		t.Fatalf("第二页应为次新一条，got %+v", second.Alerts)
	}
	third, _ := fetch("?limit=1&after_alert_id=" + second.NextAlertID)
	if third.HasMore || len(third.Alerts) != 1 || third.Alerts[0].AlertID != "alert-300-resolved-backlog" {
		t.Fatalf("第三页应为最后一条且 has_more=false，got %+v", third)
	}
}

// active_only 参数校验：非布尔值必须 400，而不是静默忽略。
func TestProductionAlertSnapshotRejectsInvalidActiveOnly(t *testing.T) {
	srv, _ := newTestServer(t)
	req := httptest.NewRequest("GET", "/alerts/production/snapshot?active_only=maybe", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
	}
}

func TestSaveEndpoint(t *testing.T) {
	srv, core := newTestServer(t)
	core.AttachGameDir(gamedir.Open(t.TempDir()), minimalSaveMetaFile(), snapshot.Capture(core.World(), core.Discovery()))

	body := bytes.NewBufferString(`{"reason":"manual"}`)
	req := httptest.NewRequest("POST", "/save", body)
	req.Header.Set("Authorization", "Bearer key1")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp model.SaveResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if !resp.Ok || resp.Trigger != "manual" {
		t.Fatalf("unexpected save response: %+v", resp)
	}
}

func TestSaveRollbackRequireAdminRole(t *testing.T) {
	srv, core := newTestServer(t)
	core.AttachGameDir(gamedir.Open(t.TempDir()), minimalSaveMetaFile(), snapshot.Capture(core.World(), core.Discovery()))

	// p2 不是 admin：/save 与 /rollback 一律 403。
	for _, path := range []string{"/save", "/rollback"} {
		req := httptest.NewRequest("POST", path, bytes.NewBufferString(`{}`))
		req.Header.Set("Authorization", "Bearer key2")
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s without admin role: expected 403, got %d", path, rec.Code)
		}
	}
	// admin 可以调用。
	req := httptest.NewRequest("POST", "/save", bytes.NewBufferString(`{"reason":"manual"}`))
	req.Header.Set("Authorization", "Bearer key1")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/save with admin role: expected 200, got %d", rec.Code)
	}
}

func TestSaveEndpointPropagatesPersistenceFailure(t *testing.T) {
	srv, _ := newTestServer(t)

	req := httptest.NewRequest("POST", "/save", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %d", rec.Code)
	}
}

func minimalSaveMetaFile() *gamedir.MetaFile {
	return gamedir.NewMetaFile(&config.Config{
		Battlefield: config.BattlefieldConfig{MapSeed: "test", MaxTickRate: 10},
		Players: []config.PlayerConfig{
			{PlayerID: "p1", Key: "key1", Role: "admin"},
			{PlayerID: "p2", Key: "key2"},
		},
	}, &mapconfig.Config{
		Galaxy: mapconfig.GalaxyConfig{SystemCount: 1},
		System: mapconfig.SystemConfig{PlanetsPerSystem: 1},
		Planet: mapconfig.PlanetConfig{FaceSize: 16, ResourceDensity: 12},
	})
}

func TestAgentBriefingAuthorized(t *testing.T) {
	srv, _ := newTestServer(t)
	body := getAuthorizedJSON(t, srv, "/state/agent-briefing")

	if _, ok := body["tick"]; !ok {
		t.Fatal("response should include tick")
	}
	if _, ok := body["active_planet_id"]; !ok {
		t.Fatal("response should include active_planet_id")
	}
	self, ok := body["self"].(map[string]any)
	if !ok {
		t.Fatalf("expected self object, got %T", body["self"])
	}
	if self["player_id"] != "p1" {
		t.Fatalf("expected self.player_id=p1, got %v", self["player_id"])
	}
	for _, key := range []string{
		"energy_stats",
		"combat_stats",
		"recent_alerts",
		"fleets",
		"task_forces",
		"theaters",
		"enemy_forces",
		"available_commands",
	} {
		if _, ok := body[key]; !ok {
			t.Fatalf("response missing %s", key)
		}
	}
	cmds, ok := body["available_commands"].([]any)
	if !ok {
		t.Fatalf("available_commands should be array, got %T", body["available_commands"])
	}
	if len(cmds) == 0 {
		t.Fatal("expected non-empty available_commands for default commander permissions")
	}

	// Unauthorized is rejected.
	req := httptest.NewRequest("GET", "/state/agent-briefing", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %d", rec.Code)
	}

	// Invalid alert_limit is rejected.
	req = httptest.NewRequest("GET", "/state/agent-briefing?alert_limit=0", nil)
	req.Header.Set("Authorization", "Bearer key1")
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for alert_limit=0, got %d: %s", rec.Code, rec.Body.String())
	}
}


func TestGzipMiddlewareCompressesJSONAndSetsVary(t *testing.T) {
	// 使用接近真实战场的 144 face_size 校验 /scene 压缩率与解压一致性。
	cfg := &config.Config{
		Battlefield: config.BattlefieldConfig{MapSeed: "gzip-test", MaxTickRate: 10},
		Players: []config.PlayerConfig{
			{PlayerID: "p1", Key: "key1", Role: "admin"},
		},
		Server: config.ServerConfig{Port: 9090},
	}
	mapCfg := &mapconfig.Config{
		Galaxy: mapconfig.GalaxyConfig{SystemCount: 1},
		System: mapconfig.SystemConfig{PlanetsPerSystem: 1},
		Planet: mapconfig.PlanetConfig{FaceSize: 144, ResourceDensity: 12},
	}
	maps := mapgen.Generate(mapCfg, cfg.Battlefield.MapSeed)
	q := queue.New()
	bus := gamecore.NewEventBus()
	core := gamecore.New(cfg, maps, q, bus, nil)
	srv := gateway.New(startup.NewStaticRuntime(startup.NewSession(cfg, maps, core, bus, q, startup.OriginNew)))
	handler := srv.Handler()

	sceneURL := "/world/planets/planet-1-1/scene?x=0&y=0&width=160&height=160&near_x=80&near_y=80&radius=64"

	// 1. 无 Accept-Encoding：明文 JSON 且携带 Vary: Accept-Encoding。
	plainReq := httptest.NewRequest("GET", sceneURL, nil)
	plainReq.Header.Set("Authorization", "Bearer key1")
	plainRec := httptest.NewRecorder()
	handler.ServeHTTP(plainRec, plainReq)
	if plainRec.Code != http.StatusOK {
		t.Fatalf("expected 200 plain scene, got %d: %s", plainRec.Code, plainRec.Body.String())
	}
	if ce := plainRec.Header().Get("Content-Encoding"); ce != "" {
		t.Fatalf("expected no Content-Encoding without Accept-Encoding, got %q", ce)
	}
	if !strings.Contains(strings.Join(plainRec.Header().Values("Vary"), ","), "Accept-Encoding") {
		t.Fatalf("expected Vary to include Accept-Encoding, got %v", plainRec.Header().Values("Vary"))
	}

	// 2. Accept-Encoding: gzip：返回压缩响应，解压后与明文完全一致且压缩率显著。
	gzReq := httptest.NewRequest("GET", sceneURL, nil)
	gzReq.Header.Set("Authorization", "Bearer key1")
	gzReq.Header.Set("Accept-Encoding", "gzip, deflate, br")
	gzRec := httptest.NewRecorder()
	handler.ServeHTTP(gzRec, gzReq)
	if gzRec.Code != http.StatusOK {
		t.Fatalf("expected 200 gzip scene, got %d", gzRec.Code)
	}
	if ce := gzRec.Header().Get("Content-Encoding"); ce != "gzip" {
		t.Fatalf("expected Content-Encoding=gzip, got %q", ce)
	}
	if !strings.Contains(strings.Join(gzRec.Header().Values("Vary"), ","), "Accept-Encoding") {
		t.Fatalf("expected Vary to include Accept-Encoding, got %v", gzRec.Header().Values("Vary"))
	}
	gr, err := gzip.NewReader(bytes.NewReader(gzRec.Body.Bytes()))
	if err != nil {
		t.Fatalf("failed to open gzip reader: %v", err)
	}
	defer gr.Close()
	decoded, err := io.ReadAll(gr)
	if err != nil {
		t.Fatalf("failed to decode gzip body: %v", err)
	}
	if !bytes.Equal(decoded, plainRec.Body.Bytes()) {
		t.Fatalf("decoded gzip payload mismatch: plain=%d decoded=%d", plainRec.Body.Len(), len(decoded))
	}
	if gzRec.Body.Len()*5 >= plainRec.Body.Len() {
		t.Fatalf("expected >80%% gzip compression on /scene, got plain=%dB gzip=%dB", plainRec.Body.Len(), gzRec.Body.Len())
	}
	t.Logf("/scene compression: plain=%dB gzip=%dB (ratio=%.1f%%)", plainRec.Body.Len(), gzRec.Body.Len(), float64(gzRec.Body.Len())*100/float64(plainRec.Body.Len()))

	// 3. Accept-Encoding: gzip;q=0 拒绝压缩。
	rejectReq := httptest.NewRequest("GET", "/state/summary", nil)
	rejectReq.Header.Set("Authorization", "Bearer key1")
	rejectReq.Header.Set("Accept-Encoding", "gzip;q=0, identity")
	rejectRec := httptest.NewRecorder()
	handler.ServeHTTP(rejectRec, rejectReq)
	if rejectRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for gzip;q=0, got %d", rejectRec.Code)
	}
	if ce := rejectRec.Header().Get("Content-Encoding"); ce != "" {
		t.Fatalf("expected no Content-Encoding when gzip;q=0, got %q", ce)
	}
}

func TestGzipMiddlewareDoesNotCompressSSEStream(t *testing.T) {
	srv, _ := newTestServer(t)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, "GET", ts.URL+"/events/stream?event_types=tick_completed", nil)
	if err != nil {
		t.Fatalf("new SSE request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer key1")
	// 显式携带 Accept-Encoding: gzip，确保中间件绝不对 SSE 启用压缩与缓冲。
	req.Header.Set("Accept-Encoding", "gzip, deflate")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("SSE request failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 SSE, got %d", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("expected text/event-stream Content-Type, got %q", ct)
	}
	if ce := resp.Header.Get("Content-Encoding"); ce != "" {
		t.Fatalf("SSE stream must NOT be compressed, got Content-Encoding=%q", ce)
	}

	// 验证首个 event: connected 能立即流式到达而不会被压缩缓冲阻塞。
	reader := bufio.NewReader(resp.Body)
	line, err := reader.ReadString('\n')
	if err != nil {
		t.Fatalf("failed to read initial SSE line: %v", err)
	}
	if strings.TrimSpace(line) != "event: connected" {
		t.Fatalf("expected 'event: connected', got %q", line)
	}
}

func TestPlanetSceneWeakETagAnd304(t *testing.T) {
	srv, core := newTestServer(t)
	handler := srv.Handler()
	sceneURL := "/world/planets/planet-1-1/scene?x=0&y=0&width=48&height=32"

	// 1. 首次请求返回 200 + 弱 ETag + Cache-Control + Vary。
	req1 := httptest.NewRequest("GET", sceneURL, nil)
	req1.Header.Set("Authorization", "Bearer key1")
	req1.Header.Set("Accept-Encoding", "gzip")
	rec1 := httptest.NewRecorder()
	handler.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("expected 200 on initial scene, got %d", rec1.Code)
	}
	etag1 := rec1.Header().Get("ETag")
	if !strings.HasPrefix(etag1, `W/"`) {
		t.Fatalf(`expected weak ETag W/"...", got %q`, etag1)
	}
	if cc := rec1.Header().Get("Cache-Control"); cc != "private, no-cache" {
		t.Fatalf("expected Cache-Control private, no-cache, got %q", cc)
	}
	varyHeader := strings.Join(rec1.Header().Values("Vary"), ", ")
	if !strings.Contains(varyHeader, "Authorization") || !strings.Contains(varyHeader, "Accept-Encoding") {
		t.Fatalf("expected Vary to contain Authorization and Accept-Encoding, got %q", varyHeader)
	}

	// 2. 相同状态下带 If-None-Match 返回 304 且空 body、无 Content-Encoding。
	req2 := httptest.NewRequest("GET", sceneURL, nil)
	req2.Header.Set("Authorization", "Bearer key1")
	req2.Header.Set("Accept-Encoding", "gzip")
	req2.Header.Set("If-None-Match", etag1)
	rec2 := httptest.NewRecorder()
	handler.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusNotModified {
		t.Fatalf("expected 304 Not Modified on unchanged scene, got %d", rec2.Code)
	}
	if rec2.Body.Len() != 0 {
		t.Fatalf("expected empty body on 304, got %d bytes", rec2.Body.Len())
	}
	if ce := rec2.Header().Get("Content-Encoding"); ce != "" {
		t.Fatalf("expected no Content-Encoding on 304, got %q", ce)
	}
	if rec2.Header().Get("ETag") != etag1 {
		t.Fatalf("expected 304 to preserve ETag %q, got %q", etag1, rec2.Header().Get("ETag"))
	}

	// 3. tick 变化后同样 If-None-Match 绝不返回脏 304，返回新 ETag 与新 tick。
	ws := core.World()
	ws.Lock()
	ws.Tick++
	ws.Unlock()

	req3 := httptest.NewRequest("GET", sceneURL, nil)
	req3.Header.Set("Authorization", "Bearer key1")
	req3.Header.Set("If-None-Match", etag1)
	rec3 := httptest.NewRecorder()
	handler.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusOK {
		t.Fatalf("expected 200 after tick advance, got %d", rec3.Code)
	}
	etag3 := rec3.Header().Get("ETag")
	if etag3 == "" || etag3 == etag1 {
		t.Fatalf("expected updated ETag after tick advance, old=%q new=%q", etag1, etag3)
	}
	var payload map[string]any
	if err := json.Unmarshal(rec3.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal scene after tick advance: %v", err)
	}
	if tick, _ := payload["tick"].(float64); int64(tick) != 1 {
		t.Fatalf("expected tick=1 after advance, got %v", payload["tick"])
	}
}

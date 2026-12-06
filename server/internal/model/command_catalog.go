package model

import (
	"fmt"
	"strings"
)

// CommandCatalogView is the machine-readable public command catalog.
// GUI forms, CLI, agent prompts and skills should share this as the single source of truth.
type CommandCatalogView struct {
	Version       int                   `json:"version"`
	Commands      []CommandCatalogEntry `json:"commands"`
	CommandSchema map[string]any        `json:"command_schema,omitempty"`
}

// CommandCatalogEntry describes structural requirements for one public command type.
type CommandCatalogEntry struct {
	Type                  string         `json:"type"`
	RequiredTargetFields  []string       `json:"required_target_fields"`
	RequiredPayloadFields []string       `json:"required_payload_fields"`
	OptionalPayloadFields []string       `json:"optional_payload_fields,omitempty"`
	RequiredLayer         string         `json:"required_layer,omitempty"`
	Constraints           []string       `json:"constraints,omitempty"`
	Schema                map[string]any `json:"schema"`
}

// CommandStructureSpec is the shared structural registry entry used by both
// catalog export and gateway precheck validation.
type CommandStructureSpec struct {
	Type                  CommandType
	RequiredTargetFields  []string
	RequiredPayloadFields []string
	OptionalPayloadFields []string
	RequiredLayer         string
	Constraints           []string
	// ExtraValidation runs after required-field checks (e.g. XOR constraints).
	ExtraValidation func(cmd Command) []CommandIssue
}

// commandSpecs is the public command catalog: one complete structural spec per
// command, in catalog order. Executors bind to it in gamecore's command registry.
var commandSpecs = []CommandStructureSpec{
	{Type: CmdSetRallyPoint, RequiredTargetFields: []string{"entity_id", "position"}},
	{
		Type:                  CmdConfigureSorter,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{},
		OptionalPayloadFields: []string{"filter_mode", "filter_items"},
		Constraints:           []string{"只配置过滤（全量替换，省略即 allow + 空清单）；分拣器方向由建造朝向决定（背面取货、正面放货），传 input_directions / output_directions 一律拒绝（第 16 轮契约 §2）。"},
	},
	{
		Type:                  CmdConfigureTrafficMonitor,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"target_belt_id", "window_ticks", "minimum_items_per_tick", "alerts_enabled"},
		Constraints:           []string{"Full replacement; empty target_belt_id clears binding. Otherwise bind an adjacent owned Mk.I/II/III belt. Reconfiguration clears observations."},
	},
	{
		Type:                  CmdConfigureSplitter,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"input_directions", "output_directions"},
		OptionalPayloadFields: []string{"input_priority", "output_priority", "output_filters"},
	},
	{
		Type:                  CmdBuild,
		RequiredTargetFields:  []string{"position"},
		RequiredPayloadFields: []string{"building_type"},
		OptionalPayloadFields: []string{"recipe_id", "direction", "rotation", "auto_approach", "elevation"},
		Constraints:           []string{"F4 行星路由：target.planet_id 选择落点行星；缺省落在玩家焦点行星（switch_active_planet 设定）。", "elevation 只对 conveyor_belt_mk1/2/3 有效（0–4，缺省 0 = 地面）；高架带必须有明确 direction（不能 auto），地面占用只能是空地或低矮物流建筑。"},
		ExtraValidation: func(cmd Command) []CommandIssue {
			if recipeID, ok := cmd.Payload["recipe_id"]; ok {
				if strings.TrimSpace(fmt.Sprintf("%v", recipeID)) == "" {
					return []CommandIssue{InvalidValueIssue(
						"payload.recipe_id",
						"payload.recipe_id must be a non-empty string when provided",
						"non-empty string",
						recipeID,
					)}
				}
			}
			return nil
		},
	},
	{
		Type:                 CmdMove,
		RequiredTargetFields: []string{"position"},
		ExtraValidation:      requireAnyUnitSelector,
		Constraints:          []string{"实时移动：命令只下达路径指令，单位每 tick 按移速沿路径推进；entity_ids 支持框选批量。", "F4 行星路由：按目标单位所在行星结算；跨行星同 ID 时用 target.planet_id 消歧，缺省优先玩家焦点行星。"},
	},
	{
		Type:                  CmdAttack,
		RequiredPayloadFields: []string{"target_entity_id"},
		ExtraValidation:       requireAnyUnitSelector,
		Constraints:           []string{"指定攻击目标：单位追击至射程内按冷却开火，不再一次性结算。", "F4 行星路由：按施令单位所在行星结算；跨行星同 ID 时用 target.planet_id 消歧。"},
	},
	{
		Type:                  CmdUnitOrder,
		RequiredPayloadFields: []string{"order"},
		OptionalPayloadFields: []string{"target_entity_id", "from_building_id", "to_building_id", "item_id"},
		ExtraValidation: func(cmd Command) []CommandIssue {
			issues := requireAnyUnitSelector(cmd)
			order := strings.TrimSpace(fmt.Sprintf("%v", cmd.Payload["order"]))
			switch order {
			case "attack_move", "patrol", "retreat":
				if cmd.Target.Position == nil {
					issues = append(issues, MissingFieldIssue("target.position"))
				}
			case "guard", "follow":
				if strings.TrimSpace(fmt.Sprintf("%v", cmd.Payload["target_entity_id"])) == "" {
					issues = append(issues, MissingFieldIssue("payload.target_entity_id"))
				}
			case "haul":
				from := strings.TrimSpace(fmt.Sprintf("%v", cmd.Payload["from_building_id"]))
				to := strings.TrimSpace(fmt.Sprintf("%v", cmd.Payload["to_building_id"]))
				if from == "" {
					issues = append(issues, MissingFieldIssue("payload.from_building_id"))
				}
				if to == "" {
					issues = append(issues, MissingFieldIssue("payload.to_building_id"))
				}
			case "auto_haul":
				// §2.1：切回全局自动模式，不需要任何参数。
			case "hold", "stop":
			default:
				issues = append(issues, InvalidValueIssue(
					"payload.order",
					"payload.order must be one of attack_move/patrol/guard/hold/follow/retreat/stop/haul/auto_haul",
					"attack_move|patrol|guard|hold|follow|retreat|stop|haul|auto_haul",
					order,
				))
			}
			return issues
		},
		Constraints: []string{"R5 指令集：attack_move/patrol/retreat 需 target.position；guard/follow 需 payload.target_entity_id；stop 用 order=stop。", "haul（运输机器人专用）：需 payload.from_building_id + payload.to_building_id，可选 payload.item_id 锁定单一物品；两端须为己方同行星建筑，起点能取货、终点能收货，进入固定路线模式。", "auto_haul（运输机器人专用，出厂默认模式）：无参数，切回全局自动搬运——每 10 tick 按本行星缺料建筑打分派单，无需求时原地待命。stop 进入待命（不清空自动模式的出厂默认，但会停止搬运）。", "F4 行星路由：按施令单位所在行星结算；跨行星同 ID 时用 target.planet_id 消歧。"},
	},
	{
		Type:                  CmdRefuelMecha,
		RequiredPayloadFields: []string{"item_id"},
		OptionalPayloadFields: []string{"count"},
		Constraints:           []string{"由发令者绑定的机甲给自己补能；payload.count 可选，缺省 1：最多烧几块燃料，烧到核心满为止；背包不足时烧掉现有的。"},
	},
	{
		Type:                  CmdMineResource,
		RequiredPayloadFields: []string{"resource_id", "quantity"},
		Constraints:           []string{"由发令者绑定的机甲执行；未绑定/不在本星球/阵亡返回 EXECUTOR_UNAVAILABLE。"},
	},
	{
		Type:                  CmdCraftItem,
		RequiredPayloadFields: []string{"recipe_id", "quantity"},
		Constraints:           []string{"由发令者绑定的机甲手搓，原料从它的背包扣。"},
	},
	{
		Type:        CmdCancelMechaJob,
		Constraints: []string{"取消发令者绑定机甲的当前作业，未完成部分的原料退回它的背包。"},
	},
	{
		Type:                  CmdProduce,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"unit_type"},
	},
	{
		Type:                 CmdUpgrade,
		RequiredTargetFields: []string{"entity_id"},
	},
	{
		Type:                 CmdDemolish,
		RequiredTargetFields: []string{"entity_id"},
	},
	{
		Type:                  CmdConfigureDistributor,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"item_id", "mode", "local_storage"},
		OptionalPayloadFields: []string{"player_delivery_enabled", "player_collection_enabled"},
	},
	{
		Type:                  CmdInstallLogisticsBot,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"quantity"},
		OptionalPayloadFields: []string{"source"},
	},
	{
		Type:                  CmdUninstallLogisticsBot,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"quantity"},
	},
	{
		Type:                  CmdConfigureMechaLogistics,
		RequiredPayloadFields: []string{"requests"},
	},
	{
		Type:                  CmdInstallLogisticsVehicle,
		OptionalPayloadFields: []string{"source"},
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"item_id", "quantity"},
	},
	{
		Type:                 CmdConfigureLogisticsStation,
		RequiredTargetFields: []string{"entity_id"},
		OptionalPayloadFields: []string{
			"input_priority",
			"output_priority",
			"drone_capacity",
			"interstellar",
			"belt_ports",
		},
	},
	{
		Type:                  CmdConfigureLogisticsSlot,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"scope", "item_id", "mode", "local_storage"},
		OptionalPayloadFields: []string{"remove"},
	},
	{
		Type:                 CmdScanGalaxy,
		RequiredTargetFields: []string{"galaxy_id"},
		RequiredLayer:        "galaxy",
	},
	{
		Type:                 CmdScanSystem,
		RequiredTargetFields: []string{"system_id"},
		RequiredLayer:        "system",
	},
	{
		Type:                 CmdScanPlanet,
		RequiredTargetFields: []string{"planet_id"},
		RequiredLayer:        "planet",
	},
	{
		Type:                  CmdCancelConstruction,
		RequiredPayloadFields: []string{"task_id"},
	},
	{
		Type:                  CmdRestoreConstruction,
		RequiredPayloadFields: []string{"task_id"},
	},
	{
		Type:                  CmdStartResearch,
		RequiredPayloadFields: []string{"tech_id"},
	},
	{
		Type:                  CmdCancelResearch,
		RequiredPayloadFields: []string{"tech_id"},
	},
	{
		Type:                  CmdSetRecipe,
		RequiredTargetFields:  []string{"entity_id"},
		OptionalPayloadFields: []string{"recipe_id"},
		Constraints: []string{
			"recipe_id omitted or empty switches a research lab back to research mode (or idles a production building); a non-empty recipe_id must be supported by the building type and unlocked by research. Production progress resets on switch; storage contents are kept.",
		},
		ExtraValidation: func(cmd Command) []CommandIssue {
			if recipeID, ok := cmd.Payload["recipe_id"]; ok {
				if _, isString := recipeID.(string); !isString && recipeID != nil {
					return []CommandIssue{InvalidValueIssue(
						"payload.recipe_id",
						"payload.recipe_id must be a string when provided",
						"string",
						recipeID,
					)}
				}
			}
			return nil
		},
	},
	{
		Type:                  CmdSwitchActivePlanet,
		RequiredPayloadFields: []string{"planet_id"},
		Constraints:           []string{"F4：只设置该玩家的视图焦点/默认落点行星（focus_planet_id），不再修改全局活动行星；所有已加载行星始终参与结算。目标行星必须已发现、已加载且有 foothold。"},
	},
	{
		Type:                  CmdTransferItem,
		RequiredPayloadFields: []string{"building_id", "item_id", "quantity"},
		OptionalPayloadFields: []string{"direction"},
	},
	{
		Type:                  CmdLaunchSolarSail,
		RequiredPayloadFields: []string{"building_id"},
		OptionalPayloadFields: []string{"count", "orbit_radius", "inclination"},
	},
	{
		Type:                  CmdLaunchRocket,
		RequiredPayloadFields: []string{"building_id", "system_id"},
		OptionalPayloadFields: []string{"layer_index", "count"},
	},
	{
		Type:                  CmdSetRayReceiverMode,
		RequiredPayloadFields: []string{"building_id", "mode"},
	},
	{
		Type:                  CmdSetEnergyExchangerMode,
		RequiredPayloadFields: []string{"building_id", "mode"},
		Constraints:           []string{"mode must be one of charge|discharge|standby; target building must be an owned energy_exchanger"},
	},
	{
		Type:                  CmdDeploySquad,
		OptionalPayloadFields: []string{"member_ids", "name", "building_id", "blueprint_id", "count", "planet_id"},
		Constraints: []string{
			"exactly one form: member_ids (group existing units) or building_id + blueprint_id [+ count, default 1] (spawn hub payloads as world units, then group them)",
		},
		ExtraValidation: func(cmd Command) []CommandIssue {
			_, hasMembers := cmd.Payload["member_ids"]
			_, hasBuilding := cmd.Payload["building_id"]
			_, hasBlueprint := cmd.Payload["blueprint_id"]
			memberForm := hasMembers && !hasBuilding && !hasBlueprint
			blueprintForm := !hasMembers && hasBuilding && hasBlueprint
			if memberForm || blueprintForm {
				return nil
			}
			return []CommandIssue{InvalidValueIssue(
				"payload.member_ids|payload.building_id+payload.blueprint_id",
				"deploy_squad requires either payload.member_ids or payload.building_id + payload.blueprint_id",
				"member_ids xor building_id+blueprint_id",
				nil,
			)}
		},
	},
	{Type: CmdFormSquad, RequiredPayloadFields: []string{"entity_ids"}, OptionalPayloadFields: []string{"name"}, Constraints: []string{"entity_ids are 1-300 living owned military units (supply trucks may join); units already in a squad are rejected"}},
	{Type: CmdSquadOrder, RequiredPayloadFields: []string{"squad_id", "order"}},
	{Type: CmdDissolveSquad, RequiredPayloadFields: []string{"squad_id"}},
	{
		Type:                  CmdCommissionFleet,
		RequiredPayloadFields: []string{"building_id", "blueprint_id", "count", "system_id"},
		OptionalPayloadFields: []string{"fleet_id"},
	},
	{
		Type:                  CmdFleetAssign,
		RequiredPayloadFields: []string{"fleet_id", "formation"},
	},
	{
		Type:                  CmdFleetAttack,
		RequiredPayloadFields: []string{"fleet_id", "planet_id", "target_id"},
	},
	{
		Type:                  CmdFleetMove,
		RequiredPayloadFields: []string{"fleet_id", "target_system_id"},
	},
	{
		Type:                  CmdFleetDisband,
		RequiredPayloadFields: []string{"fleet_id"},
	},
	{
		Type:                  CmdTaskForceCreate,
		RequiredPayloadFields: []string{"task_force_id"},
		OptionalPayloadFields: []string{"name", "stance"},
	},
	{
		Type:                  CmdTaskForceAssign,
		RequiredPayloadFields: []string{"task_force_id", "member_kind", "member_ids"},
	},
	{
		Type:                  CmdTaskForceSetStance,
		RequiredPayloadFields: []string{"task_force_id", "stance"},
	},
	{
		Type:                  CmdTaskForceDeploy,
		RequiredPayloadFields: []string{"task_force_id"},
		OptionalPayloadFields: []string{
			"theater_id",
			"system_id",
			"planet_id",
			"position",
			"frontline_id",
			"ground_order",
			"support_mode",
		},
		Constraints: []string{
			"at least one of system_id, planet_id, position, frontline_id, ground_order is expected at runtime",
		},
	},
	{
		Type:                  CmdTheaterCreate,
		RequiredPayloadFields: []string{"theater_id"},
		OptionalPayloadFields: []string{"name"},
	},
	{
		Type:                  CmdTheaterDefineZone,
		RequiredPayloadFields: []string{"theater_id", "zone_type"},
		OptionalPayloadFields: []string{"system_id", "planet_id", "position", "radius"},
	},
	{
		Type:                  CmdTheaterSetObjective,
		RequiredPayloadFields: []string{"theater_id", "objective_type"},
		OptionalPayloadFields: []string{"system_id", "planet_id", "entity_id", "description"},
	},
	{
		Type:                  CmdBlockadePlanet,
		RequiredPayloadFields: []string{"task_force_id", "planet_id"},
	},
	{
		Type:                  CmdBlueprintCreate,
		RequiredPayloadFields: []string{"blueprint_id", "domain"},
		OptionalPayloadFields: []string{"name", "base_frame_id", "base_hull_id"},
		Constraints: []string{
			"exactly one of base_frame_id or base_hull_id",
		},
		ExtraValidation: func(cmd Command) []CommandIssue {
			_, hasFrame := cmd.Payload["base_frame_id"]
			_, hasHull := cmd.Payload["base_hull_id"]
			if hasFrame == hasHull {
				var actual any
				if hasFrame && hasHull {
					actual = []string{"base_frame_id", "base_hull_id"}
				}
				return []CommandIssue{InvalidValueIssue(
					"payload.base_frame_id|payload.base_hull_id",
					"blueprint_create requires exactly one of payload.base_frame_id or payload.base_hull_id",
					"exactly one of base_frame_id or base_hull_id",
					actual,
				)}
			}
			return nil
		},
	},
	{
		Type:                  CmdBlueprintSetComponent,
		RequiredPayloadFields: []string{"blueprint_id", "slot_id", "component_id"},
	},
	{
		Type:                  CmdBlueprintValidate,
		RequiredPayloadFields: []string{"blueprint_id"},
	},
	{
		Type:                  CmdBlueprintFinalize,
		RequiredPayloadFields: []string{"blueprint_id"},
		OptionalPayloadFields: []string{"target_state"},
	},
	{
		Type:                  CmdBlueprintVariant,
		RequiredPayloadFields: []string{"parent_blueprint_id", "blueprint_id", "allowed_slot_ids"},
		OptionalPayloadFields: []string{"name"},
	},
	{
		Type:                  CmdQueueMilitaryProduction,
		RequiredPayloadFields: []string{"building_id", "deployment_hub_id", "blueprint_id", "count"},
	},
	{
		Type:                  CmdRefitUnit,
		RequiredPayloadFields: []string{"building_id", "unit_id", "target_blueprint_id"},
		Constraints:           []string{"改装费从发令者机甲背包扣；机甲须在本星球（不要求距离）。"},
	},
	{
		Type:                  CmdAssignMecha,
		RequiredTargetFields:  []string{"entity_id"},
		RequiredPayloadFields: []string{"operator"},
		Constraints:           []string{"target.entity_id = 机甲单位 ID；payload.operator 必填（\"\" = 解绑）。同玩家的任何发令者都能改绑本方机甲。一个发令者可以绑多台机甲：绑定不会解绑同一 operator 的其它机甲（第 22 轮起取消抢占语义）。"},
	},
	{
		Type:                  CmdDispatchMecha,
		RequiredTargetFields:  []string{"planet_id"},
		RequiredPayloadFields: []string{},
		Constraints:           []string{"把发令者的一台机甲瞬移到 target.planet_id 指定的已加载行星（本轮不做飞行时间）。target.planet_id 是目标星球，不是源星球。target.mecha_id 缺省时：发令者只有一台机甲就用它，有多台则必须点名（VALIDATION_FAILED）。落点优先本方基站旁，没有基站用行星中心附近。投送后机甲档案的 planet_id 同步更新，背包随档案走。"},
	},
	{
		Type:                  CmdBuildDysonNode,
		RequiredPayloadFields: []string{"system_id", "layer_index", "latitude", "longitude"},
		OptionalPayloadFields: []string{"orbit_radius"},
	},
	{
		Type:                  CmdBuildDysonFrame,
		RequiredPayloadFields: []string{"system_id", "layer_index", "node_a_id", "node_b_id"},
	},
	{
		Type:                  CmdBuildDysonShell,
		RequiredPayloadFields: []string{"system_id", "layer_index", "latitude_min", "latitude_max", "coverage"},
	},
	{
		Type:                  CmdDemolishDyson,
		RequiredPayloadFields: []string{"system_id", "component_type", "component_id"},
	},
	{
		Type:                  CmdAdminGrantItems,
		RequiredPayloadFields: []string{"player_id", "items"},
		Constraints:           []string{"管理员兜底：把 items（[{item_id, quantity}]）直接放进目标玩家机甲背包，绕过背包上限；仅 role=admin 可执行（执行器内校验）。PvP/试玩救场通道。"},
	},
}

var commandSpecByType = func() map[CommandType]CommandStructureSpec {
	out := make(map[CommandType]CommandStructureSpec, len(commandSpecs))
	for _, spec := range commandSpecs {
		out[spec.Type] = spec
	}
	return out
}()

// CommandSpec returns the catalog spec for a public command type.
func CommandSpec(cmdType CommandType) (CommandStructureSpec, bool) {
	spec, ok := commandSpecByType[cmdType]
	return spec, ok
}

// BuildCommandCatalog builds the full public command catalog for GET /catalog/commands.
func BuildCommandCatalog() CommandCatalogView {
	entries := make([]CommandCatalogEntry, 0, len(commandSpecs))
	oneOf := make([]any, 0, len(commandSpecs))
	for _, spec := range commandSpecs {
		entry := CommandCatalogEntry{
			Type:                  string(spec.Type),
			RequiredTargetFields:  cloneStringsOrEmpty(spec.RequiredTargetFields),
			RequiredPayloadFields: cloneStringsOrEmpty(spec.RequiredPayloadFields),
			OptionalPayloadFields: cloneStrings(spec.OptionalPayloadFields),
			RequiredLayer:         spec.RequiredLayer,
			Constraints:           cloneStrings(spec.Constraints),
			Schema:                buildCommandSchema(spec),
		}
		entries = append(entries, entry)
		oneOf = append(oneOf, entry.Schema)
	}
	return CommandCatalogView{
		Version:  1,
		Commands: entries,
		CommandSchema: map[string]any{
			"$schema":     "https://json-schema.org/draft/2020-12/schema",
			"title":       "SiliconWorld Command",
			"description": "One public game command object (type + target + payload)",
			"oneOf":       oneOf,
		},
	}
}

// ValidateCommandStructure performs fast structural validation without world access.
// It is the authoritative structural check shared by gateway precheck and catalog consumers.
func ValidateCommandStructure(cmd Command) []CommandIssue {
	spec, ok := commandSpecByType[cmd.Type]
	if !ok {
		return []CommandIssue{UnknownCommandIssue(string(cmd.Type))}
	}

	var issues []CommandIssue
	for _, field := range spec.RequiredTargetFields {
		issues = append(issues, requireTargetField(cmd, field)...)
	}
	if spec.RequiredLayer != "" {
		issues = append(issues, requireTargetLayer(cmd, spec.RequiredLayer)...)
	}
	issues = append(issues, requirePayloadFields(cmd.Payload, spec.RequiredPayloadFields...)...)
	if spec.ExtraValidation != nil {
		issues = append(issues, spec.ExtraValidation(cmd)...)
	}
	return issues
}

func requirePayloadFields(payload map[string]any, fields ...string) []CommandIssue {
	if len(fields) == 0 {
		return nil
	}
	if payload == nil {
		payload = map[string]any{}
	}
	var issues []CommandIssue
	for _, field := range fields {
		if _, ok := payload[field]; !ok {
			issues = append(issues, MissingFieldIssue("payload."+field))
		}
	}
	return issues
}

func requireTargetField(cmd Command, field string) []CommandIssue {
	switch field {
	case "entity_id":
		if cmd.Target.EntityID == "" {
			return []CommandIssue{MissingFieldIssue("target.entity_id")}
		}
	case "mecha_id":
		if cmd.Target.MechaID == "" {
			return []CommandIssue{MissingFieldIssue("target.mecha_id")}
		}
	case "position":
		if cmd.Target.Position == nil {
			return []CommandIssue{MissingFieldIssue("target.position")}
		}
	case "galaxy_id":
		if cmd.Target.GalaxyID == "" {
			return []CommandIssue{MissingFieldIssue("target.galaxy_id")}
		}
	case "system_id":
		if cmd.Target.SystemID == "" {
			return []CommandIssue{MissingFieldIssue("target.system_id")}
		}
	case "planet_id":
		if cmd.Target.PlanetID == "" {
			return []CommandIssue{MissingFieldIssue("target.planet_id")}
		}
	case "layer":
		if cmd.Target.Layer == "" {
			return []CommandIssue{MissingFieldIssue("target.layer")}
		}
	default:
		return []CommandIssue{MissingFieldIssue("target." + field)}
	}
	return nil
}

func requireTargetLayer(cmd Command, expected string) []CommandIssue {
	if cmd.Target.Layer != "" && cmd.Target.Layer != expected {
		return []CommandIssue{InvalidValueIssue(
			"target.layer",
			fmt.Sprintf("target.layer must be %s", expected),
			expected,
			cmd.Target.Layer,
		)}
	}
	return nil
}

func buildCommandSchema(spec CommandStructureSpec) map[string]any {
	targetProps := map[string]any{
		"layer":     map[string]any{"type": "string"},
		"galaxy_id": map[string]any{"type": "string"},
		"system_id": map[string]any{"type": "string"},
		"planet_id": map[string]any{"type": "string"},
		"entity_id": map[string]any{"type": "string"},
		"mecha_id":  map[string]any{"type": "string"},
		"position": map[string]any{
			"type":     "object",
			"required": []string{"x", "y"},
			"properties": map[string]any{
				"x": map[string]any{"type": "number"},
				"y": map[string]any{"type": "number"},
				"z": map[string]any{"type": "number"},
			},
		},
	}
	if spec.RequiredLayer != "" {
		targetProps["layer"] = map[string]any{
			"type":  "string",
			"const": spec.RequiredLayer,
		}
	}

	targetRequired := append([]string(nil), spec.RequiredTargetFields...)
	targetSchema := map[string]any{
		"type":       "object",
		"properties": targetProps,
	}
	if len(targetRequired) > 0 {
		targetSchema["required"] = targetRequired
	}

	payloadProps := map[string]any{}
	for _, field := range spec.RequiredPayloadFields {
		payloadProps[field] = schemaForPayloadField(field)
	}
	for _, field := range spec.OptionalPayloadFields {
		if _, exists := payloadProps[field]; !exists {
			payloadProps[field] = schemaForPayloadField(field)
		}
	}

	payloadSchema := map[string]any{
		"type":       "object",
		"properties": payloadProps,
	}
	if len(spec.RequiredPayloadFields) > 0 {
		payloadSchema["required"] = append([]string(nil), spec.RequiredPayloadFields...)
	}

	schema := map[string]any{
		"type":     "object",
		"required": []string{"type", "target"},
		"properties": map[string]any{
			"type": map[string]any{
				"type":  "string",
				"const": string(spec.Type),
			},
			"target":  targetSchema,
			"payload": payloadSchema,
		},
	}
	if len(spec.RequiredPayloadFields) > 0 {
		schema["required"] = []string{"type", "target", "payload"}
	}
	if len(spec.Constraints) > 0 {
		schema["x-constraints"] = append([]string(nil), spec.Constraints...)
	}
	return schema
}

func schemaForPayloadField(field string) map[string]any {
	switch field {
	case "belt_ports":
		return map[string]any{"type": "object", "propertyNames": map[string]any{"enum": []string{"north", "east", "south", "west"}}, "additionalProperties": map[string]any{"type": "object", "required": []string{"mode", "item_id"}, "properties": map[string]any{"mode": map[string]any{"type": "string", "enum": []string{"input", "output"}}, "item_id": map[string]any{"type": "string"}}}}
	case "remove":
		return map[string]any{"type": "boolean"}
	case "window_ticks":
		return map[string]any{"type": "integer", "minimum": 1, "maximum": 600}
	case "minimum_items_per_tick":
		return map[string]any{"type": "number", "minimum": 0, "maximum": 60}
	case "alerts_enabled":
		return map[string]any{"type": "boolean"}
	case "count", "quantity", "layer_index", "local_storage", "drone_capacity",
		"input_priority", "output_priority", "radius":
		return map[string]any{"type": "number"}
	case "latitude", "longitude", "latitude_min", "latitude_max", "coverage",
		"orbit_radius", "inclination":
		return map[string]any{"type": "number"}
	case "member_ids", "allowed_slot_ids", "input_directions", "output_directions", "filter_items":
		// 分拣器/分流器的方向与过滤物品都是数组：服务端 configure_sorter /
		// configure_splitter 要求数组载荷（单个字符串会被拒绝），目录必须与实现一致。
		return map[string]any{
			"type":  "array",
			"items": map[string]any{"type": "string"},
		}
	case "filter_mode":
		return map[string]any{"type": "string", "enum": []string{"allow", "deny"}}
	case "output_filters":
		return map[string]any{
			"type":                 "object",
			"propertyNames":        map[string]any{"enum": []string{"north", "east", "south", "west"}},
			"additionalProperties": map[string]any{"type": "string"},
		}
	case "position":
		return map[string]any{
			"type":     "object",
			"required": []string{"x", "y"},
			"properties": map[string]any{
				"x": map[string]any{"type": "number"},
				"y": map[string]any{"type": "number"},
				"z": map[string]any{"type": "number"},
			},
		}
	case "interstellar":
		return map[string]any{
			"type": "object",
			"properties": map[string]any{
				"enabled":      map[string]any{"type": "boolean"},
				"warp_enabled": map[string]any{"type": "boolean"},
				"ship_slots":   map[string]any{"type": "number"},
			},
		}
	default:
		return map[string]any{"type": "string"}
	}
}

func cloneStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, len(in))
	copy(out, in)
	return out
}

func cloneStringsOrEmpty(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	return cloneStrings(in)
}

// requireAnyUnitSelector 校验移动/攻击/指令类命令的单位选择器：
// target.entity_id 与 target.entity_ids 至少提供一个。
func requireAnyUnitSelector(cmd Command) []CommandIssue {
	if cmd.Target.EntityID != "" || len(cmd.Target.EntityIDs) > 0 {
		return nil
	}
	return []CommandIssue{MissingFieldIssue("target.entity_id")}
}

/**
 * DSP 式快捷建造栏（AAA 工业 HUD 升级版）。
 *
 * 设计要点：
 * 1. 全目录收敛为 8 组人体工学 DSP 分类（F1–F8 / Alt+1–9 切换），永不静默截断第 10–12 类；
 * 2. 数字键 1–9 直接选取当前分类内第 1–9 号已解锁建筑卡（与卡片左上角 1–9 角标完全一致，
 *    并尊重已绑定的 RTS 编队键优先级）；
 * 3. R / Shift+R 严格忽略 ctrl/meta/alt 与 repeat（杜绝 Ctrl+R 浏览器刷新泄漏）；
 * 4. 每张已解锁卡直接展示简洁中文名 + 可建数量角标（×12 / 缺料）+ 紧凑造价；
 *    未解锁卡以紧凑暗化芯片排在分组末尾（分隔线隔开），不再占据 83% 栏宽；
 * 5. 内置吸管（Q）、拆除（X）、快捷键速查（?）操作胶囊与最近使用/钉选快捷条。
 *
 * 兼容既有测试契约：`data-testid="planet-build-bar"` / `planet-build-detail` /
 * `planet-build-shortage` / `planet-build-elevation`、`.planet-build-card[data-building-id]`、
 * `.planet-build-bar__hint`、`.planet-build-bar__scroller`、`.planet-build-bar__categories`、
 * `planet-build-card--unaffordable`、`planet-build-card--locked`、`planet-build-card--active`。
 */

import { ChevronDown, Eye, EyeOff, HelpCircle, Lock, Minimize2, Pin, Pipette, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import type { CatalogView, StateSummary } from '@shared/types';

import { Icon } from '@/common/Icon';
import { sfx } from '@/engine/audio';
import {
  compareBuildItems,
  deriveBuildWorkflowView,
  describeBuildShortage,
  DIRECTION_LABELS,
  initialBuildDirection,
  isConveyorBeltBuilding,
  listBuildingRecipes,
  MECHA_UNBOUND_REASON,
  nextBeltDirection,
  type BuildCatalogEntryView,
} from '@/features/planet-map/build-workflow';
import { isSorterBuilding, DIRECTION_NAMES, OPPOSITE_DIRECTION, ROTATION_FACING, rotationTurns } from '@/features/planet-map/logistics-direction';
import { getItemDisplayName, getTechDisplayName, type PlanetRenderView } from '@/features/planet-map/model';
import { MAX_BELT_ELEVATION } from '@/features/planet-map/logistics-tier';
import { missingUnlockTechIds } from '@/features/planet-map/tech-gate';
import { normalizeCompletedTechIds } from '@/features/planet-map/research-workflow';
import { usePlanetViewStore } from '@/features/planet-map/store';
import { useSessionSnapshot } from '@/hooks/use-session';
import { selectMyMecha } from '@/features/mecha/model';
import { translateBuildingCategory, translateBuildingType } from '@/i18n/translate';

export interface PlanetBuildBarProps {
  catalog?: CatalogView;
  planet: PlanetRenderView;
  summary?: StateSummary;
  dimensional?: boolean;
  /** 收起态把手被点开时的回调（窄屏下同时收起抽屉，避免抢同一块底部空间）。 */
  onExpand?: () => void;
  /** 吸管按钮（Q）点击回调（Wave 2 接入 scene-wiring）。 */
  onPipetteTrigger?: () => void;
  /** 建筑旋转时的音效回调（未传入时回退 sfx.uiClick()）。 */
  onRotateSound?: () => void;
  /** 选中单位且未处于建造/拆除模式时自动收紧底部建造栏，避免与选中条纵向堆叠。 */
  compactWhenUnitSelected?: boolean;
}

/** 未分类建筑归入的兜底页签 id。 */
const UNCATEGORIZED = '__uncategorized';

/**
 * 8 组 DSP 人体工学分类映射（F1–F8），把服务端 12+ 细分类归并到直观的工业页签，
 * 且永不截断任何未知/扩展分类。
 */
const DSP_CATEGORY_BUCKETS: ReadonlyArray<{
  id: string;
  label: string;
  rawCategories: readonly string[];
}> = [
  { id: 'power', label: '电力', rawCategories: ['power', 'power_grid'] },
  { id: 'collect', label: '采集', rawCategories: ['collect'] },
  { id: 'transport', label: '运输', rawCategories: ['transport', 'logistics'] },
  { id: 'storage', label: '仓储', rawCategories: ['storage', 'logistics_hub'] },
  { id: 'production', label: '生产', rawCategories: ['production'] },
  { id: 'chemical', label: '化工', rawCategories: ['refining', 'chemical'] },
  { id: 'research', label: '研究', rawCategories: ['research', 'dyson', 'space'] },
  { id: 'combat', label: '军事', rawCategories: ['combat', 'command_signal'] },
];

const RAW_TO_DSP_BUCKET = new Map<string, { id: string; label: string; order: number }>(
  DSP_CATEGORY_BUCKETS.flatMap((bucket, order) =>
    bucket.rawCategories.map((raw) => [raw, { id: bucket.id, label: bucket.label, order }] as const),
  ),
);

/** 无物流进出方向端口的辐射/基础设施类建筑（不在提示行里误报「物流方向」）。 */
const NON_DIRECTIONAL_BUILDING_IDS = new Set([
  'wind_turbine',
  'solar_panel',
  'thermal_power_plant',
  'geothermal_power_station',
  'mini_fusion_power_plant',
  'energy_exchanger',
  'accumulator',
  'accumulator_full',
  'ray_receiver',
  'artificial_star',
  'tesla_tower',
  'wireless_power_tower',
  'satellite_substation',
  'planetary_shield_generator',
  'signal_tower',
  'jammer_tower',
  'em_rail_ejector',
  'vertical_launching_silo',
  'foundation',
  'gauss_turret',
  'missile_turret',
  'implosion_cannon',
  'laser_turret',
  'plasma_turret',
  'sr_plasma_turret',
  'anti_air_turret',
  'artillery_turret',
  'battlefield_analysis_base',
  'supply_station',
]);

/** 判断建筑是否具有物流端口 / 进出料方向（风机、电塔、炮塔等无进出料方向）。 */
export function hasDirectionalLogistics(
  entry: Pick<BuildCatalogEntryView, 'id' | 'category' | 'requires_resource_node'> | undefined,
  buildingType: string,
): boolean {
  if (!buildingType || NON_DIRECTIONAL_BUILDING_IDS.has(buildingType)) {
    return false;
  }
  if (isConveyorBeltBuilding(buildingType) || isSorterBuilding({ type: buildingType })) {
    return true;
  }
  if (entry?.requires_resource_node) {
    return true;
  }
  const cat = entry?.category ?? '';
  if (
    cat === 'transport'
    || cat === 'logistics'
    || cat === 'collect'
    || cat === 'production'
    || cat === 'refining'
    || cat === 'chemical'
    || cat === 'storage'
    || cat === 'logistics_hub'
  ) {
    return true;
  }
  return /belt|sorter|splitter|piler|monitor|coater|miner|mining|smelter|assembler|assembling|refinery|chemical|fractionator|collider|depot|tank|station/.test(
    buildingType,
  );
}

/** 按当前背包估算最多可连续建造的数量；零造价建筑返回 null。 */
export function computeBuildableCount(
  items: ReturnType<typeof compareBuildItems>,
): number | null {
  const required = items.filter((item) => item.quantity > 0);
  if (required.length === 0) {
    return null;
  }
  let maxBuildable = Infinity;
  for (const item of required) {
    const count = Math.floor(item.owned / item.quantity);
    if (count < maxBuildable) {
      maxBuildable = count;
    }
  }
  return Number.isFinite(maxBuildable) ? maxBuildable : null;
}

/** 卡片 aria-label 里的一行造价：只列物品（第 16 轮契约去掉资金维度）。 */
function formatCost(entry: BuildCatalogEntryView, itemName: (itemId: string) => string) {
  const items = entry.build_cost?.items ?? [];
  if (items.length === 0) {
    return '';
  }
  return items.map((item) => `${itemName(item.item_id)} ${item.quantity}`).join('、');
}

/** 锁定卡的解锁条件提示：任一未完成科技即可解锁（与服务端 any 语义一致）。 */
function formatUnlockCondition(catalog: CatalogView | undefined, entry: BuildCatalogEntryView, completedTechIds: ReadonlySet<string>) {
  const missing = missingUnlockTechIds(entry.unlock_tech, completedTechIds);
  if (missing.length === 0) {
    return '';
  }
  return missing.map((techId) => getTechDisplayName(catalog, techId)).join(' 或 ');
}

/** 卡片的可建造性：锁定（未解锁）/ debugOnly（无科技声明）都不是正常玩法可建的。 */
function entryLocked(entry: BuildCatalogEntryView) {
  return entry.visibility === 'locked' || entry.visibility === 'debugOnly';
}

function isEditableTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  return Boolean(
    el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable),
  );
}

export interface BuildCategoryGroup {
  id: string;
  label: string;
  entries: BuildCatalogEntryView[];
}

/**
 * DSP 人体工学分类分组：
 * - 将服务端 12+ 细分类归并进 8 组经典工业页签（电力/采集/运输/仓储/生产/化工/研究/军事）；
 * - 任何额外/未知分类自动追加在后，绝不静默丢弃；
 * - 组内已解锁建筑排在前、未解锁灰化卡排在后。
 */
export function groupByCategory(entries: BuildCatalogEntryView[]): BuildCategoryGroup[] {
  const bucketMap = new Map<string, { id: string; label: string; order: number; entries: BuildCatalogEntryView[] }>();
  let extraOrder = DSP_CATEGORY_BUCKETS.length;

  for (const entry of entries) {
    const rawId = entry.category || UNCATEGORIZED;
    const mapped = RAW_TO_DSP_BUCKET.get(rawId);
    const id = mapped ? mapped.id : rawId;
    const existing = bucketMap.get(id);
    if (existing) {
      existing.entries.push(entry);
    } else {
      const label = mapped
        ? mapped.label
        : (id === UNCATEGORIZED ? '其他' : translateBuildingCategory(id));
      const order = mapped ? mapped.order : extraOrder++;
      bucketMap.set(id, { id, label, order, entries: [entry] });
    }
  }

  const groups = [...bucketMap.values()]
    .sort((left, right) => left.order - right.order)
    .map(({ id, label, entries: bucketEntries }) => {
      const unlocked = bucketEntries.filter((entry) => !entryLocked(entry));
      const locked = bucketEntries.filter(entryLocked);
      return { id, label, entries: [...unlocked, ...locked] };
    });

  return groups;
}

export function PlanetBuildBar({
  catalog,
  planet,
  summary,
  dimensional = false,
  onExpand,
  onPipetteTrigger,
  onRotateSound,
  compactWhenUnitSelected = false,
}: PlanetBuildBarProps) {
  const session = useSessionSnapshot();
  const interactionMode = usePlanetViewStore((state) => state.interactionMode);
  const setInteractionMode = usePlanetViewStore((state) => state.setInteractionMode);
  const exitInteractionMode = usePlanetViewStore((state) => state.exitInteractionMode);
  const toggleDemolishMode = usePlanetViewStore((state) => state.toggleDemolishMode);
  const toggleHotkeyHelp = usePlanetViewStore((state) => state.toggleHotkeyHelp);
  const recentBuildings = usePlanetViewStore((state) => state.recentBuildings);
  const pinnedBuildings = usePlanetViewStore((state) => state.pinnedBuildings);
  const togglePinBuilding = usePlanetViewStore((state) => state.togglePinBuilding);
  const selectedUnitsCount = usePlanetViewStore((state) => state.selectedUnits.length);

  const [showLocked, setShowLocked] = useState(false);
  const docked = usePlanetViewStore((state) => state.buildBarDocked);
  const setBuildBarDocked = usePlanetViewStore((state) => state.setBuildBarDocked);
  const categoriesOpen = usePlanetViewStore((state) => state.buildBarCategoriesOpen);
  const setCategoriesOpen = usePlanetViewStore((state) => state.setBuildBarCategoriesOpen);
  // 悬停/聚焦的图标格：造价详情浮在快捷栏上方（卡片自身 overflow 会裁掉浮层）。
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // 当前分类页签（'auto' = 跟随选中建筑；玩家点页签后固定）。
  const [activeCategory, setActiveCategory] = useState<string | 'auto'>('auto');
  const [lockedNotice, setLockedNotice] = useState<string | null>(null);
  const navigate = useNavigate();
  const [missingModels, setMissingModels] = useState<ReadonlySet<string>>(new Set());
  const [shortageNotice, setShortageNotice] = useState<string | null>(null);
  const [unboundNotice, setUnboundNotice] = useState(false);

  const workflow = useMemo(() => deriveBuildWorkflowView({
    catalog,
    planet,
    playerId: session.playerId,
    summary,
  }), [catalog, planet, session.playerId, summary]);

  const activeBuildingType = interactionMode.kind === 'build' ? interactionMode.buildingType : null;
  const buildMode = interactionMode.kind === 'build';
  const demolishMode = interactionMode.kind === 'demolish';
  const beltMode = buildMode && isConveyorBeltBuilding(activeBuildingType ?? '');
  const buildElevation = interactionMode.kind === 'build' ? (interactionMode.elevation ?? 0) : 0;
  const sorterMode = buildMode && isSorterBuilding({ type: activeBuildingType ?? '' });
  const buildDirection = interactionMode.kind === 'build' ? interactionMode.direction : 'auto';
  const activeRecipeId = interactionMode.kind === 'build' ? interactionMode.recipeId : undefined;
  const completedTechIds = useMemo(
    () => new Set(normalizeCompletedTechIds(summary?.players?.[session.playerId]?.tech)),
    [summary, session.playerId],
  );
  const availableRecipes = useMemo(() => {
    if (!buildMode || !activeBuildingType) {
      return [];
    }
    return listBuildingRecipes(catalog, activeBuildingType, completedTechIds);
  }, [buildMode, activeBuildingType, catalog, completedTechIds]);

  const playRotateCue = useCallback(() => {
    if (onRotateSound) {
      onRotateSound();
    } else {
      sfx.uiClick();
    }
  }, [onRotateSound]);

  const cycleBeltDirection = useCallback(() => {
    const mode = usePlanetViewStore.getState().interactionMode;
    if (mode.kind !== 'build') {
      return;
    }
    if (isConveyorBeltBuilding(mode.buildingType)) {
      setInteractionMode({ ...mode, direction: nextBeltDirection(mode.direction) });
    } else {
      setInteractionMode({ ...mode, rotation: ((mode.rotation ?? 0) + 90) % 360 as 0 | 90 | 180 | 270 });
    }
    playRotateCue();
  }, [playRotateCue, setInteractionMode]);

  const resetDirection = useCallback(() => {
    const mode = usePlanetViewStore.getState().interactionMode;
    if (mode.kind !== 'build') {
      return;
    }
    if (isConveyorBeltBuilding(mode.buildingType)) {
      setInteractionMode({ ...mode, direction: initialBuildDirection(mode.buildingType) });
    } else {
      setInteractionMode({ ...mode, rotation: 0 });
    }
    playRotateCue();
  }, [playRotateCue, setInteractionMode]);

  const selectBuildRecipe = (recipeId: string) => {
    const mode = usePlanetViewStore.getState().interactionMode;
    if (mode.kind !== 'build') {
      return;
    }
    setInteractionMode({ ...mode, recipeId: recipeId || undefined });
  };

  /** 传送带目标高度（§3.5）：PageUp/PageDown 与 ▲▼ 按钮共用 store 的升降动作。 */
  const adjustElevation = (delta: number) => {
    usePlanetViewStore.getState().adjustBuildElevation(delta);
  };

  // R / Shift+R 旋转建筑朝向：严格忽略 ctrl/meta/alt 与 event.repeat（修复 Ctrl+R 浏览器刷新误触）。
  useEffect(() => {
    if (!buildMode) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (isEditableTarget(event.target)) {
        return;
      }
      if (event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        if (event.shiftKey) {
          resetDirection();
          return;
        }
        cycleBeltDirection();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [buildMode, cycleBeltDirection, resetDirection]);

  // 背包读「我的机甲」档案（契约 §7.3）。
  const myMecha = selectMyMecha(summary, session.playerId, planet.planet_id);
  const inventory = myMecha?.inventory;
  const mechaUnbound = !myMecha;
  const activeShortage = useMemo(() => {
    if (!activeBuildingType) {
      return '';
    }
    if (mechaUnbound) {
      return MECHA_UNBOUND_REASON;
    }
    return describeBuildShortage(
      catalog?.buildings?.find((entry) => entry.id === activeBuildingType),
      inventory,
      (itemId) => getItemDisplayName(catalog, itemId),
    );
  }, [activeBuildingType, catalog, inventory, mechaUnbound]);

  const visibleEntries = useMemo(() => [
    ...workflow.catalog.recommended,
    ...workflow.catalog.unlocked,
    ...workflow.catalog.locked,
    ...(showLocked ? workflow.catalog.debugOnly : []),
  ], [workflow.catalog, showLocked]);
  const groups = useMemo(() => groupByCategory(visibleEntries), [visibleEntries]);

  const shortageEntry = shortageNotice
    ? visibleEntries.find((entry) => entry.id === shortageNotice)
    : undefined;
  const shortageMissing = useMemo(
    () => (shortageEntry ? compareBuildItems(shortageEntry, inventory).filter((item) => item.short) : []),
    [shortageEntry, inventory],
  );
  useEffect(() => {
    if (!mechaUnbound) {
      setUnboundNotice(false);
    }
  }, [mechaUnbound]);
  useEffect(() => {
    if (!shortageNotice) {
      return;
    }
    if (buildMode || !shortageEntry || shortageMissing.length === 0) {
      setShortageNotice(null);
    }
  }, [shortageNotice, buildMode, shortageEntry, shortageMissing.length]);

  const previousCategoryRef = useRef<string | null>(null);
  useEffect(() => {
    if (previousCategoryRef.current === null) {
      previousCategoryRef.current = activeCategory;
      return;
    }
    if (previousCategoryRef.current === activeCategory) {
      return;
    }
    previousCategoryRef.current = activeCategory;
    setLockedNotice(null);
  }, [activeCategory]);
  useEffect(() => {
    if (buildMode) {
      setLockedNotice(null);
    }
  }, [buildMode]);

  // 选中建筑所在分类优先展示。
  const activeGroup = activeBuildingType
    ? groups.find((group) => group.entries.some((entry) => entry.id === activeBuildingType))
    : undefined;
  const currentGroupId = groups.length > 0
    ? (activeCategory === 'auto'
      ? (activeGroup?.id ?? groups[0].id)
      : (groups.some((group) => group.id === activeCategory) ? activeCategory : groups[0].id))
    : '';
  const currentGroup = groups.find((group) => group.id === currentGroupId) ?? groups[0];

  const activateCard = useCallback((entry: BuildCatalogEntryView) => {
    sfx.uiClick();
    const locked = entryLocked(entry);
    if (locked) {
      setLockedNotice(entry.id);
      setShortageNotice(null);
      return;
    }
    setLockedNotice(null);
    if (mechaUnbound) {
      setShortageNotice(null);
      setUnboundNotice(true);
      if (usePlanetViewStore.getState().interactionMode.kind === 'build') {
        exitInteractionMode();
      }
      return;
    }
    const items = compareBuildItems(entry, inventory);
    const unaffordable = items.some((item) => item.short);
    if (unaffordable) {
      setShortageNotice(entry.id);
      if (usePlanetViewStore.getState().interactionMode.kind === 'build') {
        exitInteractionMode();
      }
      return;
    }
    setShortageNotice(null);
    const currentMode = usePlanetViewStore.getState().interactionMode;
    if (currentMode.kind === 'build' && currentMode.buildingType === entry.id) {
      exitInteractionMode();
    } else {
      usePlanetViewStore.getState().beginBuild({
        kind: 'build',
        buildingType: entry.id,
        direction: initialBuildDirection(entry.id),
      });
    }
  }, [exitInteractionMode, inventory, mechaUnbound]);

  // DSP 快捷键：
  // - F1–F8 / Alt+1–9 切换建造分类页签；
  // - 1–9 直接选取当前分类内第 1–9 号已解锁建筑卡（与卡片角标一致；若该数字已绑 RTS 编队则让给编队）。
  useEffect(() => {
    if (docked || groups.length === 0 || !currentGroup) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || isEditableTarget(event.target)) {
        return;
      }

      // F1–F8 切换分类
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        const fnMatch = /^F([1-8])$/.exec(event.key);
        if (fnMatch) {
          const group = groups[Number(fnMatch[1]) - 1];
          if (group) {
            event.preventDefault();
            setActiveCategory(group.id);
            sfx.uiClick();
          }
          return;
        }
      }

      // Alt+1..9 切换分类
      if (event.altKey && !event.ctrlKey && !event.metaKey && /^[1-9]$/.test(event.key)) {
        const group = groups[Number(event.key) - 1];
        if (group) {
          event.preventDefault();
          setActiveCategory(group.id);
          sfx.uiClick();
        }
        return;
      }

      // 纯数字键 1–9：尊重 RTS 编队优先，未绑编队时直接选当前分类第 1–9 号已解锁建筑
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key)) {
        const index = Number(event.key);
        if ((usePlanetViewStore.getState().controlGroups[index]?.length ?? 0) > 0) {
          return;
        }
        const unlockedCards = currentGroup.entries.filter((entry) => !entryLocked(entry));
        const targetEntry = unlockedCards[index - 1];
        if (targetEntry) {
          event.preventDefault();
          activateCard(targetEntry);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activateCard, currentGroup, docked, groups]);

  // 快捷访问条（钉选优先 + 最近使用，仅展示当前分类页签之外的已解锁建筑，避免与当前卡片重复）。
  const pinnedSet = useMemo(() => new Set(pinnedBuildings), [pinnedBuildings]);
  const currentGroupIds = useMemo(
    () => new Set(currentGroup?.entries.map((entry) => entry.id) ?? []),
    [currentGroup],
  );
  const quickEntries = useMemo(() => {
    const unlockedById = new Map<string, BuildCatalogEntryView>();
    for (const entry of visibleEntries) {
      if (!entryLocked(entry)) {
        unlockedById.set(entry.id, entry);
      }
    }
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of [...pinnedBuildings, ...recentBuildings]) {
      if (!seen.has(id) && !currentGroupIds.has(id) && unlockedById.has(id)) {
        seen.add(id);
        orderedIds.push(id);
        if (orderedIds.length >= 6) break;
      }
    }
    return orderedIds.map((id) => unlockedById.get(id)!);
  }, [currentGroupIds, pinnedBuildings, recentBuildings, visibleEntries]);

  if (visibleEntries.length === 0 || !currentGroup) {
    return null;
  }

  // 收起态：只留一行把手。
  if (docked) {
    return (
      <div className="planet-build-bar planet-build-bar--docked" data-testid="planet-build-bar">
        <button
          className="planet-build-bar__dock-handle"
          onClick={() => {
            setBuildBarDocked(false);
            onExpand?.();
            sfx.uiClick();
          }}
          type="button"
        >
          建造栏
        </button>
      </div>
    );
  }

  const compactActive = Boolean(compactWhenUnitSelected && selectedUnitsCount > 0 && !buildMode && !demolishMode);
  const showCategoryTabs = categoriesOpen && !compactActive;

  const lockedNoticeEntry = lockedNotice
    ? visibleEntries.find((entry) => entry.id === lockedNotice && entryLocked(entry))
    : undefined;
  const lockedNoticeUnlock = lockedNoticeEntry
    ? formatUnlockCondition(catalog, lockedNoticeEntry, completedTechIds)
    : '';

  const activeEntry = activeBuildingType
    ? visibleEntries.find((entry) => entry.id === activeBuildingType)
    : undefined;
  const activeDirectional = activeBuildingType
    ? hasDirectionalLogistics(activeEntry, activeBuildingType)
    : false;

  const detailEntry = visibleEntries.find((entry) => entry.id === (hoveredId ?? activeBuildingType));
  const detail = detailEntry ? (() => {
    const locked = entryLocked(detailEntry);
    const unlockCondition = locked ? formatUnlockCondition(catalog, detailEntry, completedTechIds) : '';
    const detailItems = compareBuildItems(detailEntry, inventory);
    const detailBuildable = !locked && !mechaUnbound ? computeBuildableCount(detailItems) : null;
    const detailShortage = describeBuildShortage(detailEntry, inventory, (itemId) => getItemDisplayName(catalog, itemId));
    return (
      <div className="planet-build-bar__detail" role="tooltip" data-testid="planet-build-detail">
        <div className="planet-build-bar__detail-title">
          <strong>{translateBuildingType(detailEntry.id, detailEntry.name)}</strong>
          {detailBuildable !== null ? (
            <span className={`planet-build-bar__detail-stock${detailBuildable === 0 ? ' planet-build-bar__detail-stock--short' : ''}`}>
              {detailBuildable > 0 ? `可建 ×${detailBuildable}` : '缺料'}
            </span>
          ) : null}
        </div>
        {locked ? <span className="is-short">未解锁{unlockCondition ? `：需要科技 ${unlockCondition}` : ''}</span> : null}
        {mechaUnbound ? (
          <span className="is-short">{MECHA_UNBOUND_REASON}</span>
        ) : (
          <>
            <span className="planet-build-bar__detail-head">背包有 / 需要</span>
            {detailItems.map((item) => (
              <span key={item.item_id} className={item.short ? 'is-short' : ''}>
                <Icon iconKey={item.item_id} size={12} /> {getItemDisplayName(catalog, item.item_id)} {item.owned} / {item.quantity}
              </span>
            ))}
            {detailShortage ? <span className="is-short">缺：{detailShortage}</span> : null}
            {!locked ? (
              <span className="planet-build-bar__detail-tip">右键卡片钉选到快捷条</span>
            ) : null}
          </>
        )}
      </div>
    );
  })() : null;

  const firstLockedIndex = currentGroup.entries.findIndex(entryLocked);

  return (
    <div
      className={`planet-build-bar${showCategoryTabs ? ' planet-build-bar--categories-open' : ''}${compactActive ? ' planet-build-bar--compact' : ''}`}
      data-testid="planet-build-bar"
    >
      {detail}
      {showCategoryTabs ? (
        <div className="planet-build-bar__categories" role="tablist" aria-label="建造分类">
          {groups.map((group, index) => {
            const keyLabel = index < 8 ? `F${index + 1}` : `A${index + 1}`;
            const tipShortcut = index < 8 ? `F${index + 1} / Alt+${index + 1}` : (index < 9 ? `Alt+${index + 1}` : '点击切换');
            return (
              <button
                aria-selected={group.id === currentGroup.id}
                className={`planet-build-bar__category${group.id === currentGroup.id ? ' planet-build-bar__category--active' : ''}`}
                key={group.id}
                onClick={() => setActiveCategory(group.id)}
                role="tab"
                title={`${group.label} · 快捷键 ${tipShortcut}`}
                type="button"
              >
                <span className="planet-build-bar__category-key">{keyLabel}</span>
                {group.label}
              </button>
            );
          })}
        </div>
      ) : null}
      {quickEntries.length > 0 && !compactActive ? (
        <div className="planet-build-bar__quick-strip" data-testid="planet-build-quick-strip" role="group" aria-label="常用与钉选建筑">
          <span className="planet-build-bar__quick-label">快捷</span>
          {quickEntries.map((entry) => {
            const active = entry.id === activeBuildingType;
            const pinned = pinnedSet.has(entry.id);
            const name = translateBuildingType(entry.id, entry.name);
            return (
              <button
                key={entry.id}
                aria-label={`${pinned ? '已钉选 ' : ''}${name}（右键切换钉选）`}
                className={`planet-build-bar__quick-chip${active ? ' is-active' : ''}${pinned ? ' is-pinned' : ''}`}
                data-quick-building-id={entry.id}
                onClick={() => activateCard(entry)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  togglePinBuilding(entry.id);
                  sfx.uiClick();
                }}
                onMouseEnter={() => setHoveredId(entry.id)}
                onMouseLeave={() => setHoveredId((id) => (id === entry.id ? null : id))}
                title={`${name} · 点击建造 / 右键${pinned ? '取消钉选' : '钉选'}`}
                type="button"
              >
                <Icon iconKey={entry.icon_key || entry.id} color={entry.color} size={15} />
                {pinned ? <Pin aria-hidden="true" className="planet-build-bar__quick-pin" size={8} strokeWidth={2.4} /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      <div className="planet-build-bar__row">
        <div className="planet-build-bar__grid planet-build-bar__scroller" role="group" aria-label={`${currentGroup.label} 建筑`}>
          {currentGroup.entries.map((entry, index) => {
            const locked = entryLocked(entry);
            const active = entry.id === activeBuildingType;
            const name = translateBuildingType(entry.id, entry.name);
            const cost = formatCost(entry, (itemId) => getItemDisplayName(catalog, itemId));
            const items = compareBuildItems(entry, inventory);
            const buildableCount = !locked && !mechaUnbound ? computeBuildableCount(items) : null;
            const unaffordable = !locked && !mechaUnbound && items.some((item) => item.short);
            const unlockCondition = locked ? formatUnlockCondition(catalog, entry, completedTechIds) : '';
            const itemText = items.map((item) => `${getItemDisplayName(catalog, item.item_id)} ${item.owned}/${item.quantity}${item.short ? '（不足）' : ''}`).join('、');
            const title = `${name}${cost ? ` · ${cost}` : ''}${mechaUnbound ? ` · ${MECHA_UNBOUND_REASON}` : ''}${itemText ? ` · 物品（背包有/需要）：${itemText}` : ''}${locked ? ` · 未解锁${unlockCondition ? ` · 需研究：${unlockCondition}` : ''}（点击查看解锁条件）` : ''}`;
            const showLockedSep = firstLockedIndex > 0 && index === firstLockedIndex;
            const pinned = pinnedSet.has(entry.id);

            return (
              <div className="planet-build-card-slot" key={entry.id}>
                {showLockedSep ? <span aria-hidden="true" className="planet-build-bar__locked-sep" /> : null}
                <button
                  className={`planet-build-card${active ? ' planet-build-card--active' : ''}${locked ? ' planet-build-card--locked' : ''}${unaffordable ? ' planet-build-card--unaffordable' : ''}`}
                  data-building-id={entry.id}
                  type="button"
                  data-locked={locked || undefined}
                  data-shortage={unaffordable || undefined}
                  aria-label={title}
                  onMouseEnter={() => setHoveredId(entry.id)}
                  onMouseLeave={() => setHoveredId((id) => (id === entry.id ? null : id))}
                  onFocus={() => setHoveredId(entry.id)}
                  onBlur={() => setHoveredId((id) => (id === entry.id ? null : id))}
                  onContextMenu={(event) => {
                    if (locked) return;
                    event.preventDefault();
                    togglePinBuilding(entry.id);
                    sfx.uiClick();
                  }}
                  onClick={() => activateCard(entry)}
                >
                  <span className="planet-build-card__icon">
                    {dimensional && !missingModels.has(entry.id) ? (
                      <img
                        className="planet-build-card__model"
                        src={`/assets/buildings/${entry.id}.png`}
                        alt=""
                        loading="lazy"
                        onError={() => setMissingModels((prev) => new Set(prev).add(entry.id))}
                      />
                    ) : (
                      <Icon iconKey={entry.icon_key || entry.id} color={entry.color} size={locked ? 20 : 26} />
                    )}
                    {locked ? (
                      <Lock aria-hidden="true" className="planet-build-card__lock" size={9} strokeWidth={2.5} />
                    ) : null}
                    {unaffordable ? <span aria-hidden="true" className="planet-build-card__shortage-dot" /> : null}
                    {!locked && index < 9 ? (
                      <span aria-hidden="true" className="planet-build-card__hotkey">{index + 1}</span>
                    ) : null}
                    {!locked && pinned ? (
                      <Pin aria-hidden="true" className="planet-build-card__pin-badge" size={9} strokeWidth={2.4} />
                    ) : null}
                    {!locked && !mechaUnbound && buildableCount !== null ? (
                      <span
                        aria-hidden="true"
                        className={`planet-build-card__count${buildableCount === 0 ? ' planet-build-card__count--short' : ''}`}
                      >
                        {buildableCount > 0 ? `×${buildableCount > 99 ? '99+' : buildableCount}` : '缺料'}
                      </span>
                    ) : null}
                  </span>
                  {!locked ? (
                    <span aria-hidden="true" className="planet-build-card__name">
                      {name}
                    </span>
                  ) : null}
                  {locked ? (
                    <span
                      className="planet-build-card__unlock"
                      title={unlockCondition ? `需研究：${unlockCondition}` : '需研究'}
                      aria-hidden="true"
                    >
                      {unlockCondition ? <Lock className="planet-build-card__unlock-lock" size={8} strokeWidth={2.5} /> : null}
                      {unlockCondition || '需研究'}
                    </span>
                  ) : items.length > 0 ? (
                    <span aria-hidden="true" className="planet-build-card__cost">
                      {items.map((item) => (
                        <span key={item.item_id} className={`planet-build-card__cost-item${item.short ? ' is-short' : ''}`}>
                          <Icon iconKey={item.item_id} size={9} />
                          {item.owned}/{item.quantity}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </button>
              </div>
            );
          })}
        </div>

        <div className="planet-build-bar__actions" role="group" aria-label="快捷工具">
          <button
            aria-label="吸管吸取 (Q)"
            className="planet-build-bar__action-pill"
            data-testid="planet-build-pipette"
            onClick={() => {
              sfx.uiClick();
              onPipetteTrigger?.();
            }}
            title="吸取鼠标或选中建筑的类型与朝向 (Q)"
            type="button"
          >
            <Pipette aria-hidden="true" size={13} strokeWidth={2} />
            <span className="planet-build-bar__action-label">吸取</span>
            <kbd className="planet-build-bar__action-kbd">Q</kbd>
          </button>
          <button
            aria-label="拆除模式 (X)"
            aria-pressed={demolishMode}
            className={`planet-build-bar__action-pill planet-build-bar__action-pill--demolish${demolishMode ? ' is-active' : ''}`}
            data-testid="planet-build-demolish"
            onClick={() => {
              sfx.uiClick();
              toggleDemolishMode();
            }}
            title="切换拆除模式：点击或框选批量拆除己方建筑 (X)"
            type="button"
          >
            <Trash2 aria-hidden="true" size={13} strokeWidth={2} />
            <span className="planet-build-bar__action-label">拆除</span>
            <kbd className="planet-build-bar__action-kbd">X</kbd>
          </button>
        </div>

        <div className="planet-build-bar__tools">
          <button
            aria-label="快捷键速查 (?)"
            className="planet-build-bar__tool"
            data-testid="planet-build-hotkeys-btn"
            onClick={() => {
              sfx.uiClick();
              toggleHotkeyHelp();
            }}
            title="打开操作快捷键速查表 (?)"
            type="button"
          >
            <HelpCircle aria-hidden="true" size={14} strokeWidth={2} />
          </button>
          <button
            aria-expanded={categoriesOpen}
            aria-label={categoriesOpen ? '收起分类页签' : '展开分类页签'}
            className="planet-build-bar__tool"
            onClick={() => setCategoriesOpen(!categoriesOpen)}
            title={categoriesOpen ? '收起分类页签' : '展开分类页签'}
            type="button"
          >
            <ChevronDown aria-hidden="true" className={categoriesOpen ? 'is-open' : ''} size={14} strokeWidth={2} />
          </button>
          <button
            aria-expanded={showLocked}
            aria-label={showLocked ? '隐藏调试建筑' : '显示调试建筑'}
            className="planet-build-bar__tool"
            onClick={() => setShowLocked((value) => !value)}
            title={showLocked ? '隐藏调试建筑' : '显示调试建筑（无科技声明、正常玩法拿不到）'}
            type="button"
          >
            {showLocked ? <Eye aria-hidden="true" size={14} strokeWidth={2} /> : <EyeOff aria-hidden="true" size={14} strokeWidth={2} />}
          </button>
          <button
            aria-label="收起建造栏"
            className="planet-build-bar__tool"
            onClick={() => {
              setBuildBarDocked(true);
              sfx.uiPanelClose();
            }}
            title="收起建造栏"
            type="button"
          >
            <Minimize2 aria-hidden="true" size={14} strokeWidth={2} />
          </button>
        </div>
      </div>

      {/* 拆除模式状态行 */}
      {demolishMode ? (
        <div className="planet-build-bar__footer planet-build-bar__footer--demolish" data-testid="planet-build-demolish-bar">
          <div className="planet-build-bar__status">
            <span className="planet-build-bar__shortage" role="status">
              拆除模式：点击己方建筑或框选批量拆除 · 右键 / Esc / X 退出
            </span>
            <button
              className="planet-build-bar__control"
              onClick={() => {
                sfx.uiClick();
                exitInteractionMode();
              }}
              type="button"
            >
              退出拆除
            </button>
          </div>
        </div>
      ) : null}

      {/* 未解锁卡被点：状态行写「需研究：科技名」并给去科技树入口。 */}
      {!buildMode && !demolishMode && lockedNoticeEntry ? (
        <div className="planet-build-bar__footer" data-testid="planet-build-locked">
          <div className="planet-build-bar__status">
            <span className="planet-build-bar__locked" role="status">
              {translateBuildingType(lockedNoticeEntry.id, lockedNoticeEntry.name)} 尚未解锁
              {lockedNoticeUnlock ? `：需研究 ${lockedNoticeUnlock}` : ''}
            </span>
            <button
              className="planet-build-bar__control"
              onClick={() => navigate('/tech')}
              title="打开科技树，查看解锁这项建筑的研究路线"
              type="button"
            >
              去科技树
            </button>
            <button
              className="planet-build-bar__control"
              onClick={() => setLockedNotice(null)}
              type="button"
            >
              知道了
            </button>
          </div>
        </div>
      ) : null}

      {/* 建造模式状态行 */}
      {buildMode ? (
        <div className="planet-build-bar__footer">
          <div className="planet-build-bar__status">
            {activeShortage ? (
              <span className="planet-build-bar__shortage" role="status" data-testid="planet-build-shortage">
                {mechaUnbound ? `无法建造：${activeShortage}` : `无法建造：缺少 ${activeShortage}`}
              </span>
            ) : (
              <span className="planet-build-bar__hint">
                {sorterMode
                  ? `放置 ${translateBuildingType(activeBuildingType ?? '', activeEntry?.name)}：拖拽连接源→目标，或 R 旋转（蓝色进料 → 琥珀出料），右键/Esc 退出`
                  : beltMode
                    ? `放置 ${translateBuildingType(activeBuildingType ?? '', activeEntry?.name)}：按住左键拖拽铺带 · Tab 切换拐角 · PageUp/PageDown 调整目标高度（0–${MAX_BELT_ELEVATION} 层），右键/Esc 退出`
                    : activeDirectional
                      ? `放置 ${translateBuildingType(activeBuildingType ?? '', activeEntry?.name)}：移动鼠标预览（蓝色进料 → 琥珀出料 · R 旋转），Shift 拖拽连建，右键/Esc 退出`
                      : `放置 ${translateBuildingType(activeBuildingType ?? '', activeEntry?.name)}：移动鼠标预览，点击放置，Shift 拖拽连建，右键/Esc 退出`}
              </span>
            )}
            <button
              className="planet-build-bar__control"
              type="button"
              title="旋转建筑或传送带方向（快捷键 R；Shift+R 复位朝向）"
              onClick={cycleBeltDirection}
              data-testid="planet-build-direction"
            >
              {beltMode
                ? `方向：${DIRECTION_LABELS[buildDirection]}`
                : (() => {
                    const facing = ROTATION_FACING[rotationTurns(interactionMode.kind === 'build' ? interactionMode.rotation : 0)];
                    return sorterMode
                      ? `朝向 ${DIRECTION_NAMES[facing]}（从${DIRECTION_NAMES[OPPOSITE_DIRECTION[facing]]}取 → 往${DIRECTION_NAMES[facing]}放）`
                      : `朝向：${DIRECTION_NAMES[facing]}`;
                  })()} · R 旋转
            </button>
            <button
              className="planet-build-bar__control"
              type="button"
              title="把朝向复位到默认（传送带朝东、分拣器朝北；快捷键 Shift+R）"
              onClick={resetDirection}
              data-testid="planet-build-direction-reset"
            >
              重置朝向
            </button>
            {beltMode ? (
              <span className="planet-build-bar__elevation" data-testid="planet-build-elevation">
                <span className="planet-build-bar__elevation-label">高度 {buildElevation}</span>
                <button
                  aria-label="升高一层"
                  className="planet-build-bar__elevation-btn"
                  disabled={buildElevation >= MAX_BELT_ELEVATION}
                  onClick={() => adjustElevation(1)}
                  title="升高一层（PageUp）"
                  type="button"
                >
                  ▲
                </button>
                <button
                  aria-label="降低一层"
                  className="planet-build-bar__elevation-btn"
                  disabled={buildElevation <= 0}
                  onClick={() => adjustElevation(-1)}
                  title="降低一层（PageDown）"
                  type="button"
                >
                  ▼
                </button>
              </span>
            ) : null}
            {availableRecipes.length > 0 ? (
              <select
                className="planet-build-bar__select"
                aria-label="建造配方"
                value={activeRecipeId ?? ''}
                onChange={(event) => selectBuildRecipe(event.target.value)}
              >
                <option value="">无配方（默认）</option>
                {availableRecipes.map((recipe) => (
                  <option key={recipe.id} value={recipe.id}>{recipe.name}</option>
                ))}
              </select>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 未绑定机甲：点建造卡后给原因。 */}
      {!buildMode && !demolishMode && unboundNotice && mechaUnbound ? (
        <div className="planet-build-bar__footer" data-testid="planet-build-unbound">
          <div className="planet-build-bar__status">
            <span className="planet-build-bar__shortage" role="status">
              无法建造：{MECHA_UNBOUND_REASON}
            </span>
            <button
              className="planet-build-bar__control"
              type="button"
              onClick={() => setUnboundNotice(false)}
            >
              知道了
            </button>
          </div>
        </div>
      ) : null}

      {/* 缺料卡被点：不进建造模式，只把「还缺什么」摊开。 */}
      {!demolishMode && shortageNotice && shortageEntry && shortageMissing.length > 0 ? (
        <div className="planet-build-bar__footer" data-testid="planet-build-card-shortage">
          <div className="planet-build-bar__status">
            <span className="planet-build-bar__shortage" role="alert">
              建造 {translateBuildingType(shortageEntry.id, shortageEntry.name)} 还缺：
              {shortageMissing.map((item) => `${getItemDisplayName(catalog, item.item_id)} ×${item.quantity - item.owned}（背包 ${item.owned}/${item.quantity}）`).join('、')}
              。补齐背包物品后再点这张卡。
            </span>
            <button
              className="planet-build-bar__control"
              type="button"
              onClick={() => setShortageNotice(null)}
            >
              知道了
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

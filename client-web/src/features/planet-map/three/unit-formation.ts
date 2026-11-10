import type { CombatSquad, Position, Unit } from '@shared/types';

/**
 * 部队观感（纯逻辑，供 planet-three-scene 与测试共用）：
 *
 * - `squadLayouts`：行军中的军团按成员名单排出楔形槽位（前排 3 人、逐排后错），
 *   返回每个成员的**渲染站位**与军团朝向；交火（attack_target / combat_anchor）的
 *   单位不吃槽位，由场景侧保持真实站位。
 * - `unitHeading`：单兵朝向——锁定目标 > 路径下一格 > 军团朝向 > 指令点。
 * - `hashUnitId`：单位 id → [0,1) 稳定哈希，给站位/摆动相位做确定性抖动，
 *   同 id 每次刷新结果一致，不会在快照之间跳变。
 *
 * 所有偏移都是**纯渲染**：不改权威 position（点击/选择/战斗演出仍按真位置走）。
 */

/** 编队一排最多几人（楔形：3 人一排，逐排后错半格）。 */
const ROW_WIDTH = 3;
/** 同排横向间隔（格）。 */
const SLOT_SIDE = 0.8;
/** 逐排纵深间隔（格）。 */
const SLOT_BACK = 0.9;
/** 槽位微抖幅度（格）：打散机械对齐，又不致读成散乱。 */
const SLOT_JITTER = 0.16;

export interface SquadLayout {
  /** 成员的渲染站位（格坐标，含微抖）。 */
  slot: Position;
  /** 军团朝向（弧度，与 `unitHeading` 同口径：atan2(dx, dy)，0 = 朝南）。 */
  heading: number;
}

/** 单位 id → [0,1) 稳定哈希（djb2 变体）。 */
export function hashUnitId(id: string, salt = 0): number {
  let h = (5381 + salt) | 0;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 33);
  return (h >>> 0) / 4294967296;
}

/** 单位是否「步态摇摆」型（人形/机甲行军时前后微摇；载具不摇）。 */
const SWAY_TYPE = /soldier|worker|scout|mecha|executor|dark_fog/;
export function unitSways(type: string): boolean {
  return SWAY_TYPE.test(type);
}

/** 军团朝向：attack / retreat 朝指令目标；其余指令不编队。 */
function squadHeading(squad: CombatSquad): number | null {
  if (!squad.target || (squad.order !== 'attack' && squad.order !== 'retreat')) return null;
  const dx = squad.target.x - squad.position.x;
  const dy = squad.target.y - squad.position.y;
  return dx * dx + dy * dy > 0.04 ? Math.atan2(dx, dy) : null;
}

/**
 * 全部军团的槽位表：member_id → { slot, heading }。
 *
 * 锚点取成员质心（不是 squad.position——它是服务端权威点，成员拉后时槽位
 * 会集体前飘）；排座按 member_ids 顺序，末排按实际人数居中。
 */
export function squadLayouts(
  units: Readonly<Record<string, Pick<Unit, 'position'>>>,
  squads: readonly CombatSquad[] | undefined,
): Map<string, SquadLayout> {
  const layouts = new Map<string, SquadLayout>();
  for (const squad of squads ?? []) {
    const heading = squadHeading(squad);
    if (heading === null) continue;
    const ids = (squad.member_ids ?? []).filter((id) => units[id]);
    if (!ids.length) continue;
    const forward = { x: Math.sin(heading), y: Math.cos(heading) };
    const right = { x: -forward.y, y: forward.x };
    let cx = 0;
    let cy = 0;
    for (const id of ids) {
      cx += units[id].position.x;
      cy += units[id].position.y;
    }
    cx /= ids.length;
    cy /= ids.length;
    ids.forEach((id, rank) => {
      const row = Math.floor(rank / ROW_WIDTH);
      const inRow = Math.min(ROW_WIDTH, ids.length - row * ROW_WIDTH);
      const side = (rank % ROW_WIDTH - (inRow - 1) / 2) * SLOT_SIDE;
      const back = row * SLOT_BACK;
      layouts.set(id, {
        slot: {
          x: cx + right.x * side - forward.x * back + (hashUnitId(id) - 0.5) * SLOT_JITTER,
          y: cy + right.y * side - forward.y * back + (hashUnitId(id, 7) - 0.5) * SLOT_JITTER,
          z: 0,
        },
        heading,
      });
    });
  }
  return layouts;
}

export interface HeadingContext {
  /** 攻击目标/交战锚点解算出的位置（场景负责按 id 查坐标，查不到传 null）。 */
  target?: Position | null;
  /** 军团槽位朝向（成员优先于自己的 order_pos）。 */
  slotHeading?: number | null;
}

/**
 * 单兵朝向（弧度）：锁定目标 > 路径下一格 > 军团朝向 > 指令点。
 * 都没有返回 null（保持上一朝向；新建单位走 hash 微抖）。
 */
export function unitHeading(
  unit: Pick<Unit, 'position' | 'path' | 'path_index' | 'order_pos'>,
  ctx: HeadingContext,
): number | null {
  const toward = (p: Position | null | undefined): number | null => {
    if (!p) return null;
    const dx = p.x - unit.position.x;
    const dy = p.y - unit.position.y;
    return dx * dx + dy * dy > 0.02 ? Math.atan2(dx, dy) : null;
  };
  return toward(ctx.target)
    ?? toward(unit.path?.[unit.path_index ?? 0])
    ?? ctx.slotHeading
    ?? toward(unit.order_pos);
}

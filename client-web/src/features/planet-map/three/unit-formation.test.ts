import { describe, expect, it } from 'vitest';

import type { CombatSquad } from '@shared/types';

import { hashUnitId, squadLayouts, unitHeading, unitSways } from './unit-formation';

const unit = (id: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
  ({ id, position: { x, y, z: 0 }, ...extra }) as never;

const squad = (overrides: Partial<CombatSquad> = {}): CombatSquad => ({
  id: 's-1',
  owner_id: 'p1',
  planet_id: 'planet-1-1',
  name: '红一师',
  member_ids: ['a', 'b', 'c', 'd'],
  order: 'attack',
  target: { x: 10, y: 0, z: 0 },
  state: 'moving' as never,
  position: { x: 0, y: 0, z: 0 },
  last_order_tick: 1,
  ...overrides,
});

describe('hashUnitId', () => {
  it('is deterministic and stays in [0,1)', () => {
    expect(hashUnitId('u-12')).toBe(hashUnitId('u-12'));
    expect(hashUnitId('u-12')).not.toBe(hashUnitId('u-13'));
    for (const id of ['a', 'u-1', 'u-9999']) {
      expect(hashUnitId(id)).toBeGreaterThanOrEqual(0);
      expect(hashUnitId(id)).toBeLessThan(1);
    }
  });
});

describe('unitSways', () => {
  it('covers infantry and mecha, excludes vehicles and aircraft', () => {
    for (const type of ['soldier', 'worker', 'scout', 'mecha', 'executor', 'dark_fog']) {
      expect(unitSways(type)).toBe(true);
    }
    for (const type of ['artillery', 'missile_vehicle', 'repair_vehicle', 'supply_truck', 'attack_drone', 'ship', 'logistics_bot', 'transport_robot']) {
      expect(unitSways(type)).toBe(false);
    }
  });
});

describe('squadLayouts', () => {
  it('skips squads without an attack/retreat target', () => {
    const units = { a: unit('a', 0, 0) };
    expect(squadLayouts(units, [squad({ order: 'defend' })]).size).toBe(0);
    expect(squadLayouts(units, [squad({ target: null })]).size).toBe(0);
  });

  it('lays members in a wedge behind the centroid, facing the squad target', () => {
    const units = {
      a: unit('a', 0, 0), b: unit('b', 1, 0), c: unit('c', 0, 1), d: unit('d', 1, 1),
    };
    // 目标在正东 → forward = +x；后排应该更靠西（x 更小）。
    const layouts = squadLayouts(units, [squad()]);
    expect(layouts.size).toBe(4);
    const d = layouts.get('d')!;
    expect(d.heading).toBeCloseTo(Math.PI / 2, 3);
    // d 在第 2 排：比前排（a/b/c 在 y 上居中）更靠后（x 方向 -back）。
    expect(d.slot.x).toBeLessThan(layouts.get('a')!.slot.x);
    // 槽位围着质心 (0.5, 0.5) 排，不贴着权威格；均值略偏后（末排 -0.9 摊薄 + jitter）。
    const meanX = [...layouts.values()].reduce((s, l) => s + l.slot.x, 0) / 4;
    expect(meanX).toBeGreaterThan(0.0);
    expect(meanX).toBeLessThan(0.4);
  });

  it('centers the partial last row', () => {
    const units = { a: unit('a', 0, 0), b: unit('b', 1, 0), c: unit('c', 0, 1), d: unit('d', 1, 1) };
    const layouts = squadLayouts(units, [squad({ member_ids: ['a', 'b', 'c', 'd'] })]);
    // 朝南（target 与 position 同在 x=10 → 朝 +x 用上面例子；这里目标 (10,0) 仍朝东）
    // 第 2 排只有 d：应该居中（right 偏移为 0，只留 jitter）。
    const d = layouts.get('d')!;
    // 末排居中：侧向偏移为 0，只剩 ±0.08 的 jitter（质心 cy = 0.5）。
    expect(Math.abs(d.slot.y - 0.5)).toBeLessThan(0.2);
  });
});

describe('unitHeading', () => {
  const at = (x: number, y: number, extra: Record<string, unknown> = {}) =>
    ({ position: { x, y, z: 0 }, ...extra }) as never;

  it('prefers the combat target over path, slot and order position', () => {
    const u = at(0, 0, {
      path: [{ x: 0, y: 5, z: 0 }], path_index: 0,
      order_pos: { x: -5, y: 0, z: 0 },
    });
    expect(unitHeading(u, { target: { x: 3, y: 0, z: 0 }, slotHeading: 0.5 }))
      .toBeCloseTo(Math.PI / 2, 3);
  });

  it('falls back to path waypoint, then squad heading, then order position', () => {
    const marching = at(0, 0, { path: [{ x: 0, y: 4, z: 0 }], path_index: 0 });
    expect(unitHeading(marching, {})).toBeCloseTo(0, 3);
    const ordered = at(0, 0, { order_pos: { x: 2, y: 0, z: 0 } });
    expect(unitHeading(ordered, { slotHeading: 1 })).toBe(1);
    expect(unitHeading(ordered, {})).toBeCloseTo(Math.PI / 2, 3);
  });

  it('returns null when nothing points anywhere', () => {
    expect(unitHeading(at(0, 0), {})).toBeNull();
    // 目标就在脚下时不算（朝向会乱跳）。
    expect(unitHeading(at(0, 0), { target: { x: 0.05, y: 0.05, z: 0 } })).toBeNull();
  });
});

import type { Meta, StoryObj } from '@storybook/react-vite';

import { PlanetMapThree } from '@/features/planet-map/PlanetMapThree';
import { type CameraView, type Fixture, FixtureStage } from '@/stories/fixtures/FixtureStage';

import armyShowcaseFixture from '@/stories/fixtures/army-showcase-scene.json';

/**
 * 部队观感夹具：把 army-showcase 里 9 个士兵编成一个军团（进攻指令），
 * 再给前排补 `path` / `order_pos` / `attack_target`，让行军朝向、编队、底座同框可验。
 *
 * 数据是夹具的**浅改**：planet.units 只追加行军字段（path / order_pos / attack_target），
 * runtime 补一条 combat_squads；其余与 ShowcaseFixture 一致，改法差异单独归因。
 */

const base = armyShowcaseFixture as unknown as Fixture;

/** 克隆夹具并注入「进攻中的军团」行军数据 + 一小队敌方士兵（验敌我涂装与相向朝向）。 */
function troopFixture(): Fixture {
  const planet = { ...base.planet, units: { ...base.planet.units } };
  const squadId = 'squad-army-1';
  const orderPos = { x: 62, y: 128, z: 0 };
  const memberIds = Object.keys(planet.units ?? {}).filter((id) => id !== 'u-40');
  // 前排三名：路径朝东北行军；u-145 锁定一个虚拟目标（读朝向前缀逻辑）。
  const marching: Record<string, Partial<(typeof planet.units)[string]>> = {
    'u-145': { attack_target: 'u-40', order_pos: orderPos },
    'u-146': { path: [{ x: 56, y: 134, z: 0 }, orderPos], path_index: 0, order_pos: orderPos },
    'u-147': { path: [{ x: 54, y: 135, z: 0 }, orderPos], path_index: 0, order_pos: orderPos },
  };
  for (const [id, patch] of Object.entries(marching)) {
    const unit = planet.units?.[id];
    if (unit) planet.units![id] = { ...unit, ...patch };
  }
  // 敌方 4 人小队：西南侧朝我军方向（底座橙色、相向朝向）。
  const enemyIds: string[] = [];
  [['e-1', 57, 131], ['e-2', 58, 131], ['e-3', 57, 132], ['e-4', 58, 132]].forEach(([id, x, y], index) => {
    planet.units![id as string] = {
      id: id as string, type: 'soldier', owner_id: 'p2',
      position: { x: x as number, y: y as number, z: 0 },
      hp: 100, max_hp: 100, attack: 5, defense: 1, attack_range: 2, move_range: 1, vision_range: 4,
      order_pos: { x: 53, y: 137, z: 0 },
      ...(index === 0 ? { attack_target: 'u-148' } : {}),
    } as never;
    enemyIds.push(id as string);
  });
  const squad = {
    id: squadId,
    owner_id: 'p1',
    planet_id: planet.planet_id,
    name: '红一师',
    member_ids: memberIds,
    order: 'attack' as const,
    target: orderPos,
    state: 'moving' as never,
    position: { x: 53, y: 137, z: 0 },
    last_order_tick: 1,
  };
  const enemySquad = {
    id: 'squad-enemy-1',
    owner_id: 'p2',
    planet_id: planet.planet_id,
    name: '蓝军',
    member_ids: enemyIds,
    order: 'attack' as const,
    target: { x: 53, y: 137, z: 0 },
    state: 'moving' as never,
    position: { x: 57.5, y: 131.5, z: 0 },
    last_order_tick: 1,
  };
  const runtime = {
    planet_id: planet.planet_id ?? '',
    discovered: true,
    available: true,
    active_planet_id: planet.planet_id,
    tick: base.runtime?.tick ?? 0,
    threat_level: base.runtime?.threat_level ?? 0,
    combat_squads: [squad, enemySquad],
  };
  return { ...base, planet, runtime };
}

const fixture = troopFixture();

const meta = {
  title: 'Planet/ArmyFixture',
  component: PlanetMapThree,
  args: {
    planet: fixture.planet,
    catalog: fixture.catalog,
    runtime: fixture.runtime,
    networks: fixture.networks,
  },
  parameters: {
    layout: 'fullscreen',
    backgrounds: { default: 'deep-space' },
  },
} satisfies Meta<typeof PlanetMapThree>;

export default meta;

type Story = StoryObj<typeof meta>;

function storyWith(view: CameraView): Story {
  return {
    render: () => <FixtureStage fixture={fixture} view={view} />,
  };
}

/** 军团特写：编队槽位 + 朝向 + 阵营底座（主力机位）。 */
export const SquadMarch: Story = storyWith({ focus: { x: 53, y: 137 }, tilt: 0.8, zoom: 2.0 });

/** 近贴地：单兵轮廓、步枪与底座描边。 */
export const SquadClose: Story = storyWith({ focus: { x: 53.5, y: 137.5 }, tilt: 1.0, zoom: 3.4 });

/** 中距俯视：部队在厂区尺度下的可读性（默认游戏视角）。 */
export const SquadField: Story = storyWith({ focus: { x: 53, y: 138 }, tilt: 0.5, zoom: 1.0 });

/** 两军对峙：我方楔形 + 敌方小队相向（底座颜色与朝向一起验）。 */
export const Faceoff: Story = storyWith({ focus: { x: 55, y: 134 }, tilt: 0.7, zoom: 1.5 });

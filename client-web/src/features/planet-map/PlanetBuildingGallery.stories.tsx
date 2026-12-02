import type { Meta, StoryObj } from '@storybook/react-vite';

import { PlanetMapThree } from '@/features/planet-map/PlanetMapThree';
import { type CameraView, FixtureStage } from '@/stories/fixtures/FixtureStage';
import { buildHeroGalleryFixture, HERO_BAY_CENTERS } from '@/stories/fixtures/hero-gallery-fixture';

const { fixture } = buildHeroGalleryFixture();

/**
 * Round 2 Group A 单体建筑英雄特写画廊（10 个展台，对应 `01-hero-miners` .. `10-hero-defense-mecha`）。
 * 默认走 `?freeze=1` 保证截图确定；附加 `&live=1` 可观察每个单体的实时运转动画。
 */
const meta = {
  title: 'Planet/BuildingHeroGallery',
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

/** 01: 采矿机 / 大型采矿机 / 原油萃取站 + 活跃矿脉与输出带。 */
export const HeroMiners: Story = storyWith({ focus: HERO_BAY_CENTERS.miners, tilt: 0.90, zoom: 1.55 });

/** 02: 电弧熔炉 / 位面熔炉 / 负熵熔炉冶炼阵 + 进出分拣器。 */
export const HeroSmelters: Story = storyWith({ focus: HERO_BAY_CENTERS.smelters, tilt: 0.92, zoom: 1.65 });

/** 03: 制造台 Mk.I / Mk.II / Mk.III / 重组式制造台并排对比。 */
export const HeroAssemblers: Story = storyWith({ focus: HERO_BAY_CENTERS.assemblers, tilt: 0.90, zoom: 1.50 });

/** 04: 矩阵研究站 / 自演化研究站 + 彩色矩阵传送带。 */
export const HeroMatrixLabs: Story = storyWith({ focus: HERO_BAY_CENTERS.matrixLabs, tilt: 0.90, zoom: 1.55 });

/** 05: 风电 / 火电 / 光伏 / 微型聚变 / 人造恒星 / 地热发电集群。 */
export const HeroPowerGen: Story = storyWith({ focus: HERO_BAY_CENTERS.powerGen, tilt: 0.88, zoom: 1.35 });

/** 06: 电力感应塔 / 无线输电塔 / 卫星配电站 / 蓄电器 / 能量枢纽 + 电网连线。 */
export const HeroPowerGrid: Story = storyWith({ focus: HERO_BAY_CENTERS.powerGrid, tilt: 0.90, zoom: 1.60 });

/** 07: 行星物流站 (PLS) / 星际物流站 (ILS) / 储物仓 Mk.I/II / 物流配送器 + 航行无人机。 */
export const HeroLogisticsStations: Story = storyWith({ focus: HERO_BAY_CENTERS.logisticsStations, tilt: 0.90, zoom: 1.35 });

/** 08: 三档传送带 / 高架立交桥 / 分流器 / 集装机 / 喷涂机 / 监测器 + 四档分拣器。 */
export const HeroBeltsSorters: Story = storyWith({ focus: HERO_BAY_CENTERS.beltsSorters, tilt: 0.94, zoom: 1.55, rotate: -0.18 });

/** 09: 原油精炼厂 / 化工厂 / 量子化工厂 / 分馏塔 / 储液罐 / 微型粒子对撞机。 */
export const HeroChemRefinery: Story = storyWith({ focus: HERO_BAY_CENTERS.chemRefinery, tilt: 0.88, zoom: 1.40 });

/** 10: 战场分析基站 / 六类炮塔防线 / 补给站 / 英雄机甲与小队。 */
export const HeroDefenseMecha: Story = storyWith({ focus: HERO_BAY_CENTERS.defenseMecha, tilt: 0.92, zoom: 1.40 });

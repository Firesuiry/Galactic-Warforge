import type { Meta, StoryObj } from '@storybook/react-vite';

import { PlanetMapThree } from '@/features/planet-map/PlanetMapThree';
import { type CameraView, FixtureStage } from '@/stories/fixtures/FixtureStage';
import { buildMegafactoryFixture, MEGAFACTORY_VIEWS } from '@/stories/fixtures/megafactory-fixture';

const { fixture } = buildMegafactoryFixture();

/**
 * Round 2 Group B & C 大规模工业帝国夹具故事（76×76 完整流水线复合体）：
 * - 默认走 `?freeze=1` 用于确定性 BEFORE vs AFTER 静态画质对照（`11`–`16`）；
 * - 附加 `&live=1` 用于实时动态流水线多帧对比（`17`–`20`）与 RTX 2080 Ti 大规模场景帧率/DrawCall 遥测。
 */
const meta = {
  title: 'Planet/MegafactoryFixture',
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

/** 11 / 20: 76×76 巨型工厂全景俯览（矿场 / 8 车道主总线 / 熔炉 / 制造 / 研究塔 / 能源 / 物流全框）。 */
export const MegafactoryPanoramaWide: Story = storyWith(MEGAFACTORY_VIEWS.panoramaWide);

/** 12 / 17: 低倾角顺轴仰视 8 车道主总线 + 6 座高架立交桥 + 两侧冶炼与制造峡谷。 */
export const MegafactoryMainBusLowOblique: Story = storyWith(MEGAFACTORY_VIEWS.mainBusLowOblique);

/** 13 / 18: 西区双侧熔炉冶炼阵中景（35 座熔炉 + 140 台双臂分拣器 + 原矿/金属锭传送流）。 */
export const MegafactoryFoundryMidZoom: Story = storyWith(MEGAFACTORY_VIEWS.foundryMidZoom);

/** 14: 东区制造台阵列衔接东南矩阵研究站塔林中景。 */
export const MegafactoryAssemblerLabsMidZoom: Story = storyWith(MEGAFACTORY_VIEWS.assemblerLabsMidZoom);

/** 19: 风电岭 + 光伏阵 + 高压电塔网 + 发光矩阵研究塔林同框（动态运转验证机位）。 */
export const MegafactoryPowerLabsMotion: Story = storyWith(MEGAFACTORY_VIEWS.powerLabsMotion);

/** 15: 南端 PLS/ILS 物流巨塔 + 储物仓群 + 在飞无人机航廊 + 西南能源天际线。 */
export const MegafactoryLogisticsSkyline: Story = storyWith(MEGAFACTORY_VIEWS.logisticsSkyline);

/** 16: 贴地大远景地平线构图——巨型工业群剪影、大气远景雾、云影与恒星天光。 */
export const MegafactoryHorizonEpic: Story = storyWith(MEGAFACTORY_VIEWS.horizonEpic);

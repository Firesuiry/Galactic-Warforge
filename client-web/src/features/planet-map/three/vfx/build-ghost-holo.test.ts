import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';

import {
  BUILD_GHOST_COLORS,
  BuildGhostHolo,
  getBuildingPortSpec,
  stepRotationSpring,
} from './build-ghost-holo';
import { HoloMaterials } from './construction-holo';

const FACE = 16;
const RADIUS = 100;
const TILE = 0.4;

function createMockModels() {
  const calls: string[] = [];
  const building = vi.fn((type: string, width: number, depth: number, _own: boolean) => {
    calls.push(`${type}:${width.toFixed(2)}x${depth.toFixed(2)}`);
    const group = new THREE.Group();
    group.name = `mock-${type}`;
    // 模拟真实 IndustrialModels：sorter 返回空组（测试兜底 3D 分拣器剪影）。
    if (!/sorter/.test(type)) {
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.8, 0.7, 0.8),
        new THREE.MeshStandardMaterial(),
      );
      mesh.position.y = 0.35;
      group.add(mesh);
      group.scale.set(width, 1, depth);
    }
    return group;
  });
  return { building, calls };
}

describe('BuildGhostHolo（3D 全息建造预览系统）', () => {
  it('端口箭头判定：非方向建筑（风电/电塔/研究站）不显示箭头，物流/生产建筑精准区分输入输出', () => {
    expect(getBuildingPortSpec('wind_turbine')).toEqual({ hasInput: false, hasOutput: false });
    expect(getBuildingPortSpec('solar_panel')).toEqual({ hasInput: false, hasOutput: false });
    expect(getBuildingPortSpec('tesla_tower')).toEqual({ hasInput: false, hasOutput: false });
    expect(getBuildingPortSpec('matrix_lab')).toEqual({ hasInput: false, hasOutput: false });
    expect(getBuildingPortSpec('gauss_turret')).toEqual({ hasInput: false, hasOutput: false });

    expect(getBuildingPortSpec('mining_machine')).toEqual({ hasInput: false, hasOutput: true });
    expect(getBuildingPortSpec('oil_extractor')).toEqual({ hasInput: false, hasOutput: true });

    expect(getBuildingPortSpec('conveyor_belt_mk1')).toEqual({ hasInput: true, hasOutput: true });
    expect(getBuildingPortSpec('sorter_mk1')).toEqual({ hasInput: true, hasOutput: true });
    expect(getBuildingPortSpec('arc_smelter')).toEqual({ hasInput: true, hasOutput: true });
    expect(getBuildingPortSpec('assembling_machine_mk1')).toEqual({ hasInput: true, hasOutput: true });
  });

  it('悬停跨格零重建：同类型建筑跨多格移动只调用一次 models.building()，且非方向建筑零端口箭头', () => {
    const parent = new THREE.Group();
    const models = createMockModels();
    const holo = new HoloMaterials();
    const ghost = new BuildGhostHolo(parent, { radius: RADIUS, scale: () => TILE, models, holo });

    ghost.setSingleGhost({
      buildingType: 'wind_turbine',
      tile: { x: 5, y: 5 },
      footprint: { width: 2, height: 2 },
      rotation: 0,
      valid: true,
      faceSize: FACE,
    });
    expect(models.building).toHaveBeenCalledTimes(1);
    expect(ghost.stats()).toMatchObject({
      singleVisible: true,
      singleHasInputPort: false,
      singleHasOutputPort: false,
      cachedTemplates: 1,
    });

    // 悬停到其他格子并切换 valid/invalid：不重新调 models.building()！
    for (let i = 1; i <= 5; i++) {
      ghost.setSingleGhost({
        buildingType: 'wind_turbine',
        tile: { x: 5 + i, y: 5 },
        footprint: { width: 2, height: 2 },
        rotation: 0,
        valid: i % 2 === 0,
        faceSize: FACE,
      });
    }
    expect(models.building).toHaveBeenCalledTimes(1);

    // 切换到制造台：显示青色输入 + 琥珀输出 3D 箭头。
    ghost.setSingleGhost({
      buildingType: 'assembling_machine_mk1',
      tile: { x: 8, y: 8 },
      footprint: { width: 3, height: 3 },
      rotation: 90,
      valid: true,
      faceSize: FACE,
    });
    expect(ghost.stats()).toMatchObject({
      singleVisible: true,
      singleHasInputPort: true,
      singleHasOutputPort: true,
      cachedTemplates: 2,
    });

    // 切换到分拣器（models.building 返回空组）：自动兜底 3D 门型剪影而非空白。
    ghost.setSingleGhost({
      buildingType: 'sorter_mk1',
      tile: { x: 9, y: 8 },
      footprint: { width: 1, height: 1 },
      rotation: 180,
      valid: true,
      faceSize: FACE,
    });
    let meshCount = 0;
    ghost.group.traverse((obj) => { if (obj instanceof THREE.Mesh) meshCount += 1; });
    expect(meshCount).toBeGreaterThan(2);

    ghost.dispose();
    holo.dispose();
    expect(parent.children).toHaveLength(0);
  });

  it('弹簧 90° 旋转平滑收拢且走最短路径，freeze 模式立即对齐目标角度', () => {
    // 270° -> 0° 必须走 +90° 最短弧，而非反向转 270°。
    const start = -(270 * Math.PI) / 180;
    const target = 0;
    const step1 = stepRotationSpring(start, target, 0, 0.016, false);
    // 初始旋转角应朝 -360° (= 0) 方向推进，即 diff = -PI/2 或等价弧度。
    expect(Math.abs(Math.atan2(Math.sin(target - step1.angle), Math.cos(target - step1.angle)))).toBeLessThan(Math.PI / 2);

    // 冻结模式立即到位。
    const snapped = stepRotationSpring(start, target, 4, 0.016, true);
    expect(snapped.angle).toBe(target);
    expect(snapped.velocity).toBe(0);
    expect(snapped.settled).toBe(true);

    const parent = new THREE.Group();
    const models = createMockModels();
    const ghost = new BuildGhostHolo(parent, { radius: RADIUS, scale: () => TILE, models, frozen: false });
    ghost.setSingleGhost({
      buildingType: 'arc_smelter',
      tile: { x: 4, y: 4 },
      footprint: { width: 2, height: 2 },
      rotation: 0,
      valid: true,
      faceSize: FACE,
    });
    expect(ghost.currentSingleYaw).toBeCloseTo(0, 5);

    ghost.setSingleGhost({
      buildingType: 'arc_smelter',
      tile: { x: 4, y: 4 },
      footprint: { width: 2, height: 2 },
      rotation: 90,
      valid: true,
      faceSize: FACE,
    });
    // 1 帧后处于中间角，而非瞬跳。
    ghost.update(0.016, 0.016, false);
    expect(ghost.currentSingleYaw).toBeLessThan(0);
    expect(ghost.currentSingleYaw).toBeGreaterThan(-Math.PI / 2);

    // 推进 ~250ms 后基本到位。
    for (let i = 0; i < 18; i++) ghost.update(0.016, 0.016 * (i + 2), false);
    expect(ghost.currentSingleYaw).toBeCloseTo(-Math.PI / 2, 2);

    // 冻结模式下立刻对齐 180°。
    ghost.setSingleGhost({
      buildingType: 'arc_smelter',
      tile: { x: 4, y: 4 },
      footprint: { width: 2, height: 2 },
      rotation: 180,
      valid: true,
      faceSize: FACE,
    });
    ghost.update(0.016, 1.35, true);
    expect(ghost.currentSingleYaw).toBeCloseTo(-Math.PI, 5);

    ghost.dispose();
  });

  it('矿脉覆盖高亮、候选电网垂链弧、多格逐格变色路径、分拣器拖连弧与拆除线框全部正确工作并干净释放', () => {
    const parent = new THREE.Group();
    const models = createMockModels();
    const ghost = new BuildGhostHolo(parent, { radius: RADIUS, scale: () => TILE, models });

    // 1. 矿脉覆盖高亮
    ghost.setMiningVeins([{ x: 4, y: 4 }, { x: 5, y: 4 }, { x: 4, y: 5 }], FACE, true);
    expect(ghost.stats().veinCount).toBe(3);

    // 2. 候选电网预连线
    ghost.setPowerLinkCandidates(
      { tile: { x: 6, y: 6 }, buildingType: 'tesla_tower', valid: true },
      [
        { tile: { x: 10, y: 6 }, buildingType: 'tesla_tower' },
        { tile: { x: 6, y: 11 }, buildingType: 'wireless_power_tower' },
      ],
      FACE,
    );
    expect(ghost.stats().powerArcCount).toBe(2);

    // 3. 多格传送带/链式建造路径（含合法与非法混排）
    ghost.setPathPreview([
      { buildingType: 'conveyor_belt_mk1', tile: { x: 2, y: 2 }, direction: 'east', elevation: 0, valid: true },
      { buildingType: 'conveyor_belt_mk1', tile: { x: 3, y: 2 }, direction: 'east', elevation: 1, valid: true },
      { buildingType: 'conveyor_belt_mk1', tile: { x: 4, y: 2 }, direction: 'east', elevation: 1, valid: false },
    ], FACE);
    expect(ghost.stats().pathCount).toBe(3);
    // 验证非法格与合法格使用不同的全息材质实例（翠青 vs 绯红）。
    const pathGroup = ghost.group.getObjectByName('build-ghost-path')!;
    const pathMeshes: THREE.Mesh[] = [];
    pathGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh && obj.material instanceof THREE.ShaderMaterial) {
        pathMeshes.push(obj);
      }
    });
    expect(pathMeshes).toHaveLength(3);
    expect(pathMeshes[0].material).toBe(pathMeshes[1].material);
    expect(pathMeshes[2].material).not.toBe(pathMeshes[0].material);

    // 4. 分拣器一拖连接弧
    ghost.setSorterDragArc({ from: { x: 2, y: 5 }, to: { x: 4, y: 5 }, valid: true, span: 2 }, FACE);
    expect(ghost.stats().sorterArcActive).toBe(true);

    // 5. 拆除模式绯红线框包围盒
    ghost.setDemolishHighlights([
      { id: 'b-1', tile: { x: 7, y: 7 }, footprint: { width: 3, height: 3 }, buildingType: 'assembling_machine_mk1' },
      { id: 'b-2', tile: { x: 11, y: 7 }, footprint: { width: 2, height: 2 }, buildingType: 'wind_turbine' },
    ], FACE);
    expect(ghost.stats().demolishCount).toBe(2);

    // 推进实时与冻结更新均不抛错。
    ghost.update(0.016, 0.5, false);
    ghost.update(0.016, 1.35, true);

    expect(BUILD_GHOST_COLORS.validBody).toBeTruthy();
    ghost.clear();
    expect(ghost.stats()).toMatchObject({
      singleVisible: false,
      veinCount: 0,
      powerArcCount: 0,
      pathCount: 0,
      sorterArcActive: false,
      demolishCount: 0,
    });

    ghost.dispose();
    expect(parent.children).toHaveLength(0);
  });
});

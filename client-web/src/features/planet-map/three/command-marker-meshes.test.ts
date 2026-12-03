import { describe, expect, it } from 'vitest';
import * as THREE from 'three';

import {
  CommandMarkerMeshes,
  OrderPathOverlay,
  commandMarkerScaleFactor,
  geodesicArcPoints,
} from './command-marker-meshes';

describe('3D 命令落点标记', () => {
  it('spawn 贴地显示，约 1 秒后移除；视图进池复用', () => {
    const parent = new THREE.Group();
    const markers = new CommandMarkerMeshes(parent, () => new THREE.Vector3(0, 0, 1), 100, () => 1);
    markers.spawn({ kind: 'move', position: { x: 1, y: 1 } });
    markers.spawn({ kind: 'attack', position: { x: 2, y: 2 } });
    expect(parent.children).toHaveLength(2);
    const first = parent.children[0];
    expect(first.position.z).toBeGreaterThan(100);
    markers.update(600);
    expect(markers.activeCount).toBe(2);
    markers.update(600);
    expect(markers.activeCount).toBe(0);
    expect(parent.children).toHaveLength(0);
    markers.spawn({ kind: 'move', position: { x: 5, y: 5 } });
    expect(parent.children[0]).toBe(first);
    markers.dispose();
    expect(parent.children).toHaveLength(0);
  });

  it('同一格再次下令替换旧标记', () => {
    const parent = new THREE.Group();
    const markers = new CommandMarkerMeshes(parent, () => new THREE.Vector3(1, 0, 0), 100, () => 1);
    markers.spawn({ kind: 'move', position: { x: 1, y: 1 } });
    markers.spawn({ kind: 'attack', position: { x: 1, y: 1 } });
    expect(markers.activeCount).toBe(1);
    expect(parent.children).toHaveLength(1);
    markers.dispose();
  });

  it('支持 patrol / attack_move 标记与高度自适应缩放（地面与轨道均清晰可读）', () => {
    const parent = new THREE.Group();
    const markers = new CommandMarkerMeshes(parent, () => new THREE.Vector3(0, 0, 1), 100, () => 0.4);
    markers.spawn({ kind: 'patrol', position: { x: 3, y: 3 } });
    markers.spawn({ kind: 'attack_move', position: { x: 4, y: 4 } });
    expect(markers.activeCount).toBe(2);

    const groundScale = commandMarkerScaleFactor(4, 0.4);
    const orbitScale = commandMarkerScaleFactor(80, 0.4);
    expect(orbitScale).toBeGreaterThan(groundScale);

    markers.setCameraAltitude(80);
    expect(parent.children[0].scale.x).toBeCloseTo(0.4 * orbitScale, 5);
    markers.dispose();
  });

  it('测地线命令路径 + 悬停虚线预览 + 下令瞬态光束（含 freeze 确定性）', () => {
    const parent = new THREE.Group();
    const normalOf = (tile: { x: number; y: number }) =>
      new THREE.Vector3(tile.x * 0.02, tile.y * 0.02, 1).normalize();

    const arc = geodesicArcPoints(normalOf({ x: 0, y: 0 }), normalOf({ x: 8, y: 0 }), 100, 0.4);
    expect(arc.points.length).toBeGreaterThanOrEqual(11);
    expect(arc.spanTiles).toBeGreaterThan(2);
    // 中点离地高于端点（拱形避让建筑/带子）。
    const midR = arc.points[Math.floor(arc.points.length / 2)].length();
    const endR = arc.points[0].length();
    expect(midR).toBeGreaterThan(endR);

    const overlay = new OrderPathOverlay(parent, normalOf, 100, () => 0.4);
    overlay.setOrderPaths([
      { id: 'u-1', from: { x: 0, y: 0 }, to: { x: 6, y: 2 }, kind: 'move' },
      { id: 'u-2', from: { x: 1, y: 0 }, to: { x: 8, y: 3 }, kind: 'attack' },
    ]);
    overlay.setPreviewPath({
      origins: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
      target: { x: 10, y: 4 },
      kind: 'patrol',
    });
    expect(overlay.stats()).toEqual({ orderPaths: 2, previewPaths: 2, transientPaths: 0 });

    // 冻结时 uTime 锁定为 0 且不生成瞬态衰减线。
    overlay.spawnTransientTethers([{ x: 0, y: 0 }], { x: 6, y: 2 }, 'move', { frozen: true });
    expect(overlay.stats().transientPaths).toBe(0);
    overlay.update(500, true);

    // 实时下令生成瞬态光束，超时自动回收。
    overlay.spawnTransientTethers([{ x: 0, y: 0 }], { x: 6, y: 2 }, 'move', { durationMs: 500, frozen: false });
    expect(overlay.stats().transientPaths).toBe(1);
    overlay.update(300, false);
    expect(overlay.stats().transientPaths).toBe(1);
    overlay.update(300, false);
    expect(overlay.stats().transientPaths).toBe(0);

    overlay.dispose();
    expect(parent.children).toHaveLength(0);
  });

  it('CommandMarkerMeshes.spawnOrderFeedback 同步生成落点与瞬态光束，并按需挂载路径组', () => {
    const parent = new THREE.Group();
    const normalOf = (tile: { x: number; y: number }) =>
      new THREE.Vector3(tile.x * 0.02, tile.y * 0.02, 1).normalize();
    const markers = new CommandMarkerMeshes(parent, normalOf, 100, () => 0.4);

    markers.spawnOrderFeedback({
      kind: 'move',
      origins: [{ x: 0, y: 0 }],
      target: { x: 5, y: 0 },
    });
    expect(markers.activeCount).toBe(1);
    expect(markers.pathStats().transientPaths).toBe(1);

    markers.update(1500, false);
    expect(markers.activeCount).toBe(0);
    expect(markers.pathStats().transientPaths).toBe(0);
    expect(parent.children).toHaveLength(0);
    markers.dispose();
  });
});

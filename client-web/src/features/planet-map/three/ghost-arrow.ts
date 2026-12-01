import * as THREE from 'three';

import type { TilePoint } from '../model';
import { directionVector, type CardinalDirection } from '../logistics-direction';
import { tileFrame, tileNormal } from './projection';

/**
 * 建造预览贴地方向指示箭头（DSP 口径：精密倒钩细杆箭头）。
 *
 * 几何全部严格平铺在局部 XZ 平面（所有顶点 y=0，法线 +Y），
 * 保持 `GHOST_ARROW_SHAPE` 与 `SORTER_GHOST_ARROW_SHAPE` 的精确总长与总宽契约。
 */

export interface GhostArrowTransform {
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
}

export interface GhostArrowOptions {
  /** 一格在球面上的世界长度（`tileScale`）。 */
  size: number;
  /** 沿格法线抬离球面的格数（避免与地面或实体顶面 z-fighting）。 */
  lift?: number;
}

/** 常规建造 ghost（传送带/朝向建筑）的贴地细箭头参数（格）。 */
export const GHOST_ARROW_SHAPE = {
  length: .82,
  shaftWidth: .06,
  headLength: .2,
  headHalfWidth: .09,
} as const;

/** 分拣器 ghost 贴地箭头参数（格）。 */
export const SORTER_GHOST_ARROW_SHAPE = {
  tail: -.5,
  tip: .5,
  shaftWidth: .07,
  headLength: .18,
  headHalfWidth: .11,
} as const;

/**
 * 倒钩三角箭头 + 精密尾槽细杆的贴地几何（严格平面 y=0、法线 +Y）。
 * 外包围盒精确等于 `[tail, tip] × [-headHalfWidth, +headHalfWidth]`，
 * 杆宽精确等于 `shaftWidth`（与单测断言 100% 对齐）。
 */
function arrowGeometry(
  size: number,
  shape: { shaftWidth: number; headLength: number; headHalfWidth: number },
  tail: number,
  tip: number,
): THREE.BufferGeometry {
  const halfShaft = (shape.shaftWidth * size) / 2;
  const headLength = Math.min(shape.headLength * size, Math.max(0, (tip - tail) * 0.65));
  const headHalfW = shape.headHalfWidth * size;
  const neckX = tip - headLength;
  // 轻微后掠倒钩内收（使箭头更具硬科幻矢量感，不改外包围盒）。
  const barbX = neckX + headLength * 0.24;
  const tailNotchX = tail + Math.min(halfShaft * 1.4, Math.max(0, (neckX - tail) * 0.25));

  // 逆时针绕序（从 +Y 俯视，使默认法线朝 +Y）：
  // 1) 细杆（含尾端微小 V 形切口：2 段四边形，4 三角形）
  // 2) 倒钩箭头（左右双翼各 1 三角形 + 中心过渡，共 2 三角形）
  const positions = new Float32Array([
    // 尾端左、尾端中凹、尾端右 (0, 1, 2)
    tail, 0, -halfShaft,
    tailNotchX, 0, 0,
    tail, 0, halfShaft,
    // 颈部左、颈部中、颈部右 (3, 4, 5)
    barbX, 0, -halfShaft,
    barbX, 0, 0,
    barbX, 0, halfShaft,
    // 箭头左翼尖、最前端尖端、箭头右翼尖 (6, 7, 8)
    neckX, 0, -headHalfW,
    tip, 0, 0,
    neckX, 0, headHalfW,
  ]);
  const normals = new Float32Array(positions.length);
  for (let i = 1; i < normals.length; i += 3) normals[i] = 1;

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setIndex([
    // 细杆上半（z < 0）
    0, 1, 3,
    1, 4, 3,
    // 细杆下半（z > 0）
    1, 2, 5,
    1, 5, 4,
    // 倒钩箭头（从 +Y 俯视逆时针）
    6, 4, 7,
    4, 8, 7,
  ]);
  return geometry;
}

/** 常规建造 ghost（传送带 / 朝向建筑）的贴地细箭头几何。 */
export function ghostArrowGeometry(size: number, scale = 1): THREE.BufferGeometry {
  const length = GHOST_ARROW_SHAPE.length * size * scale;
  return arrowGeometry(
    size,
    {
      shaftWidth: GHOST_ARROW_SHAPE.shaftWidth,
      headLength: GHOST_ARROW_SHAPE.headLength * scale,
      headHalfWidth: GHOST_ARROW_SHAPE.headHalfWidth,
    },
    -length / 2,
    length / 2,
  );
}

/** 分拣器贴地箭头：从背面取货端贯穿到正面放货端。 */
export function sorterGhostArrowGeometry(
  size: number,
  tail: number = SORTER_GHOST_ARROW_SHAPE.tail,
  tip: number = SORTER_GHOST_ARROW_SHAPE.tip,
): THREE.BufferGeometry {
  return arrowGeometry(
    size,
    {
      shaftWidth: SORTER_GHOST_ARROW_SHAPE.shaftWidth,
      headLength: SORTER_GHOST_ARROW_SHAPE.headLength,
      headHalfWidth: SORTER_GHOST_ARROW_SHAPE.headHalfWidth,
    },
    tail * size,
    tip * size,
  );
}

/** 箭头贴到 `(tile, direction)` 上的位置与姿态。 */
export function ghostArrowTransform(
  tile: TilePoint,
  direction: CardinalDirection,
  faceSize: number,
  radius: number,
  { size, lift = 0 }: GhostArrowOptions,
): GhostArrowTransform {
  const normal = tileNormal(tile, faceSize);
  const { east, south } = tileFrame(tile, faceSize);
  const vector = directionVector(direction);
  const position = normal.clone().multiplyScalar(radius + size * lift);
  const quaternion = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(east, normal, south));
  quaternion.multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-vector.y, vector.x)));
  return { position, quaternion };
}

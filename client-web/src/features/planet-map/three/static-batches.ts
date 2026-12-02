import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { STOPPED_GLOW } from './industrial-models';

export interface StaticBatchTile { x: number; y: number }
export interface StaticBatchEntry {
  root: THREE.Group;
  /** Existing presentation layer; batch visibility inherits this group's visibility. */
  layer: THREE.Object3D;
  tile: StaticBatchTile;
}
interface Snapshot {
  root: THREE.Group;
  layer: THREE.Object3D;
  tile: StaticBatchTile;
  matrix: THREE.Matrix4;
  visible: boolean;
  /** 上次同步时该建筑是否停机（发光件批要按它拆批）。 */
  dim: boolean;
}
interface Batch {
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
  materialKey: string;
  layer: THREE.Object3D;
  castShadow: boolean;
  receiveShadow: boolean;
  renderOrder: number;
  layersMask: number;
  /** 停机发光件批：实例色 = 0.3 灰（材质把实例色乘进自发光）。 */
  dim?: boolean;
  parts: { matrix: THREE.Matrix4; tile: StaticBatchTile }[];
}
interface FaceRange {
  endFace: number;
  tile: StaticBatchTile;
}

/**
 * 同材质多几何静态归并阈值：
 * - 重复率高的建筑（如 50 座风电、30 座电塔、大批量熔炉）直接走零拷贝 `InstancedMesh`；
 * - 巨型工厂/英雄画廊里存在几十种各 1–16 栋的不同建筑及矿脉变体，若按 `(geometry, material)` 逐个拆批会产生 300+ 个
 *   `InstancedMesh(count=1..6)` 绘制调用；将共享同一材质且总面数可控的多几何小批归并为一个静态 `InstancedMesh(count=1)`，
 *   可把巨型工厂静态批数从 366 压低到 ~60–90，同时保留完整的 `faceIndex → tile` 精准拾取与零源资源释放语义。
 */
const MERGE_MAX_PARTS = 64;
const MERGE_MAX_BATCH_TRIS = 24_000;
const MERGE_MAX_CHUNK_TRIS = 60_000;

function triangleCount(geometry: THREE.BufferGeometry): number {
  const position = geometry.getAttribute('position');
  if (!position) return 0;
  return (geometry.index ? geometry.index.count : position.count) / 3;
}

function canConsolidateGeometry(geometry: THREE.BufferGeometry): boolean {
  const pos = geometry.getAttribute('position');
  const norm = geometry.getAttribute('normal');
  return Boolean(pos && norm && pos.count > 0 && !geometry.morphAttributes.position);
}

/** 烘焙为非交错 Float32 非索引几何（仅 position / normal / uv），确保不同源几何可安全合并。 */
function bakeNonIndexed(geometry: THREE.BufferGeometry, matrix: THREE.Matrix4): THREE.BufferGeometry {
  const source = geometry.index ? geometry.toNonIndexed() : geometry.clone();
  for (const name of Object.keys(source.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'uv') source.deleteAttribute(name);
  }
  const count = source.getAttribute('position').count;
  for (const name of ['position', 'normal', 'uv'] as const) {
    const attr = source.getAttribute(name);
    if (!attr) {
      if (name === 'uv') source.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
      continue;
    }
    if (!(attr.array instanceof Float32Array) || (attr as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute || attr.normalized) {
      const itemSize = attr.itemSize;
      const array = new Float32Array(attr.count * itemSize);
      for (let i = 0; i < attr.count; i++) {
        for (let k = 0; k < itemSize; k++) array[i * itemSize + k] = attr.getComponent(i, k);
      }
      source.setAttribute(name, new THREE.BufferAttribute(array, itemSize, false));
    }
  }
  source.applyMatrix4(matrix);
  return source;
}

/** Instances immutable model parts across all buildings/resources in a layer.
 * Sources retain their geometry for inspection; only static mesh visibility changes.
 * Animation subtrees marked industrialRotation remain independent scene objects.
 * Source geometry and materials belong to IndustrialModels and are never disposed here;
 * only StaticBatches' own co-material merged buffers are released on refresh/dispose.
 */
export class StaticBatches {
  private snapshots: Snapshot[] = [];
  private readonly sourceVisibility = new Map<THREE.Mesh, boolean>();
  private readonly instances = new Map<THREE.InstancedMesh, StaticBatchTile[]>();
  private readonly mergedRanges = new Map<THREE.InstancedMesh, FaceRange[]>();
  private readonly ownedMergedGeometries = new Set<THREE.BufferGeometry>();
  private counters = { sourceMeshes: 0, batches: 0, instances: 0 };

  get stats() { return { ...this.counters }; }

  /** Returns true only when static structure/placement changed and buffers were rebuilt.
   * World/camera rotation and parent-layer visibility never rewrite instance matrices.
   * Rigid children below each root are immutable; replace the root when its model changes.
   *
   * `stopped(root)` 标记停机建筑（M5）：它的发光件批用实例色 0.3 灰，逐栋调暗，
   * 不改共享材质（材质里 `totalEmissiveRadiance *= vColor.rgb`）。同一材质按停机与否分成两批。
   */
  refresh(entries: readonly StaticBatchEntry[], stopped?: (root: THREE.Object3D) => boolean): boolean {
    let same = entries.length === this.snapshots.length;
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index], previous = this.snapshots[index];
      entry.root.updateMatrix();
      if (!previous || previous.root !== entry.root || previous.layer !== entry.layer
        || previous.tile.x !== entry.tile.x || previous.tile.y !== entry.tile.y
        || previous.visible !== entry.root.visible || !previous.matrix.equals(entry.root.matrix)
        || previous.dim !== Boolean(stopped?.(entry.root))) same = false;
    }
    if (same) return false;
    this.releaseInstances();
    this.snapshots = entries.map(entry => ({
      root: entry.root, layer: entry.layer, tile: { ...entry.tile }, matrix: entry.root.matrix.clone(),
      visible: entry.root.visible, dim: Boolean(stopped?.(entry.root)),
    }));
    const groups = new Map<string, Batch>();
    const inverseLayers = new Map<THREE.Object3D, THREE.Matrix4>();
    for (const entry of entries) {
      if (!entry.root.visible) continue;
      let inverse = inverseLayers.get(entry.layer);
      if (!inverse) {
        entry.layer.updateWorldMatrix(true, false);
        inverse = entry.layer.matrixWorld.clone().invert(); inverseLayers.set(entry.layer, inverse);
      }
      entry.root.updateWorldMatrix(true, true);
      const visit = (object: THREE.Object3D) => {
        if (!object.visible || object.userData.industrialRotation) return;
        if (object instanceof THREE.Mesh && !(object instanceof THREE.InstancedMesh) && !(object instanceof THREE.SkinnedMesh)) {
          const materials = Array.isArray(object.material) ? object.material : [object.material];
          const glow = materials.some(material => material.userData.glowFinish);
          const dim = glow && Boolean(stopped?.(entry.root));
          const materialKey = [
            entry.layer.uuid, ...materials.map(material => material.uuid),
            object.castShadow, object.receiveShadow, object.renderOrder, object.layers.mask, dim,
          ].join(':');
          const key = `${object.geometry.uuid}:${materialKey}`;
          let batch = groups.get(key);
          if (!batch) {
            batch = {
              geometry: object.geometry, material: object.material, materialKey, layer: entry.layer,
              castShadow: object.castShadow, receiveShadow: object.receiveShadow,
              renderOrder: object.renderOrder, layersMask: object.layers.mask, parts: [], dim,
            };
            groups.set(key, batch);
          }
          batch.parts.push({ matrix: new THREE.Matrix4().multiplyMatrices(inverse!, object.matrixWorld), tile: { ...entry.tile } });
          this.sourceVisibility.set(object, object.visible);
          object.visible = false;
        }
        for (const child of object.children) visit(child);
      };
      visit(entry.root);
    }

    // 按同材质桶分组：将多个不同几何的小批合并为一个静态 InstancedMesh(count=1)，大幅削减巨型工厂 draw call。
    const byMaterial = new Map<string, Batch[]>();
    for (const batch of groups.values()) {
      let bucket = byMaterial.get(batch.materialKey);
      if (!bucket) { bucket = []; byMaterial.set(batch.materialKey, bucket); }
      bucket.push(batch);
    }

    const dimColor = new THREE.Color(STOPPED_GLOW, STOPPED_GLOW, STOPPED_GLOW);
    let totalInstances = 0;

    const emitInstanced = (batch: Batch) => {
      const mesh = new THREE.InstancedMesh(batch.geometry, batch.material, batch.parts.length);
      mesh.name = 'industrial-static-batch';
      mesh.castShadow = batch.castShadow; mesh.receiveShadow = batch.receiveShadow;
      mesh.renderOrder = batch.renderOrder; mesh.layers.mask = batch.layersMask;
      mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      const tiles: StaticBatchTile[] = [];
      batch.parts.forEach((part, index) => {
        mesh.setMatrixAt(index, part.matrix); tiles.push(part.tile);
        if (batch.dim) mesh.setColorAt(index, dimColor);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingBox(); mesh.computeBoundingSphere();
      batch.layer.add(mesh);
      this.instances.set(mesh, tiles);
      totalInstances += tiles.length;
    };

    const emitConsolidated = (batches: Batch[]) => {
      const sample = batches[0];
      const baked: THREE.BufferGeometry[] = [];
      const ranges: FaceRange[] = [];
      let faceCursor = 0;
      let partCount = 0;

      const flush = () => {
        if (!baked.length) return;
        const merged = mergeGeometries(baked, false);
        for (const item of baked) item.dispose();
        baked.length = 0;
        if (!merged) { ranges.length = 0; faceCursor = 0; partCount = 0; return; }
        this.ownedMergedGeometries.add(merged);
        const mesh = new THREE.InstancedMesh(merged, sample.material, 1);
        mesh.name = 'industrial-static-batch';
        mesh.castShadow = sample.castShadow; mesh.receiveShadow = sample.receiveShadow;
        mesh.renderOrder = sample.renderOrder; mesh.layers.mask = sample.layersMask;
        mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
        mesh.setMatrixAt(0, new THREE.Matrix4());
        if (sample.dim) mesh.setColorAt(0, dimColor);
        mesh.instanceMatrix.needsUpdate = true;
        if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
        mesh.computeBoundingBox(); mesh.computeBoundingSphere();
        sample.layer.add(mesh);
        this.mergedRanges.set(mesh, ranges.slice());
        totalInstances += partCount;
        ranges.length = 0;
        faceCursor = 0;
        partCount = 0;
      };

      for (const batch of batches) {
        const tris = triangleCount(batch.geometry);
        for (const part of batch.parts) {
          if (baked.length > 0 && faceCursor + tris > MERGE_MAX_CHUNK_TRIS) flush();
          const geo = bakeNonIndexed(batch.geometry, part.matrix);
          const partTris = triangleCount(geo);
          baked.push(geo);
          faceCursor += partTris;
          ranges.push({ endFace: faceCursor, tile: part.tile });
          partCount++;
        }
      }
      flush();
    };

    for (const bucket of byMaterial.values()) {
      const mergeable: Batch[] = [];
      const direct: Batch[] = [];
      for (const batch of bucket) {
        const tris = triangleCount(batch.geometry);
        const eligible = !Array.isArray(batch.material)
          && batch.parts.length <= MERGE_MAX_PARTS
          && tris > 0
          && tris * batch.parts.length <= MERGE_MAX_BATCH_TRIS
          && canConsolidateGeometry(batch.geometry);
        if (eligible) mergeable.push(batch);
        else direct.push(batch);
      }
      // 只有当同材质桶下存在 >= 2 种不同几何可合并时才做归并；单一几何始终保持纯实例化。
      if (mergeable.length >= 2) emitConsolidated(mergeable);
      else for (const batch of mergeable) direct.push(batch);
      for (const batch of direct) emitInstanced(batch);
    }

    this.counters = {
      sourceMeshes: this.sourceVisibility.size,
      batches: this.instances.size + this.mergedRanges.size,
      instances: totalInstances,
    };
    return true;
  }

  /** Call after the scene's usual parent-visibility check, before walking tile metadata. */
  resolveHit(hit: THREE.Intersection): StaticBatchTile | null {
    if (!(hit.object instanceof THREE.InstancedMesh)) return null;
    const ranges = this.mergedRanges.get(hit.object);
    if (ranges) {
      const faceIndex = hit.faceIndex;
      if (faceIndex == null || faceIndex < 0 || !ranges.length) return null;
      let lo = 0, hi = ranges.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ranges[mid].endFace > faceIndex) hi = mid;
        else lo = mid + 1;
      }
      const match = ranges[lo];
      return match && faceIndex < match.endFace ? { ...match.tile } : null;
    }
    if (hit.instanceId === undefined) return null;
    const tile = this.instances.get(hit.object)?.[hit.instanceId];
    return tile ? { ...tile } : null;
  }

  private releaseInstances() {
    for (const mesh of this.instances.keys()) {
      mesh.dispose(); mesh.removeFromParent();
    }
    this.instances.clear();
    for (const mesh of this.mergedRanges.keys()) {
      mesh.dispose(); mesh.removeFromParent();
    }
    this.mergedRanges.clear();
    for (const geometry of this.ownedMergedGeometries) {
      geometry.dispose();
    }
    this.ownedMergedGeometries.clear();
    for (const [mesh, visible] of this.sourceVisibility) mesh.visible = visible;
    this.sourceVisibility.clear();
  }

  dispose() {
    this.releaseInstances(); this.snapshots = [];
    this.counters = { sourceMeshes: 0, batches: 0, instances: 0 };
  }
}

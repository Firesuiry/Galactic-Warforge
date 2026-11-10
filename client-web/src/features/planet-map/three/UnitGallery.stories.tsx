import { useEffect, useRef } from 'react';
import * as THREE from 'three';

import type { Meta, StoryObj } from '@storybook/react-vite';

import type { UnitFaction } from '../rts-commands';
import { instantiateUnit, preloadIndustrialGltf } from './industrial-gltf';
import { IndustrialModels } from './industrial-models';

/**
 * 单位模型画廊：把 `instantiateUnit` 的结果成排摆出来，
 * 调涂装/尺寸/附挂件时不用起整个星球场景（秒级迭代）。
 *
 * 每格 = 1 地块宽；左侧标签是单位类型，四列 = 四个阵营。
 */
function UnitGalleryCanvas({ types }: { types: string[] }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = host.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(el.clientWidth, el.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.shadowMap.enabled = true;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.1;
    el.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x1a2230);
    const camera = new THREE.PerspectiveCamera(40, el.clientWidth / el.clientHeight, 0.1, 200);

    scene.add(new THREE.HemisphereLight(0x9cc7ff, 0x3a3228, 1.4));
    const sun = new THREE.DirectionalLight(0xffe2bd, 2.6);
    sun.position.set(4, 8, 6);
    sun.castShadow = true;
    scene.add(sun);
    const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), new THREE.MeshStandardMaterial({ color: 0x35483a, roughness: 0.95 }));
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);
    const grid = new THREE.GridHelper(60, 60, 0x557799, 0x2c3e55);
    (grid.material as THREE.Material).opacity = 0.3;
    (grid.material as THREE.Material).transparent = true;
    grid.position.y = 0.001;
    scene.add(grid);

    const factions: UnitFaction[] = ['own', 'enemy', 'fog_neutral', 'fog_hostile'];
    const industrial = new IndustrialModels();
    let cancelled = false;
    void preloadIndustrialGltf().then(() => {
      if (cancelled) return;
      const cols = factions.length;
      types.forEach((type, row) => {
        factions.forEach((faction, col) => {
          const unit = industrial.unit(type, faction);
          // 与场景同口径：单位按 .72 缩放（1 格 ≈ 1 world unit）。
          unit.scale.multiplyScalar(0.72);
          unit.position.set((col - (cols - 1) / 2) * 1.6, 0, (row - (types.length - 1) / 2) * 1.6);
          scene.add(unit);
        });
      });
    });

    const rows = types.length;
    camera.position.set(3.6, 4.6, 4.4 + rows * 0.4);
    camera.lookAt(0, 0.2, 0);
    let raf = 0;
    const loop = () => { renderer.render(scene, camera); raf = requestAnimationFrame(loop); };
    loop();
    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      renderer.dispose();
      el.removeChild(renderer.domElement);
    };
  }, [types]);

  return <div ref={host} style={{ width: '100%', height: '92vh' }} />;
}

const meta = {
  title: 'Planet/UnitGallery',
  render: (args: { types: string[] }) => <UnitGalleryCanvas types={args.types} />,
  args: { types: ['soldier'] },
  parameters: { layout: 'fullscreen' },
} satisfies Meta<{ types: string[] }>;

export default meta;
type Story = StoryObj<typeof meta>;

/** 人形单位对比：士兵/工兵/侦察兵/机甲/执行者。 */
export const Infantry: Story = { args: { types: ['soldier', 'worker', 'scout', 'mecha', 'executor', 'dark_fog'] } };

/** 载具与飞行器。 */
export const Vehicles: Story = { args: { types: ['artillery', 'missile_vehicle', 'repair_vehicle', 'supply_truck', 'attack_drone', 'transport_robot', 'logistics_bot'] } };

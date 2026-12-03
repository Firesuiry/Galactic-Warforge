import { describe, expect, it, vi } from 'vitest';

import {
  BUILD_COMBO_SEMITONES,
  BuildComboAudio,
  DEFAULT_COMBO_DECAY_MS,
  DEFAULT_HOVER_THROTTLE_MS,
  HEAVY_FOOTPRINT_TILES,
  buildComboAudio,
  footprintTileCount,
  type BuildComboAudioSink,
} from '@/features/audio/build-sfx';

function createSink() {
  const sink: BuildComboAudioSink & {
    beltDragTick: ReturnType<typeof vi.fn>;
    buildPlace: ReturnType<typeof vi.fn>;
    buildHeavyPlace: ReturnType<typeof vi.fn>;
    dismantleTick: ReturnType<typeof vi.fn>;
    buildHoverTick: ReturnType<typeof vi.fn>;
  } = {
    beltDragTick: vi.fn(),
    buildPlace: vi.fn(),
    buildHeavyPlace: vi.fn(),
    dismantleTick: vi.fn(),
    buildHoverTick: vi.fn(),
  };
  return sink;
}

describe('BuildComboAudio — DSP 五声音阶连击音效引擎', () => {
  it('playBeltStep 沿五声音阶 [0,2,4,7,9,12,14,16,19] 爬升并在顶部钳位', () => {
    let clock = 1000;
    const sink = createSink();
    const combo = new BuildComboAudio({
      now: () => clock,
      isMuted: () => false,
      isUnlocked: () => true,
      sink,
    });

    const played: Array<number | null> = [];
    for (let i = 0; i < 11; i += 1) {
      clock += 80;
      played.push(combo.playBeltStep());
    }

    expect(played).toEqual([0, 2, 4, 7, 9, 12, 14, 16, 19, 19, 19]);
    expect(sink.beltDragTick).toHaveBeenCalledTimes(11);
    expect(sink.beltDragTick).toHaveBeenNthCalledWith(1, 0, { semitones: 0 });
    expect(sink.beltDragTick).toHaveBeenNthCalledWith(5, 4, { semitones: 9 });
    expect(sink.beltDragTick).toHaveBeenNthCalledWith(9, 8, { semitones: 19 });
    expect(sink.beltDragTick).toHaveBeenNthCalledWith(11, 10, { semitones: 19 });
    expect(combo.getComboStep()).toBe(11);
  });

  it('超过 1200ms 衰减窗口后连击自动回落到 0；resetCombo 立即归零', () => {
    let clock = 0;
    const sink = createSink();
    const combo = new BuildComboAudio({
      decayMs: DEFAULT_COMBO_DECAY_MS,
      now: () => clock,
      isMuted: () => false,
      isUnlocked: () => true,
      sink,
    });

    expect(combo.playBeltStep()).toBe(0);
    clock += 500;
    expect(combo.playBeltStep()).toBe(2);
    clock += 1200; // 刚好等于 decayMs 仍算延续
    expect(combo.playBeltStep()).toBe(4);
    clock += 1201; // 超过 decayMs 自动重置
    expect(combo.playBeltStep()).toBe(0);

    clock += 100;
    expect(combo.playBeltStep()).toBe(2);
    combo.resetCombo();
    expect(combo.getComboStep()).toBe(0);
    clock += 100;
    expect(combo.playBeltStep()).toBe(0);
  });

  it('playBuildPlace：小型建筑（< 4 格）只播 buildPlace；中大型（≥ 4 格）额外叠加 buildHeavyPlace', () => {
    let clock = 100;
    const sink = createSink();
    const combo = new BuildComboAudio({
      now: () => clock,
      isMuted: () => false,
      isUnlocked: () => true,
      sink,
    });

    // 1x1 小建筑（如电力感应塔 / 分拣器）：无重型冲击
    expect(combo.playBuildPlace(1)).toBe(0);
    expect(sink.buildPlace).toHaveBeenLastCalledWith({ semitones: 0 });
    expect(sink.buildHeavyPlace).not.toHaveBeenCalled();

    // 2x2 中型建筑（4 格，如风力涡轮机）：触发 buildHeavyPlace（pitchRate = 1）
    clock += 200;
    expect(combo.playBuildPlace(HEAVY_FOOTPRINT_TILES)).toBe(2);
    expect(sink.buildPlace).toHaveBeenLastCalledWith({ semitones: 2 });
    expect(sink.buildHeavyPlace).toHaveBeenCalledTimes(1);
    expect(sink.buildHeavyPlace).toHaveBeenLastCalledWith({
      pitchRate: 1,
      semitones: Math.round(2 * 0.35),
    });

    // 3x3 / 5x5 大型建筑（9/25 格）：更沉的 massRate = 0.88
    clock += 200;
    expect(combo.playBuildPlace(9)).toBe(4);
    expect(sink.buildHeavyPlace).toHaveBeenCalledTimes(2);
    expect(sink.buildHeavyPlace).toHaveBeenLastCalledWith({
      pitchRate: 0.88,
      semitones: Math.round(4 * 0.35),
    });
  });

  it('playDismantleStep 按五声音阶递增，且与 belt/build 通道切换时自动重置起音', () => {
    let clock = 0;
    const sink = createSink();
    const combo = new BuildComboAudio({
      now: () => clock,
      isMuted: () => false,
      isUnlocked: () => true,
      sink,
    });

    // 先拖 3 格传送带
    expect(combo.playBeltStep()).toBe(0);
    clock += 100;
    expect(combo.playBeltStep()).toBe(2);
    clock += 100;
    expect(combo.playBeltStep()).toBe(4);

    // 切到拆除：从 0 重新起步并递增
    clock += 100;
    expect(combo.playDismantleStep()).toBe(0);
    clock += 100;
    expect(combo.playDismantleStep()).toBe(2);
    clock += 100;
    expect(combo.playDismantleStep()).toBe(4);
    expect(sink.dismantleTick).toHaveBeenNthCalledWith(1, 0, { semitones: 0 });
    expect(sink.dismantleTick).toHaveBeenNthCalledWith(3, 2, { semitones: 4 });
  });

  it('playHoverTick 严格执行 45ms 最小间隔节流，快速扫格不会蜂鸣', () => {
    let clock = 500;
    const sink = createSink();
    const combo = new BuildComboAudio({
      hoverThrottleMs: DEFAULT_HOVER_THROTTLE_MS,
      now: () => clock,
      isMuted: () => false,
      isUnlocked: () => true,
      sink,
    });

    expect(combo.playHoverTick()).toBe(true);
    clock += 15;
    expect(combo.playHoverTick()).toBe(false);
    clock += 29; // 共 44ms，仍拦截
    expect(combo.playHoverTick()).toBe(false);
    clock += 1; // 达到 45ms，放行
    expect(combo.playHoverTick()).toBe(true);
    expect(sink.buildHoverTick).toHaveBeenCalledTimes(2);
  });

  it('静音或未 unlock 时所有方法严格静默 no-op，不推进连击计数', () => {
    let muted = true;
    let unlocked = true;
    let clock = 0;
    const sink = createSink();
    const combo = new BuildComboAudio({
      now: () => clock,
      isMuted: () => muted,
      isUnlocked: () => unlocked,
      sink,
    });

    // 静音态
    expect(combo.playBeltStep()).toBeNull();
    expect(combo.playBuildPlace(9)).toBeNull();
    expect(combo.playDismantleStep()).toBeNull();
    expect(combo.playHoverTick()).toBe(false);
    expect(combo.getComboStep()).toBe(0);

    // 未解锁态
    muted = false;
    unlocked = false;
    clock += 100;
    expect(combo.playBeltStep()).toBeNull();
    expect(combo.playBuildPlace(4)).toBeNull();
    expect(combo.playDismantleStep()).toBeNull();
    expect(combo.playHoverTick()).toBe(false);
    expect(combo.getComboStep()).toBe(0);
    expect(sink.beltDragTick).not.toHaveBeenCalled();
    expect(sink.buildPlace).not.toHaveBeenCalled();
    expect(sink.buildHeavyPlace).not.toHaveBeenCalled();
    expect(sink.dismantleTick).not.toHaveBeenCalled();
    expect(sink.buildHoverTick).not.toHaveBeenCalled();

    // 解锁且非静音后恢复正常（从 0 开始）
    unlocked = true;
    clock += 100;
    expect(combo.playBeltStep()).toBe(0);
    expect(sink.beltDragTick).toHaveBeenCalledTimes(1);
  });

  it('导出常量、footprintTileCount 与全局默认单例 buildComboAudio', () => {
    expect(BUILD_COMBO_SEMITONES).toEqual([0, 2, 4, 7, 9, 12, 14, 16, 19]);
    expect(footprintTileCount(undefined)).toBe(1);
    expect(footprintTileCount({ width: 2, height: 2 })).toBe(4);
    expect(footprintTileCount({ width: 3, height: 3 })).toBe(9);
    expect(footprintTileCount({ width: 5, height: 5 })).toBe(25);
    expect(buildComboAudio).toBeInstanceOf(BuildComboAudio);
  });
});

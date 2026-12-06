// cp-matrix-line 街区全景 / 矩阵区近景 / 全球机位：第 26 轮「满星球流水线」评估用固定机位。
//
// 用途：①评估当前产线规模在画面上的密度（街区长约 45×48 格，只占星球 864×576 的 0.4%）；
// ②第 26 轮试玩报告与「规模化」改动的修前/修后对照。
//
// 用法（先起环境）：
//   bash scripts/playtest-up.sh 253
//   node scripts/playtest-shots/run.mjs 253 cp-matrix-line tmp/r26-diag/shots
export default {
  title: 'cp-matrix-line 街区全景 / 矩阵近景 / 全球',
  checkpoint: 'cp-matrix-line',
  settleTicks: 50,
  shots: [
    // 整条工业街（x47–91 × y110–157）从东南侧俯瞰：铁线、铜线、磁铁线、矩阵区、风场同框。
    { name: 'street-overview', kind: '3d', focus: { x: 69, y: 133 }, tilt: 0.5, zoom: 0.55, settleMs: 2600 },
    // 街区近景：铁块带 y=133 + 熔炉排 + 电路板/线圈制造台。
    { name: 'street-closeup', kind: '3d', focus: { x: 72, y: 135 }, tilt: 0.85, zoom: 1.35, settleMs: 2200 },
    // 矩阵区：3 台矩阵站 → 分拣器 → 3 台研究站（y123 × x65–73）。
    {
      name: 'matrix-region', kind: '3d', focus: { x: 68, y: 126 }, tilt: 0.8, zoom: 1.7, settleMs: 2200,
      closeup: { cx: 600, cy: 500, w: 620, h: 480 },
    },
    // 中空：高度 60，街区在地表的占比（与 DSP 的「满星球」对照）。
    { name: 'mid-air', kind: '3d', focus: { x: 69, y: 133 }, tilt: 1.05, altitude: 60, settleMs: 2600 },
    // 全球：整颗星球，看工厂在星球尺度上的位置。
    { name: 'planet-orbit', kind: '3d', focus: { x: 69, y: 133 }, orbit: true, settleMs: 3000 },
  ],
};

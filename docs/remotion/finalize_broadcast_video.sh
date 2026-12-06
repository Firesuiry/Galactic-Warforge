#!/usr/bin/env bash
# 实况转播版一键管线：battle.jsonl → battle.json → 录像搬运/静帧 → 配音 → 渲染
# 用法：./finalize_broadcast_video.sh [battle.jsonl] [footage目录] [narration.json]
set -euo pipefail

RECORD="${1:-/home/firesuiry/develop/siliconWorld/tmp/ai-battle-arena/battle.jsonl}"
FOOTAGE="${2:-/home/firesuiry/develop/siliconWorld/tmp/ai-battle-arena/footage}"
NARRATION="${3:-/home/firesuiry/develop/siliconWorld/tmp/ai-battle-arena/narration-broadcast.json}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "== 1/4 战况 → battle.json（overlay 数据）=="
python3 "${ROOT}/scripts/extract_battle.py" "${RECORD}" -o "${ROOT}/src/data/battle.json"

echo "== 2/4 录像 → public/footage + 静帧 + sync 解析 =="
python3 "${ROOT}/scripts/prepare_broadcast.py" \
  --footage-dir "${FOOTAGE}" \
  --broadcast "${ROOT}/src/data/broadcast.json"

echo "== 3/4 解说配音（tick 按 broadcast shots 映射）=="
python3 "${ROOT}/scripts/build_commentary.py" "${NARRATION}" \
  --broadcast "${ROOT}/src/data/broadcast.json" \
  --audio-dir "${ROOT}/public/audio/broadcast" \
  --out "${ROOT}/src/data/broadcast-commentary.json"

echo "== 4/4 渲染 =="
cd "${ROOT}"
npm run render:broadcast

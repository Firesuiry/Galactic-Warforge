#!/usr/bin/env bash
# 赛后一键管线：battle.jsonl → battle.json → 解说配音 → 渲染成片
# 用法：./finalize_war_video.sh [battle.jsonl] [narration.json]
set -euo pipefail

RECORD="${1:-/home/firesuiry/develop/siliconWorld/tmp/ai-battle-arena/match-001.jsonl}"
NARRATION="${2:-/home/firesuiry/develop/siliconWorld/tmp/ai-battle-arena/narration.json}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "== 1/4 提取时间轴（裁剪到 victory）=="
python3 "${ROOT}/scripts/extract_battle.py" "${RECORD}" -o "${ROOT}/src/data/battle.json"

echo "== 2/4 高光时刻 =="
python3 "${ROOT}/scripts/find_highlights.py" "${ROOT}/src/data/battle.json"

echo "== 3/4 解说配音（piper，实测时长写 commentary.json）=="
python3 "${ROOT}/scripts/build_commentary.py" "${NARRATION}" --battle "${ROOT}/src/data/battle.json"

echo "== 4/4 渲染 =="
cd "${ROOT}"
npm run render:war

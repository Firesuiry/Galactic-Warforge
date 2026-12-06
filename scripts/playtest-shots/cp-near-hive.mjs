// cp-near-hive 交火现场（试玩临时场景）：读档后下令 10 步兵攻击黑雾巢穴 enemy-161，
// 等守卫反扑、双方混战时按「巢穴 ↔ 步兵残部」实际位置连拍。
// 拍完后游戏状态被推进过（部队可能折损），不影响存档点本身（服务端内存态）。
const SOLDIERS = ['u-145', 'u-146', 'u-147', 'u-148', 'u-149', 'u-150', 'u-167', 'u-168', 'u-169', 'u-170'];

let seq = 0;
async function post(api, cmd) {
  const r = await fetch(`${api.server}/commands`, {
    method: 'POST',
    headers: { authorization: 'Bearer key_player_1', 'content-type': 'application/json' },
    body: JSON.stringify({
      request_id: `shots-hive-${Date.now()}-${seq++}`,
      issuer_type: 'player',
      issuer_id: 'p1',
      commands: [cmd],
    }),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`命令失败 HTTP ${r.status}：${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function hiveFocus(api) {
  const scene = await api.get('/world/planets/planet-1-1/scene?x=240&y=380&width=140&height=120');
  const units = Object.values(scene.units ?? {});
  const foes = units.filter((u) => u.owner_id === 'dark_fog');
  const own = units.filter((u) => u.owner_id === 'p1' && u.type === 'soldier');
  const hive = { x: 303, y: 435 };
  const center = own.length
    ? own.reduce((a, u) => ({ x: a.x + u.position.x / own.length, y: a.y + u.position.y / own.length }), { x: 0, y: 0 })
    : { x: 308, y: 435 };
  return { mid: { x: (hive.x + center.x) / 2, y: (hive.y + center.y) / 2 }, foes: foes.length, own: own.length, scene };
}

async function prepare(api) {
  // 全军攻击巢穴 → 守卫反扑。
  await post(api, {
    type: 'attack',
    target: { layer: 'planet', planet_id: 'planet-1-1', entity_ids: SOLDIERS },
    payload: { target_entity_id: 'enemy-161' },
  });
  // 让交火打起来：快进几段，直到 dark_fog 单位出现且仍有己方步兵（画面里有双方）。
  let info = await hiveFocus(api);
  for (let i = 0; i < 20 && !(info.foes && info.own); i++) {
    await api.advance(30).catch(() => null);
    info = await hiveFocus(api);
  }
  // 再打一小段，让弹道/守卫扑上来更有动态。
  await api.advance(10).catch(() => null);
  info = await hiveFocus(api);
  const mid = info.mid;
  for (const shot of SHOTS) {
    if (shot.dynamicFocus === 'mid') shot.focus = mid;
    if (shot.dynamicFocus === 'hive') shot.focus = { x: mid.x * 0.4 + 303 * 0.6, y: mid.y * 0.4 + 435 * 0.6 };
  }
  return { own: info.own, foes: info.foes, mid };
}

const SHOTS = [
  // 对峙全景：巢穴（左上）与步兵阵（右下）同框。
  { name: 'standoff-wide', kind: '3d', focus: { x: 306, y: 435 }, tilt: 0.55, zoom: 1.0, settleMs: 2500, dynamicFocus: 'mid' },
  // 近景交火：守卫扑上来、弹道可见。
  {
    name: 'firefight-close', kind: '3d', focus: { x: 305, y: 435 }, tilt: 0.55, zoom: 1.9, settleMs: 2500,
    closeup: { cx: 600, cy: 470, w: 620, h: 460 }, dynamicFocus: 'mid',
  },
  // 巢穴特写：暗雾本体。
  { name: 'hive-face', kind: '3d', focus: { x: 303, y: 435 }, tilt: 0.7, zoom: 1.8, settleMs: 2500, dynamicFocus: 'hive' },
];

export default {
  title: 'cp-near-hive 围攻黑雾巢穴',
  checkpoint: 'cp-near-hive',
  settleTicks: 40,
  reload: true,
  prepare,
  shots: SHOTS,
};

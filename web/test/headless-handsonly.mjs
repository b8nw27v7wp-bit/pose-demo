// headless-handsonly.mjs — 页面级回归：画面里只有手、没有可识别的人体。
// 运行（先 npm run serve）：
//   node web/test/headless-handsonly.mjs [url]
// 默认 http://127.0.0.1:8765/web/；素材是仓库里的 data/hand-only-pose-test.jpg
// （从 pose-test.jpg 裁出的左手特写，姿态模型 0 人、手部模型 1 只手）。
//
// 为什么需要它：单测只证明「handsonly 分类/稳定器」逻辑对；这条链路里还有页面接线
// （无人帧仍跑手部模型、图片入口的静态收敛、徽标文案、hands_only 导出）。
// 没有这张素材时，这条路径只有代码审查。
//
// 断言：
//   1) 姿态 0 人、手部模型 1 只手；
//   2) lastResult.handsOnly=true，手型被判出来（不是 unknown）；
//   3) 徽标写「未检出人体 · 仅手部」；
//   4) 零 JS 异常（MediaPipe 遥测/404 不算）。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPage, sleep } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIXTURE = path.join(ROOT, 'data/hand-only-pose-test.jpg');
const DEFAULT_URL = 'http://127.0.0.1:8765/web/';
const url = process.argv[2] || DEFAULT_URL;

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

const probe = `(() => {
  const s = window.__pose ? window.__pose.state : null;
  const r = s && s.lastResult;
  const photo = document.getElementById('photo');
  const badge = document.getElementById('badgeNoPerson');
  return {
    ready: !!(s && s.estimatorReady), handReady: !!(s && s.handReady),
    ts: r ? r.ts : null,
    persons: r && Array.isArray(r.persons) ? r.persons.length : null,
    handsOnly: !!(r && r.handsOnly),
    hands: r && Array.isArray(r.hands)
      ? r.hands.map((h) => ({ shape: h.cls?.shape ?? null, score: h.score ?? null })) : [],
    photo: photo ? { complete: photo.complete, w: photo.naturalWidth, h: photo.naturalHeight } : null,
    badge: badge ? { hidden: badge.hidden, text: badge.textContent } : null,
    status: (document.getElementById('status') || {}).textContent || '',
  };
})()`;

async function waitFor(fn, { timeout = 60000, label = '' } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await fn();
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`等待超时：${label}`);
}

const { cdp, errors, close } = await openPage(url, { width: 1200, height: 900 });
try {
  // 模型是懒加载的：打开页面时 estimatorReady/handReady 都是 false，上传图片才会建。
  // 所以先上传，再等「模型就绪 + 图片分析完成」。
  await cdp.send('DOM.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 });
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#fileInput' });
  const before = await cdp.eval(probe);
  await cdp.send('DOM.setFileInputFiles', { nodeId, files: [FIXTURE] });

  const s = await waitFor(async () => {
    const v = await cdp.eval(probe);
    return v && v.ready && v.handReady && v.photo && v.photo.complete && v.photo.w > 0
      && v.ts != null && v.ts !== before.ts ? v : null;
  }, { label: '图片分析完成（模型就绪）' });

  check('姿态 0 人', s.persons === 0, `persons=${s.persons}`);
  check('手部模型检出 1 只手', Array.isArray(s.hands) && s.hands.length === 1,
    `hands=${s.hands.length}`);
  check('handsOnly=true', s.handsOnly === true);
  check('手势被判出（不是 unknown）',
    s.hands.length === 1 && !!s.hands[0].shape && s.hands[0].shape !== 'unknown',
    `shape=${s.hands[0]?.shape} score=${s.hands[0]?.score}`);
  check('徽标写「仅手部」', s.badge && !s.badge.hidden && /仅手部/.test(s.badge.text),
    s.badge?.text || '');
  check('状态栏是图片单帧判定', /图片/.test(s.status), s.status);

  // MediaPipe 遥测 / favicon 的 404 与页面逻辑无关。
  const jsErrors = errors.filter((e) => !/ERR_CONNECTION_TIMED_OUT|favicon|404/.test(e));
  check('零 JS 异常', jsErrors.length === 0, jsErrors[0] || '');
} finally {
  await close();
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

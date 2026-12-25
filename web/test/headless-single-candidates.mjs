// headless-single-candidates.mjs — O4 场景 1：单人模式多候选框 + 手部包含门拒绝（页面级）
//
// 运行（先起 serve.py，默认端口 8791 或自定）：
//   node web/test/headless-single-candidates.mjs http://127.0.0.1:8791/web/
//
// 素材 data/pose-test-two.webm（双人 3s），?det=1 不打开多人、默认 rtmpose-m，
// 临时 profile 写明 perception.rtmpose.maxCandidates=3。验证 L3：
//   A. 默认人物门：单人 RTMPose 同一帧可返回多个候选框，候选列表 lastResult.persons 的
//      track_id 必须两两不重复（旧代码把主目标原对象改成 track_id=0 会出现重复 0）；
//      主目标在 lastResult.verdicts / lastFrame.persons 里 track_id 固定 0。
//   B. 手部包含门拒绝：把 personGate.hand 放宽（expand=4、minAllKp=1）让任何一只手框都
//      盖住目标人的头部锚点，应触发「主目标被剔除」的帧：judged/verdicts 为空、不抛错、
//      剩余候选项 track_id 仍不重复（旧代码按 id 删会误删同号候选人）、走 hands-only 分支。
// 临时 profile 写在 eval-data/incoming/_inspect/probe-profiles/（gitignored）。

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPage, sleep } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const base = (process.argv[2] || 'http://127.0.0.1:8765/web/').replace(/\/?$/, '/');
const rootUrl = new URL('..', base).href;               // http://127.0.0.1:8791/
const src = `${rootUrl}data/pose-test-two.webm`;
try {
  const head = await fetch(src, { method: 'HEAD' });
  if (!head.ok) throw new Error(`HTTP ${head.status}`);
} catch (e) {
  console.log(`SKIP 缺少素材 ${src}（${e.message}）`);
  process.exit(0);
}

const PROBE_DIR = path.join(ROOT, 'eval-data', 'incoming', '_inspect', 'probe-profiles');
const PROFILES = {
  candidates: {
    file: 'single-candidates.json',
    body: {
      name: 'probe-single-candidates',
      params: { perception: { rtmpose: { maxCandidates: 3 } } },
    },
  },
  handgate: {
    file: 'single-handgate.json',
    // 手部包含门放宽：手框外扩 expand=4（约 3~4× 手框大小的正方形）盖住目标人 5 个头部锚点
    // （实测 t=0.3：anchors_inside=5 ≥ minAnchors 4），任何一只手都能让「身体被手盖住」成立。
    body: {
      name: 'probe-single-handgate',
      params: { perception: { rtmpose: { maxCandidates: 3 }, personGate: { hand: { enabled: true, expand: 4, minAllKp: 1 } } } },
    },
  },
};
await mkdir(PROBE_DIR, { recursive: true });
for (const p of Object.values(PROFILES)) {
  await writeFile(path.join(PROBE_DIR, p.file), JSON.stringify(p.body, null, 2));
}

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};
const uniq = (a) => new Set(a).size === a.length;

const STEP = `(async (t) => {
  const v = document.querySelector('video');
  if (Math.abs(v.currentTime - t) > 1e-4) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; v.removeEventListener('seeked', onSeeked); resolve(); };
      const onSeeked = () => { requestAnimationFrame(() => requestAnimationFrame(finish)); };
      v.addEventListener('seeked', onSeeked);
      v.currentTime = t;
      setTimeout(finish, 5000);
    });
  }
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const st = await __pose.step();
  const lr = __pose.state.lastResult || {};
  const lf = __pose.lastFrame || {};
  window.__cap.push({
    vt: st.video_time,
    added: st.added,
    candIds: (lr.persons || []).map((p) => p.track_id),
    verdictIds: (lr.verdicts || []).map((x) => x.track_id),
    judgedIds: (lf.persons || []).map((p) => p.track_id),
    exportVerdictIds: (lf.verdicts || []).map((x) => x.track_id),
    sig: !!lr.sig,
    handsOnly: !!lr.handsOnly,
    hands: (lr.hands || []).length,
  });
  return { added: st.added, persons: st.persons };
})`;

/** 跑一遍 15 帧（3s @5fps 网格：0.1 … 2.9），返回逐帧捕获与 JS 错误 */
async function runProfile(profile, label) {
  const profileUrl = `${rootUrl}eval-data/incoming/_inspect/probe-profiles/${profile.file}`;
  console.log(`\n[${label}] ${profile.body.name}`);
  const { cdp, errors, close } = await openPage(`${base}?det=1&profile=${encodeURIComponent(profileUrl)}`, { width: 960, height: 640 });
  try {
    await cdp.eval(`__pose.useVideoSource(${JSON.stringify(src)})`);
    await cdp.eval('__pose.prepare()');
    let ready = false;
    for (let i = 0; i < 240; i++) {
      const st = await cdp.eval(`(() => { const s = __pose.state; return { ready: s.estimatorReady, profile: s.profileLoaded, multi: s.multiOn }; })()`);
      if (st.ready && st.profile) { ready = true; break; }
      await sleep(250);
    }
    if (!ready) throw new Error(`${label}: 估计器/profile 未就绪`);
    const meta = await cdp.eval(`({ model: __pose.exportMeta.model, maxCand: __pose.exportMeta.params?.perception?.rtmpose?.maxCandidates, gateHand: __pose.exportMeta.params?.perception?.personGate?.hand, multiOn: __pose.state.multiOn })`);
    console.log(`  页面: model=${meta.model} maxCandidates=${meta.maxCand} personGate.hand.minAllKp=${meta.gateHand?.minAllKp} multiOn=${meta.multiOn}`);
    check(`${label}: 页面模型 rtmpose-m、未开多人、profile 生效（maxCandidates=3）`,
      meta.model === 'rtmpose-m' && meta.multiOn === false && meta.maxCand === 3);
    await cdp.eval(`(() => { const v = document.querySelector('video'); v.pause(); window.__cap = []; return v.paused; })()`);
    let okSteps = 0;
    for (let k = 0; k < 15; k++) {
      const r = await cdp.eval(`(${STEP})(${JSON.stringify(Number(((k + 0.5) * 0.2).toFixed(1)))})`);
      if (r.added > 0) okSteps++;
    }
    check(`${label}: 15 步全部推进`, okSteps === 15, `${okSteps}/15`);
    const cap = await cdp.eval('window.__cap');
    const fatal = errors.filter((e) => !/favicon|Failed to load resource/i.test(e));
    check(`${label}: 无 JS 异常`, fatal.length === 0, fatal.slice(0, 3).join(' | '));
    return { cap, fatal, meta };
  } finally {
    await close();
  }
}

// —— A. 默认人物门：多候选、track_id 不重复、主目标 0 ----------------
let a = null;
try {
  a = await runProfile(PROFILES.candidates, 'A 默认门');
  const { cap } = a;
  const maxCand = Math.max(...cap.map((c) => c.candIds.length));
  const multiFrames = cap.filter((c) => c.candIds.length >= 2).length;
  check('A: 至少一帧出现 ≥2 个候选框（真实触发多候选路径）', maxCand >= 2, `maxCand=${maxCand}，≥2 候选的帧 ${multiFrames}/15`);
  check('A: 每帧候选列表 lastResult.persons 的 track_id 两两不重复', cap.every((c) => uniq(c.candIds)),
    cap.filter((c) => !uniq(c.candIds)).map((c) => JSON.stringify(c.candIds)).slice(0, 3).join(' | '));
  const badVerdict = cap.filter((c) => c.verdictIds.length > 1 || c.verdictIds.some((id) => id !== 0));
  check('A: lastResult.verdicts 至多 1 人且 track_id 恒为 0', badVerdict.length === 0,
    badVerdict.slice(0, 3).map((c) => JSON.stringify(c.verdictIds)).join(' | '));
  const badJudged = cap.filter((c) => c.judgedIds.length > 1 || c.judgedIds.some((id) => id !== 0));
  check('A: lastFrame.persons（判定人员）至多 1 人且 track_id 恒为 0', badJudged.length === 0,
    badJudged.slice(0, 3).map((c) => JSON.stringify(c.judgedIds)).join(' | '));
  const badExportVerdict = cap.filter((c) => c.exportVerdictIds.length > 1 || c.exportVerdictIds.some((id) => id !== 0));
  check('A: 导出帧 verdicts track_id 恒为 0', badExportVerdict.length === 0,
    badExportVerdict.slice(0, 3).map((c) => JSON.stringify(c.exportVerdictIds)).join(' | '));
  const sigFrames = cap.filter((c) => c.sig).length;
  check('A: 主目标仍正常进流程（有 sig 的帧 > 0）', sigFrames > 0, `${sigFrames}/15`);
  for (const c of cap) console.log(`    t=${c.vt?.toFixed?.(2)} 候选=[${c.candIds}] verdicts=[${c.verdictIds}] judged=[${c.judgedIds}] sig=${c.sig}`);
} catch (e) {
  fail++;
  console.log(`  FAIL A 异常中断 — ${e.message}`);
}

// —— B. 手部包含门注入：被拒帧 judged/verdicts 为空、候选仍不重复、hands-only --------
try {
  const b = await runProfile(PROFILES.handgate, 'B 手部门注入');
  const { cap } = b;
  const rejected = cap.filter((c) => c.verdictIds.length === 0 && c.judgedIds.length === 0 && !c.sig);
  check('B: 出现「主目标被手部包含门剔除」的帧（judged/verdicts 空、无 sig）', rejected.length > 0, `${rejected.length}/15 帧`);
  check('B: 被拒帧没有抛错中断（15 步全走完，见上）', true);
  check('B: 每帧候选列表 track_id 仍两两不重复（按对象引用剔、不按 id 误删）',
    cap.every((c) => uniq(c.candIds)),
    cap.filter((c) => !uniq(c.candIds)).map((c) => JSON.stringify(c.candIds)).slice(0, 3).join(' | '));
  const rejectedWithHands = rejected.filter((c) => c.hands > 0);
  check('B: 被拒帧走 hands-only 分支（手没跟着伪人一起丢）',
    rejectedWithHands.length > 0 && rejectedWithHands.every((c) => c.handsOnly),
    rejectedWithHands.slice(0, 3).map((c) => `t=${c.vt?.toFixed?.(2)} hands=${c.hands} handsOnly=${c.handsOnly}`).join(' | '));
  const badOnReject = rejected.filter((c) => c.exportVerdictIds.length !== 0);
  check('B: 被拒帧导出 verdicts 为空（不进任何 pipeline 判定）', badOnReject.length === 0);
  for (const c of cap) console.log(`    t=${c.vt?.toFixed?.(2)} 候选=[${c.candIds}] verdicts=[${c.verdictIds}] judged=[${c.judgedIds}] sig=${c.sig} hands=${c.hands} handsOnly=${c.handsOnly}`);
} catch (e) {
  fail++;
  console.log(`  FAIL B 异常中断 — ${e.message}`);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

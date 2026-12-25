// headless-rtmpose.mjs — RTMPose 默认档（rtmpose-m）的页面级冒烟（真浏览器 + 真 ONNX WASM）
// 运行（先 npm run serve 或另起 python serve.py 8791）：
//   node web/test/headless-rtmpose.mjs [baseUrl]
//
// 防的是「纯 Node 单测全绿但页面接错」：默认档是不是 rtmpose-m、ONNX 后端正不正经
// 就绪、背身上半身 4s 素材 20 帧里人框与 operating 有没有被 personGate 误杀、
// 确定性 step 是否零 JS 异常。同一素材 MediaPipe full 实测只有 5/20 检出、0 帧 operating，
// 所以这里按 RTMPose 结果断言（≥16/20 人、≥8 帧 operating），不是只断言「能跑」。
// 指标数字与 2026-12-23 实测见 CHANGELOG §24；换机器变慢只影响 timing 报告、不影响断言。

import { openPage, sleep } from './cdp.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8765/web/').replace(/\/?$/, '/');
const profile = new URL('profiles/refuel.json', base).href;
const src = `${new URL('..', base).href}eval-data/incoming/b787-vcheck-4s.mp4`;
// 注：eval-data 不进 git；没有这段素材时跳过而不是误报失败（与其它页面检查同口径）。
try {
  const head = await fetch(src, { method: 'HEAD' });
  if (!head.ok) throw new Error(`HTTP ${head.status}`);
} catch (e) {
  console.log(`SKIP 缺少素材 ${src}（${e.message}）`);
  process.exit(0);
}

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

const { cdp, errors, close } = await openPage(`${base}?det=1&profile=${encodeURIComponent(profile)}`, { width: 1280, height: 800 });

try {
  console.log(`\n[1] 默认档就绪 — ${base}`);
  check('默认模型下拉是 rtmpose-m', await cdp.eval(`document.getElementById('modelSel').value`) === 'rtmpose-m');
  await cdp.eval(`__pose.useVideoSource(${JSON.stringify(src)})`);
  await cdp.eval('__pose.prepare()');
  let ready = false;
  for (let i = 0; i < 160; i++) {
    if (await cdp.eval('__pose.state.estimatorReady')) { ready = true; break; }
    await sleep(250);
  }
  check('RTMPose 估计器就绪', ready);
  check('profile（refuel）已加载', await cdp.eval('__pose.state.profileLoaded'));
  if (!ready) throw new Error('estimator 未就绪（模型文件缺失或 WASM 初始化失败）');
  const poseJsUrl = new URL('js/pose.js', base).href;
  const backend = await cdp.eval(`(async () => (await import(${JSON.stringify(poseJsUrl)})).poseBackendInfo())()`);
  check('页面后端是 RTMPose（非 MediaPipe）', backend.kind === 'rtmpose' && backend.model === 'rtmpose-m', JSON.stringify(backend));
  // 暂停视频：det 模式没有 rAF 循环，不暂停的话 seek 期间媒体时间还会自己往前走
  await cdp.eval(`(() => { const v = document.querySelector('video'); if (v) v.pause(); return 1; })()`);

  console.log('\n[2] 20 帧确定性 step（b787-vcheck-4s 背身上半身，refuel 档）');
  // 逐帧 seek → 等 seeked → 让 rAF 收尾 → __pose.step()（与 deterministic-replay 相同路径）
  const stepAt = (t) => cdp.eval(`(async () => {
    const v = document.querySelector('video');
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; v.removeEventListener('seeked', finish); resolve(); };
      if (Math.abs(v.currentTime - ${t}) < 1e-4) return resolve();
      v.addEventListener('seeked', finish);
      v.currentTime = ${t};
      setTimeout(finish, 5000);
    });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const t0 = performance.now();
    const st = await __pose.step();
    const ms = performance.now() - t0;
    const f = __pose.lastFrame || {};
    const af = (f.actions && f.actions.flags) || {};
    const vf = (f.verdicts || []).map((v) => v.flags || {});
    // flags 导出是对象 { operating: bool, ... }；单人时以 verdicts 里的逐人 flags 为准
    const hasOp = (x) => (Array.isArray(x) ? x.includes('operating') : x.operating === true);
    return { ms, added: st.added, persons: st.persons, count: f.person_count ?? 0,
      op: hasOp(af) || vf.some(hasOp) };
  })()`);
  let personFrames = 0;
  let judgedFrames = 0;
  let opFrames = 0;
  const msList = [];
  for (let k = 0; k < 20; k++) {
    const r = await stepAt(((k + 0.5) * 0.2).toFixed(1));
    if (r.count > 0) personFrames++;
    if (r.persons > 0) judgedFrames++;
    if (r.op) opFrames++;
    msList.push(r.ms);
  }
  const timing = await cdp.eval('__pose.state.timing');
  const meta = await cdp.eval('__pose.exportMeta');
  msList.sort((a, b) => a - b);
  check('20 帧里人框检出 ≥16 帧（实测 20）', personFrames >= 16, `personFrames=${personFrames}/20`);
  check('personGate 后判定有人 ≥16 帧（门限按档位解析）', judgedFrames >= 16, `judged=${judgedFrames}/20`);
  check('operating 成立 ≥8 帧（实测 12）', opFrames >= 8, `operating=${opFrames}/20`);
  check('导出 meta 的 model 是 rtmpose-m', meta.model === 'rtmpose-m', `${meta.model}/${meta.delegate}`);
  check('timing.pose EMA 为有限正数（只报告不做硬门槛）',
    Number.isFinite(timing.pose) && timing.pose > 0,
    `poseEMA=${timing.pose?.toFixed?.(1)}ms p50=${msList[10]?.toFixed?.(1)}ms`);

  console.log('\n[3] JS 错误');
  const fatal = errors.filter((e) => !/favicon|Failed to load resource/i.test(e));
  check('无 JS 异常', fatal.length === 0, fatal.slice(0, 3).join(' | '));
} catch (e) {
  fail++;
  console.log(`  FAIL 异常中断 — ${e.message}`);
} finally {
  await close();
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

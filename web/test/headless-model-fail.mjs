// headless-model-fail.mjs — O3：切模型加载失败不污染旧状态（页面级失败注入）
//
// 运行（先起 serve.py，默认端口 8791 或自定）：
//   node web/test/headless-model-fail.mjs http://127.0.0.1:8791/web/
//
// L6 把 #modelSel change 里的提前 refreshModelScopedParams 删了（改到 initEstimator 成功后才刷新）。
// 纯函数/代码走读只能证明调用顺序；这里用 CDP Fetch 拦截把 rtmpose-s 的 ONNX 打成 404，
// 验证真页面：失败后 activeModel/生效参数指纹/已录帧都还是旧档 rtmpose-m，
// modelSel 解除禁用、状态栏报「模型加载失败」，解除拦截后能切回来恢复出帧。

import { openPage, sleep } from './cdp.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8765/web/').replace(/\/?$/, '/');
const profile = new URL('profiles/refuel.json', base).href;
const src = `${new URL('..', base).href}eval-data/incoming/b787-vcheck-4s.mp4`;
try {
  const head = await fetch(src, { method: 'HEAD' });
  if (!head.ok) throw new Error(`HTTP ${head.status}`);
} catch (e) {
  console.log(`SKIP 缺少素材 ${src}（${e.message}）`);
  process.exit(0);
}
const poseJs = new URL('js/pose.js', base).href;
const paramsJs = new URL('js/params.js', base).href;

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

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
  return { added: st.added, persons: st.persons };
})`;

const { cdp, errors, close } = await openPage(`${base}?det=1&profile=${encodeURIComponent(profile)}`, { width: 1280, height: 800 });
try {
  console.log(`\n[1] 打开确定性页面（默认 rtmpose-m、refuel 档）— ${base}`);
  await cdp.eval(`__pose.useVideoSource(${JSON.stringify(src)})`);
  await cdp.eval('__pose.prepare()');
  let ready = false;
  for (let i = 0; i < 240; i++) {
    const st = await cdp.eval(`(() => { const s = __pose.state; return { ready: s.estimatorReady, profile: s.profileLoaded }; })()`);
    if (st.ready && st.profile) { ready = true; break; }
    await sleep(250);
  }
  check('rtmpose-m 估计器与 profile 就绪', ready);
  if (!ready) throw new Error('初始就绪超时');
  await cdp.eval(`(() => { const v = document.querySelector('video'); v.pause(); return v.paused; })()`);
  for (let k = 0; k < 10; k++) {
    const r = await cdp.eval(`(${STEP})(${JSON.stringify(((k + 0.5) * 0.2).toFixed(1))})`);
    if (!r.added) throw new Error(`第 ${k} 帧未推进`);
  }
  const before = await cdp.eval(`(() => ({
    model: __pose.exportMeta.model, params_hash: __pose.exportMeta.params_hash,
    params: JSON.stringify(__pose.exportMeta.params), frames: __pose.state.frames,
    status: document.getElementById('status').textContent,
  }))()`);
  check('先用 rtmpose-m 录了 10 帧', before.frames === 10 && before.model === 'rtmpose-m',
    `model=${before.model} frames=${before.frames} hash=${before.params_hash}`);

  console.log('\n[2] 拦截 rtmpose_s_body7.onnx 并回 404，把 #modelSel 切到 rtmpose-s');
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*rtmpose_s_body7.onnx*', requestStage: 'Request' }] });
  await cdp.eval(`(() => {
    const m = document.getElementById('modelSel');
    m.value = 'rtmpose-s';
    m.dispatchEvent(new Event('change'));
    return m.value;
  })()`);
  const failedUrls = [];
  let st = null;
  let sawFail = false;
  for (let i = 0; i < 240; i++) {
    // 处理被 CDP 暂停的请求：回 404（等价于服务器上没有这个模型文件）
    for (let j = cdp.events.length - 1; j >= 0; j--) {
      if (cdp.events[j].method !== 'Fetch.requestPaused') continue;
      const ev = cdp.events.splice(j, 1)[0];
      failedUrls.push(ev.params.request.url);
      await cdp.send('Fetch.fulfillRequest', {
        requestId: ev.params.requestId,
        responseCode: 404,
        responseHeaders: [{ name: 'Content-Type', value: 'text/plain' }],
        body: Buffer.from('not found (injected 404)').toString('base64'),
      }).catch(() => {});
    }
    st = await cdp.eval(`({
      status: document.getElementById('status').textContent,
      disabled: document.getElementById('modelSel').disabled,
      value: document.getElementById('modelSel').value,
    })`);
    if (/模型加载失败/.test(st.status) && !st.disabled) { sawFail = true; break; }
    await sleep(150);
  }
  check('注入的 rtmpose-s 模型请求被拦并回 404', failedUrls.length >= 1, failedUrls.slice(0, 2).join(' | '));
  check('状态栏报「模型加载失败」', sawFail, st?.status);
  check('加载失败后 #modelSel 解除禁用', st?.disabled === false);

  console.log('\n[3] 失败后旧档状态未被污染');
  const after = await cdp.eval(`(async () => {
    const params = await import(${JSON.stringify(paramsJs)});
    const pose = await import(${JSON.stringify(poseJs)});
    const em = __pose.exportMeta;
    return {
      model: em.model, params_hash: em.params_hash, params: JSON.stringify(em.params), frames: __pose.state.frames,
      ready: __pose.state.estimatorReady, backend: pose.poseBackendInfo(),
      recomputed: params.paramsHash(em.params, 'rtmpose-m'),
      value: document.getElementById('modelSel').value,
      status: document.getElementById('status').textContent,
    };
  })()`);
  check('activeModel（导出 meta.model）仍是 rtmpose-m', after.model === 'rtmpose-m', after.model);
  check('已录帧数保持 10 未清零', after.frames === before.frames, `${before.frames} → ${after.frames}`);
  check('params_hash 未变且等于 paramsHash(activeParams, rtmpose-m)',
    after.params_hash === before.params_hash && after.recomputed === after.params_hash,
    `${before.params_hash} → ${after.params_hash}（重算 ${after.recomputed}）`);
  check('生效参数树未变（无 rtmpose-s 阈值/门限混入）', after.params === before.params, `len ${before.params.length} → ${after.params.length}`);
  check('旧估计器已随切换释放（estimatorReady=false，等待重选）', after.ready === false);

  console.log('\n[4] 解除拦截，切回 rtmpose-m 恢复');
  await cdp.send('Fetch.disable');
  await cdp.eval(`(() => {
    const m = document.getElementById('modelSel');
    m.value = 'rtmpose-m';
    m.dispatchEvent(new Event('change'));
    return m.value;
  })()`);
  let rec = null;
  for (let i = 0; i < 240; i++) {
    const s = await cdp.eval(`(async () => {
      const pose = await import(${JSON.stringify(poseJs)});
      const em = __pose.exportMeta;
      return { ready: __pose.state.estimatorReady, model: em.model, backend: pose.poseBackendInfo(),
        params_hash: em.params_hash, status: document.getElementById('status').textContent };
    })()`);
    if (s.ready && s.backend?.model === 'rtmpose-m') { rec = s; break; }
    await sleep(250);
  }
  check('切回 rtmpose-m 后恢复就绪', !!rec && rec.model === 'rtmpose-m', rec ? `${rec.model} ${rec.status}` : '超时');
  const stepBack = await cdp.eval(`(${STEP})(2.1)`);
  check('恢复后可继续 step 出帧', stepBack.added === 1, JSON.stringify(stepBack));

  console.log('\n[5] JS 错误');
  const fatal = errors.filter((e) => !/favicon|Failed to load resource/i.test(e));
  // 被注入的 404 会以 "Failed to load resource" 出现在 Log 里（已过滤）；其余不应有未捕获异常
  check('无未捕获 JS 异常', fatal.length === 0, fatal.slice(0, 3).join(' | '));
} catch (e) {
  fail++;
  console.log(`  FAIL 异常中断 — ${e.message}`);
} finally {
  await close();
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

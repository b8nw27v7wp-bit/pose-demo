// headless-model-switch-stress.mjs — O2：播放中快速切模型（close 在途推理）的页面级压力回归
//
// 运行（先起 serve.py，默认端口 8791 或自定）：
//   node web/test/headless-model-switch-stress.mjs http://127.0.0.1:8791/web/
//
// 验证 N1（RtmposeEstimator.close 延迟 release + closed 期间 reject 转 superseded）接进页面后，
// 在真 onnxruntime-web（WASM 线程/proxy）下：推理在途时连续切档（rtmpose-m ↔ rtmpose-s 每 90ms）
// 不会触发「推理错误」把主循环停掉，切完停在目标档、继续出帧、无未捕获 JS 异常。
// 注意：纯 Node 的伪 session 单测只证明 close/activeRuns 逻辑，不证明这条真实链路。

import { openPage, sleep } from './cdp.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8765/web/').replace(/\/?$/, '/');
const srcPath = '/eval-data/incoming/b787-vcheck-4s.mp4';
const src = `${new URL('..', base).href}eval-data/incoming/b787-vcheck-4s.mp4`;
try {
  const head = await fetch(src, { method: 'HEAD' });
  if (!head.ok) throw new Error(`HTTP ${head.status}`);
} catch (e) {
  console.log(`SKIP 缺少素材 ${src}（${e.message}）`);
  process.exit(0);
}
const poseJs = new URL('js/pose.js', base).href;

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

const { cdp, errors, close } = await openPage(`${base}?src=${srcPath}`, { width: 1280, height: 800 });
try {
  console.log(`\n[1] 打开带 ?src= 的实时页面（默认 rtmpose-m）— ${base}`);
  let ready = false;
  for (let i = 0; i < 240; i++) {
    const st = await cdp.eval(`(() => {
      const s = __pose.state;
      const v = document.querySelector('video');
      return { ready: s.estimatorReady, profile: s.profileLoaded, frames: s.frames,
        model: __pose.exportMeta.model, hasVideo: !!v && v.videoWidth > 0 };
    })()`);
    if (st.ready && st.profile && st.frames > 0 && st.hasVideo) { ready = true; break; }
    await sleep(250);
  }
  check('默认档 rtmpose-m 就绪并出帧', ready);
  if (!ready) throw new Error('初始就绪超时（模型没加载/视频没播）');
  const m0 = await cdp.eval('__pose.exportMeta.model');
  check('初始模型是 rtmpose-m', m0 === 'rtmpose-m', m0);

  // 开循环播放：切换耗时可能超过 4s 素材长度，不循环会停在片尾、切档期间没有在途推理
  const loop = await cdp.eval(`(() => {
    const c = document.getElementById('chkLoop');
    if (!c.checked) { c.checked = true; c.dispatchEvent(new Event('change')); }
    const v = document.querySelector('video');
    return { loop: v?.loop, dur: v?.duration };
  })()`);
  check('已开循环播放（4s 素材切档期间持续在播）', loop.loop === true, `duration=${loop.dur}`);

  console.log('\n[2] 播放中快速切档 10 次（rtmpose-s / rtmpose-m 交替、间隔 90ms，故意落在推理窗口内），最后停在 rtmpose-s');
  const sw = await cdp.eval(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const sel = document.getElementById('modelSel');
    const statusEl = document.getElementById('status');
    const v = document.querySelector('video');
    // 从片头重播，确保切档期间页面在持续出帧
    try { v.currentTime = 0; } catch {}
    await v.play().catch(() => {});
    const log = [];
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) {
      sel.value = i % 2 === 0 ? 'rtmpose-s' : 'rtmpose-m';
      sel.dispatchEvent(new Event('change'));
      log.push({ ms: Math.round(performance.now() - t0), value: sel.value, status: statusEl.textContent });
      await sleep(90);
    }
    sel.value = 'rtmpose-s';
    sel.dispatchEvent(new Event('change'));
    log.push({ ms: Math.round(performance.now() - t0), value: sel.value, status: statusEl.textContent });
    return log;
  })()`);
  const badDuring = sw.filter((r) => /推理错误/.test(r.status || ''));
  check('切档期间未出现「推理错误」状态', badDuring.length === 0, badDuring.map((r) => r.status).slice(0, 2).join(' | '));

  console.log('\n[3] 等最终档位 rtmpose-s 就绪');
  let settled = null;
  const statusSeen = [];
  for (let i = 0; i < 240; i++) {
    const st = await cdp.eval(`(async () => {
      const m = await import(${JSON.stringify(poseJs)});
      const s = __pose.state;
      const v = document.querySelector('video');
      return { ready: s.estimatorReady, model: __pose.exportMeta.model, backend: m.poseBackendInfo(),
        status: document.getElementById('status').textContent, frames: s.frames,
        disabled: document.getElementById('modelSel').disabled, paused: v?.paused, ended: v?.ended };
    })()`);
    statusSeen.push(st.status);
    if (st.ready && st.backend?.model === 'rtmpose-s') { settled = st; break; }
    await sleep(250);
  }
  check('最终就绪并停在 rtmpose-s（真实后端信息）', !!settled && settled.backend?.kind === 'rtmpose' && settled.backend?.model === 'rtmpose-s',
    settled ? JSON.stringify({ model: settled.model, backend: settled.backend, status: settled.status }) : '超时');
  const after = settled || await cdp.eval(`(async () => {
    const m = await import(${JSON.stringify(poseJs)});
    return { model: __pose.exportMeta.model, backend: m.poseBackendInfo(),
      status: document.getElementById('status').textContent, frames: __pose.state.frames };
  })()`);
  check('exportMeta.model 与 poseBackendInfo 都是 rtmpose-s', after.model === 'rtmpose-s' && after.backend?.model === 'rtmpose-s',
    `${after.model}/${after.backend?.model}`);
  check('切档后状态栏无「推理错误」', !statusSeen.some((s) => /推理错误/.test(s || '')));

  console.log('\n[4] 切完后出帧恢复（主循环没被 stop）');
  // 兜底：若视频停在片尾/暂停，拉回起点再播（loop 已开，正常不需要）
  const vstate = await cdp.eval(`(async () => {
    const v = document.querySelector('video');
    if (!v) return null;
    if (v.ended || v.paused || v.currentTime >= (v.duration || 0) - 0.1) {
      try { v.currentTime = 0; } catch {}
      await v.play().catch(() => {});
    }
    return { paused: v.paused, t: v.currentTime, loop: v.loop };
  })()`);
  const f0 = await cdp.eval('__pose.state.frames');
  let grew = false;
  let lastFrames = f0;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    lastFrames = await cdp.eval('__pose.state.frames');
    if (lastFrames > f0) { grew = true; break; }
  }
  check('切完后 frameLog 继续增长', grew, `${f0} → ${lastFrames}（video ${JSON.stringify(vstate)}）`);
  const stEnd = await cdp.eval(`document.getElementById('status').textContent`);
  check('收尾状态栏不含「推理错误」', !/推理错误/.test(stEnd), stEnd);
  const modelEnd = await cdp.eval('__pose.exportMeta.model');
  check('出帧后模型仍是 rtmpose-s', modelEnd === 'rtmpose-s', modelEnd);

  console.log('\n[5] JS 错误');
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

// headless-seek-drag.mjs — O4 场景 2：播放中向后拖动进度条（N2）
//
// 运行（先起 serve.py，默认端口 8791 或自定）：
//   node web/test/headless-seek-drag.mjs http://127.0.0.1:8791/web/
//
// N2：RTMPose 人检有 detIntervalMs(250ms) 复用窗口；实时模式 ts 是墙钟，但人检复用比较的是
// 媒体时间（mediaClockMs=video.currentTime*1000）。向后拖进度条时媒体时间回退：
//   · 若不清缓存，首帧会复用「旧位置的人框」去裁姿态（ts - lastDetTs 为负 < 250ms）；
//   · `#seek input` 已调用 resetPoseState()（只清 RTMPose 人框/EMA 缓存，不清引擎与已录帧）。
// 页面既有语义：currentTime 回退会被 mayLogFrame 判为「视频回绕」→ 停止记录（不回退已录帧、
// 主循环继续分析画面，lastResult 照常更新）。因此本脚本观察的是 lastResult，不是新的 frameLog 帧。
//
//   [1] det=1 确定性对照（走同一条 #seek input 事件路径）：
//       拖到 0.3s 录一帧（ref）→ 拖到 1.3s 录一帧（far，人框不同）→ 拖回 0.3s 再 step。
//       拖回后的 bbox 必须与 ref 一致（缓存已清、按新位置重检），且明显不同于 1.3s 的 far；
//       已录 frameLog 不清空（记录停止但 frames 保留），状态栏是「视频回绕」而不是「推理错误」。
//   [2] 非 det 实时播放：正常播到 ≥2s 后把 #seek 拖回开头附近并暂停，
//       下一帧 lastResult 的 bbox 落在新位置（接近开头录到的 bbox、远离 2s 后的 bbox），
//       frameLog 没被清空、无「推理错误」。

import { openPage, sleep } from './cdp.mjs';

const base = (process.argv[2] || 'http://127.0.0.1:8765/web/').replace(/\/?$/, '/');
const rootUrl = new URL('..', base).href;
const srcPath = '/eval-data/incoming/b787-vcheck-4s.mp4';
const src = `${rootUrl}eval-data/incoming/b787-vcheck-4s.mp4`;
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
const center = (b) => (b && b.length >= 4 ? [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2] : null);
const dist = (a, b) => (a && b ? Math.hypot(a[0] - b[0], a[1] - b[1]) : NaN);
/** 两个 bbox 四坐标最大绝对差（px）；比中心距更能区分「位置/大小明显不同」 */
const boxDiff = (a, b) => (a && b && a.length >= 4 && b.length >= 4
  ? Math.max(...[0, 1, 2, 3].map((i) => Math.abs(a[i] - b[i]))) : NaN);

const DRAG = `(sec) => {
  const v = document.querySelector('video');
  const seek = document.getElementById('seek');
  const val = Math.max(0, Math.min(1000, Math.round(sec / v.duration * 1000)));
  seek.value = String(val);
  seek.dispatchEvent(new Event('input', { bubbles: true }));
  return { val, target: (val / 1000) * v.duration, currentTime: v.currentTime, now: performance.now() };
}`;

const STEP = `(async () => {
  const v = document.querySelector('video');
  // 拖动后 currentTime 属性同步更新，但解码帧要等 seeked 才换；不等就 step 会拿到旧画面
  if (v.seeking) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; v.removeEventListener('seeked', onSeeked); resolve(); };
      const onSeeked = () => requestAnimationFrame(() => requestAnimationFrame(finish));
      v.addEventListener('seeked', onSeeked);
      setTimeout(finish, 3000);
    });
  }
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const st = await window.__pose.step();
  const lf = window.__pose.lastFrame || {};
  const lr = window.__pose.state.lastResult || {};
  const p = (lr.persons || [])[0];
  return {
    added: st.added, vt: st.video_time, frames: window.__pose.state.frames,
    lrTs: lr.ts, lrBbox: p ? p.bbox : null, lrN: (lr.persons || []).length,
    lfBbox: (lf.persons && lf.persons[0] && lf.persons[0].bbox) || null,
    status: document.getElementById('status').textContent,
    cur: v.currentTime,
  };
})()`;

// —— [1] det=1 确定性对照 ------------------------------------------------
{
  const { cdp, errors, close } = await openPage(`${base}?det=1`, { width: 1280, height: 800 });
  try {
    console.log(`\n[1] det=1 确定性对照 — ${base}?det=1`);
    await cdp.eval(`__pose.useVideoSource(${JSON.stringify(src)})`);
    await cdp.eval('__pose.prepare()');
    let ready = false;
    for (let i = 0; i < 240; i++) {
      const st = await cdp.eval(`(() => { const s = __pose.state; return { ready: s.estimatorReady, profile: s.profileLoaded }; })()`);
      if (st.ready && st.profile) { ready = true; break; }
      await sleep(250);
    }
    check('[1] 默认 rtmpose-m 就绪', ready);
    if (!ready) throw new Error('rtmpose-m 未就绪');
    const model = await cdp.eval('__pose.exportMeta.model');
    check('[1] 模型是 rtmpose-m', model === 'rtmpose-m', model);
    await cdp.eval(`(() => { const v = document.querySelector('video'); v.pause(); return 1; })()`);

    const drag = (sec) => cdp.eval(`(${DRAG})(${JSON.stringify(sec)})`);
    const step = () => cdp.eval(STEP);

    const d0 = await drag(0.3);
    const r0 = await step();
    const dFar = await drag(1.3);
    const rFar = await step();
    const dBack = await drag(0.3);
    const rBack = await step();
    console.log(`    0.3s   ct=${d0.currentTime.toFixed(3)} bbox=${JSON.stringify(r0.lrBbox)} frames=${r0.frames}`);
    console.log(`    1.3s   ct=${dFar.currentTime.toFixed(3)} bbox=${JSON.stringify(rFar.lrBbox)} frames=${rFar.frames}`);
    console.log(`    back   ct=${dBack.currentTime.toFixed(3)} bbox=${JSON.stringify(rBack.lrBbox)} frames=${rBack.frames} added=${rBack.added}`);
    console.log(`    status=${rBack.status}`);

    check('[1] 0.3s 与 1.3s 都检出人（bbox 可比、位置明显不同）',
      !!r0.lrBbox && !!rFar.lrBbox && boxDiff(r0.lrBbox, rFar.lrBbox) > 40,
      `boxDiff(0.3,1.3)=${boxDiff(r0.lrBbox, rFar.lrBbox)?.toFixed?.(1)}px`);
    check('[1] 前两次 step 都写入 frameLog（frames=2）', r0.added === 1 && rFar.added === 1 && rFar.frames === 2,
      `frames=${rFar.frames}`);
    check('[1] 拖回 0.3s 后 lastResult.bbox 与首次 0.3s 一致（清缓存 + 按新位置重检，非复用 1.3s 人框）',
      !!r0.lrBbox && !!rBack.lrBbox && boxDiff(rBack.lrBbox, r0.lrBbox) <= 1,
      `boxDiff=${boxDiff(rBack.lrBbox, r0.lrBbox)?.toFixed?.(3)}px`);
    check('[1] 拖回后的 bbox 远离 1.3s 旧位置', boxDiff(rBack.lrBbox, rFar.lrBbox) > 40,
      `boxDiff=${boxDiff(rBack.lrBbox, rFar.lrBbox)?.toFixed?.(1)}px`);
    check('[1] 拖回后 lastResult 仍按新时间更新（ts 回到 0.3s 帧）', rBack.lrTs === r0.lrTs && Math.abs(rBack.cur - 0.3) < 0.01,
      `ts=${rBack.lrTs} ct=${rBack.cur.toFixed(3)}`);
    check('[1] 已录 frameLog 未被清空（回绕只停止记录，frames 保留 2）', rBack.frames === 2, `frames=${rBack.frames}`);
    check('[1] 状态栏是既有「视频回绕」提示而非「推理错误」',
      /视频回绕/.test(rBack.status || '') && !/推理错误/.test(rBack.status || ''), rBack.status);
    const fatal = errors.filter((e) => !/favicon|Failed to load resource/i.test(e));
    check('[1] 无 JS 异常', fatal.length === 0, fatal.slice(0, 3).join(' | '));
  } catch (e) {
    fail++;
    console.log(`  FAIL [1] 异常中断 — ${e.message}`);
  } finally {
    await close();
  }
}

// —— [2] 非 det 实时播放：播到 ≥2s 后向后拖回开头附近 ----------------------
{
  const { cdp, errors, close } = await openPage(`${base}?src=${srcPath}`, { width: 1280, height: 800 });
  try {
    console.log(`\n[2] 实时播放中向后拖进度条 — ${base}?src=${srcPath}`);
    // 1) 播到至少 2s 且已录帧；顺便记下开头一帧（≤0.6s）的 bbox 作参照
    let early = null;
    let far = null;
    for (let i = 0; i < 400; i++) {
      const st = await cdp.eval(`(() => {
        const s = __pose.state; const v = document.querySelector('video');
        const lf = __pose.lastFrame || {};
        return { ready: s.estimatorReady, frames: s.frames, t: v ? v.currentTime : 0,
          lfVt: lf.video_time ?? null, lfBbox: (lf.persons && lf.persons[0] && lf.persons[0].bbox) || null };
      })()`);
      if (!early && st.ready && st.frames >= 1 && st.lfBbox && st.lfVt != null && st.lfVt <= 0.6) early = st;
      if (early && st.ready && st.t >= 2.0 && st.frames > early.frames + 1 && st.lfBbox) { far = st; break; }
      await sleep(250);
    }
    check('[2] 实时播到 ≥2s 且开头/后段各有一帧带人框（对照可用）', !!early && !!far,
      early && far ? `early vt=${early.lfVt} far vt=${far.lfVt} frames=${early.frames}→${far.frames}` : '超时');
    if (!early || !far) throw new Error('等待实时播放超时');
    console.log(`    early vt=${early.lfVt} bbox=${JSON.stringify(early.lfBbox)}`);
    console.log(`    far   vt=${far.lfVt} t=${far.t.toFixed(2)} bbox=${JSON.stringify(far.lfBbox)} frames=${far.frames}`);
    check('[2] 开头与后段人框明显不同（对照有区分度）', boxDiff(early.lfBbox, far.lfBbox) > 40,
      `boxDiff=${boxDiff(early.lfBbox, far.lfBbox)?.toFixed?.(1)}px`);

    // 2) 把 #seek 拖回开头那一帧附近，随后暂停（避免轮询窗口内视频继续走动引入误差）
    const drag = await cdp.eval(`(async () => {
      const r = (${DRAG})(${JSON.stringify(early.lfVt)});
      const v = document.querySelector('video');
      v.pause();
      return { ...r, paused: v.paused };
    })()`);
    check('[2] 拖动后 video.currentTime 落在新位置（≈开头帧时间 ±0.06s）',
      Math.abs(drag.currentTime - early.lfVt) < 0.06,
      `ct=${drag.currentTime.toFixed(3)} target=${drag.target.toFixed(3)}（early vt=${early.lfVt}）`);

    // 3) 等拖动之后（ts > 拖动时刻）的一帧 lastResult
    let next = null;
    for (let i = 0; i < 80; i++) {
      await sleep(150);
      const st = await cdp.eval(`(() => {
        const lr = __pose.state.lastResult || {}; const p = (lr.persons || [])[0];
        return { ts: lr.ts, bbox: p ? p.bbox : null, frames: __pose.state.frames,
          status: document.getElementById('status').textContent, cur: document.querySelector('video').currentTime };
      })()`);
      if (st.ts > drag.now && st.ts - drag.now < 5000) { next = st; break; }
    }
    check('[2] 拖动后主循环继续分析（lastResult.ts 晚于拖动时刻）', !!next,
      next ? `ts=${Math.round(next.ts)} 拖后+${Math.round(next.ts - drag.now)}ms` : '超时');
    console.log(`    next bbox=${JSON.stringify(next?.bbox)} ct=${next?.cur?.toFixed?.(3)} frames=${next?.frames} status=${next?.status}`);
    // 实测：开头帧（实时首帧，视频刚起播）与拖回后同一时刻的确定性检测差 18px（视频首帧起播时点略有差异），
    // 而「未清 EMA 缓存」时会拿 2s 后的旧框做 50% 平滑（会偏离 raw ≈60px+），所以阈值取 40 / 60。
    check('[2] 下一帧 bbox 落在新位置（接近开头帧的框、远离 2s 后的框）',
      !!next?.bbox && boxDiff(next.bbox, early.lfBbox) <= 40 && boxDiff(next.bbox, far.lfBbox) > 60,
      `dEarly=${boxDiff(next?.bbox, early.lfBbox)?.toFixed?.(1)} dFar=${boxDiff(next?.bbox, far.lfBbox)?.toFixed?.(1)}`);
    check('[2] 已录 frameLog 未被清空（frames 保持 ≥ 拖动前）', !!next && next.frames >= far.frames,
      next ? `${far.frames} → ${next.frames}` : '');
    check('[2] 状态栏是既有「视频回绕」提示而非「推理错误」',
      !!next && /视频回绕/.test(next.status || '') && !/推理错误/.test(next.status || ''), next?.status);
    const model = await cdp.eval('__pose.exportMeta.model');
    check('[2] 模型仍是 rtmpose-m', model === 'rtmpose-m', model);
    const fatal = errors.filter((e) => !/favicon|Failed to load resource/i.test(e));
    check('[2] 无 JS 异常', fatal.length === 0, fatal.slice(0, 3).join(' | '));
  } catch (e) {
    fail++;
    console.log(`  FAIL [2] 异常中断 — ${e.message}`);
  } finally {
    await close();
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

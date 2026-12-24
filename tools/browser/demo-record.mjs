// demo-record.mjs — 把 Demo 页面按固定窗口播一段视频，整页录屏成 H.264 mp4。
//
// 为什么单独写：clip-recognition 只出截图和时间线，演示/汇报需要一段能直接播放的
// 整页录屏。这里用 CDP 的 Page.startScreencast 抓页面帧（带墙钟时间戳），再按固定
// 帧率重采样（时间戳决定每帧持续多久），交给 ffmpeg 编成 mp4——不用外部录屏软件，
// 无头 Chrome 里跑的就是页面真实渲染（骨架、手部、设备框、动作面板都在）。
//
// 用法（先 npm run serve）：
//   node tools/browser/demo-record.mjs \
//     --base http://127.0.0.1:8799 \
//     --clip /eval-data/airport-refuel/b787_jar.mp4 \
//     --profile /eval-data/equipment/airport/airport-profile.json \
//     --start 295 --end 365 \
//     --out runs/b787-jar-demo-2026-11-26-r2/b787-jar-demo.mp4 \
//     --ffmpeg runs/.tools/ffmpeg/ffmpeg.exe
//
// 选项：
//   --start / --end   截取的素材秒数（相对素材绝对时间）；不给 --end 就录到片尾
//   --fps             输出帧率（默认 30）
//   --quality         screencast JPEG 质量（默认 82）
//   --width/--height  页面视口（默认 1440×900）
//   --ffmpeg          ffmpeg 可执行文件路径；缺省用 PATH 里的 ffmpeg
//   --keep-frames     保留中间 JPEG 帧目录（默认录完删掉）
//
// 输出：<out> mp4；同目录 <name>.record.json 记录帧数/耗时/JS 错误/关键时刻截图。

import { spawn } from 'node:child_process';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openPage, sleep } from '../../web/test/cdp.mjs';

const args = {
  base: 'http://127.0.0.1:8765',
  clip: '',
  profile: '',
  out: 'runs/demo-record/demo.mp4',
  start: 0,
  end: 0,
  fps: 30,
  quality: 82,
  width: 1440,
  height: 900,
  ffmpeg: process.env.FFMPEG || 'ffmpeg',
  keepFrames: false,
};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  const next = () => process.argv[++i];
  if (a === '--base') args.base = next();
  else if (a === '--clip') args.clip = next();
  else if (a === '--profile') args.profile = next();
  else if (a === '--out') args.out = next();
  else if (a === '--start') args.start = Number(next());
  else if (a === '--end') args.end = Number(next());
  else if (a === '--fps') args.fps = Number(next());
  else if (a === '--quality') args.quality = Number(next());
  else if (a === '--width') args.width = Number(next());
  else if (a === '--height') args.height = Number(next());
  else if (a === '--ffmpeg') args.ffmpeg = next();
  else if (a === '--keep-frames') args.keepFrames = true;
  else if (a === '-h' || a === '--help') { console.log('用法见文件头注释'); process.exit(0); }
  else throw new Error(`未知参数 ${a}`);
}
for (const [k, v] of [['--start', args.start], ['--end', args.end], ['--fps', args.fps]]) {
  if (!Number.isFinite(v) || v < 0) throw new Error(`${k} 需要一个 >= 0 的数字（收到 ${v}）`);
}
if (!args.clip || !args.profile) throw new Error('必须给 --clip 与 --profile（页面同源路径）');
if (args.end && args.end <= args.start) throw new Error('--end 必须大于 --start');

const base = args.base.replace(/\/+$/, '');
const outFile = path.resolve(args.out);
const outDir = path.dirname(outFile);
const framesDir = path.join(outDir, '_screencast-frames');
await rm(framesDir, { recursive: true, force: true });
await mkdir(framesDir, { recursive: true });
await mkdir(outDir, { recursive: true });

const waitUntil = async (cdp, expr, timeout = 60000, interval = 250) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    try { if (await cdp.eval(expr)) return true; } catch { /* navigating */ }
    await sleep(interval);
  }
  return false;
};

const pages = await openPage(`${base}/web/`, { width: args.width, height: args.height });
const { cdp, errors, close } = pages;
let ffmpeg = null;
let ffmpegDone = null;
const record = {
  startedAt: new Date().toISOString(),
  clip: args.clip,
  profile: args.profile,
  windowSec: [args.start, args.end || null],
  out: outFile,
  width: args.width,
  height: args.height,
  fps: args.fps,
  frames: 0,
  wallSeconds: 0,
  captureFps: null,
  lastVideoT: null,
  keyStills: [],
  jsErrors: [],
  note: 'net::ERR_CONNECTION_TIMED_OUT 是 MediaPipe 遥测请求被拦截，不是页面异常',
};

try {
  // 与截图/识别脚本同一套固定设置：不镜像、骨架/手部/关键点全开、单人。
  // model 固定 MediaPipe full 对照档（页面默认已改为 rtmpose-m）；settingsVersion=2 让页面
  // 采纳存进去的 model，否则无版本号设置里的 model 会被页面忽略、静默跑成 rtmpose-m。
  await cdp.eval(`localStorage.setItem('pose-demo.settings.v1', ${JSON.stringify(JSON.stringify({
    model: 'full', delegate: 'GPU', fps: '30', settingsVersion: 2,
    skeleton: true, hands: true, points: true, mirror: false, loop: false,
    multi: false, profile: { id: 'default', url: null },
  }))}); true`);

  cdp.events.length = 0;
  const url = `${base}/web/?profile=${encodeURIComponent(args.profile)}&src=${encodeURIComponent(args.clip)}`;
  await cdp.send('Page.navigate', { url });
  await cdp.waitFor('Page.loadEventFired', 30000);

  const ready = await waitUntil(cdp,
    '__pose.state.estimatorReady && __pose.state.profileLoaded && __pose.state.frames > 3', 90000);
  if (!ready) {
    const diag = await cdp.eval(`(() => {
      const st = window.__pose ? window.__pose.state : null;
      const v = document.querySelector('video');
      return {
        ready: st && st.estimatorReady, profile: st && st.profileLoaded, frames: st && st.frames,
        status: (document.getElementById('status') || {}).textContent,
        video: v ? { readyState: v.readyState, paused: v.paused, dur: v.duration } : null,
        loc: location.href,
      };
    })()`).catch((e) => ({ evalError: e.message }));
    throw new Error(`模型/profile 未就绪：${JSON.stringify(diag)}`);
  }
  await waitUntil(cdp,
    '!__pose.state.objectOn || __pose.state.objectReady || __pose.state.objectError', 60000);

  const durNow = await cdp.eval('(() => { const v = document.querySelector("video"); return v && Number.isFinite(v.duration) ? v.duration : null; })()');
  const startSec = Math.min(Math.max(0, args.start), Math.max(0, (durNow || 0) - 0.001));
  const endSec = args.end > 0 ? Math.min(args.end, durNow || args.end) : (Number.isFinite(durNow) ? durNow : null);

  // 暂停 → seek → 清空起点前的记录（清 frameLog/运行时状态），再开播。
  if (startSec > 0) {
    const seek = await cdp.eval(`new Promise((resolve) => {
      const v = document.querySelector('video');
      if (!v) return resolve({ ok: false, reason: 'no video' });
      v.pause();
      let done = false;
      const finish = (timedOut) => {
        if (done) return;
        done = true;
        v.removeEventListener('seeked', onSeeked);
        resolve({ ok: !timedOut && Math.abs(v.currentTime - ${startSec}) <= 0.5, t: v.currentTime });
      };
      const onSeeked = () => requestAnimationFrame(() => requestAnimationFrame(() => finish(false)));
      v.addEventListener('seeked', onSeeked);
      v.currentTime = ${startSec};
      setTimeout(() => finish(true), 10000);
    })`);
    if (!seek?.ok) throw new Error(`seek 到 ${startSec}s 失败（t=${seek?.t}）`);
    const cleared = await cdp.eval(`(() => {
      const b = document.getElementById('btnClearLog');
      if (b && !b.disabled) b.click();
      return { frames: __pose.state.frames };
    })()`);
    if (cleared && cleared.frames > 0) throw new Error(`清空起始点前的记录失败（仍有 ${cleared.frames} 帧）`);
  }

  // ---- 录屏：screencast 帧 → 按时间戳重采样 → ffmpeg ----
  const fps = args.fps;
  const ffArgs = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-framerate', String(fps), '-i', '-',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outFile,
  ];
  ffmpeg = spawn(args.ffmpeg, ffArgs, { stdio: ['pipe', 'inherit', 'inherit'] });
  ffmpegDone = new Promise((resolve) => ffmpeg.once('close', (code) => resolve(code)));

  const frames = [];           // { i, ts, file } —— ts 为 screencast 墙钟（秒）
  let writeChain = Promise.resolve();
  let firstAt = null;
  let lastAt = null;
  let lastOperating = false;
  let stillsTaken = 0;
  const startWall = Date.now();
  const targetMs = endSec != null ? Math.max(1000, (endSec - startSec) * 1000 + 1500) : 180000;

  const onFrame = (m) => {
    const p = m.params;
    if (!p || !p.data) return;
    const i = frames.length;
    const file = path.join(framesDir, `f${String(i).padStart(6, '0')}.jpg`);
    // metadata.timestamp 的协议定义是「秒」，但老版本 Chrome 发的是毫秒；按量级判断，
    // 判错会让整段成片压成 1 帧（时间戳差 ≈ 0）。
    const rawTs = p.metadata && p.metadata.timestamp ? p.metadata.timestamp : null;
    const ts = rawTs == null ? Date.now() / 1000 : (rawTs > 1e11 ? rawTs / 1000 : rawTs);
    frames.push({ i, ts, file });
    if (firstAt == null) firstAt = ts;
    lastAt = ts;
    writeChain = writeChain.then(() => writeFile(file, Buffer.from(p.data, 'base64')));
    // 必须逐帧 ack，否则 Chrome 不再发下一帧
    cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
  };
  cdp.ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    if (m.method === 'Page.screencastFrame') onFrame(m);
  });

  await cdp.send('Page.startScreencast', {
    format: 'jpeg', quality: args.quality,
    maxWidth: args.width, maxHeight: args.height, everyNthFrame: 1,
  });

  await cdp.eval('(() => { const v = document.querySelector("video"); if (v) v.play().catch(() => {}); return 1; })()');

  // 等播放到 --end；顺带在首次出现 operating 时截一张关键帧（PNG，不经 screencast）
  while (true) {
    const s = await cdp.eval(`(() => {
      const v = document.querySelector('video');
      const f = window.__pose && window.__pose.lastFrame;
      return {
        t: v && Number.isFinite(v.currentTime) ? v.currentTime : null,
        ended: v ? v.ended : false,
        operating: !!(f && f.actions && f.actions.flags && f.actions.flags.operating),
      };
    })()`).catch(() => ({ t: null, ended: false, operating: false }));
    if (s.operating && !lastOperating && stillsTaken < 3) {
      stillsTaken += 1;
      const shot = path.join(outDir, `record-key-${String(stillsTaken).padStart(2, '0')}-t${(s.t || 0).toFixed(0)}s.png`);
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => null);
      if (r) {
        await writeFile(shot, Buffer.from(r.data, 'base64'));
        record.keyStills.push(shot);
      }
    }
    lastOperating = s.operating;
    record.lastVideoT = s.t;
    if (s.ended) break;
    if (endSec != null && s.t != null && s.t >= endSec - 0.15) break;
    if (Date.now() - startWall > targetMs) break;
    await sleep(250);
  }

  await cdp.send('Page.stopScreencast').catch(() => {});
  await cdp.eval('(() => { const v = document.querySelector("video"); if (v) v.pause(); return 1; })()');
  await sleep(300);                 // 收最后几帧
  await writeChain;

  const wall = (lastAt != null && firstAt != null) ? (lastAt - firstAt) : 0;
  record.frames = frames.length;
  record.wallSeconds = Math.round(wall * 100) / 100;
  record.captureFps = wall > 0 ? Math.round((frames.length / wall) * 10) / 10 : null;
  if (frames.length < 5) throw new Error(`screencast 只收到 ${frames.length} 帧，录屏失败`);

  // 按固定 fps 重采样：第 k 帧显示 [k/fps, (k+1)/fps) 区间内最新的 screencast 帧。
  // 推理抖一下、screencast 掉几帧，成片时长仍等于素材播放时长（不会突然快进）。
  const t0 = frames[0].ts;
  const total = Math.max(1, Math.round((frames[frames.length - 1].ts - t0) * fps));
  // 时间戳单位/时钟异常时，成片会明显短于实际播放时长——宁可报错，不交一段快进的片子。
  const expected = (record.lastVideoT ?? startSec) - startSec;
  if (expected > 2 && Math.abs(total / fps - expected) > Math.max(1.5, expected * 0.2)) {
    throw new Error(`录屏时长 ${(total / fps).toFixed(1)}s 与播放时长 ${expected.toFixed(1)}s 不符（screencast 时间戳异常）`);
  }
  let cur = 0;
  const { readFile } = await import('node:fs/promises');
  for (let k = 0; k <= total; k++) {
    const want = t0 + k / fps;
    while (cur + 1 < frames.length && frames[cur + 1].ts <= want) cur++;
    const buf = await readFile(frames[cur].file);
    if (!ffmpeg.stdin.write(buf)) {
      await new Promise((r) => ffmpeg.stdin.once('drain', r));
    }
  }
  ffmpeg.stdin.end();
  const code = await ffmpegDone;
  if (code !== 0) throw new Error(`ffmpeg 退出码 ${code}`);

  record.jsErrors = errors.filter((e) => !/ERR_CONNECTION_TIMED_OUT|favicon/.test(e));
  record.telemetryTimeouts = errors.length - record.jsErrors.length;
  record.finishedAt = new Date().toISOString();
  await writeFile(path.join(outDir, `${path.basename(outFile, '.mp4')}.record.json`),
    JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record, null, 2));
} finally {
  try { if (ffmpeg && !ffmpeg.killed) ffmpeg.kill(); } catch { /* ignore */ }
  await close();
  if (!args.keepFrames) await rm(framesDir, { recursive: true, force: true }).catch(() => {});
}

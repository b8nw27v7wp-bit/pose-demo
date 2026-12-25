// probe-export-quantized.mjs — 证明「页面 vs 离线 replay 的逐帧差异 = 导出取整」的对照探针
//
// 导出把 kp 取整到 0.1px、visibility/score/scale 取整到 0.01（app.js exportPerson/exportHand）。
// 离线 replay 只能读取整后的值；阈值边界帧上 0.01 的可见度/0.1px 的坐标就足以翻转判定。
// 这个探针把同一素材按导出同一媒体时间网格重放一遍真页面，逐帧同时留：
//   · 页面当场 actions（__pose.lastFrame.actions，= 导出里的 actions 快照）
//   · 原精度帧（__pose.state.lastResult.persons / verdicts，未取整的运行时值）
// 然后在 Node 里用同一个 replay() 复算三份并比较：
//   ① 页面当场 vs 导出 actions        —— 证明本次重放复现了原导出（不一致数应为 0）
//   ② replay(原精度) vs 页面当场       —— 0 差异 = 离线规则/回放逻辑与页面一致
//   ③ replay(导出取整帧) vs 页面当场   —— 这些帧的差异只可能来自取整
// 只有 ①=0、②=0、④(原精度按导出精度取整后与导出逐字段一致)=0 时才写 proven=true 与 provenFrames；
// 否则 proof 标 proven=false、provenFrames=[]（不给出无法站住的归因）。
//
// 输出证明文件（默认与导出同目录）：<name>.quantized-proof.json，供 replay-consistency 分栏
// `quantizedDiff`（只做归因标注，不改它的 ok/退出码）。
//
// 用法（先起 serve.py，默认端口 8791 或 --base 指定）：
//   node scripts/probe-export-quantized.mjs eval-data/rtm-thresholds/rt-m/real-xfmr.jsonl
//   node scripts/probe-export-quantized.mjs <export.jsonl> [--src=<url>] [--profile=<url>]
//        [--base=http://127.0.0.1:8791] [--delegate=CPU] [--out=<proof.json>] [--limit=N]
// 素材与 profile URL 默认读导出旁车 <name>.meta.json（deterministic-replay 写的那份）。

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openPage, sleep } from '../web/test/cdp.mjs';
import { replay } from '../web/test/eval/replay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

const argv = process.argv.slice(2);
const positional = argv.filter((a) => !a.startsWith('--'));
const flags = new Map(argv.filter((a) => a.startsWith('--')).map((a) => {
  const [k, ...rest] = a.replace(/^--/, '').split('=');
  return [k, rest.length ? rest.join('=') : 'true'];
}));
const file = positional[0];
if (!file) {
  console.error('用法：node scripts/probe-export-quantized.mjs <export.jsonl> [--base=...] [--src=...] [--profile=...] [--delegate=CPU] [--out=...] [--limit=N]');
  process.exit(2);
}
const exportPath = path.resolve(file);
const limit = Number(flags.get('limit') || 0) || Infinity;
const delegate = flags.get('delegate') || 'CPU';

// —— 读导出 + 旁车 meta.json（src / profile 的 URL 在这里）--------------
const exportBytes = await readFile(exportPath);
const exportSha256 = createHash('sha256').update(exportBytes).digest('hex');
const rawLines = exportBytes.toString('utf8').replace(/^\uFEFF/, '').trim().split('\n');
const meta = JSON.parse(rawLines[0]);
const exportFrames = rawLines.slice(1).map((l) => JSON.parse(l)).slice(0, limit);
if (!meta.model) {
  console.error(`${file}: 导出首行 meta 没有 model，无法确定页面要用的模型档位`);
  process.exit(2);
}
if (!meta.params || typeof meta.params !== 'object') {
  console.error(`${file}: 导出首行 meta 没有 params（旧版导出），本探针只支持带 meta.params 的导出`);
  process.exit(2);
}
if (!exportFrames.length || !exportFrames.every((f) => Number.isFinite(f.video_time))) {
  console.error(`${file}: 帧缺少 video_time，无法按媒体时间网格重放`);
  process.exit(2);
}

let sidecar = null;
for (const p of [exportPath.replace(/\.jsonl$/i, '.meta.json'), `${exportPath}.meta.json`]) {
  try { sidecar = JSON.parse((await readFile(p, 'utf8')).replace(/^\uFEFF/, '')); break; } catch { /* 没有旁车 */ }
}
const src = flags.get('src') || sidecar?.src || '';
if (!src) {
  console.error(`${file}: 缺素材 URL（旁车 .meta.json 里没有 src，且没传 --src）`);
  process.exit(2);
}
const base = (flags.get('base') || sidecar?.base || new URL(src).origin).replace(/\/+$/, '');
const profile = flags.get('profile') || sidecar?.profile || `${base}/web/profiles/refuel.json`;
const outPath = path.resolve(flags.get('out') || `${exportPath.replace(/\.jsonl$/i, '')}.quantized-proof.json`);

const times = exportFrames.map((f) => f.video_time);
console.log(`导出 ${path.relative(ROOT, exportPath)} · ${exportFrames.length} 帧 · model=${meta.model} · params_hash=${meta.params_hash ?? '—'}`);
console.log(`素材 ${src}\nprofile ${profile}\nbase ${base} · 手部 delegate=${delegate} · 证明输出 ${path.relative(ROOT, outPath)}`);

// —— 页面内助手：按导出契约组装原精度帧 -----------------------------------
const SETUP = `(() => {
  window.__probe = { frames: [] };
  window.__probe.handsFromSlot = function (slot) {
    const list = (slot && Array.isArray(slot.list)) ? slot.list : [];
    return list
      .filter((h) => h && Array.isArray(h.kp) && h.kp.length)
      .map((h) => ({
        handedness: h.handedness,
        ...(h.handedness_raw ? { handedness_raw: h.handedness_raw } : {}),
        ...(h.side_from ? { side_from: h.side_from } : {}),
        shape: h.cls?.shape ?? h.shape ?? null,
        shape_raw: h.cls?.raw ?? h.shape_raw ?? null,
        score: h.score,
        orient: h.orient,
        spread: h.spread,
        bbox: Array.isArray(h.bbox) ? h.bbox : null,
        // exportHand 导出的是 [x,y] 对，这里保持同一形状、不取整
        kp: Array.isArray(h.kp) ? h.kp.map((p) => [p[0], p[1]]) : null,
      }));
  };
  // 只用 __pose 暴露的 state.lastResult / lastFrame 组装，不改页面任何状态
  window.__probe.capture = function () {
    const lr = window.__pose.state.lastResult;
    const lf = window.__pose.lastFrame;
    if (!lr || !lf) return { ok: false };
    const v = document.querySelector('video');
    const cands = Array.isArray(lr.persons) ? lr.persons : [];
    const eq = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((x, i) => Math.abs(x - b[i]) < 1e-9);
    // verdicts 里的 bbox 来自被判定的人（单人=target 浅拷贝，bbox 与候选对象同引用）
    const judged = (lr.verdicts || []).map((vd) => {
      const c = cands.find((p) => p.bbox === vd.bbox) || cands.find((p) => eq(p.bbox, vd.bbox));
      if (!c) return null;
      return {
        track_id: vd.track_id ?? 0,
        bbox: c.bbox,
        kp_format: c.kp_format,
        kp: c.kp,
        kp_head: Array.isArray(c.kp_head) && c.kp_head.length >= 9 ? c.kp_head : null,
        kp_world: Array.isArray(c.kp_world) && c.kp_world.length ? c.kp_world : null,
        scale: c.scale,
        score: c.score,
        frame_w: c.frame_w,
        frame_h: c.frame_h,
      };
    }).filter(Boolean);
    const frame = {
      ts: lr.ts,
      video_time: Math.round(v.currentTime * 1000) / 1000,
      objects_ts: null,
      person_count: cands.length,
      persons: judged,
      actions: lf.actions || null,
      verdicts: (lr.verdicts || []).map((vd) => ({
        track_id: vd.track_id,
        hands: window.__probe.handsFromSlot(vd.hands),
      })),
      objects: [],
      ...(lr.handsOnly ? { hands_only: true } : {}),
    };
    window.__probe.frames.push(frame);
    return { ok: true, n: judged.length };
  };
  return true;
})()`;

const STEP = `(async (t) => {
  const v = document.querySelector('video');
  if (Math.abs(v.currentTime - t) > 1e-4) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; v.removeEventListener('seeked', onSeeked); resolve(); };
      const onSeeked = () => { requestAnimationFrame(() => requestAnimationFrame(finish)); };
      v.addEventListener('seeked', onSeeked);
      v.currentTime = t;
      setTimeout(finish, 10000);
    });
  }
  const st = await window.__pose.step();
  const cap = window.__probe.capture();
  return { added: st.added, persons: st.persons, vt: st.video_time, cap: cap.ok };
})`;

const url = `${base}/web/?det=1&profile=${encodeURIComponent(profile)}`;
const { cdp, errors, close } = await openPage(url, { width: 1280, height: 800 });
let probeFrames = [];
let livePageMeta = null;
try {
  // 模型档位与手部 delegate 必须在加载素材前就位（deterministic-replay 同一做法）：
  // 手部 delegate 不同（GPU/CPU）时同一帧的手部输出会不同，会污染取整对照。
  const applied = await cdp.eval(`(() => {
    const m = document.getElementById('modelSel');
    const d = document.getElementById('delegateSel');
    if (m) { m.value = ${JSON.stringify(meta.model)}; m.dispatchEvent(new Event('change')); }
    if (d) { d.value = ${JSON.stringify(delegate)}; d.dispatchEvent(new Event('change')); }
    return { model: m?.value, handDelegate: d?.value };
  })()`);
  console.log(`页面档位: model=${applied.model} · 手部 delegate=${applied.handDelegate}`);
  const loaded = await cdp.eval(`__pose.useVideoSource(${JSON.stringify(src)})`);
  if (!loaded) throw new Error('useVideoSource 返回 false（素材加载或模型初始化失败）');
  await cdp.eval('__pose.prepare()');
  let ready = false;
  for (let i = 0; i < 480; i++) {
    const st = await cdp.eval(`(() => {
      const v = document.querySelector('video');
      const s = __pose.state;
      return { ready: s.estimatorReady, profile: s.profileLoaded, hasVideo: !!v && v.videoWidth > 0,
        multiError: s.multiError || null, objectError: s.objectError || null };
    })()`);
    if (st.multiError || st.objectError) throw new Error(`懒加载模型初始化失败：${st.multiError || st.objectError}`);
    if (st.ready && st.profile && st.hasVideo) { ready = true; break; }
    await sleep(250);
  }
  if (!ready) throw new Error('等待估计器 / profile / 视频元数据超时');
  const liveMeta = await cdp.eval('__pose.exportMeta');
  if (liveMeta.model !== meta.model) {
    throw new Error(`页面实际模型 ${liveMeta.model} ≠ 导出声明的 ${meta.model}`);
  }
  livePageMeta = { model: liveMeta.model, delegate: liveMeta.delegate, params_hash: liveMeta.params_hash };
  console.log(`页面生效: model=${liveMeta.model} delegate=${liveMeta.delegate} params_hash=${liveMeta.params_hash}（导出 meta.params_hash=${meta.params_hash ?? '—'}）`);
  await cdp.eval(`(() => { const v = document.querySelector('video'); v.pause(); return v.paused; })()`);
  await cdp.eval(SETUP);

  const t0 = Date.now();
  let added = 0;
  let skipped = 0;
  for (let k = 0; k < times.length; k++) {
    const r = await cdp.eval(`(${STEP})(${JSON.stringify(times[k])})`);
    if (r.added > 0) added++; else skipped++;
    if ((k + 1) % 50 === 0 || k === times.length - 1) {
      const el = ((Date.now() - t0) / 1000).toFixed(0);
      console.log(`  ${k + 1}/${times.length} 记录=${added} 跳过=${skipped} ${el}s · vt=${r.vt?.toFixed?.(2)} 人=${r.persons}`);
    }
  }
  const pageFrames = await cdp.eval('__pose.state.frames');
  console.log(`页面 frameLog=${pageFrames}（本次 step 记录 ${added} 帧、跳过 ${skipped}）`);

  // 取回原精度帧（分块，别把整份数据一次塞进 CDP 消息）
  const total = await cdp.eval('window.__probe.frames.length');
  const CHUNK = 10;
  for (let i = 0; i < total; i += CHUNK) {
    const s = await cdp.eval(`JSON.stringify(window.__probe.frames.slice(${i}, ${i + CHUNK}))`);
    probeFrames.push(...JSON.parse(s));
  }
} finally {
  await close();
}
const pageErrors = errors.filter((e) => !/favicon|Failed to load resource/i.test(e));
if (probeFrames.length !== exportFrames.length) {
  console.error(`✗ 采到 ${probeFrames.length} 帧 ≠ 导出 ${exportFrames.length} 帧，放弃出证明`);
  process.exit(1);
}

// —— Node 侧：与 replay-consistency 同一套比较口径 -------------------------
function compareActions(exp, got) {
  const out = [];
  if (!exp || !got) return out;
  // 页面 actions 快照用 posture，replay 的 act 用 postureId：两侧都接受
  const postureOf = (x) => (x && Object.prototype.hasOwnProperty.call(x, 'postureId') ? x.postureId : x?.posture) ?? null;
  if (postureOf(exp) !== postureOf(got)) out.push(`posture ${postureOf(exp)}->${postureOf(got)}`);
  for (const k of new Set([...Object.keys(exp.flags || {}), ...Object.keys(got.flags || {})])) {
    const a = !!exp.flags?.[k];
    const b = !!got.flags?.[k];
    if (a !== b) out.push(`flag ${k} ${a}->${b}`);
  }
  for (const k of new Set([...Object.keys(exp.reps || {}), ...Object.keys(got.reps || {})])) {
    if ((exp.reps?.[k] ?? 0) !== (got.reps?.[k] ?? 0)) out.push(`rep ${k} ${exp.reps?.[k]}->${got.reps?.[k] ?? 0}`);
  }
  return out;
}
const pageAsActions = (a) => ({
  postureId: a?.posture ?? null, flags: a?.flags ?? {}, reps: a?.reps ?? {},
});

const n = exportFrames.length;
const pageVsExport = [];
for (let i = 0; i < n; i++) {
  const d = compareActions(exportFrames[i].actions, pageAsActions(probeFrames[i].actions));
  if (d.length) pageVsExport.push({ frame: i, video_time: exportFrames[i].video_time, diffs: d });
}
const runUnrounded = replay(probeFrames, meta.params, meta.model);
const unroundedVsPage = [];
for (let i = 0; i < n; i++) {
  const r = runUnrounded[i];
  const got = r && !r.empty ? r.act : null;
  const exp = pageAsActions(probeFrames[i].actions);
  if (!got) {
    if (probeFrames[i].actions) unroundedVsPage.push({ frame: i, video_time: exportFrames[i].video_time, diffs: ['missing empty'] });
    continue;
  }
  const d = compareActions(exp, got);
  if (d.length) unroundedVsPage.push({ frame: i, video_time: exportFrames[i].video_time, diffs: d });
}
const runExport = replay(exportFrames, meta.params, meta.model);
const exportReplayVsPage = [];
for (let i = 0; i < n; i++) {
  const r = runExport[i];
  const got = r && !r.empty ? r.act : null;
  const exp = pageAsActions(exportFrames[i].actions);
  if (!got) {
    if (exportFrames[i].actions) exportReplayVsPage.push({ frame: i, video_time: exportFrames[i].video_time, diffs: ['missing empty'] });
    continue;
  }
  const d = compareActions(exp, got);
  if (d.length) exportReplayVsPage.push({ frame: i, video_time: exportFrames[i].video_time, diffs: d });
}
// ④ 采集保真：unrounded 按导出精度取整后与导出帧逐字段一致
const roundingMismatch = [];
for (let i = 0; i < n; i++) {
  const a = probeFrames[i];
  const b = exportFrames[i];
  const errs = [];
  if (a.ts !== b.ts) errs.push(`ts ${a.ts}!=${b.ts}`);
  if ((a.persons?.length || 0) !== (b.persons?.length || 0)) errs.push(`persons ${a.persons?.length}!=${b.persons?.length}`);
  for (let pi = 0; pi < Math.min(a.persons?.length || 0, b.persons?.length || 0); pi++) {
    const pa = a.persons[pi]; const pb = b.persons[pi];
    if (pa.track_id !== pb.track_id) errs.push(`p${pi}.track_id`);
    if (!pa.bbox?.length || pa.bbox.map(r1).join() !== pb.bbox?.join()) errs.push(`p${pi}.bbox`);
    const ka = (pa.kp || []).map(([x, y, v]) => [r1(x), r1(y), r2(v)].join()).join('|');
    const kb = (pb.kp || []).map((p) => p.join()).join('|');
    if (ka !== kb) errs.push(`p${pi}.kp`);
    if (r2(pa.scale) !== pb.scale) errs.push(`p${pi}.scale`);
    if (r2(pa.score) !== pb.score) errs.push(`p${pi}.score`);
    if ((pa.kp_head ? 'h' : '') !== (pb.kp_head ? 'h' : '')) errs.push(`p${pi}.kp_head`);
    if ((pa.kp_world ? 'w' : '') !== (pb.kp_world ? 'w' : '')) errs.push(`p${pi}.kp_world`);
  }
  const va = a.verdicts || []; const vb = b.verdicts || [];
  if (va.length !== vb.length) errs.push(`verdicts ${va.length}!=${vb.length}`);
  for (let vi = 0; vi < Math.min(va.length, vb.length); vi++) {
    const la = va[vi].hands || []; const lb = vb[vi].hands || [];
    if (la.length !== lb.length) { errs.push(`verdicts[${vi}].hands len ${la.length}!=${lb.length}`); continue; }
    for (let h = 0; h < la.length; h++) {
      const x = la[h]; const y = lb[h];
      if (x.handedness !== y.handedness) errs.push(`hand${h}.handedness`);
      if (x.shape !== y.shape) errs.push(`hand${h}.shape`);
      if (x.shape_raw !== (y.shape_raw ?? null)) errs.push(`hand${h}.shape_raw`);
      if (r2(x.score) !== y.score) errs.push(`hand${h}.score`);
      if (JSON.stringify((x.kp || []).map(([kx, ky]) => [r1(kx), r1(ky)])) !== JSON.stringify(y.kp)) errs.push(`hand${h}.kp`);
      if (x.bbox?.length && x.bbox.map(r1).join() !== y.bbox?.join()) errs.push(`hand${h}.bbox`);
    }
  }
  if (errs.length) roundingMismatch.push({ frame: i, video_time: b.video_time, errs });
}

// 只有整份导出被原样复现（①与④全 0）且原精度重放与页面全一致（②=0）时才给量化归因
const replicable = pageVsExport.length === 0 && roundingMismatch.length === 0;
const proven = replicable && unroundedVsPage.length === 0;
const provenFrames = proven ? exportReplayVsPage.map((s) => s.frame) : [];
const proof = {
  script: 'probe-export-quantized',
  createdAt: new Date().toISOString(),
  export: path.relative(ROOT, exportPath).replace(/\\/g, '/'),
  exportSha256,
  model: meta.model,
  paramsHash: meta.params_hash ?? null,
  pageParamsHash: livePageMeta?.params_hash ?? null,
  handDelegate: delegate,
  frames: n,
  skipped: 0,
  checks: {
    pageVsExport: pageVsExport.length,        // ① 应为 0
    unroundedVsPage: unroundedVsPage.length,  // ② 应为 0
    exportReplayVsPage: exportReplayVsPage.length, // ③ 取整帧重放与页面不一致的帧数
    roundingMismatch: roundingMismatch.length,     // ④ 应为 0
  },
  proven,
  provenFrames,
  provenDiffs: proven ? exportReplayVsPage : [],
  pageErrors: pageErrors.slice(0, 5),
  details: {
    pageVsExport: pageVsExport.slice(0, 20),
    unroundedVsPage: unroundedVsPage.slice(0, 20),
    roundingMismatch: roundingMismatch.slice(0, 20),
  },
};
await writeFile(outPath, JSON.stringify(proof, null, 2));

console.log('\n===== 结果 =====');
console.log(`① 页面当场 vs 导出 actions 不一致帧: ${pageVsExport.length}${pageVsExport.length ? '' : '（复现原导出）'}`);
for (const s of pageVsExport.slice(0, 10)) console.log(`  帧 ${s.frame} (${s.video_time}s): ${s.diffs.join(' | ')}`);
console.log(`② replay(原精度) vs 页面当场不一致帧: ${unroundedVsPage.length}${unroundedVsPage.length ? '' : '（离线规则与页面一致）'}`);
for (const s of unroundedVsPage.slice(0, 20)) console.log(`  帧 ${s.frame} (${s.video_time}s): ${s.diffs.join(' | ')}`);
console.log(`③ replay(导出取整帧) vs 页面当场不一致帧: ${exportReplayVsPage.length}`);
for (const s of exportReplayVsPage.slice(0, 20)) console.log(`  帧 ${s.frame} (${s.video_time}s): ${s.diffs.join(' | ')}`);
console.log(`④ 原精度按导出精度取整后 vs 导出帧不一致帧: ${roundingMismatch.length}`);
for (const s of roundingMismatch.slice(0, 10)) console.log(`  帧 ${s.frame} (${s.video_time}s): ${s.errs.join(' ')}`);
console.log(`\n${proven ? '✓ 已证实' : '✗ 未证实'}：${proven
  ? `③ 的 ${exportReplayVsPage.length} 帧全部为导出取整边界（原精度重放 0 差异）；provenFrames=[${provenFrames.join(',')}]`
  : '①/②/④ 有非 0 项，不能把差异归给取整（proven=false，provenFrames=[]）'}`);
console.log(`证明文件：${path.relative(ROOT, outPath)}`);
process.exit(proven ? 0 : 1);

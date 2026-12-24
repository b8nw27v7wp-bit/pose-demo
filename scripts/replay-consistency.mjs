#!/usr/bin/env node
// replay-consistency.mjs — 页面 vs 离线：逐帧对比导出时的 actions 与 evaluate.replay 的复算。
//
// 为什么需要它：`npm test` 只能证明「离线规则自己前后一致」，证明不了「离线复算 == 页面当场
// 判定」。导出里本来就带 actions/signals 快照（见 docs/frame-schema.md），拿它和
// evaluate.mjs 的 replay() 逐帧比，就能把「同一条规则在两条执行路径上漂移」变成可复现的数字。
//
// 用法：
//   node scripts/replay-consistency.mjs eval-data/incoming/xx.jsonl
//   node scripts/replay-consistency.mjs xx.jsonl --profile web/profiles/pilot-panel.json
//   node scripts/replay-consistency.mjs xx.jsonl --json --allow-diff
//
// 参数来源：导出首行 meta 里的 params（推荐，和页面当时用的完全一致）；旧导出没有
// meta.params 时必须显式给 --profile，否则默认参数会把差异全部算成「漂移」。
//
// 口径：
//   - 单人导出：比较 `actions` ↔ 扁平 timeline；
//   - 多人导出（`meta.export_mode="multi"`）：逐 `verdicts[]`（每人一条）对各自的
//     `timeline.tracks.get(track_id)`，不比较顶层 `actions`（它只是主目标副本）；
//   - posture 比较 `posture` ↔ `act.postureId`；flags 逐项（含 L/R 逐侧）；reps 逐项。
// 退出码：0 = 全一致（或 --allow-diff）；1 = 有差异 / 读不出来。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadFrames, replay } from '../web/test/evaluate.mjs';
import { profileParams, validateParams } from '../web/js/params.js';
import { stripBom } from '../web/test/frame-io.mjs';

const argv = process.argv.slice(2);
const positional = argv.filter((a) => !a.startsWith('--'));
const flags = new Map(argv.filter((a) => a.startsWith('--')).map((a) => {
  const [k, ...rest] = a.replace(/^--/, '').split('=');
  return [k, rest.length ? rest.join('=') : 'true'];
}));
const file = positional[0];
if (!file) {
  console.error('用法：node scripts/replay-consistency.mjs <frames.jsonl> [--profile <p.json>] [--json] [--allow-diff] [--limit N]');
  process.exit(1);
}
const limit = Number(flags.get('limit') || 0) || Infinity;
const json = flags.has('json');
const allowDiff = flags.has('allow-diff');
const profilePath = flags.get('profile') || null;

const frames = await loadFrames(file);
let params = frames.meta?.params || null;
let paramsSource = 'meta.params';
if (profilePath) {
  const raw = JSON.parse(stripBom(await readFile(profilePath, 'utf8')));
  params = profileParams(raw);
  validateParams(params, typeof raw.model === 'string' && raw.model ? raw.model : null);
  paramsSource = profilePath;
}
if (!params) {
  console.error(`${file}: 导出里没有 meta.params（旧版导出）；请用 --profile 指定页面当时用的 profile。`);
  process.exit(1);
}

const timeline = replay(frames, params);
const perSide = (k) => /(L|R)$/.test(k);
const tracks = timeline.tracks instanceof Map ? timeline.tracks : null;
const isMulti = frames.meta?.export_mode === 'multi' || !!tracks;
const out = {
  file: path.resolve(file),
  profile: frames.meta?.profile ?? null,
  paramsHash: frames.meta?.params_hash ?? null,
  paramsSource,
  exportMode: isMulti ? 'multi' : 'single',
  frames: frames.length,
  compared: 0,
  mismatches: 0,
  counts: { posture: 0, aggregateFlag: 0, sideFlag: 0, rep: 0, missing: 0 },
  classes: {},
  samples: [],
};
const bump = (key) => { out.classes[key] = (out.classes[key] || 0) + 1; };
const note = (i, f, kind, field, exported, replayed, tag = '') => {
  out.mismatches += 1;
  bump(`${tag}${kind} ${field} ${exported}->${replayed}`);
  if (out.samples.length < limit) {
    out.samples.push({
      frame: i, video_time: f.video_time ?? null, track: tag.trim() || null,
      kind, field, exported, replayed,
    });
  }
};

/** 比较一帧的页面 actions 快照与离线结果；tag 在多人口径里是 `#track `。 */
const compareActions = (exp, got, i, f, tag = '') => {
  if (!exp || !got) return;
  const post = exp.posture ?? null;
  const repPost = got.postureId ?? null;
  if (post !== repPost) {
    out.counts.posture += 1;
    note(i, f, 'posture', 'posture', String(post), String(repPost), tag);
  }
  for (const k of Object.keys(exp.flags || {})) {
    const a = !!exp.flags[k];
    const b = !!got.flags?.[k];
    if (a === b) continue;
    if (perSide(k)) out.counts.sideFlag += 1; else out.counts.aggregateFlag += 1;
    note(i, f, perSide(k) ? 'sideFlag' : 'aggregateFlag', k, String(a), String(b), tag);
  }
  for (const k of Object.keys(exp.reps || {})) {
    if (exp.reps[k] === got.reps?.[k]) continue;
    out.counts.rep += 1;
    note(i, f, 'rep', k, String(exp.reps[k]), String(got.reps?.[k]), tag);
  }
};

for (let i = 0; i < frames.length; i++) {
  const f = frames[i];
  if (!f) continue;
  if (isMulti) {
    // 多人导出：逐 verdict（每人一条）对各自的 track 时间线，不看顶层主目标——
    // 顶层 actions 只是主目标的副本，重复比较会把同一处差异算两遍。
    for (const v of Array.isArray(f.verdicts) ? f.verdicts : []) {
      if (!v || v.track_id === undefined) continue;
      const row = tracks?.get(v.track_id)?.[i];
      if (!row || row.empty) {
        out.counts.missing += 1;
        note(i, f, 'missing', `track ${v.track_id}`, 'verdict', 'no-replay', `#${v.track_id} `);
        continue;
      }
      out.compared += 1;
      compareActions(v, row.act, i, f, `#${v.track_id} `);
    }
  } else {
    const r = timeline[i];
    if (!f.actions || !r || r.empty) continue;
    out.compared += 1;
    compareActions(f.actions, r.act, i, f);
  }
}

// 0 个可比较帧不能算「一致」：多半是旧导出没有 actions/verdicts，或文件读错——
// 那是最典型的假绿（什么都没比，却报告通过）。
if (out.compared === 0) {
  out.error = isMulti
    ? '没有可比较的 verdicts（导出的 verdicts 为空或不是 multi 导出）'
    : '没有可比较的帧（导出缺少 actions 快照，或全是 empty 帧）';
}
out.ok = out.mismatches === 0 && !out.error;
if (json) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(`导出 ${out.file}`);
  console.log(`profile ${out.profile ?? '—'} · 参数来源 ${out.paramsSource} · 参数指纹 ${out.paramsHash ?? '—'}`);
  console.log(`口径 ${out.exportMode} · 可比较${isMulti ? '人帧' : '帧'} ${out.compared}`);
  if (out.error) {
    console.log(`✗ ${out.error}`);
  } else if (out.ok) {
    console.log(`✓ 页面 ${isMulti ? 'verdicts' : 'actions'} 与离线 replay 逐帧一致（posture / flags / reps）`);
  } else {
    console.log(`✗ ${out.mismatches} 处不一致：posture ${out.counts.posture} · `
      + `聚合 flag ${out.counts.aggregateFlag} · 逐侧 flag ${out.counts.sideFlag} · `
      + `计数 ${out.counts.rep}${out.counts.missing ? ` · 缺失 track ${out.counts.missing}` : ''}`);
    const classes = Object.entries(out.classes).sort((a, b) => b[1] - a[1]).slice(0, 12);
    for (const [k, n] of classes) console.log(`  ${n}× ${k}`);
    for (const s of out.samples) {
      console.log(`  帧 ${s.frame}${s.video_time != null ? `（${s.video_time.toFixed(2)}s）` : ''}`
        + `${s.track ? ` ${s.track}` : ''} ${s.kind} ${s.field}: 导出 ${s.exported} → 复算 ${s.replayed}`);
    }
    console.log('\n> 差异可能来自：导出与当前代码不是同一版本、--profile 与导出 meta.params 不同、'
      + '或导出精度损失（kp/kp_world 取整）。历史导出的规则变化（crouch/upper_upright）也会出现在这里。');
  }
}
process.exit(out.ok || allowDiff ? 0 : 1);

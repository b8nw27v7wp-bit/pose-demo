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
// 量化边界分栏（--quantized-proof / 默认自动读旁车）：
//   导出把 kp 取整到 0.1px、visibility/score/scale 取整到 0.01（app.js exportPerson/exportHand），
//   阈值边界帧会因此翻转。`scripts/probe-export-quantized.mjs` 用同一素材重放真页面、对比原精度帧，
//   写过证明文件 <name>.quantized-proof.json（proven=true + provenFrames + exportSha256）。
//   存在且 sha256 与当前导出一致时，这些帧上的差异计入 `quantizedDiff`（样本标 quantized），
//   其余计 `unexplained`；**只做归因分栏，不改 ok/退出码**（有差异仍为 1，要仅报告用 --allow-diff）。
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

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadFrames, replay } from '../web/test/evaluate.mjs';
import { profileParams, validateParams, paramsHash } from '../web/js/params.js';
import { stripBom } from '../web/test/frame-io.mjs';

const argv = process.argv.slice(2);
const positional = argv.filter((a) => !a.startsWith('--'));
const flags = new Map(argv.filter((a) => a.startsWith('--')).map((a) => {
  const [k, ...rest] = a.replace(/^--/, '').split('=');
  return [k, rest.length ? rest.join('=') : 'true'];
}));
const file = positional[0];
if (!file) {
  console.error('用法：node scripts/replay-consistency.mjs <frames.jsonl> [--profile <p.json>] [--quantized-proof=<proof.json>] [--no-quantized-proof] [--json] [--allow-diff] [--limit N]');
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
  validateParams(params, frames.meta?.model || (typeof raw.model === 'string' && raw.model ? raw.model : null));
  paramsSource = profilePath;
}
if (!params) {
  console.error(`${file}: 导出里没有 meta.params（旧版导出）；请用 --profile 指定页面当时用的 profile。`);
  process.exit(1);
}

// —— 已实证的导出量化边界证明（可选）----------------------------------------
const proofArg = flags.get('quantized-proof');
const proofPath = proofArg && proofArg !== 'true'
  ? path.resolve(proofArg)
  : flags.has('no-quantized-proof') ? null
    : `${file.replace(/\.jsonl$/i, '')}.quantized-proof.json`;
let quantizedProof = null;
let provenFrames = new Set();
if (proofPath) {
  try {
    const proof = JSON.parse(stripBom(await readFile(proofPath, 'utf8')));
    const fileSha = createHash('sha256').update(await readFile(file)).digest('hex');
    if (proof?.proven === true && Array.isArray(proof.provenFrames)
      && typeof proof.exportSha256 === 'string' && proof.exportSha256 === fileSha) {
      quantizedProof = {
        path: path.relative(process.cwd(), proofPath).replace(/\\/g, '/') || proofPath,
        provenFrames: proof.provenFrames.map(Number).filter(Number.isFinite),
      };
      provenFrames = new Set(quantizedProof.provenFrames);
    } else if (proofArg) {
      console.error(`⚠ 量化证明文件未证实或与当前导出 sha256 不一致，已忽略：${proofPath}`);
    }
  } catch (e) {
    if (proofArg) {
      console.error(`✗ 读不到量化证明文件 ${proofPath}：${e.message}`);
      process.exit(1);
    }
    /* 没有旁车证明文件：照常按未归因处理 */
  }
}

const timeline = replay(frames, params);
const perSide = (k) => /(L|R)$/.test(k);
const tracks = timeline.tracks instanceof Map ? timeline.tracks : null;
const isMulti = frames.meta?.export_mode === 'multi' || !!tracks;
const out = {
  file: path.resolve(file),
  profile: frames.meta?.profile ?? null,
  paramsHash: frames.meta?.params_hash ?? null,
  effectiveParamsHash: paramsHash(params, frames.meta?.model || null),
  paramsSource,
  exportMode: isMulti ? 'multi' : 'single',
  frames: frames.length,
  compared: 0,
  mismatches: 0,
  // 落在已实证量化边界帧（proof.provenFrames）上的差异数；unexplained = mismatches - quantizedDiff
  quantizedDiff: 0,
  unexplained: 0,
  quantizedProof: quantizedProof ? { path: quantizedProof.path, provenFrames: quantizedProof.provenFrames } : null,
  counts: { posture: 0, aggregateFlag: 0, sideFlag: 0, rep: 0, missing: 0 },
  classes: {},
  samples: [],
};
const bump = (key) => { out.classes[key] = (out.classes[key] || 0) + 1; };
const note = (i, f, kind, field, exported, replayed, tag = '') => {
  out.mismatches += 1;
  // 量化边界分栏只做归因标注，不改变 mismatches / ok / 退出码
  const quantized = provenFrames.has(i);
  if (quantized) out.quantizedDiff += 1;
  bump(`${tag}${kind} ${field} ${exported}->${replayed}`);
  if (out.samples.length < limit) {
    out.samples.push({
      frame: i, video_time: f.video_time ?? null, track: tag.trim() || null,
      kind, field, exported, replayed, ...(quantized ? { quantized: true } : {}),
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
  for (const k of new Set([...Object.keys(exp.flags || {}), ...Object.keys(got.flags || {})])) {
    const a = !!exp.flags?.[k];
    const b = !!got.flags?.[k];
    if (a === b) continue;
    if (perSide(k)) out.counts.sideFlag += 1; else out.counts.aggregateFlag += 1;
    note(i, f, perSide(k) ? 'sideFlag' : 'aggregateFlag', k, String(a), String(b), tag);
  }
  for (const k of new Set([...Object.keys(exp.reps || {}), ...Object.keys(got.reps || {})])) {
    if ((exp.reps?.[k] ?? 0) === (got.reps?.[k] ?? 0)) continue;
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
    const expHas = !!f.actions;
    const gotHas = !!(r && !r.empty);
    if (!expHas || !gotHas) {
      // 单边有判定/单边 empty 是真实不一致，不能像以前那样 continue 静默跳过。
      if (expHas !== gotHas) {
        out.counts.missing += 1;
        note(i, f, 'missing', 'person/presence', String(expHas), String(gotHas));
      }
      continue;
    }
    out.compared += 1;
    compareActions(f.actions, r.act, i, f);
  }
}

// 0 个可比较帧不能算「一致」：多半是旧导出没有 actions/verdicts，或文件读错——
// 那是最典型的假绿（什么都没比，却报告通过）。
if (out.compared === 0 && out.mismatches === 0) {
  out.error = isMulti
    ? '没有可比较的 verdicts（导出的 verdicts 为空或不是 multi 导出）'
    : '没有可比较的帧（导出缺少 actions 快照，或全是 empty 帧）';
}
out.ok = out.mismatches === 0 && !out.error;
out.unexplained = out.mismatches - out.quantizedDiff;
if (json) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(`导出 ${out.file}`);
  console.log(`profile ${out.profile ?? '—'} · 参数来源 ${out.paramsSource} · 导出指纹 ${out.paramsHash ?? '—'} · 回放生效指纹 ${out.effectiveParamsHash}`);
  if (quantizedProof) {
    console.log(`量化证明 ${quantizedProof.path} · 已实证量化边界帧 ${quantizedProof.provenFrames.join(',') || '（无）'}`);
  }
  console.log(`口径 ${out.exportMode} · 可比较${isMulti ? '人帧' : '帧'} ${out.compared}`);
  if (out.error) {
    console.log(`✗ ${out.error}`);
  } else if (out.ok) {
    console.log(`✓ 页面 ${isMulti ? 'verdicts' : 'actions'} 与离线 replay 逐帧一致（posture / flags / reps）`);
  } else {
    console.log(`✗ ${out.mismatches} 处不一致：posture ${out.counts.posture} · `
      + `聚合 flag ${out.counts.aggregateFlag} · 逐侧 flag ${out.counts.sideFlag} · `
      + `计数 ${out.counts.rep}${out.counts.missing ? ` · 缺失 track ${out.counts.missing}` : ''}`);
    if (out.quantizedDiff) {
      console.log(`  ↳ 其中 ${out.quantizedDiff} 处落在已实证的导出量化边界帧（quantizedDiff），`
        + `未归因 ${out.unexplained} 处：这些帧用原精度重放与页面 0 差异，按导出精度（kp 0.1px / vis·score·scale 0.01）取整后才翻转`
        + '（证据：scripts/probe-export-quantized.mjs → <name>.quantized-proof.json）');
    }
    const classes = Object.entries(out.classes).sort((a, b) => b[1] - a[1]).slice(0, 12);
    for (const [k, n] of classes) console.log(`  ${n}× ${k}`);
    for (const s of out.samples) {
      console.log(`  帧 ${s.frame}${s.video_time != null ? `（${s.video_time.toFixed(2)}s）` : ''}`
        + `${s.track ? ` ${s.track}` : ''} ${s.kind} ${s.field}: 导出 ${s.exported} → 复算 ${s.replayed}`
        + `${s.quantized ? ' [量化边界]' : ''}`);
    }
    console.log('\n> 差异可能来自：导出与当前代码不是同一版本、--profile 与导出 meta.params 不同、'
      + '或导出精度损失（kp/kp_world 取整）。历史导出的规则变化（crouch/upper_upright）也会出现在这里。');
  }
}
process.exit(out.ok || allowDiff ? 0 : 1);

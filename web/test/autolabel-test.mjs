// autolabel-test.mjs — R2 草稿标注工具的单测
// 运行：node web/test/autolabel-test.mjs
//
// 验证：区间合并/丢弃、计数周期合并、真实样例上的草稿内容，
// 以及「草稿自评全通过」——同一套规则生成的草稿，评估器必须判它全对。

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rangesFrom, repSessions, autolabelFrames, ARM_FLAGS, REPS } from './autolabel.mjs';
import { ARM_LABEL_ACTIONS, REP_UI_ACTIONS } from '../js/actions.js';
import { replay, evaluateClip } from './evaluate.mjs';
import { loadFrames } from './frame-io.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

// —— 1. 区间合并与丢弃 ——
console.log('\n[1] rangesFrom');
{
  const series = [
    { ts: 0, on: true }, { ts: 100, on: true },
    { ts: 200, on: false },
    { ts: 300, on: true }, { ts: 400, on: true },
    { ts: 500, on: false },
    { ts: 2000, on: true }, { ts: 2100, on: false },
  ];
  const merged = rangesFrom(series, { mergeMs: 500, minMs: 300 });
  check('≤mergeMs 的间隙合并', merged.length === 1 && merged[0][0] === 0 && merged[0][1] === 400,
    JSON.stringify(merged));
  const short = rangesFrom([{ ts: 0, on: true }, { ts: 100, on: false }], { mergeMs: 500, minMs: 300 });
  check('短于 minMs 的片段丢弃', short.length === 0);
  const kept = rangesFrom([
    { ts: 0, on: true }, { ts: 200, on: true }, { ts: 400, on: true }, { ts: 500, on: false },
  ], { mergeMs: 500, minMs: 300 });
  check('达到 minMs 的片段保留', kept.length === 1 && kept[0][1] === 400, JSON.stringify(kept));
  check('从未成立 → 空', rangesFrom([{ ts: 0, on: false }]).length === 0);
}

// —— 2. 计数周期 ——
console.log('\n[2] repSessions');
{
  const timeline = [
    { ts: 0, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 500, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 1000, act: { repPhase: { grasp: 'grasp' }, reps: { grasp: 1 } } },
    { ts: 2000, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 1 } } },
    { ts: 3000, act: { repPhase: { grasp: 'grasp' }, reps: { grasp: 2 } } },
  ];
  const split = repSessions(timeline, 'grasp', { mergeMs: 500, minMs: 300 });
  check('两次间隔大于 mergeMs → 两段', split.length === 2
    && split[0].count === 1 && split[1].count === 1, JSON.stringify(split));
  const merged = repSessions(timeline, 'grasp', { mergeMs: 1500, minMs: 300 });
  check('放宽 mergeMs → 合成一段，count 累加', merged.length === 1 && merged[0].count === 2,
    JSON.stringify(merged));
  const noReps = repSessions([{ ts: 0, act: null }], 'grasp');
  check('没有计数 → 空', Array.isArray(noReps) && noReps.length === 0);
  // 拿取用 PhaseSequence：reach（伸手）起步，grasp（合手）计数
  const gtl = [
    { ts: 0, act: { repPhase: { grasp: 'idle' }, reps: { grasp: 0 } } },
    { ts: 500, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 1000, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 1500, act: { repPhase: { grasp: 'grasp' }, reps: { grasp: 1 } } },
  ];
  const gs = repSessions(gtl, 'grasp', { mergeMs: 500, minMs: 300 });
  check('拿取按 reach→grasp 切出周期', gs.length === 1 && gs[0].count === 1
    && gs[0].start === 500 && gs[0].end === 1500, JSON.stringify(gs));

  // 主目标离场 >1s：状态机重建、计数归零。回来后的前 N 次拿取必须重新计入，
  // 不能因为 prevCount 还停在离场前的值而被当成「没增长」。
  const leave = [
    { ts: 0, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 500, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 1000, act: { repPhase: { grasp: 'grasp' }, reps: { grasp: 1 } } },
    { ts: 1500, act: { repPhase: { grasp: 'grasp' }, reps: { grasp: 2 } } },
    { ts: 2000, empty: true, act: null },
    { ts: 4500, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 5000, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 5500, act: { repPhase: { grasp: 'grasp' }, reps: { grasp: 1 } } },
  ];
  const back = repSessions(leave, 'grasp', { mergeMs: 500, minMs: 300 });
  check('离场后计数归零，回来后的第一次拿取仍进草稿',
    back.length === 2 && back[1].count === 1 && back[1].start === 4500 && back[1].end === 5500,
    JSON.stringify(back));

  // 没有 empty 行、但计数本身回退（段内重置）：同样要从 1 重新起算。
  const reset = [
    { ts: 0, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 500, act: { repPhase: { grasp: 'grasp' }, reps: { grasp: 1 } } },
    { ts: 1000, act: { repPhase: { grasp: 'reach' }, reps: { grasp: 0 } } },
    { ts: 1500, act: { repPhase: { grasp: 'grasp' }, reps: { grasp: 1 } } },
  ];
  const resetSessions = repSessions(reset, 'grasp', { mergeMs: 200, minMs: 300 });
  check('计数回退按归零处理（两次都能切出）', resetSessions.length === 2,
    JSON.stringify(resetSessions));
}

// —— 3. 合成样例上的草稿 ——
console.log('\n[3] sample.frames.json');
{
  const frames = await loadFrames(path.join(ROOT, 'eval-data/sample.frames.json'));
  const { segments, timeline } = autolabelFrames(frames, {});
  const by = (a) => segments.filter((s) => s.action === a);
  check('产出正例段', segments.length > 0, `n=${segments.length}`);
  check('含 stand', by('stand').length >= 1);
  check('鼓掌计数已下线：草稿不再生成 clap 段', by('clap').length === 0);
  check('含 armRaised', by('armRaised').length >= 1);
  check('绝不生成 none', by('none').length === 0);
  check('时间基为 ts 毫秒（样例无 video_time）',
    segments.every((s) => Number.isFinite(s.start) && Number.isFinite(s.end)), JSON.stringify(segments[0]));
  // 草稿自评：同一套规则 → 必须全通过
  const labels = { name: 'draft', segments };
  const evalTimeline = replay(frames, {});
  const res = evaluateClip(frames, labels, evalTimeline);
  const bad = res.segments.filter((s) => !s.pass);
  check('草稿自评全通过', bad.length === 0, bad.length ? JSON.stringify(bad.slice(0, 3)) : `${res.segments.length} 段`);
  check('timeline 与帧数一致', timeline.length === frames.length);
  // 动作清单必须从注册表派生：§12.7 新增的 5 个手臂动作与 grasp 曾在这里漏掉，
  // 导致 `npm run autolabel` 的草稿和 `evaluate --autolabel` 不是同一套动作。
  check('自动标注覆盖注册表里的每个手臂动作',
    ARM_LABEL_ACTIONS.every((a) => ARM_FLAGS.includes(a.flag)),
    `missing=${ARM_LABEL_ACTIONS.map((a) => a.flag).filter((f) => !ARM_FLAGS.includes(f))}`);
  check('自动标注覆盖注册表里的每个计数动作',
    REP_UI_ACTIONS.every((r) => REPS.includes(r.id)),
    `missing=${REP_UI_ACTIONS.map((r) => r.id).filter((id) => !REPS.includes(id))}`);

  // 裸数组可能是多行格式化的；按行解析会一行都认不出来，静默得到 0 帧。
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'pose-frames-'));
  try {
    const pretty = path.join(tmp, 'pretty.json');
    // 同时覆盖「多行裸数组」和「Windows 编辑器写入的 UTF-8 BOM」。
    await writeFile(pretty, `﻿${JSON.stringify(frames.slice(0, 3), null, 2)}\n`, 'utf8');
    const again = await loadFrames(pretty);
    check('多行裸数组（含 BOM）帧文件仍能读取', again.length === 3, `len=${again.length}`);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

#!/usr/bin/env node
// eval-bench.mjs — 评估器的大素材/重放次数基线（PLAN §20.4 G）。
//
// 只测「离线复算」这一层：合成帧（不涉及浏览器/模型），统计 replay / evaluateClip /
// summarize / toMarkdown 的耗时与内存。用来回答两个问题：
//   1. 单人 20000 帧、多人 6000 帧（导出上限）能不能在本地跑完；
//   2. --sweep（1 基准 + 4 变体）、--loso（每人一折，每折重放全部素材）的倍率是否可接受。
//
// 用法：
//   node scripts/eval-bench.mjs
//   node scripts/eval-bench.mjs --frames=20000 --persons=1 --segments=100
//   node scripts/eval-bench.mjs --frames=6000 --persons=2 --json

import { replay, evaluateClip, summarize, postureConfusion, armCooccurrence, toMarkdown } from '../web/test/evaluate.mjs';

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit === undefined ? dflt : Number(hit.split('=')[1]);
};
const framesN = arg('frames', 20000);
const personsN = Math.max(1, arg('persons', 1));
const segmentsN = arg('segments', 100);
const asJson = argv.includes('--json');
if (!(framesN > 0) || !(segmentsN >= 0)) {
  console.error('--frames 必须为正，--segments 不能为负');
  process.exit(1);
}

// 与 eval-test 同一套 13 点合成骨架（kp_format=mediapipe33 的内部子集）。
const STAND = [
  [100, 50, 1],
  [90, 100, 1], [110, 100, 1],
  [85, 150, 1], [115, 150, 1],
  [80, 200, 1], [120, 200, 1],
  [92, 220, 1], [108, 220, 1],
  [90, 300, 1], [110, 300, 1],
  [88, 380, 1], [112, 380, 1],
];
const shift = (kp, dx) => kp.map(([x, y, v]) => [x + dx, y, v]);
const person = (kp, trackId, dx = 0) => {
  const shifted = dx ? shift(kp, dx) : kp;
  const xs = shifted.map((p) => p[0]);
  const ys = shifted.map((p) => p[1]);
  return {
    track_id: trackId, kp_format: 'mediapipe33', kp: shifted,
    bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
    scale: 127, score: 0.92,
  };
};
const frames = Array.from({ length: framesN }, (_, i) => {
  const people = [];
  for (let t = 0; t < personsN; t++) people.push(person(STAND, t, t * 400));
  return {
    ts: i * 100, video_time: +(i / 10).toFixed(3), person_count: people.length,
    persons: people, signals: null, actions: null,
  };
});
// 标注：交替正例/反例，带 track（多人时每 track 各一套）。
const segments = [];
const span = Math.max(1, Math.floor(framesN / Math.max(1, segmentsN)));
for (let t = 0; t < (personsN > 1 ? personsN : 1); t++) {
  for (let s = 0; s < segmentsN; s++) {
    const start = s * span;
    const end = Math.min(framesN - 1, start + Math.max(1, Math.floor(span / 2)));
    const seg = s % 2 === 0
      ? { action: 'stand', startFrame: start, endFrame: end }
      : { action: '!sit', startFrame: start, endFrame: end };
    if (personsN > 1) seg.track = t;
    segments.push(seg);
  }
}
const labels = { name: 'bench', camera: 'front', subject: 'bench', segments };

const now = () => Number(process.hrtime.bigint()) / 1e6;
const mem = () => ({ heapUsedMB: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
  rssMB: +(process.memoryUsage().rss / 1048576).toFixed(1) });
const t0 = now();
const mem0 = mem();
const timeline = replay(frames);
const tReplay = now() - t0;
const mem1 = mem();
const t1 = now();
const clip = evaluateClip(frames, labels, timeline);
const tEval = now() - t1;
const t2 = now();
const rows = summarize([clip]);
const confusions = postureConfusion(timeline, labels, frames);
const arms = armCooccurrence(timeline);
const tSummary = now() - t2;
const t3 = now();
const md = toMarkdown({ mode: 'single', clips: [clip], totalFrames: framesN, summary: rows,
  confusion: { postures: confusions, arms }, gestures: null, temporal: null, gates: null });
const tReport = now() - t3;
const mem2 = mem();

const out = {
  frames: framesN, persons: personsN, segments: segments.length,
  timelineRows: timeline.length,
  ms: {
    replay: +tReplay.toFixed(1),
    evaluateClip: +tEval.toFixed(1),
    summarizeConfusion: +tSummary.toFixed(1),
    toMarkdown: +tReport.toFixed(1),
    total: +(tReplay + tEval + tSummary + tReport).toFixed(1),
  },
  // 重放倍率：--sweep = 基准 + 4 变体；LOSO 每折重放全部素材（fold 数 = subject 数）。
  estimateMs: {
    sweep5x: +(tReplay * 5).toFixed(0),
    loso2x: +(tReplay * 2).toFixed(0),
    loso5x: +(tReplay * 5).toFixed(0),
  },
  memory: { before: mem0, afterReplay: mem1, afterReport: mem2 },
  summaryRows: rows.length,
  markdownBytes: Buffer.byteLength(md, 'utf8'),
};
if (asJson) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(`帧 ${out.frames} · 人 ${out.persons} · 标注段 ${out.segments}`);
  console.log(`耗时(ms) replay ${out.ms.replay} · evaluateClip ${out.ms.evaluateClip} · `
    + `汇总/矩阵 ${out.ms.summarizeConfusion} · 报告 ${out.ms.toMarkdown} · 合计 ${out.ms.total}`);
  console.log(`重放倍率估计(ms) --sweep(5×) ${out.estimateMs.sweep5x} · LOSO 2 折 ${out.estimateMs.loso2x} · LOSO 5 折 ${out.estimateMs.loso5x}`);
  console.log(`内存(MB) 起始 heap/rss ${out.memory.before.heapUsedMB}/${out.memory.before.rssMB} · `
    + `replay 后 ${out.memory.afterReplay.heapUsedMB}/${out.memory.afterReplay.rssMB} · `
    + `报告后 ${out.memory.afterReport.heapUsedMB}/${out.memory.afterReport.rssMB}`);
}

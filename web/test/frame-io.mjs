// frame-io.mjs — 评估工具的共用输入（Node 专用）
// 兼容三种导出格式：{frames:[...]}、裸数组、JSONL（首行 meta）。

import { readFile } from 'node:fs/promises';

/** 去掉 Windows 编辑器常见的 UTF-8 BOM：JSON.parse 看到它会直接抛错。 */
export const stripBom = (s) => (s && s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s);

/**
 * 一行/一个对象是不是帧记录。以前只认 `ts`，只有 `video_time` 的帧（手写 fixture、
 * 个别导出后处理）会被静默丢掉，最终变成「0 帧」而不是报错。
 */
export const isFrameRecord = (o) => !!o && typeof o === 'object' && (
  typeof o.ts === 'number'
  || typeof o.video_time === 'number'
  || Array.isArray(o.verdicts)
  || Array.isArray(o.hands)
  // 主评估器一直认 persons（旧导出的帧一定有），合并口径时不能把它丢掉。
  // meta 行没有 persons，不会因此被当成帧。
  || Array.isArray(o.persons)
);

/**
 * 解析一份帧文件文本。**主评估器（eval/input.mjs）也走这里**，两套读取器不许再各写一份：
 * 之前 input.mjs 只认 `ts`/`persons`、frame-io 认 `ts`/`video_time`/`verdicts`/`hands`，
 * 同一份 JSONL 在 evaluate 与 headpose/ppe/handkp 下能读出不同的帧集。
 *
 * 返回 { frames, meta, kind }：
 *   kind='container' → meta 是整个容器（{frames:[...], model, fps…}）；
 *   kind='jsonl'     → meta 是首条 meta 行；
 *   kind='meta'      → 整份只有一个 meta 对象（0 帧，调用方可据此报「空导出」）；
 *   kind='array' / 'record' → 没有 meta。
 * 空文件、坏行都直接抛错并带文件名/行号：静默 0 帧会让指标凭空归零。
 */
export function parseFramesText(text, file = '') {
  const trimmed = stripBom(text).trim();
  // 空文件不能当 0 帧返回：调用方（autolabel / headpose / ppe / signal-compare）
  // 会把它读成「这份素材没有帧」，指标凭空变 0 或报告全绿，却没人知道文件是空的。
  if (!trimmed) throw new Error(`${file}: 空文件`);

  // 整份文件先按 JSON 试一次。裸数组可能是格式化成多行的（`[\n {...},\n ...\n]`），
  // 只按行解析会一行都认不出来，静默返回空数组（signal-compare/autolabel 就白跑了）。
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) return { frames: arr, meta: null, kind: 'array' };
    } catch { /* 不是整份数组：继续按 JSONL 处理 */ }
  }
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed);
      if (Array.isArray(obj)) return { frames: obj, meta: null, kind: 'array' };
      if (Array.isArray(obj.frames)) return { frames: obj.frames, meta: obj, kind: 'container' };
      if (Array.isArray(obj.records)) return { frames: obj.records, meta: obj, kind: 'container' };
      if (isFrameRecord(obj)) return { frames: [obj], meta: null, kind: 'record' };
      return { frames: [], meta: obj, kind: 'meta' };
    } catch {
      // 首行是 meta 的 JSONL：整份不是合法 JSON → 往下按行解析
    }
  }
  const frames = [];
  let meta = null;
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s) continue;
    let rec;
    try { rec = JSON.parse(s); } catch (e) {
      // 静默跳过坏行等于把截断/损坏的导出当成功：后面的行要么更少、要么错位，
      // 指标却照常出。明确报出行号，让坏文件变成可修的错误。
      throw new Error(`${file}: 第 ${i + 1} 行不是合法 JSON（${e.message}）`);
    }
    if (Array.isArray(rec)) frames.push(...rec);
    else if (rec && Array.isArray(rec.frames)) frames.push(...rec.frames);
    else if (rec && Array.isArray(rec.records)) frames.push(...rec.records);
    else if (isFrameRecord(rec)) frames.push(rec);
    else if (!meta && rec && typeof rec === 'object'
      && (rec.schema !== undefined || rec.frame_count !== undefined)) meta = rec;
  }
  return { frames, meta, kind: 'jsonl' };
}

export async function loadFrames(path) {
  return parseFramesText(await readFile(path, 'utf8'), path).frames;
}

export async function loadLabels(path) {
  const obj = JSON.parse(stripBom(await readFile(path, 'utf8')));
  return Array.isArray(obj) ? obj : (obj.segments || []);
}

/** 一帧的时间（毫秒）：优先 ts；video_time 是秒，转成毫秒补偿 */
export function frameTs(frame) {
  if (!frame || typeof frame !== 'object') return NaN;
  if (Number.isFinite(frame.ts)) return frame.ts;
  if (Number.isFinite(frame.video_time)) return frame.video_time * 1000;
  return NaN;
}

/**
 * 帧序列里的 video_time 是否单调递增（整份导出是否只有一次视频播放）。
 *
 * 页面默认循环播放上传的视频，frameLog 会把多次循环写进同一份导出：
 * video_time 每圈从 0 重来，而 ts 一直单调。这时「第 3 秒」在导出里有多个候选帧，
 * 用 startSec/endSec 标注会静默落到第一次循环——评估结果看着正常，实际评错了区间。
 * 各工具共用这个判定：非单调时必须退回 ts（start/end）或拒绝秒数标注。
 *
 * 规则：忽略 null / 非数值；只要出现后一帧 video_time < 前一帧就返回 false。
 * 没有任何 video_time 时返回 true（不适用，按 ts 处理）。
 */
export function videoTimeMonotonic(frames) {
  let prev = null;
  for (const f of frames || []) {
    const v = f && f.video_time;
    if (!Number.isFinite(v)) continue;
    if (prev !== null && v < prev) return false;
    prev = v;
  }
  return true;
}

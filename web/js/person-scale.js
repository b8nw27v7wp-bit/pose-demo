// person-scale.js — 检测层的尺度锚点与 bbox（纯函数，Node 可单测）
//
// 从 pose.js 抽出来：这两个函数不依赖 MediaPipe 运行时，但决定了
// persons[].scale / bbox 的口径，而手归属（multi.js）、设备 ROI、PPE 手框
// 都直接消费它们。放到独立模块后可以在 Node 测试里复现「髋不可见」等夹具。

import { IDX, MP_INDEX } from './kpt.js';

/** 检测层尺度/框的默认门限；app 会传已 resolve 的 signals 参数覆盖。 */
export const PERSON_DEFAULTS = {
  minHipVis: 0.4,       // 髋四点最低可见度（signals.minTorsoVis）
  minShoulderVis: 0.4,  // 肩线最低可见度；髋不可信时靠肩宽估尺度
  shoulderToTorso: 1.4, // 肩宽 → 躯干长的换算（signals.shoulderToTorso）
  bboxMinVis: 0.3,      // bbox 只取可见点；低于此值视为模型猜的点
};

/** 尺度锚点：肩中点与髋中点的像素距离（躯干长）。全部距离类信号都除以它。 */
export function torsoScalePx(kp) {
  const ls = kp[IDX.shoulder_L], rs = kp[IDX.shoulder_R];
  const lh = kp[IDX.hip_L], rh = kp[IDX.hip_R];
  const sx = (ls[0] + rs[0]) / 2, sy = (ls[1] + rs[1]) / 2;
  const hx = (lh[0] + rh[0]) / 2, hy = (lh[1] + rh[1]) / 2;
  return Math.hypot(sx - hx, sy - hy);
}

/**
 * 只由「可见且画面内」的点求 bbox。
 *
 * 旧实现取 33 点全量 min/max，抬手/折腿或被挡的腿会把框撑大，
 * 进而影响 tracker 的身高比、人物门的宽高比和手部 ROI。这里排除低可见度与出画点；
 * 可见点太少（人体大部分出画）时退回画面内点，再不行退回全量，保证 bbox 永远有效。
 */
export function visibleBBox(raw, w, h, minVis) {
  // RTMPose 等 COCO-17 后端把 17 点放进 33 槽位，非 COCO 槽为 null，这里跳过空槽
  const pts = (raw || []).filter(Boolean).map((p) => ({ x: p.x * w, y: p.y * h, v: p.visibility ?? 0 }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  const inFrame = pts.filter((p) => p.x >= -0.02 * w && p.x <= 1.02 * w
    && p.y >= -0.02 * h && p.y <= 1.02 * h);
  let use = inFrame.filter((p) => p.v >= minVis);
  if (use.length < 5) use = inFrame;
  if (!use.length) use = pts;
  if (!use.length) return [0, 0, 0, 0];
  const xs = use.map((p) => p.x);
  const ys = use.map((p) => p.y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * 检测层尺度：优先躯干长，但只在**髋可信**时用。
 *
 * 髋被设备挡住/出画时，Pose 给的髋点是猜的，肩-髋距离会忽大忽小，而 persons[].scale
 * 会被手归属、设备 ROI 与 PPE 手框直接消费（signals 里的兜底发生在更晚的层，来不及）。
 * 所以这里与 signals.js 同口径：髋可见度不足时改用肩宽 × shoulderToTorso；两者都不可信
 * 才退回躯干长并标 `torso_unverified`（scale_source 供导出排障）。
 *
 * @returns {{scale:number, source:'torso'|'shoulder'|'torso_unverified'|'degenerate'}}
 */
export function personScale(kp, raw, cfg = PERSON_DEFAULTS) {
  const ls = kp[IDX.shoulder_L], rs = kp[IDX.shoulder_R];
  const torso = torsoScalePx(kp);
  const shVis = Math.min(raw[MP_INDEX.shoulder_L]?.visibility ?? 0,
    raw[MP_INDEX.shoulder_R]?.visibility ?? 0);
  const hipVis = Math.min(raw[MP_INDEX.hip_L]?.visibility ?? 0,
    raw[MP_INDEX.hip_R]?.visibility ?? 0);
  if (hipVis >= cfg.minHipVis && torso > 5) return { scale: torso, source: 'torso' };
  const shoulderW = Math.hypot(ls[0] - rs[0], ls[1] - rs[1]);
  if (shVis >= cfg.minShoulderVis && shoulderW > 5) {
    return { scale: shoulderW * cfg.shoulderToTorso, source: 'shoulder' };
  }
  if (torso > 5) return { scale: torso, source: 'torso_unverified' };
  return { scale: 0, source: 'degenerate' };
}

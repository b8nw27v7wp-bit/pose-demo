// fit.mjs — 阈值分位拟合、profile 转换、帧率重采样。
// 从 evaluate.mjs 拆出（PLAN §19.9）；行为不变。
import { REP_IDS, POSTURE_IDS } from '../../js/actions.js';
import { videoTimeMonotonic } from '../frame-io.mjs';
import { resolveRange } from './replay.mjs';
import {
  timelineContext, parseSegment, segmentTrack, AUX_SEGMENT_ACTIONS, GESTURE, FLAG_IDS,
} from './metrics.mjs';

/** 可以拿来做分位拟合的动作集合：姿态 / 手臂 flag / 计数。 */
const FIT_ACTION_IDS = new Set([...POSTURE_IDS, ...FLAG_IDS, ...REP_IDS]);

// —— B 阶段：阈值分位拟合 -----------------------------------------------

const quantile = (arr, q) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))));
  return +s[i].toFixed(1);
};

/**
 * 每个信号按**标注动作段**分组给出分位（PLAN §12.3 B）。
 * 关键点：深蹲的下阈要取「蹲到底」那段的低分位，上阈取「站直」段的高分位；
 * 拿全体帧的分位去定阈值，等于把蹲和站混在一起，定出来的值没有意义。
 */
export function fitThresholds(labelsByClip, timelines, framesByClip) {
  const SIGNALS = {
    knee: (s) => s.knee_pick,
    elbow: (s) => s.elbow_pick,
    uprightness: (s) => s.uprightness,
    leg_vertical: (s) => s.leg_vertical,
    elev_L: (s) => s.armPose.elev_L,
    elev_R: (s) => s.armPose.elev_R,
    // 3D 抬臂角：接 RTMPose 等世界坐标不在髋心的适配器时，这条才是定阈值的依据
    elev_torso_L: (s) => s.armPose.elev_torso_L,
    elev_torso_R: (s) => s.armPose.elev_torso_R,
    reach_head_L: (s) => s.armPose.reach_head_L,
    reach_head_R: (s) => s.armPose.reach_head_R,
    reach_L: (s) => s.armPose.reach_L,
    reach_R: (s) => s.armPose.reach_R,
    // §12.7：前/侧平举的方位角阈值靠这一列拟合（只在手臂接近水平时有意义）
    azimuth_L: (s) => s.armPose.azimuth_L,
    azimuth_R: (s) => s.armPose.azimuth_R,
    // 身体方位角：背身/侧身的「手在身体前方」阈值（油样取样）按这一列拟合
    azimuth_body_L: (s) => s.armPose.azimuth_body_L,
    azimuth_body_R: (s) => s.armPose.azimuth_body_R,
    hands_close: (s) => s.armPose.hands_close,
  };

  const groups = new Map();   // `${action}/${signal}` → number[]
  const push = (key, v) => {
    if (!Number.isFinite(v)) return;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(v);
  };

  for (let i = 0; i < timelines.length; i++) {
    const timeline = timelines[i];
    const labels = labelsByClip[i];
    const frames = framesByClip[i];
    if (!labels || !frames) continue;
    // 多人素材：段声明的 track 决定取谁的时间线（缺省取段起点主目标，与 evaluateClip 同口径）。
    // 不看 track 会让 track 2 的段拿主目标的信号去定分位，拟合出的阈值用在错误的人身上。
    const tctx = timelineContext(timeline);
    for (const seg of labels.segments || []) {
      // 反例段不能用来定阈值：它描述的是「不该出现」的状态，不是动作本身的信号分布。
      // 混进来会把 P5/P95 拉向反例（例如 `!onHips` 里自然下垂的臂距）。
      const parsed = parseSegment(seg);
      if (parsed.sideError) continue;   // 写法错的段不参与分位，避免静默按聚合口径混进来
      if (!parsed.expect) continue;
      // 手势段与信号分位无关（它度量的是手型判定，不是姿态信号），跳过以免混进 gesture/… 桶
      if (parsed.action === GESTURE) continue;
      // head / ppe 段属于独立评估器；不跳过会把同一批帧混进 head/… 桶，污染分位表。
      if (AUX_SEGMENT_ACTIONS.has(parsed.action)) continue;
      // 只拟合真实动作。`abstain`（以及 none/noArm、未知动作名）是评估口径，不是动作：
      // `abstain` 的 expect=true 会漏过上面的反例过滤，生成 `abstain/…` 分位桶，
      // 把「看不清的帧」的信号分布当成某个动作的 P5/P95 去定阈值。
      if (!FIT_ACTION_IDS.has(parsed.action)) continue;
      let range;
      try { range = resolveRange(seg, frames); } catch { continue; }
      const picked = segmentTrack(seg, range, frames, tctx, timeline);
      if (picked.error) continue;   // 段声明了不存在的 track：跳过，不拿别人的信号拟合
      const rows = tctx.multi && picked.id != null ? (tctx.tracks.get(picked.id) || []) : timeline;
      // 计数段的分位同样要统计：深蹲下阈就看这一段里膝角的低分位
      const bucket = REP_IDS.includes(parsed.action) ? `${parsed.action}_baseline` : parsed.action;
      for (const r of rows) {
        if (r.empty || !r.sig || r.ts < range[0] || r.ts > range[1]) continue;
        for (const [name, get] of Object.entries(SIGNALS)) push(`${bucket}/${name}`, get(r.sig));
      }
    }
  }

  const out = {};
  for (const [key, vals] of [...groups.entries()].sort()) {
    out[key] = {
      n: vals.length,
      p5: quantile(vals, 0.05),
      p50: quantile(vals, 0.5),
      p95: quantile(vals, 0.95),
      min: quantile(vals, 0),
      max: quantile(vals, 1),
    };
  }
  return out;
}

// —— R4：分位 → profile 覆盖项 -------------------------------------------
// 拟合出来的分位还要「翻译」成参数路径，否则只能人工抄（PLAN §13 R4）。
// 这里只翻译有信号来源、方向明确的阈值；onHips/head/carry 的距离阈值与有符号方位角
// 没有对应的导出信号列，保持人工，报告里会列出来。

/** 少于这个样本量的分位不采用：10 帧以内定阈值等于对噪声过拟合。 */
export const FIT_MIN_SAMPLES = 10;

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function setParamPath(obj, dotted, value) {
  const parts = dotted.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!isPlainObj(cur[parts[i]])) cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

/** 分位表里取一个 bucket/signal；样本不足或分位缺失时返回 null。 */
function fitBucket(fit, bucket, signal) {
  const v = fit && fit[`${bucket}/${signal}`];
  if (!v || !(v.n >= FIT_MIN_SAMPLES)) return null;
  return Number.isFinite(v.p5) && Number.isFinite(v.p95) ? v : null;
}

/**
 * 把 fitThresholds() 的分位表转换成 profile 覆盖项。
 *
 * 方向约定（与 signals.js/actions.js 的比较方向一致）：
 * - 下限型（`> threshold` 才算成立）：取 P5 / P95 再往「更宽松」的方向留余量；
 * - 上限型（`< threshold` 才算成立）：取 P95 再往上留余量。
 * 余量 = 分位值 × margin（默认 10%，PLAN §13.4 的 10~15%）。
 *
 * @returns {{params: object, warnings: string[], sources: Array}}
 */
export function fitToParams(fit, { margin = 0.1 } = {}) {
  const params = {};
  const warnings = [];
  const sources = [];
  const m = (v) => Math.abs(v) * margin;
  const angle = (v) => Math.max(0, Math.min(180, Math.round(v)));
  // rep 的 up 是「高于它才算站起/伸直」；留到 180 会让计数永远等不到 up（角度极限是 180）
  const angleUp = (v) => Math.max(0, Math.min(175, Math.round(v)));
  const ratio = (v) => +Math.max(0, v).toFixed(3);
  const lower = (v) => v.p5 - m(v.p5);          // 下限型：往下放
  const upper = (v) => v.p95 + m(v.p95);        // 上限型：往上放

  const queried = new Set();
  const take = (bucket, signal) => {
    queried.add(`${bucket}/${signal}`);
    const v = fitBucket(fit, bucket, signal);
    if (!v) return null;
    sources.push({ key: `${bucket}/${signal}`, n: v.n, p5: v.p5, p95: v.p95 });
    return v;
  };
  const set = (path, value) => {
    if (!Number.isFinite(value)) return;
    setParamPath(params, path, value);
  };
  const pair = (label, down, up) => {
    if (!(down < up)) {
      warnings.push(`${label}：拟合后 down(${down}) >= up(${up})，已跳过，请人工看分位表`);
      return false;
    }
    return true;
  };

  // —— 姿态门限
  const standKnee = take('stand', 'knee');
  if (standKnee) set('actions.posture.stand.kneeGt', angle(lower(standKnee)));
  const sitKnee = take('sit', 'knee');
  if (sitKnee) {
    const gt = angle(lower(sitKnee));
    const lt = angle(upper(sitKnee));
    if (gt < lt) {
      set('actions.posture.sit.kneeGt', gt);
      set('actions.posture.sit.kneeLt', lt);
    } else {
      warnings.push(`sit：拟合后 kneeGt(${gt}) >= kneeLt(${lt})，已跳过`);
    }
  }
  const standUp = take('stand', 'uprightness');
  if (standUp) set('actions.posture.stand.uprightnessGt', ratio(lower(standUp)));
  const sitUp = take('sit', 'uprightness');
  if (sitUp) set('actions.posture.sit.uprightnessGt', ratio(lower(sitUp)));
  const standLv = take('stand', 'leg_vertical');
  if (standLv) set('actions.posture.stand.legVerticalGt', ratio(lower(standLv)));
  const sitLv = take('sit', 'leg_vertical');
  if (sitLv) set('actions.posture.sit.legVerticalLt', ratio(upper(sitLv)));

  // —— 计数：down 低、up 高；成对校验，避免拟合出永远触发不了的区间
  const clap = take('clap_baseline', 'hands_close');
  if (clap) {
    const down = ratio(lower(clap));
    const up = ratio(upper(clap));
    if (pair('clap', down, up)) {
      set('actions.reps.clap.down', down);
      set('actions.reps.clap.up', up);
    }
  }

  // —— 手臂：两侧信号要合起来看，不能各自拍脑袋
  // raised 是上限型（elev < raised）：取两侧**较低**的 P95。
  // 单臂举手时另一只手臂自然下垂（elev≈170），取 max 会把阈值抬到 180，
  // 于是「手放下」也满足 elev < 阈值，armRaised 几乎恒真。
  const elev = [take('armRaised', 'elev_torso_L'), take('armRaised', 'elev_torso_R')].filter(Boolean);
  if (elev.length) set('signals.arm.elevTorso.raised', angle(Math.min(...elev.map(upper))));
  // extend 是下限型（reach > minReach）：取两侧**较高**的 P5。
  // 单臂伸手时另一只手臂的 reach 只有自然下垂的 0.8 左右，取 min 会让它也越过阈值。
  const reach = [take('reaching', 'reach_L'), take('reaching', 'reach_R')].filter(Boolean);
  if (reach.length) set('signals.arm.extend.minReach', ratio(Math.max(...reach.map(lower))));

  // 有可用分位、但一个都翻译不了（例如当前试点只标了 operating / near_equipment）：
  // 必须明说，否则 --fit-out 会静默写出空 profile，看起来像「拟合好了」。
  // 用「够样本却没有被任何映射查询过的桶」判断，而不是 sources：未知动作根本不会进 take()。
  const usable = Object.keys(fit || {}).filter((k) => fit[k] && fit[k].n >= FIT_MIN_SAMPLES
    && Number.isFinite(fit[k].p5) && Number.isFinite(fit[k].p95));
  const untranslated = usable.filter((k) => !queried.has(k));
  if (!Object.keys(params).length && untranslated.length) {
    warnings.push(`没有可自动转换的阈值：${untranslated.length} 个分位桶不在 v1 映射里`
      + '（只覆盖 stand / sit / clap / armRaised / reaching），请人工按分位表填写');
  }

  return { params, warnings, sources };
}

// —— R4：帧率敏感性 -------------------------------------------------------

/**
 * 按目标帧率等间隔抽帧。
 *
 * 时间基的选择必须整份统一：有 `video_time` 且单调（单次播放）就用秒，
 * 否则（摄像头、循环/拖回素材）用 `ts`。混用会让间隔判断失真。
 * 保留首帧；不修改输入数组，返回的新数组带上 `meta`。
 */
export function resampleFrames(frames, fps) {
  const list = frames || [];
  const step = 1000 / fps;
  if (!(step > 0)) return list;
  const hasVideo = list.length > 0
    && list.every((f) => Number.isFinite(f && f.video_time))
    && videoTimeMonotonic(list);
  const timeOf = (f) => (hasVideo ? f.video_time * 1000 : f && f.ts);
  const out = [];
  let last = -Infinity;
  // 5% 的容差：video_time 常见三位小数、performance.now 也可能取整，
  // 目标帧率等于源帧率时 66ms 与 66.667ms 的差不应被当成「这一帧该丢」。
  const tol = step * 0.05;
  for (const f of list) {
    const t = timeOf(f);
    if (!Number.isFinite(t)) continue;
    // 首帧无条件保留
    if (!out.length || t - last >= step - tol) {
      out.push(f);
      last = t;
    }
  }
  out.meta = list.meta;
  return out;
}

/**
 * 从时间基估算源帧率（相邻帧间隔的中位数）。只用于报告提示，不参与抽帧。
 * 与 resampleFrames 用同一套时间基：有 `video_time` 且单调时用秒，否则用 `ts`。
 * 不足两帧或间隔非正时返回 null（不猜）。
 */
export function estimateFps(frames) {
  const list = frames || [];
  if (list.length < 2) return null;
  const hasVideo = list.every((f) => Number.isFinite(f && f.video_time))
    && videoTimeMonotonic(list);
  const timeOf = (f) => (hasVideo ? f.video_time * 1000 : f && f.ts);
  const deltas = [];
  let prev = null;
  for (const f of list) {
    const t = timeOf(f);
    if (!Number.isFinite(t)) continue;
    if (prev !== null && t > prev) deltas.push(t - prev);
    prev = t;
  }
  if (!deltas.length) return null;
  deltas.sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)];
  return median > 0 ? +(1000 / median).toFixed(1) : null;
}


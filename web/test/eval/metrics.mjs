// metrics.mjs — 段语义、指标、手势、混淆/共现、分组、时延与抖动。
// 从 evaluate.mjs 拆出（PLAN §19.9）；行为不变。
import {
  ARM_FLAG_IDS, ARM_ID_TO_FLAG, POSTURE_IDS, REP_IDS, AUX_LABEL_ACTIONS,
  ARM_SIDED_ACTIONS, SIDED_FLAG_IDS,
} from '../../js/actions.js';
import { SHAPE_IDS } from '../../js/handshape.js';
import { resolveParams } from '../../js/params.js';
import {
  personsFromFrame, primaryPerson, resolveRange, activeRanges, overlaps,
} from './replay.mjs';

// —— 评估单段素材 -------------------------------------------------------

// 动作清单全部来自 js/actions.js 的注册表，这里不再手抄。
// 手抄过一次：新增 bothHandsUp/handAtHead 时漏了，标注它们会得到「未知动作名」。
const FLAG_IDS = ARM_FLAG_IDS;
// 上下文事件不是「手臂动作」：near_equipment 只回答「人在设备旁」。
// noArm / none 的反例判定与 FP 归因都要把它排除，否则「站着不动但人在设备旁」
// 会被当成手臂误报，还会把 FP 记到 near_equipment 的精确率上。
const CONTEXT_FLAG_IDS = new Set(['nearEquipment']);
const ARM_ONLY_FLAG_IDS = FLAG_IDS.filter((f) => !CONTEXT_FLAG_IDS.has(f));
const anyArmFlag = (flags) => ARM_ONLY_FLAG_IDS.some((f) => !!flags?.[f]);

// —— 段语义：正例 / 反例 -------------------------------------------------
// PLAN §13 R1：没有反例语法，「站着没叉腰」就写不出来，手臂的 precision 永远测不了。

const NEG_PREFIX = '!';
const NO_ACTIVITY = 'none';
const NO_ARM = 'noArm';
const GESTURE = 'gesture';
// 辅助评估段：headpose-eval / ppe-eval 与主 labels 共用同一份文件（两条独立的评估线）。
// 主评估器不评这两类，必须跳过而不是报「未知动作名」——否则共用 labels 会被判成失败段，
// exit code 变成 2，报告里也会多出一条不是模型错的记录。
const AUX_SEGMENT_ACTIONS = new Set(AUX_LABEL_ACTIONS);
// 弃权段：信息不足时，正确行为是「不硬判」。
// 与 none 的区别：none 要求姿态和手臂都不出现（人不在场/完全无动作）；
// abstain 允许 upper_upright / upper_lean（上半身推断）与 posture=null，
// 只把 stand/sit/crouch 这类**确定姿态**和手臂动作算作「硬判」。
const ABSTAIN = 'abstain';
// 场景标签：back / occluded / lost_kp / upper_body / hands_only 等。
// 不做白名单——未来会有新场景；这里只负责归一化，报告按归一化后的字符串分组。
const SCENE_TAG_RE = /[\s-]+/g;

/**
 * 解析段的语义：
 *   action                   → 期望出现
 *   "!action" / expect:false → 期望不出现（反例）
 *   "none"                   → 姿态和手臂都不得出现（人不在场 / 完全无动作）
 *   "noArm"                  → 姿态不限，但不得出现任何手臂动作
 *   "abstain"                → 信息不足：不许出现确定姿态/手臂动作；upper_* 与 null 允许
 *   side: "L" / "R"          → 只看该侧；只对 actions.js 里 `sides: true` 的动作有效
 * `none` / `noArm` / `abstain` 本质是「按定义判定」，写 expect:true 也不改变。
 */
/** 标注里的动作名可以是 ARM_ACTIONS 的 id，也可以是内部 flag 名，两者都接受 */
const canonical = (action) => ARM_ID_TO_FLAG[action] || action;

// 逐侧 flag 名单从 actions.js 注册表派生（`sides: true`），不在评估器里再抄一份。
// 报错时列动作 id（标注用的写法），不是内部 flag 名。
const SIDED_FLAGS = new Set(SIDED_FLAG_IDS);
const SIDED_ACTION_IDS = ARM_SIDED_ACTIONS.map((a) => a.id);

/**
 * side 写法：L/left、R/right；any / 空 = 不分侧（沿用聚合口径）。
 * 非法值不静默当成 any——那会让「写错左右」看起来像「两侧都对」。
 */
export function normalizeSide(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === '' || s === 'any' || s === '*') return { side: null, error: null };
  if (s === 'l' || s === 'left') return { side: 'L', error: null };
  if (s === 'r' || s === 'right') return { side: 'R', error: null };
  return { side: null, error: `非法 side：${v}（应为 L / R / any）` };
}

/** side 只对逐侧动作有效；手势段要用 hand，不要用 side。 */
function sideIssue(action, side, sideError) {
  if (sideError) return sideError;
  if (!side) return null;
  if (action === GESTURE) return '手势段用 hand 指左右，不要写 side';
  if (!SIDED_FLAGS.has(action)) {
    return `动作 ${action} 没有逐侧输出，不能写 side（可用：${SIDED_ACTION_IDS.join(' / ')}）`;
  }
  return null;
}

export function parseSegment(seg) {
  let action = String(seg.action ?? '');
  let expect = seg.expect === undefined ? true : !!seg.expect;
  if (action.startsWith(NEG_PREFIX)) { action = action.slice(NEG_PREFIX.length); expect = false; }
  if (action === NO_ACTIVITY || action === NO_ARM) expect = false;
  // abstain 是「按定义判定」，不参与 ! 取反；写 expect:false 也仍是弃权段。
  if (action === ABSTAIN) expect = true;
  const { side, error: sideError } = normalizeSide(seg.side);
  return { action: canonical(action), expect, side, sideError };
}

/** 场景标签归一化：去空白/连字符、统一小写；数组去重保序。 */
export function normalizeScene(v) {
  const list = Array.isArray(v) ? v : (v == null || v === '' ? [] : [v]);
  const out = [];
  for (const item of list) {
    const tag = String(item ?? '').trim().toLowerCase().replace(SCENE_TAG_RE, '_').replace(/^_+|_+$/g, '');
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}

/** 段级场景标签 = 素材级标签 ∪ 段级标签（段可以补充，不能删素材级标签）。 */
export function mergeSceneLabels(clipScene, segScene) {
  const out = normalizeScene(clipScene);
  for (const tag of normalizeScene(segScene)) if (!out.includes(tag)) out.push(tag);
  return out;
}

// 确定姿态（站/坐/蹲）。upper_upright / upper_lean 是上半身推断，弃权段允许出现。
const DEFINITE_POSTURES = POSTURE_IDS.filter((id) => !id.startsWith('upper_'));

/**
 * 窗口里出现了哪些「硬判」：确定姿态、手臂动作、计数增量。
 * abstain 段用它判断是否正确弃权；`none`/`noArm` 的反例归因也复用同一口径。
 */
export function assertionsInRange(tline, range) {
  const postures = new Set();
  const flags = new Set();
  const reps = {};
  const prevReps = {};
  let frames = 0;
  let wrongFrames = 0;
  for (const r of tline || []) {
    if (!r) continue;
    const inRange = r.ts >= range[0] && r.ts <= range[1];
    if (inRange) frames++;
    if (r.empty || !r.act) continue;
    let bad = false;
    if (inRange) {
      const p = r.act.postureId;
      if (DEFINITE_POSTURES.includes(p)) { postures.add(p); bad = true; }
      for (const f of ARM_ONLY_FLAG_IDS) {
        if (r.act.flags?.[f]) { flags.add(f); bad = true; }
      }
      // 计数增量也是「硬判」，而且必须按帧计入 wrongFrames——
      // 以前只按段净增量算 reps、wrongFrames 不含计数，abstain 因乱计数失败时
      // 报告会显示“误断言率 0”，也看不到是哪个计数动作。
      for (const id of REP_IDS) {
        const n = r.act.reps?.[id];
        const was = prevReps[id] ?? 0;
        if (Number.isFinite(n) && n > was) {
          reps[id] = (reps[id] || 0) + (n - was);
          bad = true;
        }
      }
      if (bad) wrongFrames++;
    }
    for (const id of REP_IDS) {
      const n = r.act.reps?.[id];
      if (Number.isFinite(n)) prevReps[id] = n;
    }
  }
  const wrong = postures.size > 0 || flags.size > 0 || Object.keys(reps).length > 0;
  return {
    posture: postures.size ? [...postures][0] : null,
    postures: [...postures],
    flags: [...flags],
    reps,
    wrong,
    frames,
    wrongFrames,
  };
}

const modeOf = (list) => {
  const counts = new Map();
  for (const v of list) if (v) counts.set(v, (counts.get(v) || 0) + 1);
  let best = null;
  let bestN = 0;
  for (const [v, n] of counts) if (n > bestN) { best = v; bestN = n; }
  return best;
};

// 人工 scene 标签里能表示朝向的取值（scene 已归一化为小写）。
const SCENE_FACING_TAGS = ['front', 'back', 'left', 'right', 'side'];

/** 从段级 scene 标签里取人工朝向；front/back 优先于 left/right，side 最后。 */
export function sceneFacingOf(sceneTags) {
  const list = Array.isArray(sceneTags) ? sceneTags : [];
  for (const tag of SCENE_FACING_TAGS) if (list.includes(tag)) return tag;
  return null;
}

// side 与 left/right 是兼容的（侧对就是面向画面某一边）；其余必须完全一致。
const sameFacing = (a, b) => a === b
  || (a === 'side' && (b === 'left' || b === 'right'))
  || (b === 'side' && (a === 'left' || a === 'right'));

/**
 * 段级「条件分桶」：按信号状态给每段打标签，用来回答「准确率在哪一档画面下掉下去」。
 * 不需要人工标「丢点」——可见性/尺度/朝向本身就是可观测条件。
 *
 * 判定用**多数帧**（≥50%），只有 extrapolated 用「出现过」：外推是短时事件，
 * 出现一帧就该提示这段计数可能被冻结过。
 *
 * `sceneTags`（可选）是段上的人工 scene 标签。**朝向优先用人工标签**：
 * `signals.body.facing` 是模型输出，背身时 MediaPipe 可能把左右肩标反，
 * 这时模型和人工会一致地错成 front；拿模型朝向当条件会得出「背身段在正面桶里」。
 * 人工标签存在时以它为准，模型朝向与它矛盾时另记 `facing_conflict`（报告里单列），
 * 让「信号朝向不可信」可见，而不是静默采信模型。
 */
export function conditionTags(tline, range, params = {}, sceneTags = []) {
  const rows = [];
  for (const r of tline || []) {
    if (!r || r.ts < range[0] || r.ts > range[1] || r.empty || !r.sig) continue;
    rows.push(r);
  }
  if (!rows.length) return [];
  const frac = (fn) => rows.filter(fn).length / rows.length;
  const out = [];
  const facing = modeOf(rows.map((r) => r.sig.body?.facing).filter((v) => v && v !== 'unknown'));
  const sceneFacing = sceneFacingOf(sceneTags);
  if (sceneFacing) {
    out.push(`facing:${sceneFacing}`);
    if (facing && !sameFacing(sceneFacing, facing)) out.push('facing_conflict');
  } else if (facing) {
    out.push(`facing:${facing}`);
  }
  if (frac((r) => !Number.isFinite(r.sig.armPose?.elev_L)
    && !Number.isFinite(r.sig.armPose?.elev_R)) >= 0.5) out.push('wrist:missing');
  if (frac((r) => !(r.sig.vis?.hip >= 0.4)) >= 0.5) out.push('hip:low');
  if (frac((r) => !(r.sig.vis?.ankle >= 0.3)) >= 0.5) out.push('ankle:low');
  if (frac((r) => r.sig.legs_visible === false) >= 0.5) out.push('legs:unavailable');
  if (frac((r) => !!r.sig.scale_source && r.sig.scale_source !== 'torso') >= 0.5) out.push('scale:non_torso');
  if (rows.some((r) => r.sig.extrapolated_any)) out.push('extrapolated');
  let minAspect = 0.9;
  try { minAspect = resolveParams(params).signals.upperBody.minAspect; } catch { /* 默认 */ }
  if (frac((r) => {
    const bb = r.sig.bbox;
    if (!Array.isArray(bb) || bb.length < 4) return false;
    const bw = bb[2] - bb[0];
    const bh = bb[3] - bb[1];
    return bw > 0 && bh > 0 && bh < bw * minAspect;
  }) >= 0.5) out.push('bbox:wide');
  return out;
}

/** 某个动作在时间线上的逐帧真值序列。返回 null 表示不认识这个动作名。 */
function seriesOf(timeline, action, side = null) {
  if (POSTURE_IDS.includes(action)) {
    return timeline.map((r) => ({ ts: r.ts, on: !r.empty && r.act.postureId === action }));
  }
  if (FLAG_IDS.includes(action)) {
    // 逐侧：读 `${flag}L` / `${flag}R`。side 段声明的是「这一侧」，
    // 不能拿聚合 flag（另一侧抬着也会为真）代替。
    const flag = side ? `${action}${side}` : action;
    return timeline.map((r) => ({ ts: r.ts, on: !r.empty && !!r.act.flags[flag] }));
  }
  if (action === NO_ACTIVITY) {
    return timeline.map((r) => ({
      ts: r.ts,
      on: !r.empty && (!!r.act.postureId || anyArmFlag(r.act.flags)),
    }));
  }
  if (action === NO_ARM) {
    return timeline.map((r) => ({ ts: r.ts, on: !r.empty && anyArmFlag(r.act.flags) }));
  }
  return null;
}

// —— 手势（R7）：labels 认 gesture 段，指标按帧算 ---------------------------
// 为什么不走 seriesOf：手势不是动作层的布尔 flag，而是「这一帧这只手被判成什么」，
// 而且要先做归属与侧对门控，所以指标只能在帧上算，单独出一节，不混进按段汇总的表。

/** hand 写法宽松一点：L/Left/left、R/Right、any/空 */
function normGestureHand(h) {
  const s = String(h ?? 'any').trim().toLowerCase();
  if (s === '' || s === 'any') return 'ANY';
  if (s === 'l' || s === 'left') return 'L';
  if (s === 'r' || s === 'right') return 'R';
  return null;
}

/** 全量 person bbox（多人导出里是每个人一条；旧导出恒为 1 条）。 */
function personBoxes(frame) {
  return (frame && Array.isArray(frame.persons) ? frame.persons : [])
    .map((p) => (p && Array.isArray(p.bbox) && p.bbox.length >= 4 ? p.bbox : null))
    .filter(Boolean);
}

/** 手-人归属：手 bbox 中心落在 person bbox（各边留 5% 余量）内，才算这个人的手。 */
function insideBox(box, [x, y]) {
  const padX = (box[2] - box[0]) * 0.05;
  const padY = (box[3] - box[1]) * 0.05;
  return x >= box[0] - padX && x <= box[2] + padX && y >= box[1] - padY && y <= box[3] + padY;
}

// 两人框重叠、手恰好落在重叠区时，谁的手无法从几何上判定。
// 次近人 margin：手心到最近人中心与次近人中心的距离差 < 0.15×scale 就弃权。
// 不用固定像素：远景两个人的 scale 小，0.15×scale 也跟着变小，阈值随人走。
const OWNER_MARGIN = 0.15;

/**
 * 手 → 人归属（多人口径）。
 * 只在「手框中心落在 bbox 内」的人里选；两人都命中时按到各自 bbox 中心的距离，
 * 次近人必须比最近人远出 ≥0.15×scale，否则判为 ambiguous（弃权，不硬分给谁）。
 * @returns {{status:'ok'|'outside'|'ambiguous', track_id?:number}}
 */
function handOwner(h, persons) {
  const b = Array.isArray(h.bbox) && h.bbox.length >= 4 ? h.bbox : null;
  if (!b) return { status: 'outside' };
  const center = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  const cand = [];
  for (const p of persons || []) {
    const box = p.bbox;
    if (!Array.isArray(box) || box.length < 4) continue;
    if (!insideBox(box, center)) continue;
    const cx = (box[0] + box[2]) / 2;
    const cy = (box[1] + box[3]) / 2;
    cand.push({
      track_id: p.track_id,
      d: Math.hypot(center[0] - cx, center[1] - cy),
      scale: p.scale > 0 ? p.scale : null,
    });
  }
  if (!cand.length) return { status: 'outside' };
  cand.sort((a, b2) => a.d - b2.d);
  if (cand.length > 1) {
    const scale = cand[0].scale ?? cand[1].scale ?? 1;
    if ((cand[1].d - cand[0].d) / scale < OWNER_MARGIN) return { status: 'ambiguous' };
  }
  return { status: 'ok', track_id: cand[0].track_id };
}

/**
 * 只手 → 可判定状态（归属已确定之后）。优先级：侧对 > unknown > decided。
 *
 * 侧对（`orient.facing === 'edge'`）整帧不计入分母：手掌侧对镜头时手势分类本来就不可信，
 * 模型给没给答案都不该算对或算错（PLAN §R7 的「朝向门控」）。
 */
function handStateOf(h) {
  if (h.orient && h.orient.facing === 'edge') return { status: 'edge', shapes: [] };
  const shape = typeof h.shape === 'string' ? h.shape : null;
  if (!shape || shape === 'unknown' || !SHAPE_IDS.includes(shape)) {
    return { status: 'unknown', shapes: [] };
  }
  return { status: 'decided', shapes: [shape] };
}

const noHandState = () => ({ status: 'noHand', shapes: [] });

/** any = 任一侧；两侧都判不出时按 edge > unknown > unattributed > noHand 取原因 */
function mergeGestureSides(a, b) {
  if (a.status === 'decided' || b.status === 'decided') {
    const shapes = [...new Set([
      ...(a.status === 'decided' ? a.shapes : []),
      ...(b.status === 'decided' ? b.shapes : []),
    ])];
    return { status: 'decided', shapes };
  }
  for (const s of ['edge', 'unknown', 'unattributed']) {
    if (a.status === s || b.status === s) return { status: s, shapes: [] };
  }
  return noHandState();
}

/**
 * 画面里只有手（`hands_only` 帧）的统计。
 *
 * 这些帧没有人体，动作/姿态本来就不该判；能测的是「手部模型有没有把真人手检出来」、
 * 「手势判成 decided 还是 unknown/edge」。手势的 recall/precision 仍走 gestureSummary
 * （gestureFrames 对 hands_only 帧不做人-手归属），这里只报检测与弃权构成。
 */
export function handsOnlyStats(frames) {
  const out = {
    frames: 0, withHands: 0, hands: 0,
    decided: 0, unknown: 0, edge: 0,
    shapes: {}, sides: { L: 0, R: 0, unknown: 0 },
  };
  for (const f of frames || []) {
    if (!(f && f.hands_only)) continue;
    out.frames++;
    const list = Array.isArray(f.hands) ? f.hands.filter(Boolean) : [];
    if (list.length) out.withHands++;
    for (const h of list) {
      out.hands++;
      const st = handStateOf(h);
      out[st.status] = (out[st.status] || 0) + 1;
      for (const shape of st.shapes) out.shapes[shape] = (out.shapes[shape] || 0) + 1;
      const side = h.handedness === 'Left' ? 'L' : h.handedness === 'Right' ? 'R' : 'unknown';
      out.sides[side]++;
    }
  }
  return out;
}

/**
 * 整份素材的逐帧手势状态 + 归属统计。
 * 选边规则与 app.js 的 handState 完全一致：未知 handedness 不参与 L/R，同一侧取第一只。
 * `hasHands=false` 表示整份导出没有 hands 字段（旧版导出/手部模型没开）。
 *
 * @param {{track?: number|null}} opts
 *   track 指定时只看这个人被归属到的手（多人逐 track 评估）；
 *   缺省时看**面积最大的主目标**（旧单人导出只有一个人 → 结果与旧版逐位相同）。
 */
export function gestureFrames(frames, { track = null } = {}) {
  const states = [];
  const stats = {
    hands: 0, attributed: 0, unattributed: 0, multiPersonFrames: 0, noPersonFrames: 0,
    handsOnlyFrames: 0, handsOnlyHands: 0,
  };
  let hasHands = false;
  for (const f of frames || []) {
    const persons = personsFromFrame(f);
    const boxes = personBoxes(f);
    if (boxes.length > 1) stats.multiPersonFrames++;
    if (!boxes.length) stats.noPersonFrames++;
    const handsOnlyFrame = !!(f && f.hands_only);
    if (handsOnlyFrame) stats.handsOnlyFrames++;
    const main = primaryPerson(persons);
    const list = Array.isArray(f && f.hands) ? f.hands : null;
    if (list) hasHands = true;
    let L = noHandState();
    let R = noHandState();
    for (const h of list || []) {
      if (!h) continue;
      // hands_only 帧没有人体可归属：侧别直接采信模型输出，不做人-手归属。
      // 逐 track 评估时跳过（这些手不属于任何 track）。
      if (handsOnlyFrame) {
        if (track != null) continue;
        stats.hands++;
        stats.handsOnlyHands++;
        const st = handStateOf(h);
        if (h.handedness === 'Left') { if (L.status === 'noHand') L = st; }
        else if (h.handedness === 'Right') { if (R.status === 'noHand') R = st; }
        continue;
      }
      const own = handOwner(h, persons);
      // 指定 track：别人的手直接跳过（不进分母，也不算「未归属」——
      // 它可能归属得很好，只是不属于这次评估的人）。
      if (track != null && own.status === 'ok' && own.track_id !== track) continue;
      stats.hands++;
      let st;
      if (own.status !== 'ok') {
        // 框外 / 两人框重叠且分不清 → 未归属
        stats.unattributed++;
        st = { status: 'unattributed', shapes: [] };
      } else if (track == null && main && own.track_id !== main.track_id) {
        // 缺省主目标口径：别人的手算未归属（与旧版「手不在 boxes[0] 内」一致）
        stats.unattributed++;
        st = { status: 'unattributed', shapes: [] };
      } else {
        stats.attributed++;
        st = handStateOf(h);
      }
      if (h.handedness === 'Left') { if (L.status === 'noHand') L = st; }
      else if (h.handedness === 'Right') { if (R.status === 'noHand') R = st; }
    }
    states.push({ L, R, any: mergeGestureSides(L, R) });
  }
  return { states, stats, hasHands };
}

function gestureState(frameState, hand) {
  if (!frameState) return noHandState();
  if (hand === 'L') return frameState.L;
  if (hand === 'R') return frameState.R;
  return frameState.any;
}

/** none 段里的手势激活：按 shape 记帧数（一帧可以同时算两个 shape）。 */
function gestureActivations(frames, gf, range) {
  const out = {};
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!(f && f.ts >= range[0] && f.ts <= range[1])) continue;
    // hands_only 帧没有人，但手势仍在画面里：不能因为它没有 persons 就丢掉。
    if ((!f.persons || !f.persons.length) && !f.hands_only) continue;
    const st = gf.states[i];
    if (!st || st.any.status !== 'decided') continue;
    for (const shape of st.any.shapes) out[shape] = (out[shape] || 0) + 1;
  }
  return out;
}

/**
 * 单个手势段。
 * 正例：分母是「有可用判定」的帧（decided），段内命中率 ≥ minRatio（默认 0.5）算通过；
 * 反例：窗口内出现被否定的手势即 FP。
 * unknown / 侧对 / 未归属 / 未检出都是**弃权**，不进分母，但单独计数。
 */
function evalGestureSegment(seg, expect, range, frames, gf, ctx) {
  const hand = normGestureHand(seg.hand);
  const shape = typeof seg.shape === 'string' ? seg.shape : null;
  const minRatio = Number.isFinite(seg.minRatio) ? seg.minRatio : 0.5;
  const base = {
    type: 'gesture', action: GESTURE, hand: hand || String(seg.hand ?? 'any'),
    shape, expect, range, minRatio,
  };
  const failWith = (error) => ({ ...base, pass: false, error, fail: ctx });
  if (!hand) return failWith(`非法 hand：${seg.hand}（应为 L / R / any）`);
  if (!shape || !SHAPE_IDS.includes(shape)) {
    return failWith(`未知手势 shape：${seg.shape ?? '(缺失)'}（可用：${SHAPE_IDS.join(' / ')}）`);
  }
  if (!gf.hasHands) {
    return failWith('这份导出没有 hands 字段（手部模型未开或旧版导出），无法评估手势');
  }
  const stats = {
    decided: 0, hits: 0, active: 0, unknown: 0, edge: 0, unattributed: 0, noHand: 0,
  };
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!(f && f.ts >= range[0] && f.ts <= range[1])) continue;
    // 没有人就没有「这个人的手」——但 hands_only 帧本来就该评估手（没有人体可归属）。
    if ((!f.persons || !f.persons.length) && !f.hands_only) continue;
    const st = gestureState(gf.states[i], hand);
    if (st.status === 'decided') {
      stats.decided++;
      if (st.shapes.includes(shape)) {
        if (expect) stats.hits++;
        else stats.active++;
      }
    } else {
      stats[st.status]++;
    }
  }
  const pass = expect
    ? stats.decided > 0 && stats.hits / stats.decided >= minRatio
    : stats.active === 0;
  const r = {
    ...base, stats, want: expect ? shape : 0, got: expect ? stats.hits : stats.active, pass,
  };
  if (!pass) r.fail = ctx;
  if (expect && stats.decided === 0) r.reason = '段内没有可用的手部判定（unknown / 侧对 / 未归属 / 未检出）';
  return r;
}


/** 某计数动作在时间窗内的增量（用窗口前一帧做基线，避免跨段算错）。 */
function repDelta(timeline, action, range) {
  const inside = timeline.filter((r) => r.ts >= range[0] && r.ts <= range[1] && !r.empty);
  if (!inside.length) return 0;
  const base = timeline.filter((r) => r.ts < range[0] && !r.empty).pop();
  return inside[inside.length - 1].act.reps[action] - (base ? base.act.reps[action] : 0);
}

/** 时间窗内所有计数动作的非零增量。`none` 段用它把乱计数归到具体动作。 */
function repDeltas(timeline, range) {
  const out = {};
  for (const id of REP_IDS) {
    const n = repDelta(timeline, id, range);
    if (n > 0) out[id] = n;
  }
  return out;
}

/**
 * 一个时间段内**哪个**动作被误判成立（按帧计数，从多到少）。
 * 反例段必须能回答这个问题，否则误报只能记在 none 头上，
 * 各动作的 precision 永远是 1，等于没测精度（docs/eval.md 承诺的是归到动作）。
 */
function culprits(timeline, range, includePosture = true, includeContext = true) {
  const tally = new Map();
  for (const r of timeline) {
    if (r.empty || r.ts < range[0] || r.ts > range[1]) continue;
    if (includePosture && r.act.postureId) tally.set(r.act.postureId, (tally.get(r.act.postureId) || 0) + 1);
    for (const f of FLAG_IDS) {
      if (!includeContext && CONTEXT_FLAG_IDS.has(f)) continue;
      if (r.act.flags[f]) tally.set(f, (tally.get(f) || 0) + 1);
    }
  }
  return [...tally.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
}

// —— 失败区间的证据 -----------------------------------------------------
// 只说"这个动作没判出来"不够用：要知道当时信号在什么范围，
// 才能区分"信号根本没到阈值"和"阈值定错了"。

const SIGNAL_GETTERS = {
  knee: (s) => s.knee_pick,
  elbow: (s) => s.elbow_pick,
  uprightness: (s) => s.uprightness,
  leg_vertical: (s) => s.leg_vertical,
  // 蹲下实际用的是单腿竖直延伸（背身远侧腿常被挡）；两侧平均的 leg_vertical 只在 pick 缺失时兜底
  leg_vertical_pick: (s) => s.leg_vertical_pick,
  hip_knee_drop: (s) => s.hip_knee_drop,
  // 腿证据可信度：>0.3 时 legs_trusted=false、蹲下会弃权。失败区间必须能看见这一列。
  knee_above_hip_pick: (s) => s.knee_above_hip_pick,
  elev_L: (s) => s.armPose.elev_L,
  elev_R: (s) => s.armPose.elev_R,
  elev_torso_L: (s) => s.armPose.elev_torso_L,
  elev_torso_R: (s) => s.armPose.elev_torso_R,
  reach_L: (s) => s.armPose.reach_L,
  reach_R: (s) => s.armPose.reach_R,
  reach_head_L: (s) => s.armPose.reach_head_L,
  reach_head_R: (s) => s.armPose.reach_head_R,
  azimuth_L: (s) => s.armPose.azimuth_L,
  azimuth_R: (s) => s.armPose.azimuth_R,
  // 受试者自身方位角（0°=身体前方）：背身/侧身时油样取样「手在身前」看的是这一对
  azimuth_body_L: (s) => s.armPose.azimuth_body_L,
  azimuth_body_R: (s) => s.armPose.azimuth_body_R,
  body_yaw: (s) => s.body?.yaw,
  hands_close: (s) => s.armPose.hands_close,
  near_equipment_overlap: (s) => s.arm.near_equipment_overlap,
  wave_flips: (s) => Math.max(s.wave.L, s.wave.R),
  wave_amp: (s) => s.wave.amp,
};

/** 每个动作判定真正依赖的信号。报错时只打这几列，避免整张信号表淹没有用信息。 */
const SIGNALS_FOR = {
  stand: ['uprightness', 'knee', 'leg_vertical'],
  sit: ['knee', 'uprightness', 'leg_vertical'],
  // 蹲下：膝角（3D 优先）+ 单腿竖直延伸；背身时 2D 膝角会被压扁，失败区间里要能看出
  // 是 3D 没进来还是深度不够（hip_knee_drop）。leg_vertical 只作 pick 缺失时的兜底列。
  // knee_above_hip_pick 看「腿证据可信度」（>0.3 → legs_trusted=false，蹲下弃权）。
  crouch: ['knee', 'uprightness', 'leg_vertical_pick', 'leg_vertical', 'hip_knee_drop',
    'knee_above_hip_pick'],
  // 上半身姿态只凭躯干朝向判；没有腿证据，所以只看 uprightness。
  upper_upright: ['uprightness'],
  upper_lean: ['uprightness'],
  armRaised: ['elev_L', 'elev_R', 'elev_torso_L', 'elev_torso_R'],
  bothHandsUp: ['elev_L', 'elev_R', 'elev_torso_L', 'elev_torso_R', 'reach_L', 'reach_R'],
  waving: ['elev_L', 'elev_R', 'wave_flips', 'wave_amp'],
  crossed: ['hands_close', 'elev_L', 'elev_R'],
  onHips: ['reach_L', 'reach_R', 'hands_close'],
  armsOpen: ['elev_L', 'elev_R', 'reach_L', 'reach_R'],
  handAtHead: ['reach_head_L', 'reach_head_R'],
  // 油样取样：腕-鼻距离 + 3D 方位角（无 3D 时方位角为 NaN，退化成纯距离）。
  // 朝向门用的是受试者自身方位角（body_yaw 换算），背身/侧身时与相机方位角不同。
  oilSample: ['reach_head_L', 'reach_head_R', 'azimuth_body_L', 'azimuth_body_R', 'body_yaw'],
  // 放油取样：蹲/跪 + 双腕低于肩 + 两腕靠拢（signals.js 的 drain_*）。失败时看抬臂角
  // （是否低到肩下）、腕距与膝/直立度；缺这一项会回退到 uprightness/knee，
  // 等于把「手没放低/没靠拢」这类原因藏起来。
  drainSample: ['elev_L', 'elev_R', 'hands_close', 'knee', 'uprightness'],
  // §12.7：这 5 个动作靠「臂是否伸出 + 抬臂角/方位角」判定；手部开合状态不在信号层，
  // 但漏判时看这几列仍能判断是信号没到阈值还是手部没检出。
  reaching: ['reach_L', 'reach_R', 'elev_L', 'elev_R'],
  carrying: ['reach_L', 'reach_R'],
  pointing: ['reach_L', 'reach_R', 'elev_torso_L', 'elev_torso_R', 'azimuth_body_L', 'azimuth_body_R'],
  armFront: ['elev_torso_L', 'elev_torso_R', 'azimuth_body_L', 'azimuth_body_R'],
  armSide: ['elev_torso_L', 'elev_torso_R', 'azimuth_L', 'azimuth_R'],
  // 操作设备：ROI/设备框命中不是标量信号，失败时先用 reach/elev 判断「手是否伸出/抬高」；
  // 具体 gate（not_near/no_grip/...）仍在导出帧的 signals.operating_gate* 里。
  operating: ['reach_L', 'reach_R', 'elev_L', 'elev_R'],
  // 上下文事件：人体框与设备区域的重叠比例直接决定成立与否。
  nearEquipment: ['near_equipment_overlap'],
  grasp: ['reach_L', 'reach_R', 'elev_L', 'elev_R'],
  clap: ['hands_close'],
  [NO_ARM]: ['elev_L', 'elev_R', 'hands_close', 'reach_L', 'reach_R'],
};

const round1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

function sigStats(timeline, range, names) {
  const buckets = Object.fromEntries(names.map((n) => [n, []]));
  for (const r of timeline) {
    if (r.empty || !r.sig || r.ts < range[0] || r.ts > range[1]) continue;
    for (const n of names) {
      const v = SIGNAL_GETTERS[n]?.(r.sig);
      if (Number.isFinite(v)) buckets[n].push(v);
    }
  }
  const out = {};
  for (const [n, arr] of Object.entries(buckets)) {
    if (!arr.length) { out[n] = null; continue; }
    const s = [...arr].sort((a, b) => a - b);
    out[n] = { min: round1(s[0]), p50: round1(s[Math.floor(s.length / 2)]), max: round1(s[s.length - 1]) };
  }
  return out;
}

/** 区间在素材里的位置：帧序号 + 视频秒数（没有 video_time 时给相对首帧秒数）。 */
function rangeContext(frames, range) {
  const t0 = frames.length ? frames[0].ts : 0;
  let i0 = frames.findIndex((f) => f.ts >= range[0]);
  if (i0 < 0) i0 = Math.max(frames.length - 1, 0);
  let i1 = i0;
  for (let i = i0; i < frames.length && frames[i].ts <= range[1]; i++) i1 = i;
  const v0 = Number.isFinite(frames[i0]?.video_time) ? frames[i0].video_time : null;
  const v1 = Number.isFinite(frames[i1]?.video_time) ? frames[i1].video_time : null;
  return {
    frames: [i0, i1],
    sec: [
      Math.round(((range[0] - t0) / 1000) * 100) / 100,
      Math.round(((range[1] - t0) / 1000) * 100) / 100,
    ],
    video: (v0 !== null || v1 !== null) ? [v0, v1] : null,
  };
}

/**
 * 一段素材评估。labels.segments 每段声明：
 *   { action, start/startSec/startFrame..., count?, tol?, expect? }
 *   action 可以是姿态 id、手臂 flag、rep 名、`none`、`noArm`，或加 `!` 前缀表示反例。
 * 反例段的 pass = 整个窗口内都没有出现该动作。
 */
/** 多人 replay 的时间线上下文。旧单人 replay 返回的扁平数组没有 tracks。 */
function timelineContext(timeline) {
  const tracks = timeline && timeline.tracks instanceof Map ? timeline.tracks : null;
  return {
    tracks,
    multi: !!tracks,
    primaryTrack: (timeline && Array.isArray(timeline.primaryTrack)) ? timeline.primaryTrack : null,
    uidToTrack: (timeline && timeline.uidToTrack instanceof Map) ? timeline.uidToTrack : null,
  };
}

/** 段起点所在的帧下标（没有正好命中时取最后一个更早的帧）。 */
function frameIndexAt(frames, ts) {
  let idx = -1;
  for (let i = 0; i < frames.length; i++) {
    if (frames[i] && frames[i].ts <= ts) idx = i;
    else break;
  }
  return idx < 0 ? 0 : idx;
}

/**
 * 这一段该看哪个 track：
 *   seg.track 显式给出 → 用它（导出里没有就报错，不静默退回主目标）；
 *   缺省 → 段起点处面积最大的主目标（旧单人数据只有一个 track，结果不变）。
 */
function segmentTrack(seg, range, frames, tctx, fallbackTimeline) {
  if (!tctx.multi) {
    // 单人数据：允许 label 写 track 做校验，但评估口径仍是唯一的那个 track。
    if (seg.track === undefined || seg.track === null) return { id: null };
    const want = Number(seg.track);
    if (!Number.isFinite(want)) return { error: `非法 track：${seg.track}` };
    const row = fallbackTimeline.find((r) => !r.empty);
    // 整份素材一帧都没检出：track 无从校验。既可能是 label.track 写错，也可能是模型全漏，
    // 关键点层分不出来；继续按 FN 计，但把「无法校验」带到结果与报告里，别让它看起来像校验过。
    if (!row) return { id: null, unverified: true };
    const actual = row?.person?.track_id;
    const actualUid = row?.person?.track_uid;
    // 旧导出没有 person；单人素材只有一个 track，按 0 处理（与 persons[0].track_id 一致）。
    // 写 uid 也接受（与多人口径一致），但单人素材里 id/uid 指的都是同一个人。
    if (actual !== undefined && actual !== want && actualUid !== want) {
      return {
        error: `导出里没有 track ${want}（单人素材只有 track_id ${actual}`
          + `${actualUid != null ? ` / uid ${actualUid}` : ''}）`,
      };
    }
    return { id: null };
  }
  if (seg.track !== undefined && seg.track !== null && seg.track !== '') {
    const want = Number(seg.track);
    if (!Number.isFinite(want)) return { error: `非法 track：${seg.track}` };
    // uid 优先（跨 id 稳定，与 ppe-eval 同口径），找不到再退回 track_id。
    let id = tctx.uidToTrack?.get(want) ?? null;
    if (id == null && tctx.tracks.has(want)) id = want;
    if (id == null) return { error: `导出里没有 track ${want}（按 uid 优先、再按 track_id 查）` };
    return { id };
  }
  const idx = frameIndexAt(frames, range[0]);
  // 函数级声明：seg.track 分支里的 let id 只在块内可见，这里若直接赋值会在 ESM
  // 严格模式下抛 ReferenceError（多人导出 + 段不写 track，文档里 track 是可选字段）。
  let id = tctx.primaryTrack?.[idx] ?? null;
  if (id == null) {
    // 段起点没有人：往前找最近一帧的主目标；整份素材都没人就退回任意一个 track
    for (let i = idx; i >= 0 && id == null; i--) id = tctx.primaryTrack?.[i] ?? null;
    if (id == null) id = [...tctx.tracks.keys()][0] ?? null;
  }
  if (id == null || !tctx.tracks.has(id)) return { error: '导出里没有任何可判定的 track' };
  return { id };
}

/** 段区间 → 「1.00–3.00s」；基准取素材首帧 ts，便于和标注时的秒数对照。 */
function rangeSecondsText(range, baseTs) {
  return `${((range[0] - baseTs) / 1000).toFixed(2)}–${((range[1] - baseTs) / 1000).toFixed(2)}s`;
}

/**
 * 正例 / 反例时间重叠校验。
 *
 * recall 要求窗口里「出现」、precision 要求窗口里「不出现」；同一动作（多人再分 track、
 * 逐侧再分 side）在同一时间窗里两者都成立时，recall 与 precision 的分母互相矛盾。
 * 这里只产出警告，不改变任何指标计算——标注问题不能悄悄改数，但必须在报告顶部可见。
 */
function overlapWarnings(results, clipName, baseTs, multi) {
  const groups = new Map();
  for (const r of results) {
    if (r.type !== 'state') continue;
    const key = [r.action, multi ? (r.track ?? '') : '', r.side ?? ''].join('\u0000');
    if (!groups.has(key)) {
      groups.set(key, { action: r.action, track: r.track, side: r.side, pos: [], neg: [] });
    }
    const g = groups.get(key);
    (r.expect ? g.pos : g.neg).push(r.range);
  }
  const out = [];
  for (const g of groups.values()) {
    for (const p of g.pos) {
      for (const n of g.neg) {
        // 端点相接不算重叠：正例 1–3s、反例 3–4s 是合法的相邻标注。
        if (!(p[0] < n[1] && n[0] < p[1])) continue;
        const where = [
          multi && g.track != null ? `track ${g.track}` : null,
          g.side ? `side ${g.side}` : null,
        ].filter(Boolean).join('、');
        out.push(`素材「${clipName}」：动作 ${g.action}${where ? `（${where}）` : ''} 的正例段 `
          + `${rangeSecondsText(p, baseTs)} 与反例段 ${rangeSecondsText(n, baseTs)} 重叠，`
          + 'recall/precision 口径不成立');
      }
    }
  }
  return out;
}

export function evaluateClip(frames, labels, timeline, opts = {}) {
  const segments = labels.segments || [];
  const span = frames.length ? frames[frames.length - 1].ts - frames[0].ts : 0;
  const tctx = timelineContext(timeline);
  const clipScene = normalizeScene(labels.scene);

  const results = [];
  // 与 results 平行保存原始 segment：head/ppe 辅助段会被跳过，不能再按 segments[i] 回取，
  // 否则混排 labels 时后面所有段的 scene / conditions 都会错位。
  const resultSegments = [];
  // 逐帧手势状态：只在这份素材真的标了手势/none 时才算。多人按 track 各缓存一份。
  const gfByTrack = new Map();
  const gestures = (track = null) => {
    const key = track == null ? '__primary__' : track;
    if (!gfByTrack.has(key)) gfByTrack.set(key, gestureFrames(frames, { track }));
    return gfByTrack.get(key);
  };
  for (const seg of segments) {
    const { action, expect, side, sideError } = parseSegment(seg);
    const push = (r) => { results.push(r); resultSegments.push(seg); };
    // head / ppe 段归各自的评估器；主评估器不看，也不把它算成失败。
    if (AUX_SEGMENT_ACTIONS.has(action)) continue;
    const range = resolveRange(seg, frames);
    const ctx = rangeContext(frames, range);
    const sideErr = sideIssue(action, side, sideError);
    if (sideErr) {
      push({
        type: 'unknown', action, expect, range, pass: false,
        error: sideErr, fail: ctx,
        ...(side ? { side } : {}),
        ...(tctx.multi ? { track: seg.track ?? null } : {}),
      });
      continue;
    }
    const picked = segmentTrack(seg, range, frames, tctx, timeline);
    if (picked.error) {
      push({
        type: 'unknown', action, expect, range, pass: false,
        error: picked.error, fail: ctx,
        ...(side ? { side } : {}),
        ...(tctx.multi ? { track: seg.track ?? null } : {}),
      });
      continue;
    }
    const track = picked.id;
    const trackExtra = {
      ...(tctx.multi ? { track } : {}),
      ...(side ? { side } : {}),
      ...(picked.unverified ? { trackUnverified: true } : {}),
    };
    // 该 track 的逐帧时间线（与 frames 逐下标对齐；缺席帧是 empty）。
    const tline = tctx.multi && track != null ? tctx.tracks.get(track) : timeline;

    if (action === GESTURE) {
      push({ ...evalGestureSegment(seg, expect, range, frames, gestures(track), ctx), ...trackExtra });
      continue;
    }

    if (action === ABSTAIN) {
      // 信息不足时的正确行为：不出现确定姿态 / 手臂动作 / 计数。
      // upper_upright / upper_lean 是上半身推断，允许出现（否则「上半身构图」永远过不了）。
      const a = assertionsInRange(tline, range);
      const r = {
        type: 'abstain', action: ABSTAIN, expect: true, range,
        pass: !a.wrong, asserted: a, frames: a.frames,
        ...trackExtra,
      };
      if (a.wrong) {
        r.fail = {
          ...ctx,
          signals: sigStats(tline, range, ['uprightness', 'knee']),
          falseAlarms: [
            ...a.postures,
            ...a.flags,
            ...Object.entries(a.reps).map(([k, n]) => `${k}×${n}`),
          ],
        };
      }
      push(r);
      continue;
    }

    if (REP_IDS.includes(action)) {
      // 计数类：正例比较增量与期望次数；反例（!clap）期望 0，多出来的都算 FP。
      // 反例只要求「窗口内没有新增」：计数器在窗口内被重置（主目标丢失/换 track）时
      // got 可能为负，负增量不是误报，不能因为 |got| > 0 判失败。
      const got = repDelta(tline, action, range);
      const want = expect ? (seg.count ?? 1) : 0;
      const tol = seg.tol ?? (expect ? 1 : 0);
      const pass = expect ? Math.abs(got - want) <= tol : got <= 0;
      const r = { type: 'rep', action, expect, range, want, got, pass, ...trackExtra };
      if (!pass) r.fail = { ...ctx, signals: sigStats(tline, range, SIGNALS_FOR[action]) };
      push(r);
      continue;
    }

    const series = seriesOf(tline, action, side);
    if (!series) {
      push({
        type: 'unknown', action, expect, range, pass: false,
        error: `未知动作名 ${action}`, fail: ctx, ...trackExtra,
      });
      continue;
    }

    const intervals = activeRanges(series);
    const hits = intervals.filter((r) => overlaps(r, range));
    const hit = hits.length > 0;
    // none 声称「什么都不该发生」，所以窗口内的计数增量也要算误报。
    // 手臂反例（!onHips）不背这个锅：它只声明手臂状态，不声明有没有深蹲。
    const repFalseAlarms = action === NO_ACTIVITY ? repDeltas(tline, range) : null;
    const repViolated = !!repFalseAlarms && Object.values(repFalseAlarms).some((n) => n > 0);
    const pass = expect ? hit : (!hit && !repViolated);
    const r = { type: 'state', action, expect, range, want: expect, got: hit, pass, ...trackExtra };
    if (repFalseAlarms) r.repFalseAlarms = repFalseAlarms;
    // none 声称「什么都不该发生」：窗口里被判定出来的手势也算误报。
    // 只记 FP、不改变 none 段本身的通过条件——手势的 precision 才是它的归宿。
    if (action === NO_ACTIVITY) {
      const g = gestureActivations(frames, gestures(track), range);
      if (Object.keys(g).length) r.gestureFalseAlarms = g;
    }
    // 事件时延：标签起点 → 该动作在段内第一次为真。段开始时已经为真则记 0。
    // 只对通过的正例有意义：漏判没有"首次为真"，反例不设起点。
    if (expect && hit) r.latencyMs = Math.max(0, hits[0][0] - range[0]);

    if (!pass) {
      r.fail = {
        ...ctx,
        signals: sigStats(tline, range, SIGNALS_FOR[action] || ['uprightness', 'knee']),
      };
      if (expect) {
        // 漏判：当时实际判成了什么，比「没出现」更有信息量（常见是串判到相邻姿态）
        r.fail.observed = culprits(tline, range, true);
      } else if (action === NO_ACTIVITY) {
        // none 声称「什么都不该发生」：所有在跳的动作/姿态都算误报；
        // 但 near_equipment 是上下文，不是「动作」。
        r.fail.falseAlarms = culprits(tline, range, true, false);
      } else if (action === NO_ARM) {
        // noArm 只追究手臂，站立与上下文事件都不算它的错
        r.fail.falseAlarms = culprits(tline, range, false, false);
      } else {
        // 单动作反例（!onHips）：只有它自己算误报。
        // 把同时成立的 stand 也记成 FP，会把 stand 的 precision 一起拉低 —— 那并不是 stand 判错了。
        r.fail.falseAlarms = [action];
      }
    }

    push(r);
  }

  // 场景标签与条件桶：所有段都带，报告按标签分组，也用来回答
  // 「准确率在哪一档可见性/朝向下掉下去」。unknown 段的 range 可能非法，跳过条件计算。
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const seg = resultSegments[i];
    r.scene = mergeSceneLabels(clipScene, seg?.scene);
    if (r.type === 'unknown') continue;
    const tline = tctx.multi && r.track != null ? (tctx.tracks.get(r.track) || timeline) : timeline;
    // 人工 scene 里的朝向优先于信号朝向（见 conditionTags）：背身时 MediaPipe 可能把
    // 左右肩标反，模型 body.facing 会和人工标签矛盾；冲突记 facing_conflict。
    r.conditions = conditionTags(tline, r.range, opts.params || {}, r.scene);
  }

  // 每个动作在整段素材里的「状态段数」（off→on 次数），用于抖动统计。
  // 与标注无关：只统计模型自己报了多少次，所以没标注的动作也能看出抖不抖。
  // 多人时逐 track 各数一遍再相加——扁平 timeline 是「每帧主目标」，面积排序一变
  // 主目标就换人，会把两个人的状态拼成一条，翻转次数虚高。
  const activitySources = tctx.multi ? [...tctx.tracks.values()] : [timeline];
  const activity = {};
  for (const id of [...POSTURE_IDS, ...FLAG_IDS]) {
    activity[id] = activitySources.reduce((n, tl) => n + activeRanges(seriesOf(tl, id)).length, 0);
  }

  const handsonly = handsOnlyStats(frames);
  // 整份素材有没有检出过一个人：0 检出时所有段只能按 FN/弃权计，track 标注也无从校验，
  // 报告必须显式说清楚，否则「模型全漏」和「label.track 写错」看起来一模一样。
  const detectedFrames = timeline.reduce((n, r) => n + (r && !r.empty ? 1 : 0), 0);
  const clipName = labels.name || labels.clip || '(未命名)';
  // 正例/反例时间重叠：同一动作在同一窗口里既要求出现、又要求不出现，口径不成立。
  // 指标照原样算（不偷偷改数），但把标注问题作为警告带到报告顶部。
  const warnings = overlapWarnings(results, clipName, frames[0]?.ts ?? 0, tctx.multi);
  // 整段 0 检出时，反例段「通过」只是因为什么都没检出，不能当 precision 的证据。
  // 只标 state 反例段；正例照常记 FN（模型全漏就是全漏，不因标注而豁免）。
  if (frames.length > 0 && detectedFrames === 0) {
    for (const r of results) {
      if (r.type === 'state' && !r.expect) {
        r.uninformative = true;
        r.note = '整段 0 检出：反例通过不代表判别正确，不计入 precision';
      }
    }
  }
  // 人·秒：多人素材的抖动率要以「人·分钟」为分母，否则两个人各抖一次被算成同一段时间里
  // 抖了两次，跨素材（1 人 / 2 人）比较时直接翻倍。按每个 track 的在场帧占比折算。
  const person_s = tctx.multi
    ? +[...tctx.tracks.values()].reduce((s, rows) => {
      if (!rows.length) return s;
      const present = rows.reduce((n, r) => n + (r && !r.empty ? 1 : 0), 0);
      return s + (present / rows.length) * span / 1000;
    }, 0).toFixed(2)
    : null;
  return {
    clip: labels.name || labels.clip || null,
    camera: labels.camera ?? null,
    subject: labels.subject ?? null,
    lighting: labels.lighting ?? null,
    note: labels.note ?? null,
    // 素材级场景标签（段级标签在 segments[].scene 里，最终以两者并集为准）。
    scene: clipScene,
    frames: frames.length,
    duration_s: +(span / 1000).toFixed(2),
    detectedFrames,
    ...(person_s !== null ? { person_s } : {}),
    activity,
    // 只有真的出现 hands_only 帧时才带：没有这条路径的旧素材不产生额外的 0 行。
    ...(handsonly.frames ? { handsOnly: handsonly } : {}),
    // 只有在标了手势 / none 段时才算过逐帧手势状态；没有就不带这个字段。
    // 多人多 track 时归属统计取**主目标口径**（每段自己的 gf 只服务于该段的指标）。
    ...(gfByTrack.size ? { gestureAttr: gestures(null).stats } : {}),
    ...(tctx.multi ? { tracks: [...tctx.tracks.keys()] } : {}),
    // 仅在发现正例/反例时间重叠时出现；旧数据没有这个键，报告输出逐字不变。
    ...(warnings.length ? { warnings } : {}),
    segments: results,
  };
}

// —— 汇总 ---------------------------------------------------------------

/**
 * 手势汇总（帧级）：每个 shape 一行。
 * recall 的分母是「正例段里有可用判定」的帧；precision 的 FP 来自反例段与 none 段。
 * unknown / 侧对 / 未归属 / 未检出是**弃权**：不进分母，但单独列出来——
 * 否则「判不出」会被悄悄算成「没做错」，这正是 §12.1 里「手势偶尔串」看不见的原因。
 */
export function gestureSummary(clips) {
  const byShape = new Map();
  const attr = {
    hands: 0, attributed: 0, unattributed: 0, multiPersonFrames: 0, noPersonFrames: 0,
    // hands_only 帧没有人体可归属，不能算进「手-人归属率」的分母（否则永远是 0%）。
    handsOnlyHands: 0,
  };
  let segments = 0;
  // 多人口径：手势段带 track 时按 (track, shape) 分组（与 summarize 一致）。
  const trackMode = clips.some((c) => (c.segments || [])
    .some((s) => s && s.track !== undefined && s.track !== null));
  const bump = (shape, s) => {
    if (!shape || !SHAPE_IDS.includes(shape)) return null;
    const key = trackMode ? `${s?.track ?? '-'}\u0000${shape}` : shape;
    if (!byShape.has(key)) {
      byShape.set(key, {
        shape, ...(trackMode ? { track: s?.track ?? null } : {}),
        decidedPos: 0, decidedNeg: 0, hits: 0, fp: 0,
        unknown: 0, edge: 0, unattributed: 0, noHand: 0,
      });
    }
    return byShape.get(key);
  };
  for (const c of clips) {
    // 归属率只在真的标了手势段的素材上统计；只标了 none 的素材不该稀释它
    if (c.gestureAttr && (c.segments || []).some((s) => s.type === 'gesture')) {
      for (const k of Object.keys(attr)) attr[k] += c.gestureAttr[k] || 0;
    }
    for (const s of c.segments || []) {
      if (s.type === 'gesture') {
        segments++;
        if (!s.stats || !s.shape) continue;   // hand/shape 写错的段不计入指标，只算失败段
        const b = bump(s.shape, s);
        if (!b) continue;
        // 反例段的「已判定」帧也要进弃权率的分母：它们同样做了判定（只是没命中目标手势），
        // 只把弃权帧算进分子、判定帧不算分母，会让有反例段的素材弃权率虚高。
        if (s.expect) { b.decidedPos += s.stats.decided; b.hits += s.stats.hits; }
        else { b.decidedNeg += s.stats.decided; b.fp += s.stats.active; }
        for (const k of ['unknown', 'edge', 'unattributed', 'noHand']) b[k] += s.stats[k] || 0;
      } else if (s.type === 'state' && s.action === NO_ACTIVITY && s.gestureFalseAlarms) {
        for (const [shape, n] of Object.entries(s.gestureFalseAlarms)) {
          const b = bump(shape, s);
          if (b) b.fp += n;
        }
      }
    }
  }
  const shapes = [...byShape.values()].map(({ decidedNeg, ...b }) => {
    const abstain = b.unknown + b.edge + b.unattributed + b.noHand;
    // 分母 = 所有已判定帧（正例 + 反例）+ 弃权帧；decidedNeg 只用于这里，不进报告行
    const denom = b.decidedPos + decidedNeg + abstain;
    return {
      ...b,
      recall: b.decidedPos ? +(b.hits / b.decidedPos).toFixed(3) : null,
      precision: (b.hits + b.fp) ? +(b.hits / (b.hits + b.fp)).toFixed(3) : null,
      abstain,
      abstainRate: denom ? +(abstain / denom).toFixed(3) : null,
    };
  }).sort((a, b) => a.shape.localeCompare(b.shape));
  return {
    shapes,
    attribution: {
      ...attr,
      // 分母剔除 hands_only 帧的手：没有人体时「归属」不适用。
      rate: (attr.hands - attr.handsOnlyHands) > 0
        ? +(attr.attributed / (attr.hands - attr.handsOnlyHands)).toFixed(3) : null,
    },
    segments,
  };
}

/**
 * 只有真的有手势数据才返回汇总，否则 null——报告里不出现空小节。
 * `none` 段窗口里被判出的手势也是数据（已经计进 FP）；
 * 只看 gesture 段会把「只标了 none 的素材」里的误报连同整个小节一起丢掉。
 */
export function gestureSummaryIfAny(clips) {
  const has = clips.some((c) => (c.segments || []).some(
    (s) => s.type === 'gesture'
      || (s.type === 'state' && s.action === NO_ACTIVITY && s.gestureFalseAlarms),
  ));
  return has ? gestureSummary(clips) : null;
}

/**
 * Wilson 95% 置信区间（比例）。为什么不用 ±1.96·√(p(1-p)/n)：
 * n 小或 p 接近 0/1 时正态近似会给出小于 0 或大于 1 的边界，Wilson 不会。
 * 注意：段与段之间不是独立伯努利试验（同一段视频里高度相关），这是**近似**，
 * 但比裸点估计诚实——3 段素材报 100% 时，区间会明说"你什么也不知道"。
 */
export function wilson(k, n, z = 1.96) {
  if (!(n > 0)) return null;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [
    +Math.max(0, center - half).toFixed(3),
    +Math.min(1, center + half).toFixed(3),
  ];
}

/**
 * 汇总成每动作一行。反例的误报归到**实际误报的动作**上，不记在 `none`/`noArm` 头上，
 * 否则每个动作的 precision 恒为 1（PLAN §13 R1）。
 * 计数误报有两个来源：`!clap` 这类反例段（got 直接记 FP），以及 `none` 段窗口内的增量。
 */
export function summarize(clipResults) {
  const byAction = new Map();
  // 多人口径：段带 track 时按 (track, action) 分组，每行带 n；否则保持旧的行结构。
  const trackMode = clipResults.some((c) => (c.segments || [])
    .some((s) => s && s.track !== undefined && s.track !== null));
  // 逐侧段（label 写了 side）按 (action, side) 单独出行；聚合段仍是原样的一行。
  // 只有数据里真的出现 side 时才加这一维，旧报告的键与输出逐字不变。
  const sideMode = clipResults.some((c) => (c.segments || [])
    .some((s) => s && s.side != null));
  const keyOf = (action, s) => [
    trackMode ? (s?.track ?? '-') : '',
    action,
    sideMode ? (s?.side ?? '') : '',
  ].join('\u0000');
  const bump = (action, s) => {
    const key = keyOf(action, s);
    if (!byAction.has(key)) {
      byAction.set(key, {
        action, tp: 0, fn: 0, fp: 0, repAbs: 0, repN: 0,
        ...(trackMode ? { track: s?.track ?? null } : {}),
        ...(sideMode ? { side: s?.side ?? null } : {}),
      });
    }
    return byAction.get(key);
  };
  for (const c of clipResults) {
    for (const s of c.segments) {
      if (s.type === 'unknown') continue;   // 标错动作名不算漏判，单独由报告列出
      // 整段 0 检出的反例段：通过只因为什么都没检出，不是 precision 的证据。
      // 当前它本来就不会产生 FP，这里显式跳过是为了防止将来改归因逻辑时被算成有效负例。
      if (s.uninformative) continue;
      if (s.type === 'gesture') continue;   // 手势是帧级指标，单独汇总（gestureSummary）
      if (s.type === 'abstain') continue;   // 弃权是「该不该硬判」，单独汇总（abstainSummary）
      if (s.type === 'rep') {
        if (s.expect) {
          const b = bump(s.action, s);
          b.repAbs += Math.abs(s.got - s.want);
          b.repN += s.want;
          if (s.pass) b.tp++; else b.fn++;
        } else if (s.got > 0) {
          // 反例计数段：多出来的每一次都是误报
          bump(s.action, s).fp += s.got;
        }
        continue;
      }
      if (!s.expect) {
        // 反例行本身不为空（noArm/none 不是动作）；只有归不了因时才记在它头上
        if (s.got) {
          const hit = s.fail?.falseAlarms?.length ? s.fail.falseAlarms : [null];
          for (const a of hit) {
            if (a === null) bump(s.action, s).fp++;
            else bump(a, s).fp++;
          }
        }
        for (const [a, n] of Object.entries(s.repFalseAlarms || {})) {
          if (n > 0) bump(a, s).fp += n;
        }
        continue;
      }
      if (s.got) bump(s.action, s).tp++; else bump(s.action, s).fn++;
    }
  }
  const rows = [];
  const entries = [...byAction.entries()].sort((a, b) => {
    const aa = a[1].action; const ba = b[1].action;
    if (aa !== ba) return aa < ba ? -1 : 1;
    const at = a[1].track ?? -1; const bt = b[1].track ?? -1;
    if (at !== bt) return at - bt;
    const as = a[1].side ?? ''; const bs = b[1].side ?? '';
    return as < bs ? -1 : as > bs ? 1 : 0;
  });
  for (const [, b] of entries) {
    const nRecall = b.tp + b.fn;
    const nPrecision = b.tp + b.fp;
    const recall = nRecall > 0 ? +(b.tp / nRecall).toFixed(3) : null;
    const precision = nPrecision > 0 ? +(b.tp / nPrecision).toFixed(3) : null;
    rows.push({
      action: b.action,
      ...(trackMode ? { track: b.track } : {}),
      ...(sideMode ? { side: b.side } : {}),
      tp: b.tp, fn: b.fn, fp: b.fp,
      nRecall, nPrecision,
      recall, recallCI: recall === null ? null : wilson(b.tp, nRecall),
      precision, precisionCI: precision === null ? null : wilson(b.tp, nPrecision),
      // PLAN §13.4 的口径是「每 20 次的绝对误差」，不是「每次的平均误差」：
      // 每次平均会让 want 10/got 20（多算一倍）和 want 3/got 0（完全漏数）都只记 1.0，
      // --max-count-err 1 就把这两种灾难放过去了。按 20 次折算后它们都是 20。
      countErr: b.repN ? +((b.repAbs / b.repN) * 20).toFixed(2) : null,
    });
  }
  return rows;
}

/**
 * 按场景标签汇总（back / occluded / upper_body / hands_only …）。
 *
 * 标签可以写在 labels 或单个段上，`evaluateClip` 已经把两者并集写进 `segments[].scene`。
 * 一个段可以属于多个场景（例如「背身 + 遮挡」），所以会同时出现在多行里；
 * 报告里必须写清这一点，否则各场景的 n 相加会大于总段数。
 */
export function summarizeByScene(clips) {
  const buckets = new Map();
  let unlabeled = 0;
  for (const c of clips || []) {
    for (const s of c.segments || []) {
      const tags = Array.isArray(s.scene) && s.scene.length ? s.scene : ['(未标注)'];
      if (tags[0] === '(未标注)') unlabeled++;
      for (const tag of tags) {
        if (!buckets.has(tag)) buckets.set(tag, []);
        buckets.get(tag).push(s);
      }
    }
  }
  const rows = [...buckets.entries()].map(([scene, segments]) => ({
    scene, segments: segments.length, summary: summarize([{ segments }]),
  }));
  rows.sort((a, b) => {
    if (a.scene === '(未标注)') return 1;
    if (b.scene === '(未标注)') return -1;
    return a.scene.localeCompare(b.scene);
  });
  return { rows, unlabeled };
}

/**
 * 弃权段汇总：信息不足时「不硬判」是否正确。
 *
 * `passRate` 按段；`wrongFrameRate` 按帧（窗口里出现确定姿态/手臂动作的帧占比）。
 * 两个口径都报，避免「段数很少但每段都大面积误判」被 passRate 掩盖。
 */
export function abstainSummary(clips) {
  const out = {
    segments: 0, passed: 0, failed: 0, frames: 0, wrongFrames: 0,
    passRate: null, wrongFrameRate: null,
    wrongPosture: {}, wrongFlags: {}, wrongReps: {},
  };
  for (const c of clips || []) {
    for (const s of c.segments || []) {
      if (s.type !== 'abstain') continue;
      out.segments++;
      if (s.pass) out.passed++; else out.failed++;
      out.frames += s.frames || 0;
      out.wrongFrames += s.asserted?.wrongFrames || 0;
      for (const p of s.asserted?.postures || []) out.wrongPosture[p] = (out.wrongPosture[p] || 0) + 1;
      for (const f of s.asserted?.flags || []) out.wrongFlags[f] = (out.wrongFlags[f] || 0) + 1;
      for (const [id, n] of Object.entries(s.asserted?.reps || {})) {
        out.wrongReps[id] = (out.wrongReps[id] || 0) + n;
      }
    }
  }
  if (out.segments) out.passRate = +(out.passed / out.segments).toFixed(3);
  if (out.frames) out.wrongFrameRate = +(out.wrongFrames / out.frames).toFixed(3);
  return out;
}

/** hands-only 汇总：手部模型在「没有人体」的帧里检出了多少手、手势判出/弃权构成。 */
export function handsOnlySummary(clips) {
  const out = {
    clips: 0, frames: 0, withHands: 0, hands: 0,
    decided: 0, unknown: 0, edge: 0, decidedRate: null,
    shapes: {}, sides: { L: 0, R: 0, unknown: 0 },
  };
  for (const c of clips || []) {
    const h = c.handsOnly;
    if (!h) continue;
    out.clips++;
    out.frames += h.frames || 0;
    out.withHands += h.withHands || 0;
    out.hands += h.hands || 0;
    out.decided += h.decided || 0;
    out.unknown += h.unknown || 0;
    out.edge += h.edge || 0;
    for (const [k, n] of Object.entries(h.shapes || {})) out.shapes[k] = (out.shapes[k] || 0) + n;
    for (const k of ['L', 'R', 'unknown']) out.sides[k] += h.sides?.[k] || 0;
  }
  const denom = out.decided + out.unknown + out.edge;
  if (denom) out.decidedRate = +(out.decided / denom).toFixed(3);
  return out;
}

/**
 * 条件分桶：按 `segments[].conditions`（可见性/朝向/尺度/外推/宽框）汇总。
 * 一个段可以命中多个条件；桶之间不互斥，n 不可相加。
 */
export function conditionSummary(clips) {
  const buckets = new Map();
  let noCondition = 0;
  for (const c of clips || []) {
    for (const s of c.segments || []) {
      if (s.type === 'unknown') continue;
      const tags = Array.isArray(s.conditions) && s.conditions.length ? s.conditions : ['(无条件)'];
      if (tags[0] === '(无条件)') noCondition++;
      for (const tag of tags) {
        if (!buckets.has(tag)) buckets.set(tag, []);
        buckets.get(tag).push(s);
      }
    }
  }
  const rows = [...buckets.entries()].map(([condition, segments]) => ({
    condition, segments: segments.length, summary: summarize([{ segments }]),
  }));
  rows.sort((a, b) => {
    if (a.condition === '(无条件)') return 1;
    if (b.condition === '(无条件)') return -1;
    return a.condition.localeCompare(b.condition);
  });
  return { rows, noCondition };
}

// —— 混淆矩阵与共现 -----------------------------------------------------
// 姿态是互斥的，可以做真混淆矩阵；手臂 flag 是多标签（可以同时成立），
// 做不了混淆矩阵，改成「共现矩阵」——它回答的是「哪些手臂动作总是一起报」。

const AMBIGUOUS = '__ambiguous__';

function countTimelineFrames(timeline, range) {
  let n = 0;
  for (const r of timeline) if (r.ts >= range[0] && r.ts <= range[1]) n++;
  return n;
}

/**
 * 帧级姿态混淆矩阵。真值只来自**姿态标注段**：
 *   - 正例姿态段 → 该姿态
 *   - `none` 段    → 'none'（它声明姿态和手臂都不许出现）
 *   - `!姿态` 段   → **不参与**（它只否认一个姿态，其余姿态是什么并不知道）
 * 同一帧被两个不同姿态段覆盖 → 标为冲突并跳过（这是标注错误，不是模型错误）。
 */
export function postureConfusion(timeline, labels, frames) {
  const labelsList = [...POSTURE_IDS, 'none', ABSTAIN];
  const idx = new Map(labelsList.map((v, i) => [v, i]));
  const matrix = labelsList.map(() => labelsList.map(() => 0));
  // 每帧真值按 track 分开存：多人素材里 track 1 站、track 2 坐可以同时成立，
  // 不能把它们当成「同一帧被标成两个姿态」的标注冲突。单人用 null 作唯一键。
  const truthByFrame = new Array(timeline.length).fill(null);
  const predByFrame = new Array(timeline.length).fill(null);
  const tctx = timelineContext(timeline);
  let negatedSkipped = 0;

  const assign = (range, value, row, key) => {
    for (let i = 0; i < timeline.length; i++) {
      const r = row[i];
      if (!r || r.ts < range[0] || r.ts > range[1]) continue;
      let truth = truthByFrame[i];
      if (!truth) {
        truth = new Map();
        truthByFrame[i] = truth;
        predByFrame[i] = new Map();
      }
      const cur = truth.get(key);
      if (cur === undefined) { truth.set(key, value); predByFrame[i].set(key, row); }
      else if (cur !== value) truth.set(key, AMBIGUOUS);
    }
  };

  for (const seg of labels.segments || []) {
    const { action, expect, side, sideError } = parseSegment(seg);
    const isPosture = POSTURE_IDS.includes(action);
    const isNone = action === NO_ACTIVITY;
    const isAbstain = action === ABSTAIN;
    if (!isPosture && !isNone && !isAbstain) continue;
    // side 只对逐侧手臂动作有效；姿态/弃权段写 side 会在 evaluateClip 里报 unknown，
    // 混淆矩阵不能再把它当真值用。
    if (sideError || side) continue;
    let range;
    try { range = resolveRange(seg, frames); } catch { continue; }
    // 多人：段写了 track（uid 优先）就看那个人的预测；track 不存在时跳过，
    // 不要拿主目标的预测顶替——那是把标注错误算成模型对/错。
    let row = timeline;
    let key = null;
    if (tctx.multi) {
      const picked = segmentTrack(seg, range, frames, tctx, timeline);
      if (picked.error) continue;
      key = picked.id;
      row = tctx.tracks.get(key) || timeline;
    }
    if (isNone) { assign(range, 'none', row, key); continue; }
    if (isAbstain) { assign(range, ABSTAIN, row, key); continue; }
    if (!expect) { negatedSkipped += countTimelineFrames(row, range); continue; }
    assign(range, action, row, key);
  }

  let counted = 0;
  let emptySkipped = 0;
  let ambiguous = 0;
  for (let i = 0; i < timeline.length; i++) {
    const truth = truthByFrame[i];
    if (!truth) continue;
    for (const [key, value] of truth) {
      if (value === AMBIGUOUS) { ambiguous++; continue; }
      const r = (predByFrame[i]?.get(key) || timeline)[i];
      if (!r || r.empty || !r.act) { emptySkipped++; continue; }
      let pred;
      if (value === ABSTAIN) {
        // 弃权行的「正确」= 没有确定姿态（null 或 upper_* 推断都算）。
        // 确定姿态才是误断言，落在该姿态的列上，便于看出「该弃权时硬判成了什么」。
        pred = DEFINITE_POSTURES.includes(r.act.postureId) ? r.act.postureId : ABSTAIN;
      } else {
        pred = POSTURE_IDS.includes(r.act.postureId) ? r.act.postureId : 'none';
      }
      matrix[idx.get(value)][idx.get(pred)]++;
      counted++;
    }
  }

  return {
    labels: labelsList, matrix, frames: counted,
    emptySkipped, ambiguous, negatedSkipped,
    // counted 是「人帧」：多人素材每帧每 track 各算一次，报告不能说「共 N 帧」。
    multi: tctx.multi,
    labeledFrames: counted + emptySkipped + ambiguous,
  };
}

export function mergeConfusions(list) {
  const labelsList = [...POSTURE_IDS, 'none', ABSTAIN];
  const matrix = labelsList.map(() => labelsList.map(() => 0));
  const out = { labels: labelsList, matrix, frames: 0, emptySkipped: 0, ambiguous: 0, negatedSkipped: 0, labeledFrames: 0, multi: false };
  for (const c of list) {
    for (let i = 0; i < matrix.length; i++) {
      for (let j = 0; j < matrix[i].length; j++) matrix[i][j] += c.matrix[i][j];
    }
    out.frames += c.frames;
    out.emptySkipped += c.emptySkipped;
    out.ambiguous += c.ambiguous;
    out.negatedSkipped += c.negatedSkipped;
    out.labeledFrames += c.labeledFrames;
    out.multi = out.multi || !!c.multi;
  }
  return out;
}

/**
 * 共现矩阵的列：默认不含上下文事件。
 * nearEquipment 只回答「人在设备旁」，不是手臂动作（与 culprits/none 反例同一口径）；
 * 把它放进「手臂共现」会让列名暗示一个不存在的手臂状态。需要历史对齐时传 includeContext。
 */
const coocLabels = (includeContext) => (includeContext ? [...FLAG_IDS] : [...ARM_ONLY_FLAG_IDS]);

/** 手臂 flag 共现矩阵：matrix[i][j] = 第 i、j 个 flag 同时为真的帧数。 */
export function armCooccurrence(timeline, { includeContext = false } = {}) {
  const labels = coocLabels(includeContext);
  const matrix = labels.map(() => labels.map(() => 0));
  let frames = 0;
  // 多人时逐 track 统计：扁平 timeline 是「每帧主目标」，会把两个人的手臂旗标
  // 拼到同一帧里，算出根本不存在的同现。
  const multi = !!(timeline && timeline.tracks instanceof Map);
  const sources = multi ? [...timeline.tracks.values()] : [timeline];
  for (const tl of sources) {
    for (const r of tl) {
      if (r.empty || !r.act) continue;
      frames++;
      const on = [];
      for (let i = 0; i < labels.length; i++) if (r.act.flags[labels[i]]) on.push(i);
      for (const i of on) for (const j of on) matrix[i][j]++;
    }
  }
  // frames 是「人帧」：多人素材每个 track 各数一遍，报告要按人帧标注。
  return {
    labels, matrix, frames, multi,
    ...(includeContext ? {} : { excludedContext: [...CONTEXT_FLAG_IDS] }),
  };
}

export function mergeArms(list, { includeContext = false } = {}) {
  const labels = coocLabels(includeContext);
  const matrix = labels.map(() => labels.map(() => 0));
  let frames = 0;
  let multi = false;
  for (const a of list) {
    for (let i = 0; i < matrix.length; i++) {
      for (let j = 0; j < matrix[i].length; j++) matrix[i][j] += a.matrix[i][j];
    }
    frames += a.frames;
    multi = multi || !!a.multi;
  }
  return {
    labels, matrix, frames, multi,
    ...(includeContext ? {} : { excludedContext: [...CONTEXT_FLAG_IDS] }),
  };
}

// —— 分组统计 -----------------------------------------------------------

/**
 * 按 clip 上的某个字段（camera/subject）分组汇总。没有该字段的段归入"(未标注)"。
 * 跨组退化只统计**有名字的组**：把"未标注"混进来算极差，等于拿未知当对照组。
 */
export function groupSummaries(clips, key) {
  const buckets = new Map();
  for (const c of clips) {
    const name = (typeof c[key] === 'string' && c[key]) ? c[key] : '(未标注)';
    if (!buckets.has(name)) buckets.set(name, []);
    buckets.get(name).push(c);
  }
  const groups = [...buckets.entries()]
    .map(([name, cs]) => ({ name, clips: cs.length, summary: summarize(cs) }))
    .sort((a, b) => {
      if (a.name === '(未标注)') return 1;
      if (b.name === '(未标注)') return -1;
      return a.name.localeCompare(b.name);
    });

  const named = groups.filter((g) => g.name !== '(未标注)');
  const degradation = [];
  if (named.length >= 2) {
    // 多人口径同一动作有多个 track 行、逐侧段还有 /L、/R：按「track:动作/侧」配对，
    // 不能只取第一行（否则另一条 track 或另一侧会被静默吞掉）。
    const losKey = (r) => {
      const side = r.side ? `/${r.side}` : '';
      return r.track !== undefined && r.track !== null ? `${r.track}:${r.action}${side}` : `${r.action}${side}`;
    };
    const actions = [...new Set(named.flatMap((g) => g.summary.map(losKey)))].sort();
    for (const action of actions) {
      const rows = named.map((g) => g.summary.find((r) => losKey(r) === action)).filter(Boolean);
      const recalls = rows.map((r) => r.recall).filter((v) => v !== null);
      const precisions = rows.map((r) => r.precision).filter((v) => v !== null);
      if (recalls.length >= 2 || precisions.length >= 2) {
        degradation.push({
          action,
          groups: rows.length,
          recallSpread: recalls.length >= 2 ? +(Math.max(...recalls) - Math.min(...recalls)).toFixed(3) : null,
          precisionSpread: precisions.length >= 2 ? +(Math.max(...precisions) - Math.min(...precisions)).toFixed(3) : null,
        });
      }
    }
  }
  return { key, groups, degradation };
}

/**
 * 事件时延与抖动（R1 的最后两项）。
 * - 时延：正例段「标签起点 → 该动作第一次为真」的毫秒数；段开始时已经为真记 0。
 *   姿态类大多为 0（标注起点时动作往往已成立），真正有含义的是事件类（倒地、举手）。
 * - 抖动：动作从 off 变 on 的次数 ÷ 已标注素材总分钟数。一个连续状态段算一次翻转。
 *   只统计模型自己报了多少次，与标注无关，所以没标注的动作也能看出抖不抖。
 */
export function temporalStats(clips) {
  const totalMs = clips.reduce((s, c) => s + (Number.isFinite(c.duration_s) ? c.duration_s * 1000 : 0), 0);
  const minutes = totalMs / 60000;
  // 抖动的分母：多人素材用「人·分钟」（各 track 在场时长之和），否则 2 人素材的翻转次数
  // 直接除以 1 人份的时间轴，跨素材比较会显得「比单人抖一倍」——那只是人多了。
  // 单人素材没有 person_s，分母与旧口径完全相同，历史数字不变。
  const personMs = clips.reduce((s, c) => s + (Number.isFinite(c.person_s)
    ? c.person_s * 1000
    : (Number.isFinite(c.duration_s) ? c.duration_s * 1000 : 0)), 0);
  const personMinutes = personMs / 60000;
  const multiTrack = clips.some((c) => Number.isFinite(c.person_s));
  const runs = new Map();
  const labeled = new Set();
  const latencies = new Map();

  for (const c of clips) {
    for (const [action, n] of Object.entries(c.activity || {})) {
      runs.set(action, (runs.get(action) || 0) + n);
    }
    for (const s of c.segments) {
      if (!s.expect || !(POSTURE_IDS.includes(s.action) || FLAG_IDS.includes(s.action))) continue;
      labeled.add(s.action);
      if (Number.isFinite(s.latencyMs)) {
        if (!latencies.has(s.action)) latencies.set(s.action, []);
        latencies.get(s.action).push(s.latencyMs);
      }
    }
  }

  const actions = new Set([...runs.keys(), ...labeled]);
  const flicker = [...actions]
    .map((action) => {
      const n = runs.get(action) || 0;
      return {
        action,
        runs: n,
        perMinute: personMinutes > 0 ? +(n / personMinutes).toFixed(2) : null,
      };
    })
    .filter((r) => r.runs > 0 || labeled.has(r.action))
    .sort((a, b) => (b.perMinute ?? -1) - (a.perMinute ?? -1) || a.action.localeCompare(b.action));

  const sorted = (arr) => [...arr].sort((a, b) => a - b);
  const at = (arr, q) => arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(q * arr.length) - 1))];
  const latency = [...latencies.entries()].map(([action, arr]) => {
    const s = sorted(arr);
    const median = s.length % 2
      ? s[(s.length - 1) / 2]
      : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
    return {
      action,
      n: s.length,
      medianMs: Math.round(median),
      p95Ms: Math.round(at(s, 0.95)),
      maxMs: Math.round(s[s.length - 1]),
    };
  }).sort((a, b) => b.n - a.n || a.action.localeCompare(b.action));

  return {
    minutes: +minutes.toFixed(3),
    // 只在多人素材出现时带这两个字段：旧报告/快照逐字不变。
    ...(multiTrack ? { personMinutes: +personMinutes.toFixed(3), multiTrack: true } : {}),
    flicker,
    latency,
  };
}

export {
  FLAG_IDS, GESTURE, AUX_SEGMENT_ACTIONS, seriesOf, segmentTrack,
  timelineContext, frameIndexAt,
};

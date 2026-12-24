// replay.mjs — 逐帧复算（单人/多人）与时间段工具。
// 从 evaluate.mjs 拆出（PLAN §19.9）；行为不变。
import { SignalEngine } from '../../js/signals.js';
import { ActionEngine } from '../../js/actions.js';
import { resolveParamsForModel } from '../../js/params.js';
import { assignHands, PersonPipelines } from '../../js/multi.js';
import { videoTimeMonotonic } from '../frame-io.mjs';

// —— 复算：帧记录 → 信号 → 动作 -----------------------------------------

/**
 * 每帧的手部状态，口径与 app.js 的 handState 完全一致：
 * 按 handedness 取稳定后的 shape，未知手不参与，未检出给 null。
 *
 * 导出的 hands[].shape 已经是 HandShapeStabilizer 的输出，动作层当时看到的就是它。
 * 这里不把 hands 传下去，reaching/carrying/pointing/grasp 在离线评估里会恒为 false
 * （PLAN §12.7 的动作无法度量，正例必然 FN、反例必然通过）。
 * 旧导出没有 hands 字段 → null，与页面「手部未加载」一致。
 */
function handStateFromFrame(frame) {
  if (!Array.isArray(frame.hands)) return null;
  const shape = (side) => frame.hands.find((h) => h && h.handedness === side)?.shape ?? null;
  return { L: shape('Left'), R: shape('Right') };
}

/**
 * 单人路径的手部归属（requireGrip 用）：走页面同一个 `assignHands`，
 * 不能用导出的 `handedness` 直接把整帧的手都算给这个人——
 * 手属于画面里没被跟踪到的另一人、或 handedness 标反时，页面与离线会给出不同的握持结论。
 * 返回 assignHands 的槽位 `{L,R,list}`（信号层读 `slot[side].cls.shape`），没有手部数据时 null。
 */
function gripHandsForSingle(frame, person) {
  const list = Array.isArray(frame.hands) ? frame.hands : [];
  // 导出只有稳定后的 shape；信号层读 cls.shape，这里补一层适配（与多人路径同一套）。
  const hands = list
    .filter((h) => h && Array.isArray(h.kp) && h.kp.length)
    .map((h) => ({
      ...h,
      cls: h.cls || { shape: typeof h.shape === 'string' ? h.shape : null, raw: h.shape_raw ?? null },
    }));
  if (!hands.length || !person) return null;
  return assignHands([person], hands).get(person.track_id) || null;
}

/**
 * 导出记录里的 persons 已经是统一契约，直接喂给信号层（从 kp 重算，不用 export 里的 signals）。
 * kp_world 与 hands 必须一起带上：动作层用 has_world 在 2D/3D 之间选、用 hands 判手部动作，
 * 漏了任何一个，评估就与页面不是同一套规则。
 *
 * 多人导出里每个人一条；旧导出只有主目标（1 条）。这里**不做面积筛选**，
 * 排序与主目标选择由调用方决定（replay 逐 track、evaluateClip 按 label.track）。
 */
export function personsFromFrame(frame) {
  const list = frame && Array.isArray(frame.persons) ? frame.persons : [];
  const out = [];
  for (const p of list) {
    if (!p || !Array.isArray(p.kp) || !p.kp.length) continue;
    out.push({
      track_id: p.track_id ?? 0,
      track_uid: p.track_uid,
      bbox: p.bbox,
      kp: p.kp,
      // 头部 9 点（可选）：PPE 审计/将来重算头部区域用；signal replay 本身不消费它。
      kp_head: Array.isArray(p.kp_head) && p.kp_head.length >= 9 ? p.kp_head : null,
      kp_world: Array.isArray(p.kp_world) && p.kp_world.length >= 33 ? p.kp_world : null,
      scale: p.scale,
      score: p.score,
      kp_format: p.kp_format,
      // 帧尺寸：operating 的归一化设备 ROI 靠它换算像素。旧导出没有该字段时为
      // undefined，Signals 会按「有 ROI 但不知道帧尺寸」弃权（不猜）。
      frame_w: p.frame_w ?? frame.frame_w,
      frame_h: p.frame_h ?? frame.frame_h,
    });
  }
  return out;
}

/**
 * 旧语义：只取 persons[0]（单人口径的主目标），手部用整帧 hands。
 * 保留给只关心主目标的调用方；多人请用 personsFromFrame()。
 */
function personFromFrame(frame) {
  const p = personsFromFrame(frame)[0];
  if (!p) return null;
  return { ...p, hands: handStateFromFrame(frame) };
}

const personArea = (p) => {
  const b = p && Array.isArray(p.bbox) ? p.bbox : null;
  return b && b.length >= 4 ? Math.max(0, (b[2] - b[0]) * (b[3] - b[1])) : 0;
};

/** 这一帧面积最大的人（主目标）。旧单人导出只有一人，结果恒为该人。 */
function primaryPerson(persons) {
  let best = null;
  for (const p of persons || []) {
    if (!best || personArea(p) > personArea(best)) best = p;
  }
  return best;
}

function emptyRow(ts) {
  return { ts, empty: true, postureId: null, frozen: true, flags: {}, reps: null, sig: null };
}

/**
 * 逐帧复算。同一段素材必须用**同一个** SignalEngine/ActionEngine 实例，
 * 否则滤波与短时窗每帧重置，动作永远出不来。
 *
 * 单人素材（整份导出每帧最多 1 人、且只有 1 个 track_id）走旧路径，逐位保持旧结果：
 * 一个引擎、整帧 hands、不做 gap 重置。多人素材按 track_id 各建一套引擎
 * （PersonPipelines，缺席超过 gapMs=1000 重建），手部用 multi.js 的 assignHands 归属。
 *
 * 返回值与旧版一样是「逐帧主目标」的扁平数组；多人时数组上另挂
 * `tracks: Map<track_id, 逐帧记录>` 与 `primaryTrack: (track_id|null)[]`，
 * evaluateClip 按 label.track 取对应 track 的时间线。
 */
export function replay(frames, params = {}) {
  // 按导出 meta.model 解析模型专属阈值（RTMPose 用 perception.rtmpose.thresholds）；
  // 与页面 app.js 的 refreshModelScopedParams 走同一个纯函数，保证离线复算 == 页面当场判定。
  // 注意 frames.meta 由 loadFrames 挂在数组非索引属性上（或调用方手动附 meta），JSON 数组本身不受影响。
  const effParams = resolveParamsForModel(params, frames?.meta?.model);
  const personsByFrame = (frames || []).map(personsFromFrame);
  const trackIds = new Set();
  let multiTrack = false;
  for (const ps of personsByFrame) {
    if (ps.length > 1) multiTrack = true;
    for (const p of ps) trackIds.add(p.track_id);
  }
  // 旧导出没有 meta：只有「某帧真的出现多个人」才按多人回放，保证旧单人数据逐位不变。
  // 新导出显式写 export_mode，即使整段素材从没同时检出两个人也能按 multi 处理。
  if (frames && frames.meta && frames.meta.export_mode === 'multi') multiTrack = true;
  if (!multiTrack) return replaySingle(frames, effParams);
  return replayMulti(frames, personsByFrame, trackIds, effParams);
}

/** 旧单人路径：逐字保留，避免任何指标漂移（含不做 gap 重置）。 */
function replaySingle(frames, params) {
  const se = new SignalEngine(params);
  const ae = new ActionEngine(params);
  const out = [];
  for (const f of frames) {
    const person = personFromFrame(f);
    if (!person) {
      out.push(emptyRow(f.ts));
      continue;
    }
    // objects_ts：设备框时序确认用；旧导出没有这个字段 → null（不过滤，保持旧指标）。
    // hands：requireGrip 用的手部归属与页面同一函数（assignHands），见 gripHandsForSingle。
    // ActionEngine 仍用旧的整帧 handState，避免改动已发布的动作指标。
    const gripHands = gripHandsForSingle(f, person);
    const sig = se.update(
      person, f.ts, Array.isArray(f.objects) ? f.objects : [], gripHands, f.objects_ts ?? null,
    );
    const act = ae.update(sig, f.ts, person.hands);
    // person 只用于 label.track 的校验与调试，不参与任何指标计算。
    out.push({ ts: f.ts, empty: false, sig, act, person });
  }
  return out;
}

/** 多人路径：每人一套信号/动作引擎，逐帧重建手部归属。 */
function replayMulti(frames, personsByFrame, trackIds, params) {
  const pipes = new PersonPipelines(params, { gapMs: 1000 });
  const perFrame = new Map();          // frameIndex → Map(track_id → 记录)
  const primaryTrack = new Array(frames.length).fill(null);
  // uid 与 track_id 是两套空间（都从 1 起）：label 写 uid 时要能查回 track_id。
  // 以第一次出现的映射为准，避免 id 复用后指向别人。
  const uidToTrack = new Map();
  for (const ps of personsByFrame) {
    for (const p of ps) {
      if (p.track_uid != null && !uidToTrack.has(p.track_uid)) uidToTrack.set(p.track_uid, p.track_id);
    }
  }
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const persons = personsByFrame[i];
    const main = primaryPerson(persons);
    primaryTrack[i] = main ? main.track_id : null;
    if (!persons.length) continue;
    // 导出的 hand 只有稳定后的 shape；PersonPipelines 读 cls.shape，这里补一层适配。
    // （导出里不存在 cls，不能直接改源对象，否则会污染原帧。）
    const hands = (Array.isArray(f.hands) ? f.hands : [])
      .filter((h) => h && Array.isArray(h.kp) && h.kp.length)
      .map((h) => ({
        ...h,
        cls: h.cls || { shape: typeof h.shape === 'string' ? h.shape : null, raw: h.shape_raw ?? null },
      }));
    const handsByTrack = assignHands(persons, hands);
    for (const r of pipes.update(persons, f.ts, handsByTrack, Array.isArray(f.objects) ? f.objects : [], f.objects_ts ?? null)) {
      if (!perFrame.has(i)) perFrame.set(i, new Map());
      perFrame.get(i).set(r.track_id, {
        ts: f.ts, empty: false, sig: r.sig, act: r.act,
        // 评估器只对主目标/指定 track 用；保留 person 便于调试与后续 PPE 评估。
        person: r.person,
      });
    }
  }

  // 对齐到帧：缺席的帧补 empty，保证 timeline[i] ↔ frames[i]（混淆矩阵与重采样都按下标对）。
  const tracks = new Map();
  for (const id of trackIds) {
    tracks.set(id, frames.map((f, i) => perFrame.get(i)?.get(id) || emptyRow(f.ts)));
  }
  const primary = frames.map((f, i) => {
    const id = primaryTrack[i];
    return id != null && tracks.has(id) ? tracks.get(id)[i] : emptyRow(f.ts);
  });
  // 非元素属性：JSON.stringify(数组) 不会带它，现有调用方看不到任何变化。
  Object.defineProperty(primary, 'tracks', { value: tracks, enumerable: false });
  Object.defineProperty(primary, 'primaryTrack', { value: primaryTrack, enumerable: false });
  Object.defineProperty(primary, 'uidToTrack', { value: uidToTrack, enumerable: false });
  return primary;
}

// —— 时间段运算 ---------------------------------------------------------

/**
 * 起点晚于终点是**标注错误**，不是模型漏判。以前会原样返回 [start,end]：
 * 区间永远不 overlap，正例段被记成 FN、反例段自动通过，报告与退出码都会
 * 把标注写反的责任算到模型头上。这里直接报错（退出码 1），并指出是哪一段。
 */
function orderedRange(seg, start, end) {
  if (start > end) {
    throw new Error(`label 段起点晚于终点（${start} > ${end}）：${JSON.stringify(seg)}。`
      + '这是标注错误，不是模型漏判；请检查 startSec/start、startFrame 的大小关系');
  }
  return [start, end];
}

/** 素材 ts 的实际覆盖范围；没有有限 ts 时返回 null（无法判断，不拦）。 */
function mediaSpan(frames) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const f of frames || []) {
    const t = f && f.ts;
    if (Number.isFinite(t)) { lo = Math.min(lo, t); hi = Math.max(hi, t); }
  }
  return lo <= hi ? [lo, hi] : null;
}

/**
 * 一段时间完全落在素材之外，是标注写错（例如把毫秒当秒、抄了别的片子），
 * 不是模型漏判。以前会静默得到一段永不命中的区间：正例记 FN、反例自动通过。
 */
function assertOverlapsMedia(seg, range, frames) {
  const span = mediaSpan(frames);
  if (!span) return;
  if (range[1] < span[0] || range[0] > span[1]) {
    throw new Error(`label 段时间区间完全落在素材之外（${range[0]}~${range[1]}，`
      + `素材 ${span[0]}~${span[1]}）：${JSON.stringify(seg)}。`
      + '这是标注错误，不是模型漏判；请检查 startSec/start 的时间基或帧号。');
  }
}

/**
 * labels 段的时间写法，按优先级：
 *   startSec / endSec      —— 视频秒数（对着播放器读数，最直观）
 *   start / end            —— 毫秒（与 frames.ts 同基准，即 performance.now）
 *   startFrame / endFrame  —— 帧序号（0 起，按 frames 数组下标）
 * 返回 [startMs, endMs]，统一换成 ts 基准；起点晚于终点由 orderedRange 报错。
 */
function resolveRange(seg, frames) {
  const negative = (sec) => {
    if (seg.startSec < 0 || seg.endSec < 0) {
      throw new Error(`label 段秒数为负（${seg.startSec}~${seg.endSec}）：${JSON.stringify(seg)}。`
        + '这是标注错误，不是模型漏判。');
    }
  };

  if (Number.isFinite(seg.startSec) && Number.isFinite(seg.endSec)) {
    negative(seg);
    // 优先用视频时间；没有 video_time 时退回 ts 相对首帧的偏移
    const hasVideo = frames.some((f) => Number.isFinite(f.video_time));
    if (hasVideo) {
      // 循环播放会把多次循环写进同一份导出：video_time 从 0 重来，秒数不再唯一。
      // 以前用 frames.find(video_time >= sec) 静默取第一次循环——评估区间错了却看不出来。
      if (!videoTimeMonotonic(frames)) {
        throw new Error(
          `label 段用 startSec/endSec（${seg.startSec}~${seg.endSec}s），`
          + '但这份导出包含多次视频循环（video_time 回绕），秒数无法唯一映射到某一帧。'
          + '请改用 start/end（ts 毫秒，与 frames.ts 同基准），或重新录制单次播放的素材。',
        );
      }
      const t0 = frames.find((f) => Number.isFinite(f.ts))?.ts;
      if (!Number.isFinite(t0)) throw new Error('这份导出没有可用的 ts，无法把视频秒数映射到帧');
      const withVideo = frames.filter((f) => Number.isFinite(f.video_time));
      const firstVt = withVideo[0].video_time;
      const lastVt = withVideo[withVideo.length - 1].video_time;
      // 起点在整段视频之后 = 标错了片子/时间基；终点在视频开始之前同理。
      // 终点略晚于最后一帧是正常的（视频时长通常大于最后一帧的 video_time），
      // 仍按现有行为夹到末帧，不报错。
      if (seg.startSec > lastVt || seg.endSec < firstVt) {
        throw new Error(`label 段时间区间完全落在视频之外（${seg.startSec}~${seg.endSec}s，`
          + `视频 ${firstVt}~${lastVt}s）：${JSON.stringify(seg)}。`
          + '这是标注错误，不是模型漏判。');
      }
      const toTs = (sec) => {
        const hit = frames.find((f) => Number.isFinite(f.video_time) && f.video_time >= sec);
        return hit ? hit.ts : frames[frames.length - 1].ts;
      };
      return orderedRange(seg, Math.max(toTs(seg.startSec), t0), toTs(seg.endSec));
    }
    const t0 = frames.find((f) => Number.isFinite(f.ts))?.ts;
    if (!Number.isFinite(t0)) throw new Error('这份导出没有可用的 ts，无法把 startSec/endSec 映射到帧');
    const range = orderedRange(seg, t0 + seg.startSec * 1000, t0 + seg.endSec * 1000);
    assertOverlapsMedia(seg, range, frames);
    return range;
  }

  if (Number.isFinite(seg.start) && Number.isFinite(seg.end)) {
    const range = orderedRange(seg, seg.start, seg.end);
    assertOverlapsMedia(seg, range, frames);
    return range;
  }

  if (Number.isFinite(seg.startFrame) && Number.isFinite(seg.endFrame)) {
    // 帧号是精确下标，越界不是「接近范围」：以前夹到首/末帧，把标注写错的
    // 一秒变成「评最后一帧」，正例记 FN、反例自动通过。宁可报错。
    const n = frames.length;
    for (const key of ['startFrame', 'endFrame']) {
      const v = seg[key];
      if (!Number.isInteger(v) || v < 0 || v >= n) {
        throw new Error(`label 段帧号越界（${key}=${v}，素材共 ${n} 帧，合法 0~${n - 1}）：`
          + `${JSON.stringify(seg)}。这是标注错误，不是模型漏判。`);
      }
    }
    const s = frames[seg.startFrame]?.ts;
    const e = frames[seg.endFrame]?.ts;
    if (Number.isFinite(s) && Number.isFinite(e)) return orderedRange(seg, s, e);
  }

  throw new Error(`label 段缺少时间范围：${JSON.stringify(seg)}`);
}

const overlaps = (a, b) => a[0] <= b[1] && b[0] <= a[1];

/**
 * 动作序列 → 连续为真的区间。
 * 连续的 on 采样**永远合并**；中间断了 off 的，只有间隔不超过 mergeMs 才接回去。
 * 之前只看 `ts - cur[1] <= mergeMs`，默认 mergeMs=0 时每帧都会断开成一个区间——
 * 判定只用 overlap 所以看不出来，但「翻转次数」这类统计会直接失真。
 */
function activeRanges(series, mergeMs = 0) {
  const ranges = [];
  let cur = null;
  let lastOnTs = null;
  let prevTs = null;
  for (const { ts, on } of series) {
    if (on) {
      const prevWasOn = prevTs !== null && lastOnTs === prevTs;
      if (cur && (prevWasOn || ts - lastOnTs <= mergeMs)) {
        cur[1] = ts;
      } else {
        if (cur) ranges.push(cur);
        cur = [ts, ts];
      }
      lastOnTs = ts;
    }
    // 不在 off 时立刻关闭：短于 mergeMs 的 off 间隙要能被下一次 on 接回去
    prevTs = ts;
  }
  if (cur) ranges.push(cur);
  return ranges;
}

export {
  primaryPerson, personArea, resolveRange, activeRanges, overlaps,
};

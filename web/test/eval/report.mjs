// report.mjs — 报告渲染、逐帧时间线、自动标注草稿、物体模型指纹。
// 从 evaluate.mjs 拆出（PLAN §19.9）；行为不变。
import { POSTURE_IDS, ARM_LABEL_ACTIONS, REP_UI_ACTIONS } from '../../js/actions.js';
import { videoTimeMonotonic } from '../frame-io.mjs';
import { FLAG_IDS, seriesOf } from './metrics.mjs';
import { activeRanges } from './replay.mjs';
import { rowLabel } from './gates.mjs';

/** 逐帧表：标注时对着视频看，比凭空猜时间点可靠得多 */
function timelineTable(frames, timeline, every) {
  const lines = [];
  // 计数列只列还在用的 REP_ACTIONS（现在只剩拿取）；鼓掌/蹲/俯卧撑已下线，别再写进表头。
  lines.push('| 视频秒 | 帧 | 膝角 | 肘角 | 直立 | 腿竖 | 抬臂L/R | 抬臂3D | 姿态 | 计数(拿) | 手臂 | 手L | 手R |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  if (!videoTimeMonotonic(frames)) {
    lines.push('', '> ⚠ 这份导出包含多次视频循环，`video_time` 会回绕；「视频秒」列只用于定位，'
      + '标注请用 `start/end`（ts 毫秒），否则 `evaluate` 会拒绝 `startSec/endSec`。', '');
  }
  // 手臂列直接列注册表里的全部 flag（§12.7 新增的 reach/carry/point/平举也要能看见，
  // 否则人工标注时根本不知道它们什么时候成立）。
  const flagNames = [...FLAG_IDS];
  // 手势标注要看导出里的稳定结果（与评估器同一列），侧对帧也照原样显示，标的人自己判断
  const handShape = (f, side) => {
    const list = Array.isArray(f?.hands) ? f.hands : [];
    return list.find((h) => h && h.handedness === side)?.shape ?? '—';
  };
  for (let i = 0; i < timeline.length; i += every) {
    const r = timeline[i];
    const f = frames[i];
    const sec = Number.isFinite(f?.video_time) ? f.video_time.toFixed(2)
      : f ? ((f.ts - frames[0].ts) / 1000).toFixed(2) : '—';
    if (r.empty) {
      lines.push(`| ${sec} | ${i} | — | — | — | — | — | (未检出) | — | — | — | ${handShape(f, 'Left')} | ${handShape(f, 'Right')} |`);
      continue;
    }
    const s = r.sig;
    const n = (v, d = 0) => (Number.isFinite(v) ? v.toFixed(d) : '—');
    const on = flagNames.filter((k) => r.act.flags[k]).map((k) => k).join('+') || '—';
    lines.push(`| ${sec} | ${i} | ${n(s.knee_pick)} | ${n(s.elbow_pick)} | ${n(s.uprightness, 2)}`
      + ` | ${n(s.leg_vertical, 2)} | ${n(s.armPose.elev_L)}/${n(s.armPose.elev_R)}`
      + ` | ${s.armPose.has_world ? `${n(s.armPose.elev_torso_L)}/${n(s.armPose.elev_torso_R)}` : '无'}`
      + ` | ${r.act.postureId || '—'}`
      + ` | ${r.act.reps.grasp} | ${on}`
      + ` | ${handShape(f, 'Left')} | ${handShape(f, 'Right')} |`);
  }
  return lines;
}

export function toTimeline(frames, timeline, every = 1) {
  // 多人导出逐 track 各出一张表：扁平 timeline 是「每帧面积最大的主目标」，
  // 主目标一换人就会把两个人的行混在一起，标注时看不出该写哪个 track。
  if (timeline && timeline.tracks instanceof Map) {
    const lines = [];
    for (const [track, rows] of timeline.tracks) {
      lines.push(`## track ${track}`, '', ...timelineTable(frames, rows, every), '');
    }
    return lines.join('\n');
  }
  return timelineTable(frames, timeline, every).join('\n');
}

// 自动标注只写还在用的动作：评估仍接受 retired（历史 label），但草稿不该再生产它们。
// 与 web/test/autolabel.mjs 的口径保持一致。
const LABEL_FLAG_IDS = ARM_LABEL_ACTIONS.map((a) => a.flag);
const LABEL_REP_IDS = REP_UI_ACTIONS.map((r) => r.id);

// —— 报告 ---------------------------------------------------------------

const fmtSec = (v) => (Number.isFinite(v) ? v.toFixed(2) : '?');

function intervalLabel(s) {
  if (s.fail?.video && Number.isFinite(s.fail.video[0])) {
    return `${fmtSec(s.fail.video[0])}–${fmtSec(s.fail.video[1])}s`;
  }
  return s.fail?.sec ? `≈${fmtSec(s.fail.sec[0])}–${fmtSec(s.fail.sec[1])}s` : '?';
}

/** 失败区间里关键信号的 min/中位/max：判断「信号没到阈值」还是「阈值定错」的依据 */
function signalLabel(signals) {
  if (!signals) return '—';
  const parts = [];
  for (const [k, v] of Object.entries(signals)) {
    if (!v) continue;
    parts.push(`${k} ${v.min}/${v.p50}/${v.max}`);
  }
  return parts.length ? parts.join(' · ') : '—';
}

function expectationText(s) {
  if (s.type === 'rep') return `期望 ${s.want} 次，实测 ${s.got} 次`;
  if (s.type === 'abstain') {
    const a = s.asserted || {};
    const parts = [
      ...(a.postures || []),
      ...(a.flags || []),
      ...Object.entries(a.reps || {}).map(([k, n]) => `${k}×${n}`),
    ];
    return parts.length ? `应弃权，实测硬判：${parts.join(', ')}` : '应弃权，实测无误判';
  }
  // unknown 不一定是“动作名写错”：side 写在不支持的动作上、track 不存在也会走这里。
  // 以前统一写“未知动作名”，会把真实的标注错误藏掉。
  if (s.type === 'unknown') return s.error || `未知动作名 ${s.action}`;
  if (s.type === 'gesture') {
    if (s.error) return s.error;
    const hand = s.hand === 'ANY' ? '任意手' : s.hand;
    return s.expect
      ? `期望 ${s.shape}（${hand}）：${s.stats.decided} 帧可判定，命中 ${s.stats.hits}，需 ≥${(s.minRatio * 100).toFixed(0)}%`
      : `不应出现 ${s.shape}（${hand}），实测 ${s.stats.active} 帧`;
  }
  return s.expect ? '期望出现，实测未出现' : '期望不出现，实测出现';
}

function evidenceText(s) {
  if (s.type === 'abstain') {
    const parts = s.fail?.falseAlarms || [];
    return parts.length ? parts.join(', ') : '—';
  }
  if (s.type === 'gesture' && !s.error) {
    const st = s.stats;
    const parts = [];
    if (st.unknown) parts.push(`unknown×${st.unknown}`);
    if (st.edge) parts.push(`侧对×${st.edge}`);
    if (st.unattributed) parts.push(`未归属×${st.unattributed}`);
    if (st.noHand) parts.push(`未检出×${st.noHand}`);
    return parts.length ? parts.join(', ') : (s.reason || '—');
  }
  if (!s.expect) {
    const parts = [];
    if (s.fail?.falseAlarms?.length) parts.push(s.fail.falseAlarms.join(', '));
    for (const [a, n] of Object.entries(s.repFalseAlarms || {})) {
      if (n > 0) parts.push(`${a}×${n}`);
    }
    return parts.length ? parts.join(', ') : '—';
  }
  if (s.fail?.observed) return s.fail.observed.join(', ') || '—';
  return '—';
}

const fmtRate = (p, ci, n) => {
  if (p === null || p === undefined) return '—';
  const c = ci ? `${ci[0].toFixed(2)}–${ci[1].toFixed(2)}` : '?';
  return `${p} [${c}] (${n})`;
};

const fmtDelta = (d) => (d === null || d === undefined ? '—' : (d > 0 ? `+${d}` : `${d}`));
const fmtPct = (f) => `${f > 0 ? '+' : ''}${(f * 100).toFixed(0)}%`;

/**
 * 手势（帧级）。与按段汇总分开：分母是「有可用判定的帧」，
 * unknown / 侧对 / 未归属 / 未检出是弃权——不进分母，但必须列出来。
 * 帧与帧高度相关，所以只报点估计和样本量，不报置信区间（报了会假装独立）。
 */
function renderGestures(g, lines) {
  if (!g || !g.shapes.length) return;
  lines.push('## 手势（帧级）', '');
  lines.push('| 手势 | 判定帧 | 命中 | recall | 误报帧 | precision | unknown | 侧对排除 | 未归属 | 未检出 |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of g.shapes) {
    const name = r.track !== undefined && r.track !== null ? `#${r.track} ${r.shape}` : r.shape;
    lines.push(`| ${name} | ${r.decidedPos} | ${r.hits} | ${r.recall ?? '—'} | ${r.fp} | ${r.precision ?? '—'}`
      + ` | ${r.unknown} | ${r.edge} | ${r.unattributed} | ${r.noHand} |`);
  }
  const a = g.attribution;
  const notes = [];
  // 只标了 none 的素材没有手势段，归属统计全是 0；那条 0/0 的行只会误导
  if (a.hands) {
    notes.push(`- 手-人归属：只手实例 ${a.hands}，归属目标人 ${a.attributed}`
      + `${a.rate === null ? '' : `（${(a.rate * 100).toFixed(0)}%）`}，未归属 ${a.unattributed}`
      + `${a.multiPersonFrames ? `；多人帧 ${a.multiPersonFrames}` : ''}`);
  }
  notes.push(g.segments
    ? `- 共 ${g.segments} 个手势段；分母是「有可用判定」的帧，弃权不算错。`
    : '- 没有 gesture 段；本节只统计 none 段窗口内被判出的手势（误报）。');
  notes.push('- 帧与帧高度相关，这里只报点估计与样本量，不报置信区间。');
  lines.push('', ...notes, '');
}

function renderGates(gates, lines) {
  if (!gates?.configured) return;
  const t = gates.thresholds;
  const rules = [];
  if (Number.isFinite(t.minRecall)) rules.push(`recall ≥ ${t.minRecall}`);
  if (Number.isFinite(t.minPrecision)) rules.push(`precision ≥ ${t.minPrecision}`);
  if (Number.isFinite(t.maxCountErr)) rules.push(`计数误差（每 20 次） ≤ ${t.maxCountErr}`);
  if (Number.isFinite(t.minGestureRecall)) rules.push(`手势 recall ≥ ${t.minGestureRecall}`);
  if (Number.isFinite(t.maxGestureAbstain)) rules.push(`手势弃权率 ≤ ${t.maxGestureAbstain}`);
  if (Number.isFinite(t.minAbstainPass)) rules.push(`弃权段通过率 ≥ ${t.minAbstainPass}`);
  if (Number.isFinite(t.maxWrongAssert)) rules.push(`弃权段误断言率 ≤ ${t.maxWrongAssert}`);
  if (Number.isFinite(t.minHandsOnlyDecided)) rules.push(`hands-only decided 比例 ≥ ${t.minHandsOnlyDecided}`);
  if (Number.isFinite(t.maxLosoDrop)) rules.push(`留一人退化 ≤ ${t.maxLosoDrop}`);
  if (t.baseline) rules.push(`相对 baseline 下降 ≤ ${t.maxDrop}`);
  lines.push('## 门槛', '', `- ${rules.join('；')}`);
  lines.push(gates.passed ? '- ✅ 全部达标' : `- ❌ ${gates.violations.length} 项未达标`, '');
  if (gates.violations.length) {
    lines.push('| 动作 | 指标 | 实测 | 门槛 | 来源 |');
    lines.push('|---|---|---|---|---|');
    for (const v of gates.violations) {
      const src = v.kind === 'baseline' ? `baseline ${v.baseline}`
        : v.kind === 'baseline_unmatched' ? 'baseline 未匹配'
          : v.kind === 'baseline_empty' ? 'baseline 为空'
            : v.kind === 'baseline_no_metrics' ? 'baseline 无可比指标'
              : v.kind === 'baseline_missing' ? 'baseline 有、当前无'
                : v.kind === 'missing' ? '缺少数据'
                  : v.kind === 'loso' ? '留一人'
                    : v.kind === 'min' ? '绝对门槛' : '上限';
      const side = v.side ? `/${v.side}` : '';
      const name = v.track != null ? `#${v.track} ${v.action}${side}` : `${v.action}${side}`;
      lines.push(`| ${name} | ${v.metric} | ${v.value ?? '—'} | ${v.threshold ?? '—'} | ${src} |`);
    }
    lines.push('');
  }
}

/** 留一人验证：退化 = 留出 − 训练，负数才是退化。 */
function renderLoso(loso, lines) {
  if (!loso) return;
  lines.push('## 留一人验证（LOSO）', '');
  if (!loso.folds.length) {
    lines.push('没有可用的 fold（需要至少 2 个带 `subject` 的受试）。', '');
    return;
  }
  lines.push('阈值只在训练集上拟合，留出者完全不参与；Δ = 留出 − 训练，负数是退化。', '');
  for (const f of loso.folds) {
    lines.push(`### 留出 ${f.subject}（训练 ${f.trainClips} 段 / 留出 ${f.heldoutClips} 段 · ${f.paramsHash}）`, '');
    const rows = f.deltas.filter((d) => d.recallA !== null || d.recallB !== null
      || d.precisionA !== null || d.precisionB !== null);
    if (!rows.length) {
      lines.push('没有可比较的动作。', '');
      continue;
    }
    lines.push('| 动作 | 训练 recall | 留出 recall | Δ | 训练 precision | 留出 precision | Δ |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const d of rows) {
      lines.push(`| ${rowLabel(d)} | ${d.recallA ?? '—'} | ${d.recallB ?? '—'} | ${fmtDelta(d.recallDelta)}`
        + ` | ${d.precisionA ?? '—'} | ${d.precisionB ?? '—'} | ${fmtDelta(d.precisionDelta)} |`);
    }
    lines.push('');
  }
  if (loso.warnings?.length) lines.push(`> ⚠ ${loso.warnings.join('；')}`, '');
}

/** --resample：重采样后的指标变化（只列有变化的动作）。 */
function renderResample(rs, lines) {
  if (!rs) return;
  lines.push(`## 帧率敏感性（重采样到 ${rs.fps} fps）`, '');
  lines.push(`- 帧数：${rs.framesBefore} → ${rs.framesAfter}`);
  if (rs.sources?.length) {
    const rates = [...new Set(rs.sources.map((s) => s.fps))];
    lines.push(`- 源帧率：${rates.map((f) => `${rs.sources.filter((s) => s.fps === f).length} 段 ${f ?? '?'} fps`).join('、')}`);
  }
  for (const w of rs.warnings || []) lines.push(`- ⚠ ${w}`);
  const changed = rs.deltas.filter((d) => d.changed);
  if (!changed.length) {
    lines.push('- ✅ 所有动作的 recall / precision / 计数误差都没有变化。', '');
    return;
  }
  lines.push('', '| 动作 | recall Δ | precision Δ | 计数误差 Δ |', '|---|---|---|---|');
  for (const d of changed) {
    lines.push(`| ${rowLabel(d)} | ${fmtDelta(d.recallDelta)} | ${fmtDelta(d.precisionDelta)} | ${fmtDelta(d.countErrDelta)} |`);
  }
  lines.push('', '> Δ = 重采样后 − 原始。15 fps 下 120 ms 只有 2 帧，`minHalfMs`/Hold 会先失效。', '');
}

/** 把嵌套的 profile 覆盖项摊平成 `a.b.c = value`，给报告与 CLI 回显。 */
function flattenParams(obj, prefix = '') {
  const out = [];
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isPlainObj(v)) out.push(...flattenParams(v, key));
    else out.push([key, v]);
  }
  return out;
}

/** --fit 的自动转换结果：明确标「需人工复核」，避免把分位当阈值直接用。 */
function renderFitProfile(fitProfile, lines) {
  if (!fitProfile) return;
  lines.push('## 建议 profile 覆盖（自动拟合，需人工复核）', '');
  const rows = flattenParams(fitProfile.params);
  if (!rows.length) {
    lines.push('没有可自动转换的阈值（分位样本不足或缺少对应标注段）。', '');
    // 空结果也要把具体原因带出来（例如「24 个分位桶不在 v1 映射里」）；
    // 只写通用一句话，等于把 fitToParams 的诊断丢掉。
    if (fitProfile.warnings?.length) lines.push(`> ⚠ ${fitProfile.warnings.join('；')}`, '');
    return;
  }
  lines.push('| 参数 | 拟合值 |', '|---|---|');
  for (const [k, v] of rows) lines.push(`| \`${k}\` | ${v} |`);
  const sources = fitProfile.sources || [];
  if (sources.length) {
    lines.push('', '| 来源分位桶 | n | P5 | P95 |', '|---|---|---|---|');
    for (const s of sources) lines.push(`| ${s.key} | ${s.n} | ${s.p5} | ${s.p95} |`);
  }
  lines.push('',
    '> 只翻译了有信号来源、方向明确的阈值；`onHips` / `head` / `carry` 的距离阈值、',
    '> 有符号方位角与 2D/3D 分支开关仍需人工看分位表决定。写入 profile 前请复核。', '');
  if (fitProfile.warnings?.length) lines.push(`> ⚠ ${fitProfile.warnings.join('；')}`, '');
}

function renderConfusion(conf, lines) {
  if (!conf) return;
  const p = conf.postures;
  lines.push('## 姿态混淆矩阵（帧级）', '');
  if (!p || !p.frames) {
    lines.push('没有可用的姿态标注帧（只标了手臂/计数时不会生成）。', '');
  } else {
    // 多人素材的计数单位是「人帧」：同一帧里两个人各算一次，写「帧」会让人以为分母是视频帧。
    lines.push(`行 = 标注，列 = 判定，共 ${p.frames} ${p.multi ? '人帧（多人素材逐 track 各计一次）' : '帧'}；对角线是判对。`, '');
    lines.push(`| 标注 \\ 判定 | ${p.labels.join(' | ')} | 合计 | 行召回 |`);
    lines.push(`|---|${p.labels.map(() => '---').join('|')}|---|---|`);
    for (let i = 0; i < p.labels.length; i++) {
      const row = p.matrix[i];
      const total = row.reduce((s, v) => s + v, 0);
      const rec = total ? (row[i] / total).toFixed(2) : '—';
      lines.push(`| ${p.labels[i]} | ${row.join(' | ')} | ${total} | ${rec} |`);
    }
    lines.push('');
    lines.push(`> 跳过：未检出 ${p.emptySkipped} 帧，标注冲突 ${p.ambiguous} 帧，`
      + `\`!姿态\` 反例 ${p.negatedSkipped} 帧。冲突帧是标注错误（同一帧被标成两个姿态），不算模型错。`, '');
  }

  const a = conf.arms;
  if (a && a.frames) {
    lines.push('## 手臂共现（帧级）', '');
    lines.push(`matrix[i][j] = 第 i、j 个动作同时为真的帧数（共 ${a.frames} ${a.multi ? '人帧' : '帧'}）。`
      + '手臂是多标签、可以同时成立，不能做混淆矩阵。', '');
    const excluded = a.excludedContext || [];
    if (excluded.length) {
      lines.push(`> 上下文事件 ${excluded.join('、')} 不计入：它只回答「人在设备旁」，不是手臂动作`
        + '（与 none/noArm 反例、清单覆盖度同一口径）。', '');
    }
    lines.push(`| | ${a.labels.join(' | ')} |`);
    lines.push(`|---|${a.labels.map(() => '---').join('|')}|`);
    for (let i = 0; i < a.labels.length; i++) {
      lines.push(`| ${a.labels[i]} | ${a.matrix[i].join(' | ')} |`);
    }
    lines.push('');
  }
}

function renderGroups(groups, lines) {
  for (const [key, title] of [['camera', '机位'], ['subject', '受试']]) {
    const g = groups?.[key];
    if (!g || !g.groups.length) continue;
    // 全是"(未标注)"时不渲染：一整个分组表只有一行"(未标注)"，纯噪声
    if (!g.groups.some((x) => x.name !== '(未标注)')) continue;
    // 分组里有素材、但一段可评估的动作都没标（例如 8 段硬负例各占一个机位）：
    // 空表只会淹没真正有数字的分组，直接跳过；它们在逐段明细里仍然可见。
    const withData = g.groups.filter((x) => (x.summary || []).length > 0);
    if (!withData.length) continue;
    lines.push(`## 分组统计 · 按${title}`, '');
    for (const group of withData) {
      lines.push(`### ${group.name}（${group.clips} 段）`, '');
      lines.push('| 动作 | recall [95%CI] (n) | precision [95%CI] (n) | 计数误差/20次 |');
      lines.push('|---|---|---|---|');
      for (const r of group.summary) {
        lines.push(`| ${rowLabel(r)} | ${fmtRate(r.recall, r.recallCI, r.nRecall)}`
          + ` | ${fmtRate(r.precision, r.precisionCI, r.nPrecision)} | ${r.countErr ?? '—'} |`);
      }
      lines.push('');
    }
    if (g.degradation.length) {
      lines.push(`### 跨${title}退化`, '');
      lines.push('| 动作 | recall 极差 | precision 极差 | 组数 |');
      lines.push('|---|---|---|---|');
      for (const d of g.degradation) {
        lines.push(`| ${d.action} | ${d.recallSpread ?? '—'} | ${d.precisionSpread ?? '—'} | ${d.groups} |`);
      }
      lines.push('', '> 只统计有名字的组；"(未标注)"不参与极差，否则等于拿未知当对照组。', '');
    }
  }
}

function renderScenes(scenes, lines) {
  const rows = scenes?.rows || [];
  if (!rows.some((r) => r.scene !== '(未标注)')) return;
  lines.push('## 分组统计 · 按场景', '');
  lines.push('> 场景标签写在 labels 或段上（back / occluded / lost_kp / upper_body / hands_only …）。'
    + '一个段可以属于多个场景，各场景的段数**不可相加**。', '');
  for (const group of rows) {
    lines.push(`### ${group.scene}（${group.segments} 段）`, '');
    lines.push('| 动作 | recall [95%CI] (n) | precision [95%CI] (n) | 计数误差/20次 |');
    lines.push('|---|---|---|---|');
    for (const r of group.summary) {
      lines.push(`| ${rowLabel(r)} | ${fmtRate(r.recall, r.recallCI, r.nRecall)}`
        + ` | ${fmtRate(r.precision, r.precisionCI, r.nPrecision)} | ${r.countErr ?? '—'} |`);
    }
    lines.push('');
  }
}

function renderAbstain(a, lines) {
  if (!a || !a.segments) return;
  lines.push('## 弃权段（信息不足时的正确行为）', '');
  lines.push(`- 段：${a.segments}（通过 ${a.passed} / 失败 ${a.failed}），通过率 **${a.passRate ?? '—'}**`);
  lines.push(`- 帧：${a.frames}，其中出现确定姿态/手臂动作的 **${a.wrongFrames}** 帧`
    + `（误断言率 ${a.wrongFrameRate ?? '—'}）`);
  const wrongPosture = Object.entries(a.wrongPosture || {}).sort((x, y) => y[1] - x[1]);
  const wrongFlags = Object.entries(a.wrongFlags || {}).sort((x, y) => y[1] - x[1]);
  const wrongReps = Object.entries(a.wrongReps || {}).sort((x, y) => y[1] - x[1]);
  if (wrongPosture.length) lines.push(`- 误断言姿态：${wrongPosture.map(([k, n]) => `${k}×${n}`).join('、')}`);
  if (wrongFlags.length) lines.push(`- 误断言手臂：${wrongFlags.map(([k, n]) => `${k}×${n}`).join('、')}`);
  if (wrongReps.length) lines.push(`- 误断言计数：${wrongReps.map(([k, n]) => `${k}×${n}`).join('、')}`);
  lines.push('', '> `upper_upright` / `upper_lean` 是上半身推断，弃权段允许出现；'
    + '只有 stand/sit/crouch 和手臂动作才算硬判。', '');
}

function renderHandsOnly(h, lines) {
  if (!h || !h.frames) return;
  lines.push('## hands-only（画面里只有手，没有可判定的人体）', '');
  lines.push(`- 素材 ${h.clips} 段 / ${h.frames} 帧；检出 ${h.hands} 只手`
    + `（有手的帧 ${h.withHands}）`);
  lines.push(`- 手势判定：decided ${h.decided} / unknown ${h.unknown} / edge ${h.edge}`
    + `（decided 比例 ${h.decidedRate ?? '—'}）`);
  const shapes = Object.entries(h.shapes || {}).sort((a, b) => b[1] - a[1]);
  if (shapes.length) lines.push(`- 手势分布：${shapes.map(([k, n]) => `${k}×${n}`).join('、')}`);
  lines.push(`- 侧别：L ${h.sides?.L ?? 0} / R ${h.sides?.R ?? 0} / 未知 ${h.sides?.unknown ?? 0}`);
  lines.push('', '> 这些帧没有人体：姿态/手臂动作本就不该判。手势指标仍由 gesture 段统计；'
    + '`unknown`/`edge` 是弃权，不算错但说明这条路径没给出信息。', '');
}

function renderConditions(cond, lines) {
  const rows = cond?.rows || [];
  if (!rows.some((r) => r.condition !== '(无条件)')) return;
  lines.push('## 条件分桶（准确率在哪一档画面下掉下去）', '');
  lines.push('> 按段的多数帧给信号状态打标签：朝向、腕/髋/踝可见性、腿可用性、'
    + '尺度来源、是否外推、宽框。一个段可命中多个条件，n 不可相加。', '');
  lines.push('> `facing:*` 优先取人工 `scene` 标签（back / front / side）；没有人工标签时才用'
    + '模型 `signals.body.facing`。两者矛盾时另记 `facing_conflict`——'
    + '这是「模型朝向不可信」的证据（背身时 MediaPipe 可能把左右肩标反），不要当成画面条件。', '');
  lines.push('| 条件 | 段数 | 动作 | recall (n) | precision (n) | 计数误差/20次 |');
  lines.push('|---|---|---|---|---|---|');
  for (const group of rows) {
    for (const r of group.summary) {
      lines.push(`| ${group.condition} | ${group.segments} | ${rowLabel(r)}`
        + ` | ${r.recall ?? '—'} (${r.nRecall})`
        + ` | ${r.precision ?? '—'} (${r.nPrecision}) | ${r.countErr ?? '—'} |`);
    }
    if (!group.summary.length) {
      lines.push(`| ${group.condition} | ${group.segments} | — | — | — | — |`);
    }
  }
  lines.push('');
}

function renderTemporal(t, lines) {
  if (!t || (!t.latency.length && !t.flicker.length)) return;
  lines.push('## 事件时延与抖动', '');
  lines.push(`已标注素材总时长 ${t.minutes} 分钟。`
    + (t.multiTrack ? `多人素材按人·分钟折算计抖动（共 ${t.personMinutes} 人·分钟）。` : ''), '');

  lines.push('### 事件时延（标签起点 → 首次判定为真）', '');
  if (!t.latency.length) {
    lines.push('没有通过的正例段，无法测时延。', '');
  } else {
    lines.push('| 动作 | n | 中位 ms | P95 ms | 最大 ms |');
    lines.push('|---|---|---|---|---|');
    for (const r of t.latency) {
      lines.push(`| ${r.action} | ${r.n} | ${r.medianMs} | ${r.p95Ms} | ${r.maxMs} |`);
    }
    lines.push('', '> 姿态类多为 0：标注段起点时动作往往已经成立。真正有含义的是事件类（倒地、举手、挥手）。', '');
  }

  lines.push('### 抖动（状态翻转次数）', '');
  if (!t.flicker.length) {
    lines.push('没有可统计的动作。', '');
  } else {
    lines.push('| 动作 | 翻转次数 | 次/分钟 |');
    lines.push('|---|---|---|');
    for (const r of t.flicker) {
      lines.push(`| ${r.action} | ${r.runs} | ${r.perMinute ?? '—'} |`);
    }
    lines.push('', '> 翻转 = 该动作从 off 变为 on 的次数（一个连续状态段算一次）。数值越大判定越不稳。'
      + (t.multiTrack ? '多人素材的「次/分钟」以人·分钟为分母（各 track 在场时长之和），不是视频分钟。' : ''), '');
  }
}

function renderSweep(sweep, lines) {
  if (!sweep) return;
  lines.push(`## 灵敏度扫描 · \`${sweep.key}\`（基准 ${sweep.baseValue}）`, '');
  if (!sweep.variants.length) {
    lines.push('该参数 ±10%/±20% 取整后与原值相同，没有可扫描的变体。', '');
    return;
  }
  const rows = [];
  for (const v of sweep.variants) for (const d of v.deltas) rows.push({ v, d });
  if (!rows.length) {
    lines.push('±20% 内没有任何动作的指标发生变化。', '');
    return;
  }
  lines.push('| 值 | 倍率 | 动作 | recall | Δ | precision | Δ | 计数误差/20次 | Δ |');
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const { v, d } of rows) {
    const action = d.removed ? `${rowLabel(d)}（消失）` : rowLabel(d);
    lines.push(`| ${v.value} | ${fmtPct(v.factor)} | ${action}`
      + ` | ${d.recall ?? '—'} | ${fmtDelta(d.recallDelta)}`
      + ` | ${d.precision ?? '—'} | ${fmtDelta(d.precisionDelta)}`
      + ` | ${d.countErr ?? '—'} | ${fmtDelta(d.countErrDelta)} |`);
  }
  lines.push('', '> 只列出指标发生变化的动作；未列出表示该扰动没有影响。', '');
}

export function toMarkdown(report) {
  if (report.mode === 'compare') return toCompareMarkdown(report);
  const lines = [];
  lines.push('# 姿态动作评估报告', '');
  // 段数/帧数必须同口径：clips 只有带 labels 的素材，totalFrames 却包含被跳过的无 labels 帧。
  // 以前写成「N 段，共 M 帧」，M 里的未评估帧没人认领。
  const evaluated = Number.isFinite(report.evaluatedFrames) ? report.evaluatedFrames : report.totalFrames;
  const unlabeled = Math.max(0, (report.totalFrames || 0) - evaluated);
  lines.push(`- 素材：${report.clips.length} 段标注，共 ${evaluated} 帧`
    + (unlabeled ? `；另有 ${unlabeled} 帧没有 labels，未参与评估` : ''));
  lines.push(`- profile：${report.profile || '默认阈值'}`);
  if (report.paramsHash) {
    const tag = report.paramsModel ? `（${report.paramsModel} 生效口径）` : '';
    const extra = report.profileHash && report.profileHash !== report.paramsHash
      ? `；profile 声明口径指纹 ${report.profileHash}` : '';
    lines.push(`- 参数指纹：${report.paramsHash}${tag}${extra}`);
  }
  if (report.paramsHashMixedModels) lines.push('- ⚠ 本次评估混合了多个模型档位：报告头指纹按 profile 声明口径给出，各素材回放按各自 meta.model 合并阈值');
  if (report.profileModel) lines.push(`- profile 声明模型：${report.profileModel}`);
  if (report.models?.length) lines.push(`- 数据模型：${report.models.join('、')}`);
  if (report.modelWarning) lines.push(`- ⚠ **${report.modelWarning}**`);
  if (report.objects?.length) lines.push(`- 物体模型：${report.objects.map(formatObject).join('、')}`);
  if (report.objectWarning) lines.push(`- ⚠ **${report.objectWarning}**`);
  for (const w of report.scanWarnings || []) lines.push(`- ⚠ ${w}`);
  lines.push(`- 生成时间：${new Date().toISOString()}`, '');

  lines.push('## 按动作汇总', '');
  lines.push('| 动作 | TP | FN | FP | recall [95%CI] (n) | precision [95%CI] (n) | 计数误差/20次 |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const r of report.summary) {
    // 多人口径每行一个 track；逐侧段再按 /L、/R 分行。旧报告没有这两个字段时输出逐字不变。
    const side = r.side ? `/${r.side}` : '';
    const name = r.track !== undefined && r.track !== null ? `#${r.track} ${r.action}${side}` : `${r.action}${side}`;
    lines.push(`| ${name} | ${r.tp} | ${r.fn} | ${r.fp}`
      + ` | ${fmtRate(r.recall, r.recallCI, r.nRecall)}`
      + ` | ${fmtRate(r.precision, r.precisionCI, r.nPrecision)} | ${r.countErr ?? '—'} |`);
  }
  lines.push('',
    '> recall 只统计正例段；precision 的 FP 来自反例段（`!动作` / `none` / `noArm`）以及 `none` 窗口内的乱计数。',
    '> `nPrecision = TP + FP` 是「被打分的判定次数/事件数」，不是一个反例段算一次：'
    + '一个反例段可以贡献多个 FP，所以不能拿 `nPrecision` 与「反例 ≥20 段」的采集口径直接比较。',
    '> 区间是 Wilson 95%，段之间并不独立，所以是近似——但 n=3 时它不会让你以为 100% 是真的。', '');

  renderGates(report.gates, lines);
  renderLoso(report.loso, lines);
  renderResample(report.resample, lines);
  renderGestures(report.gestures, lines);
  renderScenes(report.scenes, lines);
  renderAbstain(report.abstain, lines);
  renderHandsOnly(report.handsOnly, lines);
  renderConditions(report.conditions, lines);
  renderConfusion(report.confusion, lines);
  renderGroups(report.groups, lines);
  renderTemporal(report.temporal, lines);

  lines.push('## 逐段明细', '');
  for (const c of report.clips) {
    const bad = c.segments.filter((s) => !s.pass);
    lines.push(`### ${c.clip || '(未命名)'} — ${c.duration_s}s / ${c.frames} 帧`);
    const meta = [
      c.camera && `机位 ${c.camera}`,
      c.subject && `受试 ${c.subject}`,
      c.lighting && `光照 ${c.lighting}`,
      c.note && `备注 ${c.note}`,
    ].filter(Boolean).join(' · ');
    if (meta) lines.push(meta);
    lines.push(`通过 ${c.segments.length - bad.length}/${c.segments.length}`);
    // 0 检出 = 模型整整一段没输出：所有段按 FN 计，但 track 标注无法校验。
    // 不写这句，「label.track 写错」和「模型全漏」在报告里长得一模一样。
    if (c.detectedFrames === 0) {
      lines.push('', `> ⚠ 整段 0 检出（${c.frames} 帧里一个人都没检出）：段按 FN / 弃权计，`
        + '`track` 标注无法校验。先确认模型是否真的跑起来、导出是否完整，再谈准确率。'
        + '反例段已标为不可判别（uninformative），不计入 precision。');
    }
    if (bad.length) {
      lines.push('', '| 动作 | 期望/实测 | 区间 | 帧 | 关键信号（min/中位/max） | 实际出现 / 误报来源 |');
      lines.push('|---|---|---|---|---|---|');
      for (const s of bad) {
        const side = s.side ? `/${s.side}` : '';
        const name = s.track !== undefined && s.track !== null ? `#${s.track} ${s.action}${side}` : `${s.action}${side}`;
        lines.push(`| ${name} | ${expectationText(s)} | ${intervalLabel(s)}`
          + ` | ${s.fail?.frames ? s.fail.frames.join('–') : '—'}`
          + ` | ${signalLabel(s.fail?.signals)} | ${evidenceText(s)} |`);
      }
    }
    lines.push('');
  }

  renderSweep(report.sweep, lines);
  renderFitProfile(report.fitProfile, lines);

  // 没有分位数据时不渲染空表：`--fit` 在空素材/无标注时 fit 为 {}，
  // 一张只有表头的分位表会被误读成「拟合过了但没值」。
  if (report.fit && Object.keys(report.fit).length) {
    lines.push('## 信号分位 · 按标注动作段分组（用于替换手写阈值）', '');
    lines.push('| 动作 / 信号 | n | P5 | P50 | P95 | min | max |');
    lines.push('|---|---|---|---|---|---|---|');
    for (const [k, v] of Object.entries(report.fit)) {
      lines.push(`| ${k} | ${v.n} | ${v.p5} | ${v.p50} | ${v.p95} | ${v.min} | ${v.max} |`);
    }
    lines.push('',
      '> 怎么用：下限型阈值取 P5 往下留余量，上限型取 P95 往上留余量，',
      '> 角度类留 10~15°（或 10%），不要贴着分位写。',
      '> 分位是「这段数据里 95% 的帧都低于此值」，不是阈值本身——阈值要靠留余量。',
      '> 反例段不参与分位计算。', '');
  }
  return lines.join('\n');
}

function renderGroupDeltas(title, rows, key, lines) {
  const real = (rows || []).filter((r) => r.deltas.length);
  if (!real.length) return;
  lines.push(`## ${title}（Δ = B − A）`, '');
  lines.push(`| ${key === 'scene' ? '场景' : '条件'} | 段数 A→B | 动作 | recall A | B | Δ | precision A | B | Δ |`);
  lines.push('|---|---|---|---|---|---|---|---|---|');
  for (const g of real) {
    const seg = `${g.segmentsA ?? '—'}→${g.segmentsB ?? '—'}`;
    for (const d of g.deltas) {
      lines.push(`| ${g[key]} | ${seg} | ${rowLabel(d)}`
        + ` | ${d.recallA ?? '—'} | ${d.recallB ?? '—'} | ${fmtDelta(d.recallDelta)}`
        + ` | ${d.precisionA ?? '—'} | ${d.precisionB ?? '—'} | ${fmtDelta(d.precisionDelta)} |`);
    }
  }
  lines.push('', '> 分组来自 labels 的 scene / 条件标签，A、B 用的是同一批段；'
    + '一个段可命中多个场景/条件，组间 n 不可相加。', '');
}

function renderCompareAbstain(c, lines) {
  if (!c) return;
  const fmt = (x) => (x ? `${x.passed}/${x.segments} 通过（误断言 ${x.wrongFrames}/${x.frames} 帧）` : '—');
  lines.push('## 弃权段 A/B', '');
  lines.push(`- A：${fmt(c.a)}${c.a?.passRate != null ? ` · 通过率 ${c.a.passRate}` : ''}`);
  lines.push(`- B：${fmt(c.b)}${c.b?.passRate != null ? ` · 通过率 ${c.b.passRate}` : ''}`);
  lines.push(`- Δ 通过率：${fmtDelta(c.passRateDelta)}；Δ 误断言率：${fmtDelta(c.wrongFrameRateDelta)}`, '');
}

function renderCompareHandsOnly(c, lines) {
  if (!c) return;
  const fmt = (x) => (x
    ? `${x.frames} 帧 / ${x.hands} 手 · decided ${x.decided} / unknown ${x.unknown} / edge ${x.edge}`
    + `${x.decidedRate != null ? `（${x.decidedRate}）` : ''}`
    : '—');
  lines.push('## hands-only A/B', '');
  lines.push(`- A：${fmt(c.a)}`);
  lines.push(`- B：${fmt(c.b)}`);
  lines.push(`- Δ decided 比例：${fmtDelta(c.decidedRateDelta)}`, '');
}

export function toCompareMarkdown(report) {
  const lines = [];
  lines.push('# profile 对比', '');
  lines.push(`- A：${report.a.label || '默认阈值'} · ${report.a.paramsHash}`);
  lines.push(`- B：${report.b.label || '默认阈值'} · ${report.b.paramsHash}`);
  if (report.a.models?.length) lines.push(`- 数据模型：${report.a.models.join('、')}`);
  if (report.a.modelWarning) lines.push(`- ⚠ **A：${report.a.modelWarning}**`);
  if (report.b.modelWarning) lines.push(`- ⚠ **B：${report.b.modelWarning}**`);
  for (const w of report.scanWarnings || []) lines.push(`- ⚠ ${w}`);
  const evaluated = Number.isFinite(report.evaluatedFrames) ? report.evaluatedFrames : report.totalFrames;
  const unlabeled = Math.max(0, (report.totalFrames || 0) - evaluated);
  lines.push(`- 素材：${report.clipCount} 段标注，共 ${evaluated} 帧`
    + (unlabeled ? `；另有 ${unlabeled} 帧没有 labels，未参与评估` : ''));
  lines.push(`- 生成时间：${new Date().toISOString()}`, '');

  lines.push('## 指标差异（Δ = B − A）', '');
  lines.push('| 动作 | recall A | B | Δ | precision A | B | Δ | 计数误差/20次 A | B | Δ |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const d of report.deltas) {
    lines.push(`| ${rowLabel(d)} | ${d.recallA ?? '—'} | ${d.recallB ?? '—'} | ${fmtDelta(d.recallDelta)}`
      + ` | ${d.precisionA ?? '—'} | ${d.precisionB ?? '—'} | ${fmtDelta(d.precisionDelta)}`
      + ` | ${d.countErrA ?? '—'} | ${d.countErrB ?? '—'} | ${fmtDelta(d.countErrDelta)} |`);
  }
  lines.push('');

  renderGroupDeltas('场景分组差异', report.sceneDeltas, 'scene', lines);
  renderGroupDeltas('条件分桶差异', report.conditionDeltas, 'condition', lines);
  renderCompareAbstain(report.abstain, lines);
  renderCompareHandsOnly(report.handsOnly, lines);

  lines.push('## 判定变化的段', '');
  if (!report.changes.length) {
    lines.push('没有段的判定发生变化。', '');
  } else {
    lines.push('| 素材 | 动作 | 区间 | A | B |');
    lines.push('|---|---|---|---|---|');
    for (const c of report.changes) {
      const sec = c.sec ? `≈${fmtSec(c.sec[0])}–${fmtSec(c.sec[1])}s` : '—';
      const fmt = (pass, got) => `${pass ? '通过' : '失败'}${typeof got === 'number' ? ` (${got})` : ''}`;
      lines.push(`| ${c.clip || '(未命名)'} | ${c.action} | ${sec} | ${fmt(c.aPass, c.aGot)} | ${fmt(c.bPass, c.bGot)} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

// —— 标注草稿（PLAN §13 R1）---------------------------------------------
// 人工标注最贵的部分不是判断对错，而是「在时间轴上把起止秒数写出来」。
// 这一步交给当前规则生成，人只改边界、删误报、补反例。

/**
 * 区间 → labels 的时间写法：有 video_time 用秒（对着播放器好读），否则用 ts 毫秒。
 * 循环素材的 video_time 会回绕，秒数无法唯一映射 → 一律退回 ts，
 * 这样 evaluate.resolveRange 才能用 start/end 正确解析草稿。
 */
function timeFields(frames, startTs, endTs) {
  const withVideo = frames.filter((f) => Number.isFinite(f.video_time));
  if (withVideo.length && videoTimeMonotonic(frames)) {
    const secAt = (ts) => {
      const hit = withVideo.find((f) => f.ts >= ts) || withVideo[withVideo.length - 1];
      return Math.round(hit.video_time * 100) / 100;
    };
    return { startSec: secAt(startTs), endSec: secAt(endTs) };
  }
  return { start: Math.round(startTs), end: Math.round(endTs) };
}

/**
 * 按当前规则生成 labels 草稿。**只产出正例**：姿态、手臂 flag、计数周期。
 * 反例（`none` / `!动作` / `noArm`）必须人工补 —— 规则不知道「当时其实在做什么」，
 * 自动生成反例等于用自己的判断给自己的准确率打分。
 *
 * 合并窗口 500 ms 是为了把 Hold/streak 造成的 1~2 帧断裂接回去；短于 minMs 的碎片直接丢。
 */
export function autoLabelClip(frames, timeline, { name = null, mergeMs = 500, minMs = 300 } = {}) {
  const segments = [];
  const add = (action, a, b, extra = {}) => {
    if (!(b > a)) return;
    segments.push({ action, ...timeFields(frames, a, b), ...extra });
  };
  // 多人导出逐 track 生成草稿：扁平 timeline 是「每帧主目标」，主目标一换人
  // 草稿就会把两个人的动作写进同一条时间线，且没有 track 字段。
  // 段里写 track_uid（评估器 uid 优先），避免 id/uid 两套空间分叉后指错人。
  const uidOfTrack = new Map();
  for (const f of frames || []) {
    for (const p of (f && Array.isArray(f.persons) ? f.persons : [])) {
      if (p && p.track_uid != null && !uidOfTrack.has(p.track_id)) {
        uidOfTrack.set(p.track_id, p.track_uid);
      }
    }
  }
  const sources = timeline && timeline.tracks instanceof Map
    ? [...timeline.tracks.entries()].map(([track, rows]) => ({ track, rows }))
    : [{ track: null, rows: timeline }];

  for (const { track, rows } of sources) {
    const trackExtra = track == null ? {} : { track: uidOfTrack.get(track) ?? track };
    for (const id of POSTURE_IDS) {
      for (const [a, b] of activeRanges(seriesOf(rows, id), mergeMs)) {
        if (b - a >= minMs) add(id, a, b, trackExtra);
      }
    }
    for (const id of LABEL_FLAG_IDS) {
      for (const [a, b] of activeRanges(seriesOf(rows, id), mergeMs)) {
        if (b - a >= minMs) add(id, a, b, trackExtra);
      }
    }
    for (const id of LABEL_REP_IDS) {
      // 周期起点只能**向前**记：PhaseSequence 计数的同一帧就把 index 归零，所以计数帧上的
      // `repPhase` 已经属于下一周期（'reach'/'down'），拿 `endPhase`（'grasp'/'up'）往回找
      // 永远找不到终点，多周期时起点会一路退到素材开头，段互相重叠。
      // 计数器的相位名不统一：鼓掌是 down→up，拿取是 reach→grasp（PhaseSequence）。
      const startPhase = id === 'grasp' ? 'reach' : 'down';
      let prev = null;
      let cycleStart = null;   // 本周期最早能观测到的一帧
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (r.empty) { prev = null; cycleStart = null; continue; }
        const n = r.act.reps[id];
        const phase = r.act.repPhase?.[id];
        if (prev === null) cycleStart = r.ts;   // 新一段观测的第一个非空帧
        else if (phase === startPhase && n === prev && cycleStart === null) cycleStart = r.ts;
        if (prev !== null && n > prev) {
          add(id, cycleStart ?? r.ts, r.ts, { count: n - prev, ...trackExtra });
          cycleStart = null;   // 下一次计数从计数后的第一个起步相位帧重新算
        }
        prev = n;
      }
    }
  }

  const startOf = (s) => (Number.isFinite(s.startSec) ? s.startSec * 1000 : (s.start ?? 0));
  segments.sort((a, b) => startOf(a) - startOf(b));

  return {
    name: name || null,
    source: 'autolabel draft',
    generated_at: new Date().toISOString(),
    model: frames.meta?.model ?? null,
    note: '正例由当前规则自动生成，边界需人工校正；反例（none / !动作 / noArm）必须人工补，否则 precision 恒为 1。',
    segments,
  };
}

// —— R13-3 物体模型指纹 ------------------------------------------------
// 动作阈值看 model/delegate，PPE 还要看「是不是同一个检测器 + 同一套类别顺序」。
// 导出 meta 的 objects 段由 app.js 写；旧数据没有它时一律返回空，不阻断评估。

const shortHash = (h) => String(h).slice(0, 12);

/**
 * 从多份帧文件的 meta 里汇总物体模型；只去重、不推断。
 *
 * 去重键优先用**类别数组本身**，而不是 labelsHash：hash 会随指纹实现/构建版本变化
 * （试点导出里同一套 ["panel","valve","gauge"] 就出现了两个 hash），只比 hash 会把
 * 同一套类别误报成「跨模型」。旧导出的类别在 meta 顶层 labels，新导出在 objects.labels。
 * 两者都没有时才退回 hash（只能假设 hash 相同即同一套）。
 */
export function objectsInfo(loaded) {
  const entries = (loaded || [])
    .map((i) => {
      const o = i && i.meta && i.meta.objects;
      if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
      // 三处来源按新→旧：objects.labels（本次起写入）、meta 顶层 labels（部分旧导出）、
      // params.perception.objects.labels（试点那批导出实际写在这里）。
      const rawLabels = Array.isArray(o.labels) ? o.labels
        : Array.isArray(i.meta?.labels) ? i.meta.labels
          : i.meta?.params?.perception?.objects?.labels;
      const labels = Array.isArray(rawLabels) ? rawLabels.map(String) : null;
      return {
        backend: o.backend ?? null,
        model: o.model ?? null,
        inputSize: o.inputSize ?? null,
        modelHash: o.modelHash ?? null,
        labelsHash: o.labelsHash ?? null,
        labels,
      };
    })
    .filter(Boolean);
  const byKey = new Map();
  for (const item of entries) {
    const sig = Array.isArray(item.labels)
      ? `labels=${JSON.stringify(item.labels)}`
      : `labelsHash=${item.labelsHash}`;
    const key = [item.backend, item.model, item.inputSize, item.modelHash, sig].join('|');
    if (!byKey.has(key)) byKey.set(key, item);
  }
  const models = [...byKey.values()];
  const warning = models.length > 1
    ? `数据来自 ${models.length} 套物体模型（${models.map(formatObject).join('、')}）；PPE 指标不能跨模型合并`
    : null;
  return { models, warning, hashes: [...new Set(models.map((m) => m.modelHash).filter(Boolean))] };
}

/** 报告头用的一行物体模型描述；hash 只显示前 12 位，完整值留在 JSON 里。 */
export function formatObject(o) {
  const parts = [`${o.backend ?? '?'}/${o.model ?? '?'}`];
  if (o.inputSize) parts.push(`@${o.inputSize}`);
  if (o.modelHash) parts.push(`sha256:${shortHash(o.modelHash)}`);
  // 有类别名就写名字（能直接看出两份导出差在哪），没有才退回 hash。
  if (Array.isArray(o.labels) && o.labels.length) parts.push(`labels:${o.labels.join('/')}`);
  else if (o.labelsHash) parts.push(`labels:${shortHash(o.labelsHash)}`);
  return parts.join(' ');
}

/**
 * baseline 与当前数据的物体模型是否不同。
 * 返回 null 表示没有可比信息或一致；返回对象表示不同（message 已含用法提示）。
 * 没有 objects 段的旧报告不做判断——旧数据本来就没有这个字段。
 */
export function objectModelChange(currentHashes, baselineReport) {
  const base = Array.isArray(baselineReport?.objects) ? baselineReport.objects : [];
  const baseHashes = [...new Set(base.map((o) => o?.modelHash).filter(Boolean))];
  const cur = [...new Set((currentHashes || []).filter(Boolean))];
  if (!baseHashes.length || !cur.length) return null;
  if (baseHashes.some((h) => cur.includes(h))) return null;
  return {
    current: cur,
    baseline: baseHashes,
    message: `baseline 与当前数据的物体模型不同（baseline=${baseHashes.map(shortHash).join('、')}`
      + `，当前=${cur.map(shortHash).join('、')}）；确认要比较请加 --allow-model-change`,
  };
}


const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);


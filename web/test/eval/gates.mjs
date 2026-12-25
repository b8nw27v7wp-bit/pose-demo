// gates.mjs — 门槛、相对基线、灵敏度扫描与 A/B 对比。
// 从 evaluate.mjs 拆出（PLAN §19.9）；行为不变。
import { resolveParams, resolveParamsForModel, mergeParams } from '../../js/params.js';
import { GESTURE } from './metrics.mjs';

// —— 门槛 ---------------------------------------------------------------

/**
 * summary 行的唯一键：多人数据每行带 track，用 (track, action)；单人/旧报告没有 track，
 * 退化成 action。只按 action 建 Map 会让多 track 的行互相覆盖，baseline/sweep/A-B/LOSO
 * 只剩最后一条 track —— 门槛会假绿。
 */
// 行的唯一键：动作 + track + 侧。旧报告没有 side 时该段为空，与聚合行同键（向后兼容）。
const rowKey = (r) => `${r?.action ?? ''}\u0000${r?.track ?? ''}\u0000${r?.side ?? ''}`;

/** 行在报告里的显示名：多人时带 #track，避免两张表里的同名动作分不清。 */
const rowLabel = (r) => {
  const side = r?.side ? `/${r.side}` : '';
  return r?.track != null ? `${r.action}${side} #${r.track}` : `${r?.action ?? ''}${side}`;
};

function baselineRows(raw) {
  const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.summary) ? raw.summary : null);
  if (!rows) throw new Error('baseline 需要评估报告里的 summary 数组（用 --json 导出的报告）');
  return new Map(rows.filter((r) => r && typeof r.action === 'string').map((r) => [rowKey(r), r]));
}

/**
 * 门槛判定（PLAN §13 R1）。两类：
 *   绝对门槛：每个**有数据**的动作都要达到 minRecall / minPrecision / 计数误差上限
 *   相对基线：任何动作相对 baseline 下降超过 maxDrop 也算失败
 * recall/precision 为 null 的动作不参与判定，否则只有 FP 没有正例的动作会永远失败。
 */
export function evaluateGates(summary, opts = {}) {
  const {
    minRecall = null, minPrecision = null, maxCountErr = null, maxDrop = 0.05, baseline = null,
    gestureRows = null, minGestureRecall = null, maxGestureAbstain = null,
    abstain = null, minAbstainPass = null, maxWrongAssert = null,
    handsOnly = null, minHandsOnlyDecided = null,
    loso = null, maxLosoDrop = null,
  } = opts;
  const violations = [];
  for (const row of summary || []) {
    const at = {
      ...(row.track != null ? { track: row.track } : {}),
      ...(row.side ? { side: row.side } : {}),
    };
    if (row.recall !== null && Number.isFinite(minRecall) && row.recall < minRecall) {
      violations.push({ action: row.action, ...at, metric: 'recall', value: row.recall, threshold: minRecall, kind: 'min' });
    }
    if (row.precision !== null && Number.isFinite(minPrecision) && row.precision < minPrecision) {
      violations.push({ action: row.action, ...at, metric: 'precision', value: row.precision, threshold: minPrecision, kind: 'min' });
    }
    if (row.countErr !== null && Number.isFinite(maxCountErr) && row.countErr > maxCountErr) {
      violations.push({ action: row.action, ...at, metric: 'countErr', value: row.countErr, threshold: maxCountErr, kind: 'max' });
    }
  }
  // 手势门槛只有在数据里真的标了手势段时才判；否则空素材会「全绿」——那是最坏的绿灯
  const gestureGate = Number.isFinite(minGestureRecall) || Number.isFinite(maxGestureAbstain);
  if (gestureGate) {
    const rows = (gestureRows && gestureRows.shapes) || [];
    // 只有 none 段窗口里的手势误报时，rows 非空但没有任何 gesture 正/反例标注：
    // recall / 弃权率都是 null，门槛会静默通过。判定依据必须是「有手势段」，
    // 不能只看 rows.length——这正是文档承诺的「缺数据要报出来」。
    const gestureSegments = Number(gestureRows?.segments) || 0;
    if (!gestureSegments) {
      violations.push({
        action: GESTURE, metric: 'gestureRecall', kind: 'missing',
        threshold: minGestureRecall, message: '门槛需要带手势标注的素材',
      });
    } else if (!rows.length) {
      // 标了 gesture 段却没有可计算的行：shape/hand 写法错，或导出没有 hands 字段。
      violations.push({
        action: GESTURE, metric: 'gestureRecall', kind: 'missing',
        threshold: minGestureRecall,
        message: '有手势段但没有可计算的手势指标（检查 shape/hand 写法，或导出是否带 hands）',
      });
    }
    for (const row of rows) {
      if (Number.isFinite(minGestureRecall) && row.recall !== null && row.recall < minGestureRecall) {
        violations.push({
          action: row.shape, metric: 'gestureRecall', value: row.recall,
          threshold: minGestureRecall, kind: 'min',
        });
      }
      if (Number.isFinite(maxGestureAbstain) && row.abstainRate !== null && row.abstainRate > maxGestureAbstain) {
        violations.push({
          action: row.shape, metric: 'gestureAbstain', value: row.abstainRate,
          threshold: maxGestureAbstain, kind: 'max',
        });
      }
    }
  }
  // 弃权门槛：只对「真的标了 abstain 段」的数据生效。没有数据就报 missing，
  // 否则空素材会全绿——这与手势门槛同一理由。
  const abstainGate = Number.isFinite(minAbstainPass) || Number.isFinite(maxWrongAssert);
  if (abstainGate) {
    if (!abstain || !abstain.segments) {
      violations.push({
        action: '(abstain)', metric: 'abstainPass', kind: 'missing',
        threshold: minAbstainPass ?? maxWrongAssert,
        message: '门槛需要带 abstain 标注的素材（信息不足时应当弃权的段）',
      });
    } else {
      if (Number.isFinite(minAbstainPass) && abstain.passRate !== null
        && abstain.passRate < minAbstainPass) {
        violations.push({
          action: '(abstain)', metric: 'abstainPass', value: abstain.passRate,
          threshold: minAbstainPass, kind: 'min',
        });
      }
      if (Number.isFinite(maxWrongAssert) && abstain.wrongFrameRate !== null
        && abstain.wrongFrameRate > maxWrongAssert) {
        violations.push({
          action: '(abstain)', metric: 'wrongAssert', value: abstain.wrongFrameRate,
          threshold: maxWrongAssert, kind: 'max',
        });
      }
    }
  }
  // hands-only：手势判成 decided 的比例（unknown/edge 是弃权，不算错，但太高说明
  // 「只有手」这条路径实际没给出信息）。
  const handsOnlyGate = Number.isFinite(minHandsOnlyDecided);
  if (handsOnlyGate) {
    const hasFrames = Number(handsOnly?.frames) > 0;
    const hasHands = Number(handsOnly?.hands) > 0;
    if (!handsOnly || (!hasFrames && !hasHands)) {
      violations.push({
        action: '(hands_only)', metric: 'handsOnlyDecided', kind: 'missing',
        threshold: minHandsOnlyDecided,
        message: '门槛需要带 hands_only 帧的导出（perception.handsOnly 打开）',
      });
    } else if (!hasHands) {
      // 帧在、手部模型一只都没检出：不是「没采数据」，要指向模型/素材。
      violations.push({
        action: '(hands_only)', metric: 'handsOnlyDecided', kind: 'missing',
        threshold: minHandsOnlyDecided,
        message: 'hands_only 帧里没有检出任何手（检查手部模型是否开启、画面里是否真有手）',
      });
    } else if (handsOnly.decidedRate !== null && handsOnly.decidedRate < minHandsOnlyDecided) {
      violations.push({
        action: '(hands_only)', metric: 'handsOnlyDecided', value: handsOnly.decidedRate,
        threshold: minHandsOnlyDecided, kind: 'min',
      });
    }
  }
  if (baseline) {
    const base = baselineRows(baseline);
    // 精确键（action + track）查不到时，若该动作在 baseline 里只有一行，回退到它：
    // 旧单人报告没有 track 字段，按 (track, action) 精确匹配会一条都比不上、门槛假绿
    //（docs/eval.md 承诺「旧报告没有 track 时仍按动作比对」）。多 track 时不做回退，
    // 避免把某一条随机对到当前行上。
    const byAction = new Map();
    for (const b of base.values()) {
      const list = byAction.get(b.action) || [];
      list.push(b);
      byAction.set(b.action, list);
    }
    let matched = 0;
    let compared = 0;
    const matchedKeys = new Set();
    for (const row of summary || []) {
      let b = base.get(rowKey(row));
      if (!b) {
        const cands = byAction.get(row.action) || [];
        // 旧单人报告没有 track 时可按动作回退；但 side 是后加的维度，
        // 拿旧的聚合行去比逐侧行（或反过来）是苹果比橘子。逐侧行必须显式重跑基线。
        const unsided = cands.filter((c) => !c.side);
        if (!row.side && unsided.length === 1) b = unsided[0];
      }
      if (!b) continue;
      matched += 1;
      matchedKeys.add(rowKey(b));
      for (const metric of ['recall', 'precision']) {
        if (row[metric] === null || row[metric] === undefined || b[metric] === null || b[metric] === undefined) continue;
        compared += 1;
        const floor = +(b[metric] - maxDrop).toFixed(3);
        if (row[metric] < floor) {
          violations.push({
            action: row.action, ...(row.track != null ? { track: row.track } : {}),
            ...(row.side ? { side: row.side } : {}),
            metric, value: row[metric],
            threshold: floor, baseline: b[metric], kind: 'baseline',
          });
        }
      }
    }
    // baseline 有、当前报告整条消失的动作也是回归：以前只遍历当前行，
    // 某个动作不再产出/不再标注时会静默从比较里消失，门槛照常通过。
    for (const [key, b] of base) {
      if (matchedKeys.has(key)) continue;
      violations.push({
        action: b.action,
        ...(b.track != null ? { track: b.track } : {}),
        ...(b.side ? { side: b.side } : {}),
        metric: 'baseline_missing', kind: 'baseline_missing',
        value: '缺失', threshold: '存在',
        message: 'baseline 里有这个动作，当前报告没有对应行（整条消失）',
      });
    }
    // 一条都没匹配上不能当「全部达标」：多半是报告格式或字段变了，静默跳过是最坏的绿灯。
    // 空 baseline（summary 为 [] 或全是无效行）同样是假绿：没有可比较的数据就谈不上"没下降"。
    if (!base.size) {
      violations.push({
        action: '(baseline)', metric: 'matched', value: '0', threshold: '≥1',
        kind: 'baseline_empty', message: 'baseline 里没有任何可比较的 summary 行',
      });
    } else if (matched === 0) {
      violations.push({
        action: '(baseline)', metric: 'matched', value: `0/${base.size}`, threshold: '≥1',
        kind: 'baseline_unmatched',
      });
    } else if (compared === 0) {
      // 行对上了，但两边都没有可比较的 recall/precision（例如全是 null）。
      // 这仍然是“没有可比数据”，不能让 CI 当没下降通过。
      violations.push({
        action: '(baseline)', metric: 'matched', value: `${matched}/${base.size} 行无可比指标`,
        threshold: '≥1', kind: 'baseline_no_metrics',
        message: 'baseline 行存在，但没有可比较的 recall/precision',
      });
    }
  }
  // 留一人验证：留出者相对训练集的退化超过上限即失败（PLAN §13.4：≤10 个百分点）
  if (Number.isFinite(maxLosoDrop) && loso) {
    for (const fold of loso.folds || []) {
      for (const d of fold.deltas || []) {
        for (const metric of ['recall', 'precision']) {
          const delta = d[`${metric}Delta`];
          if (delta !== null && delta < -maxLosoDrop) {
            violations.push({
              action: `${d.action}（留出 ${fold.subject}）`,
              ...(d.track != null ? { track: d.track } : {}),
              ...(d.side ? { side: d.side } : {}),
              metric: `loso_${metric}`,
              value: delta, threshold: -maxLosoDrop, kind: 'loso',
            });
          }
        }
      }
    }
  }
  const configured = Number.isFinite(minRecall) || Number.isFinite(minPrecision)
    || Number.isFinite(maxCountErr) || !!baseline || gestureGate
    || abstainGate || handsOnlyGate
    || Number.isFinite(maxLosoDrop);
  return {
    configured,
    passed: violations.length === 0,
    thresholds: {
      minRecall, minPrecision, maxCountErr, maxDrop, baseline: !!baseline,
      minGestureRecall, maxGestureAbstain,
      minAbstainPass, maxWrongAssert, minHandsOnlyDecided,
      maxLosoDrop,
    },
    violations,
  };
}

// —— 灵敏度扫描 ---------------------------------------------------------

function getPath(obj, key) {
  return key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);
}

/**
 * 生成阈值扰动参数集：±10% / ±20%。整数参数取整**并去重**
 * ——streak=3 的 ±10% 都会四舍五入回 3，不能拿同一个值跑两遍冒充敏感性。
 *
 * 返回的 variant.params 是**原始覆盖项 + 单键覆盖**（mergeParams），不是已解析的全量默认树：
 * 旧实现把 resolveParams(baseParams) 全量树当 profile 传回 replay()，顶层全量 signals 会被当成
 * “profile 显式覆盖”而顶掉 perception.rtmpose.thresholds（maxReach/wristHipMax 变 null、minScore 从 0.45 起算）。
 * model 非空时基准值从 resolveParamsForModel 读取（例如 RTMPose minScore 基准是 0.42 而非 0.45）。
 */
export function sweepVariants(baseParams, key, factors = [-0.2, -0.1, 0.1, 0.2], model = null) {
  const base = model ? resolveParamsForModel(baseParams, model) : resolveParams(baseParams);
  const value = getPath(base, key);
  if (!Number.isFinite(value)) throw new Error(`--sweep 的键必须是数值或路径不存在：${key}`);
  const seen = new Set([value]);
  const variants = [];
  for (const factor of factors) {
    const raw = value * (1 + factor);
    const v = Number.isInteger(value) ? Math.round(raw) : +raw.toFixed(3);
    if (seen.has(v)) continue;
    seen.add(v);
    const patch = {};
    const parts = key.split('.');
    let node = patch;
    for (let i = 0; i < parts.length - 1; i++) node = node[parts[i]] = {};
    node[parts[parts.length - 1]] = v;
    const params = mergeParams(baseParams || {}, patch);
    variants.push({ factor, value: v, params });
  }
  return { key, baseValue: value, variants };
}

function deltaOrNull(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) ? +(b - a).toFixed(3) : null;
}

/** 扰动后的指标 vs 基准，只保留发生变化的行（或 --sweep-actions 指定的行）。 */
export function diffSummary(baseRows, rows, actionsFilter = null) {
  const base = new Map(baseRows.map((r) => [rowKey(r), r]));
  const byKey = new Map(rows.map((r) => [rowKey(r), r]));
  const keys = [...new Set([...baseRows, ...rows].map(rowKey))].sort((ka, kb) => {
    const a = base.get(ka) || byKey.get(ka);
    const b = base.get(kb) || byKey.get(kb);
    return String(a?.action ?? '').localeCompare(String(b?.action ?? ''))
      || ((a?.track ?? -1) - (b?.track ?? -1))
      || String(a?.side ?? '').localeCompare(String(b?.side ?? ''));
  });
  return keys.map((key) => {
    const r = byKey.get(key);
    const b = base.get(key) || {};
    const meta = r || b;
    const extra = {
      ...(meta?.track != null ? { track: meta.track } : {}),
      ...(meta?.side ? { side: meta.side } : {}),
    };
    // 变体里整行消失（例如误报被压到 0）也是一种变化，不能静默丢掉
    if (!r) {
      return {
        action: meta.action, ...extra,
        recall: null, recallDelta: null, precision: null, precisionDelta: null,
        countErr: null, countErrDelta: null, changed: true, removed: true,
      };
    }
    const d = {
      action: meta.action, ...extra,
      recall: r.recall, recallDelta: deltaOrNull(b.recall, r.recall),
      precision: r.precision, precisionDelta: deltaOrNull(b.precision, r.precision),
      countErr: r.countErr, countErrDelta: deltaOrNull(b.countErr, r.countErr),
    };
    d.changed = [d.recallDelta, d.precisionDelta, d.countErrDelta]
      .some((x) => x !== null && Math.abs(x) > 1e-9);
    return d;
  }).filter((r) => (actionsFilter ? actionsFilter.includes(r.action) : r.changed));
}

// —— profile 对比 -------------------------------------------------------

export function compareSummaries(aRows, bRows) {
  const aMap = new Map(aRows.map((r) => [rowKey(r), r]));
  const bMap = new Map(bRows.map((r) => [rowKey(r), r]));
  const keys = [...new Set([...aRows, ...bRows].map(rowKey))].sort((ka, kb) => {
    const a = aMap.get(ka) || bMap.get(ka);
    const b = aMap.get(kb) || bMap.get(kb);
    return String(a?.action ?? '').localeCompare(String(b?.action ?? ''))
      || ((a?.track ?? -1) - (b?.track ?? -1))
      || String(a?.side ?? '').localeCompare(String(b?.side ?? ''));
  });
  return keys.map((key) => {
    const a = aMap.get(key) || {};
    const b = bMap.get(key) || {};
    const meta = aMap.get(key) || bMap.get(key) || {};
    const row = {
      action: meta.action,
      ...(meta.track != null ? { track: meta.track } : {}),
      ...(meta.side ? { side: meta.side } : {}),
      recallA: a.recall ?? null, recallB: b.recall ?? null, recallDelta: deltaOrNull(a.recall, b.recall),
      precisionA: a.precision ?? null, precisionB: b.precision ?? null, precisionDelta: deltaOrNull(a.precision, b.precision),
      countErrA: a.countErr ?? null, countErrB: b.countErr ?? null, countErrDelta: deltaOrNull(a.countErr, b.countErr),
    };
    row.changed = [row.recallDelta, row.precisionDelta, row.countErrDelta]
      .some((x) => x !== null && Math.abs(x) > 1e-9);
    return row;
  });
}

/**
 * 场景 / 条件分组的 A/B：每组下逐动作比较（Δ = B − A）。
 * 两套 profile 用的是同一份 labels，所以分组标签本身不变，变的是每组的判定结果；
 * 某一组只在 A 或 B 里出现时也保留（段数变化本身就是信息）。
 */
export function compareGroupSummaries(a, b, key = 'scene') {
  const rowsA = new Map((a?.rows || []).map((g) => [g[key], g]));
  const rowsB = new Map((b?.rows || []).map((g) => [g[key], g]));
  const names = [...new Set([...rowsA.keys(), ...rowsB.keys()])].sort((x, y) => {
    const xx = String(x); const yy = String(y);
    if (xx.startsWith('(')) return 1;    // (未标注)/(无条件) 放最后
    if (yy.startsWith('(')) return -1;
    return xx.localeCompare(yy);
  });
  return names.map((name) => {
    const ga = rowsA.get(name);
    const gb = rowsB.get(name);
    return {
      [key]: name,
      segmentsA: ga?.segments ?? null,
      segmentsB: gb?.segments ?? null,
      deltas: compareSummaries(ga?.summary || [], gb?.summary || []),
    };
  });
}

const abstainPick = (x) => (x ? {
  segments: x.segments, passed: x.passed, failed: x.failed,
  frames: x.frames, wrongFrames: x.wrongFrames,
  passRate: x.passRate ?? null, wrongFrameRate: x.wrongFrameRate ?? null,
} : null);

/** 弃权段 A/B：通过率与误断言率是「越大/越小越好」的两个方向，只报 Δ，不在这里判好坏。 */
export function compareAbstain(a, b) {
  if (!(a?.segments > 0) && !(b?.segments > 0)) return null;
  return {
    a: abstainPick(a), b: abstainPick(b),
    passRateDelta: deltaOrNull(a?.passRate, b?.passRate),
    wrongFrameRateDelta: deltaOrNull(a?.wrongFrameRate, b?.wrongFrameRate),
  };
}

/** hands-only A/B：decided 比例是唯一可比的连续量；帧/手数只做提示（采样可能不同）。 */
export function compareHandsOnly(a, b) {
  if (!(a?.frames > 0) && !(b?.frames > 0)) return null;
  const pick = (x) => (x ? {
    clips: x.clips, frames: x.frames, hands: x.hands,
    decided: x.decided, unknown: x.unknown, edge: x.edge,
    decidedRate: x.decidedRate ?? null,
  } : null);
  return {
    a: pick(a), b: pick(b),
    decidedRateDelta: deltaOrNull(a?.decidedRate, b?.decidedRate),
  };
}

/** 同一批素材、同一份 labels，逐段比较两份参数下的判定是否变化。 */
export function compareSegments(clipsA, clipsB) {
  const out = [];
  for (let i = 0; i < clipsA.length; i++) {
    const a = clipsA[i];
    const b = clipsB[i];
    if (!a || !b) continue;
    const n = Math.max(a.segments.length, b.segments.length);
    for (let j = 0; j < n; j++) {
      const sa = a.segments[j];
      const sb = b.segments[j];
      if (!sa || !sb || sa.pass === sb.pass) continue;
      out.push({
        clip: a.clip,
        action: sa.action,
        ...(sa.side ? { side: sa.side } : {}),
        sec: sa.fail?.sec ?? sb.fail?.sec ?? null,
        aPass: sa.pass,
        bPass: sb.pass,
        aGot: sa.got,
        bGot: sb.got,
      });
    }
  }
  return out;
}

export { rowLabel };

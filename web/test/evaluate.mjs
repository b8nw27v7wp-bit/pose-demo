#!/usr/bin/env node
// evaluate.mjs — 离线评估与阈值拟合的 CLI（实现已拆到 ./eval/*，见 PLAN §19.9）。
//
// 用法：
//   node web/test/evaluate.mjs --input clips/a.json --labels labels/a.json
//   node web/test/evaluate.mjs --dir eval-data --recursive --profile web/profiles/pilot-panel.json
//   node web/test/evaluate.mjs --dir eval-data --fit --fit-out /tmp/fit.json
//   node web/test/evaluate.mjs --dir eval-data --loso --max-loso-drop 0.1
//   node web/test/evaluate.mjs --dir eval-data --resample 15
//   node web/test/evaluate.mjs --dir eval-data --compare a.json b.json
//   node web/test/evaluate.mjs --input a.jsonl --timeline [--every N]
//   node web/test/evaluate.mjs --input a.jsonl --autolabel [--out a.labels.json]
//
// 模块边界：
//   ./eval/input.mjs   读帧/labels、目录配对、profile
//   ./eval/replay.mjs  逐帧复算与时间段工具
//   ./eval/metrics.mjs 段语义、指标、手势、混淆/共现、分组、时延
//   ./eval/fit.mjs     分位拟合、profile 转换、重采样
//   ./eval/gates.mjs   门槛、基线、扫描、A/B
//   ./eval/report.mjs  报告、时间线、自动标注、物体模型指纹
// 本文件只保留 CLI 与公共 re-export；单测与其它工具仍从 evaluate.mjs 导入。

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mergeParams, paramsHash, resolveParamsForModel } from '../js/params.js';
import { stripBom } from './frame-io.mjs';
import {
  loadFrames, loadPairs, readProfile, DEFAULT_PROFILE, pairsFromDir,
} from './eval/input.mjs';
import { replay, personsFromFrame } from './eval/replay.mjs';
import {
  evaluateClip, summarize, postureConfusion, armCooccurrence, mergeConfusions, mergeArms,
  gestureSummaryIfAny, groupSummaries, temporalStats, parseSegment, gestureFrames,
  gestureSummary, wilson, normalizeScene, mergeSceneLabels, assertionsInRange,
  conditionTags, sceneFacingOf, summarizeByScene, abstainSummary, handsOnlySummary,
  conditionSummary, normalizeSide,
} from './eval/metrics.mjs';
import {
  fitThresholds, FIT_MIN_SAMPLES, fitToParams, resampleFrames, estimateFps,
} from './eval/fit.mjs';
import {
  evaluateGates, sweepVariants, diffSummary, compareSummaries, compareSegments,
  compareGroupSummaries, compareAbstain, compareHandsOnly,
} from './eval/gates.mjs';
import {
  toTimeline, toMarkdown, toCompareMarkdown, autoLabelClip,
  objectsInfo, objectModelChange, formatObject,
} from './eval/report.mjs';

// —— 参数与用法 ---------------------------------------------------------

function parseArgs(argv) {
  const out = {
    dir: null, dirs: [], recursive: false,
    input: null, labels: null, report: null, profile: null, out: null,
    compare: null, baseline: null, sweep: null, sweepActions: null,
    minRecall: null, minPrecision: null, maxCountErr: null, maxDrop: 0.05,
    allowModelChange: false, allowCameraMismatch: false,
    minGestureRecall: null, maxGestureAbstain: null,
    minAbstainPass: null, maxWrongAssert: null, minHandsOnlyDecided: null,
    loso: false, maxLosoDrop: null, margin: 0.1, fitOut: null, resample: null,
    fit: false, json: false, quiet: false, timeline: false, autolabel: false, every: 1,
  };
  const num = (v, name) => {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${name} 需要数值：${v}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    const val = (name) => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new Error(`${name} 需要一个值`);
      return v;
    };
    if (a === '--dir') {
      const d = val('--dir');
      out.dir = d;
      out.dirs.push(d);
    }
    else if (a === '--recursive') out.recursive = true;
    else if (a === '--input') out.input = val('--input');
    else if (a === '--labels') out.labels = val('--labels');
    else if (a === '--report') out.report = val('--report');
    else if (a === '--profile') out.profile = val('--profile');
    else if (a === '--out') out.out = val('--out');
    else if (a === '--compare') {
      const a1 = next();
      const a2 = next();
      if (!a1 || !a2 || a1.startsWith('--') || a2.startsWith('--')) {
        throw new Error('--compare 需要两个 profile 路径');
      }
      out.compare = [a1, a2];
    }
    else if (a === '--baseline') out.baseline = val('--baseline');
    else if (a === '--allow-model-change') out.allowModelChange = true;
    else if (a === '--allow-camera-mismatch') out.allowCameraMismatch = true;
    else if (a === '--sweep') out.sweep = val('--sweep');
    else if (a === '--sweep-actions') out.sweepActions = val('--sweep-actions').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--min-recall') out.minRecall = num(next(), '--min-recall');
    else if (a === '--min-precision') out.minPrecision = num(next(), '--min-precision');
    else if (a === '--max-count-err') out.maxCountErr = num(next(), '--max-count-err');
    else if (a === '--min-gesture-recall') out.minGestureRecall = num(next(), '--min-gesture-recall');
    else if (a === '--max-gesture-abstain') out.maxGestureAbstain = num(next(), '--max-gesture-abstain');
    else if (a === '--min-abstain-pass') out.minAbstainPass = num(next(), '--min-abstain-pass');
    else if (a === '--max-wrong-assert') out.maxWrongAssert = num(next(), '--max-wrong-assert');
    else if (a === '--min-hands-only-decided') out.minHandsOnlyDecided = num(next(), '--min-hands-only-decided');
    else if (a === '--max-drop') out.maxDrop = num(next(), '--max-drop');
    else if (a === '--loso') out.loso = true;
    else if (a === '--max-loso-drop') out.maxLosoDrop = num(next(), '--max-loso-drop');
    else if (a === '--margin') out.margin = num(next(), '--margin');
    else if (a === '--fit-out') out.fitOut = val('--fit-out');
    else if (a === '--resample') out.resample = num(next(), '--resample');
    else if (a === '--fit') out.fit = true;
    else if (a === '--json') out.json = true;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--timeline') out.timeline = true;
    else if (a === '--autolabel') out.autolabel = true;
    else if (a === '--every') {
      const v = Number(next());
      if (!Number.isInteger(v) || v < 1) throw new Error('--every 必须是正整数');
      out.every = v;
    }
    else if (a === '-h' || a === '--help') out.help = true;
    else throw new Error(`未知参数 ${a}`);
  }
  for (const [k, flag] of [
    ['minRecall', '--min-recall'], ['minPrecision', '--min-precision'],
    ['minGestureRecall', '--min-gesture-recall'], ['maxGestureAbstain', '--max-gesture-abstain'],
    ['maxLosoDrop', '--max-loso-drop'], ['margin', '--margin'], ['maxDrop', '--max-drop'],
    ['minAbstainPass', '--min-abstain-pass'], ['maxWrongAssert', '--max-wrong-assert'],
    ['minHandsOnlyDecided', '--min-hands-only-decided'],
    ['maxLosoDrop', '--max-loso-drop'], ['margin', '--margin'],
  ]) {
    if (out[k] !== null && (out[k] < 0 || out[k] > 1)) throw new Error(`${flag} 必须在 0~1 之间`);
  }
  if (out.maxCountErr !== null && out.maxCountErr < 0) throw new Error('--max-count-err 不能为负');
  if (out.resample !== null && !(out.resample > 0)) throw new Error('--resample 必须是正数（fps）');
  return out;
}

const USAGE = `用法:
  node web/test/evaluate.mjs --input <frames.json> --labels <labels.json>
  node web/test/evaluate.mjs --dir <目录> [--dir <目录> …] [--recursive] [--profile <profile.json>] [--fit] [--report <out.md>] [--json]
  node web/test/evaluate.mjs --input <frames.json> --timeline [--every N]
  node web/test/evaluate.mjs --input <frames.json> --autolabel [--out <labels.json>]
  node web/test/evaluate.mjs --dir <目录> --compare <A.json> <B.json> [--json] [--report <out.md>]
  node web/test/evaluate.mjs --dir <目录> --sweep <a.b.c> [--sweep-actions <a,b>]

  --dir             可重复；目录下 *.frames.json / *.jsonl 配同名 *.labels.json
  --recursive       递归子目录，只返回有同名 labels 的配对（--dir 可重复）
  --timeline        逐帧打印信号与判定，用于对着视频做标注（不是评估）
  --every N         配合 --timeline，每 N 帧打一行（默认 1）
  --autolabel       按当前规则生成 labels 草稿（只含正例，反例仍需人工补）
  --out             配合 --autolabel，写入文件；不给则打印到 stdout
  --compare A B     同一批素材跑两套 profile，输出指标差与判定变化的段
  --sweep <key>     数值参数 ±10%/±20% 的灵敏度扫描，如 actions.holds.point
  --sweep-actions   只列出这几个动作的扫描结果（默认只列发生变化的）
  --min-recall R    每个有数据的动作 recall 下限（0~1），未达标退出码 2
  --min-precision P 同上，precision 下限
  --max-count-err E 计数误差上限（每 20 次的绝对误差）
  --min-gesture-recall R   每种手势的 recall 下限（0~1，帧级）
  --max-gesture-abstain P  手势弃权率上限（unknown / 侧对 / 未检出，0~1）
  --min-abstain-pass R     abstain 段（信息不足、应弃权）的通过率下限（0~1）
  --max-wrong-assert P     abstain 段内出现确定姿态/手臂动作的帧占比上限（0~1）
  --min-hands-only-decided R  hands-only 帧里手势判成 decided 的比例下限（0~1）
  --baseline <报告> 用 --json 导出的旧报告做基线，下降超过 --max-drop（默认 0.05）即失败
  --max-drop R      recall / precision 相对基线允许的下降（0~1，默认 0.05）
  --allow-model-change  允许 baseline 与当前数据使用不同物体模型（默认拒绝比较）
  --allow-camera-mismatch  profile 写明了 camera 但素材机位对不上时仍继续（默认报错）
  --profile <文件>  套用 profile 阈值（与页面同一套参数；operating 等动作必须带）
  --report <文件>   同时把 Markdown 报告写入文件（--compare 同理）
  --json            stdout 只输出 JSON（可配合 --report；状态行走 stderr）
  --quiet           不打印报告与状态行（--report / --json 的输出不受影响）
  --loso            留一人验证：按 labels.subject 轮流留出一人，用其余人拟合阈值后测留出者
  --max-loso-drop R 留出 recall/precision 相对训练集的最大退化（0~1），超出退出码 2
  --margin R        拟合余量比例（默认 0.1），角度/比例按分位值乘此比例留余量
  --fit-out <文件>  配合 --fit，把分位转换成 profile 覆盖项并写入文件
  --resample <fps>  把素材按目标帧率重采样后再评估，报告帧率敏感性（15 fps 验收用）

labels 文件格式见 docs/eval.md。反例写法：{\"action\":\"carry\",\"expect\":false} 或 \"!carry\"；
\"none\" = 姿态和手臂都不许出现；\"noArm\" = 姿态不限，但不许有手臂动作；
\"abstain\" = 信息不足：不许出现确定姿态（站/坐/蹲）和手臂动作，upper_* 与 null 允许。
手势段：{\"action\":\"gesture\",\"hand\":\"L\",\"shape\":\"fist\",\"startSec\":1,\"endSec\":3}；
\"!gesture\" 或 expect:false 是反例，shape 仍写在段里。
scene 标签（back / occluded / lost_kp / upper_body / hands_only …）可写在素材或段上，
报告按标签分组；一个段可以属于多个场景，各场景 n 不可相加。`;

// —— 主流程 -------------------------------------------------------------

/**
 * 用一组参数跑完整评估。confusion=false 时跳过混淆矩阵（扫描只需要 summary）。
 * 每段素材默认按它自己的 meta.model（即产生这份关键点的模型，与页面 activeModel 一致）合并模型专属阈值；
 * 显式传 model 时强制用该模型口径（供 --compare 比较各自声明 model 的 profile）。
 */
function runEvaluation(loaded, params, { confusion = true, model = null, fallbackModel = null } = {}) {
  const clips = [];
  const timelines = [];
  const clipLabels = [];
  const clipFrames = [];
  const confusions = [];
  const arms = [];
  let totalFrames = 0;
  let evaluatedFrames = 0;
  for (const item of loaded) {
    totalFrames += item.frames.length;
    if (!item.labels) continue;
    evaluatedFrames += item.frames.length;
    const m = model || item.meta?.model || fallbackModel || null;
    const timeline = replay(item.frames, params, m);
    clips.push(evaluateClip(item.frames, item.labels, timeline, { params: resolveParamsForModel(params, m) }));
    if (confusion) {
      confusions.push(postureConfusion(timeline, item.labels, item.frames));
      arms.push(armCooccurrence(timeline));
    }
    timelines.push(timeline);
    clipLabels.push(item.labels);
    clipFrames.push(item.frames);
  }
  return {
    clips, timelines, clipLabels, clipFrames, totalFrames, evaluatedFrames,
    confusion: confusion ? { postures: mergeConfusions(confusions), arms: mergeArms(arms) } : null,
    temporal: temporalStats(clips),
    gestures: gestureSummaryIfAny(clips),
    scenes: summarizeByScene(clips),
    abstain: abstainSummary(clips),
    handsOnly: handsOnlySummary(clips),
    conditions: conditionSummary(clips),
  };
}

/**
 * 整段素材 0 检出：既可能是模型全漏，也可能是导出为空/数据对不上模型输入。
 * 关键点层分不出这两种情况，但报告必须说清楚「track 无法校验」，否则
 * label.track 写错会安静地变成一片 FN。返回可直接并入 scanWarnings 的文案。
 */
function zeroDetectionWarnings(clips) {
  return clips
    .filter((c) => c.detectedFrames === 0)
    .map((c) => `素材「${c.clip || '(未命名)'}」：${c.frames} 帧全部 0 检出，`
      + '所有标注段按 FN / 弃权计；`track` 标注无法校验（需先确认模型是否跑起来、导出是否完整）；'
      + '反例段已标为不可判别（uninformative），不计入 precision');
}

/** 每个 clip 的标注口径警告（目前是正例/反例时间重叠），并入报告顶部的 scanWarnings。 */
function clipWarnings(clips) {
  return clips.flatMap((c) => c.warnings || []);
}

function modelInfo(loaded, profile) {
  const metas = loaded.map((i) => i.meta).filter(Boolean);
  const models = [...new Set(metas.filter((m) => m.model).map((m) => `${m.model}/${m.delegate ?? '?'}`))];
  // 用 every 而不是 some：混档目录里只要有一段是别的模型也必须告警，不能因一段匹配就静默放行。
  const warning = profile.model && models.length && !models.every((m) => m.startsWith(`${profile.model}/`))
    ? `profile 声明 model=${profile.model}，数据实际为 ${models.join('、')}；这套阈值可能不适用`
    : null;
  return { models, warning };
}

/**
 * 报告头的生效参数指纹：当所有参与评估的素材解析到同一个模型口径时，指纹按该模型合并后的生效参数计算
 * （例如 refuel.json 未声明 model，跑 rtmpose-m 导出时报告头应是 RTMPose 生效指纹而不是 MediaPipe 默认指纹）。
 * 混合模型目录无法用一个哈希代表全部素材，此时 paramsHash 保留 profile 声明口径并用 mixedModels 标记。
 */
export function reportParamsInfo(loaded, profile, { explicitModel = null } = {}) {
  const items = (loaded || []).filter((i) => i.labels);
  const used = [...new Set(items.map((i) => explicitModel || i.meta?.model || profile.model || null))];
  const mixedModels = used.length > 1;
  const onlyModel = used.length === 1 ? used[0] : (explicitModel || profile.model || null);
  return {
    paramsHash: onlyModel && !mixedModels ? paramsHash(profile.params, onlyModel) : profile.hash,
    profileHash: profile.hash,
    paramsModel: mixedModels ? null : onlyModel,
    mixedModels,
  };
}

/** labels 里是否有「正例段」（非 !动作 / expect:false / none / noArm / abstain）。 */
function clipHasPositiveSegment(labels) {
  const segs = Array.isArray(labels?.segments) ? labels.segments : [];
  return segs.some((seg) => {
    const action = String(seg?.action ?? '').trim().toLowerCase();
    if (!action || action.startsWith('!')) return false;
    if (seg?.expect === false) return false;
    return action !== 'none' && action !== 'noarm' && action !== 'abstain';
  });
}

/**
 * profile 绑定了机位（camera 字段）时，列出机位对不上的素材（labels.camera 缺省的不参与）。
 * `positive` 标明该素材是否含正例段：跨机位硬拦只针对正例素材（ROI 误报风险），
 * 纯反例素材（如 incoming/neg-eq 的跨机位硬负例）只告警放行。
 */
function cameraMismatches(loaded, profile) {
  const declared = Array.isArray(profile?.camera) ? profile.camera : [];
  if (!declared.length) return [];
  const out = [];
  for (const item of loaded) {
    const cam = item.labels?.camera;
    if (typeof cam !== 'string' || !cam.trim()) continue;
    if (!declared.includes(cam.trim().toLowerCase())) {
      out.push({
        label: `${item.labels?.name || path.basename(item.path || '')}（${cam}）`,
        positive: clipHasPositiveSegment(item.labels),
      });
    }
  }
  return out;
}

function cameraMismatchMessage(profile, mismatch, { soft = false } = {}) {
  const names = mismatch.map((m) => (typeof m === 'string' ? m : m.label)).join('、');
  if (soft) {
    return `profile 绑定机位 ${profile.camera.join('/')}，以下素材机位不同但只有反例段（按负例对照放行）：${names}`;
  }
  return `profile 绑定机位 ${profile.camera.join('/')}，素材机位不匹配：${names}。`
    + 'ROI/阈值按绑定机位标定，跨机位复用会放大误报；请改用该机位的 profile，'
    + '或加 --allow-camera-mismatch 仅作诊断重放';
}

/** 灵敏度扫描：同一批素材，逐个扰动值重放。只保留指标有变化的动作（或 --sweep-actions 指定的）。 */
function runSweep(loaded, profile, args, baseSummary = null) {
  // 基准扰动值按实际回放使用的模型口径取（与主评估一致：素材 meta.model 优先于 profile.model）。
  const dataModels = [...new Set(loaded.filter((i) => i.labels).map((i) => i.meta?.model || profile.model || null))];
  const sweepModel = dataModels.length === 1 ? dataModels[0] : (profile.model || null);
  const { key, baseValue, variants } = sweepVariants(profile.params, args.sweep, undefined, sweepModel);
  // 基准指标直接复用主评估的结果，不再重放一遍
  const baseRows = baseSummary || summarize(runEvaluation(loaded, profile.params, { confusion: false }).clips);
  const results = variants.map((v) => {
    const summary = summarize(runEvaluation(loaded, v.params, { confusion: false }).clips);
    return {
      factor: v.factor,
      value: v.value,
      summary,
      deltas: diffSummary(baseRows, summary, args.sweepActions),
    };
  });
  return { key, baseValue, baseSummary: baseRows, variants: results };
}

/**
 * R4：留一人验证（LOSO）。
 *
 * 每个 fold 把一个人的素材整个留出，用其余人拟合阈值，再在留出者上重放。
 * 报「留出 − 训练」的退化，而不是留出者的绝对准确率——后者混了「阈值拟合到了训练者身上」
 * 和「这个人本身难」两件事（PLAN §13.4：留一人退化 ≤10 个百分点）。
 *
 * @returns {{subjects: string[], folds: Array, warnings: string[], maxDrop: number|null}}
 */
function runLoso(loaded, profile, args) {
  const base = runEvaluation(loaded, profile.params, { confusion: false });
  const subjects = [...new Set(base.clips.map((c) => c.subject).filter((s) => typeof s === 'string' && s))].sort();
  if (!subjects.length) throw new Error('--loso 需要 labels.subject（至少 2 个受试）');
  if (subjects.length < 2) throw new Error(`--loso 至少需要 2 个 subject，当前只有 ${subjects.join('、')}`);

  const warnings = [];
  const named = (c) => typeof c.subject === 'string' && c.subject;
  const unlabeled = base.clips.filter((c) => !named(c)).length;
  if (unlabeled) warnings.push(`${unlabeled} 段素材没有 subject（需非空字符串），不参与 LOSO`);

  const folds = [];
  for (const subject of subjects) {
    const trainIdx = [];
    const heldoutIdx = [];
    for (let i = 0; i < base.clips.length; i++) {
      const s = base.clips[i].subject;
      if (s === subject) heldoutIdx.push(i);
      // 非字符串 subject 不会出现在 subjects 里，也就永远不会被留出；不能拿它训练
      else if (named(base.clips[i])) trainIdx.push(i);
    }
    if (!heldoutIdx.length) continue;
    if (!trainIdx.length) {
      warnings.push(`留出 ${subject}：训练集为空，跳过`);
      continue;
    }
    const fit = fitThresholds(
      trainIdx.map((i) => base.clipLabels[i]),
      trainIdx.map((i) => base.timelines[i]),
      trainIdx.map((i) => base.clipFrames[i]),
    );
    const converted = fitToParams(fit, { margin: args.margin });
    if (!Object.keys(converted.params).length) {
      warnings.push(`留出 ${subject}：训练集没有可自动拟合的阈值`);
    }
    const params = mergeParams(profile.params, converted.params);
    // 重放全部素材：训练段与留出段必须在同一套拟合参数下比较，只重放留出者会让噪声不可比
    const run = runEvaluation(loaded, params, { confusion: false });
    const train = summarize(trainIdx.map((i) => run.clips[i]));
    const heldout = summarize(heldoutIdx.map((i) => run.clips[i]));
    folds.push({
      subject,
      trainClips: trainIdx.length,
      heldoutClips: heldoutIdx.length,
      fitted: converted.params,
      fitWarnings: converted.warnings,
      paramsHash: paramsHash(params, profile.model),
      train,
      heldout,
      deltas: compareSummaries(train, heldout),
    });
  }
  for (const w of warnings) if (!args.quiet) console.error(`⚠ ${w}`);
  return { subjects, folds, warnings, maxDrop: args.maxLosoDrop };
}

async function runSingle(args, loaded, profile) {
  // profile 机位绑定：ROI/阈值按固定机位标定，跨机位复用会放大误报（P0）。
  // 硬拦只针对含正例段的素材；纯反例素材（跨机位硬负例对照）只告警放行。
  const camMismatch = cameraMismatches(loaded, profile);
  const camBlocking = camMismatch.filter((m) => m.positive);
  if (camBlocking.length && !args.allowCameraMismatch) {
    throw new Error(cameraMismatchMessage(profile, camBlocking));
  }

  // —— R4：帧率敏感性。重采样会改变帧序号，startFrame/endFrame 标注必须先换掉。
  let evalLoaded = loaded;
  let resampleBase = null;
  if (args.resample) {
    for (const item of loaded) {
      for (const seg of item.labels?.segments || []) {
        if (Number.isFinite(seg.startFrame) || Number.isFinite(seg.endFrame)) {
          throw new Error('--resample 会改变帧序号，请把 startFrame/endFrame 改成 start/end 或 startSec 后再重采样');
        }
      }
    }
    const framesBefore = loaded.reduce((n, i) => n + i.frames.length, 0);
    evalLoaded = loaded.map((i) => ({ ...i, frames: resampleFrames(i.frames, args.resample) }));
    const framesAfter = evalLoaded.reduce((n, i) => n + i.frames.length, 0);
    const baseRun = runEvaluation(loaded, profile.params, { confusion: false });
    // 目标帧率高于源帧率时抽帧只会保留全部原帧（不能补帧）。报告必须说清楚，
    // 否则「--resample 15」跑在 5 fps 素材上会看起来像「15 fps 也没问题」。
    const sources = loaded.map((i) => ({
      clip: i.labels?.name || path.basename(i.path || '') || null,
      fps: estimateFps(i.frames),
    }));
    // 按源帧率归并：同一批 5 fps 素材只报一条，不要把同一条警告重复 N 遍。
    const byFps = new Map();
    for (const s of sources) {
      if (s.fps === null || args.resample <= s.fps * 1.05) continue;
      if (!byFps.has(s.fps)) byFps.set(s.fps, []);
      byFps.get(s.fps).push(s.clip || '素材');
    }
    const warnings = [...byFps.entries()].map(([fps, clips]) => {
      const names = `${clips.slice(0, 3).join('、')}${clips.length > 3 ? ' 等' : ''}`;
      return `${clips.length} 段素材源约 ${fps} fps（${names}），目标 ${args.resample} fps 高于源帧率；`
        + '重采样只会丢帧、不会补帧，本次结果等同原始数据';
    });
    resampleBase = {
      fps: args.resample, framesBefore, framesAfter, sources, warnings,
      baseSummary: summarize(baseRun.clips),
    };
  }

  const run = runEvaluation(evalLoaded, profile.params, { fallbackModel: profile.model });
  // 新门槛（弃权 / hands-only）也必须算进「没有素材就不准绿灯」的判断。
  const gatesWanted = args.minRecall !== null || args.minPrecision !== null
    || args.maxCountErr !== null || !!args.baseline
    || args.minGestureRecall !== null || args.maxGestureAbstain !== null
    || args.minAbstainPass !== null || args.maxWrongAssert !== null
    || args.minHandsOnlyDecided !== null
    || args.maxLosoDrop !== null;
  // 完全没有带 labels 的素材：报「门槛需要带 labels」，不要只说「没有可评估的段」。
  if (gatesWanted && !run.clips.length) throw new Error('门槛需要带 labels 的素材');
  if (args.sweep && !run.clips.length) throw new Error('--sweep 需要带 labels 的素材');
  // 空素材 + 门槛 = 假通过。宁可报错，也不要让 CI 在"什么都没测"时给绿灯。
  // 注意 clips 非空只代表「有 labels 文件」：labels 里只有空 segments 或只有 head/ppe
  // 辅助段时，评估段数是 0，门槛同样会空跑成绿。
  const hasSegments = run.clips.some((c) => (c.segments || []).length > 0);
  if (!hasSegments) {
    throw new Error('没有可评估的标注段：labels 里没有动作段（head / ppe 段由独立评估器评分，不参与本题；'
      + '空素材 + 门槛不能当作达标）');
  }
  const { models, warning } = modelInfo(loaded, profile);
  const pInfo = reportParamsInfo(loaded, profile);
  const scanWarnings = loaded.warnings || [];
  scanWarnings.push(...zeroDetectionWarnings(run.clips), ...clipWarnings(run.clips));
  if (camMismatch.length) {
    const msg = cameraMismatchMessage(profile, camMismatch, { soft: camBlocking.length === 0 });
    scanWarnings.push(msg);
    if (!args.quiet) console.error(`⚠ ${msg}`);
  }
  if (warning && !args.quiet) console.error(`⚠ ${warning}`);
  const objInfo = objectsInfo(loaded);
  if (objInfo.warning && !args.quiet) console.error(`⚠ ${objInfo.warning}`);

  let baseline = null;
  let baselineObjectWarning = null;
  if (args.baseline) baseline = JSON.parse(stripBom(await readFile(args.baseline, 'utf8')));
  if (baseline) {
    const change = objectModelChange(objInfo.hashes, baseline);
    if (change) {
      // 跨模型比较 PPE 指标没有意义：模型换了，阈值与类别语义都可能变。
      // 想继续必须显式加 --allow-model-change，避免 CI 里悄悄比较两套检测器。
      if (!args.allowModelChange) throw new Error(change.message);
      baselineObjectWarning = change.message;
      if (!args.quiet) console.error(`⚠ ${change.message}`);
    }
  }

  const summary = summarize(run.clips);
  const loso = args.loso ? runLoso(evalLoaded, profile, args) : null;
  const resample = resampleBase
    ? {
      fps: resampleBase.fps,
      framesBefore: resampleBase.framesBefore,
      framesAfter: resampleBase.framesAfter,
      sources: resampleBase.sources,
      warnings: resampleBase.warnings,
      deltas: compareSummaries(resampleBase.baseSummary, summary),
    }
    : null;

  const fit = args.fit ? fitThresholds(run.clipLabels, run.timelines, run.clipFrames) : null;
  const converted = fit ? fitToParams(fit, { margin: args.margin }) : null;
  const fitProfile = converted ? {
    name: 'fitness-fit',
    model: models.length === 1 ? models[0].split('/')[0] : null,
    note: `自动拟合（margin=${args.margin}）；只翻译有信号来源的阈值，写入前请对分位表复核`,
    params: converted.params,
    warnings: converted.warnings,
    sources: converted.sources,
  } : null;
  if (args.fitOut) {
    if (!fitProfile) throw new Error('--fit-out 需要配合 --fit');
    const written = {
      name: fitProfile.name, model: fitProfile.model, note: fitProfile.note, params: fitProfile.params,
    };
    await writeFile(args.fitOut, JSON.stringify(written, null, 2), 'utf8');
    if (!args.quiet) console.error(`已写入拟合 profile：${args.fitOut}`);
    if (!Object.keys(fitProfile.params).length && !args.quiet) {
      console.error('⚠ 没有可自动转换的阈值，写出的 profile params 为空；'
        + '请按报告里的分位表人工填写，或先补 stand / sit / armRaised / reaching 标注');
    }
  }

  const report = {
    mode: 'single',
    profile: profile.label,
    profileModel: profile.model,
    profileCamera: profile.camera?.length ? profile.camera : null,
    paramsHash: pInfo.paramsHash,
    profileHash: pInfo.profileHash,
    paramsModel: pInfo.paramsModel,
    paramsHashMixedModels: pInfo.mixedModels,
    models,
    modelWarning: warning,
    scanWarnings,
    objects: objInfo.models,
    objectWarning: objInfo.warning || baselineObjectWarning,
    totalFrames: run.totalFrames,
    // 只有带 labels 的素材进了 clips/summary；帧数分母必须与段数同口径。
    evaluatedFrames: run.evaluatedFrames,
    clips: run.clips,
    summary,
    confusion: run.confusion,
    temporal: run.temporal,
    gestures: run.gestures,
    // 场景 / 弃权 / hands-only / 条件分桶：全部来自同一次 replay，不需要额外跑模型。
    scenes: run.scenes,
    abstain: run.abstain,
    handsOnly: run.handsOnly,
    conditions: run.conditions,
    groups: {
      camera: groupSummaries(run.clips, 'camera'),
      subject: groupSummaries(run.clips, 'subject'),
    },
    gates: evaluateGates(summary, {
      minRecall: args.minRecall,
      minPrecision: args.minPrecision,
      maxCountErr: args.maxCountErr,
      maxDrop: args.maxDrop,
      baseline,
      gestureRows: run.gestures,
      minGestureRecall: args.minGestureRecall,
      maxGestureAbstain: args.maxGestureAbstain,
      abstain: run.abstain,
      minAbstainPass: args.minAbstainPass,
      maxWrongAssert: args.maxWrongAssert,
      handsOnly: run.handsOnly,
      minHandsOnlyDecided: args.minHandsOnlyDecided,
      loso,
      maxLosoDrop: args.maxLosoDrop,
    }),
    sweep: args.sweep ? runSweep(evalLoaded, profile, args, summary) : null,
    loso,
    resample,
    fit,
    fitProfile,
    fitWarnings: converted ? converted.warnings : null,
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!args.quiet) {
    console.log(toMarkdown(report));
  }
  if (args.report) {
    await writeFile(args.report, toMarkdown(report), 'utf8');
    // --json 时 stdout 只留 JSON（管道给 jq / JSON.parse 不能被状态行打断）；
    // --quiet 时连状态行也不要。
    if (!args.quiet) (args.json ? console.error : console.log)(`\n已写入 ${args.report}`);
  }

  const anyFail = run.clips.some((c) => c.segments.some((s) => !s.pass));
  const gateFail = report.gates.configured && !report.gates.passed;
  return (anyFail || gateFail) ? 2 : 0;
}

async function runCompare(args, loaded, a, b) {
  const camWarn = [];
  for (const [tag, prof] of [['A', a], ['B', b]]) {
    const mis = cameraMismatches(loaded, prof);
    if (!mis.length) continue;
    const blocking = mis.filter((m) => m.positive);
    if (blocking.length && !args.allowCameraMismatch) {
      throw new Error(`${tag}：${cameraMismatchMessage(prof, blocking)}`);
    }
    const msg = `${tag}：${cameraMismatchMessage(prof, mis, { soft: blocking.length === 0 })}`;
    camWarn.push(msg);
    if (!args.quiet) console.error(`⚠ ${msg}`);
  }
  // profile 声明了 model 时按各自声明的模型专属阈值回放（否则 A/B 会被 frames.meta.model 压成同一套阈值）。
  const runA = runEvaluation(loaded, a.params, { model: a.model || null, fallbackModel: a.model });
  const runB = runEvaluation(loaded, b.params, { model: b.model || null, fallbackModel: b.model });
  const pInfoA = reportParamsInfo(loaded, a, { explicitModel: a.model || null });
  const pInfoB = reportParamsInfo(loaded, b, { explicitModel: b.model || null });
  if (!runA.clips.some((c) => (c.segments || []).length > 0)) {
    throw new Error('--compare 需要带 labels 的动作段（没有可比较的段；head / ppe 段不参与）');
  }
  const infoA = modelInfo(loaded, a);
  const infoB = modelInfo(loaded, b);
  for (const w of [infoA.warning && `A：${infoA.warning}`, infoB.warning && `B：${infoB.warning}`]) {
    if (w && !args.quiet) console.error(`⚠ ${w}`);
  }
  const summaryA = summarize(runA.clips);
  const summaryB = summarize(runB.clips);
  const report = {
    mode: 'compare',
    a: {
      label: a.label, model: a.model, paramsHash: pInfoA.paramsHash, profileHash: pInfoA.profileHash,
      models: infoA.models, modelWarning: infoA.warning,
      summary: summaryA, confusion: runA.confusion, temporal: runA.temporal,
      scenes: runA.scenes, abstain: runA.abstain, handsOnly: runA.handsOnly,
      conditions: runA.conditions,
    },
    b: {
      label: b.label, model: b.model, paramsHash: pInfoB.paramsHash, profileHash: pInfoB.profileHash,
      models: infoB.models, modelWarning: infoB.warning,
      summary: summaryB, confusion: runB.confusion, temporal: runB.temporal,
      scenes: runB.scenes, abstain: runB.abstain, handsOnly: runB.handsOnly,
      conditions: runB.conditions,
    },
    totalFrames: runA.totalFrames,
    evaluatedFrames: runA.evaluatedFrames,
    scanWarnings: [
      ...(loaded.warnings || []),
      ...zeroDetectionWarnings(runA.clips),
      ...clipWarnings(runA.clips),
      ...camWarn,
    ],
    clipCount: runA.clips.length,
    deltas: compareSummaries(summaryA, summaryB),
    changes: compareSegments(runA.clips, runB.clips),
    // 场景 / 条件 / 弃权 / hands-only 的 A/B：以前只比较按动作汇总，A/B 时这些口径看不见。
    sceneDeltas: compareGroupSummaries(runA.scenes, runB.scenes, 'scene'),
    conditionDeltas: compareGroupSummaries(runA.conditions, runB.conditions, 'condition'),
    abstain: compareAbstain(runA.abstain, runB.abstain),
    handsOnly: compareHandsOnly(runA.handsOnly, runB.handsOnly),
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!args.quiet) {
    console.log(toCompareMarkdown(report));
  }
  if (args.report) {
    await writeFile(args.report, toCompareMarkdown(report), 'utf8');
    if (!args.quiet) (args.json ? console.error : console.log)(`\n已写入 ${args.report}`);
  }
  return 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.dir && !args.input)) {
    console.log(USAGE);
    return args.help ? 0 : 1;
  }
  // 混用输入源时宁可报错：--dir 会覆盖 --input，用户以为评估了 A 文件、实际扫了目录。
  if (args.dirs.length && args.input) throw new Error('--dir 与 --input 只能二选一');
  if (args.dirs.length && args.labels) {
    throw new Error('--labels 只能与 --input 同用（--dir 会自动配对同名 *.labels.json）');
  }
  if (args.autolabel && args.timeline) throw new Error('--autolabel 与 --timeline 只能二选一');
  if (args.out && !args.autolabel) throw new Error('--out 只用于 --autolabel');
  if (args.sweepActions && !args.sweep) throw new Error('--sweep-actions 需要配合 --sweep');
  if (args.fitOut && !args.fit) throw new Error('--fit-out 需要配合 --fit');
  if (args.maxLosoDrop !== null && !args.loso) throw new Error('--max-loso-drop 需要配合 --loso');
  if (args.resample !== null && (args.timeline || args.autolabel)) {
    throw new Error('--resample 只用于评估，不能与 --timeline / --autolabel 同用');
  }
  if (args.compare) {
    const unsupported = [
      args.profile && '--profile',
      args.sweep && '--sweep',
      args.sweepActions && '--sweep-actions',
      args.baseline && '--baseline',
      args.fit && '--fit',
      args.fitOut && '--fit-out',
      args.loso && '--loso',
      args.maxLosoDrop !== null && '--max-loso-drop',
      args.resample !== null && '--resample',
      args.minRecall !== null && '--min-recall',
      args.minPrecision !== null && '--min-precision',
      args.maxCountErr !== null && '--max-count-err',
      args.minGestureRecall !== null && '--min-gesture-recall',
      args.maxGestureAbstain !== null && '--max-gesture-abstain',
      args.minAbstainPass !== null && '--min-abstain-pass',
      args.maxWrongAssert !== null && '--max-wrong-assert',
      args.minHandsOnlyDecided !== null && '--min-hands-only-decided',
    ].filter(Boolean);
    if (unsupported.length) {
      throw new Error(`--compare 是信息性的对比，不支持：${unsupported.join('、')}`);
    }
  }

  if (args.compare) {
    if (args.compare.some((f) => !f)) throw new Error('--compare 需要两个 profile 路径');
    const loaded = await loadPairs(args);
    return runCompare(args, loaded,
      await readProfile(args.compare[0]), await readProfile(args.compare[1]));
  }

  const profile = args.profile ? await readProfile(args.profile) : DEFAULT_PROFILE;
  const params = profile.params;

  // 标注草稿：只复算 + 导出正例段，不做评估
  if (args.autolabel) {
    if (!args.input) throw new Error('--autolabel 需要 --input <frames 文件>');
    const frames = await loadFrames(args.input);
    const draft = autoLabelClip(frames, replay(frames, params), {
      name: path.basename(args.input).replace(/\.[^.]+$/, ''),
    });
    const text = `${JSON.stringify(draft, null, 2)}\n`;
    if (args.out) {
      await writeFile(args.out, text, 'utf8');
      console.log(`已写入 ${args.out}（${draft.segments.length} 段草稿；反例仍需人工补）`);
    } else {
      console.log(text);
    }
    return 0;
  }

  // 标注辅助模式：不做评估，只把逐帧信号打出来
  if (args.timeline) {
    if (!args.input) throw new Error('--timeline 需要 --input <frames.json>');
    const frames = await loadFrames(args.input);
    const lines = [];
    lines.push(`# 逐帧时间线 · ${path.basename(args.input)}`);
    lines.push(`帧数 ${frames.length}，profile ${profile.label || '默认阈值'}`, '');
    lines.push(toTimeline(frames, replay(frames, params), args.every));
    const text = lines.join('\n');
    console.log(text);
    if (args.report) {
      await writeFile(args.report, text, 'utf8');
      console.log(`\n已写入 ${args.report}`);
    }
    return 0;
  }

  const loaded = await loadPairs(args);
  return runSingle(args, loaded, profile);
}

// —— 公共 API re-export（单测/工具仍从 evaluate.mjs 导入） -----------------
export {
  loadFrames, personsFromFrame, replay, parseSegment, gestureFrames, evaluateClip,
  gestureSummary, gestureSummaryIfAny, wilson, summarize, postureConfusion,
  mergeConfusions, armCooccurrence, mergeArms, groupSummaries, temporalStats,
  toTimeline, fitThresholds, FIT_MIN_SAMPLES, fitToParams, resampleFrames, estimateFps,
  evaluateGates, sweepVariants, diffSummary, compareSummaries, compareSegments,
  toMarkdown, toCompareMarkdown, autoLabelClip, pairsFromDir,
  objectsInfo, formatObject, objectModelChange,
  compareGroupSummaries, compareAbstain, compareHandsOnly,
  normalizeScene, mergeSceneLabels, assertionsInRange, conditionTags, sceneFacingOf,
  summarizeByScene, abstainSummary, handsOnlySummary, conditionSummary,
  normalizeSide,
};

// 只有直接运行时才走 CLI；被单测 import 时只暴露函数
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(String(e && e.stack || e));
    process.exit(1);
  });
}



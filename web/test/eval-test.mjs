// eval-test.mjs — 离线评估工具的自测（不依赖浏览器、不依赖实拍素材）
// 运行：node web/test/eval-test.mjs
//
// 这里验证的是**评估器本身对不对**：给它一串已知答案的合成帧，它算出的 recall/precision/
// 计数误差必须符合预期，并且既不能把错的算成对的（抓漏），也不能把对的算成错的（抓错）。
// 它不验证真实场景精度——那需要实拍素材（PLAN §12.3 A）。

import {
  replay, personsFromFrame, evaluateClip, toTimeline, summarize, toMarkdown,
  autoLabelClip, loadFrames, parseSegment, pairsFromDir, fitThresholds,
  wilson, postureConfusion, armCooccurrence, groupSummaries,
  evaluateGates, sweepVariants, diffSummary, compareSummaries, compareSegments,
  compareGroupSummaries, compareAbstain, compareHandsOnly, toCompareMarkdown,
  temporalStats, gestureFrames, gestureSummary, gestureSummaryIfAny,
  fitToParams, resampleFrames, estimateFps, FIT_MIN_SAMPLES,
  objectsInfo, objectModelChange, formatObject,
  normalizeScene, mergeSceneLabels, assertionsInRange, conditionTags, sceneFacingOf,
  summarizeByScene, abstainSummary, handsOnlySummary, conditionSummary,
} from './evaluate.mjs';
import { DEFAULT_PARAMS, mergeParams, profileParams, profileName, paramsHash, validateParams } from '../js/params.js';
import { SignalEngine } from '../js/signals.js';
import { ActionEngine } from '../js/actions.js';
import { videoTimeMonotonic, loadFrames as loadFramesIo, parseFramesText } from './frame-io.mjs';
import { ARM_ACTIONS, REP_ACTIONS, POSTURE_IDS } from '../js/actions.js';
import { writeFile, readFile, mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

// —— 合成帧构造 ---------------------------------------------------------
// 直接产出 Demo 导出格式的记录，这样评估器和真实导出走同一条路径。

const STAND = [
  [100, 50, 1],
  [90, 100, 1], [110, 100, 1],
  [85, 150, 1], [115, 150, 1],
  [80, 200, 1], [120, 200, 1],
  [92, 220, 1], [108, 220, 1],
  [90, 300, 1], [110, 300, 1],
  [88, 380, 1], [112, 380, 1],
];

/**
 * 按深度 t 造蹲姿：0=站立，1=蹲到底。
 * 几何按真实深蹲来：躯干长保持 120（不拉长，否则 scale 会变），髋下沉、膝前移，踝不动。
 */
function squatKp(t) {
  const hipY = 220 + 40 * t;
  const shY = hipY - 120;
  const elbowY = 150 + 40 * t;
  const wristY = 200 + 40 * t;
  const kneeX = 100 + 70 * t;
  const kneeY = 300 + 30 * t;
  return [
    [100, 50 + 40 * t, 1],
    [90, shY, 1], [110, shY, 1],
    [85, elbowY, 1], [115, elbowY, 1],
    [80, wristY, 1], [120, wristY, 1],
    [92, hipY, 1], [108, hipY, 1],
    [kneeX - 10, kneeY, 1], [kneeX + 10, kneeY, 1],
    [88, 380, 1], [112, 380, 1],
  ];
}

/** 双臂前伸的骨架：腕-肩 ≈1.7 躯干长（伸手/拿取要求 >1.25），抬臂角≈90° */
const REACH_KP = STAND.map((p, i) => (i === 5 ? [-70, 100, 1] : i === 6 ? [270, 100, 1] : [...p]));

const HANDS_OPEN = { L: 'open', R: 'open' };
const HANDS_FIST = { L: 'fist', R: 'fist' };

function frame(ts, kp, score = 0.92, hands = null) {
  const xs = kp.map((p) => p[0]);
  const ys = kp.map((p) => p[1]);
  return {
    ts: Math.round(ts),
    person_count: 1,
    // 整帧手部结果（导出格式）：拿取等依赖手型的动作从这里读。
    hands: hands
      ? [
        { handedness: 'Left', shape: hands.L ?? null, kp: [] },
        { handedness: 'Right', shape: hands.R ?? null, kp: [] },
      ]
      : undefined,
    persons: [{
      track_id: 0,
      bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
      kp_format: 'mediapipe33',
      kp,
      scale: 127,
      score,
    }],
    signals: null,
    actions: null,
  };
}

const rep = (v) => (v ? 1 : 0);
void rep;

// 双臂上举的合成骨架：腕高于肩 40px（scale=120，举手余量 0.15·scale=18）
const RAISED = STAND.map((p) => [...p]);
RAISED[5] = [80, 60, 1];
RAISED[6] = [120, 60, 1];

/** 站 1s → 伸手张开 600ms → 合手 600ms → 站 1s；应计 1 次拿取 */
function graspClip(n = 6) {
  const recs = [];
  let t = 0;
  for (let i = 0; i < 10; i++) recs.push(frame(t += 100, STAND));
  for (let i = 0; i < n; i++) recs.push(frame(t += 100, REACH_KP, 0.92, HANDS_OPEN));
  for (let i = 0; i < n; i++) recs.push(frame(t += 100, REACH_KP, 0.92, HANDS_FIST));
  for (let i = 0; i < 10; i++) recs.push(frame(t += 100, STAND));
  return { recs, end: t };
}

// —— 1. 静态姿态：标对了要给分，标错了要扣分 -----------------------------
console.log('\n[1] 静态姿态评估');
{
  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));   // 6 秒站立
  const tl = replay(recs);
  const last = tl[tl.length - 1];
  check('复算出站立', last.act.postureId === 'stand', `posture=${last.act.postureId}`);

  const good = evaluateClip(recs, {
    segments: [{ action: 'stand', start: 1500, end: 5500 }],
  }, tl);
  check('标注正确 → 通过', good.segments[0].pass === true);

  const wrong = evaluateClip(recs, {
    segments: [{ action: 'sit', start: 1500, end: 5500 }],
  }, tl);
  check('标注错误 → 不通过（抓漏）', wrong.segments[0].pass === false);

  const noneWrong = evaluateClip(recs, {
    segments: [{ action: 'none', start: 1500, end: 5500 }],
  }, tl);
  check('站着却标"无动作" → 不通过（抓错）', noneWrong.segments[0].pass === false);
}

// —— 2. 重复计数：一次拿取必须计 1 ---------------------------------------
console.log('\n[2] 拿取计数评估');
{
  // 站 1s → 伸手张开 600ms → 合手 600ms → 站 1s，应计 1 次
  const { recs, end } = graspClip();

  const tl = replay(recs);
  const sq = tl[tl.length - 1].act.reps.grasp;
  check('复算出 1 次拿取', sq === 1, `grasp=${sq}`);

  const ok = evaluateClip(recs, { segments: [{ action: 'grasp', start: 0, end, count: 1 }] }, tl);
  check('标 1 次 → 通过', ok.segments[0].pass === true, `got=${ok.segments[0].got}`);

  const bad = evaluateClip(recs, { segments: [{ action: 'grasp', start: 0, end, count: 3 }] }, tl);
  check('标 3 次 → 不通过', bad.segments[0].pass === false, `got=${bad.segments[0].got}`);

  // 反例只要求「窗口内没有新增」：计数器在窗口内被重置（主目标丢失/换 track）时
  // last-base 可能为负；负增量不是误报，不能判失败。
  const emptyAct = () => ({ reps: { grasp: 0 }, repPhase: {}, flags: {}, postureId: null });
  const resetTl = [
    { ts: -100, empty: false, act: { ...emptyAct(), reps: { grasp: 2 } } },  // 窗口前基数
    { ts: 0, empty: false, act: emptyAct() },                                // 计数器被重置
    { ts: 100, empty: false, act: emptyAct() },
    { ts: 300, empty: false, act: emptyAct() },
  ];
  const resetFrames = [frame(0, STAND), frame(100, STAND), frame(300, STAND)];
  const negReset = evaluateClip(resetFrames, {
    segments: [{ action: '!grasp', start: 0, end: 300 }],
  }, resetTl);
  check('计数器重置（got<0）不算反例误报',
    negReset.segments[0].pass === true && negReset.segments[0].got < 0,
    `got=${negReset.segments[0].got} pass=${negReset.segments[0].pass}`);

  // 门控：没有「伸手」直接合手不算拿取（相位机要求先 reach 后 grasp）。
  const fistOnly = [];
  let t2 = 0;
  for (let i = 0; i < 10; i++) fistOnly.push(frame(t2 += 100, STAND));
  for (let i = 0; i < 6; i++) fistOnly.push(frame(t2 += 100, REACH_KP, 0.92, HANDS_FIST));
  for (let i = 0; i < 10; i++) fistOnly.push(frame(t2 += 100, STAND));
  const fistTl = replay(fistOnly);
  check('没有先伸手 → 不计拿取', fistTl[fistTl.length - 1].act.reps.grasp === 0,
    `grasp=${fistTl[fistTl.length - 1].act.reps.grasp}`);
}

// —— 3. 汇总指标：命中与漏判要能区分 -------------------------------------
console.log('\n[3] 逐段判定');
{
  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));
  const tl = replay(recs);

  const c1 = evaluateClip(recs, { name: 'a', segments: [{ action: 'stand', start: 1000, end: 2000 }] }, tl);
  const c2 = evaluateClip(recs, { name: 'b', segments: [{ action: 'sit', start: 3000, end: 4000 }] }, tl);

  check('stand 命中', c1.segments[0].pass === true);
  check('sit 漏判', c2.segments[0].pass === false);
}

// —— 4. 空帧 / 未检出人体不能崩 ------------------------------------------
console.log('\n[4] 边界');
{
  const recs = [
    frame(0, STAND),
    { ts: 100, person_count: 0, persons: [], signals: null, actions: null },
    frame(200, STAND),
  ];
  const tl = replay(recs);
  check('未检出人体的帧标记为空', tl[1].empty === true);
  check('未检出后仍能继续复算', tl[2].act && tl[2].act.postureId !== undefined);
}

// 5. profile 覆盖默认参数后确实生效 --------------------------------------
console.log('\n[5] profile 覆盖');
{
  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));

  // 把站立门控的膝角阈值抬到 200（不可能达到）→ 站着也判不出站立
  const strict = {
    actions: { posture: { stand: { ...DEFAULT_PARAMS.actions.posture.stand, kneeGt: 200 } } },
  };
  const tl = replay(recs, strict);
  check('抬高阈值后站姿判不出', tl[tl.length - 1].act.postureId !== 'stand',
    `posture=${tl[tl.length - 1].act.postureId}`);

  const tlDefault = replay(recs);
  check('默认参数仍判出站立', tlDefault[tlDefault.length - 1].act.postureId === 'stand');
}

// —— 6. 时间写法：秒数 / 毫秒 / 帧号三种标注等价 --------------------------
console.log('\n[6] 标注时间基准');
{
  // 造带 video_time 的帧：每帧 100ms，第 i 帧 video_time = i*0.1
  const recs = [];
  for (let i = 0; i < 60; i++) {
    const f = frame(5000 + i * 100, STAND);   // ts 故意从 5000 起，与 video_time 不同基准
    f.video_time = +(i * 0.1).toFixed(2);
    recs.push(f);
  }
  const tl = replay(recs);

  const bySec = evaluateClip(recs, { segments: [{ action: 'stand', startSec: 1.0, endSec: 4.0 }] }, tl);
  check('秒数标注能命中站立', bySec.segments[0].pass === true);

  const bySecMiss = evaluateClip(recs, { segments: [{ action: 'sit', startSec: 1.0, endSec: 4.0 }] }, tl);
  check('秒数标注能判出漏判', bySecMiss.segments[0].pass === false);

  const byFrame = evaluateClip(recs, { segments: [{ action: 'stand', startFrame: 10, endFrame: 40 }] }, tl);
  check('帧号标注能命中站立', byFrame.segments[0].pass === true);

  // 无 video_time 时 startSec 退回「相对首帧偏移」，不应崩
  const plain = [];
  for (let i = 0; i < 60; i++) plain.push(frame(5000 + i * 100, STAND));
  const tlPlain = replay(plain);
  const fallback = evaluateClip(plain, { segments: [{ action: 'stand', startSec: 1.0, endSec: 4.0 }] }, tlPlain);
  check('无 video_time 时秒数仍可用（相对首帧）', fallback.segments[0].pass === true);
}

// —— 7. 时间线输出：给标注用，必须含判定与秒数 ---------------------------
console.log('\n[7] 时间线输出');
{
  const recs = [];
  for (let i = 0; i < 30; i++) {
    const f = frame(i * 100, STAND);
    f.video_time = +(i * 0.1).toFixed(2);
    recs.push(f);
  }
  const text = toTimeline(recs, replay(recs), 10);
  check('时间线含表头', text.includes('视频秒') && text.includes('姿态'));
  // 表头只列还在用的计数动作；鼓掌/蹲/俯卧撑已下线，不能再出现在标注表里。
  check('时间线计数列只列在用动作',
    text.split('\n')[0].includes('计数(拿)') && !/掌/.test(text.split('\n')[0])
    && !/蹲|俯/.test(text.split('\n')[0]),
    text.split('\n')[0]);
  check('时间线行数受 --every 控制', text.split('\n').length === 5, `lines=${text.split('\n').length}`);
  check('时间线含判定结果', /stand|—/.test(text));
}

void rep;
// —— 8. 回归：代码审查发现的 10 条 ——
console.log('\n[8] 回归（审查修复）');
{
  // 8.1 profile 解包：{name, params} 与裸参数必须等价
  const wrapped = { name: 'fit', params: { actions: { posture: { stand: { kneeGt: 999 } } } } };
  check('profileParams 解开 params 包装',
    profileParams(wrapped).actions.posture.stand.kneeGt === 999);
  check('profileParams 接受裸参数',
    profileParams({ actions: { posture: { stand: { kneeGt: 1 } } } }).actions.posture.stand.kneeGt === 1);
  check('profileName 取 name', profileName(wrapped) === 'fit');
  check('profileName 缺省回退', profileName({}, 'x') === 'x');

  // 试点档是产品范围的一部分：多人关闭、只有 panel 算设备证据、operating fail-closed。
  const pilotRaw = JSON.parse(await readFile(
    new URL('../profiles/pilot-panel.json', import.meta.url), 'utf8'));
  const pilot = validateParams(profileParams(pilotRaw));
  check('pilot-panel 关闭多人', pilot.perception.multi.enabled === false);
  check('pilot-panel 只让 panel 作设备证据',
    pilot.signals.arm.operating.equipmentLabels.length === 1
    && pilot.signals.arm.operating.equipmentLabels[0] === 'panel');
  check('pilot-panel operating 失败即不判',
    pilot.signals.arm.operating.equipmentFallbackRoi === false);
  check('pilot-panel operating 保持窗 1000/600',
    pilot.actions.holds.operating === 1000
    && pilot.actions.holds.operatingMaxGap === 600);
  check('pilot-panel nearEquipment 用放宽的竖直门',
    pilot.signals.arm.nearEquipment.uprightBoxRelaxed === true
    && pilot.signals.arm.nearEquipment.requireUprightBox === true);

  // 头部阈值写错要在加载时报错，而不是让 head 三轴静默恒 null / 方向逐帧翻转
  //（与 validateDrainParams 同一口径）。
  const headErr = (head) => {
    try { validateParams({ signals: { head } }); return null; } catch (e) { return e.message; }
  };
  check('head 默认值通过校验', validateParams().signals.head.enabled === true);
  const errDrop = headErr({ noseDropMin: 1.8, noseDropMax: -0.3 });
  check('head 鼻-眼区间颠倒 → 抛错',
    !!errDrop && /signals\.head\.noseDropMax/.test(errDrop), errDrop || '未抛错');
  const errHyst = headErr({ yawEnter: 5, yawExit: 8 });
  check('head enter 不大于 exit → 抛错',
    !!errHyst && /signals\.head\.yawEnter/.test(errHyst), errHyst || '未抛错');
  // 2D 比较的是归一化量、3D 比较的是度：把 3D 的度数抄进 2D 键时阈值永远达不到，
  // 方向会恒为 front；负阈值同理。两种都必须在加载时报错。
  const err2d = headErr({ pitch2dEnter: 12, pitch2dExit: 6 });
  check('head 2D 阈值写进度数 → 抛错',
    !!err2d && /signals\.head\.pitch2dEnter/.test(err2d), err2d || '未抛错');
  const errNeg = headErr({ yawEnter: -15, yawExit: -20 });
  check('head 阈值为负 → 抛错',
    !!errNeg && /signals\.head\.yawEnter/.test(errNeg), errNeg || '未抛错');
  const errNull = headErr(null);
  check('head 写成 null → 抛错且指出字段',
    !!errNull && /signals\.head=null/.test(errNull), errNull || '未抛错');

  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));
  // 关键：用 profileParams 解包后的值喂 replay，必须真的影响判定
  const strict = replay(recs, profileParams(wrapped));
  check('解包后的 profile 真的生效', strict[strict.length - 1].act.postureId !== 'stand',
    `posture=${strict[strict.length - 1].act.postureId}`);

  // 8.2 FLAG_IDS 从 ARM_ACTIONS 派生：新增动作必须在可评估列表里
  const tl0 = replay(recs);
  for (const id of ['bothHandsUp', 'handAtHead']) {
    const r = evaluateClip(recs, { segments: [{ action: id, start: 0, end: 6000 }] }, tl0);
    check(`${id} 可被标注（不是未知动作）`, r.segments[0].type !== 'unknown',
      `type=${r.segments[0].type}`);
  }
  // 每个登记的手臂动作都必须能映射成 flag，否则评估器标注不了它
  for (const a of ARM_ACTIONS) {
    const r = evaluateClip(recs, { segments: [{ action: a.id, start: 0, end: 6000 }] }, tl0);
    check(`动作 ${a.id} 可被评估器识别`, r.segments[0].type !== 'unknown',
      `type=${r.segments[0].type}`);
  }

  // 8.3 precision 归因：none 段的误报要记到真正误报的动作上
  const c = evaluateClip(recs, {
    name: 'fp',
    segments: [{ action: 'stand', start: 0, end: 2000 }, { action: 'none', start: 2000, end: 5000 }],
  }, tl0);
  check('none 段记录了误报来源', Array.isArray(c.segments[1].fail?.falseAlarms)
    && c.segments[1].fail.falseAlarms.includes('stand'), `alarms=${JSON.stringify(c.segments[1].fail?.falseAlarms)}`);

  // 8.4 kp_world 透传：有 world 的导出必须让 replay 走 3D
  const withWorldFrames = recs.map((f) => ({
    ...f,
    persons: [{ ...f.persons[0], kp_world: new Array(33).fill([0, 0, 0]) }],
  }));
  const tlW = replay(withWorldFrames);
  check('导出带 kp_world → replay 的 has_world 为真', tlW[0].sig.armPose.has_world === true);
  check('不带 kp_world → has_world 为假', tl0[0].sig.armPose.has_world === false);
}

// —— 9. 输入格式：JSON / JSONL / 裸数组 ——
console.log('\n[9] 输入格式');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalfmt-'));
  const recs = [];
  for (let i = 0; i < 5; i++) recs.push(frame(i * 100, STAND));
  try {
    const jsonl = path.join(dir, 'a.jsonl');
    await writeFile(jsonl,
      `${JSON.stringify({ schema: 'frame.jsonl v0', frame_count: 5 })}\n`
      + recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    // 直接调 CLI 太重，这里验证解析逻辑经过 CLI 走：用 --timeline 的输出行数
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath,
      [path.join(process.cwd(), 'web/test/evaluate.mjs'), '--input', jsonl, '--timeline'],
      { encoding: 'utf8' });
    check('JSONL 能解析（不抛异常）', out.includes('帧数 5'), out.split('\n')[1] || '');
    check('JSONL 的 meta 行被跳过', !out.includes('(未检出)') || out.split('\n').length >= 5);

    // --json 时 stdout 必须只有 JSON（“已写入 …”状态行走 stderr），否则 jq/JSON.parse 会失败。
    const labelsPath = path.join(dir, 'a.labels.json');
    await writeFile(labelsPath, JSON.stringify({
      name: 'a', segments: [{ action: 'stand', start: 0, end: 400 }],
    }));
    // 评估器在段失败时退出码 2；这里只关心 stdout，别让 execFileSync 抛掉输出。
    const runCli = (args) => {
      try {
        return execFileSync(process.execPath, [path.join(process.cwd(), 'web/test/evaluate.mjs'), ...args],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        return e.stdout || '';
      }
    };
    const jsonOut = runCli([
      '--input', jsonl, '--labels', labelsPath,
      '--json', '--report', path.join(dir, 'report.md'),
    ]);
    let parsed = null;
    try { parsed = JSON.parse(jsonOut); } catch { /* 解析失败下面判 */ }
    check('--json + --report：stdout 只有 JSON', parsed?.mode === 'single',
      jsonOut.slice(0, 80));
    // --quiet 也要压住状态行（--report 仍会写文件）。
    const quietOut = runCli([
      '--input', jsonl, '--labels', labelsPath,
      '--quiet', '--report', path.join(dir, 'report2.md'),
    ]);
    check('--quiet 时 stdout 为空', quietOut.trim() === '', JSON.stringify(quietOut));

    // 两套读取器必须对「什么算一帧」给出同一答案（PLAN §19.15）。以前 input.mjs 只认
    // ts/persons，frame-io 还认 video_time/verdicts/hands；同一份 JSONL 在 evaluate 与
    // headpose/ppe/handkp 下会读出不同的帧集。这里用一份混排文件做对账。
    const mixed = path.join(dir, 'mixed.jsonl');
    await writeFile(mixed, [
      JSON.stringify({ schema: 'frame.jsonl v0', frame_count: 5 }),
      JSON.stringify([{ ts: 0, persons: [] }, { ts: 100, persons: [] }]),
      JSON.stringify({ frames: [{ ts: 200, persons: [] }] }),
      JSON.stringify({ ts: 300, video_time: 0.3, persons: [] }),
      // 只有 video_time 的帧（手写 fixture / 后处理导出）：两边都要认
      JSON.stringify({ video_time: 0.4 }),
      '',
    ].join('\n'), 'utf8');
    const textParsed = parseFramesText(await readFile(mixed, 'utf8'), mixed);
    const evalFrames = await loadFrames(mixed);
    const ioFrames = await loadFramesIo(mixed);
    check('输入读取口径合并：JSONL 行内数组 / {frames} / 裸 video_time 帧都认',
      textParsed.frames.length === 5 && evalFrames.length === 5 && ioFrames.length === 5,
      JSON.stringify({ text: textParsed.frames.length, eval: evalFrames.length, io: ioFrames.length }));
    check('输入读取口径合并：meta 行仍不进帧',
      textParsed.meta?.frame_count === 5 && evalFrames.meta?.frame_count === 5
        && textParsed.frames.every((f) => f.frame_count === undefined));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 10. 目录配对：.jsonl 要认，manifest.json / 草稿 labels 不能当帧 ——
console.log('\n[10] pairsFromDir');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalpair-'));
  try {
    for (const [name, body] of [
      ['a.jsonl', '{"ts":0}\n'],
      ['a.labels.json', '{"segments":[]}'],
      ['b.frames.json', '{"frames":[]}'],
      ['b.labels.json', '{"segments":[]}'],
      ['c.jsonl', '{"ts":0}\n'],
      ['manifest.json', '{"version":1,"clips":[]}'],
      ['d.labels.draft.json', '{"segments":[]}'],
    ]) await writeFile(path.join(dir, name), body);

    // 递归：子目录里的 labels + 同名帧要找到；只有 labels 没有帧的要跳过。
    await mkdir(path.join(dir, 'nested'), { recursive: true });
    await writeFile(path.join(dir, 'nested', 'e.jsonl'), '{"ts":0}\n');
    await writeFile(path.join(dir, 'nested', 'e.labels.json'), '{"segments":[]}');
    await writeFile(path.join(dir, 'orphan.labels.json'), '{"segments":[]}');

    const pairs = await pairsFromDir(dir);
    const names = pairs.map((p) => path.basename(p.frames)).sort();
    check('识别 .jsonl 帧', names.includes('a.jsonl'));
    check('识别 *.frames.json 帧', names.includes('b.frames.json'));
    check('manifest.json 不当帧', !names.includes('manifest.json'));
    check('labels.draft 不当帧', !names.includes('d.labels.draft.json'));
    check('同名 labels 正确配对', pairs.find((p) => p.frames.endsWith('a.jsonl'))?.labels
      === path.join(dir, 'a.labels.json'));
    check('没有同名 labels 也保留（由评估器报缺）', pairs.find((p) => p.frames.endsWith('c.jsonl'))?.labels === null);
    check('总对数正确', names.length === 3, names.join(','));

    const recWarnings = [];
    const rec = await pairsFromDir(dir, { recursive: true, warnings: recWarnings });
    const recNames = rec.map((p) => path.basename(p.frames)).sort();
    check('递归识别子目录 labels + 同名帧', recNames.includes('e.jsonl')
      && rec.find((p) => p.frames.endsWith('e.jsonl'))?.labels
        === path.join(dir, 'nested', 'e.labels.json'), recNames.join(','));
    check('递归模式只返回有 labels 的配对', !recNames.includes('c.jsonl'), recNames.join(','));
    check('只有 labels 没有帧的文件被跳过', recNames.length === 3, recNames.join(','));
    check('孤儿 labels 写入扫描告警', recWarnings.some((w) => /没有同名帧文件/.test(w)),
      JSON.stringify(recWarnings));
    const scanMd = toMarkdown({
      mode: 'single', clips: [], summary: [], totalFrames: 0, scanWarnings: ['跳过没有同名帧文件的 labels：x'],
    });
    check('报告头渲染扫描告警', scanMd.includes('⚠ 跳过没有同名帧文件的 labels：x'), scanMd.slice(0, 120));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 10b. 同一段素材的多个帧别名不能重复配对 ——
console.log('\n[10b] 重复帧别名');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evaldup-'));
  try {
    for (const [name, body] of [
      ['dup.jsonl', '{"ts":0}\n'],
      ['dup.frames.json', '{"frames":[]}'],
      ['dup.labels.json', '{"segments":[]}'],
      ['mixed.jsonl', '{"ts":0}\n'],
      ['MIXED.labels.json', '{"segments":[]}'],
    ]) await writeFile(path.join(dir, name), body);
    const dupWarnings = [];
    const pairs = await pairsFromDir(dir, { warnings: dupWarnings });
    const dups = pairs.filter((p) => path.basename(p.frames).startsWith('dup.'));
    check('a.jsonl 与 a.frames.json 只配对一次', dups.length === 1 && dups[0].labels != null,
      JSON.stringify(pairs.map((p) => path.basename(p.frames))));
    check('重复帧别名写入扫描告警', dupWarnings.some((w) => /多个帧文件/.test(w)),
      JSON.stringify(dupWarnings));
    check('优先当前 JSONL 格式', dups[0].frames.endsWith('dup.jsonl'), dups[0].frames);
    const mixed = pairs.find((p) => p.frames.endsWith('mixed.jsonl'));
    // Windows 文件系统不区分大小写：MIXED.labels.json 必须配上 mixed.jsonl；
    // 其他平台保持原有的大小写敏感语义。
    if (process.platform === 'win32') {
      check('Windows 大小写不同的 labels 也能配对', mixed?.labels != null,
        String(mixed?.labels));
    } else {
      check('非 Windows 保持大小写敏感', mixed?.labels === null, String(mixed?.labels));
    }
    const rec = await pairsFromDir(dir, { recursive: true });
    check('递归模式同样不重复配对',
      rec.filter((p) => path.basename(p.frames).startsWith('dup.')).length === 1,
      JSON.stringify(rec.map((p) => path.basename(p.frames))));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 10. 参数指纹：同一套参数必须得到同一个指纹 ——
console.log('\n[10] 参数指纹');
{
  const a = paramsHash();
  check('默认参数指纹稳定', a === paramsHash({}), a);
  check('覆盖值等于默认 → 指纹不变', paramsHash({ signals: { visMin: DEFAULT_PARAMS.signals.visMin } }) === a);
  const x = { actions: { posture: { stand: { kneeGt: 200, minMs: 350 } } } };
  const y = { actions: { posture: { stand: { minMs: 350, kneeGt: 200 } } } };
  check('键顺序不同 → 指纹相同', paramsHash(x) === paramsHash(y));
  check('数值变一个 → 指纹就变', paramsHash(x) !== a);
  check('指纹格式可读', /^fnv1a:[0-9a-f]{8}$/.test(a), a);
}

// —— 11. 负例语法：!动作 / expect:false / noArm ——
console.log('\n[11] 负例语法');
{
  check('!动作 解析为反例', (() => {
    const p = parseSegment({ action: '!carrying' });
    return p.action === 'carrying' && p.expect === false;
  })());
  check('expect:false 等价', parseSegment({ action: 'carry', expect: false }).expect === false);
  check('noArm 即使写 expect:true 也按反例', parseSegment({ action: 'noArm', expect: true }).expect === false);
  check('默认是正例', parseSegment({ action: 'stand' }).expect === true);

  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));
  const tl = replay(recs);

  const negCarry = evaluateClip(recs, { segments: [{ action: '!carrying', start: 0, end: 6000 }] }, tl);
  check('站着没持物 → 反例通过', negCarry.segments[0].pass === true, `pass=${negCarry.segments[0].pass}`);

  const negStand = evaluateClip(recs, { segments: [{ action: '!stand', start: 1000, end: 5000 }] }, tl);
  check('站着却标 !stand → 不通过', negStand.segments[0].pass === false);
  check('反例误报归到 stand', negStand.segments[0].fail.falseAlarms.includes('stand'));

  const noArmOk = evaluateClip(recs, { segments: [{ action: 'noArm', start: 0, end: 6000 }] }, tl);
  check('noArm 允许站立 → 通过', noArmOk.segments[0].pass === true);

  const raised = recs.map((f) => ({ ...f, persons: [{ ...f.persons[0], kp: RAISED }] }));
  const tlRaised = replay(raised);
  check('举手的合成帧确实判出 armRaised', tlRaised[tlRaised.length - 1].act.flags.armRaised === true);
  const noArmBad = evaluateClip(raised, { segments: [{ action: 'noArm', start: 0, end: 6000 }] }, tlRaised);
  check('举着手标 noArm → 不通过', noArmBad.segments[0].pass === false);
  check('noArm 的误报归到 armRaised', noArmBad.segments[0].fail.falseAlarms.includes('armRaised'));
  check('noArm 不把站立算成误报', !noArmBad.segments[0].fail.falseAlarms.includes('stand'));

  // near_equipment 是上下文事件，不是手臂动作：它成立时 noArm 仍应通过，
  // 也不该被记进 noArm 的误报来源（否则「站在设备旁不动」会被当成手臂误报）。
  {
    // ROI 只盖住人物框上部（不与腕/肘重叠）：near_equipment 成立，但 operating 的
    // 手/肘判据不成立，才能单独验证「上下文事件不算手臂动作」。
    const roi = { x: 0, y: 0, w: 1, h: 0.3 };
    const params = {
      signals: { arm: { operating: { roi }, nearEquipment: { minOverlap: 0.2 } } },
      actions: { holds: { nearEquipment: 1000 } },
    };
    const recsNear = [];
    for (let i = 0; i < 40; i++) {
      recsNear.push({ ...frame(i * 100, STAND), frame_w: 400, frame_h: 400 });
    }
    const tlNear = replay(recsNear, params);
    const last = tlNear[tlNear.length - 1];
    check('合成帧：near_equipment 成立', last.act.flags.nearEquipment === true);
    check('合成帧：除上下文外没有手臂动作',
      !Object.entries(last.act.flags).some(([k, v]) => k !== 'nearEquipment' && v));
    const noArmNear = evaluateClip(
      recsNear, { segments: [{ action: 'noArm', start: 0, end: 3900 }] }, tlNear,
    );
    check('near_equipment 不算 noArm 误报', noArmNear.segments[0].pass === true,
      JSON.stringify(noArmNear.segments[0].fail?.falseAlarms));
  }

  // 单动作反例只把目标动作记成 FP，不牵连同时成立的 stand
  const negRaisedBad = evaluateClip(raised, { segments: [{ action: '!arm_raised', start: 0, end: 6000 }] }, tlRaised);
  check('举着手标 !arm_raised → 不通过', negRaisedBad.segments[0].pass === false);
  check('单动作反例只记 armRaised 一个误报',
    JSON.stringify(negRaisedBad.segments[0].fail.falseAlarms) === '["armRaised"]',
    `alarms=${JSON.stringify(negRaisedBad.segments[0].fail.falseAlarms)}`);
  check('不把 stand 的 precision 一起拉低',
    summarize([negRaisedBad]).every((r) => r.action !== 'stand'));
}

// —— 12. 计数误报：反例段与 none 窗口都要归因 ——
console.log('\n[12] 计数误报归因');
{
  const { recs, end } = graspClip();
  const tl = replay(recs);

  const neg = evaluateClip(recs, { segments: [{ action: '!grasp', start: 0, end }] }, tl);
  check('!grasp 在真有一次拿取时失败', neg.segments[0].pass === false && neg.segments[0].got === 1,
    `got=${neg.segments[0].got}`);
  const row = summarize([neg]).find((r) => r.action === 'grasp');
  check('反例计数的增量记为 grasp 的 FP', row?.fp === 1, `fp=${row?.fp}`);

  const noneClip = evaluateClip(recs, { segments: [{ action: 'none', start: 0, end }] }, tl);
  check('none 段记录窗口内的计数误报', noneClip.segments[0].repFalseAlarms?.grasp === 1,
    `repFP=${JSON.stringify(noneClip.segments[0].repFalseAlarms)}`);
  const row2 = summarize([noneClip]).find((r) => r.action === 'grasp');
  check('汇总把 none 窗口的乱计数记到 grasp 的 FP', row2?.fp === 1, `fp=${row2?.fp}`);

  // 手臂反例不替计数背锅：!carry 窗口里发生拿取，不应算 grasp 的 FP
  const armNeg = evaluateClip(recs, { segments: [{ action: '!carry', start: 0, end }] }, tl);
  check('手臂反例不算计数的 FP', !armNeg.segments[0].repFalseAlarms,
    `repFP=${JSON.stringify(armNeg.segments[0].repFalseAlarms)}`);
}

// —— 13. 失败区间：起止、帧号、关键信号极值 ——
console.log('\n[13] 失败区间');
{
  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));
  const tl = replay(recs);

  const fn = evaluateClip(recs, { segments: [{ action: 'sit', start: 2000, end: 4000 }] }, tl);
  const seg = fn.segments[0];
  check('漏判带上帧区间', seg.pass === false && Array.isArray(seg.fail.frames)
    && seg.fail.frames[1] >= seg.fail.frames[0], `frames=${JSON.stringify(seg.fail.frames)}`);
  check('失败区间带相对秒数', Number.isFinite(seg.fail.sec?.[0]) && Number.isFinite(seg.fail.sec?.[1]));
  check('失败区间带关键信号极值', Number.isFinite(seg.fail.signals?.uprightness?.min),
    `signals=${JSON.stringify(seg.fail.signals)}`);
  check('漏判记录当时实际判成什么', seg.fail.observed.includes('stand'),
    `observed=${JSON.stringify(seg.fail.observed)}`);

  const fp = evaluateClip(recs, { segments: [{ action: '!stand', start: 2000, end: 4000 }] }, tl);
  const s2 = fp.segments[0];
  check('误报带上帧区间与来源', s2.pass === false && Array.isArray(s2.fail.frames)
    && s2.fail.falseAlarms.includes('stand'));
  check('误报区间落在标注窗口内', s2.fail.sec[0] >= 1.9 && s2.fail.sec[1] <= 4.2,
    `sec=${JSON.stringify(s2.fail.sec)}`);

  // 放油取样：失败证据必须给出它真正依赖的信号（抬臂角/腕距/膝角），
  // 不能因为没有 SIGNALS_FOR 条目就回退到 uprightness/knee。
  const dsRow = (ts) => ({
    ts,
    empty: false,
    sig: { armPose: { elev_L: 150, elev_R: 148, hands_close: 0.4 }, knee_pick: 70, uprightness: 0.5 },
    act: { postureId: null, flags: { drainSample: true }, reps: { grasp: 0 } },
  });
  const ds = evaluateClip([{ ts: 0 }, { ts: 500 }], {
    segments: [{ action: '!drainSample', start: 0, end: 500 }],
  }, [dsRow(0), dsRow(500)]);
  const dsSeg = ds.segments[0];
  check('drainSample 失败证据含抬臂角/腕距/膝角', dsSeg.pass === false
    && dsSeg.fail.signals?.elev_L?.min === 150
    && dsSeg.fail.signals?.hands_close?.min === 0.4
    && dsSeg.fail.signals?.knee?.min === 70,
  JSON.stringify(dsSeg.fail?.signals));

  // headpose-eval / ppe-eval 与主 labels 共用文件：主评估器必须跳过这两类，
  // 不能把它们报成「未知动作名」并让 exit code 变成 2。
  const mixed = evaluateClip(recs, {
    segments: [
      { action: 'head', start: 0, end: 1000, yaw: 'left' },
      { action: 'ppe', start: 0, end: 1000, target: 'helmet', expect: 'worn' },
      { action: 'stand', start: 0, end: 1000 },
    ],
  }, tl);
  check('共用 labels 的 head/ppe 段被主评估器跳过',
    mixed.segments.length === 1 && mixed.segments[0].action === 'stand' && mixed.segments[0].pass === true,
    JSON.stringify(mixed.segments.map((s) => ({ type: s.type, action: s.action, pass: s.pass }))));

  // 分位拟合同样不能把辅助段算进去：head/…、ppe/… 桶会污染阈值表。
  // abstain 是评估口径（expect=true 但不是动作），以前会漏过反例过滤生成 abstain/… 桶，
  // 把「看不清的帧」的信号分布当成动作的 P5/P95。
  const auxFit = fitThresholds(
    [{
      segments: [
        { action: 'head', start: 0, end: 1000 },
        { action: 'ppe', start: 0, end: 1000, target: 'helmet', expect: 'worn' },
        { action: 'abstain', start: 0, end: 1000 },
        { action: 'stand', start: 0, end: 1000 },
      ],
    }],
    [tl], [recs],
  );
  check('辅助段与 abstain 不进入分位桶',
    !Object.keys(auxFit).some((k) => /^(head|ppe|abstain)\//.test(k))
      && Object.keys(auxFit).some((k) => k.startsWith('stand/')),
    Object.keys(auxFit).filter((k) => /^(head|ppe|abstain)\//.test(k)).join(',') || 'ok');
}

// —— 14. 自动标注草稿 ——
console.log('\n[14] 自动标注');
{
  const { recs } = graspClip();
  const tl = replay(recs);
  const draft = autoLabelClip(recs, tl, { name: 'auto' });

  check('草稿有名字与说明', draft.name === 'auto' && draft.note.includes('反例'));
  check('草稿含姿态段', draft.segments.some((s) => s.action === 'stand'));
  check('已下线的鼓掌不再出现在草稿里', !draft.segments.some((s) => s.action === 'clap'),
    `seg=${JSON.stringify(draft.segments.map((s) => s.action))}`);
  check('草稿能为拿取产出计数段', draft.segments.some((s) => s.action === 'grasp'),
    `seg=${JSON.stringify(draft.segments.map((s) => s.action))}`);
  check('草稿只写正例（无反例段）', draft.segments.every((s) => !String(s.action).startsWith('!')
    && s.action !== 'none' && s.action !== 'noArm'));

  // 自评：草稿由当前规则生成，拿同一套规则打分必须全部通过（否则说明草稿的时间边界写错了）
  const self = evaluateClip(recs, draft, tl);
  const bad = self.segments.filter((s) => !s.pass);
  check('草稿自评全通过', bad.length === 0,
    `bad=${JSON.stringify(bad.map((b) => [b.action, b.type, b.want, b.got]))}`);
}

// —— 15. 元数据与报告回显 ——
console.log('\n[15] 元数据与报告');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalmeta-'));
  const recs = [];
  for (let i = 0; i < 5; i++) recs.push(frame(i * 100, STAND));
  try {
    const jsonl = path.join(dir, 'm.jsonl');
    const meta = {
      schema: 'frame.jsonl v0', model: 'full', delegate: 'GPU',
      profile: 'refuel', profile_model: 'full', params_hash: 'fnv1a:deadbeef', frame_count: 5,
    };
    await writeFile(jsonl,
      `${JSON.stringify(meta)}\n${recs.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    const loaded = await loadFrames(jsonl);
    check('JSONL 的 meta 被收进 frames.meta', loaded.meta?.model === 'full'
      && loaded.meta?.delegate === 'GPU' && loaded.meta?.params_hash === 'fnv1a:deadbeef');
    check('meta 行不进入帧数组', loaded.length === 5, `len=${loaded.length}`);

    const wrapped = path.join(dir, 'w.json');
    await writeFile(wrapped, JSON.stringify({ model: 'lite', frames: recs }), 'utf8');
    const loaded2 = await loadFrames(wrapped);
    check('{frames:[...]} 容器的 meta 也能读到', loaded2.meta?.model === 'lite' && loaded2.length === 5);

    // 单行 JSONL 只有 meta（空导出）时不能把 meta 当成一帧喂给信号层。
    const metaOnly = path.join(dir, 'meta-only.jsonl');
    await writeFile(metaOnly, `${JSON.stringify(meta)}\n`, 'utf8');
    const loaded3 = await loadFrames(metaOnly);
    check('只有 meta 的单行 JSONL 不当成帧',
      loaded3.length === 0 && loaded3.meta?.model === 'full', `len=${loaded3.length}`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  const recs2 = [];
  for (let i = 0; i < 60; i++) recs2.push(frame(i * 100, STAND));
  const tl = replay(recs2);
  const clip = evaluateClip(recs2, {
    name: 'r', camera: 'side', subject: '甲',
    segments: [{ action: 'sit', start: 1000, end: 4000 }],
  }, tl);
  const md = toMarkdown({
    clips: [clip], totalFrames: recs2.length, profile: 'p', profileModel: 'lite',
    models: ['full/GPU'], modelWarning: 'profile 声明 model=lite，数据实际为 full/GPU',
    summary: summarize([clip]), fit: null,
  });
  check('报告回显数据模型', md.includes('数据模型：full/GPU'));
  check('报告回显模型不一致警告', md.includes('⚠') && md.includes('model=lite'));
  check('报告带机位/受试', md.includes('机位 side') && md.includes('受试 甲'));
  check('报告含失败区间表', md.includes('关键信号（min/中位/max）') && md.includes('期望出现，实测未出现'));
}

// —— 16. --dir 必须能捡到 .jsonl（当前导出格式），并回显模型不一致 ——
console.log('\n[16] --dir 与 JSONL');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evaldir-'));
  // profile 必须放在 --dir 扫描目录之外，否则会被当成帧文件读进 models。
  const liteProfile = `${dir}-profile.json`;
  const recs = [];
  for (let i = 0; i < 30; i++) recs.push(frame(i * 100, STAND));
  try {
    const meta = { schema: 'frame.jsonl v0', model: 'full', delegate: 'GPU', frame_count: recs.length };
    await writeFile(path.join(dir, 'a.jsonl'),
      `${JSON.stringify(meta)}\n${recs.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
    await writeFile(path.join(dir, 'a.labels.json'),
      JSON.stringify({ name: 'a', segments: [{ action: 'stand', start: 500, end: 2500 }] }), 'utf8');

    // 用临时 profile 测「数据模型 ≠ profile 模型」的警告，不依赖仓库里某个示例档。
    await writeFile(liteProfile, JSON.stringify({ name: 'lite-profile', model: 'lite', params: {} }), 'utf8');
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath,
      [path.join(process.cwd(), 'web/test/evaluate.mjs'), '--dir', dir,
        '--profile', liteProfile, '--json', '--quiet'],
      { encoding: 'utf8' });
    const report = JSON.parse(out);
    check('--dir 能评估 .jsonl 素材', report.clips.length === 1 && report.clips[0].clip === 'a',
      `clips=${report.clips.length}`);
    check('报告带数据实际模型', report.models.includes('full/GPU'), `models=${JSON.stringify(report.models)}`);
    check('profile 与数据模型不一致时给出警告', typeof report.modelWarning === 'string'
      && report.modelWarning.includes('model=lite'), `warn=${report.modelWarning}`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(liteProfile, { force: true }).catch(() => {});
  }
}

// —— 11. 负例语法：!动作 / expect:false ——
console.log('\n[11] 负例语法');
{
  const standRecs = [];
  for (let i = 0; i < 40; i++) standRecs.push(frame(i * 100, STAND));
  const tlStand = replay(standRecs);

  const bang = evaluateClip(standRecs, {
    segments: [{ action: '!stand', start: 500, end: 3000 }],
  }, tlStand);
  check('!stand 在站立段 → 不通过', bang.segments[0].pass === false);

  const expectFalse = evaluateClip(standRecs, {
    segments: [{ action: 'stand', expect: false, start: 500, end: 3000 }],
  }, tlStand);
  check('expect:false 等价于 !stand', expectFalse.segments[0].pass === false);

  const sumStand = summarize([bang]).find((r) => r.action === 'stand');
  check('反例失败记 FP，不记 FN/TP',
    sumStand.fp === 1 && sumStand.fn === 0 && sumStand.tp === 0, JSON.stringify(sumStand));
  check('反例不进 recall 分母', sumStand.recall === null);
  check('反例进 precision 分母', sumStand.precision === 0, `precision=${sumStand.precision}`);

  // 纯下蹲段：stand 不成立，!stand 应通过（TN）
  const squatRecs = [];
  for (let i = 0; i < 40; i++) squatRecs.push(frame(i * 100, squatKp(1)));
  const tlSquat = replay(squatRecs);
  const negPass = evaluateClip(squatRecs, {
    segments: [{ action: '!stand', start: 2000, end: 3500 }],
  }, tlSquat);
  check('!stand 在非站立段 → 通过', negPass.segments[0].pass === true);

  // 计数反例：!grasp 期望 0 次
  const negRepOk = evaluateClip(standRecs, {
    segments: [{ action: '!grasp', start: 0, end: 3000 }],
  }, tlStand);
  check('!grasp 0 次 → 通过', negRepOk.segments[0].pass === true);

  const { recs: repRecs, end: t } = graspClip();
  const tlRep = replay(repRecs);
  const negRepBad = evaluateClip(repRecs, {
    segments: [{ action: '!grasp', start: 0, end: t }],
  }, tlRep);
  check('!grasp 出现 1 次 → 不通过', negRepBad.segments[0].pass === false
    && negRepBad.segments[0].want === 0 && negRepBad.segments[0].got === 1,
  JSON.stringify(negRepBad.segments[0]));
  const sumRep = summarize([negRepBad]).find((r) => r.action === 'grasp');
  check('计数反例失败记 FP', sumRep.fp === 1 && sumRep.fn === 0, JSON.stringify(sumRep));
}

// —— 17. Wilson 区间 ——
console.log('\n[17] Wilson 区间');
{
  check('n=0 → null', wilson(0, 0) === null);
  const w0 = wilson(0, 10);
  check('0/10 下界为 0', w0[0] === 0 && w0[1] > 0 && w0[1] < 0.5, `ci=${JSON.stringify(w0)}`);
  const w10 = wilson(10, 10);
  check('10/10 上界为 1', w10[1] === 1 && w10[0] > 0.5, `ci=${JSON.stringify(w10)}`);
  const narrow = wilson(5, 100), wide = wilson(5, 10);
  check('区间随 n 收窄', (narrow[1] - narrow[0]) < (wide[1] - wide[0]));
  check('区间不越界', [wilson(1, 3), wilson(2, 3), wilson(0, 100)].every(
    ([lo, hi]) => lo >= 0 && hi <= 1 && lo <= hi));
}

// —— 18. 汇总行带样本量与 CI ——
console.log('\n[18] 汇总的样本量');
{
  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));
  const tl = replay(recs);
  const clip = evaluateClip(recs, { segments: [{ action: 'stand', start: 1000, end: 5000 }] }, tl);
  const row = summarize([clip]).find((r) => r.action === 'stand');
  check('row 带 recall 的 n', row.nRecall === 1, `n=${row.nRecall}`);
  check('row 带 precision 的 n', row.nPrecision === 1, `n=${row.nPrecision}`);
  check('row 带 recall CI', Array.isArray(row.recallCI) && row.recallCI.length === 2);
  check('row 带 precision CI', Array.isArray(row.precisionCI) && row.precisionCI.length === 2);
  check('n=1 时 CI 不会给出 1.00 的确定感', row.recallCI[0] < 0.5 && row.recallCI[1] === 1,
    `ci=${JSON.stringify(row.recallCI)}`);
}

// —— 19. 姿态混淆矩阵与手臂共现 ——
console.log('\n[19] 混淆矩阵');
{
  const recs = [];
  let t = 0;
  for (let i = 0; i < 10; i++) recs.push(frame(t += 100, STAND));
  // 逐帧下蹲（0.25 → 1）：真实下蹲不是单帧跳变；信号层现在会剔除
  // 单帧 >80° 的膝角跳变（坏点保护），直接 STAND→squatKp(1) 会被延迟 2~3 帧。
  for (let i = 0; i < 10; i++) recs.push(frame(t += 100, squatKp(Math.min(1, (i + 1) / 4))));
  for (let i = 0; i < 10; i++) recs.push(frame(t += 100, STAND));
  for (let i = 0; i < 10; i++) recs.push(frame(t += 100, STAND));
  recs.push({ ts: t + 100, person_count: 0, persons: [], signals: null, actions: null });
  const tl = replay(recs);

  const labels = {
    segments: [
      { action: 'stand', start: 0, end: 900 },
      { action: 'none', start: 1000, end: 1900 },
      { action: 'stand', start: 2100, end: 2900 },
      { action: 'none', start: 3000, end: 3900 },
      { action: '!stand', start: 3950, end: 4050 },
      { action: 'stand', start: 4000, end: 4200 },
    ],
  };
  const conf = postureConfusion(tl, labels, recs);
  const idx = (name) => conf.labels.indexOf(name);
  // 标签从注册表派生（站/坐/上半身直立/上半身前倾 + none + abstain），新增姿态时这里自动跟上
  const confN = POSTURE_IDS.length + 2;
  check(`矩阵是 ${confN}×${confN} 且标签覆盖注册表姿态 + none + abstain`,
    conf.labels.length === confN && conf.matrix.length === confN
    && conf.matrix.every((r) => r.length === confN)
    && POSTURE_IDS.every((id) => conf.labels.includes(id))
    && conf.labels.includes('none') && conf.labels.includes('abstain'), `labels=${conf.labels}`);
  check('统计到姿态帧', conf.frames > 0, `frames=${conf.frames}`);
  check('stand 行对角线最大', conf.matrix[idx('stand')][idx('stand')]
    >= Math.max(...conf.matrix[idx('stand')]),
  `row=${JSON.stringify(conf.matrix[idx('stand')])} labels=${conf.labels}`);
  check('none 段被站姿误判会进入 none 行', conf.matrix[idx('none')][idx('stand')] > 0,
    `row=${JSON.stringify(conf.matrix[idx('none')])}`);
  check('!姿态 反例不计入真值', conf.negatedSkipped > 0, `skipped=${conf.negatedSkipped}`);
  check('未检出帧被跳过', conf.emptySkipped >= 1, `empty=${conf.emptySkipped}`);

  // 同一帧被标成两个姿态 → 冲突，跳过（这是标注错误，不是模型错误）
  const clash = postureConfusion(tl, {
    segments: [{ action: 'stand', start: 1000, end: 3000 }, { action: 'sit', start: 2000, end: 4000 }],
  }, recs);
  check('重叠标注记为冲突', clash.ambiguous > 0, `ambiguous=${clash.ambiguous}`);

  // 多人：不同 track 在同一帧有不同姿态是正常数据，不是标注冲突；
  // 每条 track 用自己的预测行计一次，不能按帧下标合并成 AMBIGUOUS。
  const mkTrackRows = (posture) => [0, 1].map((i) => ({
    ts: i * 100, empty: false,
    act: { postureId: posture, flags: {}, reps: {} }, sig: {},
  }));
  const multiPrimary = mkTrackRows('stand');
  const multiTracks = new Map([[1, mkTrackRows('stand')], [2, mkTrackRows('sit')]]);
  Object.defineProperty(multiPrimary, 'tracks', { value: multiTracks });
  Object.defineProperty(multiPrimary, 'primaryTrack', { value: [1, 1] });
  Object.defineProperty(multiPrimary, 'uidToTrack', { value: new Map() });
  const multiFrames = [{ ts: 0 }, { ts: 100 }];
  const multiConf = postureConfusion(multiPrimary, {
    segments: [
      { action: 'stand', track: 1, start: 0, end: 100 },
      { action: 'sit', track: 2, start: 0, end: 100 },
    ],
  }, multiFrames);
  check('多人不同 track 的同帧姿态不算标注冲突',
    multiConf.frames === 4 && multiConf.ambiguous === 0
      && multiConf.matrix[multiConf.labels.indexOf('stand')][multiConf.labels.indexOf('stand')] === 2
      && multiConf.matrix[multiConf.labels.indexOf('sit')][multiConf.labels.indexOf('sit')] === 2,
    JSON.stringify({ frames: multiConf.frames, ambiguous: multiConf.ambiguous, matrix: multiConf.matrix }));
  const badTrackConf = postureConfusion(multiPrimary, {
    segments: [{ action: 'stand', track: 9, start: 0, end: 100 }],
  }, multiFrames);
  check('混淆矩阵遇到不存在的 track 跳过，不拿主目标顶替',
    badTrackConf.frames === 0 && badTrackConf.ambiguous === 0,
    JSON.stringify({ frames: badTrackConf.frames, ambiguous: badTrackConf.ambiguous }));

  const raisedRecs = [];
  for (let i = 0; i < 30; i++) raisedRecs.push(frame(i * 100, RAISED));
  const arms = armCooccurrence(replay(raisedRecs));
  const ai = arms.labels.indexOf('armRaised');
  check('手臂共现对角线有计数', arms.matrix[ai][ai] > 0, `n=${arms.matrix[ai][ai]}`);
  check('共现矩阵与标签等长', arms.matrix.length === arms.labels.length);
  // 上下文事件不是手臂动作：nearEquipment 默认不进「手臂共现」，否则列名暗示一个
  // 不存在的手臂状态（与 none/noArm 反例、清单覆盖度同一口径，见 PLAN §19.15）。
  check('共现矩阵默认排除上下文事件 nearEquipment',
    !arms.labels.includes('nearEquipment') && arms.excludedContext?.includes('nearEquipment'),
    JSON.stringify(arms.labels));
  const armsCtx = armCooccurrence(replay(raisedRecs), { includeContext: true });
  check('includeContext=true 恢复上下文列',
    armsCtx.labels.includes('nearEquipment') && armsCtx.matrix.length === arms.labels.length + 1,
    `${armsCtx.labels.length}`);
  check('多人混淆矩阵标记人帧口径', multiConf.multi === true, `multi=${multiConf.multi}`);
  const armsReport = toMarkdown({
    mode: 'single', clips: [], summary: [], totalFrames: 0,
    confusion: { postures: null, arms },
  });
  check('共现报告写明排除上下文列',
    armsReport.includes('上下文事件 nearEquipment 不计入'), armsReport.slice(-200));
  const multiConfMd = toMarkdown({
    mode: 'single', clips: [], summary: [], totalFrames: 0,
    confusion: { postures: { ...multiConf, multi: true }, arms: null },
  });
  check('多人混淆矩阵报告写「人帧」', multiConfMd.includes('人帧'), multiConfMd.slice(-200));
}

// —— 20. 分组统计与门槛 ——
console.log('\n[20] 分组与门槛');
{
  const standRecs = [];
  for (let i = 0; i < 60; i++) standRecs.push(frame(i * 100, STAND));
  const squatRecs = [];
  for (let i = 0; i < 60; i++) squatRecs.push(frame(i * 100, squatKp(1)));
  const tlStand = replay(standRecs);
  const tlSquat = replay(squatRecs);
  const seg = (action) => ({ segments: [{ action, start: 0, end: 5000 }] });

  const cSide = evaluateClip(standRecs, { name: 'a', camera: 'side', ...seg('stand') }, tlStand);
  const cFront = evaluateClip(squatRecs, { name: 'b', camera: 'front', ...seg('stand') }, tlSquat);
  const cNoCam = evaluateClip(standRecs, { name: 'c', ...seg('stand') }, tlStand);

  const g = groupSummaries([cSide, cFront, cNoCam], 'camera');
  check('按机位分成三组（含未标注）', g.groups.length === 3,
    `groups=${g.groups.map((x) => x.name)}`);
  check('未标注组排在最后', g.groups[g.groups.length - 1].name === '(未标注)');
  const dStand = g.degradation.find((d) => d.action === 'stand');
  check('跨机位退化算出 recall 极差 1', dStand?.recallSpread === 1,
    `deg=${JSON.stringify(dStand)}`);
  check('未标注组不参与极差', dStand?.groups === 2, `groups=${dStand?.groups}`);

  const rows = summarize([cSide, cFront]);
  const gate = evaluateGates(rows, { minRecall: 0.9 });
  check('绝对门槛抓出 stand recall 0.5', !gate.passed
    && gate.violations.some((v) => v.action === 'stand' && v.metric === 'recall'));
  check('未配置门槛时默认通过', evaluateGates(rows, {}).configured === false
    && evaluateGates(rows, {}).passed === true);

  const base = { summary: [{ action: 'stand', recall: 1, precision: 1 }] };
  const bGate = evaluateGates(rows, { baseline: base, maxDrop: 0.05 });
  check('相对基线下降触发失败', !bGate.passed
    && bGate.violations.some((v) => v.kind === 'baseline' && v.metric === 'recall'),
    `v=${JSON.stringify(bGate.violations)}`);
  const bOk = evaluateGates(
    [{ action: 'stand', recall: 0.98, precision: 1, countErr: null }],
    { baseline: base, maxDrop: 0.05 },
  );
  check('下降未超过 maxDrop 时通过', bOk.passed === true);

  // 空分组（有素材、但没有可评估的动作段）不渲染空表，只保留有数字的分组。
  const gmd = toMarkdown({
    clips: [], summary: summarize([cSide]), totalFrames: 60,
    groups: {
      camera: {
        key: 'camera',
        groups: [
          { name: 'empty-cam', clips: 1, summary: [] },
          { name: 'front', clips: 1, summary: summarize([cFront]) },
        ],
        degradation: [],
      },
      subject: { key: 'subject', groups: [], degradation: [] },
    },
  });
  check('空分组不渲染空表', !gmd.includes('### empty-cam') && gmd.includes('### front'),
    gmd.includes('### empty-cam') ? 'empty-cam 仍在' : 'ok');
}

// —— 21. 灵敏度扫描与 A/B 对比（纯函数） ——
console.log('\n[21] 灵敏度与对比');
{
  function standRecs() {
    const r = [];
    for (let i = 0; i < 60; i++) r.push(frame(i * 100, STAND));
    return r;
  }

  const s = sweepVariants({ actions: { holds: { arm: 300 } } }, 'actions.holds.arm');
  check('扫描基准值正确', s.baseValue === 300);
  check('扫描值为 ±10%/±20%', s.variants.map((v) => v.value).join(',') === '240,270,330,360',
    `vals=${s.variants.map((v) => v.value)}`);
  check('每个变体真的改了参数', s.variants.every((v) => v.params.actions.holds.arm === v.value));

  const st = sweepVariants({ signals: { gesture: { streak: 3 } } }, 'signals.gesture.streak');
  check('整数参数取整并去重', st.variants.map((v) => v.value).join(',') === '2,4',
    `vals=${st.variants.map((v) => v.value)}`);

  let threw = false;
  try { sweepVariants({}, 'actions.nope'); } catch { threw = true; }
  check('扫描不存在的键会报错', threw);

  const baseRows = [{ action: 'stand', recall: 1, precision: 1, countErr: 0 }];
  const changed = diffSummary(baseRows, [{ action: 'stand', recall: 0.5, precision: 1, countErr: 0 }]);
  check('只保留指标变化的动作', changed.length === 1 && changed[0].recallDelta === -0.5,
    `changed=${JSON.stringify(changed)}`);
  const forced = diffSummary(baseRows, [{ action: 'stand', recall: 1, precision: 1, countErr: 0 }], ['stand']);
  check('指定动作时没变化也列出', forced.length === 1 && forced[0].changed === false);

  const d = compareSummaries(
    [{ action: 'stand', recall: 1, precision: 1, countErr: 0 }],
    [{ action: 'stand', recall: 0.5, precision: 0.8, countErr: 1 }],
  );
  check('A/B 差值方向是 B−A', d[0].recallDelta === -0.5 && d[0].precisionDelta === -0.2
    && d[0].countErrDelta === 1, `d=${JSON.stringify(d[0])}`);

  const tlGood = replay(standRecs());
  const tlBad = replay(standRecs(), { actions: { posture: { stand: { kneeGt: 200 } } } });
  const labels = { segments: [{ action: 'stand', start: 0, end: 5000 }] };
  const cA = evaluateClip(standRecs(), labels, tlGood);
  const cB = evaluateClip(standRecs(), labels, tlBad);
  const ch = compareSegments([cA], [cB]);
  check('判定变化的段被抓到', ch.length === 1 && ch[0].aPass === true && ch[0].bPass === false,
    `changes=${JSON.stringify(ch)}`);
}

// —— 22. CLI：--compare / --sweep / 门槛 / 报告分区 ——
console.log('\n[22] CLI 集成');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalcli-'));
  const recs = [];
  for (let i = 0; i < 30; i++) recs.push(frame(i * 100, STAND));
  const framesFile = path.join(dir, 'a.json');
  const labelsFile = path.join(dir, 'a.labels.json');
  const pA = path.join(dir, 'pa.json');
  const pB = path.join(dir, 'pb.json');
  const script = path.join(process.cwd(), 'web/test/evaluate.mjs');
  try {
    await writeFile(framesFile, JSON.stringify({ frames: recs }), 'utf8');
    await writeFile(labelsFile, JSON.stringify({
      name: 'a', camera: 'side', scene: ['back'],
      segments: [{ action: 'stand', start: 500, end: 2500 }],
    }), 'utf8');
    await writeFile(pA, JSON.stringify({ name: 'A', params: {} }), 'utf8');
    await writeFile(pB, JSON.stringify({
      name: 'B', params: { actions: { posture: { stand: { kneeGt: 200 } } } },
    }), 'utf8');
    const pSide = path.join(dir, 'p-side.json');
    const pOther = path.join(dir, 'p-other.json');
    const negLabelsFile = path.join(dir, 'neg.labels.json');
    await writeFile(pSide, JSON.stringify({ name: 'side-profile', camera: 'side', params: {} }), 'utf8');
    await writeFile(pOther, JSON.stringify({ name: 'other-profile', camera: 'other', params: {} }), 'utf8');
    await writeFile(negLabelsFile, JSON.stringify({
      name: 'neg', camera: 'side', segments: [{ action: '!operating', start: 500, end: 2500 }],
    }), 'utf8');

    const { execFileSync } = await import('node:child_process');
    const run = (args) => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });

    const okCam = JSON.parse(run([
      '--input', framesFile, '--labels', labelsFile, '--profile', pSide, '--json', '--quiet',
    ]));
    check('profile camera 与素材一致 → 正常评估并回显 profileCamera',
      Array.isArray(okCam.profileCamera) && okCam.profileCamera.includes('side')
        && !(okCam.scanWarnings || []).some((w) => w.includes('素材机位不匹配')),
      JSON.stringify(okCam.profileCamera));
    let camErr = '';
    try {
      run(['--input', framesFile, '--labels', labelsFile, '--profile', pOther, '--quiet']);
    } catch (e) { camErr = String(e.stderr || e.message); }
    check('profile 绑定机位不匹配 → 默认报错退出', camErr.includes('绑定机位') && camErr.includes('side'),
      camErr.split('\n')[0]);
    const camAllow = JSON.parse(run([
      '--input', framesFile, '--labels', labelsFile, '--profile', pOther,
      '--allow-camera-mismatch', '--json', '--quiet',
    ]));
    check('--allow-camera-mismatch → 继续评估并写入警告',
      camAllow.scanWarnings.some((w) => w.includes('素材机位不匹配')));
    const softCam = JSON.parse(run([
      '--input', framesFile, '--labels', negLabelsFile, '--profile', pOther, '--json', '--quiet',
    ]));
    check('机位不匹配但只有反例段 → 放行并写入软警告',
      (softCam.scanWarnings || []).some((w) => w.includes('只有反例段')),
      JSON.stringify(softCam.scanWarnings));

    const cmp = JSON.parse(run([
      '--input', framesFile, '--labels', labelsFile,
      '--compare', pA, pB, '--json', '--quiet',
    ]));
    const stand = cmp.deltas.find((d) => d.action === 'stand');
    check('CLI --compare 输出对比模式', cmp.mode === 'compare');
    check('CLI 对比出 stand recall 下降', stand?.recallA === 1 && stand?.recallB === 0
      && stand?.recallDelta === -1, `stand=${JSON.stringify(stand)}`);
    check('CLI 对比列出判定变化的段', cmp.changes.length >= 1, `changes=${cmp.changes.length}`);
    check('CLI 对比带两份参数指纹', /^fnv1a:/.test(cmp.a.paramsHash) && /^fnv1a:/.test(cmp.b.paramsHash));
    const back = cmp.sceneDeltas?.find((g) => g.scene === 'back');
    check('CLI 对比带场景分组 Δ（back 内 stand recall 下降）',
      back?.deltas.some((d) => d.action === 'stand' && d.recallDelta === -1),
      JSON.stringify(cmp.sceneDeltas));
    check('CLI 对比带条件分桶 Δ', Array.isArray(cmp.conditionDeltas), '');

    const sw = JSON.parse(run([
      '--input', framesFile, '--labels', labelsFile,
      '--sweep', 'actions.posture.stand.kneeGt', '--json', '--quiet',
    ]));
    check('CLI --sweep 产出四个变体', sw.sweep?.variants?.length === 4,
      `n=${sw.sweep?.variants?.length}`);
    const hit = sw.sweep.variants.find((v) => v.value === 180);
    check('CLI 扫描到 stand 阈值失效', hit?.deltas.some((d) => d.action === 'stand' && d.recallDelta === -1),
      `deltas=${JSON.stringify(hit?.deltas)}`);

    let status = 0;
    try {
      run(['--input', framesFile, '--labels', labelsFile, '--profile', pB,
        '--min-recall', '0.9', '--quiet']);
    } catch (e) { status = e.status; }
    check('门槛未达标退出码 2', status === 2, `status=${status}`);

    // 新门槛同样要算进「没有 labels 就不准绿灯」：否则 abstain/hands-only 门槛会悄悄在空素材上通过。
    let noLabelErr = '';
    try {
      run(['--input', framesFile, '--min-abstain-pass', '0.9', '--quiet']);
    } catch (e) { noLabelErr = String(e.stderr || e.message); }
    check('弃权门槛 + 无 labels → 明确报错，不是空素材绿灯',
      noLabelErr.includes('门槛需要带 labels'), noLabelErr.split('\n')[0]);
    noLabelErr = '';
    try {
      run(['--input', framesFile, '--min-hands-only-decided', '0.5', '--quiet']);
    } catch (e) { noLabelErr = String(e.stderr || e.message); }
    check('hands-only 门槛 + 无 labels → 明确报错',
      noLabelErr.includes('门槛需要带 labels'), noLabelErr.split('\n')[0]);

    const md = run(['--input', framesFile, '--labels', labelsFile,
      '--sweep', 'actions.posture.stand.kneeGt', '--min-recall', '0.9']);
    check('报告含 95% 区间', md.includes('95%CI'));
    check('报告含混淆矩阵', md.includes('姿态混淆矩阵'));
    check('报告含分组统计', md.includes('分组统计 · 按机位') && md.includes('side'));
    check('报告含门槛', md.includes('## 门槛') && md.includes('全部达标'));
    check('报告含灵敏度扫描', md.includes('灵敏度扫描'));
    check('报告含时延与抖动', md.includes('事件时延') && md.includes('抖动'));
    check('对比 JSON 带时延/抖动', !!cmp.a.temporal && !!cmp.b.temporal);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 23. 事件时延与抖动 ——
console.log('\n[23] 时延与抖动');
{
  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));
  const tl = replay(recs);
  const clip = evaluateClip(recs, {
    name: 'lat',
    segments: [
      { action: 'stand', start: 0, end: 2000 },
      { action: 'stand', start: 2000, end: 4000 },
    ],
  }, tl);

  check('首段时延 > 0（Hold/streak 需要时间）', clip.segments[0].latencyMs > 0,
    `latency=${clip.segments[0].latencyMs}`);
  check('动作已成立时延为 0', clip.segments[1].latencyMs === 0,
    `latency=${clip.segments[1].latencyMs}`);
  check('clip 记录每个动作的状态段数', clip.activity.stand >= 1, `runs=${clip.activity.stand}`);

  const failClip = evaluateClip(recs, { segments: [{ action: 'sit', start: 0, end: 2000 }] }, tl);
  check('失败段没有时延', failClip.segments[0].latencyMs === undefined);

  const t = temporalStats([clip]);
  const standLat = t.latency.find((r) => r.action === 'stand');
  check('时延按段聚合（n=2）', standLat?.n === 2, `lat=${JSON.stringify(t.latency)}`);
  check('时延中位数在 [0, max] 内', standLat
    && standLat.medianMs >= 0 && standLat.medianMs <= standLat.maxMs,
    `lat=${JSON.stringify(standLat)}`);

  const standFlicker = t.flicker.find((r) => r.action === 'stand');
  const mins = clip.duration_s / 60;
  check('抖动按分钟折算', standFlicker?.perMinute === +(standFlicker.runs / mins).toFixed(2),
    `flicker=${JSON.stringify(standFlicker)}`);
  check('单人素材不带人·分钟字段（旧口径不变）',
    t.personMinutes === undefined && t.multiTrack === undefined, JSON.stringify(Object.keys(t)));
  // 多人素材：翻转次数按 track 相加，分母必须换成「人·分钟」，否则 2 人素材的
  // 抖动率天然是单人的 2 倍（只是人多了，不是更不稳）。
  const tMulti = temporalStats([{
    duration_s: 60, person_s: 120, activity: { stand: 3 }, segments: [],
  }]);
  check('多人抖动以人·分钟为分母',
    tMulti.personMinutes === 2
      && tMulti.flicker.find((r) => r.action === 'stand')?.perMinute === 1.5,
    JSON.stringify({ pm: tMulti.personMinutes, f: tMulti.flicker }));

  // 整段 0 检出：track 标注无从校验，但不能把「没检测到人」静默当成模型判错。
  const emptyRecs = Array.from({ length: 10 }, (_, i) => ({
    ts: i * 100, person_count: 0, persons: [], signals: null, actions: null,
  }));
  const emptyTl = replay(emptyRecs);
  const emptyClip = evaluateClip(emptyRecs, {
    name: 'empty', segments: [{ action: 'stand', start: 0, end: 900, track: 0 }],
  }, emptyTl);
  check('整段 0 检出：detectedFrames=0', emptyClip.detectedFrames === 0,
    `detected=${emptyClip.detectedFrames}`);
  check('整段 0 检出：显式标 track 也无法校验',
    emptyClip.segments[0].trackUnverified === true,
    JSON.stringify(emptyClip.segments[0]));
  const emptyMd = toMarkdown({
    mode: 'single', clips: [emptyClip], summary: [], totalFrames: 10, evaluatedFrames: 10,
  });
  check('0 检出写进逐段明细', emptyMd.includes('整段 0 检出'), emptyMd.slice(-300));
  // 报告头的段数/帧数必须同口径：未评估的无 labels 帧要单独说明，不能混进「共 N 帧」。
  const hdrMd = toMarkdown({
    mode: 'single', clips: [], summary: [], totalFrames: 100, evaluatedFrames: 60,
  });
  check('报告头区分已评估帧与无 labels 帧',
    hdrMd.includes('0 段标注，共 60 帧') && hdrMd.includes('另有 40 帧没有 labels'),
    hdrMd.split('\n').find((l) => l.includes('素材')) || '');

  const { recs: sqRecs } = graspClip();
  const sqClip = evaluateClip(sqRecs, { segments: [] }, replay(sqRecs));
  // 拿取不改变姿态：站姿应是一整段（深蹲下线后不再有「蹲下把 stand 切开」的语义）
  check('拿取全程保持站立 → stand 只有一段', sqClip.activity.stand === 1,
    `runs=${sqClip.activity.stand}`);
  check('拿取过程不再产生已下线的姿态档', !('squat_static' in sqClip.activity),
    `keys=${Object.keys(sqClip.activity)}`);

  const raisedRecs = [];
  for (let i = 0; i < 30; i++) raisedRecs.push(frame(i * 100, RAISED));
  const armClip = evaluateClip(raisedRecs,
    { segments: [{ action: 'armRaised', start: 0, end: 3000 }] }, replay(raisedRecs));
  check('举手时延 > 0（Hold 300ms）', armClip.segments[0].latencyMs > 0,
    `latency=${armClip.segments[0].latencyMs}`);
}

// —— 24. 手部 replay：导出的 hands 必须进动作层 ——
// 回归 §12.7：replay 曾经不把 hands 传给 ActionEngine，导致
// reaching/carrying/pointing/grasp 在离线评估里恒为 false（正例必然 FN、反例必然通过）。
console.log('\n[24] 手部 replay');
{
  // 左腕远离肩 → extend_L 为真（与页面同一条信号）
  const extended = STAND.map((p) => [...p]);
  extended[5] = [-160, 60, 1];
  const recs = [];
  for (let i = 0; i < 20; i++) recs.push(frame(i * 100, extended));
  const withHands = (shape, handedness = 'Left') => recs.map((f) => ({
    ...f, hands: [{ handedness, shape }],
  }));

  const openTl = replay(withHands('open'));
  check('导出带 hands(open) → replay 判出 reaching',
    openTl[openTl.length - 1].act.flags.reaching === true,
    `reaching=${openTl[openTl.length - 1].act.flags.reaching}`);

  const noHandsTl = replay(recs);
  check('没有 hands 字段 → reaching 不成立（与页面「手部未加载」一致）',
    noHandsTl[noHandsTl.length - 1].act.flags.reaching === false);

  const emptyTl = replay(recs.map((f) => ({ ...f, hands: [] })));
  check('hands 为空数组 → reaching 不成立',
    emptyTl[emptyTl.length - 1].act.flags.reaching === false);

  const unknownTl = replay(withHands('open', 'unknown'));
  check('handedness=unknown 不参与左右手 → reaching 不成立',
    unknownTl[unknownTl.length - 1].act.flags.reaching === false);

  // 伸手(open) → 合手(fist) → 拿取计 1（PhaseSequence）
  const seq = [];
  for (let i = 0; i < 12; i++) {
    seq.push({ ...frame(i * 100, extended), hands: [{ handedness: 'Left', shape: 'open' }] });
  }
  for (let i = 0; i < 12; i++) {
    seq.push({ ...frame(1200 + i * 100, extended), hands: [{ handedness: 'Left', shape: 'fist' }] });
  }
  const graspTl = replay(seq);
  check('导出带 hands(open→fist) → replay 计 1 次拿取',
    graspTl[graspTl.length - 1].act.reps.grasp === 1,
    `grasp=${graspTl[graspTl.length - 1].act.reps.grasp}`);
  const gdraft = autoLabelClip(seq, graspTl, { name: 'grasp' });
  check('autolabel 能为拿取产出计数段',
    gdraft.segments.some((s) => s.action === 'grasp' && s.count >= 1),
    JSON.stringify(gdraft.segments.filter((s) => s.action === 'grasp')));

  // 自动标注也要能产出这些动作（此前 FLAG_IDS 有名字但永远不成立）
  const draft = autoLabelClip(recs.map((f) => ({
    ...f, hands: [{ handedness: 'Left', shape: 'open' }],
  })), openTl, { name: 'hands' });
  check('autolabel 能为 hands 动作产出 reaching 段',
    draft.segments.some((s) => s.action === 'reaching'),
    JSON.stringify(draft.segments.map((s) => s.action)));

  // 注册表：每个手臂动作都必须有 flag，每个计数动作都必须能被标注
  check('每个手臂动作都注册了 flag',
    ARM_ACTIONS.every((a) => typeof a.flag === 'string' && a.flag));
  for (const r of REP_ACTIONS) {
    const res = evaluateClip(recs, {
      segments: [{ action: r.id, start: 0, end: 2000, count: 0 }],
    }, replay(recs));
    check(`计数动作 ${r.id} 可被评估器识别`, res.segments[0].type === 'rep',
      `type=${res.segments[0].type}`);
  }
}

// —— 25. 计数误差口径：每 20 次（PLAN §13.4） ——
// 旧口径是「每次的平均绝对误差」：want 10/got 20 与 want 3/got 0 都只有 1.0，
// --max-count-err 1 会把「多算一倍」和「完全漏数」都放过去。
console.log('\n[25] 计数误差口径（每 20 次）');
{
  const repClip = (...pairs) => ({
    segments: pairs.map(([want, got]) => ({
      type: 'rep', action: 'grasp', expect: true, want, got, pass: Math.abs(got - want) <= 1,
    })),
  });

  const doubled = summarize([repClip([10, 20])]).find((r) => r.action === 'grasp');
  check('want 10 / got 20（多算一倍）→ 每 20 次误差 20', doubled.countErr === 20,
    `countErr=${doubled.countErr}`);
  check('多算一倍在 maxCountErr=1 时门槛失败',
    !evaluateGates([doubled], { maxCountErr: 1 }).passed);

  const missed = summarize([repClip([3, 0])]).find((r) => r.action === 'grasp');
  check('want 3 / got 0（完全漏数）→ 每 20 次误差 20', missed.countErr === 20,
    `countErr=${missed.countErr}`);
  check('完全漏数在 maxCountErr=1 时门槛失败',
    !evaluateGates([missed], { maxCountErr: 1 }).passed);

  // 两段各 10 次，只错 1 次：|0| + |1| = 1，1/20 * 20 = 1
  const oneOff = summarize([repClip([10, 10], [10, 11])]).find((r) => r.action === 'grasp');
  check('20 次里错 1 次 → 每 20 次误差 1', oneOff.countErr === 1, `countErr=${oneOff.countErr}`);
  check('20 次里错 1 次在 maxCountErr=1 时通过',
    evaluateGates([oneOff], { maxCountErr: 1 }).passed);
}

// —— 26. video_time 回绕：循环播放的导出不能再用秒数标注 ——
console.log('\n[26] video_time 回绕');
{
  // 两圈播放：每圈 10 帧 video_time 0.0~0.9（从 0 重来），ts 一直单调。
  const wrapRecs = [];
  for (let cycle = 0; cycle < 2; cycle++) {
    for (let i = 0; i < 10; i++) {
      const f = frame(5000 + (cycle * 10 + i) * 100, STAND);
      f.video_time = +(i * 0.1).toFixed(2);
      wrapRecs.push(f);
    }
  }
  const wrapTl = replay(wrapRecs);

  let err = null;
  try {
    evaluateClip(wrapRecs, { segments: [{ action: 'stand', startSec: 0.2, endSec: 0.7 }] }, wrapTl);
  } catch (e) { err = e; }
  check('回绕素材用 startSec 标注会报错', !!err && /回绕/.test(err.message)
    && /start\/end/.test(err.message), err?.message);

  // 同一份素材改用 ts（start/end）→ 正常评估
  const byTs = evaluateClip(wrapRecs, { segments: [{ action: 'stand', start: 5000, end: 6800 }] }, wrapTl);
  check('回绕素材改用 start/end（ts）能正常评估', byTs.segments[0].pass === true,
    `pass=${byTs.segments[0].pass}`);

  // 草稿必须产出 ts 而不是秒数，否则 evaluate 会拒绝它
  const draft = autoLabelClip(wrapRecs, wrapTl, { name: 'wrap' });
  check('回绕素材的草稿用 start/end（ts）',
    draft.segments.length > 0 && draft.segments.every((s) => Number.isFinite(s.start)
      && Number.isFinite(s.end) && s.startSec === undefined && s.endSec === undefined),
    `seg=${JSON.stringify(draft.segments[0])}`);
  const self = evaluateClip(wrapRecs, draft, wrapTl);
  check('回绕素材的草稿能被 evaluate 解析', self.segments.every((s) => s.type !== 'unknown'));

  check('单调 video_time → true', videoTimeMonotonic([
    { video_time: 0 }, { video_time: 0.1 }, { video_time: 0.2 },
  ]) === true);
  check('回绕 video_time → false', videoTimeMonotonic([
    { video_time: 0 }, { video_time: 0.1 }, { video_time: 0 }, { video_time: 0.1 },
  ]) === false);
  check('含 null 的 video_time → 忽略后仍判单调', videoTimeMonotonic([
    { video_time: null }, { video_time: 0.1 }, { video_time: undefined }, { video_time: 0.2 },
  ]) === true);
  check('没有 video_time → 不适用，返回 true', videoTimeMonotonic([{ ts: 0 }, { ts: 100 }]) === true);
}

// —— 27. 手势评估（R7）：帧级指标、弃权、侧对门控、手-人归属 ——
// 手势不是动作层的布尔 flag：它的单位是「帧 × 手」，且要先做归属与侧对门控。
// 这里的合成帧只有 21 点手部结果的稳定 shape（导出里就是它），不跑手势分类器。
console.log('\n[27] 手势评估');
{
  // 手 bbox 中心默认落在 STAND 的人体框内；x=500 则落在框外（用于归属测试）
  const hand = (side, shape, { x = 100, y = 220, facing = 'front' } = {}) => ({
    handedness: side, shape, score: 0.9,
    bbox: [x - 20, y - 20, x + 20, y + 20],
    orient: { facing },
  });
  const hf = (ts, hands) => ({ ...frame(ts, STAND), hands });
  const gseg = (o) => ({ action: 'gesture', start: 0, end: 1900, ...o });
  const evalG = (recs, seg, timeline = replay(recs)) => evaluateClip(recs, { segments: [seg] }, timeline).segments[0];

  // 20 帧里 18 帧握拳、2 帧张开
  const clip = Array.from({ length: 20 }, (_, i) => hf(i * 100, [hand('Left', i < 18 ? 'fist' : 'open')]));
  const pos = evalG(clip, gseg({ hand: 'L', shape: 'fist' }));
  check('正例：20 帧可判定，命中 18', pos.type === 'gesture' && pos.stats.decided === 20
    && pos.stats.hits === 18, JSON.stringify(pos.stats));
  check('正例：命中率 0.9 ≥ 默认 0.5 → 通过', pos.pass === true);
  check('手势段不进按动作汇总', summarize([{ segments: [pos] }]).length === 0);

  const strict = evalG(clip, gseg({ hand: 'L', shape: 'fist', minRatio: 0.95 }));
  check('minRatio 覆盖生效：0.9 < 0.95 → 失败', strict.pass === false);

  const psum = gestureSummary([{ segments: [pos] }]);
  const fistRow = psum.shapes.find((r) => r.shape === 'fist');
  check('汇总：recall 0.9、precision 1', fistRow && fistRow.recall === 0.9
    && fistRow.precision === 1, JSON.stringify(fistRow));

  // unknown 与侧对都不进分母：10 帧拳、5 帧 unknown、5 帧拳但侧对
  const mixed = Array.from({ length: 20 }, (_, i) => {
    const shape = i >= 10 && i < 15 ? 'unknown' : 'fist';
    const facing = i >= 15 ? 'edge' : 'front';
    return hf(i * 100, [hand('Left', shape, { facing })]);
  });
  const m = evalG(mixed, gseg({ hand: 'L', shape: 'fist' }));
  check('unknown 与侧对不进分母', m.stats.decided === 10 && m.stats.hits === 10
    && m.stats.unknown === 5 && m.stats.edge === 5 && m.pass === true, JSON.stringify(m.stats));
  const msum = gestureSummary([{ segments: [m] }]);
  check('弃权率 = 10 / 20', msum.shapes[0].abstainRate === 0.5,
    `abstainRate=${msum.shapes[0].abstainRate}`);

  // 反例段的「已判定」帧同样进弃权率分母：10 帧 unknown + 10 帧判成 open（非目标手势）。
  // 旧口径只把正例段的 decided 计入分母，这里会得到 10/(0+10)=1.0。
  const negMixed = Array.from({ length: 20 }, (_, i) => hf(i * 100, [hand('Left', i < 10 ? 'unknown' : 'open')]));
  const nm = evalG(negMixed, gseg({ hand: 'L', shape: 'fist', expect: false }));
  const nms = gestureSummary([{ segments: [nm] }]);
  check('反例段的已判定帧进弃权率分母（10/20）', nms.shapes[0].abstainRate === 0.5,
    `abstainRate=${nms.shapes[0].abstainRate}, stats=${JSON.stringify(nm.stats)}`);

  // hand 选择：左手张开 + 右手握拳
  const both = Array.from({ length: 10 }, (_, i) => hf(i * 100, [hand('Left', 'open'), hand('Right', 'fist')]));
  const anyRes = evalG(both, gseg({ hand: 'any', shape: 'fist', end: 900 }));
  check('hand=any：任一侧命中即可', anyRes.stats.decided === 10 && anyRes.stats.hits === 10);
  const lRes = evalG(both, gseg({ hand: 'L', shape: 'fist', end: 900 }));
  check('hand=L：只看左手 → 命中 0、失败', lRes.stats.hits === 0 && lRes.stats.decided === 10
    && lRes.pass === false);

  // 反例：窗口内确实有 18 帧拳（另 2 帧是张开的，不算误报）
  const neg = evalG(clip, gseg({ hand: 'L', shape: 'fist', expect: false }));
  check('反例：18 帧出现拳 → active 18、失败', neg.stats.active === 18 && neg.pass === false,
    JSON.stringify(neg.stats));
  const nsum = gestureSummary([{ segments: [pos] }, { segments: [neg] }]);
  check('反例激活拉低 precision（18/36）', nsum.shapes[0].precision === 0.5,
    `precision=${nsum.shapes[0].precision}`);

  // none 段：窗口里判定出手势 → 记 FP，但 none 段本身仍通过（3 帧不到姿态 Hold）
  const noneClip = Array.from({ length: 3 }, (_, i) => hf(i * 100, [hand('Left', 'fist')]));
  const noneRes = evaluateClip(noneClip, { segments: [{ action: 'none', start: 0, end: 200 }] }, replay(noneClip));
  const noneSeg = noneRes.segments[0];
  check('none 段：手势激活记 FP，段仍通过', noneSeg.pass === true
    && noneSeg.gestureFalseAlarms?.fist === 3, JSON.stringify(noneSeg.gestureFalseAlarms));
  check('none 的手势误报进 precision', gestureSummary([noneRes])
    .shapes.find((r) => r.shape === 'fist')?.fp === 3);
  // 只有 none 段的素材也要生成手势小节：否则这段误报在报告里彻底消失
  const noneOnly = gestureSummaryIfAny([noneRes]);
  check('仅 none 段也能生成手势汇总', noneOnly?.shapes.find((r) => r.shape === 'fist')?.fp === 3,
    JSON.stringify(noneOnly));
  check('仅 none 段的汇总没有 gesture 段', noneOnly?.segments === 0);

  // 归属：手在人体框外
  const outside = Array.from({ length: 5 }, (_, i) => hf(i * 100, [hand('Left', 'fist', { x: 500 })]));
  const ores = evalG(outside, { action: 'gesture', hand: 'L', shape: 'fist', start: 0, end: 400 });
  check('框外的手 → 未归属、不进分母', ores.stats.unattributed === 5 && ores.stats.decided === 0
    && ores.pass === false, JSON.stringify(ores.stats));
  const oattr = gestureFrames(outside).stats;
  check('归属统计：5 只手全部未归属', oattr.hands === 5 && oattr.attributed === 0
    && oattr.unattributed === 5, JSON.stringify(oattr));

  // 没有 hands 字段：不能静默通过
  const bare = Array.from({ length: 5 }, (_, i) => frame(i * 100, STAND));
  const miss = evalG(bare, { action: 'gesture', hand: 'L', shape: 'fist', start: 0, end: 400 });
  check('没有 hands 字段 → 明确失败', miss.pass === false && /hands/.test(miss.error || ''), miss.error);

  // 写错 shape / hand
  const badShape = evalG(clip, gseg({ hand: 'L', shape: 'nope' }));
  check('未知 shape → 失败并提示', badShape.pass === false && /未知手势/.test(badShape.error || ''), badShape.error);
  const badHand = evalG(clip, gseg({ hand: 'X', shape: 'fist' }));
  check('非法 hand → 失败并提示', badHand.pass === false && /非法 hand/.test(badHand.error || ''), badHand.error);

  // 门槛
  const gFail = evaluateGates([], { gestureRows: psum, minGestureRecall: 0.95 });
  check('手势 recall 门槛触发违规', !gFail.passed
    && gFail.violations.some((v) => v.metric === 'gestureRecall'));
  const gAbstain = evaluateGates([], { gestureRows: msum, maxGestureAbstain: 0.2 });
  check('弃权率门槛触发违规', !gAbstain.passed
    && gAbstain.violations.some((v) => v.metric === 'gestureAbstain'));
  const gMissing = evaluateGates([], { gestureRows: null, maxGestureAbstain: 0.2 });
  check('没有手势数据时门槛报 missing', !gMissing.passed
    && gMissing.violations[0].kind === 'missing');

  // 报告：只在有手势标注时出现小节
  const md = toMarkdown({
    mode: 'single', clips: [], totalFrames: 0, summary: [], groups: {},
    gates: { configured: false }, confusion: null, temporal: null, sweep: null, fit: null,
    gestures: psum,
  });
  check('报告含手势小节', md.includes('## 手势（帧级）') && md.includes('| fist |'));
  // 仅 none 段（没有 gesture 段）也要把误报列出来
  const mdNone = toMarkdown({
    mode: 'single', clips: [], totalFrames: 0, summary: [], groups: {},
    gates: { configured: false }, confusion: null, temporal: null, sweep: null, fit: null,
    gestures: noneOnly,
  });
  check('仅 none 段时报告仍列出手势误报',
    mdNone.includes('## 手势（帧级）') && mdNone.includes('| fist |')
    && /没有 gesture 段/.test(mdNone), mdNone);
  const mdPlain = toMarkdown({
    mode: 'single', clips: [], totalFrames: 0, summary: [], groups: {},
    gates: { configured: false }, confusion: null, temporal: null, sweep: null, fit: null,
    gestures: null,
  });
  check('没有手势标注时不出空小节', !mdPlain.includes('## 手势'));

  // 时间线多两列
  const tlText = toTimeline(noneClip, replay(noneClip), 1);
  check('时间线含手L/手R 列', tlText.includes('手L') && tlText.includes('手R'));
  check('时间线行数不变', tlText.split('\n').length === 5, `lines=${tlText.split('\n').length}`);

  // CLI 接线：--json 带 gestures，门槛未达标时退出码 2
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalgesture-'));
  try {
    const framesFile = path.join(dir, 'g.frames.json');
    const labelsFile = path.join(dir, 'g.labels.json');
    await writeFile(framesFile, JSON.stringify({ frames: clip }), 'utf8');
    await writeFile(labelsFile, JSON.stringify({
      name: 'g',
      segments: [{ action: 'gesture', hand: 'L', shape: 'fist', start: 0, end: 1900 }],
    }), 'utf8');
    const { execFileSync } = await import('node:child_process');
    const cli = path.join(process.cwd(), 'web/test/evaluate.mjs');
    const out = execFileSync(process.execPath,
      [cli, '--input', framesFile, '--labels', labelsFile, '--json'], { encoding: 'utf8' });
    const rep = JSON.parse(out);
    check('CLI --json 含手势汇总', rep.gestures?.shapes?.[0]?.shape === 'fist'
      && rep.gestures.shapes[0].recall === 0.9, JSON.stringify(rep.gestures?.shapes?.[0]));
    let code = 0;
    try {
      execFileSync(process.execPath,
        [cli, '--input', framesFile, '--labels', labelsFile, '--min-gesture-recall', '0.95', '--quiet'],
        { encoding: 'utf8' });
    } catch (e) { code = e.status; }
    check('CLI 手势门槛未达标 → 退出码 2', code === 2, `code=${code}`);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}


// —— 28. R4 拟合工具：分位→profile、LOSO、帧率敏感性 ——
// 这些工具不依赖实拍数据；这里用已知答案的合成帧验证「翻译方向」和「留一人流程」，
// 不验证真实阈值是否好用（那需要 R2 的数据）。
console.log('\n[28] R4 拟合工具');
{
  // 分位 → profile：方向约定见 evaluate.fitToParams 的注释
  const fit = {
    'stand/knee': { n: 50, p5: 160, p50: 168, p95: 175 },
    'sit/knee': { n: 30, p5: 70, p50: 100, p95: 130 },
    'stand/uprightness': { n: 50, p5: 0.9, p50: 0.95, p95: 0.98 },
    'sit/uprightness': { n: 30, p5: 0.6, p50: 0.7, p95: 0.8 },
    'stand/leg_vertical': { n: 50, p5: 0.95, p50: 1.0, p95: 1.1 },
    'sit/leg_vertical': { n: 30, p5: 0.4, p50: 0.6, p95: 0.8 },
    'armRaised/elev_torso_L': { n: 30, p5: 20, p50: 30, p95: 40 },
    // 单臂动作：另一侧是「放下/未伸出」的高位/低位，拟合必须排除它
    'armRaised/elev_torso_R': { n: 30, p5: 150, p50: 160, p95: 170 },
    'reaching/reach_L': { n: 30, p5: 1.4, p50: 1.6, p95: 1.9 },
    'reaching/reach_R': { n: 30, p5: 0.8, p50: 0.9, p95: 1.0 },
  };
  const fp = fitToParams(fit, { margin: 0.1 });
  const P = fp.params;
  check('姿态下限型：stand.kneeGt = P5 − 10%', P.actions?.posture?.stand?.kneeGt === 144,
    `got=${P.actions?.posture?.stand?.kneeGt}`);
  check('sit 区间同时拟合', P.actions?.posture?.sit?.kneeGt === 63
    && P.actions?.posture?.sit?.kneeLt === 143);
  check('uprightness 按比例留余量', P.actions?.posture?.stand?.uprightnessGt === 0.81);
  check('stand.legVerticalGt = P5 − 10%',
    P.actions?.posture?.stand?.legVerticalGt === 0.855,
    `got=${P.actions?.posture?.stand?.legVerticalGt}`);
  check('elevTorso.raised 取两侧较低 P95（上限型，排除下垂臂）',
    P.signals?.arm?.elevTorso?.raised === 44, `got=${P.signals?.arm?.elevTorso?.raised}`);
  check('extend.minReach 取两侧较高 P5（下限型，排除未伸出的臂）',
    P.signals?.arm?.extend?.minReach === 1.26, `got=${P.signals?.arm?.extend?.minReach}`);
  check('分位来源可追溯', fp.sources.length > 0 && fp.sources.every((s) => s.n >= FIT_MIN_SAMPLES));
  // 已下线的姿态/计数（躺卧、下蹲、俯卧撑）不再出现在拟合结果里
  check('拟合结果不含已下线动作',
    !P.actions?.posture?.squat && !P.actions?.posture?.lying
    && !P.actions?.reps?.squat && !P.actions?.reps?.pushup && !P.actions?.gates,
    `actions=${JSON.stringify(Object.keys(P.actions || {}))}`);

  const tight = fitToParams({ 'stand/knee': { n: 20, p5: 160, p95: 175 } }, { margin: 0.05 });
  check('margin 可调（5%）', tight.params.actions?.posture?.stand?.kneeGt === 152);

  const thin = fitToParams({ 'stand/knee': { n: FIT_MIN_SAMPLES - 1, p5: 160, p95: 175 } });
  check('样本不足不采用', !thin.params.actions && thin.warnings.length === 0,
    `params=${JSON.stringify(thin.params)}`);
  // 有足够分位、但动作不在 v1 映射里（试点只有 operating/near_equipment）：
  // --fit-out 会写出空 profile，必须明确告警，不能静默「拟合成功」。
  const unmapped = fitToParams({ 'operating/reach_L': { n: 30, p5: 0.2, p50: 0.6, p95: 1.2 } });
  check('有分位但无可翻译阈值 → 空 params 且告警',
    !Object.keys(unmapped.params).length && unmapped.warnings.some((w) => /没有可自动转换/.test(w)),
    JSON.stringify(unmapped.warnings));
  const emptyFitMd = toMarkdown({
    clips: [], summary: [], totalFrames: 0,
    fitProfile: { params: {}, warnings: ['没有可自动转换的阈值：测试原因'] },
  });
  check('空拟合报告把具体原因写进报告',
    emptyFitMd.includes('没有可自动转换的阈值：测试原因'),
    emptyFitMd.slice(-200));
  const sourceFitMd = toMarkdown({
    clips: [], summary: [], totalFrames: 0,
    fitProfile: {
      params: { 'actions.posture.stand.kneeGt': 150 },
      sources: [{ key: 'stand/knee', n: 20, p5: 160, p95: 175 }],
      warnings: [],
    },
  });
  check('拟合报告渲染来源分位桶',
    sourceFitMd.includes('来源分位桶') && sourceFitMd.includes('stand/knee'),
    sourceFitMd.slice(-300));

  const merged = mergeParams(
    { signals: { arm: { extend: { minReach: 1.2 } } } },
    { signals: { arm: { carry: { maxReach: 1.1 } } } },
  );
  check('mergeParams 深合并、后者覆盖前者',
    merged.signals.arm.extend.minReach === 1.2 && merged.signals.arm.carry.maxReach === 1.1);

  // 重采样：10 帧 @10fps → 5fps 保留 5 帧；高帧率不丢；video_time 时间基
  const recs = Array.from({ length: 10 }, (_, i) => frame(i * 100, STAND));
  recs.meta = { model: 'lite' };
  const rs = resampleFrames(recs, 5);
  check('10fps → 5fps 保留 5 帧', rs.length === 5 && rs[0] === recs[0] && rs[4] === recs[8],
    `n=${rs.length}`);
  check('重采样保留 meta', rs.meta?.model === 'lite');
  check('目标帧率高于源帧率时不丢帧', resampleFrames(recs, 60).length === 10);
  check('estimateFps：10fps 合成帧', estimateFps(recs) === 10, `got=${estimateFps(recs)}`);
  check('estimateFps：video_time 时间基', estimateFps(recs.map((r, i) => ({ ...r, video_time: i * 0.1 }))) === 10,
    `got=${estimateFps(recs.map((r, i) => ({ ...r, video_time: i * 0.1 })))}`);
  check('estimateFps：不足两帧返回 null', estimateFps([{ ts: 0 }]) === null);
  const vrecs = recs.map((r, i) => ({ ...r, video_time: i * 0.1 }));
  check('video_time 时间基同样抽帧', resampleFrames(vrecs, 5).length === 5);
  const center = resampleFrames([{ ts: 0 }, { ts: 50 }, { ts: 200 }], 5);
  check('首帧无条件保留、间隔不足的帧丢弃', center.length === 2 && center[1].ts === 200);
  // 目标帧率 = 源帧率时必须是 no-op；video_time 三位小数取整后间隔可能是 66ms
  const rounded = [0, 0.067, 0.133, 0.2].map((v, i) => ({ ts: i * 67, video_time: v }));
  check('同帧率重采样不丢帧（时间戳取整）', resampleFrames(rounded, 15).length === 4,
    `n=${resampleFrames(rounded, 15).length}`);

  // LOSO 门槛（不依赖 CLI）
  const gLoso = evaluateGates([], {
    loso: { folds: [{ subject: 'X', deltas: [{ action: 'stand', recallDelta: -0.5, precisionDelta: -0.2 }] }] },
    maxLosoDrop: 0.1,
  });
  check('LOSO 退化超限 → 门槛违规', !gLoso.passed
    && gLoso.violations.filter((v) => v.kind === 'loso').length === 2,
    JSON.stringify(gLoso.violations));

  // CLI：两个 subject，A 的「深蹲」被标成 stand（构造退化），B 是正常站姿
  const { execFileSync } = await import('node:child_process');
  const cli = path.join(process.cwd(), 'web/test/evaluate.mjs');
  const runCli = (...argv) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, ...argv], { encoding: 'utf8' }), err: '' };
    } catch (e) {
      return { code: e.status, out: e.stdout || '', err: e.stderr || '' };
    }
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalr4-'));
  try {
    const writeClip = async (name, kp, subject) => {
      const frames = Array.from({ length: 20 }, (_, i) => frame(i * 100, kp));
      await writeFile(path.join(dir, `${name}.frames.json`), JSON.stringify({ frames }), 'utf8');
      await writeFile(path.join(dir, `${name}.labels.json`), JSON.stringify({
        name, subject, camera: 'front',
        segments: [{ action: 'stand', start: 0, end: 1900 }],
      }), 'utf8');
    };
    await writeClip('a', squatKp(1), 'A');
    await writeClip('b', STAND, 'B');
    // subject 不是字符串：既不能当受试（不会出现在 subjects 里），也不能进训练集
    await writeClip('c', STAND, 1);

    const losoRes = runCli('--dir', dir, '--loso', '--json');
    const lrep = JSON.parse(losoRes.out);
    check('LOSO 按 subject 生成 fold', lrep.loso?.folds?.length === 2,
      JSON.stringify(lrep.loso?.subjects));
    check('非字符串 subject 不参与 LOSO',
      !lrep.loso?.subjects?.includes(1) && (lrep.loso?.warnings || []).some((w) => /没有 subject/.test(w)),
      JSON.stringify(lrep.loso?.warnings));
    check('每个 fold 都有训练/留出/Δ', (lrep.loso?.folds || []).every((f) => Array.isArray(f.train)
      && Array.isArray(f.heldout) && Array.isArray(f.deltas)));
    const foldA = lrep.loso?.folds?.find((f) => f.subject === 'A');
    const standDelta = foldA?.deltas?.find((d) => d.action === 'stand');
    check('留出 A 相对训练集退化 → Δ = −1', standDelta?.recallDelta === -1,
      JSON.stringify(standDelta));

    const gateRes = runCli('--dir', dir, '--loso', '--max-loso-drop', '0', '--json');
    const grep = JSON.parse(gateRes.out);
    check('--max-loso-drop 进入门槛并触发违规',
      grep.gates?.thresholds?.maxLosoDrop === 0
      && (grep.gates?.violations || []).some((v) => v.kind === 'loso'),
      JSON.stringify(grep.gates?.violations));

    // 拟合结果写到 --dir 之外：目录扫描会把任何 .json 当帧文件（docs/eval.md 的提醒）
    const fitOut = path.join(os.tmpdir(), `evalr4-fit-${Date.now()}.json`);
    try {
      const fitRes = runCli('--dir', dir, '--fit', '--fit-out', fitOut, '--json');
      const frep = JSON.parse(fitRes.out);
      check('--fit 报告带自动转换结果',
        Number.isFinite(frep.fitProfile?.params?.actions?.posture?.stand?.kneeGt),
        JSON.stringify(frep.fitProfile?.params));
      const fitRaw = JSON.parse(await readFile(fitOut, 'utf8'));
      check('--fit-out 写出可被 profileParams 读取的 profile',
        typeof profileParams(fitRaw).actions?.posture?.stand?.kneeGt === 'number',
        JSON.stringify(fitRaw));
      check('拟合 profile 带 model 与复核提示',
        typeof fitRaw.name === 'string' && /复核/.test(fitRaw.note || ''));
    } finally {
      await rm(fitOut, { force: true }).catch(() => {});
    }

    const rres = runCli('--dir', dir, '--resample', '5', '--json');
    const rrep = JSON.parse(rres.out);
    check('--resample 减少帧数并给出 Δ',
      rrep.resample?.framesAfter < rrep.resample?.framesBefore
      && Array.isArray(rrep.resample?.deltas),
      JSON.stringify(rrep.resample && {
        before: rrep.resample.framesBefore, after: rrep.resample.framesAfter, n: rrep.resample.deltas.length,
      }));
    // 素材是 10fps；目标 15fps 不能补帧，必须报「帧数不变 + 源帧率告警」。
    const rHi = JSON.parse(runCli('--dir', dir, '--resample', '15', '--json').out);
    check('--resample 目标高于源帧率：帧数不变并告警',
      rHi.resample?.framesAfter === rHi.resample?.framesBefore
      && (rHi.resample?.warnings || []).some((w) => /高于源帧率/.test(w)),
      JSON.stringify({
        before: rHi.resample?.framesBefore,
        after: rHi.resample?.framesAfter,
        sources: rHi.resample?.sources,
        warnings: rHi.resample?.warnings,
      }));
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  // 重采样 + 帧序号标注：必须明确拒绝
  const dir2 = await mkdtemp(path.join(os.tmpdir(), 'evalr4sf-'));
  try {
    const frames = Array.from({ length: 20 }, (_, i) => frame(i * 100, STAND));
    await writeFile(path.join(dir2, 'c.frames.json'), JSON.stringify({ frames }), 'utf8');
    await writeFile(path.join(dir2, 'c.labels.json'), JSON.stringify({
      name: 'c', subject: 'C', segments: [{ action: 'stand', startFrame: 0, endFrame: 19 }],
    }), 'utf8');
    const res = runCli('--dir', dir2, '--resample', '5');
    check('--resample 遇到 startFrame 标注报错', res.code === 1 && /startFrame/.test(res.err),
      `code=${res.code} err=${res.err.slice(0, 120)}`);
  } finally {
    await rm(dir2, { recursive: true, force: true }).catch(() => {});
  }
}


// —— 29. 多人评估（R12-1）：逐 track 回放、label.track、手势归属与旧数据回归 ——
// 合成帧：A 举手、B 站立。A 的举手必须只算在 A 头上；B 的 !armRaised 不能被 A 污染。
console.log('\n[29] 多人评估口径');
{
  const shiftKp = (kp, dx) => kp.map(([x, y, v]) => [x + dx, y, v]);
  const mkPerson = (kp, track_id, bbox = null, scale = 127) => {
    const xs = kp.map((p) => p[0]);
    const ys = kp.map((p) => p[1]);
    return {
      track_id, kp_format: 'mediapipe33', kp, scale, score: 0.9,
      bbox: bbox || [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
    };
  };
  const multiFrame = (ts, people, { hands = null } = {}) => {
    const f = { ts: Math.round(ts), person_count: people.length, persons: people, signals: null, actions: null };
    if (hands) f.hands = hands;
    return f;
  };
  const A_BASE = shiftKp(STAND, 0);
  const B_BASE = shiftKp(STAND, 400);
  // A：左腕举到肩上并左右摆（只验证「举手」，摆幅不影响判定）。
  const waveKp = (i) => A_BASE.map((p, idx) => (idx === 5
    ? [100 + (i % 2 ? 40 : -40), 60, 1]
    : p));
  const mf = Array.from({ length: 40 }, (_, i) => multiFrame(i * 100, [
    mkPerson(waveKp(i), 0), mkPerson(B_BASE, 1),
  ]));

  const tl = replay(mf);
  check('多人 replay 带逐 track 时间线', tl.tracks instanceof Map && tl.tracks.size === 2
    && tl.tracks.get(0).length === mf.length, `tracks=${tl.tracks && tl.tracks.size}`);

  // --timeline / --autolabel 也必须逐 track：扁平主目标会在换人时把两条时间线拼在一起。
  const multiTimeline = toTimeline(mf, tl, 1);
  check('多人 --timeline 逐 track 出表',
    multiTimeline.includes('## track 0') && multiTimeline.includes('## track 1'),
    multiTimeline.slice(0, 160));
  const multiDraft = autoLabelClip(mf, tl, { name: 'multi-draft' });
  check('多人 --autolabel 草稿逐 track 带 track 字段',
    multiDraft.segments.length > 0
      && multiDraft.segments.every((s) => s.track === 0 || s.track === 1)
      && new Set(multiDraft.segments.map((s) => s.track)).size === 2,
    JSON.stringify(multiDraft.segments.slice(0, 4)));
  const uidMf = mf.map((f) => ({
    ...f, persons: f.persons.map((p, i) => ({ ...p, track_uid: 100 + i })),
  }));
  const uidDraft = autoLabelClip(uidMf, replay(uidMf), { name: 'uid-draft' });
  check('多人 --autolabel 优先写 track_uid',
    uidDraft.segments.length > 0
      && uidDraft.segments.every((s) => s.track === 100 || s.track === 101),
    JSON.stringify(uidDraft.segments.slice(0, 4)));
  const lastA = tl.tracks.get(0)[tl.tracks.get(0).length - 1];
  const lastB = tl.tracks.get(1)[tl.tracks.get(1).length - 1];
  check('A 判出举手、B 没有', lastA.act.flags.armRaised === true && lastB.act.flags.armRaised === false,
    `A=${lastA.act.flags.armRaised} B=${lastB.act.flags.armRaised}`);

  const labels = {
    segments: [
      { action: 'armRaised', track: 0, startFrame: 20, endFrame: 39 },
      { action: '!armRaised', track: 1, startFrame: 0, endFrame: 39 },
      { action: 'stand', track: 1, startFrame: 5, endFrame: 39 },
    ],
  };
  const ev = evaluateClip(mf, labels, tl);
  check('A 的 armRaised 正例 → 命中（recall=1）', ev.segments[0].pass === true
    && ev.segments[0].track === 0, JSON.stringify(ev.segments[0]));
  check('B 的 !armRaised → 通过（不被 A 污染）', ev.segments[1].pass === true
    && ev.segments[1].track === 1, JSON.stringify(ev.segments[1]));
  check('B 的 stand 正例 → 通过', ev.segments[2].pass === true, JSON.stringify(ev.segments[2]));

  const rows = summarize([ev]);
  const aWave = rows.find((r) => r.track === 0 && r.action === 'armRaised');
  const bStand = rows.find((r) => r.track === 1 && r.action === 'stand');
  check('汇总按 track 出行并带 n', aWave && aWave.nRecall === 1 && aWave.recall === 1
    && bStand && bStand.nRecall === 1, JSON.stringify(rows.map((r) => [r.track, r.action, r.nRecall])));

  // label.track 绑定：同一段 armRaised 标到 B 头上 → 应漏判（B 没举手）
  const wrong = evaluateClip(mf, {
    segments: [{ action: 'armRaised', track: 1, startFrame: 20, endFrame: 39 }],
  }, tl);
  check('label.track 绑定错人 → 漏判', wrong.segments[0].pass === false
    && wrong.segments[0].track === 1, JSON.stringify(wrong.segments[0]));
  const missing = evaluateClip(mf, {
    segments: [{ action: 'armRaised', track: 9, startFrame: 20, endFrame: 39 }],
  }, tl);
  check('label.track 指向不存在的 track → 明确报错', missing.segments[0].pass === false
    && /没有 track 9/.test(missing.segments[0].error || ''), missing.segments[0].error);

  // label.track 写 uid（跨 id 稳定）：要能查回 track_id，而不是报「没有 track」
  const mfUid = mf.map((f, i) => multiFrame(i * 100, [
    { ...mkPerson(waveKp(i), 0), track_uid: 70 },
    { ...mkPerson(B_BASE, 1), track_uid: 71 },
  ]));
  const tlUid = replay(mfUid);
  const uidSeg = evaluateClip(mfUid, {
    segments: [{ action: 'armRaised', track: 70, startFrame: 20, endFrame: 39 }],
  }, tlUid);
  check('label.track 写 uid → 查回 track_id（与 ppe-eval 同口径）',
    uidSeg.segments[0].pass === true && uidSeg.segments[0].track === 0,
    JSON.stringify(uidSeg.segments[0]));

  // —— 多 track 汇总不再按 action 互相覆盖（baseline / sweep / A-B）——
  const curRows = [
    { action: 'armRaised', track: 0, recall: 0.16, precision: 1 },
    { action: 'armRaised', track: 1, recall: 0.2, precision: 1 },
  ];
  const baseDoc = { summary: [
    { action: 'armRaised', track: 0, recall: 1.0, precision: 1 },
    { action: 'armRaised', track: 1, recall: 0.2, precision: 1 },
  ] };
  const gateB = evaluateGates(curRows, { baseline: baseDoc, maxDrop: 0.05 });
  check('baseline 按 (track, action) 比对：track0 的 1.0→0.16 会被拦下',
    gateB.passed === false
    && gateB.violations.some((v) => v.action === 'armRaised' && v.track === 0),
    JSON.stringify(gateB.violations));
  const dRows = diffSummary([
    { action: 'armRaised', track: 0, recall: 0.5 },
    { action: 'armRaised', track: 1, recall: 0.9 },
  ], curRows);
  check('sweep 差异保留两条 track（不互相覆盖）',
    dRows.length === 2 && dRows.some((r) => r.track === 0) && dRows.some((r) => r.track === 1),
    JSON.stringify(dRows.map((r) => [r.action, r.track])));
  const cmpRows = compareSummaries(baseDoc.summary, curRows);
  check('A/B 对比保留两条 track',
    cmpRows.length === 2 && cmpRows.every((r) => r.action === 'armRaised'),
    JSON.stringify(cmpRows.map((r) => [r.action, r.track])));

  // —— activity/抖动逐 track 统计：主目标每帧换人也不能把两人拼成一条 ——
  const altFrames = Array.from({ length: 40 }, (_, i) => {
    const big = i % 2 === 0;
    return multiFrame(i * 100, [
      mkPerson(waveKp(i), 0, big ? [100, 50, 400, 400] : [100, 50, 160, 400]),
      mkPerson(B_BASE, 1, big ? [400, 50, 660, 400] : [400, 50, 900, 400]),
    ]);
  });
  const altTl = replay(altFrames);
  check('主目标确实每帧切换（测试前提）', altTl.primaryTrack.slice(0, 2).join(',') === '0,1',
    String(altTl.primaryTrack.slice(0, 4)));
  const altEv = evaluateClip(altFrames, { segments: [] }, altTl);
  check('activity 逐 track 统计：主目标切换不产生抖动假象', altEv.activity.armRaised <= 2,
    `runs=${altEv.activity.armRaised}`);

  // —— 姿态混淆矩阵：段写 track 时用那个人的时间线 ——
  // 坐姿夹具：髋-踝竖直距离 / 躯干长 ≈0.92（>0.8）→ 蹲下的「髋明显下沉」门不成立，
  // 归「坐」。把踝抬到 310 会让 leg_vertical≈0.75，新的蹲下判据会把它判成蹲下。
  const sitKp = STAND.map((p, idx) => (idx === 9 ? [152, 250, 1]
    : idx === 10 ? [168, 250, 1] : idx === 11 ? [155, 330, 1] : idx === 12 ? [171, 330, 1] : p));
  const sitFrames = Array.from({ length: 40 }, (_, i) => multiFrame(i * 100, [
    mkPerson(sitKp, 0), mkPerson(B_BASE, 1),
  ]));
  const sitTl = replay(sitFrames);
  const confSit = postureConfusion(sitTl, {
    segments: [{ action: 'sit', track: 0, startFrame: 0, endFrame: 39 }],
  }, sitFrames);
  const liSit = confSit.labels.indexOf('sit');
  const liStand = confSit.labels.indexOf('stand');
  check('姿态混淆矩阵按段的 track 取预测（不是每帧主目标）',
    confSit.matrix[liSit][liSit] > confSit.frames * 0.8
    && confSit.matrix[liSit][liSit] > confSit.matrix[liSit][liStand],
    JSON.stringify(confSit.matrix[liSit]));

  // —— 手势归属：每人的手只进自己 track 的分母 ——
  const handAt = (side, shape, cx, y = 220) => ({
    handedness: side, shape, score: 0.9,
    orient: { facing: 'front' },
    bbox: [cx - 10, y - 20, cx + 10, y + 20],
  });
  const gframes = Array.from({ length: 6 }, (_, i) => multiFrame(i * 100, [
    mkPerson(A_BASE, 0), mkPerson(B_BASE, 1),
  ], { hands: [handAt('Left', 'fist', 100), handAt('Right', 'open', 500)] }));
  const gfA = gestureFrames(gframes, { track: 0 });
  const gfB = gestureFrames(gframes, { track: 1 });
  check('手势按 track 归属：A 只看左拳', gfA.states[4].L.status === 'decided'
    && gfA.states[4].L.shapes[0] === 'fist' && gfA.states[4].R.status === 'noHand',
    JSON.stringify(gfA.states[4]));
  check('手势按 track 归属：B 只看右张开', gfB.states[4].R.status === 'decided'
    && gfB.states[4].R.shapes[0] === 'open' && gfB.states[4].L.status === 'noHand',
    JSON.stringify(gfB.states[4]));
  const gfDefault = gestureFrames(gframes);
  // 缺省口径只看主目标（面积相同取先出现的 A）；B 的手算「未归属」而不是主目标的右手。
  check('缺省 track → 主目标（先出现且面积相同取第一个）', gfDefault.states[4].L.shapes[0] === 'fist'
    && gfDefault.states[4].R.status === 'unattributed', JSON.stringify(gfDefault.states[4]));

  // 两人框重叠：手落在重叠区且离两人中心一样近 → 次近人 margin 不足 → 弃权
  const pA = { track_id: 0, bbox: [0, 0, 200, 400], kp: [[0, 0, 1]], scale: 100 };
  const pB = { track_id: 1, bbox: [120, 0, 320, 400], kp: [[0, 0, 1]], scale: 100 };
  const amb = gestureFrames([multiFrame(0, [
    { ...pA }, { ...pB },
  ], { hands: [handAt('Left', 'fist', 160)] })]);
  check('重叠区手：次近人 margin 不足 → 未归属', amb.stats.unattributed === 1
    && amb.states[0].L.status === 'unattributed', JSON.stringify(amb.stats));
  const nearA = gestureFrames([multiFrame(0, [
    { ...pA }, { ...pB },
  ], { hands: [handAt('Left', 'fist', 130)] })], { track: 0 });
  check('margin 足够 → 归给最近的人', nearA.stats.attributed === 1
    && nearA.states[0].L.status === 'decided', JSON.stringify(nearA.stats));

  // —— 旧单人数据回归：新 replay 必须与旧算法逐位一致；JSONL 往返指标不变 ——
  const samplePath = path.join(process.cwd(), 'eval-data', 'sample.frames.json');
  const labelsPath = path.join(process.cwd(), 'eval-data', 'sample.labels.json');
  const sampleFrames = await loadFrames(samplePath);
  const sampleLabels = JSON.parse(await readFile(labelsPath, 'utf8'));
  const legacyReplay = (frames) => {
    const se = new SignalEngine({});
    const ae = new ActionEngine({});
    const handState = (f) => {
      if (!Array.isArray(f.hands)) return null;
      const shape = (side) => f.hands.find((h) => h && h.handedness === side)?.shape ?? null;
      return { L: shape('Left'), R: shape('Right') };
    };
    return frames.map((f) => {
      const p = f.persons && f.persons[0];
      if (!p) return { ts: f.ts, empty: true, sig: null };
      const person = {
        track_id: p.track_id ?? 0, bbox: p.bbox, kp: p.kp,
        kp_world: Array.isArray(p.kp_world) && p.kp_world.length >= 33 ? p.kp_world : null,
        hands: handState(f), scale: p.scale, score: p.score, kp_format: p.kp_format,
      };
      const sig = se.update(person, f.ts);
      return { ts: f.ts, empty: false, sig, act: ae.update(sig, f.ts, person.hands) };
    });
  };
  const singleTl = replay(sampleFrames);
  const legacyTl = legacyReplay(sampleFrames);
  check('旧单人 sample 走旧路径（没有 tracks 挂载）', !(singleTl.tracks instanceof Map)
    && singleTl.length === sampleFrames.length, `len=${singleTl.length}`);
  const sigFingerprint = (r) => JSON.stringify({
    empty: r.empty,
    posture: r.act?.postureId ?? null,
    flags: r.act?.flags ?? null,
    reps: r.act?.reps ?? null,
    knee: r.sig?.knee_pick ?? null,
    upright: r.sig?.uprightness ?? null,
    elev: r.sig ? [r.sig.armPose.elev_L, r.sig.armPose.elev_R] : null,
  });
  check('旧单人 replay 与旧算法逐位一致',
    singleTl.map(sigFingerprint).join('|') === legacyTl.map(sigFingerprint).join('|'));

  const singleSum = summarize([evaluateClip(sampleFrames, sampleLabels, singleTl)]);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'evalmulti-'));
  try {
    const jsonl = path.join(tmpDir, 'sample.jsonl');
    const meta = {
      schema: 'frame.jsonl v0', model: 'full', delegate: 'GPU',
      export_mode: 'single', log_limit: 20000, frame_count: sampleFrames.length,
    };
    await writeFile(jsonl, [JSON.stringify(meta), ...sampleFrames.map((f) => JSON.stringify(f))].join('\n'), 'utf8');
    const loadedFrames = await loadFrames(jsonl);
    check('JSONL meta 透传 log_limit / export_mode',
      loadedFrames.meta?.log_limit === 20000 && loadedFrames.meta?.export_mode === 'single',
      JSON.stringify(loadedFrames.meta));
    const loadedSum = summarize([evaluateClip(loadedFrames, sampleLabels, replay(loadedFrames))]);
    check('旧单人 JSONL 指标逐位不变',
      JSON.stringify(loadedSum) === JSON.stringify(singleSum),
      `rows=${loadedSum.length}`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— [R13-3] 物体模型指纹 ------------------------------------------------
{
  const h = (ch) => ch.repeat(64);
  const loaded = [
    { meta: { objects: { backend: 'onnx', model: 'ppe_smoke.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'l1' } } },
    { meta: { objects: { backend: 'onnx', model: 'ppe_smoke.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'l1' } } },
  ];
  const info = objectsInfo(loaded);
  check('物体模型去重（同一套只报一次）', info.models.length === 1 && info.hashes.length === 1);
  check('报告头带 backend/model/尺寸/哈希', /onnx\/ppe_smoke\.onnx @320 sha256:aaaaaaaaaaaa labels:l1/.test(formatObject(info.models[0])),
    formatObject(info.models[0]));

  const two = objectsInfo([loaded[0], { meta: { objects: { backend: 'onnx', model: 'other.onnx', inputSize: 640, modelHash: h('b') } } }]);
  check('两套物体模型 → 警告', two.models.length === 2 && /不能跨模型合并/.test(two.warning || ''), two.warning || '');

  // 试点导出里同一套 ["panel","valve","gauge"] 出现两个 labelsHash（旧指纹算法）：
  // 有类别数组时按数组判同，不能仅凭 hash 断言「跨模型」。
  const legacySame = objectsInfo([
    { meta: { labels: ['panel', 'valve', 'gauge'], objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'old1' } } },
    { meta: { labels: ['panel', 'valve', 'gauge'], objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'old2' } } },
  ]);
  check('同一套类别 + 不同 labelsHash → 不误报跨模型',
    legacySame.models.length === 1 && !legacySame.warning,
    JSON.stringify(legacySame.models));
  const legacyDiff = objectsInfo([
    { meta: { labels: ['panel', 'valve', 'gauge'], objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'x' } } },
    { meta: { labels: ['panel', 'valve'], objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'y' } } },
  ]);
  check('类别数组不同 → 仍报跨模型', legacyDiff.models.length === 2 && /不能跨模型合并/.test(legacyDiff.warning || ''), legacyDiff.warning || '');
  const newLabels = objectsInfo([
    { meta: { objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'a', labels: ['panel', 'valve'] } } },
    { meta: { labels: ['panel', 'valve'], objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'b' } } },
  ]);
  check('新旧导出的类别写法等价', newLabels.models.length === 1, JSON.stringify(newLabels.models));
  // 试点那批导出的类别写在 params.perception.objects.labels 里（不是 meta 顶层）。
  const fromParams = objectsInfo([
    { meta: { params: { perception: { objects: { labels: ['panel', 'valve', 'gauge'] } } }, objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'p1' } } },
    { meta: { params: { perception: { objects: { labels: ['panel', 'valve', 'gauge'] } } }, objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('a'), labelsHash: 'p2' } } },
  ]);
  check('旧导出 params 里的类别也能判同',
    fromParams.models.length === 1 && !fromParams.warning, JSON.stringify(fromParams.models));
  check('报告头优先写类别名',
    /labels:panel\/valve\/gauge/.test(formatObject(legacySame.models[0])),
    formatObject(legacySame.models[0]));
  check('相同 modelHash → 不阻断 baseline', objectModelChange([h('a')], { objects: [{ modelHash: h('a') }] }) === null);
  const change = objectModelChange([h('b')], { objects: [{ modelHash: h('a') }] });
  check('不同 modelHash → 拒绝并提示 --allow-model-change', !!change && /--allow-model-change/.test(change.message),
    change?.message);
  check('旧报告没有 objects 段 → 不阻断', objectModelChange([h('b')], {}) === null);
  check('当前没有指纹 → 不阻断', objectModelChange([], { objects: [{ modelHash: h('a') }] }) === null);

  // meta 透传：JSONL 首行的 objects 必须进 frames.meta，否则评估器永远看不到指纹
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'evalobj-'));
  try {
    const file = path.join(tmp, 'obj.jsonl');
    const meta = {
      schema: 'frame.jsonl v0', frame_count: 0,
      objects: { backend: 'onnx', model: 'm.onnx', inputSize: 320, modelHash: h('c'), labelsHash: 'x' },
    };
    await writeFile(file, JSON.stringify(meta) + '\n', 'utf8');
    const fr = await loadFrames(file);
    check('meta 透传 objects（R13-3）', fr.meta?.objects?.modelHash === h('c'), JSON.stringify(fr.meta));
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }

  // —— operating 的离线回放：导出必须带帧尺寸 ——
  // ROI 是归一化坐标，回放时没有 frame_w/frame_h 就无法换算像素，operating 恒为 false。
  const opFrame = (dims = true) => ({
    ts: 1000, video_time: 1,
    persons: [{
      track_id: 0, bbox: [0, 0, 1, 1], kp: STAND, scale: 100, score: 0.9,
      ...(dims ? { frame_w: 500, frame_h: 500 } : {}),
    }],
  });
  const opParams = { signals: { arm: { operating: { roi: { x: 0.1, y: 0.3, w: 0.2, h: 0.2 } } } } };
  check('personsFromFrame 保留帧尺寸', personsFromFrame(opFrame())[0].frame_w === 500);
  const opTl = replay([opFrame()], opParams);
  check('有帧尺寸 → operating 可离线回放', opTl[0].sig.arm.operating_any === true,
    `any=${opTl[0].sig.arm.operating_any}`);
  const noDimTl = replay([opFrame(false)], opParams);
  check('缺帧尺寸 → 不猜（operating=false）', noDimTl[0].sig.arm.operating_any === false);

  // 多边形 ROI 与旧矩形走同一套离线回放；rois 非空时旧 roi 不参与。
  const polyParams = {
    signals: { arm: { operating: {
      rois: [{ id: 'panel', points: [[0.1, 0.3], [0.3, 0.3], [0.3, 0.5], [0.1, 0.5]] }],
    } } },
  };
  const polyTl = replay([opFrame()], polyParams);
  check('多边形 ROI 离线回放', polyTl[0].sig.arm.operating_any === true
    && polyTl[0].sig.arm.operating_roi_zone === 'panel');
  const polyNoDim = replay([opFrame(false)], polyParams);
  check('多边形 ROI 缺帧尺寸 → false', polyNoDim[0].sig.arm.operating_any === false);

  const headFrame = {
    ...opFrame(),
    persons: [{ ...opFrame().persons[0], kp_head: Array.from({ length: 9 }, () => [320, 220, 0.9]) }],
  };
  check('personsFromFrame 保留 kp_head',
    personsFromFrame(headFrame)[0].kp_head?.length === 9);

  // 离线回放也要把 frames[].objects 传给信号层，否则有设备检测框的 profile 在评估器里失效
  const eqFrame = {
    ...opFrame(),
    objects: [{ label: 'valve', score: 0.9, box: [50, 150, 150, 250] }],
  };
  const eqParams = {
    signals: { arm: { operating: {
      roi: null, equipmentLabels: ['valve'], equipmentMinScore: 0.3,
    } } },
  };
  const eqTl = replay([eqFrame], eqParams);
  check('离线回放把 objects 传给信号层', eqTl[0].sig.arm.operating_any === true,
    `any=${eqTl[0].sig.arm.operating_any}`);

  // requireGrip 的手部归属：单人路径也走页面同一个 assignHands（按手到腕点的距离绑人），
  // 不能拿整帧里离这个人很远的手当握持证据（旧版按 handedness 直接取，页面与离线会不一致）。
  const gripParams = {
    signals: { arm: { operating: {
      roi: null, equipmentLabels: ['valve'], equipmentMinScore: 0.3,
      equipmentMaxDist: 0.2, equipmentFallbackRoi: false, requireGrip: true,
    } } },
  };
  // 框只包住左腕 [80,200]；两肘在 y=150，离框 30px > 0.2×scale(100)，肘兜底不会命中
  const gripFrame = (hand) => ({
    ...opFrame(),
    objects: [{ label: 'valve', score: 0.9, box: [60, 180, 120, 220] }],
    ...(hand ? { hands: [hand] } : {}),
  });
  const handAt = (x, y) => ({ handedness: 'Left', shape: 'fist', score: 0.9, kp: [[x, y], [x + 6, y]] });
  const nearGrip = replay([gripFrame(handAt(80, 200))], gripParams);
  check('离线 grip：贴住腕点的握拳 → operating', nearGrip[0].sig.arm.operating_any === true,
    `gate=${nearGrip[0].sig.arm.operating_gate}`);
  const farGrip = replay([gripFrame(handAt(400, 100))], gripParams);
  check('离线 grip：远离腕点的手不归属给这个人（与页面 assignHands 一致）',
    farGrip[0].sig.arm.operating_any === false && farGrip[0].sig.arm.operating_grip_L === null,
    `gate=${farGrip[0].sig.arm.operating_gate} gripL=${farGrip[0].sig.arm.operating_grip_L}`);
}

// —— 30. 放油取样参数校验 ——
// profile 把 minKnee/maxKnee 写反、maxHandsClose 写成 0 时，drainCrouched/drainHandsClose
// 会对所有帧恒 false，动作静默失效；validateParams 必须在加载/评估器读取时直接抛错。
console.log('\n[30] 放油取样参数校验');
{
  const errOf = (over) => {
    try { validateParams(over); return ''; } catch (e) { return e.message; }
  };
  check('合法覆盖不报错',
    errOf({ signals: { arm: { drain: { minKnee: 40, maxKnee: 150 } } } }) === '');
  const inverted = errOf({ signals: { arm: { drain: { minKnee: 150, maxKnee: 100 } } } });
  check('minKnee > maxKnee 报错',
    inverted.includes('minKnee') && inverted.includes('maxKnee'), inverted);
  check('maxHandsClose=0 报错',
    errOf({ signals: { arm: { drain: { maxHandsClose: 0 } } } }).includes('maxHandsClose'));
  check('minElev=200 报错',
    errOf({ signals: { arm: { drain: { minElev: 200 } } } }).includes('minElev'));
  check('minKnee=-1 报错',
    errOf({ signals: { arm: { drain: { minKnee: -1 } } } }).includes('minKnee'));
  check('非数值覆盖报错',
    errOf({ signals: { arm: { drain: { maxHandsClose: '1.3' } } } }).includes('maxHandsClose'));
  check('drain 写成 null 报错',
    errOf({ signals: { arm: { drain: null } } }).includes('signals.arm.drain'));
  check('默认参数通过校验', !!validateParams({}).signals.arm.drain);
}

// —— 31. 2026-11-20 审核 P0 回归 ——
// 每条都对应 2026-11-20 审核里的一个 P0（审核报告已删除，回归用例保留在这里）：
// 先有可复现的失败路径，再锁住修复。
console.log('\n[31] 审核 P0 回归');
{
  // P0-1：多人导出 + 段不写 track（文档说 track 可选）曾抛 ReferenceError。
  const mkPerson = (track_id, dx) => {
    const kp = STAND.map(([x, y, v]) => [x + dx, y, v]);
    const xs = kp.map((p) => p[0]);
    const ys = kp.map((p) => p[1]);
    return {
      track_id, kp_format: 'mediapipe33', kp, scale: 127, score: 0.9,
      bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
    };
  };
  const mframes = Array.from({ length: 5 }, (_, i) => ({
    ts: i * 100, person_count: 2,
    persons: [mkPerson(0, 0), mkPerson(1, 400)], signals: null, actions: null,
  }));
  const mtl = replay(mframes);
  const evNoTrack = evaluateClip(mframes, {
    segments: [{ action: 'stand', startFrame: 0, endFrame: 4 }],
  }, mtl);
  check('多人 + 段不写 track → 取段起点主目标、不抛错',
    evNoTrack.segments.length === 1 && evNoTrack.segments[0].track === 0
    && !evNoTrack.segments[0].error, JSON.stringify(evNoTrack.segments[0]));

  // P0-3：拟合必须按段声明的 track 取信号，不能恒用主目标。
  const repRow = (knee) => ({
    ts: 0, empty: false,
    sig: { knee_pick: knee, elbow_pick: 90, uprightness: 1, leg_vertical: 1, armPose: {} },
    act: { postureId: 'sit', flags: {} },
  });
  const tlTracks = {
    tracks: new Map([[0, [repRow(100)]], [1, [repRow(170)]]]),
    primaryTrack: [0], uidToTrack: new Map(),
  };
  const fit = fitThresholds(
    [{ segments: [{ action: 'sit', track: 1, start: 0, end: 100 }] }],
    [tlTracks],
    [[{ ts: 0 }, { ts: 100 }]],
  );
  check('fit 按段的 track 取信号（不是主目标）', fit['sit/knee']?.p50 === 170,
    JSON.stringify(fit['sit/knee']));

  // P0-4：旧 baseline 没有 track 时按动作回退；一条都没匹配上要判失败。
  const gFallback = evaluateGates(
    [{ action: 'armRaised', track: 0, recall: 0.1, precision: 1 }],
    { baseline: { summary: [{ action: 'armRaised', recall: 1, precision: 1 }] }, maxDrop: 0.05 },
  );
  check('旧 baseline（无 track）→ 按动作回退并判退化',
    gFallback.passed === false && gFallback.violations.some((v) => v.kind === 'baseline'),
    JSON.stringify(gFallback.violations));
  const gUnmatched = evaluateGates(
    [{ action: 'armRaised', track: 0, recall: 1, precision: 1 }],
    { baseline: { summary: [{ action: 'other', recall: 1 }] } },
  );
  check('baseline 一条都没匹配 → 明确失败，不假绿',
    gUnmatched.passed === false
    && gUnmatched.violations.some((v) => v.kind === 'baseline_unmatched'),
    JSON.stringify(gUnmatched.violations));

  // P0-5：多次拿取的草稿段必须各自有自己的起点（曾全部回溯到素材开头）。
  const repFrames = Array.from({ length: 10 }, (_, i) => ({ ts: i * 100 }));
  const counts = [0, 0, 0, 1, 1, 1, 2, 2, 3, 3];
  const repTimeline = counts.map((n, i) => ({
    ts: i * 100, empty: false,
    act: {
      postureId: null, flags: {},
      reps: { grasp: n },
      repPhase: { grasp: 'reach' },   // 计数帧上相位已归零，永远是起步相位
    },
  }));
  const graspSegs = autoLabelClip(repFrames, repTimeline)
    .segments.filter((s) => s.action === 'grasp');
  check('多次拿取：3 段且起点递增（不再都从第一帧起算）',
    graspSegs.length === 3 && graspSegs[0].start < graspSegs[1].start
    && graspSegs[1].start < graspSegs[2].start, JSON.stringify(graspSegs));

  // P0-6：Windows 编辑器另存的「UTF-8 with BOM」JSONL 必须能读。
  const bomDir = await mkdtemp(path.join(os.tmpdir(), 'pose-bom-'));
  try {
    const bomFile = path.join(bomDir, 'bom.jsonl');
    await writeFile(bomFile, `﻿${JSON.stringify({ schema: 'frame.jsonl v0', frame_count: 1 })}\n`
      + `${JSON.stringify({ ts: 0, persons: [] })}\n`, 'utf8');
    const bomLoaded = await loadFrames(bomFile);
    check('BOM + 多行 JSONL 可读', bomLoaded.length === 1 && bomLoaded.meta?.frame_count === 1,
      `n=${bomLoaded.length}`);
  } finally {
    await rm(bomDir, { recursive: true, force: true }).catch(() => {});
  }

  // P0-8：operating 结构写错要在加载时报错，而不是运行期崩。
  const armErr = (arm) => {
    try { validateParams({ signals: { arm } }); return ''; } catch (e) { return e.message; }
  };
  const opNull = armErr({ operating: null });
  check('signals.arm.operating 写成 null → 加载即报错',
    /signals\.arm\.operating/.test(opNull), opNull || '未抛错');
  const labelsStr = armErr({ operating: { equipmentLabels: 'panel' } });
  check('equipmentLabels 写成字符串 → 加载即报错',
    /equipmentLabels/.test(labelsStr), labelsStr || '未抛错');
}

// —— 32. 输入矩阵与标注错误（2026-12-01 评估器审查） -----------------------
// 文档承诺：{frames} / 裸数组 / {records} / 单条帧；BOM、CRLF；读不出来必须报错，
// 不能当成 0 样本。标注起点晚于终点是标注错误，不能甩锅给模型。
console.log('\n[32] 输入矩阵与标注错误');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalin-'));
  try {
    const f0 = frame(0, STAND);
    const f1 = frame(100, STAND);
    const cases = [
      ['bare.json', JSON.stringify([f0, f1]), 2],
      ['records.json', JSON.stringify({ records: [f0, f1] }), 2],
      ['single.json', JSON.stringify(f0), 1],
      ['crlf.jsonl', `${JSON.stringify(f0)}\r\n${JSON.stringify(f1)}\r\n`, 2],
      ['bom.json', `﻿${JSON.stringify({ frames: [f0, f1] })}`, 2],
    ];
    for (const [name, body, want] of cases) {
      const p = path.join(dir, name);
      await writeFile(p, body, 'utf8');
      const got = await loadFrames(p);
      check(`输入格式：${name} → ${want} 帧`, got.length === want, `n=${got.length}`);
    }
    const bad = path.join(dir, 'bad.jsonl');
    await writeFile(bad, `${JSON.stringify(f0)}\n{"ts":`, 'utf8');
    let badErr = null;
    try { await loadFrames(bad); } catch (e) { badErr = e; }
    check('截断的 JSONL 明确报错（不当 0 样本）', !!badErr, badErr?.message || '未抛错');
    check('主评估器的坏 JSONL 报文件与行号',
      /bad\.jsonl/.test(badErr?.message || '') && /第 2 行/.test(badErr?.message || ''),
      badErr?.message || '未抛错');

    const empty = path.join(dir, 'empty.jsonl');
    await writeFile(empty, '', 'utf8');
    let emptyErr = null;
    try { await loadFrames(empty); } catch (e) { emptyErr = e; }
    check('空文件明确报错', /空文件/.test(emptyErr?.message || ''), emptyErr?.message || '未抛错');

    // 标注起点晚于终点：三种时间写法都要报错，而不是变成一段永远不命中的 FN。
    const frames = [frame(0, STAND), frame(100, STAND), frame(200, STAND)];
    const tl = replay(frames);
    for (const seg of [
      { action: 'stand', startSec: 0.2, endSec: 0.1 },
      { action: 'stand', start: 200, end: 100 },
      { action: 'stand', startFrame: 2, endFrame: 1 },
    ]) {
      let err = null;
      try { evaluateClip(frames, { segments: [seg] }, tl); } catch (e) { err = e; }
      check(`起点晚于终点报错：${JSON.stringify(seg)}`, /起点晚于终点/.test(err?.message || ''),
        err?.message || '未抛错');
    }

    // 越界不是「接近范围」：以前帧号/秒数会被夹到最后帧，正例记 FN、反例自动通过。
    for (const seg of [
      { action: 'stand', startFrame: 3, endFrame: 4 },
      { action: 'stand', startFrame: -1, endFrame: 1 },
      { action: 'stand', startSec: 1.0, endSec: 2.0 },
      { action: 'stand', start: -100, end: -50 },
    ]) {
      let err = null;
      try { evaluateClip(frames, { segments: [seg] }, tl); } catch (e) { err = e; }
      check(`越界时间标注报错：${JSON.stringify(seg)}`,
        /帧号越界|落在素材之外/.test(err?.message || ''), err?.message || '未抛错');
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 33. 空数据、空基线与手势门槛：不允许静默绿灯 --------------------------
console.log('\n[33] 空数据 / 空基线 / 手势门槛');
{
  const gEmpty = evaluateGates([{ action: 'stand', recall: 1, precision: 1 }], {
    baseline: { summary: [] },
  });
  check('空 baseline 判失败（不是没下降）', gEmpty.passed === false
    && gEmpty.violations.some((v) => v.kind === 'baseline_empty'),
    JSON.stringify(gEmpty.violations));

  const gNoMetrics = evaluateGates(
    [{ action: 'stand', recall: 0.5, precision: 0.5 }],
    { baseline: { summary: [{ action: 'stand' }] } },
  );
  check('baseline 行存在但指标全空 → 不绿灯',
    gNoMetrics.passed === false
      && gNoMetrics.violations.some((v) => v.kind === 'baseline_no_metrics'),
    JSON.stringify(gNoMetrics.violations));

  const gMissing = evaluateGates(
    [{ action: 'stand', recall: 1, precision: 1 }],
    { baseline: { summary: [
      { action: 'stand', recall: 1, precision: 1 },
      { action: 'sit', recall: 1, precision: 1 },
    ] } },
  );
  check('baseline 里整条消失的动作判失败',
    gMissing.passed === false
      && gMissing.violations.some((v) => v.kind === 'baseline_missing' && v.action === 'sit'),
    JSON.stringify(gMissing.violations));

  // side 是后加的维度：旧聚合 baseline 不能拿来比逐侧行（反之亦然）。
  const gSideFallback = evaluateGates(
    [{ action: 'armRaised', side: 'L', recall: 0.8, precision: 1 }],
    { baseline: { summary: [{ action: 'armRaised', recall: 0.9, precision: 1 }] } },
  );
  check('逐侧行不回退旧聚合 baseline',
    gSideFallback.passed === false
      && gSideFallback.violations.some((v) => v.kind === 'baseline_unmatched'),
    JSON.stringify(gSideFallback.violations));

  const fakeGesture = {
    shapes: [{ shape: 'fist', recall: null, precision: 0.5, abstainRate: null }],
    segments: 0,
  };
  const gNoPos = evaluateGates([], { gestureRows: fakeGesture, minGestureRecall: 0.8 });
  check('只有 none 段手势误报、没有手势段 → 门槛报缺少数据', gNoPos.passed === false
    && gNoPos.violations.some((v) => v.kind === 'missing'),
    JSON.stringify(gNoPos.violations));
  const gGestureNoRows = evaluateGates([], {
    gestureRows: { shapes: [], segments: 1 }, minGestureRecall: 0.8,
  });
  check('有手势段但没有可计算指标 → 文案指向 shape/hands',
    gGestureNoRows.violations.some((v) => /没有可计算的手势指标/.test(v.message || '')),
    JSON.stringify(gGestureNoRows.violations));
  const gHandsNoFrames = evaluateGates([], {
    handsOnly: { frames: 0, hands: 0 }, minHandsOnlyDecided: 0.5,
  });
  check('没有 hands_only 帧 → 文案说需要采集/打开开关',
    gHandsNoFrames.violations.some((v) => /需要带 hands_only 帧/.test(v.message || '')),
    JSON.stringify(gHandsNoFrames.violations));
  const gHandsNoHands = evaluateGates([], {
    handsOnly: { frames: 5, hands: 0 }, minHandsOnlyDecided: 0.5,
  });
  check('有 hands_only 帧但 0 只手 → 文案指向模型/素材',
    gHandsNoHands.violations.some((v) => /没有检出任何手/.test(v.message || '')),
    JSON.stringify(gHandsNoHands.violations));
  const gPos = evaluateGates([], {
    gestureRows: { shapes: [{ shape: 'fist', recall: 0.9, precision: 1, abstainRate: 0.1 }], segments: 2 },
    minGestureRecall: 0.8,
  });
  check('有手势段且达标 → 门槛通过', gPos.passed === true, JSON.stringify(gPos.violations));

  const { execFileSync } = await import('node:child_process');
  const cli = path.join(process.cwd(), 'web/test/evaluate.mjs');
  const run = (...argv) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, ...argv],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), err: '' };
    } catch (e) {
      return { code: e.status, out: e.stdout || '', err: e.stderr || '' };
    }
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalempty-'));
  try {
    const labels = path.join(dir, 'e.labels.json');
    await writeFile(labels, JSON.stringify({
      name: 'e', segments: [{ action: 'stand', start: 0, end: 100 }],
    }), 'utf8');
    // 空导出（有 labels、0 帧）：必须报数据错误，而不是每段 FN。
    const zeroFrames = path.join(dir, 'e.frames.json');
    await writeFile(zeroFrames, JSON.stringify({ frames: [] }), 'utf8');
    const r0 = run('--dir', dir, '--json');
    check('有 labels 但 0 帧 → 报错（不当漏判）', r0.code === 1 && /0 帧/.test(r0.err),
      `code=${r0.code} err=${r0.err.split('\n')[0]}`);

    // 只有 head 辅助段：主评估器没有可评分的动作段，门槛不能空跑成绿。
    await writeFile(path.join(dir, 'h.frames.json'), JSON.stringify({ frames: [frame(0, STAND)] }), 'utf8');
    await writeFile(path.join(dir, 'h.labels.json'), JSON.stringify({
      name: 'h', segments: [{ action: 'head', start: 0, end: 100, yaw: 'front' }],
    }), 'utf8');
    // 先移除 0 帧的文件，避免上一个用例的错误抢先命中。
    await rm(zeroFrames, { force: true }).catch(() => {});
    await rm(labels, { force: true }).catch(() => {});
    const r1 = run('--dir', dir, '--min-recall', '0.9', '--json');
    check('只有 head 段 → 没有可评估动作段，门槛报错', r1.code === 1 && /没有可评估的标注段/.test(r1.err),
      `code=${r1.code} err=${r1.err.split('\n')[0]}`);

    // 一份 labels 都没有：同样不是「0 段素材评估通过」。
    const bare = await mkdtemp(path.join(os.tmpdir(), 'evalbare-'));
    try {
      await writeFile(path.join(bare, 'x.frames.json'), JSON.stringify({ frames: [frame(0, STAND)] }), 'utf8');
      const r2 = run('--dir', bare, '--json');
      check('只有帧没有 labels → 报错（不当 0 样本）', r2.code === 1 && /没有可评估的标注段/.test(r2.err),
        `code=${r2.code} err=${r2.err.split('\n')[0]}`);
    } finally {
      await rm(bare, { recursive: true, force: true }).catch(() => {});
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 34. CLI 参数组合：错误路径必须退出码 1 --------------------------------
console.log('\n[34] CLI 参数组合与退出码');
{
  const { execFileSync } = await import('node:child_process');
  const cli = path.join(process.cwd(), 'web/test/evaluate.mjs');
  const run = (...argv) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, ...argv],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), err: '' };
    } catch (e) {
      return { code: e.status, out: e.stdout || '', err: e.stderr || '' };
    }
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalcli-'));
  try {
    const frames = path.join(dir, 'a.jsonl');
    await writeFile(frames, `${JSON.stringify(frame(0, STAND))}\n`, 'utf8');
    const cases = [
      [['--nope'], /未知参数/],
      [['--input', path.join(dir, 'missing.jsonl'), '--labels', path.join(dir, 'missing.labels.json')], /ENOENT|no such file/],
      [['--dir', dir, '--input', frames], /只能二选一/],
      [['--dir', dir, '--labels', path.join(dir, 'x.labels.json')], /--labels 只能与 --input/],
      [['--autolabel', '--timeline', '--input', frames], /只能二选一/],
      [['--autolabel', '--out', path.join(dir, 'o.json')], /需要 --input|用法/],
      [['--timeline'], /需要 --input|用法/],
      [['--out', path.join(dir, 'o.json'), '--dir', dir], /--out 只用于 --autolabel/],
      [['--sweep-actions', 'stand', '--dir', dir], /需要配合 --sweep/],
      [['--fit-out', path.join(dir, 'fit.json'), '--dir', dir], /需要配合 --fit/],
      [['--max-loso-drop', '0.1', '--dir', dir], /需要配合 --loso/],
      [['--resample', '5', '--timeline', '--input', frames], /不能与 --timeline/],
      [['--dir', dir, '--compare', 'a.json'], /需要两个 profile/],
      [['--compare', 'a.json', 'b.json', '--baseline', 'c.json', '--dir', dir], /不支持：--baseline/],
      [['--dir', dir, '--min-recall', '1.5'], /必须在 0~1 之间/],
      [['--dir', dir, '--max-drop', '-1'], /必须在 0~1 之间/],
      [['--dir', dir, '--resample', '0'], /正数/],
      [['--dir', dir, '--min-recall', 'abc'], /需要数值/],
      [['--dir', dir, '--profile'], /--profile 需要一个值/],
      [['--dir', dir, '--report'], /--report 需要一个值/],
      [['--dir', dir, '--baseline'], /--baseline 需要一个值/],
      [['--dir', dir, '--sweep'], /--sweep 需要一个值/],
      [['--dir', dir, '--fit-out'], /--fit-out 需要一个值/],
      [['--input', frames, '--timeline', '--every', '1.5'], /--every 必须是正整数/],
      [['--input', frames, '--timeline', '--every', '0'], /--every 必须是正整数/],
    ];
    for (const [argv, re] of cases) {
      const r = run(...argv);
      // 纯参数错误可能走 USAGE 分支（stdout），也可能抛错（stderr）；两者都算明确失败。
      const msg = r.err || r.out || '';
      check(`退出码 1：${argv.join(' ')}`, r.code === 1 && re.test(msg),
        `code=${r.code} msg=${(msg.split('\n')[0] || '').slice(0, 100)}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 35. 汇总不变量：TP+FN、FP 归因、Wilson 与 n --------------------------
console.log('\n[35] 汇总不变量');
{
  const frames = Array.from({ length: 10 }, (_, i) => frame(i * 100, STAND));
  const tl = replay(frames);
  const labels = {
    name: 'inv',
    segments: [
      { action: 'stand', start: 0, end: 400 },        // 通过的 stand 正例（Hold 到 400ms 才成立）
      { action: 'stand', start: 500, end: 600 },      // 通过的 stand 正例
      { action: 'sit', start: 700, end: 900 },        // 漏判的 sit 正例
      { action: '!armRaised', start: 0, end: 900 },   // 通过的手臂反例
      { action: '!stand', start: 600, end: 650 },     // 失败：stand 是 FP
      { action: 'none', start: 500, end: 550 },       // 失败：stand 是 FP
    ],
  };
  const clip = evaluateClip(frames, labels, tl);
  const rows = summarize([clip]);
  const by = new Map(rows.map((r) => [r.action, r]));
  const posCount = (a) => labels.segments.filter((s) => s.action === a).length;
  let invariantOk = true;
  const problems = [];
  for (const [action, row] of by) {
    if (posCount(action) && row.tp + row.fn !== posCount(action)) {
      invariantOk = false;
      problems.push(`${action} tp+fn=${row.tp + row.fn} != ${posCount(action)}`);
    }
    if (row.nRecall !== row.tp + row.fn) { invariantOk = false; problems.push(`${action} nRecall`); }
    if (row.nPrecision !== row.tp + row.fp) { invariantOk = false; problems.push(`${action} nPrecision`); }
    if (row.recall !== null && Math.abs(row.recall * row.nRecall - row.tp) > 0.01) {
      invariantOk = false;
      problems.push(`${action} recall*n != tp`);
    }
    for (const [metric, ci] of [['recall', row.recallCI], ['precision', row.precisionCI]]) {
      if (ci && row[metric] !== null && (ci[0] > row[metric] || ci[1] < row[metric])) {
        invariantOk = false;
        problems.push(`${action} ${metric} 不在 Wilson 区间内`);
      }
    }
  }
  check('TP+FN = 正例段数；n 与 Wilson 区间一致', invariantOk, problems.join('; '));
  const stand = by.get('stand');
  check('stand：2 个正例通过 + 2 个反例 FP', stand.tp === 2 && stand.fn === 0 && stand.fp === 2,
    JSON.stringify(stand));
  const sit = by.get('sit');
  check('sit：漏判进 FN，不产生 FP', sit.tp === 0 && sit.fn === 1 && sit.fp === 0,
    JSON.stringify(sit));
  // 失败反例的 FP 总数 = 各反例段归因条数之和（本夹具：!stand 1 条 + none 1 条）
  const failedNeg = clip.segments.filter((s) => !s.expect && !s.pass);
  const expectedFp = failedNeg.reduce((n, s) => {
    const attributions = s.fail?.falseAlarms?.length || 0;
    const reps = Object.values(s.repFalseAlarms || {}).filter((v) => v > 0).length;
    const negRep = s.type === 'rep' ? Math.max(0, s.got > 0 ? 1 : 0) : 0;
    return n + attributions + reps + negRep;
  }, 0);
  const actualFp = rows.reduce((n, r) => n + r.fp, 0);
  check('FP 总数 = 失败反例的归因条数之和', actualFp === expectedFp,
    `fp=${actualFp} expected=${expectedFp} failedNeg=${JSON.stringify(failedNeg.map((s) => s.action))}`);
  const conf = postureConfusion(tl, labels, frames);
  const sum = conf.matrix.flat().reduce((a, b) => a + b, 0);
  check('混淆矩阵总帧数 = 计入的标注帧', sum === conf.frames,
    `sum=${sum} frames=${conf.frames}`);
}

// —— 36. frame-io 共享读取：坏文件必须响 ----------------------------------
console.log('\n[36] frame-io 读取');
{
  const dir = await mkdtemp(path.join(os.tmpdir(), 'evalio-'));
  try {
    const good = path.join(dir, 'good.jsonl');
    await writeFile(good, `${JSON.stringify({ ts: 0 })}\r\n${JSON.stringify({ ts: 1 })}\r\n`, 'utf8');
    check('JSONL + CRLF 可读', (await loadFramesIo(good)).length === 2);
    const arr = path.join(dir, 'arr.json');
    await writeFile(arr, JSON.stringify({ frames: [{ ts: 0 }, { ts: 1 }] }, null, 2), 'utf8');
    check('格式化（多行）{frames} 可读', (await loadFramesIo(arr)).length === 2);
    const empty = path.join(dir, 'empty.jsonl');
    await writeFile(empty, '   \n', 'utf8');
    let e1 = null;
    try { await loadFramesIo(empty); } catch (e) { e1 = e; }
    check('空文件报错', /空文件/.test(e1?.message || ''), e1?.message || '未抛错');
    const bad = path.join(dir, 'bad.jsonl');
    await writeFile(bad, `${JSON.stringify({ ts: 0 })}\n{"ts":`, 'utf8');
    let e2 = null;
    try { await loadFramesIo(bad); } catch (e) { e2 = e; }
    check('坏行报错并带行号', /第 2 行/.test(e2?.message || ''), e2?.message || '未抛错');
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 37. 快照回归：拆分 evaluate.mjs 前先锁住整份结果 ----------------------
// 目的不是再测一遍单点语义，而是给「把 3345 行拆成 input/replay/metrics/report」一个
// 行为基线：搬代码前后 summary / 混淆矩阵 / 共现 / 手势 / 时延抖动必须逐字节一致。
// 默认阈值或规则**有意**改变时，更新下面的 SNAPSHOT，并在提交信息里说明原因。
console.log('\n[37] 快照回归');
{
  const RAISED_SNAP = STAND.map((p) => [...p]);
  RAISED_SNAP[5] = [80, 60, 1];
  RAISED_SNAP[6] = [120, 60, 1];
  const fist = { handedness: 'Right', shape: 'fist', score: 0.9, orient: { facing: 'front' }, bbox: [110, 50, 130, 90] };
  const frames = [];
  for (let i = 0; i < 60; i++) {
    const raised = i >= 20 && i < 40;
    const f = frame(i * 100, raised ? RAISED_SNAP : STAND);
    if (raised) f.hands = [fist];
    frames.push(f);
  }
  const labels = {
    name: 'snap', camera: 'front', subject: 'S',
    segments: [
      { action: 'stand', startFrame: 0, endFrame: 19 },
      { action: 'armRaised', startFrame: 24, endFrame: 39 },
      { action: '!sit', startFrame: 40, endFrame: 59 },
      { action: 'none', startFrame: 0, endFrame: 9 },
      { action: 'gesture', hand: 'R', shape: 'fist', startFrame: 20, endFrame: 39 },
      { action: '!gesture', hand: 'R', shape: 'open', startFrame: 20, endFrame: 39 },
    ],
  };
  const tl = replay(frames);
  const clip = evaluateClip(frames, labels, tl);
  const snap = {
    summary: summarize([clip]),
    postures: postureConfusion(tl, labels, frames).matrix,
    arms: armCooccurrence(tl).matrix,
    gestures: gestureSummary([clip]),
    temporal: temporalStats([clip]),
  };
  const SNAPSHOT = `{"summary":[{"action":"armRaised","tp":1,"fn":0,"fp":0,"nRecall":1,"nPrecision":1,"recall":1,"recallCI":[0.207,1],"precision":1,"precisionCI":[0.207,1],"countErr":null},{"action":"stand","tp":1,"fn":0,"fp":1,"nRecall":1,"nPrecision":2,"recall":1,"recallCI":[0.207,1],"precision":0.5,"precisionCI":[0.095,0.905],"countErr":null}],"postures":[[10,0,0,0,0,0,0],[0,0,0,0,0,0,0],[0,0,0,0,0,0,0],[0,0,0,0,0,0,0],[0,0,0,0,0,0,0],[0,0,0,0,0,0,0],[0,0,0,0,0,0,0]],"arms":[[0,0,0,0,0,0,0,0,0,0],[0,15,0,0,10,0,10,0,10,10],[0,0,0,0,0,0,0,0,0,0],[0,0,0,0,0,0,0,0,0,0],[0,10,0,0,17,0,17,0,16,16],[0,0,0,0,0,0,0,0,0,0],[0,10,0,0,17,0,17,0,16,16],[0,0,0,0,0,0,0,0,0,0],[0,10,0,0,16,0,16,0,16,16],[0,10,0,0,16,0,16,0,16,16]],"gestures":{"shapes":[{"shape":"fist","decidedPos":20,"hits":20,"fp":0,"unknown":0,"edge":0,"unattributed":0,"noHand":0,"recall":1,"precision":1,"abstain":0,"abstainRate":0},{"shape":"open","decidedPos":0,"hits":0,"fp":0,"unknown":0,"edge":0,"unattributed":0,"noHand":0,"recall":null,"precision":null,"abstain":0,"abstainRate":0}],"attribution":{"hands":20,"attributed":20,"unattributed":0,"multiPersonFrames":0,"noPersonFrames":0,"handsOnlyHands":0,"rate":1},"segments":2},"temporal":{"minutes":0.098,"flicker":[{"action":"armRaised","runs":1,"perMinute":10.17},{"action":"bothHandsUp","runs":1,"perMinute":10.17},{"action":"carrying","runs":1,"perMinute":10.17},{"action":"handAtHead","runs":1,"perMinute":10.17},{"action":"oilSample","runs":1,"perMinute":10.17},{"action":"stand","runs":1,"perMinute":10.17}],"latency":[{"action":"armRaised","n":1,"medianMs":0,"p95Ms":0,"maxMs":0},{"action":"stand","n":1,"medianMs":400,"p95Ms":400,"maxMs":400}]}}`;
  const actual = JSON.stringify(snap);
  check('整份结果与快照一致（summary/混淆/共现/手势/时延）', actual === SNAPSHOT,
    actual === SNAPSHOT ? '' : `实际：${actual.slice(0, 300)}…`);
}

// —— 32. 场景 / 弃权 / hands-only / 条件分桶（2026-11-27 评估器补全） ——
// 评估器从「按动作」扩到「按场景」：背身、遮挡、只有手、信息不足时是否正确弃权。
// 这里验证口径本身（哪些算硬判、哪些算弃权、分母怎么取），不验证实拍精度。
console.log('\n[33] 场景 / 弃权 / hands-only / 条件分桶');
{
  const standRecs = (n = 60) => Array.from({ length: n }, (_, i) => frame(i * 100, STAND));

  // —— 场景标签：素材级 ∪ 段级，归一化 ——
  check('场景标签归一化：空格/连字符 → 下划线、小写',
    normalizeScene([' Upper-Body ', 'lost kp']).join(',') === 'upper_body,lost_kp',
    JSON.stringify(normalizeScene([' Upper-Body ', 'lost kp'])));
  check('场景标签归一化：一个 tag 里的多个分隔符都替换',
    normalizeScene(['upper body occluded', 'lost-kp and back']).join(',')
      === 'upper_body_occluded,lost_kp_and_back',
    JSON.stringify(normalizeScene(['upper body occluded', 'lost-kp and back'])));
  check('段级场景 = 素材级 ∪ 段级（去重保序）',
    mergeSceneLabels(['back'], ['occluded', 'back']).join(',') === 'back,occluded',
    JSON.stringify(mergeSceneLabels(['back'], ['occluded', 'back'])));

  const sceneRecs = standRecs();
  const sceneEv = evaluateClip(sceneRecs, {
    scene: ['back', 'occluded'],
    segments: [{ action: 'stand', start: 1500, end: 5500, scene: ['upper-body'] }],
  }, replay(sceneRecs));
  check('evaluateClip 段上带并集场景',
    sceneEv.scene.join(',') === 'back,occluded'
    && sceneEv.segments[0].scene.join(',') === 'back,occluded,upper_body',
    JSON.stringify(sceneEv.segments[0].scene));

  // head / ppe 辅助段会被主评估器跳过；scene 不能按原始 segments 下标回取，
  // 否则辅助段之后的每一段都拿到前一/错误段的 scene（分组数字会整片错位）。
  const auxSceneEv = evaluateClip(sceneRecs, {
    segments: [
      { action: 'head', start: 0, end: 100, yaw: 'front' },
      { action: 'stand', start: 1500, end: 5500, scene: ['back'] },
    ],
  }, replay(sceneRecs));
  check('辅助段混排后 scene 不错位',
    auxSceneEv.segments.length === 1 && auxSceneEv.segments[0].action === 'stand'
      && auxSceneEv.segments[0].scene.join(',') === 'back',
    JSON.stringify(auxSceneEv.segments.map((s) => ({ action: s.action, scene: s.scene }))));

  const multiScene = summarizeByScene([{
    segments: [
      { action: 'stand', type: 'state', pass: true, got: true, expect: true, scene: ['back', 'occluded'] },
      { action: 'stand', type: 'state', pass: true, got: true, expect: true, scene: [] },
    ],
  }]);
  check('按场景汇总：每个标签一行、未标记入 (未标注)',
    multiScene.rows.map((r) => `${r.scene}:${r.segments}`).join('|') === 'back:1|occluded:1|(未标注):1'
    && multiScene.unlabeled === 1,
    JSON.stringify(multiScene.rows.map((r) => [r.scene, r.segments])));
  // 一个段可属于多个场景：各场景段数相加 > 总段数，报告里的 n 不可相加。
  check('场景桶不互斥：段数相加大于总段数',
    multiScene.rows.reduce((n, r) => n + r.segments, 0) > 2,
    String(multiScene.rows.reduce((n, r) => n + r.segments, 0)));

  // —— abstain：信息不足时不许硬判，upper_* 允许 ——
  const aRecs = standRecs();
  const aStand = evaluateClip(aRecs, {
    segments: [{ action: 'abstain', start: 1500, end: 5500 }],
  }, replay(aRecs));
  check('站姿标 abstain → 失败（硬判 stand）',
    aStand.segments[0].pass === false
    && aStand.segments[0].asserted.postures.join(',') === 'stand'
    && aStand.segments[0].asserted.wrongFrames === aStand.segments[0].frames,
    JSON.stringify(aStand.segments[0].asserted));
  check('abstain 段不产生动作行（不污染 recall/precision）',
    summarize([aStand]).length === 0, JSON.stringify(summarize([aStand])));

  // 上半身构图：膝/踝不可见 → upper_upright（上半身推断），弃权段必须允许。
  const upperKp = STAND.map((p, i) => (i >= 9 ? [p[0], p[1], 0] : p));
  const upperRecs = standRecs().map((f) => ({ ...f, persons: [{ ...f.persons[0], kp: upperKp }] }));
  const upperTl = replay(upperRecs);
  const aUpper = evaluateClip(upperRecs, {
    segments: [{ action: 'abstain', start: 0, end: 5900 }],
  }, upperTl);
  check('上半身构图（upper_upright）标 abstain → 通过',
    upperTl[upperTl.length - 1].act.postureId === 'upper_upright'
    && aUpper.segments[0].pass === true,
    `posture=${upperTl[upperTl.length - 1].act.postureId}`);

  const raisedRecs = Array.from({ length: 20 }, (_, i) => frame(i * 100, RAISED));
  const aRaised = evaluateClip(raisedRecs, {
    segments: [{ action: 'abstain', start: 500, end: 1500 }],
  }, replay(raisedRecs));
  check('举手帧标 abstain → 失败，误断言含 armRaised',
    aRaised.segments[0].pass === false
    && aRaised.segments[0].asserted.flags.includes('armRaised'),
    JSON.stringify(aRaised.segments[0].asserted.flags));

  const aSummary = abstainSummary([aStand]);
  check('abstainSummary：按段通过率 + 按帧误断言率',
    aSummary.segments === 1 && aSummary.failed === 1
    && aSummary.wrongPosture.stand === 1 && aSummary.wrongFrameRate === 1,
    JSON.stringify(aSummary));

  // 计数增量也是硬判：段失败时 wrongFrames 不能还是 0，报告要能指出是哪个计数动作。
  const repTline = [
    { ts: 0, empty: true, act: null, sig: null },
    { ts: 100, empty: false, act: { postureId: null, flags: {}, reps: { grasp: 1 } },
      sig: { uprightness: 0.5, knee_pick: 160 } },
  ];
  const repClip = evaluateClip([{ ts: 0 }, { ts: 100 }], {
    name: 'rep', segments: [{ action: 'abstain', start: 0, end: 100 }],
  }, repTline);
  const repSummary = abstainSummary([repClip]);
  check('abstain 因计数失败：wrongFrames 与 wrongReps 都有证据',
    repClip.segments[0].pass === false
      && repClip.segments[0].asserted.wrongFrames === 1
      && repSummary.wrongReps.grasp === 1,
    JSON.stringify({ asserted: repClip.segments[0].asserted, summary: repSummary }));

  const minReport = (clips, extra = {}) => ({
    mode: 'single', clips, summary: summarize(clips),
    totalFrames: clips.reduce((n, c) => n + c.frames, 0),
    gates: null, temporal: null, gestures: null, scenes: null, abstain: null,
    handsOnly: null, conditions: null, confusion: null, groups: null,
    sweep: null, fitProfile: null, loso: null, resample: null, fit: null,
    ...extra,
  });
  const repMd = toMarkdown(minReport([repClip], { abstain: repSummary }));
  check('abstain 计数失败在报告里有来源',
    repMd.includes('应弃权，实测硬判：grasp×1') && repMd.includes('误断言计数：grasp×1'),
    repMd.slice(repMd.indexOf('逐段明细')));

  // unknown 段不一定是动作名写错：side 写在不支持的动作上要显示真正的 error。
  const sideClip = evaluateClip([{ ts: 0 }, { ts: 100 }], {
    name: 'side', segments: [{ action: 'sit', side: 'L', start: 0, end: 100 }],
  }, replay([{ ts: 0 }, { ts: 100 }]));
  const sideMd = toMarkdown(minReport([sideClip]));
  check('逐段明细显示 side/track 的真实错误',
    sideMd.includes('动作 sit 没有逐侧输出'), sideMd.slice(sideMd.indexOf('逐段明细')));

  const gateAbstainMissing = evaluateGates([], { minAbstainPass: 0.9 });
  check('abstain 门槛无 abstain 数据 → missing，不假绿',
    gateAbstainMissing.passed === false
    && gateAbstainMissing.violations.some((v) => v.kind === 'missing' && v.action === '(abstain)'),
    JSON.stringify(gateAbstainMissing.violations));
  const gateWrong = evaluateGates([], { abstain: aSummary, maxWrongAssert: 0.2 });
  check('abstain 误断言率超限 → 违规 action=(abstain)',
    gateWrong.passed === false
    && gateWrong.violations.some((v) => v.action === '(abstain)' && v.metric === 'wrongAssert' && v.kind === 'max'),
    JSON.stringify(gateWrong.violations));

  // 断言口径本身：upper_* 允许；确定姿态/手臂/计数禁止。
  const fakeTline = Array.from({ length: 4 }, (_, i) => ({
    ts: i * 100, empty: false,
    act: { postureId: i < 2 ? 'upper_lean' : null, flags: {}, reps: {} },
  }));
  const upperOnly = assertionsInRange(fakeTline, [0, 300]);
  check('assertionsInRange：upper_lean 不算硬判',
    upperOnly.wrong === false && upperOnly.postures.length === 0,
    JSON.stringify(upperOnly));

  // —— hands-only：没有人体，只评手与手势 ——
  const hoRecs = Array.from({ length: 5 }, (_, i) => ({
    ts: i * 100, person_count: 0, persons: [], hands_only: true,
    hands: [{ handedness: 'Left', shape: 'open', score: 0.9 }],
    signals: null, actions: null,
  }));
  const hoTl = replay(hoRecs);
  const hoPos = evaluateClip(hoRecs, {
    segments: [{ action: 'gesture', hand: 'L', shape: 'open', start: 0, end: 400 }],
  }, hoTl);
  check('hands-only 手势正例 → 通过，decided=5',
    hoPos.segments[0].pass === true && hoPos.segments[0].stats.decided === 5,
    JSON.stringify(hoPos.segments[0].stats));
  check('handsOnlyStats：5 帧 5 手全部 decided',
    hoPos.handsOnly.frames === 5 && hoPos.handsOnly.hands === 5
    && hoPos.handsOnly.withHands === 5 && hoPos.handsOnly.decided === 5,
    JSON.stringify(hoPos.handsOnly));
  check('handsOnlySummary.decidedRate = 1',
    handsOnlySummary([hoPos]).decidedRate === 1,
    JSON.stringify(handsOnlySummary([hoPos])));
  const hoSummary = gestureSummary([hoPos]);
  check('归属率分母剔除 hands-only 手 → rate 为 null（不是 0%）',
    hoSummary.attribution.rate === null && hoSummary.attribution.handsOnlyHands === 5,
    JSON.stringify(hoSummary.attribution));
  check('hands-only 正例 recall/precision = 1',
    hoSummary.shapes[0]?.recall === 1 && hoSummary.shapes[0]?.precision === 1,
    JSON.stringify(hoSummary.shapes));

  const hoNeg = evaluateClip(hoRecs, {
    segments: [{ action: 'gesture', hand: 'L', shape: 'open', expect: false, start: 0, end: 400 }],
  }, hoTl);
  const hoNegSummary = gestureSummary([hoNeg]);
  check('hands-only 反例 → FP（同一帧判出 open）',
    hoNeg.segments[0].pass === false && hoNeg.segments[0].stats.active === 5
    && hoNegSummary.shapes[0]?.fp === 5 && hoNegSummary.shapes[0]?.precision === 0,
    JSON.stringify(hoNegSummary.shapes));

  const hoNone = evaluateClip(hoRecs, {
    segments: [{ action: 'none', start: 0, end: 400 }],
  }, hoTl);
  check('hands-only 帧纳入 none 段的手势误报',
    hoNone.segments[0].pass === true && hoNone.segments[0].gestureFalseAlarms?.open === 5,
    JSON.stringify(hoNone.segments[0].gestureFalseAlarms));

  check('hands-only 门槛无数据 → missing',
    evaluateGates([], { minHandsOnlyDecided: 0.5 }).violations
      .some((v) => v.kind === 'missing' && v.action === '(hands_only)'));
  check('hands-only decided 率低于门槛 → 违规',
    evaluateGates([], { handsOnly: { hands: 5, decidedRate: 0.4 }, minHandsOnlyDecided: 0.8 })
      .violations.some((v) => v.action === '(hands_only)' && v.kind === 'min'));

  // —— 条件分桶：按可观测信号分组，不靠人工标「丢点」 ——
  // 肩线够宽时才会走 2D 正/背判定：左肩（推理输入不镜像时）在画面左侧 = 背对。
  const backKp = STAND.map((p) => [...p]);
  backKp[1] = [70, 100, 1]; backKp[2] = [130, 100, 1];
  const backRecs = Array.from({ length: 60 }, (_, i) => frame(i * 100, backKp));
  const backTl = replay(backRecs);
  const backEv = evaluateClip(backRecs, {
    segments: [{ action: 'stand', start: 1500, end: 5500 }],
  }, backTl);
  check('条件桶：肩线顺序 → facing:back',
    backEv.segments[0].conditions.includes('facing:back'),
    JSON.stringify(backEv.segments[0].conditions));

  const wristKp = STAND.map((p, i) => (i === 5 || i === 6 ? [p[0], p[1], 0] : p));
  const wristRecs = standRecs().map((f) => ({ ...f, persons: [{ ...f.persons[0], kp: wristKp }] }));
  const wristTl = replay(wristRecs);
  check('条件桶：两侧腕点不可见 → wrist:missing',
    conditionTags(wristTl, [1500, 5500], {}).includes('wrist:missing'),
    JSON.stringify(conditionTags(wristTl, [1500, 5500], {})));
  const wideRecs = standRecs().map((f) => ({
    ...f, persons: [{ ...f.persons[0], bbox: [0, 0, 400, 100] }],
  }));
  const wideTl = replay(wideRecs);
  check('条件桶：宽框（高/宽 < minAspect）→ bbox:wide',
    conditionTags(wideTl, [1500, 5500], {}).includes('bbox:wide'),
    JSON.stringify(conditionTags(wideTl, [1500, 5500], {})));
  // 阈值必须来自 profile 参数，而不是写死 0.9：方框默认不宽、minAspect 调到 1.5 才算宽。
  const squareRecs = standRecs().map((f) => ({
    ...f, persons: [{ ...f.persons[0], bbox: [0, 0, 100, 100] }],
  }));
  const squareTl = replay(squareRecs);
  check('条件桶：minAspect 来自参数（默认 0.9 不宽、1.5 为宽）',
    !conditionTags(squareTl, [1500, 5500], {}).includes('bbox:wide')
      && conditionTags(squareTl, [1500, 5500], { signals: { upperBody: { minAspect: 1.5 } } })
        .includes('bbox:wide'),
    JSON.stringify([
      conditionTags(squareTl, [1500, 5500], {}),
      conditionTags(squareTl, [1500, 5500], { signals: { upperBody: { minAspect: 1.5 } } }),
    ]));

  const condSummary = conditionSummary([backEv]);
  check('按条件汇总：命中的条件各一行',
    condSummary.rows.length === 1 && condSummary.rows[0].condition === 'facing:back'
    && condSummary.rows[0].segments === 1 && condSummary.noCondition === 0,
    JSON.stringify(condSummary.rows.map((r) => [r.condition, r.segments])));

  // 人工 scene 朝向优先于模型朝向：模型把背身判成 front 时，条件不能跟着错。
  check('sceneFacingOf：back/front 优先，side 兜底',
    sceneFacingOf(['occluded', 'back', 'side']) === 'back'
    && sceneFacingOf(['left']) === 'left'
    && sceneFacingOf([]) === null);
  const sigFrontTl = replay(standRecs());   // 模型 facing:side（STAND 肩线较窄）
  const backSceneCond = conditionTags(sigFrontTl, [1500, 5500], {}, ['back']);
  check('人工 scene=back 时条件用 facing:back，不采信模型 facing',
    backSceneCond.includes('facing:back')
    && !backSceneCond.includes('facing:side')
    && backSceneCond.includes('facing_conflict'),
    JSON.stringify(backSceneCond));
  const sideCompatible = conditionTags(sigFrontTl, [1500, 5500], {}, ['side']);
  check('人工 scene=side 与模型 side 兼容，不记冲突',
    sideCompatible.includes('facing:side') && !sideCompatible.includes('facing_conflict'),
    JSON.stringify(sideCompatible));
  const backSceneEv = evaluateClip(standRecs(), {
    segments: [{ action: 'stand', start: 1500, end: 5500, scene: ['back'] }],
  }, sigFrontTl);
  check('evaluateClip 把段级 scene 传给条件分桶',
    backSceneEv.segments[0].conditions.includes('facing:back')
    && backSceneEv.segments[0].conditions.includes('facing_conflict'),
    JSON.stringify(backSceneEv.segments[0].conditions));
  const conflictSummary = conditionSummary([backSceneEv]);
  check('按条件汇总出现 facing_conflict 桶',
    conflictSummary.rows.some((r) => r.condition === 'facing_conflict' && r.segments === 1),
    JSON.stringify(conflictSummary.rows.map((r) => [r.condition, r.segments])));

  // 多人 + 段级 scene/conditions：每个段用自己的 track 时间线算条件，场景仍然取并集。
  const mkPerson = (track_id, dx) => {
    const kp = STAND.map(([x, y, v]) => [x + dx, y, v]);
    const xs = kp.map((p) => p[0]);
    const ys = kp.map((p) => p[1]);
    return {
      track_id, kp_format: 'mediapipe33', kp, scale: 127, score: 0.9,
      bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
    };
  };
  const mframes = Array.from({ length: 10 }, (_, i) => ({
    ts: i * 100, person_count: 2,
    persons: [mkPerson(0, 0), mkPerson(1, 400)], signals: null, actions: null,
  }));
  const mEv = evaluateClip(mframes, {
    scene: ['occluded'],
    segments: [
      { action: 'stand', track: 0, start: 0, end: 900, scene: ['upper-body'] },
      { action: 'stand', track: 1, start: 0, end: 900 },
    ],
  }, replay(mframes));
  check('多人 + 段级场景/条件：逐 track 计算且不抛错',
    mEv.segments.length === 2
    && mEv.segments[0].scene.join(',') === 'occluded,upper_body'
    && mEv.segments[1].scene.join(',') === 'occluded'
    && mEv.segments.every((s) => Array.isArray(s.conditions) && !s.error),
    JSON.stringify(mEv.segments.map((s) => [s.track, s.scene, s.conditions])));
}

console.log('\n[33] 逐侧（side）标注与指标');
{
  // 写法归一：L/left、R/right；any/空 = 聚合口径；非法值必须报错，不能静默当成 any。
  const pL = parseSegment({ action: 'arm_raised', side: 'left' });
  check('parseSegment：side 归一为 L（动作 id 也归一为 flag）',
    pL.action === 'armRaised' && pL.side === 'L' && !pL.sideError,
    JSON.stringify(pL));
  check('parseSegment：side=any 等价于不分侧',
    parseSegment({ action: 'armRaised', side: 'ANY' }).side === null);
  check('parseSegment：非法 side 报错，不静默按 any',
    /非法 side/.test(parseSegment({ action: 'armRaised', side: 'UP' }).sideError || ''),
    parseSegment({ action: 'armRaised', side: 'UP' }).sideError);

  // 只抬左手：聚合 armRaised 与 armRaisedL 为真、armRaisedR 为假。
  const LEFT_UP = STAND.map((p) => [...p]);
  LEFT_UP[5] = [70, 60, 1];
  const oneSide = Array.from({ length: 20 }, (_, i) => frame(i * 100, LEFT_UP));
  const oneTl = replay(oneSide);
  const last = oneTl[oneTl.length - 1].act.flags;
  check('合成素材：左抬手 → armRaisedL 真、armRaisedR 假',
    last.armRaised === true && last.armRaisedL === true && last.armRaisedR === false,
    JSON.stringify({ armRaised: last.armRaised, L: last.armRaisedL, R: last.armRaisedR }));

  const sideEv = evaluateClip(oneSide, {
    segments: [
      { action: 'arm_raised', side: 'L', start: 500, end: 1400 },
      { action: 'arm_raised', side: 'R', start: 500, end: 1400 },
      { action: '!arm_raised', side: 'R', start: 500, end: 1400 },
      { action: '!arm_raised', side: 'L', start: 500, end: 1400 },
      // any = 聚合：任一臂抬起即命中
      { action: 'arm_raised', side: 'any', start: 500, end: 1400 },
    ],
  }, oneTl);
  check('逐侧正例：只有抬起的一侧通过，另一侧是 FN',
    sideEv.segments[0].pass === true && sideEv.segments[0].side === 'L'
    && sideEv.segments[1].pass === false && sideEv.segments[1].side === 'R',
    JSON.stringify(sideEv.segments.slice(0, 2).map((s) => [s.side, s.pass])));
  check('逐侧反例：没抬的一侧通过，抬了的一侧失败',
    sideEv.segments[2].pass === true && sideEv.segments[3].pass === false,
    JSON.stringify(sideEv.segments.slice(2, 4).map((s) => [s.side, s.pass])));
  check('side=any：聚合口径，任一臂抬起即命中',
    sideEv.segments[4].pass === true && sideEv.segments[4].side === undefined,
    JSON.stringify([sideEv.segments[4].pass, sideEv.segments[4].side]));

  const sideRows = summarize([sideEv]);
  const rowL = sideRows.find((r) => r.action === 'armRaised' && r.side === 'L');
  const rowR = sideRows.find((r) => r.action === 'armRaised' && r.side === 'R');
  check('汇总按 (动作, 侧) 分行：L 的 TP/FN 不混进 R',
    rowL && rowR && rowL.tp === 1 && rowL.fn === 0
    && rowR.tp === 0 && rowR.fn === 1,
    JSON.stringify(sideRows.map((r) => [r.action, r.side, r.tp, r.fn, r.fp])));
  check('逐侧反例的误报归到同侧行（L 反例 → armRaised/L 的 FP）',
    rowL.fp === 1, JSON.stringify({ L: rowL?.fp, R: rowR?.fp }));

  // 没有逐侧输出的动作写 side 是标注错误，必须明确报错，不能悄悄按聚合算。
  const badSide = evaluateClip(oneSide, {
    segments: [
      { action: 'stand', side: 'L', start: 0, end: 900 },
      { action: 'both_up', side: 'L', start: 0, end: 900 },
      { action: 'gesture', side: 'L', shape: 'fist', start: 0, end: 900 },
    ],
  }, oneTl);
  check('姿态写 side → unknown 并说明原因',
    badSide.segments[0].type === 'unknown' && /没有逐侧输出/.test(badSide.segments[0].error),
    badSide.segments[0].error);
  check('无逐侧 flag 的手臂动作写 side → unknown',
    badSide.segments[1].type === 'unknown' && /没有逐侧输出/.test(badSide.segments[1].error),
    badSide.segments[1].error);
  check('手势段写 side → 提示改用 hand',
    badSide.segments[2].type === 'unknown' && /hand/.test(badSide.segments[2].error),
    badSide.segments[2].error);

  // 报告与门槛：行标签带 /L、/R；门槛违规也带 side，避免两行同名分不清。
  const md = toMarkdown({
    mode: 'single', clips: [sideEv], totalFrames: oneSide.length, summary: sideRows,
    profile: 'x', paramsHash: 'h', models: [], objects: [],
    gates: evaluateGates(sideRows, { minRecall: 0.9 }),
  });
  check('报告行标签带 /L、/R',
    md.includes('| armRaised/L |') && md.includes('| armRaised/R |'), '');
  const g = evaluateGates(sideRows, { minRecall: 0.9 });
  check('门槛违规带 side 字段',
    g.violations.length === 1 && g.violations[0].side === 'R'
    && md.includes('armRaised/R'),
    JSON.stringify(g.violations));
}

console.log('\n[34] A/B：场景 / 条件 / 弃权 / hands-only');
{
  // 同一批段，两套“参数”下的判定结果不同。A：operating 1 真 1 假、弃权通过、decided 3/5；
  // B：operating 全真、弃权失败（硬判 stand）、decided 5/5。
  const mkClip = (okBoth, abstainWrong, decided) => ({
    segments: [
      { type: 'state', action: 'operating', expect: true, got: true, pass: true, scene: ['back'], conditions: ['facing:back'] },
      { type: 'state', action: 'operating', expect: true, got: okBoth, pass: okBoth, scene: ['back'], conditions: ['facing:back'] },
      {
        type: 'abstain', action: 'abstain', expect: true, pass: abstainWrong === 0,
        frames: 10, asserted: { wrongFrames: abstainWrong, postures: abstainWrong ? ['stand'] : [], flags: [] },
        scene: ['occluded'], conditions: ['facing:back'],
      },
    ],
    handsOnly: {
      frames: 5, withHands: 5, hands: 5, decided,
      unknown: 5 - decided, edge: 0, shapes: {}, sides: { L: 5, R: 0, unknown: 0 },
    },
  });
  const clipA = mkClip(false, 0, 3);
  const clipB = mkClip(true, 5, 5);
  const sceneA = summarizeByScene([clipA]);
  const sceneB = summarizeByScene([clipB]);
  const sd = compareGroupSummaries(sceneA, sceneB, 'scene');
  const back = sd.find((g) => g.scene === 'back');
  check('compareGroupSummaries：场景内按动作给 Δ（recall 0.5 → 1）',
    back && back.segmentsA === 2 && back.segmentsB === 2
    && back.deltas.find((d) => d.action === 'operating')?.recallDelta === 0.5,
    JSON.stringify(sd.map((g) => [g.scene, g.segmentsA, g.segmentsB, g.deltas.map((d) => [d.action, d.recallDelta])])));
  check('compareGroupSummaries：段数变化保留（A 有、B 无的组不丢）',
    sd.some((g) => g.scene === 'occluded' && g.segmentsA === 1 && g.segmentsB === 1));
  const cd = compareGroupSummaries(
    conditionSummary([clipA]), conditionSummary([clipB]), 'condition');
  check('compareGroupSummaries 可用于条件分桶', cd.some((g) => g.condition === 'facing:back'));

  const ad = compareAbstain(abstainSummary([clipA]), abstainSummary([clipB]));
  check('compareAbstain：通过率 Δ = -1、误断言率 Δ = +0.5',
    ad.passRateDelta === -1 && ad.wrongFrameRateDelta === 0.5,
    JSON.stringify(ad));
  check('compareAbstain：两侧都没标 abstain → null',
    compareAbstain(abstainSummary([{ segments: [] }]), abstainSummary([{ segments: [] }])) === null);

  const hd = compareHandsOnly(handsOnlySummary([clipA]), handsOnlySummary([clipB]));
  check('compareHandsOnly：decided 比例 Δ = +0.4', hd.decidedRateDelta === 0.4, JSON.stringify(hd));
  check('compareHandsOnly：两侧都没有 hands-only 帧 → null',
    compareHandsOnly(handsOnlySummary([{ segments: [] }]), handsOnlySummary([{ segments: [] }])) === null);

  // 报告渲染：新口径各有小节，不能只在 JSON 里有、Markdown 里没有。
  const cmp = {
    mode: 'compare', totalFrames: 30, clipCount: 1,
    a: { label: 'A', paramsHash: 'h1', models: [] },
    b: { label: 'B', paramsHash: 'h2', models: [] },
    deltas: compareSummaries(summarize([clipA]), summarize([clipB])),
    changes: [], sceneDeltas: sd, conditionDeltas: cd, abstain: ad, handsOnly: hd,
  };
  const cmd = toCompareMarkdown(cmp);
  check('对比报告含场景分组差异小节', cmd.includes('## 场景分组差异（Δ = B − A）'));
  check('对比报告含条件分桶差异小节', cmd.includes('## 条件分桶差异（Δ = B − A）'));
  check('对比报告含弃权段 A/B 小节', cmd.includes('## 弃权段 A/B') && cmd.includes('通过率'));
  check('对比报告含 hands-only A/B 小节', cmd.includes('## hands-only A/B'));
  check('对比报告没有对应数据时不渲染空小节',
    !toCompareMarkdown({
      mode: 'compare', totalFrames: 0, clipCount: 0,
      a: { label: 'A', paramsHash: 'h', models: [] }, b: { label: 'B', paramsHash: 'h', models: [] },
      deltas: [], changes: [], sceneDeltas: [], conditionDeltas: [],
      abstain: null, handsOnly: null,
    }).includes('## 弃权段 A/B'));
}

console.log('\n[35] 口径：正反例重叠 / 0 检出反例 / precision 分母');
{
  // 正例与反例在同一动作、同一时间窗里重叠：recall 要求出现、precision 要求不出现，
  // 口径本身矛盾。指标照算，但 clip 上必须带可定位的警告。
  const recs = [];
  for (let i = 0; i < 60; i++) recs.push(frame(i * 100, STAND));
  const tl = replay(recs);
  const overlap = evaluateClip(recs, {
    name: 'refuel',
    segments: [
      { action: 'stand', start: 1000, end: 3000 },
      { action: '!stand', start: 2000, end: 4000 },
    ],
  }, tl);
  check('正/反例段重叠 → clip.warnings 有内容',
    Array.isArray(overlap.warnings) && overlap.warnings.length === 1,
    JSON.stringify(overlap.warnings));
  check('重叠警告可定位：素材 / 动作 / 两段时间',
    overlap.warnings[0]?.includes('素材「refuel」')
      && overlap.warnings[0]?.includes('动作 stand')
      && overlap.warnings[0]?.includes('正例段 1.00–3.00s')
      && overlap.warnings[0]?.includes('反例段 2.00–4.00s'),
    overlap.warnings[0]);
  check('重叠不改变指标计算', overlap.segments.length === 2
    && summarize([overlap]).find((r) => r.action === 'stand')?.tp === 1);

  const apart = evaluateClip(recs, {
    name: 'refuel',
    segments: [
      { action: 'stand', start: 1000, end: 2000 },
      { action: '!stand', start: 3000, end: 4000 },
    ],
  }, tl);
  check('正/反例段不重叠 → 不产生警告',
    !apart.warnings || apart.warnings.length === 0, JSON.stringify(apart.warnings));

  // 整段 0 检出：反例「通过」只因为什么都没检出，不能当有效负例。
  const emptyRecs = Array.from({ length: 10 }, (_, i) => ({
    ts: i * 100, person_count: 0, persons: [], signals: null, actions: null,
  }));
  const emptyTl = replay(emptyRecs);
  const negOnly = evaluateClip(emptyRecs, {
    name: 'blank',
    segments: [{ action: '!stand', start: 0, end: 900 }],
  }, emptyTl);
  check('0 检出 + 反例段 → uninformative 且带说明',
    negOnly.segments[0].uninformative === true && typeof negOnly.segments[0].note === 'string',
    JSON.stringify(negOnly.segments[0]));
  check('uninformative 反例不计入 precision 分母', summarize([negOnly]).length === 0,
    JSON.stringify(summarize([negOnly])));

  const posOnly = evaluateClip(emptyRecs, {
    name: 'blank',
    segments: [{ action: 'stand', start: 0, end: 900 }],
  }, emptyTl);
  check('0 检出 + 正例段不标 uninformative（照常记 FN）',
    !posOnly.segments[0].uninformative && posOnly.segments[0].pass === false
      && summarize([posOnly]).find((r) => r.action === 'stand')?.fn === 1,
    JSON.stringify(posOnly.segments[0]));

  // 报告必须写明 nPrecision 的口径，否则「反例 ≥20 段」会被误当成 precision 的 n。
  const md = toMarkdown({
    mode: 'single', clips: [], totalFrames: 0, evaluatedFrames: 0,
    summary: [{
      action: 'operating', tp: 1, fn: 0, fp: 0, nRecall: 1, nPrecision: 1,
      recall: 1, recallCI: [0.2, 1], precision: 1, precisionCI: [0.2, 1], countErr: null,
    }],
  });
  check('报告写明 precision 分母口径',
    md.includes('是「被打分的判定次数/事件数」，不是一个反例段算一次')
      && md.includes('不能拿 `nPrecision` 与「反例 ≥20 段」的采集口径直接比较'),
    md.split('\n').find((l) => l.includes('nPrecision')) || '');
}


// —— code review 回归：sweep 保留模型专属阈值、报告生效指纹、--compare 按模型分档、混档告警 ——
console.log('\n[CR-eval] RTMPose 评估器模型口径收口');
{
  const { resolveParamsForModel } = await import('../js/params.js');
  const { reportParamsInfo } = await import('./evaluate.mjs');
  const { spawnSync } = await import('node:child_process');

  const sv = sweepVariants({}, 'signals.minScore', undefined, 'rtmpose-m');
  const firstRt = resolveParamsForModel(sv.variants[0].params, 'rtmpose-m');
  check('sweepVariants 在 rtmpose-m 下基准值取 RTMPose minScore=0.42', sv.baseValue === 0.42, `base=${sv.baseValue}`);
  check('sweepVariants 变体只覆盖目标键，保留 RTMPose maxReach/wristHipMax（不被全量 MP 默认树冲掉）',
    firstRt.signals.minScore === sv.variants[0].value && firstRt.signals.minScore !== 0.36
    && firstRt.signals.arm.maxReach === 1.8 && firstRt.signals.arm.drain.wristHipMax === -0.1,
    `minScore=${firstRt.signals.minScore} maxReach=${firstRt.signals.arm.maxReach} wristHipMax=${firstRt.signals.arm.drain.wristHipMax}`);
  check('sweepVariants 不传 model 时基准仍是 MediaPipe 0.45（旧口径不变）',
    sweepVariants({}, 'signals.minScore').baseValue === 0.45);

  const profNullModel = { name: 'refuel-like', model: null, params: {}, hash: paramsHash({}, null) };
  const infoRt = reportParamsInfo([{ labels: { segments: [] }, meta: { model: 'rtmpose-m' } }], profNullModel);
  check('reportParamsInfo：refuel 类未声明 model 跑 rtmpose-m 导出时报告指纹取 RTMPose 生效指纹',
    infoRt.paramsHash === paramsHash({}, 'rtmpose-m') && infoRt.profileHash === paramsHash({}, null)
    && infoRt.paramsModel === 'rtmpose-m' && infoRt.mixedModels === false);
  const infoMp = reportParamsInfo([{ labels: { segments: [] }, meta: { model: 'full' } }], profNullModel);
  check('reportParamsInfo：MediaPipe full 数据指纹与 profile.hash 一致（MP 不变）',
    infoMp.paramsHash === profNullModel.hash && infoMp.paramsModel === 'full');
  const infoMix = reportParamsInfo([
    { labels: { segments: [] }, meta: { model: 'rtmpose-m' } },
    { labels: { segments: [] }, meta: { model: 'full' } },
  ], profNullModel);
  check('reportParamsInfo：混合模型目录标记 mixedModels 并保留 profile.hash',
    infoMix.mixedModels === true && infoMix.paramsHash === profNullModel.hash);

  // CLI 级验证：同一批 elev≈72° 的导出，A(model=full) 与 B(model=rtmpose-m) 跑出的 armRaised 必须不同
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eval-model-cr-'));
  const script = path.join(process.cwd(), 'web/test/evaluate.mjs');
  try {
    const k = [
      [100, 40, 0.9], [60, 100, 0.9], [140, 100, 0.9],
      [20, 92, 0.9], [160, 130, 0.9], [-8, 78, 0.9], [175, 160, 0.9],
      [60, 200, 0.9], [140, 200, 0.9], [60, 290, 0.9], [140, 290, 0.9], [60, 380, 0.9], [140, 380, 0.9],
    ];
    const writeClip = async (baseName, model, delegate, actionName = 'armRaised') => {
      const lines = [JSON.stringify({ schema: 'frame.jsonl v0', model, delegate, export_mode: 'single', params: {} })];
      for (let i = 0; i < 30; i++) {
        lines.push(JSON.stringify({
          ts: 1000 + i * 100, video_time: i * 0.1, person_count: 1,
          persons: [{ track_id: 0, bbox: [-20, 30, 220, 390], kp: k, scale: 100, score: 0.85, kp_format: 'mediapipe33', frame_w: 640, frame_h: 480 }],
          hands: [], objects: [], verdicts: [],
        }));
      }
      const fp = path.join(dir, `${baseName}.jsonl`);
      const lp = path.join(dir, `${baseName}.labels.json`);
      await writeFile(fp, lines.join('\n') + '\n', 'utf8');
      await writeFile(lp, JSON.stringify({ name: baseName, camera: 'lab', segments: [{ action: actionName, start: 1100, end: 2800 }] }), 'utf8');
      return { fp, lp };
    };
    const rtClip = await writeClip('rtclip', 'rtmpose-m', 'wasm');
    const mpClip = await writeClip('mpclip', 'full', 'GPU');
    const pa = path.join(dir, 'pa.json');
    const pb = path.join(dir, 'pb.json');
    const pref = path.join(dir, 'pref.json');
    await writeFile(pa, JSON.stringify({ name: 'A-full', model: 'full', params: {} }), 'utf8');
    await writeFile(pb, JSON.stringify({ name: 'B-rt', model: 'rtmpose-m', params: {} }), 'utf8');
    await writeFile(pref, JSON.stringify({ name: 'refuel-like', params: {} }), 'utf8');

    const runCli = (args) => {
      const r = spawnSync(process.execPath, [script, ...args, '--json', '--quiet'], { encoding: 'utf8' });
      if (r.status === null) throw new Error(`CLI 未正常退出: ${r.error}`);
      return JSON.parse(r.stdout);
    };

    const cmp = runCli(['--input', rtClip.fp, '--labels', rtClip.lp, '--compare', pa, pb]);
    const armDelta = cmp.deltas.find((d) => d.action === 'armRaised');
    check('CLI --compare：profile A 声明 full、B 声明 rtmpose-m 时各自按声明模型阈值回放（不再被 meta.model 压成同套）',
      cmp.mode === 'compare' && armDelta?.recallA === 1 && armDelta?.recallB === 0 && armDelta?.recallDelta === -1,
      JSON.stringify(armDelta));
    check('CLI --compare：A/B 报告指纹按各自生效模型计算且不同',
      cmp.a.paramsHash === paramsHash({}, 'full') && cmp.b.paramsHash === paramsHash({}, 'rtmpose-m')
      && cmp.a.paramsHash !== cmp.b.paramsHash);

    const singleRt = runCli(['--input', rtClip.fp, '--labels', rtClip.lp, '--profile', pref]);
    check('CLI 单评估：profile 未声明 model 时报告头 paramsHash 等于 RTMPose 生效指纹（并保留 profileHash）',
      singleRt.paramsModel === 'rtmpose-m' && singleRt.paramsHash === paramsHash({}, 'rtmpose-m')
      && singleRt.profileHash === paramsHash({}, null));

    const mixDir = path.join(dir, 'mix');
    await mkdir(mixDir, { recursive: true });
    await writeFile(path.join(mixDir, 'rtclip.jsonl'), await readFile(rtClip.fp, 'utf8'), 'utf8');
    await writeFile(path.join(mixDir, 'rtclip.labels.json'), await readFile(rtClip.lp, 'utf8'), 'utf8');
    await writeFile(path.join(mixDir, 'mpclip.jsonl'), await readFile(mpClip.fp, 'utf8'), 'utf8');
    await writeFile(path.join(mixDir, 'mpclip.labels.json'), await readFile(mpClip.lp, 'utf8'), 'utf8');
    const mixRep = runCli(['--dir', mixDir, '--profile', pa]);
    check('CLI modelInfo：混档目录（full + rtmpose-m）即使有一段匹配 profile.model=full 也给出 modelWarning（every 口径）',
      typeof mixRep.modelWarning === 'string' && mixRep.modelWarning.includes('rtmpose-m'),
      String(mixRep.modelWarning));

    // isFrameName 不得把 <name>.jsonl.rc.json（replay-consistency 旁车报告）当成无 labels 的帧导出
    await writeFile(path.join(mixDir, 'rtclip.jsonl.rc.json'), JSON.stringify({ file: 'x', mismatches: 0 }), 'utf8');
    const pw = [];
    const pairs = await pairsFromDir(mixDir, { recursive: false, warnings: pw });
    check('pairsFromDir 非递归扫描忽略 *.jsonl.<tag>.json 旁车文件，不误报“跳过评估（无 labels）”',
      pairs.length === 2 && pw.every((w) => !w.includes('.jsonl.rc.json')), JSON.stringify({ pairs: pairs.length, pw }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

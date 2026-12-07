// logic-test.mjs — 信号层与动作层的确定性单测（不依赖浏览器、不依赖摄像头）
// 运行：node web/test/logic-test.mjs
//
// 说明：这里验证的是**判定逻辑**（角度、滤波、滞回、计数门控、姿态互斥、置信冻结），
// 用人工构造的骨架/信号序列，不代表真实场景精度。真实精度必须用实拍素材校准。

import { angleDeg, angleDeg3, OneEuro, Hold, RepCounter, PhaseSequence, SignalEngine, KpFilter, BoneLengthGuard } from '../js/signals.js';
import { ActionEngine, ARM_ACTIONS } from '../js/actions.js';
import { validateParams, resolveParams } from '../js/params.js';
import { classifyHand, HandShapeStabilizer } from '../js/handshape.js';
import { toHands, handOrientation, spreadRatio } from '../js/handformat.js';
import { wristRoiBox, offsetHand, wristsToRetry, nearestWristSide } from '../js/handroi.js';
import { summarize, quantile, overlapCoefficient } from '../js/stats.js';

let pass = 0;
let fail = 0;

function check(name, cond, detail = '') {
  if (cond) {
    pass++;
    console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const near = (a, b, tol = 0.5) => Number.isFinite(a) && Math.abs(a - b) <= tol;

// —— 1. 角度 ——
console.log('\n[1] angleDeg');
check('直角', near(angleDeg([0, 0], [1, 0], [1, 1]), 90));
check('平角', near(angleDeg([0, 0], [1, 0], [2, 0]), 180));
check('缺参返回 NaN', Number.isNaN(angleDeg(null, [1, 0], [2, 0])));
check('零长度返回 NaN', Number.isNaN(angleDeg([1, 0], [1, 0], [2, 0])));

// —— 2. One Euro 滤波 ——
console.log('\n[2] OneEuro 平滑');
{
  const f = new OneEuro({ minCutoff: 1.0, beta: 0.05 });
  const noisy = [];
  const out = [];
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 - 0.5; };
  for (let i = 0; i < 120; i++) {
    const v = 100 + rand() * 10;
    noisy.push(v);
    out.push(f.filter(v, i / 30));
  }
  const std = (a) => {
    const m = a.reduce((s, v) => s + v, 0) / a.length;
    return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length);
  };
  const sIn = std(noisy.slice(10));
  const sOut = std(out.slice(10));
  check('噪声被压低', sOut < sIn * 0.5, `in=${sIn.toFixed(2)} out=${sOut.toFixed(2)}`);
}

// —— 3. Hold 最短持续 ——
console.log('\n[3] Hold');
{
  const h = new Hold(400);
  check('0ms 未激活', h.update(true, 0) === false);
  check('200ms 未激活', h.update(true, 200) === false);
  check('500ms 激活', h.update(true, 500) === true);
  check('duration 用外部时间戳', near(h.duration, 500, 1), `duration=${h.duration}`);
  check('条件断开即失活', h.update(false, 600) === false);
  check('重新计时', h.update(true, 700) === false && h.update(true, 800) === false);

  // maxGapMs：短暂掉帧不重置计时（默认 0 = 与旧行为完全一致）。
  // 但断档**不计入**保持时长（PLAN §22.4 P2）：400ms 真值 + 断档不能凑够 minMs。
  const hg = new Hold(400, 250);
  hg.update(true, 0);
  hg.update(true, 200);
  check('gap 内掉帧不重置，但断档不计时（400ms 时只累计 300ms）',
    hg.update(false, 300) === false);
  check('断档 100ms 后继续累计：500ms 时才满 400ms', hg.update(true, 400) === false
    && hg.update(true, 500) === true);
  check('已成立后 gap 内掉帧仍保持 active', hg.update(false, 600) === true);
  check('超过 maxGapMs 才重置', hg.update(false, 800) === false && hg.update(true, 900) === false);

  // 回归：1000ms 保持 + 900ms 容忍下，400ms 真值 + 600ms 静默不能成立。
  const hgSlow = new Hold(1000, 900);
  for (let ts = 0; ts <= 400; ts += 100) hgSlow.update(true, ts);
  for (let ts = 500; ts <= 1000; ts += 100) hgSlow.update(false, ts);
  check('400ms 真值 + 600ms 静默：仍不成立（断档不计入 1000ms）',
    hgSlow.update(true, 1100) === false && hgSlow.update(true, 1400) === false
    && hgSlow.update(true, 1500) === false);
  check('补齐真实作业时长后才成立（1600ms 处有效 1000ms）',
    hgSlow.update(true, 1600) === true);

  // 两次「真」之间没有 false 帧（人短暂丢失 / 引擎没被调用）时，maxGap 也要生效
  const hgGap = new Hold(400, 250);
  hgGap.update(true, 0);
  hgGap.update(true, 200);
  check('真值帧间隔 >maxGap → 重新计时', hgGap.update(true, 1000) === false);
  check('重新计时后 ≤maxGap 更新可累计到 400ms',
    hgGap.update(true, 1200) === false && hgGap.update(true, 1400) === true);

  // maxGapMs=0 保持旧语义：只看 cond，不看调用间隔
  const hgZero = new Hold(400, 0);
  hgZero.update(true, 0);
  check('maxGap=0 不受调用间隔影响', hgZero.update(true, 4999) === true);

  // maxCallGapMs：只针对「引擎根本没被调用」的断档。遮挡 900ms 期间没有 false 帧，
  // 不检查调用间隔时未满的 Hold 会在回来时直接成立（reach→fist 凭空 +1 拿取）。
  const hcg = new Hold(400, 0, 250);
  hcg.update(true, 0);
  check('真值帧断档 >maxCallGap → 重新计时', hcg.update(true, 600) === false);
  check('断档内更新仍可累计',
    hcg.update(true, 800) === false && hcg.update(true, 1050) === true);
  const hcgFalse = new Hold(400, 0, 250);
  hcgFalse.update(true, 0);
  check('false 帧仍立即重置（callGap 不放宽 cond=false）',
    hcgFalse.update(false, 100) === false && hcgFalse.update(true, 150) === false);
}

// —— 4. RepCounter 滞回 / 最小周期 / abort ——
console.log('\n[4] RepCounter');
{
  const rc = new RepCounter({ down: 100, up: 150, minCycleMs: 600 });
  rc.update(170, 0); rc.update(90, 300); rc.update(160, 900);
  check('正常一次计 1', rc.count === 1, `count=${rc.count}`);

  const rc2 = new RepCounter({ down: 100, up: 150, minCycleMs: 600 });
  let t = 0;
  for (let i = 0; i < 40; i++) { t += 33; rc2.update(i % 2 ? 95 : 110, t); }
  check('阈值附近抖动不计数', rc2.count === 0, `count=${rc2.count}`);

  const rc3 = new RepCounter({ down: 100, up: 150, minCycleMs: 600 });
  rc3.update(170, 0); rc3.update(90, 100); rc3.update(160, 250);
  check('过快周期不计数', rc3.count === 0, `count=${rc3.count}`);

  const rc4 = new RepCounter({ down: 100, up: 150, minCycleMs: 600 });
  let tt = 0;
  for (let r = 0; r < 3; r++) {
    rc4.update(170, tt); rc4.update(90, tt + 300); rc4.update(160, tt + 1000); tt += 1200;
  }
  check('三次连续计 3', rc4.count === 3, `count=${rc4.count}`);

  const rc5 = new RepCounter({ down: 100, up: 150, minCycleMs: 600 });
  rc5.update(170, 0); rc5.update(90, 300);
  rc5.abort();
  rc5.update(160, 900);
  check('abort 后不误计', rc5.count === 0, `count=${rc5.count}`);
}

// —— 5. SignalEngine：站姿 / 卧姿 的骨架几何 ——
console.log('\n[5] SignalEngine 几何');
const standKp = [
  [100, 50, 1],
  [90, 100, 1], [110, 100, 1],
  [85, 150, 1], [115, 150, 1],
  [80, 200, 1], [120, 200, 1],
  [92, 220, 1], [108, 220, 1],
  [90, 300, 1], [110, 300, 1],
  [88, 380, 1], [112, 380, 1],
];
const lieKp = [
  [60, 210, 1],
  [100, 200, 1], [100, 220, 1],
  [150, 200, 1], [150, 220, 1],
  [200, 200, 1], [200, 220, 1],
  [200, 200, 1], [200, 220, 1],
  [280, 200, 1], [280, 220, 1],
  [350, 200, 1], [350, 220, 1],
];
const person = (kp, score = 0.9) => ({ kp, kp_raw: [], bbox: [0, 0, 1, 1], scale: 100, score, track_id: 0 });

{
  const se = new SignalEngine();
  const s = se.update(person(standKp), 1000);
  check('站姿直立度≈1', near(s.uprightness, 1, 0.05), `uprightness=${s.uprightness.toFixed(3)}`);
  check('站姿腿竖直比≈1.33', near(s.leg_vertical, 1.33, 0.1), `leg_vertical=${s.leg_vertical.toFixed(2)}`);
  check('站姿膝角≈180', near(s.knee_pick, 180, 3), `knee=${s.knee_pick.toFixed(1)}`);
  check('站姿尺度=躯干长', near(s.scale, 120, 3), `scale=${s.scale.toFixed(1)}`);
  check('站姿 ok=true', s.ok === true);

  const se2 = new SignalEngine();
  const s2 = se2.update(person(lieKp), 1000);
  check('卧姿直立度≈0', near(s2.uprightness, 0, 0.1), `uprightness=${s2.uprightness.toFixed(3)}`);
  check('卧姿腿竖直比≈0', Math.abs(s2.leg_vertical) < 0.3, `leg_vertical=${s2.leg_vertical.toFixed(2)}`);

  const se3 = new SignalEngine();
  const low = se3.update(person(standKp, 0.2), 1000);
  check('低置信度 ok=false', low.ok === false, `score=${low.score}`);
}

// —— 6. ActionEngine：姿态需要连续帧 + 最短持续 ——
console.log('\n[6] 姿态判定');
{
  const se = new SignalEngine();
  const ae = new ActionEngine();
  let act = null;
  for (let i = 0; i < 2; i++) act = ae.update(se.update(person(standKp), 1000 + i * 100), 1000 + i * 100);
  check('2 帧不出姿态', act.postureId === null, `posture=${act.posture}`);

  for (let i = 2; i <= 10; i++) act = ae.update(se.update(person(standKp), 1000 + i * 100), 1000 + i * 100);
  check('连续 1 秒 → 站立', act.postureId === 'stand', `posture=${act.posture}`);
  check('姿态持续时长 > 0', act.postureMs > 0, `postureMs=${act.postureMs}`);

  const se2 = new SignalEngine();
  const ae2 = new ActionEngine();
  let act2 = null;
  for (let i = 0; i <= 10; i++) act2 = ae2.update(se2.update(person(lieKp), 1000 + i * 100), 1000 + i * 100);
  // 躺卧已下线（需要全身/地面机位）：卧姿不再被硬凑成任何静态姿态
  check('卧姿不再判成站/坐/蹲（躺卧已下线）', act2.postureId === null, `posture=${act2.posture}`);

  // 坐姿与蹲下的膝角/直立度量级相同，靠「髋是否明显下沉」区分：
  // 坐在椅子上腿竖直比 ≈0.9~1.0（>0.8）归坐；蹲下时髋下沉（<0.8）。
  const poseSig = (o = {}) => ({
    ok: true, knee_pick: 170, elbow_pick: 170, uprightness: 0.95, leg_vertical: 1.3,
    legs_visible: true, hip_knee_drop: 0,
    arm: {}, armPose: {}, wave: { L: 0, R: 0, amp: 0 }, extrapolated: [], ...o,
  });
  const runPose = (sig, n = 12) => {
    const ae = new ActionEngine();
    let r = null;
    for (let i = 1; i <= n; i++) r = ae.update(sig, 1000 + i * 100);
    return r;
  };
  const sitAct = runPose(poseSig({ knee_pick: 90, uprightness: 0.9, leg_vertical: 0.9 }));
  check('坐姿（髋不低）→ 坐，而不是蹲下', sitAct.postureId === 'sit', `posture=${sitAct.postureId}`);
  const squatAct = runPose(poseSig({ knee_pick: 90, uprightness: 0.7, leg_vertical: 0.5 }));
  check('髋明显下沉的屈膝 → 蹲下', squatAct.postureId === 'crouch', `posture=${squatAct.postureId}`);
  const kneelAct = runPose(poseSig({ knee_pick: 90, uprightness: 0.7, leg_vertical: 0.5, hip_knee_drop: -0.95 }));
  check('髋远高于膝（单膝跪地/弓步）→ 不算蹲下', kneelAct.postureId !== 'crouch',
    `posture=${kneelAct.postureId}`);

  // 注册表一致性：ARM_ACTIONS.flag 是页面、评估器、难例导出共用的键名。
  // 写错一个字母不会报错，只会让这个动作在 UI/评估里永远为 false——手抄时代就这么漏过。
  // 这里直接对着 ActionEngine 的真实输出校验；冻结分支用的是另一份 flags 字面量，一并覆盖。
  const seFlag = new SignalEngine();
  const live = new ActionEngine().update(seFlag.update(person(standKp), 5000), 5000);
  const frozen = new ActionEngine()
    .update(seFlag.update(person(standKp, 0.2), 5200), 5200);
  const missingFlag = ARM_ACTIONS
    .filter((a) => !(a.flag in live.flags) || !(a.flag in frozen.flags))
    .map((a) => a.flag);
  check('每个 ARM_ACTIONS.flag 都是 act.flags 的键（含冻结分支）',
    missingFlag.length === 0, `missing=${missingFlag}`);
}

// —— 7. 计数门控：坐下不能被记成深蹲 ——
console.log('\n[7] 计数门控');
const mkSig = (o = {}) => ({
  ok: true,
  knee_pick: 170,
  elbow_pick: 170,
  uprightness: 0.95,
  leg_vertical: 1.3,
  arm: { any_raised: false, both_raised: false },
  armPose: {
    elev_L: 170, elev_R: 170, reach_L: 0.6, reach_R: 0.6, hands_close: 2.0,
    crossed: false, on_hips: false, open_wide: false, chest_height: false,
  },
  wave: { L: 0, R: 0, amp: 0 },
  ...o,
});
{
  // 鼓掌：两腕在胸前高度反复靠近/分开。门控要求 chest_height 且非抱臂。
  const baseArm = mkSig().armPose;
  const clapSig = (close, o = {}) => mkSig({
    armPose: { ...baseArm, hands_close: close, chest_height: true },
    ...o,
  });
  const ae = new ActionEngine();
  let t = 0;
  ae.update(clapSig(2.0), t);
  ae.update(clapSig(0.2), t += 300);
  const r = ae.update(clapSig(2.0), t += 700);
  check('胸前张手→合手→张手计 1 次鼓掌', r.reps.clap === 1, `clap=${r.reps.clap}`);
  check('门控为真', r.gates.clap === true);

  const ae2 = new ActionEngine();
  let t2 = 0;
  const notChest = (close) => mkSig({ armPose: { ...baseArm, hands_close: close, chest_height: false } });
  ae2.update(notChest(2.0), t2);
  ae2.update(notChest(0.2), t2 += 300);
  const r2 = ae2.update(notChest(2.0), t2 += 700);
  check('不在胸前高度不计鼓掌', r2.reps.clap === 0, `clap=${r2.reps.clap}`);
  check('门控为假', r2.gates.clap === false);

  // 抱臂时两腕也很近，不能当成鼓掌的「合手」
  const ae3 = new ActionEngine();
  let t3 = 0;
  const crossedSig = (close) => mkSig({
    armPose: { ...baseArm, hands_close: close, chest_height: true, crossed: true },
  });
  ae3.update(crossedSig(2.0), t3);
  ae3.update(crossedSig(0.2), t3 += 300);
  const r3 = ae3.update(crossedSig(2.0), t3 += 700);
  check('抱臂时不计鼓掌', r3.reps.clap === 0, `clap=${r3.reps.clap}`);
}

// —— 8. 低置信度冻结 ——
console.log('\n[8] 置信冻结');
{
  const ae = new ActionEngine();
  let t = 0;
  let r = null;
  for (let i = 0; i < 10; i++) r = ae.update(mkSig(), t += 100);
  check('先进入站立', r.postureId === 'stand');
  const before = r.reps.clap;
  const frozen = ae.update(mkSig({ ok: false, knee_pick: 80 }), t += 300);
  check('置信不足标记 frozen', frozen.frozen === true);
  check('冻结时保持原姿态', frozen.postureId === 'stand', `posture=${frozen.posture}`);
  check('冻结时计数不推进', frozen.reps.clap === before, `clap=${frozen.reps.clap}`);
  check('冻结时沿用上次门控', JSON.stringify(frozen.gates) === JSON.stringify(r.gates),
    `frozen=${JSON.stringify(frozen.gates)} prev=${JSON.stringify(r.gates)}`);
}

// —— 9. 挥手需要幅度 ——
console.log('\n[9] 挥手');
{
  const ae = new ActionEngine();
  let t = 0;
  let r = null;
  for (let i = 0; i < 6; i++) {
    r = ae.update(mkSig({
      arm: { any_raised: true, both_raised: false },
      wave: { L: 4, R: 0, amp: 0.05 },
    }), t += 100);
  }
  check('幅度不足不算挥手', r.flags.waving === false, `waving=${r.flags.waving}`);

  const ae2 = new ActionEngine();
  let t2 = 0;
  let r2 = null;
  for (let i = 0; i < 6; i++) {
    r2 = ae2.update(mkSig({
      arm: { any_raised: true, both_raised: false },
      wave: { L: 4, R: 0, amp: 0.6 },
    }), t2 += 100);
  }
  check('幅度足够算挥手', r2.flags.waving === true, `waving=${r2.flags.waving}`);
  check('举手同时成立', r2.flags.armRaised === true);

  // 左右手不能混用：左手举着不动、右手在髋旁大幅摆动，不算挥手
  const crossWave = mkSig({
    arm: { any_raised: true, raised_sel_L: true, raised_sel_R: false, raised_L: true, raised_R: false },
    wave: { L: 0, R: 4, amp: 0.6, amp_L: 0, amp_R: 0.6 },
  });
  const ae3 = new ActionEngine();
  let t3 = 0; let r3 = null;
  for (let i = 0; i < 8; i++) r3 = ae3.update(crossWave, t3 += 100);
  check('举起的是左手、摆动的是右手 → 不算挥手', r3.flags.waving === false, `waving=${r3.flags.waving}`);

  // 同一条举起的臂在摆动 → 算挥手
  const sameWave = mkSig({
    arm: { any_raised: true, raised_sel_L: false, raised_sel_R: true, raised_L: false, raised_R: true },
    wave: { L: 0, R: 4, amp: 0.6, amp_L: 0, amp_R: 0.6 },
  });
  const ae4 = new ActionEngine();
  let t4 = 0; let r4 = null;
  for (let i = 0; i < 8; i++) r4 = ae4.update(sameWave, t4 += 100);
  check('同一条举起的臂在摆动 → 算挥手', r4.flags.waving === true, `waving=${r4.flags.waving}`);

  // 端到端：信号层要给出逐侧幅度，动作层才能把翻转与幅度绑到同一条臂
  const kpWave = (rx) => [
    [150, 50, 1], [100, 100, 1], [200, 100, 1], [100, 140, 1], [200, 140, 1],
    [100, 20, 1], [rx, 170, 1], [100, 200, 1], [200, 200, 1],
    [100, 300, 1], [200, 300, 1], [100, 400, 1], [200, 400, 1],
  ];
  const seW = new SignalEngine();
  const aeW = new ActionEngine();
  const xsW = [200, 240, 200, 160, 200, 240, 200, 160, 200, 240, 200, 160, 200, 240, 200, 160];
  let tW = 0; let rW = null;
  for (const x of xsW) {
    tW += 66;
    rW = aeW.update(seW.update(person(kpWave(x)), tW), tW);
  }
  check('端到端：左手举起、右手摆动 → 不算挥手',
    rW.flags.waving === false && rW.flags.armRaised === true,
    `waving=${rW.flags.waving} raised=${rW.flags.armRaised}`);
}

// —— 10. 手臂信号：抱臂 / 叉腰 / 张开双臂 / 抬手角 ——
console.log('\n[10] 手臂信号');
{
  // 基础站姿：腕自然下垂在髋附近
  const base = (wl, wr) => [
    [100, 50, 1],
    [90, 100, 1], [110, 100, 1],
    [85, 150, 1], [115, 150, 1],
    wl, wr,
    [92, 220, 1], [108, 220, 1],
    [90, 300, 1], [110, 300, 1],
    [88, 380, 1], [112, 380, 1],
  ];

  const se = new SignalEngine();
  const down = se.update(person(base([80, 210, 1], [120, 210, 1])), 1000);
  check('自然下垂抬臂角≈180', near(down.armPose.elev_L, 180, 12), `elev_L=${down.armPose.elev_L.toFixed(0)}`);
  check('自然下垂不算张开', down.armPose.open_wide === false);
  check('自然下垂不算举手', down.arm.any_raised === false);

  const se2 = new SignalEngine();
  const up = se2.update(person(base([85, 20, 1], [115, 20, 1])), 1000);
  check('腕在肩上 → 举手', up.arm.any_raised === true);
  check('腕在肩上抬臂角≈0', near(up.armPose.elev_L, 0, 15), `elev_L=${up.armPose.elev_L.toFixed(0)}`);

  const se3 = new SignalEngine();
  // 约定：这份合成骨架是"背对镜头"（肩 L 在画面左侧 x 更小），
  // 所以抱臂 = 两腕顺序相对肩膀翻转 → 腕 L 跑到右侧
  const cross = se3.update(person(base([120, 160, 1], [80, 160, 1])), 1000);
  check('两腕顺序相对肩膀翻转 → 抱臂', cross.armPose.crossed === true);

  // 手自然下垂：腕就在髋旁（旧判据会误判成叉腰），但肘没有外张 → 不算叉腰
  const se4 = new SignalEngine();
  const hang = se4.update(person(base([95, 215, 1], [105, 215, 1])), 1000);
  check('手自然下垂 → 不算叉腰', hang.armPose.on_hips === false);

  // 真叉腰：腕贴髋 **且肘外张**（肘的 x 明显离开肩-髋连线）
  const se4b = new SignalEngine();
  const hipsKp = base([95, 215, 1], [105, 215, 1]);
  hipsKp[3] = [60, 165, 1];   // 左肘外张
  hipsKp[4] = [140, 165, 1];  // 右肘外张
  const hips = se4b.update(person(hipsKp), 1000);
  check('腕贴髋 + 肘外张 → 叉腰', hips.armPose.on_hips === true);

  const se5 = new SignalEngine();
  const wide = se5.update(person(base([-20, 100, 1], [220, 100, 1])), 1000);
  check('两臂平举外伸 → 张开双臂', wide.armPose.open_wide === true, `elev=${wide.armPose.elev_L.toFixed(0)} reach=${wide.armPose.reach_L.toFixed(2)}`);
}

// —— 11. 手势分类（合成 21 点手）——
console.log('\n[11] 手势分类');
{
  // 造一只 21 点的手：wrist(0) + 四指(mcp,pip,dip,tip) + 拇指(1-4)
  function buildHand({ index = false, middle = false, ring = false, pinky = false, thumb = 'in' }) {
    const mcp = { index: [0.35, -1.0], middle: [0.05, -1.05], ring: [-0.25, -1.0], pinky: [-0.5, -0.85] };
    const base = { index: 5, middle: 9, ring: 13, pinky: 17 };
    const ext = { index, middle, ring, pinky };
    const kp = new Array(21).fill(null);
    kp[0] = [0, 0];
    for (const f of ['index', 'middle', 'ring', 'pinky']) {
      const m = mcp[f];
      const i0 = base[f];
      let pip, dip, tip;
      if (ext[f]) {
        pip = [m[0], m[1] - 0.35]; dip = [m[0], m[1] - 0.6]; tip = [m[0], m[1] - 0.85];
      } else {
        pip = [m[0], m[1] - 0.25]; dip = [pip[0] + 0.02, pip[1] - 0.12]; tip = [dip[0] + 0.02, dip[1] + 0.15];
      }
      kp[i0] = m; kp[i0 + 1] = pip; kp[i0 + 2] = dip; kp[i0 + 3] = tip;
    }
    if (thumb === 'out') {
      kp[1] = [0.3, -0.3]; kp[2] = [0.55, -0.55]; kp[3] = [0.8, -0.75]; kp[4] = [1.0, -0.9];
    } else if (thumb === 'ok') {
      kp[1] = [0.3, -0.35]; kp[2] = [0.5, -0.55]; kp[3] = [0.55, -0.7];
      kp[4] = [kp[8][0] + 0.03, kp[8][1] + 0.03];   // 拇指尖贴住食指尖
    } else {
      kp[1] = [0.3, -0.35]; kp[2] = [0.45, -0.5]; kp[3] = [0.4, -0.62]; kp[4] = [0.38, -0.75];
    }
    return kp;
  }

  const cases = [
    ['fist', { }],
    ['open', { index: true, middle: true, ring: true, pinky: true, thumb: 'out' }],
    ['victory', { index: true, middle: true }],
    ['pointing', { index: true }],
    ['thumbs_up', { thumb: 'out' }],
    ['ok', { middle: true, ring: true, pinky: true, thumb: 'ok' }],
  ];
  for (const [want, spec] of cases) {
    const got = classifyHand(buildHand(spec));
    check(`合成手 → ${want}`, got.shape === want, `got=${got.shape} fingers=${JSON.stringify(got.fingers)}`);
  }
}

// —— 12. 鼓掌计数（两腕距离的周期）——
console.log('\n[12] 鼓掌');
{
  const chest = (hc) => mkSig({
    armPose: {
      elev_L: 90, elev_R: 90, reach_L: 0.7, reach_R: 0.7, hands_close: hc,
      crossed: false, on_hips: false, open_wide: false, chest_height: true,
    },
  });
  const ae = new ActionEngine();
  let t = 0;
  ae.update(chest(1.4), t);
  ae.update(chest(0.3), t += 200);       // 合掌
  const r = ae.update(chest(1.4), t += 500); // 分开
  check('一次鼓掌计 1', r.reps.clap === 1, `clap=${r.reps.clap}`);
  check('鼓掌门控为真', r.gates.clap === true);

  // 胸前以外（头顶合手）不计数
  const ae2 = new ActionEngine();
  let t2 = 0;
  const overhead = (hc) => mkSig({
    armPose: {
      elev_L: 10, elev_R: 10, reach_L: 0.8, reach_R: 0.8, hands_close: hc,
      crossed: false, on_hips: false, open_wide: false, chest_height: false,
    },
  });
  ae2.update(overhead(1.4), t2);
  ae2.update(overhead(0.3), t2 += 200);
  const r2 = ae2.update(overhead(1.4), t2 += 500);
  check('非胸前高度不计数', r2.reps.clap === 0, `clap=${r2.reps.clap}`);

  // 抱臂时两腕也很近，不能被当成鼓掌
  const crossedSig = (hc) => mkSig({
    armPose: {
      elev_L: 100, elev_R: 100, reach_L: 0.3, reach_R: 0.3, hands_close: hc,
      crossed: true, on_hips: false, open_wide: false, chest_height: true,
    },
  });
  const ae3 = new ActionEngine();
  let t3 = 0;
  ae3.update(crossedSig(1.4), t3);
  ae3.update(crossedSig(0.3), t3 += 200);
  const r3 = ae3.update(crossedSig(1.4), t3 += 500);
  check('抱臂不计鼓掌', r3.reps.clap === 0 && r3.gates.clap === false, `clap=${r3.reps.clap} gate=${r3.gates.clap}`);
}

// —— 13. 可见性门控：看不见的点不能参与计算 ——
console.log('\n[13] 可见性门控');
{
  const withVis = (kp, visMap) => kp.map((p, i) => {
    const name = ['nose', 'shoulder_L', 'shoulder_R', 'elbow_L', 'elbow_R', 'wrist_L', 'wrist_R',
      'hip_L', 'hip_R', 'knee_L', 'knee_R', 'ankle_L', 'ankle_R'][i];
    return visMap[name] !== undefined ? [p[0], p[1], visMap[name]] : p;
  });

  // 踝不可见：leg_vertical 必须为 NaN（否则深蹲门控会拿垃圾坐标判 true）
  const se = new SignalEngine();
  const s = se.update(person(withVis(standKp, { ankle_L: 0.05, ankle_R: 0.05 })), 1000);
  check('踝不可见 → leg_vertical=NaN', Number.isNaN(s.leg_vertical), `leg_vertical=${s.leg_vertical}`);
  const ae = new ActionEngine();
  const r = ae.update({ ...mkSig({ leg_vertical: NaN }), ok: true }, 1000);
  // 腿不可见不再驱动任何计数门控（深蹲已下线），但也不能把 NaN 当成「站/坐」的证据
  check('leg_vertical=NaN → 不判任何姿态', r.postureId === null, `posture=${r.postureId}`);

  // 腕不可见：举手/抱臂/鼓掌都不能成立
  const se2 = new SignalEngine();
  const s2 = se2.update(person(withVis(standKp, { wrist_L: 0.05, wrist_R: 0.05 })), 1000);
  check('腕不可见 → 不算举手', s2.arm.any_raised === false);
  check('腕不可见 → elev=NaN', Number.isNaN(s2.armPose.elev_L), `elev=${s2.armPose.elev_L}`);
  check('腕不可见 → 不算抱臂', s2.armPose.crossed === false);
  check('腕不可见 → 不算鼓掌高度', s2.armPose.chest_height === false);

  // 膝/踝不可见时，2D 膝角不能继续拿漂移坐标算（滤波又会把上一次的值留住）。
  // 这正是「腿被桌子挡住却被判成下蹲」的来源。
  const hiddenLegs = standKp.map((p) => [...p]);
  hiddenLegs[9] = [100, 400, 0]; hiddenLegs[10] = [200, 400, 0];
  hiddenLegs[11] = [40, 380, 0]; hiddenLegs[12] = [360, 380, 0];
  const sHidden = new SignalEngine().update(person(hiddenLegs), 1000);
  check('膝/踝不可见 → knee_pick=NaN', Number.isNaN(sHidden.knee_pick), `knee=${sHidden.knee_pick}`);
  // 肩+髋仍然可信：只判「上半身直立」，不冒充站/坐（legs_visible=false）
  check('膝/踝不可见但肩髋可见 → upper_body=true', sHidden.upper_body === true);
  check('肩髋可见时 legs_visible=false', sHidden.legs_visible === false);
  // 宽框本身不是「不是人」的证据：手臂张开/背身手肘外张/伏在设备上作业都会让 bbox 比高还宽。
  // 躯干明确朝上时仍应判上半身（2026-11-27：b787/变压器素材里这类真实帧曾被整段判成 null）。
  const sWide = new SignalEngine().update({ ...person(hiddenLegs), bbox: [0, 0, 220, 147] }, 1000);
  check('横向大框 + 躯干直立 → upper_body=true', sWide.upper_body === true,
    `bbox=220×147 upper=${sWide.upper_body}`);
  const sTall = new SignalEngine().update({ ...person(hiddenLegs), bbox: [0, 0, 103, 267] }, 1000);
  check('竖长框 → upper_body=true', sTall.upper_body === true,
    `bbox=103×267 upper=${sTall.upper_body}`);

  // 宽框 + 躯干接近水平（髋与肩同高）：这才像「手+设备特写被凑成人」，仍要挡住。
  const flatLegs = hiddenLegs.map((p) => [...p]);
  flatLegs[7] = [92, 100, 1]; flatLegs[8] = [108, 100, 1];   // 髋抬到肩平面 → uprightness≈0
  const sFlatWide = new SignalEngine().update({ ...person(flatLegs), bbox: [0, 0, 220, 147] }, 1000);
  check('横向大框 + 躯干水平 → upper_body=false', sFlatWide.upper_body === false,
    `up=${Number.isFinite(sFlatWide.uprightness) ? sFlatWide.uprightness.toFixed(2) : sFlatWide.uprightness}`);

  // 伏身作业（uprightness≈0.32）：宽框在默认门槛下放行；把 wideMinUpright 收紧到 0.8
  // 后重新挡住——证明这是一个可配置门，而不是写死的特判。
  // 直立度是躯干与竖直方向的 cos，不能只靠拉长躯干来调：髋在肩正下方时恒为 1，
  // 必须把髋横向挪开（dx=120、dy=40 → 40/√(120²+40²)≈0.32）。
  const leanBody = hiddenLegs.map((p) => [...p]);
  leanBody[7] = [160, 140, 1]; leanBody[8] = [280, 140, 1];   // 髋中点 x=220、y=140
  const sLeanWide = new SignalEngine().update({ ...person(leanBody), bbox: [0, 0, 220, 147] }, 1000);
  check('横向大框 + 伏身（up≈0.5）→ upper_body=true', sLeanWide.upper_body === true,
    `up=${sLeanWide.uprightness.toFixed(2)}`);
  const sLeanTight = new SignalEngine({
    signals: { upperBody: { wideMinUpright: 0.8 } },
  }).update({ ...person(leanBody), bbox: [0, 0, 220, 147] }, 1000);
  check('wideMinUpright=0.8 → 同一帧被挡住',
    sLeanTight.upper_body === false, `up=${sLeanTight.uprightness.toFixed(2)}`);
  const aeHidden = new ActionEngine();
  let rHidden = null;
  for (let i = 0; i < 12; i++) rHidden = aeHidden.update(sHidden, 1000 + i * 100);
  check('腿不可见 → 上半身直立（推断），不硬凑站/坐',
    rHidden.postureId === 'upper_upright', `posture=${rHidden.postureId}`);

  // 同一半身构图、躯干明显前倾：判上半身前倾，而不是直立
  const aeLean = new ActionEngine();
  const leanSig = mkSig({ upper_body: true, uprightness: 0.5, knee_pick: NaN, leg_vertical: NaN });
  let rLean = null;
  for (let i = 0; i < 12; i++) rLean = aeLean.update(leanSig, 1000 + i * 100);
  check('上半身构图 + 躯干前倾 → upper_lean', rLean.postureId === 'upper_lean',
    `posture=${rLean.postureId}`);

  // 躯干接近水平（可能是躺卧）时不猜上半身姿态
  const aeLevel = new ActionEngine();
  const levelSig = mkSig({ upper_body: true, uprightness: 0, knee_pick: NaN, leg_vertical: NaN });
  let rLevel = null;
  for (let i = 0; i < 12; i++) rLevel = aeLevel.update(levelSig, 1000 + i * 100);
  check('躯干接近水平 → 不判上半身姿态', rLevel.postureId === null, `posture=${rLevel.postureId}`);
}

// —— 14. 抱臂判定要抗转身 ——
console.log('\n[14] 抱臂抗转身');
{
  // 面朝镜头：被识别者的左手出现在画面右侧（x 更大）
  const facing = (wl, wr) => [
    [100, 50, 1], [110, 100, 1], [90, 100, 1], [115, 150, 1], [85, 150, 1], wl, wr,
    [108, 220, 1], [92, 220, 1], [110, 300, 1], [90, 300, 1], [112, 380, 1], [88, 380, 1],
  ];
  const seA = new SignalEngine();
  const normal = seA.update(person(facing([120, 160, 1], [80, 160, 1])), 1000);
  check('面朝镜头·正常 → 不算抱臂', normal.armPose.crossed === false);

  const seB = new SignalEngine();
  const crossA = seB.update(person(facing([80, 160, 1], [120, 160, 1])), 1000);
  check('面朝镜头·交叉 → 抱臂', crossA.armPose.crossed === true);

  // 背对镜头：被识别者的左手出现在画面左侧（x 更小）
  const back = (wl, wr) => [
    [100, 50, 1], [90, 100, 1], [110, 100, 1], [85, 150, 1], [115, 150, 1], wl, wr,
    [92, 220, 1], [108, 220, 1], [90, 300, 1], [110, 300, 1], [88, 380, 1], [112, 380, 1],
  ];
  const seC = new SignalEngine();
  const backNormal = seC.update(person(back([80, 160, 1], [120, 160, 1])), 1000);
  check('背对镜头·正常 → 不算抱臂', backNormal.armPose.crossed === false);

  const seD = new SignalEngine();
  const backCross = seD.update(person(back([120, 160, 1], [80, 160, 1])), 1000);
  check('背对镜头·交叉 → 抱臂', backCross.armPose.crossed === true);
}

// —— 15. knee_pick 单侧无效时回退 ——
console.log('\n[15] knee_pick 回退');
{
  // 左腿三点重合 → 左膝角 NaN；右腿正常
  const brokenLeft = [
    [100, 50, 1],
    [90, 100, 1], [110, 100, 1],
    [85, 150, 1], [115, 150, 1],
    [80, 200, 1], [120, 200, 1],
    [92, 220, 1], [108, 220, 1],
    [92, 220, 1], [110, 300, 1],   // 左膝 = 左髋（重合）
    [92, 220, 1], [112, 380, 1],   // 左踝也重合
  ];
  const se = new SignalEngine();
  const s = se.update(person(brokenLeft), 1000);
  check('左膝无效 → knee_pick 取右腿', s.knee_side === 'R' && Number.isFinite(s.knee_pick),
    `side=${s.knee_side} knee=${Number.isFinite(s.knee_pick) ? s.knee_pick.toFixed(1) : 'NaN'}`);
}

// —— 16. 手部结果映射（handedness 缺失不能默认成右手）——
console.log('\n[16] 手部结果映射');
{
  const mkResult = (handednesses) => ({
    landmarks: [Array.from({ length: 21 }, (_, i) => ({ x: i * 0.01, y: i * 0.02, z: 0 }))],
    handednesses,
  });

  const left = toHands(mkResult([[{ categoryName: 'Left', score: 0.91 }]]), 1000, 1000);
  check('Left 原样映射', left.length === 1 && left[0].handedness === 'Left', `got=${left[0]?.handedness}`);
  check('score 透传', Math.abs(left[0].score - 0.91) < 1e-6);
  check('kp 换算成像素', Math.abs(left[0].kp[1][0] - 10) < 1e-6 && Math.abs(left[0].kp[1][1] - 20) < 1e-6);
  check('scale = 腕↔中指MCP 距离', Math.abs(left[0].scale - Math.hypot(90, 180)) < 1e-6, `scale=${left[0].scale.toFixed(1)}`);

  const right = toHands(mkResult([[{ categoryName: 'Right', score: 0.8 }]]), 1000, 1000);
  check('Right 原样映射', right[0].handedness === 'Right');

  const missing = toHands(mkResult(undefined), 1000, 1000);
  check('handedness 缺失 → unknown', missing[0].handedness === 'unknown', `got=${missing[0].handedness}`);

  const empty = toHands({ landmarks: [[{ x: 0, y: 0 }]] }, 1000, 1000);
  check('点数不足 21 的手被跳过', empty.length === 0);
}

// —— 17. 三维夹角 + 3D 抬臂角（抗俯仰）——
console.log('\n[17] 3D 信号');
{
  check('3D 直角', near(angleDeg3([1, 0, 0], [0, 0, 0], [0, 1, 0]), 90));
  check('3D 零向量返回 NaN', Number.isNaN(angleDeg3([0, 0, 0], [0, 0, 0], [1, 0, 0])));

  // 带 world 的站姿：手臂自然下垂（腕在肩下方），3D 抬臂角应接近 180°
  const withWorld = (kp, world) => ({ ...person(kp), kp_world: world });
  const mkW = (over = {}) => {
    const w = new Array(33).fill(null).map(() => ({ x: 0, y: 0, z: 0 }));
    const set = (i, x, y, z) => { w[i] = { x, y, z }; };
    // 躯干：hip 在 y=0，肩在 y=-0.48（世界坐标 y 向下为正）
    set(23, -0.1, 0, 0); set(24, 0.1, 0, 0);
    set(11, -0.16, -0.48, 0); set(12, 0.16, -0.48, 0);
    set(0, 0, -0.62, 0);
    // 左臂自然下垂：腕在肩正下方
    set(13, -0.2, -0.25, 0); set(15, -0.2, 0.05, 0);
    // 右臂举起：腕在肩正上方
    set(14, 0.2, -0.75, 0); set(16, 0.2, -1.05, 0);
    for (const [k, v] of Object.entries(over)) set(Number(k), v[0], v[1], v[2]);
    return w.map((p) => [p.x, p.y, p.z]);
  };
  const se = new SignalEngine();
  const s = se.update(withWorld(standKp, mkW()), 1000);
  check('有 world → has_world=true', s.armPose.has_world === true);
  check('自然下垂 3D 抬臂角 ≈180°', near(s.armPose.elev_torso_L, 180, 20), `L=${s.armPose.elev_torso_L.toFixed(0)}`);
  check('举起 3D 抬臂角 ≈0°', near(s.armPose.elev_torso_R, 0, 20), `R=${s.armPose.elev_torso_R.toFixed(0)}`);
  check('右臂举起 → raised3d_R', s.arm.raised3d_R === true);
  check('左臂下垂 → 不 raised3d_L', s.arm.raised3d_L === false);

  // 逐侧、逐信号回退：world 存在，但举起那只手的腕部世界点无效 → 该侧退回 2D。
  // 之前只看 has_world，这种帧会把举手整个丢掉。
  const raisedKp = standKp.map((p) => [...p]);
  raisedKp[5] = [80, 20, 1];                       // 左手腕举到肩上方（2D 判定为举起）
  const sBroken = new SignalEngine().update(withWorld(raisedKp, mkW({ 15: [NaN, NaN, NaN] })), 1000);
  check('3D 无效（NaN）→ 逐侧退回 2D 举手',
    sBroken.arm.raised_sel_L === true && sBroken.arm.raised_L === true,
    `sel=${sBroken.arm.raised_sel_L} 2d=${sBroken.arm.raised_L}`);
  const sValid = new SignalEngine().update(withWorld(raisedKp, mkW()), 1000);
  check('3D 有效且判定未举起 → 以 3D 为准（不退回 2D）',
    sValid.arm.raised_sel_L === false, `sel=${sValid.arm.raised_sel_L} 3d=${sValid.arm.raised3d_L}`);

  // 没有 world 时不崩，has_world=false，下游退回 2D
  const se2 = new SignalEngine();
  const s2 = se2.update(person(standKp), 1000);
  check('无 world → has_world=false', s2.armPose.has_world === false);
  check('无 world → 3D 抬臂角 NaN', Number.isNaN(s2.armPose.elev_torso_L));
}

// —— 18. 手在头部附近 ——
console.log('\n[18] 手在头部');
{
  const base = (wl, wr) => [
    [100, 50, 1],
    [90, 100, 1], [110, 100, 1],
    [85, 150, 1], [115, 150, 1],
    wl, wr,
    [92, 220, 1], [108, 220, 1],
    [90, 300, 1], [110, 300, 1],
    [88, 380, 1], [112, 380, 1],
  ];
  const se = new SignalEngine();
  // 腕贴近鼻尖（鼻在 [100,50]，scale≈120，阈值 0.85·scale≈102px）
  const near2 = se.update(person(base([120, 60, 1], [110, 210, 1])), 1000);
  check('腕贴近鼻尖 → head_near_L', near2.arm.head_near_L === true,
    `reach=${near2.armPose.reach_head_L?.toFixed(2)}`);
  check('另一只手自然下垂 → 不 head_near_R', near2.arm.head_near_R === false);

  const se2 = new SignalEngine();
  const far = se2.update(person(base([80, 210, 1], [120, 210, 1])), 1000);
  check('手在髋旁 → 不在头部', far.arm.head_near_L === false);

  // 走路时手臂前摆经过脸前：腕离鼻尖不远，但明显低于肩 → 不能算「手在头部」
  const se3 = new SignalEngine();
  const swing = se3.update(person(base([105, 150, 1], [95, 210, 1])), 1000);
  check('走路前摆（腕低于肩）→ 不算手在头部', swing.arm.head_near_R === false,
    `reach=${swing.armPose.reach_head_R?.toFixed(2)}`);
}

// —— 18b. 双手高举 ——
console.log('\n[18b] 双手高举');
{
  const both = (wl, wr) => [
    [100, 50, 1],
    [90, 100, 1], [110, 100, 1],
    [85, 150, 1], [115, 150, 1],
    wl, wr,
    [92, 220, 1], [108, 220, 1],
    [90, 300, 1], [110, 300, 1],
    [88, 380, 1], [112, 380, 1],
  ];
  const mkSig = (o = {}) => ({
    ok: true, knee_pick: 170, elbow_pick: 170, uprightness: 0.95, leg_vertical: 1.3,
    arm: { any_raised: true, raised_L: true, raised_R: true, raised3d_L: true, raised3d_R: true, head_near_L: false, head_near_R: false },
    armPose: {
      elev_L: 10, elev_R: 10, elev_torso_L: 10, elev_torso_R: 10,
      reach_L: 0.6, reach_R: 0.6, hands_close: 2.0,
      crossed: false, on_hips: false, open_wide: false, chest_height: false, has_world: false,
    },
    wave: { L: 0, R: 0, amp: 0 },
    ...o,
  });

  const ae = new ActionEngine();
  let t = 0;
  let r = null;
  for (let i = 0; i < 8; i++) r = ae.update(mkSig(), t += 100);
  check('双臂都举起 → bothHandsUp', r.flags.bothHandsUp === true);
  check('双臂都举起 → 逐侧都成立', r.flags.armRaisedL === true && r.flags.armRaisedR === true);

  // 只举一只手不算双手高举
  const ae2 = new ActionEngine();
  let t2 = 0;
  let r2 = null;
  for (let i = 0; i < 8; i++) {
    r2 = ae2.update(mkSig({
      arm: { any_raised: true, raised_L: true, raised_R: false, raised3d_L: true, raised3d_R: false, head_near_L: false, head_near_R: false },
    }), t2 += 100);
  }
  check('只举一手 → 不算双手高举', r2.flags.bothHandsUp === false);
  check('只举一手 → 仍算举手', r2.flags.armRaised === true);
  check('只举左手 → 逐侧 flag 指向左手',
    r2.flags.armRaisedL === true && r2.flags.armRaisedR === false);
}

// —— 19. 手势抗抖（连续帧才切换）——
console.log('\n[19] 手势去抖');
{
  const st = new HandShapeStabilizer({ streak: 3, keepMs: 250 });
  check('首帧不切换', st.update('open', 0) === 'unknown');
  check('第 2 帧不切换', st.update('open', 100) === 'unknown');
  check('第 3 帧切换', st.update('open', 200) === 'open');

  // 单帧误判不能把稳定手势打掉
  check('单帧异常保持原手势', st.update('victory', 300) === 'open');
  check('异常消失仍是原手势', st.update('open', 400) === 'open');

  // 连续 3 帧新手势才切换
  st.update('victory', 500);
  st.update('victory', 600);
  check('新手势连续 3 帧 → 切换', st.update('victory', 700) === 'victory');

  // 判不出来时短暂保持，超过 keepMs 才清空
  check('判不出来短时保持', st.update('unknown', 800) === 'victory');
  check('超过 keepMs 清空', st.update('unknown', 1100) === 'unknown');
}

// —— 20. 新手势 / 朝向 / 张开度 ——
console.log('\n[20] 手部信号扩展');
{
  function buildHand({ index = false, middle = false, ring = false, pinky = false, thumb = 'in' }) {
    const mcp = { index: [0.35, -1.0], middle: [0.05, -1.05], ring: [-0.25, -1.0], pinky: [-0.5, -0.85] };
    const base = { index: 5, middle: 9, ring: 13, pinky: 17 };
    const ext = { index, middle, ring, pinky };
    const kp = new Array(21).fill(null);
    kp[0] = [0, 0];
    for (const f of ['index', 'middle', 'ring', 'pinky']) {
      const m = mcp[f];
      const i0 = base[f];
      let pip, dip, tip;
      if (ext[f]) {
        pip = [m[0], m[1] - 0.35]; dip = [m[0], m[1] - 0.6]; tip = [m[0], m[1] - 0.85];
      } else {
        pip = [m[0], m[1] - 0.25]; dip = [pip[0] + 0.02, pip[1] - 0.12]; tip = [dip[0] + 0.02, dip[1] + 0.15];
      }
      kp[i0] = m; kp[i0 + 1] = pip; kp[i0 + 2] = dip; kp[i0 + 3] = tip;
    }
    if (thumb === 'out') {
      kp[1] = [0.3, -0.3]; kp[2] = [0.55, -0.55]; kp[3] = [0.8, -0.75]; kp[4] = [1.0, -0.9];
    } else {
      kp[1] = [0.3, -0.35]; kp[2] = [0.45, -0.5]; kp[3] = [0.4, -0.62]; kp[4] = [0.38, -0.75];
    }
    return kp;
  }

  check('拇指+食指 → 手枪', classifyHand(buildHand({ index: true, thumb: 'out' })).shape === 'gun');
  check('食指+小指 → 摇滚', classifyHand(buildHand({ index: true, pinky: true })).shape === 'rock');
  check('手枪不比竖拇指误命中', classifyHand(buildHand({ index: true, thumb: 'out' })).shape !== 'thumbs_up');

  // 朝向：手掌正对镜头 vs 侧对
  const flat = buildHand({ index: true, middle: true, ring: true, pinky: true, thumb: 'out' });
  const o = handOrientation(flat);
  check('张开手 → 有朝向标量', Number.isFinite(o.side));
  check('朝向含 facing 字段', ['front', 'edge'].includes(o.facing), `facing=${o.facing}`);

  // 张开度：食指与小指的扇开夹角。用「真实握拳」几何——蜷进掌心，指尖收向腕部
  const openHand = buildHand({ index: true, middle: true, ring: true, pinky: true, thumb: 'out' });
  const fistHand = buildHand({});
  // 握拳：把四点指尖收拢到掌心（腕上方一点），这是真实握拳的样子
  const palm = [0, -0.55];
  for (const tip of [8, 12, 16, 20]) {
    fistHand[tip] = [palm[0] + (fistHand[tip][0] - palm[0]) * 0.15, palm[1] + (fistHand[tip][1] - palm[1]) * 0.15];
  }
  const spreadOpen = spreadRatio(openHand);
  const spreadFist = spreadRatio(fistHand);
  check('张开手比握拳扇开更大', spreadOpen > spreadFist, `open=${spreadOpen}° fist=${spreadFist}°`);

  // toHands 要透传新字段
  const res = toHands({
    landmarks: [Array.from({ length: 21 }, (_, i) => ({ x: i * 0.01, y: i * 0.02, z: 0 }))],
    handednesses: [[{ categoryName: 'Left', score: 0.9 }]],
  }, 1000, 1000);
  check('toHands 含 orient', !!res[0].orient);
  check('toHands 含 spread', Number.isFinite(res[0].spread));
}

// —— 21. 回归：代码审查发现 ——
console.log('\n[21] 回归（审查修复）');
{
  // 21.1 叉腰：肘被遮挡时不能因为"测不出"就否定真叉腰
  const mk = (elbow, vis) => [
    [100, 50, 1],
    [90, 100, 1], [110, 100, 1],
    [elbow[0], elbow[1], vis], [140, 165, 1],
    [95, 215, 1], [105, 215, 1],
    [92, 220, 1], [108, 220, 1],
    [90, 300, 1], [110, 300, 1],
    [88, 380, 1], [112, 380, 1],
  ];
  const hipsVisible = new SignalEngine().update(person(mk([60, 165], 1)), 1000);
  check('真叉腰（肘可见）→ on_hips', hipsVisible.armPose.on_hips === true);
  // 左肘被遮挡且坐标漂到中线：不能因此判成"不是叉腰"
  const hipsOccluded = new SignalEngine().update(person(mk([95, 180], 0.1)), 1000);
  check('真叉腰但肘被遮挡 → 仍判叉腰（不因测不出而否定）',
    hipsOccluded.armPose.on_hips === true);

  // 21.2 举手/挥手一致性：挥手必须蕴含举手（同一套 2D/3D 选择）
  const mkSig = (o = {}) => ({
    ok: true, knee_pick: 170, elbow_pick: 170, uprightness: 0.95, leg_vertical: 1.3,
    arm: {
      any_raised: true, any_raised3d: false, raised_L: true, raised_R: true,
      raised3d_L: false, raised3d_R: false, head_near_L: false, head_near_R: false,
    },
    armPose: {
      elev_L: 170, elev_R: 170, elev_torso_L: 95, elev_torso_R: 95,
      reach_L: 0.6, reach_R: 0.6, hands_close: 2.0,
      crossed: false, on_hips: false, open_wide: false, chest_height: false, has_world: true,
    },
    wave: { L: 4, R: 0, amp: 0.6 },
    ...o,
  });
  const ae = new ActionEngine();
  let t = 0; let r = null;
  for (let i = 0; i < 8; i++) r = ae.update(mkSig(), t += 100);
  check('3D 未举手 + 2D 举手 → armRaised=false（以 3D 为准）', r.flags.armRaised === false);
  check('挥手也以 3D 为准 → waving=false（不再出现挥手不举手）', r.flags.waving === false);

  // 3D 也举手时，挥手正常成立
  const ae2 = new ActionEngine();
  let t2 = 0; let r2 = null;
  for (let i = 0; i < 8; i++) {
    r2 = ae2.update(mkSig({
      arm: {
        any_raised: true, any_raised3d: true, raised_L: true, raised_R: true,
        raised3d_L: true, raised3d_R: true, head_near_L: false, head_near_R: false,
      },
      armPose: { ...mkSig().armPose, elev_torso_L: 10, elev_torso_R: 10 },
    }), t2 += 100);
  }
  check('3D 举手 + 挥手 → 两者都成立', r2.flags.armRaised === true && r2.flags.waving === true);

  // 21.3 手势去抖：连续 streak 次命中才切换，但 unknown 跳过、不清零
  const st = new HandShapeStabilizer({ streak: 3, keepMs: 1000 });
  const feed = (seq) => seq.map((sh) => st.update(sh, (feed.t += 100)));
  feed.t = 0;
  check('攒够 3 次命中才切换', JSON.stringify(feed(['open', 'open', 'open']))
    === JSON.stringify(['unknown', 'unknown', 'open']));
  check('交替手势不切换（防「张开→剪刀手」来回闪）',
    JSON.stringify(feed(['victory', 'open', 'victory', 'open', 'victory', 'open']))
    === JSON.stringify(['open', 'open', 'open', 'open', 'open', 'open']));
  const st3 = new HandShapeStabilizer({ streak: 3, keepMs: 1000 });
  let t3 = 0;
  const f3 = (seq) => seq.map((sh) => st3.update(sh, (t3 += 100)));
  f3(['open', 'open', 'open']);
  check('unknown 跳过、不清零：fist,fist,unknown,fist 仍能切换',
    JSON.stringify(f3(['fist', 'fist', 'unknown', 'fist']))
    === JSON.stringify(['open', 'open', 'open', 'fist']));
  const st4 = new HandShapeStabilizer({ streak: 3, keepMs: 1000 });
  let t4 = 0;
  const f4 = (seq) => seq.map((sh) => st4.update(sh, (t4 += 100)));
  f4(['open', 'open', 'open']);
  check('换成另一个手势才清零：fist,fist,open,fist 不切换',
    JSON.stringify(f4(['fist', 'fist', 'open', 'fist']))
    === JSON.stringify(['open', 'open', 'open', 'open']));

  // keepMs 过期时连半途候选一起丢弃：换手势攒到一半被打断，要重新攒满
  const st5 = new HandShapeStabilizer({ streak: 3, keepMs: 250 });
  st5.update('open', 0); st5.update('open', 100); st5.update('open', 200);
  st5.update('fist', 300); st5.update('fist', 400);   // 候选 fist 计 2
  check('keepMs 超时清空结果并丢弃半途候选', st5.update('unknown', 700) === 'unknown');
  check('候选丢弃后单帧不切换', st5.update('fist', 800) === 'unknown');

  // 冷启动时 last 恒为 unknown，半途候选也必须按 keepMs 过期（不能跨长间隔存活）
  const st6 = new HandShapeStabilizer({ streak: 3, keepMs: 250 });
  check('冷启动积累两帧不切换',
    st6.update('open', 0) === 'unknown' && st6.update('open', 100) === 'unknown');
  check('冷启动长间隔后单帧不切换（候选已过期）',
    st6.update('unknown', 5000) === 'unknown' && st6.update('open', 5100) === 'unknown');

  // 手完全没检出时管线不会调用 update()：中间没有 unknown 帧，候选同样必须按期过期。
  // 这一条覆盖真实链路的静默间隔（classifyHandsByTrack 只遍历本帧检出的手）。
  const st7 = new HandShapeStabilizer({ streak: 3, keepMs: 250 });
  check('无推帧的长间隔：重新检出的首帧先过期',
    st7.update('open', 0) === 'unknown' && st7.update('open', 100) === 'unknown'
      && st7.update('open', 5000) === 'unknown');
  check('无推帧的长间隔：候选从 1 重新计数',
    st7.update('open', 5100) === 'unknown' && st7.update('open', 5200) === 'open');

  // keepMs 内 unknown 保持原手势，超过则清空
  const st2 = new HandShapeStabilizer({ streak: 3, keepMs: 250 });
  st2.update('fist', 0); st2.update('fist', 100); st2.update('fist', 200);
  check('keepMs 内 unknown 保持上一手势', st2.update('unknown', 400) === 'fist');
  check('超 keepMs 的 unknown 清空', st2.update('unknown', 600) === 'unknown');

  // 21.4 visMin 参数真的影响滤波门控
  const lowVis = new SignalEngine({ signals: { visMin: 0.95 } });
  const s = lowVis.update(person(withVis0(standKp, 0.5)), 1000);
  check('visMin 提高后低可见点被当作不可见', Number.isNaN(s.leg_vertical) || Number.isNaN(s.uprightness),
    `leg=${s.leg_vertical} up=${s.uprightness}`);
}

function withVis0(kp, v) {
  return kp.map((p) => [p[0], p[1], v]);
}

// —— 22. 拿取 / 伸手 / 持物 / 指向 ——
console.log('\n[22] 拿取与手臂扩展');
{
  const mkSig = (o = {}) => ({
    ok: true, knee_pick: 170, elbow_pick: 170, uprightness: 0.95, leg_vertical: 1.3,
    arm: {
      any_raised: false, any_raised3d: false, raised_L: false, raised_R: false,
      raised3d_L: false, raised3d_R: false, head_near_L: false, head_near_R: false,
    },
    armPose: {
      elev_L: 90, elev_R: 170, elev_torso_L: 90, elev_torso_R: 170,
      reach_L: 1.6, reach_R: 0.84, reach_head_L: 2, reach_head_R: 2,
      hands_close: 2.0, crossed: false, on_hips: false, open_wide: false,
      chest_height: false, has_world: false,
      extend_L: true, extend_R: false, azimuth_L: 0, azimuth_R: 170,
      arm_front_L: true, arm_front_R: false, arm_side_L: false, arm_side_R: false,
    },
    wave: { L: 0, R: 0, amp: 0 },
    ...o,
  });
  const hands = (l, r) => ({ L: l, R: r });

  // 伸手：臂伸出 + 手张开
  const ae = new ActionEngine();
  let t = 0; let r;
  for (let i = 0; i < 5; i++) r = ae.update(mkSig(), t += 100, hands('open', null));
  check('臂伸出 + 手张开 → 伸手', r.flags.reaching === true);

  // 握着拳时不叫「伸手」（那是持物/拿取）
  const ae2 = new ActionEngine();
  let t2 = 0; let r2;
  for (let i = 0; i < 5; i++) r2 = ae2.update(mkSig(), t2 += 100, hands('fist', null));
  check('臂伸出但握拳 → 不算伸手', r2.flags.reaching === false);
  check('臂伸出但握拳 → 不算持物（臂伸太远）', r2.flags.carrying === false);
  check('握拳不算指向', r2.flags.pointing === false);

  // 持物：手闭合 + 臂没伸出
  const ae3 = new ActionEngine();
  let t3 = 0; let r3;
  const carried = mkSig({
    armPose: {
      ...mkSig().armPose,
      reach_L: 0.9, extend_L: false, elev_L: 160,
      arm_front_L: false, arm_side_L: false,
    },
  });
  for (let i = 0; i < 6; i++) r3 = ae3.update(carried, t3 += 100, hands('fist', null));
  check('手闭合 + 臂未伸出 → 持物', r3.flags.carrying === true);

  // 手张开不叫持物（持物要求握拳/OK，张开是伸手的语义）
  const ae3b = new ActionEngine();
  let t3b = 0; let r3b;
  for (let i = 0; i < 6; i++) r3b = ae3b.update(carried, t3b += 100, hands('open', null));
  check('手张开 + 臂未伸出 → 不算持物', r3b.flags.carrying === false);

  // 指向：臂伸出 + 朝向水平
  const ae4 = new ActionEngine();
  let t4 = 0; let r4;
  for (let i = 0; i < 6; i++) r4 = ae4.update(mkSig(), t4 += 100, hands('pointing', null));
  check('臂伸出 + 指示手势 → 指向', r4.flags.pointing === true);
  check('指方向手型 → 不算伸手（两者互斥）', r4.flags.reaching === false);
  check('逐侧 flag 指向左手', r4.flags.pointingL === true && r4.flags.pointingR === false);

  // 张开手掌 + 臂伸出：是伸手，不是指向（以前手型不分，两者会同时亮）
  const ae4b = new ActionEngine();
  let t4b = 0; let r4b;
  for (let i = 0; i < 6; i++) r4b = ae4b.update(mkSig(), t4b += 100, hands('open', null));
  check('张开手掌 → 不算指向', r4b.flags.pointing === false);
  check('张开手掌 → 伸手成立', r4b.flags.reaching === true);
  check('逐侧 flag 指向左手（伸手）',
    r4b.flags.reachingL === true && r4b.flags.reachingR === false);

  // 手型与左右侧必须绑定：左臂前伸 + 左手张开，右手（另一侧）指方向但右臂不是前/侧平举
  // → 不能拿右手的指向手型去点亮左臂的「指向」。
  const mixed = mkSig({
    armPose: {
      ...mkSig().armPose,
      extend_R: true, reach_R: 1.6,
      arm_front_L: true, arm_front_R: false, arm_side_L: false, arm_side_R: false,
    },
  });
  const ae4c = new ActionEngine();
  let t4c = 0; let r4c;
  for (let i = 0; i < 6; i++) r4c = ae4c.update(mixed, t4c += 100, hands('open', 'pointing'));
  check('手型与手臂同侧才判指向', r4c.flags.pointing === false, `pointing=${r4c.flags.pointing}`);

  // 拿取 = 伸手 → 合手，两次条件都成立才计 1
  const ae5 = new ActionEngine();
  let t5 = 0; let r5;
  for (let i = 0; i < 6; i++) r5 = ae5.update(mkSig(), t5 += 100, hands('open', null));   // 伸手
  for (let i = 0; i < 6; i++) r5 = ae5.update(mkSig(), t5 += 100, hands('fist', null));   // 合手
  check('伸手 → 合手 → 计 1 次拿取', r5.reps.grasp === 1, `grasp=${r5.reps.grasp}`);
  check('拿取相位回到起点', r5.repPhase.grasp === 'reach' || r5.repPhase.grasp === 'grasp'
    || r5.repPhase.grasp === 'idle', `phase=${r5.repPhase.grasp}`);

  // 直接合手（没有先伸手）不算拿取
  const ae6 = new ActionEngine();
  let t6 = 0; let r6;
  for (let i = 0; i < 10; i++) r6 = ae6.update(mkSig(), t6 += 100, hands('fist', null));
  check('没有先伸手就合手 → 不计拿取', r6.reps.grasp === 0, `grasp=${r6.reps.grasp}`);

  // 伸手后超时没合手 → 状态机复位，之后合手也不计
  const ae7 = new ActionEngine();
  let t7 = 0; let r7;
  for (let i = 0; i < 5; i++) r7 = ae7.update(mkSig(), t7 += 100, hands('open', null));
  t7 += 3000;   // 超过 reachToGraspMs
  for (let i = 0; i < 5; i++) r7 = ae7.update(mkSig(), t7 += 100, hands('fist', null));
  check('伸手后超时再合手 → 不计拿取', r7.reps.grasp === 0, `grasp=${r7.reps.grasp}`);

  // 手部未检出时，所有依赖手的动作都不成立（不能把"没检出"当"手是空的"）
  const ae8 = new ActionEngine();
  let t8 = 0; let r8;
  for (let i = 0; i < 8; i++) r8 = ae8.update(mkSig(), t8 += 100, null);
  check('无手部数据 → 不判伸手', r8.flags.reaching === false);
  check('无手部数据 → 不判持物', r8.flags.carrying === false);
  check('无手部数据 → 不判拿取', r8.reps.grasp === 0);

  // 拿取完成后松开一瞬又合上：signals.grasp.releaseMs=200 内不能多计一次
  const aeG = new ActionEngine();
  let tG = 0; let rG;
  for (let i = 0; i < 6; i++) rG = aeG.update(mkSig(), tG += 100, hands('open', null));
  for (let i = 0; i < 6; i++) rG = aeG.update(mkSig(), tG += 100, hands('fist', null));
  check('拿取计数建立', rG.reps.grasp === 1, `grasp=${rG.reps.grasp}`);
  rG = aeG.update(mkSig(), tG += 100, hands('open', null));    // 只松开 1 帧
  for (let i = 0; i < 3; i++) rG = aeG.update(mkSig(), tG += 100, hands('fist', null));
  check('松开不足 releaseMs 就合上 → 不计第二次', rG.reps.grasp === 1, `grasp=${rG.reps.grasp}`);
  for (let i = 0; i < 3; i++) rG = aeG.update(mkSig(), tG += 100, hands('open', null)); // 持续张开
  for (let i = 0; i < 3; i++) rG = aeG.update(mkSig(), tG += 100, hands('fist', null));
  check('持续张开满 releaseMs 后再合手 → 计第二次', rG.reps.grasp === 2, `grasp=${rG.reps.grasp}`);

  // 手必须和伸出的那条臂对应：左臂伸出但左手未检出，右手在身侧张开，
  // 不能拿右手的状态去判「伸手」/「指向」。
  const ae8b = new ActionEngine();
  let t8b = 0; let r8b;
  for (let i = 0; i < 6; i++) r8b = ae8b.update(mkSig(), t8b += 100, hands(null, 'open'));
  check('另一侧手张开不能替伸出的手判定伸手', r8b.flags.reaching === false);
  check('另一侧手张开不能替伸出的手判定指向', r8b.flags.pointing === false);
  const ae8c = new ActionEngine();
  let t8c = 0; let r8c;
  for (let i = 0; i < 6; i++) r8c = ae8c.update(mkSig(), t8c += 100, hands('open', 'fist'));
  check('伸出侧手张开 + 另一侧握拳 → 仍算伸手', r8c.flags.reaching === true);

  // 前平举 / 侧平举
  const frontSig = mkSig({
    armPose: { ...mkSig().armPose, arm_front_L: true, arm_side_L: false },
  });
  const ae9 = new ActionEngine();
  let t9 = 0; let r9;
  for (let i = 0; i < 5; i++) r9 = ae9.update(frontSig, t9 += 100, hands('open', null));
  check('方位角在正前方 → 前平举', r9.flags.armFront === true);
  check('方位角在正前方 → 不是侧平举', r9.flags.armSide === false);

  // 走路摆臂的瞬时命中：一帧真、随后恢复，不能闪出「前平举」
  const ae10 = new ActionEngine();
  let t10 = 0; let r10;
  r10 = ae10.update(frontSig, t10 += 100, hands('open', null));
  r10 = ae10.update(mkSig(), t10 += 100, hands('open', null));
  check('前平举瞬时命中不输出（需保持 300ms）', r10.flags.armFront === false);
}

// —— 23. PhaseSequence 原语（拿取状态机的地基）——
console.log('\n[23] PhaseSequence');
{
  const seq = new PhaseSequence(['reach', 'grasp'], { minPhaseMs: 100, maxPhaseMs: 1000, completeAt: 'grasp' });
  check('初始在阶段 0', seq.phase === 'reach');
  seq.update('reach', 0);
  check('阶段内不前进', seq.phase === 'reach' && seq.count === 0);
  const a = seq.update('grasp', 50);
  check('未满 minPhaseMs 不前进', a.phase === 'reach', `phase=${a.phase}`);
  const b = seq.update('grasp', 200);
  check('满 minPhaseMs 且进入终态 → 完成一次', b.count === 1 && b.completed === true, `count=${b.count}`);
  check('完成后回到第一阶段', b.phase === 'reach');

  // 超时复位：一直停在 reach 不动，超过 maxPhaseMs 后要能被新一轮识别
  const seq2 = new PhaseSequence(['reach', 'grasp'], { minPhaseMs: 100, maxPhaseMs: 500, completeAt: 'grasp' });
  seq2.update('reach', 0);
  seq2.update('reach', 600);      // 超时
  const c = seq2.update('grasp', 800);
  check('超时复位后重新伸手→合手仍能完成', c.phase === 'reach', `phase=${c.phase}`);

  // 乱序不前进
  const seq3 = new PhaseSequence(['reach', 'grasp'], { minPhaseMs: 0, maxPhaseMs: 2000, completeAt: 'grasp' });
  seq3.update('reach', 0);
  const d = seq3.update(null, 100);
  check('观察到 null 不前进', d.count === 0);

  // releaseMs：完成后必须连续看到第一阶段足够久才解除闭锁（防松开一瞬又合上多计）
  const seq4 = new PhaseSequence(['reach', 'grasp'], {
    minPhaseMs: 0, maxPhaseMs: 5000, completeAt: 'grasp', releaseMs: 200,
  });
  seq4.update('reach', 0);
  const e1 = seq4.update('grasp', 100);
  check('releaseMs 前：先完成一次', e1.count === 1);
  seq4.update('reach', 200);                    // 张开 1 帧
  const e2 = seq4.update('grasp', 300);         // 又合上：不能算下一次
  check('releaseMs 内重新合手 → 不计数', e2.count === 1, `count=${e2.count}`);
  seq4.update('reach', 400);                    // 重新张开
  seq4.update('reach', 500);                    // 只过了 100ms
  const e3 = seq4.update('grasp', 600);
  check('连续张开不足 releaseMs → 仍不计数', e3.count === 1, `count=${e3.count}`);
  seq4.update('reach', 700);                    // 重新开始计时
  seq4.update('reach', 800);
  seq4.update('reach', 900);                    // 700→900 连续张开 200ms ≥ releaseMs
  const e4 = seq4.update('grasp', 1000);
  check('连续张开满 releaseMs → 允许下一次', e4.count === 2, `count=${e4.count}`);

  // 时间基从 0 开始：releaseSince 不能用 0 当「未开始」的哨兵
  const seq0 = new PhaseSequence(['reach', 'grasp'], {
    minPhaseMs: 0, maxPhaseMs: 5000, completeAt: 'grasp', releaseMs: 200,
  });
  seq0.update('reach', 0);
  seq0.update('grasp', 100);
  seq0.update('reach', 200);
  const g0 = seq0.update('grasp', 250);
  check('ts 从 0 起也不把 releaseSince=0 当已满', g0.count === 1, `count=${g0.count}`);
  seq0.update('reach', 300);
  seq0.update('reach', 400);
  seq0.update('reach', 500);
  const g1 = seq0.update('grasp', 600);
  check('ts 从 0 起连续张开满 releaseMs 仍能再计', g1.count === 2, `count=${g1.count}`);

  // 默认 releaseMs=0：单帧张开即可重新开始（旧行为逐位不变）
  const seq5 = new PhaseSequence(['reach', 'grasp'], { minPhaseMs: 0, maxPhaseMs: 5000, completeAt: 'grasp' });
  seq5.update('reach', 0);
  seq5.update('grasp', 100);
  seq5.update('reach', 200);
  const f = seq5.update('grasp', 300);
  check('releaseMs=0 保持旧行为：张开 1 帧即可再计', f.count === 2, `count=${f.count}`);
}

// —— 24. 前平举 / 侧平举：方位角必须配「手臂接近水平」——
console.log('\n[24] 平举方位');
{
  // 2D 腕点放在肩高度：平举时腕与肩同高，这是真实投影的几何关系；
  // 旧的合成数据把腕放在 y=200（髋旁），和 world 里「水平前伸」自相矛盾。
  const kp = [
    [100, 50, 1],
    [90, 100, 1], [110, 100, 1],
    [85, 150, 1], [115, 150, 1],
    [80, 100, 1], [120, 100, 1],
    [92, 220, 1], [108, 220, 1],
    [90, 300, 1], [110, 300, 1],
    [88, 380, 1], [112, 380, 1],
  ];
  const mkWorld = (wristL, wristR) => {
    const w = new Array(33).fill(null).map(() => [0, 0, 0]);
    w[23] = [-0.1, 0, 0]; w[24] = [0.1, 0, 0];
    w[11] = [-0.16, -0.48, 0]; w[12] = [0.16, -0.48, 0];
    w[0] = [0, -0.62, 0];
    w[13] = [-0.25, -0.4, 0]; w[15] = wristL;
    w[14] = [0.25, -0.4, 0]; w[16] = wristR;
    return w;
  };
  const person2 = (world) => ({ kp, kp_world: world, kp_raw: [], bbox: [0, 0, 1, 1], scale: 120, score: 0.92 });

  // 自然下垂：腕在肩正下方 → 水平分量≈0，方位角无意义
  const hang = new SignalEngine().update(person2(mkWorld([-0.16, 0.0, 0], [0.16, 0.0, 0])), 1000);
  check('自然下垂 → 不算前平举', hang.armPose.arm_front_L === false,
    `elev_torso=${hang.armPose.elev_torso_L?.toFixed(0)}`);
  check('自然下垂 → 不算侧平举', hang.armPose.arm_side_L === false);

  // 侧平举：臂水平、朝正侧方（x 方向外展）
  const side = new SignalEngine().update(person2(mkWorld([-0.62, -0.48, 0], [0.62, -0.48, 0])), 1000);
  check('水平侧展 → 侧平举', side.armPose.arm_side_L === true,
    `azim=${side.armPose.azimuth_L?.toFixed(0)} elev=${side.armPose.elev_torso_L?.toFixed(0)}`);
  check('水平侧展 → 不是前平举', side.armPose.arm_front_L === false);

  // 前平举：臂水平、朝正前方（z 负方向）
  const front = new SignalEngine().update(person2(mkWorld([-0.16, -0.48, -0.5], [0.16, -0.8, -0.5])), 1000);
  check('水平前伸 → 前平举', front.armPose.arm_front_L === true,
    `azim=${front.armPose.azimuth_L?.toFixed(0)} elev=${front.armPose.elev_torso_L?.toFixed(0)}`);

  // 3D 方位角说「水平前伸」、2D 腕却垂在髋旁：走路摆臂的真实形态，不能判成前平举
  const kpHang = kp.map((p, i) => (i === 5 ? [80, 200, 1] : i === 6 ? [120, 200, 1] : p));
  const hang2 = new SignalEngine().update({
    kp: kpHang, kp_world: mkWorld([-0.16, -0.48, -0.5], [0.16, -0.8, -0.5]),
    kp_raw: [], bbox: [0, 0, 1, 1], scale: 120, score: 0.92,
  }, 1000);
  check('3D 说水平但 2D 腕在髋旁 → 不算前平举', hang2.armPose.arm_front_L === false,
    `elev_torso=${hang2.armPose.elev_torso_L?.toFixed(0)} wristY=${hang2.kp[5][1]}`);

  // 腕低于肩 0.5 躯干长的门限必须走 profile（以前写死 0.4）：默认挡掉，放宽到 0.6 才放行。
  const kpLow = kp.map((p, i) => (i === 5 ? [80, 160, 1] : i === 6 ? [120, 160, 1] : p));
  const lowPerson = {
    kp: kpLow, kp_world: mkWorld([-0.16, -0.48, -0.5], [0.16, -0.8, -0.5]),
    kp_raw: [], bbox: [0, 0, 1, 1], scale: 120, score: 0.92,
  };
  const lowDefault = new SignalEngine().update(lowPerson, 1000);
  check('腕低于肩 0.5 躯干长 → 默认 wristMaxDrop=0.4 挡掉', lowDefault.armPose.arm_front_L === false);
  const lowRelaxed = new SignalEngine({
    signals: { arm: { azimuth: { wristMaxDrop: 0.6 } } },
  }).update(lowPerson, 1000);
  check('profile 把 wristMaxDrop 放宽到 0.6 → 同一帧成立（阈值不再写死）',
    lowRelaxed.armPose.arm_front_L === true);
}

// —— 22. R3：3D 信号（角度 / 直立度 / 腿竖直 / 比值）与 2D 退回 ——
console.log('\n[22] R3 3D 信号');
{
  // world 站姿（米制，y 向下为正）：
  // 髋 y=0、肩 y=-0.48、膝 y=0.45、踝 y=0.86
  const mkWorld = (over = {}) => {
    const w = new Array(33).fill(null).map(() => [0, 0, 0]);
    const set = (i, x, y, z) => { w[i] = [x, y, z]; };
    set(23, -0.10, 0, 0); set(24, 0.10, 0, 0);
    set(11, -0.18, -0.48, 0); set(12, 0.18, -0.48, 0);
    set(0, 0, -0.62, 0);
    set(13, -0.20, -0.05, 0); set(15, -0.20, 0.35, 0);
    set(14, 0.20, -0.05, 0); set(16, 0.20, 0.35, 0);
    set(25, -0.10, 0.45, 0); set(27, -0.10, 0.86, 0);
    set(26, 0.10, 0.45, 0); set(28, 0.10, 0.86, 0);
    for (const [k, v] of Object.entries(over)) set(Number(k), v[0], v[1], v[2]);
    return w;
  };
  // 2D 弯膝（膝角≈98°），world 里是伸直的（≈180°）——两者必须能区分
  const bendKp = standKp.map((p) => [...p]);
  bendKp[9] = [160, 300, 1];

  const seW = new SignalEngine();
  const sW = seW.update({ ...person(bendKp), kp_world: mkWorld() }, 1000);
  check('有 world → 膝角用 3D（≈180°）', near(sW.knee_pick, 180, 2), `knee=${sW.knee_pick?.toFixed(1)}`);
  check('2D 对照仍是弯膝（≈98°）', near(sW.knee_pick_2d, 98, 6), `2d=${sW.knee_pick_2d?.toFixed(1)}`);
  check('angle_source 标出用了 3d', sW.angle_source.knee_L === '3d', sW.angle_source.knee_L);
  check('sources 三份都导出', Number.isFinite(sW.knee_pick_3d) && Number.isFinite(sW.scale_world));

  const se2 = new SignalEngine();
  const s2 = se2.update(person(bendKp), 1000);
  check('无 world → 退回 2D', near(s2.knee_pick, 98, 6) && s2.angle_source.knee_L === '2d',
    `knee=${s2.knee_pick?.toFixed(1)} src=${s2.angle_source.knee_L}`);

  // 世界坐标里躯干水平（肩与髋同高、沿 z 前伸），2D 却是站姿 → 3D 应判 0
  const sLie = new SignalEngine().update({
    ...person(standKp),
    kp_world: mkWorld({ 11: [-0.18, 0, -0.48], 12: [0.18, 0, -0.48] }),
  }, 1000);
  check('躯干世界水平 → 直立度 0', near(sLie.uprightness, 0, 0.05), `up=${sLie.uprightness?.toFixed(3)}`);
  check('2D 对照仍是直立 ≈1', near(sLie.uprightness_2d, 1, 0.05));

  // leg_vertical：3D 量纲与 2D 不同，默认不切换，profile 可开
  const sLeg = new SignalEngine().update({ ...person(standKp), kp_world: mkWorld() }, 1000);
  check('默认 leg_vertical 仍用 2D', near(sLeg.leg_vertical, sLeg.leg_vertical_2d, 1e-6),
    `chosen=${sLeg.leg_vertical?.toFixed(2)} 2d=${sLeg.leg_vertical_2d?.toFixed(2)}`);
  check('3D 腿竖直比已导出（≈1.79）', near(sLeg.leg_vertical_3d, 1.79, 0.05), `${sLeg.leg_vertical_3d?.toFixed(2)}`);
  const sLegOn = new SignalEngine({ signals: { world: { legVertical: true } } })
    .update({ ...person(standKp), kp_world: mkWorld() }, 1000);
  check('profile 开 legVertical → 用 3D', near(sLegOn.leg_vertical, 1.79, 0.05),
    `${sLegOn.leg_vertical?.toFixed(2)}`);

  // 距离比值默认 2D，3D 版本并行导出（R4 用来决定是否切换）
  const sR = new SignalEngine().update({ ...person(standKp), kp_world: mkWorld() }, 1000);
  check('默认 reach 用 2D 比值', sR.armPose.reach_L === sR.armPose.reach_2d_L);
  check('3D 比值已导出', near(sR.armPose.reach_3d_L, 1.73, 0.1), `${sR.armPose.reach_3d_L?.toFixed(2)}`);

  // 开了 ratios 但没有 world：必须退回 2D，而不是全判 false/NaN
  const sNoW = new SignalEngine({ signals: { world: { ratios: true } } })
    .update(person(standKp), 1000);
  check('ratios=true 且无 world → 仍退回 2D', sNoW.armPose.reach_L === sNoW.armPose.reach_2d_L
    && Number.isFinite(sNoW.armPose.reach_L));
}

// —— 23. R3：骨骼长度一致性 ——
console.log('\n[23] 骨骼长度一致性');
{
  const mkWorld = (over = {}) => {
    const w = new Array(33).fill(null).map(() => [0, 0, 0]);
    const set = (i, x, y, z) => { w[i] = [x, y, z]; };
    set(23, -0.10, 0, 0); set(24, 0.10, 0, 0);
    set(11, -0.18, -0.48, 0); set(12, 0.18, -0.48, 0);
    set(0, 0, -0.62, 0);
    set(13, -0.20, -0.05, 0); set(15, -0.20, 0.35, 0);
    set(14, 0.20, -0.05, 0); set(16, 0.20, 0.35, 0);
    set(25, -0.10, 0.45, 0); set(27, -0.10, 0.86, 0);
    set(26, 0.10, 0.45, 0); set(28, 0.10, 0.86, 0);
    for (const [k, v] of Object.entries(over)) set(Number(k), v[0], v[1], v[2]);
    return w;
  };
  const se = new SignalEngine();
  let s = null;
  for (let i = 0; i < 12; i++) {
    s = se.update({ ...person(standKp), kp_world: mkWorld() }, 1000 + i * 33);
  }
  check('样本够 → 骨骼进入 armed', s.world.bone_armed.foreArm_L === true && s.world.bones.foreArm_L === true);

  // 左腕世界坐标漂到脚踝位置（visibility 仍是 1）→ 前臂长度偏离中位数 >20%
  s = se.update({ ...person(standKp), kp_world: mkWorld({ 15: [-0.2, 0.9, 0] }) }, 1400);
  check('腕点漂移 → 前臂不可靠', s.world.bones.foreArm_L === false);
  check('该侧肘角给 NaN（不退回 2D）', Number.isNaN(s.angles.elbow_L));
  check('该侧手臂信号给 NaN', Number.isNaN(s.armPose.elev_L) && Number.isNaN(s.armPose.reach_L));
  check('另一侧不受影响', Number.isFinite(s.angles.elbow_R) && Number.isFinite(s.armPose.reach_R));
}

// —— 24. R3：遮挡外推 / 角速度 / 自适应周期 ——
console.log('\n[24] 遮挡外推与周期');
{
  // 24.1 短时遮挡：常速度外推并标记，超过窗口退回保持
  const kf = new KpFilter({ minCutoff: 1, beta: 0.05 }, 0.3, 300);
  const at = (x, v) => {
    const k = standKp.map((p) => [...p]);
    k[5] = [x, 200, v];
    return k;
  };
  kf.run(at(80, 1), 0);
  kf.run(at(90, 1), 0.1);
  const last = kf.run(at(100, 1), 0.2);
  const ex = kf.run(at(100, 0), 0.3);
  check('短时遮挡 → 标记 extrapolated', ex.extrapolated.includes('wrist_L'));
  check('外推沿用最后速度方向', ex.kp[5][0] > last.kp[5][0],
    `${last.kp[5][0].toFixed(1)} → ${ex.kp[5][0].toFixed(1)}`);
  const stale = kf.run(at(100, 0), 0.7);   // 距最后好帧 500ms > 300ms
  check('超过 maxExtrapMs → 不再外推', !stale.extrapolated.includes('wrist_L'));

  // 24.2 角速度：膝角 180° → 98°，100ms 内，速度必须为负
  const se = new SignalEngine({ signals: { world: { enabled: false } } });
  const bend = standKp.map((p) => [...p]);
  bend[9] = [160, 300, 1];
  se.update(person(standKp), 0);
  const sv = se.update(person(bend), 100);
  check('膝角速度符号为负', sv.knee_vel < 0, `${sv.knee_vel?.toFixed(0)} deg/s`);
  check('速度量级合理（>50°/s）', Math.abs(sv.knee_vel) > 50);

  // 24.3 自适应周期
  const rc = new RepCounter({
    down: 100, up: 150, minCycleMs: 600, minHalfMs: 120,
    adaptiveMs: true, adaptiveWindow: 5, adaptiveMinRatio: 0.5,
  });
  rc.update(90, 0); rc.update(170, 300);      // 冷启动门槛 600×0.5=300 → 计 1
  rc.update(90, 600); rc.update(170, 900);    // 计 2，历史 [300,300]
  rc.update(90, 1200); rc.update(170, 1450);  // 250ms ≥ max(120,150) → 计 3
  check('有历史后按中位数放行更快的半程', rc.count === 3, `count=${rc.count}, med=${rc.medianHalfMs}`);
  rc.update(90, 3000); rc.update(170, 3140);  // 140ms：≥120 但 <150 → 抖动
  check('比历史节奏明显过快 → 不计数', rc.count === 3, `count=${rc.count}`);

  const slow = new RepCounter({
    down: 100, up: 150, minCycleMs: 600, minHalfMs: 120,
    adaptiveMs: true, adaptiveWindow: 5, adaptiveMinRatio: 0.5,
  });
  slow.update(90, 0); slow.update(170, 1000);   // 历史 [1000]
  slow.update(90, 1500); slow.update(170, 1900); // 400ms < 1000×0.5
  check('比历史节奏快一倍以上 → 拒绝', slow.count === 1, `count=${slow.count}`);

  // 24.4 外推期间冻结计数（不是暂停相位，更不是 abort）
  const seSig = new SignalEngine();
  const base = seSig.update(person(standKp), 0);
  const mk = (close, ext, t) => ({
    ...base, ts: t, extrapolated: ext,
    armPose: { ...base.armPose, chest_height: true, hands_close: close },
  });
  // 一次鼓掌 = 合手（< down）→ 张开（> up）
  const ae = new ActionEngine();
  ae.update(mk(0.2, [], 0), 0);
  const r1 = ae.update(mk(2.0, [], 1500), 1500);
  check('无外推 → 正常计 1', r1.reps.clap === 1, `clap=${r1.reps.clap}`);
  const ae2 = new ActionEngine();
  ae2.update(mk(0.2, [], 0), 0);
  const r2 = ae2.update(mk(2.0, ['wrist_L'], 1500), 1500);
  check('外推期间不计数', r2.reps.clap === 0 && r2.countBlocked.clap === true,
    `clap=${r2.reps.clap} blocked=${r2.countBlocked.clap}`);
}

// —— 25. 分布统计（R3 正/侧面重合度的口径）——
console.log('\n[25] 分布统计');
{
  check('quantile 线性插值', near(quantile([1, 2, 3, 4], 0.5), 2.5, 1e-9));
  check('quantile 空数组 → NaN', Number.isNaN(quantile([], 0.5)));
  check('同一分布重合度 = 1', near(overlapCoefficient([1, 2, 3], [1, 2, 3]), 1, 1e-9));
  check('完全分离分布重合度 ≈ 0', overlapCoefficient([0, 1], [100, 101]) < 0.2);
  const st = summarize([1, 2, 3, 4]);
  check('summarize n / 均值 / 分位', st.n === 4 && near(st.mean, 2.5, 1e-9) && near(st.p50, 2.5, 1e-9));
}

// —— 26. 上半身构图（髋/腿在画面外）——
// 桌面摄像头最常见的就是这种画面：头、肩、手臂可见，髋以下出画。
// 旧逻辑里 visTorso 取肩/髋四点 min，髋≈0.05 → ok=false → 动作层整段冻结，
// 连举手/挥手都输出不了；姿态也因为没有膝/踝信号永远为 null。
console.log('\n[26] 上半身构图');
{
  const upperKp = [
    [320, 80, 0.95],                     // nose
    [250, 160, 0.95], [390, 160, 0.95],  // shoulders：宽 140px
    [230, 260, 0.9], [410, 260, 0.9],    // elbows
    [220, 360, 0.9], [420, 360, 0.9],    // wrists
    [270, 420, 0.05], [370, 420, 0.05],  // hips：模型猜的，几乎不可见
    [265, 700, 0.02], [375, 700, 0.02],  // knees
    [260, 900, 0.01], [380, 900, 0.01],  // ankles
  ];
  const se = new SignalEngine();
  const s = se.update(person(upperKp, 0.9), 1000);
  check('上半身构图 ok=true（髋不可见不再冻结整帧）', s.ok === true, `ok=${s.ok}`);
  check('直立度退回鼻→肩轴',
    s.uprightness_source === 'head' && near(s.uprightness, 1, 0.05),
    `src=${s.uprightness_source} up=${s.uprightness?.toFixed(3)}`);
  check('尺度改用肩宽×1.4', near(s.scale, 140 * 1.4, 8), `scale=${s.scale.toFixed(1)}`);
  check('腿竖直比仍是 NaN（没有腿）', Number.isNaN(s.leg_vertical),
    `leg_v=${s.leg_vertical}`);
  // 髋几乎不可见时躯干轴不成立：不能拿「猜出来的髋」判上半身朝向
  check('髋不可见 → upper_body=false', s.upper_body === false);
  check('髋不可见时不判叉腰（腕贴"猜出来的髋"不算）', s.armPose.on_hips === false);
  check('胸前高度仍可用（髋按肩下方一个躯干长补）', s.armPose.chest_height === true);

  // 同一构图下举手也要成立——这是这类机位最常用的动作
  const raisedKp = upperKp.map((p, i) => (i === 5 ? [220, 60, 0.9] : p));
  const se2 = new SignalEngine();
  const ae = new ActionEngine();
  let act = null;
  for (let i = 0; i <= 6; i++) {
    act = ae.update(se2.update(person(raisedKp, 0.9), 1000 + i * 100), 1000 + i * 100);
  }
  check('上半身构图能判举手', act.flags.armRaised === true);
  check('上半身构图不硬凑站/坐姿态', act.postureId === null, `posture=${act.postureId}`);
}

// —— 27. 腕部 ROI 补检的几何 ——
// 全身构图里整帧手部检测 0 命中（实测），靠这两个纯函数把裁图和坐标回映射做对。
console.log('\n[27] 腕部 ROI');
{
  const b = wristRoiBox({ x: 200, y: 200, scale: 100 }, { mul: 1.8 }, { w: 500, h: 500 });
  check('框以腕点为中心，边长 = 躯干长×1.8',
    near(b.w, 180, 1e-9) && near(b.x, 110, 1e-9) && near(b.y, 110, 1e-9),
    JSON.stringify(b));
  const edge = wristRoiBox({ x: 5, y: 495, scale: 100 }, { mul: 1.8 }, { w: 500, h: 500 });
  check('贴边时整体挪进画面（大小不变）',
    edge.w === 180 && edge.x === 0 && edge.y === 320, JSON.stringify(edge));
  const capped = wristRoiBox({ x: 2000, y: 2000, scale: 4000 }, { mul: 1.8, maxPx: 480 }, { w: 300, h: 300 });
  check('不超出画面，也不超过 maxPx', capped.w === 300 && capped.x === 0 && capped.y === 0, JSON.stringify(capped));
  const small = wristRoiBox({ x: 200, y: 200, scale: 10 }, { mul: 1.8, minPx: 64 }, { w: 500, h: 500 });
  check('小手（远景）抬到 minPx，放大后模型才看得清', small.w === 64, JSON.stringify(small));
  check('没有尺度 → null（不瞎裁）', wristRoiBox({ x: 1, y: 1, scale: NaN }) === null);

  const hand = {
    kp: [[0, 0, 0], [10, 20, 0]], bbox: [0, 0, 10, 20], scale: 25,
    orient: { facing: 'front' }, spread: 42,
  };
  const moved = offsetHand(hand, 100, 50);
  check('裁剪坐标回映射到整帧',
    moved.kp[0][0] === 100 && moved.kp[0][1] === 50
    && moved.kp[1][0] === 110 && moved.kp[1][1] === 70
    && moved.bbox[0] === 100 && moved.bbox[3] === 70,
    JSON.stringify({ kp: moved.kp, bbox: moved.bbox }));
  check('回映射不动尺度与朝向字段', moved.scale === 25 && moved.orient === hand.orient && moved.spread === hand.spread);

  const wrists = [
    { side: 'L', vis: 0.9 }, { side: 'R', vis: 0.1 },
  ];
  const retry = wristsToRetry(wrists, new Set(['L']), 0.3);
  check('只补检「没检出且可见」的手', retry.length === 0, `n=${retry.length}`);
  const retry2 = wristsToRetry(wrists, new Set(), 0.3);
  check('腕点可见性不足不补检', retry2.length === 1 && retry2[0].side === 'L', JSON.stringify(retry2));

  // 双手靠得近时，裁右腕的框里可能只检出左手：归属判据必须能识破
  const wristPts = [
    { side: 'L', x: 270, y: 142, vis: 0.9 },
    { side: 'R', x: 232, y: 186, vis: 0.9 },
  ];
  check('检出腕点靠近左腕 → 左', nearestWristSide(263, 140, wristPts) === 'L');
  check('检出腕点靠近右腕 → 右', nearestWristSide(240, 190, wristPts) === 'R');
  check('没有腕点 → null', nearestWristSide(1, 1, []) === null);
  // 被遮挡的腕点坐标不可信：哪怕更近也不能抢走归属（与 wristSideFor 的 0.3 口径一致）
  const occluded = [
    { side: 'L', x: 270, y: 142, vis: 0.1 },
    { side: 'R', x: 232, y: 186, vis: 0.9 },
  ];
  check('被遮挡的最近腕点不参与归属', nearestWristSide(268, 143, occluded) === 'R');
  check('腕点全被遮挡 → null', nearestWristSide(268, 143, [
    { side: 'L', x: 270, y: 142, vis: 0.1 },
    { side: 'R', x: 232, y: 186, vis: 0.2 },
  ]) === null);
}

// —— 28. 稳健性：角度突变剔除 / 换侧滞回 / 换侧中止计数 / 不可靠原因 ——
console.log('\n[28] 稳健性');
{
  // 单帧坏点：角速度 > 1500°/s 且间隔 ≤ 250ms → 本帧不给角度
  const seJump = new SignalEngine();
  seJump._smoothAngle('t', 170, 1.0);
  check('单帧角度突变被剔除（33ms 内跳 110° ≈ 3333°/s）',
    Number.isNaN(seJump._smoothAngle('t', 60, 1.033)), '3300°/s 的跳变没有被拦');
  check('被剔除的角度进入本帧坏点清单', seJump.angleRejected.includes('t'));
  check('持续超过 250ms 后接受新值',
    Number.isFinite(seJump._smoothAngle('t', 60, 1.4)));
  const seSmall = new SignalEngine();
  seSmall._smoothAngle('t', 170, 1.0);
  check('真实快速变化照常滤波（33ms 内 20° ≈ 606°/s）',
    Number.isFinite(seSmall._smoothAngle('t', 150, 1.033)));

  // 换侧滞回：两侧可见性小幅抖动时不换腿；差距明显才换
  const setLegVis = (kp, l, r) => kp.map((p, i) => (
    i === 7 || i === 9 || i === 11 ? [p[0], p[1], l]
      : i === 8 || i === 10 || i === 12 ? [p[0], p[1], r] : p));
  const seSide = new SignalEngine();
  const pickSide1 = seSide.update(person(setLegVis(standKp, 0.70, 0.75)), 1000).knee_side;
  const pickSide2 = seSide.update(person(setLegVis(standKp, 0.75, 0.70)), 1100).knee_side;
  const pickSide3 = seSide.update(person(setLegVis(standKp, 0.95, 0.50)), 1200).knee_side;
  check('初始选更可信的一侧', pickSide1 === 'R', `side=${pickSide1}`);
  check('小幅反转不换侧（滞回）', pickSide2 === 'R', `side=${pickSide2}`);
  check('差距明显才换侧', pickSide3 === 'L', `side=${pickSide3}`);

  // 不可靠原因：冻结帧与低置信都能被识别出来
  const aeBad = new ActionEngine();
  const rBad = aeBad.update(mkSig({ ok: false }), 1000);
  check('冻结帧标注 low_confidence', rBad.unreliable.includes('low_confidence'));
  const aeExt = new ActionEngine();
  const rExt = aeExt.update(mkSig({ extrapolated_any: true }), 1000);
  check('外推帧标注 extrapolated', rExt.unreliable.includes('extrapolated'), rExt.unreliable.join(','));
  const aeOut = new ActionEngine();
  const rOut = aeOut.update(mkSig({ angle_outliers: ['2d:knee_L'] }), 1000);
  check('角度坏点帧标注 angle_outlier', rOut.unreliable.includes('angle_outlier'), rOut.unreliable.join(','));
}

// —— 29. 操作阀门/仪表（设备 ROI + 持续 800ms）——
console.log('\n[29] 操作设备');
{
  const opPerson = (kp, o = {}) => ({ ...person(kp, 0.9), frame_w: 500, frame_h: 500, ...o });
  const roi = { x: 0.1, y: 0.3, w: 0.2, h: 0.2 };   // 左腕 [80,200] → 归一化 (0.16,0.40) 在框内
  const withRoi = { signals: { arm: { operating: { roi } } } };

  const seOn = new SignalEngine(withRoi);
  const sOn = seOn.update(opPerson(standKp), 1000);
  check('设备 ROI 内、肩以下前伸 → operating=true', sOn.arm.operating_any === true,
    `L=${sOn.arm.operating_L} R=${sOn.arm.operating_R}`);
  check('左右手粒度跟着信号走', sOn.arm.operating_L === true && sOn.arm.operating_R === true);

  // 没有 ROI 时必须明显前伸：自然垂手（reach≈0.84）不算
  const sOff = new SignalEngine().update(opPerson(standKp), 1000);
  check('无 ROI 时自然垂手不算操作', sOff.arm.operating_any === false);

  // 双手都举到肩上：抬臂角 <90°，不算操作。肘也要移出 ROI，
  // 否则「手举起但肘在设备区域」会按肘兜底算操作（这是预期行为，不是手判据）。
  const raised = standKp.map((p, i) => (i === 5 ? [80, 40, 1]
    : i === 6 ? [120, 40, 1]
      : i === 3 ? [300, 300, 1]
        : i === 4 ? [320, 300, 1] : p));
  const sRaised = new SignalEngine(withRoi).update(opPerson(raised), 1000);
  check('手在肩上方、肘也不在 ROI → 不算操作', sRaised.arm.operating_any === false,
    `L=${sRaised.arm.operating_L} R=${sRaised.arm.operating_R}`);

  // 两肩不可见（只检出一只手臂）不算
  const noShoulder = standKp.map((p, i) => (i === 1 || i === 2 ? [p[0], p[1], 0.05] : p));
  const sNoSh = new SignalEngine(withRoi).update(opPerson(noShoulder), 1000);
  check('肩不可见不判操作', sNoSh.arm.operating_any === false);

  // 手在 ROI 外不算
  const farRoi = { x: 0.8, y: 0.8, w: 0.15, h: 0.15 };
  const sFar = new SignalEngine({ signals: { arm: { operating: { roi: farRoi } } } })
    .update(opPerson(standKp), 1000);
  check('手在设备 ROI 外不算操作', sFar.arm.operating_any === false);

  // 手被设备挡住（腕在 ROI 外）时，肘在 ROI 内仍算「手臂在设备上」
  const elbowRoi = { x: 0.1, y: 0.2, w: 0.2, h: 0.2 };   // 像素 50~150 × 100~200
  const wristOut = standKp.map((p, i) => (i === 5 ? [300, 300, 1] : i === 6 ? [320, 300, 1] : p));
  const sElbow = new SignalEngine({ signals: { arm: { operating: { roi: elbowRoi } } } })
    .update(opPerson(wristOut), 1000);
  check('腕在 ROI 外、肘在 ROI 内 → 用肘兜底判操作',
    sElbow.arm.operating_any === true && sElbow.arm.operating_L === false
    && (sElbow.arm.operating_elbow_L || sElbow.arm.operating_elbow_R));
  const sElbowOut = new SignalEngine({ signals: { arm: { operating: { roi: farRoi } } } })
    .update(opPerson(wristOut), 1000);
  check('腕和肘都不在 ROI → 不算操作', sElbowOut.arm.operating_any === false);

  // 动作层：800ms 才成立，前 400ms 不亮
  const seHold = new SignalEngine(withRoi);
  const aeHold = new ActionEngine(withRoi);
  let early = null;
  for (let i = 0; i <= 4; i++) early = aeHold.update(seHold.update(opPerson(standKp), 1000 + i * 100), 1000 + i * 100);
  check('操作设备需持续 800ms（400ms 不成立）', early.flags.operating === false);
  let held = null;
  for (let i = 5; i <= 9; i++) held = aeHold.update(seHold.update(opPerson(standKp), 1000 + i * 100), 1000 + i * 100);
  check('连续 800ms → operating 成立', held.flags.operating === true,
    `operating=${held.flags.operating} L=${held.flags.operatingL} R=${held.flags.operatingR}`);

  // 掉帧容忍（holds.operatingMaxGap=300）：100ms 的遮挡不重置 800ms 计时
  const opSig = (on) => mkSig({
    arm: { ...mkSig().arm, operating_any: on, operating_L: on, operating_R: false },
  });
  const aeGap = new ActionEngine();
  let gapRes = null;
  for (let i = 0; i <= 4; i++) gapRes = aeGap.update(opSig(true), 1000 + i * 100);
  gapRes = aeGap.update(opSig(false), 1500);
  check('100ms 掉帧时仍未满 800ms', gapRes.flags.operating === false);
  // 断档 100ms 不计入保持时长（PLAN §22.4 P2）：1000–1400 真值 + 1500 断档 +
  // 1600–1800 真值只有 700ms 有效时长，要到 1900 才满 800ms。
  for (let i = 6; i <= 8; i++) gapRes = aeGap.update(opSig(true), 1000 + i * 100);
  check('断档内继续累计但断档不计时：1800ms 时仍未成立', gapRes.flags.operating === false);
  gapRes = aeGap.update(opSig(true), 1900);
  check('补齐断档后 → 有效 800ms，operating 成立', gapRes.flags.operating === true,
    `operating=${gapRes.flags.operating}`);

  // 超过 300ms 的间隔仍算中断：重新计满 800ms 才成立
  const aeGapLong = new ActionEngine();
  let longRes = null;
  for (let i = 0; i <= 4; i++) longRes = aeGapLong.update(opSig(true), 1000 + i * 100);
  for (let i = 5; i <= 8; i++) longRes = aeGapLong.update(opSig(false), 1000 + i * 100);
  longRes = aeGapLong.update(opSig(true), 1900);
  check('400ms 间隔 → 计时已重置', longRes.flags.operating === false);
  for (let t = 1900; t <= 2700; t += 100) longRes = aeGapLong.update(opSig(true), t);
  check('重新连续 800ms → operating 成立', longRes.flags.operating === true,
    `operating=${longRes.flags.operating}`);
}

// —— 30. 在设备旁（上下文事件：人体框与 ROI 重叠 + 1s）——
console.log('\n[30] 在设备旁');
{
  const roi = { x: 0.1, y: 0.3, w: 0.2, h: 0.2 };   // 像素 50~150 × 150~250
  const nearPerson = (bbox, o = {}) => ({
    ...person(standKp, 0.9), bbox, frame_w: 500, frame_h: 500, ...o,
  });
  const sigWith = (bbox, o) => new SignalEngine({ signals: { arm: { operating: { roi } } } })
    .update(nearPerson(bbox, o), 1000);

  const inside = sigWith([50, 150, 150, 250]);
  check('人体框在 ROI 内 → near_equipment=true', inside.arm.near_equipment === true,
    `overlap=${inside.arm.near_equipment_overlap}`);
  check('重叠比例=1', near(inside.arm.near_equipment_overlap, 1, 0.01));

  const half = sigWith([0, 150, 100, 300]);   // 5000 / 15000 ≈ 0.333，且是竖直框
  check('重叠 ≥30% → true', half.arm.near_equipment === true,
    `overlap=${half.arm.near_equipment_overlap?.toFixed(3)}`);

  const outside = sigWith([300, 300, 400, 400]);
  check('人体框在 ROI 外 → false', outside.arm.near_equipment === false);

  const horizontal = sigWith([0, 150, 250, 250]); // 横向框，疑似特写误检
  check('横向框 → false（几何门）', horizontal.arm.near_equipment === false,
    `overlap=${horizontal.arm.near_equipment_overlap?.toFixed(3)}`);

  // 伏在设备上作业时人框常比高还宽，但躯干明确朝上。uprightBoxRelaxed 用与 upper_body
  // 相同的放宽判据放行；躯干水平（卧姿）的宽框仍要挡住，不能把特写一起放进来。
  const roiAll = { x: 0, y: 0, w: 1, h: 1 };
  const wideSig = (kp, cfg = {}) => new SignalEngine({
    signals: { arm: { operating: { roi: roiAll }, nearEquipment: cfg } },
  }).update({ ...person(kp), bbox: [0, 100, 240, 220], frame_w: 500, frame_h: 500 }, 1000);
  check('宽框 + 躯干直立：默认严格门挡住', wideSig(standKp).arm.near_equipment === false);
  check('宽框 + 躯干直立：uprightBoxRelaxed 放行',
    wideSig(standKp, { uprightBoxRelaxed: true }).arm.near_equipment === true);
  check('宽框 + 躯干水平：放宽后仍挡住',
    wideSig(lieKp, { uprightBoxRelaxed: true }).arm.near_equipment === false);

  const noRoi = new SignalEngine().update(nearPerson([50, 150, 150, 250]), 1000);
  check('无 ROI → false', noRoi.arm.near_equipment === false);

  const noSh = standKp.map((p, i) => (i === 1 || i === 2 ? [p[0], p[1], 0.05] : p));
  const lowSh = sigWith([50, 150, 150, 250], { kp: noSh });
  check('两肩不可见 → false', lowSh.arm.near_equipment === false);

  // 动作层：1s 才成立
  const seH = new SignalEngine({ signals: { arm: { operating: { roi } } } });
  const aeH = new ActionEngine({ actions: { holds: { nearEquipment: 1000 } } });
  let early = null;
  for (let i = 0; i <= 4; i++) early = aeH.update(seH.update(nearPerson([50, 150, 150, 250]), 1000 + i * 100), 1000 + i * 100);
  check('500ms 不成立', early.flags.nearEquipment === false);
  let held = null;
  for (let i = 5; i <= 10; i++) held = aeH.update(seH.update(nearPerson([50, 150, 150, 250]), 1000 + i * 100), 1000 + i * 100);
  check('连续 1000ms → nearEquipment 成立', held.flags.nearEquipment === true);
}

// —— 31. 设备检测框：有框用框，无框退回 ROI ——
console.log('\n[31] 设备检测框');
{
  const eqPerson = (o = {}) => ({
    ...person(standKp, 0.9), bbox: [0, 0, 500, 500], frame_w: 500, frame_h: 500, ...o,
  });
  const eqObj = (label, box, score = 0.9) => ({ label, score, box });
  const withEq = {
    signals: { arm: { operating: {
      roi: null, equipmentLabels: ['valve'], equipmentMinScore: 0.3, equipmentMaxDist: 0.35,
    } } },
  };
  const base = eqPerson();

  const on = new SignalEngine(withEq).update(base, 1000, [eqObj('valve', [50, 150, 150, 250])]);
  check('腕在设备检测框内 → operating',
    on.arm.operating_any === true && on.arm.operating_equipment === true,
    `any=${on.arm.operating_any} eq=${on.arm.operating_equipment}`);

  const far = new SignalEngine(withEq).update(base, 1000, [eqObj('valve', [300, 300, 400, 400])]);
  check('设备框离腕很远 → 不算操作', far.arm.operating_any === false);

  const wrong = new SignalEngine(withEq).update(base, 1000, [eqObj('person', [50, 150, 150, 250])]);
  check('非设备类别不算设备框', wrong.arm.operating_any === false && wrong.arm.operating_equipment === false);

  const both = {
    signals: { arm: { operating: {
      roi: { x: 0.1, y: 0.3, w: 0.2, h: 0.2 },
      equipmentLabels: ['valve'], equipmentMinScore: 0.3,
    } } },
  };
  const boxFar = new SignalEngine(both).update(base, 1000, [eqObj('valve', [300, 300, 400, 400])]);
  check('有设备框时 ROI 只作兜底（框远则不判）', boxFar.arm.operating_any === false);
  const noEq = new SignalEngine(both).update(base, 1000, []);
  check('无设备检测时退回 ROI', noEq.arm.operating_any === true);

  const near = new SignalEngine(withEq).update(
    eqPerson({ bbox: [0, 150, 100, 300] }), 1000, [eqObj('valve', [50, 150, 150, 250])],
  );
  check('人体框与设备框重叠 → near_equipment', near.arm.near_equipment === true);

  // 有设备框、但框没盖住人 → ROI 重叠仍参与（union）。
  // 检测框只框设备本体，人在面板前时与框的重叠很小，不能因此丢掉 ROI 证据。
  const unionRoi = new SignalEngine(both).update(
    eqPerson({ bbox: [50, 150, 150, 250] }), 1000, [eqObj('valve', [300, 300, 400, 400])],
  );
  check('有框但人体框与 ROI 重叠 → near_equipment（取较大值）',
    unionRoi.arm.near_equipment === true,
    `overlap=${unionRoi.arm.near_equipment_overlap?.toFixed(3)}`);

  // fail-closed：配了设备类别、明确关闭 ROI 兜底时，本帧没框就「没有物体证据」，一律不判。
  // 这是让硬负例（街景里有人走过 ROI）不再误报 operating 的开关。
  const closed = {
    signals: { arm: { operating: {
      roi: { x: 0.1, y: 0.3, w: 0.2, h: 0.2 },
      equipmentLabels: ['valve'], equipmentMinScore: 0.3,
      equipmentFallbackRoi: false,
    } } },
  };
  const closedNoBox = new SignalEngine(closed).update(eqPerson(), 1000, []);
  check('fail-closed：无设备框 → operating=false（即使 ROI 里有手）',
    closedNoBox.arm.operating_any === false, `any=${closedNoBox.arm.operating_any}`);
  check('fail-closed：无设备框 → near_equipment=false',
    closedNoBox.arm.near_equipment === false && !Number.isFinite(closedNoBox.arm.near_equipment_overlap));
  const closedWithBox = new SignalEngine(closed).update(eqPerson(), 1000, [eqObj('valve', [50, 150, 150, 250])]);
  check('fail-closed：有设备框仍照常判 operating', closedWithBox.arm.operating_any === true);
  const closedNear = new SignalEngine(closed).update(
    eqPerson({ bbox: [0, 150, 100, 300] }), 1000, [eqObj('valve', [50, 150, 150, 250])],
  );
  check('fail-closed：有设备框仍算 near_equipment', closedNear.arm.near_equipment === true);
  const closedRoiOnly = new SignalEngine(closed).update(
    eqPerson({ bbox: [50, 150, 150, 250] }), 1000, [eqObj('valve', [300, 300, 400, 400])],
  );
  check('fail-closed：有框但人体框只与 ROI 重叠 → near_equipment=false',
    closedRoiOnly.arm.near_equipment === false,
    `overlap=${closedRoiOnly.arm.near_equipment_overlap?.toFixed(3)}`);
  check('默认（true）保持旧行为：无框退回 ROI',
    new SignalEngine(both).update(base, 1000, []).arm.operating_any === true);
}

// —— 32. 多边形 ROI / 人框有效性 ——
console.log('\n[32] 多边形 ROI 与人框有效性');
{
  const opPerson = (kp, o = {}) => ({ ...person(kp, 0.9), frame_w: 500, frame_h: 500, ...o });
  const square = [[0.1, 0.3], [0.3, 0.3], [0.3, 0.5], [0.1, 0.5]];
  const zone = (id, points) => ({ id, points });
  const polyCfg = (extra = {}) => ({
    signals: { arm: { operating: { rois: [zone('panel', square)], ...extra } } },
  });

  const sPoly = new SignalEngine(polyCfg()).update(opPerson(standKp), 1000);
  check('多边形 ROI 与旧矩形等价 → operating', sPoly.arm.operating_any === true
    && sPoly.arm.operating_roi_zone === 'panel', `zone=${sPoly.arm.operating_roi_zone}`);
  check('armPose 标出 polygon mode 与 zone 数',
    sPoly.armPose.operating_roi_mode === 'polygon' && sPoly.armPose.operating_roi_zones === 1);

  const sSecond = new SignalEngine({
    signals: { arm: { operating: { rois: [
      zone('far', [[0.8, 0.8], [0.9, 0.8], [0.9, 0.9], [0.8, 0.9]]),
      zone('near', square),
    ] } } },
  }).update(opPerson(standKp), 1000);
  check('多 zone 任一命中，并报出 zone id',
    sSecond.arm.operating_any === true && sSecond.arm.operating_roi_zone === 'near');

  const sPrefer = new SignalEngine({
    signals: { arm: { operating: {
      roi: { x: 0.8, y: 0.8, w: 0.1, h: 0.1 },
      rois: [zone('near', square)],
    } } },
  }).update(opPerson(standKp), 1000);
  check('rois 非空时忽略旧 roi', sPrefer.arm.operating_any === true);

  const sInvalid = new SignalEngine({
    signals: { arm: { operating: {
      roi: square ? { x: 0.1, y: 0.3, w: 0.2, h: 0.2 } : null,
      rois: [{ id: 'bad', points: [[0, 0], [1, 0]] }],
    } } },
  }).update(opPerson(standKp), 1000);
  check('非空非法 rois fail-closed（不退回旧 roi）',
    sInvalid.arm.operating_any === false && sInvalid.armPose.operating_roi === false);

  const sEmpty = new SignalEngine({
    signals: { arm: { operating: {
      roi: { x: 0.1, y: 0.3, w: 0.2, h: 0.2 }, rois: [],
    } } },
  }).update(opPerson(standKp), 1000);
  check('空 rois 回退旧矩形', sEmpty.arm.operating_any === true);

  const sNoDim = new SignalEngine(polyCfg()).update(opPerson(standKp, { frame_w: 0, frame_h: 0 }), 1000);
  check('多边形 ROI 缺帧尺寸 → 不猜', sNoDim.arm.operating_any === false
    && sNoDim.armPose.operating_roi === true);

  // 手在 zone 里但抬臂角不满足：operating=false 时不能上报命中的 zone（诊断不能带偏）
  const highKp = standKp.map((p, i) => (i === 5 || i === 6 ? [p[0], 40, 1] : p));
  const highZone = [[0.1, 0.08], [0.3, 0.08], [0.3, 0.2], [0.1, 0.2]];
  const sHigh = new SignalEngine({
    signals: { arm: { operating: { rois: [zone('high', highZone)] } } },
  }).update(opPerson(highKp), 1000);
  check('operating 不成立时不报 zone',
    sHigh.arm.operating_any === false && sHigh.arm.operating_roi_zone === null,
    `any=${sHigh.arm.operating_any} zone=${sHigh.arm.operating_roi_zone}`);

  // near_equipment：多边形重叠与来源
  const nearPoly = new SignalEngine(polyCfg()).update(
    opPerson(standKp, { bbox: [50, 150, 150, 250] }), 1000,
  );
  check('near_equipment 多边形重叠 → true / source=polygon',
    nearPoly.arm.near_equipment === true
    && nearPoly.arm.near_equipment_source === 'polygon'
    && nearPoly.arm.near_equipment_zone === 'panel',
    `${nearPoly.arm.near_equipment_source}/${nearPoly.arm.near_equipment_zone}`);

  const nearSecond = new SignalEngine({
    signals: { arm: { operating: { rois: [
      zone('small', [[0.1, 0.3], [0.15, 0.3], [0.15, 0.35], [0.1, 0.35]]),
      zone('big', square),
    ] } } },
  }).update(opPerson(standKp, { bbox: [50, 150, 150, 250] }), 1000);
  check('near_equipment 多 zone 取最大重叠 id',
    nearSecond.arm.near_equipment_zone === 'big',
    `${nearSecond.arm.near_equipment_zone}/${nearSecond.arm.near_equipment_overlap}`);

  // 设备框 + 多边形 union
  const union = new SignalEngine({
    signals: { arm: { operating: {
      rois: [zone('panel', square)],
      equipmentLabels: ['valve'], equipmentMinScore: 0.3,
    }, nearEquipment: { minOverlap: 0.2 } } },
  }).update(opPerson(standKp, { bbox: [50, 150, 150, 250] }), 1000,
    [{ label: 'valve', score: 0.9, box: [300, 300, 400, 400] }]);
  check('设备框与多边形 union（框远仍看 ROI）',
    union.arm.near_equipment === true && union.arm.near_equipment_source === 'polygon');

  const closed = new SignalEngine({
    signals: { arm: { operating: {
      rois: [zone('panel', square)], equipmentLabels: ['valve'],
      equipmentFallbackRoi: false,
    } } },
  }).update(opPerson(standKp), 1000, []);
  check('fail-closed 下多边形不参与', closed.arm.operating_any === false
    && closed.arm.near_equipment === false);

  // 人框有效性门：默认关；开启后挡过小/满屏/低躯干
  const validCfg = (o = {}) => ({
    signals: { arm: { operating: { roi: { x: 0.1, y: 0.3, w: 0.2, h: 0.2 } },
      nearEquipment: { minOverlap: 0.3, validity: { enabled: true, ...o } } } },
  });
  const small = new SignalEngine(validCfg()).update(
    opPerson(standKp, { bbox: [50, 150, 60, 160] }), 1000,
  );
  check('validity：过小人框 → near_equipment=false',
    small.arm.near_equipment === false
    && small.arm.near_equipment_validity.reasons.includes('too_small'),
    small.arm.near_equipment_validity.reasons.join(','));

  const large = new SignalEngine(validCfg()).update(
    opPerson(standKp, { bbox: [0, 0, 500, 500] }), 1000,
  );
  check('validity：满屏人框 → near_equipment=false',
    large.arm.near_equipment === false
    && large.arm.near_equipment_validity.reasons.includes('too_large'));

  const noHipKp = standKp.map((p, i) => (i === 7 || i === 8 ? [p[0], p[1], 0.05] : p));
  const lowTorso = new SignalEngine(validCfg({ minTorsoVis: 0.3 })).update(
    opPerson(noHipKp, { bbox: [50, 150, 150, 250] }), 1000,
  );
  check('validity：低躯干可见度 → near_equipment=false',
    lowTorso.arm.near_equipment === false
    && lowTorso.arm.near_equipment_validity.reasons.includes('low_torso'));

  const okBox = new SignalEngine(validCfg()).update(
    opPerson(standKp, { bbox: [50, 150, 150, 250] }), 1000,
  );
  check('validity：合法人框 → near_equipment=true',
    okBox.arm.near_equipment === true && okBox.arm.near_equipment_validity.ok === true);

  const offBox = new SignalEngine({
    signals: { arm: { operating: { roi: { x: 0.1, y: 0.3, w: 0.2, h: 0.2 } } } },
  }).update(opPerson(standKp, { bbox: [50, 150, 60, 160] }), 1000);
  check('validity 默认关闭 → 旧行为（小框也 true）',
    offBox.arm.near_equipment === true && offBox.arm.near_equipment_validity === null);
}

// —— 33. 头部朝向的时序接入（平滑 / 坏点门）——
console.log('\n[33] 头部朝向时序');
{
  // 9 点头：受试者左眼在原始图右侧（x 更大）；眼距 20px，鼻-眼 drop≈0.45。
  const headKp = (noseX) => [
    [noseX, 89, 1],
    [110, 80, 1], [110, 80, 1], [110, 80, 1],
    [90, 80, 1], [90, 80, 1], [90, 80, 1],
    [130, 85, 1], [70, 85, 1],
  ];
  const withHead = (noseX) => ({ ...person(standKp), kp_head: headKp(noseX) });
  const se = new SignalEngine();
  const a = se.update(withHead(95), 1000);
  check('头部信号接入信号层', a.head.visible && near(a.head.face_px, 20, 0.01),
    `face_px=${a.head.face_px}`);
  check('2D yaw 向右为正', a.head.yaw > 20 && a.head.yaw_source === '2d',
    `yaw=${a.head.yaw}`);
  check('yaw 标近似、幅度可信', a.head.yaw_approx === true && a.head.reliable.yaw === true);
  // 33ms 内从 +30° 跳到 -30° = 1818°/s > 1500：单帧坏点，不给滤波器、不沿用旧值。
  const b = se.update(withHead(105), 1033);
  check('单帧 60° 跳变被剔除', b.head.yaw === null, `yaw=${b.head.yaw}`);
  check('原因含 angle_outlier', b.head.reasons.includes('angle_outlier'),
    b.head.reasons.join(','));
  check('坏点帧 reliable.yaw=false', b.head.reliable.yaw === false);
  // 头部坏点只进 head.reasons，不进动作层清单：否则动作层会把整帧标成 unreliable，
  // 而姿态/手臂角度这一帧完全正常，也没有动作依赖头部角度。
  check('头部坏点不进动作层 angle_outliers', !b.angle_outliers.includes('head:yaw'),
    b.angle_outliers.join(','));
  // 新值持续超过 maxDtMs(250ms) 后接受；One Euro 几帧内收敛到左侧。
  let c = null;
  for (let i = 0; i < 10; i++) c = se.update(withHead(105), 1400 + i * 40);
  check('新值持续 >250ms 后接受', Number.isFinite(c.head.yaw), `yaw=${c.head.yaw}`);
  check('接受后方向翻到左', c.head.dir === 'left', c.head.dir);
}

// —— 34. 遮挡/上半身：骨长约束外推 + 尺度锚点保持 ——
console.log('\n[34] 遮挡恢复与上半身尺度');
{
  // 34.1 腕点被挡：线性外推会继续往右走；骨长约束把它拉回「肘 + 最后骨长」的圆环。
  const kf = new KpFilter({ minCutoff: 1, beta: 0.05 }, 0.3, 300,
    { enabled: true, minRatio: 0.6, maxRatio: 1.2 });
  const frame = (x, y, v, elbowVis = 1) => {
    const k = standKp.map((p) => [...p]);
    k[3] = [85, 150, elbowVis];
    k[5] = [x, y, v];
    return k;
  };
  kf.run(frame(80, 190, 1), 0);
  kf.run(frame(100, 202, 1), 0.1);
  const good = kf.run(frame(120, 214, 1), 0.2);
  const prevLen = Math.hypot(good.kp[5][0] - good.kp[3][0], good.kp[5][1] - good.kp[3][1]);
  const ex = kf.run(frame(200, 260, 0), 0.3);
  const len = Math.hypot(ex.kp[5][0] - ex.kp[3][0], ex.kp[5][1] - ex.kp[3][1]);
  check('外推点仍标记 extrapolated', ex.extrapolated.includes('wrist_L'));
  check('外推点被骨长约束', ex.constrained.includes('wrist_L'), `len=${len.toFixed(2)}`);
  check('约束后落在最后骨长的容差带内',
    len >= prevLen * 0.6 - 1e-6 && len <= prevLen * 1.2 + 1e-6,
    `len=${len.toFixed(2)} bone=${prevLen.toFixed(2)}`);
  check('外推方向保留（仍在肘的右侧）', ex.kp[5][0] > ex.kp[3][0],
    `wrist.x=${ex.kp[5][0].toFixed(1)} elbow.x=${ex.kp[3][0].toFixed(1)}`);

  // 受约束的上肢外推点必须获得可用可见度，否则下游 vis>=0.3 门控会把它丢掉
  // （code review 发现的「死计算」）。
  check('受约束的腕点可见度抬到 visMin', ex.kp[5][2] >= 0.3, `vis=${ex.kp[5][2]}`);

  // 下肢不抬可见度：遮挡时补出来的膝点不能驱动站/坐/蹲
  const legFrame = (y, v) => {
    const k = standKp.map((p) => [...p]);
    k[7] = [92, 220, 1];
    k[9] = [90, y, v];
    return k;
  };
  kf.run(legFrame(300, 1), 0);
  kf.run(legFrame(320, 1), 0.1);
  kf.run(legFrame(340, 1), 0.2);
  const exLeg = kf.run(legFrame(420, 0), 0.3);
  check('膝点也被骨长约束', exLeg.constrained.includes('knee_L'));
  check('下肢外推点仍保持低可见度（fail-closed）', exLeg.kp[9][2] < 0.3,
    `vis=${exLeg.kp[9][2]}`);

  // 父关节也看不见时不约束（没有可信锚点，保持旧行为）
  const exNoParent = kf.run(frame(200, 260, 0, 0), 0.4);
  check('父关节不可见 → 不做骨长约束', !exNoParent.constrained.includes('wrist_L')
    && exNoParent.extrapolated.includes('wrist_L'));

  // 34.2 信号层：受约束的腕点要真的进入手臂信号（开/关约束对比）
  const occlKp = standKp.map((p) => [...p]);
  occlKp[5] = [80, 200, 0.05];
  const runArm = (enabled) => {
    const se = new SignalEngine({
      signals: { occlusion: { boneConstraint: { enabled, minRatio: 0.6, maxRatio: 1.5 } } },
    });
    se.update(person(standKp), 0);
    se.update(person(standKp), 100);
    return se.update(person(occlKp), 200);
  };
  const armOn = runArm(true);
  const armOff = runArm(false);
  check('约束开启：遮挡帧仍能算出手臂伸出', Number.isFinite(armOn.armPose.reach_L),
    `reach=${armOn.armPose.reach_L}`);
  check('约束关闭：遮挡帧 reach 仍为 NaN（旧行为）', Number.isNaN(armOff.armPose.reach_L));
  check('两种情况下都标记 extrapolated', armOn.extrapolated.includes('wrist_L')
    && armOff.extrapolated.includes('wrist_L'));

  // 下肢反向断言：同样有骨长约束，但膝盖遮挡不能把膝角「补」出来
  const seLeg = new SignalEngine();
  seLeg.update(person(standKp), 0);
  seLeg.update(person(standKp), 100);
  const legOccl = standKp.map((p) => [...p]);
  legOccl[9] = [90, 420, 0];
  legOccl[10] = [110, 420, 0];
  legOccl[11] = [88, 460, 0];
  legOccl[12] = [112, 460, 0];
  const legSig = seLeg.update(person(legOccl), 200);
  check('下肢遮挡：膝角仍为 NaN（外推不抬可见度）', Number.isNaN(legSig.knee_pick),
    `knee=${legSig.knee_pick}`);
  check('下肢遮挡：leg_vertical_pick 仍为 NaN',
    Number.isNaN(legSig.leg_vertical_pick), `lv=${legSig.leg_vertical_pick}`);
  // 有历史时也不能沿用上一帧角度：OneEuro.filter(NaN) 会返回 xPrev，
  // 必须由 ok2d 挡住（否则腿被桌子挡住仍用站立膝角）。
  check('下肢遮挡：angles.knee_L 也不得沿用旧值',
    Number.isNaN(legSig.angles.knee_L), `knee=${legSig.angles.knee_L}`);

  // 34.3 尺度的三种来源：躯干 / 短时保持 / 肩宽比例
  const upperKp = () => {
    const k = standKp.map((p) => [...p]);
    k[7] = [110, 200, 0];
    k[8] = [90, 200, 0];
    return k;
  };
  const seA = new SignalEngine({ signals: { scaleHoldMs: 800 } });
  const full = seA.update(person(standKp), 0);
  check('全身 → scale_source=torso', full.scale_source === 'torso' && near(full.scale, 120, 1),
    `source=${full.scale_source} scale=${full.scale}`);
  const held = seA.update(person(upperKp()), 400);
  check('髋刚消失（<800ms）→ 沿用本人躯干长',
    held.scale_source === 'torso_hold' && near(held.scale, 120, 8),
    `source=${held.scale_source} scale=${held.scale}`);

  const seB = new SignalEngine();
  const shoulderOnly = seB.update(person(upperKp()), 0);
  check('从未见过髋 → scale_source=shoulder',
    shoulderOnly.scale_source === 'shoulder' && near(shoulderOnly.scale, 28, 3),
    `source=${shoulderOnly.scale_source} scale=${shoulderOnly.scale}`);

  const seC = new SignalEngine({ signals: { scaleHoldMs: 800 } });
  seC.update(person(standKp), 0);
  const expired = seC.update(person(upperKp()), 1600);
  check('超过保持窗 → 改用肩宽比例', expired.scale_source === 'shoulder',
    `source=${expired.scale_source}`);

  // 34.4 新参数在加载期拦住写错的组合（静默失效比报错难查）
  const throws = (over) => {
    try { validateParams(over); return false; } catch { return true; }
  };
  check('骨长容差反了 → 报错', throws({ signals: { occlusion: { boneConstraint: { minRatio: 2 } } } }));
  check('骨长容差 maxRatio < 1 → 报错', throws({ signals: { occlusion: { boneConstraint: { maxRatio: 0.9 } } } }));
  check('boneConstraint.enabled 写成字符串 → 报错',
    throws({ signals: { occlusion: { boneConstraint: { enabled: 'false' } } } }));
  check('scaleHoldMs < 0 → 报错', throws({ signals: { scaleHoldMs: -1 } }));
  check('handsOnly.enabled 非布尔 → 报错', throws({ perception: { handsOnly: { enabled: 'yes' } } }));
  check('handsOnly 被写成 null → 报错', throws({ perception: { handsOnly: null } }));
  check('handsOnly 默认开启', resolveParams({}).perception.handsOnly.enabled === true);
  check('wideMinUpright > 1 → 报错', throws({ signals: { upperBody: { wideMinUpright: 1.2 } } }));
  check('wideMinUpright < 0 → 报错', throws({ signals: { upperBody: { wideMinUpright: -0.1 } } }));
  check('upperBody.minAspect <= 0 → 报错', throws({ signals: { upperBody: { minAspect: 0 } } }));
  check('azimuth.wristMaxDrop 为负 → 报错',
    throws({ signals: { arm: { azimuth: { wristMaxDrop: -0.1 } } } }));
  check('azimuth.wristMaxDrop 写成字符串 → 报错',
    throws({ signals: { arm: { azimuth: { wristMaxDrop: '0.4' } } } }));
  check('azimuth 被写成 null → 报错', throws({ signals: { arm: { azimuth: null } } }));
  check('合法的新参数 → 通过', !throws({
    signals: {
      scaleHoldMs: 500,
      occlusion: { boneConstraint: { minRatio: 0.7, maxRatio: 1.3 } },
      upperBody: { minAspect: 0.8, wideMinUpright: 0.3 },
    },
    perception: { handsOnly: { enabled: false } },
  }));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

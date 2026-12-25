// armhint-test.mjs — 「动作与手势」准确度提示（纯函数，不依赖浏览器）
// 运行：node web/test/armhint-test.mjs
//
// 验证的是「提示与判定条件对得上」：哪些动作在当前条件下根本判不了、
// 手部未检出时提示怎么写、同时亮多个动作时讲哪一个。
// 不验证识别准确率——那需要实拍数据（docs/eval.md）。

import { ARM_ACTIONS } from '../js/actions.js';
import { explainArmActions, ARM_NOTES, DEFAULT_HINT } from '../js/armhint.js';
import { resolveParams, resolveParamsForModel } from '../js/params.js';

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

const sig = (o = {}) => ({
  ok: true,
  armPose: { has_world: true },
  world: { enabled: true },
  vis: { hip: 0.9 },
  ...o,
});
const act = (flags = {}) => ({ flags });
const hands = (n = 1) => Array.from({ length: n }, () => ({}));
const allReady = (o = {}) => ({
  sig: sig(), act: act(), hands: hands(1), handOn: true, handReady: true, ...o,
});

// —— 1. 注册表覆盖与默认状态 ——
console.log('\n[1] 注册表覆盖');
const base = explainArmActions(allReady());
check('每个手臂动作都有提示', ARM_ACTIONS.every((a) => ARM_NOTES[a.id]));
check('每条提示都带依据/条件/误判', ARM_ACTIONS.every((a) => {
  const t = base.byId[a.id]?.title || '';
  return t.includes('依据：') && t.includes('条件：') && t.includes('误判/漏判：');
}));
check('全部可用且无动作 → 默认提示', base.line === DEFAULT_HINT, base.line);
check('手部已检出 → 状态 ok', base.hands.state === 'ok');
check('无画面不输出提示', explainArmActions({}).line === '');

// —— 2. 置信不足：先讲冻结 ——
console.log('\n[2] 置信不足');
const low = explainArmActions(allReady({ sig: sig({ ok: false }), hands: [] }));
check('低置信 → 提示冻结', low.line.includes('置信不足') && low.line.includes('冻结'), low.line);

// —— 3. 手部模型：关闭 / 未加载 / 未检出 ——
console.log('\n[3] 手部模型状态');
const off = explainArmActions(allReady({ handOn: false, handReady: false, hands: [] }));
check('手部关闭 → 伸手/持物/指向不可用',
  ['reach', 'carry', 'point'].every((id) => off.byId[id].na));
check('手部关闭 → 举手不受影响', off.byId.arm_raised.na === false);
check('手部关闭 → 提示写明', off.line.includes('手部模型关闭'), off.line);
check('手部关闭 → 手部说明', off.hands.state === 'off' && off.hands.title.includes('不判'));
check('不可用原因进 tooltip', off.byId.reach.title.includes('当前不可用：手部模型已关闭'));

const loading = explainArmActions(allReady({ handOn: true, handReady: false, hands: [] }));
check('手部未加载 → 不可用', loading.byId.reach.na === true && loading.line.includes('未加载'), loading.line);

const none = explainArmActions(allReady({ hands: [] }));
check('手部开启但未检出 → 不算「不可用」', none.byId.reach.na === false);
check('未检出 → 提示写明不判', none.line.includes('手未检出'), none.line);
check('未检出 ≠ 手是空的', none.hands.state === 'none' && none.hands.title.includes('≠手是空的'));

// —— 4. 3D / 单帧 / 髋可见性 ——
console.log('\n[4] 运行条件');
const noWorld = explainArmActions(allReady({ sig: sig({ armPose: { has_world: false } }) }));
check('无 3D → 指向不可用', noWorld.byId.point.na, '前/侧平举已下线，不再参与提示');
check('无 3D → 举手仍可判（降级 2D）', noWorld.byId.arm_raised.na === false);
check('无 3D → 提示写明', noWorld.line.includes('指向不可用'), noWorld.line);

const worldOff = explainArmActions(allReady({
  sig: sig({ armPose: { has_world: false }, world: { enabled: false } }),
}));
check('3D 被配置关闭 → 原因是配置',
  worldOff.byId.point.why.includes('world.enabled=false'));

// 操作设备必须先在 profile 里圈出设备 ROI；没有 ROI 时标「不可用」，不拿伸手去猜
const noRoi = explainArmActions(allReady({
  sig: sig({ armPose: { has_world: true, operating_roi: false } }),
}));
check('未配置设备 ROI → 操作设备不可用',
  noRoi.byId.operating.na && noRoi.byId.operating.why.includes('ROI'), noRoi.byId.operating.why);
check('未配置设备 ROI → 在设备旁也不可用',
  noRoi.byId.near_equipment.na && noRoi.byId.near_equipment.why.includes('ROI'),
  noRoi.byId.near_equipment.why);
const hasRoi = explainArmActions(allReady({
  sig: sig({ armPose: { has_world: true, operating_roi: true } }),
}));
check('配置 ROI 后操作设备可用', hasRoi.byId.operating.na === false);
check('配置 ROI 后在设备旁可用', hasRoi.byId.near_equipment.na === false);

// 没有画面时 sig 为 null：ROI 是否配置是 profile 的静态条件，不能等一帧跑完才标
const noRoiNoSig = explainArmActions({ operatingRoi: false });
check('无画面也按 profile 标 operating 不可用',
  noRoiNoSig.byId.operating.na && noRoiNoSig.byId.operating.why.includes('ROI'),
  noRoiNoSig.byId.operating.why);
const hasRoiNoSig = explainArmActions({ operatingRoi: true });
check('无画面但已配置 ROI → operating 可用', hasRoiNoSig.byId.operating.na === false);

// detector-only profile：没有 ROI，但配了设备检测类别，同样算「有设备证据」
const eqOnlyNoSig = explainArmActions({
  operatingRoi: false,
  operatingCfg: { equipmentLabels: ['panel', 'valve', 'gauge'] },
});
check('无 ROI 但配了设备检测框 → operating 可用',
  eqOnlyNoSig.byId.operating.na === false, eqOnlyNoSig.byId.operating.why);
check('无 ROI 但配了设备检测框 → 在设备旁可用',
  eqOnlyNoSig.byId.near_equipment.na === false, eqOnlyNoSig.byId.near_equipment.why);

// detector-only 还要求物体检测真的开着/加载好，否则设备证据永远不可能出现
const eqOnlyOff = explainArmActions({
  operatingRoi: false,
  operatingCfg: { equipmentLabels: ['panel'] },
  objectOn: false,
  objectReady: true,
});
check('无 ROI 且物体检测关闭 → operating 不可用',
  eqOnlyOff.byId.operating.na && eqOnlyOff.byId.operating.why.includes('物体检测已关闭'),
  eqOnlyOff.byId.operating.why);
const eqOnlyLoading = explainArmActions({
  operatingRoi: false,
  operatingCfg: { equipmentLabels: ['panel'] },
  objectOn: true,
  objectReady: false,
});
check('无 ROI 且物体检测未加载 → 在设备旁不可用',
  eqOnlyLoading.byId.near_equipment.na && eqOnlyLoading.byId.near_equipment.why.includes('未加载'),
  eqOnlyLoading.byId.near_equipment.why);
const eqOnlyReady = explainArmActions({
  operatingRoi: false,
  operatingCfg: { equipmentLabels: ['panel'] },
  objectOn: true,
  objectReady: true,
});
check('无 ROI 且物体检测就绪 → operating 可用', eqOnlyReady.byId.operating.na === false);

// fail-closed（equipmentFallbackRoi=false）：有 ROI 也不能当设备证据。
// pilot-panel 就是「ROI + fail-closed」：关掉物体检测时 operating 恒 false，
// 面板不能还标「可用」——否则用户只会看到动作永远不亮。
const failClosedOff = explainArmActions({
  operatingRoi: true,
  operatingCfg: { equipmentLabels: ['panel'], equipmentFallbackRoi: false },
  objectOn: false,
  objectReady: true,
});
check('fail-closed + 物体检测关闭 → operating 不可用',
  failClosedOff.byId.operating.na && failClosedOff.byId.operating.why.includes('物体检测已关闭'),
  failClosedOff.byId.operating.why);
check('fail-closed 跟随到 nearEquipment（默认 null 跟随 operating）',
  failClosedOff.byId.near_equipment.na, failClosedOff.byId.near_equipment.why);
const failClosedReady = explainArmActions({
  operatingRoi: true,
  operatingCfg: { equipmentLabels: ['panel'], equipmentFallbackRoi: false },
  objectOn: true,
  objectReady: true,
});
check('fail-closed + 物体检测就绪 → operating 可用', failClosedReady.byId.operating.na === false);
const failClosedNoEq = explainArmActions({
  operatingRoi: true,
  operatingCfg: { equipmentFallbackRoi: false },
  objectOn: true,
  objectReady: true,
});
check('fail-closed 且没配设备类别 → 明确说「ROI 不兜底」',
  failClosedNoEq.byId.operating.na && failClosedNoEq.byId.operating.why.includes('ROI 不兜底'),
  failClosedNoEq.byId.operating.why);

// tooltip 必须反映 profile 覆盖后的生效阈值，不能写死默认 800ms/0.35
const opCfg = {
  roi: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
  minReachRoi: 0.65, minElev: 90, maxElev: 179, minShoulderVis: 0.4,
  minElbowVis: 0.21, minElbowReach: 0.315, minElbowElev: 60,
};
const opHolds = { operating: 1500, operatingMaxGap: 300 };
const tuned = explainArmActions({ operatingRoi: true, operatingCfg: opCfg, operatingHolds: opHolds });
check('tooltip 用生效的 operating 阈值（0.315/1500ms/300ms）',
  tuned.byId.operating.title.includes('0.315')
  && tuned.byId.operating.title.includes('1500ms')
  && tuned.byId.operating.title.includes('300ms')
  && tuned.byId.operating.title.includes('90°'),
  tuned.byId.operating.title);
const defaultNote = explainArmActions({ operatingRoi: true });
check('未传生效配置时 tooltip 仍写默认 800ms', defaultNote.byId.operating.title.includes('800ms'));

const nearCfg = { minOverlap: 0.5, minShoulderVis: 0.4, requireUprightBox: true };
const nearHolds = { nearEquipment: 1000 };
const nearTuned = explainArmActions({
  operatingRoi: true, nearEquipmentCfg: nearCfg, nearEquipmentHolds: nearHolds,
});
check('在设备旁 tooltip 用生效阈值（50%/1000ms）',
  nearTuned.byId.near_equipment.title.includes('≥50%')
  && nearTuned.byId.near_equipment.title.includes('1000ms'),
  nearTuned.byId.near_equipment.title);
const nearValid = explainArmActions({
  operatingRoi: true,
  nearEquipmentCfg: {
    ...nearCfg,
    validity: { enabled: true, minHeightRatio: 0.2, maxHeightRatio: 1.5, minInFrame: 0.5 },
  },
  nearEquipmentHolds: nearHolds,
});
check('开启人框有效性时 tooltip 写明几何门',
  nearValid.byId.near_equipment.title.includes('人框有效'),
  nearValid.byId.near_equipment.title);

const img = explainArmActions(allReady({ imageMode: true }));
check('单帧不再产生额外不可用提示', img.line === DEFAULT_HINT, img.line);

const lowHip = explainArmActions(allReady({ sig: sig({ vis: { hip: 0.1 } }) }));
check('髋不可见不再产生叉腰提示', lowHip.line === DEFAULT_HINT, lowHip.line);

// —— 5. 同时亮多个动作：讲可信度最低的那个 ——
console.log('\n[5] 当前动作优先级');
const retiredOnly = explainArmActions(allReady({ act: act({ waving: true }) }));
check('已下线动作亮了也不进提示行', retiredOnly.line === DEFAULT_HINT, retiredOnly.line);

const carryPoint = explainArmActions(allReady({ act: act({ carrying: true, pointing: true }) }));
check('持物 + 指向 → 讲指向', carryPoint.line.startsWith('指向：'), carryPoint.line);

const pt = explainArmActions(allReady({ act: act({ reaching: true, pointing: true }) }));
check('伸手 + 指向 → 讲指向', pt.line.startsWith('指向：'), pt.line);
check('指向提示写明要指方向/手枪', pt.line.includes('指方向/手枪'), pt.line);

const side = explainArmActions(allReady({ act: act({ pointing: true, pointingL: true }) }));
check('提示行带左右手粒度', side.line.startsWith('左手指向：'), side.line);

// 放油取样要求双手同时成立；遮挡会让一侧 drainSampleL/R 瞬时变 false，
// 但提示行不能因此把它说成「左手/右手放油取样」。
const drainSide = explainArmActions(allReady({
  act: act({ drainSample: true, drainSampleL: true, drainSampleR: false }),
}));
check('双侧动作不按逐侧 flag 加左右手前缀',
  drainSide.line.startsWith('放油取样：') && !drainSide.line.includes('左手'),
  drainSide.line);

const withAcc = explainArmActions(allReady({
  act: act({ armRaised: true }),
  accuracyById: { arm_raised: { short: '召95% · 精90%', long: '召回 95%（95%CI 88–98%，n=120）' } },
}));
check('提示行带实测准确率', withAcc.line.startsWith('举手：准确率 召95% · 精90%'), withAcc.line);
check('tooltip 也带准确率', withAcc.byId.arm_raised.title.includes('准确率：召回 95%'));

const noAcc = explainArmActions(allReady({
  act: act({ armRaised: true }),
  accuracyById: { arm_raised: { short: '未评估', long: '未评估：没有该动作的标注数据（n=0）' } },
}));
check('未评估也明说', noAcc.line.startsWith('举手：准确率 未评估'), noAcc.line);

// —— 6. tooltip 跟随 profile 覆盖后的生效参数 ——
// 不同阈值要真的进文案，旧默认值不能残留；否则用户按 profile 调完，
// 面板还写着默认 1000ms/1.25，提示与判定再次脱节（PLAN §22.4）。
console.log('\n[6] 提示跟随生效参数');
const tunedParams = resolveParams({
  signals: {
    legs: { kneeAboveHipMax: 0.25 },
    arm: {
      raisedMargin: 0.2,
      head: { maxDist: 0.45, aboveShoulder: 0.35 },
      sampling: { maxHeadDist: 0.42, maxAzimuth: 70 },
      drain: { minKnee: 40, maxKnee: 110, maxHandsClose: 0.8 },
      extend: { minReach: 1.1 },
      carry: { maxReach: 1.0 },
      azimuth: { frontMax: 25, sideMin: 65, minElev: 50, maxElev: 135, minReach: 0.7, wristMaxDrop: 0.3 },
      openWide: { minElev: 45, maxElev: 135, minReach: 0.75 },
    },
  },
  actions: {
    holds: {
      arm: 500, handFace: 500, oilSample: 700, oilSampleMaxGap: 300,
      drainSample: 800, drainSampleMaxGap: 600,
      reach: 200, carry: 400, point: 300, open: 450,
    },
  },
});
const tunedHints = explainArmActions({
  signalsCfg: tunedParams.signals, holds: tunedParams.actions.holds, operatingRoi: true,
});
const needOf = (id) => tunedHints.byId[id].need;

check('放油取样用生效的膝角/腕距/腿证据门',
  needOf('drain_sample').includes('40°–110°')
  && needOf('drain_sample').includes('≤0.8 躯干长')
  && needOf('drain_sample').includes('>0.25 躯干长')
  && !needOf('drain_sample').includes('60°–120°')
  && !needOf('drain_sample').includes('≤1.3 躯干长'),
  needOf('drain_sample'));
check('放油取样用生效的保持窗/掉帧窗',
  needOf('drain_sample').includes('800ms') && needOf('drain_sample').includes('600ms'),
  needOf('drain_sample'));

check('油样取样用生效的 700ms/0.42/70°',
  needOf('oil_sample').includes('700ms')
  && needOf('oil_sample').includes('<0.42 躯干长')
  && needOf('oil_sample').includes('≤70°')
  && !needOf('oil_sample').includes('1000ms'),
  needOf('oil_sample'));

check('手在头部用生效的 500ms/0.45/腕高门',
  needOf('hand_head').includes('500ms')
  && needOf('hand_head').includes('<0.45 躯干长')
  && needOf('hand_head').includes('≤0.35 躯干长')
  && !needOf('hand_head').includes('350ms'),
  needOf('hand_head'));

check('伸手用生效的 1.1/200ms',
  needOf('reach').includes('>1.1 躯干长')
  && needOf('reach').includes('保持 200ms')
  && !needOf('reach').includes('1.25'),
  needOf('reach'));

check('持物用生效的 1.0/400ms',
  needOf('carry').includes('<1 躯干长')
  && needOf('carry').includes('保持 400ms')
  && !needOf('carry').includes('1.2'),
  needOf('carry'));

check('指向用生效的腕高门（0.3 躯干长）',
  needOf('point').includes('腕在肩高附近（≤0.3 躯干长）')
  && !needOf('point').includes('≤0.4 躯干长'),
  needOf('point'));

check('张开双臂用生效阈值',
  needOf('arms_open').includes('45°~135°')
  && needOf('arms_open').includes('>0.75 躯干长'),
  needOf('arms_open'));

check('已下线动作不在提示表里',
  ['wave', 'crossed', 'hips', 'arm_front', 'arm_side'].every((id) => !tunedHints.byId[id]),
  Object.keys(tunedHints.byId).join(','));

check('举手用生效的 raisedMargin/保持窗',
  needOf('arm_raised').includes('>0.2 躯干长') && needOf('arm_raised').includes('保持 500ms'),
  needOf('arm_raised'));

// —— 7. 默认参数必须与 ARM_NOTES 逐字一致（避免 UI 无谓变化）——
console.log('\n[7] 默认文案与 ARM_NOTES 逐字一致');
const defaultParams = resolveParams({});
const defaultHints = explainArmActions({
  signalsCfg: defaultParams.signals, holds: defaultParams.actions.holds, operatingRoi: true,
});
for (const a of ARM_ACTIONS) {
  check(`默认文案 ${a.id} === ARM_NOTES`,
    defaultHints.byId[a.id].need === ARM_NOTES[a.id].need,
    defaultHints.byId[a.id].need === ARM_NOTES[a.id].need ? '' : defaultHints.byId[a.id].need);
}
const noCfg = explainArmActions(allReady());
check('未传 signalsCfg/holds → 回退 ARM_NOTES 原文',
  ARM_ACTIONS.every((a) => noCfg.byId[a.id].need === ARM_NOTES[a.id].need));
check('放油取样默认文案含腿证据门（2026-12-03 §19.17）',
  defaultHints.byId.drain_sample.need.includes('膝未折到髋上方 >0.3 躯干长')
  && defaultHints.byId.drain_sample.need.includes('膝完全不可见时需明显前倾'),
  defaultHints.byId.drain_sample.need);


console.log('\n[8] RTMPose 模型参数下的提示口径（2D 回退与专属门）');
{
  const rt = resolveParamsForModel({}, 'rtmpose-m');
  const rtBase = allReady({
    signalsCfg: rt.signals, holds: rt.actions.holds,
    sig: sig({ ok: true, armPose: { has_world: false }, world: { enabled: true } }),
  });
  const h = explainArmActions(rtBase);
  check('RTMPose 无 world 且 fallback2d=true：point 不再误标 na',
    h.byId.point.na === false && h.byId.point.why === '', JSON.stringify(h.byId.point));
  check('RTMPose point need 走 2D 方向门、不再写“需要 3D world”，caveat 如实说明无朝向门',
    !h.byId.point.need.includes('需要 3D world') && h.byId.point.need.includes('pointing/gun')
    && h.byId.point.title.includes('2D 回退没有 3D 前后方位角门')
    && !h.byId.point.title.includes('当前不可用'), h.byId.point.title);
  check('RTMPose 无动作亮着且无 world：提示行不再写“指向不可用”，写 2D 回退',
    h.line.includes('指向走 2D 回退') && !h.line.includes('指向不可用'), h.line);
  const activePoint = explainArmActions({ ...rtBase, act: act({ pointing: true }) });
  check('RTMPose 指向亮灯时提示行 caveat 不说“无 3D 时不可用”',
    activePoint.line.startsWith('指向') && !activePoint.line.includes('无 3D 时不可用'), activePoint.line);
  check('RTMPose 门控文案同步：minScore=0.42、drain 髋线门 -0.1、maxReach 1.8、raisedElevMax2d 70',
    explainArmActions({ ...rtBase, sig: sig({ ok: false, armPose: { has_world: false } }) }).line.includes('<0.42')
    && h.byId.drain_sample.need.includes('髋线') && h.byId.drain_sample.need.includes('-0.1')
    && h.byId.arm_raised.need.includes('1.8') && h.byId.arm_raised.need.includes('<70°')
    && h.byId.hand_head.need.includes('0.4') && h.byId.hand_head.need.includes('0.15'),
    h.byId.drain_sample.need);
  const mpNoWorld = explainArmActions(allReady({ sig: sig({ armPose: { has_world: false } }) }));
  check('MediaPipe（无 fallback2d）无 3D 时 point 仍标 na、提示行仍是“指向不可用”',
    mpNoWorld.byId.point.na === true && mpNoWorld.line.includes('指向不可用'));
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail) process.exit(1);

// app.js — 组装层：输入源 → 感知（姿态 + 手部）→ 信号 → 动作 → 可视化/导出
import {
  createEstimator, detectVideo, detectImage, toPersons, closeEstimator, isSuperseded,
  createMultiEstimator, detectMultiImage, detectMultiTiled, closeMultiEstimator, multiEstimatorInfo,
  isRtmposeModel, resetPoseState, DEFAULT_RTMPOSE_MODEL,
} from './pose.js';
import { createHandEstimator, detectHandsVideo, detectHandsNearWrists, toHands, handsReady, closeHandEstimator } from './hands.js';
import { wristsToRetry } from './handroi.js';
import { SignalEngine } from './signals.js';
import {
  ActionEngine, ACTION_CATALOG, ARM_ACTIONS, ARM_UI_ACTIONS, ARM_CONTEXT_ACTIONS,
  ARM_VISIBLE_ACTIONS, REP_ACTIONS,
} from './actions.js';
import { explainArmActions, DEFAULT_HINT } from './armhint.js';
import { bodyFacingText, bodyFacingSourceText } from './bodyfacing.js';
import { loadAccuracyReport, accuracyFor, formatAccuracy, accuracyStale } from './accuracy.js';
import {
  resolveParams, resolveParamsForModel, validateParams, profileParams, profileName as profileNameOf, paramsHash,
} from './params.js';
import { hasRegionConfig, personPlausibility, personDisplayable, personCoveredByHand } from './geometry.js';
import { resolvePersonGateForModel } from './pose-rtmpose.js';
import { buildHardcase, HARDCASE_ACTIONS, HARDCASE_AFTER_MS, HARDCASE_BEFORE_MS } from './hardcase.js';
import { drawSkeleton, drawHand, drawBoxes, drawTrackLabel, clearCanvas } from './draw.js';
import { Tracker, area } from './track.js';
import {
  PersonPipelines, assignHands, logLimitFor,
  TrackShapeStabilizers, classifyHandsByTrack, classifyHandsOnly, classifyHandsByTrackSettled,
  bindClassifiedHands, pickRoiPersons,
  pickSingleTarget, nearestHandSide, HAND_ASSIGN_MAX_DIST,
  singleTargetView, multiConfigKey,
} from './multi.js';
import { PpeMonitor } from './ppe.js';
import {
  createObjectDetector, detectObjects, closeObjectDetector, objectInfo,
} from './objects.js';


const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** 多人标签里的朝向短标记（侧对不再细分左右，标签太长）。 */
const facingTag = (sig) => {
  const f = sig?.body?.facing;
  if (f === 'back') return '·背面';
  if (f === 'front') return '·正面';
  if (f === 'left' || f === 'right' || f === 'side') return '·侧对';
  return '';
};
const facingWord = (sig) => facingTag(sig).replace('·', '');

/**
 * 这条骨架画不画腿（髋以下）。腿证据不可信时（背身/下半身被设备挡住，Pose 把腿折进
 * 躯干）不画：画出来是一副「蹲姿」骨架，会让人以为判出了蹲下。判定在信号层
 * （signals.legs_trusted），这里只读结论。看不到该 track 的信号时保持旧行为（画）。
 */
function legsDrawable(trackId) {
  const vd = (lastVerdicts || []).find((v) => v.track_id === trackId);
  return vd?.sig?.legs_trusted !== false;
}
const videoEl = $('video');
const photoEl = $('photo');
const canvas = $('overlay');
const ctx = canvas.getContext('2d');
const stage = $('stage');
const placeholder = $('placeholder');
const player = $('player');
const seek = $('seek');

const SETTINGS_KEY = 'pose-demo.settings.v1';
const CUSTOM_PROFILE = '__custom__';
// profile 下拉的固定项；自定义 URL 通过 ?profile= 或上次选择恢复
const PROFILES = [
  { id: 'default', label: '默认阈值', url: null },
  // 当前项目场景：设备 ROI/检测框 + operating/near_equipment 保持窗按实测调过
  { id: 'refuel', label: '加油作业', url: '/web/profiles/refuel.json' },
  // 工业/安全场景：多人 + 物体检测 + PPE。开关本身也写在 profile 里，
  // 所以换到这个档不用再手动勾「多人」「物体」。
  { id: 'safety', label: '安全合规', url: '/web/profiles/safety.json' },
];

// 帧数上限按导出模式取：单人 20000（整段素材，截断会让 recall 失真），
// 多人 6000（每帧含全部 persons 的关键点，体积随人数线性增长；PLAN §18.5 D3）。
// 模式在运行时切换（工具栏），所以上限要动态取，不能只算一次。
const exportMulti = () => multiOn && multiReady;
// 本段记录使用的导出模式：录制期间只升不降，Stop 释放模型后不再跟着变。
// 否则「多人录完 → 停止 → 导出」会把实际按 6000 截断的帧标成单人 20000，
// 评估器据此判断「帧被截断是否正常」时就会误判。
let logMode = 'single';
const logLimit = () => logLimitFor(logMode === 'multi');
// 溢出时按块丢弃（一次 splice 掉上限的 10%），而不是每帧 shift()。
// shift() 在 20000 元素上是每帧 O(n) 的整体复制（实测 57~69 µs/帧），
// 从 600 提到 20000 时这个开销从"免费"变成了实打实的每帧成本。
const logTrim = () => Math.round(logLimit() * 0.1);

// 推理帧率上限：默认 30fps。摄像头 30fps + rAF 60Hz 会对同一帧反复推理，白烧 CPU/GPU；
// 但 15fps 在 25/30fps 素材上会丢掉约一半帧（ID 切换被放大，见 docs/multi-and-objects.md）。
// 实测本机 full/GPU + 多人 3 + 手部：15fps 上限 → 处理 13.6 帧/s；30fps 上限 → 26 帧/s。
// 弱机达不到上限时会自然回落到推理速度，不需要手动降档。
const inferInterval = () => 1000 / (Number($('fpsCapSel').value) || 30);

// profile：URL 参数 ?profile=/web/profiles/refuel.json，用于切场景时只换阈值不改代码
const profileUrl = new URLSearchParams(location.search).get('profile');
// 确定性回放：?det=1 时不开 rAF 主循环，由外部脚本按固定媒体时间逐帧调用
// __pose.step()（scripts/deterministic-replay.mjs）。实时播放每次抽到的帧都不同
// （同一段 58s 素材三次播放记录 1549/1511/1428 帧），感知层改动因此无法同帧比较。
// 这个模式下 ts 用媒体时间而不是墙钟，Hold/滤波/tracker 的计时才可复现。
const detReplay = new URLSearchParams(location.search).get('det') === '1';
let activeParams = {};
let profileName = 'default';
// profile 可以声明它是在哪个模型档位下校准的（MediaPipe full/heavy/lite 或 RTMPose rtmpose-m/s）。
// 阈值与档位是绑定的：各档关键点噪声/分数分布不同，混用可能漏计或误报（PLAN §13 R0）。
let profileModel = null;
// 实际跑起来的模型/后端：导出时写进 meta，否则事后无法判断数据出自哪一档
let activeModel = null;
let activeDelegate = null;
// 手部模型是否在本会话里成功加载过。停止/切换输入后 handReady 会变成 false，
// 但已记录的帧仍是用它产出的，导出 meta 必须保留这个信息（同 activeModel 的理由）。
let activeHandModel = null;
// 每人一条判定流水线：SignalEngine / ActionEngine 里全是有记忆的部件（滤波、滞回、计数相位），
// 两个人共用一套会互相打断。单人道仍然只有一条（track_id 固定 0），行为与以前一致。
let pipelines = new PersonPipelines(activeParams);
let tracker = new Tracker(resolveParams(activeParams).signals.track);
let ppeMonitor = new PpeMonitor(resolveParams(activeParams).signals.ppe);
// 多人感知参数（平铺检测的块数等）；换 profile 时同步，逐帧直接读
let multiCfg = resolveParams(activeParams).perception.multi;
// 单人道漏检补救参数（见 params.js perception.single）
let singleCfg = resolveParams(activeParams).perception.single;
// RTMPose 参数（见 params.js perception.rtmpose）
let rtmposeCfg = resolveParams(activeParams).perception.rtmpose;
// 人物有效性门（见 params.js perception.personGate）：低清晰度特写里的「手+取样管」误检
let personGateBaseCfg = resolveParams(activeParams).perception.personGate;
// 按当前档位解析后的门限：MediaPipe 档位 = 上面的原值；RTMPose 档位用 perception.rtmpose 的 gateMin*
// （除非 profile 显式写了 perception.personGate.minScore / minAnchorVis）。
let personGateCfg = personGateBaseCfg;

/**
 * 按当前模型档位刷新「依赖分数分布/维度的判定参数」：
 *   - personGate 的 minScore/minAnchorVis（resolvePersonGateForModel）；
 *   - signals/actions 的模型专属阈值（resolveParamsForModel：RTMPose 用 perception.rtmpose.thresholds，
 *     MediaPipe 用 DEFAULT_PARAMS 原值），并重建 PersonPipelines（里面的 SignalEngine/ActionEngine
 *     构造时固化阈值，只改引用不重建会继续用旧门）；
 *   - 同步 scaleCfg / handVisMin / armhint tooltip 读的 signalsCfg/operatingCfg/holdsCfg，
 *     保证界面 tooltip 写的阈值与引擎实际执行的一致。
 * 注意：profile 的 minScore 等显式覆盖优先级最高（resolveParamsForModel 内保证）。
 */
function refreshModelScopedParams(model) {
  const m = model || $('modelSel')?.value || activeModel || DEFAULT_RTMPOSE_MODEL;
  personGateCfg = resolvePersonGateForModel(
    { perception: { personGate: personGateBaseCfg, rtmpose: rtmposeCfg } }, activeParams, m,
  );
  const mp = resolveParamsForModel(activeParams, m);
  activeParamsHash = paramsHash(activeParams, m);
  pipelines = new PersonPipelines(mp);
  signalsCfg = mp.signals;
  holdsCfg = mp.actions.holds;
  operatingCfg = mp.signals.arm.operating;
  operatingHolds = mp.actions.holds;
  nearEquipmentCfg = mp.signals.arm.nearEquipment;
  nearEquipmentHolds = mp.actions.holds;
  operatingRoi = hasRegionConfig(operatingCfg);
  handVisMin = mp.signals.visMin;
  scaleCfg = {
    minHipVis: signalsCfg.minTorsoVis,
    minShoulderVis: signalsCfg.minTorsoVis,
    shoulderToTorso: signalsCfg.shoulderToTorso,
  };
}
// 无人体时仍识别手（只显示手势，不判身体动作）；见 params.js perception.handsOnly
let handsOnlyCfg = resolveParams(activeParams).perception.handsOnly;
// operating 的 profile 配置：ROI 是静态配置，没有画面时也要能告诉用户不可用，
// 阈值/保持窗也要进 tooltip，不能写死默认值（refuel 覆盖了 1500ms 与肘兜底阈值）。
let operatingCfg = resolveParams(activeParams).signals.arm.operating;
let operatingHolds = resolveParams(activeParams).actions.holds;
let nearEquipmentCfg = resolveParams(activeParams).signals.arm.nearEquipment;
let nearEquipmentHolds = resolveParams(activeParams).actions.holds;
// armhint 的 tooltip 要跟 profile 走的完整 signals/actions.holds（drain/oil/reach/carry 等）
let signalsCfg = resolveParams(activeParams).signals;
let holdsCfg = resolveParams(activeParams).actions.holds;
// 检测层尺度/bbox 门限：与 signals.js 同一套可见度口径（见 pose.js personScale）
let scaleCfg = {
  minHipVis: signalsCfg.minTorsoVis,
  minShoulderVis: signalsCfg.minTorsoVis,
  shoulderToTorso: signalsCfg.shoulderToTorso,
};
let operatingRoi = hasRegionConfig(operatingCfg);
let objectCfg = resolveParams(activeParams).perception.objects;
let lastObjectTs = 0;   // 物体检测的最小间隔门控（见 params.objects.intervalMs）
let multiNumPoses = 3;
// 感知层开关：默认关，保持"单人 + 无物体检测"的原行为（多开两个模型很吃 GPU）
let multiOn = false;
let objectOn = false;
let objectReady = false;
let multiReady = false;
let multiCfgKey = '';   // 建多人估计器时的 multiConfigKey（RTMPose 只含 model|numPoses；MediaPipe 另含 detConf|presenceConf），profile 变了要重建
let objectError = null;
let multiError = null;
let objectBusy = false;   // ONNX 后端同一时刻只允许一帧在推理（见 loop()）
// 当前这段记录实际用过的物体检测器指纹：录完关掉/自动失败后仍保留，导出 meta 不能丢。
// 与 activeModel/activeHandModel 同一理由；resetRuntime 开新一段记录时清空。
let lastObjectMeta = null;
// 确定性回放时在每帧末尾 await 这次推理：否则「框什么时候回来」取决于 CPU 快慢，
// 同一份素材两次回放会得到不同的 objects 序列（详见 detReplay）。
let objectInflight = null;
let objectGen = 0;        // 物体检测器代次：换 profile/关开关时 +1，作废在途的创建与推理
// 运行时代次：每次 resetRuntime（换输入/重播/清空） +1。异步推理（图片的物体检测）
// 回来时用它作废旧画面/旧参数的结果；不能复用 objectGen——那会连检测器一起重建。
let runtimeGen = 0;
let replaySeq = 0;        // 重播代次：快速连点时只让最后一次的 seek→play 生效
let profileLoaded = false;   // initProfile() 完成（无头脚本等它再改开关，避免抢跑用默认参数建模型）
let multiMaxFromSettings = false;   // 用户保存过多人数选择后，profile 不再覆盖它

// 每帧各阶段的耗时（EMA，毫秒）：吞吐优化不能靠猜，state.timing 暴露给无头脚本。
const stageMs = { pose: 0, hands: 0, objects: 0, draw: 0, total: 0, n: 0 };
const ema = (old, v) => old + (v - old) * 0.15;
let lastObjects = [];
// 这批 lastObjects 是哪次检测产生的（毫秒，与 ts 同基准）。设备框的时序确认靠它
// 区分「新一次检测」和「两次检测之间沿用上一帧结果」，否则一次误检会在重复帧里攒够命中。
let lastObjectsTs = null;
let lastVerdicts = [];


// 手势稳定器：**按 track_id 各一套** L/R/U。streak 是累计命中计数，全局一套时
// A 的手势会推着 B 的状态走（PLAN §16.3 R12-2）；单人道固定用 track 0，路由不变。
// streak 从 params 读，profile 才能调；keepMs 用稳定器默认值（250ms），目前未暴露成参数。
function makeShapeStable(params) {
  return new TrackShapeStabilizers(resolveParams(params).signals.gesture);
}
let shapeStable = makeShapeStable(activeParams);
// 无人体（hands-only）帧专用的手势稳定器：没有 track 可归属，用独立实例，
// 避免把「旁边只有一只手」的状态写进 track 0 的稳定器（人重新出现时会串手势）。
let handsOnlyStable = makeShapeStable(activeParams);

/** 换参数要重建引擎：滤波器和计数器持有状态，只改字段会让它们停在上一次的参数上 */
function applyParams(params, name = 'default') {
  // 先校验再落地：非法组合（如 boxMaxAgeMs 覆盖不了 objects.intervalMs）直接抛给调用方，
  // loadProfile 会显示错误并保留上一个 profile。不能先改 activeParams 再报错——
  // 那时引擎已经按半套参数重建，界面上的 profile 名与真实阈值对不上。
  const resolved = validateParams(params || {}, $('modelSel')?.value);
  activeParams = params || {};
  profileName = name;
  // 换参数必须重建：滤波器和计数器持有状态，只改字段会让它们停在上一次的参数上
  // （PersonPipelines 由下方 refreshModelScopedParams 按模型档位解析阈值后统一重建）
  tracker = new Tracker(resolved.signals.track);
  ppeMonitor = new PpeMonitor(resolved.signals.ppe);
  multiCfg = resolved.perception.multi;
  singleCfg = resolved.perception.single;
  rtmposeCfg = resolved.perception.rtmpose;
  personGateBaseCfg = resolved.perception.personGate;
  handsOnlyCfg = resolved.perception.handsOnly;
  // 先填一遍未按模型覆盖的基线值，随后 refreshModelScopedParams 覆盖为当前模型实际执行值
  signalsCfg = resolved.signals;
  holdsCfg = resolved.actions.holds;
  operatingCfg = signalsCfg.arm.operating;
  operatingHolds = holdsCfg;
  nearEquipmentCfg = signalsCfg.arm.nearEquipment;
  nearEquipmentHolds = holdsCfg;
  scaleCfg = {
    minHipVis: signalsCfg.minTorsoVis,
    minShoulderVis: signalsCfg.minTorsoVis,
    shoulderToTorso: signalsCfg.shoulderToTorso,
  };
  handVisMin = signalsCfg.visMin;
  refreshModelScopedParams();
  objectCfg = resolved.perception.objects;
  // 换参数/模型后允许补救路径重新尝试建 IMAGE 估计器
  fallbackPoseFailed = false;
  shapeStable = makeShapeStable(activeParams);
  handsOnlyStable = makeShapeStable(activeParams);
  // activeParamsHash 由 refreshModelScopedParams 按当前档位（含 RTMPose 专属阈值）写入
  // 场景档可以声明"这个场景需要多人/物体检测"：profile 里写 perception.multi.enabled
  // 就直接把开关带上，否则每一次换场景都要人工记得勾两个复选框。
  //
  // 必须看**原始 profile**，不能看 resolveParams() 的结果：resolveParams 会把默认值
  // 补进 perception.multi.enabled=false，于是任何 profile（包括启动时加载的默认档）
  // 都会把用户上次保存的开关静默关掉。
  const declared = activeParams.perception || {};
  if (typeof declared.multi?.enabled === 'boolean') multiOn = declared.multi.enabled;
  if (typeof declared.objects?.enabled === 'boolean') objectOn = declared.objects.enabled;
  if (objectOn) lastObjectTs = 0;
  // 换 profile 可能换物体后端/模型（mediapipe ↔ onnx）：旧实例必须重建，否则
  // objectReady 还是 true，ensureObjectDetector 会直接返回旧后端（和 maxPersons 同类的坑）。
  // 不管新旧 profile 是否开物体检测都作废旧实例：profile 可能把 objects 从开改成关，
  // 旧实例留着会让下次勾选直接复用旧后端/旧标签（ensureObjectDetector 看到 ready 就返回）。
  invalidateObjectDetector();
  if (objectOn && mode !== 'idle') ensureObjectDetector().catch(() => {});
  // profile 里的 maxPersons 之前完全没生效：ensureMultiEstimator 直接读工具栏 select，
  // 而 select 固定默认 3，profile 写 4 也跑 3（MOT17 A/B 因此白跑）。这里在没有
  // 用户保存过选择时，用 profile 的值初始化 select；有保存值时以用户选择为准。
  const wantMax = Number(declared.multi?.maxPersons) || 0;
  if (wantMax && !multiMaxFromSettings) {
    const el = $('multiSel');
    const v = String(Math.min(4, Math.max(1, wantMax)));
    if ([...el.options].some((o) => o.value === v)) el.value = v;
  }
  // numPoses（以及 MediaPipe 档的 detConf/presenceConf）是建模型时固化的：profile 改了这些值，估计器必须重建，
  // 否则界面上显示新 profile，多人推理还在用旧的人数上限/检测阈值。
  if (multiOn && multiReady && multiCfgKey && desiredMultiKey() !== multiCfgKey) {
    closeMultiEstimator();
    multiReady = false;
    multiCfgKey = '';
    if (mode !== 'idle') ensureMultiEstimator().catch(() => {});
  }
  $('chkMulti').checked = multiOn;
  $('chkObjects').checked = objectOn;
  $('multiSel').hidden = !multiOn;
  handRoiCfg = resolved.signals.hand.roi;
  resetRuntime();
  // 阈值变了，准确率报告可能过期：重算提示文案里的参数指纹比对
  refreshAccuracy();
}

async function loadProfile(url) {
  try {
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const raw = await res.json();
    // applyParams 先校验参数；抛错时 profileModel 不能已经改掉（否则状态栏/报告的档位对不上）
    applyParams(profileParams(raw), profileNameOf(raw, url));
    profileModel = typeof raw.model === 'string' && raw.model ? raw.model : null;
    // 不要覆盖状态栏的输入状态；profile 名显示在工具条
    updateProfileTag();
    return true;
  } catch (e) {
    setStatus(`profile 加载失败：${e.message}`, 'err');
    return false;
  }
}

/**
 * 工具条上的 profile 标签：名字 + 声明的模型档位。
 * 档位不一致时标黄并给 title 说明 —— 不是错误（阈值仍能跑），但报告不能拿它当同一套阈值。
 */
function updateProfileTag() {
  const tag = $('profileTag');
  if (!tag) return;
  const label = profileName === 'default' ? '默认阈值' : profileName;
  const mismatch = !!(profileModel && activeModel && profileModel !== activeModel);
  tag.textContent = profileModel ? `${label} · ${profileModel}` : label;
  tag.hidden = false;
  tag.classList.toggle('warn', mismatch);
  tag.title = mismatch
    ? `profile 声明 model=${profileModel}，当前 ${activeModel}；阈值是按另一个档位校准的`
    : profileModel ? `阈值按 model=${profileModel} 校准` : '';
}

// —— profile 切换 -------------------------------------------------------
// 默认 + 固定 profile 来自 PROFILES；?profile= 或上次保存的 URL 作为「自定义」项。

function profileEntry(id) {
  if (id === CUSTOM_PROFILE && customProfileUrl) return { id, label: '自定义', url: customProfileUrl };
  return PROFILES.find((p) => p.id === id) || null;
}

function ensureCustomProfileOption(url) {
  customProfileUrl = url || null;
  const sel = $('profileSel');
  let opt = sel.querySelector(`option[value="${CUSTOM_PROFILE}"]`);
  if (!url) {
    if (opt) opt.remove();
    return;
  }
  if (!opt) {
    opt = document.createElement('option');
    opt.value = CUSTOM_PROFILE;
    sel.appendChild(opt);
  }
  opt.textContent = `自定义（${url.split('/').pop()}）`;
}

/**
 * 切换 profile：成功才更新 lastProfileId 并保存；失败恢复上一个选项与参数。
 * 切换会清空已记录的帧——参数变了，旧帧就不是同一套阈值下的数据了。
 */
async function switchProfile(id, { announce = true } = {}) {
  const sel = $('profileSel');
  const entry = profileEntry(id);
  if (!entry) return false;
  const prev = lastProfileId;
  if (announce) setStatus(`加载 profile：${entry.label}…`, 'busy');
  sel.disabled = true;
  let ok = true;
  if (entry.url) ok = await loadProfile(entry.url);
  else { profileModel = null; applyParams({}, 'default'); updateProfileTag(); }
  sel.disabled = false;
  if (!ok) {
    sel.value = prev;
    updateProfileTag();
    setStatus(`profile 加载失败，保留「${profileEntry(prev)?.label || prev}」`, 'err');
    return false;
  }
  lastProfileId = id;
  sel.value = id;
  saveSettings();
  if (announce) setStatus(`已切换 profile：${entry.label}（记录已清空）`, 'ok');
  return true;
}

/** 启动时决定用哪个 profile：URL 参数 > 上次保存 > 默认 */
async function initProfile() {
  const saved = readSettings().profile;
  const savedProfile = saved && typeof saved === 'object' ? saved : null;
  let id = 'default';
  if (profileUrl) {
    ensureCustomProfileOption(profileUrl);
    id = CUSTOM_PROFILE;
  } else if (savedProfile?.id === CUSTOM_PROFILE && savedProfile.url) {
    ensureCustomProfileOption(savedProfile.url);
    id = CUSTOM_PROFILE;
  } else if (savedProfile?.id && PROFILES.some((p) => p.id === savedProfile.id)) {
    id = savedProfile.id;
  }
  $('profileSel').value = id;
  if (id === 'default') {
    lastProfileId = 'default';
    applyParams({}, 'default');
    updateProfileTag();
  } else {
    await switchProfile(id, { announce: false });
  }
}

let estimatorReady = false;
let handReady = false;
// 动作准确率：只来自标注数据上的评估报告（web/accuracy.json，npm run accuracy 生成）。
// 没有报告时 accuracyById 全是「未评估」——不拿规则自估冒充实测值。
let accuracyReport = null;
let accuracyById = {};
let mode = 'idle';
let rafId = null;
let lastVideoTime = -1;
let lastInferTs = 0;
let lastUiTs = 0;
let lastResult = null;
let frameLog = [];
let fps = 0;
let fpsFrames = 0;
let fpsWindowTs = 0;
let currentStream = null;
let autoLoaded = false;
let lastTs = 0;          // MediaPipe 要求时间戳严格递增
let handFails = 0;       // 手部推理连续失败计数
let lastLogVideoTime = -1; // 上一次写进 frameLog 的 video_time（秒）
let videoWrapDetected = false; // 文件模式下检测到 currentTime 回退（循环回绕 / 手动拖回）
// 当前挂在 <video> 上的 blob URL。**只在换源/停止时释放**：
// 媒体元素是边播边按 range 读的，大文件播到缓冲边界要重新读一次，
// 提前 revoke 会让视频直接停住（见 useVideoSource 里的注释）。
let videoBlobUrl = null;
// —— 输入/设置状态 ——
let cameraFacing = 'user';      // 'user' | 'environment'
let cameraDeviceId = null;      // enumerateDevices 的 deviceId
let cameraDevices = [];         // 当前可用的 videoinput
let customProfileUrl = null;    // ?profile= 或上次保存的自定义 profile
let lastProfileId = 'default';  // 最近一次成功应用的 profile（失败时回退用）
let activeParamsHash = paramsHash({});
// 腕部 ROI 补检参数：每帧都要用，不能在主循环里 deepMerge 一次参数树
let handRoiCfg = resolveParams({}).signals.hand.roi;
let handVisMin = resolveParams({}).signals.visMin;
let logDropped = 0;             // 超过当前模式上限被裁掉的帧数（会话摘要要如实显示）
let seeking = false;            // 正在拖进度条：syncPlayer 不要覆盖用户拖动
let resumeAfterSeek = false;
let dragDepth = 0;
let profileReady = Promise.resolve(); // 启动时 profile 加载完成前不要开始输入
// 输入代次：摄像头/视频/图片的启动都要等模型或首帧，多个 await 之间用户可能已经换了输入。
// 每个入口先领一个 token，await 回来发现不是最新的一代就放弃——否则旧任务会覆盖新源，
// 或者旧任务的失败分支把刚加载好的新源一起清掉。
let inputSeq = 0;

const show = { skeleton: true, hands: true, points: true, mirror: true };
const autoSrc = new URLSearchParams(location.search).get('src');
applyStoredSettings();

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
// r3 = 毫米。世界坐标用 r3：骨长守卫的容差是 20%，1cm 取整（r2）在边界帧会把可用的臂
// 误判成 bone_blocked，离线回放与页面当场判定出现 1~2 帧差异（2026-12-01 评估器审查实测）。
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);

function setStatus(text, kind = '') {
  const el = $('status');
  el.textContent = text;
  el.className = `status ${kind}`;
}

// —— 设置持久化 ---------------------------------------------------------
// 刷新页面不该丢掉模型/帧率/开关；隐私模式下 localStorage 可能抛错，读写都要兜底。
function readSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      model: $('modelSel').value,
      delegate: $('delegateSel').value,
      fps: $('fpsCapSel').value,
      skeleton: $('chkSkeleton').checked,
      hands: $('chkHands').checked,
      multi: $('chkMulti').checked,
      multiMax: $('multiSel').value,
      objects: $('chkObjects').checked,
      points: $('chkPoints').checked,
      mirror: $('chkMirror').checked,
      loop: $('chkLoop').checked,
      // 2 = 默认姿态模型切到 RTMPose 后的版本标记（老 localStorage 里的 full 不再覆盖新默认）
      settingsVersion: 2,
      profile: { id: $('profileSel').value, url: customProfileUrl },
      cameraFacing,
      cameraDeviceId,
    }));
  } catch { /* 不持久化不影响运行 */ }
}

/** 把上次的选择写回控件；profile 由 initProfile() 在底部统一处理 */
function applyStoredSettings() {
  const s = readSettings();
  const pick = (id, v) => {
    const el = $(id);
    if (!el || v == null) return;
    const val = String(v);
    if ([...el.options].some((o) => o.value === val)) el.value = val;
  };
  // 老设置（无 settingsVersion=2）里存的 model 是 MediaPipe 档：首次升级让位给新默认 RTMPose，
  // 之后用户在页面手动切模型会写 settingsVersion=2，正常记忆用户选择。其余 fps/profile 等设置照常恢复。
  pick('modelSel', s.settingsVersion === 2 ? s.model : DEFAULT_RTMPOSE_MODEL);
  pick('delegateSel', s.delegate);
  pick('fpsCapSel', s.fps);
  if (typeof s.skeleton === 'boolean') show.skeleton = s.skeleton;
  if (typeof s.hands === 'boolean') show.hands = s.hands;
  if (typeof s.points === 'boolean') show.points = s.points;
  if (typeof s.mirror === 'boolean') show.mirror = s.mirror;
  // 多人/物体：模型是懒加载的，这里只恢复开关状态，真正的实例在第一次推理前建
  if (typeof s.multi === 'boolean') multiOn = s.multi;
  if (typeof s.objects === 'boolean') objectOn = s.objects;
  if (s.multiMax) {
    const el = $('multiSel');
    if ([...el.options].some((o) => o.value === String(s.multiMax))) {
      el.value = String(s.multiMax);
      multiMaxFromSettings = true;
    }
  }
  $('chkMulti').checked = multiOn;
  $('chkObjects').checked = objectOn;
  $('multiSel').hidden = !multiOn;
  $('chkSkeleton').checked = show.skeleton;
  $('chkHands').checked = show.hands;
  $('chkPoints').checked = show.points;
  $('chkMirror').checked = show.mirror;
  stage.classList.toggle('mirror', show.mirror);
  if (typeof s.loop === 'boolean') $('chkLoop').checked = s.loop;
  if (s.cameraFacing === 'user' || s.cameraFacing === 'environment') cameraFacing = s.cameraFacing;
  if (typeof s.cameraDeviceId === 'string' && s.cameraDeviceId) cameraDeviceId = s.cameraDeviceId;
}

// —— 模型 ---------------------------------------------------------------

let initPromise = null;

/** 懒加载：只有真的要跑输入时才建模型（页面一打开就建 GPU 上下文，多开几个标签页很吃内存） */
async function ensureEstimator() {
  if (estimatorReady) return true;
  if (!initPromise) {
    initPromise = initEstimator().finally(() => { initPromise = null; });
  }
  await initPromise;
  return estimatorReady;
}

async function initEstimator() {
  const model = $('modelSel').value;
  const rtmpose = isRtmposeModel(model);
  const want = rtmpose ? 'wasm' : $('delegateSel').value;
  // 注：MediaPipe PoseLandmarker 在 VIDEO 模式下只返回 1 个人（实测 max_persons=1，
  // 即使 numPoses=2；IMAGE 模式能返回多人）。真多人需要先跑 person detector 再逐框推理。
  const numPoses = 1;
  setStatus('模型加载中…', 'busy');
  estimatorReady = false;
  // 加载期间锁住选择框：换模型/后端会重新建 estimator，连点会互相打架
  const modelSel = $('modelSel');
  const delegateSel = $('delegateSel');
  modelSel.disabled = true;
  delegateSel.disabled = true;
  delegateSel.title = rtmpose
    ? 'RTMPose 固定走 onnxruntime-web（WASM）；此下拉只影响手部模型（与 MediaPipe 姿势档）的 GPU/CPU 后端'
    : '推理后端';

  try {
    const candidates = rtmpose ? ['wasm'] : (want === 'GPU' ? ['GPU', 'CPU'] : ['CPU']);
    let lastErr = null;
    for (const delegate of candidates) {
      try {
        // detConf/presenceConf/trackingConf 只在 MediaPipe 档被消费；RTMPose 不读，不传
        const mpConf = rtmpose ? {} : {
          detConf: singleCfg.detConf, presenceConf: singleCfg.presenceConf, trackingConf: singleCfg.trackingConf,
        };
        await createEstimator({
          model, delegate, runningMode: rtmpose ? 'IMAGE' : 'VIDEO', numPoses, ...mpConf,
        });
        estimatorReady = true;
        activeModel = model;
        activeDelegate = delegate;
        // 切模型后人物门和信号/动作阈值都要换：RTMPose 用 SimCC 分布与纯 2D 标定的门限，MediaPipe 用原默认
        refreshModelScopedParams(model);
        updateModelInfo();
        const mismatch = !!(profileModel && profileModel !== model);
        setStatus(
          `就绪 · ${model}/${delegate}${mismatch ? ` · ⚠ profile 需 ${profileModel}` : ''}`,
          mismatch ? 'busy' : 'ok',
        );
        updateProfileTag();
        refreshAccuracy();
        resetRuntime();
        // 手部仍是 MediaPipe HandLandmarker，只认 'GPU'|'CPU'，不能传 'wasm'
        const handWant = $('delegateSel').value === 'GPU' ? 'GPU' : 'CPU';
        await initHands(handWant);
        if (autoSrc && !autoLoaded) {
          autoLoaded = true;
          // ?src= 也可以指向图片（用于自检 / 分享单张素材）
          if (/\.(jpe?g|png|webp|gif|bmp|avif)(\?|$)/i.test(autoSrc)) useImageSource(autoSrc);
          else useVideoSource(autoSrc, { loop: $('chkLoop').checked });
        }
        return true;
      } catch (e) {
        // 创建期间用户又切了模型/后端：这不是加载失败，新请求会接手。
        // 不能落到下面的 CPU 兜底——那会用旧档位再发一次创建，把新请求顶掉。
        if (isSuperseded(e)) return false;
        lastErr = e;
      }
    }
    // 不把 activeModel 清空：已经录下的帧仍属于上一档模型，导出的 meta 要如实写。
    // 工具条显示由 updateModelInfo() 依据 estimatorReady 决定。
    updateModelInfo();
    // 新增模型档位时最容易踩的坑：models/ 里没有对应 .task（不进 git）。
    // 错误信息里直接给出补救命令，别让用户对着 404 猜。
    setStatus(`模型加载失败：${lastErr?.message || 'unknown'} · 先运行 scripts/fetch-assets.py`, 'err');
    return false;
  } finally {
    modelSel.disabled = false;
    delegateSel.disabled = false;
  }
}

// 手部初始化做串行化：快速开关「手部」会并发两次 createHandEstimator，
// 两边都看到槽位为空、各建一个实例，后一个覆盖前一个，前一个的显存就泄漏了。
let handsInitPromise = null;
let handsInitGen = -1;

// 关闭/释放手部的代次：创建是异步的，停止/取消勾选后必须让在途创建的结果作废，
// 否则「点了停止又回来」会把实例装回去并设 handReady=true（模型句柄已释放但状态说就绪）。
let handsGen = 0;

/** 释放手部实例并让在途创建作废。所有「关闭手部」的入口都走这里。 */
function releaseHands() {
  ++handsGen;
  handReady = false;
  closeHandEstimator();
}

async function initHands(delegate) {
  if (handsInitPromise) {
    // 只有同一代次的在途任务可以复用；停止/关闭后再打开时必须排到它后面重建，
    // 否则新调用会拿到一个注定被代次检查作废的 promise，手部再也起不来。
    if (handsInitGen === handsGen) return handsInitPromise;
    await handsInitPromise.catch(() => {});
  }
  const gen = handsGen;
  handsInitGen = gen;
  const p = doInitHands(delegate, gen).finally(() => {
    if (handsInitPromise === p) { handsInitPromise = null; handsInitGen = -1; }
  });
  handsInitPromise = p;
  return p;
}

async function doInitHands(delegate, gen) {
  handReady = false;
  handFails = 0;   // 自动关闭后重新打开：别让旧计数立刻再触发一次关闭
  if (!show.hands) {
    // 手部关闭时要真的把实例放掉，否则换模型后旧的 VIDEO/IMAGE 实例仍各占一份显存。
    closeHandEstimator();
    return;
  }
  for (const d of delegate === 'GPU' ? ['GPU', 'CPU'] : ['CPU']) {
    try {
      await createHandEstimator({ delegate: d, runningMode: 'VIDEO', numHands: 2 });
      // 建模型期间用户可能已经停止/关掉手部：代次变了就释放刚建好的实例，状态保持关闭。
      if (gen !== handsGen || !show.hands) { closeHandEstimator(); return; }
      handReady = true;
      activeHandModel = 'hand_landmarker';
      // ROI 补检需要独立的 IMAGE 实例（VIDEO 实例用于整帧追踪，混用会把裁图当成下一帧）。
      // 建不起来不致命：退回纯整帧检测，只是远景手部动作会漏。
      try {
        await createHandEstimator({
          delegate: d, runningMode: 'IMAGE', numHands: 1,
          detConf: 0.3, presenceConf: 0.3,
        });
      } catch { /* ROI 补检不可用 */ }
      if (gen !== handsGen || !show.hands) { closeHandEstimator(); return; }
      handReady = handsReady('VIDEO');
      return;
    } catch { /* 手部模型失败不影响主体识别 */ }
  }
}

// —— 感知层开关：多人 / 物体检测 -------------------------------------------
// 懒加载，理由同姿态模型：页面一打开就建 GPU 上下文，多开几个标签页很吃内存。

let multiInitPromise = null;
// 创建期间 profile/人数上限变了：本次 applyParams 看到 multiReady=false 跳过了重建，
// 等当前创建结束后必须再按新配置建一次（否则旧人数上限/检测阈值一直生效）。
let multiRecreatePending = false;
// 单人道漏检补救（perception.single.fallback）的失败记忆：
// 建不起来就不要再每帧重试——和多人开关失败时一样的坑（每帧建一次模型会拖垮主循环）。
let fallbackPoseFailed = false;
/** 当前参数/工具栏下，多人估计器应有的配置指纹。profile 切换后与 multiCfgKey 比对。 */
function desiredMultiKey() {
  const cfg = resolveParams(activeParams).perception.multi;
  const numPoses = Math.max(1, Math.min(4, Number($('multiSel')?.value) || cfg.maxPersons));
  return multiConfigKey($('modelSel')?.value || activeModel, numPoses, cfg);
}

async function ensureMultiEstimator({ quiet = false, keepForFallback = false } = {}) {
  if (multiReady) return true;
  if (multiInitPromise) return multiInitPromise;
  multiInitPromise = (async () => {
    const model = $('modelSel').value;
    const want = $('delegateSel').value;
    const cfg = resolveParams(activeParams).perception.multi;
    const numPoses = Number($('multiSel')?.value) || cfg.maxPersons;
    multiNumPoses = Math.max(1, Math.min(4, numPoses | 0));
    const rtmpose = isRtmposeModel(model);
    for (const delegate of (rtmpose ? ['wasm'] : (want === 'GPU' ? ['GPU', 'CPU'] : ['CPU']))) {
      try {
        // detConf/presenceConf 只在 MediaPipe 档被消费；RTMPose 不读，不传
        const mpConf = rtmpose ? {} : { detConf: cfg.detConf, presenceConf: cfg.presenceConf };
        await createMultiEstimator({
          model, delegate, numPoses, ...mpConf,
        });
        multiReady = multiEstimatorInfo().ready;
        if (multiReady) {
          const key = multiConfigKey(model, multiNumPoses, cfg);
          multiCfgKey = key;
          multiError = null;
          if (!multiOn && !keepForFallback) {
            // 创建期间用户关掉了多人：实例没人消费，别白占显存；下次打开重新建。
            // keepForFallback=true 是单人漏检补救（fallbackPersons）：它要的正是
            // 「没开多人时也有实例」。不保留的话实例建完立刻被关掉、multiReady 仍为 false，
            // 下一帧再建一次——每帧建/关一个 GPU 图会把 WebGL context 耗尽，
            // context 被回收后 MediaPipe 会 Aborted、页面主线程卡死（b787_jar 片头实测）。
            closeMultiEstimator();
            multiReady = false;
            multiCfgKey = '';
          } else if (desiredMultiKey() !== key) {
            // 创建期间切了 profile / 改了人数：旧实例的参数已经过时。先关掉，
            // 在当前 promise 结束后按新配置重建（不能在这里递归——multiInitPromise 还是自己）。
            closeMultiEstimator();
            multiReady = false;
            multiCfgKey = '';
            multiRecreatePending = true;
          }
          return true;
        }
      } catch (e) {
        if (isSuperseded(e)) return false;
        multiError = e.message;
      }
    }
    // 补救路径是后台优化，失败不该覆盖用户正在看的输入状态（主路径仍可用）
    if (!quiet) setStatus(`多人模型加载失败：${multiError || 'unknown'}`, 'err');
    return false;
  })().finally(() => {
    multiInitPromise = null;
    if (multiRecreatePending) {
      multiRecreatePending = false;
      ensureMultiEstimator().catch(() => {});
    }
  });
  return multiInitPromise;
}

/**
 * 单人道漏检补救：VIDEO 模式整帧 0 人时，用 IMAGE 模式（detConf 0.3）再看一次。
 *
 * 为什么需要：VIDEO 模式的检测器阈值 0.5，半身/被设备挡住/贴边的人经常一个都回不来；
 * 同一帧用 IMAGE 模式 + 0.3 往往能检出上半身。正常帧仍走 VIDEO 模式（模型内跟踪更稳），
 * 所以只在这个补救路径上多付一次推理。
 *
 * 失败不打断主循环：建不起模型就记住失败，不每帧重试（与多人开关失败同一个坑）。
 * @returns {Array} toPersons 结构；失败/未就绪时为空数组
 */
function fallbackPersons(v, w, h) {
  // RTMPose 每帧本来就是独立的全帧 RTMDet-nano 人框检测，没有 MediaPipe VIDEO 跟踪锁丢失问题，无需二次补检
  if (isRtmposeModel(activeModel)) return [];
  if (!singleCfg.fallback || fallbackPoseFailed) return [];
  if (!multiReady) {
    if (!multiInitPromise) {
      // quiet：用户没开多人，补救失败不该把状态栏改成「多人模型加载失败」。
      // keepForFallback：补救要的实例必须留住（见 ensureMultiEstimator 的同名分支），
      // 否则每帧重建/关闭 GPU 图，把 WebGL context 耗尽后页面会卡死。
      ensureMultiEstimator({ quiet: true, keepForFallback: true }).then((ok) => {
        // 建好但没留住（multiReady 仍为 false）也算失败：补救不能变成每帧重试。
        if (!ok || !multiReady) fallbackPoseFailed = true;
      }).catch(() => { fallbackPoseFailed = true; });
    }
    return [];
  }
  try {
    const minScore = Number(singleCfg.fallbackMinScore) || 0.45;
    return toPersons(detectMultiImage(v), w, h, scaleCfg)
      .filter((p) => (p.score ?? 0) >= minScore);
  } catch {
    return [];
  }
}

let objectInitPromise = null;

/** 关掉物体检测并作废所有在途操作（创建/推理）。换 profile、关开关、换 delegate 都走这里。 */
function invalidateObjectDetector() {
  objectGen++;
  closeObjectDetector();
  objectReady = false;
  objectBusy = false;
  objectError = null;   // 旧配置的失败信息不要挂到新配置上
  lastObjects = [];     // 旧检测框不能留到新后端/新 profile 里
  lastObjectsTs = null;
}

async function ensureObjectDetector() {
  if (objectReady) return true;
  if (objectInitPromise) return objectInitPromise;
  const gen = objectGen;
  objectInitPromise = (async () => {
    const cfg = resolveParams(activeParams).perception.objects;
    // 用 profile 声明的 delegate，不跟工具栏的 GPU/CPU：物体检测模型对 GPU delegate 敏感，
    // 不支持时会 trap 掉整个 wasm 运行时（连带姿态/手部一起挂），必须由模型自己声明。
    try {
      await createObjectDetector({
        backend: cfg.backend,
        model: cfg.model, delegate: cfg.delegate,
        maxResults: cfg.maxResults, scoreThreshold: cfg.scoreThreshold,
        labels: cfg.labels, inputSize: cfg.inputSize, iouThreshold: cfg.iouThreshold,
        requireManifest: cfg.requireManifest,
        runningMode: 'VIDEO',
      });
      if (gen !== objectGen) {
        // 创建期间 profile/开关变了：这是旧配置的实例，关掉；返回 'superseded' 而不是 false，
        // 调用方不能把它当成"加载失败"去关掉新 profile 声明的物体检测。
        invalidateObjectDetector();
        return 'superseded';
      }
      objectReady = objectInfo().ready;
      if (objectReady) {
        objectError = null;
        // 记录这段数据实际用的检测器指纹；之后关掉/自动失败也不丢（C5）
        lastObjectMeta = objectMetaSnapshot();
        return true;
      }
    } catch (e) {
      if (gen !== objectGen) return 'superseded';   // 旧代次的失败不影响新配置
      objectError = e.message;
    }
    setStatus(`物体检测不可用：${objectError || 'unknown'}`, 'err');
    return false;
  })().finally(() => { objectInitPromise = null; });
  return objectInitPromise;
}

function resetRuntime() {
  // 上一段在途的异步推理（物体检测）属于旧输入/旧参数：代次 +1 后结果不再写回
  // （只推代次、不关检测器：切输入/重播可以继续用同一个模型实例）。
  ++runtimeGen;
  resetPoseState();
  cancelHardcase();
  pipelines.reset();
  tracker.reset();
  ppeMonitor.reset();
  fallbackPoseFailed = false;   // 新输入/新会话允许补救路径重试一次
  lastVerdicts = [];
  lastObjects = [];
  lastObjectsTs = null;
  frameLog = [];
  lastVideoTime = -1;
  lastObjectTs = 0;
  // 新的一段记录：没有重新启用物体检测就不该继承上一段的模型指纹
  lastObjectMeta = null;
  for (const k of Object.keys(stageMs)) stageMs[k] = 0;
  lastLogVideoTime = -1;
  videoWrapDetected = false;
  logDropped = 0;
  seeking = false;
  resumeAfterSeek = false;
  lastInferTs = 0;
  handFails = 0;
  // 新的一段记录：按当前判定路径定模式（之后只升不降，见 logMode 的说明）
  logMode = exportMulti() ? 'multi' : 'single';
  shapeStable.reset();
  handsOnlyStable.reset();
  // 引擎和计数都重置了，上一帧的判定结果就不再属于这套参数/输入：
  // 不清掉的话，暂停中的视频或切换 profile 后面板会继续显示旧结论。
  lastResult = null;
  renderReps({ grasp: 0 });
  resetTriggerBox();
  updateUI();
}

// —— 输入源 -------------------------------------------------------------

async function refreshCameraDevices() {
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    cameraDevices = all.filter((d) => d.kind === 'videoinput');
  } catch {
    cameraDevices = [];
  }
  syncPlayer();
}

/** 有多个摄像头（桌面）或移动端（可切前后）才显示「切换摄像头」 */
function cameraCanSwitch() {
  return (!!window.matchMedia && window.matchMedia('(pointer: coarse)').matches)
    || cameraDevices.length > 1;
}

// 摄像头一次只能起一条流：连点「切换摄像头」会并发两次 getUserMedia，
// 后一次把 currentStream 覆盖掉，前一条永远没人 stop（指示灯常亮、解码白跑）。
let cameraStarting = false;

async function startCamera(opts = {}) {
  if (cameraStarting) return;
  cameraStarting = true;
  const btn = $('btnCamera');
  const prevMode = mode;      // 失败时别连累已经在播的文件
  let assigned = false;       // 是否已经把摄像头流挂到 video 上（挂上后文件源就没了）
  const token = ++inputSeq;
  // 用户显式点了摄像头：不要再让 ?src= 的自动素材在模型就绪后反过来顶掉摄像头。
  if (autoSrc) autoLoaded = true;
  try {
    await profileReady;
    if (token !== inputSeq) return;
    stopStream();
    setStatus('摄像头启动中…', 'busy');
    btn.disabled = true;
    if (!(await ensureEstimator())) {
      if (token !== inputSeq) return;
      if (prevMode === 'file' && videoEl.getAttribute('src')) return;
      stopLoop();
      videoEl.srcObject = null;
      mode = 'idle';
      setActiveInput(null);
      syncPlayer();
      return;
    }
    const facing = opts.facing || cameraFacing;
    // 摄像头按钮重开时沿用上次的 deviceId；显式切 facing 时不带 deviceId
    const deviceId = (opts.deviceId !== undefined && opts.deviceId !== null)
      ? opts.deviceId
      : (opts.facing ? null : cameraDeviceId);
    const base = { width: { ideal: 1280 }, height: { ideal: 720 } };
    const constraints = (withDevice) => ({
      audio: false,
      video: withDevice
        ? { ...base, deviceId: { exact: withDevice } }
        : { ...base, facingMode: facing },
    });
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints(deviceId));
    } catch (e) {
      // 保存的 deviceId 可能已经不存在（换了设备/权限重置）：退回 facingMode
      if (!deviceId) throw e;
      cameraDeviceId = null;
      stream = await navigator.mediaDevices.getUserMedia(constraints(null));
    }
    // 等权限/设备期间用户可能已经改选了视频或图片：新输入优先，别把它顶掉。
    if (token !== inputSeq) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    // 摄像头真的起来了才清掉图片：失败时原来的画面还在
    clearPhoto();
    currentStream = stream;
    // 摘掉上一次文件源的 src（可能是已 revoke 的 blob），否则 srcObject 结束后
    // 元素可能又去加载那个失效地址。
    videoEl.removeAttribute('src');
    releaseVideoBlob();
    videoEl.srcObject = stream;
    assigned = true;
    videoEl.loop = false;
    await videoEl.play();
    mode = 'camera';
    placeholder.hidden = true;
    setActiveInput('camera');
    const track = stream.getVideoTracks()[0];
    cameraDeviceId = track?.getSettings?.().deviceId || deviceId || null;
    cameraFacing = facing;
    await refreshCameraDevices();
    resetRuntime();
    ensureLoop();
    setStatus(`就绪 · 摄像头${cameraDevices.length > 1 ? ' · 可切换' : ''}`, 'ok');
    saveSettings();
    syncPlayer();
  } catch (e) {
    // 已有更新的输入在启动：这次失败与新输入无关，不要把新输入的状态清掉。
    if (token !== inputSeq) return;
    // 摄像头没起来、文件源一点没动：保持原视频和已录帧，只报错。
    // （之前这里无条件 resetRuntime()，会把用户已录的一段数据清空）
    const keepCurrent = !assigned && ((prevMode === 'file' && videoEl.getAttribute('src'))
      || (prevMode === 'image' && !photoEl.hidden));
    if (keepCurrent) {
      setStatus(`摄像头不可用（${e.name}），原画面继续`, 'err');
      syncPlayer();
    } else {
      clearPhoto();
      placeholder.hidden = false;
      placeholder.querySelector('p').textContent = `摄像头不可用（${e.name}）`;
      placeholder.querySelector('.hint').textContent = '检查浏览器权限后点「摄像头」重试';
      setStatus('摄像头不可用', 'err');
      setActiveInput(null);
      mode = 'idle';
      // 已经拿到的流必须在这里停掉：play() 失败/权限中途变化时若不 stopStream，
      // 摄像头指示灯会一直亮着，直到下一次操作。
      stopStream();
      // 旧流已停：停循环、摘掉 srcObject，别让主循环继续拿停掉的流写帧
      stopLoop();
      videoEl.srcObject = null;
      // 不要 resetRuntime()：已经录到的帧仍然可以导出，清掉只会白丢数据
      syncPlayer();
    }
  } finally {
    cameraStarting = false;
    btn.disabled = false;
  }
}

/** 多个设备按 deviceId 轮换；单设备/移动端切 facingMode */
async function switchCamera() {
  if (mode !== 'camera') return;
  if (cameraDevices.length > 1) {
    const idx = cameraDevices.findIndex((d) => d.deviceId === cameraDeviceId);
    const next = cameraDevices[(idx + 1) % cameraDevices.length];
    await startCamera({ deviceId: next.deviceId, facing: cameraFacing });
  } else {
    await startCamera({ facing: cameraFacing === 'user' ? 'environment' : 'user' });
  }
}

function stopStream() {
  if (currentStream) {
    currentStream.getTracks().forEach((t) => t.stop());
    currentStream = null;
  }
}

function waitForVideoReady(el, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (el.readyState >= 2) return resolve();
    const cleanup = () => {
      el.removeEventListener('loadeddata', ok);
      el.removeEventListener('error', bad);
      clearTimeout(timer);
    };
    const ok = () => { cleanup(); resolve(); };
    const bad = () => { cleanup(); reject(new Error(`decode error code ${el.error?.code ?? '?'}`)); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('metadata 超时')); }, timeoutMs);
    el.addEventListener('loadeddata', ok);
    el.addEventListener('error', bad);
  });
}

async function useVideoSource(src, { loop = false, revoke = null } = {}) {
  const token = ++inputSeq;
  // 显式输入优先于 ?src= 的自动加载：手动选了视频后，别再让自动素材在模型就绪时顶掉它。
  autoLoaded = true;
  const stale = () => token !== inputSeq;
  // 本轮 blob 不再需要（还没挂上元素 / 已被更新的输入顶掉）。
  // 若元素此刻正挂着自己这个地址，必须先摘 src 再释放，否则会触发一次对失效 blob 的加载。
  const dropBlob = () => {
    if (!revoke) return;
    if (videoBlobUrl === revoke) {
      videoEl.removeAttribute('src');
      releaseVideoBlob();
    } else {
      URL.revokeObjectURL(revoke);
    }
  };
  await profileReady;
  if (stale()) {
    dropBlob();                            // 还没挂到 video 上，直接释放
    return false;
  }
  stopStream();
  if (!(await ensureEstimator())) {
    if (stale()) {
      dropBlob();
      return false;
    }
    // 模型起不来时，正在播的原文件 / 正在看的图片别跟着一起清掉
    if ((mode === 'file' && videoEl.getAttribute('src')) || (mode === 'image' && !photoEl.hidden)) {
      dropBlob();                          // 新 blob 从没挂到 video 上，直接释放
      syncPlayer();
      return false;
    }
    stopLoop();
    videoEl.srcObject = null;
    mode = 'idle';
    setActiveInput(null);
    dropBlob();
    syncPlayer();
    return false;
  }
  if (stale()) {
    dropBlob();
    return false;
  }
  videoEl.srcObject = null;
  // 换源：把旧 blob 记下来，等新源真正接管后再释放（见下面的 finally）。
  // **不能**「loadstart 后 N 秒 revoke」：媒体元素只按需读 range，
  // 43MB/232s 的 720p 素材实测在 18.6s 处要重新读一次，URL 已失效就直接
  // waiting → readyState 2 → MEDIA_ERR_NETWORK（code 2），画面停在那一帧、
  // 识别帧数不再增长——用户看到的就是「导入后播二十秒左右卡住」。
  const prevBlob = videoBlobUrl;
  videoBlobUrl = revoke || null;
  videoEl.src = src;
  videoEl.loop = loop;
  // 出错回调也绑定到这一代输入：旧源的 error 不能清掉用户刚选中的新源。
  videoEl.onerror = () => {
    if (!stale()) failInput(`视频读取失败（${mediaErrorText(videoEl.error)}）`);
  };

  // 必须先等元数据/首帧就绪再 play()，否则部分环境下 play() 会被 abort
  try {
    await waitForVideoReady(videoEl);
  } catch (e) {
    if (stale()) dropBlob();
    else failInput(`视频加载失败：${e.message}`);
    return false;
  } finally {
    // 到这里元素已经在读新源（或已失败），旧 blob 才脱离引用，释放是安全的。
    if (prevBlob && prevBlob !== revoke) URL.revokeObjectURL(prevBlob);
  }
  if (stale()) { dropBlob(); return false; }
  try {
    await videoEl.play();
  } catch (e) {
    if (!stale()) failInput(`视频播放被拒（${e.name}）`);
    return false;
  }
  if (stale()) return false;
  // 视频已经能播了再撤掉图片，加载失败时保持原画面
  clearPhoto();
  mode = 'file';
  placeholder.hidden = true;
  setActiveInput('file');
  resetRuntime();
  ensureLoop();
  $('chkLoop').checked = !!loop;
  syncPlayer();
  const warmed = await warmUpPlayback();
  // 两种情况都不能用「就绪」盖掉已写好的错误状态：
  // 预热期间推理出错会 stopLoop()（rafId 变 null）；恢复播放被拒时 warmUpPlayback 返回 false。
  if (token === inputSeq && rafId !== null && warmed) setStatus('就绪 · 视频文件', 'ok');
  return token === inputSeq;
}

/**
 * 首帧预热：先停住播放，等第一帧推理出结果再放行。
 *
 * 单次播放 + 冷启动时第一帧推理要 1~2 秒（wasm/着色器编译），
 * 视频会在这段时间里自己跑到后半段：3 秒素材实测只记到 2~23 帧，
 * 帧数不够做任何按时间窗的分析，难例窗口也很快就过期（见 hardcaseAnchorTs）。
 * 暂停在首帧等结果，等于把预热挪到视频之外——素材一帧不少。
 * 推理挂了（超时 / loop 已停）就照常播放，不阻塞入口。
 * @returns {Promise<boolean>} false = 恢复播放被拒（状态栏已写错误，调用方别再覆盖）
 */
async function warmUpPlayback(timeoutMs = 6000) {
  if (videoEl.paused || videoEl.ended) return true;
  videoEl.pause();
  setStatus('视频已暂停，等第一帧分析完成…', 'busy');
  const t0 = performance.now();
  while (!frameLog.length && performance.now() - t0 < timeoutMs) {
    await new Promise((r) => setTimeout(r, 100));
  }
  if (videoEl.ended) return true;
  try {
    await videoEl.play();
    return true;
  } catch (e) {
    setStatus(`视频播放被拒（${e.name}）`, 'err');
    return false;
  }
}

async function useVideoFile(file) {
  await profileReady;
  const url = URL.createObjectURL(file);
  // 默认单次播放：一次导出只对应一遍视频，video_time 单调，秒数标注才唯一。
  // 用户可在播放条勾选循环；回绕后记录会停止（已有行为，播放条会显示状态）。
  const ok = await useVideoSource(url, { loop: $('chkLoop').checked, revoke: url });
  if (ok) setStatus(`就绪 · 视频文件 · ${file.name}`, 'ok');
  return ok;
}

// —— 图片输入 -------------------------------------------------------------
// 单张图片没有时间窗，而姿态/手臂判定里的 Hold、streak 都要求「持续了多久」。
// 只判一帧会全部输出 false（看起来像「识别不出来」）。这里把同一帧在信号层/动作层
// 重复喂 12 次（合成 100ms 步长）让它们收敛，再显示结果。
// 需要运动的动作（拿取计数）在单张图上本来就不适用，不会凭空出现。
const STILL_SETTLE_FRAMES = 12;
let photoUrl = null;

function isImageFile(f) {
  if (!f) return false;
  if (f.type) return f.type.startsWith('image/');
  return /\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(f.name || '');
}

/** 退出图片模式：隐藏并释放图片 URL，视频元素恢复显示 */
function clearPhoto() {
  photoEl.hidden = true;
  photoEl.removeAttribute('src');
  videoEl.hidden = false;
  if (photoUrl) {
    URL.revokeObjectURL(photoUrl);
    photoUrl = null;
  }
}

/**
 * 手势分类 + 去抖：实时与静态两条路径共用。
 * **必须在 assignHands() 之后调用**（顺序反了就会用错人的稳定器，见 PLAN §16.3 R12-2）。
 * 单人道 ownerOf 恒为 0（**路由**与全局一套稳定器逐位等价，稳定器判定口径见 docs/signals.md）；
 * 多人的未归属手不做去抖——
 * 它们不进任何人的动作层，只是整帧绘制/导出用。
 */
function classifyAndBind(rawHands, ts, assigned, single) {
  const ownerByHand = new Map();
  for (const [trackId, slot] of assigned) {
    for (const hd of slot.list || []) ownerByHand.set(hd, trackId);
  }
  const ownerOf = single
    ? () => 0
    : (hd) => (ownerByHand.has(hd) ? ownerByHand.get(hd) : null);
  const cls = classifyHandsByTrack(rawHands, ts, shapeStable, ownerOf);
  return { hands: cls.list, handsByTrack: bindClassifiedHands(assigned, cls.byOriginal) };
}

/**
 * 轻量外观描述子（跟踪用）：bbox 中部 2×2 网格的色相直方图 + 灰色格。
 * 不跑深度学习 ReID——只给轨迹匹配加一个小权重，并用于"丢失后颜色高度相似"的重连。
 * 16×32 采样 + 52 维，单帧 ≤3 人，开销可忽略。
 */
const descCanvas = document.createElement('canvas');
const descCtx = descCanvas.getContext('2d', { willReadFrequently: true });
const DESC_W = 16;
const DESC_H = 32;
const DESC_BINS = 12;

function appearanceDescriptor(source, person) {
  const W = source.videoWidth || source.naturalWidth || 0;
  const H = source.videoHeight || source.naturalHeight || 0;
  if (!W || !H || !person) return null;
  const bbox = person.bbox;
  if (!Array.isArray(bbox)) return null;

  // 优先用肩/髋围出的躯干框：bbox 会混入头部背景、腿和地面，躯干颜色更稳定。
  const kp = person.kp || [];
  const torso = [kp[1], kp[2], kp[7], kp[8]].filter((p) => p && p[2] >= 0.25);
  let sx;
  let sy;
  let sw;
  let sh;
  if (torso.length >= 3) {
    const xs = torso.map((p) => p[0]);
    const ys = torso.map((p) => p[1]);
    const x1 = Math.min(...xs);
    const x2 = Math.max(...xs);
    const y1 = Math.min(...ys);
    const y2 = Math.max(...ys);
    const padX = (x2 - x1) * 0.15;
    const padY = (y2 - y1) * 0.10;
    sx = Math.floor(x1 - padX);
    sy = Math.floor(y1 - padY);
    sw = Math.ceil(x2 - x1 + padX * 2);
    sh = Math.ceil(y2 - y1 + padY * 2);
  } else {
    // 躯干点不可见：退回 bbox 中部（去掉头/脚）
    const bw = bbox[2] - bbox[0];
    const bh = bbox[3] - bbox[1];
    sx = Math.floor(bbox[0]);
    sy = Math.floor(bbox[1] + 0.20 * bh);
    sw = Math.floor(bw);
    sh = Math.floor(bh * 0.55);
  }
  if (!(sw >= 6 && sh >= 6)) return null;
  sx = Math.max(0, Math.min(W - 1, sx));
  sy = Math.max(0, Math.min(H - 1, sy));
  sw = Math.min(W - sx, sw);
  sh = Math.min(H - sy, sh);
  if (sw < 4 || sh < 4) return null;

  descCanvas.width = DESC_W;
  descCanvas.height = DESC_H;
  let px;
  try {
    descCtx.drawImage(source, sx, sy, sw, sh, 0, 0, DESC_W, DESC_H);
    px = descCtx.getImageData(0, 0, DESC_W, DESC_H).data;
  } catch {
    return null;
  }

  const out = new Float32Array(4 * (DESC_BINS + 1));
  const halfW = DESC_W / 2;
  const halfH = DESC_H / 2;
  for (let y = 0; y < DESC_H; y++) {
    for (let x = 0; x < DESC_W; x++) {
      const i = (y * DESC_W + x) * 4;
      const r = px[i] / 255;
      const g = px[i + 1] / 255;
      const b = px[i + 2] / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      const s = max > 0 ? d / max : 0;
      let h = 0;
      if (d > 0) {
        if (max === r) h = ((g - b) / d) % 6;
        else if (max === g) h = (b - r) / d + 2;
        else h = (r - g) / d + 4;
        h *= 60;
        if (h < 0) h += 360;
      }
      const cell = (y >= halfH ? 2 : 0) + (x >= halfW ? 1 : 0);
      const base = cell * (DESC_BINS + 1);
      if (s >= 0.18) {
        const bin = Math.min(DESC_BINS - 1, Math.floor((h / 360) * DESC_BINS));
        out[base + bin] += s;
        out[base + DESC_BINS] += 1 - s;
      } else {
        out[base + DESC_BINS] += 1;
      }
    }
  }
  for (let c = 0; c < 4; c++) {
    const base = c * (DESC_BINS + 1);
    let sum = 0;
    for (let k = 0; k <= DESC_BINS; k++) sum += out[base + k];
    if (sum > 0) for (let k = 0; k <= DESC_BINS; k++) out[base + k] /= sum;
  }
  return out;
}

/**
 * 只保留目标人的手。多人画面里 `hands` 会混进别人的手，
 * 而动作层只认目标人——不筛的话「张开/握拳」可能取到旁边那个人的手。
 * 判定口径与 assignHands 单人路径完全一致（归一化腕距 + 可见性 + 同一个 maxDist）：
 * 以前这里用 2×scale 像素距离，比归属用的 0.8×scale 宽——落在两者之间的手
 * 会被当成「已检出」而不补检，归属时又被丢掉，该侧伸手/指向/拿取整段失效。
 * ROI 补检本来就是按目标腕点裁的，直接保留。
 */
function handsOfTarget(list, target) {
  if (!target) return [];
  return list.filter((hd) => {
    if (hd.side_from === 'roi') return true;
    const near = nearestHandSide(hd, target);
    return !!near && near.d <= HAND_ASSIGN_MAX_DIST;
  });
}

const nearHand = (a, b) => Math.hypot(a.kp[0][0] - b.kp[0][0], a.kp[0][1] - b.kp[0][1]) < 8;

/**
 * 整帧漏检的手用姿态腕点补检（实时与静态共用）。
 * ownerTrackId 非空时给补检结果打上归属，assignHands 会据此只分给这个人。
 */
function completeHands(fullHands, target, source, w, h, ownerTrackId = null) {
  if (!target || !handsReady('IMAGE')) return fullHands;
  // 远景小目标（躯干长 < roi.minScalePx）裁出来全是背景，补检只会白烧推理。
  // 多人路径由 pickRoiPersons 按同一阈值筛人，单人道也必须一致地跳过。
  if (!((target.scale ?? 0) >= (handRoiCfg.minScalePx ?? 0))) return fullHands;
  // 注意 handedness 是 'Left'/'Right'，腕点侧是 'L'/'R'，必须换算后再比较，
  // 否则每一侧都会被当成「没检出」而重复补检（多人画面上会多出两只手）。
  // 更关键的是：整帧 handedness 在普通视频里可能是反的，所以按检出腕点离该人
  // 左右姿态腕点的距离判断，并且用与 assignHands 相同的可见性 + maxDist 门槛：
  // 只按「最近可见腕点」判会让一只会被归属丢掉的手挡住补检。
  const have = new Set(fullHands
    .map((hd) => {
      if (hd.side_from === 'roi') {
        return hd.handedness === 'Left' ? 'L' : hd.handedness === 'Right' ? 'R' : null;
      }
      const near = nearestHandSide(hd, target);
      return near && near.d <= HAND_ASSIGN_MAX_DIST ? near.side : null;
    })
    .filter(Boolean));
  const wrists = [
    { side: 'L', x: target.kp[5][0], y: target.kp[5][1], vis: target.kp[5][2], scale: target.scale },
    { side: 'R', x: target.kp[6][0], y: target.kp[6][1], vis: target.kp[6][2], scale: target.scale },
  ];
  const retry = wristsToRetry(wrists, have, handVisMin);
  if (!retry.length) return fullHands;
  const added = detectHandsNearWrists(source, retry, handRoiCfg, { w, h }, wrists);
  if (ownerTrackId != null) for (const hd of added) hd.owner_track_id = ownerTrackId;
  return fullHands.concat(added);
}

/**
 * 多人：按预算给面积最大的前 N 人做腕部 ROI 补检（主目标优先）。
 * 预算 = min(perception.multi.maxPersons, signals.hand.roi.maxPersonsPerFrame)；
 * scale < minScalePx 的人跳过（远景裁太小，放大也没信息，属正常跳过而非错误）。
 * 结果按「腕点距离 < 8px 视为同一只手」并回整帧列表，同一个 ROI 结果不会归属给两个人
 * （每条结果带 owner_track_id，见 assignHands）。
 */
function completeHandsMulti(fullHands, judged, target, source, w, h) {
  if (!handsReady('IMAGE')) return fullHands;
  const { picked } = pickRoiPersons(judged, target, {
    maxPersons: multiCfg.maxPersons,
    maxPersonsPerFrame: handRoiCfg.maxPersonsPerFrame,
    minScalePx: handRoiCfg.minScalePx,
  });
  // 「已检出」必须用与最终归属同一套判据（assignHands），否则会出现
  // 「补检时以为 A 已有这只手、归属时又判给别人」→ A 这一侧既没有手也没补检。
  // 先按整帧归属一次，直接取每个人的槽位；ROI 结果按 owner_track_id 并回。
  const preAssigned = assignHands(judged, fullHands);
  // 8px 去重必须看归属：整帧那只手已归给 B 时，A 的 ROI 检出（同一腕点位置）
  // 不能被它挤掉——否则 A 的槽位空着、B 槽里留着 A 的手。只有「同一 owner 的同一只手」
  // 才去重；整帧手未归属时也不要拿它当重复证据。
  const ownerOf = new Map();
  for (const [tid, slot] of preAssigned) {
    for (const hd of slot.list || []) ownerOf.set(hd, tid);
  }
  for (const person of picked) {
    const own = preAssigned.get(person.track_id)?.list || [];
    for (const hd of completeHands(own, person, source, w, h, person.track_id)) {
      if (fullHands.includes(hd)) continue;   // 原样返回的整帧手，不是新补检结果
      const owner = hd.owner_track_id ?? null;
      if (!fullHands.some((x) => nearHand(x, hd) && (ownerOf.get(x) ?? null) === owner)) {
        fullHands.push(hd);
        ownerOf.set(hd, owner);
      }
    }
  }
  return fullHands;
}

/**
 * 人物有效性门（见 params.js perception.personGate）。两层：
 * 1) 姿态几何：低清晰度特写被补成「细长条/躯干比框还长/锚点不可见」的人；
 * 2) 手部包含：真人不会整块身体落在同一只手框里。
 * 拿不到手部数据时只走第 1 层；缺字段时都不判（fail-open）。
 */
function gatePersonsByPose(persons, w, h) {
  if (!personGateCfg?.enabled || !persons?.length) return persons;
  return persons.filter((p) => personPlausibility(p, w, h, personGateCfg).ok);
}

function gatePersonsByHand(persons, hands, handsByTrack, single = false) {
  const rejected = new Set();
  if (!personGateCfg?.enabled || personGateCfg?.hand?.enabled === false || !persons?.length) {
    return { persons, hands, rejected };
  }
  for (const p of persons) {
    // handsByTrack 的值是槽位 {L,R,list}，不是数组；取 list，旧路径才直接给数组。
    const slot = handsByTrack?.get?.(p.track_id);
    const slotHands = slot
      ? (Array.isArray(slot.list) && slot.list.length ? slot.list : [slot.L, slot.R].filter(Boolean))
      : [];
    // 单人道：没有明确归属的手也可能就是目标人的手（腕点不可见/被取样管挡住时
    // assignHands 会放弃归属）。这时拿整帧的手来判，否则「手+取样管」刚好漏掉。
    const hs = slotHands.length ? slotHands
      : (single ? (hands || []) : (hands || []).filter((hd) => hd.owner_track_id === p.track_id));
    if (!hs.length) continue;
    if (personCoveredByHand(p, hs, personGateCfg.hand).covered) rejected.add(p.track_id);
  }
  if (!rejected.size) return { persons, hands, rejected };
  return {
    persons: persons.filter((p) => !rejected.has(p.track_id)),
    hands: (hands || []).filter((hd) => hd.owner_track_id == null || !rejected.has(hd.owner_track_id)),
    rejected,
  };
}

/** 单张图片：推理一次，然后在信号/动作层收敛后绘制 */
async function analyzeStill(img) {
  // 分析期间可能切输入 / 切 profile（applyParams → resetRuntime）：await 回来后
  // 旧图不能再改 lastResult/lastVerdicts，也不能在新画面上画框。
  const runToken = inputSeq;
  const runGen = runtimeGen;
  const stale = () => runToken !== inputSeq || runGen !== runtimeGen;
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  canvas.width = w;
  canvas.height = h;
  $('badgeRes').textContent = `${w} × ${h}`;
  $('badgeRes').hidden = false;

  const ts = performance.now();
  const rawPose = multiOn
    ? (multiCfg.tiles > 1
      ? detectMultiTiled(img, w, h, {
        tiles: multiCfg.tiles, overlap: multiCfg.tileOverlap, maxPoses: multiNumPoses,
        numPoses: multiNumPoses, rtmposeCfg,
      })
      : detectMultiImage(img, { numPoses: multiNumPoses, rtmposeCfg }))
    // 不能走 detectImage：单人道 MediaPipe 估计器建在 VIDEO 模式，detect() 会抛
    // 「runningMode 必须是 IMAGE」；detectVideo 对 MediaPipe 走 detectForVideo、对
    // RTMPose 走 detectRegion（同样接受 <img>），两条后端都适用。
    : detectVideo(img, ts, { numPoses: 1, rtmposeCfg });
  // 异步推理途中切模型/关多人同样会让估计器关闭：这是正常取消，静默放弃这张图
  let multiRes;
  try {
    multiRes = (rawPose && typeof rawPose.then === 'function') ? await rawPose : rawPose;
  } catch (e) {
    if (isSuperseded(e)) return;
    throw e;
  }
  // 异步姿态推理期间可能切了模型/输入/profile：旧结果不能画到新画面上
  if (stale()) return;
  let persons = toPersons(multiRes, w, h, scaleCfg)
    .map((p, i) => ({ ...p, track_id: i, track_age_ms: 0 }));
  persons = gatePersonsByPose(persons, w, h);
  let targetCand = null;
  let target = null;
  if (multiOn) {
    targetCand = persons.length ? persons.slice().sort((a, b) => area(b.bbox) - area(a.bbox))[0] : null;
    target = targetCand;
  } else {
    // 与视频单人道同一套主目标规则；track_id=0 用浅拷贝，不改候选原对象的 track_id
    ({ targetCand, target } = singleTargetView(persons, singleCfg.target, { minAspect: singleCfg.targetMinAspect }));
  }
  // 单张图没有时间窗：多人时全部判（各自独立状态机），单人时只判主目标（track_id 固定 0）。
  const judged = multiOn && persons.length ? persons : (target ? [target] : []);

  let rawHands = [];
  let hands = [];
  let handsOnly = false;
  if (show.hands && handReady) {
    try { rawHands = toHands(detectHandsVideo(img, ts), w, h); } catch { /* 手部失败不影响姿态 */ }
    if (judged.length) {
      if (multiOn) {
        // 多人：按预算给前 N 人（主目标优先）补检，结果并回整帧列表再按人归属
        completeHandsMulti(rawHands, judged, target, img, w, h);
      } else {
        // 单人：先按目标人筛，再补检；只保留主目标的手（导出/绘制/判定都只该有他的）。
        // 以前把别人的手留在这里，lastResult/导出会把旁边那个人的手算进目标人。
        rawHands = completeHands(handsOfTarget(rawHands, target), target, img, w, h);
      }
    } else if (rawHands.length && handsOnlyCfg?.enabled !== false) {
      // 图片里只有手（手部特写）：不归属、不判动作，只显示 21 点与手势。
      // 必须和「有人」的静态路径一样推进 STILL_SETTLE_FRAMES 次：手势稳定器默认
      // streak=3，只 update 一次会返回 last='unknown'，静态图片的手势就永远是「—」。
      hands = classifyHandsByTrackSettled(
        rawHands, ts, handsOnlyStable, () => 0, { frames: STILL_SETTLE_FRAMES },
      );
      handsOnly = hands.length > 0;
    }
  }

  // 物体检测（图片是单帧：检测器建在 VIDEO 模式，用 detectForVideo 走同一实例；
  // 注意不能调 detectObjectsImage——那是给 IMAGE 模式实例用的，混用会抛错并被静默吞掉）
  let objects = [];
  if (objectOn && objectReady) {
    const gen = objectGen;
    try {
      const det = await detectObjects(img, ts + 1, w, h);
      // ONNX 推理期间可能切了 profile/关了开关，也可能换了输入：旧代次的
      // 结果/错误都不要再写回。输入/参数代次变了就直接放弃整次分析。
      if (stale()) return;
      if (gen === objectGen && objectOn) {
        objects = det;
        lastObjects = objects;   // state.objects 读的是它；不写回去，无头检查会永远是 0
      }
    } catch (e) {
      if (stale()) return;
      if (gen === objectGen) objectError = e.message;   // 留给 UI/自检，别静默
    }
  }

  let sig = null;
  let act = null;
  let verdicts = [];
  if (judged.length) {
    // 归属只依赖手/人几何，与合成时间戳无关：先算一次，再逐帧分类。
    // 顺序必须是「先归属、再分类」——手势稳定器按 track 隔离（PLAN §16.3 R12-2）。
    const assigned = assignHands(judged, rawHands);
    for (let i = 0; i < STILL_SETTLE_FRAMES; i++) {
      const t = ts + i * 100;
      const cls = classifyAndBind(rawHands, t, assigned, !multiOn);
      hands = cls.hands;
      // 单人也必须走一遍归属：ActionEngine 拿的是「每个人每只手」的 map，
      // 之前单人模式传 null，导致伸手/持物/指向/拿取在默认单人道里永远不成立。
      // 单张图片没有「上一次检测」：objectsTs 传 null，设备框不做时序确认（保持旧行为）。
      verdicts = pipelines.update(judged, t, cls.handsByTrack, objects, null);
    }
    const primaryV = pipelines.primary(verdicts);
    sig = primaryV ? primaryV.sig : null;
    act = primaryV ? primaryV.act : null;
    const ppeById = new Map();
    if (objectOn && objectReady) {
      for (const vd of verdicts) ppeById.set(vd.track_id, ppeMonitor.update(vd.track_id, vd.person, objects, ts, vd.hands));
    }
    lastVerdicts = verdicts.map((vd) => ({
      track_id: vd.track_id,
      track_uid: vd.person?.track_uid ?? vd.track_uid,
      bbox: vd.bbox, sig: vd.sig, act: vd.act, hands: vd.hands,
      ppe: ppeById.get(vd.track_id) || null,
    }));
    if (show.skeleton) {
      // 图片路径同样是：能判（动作/UI）不代表该画。倒置躯干只在绘制时挡掉。
      const drawable = persons.filter((p) => personDisplayable(p, w, h, personGateCfg));
      if (!drawable.length) {
        clearCanvas(ctx, w, h);
      } else {
        let first = true;
        for (const p of drawable) {
          drawSkeleton(ctx, p.kp_raw, w, h, {
            points: show.points, clear: first, alpha: p === targetCand ? 1 : 0.4,
            legs: legsDrawable(p.track_id),
          });
          first = false;
        }
      }
    } else {
      clearCanvas(ctx, w, h);
    }
    if (objects.length) drawBoxes(ctx, objects, { mirror: show.mirror });
    for (const vd of lastVerdicts) {
      if (!multiOn) break;
      const ppe = vd.ppe;
      const hat = ppe ? (ppe.helmet.alert !== 'none' ? '缺帽!' : ppe.helmet.state === 'worn' ? '帽✓' : '帽?') : '';
      const glove = ppe ? (ppe.glove.alert !== 'none' ? '手套!' : ppe.glove.state === 'worn' ? '手套✓' : '手套?') : '';
      drawTrackLabel(ctx, vd.bbox[0], vd.bbox[1],
        `#${vd.track_id} ${vd.act?.postureId || '—'}${facingTag(vd.sig)}`
        + `${hat ? ` · ${hat}` : ''}${glove ? ` ${glove}` : ''}`,
        { mirror: show.mirror });
    }
    for (const hd of hands) drawHand(ctx, hd.kp, w, h, { alpha: 0.9 });
    $('badgeNoPerson').hidden = true;
  } else {
    clearCanvas(ctx, w, h);
    // 只有手、没有人：画出 21 点并说明「这不是人体识别」。
    for (const hd of hands) drawHand(ctx, hd.kp, w, h, { alpha: 0.9 });
    $('badgeNoPerson').hidden = false;
    $('badgeNoPerson').textContent = handsOnly ? '未检出人体 · 仅手部' : '未检出人体';
  }

  lastResult = {
    ts, persons, sig, act, hands,
    verdicts: lastVerdicts, objects,
    primaryId: lastVerdicts.length ? pipelines.primary(verdicts)?.track_id ?? null : null,
    handsOnly,
  };
  updateUI();
}

/**
 * 图片源（本地文件或 ?src= 的 URL）。
 * @param {string} src
 * @param {{revoke?: string|null}} opts revoke = 需要在本函数结束后释放的 blob URL
 */
async function useImageSource(src, { revoke = null } = {}) {
  const token = ++inputSeq;
  autoLoaded = true;   // 手动选择的图片同样优先于 ?src= 自动加载
  const stale = () => token !== inputSeq;
  await profileReady;
  if (stale()) {
    if (revoke) URL.revokeObjectURL(revoke);
    return false;
  }
  // 先把模型和图片都准备好，再停当前输入：图片选择/解码失败时，
  // 正在播的视频或摄像头不该被无辜停掉（旧代码在解码前就 stopLoop，失败后画面还在但推理没了）。
  if (!(await ensureEstimator())) {
    if (stale()) {
      if (revoke) URL.revokeObjectURL(revoke);
      return false;
    }
    if (revoke) URL.revokeObjectURL(revoke);
    setStatus('模型加载失败，无法分析图片', 'err');
    return false;
  }
  if (stale()) {
    if (revoke) URL.revokeObjectURL(revoke);
    return false;
  }
  // 多人 / 物体检测是懒加载的：主循环只在视频路径里触发它们，图片路径必须自己建好，
  // 否则 analyzeStill 里的 detectMultiImage / detectObjects 会抛 "not ready"，
  // 表现就是"图片能加载但一个判定都没有"（实测过）。
  if (multiOn && !multiReady && !(await ensureMultiEstimator())) {
    multiOn = false;
    $('chkMulti').checked = false;
    $('multiSel').hidden = true;
    setStatus('多人模型不可用，本张图按单人分析', 'err');
  }
  if (objectOn && !objectReady && (await ensureObjectDetector()) === false) {
    objectOn = false;
    $('chkObjects').checked = false;
    setStatus('物体检测不可用，本张图不做物体判定', 'err');
  }
  const img = new Image();
  img.src = src;
  try {
    await img.decode();
  } catch {
    if (revoke) URL.revokeObjectURL(revoke);
    if (!stale()) setStatus('图片加载失败', 'err');
    return false;
  }
  if (stale()) {
    if (revoke) URL.revokeObjectURL(revoke);
    return false;
  }

  stopStream();
  stopLoop();
  clearPhoto();
  photoUrl = revoke || null;
  photoEl.src = src;
  photoEl.hidden = false;
  videoEl.pause();
  videoEl.srcObject = null;
  videoEl.removeAttribute('src');
  releaseVideoBlob();
  videoEl.hidden = true;
  mode = 'image';
  placeholder.hidden = true;
  setActiveInput('file');
  resetRuntime();
  syncPlayer();
  try {
    await analyzeStill(img);
  } catch (e) {
    setStatus(`图片分析失败：${e.message}`, 'err');
    return false;
  }
  if (token === inputSeq) setStatus('就绪 · 图片（单帧判定，无时间窗）', 'ok');
  return token === inputSeq;
}

async function useImageFile(file) {
  await profileReady;
  const url = URL.createObjectURL(file);
  const ok = await useImageSource(url, { revoke: url });
  if (ok) setStatus(`就绪 · 图片 · ${file.name}（单帧判定）`, 'ok');
  return ok;
}

function stopAll() {
  // 让还在等模型/首帧的输入任务作废，别在「已停止」之后又挂上新画面。
  ++inputSeq;
  stopStream();
  stopLoop();
  clearPhoto();
  // 先摘掉 src 再 revoke，否则会触发一次对已失效 blob 的加载
  videoEl.removeAttribute('src');
  videoEl.srcObject = null;
  releaseVideoBlob();
  mode = 'idle';
  resetPlaceholder();
  placeholder.hidden = false;
  $('badgeNoPerson').hidden = true;
  $('badgeRes').hidden = true;
  if (canvas.width) clearCanvas(ctx, canvas.width, canvas.height);
  setActiveInput(null);
  // 清掉上一帧的判定结果，否则面板会一直显示停止前的姿态；
  // lastVerdicts 也要清——人员列表/PPE 告警读的是它，停止后会一直挂着旧的人。
  lastResult = null;
  lastVerdicts = [];
  updateUI();
  syncPlayer();
  // 释放模型，别让关掉的页面继续占显存/内存
  closeEstimator();
  releaseHands();
  closeMultiEstimator();
  invalidateObjectDetector();
  estimatorReady = false;
  multiReady = false;
  objectBusy = false;
  // activeModel/activeDelegate 故意保留：已录的帧就是这两档模型产出的，
  // 停止后再导出仍要能写对 meta.model（否则事后分不清数据来自 lite 还是 full）。
  updateModelInfo();
  setStatus('已停止（模型已释放）', '');
}

function stopLoop() {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
}

function setActiveInput(kind) {
  $('btnCamera').classList.toggle('on', kind === 'camera');
}

function ensureLoop() {
  // 确定性回放由 __pose.step() 逐帧驱动，rAF 一开就会在脚本 seek 之间偷跑帧
  if (detReplay) return;
  if (rafId === null) rafId = requestAnimationFrame(loopSafe);
}

/** rAF 回调：loop 是 async 的，异常必须显式接住，否则只会变成一条 unhandled rejection */
function loopSafe() {
  loop().catch((e) => {
    setStatus(`推理错误：${e.message}`, 'err');
    stopLoop();
  });
}

// —— 主循环 -------------------------------------------------------------

/**
 * 是否继续把这一帧写进 frameLog。
 *
 * 文件模式下 currentTime 一旦回退（循环播放回绕，或用户把进度条拖回去），
 * 同一份导出里就会出现多段 video_time，秒数不再能唯一映射到某一帧
 * （evaluate.resolveRange 会直接拒绝 startSec/endSec）。这时立刻停止记录：
 * 保留已经记录的那一遍（单调、可评估），不清空、不静默改写；
 * 状态栏提示用户导出当前素材或重新录制单次播放。
 * 摄像头模式没有稳定的媒体时间，不适用。
 */
function mayLogFrame() {
  if (videoWrapDetected) return false;
  if (mode !== 'file') return true;
  const t = videoEl.currentTime;
  if (lastLogVideoTime >= 0 && t < lastLogVideoTime) {
    videoWrapDetected = true;
    setStatus('检测到视频回绕，已停止记录；请导出当前素材或重新录制单次播放', 'busy');
    return false;
  }
  lastLogVideoTime = t;
  return true;
}

async function loop() {
  // detReplay 下不自己排下一帧（见 ensureLoop），返回值只用于驱动脚本判断有没有推进
  if (!detReplay) rafId = requestAnimationFrame(loopSafe);
  // 异步姿态（RTMPose ONNX）推理未返回时，下一次 rAF 到了直接跳过本轮，不并发重入；
  // 下一帧仍由上面已排好的 rAF 接力，实时循环链不会断。
  if (loopBusy || !estimatorReady) return false;
  loopBusy = true;
  try {
    return await loopFrame();
  } finally {
    loopBusy = false;
  }
}

let loopBusy = false;

async function loopFrame() {
  if (!estimatorReady) return false;

  const v = videoEl;
  if (!v.videoWidth || v.readyState < 2) return false;

  // 实时播放用墙钟；确定性回放用媒体时间：同样一串 seek 得到同样的 ts，
  // Hold 的 1500ms、One Euro 的 dt、tracker 的 maxLostMs 才能逐帧复现。
  const ts = detReplay
    ? Math.round(v.currentTime * 1000)
    : Math.max(performance.now(), lastTs + 1);
  lastTs = ts;
  if (!detReplay && ts - lastInferTs < inferInterval()) return false;
  if (mode === 'file' && v.currentTime === lastVideoTime) return false;
  lastInferTs = ts;
  lastVideoTime = v.currentTime;
  const tLoop = performance.now();

  // 多人估算器是懒加载的：刚勾上开关时它可能还在建。建好之前先按单人跑，
  // 否则每一帧都会因为 detectMultiImage 抛错把主循环停掉。
  // 建失败必须关掉开关：否则这里每一帧都会重试一次建模型（实测会持续打印错误并拖慢主循环）。
  if (multiOn && !multiReady && !multiInitPromise) {
    ensureMultiEstimator().then((ok) => {
      if (ok || !multiOn) return;
      multiOn = false;
      $('chkMulti').checked = false;
      $('multiSel').hidden = true;
      saveSettings();
    });
  }
  if (objectOn && !objectReady && !objectInitPromise) {
    ensureObjectDetector().then((ok) => {
      if (ok !== false || !objectOn) return;   // 'superseded' 交给新配置，不算失败
      objectOn = false;
      $('chkObjects').checked = false;
      saveSettings();
    });
  }
  const multi = multiOn && multiReady;
  const w = videoEl.videoWidth;
  const h = videoEl.videoHeight;

  let res;
  const tPose = performance.now();
  const poseRunGen = runtimeGen;
  try {
    // 多人走 IMAGE 模式（MediaPipe 同步）；RTMPose 返回 Promise，这里统一 await 到本帧结果再进判定层
    const rawPose = multi
      ? (multiCfg.tiles > 1
        ? detectMultiTiled(v, w, h, {
          tiles: multiCfg.tiles, overlap: multiCfg.tileOverlap, maxPoses: multiNumPoses,
          numPoses: multiNumPoses, rtmposeCfg,
        })
        : detectMultiImage(v, { numPoses: multiNumPoses, rtmposeCfg }))
      : detectVideo(v, ts, { numPoses: 1, rtmposeCfg });
    res = (rawPose && typeof rawPose.then === 'function') ? await rawPose : rawPose;
  } catch (e) {
    // 异步推理期间估计器被关闭/取代（切模型、关多人、换输入）是正常取消：
    // 本帧结果作废即可，不能 stopLoop——否则 rAF 主循环永久停摆（RTMPose 引入的异步路径）。
    if (isSuperseded(e)) return false;
    setStatus(`推理错误：${e.message}`, 'err');
    stopLoop();
    return false;
  }
  // 异步推理期间用户切了 profile / 换了输入 / 点了重播：旧帧结果不能写进重置后的新记录
  if (poseRunGen !== runtimeGen) return false;
  let poseMs = performance.now() - tPose;

  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
    // 舞台是固定高度的取景窗（CSS 决定尺寸），不再按视频比例撑开：
    // 竖屏素材会把舞台压成一条窄柱，还会把整页拉高。视频与画布都用 object-fit: contain 居中。
    $('badgeRes').textContent = `${w} × ${h}`;
    $('badgeRes').hidden = false;
  }

  // 感知：姿态（1 人或多人的稳定 id）+ 物体（可选）
  let personsRaw = toPersons(res, w, h, scaleCfg);
  // 单人道整帧漏检（半身/贴边/小目标）时用 IMAGE 模式补检一次。
  // 只补救「一个都没检出」的帧；正常帧仍走 VIDEO 模式，模型内跟踪更稳。
  if (!multi && personsRaw.length === 0 && singleCfg.fallback) {
    const tFallback = performance.now();
    const alt = fallbackPersons(v, w, h);
    if (alt.length) personsRaw = alt;
    poseMs += performance.now() - tFallback;
  }
  let persons;
  let targetCand = null;
  if (multi) {
    // 人物门放在 tracker.update **之前**：否则设备/取样管凑出来的「伪人」会先占一个
    // track id，下一帧被剔除后这个 id 作废，真实目标重新分配 id，Hold/计数被打断；
    // 交叉场景下还可能与另一个真人换 id（PLAN §22.4 P2）。门本身是逐帧几何，不需要轨迹。
    personsRaw = gatePersonsByPose(personsRaw, w, h);
    // 外观描述子要在 tracker.update 之前算（拿到本帧 bbox 才能裁图）
    if (tracker.appearance) {
      for (const p of personsRaw) p.desc = appearanceDescriptor(v, p);
    }
    persons = tracker.update(personsRaw, ts);
  } else {
    // 单人道保持旧语义：不做跟踪，track_id 用帧内序号，只判面积最大的那个人
    persons = personsRaw.map((p, i) => ({ ...p, track_id: i, track_age_ms: 0 }));
    // 姿态几何先在「判谁」之前剔除：瘦长条/躯干比框还长的「人」不该参与主目标选择
    persons = gatePersonsByPose(persons, w, h);
  }

  // 判谁：单人道只判主目标（其余人只画骨架），多人道所有人都判
  let judged = persons;
  let target = null;
  if (!multi) {
    // 单人道主目标 track_id 固定 0，用浅拷贝而不改 persons 原对象：RTMPose 单人最多回
    // maxCandidates 个候选框，原地改号会让 persons 出现重复 track_id、后续按 id 过滤误删他人。
    ({ targetCand, target } = singleTargetView(persons, singleCfg.target, { minAspect: singleCfg.targetMinAspect }));
    judged = target ? [target] : [];
  } else {
    target = judged.slice().sort((a, b) => area(b.bbox) - area(a.bbox))[0] || null;
  }

  // 物体检测：PPE 的前提。失败就关掉开关，别每帧抛异常拖慢主循环。
  // ONNX 后端是异步的（wasm 推理），这里**不能 await**：loop() 是 rAF 回调，await 会
  // 让推理和姿态链串行。改成"上一帧结果 + 同一时刻只跑一次"，PPE 用到的框最多晚一帧。
  const tObj = performance.now();
  // 物体检测按 intervalMs 降频（PPE 是秒级时序判定）。跳过时沿用 lastObjects。
  if (objectOn && objectReady && ts - lastObjectTs >= (objectCfg.intervalMs || 0)) {
    lastObjectTs = ts;
    const fail = (e) => {
      objectOn = false;
      objectReady = false;
      $('chkObjects').checked = false;
      setStatus(`物体检测失败，已关闭：${e.message}`, 'err');
      lastObjects = [];
      lastObjectsTs = null;
    };
    try {
      // 必须先看 objectBusy 再调用：ONNX 的 detectObjects 在返回 Promise 之前就同步做了
      // letterbox/CHW 并提交 session.run。先调用后判断会让上一次推理还在飞时又开一次，
      // 被丢弃的 promise 没有 catch，rejection 会变成页面 JS 错误。
      if (objectBusy) {
        // 上一次推理还没回来，这一帧跳过（沿用上一帧的框）
      } else {
        const detGen = objectGen;
        const detRun = runtimeGen;
        // 记下这次检测的帧时间：结果可能晚一两帧才回来，但「是哪一次检测」不能变，
        // 否则设备框的时序确认会把同一次的重复结果当成两次命中。
        const detTs = ts;
        const det = detectObjects(v, detTs, w, h);
        if (det && typeof det.then === 'function') {
          objectBusy = true;
          const inflight = det.then((o) => {
            // 推理期间换了 profile / 换了输入 / 重播：结果属于旧代次，丢掉。
            // 只推 runtimeGen（输入）而不动 objectGen，模型实例继续复用。
            if (detGen === objectGen && detRun === runtimeGen && objectOn) {
              lastObjects = o;
              lastObjectsTs = detTs;
            }
          }).catch((e) => {
            if (detGen === objectGen) fail(e);
          }).finally(() => {
            if (detGen === objectGen) objectBusy = false;
            if (objectInflight === inflight) objectInflight = null;
          });
          objectInflight = inflight;
        } else {
          lastObjects = det;
          lastObjectsTs = detTs;
        }
      }
    } catch (e) {
      fail(e);
    }
  } else if (!objectOn) {
    lastObjects = [];
    lastObjectsTs = null;
  }
  const objMs = performance.now() - tObj;

  // —— 手部要先于动作判定：拿取/持物需要「手是张开还是握紧」，姿态层给不了。
  // 手部模型失败不影响主体识别，hands 为空时这些动作一律不成立。
  let hands = [];
  let handsByTrack = null;
  // 无人体时识别到的「只剩手」：只用于显示/导出，不参与任何动作判定。
  let handsOnly = false;
  const tHands = performance.now();
  // 没有检出任何人时手部推理原本没有消费者（手只能归属到人）。但「画面里只有手」
  // （手伸进画面、设备特写、人整体出画）恰恰是手部模型能给出信息的场景：
  // perception.handsOnly 打开时，无人帧也跑整帧 HandLandmarker，只输出 21 点与手势。
  // 夜景/空镜头会付 ~13ms/帧，profile 可关（perception.handsOnly.enabled=false）。
  const handsOnlyOn = handsOnlyCfg?.enabled !== false;
  if (show.hands && handReady && (judged.length || handsOnlyOn)) {
    try {
      hands = toHands(detectHandsVideo(v, ts), w, h);
      handFails = 0;
    } catch (e) {
      // 连续失败说明手部模型挂了：关掉它，别每帧都抛异常拖慢主循环。
      // 必须真的释放实例（releaseHands）：只置 handReady=false 的话，重新勾选时
      // handsReady() 仍为真、initHands 被跳过，手部再也回不来。
      if (++handFails > 30) {
        releaseHands();
        $('chkHands').checked = false;
        show.hands = false;
        setStatus('手部模型异常，已自动关闭', 'err');
      }
    }
    if (judged.length) {
      // 整帧漏检的手用姿态腕点补检。全身/远景构图里手只有几十像素，整帧 HandLandmarker
      // 实测 0 命中；腕点裁一块放大后同一模型能稳定检出。只在漏检且腕点可见时才付这次推理。
      if (multi) {
        // 多人：按预算给面积最大的前 N 人补检（主目标优先，见 completeHandsMulti）
        completeHandsMulti(hands, judged, target, v, w, h);
      } else {
        hands = completeHands(handsOfTarget(hands, target), target, v, w, h);
      }
      // 单人也必须归属：否则 ActionEngine 拿到的是空手，伸手/持物/指向/拿取恒为 false。
      // 顺序必须是「先归属、再分类」：手势稳定器按 track 隔离（PLAN §16.3 R12-2）。
      const assigned = assignHands(judged, hands);
      const cls = classifyAndBind(hands, ts, assigned, !multi);
      hands = cls.hands;
      handsByTrack = cls.handsByTrack;
    } else if (hands.length) {
      // 无人体可归属：侧别只能采信模型输出（没有腕点可纠正），手势稳定器用独立实例，
      // 免得把「只有一只手」的状态写进 track 0。没有 handsByTrack —— 动作/PPE 按人分组，
      // 这里没有消费者。
      hands = classifyHandsOnly(hands, ts, handsOnlyStable);
      handsOnly = true;
    }
  }
  // 第二道人物门：手部数据已经归属到人，用「整块身体是否落在同一只手框里」再剔一次。
  // 低清晰度取样管特写里手框常常覆盖整个人（anchors_in_hand），而真人 0% 命中。
  // 剔除后可能**一个人都不剩**：那正是「画面里只有手、姿态凑了个伪人」的场景，
  // 这时要把手接回来按 hands-only 处理（候选在门前保存，门会把手按归属过滤掉）。
  const handsBeforeGate = hands;
  const handGate = gatePersonsByHand(judged, hands, handsByTrack, !multi);
  if (handGate.rejected.size) {
    hands = handGate.hands;
    if (multi) {
      persons = persons.filter((p) => !handGate.rejected.has(p.track_id));
      for (const id of handGate.rejected) handsByTrack?.delete(id);
      judged = persons;
      target = judged.slice().sort((a, b) => area(b.bbox) - area(a.bbox))[0] || null;
    } else {
      // 单人门只判了主目标：按候选对象引用剔除 targetCand（不按 id），直接判本帧无判定目标，
      // 对齐旧单人（仅 1 候选时剔除后 judged=[]）语义；不拿旧主目标的手去判临时重挑的第二候选。
      persons = targetCand ? persons.filter((p) => p !== targetCand) : persons;
      targetCand = null;
      target = null;
      judged = [];
      handsByTrack = null;
    }
    // 人全被剔除、只剩手：把门前的整帧手接回来，按 hands-only 处理。
    // 门会按归属删掉「伪人」的手，直接用 gate 的结果会得到空列表。
    if (!judged.length && handsBeforeGate.length && handsOnlyOn && !handsOnly) {
      hands = classifyHandsOnly(handsBeforeGate, ts, handsOnlyStable);
      handsOnly = hands.length > 0;
      handsByTrack = null;
    }
  }
  const handsMs = performance.now() - tHands;

  // 判定：每人一条独立流水线
  const verdicts = pipelines.update(judged, ts, handsByTrack, lastObjects, lastObjectsTs);
  if (multi) {
    // 跟踪器已经 prune 过超时轨迹：流水线/PPE 计时器不能继续留着（长会话里会无限增长，
    // 而且旧 id 的 PPE 计时会在新人拿到新 id 后仍然占着内存）
    const live = new Set(tracker.tracks.keys());
    pipelines.prune(live);
    ppeMonitor.prune(live);
    // 逐 track 的手势稳定器同样要清：人离开画面后 track 不会回来，留着只会让
    // 长会话的 Map 只增不减（单人道只有 track 0，不受影响）。
    shapeStable.prune(live);
  }
  const primaryV = pipelines.primary(verdicts);
  const sig = primaryV ? primaryV.sig : null;
  const act = primaryV ? primaryV.act : null;

  // PPE：只看检测框与人的几何关系，看不见一律 unknown（见 ppe.js 头注释）
  const ppeById = new Map();
  if (objectOn && objectReady) {
    for (const vd of verdicts) ppeById.set(vd.track_id, ppeMonitor.update(vd.track_id, vd.person, lastObjects, ts, vd.hands));
  }
  lastVerdicts = verdicts.map((vd) => ({
    track_id: vd.track_id,
    // 稳定标识由 track.js 产出（物体线加）；这里只透传，不分配。
    track_uid: vd.person?.track_uid ?? vd.track_uid,
    bbox: vd.bbox,
    sig: vd.sig,
    act: vd.act,
    hands: vd.hands,
    ppe: ppeById.get(vd.track_id) || null,
  }));

  const tDraw = performance.now();
  if (judged.length) {
    if (show.skeleton) {
      // 动作判定可以继续用 judged（Hold 需要连续帧），但倒置躯干的骨架不画。
      const drawable = (p) => personDisplayable(p, w, h, personGateCfg);
      const nonTarget = judged.filter((p) => p !== target && drawable(p));
      const others = persons.filter((p) => p !== targetCand && !judged.includes(p) && drawable(p));
      const drawTarget = target && drawable(target) ? target : null;
      if (!nonTarget.length && !others.length && !drawTarget) {
        clearCanvas(ctx, w, h);
      } else {
        // 先画非主目标（淡），最后画主目标（实）：主目标永远在最上层
        let first = true;
        for (const p of nonTarget) {
          drawSkeleton(ctx, p.kp_raw, w, h, {
            points: show.points, clear: first, alpha: 0.45, legs: legsDrawable(p.track_id),
          });
          first = false;
        }
        for (const p of others) {
          drawSkeleton(ctx, p.kp_raw, w, h, { points: show.points, clear: first, alpha: 0.25 });
          first = false;
        }
        if (drawTarget) {
          drawSkeleton(ctx, drawTarget.kp_raw, w, h, {
            points: show.points, clear: first, legs: legsDrawable(drawTarget.track_id),
          });
        }
      }
    } else {
      clearCanvas(ctx, w, h);
    }
    $('badgeNoPerson').hidden = true;
  } else {
    clearCanvas(ctx, w, h);
    $('badgeNoPerson').hidden = false;
    // 只有手、没有人：下面的 drawHand 仍会画 21 点；徽标说明这不是人体识别。
    $('badgeNoPerson').textContent = handsOnly ? '未检出人体 · 仅手部' : '未检出人体';
  }

  if (objectOn && objectReady && lastObjects.length) drawBoxes(ctx, lastObjects, { mirror: show.mirror });

  // 多人时给每个人标 id + 姿态 + PPE：否则画面上几条骨架分不清哪条是哪条
  if (multi) {
    for (const vd of lastVerdicts) {
      const ppe = vd.ppe;
      const hat = ppe ? (ppe.helmet.alert !== 'none' ? '缺帽!' : ppe.helmet.state === 'worn' ? '帽✓' : '帽?') : '';
      const glove = ppe ? (ppe.glove.alert !== 'none' ? '手套!' : ppe.glove.state === 'worn' ? '手套✓' : '手套?') : '';
      const label = `#${vd.track_id} ${vd.act?.postureId || '—'}${facingTag(vd.sig)}`
        + `${hat ? ` · ${hat}` : ''}${glove ? ` ${glove}` : ''}`;
      drawTrackLabel(ctx, vd.bbox[0], vd.bbox[1], label, {
        // lastVerdicts 是 verdicts 的副本，对象引用永远不相等；按 id 比才认得出主目标
        color: vd.track_id === primaryV?.track_id ? '#1d1d1f' : '#6b6b70',
        // 舞台镜像由 CSS 翻转整张 canvas，文字要在画布内反向抵消一次
        mirror: show.mirror,
      });
    }
  }

  for (const hd of hands) drawHand(ctx, hd.kp, w, h, { alpha: 0.9 });
  const drawMs = performance.now() - tDraw;

  if (mayLogFrame()) {
    // persons 必须是**判定人员**（多人=judged 全体，单人=主目标），不是画面里所有人：
    // 单人走的还是旧路径，其余人只画骨架，不应进导出。
    pushLog(ts, target, sig, act, persons.length, hands, {
      verdicts: lastVerdicts, objects: lastObjects, ppeById, persons: judged, handsOnly,
    });
  }

  lastResult = {
    ts, persons, sig, act, hands, verdicts: lastVerdicts, objects: lastObjects,
    primaryId: primaryV?.track_id ?? null,
    // 无人体、只有手：hands 里是整帧检测到的手，没有任何动作判定（sig/act 为 null）。
    handsOnly,
  };

  // 阶段耗时只做 EMA，不逐帧存：state.timing 给无头吞吐脚本读，UI 不展示。
  stageMs.pose = ema(stageMs.pose, poseMs);
  stageMs.hands = ema(stageMs.hands, handsMs);
  stageMs.objects = ema(stageMs.objects, objMs);
  stageMs.draw = ema(stageMs.draw, drawMs);
  stageMs.total = ema(stageMs.total, performance.now() - tLoop);
  stageMs.n++;
  countFps(ts);

  if (ts - lastUiTs > 100) {
    updateUI();
    lastUiTs = ts;
  }

  // 确定性回放：等这一帧启动的物体推理落地再返回。不 await 的话「框什么时候回来」
  // 取决于机器快慢，同一份素材两次回放会得到不同的 objects 序列。
  // 语义仍是「上一帧结果」——本帧的 frameLog/lastResult 在这之前已经写完。
  if (detReplay && objectInflight) await objectInflight;
  return true;
}

function countFps(ts) {
  fpsFrames++;
  if (!fpsWindowTs) fpsWindowTs = ts;
  const dt = ts - fpsWindowTs;
  if (dt >= 500) {
    fps = (fpsFrames * 1000) / dt;
    fpsFrames = 0;
    fpsWindowTs = ts;
    $('fps').textContent = fps.toFixed(0);
  }
}

// —— 记录与导出 ---------------------------------------------------------

/**
 * 导出用的单手记录。动作层内部的手带 `cls` 等临时字段，这里只挑契约里的字段。
 * 与帧级 `hands[]` 同结构（docs/frame-schema.md）。
 */
function exportHand(hd) {
  return {
    handedness: hd.handedness,
    // 侧别来源：'wrist' = 归属后按姿态腕点纠正；'roi' = 腕部补检时确定；
    // 旧数据没有这两个字段。handedness_raw 保留模型原始输出，便于审计镜像标反。
    ...(hd.handedness_raw ? { handedness_raw: hd.handedness_raw } : {}),
    ...(hd.side_from ? { side_from: hd.side_from } : {}),
    shape: hd.cls?.shape ?? hd.shape ?? null,
    shape_raw: hd.cls?.raw ?? hd.shape_raw ?? null,
    score: r2(hd.score),
    orient: hd.orient,
    spread: hd.spread,
    bbox: Array.isArray(hd.bbox) ? hd.bbox.map(r1) : null,
    kp: Array.isArray(hd.kp) ? hd.kp.map(([x, y]) => [r1(x), r1(y)]) : null,
  };
}

/**
 * 导出用的人记录。单人路径与旧版逐字段一致；多人时每个判定人员一条。
 * `track_uid` 是轨迹内部的稳定 uid（同一轨迹对象内不变；跨 track_id 的继承尚未实现）：
 * 有就透传，没有就不写（只增可选字段）。
 */
function exportPerson(p) {
  return {
    track_id: p.track_id,
    ...(p.track_uid !== undefined ? { track_uid: p.track_uid } : {}),
    bbox: p.bbox.map(r1),
    kp_format: p.kp_format,
    kp: p.kp.map(([x, y, v]) => [r1(x), r1(y), r2(v)]),
    // 头部 9 点（可选）：PPE 头部区域用眼睛/耳朵定框，旧数据没有时 ppe 退回鼻尖。
    ...(Array.isArray(p.kp_head) && p.kp_head.length >= 9
      ? { kp_head: p.kp_head.map(([x, y, v]) => [r1(x), r1(y), r2(v)]) }
      : {}),
    // 世界坐标（米制）：3D 抬臂角/举手判定依赖它。不导出的话，离线评估永远只能走 2D 分支，
    // 评估结果就和页面实际执行的规则不是一回事（见 evaluate.mjs 文件头）。
    kp_world: p.kp_world && p.kp_world.length
      ? p.kp_world.map(([x, y, z]) => [r3(x), r3(y), r3(z)]) : null,
    scale: r2(p.scale),
    score: r2(p.score),
    // 帧尺寸：operating 的设备 ROI 是归一化坐标，离线回放（evaluate.mjs）没有它
    // 就没法把 ROI 换成像素，operating 会恒为 false。缺字段的老数据按「不知道」处理。
    frame_w: p.frame_w,
    frame_h: p.frame_h,
  };
}

function pushLog(ts, p, sig, act, personCount = 1, hands = [], extra = null) {
  // 这一帧走的是多人判定路径就锁定为 multi（录制中切换也只升不降，
  // 保证 meta 与按 6000 截断的 frameLog 一致）
  if (exportMulti()) logMode = 'multi';
  // 物体检测器已就绪但还没在 ensure 里快照过（例如 resetRuntime 之后继续用同一实例）：
  // 在真正写帧时补一份，保证 meta 与这段记录一致。
  if (objectOn && objectReady && !lastObjectMeta) lastObjectMeta = objectMetaSnapshot();
  const logPersons = extra?.persons || (p ? [p] : []);
  frameLog.push({
    ts: Math.round(ts),
    // 视频/摄像头画面的时间（秒）。ts 是 performance.now，录完对不上人眼看到的时间；
    // 标注时按 video_time 写秒数最省事（见 docs/eval.md）。摄像头没有稳定的媒体时间，用 ts 折算。
    // 用推理**开始前**记下的 lastVideoTime，而不是此刻的 currentTime：推理是同步阻塞的，
    // 多人/物体模型一轮要几十到几百毫秒，读此刻的时间会让日志比实际分析的帧晚好几帧，
    // 离线按帧对齐 gt（web/test/mot17-eval.mjs）会系统性错位。
    video_time: mode === 'file' ? Math.round(lastVideoTime * 1000) / 1000 : null,
    // 这批 objects 是哪次检测产生的（毫秒）。设备框的时序确认靠它区分「新检测」与
    // 「两次检测之间沿用的上一帧结果」；旧导出没有这个字段时按「无时序信息」处理。
    objects_ts: Number.isFinite(lastObjectsTs) ? Math.round(lastObjectsTs) : null,
    person_count: personCount,
    // 无人体、只有手（perception.handsOnly）：persons 为空、hands 是整帧检出。
    // 旧导出没有这个字段，评估器按「普通人员帧」处理即可（它本来就只看 persons）。
    ...(extra?.handsOnly ? { hands_only: true } : {}),
    // 多人时是全部判定人员（每人带 kp/kp_world/scale/score），单人时仍是 1 个元素、字段不变。
    // 迁移旧数据的工具不需要知道模式：只看数组长度即可。
    persons: logPersons.map(exportPerson),
    signals: sig ? {
      knee: r1(sig.knee_pick),
      knee_side: sig.knee_side,
      elbow: r1(sig.elbow_pick),
      uprightness: r2(sig.uprightness),
      leg_vertical: r2(sig.leg_vertical),
      // 单腿竖直延伸（蹲下姿态用；背身时远侧腿常被挡住）
      leg_vertical_pick: r2(sig.leg_vertical_pick),
      leg_vertical_pick_side: sig.leg_vertical_pick_side ?? null,
      // 膝相对髋的高度（正 = 膝在画面里位于髋上方）与腿证据可信度。
      // 背身 + 下半身被挡时 Pose 会把腿折进躯干：这两个字段说明「为什么判/不判蹲下」。
      knee_above_hip_pick: r2(sig.knee_above_hip_pick),
      legs_trusted: sig.legs_trusted !== false,
      // 髋-膝高度差 / 躯干长：蹲下的深度（正=髋在膝下方），也用于排除跪姿/弓步
      hip_knee_drop: r2(sig.hip_knee_drop),
      hip_knee_drop_2d: r2(sig.hip_knee_drop_2d),
      hip_knee_drop_3d: r2(sig.hip_knee_drop_3d),
      // 上半身姿态的依据：腿证据是否完整 / 是否只判上半身（评估/难例复盘不用再猜）
      legs_visible: !!sig.legs_visible,
      upper_body: !!sig.upper_body,
      elev_L: r1(sig.armPose.elev_L),
      elev_R: r1(sig.armPose.elev_R),
      elev_torso_L: r1(sig.armPose.elev_torso_L),
      elev_torso_R: r1(sig.armPose.elev_torso_R),
      reach_head_L: r2(sig.armPose.reach_head_L),
      reach_head_R: r2(sig.armPose.reach_head_R),
      has_world: !!sig.armPose.has_world,
      hands_close: r2(sig.armPose.hands_close),
      // 放油取样（drain_sample）：瞬时判据拆开导出，便于按窗口核对触发点
      drain_sample: !!sig.arm.drain_sample,
      drain_low_L: !!sig.arm.drain_low_L,
      drain_low_R: !!sig.arm.drain_low_R,
      drain_hands_close: !!sig.arm.drain_hands_close,
      drain_crouched: !!sig.arm.drain_crouched,
      // 拿取相关：伸出程度与水平方位角，拟合 extend/azimuth 阈值要靠这两列
      reach_L: r2(sig.armPose.reach_L),
      reach_R: r2(sig.armPose.reach_R),
      extend_L: !!sig.armPose.extend_L,
      extend_R: !!sig.armPose.extend_R,
      // 操作设备：设备 ROI 是否配置 + 哪只手在设备区域（评估/调 ROI 用）
      operating_roi: !!sig.armPose.operating_roi,
      operating_L: !!sig.arm.operating_L,
      operating_R: !!sig.arm.operating_R,
      // 肘兜底与聚合：离线调 operating（ROI/阈值/保持窗）时不用再从 kp 反推
      operating_elbow_L: !!sig.arm.operating_elbow_L,
      operating_elbow_R: !!sig.arm.operating_elbow_R,
      operating_any: !!sig.arm.operating_any,
      // 本帧是否用了物体检测器给出的设备框（false = 退回人工 ROI / 无 ROI）
      operating_equipment: !!sig.arm.operating_equipment,
      // 为什么没判成 operating（ok / no_equipment / reach_low / not_near / no_grip ...）
      operating_gate: sig.arm.operating_gate ?? null,
      operating_gate_L: sig.arm.operating_gate_L ?? null,
      operating_gate_R: sig.arm.operating_gate_R ?? null,
      // 设备框的三段计数：raw 检出 → confirmed 时序确认 → used 过 ROI 后参与判定
      operating_boxes_raw: sig.arm.operating_boxes_raw ?? 0,
      operating_boxes_confirmed: sig.arm.operating_boxes_confirmed ?? 0,
      operating_boxes_used: sig.arm.operating_boxes_used ?? 0,
      operating_validity: sig.arm.operating_validity ?? null,
      operating_upright_box: sig.arm.operating_upright_box ?? null,
      // 多边形 ROI / 人框有效性的诊断（老字段不变，只增可选字段）
      operating_roi_mode: sig.armPose.operating_roi_mode ?? null,
      operating_roi_zones: sig.armPose.operating_roi_zones ?? 0,
      operating_roi_zone: sig.arm.operating_roi_zone ?? null,
      // 在设备旁（上下文）：人体框与 ROI 的重叠比例/结果
      near_equipment: !!sig.arm.near_equipment,
      near_equipment_overlap: r2(sig.arm.near_equipment_overlap),
      near_equipment_zone: sig.arm.near_equipment_zone ?? null,
      near_equipment_source: sig.arm.near_equipment_source ?? null,
      near_equipment_validity: sig.arm.near_equipment_validity ?? null,
      azimuth_L: r1(sig.armPose.azimuth_L),
      azimuth_R: r1(sig.armPose.azimuth_R),
      // 受试者自身方位角（0°=身体前方）：背身/侧身时与上面的相机方位角相差 body.yaw。
      // 油样取样、背身的前伸/指向用这一对；离线复核时可直接看出差在朝向还是手臂。
      azimuth_body_L: r1(sig.armPose.azimuth_body_L),
      azimuth_body_R: r1(sig.armPose.azimuth_body_R),
      // 这一对用的是哪种朝向（3d/2d/null = 没换算）。frame-schema 有这一列，导出必须给。
      azimuth_body_source: sig.armPose.azimuth_body_source ?? null,
      arm_front_body_L: !!sig.armPose.arm_front_body_L,
      arm_front_body_R: !!sig.armPose.arm_front_body_R,
      // —— R3：2D/3D 双份信号。离线对比「哪套在正/侧面更可分」必须两边都有，
      // 只导判定用的那一份，事后就没法回答「3D 到底有没有更好」。
      knee_2d: r1(sig.knee_pick_2d),
      knee_3d: r1(sig.knee_pick_3d),
      elbow_2d: r1(sig.elbow_pick_2d),
      elbow_3d: r1(sig.elbow_pick_3d),
      uprightness_2d: r2(sig.uprightness_2d),
      uprightness_3d: r2(sig.uprightness_3d),
      leg_vertical_2d: r2(sig.leg_vertical_2d),
      leg_vertical_3d: r2(sig.leg_vertical_3d),
      knee_vel: r1(sig.knee_vel),
      elbow_vel: r1(sig.elbow_vel),
      scale_world: r3(sig.scale_world),
      // 本帧尺度锚点（torso / torso_hold / shoulder / …）：上半身与遮挡切换时排障用
      scale_source: sig.scale_source ?? null,
      angle_source: sig.angle_source,
      extrapolated: sig.extrapolated,
      bones_ok: sig.world.bones,
      // 头部朝向：与躯干无关，设备特写/头~胸构图也能有值（旧导出没有这个字段）
      head: sig.head ? { ...sig.head } : null,
      // 人体朝向：正面/背面/侧对。背对相机时头部几何不可信，但躯干朝向仍可判；
      // facing 为去抖后的状态，facing_raw 是本帧原始分类（旧导出没有这个字段）。
      body: sig.body ? { ...sig.body } : null,
    } : null,
    actions: act ? {
      posture: act.postureId,
      frozen: act.frozen,
      flags: act.flags,
      reps: act.reps,
      grasp_phase: act.repPhase?.grasp ?? null,
      unreliable: act.unreliable ?? [],
    } : null,
    hands: hands.map(exportHand),
    // —— 多人与物体（新增字段；老数据没有它，评估器按"没有多人信息"处理）——
    // persons[0] 仍是主目标，signals/actions 仍是主目标的判定，老流程与评估器完全不受影响。
    // 几何统一放在 persons[]（按 track_id 关联），verdicts 里不重复存 kp/scale；
    // hands 是「该 track 被归属到的手」，与帧级 hands 同结构。
    verdicts: (extra?.verdicts || []).map((vd) => ({
      track_id: vd.track_id,
      ...(vd.track_uid !== undefined ? { track_uid: vd.track_uid } : {}),
      bbox: vd.bbox.map(r1),
      posture: vd.act?.postureId ?? null,
      // 逐 track 的人体朝向（只在多人才有意义；signals.body 只描述主目标）
      body_facing: vd.sig?.body?.facing ?? null,
      body_yaw: r1(vd.sig?.body?.yaw),
      frozen: !!vd.act?.frozen,
      flags: vd.act?.flags ?? null,
      reps: vd.act?.reps ?? null,
      hands: vd.hands
        ? (vd.hands.list || [vd.hands.L, vd.hands.R].filter(Boolean)).map(exportHand)
        : [],
      ppe: vd.ppe ? {
        helmet: {
          state: vd.ppe.helmet.state, alert: vd.ppe.helmet.alert, streak_ms: vd.ppe.helmet.streak_ms,
          ...(vd.ppe.helmet.reason ? { reason: vd.ppe.helmet.reason } : {}),
          ...(vd.ppe.helmet.reason_code ? { reason_code: vd.ppe.helmet.reason_code } : {}),
          // 几何 region（可选）：离线审计「为什么判成 worn/missing」
          ...(vd.ppe.helmet.source ? { source: vd.ppe.helmet.source } : {}),
          ...(Array.isArray(vd.ppe.helmet.box) ? { box: vd.ppe.helmet.box.map(r1) } : {}),
        },
        glove: {
          state: vd.ppe.glove.state, alert: vd.ppe.glove.alert, streak_ms: vd.ppe.glove.streak_ms,
          ...(vd.ppe.glove.reason_code ? { reason_code: vd.ppe.glove.reason_code } : {}),
          ...(vd.ppe.glove.L ? {
            L: {
              state: vd.ppe.glove.L.state, alert: vd.ppe.glove.L.alert, streak_ms: vd.ppe.glove.L.streak_ms,
              ...(vd.ppe.glove.L.source ? { source: vd.ppe.glove.L.source } : {}),
              ...(vd.ppe.glove.L.side_from ? { side_from: vd.ppe.glove.L.side_from } : {}),
              ...(Array.isArray(vd.ppe.glove.L.box) ? { box: vd.ppe.glove.L.box.map(r1) } : {}),
            },
          } : {}),
          ...(vd.ppe.glove.R ? {
            R: {
              state: vd.ppe.glove.R.state, alert: vd.ppe.glove.R.alert, streak_ms: vd.ppe.glove.R.streak_ms,
              ...(vd.ppe.glove.R.source ? { source: vd.ppe.glove.R.source } : {}),
              ...(vd.ppe.glove.R.side_from ? { side_from: vd.ppe.glove.R.side_from } : {}),
              ...(Array.isArray(vd.ppe.glove.R.box) ? { box: vd.ppe.glove.R.box.map(r1) } : {}),
            },
          } : {}),
        },
      } : null,
    })),
    objects: (extra?.objects || []).map((o) => ({
      label: o.label, score: r2(o.score), box: o.box.map(r1),
    })),
  });
  // 溢出时一次丢一批，摊薄成本（每帧 shift 会变成 O(n)）。
  // 正常溢出只丢 10%；如果上限刚从 20000 切到 6000，len 远大于 limit+trim，
  // 这时一次丢到 limit-trim，避免要花几十帧才降到新上限（UI 的丢弃计数照样累加）。
  const limit = logLimit();
  const trim = logTrim();
  if (frameLog.length > limit) {
    const drop = frameLog.length > limit + trim ? frameLog.length - (limit - trim) : trim;
    const removed = frameLog.splice(0, Math.min(drop, frameLog.length));
    logDropped += removed.length;
  }
}

/**
 * 导出为 JSONL（一行一帧）。
 * 不整份 JSON.stringify：20000 帧实测会产生 40MB 字符串、峰值堆 184MB、阻塞主线程约 300ms。
 * 按块生成 Blob 分片，浏览器自己拼装，主线程只处理小块。
 * 格式与 evaluate.mjs 的 JSONL 输入兼容（首行是 meta，后续每行一帧）。
 */
/**
 * 物体检测器的导出指纹。**必须在检测器使用时快照**，不能导出时现取：
 * 录完关掉物体检测（或检测器自动失败）后 objectInfo() 仍是「关掉后」的状态，
 * 事后无法证明这份数据用的是哪个模型/哪套类别顺序。
 */
function objectMetaSnapshot(oi = objectInfo()) {
  return {
    backend: objectCfg.backend ?? null,
    model: objectCfg.model ?? null,
    inputSize: objectCfg.inputSize ?? null,
    modelHash: oi?.modelHash ?? null,
    // 类别顺序错了比模型错了更难查：把顺序本身也指纹化（evaluate 的 baseline 校验会用）
    labelsHash: Array.isArray(objectCfg.labels) && objectCfg.labels.length
      ? paramsHash({ labels: objectCfg.labels }) : null,
    // 同时写出类别本身：hash 会随指纹算法/构建版本变化，只有 hash 时无法判断两份导出
    // 到底是「类别不同」还是「同一套类别的旧 hash」。报告据此决定要不要报警。
    labels: Array.isArray(objectCfg.labels) ? [...objectCfg.labels] : null,
    manifestOk: oi?.manifest?.ok ?? null,
  };
}

/** 常规导出与难例导出共用的 meta 基底 */
function baseExportMeta() {
  // 优先用记录期间快照的指纹；当前还开着且从未记录过时退回实时信息。
  const objectsMeta = lastObjectMeta || (objectOn ? objectMetaSnapshot() : null);
  return {
    exported_at: new Date().toISOString(),
    schema: 'frame.jsonl v0',
    kp_format: 'mediapipe33',
    hand_kp_format: 'mediapipe21',
    // 模型档位与后端：各档关键点噪声/分数分布不同，阈值不能混用（PLAN §13 R0）。
    // 事后想回答"这份数据是哪套模型跑出来的"，只能靠这两行。
    model: activeModel,
    delegate: activeDelegate,
    // 用 activeHandModel 而不是 handReady：点过「停止」后模型已释放，
    // 但已记录的帧仍是手部模型产出的，导出时不能把这份来源丢掉。
    hand_model: activeHandModel,
    infer_fps: Number($('fpsCapSel').value) || null,
    fps: r1(fps),
    profile: profileName,
    profile_model: profileModel,
    // 参数指纹：比较两份数据是否同一套阈值，不需要 diff 整份 params
    params_hash: paramsHash(activeParams, activeModel),
    params: activeParams,
    frame_count: frameLog.length,
    // 多人口径的帧数上限与本次导出走的是哪条判定路径（PLAN §18.5 D3）。
    // 评估器据此判断「帧被截断」是否正常：多人 6000 是为了控制体积，不是数据丢失。
    log_limit: logLimit(),
    export_mode: logMode,
    // 关闭物体检测后仍写记录期间用过的模型指纹（见 objectMetaSnapshot 的说明）
    objects: objectsMeta,
  };
}

function downloadBlob(filename, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** 分块生成 JSONL：20000 帧整份 stringify 会造成 40MB 字符串与主线程卡顿 */
function downloadJsonl(filename, meta, frames) {
  const CHUNK = 500;
  const parts = [`${JSON.stringify(meta)}\n`];
  for (let i = 0; i < frames.length; i += CHUNK) {
    let s = '';
    for (let j = i; j < Math.min(i + CHUNK, frames.length); j++) s += `${JSON.stringify(frames[j])}\n`;
    parts.push(s);
  }
  downloadBlob(filename, new Blob(parts, { type: 'application/x-ndjson' }));
}

function downloadJson(filename, obj) {
  downloadBlob(filename, new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
}

function exportJSON() {
  if (!frameLog.length) {
    setStatus('没有可导出的帧', 'busy');
    return;
  }
  const span = frameLog.length > 1
    ? (frameLog[frameLog.length - 1].ts - frameLog[0].ts) / 1000
    : 0;
  downloadJsonl(`pose-frames-${Date.now()}.jsonl`,
    { ...baseExportMeta(), frame_count: frameLog.length }, frameLog);
  setStatus(`已导出 ${frameLog.length} 帧 / ${span.toFixed(1)}s`, 'ok');
}

// —— 难例闭环（R6）--------------------------------------------------------
// 点「判错了」→ 保留点击前 3s + 之后 2s 的帧，导出 JSONL + 草稿 label。
// 只导出帧不导出视频：可离线复现、体积小、不保存人像（PLAN §13.3 R6）。

let hardcasePending = null;

function initHardcaseSelect() {
  const sel = $('hardcaseSel');
  if (!sel || sel.options.length) return;
  const groups = new Map();
  for (const a of HARDCASE_ACTIONS) {
    if (!groups.has(a.group)) {
      const og = document.createElement('optgroup');
      og.label = a.group;
      sel.appendChild(og);
      groups.set(a.group, og);
    }
    const opt = document.createElement('option');
    opt.value = a.value;
    opt.textContent = a.label;
    groups.get(a.group).appendChild(opt);
  }
  sel.value = 'none';
}

function resetHardcaseButton() {
  const btn = $('btnHardcase');
  if (btn) { btn.disabled = false; btn.textContent = '判错了'; }
}

/**
 * 难例窗口的锚点。
 *
 * 默认就是点击时刻。但单次播放结束后帧不再增加，而窗口是 [点击−3s, 点击+2s]：
 * 播放结束 3 秒后再点「判错了」，窗口里一帧都没有，只能报「难例窗口内没有帧」。
 * 这时锚到最后记录的那帧，导出刚播完的一段——反例仍然落在它真正发生的时间上。
 * 返回 { ts, tail, ended }：
 *   tail=true 表示锚到了最后记录帧（不一定是播放结束——暂停、后台标签页停推理也会）；
 *   ended 只表示媒体真的播完了，用来决定提示语，不参与锚点选择。
 */
function hardcaseAnchorTs() {
  const now = performance.now();
  const last = frameLog[frameLog.length - 1];
  const ended = videoEl.ended
    || (Number.isFinite(videoEl.duration) && videoEl.currentTime >= videoEl.duration - 0.05);
  if (!last || now - last.ts <= HARDCASE_BEFORE_MS) return { ts: now, tail: false, ended };
  return { ts: last.ts, tail: true, ended };
}

function startHardcase() {
  if (hardcasePending) {
    setStatus('难例采样中，请稍候…', 'busy');
    return;
  }
  if (!frameLog.length) {
    setStatus('没有可导出的帧', 'busy');
    return;
  }
  const sel = $('hardcaseSel');
  const action = sel && sel.value ? sel.value : 'none';
  const last = frameLog[frameLog.length - 1];
  const detected = last && last.actions ? {
    posture: last.actions.posture,
    flags: last.actions.flags,
    reps: last.actions.reps,
  } : null;
  const anchor = hardcaseAnchorTs();
  hardcasePending = {
    clickTs: anchor.ts,
    clickedAt: performance.now(),
    tail: anchor.tail,
    videoEnded: anchor.ended,
    action,
    detected,
    timer: setTimeout(finishHardcase, HARDCASE_AFTER_MS),
  };
  const btn = $('btnHardcase');
  if (btn) { btn.disabled = true; btn.textContent = '采样中…'; }
  setStatus(`难例采样中（还需 ${(HARDCASE_AFTER_MS / 1000).toFixed(0)}s）…`, 'busy');
}

function finishHardcase() {
  const p = hardcasePending;
  if (!p) return;
  hardcasePending = null;
  resetHardcaseButton();
  const { frames, labels, meta } = buildHardcase(frameLog, p.clickTs, {
    action: p.action,
    detected: p.detected,
    baseMeta: baseExportMeta(),
    anchoredFrom: p.tail ? p.clickedAt : null,
    ended: p.videoEnded,
  });
  if (!frames.length) {
    setStatus('难例窗口内没有帧', 'busy');
    return;
  }
  const base = `hardcase-${Date.now()}`;
  downloadJsonl(`${base}.jsonl`, meta, frames);
  downloadJson(`${base}.labels.json`, labels);
  // 反例读起来别像正例：「期望「!举手」」会被误解；动作名按下拉里的中文回显
  const expect = p.action === 'none' ? '不应出现（none）'
    : p.action === 'noArm' ? '不应出现任何手臂动作'
      : p.action.startsWith('!') ? `不应出现「${hardcaseActionName(p.action.slice(1))}」`
        : `期望「${hardcaseActionName(p.action)}」`;
  // 锚到尾部时要说清楚，否则用户会以为导出的是点击那一刻；
  // 只有媒体真的播完才说「视频已结束」，暂停/后台停推理时只说说锚到了最后记录帧
  const tail = p.tail
    ? (p.videoEnded ? '（视频已结束，导出最后一段）' : '（窗口锚到最后记录帧）')
    : '';
  setStatus(`已导出难例 ${frames.length} 帧 · ${expect}${tail}`, 'ok');
}

function cancelHardcase() {
  if (!hardcasePending) return;
  clearTimeout(hardcasePending.timer);
  hardcasePending = null;
  resetHardcaseButton();
}

/** 难例动作的中文名：下拉里选的是中文，状态栏回显也应该用中文，而不是裸 flag。 */
function hardcaseActionName(id) {
  const hit = ARM_ACTIONS.find((a) => a.flag === id)
    || ACTION_CATALOG.find((a) => a.id === id)
    || REP_ACTIONS.find((r) => r.id === id);
  return hit ? hit.name : id;
}

// —— 播放控制与输入状态 ------------------------------------------------

const fmtTime = (s) => {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
};

/** 播放条/记录状态：只在文件模式显示；拖动进度时不要覆盖用户的滑块位置 */
function syncPlayer() {
  player.hidden = mode !== 'file';
  const switchBtn = $('btnSwitchCam');
  if (switchBtn) switchBtn.hidden = mode !== 'camera' || !cameraCanSwitch();
  if (mode !== 'file') return;

  const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
  const cur = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : 0;
  const playBtn = $('btnPlay');
  playBtn.textContent = videoEl.paused ? '▶' : '❚❚';
  playBtn.title = videoEl.paused ? '播放' : '暂停';
  if (!seeking) seek.value = dur > 0 ? String(Math.round((cur / dur) * 1000)) : '0';
  $('time').textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;

  const rec = $('recState');
  rec.textContent = videoWrapDetected ? '记录已停止' : '记录中';
  rec.classList.toggle('stopped', videoWrapDetected);
  rec.title = videoWrapDetected
    ? '时间回退（循环/拖动）后已停止记录；点 ↺ 清空记录并从头播放'
    : '这一遍播放的每一帧都会写入导出记录';
}

async function togglePlay() {
  if (mode !== 'file') return;
  try {
    if (videoEl.paused) await videoEl.play();
    else videoEl.pause();
  } catch (e) {
    setStatus(`播放被拒（${e.name}）`, 'err');
  }
  syncPlayer();
}

/** 清空记录并从头播放：同时清掉回绕标记，让记录重新开始 */
function replayVideo() {
  if (mode !== 'file') return;
  const seq = ++replaySeq;
  // 拖动进度条后立刻点重播时，上一个 seek 还在飞行；直接 play() 会被浏览器以
  // AbortError 拒绝，视频停在 0 不动（headless-check 里能稳定复现）：
  // 先等 currentTime=0 的 seek 落定，再 play；期间再次点重播则放弃这一次。
  seeking = false;
  resumeAfterSeek = false;
  resetRuntime();
  try { videoEl.currentTime = 0; } catch { /* metadata 还没就绪 */ }
  const play = () => {
    if (seq !== replaySeq) return;
    videoEl.play().catch((e) => {
      if (seq !== replaySeq) return;
      setStatus(`播放被拒（${e.name}）`, 'err');
    });
    // 之前推理出错 stopLoop() 停过 rAF 时，重播要能把主循环重新拉起来（否则画面停住不再出帧）
    ensureLoop();
    setStatus('已清空记录，从头播放', 'busy');
    syncPlayer();
  };
  if (videoEl.seeking) {
    const done = () => {
      videoEl.removeEventListener('seeked', done);
      clearTimeout(timer);
      play();
    };
    const timer = setTimeout(done, 400);   // seek 事件丢失时兜底
    videoEl.addEventListener('seeked', done);
  } else {
    play();
  }
}

function clearLog() {
  if (!frameLog.length) {
    setStatus('没有可清空的记录', 'busy');
    return;
  }
  resetRuntime();
  setStatus('已清空记录（计数一起重置）', 'ok');
}

function resetPlaceholder() {
  const p = placeholder.querySelector('p');
  const hint = placeholder.querySelector('.hint');
  if (p) p.textContent = '还没有输入画面';
  if (hint) hint.textContent = '点「摄像头」开始，或「上传视频」/拖入视频文件';
}

/**
 * MediaError.code → 人话。原来是直接写 code 数字，「视频无法解码（code 2）」
 * 其实 code 2 是网络/读取中断，和编解码无关，排障时最容易看错方向。
 */
function mediaErrorText(err) {
  const code = err?.code ?? 0;
  const map = {
    1: 'MEDIA_ERR_ABORTED · 读取被中断',
    2: 'MEDIA_ERR_NETWORK · 读不到数据（文件源被提前释放/权限丢失）',
    3: 'MEDIA_ERR_DECODE · 解码失败（编码或文件损坏）',
    4: 'MEDIA_ERR_SRC_NOT_SUPPORTED · 格式不支持或文件缺失',
  };
  return map[code] || `code ${code || '?'}${err?.message ? ` · ${err.message}` : ''}`;
}

/**
 * 释放当前视频源占用的 blob URL。**必须先摘掉 src 再调用**：
 * 元素还挂着这个地址时 revoke 会触发一次对失效 blob 的加载（error 事件）。
 * 只在换源/停止/失败时用，播放过程中绝不能释放（大文件要续读 range）。
 */
function releaseVideoBlob() {
  const url = videoBlobUrl;
  videoBlobUrl = null;
  if (url) URL.revokeObjectURL(url);
}

/** 输入失败：停循环、摘掉源、清空本次记录，回到空闲（状态栏保留具体错误） */
function failInput(message) {
  setStatus(message, 'err');
  stopStream();
  stopLoop();
  clearPhoto();
  videoEl.removeAttribute('src');
  videoEl.srcObject = null;
  releaseVideoBlob();
  mode = 'idle';
  lastResult = null;
  setActiveInput(null);
  resetPlaceholder();
  placeholder.hidden = false;
  resetRuntime();
}

function updateModelInfo() {
  const el = $('modelInfo');
  if (!el) return;
  // 停止后模型已释放（estimatorReady=false），但 activeModel 保留给导出元数据用
  el.textContent = estimatorReady && activeModel
    ? `${activeModel}/${activeDelegate || '?'}` : '—';
}

// —— UI -----------------------------------------------------------------

// 计数只剩「拿取」（鼓掌计数已整套删除，不再有周期计数）
function renderReps(reps) {
  $('repGrasp').textContent = reps?.grasp ?? 0;
}

// 业务核心动作：操作设备 / 油样取样 / 放油取样。面板里单独放大成三张大卡，
// 其余产品动作按小格排在「其他动作」下；上下文事件（在设备旁）单独一行。
const CORE_ACTION_IDS = ['operating', 'oil_sample', 'drain_sample'];

function buildGrids() {
  const card = (a) => `<div class="act" data-id="${a.id}"><span>${a.name}</span></div>`;
  $('coreActions').innerHTML = ARM_UI_ACTIONS
    .filter((a) => CORE_ACTION_IDS.includes(a.id))
    .map((a) => `<div class="core-act" data-id="${a.id}">`
      + `<span class="ca-name">${a.name}</span><span class="ca-state"></span>`
      + '<span class="ca-lamp" aria-hidden="true"></span></div>')
    .join('');
  $('armGrid').innerHTML = ARM_UI_ACTIONS
    .filter((a) => !CORE_ACTION_IDS.includes(a.id))
    .map(card)
    .join('');
  $('ctxActions').innerHTML = '<span class="ctx-tag">上下文</span>'
    + ARM_CONTEXT_ACTIONS
      .map(card)
      .join('');
}

// —— 触发框（右侧文字）—————————————————————————————————————————
// 只读 act.flags：列出三张主卡（操作设备/油样取样/放油取样）此刻是否触发、已持续时长，
// 并在动作结束时留一条历史。不跟伸手/指向/举手、也不跟上下文「在设备旁」：它们是逐帧
// 保持窗的瞬时动作，放进来会把「最近触发」刷成噪声，框的用途就是主卡的文字读数。
// 不新增判定，也不往画面上叠加框——判定口径仍然完全由 actions.js 决定。
const TRIGGER_ACTIONS = ARM_UI_ACTIONS.filter((a) => CORE_ACTION_IDS.includes(a.id));
const triggerActive = new Map();   // flag -> { since }
const triggerRecent = [];          // 最近的在前：{ id, name, at, ms }
let triggerTotal = 0;
let triggerPaintedAt = 0;

function resetTriggerBox() {
  triggerActive.clear();
  triggerRecent.length = 0;
  triggerTotal = 0;
  triggerPaintedAt = 0;
}

const fmtClock = (d) => `${String(d.getHours()).padStart(2, '0')}`
  + `:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;

function updateTriggerBox(act) {
  const now = performance.now();
  for (const a of TRIGGER_ACTIONS) {
    const on = !!act?.flags?.[a.flag];
    const cur = triggerActive.get(a.flag);
    if (on && !cur) {
      triggerActive.set(a.flag, { since: now });
    } else if (!on && cur) {
      triggerActive.delete(a.flag);
      triggerRecent.unshift({ id: a.id, name: a.name, at: new Date(), ms: now - cur.since });
      if (triggerRecent.length > 6) triggerRecent.length = 6;
      triggerTotal++;
      triggerPaintedAt = 0;   // 新增历史必须立刻重绘，不能等节流窗口
    }
  }
  // 持续时间只显示到 0.1s：10Hz 重绘足够，别跟着逐帧推理刷 DOM
  if (now - triggerPaintedAt < 100) return;
  triggerPaintedAt = now;
  paintTriggerBox(now);
}

function paintTriggerBox(now) {
  const nowEl = $('triggerNow');
  const logEl = $('triggerLog');
  if (!nowEl || !logEl) return;
  const active = TRIGGER_ACTIONS.filter((a) => triggerActive.has(a.flag));
  nowEl.innerHTML = active.length
    ? active.map((a) => {
      const secs = ((now - triggerActive.get(a.flag).since) / 1000).toFixed(1);
      return `<div class="tr-line"><span class="tr-name">${esc(a.name)}</span>`
        + `<span class="tr-dur">进行中 ${secs}s</span></div>`;
    }).join('')
    : '<div class="tr-empty">无触发</div>';
  logEl.innerHTML = triggerRecent.map((e) => `<div class="tr-ev" title="${esc(e.name)} · ${fmtClock(e.at)}">`
    + `<span class="tr-time">${fmtClock(e.at)}</span><span class="tr-name">${esc(e.name)}</span>`
    + `<span class="tr-dur">${(e.ms / 1000).toFixed(1)}s</span></div>`).join('');
  logEl.hidden = !triggerRecent.length;
  const capEl = $('triggerCap');
  if (capEl) capEl.hidden = !triggerRecent.length;
  const metaEl = $('triggerMeta');
  if (metaEl) metaEl.textContent = triggerTotal ? `已触发 ${triggerTotal} 次` : '—';
}

// 准确率只显示评估报告里的实测值：没有报告/样本不足都明确写出来。
// 每次报告变化才重算，不放进逐帧 updateUI。
function refreshAccuracy() {
  const opts = {
    minSamples: accuracyReport?.minSamples,
    synthetic: !!accuracyReport?.source?.synthetic,
  };
  const items = ARM_VISIBLE_ACTIONS.map((a) => {
    const f = formatAccuracy(accuracyFor(accuracyReport, a.id), opts);
    accuracyById[a.id] = f;   // {short,long,level}：提示行用 short，tooltip 用 long
    return { a, f };
  });
  renderAccuracy(items);
}

function renderAccuracy(items) {
  const box = $('accList');
  if (!box) return;
  const rows = items.map(({ a, f }) => `<div class="acc-item" title="${esc(f.long)}">`
    + `<span class="an">${esc(a.name)}</span>`
    + `<span class="av ${f.level}">${esc(f.short)}</span></div>`).join('');
  const src = accuracyReport?.source;
  // 参数改过（阈值/手型分组）而报告没重跑：数字仍能看，但必须标明不是当前规则测的。
  const stale = accuracyStale(accuracyReport, activeParamsHash, activeModel);
  const sourceNote = !accuracyReport
    ? '没有准确率报告：运行 npm run accuracy 生成 web/accuracy.json（读取 eval-data 的标注素材）。'
    : `${src?.dir || 'eval-data'} · ${src?.totalFrames ?? 0} 帧 · ${src?.note || ''}`
      + (accuracyReport?.profile ? ` · profile：${accuracyReport.profile}` : '')
      + (stale ? ` · 注意：报告（参数 ${accuracyReport.paramsHash || '—'}`
        + ` · 模型 ${(accuracyReport.models || []).join('、') || '—'}）与当前（${activeParamsHash}`
        + ` · ${activeModel || '—'}）不一致，改阈值/换模型后要重跑 npm run accuracy` : '');
  box.innerHTML = rows
    + `<div class="acc-note">${esc(sourceNote)}</div>`
    + '<div class="acc-note">口径：手臂动作为段级（每个标注段是否命中，TP/FN/FP 按段计）；'
    + '手势为帧级。每个方向样本 ≥20 段才报百分比，「未评估」= 没有标注数据。</div>'
    + '<div class="acc-note">手势未检出/侧对/未归属时弃权，不计入手势指标；'
    + '伸手/持物/指向在手未检出时判为 false，仍按段计入召回。</div>';
}

function updateUI() {
  const { sig, act, hands } = lastResult || {};

  // 当前静态姿态：站/坐/蹲下。信号面板移除后，单人模式没有别的地方显示 posture；
  // 蹲下尤其需要可见（它依赖 3D 膝角，用户要能确认背影机位确实判出来了）。
  const postureEl = $('badgePosture');
  if (postureEl) {
    const pid = act?.postureId;
    postureEl.hidden = !pid;
    if (pid) {
      postureEl.textContent = ACTION_CATALOG.find((a) => a.id === pid)?.name || pid;
      // 来源与数值都必须跟随「判定实际用的那条腿」：knee_pick 可能来自右腿
      // （knee_side），蹲下用的也是单腿 leg_vertical_pick——背身远侧腿被挡时
      // 两侧平均的 leg_vertical 常为 NaN，徽标恰恰在那种场景下会漏掉关键数值。
      const kneeSide = sig?.knee_side === 'R' ? 'R' : 'L';
      const knee = Number.isFinite(sig?.knee_pick) ? `膝 ${Math.round(sig.knee_pick)}°` : '膝角不可用';
      const kneeSrc = sig?.angle_source?.[`knee_${kneeSide}`];
      const src = kneeSrc === '3d' ? `3D·${kneeSide}` : kneeSrc === '2d' ? `2D·${kneeSide}` : '—';
      const legV = Number.isFinite(sig?.leg_vertical_pick) ? sig.leg_vertical_pick : sig?.leg_vertical;
      const legSide = sig?.leg_vertical_pick_side;
      const legTrust = sig?.legs_trusted === false
        ? `，腿证据不可信：膝在髋上方 ${Number.isFinite(sig.knee_above_hip_pick)
          ? sig.knee_above_hip_pick.toFixed(2) : '?'} 个躯干长（多为人被挡住时模型把腿折进躯干）`
        : '';
      postureEl.title = `姿态：${postureEl.textContent}（${knee}，${src}`
        + `${Number.isFinite(legV) ? `，腿竖直比 ${legV.toFixed(2)}${legSide ? `（${legSide} 腿）` : ''}` : ''}`
        + `${legTrust}）`;
    }
  }

  // 人体朝向：背对/侧对相机时明确标出来。背身时头部几何不可信（yaw/pitch/roll 多为 null），
  // 有这块提示才不会把「背对镜头」当成「模型坏了」。
  const facingEl = $('badgeFacing');
  if (facingEl) {
    const b = sig?.body;
    const on = !!(b && b.enabled !== false && b.facing && b.facing !== 'unknown');
    facingEl.hidden = !on;
    if (on) {
      facingEl.textContent = bodyFacingText(b);
      facingEl.classList.toggle('warn', b.facing === 'back');
      // 证据来源必须跟实际用的线走：肩线不可用时 bodyFacing 会退回髋线
      // （landmark='hip'），再写「3D 肩线」会让排障去找错证据。旧数据没有 landmark。
      const src = bodyFacingSourceText(b);
      const conf = Number.isFinite(b.confidence) ? `，置信 ${b.confidence.toFixed(2)}` : '';
      facingEl.title = `人体朝向：${bodyFacingText(b)}（${src}${conf}）`
        + (b.facing === 'back' ? '；背身时头部朝向不可信，手臂「前方」用身体自身坐标' : '');
    }
  }

  // 动作判不判得出来取决于运行条件（手部模型 / 3D / 设备 ROI/检测框是否配置），
  // 把这些条件和已知误判写进面板，避免用户把「判不了」当成「没做」。
  const armHints = explainArmActions({
    sig, act, hands,
    handOn: show.hands,
    handReady,
    imageMode: mode === 'image',
    accuracyById,
    operatingRoi,
    operatingCfg,
    operatingHolds,
    nearEquipmentCfg,
    nearEquipmentHolds,
    signalsCfg,
    holds: holdsCfg,
    objectOn,
    objectReady,
  });

  for (const a of [...ARM_UI_ACTIONS, ...ARM_CONTEXT_ACTIONS]) {
    const sel = a.context ? '#ctxActions'
      : (CORE_ACTION_IDS.includes(a.id) ? '#coreActions' : '#armGrid');
    const el = document.querySelector(`${sel} [data-id="${a.id}"]`);
    if (!el) continue;
    const hint = armHints.byId[a.id];
    const on = !!act?.flags?.[a.flag];
    el.classList.toggle('on', on);
    // 空心点 = 当前条件下这个动作根本判不了（不是还没做）
    el.classList.toggle('na', !!hint?.na && !on);
    el.title = hint?.title || '';
  }
  // 有画面但没检出人：不是「没做动作」，是根本没得判；无画面时则提示怎么查条件
  const hintLine = armHints.line || (mode === 'idle' ? DEFAULT_HINT : '未检测到人：动作不判');
  $('armHint').textContent = hintLine;
  $('armHint').title = hintLine;

  // 手部：handedness 已在 assignHands 里按姿态腕点纠正（模型原始值见 handedness_raw）
  const pick = (side) => (hands || []).find((h) => h.handedness === side);
  const hl = pick('Left');
  const hr = pick('Right');
  $('handL').textContent = hl ? hl.cls.label : '—';
  $('handR').textContent = hr ? hr.cls.label : '—';
  $('handLCard').classList.toggle('on', !!hl);
  $('handRCard').classList.toggle('on', !!hr);
  // 手掌侧对镜头时四指长度被压扁，手势不可靠 —— 明确提示，不要假装准
  const edge = (h) => !!(h && h.orient && h.orient.facing === 'edge');
  $('handLCard').classList.toggle('edge', edge(hl));
  $('handRCard').classList.toggle('edge', edge(hr));
  const orientText = (h) => (h ? `${h.orient.facing === 'front' ? '正面' : '侧对'}·张${h.spread}` : '—');
  $('handMeta').textContent = !show.hands ? '已关闭'
    : !handReady ? '模型未加载'
    : (hands && hands.length) ? `${hands.length} 只手 · ${orientText(hl || hr)}` : '未检出';
  // 「未检出」不是「手是空的」：写清楚原因，以及哪些动作会因此不判
  $('handMeta').title = armHints.hands.title;
  const noHandTitle = armHints.hands.state === 'off' || armHints.hands.state === 'loading'
    ? armHints.hands.title
    : '本帧未检出这只手：手出画/太小/侧对镜头/被遮挡';
  $('handLCard').title = hl ? '' : noHandTitle;
  $('handRCard').title = hr ? '' : noHandTitle;

  if (act?.reps) renderReps(act.reps);
  // 拿取是「伸手 → 合手」两段，把当前阶段写出来，便于判断计数为什么没加
  $('repMeta').textContent = act
    ? `当前阶段 ${act.repPhase?.grasp || 'idle'}`
    : '—';

  // 右侧触发框：当前触发动作 + 持续时间 + 最近几次已结束的触发
  updateTriggerBox(act);

  // —— 人员列表（多人 / PPE）——
  // 只有开了多人或物体检测才显示：单人无 PPE 时这块没有信息量，显示出来只是噪声。
  const showPeople = multiOn || objectOn;
  $('peopleMod').hidden = !showPeople;
  if (showPeople) {
    const nameOf = (id) => ACTION_CATALOG.find((a) => a.id === id)?.name || id || '—';
    const rows = (lastVerdicts || []).map((vd) => {
      const ppe = vd.ppe;
      const bad = [];
      const good = [];
      if (ppe) {
        const h = ppe.helmet;
        if (h.alert !== 'none') bad.push(`缺帽 ${Math.round(h.streak_ms / 1000)}s`);
        else if (h.state === 'worn') good.push('帽✓');
        else good.push('帽?');
        const g = ppe.glove;
        if (g.alert === 'violation') bad.push(`缺手套 ${Math.round(g.streak_ms / 1000)}s`);
        else if (g.alert === 'suspect') bad.push(`手套疑似 ${Math.round(g.streak_ms / 1000)}s`);
        else if (g.state === 'worn') good.push('手套✓');
        else good.push('手套?');
      }
      const cls = bad.length ? 'warn' : (good.length ? 'ok' : '');
      const face = facingWord(vd.sig);
      return `<div class="person"><span class="pid">#${vd.track_id}</span>`
        + `<span class="pstate">${nameOf(vd.act?.postureId)}${face ? ` ${face}` : ''}</span>`
        + `<span class="pbadge ${cls}">${(bad.length ? bad : good).join(' · ') || '—'}</span></div>`;
    }).join('');
    $('peopleList').innerHTML = rows
      || '<div class="person"><span class="pid">—</span><span class="pstate">未检出</span><span class="pbadge">—</span></div>';
    const alerts = (lastVerdicts || []).filter((v) => v.ppe
      && (v.ppe.helmet.alert !== 'none' || v.ppe.glove.alert !== 'none')).length;
    const objMeta = objectOn
      ? (objectReady ? ` · ${lastObjects.length} 框` : ' · 检测模型未就绪')
      : '';
    $('peopleMeta').textContent = `${(lastVerdicts || []).length} 人${objMeta}${alerts ? ` · 告警 ${alerts}` : ''}`;
  }

  const span = frameLog.length > 1
    ? (frameLog[frameLog.length - 1].ts - frameLog[0].ts) / 1000
    : 0;
  const recState = mode === 'idle' ? '未开始'
    : mode === 'image' ? '单帧判定'
      : videoWrapDetected ? '记录已停止（时间回退）'
        : mode === 'camera' ? '记录中'
          : (videoEl.paused ? '已暂停' : '记录中');
  const dropped = logDropped ? ` · 已丢弃 ${logDropped} 帧（上限 ${logLimit()}）` : '';
  $('logInfo').textContent = frameLog.length
    ? `${frameLog.length} 帧 / ${span.toFixed(1)}s · ${recState}${dropped}`
    : (mode === 'idle' ? '—' : `0 帧 · ${recState}${dropped}`);
  $('logInfo').title = `profile=${profileName} · ${activeParamsHash} · 模型 ${activeModel ? `${activeModel}/${activeDelegate || '?'}` : '—'} · 上限 ${logLimit()} 帧`;

  // 无帧时导出/清空/难例都不该可点；难例采样中保持禁用直到 finishHardcase 复位
  $('btnExport').disabled = !frameLog.length;
  $('btnClearLog').disabled = !frameLog.length;
  $('btnHardcase').disabled = !frameLog.length || !!hardcasePending;

  syncPlayer();
}

// —— 事件绑定 -----------------------------------------------------------

buildGrids();

function hasFileDrag(e) {
  return Array.from(e.dataTransfer?.types || []).includes('Files');
}

function isVideoFile(file) {
  return !!file && ((file.type && file.type.startsWith('video/'))
    || /\.(mp4|webm|mov|m4v|ogv|ogg)$/i.test(file.name || ''));
}

/** 文件入口统一分发：图片走单帧判定，视频走播放/记录 */
async function useAnyFile(file) {
  if (isImageFile(file)) return useImageFile(file);
  if (isVideoFile(file)) return useVideoFile(file);
  setStatus('只支持视频或图片文件', 'err');
  return false;
}

$('btnCamera').addEventListener('click', () => startCamera());
$('btnSwitchCam').addEventListener('click', switchCamera);
$('btnStop').addEventListener('click', stopAll);
// 上传入口是真正的 button（键盘可达）；file input 只负责选择文件
$('btnUpload').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', async (ev) => {
  const f = ev.target.files?.[0];
  // 清空 value：否则连续选同一个文件不会再触发 change
  ev.target.value = '';
  if (f) await useAnyFile(f);
});

// 拖拽上传：整个画面区域都可以接收视频
stage.addEventListener('dragenter', (e) => {
  if (!hasFileDrag(e)) return;
  e.preventDefault();
  dragDepth++;
  stage.classList.add('dragover');
});
stage.addEventListener('dragover', (e) => {
  if (!hasFileDrag(e)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
stage.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) stage.classList.remove('dragover');
});
stage.addEventListener('drop', async (e) => {
  if (!hasFileDrag(e)) return;
  e.preventDefault();
  dragDepth = 0;
  stage.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  await useAnyFile(file);
});
placeholder.addEventListener('click', () => $('fileInput').click());

// 播放条：视频事件 + 拖动进度（拖动时先暂停，松开后按原状态恢复）
for (const ev of ['play', 'pause', 'timeupdate', 'loadedmetadata', 'durationchange', 'ended']) {
  videoEl.addEventListener(ev, syncPlayer);
}
$('btnPlay').addEventListener('click', togglePlay);
$('btnReplay').addEventListener('click', replayVideo);
$('chkLoop').addEventListener('change', () => {
  videoEl.loop = $('chkLoop').checked;
  saveSettings();
  syncPlayer();
});
seek.addEventListener('pointerdown', () => {
  if (mode !== 'file') return;
  seeking = true;
  resumeAfterSeek = !videoEl.paused;
  videoEl.pause();
});
seek.addEventListener('input', () => {
  if (mode !== 'file' || !Number.isFinite(videoEl.duration)) return;
  videoEl.currentTime = (Number(seek.value) / 1000) * videoEl.duration;
  // 只清 RTMPose 人框复用/EMA 缓存（不清已录帧与引擎状态），防拖回进度条后首帧复用旧位置人框
  resetPoseState();
  syncPlayer();
});
const endSeek = () => {
  if (!seeking) return;
  seeking = false;
  syncPlayer();
  if (resumeAfterSeek) {
    resumeAfterSeek = false;
    videoEl.play().catch((e) => setStatus(`播放被拒（${e.name}）`, 'err'));
  }
};
seek.addEventListener('pointerup', endSeek);
seek.addEventListener('pointercancel', endSeek);
seek.addEventListener('change', endSeek);

$('modelSel').addEventListener('change', (e) => {
  // 不在这里提前 refreshModelScopedParams：异步 initEstimator 成功时会统一刷新人物门/模型阈值并重建
  // pipelines。若提前按下拉值刷新而新档加载失败，会出现 activeModel/已录帧是旧档、pipelines 与指纹却是新档的混用。
  saveSettings();
  // 换档后其它实例也是旧档位的：一起放掉，下次用到时按新档重建
  closeMultiEstimator();
  multiReady = false;
  fallbackPoseFailed = false;
  // 必须把「模型正在加载（initPromise 在途）/ 已就绪」也算进来：页面带 ?src= 启动时
  // 默认档在后台加载，此刻 mode 还是 idle——只看 mode 会跳过重建，旧模型加载完后
  // 继续用旧模型，下拉框却显示新档位（实测 full 切不动，headless-multi [1] 超时）。
  if (mode !== 'idle' || estimatorReady || initPromise) {
    initEstimator();
    if (multiOn) ensureMultiEstimator();
  }
});
$('delegateSel').addEventListener('change', async () => {
  saveSettings();
  // RTMPose 固定走 wasm，不受此下拉影响：只重建手部模型（GPU/CPU），
  // 不要走 initEstimator/resetRuntime——那会清空已录帧与计数，还会无谓重建物体检测器。
  if (isRtmposeModel($('modelSel').value)) {
    if (show.hands) initHands($('delegateSel').value === 'GPU' ? 'GPU' : 'CPU').catch(() => {});
    return;
  }
  closeMultiEstimator();
  invalidateObjectDetector();
  multiReady = false;
  fallbackPoseFailed = false;
  if (mode !== 'idle' || estimatorReady || initPromise) {
    initEstimator();
    if (multiOn) ensureMultiEstimator();
    if (objectOn) ensureObjectDetector();
  }
});
$('fpsCapSel').addEventListener('change', () => { lastInferTs = 0; saveSettings(); });
$('profileSel').addEventListener('change', (e) => switchProfile(e.target.value));
$('chkSkeleton').addEventListener('change', (e) => {
  show.skeleton = e.target.checked;
  saveSettings();
});
$('chkHands').addEventListener('change', async (e) => {
  show.hands = e.target.checked;
  saveSettings();
  if (!show.hands) {
    // 关掉手部就别再让实例占显存；下次打开时重新加载。
    // activeHandModel 故意不清空：已录帧的导出 meta.hand_model 仍要如实写来源，
    // 与 stopAll 保留 activeModel 的约定一致。
    releaseHands();
  } else if (!handReady || !handsReady()) {
    // handReady=false 但 handsReady() 为真（实例还在、状态没接上）也要走一次 init：
    // 只判 handsReady 会把「模型已释放但实例仍在」的坏状态一直留在界面上。
    await initHands($('delegateSel').value);
  }
  updateUI();
});
$('chkPoints').addEventListener('change', (e) => {
  show.points = e.target.checked;
  saveSettings();
});
$('chkMirror').addEventListener('change', (e) => {
  show.mirror = e.target.checked;
  stage.classList.toggle('mirror', show.mirror);
  saveSettings();
});

// 多人：切换会重建跟踪器与每人的状态机（id 从 1 重新开始），否则旧 track 的计数会串到新人身上
$('chkMulti').addEventListener('change', async (e) => {
  multiOn = e.target.checked;
  $('multiSel').hidden = !multiOn;
  saveSettings();
  resetRuntime();
  if (multiOn) {
    const ok = await ensureMultiEstimator();
    setStatus(ok ? '多人已开：每人一条独立判定流水线' : '多人模型不可用，已退回单人', ok ? 'ok' : 'err');
    if (!ok) { multiOn = false; $('chkMulti').checked = false; $('multiSel').hidden = true; }
  } else {
    closeMultiEstimator();
    multiReady = false;
    setStatus('已切回单人（VIDEO 模式）', '');
  }
  updateUI();
});

$('multiSel').addEventListener('change', async () => {
  saveSettings();
  if (!multiOn) return;
  closeMultiEstimator();
  multiReady = false;
  resetRuntime();
  const ok = await ensureMultiEstimator();
  if (!ok) setStatus('多人模型重建失败', 'err');
  updateUI();
});

// 物体检测：PPE 的前提。模型没下载时这里会失败并给出补救命令，不影响姿态与动作
$('chkObjects').addEventListener('change', async (e) => {
  objectOn = e.target.checked;
  saveSettings();
  resetRuntime();
  if (objectOn) {
    lastObjectTs = 0;
    const ok = await ensureObjectDetector();
    if (ok === 'superseded') {
      // 创建期间 profile/开关变过：新配置的 ensure 会接手，别把开关关掉
      updateUI();
      return;
    }
    setStatus(ok ? '物体检测已开' : '物体检测不可用（模型或后端问题）', ok ? 'ok' : 'err');
    if (ok === false) { objectOn = false; $('chkObjects').checked = false; }
  } else {
    invalidateObjectDetector();
    lastObjects = [];
    setStatus('物体检测已关', '');
  }
  updateUI();
});
$('btnReset').addEventListener('click', () => {
  for (const p of pipelines.map.values()) p.act.reset();
  renderReps({ grasp: 0 });
});
$('btnAccuracy').addEventListener('click', () => {
  const box = $('accList');
  const open = box.hidden;
  box.hidden = !open;
  $('btnAccuracy').setAttribute('aria-expanded', String(open));
  $('btnAccuracy').classList.toggle('on', open);
});
$('btnClearLog').addEventListener('click', clearLog);
$('btnExport').addEventListener('click', exportJSON);
$('btnHardcase').addEventListener('click', startHardcase);
initHardcaseSelect();
window.addEventListener('beforeunload', () => { stopStream(); closeEstimator(); closeHandEstimator(); });

// 页面切到后台就停推理，别在看不见的时候还在烧 GPU
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopLoop();
  } else if (mode !== 'idle' && mode !== 'image' && estimatorReady) {
    // 图片模式没有时间序列，不需要 rAF 主循环。
    ensureLoop();
  }
});

// 测试钩子
window.__pose = {
  get state() {
    return {
      estimatorReady, handReady, mode, fps: r1(fps), frames: frameLog.length, lastResult,
      detReplay,
      // 多人 / 物体检测（无头检查断言用）
      multiOn, multiReady, objectOn, objectReady, multiError, objectError,
      multiKey: multiEstimatorInfo().key, multiTiles: multiCfg.tiles,
      profileLoaded,
      tracks: tracker.tracks.size, pipes: pipelines.size(), verdicts: lastVerdicts.length,
      objects: lastObjects.length,
      // 物体检测后端/类别分布：无头 PPE 检查断言用（onnx 后端没有 label map，
      // 只能靠这里确认 labels 顺序接对了）
      objectInfo: objectInfo(),
      objectTags: lastObjects.reduce((m, o) => {
        const k = o.label || '?';
        m[k] = (m[k] || 0) + 1;
        return m;
      }, {}),
      // 各阶段耗时（EMA，毫秒）：web/test/throughput-probe.mjs 用
      timing: {
        pose: r2(stageMs.pose), hands: r2(stageMs.hands), objects: r2(stageMs.objects),
        draw: r2(stageMs.draw), total: r2(stageMs.total), samples: stageMs.n,
      },
    };
  },
  get lastFrame() { return frameLog[frameLog.length - 1] || null; },
  // 导出 meta 的只读快照（无头检查断言用）：验证「关掉物体检测后仍保留模型指纹」
  get exportMeta() { return baseExportMeta(); },
  // 离线评估用：只导出评估需要的轻量字段（video_time + 每人框/flags），
  // 不带 kp/signals 等大字段。MOT17 gt 只需要框；flags 用来统计动作触发率
  // （没有动作标注，只能发现明显误报）。web/test/mot17-eval.mjs 读它。
  get frameSummary() {
    return frameLog.map((f) => ({
      video_time: f.video_time,
      verdicts: (f.verdicts || []).map((v) => ({
        track_id: v.track_id,
        bbox: v.bbox,
        flags: v.flags || null,
        frozen: !!v.frozen,
        posture: v.posture ?? null,
      })),
    }));
  },
  get ui() {
    const acts = (sel) => [...document.querySelectorAll(sel)].map((el) => ({
      id: el.dataset.id,
      on: el.classList.contains('on'),
      na: el.classList.contains('na'),
    }));
    return {
      // 姿态面板与信号面板已从界面移除（设备作业场景只关注动作），
      // 保留这两个键为 null，脚本报告里显示「—」而不是报错。
      posture: null,
      meta: null,
      signalMeta: null,
      handMeta: $('handMeta').textContent,
      handL: $('handL').textContent,
      handR: $('handR').textContent,
      armHint: $('armHint').textContent,
      accuracyItems: document.querySelectorAll('#accList .acc-item').length,
      accuracyLoaded: !!accuracyReport,
      repMeta: $('repMeta').textContent,
      logInfo: $('logInfo').textContent,
      // 触发框（右侧文字）：当前触发动作与历史条数，脚本回放时用来断言
      triggerNow: $('triggerNow').textContent.trim(),
      triggerEvents: triggerTotal,
      contextActions: acts('#ctxActions .act'),
      // 含三张核心动作大卡：外部脚本按 id 找 operating/oil_sample/drain_sample
      armActions: acts('#coreActions .core-act, #armGrid .act'),
    };
  },
  /**
   * 无头回归专用：模拟「录完一段带物体检测的数据后，检测器在运行中失败」的最终状态。
   * 真实的自动失败路径（loop 里的 fail / ensure 失败）只关开关、不 resetRuntime，
   * 所以 frameLog 与 lastObjectMeta 必须保留。这里复刻同一状态，避免测试去制造一次
   * 真实的推理异常（那需要故意改坏模型/画布，代价高且不稳定）。
   */
  failObjectDetectionForTest() {
    objectOn = false;
    objectReady = false;
    $('chkObjects').checked = false;
    lastObjects = [];
    lastObjectsTs = null;
    return { objectOn, objectReady };
  },
  initEstimator,
  startCamera,
  useVideoSource,
  /**
   * 确定性回放：先建好懒加载的感知模型。物体检测器/多人估计器原本在 loop() 里首次
   * 需要时才建，det 模式没有 rAF，必须由驱动脚本显式触发——否则前几帧有没有 objects/PPE
   * 取决于 12MB ONNX 什么时候加载完，同一输入两次回放结果不同。
   */
  async prepare() {
    if (multiOn && !multiReady) await ensureMultiEstimator().catch(() => {});
    if (objectOn && !objectReady) await ensureObjectDetector().catch(() => {});
    return { multiOn, multiReady, objectOn, objectReady, multiError, objectError };
  },
  /**
   * 确定性回放：把 video 当前时间点的那一帧跑一遍完整判定（需 URL 带 ?det=1）。
   * 驱动脚本负责「seek → 等 seeked → step()」，见 scripts/deterministic-replay.mjs。
   * 返回本帧是否真的推进了（同一 currentTime 重复调用会 advanced=false）。
   */
  async step() {
    if (!detReplay) throw new Error('确定性回放未启用：URL 需要带 ?det=1');
    const before = frameLog.length;
    const advanced = await loop();
    return {
      advanced: !!advanced,
      ready: estimatorReady,
      frames: frameLog.length,
      added: frameLog.length - before,
      video_time: videoEl && Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : null,
      ts: lastResult ? lastResult.ts : null,
      persons: lastResult ? lastResult.persons.length : 0,
      objects: lastResult ? lastResult.objects.length : 0,
      // 无人体、只有手（perception.handsOnly）：persons=0 但 hands 非空。
      handsOnly: !!(lastResult && lastResult.handsOnly),
    };
  },
  // 难例闭环：返回摘要而不是整份帧，避免 CDP 传输大对象
  hardcaseInfo(action = 'none') {
    const last = frameLog[frameLog.length - 1];
    const detected = last && last.actions ? {
      posture: last.actions.posture,
      flags: last.actions.flags,
      reps: last.actions.reps,
    } : null;
    const r = buildHardcase(frameLog, hardcaseAnchorTs().ts, { action, detected });
    return {
      frames: r.frames.length,
      frameCount: r.meta.frame_count,
      segments: r.labels.segments,
      hardcase: r.meta.hardcase,
    };
  },
};

// 懒加载：页面打开不建模型，点「摄像头」或「上传视频」时才加载（省内存，多开标签页也不炸）
setStatus('待启动 · 点摄像头或上传视频', '');
// 准确率先渲染「未评估」，报告到了再刷新；报告只影响文案，不阻塞模型加载
refreshAccuracy();
loadAccuracyReport().then((r) => {
  accuracyReport = r;
  refreshAccuracy();
  updateUI();
});
// profile 先就绪再允许输入：参数变过之后记录才属于同一套阈值
profileReady = initProfile().catch((e) => {
  setStatus(`profile 初始化失败：${e.message}`, 'err');
}).finally(() => { profileLoaded = true; });
profileReady.then(() => { if (autoSrc) ensureEstimator(); });

// rtmpose-test.mjs — RTMPose 感知后端纯函数与 person 契约适配的单测（Node 运行，不碰 ONNX/DOM）
// 运行：node web/test/rtmpose-test.mjs

import { readFileSync } from 'node:fs';
import {
  RTMPOSE_PRESETS, RTMPOSE_DEFAULTS, COCO_TO_MP, isRtmposeModel, RtmposeEstimator,
  yoloxLetterbox, decodeYoloxDets, topDownCrop, decodeSimcc, coco17ToMp33,
  boxIou, smoothBoxes, shouldReuseDetBoxes, rgbaToDetChw, RTMDET_MEAN_BGR, RTMDET_STD_BGR,
  resolvePersonGateForModel,
} from '../js/pose-rtmpose.js';
import { personPlausibility } from '../js/geometry.js';
import { headPose } from '../js/headpose.js';
import { toPersons, MP_INDEX, KPT } from '../js/pose.js';
import { drawSkeleton } from '../js/draw.js';
import {
  resolveParams, validateParams, isRtmposeModel as isRtmposeId, resolveParamsForModel,
  RTMPOSE_MODEL_IDS, paramsHash,
} from '../js/params.js';
import { SignalEngine } from '../js/signals.js';
import { ActionEngine } from '../js/actions.js';
import { replay } from './eval/replay.mjs';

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

const near = (a, b, eps = 1e-3) => Math.abs(a - b) <= eps;

console.log('[1] 档位识别、预设与 assets.lock.json 一致性');
{
  check('rtmpose-m / rtmpose-s 被识别为 RTMPose',
    isRtmposeModel('rtmpose-m') && isRtmposeModel('rtmpose-s'));
  check('MediaPipe 档位与空值不被误判为 RTMPose',
    !isRtmposeModel('full') && !isRtmposeModel('heavy') && !isRtmposeModel('lite')
    && !isRtmposeModel(null) && !isRtmposeModel(''));

  const lock = JSON.parse(readFileSync(new URL('../../scripts/assets.lock.json', import.meta.url), 'utf8'));
  const byFile = new Map(lock.assets.map((a) => [a.file, a]));
  const allLocked = Object.values(RTMPOSE_PRESETS).every((p) => {
    const pose = byFile.get(p.poseFile);
    const det = byFile.get(p.detFile);
    return !!(pose?.sha256 && pose?.archive_sha256 && det?.sha256 && det?.archive_sha256);
  });
  check('预设用到的 pose/det ONNX 都在 assets.lock.json 里且带 zip+文件双 sha256', allLocked);
  check('预设尺寸与模型输入约定一致（pose 192×256、RTMDet 320×320）',
    Object.values(RTMPOSE_PRESETS).every((p) => p.inputW === 192 && p.inputH === 256
      && p.detInputW === 320 && p.detInputH === 320
      && p.detFile === 'rtmdet_nano_person.onnx'
      && Array.isArray(p.detNorm?.mean) && Array.isArray(p.detNorm?.std)));
  check('RTMDet 人检 entry 用带目录前缀的成员后缀（避免同样本 zip 里的 rtmpose-m/end2end.onnx）',
    byFile.get('rtmdet_nano_person.onnx')?.archive_member_suffix === 'rtmdet-nano/end2end.onnx');
  check('params.js RTMPOSE_MODEL_IDS 与 RTMPOSE_PRESETS 键完全一致（防新增档位只改一处）',
    JSON.stringify([...RTMPOSE_MODEL_IDS].sort()) === JSON.stringify(Object.keys(RTMPOSE_PRESETS).sort()));
}

console.log('[1b] RTMDet 人检预处理 BGR + 归一化');
{
  // 纯红像素 RGBA=(255,0,0,255)：B=0、G=0、R=255
  const rgba = new Uint8ClampedArray([255, 0, 0, 255]);
  const chw = rgbaToDetChw(rgba, 1, 1, { mean: RTMDET_MEAN_BGR, std: RTMDET_STD_BGR });
  check('BGR 通道顺序 + (v-mean)/std（mean/std 按 BGR 给）',
    near(chw[0], (0 - 103.53) / 57.375, 1e-5)
    && near(chw[1], (0 - 116.28) / 57.12, 1e-5)
    && near(chw[2], (255 - 123.675) / 58.395, 1e-5), `${chw[0]},${chw[1]},${chw[2]}`);
  const raw = rgbaToDetChw(rgba, 1, 1);
  check('不传 mean/std 时保留 0–255 原值（BGR）',
    raw[0] === 0 && raw[1] === 0 && raw[2] === 255);
  // 2×1 图验证平面排布：plane = w*h
  const two = rgbaToDetChw(new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 255]), 2, 1);
  check('CHW 平面排布（每通道连续的 w*h）', two.length === 6
    && two[0] === 30 && two[1] === 60 && two[2] === 20 && two[3] === 50);
}

console.log('[2] COCO-17 → MediaPipe 33 下标映射');
{
  check('COCO_TO_MP 长度 17 且所有目标下标唯一',
    COCO_TO_MP.length === 17 && new Set(COCO_TO_MP).size === 17);
  check('关键关节映射与 kpt.js 的 MP_INDEX 一致',
    COCO_TO_MP[0] === MP_INDEX.nose
    && COCO_TO_MP[5] === MP_INDEX.shoulder_L && COCO_TO_MP[6] === MP_INDEX.shoulder_R
    && COCO_TO_MP[9] === MP_INDEX.wrist_L && COCO_TO_MP[10] === MP_INDEX.wrist_R
    && COCO_TO_MP[11] === MP_INDEX.hip_L && COCO_TO_MP[12] === MP_INDEX.hip_R
    && COCO_TO_MP[13] === MP_INDEX.knee_L && COCO_TO_MP[14] === MP_INDEX.knee_R
    && COCO_TO_MP[15] === MP_INDEX.ankle_L && COCO_TO_MP[16] === MP_INDEX.ankle_R);
}

console.log('[3] YOLOX letterbox 与 dets 解码');
{
  const l1 = yoloxLetterbox(1920, 1080, 416, 416);
  check('横屏 1920×1080 → nw=416, nh=234, ratio=416/1920',
    l1.nw === 416 && l1.nh === 234 && near(l1.ratio, 416 / 1920), JSON.stringify(l1));
  const l2 = yoloxLetterbox(1080, 1920, 416, 416);
  check('竖屏 1080×1920 → nw=234, nh=416', l2.nw === 234 && l2.nh === 416);

  // ratio=0.2：检测框坐标 ×(1/0.2) 回到原图；含一行 NMS 占位全 0 框
  const dets = new Float32Array([
    20, 40, 80, 160, 0.85,   // → [100,200,400,800]，score 0.85
    0, 0, 0, 0, 0,           // NMS 占位行，必须被过滤
    40, 50, 90, 110, 0.3,    // score 恰等于阈值 0.3 → 不保留（官方是严格 >）
    200, 20, 260, 90, 0.7,   // → [1000,100,1300,450]，超出 frameW=1200 部分被裁到 1200
    10, 10, 10.2, 11, 0.95,   // 原图宽仅 1px（10.2-10=0.2 / 0.2 = 1 < 2），退化框过滤
    30, 30, 30, 90, 0.99,    // 宽 0 → 退化框，过滤
    50, 50, 120, 140, 0.65,  // 第二类标签 lb=1 → 过滤
  ]);
  const labels = new Int32Array([0, 0, 0, 0, 0, 0, 1]);
  const decoded = decodeYoloxDets(dets, labels, 0.2, {
    scoreThr: 0.3, maxDet: 10, frameW: 1200, frameH: 1000,
  });
  check('过滤全 0 占位、阈值等于边界、非 person 类与退化框后剩 2 个',
    decoded.length === 2, JSON.stringify(decoded));
  check('按 score 降序且坐标除以 ratio 映射回原图',
    near(decoded[0].score, 0.85) && decoded[0].box.map((v) => Math.round(v)).join(',') === '100,200,400,800');
  check('超出原图边界的框被 clamp 到 frameW/frameH',
    decoded[1].box[2] === 1200 && decoded[1].box[3] === 450);
  check('maxDet 截断生效',
    decodeYoloxDets(dets, labels, 0.2, { scoreThr: 0.1, maxDet: 1, frameW: 1200, frameH: 1000 }).length === 1);
}

console.log('[4] Top-down 裁剪几何与往返');
{
  const c = topDownCrop([100, 100, 300, 500], 192, 256, 1.25);
  // 原宽高比 (200/400=0.5) 窄于 0.75 → 宽补到 500*0.75=375，高保持 500
  check('padding 1.25 后窄框补宽到 192:256 宽高比且不拉伸',
    near(c.sw, 375) && near(c.sh, 500) && near(c.s, 192 / 375));
  const [a, b, cc, d, e, f] = c.affine;
  const centerX = a * c.cx + cc * c.cy + e;
  const centerY = b * c.cx + d * c.cy + f;
  check('crop 中心映射到输入图中心 (96, 128)',
    near(centerX, 96) && near(centerY, 128));
  // 任意原图点映射到输入图再逆推回去误差 < 1e-6
  const pt = [260, 180];
  const ix = a * pt[0] + cc * pt[1] + e;
  const iy = b * pt[0] + d * pt[1] + f;
  const backX = (ix - e) / a;
  const backY = (iy - f) / d;
  check('affine 正逆映射往返误差 < 1e-6', near(backX, pt[0], 1e-6) && near(backY, pt[1], 1e-6));
  check('退化框返回 null（不抛 NaN）', topDownCrop([10, 10, 10, 200], 192, 256) === null
    && topDownCrop(null, 192, 256) === null);
}

console.log('[5] SimCC 解码');
{
  const K = 17, Wx = 384, Wy = 512;
  const sx = new Float32Array(K * Wx);
  const sy = new Float32Array(K * Wy);
  for (let k = 0; k < K; k++) {
    const xb = 60 + k * 4;
    const yb = 100 + k * 7;
    sx[k * Wx + xb] = k % 2 === 0 ? 0.9 : 0.4;
    sy[k * Wy + yb] = k % 2 === 0 ? 0.5 : 0.85;
    // 并列最大值：再放一个同值在更后位置，argmax 应取更靠前的下标
    if (k === 1) sx[k * Wx + xb + 10] = 0.4;
  }
  const crop = topDownCrop([100, 100, 300, 500], 192, 256, 1.25);
  const pts = decodeSimcc(sx, [1, K, Wx], sy, [1, K, Wy], crop, 192, 256);
  // 官方公式：px = (argmax/2)/192 * sw + (cx - sw/2)
  const expX0 = (60 / 2) / 192 * crop.sw + (crop.cx - crop.sw / 2);
  const expY0 = (100 / 2) / 256 * crop.sh + (crop.cy - crop.sh / 2);
  check('坐标换算与官方 loc/split/input*scale 公式一致',
    near(pts[0][0], expX0) && near(pts[0][1], expY0));
  check('score = min(max_x, max_y)（不套 softmax）',
    near(pts[0][2], 0.5) && near(pts[1][2], 0.4), `s0=${pts[0][2]}, s1=${pts[1][2]}`);
  // k=1 的 xb = 60+4 = 64，并列在 64+10=74 应取 64
  const expX1 = (64 / 2) / 192 * crop.sw + (crop.cx - crop.sw / 2);
  check('并列峰值取首个下标（k=1 取 64 而非 74）', near(pts[1][0], expX1), `got=${pts[1][0]} exp=${expX1}`);

  // 负分 → 0；scoreScale/scoreOffset 校准并 clamp 到 [0,1]
  sx[0] = -0.5; // k=0 原峰值在 60，这里把 0 号 bin 改负不影响峰值 0.9，直接测一个全负行
  const sxNeg = new Float32Array(K * Wx).fill(-0.3);
  const negPts = decodeSimcc(sxNeg, [K, Wx], sy, [K, Wy], crop, 192, 256); // rank-2 dims 兼容
  check('负 logit 得分被夹到 0 且兼容 rank-2 维度', negPts[0][2] === 0);
  const scaled = decodeSimcc(sx, [1, K, Wx], sy, [1, K, Wy], crop, 192, 256, { scoreScale: 2, scoreOffset: -0.1 });
  check('scoreScale/scoreOffset 生效且结果夹在 [0,1]', scaled.every((p) => p[2] >= 0 && p[2] <= 1)
    && near(scaled[0][2], Math.min(1, 0.5 * 2 - 0.1)));

  let err = null;
  try {
    decodeSimcc(sx, [1, 17, Wx], sy, [1, 16, Wy], crop, 192, 256);
  } catch (e) { err = e.message; }
  check('x/y 关键点数不一致时抛错而非静默截断', /SimCC 形状不匹配/.test(err || ''), err);
}

console.log('[6] coco17ToMp33 → toPersons → drawSkeleton 契约联调（带 null 空槽）');
{
  // 构造一个站立人的 17 像素点
  const w = 1920, h = 1080;
  const kpt17 = Array.from({ length: 17 }, (_, i) => [400 + (i % 5) * 50, 100 + i * 40, 0.8]);
  kpt17[0] = [600, 120, 0.95];     // nose
  kpt17[5] = [500, 220, 0.9];      // shoulder_L
  kpt17[6] = [700, 220, 0.9];      // shoulder_R
  kpt17[11] = [530, 460, 0.85];    // hip_L
  kpt17[12] = [670, 460, 0.85];    // hip_R
  const raw = coco17ToMp33(kpt17, w, h);
  check('返回 33 槽数组，非 COCO 槽（如内外眼角 1/3/4/6）为 null',
    raw.length === 33 && raw[1] === null && raw[3] === null && raw[4] === null && raw[6] === null);
  check('COCO 槽位带归一化 x/y 与 visibility', near(raw[11].x, 500 / 1920) && near(raw[11].y, 220 / 1080)
    && raw[11].visibility === 0.9);

  const persons = toPersons({ landmarks: [raw], worldLandmarks: [[]] }, w, h, {});
  check('toPersons 不抛错并产出 1 人', persons.length === 1);
  const p = persons[0];
  check('kp 为 13 个 COCO 点且肩髋坐标正确',
    p.kp.length === KPT.length && near(p.kp[1][0], 500) && near(p.kp[8][1], 460));
  check('kp_head 为 null（头朝向不可用 / PPE 头部框走鼻尖兜底），kp_world 为空（触发 2D 回退）',
    p.kp_head === null && Array.isArray(p.kp_world) && p.kp_world.length === 0);
  const hp = headPose(p.kp_head, null, {});
  check('kp_head=null 时 headPose 返回 visible:false / 全角度 null（不是鼻尖近似）',
    hp.visible === false && hp.yaw === null && hp.pitch === null && hp.roll === null);
  check('bbox 有限且不含左上角 (0,0) 伪点', p.bbox.every(Number.isFinite) && p.bbox[0] > 100 && p.bbox[1] >= 100);
  check('躯干尺度 scale > 0', p.scale > 0);

  // 用记录型 mock ctx 验证 drawSkeleton 跳过 null 槽、所有绘制坐标有限
  let lineCount = 0;
  const coords = [];
  const mockCtx = {
    clearRect() {}, beginPath() {}, moveTo(x, y) { coords.push(x, y); },
    lineTo(x, y) { coords.push(x, y); lineCount++; }, stroke() {}, arc(x, y) { coords.push(x, y); }, fill() {},
  };
  let drawErr = null;
  try {
    drawSkeleton(mockCtx, p.kp_raw, w, h, { clear: true });
  } catch (e) { drawErr = e.message; }
  check('drawSkeleton 遇 null 槽不抛错且连线数 > 0', !drawErr && lineCount > 0, drawErr || `lines=${lineCount}`);
  check('drawSkeleton 所有绘制坐标均为有限数（无 null.x 或 NaN）', coords.every(Number.isFinite));

  // 全空 landmarks 不崩
  const emptyPersons = toPersons({ landmarks: [new Array(33).fill(null)], worldLandmarks: [[]] }, w, h, {});
  check('全 null 槽输入不会产出 NaN person 或抛错（toPersons 安全）', Array.isArray(emptyPersons));
}

console.log('[7] 相邻帧人框平滑 smoothBoxes');
{
  const prev = [{ box: [100, 100, 300, 500], score: 0.8 }];
  const next = [{ box: [120, 100, 320, 500], score: 0.9 }];
  const s1 = smoothBoxes(prev, next, 1);
  check('alpha=1 不做平滑', s1[0].box[0] === 120 && s1[0].score === 0.9);
  const sHalf = smoothBoxes(prev, next, 0.5);
  check('alpha=0.5 对框中心/坐标做 EMA，分数保留本帧值',
    sHalf[0].box[0] === 110 && sHalf[0].box[2] === 310 && sHalf[0].score === 0.9);
  const sJump = smoothBoxes(prev, [{ box: [900, 100, 1100, 500], score: 0.9 }], 0.5);
  check('IoU 过低（不重叠）的旧框不拉新框', sJump[0].box[0] === 900);
  const sTwo = smoothBoxes(prev, [
    { box: [110, 100, 310, 500], score: 0.9 },
    { box: [112, 100, 312, 500], score: 0.85 },
  ], 0.5);
  check('一对一匹配：第二个框不会重复抢同一个 prev 框', sTwo[1].box[0] === 112);
  check('boxIou 边界：不相交为 0、完全重合为 1',
    boxIou([0, 0, 10, 10], [20, 20, 30, 30]) === 0 && near(boxIou([0, 0, 10, 10], [0, 0, 10, 10]), 1));

  // 人检间隔复用：只看媒体时间 tsMs；上一帧没人/几何变化/多人都重检
  const base = { detIntervalMs: 250, lastDetTs: 1000, lastDetGeo: 'g', geoKey: 'g', hasPrevBoxes: true, multi: false };
  check('间隔内（ts-last=200 < 250）且区域相同、有上一帧框 → 复用',
    shouldReuseDetBoxes({ ...base, tsMs: 1200 }) === true);
  check('间隔已到（ts-last=250 不小于 250）→ 重检',
    shouldReuseDetBoxes({ ...base, tsMs: 1250 }) === false);
  check('上一帧 0 人（hasPrevBoxes=false）→ 立即重检',
    shouldReuseDetBoxes({ ...base, tsMs: 1200, hasPrevBoxes: false }) === false);
  check('区域几何变化 / 多人路径 → 不复用',
    shouldReuseDetBoxes({ ...base, tsMs: 1200, geoKey: 'other' }) === false
    && shouldReuseDetBoxes({ ...base, tsMs: 1200, multi: true }) === false);
  check('detIntervalMs=0 或 tsMs 缺省/0 时不复用（每帧都检）',
    shouldReuseDetBoxes({ ...base, detIntervalMs: 0, tsMs: 1200 }) === false
    && shouldReuseDetBoxes({ ...base, tsMs: 0 }) === false
    && shouldReuseDetBoxes({ ...base, tsMs: undefined }) === false);
  check('媒体时间倒退（seek 回退/重播回绕）不复用跳转前的旧框',
    shouldReuseDetBoxes({ ...base, tsMs: 999 }) === false);

  // resetState：清空复用缓存并推进代次（在途检测回来发现代次变了就不写回旧框）
  const fakeEst = Object.create(RtmposeEstimator.prototype);
  fakeEst.prevBoxes = [{ box: [1, 2, 3, 4], score: 0.9 }];
  fakeEst.lastDetTs = 500;
  fakeEst.lastDetGeo = 'g';
  fakeEst.cacheGen = 3;
  fakeEst.resetState();
  check('RtmposeEstimator.resetState 清空框缓存并推进 cacheGen',
    fakeEst.prevBoxes.length === 0 && fakeEst.lastDetTs === 0
    && fakeEst.lastDetGeo === '' && fakeEst.cacheGen === 4);
}

console.log('[8] params.js perception.rtmpose 默认值与值域校验');
{
  const d = resolveParams({}).perception.rtmpose;
  check('默认参数与 RTMPOSE_DEFAULTS 一致',
    d.detScoreThr === RTMPOSE_DEFAULTS.detScoreThr
    && d.bboxPadding === RTMPOSE_DEFAULTS.bboxPadding
    && d.bboxSmoothAlpha === RTMPOSE_DEFAULTS.bboxSmoothAlpha
    && d.maxCandidates === RTMPOSE_DEFAULTS.maxCandidates
    && d.detIntervalMs === RTMPOSE_DEFAULTS.detIntervalMs
    && d.scoreScale === RTMPOSE_DEFAULTS.scoreScale
    && d.scoreOffset === RTMPOSE_DEFAULTS.scoreOffset
    && d.gateMinScore === RTMPOSE_DEFAULTS.gateMinScore
    && d.gateMinAnchorVis === RTMPOSE_DEFAULTS.gateMinAnchorVis);
  check('默认 detIntervalMs = 250（人检最多 4Hz，按媒体时间判定保证确定性回放）',
    d.detIntervalMs === 250);
  const ok = validateParams({ perception: { rtmpose: { detScoreThr: 0.25, maxCandidates: 4, detIntervalMs: 250 } } });
  check('合法覆盖通过且不影响 perception.single 默认值',
    ok.perception.rtmpose.detScoreThr === 0.25 && ok.perception.single.detConf === 0.5
    && ok.perception.rtmpose.detIntervalMs === 250);

  const bads = [
    { detScoreThr: 0 }, { detScoreThr: 1.1 }, { bboxPadding: 0.8 }, { bboxPadding: 2.5 },
    { bboxSmoothAlpha: 0 }, { maxCandidates: 0 }, { maxCandidates: 2.5 },
    { scoreScale: 0 }, { scoreOffset: 1 },
    { gateMinScore: 0 }, { gateMinScore: 1.1 }, { gateMinAnchorVis: 0 }, { gateMinAnchorVis: 1.01 },
    { detIntervalMs: -1 }, { detIntervalMs: '250' }, { detIntervalMs: Infinity },
  ];
  const allRejected = bads.every((over) => {
    try { validateParams({ perception: { rtmpose: over } }); return false; } catch { return true; }
  });
  check('16 组非法 rtmpose 参数全部被 validateParams 拒绝', allRejected);

  const badThresholds = [
    { signals: { minScore: 'x' } },
    { signals: { minScore: 1.2 } },
    { signals: { minTorsoVis: -0.1 } },
    { signals: { visMin: 2 } },
    { signals: { arm: { head: { maxDist: 0 } } } },
    { signals: { arm: { head: { aboveShoulder: 'x' } } } },
    { signals: { arm: { head: { noseAboveShoulder: 'yes' } } } },
  ];
  check('新阈值里的 minScore/minTorsoVis/visMin/arm.head 非法值被 validateParams 拒绝',
    badThresholds.every((o) => {
      try { validateParams(o, 'rtmpose-m'); return false; } catch { return true; }
    }));
  check('profile 写了 rtmpose.thresholds 时，MediaPipe 档加载也校验（切档前就拦住）',
    (() => {
      try { validateParams({ perception: { rtmpose: { thresholds: badThresholds[2] } } }, 'full'); return false; }
      catch { return true; }
    })());
}

console.log('[9] personGate 按档位解析（MediaPipe 不变 / RTMPose 用 gateMin* / profile 显式覆盖优先）');
{
  const mpPg = { enabled: true, minScore: 0.55, minAnchorVis: 0.4, minAspect: 0.12, hand: { enabled: true } };
  const rtDef = resolveParams({}).perception.rtmpose;
  const resolved = { perception: { personGate: mpPg, rtmpose: rtDef } };

  const forMp = resolvePersonGateForModel(resolved, {}, 'full');
  check('MediaPipe 档位原样返回 0.55/0.4（一个数字都不改）',
    forMp.minScore === 0.55 && forMp.minAnchorVis === 0.4 && forMp !== mpPg);

  const forRt = resolvePersonGateForModel(resolved, {}, 'rtmpose-m');
  check('RTMPose 档位（profile 未写 personGate）改用 perception.rtmpose.gateMin*',
    forRt.minScore === rtDef.gateMinScore && forRt.minAnchorVis === rtDef.gateMinAnchorVis
    && forRt.minAspect === 0.12 && forRt.hand.enabled === true, `${forRt.minScore}/${forRt.minAnchorVis}`);

  // profile 显式写 personGate.minScore → 以 profile 为准（minAnchorVis 未写仍用 RTMPose 默认）
  const rawExplicit = { perception: { personGate: { minScore: 0.6 } } };
  const resolvedExplicit = { perception: { personGate: { ...mpPg, minScore: 0.6 }, rtmpose: rtDef } };
  const forRtExplicit = resolvePersonGateForModel(resolvedExplicit, rawExplicit, 'rtmpose-m');
  check('profile 显式写 personGate.minScore 时以 profile 为准，未写项回落到 RTMPose 门限',
    forRtExplicit.minScore === 0.6 && forRtExplicit.minAnchorVis === rtDef.gateMinAnchorVis);

  // profile 用 perception.rtmpose.gateMin* 覆盖
  const rtOver = { ...rtDef, gateMinScore: 0.4, gateMinAnchorVis: 0.25 };
  const forRtOver = resolvePersonGateForModel({ perception: { personGate: mpPg, rtmpose: rtOver } }, {}, 'rtmpose-s');
  check('perception.rtmpose.gateMin* 覆盖生效（rtmpose-s）',
    forRtOver.minScore === 0.4 && forRtOver.minAnchorVis === 0.25);

  // 同一个人（背身 SimCC 分布）：MediaPipe 门会拒，RTMPose 门放行
  const person = {
    bbox: [500, 100, 760, 700], score: 0.47,
    kp: [[600, 140, 0.85], [520, 240, 0.8], [680, 240, 0.82], [560, 300, 0], [0, 0, 0],
      [540, 380, 0], [660, 380, 0], [545, 440, 0.26], [655, 440, 0.3], [0, 0, 0], [0, 0, 0], [0, 0, 0]],
  };
  const mpVerdict = personPlausibility(person, 1920, 1080, forMp);
  const rtVerdict = personPlausibility(person, 1920, 1080, forRt);
  check('背身 SimCC 分布人物：MediaPipe 门拒绝（low_score/low_anchor_vis），RTMPose 门放行',
    !mpVerdict.ok && mpVerdict.reasons.includes('low_score') && mpVerdict.reasons.includes('low_anchor_vis')
    && rtVerdict.ok, `mp=${mpVerdict.reasons.join(',')} rt=${rtVerdict.reasons.join(',') || 'ok'}`);
}

// —— [10] RTMPose 判定分数校准与专属判定阈值（MediaPipe 逐位不变）——
console.log('[10] SimCC 分数校准与按模型阈值分派');
{
  check('params.js 与 pose-rtmpose.js 的 isRtmposeModel 同源等价',
    isRtmposeId === isRtmposeModel && isRtmposeId('rtmpose-m') && isRtmposeId('rtmpose-s') && !isRtmposeId('full'));

  // decodeSimcc 用新校准 (1.6, -0.1)：raw 0.6（肩中位）→ 0.86；raw 0.5 → 0.7；raw 0.2（被挡脚踝）→ 0.22
  const K = 17, Wx = 384, Wy = 512;
  const mkSimcc = (v) => {
    const sx = new Float32Array(K * Wx), sy = new Float32Array(K * Wy);
    for (let k = 0; k < K; k++) { sx[k * Wx + 50] = v; sy[k * Wy + 60] = v; }
    return [sx, sy];
  };
  const crop = topDownCrop([100, 100, 300, 500], 192, 256, 1.25);
  const decodeWithDefaultCalib = (v) => {
    const [sx, sy] = mkSimcc(v);
    const d = resolveParams({}).perception.rtmpose;
    return decodeSimcc(sx, [1, K, Wx], sy, [1, K, Wy], crop, 192, 256, {
      scoreScale: d.scoreScale, scoreOffset: d.scoreOffset,
    })[0][2];
  };
  check('SimCC 校准：肩典型 raw 0.6 → 0.86（进入下游肩髋门可识别区间）',
    near(decodeWithDefaultCalib(0.6), 0.86), `got=${decodeWithDefaultCalib(0.6)}`);
  check('SimCC 校准：普通点 raw 0.5 → 0.7',
    near(decodeWithDefaultCalib(0.5), 0.7), `got=${decodeWithDefaultCalib(0.5)}`);
  check('SimCC 校准：被挡脚踝 raw 0.2 → 0.22（仍低于 visMin 0.3，保持 fail-closed）',
    near(decodeWithDefaultCalib(0.2), 0.22) && decodeWithDefaultCalib(0.2) < 0.3);

  const rtTh = resolveParamsForModel({}, 'rtmpose-m');
  check('RTMPose 档解析出专属判定阈值（maxReach/raisedElevMax2d/head/drain/minScore）',
    rtTh.signals.arm.maxReach > 0 && rtTh.signals.arm.raisedElevMax2d > 0
    && rtTh.signals.arm.azimuth.fallback2d === true
    && Number.isFinite(rtTh.signals.arm.drain.wristHipMax)
    && rtTh.signals.minScore !== resolveParams({}).signals.minScore);

  // MediaPipe 各档与空 model：与 resolveParams 逐字节一致
  const rawProf = { signals: { arm: { head: { maxDist: 0.6 } } } };
  const mpSame = ['full', 'heavy', 'lite', undefined, null, 'unknown-model'].every((m) => (
    JSON.stringify(resolveParamsForModel(rawProf, m)) === JSON.stringify(resolveParams(rawProf))
  ));
  check('MediaPipe 档位与无 model 旧数据：resolveParamsForModel 与 resolveParams 完全一致', mpSame);

  // 优先级：profile 顶层显式 signals/actions > profile 的 rtmpose.thresholds > 内置 thresholds > DEFAULT_PARAMS
  const profTop = resolveParamsForModel({
    signals: { arm: { head: { maxDist: 0.66 } }, minScore: 0.51 },
    perception: { rtmpose: { thresholds: { signals: { minScore: 0.49 } } } },
  }, 'rtmpose-m');
  check('profile 顶层显式覆盖优先于内置与 rtmpose.thresholds，未写同级键保留模型默认',
    profTop.signals.arm.head.maxDist === 0.66
    && profTop.signals.minScore === 0.51
    && profTop.signals.arm.head.aboveShoulder === rtTh.signals.arm.head.aboveShoulder);

  const profRtOnly = resolveParamsForModel({
    perception: { rtmpose: { thresholds: { signals: { minScore: 0.49 } } } },
  }, 'rtmpose-m');
  check('profile 只写 rtmpose.thresholds 时覆盖内置 rtmpose 默认（不影响内置其它键）',
    profRtOnly.signals.minScore === 0.49
    && profRtOnly.signals.arm.maxReach === rtTh.signals.arm.maxReach);

  check('resolveParamsForModel 幂等（对已解析参数二次解析结果不变）',
    JSON.stringify(resolveParamsForModel(rtTh, 'rtmpose-m')) === JSON.stringify(rtTh));

  check('paramsHash 按模型解析生效参数：同 profile 下 rtmpose-m 与 full 指纹不同',
    paramsHash({}, 'rtmpose-m') !== paramsHash({}, 'full')
    && paramsHash({}, 'full') === paramsHash({})
    && paramsHash({}, 'rtmpose-m') !== paramsHash({}));
  check('paramsHash(已解析 RTMPose 参数, rtmpose-m) 与 paramsHash({}, rtmpose-m) 一致',
    paramsHash(rtTh, 'rtmpose-m') === paramsHash({}, 'rtmpose-m'));

  // validateParams 带 model 校验模型合并后的结果
  check('validateParams 在 rtmpose-m 与 full 下默认参数均合法',
    !!validateParams({}, 'rtmpose-m') && !!validateParams({}, 'full'));
  const badTh = [
    { signals: { arm: { maxReach: -1 } } },
    { signals: { arm: { maxReach: 0 } } },
    { signals: { arm: { raisedElevMax2d: 0 } } },
    { signals: { arm: { raisedElevMax2d: 200 } } },
    { signals: { arm: { azimuth: { fallback2d: 'yes' } } } },
    { signals: { arm: { drain: { wristHipMax: 9 } } } },
    { perception: { rtmpose: { thresholds: null } } },
  ];
  check('7 组非法阈值/结构覆盖全部被 validateParams 拒绝（含 model 合并路径）',
    badTh.every((o) => {
      try { validateParams(o, 'rtmpose-m'); return false; } catch { return true; }
    }));
}

console.log('[11] RTMPose 几何/物理门与离线 replay 一致性');
{
  // 标准躯干长 120 的骨架工具：肩 y=100、髋 y=220，双肩 x=55/145
  const mkKp = (vis = 0.8) => [
    [100, 60, vis],
    [55, 100, vis], [145, 100, vis],
    [45, 165, vis], [155, 165, vis],
    [40, 230, vis], [160, 230, vis],
    [70, 220, vis], [130, 220, vis],
    [70, 290, vis], [130, 290, vis],
    [70, 360, vis], [130, 360, vis],
  ];
  const mkPerson = (kp, bbox = [-120, 0, 300, 380]) => ({
    kp, kp_raw: [], kp_world: [], bbox, scale: 120,
    score: kp.reduce((s, p) => s + p[2], 0) / kp.length,
    track_id: 0, frame_w: 1920, frame_h: 1080,
  });
  const rtParams = resolveParamsForModel({}, 'rtmpose-m');
  const mpParams = resolveParamsForModel({}, 'full');

  // a) 串腕物理上限 maxReach：左腕放到左肩外 3 倍躯干长处
  {
    const k = mkKp();
    k[5] = [-305, -50, 0.85]; // 距左肩 (55,100) 约 382px ≈ 3.18×120
    const sRt = new SignalEngine(rtParams).update(mkPerson(k), 1000);
    const sMp = new SignalEngine(mpParams).update(mkPerson(k), 1000);
    check('maxReach：3 倍躯干长的串腕在 RTMPose 下判该侧腕不可用（reach/elev 为 NaN）',
      !Number.isFinite(sRt.armPose.reach_L) && !Number.isFinite(sRt.armPose.elev_L)
      && sRt.arm.raised_sel_L === false);
    check('maxReach：MediaPipe 默认不启用该上限（reach 有限、行为不变）',
      Number.isFinite(sMp.armPose.reach_L));
  }

  // b) 2D 举手抬臂角上限 raisedElevMax2d：侧平伸略高过肩（elev≈82°）
  {
    const k = mkKp();
    // 左腕在肩上方 20px、水平外移 120px → elev ≈ atan2(120,20)≈80.5°，腕高于肩 20/120≈0.17 > raisedMargin 0.15
    k[3] = [5, 92, 0.8]; k[5] = [-65, 80, 0.8];
    const sRt = new SignalEngine(rtParams).update(mkPerson(k), 1000);
    const sMp = new SignalEngine(mpParams).update(mkPerson(k), 1000);
    check('raisedElevMax2d：elev≈80° 的侧平伸略高过肩，RTMPose 不算举手而 MP 旧 2D 门算举手',
      sRt.arm.raised_L === false && sMp.arm.raised_L === true,
      `elevL=${sRt.armPose.elev_L?.toFixed(1)} rt=${sRt.arm.raised_L} mp=${sMp.arm.raised_L}`);

    const kUp = mkKp();
    kUp[3] = [35, 35, 0.8]; kUp[5] = [20, -20, 0.8]; // 真举起（elev≈16°）
    const sRtUp = new SignalEngine(rtParams).update(mkPerson(kUp), 1000);
    check('raisedElevMax2d：真举手（elev≈16°）在 RTMPose 下仍判 raised=true',
      sRtUp.arm.raised_L === true && sRtUp.arm.raised_sel_L === true);
  }

  // c) head.maxDist / aboveShoulder：颈下胸前操作手 vs 真摸脸
  {
    const kChest = mkKp();
    kChest[4] = [160, 140, 0.8]; kChest[6] = [116, 122, 0.8]; // rHead≈0.53、腕低于肩 0.18
    const sRt = new SignalEngine(rtParams).update(mkPerson(kChest), 1000);
    const sMp = new SignalEngine(mpParams).update(mkPerson(kChest), 1000);
    check('head 门收紧：颈下胸前手（rHead≈0.53、低于肩 0.18）RTMPose 拒、MP 旧门过',
      sRt.arm.head_near_R === false && sMp.arm.head_near_R === true,
      `rHeadR=${sRt.armPose.reach_head_R?.toFixed(2)}`);

    const kFace = mkKp();
    kFace[4] = [170, 85, 0.8]; kFace[6] = [118, 68, 0.8]; // 腕贴脸旁，rHead≈0.16
    const sRtF = new SignalEngine(rtParams).update(mkPerson(kFace), 1000);
    check('head 门收紧不误杀真摸脸（rHead≈0.16）',
      sRtF.arm.head_near_R === true);
  }

  // d) pointDir 2D 回退：无 world 时 RTMPose 默认放行水平伸直臂方向项，且动作层仍要求手势 pointing/gun
  {
    const k = mkKp();
    k[3] = [-15, 100, 0.8]; k[5] = [-105, 100, 0.8]; // 左臂水平伸出 reach≈1.33
    const runPoint = (params, hands) => {
      const se = new SignalEngine(params), ae = new ActionEngine(params);
      let s, a;
      for (let i = 0; i < 12; i++) {
        s = se.update(mkPerson(k, [-120, 0, 200, 380]), 1000 + i * 100);
        a = ae.update(s, 1000 + i * 100, hands);
      }
      return { s, a };
    };
    const pRt = runPoint(rtParams, { L: 'pointing', R: null });
    const pRtNoHand = runPoint(rtParams, null);
    const pMp = runPoint(mpParams, { L: 'pointing', R: null });
    check('pointDir 2D 回退：RTMPose 无 world 也能判方向，且配合 pointing 手势判出指向',
      pRt.s.armPose.point_dir_L === true && pRt.a.flags.pointing === true);
    check('pointDir 2D 回退：无 pointing/gun 手势时指向仍不成立（骨架不替代手势）',
      pRtNoHand.a.flags.pointing === false);
    check('pointDir 默认回退关闭（MediaPipe）：无 world 时 point_dir 与 pointing 均 false（行为不变）',
      pMp.s.armPose.point_dir_L === false && pMp.a.flags.pointing === false);
  }

  // e) 离线 replay 按 frames.meta.model 分派：同一批帧给 rtmpose-m 与 full 走不同阈值
  {
    const kSide = mkKp();
    kSide[3] = [5, 92, 0.8]; kSide[5] = [-65, 80, 0.8]; // elev≈80° 侧平伸，raisedElevMax2d 只在 RTMPose 生效
    const frames = [];
    for (let i = 0; i < 10; i++) {
      const t = 1000 + i * 100;
      frames.push({
        ts: t, video_time: i * 0.1,
        person_count: 1,
        persons: [{ track_id: 0, bbox: [-120, 0, 300, 380], kp: kSide, scale: 120, score: 0.8, kp_format: 'mediapipe33', frame_w: 1920, frame_h: 1080 }],
        hands: [],
      });
    }
    frames.meta = { model: 'rtmpose-m', export_mode: 'single' };
    const tlRt = replay(frames, {});
    frames.meta = { model: 'full', export_mode: 'single' };
    const tlMp = replay(frames, {});
    check('离线 replay 按 meta.model=rtmpose-m 应用 RTMPose 阈值（elev≈80° 不判举手信号）',
      tlRt.every((r) => !r.empty && r.sig.arm.raised_L === false));
    check('离线 replay 按 meta.model=full 应用 MediaPipe 原阈值（同一侧平伸输入 raised_L=true）',
      tlMp.every((r) => !r.empty && r.sig.arm.raised_L === true));
  }

  // f) drain 双腕相对髋线 y 门（wristHipMax）：真实 SignalEngine+ActionEngine 下开门放行、收紧判不出
  {
    // 半蹲：肩 y=130、髋 y=230（躯干长 scale≈100），膝 y=280 外展使膝角≈90°（落在 15~130 内，不吃前倾门），
    // 双腕 y=215 → (wristY − hipY)/scale = −0.15（介于 −0.1 与 −0.2 之间，便于测两侧边界）
    const kDrain = (() => {
      const k = mkKp(0.85);
      k[0] = [100, 90, 0.85];
      k[1] = [55, 130, 0.85]; k[2] = [145, 130, 0.85];
      k[7] = [70, 230, 0.85]; k[8] = [130, 230, 0.85];
      k[9] = [20, 280, 0.85]; k[10] = [180, 280, 0.85];
      k[11] = [70, 330, 0.85]; k[12] = [130, 330, 0.85];
      k[3] = [60, 175, 0.85]; k[5] = [88, 215, 0.85];
      k[4] = [140, 175, 0.85]; k[6] = [112, 215, 0.85];
      return k;
    })();
    const runDrain = (wristHipMax) => {
      const params = resolveParamsForModel({ signals: { arm: { drain: { wristHipMax } } } }, 'rtmpose-m');
      const se = new SignalEngine(params), ae = new ActionEngine(params);
      let s, a;
      for (let i = 0; i < 20; i++) {
        const p = mkPerson(kDrain, [0, 60, 200, 350]);
        s = se.update(p, 1000 + i * 100);
        a = ae.update(s, 1000 + i * 100, null);
      }
      return { s, a };
    };
    const loose = runDrain(-0.1);    // −0.15 ≤ −0.1 → 过
    const tight = runDrain(-0.2);    // −0.15 > −0.2 → 拒
    const off = runDrain(null);      // 关门 → 过
    check('drain.wristHipMax 端到端：双腕满足髋线 y 门时判出放油（drainRaw 与 flag 均 true）',
      loose.s.arm.drain_sample === true && loose.a.flags.drainSample === true,
      `low=${loose.s.arm.drain_low_L}/${loose.s.arm.drain_low_R} crouched=${loose.s.arm.drain_crouched} wHipOk=${loose.s.arm.drain_wrist_hip_ok} knee=${loose.s.angles.knee_L?.toFixed(1)}`);
    check('drain.wristHipMax 收紧到 −0.2 时同骨架被拦（drainRaw 与 flag 均 false，且 drain_wrist_hip_ok=false）',
      tight.s.arm.drain_wrist_hip_ok === false && tight.s.arm.drain_sample === false
      && tight.a.flags.drainSample === false);
    check('drain.wristHipMax 显式 null 关闭门后恢复判出（profile 关闭开关有效）',
      off.s.arm.drain_sample === true && off.a.flags.drainSample === true);
  }
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

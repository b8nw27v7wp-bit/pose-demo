// pose-rtmpose.js — RTMPose 感知后端（RTMDet-nano 人框 + RTMPose SimCC 关键点）
//
// 职责与 pose.js 相同：只把模型输出映射成统一 person 契约所需的中间结构，不做任何动作判定。
// 与 MediaPipe 路径的差异：
//   1. 两阶段 Top-down：先用 RTMDet-nano（320×320，端到端内置 NMS）框出人，
//      再把每个人框按 padding=1.25 + 固定宽高比裁成 192×256 喂给 RTMPose；
//   2. 纯 2D：没有 MediaPipe 的米制 worldLandmarks，返回空 worldLandmarks ——
//      signals.js 在 kp_world 不足 33 点时会自动逐信号退回 2D 判据；
//   3. 点表是 COCO-17（不是 MediaPipe 33 点）：输出时把 17 点放进对应的 MP 下标槽位，
//      其余槽位留 null。drawSkeleton / headPointsFromRaw 已能处理空槽（缺内外眼角 → kp_head=null，
//      下游退回鼻尖）；toPersons 与 visibleBBox 对 null 槽做了空值保护。
//
// 预处理口径全部来自官方 MMDeploy zip 里的 pipeline.json（实测核对过，不是凭经验）：
//   - RTMDet-nano（rtmdet_nano_person.onnx，官方 rtmpose-cpu.zip 里 rtmdet-nano/）：
//     letterbox 到 320×320 左上角对齐填充 114，BGR 顺序，再按 BGR 均值/方差归一化
//     （mean=[103.53,116.28,123.675]、std=[57.375,57.12,58.395]，to_rgb: false），
//     输出 dets=[1,100,5]（x1,y1,x2,y2,score，已做 NMS）与 labels=[1,100]（int64，person=0）；
//     （旧版用的 YOLOX-tiny-HumanArt 416×416 在 Python ORT 上单帧 240ms、浏览器 WASM ~600ms，
//      RTMDet-nano 是 13ms / ~120ms，已替换掉；两模型输出解码格式完全一样）
//   - RTMPose：center/scale 取框中心与宽高×1.25，再按 192:256 调宽高比，RGB 通道、
//     mean=[123.675,116.28,103.53]、std=[58.395,57.12,57.375]（to_rgb: true）；
//     越界像素在 OpenCV warpAffine 默认是 0（黑边），canvas clearRect 后透明像素 RGB 也是 (0,0,0)，一致；
//   - SimCC：模型输出即 0~1 分值（实测非 softmax logits，千万别再套 softmax——softmax 后只剩 ~0.004），
//     坐标 = argmax / Wx * scale_w + (cx - scale_w/2)，score = min(max_x, max_y)（官方 SimCCLabel 口径）。


import { isRtmposeModel } from './params.js';

export { isRtmposeModel };

export const RTMDET_MEAN_BGR = [103.53, 116.28, 123.675];
export const RTMDET_STD_BGR = [57.375, 57.12, 58.395];

// RTMDet-nano 人检预处理（官方 rtmpose-cpu.zip 的 rtmdet-nano pipeline.json）：
// 左上角对齐 letterbox 到 320×320、pad 114、BGR 顺序 + 归一化。
const RTMDET_DET = {
  detFile: 'rtmdet_nano_person.onnx',
  detInputW: 320, detInputH: 320,
  detNorm: { mean: RTMDET_MEAN_BGR, std: RTMDET_STD_BGR },
};

/** 模型预设：key 同时是 index.html #modelSel 的 option value 与导出 meta 的 model 字段 */
export const RTMPOSE_PRESETS = {
  'rtmpose-m': {
    poseFile: 'rtmpose_m_body7.onnx',
    inputW: 192, inputH: 256,
    ...RTMDET_DET,
  },
  'rtmpose-s': {
    poseFile: 'rtmpose_s_body7.onnx',
    inputW: 192, inputH: 256,
    ...RTMDET_DET,
  },
};

export const RTMPOSE_MODEL_NAMES = Object.keys(RTMPOSE_PRESETS);
export const DEFAULT_RTMPOSE_MODEL = 'rtmpose-m';

/** 与 params.js 的 perception.rtmpose 默认值保持一致（不加载 profile 时的兜底） */
export const RTMPOSE_DEFAULTS = {
  // RTMDet 人框置信门（rtmlib 官方后处理 score_thr=0.3；模型已内置 NMS）
  detScoreThr: 0.3,
  // 单人道每帧最多对几个候选人框跑姿态（检测结果先跑前 K 个，主目标仍交 pickSingleTarget 按面积挑）
  maxCandidates: 3,
  // 人框检测最小间隔（ms）。间隔期内跳过人检、直接复用上一帧平滑后的 prevBoxes；
  // 0 = 每帧都检，250 = 最多 4Hz 检人（浏览器实测 4 线程下 RTMDet 人检 68ms、RTMPose-m 215ms/帧，
  // 每帧都检 3 FPS 左右，隔帧检人时平均 ~250ms/帧、4 FPS）。判定用的是**媒体时间 tsMs**
  // （detReplay 下为 video.currentTime*1000），绝不能用 performance.now()，否则同一段素材
  // 两次确定性回放抽到的检测帧不同、sha256 不一致。
  detIntervalMs: 250,
  // 官方 TopDownGetBboxCenterScale 的 padding：外扩防手腕/抬手超出 crop 被截断
  bboxPadding: 1.25,
  // 相邻帧 IoU≥0.25 匹配后对人框中心与宽高做 EMA（1=不平滑），压 Top-down 的框抖动传导
  bboxSmoothAlpha: 0.5,
  // SimCC score 映射到 visibility 的线性校准：vis = clamp01(score * scale + offset)。
  // 与 params.js 的 perception.rtmpose 同步：SimCC 肩/髋中位仅 0.48~0.60，恒等映射会让
  // 下游 MediaPipe visibility 门（0.3/0.4）把大量真人帧误判低置信冻结；(1.6, -0.1) 后肩髋进 0.45~0.9。
  scoreScale: 1.6,
  scoreOffset: -0.1,
  // RTMPose 档位专用的 personGate 门限（MediaPipe 档位仍用 perception.personGate 原默认值）。
  // 注意这两个门限作用在**校准后**的 score / anchor_vis 上（上面 scoreScale/scoreOffset 已生效）。
  // profile 显式写 personGate.minScore/minAnchorVis 时以 profile 为准。
  gateMinScore: 0.42,
  gateMinAnchorVis: 0.25,
};

/**
 * 按当前档位解析 personGate：MediaPipe 档位原样返回；RTMPose 档位在 profile 未显式
 * 覆盖 personGate.minScore / minAnchorVis 时用 perception.rtmpose 的 gateMinScore / gateMinAnchorVis。
 */
export function resolvePersonGateForModel(resolvedParams, rawProfileParams, model) {
  const pg = resolvedParams?.perception?.personGate || {};
  if (!isRtmposeModel(model)) return { ...pg };
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const rawPg = rawProfileParams?.perception?.personGate || {};
  const rt = resolvedParams?.perception?.rtmpose || {};
  const minScore = isNum(rawPg.minScore)
    ? pg.minScore : (isNum(rt.gateMinScore) ? rt.gateMinScore : RTMPOSE_DEFAULTS.gateMinScore);
  const minAnchorVis = isNum(rawPg.minAnchorVis)
    ? pg.minAnchorVis : (isNum(rt.gateMinAnchorVis) ? rt.gateMinAnchorVis : RTMPOSE_DEFAULTS.gateMinAnchorVis);
  return { ...pg, minScore, minAnchorVis };
}

const POSE_MEAN = [123.675, 116.28, 103.53];
const POSE_STD = [58.395, 57.12, 57.375];

// COCO-17 下标 → MediaPipe 33 点下标（左右均为人体自身解剖学左右，两套定义一致）
export const COCO_TO_MP = [
  0,   // 0 nose → 0
  2, 5, // 1 left_eye → 2, 2 right_eye → 5
  7, 8, // 3 left_ear → 7, 4 right_ear → 8
  11, 12, // 5/6 shoulder → 11/12
  13, 14, // 7/8 elbow → 13/14
  15, 16, // 9/10 wrist → 15/16
  23, 24, // 11/12 hip → 23/24
  25, 26, // 13/14 knee → 25/26
  27, 28, // 15/16 ankle → 27/28
];

// —— 纯函数（无 DOM / ORT 依赖，Node 可直接单测） -----------------------------

/**
 * YOLOX letterbox 几何：保持比例缩放进 (sizeW, sizeH)，左上角对齐，右下补 114。
 * nw/nh 用 floor 与官方 Python `int(h * ratio)` 对齐。
 * 函数名沿用 YOLOX（rtmpose-test.mjs 直接导入）；RTMDet-nano 的预处理几何与 YOLOX 同构。
 */
export function yoloxLetterbox(sw, sh, sizeW = 416, sizeH = sizeW) {
  if (!(sw > 0 && sh > 0)) throw new Error(`无效的原图尺寸：${sw}×${sh}`);
  const ratio = Math.min(sizeH / sh, sizeW / sw);
  const nw = Math.max(1, Math.min(sizeW, Math.floor(sw * ratio)));
  const nh = Math.max(1, Math.min(sizeH, Math.floor(sh * ratio)));
  return { ratio, nw, nh };
}

/**
 * 解析 MMDeploy 端到端人检测器输出 dets [N,5]（xyxy+score，坐标在 letterbox 输入图里）与 labels [N]。
 * RTMDet-nano 与 YOLOX 格式一致（dets 最后一维 5，内置 NMS；无检出时会有全 0 占位行），按 score 过滤掉。
 * 函数名沿用 YOLOX 解码几何（rtmpose-test.mjs 直接导入），实现只依赖上述输出格式。
 * 返回按 score 降序的 { box:[x1,y1,x2,y2], score }（像素，已映射回 (frameW, frameH) 并裁剪到画面内）。
 */
export function decodeYoloxDets(dets, labels, ratio, {
  scoreThr = 0.3, maxDet = 30, frameW = 0, frameH = 0,
} = {}) {
  if (!dets || !(dets.length >= 5)) return [];
  if (!(ratio > 0)) throw new Error(`无效的 letterbox ratio：${ratio}`);
  const n = Math.floor(dets.length / 5);
  // 阈值先转 float32：否则 0.3 在 Float32Array 里是 0.3000000119，会比 JS 的 0.3 略大，边界框误过门
  const thr = Math.fround(scoreThr);
  const out = [];
  for (let i = 0; i < n; i++) {
    const o = i * 5;
    const sc = Number(dets[o + 4]);
    const lb = labels && labels.length > i ? Number(labels[i]) : 0;
    if (!(sc > thr)) continue;
    if (lb !== 0) continue; // 人检测器单类 person=0（RTMDet-nano / HumanArt 均如此）
    const x1 = dets[o] / ratio;
    const y1 = dets[o + 1] / ratio;
    const x2 = dets[o + 2] / ratio;
    const y2 = dets[o + 3] / ratio;
    if (![x1, y1, x2, y2].every(Number.isFinite)) continue;
    if (x2 - x1 < 2 || y2 - y1 < 2) continue;
    const bx1 = frameW > 0 ? Math.max(0, Math.min(frameW, x1)) : x1;
    const by1 = frameH > 0 ? Math.max(0, Math.min(frameH, y1)) : y1;
    const bx2 = frameW > 0 ? Math.max(0, Math.min(frameW, x2)) : x2;
    const by2 = frameH > 0 ? Math.max(0, Math.min(frameH, y2)) : y2;
    if (bx2 - bx1 < 2 || by2 - by1 < 2) continue;
    out.push({ box: [bx1, by1, bx2, by2], score: sc });
  }
  out.sort((a, b) => b.score - a.score); // V8 sort 稳定，同分顺序确定
  return Number.isFinite(maxDet) ? out.slice(0, Math.max(0, Math.floor(maxDet))) : out;
}

/**
 * Top-down 裁剪几何（对齐 rtmlib top_down_affine：padding 后把宽高比补成 inputW:inputH，不拉伸）。
 * 返回 affine = [a,b,c,d,e,f] 可直接传给 canvas ctx.setTransform(...affine)，
 * 把原图像素 (x,y) 映射到输入图坐标：x_in = s*x + e, y_in = s*y + f。
 */
export function topDownCrop(bbox, inputW, inputH, padding = 1.25) {
  if (!Array.isArray(bbox) || bbox.length < 4) return null;
  const x1 = bbox[0], y1 = bbox[1], x2 = bbox[2], y2 = bbox[3];
  let sw = (x2 - x1) * padding;
  let sh = (y2 - y1) * padding;
  if (![sw, sh].every(Number.isFinite) || sw <= 1 || sh <= 1) return null;
  const cx = (x1 + x2) * 0.5;
  const cy = (y1 + y2) * 0.5;
  const aspect = inputW / inputH;
  if (sw > sh * aspect) sh = sw / aspect;
  else sw = sh * aspect;
  const s = inputW / sw; // 等比缩放：inputW/sw === inputH/sh
  return {
    cx, cy, sw, sh, s,
    affine: [s, 0, 0, s, inputW * 0.5 - cx * s, inputH * 0.5 - cy * s],
  };
}

/**
 * SimCC 解码（官方 SimCCLabel / rtmlib 口径，无 softmax、无 DARK 亚像素细化——pipeline.json use_dark=false）。
 * @param {Float32Array} simccX [1,K,Wx] 或 [K,Wx]
 * @param {number[]} dimsX
 * @param {Float32Array} simccY [1,K,Wy] 或 [K,Wy]
 * @param {number[]} dimsY
 * @param {object} crop topDownCrop 返回值
 * @returns {Array<[number, number, number]>} 原图像素坐标 + 校准后的 visibility
 */
export function decodeSimcc(simccX, dimsX, simccY, dimsY, crop, inputW, inputH, {
  scoreScale = 1.0, scoreOffset = 0.0,
} = {}) {
  if (!crop) throw new Error('decodeSimcc 缺少 crop 几何');
  if (!Array.isArray(dimsX) || !Array.isArray(dimsY) || dimsX.length < 2 || dimsY.length < 2) {
    throw new Error(`SimCC 输出维度异常：${JSON.stringify(dimsX)} / ${JSON.stringify(dimsY)}`);
  }
  const K = dimsX[dimsX.length - 2];
  const Wx = dimsX[dimsX.length - 1];
  const Ky = dimsY[dimsY.length - 2];
  const Wy = dimsY[dimsY.length - 1];
  if (!(K >= 17 && K === Ky && Wx > 1 && Wy > 1)) {
    throw new Error(`SimCC 形状不匹配（要求 K>=17 且两轴 K 相同）：${dimsX} vs ${dimsY}`);
  }
  // 官方公式：px = (argmax / split_ratio) / inputW * scale_w + (cx - scale_w/2)
  // 其中 split_ratio = Wx / inputW → 化简为 argmax / Wx * scale_w
  const sx = crop.sw / Wx;
  const sy = crop.sh / Wy;
  const ox = crop.cx - crop.sw * 0.5;
  const oy = crop.cy - crop.sh * 0.5;
  const out = new Array(K);
  for (let k = 0; k < K; k++) {
    const bx = k * Wx;
    const by = k * Wy;
    let maxI = 0;
    let maxX = simccX[bx];
    let maxJ = 0;
    let maxY = simccY[by];
    for (let i = 1; i < Wx; i++) {
      const v = simccX[bx + i];
      if (v > maxX) { maxX = v; maxI = i; } // 严格 > 与 np.argmax 取首个最大值一致
    }
    for (let j = 1; j < Wy; j++) {
      const v = simccY[by + j];
      if (v > maxY) { maxY = v; maxJ = j; }
    }
    const rawScore = Math.min(maxX, maxY);
    const score = !Number.isFinite(rawScore) || rawScore <= 0
      ? 0
      : Math.max(0, Math.min(1, rawScore * scoreScale + scoreOffset));
    out[k] = [maxI * sx + ox, maxJ * sy + oy, score];
  }
  return out;
}

/**
 * COCO-17（像素）→ 33 槽位归一化 {x, y, visibility}，非 COCO 槽位为 null。
 * null 槽让 headPointsFromRaw 自然返回 null（缺内外眼角，不做假眼角凑数），
 * drawSkeleton 自动跳过 null 点/连线。
 */
export function coco17ToMp33(kpt17, w, h) {
  const raw = new Array(33).fill(null);
  if (!Array.isArray(kpt17) || !(w > 0 && h > 0)) return raw;
  for (let ci = 0; ci < 17; ci++) {
    const p = kpt17[ci];
    if (!p) continue;
    raw[COCO_TO_MP[ci]] = { x: p[0] / w, y: p[1] / h, visibility: p[2] };
  }
  return raw;
}

/**
 * 人检间隔复用判定（纯函数，便于 Node 单测）：给定时点是否跳过人检、复用上一帧框。
 * 只按传入的 tsMs（媒体时间）判断，不看墙钟；tsMs 缺省/0、上一帧没人、区域几何变了都返回 false（重检）。
 */
export function shouldReuseDetBoxes({
  detIntervalMs, tsMs, lastDetTs, lastDetGeo, geoKey, hasPrevBoxes, multi,
}) {
  const intervalMs = Number(detIntervalMs) || 0;
  return !multi && intervalMs > 0
    && Number.isFinite(tsMs) && tsMs > 0 && lastDetTs > 0
    // 媒体时间倒退（回放 seek 回退 / 循环重播）不能复用跳转前的旧框
    && tsMs >= lastDetTs
    && tsMs - lastDetTs < intervalMs
    && !!hasPrevBoxes && lastDetGeo === geoKey;
}

/**
 * 人检间隔复用用的媒体时钟（ms）：优先媒体元素的 currentTime*1000。
 * 实时播放时信号层 ts 用墙钟（performance.now()），若直接拿墙钟作人检复用时钟，
 * 用户拖进度条回退后墙钟仍单调递增，会继续复用跳转前的旧人框。
 */
export function mediaClockMs(source, fallbackMs) {
  const t = Number(source?.currentTime);
  if (Number.isFinite(t) && t >= 0) return Math.round(t * 1000);
  return Number.isFinite(fallbackMs) ? fallbackMs : undefined;
}

export function boxIou(a, b) {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  if (x2 <= x1 || y2 <= y1) return 0;
  const inter = (x2 - x1) * (y2 - y1);
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const uni = areaA + areaB - inter;
  return uni > 0 ? inter / uni : 0;
}

/**
 * 相邻帧人框 EMA 平滑（一对一贪心匹配：按 next 顺序优先与未使用且 IoU≥0.25 的 prev 配对）。
 * 分数保留本帧值，只对框坐标平滑；alpha=1 时返回原框拷贝（不平滑）。
 */
export function smoothBoxes(prevBoxes, nextBoxes, alpha = 1) {
  const a = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
  const prev = Array.isArray(prevBoxes) ? prevBoxes : [];
  const used = new Set();
  return (nextBoxes || []).map((b) => {
    if (a >= 1 || !prev.length) return { box: [...b.box], score: b.score };
    let bestIdx = -1;
    let bestIou = 0.25;
    for (let i = 0; i < prev.length; i++) {
      if (used.has(i)) continue;
      const ov = boxIou(prev[i].box, b.box);
      if (ov >= bestIou) { bestIou = ov; bestIdx = i; }
    }
    if (bestIdx < 0) return { box: [...b.box], score: b.score };
    used.add(bestIdx);
    const pb = prev[bestIdx].box;
    return {
      box: [
        a * b.box[0] + (1 - a) * pb[0],
        a * b.box[1] + (1 - a) * pb[1],
        a * b.box[2] + (1 - a) * pb[2],
        a * b.box[3] + (1 - a) * pb[3],
      ],
      score: b.score,
    };
  });
}

// —— 浏览器推理实现（仅在 createRtmposeEstimator 被调用时触碰 DOM / ORT） ---------

let ortLib = null;
let ortPromise = null;

async function loadSharedOrt() {
  if (ortLib) return ortLib;
  if (!ortPromise) {
    ortPromise = import('../vendor/ort/ort.wasm.bundle.min.mjs')
      .then((lib) => {
        // 与 objects-onnx.js 保持同一份全局配置：两边共享同一个 ORT 模块实例，
        // 不要在这里另改 proxy 或 numThreads，否则会把正在跑的 PPE ONNX 会话顶坏。
        lib.env.wasm.wasmPaths = asset('../vendor/ort/');
        const isolated = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
        lib.env.wasm.numThreads = isolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
        lib.env.wasm.proxy = true;
        ortLib = lib;
        return lib;
      })
      .catch((e) => { ortPromise = null; throw e; });
  }
  return ortPromise;
}

const asset = (p) => new URL(p, import.meta.url).href;

/** RTMPose 归一化：RGB 顺序 (v - mean) / std（pipeline.json to_rgb: true）。
 * 越界区域 canvas clearRect 后是 (0,0,0,0)，RGB=0 恰好等于 OpenCV warpAffine 默认 borderValue=0。
 * proxy 模式会 detach 输入 buffer，故每次新建 Float32Array。
 */
function rgbaToPoseChw(data, w, h) {
  const plane = w * h;
  const chw = new Float32Array(3 * plane);
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    chw[i] = (data[p] - POSE_MEAN[0]) / POSE_STD[0];
    chw[plane + i] = (data[p + 1] - POSE_MEAN[1]) / POSE_STD[1];
    chw[plane * 2 + i] = (data[p + 2] - POSE_MEAN[2]) / POSE_STD[2];
  }
  return chw;
}

/**
 * 人检测器预处理（RTMDet-nano，BGR 通道顺序）：RGBA → CHW float32。
 * mean/std 非空时按 (v - mean) / std 归一化（mean/std 按 BGR 顺序给）；不传则保留 0–255 原值。
 * 越界 pad 区（画布先填 rgb(114,114,114)）同样经过归一化，与官方 pipeline.json 先 Pad 再 Normalize 一致。
 */
export function rgbaToDetChw(data, w, h, { mean = null, std = null } = {}) {
  const plane = w * h;
  const chw = new Float32Array(3 * plane);
  const norm = Array.isArray(mean) && Array.isArray(std);
  for (let i = 0, p = 0; i < plane; i++, p += 4) {
    const b = data[p + 2];
    const g = data[p + 1];
    const r = data[p];
    chw[i] = norm ? (b - mean[0]) / std[0] : b;
    chw[plane + i] = norm ? (g - mean[1]) / std[1] : g;
    chw[plane * 2 + i] = norm ? (r - mean[2]) / std[2] : r;
  }
  return chw;
}

// 推理途中实例被关闭（切模型/关多人/换输入）：这是正常取消，不是推理失败。
// 带 superseded 标记，app.js 主循环据此安静丢弃本帧、不打断 rAF 主循环。
function closedDuringInferError() {
  const e = new Error('RTMPose estimator 在推理期间被关闭');
  e.superseded = true;
  e.code = 'estimator_superseded';
  return e;
}

export class RtmposeEstimator {
  constructor({ preset, model, cfg, detSession, poseSession, lib }) {
    this.kind = 'rtmpose';
    this.model = model;
    this.preset = preset;
    this.cfg = { ...RTMPOSE_DEFAULTS, ...(cfg || {}) };
    this.detSession = detSession;
    this.poseSession = poseSession;
    this.lib = lib;
    this.detInputName = detSession.inputNames[0];
    this.poseInputName = poseSession.inputNames[0];
    this.detOutNames = detSession.outputNames.slice();
    this.poseOutNames = poseSession.outputNames.slice();
    this.closed = false;
    this.prevBoxes = [];
    // 人检间隔复用状态：lastDetTs 用调用方传入的**媒体时间**（不是墙钟）
    this.lastDetTs = 0;
    this.lastDetGeo = '';
    this.runMsDet = 0;
    this.runMsPose = 0;
    // 人框复用缓存的代次：resetState() 递增；在途检测回来时代次变了就不再写回旧缓存
    this.cacheGen = 0;
    // 在途 session.run 计数：close() 先置 closed 阻止新 run，等 activeRuns 归零后再真正 release
    this.activeRuns = 0;
    this.releaseDone = false;

    const w = preset.inputW;
    const h = preset.inputH;
    this.poseCanvas = document.createElement('canvas');
    this.poseCanvas.width = w;
    this.poseCanvas.height = h;
    this.poseCtx = this.poseCanvas.getContext('2d', { willReadFrequently: true });

    this.detCanvas = document.createElement('canvas');
    this.detCanvas.width = preset.detInputW;
    this.detCanvas.height = preset.detInputH;
    this.detCtx = this.detCanvas.getContext('2d', { willReadFrequently: true });
  }

  static async create(opts = {}) {
    const model = opts.model || DEFAULT_RTMPOSE_MODEL;
    const preset = RTMPOSE_PRESETS[model];
    if (!preset) throw new Error(`未知 RTMPose 档位：${model}`);
    const lib = await loadSharedOrt();
    const sessOpts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };

    let detSession = null;
    let poseSession = null;
    try {
      detSession = await lib.InferenceSession.create(asset(`../models/${preset.detFile}`), sessOpts);
      poseSession = await lib.InferenceSession.create(asset(`../models/${preset.poseFile}`), sessOpts);

      const est = new RtmposeEstimator({
        preset, model, cfg: opts.cfg, detSession, poseSession, lib,
      });

      // 自检：zeros 跑一遍。模型算子不支持/张量名不对时 create 能成功、run 才抛，
      // 不先跑一次会得到「显示就绪、每帧报推理错误」的假就绪（与 PPE ONNX 同一个坑）。
      const dw = preset.detInputW;
      const dh = preset.detInputH;
      const dOut = await detSession.run({
        [detSession.inputNames[0]]: new lib.Tensor('float32', new Float32Array(3 * dw * dh), [1, 3, dh, dw]),
      });
      const dets = dOut.dets || dOut[est.detOutNames[0]];
      if (!dets || Array.from(dets.dims).slice(-1)[0] !== 5) {
        throw new Error(`人检测器 dets 输出不是 N×5：dims=${JSON.stringify(dets?.dims)}`);
      }

      const pw = preset.inputW;
      const ph = preset.inputH;
      const pOut = await poseSession.run({
        [poseSession.inputNames[0]]: new lib.Tensor('float32', new Float32Array(3 * pw * ph), [1, 3, ph, pw]),
      });
      const sx = pOut.simcc_x || pOut[est.poseOutNames[0]];
      const sy = pOut.simcc_y || pOut[est.poseOutNames[1]];
      const dimsX = Array.from(sx?.dims || []);
      const dimsY = Array.from(sy?.dims || []);
      const K = dimsX[dimsX.length - 2];
      const Ky = dimsY[dimsY.length - 2];
      // preset 锁的是 body7 COCO-17，校验 K===17 防止误放错模型文件（如 Halpe26/Wholebody）
      if (K !== 17 || Ky !== 17) {
        throw new Error(`RTMPose preset 期望 17 个 COCO 关键点，实际 ${dimsX} / ${dimsY}（模型文件与档位不匹配？）`);
      }
      return est;
    } catch (e) {
      try { detSession?.release?.(); } catch { /* ignore */ }
      try { poseSession?.release?.(); } catch { /* ignore */ }
      throw new Error(
        `RTMPose 初始化失败（${model}）：${e?.message || e}。`
        + `先确认已运行 npm run fetch:assets（需要 ${preset.detFile} 与 ${preset.poseFile}）。`,
      );
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.resetState();
    // 不能在在途 session.run 期间立即 release：ORT 会抛不带 superseded 的会话错误（触发主循环 stopLoop），
    // 或造成释放与推理竞争。这里先标记 closed 并作废缓存，等 activeRuns 归零后再释放 session。
    if (this.activeRuns === 0) this.releaseSessions();
  }

  releaseSessions() {
    if (this.releaseDone) return;
    this.releaseDone = true;
    try { this.detSession?.release?.(); } catch { /* ignore */ }
    try { this.poseSession?.release?.(); } catch { /* ignore */ }
    this.detSession = null;
    this.poseSession = null;
  }

  /** 统一包一层 session.run：closed 期间的一切失败都转成 superseded，最后按引用计数延迟释放。 */
  async runSession(session, feeds) {
    if (this.closed || !session) throw closedDuringInferError();
    this.activeRuns++;
    try {
      return await session.run(feeds);
    } catch (e) {
      if (this.closed) throw closedDuringInferError();
      throw e;
    } finally {
      this.activeRuns--;
      if (this.closed && this.activeRuns === 0) this.releaseSessions();
    }
  }

  /** 清空跨帧缓存（换输入/重置运行时）；在途推理回来时据此放弃写回旧框。 */
  resetState() {
    this.cacheGen++;
    this.prevBoxes = [];
    this.lastDetTs = 0;
    this.lastDetGeo = '';
  }

  /**
   * 对源图区域 (sx,sy,sw,sh) 做人框检测 + 逐框姿态推理。
   * 返回的 landmarks 里坐标按**整帧 (frameW, frameH)** 归一化，供 toPersons 直接使用。
   * tsMs：媒体时间戳（ms），只用于 detIntervalMs 的人检间隔复用；缺省/0 时每帧都检。
   */
  async detectRegion(source, sx, sy, sw, sh, {
    frameW, frameH, numPoses = 1, multi = false, cfg = {}, tsMs,
  } = {}) {
    if (this.closed) throw closedDuringInferError();
    if (!this.detSession || !this.poseSession) {
      throw new Error('RTMPose estimator 未就绪或已关闭');
    }
    const cacheGen = this.cacheGen;
    const c = { ...this.cfg, ...cfg };
    const pw = this.preset.inputW;
    const ph = this.preset.inputH;
    const dw = this.preset.detInputW;
    const dh = this.preset.detInputH;
    const fw = frameW || (sx + sw);
    const fh = frameH || (sy + sh);

    // 候选框上限：多人按 numPoses，单人按 maxCandidates（主目标仍交 app.js 的 pickSingleTarget 按面积挑）
    const limit = multi
      ? Math.max(1, Math.min(8, numPoses | 0))
      : Math.max(1, Math.min(8, Number(c.maxCandidates) || 3));

    // —— 0. 人检间隔复用（单人道）：距上次检测不足 detIntervalMs 时跳过人检，
    //    直接复用上一帧平滑后的 prevBoxes（bboxPadding=1.25 已留动作余量）。
    //    判定用 tsMs（媒体时间）——绝不能用 performance.now()，否则确定性回放两次
    //    抽到的检测帧不同、sha256 对不上。上一帧 0 人时 prevBoxes 为空，下面自动重检。
    //    几何键不同（换源/平铺分块）也不复用，避免把别的区域的框套到当前区域。
    const geoKey = `${fw}x${fh}@${sx},${sy},${sw},${sh}`;
    const intervalMs = Number(c.detIntervalMs) || 0;
    const canReuse = shouldReuseDetBoxes({
      detIntervalMs: intervalMs, tsMs, lastDetTs: this.lastDetTs,
      lastDetGeo: this.lastDetGeo, geoKey, hasPrevBoxes: this.prevBoxes.length > 0, multi,
    });

    let boxes;
    if (canReuse) {
      boxes = this.prevBoxes.slice(0, limit).map((b) => ({ box: [...b.box], score: b.score }));
    } else {
      // —— 1. 人框检测（RTMDet-nano，内置 NMS）——
      const letter = yoloxLetterbox(sw, sh, dw, dh);
      this.detCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.detCtx.fillStyle = 'rgb(114,114,114)';
      this.detCtx.fillRect(0, 0, dw, dh);
      this.detCtx.drawImage(source, sx, sy, sw, sh, 0, 0, letter.nw, letter.nh);
      const dImg = this.detCtx.getImageData(0, 0, dw, dh).data;
      const dChw = rgbaToDetChw(dImg, dw, dh, this.preset.detNorm || {});

      const tD0 = performance.now();
      const dRes = await this.runSession(this.detSession, {
        [this.detInputName]: new this.lib.Tensor('float32', dChw, [1, 3, dh, dw]),
      });
      const dtD = performance.now() - tD0;
      this.runMsDet = this.runMsDet ? this.runMsDet * 0.8 + dtD * 0.2 : dtD;
      if (this.closed) throw closedDuringInferError();

      const dets = dRes.dets || dRes[this.detOutNames[0]];
      const labels = dRes.labels || dRes[this.detOutNames[1]] || null;
      const found = decodeYoloxDets(dets.data, labels ? labels.data : null, letter.ratio, {
        scoreThr: c.detScoreThr,
        maxDet: Math.max(20, c.maxCandidates * 4),
        frameW: sw, frameH: sh,
      }).map((d) => ({
        box: [d.box[0] + sx, d.box[1] + sy, d.box[2] + sx, d.box[3] + sy],
        score: d.score,
      }));

      // 单人：给前 maxCandidates 个候选框跑姿态（若只跑检测分最高的 1 个框，近处路人分高时会顶掉真正的目标工人）。
      // 多人：候选数按 numPoses 截断，跨帧平滑交给 tracker.js，这里不平滑框。
      const topRaw = found.slice(0, limit);
      boxes = multi
        ? topRaw.map((b) => ({ box: [...b.box], score: b.score }))
        : smoothBoxes(this.prevBoxes, topRaw, c.bboxSmoothAlpha);
      // 检测在途期间 resetState()（换输入/重播）或 close()：缓存已作废，不再写回旧代次的框
      if (this.cacheGen === cacheGen) {
        this.prevBoxes = multi ? [] : boxes.slice();
        this.lastDetTs = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : 0;
        this.lastDetGeo = geoKey;
      }
    }

    // —— 2. 逐框 RTMPose 推理 ——
    const landmarks = [];
    for (const item of boxes) {
      if (this.closed) throw closedDuringInferError();
      const crop = topDownCrop(item.box, pw, ph, c.bboxPadding);
      if (!crop) continue;
      this.poseCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.poseCtx.clearRect(0, 0, pw, ph);
      this.poseCtx.save();
      this.poseCtx.setTransform(...crop.affine);
      // 源矩形与目标矩形写同一坐标 (sx,sy,sw,sh)：变换矩阵直接作用于全帧像素坐标，
      // 不需要对平铺偏移再做手工换算。
      this.poseCtx.drawImage(source, sx, sy, sw, sh, sx, sy, sw, sh);
      this.poseCtx.restore();
      const pImg = this.poseCtx.getImageData(0, 0, pw, ph).data;
      const pChw = rgbaToPoseChw(pImg, pw, ph);

      const tP0 = performance.now();
      const pRes = await this.runSession(this.poseSession, {
        [this.poseInputName]: new this.lib.Tensor('float32', pChw, [1, 3, ph, pw]),
      });
      const dtP = performance.now() - tP0;
      this.runMsPose = this.runMsPose ? this.runMsPose * 0.8 + dtP * 0.2 : dtP;
      if (this.closed) throw closedDuringInferError();

      const simccX = pRes.simcc_x || pRes[this.poseOutNames[0]];
      const simccY = pRes.simcc_y || pRes[this.poseOutNames[1]];
      const kpt17 = decodeSimcc(
        simccX.data, Array.from(simccX.dims),
        simccY.data, Array.from(simccY.dims),
        crop, pw, ph, { scoreScale: c.scoreScale, scoreOffset: c.scoreOffset },
      );
      landmarks.push(coco17ToMp33(kpt17, fw, fh));
    }

    return {
      landmarks,
      worldLandmarks: landmarks.map(() => []),
    };
  }

  info() {
    return {
      kind: 'rtmpose',
      model: this.model,
      detMs: Math.round(this.runMsDet * 10) / 10,
      poseMs: Math.round(this.runMsPose * 10) / 10,
    };
  }
}

export async function createRtmposeEstimator(opts = {}) {
  return RtmposeEstimator.create(opts);
}

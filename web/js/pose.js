// pose.js — L1 感知适配层
// 职责：把 MediaPipe PoseLandmarker 的输出映射成统一数据契约（见 docs/frame-schema.md）。
// 本文件不含任何语义判定，只输出坐标、置信度、尺度锚点。

import { FilesetResolver, PoseLandmarker } from '../vendor/vision_bundle.mjs';
import { KPT, MP_INDEX, POSE_CONNECTIONS } from './kpt.js';
import { headPointsFromRaw } from './geometry.js';
import { PERSON_DEFAULTS, visibleBBox, personScale } from './person-scale.js';
import { tileRects, mergeTiledPoses } from './tiles.js';
import { EstimatorSlot, isSuperseded } from './slot.js';
import {
  isRtmposeModel, createRtmposeEstimator, DEFAULT_RTMPOSE_MODEL, mediaClockMs,
} from './pose-rtmpose.js';

// 关键点格式定义在 kpt.js（纯数据，可被 Node 单测导入），这里只做转出
export { KPT, MP_INDEX, POSE_CONNECTIONS };
export { isSuperseded, PERSON_DEFAULTS };
export { isRtmposeModel, DEFAULT_RTMPOSE_MODEL };

/** source 的原生像素尺寸（<video> 用 videoWidth，<img> 用 naturalWidth，<canvas> 用 width） */
function sourceSize(source) {
  const w = source?.videoWidth || source?.naturalWidth || source?.width || 0;
  const h = source?.videoHeight || source?.naturalHeight || source?.height || 0;
  return { w, h };
}

let vision = null;
let visionPromise = null;
const poseSlot = new EstimatorSlot({ supersededMessage: '姿态模型加载被新的请求取代' });

const asset = (p) => new URL(p, import.meta.url).href;

/** wasm 运行时只建一次；并发调用共享同一个 Promise，失败后允许下次重试 */
async function getVision() {
  if (vision) return vision;
  if (!visionPromise) {
    visionPromise = FilesetResolver.forVisionTasks(asset('../vendor/wasm'))
      .then((v) => { vision = v; return v; })
      .finally(() => { visionPromise = null; });
  }
  return visionPromise;
}

/**
 * 创建/切换姿态估计器。模型或 delegate 变化时会重建实例。
 * 并发创建由 EstimatorSlot 的代次保护：被新请求取代的那份会自我释放并报 superseded。
 * @param {{model?: 'full'|'heavy'|'lite'|'rtmpose-m'|'rtmpose-s', delegate?: 'GPU'|'CPU'|'wasm', runningMode?: 'VIDEO'|'IMAGE', numPoses?: number}} opts
 */
// 函数默认仍为 MediaPipe full（旧调用/工具/测试兼容）；页面默认档由 index.html 设为 rtmpose-m。
export async function createEstimator(opts = {}) {
  const {
    model = 'full',
    delegate = 'GPU',
    runningMode = 'VIDEO',
    numPoses = 1,
    detConf = 0.5,
    presenceConf = 0.5,
    trackingConf = 0.5,
  } = opts;
  // RTMPose 走 onnxruntime-web（WASM），无 MediaPipe runningMode/delegate 概念，逐帧独立检测
  if (isRtmposeModel(model)) {
    const key = `rtmpose|${model}`;
    return poseSlot.acquire(key, () => createRtmposeEstimator({ model }));
  }
  const key = `${model}|${delegate}|${runningMode}|${numPoses}|${detConf}|${presenceConf}|${trackingConf}`;
  return poseSlot.acquire(key, async () => {
    const v = await getVision();
    return PoseLandmarker.createFromOptions(v, {
      baseOptions: {
        modelAssetPath: asset(`../models/pose_landmarker_${model}.task`),
        delegate,
      },
      runningMode,
      numPoses,
      minPoseDetectionConfidence: detConf,
      minPosePresenceConfidence: presenceConf,
      minTrackingConfidence: trackingConf,
    });
  });
}

export function estimatorInfo() {
  return { ready: poseSlot.ready, key: poseSlot.key };
}

/** 诊断用：当前主估计器后端与各子模型推理耗时 EMA（ms） */
export function poseBackendInfo() {
  const inst = poseSlot.current;
  if (!inst) return { kind: null, ready: false };
  return inst.kind === 'rtmpose' ? inst.info() : { kind: 'mediapipe', ready: true };
}

/** 释放 GPU/内存：停止输入或切模型前调用（在途创建会被作废并自我释放） */
export function closeEstimator() {
  poseSlot.close();
}

/** 重置跨帧缓存（如 RTMPose 单人的人框 EMA 状态），切换输入/重置运行时调用，不重建模型。 */
export function resetPoseState() {
  for (const slot of [poseSlot, multiSlot]) {
    const inst = slot.current;
    if (inst?.kind !== 'rtmpose') continue;
    inst.resetState();
  }
}

export function detectVideo(video, tsMs, opts = {}) {
  const inst = poseSlot.current;
  if (!inst) throw new Error('estimator not ready');
  if (inst.kind === 'rtmpose') {
    const { w, h } = sourceSize(video);
    // 人检复用时钟统一用媒体 currentTime（实时模式墙钟 ts 只喂信号层 Hold/滤波，不进人检缓存）
    return inst.detectRegion(video, 0, 0, w, h, {
      frameW: w, frameH: h, numPoses: opts.numPoses || 1, multi: false, cfg: opts.rtmposeCfg,
      tsMs: mediaClockMs(video, tsMs),
    });
  }
  return inst.detectForVideo(video, tsMs);
}

export function detectImage(image, opts = {}) {
  const inst = poseSlot.current;
  if (!inst) throw new Error('estimator not ready');
  if (inst.kind === 'rtmpose') {
    const { w, h } = sourceSize(image);
    return inst.detectRegion(image, 0, 0, w, h, {
      frameW: w, frameH: h, numPoses: opts.numPoses || 1, multi: false, cfg: opts.rtmposeCfg,
      tsMs: opts.tsMs,
    });
  }
  return inst.detect(image);
}

// —— 多人估计器（IMAGE 模式）—— -------------------------------------------------
// 为什么要单开一个实例：VIDEO 模式的跟踪器只会锁定一个人（实测 numPoses=2 时
// max_persons 恒为 1），多人必须走 IMAGE 模式逐帧独立推理 —— 代价是丢掉模型内部的
// 帧间跟踪，所以 track_id 由我们自己维护（track.js）。两个实例共用同一份 wasm 运行时，
// 不会重复下载。
const multiSlot = new EstimatorSlot({ supersededMessage: '多人姿态模型加载被新的请求取代' });

// 与 createEstimator 同：API 默认仍为 MediaPipe full，页面默认档见 index.html（rtmpose-m）。
export async function createMultiEstimator(opts = {}) {
  const {
    model = 'full', delegate = 'GPU', numPoses = 3,
    // 0.3 而不是单人道默认的 0.5：多人场景里远处那个人置信度天然低，
    // 实测同一张双人图 detConf=0.5 只回 1 人、0.3 回 2 人（docs 里记了这一条）。
    detConf = 0.3, presenceConf = 0.3,
  } = opts;
  if (isRtmposeModel(model)) {
    const key = `rtmpose-multi|${model}|${numPoses}`;
    return multiSlot.acquire(key, () => createRtmposeEstimator({ model }));
  }
  const key = `${model}|${delegate}|${numPoses}|${detConf}|${presenceConf}`;
  return multiSlot.acquire(key, async () => {
    const v = await getVision();
    return PoseLandmarker.createFromOptions(v, {
      baseOptions: { modelAssetPath: asset(`../models/pose_landmarker_${model}.task`), delegate },
      runningMode: 'IMAGE',   // 关键：IMAGE 模式才会返回多个人
      numPoses: Math.max(1, Math.min(4, numPoses | 0)),
      minPoseDetectionConfidence: detConf,
      minPosePresenceConfidence: presenceConf,
    });
  });
}

export function multiEstimatorInfo() {
  return { ready: multiSlot.ready, key: multiSlot.key };
}

export function closeMultiEstimator() {
  multiSlot.close();
}

/** IMAGE 模式下 detect() 可以直接吃 HTMLVideoElement / canvas / ImageBitmap，取当前帧 */
export function detectMultiImage(source, opts = {}) {
  const inst = multiSlot.current;
  if (!inst) throw new Error('multi estimator not ready');
  if (inst.kind === 'rtmpose') {
    const { w, h } = sourceSize(source);
    return inst.detectRegion(source, 0, 0, w, h, {
      frameW: w, frameH: h, numPoses: opts.numPoses || 3, multi: true, cfg: opts.rtmposeCfg,
      tsMs: opts.tsMs,
    });
  }
  return inst.detect(source);
}

/** 由 33 槽 landmarks 算归一化 bbox 与平均分（供平铺 mergeTiledPoses 用，忽略 null 槽） */
function summaryOfLandmarks(lm) {
  const pts = (lm || []).filter(Boolean);
  if (!pts.length) return { bbox: [0, 0, 0, 0], score: 0 };
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const score = pts.reduce((s, p) => s + (p.visibility ?? 0), 0) / pts.length;
  return { bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], score };
}

/**
 * 平铺版多人检测。返回 Promise（MediaPipe 分支内部同步跑完立即 resolve；RTMPose 分支逐块 await）。
 * 调用方必须 await（app.js 已全部 await）。
 */
export async function detectMultiTiled(source, w, h, { tiles = 2, overlap = 0.2, maxPoses = 3, numPoses, rtmposeCfg } = {}) {
  const inst = multiSlot.current;
  if (!inst) throw new Error('multi estimator not ready');
  if (inst.kind === 'rtmpose') {
    const rects = tileRects(w, h, tiles, overlap);
    const poses = [];
    for (const r of rects) {
      const res = await inst.detectRegion(source, r.x, r.y, r.w, r.h, {
        frameW: w, frameH: h, numPoses: numPoses || maxPoses, multi: true, cfg: rtmposeCfg,
      });
      for (const lm of (res?.landmarks || [])) {
        if (!lm || !lm.some(Boolean)) continue;
        poses.push({ landmarks: lm, worldLandmarks: [], ...summaryOfLandmarks(lm) });
      }
    }
    const kept = mergeTiledPoses(poses, Math.max(1, maxPoses));
    return {
      landmarks: kept.map((p) => p.landmarks),
      worldLandmarks: kept.map(() => []),
    };
  }

  const rects = tileRects(w, h, tiles, overlap);
  if (rects.length === 1) return multiSlot.current.detect(source);

  let canvas = tiledCanvas;
  if (!canvas) canvas = tiledCanvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const poses = [];

  for (const r of rects) {
    const tw = Math.max(1, Math.round(r.w));
    const th = Math.max(1, Math.round(r.h));
    canvas.width = tw;
    canvas.height = th;
    ctx.drawImage(source, r.x, r.y, r.w, r.h, 0, 0, tw, th);
    const res = multiSlot.current.detect(canvas);
    const lms = res?.landmarks || [];
    for (let i = 0; i < lms.length; i++) {
      const lm = lms[i];
      if (!lm || lm.length < 33) continue;
      // 映射回整帧归一化坐标；visibility 等其余字段原样保留
      const mapped = lm.map((p) => ({ ...p, x: (r.x + p.x * r.w) / w, y: (r.y + p.y * r.h) / h }));
      const xs = mapped.map((p) => p.x);
      const ys = mapped.map((p) => p.y);
      const bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      const score = mapped.reduce((s, p) => s + (p.visibility ?? 0), 0) / mapped.length;
      poses.push({ landmarks: mapped, worldLandmarks: res.worldLandmarks?.[i] || [], bbox, score });
    }
  }

  const kept = mergeTiledPoses(poses, Math.max(1, maxPoses));
  return {
    landmarks: kept.map((p) => p.landmarks),
    worldLandmarks: kept.map((p) => p.worldLandmarks),
  };
}

let tiledCanvas = null;



/**
 * MediaPipe 结果 → 统一 person 对象数组
 * @param {object} opts 可选的尺度/bbox 门限（app 传已 resolve 的 signals 参数）：
 *   { minHipVis, minShoulderVis, shoulderToTorso, bboxMinVis }
 * @returns {Array<{track_id:number,bbox:number[],kp_format:string,kp:number[][],
 *                  kp_raw:object[],kp_world:number[][],scale:number,scale_source:string,
 *                  score:number}>}
 */
export function toPersons(result, w, h, opts = {}) {
  if (!result || !result.landmarks) return [];
  const cfg = { ...PERSON_DEFAULTS, ...opts };
  const out = [];
  for (let i = 0; i < result.landmarks.length; i++) {
    const raw = result.landmarks[i];
    if (!raw || raw.length < 33) continue;

    const kp = KPT.map((name) => {
      const p = raw[MP_INDEX[name]];
      if (!p) return [0, 0, 0];
      return [p.x * w, p.y * h, p.visibility ?? 0];
    });

    const bbox = visibleBBox(raw, w, h, cfg.bboxMinVis);

    const world = result.worldLandmarks && result.worldLandmarks[i]
      ? result.worldLandmarks[i].map((p) => [p.x, p.y, p.z])
      : [];

    // 平均置信度只统计**画面内**的点：上半身构图里，画面外的腿/脚本来就没有可见度，
    // 用 33 点全量平均会把整帧判成低置信（实测头~胸构图 0.63 → ok=false → 动作全冻结）。
    // 画面内点太少（<5，人体大部分出画）时退回全量平均，避免用一两个点代表整个人。
    const inFrame = raw.filter((p) => p && p.x >= -0.02 && p.x <= 1.02 && p.y >= -0.02 && p.y <= 1.02);
    const meanVis = (pts) => {
      const list = pts.filter(Boolean);
      return list.length ? list.reduce((s, p) => s + (p.visibility ?? 0), 0) / list.length : 0;
    };
    const vis = meanVis(inFrame.length >= 5 ? inFrame : raw);
    const { scale, source } = personScale(kp, raw, cfg);

    out.push({
      track_id: i,
      bbox,
      kp_format: 'mediapipe33',
      kp,
      // 头部 9 点（鼻/眼/耳，像素）：PPE 的头部区域不只看鼻尖。
      // 导出与离线审计走 persons[].kp_head；旧数据没有它时 headBox 退回鼻尖。
      kp_head: headPointsFromRaw(raw, w, h),
      kp_raw: raw,
      kp_world: world,
      scale,
      // 本帧尺度锚点：torso / shoulder / torso_unverified / degenerate。
      // 手归属、ROI、PPE 手框都消费 scale；排障先看它。
      scale_source: source,
      score: vis,
      // 帧尺寸：信号层把归一化 ROI（如「操作设备」的设备区域）换算成像素要用。
      // tracker.update 会 ...det 透传，单人/多人路径都保留。
      frame_w: w,
      frame_h: h,
    });
  }
  return out;
}

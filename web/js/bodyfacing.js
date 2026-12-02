// bodyfacing.js — 人体朝向（正面 / 背面 / 侧对）的纯函数实现。
//
// 为什么单独一层：背对相机时，MediaPipe 仍可能给鼻/眼点很高的可见度（实拍背身样例
// 0.99），但头部几何不可信（headpose.js 的尺度/鼻-眼/眼耳一致性门会把它挡住）。
// 能不能判「这个人是背面」，最稳的证据是**躯干**：肩线在水平面的朝向，以及 2D 下
// 肩宽/躯干长的投影比（侧对时肩线被压扁）。
//
// 用途：把哪些本来是「相机方位」的信号换算成**受试者自身方位**——
//   · 油样取样（oil_sample）要求「手在身体前方」，背身时手在身体前方 = 远离相机；
//   · 指向 / 前平举：背身时「前伸」在相机坐标里是 ±180°，原来的判据会漏掉。
//
// 坐标与符号约定（与 signals.js 的方位角同一套）：
//   · yaw = 0  正对相机；
//   · yaw = ±180 背对相机；
//   · yaw > 0  受试者面向**画面右**，yaw < 0 面向画面左；单位度。
//   · 只描述「面向哪边」，不是解剖角；镜像显示不影响，推理输入本身不镜像。
//
// 两条证据：
//   1. 3D（优先）：world 肩线（受试者左肩→右肩）在相机水平面的朝向。
//      世界坐标 x 向右、z 指向屏幕内（见 signals.js 方位角注释），所以
//      yaw = atan2(s_z, s_x)。正对镜头时左肩在画面右 → s_x > 0 → yaw≈0；
//      背对时左肩在画面左 → yaw≈±180。这条不依赖脸，也不依赖画面镜像。
//   2. 2D（退回）：肩的左右顺序 + 肩宽/躯干长。正/背由顺序定（正对时左肩在画面右），
//      侧对由「肩线投影被压扁」定；侧对朝哪边再用鼻尖相对肩中线的偏移定。
//      2D 的左右顺序假设推理输入未被镜像——页面 `.stage.mirror` 只作用于显示，不作用于 kp。
//
// 纯函数，Node 可单测；时间上的朝向去抖在 signals.js（DirectionHold）。

import { IDX, MP_INDEX } from './kpt.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const deg = (rad) => (rad * 180) / Math.PI;

// 下标统一从 kpt.js 取（这里只留短名方便读）：骨架顺序改了不会静默错位。
// K = 内部 13 点（signals.js 已算好），MP = MediaPipe Pose 33 点（kp_world）。
const K = {
  nose: IDX.nose, shL: IDX.shoulder_L, shR: IDX.shoulder_R,
  hipL: IDX.hip_L, hipR: IDX.hip_R,
};
const MP = {
  nose: MP_INDEX.nose, shL: MP_INDEX.shoulder_L, shR: MP_INDEX.shoulder_R,
  hipL: MP_INDEX.hip_L, hipR: MP_INDEX.hip_R,
};

export const BODY_FACING_LABELS = {
  front: '正面',
  back: '背面',
  left: '面向画面左',
  right: '面向画面右',
  side: '侧对',
  unknown: '—',
};

const point2 = (kp, i) => {
  const p = kp && kp[i];
  return Array.isArray(p) && isNum(p[0]) && isNum(p[1]) ? p : null;
};
const vis = (kp, i) => {
  const p = kp && kp[i];
  return Array.isArray(p) && isNum(p[2]) ? p[2] : 0;
};
const finite3 = (p) => Array.isArray(p) && isNum(p[0]) && isNum(p[1]) && isNum(p[2]);

/** |yaw| 落在哪一档；side 只在 45°<|yaw|<135° 时给出。 */
function classify(yaw, frontMax, backMin) {
  const a = Math.abs(yaw);
  if (a <= frontMax) return { facing: 'front', side: null };
  if (a >= backMin) return { facing: 'back', side: null };
  return { facing: yaw > 0 ? 'right' : 'left', side: yaw > 0 ? 'right' : 'left' };
}

function emptyOut() {
  return {
    facing: 'unknown',
    yaw: null,
    yaw_source: null,
    confidence: 0,
    side: null,
    shoulder_ratio: null,
    hip_ratio: null,
    width_ratio: null,
    // 本帧实际用来判朝向的那条线：shoulder（肩线，首选）/ hip（肩不可用时退回髋线）
    landmark: null,
    reasons: [],
  };
}

/**
 * 人体朝向。
 *
 * @param {number[][]|null} kp 13 点 [x,y,vis]，像素（KPT 顺序，signals.js 已算好）
 * @param {number[][]|null} kpWorld 33 点 [x,y,z]，米制（可缺）
 * @param {object} cfg 见 params.js `signals.bodyFacing`
 *   scale：2D 肩宽归一化用的躯干长（像素）。signals.js 已算好，直接传入；
 *          缺省时函数会尝试用髋点算，髋也不可见则 2D 只能给 unknown（不猜侧对）。
 *   hipVisMin：肩线不可用、退回髋线时的髋点可见性下限（默认 0.4，与 minTorsoVis 对齐）。
 * @returns {{facing:'front'|'back'|'left'|'right'|'side'|'unknown',
 *            yaw:number|null, yaw_source:'3d'|'2d'|null, confidence:number,
 *            side:'left'|'right'|null, shoulder_ratio:number|null, hip_ratio:number|null,
 *            width_ratio:number|null, landmark:'shoulder'|'hip'|null, reasons:string[]}}
 */
export function bodyFacing(kp, kpWorld, cfg = {}) {
  const out = emptyOut();
  if (cfg.enabled === false) {
    out.reasons.push('disabled');
    return out;
  }
  const visMin = Number.isFinite(cfg.visMin) ? cfg.visMin : 0.3;
  // 髋线退回的可见性下限：信号层把 visHip < minTorsoVis(0.4) 的髋点当不可信，
  // 朝向层不能比它更松，否则会用「连 scale 都不敢用」的髋点转方位角。
  const hipVisMin = Math.max(visMin,
    Number.isFinite(cfg.hipVisMin) ? cfg.hipVisMin : 0.4);
  const frontMax = Number.isFinite(cfg.frontMax) ? cfg.frontMax : 45;
  const backMin = Number.isFinite(cfg.backMin) ? cfg.backMin : 135;
  const sideRatio = Number.isFinite(cfg.sideRatio) ? cfg.sideRatio : 0.3;
  const sideNoseRatio = Number.isFinite(cfg.sideNoseRatio) ? cfg.sideNoseRatio : 0.08;

  const shL = point2(kp, K.shL);
  const shR = point2(kp, K.shR);
  const hipL = point2(kp, K.hipL);
  const hipR = point2(kp, K.hipR);
  const shVis = Math.min(vis(kp, K.shL), vis(kp, K.shR));
  const hipVis = Math.min(vis(kp, K.hipL), vis(kp, K.hipR));
  // 肩线是首选证据；一侧肩被挡住/贴边时退回髋线——躯干朝向在背身/侧身时同样成立，
  // 只是髋点比肩点更容易被衣服/机位影响，置信度打折。两条线都不可用才弃权。
  const shouldersOk = !!(shL && shR) && shVis >= visMin;
  const hipsOk = !!(hipL && hipR) && hipVis >= hipVisMin;
  if (!shouldersOk && !hipsOk) {
    out.reasons.push(!shL || !shR ? 'no_shoulders' : 'low_shoulder_vis');
    out.reasons.push(!hipL || !hipR ? 'no_hips' : 'low_hip_vis');
    return out;
  }
  if (!shouldersOk) {
    // 保留原原因名，下游能看出「肩线为什么没用」；hip_line 表示实际用的是髋线。
    out.reasons.push(!shL || !shR ? 'no_shoulders' : 'low_shoulder_vis');
    out.reasons.push('hip_line');
  }
  const line2d = shouldersOk
    ? { a: shL, b: shR, vis: shVis, name: 'shoulder' }
    : { a: hipL, b: hipR, vis: hipVis, name: 'hip' };

  // —— 2D 线宽 / 躯干长（侧对判据与置信度都用到）——
  let scale = Number.isFinite(cfg.scale) && cfg.scale > 1e-6 ? cfg.scale : null;
  if (scale == null && shouldersOk && hipsOk) {
    const shMidY = (shL[1] + shR[1]) / 2;
    const hipMidY = (hipL[1] + hipR[1]) / 2;
    const shMidX = (shL[0] + shR[0]) / 2;
    const hipMidX = (hipL[0] + hipR[0]) / 2;
    const torso = Math.hypot(shMidX - hipMidX, shMidY - hipMidY);
    if (torso > 1e-6) scale = torso;
  }
  const sep = Math.abs(line2d.a[0] - line2d.b[0]);
  if (scale != null) {
    if (line2d.name === 'shoulder') out.shoulder_ratio = sep / scale;
    else out.hip_ratio = sep / scale;
  }

  // —— 3D：world 线的水平朝向（肩线优先，肩不可用时髋线）——
  const w = Array.isArray(kpWorld) && kpWorld.length >= 33 ? kpWorld : null;
  const wShL = w ? w[MP.shL] : null;
  const wShR = w ? w[MP.shR] : null;
  const wHipL = w ? w[MP.hipL] : null;
  const wHipR = w ? w[MP.hipR] : null;
  const worldShoulderOk = !!(w && finite3(wShL) && finite3(wShR));
  const worldHipOk = !!(w && finite3(wHipL) && finite3(wHipR));
  let line3d = null;
  if (shouldersOk && worldShoulderOk) line3d = { a: wShL, b: wShR, name: 'shoulder' };
  else if (hipsOk && worldHipOk) line3d = { a: wHipL, b: wHipR, name: 'hip' };
  if (line3d) {
    if (line3d.name === 'hip' && !out.reasons.includes('hip_line')) out.reasons.push('hip_line');
    out.landmark = line3d.name;
    const { a, b } = line3d;
    const sx = a[0] - b[0];
    const sz = a[2] - b[2];
    const horizontal = Math.hypot(sx, sz);
    if (horizontal > 1e-6) {
      const yaw = deg(Math.atan2(sz, sx));
      out.yaw = Math.round(yaw * 10) / 10;
      out.yaw_source = '3d';
      const c = classify(yaw, frontMax, backMin);
      out.facing = c.facing;
      out.side = c.side;

      // 线宽 / 躯干长（world）：肩线正常时约 0.32~0.68；越界说明线或躯干估计不可信。
      // 髋线按 hip_width/torso 打更宽的区间（髋点更粗、衣服更宽）。
      let conf = clamp(line2d.vis, 0, 1) * 0.95 * (line3d.name === 'hip' ? 0.8 : 1);
      const lo = line3d.name === 'hip' ? 0.18 : 0.25;
      const hi = line3d.name === 'hip' ? 1.4 : 1.25;
      if (worldShoulderOk && worldHipOk) {
        const shMid = [(wShL[0] + wShR[0]) / 2, (wShL[1] + wShR[1]) / 2, (wShL[2] + wShR[2]) / 2];
        const hipMid = [(wHipL[0] + wHipR[0]) / 2, (wHipL[1] + wHipR[1]) / 2, (wHipL[2] + wHipR[2]) / 2];
        const torso = Math.hypot(shMid[0] - hipMid[0], shMid[1] - hipMid[1], shMid[2] - hipMid[2]);
        if (torso > 1e-6) {
          const widthRatio = Math.hypot(sx, a[1] - b[1], sz) / torso;
          out.width_ratio = Math.round(widthRatio * 1000) / 1000;
          if (widthRatio < lo || widthRatio > hi) {
            conf *= 0.6;
            out.reasons.push(line3d.name === 'hip' ? 'hip_width_outlier' : 'shoulder_width_outlier');
          }
        }
        // 次要证据：鼻子相对肩中线的深度。正对时鼻更靠近相机（世界 z 更小），
        // 背对时更远。只用来降置信，不推翻肩线——头可能转过去看别处。
        // 髋线不做这条：鼻子到髋中线的深度也会被躯干前倾带偏。
        if (line3d.name === 'shoulder' && vis(kp, K.nose) >= visMin && finite3(w[MP.nose])) {
          const cue = (w[MP.nose][2] - shMid[2]) / Math.max(torso, 1e-6);
          const expectBack = out.facing === 'back';
          const strong = Math.abs(cue) >= 0.12;
          const disagree = strong && ((expectBack && cue < 0) || (!expectBack && cue > 0));
          if (disagree) {
            conf *= 0.75;
            out.reasons.push('nose_depth_disagree');
          }
        }
      } else {
        conf *= 0.8;
        out.reasons.push(line3d.name === 'hip' ? 'no_world_shoulders' : 'no_world_hips');
      }
      out.confidence = Math.round(clamp(conf, 0, 1) * 1000) / 1000;
      return out;
    }
    out.reasons.push('world_degenerate');
  }

  // —— 2D 退回：线的左右顺序 + 线宽投影比 ——
  if (scale == null) {
    // 没有尺度就无法区分「正对但站得远/肩窄」和「侧对」——不猜。
    out.reasons.push('no_scale');
    return out;
  }
  out.landmark = line2d.name;
  if (sep / scale < sideRatio) {
    // 侧对：鼻尖相对肩中线的横向偏移给出朝哪边（只有肩线能这么判；髋中线在鼻下方
    // 一整个躯干，横向偏移没有方向含义）。鼻子也不可见时只报「侧对」。
    const nose = point2(kp, K.nose);
    const midX = (line2d.a[0] + line2d.b[0]) / 2;
    const canUseNose = line2d.name === 'shoulder' && nose && vis(kp, K.nose) >= visMin;
    if (canUseNose) {
      const dx = nose[0] - midX;
      if (Math.abs(dx) >= sideNoseRatio * scale) {
        out.facing = dx > 0 ? 'right' : 'left';
        out.side = out.facing;
        out.yaw = dx > 0 ? 90 : -90;
        out.yaw_source = '2d';
      } else {
        out.facing = 'side';
      }
    } else {
      out.facing = 'side';
    }
    out.confidence = Math.round(clamp(line2d.vis * 0.5 * (line2d.name === 'hip' ? 0.8 : 1), 0, 1) * 1000) / 1000;
  } else {
    // 正/背：正对镜头时受试者左肩（左髋）在画面右（推理输入不镜像）。
    const front = line2d.a[0] > line2d.b[0];
    out.facing = front ? 'front' : 'back';
    out.yaw = front ? 0 : 180;
    out.yaw_source = '2d';
    out.confidence = Math.round(clamp(line2d.vis * 0.6 * (line2d.name === 'hip' ? 0.8 : 1), 0, 1) * 1000) / 1000;
  }
  return out;
}

/**
 * 人体朝向 yaw 的圆周平滑（单位向量的指数滑动平均）。
 *
 * 为什么不用普通标量 OneEuro：yaw 在 ±180° 处环绕，179 → -179 只差 2°，
 * 线性滤波会把它当成 358° 的跳变。把 yaw 映射到 (cos, sin) 再平滑，环绕处连续。
 *
 * 只平滑 3D 肩线/髋线的连续 yaw：2D 退回的 yaw 是粗档（0/±90/180），平滑没有意义。
 * 输出仍是「面向画面哪一边」的角度；跨 ≥1s 的断档（seek/人重新出现）直接重置，
 * 避免旧向量把新朝向拖住。
 */
export class YawSmoother {
  /** @param {number} tauMs 时间常数（ms）；0 或负数 = 关闭（原样返回）。 */
  constructor(tauMs = 200) {
    this.tauMs = Number.isFinite(tauMs) && tauMs > 0 ? tauMs : 0;
    this.vx = null;
    this.vy = null;
    this.t = null;
  }

  /**
   * @param {number} yawDeg 输入 yaw（度）；非有限值时返回 null 且不更新状态。
   * @param {number} tsMs 时间戳（毫秒）
   */
  update(yawDeg, tsMs) {
    if (!Number.isFinite(yawDeg)) return null;
    if (!(this.tauMs > 0)) return yawDeg;
    const rad = (yawDeg * Math.PI) / 180;
    const x = Math.cos(rad);
    const y = Math.sin(rad);
    if (this.vx == null || this.vy == null || this.t == null) {
      this.vx = x; this.vy = y; this.t = tsMs;
      return yawDeg;
    }
    const dt = (tsMs - this.t) / 1000;
    if (!(dt > 0) || dt > 1) {
      // 时间回绕 / 长断档：当成重新开始，别让旧向量拖住新朝向。
      this.vx = x; this.vy = y; this.t = tsMs;
      return yawDeg;
    }
    const a = 1 - Math.exp(-dt / (this.tauMs / 1000));
    this.vx += a * (x - this.vx);
    this.vy += a * (y - this.vy);
    this.t = tsMs;
    const n = Math.hypot(this.vx, this.vy);
    if (n < 1e-9) return yawDeg;
    return (Math.atan2(this.vy / n, this.vx / n) * 180) / Math.PI;
  }

  reset() { this.vx = null; this.vy = null; this.t = null; }
}

/**
 * 给 UI 用的证据来源一行：yaw 是从肩线还是髋线、3D 还是 2D 来的。
 * 独立成纯函数是为了让「髋线退回时别写 3D 肩线」可被单测覆盖；旧数据没有 landmark，
 * 按肩线处理。
 */
export function bodyFacingSourceText(body) {
  if (!body) return '无角度';
  const hip = body.landmark === 'hip';
  if (body.yaw_source === '3d') return hip ? '3D 髋线' : '3D 肩线';
  if (body.yaw_source === '2d') return hip ? '2D 髋宽投影' : '2D 肩宽投影';
  return '无角度';
}

/** 给 UI 用的一行摘要（不含原因；原因在 body.reasons）。 */
export function bodyFacingText(body) {
  if (!body) return '—';
  const label = BODY_FACING_LABELS[body.facing] || '—';
  if (Number.isFinite(body.yaw)) {
    const src = body.yaw_source === '3d' ? '' : '≈';
    return `${label} ${src}${Math.round(body.yaw)}°`;
  }
  return label;
}

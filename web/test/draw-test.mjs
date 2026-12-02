// draw-test.mjs — 骨架绘制：腿证据不可信时不画腿（drawSkeleton 的 legs 选项）
// 运行：node web/test/draw-test.mjs
//
// 为什么单独测：背身 + 下半身被设备挡住时，Pose 会把腿折进躯干；那条折腿骨架画出来
// 看起来就是「判出了蹲姿」（2026-11-26 用户反馈）。信号层用 legs_trusted 判定后，
// 绘制层必须真的跳过髋以下的连线与关键点——这是纯几何行为，用假 ctx 计数即可验证。

import { drawSkeleton } from '../js/draw.js';
import { POSE_CONNECTIONS } from '../js/kpt.js';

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

// 33 点全部 0.9 可见、排成一条竖直的假骨架：连接与点的数量都只取决于选项。
const kp33 = Array.from({ length: 33 }, (_, i) => ({
  x: 0.5, y: 0.1 + i * 0.02, visibility: 0.9,
}));

function fakeCtx() {
  const lines = [];
  const arcs = [];
  return {
    lines, arcs,
    lineCap: 'butt', strokeStyle: '', lineWidth: 0, globalAlpha: 1, fillStyle: '',
    clearRect() {},
    beginPath() {}, stroke() {},
    fill() {},
    moveTo(x, y) { this._a = [x, y]; },
    lineTo(x, y) { lines.push([this._a, [x, y]]); },
    arc(x, y, r) { arcs.push([x, y, r]); },
  };
}

// 从 y 反推关键点下标（夹具里 y = 0.1 + i*0.02），按与 draw.js 同一口径判「腿连线」。
const idxOf = (y) => Math.round((y - 10) / 2);
const countLegPairs = (lines) => lines.filter(([a, b]) => {
  const ia = idxOf(a[1]); const ib = idxOf(b[1]);
  return ia >= 23 && ib >= 23 && (ia >= 25 || ib >= 25);
}).length;

console.log('\n[1] legs=true：33 点全画，腿的连线也在');
{
  const ctx = fakeCtx();
  drawSkeleton(ctx, kp33, 100, 100, { points: true, clear: false });
  check('连线数 = POSE_CONNECTIONS 全量', ctx.lines.length === POSE_CONNECTIONS.length,
    `lines=${ctx.lines.length}`);
  check('关键点数 = 33', ctx.arcs.length === 33, `arcs=${ctx.arcs.length}`);
  check('含髋以下的连线', countLegPairs(ctx.lines) > 0, `legLines=${countLegPairs(ctx.lines)}`);
}

console.log('\n[2] legs=false：髋以下（膝/踝/脚）连同连线一起不画');
{
  const ctx = fakeCtx();
  drawSkeleton(ctx, kp33, 100, 100, { points: true, clear: false, legs: false });
  const legConns = POSE_CONNECTIONS.filter(([a, b]) => a >= 23 && b >= 23 && (a >= 25 || b >= 25));
  check('连线数 = 全量 − 腿连线', ctx.lines.length === POSE_CONNECTIONS.length - legConns.length,
    `lines=${ctx.lines.length} 腿连线=${legConns.length}`);
  check('没有髋以下的连线', countLegPairs(ctx.lines) === 0);
  check('关键点只剩头/上身/髋（0~24）', ctx.arcs.length === 25, `arcs=${ctx.arcs.length}`);
  check('髋点仍在（23/24）', ctx.arcs.some(([x, y]) => Math.abs(y - (10 + 23 * 2)) < 0.5)
    && ctx.arcs.some(([x, y]) => Math.abs(y - (10 + 24 * 2)) < 0.5));
}

console.log('\n[3] 缺关键点 / 低可见度时照旧跳过，不因 legs 选项报错');
{
  const sparse = kp33.map((p, i) => (i === 26 ? { ...p, visibility: 0 } : p));
  const ctx = fakeCtx();
  drawSkeleton(ctx, sparse, 100, 100, { points: true, clear: false });
  check('低可见点不画', ctx.arcs.length === 32, `arcs=${ctx.arcs.length}`);
  const ctx2 = fakeCtx();
  drawSkeleton(ctx2, null, 100, 100, { points: true, clear: false, legs: false });
  check('kp 为空时直接返回', ctx2.lines.length === 0 && ctx2.arcs.length === 0);
}

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail) process.exitCode = 1;

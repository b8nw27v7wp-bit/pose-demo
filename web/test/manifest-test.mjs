// manifest-test.mjs — R2 采集清单校验与覆盖度统计的单测
// 运行：node web/test/manifest-test.mjs

import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  validateManifest, coverageReport, buildManifestSkeleton, DEFAULT_THRESHOLDS, ACTIONS,
} from './manifest-check.mjs';
import { ARM_ACTIONS, REP_ACTIONS } from '../js/actions.js';

let pass = 0;
let fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ok   ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL ${name}${detail ? ' — ' + detail : ''}`); }
};

const dir = await mkdtemp(path.join(os.tmpdir(), 'pose-manifest-'));
const labels = {
  segments: [
    { action: 'stand', start: 0, end: 1000 },
    { action: 'stand', start: 1200, end: 2000 },
    { action: 'grasp', start: 3000, end: 4000, count: 3 },
    { action: 'none', start: 5000, end: 6000 },
    { action: 'noArm', start: 7000, end: 8000 },
    { action: '!carry', start: 9000, end: 9500 },
  ],
};
for (const n of ['a', 'b']) {
  await writeFile(path.join(dir, `${n}.frames.json`), '{"frames":[]}');
  await writeFile(path.join(dir, `${n}.labels.json`), JSON.stringify(labels));
}

const manifest = {
  version: 1,
  clips: [
    { clip: 'a.frames.json', labels: 'a.labels.json', camera: 'front', subject: 'A', lighting: 'front', model: 'full', fps: 30 },
    { clip: 'b.frames.json', labels: 'b.labels.json', camera: 'side', subject: 'B', lighting: 'back', model: 'lite', fps: 15 },
  ],
};

// —— 1. 清单校验 ——
console.log('\n[1] validateManifest');
{
  const v = await validateManifest(manifest, dir);
  check('合法清单无错误', v.errors.length === 0, v.errors.join('; '));
  check('帧与 labels 文件都存在', v.clips.length === 2);

  const badCamera = structuredClone(manifest);
  badCamera.clips[0].camera = 'top';
  check('非法机位报错', (await validateManifest(badCamera, dir)).errors.some((e) => /camera/.test(e)));

  const badFps = structuredClone(manifest);
  badFps.clips[0].fps = 0;
  check('非法帧率报错', (await validateManifest(badFps, dir)).errors.some((e) => /fps/.test(e)));

  // 页面与 docs/data-collection.md 都支持 heavy；清单校验漏掉它会让 heavy 素材根本无法登记。
  const heavy = structuredClone(manifest);
  heavy.clips[0].model = 'heavy';
  check('heavy 是合法模型档位', (await validateManifest(heavy, dir)).errors.length === 0,
    (await validateManifest(heavy, dir)).errors.join('; '));

  // RTMPose 默认档（页面默认 rtmpose-m）录制的素材也必须能登记进清单
  const rt = structuredClone(manifest);
  rt.clips[0].model = 'rtmpose-m';
  rt.clips[1].model = 'rtmpose-s';
  check('rtmpose-m / rtmpose-s 是合法模型档位', (await validateManifest(rt, dir)).errors.length === 0,
    (await validateManifest(rt, dir)).errors.join('; '));

  const missing = structuredClone(manifest);
  missing.clips[0].labels = 'nope.labels.json';
  check('labels 不存在报错', (await validateManifest(missing, dir)).errors.some((e) => /labels/.test(e)));

  const dup = structuredClone(manifest);
  dup.clips[1].clip = dup.clips[0].clip;
  check('重复 clip 报错', (await validateManifest(dup, dir)).errors.some((e) => /重复/.test(e)));

  const noLabels = structuredClone(manifest);
  delete noLabels.clips[0].labels;
  check('缺 labels 字段报错', (await validateManifest(noLabels, dir)).errors.some((e) => /缺少 labels/.test(e)));

  check('默认门槛是 40/20/2/2',
    DEFAULT_THRESHOLDS.minPos === 40 && DEFAULT_THRESHOLDS.minNeg === 20
    && DEFAULT_THRESHOLDS.minSubjects === 2 && DEFAULT_THRESHOLDS.minCameras === 2);

  // 覆盖度报表的动作清单必须覆盖注册表：§12.7 新增的 5 个手臂动作与 grasp
  // 曾在 manifest-check 里漏掉，标注它们会被当成「未知动作」。
  check('覆盖度清单包含每个手臂动作',
    ARM_ACTIONS.every((a) => ACTIONS.includes(a.flag)),
    `missing=${ARM_ACTIONS.map((a) => a.flag).filter((f) => !ACTIONS.includes(f))}`);
  check('覆盖度清单包含每个计数动作',
    REP_ACTIONS.every((r) => ACTIONS.includes(r.id)),
    `missing=${REP_ACTIONS.map((r) => r.id).filter((id) => !ACTIONS.includes(id))}`);
}

// —— 2. 覆盖度 ——
console.log('\n[2] coverageReport');
{
  const cov = await coverageReport(manifest, dir, {
    actions: ['stand', 'grasp'], minPos: 2, minNeg: 1, minSubjects: 2, minCameras: 2,
  });
  const stand = cov.rows.find((r) => r.action === 'stand');
  const grasp = cov.rows.find((r) => r.action === 'grasp');
  check('stand：2 段/人 × 2 份素材', stand.pos === 4 && stand.segs === 4, JSON.stringify(stand));
  check('stand：none 反例 2 段', stand.neg === 2);
  check('grasp：计数按 count 求和（3 × 2）', grasp.pos === 6 && grasp.segs === 2, JSON.stringify(grasp));
  check('每动作人物/机位齐全', stand.subjects.length === 2 && stand.cameras.length === 2
    && grasp.subjects.length === 2 && grasp.cameras.length === 2);
  check('整体达标', cov.ok === true && cov.rows.every((r) => r.ok));

  const strict = await coverageReport(manifest, dir, {
    actions: ['stand'], minPos: 5, minNeg: 1, minSubjects: 2, minCameras: 2,
  });
  check('门槛抬高后不达标', strict.ok === false && strict.rows[0].ok === false);

  const arm = await coverageReport(manifest, dir, {
    actions: ['carry'], minPos: 0, minNeg: 1, minSubjects: 1, minCameras: 1,
  });
  // none(2) + noArm(2) + !carry(2)
  check('noArm / !动作 只记对应动作的反例', arm.rows[0].neg === 6, `neg=${arm.rows[0].neg}`);

  await writeFile(path.join(dir, 'c.labels.json'),
    JSON.stringify({ segments: [{ action: 'moonwalk', start: 0, end: 100 }] }));
  const unknown = await coverageReport({
    clips: [{ clip: 'a.frames.json', labels: 'c.labels.json', camera: 'front', subject: 'A', model: 'full' }],
  }, dir, { actions: ['stand'] });
  check('未知动作被单独列出', unknown.unknownActions.includes('moonwalk'),
    JSON.stringify(unknown.unknownActions));

  // 评估器的 parseSegment 接受 ARM_ACTIONS 的 id（arm_raised），清单统计也必须归一，
  // 否则同一份 labels 在评估器里算正例、在清单里却「未知动作」、覆盖度恒为 0。
  await writeFile(path.join(dir, 'd.labels.json'),
    JSON.stringify({ segments: [{ action: 'arm_raised', start: 0, end: 1000 }] }));
  const alias = await coverageReport({
    clips: [{ clip: 'a.frames.json', labels: 'd.labels.json', camera: 'front', subject: 'A', model: 'full' }],
  }, dir, { actions: ['armRaised'] });
  check('手臂动作 id 与 flag 写法等价（arm_raised → armRaised）',
    alias.unknownActions.length === 0 && alias.rows[0].action === 'armRaised'
    && alias.rows[0].pos === 1,
    JSON.stringify({ unknown: alias.unknownActions, row: alias.rows[0] }));

  // headpose-eval / ppe-eval 与主 labels 共用文件：清单不能把 head / ppe 段报成未知动作。
  await writeFile(path.join(dir, 'e.labels.json'), JSON.stringify({
    segments: [
      { action: 'head', start: 0, end: 1000, yaw: 'left' },
      { action: 'ppe', start: 0, end: 1000, target: 'helmet', expect: 'worn' },
      { action: 'stand', start: 0, end: 1000 },
    ],
  }));
  const aux = await coverageReport({
    clips: [{ clip: 'a.frames.json', labels: 'e.labels.json', camera: 'front', subject: 'A', model: 'full' }],
  }, dir, { actions: ['stand'] });
  check('head/ppe 辅助段不报未知动作',
    aux.unknownActions.length === 0 && aux.rows[0].pos === 1,
    JSON.stringify({ unknown: aux.unknownActions, row: aux.rows[0] }));

  // gesture/abstain 是评估口径，retired 动作仍可能出现在历史 labels：
  // 都不能报成「未知动作」；真正的拼错才报。
  await writeFile(path.join(dir, 'f.labels.json'), JSON.stringify({
    segments: [
      { action: 'gesture', hand: 'L', shape: 'fist', start: 0, end: 1000 },
      { action: 'abstain', start: 0, end: 1000 },
      { action: 'arm_raised', start: 0, end: 1000 },
      { action: 'stand', start: 0, end: 1000 },
    ],
  }));
  const knownExtras = await coverageReport({
    clips: [{ clip: 'a.frames.json', labels: 'f.labels.json', camera: 'front', subject: 'A', model: 'full' }],
  }, dir, { actions: ['stand'] });
  check('gesture / abstain / retired 不报未知动作',
    knownExtras.unknownActions.length === 0 && knownExtras.rows[0].pos === 1,
    JSON.stringify({ unknown: knownExtras.unknownActions, row: knownExtras.rows[0] }));

  // 上下文动作（nearEquipment）不是「做了什么」：none / noArm 反例不追究它，
  // 与 evaluate.mjs 的 culprits(includeContext=false) 同口径。
  const ctxRows = await coverageReport(manifest, dir, {
    actions: ['nearEquipment'], minPos: 0, minNeg: 0, minSubjects: 1, minCameras: 1,
  });
  check('none / noArm 不给上下文动作记反例', ctxRows.rows[0].neg === 0,
    `neg=${ctxRows.rows[0].neg}`);
  await writeFile(path.join(dir, 'ctx.labels.json'),
    JSON.stringify({ segments: [{ action: '!nearEquipment', start: 0, end: 1000 }] }));
  const ctxNeg = await coverageReport({
    clips: [{ clip: 'a.frames.json', labels: 'ctx.labels.json', camera: 'front', subject: 'A', model: 'full' }],
  }, dir, { actions: ['nearEquipment'] });
  check('显式 !nearEquipment 才记反例', ctxNeg.rows[0].neg === 1, `neg=${ctxNeg.rows[0].neg}`);

  // 截断的 labels：不能静默当 0 统计（会让覆盖度凭空不足、以「未达标」收场）。
  await writeFile(path.join(dir, 'trunc.labels.json'), '{"segments":[{"action":"stand",');
  const broken = await coverageReport({
    clips: [{ clip: 'trunc.frames.json', labels: 'trunc.labels.json', camera: 'front', subject: 'A', model: 'full' }],
  }, dir, { actions: ['stand'] });
  check('截断的 labels 报成读取错误而不是 0 样本',
    broken.labelErrors.length === 1 && broken.rows[0].pos === 0 && broken.ok === false,
    JSON.stringify(broken.labelErrors));
  // 文件缺失交给 validateManifest 报，不重复算成 labels 解析错误。
  const missing = await coverageReport({
    clips: [{ clip: 'gone.frames.json', labels: 'gone.labels.json', camera: 'front', subject: 'A' }],
  }, dir, { actions: ['stand'] });
  check('缺文件不重复报解析错误', missing.labelErrors.length === 0);
}

// —— 3b. CLI 退出码（0 达标 / 1 文件有错 / 2 覆盖不足） --------------------
console.log('\n[3b] CLI 退出码');
{
  const { execFileSync } = await import('node:child_process');
  const cli = path.join(process.cwd(), 'web/test/manifest-check.mjs');
  const run = (...argv) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, ...argv],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { code: e.status, out: e.stdout || '', err: e.stderr || '' };
    }
  };
  const d = await mkdtemp(path.join(os.tmpdir(), 'pose-manifest-cli-'));
  try {
    const clipLabels = {
      segments: [
        { action: 'stand', start: 0, end: 500 },
        { action: 'none', start: 600, end: 900 },
      ],
    };
    for (const n of ['a', 'b']) {
      await writeFile(path.join(d, `${n}.frames.json`), '{"frames":[]}');
      await writeFile(path.join(d, `${n}.labels.json`), JSON.stringify(clipLabels));
    }
    const baseManifest = {
      version: 1,
      clips: [
        { clip: 'a.frames.json', labels: 'a.labels.json', camera: 'front', subject: 'A', lighting: 'front', model: 'full', fps: 30 },
        { clip: 'b.frames.json', labels: 'b.labels.json', camera: 'side', subject: 'B', lighting: 'back', model: 'lite', fps: 15 },
      ],
    };
    const mpath = path.join(d, 'manifest.json');
    await writeFile(mpath, JSON.stringify(baseManifest));

    const okRun = run('--manifest', mpath, '--actions', 'stand',
      '--min-pos', '1', '--min-neg', '1', '--min-subjects', '1', '--min-cameras', '1');
    check('达标 → 退出码 0', okRun.code === 0, `code=${okRun.code}`);

    const lowRun = run('--manifest', mpath, '--actions', 'stand');
    check('覆盖不足 → 退出码 2', lowRun.code === 2, `code=${lowRun.code}`);

    const bad = structuredClone(baseManifest);
    bad.clips[0].camera = 'top';
    const badPath = path.join(d, 'bad.json');
    await writeFile(badPath, JSON.stringify(bad));
    const badRun = run('--manifest', badPath, '--actions', 'stand');
    check('清单有错 → 退出码 1', badRun.code === 1, `code=${badRun.code}`);

    const truncPath = path.join(d, 'trunc.json');
    await writeFile(truncPath, JSON.stringify({
      version: 1,
      clips: [{ clip: 'a.frames.json', labels: 'trunc.labels.json', camera: 'front', subject: 'A', lighting: 'front', model: 'full', fps: 30 }],
    }));
    await writeFile(path.join(d, 'trunc.labels.json'), '{"segments":[{"action":"stand",');
    const truncRun = run('--manifest', truncPath, '--actions', 'stand',
      '--min-pos', '1', '--min-neg', '1', '--min-subjects', '1', '--min-cameras', '1');
    check('labels 截断 → 退出码 1（不是覆盖不足 2）', truncRun.code === 1, `code=${truncRun.code}`);

    const missRun = run('--manifest', path.join(d, 'nope.json'));
    check('清单不存在 → 退出码 1', missRun.code === 1 && /读不到或解析不了/.test(missRun.err || ''),
      `code=${missRun.code}`);

    // 未知动作名是 labels 内容错误，不能只在报告里列一行、仍然 exit 0。
    await writeFile(path.join(d, 'u.labels.json'), JSON.stringify({
      segments: [{ action: 'moonwalk', start: 0, end: 500 }],
    }));
    const uPath = path.join(d, 'unknown.json');
    await writeFile(uPath, JSON.stringify({
      version: 1,
      clips: [{ clip: 'a.frames.json', labels: 'u.labels.json', camera: 'front', subject: 'A', lighting: 'front', model: 'full', fps: 30 }],
    }));
    const uRun = run('--manifest', uPath, '--actions', 'stand',
      '--min-pos', '0', '--min-neg', '0', '--min-subjects', '0', '--min-cameras', '0');
    check('未知动作 → 退出码 1', uRun.code === 1 && /moonwalk/.test(uRun.out || ''),
      `code=${uRun.code} out=${(uRun.out || '').split('\n')[0]}`);
  } finally {
    await rm(d, { recursive: true, force: true }).catch(() => {});
  }
}

// —— 3. 清单骨架 ——
console.log('\n[3] buildManifestSkeleton');
{
  const skeleton = await buildManifestSkeleton(dir);
  check('扫到两份帧文件', skeleton.clips.length === 2, `n=${skeleton.clips.length}`);
  check('自动配对同名 labels', skeleton.clips.every((c) => c.labels && c.labels.endsWith('.labels.json')));
  check('元数据留空待填', skeleton.clips.every((c) => c.camera === null && c.fps === null));

  // 同一素材的 a.jsonl 与 a.frames.json 是两种导出：都列进清单会让覆盖度把同一份
  // labels 数两遍。骨架必须按 base 去重并记录被忽略的别名（与 eval/input.mjs 同口径）。
  const aliasDir = await mkdtemp(path.join(os.tmpdir(), 'pose-manifest-alias-'));
  try {
    await writeFile(path.join(aliasDir, 'x.jsonl'), '{"ts":0}\n');
    await writeFile(path.join(aliasDir, 'x.frames.json'), '{"frames":[]}');
    await writeFile(path.join(aliasDir, 'x.labels.json'), JSON.stringify(labels));
    const alias = await buildManifestSkeleton(aliasDir);
    check('同 base 帧别名只列一条', alias.clips.length === 1 && alias.clips[0].clip === 'x.jsonl',
      JSON.stringify(alias.clips.map((c) => c.clip)));
    check('被忽略的别名有记录', (alias.skipped || []).some((s) => /x\.frames\.json/.test(s)),
      JSON.stringify(alias.skipped));
  } finally {
    await rm(aliasDir, { recursive: true, force: true });
  }
}

await rm(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

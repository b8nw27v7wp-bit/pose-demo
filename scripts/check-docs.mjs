#!/usr/bin/env node
// check-docs.mjs — 文档与代码/实测数据的一致性检查（无网络、无浏览器、无模型）
//
// 用法：
//   node scripts/check-docs.mjs               # 含 npm test，统计真实用例数
//   node scripts/check-docs.mjs --skip-tests  # 只做静态检查（CI 在 npm test 之后跑这个）
//
// 检查项：
//   1. README「N 个注册动作」== ARM_ACTIONS.length
//   2. README「合计 N 项」== npm test 输出里行首空白后的 ok 行数（--skip-tests 时跳过）
//   3. web/accuracy.json 的 operating / near_equipment TP/FN/FP 与 README、docs/eval.md 一致
//   4. package.json test 脚本引用的每个 web/test/*.mjs 都存在
//   5. 叙述口径：已删除的动作/字段不得被写成「现役」
//   6. 文档内 markdown 相对链接不指向不存在的文件

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARM_ACTIONS } from '../web/js/actions.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_TESTS = process.argv.slice(2).includes('--skip-tests');

const rows = [];
let failed = false;

function read(rel) {
  return readFileSync(path.join(ROOT, rel), 'utf8');
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function add(name, status, expected, actual, note = '') {
  if (status === 'FAIL') failed = true;
  rows.push([name, status, String(expected), String(actual), note]);
}

const fmt = (m) => `${m.tp}/${m.fn}/${m.fp}`;

function metricOf(acc, key) {
  const a = acc?.actions?.[key];
  if (!a || !Number.isInteger(a.tp) || !Number.isInteger(a.fn) || !Number.isInteger(a.fp)) {
    return null;
  }
  return { tp: a.tp, fn: a.fn, fp: a.fp };
}

/** 文档里所有命中都必须等于期望值；至少要命中一处。 */
function checkNumbers(name, doc, re, expected) {
  const text = read(doc);
  const hits = [...text.matchAll(re)];
  if (hits.length === 0) {
    add(name, 'FAIL', `${doc} ${fmt(expected)}`, '未找到匹配');
    return;
  }
  const bad = hits.filter((m) => (
    Number(m[1]) !== expected.tp || Number(m[2]) !== expected.fn || Number(m[3]) !== expected.fp
  ));
  const actual = hits
    .map((m) => `${doc}:${lineOf(text, m.index)} ${m[1]}/${m[2]}/${m[3]}`)
    .join('；');
  add(
    name,
    bad.length ? 'FAIL' : 'OK',
    `${doc} ${fmt(expected)}`,
    actual,
    bad.length ? '数字与 web/accuracy.json 不一致' : '',
  );
}

// 1. 注册动作数
{
  const text = read('README.md');
  const hits = [...text.matchAll(/(\d+)\s*个注册动作/g)];
  const expected = ARM_ACTIONS.length;
  if (hits.length === 0) {
    add('README 注册动作数', 'FAIL', `${expected}（ARM_ACTIONS.length）`, '未找到「N 个注册动作」');
  } else {
    const bad = hits.filter((m) => Number(m[1]) !== expected);
    const actual = hits
      .map((m) => `${m[1]}（README.md:${lineOf(text, m.index)}）`)
      .join('；');
    add(
      'README 注册动作数',
      bad.length ? 'FAIL' : 'OK',
      `${expected}（ARM_ACTIONS.length）`,
      actual,
      bad.length ? 'README 的动作数已过期' : '',
    );
  }
}

// 2. 测试总数
{
  const text = read('README.md');
  const m = text.match(/合计\s*(\d+)\s*项/);
  if (!m) {
    add('README 测试总数', 'FAIL', '合计 N 项', '未找到「合计 N 项」');
  } else if (SKIP_TESTS) {
    add('README 测试总数', 'SKIP', m[1], '未运行 npm test', '--skip-tests');
  } else {
    const res = spawnSync('npm', ['test'], {
      cwd: ROOT,
      shell: true,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 15 * 60 * 1000,
    });
    if (res.error) {
      add('README 测试总数', 'FAIL', m[1], `npm test 无法启动：${res.error.message}`);
    } else {
      const output = res.stdout || '';
      const actual = (output.match(/^[ \t]+ok\b/gm) || []).length;
      const note = res.status === 0 ? '' : `npm test 退出码 ${res.status}`;
      add(
        'README 测试总数',
        res.status === 0 && actual === Number(m[1]) ? 'OK' : 'FAIL',
        `${m[1]}（README）`,
        `${actual}（npm test 输出中的 ok 行）`,
        note,
      );
    }
  }
}

// 3. 准确率数字（web/accuracy.json 被 gitignore，克隆/CI 上可能不存在）
{
  const accPath = path.join(ROOT, 'web/accuracy.json');
  if (!existsSync(accPath)) {
    add('准确率数字（operating/near）', 'SKIP', 'web/accuracy.json', '跳过（本机无 accuracy.json）');
  } else {
    let acc = null;
    try {
      acc = JSON.parse(readFileSync(accPath, 'utf8'));
    } catch (e) {
      add('准确率数字（operating/near）', 'FAIL', '可解析的 accuracy.json', `解析失败：${e.message}`);
    }
    if (acc) {
      const operating = metricOf(acc, 'operating');
      const near = metricOf(acc, 'near_equipment');

      if (!operating) {
        add('准确率 operating', 'SKIP', 'web/accuracy.json', '跳过（accuracy.json 无 operating 数据）');
      } else {
        checkNumbers(
          '准确率 operating（README）',
          'README.md',
          /\boperating\s+(\d+)\s*TP\s*\/\s*(\d+)\s*FN\s*\/\s*(\d+)\s*FP/g,
          operating,
        );
        checkNumbers(
          '准确率 operating（docs/eval.md）',
          'docs/eval.md',
          /\boperating\s+(\d+)\s*TP\s*\/\s*(\d+)\s*FN\s*\/\s*(\d+)\s*FP/g,
          operating,
        );
      }

      if (!near) {
        add('准确率 near_equipment', 'SKIP', 'web/accuracy.json', '跳过（accuracy.json 无 near_equipment 数据）');
      } else {
        // README 同时出现过 `near 5/1/2` 与 `near 5TP/1FN/2FP` 两种写法。
        checkNumbers(
          '准确率 near（README）',
          'README.md',
          /\bnear\s+(\d+)\s*(?:TP)?\s*\/\s*(\d+)\s*(?:FN)?\s*\/\s*(\d+)\s*(?:FP)?/g,
          near,
        );
        // docs/eval.md 第 85 行还留着 11-20 的旧记录 `near_equipment 4/2/3；`，
        // 只认后面跟 `（R ...` 的当前口径行，避免把历史记录当成现状。
        checkNumbers(
          '准确率 near_equipment（docs/eval.md）',
          'docs/eval.md',
          /\bnear_equipment\s+(\d+)\s*\/\s*(\d+)\s*\/\s*(\d+)\s*[（(]\s*R/g,
          near,
        );
      }
    }
  }
}

// 4. package.json test 脚本引用的测试文件
{
  let pkg = null;
  try {
    pkg = JSON.parse(read('package.json'));
  } catch (e) {
    add('test 脚本引用的文件', 'FAIL', '可解析的 package.json', `解析失败：${e.message}`);
  }
  if (pkg) {
    const script = pkg.scripts?.test || '';
    const files = [...new Set(
      [...script.matchAll(/\bweb\/test\/[A-Za-z0-9_.\-/]+\.mjs\b/g)].map((m) => m[0]),
    )];
    if (files.length === 0) {
      add('test 脚本引用的文件', 'FAIL', '至少 1 个 web/test/*.mjs', '脚本里未找到');
    } else {
      const missing = files.filter((f) => !existsSync(path.join(ROOT, f)));
      add(
        'test 脚本引用的文件',
        missing.length ? 'FAIL' : 'OK',
        `${files.length} 个文件都存在`,
        missing.length ? `缺少：${missing.join(', ')}` : `${files.length}/${files.length}`,
      );
    }
  }
}

// 5. 叙述口径：已删除的动作/字段不得被写成「现役」
//    引擎里这些信号已经不存在，文档再写「仍由信号层输出」「仍留在引擎里」就是硬矛盾。
{
  const docs = [
    'README.md', 'IDEA.md',
    'docs/signals.md', 'docs/eval.md', 'docs/frame-schema.md',
    'docs/data-collection.md', 'docs/multi-and-objects.md',
  ];
  const tokens = [
    'arm_front_', 'arm_front ', 'armFront', 'arm_side_', 'armSide',
    'on_hips', 'onHips', 'chest_height', 'wave_flips', 'wavingL', 'wavingR', 'reps.clap',
    'crossed', 'clap_', 'reps: { clap',
  ];
  const phrases = ['仍留在引擎里', '仍保留在引擎里', '历史数据仍可评估', '历史标签仍可评估', '仍由信号层输出'];
  const okCtx = /删除|下线|不再|未知|已无|报错|拒绝/;
  const bad = [];
  for (const d of docs) {
    const p = path.join(ROOT, d);
    if (!existsSync(p)) continue;
    readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
      for (const t of tokens) {
        if (line.includes(t) && !okCtx.test(line)) bad.push(`${d}:${i + 1}「${t}」`);
      }
      for (const ph of phrases) {
        if (line.includes(ph)) bad.push(`${d}:${i + 1}「${ph}」`);
      }
    });
  }
  add(
    '文档口径（已删动作不得写成现役）',
    bad.length ? 'FAIL' : 'OK',
    '0 处',
    bad.length ? bad.slice(0, 6).join('；') : '0 处',
    bad.length ? '这些字段/表述在引擎里已不存在' : '',
  );
}

// 6. 文档内 markdown 相对链接不指向不存在的文件
{
  const docFiles = readdirSync(path.join(ROOT, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`);
  const files = ['README.md', 'IDEA.md', 'PLAN.md', 'CHANGELOG.md', ...docFiles];
  const bad = [];
  let total = 0;
  for (const rel of files) {
    const text = read(rel);
    const dir = path.dirname(path.join(ROOT, rel));
    for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:|#)/i.test(target) || target.includes('://')) continue;
      total += 1;
      const clean = target.split('#')[0].split('?')[0];
      if (!clean) continue;
      if (!existsSync(path.resolve(dir, decodeURIComponent(clean)))) {
        bad.push(`${rel}:${lineOf(text, m.index)} → ${target}`);
      }
    }
  }
  add(
    '文档死链检查',
    bad.length ? 'FAIL' : 'OK',
    '0 处',
    bad.length ? bad.slice(0, 6).join('；') : `${total} 条相对链接全部有效`,
    bad.length ? '链接指向不存在的文件' : '',
  );
}

// 输出简表（按东亚宽字符算列宽，终端里中文不会把表挤歪）
function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    const wide = cp >= 0x1100 && (
      cp <= 0x115f || cp === 0x2329 || cp === 0x232a
      || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe30 && cp <= 0xfe6f)
      || (cp >= 0xff00 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6)
    );
    w += wide ? 2 : 1;
  }
  return w;
}

function pad(s, n) {
  return String(s) + ' '.repeat(Math.max(0, n - displayWidth(s)));
}

const header = ['检查项', '结果', '期望', '实际', '说明'];
const table = [header, ...rows];
const widths = header.map((_, i) => Math.max(...table.map((r) => displayWidth(r[i]))));
const border = `+${widths.map((w) => '-'.repeat(w + 2)).join('+')}+`;
console.log(border);
console.log(`| ${header.map((h, i) => pad(h, widths[i])).join(' | ')} |`);
console.log(border);
for (const r of rows) {
  console.log(`| ${r.map((c, i) => pad(c, widths[i])).join(' | ')} |`);
}
console.log(border);

const count = (s) => rows.filter((r) => r[1] === s).length;
console.log(`\n合计 ${rows.length} 项：OK ${count('OK')} / FAIL ${count('FAIL')} / SKIP ${count('SKIP')}`);
process.exit(failed ? 1 : 0);

// input.mjs — 评估器输入层：读帧/labels、目录配对、profile 加载。
// 从 evaluate.mjs 拆出（PLAN §19.9）；行为不变，evaluate.mjs 仍 re-export 公共读取函数。
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { stripBom } from '../frame-io.mjs';
import { profileParams, validateParams, profileName, paramsHash } from '../../js/params.js';

// —— 输入读取 -----------------------------------------------------------

/** 接受三种输入：Demo 导出（{frames}）、裸数组（frames）、JSONL（一行一条） */
function normalizeFrames(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.frames)) return raw.frames;
  if (raw && Array.isArray(raw.records)) return raw.records;
  throw new Error('无法识别的帧文件：需要 {frames:[...]}、[...] 或 JSONL');
}

// meta 行（首行）里对评估有意义的字段。profile_model 与数据实际 model 不一致时报告要警告。
const META_KEYS = [
  'schema', 'exported_at', 'kp_format', 'hand_kp_format',
  'model', 'delegate', 'hand_model', 'infer_fps',
  'profile', 'profile_model', 'params_hash', 'params',
  'fps', 'frame_count', 'log_limit', 'export_mode', 'objects',
];

function metaFrom(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  for (const k of META_KEYS) if (obj[k] !== undefined) out[k] = obj[k];
  return Object.keys(out).length ? out : null;
}

/** 数组上加一个非元素属性，调用方不用改签名就能拿到 meta（JSON.stringify 不会带它）。 */
function attachMeta(frames, meta) {
  if (meta) frames.meta = meta;
  return frames;
}

function parseJsonl(text) {
  // 导出常被 Windows 编辑器以「UTF-8 with BOM」另存；loadFrames 整体解析失败后会把
  // **原文**交到这里，首行带 U+FEFF 会让 JSON.parse 直接抛错，所以入口统一去 BOM。
  const objs = stripBom(text).split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
  // Demo 的 JSONL 首行是 meta（带 schema/exported_at、没有 persons）；
  // 其余的才是帧记录。整份都当帧会把 meta 喂给信号层。
  const metaRow = objs.find((o) => o && !Array.isArray(o.persons)
    && (o.schema !== undefined || o.frame_count !== undefined));
  const frames = objs.filter((o) => o && Array.isArray(o.persons));
  return attachMeta(frames, metaFrom(metaRow));
}

/**
 * 读帧文件。三种格式都要支持：
 *   Demo 导出 {frames:[...]} / 裸数组 [...] / JSONL（一行一条）
 * 判断依据是**整份文件能否解析成一个 JSON 值**，而不是首字符——
 * JSONL 的每行以 { 开头，只看首字符会把合法 JSONL 送进 JSON.parse 而抛异常。
 * 返回的数组带 `meta` 属性（有的话），报告用它回显数据出自哪套模型/阈值。
 */
export async function loadFrames(file) {
  const text = await readFile(file, 'utf8');
  const trimmed = stripBom(text).trim();
  if (!trimmed) throw new Error(`${file}: 空文件`);

  if (trimmed.startsWith('[')) {
    return normalizeFrames(JSON.parse(trimmed));
  }

  if (trimmed.startsWith('{')) {
    try {
      const raw = JSON.parse(trimmed);
      // 容器（{frames} / 裸数组 / {records}）优先
      if (Array.isArray(raw) || Array.isArray(raw?.frames) || Array.isArray(raw?.records)) {
        return attachMeta(normalizeFrames(raw), metaFrom(raw));
      }
      // 单条帧记录：必须真的像一帧（有 ts 或 persons）。真实导出的帧记录**没有**
      // 顶层 kp_format（kp_format 在 persons[] 里），之前把 kp_format 当必要条件，
      // 单帧 JSON 会被误报成「无法识别的帧文件」。只用结构判断，meta 行仍不会中招。
      if (raw && (Number.isFinite(raw.ts) || Array.isArray(raw.persons))) return [raw];
      const meta = metaFrom(raw);
      if (meta) return attachMeta([], meta);
      return attachMeta(normalizeFrames(raw), null);
    } catch (e) {
      // 整体解析失败但有多行 → 当 JSONL 处理
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length > 1) return parseJsonl(text);
      throw e;
    }
  }

  return parseJsonl(text);
}

async function loadLabels(file) {
  const raw = JSON.parse(stripBom(await readFile(file, 'utf8')));
  if (Array.isArray(raw)) return { segments: raw, clips: undefined };
  if (!Array.isArray(raw.segments)) throw new Error(`${file}: 缺少 segments 数组`);
  return raw;
}

// —— 目录配对与 profile ----------------------------------------------------

const isFrameName = (f) => /\.(frames\.)?(json|jsonl)$/i.test(f)
  && !/\.labels(\.draft)?\.json$/i.test(f)
  // manifest.json / report.json 是清单与报告，不是素材（docs/data-collection.md）
  && !/^manifest([._-].*)?\.json$/i.test(f)
  && !/^report([._-].*)?\.json$/i.test(f)
  // meta 是素材元信息，不是逐帧记录
  && !/\.meta\.json$/i.test(f);

const frameBaseOf = (f) => f
  .replace(/\.frames\.(json|jsonl)$/i, '')
  .replace(/\.(json|jsonl)$/i, '');

/** Windows 文件系统不区分大小写：配对键/去重键必须同口径，否则 a.jsonl 与 A.labels.json 配不上。 */
const caseFold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
const framePairKey = (dir, base) => `${caseFold(path.resolve(dir))}\0${caseFold(base)}`;

/** 同目录多个帧文件共用 base 时的取舍：优先当前 JSONL，其次旧 JSON。 */
const frameRank = (f) => {
  if (/\.jsonl$/i.test(f)) return 0;
  if (/\.frames\.json$/i.test(f)) return 1;
  return 2;
};

/**
 * 同一 base 只保留一个帧文件。a.jsonl 与 a.frames.json 是同一段素材的两种导出，
 * 都配上同一份 labels 会把每段重复计一次（评估器的 FP/FN 直接翻倍）。
 */
function pickUniqueFrames(names) {
  const byBase = new Map();
  for (const f of names) {
    const base = frameBaseOf(f);
    const key = caseFold(base);
    const prev = byBase.get(key);
    if (!prev) { byBase.set(key, f); continue; }
    const keep = frameRank(f) < frameRank(prev) ? f : prev;
    const drop = keep === f ? prev : f;
    byBase.set(key, keep);
    console.warn(`同目录多个帧文件共用 base「${base}」：用 ${keep}，忽略 ${drop}`);
  }
  return [...byBase.values()];
}

/**
 * 递归目录里只返回「labels + 同名帧」的配对。
 * 为什么只走 labels：eval-data 下还有 3GB 视频/训练图；按 labels 发现配对不需要读帧文件，
 * 也不会把没有标注的素材当成评估样本。没有同名帧的 label 会跳过并告警（常见于
 * `refuel/refuel-operating.labels.json` 这种父目录遗留副本，真正配对在 `refuel/eval/`）。
 */
async function labeledPairsFromDir(root) {
  const labels = [];
  const frames = new Map();
  const stack = [root];
  const seen = new Set();
  while (stack.length) {
    const d = stack.pop();
    const real = path.resolve(d);
    if (seen.has(real)) continue;
    seen.add(real);
    let entries;
    try {
      entries = await readdir(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name === 'node_modules' || e.name === '.git') continue;
        stack.push(path.join(d, e.name));
      } else if (e.isFile()) {
        if (/\.labels\.json$/i.test(e.name)) {
          labels.push(path.join(d, e.name));
        } else if (isFrameName(e.name)) {
          const key = framePairKey(real, frameBaseOf(e.name));
          const prev = frames.get(key);
          if (prev && frameRank(e.name) >= frameRank(path.basename(prev))) {
            console.warn(`同目录多个帧文件共用 base「${frameBaseOf(e.name)}」：用 ${prev}，忽略 ${path.join(d, e.name)}`);
          } else {
            if (prev) {
              console.warn(`同目录多个帧文件共用 base「${frameBaseOf(e.name)}」：用 ${path.join(d, e.name)}，忽略 ${prev}`);
            }
            frames.set(key, path.join(d, e.name));
          }
        }
      }
    }
  }
  const pairs = [];
  for (const labelPath of labels) {
    const dir = path.dirname(labelPath);
    const base = path.basename(labelPath).replace(/\.labels\.json$/i, '');
    const framePath = frames.get(framePairKey(dir, base));
    if (framePath) pairs.push({ frames: framePath, labels: labelPath });
    else console.warn(`跳过没有同名帧文件的 labels：${labelPath}`);
  }
  return pairs.sort((a, b) => a.frames.localeCompare(b.frames));
}

/**
 * @param {string} dir
 * @param {{recursive?:boolean}} opts recursive=true 时只返回有 labels 的配对；
 *        默认 false 保持旧行为（无 labels 的帧也返回，由调用方报「跳过评估」）。
 */
export async function pairsFromDir(dir, { recursive = false } = {}) {
  if (recursive) return labeledPairsFromDir(dir);
  const files = await readdir(dir);
  // 帧文件既可能是 .json（旧版 {frames} 容器）也可能是 .jsonl（当前导出格式）；
  // 排除 labels 与 autolabel 草稿，否则它们会被当成帧文件读进来。
  // 之前只认 .json，导致 README 里「导出 .jsonl 到 eval-data 再 --dir」的流程静默跳过全部素材。
  const pairs = [];
  for (const f of pickUniqueFrames(files.filter(isFrameName))) {
    const base = frameBaseOf(f);
    // Windows 大小写不同也要配上（文件系统本身不区分大小写，字符串精确比较会漏配）。
    const wantLabel = caseFold(`${base}.labels.json`);
    const labelName = files.find((l) => /\.labels\.json$/i.test(l) && caseFold(l) === wantLabel);
    if (labelName) pairs.push({ frames: path.join(dir, f), labels: path.join(dir, labelName) });
    else pairs.push({ frames: path.join(dir, f), labels: null });
  }
  return pairs.sort((a, b) => a.frames.localeCompare(b.frames));
}

async function readProfile(file) {
  const raw = JSON.parse(stripBom(await readFile(file, 'utf8')));
  const params = profileParams(raw);
  // 与页面同一套校验：非法组合在加载时报错，不要让它静默跑出一份「看着正常」的数字。
  validateParams(params);
  const name = profileName(raw, path.basename(file));
  return {
    file,
    name,
    label: `${name}（${file}）`,
    model: typeof raw.model === 'string' && raw.model ? raw.model : null,
    params,
    hash: paramsHash(params),
  };
}

const DEFAULT_PROFILE = {
  file: null, name: 'default', label: null, model: null, params: {}, hash: paramsHash({}),
};

/** 读素材与标注。帧只读一次：A/B 对比和灵敏度扫描都在内存里换参数重放。 */
async function loadPairs(args) {
  const dirs = Array.isArray(args.dirs) && args.dirs.length
    ? args.dirs
    : (args.dir ? [args.dir] : []);
  let pairs;
  if (dirs.length) {
    const lists = await Promise.all(dirs.map((d) => pairsFromDir(d, { recursive: args.recursive })));
    const seen = new Set();
    const seenLabels = new Set();
    pairs = [];
    for (const p of lists.flat()) {
      const key = caseFold(path.resolve(p.frames));
      if (seen.has(key)) continue;      // 重叠目录（如 eval-data 与其子目录）只算一次
      seen.add(key);
      // 同一份 labels 被多个帧文件配上（a.jsonl + a.frames.json，或大小写不同的别名）
      // 会把同一段素材重复计一次；labels 是真正的评估单元，按它去重。
      if (p.labels) {
        const lk = caseFold(path.resolve(p.labels));
        if (seenLabels.has(lk)) continue;
        seenLabels.add(lk);
      }
      pairs.push(p);
    }
  } else {
    pairs = [{ frames: args.input, labels: args.labels }];
  }
  if (!pairs.length) throw new Error('没有找到任何帧文件');
  const loaded = [];
  const seenNames = new Map();
  for (const pair of pairs) {
    const frames = await loadFrames(pair.frames);
    let labels = null;
    if (pair.labels) {
      labels = await loadLabels(pair.labels);
      if (!labels.name) labels.name = path.basename(pair.frames);
      // 同一段素材的不同 fps 导出（如 incoming/neg-eq 与 negative/eval）会被当成两段，
      // 把 FN/FP 重复计数。默认脚本已只指 incoming；递归到 eval-data 根目录时给出告警。
      const prev = seenNames.get(labels.name);
      if (prev) {
        if (!args.quiet) {
          console.warn(`⚠ 重复 clip 名「${labels.name}」：${prev} 与 ${pair.frames}；`
            + '同一素材的不同 fps 导出会重复计数，建议只保留一套');
        }
      } else {
        seenNames.set(labels.name, pair.frames);
      }
    } else if (!args.quiet) {
      console.error(`跳过评估（无 labels）：${pair.frames}`);
    }
    // 标注存在但帧为 0（空数组、只剩 meta 行的中断导出）：不能当 0 样本评估——
    // 每一段都会因为「没有帧」被判漏判，退出码 2 把数据的锅扣在模型上。
    if (labels && frames.length === 0) {
      throw new Error(`${pair.frames}: 有 labels 但帧文件为 0 帧（空导出或导出中断），无法评估`);
    }
    loaded.push({ path: pair.frames, frames, labels, meta: frames.meta || null });
  }
  return loaded;
}

export {
  readProfile, DEFAULT_PROFILE, loadPairs,
};

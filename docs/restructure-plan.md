# 项目整理计划（2026-12-22）

依据：2026-12-22 四路只读排查（文档 / 代码 / 工具链 / 历史遗留）+ 用户确认「按报告开始执行」。
主线（默认推荐口径，未另行确认前按此执行）：**通用姿态 Demo + 机场加油场景样例（refuel / pilot-panel）**。
回滚点：分支 `backup/pre-restructure-20261222`（与整理前 main 同一提交，可整体回退）。

## 目标结构

| 内容 | 整理后位置 |
|---|---|
| 对外契约：是什么 / 怎么跑 / 能识别什么 / 试点证据 / 已知限制 / 许可 | `README.md`（短版，约 150 行） |
| 详细机制与操作手册（原 README 全文，归档） | `docs/reference.md` |
| 愿景与交付范围 | `IDEA.md` |
| 文档索引 + 当前状态一页纸 | `PLAN.md`（约 60 行） |
| 设计：定位 / 架构 / 数据契约 / 选型 / 验收 / 风险 | `docs/design.md`（原 PLAN §0–§6、§8–§11） |
| 路线与待做计划 | `docs/roadmap.md`（原 PLAN §13、§16–§18、§20） |
| 落地记录与实测日志（按日期） | `CHANGELOG.md`（原 PLAN §7、§12、§14–§15、§19、§21–§22） |
| 数据契约 / 信号 / 评估 / 采集 / 许可 等 | `docs/frame-schema.md`、`docs/signals.md`、`docs/eval.md`、`docs/data-collection.md`、`docs/annotation-kit.md`、`docs/licensing.md` |
| 场景文档（加油设备检测 / 多人·物体·PPE / PPE 训练 / 开源素材） | `docs/equipment-detector.md`、`docs/multi-and-objects.md`、`docs/ppe-training.md`、`docs/open-datasets.md` |

删除：`docs/illustration-prompt.md`（旧 UI 插图提示词，仅被旧 README 引用；git 历史与 backup 分支可找回）。
编号约定：拆出的三份文档沿用原 `PLAN.md` 的 § 编号，旧引用 `PLAN §N` 按 `PLAN.md` 索引对照。

## 四步

### 第 1 步：文档收敛（纯文档，可整体回退）
- 拆分 `PLAN.md` → `docs/design.md` + `docs/roadmap.md` + `CHANGELOG.md` + 一页索引。
- 旧 `README.md` 全文归档到 `docs/reference.md`（顶部标注「归档，数字为历史值」），重写短版 `README.md`。
- 修口径冲突：`docs/eval.md` 的「当前 290 帧 TP3/FN3/FP3」与 583 帧 4/2/4 矛盾；README 动作清单与注册表对齐。
- 更新 `PLAN §N` 旧引用到新位置；删 `docs/illustration-prompt.md`。
- `scripts/check-docs.mjs`：新增 markdown 死链检查；CI 改跑全量（去掉 `--skip-tests`）。
- 验收：`npm test` 全绿；`node scripts/check-docs.mjs` 全 OK。

### 第 2 步：评估口径
- `package.json` 新增 `eval:real`（`eval-data/real-eval` + `refuel` 档 + `--allow-camera-mismatch`）；README/docs 写清两套口径的来源与用途。
- 修 `docs/eval.md` 内自相矛盾的帧数/数字；文档统一：pilot 数字（`npm run eval` / `accuracy`）= 开发集自评，`eval:real` = 真实素材回归基线。
- 验收：`npm run eval:real` 能跑、报告生成；`npm test` 与 `check-docs` 仍绿。

### 第 3 步：代码分层（增量，每步 `npm test` 全绿）
- 实验 profile 移到 `web/profiles/experiments/`（`refuel-strict`、`refuel-equipment-strict`、`refuel-equipment-oilsample`、`refuel-polygon`）。
- 加油专用信号从 `signals.js` 抽到 `web/js/scenarios/refuel/`（operating / nearEquipment / oilSample / drainSample），通用层只留原语。
- `app.js` 拆出 `input.js` / `export.js` / `ui.js`（按依赖顺序小步拆）。
- 小合并：`person-scale`+`tiles` → `pose` 侧；`headpose`+`bodyfacing` → `orientation`；`handroi`+`handformat`+`handshape` → `hands` 侧；`stats.js` 移到 `web/test/lib/`。
- 验收：每步 `npm test` + `check-docs` 全绿；页面级无头检查（需 serve.py）至少跑一次 headless-check。

### 第 4 步：工具与资产（半天）
- `clip-recognition` / `demo-record` / `pose-screenshots` / `refuel-sampling-suite` 归档到 `tools/browser/`，同步 `package.json`。
- `eval-data` 去重 labels、清理 `*.log` / `.tmp-long-720p.mp4`；`runs/` 一次性目录清理（保留文档引用目录）。
- `.venv-ppe`（1.2G）与根目录 `.pt`：待用户确认后处理（重训/转换时才需要）。
- 询证：是否删除已被 main 包含的本地分支（2026-12-24 已确认并删除全部 7 个）、是否 push main 的领先提交。

## 验收清单
- [x] `npm test` 全绿（2026-12-22 整理当时 1784 项；2026-12-24 RTMPose 合入后为 1879 项，见 `CHANGELOG.md` §27）
- [x] `node scripts/check-docs.mjs` 全 OK（9 项，含新增死链检查）
- [x] README ≤ 200 行（2026-12-22 整理时 117 行，2026-12-24 为 128 行），只留契约；PLAN.md 为索引（26 行）
- [x] `npm run eval:real` 可跑并产出报告
- [ ] 代码分层（第 3 步）逐项提交，每步测试绿 —— 部分完成（profile 归档 / stats 移动 / design §3），signals.js 与 app.js 拆分未做
- [x] 第 4 步归档/清理完成并记录（浏览器脚本 → tools/browser/、日志/tmp/pycache 清理）

## 执行记录

- **第 1 步 文档收敛**（`e93e1dd`）：`PLAN.md` 拆为 `docs/design.md`（406 行）+ `docs/roadmap.md`（1057 行）+ `CHANGELOG.md`（1352 行）+ `PLAN.md` 索引（26 行）；旧 README 归档 `docs/reference.md`（859 行），新 README 117 行；删 `docs/illustration-prompt.md`；修 `docs/eval.md` 的 290 帧旧句并改 `PLAN §N` 旧引用；`check-docs.mjs` 新增死链检查、CI 改跑全量。验证：`npm test` 1784 项全绿；`check-docs` 9/9 OK。
- **第 2 步 评估口径**（`cc3cdda`）：`package.json` 新增 `npm run eval:real`（实测 ~0.9s，exit 2 = 基线有已知失败段，属正常）；`docs/eval.md` 新增「两套口径」表。验证：`check-docs` 8 OK / 1 SKIP（`--skip-tests`）。
- **第 3 步 代码分层（部分）**（`1355a10`）：4 个实验 profile → `web/profiles/experiments/`；`stats.js` → `web/test/lib/stats.js`（改 2 个测试 import）；`docs/design.md` §3 改为现状结构并列出分层待改项。验证：`npm test` 1784 项全绿。
- **第 4 步 工具与资产（部分）**（本次提交）：4 个一次性浏览器脚本 → `tools/browser/`（`cdp.mjs` import 与 `HERE/../runs` 已改，`package.json` 同步）；删 `eval-data/*.log`、`eval-data/.tmp-long-720p.mp4`（42M）、`runs/*.log`、`__pycache__`。验证：`node --check` 通过、`npm test` 与 `check-docs` 绿。

## 未做与下一步（需确认或后续 session）
- `signals.js` 抽 `web/js/scenarios/refuel/`、`app.js` 拆 `input/export/ui`：大改，需 1784 项测试 + 页面级 headless 回归全跑；本轮未做，保留在待办。
- 小模块合并（headpose+bodyfacing → orientation 等）、死导出清理。
- eval-data labels 去重（24→14 份唯一 14 份）；`manifest.json` 缺失导致 `manifest-check` 空转。
- 本地分支 `backup/pre-cleanup-2026-12-07`、`backup/pre-merge-main`、`backup/pre-restructure-20261222`、`backup/pre-rtmpose-20261223`、`claude/rtmpose-model-replacement-audit-1d2fd3`、`fix/real-eval-thresholds-p0`、`wip/main-draft-2026-1127` 均已核验为 main 祖先（2026-12-24 逐分支 `git merge` 结果均为 already up-to-date），并已按用户确认全部删除（`git branch -d`，仅剩 `main`）；main 领先 origin（在 `6346a47`）若干提交，尚未 push。
- `.venv-ppe`（1.2G）与根目录 `.pt`（32M）是否删除（仅重训/转换时需要，可重建）。
- `eval-data/` 3.3G（`airport-refuel` 2.6G 素材库/切片，real-eval 引用，建议留；一次性旧产物已于 2026-12-24 清理，见下）。

## 2026-12-24 文档口径统一 + 分支合并（本轮）

- 以当前代码为基准统一各文档的模型/环境/数字口径：
  - 默认姿态模型：`index.html`/`pose-rtmpose.js` 为 `rtmpose-m`（`rtmpose-s` 可选，MediaPipe `full`/`heavy`/`lite` 对照）；手部仍是 MediaPipe HandLandmarker。
  - 安装步骤：`fetch:assets`（模型/MediaPipe WASM，约 173MB）之外需 `npm run fetch:ort`（onnxruntime-web 1.31.1，约 15MB；默认 RTMPose 与 PPE ONNX 需要）。
  - 已知限制/证据口径：pilot 与 real-eval 是两套素材/口径不合并；RTMPose 只有同机位 58s 演示片与 5 段 real-eval A/B，pilot 数字仍以 MediaPipe `full` 为准；头部朝向在 RTMPose 档不可用（`kp_head=null`）；RTMPose `params_hash` 按模型解析、评估报告头按 `profile.model` 解析的区别写进 `docs/frame-schema.md`/`docs/eval.md`。
  - 设计/路线/归档文档标注现状与历史值（`docs/design.md` §4、§8、§11；`docs/roadmap.md` 顶部；`docs/reference.md` 顶部；`IDEA.md` FPS；`docs/multi-and-objects.md` 多人后端与单人道补救；`docs/open-datasets.md` 基线档位；`docs/annotation-kit.md` 素材编码引用）。
- 分支：本地 7 个分支均为 main 祖先；逐一 `git merge` 均为 already up-to-date，经用户确认后已全部用 `git branch -d` 删除（现仅剩 `main`）。

## 2026-12-24 旧测试与临时产物清理（pose-demo + E 盘）

按「文档/代码是否引用」分类，保留证据与评估基线，删除未被引用的一次性产物（用户确认选「清理一次性产物」档）。

### 已删除（约 350MB）

- `runs/`（600M → 342M）：删 21 个一次性目录（`airport-smoke`、`b787-jar-demo-2026-11-26`、`b787-jar-full-2026-11-27`、`codec-demo-zhicha`、`detect`、`fix-verify-c919/zhicha`、`headpose-2026-11-19`、`headpose-probe-2026-11-19/b/c`、`light-tube-fp/gated/gated2`、`pose-test-*` 5 份、`refuel-sampling-suite-2026-11-19-headpose`、`smoke-startend`）与 7 个顶层文件（`analyze-*.mjs`、`diag-freeze.mjs`、`freeze-counts.txt`、`probe-no-fallback.json`、`b787-panel-348-363.mp4`）。
  - 保留文档引用证据：`b787-jar-demo-2026-11-26-r2`、`inspect`、`oil-sample-2026-11-11`（`build_ds.py` 训练来源）、`refuel-sampling-suite-2026-11-18`、`-gated`、`b787_jar-04m47s-06m01s.mp4`。
- `eval-data/refuel/`（59M → 7.4M）：删 `annot*/`、`dl/`、`frames/`、`profiles/` 及未引用根文件（日志、raw/frame-summary、旧报告、探测脚本）。保留 `oil-sample-demo.mp4`、`refuel-operating.jsonl`、`refuel-operating.labels.json`、`grabframes.mjs`、`make_sheets.py`、`eval/`。
- `eval-data/incoming/`（196M → 178M）：删未引用的 11 月旧导出/日志/扫描报告（`eq-failclosed-smoke`、`eval-*-2026-11-16.md`、`light-tube-fp/gated/gated2`、`mot17-*` 根副本、`oilsample-*`、`refuel-objects/p0-a`、`probe*.mjs` 等）、`sweep/`、`_inspect/` 中 18 个 11 月旧子目录（`a320_box`、`b787_jar`、`c919-av1`、`gc-av1`、`transformer_sample` 等，约 13M）。
  - 保留：583 帧 pilot 配对（`eq-check-2026-11-16.*` + `neg-eq/`）、`real-eval` 来源导出（`real-*.jsonl`）、RTMPose 12-22/23 审计产物（`b787-vcheck*`、`rtmpose-*`）、`_inspect/` 被引用项（`lbl-*`、`backup-before-rtm-thresholds/`、`rtmpose-check/`、12-22/23 `b787-vcheck*` 目录与全部脚本/日志）以及 `drafts/`。
- E 盘：删 `E:\tmp` 中 11 个 pose 残留（约 16M：`pose-ui.png`、`e2e.jsonl`、`base.json`、`eff0.tflite`、`helmet-crops.png`、`p.html`、`m.bin`、`r.bin`、`v.webm`、`mmpose-tree.json`、`readme.tmp`）；删仓库内 `.claude/worktrees/rtmpose-model-replacement-audit-1d2fd3`（空目录）与根 `__pycache__/`。
  - 保留：`E:\airport-refueling-assets`（1.3G 素材包，`eval-data/airport-refuel/INDEX.md` 引用）、`E:\airport-refuel-compliance`、`E:\tmp` 中其他项目文件。

### 未动（需另行确认）

- `.venv-ppe`（1.2G）、根目录 `yolov8n.pt`（6.3M）/`yolov8s-worldv2.pt`（25M）、`eval-data/airport-refuel/slice/`（2.3G，切片/抽帧派生物）：可再生，但重训/切片前需重建。

### 验证

- `npm test` 全绿（1879 项，exit 0）；`node scripts/check-docs.mjs` 9/9 OK。
- `npm run eval`：9 段 / 583 帧，`operating` 4/2/4、`nearEquipment` 5/1/2（与清理前一致；exit 2 为有失败段的正常返回）。
- `npm run eval:real`：5 段 / 765 帧，`operating` 4/0/4、`nearEquipment` 3/2/0、`crouch` 2/0/0、`drainSample` 1/1/0（与 12-22 基线一致；exit 2 正常）。

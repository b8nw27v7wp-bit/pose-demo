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
- 询证：是否删除 4 个已被 main 包含的本地分支、是否 push main 的 4 个领先提交。

## 验收清单
- [ ] `npm test` 全绿（1784 项）
- [ ] `node scripts/check-docs.mjs` 全 OK（含新增死链检查）
- [ ] README ≤ 200 行，只留契约；PLAN.md 为索引
- [ ] `npm run eval:real` 可跑并产出报告
- [ ] 代码分层（第 3 步）逐项提交，每步测试绿
- [ ] 第 4 步归档/清理完成并记录

## 执行记录
（执行时更新到本文件底部；每步一条：日期 / 提交 hash / 验证结果）

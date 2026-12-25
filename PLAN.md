# PLAN.md — 索引（2026-12-22 拆分）

原 `PLAN.md`（2760 行）把设计、路线、落地日志混写在一起；2026-12-22 起拆为三份，本文件只做索引。
旧引用 `PLAN §N` 的对照：§0–§6、§8–§11 → `docs/design.md`；§13、§16–§18、§20 → `docs/roadmap.md`；§7、§12、§14、§15、§19、§21、§22 → `CHANGELOG.md`。

## 找什么去哪里

| 想找 | 文件 |
|---|---|
| 对外契约（能识别什么 / 怎么跑 / 试点证据 / 已知限制） | [`README.md`](README.md) |
| 愿景与交付范围 | [`IDEA.md`](IDEA.md) |
| 设计：定位、架构、数据契约、技术选型、验收指标、风险 | [`docs/design.md`](docs/design.md) |
| 路线与待做计划（含两线补全计划、评估器审查计划原文） | [`docs/roadmap.md`](docs/roadmap.md) |
| 落地记录与实测日志（按日期，保留原 § 编号） | [`CHANGELOG.md`](CHANGELOG.md) |
| 详细机制与操作手册（原 README 全文归档，数字为历史值） | [`docs/reference.md`](docs/reference.md) |
| 数据契约 / 信号定义 / 评估口径 | [`docs/frame-schema.md`](docs/frame-schema.md)、[`docs/signals.md`](docs/signals.md)、[`docs/eval.md`](docs/eval.md) |
| 采集 / 标注 / 许可 | [`docs/data-collection.md`](docs/data-collection.md)、[`docs/annotation-kit.md`](docs/annotation-kit.md)、[`docs/licensing.md`](docs/licensing.md) |
| 场景：加油设备检测 / 多人·物体·PPE / PPE 训练 / 开源素材 | [`docs/equipment-detector.md`](docs/equipment-detector.md)、[`docs/multi-and-objects.md`](docs/multi-and-objects.md)、[`docs/ppe-training.md`](docs/ppe-training.md)、[`docs/open-datasets.md`](docs/open-datasets.md) |
| 本次整理计划与执行记录 | [`docs/restructure-plan.md`](docs/restructure-plan.md) |

## 当前状态（2026-12-25）

- **主线**：通用姿态 Demo（浏览器，纯静态）+ 机场加油场景样例（`refuel` / `pilot-panel` 档）。
- **已实现**：浏览器端感知（默认姿态后端 RTMPose `rtmpose-m`/`rtmpose-s`，MediaPipe `full`/`heavy`/`lite` 保留对照；手部 / 物体 / PPE）、信号层与动作层（`web/js/actions.js` 注册表：11 个注册动作 + 5 姿态 + 1 计数 + 8 手势）、多人跟踪、头部/人体朝向（头部朝向需 MediaPipe 档；RTMPose 默认档 `kp_head=null` 时为不可用）、离线评估与采集工具链（`web/test/`、`scripts/`）。RTMPose 落地与实测见 `CHANGELOG.md` §24–§31；review 遗留 O7–O11 见 `docs/roadmap.md`「RTMPose review 遗留」。
- **未实现**：Python 服务端引擎、YAML 规则 DSL、服务端模型 adapter（见 `docs/roadmap.md` 顶部与 `IDEA.md`；浏览器端 RTMPose 后端已接入）。
- **标注证据（两套，口径不同不合并）**：`eval-data/incoming` 583 帧 pilot（`npm run eval`，operating 4/2/4、near 5/1/2，n<20，页面准确率口径）；真实素材回归基线 `eval-data/real-eval`（5 段人工标注 / 765 帧，`npm run eval:real`）。pilot 口径数字仍以 MediaPipe `full` 为准，RTMPose A/B 记录见 `CHANGELOG.md` §25；对外口径见 `README.md`「试点范围与当前证据」。

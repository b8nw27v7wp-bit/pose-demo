# 路线与待做计划（原 PLAN.md §13、§16–§18、§20）

> 2026-12-22 自 `PLAN.md` 拆出，保留原 § 编号。以下是 2026-10-29 ~ 12-01 期间写的计划原文，
> 部分已完成或已过时：**现状看 `README.md`，落地记录看 `CHANGELOG.md`**。

## 当前未完成（2026-12-25 摘要）

- **引擎侧**：Python 服务端引擎、YAML 规则 DSL、服务端模型 adapter 均未实现；当前动作判定是 `web/js/actions.js` 的代码规则 + profile 阈值（`web/profiles/*.json`）。
- **感知现状**：浏览器默认姿态后端已由 MediaPipe `full` 换为 RTMPose（`rtmpose-m` / `rtmpose-s`，RTMDet-nano 人框 + body7 SimCC COCO-17，onnxruntime-web WASM，纯 2D 无 `worldLandmarks`）；MediaPipe `full`/`heavy`/`lite` 保留对照，手部/物体/PPE 仍是 MediaPipe 或自训 ONNX。RTMPose 只在一段同机位 58s 演示片与 5 段 real-eval 上做过 A/B，跨机位/换人未校准；`pilot-panel` 数字仍以 MediaPipe `full` 为准（`CHANGELOG.md` §24–§27、`docs/eval.md`）。
- **数据**：按 `docs/data-collection.md` 补 2 人 × 2 机位、每动作 ≥40 正 / 20 反；手势、头姿、油样取样、放油取样仍无实拍准确率；`arm_raised` / `arms_open` / `hand_head` / `point` / `oil_sample` 在 RTMPose 下没有实拍正例段。
- **评估**：`eval-data/real-eval`（5 段人工标注 / 765 帧）作真实素材回归基线（`npm run eval:real`），样本仍少（n<20），未进 CI；多人 PPE 事件未接主报告。
- **页面/设备**：摄像头实时路径无自动化；RTMPose 浏览器播放仅约 3.4（m）/ 6.4（s）FPS，远低于 MediaPipe `full` ≈26 FPS；3 人以上 / 交叉遮挡的跟踪稳定性无数据；PPE 冒烟模型与设备检测器精度不足以考核。
- **文档**：`docs/reference.md` 是旧 README 全文归档（数字与路径为历史值）；对外口径以 `README.md` 为准。
- **RTMPose review 遗留 O7–O11**：见下节。

### RTMPose review 遗留（2026-12-25 自 `docs/rtmpose-open-issues-handoff.md` 迁入；原交接单已删除）

O1–O6 已闭环（`CHANGELOG.md` §30），C 类注释/少传参清理已做（§31）。以下项仍未动：

- **O7 单人/多人各持一份 ONNX session（内存翻倍）**：`web/js/pose.js` 的 `createEstimator`（`poseSlot`）与 `createMultiEstimator`（`multiSlot`）各自 `createRtmposeEstimator`，各建一份 `rtmdet_nano_person` + `rtmpose_*_body7` session。开 `multiOn` 且就绪后主循环只用 `multiSlot`，`poseSlot` 的 session 仍常驻（切回单人时复用，不重新下载）。可选改法：① 开多人并就绪时 `closeEstimator()` 释放单人 slot（保留 `activeModel/activeDelegate` 供录制导出，不要走会 `resetRuntime` 的路径），关多人时 `ensureEstimator()` 重建；注意 `closeEstimator()` 会推 `poseSlot.epoch` 并 `resetState`，需验证 `estimatorReady` 与在途帧。② 在 `RtmposeEstimator` 内把单人 EMA `prevBoxes` 与多人状态分开，并共享底层 `detSession/poseSession`（改动面大）。动手前先测 WASM 实际内存并与用户确认。
- **O8 手部归属 / ROI 补检的腕可见度 0.3 写死**：`web/js/multi.js` 的 `nearestHandSide`、腕点收集、`assignHands`（`w[2] >= 0.3`）与 `web/js/handroi.js` 的 `nearestWristSide`/`wristsToRetry` 默认 `visMin = 0.3`。profile 改 `signals.visMin` 时信号层生效、这三处不生效（当前默认两边都是 0.3，未暴露）。最小改法：`assignHands` 增加 `visMin = 0.3` 选项并在调用处传生效 `visMin`；离线 `fallbackHandsByTrack`/`gripHandsForSingle` 用 `resolveParamsForModel` 后的 `params.signals.visMin`。红线：默认 0.3 下既有单测与 MP pilot 指标不变。
- **O9 运行时只校验 ONNX 输出形状，不校验 sha256 / sidecar**：`docs/licensing.md:66` 已声明；`web/js/pose-rtmpose.js` 自检只查 `dets` 末维 5、SimCC `K === 17`；sha256 只在 `scripts/fetch-assets.py`（`scripts/assets.lock.json`）核对。建议：① `create()` 时 fetch 同目录 `.onnx.json` sidecar（几 KB），核对 `inputW/inputH` 与 `sha256` 字段存在；② 完整 sha256 自检做成手动入口（如 `npm run check:assets`），不进切模型热路径。
- **O10 跨帧多个 `track_id` 但从未同帧多人的旧导出，离线按单人回放**：`web/test/eval/replay.mjs` 的 `multiTrack` 只看某帧 `ps.length > 1` 或 `meta.export_mode === 'multi'`，没看 `trackIds.size > 1`。页面单人导出恒为 track 0、多人导出必带 `export_mode: 'multi'`，现实触发面窄（外部拼接/历史异常导出）。若要做：先扫 `eval-data/` 现有 `.jsonl` 是否存在此类文件；加 `trackIds.size > 1` 会改变历史 MP 导出的评估口径，需先跑基线。
- **O11 `accuracyStale` 仍用 `.some()`**：`web/js/accuracy.js` 的 `report.models.some(...)`，混合模型报告可能漏判过期（现报告由 `accuracy-report.mjs` 生成、只含单一模型，影响小）。统一改为 `.every()` 并在 `web/test/accuracy-test.mjs` 加混合 `models` 部分匹配断言。

---

## 13. 后续完善计划（2026-10-29）

本节回答一个问题：**在 Demo、参数层、评估器都已落地的前提下，下一步该按什么顺序把"动作判得准"这件事做实。**

### 13.1 先校准现状：文档与代码的偏差

写计划前逐项核对了一遍（`git log` 到 `bbf57fe`，工作区干净），以下是与既有记载不一致的地方。**计划以实际代码为准，不以旧文档为准。**（下表是写计划时的快照，R0/R1 落地后的变化见 §13.2.1）

| 项 | 文档记载 | 实际 | 影响 |
|---|---|---|---|
| 单测数 | §12.3.1 写 78，§12.6 写 111，README 前后写 78+14 与 78+21 | 写计划时 `logic-test` **120**、`eval-test` **34**（R1 后 141）。**本行是快照**，当前实际值见 §13.2.1 末尾 | 旧的通过数不能当回归基线，以 §13.2.1 的实际值为准 |
| `worldLandmarks`（3D）使用面 | §4.1 / §12.6 强调它是抗视角的关键 | **写计划时的快照**：当时只用在抬臂角/举手/双手高举。R3 代码已落地（2026-10-29），默认 `angles`/`uprightness` 已切 3D，`leg_vertical`/距离比值仍留 2D 等 R4 重拟合（见 §13.2.1） | 3D 已全面接入，但**没有 R2 实拍数据验证 3D 是否真的更好** |
| 评估报告 | §12.4 要求"混淆矩阵 + 失败样本截图" | `evaluate.mjs` 只有每动作 recall/precision/countErr，**无混淆矩阵、无失败区间、无按机位分组、无样本量** | 报告能告诉你"错了"，不能告诉你"哪种情况错" |
| 手势评估 | §7.3 交付了 8 种手势 | 评估器只能标姿态/手臂 flag/计数，**手势完全不可度量**，`none` 段也不统计手势误报 | 手势准确率目前是 0 个数字 |
| 负例标注 | `docs/eval.md` 建议"站着没叉腰 → 标 `none` 或额外标一段 `onHips` 反例" | `none` 的语义是"**姿态和手臂都不得出现**"；而 `onHips` 段按实现是**期望成立**，不是反例 | 照文档做会得到相反结果；手臂 precision 在站着的人身上几乎无法干净测量 |
| 计数误报 | `none` 段用于量误报 | `none` 只检查姿态和手臂 flag，**不含 rep 增量** | 标注段之外的乱计数不可见 |
| 阈值与模型档位 | `params.js` 只有一套阈值 | 导出 meta **不含 `model`/`delegate`**，而默认是 lite、`full` 更准（**已修**：meta 记录 model/delegate/profile_model；2026-11-02 起默认改为 full，新增 heavy） | 各档关键点噪声不同，用一个档位拟合的阈值拿到另一个档位可能失效 |
| profile | §3 规划 fitness / fall / workstation | 只有 `web/profiles/fitness.json`，且内容与默认值几乎相同 | 尚无第二个场景验证"通用" |
| `engine/` | §3 / §7 规划 Python 引擎 | 不存在 | P2 未开工 |
| 评估素材 | `eval-data/` | 只有 `make-sample.mjs` 的合成样例，**零实拍** | 这正是 §12.2 根因 #1，从提出到现在一直没变 |

**三条结论**

1. **瓶颈不是算法，是尺子。** 在拿到实拍数据之前，任何信号改造都只能证明"按设计跑通"，不能证明"变准了"。这与 §12.6 的判断一致。
2. **但现有的尺子还不够用。** 直接开拍会采到一批"事后无法出结论"的数据：没有混淆矩阵就分不清是漏判还是串判，没有反例语法就量不了 precision，没有 `model` 字段就复现不了。**所以先修尺子，再采数据。**
3. **3D 只兑现了一小部分，是本轮性价比最高的算法改动**，但必须用数据验证它是否真的比 2D 好 —— MediaPipe 的 world 坐标是估计值，不是真值。

### 13.2 路线总览

编号 R（Round），依赖关系写死；**没写"已完成"的一律未开始**。工期是单人工作日估算。

| 阶段 | 内容 | 依赖 | 工期 | 产出 | 退出条件 | 状态 |
|---|---|---|---|---|---|---|
| **R0** | 契约与口径修补 | — | 0.5 d | 导出 meta 带 `model/delegate`；labels 支持 `camera/subject/expect`；测试计数统一 | 旧数据仍能读；单测全绿 | ✅ 2026-10-29 |
| **R1** | 评估器成熟化 | R0 | 2~3 d | 负例语法、计数误报归因、失败区间、姿态混淆矩阵与手臂共现、分组统计与 Wilson 区间、A/B 对比、`--autolabel`、CI 门槛、灵敏度扫描、事件时延与抖动 | 用合成样例能跑出完整报告；故意标错能被判失败 | ✅ 2026-10-29 |
| **R2** | 采集与标注 | R1 | 1 d 工具 + 人出镜 | `docs/data-collection.md`、`manifest.json`、`--autolabel` 预标注 | 每动作 ≥40 正例、≥20 反例，≥2 人、≥2 机位 | 🟡 工具链✅ / 实拍⏳ |
| **R3** | 3D 信号全面化 | R0 | 2~3 d | knee/hip/elbow 3D、uprightness/leg_vertical 3D、world 尺度、骨骼长度一致性 | 同一动作正面/侧面分布重合度可量化；单测覆盖新分支 | 🟡 代码✅ / 数据验收⏳ |
| **R4** | 阈值拟合 + 灵敏度 | R2, R3 | 1~2 d | `fitness-fit.json`、灵敏度表、LOSO 结果 | 每动作 recall ≥0.9 / precision ≥0.85（计数 ≤1/20） | 🟡 工具✅ / 实拍拟合⏳ |
| **R5** | 个体基线校准 | R4 | 1~2 d | "校准"按钮 + baseline 存取 + 评估支持 | 同一人校准后指标不降、他人不劣化超过 5% | ⏳ |
| **R6** | 难例闭环 | R1 | 1 d | "判错了"按钮 → 帧片段导出 | 新难例能直接进 `eval-data` 复跑 | 🟡 工具链✅ / 实拍闭环⏳ |
| **R7** | 手势评估与手-人归属 | R1 | 1~2 d | 手势 recall/precision、`unknown` 弃权率、多人归属规则 | 每种手势有独立数字 | 🟡 代码✅ / 实拍数字⏳ |
| **R8** | 场景 profile | R4 | 3~5 d | fall / workstation 两个 profile | 各自在实拍上跑通，误报来源可解释 | ⏳ |
| **R9** | Python 引擎 + 双端一致性 | R3, R4 | 1~2 周 | 离线视频 → 事件 JSONL；golden vectors | 同一视频两端事件起止差 <200 ms | ⏳ |
| **R10** | 多人跟踪 / 序列模型（可选） | R4 | 1~2 周 | person detector + 逐人推理 + ByteTrack；或 ST-GCN++ 插件 | 仅在 R4 后仍不达标时才做 | ⏳ |

**为什么是这个顺序**

- R0/R1 在 R2 之前：标注是人工成本最高的一环，只做一次就要一次做对。报告字段定不下来，采回来的数据事后没法归因。
- R2 与 R3 可以并行：帧导出里已经带 `kp_world`，**先采的数据可以在新信号上重放**，不必重拍（`evaluate.mjs` 的 `replay()` 就是为此设计的）。所以人一有空就开拍，算法侧同时改。
- R4 必须在 R2 + R3 之后：阈值是从数据里取分位，不是拍脑袋；而信号定义变了，旧阈值就作废。
- R9 必须在 R4 之后：引擎是"同一套定义的第二个实现"，信号层还在变的时候移植，等于把返工做两遍。
- R10 放最后：多人跟踪和序列模型都会让系统复杂度翻倍，而当前单人阈值都还没拟合。

### 13.2.1 进度记录

#### R0 · 契约与口径修补（2026-10-29）✅

| 项 | 落地 |
|---|---|
| 导出 meta | 新增 `model` / `delegate` / `hand_model` / `infer_fps` / `profile_model` / `params_hash` |
| `params_hash` | `params.js` 的 `paramsHash()`：`resolveParams` → 键排序序列化 → FNV-1a；键顺序无关，改一个值就变 |
| profile 的 model | `fitness.json` 声明 `"model": "lite"`；页面加载后档位不一致时 profile 标签标黄并在状态栏提示 |
| 评估侧 | `loadFrames` 把首行 meta 收进 `frames.meta`；报告回显数据模型，profile 与数据档位不一致时警告 |
| labels 元数据 | `camera` / `subject` / `lighting` / `note` / `expect` 进入评估结果并在报告逐段回显 |
| 文档 | `docs/frame-schema.md` 增补 meta 字段表；README 测试计数改为实际值 |

#### R1 前四项（2026-10-29）✅

| 能力 | 落地 | 单测 |
|---|---|---|
| 负例语法 | `"!动作"` / `expect:false`；新增 `noArm`（姿态不限、但不许有手臂动作）；`none` 仍是「姿态和手臂都不许出现」 | [11] 12 项 |
| 计数误报归因 | `!squat` 的增量、`none` 窗口内的计数增量 → 记为该动作的 FP；手臂反例不替计数背锅 | [12] 5 项 |
| 失败区间 | 每个失败段带帧号、视频秒/相对秒、关键信号 min/中位/max；漏判记 `observed`（当时判成了什么），误报记 `falseAlarms`（被谁抢占）；报告新增失败区间表 | [13] 6 项 |
| `--autolabel` | `--input a.jsonl --autolabel [--out]`：按当前规则生成**正例草稿**（姿态/手臂/计数周期，合并 500 ms、丢弃 <300 ms），草稿自评全通过 | [14] 5 项 |

**顺带修掉的真 bug**：`--dir` 的帧文件只认 `.json`，不认当前导出格式 `.jsonl`，
导致 README 里「导出 `.jsonl` 到 eval-data 再 `--dir` 打分」的流程会静默跳过全部素材。
现在两种后缀都认，`*.labels.draft.json` 不会被当成帧文件（新增 [16] 3 项覆盖）。

**测试**：120 逻辑 + 81 评估器 = **201 全绿**（当时；本轮结束为 261，见下）。

#### R1 后五项（2026-10-29）✅

| 能力 | 落地 | 单测 |
|---|---|---|
| 混淆矩阵 | 姿态做**帧级混淆矩阵**（行=标注、列=判定、含行召回）；`none` 段真值为 none，`!姿态` 不参与，重叠标注记为冲突并跳过。手臂多标签，改出**共现矩阵** | [19] 9 项 |
| 分组统计 | 按 labels 的 `camera` / `subject` 分组汇总；跨组退化只统计有名字的组，`(未标注)` 不参与极差 | [20] 6 项 |
| Wilson 区间 | 每行 recall/precision 带 95% 区间与样本量 n（recall 用 TP+FN、precision 用 TP+FP）；n=0 给 null | [17][18] 10 项 |
| profile A/B | `--compare A.json B.json`：帧只读一次、换参数重放两遍，输出 Δ = B−A、两套参数指纹、判定发生变化的段 | [21][22] 9 项 |
| CI 门槛 | `--min-recall` / `--min-precision` / `--max-count-err` / `--baseline` / `--max-drop`；未达标退出码 2；只判定有数据的动作 | [20][22] 6 项 |
| 灵敏度扫描 | `--sweep <a.b.c>`：±10%/±20%，整数取整去重，只列指标变化的动作；`--sweep-actions` 可指定动作 | [21][22] 6 项 |

**测试**：120 逻辑 + 129 评估器 = **249 全绿**（当时）。

#### R1 收尾（2026-10-29）✅

| 能力 | 落地 | 单测 |
|---|---|---|
| 事件时延 | 正例段「标签起点 → 首次判定为真」的毫秒数，段开始时已成立记 0；按动作聚合中位/P95/最大 | [23] 6 项 |
| 抖动 | 动作 off→on 次数 ÷ 已标注素材总分钟数；与标注无关，未标注动作也能看 | [23] 5 项 |
| 报告 | 新增 `## 事件时延与抖动` 一节；JSON 的 `temporal` 字段；A/B 两侧都带 | [22][23] 3 项 |

**顺带修掉的真 bug**：`activeRanges()` 在默认 `mergeMs=0` 时把每个连续 on 帧都拆成一个区间——
判定只做 overlap 所以看不出来，但「翻转次数」会直接失真（静立 6 秒算出 56 次）。
现在连续 on 永远合并，off 间隙 ≤ `mergeMs` 才接回去；这也让 autolabel 的 500ms 合并**真正生效**
（之前它只合并连续帧，并没有跨过短间隙）。

**测试**：120 逻辑 + 141 评估器 = **261 全绿**（当时；本轮结束为 521，见下）。

**R1 状态**：11/11 全部落地。R3 的代码、R2/R6 的工具链与 R7 的评估口径已在 2026-10-29 落地，见下一节。

#### R3 代码 / R2·R6 工具链 / R7 评估 / 审核修复（2026-10-29）

| 项 | 落地 | 测试 |
|---|---|---|
| R3 信号 | 3D 膝/肘/髋角、3D 直立度、`scale_world`、骨骼长度一致性、角速度、短时遮挡外推、自适应周期；`leg_vertical` 与距离比值的 3D 版并行导出但默认不切（等 R4 重拟合） | logic-test 覆盖；`signal-compare.mjs` 做 2D/3D 跨机位重合度 |
| R2 工具链 | `docs/data-collection.md`、`manifest-check.mjs`（校验 + 覆盖度 + `--init`）、`autolabel.mjs`、`--autolabel` | 17 自动标注 + 21 清单 |
| R6 工具链 | 页面「判错了」→ 前 3s + 后 2s 帧 + 草稿 label；`--timeline` 辅助标注 | 46 难例（含 `!动作` / `noArm` 反例导出与尾部锚点） |
| 审核 P0-1 | `replay()` 把每帧 `hands` 传给 `ActionEngine`：`reaching`/`carrying`/`pointing`/`grasp` 不再恒为 false | eval-test [24] |
| 审核 P0-2 | 动作注册表收敛到 `js/actions.js`（`ACTION_CATALOG`/`ARM_ACTIONS[].flag`/`REP_ACTIONS`），评估器、自动标注、清单、难例、`--timeline` 全部派生 | 四个工具各有一致性断言 |
| 审核 P1-1 | 计数误差改为「每 20 次」；多算一倍/完全漏数不再以 1.0 通过 `--max-count-err 1` | eval-test [25] |
| 审核 P1-3 | `video_time` 回绕：页面停止记录；`resolveRange` 拒绝秒数标注；自动标注/信号对比退回 `ts` | eval-test [26] |
| 审核 P1-4 | 难例下拉增加 `!动作` / `noArm`；单动作误报可直接回流 | 41 难例 → P1-5 后 44 |
| 复核 P1-5 | 单次播放的两个时序回退：① 视频先暂停等首帧推理完成再播放（3 秒素材从 2~23 帧变为 44 帧）；② 播放结束 3 秒后点「判错了」锚到最后记录帧，不再报「窗口内没有帧」 | logic-test 注册表 flag 一致；hardcase-test 尾部锚点；headless-check 实测通过 |
| R7 评估 | labels 支持 `gesture` 段（`hand` + `shape`）；每种手势的帧级 recall/precision、弃权率（unknown/侧对/未归属/未检出）、手-人归属率；`none` 段的手势误报计入 FP；`--min-gesture-recall` / `--max-gesture-abstain` | eval-test [27]；手势不进 `--fit`/`--sweep`/`--compare` |

**测试**：180 逻辑 + 257 评估器 + 46 难例 + 17 自动标注 + 21 清单 = **521 全绿**。

#### R4 工具 / 复核修复（2026-10-30）

| 项 | 落地 | 测试 |
|---|---|---|
| R4 分位 → profile | `--fit --fit-out <file> --margin R`：只翻译有信号来源、方向明确的阈值（姿态门限、squat/pushup/clap 计数、抬臂/伸手、计数门控）；`down >= up` / `kneeGt >= kneeLt` 整对跳过并告警；`onHips/head/carry` 与有符号方位角保持人工 | eval-test [28] |
| R4 LOSO | `--loso` 按 `labels.subject` 留一人：训练集拟合 → 留出者重放 → 报 Δ = 留出 − 训练；`--max-loso-drop R` 进门槛（退出码 2）；缺 `subject` 或只有 1 人时明确报错 | eval-test [28]（含退化构造） |
| R4 帧率敏感性 | `--resample <fps>` 等间隔抽帧重放，报帧数与指标 Δ；`startFrame/endFrame` 标注会被拒绝 | eval-test [28] |
| 复核修复（第二轮） | 弃权率分母纳入反例段已判定帧；仅 `none` 段也输出手势误报；预热播放被拒不再被「就绪」覆盖；尾部锚点区分播完与暂停 | eval-test [27]、hardcase-test [6] |

**仍未做**：R2 实拍数据（每动作 ≥40 正例、≥20 反例）、R3 的 2D/3D 数据验收、
R4 用实拍数据跑 `--fit-out` / `--loso`（工具已就绪）、R5 个体校准、R6 的实拍回流、
R7 的实拍手势数字、R8–R10。**不要**把当前 571 项单测当成准确率——它们只证明"规则按设计跑"。

#### 判定数据修复（2026-10-30 下午）

| 问题 | 修复 | 测试 |
|---|---|---|
| 坐姿被判成「下蹲」：`squat_static` 只看膝角/直立度，优先级又高于「坐」 | `actions.posture.squat` 增加 `legVerticalGt=0.85`（与深蹲计数门控同口径）；`--fit` 从 `squat_static/leg_vertical` 分位拟合该键 | logic-test [6]（坐/蹲各一例）、eval-test [28] |
| 挥手混用左右手：翻转取任一侧、幅度取两侧最大 | `wave` 增加逐侧 `amp_L/amp_R`；判定要求「同一条举起的臂」的翻转与幅度 | logic-test [9]（含端到端）、[21] |
| 3D 失效时不回退 2D：只看 `has_world` | 信号层新增逐侧 `raised_sel_L/R`（3D 有效用 3D，NaN 才退回 2D），`armRaised` / `bothHandsUp` 改用它 | logic-test [17] |
| 2D 膝/肘角没有可见性门控：腿被挡住也能凑出膝角 | 三点任一 `visibility < visMin` → 该 2D 角给 NaN（不喂滤波器，也不沿用旧值） | logic-test [13] |

**测试**：当时 189 逻辑 + 258 评估器 + 46 难例 + 17 自动标注 + 21 清单 = **531 全绿**；无头检查通过。
（当前全量：225 + 259 + 46 + 18 + 23 = **571**，以 README「验证」为准。）

### 13.3 各阶段要点

#### R0 · 契约与口径修补（0.5 天）

| 改动 | 位置 | 理由 |
|---|---|---|
| 导出 meta 增加 `model`（lite/full）、`delegate`、`hand_model`、`infer_fps`、`params_hash` | `web/js/app.js` `exportJSON()` | 否则无法回答"这份数据出自哪套模型和阈值"；`params_hash` 比整份参数更好比对 |
| profile 增加可选 `model` 字段，页面加载后校验 | `web/js/params.js`、`app.js` | 阈值与模型档位绑定，避免"用 full 校准、用 lite 演示" |
| labels 增加可选 `camera`（front/side/oblique/close）、`subject`、`lighting`、`note`、`expect` | `docs/eval.md`、`evaluate.mjs` | 分组统计与留一人验证的前提 |
| 统一测试计数 | `README.md`、PLAN §12.3.1 / §12.6 | 回归基线只能是当前真实数字（154） |
| `docs/frame-schema.md` 增补 meta 字段说明，schema 仍为 `v0`（只加可选字段） | `docs/frame-schema.md` | 不制造不兼容 |

#### R1 · 评估器成熟化（2~3 天，本轮最关键的一步）

| 能力 | 设计 | 解决的问题 |
|---|---|---|
| **负例语法** | 段支持 `{action:"onHips", expect:false}`，等价写法 `"!onHips"`；`none` 保留原义（人不在场/完全无动作），新增 `noArm`（不限制姿态，只要求无手臂动作） | 现在无法表达"站着、没叉腰"，手臂 precision 基本测不了；`docs/eval.md` 的旧建议与实现相反，一并改掉 |
| **计数误报归因** | `none` / 负例段的窗口里，`reps[action]` 的增量记为该动作的 FP | 现在乱计数完全不可见 |
| **混淆矩阵** | 姿态（互斥）出真混淆矩阵；手臂/手势出"误激活来源表"（FP 时被哪个 flag 抢走）+ 共现矩阵 | §12.4 的承诺，也是判断"漏判 vs 串判"的唯一手段 |
| **失败区间** | 报告列出每个 FN/FP 的起止秒、帧号，以及该段关键信号的极值（膝角最小值、直立度中位数…） | 不看视频也能先判断是信号没到阈值，还是阈值定错 |
| **时延** | 标签起点 → 首次判定为真的延迟分布 | 跌倒这类事件，§8 要求 <2 s，现在没测 |
| **抖动** | 每分钟状态翻转次数（同一动作被切成多少段） | "判定粘住/反复闪"是可量化的 |
| **分组与置信区间** | 按 `camera` / `subject` 分组；每行带样本量 n 与 Wilson 区间 | 3 段素材就报 100% 是自欺 |
| **A/B 对比** | `--profile a.json --profile b.json` 输出 delta 表 | 阈值调整的效果必须能并排看 |
| **`--autolabel`** | 用当前规则生成草稿 labels（合并 500 ms 内的命中，计数取增量），人只改边界和漏/误 | 把标注从"看视频写秒数"降到"改草稿"，这是 R2 能落地的关键 |
| **CI 门槛** | `--min-recall` / `--min-precision` / `--baseline <report.json>`，未达标退出码 2 | 防止改阈值把已通过的动作改坏 |
| **灵敏度扫描** | `--sweep <key>`：阈值 ±10%/±20%，输出指标变化 | 找出"一动就崩"的脆弱阈值，拟合时优先留余量 |

保持 `sample.frames.json` + `sample.labels.json` 的回归用例全绿；新增语法都必须有单测（`eval-test.mjs`）。

#### R2 · 采集与标注

**采集协议**（写进 `docs/data-collection.md`）

| 维度 | 要求 | 理由 |
|---|---|---|
| 机位 | 正面 / 侧面 / 45° 各一段，距离 2.5~3 m；另拍一段 1.5 m 近景 | §2.3：侧视看蹲是膝角、正视看蹲是髋下沉 |
| 光照 | 顺光 + 逆光各一段，弱光一段 | 关键点抖动的主要外部来源 |
| 人数 | ≥2 人（本人 + 一人） | 留一人验证是判断"阈值是不是拟合到自己身上"的唯一办法 |
| 每动作次数 | 每个「人 × 机位」组合 10~15 次（2 人 × 2 机位 → ≥40 段正例），另拍 5~10 次变形执行 | 段数与 §13.4 的最低量对齐，避免"拍了很多但每格只有 3 段" |
| 反例 | 举手 vs 伸手拿东西、扶额 vs 摸头发、叉腰 vs 手插口袋、抱臂 vs 抱文件夹、坐下 vs 深蹲 | 反例决定 precision，比正例更重要 |
| 节奏 | 每次动作后保持 1~2 s 纯站姿；整段一口气录完 | 区分"漏判"与"没复位"，且滤波不重置 |
| 模型档位 | 录制时用 **full + 30 fps**；量化时另跑一遍 lite/15 fps 看重采样损失 | 默认运行时是 full/15（lite 可选），档位不同结果不可直接比 |

**产物**：`eval-data/manifest.json` 记录每段的 `clip / camera / subject / lighting / model / fps / note`；实际视频与帧文件不入 git（`.gitignore` 已排除）。

**流程**：录 → 导出 JSONL → `--autolabel` 出草稿 → 对着 `--timeline` 改边界 → 打分。**不许跳过反例段**。

#### R3 · 3D 信号全面化

| 信号 | 现状 | 改法 | 预期收益 |
|---|---|---|---|
| `knee/hip/elbow` 角度 | 2D 三点夹角 | 有 `kp_world` 时用 `angleDeg3`；无则退回 2D | 侧视/俯视下角度不再被投影压缩 |
| `uprightness` | 2D 躯干与**画面上方向**的夹角 | 3D：躯干单位向量与重力轴（world −y）的点积 | 相机倾斜时不再误判躺卧 |
| `leg_vertical` | 2D 踝-髋 y 差 / 像素 scale | 3D：踝-髋 在重力轴上的投影 / world 躯干长 | 同样抗俯仰 |
| `scale` | 像素躯干长 | 有 world 时用米制躯干长；比值类信号因此与分辨率无关 | 跨机位可比 |
| 骨骼长度一致性（**新增**） | 无 | 每条肢体（上臂/前臂/大腿/小腿）在 world 下长度的个体中位数；当前帧偏离 >20% 判该肢不可靠 → NaN | 比 `visibility` 更能抓住"手在背后、腕点漂到别处" |
| 时序（**新增**） | 只有 Hold + 滞回 | 一阶差分（角速度）；周期类用半程时长中位数替代固定 `minCycleMs` | 挥手/计数不再对速度敏感 |
| 遮挡 | 不可见即 NaN | 短时（<300 ms）常速度外推并标记 `extrapolated`，该期间不计数 | 减少"手被身体挡住就断"的计数丢失 |

**必须验证而不是假设**：MediaPipe 的 world 坐标是模型估计值，其抖动可能大于 2D 投影。R3 的验收不是"改完了"，而是**在 R2 的数据上比较 2D / 3D 两套信号的静止峰峰值与动作可分性**，哪套好用哪套，允许按信号分别选。

`docs/signals.md` 是唯一真相：3D 定义要在实现之前写进去，并给出"无 world 时退回 2D"的明确规则。

#### R4 · 阈值拟合与灵敏度

1. 按 §12.3 B 的口径取分位（深蹲下阈取蹲底段 P5、上阈取站直段 P5），留 10~15% 余量；`--margin` 控制余量比例。
2. **灵敏度扫描**：每个阈值 ±10%，看目标动作 recall/precision 掉多少；掉得最多的三个阈值要重新审视信号本身，而不是继续调数。
3. **留一人验证（LOSO）**：用甲的数据定阈值、测乙，报退化幅度（`--loso`；`--max-loso-drop` 卡门槛）。这是"换人不改代码"的可执行验收。
4. **帧率敏感性**：同一段素材重采样到 15 fps（`--resample 15`），看 Hold/最短半程是否失效（15 fps 下 120 ms 只有 2 帧）。
5. 结果写入 `web/profiles/fitness-fit.json`（`--fit --fit-out` 可直接生成，但只翻译有信号来源的阈值，**必须人工复核**）；与默认 profile 的对比报告通过后，再决定是否替换 `fitness.json`。**默认 profile 保持可用的通用值**。

#### R5 · 个体基线校准

- 站立 3 s 采集：world 躯干长、肩宽、自然下垂时 `elev` 与腕-髋距、`uprightness` 中位数、髋-踝长度。
- 阈值改为相对基线：`onHips.maxDist = k × 基线腕髋距`，`elevTorso.raised` 相对基线举臂角。
- baseline 存 `localStorage`（按 profile 键），页面显示"已校准"；导出带上 baseline；评估器支持 `--baseline`。
- 默认关闭，保持开箱即用（§12.5 的取舍）。

#### R6 · 难例闭环

- 页面加"判错了"按钮：把**最近 3 秒 + 之后 2 秒**的帧缓存导出为 `hardcase-<ts>.jsonl`，附一条草稿 label（用户选"应该是 X"或"不应该有"）。
- 导出的是帧而不是视频：离线可复现、体积极小、不涉及保存人像视频（隐私）。
- 每周把 hardcase 归入 `eval-data`，跑一次全量报告，看是否出现新的系统性失败。

#### R7 · 手势评估与手-人归属

- labels 支持手势段：`{action:"gesture", hand:"L", shape:"fist"}`；评估器读导出帧里的 `hands[].shape` 与 `handedness`。
- 指标：每种手势 recall/precision；**`unknown` 单列为弃权率**，不算错（现在的设计是"判不出就空着"，评估口径必须一致）。
- 朝向门控：`orient.facing === 'edge'`（手掌侧对）的帧单列，或不计入分母 —— 这类帧本来就不该被要求判对。
- 手-人归属：单人直接归属；多人时按手 bbox 是否落在 person bbox 内归属，无归属的手不参与该人的手势统计。

#### R8 · 场景 profile

| profile | 规则要点 | 需要的信号 | 已知难点 |
|---|---|---|---|
| `fitness` | 深蹲/俯卧撑计数、动作纠正（膝内扣） | 3D 膝角、膝-踝横向偏移、周期 | 膝内扣需要正面机位；需要 profile 的 `camera` 段 |
| `fall` | 3D 直立度低 + 髋高比低 + 持续 + `absence(rise)` | 3D uprightness、髋高/身高比、起身事件 | 坐下、蹲下、躺下休息都是反例；precision 天然低，优先保 recall（§8） |
| `workstation` | 久坐时长、离岗、头部低垂 | 姿态序列 + 时长统计、头-肩向量 | 需要更长的时间窗与状态机（L4），当前 Demo 只有逐帧判定 |

三个 profile 都要在实拍上跑通，并各自报告误报来源。**没有 `fall` 的实拍负例，就不要对外说 fall 能用。**

#### R9 · Python 引擎与双端一致性

- 第一版只做**离线视频 → 事件 JSONL**，感知用 MediaPipe Python（与浏览器同模型，最省事）；RTMPose-ONNX 作为第二个 adapter 验证"换模型只写 adapter"。
- **一致性靠 golden vectors**：用 R2 的导出帧跑 JS 信号层 → 存 JSON；Python 复算后逐字段比对（容差 1e-6）。没有这个，两套实现必然漂移。
- 退出条件沿用 §7：同一段视频，两端事件起止时间差 <200 ms。
- **不要在 R3/R4 完成前开工**：信号层还在变，移植是做两遍返工。

#### R10 · 多人跟踪 / 序列模型（可选）

- 多人：person detector → 逐人 crop → IMAGE 模式推理 → ByteTrack 给 `track_id`。VIDEO 模式恒为 1 人的限制见 `docs/signals.md`。
- 序列模型：**只在 R3/R4 之后仍有动作达不到 §13.4 目标时才上**，且只作为规则层的插件（§4.4），不作为主路径。

### 13.4 验收口径（把 §8 变成可执行项）

**采集最低量**：每动作 ≥40 个正例段（2 人 × 2 机位 × ≥10 次）、≥20 个反例段。低于这个量，报告里的百分比没有统计意义。

**报告必须包含**（缺一项就不算做完 R1）：

1. 每动作（不是总体）recall / precision + n + Wilson 区间
2. 姿态混淆矩阵；手臂/手势的误激活来源表
3. 按 `camera` / `subject` 分组的退化幅度
4. 每个 FN/FP 的起止时间与关键信号极值
5. 计数误差（每 20 次的绝对误差）
6. 事件时延分布
7. 抖动（每分钟状态翻转数）

**判定"某个动作可用"的条件**（§8 的细化）：

| 类型 | 条件 |
|---|---|
| 姿态/手臂 | 2 人 × 2 机位下 recall ≥0.90、precision ≥0.85，留一人退化 ≤10 个百分点 |
| 计数 | 每 20 次误差 ≤1，且无跨段连发 |
| 手势 | 每种手势 recall ≥0.80，`unknown` 弃权率单列且 <20% |
| 跌倒类事件 | recall ≥0.90、precision ≥0.85、时延 <2 s，且负例（坐下/蹲下/躺下）逐类报告 |

**不做的事**：本轮不做关键点 PCK 标注。前提是"骨架准、动作不准"（§12），骨架质量用**静止抖动峰峰值**和**骨骼长度一致性**间接度量即可，标 300~500 帧关键点不划算（§6 的结论）。

### 13.5 本轮明确不做

- 端到端视频动作分类作为主路径（只做 R10 的插件兜底）
- 人脸/身份识别
- 物体检测（"手在操作什么"不在能力边界内，§1.3）
- 在 R2/R3/R4 完成之前开工引擎（R9）或多人（R10）
- 为了让指标好看而放宽门控：宁可漏判，不可误报，规则必须能从信号解释

### 13.6 第一周可开工（不需要任何人出镜）

1. R0 全部（半天）
2. R1 的负例语法 + 计数误报归因 + 失败区间 + `--autolabel`（先做这四项，它们直接决定采集效率）
3. R3 的 3D 角度与骨骼长度一致性（新信号必须进 `logic-test`，且保留无 world 的退回分支）
4. 用合成样例 + `data/` 里的两段现有视频做冒烟，**只验证链路，不产出任何准确率结论**

人一有空就开 R2；数据一到，R4 当天可跑。

### 13.7 风险

| # | 风险 | 应对 |
|---|---|---|
| 1 | 只用自己的数据拟合，换人就崩 | R2 强制 ≥2 人；R4 必须报 LOSO；R5 的个体校准只当增强，不当补救 |
| 2 | lite 与 full 阈值不通用 | R0 把 `model` 写进 meta 与 profile；R2 两个档位都跑一遍 |
| 3 | world 坐标精度不如 2D，3D 改造反而变差 | R3 的验收是数据对比，不是"改完就算"；允许按信号分别选 2D/3D |
| 4 | 标注时间被低估（每段 5~10 分钟，20 段就是半天） | `--autolabel` + `--timeline`；一次只录一个动作，动作间留静止间隔 |
| 5 | 评估器改动破坏既有结论 | `sample.*` 回归用例 + `eval-test` 单测；报告字段只增不改 |
| 6 | 为了追指标开始加特判 | 规则必须能在 `docs/signals.md` 里写成一句话，否则不进代码 |

---


---

## 16. 姿态线补全与优化计划（2026-11-05，审核后）

> 依据：对当前工作区（含未提交改动）的代码审核，逐条核对 `README.md`、本文件 §12–§15、`docs/*.md`、`web/js/*.js`、`web/test/*.mjs`。
> 编号沿用 R 体系：已有阶段的剩余工作写「R2 收尾」这类；姿态线新工作为 **R12-n**，物体线新工作为 **R13-n**（§17）。
> 所有「目标」值都是本计划设定的验收线；引用到的实测值均给出来源；没有数字的地方写「无实测」并给测法。

### 16.1 审核口径修正

| 审核说法 | 实际情况 | 依据 |
|---|---|---|
| 多人同时判最多 4 个 | 默认 `maxPersons=3`，4 只是工具栏/代码上限 | `web/js/params.js:159`、`web/js/app.js:522` |
| 30fps 上限 + 多人3 + 手部约 26 帧/s | 这是 **640×480** 的数字；1080p 不开物体是 25.6 帧/s | `docs/multi-and-objects.md:162,167` |
| 1080p 多人+物体+手部 3.7~8.8 fps | 这是 safety 档（物体检测开）的数字，**不能**和 26 帧/s 混用 | `docs/open-datasets.md:135` |

另外，审核未提但会直接影响计划的四处缺口（均已在代码中核实）：

1. **多人手势去抖是全局的**：`shapeStable` 只有 L/R/U 三个实例（`web/js/app.js:112,932-942`），`classifyHands()` 不按 track 区分，多人时两个人的手势 streak 互相污染。
2. **导出契约在多人处就断了**：`pushLog()` 的 `persons` 恒为一元数组（`web/js/app.js:1662-1673`），`verdicts[]` 没有 kp/hands；`evaluate.mjs` 的 `personBoxes()`/手势归属只读 `persons[0]`（`web/test/evaluate.mjs:414-419,436`）。这比「评估口径没接」更靠前，必须先改导出契约。
3. **手势数字没有上屏路径**：`accuracy-report.mjs:33` 只遍历 `ARM_ACTIONS`，页面也只渲染 12 行（`web/js/app.js:2088`）；即使 R7 算出 8 种手势，`accuracy.json` 里也不会出现。
4. **文档滞后于代码**：`README.md:7` 仍写「多人实时跟踪……本版没有实现」；`README.md:420` 与 `docs/signals.md:451-455` 仍写「多人只保留目标人的手」，与 `multi.js` 的 `assignHands()` 不一致。

### 16.2 现状与缺口

> 本节是 **2026-11-05 审核快照**；动作集、测试数与部分落地项在 11-09 ~ 11-17 已变化，
> 当前值见 §19。本表保留原样，用于追溯当时的判断依据。

| 能力 | 已验证 | 缺口 | 证据 |
|---|---|---|---|
| 单人姿态 33 点 + worldLandmarks | 无头页面、样例视频、上半身裁图 60/60 `ok=true` | 没有实拍动作准确率 | `README.md:142,416`；`web/js/pose.js:191-230` |
| 多人 IMAGE + 跟踪 | 双人视频 2 条轨迹；MOT17 6 序列 | 3 人以上、交叉遮挡、长期 re-id 未量化 | `docs/multi-and-objects.md` §一；`web/js/track.js:236-298` |
| 多人召回/夜景 | TopK 19.4%、精确 69.9%；04 整帧 0.3%、2×2 16.5% | 平铺无 NMS/置信度校准；detConf 权衡未定；heavy 未与平铺组合 | `docs/open-datasets.md:174-226`；`web/js/tiles.js:45-54` |
| ID 稳定性 | 慢放 8.9%；centerMax 0.6/0.8、3/4 人无可测差异 | 实时 ~15% 主要是丢帧 | `docs/multi-and-objects.md:140-152` |
| 吞吐 | 640×480 多人3+手部 25.3–26.4 fps；1080p 不开物体 25.6 fps | 1080p+物体+手部 3.7–8.8 fps；真机未测 | `docs/multi-and-objects.md:154-191`；`docs/open-datasets.md:120-140` |
| 动作集与规则 | 2 姿态 + 12 手臂 + 8 手势 + 2 计数；716 项测试全绿 | 规则只证明「按设计跑」，不证明准 | `README.md:142`；`web/js/actions.js:319-348` |
| 评估/采集工具链 | R0/R1/R2/R3/R4/R6/R7 工具均落地 | 没有实拍 `eval-data`；`--fit-out`/`--loso`/`--resample` 未跑过真实数据 | 本文件 §13.2.1 |
| 手势 | 评估口径、弃权率、`--min-gesture-recall`/`--max-gesture-abstain` | 8 种手势 0 个数字；`accuracy.json` 不含手势 | 本文件 §13.2.1；`web/test/evaluate.mjs:469-560` |
| 多人手部 | 整帧漏检 0/18 → ROI 18/18（单人/主目标） | ROI 只对主目标；逐人手势状态共用 | `README.md:418-420`；`web/js/app.js:1518-1545` |
| 手-人归属 | 腕点最近人、0.8×躯干长 | 没有「手框在人体框内」二次门；没有次近人 margin | `web/js/multi.js:22-60` |
| 导出契约 | 单人 `persons[0]` 可离线 replay | 多人只导主目标；逐 track 无法复算 | `web/js/app.js:1662-1673`；`web/test/evaluate.mjs:235` |
| 上半身/远景 | 上半身 60/60 `ok=true`；远景 ROI 可检出 | 尺度锚点固定 1.4；`scale_source` 未导出（**2026-11-27 已导出，见 §19.6**）；远景手部可信度无门槛 | `web/js/signals.js:524-532`；`web/js/pose.js:177-184` |
| 2D/3D | R3 代码、双份导出、`signal-compare.mjs` | 没有实拍验收；`leg_vertical`/`ratios` 仍默认 2D | 本文件 §13.2.1；`docs/signals.md:434-441` |
| 个体基线 | 未开始 | 且 R5 想用的 `--baseline` 已被评估器占用（`web/test/evaluate.mjs:56,111`） | 本文件 §13.2 |

### 16.3 补全计划（P0）

#### R2 收尾 · 实拍采集与标注

| 项 | 内容 |
|---|---|
| 问题 | 24 个可标项（2 姿态 + 12 手臂 + 8 手势 + 2 计数）只有规则与合成样例，没有能支撑 recall/precision 的实拍数据。 |
| 做法 | 按 `docs/data-collection.md` §三/§五/§六：2 人 ×（front/side）+ close，每动作 10~15 次；录制用 `full` + 30fps；`manifest-check --init`；`autolabel` 出正例草稿，`evaluate --timeline` 改边界并补 `!动作`/`noArm`；每段 labels 填 `camera`/`subject`/`lighting`。 |
| 验收 | `manifest-check --manifest eval-data/manifest.json` 退出码 0；每动作 ≥40 正例、≥20 反例；`subject` ≥2、`camera` ≥2；报告每行带 n 与 Wilson 95% 区间。 |
| 依赖 / 人 / 工期 | 需 **2 人出镜**；拍摄 2 人日 + 标注 4 人日。 |
| 风险 | 24 项一次拍完易漏反例；`none` 误用于单动作误报（`docs/eval.md:162-165`）；标注疲劳导致边界粗糙。 |

#### R4 收尾 · 阈值拟合、LOSO、帧率敏感性

| 项 | 内容 |
|---|---|
| 问题 | `--fit-out`/`--loso`/`--resample` 只有工具，没在实拍上跑过；默认阈值仍是量级参考。 |
| 做法 | `evaluate --dir eval-data --fit --margin 0.1 --fit-out web/profiles/fitness-fit.json`；人工复核工具不翻译的键（`onHips/head/carry`、有符号方位角）；`--loso --max-loso-drop 0.1`；`--resample 15`；对 3 个最敏感键跑 `--sweep`（如 `actions.posture.stand.kneeGt`、`signals.arm.elevTorso.raised`、`signals.arm.extend.minReach`）。 |
| 验收 | 每动作 recall ≥0.90、precision ≥0.85；计数每 20 次绝对误差 ≤1；LOSO Δ ≥ −10 个百分点；15fps 的 recall Δ 写进报告并解释；`fitness-fit.json` 不放进 `--dir`。 |
| 依赖 / 人 / 工期 | 依赖 R2、R3 的数据；不需要新拍摄；1~2 人日。 |
| 风险 | 2 人样本的 LOSO 方差大；拟合到本人；full/lite 档混用导致阈值不可移植（profile 已带 `model`，必须核对）。 |

#### R7 收尾 · 手势实拍数字与上屏

| 项 | 内容 |
|---|---|
| 问题 | 8 种手势只有评估口径，没有实拍 recall/precision，也没有进入页面「准确率」面板的路径。 |
| 做法 | 按 `docs/data-collection.md` 的手势段格式标 `{"action":"gesture","hand":"L","shape":"fist"}`，每段 2~3s、每只手单独标；侧对帧不标（评估器按 `orient.facing==='edge'` 弃权）；`--min-gesture-recall 0.8 --max-gesture-abstain 0.2`；改 `accuracy-report.mjs:33` 增加 `SHAPE_IDS` 映射，`app.js:2088` 与 `accuracy.js` 增加手势行；`unknown` 仍只作弃权。 |
| 验收 | 8 种手势各有 n≥20 的 recall/precision 与弃权率；每种 recall ≥0.80；弃权 <20%；页面能显示 8 行实测值；`npm test` 新增映射/容错断言。 |
| 依赖 / 人 / 工期 | 需 **人出镜**（close 机位）、依赖 R2 的手势批次；标注 2 人日 + 代码 1 人日。 |
| 风险 | 侧对帧多导致弃权高；手势段与手臂动作互相遮挡；`SHAPE_IDS` 新增后 labels 校验要同步。 |

#### R12-1 · 多人评估口径（逐 track recall/precision）

| 项 | 内容 |
|---|---|
| 问题 | `evaluate.mjs` 只回放 `persons[0]`（`evaluate.mjs:235`），多人动作/手势无法按 track 评；MOT17 也只有帧级人框。 |
| 做法 | ① `pushLog()` 在多人时导出全部 `persons`（含 `kp/kp_world/scale/score`），`hands` 保持全量；② `replay()` 按 `track_id` 各建一套 `SignalEngine/ActionEngine`，用 `assignHands()` 重建每帧手部归属；③ labels 段增加可选 `track`（手势段同样），缺省仍取面积最大的目标；④ `personBoxes()`/`gestureFrames()` 改为全量 `persons`，`handState()` 按「手框中心落在哪个 person bbox 内」归属；⑤ 多人口径把 `MAX_LOG` 降到 6000 帧并写进 meta，避免导出体积失控。 |
| 验收 | 2 人合成帧（A 挥手、B 站立）→ A 的 `waving` recall=1、B 的 `!waving` precision=1；旧单人 JSONL 的指标与段判定不变；实拍 2 人片段每 track 有 n；`eval-test` 既有 253 项全绿，新增逐 track 用例。 |
| 依赖 / 人 / 工期 | 不需要新拍摄；3 人日（契约 1d + replay 1d + 测试 1d）。 |
| 风险 | `track_id` 在丢失 1.5s 后变化，段归属会断；导出体积仍可能大；改 `pushLog` 会与物体线的 `verdicts/objects` 改动冲突（见 §18.1 合并顺序）。 |

#### R12-2 · 多人手部 ROI 与逐 track 手势状态

| 项 | 内容 |
|---|---|
| 问题 | `shapeStable` 是全局 L/R/U（`app.js:112,932-942`），多人时手势状态互相污染；ROI 补检只对主目标（`app.js:1534-1538`）。 |
| 做法 | ① `shapeStable` 改为 `Map<track_id,{L,R,U}>`，`classifyHands(list, ts, trackId)` 移到 `assignHands()` 之后；② `completeHands` 按面积遍历 `judged`，新增 `signals.hand.roi.maxPersonsPerFrame`（默认 2）与 `maxPx` 预算；③ `assignHands` 增加「手 bbox 中心在 person bbox 内 + 与次近人的距离差 ≥0.15×scale」两道门；④ ROI 结果继续带 `side_from:'roi'`，导出 `verdicts[].hands`。 |
| 验收 | `multi-test` 新增「两人不同手势交替 30 帧，各自 stabilizer 不互切」；交叉遮挡合成用例归属正确；640×480 多人3+手部 fps 下降 ≤10%（基线 25.3–26.4）；ROI 推理次数 ≤2/帧。 |
| 依赖 / 人 / 工期 | 不需要新拍摄；2 人日（代码 1.5d + 测试 0.5d）。 |
| 风险 | 每多一人多两次推理；手靠得近时归属仍可能错；`maxPersonsPerFrame` 太小会漏掉侧边的人。 |

### 16.4 优化计划（P1）

#### R3 收尾 · 2D/3D 数据验收

| 项 | 内容 |
|---|---|
| 问题 | R3 代码已落地，但没有在实拍上比较 2D/3D；`leg_vertical`/`ratios` 仍默认 2D。 |
| 做法 | `signal-compare.mjs` 增加 `--dir` 批量模式：按 `front/side` 配对，输出每条信号的 2D/3D 跨机位重合度、静止峰峰值、动作子集可分性；结论写回 `docs/signals.md`；通过 profile 的 `signals.world.legVertical`/`ratios` 逐信号切换，不改默认。 |
| 验收 | 每条信号给出 2D/3D 重合度差与 n；切 3D 后对应动作 recall 不低于 2D 基线 1 个百分点；无 world 时退回 2D 的单测仍绿。 |
| 依赖 / 人 / 工期 | 依赖 R2 的正/侧机位素材；1~2 人日。 |
| 风险 | MediaPipe world 是估计值，抖动可能大于 2D；只有 2 人，结论外推有限。 |

#### R5 收尾 · 个体基线校准

| 项 | 内容 |
|---|---|
| 问题 | R5 未开始；且 R5 设想的 `--baseline` 已被 `evaluate.mjs:56,111` 用作「旧报告基线」，直接加会撞名。 |
| 做法 | 新增 `signals.baseline`（`enabled:false`，记录站立 3s 的 `torsoLen/shoulderWidth/wristHip/uprightness/hipAnkle`）；页面加「校准」按钮，存 `localStorage`（按 profile 键），导出 meta 加 `baseline_hash`；阈值改为相对基线（如 `onHips.maxDist = k×基线腕髋距`）；评估器新增 `--person-baseline <json>`，**保留**现有 `--baseline` 语义。 |
| 验收 | 同一人校准后 recall/precision 不降；另一人（未校准）退化 ≤5 个百分点；旧 `--baseline` CI 流程行为不变；无 baseline 时退回默认阈值。 |
| 依赖 / 人 / 工期 | 需 **1 人出镜 3 秒 + 另 1 人验证**；3 人日（UI 1d + 评估 1d + 测试 1d）。 |
| 风险 | 过拟合本人；默认开启会破坏「开箱即用」；基线长度会随衣物/姿态变。 |

#### R12-3 · 多人召回与夜景：平铺去重、置信度、heavy、成本

| 项 | 内容 |
|---|---|
| 问题 | 2×2 把 04 从 0.3% 提到 16.5%，但 02 精确 64.0%→43.3%、耗时约 4 倍；`mergeTiledPoses` 只有 bbox IoU>0.5（`tiles.js:45-54`），没有 NMS/置信度校准；`score` 是平均可见度（`pose.js:162`），不是检测分数。 |
| 做法 | ① `mergeTiledPoses` 改「中心距 <0.5×height 且尺寸比 0.6~1.67」聚簇，保留 `mean visibility × sqrt(area)` 高者，注释写明这是启发式；② 新增 `perception.multi.tileMode: 'off'|'always'|'auto'`，`auto` 在连续 5 帧整帧检出 <1 人时启用平铺 30 帧；③ `multiKey` 纳入 `tiles/tileOverlap`；④ `mot17-eval` 增 `--tiles/--overlap/--detConf` 并把配置写进输出；⑤ 测 `heavy+2×2` 与 `detConf 0.25/0.3`，只在 04 TopK 不降时采用。 |
| 验收 | 04 TopK ≥16.5%（现 2×2 实测）；02 精确 ≥57.6%（整帧 64.0% 的 90%）；`--rate 0.4` 下 02+04 平均耗时 ≤整帧 2.5 倍；heavy+2×2 若 04 仍 0.0% 则不采用。 |
| 依赖 / 人 / 工期 | MOT17 现成，不需要人出镜；3 人日。 |
| 风险 | 无逐人检测分数，NMS 只能近似；MOT17 非商用（`docs/open-datasets.md:226`）；夜景结论换到自采素材可能不成立。 |

#### R12-4 · ID 稳定性：先吞吐，后门控

| 项 | 内容 |
|---|---|
| 问题 | 慢放 8.9% 已接近匹配规则上限；实时 ~15% 主要是丢帧；1080p+物体+手部只有 3.7–8.8 fps。 |
| 做法 | 不调 `centerMax`（0.6/0.8、3/4 人无可测差异，`docs/multi-and-objects.md:150`）；① `perception.objects.intervalMs` 150→300（多人时）；② 无人帧跳过物体检测（现在只跳手部，`app.js:1516-1518`）；③ 平铺 `auto` 时复用上一帧轨迹预测，不必每帧全图平铺；④ safety 档物体后端从 MediaPipe efficientdet 切到 ONNX worker，并保留降频；⑤ 用 `probe:throughput` 记录 pose/hands/objects 分项。 |
| 验收 | 1080p safety 档（multi3+objects+hands）无头 ≥12 fps（**目标，非实测**；当前基线 3.7–8.8）；实时与慢放的 ID 切换率差 ≤3 个百分点（当前 ~15% vs 8.9%）；同一配置重复 3 次取中位。 |
| 依赖 / 人 / 工期 | 不需要人出镜；2 人日。 |
| 风险 | 真机性能与无头不同；降频可能拉长 PPE 时延；无头数字不是性能基准。 |

#### R12-5 · 手势去抖、朝向与弃权口径

| 项 | 内容 |
|---|---|
| 问题 | `orient.facing==='edge'` 只做 UI 虚线提示（`handformat.js:21`），不参与 `HandShapeStabilizer`；边缘帧仍会推进 streak。 |
| 做法 | `classifyHand(kp, orient)` 增加朝向参数；`HandShapeStabilizer.update(shape, ts, {edge})`：edge 帧不计 candidate、保持 last 到 `keepMs`，并返回 `abstain:'edge'`；`app.js` 的 `handState` 写 `abstain`；新增 `signals.gesture.edgeKeepMs`（默认 250）与 `minFacing`；评估器已按 edge 弃权，不改分母口径。 |
| 验收 | 合成「front→edge→front」序列不切换手势；edge 帧全部记为弃权；页面虚线与 `abstain` 一致；手势弃权率 <20%（与 R7 验收同口径）。 |
| 依赖 / 人 / 工期 | 依赖 R7 的手势素材；1.5 人日。 |
| 风险 | 弃权口径变宽会掩盖错误；`edge` 阈值 0.55 未校准；连续 edge 时会长时间显示旧手势。 |

#### R12-6 · 上半身/远景构图与尺度锚点

| 项 | 内容 |
|---|---|
| 问题 | 尺度锚点固定 `shoulderToTorso=1.4`（`params.js:32`），`scale` 来源没有导出；远景手小到什么程度该弃权没有门槛。 |
| 做法 | `signals.js:524-532` 增加 `scale_source`（**2026-11-27 实现口径**：`torso`/`torso_hold`/`shoulder`/`torso_stale`/`detector`/`fallback`，`null` = 中值窗旧值；没有原计划的 `world`/`bbox` 两个值），有 `scale_world` 时优先用于比值；`pushLog()` 导出 `scale_source`；`signals.hand.roi` 增加 `minScalePx`（默认 80），低于时 UI 提示「手太小，手势不可信」而不是硬判；`shoulderToTorso` 保留为兜底。 |
| 验收 | 上半身样例 60/60 `ok=true`（现基线）；`scale_source` 在髋刚离开画面时为 `torso_hold`（≤800ms），超过保持窗为 `shoulder`；远景片段按 `minScalePx` 分档报告 ROI 命中率；站/坐仍为 null 且 UI 文案不变。 |
| 依赖 / 人 / 工期 | 不需要新拍摄（现有样例 + 远景片段）；1.5 人日。 |
| 风险 | 只有固定样例；远景手势真值缺失，命中率不等于准确率。 |

#### R12-7 · 多人实拍与跨机位退化

| 项 | 内容 |
|---|---|
| 问题 | 多人只在双人样例和 MOT17 上验证过「能出 2 条轨迹」；3 人以上、交叉遮挡、夜间/逆光没有量化。 |
| 做法 | 补拍 2/3/4 人、交叉进出、夜间/逆光各 1~2 段；用 R12-1 的逐 track 口径 + `mot17-eval` 的 TopK/ID 指标双跑；按 `camera`/`subject` 分组报告；把 `perception.multi.tiles/maxPersons` 写进 profile 注释。 |
| 验收 | 每段有人数 max/中位、轨迹数、逐 track n；慢放 ID 切换报告；跨机位退化幅度可解释；4 人与 3 人的差异不超过 2 个百分点或给出原因。 |
| 依赖 / 人 / 工期 | 需 **2~4 人出镜**（含夜间）；拍摄 1 人日 + 标注/评估 2 人日。 |
| 风险 | 夜间素材难拍；多人标注一致性差；自采规模小，结论仍是方向性的。 |

#### R12-8 · 文档收口

| 项 | 内容 |
|---|---|
| 问题 | §16.1 的四处文档与代码不一致，会误导后续实现与验收。 |
| 做法 | 修 `README.md:7,420`、`docs/signals.md:451-455`；把「多人只保留目标人的手」改成「手部按腕点归属到各 track，ROI 补检只对主目标」；测试计数以 `npm test` 实际输出为准。 |
| 验收 | `grep` 不到「多人实时跟踪……本版没有实现」；文档描述与 `assignHands()`/ROI 行为一致。 |
| 依赖 / 人 / 工期 | 无；0.5 人日。 |
| 风险 | 文档改动容易与代码改动脱节，合并 PR 前跑一次一致性检查。 |

### 16.5 排期表

| 周 | 主线 | 可并行 | 需要人出镜 |
|---|---|---|---|
| W1 | R12-1/R12-2 代码（多人评估契约、逐 track 手势） | R2 拍摄（D1–D2）、R12-8 文档 | 是（2 人） |
| W2 | R2 标注 + R4 第一批拟合 | R3 收尾 2D/3D 批量对比 | 否 |
| W3 | R7 手势采集/标注 + 上屏 | R4 全量 LOSO/resample | 是（close 机位） |
| W4 | R12-3 平铺/夜景 + R12-4 吞吐 | R12-7 多人实拍 | 是（2~4 人） |
| W5 | R5 个体基线 + R12-5/R12-6 | R6 难例回流 | 是（基线 3 秒） |
| W6 | 回归、报告、决定 R8/R9 是否开工 | 缓冲 | 可选 |

**可并行项**：R12-1/R12-2 与 R2 拍摄互不阻塞；R12-3/R12-4 用 MOT17，不依赖实拍。
**依赖人出镜的项**：R2、R7、R5、R12-7，以及 LOSO 所需的第二个 `subject`。这些不能靠加班压缩，只能提前约人。

### 16.6 本线明确不做

| 不做的事 | 理由 |
|---|---|
| 端到端动作分类（ST-GCN/PoseC3D）作为主路径 | 规则必须能从信号解释（§13.5）；R4 未达标前上模型是把标注/调参成本翻倍 |
| 训练 person detector 替代姿态框 | 现有 pose 已给 bbox；换检测器会重做跟踪与评估，且 MOT17 的失败主因是夜景小目标，不是框来源（另见 §18.4 D5） |
| ByteTrack / 长期 re-id | 慢放 A/B 外观重连 81/807、optimal 82/818，均差于贪心 72/810（`docs/multi-and-objects.md:144-148`） |
| 恢复躺卧/下蹲/深蹲/俯卧撑 | 桌面机位没有膝踝证据（`README.md:80-83`）；恢复只会得到恒为 null 的列 |
| 关键点 PCK 标注 | 成本高，且当前瓶颈是动作判定不是骨架（§13.4） |
| fall/workstation profile（R8） | 没有负例就不要对外说能用（§13.3）；等 R4 达标后再排 |
| 用 MOT17 数字做商业验收 | CC BY-NC-SA 3.0 非商用（`docs/open-datasets.md:226`） |
| 把 `none` 当单动作反例 | `none` 要求姿态和手臂都不出现（`docs/eval.md:162-165`） |
| 继续调 `centerMax`/外观权重 | 6 序列慢放无可测差异（`docs/multi-and-objects.md:150`） |

---

## 17. 物体识别 / PPE 线补全与优化计划（2026-11-05，审核后）

> 范围：`web/js/objects.js`、`web/js/objects-onnx.js`、`web/js/ppe.js`、`web/js/multi.js`，以及 `evaluate.mjs` 的 PPE 评估部分。
> 编号：R11 是本文件 §14.4 已提出的「PPE 数据与模型」，属于它的写 `R11-n`；新工作写 **R13-n**。

### 17.1 一句话结论与关键数字

链路和语义已经成立：两条后端统一 `{label, score, box}`，PPE 的三态、3s 门槛、unknown 暂停、手套只报疑似都有单测。但**尺子和模型同时缺位**：事件级 PPE 评估没接进 `evaluate.mjs`，训练数据只有本机子集，输入只有 320。下一步不是继续调阈值，而是先补齐「事件评估 + 正式数据 + 类别/模型指纹」。

| # | 数字 | 含义 | 来源 |
|---|---|---|---|
| 1 | **0** | PPE 实拍准确率数字（没有任何 recall/precision/班次误报） | `README.md:460-464`、`docs/ppe-training.md:6-7` |
| 2 | **0.40** | 冒烟模型 val mAP50；其中 glove **0.024**、no_boots **0.010** 基本没学会 | `docs/ppe-training.md` §4（252 图 / 2142 实例） |
| 3 | **96 ms** | ONNX worker 单次 `session.run`；`intervalMs=150` 降频后摊薄 | `docs/multi-and-objects.md:189-191`、`web/js/params.js:178-181` |

### 17.2 现状与缺口

| 能力 | 已验证（仓库事实） | 缺口 | 证据 |
|---|---|---|---|
| 后端统一 | MediaPipe `.tflite` 与 ONNX 都输出 `{label,score,box}`；ONNX 逐类 NMS、letterbox 逆变换有 14 项单测 | 类别名来自 profile 顺序，写错只会在运行时张冠李戴 | `web/js/objects.js:202-222`、`web/js/objects-onnx.js:148-211`、`web/test/onnx-test.mjs` |
| PPE 语义 | worn/missing/unknown；missing 连续 3s 才升；unknown 暂停不清零；手套默认 suspect；`requirePositive` 护栏 | 只有逻辑单测，无任何实拍事件数字 | `web/js/ppe.js:94-249`、`web/test/multi-test.mjs:281-390` |
| 冒烟模型 | 875 图（623 train/252 val）、9 类、YOLOv8n@320、10 epoch、val mAP50 0.40 | 数据/机位/小目标未解决；不是 PPE 准确率 | `docs/ppe-training.md` §4、`eval-data/ppe-runs/smoke/results.csv` |
| 数据 | 本机子集训练图 241/282/200；全量 Safety-helmet 7,035、construction 4,460；PPE_detection 仅 203 个 glove 框 | 类别名不统一、Safety-helmet 映射靠目测、手套实例太少 | `docs/open-datasets.md` §一·五、`eval-data/open/MANIFEST.json:41-96` |
| 多人跟踪 | 双人样例稳定 2 条轨迹；慢放逐帧 ID 切换 72/810（8.9%） | 3 人以上/交叉/长期 re-id 无量化；换 id 会重置 PPE 计时 | `docs/multi-and-objects.md` §六 |
| 评估口径 | MOT17 gt 帧级：TopK 召回 19.4%、精确 69.9%、ID 切换 67/453 | **只评人框**；`evaluate.mjs` 只读 `persons[0]`，无 PPE/多 track 事件 | `docs/open-datasets.md` §四、`web/test/evaluate.mjs:234-270` |
| 导出契约 | 每帧有 `verdicts`（含 ppe 状态）与 `objects` 原始框 | `verdicts[]` **没有 kp/scale**，非主目标的 PPE 几何无法离线重放 | `web/js/app.js:1735-1748`、`docs/frame-schema.md:78-100` |
| 性能 | ORT worker 后 26.4 fps（object 摊薄 0.46ms）；MediaPipe efficientdet CPU 18.3 fps；ORT 主线程 8.2 fps | 640/ROI 成本、WebGPU EP 均无实测 | `docs/multi-and-objects.md` §六 |
| GPU 风险 | efficientdet GPU delegate 首次推理 trap 并污染运行时；默认 CPU + 黑图自检 | 换模型后能否上 GPU 未验证 | `web/js/objects.js:38-55`、`docs/multi-and-objects.md` §二 |
| 许可 | YOLO 全系 AGPL-3.0；MediaPipe Apache-2.0；MOT17 非商用 | 商用路径未决；NC 数据不能进验收报告 | `README.md:481-492`、`docs/open-datasets.md` §二 |

### 17.3 补全计划（P0，做完才有可验收的数字）

#### R11-1 · 正式训练数据：全量、类别统一、来源台账

| 项 | 内容 |
|---|---|
| 问题 | 623 张训练图来自三份子集（241/282/200）；`scripts/prepare-ppe-dataset.py:59` 用目测把 Safety-helmet 的 `0/1` 映射成 `no_helmet/helmet`，而 `docs/open-datasets.md:72-74` 明确说「不能拿目测当类别表」；construction 与 PPE_detection 命名不一致；glove 全库仅 203 框。 |
| 做法 | ① `scripts/fetch-eval-data.py` 增 `--ppe-full`，下全量 7,035 + 4,460 + PPE_detection 全量，沿用 `--repair-labels`；下载后把 `repo/license/split/sha256` 写入 `eval-data/open/MANIFEST.json`。② `scripts/prepare-ppe-dataset.py` 改为从 `eval-data/open/sources.json` 读显式映射，`--strict` 下缺映射直接退出；删掉硬编码 `HELMET_MAP`。③ 新增 `--balance`：按类上限/过采样，输出 `eval-data/ppe-yolo/balance.json`；val 不动，且同一源不能跨 split。④ glove 实例不足 300（工程门槛，非实测）就不训正类，只保留 `no_glove`，在 profile 里显式声明。 |
| 验收 | `npm run report:ppe` 输出每类 train/val n；目标（待实测）：helmet ≥2,000、no_helmet ≥800、vest ≥800、person ≥2,000、glove ≥500、no_glove ≥500，val 每类 ≥100（glove ≥50）；报告必须带每类 n，不用 mAP 单独下结论。 |
| 依赖 / 人 / 工期 | 下载带宽/磁盘；gated 数据需人工申请（可选）；2~3 人日。 |
| 风险 | 映射错会导致 helmet/no_helmet 整体翻转（见 17.7 第 1 条）；跨源重复图造成 val 泄漏；许可需逐源核对。 |

#### R11-2 · 输入分辨率与头部 ROI

| 项 | 内容 |
|---|---|
| 问题 | 默认 `inputSize=320`（`web/js/objects-onnx.js:19`、`web/js/params.js:176`），远景安全帽只有几十像素；`docs/ppe-training.md:146` 已建议 640 或 ROI，但未实现。 |
| 做法 | ① 训练/导出改 `imgsz=640`，`web/profiles/safety-ppe.json` 的 `perception.objects.inputSize` 改 640。② 新增 `perception.objects.roi` 键 `{enabled, source:'head', expand:1.5, minPx:96, maxPerFrame:4}`；在 `web/js/app.js` 的 `loop()`（当前 1470-1509）里对每个 verdict 用 `headBox()` 扩框裁图，调用 `objects-onnx.js` 的新 `detectOnnxBatch()`（按 crop 循环 `session.run`，上限 4 个/帧，沿用 `intervalMs` 门控）。③ 无头远端场景再考虑 `perception.objects.tiles`（见 P2-1）。 |
| 验收 | 远景子集（人框高 <15% 画面高）per-class recall 对比 320 整帧基线；事件 recall 由 R13-1 出数；`throughput-probe` 记录 `objectRunMs` 与 fps。目标（待实测）：远景 recall +10 个百分点，帧率不低于当前 26 fps 的 80%。 |
| 依赖 / 人 / 工期 | R11-1 数据；R13-1 评估器；需 **人出镜**（远景/俯拍/逆光）；4~6 人日。 |
| 风险 | 640 的推理成本按像素数上升（倍数**无实测**，必须用 `throughput-probe` 测）；每人一次 ROI 会成倍增加推理，需设上限和降级。 |

#### R11-3 · ONNX 类别顺序与 profile 的运行时校验

| 项 | 内容 |
|---|---|
| 问题 | `objects-onnx.js:177-179` 只校验「labels 数量 ≤ 模型类别数」；数量相同但顺序错不会报错，只会张冠李戴。 |
| 做法 | ① 导出时生成 sidecar `web/models/<model>.json`：`{labels, inputSize, numClasses, sha256, exported_at, data_yaml_hash}`；② `createOnnxDetector()` 加载 sidecar，`labels` 深比较、`inputSize`/`numClasses` 校验，不一致直接抛错并打印第一处差异；③ 新增 `perception.objects.requireManifest`（默认 `true`），sidecar 缺失即失败；④ `onnx-test.mjs` 增 3 项：顺序错、数量相同顺序错、缺 sidecar。 |
| 验收 | 顺序错在 create 阶段失败，不进入推理；正确 sidecar 通过；`objectInfo` 暴露 `modelHash` 与 `manifest.ok`。 |
| 依赖 / 人 / 工期 | R11-1 数据与训练产物；1~2 人日。 |
| 风险 | 旧模型没有 sidecar 会无法加载，需要一次性迁移脚本。 |

#### R13-1 · 多人 × PPE 事件评估接入

| 项 | 内容 |
|---|---|
| 问题 | `evaluate.mjs:234-247` 的 `personFromFrame()` 只取 `persons[0]`，`replay()` 只跑一条 `SignalEngine/ActionEngine`；labels 没有 PPE 段；导出 `verdicts[]` 只有 bbox/ppe，没有 kp/scale（`app.js:1735-1748`），非主目标无法离线重算几何。 |
| 做法 | ① 新增 `personsFromFrame(frame)`，保留旧语义；② `persons[]` 导出全部人员（含 `kp/kp_world/scale`），`verdicts[]` 只加 `track_uid`/`hands` 与 ppe 状态（几何按 track 从 `persons[]` 关联，**不重复存 kp**）；③ labels 增段 `{action:"ppe", target:"helmet"|"glove", expect:"worn"|"missing"|"unknown", track?:number, startSec,endSec, camera, subject}`；④ 新增 `web/test/ppe-eval.mjs`（或 evaluate 内部 `ppeFrames()`）：从 `frames[].verdicts[].ppe` 读状态与 `streak_ms`，按 track 聚合；label 的 `track` 缺省时按段首 bbox IoU 绑定，绑不上则按「任一人」统计并单列；⑤ 报告新增「PPE 事件」节：per target × camera 的 worn/missing/unknown 混淆、事件 recall/precision + Wilson + n、unknown 弃权率、告警时延、误报事件/小时；⑥ 新 CLI `--min-ppe-recall`、`--max-ppe-fa-per-hour`，未达标退出码 2。 |
| 验收 | 合成帧单测覆盖多 track、unknown 暂停、id 切换、负类混淆；实拍每 target 每机位 ≥30 段（worn/missing/unknown 各 ≥10）；目标（待实测）：helmet 事件 recall ≥0.90、precision ≥0.85、unknown ≤20%、误报 ≤1 次/8h；0 次误报时用 rule of three 报上界。 |
| 依赖 / 人 / 工期 | R13-2 的 `track_uid`；R11-1 标注数据；`docs/eval.md` 增 PPE 标注规则；需 **人出镜**；3~4 人日。 |
| 风险 | 「没戴」与「被遮挡」标注歧义；需在标注协议里写死 unknown 的判据，并抽样双人复核。 |

#### R13-2 · 多目标跟踪 id 与 PPE 状态绑定

| 项 | 内容 |
|---|---|
| 问题 | `PpeMonitor.tracks` 以 `track_id` 为键（`web/js/ppe.js:155,181-191`）；跟踪器超时后发新 id，PPE 连续时长从 0 重新计；两个 profile 把 `maxLostMs` 改成 2000（`safety.json:28`、`safety-ppe.json:44`），与默认 1500 不一致；慢放 ID 切换 8.9%，一个真实缺帽事件可能被切成多段。 |
| 做法 | ① `web/js/track.js` 给轨迹增 `track_uid`（首建分配；同一轨迹对象内不变，跟踪器重建轨迹仍是新 uid）；② `multi.js` 的 `PersonPipelines`、`ppe.js` 的 `PpeMonitor` 键改 `track_uid`，`prune()` 同步；③ `signals.ppe.linkAcrossIds`（默认 `false`）与 `reidWindowMs`（默认 0）保留为后续项：显式开启时，按中心距离/外观门控把新 id 接回旧 uid 并继承 streak；④ 导出与 UI 同时带 `track_uid`，保留 `track_id` 兼容旧评估。 |
| 验收 | 脚本化两人交叉/换 id 单测：旧人的 violation 不转移，新人 streak 从 0；`track_uid` 在同一轨迹内稳定、无 uid 的旧数据回退到 `track_id`；MOT17 `--rate 0.4` A/B 的 ID 切换不劣化（当前基线 72/810）。`linkAcrossIds` 为后续项（默认关闭、未实现），实现前不承诺跨 id 续计时。 |
| 依赖 / 人 / 工期 | R13-1 的导出字段；不需要人出镜；3~5 人日。 |
| 风险 | 误继承会把 A 的违规算到 B 头上，必须有 `link_reason` 审计日志且默认关闭。 |

#### R13-3 · 模型版本与阈值指纹

| 项 | 内容 |
|---|---|
| 问题 | `paramsHash()` 覆盖了 `perception.objects` 与 `signals.ppe` 配置（`params.js:263`），但导出 meta（`app.js:1761-1780`）没有物体后端/模型/权重哈希；两份报告无法回答「是不是同一个检测器」。 |
| 做法 | ① `baseExportMeta()` 增 `objects:{backend, model, inputSize, labelsHash, modelHash}`；② profile 增可选 `perception.objects.modelVersion`；③ `evaluate.mjs`/`accuracy-report.mjs` 报告头打印；④ `--baseline` 在 `modelHash` 不同时警告，需 `--allow-model-change` 才继续比较。 |
| 验收 | 同一参数、不同模型导出的指纹不同；报告显式打印模型与标签哈希；单测覆盖「同参不同模型」告警。 |
| 依赖 / 人 / 工期 | R11-3 的 sidecar；1 人日。 |
| 风险 | 哈希计算拖慢导出——只对模型文件算一次并缓存。 |

### 17.4 优化计划（P1）

#### R13-4 · 时序门槛的误报/漏报曲线

| 项 | 内容 |
|---|---|
| 问题 | `minMs=3000` 是量级参考，没有曲线；`intervalMs=150` 与 `runMs=96` 的关系也没验证。 |
| 做法 | `ppe-eval --sweep-ppe signals.ppe.helmet.minMs=1000,2000,3000,5000,8000`：直接用导出里的 `streak_ms` 重算，不必重跑模型；`objects.intervalMs` 与几何参数需要重放，依赖 R13-1 的 per-track `kp/scale`。 |
| 验收 | 每个阈值点输出事件 recall、误报/小时、n；选 knee 点写进 profile；报告必须同时给漏报和误报。 |
| 依赖 / 人 / 工期 | R13-1、R13-2；需 **人出镜**（带负例的班次片段）；2~3 人日。 |
| 风险 | 在非商用数据上调出的门槛不能直接进商用验收。 |

#### R13-5 · PPE 几何归属 A/B（含跨人泄漏）

| 项 | 内容 |
|---|---|
| 问题 | 头部框半边 `0.55×scale`、腕部 `0.45×scale`（`params.js:137-138`），归属用「框中心落区」；头部框在两人靠近时可能覆盖到别人的帽子，且同一检测框会被多人重复消费（无独占）。 |
| 做法 | ① `headBoxScale` 0.35~0.75、`gloveBoxScale` 0.30~0.65 扫描；② 新增 `signals.ppe.assignment`（`center` 默认 / `exclusive`）：`exclusive` 下每个 object 只归给「框中心到鼻尖/腕点距离 ÷ person.scale」最小的人，超过 `maxAssignDist` 丢弃；③ 保留 `visible=false` 的 bbox 兜底语义（`ppe.js:47-59`）。 |
| 验收 | 两人贴近 ≥30 段（目标）：跨人误判 worn 的目标为 0；单人遮挡段 unknown 率；helmet 事件 recall 不降 >2 个百分点（目标）；按机位分组。 |
| 依赖 / 人 / 工期 | R13-1 评估；需 **人出镜**（两人贴近、交叉、遮挡）；2~4 人日。 |
| 风险 | 独占过严会把正确帽子判丢，表现为漏报。 |

#### R13-6 · 模型选型与许可：Apache/BSD 检测器替代路径

| 项 | 内容 |
|---|---|
| 问题 | Ultralytics YOLO 全系 AGPL-3.0（`README.md:487-492`）；MediaPipe Model Maker 在原生 Windows 装不上（`docs/ppe-training.md:11-16`），`.tflite` 自训路径在本机走不通。 |
| 做法 | 候选：torchvision `ssdlite320_mobilenet_v3_large`（BSD-3）或 PaddleDetection RT-DETR（Apache-2.0，权重许可需逐个核对）。在 `objects-onnx.js` 增加输出格式分支（SSD 的 boxes/scores/labels 与 YOLO 不同）；用 R11-1 同一份数据训练/微调；`ppe-eval` 做 A/B。许可未核实前不写进验收结论。 |
| 验收 | 事件 recall 与 YOLO 基线差 ≤3 个百分点（目标，待实测）；`web/models/` 与依赖树中无 AGPL 产物；`docs/open-datasets.md` 记录每个权重的许可原文链接。 |
| 依赖 / 人 / 工期 | R11-1、R13-1；不需要人出镜；5~8 人日。 |
| 风险 | 精度下降、导出/解码适配成本；RT-DETR 更重（无实测）。 |

#### R13-7 · 跨机位退化与商用数据隔离

| 项 | 内容 |
|---|---|
| 问题 | 只有「按 camera 分组」的动作口径；PPE 没有；MOT17 非商用，而验收报告可能混入 NC 数据。 |
| 做法 | ① labels 的 `camera`（`docs/eval.md:131`）在 `ppe-eval` 里分组，报跨机位退化；② `MANIFEST.json` 增 `license` 字段；③ `ppe-eval --commercial-only` 拒绝 NC 源；④ 报告头打印数据许可清单；⑤ 新增 `scripts/license-audit.mjs`，扫描 `web/models/*.json` 的 `license` 与依赖树。 |
| 验收 | NC 数据进商用报告时退出码非 0；每组 n 与退化幅度；跨机位退化 >10 个百分点（目标）要单列原因。 |
| 依赖 / 人 / 工期 | R13-1、MANIFEST；1~2 人日。 |
| 风险 | 许可判断需人工/法务复核。 |

#### R13-8 · 推理性能：自适应降频与 WebGPU EP

| 项 | 内容 |
|---|---|
| 问题 | `intervalMs=150` 与 `runMs≈96ms` 的关系没有按机器自适应；ORT 主线程 8.2 fps、worker 26.4 fps 是既有实测，但 WebGPU EP 未验证。 |
| 做法 | ① `intervalMs` 自适应：`max(intervalMs, 1.2×objectRunMs)`，上限 500ms；② `state.objectInfo` 暴露 `runMs`/`queueDrops`（`runMs` 已有，`objects-onnx.js:335`）；③ 试 WebGPU EP：`executionProviders:['webgpu','wasm']`，`scripts/fetch-ort.mjs` 增 `ort.webgpu.bundle.min.mjs` + jsep wasm，异常自动回退 wasm；④ 记录 warmup ms。 |
| 验收 | `throughput-probe` 输出 CPU/WebGPU 各 100 帧的框数与 IoU 对比；runMs 降 ≥30%（目标）、fps 不降、零 trap；不达标保持 wasm。 |
| 依赖 / 人 / 工期 | 无实拍依赖；2 人日。 |
| 风险 | WebGPU 在部分机器不可用；降频会拉长 PPE 事件时延（由 R13-4 曲线给出代价）。 |

#### R13-9 · GPU delegate trap 规避与换模型验证清单

| 项 | 内容 |
|---|---|
| 问题 | MediaPipe efficientdet 在 GPU 上首次推理 `divide by zero` 并污染整个 wasm 运行时；换自训模型后能否上 GPU 没有流程。 |
| 做法 | 把「换模型后的 GPU 验证清单」写进 `docs/ppe-training.md` §9：create → 黑图自检 → 真实帧 → 100 帧框数/IoU 对比 → 才写 profile；MediaPipe 后端只用 CPU，ONNX 只走 WebGPU EP；trap 后必须整页重载。 |
| 验收 | 清单逐项打勾；失败自动降级且 `objectInfo.error` 可见；清单全绿才允许 `delegate:'GPU'`。 |
| 依赖 / 人 / 工期 | R13-8；1 人日。 |
| 风险 | 清单通过不等于长期稳定，仍需 24h 挂机观察（目标，无实测）。 |

#### R13-10 · 误报护栏收紧：`requirePositive` 窗口化

| 项 | 内容 |
|---|---|
| 问题 | `saw` 是整场 sticky（`ppe.js:156,173-179`）：只要全场任何一人任何时刻检出过一次正例，护栏对该类永久失效；类别名写错但偶尔误匹配时，会从「全场 unknown」直接翻成「全场 missing」。 |
| 做法 | `saw` 增 `positiveWindowMs`（默认 0 = 现行为）与 `minPositive`（默认 3）；开启后只统计窗口内正例数，不足则维持 `unknown`；导出/UI 增 `reason`（`no_positive` / `config_mismatch` / `occluded`）。 |
| 验收 | 合成用例：一次误匹配不再永久解锁护栏；负例班次误报 ≤1 次/8h（目标）；unknown 率 ≤20%；`reason` 可解释。 |
| 依赖 / 人 / 工期 | R13-1（导出原因字段）；1 人日。 |
| 风险 | 窗口太短会把正常遮挡判成 unknown，需用 R13-4 的曲线定值。 |

### 17.5 P2（增强，暂不排入主线）

| 编号 | 项 | 做法 | 验收 |
|---|---|---|---|
| P2-1 | 物体平铺 + 跨块去重/NMS | 现在 `tiles` 只用于姿态；若开，新增 `mergeTiledObjects()`：坐标映射→按类 NMS→跨块同 label、IoU>0.6 保留高分 | 远景 recall；重复框率 <2%（目标）；帧率代价 |
| P2-2 | 班次级事件聚合 | 把逐帧 `alert` 合成「违规事件」（起止、持续、冷却 `cooldownMs`），输出班次报表 | 事件数与人工复核一致；跨班次不重复计数 |
| P2-3 | person 检测器替代/补充姿态多人 | 用物体检测的 `person` 类或独立 person 检测器给多人框，姿态只做逐人推理 | 见 §18.4 D5，先不排期 |

### 17.6 排期表

| 周 | 主线 | 可并行 | 人出镜 / 数据申请 | 退出条件 |
|---|---|---|---|---|
| W1 | R11-1 数据全量与映射确认 | R11-3、R13-3（无需实拍）；提交 IITU/Aerial 申请 | 数据申请（不阻塞主线） | `report:ppe` 每类 n 达标；sidecar 校验通过 |
| W2 | R13-1 评估器骨架（合成帧） | R13-2 `track_uid` | 写 PPE 标注协议 | `ppe-eval` 合成单测全绿；导出带 kp/scale |
| W3 | R11-2 640 + 头部 ROI | R13-4 阈值扫描（先用旧数据） | **人出镜**：2 人 × 2 机位 | 首个 PPE 事件 recall/precision 数字 |
| W4 | R13-5 几何 A/B | R13-7 许可隔离 | **人出镜**：贴近/交叉/遮挡 | 跨人 FP、unknown 率有数 |
| W5~6 | R13-6 Apache/BSD 检测器 | P2-1 物体平铺、R13-10 护栏收紧 | 否 | 与 YOLO 基线差 ≤3 点（目标） |
| W7 | R13-8 WebGPU / R13-9 GPU 清单 | P2-2 班次聚合 | 否 | 性能与无 trap 报告 |
| W8 | 汇总验收报告 | — | — | 能给出「能不能商用」的结论 |

### 17.7 本线明确不做

- 不把 mAP 当 PPE 验收指标；验收只认事件 recall/precision、班次误报、unknown 弃权率与每类 n。
- 不拿 COCO 模型的 `unknown` 当 PPE 结论（当前 `safety.json` 下全 unknown 是护栏生效，不是 bug）。
- 不用检测器给 PPE 自动标注（模型标模型是循环论证）。
- 不做人脸/身份识别；不做服务端/RTSP；不做端到端视频动作分类。
- 不把 MOT17 等非商用数据写进商用验收报告。

### 17.8 附录 A：审核结论未提到的新缺口

| # | 缺口 | 证据 | 影响 / 建议 |
|---|---|---|---|
| 1 | **Safety-helmet 的类别映射两处说法冲突**：代码按目测硬编码 `0=no_helmet, 1=helmet`，文档却明确说目测不能当类别表 | `scripts/prepare-ppe-dataset.py:59` vs `docs/open-datasets.md:72-74` | 若映射反了，冒烟模型里最好看的 helmet 0.757 / no_helmet 0.531 本身就是标签翻转的产物；R11-1 必须先回源确认 |
| 2 | **导出帧缺每人的 kp/scale**：`verdicts[]` 只有 bbox 与 ppe 结果，没有几何输入 | `web/js/app.js:1735-1748`、`docs/frame-schema.md:78-100` | 非主目标的 headBox/wristBox 无法离线重算，`headBoxScale`/`minMs` 扫描只能对主目标做；R13-1 必须先补导出字段 |
| 3 | **PPE 归属没有「一人一物」约束**：检测框是全局列表，每个人都拿同一批框做中心点查询 | `web/js/ppe.js:74-84`、`web/js/app.js:1563-1565` | 两人靠近时一个人的安全帽中心可能落进另一个人的头部框，造成假 `worn`；R13-5 的 exclusive 归属就是为此 |
| 4 | **`requirePositive` 的 `saw` 是整场 sticky**：只要全场任何一人任何时刻检出过一次正例，护栏对该类永久失效 | `web/js/ppe.js:156,173-179` | 类别名写错但偶尔误匹配时，会从「全场 unknown」直接翻成「全场 missing」；O5 的 `positiveWindowMs/minPositive` 用于收紧（R13-10） |

---

## 18. 两线共享依赖、合并顺序与待拍板事项

### 18.1 合并顺序（契约先行，避免两条线各改一遍）

1. **一次改导出契约**（合并 R12-1 + R13-1 + R13-3 的字段改动）：`pushLog()` 在多人时导出全部 `persons`（含 `kp/kp_world/scale/score`）、`verdicts[]` 增 `hands`/`track_uid` 与 ppe 状态（**几何统一从 `persons[]` 按 track 关联，不重复导出 kp**）、meta 增 `objects` 模型指纹。只加可选字段，schema 仍 `v0`；同步 `web/test/frame-io.mjs`、`autolabel.mjs`、`hardcase.js`、`docs/frame-schema.md`。
2. **评估器分两步**：先在 `evaluate.mjs` 抽 `personsFromFrame()`/逐 track `replay()`（R12-1）；PPE 事件评估先独立为 `web/test/ppe-eval.mjs`（R13-1），跑通并稳定后再决定是否并入主报告，避免一次改动 253 项评估器单测。
3. **跟踪器先加 `track_uid`、不改匹配**：R13-2 不改变 `track_id` 的分配与匹配逻辑，A/B 基线（慢放 72/810）不受影响；`maxLostMs` 在两份 safety profile 中统一回 1500 或写清差异理由。
4. **参数与 profile**：`web/js/params.js` 新键默认关闭；`paramsHash` 必然变化，发布说明写清；profile 只写差分，拟合结果不要写进 `safety.json`。
5. **采集一次拍摄覆盖两条线**：同一批素材同时标注动作/手势段与 PPE 段；`manifest.json` 增 `tasks:["pose","ppe"]`、`camera`、`subject`、`license`。

### 18.2 冲突文件与分工

| 共享面 | 姿态线改动 | 物体线改动 | 冲突文件 | 约定 |
|---|---|---|---|---|
| 评估器 | 逐 track replay、手势归属 | PPE 事件 recall/precision、objects 归属 | `web/test/evaluate.mjs` | 先合 R12-1 的抽象，再加 PPE 指标；同一人负责合并 |
| 导出契约 | `persons` 全量、`verdicts[].hands` | `objects`/`ppe` 字段、`verdicts[].hands/track_uid` | `web/js/app.js` `pushLog()`、`docs/frame-schema.md` | 只增字段，schema 仍 `v0`；几何从 `persons[]` 关联，不重复存；多人口径写 meta |
| 跟踪 | 逐 track 评估口径 | `track_uid`、PPE 计时 | `web/js/track.js`、`multi.js`、`ppe.js` | 先加 uid 不改匹配；A/B 复测用 `--rate 0.4` |
| 参数 | `signals.track/hand/gesture`、`perception.multi` | `signals.ppe`、`perception.objects` | `web/js/params.js` | 分区编辑；新键默认关闭 |
| Profile | `fitness-fit.json`、多人档 | `safety.json`（PPE 后端/类别） | `web/profiles/*.json` | 不要把拟合结果写进 `safety.json` |
| 采集 | 动作/手势段、机位、subject | 安全帽/手套、光照、许可 | `docs/data-collection.md`、`manifest.json` | 同一天拍摄；清单先扩 schema 再加段类型 |
| 测试 | `multi-test`、`eval-test` | `onnx-test`、`headless-ppe-onnx` | `web/test/*.mjs` | 共享 replay 夹具；新增用例分开命名 |
| 准确率面板 | 12 手臂 + 8 手势 | PPE 单独报告 | `accuracy-report.mjs`、`accuracy.json` | 手势与 PPE 不共用同一个 `actions` 字段 |

### 18.3 完成标志

- 姿态线：24 个可标项（2 姿态 + 22 动作/手势/计数）从「0 个数字」变成带 n 与 Wilson 区间的实测值；多人评估能按 track 出数；实时与慢放的 ID 切换差 ≤3 个百分点；README/docs 不再自相矛盾。
- 物体线：PPE 事件 recall/precision、unknown 弃权率、误报/小时按 target × 机位出数；ONNX 类别顺序在加载时校验；训练数据每类 n 达标；商用路径的许可结论明确。
- 两线共同前提：**没有实拍数据就不写准确率**；所有「目标」值在报告里替换为实测值，未实测项显式标注。

### 18.4 需要用户拍板

| # | 问题 | 选项 | 影响 |
|---|---|---|---|
| D1 | 实拍优先级：先 12 手臂 + 2 计数，还是 24 项全量、手势单独一批？ | A 先动作；B 全量一次拍完；C 手势单独 | 影响 2 周排期与标注成本；22 个动作/手势 × 40 ≈ 880 段正例（姿态另算） |
| D2 | 多人产品上限 3 还是 4？ | 3（默认）/ 4 | 3/4 人 ID 切换 8.9% vs 9.3%（无显著差异），但 4 人每帧多一次推理 |
| D3 | 是否允许多人口径把 `MAX_LOG` 降到 6000 帧并导出全量 `persons`？ | 是 / 否 | 决定 R12-1 能否成立；否则多人评估只能做短片段 |
| D4 | 个体校准默认开还是关？`--baseline` 是否改名 `--person-baseline`？ | 默认关 / 默认开；不改名（新增 `--person-baseline`）/ 改名 | 开会破坏「开箱即用」；改名会破坏现有 CI 脚本 |
| D5 | 是否自训 person 检测器替代/补充姿态多人框？ | A 保持姿态 + 平铺；B 用物体检测的 `person` 类；C 独立 RT-DETR/person 检测器 | 夜景 TopK 召回 0.3%~4.2%，B/C 可能救远景，但增加延迟与许可审查 |
| D6 | 是否现在上 WebGPU EP？ | 现在做 / 等 R13-6 模型定稿再做 | 有性能收益但验证面大 |
| D7 | 是否接受 AGPL 依赖？ | 买 Ultralytics Enterprise / 换 Apache·BSD 重训 | 直接决定能否闭源商用 |
| D8 | 是否允许跨 `track_id` 继承 PPE 计时（`track_uid` 的 `linkAcrossIds`）？ | 默认关闭 / 开启并审计 | 开启能减少事件被切碎，但有「把 A 的违规算给 B」的责任风险 |
| D9 | 手套是否升级 violation？「班次」如何定义？ | 保持 suspect / 改 violation；8h / 12h；≤1 次/班次？ | 手小、遮挡多，升级会显著增加申诉；班次定义决定验收口径与样本量 |
| D10 | 验收数据是否必须自有实拍？ | 是 / 允许开源数据做预验收 | 开源数据不能代表本项目机位；MOT17 非商用 |

### 18.5 已拍板（2026-11-05）

| 编号 | 决定 | 执行影响 |
|---|---|---|
| D1 | **C：动作优先，手势单独一批**。第一批 2 姿态 + 12 手臂 + 2 计数（2 人 × front/side）；第二批 8 手势（close 机位，1~2 人）；第三批多人/夜间实拍。 | R2 分两批交付；R7 不阻塞 R2 第一批；24 项全量的目标不变。 |
| D3 | **是**。多人模式 `pushLog()` 导出全部 `persons`，`MAX_LOG=6000` 并写入 meta；单人模式维持 20000。 | R12-1 可开工；导出体积与评估样本量按 6000 帧上限设计。 |
| D7 | **换 Apache/BSD 检测器**：主选 RTMDet（Apache-2.0，OpenMMLab），备选 torchvision SSDlite320（BSD-3）；YOLOv8n 仅作内部冒烟基线，不随产品分发；不购买 Ultralytics Enterprise。 | R13-6 先做输出格式抽象与 sidecar；每个权重许可逐个核对后才写进验收报告。 |

### 18.6 进度记录（2026-11-05，首轮并行开工）

| 编号 | 状态 | 落地 | 测试 |
|---|---|---|---|
| R12-1 | 🟡 代码✅ / 实拍⏳ | 多人导出全量 `persons`（kp/kp_world/scale）、`verdicts[]` 增 `track_uid`/`hands`、`MAX_LOG` 6000/20000 + meta；`evaluate.mjs` 逐 track replay、`label.track`、手势按 track 归属与次近人 margin | eval-test 270、multi-test 72 |
| R12-8 | ✅ | README 版本状态/多人手部描述、`docs/signals.md`、frame-schema、eval.md | — |
| R11-1 | 🟡 代码✅ / 数据⏳ | `prepare-ppe-dataset.py` 改读 `sources.json` 显式映射、`--strict` 缺映射退出、删硬编码 `HELMET_MAP`；全量数据未下载 | py_compile + CLI 冒烟 |
| R11-3 | ✅ 代码 | `scripts/ppe-model-manifest.mjs`、sidecar 校验（labels 顺序/inputSize/numClasses/sha256）、`ppe_smoke.onnx.json` | onnx-test 27 |
| R13-1 | 🟡 骨架✅ / 接入⏳ | `web/test/ppe-eval.mjs`：按 track 聚合事件、label.track 绑定、unknown 弃权、误报/小时、阈值退出码 | self-test 13 |
| R13-2 | 🟡 部分 | `track_uid` 分配、`PpeMonitor` 按 uid 建键、旧数据回退；`linkAcrossIds` 未实现 | ppe-test 32 |
| R13-10 | ✅ 代码 | `positiveWindowMs`/`minPositive`、`reason_code`（no_positive/config_mismatch/occluded） | ppe-test 32 |
| R12-2 | ✅ 代码 | 逐 track 手势稳定器（`TrackShapeStabilizers`）、先归属后分类、多人 ROI 预算（`maxPersonsPerFrame`/`minScalePx`）、`assignHands` 的两道门（bbox 内 + 次近人 margin 0.15） | multi-test 98、logic-test 233 |
| R13-3 | ✅ 代码 | `baseExportMeta().objects`（backend/model/inputSize/modelHash/labelsHash/manifestOk）、报告头打印、`--allow-model-change`、`accuracy-report` 透传 | eval-test 278 |
| 集成 | ✅ | `requireManifest` 透传到 `createObjectDetector`、`pushLog` 导出 `reason_code`、新测试接入 `npm test` | 全量 **831 通过** |

页面级回归（本机无头 Chrome，serve 8799）：`headless-check` 通过、`headless-multi` 19/19（首次冷启动曾因未跑满 20 帧失败，复跑通过）、`headless-ppe-onnx` 退出码 0。

**仍未开工**：R2/R4/R7（需实拍）、R11-2（640 + 头部 ROI）、R13-4~R13-9、R12-3~R12-7。实拍与全量数据下载仍是两条线共同的阻塞项。
R12-2 的遗留：ROI 预算按「人数」而非推理次数计（2 人各缺两侧最多 4 次/帧，PLAN 的 ≤2 次/帧与 fps 指标未实测）；margin 门对并肩/交叉会弃权偏多。

---


---

## 20. 评估器代码审查计划（2026-12-01）

> 触发：一轮「评估器完整程度」验证发现，**测试全绿不等于文档/输出一致**——`docs/eval.md`
> 的旧口径、`--timeline` 表头、`--fit` 用法说明都和后端实际行为对不上。这一节先把已发现的
> 偏差记录在 §20.1，再给出对评估器本身的系统审查计划。审查完成后，发现按「已修 / 未处理」
> 并入 §19，不另建报告文件（与 §19.4 的文档维护口径一致）。

### 20.1 本轮已对齐的文档/输出偏差

| # | 位置 | 原来写的 | 实际行为 | 处理 |
|---|---|---|---|---|
| D-1 | `docs/eval.md` 试点口径 | `near_equipment` 4/2/3（R .667 / P .571） | 3/3/1（R .5 / P .75）；labels 自 11-20 未变 | 已更新为 2026-12-01 复跑值，并注明旧值来历 |
| D-2 | `--timeline` 表头 | `计数(蹲/俯/掌/拿)` | 只有 `clap` / `grasp`（蹲/俯卧撑已下线） | 改为 `计数(掌/拿)` |
| D-3 | `--fit` 报告用法 | 鼓掌 `up` 取 `stand/knee` 的 P5 | 实际取 `clap_baseline/hands_close` 的 P95 | 已改；同时写清角度/比例余量 |
| D-4 | `--dir` 输入格式 | 只写 `.json` 容器与 `.jsonl` | 还接受裸数组、`{records}` | 文档补全 |
| D-5 | LOSO 数据条件 | “要求每份 labels 都填 `subject`” | 至少 2 个带非空字符串 `subject` 的受试；其余告警后跳过 | 文档改为实际条件 |
| D-6 | `--compare` 参数冲突 | 未列 `--baseline` | 实际拒绝 `--baseline` | 文档补上 |
| D-7 | 分组统计空表 | 有素材就渲染分组表 | 没有可评估动作段的分组已跳过 | 文档与代码同步 |
| D-8 | `drainSample` | 不在 `SIGNALS_FOR`，动作表也漏了 | 是 `ARM_FLAG_IDS` 之一，失败证据回退到错误信号 | 已补映射与动作表（§19.7） |
| D-9 | PLAN §19.1 手臂数 | 15 个 | 16 个（`drain_sample` 于 11-18 新增） | 已改为 16，并拆出面板 7 |
| D-10 | README 测试数 | 1511 项 / 338 评估器 | 1523 项 / 349 评估器 | 已更新 |
| D-11 | README 试点口径 | near 4/2/3 | 3/3/1 | 已更新 |
| D-12 | `docs/signals.md` 试点口径 | near 4/2/3 | 3/3/1 | 已更新 |
| D-13 | 准确率样本量 | operating/near `n=6/6、7` | `6/6、6/4`（near 的 precision 只有 4 段） | 已更新 |
| D-14 | sweep 示例 | `actions.reps.clap.down`（clap 已 retired） | 改用 `actions.posture.stand.kneeGt` | 已更新 |
| D-15 | `--autolabel` 计数起点 | “取进入 down 相位那一帧” | 鼓掌/历史是 `down`，拿取是 `reach` | 已更新 |
| D-16 | `--baseline` 输入 | “需要 summary 数组” | 也接受裸 summary 数组 | 已更新 |
| D-17 | 抖动合并语义 | 只写 `mergeMs` 规则 | 抖动统计实际用 `mergeMs=0` | 已写清 |
| D-18 | 共用 labels 的 `head` / `ppe` 段 | 文档说可共用 | 主评估器报“未知动作名”、清单报“未知动作”，exit 2 | 主评估器/清单/分位拟合统一跳过辅助段 + 文档 |
| D-19 | 准确率多人池化 | “原样带过去” | 多 track 按 TP/FN/FP 池化后重算 n/CI | 已写清 |

> 这些是**已经发生的偏差**，不是假设。审查的下一轮要回答的是：还有哪些文档承诺、
> 报告文字、退出码和指标口径没有对应的测试或断言。

### 20.2 目标

1. **一致性**：`docs/eval.md`、README、PLAN 里关于评估器的每条承诺，都能在代码里找到唯一实现，
   且有测试或可复现命令兜底。
2. **可解释**：报告里的每个数字都能追到 TP/FN/FP 的归因与样本量；不出现“静默变绿”。
3. **可回归**：改阈值、改导出契约、改多人/手势路径时，能靠合成 fixture + 基线报告判断有没有
   改变结论。
4. **可维护**：`evaluate.mjs` 已 3345 行；审查给出拆分建议与回归策略，但**拆分不与行为修复
   混在同一次提交**。

### 20.3 范围

| 层 | 文件（2026-12-01 行数） | 审查重点 |
|---|---|---|
| 主评估器 | `web/test/evaluate.mjs`（3345） | 输入、回放、段语义、指标、报告、门槛、拟合、CLI |
| 主评估器单测 | `web/test/eval-test.mjs`（2130） | 覆盖缺口、失败路径、CLI 与函数双路径 |
| 公共读取 | `web/test/frame-io.mjs`（79） | BOM、JSONL、video_time 单调 |
| 准确率桥 | `web/test/accuracy-report.mjs`（218）、`web/js/accuracy.js`（129） | flag→id、池化、样本量、过期指纹 |
| 标注辅助 | `web/test/autolabel.mjs`（240）、`web/js/hardcase.js`（157） | 只产正例、计数起点、反例语法原样落盘 |
| 清单 | `web/test/manifest-check.mjs`（368） | 退出码 0/1/2、截断 labels、覆盖度 |
| 独立评估器 | `ppe-eval.mjs`（1024）、`headpose-eval.mjs`（387）、`handkp-eval.mjs`（497）、`mot17-eval.mjs`（466） | 与主报告的边界、命名/口径是否会被误当成同一份准确率 |
| 文档 | `docs/eval.md`、README「量化动作准确率」、PLAN §12/§13/§19 | 每条承诺 ↔ 代码 |

**不在范围**：模型/阈值本身好不好（需要实拍真值，见 §19.3）；浏览器实时链路（只作为
replay 的对照）；UI 视觉与交互；PPE/头部/手部关键点的精度结论。

### 20.4 审查维度与检查单

#### A. 输入与契约
- 帧格式：`{frames}` / 裸数组 / `{records}` / JSONL / 单行 meta / BOM / CRLF / 空文件；
  读不出来必须报错，不能当成 0 样本。
- 目录：`--dir` 重复、重叠目录、大小写别名、`a.jsonl` 与 `a.frames.json` 同 base、
  无 labels 的帧、重复 clip 名、manifest/report/meta/labels 排除。
- 字段：`persons[].kp/kp_world/hands/bbox/scale/frame_w/frame_h`、`objects`、`objects_ts`、
  `video_time` 缺失或部分缺失时的行为。
- labels：三种时间写法、`startSec` 回绕、越界、`start > end`、NaN、未知动作名、
  `track` 不存在、`expect`/`!`/`none`/`noArm` 冲突。

#### B. 回放一致性（与页面同口径）
- `replaySingle` 与 `replayMulti` 的分叉是否只由 `export_mode`/人数决定；
  `gapMs=1000`、`track_uid` 映射、`assignHands`、grip hands、objects 时序。
- 2D/3D 分支、`legs_trusted`、手部缺失时的退路是否与 `app.js` 一致。
- 方法：同一份确定性回放导出，页面 `actions.flags` 与评估器 `timeline.act.flags`
  逐帧对比（抽 2~3 段：单人、多人、背身挡腿）。

#### C. 段语义与指标
- 正例/反例/`none`/`noArm`/`!动作`/`expect:false` 的 pass 条件与 FP 归因。
- 计数：`count`/`tol`、反例期望 0、负增量、跨段连发、每 20 次误差。
- 手势：正例分母、`minRatio`、弃权四类、`none` 窗口 FP、归属 margin。
- 不变量：`TP+FN = 正例段数`（按 action/track）；`FP` 之和 = 反例段失败归因；
  Wilson 区间包含点估计；`nRecall/nPrecision` 与 summary 行一致。

#### D. 报告真实性
- 每个小节只在有数据时出现；空分组/无手势/无姿态标注不渲染误导性空表。
- `SIGNALS_FOR` 覆盖所有 `POSTURE_IDS` / `FLAG_IDS` / `REP_IDS` / `NO_ARM`；
  失败区间的信号列与动作实际依赖一致。
- 报告文字与计算一致：`--fit` 用法、`--resample` 源帧率、LOSO 条件、门槛单位。
- 方法：对每个动作构造一个 FN 和一个 FP fixture，断言报告表里的
  `关键信号`/`observed`/`falseAlarms` 与 JSON 一致。

#### E. 门槛、对比、拟合、验证
- 退出码：0 / 1（参数或读取错误）/ 2（有段失败或门槛未达标）是否覆盖所有路径。
- 空素材 + 门槛、baseline 未匹配、跨模型 baseline、`--compare` 参数冲突、
  `--resample` + `startFrame`、`--fit-out` 空结果、`--loso` 缺 subject。
- 拟合方向：下限取 P5 − margin、上限取 P95 + margin；两侧取 min/max；整数取整去重；
  `down >= up` / `kneeGt >= kneeLt` 跳过并告警。
- LOSO：训练集/留出集重放的是同一套参数；非字符串 subject 不进训练；
  每折 `fitted` 与参数指纹可追溯。

#### F. 多人 / 手势 / PPE 边界
- 所有汇总键（baseline/sweep/compare/LOSO/accuracy）是否统一用 `(action, track)`；
  旧单人报告的回退是否只在“该动作只有一行”时发生。
- 手势归属与逐 track 分母；`none` 段手势 FP 是否只记一次。
- PPE/头部/手部关键点是否仍明确“不在主报告/不在验收范围”，页面不会误读。

#### G. 健壮性与性能
- 大文件（单人 20000 / 多人 6000 帧）、深目录、符号链接、Windows 路径与大小写、
  非 UTF-8、损坏 JSONL。
- 重放次数：`--sweep` 基准 + 4 变体、LOSO folds × 全部素材、`--compare` 2 遍；
  是否需要缓存 timeline、是否会出现内存峰值。
- 3345 行单文件的拆分建议：输入 / 回放 / 指标 / 报告 / CLI；**先加快照回归，再搬代码**。

#### H. 测试覆盖
- `evaluate.mjs` 的导出函数是否都有直接单测；CLI 路径与函数路径是否都覆盖。
- 失败路径（throw / exit 1 / exit 2）是否有测试，而不是只测 happy path。
- 用「文档承诺 → 测试名」映射表找空档；优先补：
  输入格式矩阵、FP 归因、baseline 回退、多人键、手势弃权、报告小节空/非空。

### 20.5 高风险点（按当前行号）

| 位置 | 风险 |
|---|---|
| `loadFrames` / `parseJsonl`（~171–222） | 格式嗅探把 meta 当帧、BOM/多行、空文件静默 |
| `replay` / `replaySingle` / `replayMulti`（~340–432） | 单人/多人双路径漂移、track/uid、手部归属 |
| `resolveRange`（~443） | `video_time` 回绕、`find` 取第一次命中、越界 |
| `activeRanges`（~489） | 区间合并与翻转次数；mergeMs=0 的边界 |
| `gestureFrames`（~680） | 归属、弃权分母、主目标回退 |
| `segmentTrack`（~979） | uid 优先/id 回退、缺 track 报错 |
| `evaluateClip`（~1020） | 反例 FP 归因、none/noArm 边界、latency |
| `gestureSummary` / `summarize`（~1159 / ~1262） | 池化、n、track 键、FP 重复计 |
| `postureConfusion`（~1357） | 同帧多真值冲突、`!姿态` 跳过 |
| `fitThresholds` / `fitToParams`（~1621 / ~1732） | 按 track 取信号、映射方向、空结果 |
| `evaluateGates`（~1907） | baseline 匹配/回退、missing 数据、未匹配 |
| `toMarkdown`（~2481） | 报告文字与小节真实性 |
| `autoLabelClip`（~2626） | 计数周期起点、retired 动作 |
| `runSingle` / `runLoso` / `runSweep`（~3000+） | 重放次数、退出码、重采样告警 |
| `pairsFromDir` / `labeledPairsFromDir` | 配对、去重、大小写、重叠目录 |

### 20.6 方法

1. **文档-代码对账**：逐条抄下 `docs/eval.md` 的承诺，标代码位置与测试名；没有测试的标红。
2. **合成 fixture**：为每个动作构造已知 TP/FN/FP 的最小片段，覆盖正例、反例、none、noArm。
3. **对账报告**：同一份 JSON 与 Markdown 交叉检查（summary ↔ 门槛 ↔ 逐段明细）。
4. **页面 vs 离线**：用确定性回放导出，逐帧对比页面 flags 与评估器 timeline。
5. **故障注入**：坏 JSON、空目录、缺字段、跨模型 baseline、参数冲突，确认都显式失败。
6. **不变量检查**：TP+FN、FP 归因总和、Wilson 边界、计数误差单调性。
7. **人工走读**：按 A–H 维度逐段读代码；测试只作为证据，不作为审查结论。

### 20.7 交付物

- 本文 §20.1 的偏差表持续更新；审查发现按严重度（P0/P1/P2）记在 §20.5 下方，
  修复后并入 §19，**不新建审核报告文件**（与 §19.4 的清理口径一致）。
- 新增/修改的测试：`eval-test.mjs`、`accuracy-test.mjs`、`manifest-test.mjs` 等。
- 文档修正：`docs/eval.md`、README 验证清单、PLAN 状态。
- 若拆分 `evaluate.mjs`：单独的 refactor 提交，先落快照测试，行为零变化。

### 20.8 排期（建议）

| 阶段 | 内容 | 人日 |
|---|---|---|
| 0 | 对账表 + fixture 清单（A/H） | 0.5 |
| 1 | 输入与回放（A/B） | 1.5 |
| 2 | 段语义、指标、报告（C/D） | 1.5 |
| 3 | 门槛、拟合、LOSO、对比（E） | 1 |
| 4 | 多人/手势/PPE 边界（F） | 0.5 |
| 5 | 健壮性/性能与拆分评估（G） | 0.5 |
| 6 | 修复 + 测试 + 文档（D 类） | 1 |
| 合计 |  | **6.5 人日** |

### 20.9 验收标准

1. `docs/eval.md` / README / PLAN 中评估器的每个 CLI 参数、报告小节、退出码都有代码位置与测试。
2. 不存在静默绿灯：空素材 + 门槛、baseline 未匹配、未知动作、缺 hands/objects/profile、
   手势门槛无数据，都必须显式失败或明确告警。
3. 合成 fixture 与试点数据上，C/D 的不变量全部成立；报告文字与实际计算一致。
4. 所有 P0 修复；P1 修复或写入 §19.3；P2 分级记录。
5. `npm test` 全绿；`npm run eval` 的指标变化能逐条解释（或明确“未变”）。
6. 文档 diff 经过第二轮校对，不再出现“测试数/动作数/阈值口径”这类可机械核对的偏差。

### 20.10 风险与边界

- **审查会改行为**：任何阈值/归因改动都可能改变试点数字；用固定 fixture + 基线报告
  对比，先证明“为什么变”，再接受变化。
- **实拍数据不足**：审查能证明“代码按文档跑”，不能证明“对真实场景准”；后者仍是 §19.3
  的数据缺口。
- **单文件重构风险**：3345 行拆分会引入行为漂移；拆分为独立阶段，先快照后搬移。
- **不要把独立评估器混成一个数字**：PPE/头部/手部关键点有各自的口径与样本，
  审查只检查边界与命名，不把它们并进主报告。

### 20.11 执行记录

#### 第一轮（2026-12-01）

| 维度 | 状态 | 做了什么 |
|---|---|---|
| A 输入与契约 | ✅ 第一轮 | 输入矩阵单测（裸数组 / `{records}` / 单帧 / JSONL / CRLF / BOM / 空文件 / 坏行）；`--dir`/`--input`、`--labels`/`--dir`、`--autolabel`/`--timeline` 互斥；起点晚于终点报错；有 labels 但 0 帧报错 |
| C 段语义与指标 | ✅ 部分 | 新增 TP+FN、FP 归因总和、Wilson 包含点估计、`n` 一致的不变量测试；空 baseline 判失败；手势门槛按 gesture 段判定 |
| D 报告真实性 | ✅ 部分 | `--fit` 无分位时不渲染空表；「baseline 为空」进入门槛表；文档与报告文字同步 |
| E 门槛/拟合/LOSO | ✅ 部分 | CLI 参数组合退出码 1 全覆盖（18 种）；`--max-drop` 值域；LOSO 门槛已有测试 |
| B 回放一致性 | ✅ 单人一段 / ⬜ 多段 | 新增 `scripts/replay-consistency.mjs`；15s/150 帧 pilot-panel 确定性回放逐帧对账，修 `kp_world` 导出精度（1cm→1mm）后 0 差异（详见 §19.8）。多人 / 背身挡腿对账未做 |
| F 多人/手势/PPE 边界 | ✅ 现有覆盖 | 多人逐 track、手势归属、PPE 独立评估器边界已有单测；本轮未新增 |
| G 健壮性/性能/拆分 | ⬜ 未做 | 大文件、深目录、符号链接、重放内存峰值未测；3345 行拆分需先落快照回归 |
| H 测试覆盖 | ✅ 第一轮 | 失败路径与 CLI 双路径补齐；`frame-io` 空文件/坏行有直接单测 |

发现与修复见 §19.8。

#### 第二轮（2026-12-01）

| 维度 | 状态 | 做了什么 |
|---|---|---|
| B 回放一致性 | ✅ 单人 + 多人 + 背身段 | 多人 30 帧 / 60 人帧 0 差异；背身段 122 可比较帧仅 1 帧 `handAtHead` 边界差（导出量化 + 350ms Hold，不影响段级指标）；工具支持逐 `verdicts` 对 track。详见 §19.9 |
| G 健壮性/性能/拆分 | ✅ 评估完成 / ⬜ 拆分未执行 | 20000 帧单人 557ms、RSS 301MB；6000 帧 ×2 人 366ms；20 层深目录 + 中文/空格路径正常；符号链接目录不遍历。新增 `eval-bench.mjs`；快照回归 [37] 已落，拆分方案见 §19.9 |
| H 测试覆盖 | ✅ 第二轮 | `eval-test` 393、`npm test` 1572；快照回归锁住 summary / 混淆 / 共现 / 手势 / 时延 |

下一轮（若继续）：独立评估器（PPE/头部/手部关键点）逐项走读、评估背身 1 帧边界是否值得进一步处理。

#### 第三轮（2026-12-01）：evaluate.mjs 拆分

| 项 | 结果 |
|---|---|
| 结构 | `evaluate.mjs` 595（CLI + re-export）；`eval/input.mjs` 303、`replay.mjs` 304、`metrics.mjs` 1072、`fit.mjs` 287、`gates.mjs` 288、`report.mjs` 643 |
| 行为 | 纯搬移；`eval-test` 393（含快照）、`npm test` 1572 全绿；公共 API 与所有消费方导入路径未变 |
| 依赖 | input / replay 独立；metrics→replay；fit→metrics/replay；gates→metrics；report→gates/metrics/replay；evaluate→全部 |
| 未做 | metrics 1072 行不再细拆；独立评估器逐项走读；未单独 commit |



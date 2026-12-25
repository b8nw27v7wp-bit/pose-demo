# 评估与阈值拟合

CHANGELOG §12.3 的 A（评估集）与 B（阈值拟合）落地在这份文档 + `web/test/evaluate.mjs`
（CLI 与公共 re-export）及其实现模块 `web/test/eval/*`（input / replay / metrics / fit / gates / report）。
**没有这一步，"动作不准"永远是感觉，不是数字。**

## 一轮完整流程

采集协议（机位/光照/人数/反例）见 `docs/data-collection.md`，这里只列命令。

> 下面的 `--dir eval-data` 是通用写法。本仓库的真实标注在 `eval-data/incoming`、
> `refuel/eval`、`negative/eval` 等子目录；默认请用 `npm run eval` / `npm run accuracy`
> （已带 `--recursive` 和 `pilot-panel`）。直接 `--dir eval-data` 只会扫到顶层的合成样例。
> 也不要把 `--recursive` 指向 `eval-data` 根目录：`incoming/neg-eq` 与 `negative/eval`
> 是同一批负例的不同 fps 导出，会重复计数（评估器会按重复 clip 名告警）。

```bash
# 1. 录素材（这一步只能人来做：摄像头前做动作，录屏或用 Demo 上传视频）
#    Demo 里点「导出」得到 .jsonl（一行一帧），放到 eval-data/a.jsonl

# 2. 先出正例草稿，再人工补反例
node web/test/autolabel.mjs --input eval-data/a.jsonl        # 独立工具
#    → eval-data/a.labels.draft.json
node web/test/evaluate.mjs --input eval-data/a.jsonl --autolabel --out eval-data/a.labels.draft.json   # 内置开关（动作清单相同，计数段逐次 count:1）
node web/test/evaluate.mjs --input eval-data/a.jsonl --timeline --every 5
#    对照时间线改边界、删误报，补 none / !动作 / noArm 反例段；遮挡/背身段标 abstain + scene，另存为 eval-data/a.labels.json

# 3. 登记到清单并检查采够没有（0 达标 / 2 覆盖不足 / 1 清单有错）
node web/test/manifest-check.mjs --init --dir eval-data
node web/test/manifest-check.mjs --manifest eval-data/manifest.json

# 4. 复算 + 打分
node web/test/evaluate.mjs --dir eval-data --report eval-data/report.md

# 5. 看报告：每动作 recall/precision（含 Wilson 95% 区间）、按场景/条件分组、弃权通过率、hands-only、失败区间与关键信号极值、混淆矩阵、分组、时延与抖动
node web/test/evaluate.mjs --dir eval-data --min-recall 0.9 --min-precision 0.85 --max-count-err 1
# 6. 未达标退出码 2，可直接进 CI
```

`autolabel` 只生成正例（当前规则判出来的姿态/手臂/计数），**不会生成 `none`**；
只跑它不补反例，precision 永远是 1，等于没测。

不带 `--dir` 也可以单段跑：

```bash
node web/test/evaluate.mjs --input eval-data/a.jsonl --labels eval-data/a.labels.json --json
```

`--dir` 同时认 `.json`（旧版 `{frames}` 容器、裸数组、`{records}`）和 `.jsonl`（当前导出格式，
含 Windows 编辑器另存的「UTF-8 with BOM」）；
`*.labels.json` 与 `*.labels.draft.json` 不会被当成帧文件。

`--dir` 可以重复；`--recursive` 会递归子目录，但**只返回有同名 `.labels.json` 的配对**，
不会把 `eval-data` 下的视频/训练图当成样本。同一目录里 `a.jsonl` 与 `a.frames.json`
是同一段素材的两种导出，只配对一次（优先当前 JSONL）；Windows 上 labels/帧按大小写
不敏感配对，同一份 labels 不会因多个帧别名被重复计数。

`--dir` 与 `--input` 只能二选一（混用会报错，避免「以为评估了单个文件、实际扫了目录」）；
`--labels` 只能配 `--input`，`--dir` 会自动配对同名 labels。`--autolabel` 与 `--timeline`
也只能二选一。单文件输入还接受「单条帧记录」（带 `ts` 或 `persons` 的 JSON 对象），
输出 `setFrame` 时可直接复算。被跳过的孤儿 labels、同 base 的重复帧别名与重复 clip 名
会写进报告头的「⚠ 扫描告警」，不只打在控制台。

**读不出来必须报错，不能当成 0 样本**：空文件报「空文件」；JSONL 某一行不是合法 JSON
报出行号；有 labels 但帧文件是 0 帧（空导出/导出中断）报「0 帧」；目录里没有任何
可评估的动作段（没 labels，或只有 `head`/`ppe` 辅助段）也会报错——空素材 + 门槛
不会以 0 段「达标」收场。时间范围同样不能越界：`startFrame`/`endFrame` 超出
`0~帧数-1`、或整段时间区间完全落在素材/视频之外，都按标注错误报错（退出码 1），
不会被夹到首/末帧后记成模型漏判。当前试点口径直接跑：

```bash
npm run eval
# 等价：node web/test/evaluate.mjs --dir eval-data/incoming --recursive \
#   --profile web/profiles/pilot-panel.json
```

> **2026-12-22 当前口径**（本机 `npm run eval` 复跑）：`pilot-panel`（固定机位/单人/panel-only）
> 在 583 帧、9 段（1 段 58s 正例演示 + 8 段硬负例）上：operating 4TP/2FN/4FP（R .667 / P .50），
> near_equipment 5/1/2（R .833 / P .714）。12-03 把 operating 保持窗 1500→1000ms，并让
> nearEquipment 对「伏身作业的宽框」放宽竖直门（`uprightBoxRelaxed`），当时复跑为 5/1/4；
> 12-07 的 Hold 语义修正（`maxGap` 断档不再计入保持时长）后，24.4–31.8s 正例段不再达到
> 1000ms 有效保持（旧 Hold 把 200ms false 帧与 400ms 未检出时间算进了时长），记为 FN →
> **4/2/4**（见 CHANGELOG §22.11）。
> 仍未通过的失败集中在两处：a) **特写镜头**（只有手/前臂/设备，没有工人躯干）与短暂停顿——
> 关键点模型会在特写上「脑补」出完整骨架，几何门分不出它和真工人；b) 24.4–31.8s 段的人体
> 在 5fps 导出里断断续续（37 帧里 18 帧未检出人，最长连续真值 0.8s）。要再提高只能引入
> 外观/人体检测证据（见 CHANGELOG §19.16）。n<20，页面只显示「样本不足」；
> 这组数字只说明“规则在这批素材上可用”，不是泛化准确率。
> （2026-11-20 的旧记录是 near_equipment 4/2/3；labels 未变，11-20 审核修复后行为变了，
> 以本机复跑为准。）

### 两套口径（2026-12-22 起）

| 口径 | 数据 | 跑法 | 用途 |
|---|---|---|---|
| pilot（开发集自评） | `eval-data/incoming` 递归（583 帧 / 9 段） | `npm run eval`、`npm run accuracy`（`pilot-panel` 档） | 页面「准确率」与 README 里的 operating / near 数字；**不是验收数字** |
| real-eval（真实素材回归基线） | `eval-data/real-eval`（5 段人工标注 / 765 帧，单人 track 0） | `npm run eval:real`（`refuel` 档 + `--allow-camera-mismatch`，报告写 `eval-data/real-eval/report-refuel.md`） | 改门/改阈值后的回归对照（跨机位借 ROI，报告头会写机位不匹配警告）；退出码 2 = 有失败段或门槛未过，属正常结果 |

> real-eval 的逐段标注说明与基线表见 `eval-data/real-eval/README.md`（数据目录不进 git）。
> 只跑 `refuel` 档：默认档没有 ROI，`operating` / `near_equipment` 恒不判；`pilot-panel` 需要物体检测框，这批导出没有 `objects`。

### RTMPose 感知层 A/B（2026-12-23，实验记录，不改 pilot 口径）

#### 阈值重写前（12:14 导出）

同一批原视频、同一 `scripts/deterministic-replay.mjs --fps=5` 网格（5 段人工标注 / 765 帧，`refuel` 档 +
`--allow-camera-mismatch`，当时报告头 `paramsHash fnv1a:2bf4e5ac`）分别用 MediaPipe `full` / `rtmpose-m` / `rtmpose-s`
重新导出再评估（报告在 `eval-data/rtmpose-eval/report-*.md`，不进 git；表格为 TP/FN/FP）：

| 模型 | operating | near_equipment | crouch | drainSample | 杂散手臂 flag（FP） |
|---|---|---|---|---|---|
| MediaPipe `full` | 4/0/4 | 4/1/0 | 2/0/0 | 1/1/0 | 0 |
| `rtmpose-m`（默认档，重写前） | 4/0/4 | 4/1/0 | 2/0/0 | 0/2/0 | armRaised 1、armsOpen 1、handAtHead 1（均在 `real-xfmr`） |
| `rtmpose-s`（重写前） | 4/0/4 | 4/1/0 | 2/0/0 | 1/1/0 | 同上 |

- 重写前结论只到「同批素材上 operating / near / crouch 持平」：`rtmpose-m` 在 `real-a320` 150 帧全 0 检出（手部/设备特写
  不造伪人；near_equipment 正例 190.1–191.5s 与 MediaPipe 一样漏）、`drainSample` 0/2、`real-xfmr` 多 3 个杂散 flag。
- `b787-vcheck-4s`（4s 背身上半身 20 帧）同网格：MediaPipe `full` 人 5/20、operating 0；`rtmpose-m/s` 人 20/20、operating 12/20
  （`npm run check:rtmpose` 固化了 RTMPose 这一侧；阈值重写后本机复跑仍为 20/20、12/20、`poseEMA` ≈257ms）。

#### 分数校准与专属阈值重写后（本轮重导，2026-12-23 晚）

机制：`scoreScale 1.6 / scoreOffset -0.1` 线性校准 SimCC 分数，`personGate` 按档位用 `0.42 / 0.25`，
`resolveParamsForModel` 给 RTMPose 合并 `perception.rtmpose.thresholds`（`maxReach 1.8`、`raisedElevMax2d 70`、
收紧 `head` 门、2D `drain` 膝角区间 + `wristHipMax -0.1`、`pointDir` `fallback2d` 等；MediaPipe 默认逐位不变）。
阈值重写后 RTMPose 导出放在 `eval-data/rtm-thresholds/`（不进 git），页面当场 `actions` 快照与离线 `evaluate.mjs`
`replay` 两套口径用 `eval-data/incoming/_inspect/compare-page-vs-replay.mjs` 汇总（结果 JSON：
`eval-data/rtm-thresholds/page-vs-replay-metrics.json`）。下面表格数值均为 `evaluate.mjs`「按动作汇总」的**段级 TP/FN/FP**（末三行只列 FP 计数）。

**A. 跨机位 5 段 real-eval**（765 帧、5fps 同网格，`refuel` 档 + `--allow-camera-mismatch`；报告头参数指纹 `fnv1a:d0e92c75`）：

| 动作 | MP `full`（页面 = 离线 replay） | RTMPose-m 页面当场 | RTMPose-m 离线 replay | RTMPose-s（页面 = 离线 replay） |
|---|---|---|---|---|
| `crouch` | 2/0/0 | 2/0/0 | 2/0/0 | 2/0/0 |
| `drainSample` | 1/1/0 | 2/0/0 | 2/0/0 | 2/0/0 |
| `nearEquipment` | 4/1/0 | 4/1/0 | 4/1/0 | 4/1/0 |
| `operating` | 4/0/4 | 4/0/4 | 4/0/4 | 4/0/4 |
| `armRaised` | 0 | 0 | 0 | 0 |
| `armsOpen`（FP） | 0 | 0 | 0 | 1 |
| `handAtHead`（FP） | 0 | 0 | 0 | 0 |

（报告：`eval-data/rtm-thresholds/report-mp-full.md`、`report-rt-m.md`、`report-rt-s.md`，exit 2 为有未通过段的正常返回。
`RTMPose-m 离线 replay` 一格原报告 `report-rt-m.md` 记录为 `2/0/1`，属 2026-12-25 回放收敛前的旧 `replaySingle` 结果；
同日改用 `PersonPipelines` + `verdicts[].hands` 后复评同一批导出为 `2/0/0`，与页面一致，见下。）

> 这批导出早于「`paramsHash` 按模型解析」的收口修复（`CHANGELOG.md` §26），所以导出 meta 与报告头都是旧口径 `fnv1a:d0e92c75`。
> 当前代码下同一 `refuel` 档：`full` 为 `fnv1a:d0e92c75`、`rtmpose-m` 为 `fnv1a:217a2d70`；2026-12-25 起评估报告头的 `paramsHash` 在评估素材解析到单一模型时按该模型的生效阈值计算（如 `refuel` + `rtmpose-m` 报告头即为 `217a2d70`，同时保留 `profileHash=d0e92c75` 与 `paramsModel` 字段），离线 `replay()` 同样按导出 `meta.model` 套 RTMPose 阈值。

- **页面实际效果**：`rtmpose-m` 与 MP `full` 相比没有一项变差，`drainSample` 两段正例全召回（MP 漏 `real-xfmr`），
  且重写前的 3 个杂散手臂 flag FP 全部清零（`real-xfmr` 页面判定 9/9 通过）。
  `rtmpose-m` 页面未通过 5 段：`real-a320:nearEquipment`、`real-b787:operating`、`real-walk:noArm`、
  `real-walk:operating`、`transformer-crouch-seg2:operating`——与 MP `full` 6 个未通过段中的 5 段完全一致
  （MP 多出的那段 `real-xfmr:drainSample` 在 RTMPose-m 上通过了）。
- **`rtmpose-s` 的剩余误报**：`real-xfmr` 的 `!arms_open` 反例窗口在 video_time 30.1s、30.3s 共 2 帧亮 `armsOpen`
  （页面与离线 replay 一致）；`armsOpen` 是双臂平展信号，不受只作用于举手的 `raisedElevMax2d` 约束。
- **原离线 `replay` 多出 1 个 `drainSample` FP（2/0/1）的根因与修复（2026-12-25 已收口）**：该 FP 在 `seg2` 106.5s。
  `seg2` 在帧 149–156 有约 1.6s 无人断档，页面 `PersonPipelines`（`gapMs=1000`）在人回来时重置状态机，而旧离线单人
  `replaySingle` 不做 1s 断档重置且用整帧 `frame.hands` 重算手状态，残留状态凑亮了 `drainSample` 与 `grasp+1`。
  **当前处理**：仅对 `meta.model` 为 `rtmpose-m/s` 的导出，离线 `replay()` 改走 `PersonPipelines`（gapMs=1000）并优先用导出
  `verdicts[].hands`（页面当时消费的手槽），MediaPipe 仍走旧 `replaySingle` 不动。实测同一批导出 `replay-consistency`：
  `seg2` 字段差异 **49→0（exit 0）**、`refuel58` **1→0**、`real-b787`/`real-walk` 保持 0；`real-xfmr` 从 10 降为 **6 帧 /
  8 字段差异**（`replay-consistency` 现在对单边 empty 也会计差异、有差异退出码为 1）。**剩余 6 帧的根因已实证（2026-12-25）**：
  `scripts/probe-export-quantized.mjs` 在同一素材（`transformer_sample.mp4` 0–60s、5fps 300 帧、`refuel` 档、手部
  CPU delegate）上用真页面重放并逐帧留「原精度 lastResult」：页面当场 actions 与原导出 **0 差异**（复现原导出）、
  原精度重放 vs 页面 **0 差异**、导出取整帧重放复现 **6 帧/8 字段**（帧 30 / 33 / 237–240）、原精度按导出精度取整后
  与导出帧逐字段 **0 差异** → 确为导出取整（`kp` 0.1px、`visibility/score/scale` 0.01）在阈值边界的翻转；
  `replay-consistency` 通过旁车证明文件把这 8 处单列为 `quantizedDiff`（`unexplained=0`，退出码仍为 1，见下文
  「页面 vs 离线逐帧对账」）。`--compare` 也改为按各 profile 声明的 `model` 合并模型专属阈值（避免 A/B 被 `meta.model` 压成同套）。

**B. 同机位 `refuel58` A/B**（`oil-sample-demo.mp4` 0–58s、5fps 共 290 帧，标签 `refuel-operating.labels.json`，
`refuel` 原生相机 `refuel-demo`，**不加 `--allow-camera-mismatch`**）：

| 动作 | MP `full` 页面（= 离线 replay） | RTMPose-m 页面（= 离线 replay） |
|---|---|---|
| `operating` | 3/3/3 | 3/3/0 |
| `nearEquipment` | 4/2/3 | 3/3/0 |

（报告：`eval-data/rtm-thresholds/report-refuel58-mp-full.md`、`report-refuel58-rt-m.md`，各 290 帧、`skipped=0`。）

- RTMPose-m 在这组同机位下 **7 个 `!operating` / `!near_equipment` 反例段全部通过（0 FP）**，两组口径与离线 `replay`
  完全一致；漏掉的 3 段正例相同（`20.389–23.936s`、`37.1–39.263s`、`46.995–48.876s`），评估详情显示这些窗口里
  `reach_L/R` 均为 `null`、`observed: []`（手腕不可用/未形成手臂信号，属漏检方向而非阈值误放行）。其中
  `20.4–23.9s` 与 `37.1–39.3s` MP `full` 也漏；MP 漏的 `24.4–31.7s` RTMPose-m 收到了，但 MP 收到的 `47.0–48.9s`
  RTMPose-m 漏了（该段 MP 在 `wrist:missing` 下靠肘部信号成立，见报告条件分桶，RTMPose 侧未逐帧展开归因，不作推断）。
- 这组数据说明同机位 ROI 下 RTMPose 的误报显著少于 MP `full`（各 3 个 FP 降为 0），代价是 `nearEquipment` 少收 1 个正例段；
  样本只有 1 段 58s 片（6 正 / 7 反），不能当泛化精度。

- **pilot 数字（README / 本节上方 / `web/accuracy.json`）仍以 MediaPipe `full` 为准**；RTMPose 尚未在 `pilot-panel`
  口径（含设备物体框）重跑或标定，不替换 pilot 口径。完整记录见 `CHANGELOG.md` §24、§25。

想先确认工具本身是好的，用合成样例（**不是实拍，不能用来定阈值**）：

```bash
node web/test/make-sample.mjs
node web/test/evaluate.mjs --dir eval-data
```

## 试点验收口径（2026-11-20）

对外演示/试点默认用 `web/profiles/pilot-panel.json`，验收只覆盖能拿证据的部分：

- **在范围内**：固定机位、单人、panel 设备 ROI 明确的 `operating` / `drain_sample` /
  `near_equipment`；姿态与上半身只作上下文。
- **不在范围内**：多人、8 类手势精度、PPE 准确率、头部角度精度、`oil_sample`、
  valve/gauge 作为主判据、跨机位/换人泛化。引擎仍会算这些信号，但不得写进验收。
- **关键点精度**：无真值时代理指标（抖动 / 骨长 CV / 尺度 CV）已可跑，见
  `docs/signals.md`「手部关键点质量」；**准确率**（PCK/MPJPE）需要 `handkp-gt v0` 真值，
  仍不在本轮验收范围。命令 `node web/test/handkp-eval.mjs --input <raw-export.jsonl> [--gt <gt.json>]`。
  没有检出任何手、或给了 GT 却一只都没匹配时退出码 1（不输出全 0 报告）；有 GT 时报告标题
  与口径改为「含 GT」。独立工具，不并入 `evaluate.mjs` 主报告。
- **验收数字**：每个方向 n≥20 才报百分比；同时报 Wilson 95%CI、事件时延/抖动、误报/小时。
  当前 `web/accuracy.json` 只有 operating/near 两项有数据（n=6/6、6/7，2026-12-03 复跑），**样本不足**。
- **跨机位**：labels 写 `camera`（clip 级或段级），报告按机位分组并给跨组退化；
  PPE 用 `ppe-eval.mjs` 的 `target×camera` 分组。换机位必须重画 ROI、重标、重跑。
- **A/B 与帧率**：一律用 `scripts/deterministic-replay.mjs` 固定 fps 导出后再比；
同一段素材不同导出口径（旧 563 帧导出 TP5/FN1/FP3、当前 583 帧口径见本节上方的 operating/near 数字）不能混用。

## 场景 pilot（2026-11-27，代理标注，待人工复核）

第一批按场景拆开的数字，用来验证「场景 / 弃权 / 条件分桶」这条管线在真实导出上能跑通，
**不是验收数字**。labels 由代理按 2s 接触表起草（`runs/pilot-*.labels.json`，不入 git），
把长活动切成 4~5s 的小段让 recall 能反映「哪几段完全没判出」；切段位置是任意的，会直接影响 recall。

| 素材 / 场景 | 标注 | 结果 |
|---|---|---|
| b787-jar · `back` · `operating` | 8 段 × 4s（313–345s，工人背身双手在面板/阀门上） | recall **0.5**（4/8，95%CI 0.21–0.79）；back 段 precision **1**（4/4） |
| b787-jar · `back` · `near_equipment` | 4 段 × 8s（同一区间） | recall **0.25**（1/4） |
| b787-jar · `front` · `!operating` | 4 段（345.5–363s，转身整理面罩/交谈） | 2 段出现误报 → operating precision 总体 **0.667**（4/6） |
| b787-jar · `occluded` · `abstain` | 3 段（295–313s，只有头/设备特写） | 通过 **3/3**，误断言率 **0** |
| transformer · `upper_body`+`lost_kp` · `crouch` | 6 段 × 5s（75–105s，蹲/跪在变压器旁操作） | recall **0.333**（2/6）；帧级混淆：crouch→upper_lean **129/148**，行召回 **0.08** |
| transformer · `occluded` · `abstain` | 2 段（105–115s，只剩手/前臂与取样管） | 通过 **0/2**，误断言率 **0.588**（handAtHead×2、armRaised、carrying） |

两点直接可用的观察：

- **背身段的 `facing` 信号与人工 scene 标签冲突（已处理口径）**：b787 的 12 个 `back` 段
  全部被信号判成 `front`（3D 路径，confidence 0.95）——MediaPipe 把背身者的左右肩按
  「正对镜头」标了，2D 与 3D 共用同一套标签，所以两条路径一起错。条件分桶现在以人工
  `scene` 为准，并把 12 段记为 `facing:back` + `facing_conflict`，不再冒充正面桶；
  模型侧 `body.facing` 仍会是 `front`，这条素材上不要把它当真值（见 `docs/signals.md` §三·八·七）。
- **hands-only 现有导出里没有真实样本**：transformer 的手特写仍带着一个伪人（`persons` 非空），
  只有合成冒烟与单张裁图；真实 hands-only 的 `decidedRate` 仍待采集。

## 报告包含什么

按顺序：

1. **按动作汇总**：TP / FN / FP、recall 与 precision（Wilson 95% 区间 + n）、计数误差（每 20 次的绝对误差）；多人素材按 `(track, 动作)` 出行，标了 `side` 的再按 `(动作, 侧)` 单独出行
2. **门槛**：配置了 `--min-recall` / `--min-precision` / `--max-count-err` / `--min-gesture-recall` / `--max-gesture-abstain` / `--min-abstain-pass` / `--max-wrong-assert` / `--min-hands-only-decided` / `--max-loso-drop` / `--baseline` 时
3. **留一人验证（LOSO）**（`--loso`）：每人留出一轮，报训练集 → 留出者的退化
4. **帧率敏感性**（`--resample`）：重采样后的帧数与指标变化
5. **手势（帧级）**：每种手势的 recall / precision、弃权原因（unknown / 侧对 / 未归属 / 未检出）与手-人归属率；标了手势段，或 `none` 段窗口里判出了手势时才出现
6. **分组统计 · 按场景**：`scene` 标签（back / occluded / upper_body / hands_only …）各一张按动作的汇总表；只在真的标了场景时才出现
7. **弃权段**：标了 `abstain` 时，报通过率、误断言率与被硬判成的姿态/手臂/计数
8. **hands-only**：有 `hands_only` 帧时，报手检出、手势 decided / unknown / edge 构成
9. **条件分桶**：按朝向、腕/髋/踝可见性、腿可用性、尺度来源、外推、宽框分组，回答「准确率在哪一档画面下掉下去」；朝向优先用人工 `scene`，信号与人工矛盾时单列 `facing_conflict`
10. **姿态混淆矩阵** + **手臂共现矩阵**（真值 `abstain` 单独占一行/列）
11. **分组统计**（按 `camera` / `subject`）与跨组退化
12. **事件时延与抖动**
13. **逐段明细与失败区间**
14. **灵敏度扫描**（`--sweep`）
15. **建议 profile 覆盖**（`--fit` 的自动转换结果，需人工复核）
16. **信号分位**（`--fit`；没有分位数据时不渲染空表）

只想看汇总和失败段时，前 13 项就是一轮完整评估的全部输出；后三项按需开启。
第 6~9 项是 2026-11-27 新增的场景口径；其中按场景与按条件的段数**不可相加**（一个段可命中多个场景/条件）。

报告头的 **段数与帧数同口径**：`素材：N 段标注，共 M 帧`，M 只统计进了 `clips` 的素材；
`--dir` 里没有同名 labels 的帧不计入 M，另写「另有 K 帧没有 labels，未参与评估」并逐条列进
「扫描告警」。整段 **0 检出** 的素材会在逐段明细里标出：所有段按 FN / 弃权计，
`track` 标注**无法校验**——先确认模型是否跑起来、导出是否完整，再谈准确率。

`--json` 报告除原有字段外新增：顶层 `scenes` / `abstain` / `handsOnly` / `conditions`；
clip 级 `scene`、`handsOnly`；segment 级 `scene`、`conditions`。字段缺失表示该素材没有对应数据
（例如没有 `hands_only` 帧就不带 `handsOnly`），不是 0。

## 把结果回显到 Demo（accuracy.json）

Demo 的「动作识别 → 准确率」读的是 `web/accuracy.json`，由评估器的 `--json` 输出转换而来：

```bash
npm run accuracy
# 等价：node web/test/accuracy-report.mjs --dir eval-data/incoming --recursive \
#   --profile web/profiles/pilot-panel.json --out web/accuracy.json --min-samples 20
```

- 动作 id 用 `js/actions.js` 注册表映射（评估器 summary 里的 `armRaised` → 页面 `arm_raised`），
  不在页面里再抄一份。
- `recall` / `precision` / `nRecall` / `nPrecision` / 95%CI 原样带过去（多人同一动作有多行时，
  按 TP/FN/FP 池化后重算 n 与区间，不平均各 track 的比率）；**每个方向 n < min-samples
  不报百分比**，页面显示「样本不足(n=…)」；没有数据的动作显示「未评估」。
- 合成样例（clip 名/备注含「合成」或 `make-sample`）会标 `source.synthetic=true`，
  页面写「合成样例自检，不代表实拍准确率」；实拍与合成混跑时 `source.realClips` /
  `syntheticClips` 分开列，不会把整份报告标成合成。
- `paramsHash` 是**实际回放生效阈值**的指纹：当所有评估素材解析到同一个模型（`meta.model`，或 `--compare` 中 profile 声明的 `model`）时按 `paramsHash(profile.params, 该模型)` 计算；混合模型目录保留 `profileHash` 并标 `paramsHashMixedModels`。报告同时给 `profileHash`（`paramsHash(profile.params, profile.model)`）与 `paramsModel`；报告里的 `models` 记数据实际模型/后端。页面当前指纹按 `paramsHash(activeParams, activeModel)` 计算：
  - profile 声明了 `model` 且与页面实际模型一致时（如 `pilot-panel` + MediaPipe `full`）两者一致；
  - `refuel.json` 未声明 `model`，在 `rtmpose-m` 数据上评估时报告头 `paramsHash` 与页面导出 `params_hash` 同为 `217a2d70`（旧版报告头曾显示 `d0e92c75` 而回放实际按 `217a2d70` 跑，2026-12-25 已修正）；报告是 `full` 而当前页面是 `rtmpose-m` 时仍靠 `models` + 指纹判过期并提示重跑。
  - 换 profile / 改阈值后不重跑同样提示。
- `--dir` 可重复、可加 `--recursive`。默认不用 `--dir eval-data` 一把抓：那样只会扫到顶层的
  合成样例，真实标注在 `incoming/neg-eq`、`refuel/eval` 等子目录里。
- 当前 `eval-data/incoming/eq-check-2026-11-16.labels.json` 是 58s 演示片 labels 的副本
  （同一段视频，时间基一致）；换机器时从 `eval-data/refuel/refuel-operating.labels.json`
  复制同名即可。新机位/新素材必须重新标，不要复制。
- `web/accuracy.json` 是生成物，已 gitignore；素材或阈值变了要重跑。
- 页面不自己估准确率，也不把逻辑单测通过率当成准确率。

## 头部角度分档评估（headpose-eval）

头部朝向不是动作 TP/FN，口径是「这一段 yaw/pitch/roll 分档对不对、没把握时有没有弃权、
有真值时角度 MAE 多大」。工具直接读 Demo 导出的 `signals.head`，不重新跑模型；
改了 `headpose.js` 后先重新导出再评。

```bash
node web/test/headpose-eval.mjs \
  --input eval-data/a.jsonl --labels a.headlabels.json \
  --report eval-data/head.md --json
```

labels 段格式（和主 labels 共用文件，`action:"head"`）。主评估器会跳过 `action:"head"` 与
`action:"ppe"` 段：它们分别由 headpose-eval / ppe-eval 评分，不参与动作 TP/FN/FP，也不会让
主报告判失败。

```json
{
  "name": "a", "camera": "front", "subject": "P1",
  "segments": [
    { "action": "head", "startSec": 1.0, "endSec": 3.0,
      "yaw": "left", "pitch": "down", "roll": "level",
      "yawDeg": -30, "pitchDeg": 12, "rollDeg": 3 }
  ]
}
```

- `yaw`: `left|right|front|any`；`pitch`: `up|down|front|any`；`roll`: `left|right|level|any`。
  `left/right` 按受试者自身；`roll` 的 `level` 容差由 `--roll-tol`（默认 ±10°）决定。
- `yawDeg/pitchDeg/rollDeg` 可选；给了才报 MAE/P90，没给只报分档与弃权。
- 报告同时给 **recall（弃权算错）** 和 **accuracy（有输出时）**，以及每个轴的弃权率。
  没有 `signals.head` 的帧会明确警告（旧导出/head 未接入），不会当成 0 分。
- 自测：`node web/test/headpose-eval.mjs --self-test`（18 项，已进 `npm test`）。
- 弃权按**角度**判：`head.yaw`/`pitch`/`roll` 为 `null` 的帧算弃权，即使 `yaw_dir`/`pitch_dir`
  仍在去抖保持窗内（`dirHoldMs` 默认 200ms）——不许把上一次的方向当成这一帧的输出。
- MAE/P90 只看「该轴有角度真值 + 本帧有角度」，与该轴分档是否写 `any` 无关：
  `yaw:"any"` 但给了 `yawDeg` 时仍会报 MAE。
- `head.disabled=true`（profile 关闭头部朝向）的帧全部算弃权，报告会明确告警，
  不把它当成「精度差」。
- **目前没有任何实拍头部角度真值**；这个工具是让后续采集能直接产出数字，不是已有精度。
- 边界：只评头部角度分档/弃权/MAE，不产生动作 TP/FN，**不并入 `evaluate.mjs` 主报告**。

## 自动生成标注草稿

```bash
node web/test/evaluate.mjs --input eval-data/a.jsonl --autolabel --out eval-data/a.labels.draft.json
```

- **只产出正例**：姿态、手臂 flag、计数周期（计数段带 `count`；起点取本周期最早能观测到的
  起步相位帧——拿取的起步相位是 `reach`）。
- 合并窗口 500 ms、丢弃短于 300 ms 的碎片，把 Hold/streak 造成的 1~2 帧断裂接回去。
- **多人导出逐 track 生成**：草稿段带 `track` 字段（与 labels 的 `track` 同口径），
  `--timeline` 也逐 track 各出一张表；不会再把主目标换人前后的两段拼进同一条时间线。
- **反例必须人工补**：`none` / `!动作` / `noArm`。规则不知道"当时其实在做什么"，
  自动生成反例等于拿自己的判断给自己的准确率打分。
- 草稿自评应当全通过（同一套规则生成、同一套规则打分）。如果出现失败，说明草稿的时间边界写错了，
  先修 `autoLabelClip`，不要改阈值。

## labels 文件格式

```json
{
  "name": "grasp-side-01",
  "camera": "side",
  "subject": "甲",
  "lighting": "顺光",
  "note": "自拍 · 侧面 · 3 米",
  "scene": ["back", "occluded"],
  "segments": [
    { "action": "stand",  "startSec": 0.0,  "endSec": 2.0 },
    { "action": "grasp",  "startSec": 2.1,  "endSec": 5.0, "count": 3, "tol": 0 },
    { "action": "stand",  "startSec": 5.2,  "endSec": 7.0 },
    { "action": "armRaised", "startFrame": 70, "endFrame": 92 },
    { "action": "!carrying", "startSec": 7.5, "endSec": 9.0 },
    { "action": "noArm",   "startSec": 9.0, "endSec": 12.0 },
    { "action": "abstain", "startSec": 12.0, "endSec": 14.0 },
    { "action": "upper_lean", "startSec": 14.2, "endSec": 16.0, "scene": ["upper-body"] }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `startSec` / `endSec` | **推荐**。视频播放秒数，与导出帧的 `video_time` 同基准。**仅限单次播放的素材**：循环播放或手动拖回会让 `video_time` 回绕，秒数不再唯一；这时 `evaluate` 会报错并要求改用 `start/end`（ts） |
| `start` / `end` | 毫秒，与 frames 的 `ts` 同基准（`performance.now`），非必要别用 |
| `startFrame` / `endFrame` | 帧序号（0 起，frames 数组下标） |
| `action` | 见下表；加 `!` 前缀表示反例 |
| `expect` | 可选布尔。`false` 等价于 `!动作`；显式写 `true` 不能把 `none`/`noArm` 变成正例 |
| `count` | 仅计数类：这段时间内**期望**完成几次；`!计数` 反例期望 0 次 |
| `tol` | 仅计数类：允许误差，正例默认 1；反例默认 0 |
| `camera` / `subject` / `lighting` / `note` | 可选。报告逐段回显；`camera`/`subject` 是后续分组统计与留一人验证的键 |
| `track` | 可选。多人素材指定这段属于哪个 track（**优先 `track_uid`**，跨 id 稳定；找不到再按 `track_id`）。手势段同样支持。缺省时取段起点处**面积最大的主目标** |
| `side` | 可选。`L` / `R` / `any`（也接受 `left` / `right`；`any` 或不写 = 聚合口径）。只看该侧 flag，汇总表按 `(动作, 侧)` 单独出行（`armRaised/L`）。只对注册表里 `sides: true` 的动作有效：`operating` / `oil_sample` / `reach` / `carry` / `point` / `arm_raised` / `hand_head`。`drain_sample` 不在其中：它的 `drainSampleL/R` 只是「该侧腕当时低于肩」的**诊断量**，不是逐侧动作判定，评估器不再接受 `drain_sample` 的 `side` 标注（action 注册表已去掉它的 `sides` 标记）。写在姿态、`both_up`、`grab` 等没有逐侧输出的段上会明确报错，不会静默按聚合算。手势段用 `hand`，不要用 `side` |
| `scene` | 可选。场景标签，字符串或数组（`"back"` / `["back","occluded"]`）。可写在素材级或段级；段级 = 素材级 ∪ 段级（只能补充，不能删素材级标签）。归一化：小写、空格/连字符 → 下划线（`upper-body` → `upper_body`）。见下文「场景标签」 |

三种时间写法按 `startSec` → `start` → `startFrame` 的优先级取。**起点必须不晚于终点**：
`startSec > endSec`、`start > end`、`startFrame > endFrame` 会直接报错（退出码 1）并指出
是哪一段——区间空着不命中，正例会被记成 FN、反例自动通过，那是标注错误，不能算模型漏判。
`start` 与 `end` 相等（单帧窗口）合法。

### 多人素材（逐 track 评估）

多人导出（`meta.export_mode = "multi"`）的每帧 `persons[]` 含全部判定人员，评估器会：

- 按 `track_id` 各建一套 `SignalEngine/ActionEngine`（与页面 `PersonPipelines` 同一套逻辑，
  缺席超过 `gapMs=1000ms` 重建状态机），逐帧用 `assignHands()` 重建手部归属；
- 每个 label 段单独解析 `track`：**uid 优先、再按 `track_id`**（同一份数据里两套 id 空间
  都从 1 起，混写时请统一用 uid）；不给就取段起点面积最大的主目标，写了不存在的 track
  会明确报错（不会静默退回主目标）；
- 汇总表按 `(track, 动作)` 出行，每行带自己的 n；报告里写 `#2 armRaised` 这种形式；
- 抖动统计（`activity`）逐 track 各数一遍再相加，姿态混淆矩阵也按段的 `track` 取预测——
  不再用「每帧面积最大的主目标」，否则主目标一换人就会把两个人的状态拼成一条；
  混淆矩阵按 `(track, 帧)` 计数，不同 track 在同一帧有不同姿态是正常数据，不算标注冲突；
  段写了不存在的 track 会跳过，不会拿主目标的预测顶替；
- 手势归属改用「手框中心落在哪个 person bbox 内 + 次近人 margin ≥ 0.15×scale」：
  两人框重叠、手心离两人中心差不多近时判为未归属（弃权），不硬分给某个人。

```jsonc
{ "action": "armRaised", "track": 2, "startSec": 1.0, "endSec": 3.0 }
{ "action": "!armRaised", "track": 3, "startSec": 1.0, "endSec": 3.0 }
{ "action": "gesture", "track": 2, "hand": "L", "shape": "fist", "startSec": 1.0, "endSec": 3.0 }
```

旧单人导出（每帧只有 1 个 person、只有 1 个 `track_id`）仍走旧路径：一个引擎、整帧 hands、
不做 gap 重置，指标与段判定与之前逐位一致。多人导出的帧数上限是 **6000**（单人 20000），
评估长素材时要按 6000 帧切片。

> 导出前会先过 `perception.personGate`（默认开）：几何上不可能的「人」被剔除后不会出现在
> `persons[]`/`verdicts[]`。标注按画面里的真实人物写，不要因为导出少了一个误检的「人」
> 就改标签；要复现被门剔除的帧，在 profile 里设 `perception.personGate.enabled=false`。

### action 取值

| 类别 | 取值 |
|---|---|
| 姿态 | `stand` / `sit` / `crouch` / `upper_upright` / `upper_lean`（写错动作名会被当成「未知动作名」判失败段并退出码 2）。`crouch` 需要膝/踝可见的全身机位，背对相机时靠 3D 膝角；腿被设备挡住/膝落到髋上方
（`legs_trusted=false`）时弃权，不会硬判。坐与蹲只能靠腿竖直比分，标注时要互配反例。后两个只用于上半身构图，标注时按「躯干直立/前倾」标，不要拿它们当站/坐 |
| 手臂 | `armRaised` / `armsOpen` / `bothHandsUp` / `handAtHead` / `oilSample` / `drainSample` / `reaching` / `carrying` / `operating` / `near_equipment` / `pointing`（也接受 id `drain_sample`） |
| 上下文 | `near_equipment` 是上下文事件（人在设备旁），**不能**和 `operating` 互相替代 |
| 计数 | `grasp` |
| 手势 | `gesture` —— 另给 `hand`（`L` / `R` / `any`）与 `shape`（`fist` / `open` / `victory` / `pointing` / `thumbs_up` / `ok` / `gun` / `rock`） |
| 复合反例 | `none` —— 姿态和手臂都不得出现（人不在场 / 完全无动作） |
| 手臂反例 | `noArm` —— 姿态不限，但不得出现任何手臂动作 |
| 单动作反例 | `!动作` 或 `expect:false` —— 只要求这一个动作不出现 |
| 弃权段 | `abstain` —— 信息不足，正确行为是**不硬判**：不允许确定姿态（stand/sit/crouch）与手臂动作，但允许 `upper_upright` / `upper_lean` 与 `posture=null` |

动作名也接受 `ARM_ACTIONS` 里的 id（`arm_raised` / `oil_sample` / `reach` / `carry` / `point` …），
两种写法等价，评估器内部会归一。

> **`operating` 的离线回放**：设备 ROI 是归一化画面坐标，信号层需要 `persons[].frame_w/frame_h`
> 换算成像素。当前导出已带这两个字段；旧导出没有时评估器按「有 ROI 但不知道帧尺寸」弃权，
> `operating` 恒为 false——不是漏判，是这份数据回放不了。`near_equipment` 复用同一个 ROI，
> 也受同样限制。另外评估/生成准确率时要带 `--profile web/profiles/xxx.json`；
> 默认参数里没有 ROI，不传 profile 同样会让 `operating` / `near_equipment` 恒为 false。
>
> 配了设备检测框（`operating.equipmentLabels`）的 profile 还要求导出帧里带 `objects`
> （每帧物体框数组）。旧导出没有 `objects` 时，检测框分支等于没有证据：`equipmentFallbackRoi=true`
> 会退回 ROI，`false` 则一律不判——这不是规则的问题。跨 profile 的 A/B 必须用**同一份导出**，
> 不同播放之间的姿势/手部检出差异足以把 5/1/3 变成 3/3/3（见 `docs/equipment-detector.md` §6）。

**逐侧粒度**：导出帧的 `actions.flags` 带 `operatingL/R`、`oilSampleL/R`、`drainSampleL/R`、
`reachingL/R`、`carryingL/R`、`pointingL/R`、`armRaisedL/R`、`handAtHeadL/R`。
labels 写 `"side":"L"` 时，评估器读的是**这一侧的 flag**，不是聚合 flag（另一侧抬着不算这一侧命中）：

```jsonc
{ "action": "arm_raised", "side": "L", "startSec": 1.0, "endSec": 3.0 }
{ "action": "!arm_raised", "side": "R", "startSec": 3.0, "endSec": 5.0 }
```

- 汇总表按 `(动作, 侧)` 出行，标签是 `armRaised/L`；同一动作的聚合段（不写 `side`）仍单独占一行。
  不要把聚合段和逐侧段混标同一段时间——那会把同一次动作算两遍。
- 反例（`!动作`）的误报归到**同侧**行：`!arm_raised` + `side:"L"` 失败时，FP 记到 `armRaised/L`。
- baseline / A/B / 灵敏度 / LOSO 的行键都带 `side`；旧报告没有 `side` 字段时按空侧处理，
  与新的聚合行同键（向后兼容），但**旧基线不能匹配逐侧行**——重新标成逐侧后要重跑基线。
- 页面「准确率」把多行合并回一个动作时不分侧；逐侧数字只在评估报告里看。
- 侧别来自引擎的逐侧 flag（`assignHands` / 腕点决定，见 `docs/signals.md`）；不写 `side` 时行为与之前完全一致。

**反例是 precision 的唯一来源。** 只标正例，报告里的 precision 永远是 1，等于没测。

反例怎么写，取决于你想声明什么：

| 想声明 | 写法 | 说明 |
|---|---|---|
| 站着但没举手 | `{"action":"!armRaised", "startSec":..,"endSec":..}` | 只否定举手；站立本身不算错误 |
| 站着手臂自然下垂 | `{"action":"noArm", ...}` | 姿态任意，但不能有任何手臂动作 |
| 这段时间什么都没做（人不在场/静止） | `{"action":"none", ...}` | **注意**：站着会被判成 `stand`，`none` 段必然失败。它适合空镜/无人 |
| 没拿东西时不许计拿取 | `{"action":"!grasp", ...}` | 计数反例：期望 0 次，多计一次就是 1 个 FP |
| 站立时乱计数也要算 | 标 `none` 段 | `none` 窗口内的计数增量会让该段失败，并归到对应动作的 FP |

`none` / `noArm` / `abstain` 的差别：

| 写法 | 允许此刻发生什么 | 什么时候用 |
|---|---|---|
| `none` | 什么都不允许（姿态、手臂、计数、手势误报都算） | 人不在场 / 完全无动作的空镜 |
| `noArm` | 姿态任意，但不允许任何手臂动作 | 「人站在那里，但手没做任何事」 |
| `abstain` | 允许 `upper_upright` / `upper_lean` / `posture=null`，不允许确定姿态、手臂动作、计数 | 背身、遮挡、腿不在画面、丢点——**信息不足，不该硬判** |

> **`none` ≠ `abstain`**：`none` 是「真的什么都没有」，所以站着被判定成 `stand` 就是错的；
> `abstain` 是「看不清，模型应当弃权」，它允许上半身推断，只把「硬判成确定姿态/手臂动作」算错。
> 用 `none` 表达遮挡段会把「正确弃权」判成失败，用 `abstain` 表达空镜又会让模型白退一步。

`near_equipment` 是**上下文事件**，不是手臂动作：`noArm` 和 `none` 都不把它算作误报（否则「站在设备旁不动」会被判成手臂误报，还会把 FP 记到 `near_equipment` 的精确率上）。它自己作为动作的正/反例仍然照常评估。

### 手势段

手势不是动作层的布尔 flag，而是「这一帧、这只手被判成什么」，所以单独写一段：

```jsonc
{ "action": "gesture", "hand": "L", "shape": "fist", "startSec": 1.0, "endSec": 3.0 }
{ "action": "gesture", "hand": "R", "shape": "ok", "startSec": 4.0, "endSec": 5.0, "expect": false }
{ "action": "!gesture", "hand": "any", "shape": "victory", "start": 6000, "end": 8000 }  // 等价于 expect:false
```

- `hand`：`L` / `R` / `any`（也接受 `Left` / `Right`，默认 `any`）。
- `shape`：`handshape.js` 注册的 8 种手势之一（`unknown` 不能标）。
- `minRatio`：正例的通过比例，默认 `0.5`——段内**可用判定帧**里命中的比例。
- **分母只算有可用判定的帧**：`unknown`、手掌侧对（`orient.facing === "edge"`）、手未检出、手不在目标人框内的帧都是**弃权**，
  不算对也不算错，报告里单列计数与弃权率。弃权率的分母是「已判定帧（正例段 + 反例段）+ 弃权帧」，
  反例段里正常判出「不是目标手势」的帧不会被漏掉。这是刻意的：手势分类在侧对时本来就不可信。
- 手-人归属：手 bbox 中心落在某个 person bbox 内、各边留 5% 余量，才算这个人的手；
  两个 bbox 都命中时按手到各自 bbox 中心的距离，次近人必须比最近人远出 ≥0.15×scale，
  否则判为未归属（弃权）。段写 `track` 时只看该 track 的手；缺省看主目标（面积最大者）。
  旧导出每帧只有目标人，结果与旧版一致。
- `none` 段窗口里判定出的手势记为该手势的 **FP**，但不会让 `none` 段本身失败。

### 场景标签（scene）

场景标签回答「这个动作在**哪种画面条件下**准不准」，写在 labels 上：

```jsonc
{ "scene": ["back", "occluded"], "segments": [ ... ] }          // 素材级：作用于全部段
{ "action": "upper_lean", "scene": ["upper-body"], ... }        // 段级：只补这一段
```

- 字符串或数组都行；归一化规则：小写、空格/连字符 → 下划线（`Upper-Body` → `upper_body`）。
- **段级标签 = 素材级 ∪ 段级**：段只能补充，不能删素材级标签。想把反例段排除在 `back` 之外，
  就不要在素材级写 `back`，写到需要检查的段上。
- 没有白名单——`back` / `occluded` / `lost_kp` / `upper_body` / `hands_only` 是当前常用值，
  新场景直接写新字符串即可，报告按归一化后的字符串分组。
- 报告里每个场景一张按动作的汇总表；**一个段可以属于多个场景，各场景的段数不可相加**。
  一个段都没标时这一节不渲染；没标标签的段归 `(未标注)`，只用于提示采集覆盖，不进跨组极差。

### 弃权段（abstain）

信息不足时（背身、遮挡、腿不在画面、关键点丢失），正确的行为是**不硬判**。标法：

```jsonc
{ "action": "abstain", "startSec": 12.0, "endSec": 14.0 }
{ "action": "abstain", "scene": ["occluded"], "startSec": 14.0, "endSec": 16.0 }
```

判定口径（`assertionsInRange`）：

| 窗口内出现 | 算硬判？ |
|---|---|
| `stand` / `sit` / `crouch` | 是 |
| 任意手臂动作 flag（`armRaised` / `reaching` / `carrying` / `operating` …，**不含**上下文 `nearEquipment`） | 是 |
| 计数增量（`grasp` 等） | 是 |
| `upper_upright` / `upper_lean`（上半身推断） | 否 |
| `posture = null` | 否 |

- 段通过 = 窗口内**没有任何**硬判；`pass` 按段，`wrongFrameRate` 按帧（出现硬判的帧占比）。
- 弃权段**不进按动作汇总**（不污染 recall / precision），单独一节报通过率、误断言率，
  以及「该弃权时被硬判成了什么」（`wrongPosture` / `wrongFlags` / `wrongReps`）。
  计数增量同样算硬判，并计入 `wrongFrames`，不会出现「段失败但误断言率 0」。
- 姿态混淆矩阵里真值 `abstain` 单独一行：预测 `null` / `upper_*` 记为正确弃权（对角线），
  预测 `stand/sit/crouch` 落到对应列——能看出「本该弃权时硬判成了什么」。
- `abstain` 是「按定义判定」：写 `!abstain` 或 `expect:false` 也仍是弃权段。

### hands-only 帧

页面打开「只有手」模式（`perception.handsOnly`）时，画面里没有可判定的人体，
导出帧带 `hands_only: true`、`persons: []`，只有 `hands[]`。评估口径：

- **不判姿态/动作**：这些帧没有人体，`stand`/`operating` 本来就不该出现；
  给它们标动作段通常只会得到 false，不是模型错。
- 只评**手检出**与**手势**：`gesture` 段把这些帧纳入分母（没有 persons 也照样评）；
  `none` 段窗口里判出的手势仍记为该手势的 FP。
- **侧别直接采信 `handedness`**：没有人体腕点可做手-人归属，也不用 `assignHands` 纠正。
  逐 track 评估时这些帧会被跳过（不属于任何 track）。
- 手-人归属率的分母**剔除 hands-only 的手**，否则这条路径会把归属率稀释成 0%，所以
  只有 hands-only 数据时归属率显示 `null`（不适用），不是 0%。
- 报告一节给 `frames / withHands / hands / decided / unknown / edge / shapes / sides`，
  `decidedRate = decided / (decided + unknown + edge)`；`unknown`/`edge` 是弃权，不算错，
  但太高说明这条路径实际没给出信息。
- 没有单独的「手部检出率」：`hands_only` 帧只有在检出后才被写进导出，分母恒等于分子，没有意义。

### 条件分桶（自动打标签）

不需要人工标「丢点」：可见性、尺度、朝向本身就是可观测条件。评估器按每段的**多数帧**
给段打标签，报告按条件分组给出 recall / precision：

| 条件 | 判定（段内帧占比） |
|---|---|
| `facing:front` / `facing:back` / `facing:side` | **优先取人工 `scene` 标签**（段上有 `front`/`back`/`left`/`right`/`side` 时）；没有人工标签时用 `signals.body.facing` 的众数（忽略 `unknown`） |
| `facing_conflict` | 人工 `scene` 朝向与模型 `signals.body.facing` 矛盾（`side` 与 `left/right` 视为兼容）。这是**模型朝向不可信**的证据，不是画面条件 |
| `wrist:missing` | 两侧抬臂角 `elev_L` / `elev_R` 都非有限值 ≥50% |
| `hip:low` | `vis.hip < 0.4` ≥50% |
| `ankle:low` | `vis.ankle < 0.3` ≥50% |
| `legs:unavailable` | `legs_visible === false` ≥50% |
| `scale:non_torso` | `scale_source` 存在且 ≠ `torso` ≥50% |
| `extrapolated` | 窗口内**出现过**外推（短时事件，出现即提示计数可能被冻结过） |
| `bbox:wide` | 框高/宽 < `signals.upperBody.minAspect` ≥50% |

- **朝向为什么优先用人工 `scene`**：`signals.body.facing` 是模型输出，不是独立的画面条件。
  背身时 MediaPipe 可能把左右肩标反，3D 与 2D 两条路径会**一起**错成 `front`（b787 pilot：
  12 个 `back` 段全部 `front`，confidence 0.95），拿它分组会把背身段放进正面桶。
  人工 `scene` 存在时以它为朝向；模型与人工矛盾时记 `facing_conflict`，报告里单列，
  不要把模型朝向当成真值。
- 这是**段级多数帧近似**，不是帧级条件指标：桶里的 recall 不是「这些帧在这个条件下的 recall」。
  要帧级口径需要另写按帧分桶的函数。
- 一个段可命中多个条件，**桶之间不互斥，n 不可相加**；没命中任何条件的段归 `(无条件)`。
- 阈值改动（例如 `upperBody.minAspect`）会改变分桶，跨报告比较前先确认用的是同一个 profile。

## 难例回流（页面「判错了」按钮）

判错了不要只记在心里，当场导出：

1. 工具条左侧选“应该是什么”，或从「反例」里选一种“不应该出现”：
   - 正例（姿态/手臂/计数）：导出的是**正例段**；
   - `!动作`（例如「不应出现：举手」）：只否定这一个动作，站立/其他动作不受影响；
   - `none`：整帧空镜，**姿态和手臂都不许出现**（人站着时必然失败，别用它表达单动作误报）；
   - `noArm`：姿态不限，但任何手臂动作都不应出现。
2. 点 **判错了**，等采样窗口结束（点击前 3 秒 + 之后 2 秒）；
3. 得到 `hardcase-<ts>.jsonl` 与 `hardcase-<ts>.labels.json`；
4. 把两个文件放进 `eval-data/`，对着 `--timeline` 检查草稿 label 的边界与动作，
   **计数类要把 `count` 改成实际期望次数**（草稿默认是 1）；
5. 跑一次全量报告，看这个难例属于漏判、误报还是串判。

`!动作` / `noArm` 是评估器的反例语法，`hardcase.js` 只是把它们原样写进
`segments[].action`，不会改写成 `expect:false` 对象。

视频播完之后再点也没问题：单次播放结束后帧不再增加，点击窗口里没有帧时窗口会锚到
**最后记录的那一段**（媒体确实播完时状态栏写「视频已结束，导出最后一段」，暂停或后台停推理时
写「窗口锚到最后记录帧」；`labels.note` 里都记着实际点击时刻）。
但导出的是「最后记录的那 3 秒」，不是你点击那一刻的画面——要标更早的片段，请拖回去重播后再点。

导出的是帧不是视频：`docs/frame-schema.md` 的同一套契约，`evaluate.mjs` 直接能读。
`labels.note` 里记着点击时的判定结果，`meta.hardcase.detected` 里是完整快照，排查时先看这两处。

## 采集清单（manifest）

`eval-data/manifest.json` 记录每段素材的 `camera / subject / lighting / model / fps`，
覆盖度（每动作正例数、反例数、人物与机位数）由 labels 计算：

```bash
node web/test/manifest-check.mjs --manifest eval-data/manifest.json
node web/test/manifest-check.mjs --init --dir eval-data   # 扫帧文件生成待填骨架
```

字段与完成标准见 `docs/data-collection.md` §一/§八。退出码可直接进 CI：
**1 = 文件有错**（清单校验失败，或 labels 读不出/JSON 语法错误/出现未知动作名——截断或拼错的
文件不会按 0 样本静默统计），**2 = 覆盖度未达标**（清单没错，只是样本量/人物/机位不够），0 = 达标。
`gesture` / `abstain` 不参与覆盖度统计，但不会报成未知动作；不在动作清单里的标签会被当成未知动作并让退出码为 1。

## 指标口径

- **每个动作单独报** recall / precision，不报总体准确率（会被容易的动作稀释，CHANGELOG §12.4）
- 计数类报**每 20 次的绝对误差**，不报"准确率"
- recall 只统计正例段；precision 的 FP 来自反例段（`!动作` / `none` / `noArm`）以及 `none` 窗口内的乱计数
- **`nPrecision = TP + FP` 是「被打分的判定次数/事件数」，不是一个反例段算一次**：一个反例段
  可以贡献多个 FP（判出多个动作、计数反例多计多次），所以不能拿 `nPrecision` 与「反例 ≥20 段」
  的采集口径直接比较；报百分比时同时看段数、事件数和 n
- **正例段与反例段时间重叠时 recall/precision 口径不成立**：同一动作（多人再分 `track`、
  逐侧再分 `side`）在同一窗口既要求出现又要求不出现，评估器不改变指标计算，但会在报告顶部告警
- **0 检出素材里的反例段标记为「不可判别」**：整段一个人都没检出时，反例段「通过」只是因为
  什么都没检出，`uninformative` 段不计入 precision；同素材的正例段照常记 FN
- 反例段**不参与**阈值分位拟合（它描述的是"不该出现"的状态，不是动作本身的信号分布）；
  `abstain`、`head`/`ppe` 辅助段与未知动作名同样不参与——它们是评估口径，不是某个动作的信号分布，
  混进去会生成 `abstain/…` 之类没有对应阈值的分位桶
- **手势按帧统计**，不混进按段汇总：分母是可用判定帧，`unknown` / 侧对 / 未归属 / 未检出是弃权，单列弃权率
- **逐侧（`side`）段按 (动作, 侧) 单独统计**：读该侧 flag，不读聚合 flag；不同侧的 TP/FN/FP 不互相抵消
- **弃权（abstain）不算错，硬判才算错**：弃权段单独报通过率与帧级误断言率，不进动作 recall/precision
- **hands-only 帧不判姿态/动作**：只评手检出与手势，侧别直接采信 `handedness`
- **场景 / 条件分桶**是段级汇总，一个段可命中多个桶，**n 不可相加**；条件标签由信号自动生成（多数帧近似），不是人工「丢点」标签
- 跨机位按 labels 的 `camera` 字段分组报告（正面 vs 侧面差多少），跨人按 `subject`

### 置信区间（Wilson 95%）

每个 recall / precision 后面都带 `[下界–上界] (n)`：

- n 小或比例接近 0/1 时，正态近似的区间会越界，Wilson 不会。
- 段与段之间**并不独立**（同一段视频里高度相关），所以这是近似。
  但它能阻止"3 段素材 → 100%"这种自我欺骗：3 段里全对，区间大约是 `[0.44–1.00]`。
- `n` 是 recall 的 TP+FN、precision 的 TP+FP。**先看 n，再看比例。**
  precision 的 n 是判定次数/事件数，不是反例段数（见「指标口径」里的 `nPrecision` 说明）。

### 混淆矩阵与手臂共现

- **姿态**是互斥的，报告里给出**帧级混淆矩阵**：行是标注，列是判定，对角线是判对，最后一列是行召回。
- 真值来源：正例姿态段 → 该姿态；`none` 段 → `none`；`abstain` 段 → `abstain`
  （预测 `null`/`upper_*` 记在 `abstain` 列即正确弃权）；`!姿态` 段**不参与**（它只否认一个姿态，
  其余姿态是什么并不知道）。同一帧被两个不同姿态段覆盖 → 标为**冲突**并跳过，这是标注错误，不算模型错。
- **手臂**是多标签（例如举手可以与操作设备同时成立），做不了混淆矩阵，
  因此给出**共现矩阵**：`matrix[i][j]` = 第 i、j 个动作同时为真的帧数。它回答"哪些动作总是一起报"。
  上下文事件（`nearEquipment`）**不计入**：它只回答「人在设备旁」，不是手臂动作
  （与 `none`/`noArm` 反例归因、清单覆盖度同一口径），报告会写明被排除的列。
- 多人素材的混淆矩阵与共现矩阵按**人帧**计数（同一帧两个人各算一次），报告写「人帧」；
  单人素材仍写「帧」。分母不是视频帧数，不能拿它去除视频时长。
- 手势是**帧级指标**，单独成节（见上文「手势（帧级）」），不进入姿态混淆矩阵与手臂共现矩阵。

### 分组统计

labels 里写 `camera` / `subject`，报告会分别给出：

- 每组一张按动作的汇总表（带 CI）；
- **跨组退化**：每个动作在各组之间的 recall / precision 极差。
  只统计有名字的组；`(未标注)` 不参与极差，否则等于拿未知当对照组。
- 只有一个有数据的分组、或全是 `(未标注)` 时，这一节不渲染；有素材但没有任何可评估
  动作段的分组也不渲染空表（逐段明细仍保留）。

## 报告里的失败区间

每个失败段都带证据，不用先看视频就能判断问题出在哪一层：

| 证据 | 回答什么 |
|---|---|
| 起止秒 + 帧号 | 回放时直接跳到这一帧 |
| 关键信号的 min / 中位 / max | 信号根本没到阈值，还是阈值定错了 |
| 漏判的 `observed` | 当时实际判成了什么（常见是串判到相邻姿态） |
| 误报的 `falseAlarms` | `!动作` 只记该动作（不牵连同时成立的 stand）；`noArm` 记抢占的手臂 flag；`none` 记所有在跳的姿态/flag。汇总时 FP 记到它们头上 |

关键信号按动作选：姿态看 `uprightness / knee / leg_vertical`（蹲下另看 `leg_vertical_pick /
hip_knee_drop / knee_above_hip_pick`——最后一个是腿证据可信度：>0.3 表示 Pose 把腿折进了躯干，
蹲下会弃权），抬臂看 `elev_* / elev_torso_*`，举手看 `elev_*`，油样取样看 `reach_head_* /
azimuth_body_* / body_yaw`，放油取样看 `hands_close / elev_* / knee / uprightness`，指向看
`reach_* / elev_torso_* / azimuth_body_*`，操作设备/伸手/持物看 `reach_*`，在设备旁看
`near_equipment_overlap`。完整映射见 `evaluate.mjs` 的 `SIGNALS_FOR`。
`azimuth_body_*` 是受试者自身方位角（相机方位角减去 `body_yaw`），背身/侧身时与
`azimuth_*` 不同；失败区间里两者一起看，才能区分「朝向判错」和「手臂不对」。

> 导出帧的 `actions.unreliable` 记录逐帧弃权原因（低置信 / 外推 / 骨骼异常 / 角度坏点，
> 见 `docs/signals.md` §三·九）。**报告不按它筛选**——报告比的是「规则最终判定 vs 标注」。
> 排查失败段时打开 JSONL 对照这一列，用来区分「动作确实没做出来」和「这一帧被判为不可靠」。

## 事件时延与抖动

报告里的 `## 事件时延与抖动` 回答两个问题：

- **时延**：正例段的标签起点 → 该动作第一次判定为真，单位 ms。段开始时已经成立记 0。
  姿态类大多为 0（标注起点时动作往往已经成立），真正有含义的是事件类（操作设备、举手）。
  只统计**通过**的正例段：漏判没有「首次为真」，反例也没有起点。
- **抖动**：该动作从 off 变 on 的次数 ÷ 已标注素材总分钟数。
  翻转次数与标注无关，所以没标注的动作也能看出抖不抖；一次误报也会计入翻转。
  多人素材的翻转次数按 track 相加，分母换成**人·分钟**（各 track 在场时长之和）；
  否则 2 人素材的抖动率天然是单人的 2 倍——那只是人多了，不是判定更不稳。

注意：

- 时延和抖动按**动作**汇总，不按机位拆；分组看 recall/precision 就够了。
- 抖动统计的是整段素材，不只是标注段。
- 翻转的合并语义：连续 on 采样永远合并，off 间隙 ≤ `mergeMs` 才接回去；抖动统计用
  `mergeMs=0`（只看真实的 off→on，不把短暂 off 接回去）。如果把每一帧 on 都拆成一个区间，
  判定只用 overlap 看不出来，但翻转次数会直接失真。

## 阈值拟合（B 阶段）

```bash
node web/test/evaluate.mjs --dir eval-data --fit --report eval-data/report.md
```

报告最后一节是**按标注动作段分组**的信号分位。举例：

- 按动作查 `evaluate.mjs` 的 `SIGNALS_FOR`：例如举手看 `elev_torso_*` 的分位，
  操作设备看 `reach_*` 与设备 ROI/检测框的命中率。
- 阈值不要贴着分位写，按比例留 10% 余量，否则滤波器稍慢一点就漏。
- 未注册动作的标签不生成分位桶，并会被当成未知动作。
- **蹲下（`crouch`）的阈值仍手动定**：`--fit-out` 还没有 `crouch.kneeLt / legVerticalLt` 的映射
  （蹲/坐/跪的分位互相重叠，背身 2D 膝角又会被压扁）；先补全身蹲姿标注，再按
  `crouch` 段的 `knee / leg_vertical_pick / hip_knee_drop` 分位人工写 profile。

拟合出来的值写进 profile（`web/profiles/*.json` 的 `params` 段），不要改源码。

### 自动转换成 profile（`--fit-out`）

```bash
node web/test/evaluate.mjs --dir eval-data --fit --fit-out /tmp/fitness-fit.json
```

- `--margin R`（默认 `0.1`）是余量比例：角度按分位值 × R 留余量，比例类同理。
- 只翻译**有信号来源、方向明确**的阈值；`--fit-out` 写出的文件与 profile 同格式，可直接用 `--profile` 加载。
- 不会自动决定的：`head` / `carry` 的距离阈值、有符号方位角、2D/3D 分支开关。
  表中未列出的键都不会自动决定，仍要看分位表人工定（报告里会列出建议值与来源分位）。
- 如果分位表里**没有任何 v1 映射覆盖的动作**（例如当前试点只标了 `operating` /
  `near_equipment`），`--fit-out` 会写出 `params: {}` 并告警「没有可自动转换的阈值」。
  这不是拟合完成，仍需人工按分位表填写；报告末尾同样会列出这条警告。
- **`--fit-out` 的文件不要放进 `--dir` 目录**：目录扫描会把任何 `.json` 当成帧文件。

自动转换的映射（v1）：

| 目标 | 来源 | 规则 |
|---|---|---|
| `stand.kneeGt` / `sit.kneeGt` | 对应 `knee.p5` | P5 − margin |
| `sit.kneeLt` / `sit.legVerticalLt` | 对应 `p95` | P95 + margin |
| `stand/sit.uprightnessGt`、`stand.legVerticalGt` | 对应 `p5` | P5 − margin |
| ~~`crouch.*`~~ | — | 暂不自动拟合，见上面「蹲下的阈值仍手动定」 |
| `signals.arm.elevTorso.raised` | `armRaised/elev_torso_L/R.p95` | 取两侧**较低** P95 + margin（上限型） |
| `signals.arm.extend.minReach` | `reaching/reach_L/R.p5` | 取两侧**较高** P5 − margin（下限型） |

每个来源至少要 `10` 个样本；`down >= up` 或 `kneeGt >= kneeLt` 时整对跳过并在 `fitWarnings` 里告警。
单臂动作时另一侧是放下/未伸出：`raised` 取较低 P95、`minReach` 取较高 P5，才能排除那一侧；
取反会让未抬起/未伸出的手臂也满足阈值。

### 留一人验证（LOSO）

```bash
node web/test/evaluate.mjs --dir eval-data --loso --max-loso-drop 0.1
```

- 至少要有 **2 个带非空字符串 `subject` 的受试**；缺 `subject` 的素材不参与 fold 并会告警。
- 每个 fold：用其余人的素材拟合阈值（同 `--margin`），在留出者上重放，报 `训练 recall/precision`、
  `留出 recall/precision` 与 **Δ = 留出 − 训练**（负数才是退化）。
- `--max-loso-drop R`：Δ 低于 `−R` 即门槛失败、退出码 2（验收口径：留一人退化 ≤10 个百分点）。
- 每折拟合出的覆盖项在 `--json` 的 `loso.folds[].fitted` 里，带参数指纹。
- 单人的数据做不了 LOSO——这正是 `docs/data-collection.md` 要求 ≥2 人的原因。

### 帧率敏感性

```bash
node web/test/evaluate.mjs --dir eval-data --resample 15
```

- 按目标 fps 等间隔抽帧后重放；报告给出 `帧数 before → after`、每段源帧率与相对原始帧的指标 Δ。
- 目标 fps 等于源 fps 时是 no-op；5% 的间隔容差吸收 `video_time` 三位小数与时间戳取整造成的抖动。
- **目标 fps 高于源帧率时只可能丢帧、不能补帧**：5 fps 素材跑 `--resample 15` 等于原始数据，
  报告会按源帧率告警。15 fps 验收必须用 ≥15 fps 的素材。
- 15 fps 下 120 ms 只有 2 帧，`minHalfMs` / Hold 会先失效；这正是帧率验收要看的。
- 重采样会改变帧序号，`startFrame/endFrame` 标注会被拒绝，请改用 `start/end` 或 `startSec`。

## 用 profile 跑

```bash
# 评估时套用 profile
node web/test/evaluate.mjs --dir eval-data --profile web/profiles/refuel.json

# 页面上套用
http://127.0.0.1:8765/web/?profile=/web/profiles/refuel.json
```

profile 只写**与默认值的差异**，其余走 `web/js/params.js` 的 `DEFAULT_PARAMS`。
导出 JSON 里会带上 `profile`、`params` 与 `params_hash`，便于事后确认"这份数据是哪套阈值跑出来的"。

### profile 的 model 字段

profile 可以声明这套阈值是在哪个姿态模型档位下校准的：

```json
{ "name": "refuel", "model": "full", "params": { ... } }
```

- 各档（MediaPipe `full` / `heavy` / `lite`，以及 RTMPose `rtmpose-m` / `rtmpose-s`）的关键点噪声与分数分布不同，**用一个档位拟合的阈值拿到另一个档位可能漏计或误报**。
  `heavy` 更慢、可见性输出更保守，默认不用；只有 `full` 仍不够时才考虑。
- 页面默认档已从 `full` 改为 `rtmpose-m`；RTMPose 档用 `perception.rtmpose.thresholds` 的模型专属阈值（MediaPipe 档仍用 `DEFAULT_PARAMS` 原值；profile 顶层显式写的 `signals/actions` 覆盖优先）。
- `pilot-panel` / `refuel-equipment` / `safety` / `safety-ppe` 及 `experiments/` 目前仍声明 `model: "full"`（阈值按 MediaPipe 校准，pilot 口径数字也仍以 `full` 为准）；在默认 `rtmpose-m` 下加载它们会标黄提示模型不一致，但**不会自动切模型**，需要显式切到 `full`。
- `refuel.json` 不声明 `model`（同一档给 MediaPipe `full` 与 RTMPose 做 A/B，阈值走各档默认合并）；`refuel.json` 的 `hash` 因此按未声明模型的口径计算：
  `full` 与未声明等价，`rtmpose-m` 下页面/导出改传 `activeModel`，指纹会不同。
- 页面加载后，若 profile 声明与实际运行的模型不一致，工具条上的 profile 标签会标黄并在状态栏提示。
- 评估时若数据 meta 里的 `model` 与 profile 的 `model` 不一致，报告头部会给出警告。
  这不是错误（仍然能跑），但此时报告里的数字不能当成"这套阈值在目标档位上的表现"。

### profile 的 camera 字段

profile 可以声明这套 ROI/阈值绑定的机位（字符串或数组，与 labels 的 `camera` 同口径，不区分大小写）：

```json
{ "name": "refuel", "camera": "refuel-demo", "params": { ... } }
```

- 评估时若素材 `labels.camera` 与 profile 的 `camera` 对不上，`evaluate.mjs` 对**含正例段**的素材
  默认报错并拒绝运行（ROI/阈值跨机位复用会放大误报）；只在诊断重放时加 `--allow-camera-mismatch`，
  报告头会写警告。**只有反例段**的素材（如 `incoming/neg-eq` 的跨机位硬负例）只写入告警、放行，
  否则 `npm run eval` / `npm run accuracy` 的混合机位负例对照会被误拦。
- `--compare` 对两份 profile 做同样检查（可同时加 `--allow-camera-mismatch`）。
- profile 没写 `camera`，或素材没写 `labels.camera` 时不拦（保持旧行为）。
- 现有 `refuel*.json` 与 `pilot-panel.json` 都绑定 `refuel-demo`（58s 演示片机位）。

## 门槛（可直接进 CI）

```bash
# 绝对门槛
node web/test/evaluate.mjs --dir eval-data --min-recall 0.9 --min-precision 0.85 --max-count-err 1

# 相对基线：任何动作比上次下降超过 0.05 就失败
node web/test/evaluate.mjs --dir eval-data --json > base.json
node web/test/evaluate.mjs --dir eval-data --baseline base.json --max-drop 0.05
```

- `--max-count-err` 的单位是**每 20 次**（docs/roadmap.md §13.4）：20 次里错 1 次记 1；多算一倍或完全漏数是 20。
- `--min-gesture-recall` / `--max-gesture-abstain`：手势门槛。只在**有手势段**的素材上判定；
  配了门槛却没有任何手势标注时直接报「缺少数据」，不会空素材绿灯。只有 `none` 段窗口里
  判出的手势误报**不算**手势标注（它们只进 precision 的 FP），这种数据也会报缺少数据。
  配了门槛却没有任何手势标注时直接报「缺少数据」，不会空素材绿灯。
- `--min-abstain-pass R` / `--max-wrong-assert P`：弃权门槛。前者是 abstain 段的通过率下限，
  后者是段内出现确定姿态/手臂动作的**帧占比**上限。只在有 abstain 段时判定；
  配了门槛却没有 abstain 标注时同样报「缺少数据」，不会空素材绿灯。
- `--min-hands-only-decided R`：hands-only 帧里手势判成 decided 的比例下限
  （`decided / (decided + unknown + edge)`）。只在有 `hands_only` 帧（`perception.handsOnly` 打开）
  时判定，没有数据报 missing。
- `--max-loso-drop R`：留一人退化门槛，需要配合 `--loso`；Δ 低于 `−R` 即失败。
- 只判定**有数据**的动作（recall/precision 为 null 的跳过），否则只有误报、没有正例的动作会永远失败。
- 未达标：报告里列出门槛表，进程退出码 **2**（和「有段没通过」一致）。
- `--baseline` 读的是 `--json` 导出的报告（`summary` 数组；也接受直接只含 summary 行的数组）。
- **别把基线文件放进 `--dir` 目录**：目录扫描会把任何 `.json` 当成帧文件，空文件会直接报错。
- 基线只比较 recall / precision 的下降；计数误差（每 20 次）用 `--max-count-err` 的绝对上限。
- **多人素材按 (track, action) 比对**：baseline、灵敏度扫描、A/B 对比与 LOSO 的每一行都
  带 `track`，同名动作的不同 track 不会互相覆盖；只按动作建键会让后一条 track 盖掉前一条，
  回归检测会假绿（旧报告没有 `track` 字段时仍按动作比对）。
- 精确键 `(action, track, side)` 查不到时，若该动作在 baseline 里**只有一行且没有 side**
  才回退到它（兼容旧单人报告）；逐侧行不拿聚合 baseline 比，反之亦然；多 track 的基线
  不做回退，避免把某一条随机对到当前行上。当前报告与 baseline **一条都没匹配上**时，
  报告列为「baseline 未匹配」并判未达标——不能让格式变化静默全绿。
  baseline 的 `summary` 为空（或全是无效行）同样判未达标（「baseline 为空」）；
  行匹配上了、但两边都没有可比较的 recall/precision 时判「baseline 无可比指标」；
  baseline 里有、当前报告里整条消失的动作也判「baseline 有、当前无」（`baseline_missing`）：
  没有可比数据不等于「没有下降」，动作整条消失更不等于「没有退化」。
- **跨模型基线**：数据的 `meta.objects.modelHash` 与 baseline 报告里的不同时，默认拒绝比较并报错；
  确认要比较（例如只改了阈值）才加 `--allow-model-change`。旧报告没有 `objects` 段时不做判断。
- 报告头会打印 `物体模型：backend/model @inputSize sha256:… labels:…`；同一批素材混用两套物体模型
  时给出警告，PPE 指标不能跨模型合并。

## profile A/B 对比

```bash
node web/test/evaluate.mjs --dir eval-data \
  --compare web/profiles/a.json web/profiles/b.json --report eval-data/ab.md
```

- 同一批帧只读一次，换参数重放两遍；**Δ = B − A**。
- 报告含两套参数指纹、每动作指标差、以及**判定发生变化的段**（哪一段从通过变失败）。
- 场景 / 条件 / 弃权 / hands-only 也参与对比：每个场景、每个条件下各动作的 Δ，
  弃权段通过率与误断言率的 Δ，hands-only 的 decided 比例 Δ。某组只在 A 或 B 里出现时也保留。
- `--json` 的对比报告新增 `sceneDeltas` / `conditionDeltas` / `abstain` / `handsOnly`；
  `a` / `b` 两侧各带自己的 `scenes` / `conditions` / `abstain` / `handsOnly` 明细。
- 这是信息性对比，不设退出码门槛；要卡门槛请对选定 profile 用上面的单次评估。
- `--compare` 不接受 `--profile` / `--fit` / `--fit-out` / `--baseline` / `--sweep` / `--loso` / `--max-loso-drop` / `--resample` / 门槛参数，避免「以为生效了其实没生效」。
- 新门槛（`--min-abstain-pass` / `--max-wrong-assert` / `--min-hands-only-decided`）仍不支持对比模式；
  它们只作用于单次评估。
- `--compare` 不接受 `--profile` / `--fit` / `--fit-out` / `--sweep` / `--loso` / `--max-loso-drop` / `--resample` / 门槛参数，避免「以为生效了其实没生效」。

## 灵敏度扫描

```bash
node web/test/evaluate.mjs --dir eval-data --sweep actions.posture.stand.kneeGt
node web/test/evaluate.mjs --dir eval-data --sweep actions.posture.stand.kneeGt --sweep-actions stand
```

- 把该数值参数扰动 ±10% / ±20%，每个值完整重放一遍，报出**指标发生变化的动作**。
- 整数参数会取整并去重（`streak=3` 的 ±10% 都回到 3，不会拿同一个值跑两遍）。
- 只列有变化的动作；`--sweep-actions` 可强制列出指定动作。
- 代价是 N 倍重放（基准 + 4 个变体 ≈ 5 倍评估时间），长素材上要有心理准备。
- 用途：找出「一动就崩」的脆弱阈值。掉得最多的阈值应该先回头看信号本身，而不是继续调数。

## 确定性回放（感知层 A/B）

实时播放的抽帧**每次都不一样**：同一段 58s 素材三次播放记录了 1549 / 1511 / 1428 帧
（`docs/equipment-detector.md` §6）。这意味着换模型、加裁切、改检测间隔这类**感知层**改动
根本没有可比较的基线——跨导出的指标差异里混着抽样差异，而同一份 JSONL 重放只能比较**判定层**。

`scripts/deterministic-replay.mjs`（`npm run record:det`）把回放改成固定输入：

```bash
npm run serve    # 另开终端

node scripts/deterministic-replay.mjs \
  http://127.0.0.1:8765/eval-data/refuel/oil-sample-demo.mp4 \
  http://127.0.0.1:8765/web/profiles/refuel-equipment.json refuel-det \
  --fps=10 --model=full --delegate=CPU

# 第二次：直接比对逐帧内容的 sha256
node scripts/deterministic-replay.mjs \
  http://127.0.0.1:8765/eval-data/refuel/oil-sample-demo.mp4 \
  http://127.0.0.1:8765/web/profiles/refuel-equipment.json refuel-det-b \
  --fps=10 --model=full --delegate=CPU \
  --expect-hash=<上一次打印的 sha256>
```

它做的事：

1. 页面带 `?det=1` 打开：**不开 rAF 主循环**，由脚本逐帧调用 `__pose.step()`；
2. 取样点是 `(k + 0.5) / fps`（网格中间，躲开源视频帧边界）。seek → 等 `seeked` →
   等两帧 rAF，然后才推理；
3. `ts` 用**媒体时间**（`round(currentTime*1000)`）而不是 `performance.now()`：
   Hold 的 1500ms、One Euro 的 dt、tracker 的 `maxLostMs` 才能逐帧复现；
4. 每帧末尾 `await` 物体推理，ONNX 的框不会因为机器快慢落到不同帧；
5. 开始前 `__pose.prepare()` 等物体/多人模型**建好**，否则前几帧有没有 `objects`/`ppe`
   取决于 12MB ONNX 的加载耗时。

输出 `eval-data/incoming/<outName>.jsonl` + `<outName>.meta.json`。打印的 `sha256` **只算逐帧内容**
（首行 meta 含 `exported_at`，每次必然不同）。实测同一段 290 帧素材两次回放逐帧一致。
导出里会带 `objects_ts`（设备框时序确认用）；meta 里另有 `equipment` 连续性统计：
有人帧、检出/确认/使用帧、闪烁次数、有框检测轮次——换检测器或改 `inputSize`/`intervalMs`
时先看这张表，不需要人工标框。

口径：`confirmRate = confirmedWithRawFrames / rawFrames`（**本帧有新检出且确认态仍有效**的帧 / 检出帧），
恒 ≤ 1。`confirmedFrames` 是「确认态仍有效」的全部帧，包含 `maxAgeMs` 内沿用、本帧没有新检出的帧，
可以大于 `rawFrames`，所以不能拿它当分子。旧 meta 里的 `confirmRate > 1`（如 1.038）就是那个旧口径。

注意：

- `--model` 合法值：`full|heavy|lite|rtmpose-m|rtmpose-s`；**脚本默认仍为 `full`**（保持历史导出/基线可比），
  页面默认档已改为 `rtmpose-m`。要复现/对比默认档请显式 `--model=rtmpose-m`（RTMPose 固定走 `wasm`，
  `--delegate` 只对 MediaPipe 档生效）。
- 默认 `--delegate=CPU`：MediaPipe 下 GPU 推理结果可能随驱动/硬件浮动，跨机器不保证一致；
- **采样率会改变 Hold 语义**。5fps（200ms/帧）与 10fps（100ms/帧）下的 `operatingMaxGap=600ms`
  放过的丢帧数不同，**不同 fps 的导出不要直接比指标**；同一组 A/B 固定 `--fps`。
- 它是「固定输入下比较感知/判定」的工具，不测真实播放的吞吐与丢帧；线上表现仍用 `throughput-probe.mjs`。

## 页面 vs 离线逐帧对账（replay-consistency）

评估器的结论只有在「离线 replay 与页面当场判定是同一套规则、同一结果」时才可信。
`scripts/replay-consistency.mjs` 直接读导出里页面写入的 `actions` 快照，与
`evaluate.replay()` 逐帧比较 posture / flags / reps：

```bash
node scripts/replay-consistency.mjs eval-data/incoming/xxx.jsonl
# 旧导出没有 meta.params 时，必须显式指定页面当时用的 profile：
node scripts/replay-consistency.mjs xxx.jsonl --profile web/profiles/pilot-panel.json
```

- 参数默认取导出首行 `meta.params`（页面当时用的那一套）；没有就必须给 `--profile`，
  否则默认参数会把「参数不同」全部算成「规则漂移」。
- 退出码 0 = 逐帧一致；1 = 有差异或读不出来；`--json` 给机器读，`--allow-diff` 只报告不判失败。
- **量化边界分栏 `quantizedDiff`（2026-12-25 起）**：导出把 `kp` 取整到 0.1px、`visibility/score/scale` 取整到 0.01，
  阈值边界帧会因此翻转。`node scripts/probe-export-quantized.mjs <导出.jsonl>` 会用同一素材（默认读旁车 `.meta.json`
  的 `src`/`profile`）重放真页面、逐帧对比原精度 `lastResult`，写出旁车证明 `<name>.quantized-proof.json`
  （`proven=true` + `provenFrames` + `exportSha256`）。`replay-consistency` 自动读旁车（也可 `--quantized-proof=<path>`，
  `--no-quantized-proof` 关闭），要求证明的 `exportSha256` 与当前导出一致；落在 `provenFrames` 上的差异计入
  `quantizedDiff`、样本标 `quantized: true`、summary 行加 `[量化边界]`，其余计 `unexplained`（`--json` 有这两个字段）。
  **只做归因分栏，不改 `mismatches`/`ok`/退出码**（有差异仍为 1，要仅报告用 `--allow-diff`）。
  实测 `real-xfmr.jsonl`（300 帧）：6 帧 / 8 字段差异全部落在 `provenFrames=[30,33,237,238,239,240]`
  → `quantizedDiff=8, unexplained=0`，exit 1；`seg2` / `real-b787` / `real-walk` 仍 0 差异 exit 0。
  换导出或重导后旁车哈希不匹配会自动忽略（或显式重跑探针重新出证明）。
- **0 个可比较帧不算一致**：旧导出缺 `actions` / `verdicts` 时直接判失败（否则就是
  「什么都没比，却报告通过」）。
- **2026-12-01 实测**（15s / 150 帧、`pilot-panel`、确定性回放）：`kp_world` 只保留 1cm 时，
  `handAtHead` 有 7 帧不一致——骨长守卫在边界帧把可用的臂判成 `bone_blocked`，Hold 输出
  因此滞后；世界坐标改存毫米（`r3`）后 posture / 全部 flags / reps **逐帧一致**。
- **历史导出不要直接拿来比**：规则在 11-26 之后新增了 `upper_upright`、修过 `crouch`，
  旧导出的 `actions` 与新代码的复算本来就会不同。对账要用同一版本导出的素材。
- 多人导出（`meta.export_mode="multi"`）逐 `verdicts[]` 对各自的 track 时间线；实测
  双人 30 帧 / 60 人帧（`safety` 档）0 差异。
- 背身挡腿段（200 帧、122 个可比较帧）实测只剩 **1 帧** `handAtHead` 边界差异：
  世界坐标即便存到毫米，骨长守卫（容差 20%）在个别帧仍可能因量化翻转，再经 350ms Hold
  放大成 1 帧。它不影响 posture / 聚合动作与段级指标；逐帧完全相等不是当前导出的保证。

### 页面级补充检查（2026-12-25，需 `serve.py` 在 8791 起服务）

下列 `web/test/headless-*.mjs` 不进 `npm test`（要浏览器 + 本地模型），用于补齐上一轮只做了代码走读/纯函数单测的页面场景：

```bash
node web/test/headless-model-switch-stress.mjs http://127.0.0.1:8791/web/   # O2：播放中每 90ms 连切 rtmpose-m↔s 10 次（close 在途推理）
node web/test/headless-model-fail.mjs        http://127.0.0.1:8791/web/   # O3：CDP 拦截 rtmpose_s_body7.onnx 回 404 → 旧档状态不被污染 + 可恢复
node web/test/headless-single-candidates.mjs http://127.0.0.1:8791/web/   # O4-1：单人多候选 track_id 不重复 + 手部包含门拒绝走 hands-only
node web/test/headless-seek-drag.mjs         http://127.0.0.1:8791/web/   # O4-2：向后拖进度条清人框/EMA 缓存；只停记录不清 frameLog
```

实测（8791，默认 `rtmpose-m`）：`switch-stress` **11/11**、`model-fail` **13/13**、`single-candidates` **17/17**、
`seek-drag` **19/19**；`headless-ppe-onnx.mjs`（`--img` 与自动挑图两条路）均 **exit 0、无 FAIL**——验证图目录
`eval-data/ppe-yolo/images/val` 不存在时回退 `eval-data/ppe-smoke/val/images`（252 张 + 同名 VOC xml），
`--img` 也会读同名 xml（`gt` 不再静默为空），预置 `safety-ppe` 声明的 `model=full` 并断言生效。

## 已知限制

- **实时播放的抽帧不可复现**：同一素材每次播放记录的帧集合都不同，所以两段实时导出之间的
  指标差异不能全算到改动头上。感知层（模型/裁切/检测间隔）的 A/B 用上面的「确定性回放」。
- 评估复算是**离线**的：滤波与短窗状态跨帧保留，但如果导出时中途「停止」过，滤波会重置，起止时间会偏；
  录素材时一口气录完，中间别停。
- **模型档位**：离线 `replay()` 默认按导出 `meta.model` 调 `resolveParamsForModel()`（RTMPose 数据套 `perception.rtmpose.thresholds`，MediaPipe/旧数据走默认；`--compare` 显式按各 profile 声明的 `model` 传入）。RTMPose 单人/多人均走 `PersonPipelines`（1s 断档重置）并优先读 `verdicts[].hands`；MediaPipe 单人仍走旧 `replaySingle`（不做 1s 断档重置），保证 pilot 基线不变（见 `CHANGELOG.md` §29）。
- `replay()` 依赖导出里的 `persons[].kp`（像素坐标）、`kp_world`（3D）与 `hands`（手部开合）；
  多人导出按 `track_id` 逐人回放（见上文「多人素材」）。
  旧导出若没有 `hands`，手部动作按页面「手部未加载」处理（`reaching`/`carrying`/`pointing`/`grasp` 恒为 false）；
  若没有 `kp_world`，角度/直立度走 2D，与页面的 3D 默认不是同一套信号。报告头会回显数据的模型档位，
  但**不会**统计每段素材的 3D 覆盖率——混用新旧导出时要自己确认。
- 导出上限按模式取：单人 20000 帧、多人 6000 帧（`multi.js` 的 `LOG_LIMITS`，meta 的 `log_limit`）；
  更长的素材尾部会被按批丢弃（页面会显示丢弃帧数），recall 会失真，请分段录。
- `startSec/endSec` 只在**单次播放**的素材上唯一；循环/拖回导致 `video_time` 回绕时，评估器会报错并要求改用 `start/end`（ts）。
- 合成样例（`make-sample.mjs`）只验证链路，不构成任何准确率结论。

## 录素材时先知道这几件事

这几条是跑合成数据时暴露出来的，直接影响你怎么录、怎么标：

1. **反例必须成对**。正例动作（举手/伸手/持物/指向/操作设备/拿取）都要配
   「没做这个动作」的反例段，否则 precision 永远是 1。
2. **`--timeline` 是你标注时的主工具**，不是评估工具。录完先跑：
   ```bash
   node web/test/evaluate.mjs --input eval-data/a.jsonl --timeline --every 5
   ```
   表里有视频秒数、膝角、直立度、抬臂角、当前姿态、计数、手臂标志和左右手手势，
   对着播放器数秒就能写出 labels，不用猜。
3. **视频秒比 `ts` 好用，但只在单次播放时**。导出帧带 `video_time`（视频播放秒数），labels 就写 `startSec`/`endSec`。
   页面检测到视频回绕（循环播放或手动拖回）会**停止记录**并提示；旧的多圈导出里 `video_time` 会从 0 重来，
   `evaluate` 会拒绝秒数标注，此时改用 `start/end`（ts 毫秒）或重新录制单次播放的素材。
   `ts` 是 `performance.now`，只适合同一进程内复算，不适合人对时间。
4. **一次录一个动作，中间留 1~2 秒纯站姿**。动作之间有干净的「无动作」间隔，
   才能区分「漏判」和「判定粘住没复位」——这两者的修法完全不同。
5. **反例比正例重要**。只录「举手」不录「站着没举手」，precision 永远是 1，等于没测。

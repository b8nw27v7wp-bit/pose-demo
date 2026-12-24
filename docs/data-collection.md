# 采集与标注协议

这份文档只回答一件事：**怎样采一批数据，能支撑"动作判得准不准"的结论。**
没有它，`evaluate.mjs` 能算出数字，但数字的样本量、机位、人和反例都说不清，结论不成立。

> 采集前先确认：`docs/signals.md` 的 3D/2D 开关、`docs/eval.md` 的报告口径没有变化。
> 采集后第一件事是跑 `web/test/manifest-check.mjs`，不是先看准确率。

## 一、完成标准（硬门槛）

`web/test/manifest-check.mjs` 按下面的门槛判定"达标"：

| 维度 | 门槛 | 说明 |
|---|---|---|
| 每个动作正例 | ≥ 40 | 计数类按 `count` 求和，其余按标注段数 |
| 每个动作反例 | ≥ 20 | 含 `none` 段与 `!动作` 反例段 |
| 人物 | ≥ 2 人 | 必须有一个**没有参与调参**的人（留一验证）；labels 顶层写 `subject` |
| 机位 | ≥ 2 个 | 至少正面 + 侧面；labels 顶层写 `camera`，跨机位分组/留出靠它 |
| 头部角度（pilot） | 每个分档 ≥20 段 | yaw/pitch/roll 各分档；背身/帽檐/口罩另建弃权集，不混进正档 |
| 模型档位 | 记录 `full` / `heavy` / `lite` / `rtmpose-m` / `rtmpose-s` | 当前页面默认 `rtmpose-m`；与既有 `full` 基线对比时用 `full` + 30fps（量化另跑 `lite`/15fps；`heavy` 可选） |

低于这个量，报告里的百分比没有统计意义。**反例不够时，precision 恒为 1，等于没测。**

## 二、设备与录制设置

- 手机或摄像头均可；固定机位（三脚架/靠墙），**不要手持**。
- 分辨率 1080p，帧率 30fps；录制时 Demo 用当前默认 `rtmpose-m`（如要与既有 `full` 基线数字比较则显式选 `full`）+ `30 fps`，并在清单里如实记录 `model`。
- 人必须**完整入画**：头顶留一点空间，脚不能出画；距离见下表。
- 一次只录一个动作序列，动作之间留 **1~2 秒纯站姿**。
- 整段一口气录完，中途不要点「停止」：停止会重置滤波，后续帧的起止时间会偏（`docs/eval.md`）。
- **一段素材只播放一遍**：页面上传视频已改为单次播放；检测到 `video_time` 回绕（循环或拖回）
  会停止继续记录。循环素材的秒数不唯一，`evaluate` 会拒绝 `startSec/endSec` 标注。
- 上传后视频会**先停住、等第一帧分析完再播放**（约 1~2 秒，冷启动时更久）。
  这是故意的：否则预热时间会被算进视频里，开头几秒的帧直接丢失。
- **评测导出一律用 `scripts/deterministic-replay.mjs` 固定 fps**（通常 5fps）。同一段素材
  10fps 与 5fps 的 TP/FN/FP 可能不同（operating 实测 5/1/3 vs 3/3/3），不能混在一张表里。
- 播完再点「判错了」也可以，窗口会锚到最后一段（`docs/eval.md` 难例闭环）。

## 三、机位

| 机位 | 距离 | 要求 | 为什么 |
|---|---|---|---|
| `front` 正面 | 2.5~3 m | 镜头与胸同高，正对 | 正面看蹲是髋下沉，不是膝角 |
| `side` 侧面 | 2.5~3 m | 正侧，包含动作方向 | 侧面看蹲是膝角，是计数主用机位 |
| `oblique` 45° | 2.5~3 m | 斜前方 | 验证两种原语的过渡区 |
| `close` 近景 | 1.5 m | 上半身/全身 | 检查关键点精度与手部动作 |

机位值在 manifest 里只能写这四种（校验器会拒绝其他值）。

## 四、光照

| 光照 | 怎么拍 | 记录值 |
|---|---|---|
| 顺光 | 光源在镜头后方 | `front` |
| 逆光 | 窗户/灯在人物背后 | `back` |
| 弱光 | 关掉主灯，只留环境光 | `low` |
| 侧光 | 光源从一侧 | `side` |
| 混合 | 室内灯 + 窗光 | `mixed` |

弱光和逆光是关键点抖动的主要外部来源；三种至少各录一段（同一动作、同一机位）。

## 五、动作清单与次数

每个「人 × 机位」组合，每个动作录 **10~15 次**；2 人 × 2 机位 → 每动作 ≥40 次正例。

| 类别 | 动作 | 标注 action | 备注 |
|---|---|---|---|
| 姿态 | 站立 / 坐 / 蹲下 | `stand` / `sit` / `crouch` | 每个姿态保持 2 s 以上。蹲下需要膝踝可见的全身机位；背对相机时优先用 3D 膝角，正/背身各录一组。坐与蹲靠「髋是否明显下沉」（`leg_vertical_pick < 0.8`）区分，**必须互配反例**（坐在椅子上 vs 蹲下系鞋带）；低凳坐着可能被判成蹲，标注时按机位说明单独备注 |
| 姿态（半身机位） | 上半身直立 / 上半身前倾 | `upper_upright` / `upper_lean` | 肩+胯入镜、膝/踝出画时，只凭躯干朝向判；坐着挺直也会命中，标注时按「躯干是否直立」标，不要当站/坐 |
| 手臂 | 举手 / 张开双臂 / 双手高举 / 手在头部 | `armRaised` / `armsOpen` / `bothHandsUp` / `handAtHead` | 每个动作做 2~3 s。张开双臂/双手高举/手在头部不在动作面板显示，但仍可标注与评估 |
| 手臂（设备 ROI/检测框） | 操作阀门 / 仪表 | `operating` | 先在 profile 里圈出设备 ROI（或用 `operating.equipmentLabels` 接设备检测器）；每段持续 ≥2 s，另录「站在设备旁但不操作」作为反例。标签按「手在设备上持续操作」标，不要用「伸手」代替 |
| 上下文（设备 ROI/检测框） | 在设备旁 | `near_equipment` | 与 `operating` 分开标：只看「人在设备区域里」，不要求手在设备上；每段 ≥2 s；纯手/设备特写、无完整人算反例。它补 `operating` 手被挡住时的上下文，不能替代操作判定 |
| 设备检测器 | panel / valve / gauge | — | 另建数据集：每帧只框设备本体（不要框整个机柜/画面），100–300 帧有框 + 50–100 帧空镜/特写负例。流程见 `docs/equipment-detector.md` |
| 手臂（需手部模型） | 伸手 / 持物 / 指向 | `reaching` / `carrying` / `pointing` | 手型要对：伸手=`open`、指向=`pointing/gun`、持物=`fist/ok`；指向还需要 3D 方位角。手部关掉、未检出或侧对时恒为 false |
| 机场加油特有 | 油样取样（举取样瓶/管到眼前对光看） | `oil_sample` | 每次看 2~5 s，单手举瓶和双手捧瓶各录一组；判据是「腕靠近鼻尖 + 手在身体前方」保持 1 s，见 `docs/signals.md`「油样取样」。**必须配反例**：抬手擦汗、扶眼镜、看手机——这几类离脸同样近，是主要误报来源 |
| 设备取油样 | 放油取样（半蹲在放油阀旁，双手在阀口与接油盆之间） | `drain_sample` | 每次接油 2~5 s，至少两个机位；判据是「双手低于肩 + 两腕靠拢 + 任一条腿膝角 60–120°」保持 1 s，见 `docs/signals.md`「放油取样」。单膝跪地时跪腿不算蹲证据、按支撑腿判；只以深跪腿接油的场景要在 profile 里把 `signals.arm.drain.minKnee` 降到 0–40 并单独验证。**必须配反例**：蹲下系鞋带、蹲着搬东西、站着把油倒进盆里、站立微屈膝拎低桶——这几类姿态相近，是主要误报来源 |
| 计数 | 拿取 | `grasp` | 一次一段，段内 `count` 写实际次数；需要手部模型（伸手→合手） |
| 手势（需手部模型） | 握拳 / 张开 / 剪刀手 / 指方向 / 竖拇指 / OK / 手枪 / 摇滚 | `gesture` + `hand` + `shape`（见下） | 每只手单独标；手掌侧对镜头（`orient.facing === "edge"`）的帧不要标，评估器会把它们算作弃权 |

手势段的写法（每次只标**一只手**、一种手势，保持 2~3 s）：

```jsonc
{ "action": "gesture", "hand": "L", "shape": "fist", "startSec": 1.0, "endSec": 3.0 }
{ "action": "gesture", "hand": "R", "shape": "ok", "startSec": 4.0, "endSec": 5.0, "expect": false }
```

反例（「这只手这段时间没有做 OK」）也是靠 `expect:false`：precision 只能从反例来。
`unknown`（判不出）不是一种可标的手势——它是评估器里的弃权，报告会单独给出弃权率。

动作清单的**唯一来源**是 `web/js/actions.js` 的 `ACTION_CATALOG` / `ARM_ACTIONS` / `REP_ACTIONS`，
手势清单来自 `web/js/handshape.js` 的 `SHAPE_LABELS`；
`manifest-check`、自动标注、评估器都从那里派生。新增动作后先跑 `npm test` 的一致性断言，再采数据。

`head` / `ppe` 是**辅助评估段**（分别给 `headpose-eval` / `ppe-eval`），与动作段共用同一份
labels；主评估器、自动标注和 `manifest-check` 会跳过它们，不计入动作 TP/FN/FP 或覆盖度。

**变形执行**（每个动作 5~10 次）也要录，并在 labels 里如实标：幅度更小、速度更快/更慢、手臂换一侧。
它们决定阈值留多少余量，不是"脏数据"。

单臂动作（操作设备 / 油样 / 伸手 / 持物 / 指向 / 举手 / 手在头部）如果只用一只手，
段上写 `"side": "L"` 或 `"R"`，评估器会按 `(动作, 侧)` 单独报 recall/precision；
不写就是聚合口径（任一侧命中）。两臂交替的动作可以分别标两段，**不要**在同一段时间上
同时标聚合段与逐侧段，否则同一次动作会被算两遍。写错侧不会静默当成 `any`，评估器会报错。

头部角度段（`action:"head"`，用于 `web/test/headpose-eval.mjs`）：

```jsonc
{ "action": "head", "startSec": 1.0, "endSec": 3.0,
  "yaw": "left", "pitch": "down", "roll": "level",
  "yawDeg": -30, "pitchDeg": 12, "rollDeg": 3 }
```

- `yaw`: `left|right|front|any`；`pitch`: `up|down|front|any`；`roll`: `left|right|level|any`。
  左右按受试者自身；`roll` 的 `level` 容差默认 ±10°（`--roll-tol`）。
- 分档比连续角更容易标一致：要求受试者在每段里**稳定保持**一个分档 ≥2 s；
  如果要做 MAE，再填 `yawDeg/pitchDeg/rollDeg`（同一段内角度变化 ≤10°）。
- 采集量：每个分档 **≥20 段**、跨 **2 个机位**（正面 + 侧面/45°），并且至少一半是
  「脸可见」的正常构图；背身/帽檐/口罩另建一批，专门测门控的弃权率，不混进正档统计。
- 头部段也要写顶层 `camera` / `subject`，报告会按机位/受试分组。

`camera` 字段：labels 顶层（或段级）写 `"camera": "front"`，值与 manifest 的
`front|side|oblique|close` 一致。设备/PPE 跨机位评估靠它分组：`evaluate.mjs` 的
`groups.camera` 和 `ppe-eval.mjs` 的 `target×camera` 都从这里取；不写就只能得到
`(未标注)` 一组，跨机位结论不成立。

## 六、反例（比正例更重要）

反例决定 precision。每个反例至少 5 次、2 个机位：

| 正例 | 容易混淆的反例 | 反例怎么标 |
|---|---|---|
| 举手 | 伸手拿高处东西 | `!armRaised`（不要用 `none`：站着会被判成 `stand`，`none` 段必然失败） |
| 手在头部 | 摸头发 / 扶眼镜 / 走路手臂前摆 | `!handAtHead` |
| 油样取样 | 抬手擦汗 / 扶眼镜 / 看手机 / 只是抬手打招呼 | `!oil_sample` |
| 放油取样 | 蹲下系鞋带 / 蹲着搬东西 / 站着倒油 / 站立微屈膝拎低桶 / 蹲下捡东西 | `!drain_sample` |
| 伸手 | 手没伸出但握着东西 | `!reaching` |
| 持物 | 空手自然下垂 | `!carrying` |
| 指向 | 张开手掌 / 手臂方向不对 | `!pointing` |
| 拿取 | 只伸手不合手 / 握着东西不动 | `!grasp` |
| 站立 | 靠墙 / 一只手撑桌 | `none`（如果连姿态也不该成立） |

标注语法（与 `docs/eval.md` 一致）：

- `none`：这段**不应出现任何姿态或手臂动作**（最严格的反例）；
- `!动作` 或 `expect: false`：这段该动作**不应成立**，其他动作不限；
- `noArm`：姿态不限，但不许有手臂动作（用于坐着但没有手臂动作）。

> 评估器原生支持 `none`、`!动作`、`expect:false`、`noArm`；manifest 校验器按手臂动作计
> `noArm` 反例，但 `none`/`noArm` **不**给上下文动作（nearEquipment）记反例——它只回答
> 「人在不在设备旁」，与 evaluate 的 `culprits(includeContext=false)` 同口径。
> 单动作误报（例如站着但被误判举手）用 `!armRaised`，不要用 `none`——`none` 还要求姿态也不出现。
>
> **`subject` 必须填**（labels 顶层，例如 `"subject": "A"`）：留一人验证（`evaluate --loso`）
> 按它划分训练/留出，至少需要 2 个不同的值。同一受试的所有素材写同一个名字，否则 LOSO 会把它当成两个人。

## 七、文件命名与目录

```
eval-data/
  squat-side-A-01.mp4              原始视频（不入 git）
  squat-side-A-01.frames.jsonl     页面导出的帧（不入 git）
  squat-side-A-01.labels.json      人工标注（不入 git，除非你愿意共享）
  hardcase-<ts>.jsonl              判错了导出的难例
  hardcase-<ts>.labels.json
  manifest.json                    元数据清单（进 git，便于追踪进度）
```

命名建议：`<动作>-<机位>-<受试者>-<序号>`。同一条素材的帧与 labels 必须同名前缀。

## 八、manifest 字段

复制 `eval-data/manifest.example.json` 为 `eval-data/manifest.json`（或先跑 `--init`）：

```jsonc
{
  "version": 1,
  "clips": [
    {
      "clip": "squat-side-A-01.frames.jsonl",  // 必需，相对 manifest 所在目录
      "labels": "squat-side-A-01.labels.json", // 必需，覆盖度从它算
      "video": "squat-side-A-01.mp4",          // 可选，缺失只警告
      "camera": "side",                        // front|side|oblique|close
      "subject": "A",                          // 受试者编号，不是姓名
      "lighting": "front",                     // front|back|low|side|mixed|unknown
      "model": "full",                         // full|heavy|lite|rtmpose-m|rtmpose-s（默认 rtmpose-m；本示例为 full 对照）
      "fps": 30,
      "note": "拿取 12 次，含 3 次只伸手没合手"
    }
  ]
}
```

不要写姓名/身份证等身份信息；`subject` 用编号即可。

## 九、完整流程

```bash
# 0. 录之前：确认工具链是最新的
npm test

# 1. 录完，在 Demo 里导出帧（.jsonl），放进 eval-data/
# 2. 生成正例草稿
node web/test/autolabel.mjs --input eval-data/squat-side-A-01.frames.jsonl

# 3. 对着时间线改草稿，补 none / !动作 反例段
node web/test/evaluate.mjs --input eval-data/squat-side-A-01.frames.jsonl --timeline --every 5

# 4. 生成/更新清单，填 camera/subject/lighting/model/fps
node web/test/manifest-check.mjs --init --dir eval-data
#    已有 manifest.json 时手工追加条目
#    同一素材的 .jsonl 与 .frames.json 只列一条（优先 .jsonl），被忽略的别名会打在 stderr

# 5. 检查采集是否达标（退出码 0 达标 / 2 覆盖不足 / 1 清单有错）
node web/test/manifest-check.mjs --manifest eval-data/manifest.json

# 6. 达标后再打分
node web/test/evaluate.mjs --dir eval-data --report eval-data/report.md

# 7. 分位→profile、留一人验证、帧率敏感性（至少 2 人、labels 必须填 subject）
node web/test/evaluate.mjs --dir eval-data --fit --fit-out /tmp/fitness-fit.json
node web/test/evaluate.mjs --dir eval-data --loso --max-loso-drop 0.1
node web/test/evaluate.mjs --dir eval-data --resample 15
```

`--autolabel` 只生成正例，**不会生成 `none`**；反例必须人工补。两个入口的动作清单相同，
但计数段的合并方式不同：独立工具 `web/test/autolabel.mjs` 会把相邻计数并成一段并累加 `count`，
内置的 `evaluate.mjs --autolabel` 逐次输出 `count: 1`。两种都要按视频核对实际次数。
多人素材里主目标离场超过跟踪保留窗时，计数会归零再重新累计；草稿按「归零后从 1 重新起算」
处理，离场后回来的前 N 次计数同样会进草稿（不会因为离场前的旧计数更大而被漏掉）。

## 十、常见错误

| 错误 | 后果 | 正确做法 |
|---|---|---|
| 只录正例，不录反例 | precision 永远是 1 | 每个动作至少 20 段反例 |
| 只用自己一个人 | 阈值拟合到自己身上，换人崩 | 至少两个人，留一人验证 |
| 只用一个机位 | 侧视/正视的差异被掩盖 | 正面 + 侧面各一组 |
| 动作之间不停顿 | 无法区分"漏判"和"没复位" | 每次动作后 1~2 s 纯站姿 |
| 录制中途点停止 | 滤波重置，起止时间偏 | 一口气录完 |
| 用循环播放的素材 | `video_time` 回绕，秒数不唯一；评估器拒绝秒数标注 | 单次播放；或改用 `start/end`（ts）标注 |
| 用一个档位录、用另一个档位调阈值 | 各档噪声不同，阈值不通用 | manifest 记录 model/fps；换档位要重测，不能沿用旧阈值 |
| 用合成样例定阈值 | `sample.*` 是链路自检，不是实拍 | 只用来验证工具，不产出准确率结论 |
| 帧文件被截断 | 长视频尾部缺帧，recall 失真 | 当前上限 20000 帧（约 11 分钟 @30fps），分段录 |

## 十一、公开素材作为补充评测集（2026-11-13）

甲方机位素材还没到位时，可以用**公开视频**补一批「动作形态」样本，验证判据在真实画面上
会不会成立。做法与限制：

1. 素材放 `eval-data/airport-refuel/`（不进 git），用
   `scripts/deterministic-replay.mjs` 导出逐帧，再写 `*.labels.json`（格式同上）。
   完整流程写在 `eval-data/airport-refuel/README.md`。
2. **机位一律标 `public-*`**（`public-fixed` / `public-handheld` / `public-edited`），
   和正式机位分开统计。公开素材多为手持/竖屏/第一视角/跳切，景别与 CAM-01/02 差得远。
3. **阈值不要拿公开素材拟合**，只拿它做「判据能不能触发」的定性检查和召回侧补充。
4. 版权：公开视频仍归原作者，只能内部评测，不得进入产品包或对外报告的证据链。

第一批（2026-11-13，4 段机场加油油样取样，共 150s）的结论：

- 人像尺寸够——人像框高度中位 177–642px、p10 ≥87px，过得了「≥80px」这条线；
- 但现有 14 个手臂动作在 4 段上**合计触发不到 10 帧**，`operating` 全为 0；
- 当时的原因是**没有对应的动作 id**：油样取样（举瓶到眼前对光检查）不属于现有任一动作。

2026-11-13 已按这个结论补上 `oil_sample`（见 `docs/signals.md`「油样取样」），
但在这 4 段上**召回仍是 0**：正例窗内「有人且腕-鼻距可算」的帧只有 0–5 帧，
取样时人脸凑近样瓶、手被瓶子挡住，姿态模型给不出腕点。结论要改写成：

> 公开近景素材能提供**动作形态参照**，但提供不了**姿态可评估的样本**。
> 姿态类判据的样本必须按第二节的要求拍（全身入画、固定机位、2.5–3m）；
> 近景素材要评，只能走物体检测（给取样瓶训练检测框）这条路。

## 十二、隐私

- 视频与帧只存本地，不入 git（`.gitignore` 已排除 `eval-data/*`；manifest 只保留元数据）。
- 帧文件只含坐标与置信度，不含画面；但仍可能通过姿态识别到人，按敏感数据管理。
- 导出给外部时先脱敏：去掉 `subject` 的对应关系表，只保留编号。

# 变更与实测记录（CHANGELOG，原 PLAN.md §7、§12、§14–§15、§19、§21–§22）

> 2026-12-22 自 `PLAN.md` 拆出，保留原 § 编号。条目按原始日期阅读；这是历史记录，
> **不代表当前口径**——当前对外口径与证据见 `README.md`「试点范围与当前证据」。

---

## 7. 分阶段路线（单人可执行）

| 阶段 | 周期 | 产出 | 退出条件 |
|---|---|---|---|
| **P0 契约与 DSL** | 1 周 | `docs/frame-schema.md`、`docs/signals.md`、`docs/rules-dsl.md`、三个 profile 的 YAML 草案（纸面） | 能用纸面 YAML 描述 6 个动作，不出现「只能写代码才能表达」的情况 |
| **P1 浏览器通用 Demo** | 1~2 周 | 静态网页：摄像头/上传视频/样例三输入；骨架叠加 + 角度面板；8 个动作（站立/坐/蹲/躺/举手/挥手/深蹲计数/俯卧撑计数）；JSON 导出 **（2026-10-28 已交付，见 §7.1）** | 1080p 单人 ≥ 20 FPS；自测视频上 8 个动作判定准确 ≥ 90%，计数无连发 |
| **P2 引擎最小闭环** | 2~3 周 | Python 引擎：视频文件源 → MediaPipe 或 RTMPose 适配 → 原语 → 规则 → 事件 JSONL → 叠加回放 | 同一段视频，前端与引擎给出的动作起止时间差 < 200 ms（证明「同一套定义」是真的） |
| **P3 原语扩展 + 三场景** | 3~4 周 | 新增 `near/in_roi/track_path`；fitness、fall、workstation 三个 profile 各自可用 | 三个 profile 都在真实自拍素材上跑通；fall 的误报能说清来源 |
| **P4 实时与部署** | 可选 2~3 周 | RTSP 多路、WebSocket 推送、告警回调、容器化 | 单路 1080p 端到端 < 2s，连续跑 24h 不崩 |

**为什么 P1 在 P2 之前**：P1 是唯一能在两天内看到「这东西到底行不行」的路径，而且它逼着你在写引擎之前就把原语想清楚。反过来先搭 Python 引擎，通常会在第 3 周发现原语设计错了，然后推翻重来。

**总周期**：单人业余 8~10 周；全职 4~5 周。

### 7.1 P1 实测记录（2026-10-28）

交付物在 `web/`，运行方式见 `README.md`（`python serve.py` → http://127.0.0.1:8765/web/）。

**已实测通过**

| 项 | 结果 | 怎么测的 |
|---|---|---|
| 图片模式感知 | 33 关键点，平均置信度 0.935 | 单张真人全身照（`data/pose-test.jpg`，站立/行走姿态）经 `web/test/verify.html?mode=image`；2026-11-02 起主页面也支持图片（单帧收敛判定，见 README） |
| 信号合理性 | 膝角 163.1°、肘角 113.8°、直立度 1.000、腿竖直比 1.33、躯干尺度 125.6 px | 同上，与站姿的解剖学预期一致 |
| 视频模式连续推理 | 562 帧无中断，姿态判定「站立」，无 JS 报错 | `web/?src=/data/pose-test-vp8.webm`，MediaPipe full + GPU delegate |
| 帧记录契约 | 落盘帧含 `ts/persons/kp/scale/signals/actions`，`scale` 与信号层一致（127.22 px） | 读 `window.__pose.lastFrame` 比对 |
| 判定逻辑 | 26/26 单测通过 | `node web/test/logic-test.mjs`：角度、One Euro 平滑、Hold 最短持续、滞回不连发、过快周期不计数、站立弯肘不算俯卧撑、姿态互斥 |

**未实测（必须你自己上手）**

- 摄像头实时路径：无头浏览器无法提供摄像头，`getUserMedia` 分支只有代码审查，没有实跑
- 真实深蹲 / 俯卧撑 / 挥手 / 躺卧的识别率：目前这些动作只经过合成信号单测，没有实拍素材
- 帧率：无头环境测得的数字（GPU delegate 下 100+ FPS）不代表真机，真机请开 DevTools 的 Performance 看
- 跨机位阈值漂移：需要至少正/侧两个机位各拍 20~30 次动作才能定量

**踩到的坑（已写进 README）**

- `python -m http.server` 单线程且不支持 Range，同时加载 14MB wasm 与视频会互相阻塞 → 自带 `serve.py`
- 视频元素必须在 `loadeddata` 之后再 `play()`，否则部分环境下 `play()` 直接 AbortError
- `scale` 一度用了归一化坐标（0.14）而信号层用像素（127），导致导出数据与判定不一致 → 已统一为像素

### 7.2 第二轮：UI 与算法（2026-10-28）

**界面**（浅色极简，无渐变/阴影/装饰色，只保留状态绿点）

- 顶栏（标题 + 状态点 + FPS）、工具条（输入切换 / 模型 / 后端 / 骨架·关键点·镜像开关）、左侧画面、右侧三张卡
- 修掉一个真 bug：竖屏视频（242×918）把画面区按 `aspect-ratio` 撑到 3843px 高、整页 3988px。
  改为 `width:100% + max-height: calc(100vh - 190px)`，现在 1440×900 下整页 900px、零滚动
- 右侧从四张卡合并为三张（计数与记录合并），1440×900 下不再有卡片被截断
- 新增膝角曲线（最近 5 秒 + 100°/150° 阈值线 + 60/120/180 刻度）：这是**校准阈值**的工具，
  不是装饰。做几次深蹲看曲线到底/站直的实际角度，再把阈值改成本人实测值

**算法**

| 改动 | 原因 |
|---|---|
| 深蹲门控 `leg_vertical > 0.85 且 uprightness > 0.6` | 从站到坐的膝角同样穿过 100°，原来一次坐下会被记成一次深蹲 |
| 门控失效调 `abort()` 复位相位 | 暂停计数会让「下到底→坐下→再站起」被补记一次 |
| 姿态判定加连续帧（streak 4~5） | 阈值附近两个姿态会来回闪 |
| 低置信度（`ok=false`）冻结 | 遮挡时清空状态会闪、继续判定会被垃圾坐标带乱计数 |
| 角度信号二次 One Euro 滤波 | 关键点平滑后角度仍抖 1~2°，滞回上阈对它很敏感 |
| 尺度锚点 5 帧中值滤波 | 单帧跳变会让所有 ratio 类信号一起跳 |
| 计数取可见性更高的一侧（`knee_pick`） | 单侧遮挡时左右平均会被拉偏，导致永远数不到 |
| 挥手加幅度门限（>0.25 scale） | 只有往返次数时，关键点微抖也会触发 |
| 推理限速 30fps | 摄像头 30fps、rAF 60Hz 会对同一帧推理两次，白烧一半 CPU |
| 目标人取面积最大者 | 为多人预留；VIDEO 模式目前只返回 1 人 |

**实测**

- 单测 41/41 通过（`node web/test/logic-test.mjs`）
- 视频链路：146 帧连续推理，姿态「站立」，无 JS 报错，`person_count/scale/kp` 契约正确
- 推理限速后稳定 ~28 FPS（无头 GPU delegate）
- 布局：1440×900 下 `documentElement.scrollHeight = 900`，无滚动、无截断
- 多人实测结论：IMAGE 模式 `poses=2` 在双人图上返回 2 个框；**VIDEO 模式 30 帧 `max_persons` 恒为 1**，
  所以人数下拉控件已撤掉（不做假控件），真多人需要 person detector + 逐框 IMAGE 推理

### 7.3 手部与手臂识别（2026-10-28）

**新增能力**

- 手部：MediaPipe HandLandmarker（21 点/手，7.8MB，Apache-2.0），每只手独立识别 6 种手势
  （握拳 / 张开 / 剪刀手 / 指方向 / 竖拇指 / OK），判不出来返回 `unknown`，不硬猜
- 手臂：只用姿态骨架（抬臂角 `elev`、伸展比 `reach`、两腕距离 `hands_close`、交叉 `crossed`、
  贴髋 `on_hips`）→ 举手 / 挥手 / 抱臂 / 叉腰 / 张开双臂 / 鼓掌计数
- 手部与身体用不同颜色画：身体按置信度绿/黄/红，手部用浅色（`#e8e8ed`），深色画面上区分明显

**门控修正**：鼓掌必须 `chest_height && !crossed` —— 抱臂时两腕也很近，只看距离会把抱臂算成鼓掌（已加单测）。

**实测**

- 单测 59/59 通过（新增：手臂信号 8 项、手势分类 6 项、鼓掌 4 项）
- 手部端到端：双人图 IMAGE 模式检出 2 只手（score 0.963 / 0.904），分类为 张开 / 指方向
- 正式页视频链路：lite + 15fps 下姿态与手部同时跑，14.4 FPS，左手 张开、右手 剪刀手，无 JS 报错

### 7.4 跑死机事故与低负载默认（2026-10-28）

**不是训练量**：整个 demo 没有任何训练，MediaPipe 权重是预训练的，页面只做推理。

**真实原因**：我在调试时留了多个无头浏览器会话，每个都在跑姿态+手部两个模型；
现场 76 个 chrome 进程、可用内存只剩 3.8G/16G，加上他自己开着的页面，机器被压死。

**处置**

- 杀掉 71 个无头 chrome 进程，可用内存 3.8G → 7.3G
- 默认改成低负载档：姿态模型 **lite**、推理上限 **15 fps**（可选 10/15/30）、模型**懒加载**
  （打开页面不建模型）、切后台**自动停推理**、点「停止」**close() 释放模型**
  > 2026-11-02 更新：姿态模型默认已改为 **full**（lite 的骨架精度不足以支撑动作判定），
  > 并新增可选的 **heavy** 档；15fps / 懒加载 / 后台暂停 / 停止释放保持不变。见 README「性能与资源」。
- 实测：空页面 `estimatorReady=false`（确实没加载模型）；lite+15fps 跑视频 14.4 FPS；
  点停止后 `estimatorReady=false`，状态显示"模型已释放"

**教训**：这类 demo 的资源开销是"每标签页 × 模型数 × 帧率"，调试时不能同时留一堆会话在跑。

### 7.5 代码审核与修复（2026-10-28）

按"骨架准但动作不准"这条线索审了 6 个模块，找到 12 个问题，其中 5 个直接影响动作判定：

| # | 问题 | 影响 | 修法 |
|---|---|---|---|
| 1 | **可见性门控缺失**：踝/腕/躯干点不可见时，仍用漂移坐标算 `leg_vertical`、`uprightness`、`elev`、举手 | 深蹲门控和手臂动作会误触发（这是"动作不准"的主因之一） | 不可见 → 信号给 `NaN`（NaN 比较恒 false），下游自然不成立 |
| 2 | 低置信度关键点直接返回原始坐标、不滤波 | 抖动原封不动进角度计算 | 改为保持上一次滤波值 |
| 3 | 抱臂判据用固定符号 `wrist_L.x − wrist_R.x < −0.2·scale` | **人一转身背对镜头，抱臂必然判不出** | 改成"腕的左右顺序是否相对肩膀翻转" |
| 4 | `knee_pick` 按可见性选边，但选中那侧角度可能是 NaN | 单侧关键点坏掉 → 计数直接停 | 在"角度有效"的候选里挑可见性最高的 |
| 5 | 挥手在腕不可见时继续用旧历史 | 手放下后仍可能保持"正在挥手" | 清空窗口并返回 0 |
| 6 | 置信冻结时把 `gates` 写成全 false | UI 看起来像门控坏了 | 沿用上一次的 gates |
| 7 | `performance.now()` 可能返回相同值 | MediaPipe 要求时间戳严格递增，重复会抛错 | `ts = max(now, last+1)` |
| 8 | 停止时先 revoke blob 再摘 `src`；且停止后面板仍显示上一帧姿态、分辨率角标不消失 | 一次对失效 URL 的加载；界面误导 | 先摘 src 再 revoke；停止时清 `lastResult` 并刷新 UI |
| 9 | `handedness` 缺失时默认 `'Right'` | UI 把未知手当右手 | 改为 `'unknown'` |
| 10 | 手部推理异常每帧重试 | 异常时持续拖慢主循环 | 连续 30 次失败自动关闭手部 |
| 11 | `createEstimator` 缓存 key 漏了 presence/tracking 阈值 | 改了阈值不生效 | key 补全 |
| 12 | `verify.html` 有未使用的导入 | 无关紧要 | 删掉 |

**单测从 59 项增加到 78 项**，全绿。新增覆盖：

- 可见性门控 6 项（踝/腕不可见 → NaN → 门控为假）
- 抱臂抗转身 4 项（面朝/背对 × 正常/交叉）
- `knee_pick` 单侧无效回退 1 项
- 冻结沿用上次门控 1 项
- 手部结果映射 7 项（Left/Right 原样、`handedness` 缺失 → `unknown`、像素换算、scale、点数不足跳过）

顺带修掉同类问题的两处：`hands.js` 的缓存 key 也漏了 presence/tracking 阈值；
`toHands` 从 `hands.js` 抽到 `handformat.js`（纯函数），这样 `handedness` 映射才能进单测。

**注意**：这些修复让"规则按设计跑"，但**不等于动作变准了** —— 准确率问题见 §12。

---


---

## 12. 已知短板：骨架准，动作判定不准（只记录，暂不实施）

### 12.1 现象

关键点贴合得很好（站立、行走时骨架明显跟得住），但**动作判定**明显不如骨架：
手臂动作（抱臂/叉腰/张开双臂）时灵时不灵，手势偶尔串（张开→剪刀手），
深蹲/鼓掌计数会漏或连发。

**这不是模型不行**。骨架准说明感知层没问题，问题全在"坐标 → 动作"这一段。

### 12.2 根因（按影响从大到小）

| # | 根因 | 说明 |
|---|---|---|
| 1 | **没有评估集，不知道该有多准** | 目前只有 70 项逻辑单测（验证"规则按写的跑"，不是准确率）和两段行走视频。**"动作准确率是多少"现在无法回答**，这是第一个要补的 |
| 2 | 阈值是手写的常数 | 膝角 100/150、抬臂角 55~125、两腕距离 0.45… 全是量级估计，不是从数据里拟合的 |
| 3 | 只用 2D 投影 | 侧视看蹲是膝角、正视看蹲是髋下沉；同一动作换角度阈值就该换。MediaPipe 其实给了 `worldLandmarks`（米制 3D），现在完全没用 |
| 4 | 时序只用了 Hold + 滞回 | 没有速度、加速度、相位、周期性。挥手是"数 800ms 内方向翻转次数"——这个判据对抖动和速度变化极其敏感 |
| 5 | 没有个体基线 | 每人手臂长度、站姿、体型不同，固定阈值必然对一部分人不友好 |
| 6 | 遮挡处理粗糙 | 手插口袋、宽松衣服、手被身体挡住时，腕部关键点会飘到别处，而门控只做了"可见性 < 0.3 就不用"这一层 |

### 12.3 改进计划（按顺序做，前面的便宜且必要）

**2026-10-28 修订**：原计划把 A（拍素材+标帧）当第一步，但 A 需要人出镜，代码侧当天无法开工；
而 B/D 的产物当时也没有存放位置（阈值硬编码在 `signals.js`/`actions.js`）。
因此把「阈值参数层」和「离线评估器」提到最前面 —— 它们不需要素材，却是 A/B/C/D 全部依赖的地基。

| 阶段 | 内容 | 工作量 | 产出 | 状态 | §13 对应 |
|---|---|---|---|---|---|
| **0. 参数层** | 阈值从代码抽到 `web/js/params.js`，profile 只写差分 | 0.5 天 | 换阈值不改代码；页面对比两套阈值 | ✅ 2026-10-28 | R0 |
| **0. 评估器** | `web/test/evaluate.mjs`：导出帧 → 复算 → recall/precision/计数误差 | 1 天 | 能把「感觉不准」变成可执行数字（原 A 的一半，不需要素材） | ✅ 2026-10-28 | R1 |
| A. 评估集 | 每个动作拍 20~30 次，正/侧两个机位，标起止帧 | 半天~1 天 | 每动作 precision / recall / 计数误差 + 混淆矩阵 | 🟡 工具链✅ / 实拍⏳（需要人出镜） | **R2** |
| B. 阈值拟合 | 从 A 的数据取分位，替换默认常数 | 1~2 天 | 每个动作的阈值区间，写进 profile | 🟡 工具✅（`--fit-out`/`--loso`/`--resample`）/ 实拍拟合⏳ | **R4** |
| C. 信号升级 | 用 `worldLandmarks` 做尺度与视角归一；抬臂角改成 3D 向量夹角；周期性动作改用相位/自相关；加一阶差分（速度） | 2~3 天 | 抗透视的手臂信号 + 稳定的周期计数 | 🟡 代码✅ / 数据验收⏳ | **R3** |
| D. 个体校准 | 站立 3 秒 → 记录基线（leg_vertical、肩宽、躯干长），阈值改为相对基线的比例 | 1~2 天 | "校准"按钮 + 每人一份 baseline | ⏳ 未开始 | **R5** |
| E. 片段分类（可选） | 只对规则做不好的 1~2 个动作上骨架序列模型（ST-GCN++ / PoseC3D），作为插件 | 1~2 周 | 该动作准确率提升，其余动作不受影响 | ⏳ 未开始（R4 达标后再判断要不要上） | **R10** |
| F. 难例闭环 | UI 上加"判错了"按钮，自动截前后 2 秒帧入库 | 1 天 | 后续迭代的数据来源 | 🟡 工具链✅ / 实拍闭环⏳ | **R6** |

> **状态以 §13.1 为准**（2026-10-29 对齐）：本表是 10-28 的问题清单视角，与路线图一一对应——
> A→R2、B→R4、C→R3、D→R5、E→R10、F→R6。
> C 的代码（3D 角度/直立度/尺度/骨骼一致性/角速度/自适应周期）与 F 的工具链（「判错了」→ 帧片段导出）
> 已经落地，剩下的是实拍数据与数据验收，所以标 🟡 而不是 ✅；
> B 的工具（`--fit` / `--fit-out` / `--loso` / `--resample`）已就绪，只差实拍数据；D 一行代码还没动；E 是可选项且被 R4 的达标情况门控。

**顺序变了但结论没变**：仍然建议先做 A + B。区别是现在 A 做完可以立刻量化，
而且 A 的数据能直接喂给已经写好的 `--fit`，不用再补工具。

### 12.3.1 已落地的部分（2026-10-28）

**参数层 `web/js/params.js`**

- 所有阈值（平滑、可见性门控、姿态、计数、门控、手臂）集中到 `DEFAULT_PARAMS`，`resolveParams()` 做深合并
- `SignalEngine` / `ActionEngine` 构造时吃参数，profile 只写与默认值的差异
- 页面：`?profile=/web/profiles/fitness.json`，工具条显示当前 profile
- 导出 JSON 带上 `profile` 与 `params`，事后能确认数据出自哪套阈值
- **单测 78 项不变全绿**，证明参数化没有改变任何默认行为（当前 180 逻辑 + 257 评估器，见 §13.2.1）

**离线评估器 `web/test/evaluate.mjs`**

- 输入：Demo 导出 JSON（`{frames}`）/ 裸数组 / JSONL 都能吃
- 复算：复用**同一个** `SignalEngine`+`ActionEngine` 实例逐帧回放（否则滤波每帧重置，动作永远出不来）
- 指标：每动作 recall / precision / 计数误差；`none` 段专门量误报
- `--fit`：按**标注动作段分组**给信号分位（这是定阈值的依据，不是阈值本身）
- `--profile`：同一批素材跑两套阈值，对比才有意义
- 退出码：0 全过 / 2 有失败段，可直接进 CI

**新增测试**

| 文件 | 项数 | 验证什么 |
|---|---|---|
| `web/test/eval-test.mjs` | 14 | 评估器本身对：标对了给分、标错了扣分、计数差算得对、未检出人体不崩、profile 覆盖生效 |
| `web/test/headless-check.mjs` | 1 | 无头 Chrome 真加载页面：模型就绪、跑到帧、13 关键点、零 JS 错误 |
| `web/test/make-sample.mjs` | — | 生成合成样例 + labels，让评估链路在无素材时可跑通 |

**页面实测（无头 Chrome + CDP）**

- 默认 profile：`estimatorReady=true`，姿态「站立」，13 关键点，scale 128.3，零 JS 错误
- 探针 profile（把站立门控膝角抬到 200°）：姿态变 `null` → **profile 确实生效**
- 1440×900：`scrollHeight=900`、无滚动、`clipped=0`，profile 标签正常显示

**为什么先做参数层而不是直接改阈值**

阈值硬编码时，"调阈值"和"改代码"是同一件事，于是每次调参都要改源码、跑一遍、再看效果，
既不能回滚也不能并排比较。抽出来之后，同一段素材可以跑 N 套参数、直接比 recall 曲线，
这才是 B 阶段该有的工作方式。

### 12.6 上肢 / 手臂 / 手部扩展与优化（2026-10-28）

针对 §12.2 根因 #3（只用 2D 投影）、#4（时序信息薄）、#6（遮挡处理粗）做的一轮。
这一轮**没有用实拍素材**，所以它解决的是「按设计能跑通、边界说得清」，
不是「准确率提高了多少」——后者仍要等 A 阶段。

**动手前先确认的事实**（避免照着推测写代码）

MediaPipe `worldLandmarks` 实测：33 点、米制、**原点在髋中心**、y 轴向下为正
（鼻 y≈-0.62、踝 y≈+0.63）。这决定了 3D 信号可以相对躯干算，而不必猜坐标系约定。

**改动**

| 类别 | 内容 | 解决的问题 |
|---|---|---|
| 3D 抬臂角 | `elev_torso_L/R`：肩→腕向量与世界坐标躯干轴的夹角 | 俯拍时 2D 把「手臂前伸」当「举起」；3D 抵消机位俯仰 |
| 举手判定 | 有 world 时用 3D，无 world 退回 2D | 同一个动作在两种数据条件下都成立 |
| 手在头部 | `reach_head_L/R`（腕到鼻尖 / scale）+ 腕不低于肩的门控 | 新增「扶额/摸头」类信号；门控排除走路时手臂前摆经过脸前 |
| 双手高举 | `bothHandsUp`：两侧都举起才算 | 与单臂举手区分（欢呼 vs 挥手示意） |
| 叉腰判据 | 腕贴髋 **且肘外张**（肘到肩-髋连线的横向偏移 > 0.22·scale） | **真 bug**：自然下垂的手会被判成叉腰（实测腕距髋仅 0.19·scale） |
| 手势去抖 | `HandShapeStabilizer`：同一手势累计 3 次命中才切换（`unknown` 在 `keepMs` 内跳过），判不出保留 250ms | §12.1 的「手势偶尔串」「张开→剪刀手」 |
| 新手势 | 手枪（拇指+食指）、摇滚（食指+小指） | 扩展动作字典 |
| 手部朝向 | `orient.facing = front/edge`（掌宽/掌长） | 手掌侧对时手势本就不可靠；UI 用虚线边框明示「别信这个」 |
| 手指张开度 | `spread`：食指与小指指尖的扇开夹角 | 辅助信息，**不参与判定**（单靠它分不开「张开」和「并拢前伸」） |

**过程中修正的两个自己的错误**

1. `spread` 一开始算「相邻指尖距离均值」，但握拳和张开在合成手上结果相同（都是 0.285）——
   说明它量的是手指**伸没伸**，不是**张没张**。改成最外侧两指的扇开夹角。
2. 第一次改完仍失败（open 27° < fist 41°），原因是我的合成「握拳」把弯曲指尖画到了两侧外扩。
   真实握拳是蜷进掌心。改的是**测试数据**，不是算法——这一点必须分清楚，否则会把算法改坏去迁就坏数据。

**实测**

- 逻辑单测 **78 → 111**（+33）：3D 信号 9 项、手在头部 4 项（含走路前摆反例）、双手高举 3 项、
  手势去抖 8 项、手枪/摇滚/朝向/张开度 9 项（当前 180 逻辑 + 257 评估器，见 §13.2.1）
- 叉腰相关的旧测试**改了而非删了**：原先「两腕贴髋 → 叉腰」的合成骨架肘部贴身体，本来就该判不成叉腰，
  现在拆成「自然下垂 → 不算」和「腕贴髋 + 肘外张 → 算」两条
- 页面实测（无头 Chrome）：`has_world: true`、`elev_torso_L=122.9` / `R=174`、
  `reach_head_L=0.57`，姿态「站立」，零 JS 错误
- 手在头部误报修复：初次接入时这段行走视频 `handAtHead=true`（腕到鼻尖 0.57·scale，低于 0.85 阈值），
  收紧到 0.55 并加「腕不低于肩」后回到 `false`
- 布局：新增了两行信号和一列手臂动作，1440×900 一度撑到 957px（1 张卡被截断）。
  手臂网格改 3 列、压缩三处间距后回到 **900px 零滚动**

**仍然是空的**

- 没有任何实拍素材验证过这些新信号。`elev_torso < 75°` 判举手、`reach_head < 0.55` 判手在头部，
  这两个数都是量级估计，必须用 A 阶段的数据替换
- 遮挡（手插口袋、被身体挡住）仍只做了「可见性 < 0.3 → 给 NaN」这一层
- 手部精细动作（拧、插、拔）依旧不在能力范围内，需要物体检测

### 12.7 拿取与手臂扩展（2026-10-29）

**新增的原语：`PhaseSequence`（PLAN §5.2 里列了但一直没实现的 `sequence`）**

`Hold` 只知道持续时长，`RepCounter` 只知道上下穿越。「拿取」是有序多阶段
（伸手 → 合手），两个 Hold 串联无法表达「先后」，也拦不住「握着手不动」的连发。
`PhaseSequence` 加了三个必要状态：`started`（当前阶段真的被观察到过）、
`maxPhaseMs`（超时复位）、`done`（完成后闭锁，必须回到第一阶段才能再计）。

写这段时踩了自己的两个坑，都记在测试里：
- 第一版没有 `started`：「手本来就是握着的」直接凑满阶段，站着不动也能计拿取
- 第一版没有 `done`：握住手不放，每帧都完成一次，5 帧计了 5 次

**新增信号**

| 信号 | 用途 | 实测注意 |
|---|---|---|
| `extend_L/R` | 伸手/指向/拿取的判据（`reach > 1.25` 且 `elev > 30°`） | — |
| `azimuth_L/R` | 3D 水平方位角，区分前平举 / 侧平举 | **必须配「抬臂角 ∈ (60°,120°)」门控**：自然下垂时水平分量≈0，方位角全是噪声。实测走路视频里没门控时 `armFront` 恒为 true |

**新增动作**

| 动作 | 判据 | 依赖手部模型 |
|---|---|---|
| 伸手 `reaching` | 臂伸出 + 手张开 | 是 |
| 持物 `carrying` | 手闭合 + 臂未伸出 | 是 |
| 指向 `pointing` | 臂伸出 + 朝向接近水平 | 是 |
| 前平举 `armFront` | 抬臂角 ≈90° + 方位角 <35° | 否（需要 world） |
| 侧平举 `armSide` | 抬臂角 ≈90° + 方位角 >55° | 否（需要 world） |
| 拿取 `grasp`（计数） | `PhaseSequence(['reach','grasp'])` | 是 |

**手部缺失时一律不判**（`reaching`/`carrying`/`pointing`/`grasp` 恒 false）。
这是刻意降级：姿态层给不了手的开合，拿姿态去猜会把「手没检出」全判成「伸着空手」。

**主循环顺序改了**：手部检测从「动作判定之后」提前到之前，因为动作层现在要吃手的开合状态。
手部模型失败仍然不影响姿态判定。

**实测**

- 逻辑单测 **111 → 146**（+35）：拿取状态机 9 项、`PhaseSequence` 7 项、平举方位 5 项、扩展动作 14 项
  （R3 落地后当前 180 项，见 §13.2.1）
- 页面实测：走路视频 `reaching/carrying/pointing/armFront/armSide` 全为 false，无 JS 错误
- 布局：手臂从 7 个增到 12 个、计数从 3 增到 4，3 列布局把页面撑到 928px；
  改 4 列 + 压缩内距后回到 **900px 零滚动**
- 评估器：`FLAG_IDS` 从 `ARM_ACTIONS` 派生后自动含新动作；`REP_IDS` 补 `grasp`

**边界（必须承认）**

这套东西识别的是**「拿取的动作形态」**，不是**「拿到了什么」**。
它不知道手里有没有东西、拿的是杯子还是螺丝刀——那需要物体检测，
属于 PLAN §1.3 划出的另一条线。演示时要说清楚，否则会被当成「识别物体」。

### 12.4 验收口径（和 §8 一致，但要按动作拆开）

- 每个动作单独报 recall / precision，不报总体准确率（总体准确率会被容易的动作稀释）
- 计数类报"每 20 次的误差"（目标 ≤ 1）
- 同时报跨机位退化（正面 vs 侧面差多少）
- 报告里必须带混淆矩阵和失败样本截图，否则看不出"到底是哪种情况错"

### 12.5 风险

- **别把视角问题当算法问题**：动作判不准时，先确认人是否完整入画、手是否被挡、光照是否够，再改代码
- **别急着上序列模型**：E 阶段的前提是 A/B/C 都做过且仍不达标。上来就训 ST-GCN，标数据两周、调参两周，
  最后可能还不如把阈值拟合对
- **个人校准会牺牲"开箱即用"**：校准后对本人更准，对陌生人反而更差。要做成可选，默认用通用阈值

---


---

## 14. 多人与物体检测（2026-11-02 落地）

> 本节按"文档维护"约定写在同一份文件里。目标：把方向从"通用单人姿态"往工业合规拉近一层
> （`docs/multi-and-objects.md` 是实现说明）。

### 14.1 做了什么

| 模块 | 文件 | 说明 |
|---|---|---|
| 跟踪 | `web/js/track.js` | IoU（≥0.25）为主、中心距离（≤0.6×身高）兜底、身高校验 0.6~1.67、全局贪心匹配、丢失 1.5s 后换新 id |
| 每人流水线 | `web/js/multi.js` | `track_id → 一对独立 SignalEngine/ActionEngine`；缺席 >1s 重建状态机；手部按腕点距离归属 |
| 多人推理 | `web/js/pose.js` | 新增 IMAGE 模式多人实例（VIDEO 模式只回 1 人），`detConf` 默认 0.3 |
| 物体检测 | `web/js/objects.js` | MediaPipe ObjectDetector 适配层；建后自检、GPU→CPU 自动降级；标签只取模型 label map |
| PPE | `web/js/ppe.js` | 头部/腕部区域 + 检测框归属 + 持时门槛；`unknown` 不判违规、手套默认只报疑似 |
| 场景档 | `web/profiles/safety.json` | 多人 3 + 物体 + PPE；开关本身也由 profile 声明，切档即生效 |
| 契约 | `pushLog()` | 每帧新增 `verdicts` / `objects`，老字段不变（评估器零改动） |

### 14.2 实测（本机无头 Chrome，双人样例 data/pose-test-two.webm 470×540/3s）

| 项 | 数字 / 结论 |
|---|---|
| VIDEO 模式 `numPoses=2` | 恒 1 人 → 多人必须走 IMAGE 模式 |
| IMAGE 模式 `numPoses=3`，detConf 0.5 | 1 人（远处那人被置信度过滤） |
| IMAGE 模式 `numPoses=3`，detConf 0.3 | 2 人（CPU 与 GPU 一致） |
| 跟踪 | 双人视频稳定 2 条轨迹、2 条独立判定；单人截图仍只 1 条 |
| 物体检测 | EfficientDet-Lite0 在该帧检出 4 个框（person / bus） |
| PPE | COCO 模型下全部 `unknown`（护栏生效，未把"没这个类别"判成"没戴"） |
| 测试 | `multi-test` 48 项、`headless-multi` 17 项；总回归 619 项 + `headless-check` 全绿 |

### 14.3 两个必须记住的坑

1. **物体检测的 GPU delegate 会 trap**：efficientdet_lite0 在 GPU 上 `createFromOptions` 成功、
   首次推理抛 `divide by zero`，且**污染整个 wasm 运行时**（之后建任何实例都挂）。所以
   `perception.objects.delegate` 默认 CPU，并在建好后用纯黑小图自检一次。
2. **多人 detConf 不能用单人道的 0.5**：同一张三人图，0.5 只回 1 人、0.3 回 2 人。

### 14.4 路线表的变化

- **R10（多人跟踪）**：不再是"可选项、最后做"。跟踪 + 每人流水线已落地，但用的是 IoU/中心距离贪心，
  不是 ByteTrack；3 人以上、交叉遮挡、长期 re-id 都没验。剩下的部分是"量化 id 稳定性"。
- 新增 **R11（PPE 数据与模型）**：训练/微调 helmet+head+glove 检测器，采集覆盖昼夜/逆光/工装变化，
  验收按事件 recall/precision 与班次误报（不用 mAP）。依赖 R2 的采集协议扩展。
- **R9（Python 引擎）** 的优先级没变，但多了一条约束：多人 + PPE 的判定现在有三份状态机
  （跟踪、每人流水线、PPE 持时），移植到服务端时必须一起搬，不能只搬 `signals.js`。

### 14.5 未验证（必须写清楚）

- 没有任何工地/车间素材；PPE 准确率是 **0 个数字**，目前只有逻辑单测。
- 多人速度：多人 + 手部 + 物体同时开时无头环境约 3~6 fps（IMAGE 模式无模型内跟踪，
  帧率不足会加大 id 抖动）。真机要自己看 DevTools。
- 多人 + PPE 的评估口径（按 track 的 recall/precision、跨机位退化）还没接进 `evaluate.mjs`。
- 手部 ROI 补检只对主目标做，其余人的手来自整帧检测。

---

## 15. 开源验证素材（2026-11-04）

目标：在没有人出镜之前，先用公开数据把"多人 + 物体检测"这条链路放到真实画面上跑一次。
明细见 `docs/open-datasets.md`，下载脚本 `scripts/fetch-eval-data.py`（可复现，写 MANIFEST.json）。

### 15.1 下了什么（84MB，eval-data/open/，不进 git）

| 数据集 | 许可 | 取了什么 |
|---|---|---|
| Lekim89/MOT17 | CC BY-NC-SA 3.0（**非商用**） | 两条序列各 300 帧 → 合成 1080p mp4 + gt.txt |
| Chapian/PPE_detection | Roboflow（多为 CC BY 4.0） | 100 图 + 100 YOLO 标注（9 类，含 **gloves / no_gloves**） |
| phat06/Safety-helmet-dataset | **MIT** | 均匀抽 40 图 + 标注 |
| vikasaarna/roboflow-construction-ppe | **MIT** | 均匀抽 40 图 |

gated 未能自动下的（值得人工申请）：IITU Safety-Helmet（CC BY 4.0，无人机 3~15m、0/45/90°、夜间）、
Aerial-PPE-Construction-Safety（CC BY-NC-ND）。

### 15.2 实测（safety 档：多人 3 + 物体检测）

| 素材 | 帧 | 人数 max/中位 | 轨迹 max | 框 max/中位 | fps |
|---|---|---|---|---|---|
| MOT17-02（拥挤街景 1080p） | 53 | 3 / 1 | 5 | 8 / 5 | 4.5 |
| MOT17-05（俯拍广场 1080p） | 55 | 2 / 1 | 5 | 7 / 4 | 3.7 |

结论：**多人链路在真实多人视频上成立**（人进人出时 id 没有塌成 1 条），物体检测出框正常。
fps 3.7~5.2 是无头环境 + 三种模型同开的结果，真机需自测。

### 15.3 素材暴露并修掉的 3 个真 bug

1. 图片输入 + 多人：多人模型只在视频主循环里懒加载，图片路径未触发 → `detectMultiImage` 抛
   "not ready" → 整张图零判定（UI 只显示"图片分析失败"）。修法：`useImageSource` 里先 ensure。
2. 图片的物体检测用错模式：检测器建在 VIDEO 模式，图片路径调 `detectObjectsImage`（IMAGE 专用）→
   抛错被 `catch {}` 静默吞掉，永远 0 框。修法：改用 `detectObjectsVideo(img, ts)`。
3. 图片路径没把框写回 `lastObjects`，`state.objects` 恒为 0，无头检查看不到。

### 15.4 仍然没有的

- **PPE 准确率仍是 0 个数字**：COCO 模型没有 helmet/glove 类别，现在只能证明"检测这条路能跑"。
  下一步是 R11（训 helmet/head/glove 检测器，四份数据都现成）。
- MOT17 的 gt 是**人框**，`evaluate.mjs` 的标注是"动作段"，中间还差一层帧级人框评估器。
- 动作类素材（弯腰/搬运/下蹲）没下：HF 上的 Kinetics 是 1.5GB/包 tar.gz，需要按类抽的解包脚本。

---


---

## 19. 2026-11-17 现状快照（全量代码审核时补记）

> §16/§17 是 2026-11-05 的计划与审核快照，之后又合入了 11-09 ~ 11-17 的改动。
> 本节只记录**当前代码实际状态**，避免把旧计划里的动作数/测试数当成现状。

### 19.1 动作注册表与测试

| 项 | 当前值（来源） |
|---|---|
| 姿态 | 5 个：`stand` / `sit` / `crouch` / `upper_upright` / `upper_lean`（`web/js/actions.js` 的 `ACTION_CATALOG`） |
| 手臂 | 11 个 `ARM_ACTIONS`：面板 7（operating / oil_sample / **drain_sample** / reach / carry / point / arm_raised）+ 上下文 1（near_equipment）+ 隐藏可标注 3（arms_open / both_up / hand_head）；已无 retired 条目（挥手/抱臂/叉腰/前平举/侧平举已整套删除，见 §22.8） |
| 计数 | 1 个 `REP_ACTIONS`：grasp（clap 已整套删除，见 §22.8） |
| 手势 | 8 种 + unknown 弃权（`web/js/handshape.js` 的 `SHAPE_LABELS`） |
| 回归 | `npm test` **1784 项全绿**（23 个套件，2026-12-22 实测；历史上的 1152 项 / 16 套件是 §19 快照值，1777/1779 是 12-03、1772 是 12-07、1775 是 12-18 的值，别再当现状） |
| 页面级 | `headless-check` / `headless-multi`（23 项）/ `headless-pose-switch`（11 项）需要 serve.py；`runs/`、`eval-data/`、`web/models/` 不进 git |

### 19.2 11-09 ~ 11-17 已落地

- **多人逐 track 评估**：`evaluate.mjs` 的 `replayMulti`、`label.track`（uid 优先）、
  手势按 track 归属；导出 `persons[]` 全量、`verdicts[]` 带 `hands` / `track_uid`。
- **PPE 事件评估**：独立 `web/test/ppe-eval.mjs`（多 track、unknown 弃权、误报/小时、
  `track_uid` 绑定），没有并进 `evaluate.mjs` 主报告；`requirePositive` 窗口化
  （`positiveWindowMs` / `minPositive`）已落地。
- **设备检测器**：panel/valve/gauge ONNX 接入 `operating`；`equipment.js` 做框的时序确认
  （`boxMinHits` / `boxMaxAgeMs`）、`boxRequireInRoi`、`validateParams()` 校验
  `boxMaxAgeMs >= intervalMs + 300`；训练/导出/验收见 `docs/equipment-detector.md`。
- **fail-closed 默认档（2026-11-16）**：`refuel-equipment.json` /
  `refuel-equipment-strict.json` 设 `equipmentFallbackRoi=false`；8 段硬负例
  `operating` 误报从 6/8 段降到 0/8。`refuel-equipment-oilsample.json` 仍保留 fallback=true
  （同集演示用），换机位部署前应改 false。
- **油样取样 `oil_sample`**：信号层 `signals.arm.sampling` + 1s 保持窗；公开近景素材上召回 0/4，
  原因与限制见 `docs/signals.md` §三·六。
- **确定性回放**：`scripts/deterministic-replay.mjs`（`?det=1` + 媒体时间 ts + 固定 seek），
  同一素材两次回放逐帧 sha256 一致；`confirmRate` 口径改为 `confirmedWithRawFrames/rawFrames`。
- **切片与整段识别**：`scripts/slice-video.py`、`scripts/clip-recognition.mjs`、
  `scripts/pose-screenshots.mjs`；R1–R11 审查修复已合入（审核报告已删除，细节见提交历史）。
- **新素材接入文档**：`docs/annotation-kit.md`（ROI 重画、接触表、operating/near_equipment 标注口径）。
- **人物有效性门（2026-11-17 工作区改动）**：`perception.personGate` 默认开。低清晰度特写里
  「手 + 取样管」被 MediaPipe 补成「人」时，用两道几何门剔除：bbox 过窄/躯干长超过框高/
  锚点可见性不足；以及鼻肩髋整体落在同一只手框里。缺 bbox/kp/手数据时 fail-open。
  阈值来自 4 段真实人物 + light_tube 误检的对比，换机位需复核；profile 可写
  `perception.personGate.enabled=false` 关闭。纯函数单测在 `geometry-test` [10]。
- **接手轮（2026-11-17 晚）**：
  - 整帧手部左右侧改由姿态腕点决定（`assignHands` / `completeHands`），原始值留
    `handedness_raw`，导出带 `side_from`；真实素材 95 只手中有 44 只的 MediaPipe
    handedness 与最近腕点相反（22 只左右腕距离差 <10px，属歧义区）。同一份 563 帧
    refuel 素材改前/改后 operating、nearEquipment 指标逐项不变。
  - 姿态估计器加创建代次（`slot.js`）：并发切模型时旧实例自我释放并报 superseded，
    `initEstimator` 不再把「被新请求取代」当加载失败；新增页面级
    `headless-pose-switch`（11 项）与纯函数 `slot-test`（22 项）。
  - 导出 meta 保留本段记录用过的物体检测器指纹（`lastObjectMeta`），检测器自动失败/
    关闭后不再丢 `modelHash` / `labelsHash`；`headless-multi` 新增断言。
  - `signals.grasp.releaseMs` 落地为 `PhaseSequence` 的闭锁解除时长（默认 200ms）；
    `signals.ppe.gloveHand.fallbackWrist=false` 落地为「不拿腕点方框冒充手套区域，
    报告 unknown/no_hand」；删除无消费方的 `actions.holds.handChest`。
  - 删除预留键 `perception.objects.roi.*`、`perception.multi.tileMode`、
    `signals.ppe.assignment`：没有消费方的配置项比报错更难查，等实现时再加回并补测试。
  - `safety.json` / `safety-ppe.json` 的 `maxLostMs=2000` 完成 MOT17 慢放 A/B
    （0.4x、15fps、六序列 1324 帧）：ID 切换 73/787 vs 1500 的 87/808，
    TopK 召回 19.1% vs 19.4%，保留 2000 并在 profile note 写明理由。

### 19.3 仍然是阻塞项（没有实拍数字）

- 动作/手势的实拍 recall/precision：仍为 0 个数字；采集要求见 `docs/data-collection.md`。
- R4 的 `--fit-out` / `--loso` / `--resample` 只有工具，没有实拍拟合结果。
- R11-2（640 + 头部 ROI）、R13-4~R13-9、R12-3~R12-7 未开工。
- 多人 + PPE 事件的主报告合并、`linkAcrossIds`（跨 `track_id` 继承 PPE 计时）未实现。
- 无消费方的参数键与预留键已在接手轮清理（`handChest` 删除；`releaseMs` / `fallbackWrist`
  实现；`objects.roi` / `tileMode` / `ppe.assignment` 删除）。profile 若仍写这些键不会再生效，
  需要时按实现补回并配测试。
- `headless-ppe-onnx` 仍受本机缺 `eval-data/ppe-yolo/images/val` 阻塞；`npm run shots` 与
  `mot17-eval` 在接手轮各跑过（mot17 仅用于 maxLostMs A/B，结果见 §19.2）。

### 19.4 审核记录的去向

审核/接手报告（`docs/code-review-*.md`、`docs/round2-*.md`）已在 2026-11-26 清理，
结论按「已修 / 未处理」并入本节：

- 2026-11-12、p0-p1-2026-11-12、drain-sample-2026-11-18、2026-11-26 的发现已全部修复，
  细节见代码、测试与提交历史；
- 2026-11-17 的 C3~C8 处理结果见 §19.2，未处理项见 §19.3；
- 2026-11-20 的 U-1~U-7（未验证的代码观察）见 §19.5；
- 2026-11-26 的设计风险（3D yaw 未平滑、crouch 腿竖直比按 2D 标定、低帧率下的 keepMs）
  已写进 `docs/signals.md` 对应小节。

### 19.5 迁移：2026-11-20 审核的未验证代码观察

原 `docs/code-review-2026-11-20.md` 已删除。下面 7 条当时**没有下结论**，后续轮次也未复核；
动之前先按当前代码确认是否仍成立（不能直接当 bug 清单）。行号是审核当时的位置。

| # | 位置 | 观察 |
|---|---|---|
| U-1 | `scripts/deterministic-replay.mjs:190` | 用已弃用的 `Page.setDownloadBehavior` 且 `.catch(()=>{})`；若 Chrome 不再支持，导出落默认目录，30s 后只报「没拿到 JSONL」。`clip-recognition` 用的是 `Browser.setDownloadBehavior` |
| U-2 | `scripts/slice-video.py:157` | 依赖 seek 后的 `CAP_PROP_POS_MSEC`；个别容器恒 0 时会写满到文件尾（有 `written==0` 守卫，没有上限守卫） |
| U-3 | `web/test/mot17-eval.mjs:239` | `seqinfo.ini` 缺失时 `imageSize` 为 0×0，gt 裁剪被静默关闭 |
| U-4 | `web/test/cdp.mjs` | WebSocket 断开/浏览器崩溃时 `CDP.send` 的 Promise 可能永不 settle，脚本挂起 |
| U-5 | `web/test/signal-compare.mjs` | 无 `video_time` 或循环导出时按 `t0 + sec*1000` 取样，录制起点不在 0s 时区间整体偏移 |
| U-6 | `web/js/geometry.js:404` | `drawMinTorsoDrop=0` 在俯拍/深弯腰（髋高于肩）时会隐藏真人骨架；文档只讨论了误检，未覆盖这种机位 |
| U-7 | `web/js/signals.js` head | `use3d` 实际依赖 `signals.world.enabled`；两者不一致时静默退回 2D，`validateParams` 不提示 |

### 19.6 2026-11-26 蹲下姿态误报（背身 + 下半身被设备挡住）

用户反馈：工人背对相机站着（只拍到上半身）时多出一副蹲姿骨架。定位结果与处理：

- **根因**：下半身被设备挡住/出画时，Pose 会把腿「折进躯干」——膝落到髋上方
  0.33~0.58 个躯干长、踝悬在腰线附近；2D 膝角、`leg_vertical_pick`、`hip_knee_drop`
  都是同一批坏点，world 3D 也跟着拟合成一致的「蹲姿」，于是判据全部成立。
- **修复**：新增 `knee_above_hip_pick`（看 `leg_vertical_pick` 那条腿）与 `legs_trusted`，
  门槛 `signals.legs.kneeAboveHipMax=0.3`；`legs_trusted=false` 时蹲下/站/坐都不吃腿信号、
  `legs_visible=false`（退回上半身推断），界面 `drawSkeleton` 不再画该帧髋以下的骨架。
- **验证**：`runs/b787-jar-demo-2026-11-26-r2` 回放，修复前 9 帧 `crouch`（316.16–316.89s）
  → 修复后 0 帧、同段 `upper_upright`；`transformer-crouch-seg2.jsonl` 真蹲 17 帧不变。
  `crouch-test` 23→33 项、新增 `draw-test` 9 项，`npm test` 1511 项全绿。
- **仍然没有的数字**：① 真蹲被误弃权（`knee_above_hip_pick > 0.3` 的真蹲）没有段级真值，
  低机位素材要重标；② 遮挡场景只验证了 1 段本机素材；③ 阈值 0.3 来自「伪 0.33~0.58 /
  真蹲 ≤0」这一组实测，不是甲方机位拟合值。

### 19.7 2026-12-01 评估器补全（验证后的缺口修复）

一轮「评估器完整程度」验证（`npm run eval` / `--fit` / `--loso` / `--resample` /
`--compare` / `--sweep` / `--baseline` / `--timeline` / `--autolabel` / `npm run accuracy`）
确认工具链功能齐全，并补了 4 处会误导结果的地方：

- **`drainSample` 失败信号映射**：`SIGNALS_FOR` 补 `elev_L/R / hands_close / knee / uprightness`。
  此前它不在映射里，失败区间会回退到 `uprightness/knee`，看不到「手没放低/没靠拢」。
- **`--fit-out` 空结果告警**：分位桶够样本但没有 v1 映射可翻译时（当前试点只剩
  `operating` / `near_equipment`），写出 `params: {}` 会同时打印警告并在报告里列出，
  不再看起来像「拟合成功」。
- **`--resample` 源帧率告警**：报告新增每段源帧率；目标 fps 高于源帧率时按帧率归并告警
  （5 fps 素材跑 15 fps 等同原始数据）。
- **空分组不渲染**：有素材但没有可评估动作的机位/受试不再输出空表，逐段明细仍保留。

测试：`eval-test` 338 → **349**、`manifest-test` 27 → **28**，README / `npm test` 合计 1511 → **1523**。
实拍数字没有变化：仍是 `operating` 3TP/3FN/3FP、`near_equipment` 3/3/1，n=6；
`--loso` 仍缺 `subject`，手势/计数/头部/PPE/手部关键点仍无实拍标注（见 §19.3）。

### 19.8 2026-12-01 评估器代码审查（§20）第一轮

按 §20.4 的 A/C/D/E/H 维度做了代码走读 + 故障注入 + 不变量测试，修掉 4 类会「静默变绿或
把标注错误算到模型头上」的问题：

- **起点晚于终点**：`resolveRange` 原来原样返回 `[start,end]`，区间永远不命中——正例记 FN、
  反例自动通过。现在三种时间写法（`startSec` / `start` / `startFrame`）都直接报错并指出段，
  退出码 1（标注错误，不是漏判）。
- **0 帧 / 坏文件不再当 0 样本**：`evaluate.mjs` 对「有 labels 但帧为 0」「目录里没有可评估
  动作段（含只有 `head`/`ppe` 辅助段）」报错；共享的 `frame-io.loadFrames` 对空文件、坏 JSONL
  行（带行号）报错，不再静默丢行/返回空数组（headpose/PPE/手部关键点/自动标注/信号对比同受益）。
  单帧 JSON 记录也能读（原先把顶层 `kp_format` 当必要条件，真实导出的帧没有该字段）。
- **空 baseline 判失败**：`summary: []` 或全是无效行时不再「没下降就算过」，报告列为
  「baseline 为空」。
- **手势门槛只看 gesture 段**：只有 `none` 段窗口里的手势误报时不再空跑成绿，报「缺少数据」。
- **页面 vs 离线逐帧对账（§20.4 B）**：新增 `scripts/replay-consistency.mjs`，读导出里的
  `actions` 快照与 `evaluate.replay()` 逐帧比较。2026-12-01 实测 15s/150 帧的
  `pilot-panel` 确定性回放：`kp_world` 只存 1cm（`r2`）时 `handAtHead` 有 7 帧不一致——
  骨长守卫在边界帧把可用的臂判成 `bone_blocked`，Hold 输出滞后；世界坐标改存毫米（`r3`）后
  posture / 全部 flags / reps **逐帧一致**。导出精度变化已写进 `docs/frame-schema.md`。
- 附带：CLI 补全 `--max-drop` / `--profile` / `--report` / `--json` / `--quiet` 的用法说明；
  `--max-drop` 值域 0~1；`--dir` 与 `--input`、`--labels` 与 `--dir`、`--autolabel` 与
  `--timeline` 互斥；`--fit` 没有分位数据时不渲染空表。

测试：`eval-test` 349 → **392**（输入矩阵、标注错误、空 baseline/空手势段、CLI 参数组合退出码、
TP+FN/FP 归因/Wilson 不变量、frame-io 坏行）；`manifest-test` 28 → **33**（CLI 退出码 0/1/2）；
`npm test` 1523 → **1571** 全绿。对账工具不进 `npm test`（需要浏览器与导出素材）。
实拍数字没有变化（仍见 §19.3）。

本轮**未做**（留给 §20 后续）：B 的多人 / 背身挡腿等多段对账（只做了单人一段 15s）、
G 大文件/深目录/符号链接与 3345 行拆分评估、独立评估器（PPE/头部/手部关键点）的逐项走读
（只覆盖了共用 `frame-io` 的读取边界）。

**P2 记录（本轮不改）**：① baseline 只检查当前行相对基线的下降，不检查「基线有、当前没有」
的动作（整段消失不会判失败）；② `--dir` 非递归时无 labels 的帧只告警跳过，不进入报告；
③ 报告头「素材 N 段」是已标注段数，而帧总数包含未标注素材；④ 多人导出的 `--timeline` /
`--autolabel` 走主目标扁平时间线，不逐 track；⑤ `--every` 非数字静默按 1 处理；
⑥ `evaluate.mjs` 3345 行拆分未做（需先落快照回归，单独 refactor 提交；第二轮末尾已完成，见 §19.9）。

### 19.9 评估器审查第二轮（2026-12-01）：多人/背身对账、性能与拆分评估

**B 页面 vs 离线（补多人 / 背身挡腿）**

- **多人**：`safety` 档 + `data/pose-test-two.webm`（3s / 30 帧、2 人）确定性回放，
  逐 `verdicts[]` 对各自 track 时间线：**60 人帧 0 差异**；对账工具已支持 multi
  （不再只比顶层主目标）。
- **背身挡腿**：`runs/b787_jar-04m47s-06m01s.mp4` 的 20–40s、10fps、200 帧，
  122 个可比较帧；posture / 聚合 flags / reps 全一致，仅 **1 帧** `handAtHead`
  边界不同——世界坐标存毫米后，骨长守卫（容差 20%）在个别帧仍可能因量化翻转，
  再经 350ms Hold 放大成 1 帧。它不影响段级指标（正例看 overlap，不看单帧时长），
  也再次说明「逐帧完全相等」不是导出的保证；继续提高精度只能减少、不能消除，暂不做。
- 对账口径写进 `docs/eval.md`「页面 vs 离线逐帧对账」。

**G 性能 / 健壮性**

- 新增 `scripts/eval-bench.mjs`（`--frames/--persons/--segments`）。本机实测（Node 24 / Windows）：
  - 单人 **20000 帧**：replay 411ms、evaluateClip 112ms、汇总/矩阵 31ms、报告 2ms，合计 **557ms**；
    heap 14.5 → 170MB，RSS 301MB。
  - 多人 **6000 帧 × 2 人**：合计 **366ms**（replay 285ms），heap 86 → 107MB，RSS 224MB。
  - `--sweep`（基准 + 4 变体）约 2.1s；LOSO 每折重放全部素材，5 折约 2.1s + 每折拟合。
  - 结论：导出上限内本地完全跑得动，暂不需要 timeline 缓存；真正贵的是浏览器导出，不是离线复算。
- 深目录：20 层、中文 / 空格 / 长目录名，递归扫描正常配对。符号链接 / junction 目录不遍历
  （`Dirent.isDirectory()` 为 false），不会重复计数；要跟随链接需加环检测，暂不做。
- 未测：非 UTF-8 文件、>20000 帧的超长 JSONL（导出本身会截断）、连续多次 sweep/LOSO 的内存累计。

**拆分（已执行，2026-12-01 第三轮）**

- 前置快照回归 `eval-test [37]`（summary / 混淆 / 共现 / 手势 / 时延）已落；
  拆分前后 `npm test` **1572 全绿**、快照逐字节一致。
- 结果（行数）：`evaluate.mjs` **595**（CLI + 公共 re-export）、`eval/input.mjs` 303、
  `eval/replay.mjs` 304、`eval/metrics.mjs` 1072、`eval/fit.mjs` 287、
  `eval/gates.mjs` 288、`eval/report.mjs` 643。
- 公共 API 不变：`evaluate.mjs` 原样 re-export 原来的 35 个函数/常量，
  `eval-test` / `autolabel` / `accuracy-report` / `scripts` 的导入路径未改。
- 依赖方向单向：input、replay 独立；metrics → replay；fit → metrics / replay；
  gates → metrics；report → gates / metrics / replay；evaluate → 全部。没有循环。
- metrics 仍 1072 行（手势 / 混淆 / 分组 / 时延都在里面），暂不再拆：
  没有第二个消费方，继续拆只会增加导入跳转。
- 本轮是纯搬移，不改阈值、不改报告字段；未单独 commit（与第一/二轮改动同一工作区）。

测试：`eval-test` 392 → **393**、`npm test` 1571 → **1572**（快照回归 1 项）。

> 本节随 11-27 分支并入；原编号 §19.6–§19.8 与 12-01 轮次的 §19.6–§19.9 冲突，合并时顺延为 §19.10–§19.12。
### 19.10 2026-11-27 遮挡 / 背身 / 上半身 / hands-only 一轮

> 目标：改善「背对相机 / 被遮挡 / 丢点 / 画面里只有手或只有上半身」时的处理路径。
> **只验证行为与单测，不宣称准确率提升**；全部是代码与合成单测，没有实拍真值，
> 下面的「准确率」仍应按 README 的口径理解为 0 个数字。

| 改动 | 位置 | 行为 |
|---|---|---|
| 肩线不可用时退回髋线 | `web/js/bodyfacing.js` | 一侧肩被挡/贴边而双髋可信时，用左髋→右髋判正/背/侧对；3D 优先，2D 需有尺度；置信 ×0.8；髋点可见性须 ≥`max(visMin, hipVisMin)`（默认 0.4，与 `minTorsoVis` 对齐）；`landmark`/`hip_ratio`/`hip_line` 进导出；两条线都不可用才 `unknown` |
| 3D yaw 圆周平滑 | `bodyfacing.js` / `signals.js` | 单位向量 (cos,sin) 的 200ms 指数平滑，`yaw_smooth` 用于 `azimuth_body`；`yaw` 仍导出原始值；±180° 环绕不再被当成 358° 跳变 |
| 骨长约束外推 | `signals.js` `KpFilter` | 腕/肘/膝/踝被挡 ≤300ms 时，外推点被夹回「父关节当前可信位置 + 最后骨长」的 0.6~1.5 倍圆环；**上肢末端抬到 visMin 进入角度/手臂信号，下肢保持低可见度**；父关节不可见则不约束 |
| 尺度锚点保持 | `signals.js` | 髋刚离开画面 ≤`scaleHoldMs`（800ms）沿用本人最后一次躯干长，之后才用肩宽×1.4；新增 `scale_source` 导出 |
| hands-only | `app.js` / `params.js` / `multi.js` | 姿态 0 人时仍跑整帧手部，帧级 `hands[]` + `hands_only=true`，只显示/导出、不判动作；手势稳定器与 track 0 隔离；**静态图片用 `classifyHandsByTrackSettled` 推进 12 帧**（否则 streak=3 恒为 unknown）；`perception.handsOnly.enabled` 可关 |
| 参数校验 | `params.js` | `occlusion.boneConstraint.enabled` 布尔 + 值域、`scaleHoldMs >= 0`、`bodyFacing.hipVisMin`/`yawSmoothMs` 值域、`perception.handsOnly.enabled` 布尔，加载期报错 |

测试：`npm test` 全绿（**1554 项**：`结果：` 口径 1497 + headpose 角度评估 14 / PPE 评估 25 /
手部关键点 18 三个 self-test；其中 logic 366、bodyfacing 76、multi 143）。新增断言覆盖
骨长约束的夹取与方向、**上肢抬可见度进入 reach、下肢保持 fail-closed**、**有历史时遮挡角度
不沿用旧值**、父关节不可见退路、三种尺度锚点、yaw 环绕/断档/关闭、髋线退回与 `hipVisMin`、
**静态图手势 1 次 vs 12 次更新**、朝向证据来源文案、新参数值域。页面级：`headless-multi` **23/23**、
`headless-check` 通过（零 JS 异常）。
本 worktree 需要先有 `web/vendor`/`web/models`（gitignore；本轮从主工作区复制）。
hands-only 没有「只有手」的页面级素材，静态收敛由 `multi-test` 的纯函数断言覆盖。

**code review 修复（2026-11-27）**：本轮先做了一轮 diff 审查，确认并修复 6 条：
①骨长约束原本因低可见度不进入任何信号（现上肢抬到 `visMin`）；②hands-only 静态图手势恒为
unknown（现 settle 12 帧）；③朝向徽标忽略 `landmark`；④髋线阈值 0.3 与信号层 0.4 不一致；
⑤`boneConstraint.enabled` 未做布尔校验；⑥审查补测时发现 `angles` 的 2D 分支只看
`Number.isFinite(a2)`，而 `OneEuro.filter(NaN)` 返回 xPrev，导致有历史时遮挡仍沿用上一帧
膝角（现加 `ok2d` 门控）。

未验证 / 仍是阻塞：没有实拍素材，骨长容差、`scaleHoldMs`、`yawSmoothMs` 都是几何量级；
hands-only 的识别率与侧别正确率未知；髋线在衣服宽松/髋点漂移时的置信度折扣没有数据支撑。

### 19.11 2026-11-27 续轮：上半身宽框 + 伪人剔除后的 hands-only

> 在 §19.10 基础上继续。目标仍是「背身 / 遮挡 / 丢点 / 只有手或上半身」，本轮只动了
> 上半身姿态的几何门与 hands-only 的落点；**没有新增准确率数字**（仍无段级真值）。

**1. 上半身宽框不再一票否决（`signals.upperBody.wideMinUpright=0.2`）**

- 问题：`upperBody.minAspect=0.9`（高/宽）会把手臂张开、背身手肘外张、伏在设备上作业的
  真实上半身整段判成 `posture=null`。本机真实导出回放：b787 面板 270/730 个「肩+髋可见」
  帧、变压器片段 126/183 帧被这道门挡掉，其中 79%/78% 的躯干直立度 >0.2（伏身作业）。
- 改法：`uprightBox = 高/宽 ≥ minAspect || uprightness > wideMinUpright`；
  `near_equipment` 的上下文门继续用严格框形（`uprightBoxStrict`），行为不变。
  宽框 + 躯干接近水平/倒置（`uprightness ≤ 0.2`）仍判 `upper_body=false`——
  这是「手+设备特写被凑成人」的几何特征（伪人 220×147 那类）。
- 回放对比（同一批导出、只换这一个参数；`runs/compare-upper.mjs`，脚本不入 git）：

  | 素材 | `null` | `upper_lean` | `upper_upright` | `crouch` |
  |---|---|---|---|---|
  | transformer-crouch-seg2 | 160 → **42** | 11 → **129** | 0 → 0 | 12 → 12 |
  | real-xfmr | 251 → **187** | 7 → **62** | 11 → 20 | 4 → 4 |
  | b787-jar（295–365s） | 496 → 487 | 38 → 47 | 187 → 187 | 9 → 9 |
  | real-b787 | 28 → 25 | 0 → 3 | 66 → 66 | 0 → 0 |
  | oilsample / light_tube 误检素材 | 不动 | **+2 / +0** | 不动 | 不动 |

  说明：`upper_lean` 是**上半身推断**（0<直立度≤0.75），不代表站/坐；伏身作业是否应标
  「上半身前倾」需要人工段级标注才能回答。b787 剩余 239 个宽框帧的直立度 ≤0（躯干
  水平/倒置），本轮**刻意不判**（可能是躺卧或髋点漂移）。

**2. 伪人被剔除后回退 hands-only**

- 问题：姿态把「手 + 取样管」凑成一个人时，手部包含门会剔除这个伪人，但按归属一起删掉的
  手也消失了，页面显示「未检出人体」，而手部模型其实检出了手。
- 改法：主循环在门前保存整帧手；若剔除后一个判定人都不剩且 `perception.handsOnly` 开着，
  用**独立的**手势稳定器重新分类这批手，输出 `hands_only=true`。
  新增 `multi.js` 的 `classifyHandsOnly()`（归属一律忽略；侧别回到 `handedness_raw`，
  并清掉 `side/side_from`——伪人的腕点不能决定左右）。`multi-test` 新增断言：
  带被剔除 track 归属的手仍能分类、侧别回滚、side 字段清理、hands-only 稳定器与
  track 稳定器实例隔离。
- 边界：只在「一个人都不剩」时触发；还有真人时不把别人的手算成 hands-only。

**测试**：`npm test` **1554 项全绿**（logic 366、multi 143；新增：宽框+直立放行、
宽框+水平仍挡、`wideMinUpright` 收紧后重新挡住及其值域、hands-only 忽略归属/实例隔离）。
页面级：`headless-check` 通过（零 JS 异常）、`headless-multi` **23/23**。
新增页面级回归 `web/test/headless-handsonly.mjs`（`npm run check:handsonly`，**7/7 通过**）：
素材 `data/hand-only-pose-test.jpg` 是从 `pose-test.jpg` 裁出的左手特写（x 0–80 / y 400–520，
放大 3×），姿态模型 **0 人**、手部模型 **1 只**（open，score 0.96）；断言
`handsOnly=true`、手势不是 unknown、徽标「未检出人体 · 仅手部」、零 JS 异常。
**hands-only 的无人路径端到端可用**。伪人被手部门剔除后的回退仍只由 `multi-test`
的纯函数断言覆盖（没有能同时触发「姿态伪人 + 手部检出」的现成素材）。

**仍没有的数字**：宽框放行后的 `upper_lean` precision（伏身 vs 躺卧/髋漂移）；
hands-only 的识别率与侧别正确率（单张手部裁图只能证明链路，不构成识别率）；
伪人回退没有页面级素材；躯干直立度 ≤0 的宽框帧（b787 239 帧）没有分类，
要说得清「是弯腰作业还是躺卧/坏点」必须先标素材。

### 19.12 2026-11-27 评估器：按场景 / 弃权 / hands-only / 条件分桶

> 在 §19.10/§19.11 的识别路径之后补评估口径：以前只能按「动作」报 recall/precision，
> 回答不了「背身时准不准」「遮挡时是正确弃权还是硬判错」。本轮只动
> `web/test/evaluate.mjs` 与测试/文档；**仍没有实拍标注，准确率数字仍是 0 个**。

| 能力 | 口径 |
|---|---|
| 场景标签 `scene` | labels 素材级或段级，字符串/数组；归一化（小写、空格/连字符→下划线）；段级 = 素材级 ∪ 段级。报告按场景各出一张动作表；一个段可属多个场景，**n 不可相加** |
| 弃权段 `abstain` | 信息不足时不许硬判。确定姿态（stand/sit/crouch）、任意非上下文手臂 flag、计数增量算错；`upper_upright`/`upper_lean`/`posture=null` 允许。报段通过率 + 帧级误断言率 + 被硬判成了什么；不进入动作汇总 |
| hands-only | `hands_only=true`、无 persons 的帧不判姿态/动作；手势段仍纳入评估，侧别直接采信 `handedness`；手-人归属率分母剔除这些手（rate 为 null 而不是 0%）；单列 decided/unknown/edge |
| 逐侧 `side` | labels 写 `side:"L"|"R"` 时只读该侧 flag（`armRaisedL/R` 等），按 `(动作, 侧)` 单独出行与归因；只对注册表 `sides:true` 的 9 个动作有效，写在姿态/无逐侧动作上明确报错。行键（baseline/A-B/sweep/LOSO）带侧，旧报告无侧字段时按空侧兼容 |
| 条件分桶 | 按段的多数帧自动打 `facing:*`、`wrist:missing`、`hip:low`、`ankle:low`、`legs:unavailable`、`scale:non_torso`、`extrapolated`、`bbox:wide`；段级近似，桶间不互斥。`facing:*` **优先取人工 `scene` 标签**，无人工标签时才用模型 `body.facing`；两者矛盾另记 `facing_conflict`（模型朝向不是真值） |
| 新门槛 | `--min-abstain-pass`、`--max-wrong-assert`、`--min-hands-only-decided`；没有对应数据报 `missing`，不允许空素材假绿 |
| 报告 / JSON | Markdown 新增按场景、弃权、hands-only、条件分桶四节；`--json` 新增 `scenes`/`abstain`/`handsOnly`/`conditions` 与 clip/segment 级字段；混淆矩阵从 6×6 变 7×7（`abstain` 行/列） |
| A/B 对比 | `--compare` 同时输出场景/条件分组的逐动作 Δ、弃权通过率与误断言率 Δ、hands-only decided 比例 Δ；新门槛仍只用于单次评估 |

测试：`npm test` 共 **1616 项全绿**（eval-test **400** = 原 370 + 逐侧 14 + A/B 14 + 空素材门槛 2；
`facing_conflict` 的 5 项已重跑通过）。新增断言覆盖场景归一化与并集、
场景桶不可相加、abstain 的硬判边界（站姿/举手失败、上半身通过）、`summarize` 跳过 abstain、
hands-only 手势正/反例与 none 段误报、归属率分母、条件桶（facing:back/wrist:missing/bbox:wide）、
`facing` 人工 scene 优先与 `facing_conflict`、逐侧 `side`（逐侧命中/反例归因/无逐侧动作报错/
报告行标签与门槛 side）、A/B 新口径（场景/条件分组 Δ、弃权 Δ、hands-only Δ 与空数据不渲染）、
三个新门槛的 missing 与超限。`docs/eval.md` 同步写入
labels 的 `scene`、`side`、`abstain` 语义、hands-only 口径、条件分桶表与新门槛；README「验证」项数更新。

**pilot（代理标注，待人工复核；不是验收数字）**：用现有导出跑通场景管线。b787-jar（295–365s）
按 2s 接触表切段：`back` 的 `operating` **4/8**、`near_equipment` **1/4**；`front` 的
`!operating` 4 段里 2 段误报（operating precision 0.667）；`occluded` 弃权 3/3 通过、误断言 0。
transformer-crouch-seg2（75–115s）：`upper_body+lost_kp` 的 `crouch` **2/6**，帧级 crouch→upper_lean
129/148（行召回 0.08）；手特写弃权 0/2 通过、误断言率 0.588（handAtHead/armRaised/carrying）。
pilot 暴露的问题已处理口径：b787 的 12 个 `back` 段全部被信号判成 `facing:front`（3D 路径，conf 0.95）——
根因是 MediaPipe 把背身者的左右肩按「正对镜头」标，2D 与 3D 共用同一套标签、一起错；
纯关键点无法消除 180° 歧义（互换左右肩后骨架同样自洽）。评估器改为 **`facing` 条件优先用人工
`scene` 标签**、信号与人工矛盾时单列 `facing_conflict`，报告不再把背身段放进正面桶；
`docs/signals.md` 撤回「3D/2D 一致率 99% 可证明朝向正确」的暗示，README 增加「朝向不是真值」提示。
模型侧 `body.facing` 仍是 `front`（没有外观/人脸证据就修不了），这条素材上不要当真值。
hands-only 仍没有真实导出样本。

已知边界：`--compare` 现在也对比场景/条件/弃权/hands-only（每组逐动作 Δ；新门槛仍只用于单次评估）；
条件分桶是**段级多数帧近似**，不能当帧级条件 recall；`none` ≠ `abstain`（前者是「真的没有」，
后者是「看不清、不该硬判」）；逐侧 `side` 只在评估报告分侧，页面「准确率」仍合并为一个动作，
旧基线（无 `side` 字段）不能匹配逐侧行、重新标成逐侧后要重跑基线。文档已写明。
下一步：人工复核 pilot 标注（或补 3~5 段真值标注）；若要真正修背身 facing，
需要引入外观/人脸证据（纯关键点做不到）。

### 19.13 2026-12-02 主评估器 P1 修复（对照 §21 独立评估器走读）

按 §21 的独立评估器完成度标准审主评估器（`evaluate.mjs` + `eval/*`），先修 4 个会改变
数字/结论的 P1：

| # | 位置 | 问题 | 处理 |
|---|---|---|---|
| 1 | `eval/metrics.evaluateClip` | `head`/`ppe` 辅助段被跳过后，scene / conditions 仍按 `segments[i]` 回取，混排 labels 时后面所有段错位 | 结果与原始 segment 平行保存；新增辅助段混排回归 |
| 2 | `eval/metrics.conditionTags` | 拆分时漏 import `resolveParams`，`bbox:wide` 永远用写死的 0.9，profile 的 `upperBody.minAspect` 不生效 | 补 import；新增参数生效回归 |
| 3 | `eval/replay.resolveRange` | `startFrame/endFrame` 越界、时间区间完全落在素材外时被静默夹到首/末帧，标注错误变成模型 FN/反例通过 | 帧号越界、区间完全落在素材/视频外直接报错（退出码 1）；新增 4 条回归 |
| 4 | `eval/metrics.postureConfusion` | 多人不同 track 在同帧的不同姿态被记成 `AMBIGUOUS`；不存在的 track 会回退主目标预测 | 真值按 `(track, 帧)` 保存、逐 track 计数；无效 track 跳过；新增 2 条回归 |

测试：`eval-test` 455 → **463**，`npm test` 1717 → **1725** 全绿；`npm run eval` 的 pilot
数字不变（operating 3TP/3FN/3FP、near 3/3/1）。新增回归覆盖：辅助段混排 scene 不错位、
`minAspect` 来自参数、越界帧号/秒数/ts 报错、多人逐 track 姿态混淆矩阵、无效 track 跳过。

未处理（P2，留后续）：报告把 `side`/`track` 写错统一显示成「未知动作名」（真实 error 只在
JSON）；crouch 失败证据缺 `knee_above_hip_pick` getter；abstain 因计数失败时
`wrongFrameRate=0` 且报告无证据；逐侧行会回退旧聚合 baseline、baseline 指标全空时绿灯；
`normalizeScene` 只替换首个分隔符；主 `loadFrames` 坏 JSONL 不报行号；manifest 把
`gesture`/`abstain`/retired 记成未知动作且 `unknownActions` 不影响退出码；CLI 字符串参数
缺值静默忽略、`--every` 非整数会崩；孤儿 labels / 重复帧别名只打控制台；`--fit` 的来源
分位未渲染；README 还有历史计数。

### 19.14 2026-12-02 主评估器 P2 修复

§19.13 记录的 P2 已逐项处理（不再保留临时审核报告）：

| 类别 | 处理 |
|---|---|
| 报告真实性 | unknown 段显示真实 `error`（side/track 不再统一写「未知动作名」）；crouch 失败证据补 `knee_above_hip_pick`；abstain 的计数增量计入 `wrongFrames` 并在报告列 `wrongReps`；`--fit` 渲染来源分位桶 |
| 场景标签 | `normalizeScene` 替换一个 tag 内的全部空格/连字符，不只第一个 |
| baseline | 逐侧行不再回退旧聚合 baseline；baseline 行存在但无可比 recall/precision 时判失败（`baseline_no_metrics`）；baseline 有、当前整条消失的动作判 `baseline_missing` |
| 多人标注 | `--timeline` 逐 track 出表；`--autolabel` 逐 track 生成草稿并写 `track` 字段，不再拼主目标扁平时间线 |
| 输入 | 主 `loadFrames` 的坏 JSONL 报文件名与行号；孤儿 labels、同 base 重复帧、重复 clip 名写入报告头「扫描告警」 |
| 清单 | `gesture`/`abstain`/retired 动作不再报未知；未知动作名使退出码为 1 |
| CLI | 字符串参数缺值直接报错；`--every` 必须是正整数 |
| 文档 | README 的 `--fit-out` 说明去掉 retired squat/pushup；`docs/eval.md` 同步 abstain 计数、baseline/逐侧、扫描告警与清单退出码 |

测试：`eval-test` 463 → **488**、`manifest-test` 33 → **35**、`npm test` 1725 → **1752** 全绿；
`npm run eval` pilot 数字不变（operating 3/3/3、near 3/3/1）。新增回归覆盖：未知段真实错误、
crouch 证据列、abstain 计数失败、baseline 逐侧/无可比指标/整条动作消失、JSONL 行号、
扫描告警进报告、gesture/abstain/retired 清单口径、CLI 缺值、`--every`、fit 来源分位、
normalizeScene 多分隔符、多人 `--timeline`/`--autolabel` 逐 track。

P3（本轮留下的 9 条低严重度项）已于 2026-12-03 全部处理，记录并入 §19.15。

### 19.15 2026-12-03 主评估器 P3 处理

§19.14 末尾的 9 条 P3 逐项处理。原则同前：只改口径 / 报告文字 / 输入一致性，
不动阈值与模型；`npm run eval` 的 pilot 指标不变（operating 3TP/3FN/3FP、nearEquipment 3/3/1）。

| # | 位置 | 问题 / 口径 | 处理 |
|---|---|---|---|
| 1 | `eval/metrics.armCooccurrence` | 手臂共现矩阵包含上下文事件 `nearEquipment`，列名暗示一个不存在的手臂状态 | 默认排除（与 `culprits(includeContext=false)`、none/noArm 反例、清单覆盖度同口径）；`{includeContext:true}` 可恢复；报告写明被排除的列。`mergeArms` 同口径 |
| 2 | `eval/metrics.evaluateClip` / `segmentTrack` / 报告 | 单人整份素材 0 检出时，`label.track` 写错与模型全漏无法区分，静默按 FN | clip 增加 `detectedFrames`；0 检出时给段标 `trackUnverified`，报告逐段明细与扫描告警明确「track 无法校验」。仍按 FN/弃权计——关键点层确实分不出这两种情况 |
| 3 | `eval/input.loadPairs` / `evaluate.runSingle` / 报告头 | 非递归 `--dir` 的无 labels 帧只打控制台；报告头「素材 N 段」与「共 M 帧」分母不一致 | 无 labels 帧写进「扫描告警」；`evaluatedFrames` 只统计已评估素材，报告头写「N 段标注，共 M 帧；另有 K 帧没有 labels，未参与评估」。compare 报告同口径 |
| 4 | `postureConfusion` / `armCooccurrence` / 报告 | 多人混淆矩阵写「共 N 帧」，实际按人帧计数 | 结果带 `multi` 标记，报告写「N 人帧（多人素材逐 track 各计一次）」；共现矩阵同样标注 |
| 5 | `temporalStats` | 多人抖动次数按 track 相加、分母却是视频分钟，2 人素材天然「抖一倍」 | clip 增加 `person_s`（各 track 在场时长之和，按在场帧占比折算）；抖动率分母改「人·分钟」，报告注明。单人素材输出逐字不变 |
| 6 | `fitThresholds` | `abstain` 段（expect=true）漏过反例过滤，生成 `abstain/…` 分位桶 | 只拟合姿态 / 手臂 flag / 计数动作；abstain、aux、未知动作名都不进分位表 |
| 7 | `js/hardcase.segmentFor` | 只比较窗口首末 `video_time`，跨循环接缝（中间回绕、末帧追回）会被误标成秒数区间 | 检查整个窗口单调性（与 frame-io 同口径），非单调退回 ts 毫秒 |
| 8 | `frame-io` / `eval/input` | 两套读取器对「什么算一帧」不一致（input 只认 ts/persons；frame-io 还认 video_time/verdicts/hands，JSONL 行内数组/{frames} 也只在一边支持） | 解析统一到 `frame-io.parseFramesText`（返回 `{frames, meta, kind}`），主评估器只在上面收窄 meta 与报错口径；两边现在对同一文件给出同一帧集 |
| 9 | `manifest-check.buildManifestSkeleton` | `--init` 会把同 base 的 `a.jsonl` 与 `a.frames.json` 都列进清单，覆盖度把同一份 labels 数两遍 | 按 base 去重（优先 `.jsonl`），被忽略的别名打在 stderr；记录在 `skeleton.skipped`（不写进清单文件） |

测试：`eval-test` 488 → **501**、`manifest-test` 35 → **37**、`hardcase-test` 46 → **47**、
`npm test` 1752 → **1768** 全绿。新增回归覆盖：共现矩阵上下文列默认排除/可恢复、多人人帧标记、
0 检出 `trackUnverified` 与报告文案、报告头已评估/无 labels 帧分行、多人抖动人·分钟分母、
abstain 不进分位桶、hardcase 窗口内回绕、JSONL 混排（行内数组 / `{frames}` / 裸 `video_time`）
三方读取一致、清单同 base 去重。

文档：`docs/eval.md`（共现口径、人帧、抖动分母、分位过滤、报告头与 0 检出）、
`docs/data-collection.md`（`--init` 同 base 去重）、README 测试计数。

> 口径说明（#1）：把 `nearEquipment` 留在矩阵里也能做，但「手臂共现」这个名字会让读者
> 把它当手臂动作；项目其它三处（反例归因、清单覆盖度、none/noArm）都已排除上下文事件，
> 这里跟齐。需要历史对齐时 `armCooccurrence(tl, {includeContext:true})` 仍可用。

### 19.16 2026-12-03 试点报告问题修复

按「报告问题全修」处理 `npm run eval` 的两类问题：① refuel 演示片的 10 段失败；
② 报告里的数据口径告警（两套物体模型 labels 哈希不一致）。

**① 检测失败——规则/Profile 能修的部分**

| 失败 | 根因 | 处理 | 结果 |
|---|---|---|---|
| operating 6.2–8.8 / 24.4–31.8 FN | 作业信号在 5fps 导出上断续（肘兜底 400–800ms 空洞），1500ms 保持窗把 2.5~7s 的真实作业切碎 | `pilot-panel` 的 `holds.operating` 1500→**1000ms**（maxGap 不变 600ms） | 两段转为 TP；新增 19.2–20.2（0.9s 停顿）FP |
| near 24.4–31.8 / 47.0–48.8 FN | 伏在面板上作业时人框比高还宽，严格竖直门（h ≥ 0.9w）把真实工人挡掉 | 新增 `nearEquipment.uprightBoxRelaxed`：宽框只要 `uprightness > upperBody.wideMinUpright` 仍算人（与 upper_body 同一套放宽逻辑）；profile 打开 | 两段转为 TP；新增 39.6–46.8 特写 FP |
| operating 32–37 / 39.6–46.8 / 49–58 FP、near 9.2–12.8 / 39.6–46.8 FP、operating 19.2–20.2 FP、operating 20.4–24.0 FN | 视频在正例段之间插入「只有手/前臂/设备」的特写；MediaPipe Pose 在特写上会拟合出完整骨架（bbox/可见度/置信度/骨长都与真工人重叠），几何门无法区分 | **未修**：关键点层没有「工人躯干/背心是否可见」的证据 | 见下 |

结果（583 帧 / 9 段，含 8 段硬负例）：operating 3/3/3 → **5TP/1FN/4FP（R .833 / P .556）**，
near 3/3/1 → **5/1/2（R .833 / P .714）**；失败段 10 → **8**，硬负例仍全过。
（2026-12-22 回正：12-07 的 Hold 断档修正后 operating 实为 4/2/4，上面的 5/1/4 是旧 Hold 下的数，见 §22.11。）
代价：operating 抖动 12 → 17 次（保持窗变短），已写入报告可接受范围。

剩余 8 段的证据（截图取自 `runs/inspect/`，不入 git）：33.5s / 40s / 50s 是试管、阀门、
手指的极近特写，画面里没有工人躯干，但 pose 仍输出 33 点、肩髋可见、bbox 与真工人重叠；
19.2–20.2s 是两次作业之间的 0.9s 停顿，模型信号仍连续为真。**结论：要再提高需要外观/
人体检测证据（e.g. person detector / vest 检测），当前纯关键点规则已到边界。** 这条不通过
调阈值硬凑——那会把这批特写训练进规则里。

**② 报告数据口径**

| 问题 | 处理 |
|---|---|
| `objectsInfo` 只按 `labelsHash` 去重：试点导出的同一套 `["panel","valve","gauge"]` 因旧指纹算法出现 `0a52af` / `f90d33` 两个 hash，被误报「数据来自 2 套物体模型，PPE 不能合并」 | 改为优先比较**类别数组本身**（新导出 `objects.labels`、旧导出 `meta.labels` / `params.perception.objects.labels` 三处来源），都没有才退回 hash；报告头直接写类别名 `labels:panel/valve/gauge`。警告消失 |
| 导出 meta 没有类别名，只有 hash，无法区分「类别不同」与「旧 hash」 | `app.js` 的 `objectMetaSnapshot()` 增写 `labels` 数组 |
| 整段 0 检出仍无法区分 `label.track` 写错与模型全漏 | 维持 §19.15 的口径（按 FN/弃权 + 明确告警）；这是关键点层的语义边界，不伪造判定 |

测试：`logic-test` 366 → **369**（宽框+直立放行、宽框+躯干水平仍挡住、严格门默认不变）、
`eval-test` 501 → **507**（类别数组三来源等价、类别不同仍报警、报告头写类别名、pilot 保持窗
1000/600、near 放宽门配置），`npm test` 1768 → **1777** 全绿；`npm run eval` 不再出现物体模型
警告，pilot 数字如上。

文档：`docs/signals.md`（`uprightBoxRelaxed`）、`docs/eval.md` / README 的当前口径与剩余边界、
`web/profiles/pilot-panel.json` 的 note。

---

### 19.17 2026-12-03 放油取样腿证据门（§22 评估的 P1）

§22 的全景评估发现 `drain_sample` 的蹲证据直接吃膝角/直立度，没检查 `legs_trusted`
（`signals.js`），而 `stand/sit/crouch` 都先过这道门。背身 + 下半身被设备挡住时 Pose 把腿
折进躯干，膝角落进 60–120°、直立度也可能看着像前倾，与真蹲无法区分；这正是 pilot
承诺的遮挡场景，可能误报放油取样。

| 项 | 处理 |
|---|---|
| 实现 | `drainCrouched` 以 `legsTrusted` 收口：腿证据不可信时膝角与直立度两支都不成立；膝/踝完全不可见（`knee_above_hip` 为 NaN）仍保留上半身前倾兜底，维持「没有证据 ≠ 假证据」 |
| 回归 | `sampling-test` 39→**41**：新增伪骨架用例——膝折到髋上方 0.5 躯干长（超过 0.3 门）、膝角 67° 仍在 60–120° 区间；修复前成立，修复后 `legs_trusted=false` / `drain_crouched=false` / 动作不成立。另加一条「膝角确实在区间内」的区分力断言 |
| 测试 | `npm test` 1777→**1779** 全绿（23 套件） |
| 评估 | pilot 没有 `drain_sample` 标注；同提交的 Hold 修正让 24.4–31.8s 段不再成立：`npm run eval` 的 operating 变为 **4/2/4**（near 5/1/2 不变），退出码 2 是门槛未达标不是回归。原文写「数字不变：5/1/4」有误，2026-12-22 回正（§22.11） |
| 文档 | `docs/signals.md` 的 drain 信号表加入 `legs_trusted` 与 `signals.legs.kneeAboveHipMax`，并写明 fail-closed 的代价 |

未处理：`drain_sample` 的逐侧字段仍是瞬时「该侧腕低」，与聚合动作的语义不同（§22 P2）；
本轮不动，等有 drain 实拍标注再定。


---

## 21. 独立评估器走读记录（2026-12-01）

> 对应 PLAN §20「评估器代码审查计划」的 A–H 维度（该计划在本分支基线之后补写，
> 合并时按 §20 的计划正文 + 本节的审查结论归并）。范围限定为**独立评估器**：
> `web/test/ppe-eval.mjs`、`headpose-eval.mjs`、`handkp-eval.mjs` + `handkp-metrics.mjs`，
> 以及共用的 `frame-io.mjs`。`mot17-eval.mjs` 与主评估器 `evaluate.mjs` 不在本轮。
> 结论并入本节，不另建报告文件。方法：按检查单读代码 + 合成 fixture 复现，测试只作证据。

### 21.1 已修（P1）

| # | 位置 | 问题 | 处理 |
|---|---|---|---|
| E-1 | `ppe-eval.evaluatePpe` | 帧里有 `verdicts[].ppe`、但 labels 一段 `action:"ppe"` 都没有时，返回 0 组/0 段并 exit 0——把「拿错 labels / action 拼错」显示成「PPE 全部正确」 | 明确报错并退出码 1；与「没有 verdicts/ppe」同一口径 |
| E-2 | `ppe-eval.clipsFromDir` | 同一素材的 `a.jsonl` 与 `a.frames.json` 会被当成两个 clip，同一份 labels 评两遍，段数/n 翻倍 | 按 base 去重，优先 `.jsonl`；报告列出被跳过的别名 |
| E-3 | `ppe-eval` 门槛 | `--max-ppe-fa-per-hour` 在 clip 时长为 0 时 `perHour=null`，门槛直接跳过；单帧片段 + 假告警也能 exit 0 | 新增 `gateProblems()`：时长 0 时按「无法验证」判未达标；报告与退出码共用同一函数 |
| E-4 | `handkp-eval.main` | 输入一帧手都没有时输出全 0 报告并 exit 0 | `reportProblems()` 明确报错（检查手部模型开关/素材） |
| E-5 | `handkp-eval.main` | 给了 `--gt` 但一只都没匹配时 PCK/MPJPE 全是 `NaN→—`，exit 0 | 明确报错（检查时间基/`--tol-ms`/侧别/`--side-any`），不当成 0 精度 |

### 21.2 已修（P2 / 报告真实性）

| # | 位置 | 问题 | 处理 |
|---|---|---|---|
| E-6 | `ppe-eval` 汇总 | `unknown` 的 precision 恒为 1（弃权不计 FP，分母为空），报表却按 R/P 展示 | `unknown.precision=null`；报告写「precision —（弃权不计 FP）」并解释原因 |
| E-7 | `headpose-eval` | profile 关闭头部朝向时 `head.disabled=true`、角度全 null，全部算弃权却没有任何说明 | 新增 disabled 帧计数与告警（全帧/部分帧两种文案） |
| E-8 | `headpose-eval` | 分档写 `any` 但给了 `yawDeg` 等真值时，MAE 被静默丢掉 | MAE 只看「真值 + 本帧角度」，与分档期望解耦 |
| E-9 | `handkp-eval` 报告 | 有 `--gt` 时标题仍写「无真值代理」、开头仍说「没有关键点真值」，与后面的 PCK/MPJPE 矛盾 | 有 GT 时标题改「含 GT」，说明 PCK/MPJPE 按 GT、代理指标仍不是准确率 |
| E-10 | `handkp-eval` 报告 | 掌骨子集的「段数」误用全骨的 `allRuns` | 改用 `palmRuns`（当前两者相同，避免以后分叉） |
| E-11 | `handkp-eval` | 显式 `--time video` 遇到 `video_time` 回绕时不提示，多圈会被拼成一条序列 | 报告中明确告警，建议 `auto`/`ts` |
| E-12 | 三个报告 | 标题未写「独立工具/不并入主报告」边界，易被当成主报告准确率 | 三个 Markdown 报告头都加边界说明 |
| E-13 | `ppe-eval` 报告 | 末列 `n` 实际是告警事件数，与段数混淆；`--dir` 文件顺序随文件系统变化；被跳过的文件只打在控制台、不写进报告 | 列名改「告警数」；文件排序固定；跳过原因写入报告 warnings |
| E-14 | `frame-io.loadFrames` | 只认 `ts`：只有 `video_time` 的帧（手写 fixture/后处理导出）被静默丢掉，最终变成 0 帧 | `ts`/`video_time`/`verdicts`/`hands` 任一存在即视为帧记录；单行 JSON 与 JSONL 同口径 |
| E-15 | `headpose-eval.evaluateHead` | 负 `rollTolDeg` 只在 CLI 校验，函数路径会把 0° 全判成 left/right | 函数入口同样抛错 |
| E-16 | `handkp-eval` 多人 | 录制中途开/关多人时，没有 `verdicts[].hands` 的帧的整帧 hands 被静默跳过 | 报告告警，`coverage.mixedExport` 可见 |
| E-17 | `ppe-eval` 报告 | 误报/小时没有显示分母（时长），无法复核数字 | 明细行加「时长 Xh（误报率分母）」 |

### 21.3 未修（P2，需拍板或需实拍数据）

| # | 位置 | 观察 | 为什么不现在改 |
|---|---|---|---|
| N-1 | `handkp-metrics.percentile` | 用 `floor(q*(n-1))`；主评估器 `evaluate.mjs` 的 `quantile` 用 `round`。小样本时 P90 会偏低 | 会改动 `docs/signals.md` 已记录的实测 P90；无原始素材复跑，先记录口径差异 |
| N-2 | `ppe-eval.unknownAbstainRate` | 分子含「标签就是 unknown 且模型 unknown」的 TP，弃权率在 unknown 标注多的数据集上偏高 | 是「保持旧口径」的有意实现；需与 PPE 标注协议一起定 |
| N-3 | `handkp-metrics.matchGT` | `--side-any` 下两只 GT 手可能匹配到同一条预测，PCK/MPJPE 重复计 | 默认同侧时不会发生；需真值数据验证后再加一对一分配 |
| N-4 | `handkp-metrics.frameTimeMs` | 显式时间基缺值时会在 `ts`/`video_time`/`t` 之间回退，混用不同起点的时间轴 | 生产导出同时有 `ts`/`video_time`；加了严格模式会改变现有 hand-bench 兼容性 |
| N-5 | `ppe-eval` | `--dir` 不支持 `--recursive`，也不认主评估器的裸 `.json` | 文档未承诺；先记录，等 PPE 实拍数据目录结构确定 |
| N-6 | `mot17-eval.mjs` | 本轮未走读 | 按计划属于独立评估器，但用户本轮点名 PPE/头部/手部；留待下一批 |

### 21.4 验证与文档

- 自测：`ppe-eval` 25→**33**、`headpose-eval` 14→**18**、`handkp-eval` 18→**27**；
  `npm test` 合计 1492→**1513**（本分支基线）。新增用例覆盖 E-1~E-17 的失败路径。
- `npm test` 全绿；worktree 首次运行需把 gitignore 的 `web/vendor/` 从主工作区复制进来
  （`vision_bundle.mjs`/`ort`/`wasm` 不在 git 里），否则 `multi-test` 起会 `ERR_MODULE_NOT_FOUND`。
- 文档：README 验证清单与计数、`docs/eval.md`（head/hand 口径）、`docs/ppe-training.md` §10 已同步。
- **没有变化的事实**：三者仍没有实拍精度数字；本轮只修「静默绿灯/重复计数/报告口径」，
  不改任何阈值与模型。


---


---

## 22. 2026-12-03 全景评估（多智能体并行）

> **口径基准日 2026-12-03**：本章表格与数字（含「1779 项测试」「16 个注册动作」）是当天的快照；
> 之后 2026-12-07 删除了五个已下线动作与鼓掌计数、2026-12-18 加了三条手臂信号门、
> 2026-12-22 加了人体证据门与 profile 机位绑定，最新口径见 §22.8/§22.9/§22.10
> （`npm test` 1784、`ARM_ACTIONS` 11、`REP_ACTIONS` 1）。读本章时请按日期理解，不要当现状。

### 22.1 方法与证据分级

五路只读评估并行：感知层（pose/track/multi/hands/headpose/bodyfacing）、动作规则层
（signals/ActionEngine/profile）、评估器与指标可信度、物体·PPE·手部线、工程健康与文档一致性；
主会话另复跑 `npm test`、`npm run eval`，并抽查关键代码与数据。下文行号以本轮工作区为准。
证据分级：

| 级 | 含义 |
|---|---|
| A | 代码 + 单测/确定性回放可复现，逻辑正确性有回归保护 |
| B | 有实拍素材与逐帧标注，但样本小、标注或调参口径有保留 |
| C | 同集/冒烟/单张开源图，只能证明链路通 |
| D | 无数字，只有设计或文档承诺 |

**一页结论**：工程与信号层是可交付的（1779 项测试全绿、fail-closed 与参数校验较完整）；
**动作准确率仍处于「开发集自评」阶段**——唯一有数的 operating/near 来自 1 段 58s 公开二创视频、
代理标注、且 12-03 刚按同一批失败段调过 profile；PPE、手势、头部角度、hands-only、多人交叉
均无可验收数字。**当前适合演示与内部迭代，不适合对外承诺「通用识别准确率」。**

### 22.2 能力与证据总表

| 能力 | 状态 | 数字 | 证据级 | 备注 |
|---|---|---|---|---|
| 骨架 / 姿态 / 角度信号 | 可用 | 单测与回放覆盖全 | A | 未见确认 P1；伪人残帧是主要噪声源 |
| 人体朝向 | 可用但非真值 | 背身 12/12 段被判 front | B/C | 纯关键点 180° 歧义，评估以人工 scene 为准 |
| 头部朝向 | 可用 | 无实拍精度数字 | D | 2D 近似；门控会大量置 null |
| 手臂动作（举手/伸手/持物/指向） | 可用 | 无实拍 precision | D | 主要靠合成信号单测 |
| operating / near_equipment | 初步可用 | operating 4TP/2FN/4FP（R .667/P .50）；near 5/1/2（R .833/P .714）（2026-12-22 复跑） | B-（有泄漏） | 1 人 1 机位 1 片、代理标注、5fps、调参同集 |
| 油样 / 放油取样 | 可用但未验收 | oil 0 命中、drain 0 命中（11-18 观察轮） | C | drain 腿证据门已修（§19.17）；仍无实拍数字 |
| 8 种手势 | 可用 | 0 个实拍数字 | D | 只有合成帧与度量工具 |
| 拿取计数 | 可用 | 无实拍数字 | D | 鼓掌计数已下线 |
| hands-only | 链路通 | 无真实样本 | C/D | 现有导出里的「手特写」仍带伪人 |
| 多人 | 能出多 track | 仅双人样例；MOT17 8.9% ID 切换 | C | 3 人以上/交叉未量化 |
| PPE | 冒烟 | val mAP50 0.40（9 类，252 图） | C | glove/no_boots≈0；无实拍事件指标 |
| 设备检测 | panel 进 pilot | mAP50 0.692；panel 0.995 / gauge 0.39 / valve val 无实例 | C/B- | 同集 + 开源留出；换机位未验证 |
| 手部关键点 | 脚手架 | 稳定性 P90 0.096，仅 13 对 | C | 无 GT，PCK/MPJPE 出不了数 |

### 22.3 指标复跑（2026-12-03）

- `npm test`：**1779/1779 通过，exit 0**，纯 Node、约 10s，可进 CI；但页面级 headless
  （`headless-check` / `headless-multi`）与评估复跑不在 `npm test` 内。
- `npm run eval`（`eval-data/incoming` + `pilot-panel`）：9 段 / 583 帧，operating 5/1/4、
  near 5/1/2，与 §19.16 一致，可复现。失败集中在 `refuel-operating-demo` 的特写与 0.9s 停顿。
  （12-03 当时的数；2026-12-22 复跑 operating 为 4/2/4，见 §22.11。）
- 保留意见（按影响排序）：
  1. **标注来源**：pilot labels 自述「代理起草并二次复核」，无人工真值记录；素材为公开二创视频，
     `docs/data-collection.md` 明确仅限内部。
  2. **调参同集**：12-03 的 `holds.operating` 1500→1000ms 与 `nearEquipment.uprightBoxRelaxed`
     是按同一批失败段定的，随后在同一批数据报数，属开发集自评，不是留出验证。
  3. **样本量**：1 受试 / 1 机位 / 6 正段 / 6~9 反段；同段多帧高度相关，Wilson 区间偏窄，
     且 5fps 与 15fps 的 operating 数字不可混用。
  4. **LOSO 未执行**：labels 无 `subject` 字段，`--loso` 无从执行；`fit.mjs` 的 v1 映射也不含
     operating/near。
  5. **页面回显曾过期**：复跑前 `web/accuracy.json` 还是 12-02 的 3/3/3、3/3/1，与当前 5/1/4
     不一致；本轮已用 `npm run accuracy` 重生成（operating 5/1/4、near 5/1/2，paramsHash
     `fnv1a:d5a7625f`）。文件被 gitignore，换机/克隆后需重跑；n<20 时页面仍显示「样本不足」。

### 22.4 分层发现

**感知层**（`web/js/pose.js`、`track.js`、`multi.js`、`hands.js`、`headpose.js`、`bodyfacing.js`）

- 未见确认 P1。OneEuro + 5 帧中值 + scale 保持窗、≤300ms 上肢外推且下肢 fail-closed、
  骨长守卫、头/躯干符号与门控、手势去抖均有代码与单测。
- P2：伪人残帧。`light-tube-gated3.jsonl` 226 帧里 59 帧仍导出「人」，按当前
  `personPlausibility`（`geometry.js:388-397`）复算 59/59 通过；手未检出时手部门 fail-open
  （`geometry.js:423-467`）。现有判别只有宽高比 / torso_drop / score / 锚点可见性，
  缺 person 检测、vest 或手-身比例等外观证据；`objects` 能出 `person` 类但无人消费。
- P2：`persons[].scale` 不查髋可见性（`pose.js:171-177,221`），而手归属/ROI/PPE 都用它，
  头~胸或髋被挡时尺寸口径会偏；`signals.js:733-767` 才做 torso/肩宽兜底。
- P2：`bbox` 取全部 33 点原始坐标（`pose.js:196-198`，含不可见/出画点），抬手/折腿会带抖，
  影响 tracker 身高比（`track.js:199-200`）与人物门宽高比，可能造成 ID 切换。
- P2：跟踪先于人物门（`app.js:1820-1831`），伪人可先占 id 再被剔除；交叉场景未量化。

**动作规则层**（`web/js/signals.js`、`actions.js`、`sampling-test`）

- P1（已修，§19.17）：`drain_sample` 的「蹲」证据原先未检查 `legs_trusted`，而
  stand/sit/crouch 都先过。背身 + 下肢被挡、Pose 把腿折进躯干时，正是 pilot 承诺的遮挡
  场景，可能误报放油取样。现已用 `legsTrusted` 收口，并补伪骨架回归（膝角 67° 在区间内、
  膝在髋上方 0.5 躯干长）。
- P2：Hold 的 `maxGap` 把断档计入保持时长（`signals.js:144-155`）。pilot 的
  1000ms/600ms 组合下，400ms 真值 + 600ms 静默即可成立，削弱「持续作业」语义并放大停顿 FP。
- P2：`point` 的 `arm_front` 门写死 `0.4·scale`（`signals.js:1527`），profile 改不到；
  README 声称阈值全在 params.js，与实际不符。
- P2：`drain_sample` 标 `sides:true`，但逐侧字段只是瞬时「该侧腕低」（`actions.js:385-389`），
  评估器按逐侧计指标时，遮挡噪声会被计成 FN。
- P2：`armhint` 对 drain/oil/reach/carry 写死默认阈值（`armhint.js:58-74`），profile 覆盖后
  tooltip 与真实判定不符。
- 特写/停顿 FP 无法靠现有几何门解决：纯关键点层没有「工人躯干/背心是否可见」的证据。
  建议按顺序做：事件冷却/合并 → 特写弃权门（人体框大部分落在设备框/ROI 内）→ 人物证据前置
  （track 近期出现膝/踝证据或 person 检测类），并在 profile 按场景启用。

**评估器**（`web/test/evaluate.mjs` + `eval/*`）

- 工程正确性强：§19.13–19.15 的口径修复未见回退，507 项 eval 测试覆盖输入矩阵、多人逐 track、
  基线、门槛、分位与报告真实性；`npm run eval` 数字可复现。
- P1 仍是证据链而非代码：代理标注 + 调参同集 + 无 subject。要对外，必须先把
  profile 定版，再在留出的人/机位上评。
- P2：near 的反例只有该片 6 段，8 段硬负例未标 `!near`，不进 near precision；MOT17 是远景
  行人、易负例且不进 precision 分母；`nPrecision=TP+FP` 与「反例≥20 段」口径不同；
  正/反段重叠不校验；0 检出时反例自动通过只告警。
- P2：`accuracy.json` 本轮已重生成，但 `docs/eval.md` 的 near n=6/4 与当前 6/7 仍不一致，
  需与 583 帧报告对齐。

**物体 / PPE / 手部**

- PPE：mAP50 0.40，glove/no_boots 接近 0，无实拍事件指标；`evaluate.mjs` 跳过 ppe 段，
  仓库无 `action:"ppe"` 标注。PPE 只进 verdicts/UI，不影响动作判定。
- 设备：panel 已进 pilot 主链路（`signals.js:1318-1374,1654-1721`）；valve/gauge 基本没学会；
  框 FP 靠 `boxMinHits=2`/600ms/ROI 过滤，漏检在 fail-closed 下直接变 FN（10fps 4/2/5→3/3/4）。
- 许可：YOLOv8 权重 AGPL-3.0 已进 pilot 的 `equipment.onnx`；MOT17 非商用、公开视频仅内部。
  对外交付前必须换 RT-DETR/SSDLite 或购买授权，并把 license 写进 sidecar/MANIFEST。
- 手部：无 GT，只有 13 对静止稳定性；`handkp-gt v0` 未采，PCK/MPJPE 出不了数。

**工程与文档**

- 127 个跟踪文件、2.76MB；23 个测试套件；`npm test` 无网络/模型/浏览器依赖。
- 无 CI；页面回归依赖本机 Chrome 且不在 `npm test`；`web/test/cdp.mjs:13-15` 硬编码 Windows
  Chrome 路径。`fetch:assets` 的模型 URL 用 `/latest/`，未锁哈希。
- 大文件与长文件：`app.js` 3425 行、`eval-test` 3225 行、PLAN 205KB；`multi-test` 有 28 条
  正则读源码的断言，重构易误报。
- 文档硬矛盾（本轮已修一部分，见 22.7）：README「15 个注册动作」实际 16；README「已知限制」
  称「没有任何带逐帧标注的实拍素材跑过」与 583 帧 pilot 冲突；PLAN §19.3「仍为 0 个数字」
  与 §19.16 冲突；`web/accuracy.json` 3/3/3 与文档 5/1/4 冲突；IDEA 仍称「下蹲已下线」。

### 22.5 风险清单（按可交付性）

| 级 | 风险 | 影响 | 处理 |
|---|---|---|---|
| P1 | 证据链：代理标注 + 调参同集 + 单段单机位 | 现有数字不能对外，也不能证明泛化 | profile 定版后留出人/机位复评 |
| P1 | ~~`drain_sample` 未过 `legs_trusted`~~ | 遮挡/背身场景误报，正是 pilot 承诺区 | 已修（§19.17）+ 伪骨架回归 |
| P1 | 许可：AGPL 权重进 pilot；MOT17/公开视频非商用 | 商用交付阻断 | 换检测器/买授权；数据许可入清单 |
| P1 | 页面/文档口径过期 | 演示时显示旧数，损害可信度 | 重生成 accuracy.json；文档校验 |
| P2 | Hold 断档计入时长 | 停顿 FP、抖动 | 明确语义并配回归 |
| P2 | 伪人残帧 / scale / bbox 口径 | 手归属、ROI、ID 稳定性 | person 证据、scale 髋可见性、bbox 只取可见点 |
| P2 | 硬编码阈值（`0.4·scale`） | 换机位不能只改 profile | 移入 params 并校验 |
| P2 | 无 CI、页面回归未自动化 | 回归靠人 | 加 CI 矩阵（Node + headless Chrome） |
| P3 | 模型 latest 未锁、工具 Windows-only | 复现性 | 锁版本、跨平台探测 |

### 22.6 建议路线

**0–1 周（口径与可信度，低成本）**
1. 用当前 profile 重生成 `web/accuracy.json`，让页面与 PLAN/README 同数；保留
   「n<20 显示样本不足」。
2. 修 README/IDEA 的过期数字与矛盾（本轮已做，见 22.7）；加一个文档校验脚本，
   对动作数、测试数、准确率、行数做自动比对。
3. 把 pilot 帧 + labels + accuracy.json 版本化，或写哈希清单 + 一键重建脚本；
   现在 `eval-data/*` 与 `web/accuracy.json` 全被 ignore，克隆无法复现任何数字。
4. `npm test` 进 CI；页面 headless 回归另开一条可容忍环境缺失的 job。

**1–3 周（识别质量）**
1. `drain_sample` 过 `legs_trusted`；补遮挡/背身用例。
2. Hold 的 gap 语义定版（计入或不计入），加回归；pilot 的 1000/600 组合重评。
3. 事件冷却/合并（同一事件 1.5s 内复发不另起段），先离线复算 19.2–20.2 与 17 次抖动。
4. 特写弃权门：人体框大部分落在设备框/ROI 内时 operating/near 弃权；用 8 段硬负例 +
   失败段复核，不吞真作业。
5. 清理 scale/bbox：`persons[].scale` 查髋可见性；bbox 只取可见点；跟踪放在人物门后。

**3–6 周（数据与验收）**
1. 3 人（1 人全程不参与调参）× 2 机位 × 2 光照，自有/授权素材；operating/near 各
   120 正段 + 120 反段（每人每机位 20+20），2–5s、15–30fps，约 9k 帧/动作。
2. 两人独立标注 + 仲裁报 κ；profile 只用 2 人/1 机位定，留出 1 人 + 1 机位跑 LOSO/留一机位；
   按 clip/人 cluster bootstrap，n=120 时 Wilson 半宽约 6–7pp（p≈.85），±5pp 需约 200 段。
3. 事件级报 recall/precision + 误报/小时 + 时延，并报 5/15fps 敏感性。
4. PPE 每 target 3 人 × 2 机位 ×（20 worn + 20 missing）= 240 段；手势 8 类 × 20 × 2 受试
   = 320 正段 + 反段；头部 6 分档 × 20 × 2 机位 = 240 段带角度真值。

**许可先决**：任何对外交付前，先定检测器许可（换 Apache/BSD 或买授权），并把
MOT17/公开视频从验收证据链里拿掉。

### 22.7 本轮文档同步

- 新增本节；README 的「15 个注册动作」改为 16（含 5 个已下线），「已知限制」中
  「没有任何带逐帧标注的实拍素材」改为与 583 帧 pilot 一致的口径；IDEA 的动作清单去掉
  「下蹲已下线」的错误表述。
- `web/accuracy.json` 由 `npm run accuracy` 重生成（文件被 ignore，仅本机生效）。
- 评估后的 P1 修复：`drain_sample` 腿证据门，见 §19.17；`sampling-test` 39→41、
  `npm test` 1777→1779。
- 除该门外，未改任何阈值、模型与判定逻辑；本节结论全部来自只读评估与复跑。

### 22.8 退役动作清理（2026-12-07）

按「初始版本残留」把已下线动作整套删掉，而不是继续用 `retired` 标记半留半留：

| 删除对象 | 范围 |
|---|---|
| 挥手 `wave` | 信号（`wave.*`、`_oscillation`、腕部历史窗）、`actions.holds.wave`、注册表条目、armhint 文案、测试 |
| 抱臂 `crossed` | 信号（两腕顺序翻转）、`arm.crossed.ySpan`、`holds.crossed`、条目、文案、测试 |
| 叉腰 `on_hips` | 信号（腕-髋距离 + 肘外张几何）、`arm.onHips.*`、`holds.hips`、条目、文案、测试 |
| 前/侧平举 `arm_front` / `arm_side` | 四个布尔信号、`holds.front/side`、条目、文案；方位角门的唯一消费者「指向」改吃新的 `point_dir_L/R`（水平 + 腕高 + 伸直 + 朝前/侧，背身用身体口径） |
| 鼓掌 `clap` 计数 | `RepCounter` 类、`actions.reps.clap`、`gates`/`countBlocked`/`repPhase.clap` 导出、胸高度门 `chest_height`、`arm.chest`、条目、文案、测试 |
| 深蹲/俯卧撑计数 | 参数早已删除；本轮把注释、拟合映射、文档里的残留一并清掉 |

- 注册表不再有 `retired` 条目：`ARM_ACTIONS` 11 条、`REP_ACTIONS` 1 条（拿取）。旧导出里
  这些标签会被评估器报「未知动作」，这是有意为之——引擎已经不产出对应 flag，静默算 0 更糟。
- 兼容面：`hands_close` 仍在（`drain_sample` 用）；`azimuth_*` 仍在（指向/取样用）；
  `point_dir_L/R` 是新增字段，旧导出没有时按 `false` 处理。
- 测试：`npm test` 1828→**1772**（logic 377→335、armhint 77→72、eval 507→507 持平但内容换成拿取口径、
  bodyfacing 76→75）；`node scripts/check-docs.mjs` 7/7 通过。
- 文档：README 能力清单/测试数字、`docs/signals.md`（§三·六/三·七/三·八/四/六/六·五）、
  `docs/eval.md`（labels 示例/计数口径/拟合映射）、`docs/frame-schema.md` 同步。

### 22.9 真实素材回归集与动作范围收窄（2026-12-18，A 路线第 1 轮）

用户反馈「基本所有素材跑出来都有问题」。实测：把 `eval-data/incoming` 里 9 段真实导出用当前 main 重放——
默认档下 operating/near 因 `roi=null` 不判（0/4、0/5），其余几乎不出；换 `refuel` 档（从 58s 演示片搬的
ROI）后大片误报（walk / b787 转身 / 蹲姿持管段都判 operating）。结论：不是关键点模型的问题（骨架贴合
良好），是阈值贴着 58s 演示片拟合 + 一道门接一道门砍召回。

**新建真实素材回归集** `eval-data/real-eval/`（AI 看抽帧接触表人工标注，5 段 765 帧；带骨架接触表
`skel-sheet.jpg` 在 `eval-data/incoming/_inspect/lbl-*`，核对页 `review.html`）：

| clip | 源视频段 | 标注 |
|---|---|---|
| real-b787 | b787_jar 340–360s | operating 正例 2 段（背身面板）、`!operating` 1 段（转身交谈）、near 2 段 |
| real-xfmr | transformer_sample 0–60s | crouch/drain_sample/operating/near_equipment 全程正例；`!stand`、`!arms_open/!arm_raised/!hand_head/!point` |
| transformer-crouch-seg2 | 同片 75–115s | 75–105s 同上；105–115s 持管看/盖塞 → crouch 正例、`!operating`/`!drain_sample`、`!arm_raised`/`!hand_head` 只标到 105s |
| real-a320 | a320_box 190–220s | near 正例 1 段；`!operating`；hands-only 段 `abstain`（handsonly+occluded） |
| real-walk | pose-test-vp8 0–3s | 负例对照：`noArm`、`!operating`、`!near_equipment` |

**基线（`--dir eval-data/real-eval`，refuel 档 / 默认档）：**

| | operating | near_equipment | drain_sample | crouch | 杂散手臂 FP 段 |
|---|---|---|---|---|---|
| 默认档（改动前后同） | 0/4（不判） | 0/5（不判） | 1/2 | 2/2 | 改前 armsOpen 2、armRaised 1、handAtHead 2 → **改后 0** |
| refuel 档（改动前） | 4/4 recall、4/8 精确率 0.50 | 3/5 | 1/2 | 2/2 | 同上 |
| refuel 档（改动后） | 4/4、0.50（未变） | 3/5（未变） | 1/2（未变） | 2/2 | **0** |

**本轮改动（只加门，未动既有阈值）：**

1. `signals.js` `armsOpen`：两侧腕 2D 高度须在肩高附近（`signals.arm.openWide.maxWristDrop=0.25`）——
   蹲姿双手在膝前时 2D 抬臂角/伸展距离同样命中，误报帧腕低于肩 0.27~0.88 躯干长（94/95 帧）。
2. `signals.js` `armRaised`：3D `elev_torso<75°` 之外还要求 2D 举手（腕高于肩 `raisedMargin`×scale）——
   蹲/伏身时躯干前倾造成的假抬手（18/28 帧）。
3. `signals.js` `handAtHead`：要求鼻尖高于肩线（`signals.arm.head.noseAboveShoulder=true`）——
   低头凑手（xfmr 10.9–12.3s，4 帧）不算「手在头部」。
4. 标注复核修订：seg2 105–115s 持管对光看/盖塞时手在脸侧，「手在头部/举手」可为真，`!arm_raised`/`!hand_head`
   由 75–115s 收到 75–105s（原标注过断言）。
5. 测试：`logic-test` 335→**338**（新增 3 条：低腕不算张开双臂、3D 举手但 2D 腕在肩下不算、鼻尖低于肩线不算手在头部）；
   `npm test` 1772→**1775**，23 套件全绿；`node scripts/check-docs.mjs` 8/8。
6. 文档：`docs/signals.md`（`open_wide`、`reach_head`、`raised_sel`、`both_hands_up`、`elev_torso` 与 §四阈值行，补 2026-12-18 三道门；§一·五与 §三·六「手在头部/油样取样」口径对齐）、README（测试数，以及举手/张开双臂/手在头部的两道 2D 门说明）。同时按 §22.8 清理了其他文档中已删动作的残留（README、`docs/eval.md`、`docs/frame-schema.md`、`docs/data-collection.md`、`docs/signals.md`、`IDEA.md`；删除记录只留在 §22.8），并修正 `eval-data/real-eval/README.md` 的章节引用（§23 → §22.9）。

**未修 / 边界（下一轮）：** operating 精确率 0.50 的 4 次误报全部来自「把 58s 的 ROI 套到别的机位」
（b787 转身、walk、seg2 持管）——结论是默认档不判 operating/near（`roi=null` 已如此，页面 hint 有「没有 ROI 不判」），
要判必须按机位重画 ROI/重标定；near_equipment 漏 2 段（a320 导出 190.1–191.1 未检出人、b787 354.5s 后 overlap 0.2–0.7 未达 0.3）；
drain_sample 漏 xfmr 0–60（腿证据不可信 → `drainCrouched` 恒 false）；a320 hands-only 段硬判 handAtHead（特写被 Pose
脑补成「人」，§19.16 的已知边界，需要外观/人体检测证据）。`--fit` 只覆盖 stand/sit/armRaised/reaching，本数据集
产不出 operating/near/drain 的自动阈值（报告会警告 68 个分位桶不在映射表），本轮 3 个新阈值按实测分布人工定。

### 22.10 P0：人体证据门与 profile 机位绑定（2026-12-22）

针对 §22.9 剩余误差先做 P0（不改 12-18 的三个阈值）：

1. **人体证据门**：`signals.js` 新增 `body_evidence`——肩点可见且非外推、躯干轴可用
   （`torso`/`head`）、`uprightness > 0`（躯干不水平/倒置）、框形状过 `upper_body` 同一放宽门、
   躯干轴用到的髋点非外推。`actions.js` 在 `body_evidence === false` 时不判 `handAtHead` /
   `armRaised` / `bothHandsUp` / `armsOpen` / `oilSample`（缺字段的旧信号 fail-open）。
   针对手/设备特写被 Pose 补成的人（a320 193.5–207.5s：bbox 388×153、`uprightness≈0.08`）；
   信号层原始值不变，由动作层拦截。
2. **profile 机位绑定**：`readProfile` 读可选 `camera`（字符串/数组）；`evaluate.mjs`
   对**含正例段**的素材在 `labels.camera` 与 profile `camera` 不匹配时默认报错退出（`--compare` 同样），
   仅 `--allow-camera-mismatch` 可继续诊断重放（报告头写警告 + `profileCamera` 回显）；
   **只有反例段**的素材（如 `incoming/neg-eq` 的跨机位硬负例）只写告警放行（不误拦
   `npm run eval` / `npm run accuracy`）；机位检查在 `--resample` 之前。`refuel*.json` 与
   `pilot-panel.json` 绑定 `camera: "refuel-demo"`（58s 演示片机位），拦住把其它机位素材套
   `refuel` ROI 的用法（§22.9 的 4 次 operating 误报来源）。
3. **real-eval 复跑**：a320 弃权段由「通过 0/1、误断言 handAtHead 1 帧」变为 **通过 1/1、0 帧误断言**；
   默认档/`refuel` 档的 operating / near_equipment / drain_sample / crouch 指标与 §22.9 相同
   （默认档仍 0/4、0/5 不判；`refuel` 档跨机位报告头带警告，复跑需 `--allow-camera-mismatch`）。
4. **测试与文档**：`logic-test` 338→**343**（+5：伪人 `body_evidence=false`、原始 `head_near`
   仍真、动作层 5 个手臂动作全不成立、直立人 `body_evidence=true`、旧信号 fail-open）；
   `eval-test` 507→**511**（+4：camera 匹配通过、含正例段不匹配默认报错、`--allow-camera-mismatch` 写警告、纯反例不匹配放行并写软警告）；
   `npm test` 1775→**1784**，23 套件全绿；`docs/signals.md`（`body_evidence`、人体证据门）、
   `docs/frame-schema.md`、`docs/eval.md`（profile `camera` 字段）、`README` 同步；`check-docs` 8/8。
5. **real-eval 基线只保留 `refuel` 档（2026-12-22 晚）**：默认档（不带 `--profile`）没有 ROI，
   operating / near_equipment 恒不判（`roi=null`），硬跑只会得到 0/4、0/5 的伪召回；从
   `eval-data/real-eval/README.md` 基线表删去默认档行、不再产出 `report-default.md`，回归只跑
   `refuel` 档（`--allow-camera-mismatch`）。默认参数本身不动：它是所有 profile 的差分基线、
   通用动作（stand/sit/crouch/手臂）与单测的兜底，页面下拉的「默认阈值」也保留。

**未做（P1/依赖数据）**：`near_equipment` 的 `minOverlap` 0.3→0.2 + `uprightBoxRelaxed`
需要 b787 机位的 ROI/设备框标注后逐档标定，本轮不盲改默认；drain_sample 腿证据降级路径、
新阈值 `--fit` 映射与阈值扫描表留待下一轮。

### 22.11 pilot 口径回正：Hold 修正后的基线是 4/2/4（2026-12-22）

2026-12-22 在 main 上实跑 `npm run eval` / `npm run accuracy`（`eval-data/incoming` + `pilot-panel`，
9 段 / 583 帧）：operating **4TP/2FN/4FP（R 0.667 / P 0.50，Wilson 0.300–0.903 / 0.215–0.785）**，
near_equipment 5/1/2 不变；而 README、`docs/eval.md`、本文件 §19.16/§19.17/§22.2/§22.3 与
`web/accuracy.json` 仍写着 12-03 的 5TP/1FN/4FP（paramsHash `fnv1a:d5a7625f`，现在 `e6734eb2`）。

**定位**：同一份数据按提交二分（worktree 复跑 `evaluate.mjs`）——`96c137e` = 5/1/4，
`86d9509`（12-07 Hold 语义修正：`maxGap` 断档不再计入保持时长）起 = 4/2/4，之后
`d0e4d3a` / `6346a47` / `90d7430` 都是 4/2/4；near 一直是 5/1/2。

**丢的是哪段、为什么算对**：`refuel-operating-demo` 的 24.44–31.74s 正例段（原 TP）。
逐帧时间线（`pilot-panel`，5fps）该段 pose 检出断续：窗口 37 帧里 18 帧人未检出（EMPTY，
最长一段 27.3–28.5s 连续 7 帧），`operating_any` 为真的只有 11 帧：24.9/25.1/25.3、
26.3–27.1（连续 5 帧）、30.3/30.5、31.7。
- 旧 Hold：从 24.3s 起算 `since`，24.5s 只有 1 帧 false（200ms，在 600ms maxGap 内不断开），
  24.5→24.9s 的 400ms 断档（含 24.7s EMPTY）照算进时长，25.3s 凑满 1000ms → active；
- 新 Hold：扣掉 400ms 断档后 25.3s 有效只有 600ms；之后最长连续真值 26.3–27.1s 800ms，
  27.3–28.5s 连续 7 帧无人检出（27.1→28.7 真实帧间隔 1600ms > 600ms 直接打断）→
  有效时长始终 < 1000ms，不再成立。
结论：**4/2/4 是 Hold 语义修正后的正确基线**；丢掉的是旧算法把「不足 1s 的碎片 + 断档」
凑出来的伪 TP，不是新 bug。不回调阈值（把 1000ms 降回 0.6–0.8s 等于放弃「持续作业」语义）；
要召回该段只能靠更密的检出/导出（5fps 下断档 0.4–1.4s）。同段 near_equipment 仍成立
（near 的 5 个 TP 含该段），说明人确实在设备旁，只是 operating 的手臂证据够不到 1s 连续。

**处置**：同步 README（3 处）、`docs/eval.md` 当前口径块、本文件 §19.16 / §19.17 / §22.2 / §22.3；
重跑 `npm run accuracy` 刷新 `web/accuracy.json`（generatedAt 2026-12-22，paramsHash
`fnv1a:e6734eb2`，operating 4/2/4、near 5/1/2）；`npm run eval` 失败仍 9 条期望
（operating 4 FP + 2 FN、near 1 FN + 2 FP），`check-docs` 8/8、`npm test` 1784 不变
（本轮仅文档 + 本地 accuracy.json，无代码改动）。
教训：86d9509 改 Hold 语义却在 §19.17 写「pilot 数字不变」，之后一直没人重跑；
CI 只跑 `npm test` + `check-docs --skip-tests`，而 `check-docs` 只核对文档与 accuracy.json
互相一致，不会发现「数字过期」——改阈值 / Hold 语义的提交必须把 `npm run eval` +
`npm run accuracy` 列进检查单。

---

## 23. 2026-12-22 背身上半身检人召回（整理后的修复）

**现象**：`eval-data/incoming/b787-vcheck-4s.mp4`（b787 取样罐目视检查末 4s，20 帧 @5fps，`refuel` 档）「没有任何一帧识别准确」：
20 帧只有 9 帧检出人（`person_count` 0/1/2 抖动）、`posture` 全 null、`operating` 只在 #19（3.9s）成立一帧。

**定位（实测）**：

- 不是人物门、也不是 12-22 新加的人体证据门：`personGate.enabled=false` 只多 1 帧（#12）；`personGate.hand.enabled=false`
  导出的 sha256 与基线逐字节相同；有人帧的 `body_evidence` 全为 true、`upper_body` 全为 true。
  是 **MediaPipe PoseLandmarker（full，VIDEO 模式，detConf/presenceConf/trackingConf=0.5）在这段背身上半身构图下召回 ~45%**
  （IMAGE 模式 detConf 0.3 也只有 10/20；0.1 时 15/20，但漏的帧集合与 VIDEO 不同）。
- 漏检帧让 `upper_*` 的 `streak: 4` 与 `operating` 的 `Hold(1500ms, maxGap 600)` 一直重置：9 个有人帧的
  `operating_gate` 全是 ok（`operating_any=true`），但最长连续只到 4 帧（0.8s）。
- `oil_sample` 即使人连续在也不会成立：`sample_R` 只在 3.1s 一帧为真；3.3s `reach_head_R=0.47` 过了距离门，
  但 `azimuth_body_R=165.6°` 被「手在身体前方」门拒——背身时 `body.facing` 被模型判成 `front`，3D 方位角不可靠
  （已知的背身 180° 歧义，见 docs/signals.md §三·八·七）。

**改动**：

- `perception.single.detConf / presenceConf / trackingConf` 可配（默认仍 0.5/0.5/0.5，不改全局行为）；
  `app.js initEstimator()` 传给 `createEstimator`；`validateParams` 校验 (0,1]。
- 新增实验档 `web/profiles/experiments/b787-vcheck.json`：`refuel` 档参数 + single 0.3/0.3/0.3 +
  单人漏检回退（IMAGE 模式复用多人估计器）0.1/0.1（`perception.multi.detConf/presenceConf`）。ROI 未按本机位重画。
- 实测（`deterministic-replay --fps=5`，同一 4s 片段）：检出人 **9→16/20**（缺 #4/#5/#9/#10，1.7s 起连续），
  `operating` **1→10 帧**（1.7s 起），`upper_upright` **0→4 帧**（0.7s、3.5s 起）；`oil_sample` 仍不成立（方位角门未动）。
- 测试：`logic-test` 343→**346**（+3：值域、类型、默认值/可覆盖），`npm test` 1784→**1787**；README 数字同步。

**未做**：`oil_sample` 背身方位角门、`posture.upper.uprightGt=0.75` 的抖动（这段 uprightness 在 0.31–0.85 之间跳，
streak 4 很难连上）——应等在 4s 片段上完成人工标注后用 `--fit` 标定；既有导出不重跑。

---

## 24. 2026-12-23 RTMPose 感知层落地（默认档 rtmpose-m）

**范围**：浏览器端姿态感知从 MediaPipe Pose 换成预训练 ONNX（不重训）：`rtmpose-m` / `rtmpose-s` =
**RTMDet-nano 人框（320×320，内置 NMS）→ RTMPose body7 SimCC COCO-17（192×256）**，走
`onnxruntime-web` WASM；手部仍是 MediaPipe HandLandmarker。模型下载/校验进 `scripts/fetch-assets.py`
（zip 成员提取 + zip/文件双 sha256 + `.onnx.json` sidecar，主源 OpenMMLab、失败回退 HF 镜像），
`npm run fetch:assets` 幂等复跑通过。**未 commit**；回滚指针 `backup/pre-rtmpose-20261223`（`bc277bd`）。

**改动要点**

- `web/js/pose-rtmpose.js`（新增）：RTMDet 预处理（BGR + mean[103.53,116.28,123.675]/std[57.375,57.12,58.395]）、
  top-down 裁剪（padding 1.25、192:256 不拉伸）、SimCC 解码（输出已是 0~1 分值，**不套 softmax**）、
  `resolvePersonGateForModel`（按档位解析人物门）、`shouldReuseDetBoxes`（`detIntervalMs` 人检间隔复用，
  只按媒体时间 `tsMs` 判定，保证确定性回放可复现）、`smoothBoxes`、`rgbaToDetChw` 等纯函数。
- `web/js/pose.js` / `app.js`：按 `isRtmposeModel(model)` 路由（`poseSlot` / `multiSlot` 代次保护、自检 K===17）；
  `detectVideo/detectImage/detectMulti*` 的 RTMPose 分支返回 Promise，`loop()` 加 `loopBusy` 重入保护 +
  `poseRunGen === runtimeGen` 代次校验 + `superseded` 静默取消；`resetPoseState()` 清人框 EMA。
  COCO-17 填入 `mediapipe33` 的 17 个槽位、其余 `null`：`kp_head=null`（头朝向不可用；PPE 头部框退鼻尖兜底）、`kp_world=[]` 自动退回 2D。
- `web/js/params.js`：新增 `perception.rtmpose`（`detScoreThr 0.3 / maxCandidates 3 / detIntervalMs 250 /
  bboxPadding 1.25 / bboxSmoothAlpha 0.5 / scoreScale 1 / scoreOffset 0 / gateMinScore 0.35 / gateMinAnchorVis 0.2`）
  与值域校验。MediaPipe 档位的 `personGate` 默认值（0.55 / 0.4）一个数字未改；RTMPose 档位用
  `perception.rtmpose.gateMin*`，profile 显式写 `perception.personGate.minScore/minAnchorVis` 时以 profile 为准。
- `web/js/app.js` 设置迁移：`settingsVersion: 2`，老 localStorage 里存的 `full` 不再盖掉新默认 `rtmpose-m`。
- `serve.py`：加 `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`
  （`crossOriginIsolated=true`，onnxruntime-web 才开多线程 WASM；`numThreads=min(4, hardwareConcurrency)`，`proxy=true`；
  `objects-onnx.js` 与 `pose-rtmpose.js` 共享同一份 ORT 模块实例）。**换不带这两个头的服务器会退回单线程，更慢**。
- **页面级 bug 修复（本轮实测发现）**：`#modelSel` / `#delegateSel` 的 `change` 回调原来只在
  `mode !== 'idle'` 时重建估计器。页面带 `?src=` 启动时默认档在后台加载、此刻 `mode` 仍是 `idle`，
  切下拉会被跳过 → 下拉显示 `full`、实际仍跑 `rtmpose-m/wasm`（`headless-multi.mjs [1]` 超时、`rtm-multi-repro*.mjs` 就是它）。
  改为 `mode !== 'idle' || estimatorReady || initPromise` 时都 `initEstimator()`。
- `web/test/rtmpose-test.mjs`（新增，**55 项**）进 `npm test`；新增 `npm run check:rtmpose`（`web/test/headless-rtmpose.mjs`，
  页面级）：默认档 rtmpose-m / 后端起 / 背身 4s 20 帧人框 ≥16、personGate 后 ≥16、operating ≥8 / 无 JS 异常。
- `web/test/headless-multi.mjs`：脚本开头显式把模型切回 `full`（保持它原本验 MediaPipe 链路的职责）。

**已实测通过（真实数字）**

| 项 | 结果 | 怎么测的 |
|---|---|---|
| 纯 Node 单测 | **24 文件 1842 项全绿**（rtmpose-test 55） | `npm test` |
| 文档一致性 | 修正 README 计数后 `check-docs` 9/9 | `node scripts/check-docs.mjs` |
| 资产幂等 | 9 项模型 sha256 全一致（含 rtmpose-s/m、rtmdet-nano） | `npm run fetch:assets` |
| 背身 4s 20 帧（`b787-vcheck-4s`，refuel 档，`?det=1`） | MediaPipe `full`：人 **5/20**、operating **0**；`rtmpose-m`：人 **20/20**、operating **12**、`timing.pose` EMA **~260ms**（p50 step ~290–320ms）；`rtmpose-s`：人 **20/20**、operating **12**、EMA **~155ms**（avg step ~200ms） | `eval-data/incoming/_inspect/rtmpose-cdp-smoke.mjs`（8791） |
| 确定性回放 | 同一素材 `--model=rtmpose-m --fps=5` 两次逐帧 sha256 完全相同 `3b65b67a…`、`skipped=0`；100 帧 `real-b787` 复导与 12:14 的 `rt-m/real-b787.jsonl` 逐帧 sha256 相同 `3e3ff41a…` | `scripts/deterministic-replay.mjs` + `node scripts/replay-consistency.mjs`（页面 actions 与离线 replay 逐帧一致） |
| 实时播放 FPS（9s 自动播放，`fpsCap=30`，4 线程 WASM） | `rtmpose-m` **3.4 FPS**、`rtmpose-s` **6.4 FPS**、MediaPipe `full` 26.4 FPS | `_inspect/rtm-realtime-fps.mjs`（文件播放，不是摄像头） |
| real-eval A/B（5 段人工标注 765 帧，同一批原视频 + `--fps=5`，`refuel` 档，`paramsHash fnv1a:2bf4e5ac`，报告在 `eval-data/rtmpose-eval/report-*.md`，不进 git） | 三模型 `operating` **4/0/4**、`near_equipment` **4/1/0**、`crouch` **2/0/0** 相同；`drainSample`：full **1/1/0**、rt-m **0/2/0**、rt-s **1/1/0**；`real-xfmr` 上 rt-m/rt-s 多出 3 个杂散 flag（armRaised / armsOpen / handAtHead 各 1 FP），full 为 0。`rt-m` 在 `real-a320` 150 帧全 0 检出（= 手部/设备特写无躯干，不造伪人；near_equipment 正例 190.1–191.5s 漏，与 full 同为该段 FN） | 三个模型分别 `deterministic-replay` 导出 5 段 → `evaluate.mjs --profile web/profiles/refuel.json --allow-camera-mismatch` |
| 页面级回归 | `headless-multi` **23/0**（修复下拉切模型后）、`headless-pose-switch` **11/0**、`headless-handsonly` **7/0**、`headless-ppe-onnx`（ONNX 物体后端，5 框 person×2/vest/no_helmet/helmet）通过、`headless-rtmpose` **10/0**、`_inspect/rtmpose-multi-smoke.mjs` 默认档双人出 2 轨（2 verdicts）无 JS 错 | 8791 端口（另起动，未动 8765） |
| 骨架贴点目视 | `rtmpose-check/{b787,a320,xfmr}-sheet.jpg`：背身作业肩肘髋膝贴在工人身上、无设备错位；xfmr 双人蹲姿几何正确 | `_inspect/rtmpose_visual_check.py` |

**未实测 / 推断（别当证据）**

- 摄像头实时路径仍无自动化（帧率数字只来自文件自动播放；摄像头还需要真人场景）。
- `pilot-panel`（583 帧 + 物体框）没有用 RTMPose 重跑；README / `docs/eval.md` / `web/accuracy.json` 的
  pilot 数字**仍是 MediaPipe `full`**，本轮不改。RTMPose 阈值（`gateMin*`、`detScoreThr`、`detIntervalMs`）
  只在一段 4s 素材与 5 段 real-eval 上验证，跨机位 / 换人未校准。
- `drainSample` 掉到 0/2 与 3 个杂散手臂 flag 的根因（背身/蹲姿下 2D 位置门阈值还是 MediaPipe 分布）未修；
  要修先补标注再用 `--fit` 标定，不在单段素材上再调。
- 手部（MediaPipe HandLandmarker）、PPE 的准确率影响未量化；`kp_head=null` 后头朝向不可用
  （`headPose` 返回 `visible:false`，不是鼻尖近似；只有「不参与 11 个动作判定」的代码事实）。
- 3D→2D 回退（`kp_world=[]`）由 `signals.js: length>=33` 分支与导出数据观察到，但没有逐动作 A/B（推断）。

---

## 25. 2026-12-23 RTMPose 判定分数与判定阈值重写

**范围与硬边界**：按替换后的 RTMPose SimCC 分数分布与纯 2D 几何，重写下游信号/动作的判定分数与阈值。
MediaPipe 三档（`full`/`heavy`/`lite`）与旧无 `meta.model` 导出逐位不变；不改 `web/accuracy.json` 与
README / `docs/eval.md` 的 pilot 数字；全程未 `git commit` / `git push` / `git add -A`。

**回滚方式（文件级快照，别用错分支）**：

- 本轮改动前快照目录：`eval-data/incoming/_inspect/backup-before-rtm-thresholds/`，还原 = 按其中 `MANIFEST.txt`
  把各文件拷回原相对路径（`cp` 覆盖即可，本轮没有新增需要删除的 `web/` 源文件）。
- `MANIFEST.txt` 原为 24 项，收口时发现漏列了 3 个本轮开始前未被上一轮改动（即改动前等于 `HEAD` `bc277bd` 原样）的文件：
  `web/js/signals.js`、`web/test/eval/replay.mjs`、`docs/signals.md`。已把这 3 个文件的 `HEAD` 版本按 CRLF 补存进快照目录，
  `MANIFEST.txt` 现为 **27 项**（原 24 项清单另存 `_inspect/MANIFEST.before-add-3files.txt`），按清单拷回即可完整还原本轮全部改动。
- **不要**用 `backup/pre-rtmpose-20261223`（指向 `bc277bd`）`git restore` 来回滚本轮——那会把上一轮的整套 RTMPose 集成一起抹掉。

**改动要点**

- `web/js/params.js`：
  - SimCC 分数线性校准 `perception.rtmpose.scoreScale = 1.6 / scoreOffset = -0.1`（`clamp01(v*scale+offset)`，不套 softmax）；
    `personGate` 对 RTMPose 用 `gateMinScore 0.42 / gateMinAnchorVis 0.25`（作用于校准后分数；MediaPipe 仍 0.55/0.4）。
  - 新增纯函数 `isRtmposeModel(model)`、`resolveParamsForModel(overrides, model)`：MediaPipe/未知模型走 `resolveParams`（逐位相同）；
    RTMPose 合并顺序为 `DEFAULT_PARAMS` → `perception.rtmpose.thresholds`（profile 同名字段可补充）→ **profile 顶层显式 `signals/actions` 覆盖**；幂等。
  - `DEFAULT_PARAMS.perception.rtmpose.thresholds`（仅 RTMPose 档生效，括号内为 MediaPipe 全局默认、未改）：
    `signals.minScore 0.42`（0.45）、`minTorsoVis 0.35`（0.4）；`arm.maxReach 1.8`（`null`）、`raisedElevMax2d 70`（`null`）、
    `head.maxDist 0.4 / aboveShoulder 0.15`（0.55 / 0.5）、`azimuth.fallback2d true`（`false`）、
    `drain` 膝角 `minKnee 15 / maxKnee 165 / weakKneeFrom 130`（60 / 120 / 110）与 `wristHipMax -0.1`（`null`）等。
  - `validateParams(overrides, model)` 支持第二参并按模型合并后校验新字段。
- `web/js/signals.js`：`armUsableL/R` 加 `reachPlausible`（腕-肩距/scale 超 `maxReach` 判该侧腕不可用）；`raisedL/R` 加
  `elevOk2d`（`elev < raisedElevMax2d`）；`drainSample` 加 `drainWristHipOk`（双腕 `(wristY − hipY)/scale <= wristHipMax`，
  图像 y 向下为正，−0.1 表示腕须在画面髋线上方至少 0.1 躯干长，主要拦走路垂臂在 `noArm` 的假放油）；`pointDir` 支持
  `fallback2d`（动作层 `point` 仍要求手部模型判出 `pointing`/`gun` 且 `extend_L/R`）。诊断字段定名为 `sig.arm.drain_wrist_hip_ok`
  （不在导出白名单；收口时同步修正了 `signals.js` 里把该门误写成「低于髋」的内联注释，并跑过单测确认页面导出与离线一致口径不受影响）。
- `web/js/pose-rtmpose.js`：`RTMPOSE_DEFAULTS` 同步 `scoreScale 1.6 / scoreOffset -0.1 / gateMinScore 0.42 / gateMinAnchorVis 0.25`；
  `isRtmposeModel` 从 `params.js` 单源 re-export。
- `web/js/app.js`：`refreshPersonGateCfg` 扩为 `refreshModelScopedParams(model)`，同时刷新 `personGateCfg`、按
  `resolveParamsForModel` **重建 `PersonPipelines`**、同步 `signalsCfg`/`holdsCfg`/`operatingCfg`/`operatingHolds`/
  `nearEquipmentCfg`/`nearEquipmentHolds`/`operatingRoi`/`handVisMin`/`scaleCfg`（保证 tooltip 阈值与实际一致）；
  在 `applyParams()`、`initEstimator()` 成功后、`#modelSel change` 三处调用。
- `web/test/eval/replay.mjs`：`replay()` 入口按 `frames?.meta?.model` 调 `resolveParamsForModel` 后传给 `replaySingle`/`replayMulti`；
  **未改** `replaySingle` 不做 1s 断档重置的旧逻辑（避免改动 MediaPipe 既有离线指标）。
- `web/test/rtmpose-test.mjs`：55 → **80 项断言**（校准、优先级/幂等/非法拒绝、各新门开关与端到端、`replay` 分派等）；
  `docs/signals.md` 新增 §三·十总表与交叉引用。

### 已实测（真实命令与数字）

| 项 | 实测结果 | 命令 / 位置 |
|---|---|---|
| MediaPipe 逐位不变 | 新代码重跑 MediaPipe `full` 的 `real-b787`（`--fps=5 --start=340 --end=360`）与改动前导出逐帧比：`persons`、`actions`、`signals` 差异均 **0/100 帧** | 新导出 `eval-data/rtm-thresholds/mp-check/real-b787.jsonl`，对照 `eval-data/rtmpose-eval/mp-full/real-b787.jsonl` |
| 确定性回放 | `rtmpose-m` 对 `real-b787` 两次真浏览器导出逐帧 sha256 完全相同：`dfdfad924f563f40ac38cbdf01408e20a05296defaea4c788e3631d48b4acf2c`，两次 `skipped=0`，`detMatch: true` | `eval-data/rtm-thresholds/determinism-summary.json`、`batch-report.json` |
| 纯 Node 全量测试 | `npm test` 退出码 **0**；24 个测试文件、行首 `ok` 行实测 **1867** 项；`rtmpose-test.mjs` 单跑 **80/80**（字段改名后复跑仍 80/80） | 全量日志 `eval-data/rtm-thresholds/npm-test-full.log` |
| 文档一致性 | `node scripts/check-docs.mjs --skip-tests` 与全量 `node scripts/check-docs.mjs` 均 **9/9 通过**（`web/accuracy.json` 未改） | `scripts/check-docs.mjs` |
| 页面级无头检查（8791，带 COOP/COEP） | `check:rtmpose` **10/10**（`b787-vcheck-4s` 人框 20/20、personGate 后 20/20、`operating` 12/20，`poseEMA` 257.4ms）；`headless-pose-switch` **11/11**；`headless-handsonly` **7/7**；`headless-multi` **23/0（exit 0）** | 均在本轮收口无并发窗口单独运行；日志 `eval-data/incoming/_inspect/hp-multi-with-src.log` |
| `headless-multi` 之前 13 败的根因（已实证非代码回归） | 只传 `http://127.0.0.1:8791/web/`（**不带 `?src=`**）时，即使机器空闲、无导出并发，也稳定复现 **10 过 13 败**（`frames=0`、`verdicts=0`、`tracks=0`，但 `multiReady=true`）。原因是页面不带 `src` 停在 `idle` 不自动加载输入源，并非 CPU 抢占，也与 `refreshModelScopedParams` 无关。补上脚本默认素材 `http://127.0.0.1:8791/web/?src=/data/pose-test-two.webm` 后 **23/23 通过**，随后复跑 `check:rtmpose` 10/10、`pose-switch` 11/11 | 失败日志 `_inspect/hp-multi-rerun.log`、通过日志 `_inspect/hp-multi-with-src.log` |
| 跨机位 5 段 real-eval A/B（765 帧、5fps 同网格，`refuel` 档 + `--allow-camera-mismatch`） | **页面当场 `actions`**：`rtmpose-m` 为 `crouch` 2/0/0、`drainSample` **2/0/0**（MP `full` 1/1/0）、`nearEquipment` 4/1/0、`operating` 4/0/4，`armRaised`/`armsOpen`/`handAtHead` FP **全 0**；页面未通过 5 段与 MP 6 个未通过段中的 5 段完全相同（MP 多出的 `real-xfmr:drainSample` 已通过），`real-xfmr` 页面 9/9。`rtmpose-s` 页面/离线一致：`crouch` 2/0/0、`drainSample` 2/0/0、`nearEquipment` 4/1/0、`operating` 4/0/4，另多 1 个 `armsOpen` FP（`real-xfmr` 30.1s、30.3s 两帧） | `eval-data/rtm-thresholds/rt-m/`、`rt-s/`、MP 对照 `eval-data/rtmpose-eval/mp-full/`；报告 `report-rt-m.md` / `report-rt-s.md` / `report-mp-full.md`；页面口径 JSON `page-vs-replay-metrics.json` |
| 离线 `evaluate.mjs` 与页面差异的根因（已实证） | `rtmpose-m` 离线 `replay` 报 `drainSample` 2/0/1（多 1 个 FP 在 `seg2` 106.5s 单帧），原因是离线 `replaySingle` 不做 1s 断档重置（`seg2` 帧 149–156 约 1.6s 无人），残留状态凑亮 flag。把同一导出改走 `PersonPipelines` 回放后，`seg2` 与页面 `actions` 不一致帧从 **49 → 0**，`real-b787` 保持 **0**（`real-xfmr` 10 → 8，余 8 处为导出 `hands` 简化与边界差异）。未为消此离线假 FP 去收紧 `drain` 阈值 | `eval-data/incoming/_inspect/verify-pipelines-replay.mjs` |
| 同机位 `refuel58` A/B（`oil-sample-demo.mp4` 0–58s、290 帧、6 正/7 反，`refuel` 原生相机，不加 `--allow-camera-mismatch`） | `rtmpose-m` 页面与离线 `replay` 完全一致：`operating` **3/3/0**、`nearEquipment` **3/3/0**（7 个反例段全过、0 FP；漏的 3 段正例 `20.389–23.936s`、`37.1–39.263s`、`46.995–48.876s` 评估详情均为 `reach_L/R=null`、`observed: []`）。MP `full`（本轮同网格重导）页面与离线一致：`operating` **3/3/3**、`nearEquipment` **4/2/3** | `evaluate.mjs --dir eval-data/rtm-thresholds/refuel58-{mp-full,rt-m} --profile web/profiles/refuel.json`（exit 2 属有未过段正常返回），报告 `report-refuel58-*.md` |

### 未实测 / 限制（不要当已验证结论）

- **手臂与手部动作实拍正例缺失**：`arm_raised` / `arms_open` / `hand_head` / `point` / `oil_sample` 没有人工标注的实拍正例段。
  本轮对这些只验证了「反例误报压下去了」（且 `rt-s` 仍在 `real-xfmr` 有 1 个 `armsOpen` 段级 FP）；它们的正例召回只有合成骨架单测保证，实拍灵敏度未知。
- **跨机位泛化未验证**：real-eval 5 段是跨机位硬套 `refuel` ROI（`operating` 4 FP 两边模型都有，属 ROI 不匹配）；同机位只测了 `refuel58` 一段 58s 演示片。
  `pilot-panel`（583 帧 + 设备物体框）未用 RTMPose 重跑或标定，pilot 数字仍为 MediaPipe `full`。
- **2D 阈值的机位敏感性**：`drain.wristHipMax` 是画面内腕相对髋的 y 差（非 3D 高度），`drain` 2D 膝角区间（15–165°）与 `raisedElevMax2d` 都是 2D 投影量，
  受机位俯仰、侧拍角度影响；换机位需重标。
- **离线评估器口径限制保留**：`replaySingle` 不做 1s 断档重置的旧行为刻意未改（改了会动 MediaPipe 既有离线指标），因此评估 RTMPose 单人导出时，
  `drainSample` 等状态保持类动作应以页面当场导出或 `PersonPipelines` 回放为准。
- 摄像头实时路径、换人/体型泛化未测；RTMPose 下 `kp_head=null`（头朝向不可用；PPE 头部框走鼻尖兜底）、手部归属与 PPE 准确率的影响未量化。

---

## 26. 2026-12-24 RTMPose 更换后 code review 修复

- **图片路径回归（MediaPipe 档）**：`analyzeStill` 单人分支改回 `detectVideo(img, ts, …)`（单人道 MediaPipe 估计器建在 VIDEO 模式，`detectImage` 的 `detect()` 会抛「runningMode 必须是 IMAGE」）；已用无头 Chrome 复现修复前报错并复验通过。
- **参数校验接线**：`validateParams(overrides, model)` 在 `app.js applyParams`、`evaluate` 读 profile、`deterministic-replay` 预检、`replay-consistency` 都传入当前/profile 声明的 model；profile 写了 `perception.rtmpose.thresholds` 时即使当前是 MediaPipe 档也按 RTMPose 口径校验；补齐 `signals.minScore / minTorsoVis / visMin` 与 `signals.arm.head.{maxDist,aboveShoulder,noseAboveShoulder}` 值域。
- **指纹与准确率分模型**：`paramsHash(overrides, model)` 按 `resolveParamsForModel` 的生效参数哈希；页面 `activeParamsHash`、导出 `meta.params_hash`、`evaluate` 读 profile 与 LOSO 指纹都带模型；`accuracyStale(report, hash, currentModel)` 同时比对报告 `models`，切到 RTMPose 后不再把 MediaPipe `full` 的 pilot 报告当当前口径。
- **其他**：`applyParams` 不再在 `refreshModelScopedParams` 之后把 `handVisMin` 覆盖回 MediaPipe 值；`shouldReuseDetBoxes` 要求媒体时间不回退，`RtmposeEstimator.resetState()` 推进缓存代次（在途检测不再回写已重置的框缓存）；RTMPose 档切 `delegateSel` 只重建手部模型，不再清空已录帧/物体检测器；`docs/frame-schema.md` 更新 `meta.model/delegate/params_hash` 口径；删除临时交接文档 `docs/rtmpose-handoff.md` 与无引用的旧模型文件。
- **验证**：`npm test` 退出 0，24 个测试文件 **1877 项**全绿（`rtmpose-test` 87、`accuracy-test` 40；文档口径统一时复跑为 **1879**，见 §27）；`node scripts/check-docs.mjs` 全量通过。

---

## 27. 2026-12-24 文档口径统一与分支合并

**范围**：以当前工作区代码（默认档 `rtmpose-m`、RTMPose 阈值重写、§26 收口修复）为基准，逐篇核对 README / PLAN / IDEA / docs。
§24–§26 当时未提交的改动在本轮一并提交。

**文档修正**

- `README.md`：安装步骤补齐 `npm run fetch:ort`（`fetch:assets` 只下模型与 MediaPipe WASM ≈173MB，onnxruntime-web 1.31.1 ≈15MB 由 `fetch:ort` 单独下载）；「唯一有标注的评估/数据」改为两套口径（pilot 与 real-eval 素材/口径不同不合并）；目录模块数改为 27 个（≈13.4k 行）。
- `PLAN.md`：当前状态注明头部朝向在 RTMPose 默认档不可用（`kp_head=null`）；「唯一有标注的证据」改为「标注证据（两套）」。
- `IDEA.md`：FPS 改为实测值（MediaPipe `full` ≈26、RTMPose m ≈3.4 / s ≈6.4）；注明头部朝向需 MediaPipe 档。
- `docs/design.md`：§0/§4.1 浏览器首选改为现状（默认 RTMPose，MediaPipe 对照；手部仍 MediaPipe HandLandmarker）；§4.2/§8/§11 补实测 FPS 与「≥20 FPS 仅 MediaPipe 对照档达到」；许可口径与 `docs/licensing.md` 对齐（RTMPose/RTMDet 权重训练集条款未核完不做商用承诺）。
- `docs/roadmap.md`：顶部「当前未完成」更新到 2026-12-24（含 RTMPose 现状、覆盖缺口与帧率）。
- `docs/eval.md`：RTMPose A/B 的旧报告指纹 `fnv1a:d0e92c75` 标注为导出时口径（当前 `refuel`+`rtmpose-m` 页面/导出为 `217a2d70`，`full` 为 `d0e92c75`）；`accuracy.json` 的 `paramsHash` 与页面按模型解析的差别写清（`refuel.json` 未声明 `model`）；`profile.model` 段补 `refuel.json` 例外；确定性回放补 `--model` 默认 `full` 与 `rtmpose-m/s` 用法。
- `docs/frame-schema.md`：`params_hash` 按入口说明 `model` 来源（页面 activeModel / replay meta.model / evaluate profile.model）；`kp_head` 注明 RTMPose 档为 `null`。
- `docs/signals.md`：§三·十补 RTMPose 档 `headPose` 不可用与 PPE 鼻尖兜底；多人段落改为两种后端的实际机制（MediaPipe IMAGE 多框 / RTMPose 逐帧多人框）。
- `docs/multi-and-objects.md`：多人跟踪开场改为两种后端说明（RTMPose 逐帧多人框；MediaPipe VIDEO 仅 1 人）；单人道漏检补救注明 RTMPose 档不启用；PPE 头部框注明 RTMPose 走鼻尖兜底；`headless-multi` 项数 19→23。
- `docs/open-datasets.md`：注明历史数字为 MediaPipe `full` 基线、`headless-open-data`/`eval:mot17` 默认固定 `full`、RTMPose 用 `--model`。
- `docs/annotation-kit.md`：「README「素材编码」」改为 `docs/reference.md`「素材编码」。
- `docs/reference.md`：顶部补 2026-12-23 起的变化说明（默认档、`fetch:ort`、浏览器脚本迁移；本文为历史归档）。
- `docs/restructure-plan.md`：补本轮记录、分支合并核验状态、验收清单测试数与当前值标注。
- `scripts/fetch-assets.py`：docstring 资产体积 190MB→173MB，并注明 onnxruntime-web 需 `fetch:ort` 单独下载。

**验证**

- `npm test`：24 个测试文件 **1879 项**全绿（退出 0）。
- `node scripts/check-docs.mjs`：9 项全 OK（含 `README` 测试总数 1879 核对）。
- 分支合并：本地 7 个分支（`backup/pre-cleanup-2026-12-07`、`backup/pre-merge-main`、`backup/pre-restructure-20261222`、`backup/pre-rtmpose-20261223`、`claude/rtmpose-model-replacement-audit-1d2fd3`、`fix/real-eval-thresholds-p0`、`wip/main-draft-2026-1127`）逐一 `git merge` 均为 already up-to-date（全部是 main 祖先）；随后经用户确认 `git branch -d` 删除全部 7 个空分支，仅保留 `main`；未 push。

---

## 28. 2026-12-24 镜像显示下 canvas 文字反向抵消

- **问题**：`.stage.mirror canvas { transform: scaleX(-1) }` 把视频、骨架、检测框和画在同一张 `#overlay` canvas 上的文字一起水平翻转；框/骨架仍与镜像后的画面对齐，但 `drawBoxes`（物体框标签）与 `drawTrackLabel`（多人标签 `#id 姿态·侧对 · 帽✓ 手套?`）里的文字变成镜像字。
- **修复**：`web/js/draw.js` 新增 `fillTextUnmirrored()`：`mirror=true` 时在 canvas 坐标系里按文字自身矩形先 `translate → scale(-1,1) → fillText`，外层 CSS 翻转回来即可正常阅读，且文字仍落在原标签矩形内；`drawBoxes` / `drawTrackLabel` 增加 `mirror` 选项（默认 `false` 保持原行为），`web/js/app.js` 四个绘制调用传入 `show.mirror`。
- **未改**：镜像开关语义、视频/骨架/框坐标、个人标签文案（`帽✓/帽?/缺帽!`、`手套✓/手套?/手套!`、`·侧对`）均保持原样。
- **测试**：`web/test/draw-test.mjs` 9→14 项（新增镜像反向变换、文字矩形范围、矩阵恢复、`mirror=false` 原行为、`drawBoxes` 标签）；`npm test` 24 个测试文件 **1884 项**全绿；`node scripts/check-docs.mjs` 9/9 OK。

---

## 29. 2026-12-25 RTMPose 更换后旧代码替换与新代码 code review 落地

**计划与边界**：原 review 计划 `docs/rtmpose-migration-review-plan.md`（含 L1–L7 旧代码替换清单、N1–N4 新代码缺陷、
不改清单与子代理误报复核纠偏表）已随 §31 收口删除；保留 MediaPipe `full/heavy/lite` 显式对照后端与 `refuel.json` 不声明 `model` 的 A/B 设计；
**只收敛 RTMPose 离线回放，不改 MediaPipe 的 `replaySingle`**。改动前快照（含昨晚未提交的镜像文字 6 文件）在
`eval-data/incoming/_inspect/backup-before-rtmpose-review-20261225/`，一键还原
`node eval-data/incoming/_inspect/backup-before-rtmpose-review-20261225/restore.mjs --apply`。

### 改了什么（代码实证 + 单测）

- **离线 `replay` 收敛（L1）**：仅 `meta.model` 为 `rtmpose-m/s` 的导出走 `PersonPipelines`（`gapMs=1000`）并优先用
  `verdicts[].hands` 重建 `{L,R,list}` 槽（旧导出缺手槽再回退 `assignHands`）；单人 RTMPose 返回扁平数组且不挂 `.tracks`。
- **评估器模型口径（L2）**：`--compare` 按各 profile 声明的 `model` 合并阈值（修 A/B 假同套）；`sweepVariants` 改为
  `mergeParams(原始覆盖, 单键 patch)` 且基准值按模型读（修 RTMPose `minScore` 从 0.45 起算、`maxReach/wristHipMax` 被冲成 null）；
  `modelInfo` 改 `every`（混档目录不再漏告警）；报告头 `paramsHash` 写生效模型指纹并新增 `profileHash/paramsModel/paramsHashMixedModels`；
  `evaluateClip` 收到按素材模型解析后的参数；`isFrameName` 忽略 `*.jsonl.<tag>.json` 旁车报告（如 `.jsonl.rc.json`）。
- **单人候选框与人物门（L3）**：RTMPose 单人最多返回 `maxCandidates=3` 个候选，旧代码原地改主目标 `track_id=0` 会让
  `persons` 出现重复 id 并在手部包含门按 id 剔除时误删其它候选人。新增纯函数 `singleTargetView`（浅拷贝 `track_id=0` 给判定、
  不改原候选对象），手部包含门拒绝单人主目标后直接判本帧无判定目标（对齐旧单人仅 1 候选时的原语义）并走 hands-only。
- **参数与信号门（L4 部分 / N3）**：`validateParams` 拒绝 `personGate: null` 及非法 `enabled/minScore/minAnchorVis/hand`（旧版会静默关门）；
  `raisedElevMax2d` 只作用于无 3D 的 2D 回退分支，3D `raised_sel` 改用过 `raisedAbove`（腕高于肩）。
- **UI 提示（L4）**：`armhint` 在 `azimuth.fallback2d=true`（RTMPose）下不再把 `point` 误标「无 3D 不可用」，need/basis/caveat/提示行
  同步为真实的 2D 方向门 + `pointing/gun` 手型口径；冻结提示读实际 `minScore`（RTMPose 0.42 而非写死 0.45）；tooltip 补
  `wristHipMax`、`maxReach`、`raisedElevMax2d`；MediaPipe 默认文案与 `ARM_NOTES` 逐字一致断言保留。
- **切模型与多人 key（L6）**：删 `#modelSel change` 在异步加载前的提前 `refreshModelScopedParams`（防新档加载失败后 `pipelines`/指纹
  与旧 `activeModel` 脱节）；`initEstimator` 成功后统一刷新参数、刷新准确率面板与 profile 标签；`multiConfigKey` 让 RTMPose 多人 key
  不含 MediaPipe `detConf/presenceConf`（不再因无效参数变动重建）；`experiments/b787-vcheck.json` 补声明 `"model": "full"`。
- **close 在途推理竞态与媒体时钟（N1/N2）**：`RtmposeEstimator` 用 `activeRuns` 引用计数延迟到在途 `session.run` 落定后再
  `release()`，`closed` 期间的一切 run reject 统一转为 `superseded`（不再被 `loopFrame` 当推理异常 `stopLoop`）；人检 `detIntervalMs`
  在实时模式改用媒体 `currentTime`（`mediaClockMs`），进度条拖动时 `resetPoseState()` 清人框缓存（不清录制帧/引擎）。
- **脚本与资产（L5 / L7 / N4）**：`deterministic-replay` 就绪后与导出后双重核对实际 `model`、`delegate`（RTMPose 为 `wasm`）与生效
  `paramsHash`，summary 写真实 `delegate` 与 `paramsHash`；`replay-consistency` 对称核对单边判定/空帧差异、flags/reps 取并集，
  有差异真实返回 exit 1；`headless-check` 显式固定 `full` 恢复其 3D 分支检查本意（不再在 RTMPose 上白等 30s 后假测 2D），
  `headless-ppe-onnx` 按 profile 声明 `model` 预置档位，`headless-rtmpose` 动态 import 跟随 `base` 路径；`fetch-assets.py` 校验 6 个
  vendor wasm 文件齐全才跳过、仅 `sidecar` 资产整文件读入内存。

### 已实测通过（命令实跑）

| 项 | 改前 | 改后 |
|---|---|---|
| 纯 Node `npm test` | 24 文件 1884 项全绿（本轮动手前基线，含未提交镜像测试） | **24 文件 1933 项全绿（exit 0；+49 项新断言）** |
| `node scripts/check-docs.mjs` | 9/9 OK | 9/9 OK（README 合计同步为 1933） |
| `replay-consistency` 历史 RTMPose 导出 | `seg2` 49 字段差异、`refuel58` 1、`real-xfmr` 10 | `seg2` **0（exit 0）**、`refuel58` **0（exit 0）**、`real-b787`/`real-walk` 0；`real-xfmr` **6 帧 / 8 字段**（**exit 1**，有差异如实失败） |
| RTMPose 离线 real-eval 复评（5 段 765 帧，`refuel` + `--allow-camera-mismatch`，同一批旧导出） | `crouch 2/0/0`、`drainSample 2/0/1`、`near 4/1/0`、`operating 4/0/4` | **`crouch 2/0/0`、`drainSample 2/0/0`、`near 4/1/0`、`operating 4/0/4`（假 FP 消除，与页面一致）**；报告头 `217a2d70`；`refuel58` 离线仍 `3/3/0`、`3/3/0` |
| MediaPipe 基线不变 | pilot `operating 4/2/4`、`near 5/1/2`；`eval:real`（MP）`4/0/4`、`3/2/0`、`2/0/0`、`1/1/0` | **完全相同**（pilot `paramsHash 63eb84f8`、`refuel` `d0e92c75` 不变）；`eval`/`eval:real` exit 2 均为有未通过段的正常返回 |
| MediaPipe `full` 重导逐位对照 | `eval-data/rtm-thresholds/mp-check/real-b787.jsonl`（100 帧） | 新代码 `--model=full --fps=5 --start=340 --end=360` 重导 100 帧：`persons` / `actions` / `signals` 差异 **0/0/0**，meta `model=full`、`params_hash=d0e92c75` |
| RTMPose 确定性与页面导出不变 | 历史 `dfdfad924f56…`（§25） | 新代码两次 `deterministic-replay --model=rtmpose-m --fps=5 --start=340 --end=360` 逐帧 sha256 均为 **`dfdfad924f563f40ac38cbdf01408e20a05296defaea4c788e3631d48b4acf2c`**（与 §25 完全相同，`skipped=0`），`.meta.json` `delegate=wasm`、`paramsHash=217a2d70`；新导出 `replay-consistency` 100/100 一致 |
| 浏览器检查（8791，`serve.py` COOP/COEP） | 改前 `rtmpose` 10/10、`pose-switch` 15/15、`multi` 23/23、`handsonly` 7/7 | 改后复跑：`check:rtmpose` **10/10**（背身 20/20 检人、12/20 operating）、`headless-pose-switch` **15/15**、`headless-multi` **23/23**（带 `?src=/data/pose-test-two.webm`）、`headless-handsonly` **7/7**（仍跑默认 RTMPose）、`headless-check` **通过（模型 full，`azimuthBodySource=3d`）**；均无 JS 异常 |
| `npm run fetch:assets` | — | 幂等通过（exit 0），本地资产 sha256 全部一致（未触发重下） |

### 未实测 / 未做最终归因（不夸大）

- `headless-ppe-onnx`：本机缺 `eval-data/ppe-yolo/images/val` 验证图，只改了模型预置代码并过语法检查，**未跑通其端到端**。
- `real-xfmr` 剩余 6 帧（8 字段）差异：疑为导出 `kp` 0.1px / `visibility` 0.01 取整在阈值边界的翻转，**本轮未用未取整运行时坐标做对照实证**。
- 进度条人工拖动的页面级探针、多候选下手部包含门拒绝的页面注入复现：对应纯函数/Node 单测已过，未单独跑浏览器注入脚本。
- 子代理误报纠偏（已实测排除）：`headless-check` 改前在 RTMPose 下并非“必挂”（退出码 0），真实问题是 3D 意图失效；`headless-handsonly`
  在默认 RTMPose 下本就 7/7 通过，故保留默认档未切回 `full`。

---

## 30. 2026-12-25（续）交接单 O1–O6 闭环：量化归因实证、页面级验证脚本、O6 统计

**接入口径**：承接原交接单 `docs/rtmpose-open-issues-handoff.md`（§29 收口后的遗留项；已随 §31 收口删除，O7–O11 迁入 `docs/roadmap.md`「RTMPose review 遗留」）的「第一批：优先闭环验证缺口，不改阈值」。
本轮**没有改任何 `web/js` 业务代码/阈值/导出格式**，只改/加评估脚本与页面验证脚本。基线复核：`npm test` 24 文件
**1933 项**（exit 0）、`node scripts/check-docs.mjs` 9/9 OK。

### 改了什么

- **O1 根因实证 + quantizedDiff 分栏**：新增 `scripts/probe-export-quantized.mjs`（真页面按导出同一媒体时间网格重放，
  逐帧留原精度 `lastResult`，与导出取整帧对比；只有「页面当场=原导出 0 差异 + 原精度重放 vs 页面 0 差异 + 原精度按导出
  精度取整后与导出帧逐字段一致」才写 `proven=true`），旁车写 `<name>.quantized-proof.json`；
  `scripts/replay-consistency.mjs` 自动读旁车（`--quantized-proof=<path>` / `--no-quantized-proof`，校验
  `exportSha256`），`provenFrames` 上的差异计入 `quantizedDiff`（样本 `quantized:true`、summary 行 `[量化边界]`），
  其余计 `unexplained`；**不改 ok/退出码**（有差异仍为 1，`--allow-diff` 才只看报告）。
- **O5**：`web/test/headless-ppe-onnx.mjs` 图目录候选 `ppe-yolo/images/val → ppe-smoke/val/images` 取第一份有图的
  （标注目录取同级 `annotations`），`--img` 也按同名读 VOC xml（`gt` 不再静默为空）；预置 profile 声明的 `model`
  （`safety-ppe` → `full`）后断言 `__pose.exportMeta.model` 等于声明值。
- **O2/O3/O4 页面级脚本**（不进 `npm test`，需 8791 服务）：新增 `web/test/headless-model-switch-stress.mjs`（播放中每
  90ms 连切 rtmpose-m↔s 10 次，压 `close()` 在途推理）、`headless-model-fail.mjs`（CDP `Fetch` 拦
  `rtmpose_s_body7.onnx` 回 404 注入加载失败）、`headless-single-candidates.mjs`（`pose-test-two.webm` 单人不开多人、
  `maxCandidates=3` 多候选 + `personGate.hand` 放宽触发剔除）、`headless-seek-drag.mjs`（向后拖 `#seek`：det=1
  确定性对照 + 实时播放两段）。

### 已实测通过（命令实跑）

| 项 | 结果 |
|---|---|
| O1 探针 `node scripts/probe-export-quantized.mjs eval-data/rtm-thresholds/rt-m/real-xfmr.jsonl`（300 帧，211s） | ① 页面当场 vs 导出 actions **0 差异**；② 原精度重放 vs 页面 **0 差异**；③ 导出取整帧重放 vs 页面 **6 帧 / 8 字段**（帧 30 / 33 / 237–240，与 `replay-consistency` 同）；④ 原精度按导出精度取整后 vs 导出帧 **0 差异** → `proven=true`、`provenFrames=[30,33,237,238,239,240]`，exit 0 |
| `node scripts/replay-consistency.mjs .../real-xfmr.jsonl` | `mismatches=8 · quantizedDiff=8 · unexplained=0 · ok=false · exit 1`（样本 `[量化边界]` / `quantized:true`）；`--no-quantized-proof` 仍 8 处 exit 1；`seg2`/`real-b787`/`real-walk` 0 差异 exit 0 |
| `headless-ppe-onnx.mjs` @8791（自动挑图 + `--img` 两条路） | 均 exit 0、无 FAIL：回退目录 `eval-data/ppe-smoke/val/images`（252 张）、gt `person×5 · no_helmet×4 · helmet×1…`、`页面模型：full（profile 声明 full）`、onnx 后端 9 框、no_helmet 未被当 helmet |
| `headless-model-switch-stress.mjs` | **11/11**：切档期间无「推理错误」、终态 `rtmpose-s`（`poseBackendInfo` 同）、切完 frameLog 继续增长（1→3）、无 JS 异常 |
| `headless-model-fail.mjs` | **13/13**：注入失败后 `exportMeta.model=rtmpose-m`、帧数 10 未清、`params_hash=fnv1a:217a2d70` 且 `paramsHash(activeParams,'rtmpose-m')` 一致、参数树未变、`modelSel.disabled=false`；解除拦截切回 rtmpose-m 恢复并 step 出帧 |
| `headless-single-candidates.mjs` | **17/17**：A 默认门 15/15 帧候选 `[0,1]`、verdicts/judged 恒 `[0]`；B 手部门注入 15/15 帧被剔除（候选剩 `[1]` 不重复、`handsOnly=true`、verdicts 空、无 JS 异常） |
| `headless-seek-drag.mjs` | **19/19**：det 对照拖回 0.3s 后 bbox 与首次差 **0.00px**（距 1.3s 的 151.7px）、frameLog 保留；实时播放拖回后新 bbox 距开头 18px、距 2s 后 153px，状态栏为既有「视频回绕，已停止记录」而非推理错误 |

### O6 只读统计（未改代码）

`eval-data/incoming/_inspect/probe-o6-vis.mjs` 对 `eval-data/rtm-thresholds/rt-m/*.jsonl` 5 份 RTMPose-m 导出用
`replay()` 重算信号，看滤波后 `sig.vis.hip / shoulder`：

- `drainSample` 触发帧 119 帧（`drain_wrist_hip_ok=true`）：髋 vis < **0.30（visMin）0 帧**；< **0.35（minTorsoVis）4 帧**
  （均在 `real-xfmr` 帧 43/44/45/51 = 8.7–10.3s，vis 0.32–0.34；该段 `drain_sample` 标注 0–60s 为正例）。
- `armRaised` 触发帧 **0**（这批导出里没有举手正例实拍）；`armUsable` 侧 964 个：肩 vis < 0.30 仅 **1 侧**
  （`seg2` 帧 157 单帧，该帧无任何 flag 为真）；< 0.35 共 8 侧（含 `real-xfmr` 59.9s 一帧 `reaching/operating/nearEquipment`）。
- **判断**：按 `minTorsoVis=0.35` 加硬门会砍掉 4 个 drain 正例帧并可能影响 59.9s 的 operating；按 `visMin=0.3` 加门在
  这 5 段上没有任何输出变化（无法证明收益）。**本轮不加可见度门、不加参数**；等有低可见度导致误报的样本再定。

### 未做（仍待拍板/后续）

- O7（单/多人各持一份 ONNX session 内存）、O8（手归属/ROI 补检 0.3 硬编码）、O9（运行时 sidecar 校验）、O10（跨帧多
  track 非 multi 导出）、O11（`accuracyStale` `.some→.every`）与 C 类注释/少传参清理：**本轮未动**（O7/O8/O9 属架构或
  契约改动，收益与 MP 基线影响需先确认；见交接单）。
- 未跑 `npm run eval` / `eval:real` / `deterministic-replay`：本轮没有改 `web/js` 业务代码、阈值或导出格式，
  按 §29 记录这些基线不应变化（如需可复跑核对）。
- 探针证明文件与 `_inspect` 探针脚本在 `eval-data/`（gitignored），换机器/重导后需重跑
  `scripts/probe-export-quantized.mjs` 再出。

---

## 31. 2026-12-25（续）C 类清理 + review 文档收口

- **C 类小清理（行为不变）**：
  - 过时注释：`web/js/app.js` `fallbackPersons` 的「全帧 YOLOX 人框检测」改为 RTMDet-nano；`web/js/pose-rtmpose.js` 的 `yoloxLetterbox` / `decodeYoloxDets` JSDoc 注明函数名沿用 YOLOX（`rtmpose-test.mjs` 直接导入），RTMDet-nano 解码几何与之一致，函数名不改。
  - 工厂传参：`web/js/app.js` 的 `initEstimator` / `ensureMultiEstimator` 在 RTMPose 档不再传 MediaPipe 专属的 `detConf/presenceConf/trackingConf`（MediaPipe 档照旧）；`multiCfgKey` 与 profile 重建处注释同步为「RTMPose 键只含 `model|numPoses`，MediaPipe 另含 `detConf|presenceConf`」。`params.js` 的 `perception.single.*` 键保留（MP profile 在用）。
- **review 文档收口**：删除 `docs/rtmpose-migration-review-plan.md` 与 `docs/rtmpose-open-issues-handoff.md`；未闭环的 O7–O11（含代码位置与可选改法）迁入 `docs/roadmap.md`「RTMPose review 遗留」；`PLAN.md` 索引删掉对应两行，本文件 §29/§30 对两文档的引用改为「已删除」。
- **验证**：`npm test` 24 文件 **1933 项**全绿（exit 0）；`node scripts/check-docs.mjs` **9/9 OK**。纯注释/传参清理，不改阈值、导出格式或判定逻辑，未重跑 eval（基线同 §29/§30）。

---

*文档维护：每完成一个阶段，更新本文件对应阶段的状态与实测数据，不另建文档。§13 的状态列随 R0~R10 推进更新；§16/§17 的 R12/R13 与 R11 状态随两线推进更新；§20 的审查发现修复后并入 §19，不保留临时审核报告；§21 的独立评估器走读结论并入本节，不在 §19 重复；§22 是 2026-12-03 的全景评估基线，后续按 22.6 的路线更新状态。*

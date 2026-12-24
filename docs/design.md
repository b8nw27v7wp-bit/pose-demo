# 设计：通用人体姿态识别（感知 Demo + 动作识别引擎）

> 2026-12-22 自 `PLAN.md` 拆出（原 §0–§6、§8–§11），保留原 § 编号以兼容旧引用；`PLAN §N` 对照见 `PLAN.md`。
> 本文是**设计蓝图**，含尚未实现的部分：§5 的 YAML 规则 DSL、Python 服务端引擎均**未实现**；
> **现状与对外承诺以 `README.md` 为准**，落地记录见 `CHANGELOG.md`，待做计划见 `docs/roadmap.md`。

---

## 0. 一页纸结论

| 项 | 结论 |
|---|---|
| 要做的两样东西 | ① 通用姿态 Demo（任意摄像头 → 骨架 + 动作识别，可直接演示）② 通用动作识别引擎（感知层通用、判定层可配置，换场景只换配置） |
| 两者关系 | **不是两个项目**。Demo 是引擎的可视化前端与调试台，共用同一套「信号定义 + 动作原语」；先做 Demo，是因为它能最快暴露「这套原语够不够用」 |
| 「通用」的正确含义 | 通用的是**信号层与规则层**，不是「一个模型通吃所有场景」。新场景接入 = 写 YAML 配置 + 校准阈值，不写代码；但每个场景仍必须采集少量数据校准 |
| 技术可行性 | 可行。MediaPipe 与 RTMPose/RTMDet 资产均标 Apache-2.0（代码可随产品分发；RTMPose/RTMDet 权重训练集条款需逐项核对，见 `docs/licensing.md`，未核完不做闭源商用承诺）；姿态估计本身是成熟组件，不是研究课题 |
| 真正难点 | ① 把「动作」翻译成可复用的信号（角度/状态/连续时长），而不是每个动作写一坨 if ② 让阈值跨机位、跨人体尺寸可移植（尺度归一化） ③ 关键点抖动导致计数与判定抖动 |
| 最该防的错误 | 一上来做端到端视频动作分类。那样每加一个动作就要标数据重训，既不可解释也无法配置，「通用」直接不成立 |
| 里程碑 | P0 契约与 DSL 1 周 → P1 浏览器通用 Demo 1~2 周 → P2 引擎最小闭环 2~3 周 → P3 原语扩展 + 三个场景 profile 3~4 周 → P4 实时多路（可选） |
| 首个可交付 | P1 结束：一个静态网页，打开就能用摄像头看到自己的骨架 + 8 个动作被正确识别，可导出关键点 JSON |

**一句话**：这是一个「骨架信号 + 规则引擎」工程，不是一个模型训练项目。动作库和规则用配置表达，模型只负责输出坐标。

---

## 1. 项目定位

### 1.1 交付物是什么

| 形态 | 输入 | 输出 | 用户 |
|---|---|---|---|
| **通用姿态 Demo** | 浏览器摄像头 / 上传视频 / 内置样例 | 实时骨架叠加、关节角度面板、动作识别结果、关键点 JSON 导出 | 演示、评审、自己调试原语 |
| **通用动作识别引擎** | 摄像头 / RTSP / 视频文件 / 图片目录 | 事件流 JSONL（动作名、起止时间、置信度、证据帧）、回放、告警回调 | 二次开发、接入具体业务 |

同一个场景在两边的差别只是「输入源 + 前端」：Demo 里动作判定跑在浏览器，引擎里跑在服务端，**判定逻辑（原语 + 规则）是同一套定义**。

### 1.2 「通用」要通用到什么程度（本计划的边界）

必须做到：

- 换**人**不改代码：不同身高、体型、衣着、肤色，同一套阈值可用（靠尺度归一化）
- 换**摄像头/机位**只改校准参数，不改代码
- 换**场景**只写 profile 配置（动作引用 + 阈值 + 事件规则）
- 换**姿态模型**只加一个 adapter：MediaPipe 33 点、COCO 17 点、Halpe 26 点、COCO-WholeBody 133 点都能接进同一套内部骨架
- 新增动作若能用已有原语组合出来 → **零代码**

明确不做（做了就是掉进「通用」的陷阱）：

- 不承诺一个模型适配所有场景精度（每个场景仍需校准）
- 不做端到端视频动作分类作为主路径（只作为兜底插件，见 §4.4）
- P1、P2 阶段不做多人复杂交互（先单人/少人；引擎接口预留 track_id）
- 不做人脸识别、身份识别（隐私与合规成本高，收益低）
- P2 阶段不做实时 RTSP 多路（先用视频文件跑通闭环，实时是最后一步）

### 1.3 通用能力覆盖清单（回答「到底能识别什么」）

| 动作类型 | 例子 | 能否用原语表达 | 需要的原语 |
|---|---|---|---|
| 静态姿态 | 站立 / 坐 / 蹲 / 躺 / 举手 | ✅ | 关节角度 + 状态阈值 |
| 姿态事件 | 跌倒 / 弯腰 / 双手上举 / 头部低垂 | ✅ | 角度 + 时序持续 + 人体朝向 |
| 重复计数 | 深蹲 / 俯卧撑 / 引体向上 / 开合跳 / 挥手 | ✅ | 角度信号 + 周期状态机 |
| 空间关系 | 人在某区域内 / 靠近某物体 / 离开工位 | ✅ | ROI + 检测框 + 距离（需物体检测） |
| 轨迹运动 | 绕行一周 / 跨区域移动 / 徘徊 | ✅ | track_id + 轨迹多边形判定 |
| 节奏/频率 | 动作过快 / 长时间无动作 | ✅ | 计数时间窗 |
| **手部精细动作** | 拧螺丝 / 插拔接头 / 手势含义 | ⚠️ 需手部关键点，精度有限 | 手部 21 点模型 |
| **物体状态判定** | 夹子在不在位 / 阀门开没开 | ❌ 不是姿态问题 | 物体检测 + ROI（引擎预留，不在本计划范围） |
| **认知/语言行为** | 核对单据 / 口头确认 | ❌ 视觉上不存在 | 换手段（工单、语音） |

结论：**人的身体动作这一层，原语基本能全覆盖；一旦涉及「手在操作什么」，就得引入物体检测，那是另一个模块**。通用姿态识别的能力边界就在这条线上。

---

## 2. 核心设计：三层解耦 + 统一数据契约

### 2.1 为什么必须先定契约（P0 的唯一任务）

通用性的地基不是模型，是**数据契约**。所有感知模型输出都被映射成同一个 JSON，下游一切（原语、规则、可视化、回放）只认这个 JSON。契约定了，模型可以随便换。

```jsonc
// frame.jsonl —— 一帧一条
{
  "ts": 1793000000.123,        // 秒，单调递增
  "source": "cam0",
  "frame_idx": 1234,
  "image": {"w": 1920, "h": 1080},
  "persons": [
    {
      "track_id": 3,                        // 无人跟踪时可缺省
      "bbox": [x1, y1, x2, y2],             // 像素
      "kp_format": "mediapipe33",           // ← 声明式，引擎内部再映射
      "kp": [[x, y, score], ...],           // 像素坐标 + 置信度
      "kp_world": [[x, y, z], ...],         // 可选，米制 3D（MediaPipe 有）
      "scale": 0.42,                        // 尺度锚点（见 §2.3）
      "score": 0.93
    }
  ],
  "objects": [                              // 可选，预留
    {"cls": "bottle", "bbox": [..], "score": 0.88}
  ]
}
```

三条硬规矩：

1. **感知层不产出任何语义**。它不知道「深蹲」是什么，只输出坐标。
2. **坐标必须带置信度和尺度锚点**。没有尺度锚点的像素坐标不可移植，这是 §2.3 的核心。
3. **kp_format 声明式**，内部统一骨架用 COCO-17 子集（鼻、双肩、双肘、双腕、双髋、双膝、双踝）+ 可选扩展点。转换表是配置，不是代码分支。

### 2.2 分层

```
L0 输入适配    摄像头 / RTSP / 视频文件 / 图片目录 → 统一 frame 流 + 单调时间戳
                 ↓
L1 感知适配    MediaPipe | RTMPose-ONNX（浏览器默认档已接） | 服务端引擎（未实现） | 任意模型
                → 映射到统一 kp_format → frame.jsonl（见 §2.1）
                 ↓
L2 信号层      原语计算，全部输出**时间序列**而非单帧布尔：
                angle(shoulder_L, elbow_L, wrist_L) → 数值序列
                state(angle < 90°, 持续 0.5s)      → 状态序列
                rep(角度信号穿越上下阈 + 滞回)      → 计数事件
                in_roi(person, roi) / near(hand, obj, dist)
                track_path(track_id, 时间窗)       → 轨迹
                 ↓
L3 规则层      profile 配置：all_of / any_of / sequence / duration / cooldown
                → event{ id, name, t_start, t_end, conf, evidence }
                 ↓
L4 流程层      （可选）场景状态机：步骤顺序、缺失、超时、复位
                 ↓
L5 输出层      JSONL / 回放叠加 / WebSocket 推送 / 告警回调 / 报表
```

设计取舍的理由：

| 设计 | 理由 |
|---|---|
| 感知与判定解耦 | 换模型不动规则；改规则不重训模型 |
| 信号层输出时间序列 | 单帧阈值必然抖；判定必须能回看「过去 0.5 秒是什么样」 |
| 规则用配置 | 这是「通用」唯一可验收的形式：新场景不改代码 |
| 事件带证据帧 | 出问题能回溯到具体帧，定位是模型错还是规则错 |

### 2.3 跨机位可移植的关键：尺度归一化（最容易翻车的地方）

不同机位下同一个人看起来不一样，但**角度本身是尺度无关的**，所以：

- **优先全部用角度和比值**：膝角、肘角、髋角；直立度 = (肩-髋连线) 与画面竖直方向的夹角
- **像素距离一律除以尺度锚点**：`scale` 取「肩中点到髋中点的欧氏距离」（躯干长）或髋宽。手-物距离写成 `dist / scale`，不用 px
- **ROI 用归一化坐标**（0~1 相对画面），不用绝对像素
- **侧视 vs 正视不一样**：侧面看蹲是膝角，正面看蹲是髋下沉量。同一动作在不同机位要用不同原语 —— 这不是缺陷，是必须承认的物理事实，写进 profile 的 `camera` 段

### 2.4 抖动处理（不做这个，计数永远不准）

1. **One Euro filter** 平滑关键点（比滑动平均延迟低：静止时不抖、快速动作不拖尾）
2. **滞回（hysteresis）**：深蹲下阈 90°、上阈 120°，不共用一条线；否则角度在阈值附近抖动会连出 10 个「squat」
3. **最短持续时长**：事件判定必须「持续 ≥ N 帧」，单帧命中不成立
4. **冷却时间**：同类事件冷却 0.5s，防连发

---

## 3. 仓库结构（2026-12-22 现状）

```
pose-demo/
  web/                      浏览器端（纯静态，无构建链；web/js 27 个模块约 13.4k 行）
    index.html
    js/                     —— 通用层 ——
      kpt.js                关键点格式定义（frame-schema 的代码侧）
      pose.js / pose-rtmpose.js / hands.js / handroi.js / handformat.js / handshape.js
                            感知适配：MediaPipe Pose / RTMPose ONNX（默认档 rtmpose-m）/ Hand → 统一 kpt 契约（含腕部 ROI 补检、手势分类）
      objects.js / objects-onnx.js / ppe.js
                            物体检测（MediaPipe 后端 / 自训 ONNX）与 PPE 判定
      track.js / multi.js   多人跟踪与「每人一套流水线」
      geometry.js / headpose.js / bodyfacing.js / person-scale.js / tiles.js
                            几何、头部/人体朝向、尺度锚点、平铺推理
      signals.js            信号层（角度 / 滤波 / Hold / PhaseSequence / 遮挡外推 …）；
                            ⚠ 加油场景专用的 operating / near_equipment / oil_sample / drain_sample 四段仍写在本文件里（待抽到 scenarios/）
      actions.js            动作注册表（唯一）与原语组合
      params.js             阈值默认值（profile 只写差分）
      armhint.js / hardcase.js / accuracy.js / draw.js / slot.js
                            提示文案、难例导出、准确率展示、绘制、模型槽位
      app.js                组装：输入源 → 感知 → 信号 → 动作 → UI / 导出（3559 行，待拆）
    profiles/               场景 profile（只写与默认值的差异）
      refuel.json / refuel-equipment.json / pilot-panel.json   加油场景（主线样例）
      safety.json / safety-ppe.json                            安全 / PPE 场景
      experiments/          A/B 实验变体：refuel-strict、refuel-equipment-strict、refuel-equipment-oilsample、refuel-polygon
    test/                   纯 Node 单测（24 个进 npm test）+ 离线评估器 evaluate.mjs + eval/ 子目录 + lib/stats.js
    vendor/ models/         前端库与模型（不进 git：npm run fetch:assets 拉模型/MediaPipe，npm run fetch:ort 拉 onnxruntime-web）
  scripts/                  评估 / 回放 / 采集 / 素材脚本；check-docs.mjs 文档一致性检查
  docs/                     契约与手册（见 PLAN.md 索引）
  data/                     样例图 / 视频
  eval-data/                评估素材与标注（不进 git）：incoming（pilot）、real-eval（回归基线）、airport-refuel（素材库）
  serve.py                  本地静态服务器
  PLAN.md                   文档索引（2026-12-22 由原 PLAN 拆为 design / roadmap / CHANGELOG）
```

**现状与蓝图的差距**：原蓝图里的 `engine/`（Python 服务端）、`docs/rules-dsl.md`、`profiles/fitness|fall|workstation` 均**未实现**；动作判定目前是浏览器端 `actions.js` + `params.js` + profile 阈值。动作集合以 `web/js/actions.js` 注册表为准（11 个注册动作 + 5 姿态 + 1 计数 + 8 手势）。

**分层的现状问题（待整理，见 `docs/restructure-plan.md` 第 3 步）**：加油场景专用信号内嵌在 `signals.js` 主流程与 `params.js` 里；`app.js` 仍是 3559 行的单体（输入状态机 / 导出 / 难例 / DOM 全在一起）。
---

## 4. 技术选型

### 4.1 感知

| 用途 | 首选 | 备选 | 说明 |
|---|---|---|---|
| 浏览器 Demo（现状） | **RTMPose**（`rtmpose-m`/`rtmpose-s`，RTMDet-nano 人框 + body7 SimCC COCO-17，onnxruntime-web WASM，默认档 `rtmpose-m`） | MediaPipe Tasks Vision `PoseLandmarker`（`full`/`heavy`/`lite`，保留对照；33 关键点 + 米制世界坐标） | 页面 `#modelSel` 默认 `rtmpose-m`；`@mediapipe/tasks-vision` 固定 1.2.0（Apache-2.0）。efficientdet/手部仍走 MediaPipe。RTMPose 纯 2D：无 `worldLandmarks` → 3D 信号退回 2D，`kp_head=null` → 头朝向不可用（`README.md`「已知限制」） |
| 服务端引擎（路线，未实现） | RTMPose（MMPose）→ 导出 ONNX | RTMO（拥挤场景一阶段） / ViTPose（GPU 追精度） | MMPose 是 Apache-2.0（权重训练集条款见 `docs/licensing.md`）；**MMPose 自 2024-07 后无新版本发布**，所以只取权重导出 ONNX 推理，不要绑死在工具箱上 |
| 多人（现状） | 自研 `track.js` + `multi.js` 每 track 一套流水线；RTMPose 逐帧多人框，MediaPipe 档走 IMAGE 模式多框 | RTMO 或 RTMPose + ByteTrack（服务端，路线） | MediaPipe VIDEO 模式只返回 1 人；两种后端都不带可用跨帧跟踪，id 由 `track.js` 维护（`docs/multi-and-objects.md`） |
| 手部（现状） | MediaPipe HandLandmarker（21 点/手，整帧 + 腕部 ROI 补检） | RTMPose-hand（路线，未接） | 只在跨过 §1.3 那条「手在操作什么」的线时才需要 |

### 4.2 运行时

| 层 | 选型 |
|---|---|
| 前端 | 原生 JS + Canvas 2D（不引框架，避免为演示引入构建链） |
| 引擎 | Python 3.11 + OpenCV + NumPy；推理 ONNX Runtime |
| 规则配置 | YAML（PyYAML），DSL 见 §5.2 |
| 输出 | JSONL（离线）+ WebSocket（实时） |
| 部署 | 本地/边缘；服务端目标是不需要 GPU 也能跑（RTMPose-m CPU 是否实时需在目标机实测）；浏览器端 WASM 实测播放 `rtmpose-m` ≈ 3.4 FPS、`rtmpose-s` ≈ 6.4 FPS（MediaPipe `full` ≈ 26 FPS，本机 4 线程 WASM） |

### 4.3 许可红线

| 组件 | 许可 | 闭源商用 |
|---|---|---|
| Ultralytics YOLOv5/v8/v11/YOLO26（含 -pose） | AGPL-3.0 | ❌ 需买 Enterprise；AGPL 要求整个应用开源，网络提供服务也算 |
| OpenPose | 非商用 | ❌ |
| Sapiens | CC BY-NC 4.0 | ❌ |
| **MediaPipe / MoveNet** | Apache-2.0 | ✅ |
| **MMPose / RTMPose / RTMO / RTMDet / RT-DETR(原版) / MMAction2 / ViTPose** | Apache-2.0（代码与权重声明；RTMPose/RTMDet 权重训练集条款需核对） | ⚠ 核对训练集条款后可用（`docs/licensing.md`） |
| PyTorch / ONNX Runtime / OpenCV / NumPy | BSD/MIT/Apache | ✅ |

结论：演示现状是浏览器端默认 RTMPose + MediaPipe 对照档（手部/物体检测仍 MediaPipe），路线上的引擎用 RTMPose-ONNX；代码层均为 Apache-2.0、无 copyleft 风险，但 RTMPose/RTMDet 权重的训练集条款须先逐项核对，未核完不能对外承诺“可商用”（`docs/licensing.md`）。Ultralytics 系仅内部训练冒烟，不进交付。

### 4.4 兜底路径：什么情况下才需要训练模型

只有当某个动作**无法用原语组合表达**时才走这条路（例如「手部动作太快、关键点根本跟不上」）：

1. 先确认不是机位/光照/遮挡问题（多数情况是）
2. 用骨架序列分类器（ST-GCN++ / PoseC3D），输入是归一化骨架序列而不是原始视频
3. 作为**插件**注册进规则层，规则里写 `model: stgcn_v1`，其他规则不变

不许做的事：把端到端视频分类当主架构。

---

## 5. 配置与 DSL

### 5.1 profile 结构

```yaml
# profiles/fitness/profile.yaml
name: fitness
camera: side_view          # 机位标签，决定默认阈值集
person: {max_persons: 1}
kp_format: mediapipe33
calibration:
  scale_anchor: torso      # 用肩-髋距离做尺度归一
  smoothing: {one_euro: {mincutoff: 1.0, beta: 0.05}}
rules_dir: rules/
```

```yaml
# profiles/fitness/rules/squat.yaml
- id: F01
  name: 深蹲
  type: rep                     # 周期计数原语
  signal:
    kind: angle
    points: [hip_L, knee_L, ankle_L]     # 膝角
  down: {lt: 100, min_duration: 0.15}    # 下阈 + 滞回下沿
  up:   {gt: 150, min_duration: 0.15}    # 上阈 + 滞回上沿
  min_cycle_ms: 600
  evidence: [frame_at_down, frame_at_up]
```

### 5.2 DSL 支持的算子（够用就好，不要做成编程语言）

| 算子 | 作用 |
|---|---|
| `angle(p1,p2,p3)` | 三点夹角时间序列 |
| `ratio(a,b)` | 两点距离 / 尺度锚点 |
| `in_roi(person, roi)` | 人体关键点或框在 ROI 内 |
| `near(hand, obj, d)` | 归一化距离阈值 |
| `state(signal, cmp, duration)` | 信号越阈并保持 |
| `rep(signal, down, up)` | 滞回周期计数 |
| `sequence([e1,e2,..], max_gap)` | 有序事件组合 |
| `absence(e, window)` | 时间窗内未发生 |
| `cooldown(e, ms)` | 冷却 |
| `and / or / not / duration` | 规则层逻辑组合 |

规则层组合示例（不写代码就能表达复杂要求）：

```yaml
- id: FALL_01
  name: 跌倒
  all_of:
    - state(signal=uprightness, cmp="<0.35", duration=0.8)      # 躯干近水平
    - state(signal=hip_height_ratio, cmp="<0.25", duration=0.8) # 重心贴近地面
    - absence(e=RISE_UP, window=3000)                           # 3 秒内未起身
  severity: L1
```

### 5.3 通用性验收标准（量化「通用」）

| 指标 | 目标 |
|---|---|
| 新增一个场景所需改动 | 只写 profile + 规则 YAML，代码改动 ≤ 100 行（仅在需要新原语时） |
| 新增一个动作（原语可表达） | 只写一个 YAML 文件，≤ 30 分钟 |
| 换一个姿态模型 | 只写一个 adapter（≤ 200 行），下游全不动 |
| 同一 profile 换机位 | 只改 calibration 段的阈值，不改规则结构 |

这张表就是「通用」的对外定义。**没有这张表，「通用」是形容词；有了它，「通用」是验收项。**

---

## 6. 数据与校准

通用场景不像工业项目有强制安全责任，不需要几千帧标注，但**必须**有校准素材：

| 目的 | 量 | 做法 |
|---|---|---|
| 验证原语是否成立 | 每个动作 3~5 段短视频（10~30 秒） | 自己或同学用手机拍，覆盖正/侧/远/近四个机位 |
| 阈值校准 | 每动作 20~30 次正确执行 + 5~10 次变形执行 | 只看角度信号曲线，取 P5/P95 分位定上下阈，**不靠猜** |
| 抖动评估 | 10 段静态站立视频 | 看角度信号峰峰值，超过 8° 必须先调平滑参数再谈判定 |
| 极限情况 | 弱光、逆光、全身出画、多人入镜 | 记录失败表现，写进已知限制，不假装没有 |

不标注关键点：预训练模型够用。只有当某机位下关键点系统性偏移（如俯视时髋部总错位）时，才考虑标 300~500 帧微调 —— 而多数情况改机位更便宜。

---


---

## 8. 验收指标

分三层，不用 mAP（学术指标，跟「能不能用」无关）：

| 层 | 指标 | 目标 |
|---|---|---|
| Demo 体验 | 帧率（1080p 单人，中端笔记本） | ≥ 20 FPS |
| Demo 体验 | 骨架稳定性（静止站立时角度抖动峰峰值） | ≤ 8° |
| 感知 | 人形检出率（含侧身、局部遮挡） | ≥ 95% |
| 感知 | 关键点稳定性（PCK@0.2，自建小测试集） | ≥ 85% |
| 原语 | 计数误差（每 20 次动作，口径见 §13.4） | ≤ 1 次 |
| 原语 | 周期动作漏计率 | ≤ 3% |
| 事件 | 事件 recall（跌倒这类安全动作优先保 recall） | ≥ 90% |
| 事件 | 事件 precision | ≥ 85% |
| 事件 | 事件时延 | < 2 s |
| 通用性 | 新增场景改动量（见 §5.3） | 只改 YAML |
| 稳定性 | 连续运行 | 24h 无崩溃、无内存增长 |

> **2026-12-24 现状对照**：Demo 体验的「≥20 FPS」目前只有 MediaPipe `full` 对照档达到（实测播放 ≈26 FPS）；
> 默认档 RTMPose `rtmpose-m` ≈3.4 FPS、`rtmpose-s` ≈6.4 FPS（onnxruntime-web 4 线程 WASM，本机 i7-12700H），
> 实时流畅度尚未达标。其余指标大多未验收（见 `README.md`「已知限制」与 `CHANGELOG.md` §24–§26）。

通用场景的 precision 门槛比工业 SOP 低（85% vs 90%），因为这里没人命责任、误报可手动忽略；而跌倒这类场景要反过来优先保 recall。

---

## 9. 风险清单

| # | 风险 | 影响 | 应对 |
|---|---|---|---|
| 1 | 把「通用」理解成「一个模型通吃」 | 每个场景都不准，返工 | 通用的是架构；每场景必须校准（§5.3 是唯一的验收口径） |
| 2 | 跨机位阈值漂移 | 换摄像头就失效 | 尺度归一化（§2.3）+ 每个机位一组 calibration |
| 3 | 关键点抖动导致计数连发 | Demo 一跑就露馅 | One Euro + 滞回 + 最短持续 + 冷却（§2.4） |
| 4 | 侧视/正视原语不同 | 同一动作两套规则，看着「不通用」 | 承认物理事实，写进 profile 的 `camera` 段，别硬用一套阈值 |
| 5 | 手部动作精度不足 | 涉及「手在操作什么」的动作判不了 | 划出能力边界（§1.3），需要时上手部模型或换物体检测 |
| 6 | 引入端到端分类器后失去可解释性 | 规则引擎退化成黑盒 | 只作插件（§4.4），主路径不变 |
| 7 | 许可踩雷 | 交付后被法务卡 | 代码层 Apache-2.0（§4.3），但 RTMPose/RTMDet 权重训练集条款需逐项核对（`docs/licensing.md`）；Ultralytics 导出物不进闭源交付 |
| 8 | 浏览器端模型加载慢/首帧卡顿 | 演示现场尴尬 | 模型放本地 `web/models/`，预加载 + loading 态 |
| 9 | 隐私 | 摄像头数据外泄 | 全部本地推理，不上传；不存人脸；导出只给坐标 |
| 10 | 单人假设被真实多人场景击穿 | 判定串人 | 接口先留 `track_id`，P3 再接跟踪 |

---

## 10. 待确认问题

1. **用途排序**：主要是作品集/课程演示，还是要接到真实业务里？决定 P4 做不做。
2. **目标场景清单**：先做哪 2~3 个 profile？（建议 fitness + fall + workstation，覆盖「计数类 / 安全类 / 状态类」三种形态）
3. **是否必须支持多人**？如果要，P2 就得接 track，周期加 1 周。
4. **交付形态**：只要浏览器 Demo（零安装，随时能演示），还是要 Python 引擎？
5. **运行环境**：本机有无独显？决定服务端走 ONNX-CPU 还是 GPU。

---

## 11. 事实等级（哪些能查、哪些是我推的、哪些还没验证）

**有据可查（本次实测 / 官方来源）**

- `@mediapipe/tasks-vision` 最新版本 **1.2.0**，license **Apache-2.0** —— 2026-10-28 直接查 npm registry 得到
- MediaPipe PoseLandmarker 模型文件 CDN 可访问（HTTP 200，`pose_landmarker_full/float16/latest`）
- MMPose / RTMPose / RTMO / RTMDet / ViTPose / MMAction2 为 Apache-2.0（代码与权重发布页声明；RTMPose / RTMDet 权重训练集条款需另核对，见 `docs/licensing.md`）；MMPose 自 2024-07 后未再发版
- Ultralytics 全系 AGPL-3.0（商用需 Enterprise 授权）；OpenPose 非商用；Sapiens CC BY-NC 4.0

**我推断的（请按实际情况替换）**

- 帧率 ≥20 FPS、周期 8~10 周、8 个动作构成 Demo 动作字典 —— 基于「单人、1080p、中端笔记本」的估算，未在这台机器上跑过
- 角度阈值（膝角 100°/150° 等）只是量级参考，必须用你自己的校准数据替换
- 三个 profile 的选择（fitness/fall/workstation）是建议，未与你确认过

**未验证的（只有真实数据能回答）**

- 首次加载时间；帧率已补实测：MediaPipe `full` ≈26 FPS、RTMPose `rtmpose-m` ≈3.4 FPS / `rtmpose-s` ≈6.4 FPS（浏览器 WASM，`CHANGELOG.md` §24）
- 关键点在弱光/逆光下的抖动幅度
- 跨机位阈值漂移到底多大（决定 calibration 要不要做自动拟合）
- 跌倒能否只靠角度判准（这类通常 recall 高、precision 低，需实测）

---


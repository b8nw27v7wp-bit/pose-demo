# pose-demo

通用人体姿态识别：浏览器端零安装的骨架感知 Demo + 一套「信号 → 动作」规则引擎（阈值走 profile）。
**主线**：通用姿态 Demo + 机场加油场景样例（`refuel` / `pilot-panel` 档）。

> **版本状态**（`package.json` 0.1.0）：浏览器 Demo、信号/动作层、多人跟踪、物体/PPE 检测、离线评估与采集工具链已实现。
> **未实现**：Python 服务端引擎、YAML 规则 DSL、模型 adapter——当前动作判定是 `web/js/actions.js` 的代码规则 + `web/js/params.js` 阈值。
> 阈值是量级参考，未完成跨机位校准；**有标注的评估**见「试点范围与当前证据」。

- 定位与设计：[`IDEA.md`](IDEA.md)、[`docs/design.md`](docs/design.md)
- 路线与待做：[`docs/roadmap.md`](docs/roadmap.md)
- 变更与实测记录：[`CHANGELOG.md`](CHANGELOG.md)
- 详细机制 / 操作手册（原 README 全文归档，数字为历史值）：[`docs/reference.md`](docs/reference.md)

## 跑起来

```bash
cd E:/pose-demo
npm run fetch:assets   # 首次：下载 MediaPipe js/wasm 与模型、RTMDet-nano 人框 + RTMPose ONNX（约 173MB，不进 git）
npm run fetch:ort      # 首次：下载 onnxruntime-web 运行时（固定 1.31.1，约 15MB，不进 git）；默认 rtmpose-m / PPE ONNX 依赖它
npm run serve          # 多线程 + Range 支持 + COOP/COEP（跨源隔离，WASM 可多线程），默认 8765
```

浏览器打开 **http://127.0.0.1:8765/web/**：

- 点「摄像头」→ 允许摄像头权限，实时出骨架；或点「上传视频/图片」选本地视频或图片；
  或直接打开 `http://127.0.0.1:8765/web/?src=/data/pose-test-vp8.webm` 加载自带样例
- 姿态模型下拉 `#modelSel` 默认 **`rtmpose-m`**（RTMDet-nano 320×320 人框 → RTMPose-m SimCC COCO-17，页面数据 `kp_format` 仍是 `mediapipe33` 稀疏槽）；`rtmpose-s` 更轻更快，`full` / `heavy` / `lite` 是 MediaPipe 对照档。手部始终是 MediaPipe HandLandmarker
- 别用 `python -m http.server`：单线程且不支持 Range，加载 wasm 和视频会互相阻塞（视频停在 `readyState=0`）

## 能识别什么

动作注册表在 `web/js/actions.js`，共 **11 个注册动作** + 5 个姿态（3 静态 + 2 上半身推断）+ 1 个计数 + 8 种手势：

| 类别 | 内容 |
|---|---|
| 姿态 | 站立 / 坐 / 蹲下 / 上半身直立 / 上半身前倾（后两个是上半身推断，不等于站/坐） |
| 手臂（11 个注册动作） | 面板 7 个：操作设备、油样取样、放油取样、伸手、持物、指向、举手；隐藏可标注 3 个：张开双臂、双手高举、手在头部；上下文 1 个：在设备旁 |
| 手势（每只手） | 握拳 / 张开 / 剪刀手 / 指方向 / 竖拇指 / OK / 手枪 / 摇滚 |
| 计数 | 拿取（伸开手 → 握紧） |
| 朝向 | 头部朝向 `yaw/pitch/roll`（`signals.head`）；人体朝向 正对/背对/侧对（`signals.body`，只看肩线/躯干，不看脸） |

判定前提（判不了时的行为）：

- **伸手 / 持物 / 指向 / 拿取**依赖手部模型：手部关掉或没检出 → 恒为 `false`（宁可漏判，不把「没检出」当「手是空的」）。
- **蹲下**需要膝/踝可见的全身构图；只有上半身时输出 `upper_upright` / `upper_lean`；腿证据不可信（背身被设备挡住、Pose 把腿折进躯干）时退回上半身姿态。
- **操作设备 / 油样取样 / 放油取样 / 在设备旁**依赖 profile 的 ROI 或设备检测框：既没有 ROI 也没有设备框时 `operating` **不判**；换机位必须重画 ROI、重新校准。
- **人体朝向不是真值**：背身时 MediaPipe 可能把左右肩按「正对镜头」标，`body.facing` 会判成 `front`（见 `docs/signals.md` §三·八·七）；评估以人工 `scene` 标签为准。
- **伪人门**（`perception.personGate` / `signals.body_evidence`）：手/设备特写被 Pose 补成的「伪人」不参与手臂动作判定；阈值来自少量素材，换机位需复核。
- 手势、PPE、多人、设备框、头部角度的细节与限制见 `docs/reference.md` 与 `docs/multi-and-objects.md`、`docs/equipment-detector.md`、`docs/ppe-training.md`。

## 试点范围与当前证据

对外演示/试点默认用 `web/profiles/pilot-panel.json`，只承诺能拿证据的部分：

- **在范围内**：固定机位、单人、panel-only 的 `operating` / `drain_sample` / `near_equipment`；姿态与上半身只作上下文。
- **不在范围内**：多人、8 类手势精度、PPE 准确率、头部角度精度、`oil_sample`、valve/gauge 作主判据、跨机位/换人泛化——引擎仍会算这些信号，但不得写进验收。
- **当前证据（2026-12-22 复跑）**：`npm run eval`（= `eval-data/incoming` 递归 + `pilot-panel`，583 帧 9 段：1 段 58s 正例演示 + 8 段硬负例）上 `operating 4 TP / 2 FN / 4 FP`（R .667 / P .50）、`near 5/1/2`（R .833 / P .714）；n<20，页面只显示「样本不足」。这是 `pilot-panel` 口径的标注数据（另有下条 real-eval 回归基线），**不能当验收数字**。
- **真实素材回归基线**：`eval-data/real-eval`（5 段人工标注 / 765 帧，含正例与反例），跑法 `npm run eval:real`（`refuel` 档 + `--allow-camera-mismatch`），报告写入 `eval-data/real-eval/report-refuel.md`。与上条 pilot 不是同一批素材/口径，不合并计数。
- **升级条件**：按 `docs/data-collection.md` 补 2 人 × 2 机位、每动作 ≥40 正 / 20 反，带 `camera` / `subject` 字段，用 `deterministic-replay.mjs` 固定 fps 复跑；达不到就不扩大承诺。

## 目录

```
web/            浏览器 Demo（纯静态，无构建链）
  index.html      界面
  js/             27 个模块（约 13.4k 行）：kpt / pose / pose-rtmpose / hands / track / geometry / signals / actions / params / draw / app 等
  profiles/       场景 profile（只写与默认阈值的差异）；experiments/ 为 A/B 实验变体
  test/           纯 Node 单测 + 离线评估器（evaluate.mjs 与 eval/ 子目录）
docs/           数据契约、信号定义、评估口径、采集与标注、场景文档
scripts/        评估/回放/采集/素材脚本；check-docs.mjs 文档一致性检查
tools/browser/  一次性浏览器脚本（整片观察、录屏、截图；需要 serve.py + Chrome，不进 npm test）
data/           测试素材（样例图/视频）
eval-data/      评估素材与标注（不进 git）
serve.py        本地静态服务器
```

每个文件的职责见 [`docs/reference.md`](docs/reference.md)「目录」。

## 验证

```bash
npm test                        # 24 个纯 Node 测试文件，合计 1933 项，约 22–25s
node scripts/check-docs.mjs     # 文档/代码/实测数字一致性（9 项；--skip-tests 时「测试总数」为 SKIP）
```

页面级无头检查（需要 `serve.py` 已启动 + 本地 `web/vendor`、`web/models`）与全部逐条测试清单见 `docs/reference.md`「验证」。

## 评估自己的素材 / 量化准确率

1. Demo 里播放素材 → 点「导出」得到 `.jsonl`（一行一帧），放进 `eval-data/`；
2. 标注流程（起草 → 人工改边界/补反例 → 清单 → 打分 → 拟合阈值 → LOSO）见 `docs/data-collection.md` 与 `docs/eval.md`；
3. 常用命令：`npm run eval`（pilot 口径）、`npm run eval:real`（真实素材回归基线）、`npm run accuracy`（写 `web/accuracy.json`，页面「准确率」的数据源，口径 = `incoming` 递归 + `pilot-panel`）。

## 已知限制（重点）

- **默认感知模型是 RTMPose（纯 2D）**：`rtmpose-m` / `rtmpose-s` = RTMDet-nano（320×320，内置 NMS）人框 + RTMPose body7 SimCC COCO-17（192×256）；页面数据契约不变（`kp_format: mediapipe33` 稀疏槽，`kp_head: null`、`kp_world: []`）。因此：**无米制 worldLandmarks → 3D 角度信号自动退回 2D**；缺内外眼角 → 头朝向不可用（`headPose` 返回 `visible:false`；头朝向本来就不参与 11 个动作判定；PPE 头部框仍退回鼻尖兜底）。SimCC 分数分布与 MediaPipe visibility 不同，已按模型档位做分数线性校准（`scoreScale 1.6 / scoreOffset -0.1`，作用于 `clamp01(v*scale+offset)`）、`personGate` 分档（RTMPose 默认 `gateMinScore 0.42 / gateMinAnchorVis 0.25`，MediaPipe 原值 0.55/0.4 不变）与判定阈值分档（`resolveParamsForModel` 合并 `perception.rtmpose.thresholds`；profile 顶层显式写的 `signals/actions` 与 `personGate` 覆盖优先，MediaPipe 默认逐位不变）。实测只在同机位一段 58s 演示片与 5 段 real-eval（跨机位借 `refuel` ROI）上比过（`CHANGELOG.md` §24、§25），**跨机位泛化未验证**；试点/验收数字仍以 `pilot-panel`（MediaPipe `full`）为准。
- **RTMPose 浏览器耗时（本机 i7-12700H，4 线程 WASM、`serve.py` 带 COOP/COEP）**：实时播放 `rtmpose-m` ≈ **3.4 FPS**、`rtmpose-s` ≈ **6.4 FPS**、MediaPipe `full` ≈ 26 FPS；`?det=1` + `detIntervalMs=250` 下单帧 `timing.pose` EMA 约 260ms（m）/ 155ms（s）。`serve.py` 不再加 COOP/COEP 会退回单线程 WASM，更慢；换别的静态服务器请确认它带这两个头。
- **RTMPose 动作判定 A/B 实测（阈值重写后，2026-12-23 晚）**：
  - 5 段 real-eval 跨机位口径（`refuel` 档 + `--allow-camera-mismatch`，5fps 同网格 765 帧）：**页面当场判定**下 `rtmpose-m` 为 `crouch` 2/0/0、`drainSample` **2/0/0**（MediaPipe `full` 1/1/0）、`nearEquipment` 4/1/0、`operating` 4/0/4，`armRaised` / `armsOpen` / `handAtHead` FP **全部清零**（MediaPipe `full` 也是 0）；未通过的 5 段与 MediaPipe 6 个未通过段中的 5 段完全相同（跨机位硬套 ROI 或特写无躯干），没有一项比 MediaPipe 差。`rtmpose-s` 页面判定相同但 `real-xfmr` 多 1 个 `armsOpen` FP（30.1/30.3s 两帧）。
  - 同机位 `refuel58`（58s / 290 帧，原生 `refuel` 机位，不加 `--allow-camera-mismatch`）：`rtmpose-m` 页面与离线 `replay` 一致为 `operating` **3/3/0**、`nearEquipment` **3/3/0**（7 个反例段全过、0 FP；漏的 3 段正例腕信号 `reach` 均为 null），MediaPipe `full` 为 `3/3/3`、`4/2/3`（漏 3 段正例但各多 3 个 FP）。
  - **离线 `evaluate.mjs` 与页面口径已收敛（2026-12-25）**：RTMPose 导出的离线 `replay` 改走与页面相同的 `PersonPipelines`（1s 断档重置）并优先读取 `verdicts[].hands`，原离线多算的 1 个 `drainSample` 假 FP 已消除：5 段 real-eval 离线 `rtmpose-m` 为 `crouch 2/0/0`、`drainSample` **2/0/0**、`nearEquipment` 4/1/0、`operating` 4/0/4（与页面当场判定一致）；MediaPipe 仍走原 `replaySingle` 口径（详见 `CHANGELOG.md` §29）。
  - **未验证正例**：`arm_raised` / `arms_open` / `hand_head` / `point` / `oil_sample` 没有人工标注的实拍正例段，本轮只验证了反例不误报与合成骨架单测正例；这些动作在 RTMPose 下的实拍召回未知。
- **动作准确率只有开发集自评**：583 帧 pilot（代理标注，n=6）+ 5 段 real-eval；不能对外当验收数字。
- **手势 / 油样取样 / PPE / 头部角度**：只有口径、工具与合成单测，没有实拍准确率。
- **摄像头实时路径**没有自动化；帧率数字来自无头环境；跨机位、体型泛化没有数据。
- **PPE 冒烟模型**（val mAP50 0.40）与**设备检测器**（同集冒烟，valve 无 val 实例）不能当泛化精度。
- **多人**只在双人样例上验证过「能出 2 条轨迹」；3 人以上、交叉遮挡的 id 稳定性没有量化。
- 其余（头部 2D 近似、背身 180° 歧义、hands-only、外推、漏检补救等）见 `docs/reference.md`「已知限制」。

## 许可

本项目代码以 **MIT** 许可发布，全文见 `LICENSE`。Copyright (c) 2026 王宇 (b8nw27v7wp-bit)

| 组件 | 许可 |
|---|---|
| MediaPipe Tasks Vision（`@mediapipe/tasks-vision`，含 PoseLandmarker / HandLandmarker 权重） | Apache-2.0 |
| onnxruntime-web（PPE ONNX / RTMPose 后端） | MIT |
| RTMPose body7（`rtmpose_m/s_body7.onnx`）+ RTMDet-nano 人框（`rtmdet_nano_person.onnx`，OpenMMLab / rtmlib 官方 ONNX） | Apache-2.0（**权重训练集含 AIC / CrowdPose / PoseTrack18 / MPII / COCO 等公开集，闭源商用前需逐个核对数据集条款**，见 `docs/licensing.md`） |
| Ultralytics YOLOv8n（**仅用于训练冒烟 PPE 模型**，权重与代码） | **AGPL-3.0** |
| `data/` 下的测试图片与视频 | COCO 数据集样本裁剪，仅本地功能验证，不随产品分发 |

逐项资产许可、对外交付前检查清单与 sidecar 要求见 [`docs/licensing.md`](docs/licensing.md)。
Ultralytics YOLO 系列是 AGPL-3.0：本项目只在 PPE 冒烟训练/导出时使用，闭源商用前须处理许可（买 Enterprise 或换 Apache/BSD 检测器重训）。

## 文档导航

[数据契约](docs/frame-schema.md) · [信号定义](docs/signals.md) · [评估](docs/eval.md) · [采集](docs/data-collection.md) · [标注](docs/annotation-kit.md) · [多人/物体/PPE](docs/multi-and-objects.md) · [设备检测器](docs/equipment-detector.md) · [PPE 训练](docs/ppe-training.md) · [开源素材](docs/open-datasets.md) · [许可](docs/licensing.md) · [详细参考](docs/reference.md) · [整理计划](docs/restructure-plan.md)

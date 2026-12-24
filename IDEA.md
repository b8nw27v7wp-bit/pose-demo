# pose-demo

通用人体姿态识别：一个能直接用、能换场景用的骨架感知 Demo + 一套换场景只改配置的动作识别引擎。

> **范围说明**：本文是项目愿景。当前初始版（`package.json` 0.1.0）只交付了浏览器端 Demo 与离线评估/采集工具；
> Python 引擎、YAML 规则与「换模型只写 adapter」仍是路线（见 `docs/roadmap.md`），尚未实现。
> 主线：通用姿态 Demo + 机场加油场景样例（`refuel` / `pilot-panel` 档）。对外契约以 `README.md` 为准。

## 要做成什么

**通用姿态 Demo（浏览器，零安装）**
- 摄像头 / 上传视频 / 上传图片 / 内置样例 四种输入（图片为单帧判定，无时间窗）
- 实时骨架叠加（33 槽位契约：MediaPipe 33 点；RTMPose 填 17 个 COCO 槽位，其余为 null），按置信度着色
- 关节角度面板 + 动作识别结果 + 关键点 JSON 导出
- 动作集：现役清单以 `web/js/actions.js` 的注册表为准（`README.md`「能识别什么」有摘要）
- 多人实时跟踪、物体/PPE 检测、人体朝向（头部朝向需 MediaPipe 档：RTMPose 默认档缺眼角点，`kp_head=null` 时不可用；见 `docs/multi-and-objects.md`）
- 全本地推理，不上传任何画面；实测浏览器播放 FPS：MediaPipe `full` ≈ 26 FPS，默认 RTMPose `rtmpose-m` ≈ 3.4 FPS、`rtmpose-s` ≈ 6.4 FPS（本机 4 线程 WASM，`README.md`「已知限制」）

**通用动作识别引擎（Python，路线，尚未实现）**
- 感知层可换（MediaPipe / RTMPose-ONNX），输出同一份 frame.jsonl
- 动作判定靠原语 + YAML 规则，换场景只换 profile 配置
- 出事件流（动作、起止时间、置信度、证据帧），可回放、可推送

**"通用"的验收口径**：新增动作只写一个 YAML；新增场景只写 profile；换模型只写一个 adapter；下游代码不动。

文档入口：设计见 `docs/design.md`，路线见 `docs/roadmap.md`，落地记录见 `CHANGELOG.md`，索引见 `PLAN.md`。

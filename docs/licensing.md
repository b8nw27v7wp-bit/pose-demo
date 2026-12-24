# 资产许可与对外交付清单

本文只回答“哪些资产能随产品走、哪些只能内部用、交付前还要补什么”。
准确率口径、数据采集与验收证据链分别见 [`eval.md`](eval.md)、[`data-collection.md`](data-collection.md)
和 [`open-datasets.md`](open-datasets.md)。

> 结论先说：**MediaPipe / EfficientDet / RTMPose / RTMDet 资产标 Apache-2.0，代码层可随产品分发
> （RTMPose / RTMDet 权重的训练集条款需另行核对，见下）；Ultralytics YOLOv8
> 导出的 ONNX 是 AGPL-3.0，不能进闭源交付；MOT17 与公开二创视频只能内部用于开发验证，
> 不能进验收证据链或发布物。** 许可未处理完之前，不要对外承诺“可商用”。

## 一、可随产品分发的运行时与模型

| 资产 | 仓库位置 | 许可 | 说明 |
|---|---|---|---|
| MediaPipe Tasks Vision（JS bundle + wasm） | `web/vendor/`（`npm run fetch:assets` 下载） | Apache-2.0 | `@mediapipe/tasks-vision@1.2.0`，随发布物保留许可与 NOTICE |
| MediaPipe Pose Landmarker（lite / full / heavy） | `web/models/pose_landmarker_*.task` | Apache-2.0 | URL、版本 `/1/`、sha256 锁定在 `scripts/assets.lock.json` |
| MediaPipe Hand Landmarker | `web/models/hand_landmarker.task` | Apache-2.0 | 同上 |
| EfficientDet-Lite0 | `web/models/efficientdet_lite0.tflite` | Apache-2.0 | 物体检测底座；GPU delegate 在本机会 trap，默认 CPU |
| RTMPose body7（s / m，SimCC COCO-17，256×192） | `web/models/rtmpose_s_body7.onnx`、`rtmpose_m_body7.onnx`（+ `.onnx.json` sidecar） | Apache-2.0（代码与权重声明） | 默认姿态后端（`rtmpose-m` / `rtmpose-s`）；URL / zip sha256 / 文件 sha256 锁在 `scripts/assets.lock.json`。**训练集混了 AI Challenger (AIC)、CrowdPose、PoseTrack18、MPII、COCO 等公开数据集，闭源商用前需逐个核对数据集条款** |
| RTMDet-nano 人框（320×320，端到端内置 NMS） | `web/models/rtmdet_nano_person.onnx`（+ `.onnx.json` sidecar） | Apache-2.0（代码与权重声明） | RTMPose 的 top-down 人框检测器（MMPose 官方 CPU 组合）；同上需核对训练集条款（含 COCO 等） |
| onnxruntime-web | 依赖（PPE ONNX / RTMPose 后端） | MIT | 随发布物保留版权与许可文本 |

RTMPose / RTMDet 的“Apache-2.0”来自 OpenMMLab 仓库与权重发布页的声明；权重是多数据集混训，
上游没有逐数据集列出条款。对外交付前要拿数据集许可原文逐项核对（至少 COCO、CrowdPose、
AIC、PoseTrack18、MPII）；没核完之前只能内部研究/演示，不能写进“可商用”承诺。

这些资产的许可文本建议随发布物放进 `THIRD_PARTY_NOTICES`（至少包含 Apache-2.0 全文、
MediaPipe 版权归属和 onnxruntime-web 的 MIT 文本）。模型本身按“现状”提供，不附带准确率担保。

## 二、高风险：Ultralytics YOLOv8 导出物（AGPL-3.0）

| 资产 | 仓库位置 | 许可 | 当前用途 |
|---|---|---|---|
| 设备检测模型 | `web/models/equipment.onnx`、`airport-equipment.onnx`、`equipment-oilsample.onnx`（及 `.onnx.json` sidecar） | **AGPL-3.0** | pilot 的 `operating` / `near_equipment` 物体证据 |
| PPE 冒烟模型 | `web/models/ppe_smoke.onnx`（及 `.onnx.json`） | **AGPL-3.0** | 只验证链路，不是正式 PPE 模型 |
| YOLOv8 权重/训练代码 | `yolov8n.pt`、`yolov8s-worldv2.pt`（本地，不进 git） | **AGPL-3.0** | 训练/导出用 |

AGPL-3.0 的关键约束：

- 闭源分发、SaaS/网络服务、把模型嵌进客户端，通常都要求整个作品按 AGPL 开源；
  单独“模型文件是模型、代码是代码”的分割不构成豁免。
- **对外交付前二选一**：换成 Apache/BSD 许可的检测器重训（例如 RT-DETR 官方权重，或
  torchvision `ssdlite320_mobilenet_v3_large`），或购买 Ultralytics Enterprise 授权并把授权凭证
  随交付物归档。
- 换模型后要重跑 `web/test/ppe-eval.mjs` / `evaluate.mjs` 的 A/B，确认精度不退化；
  许可未核实前不要把新模型写进验收结论。
- `docs/ppe-training.md` 与 `docs/equipment-detector.md` 记录了训练/导出流程，但流程可复现
  不等于许可可用。

## 三、数据与影像

| 数据 | 许可 / 约束 | 允许用途 | 交付要求 |
|---|---|---|---|
| MOT17（含 `mot17/*.mp4`、帧、gt） | **CC BY-NC-SA 3.0（非商用、相同方式共享）** | 内部研究、多人跟踪链路验证、阈值/误报检查 | **不进验收证据链、不进发布物、不进对外报告**；`eval-data/` 已在 `.gitignore` |
| 公开二创演示视频 | 原视频作者版权 + 平台服务条款 | 仅内部演示、内部回归 | 不随产品分发、不对外发布；需要对外素材时换成自有或已授权视频 |
| `data/` 下的测试图片/视频 | 由 COCO 样本（经 Ultralytics assets）裁剪 | 本地功能验证 | 不随产品分发；发布前从交付包剔除 |
| 人员影像/隐私 | 肖像权、个人信息保护法（PIPL）等 | 取得书面授权后采集 | 最小化采集、去标识/打码、限定访问、约定保存期与删除机制 |

注意：当前 `web/accuracy.json` 的开发期负例里出现过 `mot17-*-negative-*` 片段。MOT17 段只能
作为开发期误报检查；**对外验收前必须剔除这些段，换成自有或已授权的负例并重跑 accuracy**。
同理，`runs/`、`eval-data/` 里的实拍影像含人员画面，不能直接打包进客户交付物。

## 四、许可信息随模型 sidecar / 发布物一起提供

`web/models/*.onnx.json` 目前分两类：RTMPose / RTMDet-nano 的 sidecar 由 `scripts/fetch-assets.py` 生成，含 `license`、`sha256`、`sourceUrl`/`archiveSha256` 等来源元数据（仅作来源/许可记录，运行时尚未读取校验）；既有的设备检测 / PPE 模型 sidecar 仍只有 `labels`、`inputSize`、`sha256` 等推理元数据、**没有许可字段**。
对外交付前，每个模型 sidecar 至少补齐：

```json
{
  "model": "equipment.onnx",
  "version": "1",
  "sha256": "<与文件一致>",
  "license": "AGPL-3.0",
  "licenseUrl": "https://www.gnu.org/licenses/agpl-3.0.html",
  "source": "Ultralytics YOLOv8 export",
  "upstream": "https://github.com/ultralytics/ultralytics",
  "notices": "THIRD_PARTY_NOTICES.md"
}
```

发布物同时应包含：

- `THIRD_PARTY_NOTICES.md`：Apache-2.0 / MIT 全文与版权归属；
- `scripts/assets.lock.json`：下载来源、固定版本、sha256、许可；
- 本页（`docs/licensing.md`）的发布时快照；
- 若购买 Ultralytics Enterprise：授权合同/凭证的归档位置说明（凭证本身不必放进公开包）。

## 五、对外交付前检查清单

- [ ] `web/models/` 与交付包中没有 Ultralytics 导出的 `.onnx` / `.pt`；或已购买 Enterprise 授权并归档凭证。
- [ ] 新检测器的许可证原文、权重来源、版本、sha256 已核对，并写入 sidecar 与 `THIRD_PARTY_NOTICES`。
- [ ] RTMPose / RTMDet 权重的训练集条款（AIC / CrowdPose / PoseTrack18 / MPII / COCO 等）已逐项核对并留档；未核完不进闭源商用交付。
- [ ] MOT17、公开二创视频、`data/` 测试素材没有进入交付包、验收报告、演示视频或 `web/accuracy.json` 的依据链。
- [ ] 使用 MOT17 负例得到的数字已重跑替换；对外报告只引用自有/授权数据。
- [ ] 人员影像有书面授权，已去标识/打码，明确保存期、访问权限与删除方式。
- [ ] 每个模型 sidecar 带 `license` / `licenseUrl` / `source` / `upstream` / `version` / `sha256`。
- [ ] 发布物带 `THIRD_PARTY_NOTICES.md`，包含 Apache-2.0、MIT 与 MediaPipe/onnxruntime 归属。
- [ ] `scripts/assets.lock.json` 的 sha256 与实际随包文件一致（`npm run fetch:assets` 会校验；离线可用 `sha256sum`）。
- [ ] 法务/合规复核完成，并记录复核人与日期。

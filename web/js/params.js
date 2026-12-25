// params.js — 阈值参数的唯一定义处
// 为什么单独一层：校准（PLAN §12.3 B/D）必须能把拟合出来的阈值写进 profile 并生效。
// 阈值散落在 signals.js / actions.js 里，拟合结果就只能改源码，无法比较、无法回滚。
//
// profile 文件的格式 = 本结构的一个子集（只写要覆盖的键），见 web/profiles/ 与 docs/eval.md。
// 所有默认值都是"量级参考"，必须用自己的校准数据替换（docs/signals.md §四）。

export const DEFAULT_PARAMS = {
  signals: {
    // 平滑（单位：Hz）
    smoothing: {
      minCutoff: 1.0, beta: 0.05, dCutoff: 1.0,
      angleCutoff: 1.5, angleBeta: 0.02,
      upright: { minCutoff: 1.5, beta: 0.02 },
    },
    scaleMedianFrames: 5,
    // 左右侧选择滞回：另一侧的可信度要高出这么多才换侧。
    // 不设滞回时，两侧可见性在阈值附近抖动会让膝角/肘角在两条腿之间来回跳。
    // 深蹲/俯卧撑计数下线后不再有「换侧中止半程」，换侧只影响后续信号选哪一侧。
    sideHysteresis: 0.15,
    // 关节角突变剔除：角速度超过 maxRate（度/秒）且间隔不超过 maxDtMs 时，
    // 视为单帧坏点（不给滤波器、也不沿用旧值冒充当前）。持续超过 maxDtMs 才接受新值。
    // 用「角速度」而不是固定角度：100ms 内跳 100° 是 1000°/s（真实快速下蹲量级），
    // 33ms 内跳 100° 是 3000°/s（坏点量级）—— 同一个角度差在两种帧率下含义完全不同。
    angleJump: { maxRate: 1500, maxDtMs: 250 },
    visMin: 0.3,          // 单点可见性低于此值 → 依赖它的信号给 NaN
    minScore: 0.45,       // 画面内关键点平均置信度低于此值 → ok=false，动作层冻结
    minTorsoVis: 0.4,     // 肩/髋四点最低可见性
    // 髋不可信（上半身构图 / 贴身机位）时，用肩宽换算躯干长：torso ≈ shoulderWidth × 此值。
    // 实测（MediaPipe world）肩宽 0.315m / 躯干长 0.489m ≈ 1.55；2D 正面视角会更小，
    // 取 1.4 折中。只影响尺度归一化，阈值仍按躯干长拟合。
    shoulderToTorso: 1.4,
    // 髋刚离开画面（遮挡/上半身构图）时，沿用本人最后一次实测躯干长的时长（ms）。
    // 超过后改用 shoulderToTorso 估算；0 = 关闭（立即改用肩宽比例）。
    scaleHoldMs: 800,
    // —— 3D（worldLandmarks）——
    // 默认只开「语义与 2D 直接可比」的两类：关节角、直立度。
    // legVertical / ratios 的量纲相对 2D 有系统性偏移（3D 腿长/躯干 ≈2.0，2D 约 1.3），
    // 先保持 2D 判定、把它们以 *_3d 信号导出，等 R4 用数据重拟合阈值后再切（见 docs/signals.md §一·五）。
    world: {
      enabled: true,          // 总开关；false 时所有信号退回 2D
      angles: true,           // knee_L/R、elbow_L/R、hip_L/R 有 world 时用 3D 夹角
      uprightness: true,      // 躯干向量与重力轴的点积（抗相机倾斜）
      legVertical: false,     // 3D 腿竖直比（量纲与 2D 不同，R4 再开）
      ratios: false,          // reach / hands_close / head 的距离比值改用世界距离
      // 骨骼长度一致性：每条肢体在 world 下的长度做个体中位数，当前帧偏离 > tolerance 判不可靠。
      // 比 visibility 更能抓住「手在背后、腕点漂到别处」。
      boneCheck: { enabled: true, windowFrames: 60, minSamples: 10, tolerance: 0.2 },
    },
    // 一阶差分：角速度（度/秒）
    velocity: { minCutoff: 3.0, beta: 0.05, minDtMs: 8, maxDtMs: 500 },
    // 短时遮挡外推：可见性掉下去但不超过这个时长时，按最后速度外推并标记 extrapolated。
    // boneConstraint：外推点同时受「父关节 + 最后已知骨长」约束（腕/肘/膝/踝），
    // 避免常速度外推把被挡住的腕点漂到躯干另一侧。min/maxRatio 是骨长容差倍数。
    occlusion: {
      maxExtrapMs: 300,
      boneConstraint: { enabled: true, minRatio: 0.6, maxRatio: 1.5 },
    },
    // 上半身姿态的几何门：以「躯干明确朝上」为主要判据，高宽比只在躯干接近水平/倒置时兜底。
    //   之前只用高/宽 ≥ minAspect：手臂张开、背身手肘外张、伏在设备上作业都会让 bbox
    //   比高还宽，于是真实上半身被整段判成 null（2026-11-27 在 b787/变压器素材回放：
    //   270/730、126/183 个「肩+髋可见」帧被这一道门挡掉）。
    //   minAspect：高/宽的下限，仅在 uprightness ≤ wideMinUpright 时生效。
    //   wideMinUpright：宽框仍算上半身的最小直立度。0.2≈78°（距竖直），
    //   能放进「伏身作业」但挡住躯干横向/倒置的「手+设备特写伪人」。
    //   bbox 缺失时不设门。
    upperBody: { minAspect: 0.9, wideMinUpright: 0.2 },
    // 腿证据可信度（2026-11-26 蹲下误报修复）：背身 + 下半身被设备挡住/出画时，Pose 会
    // 把腿「折进躯干」——膝盖落到髋上方、脚踝悬在腰线附近，2D 骨架看着就是一个蹲姿，
    // 3D 膝角也跟着弯（world 由同一批坏点拟合）。真人站立/半蹲/深蹲的膝盖都在髋下方；
    // 低机位/俯拍只会让它略高（实测真蹲 ≤0，伪骨架 0.33~0.58）。
    // kneeAboveHipMax：单腿（leg_vertical_pick 用的那条）(髋 y − 膝 y)/躯干长 的上限，
    // 正 = 膝在画面里位于髋上方。超过即判 legs_trusted=false：
    //   · 蹲下不吃这份腿证据；· legs_visible=false → 姿态退回「上半身直立/前倾」；
    //   · 界面不画这条腿的骨架（画出来会让人以为判出了蹲姿）。
    // 换机位（尤其低机位）后要按新素材重标；不是「膝在髋上方就一定是假的」，只是离得
    // 这么远时更可能是模型凑出来的。
    legs: { kneeAboveHipMax: 0.3 },
    // 人体朝向（正面/背面/侧对）：肩线方向 + 肩宽/躯干长。背对相机时 MediaPipe 仍可能
    // 给高可见度的鼻/眼点，但头部几何不可信；朝向只信躯干。yaw 符号：0=正对镜头，
    // ±180=背对，正=面向画面右。见 docs/signals.md §三·八·七 与 js/bodyfacing.js。
    // 用途：把相机方位角换算成受试者自身方位（油样取样「手在身体前方」、背身的前伸/指向）。
    bodyFacing: {
      enabled: true,
      visMin: 0.3,        // 0~1，肩点可见性下限
      // 肩线不可用、退回髋线时的髋点可见性下限。默认取信号层的 minTorsoVis(0.4)：
      // 髋点低于这个值连 scale 都不采信，拿它判朝向只会把方位角转错。
      hipVisMin: 0.4,
      frontMax: 45,       // |yaw| ≤ 此值 → 正面（度）
      backMin: 135,       // |yaw| ≥ 此值 → 背面（度）；两者之间为侧对
      sideRatio: 0.3,     // 2D 肩宽/躯干长 < 此值 → 侧对（实测侧面 P90≈0.27、正面 P50≈0.51）
      sideNoseRatio: 0.08,// 侧对时 |鼻 x - 肩中线 x|/躯干长 超过此值才定「面向画面左/右」
      // 低于此置信度只报告朝向、不参与方位角换算（宁可退回相机口径，也别用坏肩线转角度）
      minConfidence: 0.35,
      holdMs: 200,        // 朝向状态去抖：稳定这么久才切换（只影响 UI/导出）
      // 3D yaw 的圆周平滑时间常数（ms）。肩线在遮挡/特写下逐帧抖，直接进
      // azimuth_body 会让背身的前伸/指向断续命中。0 = 关闭（用原始 yaw）。
      // 只影响方位角换算用的 yaw_smooth，导出的 body.yaw 仍是原始值。
      yawSmoothMs: 200,
    },
    // 头部朝向（yaw/pitch/roll）：不依赖躯干/髋，只有头部 9 点也能判。
    // 用于设备特写、头~胸构图、只有半个头出镜的场景。
    // 符号按受试者自身：yaw 正=向右，pitch 正=低头，roll 正=左侧更低（与画面镜像无关）。
    // 默认只用 2D：Pose 的 world 面部点实测噪声大（同一姿势 yaw 会跳 ±150°），
    // use3d 只给实验 profile；2D 的 yaw/pitch 是近似度，输出带 *_approx。
    head: {
      enabled: true,
      visMin: 0.3,
      minPoints: 2,
      use3d: false,
      // —— 可信度门控（2026-11-20 实拍复核后加）——
      // 远处小脸的眼距只有几像素，1px 噪声就是十几度：低于 minPairPx 直接不给角度。
      minPairPx: 10,        // 眼对/耳对的像素距离下限
      goodPairPx: 20,       // 达到这个尺度不再因尺度降置信
      noseDropMin: -0.3,    // 去倾斜后 (鼻y-眼中心y)/眼距 的解剖范围
      noseDropMax: 1.8,
      maxRoll: 75,          // |roll| 超过此值 → roll 置 null
      // 眼对/耳对 yaw 差超过此值 → yaw 置 null（背身/侧脸硬凑）。
      // 实拍 P90≈105°、背身样例 154°；取 105° 只挡真正互相矛盾的样本。
      maxPairDisagree: 105,
      earYawGain: 2.4,      // 耳对回退的横向增益（耳距约眼距 2.4 倍）
      dirHoldMs: 200,       // 方向状态去抖：稳定这么久才切换（只影响 UI/导出方向）
      // 方向阈值带滞回：进入用 enter，退出用 exit。
      // 2D 用原始归一化量（yaw2d/pitch2d），3D 用度数（yaw/pitch）。
      yawEnter: 15, yawExit: 8,
      pitchEnter: 12, pitchExit: 6,
      yaw2dEnter: 0.3, yaw2dExit: 0.18,
      pitch2dEnter: 0.25, pitch2dExit: 0.12,
    },
    // 注：挥手/抱臂/叉腰/前平举/侧平举/鼓掌的阈值已随动作下线删除，
    // 不要再往这里加回——注册表里已经没有对应动作，加了也没人读。
    arm: {
      raisedMargin: 0.15,             // 腕高于肩多少 scale 算举手
      // maxWristDrop：两侧腕 2D 高度都必须在肩高附近（低于肩不超过此值 × 躯干长）。
      // 蹲姿双手在膝前作业时 2D 抬臂角/伸展距离同样满足「张开」，只有腕高能分开两类——
      // 真实素材实测（2026-12-18）误报帧的腕低于肩 0.27~0.88，真平展≈0。
      openWide: { minElev: 55, maxElev: 125, minReach: 0.9, maxWristDrop: 0.25 },
      // 腕到鼻尖 / scale，小于此值算「手在头部附近」。
      // aboveShoulder：腕最多低于肩多少 scale；走路时手臂前摆会经过脸前，只判距离会误报。
      // noseAboveShoulder：鼻尖要高于肩线（默认开）。蹲着低头时手凑在脸前也会让腕-鼻距
      // 很小，但那是低头看手里的东西（真实素材实测：鼻尖落到肩线以下），不算手在头部。
      head: { maxDist: 0.55, aboveShoulder: 0.5, noseAboveShoulder: true },
      // 油样取样（举瓶到眼前对光检查）：在 head 的距离判据上加一道「手在身体前方」。
      // 摸头/扶眼镜是从侧后方靠近，3D 方位角大；取样是对着光看，手在面前。
      // 没有 3D 时方位角是 NaN，退回纯距离判据（与 hand_head 同口径）——宁可少一层
      // 区分度，也不要把动作整段判掉。maxHeadDist 单位同 head.maxDist（腕-鼻尖 / 躯干长）。
      sampling: { maxHeadDist: 0.55, maxAzimuth: 60 },
      // 放油取样（drain_sample）：半蹲在放油阀旁，双手在阀口与接油盆之间。
      // 与 oil_sample 的区别是「手低 + 双手靠拢 + 屈膝」，不是「手举到眼前」。
      // minElev：抬臂角 0°=手在肩上方、90°=水平、180°=自然下垂；取 100° 表示双手低于肩。
      // maxHandsClose：两腕距离 / 躯干长；阀口到接油盆约一个躯干长以内。
      // minKnee/maxKnee：屈膝区间。下限 60° 来自 2026-11-18 的现场标定——同场景里
      //   深蹲/跪坐（膝角 27–55°）是「针管取样/清洗」，不是阀口接油；半蹲接油在 74–160°。
      //   上限取 120°：膝角越大越接近站立，140° 会放行「站立微屈膝拎低桶」，
      //   收紧到 120 在 7 个标注窗口上事件指标不变（3/3，0 FP）。
      //   判定取「任一条腿」落在区间内，不按可见度选腿：单膝跪地时按支撑腿判，
      //   跪腿本身（约 45–52°）低于下限、不算蹲证据。只支持深跪接油时把 minKnee 降到 0–40。
      // weakKneeFrom/maxLeanUpright：膝角 110–120° 只是弱证据，还要上半身前倾
      //   （uprightness ≤0.8）；站姿躯干直立（≈0.9），不会仅因微屈膝命中。
      // 膝完全不可用时退回「明显前倾」（uprightness ≤ maxUpright）。
      // wristHipMax：双腕 (wristY − hipY)/scale 的上限（注意图像 y 向下为正）：
      //   ≤ 此值才成立。负值（如 −0.1）= 双腕须在画面髋线**以上**至少 0.1 躯干长；
      //   正值 = 允许双腕低于髋线最多该值倍躯干长；null = 不检查（MediaPipe 默认）。
      //   用途（RTMPose 纯 2D 档）：放宽 2D 膝角区间后，走路摆臂（双腕垂在髋线下方，比值约 +0.4）
      //   会凑出「低手+屈膝」在 noArm 上误报，加这道髋线相对高度门可拦。受机位俯仰与髋点位置影响，
      //   是画面投影量而非 3D 高度，跨机位需重标（实测见 docs/signals.md §三·十）。
      drain: {
        minElev: 100, maxHandsClose: 1.3, minKnee: 60, maxKnee: 120,
        weakKneeFrom: 110, maxLeanUpright: 0.8, maxUpright: 0.2,
        wristHipMax: null,
      },
      // 腕-肩距离 / scale 的物理上限：超过说明腕点串到了别人手臂或背景物体上
      // （实测 RTMPose 串腕 reach 2.3~3.7，真人肩腕距约 1.0~1.7 倍躯干长）。
      // 超上限时该侧腕判为不可用（armUsable=false），不给举手/张开/伸手/操作凑数。
      // null = 不检查（MediaPipe 默认保持原行为）。
      maxReach: null,
      // 2D 举手的抬臂角上限（度，默认 null = 不按 2D 角度上限过滤，仅看腕高于肩 raisedMargin）：
      // 仅作用于无 3D elevTorso 的 2D 回退分支（有 3D 时仍只过 3D elevTorso + 腕高于肩），侧平举略高过肩不算举手。
      raisedElevMax2d: null,
      // 3D 抬臂角（相对躯干）：0°=手在躯干延长线上（举起），90°=水平，180°=沿身体下垂
      elevTorso: { raised: 75 },
      // 手臂伸出：腕到肩距离 / scale。自然下垂实测 ≈0.84，前伸约 1.5+
      extend: { minReach: 1.25, minElev: 30 },
      // 3D 水平方位角：0°=正前方，±90°=正侧方。用来区分前平举与侧平举。
      // 必须配合「手臂接近水平」才有效：手自然下垂时水平分量接近 0，方位角是噪声
      // minReach：平举时手臂必须基本伸直（3D 腕-肩距离 / 躯干长）。弯着胳膊横在胸前
      // （走路/抱臂）会被 3D 方位角算成水平，但 reach 只有 0.5~0.8，用这道门挡掉。
      // wristMaxDrop：腕最多低于肩多少躯干长（2D 物理门）。以前写死 0.4，
      // README 又说阈值都在 params.js；换机位/俯拍需要用 profile 调时改不到，
      // 指向（point）与前后平举会跟着漂（PLAN §22.4 P2）。
      // fallback2d：没有 worldLandmarks（纯 2D 模型）时 point_dir 是否退回 2D 抬臂角+腕高+伸直判据。
      // false（默认，MediaPipe 口径）：无 3D 时 point_dir 恒 false；true：用 2D elev 判水平、
      // 方位角项在无 3D 方位角时跳过（指向动作本身还要求手部模型判出 pointing/gun）。
      azimuth: {
        frontMax: 35, sideMin: 55, minElev: 60, maxElev: 120, minReach: 0.85, wristMaxDrop: 0.4,
        fallback2d: false,
      },
      // 持物：手闭合且臂未伸出
      carry: { maxReach: 1.2 },
      // 操作设备（阀门/仪表）：手在设备区域内、肩以下、不是自然下垂。
      // roi 是归一化画面坐标 {x,y,w,h}（0~1）；固定机位把它设成阀门/面板区域。
      // **roi=null 时这个动作不判**：没有设备位置就只剩「伸手」这一条弱证据，
      // 在普通视频里会把拿东西/扶栏杆误报成操作设备（宁可弃权）。
      // minElev=90：0°=手在肩上方，90°=水平，180°=正下方；操作阀门多在 90~180。
      // minShoulderVis 用两肩最低可见度挡住「只看到一只手臂」的误检。
      operating: {
        minReachRoi: 0.65,
        minElev: 90,
        maxElev: 179,
        minShoulderVis: 0.4,
        // 手被设备挡住时用肘兜底：肘在 ROI 内、离肩够远、不是垂在身侧。
        // 肘比整个人框更接近「手臂在设备上」，误报比「人在 ROI 里」低得多。
        minElbowVis: 0.3,
        minElbowReach: 0.35,
        minElbowElev: 60,
        // 肘兜底总开关。2026-11-12 实测油样片：110 个 operating 帧里 67 个是「只有肘」成立的，
        // 80 个连手都没检出——这条兜底在 refuel 上承担了大部分召回，也承担了大部分误报。
        elbowFallback: true,
        // 只有腕点不可用（真的被挡住）时才允许肘兜底。
        // 默认 false（旧行为）；打开后，手可见但张开的帧不会再被肘兜底判成操作。
        elbowFallbackHideWrist: false,
        roi: null,
        // 多边形/多区域 ROI：rois 非空时完全忽略上面的 roi（换机位按设备形状圈）。
        // 每个 zone: { id, points: [[x,y],...] }，归一化 0~1；未配置时保持旧行为。
        rois: [],
        // 设备检测框（可选）：物体检测器输出这些类别时，优先用「腕/肘到框的距离」，
        // ROI 只在允许兜底时参与。空数组 = 只用 ROI（默认；接入档见 refuel-equipment.json）。
        equipmentLabels: [],
        equipmentMinScore: 0.35,
        // 点到检测框边缘的距离 / scale；框内为 0。0.35 ≈ 躯干长的 35%。
        equipmentMaxDist: 0.35,
        // 配了 equipmentLabels 但本帧没检出设备框时，是否退回人工 ROI。
        // true（默认）= 旧行为：检测器漏检时仍靠 ROI 判，召回稳，但**没有物体证据**
        //   （硬负例里只要 ROI 里有人走过就会命中；实测见 docs/equipment-detector.md §6）。
        // false = 失败即不判（fail-closed）：这一帧没有设备框，operating 不成立。
        //   这是「物体证据」真正生效的开关，代价是检测器漏检直接变 FN。
        //   nearEquipment 默认跟随这个开关（null），可在它自己的配置里单独覆盖。
        equipmentFallbackRoi: true,
        // —— 设备框的时序确认（equipment.js）——
        // 单帧误检不能立刻变成「设备证据」：同一位置要在**两次不同的检测**里都命中才算确认。
        // 1 = 关闭时序确认（旧行为）。检测器隔帧出框/单帧误检多时，2 是性价比最高的一档。
        boxMinHits: 2,
        // 确认过的框消失超过这么久才作废；与 actions.holds 的 maxGap 分工：
        // 这里管「框在不在」，maxGap 管「动作信号断了几帧还算连续」。
        // 硬约束（validateParams 校验）：配了 equipmentLabels 且 boxMinHits>1 时，
        // 必须 boxMaxAgeMs >= perception.objects.intervalMs + 300。检测间隔比框有效期还长时，
        // 两次检测之间的普通帧会先把轨迹过期，下一次检测又从 hits=1 开始，框永远确认不了。
        boxMaxAgeMs: 600,
        // 有 ROI 时，检测框必须与本工位 ROI **相交**才算设备：
        // 背景里别人的阀门/仪表被检出时，不能拿来给当前操作员当证据。
        // 用「相交」而不是「框中心在内」：ROI 是手圈的设备区域，检测框常常跨在边界上，
        // 中心在 ROI 外但压在设备上的框同样有效（refuel 实测 159 个框里 105 个中心在 ROI 外）。
        // 默认关（逐位保持旧行为）；固定机位 + 有 ROI 的场景在 profile 里打开。
        // ROI 未配置或没有帧尺寸时这道门自动跳过（无法换算像素）。
        // 注意：框被 ROI 挡掉后，仍然按 equipmentFallbackRoi 决定要不要退回 ROI。
        boxRequireInRoi: false,
        // 用「腕→肘线段到框的距离」代替「腕点到框的距离」：
        // 手被面板挡住时腕点会漂到设备外，前臂仍然贴着设备。默认关，按场景打开。
        useForearm: false,
        // operating 必须握持（手型属于 signals.hand.closedShapes）：
        // 走过去/扶着东西时手掌是张开的。没有手部数据时判不成立（fail-closed）。
        requireGrip: false,
        // 人形门：人体框面积/高度/出画/肩髋可见性不合格时不判 operating。
        // 阈值复用 signals.arm.nearEquipment.validity（同一套几何门）；
        // 专门挡「手/油枪特写被凑成躯干」这一类误检。
        requireValidity: false,
        // 人形门的另一半：人体框必须「高于宽」（上限用 signals.upperBody.minAspect）。
        // 横着的框多半是手臂/设备特写被模型凑成了人（refuel 实测 220×147、159×59）。
        // refuel 演示片上会更严格：25/66 个 operating 帧的框低于 0.9，按段看是否真掉召回再开。
        requireUprightBox: false,
      },
      // 在设备旁（上下文事件）：只回答「人站在设备区域里」，**不要**把它并进 operating。
      // 曾经把「人体框与 ROI 重叠」当 operating 的兜底，refuel 上 233/249 条判定都成立，太宽。
      // 单独作为两级事件后，它可以补「手被设备挡住」时的上下文，但不代表在操作。
      // minOverlap：人体框面积落在 ROI 内的比例；minShoulderVis：挡掉只检出手臂/设备的特写误检。
      nearEquipment: {
        minOverlap: 0.3,
        minShoulderVis: 0.4,
        // 人体框竖直门：挡掉横向的手臂/设备特写；但也会挡掉「只见手臂」的真作业镜头。
        // refuel 演示片可关掉换取召回，代价是特写误报会变多（见 docs/signals.md）。
        requireUprightBox: true,
        // 竖直门的判据：false=严格「框高于宽」；true=允许宽框（只要 uprightness 明确朝上，
        // 与 upper_body 同一套放宽逻辑）。伏在设备上作业时人框常比高还宽，严格门会让
        // 整段 near 消失；放宽后仍由 minOverlap / 肩可见度 / 有效性门挡特写。
        uprightBoxRelaxed: false,
        // 没有设备框时是否退回 ROI。null = 跟随 operating.equipmentFallbackRoi（旧行为）；
        // 显式 true/false 可以让 nearEquipment 独立于 operating：operating 需要「手在设备上」
        // 的强证据，可以失败即不判；nearEquipment 只回答「人站在设备区域里」，跟着关会让它
        // 整段消失（refuel 实测 operating fail-closed 时 near 4TP/3FP → 1TP/0FP）。
        equipmentFallbackRoi: null,
        // 人体框有效性门（默认关，保持旧行为）：挡掉过小/满屏/大半出画的「人框」。
        // person.bbox 由全部 33 点取极值，含不可见/出画点，in_frame 天生偏低，
        // 所以 minInFrame 默认只取 0.5；不要在没修 bbox 的前提下收紧。
        validity: {
          enabled: false,
          minAreaRatio: 0.003, maxAreaRatio: 0.9,
          minHeightRatio: 0.15, maxHeightRatio: 1.5,
          minInFrame: 0.5,
          minShoulderVis: 0.4, minTorsoVis: 0.3,
        },
      },
    },
    hand: {
      // 判定为「握住」的手势。ok/gun 是捏取，也算能拿东西
      closedShapes: ['fist', 'ok'],
      // 手型分组（颗粒度：不只分「握没握」，还用具体手势）。
      // 伸手只认张开的手掌；指向只认食指伸出的「指方向 / 手枪」。
      // 指向姿势以前被当成「非闭合」从而同时点亮伸手，这里把两者分开。
      openShapes: ['open'],
      pointShapes: ['pointing', 'gun'],
      // 腕部 ROI 补检：整帧漏检时，以姿态腕点为中心裁一块放大后重检。
      // 全身构图里手只有几十像素，整帧检测实测 0 命中；补检后同一模型 100% 命中。
      // mul = 框边长 / 躯干长；maxCenterOffset = 检出腕点离框中心的最大偏移（占框边长）。
      // 归属判据不是这个偏移量，而是「检出腕点离哪个姿态腕点最近」（hands.js 里做），
      // 这里只是排除离裁图中心太远的框（基本是另一只手/背景）。
      roi: {
        mul: 1.8, minPx: 64, maxPx: 480, maxCenterOffset: 0.6,
        // R12-2：每帧最多给几个人做 ROI 补检（每多一人多一次推理）。默认 2。
        maxPersonsPerFrame: 2,
        // 人的 scale（躯干长，像素）低于此值时不补检：远景裁出来的框全是背景，补检只会烧推理。
        minScalePx: 80,
      },
    },
    grasp: {
      // 拿取状态机的时间窗
      reachToGraspMs: 1500,   // 伸手后多久内合手才算拿取
      minPhaseMs: 120,        // 每阶段最短持续，滤掉单帧抖动
      releaseMs: 200,         // 张手后多久确认「放下」
    },
    gesture: {
      // 手势要累计命中几次才切换（治「张开→剪刀手」来回闪）。
      // 判不出来（unknown）的帧在 keepMs 内跳过、不清零——遮挡一两帧不该把稳定手型打回「—」；
      // 换成另一个手势才清零，所以交替手势仍然切不过去。
      streak: 3,
      // 稳定状态保持多久由 HandShapeStabilizer 的 keepMs（默认 250ms）决定；
      // 之前这里加过一个 edgeKeepMs，但没有任何代码读它，已删除。
    },
    // —— 多人跟踪（track.js）——
    // maxLostMs：人短暂被挡/检出失败时保留 track_id 的时长。太短会频繁换 id（计数清零），
    // 太长会让同一个人在画面里换位后仍占着旧 id 的状态。
    // motion/velAlpha/maxPredictMs：匀速运动模型。两人交叉时只比当前位置容易配反，
    // 用轨迹速度把框外推到当前帧再比。maxPredictMs 限制丢失后还能相信旧速度多久。
    track: {
      maxLostMs: 1500, iouMin: 0.25,
      // 中心距离兜底 gate（单位：身高）。实时播放的 4 序列 A/B 曾显示 0.6→0.8 略好，
      // 但那个测量受丢帧影响，同配置重复跑 ID 切换会在 56~70 之间跳；用 --rate 0.4
      // 慢放逐帧复测（6 序列约 800 对）0.6 与 0.8 都是 72 次，**没有差异**。
      // 保留 0.8：对快速移动/丢帧更宽容，代价是换人时更容易接错一点点。
      centerMax: 0.8,
      // 运动模型默认关：MOT17 A/B 实测（72→107 次切换）反而更差——检测框抖动会被
      // 当成速度。代码保留，profile 可开（motion: true）做对比。
      motion: false, velAlpha: 0.5, maxPredictMs: 500, maxSpeed: 3, motionGapRatio: 1.5,
      // 轻量外观 ReID：bbox 中部 2×2 网格的色相直方图。代码保留，默认关：
      // 慢放逐帧 6 序列 A/B：off 72/810 vs on 81/807，颜色直方图在拥挤/远景里
      // 不够判别，反而会接错人。要试可 profile 里开。
      appearance: false, appearMin: 0.82,
    },
    // —— PPE（安全帽/手套，ppe.js）——
    // classes 是**标签名**，必须与检测模型的 label map 对上；写错时 requirePositive
    // 会把全场判成 unknown，而不是「都没戴」——这是刻意的防误报设计。
    ppe: {
      classes: {
        helmet: ['helmet', 'hard_hat', 'hardhat', 'safety_helmet'],
        glove: ['glove', 'gloves', 'hand_glove'],
        // 负类只作为"直接证据"用：模型明确检出没戴，比"没检出正类"更强。
        // 注意 matchLabel 会把 no_/not_/without_ 开头的标签排除出正类匹配。
        noHelmet: ['no_helmet', 'no_hardhat', 'no helmet'],
        noGlove: ['no_glove', 'no_gloves'],
      },
      minScore: 0.35,
      visMin: 0.3,
      headBoxScale: 0.55,   // 头部区域半边长 / 躯干长
      gloveBoxScale: 0.45,  // 腕部区域半边长 / 躯干长
      // 头部区域优先用 9 个脸/耳关键点（kp_head）：鼻尖不可见但耳朵可见时仍能判。
      // 旧导出/测试没有 kp_head 时自动退回鼻尖与旧几何。
      headFace: {
        enabled: true,
        visMin: 0.3,
        minPoints: 2,
        minSpread: 0.12,     // × scale：太窄的两点不足以定中心
        maxPointDist: 1.0,   // × scale：剔除漂移的耳朵
        bothSides: true,     // 左右两侧都要有点；单侧容易把中心拉偏
        shift: 0.25,         // × half：向上覆盖额头/帽檐
        halfMul: 1.0,        // × headBoxScale
      },
      // 手套区域优先用手部 21 点 bbox；手没检出/没归属时退回腕点方框。
      // fallbackWrist=false 时不退回腕点（避免拿腕点方框冒充手套区域），
      // 该侧直接报 unknown/no_hand。
      gloveHand: {
        enabled: true,
        pad: 0.15,           // × hand bbox 长边
        minScore: 0,         // hand.score 是 handedness 置信度，不是检出置信度
        maxWristDist: 0.8,   // × scale，与 assignHands 的 maxDist 一致
        fallbackWrist: true,
      },
      // 本场从未检出过该类正例 → 只报 unknown。模型类别名写错时防止满屏误报。
      requirePositive: true,
      // R13-10：「本场有正例」的收紧口径。0 = 旧行为（整场 sticky）；
      // >0 时只看最近 positiveWindowMs 内是否至少出现 minPositive 次正例。
      positiveWindowMs: 0,
      minPositive: 3,
      helmet: { minMs: 3000, policy: 'violation' },  // 连续缺失多久算违规
      // 手套默认只报「疑似」：手小、常被遮挡，「没检出」与「没戴」不可区分，
      // 直接进实时违规就是无穷申诉。要升级成违规必须在这里显式改 policy。
      glove: { minMs: 3000, policy: 'suspect' },
    },
  },

  // —— 感知层档位（perception）——
  // 和阈值分开：这两个开关改变的是"跑几个模型"，不是"怎么判"。
  perception: {
    // 多人：关闭时保持原行为（VIDEO 模式 + 只判画面里最大的人）。
    // 打开后改为 IMAGE 模式逐帧独立推理 + 自研跟踪器，代价是每多一个人多一次推理。
    // detConf/presenceConf 默认 0.3（不是单人道 0.5）：远处/被挡的人置信度天然低，
    // 实测同一张双人图 0.5 只回 1 人、0.3 回 2 人。用 mot17-eval 调这两个值时，
    // 把结果和 profile 一起记下来（docs/open-datasets.md）。
    // tiles > 1 时把画面切成 n×n 块分别推理再合并（块间重叠 tileOverlap）：
    // 远处小目标在整帧缩放下会消失，平铺等于把人放大。成本 n² 倍推理，默认关。
    multi: {
      enabled: false, maxPersons: 3, detConf: 0.3, presenceConf: 0.3,
      tiles: 1, tileOverlap: 0.2,
    },
    // 单人道漏检补救：VIDEO 模式没检出人时，用 IMAGE 模式（detConf 0.3）在同一帧补检一次。
    // VIDEO 模式的模型内跟踪在正常帧上更稳，所以只在漏检帧付这次推理，不替换主路径。
    // 典型收益：半身/贴边/小目标（工人被设备挡住一半）从 0 人变成能判上半身动作。
    // fallbackMinScore 用 toPersons 的平均可见度（画面内点）过滤「把设备当人」的误检。
    single: {
      fallback: true,
      fallbackMinScore: 0.45,
      // NULL：VIDEO 模式姿态模型的三道置信度门（MediaPipe 默认都 0.5）。背身上半身/被设备
      // 挡住一半的工人实测得分贴在 0.5 边上，整帧漏检会把 Hold / posture streak 一直重置
      // （2026-12-22 b787 取样罐目视检查 4s：20 帧只检出 9 帧、upper_body 每帧都是 true 但
      // streak 到不了 4 → 无姿态、operating 只成 1 帧）。需要放宽时在 profile 里改这里；
      // 改低会让设备/特写更容易被凑成「人」，先确认 personGate 能挡住（见 docs/signals.md）。
      detConf: 0.5,
      presenceConf: 0.5,
      trackingConf: 0.5,
      // 单人道主目标：largest（默认，面积最大）| torso（躯干长最大）| upright（优先高宽比正常）
      // 近景/特写里「面积最大的人」可能是被凑成人的手和设备；换机位前不要凭感觉改。
      target: 'largest',
      targetMinAspect: 0.9,
    },
    // RTMPose（ONNX，两阶段 Top-down：RTMDet-nano 人框 → RTMPose SimCC 17 点）。
    // 在 #modelSel 选 rtmpose-m / rtmpose-s（默认 rtmpose-m）时生效；MediaPipe 档位不读这段。
    // 纯 2D 模型（无 worldLandmarks），与 MediaPipe 档位相比 3D 角度信号退回 2D，阈值需按新档位校准。
    rtmpose: {
      detScoreThr: 0.3,      // RTMDet 人框分数门（模型已内置 NMS）
      maxCandidates: 3,      // 单人道每帧最多对前几个候选人框跑姿态（主目标仍由 pickSingleTarget 按面积挑）
      // 人检最小间隔（ms）：间隔内复用上一帧平滑后的框，只跑 pose；0=每帧都检。
      // 250ms 时人检最多 4Hz（实测隔离多线程下 RTMDet 68ms/次，每帧检会把帧率压到 3 FPS）。
      // 判定用媒体时间（detReplay 下 video.currentTime*1000），保证确定性回放可复现。
      detIntervalMs: 250,
      bboxPadding: 1.25,     // 官方 bbox padding，防手腕/抬手超出 crop 被截断
      bboxSmoothAlpha: 0.5,  // 单人相邻帧匹配人框的 EMA 平滑系数（1=不平滑）
      // SimCC min(max_x,max_y) → visibility 线性校准：clamp01(v*scale + offset)。
      // 实测 SimCC 肩/髋中位只有 0.48~0.60（真可见关节），脚踝被挡时 ~0.1~0.2；
      // 恒等映射会让下游按 MediaPipe visibility 设计的 0.3/0.4 门把 ~24% 真人帧冻结。
      // (1.6, -0.1) 把肩髋抬进 0.45~0.9、真被挡脚踝（raw <0.25）仍压在 0.3 以下。
      scoreScale: 1.6,
      scoreOffset: -0.1,
      // RTMPose 档位专用 personGate 门限（作用于**校准后**的 score / anchor_vis）。
      // 仅当 profile 没显式写 perception.personGate.minScore / minAnchorVis 时生效。
      gateMinScore: 0.42,
      gateMinAnchorVis: 0.25,
      // RTMPose 专属判定阈值覆盖（结构与 profile 的 params 相同：signals / actions / perception）。
      // 优先级：profile 顶层显式写的 signals/actions 键 > 这里的 thresholds > DEFAULT_PARAMS。
      // 通过 resolveParamsForModel(overrides, model) 在页面与离线 replay 同时生效。
      thresholds: {
        signals: {
          // 校准后的 SimCC 分布：13 点均值中位 ~0.66、肩 min 中位 ~0.67（p10 ~0.52）。
          minScore: 0.42,
          minTorsoVis: 0.35,
          visMin: 0.3,
          arm: {
            // 真双臂平展肩腕距约 1.1~1.3 躯干长，1.8 有 >25% 余量；串腕幻觉实测 2.3~3.7。
            maxReach: 1.8,
            // 无 3D elevTorso 时举手补一道 2D 抬臂角上限（侧平伸略高过肩 elev≈80° 不算举手）。
            raisedElevMax2d: 70,
            // 手在头/脸高度：腕-鼻距 ≤0.4 躯干长（≈0.2m 一个头长半径）、腕最多低于肩 0.15 躯干长
            // （原 0.55/0.5 把弯腰时落在颈下/胸前的操作手也算成「手在头部」）。
            head: { maxDist: 0.4, aboveShoulder: 0.15 },
            azimuth: { fallback2d: true },
            drain: {
              // 2D 膝角在透视缩短下比 3D 小得多（seg2 半蹲 POS 2D 膝角中位 ~30° vs 3D ~77°），
              // 且 seg2 105–115s 反例（手举管到脸侧）人同样蹲着，单用 2D 膝角分不开；
              // 膝角区间放宽作粗筛，wristHipMax（双腕相对髋线 y 差/scale ≤ −0.1，即不低于髋线附近，
              // 主要挡走路时垂在髋下的摆臂凑出「低手+屈膝」）+ maxHandsClose 收窄。
              minKnee: 15, maxKnee: 165, weakKneeFrom: 130,
              maxLeanUpright: 0.8, maxUpright: 0.2, minElev: 100, maxHandsClose: 1.3,
              wristHipMax: -0.1,
            },
          },
        },
      },
    },
    // 画面里只有手（手伸进画面、设备特写、头肩以下全出画）时，姿态模型检出 0 人，
    // 手部推理原本被整段跳过。打开后无人的帧仍跑整帧 HandLandmarker：结果只用于
    // 显示手型/手势，不归属到任何人、不判定任何身体动作（没有人体就没有信号）。
    // 关闭可恢复旧行为（无人帧不付手部推理成本）。
    handsOnly: { enabled: true },

    // 人物有效性门：低清晰度特写里 MediaPipe 会把「手 + 取样管/瓶子」补成一个完整的人
    // （2026-11-17 light_tube 实测：鼻子/双肩/双髋可见性都接近 1，但 bbox 是 62×599 的
    // 细长条，躯干比 bbox 还长；UI 显示「上半身直立」并触发 operating）。
    // 这里只剔除**几何上不可能**的「人」，再用已归属的手做第二道门：
    // 真人的鼻/肩/髋不会整体落在同一只手框里。
    // 阈值来自本机 4 段真实人物素材（b787/transformer/a320/走路）+ light_tube 误检的对比：
    // 保守值在 real-good 上 0% 误杀。拿不到 bbox/kp/手时 fail-open。
    personGate: {
      enabled: true,
      minScore: 0.55,          // 低置信「人」直接不判（real-good P1 0.60）
      minAnchorVis: 0.4,       // 双肩+双髋最低可见性（real-good P1 0.58）
      minAspect: 0.12,         // bbox 宽/高；细长条（取样管）通常 <0.12
      maxAspect: null,         // 宽/高上限，默认关：手臂张开/出画会让 bbox 变宽，先不误杀
      maxTorsoHeight: 1.4,     // 躯干长/bbox 高；>1.4 说明 bbox 不可能装下这个躯干
      // 动作判定用的躯干倒置门（髋在肩下多少×躯干长，0=不允许倒置）。
      // 默认 null 关闭：逐帧剔除会打断 Hold 的连续帧——B787 面板实测把 operating
      // 从 17 次采样打到 1 次（2026-11-18）。需要更严的 profile 可以自行打开。
      minTorsoDrop: null,
      // 骨架绘制门：髋不能高于肩（0；水平/弯腰允许）。设备/工件特写被补成的人
      // 大多是倒置躯干，不画它们的骨架；动作判定仍用上面完整的人物列表。
      drawMinTorsoDrop: 0,
      hand: {
        enabled: true,
        expand: 0.15,          // 手框外扩比例（手部 bbox 比 21 点紧）
        minAnchors: 4,         // 鼻/双肩/双髋至少 4 个落在手框里
        maxHandAreaRatio: 0.5, // 手框面积 ≥ 人体框 50%
        minAllKp: 9,           // 或 13 点里至少 9 个在手框里
      },
    },

    objects: {
      enabled: false,                 // 物体检测（PPE 需要它；默认关，省 GPU）
      // backend：'mediapipe' = Tasks .tflite（自带 label map）；'onnx' = 自训 YOLOv8
      // 导出的 ONNX（ORT Web 推理，类别名必须由下面的 labels 按训练时的顺序给出）。
      backend: 'mediapipe',
      model: 'efficientdet_lite0.tflite',
      // 默认 CPU：efficientdet_lite0 的 GPU delegate 实测在第一次推理就从 wasm 抛
      // "divide by zero"，而且会把这个 wasm 运行时搞坏（之后再建任何实例都挂）。
      // 换自训模型并确认支持 GPU 后，再在 profile 里显式写 'GPU'。
      delegate: 'CPU',
      maxResults: 8,
      scoreThreshold: 0.35,
      // 以下只对 onnx 后端生效
      labels: [],                     // 类别名，顺序 = 训练时 data.yaml 的 names 顺序
      inputSize: 320,                 // 导出 ONNX 时的 imgsz（letterbox 到正方形）
      iouThreshold: 0.45,             // 逐类别 NMS 的 IoU 阈值
      // 物体检测的最小间隔。PPE 是 3 秒级时序判定，不需要每帧都检：
      // MediaPipe/efficientdet 同步推理一次 ~54ms，30fps 下每帧跑会把吞吐从 28fps
      // 拖到 11fps；150ms（约 6.7Hz）足够，主循环只跳过检测、沿用上一帧的框。
      intervalMs: 150,
      // R13-1：没有模型清单（类别顺序/输入尺寸/许可）时拒绝加载自训权重，
      // 避免「权重换了、类别顺序没换」静默产出错误标签。物体线读这个键。
      requireManifest: true,
    },
  },

  actions: {
    posture: {
      // 蹲下：膝明显弯曲、**髋明显下沉**（踝-髋竖直距离 / 躯干长 < 0.8）、躯干不接近水平。
      // 背身时 2D 膝角会被透视压扁，信号层默认优先用 world 3D 膝角（见 docs/signals.md §三·八·八）。
      // 「坐 vs 蹲」用 legVerticalLt（<0.8）区分：坐在椅子上踝-髋竖直距离≈小腿长
      // （比值约 0.9~1.0），深蹲/半蹲时髋明显下沉（0~0.7）。低凳坐着髋同样很低，
      // 几何上无法与蹲分开——这是已知歧义。
      // hipKneeDropGt：髋比膝高出太多（单膝跪地/弓步）不算蹲；用 3D 优先、2D 退回。
      crouch: {
        minMs: 350, streak: 4,
        kneeGt: 20, kneeLt: 135,
        uprightnessGt: 0.2,
        legVerticalLt: 0.8,
        hipKneeDropGt: -0.8,
      },
      // 站/坐需要膝、踝同时可见；桌面机位/上半身构图判不了时保持 null。
      sit: { minMs: 450, streak: 5, kneeGt: 55, kneeLt: 135, uprightnessGt: 0.5, legVerticalLt: 1.05 },
      stand: { minMs: 350, streak: 4, uprightnessGt: 0.8, kneeGt: 150, legVerticalGt: 0.8 },
      // 上半身构图（肩+髋可见、膝/踝不可见）：只判躯干朝向，不冒充站/坐。
      // uprightGt 以上是「上半身直立」，之下到 leanGt 之间是「上半身前倾」；
      // leanGt 以下（躯干接近水平或倒置）不判：可能是躺卧，也可能是髋点漂移。
      // 这两个 id 是**推断**，界面会标「仅上半身可见 · 推断」。
      upper: { minMs: 350, streak: 4, uprightGt: 0.75, leanGt: 0.0 },
    },
    holds: {
      // 通用「调用断档」阈值：除 operating/oilSample/drainSample 这些自带 maxGap 的持续事件外，
      // 所有 Hold 只检查「两次真值更新之间隔了多久」（引擎没被调用/该 track 连续缺帧）。
      // 遮挡 900ms 期间 tracker 仍保留 track，回来时未满的 Hold 会直接成立、
      // 拿取可凭空 +1；500ms 覆盖 5fps 素材（200ms/帧），又小于「遮挡—回来」的常见间隔。
      // 不改变「cond=false 立即重置」的旧语义（maxGapMs 仍为 0）。
      maxCallGap: 500,
      arm: 300, open: 400,
      handFace: 350, bothHandsUp: 350,
      reach: 250, carry: 300, point: 250,
      // 操作设备是「持续在做」的事件：800ms 才成立，单帧伸手不计。
      // operatingMaxGap：允许 300ms 内的短暂掉帧/遮挡不重置计时（手腕常被面板挡住）。
      operating: 800,
      // 按实际采样间隔校准：两次有效观测间隔超过它会重置（引擎漏调用也算）。
      // refuel 档用 600ms（回放中位帧间隔 138ms / p90 365ms），300ms 会把长正例段切碎。
      operatingMaxGap: 300,
      // 在设备旁是上下文事件：1s 才成立，避免走过/路过时闪一下
      nearEquipment: 1000,
      // 油样取样是「持续在看」的事件：看一次样瓶通常 2~5s，取 1s 避免抬手擦汗/扶眼镜
      // 这类瞬时动作命中；比 handFace(350ms) 长，是因为它要表达「在做作业」而不是「手在头边」。
      oilSample: 1000,
      // 取样时腕点常被样瓶/自己的手挡住，逐帧判定会断续（实测公开素材上相邻命中间隔
      // 100~500ms）。和 operatingMaxGap 同一套理由：短暂掉帧不重新计时。
      // 不能更大——两段独立动作（看一次、放下、再看）之间的间隔通常 >1s，粘连就失去意义。
      oilSampleMaxGap: 500,
      // 放油取样：蹲下、双手在阀口与接油盆之间通常持续 2s 以上，取 1s；
      // 手被油盆/阀门挡住时会断续（实测单侧腕点经常整段消失），允许 900ms 的掉帧。
      // 900ms 仍小于「取样—起身—再蹲下」的间隔，不会把两次动作粘成一次。
      drainSample: 1000,
      drainSampleMaxGap: 900,
    },
  },
};

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = isPlain(out[k]) && isPlain(v) ? deepMerge(out[k], v) : v;
  }
  return out;
}

/** 把 profile 覆盖项合到默认参数上。未给出的键保持默认，便于 profile 只写差分。 */
export function resolveParams(overrides = {}) {
  return deepMerge(DEFAULT_PARAMS, overrides);
}

/** 内置 RTMPose 档位（与 pose-rtmpose.js 的 RTMPOSE_PRESETS 键一致）。 */
export const RTMPOSE_MODEL_IDS = Object.freeze(['rtmpose-m', 'rtmpose-s']);

/** 判断模型档位是否为 RTMPose（SimCC 分数分布 + 纯 2D 无 worldLandmarks）。 */
export function isRtmposeModel(model) {
  return typeof model === 'string' && RTMPOSE_MODEL_IDS.includes(model);
}

/**
 * 按感知模型档位解析判定参数（MediaPipe 与旧导出无 model 时 = resolveParams，逐位不变）。
 *
 * RTMPose 档合并顺序（后者覆盖前者）：
 *   DEFAULT_PARAMS → perception.rtmpose.thresholds（可被 profile 同名段补充）→ profile 原始 overrides。
 * 因此 profile 顶层显式写的 `signals.xxx` / `actions.xxx` 永远优先于模型专属默认；
 * profile 未写的键用 RTMPose 校准值（SimCC 分数分布 + 纯 2D 几何），而不是沿用 MediaPipe 阈值。
 *
 * 幂等：对已解析结果再次调用仍返回同样参数（profile 里已含全部显式键，优先级最高）。
 */
export function resolveParamsForModel(overrides = {}, model) {
  if (!isRtmposeModel(model)) return resolveParams(overrides);
  const raw = isPlain(overrides) ? overrides : {};
  const rtDefaults = DEFAULT_PARAMS.perception.rtmpose.thresholds || {};
  const profileRt = raw.perception?.rtmpose?.thresholds;
  const modelDefaults = isPlain(profileRt) ? deepMerge(rtDefaults, profileRt) : rtDefaults;
  return deepMerge(DEFAULT_PARAMS, deepMerge(modelDefaults, raw));
}

/** 设备框时序确认的推理耗时余量（ms）：boxMaxAgeMs 至少要覆盖 intervalMs + 这个值。 */
export const BOX_MAX_AGE_MARGIN_MS = 300;

/**
 * 放油取样（`signals.arm.drain`）的值域校验。
 *
 * 这些阈值写错不会报错、只会让 `drainCrouched` 恒 false（例如 `minKnee > maxKnee`、
 * `maxHandsClose=0`），动作静默失效；所以在加载 profile / 评估器读取时直接抛错。
 * 允许 profile 用更窄或更宽的区间，但必须是有限数值且范围合法。
 *
 * @param {object} drain 已合并默认值的 drain 配置
 * @throws {Error} 任一值非法时
 */
function validateDrainParams(drain = null) {
  // profile 把 drain 写成 null/数字时 deepMerge 会整段替换掉默认对象；
  // 这里给出明确报错，而不是在后面 signals.js 里抛 TypeError。
  if (!isPlain(drain)) {
    throw new Error(
      `参数组合非法：signals.arm.drain=${JSON.stringify(drain)} 必须是对象。`,
    );
  }
  const num = (key) => {
    const v = drain[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(
        `参数组合非法：signals.arm.drain.${key}=${JSON.stringify(v)} 必须是有限数值。`,
      );
    }
    return v;
  };
  const range = (key, v, lo, hi) => {
    if (v < lo || v > hi) {
      throw new Error(
        `参数组合非法：signals.arm.drain.${key}=${v} 必须在 ${lo}–${hi} 之间。`,
      );
    }
  };
  const minKnee = num('minKnee');
  const maxKnee = num('maxKnee');
  range('minKnee', minKnee, 0, 180);
  range('maxKnee', maxKnee, 0, 180);
  if (minKnee > maxKnee) {
    throw new Error(
      `参数组合非法：signals.arm.drain.minKnee=${minKnee} 必须 <= maxKnee=${maxKnee}。`
      + ' 区间反了时 drainCrouched 对所有帧恒 false，放油取样会静默失效。',
    );
  }
  range('weakKneeFrom', num('weakKneeFrom'), 0, 180);
  range('minElev', num('minElev'), 0, 180);
  const maxHandsClose = num('maxHandsClose');
  if (maxHandsClose <= 0) {
    throw new Error(
      `参数组合非法：signals.arm.drain.maxHandsClose=${maxHandsClose} 必须 > 0，`
      + ' 否则两腕靠拢条件永远不成立。',
    );
  }
  range('maxUpright', num('maxUpright'), -1, 1);
  range('maxLeanUpright', num('maxLeanUpright'), -1, 1);
  if (drain.wristHipMax != null) {
    range('wristHipMax', num('wristHipMax'), -3, 3);
  }
}

/**
 * 头部朝向（`signals.head`）的值域校验。
 *
 * 与 `validateDrainParams` 同一口径：这些阈值写错不会报错、只会让头部信号静默失效。
 * 例如 `noseDropMin >= noseDropMax`（区间反过来）时每帧都判 `nose_geometry`，
 * yaw/pitch/roll 恒为 null；`yawEnter <= yawExit` 时方向在阈值附近逐帧抖动；
 * `minPairPx > goodPairPx` 时置信缩放与尺度门互相矛盾。
 *
 * 关掉的档（`enabled:false`）不校验门控阈值：关掉就是不要这些值，不该因此拦 profile。
 *
 * @param {object} head 已合并默认值的 head 配置
 * @throws {Error} 任一值非法时
 */
function validateHeadParams(head = null) {
  if (!isPlain(head)) {
    throw new Error(
      `参数组合非法：signals.head=${JSON.stringify(head)} 必须是对象。`,
    );
  }
  if (head.enabled === false) return;
  const num = (key) => {
    const v = head[key];
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new Error(
        `参数组合非法：signals.head.${key}=${JSON.stringify(v)} 必须是有限数值。`,
      );
    }
    return v;
  };
  const range = (key, lo, hi) => {
    const v = num(key);
    if (v < lo || v > hi) {
      throw new Error(
        `参数组合非法：signals.head.${key}=${v} 必须在 ${lo}~${hi} 之间。`,
      );
    }
    return v;
  };
  // 滞回对：进入阈值要严格大于退出阈值，否则状态机会在阈值附近来回翻；
  // 同时约束量纲与符号——2D 组比较的是归一化量（-1~1），3D 组比较的是度（0~90）。
  // 把 3D 的度数写进 2D 键（例如 pitch2dEnter:12）时 2D 永远达不到阈值，方向恒 front，
  // 这类错法不会抛错、只会静默失效，所以必须在加载时拦住。
  const descending = (enterKey, exitKey, max) => {
    const enter = num(enterKey);
    const exit = num(exitKey);
    if (exit < 0 || enter > max) {
      throw new Error(
        `参数组合非法：signals.head.${enterKey}=${enter} / ${exitKey}=${exit} `
        + `必须在 0~${max} 之间（${max === 1 ? '2D 归一化量' : '3D 度数'}）。`,
      );
    }
    if (!(enter > exit)) {
      throw new Error(
        `参数组合非法：signals.head.${enterKey}=${enter} 必须大于 ${exitKey}=${exit}，`
        + ' 否则方向滞回失效、阈值附近逐帧翻转。',
      );
    }
  };

  range('visMin', 0, 1);
  const minPoints = range('minPoints', 1, 9);
  if (!Number.isInteger(minPoints)) {
    throw new Error(`参数组合非法：signals.head.minPoints=${minPoints} 必须是整数。`);
  }
  const minPairPx = range('minPairPx', 0, Infinity);
  const goodPairPx = num('goodPairPx');
  if (!(goodPairPx > 0) || goodPairPx < minPairPx) {
    throw new Error(
      `参数组合非法：signals.head.goodPairPx=${goodPairPx} 必须 > 0 且 >= `
      + `minPairPx=${minPairPx}（尺度门与置信缩放用的是同一个眼对距离）。`,
    );
  }
  const dropMin = num('noseDropMin');
  const dropMax = num('noseDropMax');
  if (!(dropMax > dropMin)) {
    throw new Error(
      `参数组合非法：signals.head.noseDropMax=${dropMax} 必须大于 `
      + `noseDropMin=${dropMin}，否则鼻-眼几何门对每一帧都成立，三轴恒为 null。`,
    );
  }
  range('maxRoll', 0, 90);
  range('maxPairDisagree', 0, 180);
  const gain = num('earYawGain');
  if (!(gain > 0)) {
    throw new Error(`参数组合非法：signals.head.earYawGain=${gain} 必须 > 0。`);
  }
  const hold = num('dirHoldMs');
  if (hold < 0) {
    throw new Error(`参数组合非法：signals.head.dirHoldMs=${hold} 必须 >= 0（0 = 关闭去抖）。`);
  }
  descending('yawEnter', 'yawExit', 90);
  descending('pitchEnter', 'pitchExit', 90);
  descending('yaw2dEnter', 'yaw2dExit', 1);
  descending('pitch2dEnter', 'pitch2dExit', 1);
}

/**
 * 人体朝向（`signals.bodyFacing`）的值域校验。
 *
 * 与 head/drain 同一口径：写错的阈值不会报错，只会让朝向静默恒为某一档或逐帧翻转。
 *   · `frontMax >= backMin`：正面/背面的区间重叠或颠倒，侧对永远判不出来；
 *   · `sideRatio <= 0`：2D 肩宽比永远不小于它，侧对彻底失效；
 *   · `sideNoseRatio` 越界：侧对方向要么恒判、要么永不判。
 *
 * `enabled:false` 时不校验：关掉就是不要这个信号。
 *
 * @param {object} cfg 已合并默认值的 signals.bodyFacing
 * @throws {Error} 任一值非法时
 */
function validateBodyFacingParams(cfg = null) {
  if (!isPlain(cfg)) {
    throw new Error(
      `参数组合非法：signals.bodyFacing=${JSON.stringify(cfg)} 必须是对象。`,
    );
  }
  if (cfg.enabled === false) return;
  const num = (key, lo, hi) => {
    const v = cfg[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) {
      throw new Error(
        `参数组合非法：signals.bodyFacing.${key}=${JSON.stringify(v)} 必须在 ${lo}~${hi} 之间。`,
      );
    }
    return v;
  };
  num('visMin', 0, 1);
  num('hipVisMin', 0, 1);
  const frontMax = num('frontMax', 0, 90);
  const backMin = num('backMin', 90, 180);
  if (!(frontMax < backMin)) {
    throw new Error(
      `参数组合非法：signals.bodyFacing.frontMax=${frontMax} 必须小于 backMin=${backMin}，`
      + ' 否则正面/背面的区间重叠，侧对永远判不出来。',
    );
  }
  num('sideRatio', 1e-6, 2);
  num('sideNoseRatio', 0, 1);
  num('minConfidence', 0, 1);
  if (cfg.holdMs < 0 || !Number.isFinite(cfg.holdMs)) {
    throw new Error(
      `参数组合非法：signals.bodyFacing.holdMs=${JSON.stringify(cfg.holdMs)} 必须 >= 0（0 = 关闭去抖）。`,
    );
  }
  if (cfg.yawSmoothMs != null && (!Number.isFinite(cfg.yawSmoothMs) || cfg.yawSmoothMs < 0)) {
    throw new Error(
      `参数组合非法：signals.bodyFacing.yawSmoothMs=${JSON.stringify(cfg.yawSmoothMs)} `
      + '必须 >= 0（0 = 关闭 yaw 平滑）。',
    );
  }
}

/**
 * 遮挡外推参数校验（`signals.occlusion`）。
 *
 * `boneConstraint` 的容差写反（minRatio > maxRatio、或区间不含 1）时，外推点会被
 * 夹到不可能的距离上，腕/膝角会持续漂；`occlusion: null` 则让 SignalEngine 构造时
 * 读 `maxExtrapMs` 抛 TypeError，整页停摆。两者都在加载期拦住。
 *
 * @param {object} occ 已合并默认值的 signals.occlusion
 * @throws {Error} 结构或值域非法时
 */
function validateOcclusionParams(occ = null) {
  if (!isPlain(occ)) {
    throw new Error(`参数组合非法：signals.occlusion=${JSON.stringify(occ)} 必须是对象。`);
  }
  const maxExtrapMs = occ.maxExtrapMs;
  if (typeof maxExtrapMs !== 'number' || !Number.isFinite(maxExtrapMs) || maxExtrapMs < 0) {
    throw new Error(
      `参数组合非法：signals.occlusion.maxExtrapMs=${JSON.stringify(maxExtrapMs)} 必须 >= 0。`,
    );
  }
  const bc = occ.boneConstraint;
  if (bc == null) return;
  if (!isPlain(bc)) {
    throw new Error(`参数组合非法：signals.occlusion.boneConstraint=${JSON.stringify(bc)} 必须是对象。`);
  }
  // 必须是真布尔：`"false"` 在 KpFilter 的 `enabled !== false` 里会被当成开启。
  if (bc.enabled != null && typeof bc.enabled !== 'boolean') {
    throw new Error(
      `参数组合非法：signals.occlusion.boneConstraint.enabled=${JSON.stringify(bc.enabled)} `
      + '必须是布尔值。',
    );
  }
  if (bc.enabled === false) return;
  const minR = bc.minRatio;
  const maxR = bc.maxRatio;
  if (typeof minR !== 'number' || !Number.isFinite(minR) || !(minR > 0 && minR <= 1)) {
    throw new Error(
      `参数组合非法：signals.occlusion.boneConstraint.minRatio=${JSON.stringify(minR)} `
      + '必须在 (0, 1] 之间。',
    );
  }
  if (typeof maxR !== 'number' || !Number.isFinite(maxR) || !(maxR >= 1 && maxR <= 3)) {
    throw new Error(
      `参数组合非法：signals.occlusion.boneConstraint.maxRatio=${JSON.stringify(maxR)} `
      + '必须在 [1, 3] 之间。',
    );
  }
  if (!(minR < maxR)) {
    throw new Error(
      `参数组合非法：signals.occlusion.boneConstraint.minRatio=${minR} 必须小于 maxRatio=${maxR}。`,
    );
  }
}

/** `signals.scaleHoldMs`：髋离开画面后沿用本人躯干长的时长。 */
function validateScaleParams(signals = null) {
  const v = signals?.scaleHoldMs;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new Error(
      `参数组合非法：signals.scaleHoldMs=${JSON.stringify(v)} 必须 >= 0（0 = 立即改用肩宽比例）。`,
    );
  }
}

/**
 * 上半身姿态几何门（`signals.upperBody`）的值域校验。
 *
 * `wideMinUpright` 写成负数会让所有宽框都算上半身（包括横向的设备/手特写伪人）；
 * 写成 ≥1 则等效于关闭「宽框放行」，真实伏身作业重新被判成 null。两者都不会报错，
 * 只会静默改变姿态输出，所以在加载期拦住。
 *
 * @param {object} ub 已合并默认值的 signals.upperBody
 * @throws {Error} 值非法时
 */
function validateUpperBodyParams(ub = null) {
  if (!isPlain(ub)) {
    throw new Error(`参数组合非法：signals.upperBody=${JSON.stringify(ub)} 必须是对象。`);
  }
  const minAspect = ub.minAspect;
  if (typeof minAspect !== 'number' || !Number.isFinite(minAspect) || !(minAspect > 0)) {
    throw new Error(
      `参数组合非法：signals.upperBody.minAspect=${JSON.stringify(minAspect)} 必须 > 0`
      + '（单位：高/宽）。',
    );
  }
  const wide = ub.wideMinUpright;
  if (typeof wide !== 'number' || !Number.isFinite(wide) || wide < 0 || wide > 1) {
    throw new Error(
      `参数组合非法：signals.upperBody.wideMinUpright=${JSON.stringify(wide)} 必须在 0~1 之间`
      + '（cos 值；0.2≈78°，越大越严）。',
    );
  }
}

/**
 * 腿证据可信度（`signals.legs`）的值域校验。
 *
 * `kneeAboveHipMax` 写错不会报错，只会让腿证据静默恒可信（过大）或恒不可信（过小）：
 * 恒可信 = 2026-11-26 的蹲下误报原样回来；恒不可信 = 蹲下/站/坐永远判不出来。
 * 允许小负值：低机位素材里可以收紧到「膝必须明确低于髋」。
 *
 * @param {object} legs 已合并默认值的 signals.legs
 * @throws {Error} 值非法时
 */
function validateLegsParams(legs = null) {
  if (!isPlain(legs)) {
    throw new Error(`参数组合非法：signals.legs=${JSON.stringify(legs)} 必须是对象。`);
  }
  const v = legs.kneeAboveHipMax;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < -1 || v > 2) {
    throw new Error(
      `参数组合非法：signals.legs.kneeAboveHipMax=${JSON.stringify(v)} 必须在 -1~2 之间`
      + '（单位：躯干长；正 = 膝盖在髋上方多少）。',
    );
  }
}

/**
 * 蹲下姿态（`actions.posture.crouch`）的值域校验。
 *
 * 这些阈值写错不会报错，只会让蹲下静默恒为 false（或恒为 true）：
 *   · `kneeGt >= kneeLt`：膝角区间为空；
 *   · `legVerticalLt` 过大：站立/坐姿都过不了，蹲下永远不成立；
 *   · `hipKneeDropGt` 写反：跪姿/弓步反而被放行。
 * 站/坐的阈值仍是历史口径，暂不在这里扩展校验。
 *
 * @param {object} crouch 已合并默认值的 actions.posture.crouch
 * @throws {Error} 任一值非法时
 */
function validateCrouchParams(crouch = null) {
  if (!isPlain(crouch)) {
    throw new Error(
      `参数组合非法：actions.posture.crouch=${JSON.stringify(crouch)} 必须是对象。`,
    );
  }
  const num = (key, lo, hi) => {
    const v = crouch[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) {
      throw new Error(
        `参数组合非法：actions.posture.crouch.${key}=${JSON.stringify(v)} 必须在 ${lo}~${hi} 之间。`,
      );
    }
    return v;
  };
  const kneeGt = num('kneeGt', 0, 180);
  const kneeLt = num('kneeLt', 0, 180);
  if (!(kneeGt < kneeLt)) {
    throw new Error(
      `参数组合非法：actions.posture.crouch.kneeGt=${kneeGt} 必须小于 kneeLt=${kneeLt}，`
      + ' 否则蹲下的膝角区间为空。',
    );
  }
  num('uprightnessGt', -1, 1);
  num('legVerticalLt', 0, 3);
  num('hipKneeDropGt', -3, 3);
  if (!(crouch.minMs >= 0) || !Number.isFinite(crouch.minMs)) {
    throw new Error(
      `参数组合非法：actions.posture.crouch.minMs=${JSON.stringify(crouch.minMs)} 必须 >= 0。`,
    );
  }
  if (!Number.isInteger(crouch.streak) || crouch.streak < 1) {
    throw new Error(
      `参数组合非法：actions.posture.crouch.streak=${JSON.stringify(crouch.streak)} 必须是 >=1 的整数。`,
    );
  }
}

/**
 * `signals.arm.operating` / `nearEquipment` 的结构校验。
 *
 * deepMerge 遇到 null / 数组 / 字符串会**整段替换**默认对象：
 *   · `operating: null` → SignalEngine 构造读 `operating.boxMinHits` 抛 TypeError，
 *     经 loopSafe 进入 stopLoop，整页停止推理；
 *   · `equipmentLabels: "panel"`（字符串）→ 逐帧 `(labels || []).map` 抛错，同样停摆。
 * 这两类都属于「加载时能拦住就不该让运行期崩」，与 drain/head 的整段类型校验同一口径。
 *
 * @param {object} arm 已合并默认值的 signals.arm
 * @throws {Error} 结构非法时
 */
function validateArmStructure(arm = null) {
  if (!isPlain(arm)) {
    throw new Error(`参数组合非法：signals.arm=${JSON.stringify(arm)} 必须是对象。`);
  }
  for (const key of ['operating', 'nearEquipment']) {
    const v = arm[key];
    if (!isPlain(v)) {
      throw new Error(
        `参数组合非法：signals.arm.${key}=${JSON.stringify(v)} 必须是对象。`,
      );
    }
  }
  const labels = arm.operating.equipmentLabels;
  if (labels != null && !Array.isArray(labels)) {
    throw new Error(
      `参数组合非法：signals.arm.operating.equipmentLabels=${JSON.stringify(labels)} `
      + '必须是数组（设备类别名列表；没配就写 []）。',
    );
  }
  // 前后平举/指向的 2D 腕高门：写错（负数/字符串）会让 arm_front 恒 false 或恒 true，
  // 动作静默失效；必须在加载 profile 时拦住。
  const wristDrop = arm.azimuth?.wristMaxDrop;
  if (!isPlain(arm.azimuth)) {
    throw new Error(`参数组合非法：signals.arm.azimuth=${JSON.stringify(arm.azimuth)} 必须是对象。`);
  }
  if (typeof wristDrop !== 'number' || !Number.isFinite(wristDrop) || wristDrop < 0 || wristDrop > 3) {
    throw new Error(
      `参数组合非法：signals.arm.azimuth.wristMaxDrop=${JSON.stringify(wristDrop)} 必须在 0–3 之间`
      + '（单位：躯干长；0.4 ≈ 腕在肩下 0.4 个躯干长）。',
    );
  }
  if (arm.azimuth.fallback2d != null && typeof arm.azimuth.fallback2d !== 'boolean') {
    throw new Error(
      `参数组合非法：signals.arm.azimuth.fallback2d=${JSON.stringify(arm.azimuth.fallback2d)} 必须是布尔值。`,
    );
  }
  const maxReach = arm.maxReach;
  if (maxReach != null
    && (typeof maxReach !== 'number' || !Number.isFinite(maxReach) || maxReach <= 0 || maxReach > 5)) {
    throw new Error(
      `参数组合非法：signals.arm.maxReach=${JSON.stringify(maxReach)} 必须为 null（关闭）或 (0, 5] 的有限数（单位：躯干长）。`,
    );
  }
  const re2d = arm.raisedElevMax2d;
  if (re2d != null && (typeof re2d !== 'number' || !Number.isFinite(re2d) || re2d <= 0 || re2d > 180)) {
    throw new Error(
      `参数组合非法：signals.arm.raisedElevMax2d=${JSON.stringify(re2d)} 必须为 null（关闭）或 (0, 180] 的有限数（度）。`,
    );
  }
}

/**
 * 参数一致性校验：非法组合在**加载时**报错，而不是让判定静默失效。
 *
 * 硬约束：
 *   1. 放油取样（`signals.arm.drain`）：`minKnee <= maxKnee`（区间反了时 `drainCrouched`
 *      对所有帧恒 false）、`maxHandsClose > 0`、膝角/抬臂角都在 0–180、直立度在 −1–1。
 *      这些值写错时动作会静默失效，排查只能逐帧看信号，所以在加载/评估器读取时就拦住。
 *   2. 头部朝向（`signals.head`）：鼻-眼几何区间、2D/3D 的 enter/exit 滞回对、尺度门
 *      （`minPairPx`/`goodPairPx`）与其余值域；写错的后果同上（三轴恒 null 或方向抖动）。
 *   3. 人体朝向（`signals.bodyFacing`）：正面/背面区间不能重叠，肩宽比/鼻偏移/去抖值域；
 *      写错时朝向静默恒一档或逐帧翻转。
 *   4. 蹲下姿态（`actions.posture.crouch`）：膝角区间不能为空，腿竖直比/髋-膝差/保持窗
 *      值域；写错时蹲下静默恒 false 或把跪姿放进来。
 *   5. 腿证据可信度（`signals.legs`）：`kneeAboveHipMax` 值域；写错时腿证据恒可信
 *      （背身伪骨架又能判成蹲下）或恒不可信（蹲下/站/坐全部失效）。
 *   6. 设备框的时序确认要求框的有效期覆盖检测间隔：
 *   `equipmentLabels` 非空 且（`boxMinHits > 1` 或 fail-closed `equipmentFallbackRoi=false`）时，
 *   `boxMaxAgeMs >= objects.intervalMs + 300`。
 * 违反时，两次检测之间的普通帧会先把轨迹过期：`boxMinHits > 1` 时下一次检测又从 hits=1 开始，
 * 框永远累计不到 `minHits`；fail-closed 时那段时间没有任何设备证据，operating Hold 每个检测周期
 * 都被清零，动作永不成立。审查实测 intervalMs=1000、boxMaxAgeMs=600 下确认态 328/366 → 4/30。
 * 300ms 是 ONNX 推理耗时量级；不静默自动放大 maxAge——那会让「框在不在」的语义随配置漂移。
 *
 * 没配设备类别（不消费设备框）时不约束；有 ROI 兜底（equipmentFallbackRoi=true）且
 * boxMinHits=1 时，框过期会退回 ROI，也不会出现「被清零」的静默失效，因此不强制。
 *
 * @param {object} overrides profile 覆盖项（与 resolveParams 同一口径）
 * @param {string} [model] 感知模型档位；传 rtmpose-m/s 时连同 `perception.rtmpose.thresholds` 一起校验
 * @throws {Error} 组合非法时
 * @returns {object} 合并后的完整参数
 */
export function validateParams(overrides = {}, model) {
  const rawRt = overrides?.perception?.rtmpose?.thresholds;
  if (rawRt !== undefined && !isPlain(rawRt)) {
    throw new Error('参数组合非法：perception.rtmpose.thresholds 必须是对象（signals/actions 覆盖项）。');
  }
  const resolved = resolveParamsForModel(overrides, model);
  validateResolvedParams(resolved);
  // profile 里写了的 perception.rtmpose.thresholds 即使当前是 MediaPipe 档也要一并校验：
  // 用户随时可能切到 rtmpose-m/s，非法值不能等到切档后才静默失效。
  if (rawRt !== undefined && !isRtmposeModel(model)) {
    validateResolvedParams(resolveParamsForModel(overrides, 'rtmpose-m'));
  }
  return resolved;
}

/**
 * 校验一份已按模型合并好的完整参数。抽出来是为了让「MediaPipe 档 + profile 里的
 * rtmpose 阈值」也能复用同一套规则（见 validateParams）。
 */
function validateResolvedParams(resolved) {
  const signals = resolved.signals || {};
  for (const k of ['minScore', 'minTorsoVis', 'visMin']) {
    const v = signals[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error(
        `参数组合非法：signals.${k}=${JSON.stringify(v)} 必须在 0~1 之间`
        + '（写错会让画面置信门恒 false 冻结动作，或让低置信点被当成可见）。',
      );
    }
  }
  const armHead = signals.arm?.head;
  if (!isPlain(armHead)) {
    throw new Error(`参数组合非法：signals.arm.head=${JSON.stringify(armHead)} 必须是对象。`);
  }
  const hd = armHead.maxDist;
  if (typeof hd !== 'number' || !Number.isFinite(hd) || !(hd > 0) || hd > 5) {
    throw new Error(
      `参数组合非法：signals.arm.head.maxDist=${JSON.stringify(hd)} 必须是 (0, 5] 的有限数（单位：躯干长）。`,
    );
  }
  const ab = armHead.aboveShoulder;
  if (typeof ab !== 'number' || !Number.isFinite(ab) || ab < -2 || ab > 3) {
    throw new Error(
      `参数组合非法：signals.arm.head.aboveShoulder=${JSON.stringify(ab)} 必须在 -2~3 之间（单位：躯干长）。`,
    );
  }
  if (armHead.noseAboveShoulder !== undefined && typeof armHead.noseAboveShoulder !== 'boolean') {
    throw new Error(
      `参数组合非法：signals.arm.head.noseAboveShoulder=${JSON.stringify(armHead.noseAboveShoulder)} 必须是布尔值。`,
    );
  }
  const pg = resolved.perception?.personGate;
  if (!isPlain(pg) || typeof pg.enabled !== 'boolean'
    || !isPlain(pg.hand) || typeof pg.hand.enabled !== 'boolean') {
    throw new Error(
      `参数组合非法：perception.personGate=${JSON.stringify(pg)} 必须是含 enabled / hand.enabled 布尔值的对象`
      + '（写 null 会把整个人物门静默关掉）。',
    );
  }
  for (const k of ['minScore', 'minAnchorVis']) {
    const v = pg[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error(`参数组合非法：perception.personGate.${k}=${JSON.stringify(v)} 必须在 0~1 之间。`);
    }
  }
  validateDrainParams(signals.arm?.drain);
  validateHeadParams(signals.head);
  validateBodyFacingParams(signals.bodyFacing);
  validateLegsParams(signals.legs);
  validateOcclusionParams(signals.occlusion);
  validateScaleParams(signals);
  validateUpperBodyParams(signals.upperBody);
  const handsOnly = resolved.perception?.handsOnly;
  if (!isPlain(handsOnly) || typeof handsOnly.enabled !== 'boolean') {
    throw new Error(
      `参数组合非法：perception.handsOnly=${JSON.stringify(handsOnly)} 必须是 `
      + '{ enabled: boolean }（写 null/字符串会在主循环里静默失效）。',
    );
  }
  const rt = resolved.perception?.rtmpose || {};
  const rtRanges = {
    detScoreThr: [0, 1, false], bboxPadding: [1, 2, true], bboxSmoothAlpha: [0, 1, false],
    scoreScale: [0.1, 10, true], scoreOffset: [-0.5, 0.5, true],
    gateMinScore: [0, 1, false], gateMinAnchorVis: [0, 1, false],
  };
  for (const [k, [lo, hi, includeLo]] of Object.entries(rtRanges)) {
    const v = rt[k];
    const ok = typeof v === 'number' && Number.isFinite(v)
      && (includeLo ? v >= lo : v > lo) && v <= hi;
    if (!ok) {
      throw new Error(
        `参数组合非法：perception.rtmpose.${k}=${JSON.stringify(v)} 必须在 `
        + `${includeLo ? '[' : '('}${lo}, ${hi}] 范围内。`,
      );
    }
  }
  if (!Number.isInteger(rt.maxCandidates) || rt.maxCandidates < 1 || rt.maxCandidates > 8) {
    throw new Error(
      `参数组合非法：perception.rtmpose.maxCandidates=${JSON.stringify(rt.maxCandidates)} 必须是 1~8 的整数。`,
    );
  }
  if (typeof rt.detIntervalMs !== 'number' || !Number.isFinite(rt.detIntervalMs) || rt.detIntervalMs < 0) {
    throw new Error(
      `参数组合非法：perception.rtmpose.detIntervalMs=${JSON.stringify(rt.detIntervalMs)} 必须是 >= 0 的有限数（毫秒）。`,
    );
  }
  const singleGate = resolved.perception?.single || {};
  for (const k of ['detConf', 'presenceConf', 'trackingConf']) {
    const v = singleGate[k];
    if (typeof v !== 'number' || !(v > 0 && v <= 1)) {
      throw new Error(
        `参数组合非法：perception.single.${k}=${JSON.stringify(v)} 必须是 (0, 1] 的数字（MediaPipe 置信度门槛）。`,
      );
    }
  }
  validateCrouchParams(resolved.actions?.posture?.crouch);
  validateArmStructure(signals.arm);
  const op = signals.arm?.operating || {};
  const labels = Array.isArray(op.equipmentLabels) ? op.equipmentLabels : [];
  const minHits = Number(op.boxMinHits);
  const maxAge = Number(op.boxMaxAgeMs);
  const interval = Number(resolved.perception?.objects?.intervalMs);
  // boxMinHits=1 也不代表不消费时间：fail-closed（ROI 不兜底）时框一过期，
  // 两次检测之间就没有任何设备证据，operating 会被 Hold 清零。
  const consumesBoxLifetime = minHits > 1 || op.equipmentFallbackRoi === false;
  if (!labels.length || !consumesBoxLifetime || !Number.isFinite(maxAge) || !Number.isFinite(interval)) {
    return;
  }
  const minMaxAge = interval + BOX_MAX_AGE_MARGIN_MS;
  if (maxAge < minMaxAge) {
    throw new Error(
      `参数组合非法：signals.arm.operating.boxMaxAgeMs=${maxAge} 必须 >= `
      + `perception.objects.intervalMs（${interval}）+ ${BOX_MAX_AGE_MARGIN_MS} = ${minMaxAge}。`
      + ' 检测间隔不短于框有效期时，两次检测之间的帧会先把设备框过期，'
      + ' boxMinHits 永远累计不到，operating 会丢掉设备证据。',
    );
  }
}

/**
 * 合并两份覆盖项（后者覆盖前者），不注入默认值。
 * 用于「profile + 自动拟合结果」这类叠加场景：拟合只写它算出来的键，
 * 其余仍由 profile/默认值决定（R4 的 `--fit-out` 与 LOSO 都走这里）。
 */
export function mergeParams(base = {}, over = {}) {
  return deepMerge(base, over);
}

/**
 * profile 文件的解包：文件形如 {name, note, params:{...}}，也接受裸的参数对象。
 * 页面（app.js）与评估器（evaluate.mjs）必须走同一个函数——
 * 曾经只有页面解包、CLI 没有，导致 `--profile` 静默用默认阈值却仍显示已应用。
 */
export function profileParams(raw) {
  if (!raw || typeof raw !== 'object') return {};
  return isPlain(raw.params) ? raw.params : raw;
}

/** profile 的显示名 */
export function profileName(raw, fallback = 'default') {
  return (raw && typeof raw.name === 'string' && raw.name) || fallback;
}

/** 稳定序列化：键按字典序排列，保证"同一组参数、不同写法"得到同一个字符串。 */
function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? String(v);
}

/**
 * 参数指纹（FNV-1a 32 位）。
 * 为什么需要：导出里带一份完整 params 又大又难比，事后想确认"两份数据是不是同一套阈值"
 * 只能人工 diff。指纹让"同阈值"变成一次字符串比较（PLAN §13 R0）。
 * 必须按**生效参数**哈希：传 model 时走 resolveParamsForModel（同一 profile 在
 * MediaPipe 与 RTMPose 下阈值不同 → 指纹必须不同）；不传 model 保持旧口径逐位不变。
 */
export function paramsHash(overrides = {}, model) {
  const s = stableStringify(resolveParamsForModel(overrides, model));
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `fnv1a:${(h >>> 0).toString(16).padStart(8, '0')}`;
}

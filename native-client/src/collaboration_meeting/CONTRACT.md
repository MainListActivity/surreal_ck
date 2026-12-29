# 会议主屏展示契约

独立原生 NSH 入口页，只由 Linux debug+desktop Cargo example 挂载。设计基准 W02-meeting 和 W02-invalid-code（输入“123”、焦点金色细线、加入禁用），会前检查 D08、会议预览 D09、会中界面属后续独立屏幕，不提前实现。正式 lib/root、既有 native-client/ui/meeting、认证/角色/权限/会议协议/媒体/邀请/存储/发布均不变。样例独立顶部22px“设计预览 · 合成数据 · 未连接真实会议”，只内存编辑和导航，示例发起/加入仅提示未连接、未启用设备，绝不真实创建/加入房间、联网、读写真实会议、启用麦克风/摄像头/屏幕、发邀请或假造已入会状态。

- 当前真实宿主 `native-client/src/ui/meeting/page.rs` 已有 MeetingState.can_enter()、Capability、创建/加入的现有会前检查、邀请/进行中列表、会中UI；`native-identity::meeting::valid_code`、`valid_v2_code` 支持当前既有不同形式会议号。**不得将设计样例9位纯数字限制覆盖生产既有编号/协议**。真实接线保持原验证、入会/邀请/状态/媒体流程及已存在功能；这份模块只做入口设计展示，不能删除或替代那些真实能力。
- `Scope(account_id,workspace_id,generation,Provenance)` 区分同一浏览期当前账号与工作区，UI每个ScopedIntent固化挂载时scope。宿主在展示数据/处理开始和加入意图前再核对当前账户、工作区、实例代次、现有授权。换号/退出/切换工作区卸载旧数据和回调，不恢复旧会议码或错误状态。合成 Example ID 和 Live ID 不混用，未知能力不能充作允许。
- `EntryCapability` 表示宿主已经核实的入口可用/不可用/未知；`CodeValidation` 含审查的确切原始 draft 与 Valid/Invalid/Unknown，旧验证不能解锁新输入；`can_join` 需当前draft与验证值一致且已核实入口可用，仅为显示/点击防误触，不是授权判断。在 Live 宿主继续用既有格式规则、归一化与正常会前检查（含真实权限要求）；本模块不做服务器验证、不尝试构造真实房间标识、不限制Live长度。例程9位ASCII数字约束只适用于合成设计样例；无效样例123处于编辑态，加入禁用。真实宿主后续将输入编辑标记接实际焦点生命周期。
- `RequestCreatePrejoin`、`RequestJoinPrejoin{draft}` 只发开启现有会前检查的本地意图，绝不是创建/入会成功；当真实 host 获授权接线时仍独立核实范围、格式、现有 Capability、用户明确选择的麦克风/相机状态及必要确认。UI本身没有任何媒体、网络、邀约或加入请求实现，未知结果不会假报成功。示例只显示明确“不真实操作”的本地说明，不进入真实会议、列表、通知或存储。导航头像仅一个经许可的嵌入设计素材，其在线/未读6是示例而非真实。
- 开发预览 `cargo run --locked --manifest-path native-client/Cargo.toml --features desktop --example collaboration_meeting_preview -- --size 1440x900`，同1024x768和360x800。实际原生窗高额外22px，内容区(0,22,W,H)，原图完整、不缩放。六张正常/无效码截图由独立X11预览获取，invalid场景用合成123在真实原生输入框交互录入；不调用真实会议，不点加入也不启动设备。隔离模型测试证明无效/过期验证/旧scope不启用加入，示例有效意图也不能产生真实入会。正式 Windows/macOS/Android 实机与真实会前检查另外验证。

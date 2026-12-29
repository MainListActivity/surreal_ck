# 消息主屏展示契约（交给真实能力执行者）

本目录是独立 NSH 展示模块。当前只由 Linux debug Cargo example 挂载，不是正式页面、协议、表结构或授权接口；正式 lib/main/Android App root 及更新门不变。后续 Codex 提供权威状态和适配器，再从 #1387 合并后的最新主线接入正式界面。

- ScreenData.scope 的 provenance（Live/Example）标明展示来源；Scope 包含真实 account_id、workspace_id（不透明稳定标识）及宿主挂载 generation。Presentation 固定绑定创建时 scope；每个 ScopedIntent 带同一 scope，宿主必须再次比对当前账号/工作区/generation，过期结果或意图拒绝后才能读/写/展示；切换账号/工作区须卸载旧 screen、更新 generation、清除旧数据/私有草稿/回调。示例构造器仅在独立 debug example 中，不能作为真实空/失败 fallback。独立实例不得共用真实缓存、未读、通知、搜索、历史及文件索引。
- Conversation.id 是权威稳定会话编号；kind 真正区分私聊/群聊。members、member_count、summary 和 time_label 是权限校验后的展示摘要；头像、置顶、免打扰和未读缺失为 None，不能推定为0/false。list_phase/thread_phase 明确等待、成功（可为空）、失败、断线及不可用；保留上次数据时标过时。
- MessageId::Server 仅用于真实已确认稳定ID，未确认的本地操作使用 LocalPending，示例使用 Example。sender.id 与当前 account.id 比较，不比较显示文字；sequence 为权威会话排序（未知为 None），day/time_label 由宿主提供，本次不改时间口径。消息同正文不等同于同ID。Received、Sending、HandedToChannel、Failed、Unknown、ExampleHistory、ExampleOnly 是不同事实；已交给通道只显示“已送出”，不能说已送达/已读。若真实送达乃至已读未来接入，应基于各自独立可核实回执扩展合同。
- Attachment 只含有权不透明ID、文件名、批准的展示大小、类型、可选图片引用和能力标记；AssetResolver由宿主控制，只解已授权标识，不允许UI自行打开任意路径/URL。OpenAttachment是意图，真实宿主遵守原有文件确认与校验回执；未确认不得报已保存或送达。
- Presentation.dispatch 只提交显式用户操作意图：读取/选择/筛选、草稿、主动发送、工具、附件和按 ReadTarget 明确区分列表/会话的读取重试。输入框按会话ID挂载、编辑与发送意图绑定创建时会话；真实宿主不得从事件到达时选中的会话推断目标。失败消息本轮仅显示失败/未知，不自动重放；单条显式发送重试按钮需后续真实宿主结果确认/幂等契约，本轮未接入。真实适配器负责权限、生命周期、幂等、结果读回和错误；不能自动重放发送/邀请/文件写入。Composer can_compose 是权威可用条件，宿主须再次检查，不是授权依据。当前示例控制器仅内存编辑、过滤、切换和示意反馈，禁止任何网络、认证、存储、文件选择/传输、会议/媒体、AI或通知，显著常驻“设计预览 · 合成数据 · 不连接真实会话”。示例不显示真实的已送达、已读、已同步。
- 正式接线前：在合成正常账号/工作区的隔离环境验证不同真实ID、相同显示名/正文、历史顺序、断线/恢复、真空/读取失败/上次数据、权限失效/换号、一次发送。未接能力不可冒充已实现；这份契约不新增权限、不改变任何底层能力。预览验收只证明原生视觉和内存交互。

开发预览：在有固定Rust/NSH依赖与真实Linux图形环境的机器使用 cargo run --locked --manifest-path native-client/Cargo.toml --features desktop --example collaboration_message_preview -- --size 1440x900 （另有 1024x768 / 360x800，--list 显示移动会话列表）。参数 --size 表示设计内容区，实际原生窗口高另加22px独立示例标识。该入口仅 debug_assertions+Linux+desktop 启用。正式 release/package 仍选择原 bin/lib；未接入任何正式 mod。示例素材直接引用当前唯一设计目录的合成 WebP，不复制旧设计图。

本轮工具菜单尚为 UI 占位，OpenTool 只可在独立示例处理，不是可直接接真实通话/AI/文件服务的通用动作；后续各工具独立接线时，对会话工具增加明确稳定会话ID、能力/授权检查和必要用户确认，宿主拒绝旧会话实例。读取重试已区分目标，不仿造发送重试。

设计示例账号头像旁的绿色小点仅由 Example 来源的独立预览绘制，**不代表真实在线**；Live 不绘制此标记，直到存在经核实的在线状态。示例页面常驻合成标识、发送按钮无障碍名称说明是本地演示，示例发送结果明确“未实际发送”，不把视觉控件当作真实确认。

开发示例标识为窗口顶部独立固定高22px醒目条。实际原生窗口比设计内容区高22px（1440×922、1024×790、360×822），布局所有基于高度的计算使用内容区高；manifest记录 contentRect(x=0,y=22,width=W,height=H)。标识显著说明“示例/合成数据、未连接真实会话”，不依赖弹窗、hover、窗口标题或隐藏状态，绝不进入 Live；Live 高度不减。真实/示例共用相同消息组件和数据结构。原PNG完整保留，比较只按内容偏移对齐，不裁剪缩放。手机示例文件名可完整单行就完整显示，实际超宽才省略，绝不折行遮挡。

- `compact_sessions` 与 `send_on_enter` 为宿主明确提供的可选展示偏好，未知保留 None；示例内存独立，默认不改变既有消息密度。紧凑只改变列表密度，发送键行为由后续 M03 接线与测试明确，不以展示偏好冒充真实发送成功。

# 文件主屏展示契约

独立原生 NSH 文件汇总页面；当前只由 Linux debug+desktop Cargo example 挂载。正式 lib/root/identity_ui/file_ui、安卓共享模块、安装/发布均不改；严格按顺序待 #1387 和前序接线协调。网页 W04-files 为设计基准。页面只有文件元数据，不接受真实路径、URL、文件字节、文件描述符或凭据；合成示例两条文件仅来自设计 `web/src/collaboration/data.ts` 的名称、尺寸文案、会话名、类型，文件内容本身完全不嵌入、不读、不保存。导航头像为独立许可白名单中的一个设计图片；常驻22px“设计预览 · 合成数据 · 未连接真实文件”。样例搜索在内存；点击预览/下载只提示“未读取文件”“未下载、未保存”，绝不调用文件选择、下载或发送服务，不显示已保存/送达。文件详情弹窗为后续独立界面，实际文件传输由现有宿主和Codex能力负责。

- 现有 `native-client/src/file_ui.rs::Files` 管理当前会话文件选择、待确认 offer、接收进度和已提交文件；`native-transport::transfer::CommittedFile` 有已提交 transfer ID+目标。没有可以据此宣称跨会话完整持久文件清册的现成权威索引，Codex后续提供身份与工作区授权后的真实会话/消息/附件索引及文件实际状态。不将当前传输路径、文件系统列表、文件名猜测当全局历史；本模块不修改其逻辑或授权。
- 真实 `FileRef` 包含不透明稳定 conversation_id、message_id、attachment_id，显示名称重复不能合并或互换目标。FileEntry 的会话展示名、文件名、类型和大小/图像尺寸文案来自可信已授权元数据；可缺的属性不假定为0，缺失明确注明。Availability 与 can_preview/can_download 为已核实的展示能力，不授权实际操作；未知/失败禁用操作，旧快照标注可能不是最新、禁用读/下载，明确读失败而非零文件。重试只发读取意图，禁止自动重放文件请求。文件名搜索只筛选当前已允许的列表，不做跨工作区检索。
- `Scope` 由 account_id、workspace_id、generation、Provenance组成，同实例所有行需 origin 与 scope 一致、FileRef 不重复。意图绑定创建时scope；真实宿主在读/预览/下载前重新核验当前账号工作区、实例代次、目标稳定ID、权限和可用状态，过期结果拒绝，离开清除旧数据。样例使用独立 Example ID，不进入真实会话历史、搜索、文件目录、缓存、未读、通知或传输。
- 宿主真实下载要遵循已有正常用户确认/目标文件选择、完整性与提交回执，未知结果不能报成功；本次不提供任何实际文件操作实现。后续真接线需合成正常账户验证跨工作区不串、同名不同ID、文件失效/缺失、断线/旧数据、真实下载成功和拒绝提示，一次点击只作一次显式意图；此处开发例程不能替代。
- 开发预览 `cargo run --locked --manifest-path native-client/Cargo.toml --features desktop --example collaboration_files_preview -- --size 1440x900`，同1024x768、360x800；参数是设计内容区，原生真实窗高额外22标识。只在 Linux debug desktop 启用，正式bin/lib不挂载。无独立错误/断线设计参考，不造对应基准；仅例程测试状态逻辑。

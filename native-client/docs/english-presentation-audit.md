# 吉吉原生客户端：中英文展示检查

## 范围和语言来源

- 以已合并 #1486 的正式主线代码为准（df8ef93d，树与原1622逐树一致），不包含尚未上线的补邀客户端（#1494）。不改变服务协议、权限、连接、加密记录、发送、清除、文件保存、会议设备控制、安装发布特性或既有候选包。
- 正式应用启动取 NSH 当前设备语言，`en-*` 为英文，`zh-*` 及其它未支持的语言保留原中文。原群聊卡的 English/中文按钮现在共享应用语言信号，仅在当前运行内覆盖系统语言；不新增设置项、不写账号或磁盘语言配置。既有群卡表单和其余应用状态不重挂。静态导航字典和动态诊断词表分开，外部原诊断即使恰好等于导航或控件词也不改。
- 静态盘点的候选口径（原基线 Rust 文件字面量）：94 个文件、2,654 次含中文的非注释文本、1,699 个不同字面量。它们**不是** 1,699 个待改缺陷：包含原中英文对照、测试数据、原文错误、路由与日志键等。对照 TSV 中用于拼接的结尾空格记为 `\u0020`，可恢复为实际空格；不修改真实源文本。
- [共享 / 聊天 / 联系人 / 文件 / 设置等固定原文及英文对照](english-display-copy.tsv)，其中路径为源码位置、同一句可有多处；映射未直接在当前文件以字面量出现时注明。只对明确由应用生成的固定文案/已知错误分类使用，不能把任意用户内容作为翻译键。
- [动态诊断专用词表（436 条）](english-controlled-status.tsv)：与 666 静态界面词条独立，碰巧同名的未知原诊断（例如“设置”“文件”）绝不翻译，在已知失败外层提示中也保留原文。原上游分类与权限不改变。
- [共享业务状态、已知诊断包装和动态显示模板](english-dynamic-copy.tsv)，原姓名、原消息、数值和原诊断作为参数保留；不将它们作为全局翻译字典输入。
- [会议、更新、网络、媒体及平台原文对照](english-meeting-startup-copy.tsv)，包含重复使用、模板和隔离见证，不计为独立缺陷数。动态布局、权限未知及服务端/系统未知原文仍需运行验收。

## 逐面清点

| 正式可达界面 | 原中文问题示例 → 英文 | 文件 / 状态边界 |
|---|---|---|
| 五套共享导航 | 消息 / 会议 / 通讯录 / 文件 / 设置 → Messages / Meetings / Contacts / Files / Settings | `shell.rs`、`collaboration_message/mod.rs`、`collaboration_contacts/mod.rs`、`collaboration_files/mod.rs`、`ui/meeting/formal.rs`。显示和无障碍名随语言变化，原路由键与图标、权限不变。 |
| 启动、登录与切换工作区 | 尚未登录 → Not signed in；登录/更新错误、退出/需工作区确认 | `lib.rs`、`startup/**`、`identity_ui.rs`、`update_gate.rs`、`github_update_ui.rs`。工作区名仍为用户原文；真实签名/版本守卫和回调不变。 |
| 消息与私聊 | 输入消息，Shift + Enter 换行 → Type a message; Shift + Enter for a new line；正在读取/重试/未确认的状态 | `first_screen.rs`、`collaboration_message/**`、`identity_ui/enterprise_chat/message_screen.rs`。真实名称、消息、原本地时间仍原样，投递区分不变。 |
| 群聊新/旧方式 | 活跃连接、未知、未加入、拒绝、过期、重试、本机恢复、实验功能 | `group_screen.rs`、`parallel_screen.rs`、`parallel_screen/group_controls.rs`。在线不等于已加入或送达；旧方式仍使用真实已确认状态，不加补邀 RPC。 |
| 通讯录与成员资料、新建会话 | 选择工作区后重试 → Select a workspace and try again；成员待加入、无权限/未读错误 | `collaboration_contacts/**`、`collaboration_member_dialogs/**`、`directory_screen.rs`。成员姓名、职位、邮件不翻译，不造头像。 |
| 文件主屏、会话文件侧栏及正常传输 | 暂无文件 → No files yet；读取失败与空目录分开；确认时间；待发送/接收确认/保存/回执 | `collaboration_files/**`、`collaboration_panels/**`、`file_ui.rs`、`file_dialogs.rs`、`enterprise_file_tools.rs`。文件名/路径/校验值/时区与本机记录不改；不添加打开、下载或群文件能力。 |
| 历史、会话详情、偏好与发送输入菜单 | 查找聊天记录 → Find chat history；置顶、免打扰、搜索失败、问问吉吉不可用提示 | `collaboration_panels/**`、`collaboration_assistant_dialog/**`、`collaboration_input_menus/**`。用户原搜索文本不翻译，不改变查询与发送范围。 |
| 设置、关于、连接与诊断 | 设置 → Settings；版本信息；高级连接路径/手动邀请指纹；认证失败 | `collaboration_settings_dialogs/**`、`network_ui.rs`、`network_config.rs`、`verification_ui.rs`、`bridge.rs`。原指纹材料、路由/探针与真实错误原值保留。 |
| 账号、清除确认与本机恢复 | 清除当前账号全部本机记录 → Clear all local records for this account；确认/取消与钥匙串四类提示 | `identity_ui.rs`、`local_clear.rs`、`lang.rs`。清除守卫与账号范围不改；沿用 #1484 四个原中英文提示；核对系统钥匙串请求中的原应用名「吉吉」。 |
| 会议与会前检查 | 会议、设备、进入/等待/错误、Web 会议、真正启用的媒体状态 | `ui/meeting/**`、`meeting_actor.rs`、`call_ui.rs`。保留真实是否连接、是否确认，不伪造对方能否听见；非 Mac 客户包仍只打开网页版会议。 |
| 平台边界 | Android 实验原生媒体控制、macOS 更新服务固定状态英文 | `native-media-platform`、`native-updater-platform`。根据真实平台语言显示；原生/浏览器特性守卫不动。未接入客户包的实验面不是已验证的生产入口。 |

## 有意保留的中文 / 未验证

1. 用户所有数据（姓名、职位、群名、工作区名、文件名、消息、表格内容、路径等），即使恰好等于“文件”“设置”，完全保留原值。测试合成作者亦可使用中文姓名和消息。
2. 原固定内部路由、探针、协议、身份/权限错误分类、原始日志、可核对的诊断原文、开发夹具标记及历史设计参考不翻译。桥接错误事件仅在内存中保留明确来源：运行时原诊断或未分类下游字符串在英文失败提示中的原值不变，即使等于已知本地错误整句；有明确应用来源才译固定文案。已有来源不明的组合诊断只译固定前后壳、原详情逐字保留。未知服务端/操作系统原文保留进真实诊断，不推断新业务状态。钥匙串系统弹窗中的真实应用名核对保留「吉吉」。没有新增任何猜测式整段用户内容替换。
3. 正式 Linux X11 原图由独立门禁以真实设备语言（`LANG/LC_ALL=en_US.UTF-8` 或 `zh_CN.UTF-8`）和原适配器拍摄；合成队列用于只读和请求见证，未启动真实身份、工作区、群聊、音视频。旧中文 Headless 固定 locale，不改变断言、历史像素基线及超时时限。
4. 原生窗口正式 caption 为 `Jiji · Team collaboration`/原中文；Windows 技术定位只允许这两种精确 caption 加既有进程/线程窗口条件。首次启动 caption 设置前的瞬间及真实 Windows/macOS/Android 机器不由 Linux 截图证明。原生 Mac 会议与平台 OS 弹窗必须由后续实机核验。
5. 任何未执行/失败的 CI 测试和原图必须独立列出，不能以本地 Headless 或静态对照代替。未知外部错误、极少见动态状态、无实机平台、浏览器/系统本身控件不作“已完整实测”的声明。

## 验证入口

`.github/workflows/native-client-locale.yml` 使用与仓库原预览相同的锁定 Rust、GTK/NSH 真实渲染、独立 HOME 和 X11/Openbox 窗口。原始 PNG、尺寸、实际 host locale、控件位置、路由日志及 SHA-256 由 `scripts/native-client/capture-locale-preview.py` 记录，包含 1180×760、800×560、1440×900、390×844。手机宽度为 Linux 隔离窄窗，不是 Android 真机。既有手机宽度直聊从真实 thread 起步，先取原图、实际返回列表，再测五栏/按真实列表项重进；不读取隐藏控件。第一档使用官方 Linux 同一现成客户功能标记及 guard（desktop,customer-collaboration，web-only），第二档为显式实验 native 合成。计划302+24张原图。首轮真实GTK执行结果见下；本次原布局修正尚待再次自然运行。新增双语首次聊天说明由真实关闭按钮写入独立临时 profile，再以同一 profile 启动第二个进程，核对说明不再出现；窄窗核对解释和按钮真实布局，关闭存储失败由合成 marker 的真实 Headless 测试覆盖。新增旧群聊真实路由：只有明确不支持的示例从原消息入口经原连接设置显式启用旧模式，选已连接成员、原创建/加入和仍等待另一成员；临时失败示例刷新仍未确认，绝不自动启用旧方式。群控易错状态额外覆盖不支持、读取失败、关闭；群卡使用现有语言入口，证明原草稿/选人不丢、不会未经用户发出真实请求。


## 首轮官方原件及针对性修正（非最终验收）

- [双语首轮流水线 53242542601](https://github.com/MainListActivity/surreal_ck/actions/runs/53242542601)：正式 GTK 客户组合原 UI 17/17、语言模型 3/3、英语专项 17/17 实际通过；首轮 153 张 manifest 原图及另 1 张失败原图已保留，[官方 ZIP 18443946283](https://github.com/MainListActivity/surreal_ck/actions/runs/53242542601/artifacts/18443946283)，8,316,543 字节，SHA-256 `a9c7061fead9ed2221a6f13574b80ec76e8743db517874ae5e753bf3167ac121`。153 张的原 PNG/RGB SHA、尺寸均实核一致；151 张中文 host（含 4 张真实切英文）+ 2 张英文 host shell，故后续英文与实验原生会议未完成。失败原图 SHA-256 `f94c57e854fe89c55de669fb42629d92521854a8806032e486dc899506fc6d99`。
- 英文消息默认窗原按钮框 (7,74,58,48)，英文标签框 (10,98,52,28)，`Messages` 被断成两行，末端出金色真实按钮 4px；英文 shell 原标签 53×28 也断词。日志的“消息”是稳定探针键，实际英文 host `en-US:english=true`。原英文禁用跨会话搜索提示在 39px 灰框内排成三行，溢出框。只增加五套普通英文导航按钮宽度到 68px（原中文 58px、极小竖栏 40px 及原高/栏宽/路由不变），固定禁用提示改短为 `Cross-chat search unavailable`，原会话内历史搜索与其它权限不改。保原包含和物理点击断言，新增英文标签单行及禁用搜索文字原灰框完整包含检查。尚待官原图验证；并非宣称已通过。
- [旧正式预览首轮 53242542495](https://github.com/MainListActivity/surreal_ck/actions/runs/53242542495)：14 项通过（包含原首次说明及其会议导航、原历史参考），3 项未通过。会话文件 example 原中文断言遇到默认英文 `Conversation files`，只固定原测试 locale 为中文，原禁止不可用打开/下载/预览按钮断言不改。文件索引在依赖安装两次 240 秒后退出 124，尚未构建或测试。原 Build 5 账号/时间旧参考 overlay 带入候选的 `_witness` 及两处 `lang::install_fixture`，编译失败；仅测量工具恢复原旧参数 `label`、去除候选独有 locale 初始化。原 3505ce9e、11 个原 blob、原账户 body SHA-256 `438a881d2a4235f2ec1228cfa188619672a70f56165d010cc0e6bea94fe98be3` 与原 panel `3db59f87ad7279487adb88f36a34f4d2f027a09780d5f559cf0261c0e43ff299`、原像素参考及断言不改。两项兼容修正、安装超时都由后续新提交自然复验，不手动重跑该首轮。

# 通讯录主屏展示契约

独立原生 NSH 展示组件，当前只由 Linux debug+desktop 的 Cargo example 挂载。正式 native-client/lib、ui/mod、identity_ui、file_ui/打包均不改，待 #1387 合并之后正式接线。网页目录是设计参照，不是数据接口。九个成员及头像、职务、未读 6 和头像在线标记仅来自隔离设计合成数据，窗口顶部常驻 22px “设计预览 · 合成数据 · 未连接真实通讯录”。示例内存搜索、点击资料只显示未接入信息、其它入口不连接业务。绝不进入真实目录/缓存、消息、群聊、未读、通知或存储。

- 真实 `native_identity::members::load_members` 当前由宿主授权工作区上下文读取，返回 `Member{id,display_name,email,is_admin,pending}`；现有数据含真实不透明成员ID/显示名，不含设计的职位、头像、在线、未读。接线时只传该宿主已批准的最小展示字段，不能从显示名猜ID、从管理员/邮箱推断职位、从登录推断在线、从缺失未读推断0。无职务明确“职务未提供”；图片缺失才显示名称首字，真实头像只允许宿主解析已授权不透明引用。不增加成员字段的访问权限或写入口。
- `Scope` 同时携带 account_id（真实 opaque member id 或独立 Example id）、workspace_id、generation、Provenance；ScreenData 保证当前账号、清册成员ID类型合法且唯一。Presentation 绑定挂载 scope，所有 `ScopedIntent` 附同一 scope；宿主读取、显示、处理意图前仍必须核对现行登录和工作区/代次，换号/换工作区卸载旧实例，清除旧数据及回调。不能用合成模板作为真实读取失败/空数据回退。
- `ReadPhase` 区分等待、读取成功（包括真实空）、失败、断线、不可用；`has_snapshot` 仅在同一scope成功读取后才能置真。失败无旧快照明确报读取失败，不显示“暂无成员”；已有快照标注“可能不是最新”，显式重试只重新读取，不重放写操作。搜索本轮只筛选当前可见名单，保留大小写无关的成员名字搜索和“没有匹配的成员”，不跨工作区查询。
- 点击成员通过稳定 `MemberId` 发 `OpenProfile` 意图，宿主核对目标仍在授权范围；成员资料弹窗/私聊/邀请是后续独立界面和真实能力，不由此模块实现。导航/设置同样只发本地意图，样例不调用身份、协议、文件、会议、媒体、AI、写入、解密或网络。组件非授权判断；不改现有身份/角色/权限/底层。
- 真实接线需核对相同显示名不同ID、空与错误、换号和跨工作区不串号、成员点击精准、网络恢复读取。例程只证明内存样例选择和状态契约。

开发预览：`cargo run --locked --manifest-path native-client/Cargo.toml --features desktop --example collaboration_contacts_preview -- --size 1440x900`，或 1024x768、360x800。参数是设计内容区，实窗高另加22px；预览调试入口不进入正式 bin/lib，标识不挤压设计内容。实际PNG保留全窗，manifest 记录 contentRect(0,22,W,H)，不缩放、不裁剪。基准 W03-contacts 固定三尺寸；没有单独正式错误、断线参考图时只在契约中测试状态区分，不伪造设计图。

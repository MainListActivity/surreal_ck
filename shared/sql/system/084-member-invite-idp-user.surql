-- 可复制邀请链接：索引行保留 IdP 用户 id（subject 仍在激活绑定后才写）。
-- 撤销未激活成员时据此调用 IdP cancel-provision，使一次性邀请链接失效。
DEFINE FIELD IF NOT EXISTS idp_user_id ON TABLE user_workspace_index TYPE option<string>;

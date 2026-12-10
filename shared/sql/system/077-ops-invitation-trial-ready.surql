-- 试用就绪开通：ops_invitation 行标记 trial_ready（无工作区/权益/额度，仅 IdP 用户+激活链接）。
DEFINE FIELD IF NOT EXISTS trial_ready ON ops_invitation TYPE option<bool>;

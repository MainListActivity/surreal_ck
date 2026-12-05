-- 当前维护预约绑定到原交付订单。SSH 私钥和详细报告只存交付服务私有目录。
DEFINE FIELD IF NOT EXISTS upgrade ON delivery_order TYPE option<object> FLEXIBLE;
DEFINE FIELD IF NOT EXISTS upgrade_starts_at ON delivery_order TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS upgrade_ends_at ON delivery_order TYPE option<datetime>;
DEFINE FIELD IF NOT EXISTS upgrade_lease_id ON delivery_order TYPE option<string>;
DEFINE FIELD IF NOT EXISTS upgrade_lease_until ON delivery_order TYPE option<datetime>;

-- 英文显示名由运营维护，独立于权益快照和商业规则。
DEFINE FIELD IF NOT EXISTS display_name_en ON TABLE product_plan TYPE option<string>;
DEFINE FIELD IF NOT EXISTS display_name_en ON TABLE content_collection TYPE option<string>;

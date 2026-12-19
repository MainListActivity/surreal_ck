-- 手工 purge 认领与精确物理库清单。仅最后确认库、索引消失才提交清理回执。
DEFINE FIELD IF NOT EXISTS purge_manifest ON TABLE test_subject TYPE option<array<object>>;
DEFINE FIELD IF NOT EXISTS purge_manifest.*.ref ON TABLE test_subject TYPE string;
DEFINE FIELD IF NOT EXISTS purge_manifest.*.database ON TABLE test_subject TYPE string;
DEFINE FIELD IF NOT EXISTS purge_attempt ON TABLE test_subject TYPE option<string>;
DEFINE FIELD IF NOT EXISTS purge_attempt_until ON TABLE test_subject TYPE option<datetime>;

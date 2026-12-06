export const templateCheckRulesZh = {
  title: "· 数据检查规则",
  versionHint: "每次修改版本号；旧运行与旧问题会继续保留。",
  close: "关闭",
  types: "支持的规则类型",
  duplicate: "重复候选",
  duplicateHint: "duplicate · 指定 1–8 个字段和 2–100 的候选组阈值，不自动合并或删除。",
  reference: "引用存在性",
  referenceHint: "reference_exists · 目标表不可读时标记“无法核验”，不会误报缺失。",
  consistency: "字段一致性",
  consistencyHint: "consistency · 比较同一记录的两个模板字段。",
  json: "规则声明（JSON）",
  rulesHint: "只接受上列三种结构化类型；数据表、字段、阈值与说明均须来自当前模板声明，不执行脚本或查询。",
  cancel: "取消",
  saving: "保存中…",
  save: "保存规则",
  invalidJson: "规则声明不是有效的 JSON",
  saveFailed: "规则保存失败，请核对规则后重试",
};

export type TemplateCheckRulesMessages = typeof templateCheckRulesZh;

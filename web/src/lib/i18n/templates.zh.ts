export const templatesZh = {
  createFailed: "模板创建失败，请稍后重试",
  createDetail: "模板创建失败：",
  title: "从模板创建",
  intro: "选择一个业务模板，快速生成带预设结构的工作簿。模板由工作区维护，可由管理员增删。",
  home: "返回首页",
  initialData: "初始数据",
  includeSample: "包含样例数据",
  sampleHelp: "推荐用于演示，可立即查看完整台账效果",
  emptyWorkbook: "创建空台账",
  emptyHelp: "只创建数据表和字段结构",
  loading: "加载模板中…",
  loadFailed: "加载模板失败，请稍后重试",
  empty: "当前工作区还没有模板。管理员可在数据库中新增 workbook_template 数据行。",
  creating: "创建中…",
  useTemplate: "使用此模板",
  adminRequired: "需要管理员权限",
  configureRules: "配置数据检查规则",
};

export type TemplatesMessages = typeof templatesZh;

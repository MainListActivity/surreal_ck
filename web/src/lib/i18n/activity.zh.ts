export const activityRelativeZh = {
  now: "刚刚",
  yesterday: "昨天",
  minutes: (count: number) => `${count}分钟前`,
  hours: (count: number) => `${count}小时前`,
  days: (count: number) => `${count}天前`,
};

export const activityFallbackZh = "进行了一次操作";
/** verb → 动作模板。`{name}` 占位由 target_name 填充，`{n}` 由聚合 count 填充。 */
export const activityTemplatesZh: Record<string, { withName: string; bare: string }> = {
  "workbook.create": { withName: "新建了工作簿「{name}」", bare: "新建了一个工作簿" },
  "workbook.rename": { withName: "重命名了工作簿「{name}」", bare: "重命名了一个工作簿" },
  "workbook.delete": { withName: "删除了工作簿「{name}」", bare: "删除了一个工作簿" },
  "workbook.trash": { withName: "将工作簿「{name}」移入了回收站", bare: "将一个工作簿移入了回收站" },
  "workbook.restore": { withName: "恢复了工作簿「{name}」", bare: "恢复了一个工作簿" },
  "workbook.delete_permanent": { withName: "永久删除了工作簿「{name}」", bare: "永久删除了一个工作簿" },
  "sheet.create": { withName: "新建了数据表「{name}」", bare: "新建了一张数据表" },
  "sheet.delete": { withName: "删除了数据表「{name}」", bare: "删除了一张数据表" },
  "dashboard.create": { withName: "新建了仪表盘「{name}」", bare: "新建了一个仪表盘" },
  "dashboard.delete": { withName: "删除了仪表盘「{name}」", bare: "删除了一个仪表盘" },
  "field.define": { withName: "调整了字段「{name}」", bare: "调整了字段定义" },
  "field.remove": { withName: "删除了字段「{name}」", bare: "删除了一个字段" },
  "record.write": { withName: "在「{name}」写入了 {n} 条记录", bare: "写入了 {n} 条记录" },
  "record.create": { withName: "在「{name}」添加了 {n} 条记录", bare: "添加了 {n} 条记录" },
  "record.update": { withName: "在「{name}」修改了 {n} 条记录", bare: "修改了 {n} 条记录" },
  "record.delete": { withName: "在「{name}」删除了 {n} 条记录", bare: "删除了 {n} 条记录" },
  "ai.write": { withName: "AI 写入了数据", bare: "AI 写入了数据" },
  "resource.save": { withName: "保存了资源「{name}」", bare: "保存了一份资源" },
};

import banner from "./assets/banner.webp";
import pdf from "./assets/design.pdf?url";

export const images = import.meta.glob<string>("./assets/*.webp", {
  eager: true,
  import: "default",
});
export const people = [
  "林小满",
  "陈宇",
  "许知夏",
  "陆远",
  "苏晴",
  "周子航",
  "方圆",
  "沈言",
  "顾念",
];
export const jobs = [
  "视觉设计师",
  "产品经理",
  "交互设计师",
  "设计负责人",
  "品牌设计师",
  "前端工程师",
  "用户研究员",
  "研发工程师",
  "运营经理",
];
export type Attachment = {
  url: string;
  name: string;
  size: string;
  image?: boolean;
};
export type Message = {
  by: number;
  text: string;
  time: string;
  file?: Attachment;
  likes?: number;
  liked?: boolean;
};
export type Chat = {
  name: string;
  id: string;
  members: number[];
  messages: Message[];
  pin: boolean;
  muted: boolean;
  unread: number;
  notice?: string;
};
export const cover = {
  name: "吉吉协作主视觉.webp",
  url: banner,
  image: true,
  size: "940 × 529",
};
export const design = {
  name: "吉吉协作 · 视觉设计方案.pdf",
  url: pdf,
  size: "196 KB",
};
export function chat(
  id: number | string,
  text: string,
  time: string,
  unread = 0,
  pin = false,
  muted = false,
): Chat {
  const group = typeof id === "string";
  const members = group ? [0, 1, 2, 3, 4, 5, 6, 7] : [id, 3];
  return {
    name: group ? id : people[id],
    id: group
      ? `group${["产品设计组", "吉吉全员群", "研发协作群", "增长项目组"].indexOf(id)}`
      : `person${id}`,
    members,
    messages: text ? [{ by: members[0], time, text }] : [],
    pin,
    muted,
    unread,
  };
}
export function exampleChats(): Chat[] {
  const team = chat("产品设计组", "", "", 0, true);
  team.notice = "本周五 15:00 进行新版设计评审，请大家提前准备好设计稿。";
  team.messages = [
    {
      by: 0,
      time: "10:24",
      text: "新版的品牌主视觉出炉啦，大家看看感觉怎么样？",
      file: cover,
      likes: 3,
    },
    { by: 3, time: "10:26", text: "好喜欢这只小黑猫！黄色也很有活力。" },
    {
      by: 1,
      time: "10:28",
      text: "整体感觉很棒，我把完整的设计方案也发到群里了。",
      file: design,
    },
  ];
  return [
    team,
    chat("吉吉全员群", "下午三点全员会，记得准时参加", "10:20", 3, true),
    chat(0, "好的，等我整理好发你～", "10:12", 2),
    chat(1, "需求文档我更新好了", "09:56"),
    chat("研发协作群", "新版本已经部署到测试环境", "09:41", 0, false, true),
    chat(2, "这个配色我也很喜欢", "09:25", 1),
    chat("增长项目组", "本周的数据报告已同步", "昨天", 0, false, true),
    chat(5, "明天一起过一下细节吧", "昨天"),
    chat(4, "收到，谢谢！", "周一"),
    chat(6, "调研的时间定下来了", "周一"),
  ];
}

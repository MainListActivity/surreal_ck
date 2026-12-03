Status: ready-for-agent

# 04 · 定价页与 Paddle 结账入口

依赖：02、03；老板事项 A1（Paddle 开户）、A8（定价审批）

**目标**：按区域币种展示价格，接入 Paddle Checkout（Overlay），结账时记录账单国家与条款版本。

## 范围

1. 定价页：托管版（订阅）、一键交付版（订阅 / 中国客户年度一次性付款，见 D3）。
2. Paddle Checkout 前端接入；结账前展示当前条款版本并要求勾选同意。
3. 与一键交付 03 的 webhook 和订单对接。

## 说明

- 定价已定，见 [PRICING.md](../../pricing/PRICING.md)。
- 先接 Paddle sandbox 开发；正式环境等 Paddle 域名审核通过（审核依赖 02、03 上线）。
- 商品目录用脚本通过 Paddle API 同步（PRICING.md §4），不在控制台手工建。

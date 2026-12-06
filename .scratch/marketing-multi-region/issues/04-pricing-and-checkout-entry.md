Status: needs-info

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

## Comments

- #415 已接价格页的区域套餐和 Sandbox Overlay、条款同意及版本写入。#416 同步商品目录，#427 在 `server/src/billing/paddle-billing-country.ts` 补账单国家回填，#428 接私有云交付订单。沙箱支付与退款已有回执。
- 待老板完成 Paddle 正式账户及域名审批，并决定正式结账和托管自动开通的启用时点。现有价格按 D18，税类按 D25。正式目录若要变更价格或已采用的税类口径，由老板确认定稿。#460 提供默认关闭的正式开关，正式前置条件见 [Paddle 正式收款切换清单](../../pricing/PADDLE-LIVE-CUTOVER.md)。

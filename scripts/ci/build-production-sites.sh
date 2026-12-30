#!/usr/bin/env bash
# 生产站点构建链——Deploy production 与 Quality gate 共用的唯一实现。
#
# 背景：2026-12-09 08:51-09:25 连续三次生产前端发布失败，根因是 #634 给营销
# 构建引入 chromium 依赖后，质量门装了 chromium 而部署环境没装——两侧构建链
# 各自书写、环境漂移。本脚本把构建链（含浏览器依赖安装与 ops 产物合并）收敛
# 到一处：任何一侧要改构建，只能改这里，杜绝再漂移。
#
# 环境变量契约（两侧都必须提供，值可以不同）：
#   SCK_RELEASE_SHA / SCK_DEPLOYMENT_ID   版本指纹与部署标识
#   PUBLIC_APP_URL                        营销站登录按钮目标
#   VITE_TURNSTILE_SITEKEY / PUBLIC_TURNSTILE_SITEKEY
#   PUBLIC_PADDLE_ENVIRONMENT / PUBLIC_PADDLE_LIVE_AUTO_PROVISION
#   PUBLIC_PADDLE_CLIENT_TOKEN / PUBLIC_PADDLE_PRICE_MAP
# 质量门用非机密占位值（只验证构建可过）；部署用生产真值。
set -euo pipefail

# 阻断 Cloudflare 官方 Turnstile 测试密钥进入任何生产构建产物（仅打印变量名，不回显值）。
for key_name in VITE_TURNSTILE_SITEKEY PUBLIC_TURNSTILE_SITEKEY; do
  key_val="${!key_name:-}"
  key_upper="$(printf '%s' "$key_val" | tr '[:lower:]' '[:upper:]')"
  if [[ -n "$key_upper" ]] && [[ "$key_upper" =~ ^[123]X0{18,}(AA|AB|BB|FF)$ ]]; then
    echo "::error::$key_name must not use a Cloudflare Turnstile test key in production builds" >&2
    exit 1
  fi
done

# marketing 后处理（subset-pages-postbuild.mjs）用 Playwright 渲染 zh 页面做
# 字体归属——构建链的一部分，浏览器依赖必须在链内安装，不允许由调用方另写一步
# （今天的事故正是「一处装一处不装」）。
cd web
# sudo 启动的 apt 可能在外层 timeout 退出后继续持锁。系统事务只执行一次，
# 受作业总时限约束；仅浏览器文件下载使用网络超时与重试。
pnpm exec playwright install-deps chromium
../scripts/ci/retry-network-install.sh chromium-full 2 120 -- pnpm exec playwright install chromium
cd ..

pnpm --filter @surreal-ck/web build
pnpm build:marketing
# ops 控制台同域子路径发布：产物挂到应用 Pages 项目的 /ops/ 目录。
# VITE_OPS_BASE 是构建期变量——质量门曾经缺它，与部署产物不同形。
VITE_OPS_BASE=/ops/ pnpm build:ops
mkdir -p web/dist
rm -rf web/dist/ops
cp -r ops/dist web/dist/ops

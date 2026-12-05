# 自带服务器的 SSH 交付准备

本包提供自带服务器通道的订单密钥、主机预检和授权清理。SSH 只连接订单登记的地址和主机公钥，只使用订单对应的 Ed25519 身份。私钥由独立 OpenSSH agent 在内存中保管一小时，订单目录只保存 SSH 端点、主机公钥、公钥和吊销状态。[OpenSSH 客户端手册](https://man.openbsd.org/ssh_config) · [SSH Agent 协议](https://www.rfc-editor.org/rfc/rfc9987.html)

## 运营操作

1. 从客户取得主机地址、SSH 用户、端口和经独立渠道核验的主机公钥，写入 `known_hosts`。非 22 端口用 `[主机]:端口` 格式。
2. 启动订单专用的 agent shell，然后准备本单公钥。

   ```sh
   ssh-agent bash
   pnpm --filter deployer deliver --order ORD-001 --host app.example.com --user ubuntu --known-hosts ./verified-known-hosts --prepare-key
   ```

   将示例的订单号、主机、用户名和文件路径替换为本单的实际值。SSH 使用非默认端口时，在准备密钥的命令中加 `--port`。

3. 请客户把公钥加入该用户的 `~/.ssh/authorized_keys`，并用防火墙将 SSH 来源限制到交付出口。客户自有运维公钥继续使用。执行预检。

   ```sh
   pnpm --silent --filter deployer deliver --order ORD-001 --host app.example.com --preflight --format json
   ```

   预检检查 Ubuntu 22.04 / 24.04 或 Debian 12、amd64 / arm64、Linux ≥ 5.15、至少 4 vCPU、7 GiB 可见内存、根分区 80 GiB 可用空间、时间同步及非交互 sudo。SSH 超时或断开可自动重连，命令审计仅记录步骤、尝试次数、结果和耗时。默认输出中文，也可用 `--format json` 获取机器可读报告和审计。

4. 交接结束后吊销本单授权，再退出 agent shell。此操作只从目标用户的默认 `authorized_keys` 删除本单公钥，随后移除本地 agent 身份。客户侧仍需删除交付出口的 22 端口白名单。吊销时如果 SSH 断开且未收到确认，由客户用自己的通道核对该公钥状态。一小时内重跑可沿用同一订单身份，agent 退出或超时后由客户移除旧公钥，再建立新的交付会话。

   ```sh
   pnpm --filter deployer deliver --order ORD-001 --host app.example.com --revoke-key
   ```

`--state-dir` 可覆盖默认的 `~/.local/state/surreal-ck/deployer`，同一单使用同一个目录。订单 ID 使用字母、数字、下划线或连字符，从字母或数字开头，最多 64 字符。

## 自部署安装与身份交付

订单已付款并确认计划后，`--install --administrator-file` 自动开通该订单在 ma_hono 的租户、客户端和首个管理员。公开 OIDC 配置可在签名发布清单之前用 `--identity-metadata` 生成。已预建的订单用 `--identity` 读取原交接文件。安装成功后通过报告中的私有文件引用交接管理员激活链接。[自部署客户 IdP 开通与交付](../docs/runbooks/self-host-idp-provisioning.md)

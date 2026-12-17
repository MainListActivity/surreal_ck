# synth-monitor 主机组件

## sck-test-subject-expiry

合成巡检（GitHub Actions post-login-monitor）的 origin 侧窄化到期探针与受保护夹具续期器。
设计约束（dot 复核口径 2026-12-11）：

- 巡检进程与传输链路**永不接触数据库凭据**——本程序 root 安装运行，自行读
  `/etc/surrealdb/surrealdb.env`，凭据不出进程。
- 输出只有「唯一匹配/到期日/未知」——不回传 email、不回传行内容、错误只给类别词。
- 一切异常（缺记录、多记录、查询失败、超时、坏 env、坏日期）统一归 unknown；
  巡检侧按连续 unknown 计数告警（阈值 3）。
- `--renew <email>` 只允许续期 `/etc/surreal-ck/server.env` 的 `TEST_KIT_PROTECTED_EMAILS`
  中精确列出的测试邮箱；它把主体与名下测试 workspace 顺延 30 天，不读取或输出其他数据。

## 安装（origin 主机，一次性）

```bash
sudo install -o root -g root -m 750 sck-test-subject-expiry /usr/local/sbin/sck-test-subject-expiry
sudo install -o root -g root -m 440 sck-test-subject-expiry.sudoers /etc/sudoers.d/sck-test-subject-expiry
sudo visudo -c -f /etc/sudoers.d/sck-test-subject-expiry  # 必须 parsed OK
```

验证：`sudo -n /usr/local/sbin/sck-test-subject-expiry <email>` 输出单行 JSON，
退出码恒 0，失败语义全在 JSON 的 `status`/`reason` 里。

本版相对 2026-12-11 首次安装版本新增 `--renew` 参数。升级时在主机重装同一个文件即可，
sudoers 规则不变：

```bash
sudo install -o root -g root -m 750 sck-test-subject-expiry /usr/local/sbin/sck-test-subject-expiry
sudo sha256sum /usr/local/sbin/sck-test-subject-expiry
```

2026-12-11 已在生产 origin 安装并四类用例实测（唯一匹配/无记录/注入拒绝/缺参）。

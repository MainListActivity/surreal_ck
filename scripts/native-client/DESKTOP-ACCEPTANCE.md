# 桌面双端验收

每轮用两台一次性图形测试机。A 运行待验的平台包，B 可用同版 Linux 包。先启动 B，看到“收到的邀请”后再启动 A。每轮重置系统用户目录与浏览器会话，重新生成只含数字 2 到 9 的八位随机轮次号。三平台各做一次 A。只在专用测试桌面上运行，禁止使用个人浏览器、真实账号或外部 PR 的 runner。

## 环境

- Python 3.12、PyAutoGUI、Pillow、Playwright Python、Tesseract 5 及 chi_sim 和 eng 语言包。Linux 用 X11，安装中文字体、GTK 4.14 和 GStreamer。macOS 需要测试机已有辅助功能与屏幕录制权限。Windows 需要已登录的桌面会话。英文键盘，桌面至少 1280×900，无其他窗口或通知。
- 使用隔离的测试 Chromium，系统打开链接必须交给本轮浏览器。专用配置目录由 JIJI_TEST_PROFILE 指定，测试机预先以 --remote-debugging-address=127.0.0.1 --remote-debugging-port=0 启动该配置，仅保留一个 about:blank 标签，在客户端后方。该目录应含 DevToolsActivePort。若默认浏览器另开其他实例，验收会在登录前停止。禁止连接日常浏览器。
- 用 Test Kit 开通 qa-jiji-real-轮次-a 和 -b 两个合成账号，邮箱域 qa.maplayer.top。工作区名分别为“吉吉客户端合成测试 a”和“吉吉客户端合成测试 b”，成员名“合成验证 a”和“合成验证 b”。把 B 作为普通成员加入 A 工作区。每端 JIJI_FIXTURE_FILE 只指向本端受限的临时 JSON 文件，字段 email 和 pass。禁止写入仓库、命令行、构建日志或证据。测试机需允许实际信令、P2P 及回环回调。
- JIJI_ISOLATED_RUNNER=1 仅在上述条件已满足时设置。每端使用同一组经过独立核对的轮次号与各自安装包摘要，不从待测目录自行信任摘要。

## 运行和复核

```sh
python3 scripts/native-client/desktop-acceptance.py --source "$PACKAGES" --role "$ROLE" --nonce "$ROUND" --sha256 "$DIGEST" --evidence "$NEW_DIR"
python3 scripts/native-client/desktop-pair.py "$ROUND" "$A_DIR" "$A_SHA" "$B_DIR" "$B_SHA"
```

证据目录必须不存在。配对检查仅核对本次角色、摘要、阶段、截图是否齐全与重复。人工逐张核对工作区、消息气泡方向和内容、通讯录、会议、文件、设置、消息、退出和重开。保留两端 result.json 与截图至受控交接目录。缺少回调、对端标记、退出证据、截图、OCR 定位不唯一或测试机未授权均不得判为通过。页面截图不能证明音视频连通和文件传输成功。完成后销毁测试机和临时凭证，按 Test Kit 归属清理账号。

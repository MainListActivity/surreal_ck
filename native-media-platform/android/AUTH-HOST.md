# Android 登录与签名

只允许 `https://l.maplayer.top/native/android/callback`。Android 12 及以上必须由系统验证域名，并允许应用处理链接。手动选择、状态未知、旧系统、关闭链接处理均停止原生登录，提示使用网页版。打开浏览器和接收回调时分别复核。网页回调页不兑换授权码。

## 固定签名与关联文件

1. 使用独立长期保管的 PKCS#12 密钥库，单个 PrivateKeyEntry，建议 RSA 3072。密钥库和私钥使用相同密码。GitHub Secrets 的 ANDROID_KEYSTORE_BASE64 填文件的单行 Base64，NSH_KEYSTORE_PASSWORD 填密码。GitHub Variable ANDROID_KEY_ALIAS 填实际别名，推荐 jiji-release。仅在受信任发布流程使用，禁止在 PR、调试日志、命令参数、制品中放密钥或密码。
2. 使用 `keytool -list -v -storetype PKCS12 -keystore jiji.p12 -alias jiji-release`，交互输入密码。取签名证书的 SHA-256 指纹。运行 `python3 scripts/native-client/app-links.py --write-fingerprint "$CERT_SHA256"`，提交生成的 web/public/.well-known/assetlinks.json。只允许 top.maplayer.collaboration 的固定证书，未提供时保持空数组，不写测试证书。
3. 发布后验证 https://l.maplayer.top/.well-known/assetlinks.json 以 HTTP 200 直接返回 JSON。运行 `python3 scripts/native-client/app-links.py --verify-apk "$APK" --live`，apksigner 放在 PATH。正式打包已自动比对仓库文件。测试签名包不得作为域名验证证据。
4. 在专用新模拟器中安装相同 APK，设置 ANDROID_SERIAL 为模拟器序列号，运行 `bash scripts/native-client/verify-app-link.sh`。它不手工授予域名，不指定回调组件。再关闭“打开支持的链接”，确认点击登录只显示网页版提示。保留两种状态的截图。通过后再请总协调登记精确 HTTPS 回调，随后用合成账号验证真实登录。

## 回调边界

- 独立非导出 AuthInitProvider 初始化 JVM/Context；导出 AuthCallbackActivity 仅接收 ACTION_VIEW/BROWSABLE 外部数据，不打开业务界面。
- 清单限定 autoVerify、HTTPS、域名和完整路径。Java 与 JNI 核对原始地址，拒绝片段和超长请求。
- AndroidReceiver 在浏览器打开前绑定唯一内存路由。仅允许打开该 LoginAttempt 自身的 authorization URL，Java 只允许 HTTPS。
- bounded 4 项回调候选由权威 LoginAttempt 验证完整 redirect/state/issuer/重复参数/时限。错误候选不消耗 attempt；有效成功或拒绝回调只返回一次，由 finish_async 再次校验并消费 attempt。
- Drop/取消关闭本代路由，旧代 Drop 不影响新代。进程重建无 pending attempt，导入回调即拒绝。没有持久化 URL/state/code，也不记录它们。
- 自定义 scheme 可能被其他应用抢占，不是 verified App Link。PKCE/state 必须保留；远端注册必须由获准流程另行完成。
- 纯路由/URI测试只证明本地状态与解析边界；没有真实浏览器返回/Android Activity生命周期验收。不继承任何旧 APK 设备结果。

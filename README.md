# DeepSeek Harness 邮件会话桥接插件

通过 IMAP 收信、SMTP 回信，把邮箱绑定到 DeepSeek Harness（DSH）中**已有的工作区会话**。在手机邮件客户端发送任务、补充要求并接收助手文本回复，延续原会话上下文，不自动新建 Agent 会话。

![邮箱配置界面](ScreenShot_2026-12-14_193741_979.png)

## 安装与开发

包名 `@k-superstar/dsh-email`，当前 package.json 版本 1.0.1。需要支持 Cordis bundle、agents 服务及 Web 设置扩展的 DSH 宿主；具体宿主兼容版本仍需联调确认。

从源码获取并检查：

```bash
git clone https://github.com/KK-SUPERstar/dsh-email-Bot.git
cd dsh-email-Bot
pnpm install --frozen-lockfile
node --test test/regression.test.js
npm pack
```

npm pack 生成本地包，不等同于安装进 DSH。通过当前宿主支持的插件安装渠道加载本仓 bundle（cordis.patch.yml，插件 id im-email）。若使用自定义插件索引，可参考 [DSH 插件索引文档](https://github.com/KK-SUPERstar/deepseek-harness/blob/master/docs/user/guide/plugin-market.zh.md)，核对 Git 来源和提交后安装。未确认 npm 公共发布状态，不假定包可直接从公共 registry 安装。

## 配置与使用

1. 在 DSH 中启用插件，进入 Settings → Email。
2. 填写 IMAP/SMTP 服务器、端口、账号和邮箱服务商授权码；建议使用 TLS。
3. 测试连接，成功后点击「保存并启动」。
4. 在 DSH 创建或选择已有工作区与会话，再在 Email 设置中绑定发件邮箱。
5. 从绑定邮箱发信，保持宿主运行；助手文本回复将通过 SMTP 返回。

| 配置项 | 默认值 / 说明 |
|---|---|
| IMAP | 993，TLS 开启 |
| SMTP | 465，TLS 开启 |
| 轮询间隔 | 30000 ms，实际最小 5000 ms |
| allowedSenders | 默认空（不限制），建议明确填写可信发件人 |
| replySubjectPrefix | Re: |
| 授权码 | 使用邮箱服务商的应用密码/授权码；留空保存会保留旧值 |

## 安全及可靠性

- 配置和状态存储在 ~/.dsh-email/config.json、state.json。配置文件含邮箱凭据，不是加密保险库；限制本机访问，不上传备份或日志中的秘密。
- 邮件地址白名单不等于强身份认证。使用可信邮箱、独立低权限会话和宿主的工具权限控制，不将邮件直接授权为高危工具执行。
- 失败重试及状态持久化见 lib/bridge.js、lib/store.js；不能把 SMTP 成功不确定场景宣称为端到端 exactly-once。
- 已归档、未绑定会话需显式重新选择；不自动创建新会话。

## 排障

| 问题 | 检查项 |
|---|---|
| 收信失败 | IMAP 开关、授权码、TLS、网络和轮询状态 |
| 发信失败 | SMTP 授权、端口、TLS 与待发送状态 |
| 工作区列表为空 | 先在宿主添加工作区，确认存在未归档会话 |
| 绑定失败 | 刷新工作区并重新选择已有会话，核对邮箱地址 |
| 设置页加载异常 | 核对宿主插件接口兼容性、宿主日志与网络请求 |

## 源码

index.js：宿主插件、配置和 API；client.js：设置 UI；lib/bridge.js：邮件投递与回复；lib/store.js：配置和状态持久化；test/regression.test.js：回归测试。

本次文档修订未重新运行真实邮件收发与宿主兼容测试。

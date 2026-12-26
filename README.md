# dsh-email — 用邮件当 DeepSeek Harness 的会话传输层

把 DeepSeek Harness（DSH）里**已有的工作区会话**接到一个邮箱上：你用邮件发指令，Agent 执行过程中的每个阶段都会以回信形式发回来，你回信继续接着原来的上下文干活。

它不是"任务提交 → 等半天 → 一封结果邮件"，而是**基于邮件的异步会话通道**——一个 turn 里可以收到多封片段，邮件客户端里看到的就是这条会话在推进。

![邮箱配置界面](ScreenShot_2026-12-14_193741_979.png)

---

## 1. 设计要点：边界是会话事件，不是文本长度

邮件切片的边界必须由**宿主真实发生的会话事件**决定。按文本长度切会把"一句话说到一半"当成一个阶段，语义就失真了。

| 触发事件 | 邮件类型 | 含义 |
|---|---|---|
| `assistant/message` | `PROGRESS` | 一条完整的助手输出，turn 仍在执行 |
| `approval/request` | `ACTION_REQUIRED` | 出现人工批准关口，等你确认 |
| `turn/end` + `reason.kind === "answer"` | `COMPLETED` | 本轮执行正常结束 |
| `turn/end` + `error` / `aborted` / `interrupted` | `FAILED` | 本轮失败或中断，正文带原因 |

补充规则：

- **整条助手消息一封信，不是流式增量。** DSH 的会话事件里没有 `assistant/delta` 类增量事件，`assistant/message` 本身就是一条完整消息（带 `turn`、`step`、`message.content`，被中断时带 `interrupted: true`）。所以"一段一段发"的粒度是**一条完整助手消息**。
- 一个 turn 里有多条助手消息 → 多条 `PROGRESS`，序号递增。
- **纯工具轮不发信**：整轮没有任何可读文本（只调工具、无输出）不会产生空邮件噪音。
- `reason.kind === "forked"` 不发结束信——后续由分叉出的会话继续，避免同一件事发两遍。
- 同一个 `event.seq` 重复投递只发一封（进程内去重）。

## 2. 关联与线程：抗延迟、抗乱序

邮件天生会延迟、会乱序，也会出现"用户回复的是一小时前的旧片段"。每封片段都带：

**关联头**

| 头 | 内容 |
|---|---|
| `X-DSH-Kind` | `PROGRESS` / `ACTION_REQUIRED` / `COMPLETED` / `FAILED` |
| `X-DSH-Session-Id` | DSH 会话 id |
| `X-DSH-Turn-Id` | `<sessionId>:<turn>` |
| `X-DSH-Sequence` | 该 turn 内的片段序号，从 1 开始 |

主题形如 `Re: [PROGRESS] 任务A`，类型一眼可见。

**线程头**

- `Message-ID`：由 outbox 片段 id 稳定派生（`<id@dsh-email.local>`）。SMTP 失败重投时 id 不变，收件方不会当成两封新邮件。
- `In-Reply-To`：同一 turn 内挂上一封片段；新 turn 的第一封挂最新入站邮件。
- `References`：保留根 `Message-ID` 的完整链（上限 20 条）。

**迟到回复防护**：如果一封回信引用的片段属于**已经结束的旧 turn**，投递前会在正文前加一行说明（"这封邮件回复的是较早的会话片段 #3，属于第 s1:5 轮……"），让模型知道这是旧话，而不是把它误读成对当前进展的指令。

## 3. 一次交互长什么样

```
你 →  主题「重构桥接层」
      ↓  IMAP 轮询取到，作为 user turn 投递进绑定会话
      ←  Re: [PROGRESS] 重构桥接层          （第 1 段输出）
      ←  Re: [PROGRESS] 重构桥接层          （第 2 段输出）
      ←  Re: [ACTION_REQUIRED] 重构桥接层   （要你批准一次命令执行）
      ←  Re: [COMPLETED] 重构桥接层         （本轮正常结束）
你 →  Re: [COMPLETED] ...                  （回信继续 → 同一会话，上下文不丢）
```

## 4. 安装

包名 `@k-superstar/dsh-email`，仓库 <https://github.com/KK-SUPERstar/dsh-email-Bot>。需要支持 Cordis bundle、`agents` 服务与 Web 设置页扩展的 DSH 宿主。

从源码：

```bash
git clone https://github.com/KK-SUPERstar/dsh-email-Bot.git
cd dsh-email-Bot
pnpm install --frozen-lockfile
npm test          # 等价于 node --test test/regression.test.js
npm pack
```

安装进 DSH：通过宿主支持的插件安装渠道加载本仓库的 bundle（`cordis.patch.yml`，插件 id `im-email`）。自定义插件索引可参考 [DSH 插件索引文档](https://github.com/KK-SUPERstar/deepseek-harness/blob/master/docs/user/guide/plugin-market.zh.md)，核对 Git 来源与提交后再装。

## 5. 配置与使用

1. DSH 中启用插件，进入 **Settings → Email**。
2. 填 IMAP / SMTP 服务器、端口、账号与**邮箱授权码**（不是登录密码），建议保持 TLS。
3. 点「测试」确认收发链路，再「保存并启动」。
4. 在 DSH 里选定**已有**的工作区与会话，然后在 Email 设置里绑定发件邮箱。
5. 用绑定的邮箱发信，保持宿主在运行。

| 配置项 | 默认值 / 说明 |
|---|---|
| IMAP | `993`，TLS 开 |
| SMTP | `465`，TLS 开 |
| `pollIntervalMs` | `30000`，实际下限 `5000` |
| `allowedSenders` | 默认空（不限制）；**建议显式填写可信发件人** |
| `replySubjectPrefix` | `Re: ` |
| 授权码 | 留空保存会保留旧值，不会被空表单覆盖 |

## 6. 边界与安全（请按实际情况理解）

- **凭据是明文文件**：配置与状态在 `~/.dsh-email/config.json`、`state.json`，含邮箱凭据，不是加密保险库。限制本机访问，不要把这两个文件放进备份、日志或仓库。
- **白名单 ≠ 身份认证**：`allowedSenders` 只做发件人地址过滤。请使用可信邮箱，并把绑定会话的工具权限收紧。
- **`ACTION_REQUIRED` 目前只通知、不阻塞**：宿主 `approval/request` 是 waterfall hook，本插件注册后立即 `next()` 放行，行为与未安装时一致，只在旁边发一封提示信。真正的批准仍在桌面端完成；邮件里回的字会作为新指令进入同一会话。
- **不承诺 exactly-once**：outbox 会持久化并在下次轮询重投，片段 id 稳定，但没有端到端去重协议。SMTP 返回成功但连接中断这类不确定场景，不能宣称送达。
- **不会自动新建会话**：会话被归档、移出工作区或不可用时，必须重新绑定。

## 7. 排障

| 现象 | 先查 |
|---|---|
| 收不到信 | IMAP 开关、授权码、TLS、网络、设置页显示的 `lastError` |
| 发不出信 | SMTP 授权/端口/TLS；状态里的 `outboxPending` 是否在涨 |
| 工作区列表空 | 先在宿主添加工作区，且存在未归档会话 |
| 绑定失败 | 刷新工作区重选；该会话是否已被别的邮箱绑定 |
| 设置页异常 | 宿主插件接口兼容性、宿主日志与网络请求 |

## 8. 代码结构

| 文件 | 职责 |
|---|---|
| `index.js` | 宿主插件：bridge 生命周期、`/email/api/*` 设置接口（本机同源校验） |
| `client.js` | Settings → Email 设置页 UI |
| `lib/bridge.js` | 收信投递、事件到邮件的分类、邮件组装与线程、outbox 重投 |
| `lib/store.js` | 配置与状态持久化（原子写、并发串行） |
| `test/regression.test.js` | 回归测试（19 条） |

## 9. 变更记录

**1.1.0**

- 出站边界改为会话事件驱动，新增 `PROGRESS` / `ACTION_REQUIRED` / `COMPLETED` / `FAILED` 四类邮件语义。
- 每封片段新增 `X-DSH-*` 关联头，主题带类型标签。
- 新增 `In-Reply-To` / `References` 线程串联，`Message-ID` 稳定派生。
- 新增重复片段去重、纯工具轮静默、`forked` 静默、迟到回复标注。
- 设置接口 `status` 增加 `outboxPending`、`mailKinds`。
- 回归测试 14 → 19 条。

**1.0.1** — 首个发布版本：IMAP 收信、SMTP 回信、邮箱 ↔ 已有会话绑定。

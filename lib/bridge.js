/**
 * Email channel bridge: polls an IMAP mailbox for inbound mail, delivers
 * each message as a user turn to the sender's bound DSH session, and emails
 * session progress back through SMTP. Structural service access only (no
 * @deepseek-ai runtime imports), mirroring the dsh-wechat contract.
 *
 * Outbound mail is a session transport, not a notification blob, so the send
 * boundary is a session event — never a text-length cut:
 *
 *   assistant/message  → PROGRESS        （一段完整助手输出，turn 仍在执行）
 *   approval/request   → ACTION_REQUIRED （有人工批准关口）
 *   turn/end(answer)   → COMPLETED       （本轮结束）
 *   turn/end(error|…)  → FAILED          （执行失败/中断）
 *
 * Every fragment carries session_id / turn_id / sequence in X-DSH-* headers
 * and threads through Message-ID / In-Reply-To / References, so late replies
 * stay attached to the turn they actually answer.
 */
import { randomUUID, createHash } from 'node:crypto';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';

/** Fragment kinds carried in X-DSH-Kind and the subject tag. */
export const MAIL_KINDS = {
  PROGRESS: 'PROGRESS',
  ACTION_REQUIRED: 'ACTION_REQUIRED',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
};

const MESSAGE_ID_DOMAIN = 'dsh-email.local';

/** Stable Message-ID for an outbox fragment (survives SMTP retries). */
function messageIdFor(id) {
  return `<${id}@${MESSAGE_ID_DOMAIN}>`;
}

/** Normalize mailparser's references/inReplyTo into an ordered id list. */
function normalizeReferences(references, inReplyTo) {
  const raw = Array.isArray(references) ? references : references ? [references] : [];
  const list = [];
  for (const value of [...raw, inReplyTo]) {
    const id = typeof value === 'string' ? value.trim() : String(value?.messageId ?? '').trim();
    if (id && !list.includes(id)) list.push(id);
  }
  return list;
}

/**
 * Build one outbound fragment: subject tag, X-DSH-* correlation headers and
 * the Message-ID / In-Reply-To / References thread links.
 * @param {{entry: object, id: string, fragment?: object, replySubjectPrefix?: string}} input
 */
export function composeOutbound({ entry, id, fragment = {}, replySubjectPrefix = 'Re: ' }) {
  const messageId = messageIdFor(id);
  const base = String(entry?.lastSubject ?? '').replace(/^(re:\s*)+/i, '');
  const tag = fragment.kind ? `[${fragment.kind}] ` : '';
  const headers = {};
  if (fragment.kind) headers['X-DSH-Kind'] = fragment.kind;
  if (fragment.sessionId) headers['X-DSH-Session-Id'] = String(fragment.sessionId);
  if (fragment.turnId) headers['X-DSH-Turn-Id'] = String(fragment.turnId);
  if (fragment.sequence !== null && fragment.sequence !== undefined) {
    headers['X-DSH-Sequence'] = String(fragment.sequence);
  }
  const sameTurn = fragment.turnId && entry?.lastTurnId === fragment.turnId;
  const inReplyTo = (sameTurn ? entry.lastOutboundMessageId : undefined) ||
    entry?.lastInboundMessageId || entry?.lastOutboundMessageId || undefined;
  const references = [];
  const push = (value) => {
    if (value && !references.includes(value) && references.length < 20) references.push(value);
  };
  for (const ref of entry?.lastInboundRefs ?? []) push(ref);
  push(entry?.lastInboundMessageId);
  push(entry?.lastOutboundMessageId);
  return {
    messageId,
    subject: `${replySubjectPrefix}${tag}${base}`,
    headers,
    inReplyTo,
    references,
  };
}

export class EmailBridge {
  /**
   * @param ctx - Cordis context (agents / workspaceRegistry / sessionQuery / logger).
   * @param config - merged bridge config.
   * @param state - mutable binding state; persisted by the caller after changes.
   */
  constructor(ctx, config, state) {
    this.ctx = ctx;
    this.config = config;
    this.state = state;
    this.logger = ctx.logger ?? console;
    this.running = false;
    this.pollTimer = null;
    this.imap = null;
    this.pollTask = null;
    this.removeSessionListener = null;
    this.removeApprovalListener = null;
    this.operations = Promise.resolve();
    this.lastError = ''; //最近一次轮询/收信错误，展示给设置页
    // 进程内去重：同一条助手输出、同一个批准关口只发一封邮件。
    this.emitted = new Map();
  }

  // ─── lifecycle ─────────────────────────────────────────────────────────

  async start() {
    if (!this.config.imap?.host || !this.config.imap?.user) {
      this.logger?.info?.('[im-email] 未配置 IMAP，桥接未启动（在设置页配置后保存即生效）');
      return false;
    }
    if (this.running) return true;
    this.running = true;
    this.wireSessionEvents();
    // 首轮收信放到后台：IMAP 连接/整箱扫描可能很慢，不能拖住宿主启动。
    this.pollOnce().catch((err) => {
      this.logger?.warn?.(`[im-email] 首次收信失败：${String(err)}`);
    });
    if (!this.running) return false;
    this.pollTimer = setInterval(
      () => { this.pollOnce().catch((err) => this.logger?.warn?.(`[im-email] 轮询出错：${String(err)}`)); },
      Math.min(2147483647, Math.max(5000, Number(this.config.pollIntervalMs) || 30000)),
    );
    this.logger?.info?.(`[im-email] 已启动：轮询 ${this.config.imap.host}:${this.config.imap.port}，间隔 ${Math.max(5000, this.config.pollIntervalMs ?? 30000)}ms`);
    return true;
  }

  async stop() {
    this.running = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.removeSessionListener?.();
    this.removeSessionListener = null;
    this.removeApprovalListener?.();
    this.removeApprovalListener = null;
    this.emitted.clear();
    if (this.imap) this.imap.close();
    await this.pollTask;
    await this.operations;
    await this.replyTask;
  }

  // ─── inbound ──────────────────────────────────────────────────────────

  /** One poll cycle: connect, fetch UIDs after the last seen, deliver. */
  pollOnce() {
    if (this.pollTask) return this.pollTask;
    this.pollTask = this.pollMailbox().finally(() => { this.pollTask = null; });
    return this.pollTask;
  }

  async pollMailbox() {
    const { host, port, user, password, tls } = this.config.imap;
    const client = new ImapFlow({
      host, port: Number(port) || 993,
      auth: { user, pass: password },
      secure: tls !== false,
      logger: false,
      // 网络不可达时不要把连接/握手挂死，避免后台轮询长期占着 socket。
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 60000,
    });
    client.on('error', (err) => { this.lastError = String(err.message ?? err); });
    this.imap = client;
    try {
      await client.connect();
      const lock = await client.getMailboxLock('INBOX');
      try {
        if (!this.running) return;
        const account = JSON.stringify([host.toLowerCase(), Number(port) || 993, user.toLowerCase()]);
        const validity = String(client.mailbox.uidValidity);
        const highest = Number(client.mailbox.uidNext) - 1;
        let cursor = this.state.mailbox;
        if (!cursor || cursor.account !== account || cursor.validity !== validity) {
          // Existing installations have no cursor. Preserve already-read history.
          const unread = await client.search({ seen: false }, { uid: true });
          cursor = {
            account,
            validity,
            lastUid: unread.length ? Math.min(...unread) - 1 : highest,
            skipReadThrough: highest,
          };
          this.state.mailbox = cursor;
          await this.onPersist?.();
        }
        if (highest > cursor.lastUid) {
          const fetched = [];
          for await (const entry of client.fetch(`${cursor.lastUid + 1}:${highest}`, { source: true, flags: true }, { uid: true })) {
            fetched.push(entry);
          }
          fetched.sort((a, b) => a.uid - b.uid);
          for (const entry of fetched) {
            if (!this.running) return;
            if (entry.uid <= cursor.lastUid) continue;
            if (entry.uid > (cursor.skipReadThrough ?? 0) || !entry.flags?.has('\\Seen')) {
              await this.handleInbound(entry.source, entry.uid);
            }
            const previous = cursor.lastUid;
            cursor.lastUid = entry.uid;
            try { await this.onPersist?.(); }
            catch (err) { cursor.lastUid = previous; throw err; }
            await client.messageFlagsAdd(entry.uid, ['\\Seen'], { uid: true });
          }
        }
        await this.flushReplies();
        this.lastError = '';
      } finally {
        try { lock.release(); } catch { /* gone */ }
      }
    } catch (err) {
      this.lastError = String(err?.message ?? err);
      this.logger?.warn?.(`[im-email] 轮询失败：${this.lastError}`);
    } finally {
      try { await client.logout(); } catch { /* gone */ }
      if (this.imap === client) this.imap = null;
      try { await this.flushReplies(); }
      catch (err) { this.lastError = String(err.message ?? err); }
    }
  }

  /** Parse one raw message and deliver its text to the bound session. */
  async handleInbound(source, uid) {
    return this.serialize(() => this.deliverInbound(source, uid));
  }

  serialize(operation) {
    const result = this.operations.then(operation);
    this.operations = result.catch(() => {});
    return result;
  }

  async deliverInbound(source, uid) {
    const parsed = await simpleParser(source);
    const addr = parsed.from?.value?.[0]?.address?.trim().toLowerCase();
    if (!addr) return;
    if (this.config.allowedSenders.length &&
        !this.config.allowedSenders.some((s) => s.toLowerCase() === addr.toLowerCase())) {
      this.logger?.info?.(`[im-email] 发件人 ${addr} 不在白名单，忽略`);
      return;
    }
    const text = String(parsed.text ?? '').trim();
    if (!text) return;
    const subject = String(parsed.subject ?? '(无主题)');
    const messageId = typeof parsed.messageId === 'string' && parsed.messageId.trim() ? parsed.messageId.trim() : undefined;
    const references = normalizeReferences(parsed.references, parsed.inReplyTo);

    let entry = this.state.senders[addr];
    if (!entry) {
      entry = {
        addr,
        sessionId: null,
        cwd: '',
        lastSubject: subject,
      };
      this.state.senders[addr] = entry;
      await this.onPersist?.();
    }
    entry.lastSubject = subject;
    // 线程锚点：第一封入站邮件的 Message-ID，后续所有片段都挂在这条线上。
    entry.threadRoot ??= references[0] ?? messageId;
    entry.lastInboundMessageId = messageId ?? entry.lastInboundMessageId;
    entry.lastInboundRefs = references;

    // 迟到回复防护：回复若引用的是上一轮轮的片段，就显式告诉模型，
    // 避免旧邮件的意图被当成对当前进展的指令。
    const late = this.lateReplyNote(entry, references);
    const body = late ? `${late}\n\n${text}` : text;

    const agent = await this.ensureAgent(entry);
    if (!agent) {
      throw new Error(`无法为 ${addr} 建立会话`);
    }
    if (Object.values(this.state.senders).some(s => s !== entry && s.sessionId === entry.sessionId)) {
      throw new Error('多个邮箱绑定同一会话，请在设置页重新绑定');
    }
    const mailboxId = createHash('sha256').update(this.state.mailbox?.account ?? 'legacy').digest('hex').slice(0, 16);
    await agent.followup({
      id: `email-${mailboxId}-${this.state.mailbox?.validity ?? 'legacy'}-${uid}`,
      role: 'user',
      content: [{ type: 'text', text: body }],
      source: { kind: 'user' },
    });
    await this.onPersist?.();
    this.logger?.info?.(`[im-email] 已投递 ${addr} → ${entry.sessionId}（${subject}${late ? '，迟到回复' : ''}）`);
  }

  /**
   * 判断这封回复是否指向已经结束的旧片段。
   * 命中时返回一行说明（会写进交给模型的正文），否则返回 ''。
   */
  lateReplyNote(entry, references) {
    if (!references.length) return '';
    const history = Array.isArray(entry.outboundHistory) ? entry.outboundHistory : [];
    const answered = references
      .map(id => history.find(item => item.messageId === id))
      .filter(Boolean);
    if (!answered.length) return '';
    const latest = answered[answered.length - 1];
    if (!entry.lastTurnId || latest.turnId === entry.lastTurnId) return '';
    return `（这封邮件回复的是较早的会话片段 #${latest.sequence}，属于第 ${latest.turnId} 轮；当前会话已有更新的进展，请按新指令处理。）`;
  }

  /** Resolve the deployment model fallback for existing sessions. */
  defaultModel() {
    try {
      const svc = this.ctx.get('agentDefaultModel');
      const sel = svc?.currentSelection?.();
      if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model, ...(sel.reasoningEffort ? { reasoningEffort: sel.reasoningEffort } : {}) };
    } catch { /* fall through */ }
    return undefined;
  }

  /** Reuse a running agent or resume the exact selected session. */
  async ensureAgent(entry) {
    if (!entry.sessionId) throw new Error('请先在邮箱绑定中选择已有会话');
    if (await this.isArchived(entry.sessionId)) throw new Error('所选会话已归档，请重新选择已有会话');
    const registry = this.ctx.get('workspaceRegistry');
    if (registry?.resolveByPath && entry.cwd) {
      const workspace = await registry.resolveByPath(entry.cwd);
      if (!workspace?.sessionIds?.includes(entry.sessionId)) throw new Error('所选会话已移出工作区，请重新绑定');
    }
    if (this.ctx.get('sessionQuery')?.listSessions) {
      const records = await this.listSessionRecords();
      if (!records.some(record => record.header.id === entry.sessionId)) {
        throw new Error('所选会话当前不可用，请重新绑定');
      }
    }
    const agents = this.ctx.get('agents');
    if (!agents?.get || !agents?.resume) throw new Error('会话服务尚未就绪');
    const agentOptions = this.defaultModel();
    const live = agents.get(entry.sessionId);
    if (live) {
      if (!live.model.current()) {
        if (!agentOptions) throw new Error('请先在 Harness 设置默认模型');
        live.model.select(agentOptions);
      }
      return live;
    }
    const handle = await agents.resume({
      resumeSessionId: entry.sessionId,
      ...(agentOptions ? { agentOptions } : {}),
    });
    return handle.agent;
  }

  async isArchived(sessionId) {
    const registry = this.ctx.get('workspaceRegistry');
    const ids = registry?.archivedSessionIds;
    return Array.isArray(ids) && ids.includes(sessionId);
  }

  // ─── outbound ────────────────────────────────────────────────────────

  /** Subscribe to session events; email each fragment of bound sessions. */
  wireSessionEvents() {
    this.removeSessionListener = this.ctx.on('session/event', (session, event) => {
      if (!this.running || !event || typeof event.type !== 'string') return;
      const sessionId = session?.id ?? session?.header?.id;
      if (!sessionId) return;
      const entry = this.entryFor(sessionId);
      if (!entry) return;
      try {
        if (event.type === 'turn/start') this.onTurnStart(entry, sessionId, event);
        else if (event.type === 'assistant/message') this.onAssistantMessage(entry, sessionId, event);
        else if (event.type === 'turn/end') this.onTurnEnd(entry, sessionId, event);
      } catch (err) {
        this.logger?.warn?.(`[im-email] 处理 ${event.type} 失败：${String(err)}`);
      }
    });
    // 人工批准关口只做“通知”，绝不阻塞宿主：立即 next() 放行原流程。
    if (typeof this.ctx.on === 'function') {
      this.removeApprovalListener = this.ctx.on('approval/request', (request, next) => {
        try { this.onApprovalRequest(request); }
        catch (err) { this.logger?.warn?.(`[im-email] 批准通知失败：${String(err)}`); }
        return typeof next === 'function' ? next() : undefined;
      });
    }
  }

  /** The single sender bound to a session (ambiguous bindings stay silent). */
  entryFor(sessionId) {
    const entries = Object.values(this.state.senders ?? {}).filter(s => s.sessionId === sessionId);
    return entries.length === 1 ? entries[0] : undefined;
  }

  /** Current turn bookkeeping for an entry, created on demand. */
  turnState(entry, sessionId, turn) {
    const id = `${sessionId}:${turn ?? entry.turn?.number ?? '?'}`;
    if (!entry.turn || entry.turn.id !== id) {
      entry.turn = { id, number: turn, sequence: 0, progress: 0, startedAt: Date.now(), seen: [] };
    }
    entry.lastTurnId = id;
    if (turn !== undefined) entry.turn.number = turn;
    return entry.turn;
  }

  onTurnStart(entry, sessionId, event) {
    this.turnState(entry, sessionId, Number(event.data?.turn ?? 0));
  }

  onAssistantMessage(entry, sessionId, event) {
    const blocks = event.data?.message?.content ?? [];
    const text = blocks
      .filter((b) => b?.type === 'text')
      .map((b) => b.text ?? '')
      .join('\n\n')
      .trim();
    if (!text) return;
    const turn = this.turnState(entry, sessionId, Number(event.data?.turn ?? 0));
    const key = `${turn.id}:${event.seq ?? 'x'}`;
    if (event.seq !== undefined && this.emitted.has(key)) return;
    if (this.emitted.size > 500) this.emitted.clear();
    this.emitted.set(key, true);
    turn.sequence += 1;
    turn.progress += 1;
    return this.queueReply(entry, text, {
      kind: MAIL_KINDS.PROGRESS,
      sessionId,
      turnId: turn.id,
      sequence: turn.sequence,
    }).catch((err) => this.logger?.warn?.(`[im-email] 回复 ${entry.addr} 失败：${String(err)}`));
  }

  onTurnEnd(entry, sessionId, event) {
    const reason = event.data?.reason ?? {};
    const kind = reason.kind;
    // fork 之后由新会话继续，本轮不发结束信，避免重复。
    if (kind === 'forked') return;
    const turn = this.turnState(entry, sessionId, Number(event.data?.turn ?? 0));
    // 整轮没有任何可读输出（纯工具轮）就不发噪音邮件。
    if (turn.progress === 0) return;
    const failed = kind !== 'answer';
    const seconds = Math.max(0, Math.round((Date.now() - (turn.startedAt ?? Date.now())) / 1000));
    const lines = [
      failed ? `本轮执行失败（${kind ?? 'unknown'}）` : '本轮执行结束',
      '',
      `会话：${sessionId}`,
      `轮次：${turn.id}`,
      `片段：${turn.progress} 段阶段性输出`,
      `耗时：约 ${seconds} 秒`,
    ];
    if (failed && reason.cause !== undefined) {
      lines.push('', `原因：${String(reason.cause?.message ?? reason.cause)}`);
    }
    turn.sequence += 1;
    turn.progress += 1;
    return this.queueReply(entry, lines.join('\n'), {
      kind: failed ? MAIL_KINDS.FAILED : MAIL_KINDS.COMPLETED,
      sessionId,
      turnId: turn.id,
      sequence: turn.sequence,
    }).catch((err) => this.logger?.warn?.(`[im-email] 结束通知 ${entry.addr} 失败：${String(err)}`));
  }

  /** Notify the sender that the turn is waiting on a human decision. */
  onApprovalRequest(request) {
    const sessionId = request?.agent?.session?.id;
    if (!sessionId) return;
    const entry = this.entryFor(sessionId);
    if (!entry) return;
    const callId = request.callId;
    const key = `approval:${sessionId}:${callId ?? 'unknown'}:${entry.turn?.id ?? ''}`;
    if (this.emitted.has(key)) return;
    this.emitted.set(key, true);
    const turn = this.turnState(entry, sessionId, entry.turn?.number ?? 0);
    turn.sequence += 1;
    const detail = [];
    if (request.toolCall?.name) detail.push(`工具：${request.toolCall.name}`);
    if (request.toolCall?.title) detail.push(`动作：${request.toolCall.title}`);
    if (callId) detail.push(`调用：${callId}`);
    this.queueReply(entry, [
      '需要你确认后才会继续执行。',
      '',
      ...detail,
      '',
      '请在桌面端 Harness 完成批准；在邮件里回复的文字会作为新指令进入同一会话。',
    ].join('\n'), {
      kind: MAIL_KINDS.ACTION_REQUIRED,
      sessionId,
      turnId: turn.id,
      sequence: turn.sequence,
    }).catch((err) => this.logger?.warn?.(`[im-email] 批准通知 ${entry.addr} 失败：${String(err)}`));
  }

  /** Queue one outbound fragment: tagged, sequenced and threaded. */
  queueReply(entry, text, meta = {}) {
    const operation = (this.replyTask ?? Promise.resolve()).then(async () => {
      this.state.outbox ??= [];
      const fragment = {
        id: randomUUID(),
        entry: { ...entry },
        text,
        kind: meta.kind ?? null,
        sessionId: meta.sessionId ?? entry.sessionId ?? null,
        turnId: meta.turnId ?? null,
        sequence: meta.sequence ?? null,
      };
      this.state.outbox.push(fragment);
      await this.onPersist?.();
      await this.flushReplies();
    });
    this.replyTask = operation.catch(() => {});
    return operation;
  }

  flushReplies() {
    if (this.flushingReplies) return this.flushingReplies;
    this.flushingReplies = this.deliverReplies().finally(() => { this.flushingReplies = null; });
    return this.flushingReplies;
  }

  async deliverReplies() {
    // A retry also confirms pending replies reached disk before attempting SMTP.
    if (this.state.outbox?.length) await this.onPersist?.();
    while (this.running && this.state.outbox?.length) {
      const reply = this.state.outbox[0];
      await this.sendReply(reply.entry, reply.text, reply.id, reply);
      this.state.outbox.shift();
      this.rememberOutbound(reply);
      try { await this.onPersist?.(); }
      catch (err) { this.state.outbox.unshift(reply); throw err; }
    }
  }

  /** Record the delivered fragment so later replies can be threaded back. */
  rememberOutbound(reply) {
    const addr = String(reply?.entry?.addr ?? '').toLowerCase();
    const live = this.state.senders?.[addr];
    if (!live) return;
    const messageId = messageIdFor(reply.id);
    live.lastOutboundMessageId = messageId;
    if (reply.turnId) live.lastTurnId = reply.turnId;
    const history = Array.isArray(live.outboundHistory) ? live.outboundHistory : [];
    history.push({
      messageId,
      kind: reply.kind ?? null,
      turnId: reply.turnId ?? null,
      sequence: reply.sequence ?? null,
    });
    live.outboundHistory = history.slice(-20);
  }

  async sendReply(entry, text, id, fragment = {}) {
    const { host, port, user, password, tls } = this.config.smtp;
    if (!host || !user) {
      throw new Error('未配置 SMTP，回复等待发送');
    }
    const mail = composeOutbound({
      entry,
      id,
      fragment,
      replySubjectPrefix: this.config.replySubjectPrefix ?? 'Re: ',
    });
    const transporter = nodemailer.createTransport({
      host,
      port: Number(port) || 465,
      secure: tls !== false,
      auth: { user, pass: password },
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 60000,
    });
    await transporter.sendMail({
      messageId: mail.messageId,
      from: user,
      to: entry.addr,
      subject: mail.subject,
      text,
      ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}),
      ...(mail.references.length ? { references: mail.references } : {}),
      ...(Object.keys(mail.headers).length ? { headers: mail.headers } : {}),
    });
  }

  // ─── binding management (settings panel) ─────────────────────────────

  /** Bind an address to an explicitly selected existing session. */
  async bindSender(addr, target) {
    return this.serialize(async () => {
      const key = addr.trim().toLowerCase();
      const entry = this.state.senders[key];
      const previous = entry && { ...entry };
      try { return await this.updateBinding(addr, target); }
      catch (err) {
        if (entry) Object.assign(entry, previous);
        else delete this.state.senders[key];
        throw err;
      }
    });
  }

  async updateBinding(addr, target) {
    addr = addr.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(addr)) return { ok: false, message: '请输入有效邮箱地址' };
    if (!target?.sessionId) return { ok: false, message: '请选择工作区下的已有会话' };
    const records = await this.listSessionRecords();
    const record = records.find(r => r.header.id === target.sessionId);
    if (!record) return { ok: false, message: '会话不存在或已归档，请刷新列表' };
    const registry = this.ctx.get('workspaceRegistry');
    const workspaces = await registry?.list?.() ?? [];
    const workspace = workspaces.find(ws => (!target.workspacePath || ws.path === target.workspacePath) &&
      ws.sessionIds?.includes(target.sessionId));
    if (!workspace) {
      return { ok: false, message: '所选会话不属于当前工作区，请刷新列表' };
    }
    if (Object.values(this.state.senders).some(s => s.addr !== addr && s.sessionId === target.sessionId)) {
      return { ok: false, message: '该会话已绑定其他邮箱' };
    }
    const entry = this.state.senders[addr] ?? { addr, lastSubject: '' };
    entry.sessionId = record.header.id;
    entry.cwd = workspace.path;
    this.state.senders[addr] = entry;
    await this.onPersist?.();
    return { ok: true, sessionId: entry.sessionId };
  }

  archivedIds() {
    // `archivedSessionIds` is a property (array) on the registry, not a method.
    const ids = this.ctx.get('workspaceRegistry')?.archivedSessionIds;
    return Array.isArray(ids) ? ids : [];
  }

  /** Session records for the binding UI (id + cwd, archived filtered). */
  async listSessionRecords() {
    const query = this.ctx.get('sessionQuery');
    if (!query?.listSessions) return [];
    try {
      const all = await query.listSessions();
      const archived = new Set(this.archivedIds());
      return all.filter(r => r.header.origin !== 'subagent' && !archived.has(r.header.id) &&
        r.formatStatus !== 'migration-required' && !(r.live === false && r.persisted === false));
    } catch {
      return [];
    }
  }

  async sessionDisplayTitle(record) {
    const { header } = record;
    const session = this.ctx.get('sessions')?.get(header.id);
    const projections = this.ctx.get('sessionProjections');
    const cache = this.ctx.get('sessionProjectionCache');
    const snapshot = session && projections
      ? projections.snapshot(session, ['title'])
      : cache?.cachedSnapshot?.(header, ['title']) ?? cache?.cachedPredecessorTitle?.(header);
    let title = snapshot?.values?.title;
    if (typeof title !== 'string' && session) title = this.ctx.get('sessionTitle')?.get(session)?.title;
    if (typeof title !== 'string' && !snapshot) {
      const query = this.ctx.get('sessionQuery');
      const log = await query?.readSession?.(header.id);
      title = log?.events?.findLast(event => event.type === 'session/title')?.data?.title;
    }
    return typeof title === 'string' && title.trim() ? title.trim() : '未命名会话';
  }

  /** Workspaces with their visible sessions, for the settings picker. */
  async listWorkspacesWithSessions() {
    const registry = this.ctx.get('workspaceRegistry');
    if (!registry?.list) return [];
    let workspaces;
    try {
      const listed = registry.list();
      workspaces = Array.isArray(listed) ? listed : await Promise.resolve(listed).catch(() => []);
    } catch {
      return [];
    }
    if (!Array.isArray(workspaces)) return [];
    const records = await this.listSessionRecords();
    const members = new Set(workspaces.flatMap(ws => ws.sessionIds ?? []));
    const byId = new Map();
    for (const record of records) {
      if (!members.has(record.header.id)) continue;
      byId.set(record.header.id, {
        ...record.header,
        title: await this.sessionDisplayTitle(record),
      });
    }
    const archived = new Set(this.archivedIds());
    return workspaces.map((ws) => ({
      workspaceId: ws.id ?? ws.workspaceId,
      path: ws.path,
      title: ws.title,
      sessions: (ws.sessionIds ?? [])
        .filter((id) => !archived.has(id) && byId.has(id))
        .map((id) => ({ id, title: byId.get(id).title, cwd: byId.get(id)?.cwd ?? ws.path })),
    }));
  }
}

/**
 * dsh-email client half — Settings → Email page.
 *
 * Redesigned: one status card on top, collapsible groups below
 * (配置 / 绑定), matching the host design language — theme tokens,
 * 2-column forms, group summaries, help tips.
 */
window.__ModuleLoader__.load({
  id: '@k-superstar/dsh-email',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;

    const api = (path, options) => fetch('/email/api' + path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    }).then(async (resp) => ({ ok: resp.ok, status: resp.status, body: await resp.json().catch(() => ({})) })).catch(err => ({ ok: false, status: 0, body: { message: '连接失败：' + String(err) } }));

    const css = `
.em_section{padding:0 24px 24px;display:flex;flex-direction:column;gap:16px;color:inherit;font-family:inherit}
.em_card{border:1px solid rgba(128,128,128,.3);border-radius:12px;padding:14px 16px;display:flex;flex-direction:column;gap:10px}
.em_row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.em_title{font-weight:600;font-size:14px}
.em_badge{font-size:11px;padding:2px 8px;border-radius:8px;border:1px solid rgba(128,128,128,.4)}
.em_badge.ok{color:#2e7d32;border-color:#2e7d32}
.em_badge.warn{color:#ed6c02;border-color:#ed6c02}
.em_badge.off{color:var(--dsw-alias-label-secondary,#888)}
.em_meta{font-size:12px;color:var(--dsw-alias-label-secondary,#888);line-height:1.55}
.em_err{color:#c62828;font-size:12px}
.em_ok{color:#2e7d32;font-size:12px}
.em_divider{height:1px;background:rgba(128,128,128,.2);margin:2px 0}
.em_btn{cursor:pointer;font:inherit;font-size:12px;padding:5px 12px;border-radius:8px;border:1px solid rgba(128,128,128,.5);background:transparent;color:inherit}
.em_btn:hover{background:rgba(128,128,128,.12)}
.em_btn.primary{border-color:transparent;background:var(--dsw-alias-brand-primary,#1976d2);color:#fff}
.em_groups{display:flex;flex-direction:column;gap:2px}
.em_group{border-bottom:1px solid rgba(128,128,128,.14);padding:2px 0}
.em_group:last-child{border-bottom:none}
.em_group_head{display:flex;align-items:center;gap:8px;width:100%;font:inherit;font-size:13px;color:inherit;background:none;border:none;padding:9px 2px;cursor:pointer;text-align:left}
.em_group_head:hover{opacity:.85}
.em_group_head:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#1976d2);outline-offset:2px;border-radius:6px}
.em_group_title{font-weight:600;flex:0 0 auto}
.em_group_summary{font-size:12px;color:var(--dsw-alias-label-secondary,#888);margin-left:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;padding-left:10px}
.em_group_body{display:flex;flex-direction:column;gap:12px;padding:2px 2px 12px}
.em_form{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.em_form label{display:flex;flex-direction:column;gap:4px;font-size:12px;min-width:0}
.em_form input,.em_form textarea,.em_form select{font:inherit;font-size:13px;padding:6px 8px;border-radius:8px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;width:100%;box-sizing:border-box}
.em_form .wide{grid-column:1 / -1}
.em_check{display:flex;align-items:center;gap:8px;font-size:12px;padding:4px 0}
.em_check input{width:16px;height:16px}
.em_senders{display:flex;flex-direction:column;gap:6px}
.em_sender{border:1px solid rgba(128,128,128,.25);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:3px;font-size:12px}
.em_sender_addr{font-weight:600}
.em_bind_row{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}
.em_bind_row label{display:flex;flex-direction:column;gap:4px;font-size:12px;flex:1;min-width:180px}
.em_chev{display:inline-block;width:0;height:0;border-top:4px solid transparent;border-bottom:4px solid transparent;border-left:5px solid currentColor;transition:transform .12s;flex:0 0 auto}
.em_chev.open{transform:rotate(90deg)}
`;

    /** Collapsible group (collapse state per-browser, like dsh-wechat). */
    function Group(props) {
      const { id, title, summary, desc, open, onToggle, children } = props;
      return h('div', { className: 'em_group' },
        h('button', {
          type: 'button',
          className: 'em_group_head',
          onClick: onToggle,
          'aria-expanded': open,
          'aria-controls': 'em_group_' + id,
        },
          h('span', { className: 'em_chev' + (open ? ' open' : '') }),
          h('span', { className: 'em_group_title' }, title),
          h('span', { className: 'em_group_summary' }, open ? '' : summary),
        ),
        open
          ? h('div', { id: 'em_group_' + id, className: 'em_group_body' },
              desc ? h('div', { className: 'em_meta' }, desc) : null,
              children)
          : null,
      );
    }

    function EmailSection() {
      const [status, setStatus] = useState(null);
      const [form, setForm] = useState(null);
      const [busy, setBusy] = useState('');
      const [msg, setMsg] = useState({ kind: '', text: '' });
      const [workspaces, setWorkspaces] = useState(null);
      const [loadError, setLoadError] = useState('');
      const [openGroups, setOpenGroups] = useState(() => {
        try {
          const saved = localStorage.getItem('dsh-email/open-groups');
          return saved ? JSON.parse(saved) : { config: true };
        } catch { return { config: true }; }
      });

      const isOpen = (id) => openGroups[id] !== false;
      const toggleGroup = (id) => {
        const next = { ...openGroups, [id]: !isOpen(id) };
        setOpenGroups(next);
        try { localStorage.setItem('dsh-email/open-groups', JSON.stringify(next)); } catch { /* private mode */ }
      };

      const refresh = () => { refreshWorkspaces(); return api('/status').then((r) => {
        if (!r.ok) { setMsg({ kind: 'err', text: `状态读取失败 (HTTP ${r.status})` }); return; }
        setStatus(r.body);
        setForm((prev) => prev ?? {
          imapHost: r.body.config?.imap?.host ?? '',
          imapPort: String(r.body.config?.imap?.port ?? 993),
          imapUser: r.body.config?.imap?.user ?? '',
          imapTls: r.body.config?.imap?.tls !== false,
          imapPass: '',
          smtpHost: r.body.config?.smtp?.host ?? '',
          smtpPort: String(r.body.config?.smtp?.port ?? 465),
          smtpUser: r.body.config?.smtp?.user ?? '',
          smtpTls: r.body.config?.smtp?.tls !== false,
          smtpPass: '',
          pollMs: String(r.body.config?.pollIntervalMs ?? 30000),
          allowedUsers: (r.body.config?.allowedSenders ?? []).join('\n'),
          replyPrefix: r.body.config?.replySubjectPrefix ?? 'Re: ',
        });
      }); };
      useEffect(() => { refresh(); }, []);

      const refreshWorkspaces = () => {
        api('/workspaces').then((r) => {
          if (r.ok && Array.isArray(r.body.workspaces)) { setWorkspaces(r.body.workspaces); setLoadError(''); }
          else setLoadError(r.body?.message || `HTTP ${r.status}`);
        }).catch((e) => setLoadError(String(e)));
      };

      const set = (key) => (e) => setForm({ ...form, [key]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });

      const saveConfig = async () => {
        setBusy('config');
        setMsg({ kind: '', text: '' });
        const payload = {
          imap: {
            host: form.imapHost.trim(), port: Number(form.imapPort) || 993,
            user: form.imapUser.trim(), password: form.imapPass, tls: form.imapTls,
          },
          smtp: {
            host: form.smtpHost.trim(), port: Number(form.smtpPort) || 465,
            user: form.smtpUser.trim(), password: form.smtpPass, tls: form.smtpTls,
          },
          pollIntervalMs: Math.max(5000, Number(form.pollMs) || 30000),
          allowedSenders: form.allowedUsers.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean),
          replySubjectPrefix: form.replyPrefix,
        };
        const r = await api('/config', { method: 'POST', body: JSON.stringify(payload) });
        setBusy('');
        if (r.ok) {
          setMsg({ kind: 'ok', text: '配置已保存，桥接轮询已启动' });
          setForm({ ...form, imapPass: '', smtpPass: '' });
          refresh();
        } else setMsg({ kind: 'err', text: r.body?.message || `保存失败 (HTTP ${r.status})` });
      };

      const testConn = async () => {
        setBusy('test');
        setMsg({ kind: '', text: '' });
        const payload = {
          imap: {
            host: form.imapHost.trim(), port: Number(form.imapPort) || 993,
            user: form.imapUser.trim(), password: form.imapPass, tls: form.imapTls,
          },
          smtp: {
            host: form.smtpHost.trim(), port: Number(form.smtpPort) || 465,
            user: form.smtpUser.trim(), password: form.smtpPass, tls: form.smtpTls,
          },
        };
        const r = await api('/test', { method: 'POST', body: JSON.stringify(payload) });
        setBusy('');
        if (r.ok) {
          const imapTxt = r.body.imap.ok ? '✓ 登录成功' : '✗ ' + r.body.imap.message;
          const smtpTxt = r.body.smtp.ok ? '✓ 登录成功' : '✗ ' + r.body.smtp.message;
          setMsg({
            kind: r.body.imap.ok && r.body.smtp.ok ? 'ok' : 'err',
            text: `IMAP ${imapTxt}；SMTP ${smtpTxt}`,
          });
        } else setMsg({ kind: 'err', text: r.body?.message || `测试失败 (HTTP ${r.status})` });
      };

      if (!status) return h('div', { className: 'em_section' }, h('div', { className: msg.kind === 'err' ? 'em_err' : 'em_meta' }, msg.text || '正在读取状态…'), h('button', { onClick: refresh }, '重试'));

      const cfg = status.config;
      const cfgSummary = cfg?.imap?.host
        ? `IMAP ${cfg.imap.host} · SMTP ${cfg.smtp.host}`
        : status.configured ? '已配置' : '未配置';

      return h('div', { className: 'em_section' },
        h('style', { key: 'em-css' }, css),


          // ── Status card ──
          h('div', { className: 'em_card' },
            h('div', { className: 'em_row' },
              h('span', { className: 'em_title' }, 'Email'),
              h('span', { className: 'em_badge ' + (status.running ? 'ok' : status.configured ? 'warn' : 'off') },
                status.running ? '桥接运行中' : status.configured ? '已配置，重启后运行' : '未配置'),
              h('span', { className: 'em_meta' }, status.running && cfg ? `IMAP ${cfg.imap.user || ''} @ ${cfg.imap.host}` : ''),
            ),
            !status.configured
              ? h('div', { className: 'em_meta' }, '填写 IMAP/SMTP 信息后点「保存并启动」。桥接启动后，在下方选择工作区和已有会话绑定邮箱。')
              : null,
            status.lastError
              ? h('div', { className: 'em_err' }, `收信错误：${status.lastError}（请检查 IMAP 服务器/授权码；QQ 邮箱需在设置中生成授权码并开启 IMAP 服务）`)
              : null,
            status.senders?.length
              ? h('div', { className: 'em_senders' },
                  status.senders.map((s) => h('div', { className: 'em_sender', key: s.addr },
                    h('div', { className: 'em_sender_addr' }, s.addr),
                    h('div', { className: 'em_meta' },
                      `${s.sessionId ? s.sessionTitle : '（未绑定）'} · ${s.cwd}${s.lastSubject ? ` · 主题：${s.lastSubject}` : ''}`),
                  )))
              : null,
          ),

          // ── Collapsible groups ──
          h('div', { className: 'em_groups' },

            h(Group, {
              id: 'config',
              title: '邮箱配置',
              summary: cfgSummary,
              desc: 'IMAP 收信、SMTP 发信。QQ 邮箱用 imap.qq.com / smtp.qq.com。授权码必填（QQ 邮箱网页版 设置 → 账户 里生成，16 位），不是登录密码。',
              open: isOpen('config'),
              onToggle: () => toggleGroup('config'),
            },
              h('div', { className: 'em_form' },
                h('label', null, h('span', null, 'IMAP 服务器'), h('input', { value: form.imapHost, onChange: set('imapHost'), placeholder: 'imap.qq.com' })),
                h('label', null, h('span', null, 'IMAP 端口'), h('input', { value: form.imapPort, onChange: set('imapPort'), inputMode: 'numeric' })),
                h('label', null, h('span', null, 'IMAP 用户名'), h('input', { value: form.imapUser, onChange: set('imapUser'), placeholder: 'you@qq.com' })),
                h('label', null, h('span', null, 'IMAP 授权码'), h('input', { value: form.imapPass, onChange: set('imapPass'), type: 'password', placeholder: 'QQ 邮箱 16 位授权码' })),
                h('label', null, h('span', null, 'SMTP 服务器'), h('input', { value: form.smtpHost, onChange: set('smtpHost'), placeholder: 'smtp.qq.com' })),
                h('label', null, h('span', null, 'SMTP 端口'), h('input', { value: form.smtpPort, onChange: set('smtpPort'), inputMode: 'numeric' })),
                h('label', null, h('span', null, 'SMTP 用户名'), h('input', { value: form.smtpUser, onChange: set('smtpUser') })),
                h('label', null, h('span', null, 'SMTP 授权码'), h('input', { value: form.smtpPass, onChange: set('smtpPass'), type: 'password', placeholder: '同一个 16 位授权码' })),
                h('label', null, h('span', null, 'IMAP 隐式 TLS'), h('input', { type: 'checkbox', checked: form.imapTls, onChange: set('imapTls') })),
                h('label', null, h('span', null, 'SMTP 隐式 TLS'), h('input', { type: 'checkbox', checked: form.smtpTls, onChange: set('smtpTls') })),
                h('label', null, h('span', null, '轮询间隔（毫秒，≥5000）'), h('input', { value: form.pollMs, onChange: set('pollMs'), inputMode: 'numeric' })),
                h('label', null, h('span', null, '回复主题前缀'), h('input', { value: form.replyPrefix, onChange: set('replyPrefix') })),
                h('label', { className: 'wide' }, h('span', null, '白名单（每行一个邮箱，留空 = 不限制）'), h('textarea', { value: form.allowedUsers, onChange: set('allowedUsers'), rows: 2 })),
              ),
              h('div', { className: 'em_row' },
                h('button', { className: 'em_btn primary', onClick: saveConfig, disabled: Boolean(busy) || !form }, busy === 'config' ? '保存中…' : '保存并启动'),
                h('button', { className: 'em_btn', onClick: testConn, disabled: busy === 'test' || busy === 'config' || !form }, busy === 'test' ? '测试中…' : '测试连接'),
                msg.text ? h('span', { className: msg.kind === 'err' ? 'em_err' : 'em_ok' }, msg.text) : null),
              h('div', { className: 'em_meta' }, '「测试连接」按表单填写测试；留空的字段自动用已保存的配置测试。授权码留空 = 用已保存的那个（可能是旧的）。'),
            ),

            h(Group, {
              id: 'binding',
              title: '邮箱绑定',
              summary: `${status.senders?.length ?? 0} 个邮箱`,
              desc: '输入邮箱地址，选择工作区，再选择该工作区下的已有会话。',
              open: isOpen('binding'),
              onToggle: () => toggleGroup('binding'),
            },
              h('button', { className: 'em_btn', onClick: refreshWorkspaces }, '刷新会话列表'),
              loadError
                ? h('div', { className: 'em_err' }, `工作区列表加载失败：${loadError}`)
                : workspaces === null
                  ? h('div', { className: 'em_meta' }, '正在读取工作区…')
                  : workspaces.length === 0
                    ? h('div', { className: 'em_meta' }, '暂无工作区：先在左侧栏的工作区浏览器添加项目文件夹。')
                    : h(BindingPicker, { workspaces, senders: status.senders ?? [], onBound: refresh }),
            ),
          ),
        );
    }

    function BindingPicker(props) {
      const { workspaces, senders, onBound } = props;
      const [addr, setAddr] = useState(senders[0]?.addr ?? '');
      const [workspacePath, setWorkspacePath] = useState('');
      const [sessionId, setSessionId] = useState('');
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState({ kind: '', text: '' });

      useEffect(() => {
        if (!workspaces || workspaces.length === 0) return;
        const bound = senders.find((s) => s.addr === addr);
        const match = bound ? workspaces.find(w => w.sessions.some(s => s.id === bound.sessionId)) : undefined;
        setWorkspacePath(match ? match.path : workspaces[0].path);
        setSessionId(match ? bound.sessionId : '');
      }, [workspaces, addr, senders]);

      const workspace = workspaces?.find((w) => w.path === workspacePath);
      const sessions = workspace?.sessions ?? [];

      if (!workspaces || workspaces.length === 0) {
        return h('div', { className: 'em_meta' }, '暂无工作区可绑定。');
      }

      const bind = async () => {
        if (!addr.trim()) { setMsg({ kind: 'err', text: '请选择或输入邮箱地址' }); return; }
        if (!sessions.some(s => s.id === sessionId)) { setMsg({ kind: 'err', text: '请选择已有会话' }); return; }
        setBusy(true);
        setMsg({ kind: '', text: '' });
        const payload = { addr: addr.trim(), sessionId, workspacePath };
        const r = await api('/bind', { method: 'POST', body: JSON.stringify(payload) });
        setBusy(false);
        if (r.ok) {
          setMsg({ kind: 'ok', text: '已绑定' });
          onBound();
        } else setMsg({ kind: 'err', text: r.body?.message || `绑定失败 (HTTP ${r.status})` });
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
        h('label', null,
          h('span', null, '邮箱地址'),
          h('input', { value: addr, onChange: (e) => { setAddr(e.target.value); setSessionId(''); }, list: 'em-sender-options', placeholder: 'you@qq.com' }),
          h('datalist', { id: 'em-sender-options' }, senders.map((s) => h('option', { key: s.addr, value: s.addr }))),
        ),
        h('label', null,
          h('span', null, '工作区（项目）'),
          h('select', { value: workspacePath, onChange: (e) => { setWorkspacePath(e.target.value); setSessionId(''); } },
            workspaces.map((w) => h('option', { key: w.workspaceId, value: w.path }, `${w.title} — ${w.path}`))),
        ),
        h('label', null,
          h('span', null, '已有会话'),
          h('select', { value: sessionId, onChange: (e) => setSessionId(e.target.value) },
            [h('option', { key: '', value: '', disabled: true }, sessions.length ? '请选择已有会话' : '该工作区暂无已有会话')].concat(
              sessions.map((s) => h('option', { key: s.id, value: s.id }, s.title || '未命名会话')))),
        ),
        h('div', { className: 'em_row' },
          h('button', { className: 'em_btn primary', onClick: bind, disabled: busy || !workspacePath || !sessions.some(s => s.id === sessionId) }, busy ? '绑定中…' : '绑定'),
          msg.text ? h('span', { className: msg.kind === 'err' ? 'em_err' : 'em_ok' }, msg.text) : null),
      );
    }

    function apply(ctx) {
      const register = () => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'email',
        order: 45,
        label: 'Email',
      }, EmailSection));
      if (typeof ctx.effect === 'function') ctx.effect(register, 'im-email: settings section');
      else register();
    }

    return { inject: ['slots'], apply };
  },
});

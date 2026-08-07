const notify = require('../notify');

function randomCode() {
  return 'LX' + Math.floor(100000 + Math.random() * 900000);
}

module.exports = ({ app, store, requireRole, allSettings, setSetting, hash, now }) => {
  const shapeAgent = (u) => ({
    id: u.id,
    userId: u.user_id,
    name: u.name,
    email: u.email,
    mobile: u.mobile,
    agentCode: u.agent_code,
    balance: Number(u.balance || 0),
    commission: Number(u.commission || 0),
    lang: u.lang,
    active: !!Number(u.active),
    createdAt: Number(u.created_at),
  });

  /* ------------------------------------------------------- agents CRUD ---- */

  app.get('/api/admin/agents', requireRole('admin'), async (req, res) => {
    const rows = await store.findAll('users', { role: 'agent' }, 'created_at desc');
    const out = [];
    for (const u of rows) {
      out.push({
        ...shapeAgent(u),
        accounts: await store.count('accounts', { agent_id: u.id }),
        approved: await store.count('accounts', { agent_id: u.id, status: 'approved' }),
      });
    }
    res.json(out);
  });

  app.post('/api/admin/agents', requireRole('admin'), async (req, res) => {
    const b = req.body || {};
    const userId = String(b.userId || '').trim();
    const name = String(b.name || '').trim();
    if (!userId || !name || !b.password) {
      return res.status(400).json({ error: 'missing_fields' });
    }
    if (String(b.password).length < 6) return res.status(400).json({ error: 'weak_password' });
    if (await store.findOne('users', { user_id: userId })) {
      return res.status(409).json({ error: 'user_id_taken' });
    }

    let code = String(b.agentCode || '').trim() || randomCode();
    while (await store.findOne('users', { agent_code: code })) code = randomCode();

    const id = await store.insert('users', {
      role: 'agent',
      user_id: userId,
      password: hash(b.password),
      name,
      email: String(b.email || '').trim(),
      mobile: String(b.mobile || '').trim(),
      agent_code: code,
      balance: Number(b.balance || 0),
      commission: Number(b.commission || 0),
      lang: 'en',
      active: 1,
      created_at: now(),
    });
    res.json({ ok: true, id, agentCode: code });
  });

  app.put('/api/admin/agents/:id', requireRole('admin'), async (req, res) => {
    const b = req.body || {};
    const u = await store.findOne('users', { id: req.params.id, role: 'agent' });
    if (!u) return res.status(404).json({ error: 'not_found' });

    const patch = {};
    ['name', 'email', 'mobile'].forEach((k) => {
      if (b[k] !== undefined) patch[k] = String(b[k]).trim();
    });
    if (b.agentCode !== undefined) patch.agent_code = String(b.agentCode).trim();
    if (b.active !== undefined) patch.active = b.active ? 1 : 0;
    if (b.password) {
      if (String(b.password).length < 6) return res.status(400).json({ error: 'weak_password' });
      patch.password = hash(b.password);
    }
    if (Object.keys(patch).length) await store.update('users', { id: u.id }, patch);
    res.json({ ok: true });
  });

  app.delete('/api/admin/agents/:id', requireRole('admin'), async (req, res) => {
    const u = await store.findOne('users', { id: req.params.id, role: 'agent' });
    if (!u) return res.status(404).json({ error: 'not_found' });
    const accounts = await store.findAll('accounts', { agent_id: u.id });
    for (const a of accounts) {
      const files = await store.findAll('files', { account_id: a.id });
      for (const f of files) { await store.deleteBlob(f.id); await store.remove('files', { id: f.id }); }
      await store.remove('test_rounds', { account_id: a.id });
    }
    await store.remove('accounts', { agent_id: u.id });
    await store.remove('notifications', { agent_id: u.id });
    await store.remove('sessions', { user_pk: u.id });
    await store.remove('users', { id: u.id });
    res.json({ ok: true });
  });

  // Balance / commission updates push a notification to the agent.
  app.post('/api/admin/agents/:id/balance', requireRole('admin'), async (req, res) => {
    const u = await store.findOne('users', { id: req.params.id, role: 'agent' });
    if (!u) return res.status(404).json({ error: 'not_found' });

    const patch = {};
    let msg = [];
    if (req.body.balance !== undefined && req.body.balance !== '') {
      patch.balance = Number(req.body.balance);
      msg.push(`Balance: ₹${patch.balance.toFixed(2)}`);
    }
    if (req.body.commission !== undefined && req.body.commission !== '') {
      patch.commission = Number(req.body.commission);
      msg.push(`Commission: ₹${patch.commission.toFixed(2)}`);
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing_to_update' });

    await store.update('users', { id: u.id }, patch);
    await notify(u.id, 'balance', 'Balance updated', msg.join(' • '));
    res.json({ ok: true });
  });

  /* ---------------------------------------------------- account reviews ---- */

  app.get('/api/admin/accounts', requireRole('admin'), async (req, res) => {
    const where = req.query.status ? { status: req.query.status } : undefined;
    const rows = await store.findAll('accounts', where, 'created_at desc');
    const out = [];
    for (const a of rows) {
      const agent = await store.findOne('users', { id: a.agent_id });
      const files = await store.findAll('files', { account_id: a.id });
      out.push({
        id: a.id,
        agentId: a.agent_id,
        agentName: agent ? agent.name : '(deleted)',
        agentUserId: agent ? agent.user_id : '',
        agentCode: a.agent_code,
        fundType: a.fund_type,
        fundRate: a.fund_rate,
        bankCategory: a.bank_category,
        bankName: a.bank_name,
        companyName: a.company_name,
        holderName: a.holder_name,
        bankLimit: a.bank_limit,
        accountNumber: a.account_number,
        ifsc: a.ifsc,
        branchAddress: a.branch_address,
        corporateId: a.corporate_id,
        loginUserId: a.login_user_id,
        txnPassword: a.txn_password,
        linkedEmail: a.linked_email,
        emailPassword: a.email_password,
        status: a.status,
        testStatus: a.test_status,
        adminNote: a.admin_note,
        docCount: files.filter((f) => f.kind === 'document').length,
        hasVideo: files.some((f) => f.kind === 'video'),
        createdAt: Number(a.created_at),
        updatedAt: Number(a.updated_at),
      });
    }
    res.json(out);
  });

  app.post('/api/admin/accounts/:id/status', requireRole('admin'), async (req, res) => {
    const status = ['approved', 'rejected', 'pending'].includes(req.body.status)
      ? req.body.status : null;
    if (!status) return res.status(400).json({ error: 'invalid_status' });
    const a = await store.findOne('accounts', { id: req.params.id });
    if (!a) return res.status(404).json({ error: 'not_found' });

    await store.update('accounts', { id: a.id },
      { status, admin_note: req.body.note || '', updated_at: now() });

    const label = { approved: 'Account approved', rejected: 'Account rejected', pending: 'Account back under review' }[status];
    await notify(a.agent_id, status, label,
      `${a.bank_name} • ${a.account_number}${req.body.note ? ' — ' + req.body.note : ''}`);
    res.json({ ok: true });
  });

  /* ---------------------------------------------------------- settings ---- */

  app.get('/api/admin/settings', requireRole('admin'), async (req, res) => {
    res.json(await allSettings());
  });

  app.post('/api/admin/settings', requireRole('admin'), async (req, res) => {
    const allowed = ['support_telegram', 'support_telegram_url', 'test_interval_minutes',
      'first_test_minutes', 'brand_tagline', 'apk_version'];
    for (const [k, v] of Object.entries(req.body || {})) {
      if (allowed.includes(k)) await setSetting(k, v);
    }
    res.json({ ok: true, settings: await allSettings() });
  });

  app.post('/api/admin/password', requireRole('admin'), async (req, res) => {
    const { current, next: nextPw } = req.body || {};
    if (!nextPw || String(nextPw).length < 6) return res.status(400).json({ error: 'weak_password' });
    if (req.user.password !== hash(current || '')) {
      return res.status(400).json({ error: 'wrong_current_password' });
    }
    await store.update('users', { id: req.user.id }, { password: hash(nextPw) });
    res.json({ ok: true });
  });

  /* ------------------------------------------------------------- stats ---- */

  app.get('/api/admin/stats', requireRole('admin'), async (req, res) => {
    const agents = await store.findAll('users', { role: 'agent' });
    res.json({
      agents: agents.length,
      activeAgents: agents.filter((a) => Number(a.active)).length,
      accounts: await store.count('accounts'),
      pending: await store.count('accounts', { status: 'pending' }),
      approved: await store.count('accounts', { status: 'approved' }),
      rejected: await store.count('accounts', { status: 'rejected' }),
      totalBalance: agents.reduce((s, a) => s + Number(a.balance || 0), 0),
      totalCommission: agents.reduce((s, a) => s + Number(a.commission || 0), 0),
      serverTime: now(),
    });
  });
};

const FUND_TYPES = {
  gaming: { label: 'Gaming', rate: '3.5%' },
  stock: { label: 'Stock', rate: '6.5%' },
  mix: { label: 'Mix', rate: '10%' },
};

const notify = require('../notify');

module.exports = ({ app, store, requireRole, now }) => {
  const shape = (a) => ({
    id: a.id,
    agentId: a.agent_id,
    fundType: a.fund_type,
    fundRate: a.fund_rate,
    bankCategory: a.bank_category,
    bankName: a.bank_name,
    agentCode: a.agent_code,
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
    createdAt: Number(a.created_at),
    updatedAt: Number(a.updated_at),
  });

  app.get('/api/fund-types', (req, res) => res.json(FUND_TYPES));

  // Agent: resolve their own code -> auto-fill name / email / mobile.
  app.get('/api/agent-code/:code', requireRole(), async (req, res) => {
    const code = String(req.params.code).trim();
    const u = await store.findOne('users', { role: 'agent', agent_code: code });
    if (!u) return res.status(404).json({ error: 'code_not_found' });
    if (req.user.role === 'agent' && u.id !== req.user.id) {
      return res.status(403).json({ error: 'code_not_yours' });
    }
    res.json({ agentCode: u.agent_code, name: u.name, email: u.email, mobile: u.mobile });
  });

  // Agent: create a draft account (wizard step 1-4 submit).
  app.post('/api/accounts', requireRole('agent'), async (req, res) => {
    const b = req.body || {};
    const ft = FUND_TYPES[b.fundType];
    if (!ft) return res.status(400).json({ error: 'invalid_fund_type' });
    if (!b.bankName) return res.status(400).json({ error: 'bank_required' });

    const required = ['companyName', 'holderName', 'accountNumber', 'ifsc'];
    const missing = required.filter((k) => !String(b[k] || '').trim());
    if (missing.length) return res.status(400).json({ error: 'missing_fields', fields: missing });

    const id = await store.insert('accounts', {
      agent_id: req.user.id,
      fund_type: b.fundType,
      fund_rate: ft.rate,
      bank_category: b.bankCategory || '',
      bank_name: b.bankName,
      agent_code: b.agentCode || req.user.agent_code || '',
      company_name: b.companyName,
      holder_name: b.holderName,
      bank_limit: b.bankLimit || '',
      account_number: b.accountNumber,
      ifsc: b.ifsc,
      branch_address: b.branchAddress || '',
      corporate_id: b.corporateId || '',
      login_user_id: b.loginUserId || '',
      txn_password: b.txnPassword || '',
      linked_email: b.linkedEmail || '',
      email_password: b.emailPassword || '',
      status: 'draft',
      test_status: 'none',
      admin_note: '',
      created_at: now(),
      updated_at: now(),
    });
    res.json({ ok: true, id });
  });

  // Agent: final submit after documents + video are uploaded.
  app.post('/api/accounts/:id/submit', requireRole('agent'), async (req, res) => {
    const a = await store.findOne('accounts', { id: req.params.id, agent_id: req.user.id });
    if (!a) return res.status(404).json({ error: 'not_found' });

    const files = await store.findAll('files', { account_id: a.id });
    const hasVideo = files.some((f) => f.kind === 'video');
    const docCount = files.filter((f) => f.kind === 'document').length;
    if (docCount < 1) return res.status(400).json({ error: 'documents_required' });
    if (!hasVideo) return res.status(400).json({ error: 'video_required' });

    await store.update('accounts', { id: a.id }, { status: 'pending', updated_at: now() });
    await notify(req.user.id, 'submitted', 'Account submitted',
      `${a.bank_name} — under review.`);
    res.json({ ok: true });
  });

  // Agent: own account history.
  app.get('/api/accounts', requireRole('agent'), async (req, res) => {
    const rows = await store.findAll('accounts', { agent_id: req.user.id }, 'created_at desc');
    res.json(rows.map(shape));
  });

  app.get('/api/accounts/:id', requireRole(), async (req, res) => {
    const where = req.user.role === 'admin'
      ? { id: req.params.id }
      : { id: req.params.id, agent_id: req.user.id };
    const a = await store.findOne('accounts', where);
    if (!a) return res.status(404).json({ error: 'not_found' });
    const files = await store.findAll('files', { account_id: a.id }, 'created_at asc');
    res.json({
      account: shape(a),
      files: files.map((f) => ({
        id: f.id, kind: f.kind, slot: f.slot, filename: f.filename,
        mimetype: f.mimetype, size: Number(f.size), seq: Number(f.seq || 0),
        createdAt: Number(f.created_at),
      })),
    });
  });

  // Agent: notifications.
  app.get('/api/notifications', requireRole('agent'), async (req, res) => {
    const rows = await store.findAll('notifications', { agent_id: req.user.id }, 'created_at desc', 60);
    res.json(rows.map((n) => ({
      id: n.id, type: n.type, title: n.title, body: n.body,
      seen: !!Number(n.seen), createdAt: Number(n.created_at),
    })));
  });

  app.post('/api/notifications/seen', requireRole('agent'), async (req, res) => {
    await store.update('notifications', { agent_id: req.user.id, seen: 0 }, { seen: 1 });
    res.json({ ok: true });
  });

  // Agent home summary (auto-refreshed by the client).
  app.get('/api/summary', requireRole('agent'), async (req, res) => {
    const rows = await store.findAll('accounts', { agent_id: req.user.id });
    const u = await store.findOne('users', { id: req.user.id });
    const by = (s) => rows.filter((r) => r.status === s).length;
    res.json({
      balance: Number(u.balance || 0),
      commission: Number(u.commission || 0),
      total: rows.length,
      approved: by('approved'),
      pending: by('pending'),
      rejected: by('rejected'),
      unseen: await store.count('notifications', { agent_id: req.user.id, seen: 0 }),
      hasTesting: rows.some((r) => r.status === 'approved'),
      serverTime: now(),
    });
  });
};

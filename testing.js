const notify = require('../notify');
const { upload } = require('./files');

module.exports = ({ app, store, requireRole, getSetting, now }) => {
  async function timers() {
    return {
      first: parseInt((await getSetting('first_test_minutes')) || '10', 10) * 60 * 1000,
      gap: parseInt((await getSetting('test_interval_minutes')) || '5', 10) * 60 * 1000,
    };
  }

  const shapeRound = (r) => ({
    id: r.id,
    seq: Number(r.seq),
    fileId: r.file_id || null,
    opensAt: Number(r.opens_at),
    uploadedAt: r.uploaded_at ? Number(r.uploaded_at) : null,
    done: !!r.file_id,
  });

  async function buildState(account) {
    const t = await timers();
    const rounds = await store.findAll('test_rounds', { account_id: account.id }, 'seq asc');
    const open = rounds.find((r) => !r.file_id) || null;
    const finished = account.test_status === 'success' || account.test_status === 'fail';
    return {
      accountId: account.id,
      bankName: account.bank_name,
      accountNumber: account.account_number,
      testStatus: account.test_status,
      finished,
      started: rounds.length > 0,
      intervalMinutes: t.gap / 60000,
      firstMinutes: t.first / 60000,
      rounds: rounds.map(shapeRound),
      completedCount: rounds.filter((r) => r.file_id).length,
      current: open && !finished
        ? { ...shapeRound(open), unlocked: now() >= Number(open.opens_at) }
        : null,
      serverTime: now(),
    };
  }

  // Agent: list approved accounts eligible for testing.
  app.get('/api/testing', requireRole('agent'), async (req, res) => {
    const accounts = await store.findAll('accounts',
      { agent_id: req.user.id, status: 'approved' }, 'updated_at desc');
    const out = [];
    for (const a of accounts) out.push(await buildState(a));
    res.json(out);
  });

  app.get('/api/testing/:accountId', requireRole('agent'), async (req, res) => {
    const a = await store.findOne('accounts',
      { id: req.params.accountId, agent_id: req.user.id, status: 'approved' });
    if (!a) return res.status(404).json({ error: 'not_found_or_not_approved' });
    res.json(await buildState(a));
  });

  // Agent: start testing — opens round 1 after the first timer window.
  app.post('/api/testing/:accountId/start', requireRole('agent'), async (req, res) => {
    const a = await store.findOne('accounts',
      { id: req.params.accountId, agent_id: req.user.id, status: 'approved' });
    if (!a) return res.status(404).json({ error: 'not_found_or_not_approved' });

    const existing = await store.count('test_rounds', { account_id: a.id });
    if (existing > 0) return res.json(await buildState(a));

    const t = await timers();
    await store.insert('test_rounds', {
      account_id: a.id, agent_id: req.user.id, seq: 1,
      file_id: null, opens_at: now() + t.first, uploaded_at: null, created_at: now(),
    });
    await store.update('accounts', { id: a.id },
      { test_status: 'in_progress', updated_at: now() });
    const fresh = await store.findOne('accounts', { id: a.id });
    res.json(await buildState(fresh));
  });

  // Agent: upload the screenshot for the currently open round.
  app.post('/api/testing/:accountId/screenshot', requireRole('agent'),
    upload.single('file'), async (req, res) => {
      const a = await store.findOne('accounts',
        { id: req.params.accountId, agent_id: req.user.id, status: 'approved' });
      if (!a) return res.status(404).json({ error: 'not_found_or_not_approved' });
      if (a.test_status === 'success' || a.test_status === 'fail') {
        return res.status(400).json({ error: 'testing_closed' });
      }
      if (!req.file) return res.status(400).json({ error: 'no_file' });

      const rounds = await store.findAll('test_rounds', { account_id: a.id }, 'seq asc');
      const open = rounds.find((r) => !r.file_id);
      if (!open) return res.status(400).json({ error: 'no_open_round' });
      if (now() < Number(open.opens_at)) {
        return res.status(400).json({
          error: 'round_locked',
          waitMs: Number(open.opens_at) - now(),
        });
      }

      const fileId = await store.insert('files', {
        account_id: a.id, agent_id: req.user.id, kind: 'screenshot',
        slot: `round_${open.seq}`, filename: req.file.originalname,
        mimetype: req.file.mimetype, size: req.file.size, seq: Number(open.seq),
        created_at: now(),
      });
      await store.saveBlob(fileId, req.file.buffer);
      await store.update('test_rounds', { id: open.id },
        { file_id: fileId, uploaded_at: now() });

      // Immediately open the next round with its own countdown.
      const t = await timers();
      await store.insert('test_rounds', {
        account_id: a.id, agent_id: req.user.id, seq: Number(open.seq) + 1,
        file_id: null, opens_at: now() + t.gap, uploaded_at: null, created_at: now(),
      });

      const fresh = await store.findOne('accounts', { id: a.id });
      res.json(await buildState(fresh));
    });

  /* ------------------------------------------------------------ admin ---- */

  app.get('/api/admin/testing', requireRole('admin'), async (req, res) => {
    const accounts = await store.findAll('accounts', { status: 'approved' }, 'updated_at desc');
    const out = [];
    for (const a of accounts) {
      const rounds = await store.findAll('test_rounds', { account_id: a.id }, 'seq asc');
      const agent = await store.findOne('users', { id: a.agent_id });
      out.push({
        accountId: a.id,
        agentName: agent ? agent.name : '',
        agentCode: a.agent_code,
        bankName: a.bank_name,
        accountNumber: a.account_number,
        testStatus: a.test_status,
        shots: rounds.filter((r) => r.file_id).map((r) => ({
          seq: Number(r.seq), fileId: r.file_id,
          uploadedAt: Number(r.uploaded_at),
          url: `/api/files/${r.file_id}`,
        })),
      });
    }
    res.json(out);
  });

  app.post('/api/admin/testing/:accountId/result', requireRole('admin'), async (req, res) => {
    const allowed = ['success', 'fail', 'reopen'];
    if (!allowed.includes(req.body.result)) return res.status(400).json({ error: 'invalid_result' });
    const a = await store.findOne('accounts', { id: req.params.accountId });
    if (!a) return res.status(404).json({ error: 'not_found' });

    // Reopen: clear the verdict and hand the agent a fresh screenshot slot.
    if (req.body.result === 'reopen') {
      const t = await timers();
      const rounds = await store.findAll('test_rounds', { account_id: a.id }, 'seq desc');
      const pending = rounds.find((r) => !r.file_id);
      if (!pending) {
        const nextSeq = rounds.length ? Number(rounds[0].seq) + 1 : 1;
        await store.insert('test_rounds', {
          account_id: a.id, agent_id: a.agent_id, seq: nextSeq,
          file_id: null, opens_at: now() + t.gap, uploaded_at: null, created_at: now(),
        });
      }
      await store.update('accounts', { id: a.id },
        { test_status: 'in_progress', admin_note: req.body.note || '', updated_at: now() });
      await notify(a.agent_id, 'pending', 'Testing reopened',
        `${a.bank_name} • ${a.account_number} — please continue uploading screenshots.`);
      return res.json({ ok: true });
    }

    const result = req.body.result;
    await store.update('accounts', { id: a.id },
      { test_status: result, admin_note: req.body.note || '', updated_at: now() });
    await notify(a.agent_id, result === 'success' ? 'test_success' : 'test_fail',
      result === 'success' ? 'Testing successful' : 'Testing failed',
      `${a.bank_name} • ${a.account_number}${req.body.note ? ' — ' + req.body.note : ''}`);
    res.json({ ok: true });
  });
};

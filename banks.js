module.exports = ({ app, store, requireRole }) => {
  // Agent + admin: read the live bank list, grouped by category.
  app.get('/api/banks', requireRole(), async (req, res) => {
    const onlyActive = req.user.role !== 'admin';
    const rows = await store.findAll('banks', onlyActive ? { active: 1 } : undefined, 'sort_order asc');
    const groups = {};
    rows.forEach((b) => {
      if (!groups[b.category]) groups[b.category] = [];
      groups[b.category].push({ id: b.id, name: b.name, active: !!Number(b.active) });
    });
    res.json({ categories: Object.keys(groups), groups });
  });

  // Admin: live edit.
  app.post('/api/admin/banks', requireRole('admin'), async (req, res) => {
    const { category, name } = req.body || {};
    if (!category || !name) return res.status(400).json({ error: 'missing_fields' });
    const peers = await store.findAll('banks', { category });
    const id = await store.insert('banks', {
      category: String(category).trim(),
      name: String(name).trim(),
      sort_order: peers.length,
      active: 1,
    });
    res.json({ ok: true, id });
  });

  app.put('/api/admin/banks/:id', requireRole('admin'), async (req, res) => {
    const patch = {};
    if (req.body.name !== undefined) patch.name = String(req.body.name).trim();
    if (req.body.category !== undefined) patch.category = String(req.body.category).trim();
    if (req.body.active !== undefined) patch.active = req.body.active ? 1 : 0;
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'nothing_to_update' });
    await store.update('banks', { id: req.params.id }, patch);
    res.json({ ok: true });
  });

  app.delete('/api/admin/banks/:id', requireRole('admin'), async (req, res) => {
    await store.remove('banks', { id: req.params.id });
    res.json({ ok: true });
  });

  app.post('/api/admin/banks/category/rename', requireRole('admin'), async (req, res) => {
    const { from, to } = req.body || {};
    if (!from || !to) return res.status(400).json({ error: 'missing_fields' });
    await store.update('banks', { category: from }, { category: String(to).trim() });
    res.json({ ok: true });
  });

  app.delete('/api/admin/banks/category/:name', requireRole('admin'), async (req, res) => {
    await store.remove('banks', { category: req.params.name });
    res.json({ ok: true });
  });
};

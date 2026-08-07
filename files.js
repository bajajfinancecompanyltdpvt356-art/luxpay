const multer = require('multer');

// Per-file upload ceiling. Kept well clear of the 1 GB runtime memory budget
// because memoryStorage buffers the whole file in RAM before it is chunked
// into the database — an oversized single upload would OOM the server.
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '200', 10);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
});

const DOC_SLOTS = [
  'aadhaar_front', 'aadhaar_back',
  'pan_front', 'pan_back',
  'atm_front', 'atm_back',
  'cheque_front', 'cheque_back',
];

module.exports = ({ app, store, requireRole, setSetting, getSetting, now }) => {
  async function saveFile(meta, buffer) {
    const id = await store.insert('files', { ...meta, size: buffer.length, created_at: now() });
    await store.saveBlob(id, buffer);
    return id;
  }

  async function sendFile(res, f, asDownload) {
    const buf = await store.readBlob(f.id);
    if (!buf) return res.status(404).json({ error: 'blob_missing' });
    res.setHeader('Content-Type', f.mimetype || 'application/octet-stream');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Content-Disposition',
      `${asDownload ? 'attachment' : 'inline'}; filename="${(f.filename || 'file').replace(/"/g, '')}"`);
    res.end(buf);
  }

  app.get('/api/doc-slots', (req, res) => res.json(DOC_SLOTS));

  /* ----------------------------------------- agent: account documents ---- */

  app.post('/api/accounts/:id/documents', requireRole('agent'),
    upload.single('file'), async (req, res) => {
      const a = await store.findOne('accounts', { id: req.params.id, agent_id: req.user.id });
      if (!a) return res.status(404).json({ error: 'not_found' });
      if (!req.file) return res.status(400).json({ error: 'no_file' });
      const slot = String(req.body.slot || '');
      if (!DOC_SLOTS.includes(slot)) return res.status(400).json({ error: 'invalid_slot' });

      // Replace any previous upload in the same slot.
      const old = await store.findAll('files', { account_id: a.id, kind: 'document', slot });
      for (const o of old) { await store.deleteBlob(o.id); await store.remove('files', { id: o.id }); }

      const id = await saveFile({
        account_id: a.id, agent_id: req.user.id, kind: 'document', slot,
        filename: req.file.originalname, mimetype: req.file.mimetype, seq: 0,
      }, req.file.buffer);
      res.json({ ok: true, id, slot });
    });

  /* ------------------------------------------------ agent: KYC video ---- */

  app.post('/api/accounts/:id/video', requireRole('agent'),
    upload.single('file'), async (req, res) => {
      const a = await store.findOne('accounts', { id: req.params.id, agent_id: req.user.id });
      if (!a) return res.status(404).json({ error: 'not_found' });
      if (!req.file) return res.status(400).json({ error: 'no_file' });

      const old = await store.findAll('files', { account_id: a.id, kind: 'video' });
      for (const o of old) { await store.deleteBlob(o.id); await store.remove('files', { id: o.id }); }

      const id = await saveFile({
        account_id: a.id, agent_id: req.user.id, kind: 'video', slot: 'kyc_video',
        filename: req.file.originalname, mimetype: req.file.mimetype, seq: 0,
      }, req.file.buffer);
      res.json({ ok: true, id });
    });

  /* -------------------------------------------------------- downloads ---- */

  app.get('/api/files/:id', requireRole(), async (req, res) => {
    const f = await store.findOne('files', { id: req.params.id });
    if (!f) return res.status(404).json({ error: 'not_found' });
    const mine = Number(f.agent_id) === req.user.id;
    if (req.user.role !== 'admin' && !mine && f.kind !== 'apk') {
      return res.status(403).json({ error: 'forbidden' });
    }
    await sendFile(res, f, req.query.download === '1');
  });

  /* -------------------------------------------------------- admin APK ---- */

  app.post('/api/admin/apk', requireRole('admin'),
    upload.single('file'), async (req, res) => {
      if (!req.file) return res.status(400).json({ error: 'no_file' });

      // Drop the previous APK so replacing does not leave orphaned blobs.
      const prev = await getSetting('apk_file_id');
      if (prev) {
        await store.deleteBlob(prev);
        await store.remove('files', { id: prev });
      }

      // Always store the Android package mime type — browsers commonly send
      // application/octet-stream for .apk, which makes some phones refuse it.
      const id = await saveFile({
        account_id: null, agent_id: null, kind: 'apk', slot: 'testing_apk',
        filename: req.file.originalname,
        mimetype: 'application/vnd.android.package-archive',
        seq: 0,
      }, req.file.buffer);
      await setSetting('apk_file_id', id);
      await setSetting('apk_version', req.body.version || '');
      res.json({ ok: true, id });
    });

  // Current testing APK metadata — visible to approved agents and admin.
  app.get('/api/apk', requireRole(), async (req, res) => {
    const id = await getSetting('apk_file_id');
    if (!id) return res.json({ available: false });
    const f = await store.findOne('files', { id });
    if (!f) return res.json({ available: false });
    res.json({
      available: true,
      id: f.id,
      filename: f.filename,
      size: Number(f.size),
      version: await getSetting('apk_version'),
      uploadedAt: Number(f.created_at),
      url: `/api/files/${f.id}?download=1`,
    });
  });

  app.delete('/api/admin/apk', requireRole('admin'), async (req, res) => {
    const id = await getSetting('apk_file_id');
    if (id) {
      await store.deleteBlob(id);
      await store.remove('files', { id });
      await setSetting('apk_file_id', '');
    }
    res.json({ ok: true });
  });

  /* ------------------------- admin: bulk view of an account's files ---- */

  app.get('/api/admin/accounts/:id/files', requireRole('admin'), async (req, res) => {
    const files = await store.findAll('files', { account_id: req.params.id }, 'created_at asc');
    res.json(files.map((f) => ({
      id: f.id, kind: f.kind, slot: f.slot, filename: f.filename,
      mimetype: f.mimetype, size: Number(f.size), seq: Number(f.seq || 0),
      createdAt: Number(f.created_at),
      url: `/api/files/${f.id}`,
      downloadUrl: `/api/files/${f.id}?download=1`,
    })));
  });

};

module.exports.DOC_SLOTS = DOC_SLOTS;
module.exports.upload = upload;

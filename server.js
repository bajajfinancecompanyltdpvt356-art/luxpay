const express = require('express');
const path = require('path');
const crypto = require('crypto');

const useMysql = !!process.env.DATABASE_URL;
const store = useMysql ? require('./store-mysql') : require('./store-json');
const seedBanks = require('./seed-banks');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

/* --------------------------------------------------------- asset cache ----
 * The edge in front of the app forces max-age=14400 on css/js no matter what
 * the origin sends, so a deploy could leave agents on stale scripts for four
 * hours. HTML is never cached (it is served as DYNAMIC), so the shell pages
 * get their asset URLs rewritten with a build stamp: /css/theme.css?v=<hash>.
 * A new deploy changes the hash, which is a new URL, which cannot be a cache
 * hit. Unchanged assets keep their URL and stay cached.
 * ------------------------------------------------------------------------ */

const ASSET_VERSION = (() => {
  const files = ['css/theme.css', 'js/agent.js', 'js/admin.js', 'js/common.js', 'js/i18n.js'];
  const h = crypto.createHash('sha1');
  for (const f of files) {
    try { h.update(require('fs').readFileSync(path.join(PUBLIC_DIR, f))); } catch (e) { /* optional */ }
  }
  return h.digest('hex').slice(0, 10);
})();

app.use(express.static(PUBLIC_DIR, {
  etag: true,
  // Let "/" fall through to the page handler below so the login shell gets
  // its asset URLs stamped too, instead of being served as a bare index.
  index: false,
  setHeaders(res, filePath) {
    if (/\.(html|css|js)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    }
  },
}));

const now = () => Date.now();
const hash = (p) => crypto.createHash('sha256').update(String(p) + '::luxpay').digest('hex');
const token = () => crypto.randomBytes(24).toString('hex');

const DEFAULTS = {
  support_telegram: '@LuxPaySupport',
  support_telegram_url: 'https://t.me/LuxPaySupport',
  test_interval_minutes: '5',
  first_test_minutes: '10',
  brand_tagline: 'Smart • Secure • Fast',
};

async function getSetting(key) {
  const row = await store.findOne('settings', { skey: key });
  return row ? row.sval : (DEFAULTS[key] ?? null);
}

async function allSettings() {
  const rows = await store.findAll('settings');
  const out = { ...DEFAULTS };
  rows.forEach((r) => { out[r.skey] = r.sval; });
  return out;
}

async function setSetting(key, val) {
  const existing = await store.findOne('settings', { skey: key });
  if (existing) await store.update('settings', { skey: key }, { sval: String(val) });
  else await store.insert('settings', { skey: key, sval: String(val) });
}

async function bootstrap() {
  await store.init();
  await store.migrate();

  for (const [k, v] of Object.entries(DEFAULTS)) {
    if (!(await store.findOne('settings', { skey: k }))) {
      await store.insert('settings', { skey: k, sval: v });
    }
  }

  if (!(await store.findOne('users', { role: 'admin' }))) {
    await store.insert('users', {
      role: 'admin',
      user_id: 'admin',
      password: hash('Lux@Admin123'),
      name: 'Administrator',
      email: '',
      mobile: '',
      agent_code: '',
      balance: 0,
      commission: 0,
      lang: 'en',
      active: 1,
      created_at: now(),
    });
  }

  if ((await store.count('banks')) === 0) {
    for (const [category, names] of Object.entries(seedBanks)) {
      let i = 0;
      for (const name of names) {
        await store.insert('banks', { category, name, sort_order: i++, active: 1 });
      }
    }
  }
}

/* ---------------------------------------------------------------- auth ---- */

async function currentUser(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
    || req.query.token || '';
  if (!t) return null;
  const s = await store.findOne('sessions', { token: t });
  if (!s) return null;
  const u = await store.findOne('users', { id: s.user_pk });
  if (!u || !Number(u.active)) return null;
  return u;
}

function requireRole(role) {
  return async (req, res, next) => {
    const u = await currentUser(req);
    if (!u) return res.status(401).json({ error: 'unauthorized' });
    if (role && u.role !== role) return res.status(403).json({ error: 'forbidden' });
    req.user = u;
    next();
  };
}

const publicUser = (u) => ({
  id: u.id,
  role: u.role,
  userId: u.user_id,
  name: u.name,
  email: u.email,
  mobile: u.mobile,
  agentCode: u.agent_code,
  balance: Number(u.balance || 0),
  commission: Number(u.commission || 0),
  lang: u.lang || 'en',
});

app.get('/api/public/config', async (req, res) => {
  const s = await allSettings();
  res.json({
    supportTelegram: s.support_telegram,
    supportTelegramUrl: s.support_telegram_url,
    tagline: s.brand_tagline,
  });
});

app.post('/api/login', async (req, res) => {
  const { userId, password } = req.body || {};
  if (!userId || !password) return res.status(400).json({ error: 'missing_fields' });
  const u = await store.findOne('users', { user_id: String(userId).trim() });
  if (!u || u.password !== hash(password)) {
    return res.status(401).json({ error: 'invalid_credentials' });
  }
  if (!Number(u.active)) return res.status(403).json({ error: 'account_disabled' });
  const t = token();
  await store.insert('sessions', { token: t, user_pk: u.id, role: u.role, created_at: now() });
  res.json({ token: t, user: publicUser(u) });
});

app.post('/api/logout', requireRole(), async (req, res) => {
  const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  await store.remove('sessions', { token: t });
  res.json({ ok: true });
});

app.get('/api/me', requireRole(), async (req, res) => {
  const s = await allSettings();
  res.json({
    user: publicUser(req.user),
    supportTelegram: s.support_telegram,
    supportTelegramUrl: s.support_telegram_url,
  });
});

app.post('/api/me/lang', requireRole(), async (req, res) => {
  const lang = req.body.lang === 'zh' ? 'zh' : 'en';
  await store.update('users', { id: req.user.id }, { lang });
  res.json({ ok: true, lang });
});

app.post('/api/me/password', requireRole(), async (req, res) => {
  const { current, next: nextPw } = req.body || {};
  if (!nextPw || String(nextPw).length < 6) {
    return res.status(400).json({ error: 'weak_password' });
  }
  if (req.user.password !== hash(current || '')) {
    return res.status(400).json({ error: 'wrong_current_password' });
  }
  await store.update('users', { id: req.user.id }, { password: hash(nextPw) });
  res.json({ ok: true });
});

/* ------------------------------------------------------------- routes ---- */

const ctx = { app, store, requireRole, currentUser, getSetting, allSettings, setSetting, hash, now };
require('./routes/banks')(ctx);
require('./routes/accounts')(ctx);
require('./routes/files')(ctx);
require('./routes/testing')(ctx);
require('./routes/admin')(ctx);

// These bypass the static middleware, so they need the same no-cache header
// or the shell HTML keeps being served from the edge cache after a deploy.
// The local css/js references get the build stamp appended on the way out.
const fs = require('fs');
const pageCache = new Map();

function sendPage(res, file) {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html');
  let html = pageCache.get(file);
  if (!html) {
    html = fs.readFileSync(path.join(PUBLIC_DIR, file), 'utf8')
      .replace(/(href|src)="(\/(?:css|js)\/[^"?]+)"/g, `$1="$2?v=${ASSET_VERSION}"`);
    pageCache.set(file, html);
  }
  res.send(html);
}

app.get('/admin', (req, res) => sendPage(res, 'admin.html'));
app.get('/app', (req, res) => sendPage(res, 'app.html'));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not_found' });
  sendPage(res, 'index.html');
});

app.use((err, req, res, _next) => {
  console.error('[error]', err.message);
  // Multer size rejection — tell the agent what the limit actually is.
  if (err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({
      error: 'file_too_large',
      maxMb: parseInt(process.env.MAX_UPLOAD_MB || '200', 10),
    });
  }
  res.status(err.status || 500).json({ error: err.code || 'server_error', message: err.message });
});

bootstrap()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () =>
      console.log(`LUX PAY listening on 0.0.0.0:${PORT} [${store.kind}]`));
  })
  .catch((e) => {
    console.error('bootstrap failed:', e);
    process.exit(1);
  });

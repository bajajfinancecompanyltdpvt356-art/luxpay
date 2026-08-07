/**
 * Local development driver: file-backed JSON store.
 * Implements the same primitive API as store-mysql.js so the app runs
 * identically with or without a hosted database.
 */
const fs = require('fs');
const path = require('path');

const DIR = process.env.LOCAL_DATA_DIR || path.join(__dirname, '..', '.data');
const FILE = path.join(DIR, 'db.json');
const BLOBS = path.join(DIR, 'blobs');

let db = { _seq: {}, tables: {} };
let saveTimer = null;

function load() {
  fs.mkdirSync(BLOBS, { recursive: true });
  if (fs.existsSync(FILE)) {
    try { db = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { /* fresh */ }
  }
  if (!db.tables) db.tables = {};
  if (!db._seq) db._seq = {};
}

function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  fs.mkdirSync(BLOBS, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(db));
}

function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flush(); }, 40);
}

// Writes are debounced, so a pending batch must be flushed before exit or the
// most recent changes are lost.
let flushed = false;
function flushOnce() {
  if (flushed) return;
  flushed = true;
  try { flush(); } catch (e) { /* nothing useful to do while exiting */ }
}
process.on('exit', flushOnce);
['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.on(sig, () => { flushOnce(); process.exit(0); });
});

function tbl(name) {
  if (!db.tables[name]) db.tables[name] = [];
  return db.tables[name];
}

function match(row, where) {
  return Object.entries(where || {}).every(([k, v]) => {
    if (v === undefined) return true;
    if (Array.isArray(v)) return v.includes(row[k]);
    return String(row[k]) === String(v);
  });
}

function sortRows(rows, order) {
  if (!order) return rows;
  const [col, dir] = order.split(/\s+/);
  const sign = (dir || 'asc').toLowerCase() === 'desc' ? -1 : 1;
  return rows.slice().sort((a, b) => {
    const x = a[col], y = b[col];
    if (x === y) return (a.id - b.id) * sign;
    if (x === null || x === undefined) return 1;
    if (y === null || y === undefined) return -1;
    return (x > y ? 1 : -1) * sign;
  });
}

module.exports = {
  kind: 'json',

  async init() { load(); },

  async insert(table, obj) {
    const rows = tbl(table);
    db._seq[table] = (db._seq[table] || 0) + 1;
    const row = { id: db._seq[table], ...obj };
    rows.push(row);
    persist();
    return row.id;
  },

  async findAll(table, where, order, limit) {
    let rows = tbl(table).filter((r) => match(r, where));
    rows = sortRows(rows, order);
    if (limit) rows = rows.slice(0, limit);
    return rows.map((r) => ({ ...r }));
  },

  async findOne(table, where) {
    const r = tbl(table).find((x) => match(x, where));
    return r ? { ...r } : null;
  },

  async update(table, where, patch) {
    let n = 0;
    tbl(table).forEach((r) => {
      if (match(r, where)) { Object.assign(r, patch); n++; }
    });
    persist();
    return n;
  },

  async remove(table, where) {
    const rows = tbl(table);
    const keep = rows.filter((r) => !match(r, where));
    const n = rows.length - keep.length;
    db.tables[table] = keep;
    persist();
    return n;
  },

  async count(table, where) {
    return tbl(table).filter((r) => match(r, where)).length;
  },

  async saveBlob(fileId, buffer) {
    fs.writeFileSync(path.join(BLOBS, String(fileId)), buffer);
  },

  async readBlob(fileId) {
    const p = path.join(BLOBS, String(fileId));
    return fs.existsSync(p) ? fs.readFileSync(p) : null;
  },

  async deleteBlob(fileId) {
    const p = path.join(BLOBS, String(fileId));
    if (fs.existsSync(p)) fs.unlinkSync(p);
  },

  async migrate() { load(); },
};

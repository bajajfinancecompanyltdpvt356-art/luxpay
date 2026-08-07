/**
 * Production driver: hosted MySQL-compatible database (TiDB).
 * Same primitive API as store-json.js.
 */
const mysql = require('mysql2/promise');

let pool = null;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS settings (
     id INT AUTO_INCREMENT PRIMARY KEY,
     skey VARCHAR(64) NOT NULL UNIQUE,
     sval TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS users (
     id INT AUTO_INCREMENT PRIMARY KEY,
     role VARCHAR(16) NOT NULL,
     user_id VARCHAR(64) NOT NULL UNIQUE,
     password VARCHAR(191) NOT NULL,
     name VARCHAR(191),
     email VARCHAR(191),
     mobile VARCHAR(32),
     agent_code VARCHAR(64),
     balance DECIMAL(14,2) DEFAULT 0,
     commission DECIMAL(14,2) DEFAULT 0,
     lang VARCHAR(8) DEFAULT 'en',
     active TINYINT DEFAULT 1,
     created_at BIGINT
   )`,
  `CREATE TABLE IF NOT EXISTS banks (
     id INT AUTO_INCREMENT PRIMARY KEY,
     category VARCHAR(64) NOT NULL,
     name VARCHAR(191) NOT NULL,
     sort_order INT DEFAULT 0,
     active TINYINT DEFAULT 1
   )`,
  `CREATE TABLE IF NOT EXISTS accounts (
     id INT AUTO_INCREMENT PRIMARY KEY,
     agent_id INT NOT NULL,
     fund_type VARCHAR(32),
     fund_rate VARCHAR(16),
     bank_category VARCHAR(64),
     bank_name VARCHAR(191),
     agent_code VARCHAR(64),
     company_name VARCHAR(191),
     holder_name VARCHAR(191),
     bank_limit VARCHAR(64),
     account_number VARCHAR(64),
     ifsc VARCHAR(32),
     branch_address TEXT,
     corporate_id VARCHAR(191),
     login_user_id VARCHAR(191),
     txn_password VARCHAR(191),
     linked_email VARCHAR(191),
     email_password VARCHAR(191),
     status VARCHAR(24) DEFAULT 'pending',
     test_status VARCHAR(24) DEFAULT 'none',
     admin_note TEXT,
     created_at BIGINT,
     updated_at BIGINT
   )`,
  `CREATE TABLE IF NOT EXISTS files (
     id INT AUTO_INCREMENT PRIMARY KEY,
     account_id INT,
     agent_id INT,
     kind VARCHAR(48),
     slot VARCHAR(48),
     filename VARCHAR(255),
     mimetype VARCHAR(128),
     size INT,
     seq INT DEFAULT 0,
     created_at BIGINT
   )`,
  `CREATE TABLE IF NOT EXISTS blobs (
     file_id INT NOT NULL,
     idx INT NOT NULL,
     chunk LONGBLOB,
     PRIMARY KEY (file_id, idx)
   )`,
  `CREATE TABLE IF NOT EXISTS notifications (
     id INT AUTO_INCREMENT PRIMARY KEY,
     agent_id INT,
     type VARCHAR(32),
     title VARCHAR(191),
     body TEXT,
     seen TINYINT DEFAULT 0,
     created_at BIGINT
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     id INT AUTO_INCREMENT PRIMARY KEY,
     token VARCHAR(80) NOT NULL UNIQUE,
     user_pk INT NOT NULL,
     role VARCHAR(16),
     created_at BIGINT
   )`,
  `CREATE TABLE IF NOT EXISTS test_rounds (
     id INT AUTO_INCREMENT PRIMARY KEY,
     account_id INT NOT NULL,
     agent_id INT NOT NULL,
     seq INT NOT NULL,
     file_id INT,
     opens_at BIGINT,
     uploaded_at BIGINT,
     created_at BIGINT
   )`,
];

function ident(s) {
  if (!/^[a-zA-Z0-9_]+$/.test(s)) throw new Error('bad identifier: ' + s);
  return '`' + s + '`';
}

function buildWhere(where) {
  const parts = [];
  const vals = [];
  Object.entries(where || {}).forEach(([k, v]) => {
    if (v === undefined) return;
    if (Array.isArray(v)) {
      if (!v.length) { parts.push('1=0'); return; }
      parts.push(`${ident(k)} IN (${v.map(() => '?').join(',')})`);
      vals.push(...v);
    } else if (v === null) {
      parts.push(`${ident(k)} IS NULL`);
    } else {
      parts.push(`${ident(k)} = ?`);
      vals.push(v);
    }
  });
  return { sql: parts.length ? ' WHERE ' + parts.join(' AND ') : '', vals };
}

function buildOrder(order) {
  if (!order) return '';
  const [col, dir] = order.split(/\s+/);
  const d = (dir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  return ` ORDER BY ${ident(col)} ${d}`;
}

module.exports = {
  kind: 'mysql',

  async init() {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is required');
    pool = mysql.createPool(url);
  },

  async migrate() {
    for (const stmt of SCHEMA) await pool.query(stmt);
  },

  async insert(table, obj) {
    const keys = Object.keys(obj);
    const sql = `INSERT INTO ${ident(table)} (${keys.map(ident).join(',')})
                 VALUES (${keys.map(() => '?').join(',')})`;
    const [res] = await pool.execute(sql, keys.map((k) => obj[k]));
    return res.insertId;
  },

  async findAll(table, where, order, limit) {
    const w = buildWhere(where);
    let sql = `SELECT * FROM ${ident(table)}${w.sql}${buildOrder(order)}`;
    if (limit) sql += ` LIMIT ${parseInt(limit, 10)}`;
    const [rows] = await pool.execute(sql, w.vals);
    return rows;
  },

  async findOne(table, where) {
    const rows = await this.findAll(table, where, null, 1);
    return rows[0] || null;
  },

  async update(table, where, patch) {
    const keys = Object.keys(patch);
    if (!keys.length) return 0;
    const w = buildWhere(where);
    const sql = `UPDATE ${ident(table)} SET ${keys.map((k) => `${ident(k)} = ?`).join(', ')}${w.sql}`;
    const [res] = await pool.execute(sql, [...keys.map((k) => patch[k]), ...w.vals]);
    return res.affectedRows;
  },

  async remove(table, where) {
    const w = buildWhere(where);
    const [res] = await pool.execute(`DELETE FROM ${ident(table)}${w.sql}`, w.vals);
    return res.affectedRows;
  },

  async count(table, where) {
    const w = buildWhere(where);
    const [rows] = await pool.execute(
      `SELECT COUNT(*) AS c FROM ${ident(table)}${w.sql}`, w.vals);
    return Number(rows[0].c);
  },

  // Stored in chunks so large videos / APKs stay under the max packet size.
  async saveBlob(fileId, buffer) {
    const CHUNK = 900 * 1024;
    await pool.execute('DELETE FROM blobs WHERE file_id = ?', [fileId]);
    for (let i = 0, idx = 0; i < buffer.length; i += CHUNK, idx++) {
      await pool.execute('INSERT INTO blobs (file_id, idx, chunk) VALUES (?, ?, ?)',
        [fileId, idx, buffer.subarray(i, i + CHUNK)]);
    }
  },

  async readBlob(fileId) {
    const [rows] = await pool.execute(
      'SELECT chunk FROM blobs WHERE file_id = ? ORDER BY idx ASC', [fileId]);
    if (!rows.length) return null;
    return Buffer.concat(rows.map((r) => r.chunk));
  },

  async deleteBlob(fileId) {
    await pool.execute('DELETE FROM blobs WHERE file_id = ?', [fileId]);
  },
};

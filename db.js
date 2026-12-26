const crypto = require('node:crypto');
const path = require('node:path');

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, originalHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

function toPgPlaceholders(sql) {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function createSqliteAdapter(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL,
      department TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('employee', 'admin')),
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS password_resets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      otp_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_code TEXT UNIQUE NOT NULL,
      employee_id INTEGER NOT NULL REFERENCES users(id),
      employee_name TEXT NOT NULL,
      department TEXT NOT NULL,
      category TEXT NOT NULL,
      priority TEXT NOT NULL CHECK(priority IN ('Low', 'Medium', 'High', 'Critical')),
      sla_target TEXT NOT NULL DEFAULT 'Within 24 Hours',
      contact_email TEXT NOT NULL DEFAULT '',
      contact_phone TEXT NOT NULL DEFAULT '',
      contact_preference TEXT NOT NULL DEFAULT 'In-App',
      subject TEXT NOT NULL,
      description TEXT NOT NULL,
      attachment_name TEXT NOT NULL DEFAULT '',
      attachment_mime TEXT NOT NULL DEFAULT '',
      attachment_path TEXT NOT NULL DEFAULT '',
      attachment_data BLOB,
      status TEXT NOT NULL DEFAULT 'Open' CHECK(status IN ('Open', 'In Progress', 'Resolved', 'Closed')),
      admin_notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ticket_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      author_id INTEGER NOT NULL REFERENCES users(id),
      author_name TEXT NOT NULL,
      author_role TEXT NOT NULL CHECK(author_role IN ('employee', 'admin')),
      message TEXT NOT NULL,
      inbound_message_id TEXT DEFAULT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS email_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ticket_id INTEGER REFERENCES tickets(id),
      recipient_email TEXT NOT NULL,
      recipient_role TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      delivery_status TEXT NOT NULL,
      error_message TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  const userCols = db.prepare("PRAGMA table_info('users')").all().map((c) => c.name);
  if (!userCols.includes('email')) db.exec("ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT ''");
  if (!userCols.includes('is_active')) db.exec('ALTER TABLE users ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1');

  const ticketCols = db.prepare("PRAGMA table_info('tickets')").all().map((c) => c.name);
  if (!ticketCols.includes('sla_target')) db.exec("ALTER TABLE tickets ADD COLUMN sla_target TEXT NOT NULL DEFAULT 'Within 24 Hours'");
  if (!ticketCols.includes('contact_email')) db.exec("ALTER TABLE tickets ADD COLUMN contact_email TEXT NOT NULL DEFAULT ''");
  if (!ticketCols.includes('contact_phone')) db.exec("ALTER TABLE tickets ADD COLUMN contact_phone TEXT NOT NULL DEFAULT ''");
  if (!ticketCols.includes('contact_preference')) db.exec("ALTER TABLE tickets ADD COLUMN contact_preference TEXT NOT NULL DEFAULT 'In-App'");
  if (!ticketCols.includes('attachment_name')) db.exec("ALTER TABLE tickets ADD COLUMN attachment_name TEXT NOT NULL DEFAULT ''");
  if (!ticketCols.includes('attachment_mime')) db.exec("ALTER TABLE tickets ADD COLUMN attachment_mime TEXT NOT NULL DEFAULT ''");
  if (!ticketCols.includes('attachment_path')) db.exec("ALTER TABLE tickets ADD COLUMN attachment_path TEXT NOT NULL DEFAULT ''");
  if (!ticketCols.includes('attachment_data')) db.exec('ALTER TABLE tickets ADD COLUMN attachment_data BLOB');

  const commentCols = db.prepare("PRAGMA table_info('ticket_comments')").all().map((c) => c.name);
  if (!commentCols.includes('inbound_message_id')) {
    db.exec('ALTER TABLE ticket_comments ADD COLUMN inbound_message_id TEXT DEFAULT NULL');
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
    CREATE INDEX IF NOT EXISTS idx_password_resets_user_id ON password_resets(user_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_employee_id ON tickets(employee_id);
    CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
    CREATE INDEX IF NOT EXISTS idx_tickets_priority ON tickets(priority);
    CREATE INDEX IF NOT EXISTS idx_tickets_category ON tickets(category);
    CREATE INDEX IF NOT EXISTS idx_ticket_comments_ticket_id ON ticket_comments(ticket_id);
    CREATE INDEX IF NOT EXISTS idx_ticket_comments_inbound_msg_id ON ticket_comments(inbound_message_id);
    CREATE INDEX IF NOT EXISTS idx_email_logs_ticket_id ON email_logs(ticket_id);
  `);

  let sqliteInitPromise = null;
  const adapter = {
    dialect: 'sqlite',
    async ensureInitialized() {
      if (!sqliteInitPromise) {
        sqliteInitPromise = seedUsers(adapter).catch((err) => {
          sqliteInitPromise = null;
          throw err;
        });
      }
      return sqliteInitPromise;
    },
    async get(sql, params = []) {
      return db.prepare(sql).get(...params) || null;
    },
    async all(sql, params = []) {
      return db.prepare(sql).all(...params);
    },
    async run(sql, params = []) {
      const info = db.prepare(sql).run(...params);
      return { lastInsertRowid: Number(info.lastInsertRowid || 0), changes: Number(info.changes || 0) };
    },
    async insertReturningId(sql, params = []) {
      const info = db.prepare(sql).run(...params);
      return Number(info.lastInsertRowid);
    },
    async close() {
      db.close();
    },
  };

  return adapter;
}

function createPgAdapter(connectionString) {
  const { Pool } = require('pg');
  const needsSsl = !connectionString.includes('localhost') && !connectionString.includes('127.0.0.1');
  const pool = new Pool({
    connectionString,
    ssl: needsSsl ? { rejectUnauthorized: false } : false,
  });

  let initPromise = null;

  const adapter = {
    dialect: 'postgres',
    async ensureInitialized() {
      if (!initPromise) {
        initPromise = (async () => {
          await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
              id SERIAL PRIMARY KEY,
              username TEXT UNIQUE NOT NULL,
              email TEXT NOT NULL DEFAULT '',
              password_hash TEXT NOT NULL,
              full_name TEXT NOT NULL,
              department TEXT NOT NULL,
              role TEXT NOT NULL CHECK(role IN ('employee', 'admin')),
              is_active INTEGER NOT NULL DEFAULT 1,
              created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS app_settings (
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS password_resets (
              id SERIAL PRIMARY KEY,
              user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
              otp_hash TEXT NOT NULL,
              expires_at TEXT NOT NULL,
              created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS tickets (
              id SERIAL PRIMARY KEY,
              ticket_code TEXT UNIQUE NOT NULL,
              employee_id INTEGER NOT NULL REFERENCES users(id),
              employee_name TEXT NOT NULL,
              department TEXT NOT NULL,
              category TEXT NOT NULL,
              priority TEXT NOT NULL CHECK(priority IN ('Low', 'Medium', 'High', 'Critical')),
              sla_target TEXT NOT NULL DEFAULT 'Within 24 Hours',
              contact_email TEXT NOT NULL DEFAULT '',
              contact_phone TEXT NOT NULL DEFAULT '',
              contact_preference TEXT NOT NULL DEFAULT 'In-App',
              subject TEXT NOT NULL,
              description TEXT NOT NULL,
              attachment_name TEXT NOT NULL DEFAULT '',
              attachment_mime TEXT NOT NULL DEFAULT '',
              attachment_path TEXT NOT NULL DEFAULT '',
              attachment_data BYTEA,
              status TEXT NOT NULL DEFAULT 'Open' CHECK(status IN ('Open', 'In Progress', 'Resolved', 'Closed')),
              admin_notes TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS ticket_comments (
              id SERIAL PRIMARY KEY,
              ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
              author_id INTEGER NOT NULL REFERENCES users(id),
              author_name TEXT NOT NULL,
              author_role TEXT NOT NULL CHECK(author_role IN ('employee', 'admin')),
              message TEXT NOT NULL,
              inbound_message_id TEXT DEFAULT NULL,
              created_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS email_logs (
              id SERIAL PRIMARY KEY,
              ticket_id INTEGER REFERENCES tickets(id),
              recipient_email TEXT NOT NULL,
              recipient_role TEXT NOT NULL,
              subject TEXT NOT NULL,
              body TEXT NOT NULL,
              delivery_status TEXT NOT NULL,
              error_message TEXT NOT NULL DEFAULT '',
              created_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
            CREATE INDEX IF NOT EXISTS idx_password_resets_user_id ON password_resets(user_id);
            CREATE INDEX IF NOT EXISTS idx_tickets_employee_id ON tickets(employee_id);
            CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
            CREATE INDEX IF NOT EXISTS idx_tickets_priority ON tickets(priority);
            CREATE INDEX IF NOT EXISTS idx_tickets_category ON tickets(category);
            CREATE INDEX IF NOT EXISTS idx_ticket_comments_ticket_id ON ticket_comments(ticket_id);
            CREATE INDEX IF NOT EXISTS idx_ticket_comments_inbound_msg_id ON ticket_comments(inbound_message_id);
            CREATE INDEX IF NOT EXISTS idx_email_logs_ticket_id ON email_logs(ticket_id);
          `);
          await seedUsers(adapter);
        })().catch((err) => {
          initPromise = null;
          throw err;
        });
      }
      return initPromise;
    },
    async get(sql, params = []) {
      const res = await pool.query(toPgPlaceholders(sql), params);
      return res.rows[0] || null;
    },
    async all(sql, params = []) {
      const res = await pool.query(toPgPlaceholders(sql), params);
      return res.rows;
    },
    async run(sql, params = []) {
      const res = await pool.query(toPgPlaceholders(sql), params);
      return { lastInsertRowid: 0, changes: res.rowCount || 0 };
    },
    async insertReturningId(sql, params = []) {
      const finalSql = /\bRETURNING\b/i.test(sql) ? sql : `${sql} RETURNING id`;
      const res = await pool.query(toPgPlaceholders(finalSql), params);
      return Number(res.rows[0]?.id || 0);
    },
    async close() {
      await pool.end();
    },
  };

  return adapter;
}

async function seedUsers(adapter) {
  const countRow = await adapter.get('SELECT COUNT(*) AS count FROM users');
  const userCount = Number(countRow?.count || 0);

  if (userCount === 0) {
    const now = new Date().toISOString();
    const sql = `
      INSERT INTO users (username, email, password_hash, full_name, department, role, is_active, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    `;
    await adapter.run(sql, ['employee1', 'aarav.sharma@company.internal', hashPassword('1234'), 'Aarav Sharma', 'Engineering', 'employee', now]);
    await adapter.run(sql, ['employee2', 'priya.nair@company.internal', hashPassword('1234'), 'Priya Nair', 'Operations', 'employee', now]);
    await adapter.run(sql, ['admin', 'ticketdesk60@gmail.com', hashPassword('1234'), 'System Admin', 'Administration', 'admin', now]);
  }
}

function initDatabase(dbPath) {
  const connectionString = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  const resolvedPath =
    dbPath ||
    (process.env.VERCEL ? path.join('/tmp', 'tickets.db') : path.join(__dirname, 'tickets.db'));
  if (connectionString && !resolvedPath.endsWith('.test.db') && !resolvedPath.includes('ticket-tool-')) {
    return createPgAdapter(connectionString);
  }
  return createSqliteAdapter(resolvedPath);
}

async function getOrCreateSessionSecret(adapter) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  const row = await adapter.get("SELECT value FROM app_settings WHERE key = 'session_secret'");
  if (row && row.value) return row.value;
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    await adapter.run("INSERT INTO app_settings (key, value) VALUES ('session_secret', ?)", [generated]);
  } catch {
    const existing = await adapter.get("SELECT value FROM app_settings WHERE key = 'session_secret'");
    if (existing && existing.value) return existing.value;
  }
  return generated;
}

const DEFAULT_CONFIG = {
  companyName: 'RaiseTicket',
  supportEmail: 'ticketdesk60@gmail.com',
  supportPhone: '+1 800-555-0199',
  urgentEmail: 'ticketdesk60@gmail.com',
  allowSelfRegister: 'true',
  allowedEmailDomains: '',
};

async function getAppConfig(adapter) {
  const rows = await adapter.all("SELECT key, value FROM app_settings WHERE key LIKE 'cfg_%'");
  const cfg = { ...DEFAULT_CONFIG };
  for (const r of rows) {
    const k = r.key.slice(4);
    if (k in cfg) cfg[k] = r.value;
  }
  return {
    companyName: cfg.companyName,
    supportEmail: cfg.supportEmail,
    supportPhone: cfg.supportPhone,
    urgentEmail: cfg.urgentEmail,
    allowSelfRegister: cfg.allowSelfRegister !== 'false',
    allowedEmailDomains: cfg.allowedEmailDomains,
  };
}

async function updateAppConfig(adapter, patch) {
  const allowedKeys = Object.keys(DEFAULT_CONFIG);
  for (const key of allowedKeys) {
    if (patch[key] === undefined) continue;
    const val = key === 'allowSelfRegister' ? (patch[key] ? 'true' : 'false') : String(patch[key]).trim();
    const dbKey = `cfg_${key}`;
    const existing = await adapter.get('SELECT key FROM app_settings WHERE key = ?', [dbKey]);
    if (existing) {
      await adapter.run('UPDATE app_settings SET value = ? WHERE key = ?', [val, dbKey]);
    } else {
      await adapter.run('INSERT INTO app_settings (key, value) VALUES (?, ?)', [dbKey, val]);
    }
  }
  return getAppConfig(adapter);
}

module.exports = {
  initDatabase,
  createPgAdapter,
  createSqliteAdapter,
  getOrCreateSessionSecret,
  getAppConfig,
  updateAppConfig,
  hashPassword,
  verifyPassword,
};

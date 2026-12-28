const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { URL } = require('node:url');
const {
  initDatabase,
  getOrCreateSessionSecret,
  getAppConfig,
  updateAppConfig,
  hashPassword,
  verifyPassword,
} = require('./db');
const {
  sendTicketRaisedEmails,
  sendAdminReplyEmail,
  sendStatusChangeEmail,
  sendCommentNotificationEmail,
  sendPasswordResetEmail,
} = require('./mailer');
const { processInboundReply, pollInboxOnce, startImapPoller } = require('./imapPoller');

function loadDotEnv(envPath = path.join(__dirname, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }
}

const VALID_PRIORITIES = new Set(['Low', 'Medium', 'High', 'Critical']);
const SLA_BY_PRIORITY = {
  Critical: 'Within 2 Hours',
  High: 'Within 4 Hours',
  Medium: 'Within 24 Hours',
  Low: 'Within 48 Hours',
};
const VALID_STATUSES = new Set(['Open', 'In Progress', 'Resolved', 'Closed']);
const VALID_CONTACT_PREFS = new Set(['In-App', 'Email', 'Phone']);
const VALID_CATEGORIES = new Set([
  'IT & Hardware',
  'Software & Access',
  'HR & Payroll',
  'Facilities & Workplace',
  'Network & Security',
  'Other',
]);
const VALID_ATTACHMENT_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.pdf', '.txt', '.log', '.doc', '.docx', '.xls', '.xlsx', '.zip',
]);
const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.pdf': 'application/pdf',
};

const TICKET_META_COLS = `t.id, t.ticket_code, t.employee_id, t.employee_name, t.department, t.category,
                  t.priority, t.sla_target, t.contact_email, t.contact_phone, t.contact_preference,
                  t.subject, t.description, t.attachment_name, t.attachment_mime, t.status,
                  t.admin_notes, t.created_at, t.updated_at`;

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const raw = Buffer.from(JSON.stringify(payload));
  if (res._acceptGzip && raw.length >= 1024) {
    const gz = zlib.gzipSync(raw);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': gz.length,
      Vary: 'Accept-Encoding',
      ...extraHeaders,
    });
    return res.end(gz);
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': raw.length,
    ...extraHeaders,
  });
  res.end(raw);
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(val);
      } catch {
        cookies[key] = val;
      }
    }
  }
  return cookies;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === 'object') {
      return resolve(req.body);
    }
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 4.5 * 1024 * 1024) {
        reject(Object.assign(new Error('Request body too large (max 4.5MB)'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function signSession(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySession(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.userId !== 'number' || !parsed.exp || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function buildCookieHeader(req, value, maxAgeSeconds) {
  const isHttps = req.headers['x-forwarded-proto'] === 'https';
  const securePart = isHttps ? '; Secure' : '';
  return `ticket_session=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeSeconds}${securePart}`;
}

function formatUser(row) {
  return {
    id: row.id,
    username: row.username,
    email: row.email || '',
    fullName: row.full_name,
    department: row.department,
    role: row.role,
    isActive: row.is_active !== 0,
    createdAt: row.created_at,
  };
}

function formatTicket(row) {
  return {
    id: row.id,
    ticketCode: row.ticket_code,
    employeeId: row.employee_id,
    employeeName: row.employee_name,
    employeeEmail: row.contact_email || row.user_email || '',
    department: row.department,
    category: row.category,
    priority: row.priority,
    slaTarget: row.sla_target || SLA_BY_PRIORITY[row.priority] || 'Within 24 Hours',
    contactEmail: row.contact_email || '',
    contactPhone: row.contact_phone || '',
    contactPreference: row.contact_preference || 'In-App',
    subject: row.subject,
    description: row.description,
    hasAttachment: Boolean(row.attachment_name),
    attachmentName: row.attachment_name || '',
    status: row.status,
    adminNotes: row.admin_notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseAttachment(attachment) {
  if (!attachment || !attachment.dataBase64) return null;
  const origName = path.basename(String(attachment.fileName || 'attachment')).replace(/[^a-zA-Z0-9._-]/g, '_');
  const ext = path.extname(origName).toLowerCase();
  if (!VALID_ATTACHMENT_EXTS.has(ext)) {
    throw Object.assign(new Error('Unsupported attachment file type.'), { statusCode: 400 });
  }
  const rawBase64 = String(attachment.dataBase64).replace(/^data:[^;]+;base64,/, '');
  const buffer = Buffer.from(rawBase64, 'base64');
  if (buffer.length === 0) {
    throw Object.assign(new Error('Attachment file is empty.'), { statusCode: 400 });
  }
  if (buffer.length > MAX_ATTACHMENT_BYTES) {
    throw Object.assign(new Error('Attachment exceeds 3MB limit.'), { statusCode: 400 });
  }
  return {
    name: origName,
    mime: String(attachment.mimeType || 'application/octet-stream'),
    buffer,
  };
}

function createRateLimiter({ windowMs = 15 * 60 * 1000, maxAttempts = 20 } = {}) {
  const hits = new Map();
  return function checkRateLimit(key) {
    const now = Date.now();
    if (hits.size > 500) {
      for (const [k, timestamps] of hits) {
        const active = timestamps.filter((ts) => now - ts < windowMs);
        if (active.length === 0) hits.delete(k);
        else hits.set(k, active);
      }
    }
    const recent = (hits.get(key) || []).filter((ts) => now - ts < windowMs);
    if (recent.length >= maxAttempts) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    return true;
  };
}

function createRequestHandler({ db, sessionSecret, rateLimitMax = 20 } = {}) {
  const database = db || initDatabase();
  const checkAuthRateLimit = createRateLimiter({ maxAttempts: rateLimitMax });
  const publicDir = path.join(__dirname, 'public');
  let cachedSecret = sessionSecret || null;
  let lastVercelImapSyncAt = 0;
  let activeVercelImapSync = null;
  let lastAutoCloseAt = 0;
  let activeAutoClose = null;

  async function maybeAutoCloseResolved() {
    if (process.env.NODE_ENV === 'test') return;
    const nowMs = Date.now();
    if (nowMs - lastAutoCloseAt < 5 * 60 * 1000) return;
    lastAutoCloseAt = nowMs;
    if (!activeAutoClose) {
      activeAutoClose = autoCloseResolvedTickets(database)
        .catch((err) => {
          console.error('[AutoClose] Error:', err.message || err);
        })
        .finally(() => {
          activeAutoClose = null;
        });
    }
    await activeAutoClose;
  }

  async function maybeSyncImapOnServerless() {
    if (!process.env.VERCEL) return;
    const now = Date.now();
    if (now - lastVercelImapSyncAt < 15000) return;
    lastVercelImapSyncAt = now;
    if (!activeVercelImapSync) {
      activeVercelImapSync = Promise.race([
        pollInboxOnce({ db: database }),
        new Promise((resolve) => setTimeout(resolve, 6000)),
      ])
        .catch((err) => {
          console.error('[IMAP:Vercel] Sync error:', err.message || err);
        })
        .finally(() => {
          activeVercelImapSync = null;
        });
    }
    await activeVercelImapSync;
  }

  async function resolveSecret() {
    if (!cachedSecret) {
      cachedSecret = await getOrCreateSessionSecret(database);
    }
    return cachedSecret;
  }

  async function getAuthenticatedUser(req) {
    const secret = await resolveSecret();
    const cookies = parseCookies(req);
    const session = verifySession(cookies.ticket_session, secret);
    if (!session) return null;
    const user = await database.get(
      'SELECT id, username, email, full_name, department, role, is_active FROM users WHERE id = ?',
      [session.userId]
    );
    if (!user || user.is_active === 0) return null;
    return user;
  }

  async function nextTicketCode() {
    const row = await database.get('SELECT COALESCE(MAX(id), 0) AS maxid FROM tickets');
    const last = await database.get('SELECT ticket_code FROM tickets ORDER BY id DESC LIMIT 1');
    const maxId = Number(row?.maxid ?? row?.maxId ?? 0);
    const lastMatch = String(last?.ticket_code || '').match(/(\d+)$/);
    const lastNum = lastMatch ? Number(lastMatch[1]) : 1000;
    const nextNum = Math.max(1000 + maxId, lastNum) + 1;
    return `TKT-${nextNum}`;
  }

  return async function handleRequest(req, res) {
    res._acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));

    try {
      await database.ensureInitialized();
      const secret = await resolveSecret();
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method.toUpperCase();
      if (pathname === '/api/config/public' && method === 'GET') {
        const config = await getAppConfig(database);
        return sendJson(res, 200, { config });
      }

      // --- Auth routes ---
      if (pathname === '/api/auth/login' && method === 'POST') {
        const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
        if (!checkAuthRateLimit(`login:${clientIp}`)) {
          return sendJson(res, 429, { error: 'Too many login attempts. Please try again later.' });
        }

        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');

        if (!username || !password) {
          return sendJson(res, 400, { error: 'Username and password are required.' });
        }

        const user = await database.get(
          "SELECT * FROM users WHERE LOWER(username) = LOWER(?) OR (email != '' AND LOWER(email) = LOWER(?))",
          [username, username]
        );
        if (!user || !verifyPassword(password, user.password_hash)) {
          return sendJson(res, 401, { error: 'Invalid username or password.' });
        }
        if (user.is_active === 0) {
          return sendJson(res, 403, { error: 'Your account has been deactivated by an administrator.' });
        }

        const token = signSession(
          { userId: user.id, role: user.role, exp: Date.now() + 24 * 60 * 60 * 1000 },
          secret
        );

        return sendJson(
          res,
          200,
          { user: formatUser(user) },
          { 'Set-Cookie': buildCookieHeader(req, token, 86400) }
        );
      }

      if (pathname === '/api/auth/register' && method === 'POST') {
        const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
        if (!checkAuthRateLimit(`register:${clientIp}`)) {
          return sendJson(res, 429, { error: 'Too many registration attempts. Please try again later.' });
        }

        const body = await readJsonBody(req);
        const username = String(body.username || '').trim().toLowerCase();
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const fullName = String(body.fullName || '').trim();
        const department = String(body.department || '').trim();

        if (!username || username.length < 3) {
          return sendJson(res, 400, { error: 'Username must be at least 3 characters.' });
        }
        if (!email || !email.includes('@')) {
          return sendJson(res, 400, { error: 'A valid registered email address is required.' });
        }
        if (!password || password.length < 4) {
          return sendJson(res, 400, { error: 'Password must be at least 4 characters.' });
        }
        if (!fullName) {
          return sendJson(res, 400, { error: 'Full name is required.' });
        }
        if (!department) {
          return sendJson(res, 400, { error: 'Department is required.' });
        }

        const cfg = await getAppConfig(database);
        if (!cfg.allowSelfRegister) {
          return sendJson(res, 403, { error: 'Self-registration is disabled. Contact your administrator.' });
        }
        if (cfg.allowedEmailDomains) {
          const allowed = cfg.allowedEmailDomains
            .split(',')
            .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
            .filter(Boolean);
          const emailDomain = email.split('@')[1] || '';
          if (allowed.length > 0 && !allowed.includes(emailDomain)) {
            return sendJson(res, 403, {
              error: `Only company email domains (${allowed.map((d) => `@${d}`).join(', ')}) are allowed.`,
            });
          }
        }

        const existing = await database.get(
          'SELECT id FROM users WHERE username = ? OR LOWER(email) = LOWER(?)',
          [username, email]
        );
        if (existing) {
          return sendJson(res, 409, { error: 'Username or email is already registered.' });
        }

        const now = new Date().toISOString();
        const newId = await database.insertReturningId(
          'INSERT INTO users (username, email, password_hash, full_name, department, role, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
          [username, email, hashPassword(password), fullName, department, 'employee', now]
        );

        const user = await database.get('SELECT * FROM users WHERE id = ?', [newId]);
        const token = signSession(
          { userId: user.id, role: user.role, exp: Date.now() + 24 * 60 * 60 * 1000 },
          secret
        );

        return sendJson(
          res,
          201,
          { user: formatUser(user) },
          { 'Set-Cookie': buildCookieHeader(req, token, 86400) }
        );
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': buildCookieHeader(req, '', 0) });
      }

      if (pathname === '/api/auth/me' && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Not authenticated.' });
        return sendJson(res, 200, { user: formatUser(user) });
      }

      if (pathname === '/api/auth/change-password' && method === 'POST') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });

        const body = await readJsonBody(req);
        const currentPassword = String(body.currentPassword || '');
        const newPassword = String(body.newPassword || '');
        if (!currentPassword || newPassword.length < 4) {
          return sendJson(res, 400, { error: 'Current password and new password (min 4 chars) are required.' });
        }

        const fullUser = await database.get('SELECT id, password_hash FROM users WHERE id = ?', [user.id]);
        if (!fullUser || !verifyPassword(currentPassword, fullUser.password_hash)) {
          return sendJson(res, 401, { error: 'Current password is incorrect.' });
        }

        await database.run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), user.id]);
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/auth/forgot-password' && method === 'POST') {
        const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
        if (!checkAuthRateLimit(`forgot:${clientIp}`)) {
          return sendJson(res, 429, { error: 'Too many reset requests. Please try again later.' });
        }

        const body = await readJsonBody(req);
        const identifier = String(body.username || body.email || '').trim();
        if (!identifier) return sendJson(res, 400, { error: 'Username or email is required.' });

        const user = await database.get(
          "SELECT id, email, full_name, role, is_active FROM users WHERE LOWER(username) = LOWER(?) OR (email != '' AND LOWER(email) = LOWER(?))",
          [identifier, identifier]
        );

        // Always return 200 to prevent account enumeration when email is missing
        if (user && user.is_active !== 0 && user.email) {
          const otp = String(crypto.randomInt(100000, 999999));
          const now = new Date();
          const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
          await database.run('DELETE FROM password_resets WHERE user_id = ?', [user.id]);
          await database.run(
            'INSERT INTO password_resets (user_id, otp_hash, expires_at, created_at) VALUES (?, ?, ?, ?)',
            [user.id, hashPassword(otp), expiresAt, now.toISOString()]
          );
          if (process.env.VERCEL || process.env.NODE_ENV === 'test') {
            await sendPasswordResetEmail({ db: database, user, otp });
          } else {
            sendPasswordResetEmail({ db: database, user, otp }).catch((err) => {
              console.error('Background reset email error:', err.message);
            });
          }
        }

        return sendJson(res, 200, {
          ok: true,
          message: 'If an active account with a registered email exists, a 6-digit OTP has been sent.',
        });
      }

      if (pathname === '/api/auth/reset-password' && method === 'POST') {
        const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown';
        if (!checkAuthRateLimit(`reset:${clientIp}`)) {
          return sendJson(res, 429, { error: 'Too many attempts. Please try again later.' });
        }

        const body = await readJsonBody(req);
        const identifier = String(body.username || body.email || '').trim();
        const otp = String(body.otp || '').trim();
        const newPassword = String(body.newPassword || '');

        if (!identifier || !otp || newPassword.length < 4) {
          return sendJson(res, 400, { error: 'Username/email, 6-digit OTP, and new password (min 4 chars) are required.' });
        }

        const user = await database.get(
          "SELECT id, is_active FROM users WHERE LOWER(username) = LOWER(?) OR (email != '' AND LOWER(email) = LOWER(?))",
          [identifier, identifier]
        );
        if (!user || user.is_active === 0) {
          return sendJson(res, 400, { error: 'Invalid or expired OTP.' });
        }

        const resetRow = await database.get(
          'SELECT * FROM password_resets WHERE user_id = ? ORDER BY id DESC LIMIT 1',
          [user.id]
        );
        if (!resetRow || new Date(resetRow.expires_at).getTime() < Date.now() || !verifyPassword(otp, resetRow.otp_hash)) {
          return sendJson(res, 400, { error: 'Invalid or expired OTP.' });
        }

        await database.run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(newPassword), user.id]);
        await database.run('DELETE FROM password_resets WHERE user_id = ?', [user.id]);
        return sendJson(res, 200, { ok: true });
      }

      // --- Ticket routes ---
      if (pathname === '/api/tickets' && method === 'POST') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });

        if (user.role !== 'employee') {
          return sendJson(res, 403, {
            error: 'Forbidden: Only employees can generate tickets and fill out complaint details.',
          });
        }

        const body = await readJsonBody(req);
        const department = String(body.department || user.department || '').trim();
        const category = String(body.category || '').trim();
        const priority = String(body.priority || '').trim();
        const contactEmail = String(body.contactEmail || '').trim();
        const contactPhone = String(body.contactPhone || '').trim();
        const contactPreference = VALID_CONTACT_PREFS.has(String(body.contactPreference || '').trim())
          ? String(body.contactPreference).trim()
          : 'In-App';
        const subject = String(body.subject || '').trim();
        const description = String(body.description || '').trim();

        if (!department) return sendJson(res, 400, { error: 'Department is required.' });
        if (!VALID_CATEGORIES.has(category)) return sendJson(res, 400, { error: 'Please select a valid category.' });
        if (!VALID_PRIORITIES.has(priority)) return sendJson(res, 400, { error: 'Please select a valid priority.' });
        if (subject.length < 5) return sendJson(res, 400, { error: 'Subject must be at least 5 characters.' });
        if (description.length < 10) {
          return sendJson(res, 400, { error: 'Complaint description must be at least 10 characters.' });
        }

        const parsedAttach = body.attachment ? parseAttachment(body.attachment) : null;
        const now = new Date().toISOString();
        const ticketCode = await nextTicketCode();
        const slaTarget = SLA_BY_PRIORITY[priority] || 'Within 24 Hours';

        const ticketId = await database.insertReturningId(
          `INSERT INTO tickets (
            ticket_code, employee_id, employee_name, department, category,
            priority, sla_target, contact_email, contact_phone, contact_preference, subject, description,
            attachment_name, attachment_mime, attachment_path, attachment_data,
            status, admin_notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 'Open', '', ?, ?)`,
          [
            ticketCode,
            user.id,
            user.full_name,
            department,
            category,
            priority,
            slaTarget,
            contactEmail,
            contactPhone,
            contactPreference,
            subject,
            description,
            parsedAttach ? parsedAttach.name : '',
            parsedAttach ? parsedAttach.mime : '',
            parsedAttach ? parsedAttach.buffer : null,
            now,
            now,
          ]
        );

        const created = await database.get(
          `SELECT ${TICKET_META_COLS}, u.email AS user_email FROM tickets t LEFT JOIN users u ON u.id = t.employee_id WHERE t.id = ?`,
          [ticketId]
        );
        const formattedTicket = formatTicket(created);
        if (process.env.VERCEL || process.env.NODE_ENV === 'test') {
          await sendTicketRaisedEmails({ db: database, ticket: formattedTicket, employeeUser: user });
        } else {
          // Local server: return 201 immediately and dispatch SMTP emails in background
          sendTicketRaisedEmails({ db: database, ticket: formattedTicket, employeeUser: user }).catch((err) => {
            console.error('Background ticket email error:', err.message);
          });
        }
        return sendJson(res, 201, { ticket: formattedTicket });
      }

      if (pathname === '/api/tickets' && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });

        await maybeSyncImapOnServerless();
        await maybeAutoCloseResolved();

        const statusFilter = url.searchParams.get('status') || '';
        const priorityFilter = url.searchParams.get('priority') || '';
        const categoryFilter = url.searchParams.get('category') || '';
        const search = (url.searchParams.get('search') || '').trim().toLowerCase();

        const conditions = [];
        const params = [];

        if (user.role === 'employee') {
          conditions.push('t.employee_id = ?');
          params.push(user.id);
        }
        if (statusFilter && VALID_STATUSES.has(statusFilter)) {
          conditions.push('t.status = ?');
          params.push(statusFilter);
        }
        if (priorityFilter && VALID_PRIORITIES.has(priorityFilter)) {
          conditions.push('t.priority = ?');
          params.push(priorityFilter);
        }
        if (categoryFilter && VALID_CATEGORIES.has(categoryFilter)) {
          conditions.push('t.category = ?');
          params.push(categoryFilter);
        }
        if (search) {
          conditions.push(
            '(LOWER(t.ticket_code) LIKE ? OR LOWER(t.subject) LIKE ? OR LOWER(t.description) LIKE ? OR LOWER(t.employee_name) LIKE ? OR LOWER(t.department) LIKE ?)'
          );
          const like = `%${search}%`;
          params.push(like, like, like, like, like);
        }

        const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
        const rows = await database.all(
          `SELECT t.id, t.ticket_code, t.employee_id, t.employee_name, t.department, t.category,
                  t.priority, t.sla_target, t.contact_email, t.contact_phone, t.contact_preference,
                  t.subject, t.description, t.attachment_name, t.attachment_mime, t.status,
                  t.admin_notes, t.created_at, t.updated_at, u.email AS user_email
           FROM tickets t LEFT JOIN users u ON u.id = t.employee_id ${whereClause} ORDER BY t.id DESC`,
          params
        );

        return sendJson(res, 200, { tickets: rows.map(formatTicket) });
      }

      const ticketIdMatch = pathname.match(/^\/api\/tickets\/(\d+)$/);
      if (ticketIdMatch && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });

        const ticketId = Number(ticketIdMatch[1]);
        const row = await database.get(
          `SELECT ${TICKET_META_COLS}, u.email AS user_email FROM tickets t LEFT JOIN users u ON u.id = t.employee_id WHERE t.id = ?`,
          [ticketId]
        );
        if (!row) return sendJson(res, 404, { error: 'Ticket not found.' });

        if (user.role === 'employee' && row.employee_id !== user.id) {
          return sendJson(res, 403, { error: 'Forbidden: You can only view your own tickets.' });
        }

        return sendJson(res, 200, { ticket: formatTicket(row) });
      }

      if (ticketIdMatch && method === 'PUT') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'employee') {
          return sendJson(res, 403, { error: 'Forbidden: Only employees can edit complaint details.' });
        }

        const ticketId = Number(ticketIdMatch[1]);
        const row = await database.get(
          `SELECT ${TICKET_META_COLS} FROM tickets t WHERE t.id = ?`,
          [ticketId]
        );
        if (!row) return sendJson(res, 404, { error: 'Ticket not found.' });

        if (row.employee_id !== user.id) {
          return sendJson(res, 403, { error: 'Forbidden: You can only edit your own tickets.' });
        }
        if (row.status !== 'Open') {
          return sendJson(res, 400, { error: 'Only Open tickets can be edited by the employee.' });
        }

        const body = await readJsonBody(req);
        const department = String(body.department ?? row.department).trim();
        const category = String(body.category ?? row.category).trim();
        const priority = String(body.priority ?? row.priority).trim();
        const contactEmail = String(body.contactEmail ?? row.contact_email ?? '').trim();
        const contactPhone = String(body.contactPhone ?? row.contact_phone ?? '').trim();
        const rawPref = String(body.contactPreference ?? row.contact_preference ?? 'In-App').trim();
        const contactPreference = VALID_CONTACT_PREFS.has(rawPref) ? rawPref : 'In-App';
        const subject = String(body.subject ?? row.subject).trim();
        const description = String(body.description ?? row.description).trim();

        if (!department) return sendJson(res, 400, { error: 'Department is required.' });
        if (!VALID_CATEGORIES.has(category)) return sendJson(res, 400, { error: 'Invalid category.' });
        if (!VALID_PRIORITIES.has(priority)) return sendJson(res, 400, { error: 'Invalid priority.' });
        if (subject.length < 5) return sendJson(res, 400, { error: 'Subject must be at least 5 characters.' });
        if (description.length < 10) {
          return sendJson(res, 400, { error: 'Complaint description must be at least 10 characters.' });
        }

        const parsedAttach = body.attachment ? parseAttachment(body.attachment) : null;
        const now = new Date().toISOString();
        const slaTarget = SLA_BY_PRIORITY[priority] || 'Within 24 Hours';

        if (parsedAttach) {
          await database.run(
            `UPDATE tickets SET department = ?, category = ?, priority = ?, sla_target = ?, contact_email = ?,
             contact_phone = ?, contact_preference = ?, subject = ?, description = ?,
             attachment_name = ?, attachment_mime = ?, attachment_data = ?, updated_at = ? WHERE id = ?`,
            [
              department,
              category,
              priority,
              slaTarget,
              contactEmail,
              contactPhone,
              contactPreference,
              subject,
              description,
              parsedAttach.name,
              parsedAttach.mime,
              parsedAttach.buffer,
              now,
              ticketId,
            ]
          );
        } else {
          await database.run(
            `UPDATE tickets SET department = ?, category = ?, priority = ?, sla_target = ?, contact_email = ?,
             contact_phone = ?, contact_preference = ?, subject = ?, description = ?,
             updated_at = ? WHERE id = ?`,
            [
              department,
              category,
              priority,
              slaTarget,
              contactEmail,
              contactPhone,
              contactPreference,
              subject,
              description,
              now,
              ticketId,
            ]
          );
        }

        const updated = await database.get(
          `SELECT ${TICKET_META_COLS}, u.email AS user_email FROM tickets t LEFT JOIN users u ON u.id = t.employee_id WHERE t.id = ?`,
          [ticketId]
        );
        return sendJson(res, 200, { ticket: formatTicket(updated) });
      }

      if (ticketIdMatch && method === 'DELETE') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'employee') {
          return sendJson(res, 403, { error: 'Forbidden: Only employees can delete their own tickets.' });
        }

        const ticketId = Number(ticketIdMatch[1]);
        const row = await database.get('SELECT id, employee_id, status FROM tickets WHERE id = ?', [ticketId]);
        if (!row) return sendJson(res, 404, { error: 'Ticket not found.' });

        if (row.employee_id !== user.id) {
          return sendJson(res, 403, { error: 'Forbidden: You can only delete your own tickets.' });
        }
        if (row.status !== 'Open') {
          return sendJson(res, 400, { error: 'Only Open tickets can be deleted.' });
        }

        await database.run('UPDATE email_logs SET ticket_id = NULL WHERE ticket_id = ?', [ticketId]);
        await database.run('DELETE FROM ticket_comments WHERE ticket_id = ?', [ticketId]);
        await database.run('DELETE FROM tickets WHERE id = ?', [ticketId]);
        return sendJson(res, 200, { ok: true, deletedId: ticketId });
      }

      const attachmentMatch = pathname.match(/^\/api\/tickets\/(\d+)\/attachment$/);
      if (attachmentMatch && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });

        const ticketId = Number(attachmentMatch[1]);
        const row = await database.get(
          'SELECT employee_id, attachment_name, attachment_mime, attachment_data FROM tickets WHERE id = ?',
          [ticketId]
        );
        if (!row || !row.attachment_data) return sendJson(res, 404, { error: 'Attachment not found.' });

        if (user.role === 'employee' && row.employee_id !== user.id) {
          return sendJson(res, 403, { error: 'Forbidden: You can only access your own ticket attachments.' });
        }

        const content = Buffer.from(row.attachment_data);
        res.writeHead(200, {
          'Content-Type': row.attachment_mime || 'application/octet-stream',
          'Content-Disposition': `inline; filename="${row.attachment_name || 'attachment'}"`,
          'Content-Length': content.length,
        });
        return res.end(content);
      }

      const ticketReplyMatch = pathname.match(/^\/api\/tickets\/(\d+)\/reply$/);
      if (ticketReplyMatch && method === 'POST') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') {
          return sendJson(res, 403, { error: 'Forbidden: Only admins can send mail replies from the dashboard.' });
        }

        const ticketId = Number(ticketReplyMatch[1]);
        const row = await database.get(
          `SELECT ${TICKET_META_COLS}, u.email AS user_email FROM tickets t LEFT JOIN users u ON u.id = t.employee_id WHERE t.id = ?`,
          [ticketId]
        );
        if (!row) return sendJson(res, 404, { error: 'Ticket not found.' });

        const recipientEmail = row.contact_email || row.user_email || '';
        if (!recipientEmail) {
          return sendJson(res, 400, { error: 'Employee does not have a registered or contact email address.' });
        }

        const body = await readJsonBody(req);
        const subject = String(body.subject || `Re: [${row.ticket_code}] ${row.subject}`).trim();
        const message = String(body.message || '').trim();

        if (subject.length < 3) return sendJson(res, 400, { error: 'Reply subject is required.' });
        if (message.length < 5) return sendJson(res, 400, { error: 'Reply message must be at least 5 characters.' });

        const log = await sendAdminReplyEmail({
          db: database,
          ticket: row,
          recipientEmail,
          adminUser: user,
          subject,
          message,
        });

        return sendJson(res, 201, {
          email: {
            id: log.id,
            ticketId: log.ticket_id,
            recipientEmail: log.recipient_email,
            recipientRole: log.recipient_role,
            subject: log.subject,
            body: log.body,
            deliveryStatus: log.delivery_status,
            errorMessage: log.error_message,
            createdAt: log.created_at,
          },
        });
      }

      const ticketStatusMatch = pathname.match(/^\/api\/tickets\/(\d+)\/status$/);
      if (ticketStatusMatch && method === 'PATCH') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') {
          return sendJson(res, 403, { error: 'Forbidden: Only admins can update complaint status.' });
        }

        const ticketId = Number(ticketStatusMatch[1]);
        const row = await database.get(`SELECT ${TICKET_META_COLS} FROM tickets t WHERE t.id = ?`, [ticketId]);
        if (!row) return sendJson(res, 404, { error: 'Ticket not found.' });

        const body = await readJsonBody(req);
        const status = String(body.status || '').trim();
        const adminNotes = body.adminNotes !== undefined ? String(body.adminNotes).trim() : row.admin_notes;

        if (!VALID_STATUSES.has(status)) {
          return sendJson(res, 400, { error: 'Invalid status value.' });
        }

        const now = new Date().toISOString();
        await database.run('UPDATE tickets SET status = ?, admin_notes = ?, updated_at = ? WHERE id = ?', [
          status,
          adminNotes,
          now,
          ticketId,
        ]);

        const updated = await database.get(
          `SELECT ${TICKET_META_COLS}, u.email AS user_email FROM tickets t LEFT JOIN users u ON u.id = t.employee_id WHERE t.id = ?`,
          [ticketId]
        );
        const formattedUpdated = formatTicket(updated);

        if (status !== row.status || adminNotes !== (row.admin_notes || '')) {
          const empUser = await database.get('SELECT id, email, full_name FROM users WHERE id = ?', [row.employee_id]);
          if (process.env.VERCEL || process.env.NODE_ENV === 'test') {
            await sendStatusChangeEmail({
              db: database,
              ticket: formattedUpdated,
              employeeUser: empUser,
              oldStatus: row.status,
              newStatus: status,
              adminNotes,
            });
          } else {
            sendStatusChangeEmail({
              db: database,
              ticket: formattedUpdated,
              employeeUser: empUser,
              oldStatus: row.status,
              newStatus: status,
              adminNotes,
            }).catch((err) => {
              console.error('Background status-change email error:', err.message);
            });
          }
        }

        return sendJson(res, 200, { ticket: formattedUpdated });
      }

      const ticketCommentsMatch = pathname.match(/^\/api\/tickets\/(\d+)\/comments$/);
      if (ticketCommentsMatch && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });

        const ticketId = Number(ticketCommentsMatch[1]);
        const row = await database.get('SELECT id, employee_id FROM tickets WHERE id = ?', [ticketId]);
        if (!row) return sendJson(res, 404, { error: 'Ticket not found.' });

        if (user.role === 'employee' && row.employee_id !== user.id) {
          return sendJson(res, 403, { error: 'Forbidden: You can only view comments on your own tickets.' });
        }

        const rows = await database.all('SELECT * FROM ticket_comments WHERE ticket_id = ? ORDER BY id ASC', [ticketId]);
        return sendJson(res, 200, {
          comments: rows.map((c) => ({
            id: c.id,
            ticketId: c.ticket_id,
            authorId: c.author_id,
            authorName: c.author_name,
            authorRole: c.author_role,
            message: c.message,
            createdAt: c.created_at,
          })),
        });
      }

      if (ticketCommentsMatch && method === 'POST') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });

        const ticketId = Number(ticketCommentsMatch[1]);
        const row = await database.get(`SELECT ${TICKET_META_COLS} FROM tickets t WHERE t.id = ?`, [ticketId]);
        if (!row) return sendJson(res, 404, { error: 'Ticket not found.' });

        if (user.role === 'employee' && row.employee_id !== user.id) {
          return sendJson(res, 403, { error: 'Forbidden: You can only comment on your own tickets.' });
        }

        const body = await readJsonBody(req);
        const message = String(body.message || '').trim();
        if (message.length < 2) {
          return sendJson(res, 400, { error: 'Comment message must be at least 2 characters.' });
        }

        const now = new Date().toISOString();
        const commentId = await database.insertReturningId(
          `INSERT INTO ticket_comments (ticket_id, author_id, author_name, author_role, message, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [ticketId, user.id, user.full_name, user.role, message, now]
        );
        await database.run('UPDATE tickets SET updated_at = ? WHERE id = ?', [now, ticketId]);

        if (process.env.VERCEL || process.env.NODE_ENV === 'test') {
          await sendCommentNotificationEmail({ db: database, ticket: row, authorUser: user, message });
        } else {
          sendCommentNotificationEmail({ db: database, ticket: row, authorUser: user, message }).catch((err) => {
            console.error('Background comment email error:', err.message);
          });
        }

        const created = await database.get('SELECT * FROM ticket_comments WHERE id = ?', [commentId]);
        return sendJson(res, 201, {
          comment: {
            id: created.id,
            ticketId: created.ticket_id,
            authorId: created.author_id,
            authorName: created.author_name,
            authorRole: created.author_role,
            message: created.message,
            createdAt: created.created_at,
          },
        });
      }

      // --- Inbound Email Webhook (for Resend / Mailgun / email forwarders) ---
      if (pathname === '/api/webhooks/inbound-email' && method === 'POST') {
        const expectedSecret = process.env.INBOUND_WEBHOOK_SECRET;
        if (expectedSecret && req.headers['x-webhook-secret'] !== expectedSecret) {
          return sendJson(res, 401, { error: 'Invalid webhook secret.' });
        }

        const body = await readJsonBody(req);
        const result = await processInboundReply({
          db: database,
          fromEmail: body.from || body.sender || '',
          subject: body.subject || '',
          text: body.text || body.plain || '',
          messageId: body.messageId || null,
          inReplyTo: body.inReplyTo || 'webhook',
        });

        if (result.skipped) {
          return sendJson(res, result.statusCode || 400, { error: result.error || 'Email skipped.' });
        }
        return sendJson(res, 201, { comment: result.comment });
      }

      if (pathname === '/api/admin/sync-mail' && method === 'POST') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Forbidden: Admin access required.' });
        const stats = await pollInboxOnce({ db: database });
        return sendJson(res, 200, stats);
      }

      if (pathname === '/api/emails' && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });

        let rows;
        if (user.role === 'admin') {
          rows = await database.all('SELECT * FROM email_logs ORDER BY id DESC LIMIT 200');
        } else {
          rows = await database.all(
            `SELECT el.* FROM email_logs el
             JOIN tickets t ON t.id = el.ticket_id
             WHERE el.recipient_role = 'employee' AND t.employee_id = ?
             ORDER BY el.id DESC LIMIT 200`,
            [user.id]
          );
        }

        return sendJson(res, 200, {
          emails: rows.map((r) => ({
            id: r.id,
            ticketId: r.ticket_id,
            recipientEmail: r.recipient_email,
            recipientRole: r.recipient_role,
            subject: r.subject,
            body: r.body,
            deliveryStatus: r.delivery_status,
            errorMessage: r.error_message,
            createdAt: r.created_at,
          })),
        });
      }

      if (pathname === '/api/admin/settings' && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Forbidden: Admin access required.' });
        const config = await getAppConfig(database);
        return sendJson(res, 200, { config });
      }

      if (pathname === '/api/admin/settings' && method === 'PUT') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Forbidden: Admin access required.' });
        const body = await readJsonBody(req);
        const config = await updateAppConfig(database, body);
        return sendJson(res, 200, { config });
      }

      if (pathname === '/api/admin/analytics' && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Forbidden: Admin access required.' });

        const rows = await database.all(
          'SELECT status, category, department, priority, created_at, updated_at FROM tickets'
        );

        const totalTickets = rows.length;
        let openCount = 0;
        let inProgressCount = 0;
        let resolvedCount = 0;
        let closedCount = 0;
        let resolutionMsSum = 0;
        let resolutionSamples = 0;
        const catMap = new Map();
        const deptMap = new Map();
        const prioMap = new Map([
          ['Critical', 0],
          ['High', 0],
          ['Medium', 0],
          ['Low', 0],
        ]);

        for (const r of rows) {
          if (r.status === 'Open') openCount++;
          else if (r.status === 'In Progress') inProgressCount++;
          else if (r.status === 'Resolved') resolvedCount++;
          else if (r.status === 'Closed') closedCount++;

          if (r.status === 'Resolved' || r.status === 'Closed') {
            const diff = new Date(r.updated_at).getTime() - new Date(r.created_at).getTime();
            if (Number.isFinite(diff) && diff >= 0) {
              resolutionMsSum += diff;
              resolutionSamples++;
            }
          }

          catMap.set(r.category, (catMap.get(r.category) || 0) + 1);
          deptMap.set(r.department, (deptMap.get(r.department) || 0) + 1);
          prioMap.set(r.priority, (prioMap.get(r.priority) || 0) + 1);
        }

        const doneCount = resolvedCount + closedCount;
        const resolutionRate = totalTickets > 0 ? Math.round((doneCount / totalTickets) * 100) : 0;
        const avgResolutionHours =
          resolutionSamples > 0 ? Number((resolutionMsSum / resolutionSamples / 3600000).toFixed(1)) : 0;

        const toSortedList = (map) =>
          Array.from(map.entries())
            .map(([label, count]) => ({ label, count }))
            .sort((a, b) => b.count - a.count);

        return sendJson(res, 200, {
          analytics: {
            totalTickets,
            openCount,
            inProgressCount,
            resolvedCount,
            closedCount,
            resolutionRate,
            avgResolutionHours,
            byCategory: toSortedList(catMap),
            byDepartment: toSortedList(deptMap),
            byPriority: Array.from(prioMap.entries()).map(([label, count]) => ({ label, count })),
          },
        });
      }

      // --- Admin User Management routes ---
      if (pathname === '/api/admin/users' && method === 'GET') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Forbidden: Admin access required.' });

        const rows = await database.all(
          'SELECT id, username, email, full_name, department, role, is_active, created_at FROM users ORDER BY id DESC'
        );
        return sendJson(res, 200, { users: rows.map(formatUser) });
      }

      if (pathname === '/api/admin/users' && method === 'POST') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Forbidden: Admin access required.' });

        const body = await readJsonBody(req);
        const username = String(body.username || '').trim().toLowerCase();
        const email = String(body.email || '').trim().toLowerCase();
        const password = String(body.password || '');
        const fullName = String(body.fullName || '').trim();
        const department = String(body.department || '').trim();
        const role = String(body.role || 'employee').trim();

        if (!username || username.length < 3) return sendJson(res, 400, { error: 'Username must be at least 3 characters.' });
        if (!email || !email.includes('@')) return sendJson(res, 400, { error: 'Valid email is required.' });
        if (!password || password.length < 4) return sendJson(res, 400, { error: 'Password must be at least 4 characters.' });
        if (!fullName) return sendJson(res, 400, { error: 'Full name is required.' });
        if (!department) return sendJson(res, 400, { error: 'Department is required.' });
        if (role !== 'employee' && role !== 'admin') return sendJson(res, 400, { error: 'Role must be employee or admin.' });

        const existing = await database.get(
          'SELECT id FROM users WHERE username = ? OR LOWER(email) = LOWER(?)',
          [username, email]
        );
        if (existing) return sendJson(res, 409, { error: 'Username or email is already registered.' });

        const now = new Date().toISOString();
        const newUserId = await database.insertReturningId(
          'INSERT INTO users (username, email, password_hash, full_name, department, role, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
          [username, email, hashPassword(password), fullName, department, role, now]
        );

        const created = await database.get(
          'SELECT id, username, email, full_name, department, role, is_active, created_at FROM users WHERE id = ?',
          [newUserId]
        );
        return sendJson(res, 201, { user: formatUser(created) });
      }

      const adminUserMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
      if (adminUserMatch && method === 'PATCH') {
        const user = await getAuthenticatedUser(req);
        if (!user) return sendJson(res, 401, { error: 'Authentication required.' });
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Forbidden: Admin access required.' });

        const targetId = Number(adminUserMatch[1]);
        if (targetId === user.id) {
          return sendJson(res, 400, { error: 'You cannot deactivate your own account.' });
        }

        const target = await database.get('SELECT * FROM users WHERE id = ?', [targetId]);
        if (!target) return sendJson(res, 404, { error: 'User not found.' });

        const body = await readJsonBody(req);
        const isActive = body.isActive === undefined ? target.is_active : body.isActive ? 1 : 0;
        await database.run('UPDATE users SET is_active = ? WHERE id = ?', [isActive, targetId]);

        const updated = await database.get(
          'SELECT id, username, email, full_name, department, role, is_active, created_at FROM users WHERE id = ?',
          [targetId]
        );
        return sendJson(res, 200, { user: formatUser(updated) });
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'API route not found.' });
      }

      // --- Static files (local dev fallback; Vercel serves public/ directly) ---
      const safePath = pathname === '/' ? '/index.html' : pathname;
      const resolvedPath = path.resolve(publicDir, `.${safePath}`);
      if (!resolvedPath.startsWith(publicDir)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }

      if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
        const stat = fs.statSync(resolvedPath);
        const etag = `"${Math.floor(stat.mtimeMs)}-${stat.size}"`;
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
          return res.end();
        }
        const ext = path.extname(resolvedPath).toLowerCase();
        const content = fs.readFileSync(resolvedPath);
        const mimeType = MIME_TYPES[ext] || 'application/octet-stream';
        if (res._acceptGzip && content.length >= 1024) {
          const gz = zlib.gzipSync(content);
          res.writeHead(200, {
            'Content-Type': mimeType,
            'Content-Encoding': 'gzip',
            'Content-Length': gz.length,
            ETag: etag,
            'Cache-Control': 'no-cache',
            Vary: 'Accept-Encoding',
          });
          return res.end(gz);
        }
        res.writeHead(200, {
          'Content-Type': mimeType,
          'Content-Length': content.length,
          ETag: etag,
          'Cache-Control': 'no-cache',
        });
        return res.end(content);
      }

      res.writeHead(404);
      res.end('Not found');
    } catch (err) {
      const status = err.statusCode || 500;
      return sendJson(res, status, { error: err.message || 'Internal server error.' });
    }
  };
}

async function autoCloseResolvedTickets(database) {
  const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const rows = await database.all(
    `SELECT ${TICKET_META_COLS}, u.email AS user_email
     FROM tickets t LEFT JOIN users u ON u.id = t.employee_id
     WHERE t.status = 'Resolved' AND t.updated_at <= ?
     ORDER BY t.id ASC LIMIT 20`,
    [cutoffIso]
  );
  if (!rows || rows.length === 0) return 0;

  let closedCount = 0;
  for (const row of rows) {
    const now = new Date().toISOString();
    const res = await database.run(
      "UPDATE tickets SET status = 'Closed', updated_at = ? WHERE id = ? AND status = 'Resolved'",
      [now, row.id]
    );
    if (res.changes > 0) {
      closedCount++;
      const empUser = await database.get('SELECT id, email, full_name FROM users WHERE id = ?', [row.employee_id]);
      const formatted = formatTicket({ ...row, status: 'Closed', updated_at: now });
      await sendStatusChangeEmail({
        db: database,
        ticket: formatted,
        employeeUser: empUser,
        oldStatus: 'Resolved',
        newStatus: 'Closed',
        adminNotes: 'Automatically closed 24 hours after resolution.',
      }).catch((err) => {
        console.error('[AutoClose] Email error:', err.message || err);
      });
    }
  }
  return closedCount;
}

function createApp(options = {}) {
  const handler = createRequestHandler(options);
  return http.createServer((req, res) => {
    handler(req, res);
  });
}

if (require.main === module) {
  loadDotEnv();
  const PORT = Number(process.env.PORT || 3000);
  const db = initDatabase();
  const server = createApp({ db });
  server.listen(PORT, () => {
    console.log(`Ticket Generator Tool running at http://localhost:${PORT}`);
    startImapPoller({ db, intervalMs: 20000 });
    setInterval(() => {
      db.ensureInitialized()
        .then(() => autoCloseResolvedTickets(db))
        .catch((err) => console.error('[AutoClose] Interval error:', err.message || err));
    }, 15 * 60 * 1000);
  });
}

let lazyVercelHandler = null;
function defaultHandler(req, res) {
  if (!lazyVercelHandler) {
    lazyVercelHandler = createRequestHandler();
  }
  return lazyVercelHandler(req, res);
}

defaultHandler.createApp = createApp;
defaultHandler.createRequestHandler = createRequestHandler;

module.exports = defaultHandler;

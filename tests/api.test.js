process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initDatabase } = require('../db');
const { createApp } = require('../server');
const { processInboundReply, extractStatusFromReply } = require('../imapPoller');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  return raw.split(';')[0];
}

async function request(baseUrl, pathName, { method = 'GET', body, cookie } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${baseUrl}${pathName}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return {
    status: res.status,
    data,
    cookie: extractCookie(res.headers.get('set-cookie')),
  };
}

test('RBAC: only employees can generate/fill tickets; admin can view all complaints and update status', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-tool-test-'));
  const dbPath = path.join(tmpDir, 'test.db');
  const db = initDatabase(dbPath);
  const server = createApp({ db, sessionSecret: 'test-secret-123' });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    server.close();
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Unauthenticated access is blocked
  const unauth = await request(baseUrl, '/api/tickets');
  assert.equal(unauth.status, 401);

  // 2. Employee 1 logs in and creates a ticket
  const emp1Login = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'employee1', password: '1234' },
  });
  assert.equal(emp1Login.status, 200);
  assert.equal(emp1Login.data.user.role, 'employee');
  const emp1Cookie = emp1Login.cookie;

  const createEmp1Ticket = await request(baseUrl, '/api/tickets', {
    method: 'POST',
    cookie: emp1Cookie,
    body: {
      department: 'Engineering',
      category: 'IT & Hardware',
      priority: 'High',
      contactEmail: 'aarav@company.com',
      contactPhone: '+1 555-0142',
      contactPreference: 'Email',
      subject: 'Laptop battery swelling',
      description: 'My work laptop battery is swelling and needs urgent replacement.',
      attachment: {
        fileName: 'error.log',
        mimeType: 'text/plain',
        dataBase64: Buffer.from('Battery fault code 0x42').toString('base64'),
      },
    },
  });
  assert.equal(createEmp1Ticket.status, 201);
  assert.equal(createEmp1Ticket.data.ticket.ticketCode, 'TKT-1001');
  assert.equal(createEmp1Ticket.data.ticket.slaTarget, 'Within 4 Hours');
  assert.equal(createEmp1Ticket.data.ticket.contactEmail, 'aarav@company.com');
  assert.equal(createEmp1Ticket.data.ticket.contactPhone, '+1 555-0142');
  assert.equal(createEmp1Ticket.data.ticket.contactPreference, 'Email');
  assert.equal(createEmp1Ticket.data.ticket.hasAttachment, true);
  assert.equal(createEmp1Ticket.data.ticket.attachmentName, 'error.log');
  const ticket1Id = createEmp1Ticket.data.ticket.id;

  // 3. Employee 2 logs in, creates their own ticket, and cannot see or edit Employee 1's ticket
  const emp2Login = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'employee2', password: '1234' },
  });
  assert.equal(emp2Login.status, 200);
  const emp2Cookie = emp2Login.cookie;

  const createEmp2Ticket = await request(baseUrl, '/api/tickets', {
    method: 'POST',
    cookie: emp2Cookie,
    body: {
      department: 'Operations',
      category: 'Facilities & Workplace',
      priority: 'Medium',
      subject: 'AC not cooling in bay B',
      description: 'Air conditioning in bay B has been blowing warm air since morning.',
    },
  });
  assert.equal(createEmp2Ticket.status, 201);
  assert.equal(createEmp2Ticket.data.ticket.ticketCode, 'TKT-1002');

  const emp2List = await request(baseUrl, '/api/tickets', { cookie: emp2Cookie });
  assert.equal(emp2List.status, 200);
  assert.equal(emp2List.data.tickets.length, 1);
  assert.equal(emp2List.data.tickets[0].ticketCode, 'TKT-1002');

  const emp2ReadEmp1 = await request(baseUrl, `/api/tickets/${ticket1Id}`, { cookie: emp2Cookie });
  assert.equal(emp2ReadEmp1.status, 403);

  const emp2AttachAttempt = await fetch(`${baseUrl}/api/tickets/${ticket1Id}/attachment`, {
    headers: { Cookie: emp2Cookie },
  });
  assert.equal(emp2AttachAttempt.status, 403);

  const emp2EditEmp1 = await request(baseUrl, `/api/tickets/${ticket1Id}`, {
    method: 'PUT',
    cookie: emp2Cookie,
    body: { subject: 'Hijacked subject', description: 'Trying to modify another employee ticket' },
  });
  assert.equal(emp2EditEmp1.status, 403);

  // Employee cannot change status
  const emp1StatusAttempt = await request(baseUrl, `/api/tickets/${ticket1Id}/status`, {
    method: 'PATCH',
    cookie: emp1Cookie,
    body: { status: 'Resolved' },
  });
  assert.equal(emp1StatusAttempt.status, 403);

  // 4. Admin logs in (also verify email-based login works)
  const adminEmailLogin = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'ticketdesk60@gmail.com', password: '1234' },
  });
  assert.equal(adminEmailLogin.status, 200);
  assert.equal(adminEmailLogin.data.user.role, 'admin');

  const adminLogin = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: '1234' },
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.data.user.role, 'admin');
  const adminCookie = adminLogin.cookie;

  const adminCreateAttempt = await request(baseUrl, '/api/tickets', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      department: 'Administration',
      category: 'Other',
      priority: 'Low',
      subject: 'Admin trying to create ticket',
      description: 'This must be rejected with 403 Forbidden.',
    },
  });
  assert.equal(adminCreateAttempt.status, 403);

  const adminEditAttempt = await request(baseUrl, `/api/tickets/${ticket1Id}`, {
    method: 'PUT',
    cookie: adminCookie,
    body: { subject: 'Admin editing details', description: 'Must be rejected with 403 Forbidden.' },
  });
  assert.equal(adminEditAttempt.status, 403);

  const adminList = await request(baseUrl, '/api/tickets', { cookie: adminCookie });
  assert.equal(adminList.status, 200);
  assert.equal(adminList.data.tickets.length, 2);

  const adminAttachRes = await fetch(`${baseUrl}/api/tickets/${ticket1Id}/attachment`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(adminAttachRes.status, 200);
  assert.equal(await adminAttachRes.text(), 'Battery fault code 0x42');

  const adminUpdateStatus = await request(baseUrl, `/api/tickets/${ticket1Id}/status`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { status: 'In Progress', adminNotes: 'IT team ordered replacement battery.' },
  });
  assert.equal(adminUpdateStatus.status, 200);
  assert.equal(adminUpdateStatus.data.ticket.status, 'In Progress');
  assert.equal(adminUpdateStatus.data.ticket.adminNotes, 'IT team ordered replacement battery.');

  // Verify email notifications: 2 tickets raised (5) + 2 status-change emails for emp1 (In Progress) => 7 total
  const adminEmails = await request(baseUrl, '/api/emails', { cookie: adminCookie });
  assert.equal(adminEmails.status, 200);
  assert.equal(adminEmails.data.emails.length, 7);
  assert.ok(adminEmails.data.emails.some((m) => m.recipientEmail === 'aarav.sharma@company.internal' && m.subject.includes('[TKT-1001]')));
  assert.ok(adminEmails.data.emails.some((m) => m.recipientEmail === 'aarav.sharma@company.internal' && m.body.includes('Open -> In Progress')));
  assert.ok(adminEmails.data.emails.some((m) => m.recipientEmail === 'ticketdesk60@gmail.com' && m.subject.includes('New Complaint')));

  const emp1Emails = await request(baseUrl, '/api/emails', { cookie: emp1Cookie });
  assert.equal(emp1Emails.status, 200);
  assert.equal(emp1Emails.data.emails.length, 4);
  assert.ok(emp1Emails.data.emails.some((m) => m.recipientEmail === 'aarav.sharma@company.internal'));

  // Admin replies via mail from dashboard; employee cannot use reply endpoint
  const empReplyAttempt = await request(baseUrl, `/api/tickets/${ticket1Id}/reply`, {
    method: 'POST',
    cookie: emp1Cookie,
    body: { subject: 'Fake reply', message: 'Employee should not send admin reply.' },
  });
  assert.equal(empReplyAttempt.status, 403);

  const adminReplyRes = await request(baseUrl, `/api/tickets/${ticket1Id}/reply`, {
    method: 'POST',
    cookie: adminCookie,
    body: { subject: 'Re: [TKT-1001] Battery Update', message: 'Replacement battery arrives tomorrow.' },
  });
  assert.equal(adminReplyRes.status, 201);
  assert.equal(adminReplyRes.data.email.recipientEmail, 'aarav@company.com');

  const emp1EmailsAfterReply = await request(baseUrl, '/api/emails', { cookie: emp1Cookie });
  assert.equal(emp1EmailsAfterReply.status, 200);
  assert.equal(emp1EmailsAfterReply.data.emails.length, 5);
  assert.ok(emp1EmailsAfterReply.data.emails.some((m) => m.subject === 'Re: [TKT-1001] Battery Update'));

  // Two-way ticket comment thread: Employee 1 & Admin can comment; Employee 2 gets 403
  const emp1Comment = await request(baseUrl, `/api/tickets/${ticket1Id}/comments`, {
    method: 'POST',
    cookie: emp1Cookie,
    body: { message: 'Battery is now heating up too.' },
  });
  assert.equal(emp1Comment.status, 201);
  assert.equal(emp1Comment.data.comment.authorRole, 'employee');

  const adminComment = await request(baseUrl, `/api/tickets/${ticket1Id}/comments`, {
    method: 'POST',
    cookie: adminCookie,
    body: { message: 'Please shut down the laptop and bring it to IT desk.' },
  });
  assert.equal(adminComment.status, 201);
  assert.equal(adminComment.data.comment.authorRole, 'admin');

  const emp2CommentBlocked = await request(baseUrl, `/api/tickets/${ticket1Id}/comments`, {
    method: 'POST',
    cookie: emp2Cookie,
    body: { message: 'Trying to snoop on another ticket.' },
  });
  assert.equal(emp2CommentBlocked.status, 403);

  const threadList = await request(baseUrl, `/api/tickets/${ticket1Id}/comments`, { cookie: emp1Cookie });
  assert.equal(threadList.status, 200);
  assert.equal(threadList.data.comments.length, 2);

  // Verify comment notifications triggered: emp1 comment -> admin, admin comment -> emp1
  const emailsAfterComments = await request(baseUrl, '/api/emails', { cookie: adminCookie });
  assert.ok(
    emailsAfterComments.data.emails.some(
      (m) => m.recipientEmail === 'ticketdesk60@gmail.com' && m.body.includes('Battery is now heating up too.')
    )
  );
  assert.ok(
    emailsAfterComments.data.emails.some(
      (m) => m.recipientEmail === 'aarav.sharma@company.internal' && m.body.includes('Please shut down the laptop')
    )
  );

  // Inbound Email Webhook: Admin replies via email -> strips quoted text and saves to ticket_comments
  const webhookUnknown = await request(baseUrl, '/api/webhooks/inbound-email', {
    method: 'POST',
    body: {
      from: 'stranger@outside.com',
      subject: 'Re: [New Complaint TKT-1001] Laptop battery swelling',
      text: 'Hello from outside',
    },
  });
  assert.equal(webhookUnknown.status, 403);

  const webhookAdminReply = await request(baseUrl, '/api/webhooks/inbound-email', {
    method: 'POST',
    body: {
      from: 'System Admin <ticketdesk60@gmail.com>',
      subject: 'Re: [New Complaint TKT-1001] Laptop battery swelling',
      text: 'Approved for urgent replacement.\n\nOn Mon, Dec 22, 2026 at 10:00 AM wrote:\n> My work laptop battery is swelling.',
    },
  });
  assert.equal(webhookAdminReply.status, 201);
  assert.equal(webhookAdminReply.data.comment.authorRole, 'admin');
  assert.equal(webhookAdminReply.data.comment.message, 'Approved for urgent replacement.');

  // IMAP Poller deduplication & [RESOLVED] status update
  const imapReply = await processInboundReply({
    db,
    fromEmail: 'ticketdesk60@gmail.com',
    subject: 'Re: [New Complaint TKT-1001] Laptop battery swelling',
    text: '[RESOLVED] Issue fixed and handed over.\n\nOn Tue, Dec 22 wrote:\n> old text',
    messageId: '<unique-msg-1@gmail.com>',
    inReplyTo: '<orig-1@gmail.com>',
  });
  assert.equal(imapReply.skipped, false);
  assert.equal(imapReply.comment.authorRole, 'admin');

  const imapDuplicate = await processInboundReply({
    db,
    fromEmail: 'ticketdesk60@gmail.com',
    subject: 'Re: [New Complaint TKT-1001] Laptop battery swelling',
    text: '[RESOLVED] Issue fixed and handed over.',
    messageId: '<unique-msg-1@gmail.com>',
    inReplyTo: '<orig-1@gmail.com>',
  });
  assert.equal(imapDuplicate.skipped, true);
  assert.equal(imapDuplicate.reason, 'duplicate');

  const resolvedTicket = await request(baseUrl, `/api/tickets/${ticket1Id}`, { cookie: adminCookie });
  assert.equal(resolvedTicket.data.ticket.status, 'Resolved');

  // Full Status-by-Email parsing & auto-generated echo skip
  assert.equal(extractStatusFromReply('Working on it now', 'Open'), 'In Progress');
  assert.equal(extractStatusFromReply('[IN PROGRESS] Checking logs', 'Open'), 'In Progress');
  assert.equal(extractStatusFromReply('resolved', 'In Progress'), 'Resolved');
  assert.equal(extractStatusFromReply('resloved', 'In Progress'), 'Resolved');
  assert.equal(extractStatusFromReply('not resolved yet', 'In Progress'), 'In Progress');
  assert.equal(extractStatusFromReply('Status: Closed - fixed', 'Resolved'), 'Closed');

  const echoSkipped = await processInboundReply({
    db,
    fromEmail: 'ticketdesk60@gmail.com',
    subject: 'Re: [New Complaint TKT-1001] Laptop battery swelling',
    text: 'Auto email',
    messageId: '<echo-1@gmail.com>',
    inReplyTo: '<orig-1@gmail.com>',
    isAutoGenerated: true,
  });
  assert.equal(echoSkipped.skipped, true);
  assert.equal(echoSkipped.reason, 'outbound_echo');

  const closeByEmail = await processInboundReply({
    db,
    fromEmail: 'ticketdesk60@gmail.com',
    toEmails: ['aarav@company.com'],
    subject: 'Re: [TKT-1001] Laptop battery swelling',
    text: '[CLOSED] Closing this ticket now.',
    messageId: '<close-msg-1@gmail.com>',
    inReplyTo: '<orig-1@gmail.com>',
  });
  assert.equal(closeByEmail.skipped, false);
  assert.equal(closeByEmail.status, 'Closed');

  const closedTicket = await request(baseUrl, `/api/tickets/${ticket1Id}`, { cookie: adminCookie });
  assert.equal(closedTicket.data.ticket.status, 'Closed');

  // 5. Self-registration always creates an employee even if role: admin is passed
  const regAttempt = await request(baseUrl, '/api/auth/register', {
    method: 'POST',
    body: {
      username: 'newemp',
      email: 'rohan@company.com',
      password: 'password123',
      fullName: 'Rohan Verma',
      department: 'Finance',
      role: 'admin',
    },
  });
  assert.equal(regAttempt.status, 201);
  assert.equal(regAttempt.data.user.role, 'employee');
  assert.equal(regAttempt.data.user.email, 'rohan@company.com');

  // 6. Admin User Management & Deactivation
  const empUsersForbidden = await request(baseUrl, '/api/admin/users', { cookie: emp1Cookie });
  assert.equal(empUsersForbidden.status, 403);

  const createAdminRes = await request(baseUrl, '/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: {
      username: 'admin2',
      email: 'admin2@company.internal',
      password: 'Adm#Password99!',
      fullName: 'Second Admin',
      department: 'IT',
      role: 'admin',
    },
  });
  assert.equal(createAdminRes.status, 201);
  assert.equal(createAdminRes.data.user.role, 'admin');

  const emp2DeleteEmp1 = await request(baseUrl, `/api/tickets/${ticket1Id}`, {
    method: 'DELETE',
    cookie: emp2Cookie,
  });
  assert.equal(emp2DeleteEmp1.status, 403);

  const emp1DeleteInProgress = await request(baseUrl, `/api/tickets/${ticket1Id}`, {
    method: 'DELETE',
    cookie: emp1Cookie,
  });
  assert.equal(emp1DeleteInProgress.status, 400);

  const emp2DeleteOwnOpen = await request(baseUrl, `/api/tickets/${createEmp2Ticket.data.ticket.id}`, {
    method: 'DELETE',
    cookie: emp2Cookie,
  });
  assert.equal(emp2DeleteOwnOpen.status, 200);
  assert.equal(emp2DeleteOwnOpen.data.ok, true);

  const deactivateEmp1 = await request(baseUrl, `/api/admin/users/${emp1Login.data.user.id}`, {
    method: 'PATCH',
    cookie: adminCookie,
    body: { isActive: false },
  });
  assert.equal(deactivateEmp1.status, 200);
  assert.equal(deactivateEmp1.data.user.isActive, false);

  // Deactivated user's active session & login are both blocked
  const deactivatedMe = await request(baseUrl, '/api/auth/me', { cookie: emp1Cookie });
  assert.equal(deactivatedMe.status, 401);

  const deactivatedLogin = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'employee1', password: '1234' },
  });
  assert.equal(deactivatedLogin.status, 403);

  // 7. Change Password + Forgot Password OTP + Admin Settings (Domain lock & Self-register toggle)
  const changePwRes = await request(baseUrl, '/api/auth/change-password', {
    method: 'POST',
    cookie: emp2Cookie,
    body: { currentPassword: '1234', newPassword: 'NewStrongPass#99' },
  });
  assert.equal(changePwRes.status, 200);

  const oldPwFail = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'employee2', password: '1234' },
  });
  assert.equal(oldPwFail.status, 401);

  const forgotRes = await request(baseUrl, '/api/auth/forgot-password', {
    method: 'POST',
    body: { username: 'employee2' },
  });
  assert.equal(forgotRes.status, 200);

  const resetEmailLog = await db.get(
    "SELECT body FROM email_logs WHERE recipient_email = 'priya.nair@company.internal' AND subject LIKE '%Password Reset OTP%' ORDER BY id DESC LIMIT 1"
  );
  const otpMatch = resetEmailLog.body.match(/OTP is:\s*(\d{6})/);
  assert.ok(otpMatch);

  const resetRes = await request(baseUrl, '/api/auth/reset-password', {
    method: 'POST',
    body: { username: 'employee2', otp: otpMatch[1], newPassword: 'ResetPass#2026' },
  });
  assert.equal(resetRes.status, 200);

  const newPwLogin = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'employee2', password: 'ResetPass#2026' },
  });
  assert.equal(newPwLogin.status, 200);

  const empSettingsForbidden = await request(baseUrl, '/api/admin/settings', { cookie: emp2Cookie });
  assert.equal(empSettingsForbidden.status, 403);

  const updateSettingsRes = await request(baseUrl, '/api/admin/settings', {
    method: 'PUT',
    cookie: adminCookie,
    body: {
      companyName: 'Acme Corp',
      supportEmail: 'support@acme.com',
      allowedEmailDomains: 'acme.com',
      allowSelfRegister: true,
    },
  });
  assert.equal(updateSettingsRes.status, 200);
  assert.equal(updateSettingsRes.data.config.companyName, 'Acme Corp');

  const outsideDomainReg = await request(baseUrl, '/api/auth/register', {
    method: 'POST',
    body: {
      username: 'outsider',
      email: 'outsider@gmail.com',
      password: 'Password123!',
      fullName: 'Outsider',
      department: 'Sales',
    },
  });
  assert.equal(outsideDomainReg.status, 403);

  // 8. Admin Analytics endpoint
  const empAnalyticsForbidden = await request(baseUrl, '/api/admin/analytics', { cookie: emp2Cookie });
  assert.equal(empAnalyticsForbidden.status, 403);

  const analyticsRes = await request(baseUrl, '/api/admin/analytics', { cookie: adminCookie });
  assert.equal(analyticsRes.status, 200);
  assert.equal(analyticsRes.data.analytics.totalTickets, 1);
  assert.equal(analyticsRes.data.analytics.closedCount, 1);
  assert.equal(analyticsRes.data.analytics.resolutionRate, 100);
  assert.ok(analyticsRes.data.analytics.byCategory.some((c) => c.label === 'IT & Hardware' && c.count === 1));
});

test('Auth rate limiting returns 429 after max login attempts', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-tool-rl-'));
  const db = initDatabase(path.join(tmpDir, 'rl.db'));
  const server = createApp({ db, rateLimitMax: 2 });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    server.close();
    await db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const a1 = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'wrong' },
  });
  assert.equal(a1.status, 401);

  const a2 = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'wrong' },
  });
  assert.equal(a2.status, 401);

  const a3 = await request(baseUrl, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'wrong' },
  });
  assert.equal(a3.status, 429);
});

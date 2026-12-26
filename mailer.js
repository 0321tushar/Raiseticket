const net = require('node:net');
const tls = require('node:tls');

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function smtpSend({ host, port, secure, user, pass, from, to, subject, text, html }) {
  return new Promise((resolve, reject) => {
    const useTls = secure || Number(port) === 465;
    const socket = useTls
      ? tls.connect({ host, port: Number(port) })
      : net.connect({ host, port: Number(port) });

    let buffer = '';
    const steps = [
      () => `EHLO localhost\r\n`,
      () => `AUTH LOGIN\r\n`,
      () => `${Buffer.from(user).toString('base64')}\r\n`,
      () => `${Buffer.from(String(pass).replace(/\s+/g, '')).toString('base64')}\r\n`,
      () => `MAIL FROM:<${extractEmailAddress(from)}>\r\n`,
      () => `RCPT TO:<${to}>\r\n`,
      () => `DATA\r\n`,
      () => {
        const contentType = html ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
        const payload = html || text;
        return `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nX-TicketDesk-Auto: 1\r\nContent-Type: ${contentType}\r\n\r\n${payload}\r\n.\r\n`;
      },
      () => `QUIT\r\n`,
    ];
    let stepIndex = 0;

    socket.setTimeout(10000);
    socket.on('timeout', () => {
      socket.destroy();
      reject(new Error('SMTP connection timed out'));
    });
    socket.on('error', reject);

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\r\n');
      buffer = lines.pop();

      for (const line of lines) {
        if (!line) continue;
        if (line[3] === '-') continue;
        const code = Number(line.slice(0, 3));
        if (code >= 400) {
          socket.destroy();
          return reject(new Error(`SMTP error: ${line}`));
        }
        if (stepIndex < steps.length) {
          const cmd = steps[stepIndex++]();
          socket.write(cmd);
        } else {
          socket.end();
          return resolve();
        }
      }
    });
  });
}

async function deliverEmail({ to, subject, body, html = null }) {
  if (String(to || '').toLowerCase().endsWith('@company.internal')) {
    return { status: 'outbox', error: '' };
  }

  const resendKey = process.env.RESEND_API_KEY;
  const from = process.env.MAIL_FROM || process.env.SMTP_FROM || 'TicketDesk <noreply@company.internal>';

  if (resendKey) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        text: body,
        headers: { 'X-TicketDesk-Auto': '1' },
        ...(html ? { html } : {}),
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => res.statusText);
      throw new Error(`Resend API error (${res.status}): ${errText}`);
    }
    return { status: 'sent', error: '' };
  }

  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    await smtpSend({
      host: process.env.SMTP_HOST,
      port: process.env.SMTP_PORT || 465,
      secure: process.env.SMTP_SECURE !== 'false',
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
      from,
      to,
      subject,
      text: body,
      html,
    });
    return { status: 'sent', error: '' };
  }

  return { status: 'outbox', error: '' };
}

async function dispatchAndLog(db, { ticketId, recipientEmail, recipientRole, subject, body, html = null }) {
  let deliveryStatus = 'outbox';
  let errorMessage = '';
  try {
    const res = await deliverEmail({ to: recipientEmail, subject, body, html });
    deliveryStatus = res.status;
    errorMessage = res.error;
  } catch (err) {
    deliveryStatus = 'failed';
    errorMessage = err.message || 'Unknown mail error';
  }

  const now = new Date().toISOString();
  const id = await db.insertReturningId(
    `INSERT INTO email_logs (ticket_id, recipient_email, recipient_role, subject, body, delivery_status, error_message, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [ticketId, recipientEmail, recipientRole, subject, body, deliveryStatus, errorMessage, now]
  );
  return db.get('SELECT * FROM email_logs WHERE id = ?', [id]);
}

function buildStatusChangeHtml({ ticket, employeeName, oldStatus, newStatus, adminNotes }) {
  const statusColors = {
    'In Progress': '#d97706',
    Resolved: '#15803d',
    Closed: '#475569',
    Open: '#2563eb',
  };
  const bannerBg = statusColors[newStatus] || '#0d9488';
  return `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; background:#f1f5f9; padding:24px;">
    <div style="max-width:580px; margin:0 auto; background:#ffffff; border-radius:12px; overflow:hidden; border:1px solid #e2e8f0;">
      <div style="background:${bannerBg}; color:#ffffff; padding:20px 24px;">
        <div style="font-size:12px; text-transform:uppercase; letter-spacing:0.08em; opacity:0.9;">TicketDesk Status Update</div>
        <h2 style="margin:6px 0 0; font-size:20px;">Ticket Status: ${escapeHtml(newStatus)}</h2>
      </div>
      <div style="padding:22px 24px; color:#0f172a; font-size:14px; line-height:1.55;">
        <p style="margin:0 0 14px;">Hello <strong>${escapeHtml(employeeName)}</strong>,</p>
        <p style="margin:0 0 14px; color:#475569;">Your ticket has a new update from the admin team.</p>
        ${buildProgressStepperHtml(newStatus)}

        <table style="width:100%; border-collapse:collapse; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; margin-bottom:18px;">
          <tr><td style="padding:9px 12px; color:#64748b; width:36%;">Ticket ID</td><td style="padding:9px 12px; font-weight:700; color:#0d9488;">${escapeHtml(ticket.ticketCode)}</td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Status Change</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0;">${escapeHtml(oldStatus)} &rarr; <strong>${escapeHtml(newStatus)}</strong></td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Subject</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0; font-weight:600;">${escapeHtml(ticket.subject)}</td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Category</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0;">${escapeHtml(ticket.category)}</td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Priority &amp; SLA</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0;">${escapeHtml(ticket.priority)} (${escapeHtml(ticket.slaTarget)})</td></tr>
        </table>

        ${adminNotes
      ? `<div style="background:#f8fafc; border-left:3px solid ${bannerBg}; padding:12px 14px; border-radius:6px; margin-bottom:18px;">
                 <div style="font-size:11px; text-transform:uppercase; letter-spacing:0.05em; color:#64748b; margin-bottom:4px;">Admin Notes</div>
                 <div style="white-space:pre-wrap; color:#1e293b;">${escapeHtml(adminNotes)}</div>
               </div>`
      : ''
    }

        <p style="margin:0; font-size:12px; color:#64748b;">Log in to TicketDesk to view full details or reply in the conversation thread.</p>
      </div>
    </div>
  </div>`;
}

async function sendStatusChangeEmail({ db, ticket, employeeUser, oldStatus, newStatus, adminNotes }) {
  if (!newStatus) return;

  const recipients = new Set();
  if (employeeUser?.email) recipients.add(employeeUser.email.trim().toLowerCase());
  if (ticket.contactEmail) recipients.add(ticket.contactEmail.trim().toLowerCase());
  if (recipients.size === 0) return;

  const employeeName = employeeUser?.full_name || ticket.employeeName || 'Employee';
  const subject = `Re: [${ticket.ticketCode}] ${ticket.subject}`;
  const statusLine = newStatus !== oldStatus
    ? `Ticket Status Updated: ${oldStatus} -> ${newStatus}`
    : `Ticket Note Updated (Current Status: ${newStatus})`;
  const body = [
    `Hello ${employeeName},`,
    '',
    statusLine,
    `Ticket ID: ${ticket.ticketCode}`,
    `Subject: ${ticket.subject}`,
    adminNotes ? `Admin Notes: ${adminNotes}` : '',
    '',
    `Log in to TicketDesk for full details.`,
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');

  const html = buildStatusChangeHtml({ ticket, employeeName, oldStatus, newStatus, adminNotes });

  await Promise.all(
    Array.from(recipients).map((recipientEmail) =>
      dispatchAndLog(db, {
        ticketId: ticket.id,
        recipientEmail,
        recipientRole: 'employee',
        subject,
        body,
        html,
      })
    )
  );
}

async function sendCommentNotificationEmail({ db, ticket, authorUser, message }) {
  const isAdminAuthor = authorUser.role === 'admin';
  const tasks = [];

  if (isAdminAuthor) {
    const empUser = await db.get('SELECT email, full_name FROM users WHERE id = ?', [ticket.employee_id]);
    const recipients = new Set();
    if (empUser?.email) recipients.add(empUser.email.trim().toLowerCase());
    if (ticket.contact_email) recipients.add(ticket.contact_email.trim().toLowerCase());

    const subject = `Re: [${ticket.ticket_code}] ${ticket.subject}`;
    const body = [
      `Hello ${empUser?.full_name || ticket.employee_name},`,
      '',
      `${authorUser.full_name} (Admin) posted an update on your ticket:`,
      message,
      '',
      `Ticket ID: ${ticket.ticket_code} | Current Status: ${ticket.status}`,
    ].join('\n');

    const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;background:#f1f5f9;padding:24px;">
      <div style="max-width:580px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
        <div style="background:#0d9488;color:#ffffff;padding:18px 24px;">
          <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;opacity:0.9;">TicketDesk Conversation Update</div>
          <h2 style="margin:6px 0 0;font-size:18px;">New Reply on ${escapeHtml(ticket.ticket_code)}</h2>
        </div>
        <div style="padding:22px 24px;color:#0f172a;font-size:14px;line-height:1.55;">
          ${buildProgressStepperHtml(ticket.status)}
          <p style="margin:0 0 12px;"><strong>${escapeHtml(authorUser.full_name)} (Admin)</strong> wrote:</p>
          <div style="background:#f8fafc;border-left:3px solid #0d9488;padding:12px 14px;border-radius:6px;white-space:pre-wrap;">${escapeHtml(message)}</div>
        </div>
      </div>
    </div>`;

    for (const recipientEmail of recipients) {
      tasks.push(
        dispatchAndLog(db, {
          ticketId: ticket.id,
          recipientEmail,
          recipientRole: 'employee',
          subject,
          body,
          html,
        })
      );
    }
  } else {
    const admins = await db.all("SELECT email, full_name FROM users WHERE role = 'admin' AND email != '' AND is_active = 1");
    const subject = `Re: [New Complaint ${ticket.ticket_code}] ${ticket.subject}`;
    const body = [
      `Follow-up message from ${authorUser.full_name} on ${ticket.ticket_code}:`,
      '',
      message,
      '',
      `Current Status: ${ticket.status}`,
    ].join('\n');

    for (const admin of admins) {
      tasks.push(
        dispatchAndLog(db, {
          ticketId: ticket.id,
          recipientEmail: admin.email,
          recipientRole: 'admin',
          subject,
          body,
        })
      );
    }
  }

  await Promise.all(tasks);
}

function buildProgressStepperHtml(currentStatus) {
  const steps = ['Open', 'In Progress', 'Resolved', 'Closed'];
  const activeIdx = Math.max(0, steps.indexOf(currentStatus));
  const cells = steps
    .map((step, idx) => {
      const done = idx <= activeIdx;
      const bg = done ? '#0d9488' : '#e2e8f0';
      const color = done ? '#ffffff' : '#64748b';
      const label = idx === 0 ? 'Submitted' : step;
      return `<td style="width:25%; padding:6px 4px; text-align:center;">
        <div style="background:${bg}; color:${color}; font-size:11px; font-weight:700; padding:6px 4px; border-radius:6px;">
          ${done ? '&#10003; ' : ''}${escapeHtml(label)}
        </div>
      </td>`;
    })
    .join('');
  return `<table style="width:100%; border-collapse:collapse; margin:0 0 18px;"><tr>${cells}</tr></table>`;
}

function buildEmployeeReceiptHtml({ ticket, employeeName }) {
  const raisedAt = new Date(ticket.createdAt || Date.now()).toLocaleString();
  return `
  <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; background:#f1f5f9; padding:24px;">
    <div style="max-width:580px; margin:0 auto; background:#ffffff; border-radius:12px; overflow:hidden; border:1px solid #e2e8f0;">
      <div style="background:#0d9488; color:#ffffff; padding:22px 24px;">
        <div style="font-size:12px; text-transform:uppercase; letter-spacing:0.08em; opacity:0.9;">TicketDesk Confirmation</div>
        <h2 style="margin:6px 0 0; font-size:20px;">Ticket Raised Successfully &#10003;</h2>
      </div>
      <div style="padding:22px 24px; color:#0f172a; font-size:14px; line-height:1.55;">
        <p style="margin:0 0 14px;">Hello <strong>${escapeHtml(employeeName)}</strong>,</p>
        <p style="margin:0 0 14px; color:#475569;">Your support complaint has been registered. Track its progress below:</p>
        ${buildProgressStepperHtml(ticket.status || 'Open')}

        <table style="width:100%; border-collapse:collapse; background:#f8fafc; border:1px solid #e2e8f0; border-radius:8px; margin-bottom:18px;">
          <tr><td style="padding:9px 12px; color:#64748b; width:36%;">Ticket ID</td><td style="padding:9px 12px; font-weight:700; color:#0d9488;">${escapeHtml(ticket.ticketCode)}</td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Date &amp; Time</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0;">${escapeHtml(raisedAt)}</td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Department</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0;">${escapeHtml(ticket.department)}</td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Category</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0;">${escapeHtml(ticket.category)}</td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Priority &amp; SLA</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0;"><strong>${escapeHtml(ticket.priority)}</strong> (${escapeHtml(ticket.slaTarget)})</td></tr>
          <tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Subject</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0; font-weight:600;">${escapeHtml(ticket.subject)}</td></tr>
          ${ticket.hasAttachment ? `<tr><td style="padding:9px 12px; color:#64748b; border-top:1px solid #e2e8f0;">Attachment</td><td style="padding:9px 12px; border-top:1px solid #e2e8f0;">${escapeHtml(ticket.attachmentName)}</td></tr>` : ''}
        </table>

        <div style="background:#f8fafc; border-left:3px solid #0d9488; padding:12px 14px; border-radius:6px; margin-bottom:18px;">
          <div style="font-size:11px; text-transform:uppercase; letter-spacing:0.05em; color:#64748b; margin-bottom:4px;">Complaint Details</div>
          <div style="white-space:pre-wrap; color:#1e293b;">${escapeHtml(ticket.description)}</div>
        </div>

        <p style="margin:0; font-size:12px; color:#64748b;">Our admin team has been notified and will review your complaint within the SLA window.</p>
      </div>
    </div>
  </div>`;
}

async function sendTicketRaisedEmails({ db, ticket, employeeUser }) {
  const primaryEmpEmail = employeeUser.email || ticket.contactEmail || '';
  const empRecipients = new Set();
  if (employeeUser.email) empRecipients.add(employeeUser.email.trim().toLowerCase());
  if (ticket.contactEmail) empRecipients.add(ticket.contactEmail.trim().toLowerCase());
  const tasks = [];

  for (const empEmail of empRecipients) {
    const empSubject = `[${ticket.ticketCode}] ${ticket.subject}`;
    const empBody = [
      `Hello ${employeeUser.full_name},`,
      '',
      `Your complaint has been raised successfully.`,
      `Ticket ID: ${ticket.ticketCode}`,
      `Department: ${ticket.department}`,
      `Category: ${ticket.category}`,
      `Priority: ${ticket.priority} (${ticket.slaTarget})`,
      `Subject: ${ticket.subject}`,
      '',
      `Complaint Details:`,
      ticket.description,
      '',
      `Our admin team has been notified and will review your complaint shortly.`,
    ].join('\n');

    tasks.push(
      dispatchAndLog(db, {
        ticketId: ticket.id,
        recipientEmail: empEmail,
        recipientRole: 'employee',
        subject: empSubject,
        body: empBody,
        html: buildEmployeeReceiptHtml({ ticket, employeeName: employeeUser.full_name }),
      })
    );
  }

  const admins = await db.all("SELECT email, full_name FROM users WHERE role = 'admin' AND email != '' AND is_active = 1");
  for (const admin of admins) {
    const adminSubject = `[New Complaint ${ticket.ticketCode}] ${ticket.subject} (${ticket.priority})`;
    const adminBody = [
      `Hello ${admin.full_name},`,
      '',
      `A new complaint has been raised by ${ticket.employeeName} (${ticket.department}).`,
      `Ticket ID: ${ticket.ticketCode}`,
      `Employee Email: ${primaryEmpEmail || 'Not provided'}`,
      `Category: ${ticket.category}`,
      `Priority: ${ticket.priority} (${ticket.slaTarget})`,
      `Subject: ${ticket.subject}`,
      '',
      `Complaint Details:`,
      ticket.description,
    ].join('\n');

    tasks.push(
      dispatchAndLog(db, {
        ticketId: ticket.id,
        recipientEmail: admin.email,
        recipientRole: 'admin',
        subject: adminSubject,
        body: adminBody,
      })
    );
  }

  await Promise.all(tasks);
}

async function sendAdminReplyEmail({ db, ticket, recipientEmail, adminUser, subject, message }) {
  const body = [
    `Hello ${ticket.employee_name || ticket.employeeName},`,
    '',
    message,
    '',
    `---`,
    `Ticket ID: ${ticket.ticket_code || ticket.ticketCode}`,
    `Replied by: ${adminUser.full_name} (${adminUser.email || 'Admin'})`,
  ].join('\n');

  return dispatchAndLog(db, {
    ticketId: ticket.id,
    recipientEmail,
    recipientRole: 'employee',
    subject,
    body,
  });
}

function extractEmailAddress(raw) {
  const str = String(raw || '').trim();
  const angleMatch = str.match(/<([^>]+)>/);
  return (angleMatch ? angleMatch[1] : str).trim().toLowerCase();
}

function stripQuotedReply(text) {
  const lines = String(text || '').split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    if (/^On .+ wrote:\s*$/i.test(line.trim())) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())) break;
    if (line.trim().startsWith('>')) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

async function sendPasswordResetEmail({ db, user, otp }) {
  const subject = `[TicketDesk] Password Reset OTP`;
  const body = [
    `Hello ${user.full_name},`,
    '',
    `Your 6-digit password reset OTP is: ${otp}`,
    `This OTP is valid for 15 minutes.`,
    '',
    `If you did not request a password reset, please ignore this email.`,
  ].join('\n');

  const html = `
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;background:#f1f5f9;padding:24px;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
      <div style="background:#0f172a;color:#ffffff;padding:18px 24px;">
        <h2 style="margin:0;font-size:18px;">Password Reset Request</h2>
      </div>
      <div style="padding:22px 24px;color:#0f172a;font-size:14px;line-height:1.55;">
        <p style="margin:0 0 12px;">Hello <strong>${escapeHtml(user.full_name)}</strong>,</p>
        <p style="margin:0 0 16px;color:#475569;">Use this 6-digit OTP within 15 minutes to reset your password:</p>
        <div style="background:#f0fdfa;border:1px solid #99f6e4;border-radius:8px;padding:14px;text-align:center;font-size:26px;font-weight:800;letter-spacing:0.2em;color:#0d9488;margin-bottom:16px;">
          ${escapeHtml(otp)}
        </div>
        <p style="margin:0;font-size:12px;color:#64748b;">If you did not request this, you can safely ignore this email.</p>
      </div>
    </div>
  </div>`;

  return dispatchAndLog(db, {
    ticketId: null,
    recipientEmail: user.email,
    recipientRole: user.role,
    subject,
    body,
    html,
  });
}

module.exports = {
  sendTicketRaisedEmails,
  sendAdminReplyEmail,
  sendStatusChangeEmail,
  sendCommentNotificationEmail,
  sendPasswordResetEmail,
  extractEmailAddress,
  stripQuotedReply,
};

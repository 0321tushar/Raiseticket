const state = {
  user: null,
  tickets: [],
  empTab: 'create',
  pendingAttachment: null,
  config: {
    companyName: 'RaiseTicket',
    supportEmail: 'ticketdesk60@gmail.com',
    supportPhone: '+1 800-555-0199',
    urgentEmail: 'ticketdesk60@gmail.com',
    allowSelfRegister: true,
    allowedEmailDomains: '',
  },
  forgotStep: 1,
  selectedTicketId: null,
};

const el = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDate(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString();
}

function statusClass(status) {
  return `status-${String(status).replace(/\s+/g, '-')}`;
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function switchEmpTab(tab) {
  state.empTab = tab;
  document.querySelectorAll('[data-emp-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.empTab === tab);
  });
  el('empCreateView').classList.toggle('hidden', tab !== 'create');
  el('empListView').classList.toggle('hidden', tab !== 'list');
  el('empEmailsView').classList.toggle('hidden', tab !== 'emails');
  if (tab === 'emails') loadEmails();
}

function switchAdminTab(tab) {
  el('adminTicketsView').classList.toggle('hidden', tab !== 'tickets');
  el('adminAnalyticsView').classList.toggle('hidden', tab !== 'analytics');
  el('adminEmailsView').classList.toggle('hidden', tab !== 'emails');
  el('adminUsersView').classList.toggle('hidden', tab !== 'users');
  el('adminSettingsView').classList.toggle('hidden', tab !== 'settings');
  if (tab === 'analytics') loadAdminAnalytics();
  if (tab === 'emails') loadEmails();
  if (tab === 'users') loadAdminUsers();
  if (tab === 'settings') loadAdminSettings();
}

function syncSlaStrip(priority) {
  document.querySelectorAll('#slaStrip .sla-chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.prio === priority);
  });
}

let adminSearchTimer = null;
let adminTicketsSeq = 0;

async function withSubmitLock(form, loadingText, fn) {
  const btn = form.querySelector('button[type="submit"]');
  const origText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    if (loadingText) btn.textContent = loadingText;
  }
  try {
    return await fn();
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = origText;
    }
  }
}

function showView() {
  const authSection = el('authSection');
  const appShell = el('appShell');
  const employeeSection = el('employeeSection');
  const adminSection = el('adminSection');
  const empNav = el('empNav');
  const adminNav = el('adminNav');

  if (!state.user) {
    authSection.classList.remove('hidden');
    appShell.classList.add('hidden');
    employeeSection.classList.add('hidden');
    adminSection.classList.add('hidden');
    return;
  }

  authSection.classList.add('hidden');
  appShell.classList.remove('hidden');

  const roleBadge = el('userRoleBadge');
  roleBadge.textContent = state.user.role;
  roleBadge.className = `role-badge ${state.user.role}`;
  el('userNameLabel').textContent = state.user.fullName;
  el('userDeptLabel').textContent = state.user.department;

  if (state.user.role === 'employee') {
    employeeSection.classList.remove('hidden');
    adminSection.classList.add('hidden');
    empNav.classList.remove('hidden');
    adminNav.classList.add('hidden');

    el('empBannerName').textContent = `${state.user.fullName} (${state.user.email || state.user.username})`;
    el('ticketEmpName').value = state.user.fullName;
    el('ticketEmail').value = state.user.email || '';
    el('ticketDepartment').value = state.user.department;
    switchEmpTab(state.empTab || 'create');
    Promise.all([loadEmployeeTickets(), loadEmails()]);
  } else {
    employeeSection.classList.add('hidden');
    adminSection.classList.remove('hidden');
    empNav.classList.add('hidden');
    adminNav.classList.remove('hidden');
    switchAdminTab('tickets');
    Promise.all([loadAdminTickets(), loadEmails(), loadAdminUsers()]);
  }
}

function applyPublicConfig() {
  const cfg = state.config;
  document.querySelectorAll('.brand-lockup h1, .brand-name').forEach((n) => {
    n.textContent = cfg.companyName || 'RaiseTicket';
  });
  const supEmailLink = el('supportEmailLink');
  if (supEmailLink) {
    supEmailLink.href = `mailto:${encodeURIComponent(cfg.supportEmail)}?subject=Support%20Inquiry`;
    supEmailLink.textContent = cfg.supportEmail;
  }
  const supPhoneLink = el('supportPhoneLink');
  if (supPhoneLink) {
    supPhoneLink.href = `tel:${cfg.supportPhone.replace(/\s+/g, '')}`;
    supPhoneLink.textContent = cfg.supportPhone;
  }
  const urgLink = el('urgentEmailLink');
  if (urgLink) {
    urgLink.href = `mailto:${encodeURIComponent(cfg.urgentEmail)}?subject=URGENT%20Escalation`;
    urgLink.textContent = `${cfg.urgentEmail} (2h SLA)`;
  }
  const regTab = el('tabRegister');
  if (regTab) {
    regTab.classList.toggle('hidden', !cfg.allowSelfRegister);
    if (!cfg.allowSelfRegister && regTab.classList.contains('active')) {
      el('tabLogin').click();
    }
  }
}

async function bootstrap() {
  try {
    const cfgRes = await api('/api/config/public');
    if (cfgRes.config) state.config = cfgRes.config;
  } catch {
    // Keep defaults
  }
  applyPublicConfig();

  try {
    const data = await api('/api/auth/me');
    state.user = data.user;
  } catch {
    state.user = null;
  }
  showView();
}

// --- Auth Tabs & Forms ---
el('tabLogin').addEventListener('click', () => {
  el('tabLogin').classList.add('active');
  el('tabRegister').classList.remove('active');
  el('loginForm').classList.remove('hidden');
  el('registerForm').classList.add('hidden');
  el('forgotForm').classList.add('hidden');
});

el('tabRegister').addEventListener('click', () => {
  el('tabRegister').classList.add('active');
  el('tabLogin').classList.remove('active');
  el('registerForm').classList.remove('hidden');
  el('loginForm').classList.add('hidden');
  el('forgotForm').classList.add('hidden');
});

el('showForgotBtn').addEventListener('click', () => {
  state.forgotStep = 1;
  el('loginForm').classList.add('hidden');
  el('registerForm').classList.add('hidden');
  el('forgotForm').classList.remove('hidden');
  el('forgotStep2').classList.add('hidden');
  el('forgotOtp').required = false;
  el('forgotNewPassword').required = false;
  el('forgotSubmitBtn').textContent = 'Send OTP';
  el('forgotError').classList.add('hidden');
  el('forgotSuccess').classList.add('hidden');
});

el('backToLoginBtn').addEventListener('click', () => {
  el('forgotForm').classList.add('hidden');
  el('loginForm').classList.remove('hidden');
});

el('forgotForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('forgotError');
  const okEl = el('forgotSuccess');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const identifier = el('forgotIdentifier').value.trim();

  await withSubmitLock(e.target, state.forgotStep === 1 ? 'Sending OTP...' : 'Resetting...', async () => {
    try {
      if (state.forgotStep === 1) {
        const res = await api('/api/auth/forgot-password', {
          method: 'POST',
          body: JSON.stringify({ username: identifier }),
        });
        state.forgotStep = 2;
        el('forgotStep2').classList.remove('hidden');
        el('forgotOtp').required = true;
        el('forgotNewPassword').required = true;
        el('forgotSubmitBtn').textContent = 'Reset Password';
        okEl.textContent = res.message || 'OTP sent to your registered email.';
        okEl.classList.remove('hidden');
      } else {
        await api('/api/auth/reset-password', {
          method: 'POST',
          body: JSON.stringify({
            username: identifier,
            otp: el('forgotOtp').value,
            newPassword: el('forgotNewPassword').value,
          }),
        });
        okEl.textContent = 'Password reset successfully. You can now sign in.';
        okEl.classList.remove('hidden');
        e.target.reset();
        setTimeout(() => {
          el('forgotForm').classList.add('hidden');
          el('loginForm').classList.remove('hidden');
        }, 1200);
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
});

el('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('loginError');
  errEl.classList.add('hidden');
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username: el('loginUsername').value,
        password: el('loginPassword').value,
      }),
    });
    state.user = data.user;
    state.empTab = 'create';
    e.target.reset();
    showView();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

el('registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('registerError');
  errEl.classList.add('hidden');
  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        fullName: el('regFullName').value,
        email: el('regEmail').value,
        department: el('regDepartment').value,
        username: el('regUsername').value,
        password: el('regPassword').value,
      }),
    });
    state.user = data.user;
    state.empTab = 'create';
    e.target.reset();
    showView();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

el('logoutBtn').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' });
  state.user = null;
  state.tickets = [];
  resetTicketForm();
  showView();
});

// --- Sidebar Navigation & Interactive SLA Strip ---
document.querySelectorAll('[data-emp-tab]').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchEmpTab(btn.dataset.empTab);
  });
});

document.querySelectorAll('[data-admin-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#adminNav .nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    switchAdminTab('tickets');
    el('adminFilterStatus').value = btn.dataset.adminFilter;
    loadAdminTickets();
  });
});

document.querySelectorAll('[data-admin-tab="analytics"], [data-admin-tab="emails"], [data-admin-tab="users"], [data-admin-tab="settings"]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('#adminNav .nav-item').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    switchAdminTab(btn.dataset.adminTab);
  });
});

// --- Change Password Modal ---
el('changePasswordBtn').addEventListener('click', () => {
  el('changePasswordForm').reset();
  el('cpError').classList.add('hidden');
  el('cpSuccess').classList.add('hidden');
  el('changePasswordModal').classList.remove('hidden');
});

el('closeCpModalBtn').addEventListener('click', () => {
  el('changePasswordModal').classList.add('hidden');
});

el('changePasswordModal').addEventListener('click', (e) => {
  if (e.target === el('changePasswordModal')) el('changePasswordModal').classList.add('hidden');
});

el('changePasswordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('cpError');
  const okEl = el('cpSuccess');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  await withSubmitLock(e.target, 'Updating...', async () => {
    try {
      await api('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify({
          currentPassword: el('cpCurrentPassword').value,
          newPassword: el('cpNewPassword').value,
        }),
      });
      okEl.textContent = 'Password updated successfully.';
      okEl.classList.remove('hidden');
      e.target.reset();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
});

document.querySelectorAll('#slaStrip .sla-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    el('ticketPriority').value = chip.dataset.prio;
    syncSlaStrip(chip.dataset.prio);
  });
});

el('ticketPriority').addEventListener('change', (e) => {
  syncSlaStrip(e.target.value);
});

// --- File Attachment Drag & Drop ---
function setPendingAttachment(file) {
  const errEl = el('ticketFormError');
  errEl.classList.add('hidden');
  if (!file) {
    state.pendingAttachment = null;
    el('ticketAttachment').value = '';
    el('dropZoneText').classList.remove('hidden');
    el('dropZoneFile').classList.add('hidden');
    return;
  }
  if (file.size > 3 * 1024 * 1024) {
    errEl.textContent = 'Attachment exceeds 3MB limit.';
    errEl.classList.remove('hidden');
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    state.pendingAttachment = {
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      dataBase64: reader.result,
    };
    el('attachmentFileName').textContent = `${file.name} (${Math.max(1, Math.round(file.size / 1024))} KB)`;
    el('dropZoneText').classList.add('hidden');
    el('dropZoneFile').classList.remove('hidden');
  };
  reader.readAsDataURL(file);
}

el('dropZone').addEventListener('click', (e) => {
  if (e.target === el('clearAttachmentBtn')) return;
  el('ticketAttachment').click();
});

el('dropZone').addEventListener('dragover', (e) => {
  e.preventDefault();
  el('dropZone').classList.add('drag-over');
});

el('dropZone').addEventListener('dragleave', () => {
  el('dropZone').classList.remove('drag-over');
});

el('dropZone').addEventListener('drop', (e) => {
  e.preventDefault();
  el('dropZone').classList.remove('drag-over');
  const file = e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) setPendingAttachment(file);
});

el('ticketAttachment').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (file) setPendingAttachment(file);
});

el('clearAttachmentBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  setPendingAttachment(null);
});

// --- Employee Flow ---
function resetTicketForm() {
  el('editTicketId').value = '';
  el('ticketFormTitle').textContent = 'Generate New Ticket';
  el('ticketSubmitBtn').textContent = 'Generate Ticket';
  el('cancelEditBtn').classList.add('hidden');
  el('ticketForm').reset();
  setPendingAttachment(null);
  if (state.user) {
    el('ticketEmpName').value = state.user.fullName;
    el('ticketEmail').value = state.user.email || '';
    el('ticketDepartment').value = state.user.department;
  }
  el('ticketPriority').value = 'Medium';
  el('ticketContactPref').value = 'In-App';
  syncSlaStrip('Medium');
}

el('copySupportEmailBtn').addEventListener('click', async () => {
  const btn = el('copySupportEmailBtn');
  const email = state.config.supportEmail || 'ticketdesk60@gmail.com';
  try {
    await navigator.clipboard.writeText(email);
    btn.textContent = 'Copied!';
    setTimeout(() => {
      btn.textContent = 'Copy';
    }, 1500);
  } catch {
    btn.textContent = email;
  }
});

el('cancelEditBtn').addEventListener('click', () => {
  el('ticketFormError').classList.add('hidden');
  el('ticketFormSuccess').classList.add('hidden');
  resetTicketForm();
});

el('ticketForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('ticketFormError');
  const okEl = el('ticketFormSuccess');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');

  const editId = el('editTicketId').value;
  const payload = {
    contactEmail: el('ticketEmail').value,
    contactPhone: el('ticketPhone').value,
    contactPreference: el('ticketContactPref').value,
    department: el('ticketDepartment').value,
    category: el('ticketCategory').value,
    priority: el('ticketPriority').value,
    subject: el('ticketSubject').value,
    description: el('ticketDescription').value,
    attachment: state.pendingAttachment,
  };

  const submitBtn = el('ticketSubmitBtn');
  const prevBtnText = submitBtn.textContent;
  submitBtn.disabled = true;
  submitBtn.textContent = editId ? 'Saving...' : 'Generating...';

  try {
    if (editId) {
      const data = await api(`/api/tickets/${editId}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      okEl.textContent = `Updated ticket ${data.ticket.ticketCode}.`;
    } else {
      const data = await api('/api/tickets', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      okEl.textContent = `Ticket ${data.ticket.ticketCode} generated (${data.ticket.slaTarget}).`;
    }
    okEl.classList.remove('hidden');
    resetTicketForm();
    await loadEmployeeTickets();
    await loadEmails();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
    if (el('editTicketId').value === '') {
      submitBtn.textContent = 'Generate Ticket';
    } else {
      submitBtn.textContent = prevBtnText;
    }
  }
});

async function loadEmails() {
  if (!state.user) return;
  const data = await api('/api/emails');
  const emails = data.emails || [];
  const isAdmin = state.user.role === 'admin';
  const countEl = el(isAdmin ? 'adminEmailCount' : 'empEmailCount');
  const listEl = el(isAdmin ? 'adminEmailList' : 'empEmailList');
  if (countEl) countEl.textContent = emails.length;
  if (!listEl) return;

  if (emails.length === 0) {
    listEl.innerHTML = '<div class="empty-state">No email notifications recorded yet.</div>';
    return;
  }

  listEl.innerHTML = emails
    .map(
      (m) => `
      <div class="ticket-item">
        <div class="ticket-top">
          <span class="ticket-code">To: ${escapeHtml(m.recipientEmail)} (${escapeHtml(m.recipientRole)})</span>
          <div class="badges">
            <span class="badge mail-${escapeHtml(m.deliveryStatus)}">${escapeHtml(m.deliveryStatus)}</span>
          </div>
        </div>
        <h3 class="ticket-subject">${escapeHtml(m.subject)}</h3>
        <p class="ticket-desc">${escapeHtml(m.body)}</p>
        <div class="ticket-meta">
          <span><strong>Sent:</strong> ${escapeHtml(formatDate(m.createdAt))}</span>
          ${m.errorMessage ? `<span style="color:var(--danger);"><strong>Error:</strong> ${escapeHtml(m.errorMessage)}</span>` : ''}
        </div>
      </div>
    `
    )
    .join('');
}

async function loadEmployeeTickets() {
  const data = await api('/api/tickets');
  state.tickets = data.tickets;
  renderEmployeeTickets();
}

function renderEmployeeTickets() {
  const list = el('employeeTicketList');
  el('empTicketCount').textContent = state.tickets.length;

  if (state.tickets.length === 0) {
    list.innerHTML = '<div class="empty-state">You have not generated any tickets yet.</div>';
    return;
  }

  list.innerHTML = state.tickets
    .map(
      (t) => `
      <div class="ticket-item">
        <div class="ticket-top">
          <span class="ticket-code">${escapeHtml(t.ticketCode)}</span>
          <div class="badges">
            <span class="badge priority-${escapeHtml(t.priority)}">${escapeHtml(t.priority)}</span>
            <span class="badge ${statusClass(t.status)}">${escapeHtml(t.status)}</span>
          </div>
        </div>
        <h3 class="ticket-subject">${escapeHtml(t.subject)}</h3>
        <p class="ticket-desc">${escapeHtml(t.description)}</p>
        <div class="ticket-meta">
          <span><strong>Category:</strong> ${escapeHtml(t.category)}</span>
          <span><strong>Dept:</strong> ${escapeHtml(t.department)}</span>
          <span><strong>SLA:</strong> ${escapeHtml(t.slaTarget || 'Within 24 Hours')}</span>
          ${t.contactEmail ? `<span><strong>Email:</strong> ${escapeHtml(t.contactEmail)}</span>` : ''}
          ${t.contactPhone ? `<span><strong>Phone:</strong> ${escapeHtml(t.contactPhone)}</span>` : ''}
          <span><strong>Contact via:</strong> ${escapeHtml(t.contactPreference || 'In-App')}</span>
          <span><strong>Created:</strong> ${escapeHtml(formatDate(t.createdAt))}</span>
        </div>
        ${t.hasAttachment
          ? `<a class="attachment-chip" href="/api/tickets/${t.id}/attachment" target="_blank" rel="noopener noreferrer">Attachment: ${escapeHtml(t.attachmentName)}</a>`
          : ''
        }
        ${t.adminNotes
          ? `<div class="admin-note-preview"><strong>Admin Note:</strong> ${escapeHtml(t.adminNotes)}</div>`
          : ''
        }
        <div style="margin-top:10px; display:flex; gap:8px; flex-wrap:wrap;">
          <button type="button" class="btn btn-sm btn-outline emp-thread-btn" data-id="${t.id}">Conversation</button>
          ${t.status === 'Open'
          ? `<button type="button" class="btn btn-sm btn-outline edit-ticket-btn" data-id="${t.id}">Edit Details</button>
                 <button type="button" class="btn btn-sm btn-danger-outline delete-ticket-btn" data-id="${t.id}" data-code="${escapeHtml(t.ticketCode)}">Delete</button>`
          : ''
        }
        </div>
      </div>
    `
    )
    .join('');

  list.querySelectorAll('.emp-thread-btn').forEach((btn) => {
    btn.addEventListener('click', () => openEmpThreadModal(Number(btn.dataset.id)));
  });

  list.querySelectorAll('.edit-ticket-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ticket = state.tickets.find((x) => x.id === Number(btn.dataset.id));
      if (!ticket) return;
      el('editTicketId').value = ticket.id;
      el('ticketFormTitle').textContent = `Edit Ticket ${ticket.ticketCode}`;
      el('ticketSubmitBtn').textContent = 'Save Details';
      el('cancelEditBtn').classList.remove('hidden');
      el('ticketEmail').value = ticket.contactEmail || '';
      el('ticketPhone').value = ticket.contactPhone || '';
      el('ticketContactPref').value = ticket.contactPreference || 'In-App';
      el('ticketDepartment').value = ticket.department;
      el('ticketCategory').value = ticket.category;
      el('ticketPriority').value = ticket.priority;
      syncSlaStrip(ticket.priority);
      el('ticketSubject').value = ticket.subject;
      el('ticketDescription').value = ticket.description;
      el('ticketFormError').classList.add('hidden');
      el('ticketFormSuccess').classList.add('hidden');
      switchEmpTab('create');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  list.querySelectorAll('.delete-ticket-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.dataset.code || '';
      if (!window.confirm(`Delete ticket ${code}? This cannot be undone.`)) return;
      btn.disabled = true;
      try {
        await api(`/api/tickets/${btn.dataset.id}`, { method: 'DELETE' });
        await loadEmployeeTickets();
        await loadEmails();
      } catch (err) {
        alert(err.message);
        btn.disabled = false;
      }
    });
  });
}

async function loadAdminUsers() {
  if (!state.user || state.user.role !== 'admin') return;
  const data = await api('/api/admin/users');
  const users = data.users || [];
  el('adminUserCount').textContent = users.length;
  const list = el('adminUserList');
  if (users.length === 0) {
    list.innerHTML = '<div class="empty-state">No users found.</div>';
    return;
  }

  list.innerHTML = users
    .map(
      (u) => `
      <div class="ticket-item">
        <div class="ticket-top">
          <span class="ticket-code">@${escapeHtml(u.username)}</span>
          <div class="badges">
            <span class="role-badge ${escapeHtml(u.role)}">${escapeHtml(u.role)}</span>
            <span class="badge ${u.isActive ? 'user-active' : 'user-inactive'}">${u.isActive ? 'Active' : 'Deactivated'}</span>
          </div>
        </div>
        <h3 class="ticket-subject">${escapeHtml(u.fullName)}</h3>
        <div class="ticket-meta">
          <span><strong>Email:</strong> ${escapeHtml(u.email || 'None')}</span>
          <span><strong>Dept:</strong> ${escapeHtml(u.department)}</span>
        </div>
        ${u.id !== state.user.id
          ? `<div style="margin-top:10px;">
                 <button type="button" class="btn btn-sm btn-outline toggle-user-btn" data-id="${u.id}" data-active="${u.isActive ? '1' : '0'}">
                   ${u.isActive ? 'Deactivate' : 'Activate'}
                 </button>
               </div>`
          : `<div style="margin-top:8px; font-size:12px; color:var(--muted);">Current signed-in admin</div>`
        }
      </div>
    `
    )
    .join('');

  list.querySelectorAll('.toggle-user-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const currentlyActive = btn.dataset.active === '1';
      await api(`/api/admin/users/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !currentlyActive }),
      });
      await loadAdminUsers();
    });
  });
}

el('adminCreateUserForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('adminUserError');
  const okEl = el('adminUserSuccess');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');

  try {
    const data = await api('/api/admin/users', {
      method: 'POST',
      body: JSON.stringify({
        fullName: el('newUserFullName').value,
        email: el('newUserEmail').value,
        department: el('newUserDept').value,
        role: el('newUserRole').value,
        username: el('newUserUsername').value,
        password: el('newUserPassword').value,
      }),
    });
    okEl.textContent = `Created ${data.user.role} account @${data.user.username}.`;
    okEl.classList.remove('hidden');
    e.target.reset();
    await loadAdminUsers();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

function renderBarList(elementId, items, total, usePriorityClass = false) {
  const container = el(elementId);
  if (!items || items.length === 0 || total === 0) {
    container.innerHTML = '<div class="helper-text">No ticket data yet.</div>';
    return;
  }
  container.innerHTML = items
    .map((item) => {
      const pct = Math.round((item.count / total) * 100);
      const cls = usePriorityClass ? `prio-${escapeHtml(item.label)}` : '';
      return `
        <div>
          <div class="bar-row-head">
            <span>${escapeHtml(item.label)}</span>
            <span>${item.count} (${pct}%)</span>
          </div>
          <div class="bar-track">
            <div class="bar-fill ${cls}" style="width:${pct}%"></div>
          </div>
        </div>
      `;
    })
    .join('');
}

async function loadAdminAnalytics() {
  if (!state.user || state.user.role !== 'admin') return;
  const data = await api('/api/admin/analytics');
  const a = data.analytics;
  const activeBacklog = a.openCount + a.inProgressCount;

  el('analyticsKpis').innerHTML = `
    <div class="stat-card"><div class="stat-label">Total Complaints</div><div class="stat-value">${a.totalTickets}</div></div>
    <div class="stat-card"><div class="stat-label">Resolution Rate</div><div class="stat-value">${a.resolutionRate}%</div></div>
    <div class="stat-card"><div class="stat-label">Avg Resolution Time</div><div class="stat-value">${a.avgResolutionHours}h</div></div>
    <div class="stat-card"><div class="stat-label">Active Backlog</div><div class="stat-value">${activeBacklog}</div></div>
  `;

  renderBarList('analyticsByCategory', a.byCategory, a.totalTickets);
  renderBarList('analyticsByDepartment', a.byDepartment, a.totalTickets);
  renderBarList('analyticsByPriority', a.byPriority, a.totalTickets, true);
}

async function loadAdminSettings() {
  if (!state.user || state.user.role !== 'admin') return;
  const data = await api('/api/admin/settings');
  const cfg = data.config;
  state.config = cfg;
  el('cfgCompanyName').value = cfg.companyName;
  el('cfgSupportEmail').value = cfg.supportEmail;
  el('cfgSupportPhone').value = cfg.supportPhone;
  el('cfgUrgentEmail').value = cfg.urgentEmail;
  el('cfgAllowedDomains').value = cfg.allowedEmailDomains || '';
  el('cfgAllowSelfRegister').checked = Boolean(cfg.allowSelfRegister);
  el('settingsError').classList.add('hidden');
  el('settingsSuccess').classList.add('hidden');
}

el('adminSettingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('settingsError');
  const okEl = el('settingsSuccess');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  await withSubmitLock(e.target, 'Saving...', async () => {
    try {
      const data = await api('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({
          companyName: el('cfgCompanyName').value,
          supportEmail: el('cfgSupportEmail').value,
          supportPhone: el('cfgSupportPhone').value,
          urgentEmail: el('cfgUrgentEmail').value,
          allowedEmailDomains: el('cfgAllowedDomains').value,
          allowSelfRegister: el('cfgAllowSelfRegister').checked,
        }),
      });
      state.config = data.config;
      applyPublicConfig();
      okEl.textContent = 'Settings saved.';
      okEl.classList.remove('hidden');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
});

// --- Admin Flow ---
async function loadAdminTickets(isBackground = false) {
  const seq = ++adminTicketsSeq;
  const params = new URLSearchParams();
  const search = el('adminSearch').value.trim();
  const status = el('adminFilterStatus').value;
  const priority = el('adminFilterPriority').value;
  const category = el('adminFilterCategory').value;
  if (search) params.set('search', search);
  if (status) params.set('status', status);
  if (priority) params.set('priority', priority);
  if (category) params.set('category', category);

  const query = params.toString() ? `?${params.toString()}` : '';
  const data = await api(`/api/tickets${query}`);
  if (seq !== adminTicketsSeq) return;
  state.tickets = data.tickets;
  el('adminTotalBadge').textContent = state.tickets.length;
  renderAdminStats();
  renderAdminTickets(isBackground);
}

function renderAdminStats() {
  const total = state.tickets.length;
  const open = state.tickets.filter((t) => t.status === 'Open').length;
  const inProgress = state.tickets.filter((t) => t.status === 'In Progress').length;
  const resolved = state.tickets.filter((t) => t.status === 'Resolved' || t.status === 'Closed').length;

  el('adminStats').innerHTML = `
    <div class="stat-card">
      <div><div class="stat-label">Total Complaints</div><div class="stat-value">${total}</div></div>
      <div class="stat-icon teal"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg></div>
    </div>
    <div class="stat-card">
      <div><div class="stat-label">Open Queue</div><div class="stat-value">${open}</div></div>
      <div class="stat-icon blue"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg></div>
    </div>
    <div class="stat-card">
      <div><div class="stat-label">In Progress</div><div class="stat-value">${inProgress}</div></div>
      <div class="stat-icon amber"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg></div>
    </div>
    <div class="stat-card">
      <div><div class="stat-label">Resolved / Closed</div><div class="stat-value">${resolved}</div></div>
      <div class="stat-icon green"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg></div>
    </div>
  `;
}

function renderAdminTickets(isBackground = false) {
  const list = el('adminTicketList');
  if (state.tickets.length === 0) {
    list.innerHTML = '<div class="empty-state">No employee complaints match the current filters.</div>';
    state.selectedTicketId = null;
    el('adminDetailEmpty').classList.remove('hidden');
    el('adminDetailContent').classList.add('hidden');
    return;
  }

  const prevSelected = state.selectedTicketId;
  if (!state.selectedTicketId || !state.tickets.some((t) => t.id === state.selectedTicketId)) {
    state.selectedTicketId = state.tickets[0].id;
  }

  list.innerHTML = state.tickets
    .map(
      (t) => `
      <div class="ticket-item clickable admin-ticket-card ${t.id === state.selectedTicketId ? 'selected' : ''}" data-id="${t.id}">
        <div class="ticket-top">
          <span class="ticket-code">${escapeHtml(t.ticketCode)}</span>
          <div class="badges">
            <span class="badge priority-${escapeHtml(t.priority)}">${escapeHtml(t.priority)}</span>
            <span class="badge ${statusClass(t.status)}">${escapeHtml(t.status)}</span>
          </div>
        </div>
        <h3 class="ticket-subject">${escapeHtml(t.subject)}</h3>
        <div class="ticket-meta">
          <span><strong>${escapeHtml(t.employeeName)}</strong> · ${escapeHtml(t.department)}</span>
          <span>${escapeHtml(t.category)}</span>
          <span>${escapeHtml(formatDate(t.createdAt))}</span>
        </div>
      </div>
    `
    )
    .join('');

  list.querySelectorAll('.admin-ticket-card').forEach((card) => {
    card.addEventListener('click', () => {
      state.selectedTicketId = Number(card.dataset.id);
      list.querySelectorAll('.admin-ticket-card').forEach((c) => {
        c.classList.toggle('selected', Number(c.dataset.id) === state.selectedTicketId);
      });
      openAdminDetail(state.selectedTicketId);
    });
  });

  const detailAlreadyOpen =
    isBackground &&
    prevSelected === state.selectedTicketId &&
    el('modalTicketId').value === String(state.selectedTicketId) &&
    !el('adminDetailContent').classList.contains('hidden');

  if (!detailAlreadyOpen) {
    openAdminDetail(state.selectedTicketId);
  }
}

function openAdminDetail(ticketId) {
  const ticket = state.tickets.find((t) => t.id === ticketId);
  if (!ticket) return;
  el('adminDetailEmpty').classList.add('hidden');
  el('adminDetailContent').classList.remove('hidden');

  el('modalTicketId').value = ticket.id;
  el('modalCode').textContent = ticket.ticketCode;
  el('modalTitle').textContent = ticket.subject;
  el('modalMeta').innerHTML = `
    <span><strong>Employee:</strong> ${escapeHtml(ticket.employeeName)}</span>
    <span><strong>Department:</strong> ${escapeHtml(ticket.department)}</span>
    <span><strong>Category:</strong> ${escapeHtml(ticket.category)}</span>
    <span><strong>Priority:</strong> ${escapeHtml(ticket.priority)} (${escapeHtml(ticket.slaTarget || 'Within 24 Hours')})</span>
    ${ticket.contactEmail ? `<span><strong>Email:</strong> ${escapeHtml(ticket.contactEmail)}</span>` : ''}
    ${ticket.contactPhone ? `<span><strong>Phone:</strong> ${escapeHtml(ticket.contactPhone)}</span>` : ''}
    <span><strong>Preferred Contact:</strong> ${escapeHtml(ticket.contactPreference || 'In-App')}</span>
    <span><strong>Created:</strong> ${escapeHtml(formatDate(ticket.createdAt))}</span>
  `;
  const targetEmail = ticket.contactEmail || ticket.employeeEmail || '';
  const emailBtn = el('modalEmailEmployeeBtn');
  if (targetEmail) {
    const subj = encodeURIComponent(`[${ticket.ticketCode}] Update on your ticket: ${ticket.subject}`);
    emailBtn.href = `mailto:${encodeURIComponent(targetEmail)}?subject=${subj}`;
    emailBtn.classList.remove('hidden');
  } else {
    emailBtn.classList.add('hidden');
  }

  el('replyToLabel').textContent = targetEmail ? `To: ${targetEmail}` : 'No email on file';
  el('replySubject').value = `Re: [${ticket.ticketCode}] ${ticket.subject}`;
  el('replyMessage').value = '';
  el('replyError').classList.add('hidden');
  el('replySuccess').classList.add('hidden');
  el('sendReplyBtn').disabled = !targetEmail;

  el('modalDescription').textContent = ticket.description;
  const attachWrap = el('modalAttachmentWrap');
  const attachLink = el('modalAttachmentLink');
  if (ticket.hasAttachment) {
    attachLink.href = `/api/tickets/${ticket.id}/attachment`;
    attachLink.textContent = `View / Download: ${ticket.attachmentName}`;
    attachWrap.classList.remove('hidden');
  } else {
    attachWrap.classList.add('hidden');
  }
  el('modalStatus').value = ticket.status;
  el('modalAdminNotes').value = ticket.adminNotes || '';
  el('modalError').classList.add('hidden');
  el('modalSuccess').classList.add('hidden');
  el('adminCommentError').classList.add('hidden');
  el('adminCommentInput').value = '';
  loadThreadComments(ticket.id, 'adminThreadList');
}

async function loadThreadComments(ticketId, listElementId) {
  const listEl = el(listElementId);
  listEl.innerHTML = '<div class="helper-text">Loading conversation...</div>';
  try {
    const data = await api(`/api/tickets/${ticketId}/comments`);
    const comments = data.comments || [];
    if (comments.length === 0) {
      listEl.innerHTML = '<div class="helper-text">No comments yet. Start the conversation below.</div>';
      return;
    }
    listEl.innerHTML = comments
      .map(
        (c) => `
        <div class="thread-msg ${c.authorRole === 'admin' ? 'admin-msg' : ''}">
          <div class="thread-msg-head">
            <span><strong>${escapeHtml(c.authorName)}</strong> (${escapeHtml(c.authorRole)})</span>
            <span>${escapeHtml(formatDate(c.createdAt))}</span>
          </div>
          <div class="thread-msg-body">${escapeHtml(c.message)}</div>
        </div>
      `
      )
      .join('');
    listEl.scrollTop = listEl.scrollHeight;
  } catch (err) {
    listEl.innerHTML = `<div class="form-error">${escapeHtml(err.message)}</div>`;
  }
}

function openEmpThreadModal(ticketId) {
  const ticket = state.tickets.find((t) => t.id === ticketId);
  if (!ticket) return;
  el('empThreadTicketId').value = ticket.id;
  el('empThreadCode').textContent = ticket.ticketCode;
  el('empThreadTitle').textContent = ticket.subject;
  el('empCommentInput').value = '';
  el('empCommentError').classList.add('hidden');
  el('empThreadModal').classList.remove('hidden');
  loadThreadComments(ticket.id, 'empThreadList');
}

el('closeEmpThreadBtn').addEventListener('click', () => {
  el('empThreadModal').classList.add('hidden');
});

el('empThreadModal').addEventListener('click', (e) => {
  if (e.target === el('empThreadModal')) el('empThreadModal').classList.add('hidden');
});

el('empCommentForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('empCommentError');
  errEl.classList.add('hidden');
  const ticketId = el('empThreadTicketId').value;
  await withSubmitLock(e.target, 'Sending...', async () => {
    try {
      await api(`/api/tickets/${ticketId}/comments`, {
        method: 'POST',
        body: JSON.stringify({ message: el('empCommentInput').value }),
      });
      el('empCommentInput').value = '';
      await loadThreadComments(ticketId, 'empThreadList');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
});

el('adminCommentForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('adminCommentError');
  errEl.classList.add('hidden');
  const ticketId = el('modalTicketId').value;
  await withSubmitLock(e.target, 'Posting...', async () => {
    try {
      await api(`/api/tickets/${ticketId}/comments`, {
        method: 'POST',
        body: JSON.stringify({ message: el('adminCommentInput').value }),
      });
      el('adminCommentInput').value = '';
      await loadThreadComments(ticketId, 'adminThreadList');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
});

el('adminStatusForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('modalError');
  const okEl = el('modalSuccess');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const id = el('modalTicketId').value;

  await withSubmitLock(e.target, 'Updating...', async () => {
    try {
      await api(`/api/tickets/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: el('modalStatus').value,
          adminNotes: el('modalAdminNotes').value,
        }),
      });
      okEl.textContent = 'Status updated.';
      okEl.classList.remove('hidden');
      await loadAdminTickets();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
});

el('adminReplyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = el('replyError');
  const okEl = el('replySuccess');
  errEl.classList.add('hidden');
  okEl.classList.add('hidden');
  const id = el('modalTicketId').value;

  await withSubmitLock(e.target, 'Sending...', async () => {
    try {
      const data = await api(`/api/tickets/${id}/reply`, {
        method: 'POST',
        body: JSON.stringify({
          subject: el('replySubject').value,
          message: el('replyMessage').value,
        }),
      });
      okEl.textContent = `Mail reply ${data.email.deliveryStatus === 'sent' ? 'sent' : 'logged to outbox'} for ${data.email.recipientEmail}.`;
      okEl.classList.remove('hidden');
      el('replyMessage').value = '';
      await loadEmails();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });
});

el('adminSearch').addEventListener('input', () => {
  clearTimeout(adminSearchTimer);
  adminSearchTimer = setTimeout(() => {
    loadAdminTickets();
  }, 220);
});

['adminFilterStatus', 'adminFilterPriority', 'adminFilterCategory'].forEach((id) => {
  el(id).addEventListener('change', () => {
    loadAdminTickets();
  });
});

function closeMobileDrawer() {
  const sidebar = el('appSidebar');
  const backdrop = el('sidebarBackdrop');
  if (sidebar) sidebar.classList.remove('open');
  if (backdrop) backdrop.classList.add('hidden');
}

el('mobileMenuBtn')?.addEventListener('click', () => {
  el('appSidebar')?.classList.add('open');
  el('sidebarBackdrop')?.classList.remove('hidden');
});

el('mobileCloseBtn')?.addEventListener('click', closeMobileDrawer);
el('sidebarBackdrop')?.addEventListener('click', closeMobileDrawer);
document.querySelectorAll('.side-nav .nav-item, #changePasswordBtn, #logoutBtn').forEach((btn) => {
  btn.addEventListener('click', closeMobileDrawer);
});

bootstrap();

setInterval(() => {
  if (!state.user || document.hidden) return;
  const empThreadOpen = !el('empThreadModal').classList.contains('hidden');
  if (empThreadOpen) return;
  if (state.user.role === 'admin') {
    const activeEl = document.activeElement;
    const typingInDetail = activeEl && el('adminDetailPane').contains(activeEl);
    if (!typingInDetail) loadAdminTickets(true).catch(() => {});
  } else if (state.empTab === 'list') {
    loadEmployeeTickets().catch(() => {});
  }
}, 20000);

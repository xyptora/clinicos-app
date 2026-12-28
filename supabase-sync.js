/*
 * ClinicOS — Supabase Auth, Multi-User Sync, Realtime & RBAC Engine
 *
 * Hooks into the host ClinicOS app via window.ClinicOS (provided in index.html).
 * Works zero-build with @supabase/supabase-js v2 loaded via CDN.
 */
(function () {
  'use strict';

  const CONN_STORAGE_KEY = 'clinicos_sb_conn_v1';
  const ACTIVE_CLINIC_KEY = 'clinicos_sb_active_clinic_v1';
  const OUTBOX_STORAGE_KEY = 'clinicos_sb_outbox_v1';

  const DOC_KEYS = ['profile', 'website', 'growthTargets'];
  const COLLECTIONS = [
    'patients', 'staff', 'services', 'appointments', 'tasks',
    'bills', 'expenses', 'sops', 'dayClosings', 'clinicalRecords',
    'prescriptions', 'leads', 'queue', 'campaigns', 'consents',
    'inventory', 'documents', 'staffLeaves', 'waitlist', 'contactLogs'
  ];

  // Mirrors PostgreSQL RLS permissions in supabase/schema.sql (UX layer; DB enforces real security).
  const ROLE_LABELS = {
    owner: 'Owner',
    manager: 'Manager',
    doctor: 'Doctor',
    reception: 'Reception',
    staff: 'Staff'
  };

  const ROLE_COLORS = {
    owner: '#6657e8',
    manager: '#0c8a83',
    doctor: '#2463c5',
    reception: '#d46b27',
    staff: '#5d6c7e'
  };

  // All 22 ClinicOS pages/modules in sidebar order
  const PAGE_LABELS = {
    'Overview': 'Overview',
    'Owner Command': 'Owner Command',
    'Growth Engine': 'Growth Engine',
    'Patients': 'Patients',
    'Appointments': 'Appointments',
    'Clinical': 'Clinical Records',
    'Documents': 'Document Centre',
    'Prescriptions': 'Prescriptions',
    'Calendar': 'Doctor Calendar',
    'Queue': 'OPD Queue',
    'CRM': 'Patient CRM',
    'AI Desk': 'AI Desk',
    'Inventory': 'Inventory',
    'Website': 'Mini Website',
    'Services': 'Services',
    'Staff': 'Staff',
    'Tasks & SOPs': 'Tasks & SOPs',
    'Billing': 'Billing',
    'Expenses': 'Expenses',
    'Day Closing': 'Day Closing',
    'Reports': 'Reports',
    'Settings': 'Settings & Backup'
  };

  const ALL_PAGES = Object.keys(PAGE_LABELS);

  const PAGE_GROUPS = [
    { name: 'Executive & Growth', pages: ['Overview', 'Owner Command', 'Growth Engine', 'Reports', 'AI Desk', 'Website'] },
    { name: 'Clinical & Patients', pages: ['Patients', 'Appointments', 'Calendar', 'Queue', 'Clinical', 'Prescriptions', 'Documents'] },
    { name: 'Front Desk & Operations', pages: ['CRM', 'Inventory', 'Services', 'Staff', 'Tasks & SOPs'] },
    { name: 'Finance & Admin', pages: ['Billing', 'Expenses', 'Day Closing', 'Settings'] }
  ];

  // Default role templates (Owner can customize per role AND per individual member).
  // Kept in sync with public.default_role_pages() in supabase/migration_permissions.sql.
  const DEFAULT_ROLE_PAGES = {
    owner: ALL_PAGES.slice(),
    manager: [
      'Overview', 'Patients', 'Appointments', 'Calendar', 'Queue', 'CRM',
      'Inventory', 'Services', 'Staff', 'Tasks & SOPs',
      'Billing', 'Expenses', 'Day Closing', 'Reports'
    ],
    doctor: [
      'Overview', 'Patients', 'Appointments', 'Clinical', 'Documents',
      'Prescriptions', 'Calendar', 'Queue', 'Tasks & SOPs'
    ],
    reception: [
      'Overview', 'Patients', 'Appointments', 'Calendar', 'Queue',
      'CRM', 'Billing', 'Tasks & SOPs'
    ],
    staff: [
      'Overview', 'Queue', 'Tasks & SOPs', 'Inventory', 'Services'
    ]
  };

  // Maps collections to pages that grant write access (mirrors migration_permissions.sql)
  const COLLECTION_WRITE_PAGES = {
    patients: ['Patients', 'Appointments', 'Queue', 'CRM'],
    appointments: ['Appointments', 'Calendar', 'Queue'],
    waitlist: ['Appointments', 'Queue'],
    queue: ['Queue', 'Appointments'],
    clinicalRecords: ['Clinical'],
    prescriptions: ['Prescriptions', 'Clinical'],
    documents: ['Documents', 'Clinical'],
    bills: ['Billing'],
    expenses: ['Expenses'],
    dayClosings: ['Day Closing'],
    leads: ['CRM', 'Growth Engine'],
    campaigns: ['CRM', 'Growth Engine'],
    contactLogs: ['Patients', 'CRM', 'Appointments'],
    inventory: ['Inventory'],
    services: ['Services'],
    staff: ['Staff'],
    staffLeaves: ['Staff'],
    tasks: ['Tasks & SOPs'],
    sops: ['Tasks & SOPs'],
    consents: ['Patients', 'Clinical', 'Settings']
  };

  // Internal state
  let sb = null;
  let session = null;
  let memberships = [];
  let activeClinic = null;
  let activeRole = null;
  let activeMember = null;
  let members = [];
  let invites = [];
  let auditLogs = [];
  let rolePermissions = null; // clinic_documents(doc_key='permissions') JSON object
  let clinicEntitlement = null; // from get_clinic_entitlement() RPC (Starter / Growth / Pro)
  let permissionsSchemaReady = true; // auto-detected on load
  let permTab = 'role'; // 'role' | 'member'
  let permSelectedRole = 'manager';
  let permSelectedMemberId = '';
  let realtimeChannel = null;
  let demoMode = false;
  let syncStatus = 'local'; // local | connecting | syncing | synced | offline | error
  let syncMessage = 'Local mode';
  let lastSyncedAt = null;
  let pendingRender = false;
  let syncTimer = null;
  let isSyncing = false;
  let suppressLocalSync = false;
  let outbox = loadOutbox();

  // Snapshots of last known server state: used to calculate exact minimal diffs
  let snapDocs = {};
  let snapRecords = {}; // { [collection]: Map<record_id, jsonString> }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function stableStringify(val) {
    if (val === null || typeof val !== 'object') return JSON.stringify(val);
    if (Array.isArray(val)) return '[' + val.map(stableStringify).join(',') + ']';
    const keys = Object.keys(val).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(val[k])).join(',') + '}';
  }

  function getConfig() {
    const base = window.CLINICOS_SUPABASE_CONFIG || {};
    let stored = {};
    try { stored = JSON.parse(localStorage.getItem(CONN_STORAGE_KEY) || '{}') || {}; } catch (_) {}
    return {
      url: String(stored.url || base.SUPABASE_URL || '').trim().replace(/\/+$/, ''),
      anonKey: String(stored.anonKey || base.SUPABASE_ANON_KEY || '').trim(),
      requireAuth: base.REQUIRE_AUTH_WHEN_CONFIGURED !== false,
      enableRealtime: base.ENABLE_REALTIME !== false,
      enableEmailFlows: base.ENABLE_EMAIL_FLOWS === true,
      debounceMs: Number(base.SYNC_DEBOUNCE_MS) > 0 ? Number(base.SYNC_DEBOUNCE_MS) : 250
    };
  }

  function isConfigured() {
    const cfg = getConfig();
    return /^https?:\/\//i.test(cfg.url) && cfg.anonKey.length > 20;
  }

  function getUnlockedPages() {
    if (!clinicEntitlement || demoMode) return ALL_PAGES.slice();
    if (clinicEntitlement.is_active === false || clinicEntitlement.status === 'suspended') return [];
    if (Array.isArray(clinicEntitlement.unlocked_pages)) {
      return clinicEntitlement.unlocked_pages.filter(p => ALL_PAGES.includes(p));
    }
    return ALL_PAGES.slice();
  }

  function getRolePages(role) {
    if (role === 'owner') return getUnlockedPages();
    const custom = rolePermissions && Array.isArray(rolePermissions[role])
      ? rolePermissions[role].filter(p => ALL_PAGES.includes(p))
      : null;
    return custom || (DEFAULT_ROLE_PAGES[role] ? DEFAULT_ROLE_PAGES[role].slice() : []);
  }

  function getEffectivePages() {
    if (!activeClinic || demoMode) return ALL_PAGES.slice();
    const layer1 = getUnlockedPages();
    if (!layer1.length) return activeRole === 'owner' ? ['Settings'] : [];
    if (activeRole === 'owner') return layer1;
    const layer1Set = new Set(layer1);
    const layer2 = Array.isArray(activeMember?.allowed_pages)
      ? activeMember.allowed_pages.filter(p => ALL_PAGES.includes(p))
      : getRolePages(activeRole);
    return layer2.filter(p => layer1Set.has(p));
  }

  function getFirstAllowedPage() {
    const allowed = getEffectivePages();
    return allowed.length ? allowed[0] : 'Overview';
  }

  function canWriteCollection(col) {
    if (!activeClinic || demoMode) return true;
    if (activeRole === 'owner') return true;
    const reqPages = COLLECTION_WRITE_PAGES[col] || [];
    const eff = new Set(getEffectivePages());
    return reqPages.some(p => eff.has(p));
  }

  function canWriteDoc(docKey) {
    if (!activeClinic || demoMode) return true;
    if (docKey === 'permissions') return activeRole === 'owner';
    if (activeRole === 'owner') return true;
    if (activeRole === 'manager') return ['profile', 'website', 'growthTargets'].includes(docKey);
    return false;
  }

  function canAccessPage(pageName) {
    if (!activeClinic || demoMode) return true;
    return getEffectivePages().includes(pageName);
  }

  function isOwner() {
    return activeRole === 'owner';
  }

  function isAdmin() {
    return activeRole === 'owner' || activeRole === 'manager';
  }

  function loadOutbox() {
    try {
      const parsed = JSON.parse(localStorage.getItem(OUTBOX_STORAGE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function saveOutbox() {
    try { localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(outbox)); } catch (_) {}
  }

  function getRecordId(collection, item) {
    if (!item || typeof item !== 'object') return '';
    if (item.id !== undefined && item.id !== null && String(item.id) !== '') return String(item.id);
    if (collection === 'dayClosings' && item.date) return String(item.date);
    return '';
  }

  function makeEmptyDbFromSeed() {
    const seed = window.ClinicOS?.getSeed ? window.ClinicOS.getSeed() : {};
    const empty = {
      profile: {
        clinic: activeClinic?.name || 'ClinicOS Clinic',
        owner: activeMember?.full_name || '',
        phone: activeClinic?.phone || '',
        city: activeClinic?.city || ''
      },
      website: structuredClone(seed.website || {}),
      growthTargets: { monthlyCollections: 0, newEnquiries: 0, completedVisits: 0, conversionRate: 0 }
    };
    for (const col of COLLECTIONS) empty[col] = [];
    return empty;
  }

  function resetSnapshotsFromDb(db) {
    snapDocs = {};
    for (const k of DOC_KEYS) {
      snapDocs[k] = stableStringify(db[k] ?? {});
    }
    snapRecords = {};
    for (const col of COLLECTIONS) {
      const map = new Map();
      const arr = Array.isArray(db[col]) ? db[col] : [];
      for (const item of arr) {
        const rid = getRecordId(col, item);
        if (rid) map.set(rid, stableStringify(item));
      }
      snapRecords[col] = map;
    }
  }

  // ---------------------------------------------------------------------------
  // STYLES & TOAST / TOPBAR UI
  // ---------------------------------------------------------------------------

  function injectStyles() {
    if (document.getElementById('clinicos-sb-styles')) return;
    const style = document.createElement('style');
    style.id = 'clinicos-sb-styles';
    style.textContent = `
      .sb-bar{display:flex;align-items:center;gap:8px;flex-wrap:nowrap}
      .sb-pill{display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border-radius:999px;border:1px solid var(--line,#e3eaf1);background:#fff;font-size:11px;font-weight:600;color:var(--ink,#172536);cursor:pointer;white-space:nowrap;min-height:32px}
      .sb-pill:hover{background:var(--soft,#f0edff)}
      .sb-dot{width:8px;height:8px;border-radius:50%;background:#94a3b8;flex-shrink:0}
      .sb-dot.synced{background:#16a34a;box-shadow:0 0 0 3px #16a34a26}
      .sb-dot.syncing,.sb-dot.connecting{background:#f59e0b;animation:sbPulse 1s ease-in-out infinite}
      .sb-dot.offline{background:#f97316}
      .sb-dot.error{background:#dc2626}
      .sb-dot.local{background:#6657e8}
      @keyframes sbPulse{0%,100%{opacity:1}50%{opacity:.4}}
      .sb-role{display:inline-flex;align-items:center;padding:4px 9px;border-radius:999px;font-size:10px;font-weight:700;color:#fff;letter-spacing:.3px;text-transform:uppercase;white-space:nowrap}
      .sb-clinic-select{width:auto!important;max-width:190px;min-height:32px!important;padding:5px 8px!important;font-size:12px!important;border-radius:999px!important}
      .sb-overlay{position:fixed;inset:0;z-index:1000;background:radial-gradient(circle at 12% 10%,#e9e4ff 0,transparent 35%),radial-gradient(circle at 88% 85%,#ffe6ef 0,transparent 35%),rgba(20,18,36,.72);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:16px;overflow:auto}
      .sb-card{width:min(460px,100%);background:#fff;border:1px solid #e9e6f5;border-radius:22px;padding:26px;box-shadow:0 12px 0 #e9e6f5,0 24px 60px rgba(20,18,36,.28);color:var(--ink,#25233a)}
      .sb-card.wide{width:min(580px,100%)}
      .sb-card h2{margin:0 0 6px;font-size:21px;letter-spacing:-.4px}
      .sb-card p{margin:0 0 16px;font-size:13px;color:var(--muted,#66788a);line-height:1.5}
      .sb-brand{display:inline-flex;align-items:center;gap:8px;font-weight:800;font-size:13px;color:#6657e8;margin-bottom:12px}
      .sb-brand i{width:10px;height:10px;border-radius:4px;background:#ff8eae;display:inline-block;box-shadow:0 2px 0 #d65f84}
      .sb-tabs{display:flex;gap:6px;margin-bottom:14px;background:#f4f2fc;padding:4px;border-radius:12px}
      .sb-tabs button{flex:1;border:0!important;box-shadow:none!important;background:transparent!important;border-radius:9px!important;padding:8px!important;font-size:12px;font-weight:600;color:#66617c!important;cursor:pointer;min-height:34px}
      .sb-tabs button.active{background:#fff!important;color:#25233a!important;box-shadow:0 2px 6px rgba(40,30,80,.08)!important}
      .sb-field{margin-bottom:12px}
      .sb-field label{display:block;font-size:11px;font-weight:600;color:#66617c;margin-bottom:5px}
      .sb-error{background:#fff0f2;color:#b42339;border:1px solid #f7c7d0;border-radius:10px;padding:9px 11px;font-size:12px;margin-bottom:12px}
      .sb-ok{background:#e8f8f2;color:#0f6f4c;border:1px solid #b5e8d4;border-radius:10px;padding:9px 11px;font-size:12px;margin-bottom:12px}
      .sb-actions{display:flex;flex-direction:column;gap:8px;margin-top:14px}
      .sb-links{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:12px;font-size:12px}
      .sb-link{background:none!important;border:0!important;box-shadow:none!important;color:#6657e8!important;cursor:pointer;padding:0!important;min-height:auto!important;font-size:12px;text-decoration:underline}
      .sb-toast{position:fixed;right:18px;bottom:18px;z-index:1200;background:#24213b;color:#fff;padding:11px 15px;border-radius:12px;font-size:12px;box-shadow:0 12px 30px rgba(0,0,0,.25);max-width:340px;opacity:0;transform:translateY(10px);transition:all .2s ease;pointer-events:none}
      .sb-toast.show{opacity:1;transform:translateY(0)}
      .sb-toast.error{background:#b42339}
      .sb-toast.ok{background:#127858}
      .sb-cloud-panel{border-top:4px solid #6657e8}
      .sb-meta-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin:12px 0 16px}
      .sb-meta-box{background:#f7f6ff;border:1px solid #e9e6f5;border-radius:12px;padding:10px 12px}
      .sb-meta-box small{display:block;font-size:10px;color:#77758d;text-transform:uppercase;letter-spacing:.4px}
      .sb-meta-box b{display:block;font-size:13px;margin-top:3px;overflow-wrap:anywhere}
      .sb-audit-item{display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--line,#e3eaf1);font-size:12px}
      .sb-audit-item:last-child{border:0}
      .sb-nav-hidden{display:none!important}
      @media(max-width:900px){.sb-meta-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.sb-clinic-select{display:none}}
      @media(max-width:600px){.sb-bar{gap:4px}.sb-role{display:none}.sb-pill span.sb-label-txt{display:none}}
    `;
    document.head.appendChild(style);
  }

  let toastTimer = null;
  function toast(msg, kind) {
    let el = document.getElementById('sbToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'sbToast';
      el.className = 'sb-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.className = 'sb-toast show ' + (kind || '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'sb-toast'; }, 3400);
  }

  function setStatus(status, message) {
    syncStatus = status;
    syncMessage = message || status;
    renderTopbarControls();
  }

  function renderTopbarControls() {
    const tools = document.querySelector('.toptools');
    if (!tools) return;
    let bar = document.getElementById('sbTopBar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'sbTopBar';
      bar.className = 'sb-bar';
      const todayEl = document.getElementById('today');
      if (todayEl) tools.insertBefore(bar, todayEl);
      else tools.appendChild(bar);
    }

    const outboxBadge = outbox.length ? ` (${outbox.length} queued)` : '';
    const dotClass = 'sb-dot ' + syncStatus;
    const roleBadge = activeRole
      ? `<span class="sb-role" style="background:${ROLE_COLORS[activeRole] || '#6657e8'}">${esc(ROLE_LABELS[activeRole] || activeRole)}</span>`
      : '';

    const clinicSwitcher = (memberships.length > 1 && activeClinic)
      ? `<select class="sb-clinic-select" aria-label="Switch clinic" onchange="window.ClinicOSCloud.switchClinic(this.value)">
          ${memberships.map(m => `<option value="${esc(m.clinic_id)}" ${m.clinic_id === activeClinic.id ? 'selected' : ''}>${esc(m.clinics?.name || 'Clinic')}</option>`).join('')}
        </select>`
      : '';

    let statusLabel = syncMessage + outboxBadge;
    let pillAction = 'window.ClinicOSCloud.openSettingsOrConnect()';
    if (!isConfigured()) {
      statusLabel = 'Connect Supabase';
      pillAction = 'window.ClinicOSCloud.openConnectionModal()';
    } else if (demoMode || !session) {
      statusLabel = 'Sign in to sync';
      pillAction = 'window.ClinicOSCloud.openAuthModal()';
    } else if (!activeClinic) {
      statusLabel = 'Setup clinic';
      pillAction = 'window.ClinicOSCloud.openClinicOnboardingModal()';
    }

    const showQuickSignOut = !!session && !demoMode && activeClinic && !canAccessPage('Settings');
    const showPwaInstall = !!(window.ClinicOSPWA && !window.ClinicOSPWA.isStandalone() && (window.ClinicOSPWA.isInstallable() || /iphone|ipad|ipod/i.test(window.navigator.userAgent || '')));
    bar.innerHTML = `
      ${clinicSwitcher}
      ${roleBadge}
      <button type="button" class="sb-pill" onclick="${pillAction}" title="${esc(statusLabel)}">
        <i class="${dotClass}"></i>
        <span class="sb-label-txt">${esc(statusLabel)}</span>
      </button>
      <button type="button" class="sb-pill" data-pwa-install data-pwa-auto="true" style="${showPwaInstall ? '' : 'display:none;'}border-color:#d4cdf0;color:#4e40c4" title="Install ClinicOS app">Install App</button>
      ${showQuickSignOut ? `<button type="button" class="sb-pill sb-signout" onclick="window.ClinicOSCloud.signOut()" title="Sign out">Sign out</button>` : ''}
    `;
  }

  function applyRoleNav() {
    document.querySelectorAll('#nav button[data-page]').forEach(btn => {
      const p = btn.dataset.page;
      const allowed = canAccessPage(p);
      btn.classList.toggle('sb-nav-hidden', !allowed);
    });
  }

  // ---------------------------------------------------------------------------
  // CONNECTION / AUTH / ONBOARDING MODALS
  // ---------------------------------------------------------------------------

  function closeOverlay() {
    const el = document.getElementById('sbOverlay');
    if (el) el.remove();
  }

  function showOverlay(html) {
    closeOverlay();
    const wrap = document.createElement('div');
    wrap.id = 'sbOverlay';
    wrap.className = 'sb-overlay';
    wrap.innerHTML = html;
    document.body.appendChild(wrap);
  }

  function openConnectionModal(noticeMsg) {
    const cfg = getConfig();
    showOverlay(`
      <div class="sb-card">
        <div class="sb-brand"><i></i> ClinicOS Cloud Sync</div>
        <h2>Connect Supabase</h2>
        <p>Link your ClinicOS dashboard to a Supabase project so owners, managers, doctors, and staff sync in real time with Role-Based Access Control.</p>
        ${noticeMsg ? `<div class="sb-ok">${esc(noticeMsg)}</div>` : ''}
        <div id="sbConnMsg"></div>
        <div class="sb-field">
          <label>Supabase Project URL</label>
          <input id="sbCfgUrl" type="url" placeholder="https://your-project.supabase.co" value="${esc(cfg.url)}" autocomplete="off">
        </div>
        <div class="sb-field">
          <label>Supabase Anon / Publishable Key</label>
          <textarea id="sbCfgKey" style="min-height:76px;font-family:monospace;font-size:11px" placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...">${esc(cfg.anonKey)}</textarea>
        </div>
        <div style="font-size:11px;color:#66788a;background:#f7f6ff;border:1px solid #e9e6f5;padding:10px;border-radius:10px;line-height:1.45">
          <b>Before connecting:</b> run <code>supabase/schema.sql</code> in your Supabase SQL Editor once. Never enter a <code>service_role</code> key in the browser.
        </div>
        <div class="sb-actions">
          <button type="button" class="btn primary" id="sbSaveConnBtn">Save &amp; Connect</button>
          <button type="button" class="btn" onclick="window.ClinicOSCloud.enterDemoMode()">Continue in Local Demo Mode</button>
        </div>
        ${cfg.url ? `<div class="sb-links"><button type="button" class="sb-link" onclick="window.ClinicOSCloud.clearConnection()">Clear saved credentials</button><button type="button" class="sb-link" onclick="window.ClinicOSCloud.closeOverlay()">Close</button></div>` : `<div class="sb-links"><span></span><button type="button" class="sb-link" onclick="window.ClinicOSCloud.closeOverlay()">Close</button></div>`}
      </div>
    `);

    document.getElementById('sbSaveConnBtn').onclick = async () => {
      const url = document.getElementById('sbCfgUrl').value.trim().replace(/\/+$/, '');
      const anonKey = document.getElementById('sbCfgKey').value.trim();
      const box = document.getElementById('sbConnMsg');
      if (!/^https?:\/\//i.test(url) || anonKey.length < 20) {
        box.innerHTML = `<div class="sb-error">Enter a valid Supabase Project URL and anon/publishable key.</div>`;
        return;
      }
      localStorage.setItem(CONN_STORAGE_KEY, JSON.stringify({ url, anonKey }));
      closeOverlay();
      await init();
    };
  }

  function clearConnection() {
    if (!confirm('Remove saved Supabase credentials from this browser?')) return;
    localStorage.removeItem(CONN_STORAGE_KEY);
    localStorage.removeItem(ACTIVE_CLINIC_KEY);
    detachRealtime();
    sb = null;
    session = null;
    activeClinic = null;
    activeRole = null;
    demoMode = true;
    setStatus('local', 'Local mode');
    applyRoleNav();
    closeOverlay();
    window.ClinicOS?.render();
    toast('Disconnected from Supabase.');
  }

  function openAuthModal(defaultTab = 'signin') {
    if (!isConfigured()) {
      openConnectionModal();
      return;
    }
    const cfg = getConfig();
    const emailFlowsOn = !!cfg.enableEmailFlows;
    if (!emailFlowsOn && defaultTab === 'magic') defaultTab = 'signin';
    const redirectUrl = window.location.href.split('#')[0].split('?')[0];
    showOverlay(`
      <form class="sb-card" id="sbAuthForm" novalidate>
        <div class="sb-brand"><i></i> ClinicOS Cloud Sync</div>
        <h2>Sign in to your clinic</h2>
        <p>Connected to <b style="color:#25233a">${esc(cfg.url.replace(/^https?:\/\//, ''))}</b>. Owners, managers, doctors, and staff each get synced access for their role.</p>
        <div class="sb-tabs">
          <button type="button" data-tab="signin" class="${defaultTab === 'signin' ? 'active' : ''}">Sign In</button>
          <button type="button" data-tab="signup" class="${defaultTab === 'signup' ? 'active' : ''}">Create Account</button>
          ${emailFlowsOn ? `<button type="button" data-tab="magic" class="${defaultTab === 'magic' ? 'active' : ''}">Magic Link</button>` : ''}
        </div>
        <div id="sbAuthMsg"></div>
        <div id="sbAuthNameWrap" class="sb-field" style="display:${defaultTab === 'signup' ? 'block' : 'none'}">
          <label>Full Name</label>
          <input id="sbAuthName" placeholder="Dr. Meera Sharma" autocomplete="name">
        </div>
        <div class="sb-field">
          <label>Work Email</label>
          <input id="sbAuthEmail" type="email" placeholder="you@clinic.com" autocomplete="email" required>
        </div>
        <div id="sbAuthPassWrap" class="sb-field" style="display:${defaultTab === 'magic' ? 'none' : 'block'}">
          <label>Password</label>
          <input id="sbAuthPass" type="password" placeholder="${defaultTab === 'signup' ? 'Min 6 chars: A-Z, a-z, 0-9, symbol' : 'Enter your password'}" autocomplete="${defaultTab === 'signup' ? 'new-password' : 'current-password'}">
        </div>
        <div class="sb-actions">
          <button type="submit" class="btn primary" id="sbAuthSubmit">${defaultTab === 'signup' ? 'Create Account' : defaultTab === 'magic' ? 'Send Magic Link' : 'Sign In'}</button>
          <button type="button" class="btn" onclick="window.ClinicOSCloud.enterDemoMode()">Use Offline Local Demo</button>
        </div>
        <div class="sb-links">
          <button type="button" class="sb-link" id="sbForgotBtn">Forgot password?</button>
          <button type="button" class="sb-link" id="sbResendBtn" style="display:none">Resend verification email</button>
          <button type="button" class="sb-link" onclick="window.ClinicOSCloud.openConnectionModal()">Change project</button>
        </div>
      </form>
    `);

    let mode = defaultTab;
    const form = document.getElementById('sbAuthForm');
    const msg = document.getElementById('sbAuthMsg');
    const nameWrap = document.getElementById('sbAuthNameWrap');
    const passWrap = document.getElementById('sbAuthPassWrap');
    const passInput = document.getElementById('sbAuthPass');
    const submitBtn = document.getElementById('sbAuthSubmit');
    const resendBtn = document.getElementById('sbResendBtn');
    const forgotBtn = document.getElementById('sbForgotBtn');

    function defaultLabel() {
      return mode === 'signup' ? 'Create Account' : mode === 'magic' ? 'Send Magic Link' : 'Sign In';
    }

    function friendlyAuthError(err) {
      const raw = String(err?.message || 'Authentication failed.');
      const low = raw.toLowerCase();
      if (low.includes('rate limit')) {
        return raw + ' — Supabase\'s free built-in email sender limits emails per hour. Ask your clinic owner to reset your password or configure custom SMTP later.';
      }
      if (low.includes('error sending confirmation email') || low.includes('error sending email')) {
        return raw + ' — Configure custom SMTP in Supabase or keep "Confirm email" disabled under Authentication → Sign In / Providers.';
      }
      if (low.includes('email not confirmed')) {
        resendBtn.style.display = emailFlowsOn ? 'inline' : 'none';
        forgotBtn.style.display = emailFlowsOn ? 'none' : 'inline';
        return 'Your email is not confirmed yet. Ask your clinic owner to confirm your account in Supabase Authentication → Users.';
      }
      if (low.includes('already registered')) {
        return 'An account with this email already exists. Switch to Sign In, or ask your clinic owner to reset your password.';
      }
      return raw;
    }

    document.querySelectorAll('.sb-tabs button').forEach(btn => {
      btn.onclick = () => {
        mode = btn.dataset.tab;
        document.querySelectorAll('.sb-tabs button').forEach(b => b.classList.toggle('active', b === btn));
        nameWrap.style.display = mode === 'signup' ? 'block' : 'none';
        passWrap.style.display = mode === 'magic' ? 'none' : 'block';
        passInput.setAttribute('autocomplete', mode === 'signup' ? 'new-password' : 'current-password');
        passInput.setAttribute('placeholder', mode === 'signup' ? 'Min 6 chars: A-Z, a-z, 0-9, symbol' : 'Enter your password');
        submitBtn.textContent = defaultLabel();
        resendBtn.style.display = 'none';
        forgotBtn.style.display = 'inline';
        msg.innerHTML = '';
      };
    });

    forgotBtn.onclick = async () => {
      if (!emailFlowsOn) {
        msg.innerHTML = `<div class="sb-ok">Ask your clinic owner to reset your password.</div>`;
        return;
      }
      const email = document.getElementById('sbAuthEmail').value.trim();
      if (!email) {
        msg.innerHTML = `<div class="sb-error">Enter your email above first.</div>`;
        return;
      }
      const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: redirectUrl });
      msg.innerHTML = error
        ? `<div class="sb-error">${esc(friendlyAuthError(error))}</div>`
        : `<div class="sb-ok">Password reset email sent to ${esc(email)}.</div>`;
    };

    resendBtn.onclick = async () => {
      const email = document.getElementById('sbAuthEmail').value.trim();
      if (!email) {
        msg.innerHTML = `<div class="sb-error">Enter your email above first.</div>`;
        return;
      }
      resendBtn.disabled = true;
      const { error } = await sb.auth.resend({
        type: 'signup',
        email,
        options: { emailRedirectTo: redirectUrl }
      });
      resendBtn.disabled = false;
      msg.innerHTML = error
        ? `<div class="sb-error">${esc(friendlyAuthError(error))}</div>`
        : `<div class="sb-ok">Verification email re-sent to ${esc(email)}. Check inbox and spam.</div>`;
    };

    form.onsubmit = async (e) => {
      e.preventDefault();
      const email = document.getElementById('sbAuthEmail').value.trim();
      const password = passInput.value;
      const fullName = document.getElementById('sbAuthName').value.trim();
      msg.innerHTML = '';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        msg.innerHTML = `<div class="sb-error">Please enter a valid email address.</div>`;
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = mode === 'signup' ? 'Creating account…' : mode === 'magic' ? 'Sending link…' : 'Signing in…';
      try {
        if (mode === 'magic') {
          const { error } = await sb.auth.signInWithOtp({
            email,
            options: { emailRedirectTo: redirectUrl }
          });
          if (error) throw error;
          msg.innerHTML = `<div class="sb-ok">Magic link sent! Check your inbox (and spam) for ${esc(email)}.</div>`;
        } else if (mode === 'signup') {
          if (password.length < 6) throw new Error('Password must be at least 6 characters.');
          const { data, error } = await sb.auth.signUp({
            email,
            password,
            options: {
              emailRedirectTo: redirectUrl,
              data: { full_name: fullName }
            }
          });
          if (error) throw error;
          if (data?.session) {
            closeOverlay();
            await onSignedIn(data.session);
          } else if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
            msg.innerHTML = `<div class="sb-error">An account with this email already exists. Switch to Sign In, or ask your clinic owner to reset your password.</div>`;
          } else {
            resendBtn.style.display = emailFlowsOn ? 'inline' : 'none';
            forgotBtn.style.display = emailFlowsOn ? 'none' : 'inline';
            msg.innerHTML = emailFlowsOn
              ? `<div class="sb-ok">Account created! Please check ${esc(email)} (including spam) and click the confirmation link, then sign in.</div>`
              : `<div class="sb-ok">Account created! If sign-in says unconfirmed, ask your clinic owner to confirm ${esc(email)} in Supabase Authentication → Users.</div>`;
          }
        } else {
          if (!password) throw new Error('Please enter your password.');
          const { data, error } = await sb.auth.signInWithPassword({ email, password });
          if (error) throw error;
          closeOverlay();
          await onSignedIn(data.session);
        }
      } catch (err) {
        msg.innerHTML = `<div class="sb-error">${esc(friendlyAuthError(err))}</div>`;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = defaultLabel();
      }
    };
  }

  function openClinicOnboardingModal() {
    const email = session?.user?.email || '';
    const defaultOwner = session?.user?.user_metadata?.full_name || email.split('@')[0] || '';
    showOverlay(`
      <div class="sb-card wide">
        <div class="sb-brand"><i></i> Welcome to ClinicOS</div>
        <h2>Set up your clinic workspace</h2>
        <p>Signed in as <b>${esc(email)}</b>. Create a new clinic as its <b>Owner</b>, or check for pending invites from your clinic owner/manager.</p>
        <div id="sbOnboardMsg"></div>
        <div class="form">
          <div class="sb-field wide">
            <label>Clinic Name *</label>
            <input id="obClinicName" placeholder="Sunrise Family Clinic">
          </div>
          <div class="sb-field">
            <label>Owner / Admin Full Name</label>
            <input id="obOwnerName" value="${esc(defaultOwner)}" placeholder="Your name">
          </div>
          <div class="sb-field">
            <label>City</label>
            <input id="obCity" placeholder="Lucknow">
          </div>
          <div class="sb-field wide">
            <label>Clinic Phone</label>
            <input id="obPhone" placeholder="+91 98765 43210">
          </div>
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:12px;margin:6px 0 12px;cursor:pointer">
          <input type="checkbox" id="obImportLocal" style="width:auto;min-height:auto">
          <span>Also import my current local browser data (patients, appointments, staff, etc.) into this clinic</span>
        </label>
        <div class="sb-actions">
          <button type="button" class="btn primary" id="obCreateBtn">Create Clinic Workspace</button>
          <button type="button" class="btn" id="obCheckInvitesBtn">Check for Pending Team Invites</button>
        </div>
        <div class="sb-links">
          <button type="button" class="sb-link" onclick="window.ClinicOSCloud.signOut()">Sign out</button>
          <button type="button" class="sb-link" onclick="window.ClinicOSCloud.enterDemoMode()">Use Offline Local Demo</button>
        </div>
      </div>
    `);

    const msg = document.getElementById('sbOnboardMsg');

    document.getElementById('obCheckInvitesBtn').onclick = async () => {
      try {
        const { data: count, error } = await sb.rpc('accept_pending_invites');
        if (error) throw error;
        if (count > 0) {
          closeOverlay();
          toast(`Joined ${count} clinic workspace(s)!`, 'ok');
          await loadMembershipsAndActivate();
        } else {
          msg.innerHTML = `<div class="sb-error">No pending invites found for ${esc(email)}. Ask your owner/manager to invite this exact email address.</div>`;
        }
      } catch (err) {
        msg.innerHTML = `<div class="sb-error">${esc(err.message)}</div>`;
      }
    };

    document.getElementById('obCreateBtn').onclick = async () => {
      const name = document.getElementById('obClinicName').value.trim();
      const ownerName = document.getElementById('obOwnerName').value.trim();
      const city = document.getElementById('obCity').value.trim();
      const phone = document.getElementById('obPhone').value.trim();
      const importLocal = document.getElementById('obImportLocal').checked;
      if (!name) {
        msg.innerHTML = `<div class="sb-error">Please enter a clinic name.</div>`;
        return;
      }
      const btn = document.getElementById('obCreateBtn');
      btn.disabled = true;
      try {
        const localSnapshot = importLocal && window.ClinicOS?.getDb ? structuredClone(window.ClinicOS.getDb()) : null;
        const { data: clinic, error } = await sb.rpc('bootstrap_clinic', {
          p_name: name,
          p_city: city,
          p_phone: phone,
          p_owner_name: ownerName
        });
        if (error) throw error;
        localStorage.setItem(ACTIVE_CLINIC_KEY, clinic.id);
        closeOverlay();
        await loadMembershipsAndActivate(clinic.id);
        if (localSnapshot) {
          localSnapshot.profile = {
            ...(localSnapshot.profile || {}),
            clinic: name,
            owner: ownerName || localSnapshot.profile?.owner || '',
            city: city || localSnapshot.profile?.city || '',
            phone: phone || localSnapshot.profile?.phone || ''
          };
          await bulkMigrateDb(localSnapshot, false);
        }
        toast('Clinic workspace created & synced!', 'ok');
      } catch (err) {
        msg.innerHTML = `<div class="sb-error">${esc(err.message)}</div>`;
      } finally {
        btn.disabled = false;
      }
    };
  }

  function enterDemoMode() {
    demoMode = true;
    closeOverlay();
    applyRoleNav();
    setStatus('local', 'Local Demo');
    window.ClinicOS?.render();
  }

  function openSettingsOrConnect() {
    if (!isConfigured()) return openConnectionModal();
    if (demoMode || !session) return openAuthModal();
    if (!activeClinic) return openClinicOnboardingModal();
    window.ClinicOS?.nav('Settings');
  }

  // ---------------------------------------------------------------------------
  // AUTH, MEMBERSHIPS & INITIAL LOAD
  // ---------------------------------------------------------------------------

  async function init() {
    injectStyles();
    renderTopbarControls();

    if (!isConfigured()) {
      demoMode = true;
      setStatus('local', 'Connect Supabase');
      return;
    }

    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
      setStatus('error', 'Supabase SDK missing');
      toast('Could not load @supabase/supabase-js CDN script.', 'error');
      return;
    }

    const cfg = getConfig();
    sb = window.supabase.createClient(cfg.url, cfg.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true
      }
    });

    sb.auth.onAuthStateChange((event, nextSession) => {
      if (event === 'SIGNED_OUT') {
        session = null;
        activeClinic = null;
        activeRole = null;
        activeMember = null;
        memberships = [];
        detachRealtime();
        applyRoleNav();
        setStatus('local', 'Signed out');
      } else if (event === 'SIGNED_IN' && nextSession && !session) {
        closeOverlay();
        onSignedIn(nextSession);
      } else if (event === 'TOKEN_REFRESHED' && nextSession) {
        session = nextSession;
      }
    });

    setStatus('connecting', 'Connecting…');
    try {
      const { data, error } = await sb.auth.getSession();
      if (error) throw error;
      if (data?.session) {
        await onSignedIn(data.session);
      } else if (cfg.requireAuth) {
        setStatus('local', 'Sign in required');
        openAuthModal('signin');
      } else {
        enterDemoMode();
      }
    } catch (err) {
      setStatus('error', 'Connection error');
      toast('Supabase init failed: ' + (err.message || err), 'error');
      if (cfg.requireAuth) openAuthModal('signin');
    }
  }

  async function onSignedIn(nextSession) {
    session = nextSession;
    demoMode = false;
    setStatus('syncing', 'Loading workspace…');

    // Auto-accept any pending email invites matching the signed-in user
    try {
      const { data: accepted } = await sb.rpc('accept_pending_invites');
      if (accepted > 0) toast(`Accepted ${accepted} team invite(s)!`, 'ok');
    } catch (_) {}

    await loadMembershipsAndActivate();
  }

  async function loadMembershipsAndActivate(preferredClinicId) {
    try {
      let res = await sb
        .from('clinic_members')
        .select('id, clinic_id, user_id, email, full_name, role, active, linked_staff_id, allowed_pages, clinics(id, name, city, phone)')
        .eq('user_id', session.user.id)
        .eq('active', true)
        .order('created_at', { ascending: true });

      if (res.error && /allowed_pages/i.test(res.error.message || '')) {
        permissionsSchemaReady = false;
        res = await sb
          .from('clinic_members')
          .select('id, clinic_id, user_id, email, full_name, role, active, linked_staff_id, clinics(id, name, city, phone)')
          .eq('user_id', session.user.id)
          .eq('active', true)
          .order('created_at', { ascending: true });
      }

      if (res.error) throw res.error;
      memberships = res.data || [];

      if (!memberships.length) {
        activeClinic = null;
        activeRole = null;
        activeMember = null;
        rolePermissions = null;
        applyRoleNav();
        setStatus('local', 'Setup clinic');
        openClinicOnboardingModal();
        return;
      }

      const savedId = preferredClinicId || localStorage.getItem(ACTIVE_CLINIC_KEY);
      const chosen = memberships.find(m => m.clinic_id === savedId) || memberships[0];
      await activateClinic(chosen);
    } catch (err) {
      setStatus('error', 'Workspace error');
      toast('Could not load clinics: ' + (err.message || err), 'error');
    }
  }

  async function activateClinic(membership) {
    detachRealtime();
    activeMember = membership;
    activeRole = membership.role;
    activeClinic = membership.clinics || { id: membership.clinic_id, name: 'ClinicOS Clinic' };
    rolePermissions = null;
    localStorage.setItem(ACTIVE_CLINIC_KEY, activeClinic.id);

    await pullClinicData();
    applyRoleNav();
    const curPage = window.ClinicOS?.getPage ? window.ClinicOS.getPage() : 'Overview';
    if (!canAccessPage(curPage)) window.ClinicOS?.setPage(getFirstAllowedPage());

    if (getConfig().enableRealtime) attachRealtime();
    await flushOutbox();
    await loadTeamAndAudit();
    window.ClinicOS?.render();
  }

  async function switchClinic(clinicId) {
    const m = memberships.find(x => x.clinic_id === clinicId);
    if (m) {
      await activateClinic(m);
      toast(`Switched to ${m.clinics?.name || 'clinic'} (${ROLE_LABELS[m.role] || m.role})`);
    }
  }

  async function signOut() {
    detachRealtime();
    if (sb) await sb.auth.signOut();
    session = null;
    activeClinic = null;
    activeRole = null;
    activeMember = null;
    rolePermissions = null;
    memberships = [];
    members = [];
    invites = [];
    auditLogs = [];
    applyRoleNav();
    setStatus('local', 'Signed out');
    openAuthModal('signin');
  }

  // ---------------------------------------------------------------------------
  // PULL FULL CLINIC STATE FROM SUPABASE
  // ---------------------------------------------------------------------------

  async function loadClinicEntitlement() {
    if (!sb || !activeClinic) { clinicEntitlement = null; return; }
    try {
      const { data, error } = await sb.rpc('get_clinic_entitlement', { p_clinic_id: activeClinic.id });
      if (!error && data && typeof data === 'object') {
        clinicEntitlement = data;
      } else {
        clinicEntitlement = null; // migration_saas_admin.sql not run yet -> unrestricted
      }
    } catch (_) {
      clinicEntitlement = null;
    }
  }

  async function pullClinicData() {
    if (!sb || !activeClinic) return;
    setStatus('syncing', 'Syncing…');

    try {
      const [docsRes, recsRes] = await Promise.all([
        sb.from('clinic_documents')
          .select('doc_key, data, version, updated_at')
          .eq('clinic_id', activeClinic.id),
        fetchAllRecords(activeClinic.id),
        loadClinicEntitlement()
      ]);

      if (docsRes.error) throw docsRes.error;

      const nextDb = makeEmptyDbFromSeed();
      rolePermissions = null;
      for (const row of docsRes.data || []) {
        if (row.doc_key === 'permissions' && row.data && typeof row.data === 'object') {
          rolePermissions = row.data;
        } else if (DOC_KEYS.includes(row.doc_key) && row.data && typeof row.data === 'object') {
          nextDb[row.doc_key] = row.data;
        }
      }
      if (!nextDb.profile?.clinic) nextDb.profile = { ...(nextDb.profile || {}), clinic: activeClinic.name };
      if (!nextDb.growthTargets) nextDb.growthTargets = { monthlyCollections: 0, newEnquiries: 0, completedVisits: 0, conversionRate: 0 };

      for (const row of recsRes) {
        if (row.deleted_at) continue;
        if (!Array.isArray(nextDb[row.collection])) continue;
        nextDb[row.collection].push(row.data);
      }

      suppressLocalSync = true;
      window.ClinicOS.setDb(nextDb);
      try { localStorage.setItem(window.ClinicOS.getStorageKey(), JSON.stringify(nextDb)); } catch (_) {}
      resetSnapshotsFromDb(nextDb);
      suppressLocalSync = false;

      lastSyncedAt = new Date();
      setStatus(navigator.onLine ? 'synced' : 'offline', navigator.onLine ? 'Live · Synced' : 'Offline');
      renderSafely();
    } catch (err) {
      suppressLocalSync = false;
      setStatus(navigator.onLine ? 'error' : 'offline', navigator.onLine ? 'Sync error' : 'Offline');
      toast('Pull failed: ' + (err.message || err), 'error');
    }
  }

  async function fetchAllRecords(clinicId) {
    const pageSize = 1000;
    let from = 0;
    const all = [];
    while (true) {
      const { data, error } = await sb
        .from('clinic_records')
        .select('collection, record_id, data, deleted_at, updated_at')
        .eq('clinic_id', clinicId)
        .is('deleted_at', null)
        .range(from, from + pageSize - 1);
      if (error) throw error;
      if (!data || !data.length) break;
      all.push(...data);
      if (data.length < pageSize) break;
      from += pageSize;
    }
    return all;
  }

  // ---------------------------------------------------------------------------
  // DIFF-BASED PUSH SYNC & OFFLINE OUTBOX
  // ---------------------------------------------------------------------------

  function onLocalSave(db) {
    if (suppressLocalSync || demoMode || !sb || !activeClinic) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      pushDiff(db);
    }, getConfig().debounceMs);
  }

  async function pushDiff(db) {
    if (!sb || !activeClinic || demoMode) return;
    const actorId = session?.user?.id || null;
    const actorName = activeMember?.full_name || session?.user?.email || '';
    const newOps = [];

    // 1. Check singleton docs
    for (const key of DOC_KEYS) {
      const nextStr = stableStringify(db[key] ?? {});
      if (nextStr !== snapDocs[key]) {
        if (!canWriteDoc(key)) {
          toast(`Your role (${ROLE_LABELS[activeRole] || activeRole}) cannot edit ${key}. Change kept local only.`, 'error');
          continue;
        }
        newOps.push({
          type: 'doc',
          clinic_id: activeClinic.id,
          doc_key: key,
          data: structuredClone(db[key] ?? {}),
          updated_by: actorId,
          updated_by_name: actorName
        });
        snapDocs[key] = nextStr;
      }
    }

    // 2. Check all 20 collections for creates, updates, and soft deletes
    for (const col of COLLECTIONS) {
      const arr = Array.isArray(db[col]) ? db[col] : [];
      const prevMap = snapRecords[col] || new Map();
      const nextMap = new Map();
      const colOps = [];

      for (const item of arr) {
        const rid = getRecordId(col, item);
        if (!rid) continue;
        const serialized = stableStringify(item);
        nextMap.set(rid, serialized);
        if (prevMap.get(rid) !== serialized) {
          colOps.push({
            type: 'upsert',
            clinic_id: activeClinic.id,
            collection: col,
            record_id: rid,
            data: structuredClone(item),
            deleted_at: null,
            updated_by: actorId,
            updated_by_name: actorName
          });
        }
      }

      for (const oldId of prevMap.keys()) {
        if (!nextMap.has(oldId)) {
          colOps.push({
            type: 'delete',
            clinic_id: activeClinic.id,
            collection: col,
            record_id: oldId,
            updated_by: actorId,
            updated_by_name: actorName
          });
        }
      }

      if (colOps.length) {
        if (!canWriteCollection(col)) {
          toast(`Read-only for ${ROLE_LABELS[activeRole] || activeRole}: cannot sync ${col}.`, 'error');
        } else {
          newOps.push(...colOps);
          snapRecords[col] = nextMap;
        }
      }
    }

    if (!newOps.length) return;

    // Coalesce into outbox (last write wins per clinic/collection/record_id or clinic/doc_key)
    enqueueOps(newOps);
    await flushOutbox();
  }

  function enqueueOps(ops) {
    const index = new Map();
    outbox.forEach((op, i) => {
      const k = op.type === 'doc'
        ? `doc:${op.clinic_id}:${op.doc_key}`
        : `rec:${op.clinic_id}:${op.collection}:${op.record_id}`;
      index.set(k, i);
    });
    for (const op of ops) {
      const k = op.type === 'doc'
        ? `doc:${op.clinic_id}:${op.doc_key}`
        : `rec:${op.clinic_id}:${op.collection}:${op.record_id}`;
      if (index.has(k)) outbox[index.get(k)] = op;
      else {
        index.set(k, outbox.length);
        outbox.push(op);
      }
    }
    saveOutbox();
  }

  async function flushOutbox() {
    if (isSyncing || !sb || !activeClinic || demoMode) return;
    if (!outbox.length) {
      setStatus(navigator.onLine ? 'synced' : 'offline', navigator.onLine ? 'Live · Synced' : 'Offline');
      return;
    }
    if (!navigator.onLine) {
      setStatus('offline', 'Offline');
      return;
    }

    isSyncing = true;
    setStatus('syncing', 'Syncing…');

    const mine = outbox.filter(op => op.clinic_id === activeClinic.id);
    const others = outbox.filter(op => op.clinic_id !== activeClinic.id);
    const failed = [];
    const summaryMap = {};

    try {
      const docOps = mine.filter(op => op.type === 'doc');
      if (docOps.length) {
        const payload = docOps.map(op => ({
          clinic_id: op.clinic_id,
          doc_key: op.doc_key,
          data: op.data,
          updated_by: op.updated_by,
          updated_by_name: op.updated_by_name
        }));
        const { error } = await sb.from('clinic_documents').upsert(payload, { onConflict: 'clinic_id,doc_key' });
        if (error) {
          failed.push(...docOps);
          console.error('[ClinicOS Sync] Doc upsert error:', error);
          toast('Sync error (settings): ' + error.message, 'error');
        } else {
          summaryMap.settings = (summaryMap.settings || 0) + docOps.length;
        }
      }

      const upsertOps = mine.filter(op => op.type === 'upsert');
      for (let i = 0; i < upsertOps.length; i += 100) {
        const chunk = upsertOps.slice(i, i + 100);
        const payload = chunk.map(op => ({
          clinic_id: op.clinic_id,
          collection: op.collection,
          record_id: op.record_id,
          data: op.data,
          deleted_at: null,
          updated_by: op.updated_by,
          updated_by_name: op.updated_by_name
        }));
        const { error } = await sb.from('clinic_records').upsert(payload, { onConflict: 'clinic_id,collection,record_id' });
        if (error) {
          failed.push(...chunk);
          console.error('[ClinicOS Sync] Record upsert error:', error);
          toast('Sync error: ' + error.message, 'error');
        } else {
          for (const op of chunk) summaryMap[op.collection] = (summaryMap[op.collection] || 0) + 1;
        }
      }

      const delOps = mine.filter(op => op.type === 'delete');
      for (const op of delOps) {
        const { error } = await sb
          .from('clinic_records')
          .update({
            deleted_at: new Date().toISOString(),
            updated_by: op.updated_by,
            updated_by_name: op.updated_by_name
          })
          .eq('clinic_id', op.clinic_id)
          .eq('collection', op.collection)
          .eq('record_id', op.record_id);
        if (error) {
          failed.push(op);
          console.error('[ClinicOS Sync] Delete error:', error);
        } else {
          summaryMap[op.collection + ':del'] = (summaryMap[op.collection + ':del'] || 0) + 1;
        }
      }

      outbox = [...others, ...failed];
      saveOutbox();

      // Append concise audit summary
      const entries = Object.entries(summaryMap);
      if (entries.length && session?.user?.id) {
        const summary = entries.map(([k, n]) => `${k} (${n})`).join(', ');
        sb.from('audit_logs').insert({
          clinic_id: activeClinic.id,
          actor_id: session.user.id,
          actor_name: activeMember?.full_name || session.user.email || '',
          actor_role: activeRole || '',
          action: 'records.synced',
          summary: 'Updated ' + summary
        }).then(() => {});
      }

      if (failed.length) {
        setStatus('error', 'Sync retry pending');
      } else {
        lastSyncedAt = new Date();
        setStatus('synced', 'Live · Synced');
      }
    } finally {
      isSyncing = false;
    }
  }

  // ---------------------------------------------------------------------------
  // REALTIME SUBSCRIPTIONS
  // ---------------------------------------------------------------------------

  function detachRealtime() {
    if (realtimeChannel && sb) {
      sb.removeChannel(realtimeChannel);
    }
    realtimeChannel = null;
  }

  function attachRealtime() {
    if (!sb || !activeClinic) return;
    detachRealtime();

    const cid = activeClinic.id;
    realtimeChannel = sb
      .channel(`clinicos-clinic-${cid}`)
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'clinic_records', filter: `clinic_id=eq.${cid}`
      }, payload => handleRemoteRecord(payload))
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'clinic_documents', filter: `clinic_id=eq.${cid}`
      }, payload => handleRemoteDocument(payload))
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'clinic_members', filter: `clinic_id=eq.${cid}`
      }, async () => {
        await loadTeamAndAudit();
        const mine = members.find(m => m.user_id === session?.user?.id);
        if (mine && activeMember) {
          const roleChanged = mine.role !== activeRole;
          activeMember.allowed_pages = mine.allowed_pages;
          activeRole = mine.role;
          applyRoleNav();
          const curPage = window.ClinicOS?.getPage ? window.ClinicOS.getPage() : 'Overview';
          if (!canAccessPage(curPage)) {
            window.ClinicOS?.setPage(getFirstAllowedPage());
            toast('Your assigned features were updated by the clinic owner.');
          }
          if (roleChanged) await pullClinicData();
          else renderSafely();
          return;
        }
        if (window.ClinicOS?.getPage() === 'Settings') renderSafely();
      })
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'clinic_invites', filter: `clinic_id=eq.${cid}`
      }, async () => {
        await loadTeamAndAudit();
        if (window.ClinicOS?.getPage() === 'Settings') renderSafely();
      })
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'clinic_entitlements', filter: `clinic_id=eq.${cid}`
      }, async () => {
        await loadClinicEntitlement();
        applyRoleNav();
        const curPage = window.ClinicOS?.getPage ? window.ClinicOS.getPage() : 'Overview';
        if (!canAccessPage(curPage)) window.ClinicOS?.setPage(getFirstAllowedPage());
        await pullClinicData();
        toast('Your clinic plan was updated live!');
      })
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'plans'
      }, async () => {
        await loadClinicEntitlement();
        applyRoleNav();
        const curPage = window.ClinicOS?.getPage ? window.ClinicOS.getPage() : 'Overview';
        if (!canAccessPage(curPage)) window.ClinicOS?.setPage(getFirstAllowedPage());
        renderSafely('Plan features updated');
      })
      .subscribe(status => {
        if (status === 'SUBSCRIBED') setStatus(outbox.length ? 'syncing' : 'synced', 'Live · Synced');
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') setStatus('error', 'Realtime issue');
      });
  }

  function handleRemoteDocument(payload) {
    const row = payload.new;
    if (!row) return;
    if (row.doc_key === 'permissions') {
      rolePermissions = row.data && typeof row.data === 'object' ? row.data : null;
      applyRoleNav();
      const curPage = window.ClinicOS?.getPage ? window.ClinicOS.getPage() : 'Overview';
      if (!canAccessPage(curPage)) {
        window.ClinicOS?.setPage(getFirstAllowedPage());
      }
      renderSafely('Feature permissions updated by owner');
      return;
    }
    if (!DOC_KEYS.includes(row.doc_key)) return;
    const db = window.ClinicOS.getDb();
    const nextStr = stableStringify(row.data ?? {});
    if (snapDocs[row.doc_key] === nextStr) return;

    db[row.doc_key] = row.data;
    snapDocs[row.doc_key] = nextStr;
    try { localStorage.setItem(window.ClinicOS.getStorageKey(), JSON.stringify(db)); } catch (_) {}
    lastSyncedAt = new Date();
    renderSafely('Live update: ' + row.doc_key);
  }

  function handleRemoteRecord(payload) {
    const row = payload.eventType === 'DELETE' ? payload.old : payload.new;
    if (!row || !COLLECTIONS.includes(row.collection)) return;
    const col = row.collection;
    const rid = String(row.record_id || '');
    if (!rid) return;

    const db = window.ClinicOS.getDb();
    if (!Array.isArray(db[col])) db[col] = [];
    if (!snapRecords[col]) snapRecords[col] = new Map();

    const isDeleted = payload.eventType === 'DELETE' || !!row.deleted_at;
    if (isDeleted) {
      if (!snapRecords[col].has(rid)) return;
      db[col] = db[col].filter(x => getRecordId(col, x) !== rid);
      snapRecords[col].delete(rid);
    } else {
      const nextStr = stableStringify(row.data ?? {});
      if (snapRecords[col].get(rid) === nextStr) return;
      const idx = db[col].findIndex(x => getRecordId(col, x) === rid);
      if (idx >= 0) db[col][idx] = row.data;
      else db[col].push(row.data);
      snapRecords[col].set(rid, nextStr);
    }

    try { localStorage.setItem(window.ClinicOS.getStorageKey(), JSON.stringify(db)); } catch (_) {}
    lastSyncedAt = new Date();
    const who = row.updated_by_name && row.updated_by !== session?.user?.id ? ` by ${row.updated_by_name}` : '';
    renderSafely(who ? `Synced ${col}${who}` : '');
  }

  function renderSafely(toastMsg) {
    const modalOpen = !!document.getElementById('modalRoot')?.children.length;
    if (modalOpen) {
      pendingRender = true;
      if (toastMsg) toast(toastMsg + ' (applied when modal closes)');
      return;
    }
    pendingRender = false;
    window.ClinicOS?.render();
    if (toastMsg) toast(toastMsg, 'ok');
  }

  // Watch modal closing so deferred realtime updates paint immediately
  function observeModalClose() {
    const root = document.getElementById('modalRoot');
    if (!root || !window.MutationObserver) return;
    new MutationObserver(() => {
      if (pendingRender && !root.children.length) {
        pendingRender = false;
        window.ClinicOS?.render();
      }
    }).observe(root, { childList: true });
  }

  // ---------------------------------------------------------------------------
  // TEAM, INVITES, AUDIT LOG & BULK MIGRATION
  // ---------------------------------------------------------------------------

  async function loadTeamAndAudit() {
    if (!sb || !activeClinic) return;
    try {
      let mRes = await sb
        .from('clinic_members')
        .select('id, user_id, email, full_name, role, active, allowed_pages, created_at')
        .eq('clinic_id', activeClinic.id)
        .order('created_at', { ascending: true });
      if (mRes.error && /allowed_pages/i.test(mRes.error.message || '')) {
        permissionsSchemaReady = false;
        mRes = await sb
          .from('clinic_members')
          .select('id, user_id, email, full_name, role, active, created_at')
          .eq('clinic_id', activeClinic.id)
          .order('created_at', { ascending: true });
      }
      if (!mRes.error) members = mRes.data || [];

      if (isAdmin()) {
        const [iRes, aRes] = await Promise.all([
          sb.from('clinic_invites')
            .select('id, email, full_name, role, status, expires_at, created_at')
            .eq('clinic_id', activeClinic.id)
            .eq('status', 'pending')
            .order('created_at', { ascending: false }),
          sb.from('audit_logs')
            .select('id, actor_name, actor_role, action, summary, created_at')
            .eq('clinic_id', activeClinic.id)
            .order('created_at', { ascending: false })
            .limit(20)
        ]);
        if (!iRes.error) invites = iRes.data || [];
        if (!aRes.error) auditLogs = aRes.data || [];
      } else {
        invites = [];
        auditLogs = [];
      }
    } catch (_) {}
  }

  async function inviteMember() {
    const email = (document.getElementById('sbInvEmail')?.value || '').trim().toLowerCase();
    const fullName = (document.getElementById('sbInvName')?.value || '').trim();
    const role = document.getElementById('sbInvRole')?.value || 'staff';
    if (!email || !email.includes('@')) {
      toast('Enter a valid email address.', 'error');
      return;
    }
    const { error } = await sb.from('clinic_invites').insert({
      clinic_id: activeClinic.id,
      email,
      full_name: fullName,
      role,
      created_by: session.user.id
    });
    if (error) {
      toast('Invite failed: ' + error.message, 'error');
      return;
    }
    await sb.from('audit_logs').insert({
      clinic_id: activeClinic.id,
      actor_id: session.user.id,
      actor_name: activeMember?.full_name || session.user.email || '',
      actor_role: activeRole,
      action: 'invite.created',
      summary: `Invited ${email} as ${role}`
    });
    toast(`Invite created for ${email} (${role}). They join automatically when they sign up/sign in!`, 'ok');
    await loadTeamAndAudit();
    window.ClinicOS?.render();
  }

  async function revokeInvite(id) {
    if (!confirm('Revoke this pending invite?')) return;
    const { error } = await sb.from('clinic_invites').update({ status: 'revoked' }).eq('id', id);
    if (error) toast(error.message, 'error');
    else {
      toast('Invite revoked.');
      await loadTeamAndAudit();
      window.ClinicOS?.render();
    }
  }

  async function updateMemberRole(memberId, newRole) {
    const { error } = await sb.from('clinic_members').update({ role: newRole }).eq('id', memberId);
    if (error) {
      toast('Role update failed: ' + error.message, 'error');
    } else {
      toast('Role updated to ' + (ROLE_LABELS[newRole] || newRole), 'ok');
      await sb.from('audit_logs').insert({
        clinic_id: activeClinic.id,
        actor_id: session.user.id,
        actor_name: activeMember?.full_name || session.user.email || '',
        actor_role: activeRole,
        action: 'member.role_updated',
        summary: `Changed member role to ${newRole}`
      });
    }
    await loadTeamAndAudit();
    window.ClinicOS?.render();
  }

  async function toggleMemberActive(memberId, nextActive) {
    const { error } = await sb.from('clinic_members').update({ active: nextActive }).eq('id', memberId);
    if (error) toast(error.message, 'error');
    else toast(nextActive ? 'Member reactivated.' : 'Member deactivated.');
    await loadTeamAndAudit();
    window.ClinicOS?.render();
  }

  async function bulkMigrateDb(sourceDb, replaceExisting = false) {
    if (!sb || !activeClinic) throw new Error('Connect and sign in to a clinic first.');
    const docs = {};
    for (const k of DOC_KEYS) {
      if (sourceDb[k] && typeof sourceDb[k] === 'object') docs[k] = sourceDb[k];
    }
    const records = [];
    for (const col of COLLECTIONS) {
      const arr = Array.isArray(sourceDb[col]) ? sourceDb[col] : [];
      for (const item of arr) {
        const rid = getRecordId(col, item);
        if (rid) records.push({ collection: col, record_id: rid, data: item });
      }
    }
    const { data, error } = await sb.rpc('bulk_sync_clinic', {
      p_clinic_id: activeClinic.id,
      p_docs: docs,
      p_records: records,
      p_replace_existing: !!replaceExisting
    });
    if (error) throw error;
    await pullClinicData();
    await loadTeamAndAudit();
    return data;
  }

  async function migrateFromLocalStorage(replaceExisting) {
    const msg = replaceExisting
      ? 'REPLACE all current cloud records in this clinic with your saved local browser backup? Only owners can do this.'
      : 'Merge saved local browser data (clinicos_standalone_v2) into this Supabase clinic?';
    if (!confirm(msg)) return;
    try {
      const raw = localStorage.getItem(window.ClinicOS.getStorageKey());
      const src = raw ? JSON.parse(raw) : window.ClinicOS.getDb();
      const res = await bulkMigrateDb(src, replaceExisting);
      toast(`Migrated ${res.docs} config docs & ${res.records} records to Supabase!`, 'ok');
    } catch (err) {
      toast('Migration failed: ' + (err.message || err), 'error');
    }
  }

  async function forceSyncNow() {
    if (!sb || !activeClinic) return openSettingsOrConnect();
    await pushDiff(window.ClinicOS.getDb());
    await flushOutbox();
    await pullClinicData();
    await loadTeamAndAudit();
    toast('Synced with Supabase!', 'ok');
  }

  function copyInviteInfo(email, role) {
    const url = window.location.href.split('#')[0].split('?')[0];
    const txt = `You've been invited to ${activeClinic?.name || 'ClinicOS'} as ${ROLE_LABELS[role] || role}.\nOpen: ${url}\nSign up or sign in with: ${email}`;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(txt).then(() => toast('Invite instructions copied!', 'ok'));
    } else {
      prompt('Copy invite message:', txt);
    }
  }

  // ---------------------------------------------------------------------------
  // INJECT CLOUD & TEAM PANEL ON SETTINGS PAGE
  // ---------------------------------------------------------------------------

  function renderSettingsCloudPanel(container) {
    if (!container) return;
    const old = document.getElementById('sbSettingsMount');
    if (old) old.remove();

    const mount = document.createElement('div');
    mount.id = 'sbSettingsMount';

    if (!isConfigured() || demoMode || !session || !activeClinic) {
      mount.innerHTML = `
        <section class="panel sb-cloud-panel">
          <div class="row">
            <div>
              <h2>Cloud Sync &amp; Multi-User Team (Supabase)</h2>
              <div class="small">${!isConfigured()
                ? 'Not connected yet. Link a Supabase project to sync owners, managers, doctors, and staff in real time.'
                : !session
                  ? 'Supabase is configured. Sign in to enable live multi-device sync.'
                  : 'Currently viewing offline local demo mode.'}</div>
            </div>
            <div class="actions">
              ${isConfigured()
                ? `<button type="button" class="btn primary" onclick="window.ClinicOSCloud.openAuthModal()">Sign in to Sync</button>
                   <button type="button" class="btn" onclick="window.ClinicOSCloud.openConnectionModal()">Configure Project</button>`
                : `<button type="button" class="btn primary" onclick="window.ClinicOSCloud.openConnectionModal()">Connect Supabase</button>`}
            </div>
          </div>
        </section>
      `;
      container.prepend(mount);
      return;
    }

    const canInviteOwnerOrManager = activeRole === 'owner';
    const invitableRoles = canInviteOwnerOrManager
      ? ['owner', 'manager', 'doctor', 'reception', 'staff']
      : ['doctor', 'reception', 'staff'];

    const memberRows = members.map(m => {
      const isSelf = m.user_id === session.user.id;
      const canEdit = activeRole === 'owner' || (activeRole === 'manager' && ['doctor', 'reception', 'staff'].includes(m.role));
      return `<tr>
        <td><b>${esc(m.full_name || '—')}</b>${isSelf ? ' <span class="pill">You</span>' : ''}</td>
        <td>${esc(m.email)}</td>
        <td>${canEdit && !isSelf
          ? `<select style="min-width:120px" onchange="window.ClinicOSCloud.updateMemberRole('${esc(m.id)}', this.value)">
              ${invitableRoles.map(r => `<option value="${r}" ${m.role === r ? 'selected' : ''}>${ROLE_LABELS[r]}</option>`).join('')}
            </select>`
          : `<span class="sb-role" style="background:${ROLE_COLORS[m.role] || '#6657e8'}">${esc(ROLE_LABELS[m.role] || m.role)}</span>`}</td>
        <td><span class="status ${m.active ? 'active' : 'cancelled'}">${m.active ? 'Active' : 'Inactive'}</span></td>
        <td>${canEdit && !isSelf
          ? `<button type="button" class="btn" onclick="window.ClinicOSCloud.toggleMemberActive('${esc(m.id)}', ${!m.active})">${m.active ? 'Deactivate' : 'Reactivate'}</button>`
          : '—'}</td>
      </tr>`;
    }).join('');

    const inviteRows = invites.map(inv => `<tr>
      <td><b>${esc(inv.email)}</b></td>
      <td>${esc(inv.full_name || '—')}</td>
      <td><span class="sb-role" style="background:${ROLE_COLORS[inv.role] || '#6657e8'}">${esc(ROLE_LABELS[inv.role] || inv.role)}</span></td>
      <td>${esc((inv.expires_at || '').slice(0, 10))}</td>
      <td class="actions">
        <button type="button" class="btn" onclick="window.ClinicOSCloud.copyInviteInfo('${esc(inv.email)}','${esc(inv.role)}')">Copy invite</button>
        <button type="button" class="btn danger" onclick="window.ClinicOSCloud.revokeInvite('${esc(inv.id)}')">Revoke</button>
      </td>
    </tr>`).join('');

    const auditHtml = auditLogs.length
      ? auditLogs.map(a => `<div class="sb-audit-item">
          <div><b>${esc(a.actor_name || 'System')}</b> <span class="muted">(${esc(a.actor_role || '')})</span> — ${esc(a.summary || a.action)}</div>
          <span class="muted" style="white-space:nowrap">${esc(new Date(a.created_at).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</span>
        </div>`).join('')
      : `<div class="empty">No audit activity yet.</div>`;

    mount.innerHTML = `
      <section class="panel sb-cloud-panel">
        <div class="row">
          <div>
            <h2>Cloud Sync &amp; Team Access (Supabase)</h2>
            <div class="small">Connected to <b>${esc(activeClinic.name)}</b> · Realtime changes sync automatically across all owners, managers &amp; staff.</div>
          </div>
          <div class="actions">
            ${clinicEntitlement ? `<span class="pill" style="background:${clinicEntitlement.status === 'suspended' ? '#ffedf0' : '#f0edff'};color:${clinicEntitlement.status === 'suspended' ? '#b42339' : '#5944d6'}">${esc(clinicEntitlement.plan_name || clinicEntitlement.plan_id)} · ${esc(clinicEntitlement.status)} · ${clinicEntitlement.active_staff || members.filter(m => m.active).length}/${clinicEntitlement.max_staff || '∞'} staff</span>` : ''}
            ${isOwner() ? `<a href="${/\/app(\/|$)/.test(window.location.pathname) ? '../owner/' : './owner/'}" class="btn teal" style="text-decoration:none">Open Owner Panel</a>` : ''}
            <button type="button" class="btn primary" onclick="window.ClinicOSCloud.forceSyncNow()">Sync Now</button>
            <button type="button" class="btn" onclick="window.ClinicOSCloud.openClinicOnboardingModal()">+ New Clinic</button>
            <button type="button" class="btn" onclick="window.ClinicOSCloud.openConnectionModal()">Connection</button>
            <button type="button" class="btn danger" onclick="window.ClinicOSCloud.signOut()">Sign Out</button>
          </div>
        </div>
        ${clinicEntitlement && clinicEntitlement.is_active === false ? `<div class="sb-warn" style="margin-top:12px;background:#fff0f2;border-color:#f7c7d0;color:#b42339"><b>Subscription ${esc(clinicEntitlement.status === 'suspended' ? 'suspended' : 'expired')}:</b> Clinic modules are paused. You can still download a JSON backup below or contact your ClinicOS administrator to renew.</div>` : ''}
        <div class="sb-meta-grid">
          <div class="sb-meta-box"><small>Signed in as</small><b>${esc(session.user.email)}</b></div>
          <div class="sb-meta-box"><small>Your Role</small><b>${esc(ROLE_LABELS[activeRole] || activeRole)}</b></div>
          <div class="sb-meta-box"><small>Sync Status</small><b>${esc(syncMessage)}${outbox.length ? ` (${outbox.length} queued)` : ''}</b></div>
          <div class="sb-meta-box"><small>Last Synced</small><b>${lastSyncedAt ? esc(lastSyncedAt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })) : '—'}</b></div>
        </div>

        ${isAdmin() ? `
          <div class="grid" style="margin-top:12px">
            <div>
              <h3 style="font-size:14px;margin:0 0 10px">Invite team member</h3>
              <div class="form">
                <div class="field"><label>Email *</label><input id="sbInvEmail" type="email" placeholder="staff@clinic.com"></div>
                <div class="field"><label>Full name</label><input id="sbInvName" placeholder="Riya Singh"></div>
                <div class="field wide"><label>Access role</label>
                  <select id="sbInvRole">
                    ${invitableRoles.map(r => `<option value="${r}" ${r === 'staff' ? 'selected' : ''}>${ROLE_LABELS[r]}</option>`).join('')}
                  </select>
                </div>
                <div class="wide"><button type="button" class="btn primary" onclick="window.ClinicOSCloud.inviteMember()">Send / Create Invite</button></div>
              </div>
              <p class="small" style="margin-top:8px">When the invited person creates an account or signs in with that exact email, they automatically join this clinic with the assigned role.</p>
            </div>
            <div>
              <h3 style="font-size:14px;margin:0 0 10px">Data migration</h3>
              <p class="small">Push records previously saved in this browser into Supabase so your entire team sees them immediately.</p>
              <div class="actions">
                <button type="button" class="btn" onclick="window.ClinicOSCloud.migrateFromLocalStorage(false)">Merge Local Data → Cloud</button>
                ${activeRole === 'owner' ? `<button type="button" class="btn danger" onclick="window.ClinicOSCloud.migrateFromLocalStorage(true)">Replace Cloud with Local</button>` : ''}
              </div>
            </div>
          </div>
        ` : ''}
      </section>

      <section class="panel">
        <h2>Team members (${members.length})</h2>
        <div class="table-wrap"><table>
          <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Action</th></tr></thead>
          <tbody>${memberRows || '<tr><td colspan="5" class="empty">No members loaded</td></tr>'}</tbody>
        </table></div>
      </section>

      ${isOwner() ? renderPermissionsPanelHtml() : ''}

      ${isAdmin() ? `
        <div class="grid">
          <section class="panel">
            <h2>Pending invites (${invites.length})</h2>
            <div class="table-wrap"><table>
              <thead><tr><th>Email</th><th>Name</th><th>Role</th><th>Expires</th><th>Action</th></tr></thead>
              <tbody>${inviteRows || '<tr><td colspan="5" class="empty">No pending invites</td></tr>'}</tbody>
            </table></div>
          </section>
          <section class="panel">
            <h2>Recent audit activity</h2>
            <div style="max-height:260px;overflow:auto">${auditHtml}</div>
          </section>
        </div>

        <section class="panel" style="border-top:4px solid #0c8a83">
          <div class="row">
            <div>
              <h2>Privacy, Consent &amp; DPDP Safeguards</h2>
              <div class="small">Technical tools to support India's DPDP Act, 2023 &amp; Rules, 2025. Review retention &amp; legal requirements with a qualified advisor before storing real patient data.</div>
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;white-space:nowrap;cursor:pointer">
              <input type="checkbox" style="width:auto;min-height:auto" ${isIdleLockEnabled() ? 'checked' : ''} onchange="window.ClinicOSCloud.setIdleLockEnabled(this.checked)">
              <span>Auto sign-out after 30 min idle</span>
            </label>
          </div>
          <div class="grid" style="margin-top:14px">
            <div>
              <h3 style="font-size:14px;margin:0 0 10px">Record patient consent / withdrawal</h3>
              <div class="form">
                <div class="field"><label>Patient</label>
                  <select id="dpdpPatientSelect">${buildPatientOptions()}</select>
                </div>
                <div class="field"><label>Purpose</label>
                  <select id="dpdpConsentPurpose">
                    <option>Digital health records &amp; care</option>
                    <option>Appointment reminders (SMS/WhatsApp/Email)</option>
                    <option>Follow-up communication</option>
                    <option>Health updates &amp; campaigns</option>
                  </select>
                </div>
                <div class="field"><label>Status</label>
                  <select id="dpdpConsentStatus">
                    <option value="Granted">Granted</option>
                    <option value="Withdrawn">Withdrawn</option>
                  </select>
                </div>
                <div class="field"><label>Notice / notes</label>
                  <input id="dpdpConsentNote" placeholder="e.g. Verbal + signed notice v1">
                </div>
                <div class="wide actions">
                  <button type="button" class="btn primary" onclick="window.ClinicOSCloud.recordPatientConsent()">Save Consent Entry</button>
                  <button type="button" class="btn" onclick="window.ClinicOSCloud.exportPatientData()">Export Patient JSON</button>
                  ${activeRole === 'owner' ? `<button type="button" class="btn danger" onclick="window.ClinicOSCloud.erasePatientPersonalData()">Erase Patient Data</button>` : ''}
                </div>
              </div>
              <p class="small" style="margin-top:8px">Tip: Check applicable clinical record &amp; tax retention mandates before erasing medical or billing records.</p>
            </div>
            <div>
              <h3 style="font-size:14px;margin:0 0 10px">Production launch checklist (Supabase)</h3>
              <div class="sb-audit-item"><div><b>1. Custom SMTP</b> — Replace 2/hr built-in sender (Resend, Brevo, Zoho, etc.)</div><a href="https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/auth/smtp" target="_blank" rel="noopener">Open</a></div>
              <div class="sb-audit-item"><div><b>2. Confirm email</b> — Turn back ON once custom SMTP test succeeds</div><a href="https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/auth/providers" target="_blank" rel="noopener">Open</a></div>
              <div class="sb-audit-item"><div><b>3. Daily backups</b> — Enable on Pro plan (7-day automated retention)</div><a href="https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/database/backups/scheduled" target="_blank" rel="noopener">Open</a></div>
              <div class="sb-audit-item"><div><b>4. URL config</b> — Keep Site URL as <code>https://xyptora.github.io/clinicos-app/</code></div><a href="https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/auth/url-configuration" target="_blank" rel="noopener">Open</a></div>
            </div>
          </div>
          <div style="margin-top:12px">
            <h3 style="font-size:13px;margin:0 0 6px">Consent log (${(window.ClinicOS?.getDb?.()?.consents || []).length})</h3>
            ${buildConsentTableHtml()}
          </div>
        </section>
      ` : ''}
    `;

    container.prepend(mount);
  }

  // ---------------------------------------------------------------------------
  // DPDP / PRIVACY SAFEGUARDS: CONSENT LOG, EXPORT, ERASURE & IDLE AUTO-LOCK
  // ---------------------------------------------------------------------------

  const IDLE_LOCK_KEY = 'clinicos_sb_idle_lock_v1';
  const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
  let lastActivityAt = Date.now();
  let idleCheckTimer = null;

  function isIdleLockEnabled() {
    try { return localStorage.getItem(IDLE_LOCK_KEY) !== 'off'; } catch (_) { return true; }
  }

  function setIdleLockEnabled(enabled) {
    try { localStorage.setItem(IDLE_LOCK_KEY, enabled ? 'on' : 'off'); } catch (_) {}
    toast(enabled ? 'Idle auto sign-out enabled (30 min).' : 'Idle auto sign-out disabled.');
  }

  function startIdleMonitor() {
    const touch = () => { lastActivityAt = Date.now(); };
    ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach(ev =>
      window.addEventListener(ev, touch, { passive: true })
    );
    clearInterval(idleCheckTimer);
    idleCheckTimer = setInterval(() => {
      if (!session || demoMode || !isIdleLockEnabled()) return;
      if (Date.now() - lastActivityAt > IDLE_TIMEOUT_MS) {
        lastActivityAt = Date.now();
        toast('Signed out after 30 minutes of inactivity for patient privacy.');
        signOut();
      }
    }, 60 * 1000);
  }

  function buildPatientOptions() {
    const pts = window.ClinicOS?.getDb?.()?.patients || [];
    if (!pts.length) return '<option value="">No patients yet</option>';
    return pts.map(p => `<option value="${esc(p.id)}">${esc(p.name)}${p.phone ? ' · ' + esc(p.phone) : ''}</option>`).join('');
  }

  function buildConsentTableHtml() {
    const list = (window.ClinicOS?.getDb?.()?.consents || []).slice().reverse().slice(0, 10);
    if (!list.length) return '<div class="small muted">No consent records yet. Use the form above to capture patient consent or withdrawal.</div>';
    return `<div class="table-wrap"><table>
      <thead><tr><th>Date</th><th>Patient</th><th>Purpose</th><th>Status</th><th>Recorded by</th></tr></thead>
      <tbody>${list.map(x => `<tr>
        <td>${esc((x.recordedAt || '').slice(0, 16).replace('T', ' '))}</td>
        <td><b>${esc(x.patient || '')}</b></td>
        <td>${esc(x.purpose || '')}</td>
        <td><span class="status ${x.status === 'Granted' ? 'active' : 'cancelled'}">${esc(x.status || '')}</span></td>
        <td>${esc(x.recordedBy || '')}</td>
      </tr>`).join('')}</tbody>
    </table></div>`;
  }

  async function recordPatientConsent() {
    const db = window.ClinicOS?.getDb?.();
    const pid = document.getElementById('dpdpPatientSelect')?.value;
    const p = (db?.patients || []).find(x => String(x.id) === String(pid));
    if (!p) { toast('Select a patient first.', 'error'); return; }
    const purpose = document.getElementById('dpdpConsentPurpose')?.value || '';
    const status = document.getElementById('dpdpConsentStatus')?.value || 'Granted';
    const note = (document.getElementById('dpdpConsentNote')?.value || '').trim();
    if (!Array.isArray(db.consents)) db.consents = [];
    db.consents.push({
      id: Date.now() + Math.floor(Math.random() * 10000),
      patientId: p.id,
      patient: p.name,
      purpose,
      status,
      note,
      recordedAt: new Date().toISOString(),
      recordedBy: activeMember?.full_name || session?.user?.email || ''
    });
    window.ClinicOS.save();
    toast(`Consent "${status}" saved for ${p.name}.`, 'ok');
  }

  function exportPatientData() {
    const db = window.ClinicOS?.getDb?.();
    const pid = document.getElementById('dpdpPatientSelect')?.value;
    const p = (db?.patients || []).find(x => String(x.id) === String(pid));
    if (!p) { toast('Select a patient first.', 'error'); return; }
    const matches = arr => (Array.isArray(arr) ? arr : []).filter(x =>
      String(x.patientId) === String(p.id) || (p.name && x.patient === p.name)
    );
    const bundle = {
      exportedAt: new Date().toISOString(),
      clinic: activeClinic?.name || db.profile?.clinic || 'ClinicOS',
      patient: p,
      appointments: matches(db.appointments),
      clinicalRecords: matches(db.clinicalRecords),
      prescriptions: matches(db.prescriptions),
      documents: matches(db.documents),
      bills: matches(db.bills),
      contactLogs: matches(db.contactLogs),
      waitlist: matches(db.waitlist),
      queue: matches(db.queue),
      consents: matches(db.consents)
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `patient-data-${String(p.name || p.id).replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (sb && activeClinic && session?.user?.id) {
      sb.from('audit_logs').insert({
        clinic_id: activeClinic.id,
        actor_id: session.user.id,
        actor_name: activeMember?.full_name || session.user.email || '',
        actor_role: activeRole || '',
        action: 'privacy.patient_export',
        summary: `Exported personal data bundle for patient ID ${p.id}`
      }).then(() => loadTeamAndAudit());
    }
    toast(`Exported data bundle for ${p.name}.`, 'ok');
  }

  async function erasePatientPersonalData() {
    if (activeRole !== 'owner') {
      toast('Only the clinic owner can permanently erase patient data.', 'error');
      return;
    }
    const db = window.ClinicOS?.getDb?.();
    const pid = document.getElementById('dpdpPatientSelect')?.value;
    const p = (db?.patients || []).find(x => String(x.id) === String(pid));
    if (!p) { toast('Select a patient first.', 'error'); return; }
    const typed = prompt(
      `PERMANENT ERASURE (DPDP request)\n\nThis removes ${p.name} and linked records (appointments, clinical notes, prescriptions, documents, contact logs, waitlist, queue, consents) from Supabase.\n\nBilling records are anonymized to preserve accounting integrity.\n\nType ERASE to confirm:`
    );
    if (typed !== 'ERASE') return;

    const matchPatient = x => String(x.patientId) === String(p.id) || (p.name && x.patient === p.name);
    const deleteCols = ['appointments', 'clinicalRecords', 'prescriptions', 'documents', 'contactLogs', 'waitlist', 'queue', 'consents'];
    const idsToHardDelete = [{ collection: 'patients', record_id: String(p.id) }];

    for (const col of deleteCols) {
      const arr = Array.isArray(db[col]) ? db[col] : [];
      arr.filter(matchPatient).forEach(item => {
        const rid = getRecordId(col, item);
        if (rid) idsToHardDelete.push({ collection: col, record_id: rid });
      });
      db[col] = arr.filter(x => !matchPatient(x));
    }
    db.patients = (db.patients || []).filter(x => String(x.id) !== String(p.id));

    // Anonymize billing records instead of deleting (supports accounting/tax retention)
    (db.bills || []).forEach(b => {
      if (matchPatient(b)) {
        b.patient = '[Erased Patient]';
        b.patientId = null;
      }
    });

    if (sb && activeClinic) {
      for (const target of idsToHardDelete) {
        await sb.from('clinic_records')
          .delete()
          .eq('clinic_id', activeClinic.id)
          .eq('collection', target.collection)
          .eq('record_id', target.record_id);
        if (snapRecords[target.collection]) snapRecords[target.collection].delete(target.record_id);
      }
      await sb.from('audit_logs').insert({
        clinic_id: activeClinic.id,
        actor_id: session.user.id,
        actor_name: activeMember?.full_name || session.user.email || '',
        actor_role: activeRole || '',
        action: 'privacy.patient_erased',
        summary: `Permanently erased ${idsToHardDelete.length} records for patient ID ${p.id} (bills anonymized)`
      });
    }

    window.ClinicOS.save();
    await loadTeamAndAudit();
    toast(`Erased ${idsToHardDelete.length} personal records for patient ID ${p.id}.`, 'ok');
  }

  // Called by ClinicOS after every render()
  function onRendered(pageName, container) {
    renderTopbarControls();
    applyRoleNav();
    if (pageName === 'Settings') {
      renderSettingsCloudPanel(container);
    }
  }

  // Network listeners
  window.addEventListener('online', () => {
    if (activeClinic && !demoMode) {
      toast('Back online — syncing pending changes…', 'ok');
      flushOutbox().then(() => pullClinicData());
    }
  });
  window.addEventListener('offline', () => {
    if (activeClinic && !demoMode) {
      setStatus('offline', 'Offline');
      toast('You are offline. Changes are queued safely and will sync when back online.');
    }
  });

  // ---------------------------------------------------------------------------
  // OWNER FEATURE ACCESS & PERMISSIONS MANAGER (Role Defaults + Member Override)
  // ---------------------------------------------------------------------------

  function buildPermGroupsHtml(selectedSet, prefix) {
    const unlockedSet = new Set(getUnlockedPages());
    return `<div class="sb-perm-groups">${PAGE_GROUPS.map(g => `
      <div class="sb-perm-group">
        <h4>${esc(g.name)}</h4>
        <div class="sb-perm-grid">
          ${g.pages.map(p => {
            const unlocked = unlockedSet.has(p);
            const on = unlocked && selectedSet.has(p);
            const id = `${prefix}_${p.replace(/[^a-z0-9]/gi, '_')}`;
            return `<label class="sb-perm-chip ${on ? 'on' : ''}" for="${id}" style="${unlocked ? '' : 'opacity:.52;cursor:not-allowed'}" title="${unlocked ? '' : 'Locked — upgrade your clinic plan to unlock'}">
              <input type="checkbox" id="${id}" data-perm-page="${esc(p)}" ${on ? 'checked' : ''} ${unlocked ? '' : 'disabled'} onchange="this.closest('.sb-perm-chip').classList.toggle('on', this.checked)">
              <span>${unlocked ? '' : '🔒 '}${esc(PAGE_LABELS[p] || p)}</span>
            </label>`;
          }).join('')}
        </div>
      </div>
    `).join('')}</div>`;
  }

  function renderPermissionsPanelHtml() {
    const editableRoles = ['manager', 'doctor', 'reception', 'staff'];
    const nonOwners = members.filter(m => m.role !== 'owner');
    const unlockedCount = getUnlockedPages().length;
    const planLabel = clinicEntitlement ? `${clinicEntitlement.plan_name || clinicEntitlement.plan_id} (${unlockedCount}/22 unlocked)` : `All 22 features`;
    if (permTab === 'member' && (!permSelectedMemberId || !nonOwners.some(m => m.id === permSelectedMemberId))) {
      permSelectedMemberId = nonOwners[0]?.id || '';
    }
    const selMember = nonOwners.find(m => m.id === permSelectedMemberId) || null;
    const isCustomMember = !!(selMember && Array.isArray(selMember.allowed_pages));
    const currentSet = new Set(
      permTab === 'role'
        ? getRolePages(permSelectedRole)
        : (isCustomMember ? selMember.allowed_pages : getRolePages(selMember?.role || 'staff'))
    );

    const migrationBanner = !permissionsSchemaReady
      ? `<div class="sb-warn">
          <b>One-time Supabase SQL needed:</b> Run <code>supabase/migration_permissions.sql</code> in your
          <a href="https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/sql/new" target="_blank" rel="noopener">Supabase SQL Editor</a>
          so Owner-assigned permissions sync in real time and are strictly locked at the database RLS layer.
        </div>`
      : '';

    const roleBody = `
      <div class="row" style="margin-bottom:10px;flex-wrap:wrap">
        <div class="tabs" style="margin:0">
          ${editableRoles.map(r => `<button type="button" class="btn ${permSelectedRole === r ? 'active' : ''}" onclick="window.ClinicOSCloud.selectPermRole('${r}')">${ROLE_LABELS[r]}</button>`).join('')}
        </div>
        <div class="actions">
          <button type="button" class="btn" onclick="window.ClinicOSCloud.selectAllPermChips(true)">Select All Unlocked</button>
          <button type="button" class="btn" onclick="window.ClinicOSCloud.selectAllPermChips(false)">Clear All</button>
          <button type="button" class="btn" onclick="window.ClinicOSCloud.resetRolePermissions()">Reset Default</button>
        </div>
      </div>
      <div class="small" style="margin-bottom:6px">Choose which unlocked features every <b>${ROLE_LABELS[permSelectedRole]}</b> sees by default. Locked (🔒) modules require a plan upgrade.</div>
      <div id="sbPermEditorWrap">${buildPermGroupsHtml(currentSet, 'sbRolePerm')}</div>
      <div class="actions">
        <button type="button" class="btn primary" onclick="window.ClinicOSCloud.saveRolePermissions()">Save ${ROLE_LABELS[permSelectedRole]} Permissions</button>
      </div>
    `;

    const memberBody = nonOwners.length
      ? `
        <div class="row" style="margin-bottom:10px;flex-wrap:wrap">
          <div class="field" style="min-width:240px;margin:0">
            <label>Select team member</label>
            <select onchange="window.ClinicOSCloud.selectPermMember(this.value)">
              ${nonOwners.map(m => `<option value="${esc(m.id)}" ${m.id === permSelectedMemberId ? 'selected' : ''}>${esc(m.full_name || m.email)} · ${ROLE_LABELS[m.role] || m.role}${Array.isArray(m.allowed_pages) ? ' (Custom)' : ''}</option>`).join('')}
            </select>
          </div>
          <div class="actions" style="align-self:flex-end">
            <button type="button" class="btn" onclick="window.ClinicOSCloud.selectAllPermChips(true)">Select All Unlocked</button>
            <button type="button" class="btn" onclick="window.ClinicOSCloud.selectAllPermChips(false)">Clear All</button>
            ${isCustomMember ? `<button type="button" class="btn" onclick="window.ClinicOSCloud.clearMemberOverride('${esc(selMember.id)}')">Use ${ROLE_LABELS[selMember.role]} Default</button>` : ''}
          </div>
        </div>
        <div class="small" style="margin-bottom:6px">
          Currently using: <b>${isCustomMember ? 'Custom features assigned to this member' : `${ROLE_LABELS[selMember.role]} role default`}</b>. Saving applies live on their screen immediately.
        </div>
        <div id="sbPermEditorWrap">${buildPermGroupsHtml(currentSet, 'sbMemPerm')}</div>
        <div class="actions">
          <button type="button" class="btn primary" onclick="window.ClinicOSCloud.saveMemberPermissions('${esc(selMember.id)}')">Save Features for ${esc(selMember.full_name || selMember.email)}</button>
        </div>
      `
      : `<div class="empty">No non-owner team members yet. Invite a Manager, Doctor, Receptionist, or Staff member above first.</div>`;

    return `
      <section class="panel sb-perm-card">
        <div class="row" style="flex-wrap:wrap;margin-bottom:10px">
          <div>
            <h2>Feature Access &amp; Permissions (Owner Control)</h2>
            <div class="small">Decide exactly which unlocked features Managers, Doctors, Reception, Staff — or any specific person — can see and use. Changes sync live in real time.</div>
          </div>
          <span class="pill">Plan: ${esc(planLabel)}</span>
        </div>
        ${migrationBanner}
        <div class="sb-tabs" style="max-width:380px">
          <button type="button" class="${permTab === 'role' ? 'active' : ''}" onclick="window.ClinicOSCloud.setPermTab('role')">Role Defaults</button>
          <button type="button" class="${permTab === 'member' ? 'active' : ''}" onclick="window.ClinicOSCloud.setPermTab('member')">Specific Person</button>
        </div>
        ${permTab === 'role' ? roleBody : memberBody}
      </section>
    `;
  }

  function setPermTab(tab) { permTab = tab === 'member' ? 'member' : 'role'; window.ClinicOS?.render(); }
  function selectPermRole(role) { permSelectedRole = role; window.ClinicOS?.render(); }
  function selectPermMember(id) { permSelectedMemberId = id; window.ClinicOS?.render(); }

  function selectAllPermChips(checked) {
    document.querySelectorAll('#sbPermEditorWrap input[data-perm-page]').forEach(el => {
      if (el.disabled) return;
      el.checked = !!checked;
      el.closest('.sb-perm-chip')?.classList.toggle('on', !!checked);
    });
  }

  function readSelectedPermPages() {
    return Array.from(document.querySelectorAll('#sbPermEditorWrap input[data-perm-page]:checked'))
      .map(el => el.dataset.permPage)
      .filter(p => ALL_PAGES.includes(p));
  }

  async function saveRolePermissions() {
    if (!isOwner()) { toast('Only the clinic owner can edit permissions.', 'error'); return; }
    const pages = readSelectedPermPages();
    const next = {
      manager: getRolePages('manager'),
      doctor: getRolePages('doctor'),
      reception: getRolePages('reception'),
      staff: getRolePages('staff'),
      ...(rolePermissions || {}),
      [permSelectedRole]: pages
    };
    const { error } = await sb.from('clinic_documents').upsert({
      clinic_id: activeClinic.id,
      doc_key: 'permissions',
      data: next,
      updated_by: session.user.id,
      updated_by_name: activeMember?.full_name || session.user.email || ''
    }, { onConflict: 'clinic_id,doc_key' });

    if (error) {
      if (/check|constraint|permissions/i.test(error.message || '')) permissionsSchemaReady = false;
      toast('Run supabase/migration_permissions.sql first: ' + error.message, 'error');
      window.ClinicOS?.render();
      return;
    }
    permissionsSchemaReady = true;
    rolePermissions = next;
    await sb.from('audit_logs').insert({
      clinic_id: activeClinic.id,
      actor_id: session.user.id,
      actor_name: activeMember?.full_name || session.user.email || '',
      actor_role: activeRole,
      action: 'permissions.role_updated',
      summary: `Updated ${ROLE_LABELS[permSelectedRole]} default features (${pages.length}/22)`
    });
    toast(`${ROLE_LABELS[permSelectedRole]} permissions saved (${pages.length} features)!`, 'ok');
    await loadTeamAndAudit();
    window.ClinicOS?.render();
  }

  async function resetRolePermissions() {
    if (!isOwner()) return;
    const defaults = DEFAULT_ROLE_PAGES[permSelectedRole] || [];
    const set = new Set(defaults);
    document.querySelectorAll('#sbPermEditorWrap input[data-perm-page]').forEach(el => {
      const on = set.has(el.dataset.permPage);
      el.checked = on;
      el.closest('.sb-perm-chip')?.classList.toggle('on', on);
    });
    toast(`Loaded default ${ROLE_LABELS[permSelectedRole]} features — click Save to apply.`);
  }

  async function saveMemberPermissions(memberId) {
    if (!isOwner()) { toast('Only the clinic owner can assign member features.', 'error'); return; }
    const pages = readSelectedPermPages();
    const { error } = await sb
      .from('clinic_members')
      .update({ allowed_pages: pages })
      .eq('id', memberId);

    if (error) {
      if (/allowed_pages/i.test(error.message || '')) permissionsSchemaReady = false;
      toast('Run supabase/migration_permissions.sql first: ' + error.message, 'error');
      window.ClinicOS?.render();
      return;
    }
    permissionsSchemaReady = true;
    const m = members.find(x => x.id === memberId);
    await sb.from('audit_logs').insert({
      clinic_id: activeClinic.id,
      actor_id: session.user.id,
      actor_name: activeMember?.full_name || session.user.email || '',
      actor_role: activeRole,
      action: 'permissions.member_updated',
      summary: `Assigned ${pages.length} custom features to ${m?.full_name || m?.email || memberId}`
    });
    toast(`Saved ${pages.length} features for ${m?.full_name || m?.email || 'member'}!`, 'ok');
    await loadTeamAndAudit();
    window.ClinicOS?.render();
  }

  async function clearMemberOverride(memberId) {
    if (!isOwner()) return;
    const { error } = await sb
      .from('clinic_members')
      .update({ allowed_pages: null })
      .eq('id', memberId);
    if (error) {
      toast('Could not reset member override: ' + error.message, 'error');
      return;
    }
    toast('Member now follows their role default permissions.', 'ok');
    await loadTeamAndAudit();
    window.ClinicOS?.render();
  }

  // Expose public API
  window.ClinicOSCloud = {
    init,
    onLocalSave,
    onRendered,
    canAccessPage,
    canWriteCollection,
    canWriteDoc,
    isOwner,
    isAdmin,
    getEffectivePages,
    getFirstAllowedPage,
    setPermTab,
    selectPermRole,
    selectPermMember,
    selectAllPermChips,
    saveRolePermissions,
    resetRolePermissions,
    saveMemberPermissions,
    clearMemberOverride,
    openConnectionModal,
    clearConnection,
    openAuthModal,
    openClinicOnboardingModal,
    openSettingsOrConnect,
    enterDemoMode,
    closeOverlay,
    switchClinic,
    signOut,
    forceSyncNow,
    inviteMember,
    revokeInvite,
    updateMemberRole,
    toggleMemberActive,
    copyInviteInfo,
    migrateFromLocalStorage,
    bulkMigrateDb,
    recordPatientConsent,
    exportPatientData,
    erasePatientPersonalData,
    setIdleLockEnabled,
    getState: () => ({
      configured: isConfigured(),
      demoMode,
      user: session?.user || null,
      clinic: activeClinic,
      role: activeRole,
      syncStatus,
      outboxCount: outbox.length,
      membersCount: members.length,
      permissionsSchemaReady
    }),
    COLLECTIONS,
    DOC_KEYS,
    ROLE_LABELS,
    ALL_PAGES,
    PAGE_LABELS
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      observeModalClose();
      startIdleMonitor();
      init();
    });
  } else {
    observeModalClose();
    startIdleMonitor();
    init();
  }
})();

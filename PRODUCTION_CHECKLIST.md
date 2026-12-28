# ClinicOS — Production Launch & DPDP Readiness Checklist

Project: **`vabgvxlvnaswlvsytesk`** · Live URL: **`https://xyptora.github.io/clinicos-app/`**

> **Important:** Software features support technical safeguards, but they are **not legal advice** or a compliance certification. Have a qualified legal advisor in India review your clinic's notices, retention schedules, and vendor agreements before storing real patient health data.

---

## 1. Set Up Custom SMTP (Required Before Turning Confirm Email Back ON)

Supabase's built-in email sender is capped at ~2 emails/hour and meant only for testing. Connect a real transactional email provider:

- **Good options in India:** **Resend**, **Brevo**, **Zoho Mail / ZeptoMail**, or **Google Workspace SMTP**.
- **Where to configure:** [Supabase SMTP Settings](https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/auth/smtp)
  1. Toggle **Enable Custom SMTP** → **ON**.
  2. Enter your provider's **Host**, **Port** (`587` STARTTLS or `465` SSL), **Username**, **Password / API key**, **Sender email** (verified domain with SPF/DKIM/DMARC), and **Sender name** (e.g., `ClinicOS — <Your Clinic>`).
  3. Save and send a test **Forgot password?** email from ClinicOS to verify delivery before Step 2.
- *(Optional)* Under **Authentication → Rate Limits**, raise the email rate limit to match clinic onboarding volume (e.g., 30/hr+).

---

## 2. Turn "Confirm email" Back ON

Once your custom SMTP test email lands cleanly in the inbox (not Spam):

1. Open [Supabase Auth Providers](https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/auth/providers).
2. Under **User Signups**, toggle **Confirm email** → **ON** and tap **Save**.
3. Keep **URL Configuration** ([open](https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/auth/url-configuration)) set to:
   - **Site URL:** `https://xyptora.github.io/clinicos-app/`
   - **Redirect URLs:** `https://xyptora.github.io/clinicos-app/` and `https://xyptora.github.io/clinicos-app/*`
4. Keep **Password requirements** set to `Lowercase, uppercase letters, digits and symbols` (already enabled on your project).
5. **Recommended:** Enable **MFA** for Owners & Managers on your Supabase account itself, and turn off **"Allow new users to sign up"** once all staff accounts are created (or strictly invite via `Settings → Cloud Sync & Team Access`).

---

## 3. Enable Automated Database Backups

- **Free Plan:** No automatic Supabase daily backups (and inactive projects pause after 7 days!). Manual JSON export is inside **Settings → Backup & restore**.
- **Production Minimum — Supabase Pro Plan (~$25/month, approx. ₹2,450/month):**
  - Projects do **not** pause when idle.
  - Includes **automated daily backups with 7-day retention** ([Database Backups](https://supabase.com/dashboard/project/vabgvxlvnaswlvsytesk/database/backups/scheduled)).
- **Optional — Point-in-Time Recovery (PITR):**
  - Adds restore-to-any-second (~$100/month add-on for 7-day window).
- **Clinic Rule:** Download an encrypted off-site JSON backup from **Settings → Backup & restore** once a week as a secondary copy, and restrict access to that file.

---

## 4. Privacy Compliance — India's DPDP Act, 2023 & DPDP Rules, 2025

The DPDP Rules, 2025 were notified on **13 November 2025** with phased obligations rolling in through **May 2027** (and penalties up to **₹250 crore** for failing to maintain reasonable security safeguards). Under the Act, your **clinic is the Data Fiduciary** and each **patient is a Data Principal**.

### Already built into ClinicOS
- **Role-Based Access Control (PostgreSQL RLS):** Enforces least-privilege separation across `owner`, `manager`, `doctor`, `reception`, and `staff` at the database level (no shared logins needed).
- **Append-only Audit Log:** Tracks who synced records, invited staff, changed roles, exported patient bundles, or erased patient data (`public.audit_logs`, readable by Owners & Managers).
- **Patient Consent Log (`Settings → Privacy, Consent & DPDP Safeguards`):** Record timestamped `Granted` / `Withdrawn` consent entries per purpose (`Digital health records & care`, `Appointment reminders`, `Follow-up communication`, `Health updates & campaigns`).
- **Patient Data Export (JSON):** Export a single patient's complete records bundle to fulfill Data Principal access requests.
- **Patient Erasure Tool (Owner only):** Permanently hard-deletes a patient's personal records from Supabase while anonymizing billing entries to preserve accounting/tax integrity.
- **Idle Auto Sign-Out (30 min):** Enabled by default to protect patient screens left open on shared reception/clinic computers.
- **Encryption in transit:** All traffic runs over HTTPS/TLS (`https://xyptora.github.io/clinicos-app/` → `https://vabgvxlvnaswlvsytesk.supabase.co`).

### Organizational & Legal Steps Your Clinic Must Complete
- [ ] **No shared logins:** Give every doctor, manager, receptionist, and staff member their own email account.
- [ ] **Plain-language Privacy Notice:** Display a short notice (in English + local language) at reception & on your mini-website stating what patient data you collect, why, how long you keep it, how to withdraw consent, and who to contact for privacy complaints.
- [ ] **Grievance Contact / DPO:** Name one clinic contact (e.g., Owner/Administrator) responsible for handling patient data requests and complaints.
- [ ] **Breach Response Plan:** Write down what to do within the first 72 hours if a device is lost or credentials leak (revoke/deactivate member in ClinicOS immediately, rotate Supabase keys/passwords, assess affected patients, notify the Data Protection Board of India & affected individuals where required).
- [ ] **Data Processor Agreements / Hosting Region:** Review DPAs for Supabase, your SMTP provider, and any WhatsApp/SMS tools. Check your Supabase project's **database region** (e.g., Mumbai `ap-south-1` if you prefer India data residency) and confirm cross-border transfer rules.
- [ ] **Clinical & Tax Retention:** Align erasure workflows with mandatory medical record retention (e.g., NMC / Clinical Establishments Act rules) and tax/accounting retention periods before approving deletion requests.
- [ ] **Legal Review:** Have an Indian healthcare/privacy lawyer verify compliance with the DPDP Act, 2023, DPDP Rules, 2025, and applicable state clinical establishment laws before launching to real patients.

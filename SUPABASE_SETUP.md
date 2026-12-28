# ClinicOS + Supabase Multi-User Sync Setup Guide

This package connects your ClinicOS dashboard to **Supabase** so **Owners, Managers, Doctors, Reception, and Staff** all stay synced in real time across devices with PostgreSQL **Row-Level Security (RLS)**, **email invites**, **offline queueing**, and **audit logs**.

## Files included

- `index.html` — Upgraded ClinicOS dashboard hooked into Supabase sync, RBAC navigation, and the `window.ClinicOS` bridge
- `supabase/schema.sql` — Complete idempotent PostgreSQL schema, helper functions, RPCs, RLS policies, audit logs, and Realtime publication
- `supabase-config.js` — Client-side Supabase URL, anon/publishable key, and sync settings
- `supabase-sync.js` — Auth UI, clinic onboarding/switcher, diff-based sync engine, offline outbox, Realtime listener, and Team Access management panel
- `package.json` — Declares `@supabase/supabase-js` and local dev/check scripts
- `.env.example` — Credential reference (never commit real secrets or `service_role` keys)

---

## Step 1: Create a Supabase project

1. Go to [supabase.com](https://supabase.com/) and create a new project.
2. Wait ~1 minute for the database to finish provisioning.
3. Open **Project Settings → API** and copy:
   - **Project URL** (`https://<ref>.supabase.co`)
   - **anon / publishable key** (safe for browser apps because RLS enforces security)

> **Never** paste your `service_role` / secret key into `supabase-config.js` or the browser.

---

## Step 2: Run the database schema (`supabase/schema.sql`)

1. In Supabase Dashboard, open **SQL Editor → New Query**.
2. Copy the entire contents of `supabase/schema.sql`, paste it in, and click **Run**.
3. This creates:
   - `public.clinics` — Clinic workspaces (supports multi-branch / multi-clinic switching)
   - `public.clinic_members` — User memberships & roles (`owner`, `manager`, `doctor`, `reception`, `staff`)
   - `public.clinic_invites` — Pending email invites (auto-accepted when the staff member signs in)
   - `public.clinic_documents` — Singleton config docs (`profile`, `website`, `growthTargets`)
   - `public.clinic_records` — Normalized per-record sync across all **20 collections** (with soft deletes & version bumping so concurrent edits never overwrite each other)
   - `public.audit_logs` — Append-only activity log visible to Owners & Managers
   - Helper RPCs: `bootstrap_clinic()`, `accept_pending_invites()`, `bulk_sync_clinic()`
   - Strict **RLS policies** + **Realtime** publication (`supabase_realtime`)

*(Optional)* Uncomment Section 7 at the bottom of `schema.sql` if you want a private Supabase Storage bucket (`clinic-files`) for uploaded PDFs/images.

---

## Step 3: Configure Auth URLs in Supabase

1. Open **Authentication → URL Configuration**.
2. Set **Site URL** to your deployed ClinicOS URL (or `http://localhost:8080` while testing locally).
3. Under **Redirect URLs**, add both your production URL and `http://localhost:8080/*`.
4. Under **Authentication → Providers → Email**, make sure Email auth is enabled. (For quick internal testing you can toggle off "Confirm email", then turn it back on before production.)

---

## Step 4: Connect ClinicOS to your Supabase project

Choose either option:

### Option A — Hardcode for team deployment (recommended)
Edit `supabase-config.js`:
```js
window.CLINICOS_SUPABASE_CONFIG = {
  SUPABASE_URL: 'https://YOUR_PROJECT_REF.supabase.co',
  SUPABASE_ANON_KEY: 'YOUR_SUPABASE_ANON_OR_PUBLISHABLE_KEY',
  REQUIRE_AUTH_WHEN_CONFIGURED: true,
  ENABLE_REALTIME: true,
  SYNC_DEBOUNCE_MS: 250
};
```

### Option B — Connect right inside the browser
Run the app, click **Connect Supabase** in the top bar, and paste your Project URL and anon key.

---

## Step 5: Run locally or deploy

### Local preview
```bash
npm run dev
# Open http://localhost:8080
```
*(You can also deploy the folder as a static site to Vercel, Netlify, Cloudflare Pages, or GitHub Pages — zero build step required!)*

---

## Step 6: Set up Owner, Managers & Staff

1. **Owner:** Open ClinicOS → **Create Account** (or Sign In) → **Create Clinic Workspace**.
   - Check **"Also import my current local browser data"** if you want to migrate existing records from `localStorage` into Supabase immediately.
2. **Invite Team:** Go to **Settings & Backup → Cloud Sync & Team Access → Invite team member**.
   - Enter the staff member's exact email, name, and role (`owner`, `manager`, `doctor`, `reception`, or `staff`).
   - Click **Send / Create Invite**, then **Copy invite** to share the app URL + instructions via WhatsApp/Email.
3. **Staff joins:** When the invited person opens ClinicOS and signs up / signs in with that exact email (via password or Magic Link), ClinicOS automatically accepts their invite and loads the clinic's live synced data with permissions scoped to their role!

---

## Role Permission Matrix (enforced in PostgreSQL RLS)

| Role | Read Access | Write Access | Team & Admin |
| :--- | :--- | :--- | :--- |
| **Owner** | Everything | Everything | Full control: invite/edit/remove any role, replace cloud data, audit log |
| **Manager** | Everything | Everything | Invite/edit/deactivate `doctor`, `reception`, `staff`; view audit log |
| **Doctor** | All except `expenses`, `dayClosings`, `campaigns` | `patients`, `appointments`, `queue`, `tasks`, `clinicalRecords`, `prescriptions`, `documents`, `consents`, `contactLogs`, `waitlist`, `staffLeaves` | Read-only team list |
| **Reception** | All except `clinicalRecords`, `prescriptions`, `expenses`, `dayClosings` | `patients`, `appointments`, `queue`, `waitlist`, `contactLogs`, `leads`, `bills`, `tasks`, `consents`, `campaigns` | Read-only team list |
| **Staff** | `patients`, `appointments`, `queue`, `waitlist`, `tasks`, `sops`, `services`, `staff`, `staffLeaves`, `inventory` | `queue`, `tasks`, `inventory`, `waitlist`, `contactLogs` | Read-only team list |

---

## Sync & Reliability Notes

- **No overwrite conflicts:** Every `save()` computes an exact diff against the last synced snapshot and upserts only modified records (so a receptionist checking in a patient and a doctor writing a prescription never clobber each other).
- **Soft deletes:** Deleted records set `deleted_at` so deletions propagate reliably to every open tab and device.
- **Offline queue:** If internet drops, changes stay queued in browser storage (`clinicos_sb_outbox_v1`) and flush automatically when connectivity returns.
- **Modal safety:** Incoming Realtime updates wait until any open form modal is closed before re-rendering, preventing lost keystrokes.
- **Before storing real patient health data:** Enable Supabase daily backups/PITR, enforce strong passwords + email confirmation + MFA for Owners/Managers, configure custom SMTP for auth emails, and verify local healthcare privacy compliance (e.g., India's DPDP Act / DISHA, HIPAA, etc.).

# ClinicOS — UPI Payments & YouPI-PG Edge Functions

ClinicOS supports **two** safe `MANUAL_UPI` payment modes using the **same** review table (`subscription_payment_attempts`):

1. **Direct Native UPI QR + UTR (100% on Supabase — works today, zero extra server):**
   - Run `supabase/migration_payments.sql` once in Supabase SQL Editor.
   - Open **Super Admin (`/admin/`) → UPI Payments → Gateway Settings** and enter your `upi_id` & `payee_name`.
   - Clinic Owners open **Owner Panel (`/owner/`) → Billing & Upgrade**, scan the scannable UPI QR (or tap **Open UPI App**), and submit their 12-digit UTR.
   - You verify the UTR in your bank statement in **Super Admin → UPI Payments** and click **Approve & Activate** (atomically activates plan, extends `valid_until`, creates paid invoice, updates MRR history).

2. **Full YouPI-PG Server Bridge (when you host YouPI-PG on Render / VPS):**
   > **Note:** Supabase Edge Functions are serverless and cannot run the full YouPI-PG Node.js 24 server (SQLite WAL + WhatsApp Baileys socket + observers). Host YouPI-PG separately using its `render.yaml` or `docker-compose.yml`, then connect it to these two Edge Functions.

   ```bash
   # 1. Link your Supabase project (one time)
   supabase link --project-ref vabgvxlvnaswlvsytesk

   # 2. Set server-only secrets (NEVER put these in supabase-config.js!)
   supabase secrets set \
     YOUPI_API_URL=https://pay.yourdomain.com \
     YOUPI_MERCHANT_ID=your-merchant-uuid \
     YOUPI_MERCHANT_API_KEY=mk_live_xxx \
     YOUPI_WEBHOOK_SECRET=your-webhook-secret \
     CLINICOS_RETURN_URL=https://xyptora.github.io/clinicos-app/owner/

   # 3. Deploy both Edge Functions
   supabase functions deploy youpi-create-session
   supabase functions deploy youpi-webhook --no-verify-jwt
   ```

   - In **YouPI-PG Admin**, set your webhook URL to:
     `https://vabgvxlvnaswlvsytesk.supabase.co/functions/v1/youpi-webhook`
   - In **YouPI-PG `.env`**, set `YOUPI_ALLOWED_RETURN_ORIGINS` and `YOUPI_ALLOWED_ORIGINS` to your ClinicOS domain (e.g. `https://xyptora.github.io`).
   - In **ClinicOS Super Admin (`/admin/`) → UPI Payments → Gateway Settings**, toggle **Enable YouPI-PG Checkout** → **ON**.

> **Safety Warning:** Per YouPI-PG's own docs, it is experimental software and webhooks/SMS/email alerts are **never** treated as proof of settlement. All payments remain `pending_verification` until you verify them against your bank statement.

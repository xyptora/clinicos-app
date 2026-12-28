# Clean Routes, PWA Install & Separate Super Admin Deploy

## 1. Clean Routes (Works on GitHub Pages, Vercel, Netlify & Cloudflare Pages)
- `/` → **Public Marketing & Pricing Landing Page** (`index.html`) with Monthly/Annual pricing toggle, WhatsApp **Book Demo** buttons, DPDP safeguards summary, FAQ, and **Install App** CTA.
- `/app/` → **ClinicOS Cloud-Synced Clinic App** (`app/index.html`) — PWA `start_url` opens straight here.
- `/owner/` → **Owner Health Dashboard & Control Panel** (`owner/index.html`).
- `/admin/` → **Super Admin SaaS Business Dashboard** (`admin/index.html`, `noindex`, NOT linked anywhere on the public site).
- Legacy `/app.html`, `/owner.html`, and `/admin.html` redirect cleanly to their new folder routes.

## 2. Configure Your WhatsApp Number (1 Line)
Open `supabase-config.js` and set:
```js
WHATSAPP_NUMBER: '919876543210', // country code + number, NO '+' or spaces
```
All landing-page **Book Free Demo** and plan buttons (`Starter`, `Growth`, `Pro`) will immediately open WhatsApp pre-filled with the selected plan.

## 3. Host Super Admin Separately (Recommended for Production)
When moving off GitHub Pages to a custom domain:
1. Build a standalone Super Admin bundle pointing to your live clinic app URL:
   ```bash
   bash scripts/build-admin-dist.sh https://app.yourbrand.com/app/
   ```
2. Deploy `./dist-admin/` to a **separate private project** on Vercel, Netlify, or Cloudflare Pages (e.g. `https://ops.yourbrand.com/`).
3. Remove the `admin/` folder and `admin.html` from your public client deployment if you want zero admin routes on the public domain.
4. *(Optional extra lock)* Enable Cloudflare Access / Vercel Password Protection on `ops.yourbrand.com` on top of Supabase `platform_admins` RLS.

## 4. PWA ("Install App")
- **Windows / Mac (Chrome or Edge):** Open `/` or `/app/` and click **Install App** (or the install icon in the address bar).
- **Android (Chrome):** Tap **Install App** or `⋮` → **Add to Home screen / Install app**.
- **iPhone / iPad (Safari):** Tap **Share** (`↑`) → **Add to Home Screen**.
- The Service Worker (`sw.js`) caches only the app shell and icons — it **never** caches Supabase API responses, `supabase-config.js`, or `/admin/`.

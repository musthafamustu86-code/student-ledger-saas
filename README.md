# Student Ledger (SaaS)

A multi-tenant student finance ledger for schools, colleges and academies.
Each institution has its own data, branding, staff and licence.
This is a separate product from the personal Sincere Academy ledger.

## Stack

- Static single-page app in `public/` (plain JavaScript modules, no build step).
- Supabase for database, login, Row Level Security (RLS), server functions (RPC) and logo storage.
- Cloudflare Pages for free static hosting.
- Supabase Free Tier and Cloudflare Pages Free: zero initial cost.

## Roles

- **Super Admin (platform owner):** creates activation links, manages institutions, licences and payments. Cannot read student ledgers.
- **Institution Admin:** manages students, transactions, reports, settings and staff for one institution.
- **Staff:** selected permissions only: add students, record transactions, export reports.

## Data safety

- All money writes go through server functions (`record_transaction`, `reverse_transaction`) that update the entry, student totals and dashboard summary in one database transaction.
- RLS is on for every exposed table. Institutions cannot see each other's data.
- Entries are never edited or deleted. A reversal adds a correcting entry.
- Students are archived, never deleted.
- Expiry or suspension never deletes data.

## Setup (one time)

1. **Create a Supabase project** (https://supabase.com, Free plan).
2. **Run the database file.** Open SQL Editor, paste `supabase/install.sql`, and run it. This creates tables, RLS, functions and the public `logos` storage bucket.
3. **Set your keys.** In `public/js/config.js` put your project URL and publishable (anon) key. These are safe in the browser; security comes from RLS and server functions. Never put the `service_role` key in the app.
4. **Auth settings** (Supabase Dashboard → Authentication → Providers → Email):
   - For instant sign-up and activation, turn **Confirm email** off.
   - Keep email/password on.
5. **Create the platform owner.** In Supabase Dashboard → Authentication → Users, create your own account (or sign up in the app). Then in SQL Editor run:
   ```sql
   insert into public.platform_admins (user_id)
   select id from auth.users where email = 'you@example.com'
   on conflict do nothing;
   ```
6. **Deploy the app** to Cloudflare Pages:
   - Push this repo to GitHub.
   - Cloudflare Dashboard → Workers & Pages → Create → Pages → Connect to Git.
   - Framework preset: **None**. Build command: empty. Build output directory: `public`.
   - Add your `pages.dev` URL in Supabase Dashboard → Authentication → URL Configuration (Site URL and redirect URLs).

## Local preview

Open `public/index.html` through a local web server, for example:

```
python -m http.server 8788 --directory public --bind 127.0.0.1
```

Then open http://127.0.0.1:8788.

## First steps after deploy

1. Sign in as the platform owner. The app opens **Super Admin**.
2. Create an activation link (choose plan, limits and link validity). Copy the link.
3. Open the link in a new browser (or send it to the institution). Create the admin account and finish the 4-step onboarding.
4. The institution admin can then add students, record money, open reports, upload a logo and add staff in **Settings**.
5. Staff create their own account on the sign-in page, then the institution admin adds their email in **Settings → Staff access**.

## Licences and payments

- Licence types: `trial`, `monthly`, `yearly`, `lifetime`, `custom`.
- Payments are recorded manually by the platform owner (`licence_payments`).
- When a licence expires, the ledger becomes read-only. Data is kept.
- When an institution is suspended, changes are blocked. Data is kept.

## Project layout

```
public/               static app (Cloudflare Pages output folder)
  index.html          screens and app shell
  css/styles.css      styles
  js/config.js        Supabase URL + publishable key, product settings
  js/db.js            Supabase client and row mappers
  js/state.js         signed-in user, institution, role, permissions
  js/auth.js          sign in, session, membership and licence check
  js/app.js           screens, router, branding
  js/activate.js      activation link and 4-step onboarding
  js/dashboard.js     totals, recent entries, chart
  js/students.js      student list, form, PIN, archive
  js/ledger.js        student ledger, deposits and withdrawals
  js/import.js        CSV import (students, add money, deduct money)
  js/reports.js       whole-school, individual and cash flow reports
  js/settings.js      profile, ledger settings, logo, staff access
  js/superadmin.js    activation links, institutions, licences, payments
  js/ui.js, js/utils.js  shared helpers
supabase/
  install.sql         full database setup (run once in SQL Editor)
  migrations/         the same setup in numbered files
```

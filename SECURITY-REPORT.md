# KEYORA Security Notes

- Never put `SHOPIER_PAT` or `KEYORA_ADMIN_TOKEN` in browser JavaScript, Vite `VITE_*` variables, GitHub, or chat.
- Store secrets in Vercel Project Settings → Environment Variables and redeploy after changes.
- `/api/shopier/products` is a read-only public catalog proxy and returns only selected product fields.
- `/api/shopier/orders` is protected with `KEYORA_ADMIN_TOKEN`; do not call it from public frontend code. Order responses may contain personal/customer data.
- This API integration scaffold has not been validated against the user's live Shopier account. Test with a non-sensitive request and inspect only status/error codes, never tokens or customer data.
- `SUPABASE_SERVICE_ROLE_KEY` / `SUPABASE_SECRET_KEY` bypasses row level security: server-side Vercel variables only.
- `/api/shopier/webhook` verifies the `Shopier-Signature` HMAC over the raw body with `SHOPIER_WEBHOOK_TOKEN`, then re-reads the order from the Shopier API with the PAT; payload amounts are never trusted. Paid amounts that differ from the order total are flagged for review.
- `/api/admin` requires `KEYORA_ADMIN_TOKEN` (constant-time comparison, 10 failures per IP → 15 min block). `CRON_SECRET` can only trigger the nightly expiry/sync task.
- Members can read only their own orders, and only customer-facing columns (RLS + column grants). All other tables are closed to browser keys; writes go through service-role functions.
- `/api/forms` checks Origin, rate-limits per IP, uses a honeypot field and requires explicit newsletter consent.

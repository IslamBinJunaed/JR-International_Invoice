# JR International Invoice

Sales & shipping invoice app for JR International — installable (PWA), works offline, and syncs
the Sale and Shipping folders between devices through Cloudflare.

- `index.html` – the app (all UI and logic)
- `src/worker.js` – sync API (`/api/*`) with a SQLite Durable Object as the database
- `wrangler.jsonc` – Cloudflare config. Deploy command: `npx wrangler deploy`
- Secret `TEAM_PASSWORD` is set in the Cloudflare dashboard (Worker → Settings → Variables and Secrets), never in this repo.

Edit, commit and push — Cloudflare redeploys automatically and installed apps update on next open.

# WebIntentOS (SANDBOX: all payment operations are simulated)

## Run locally (Node >= 22.13, no npm install)
    node server.js            # http://localhost:3000
First-run demo logins: analyst / support / admin, password `<name>-demo`.
Set `ADMIN_PASSWORD`, `SUPPORT_PASSWORD`, `ANALYST_PASSWORD` (min 8 chars) before the first start to use your own.
Delete the .db file to reset data.

## Deploy
    docker build -t webintentos .
    docker run -p 3000:3000 -v wios-data:/data \
      -e ADMIN_PASSWORD=... -e SUPPORT_PASSWORD=... -e ANALYST_PASSWORD=... webintentos
- `NODE_ENV=production` refuses to start without the three passwords.
- SQLite lives at `DB_FILE` (default `/data/webintentos.db` in Docker): mount a persistent volume.
- Health check: `GET /healthz`. Put HTTPS in front (Render, Railway, Fly.io, or nginx/Caddy).
- See `.env.example`. Never commit `.env` or `*.db`.

## Files
`server.js` API + SQLite + auth + RBAC + audit | `public/index.html` UI | `Dockerfile` | `.env.example`

# Family Gift Exchange

Name-based Christmas wish lists with personal WhatsApp login links.

## Live (preferred — Zo Computer)

- App: https://family-gift-francky.zocomputer.io/?room=0413c5fa843b26816ceb6276
- Admin: https://family-gift-francky.zocomputer.io/admin.html?room=0413c5fa843b26816ceb6276
- API: `/v2/xmas-fc-<room>/state` (same host; replaces MantleDB)

## GitHub Pages (kept as rollback / alternate frontend)

- https://francky888.github.io/family-gift-exchange/?room=0413c5fa843b26816ceb6276
- Frontend on Pages talks to the Zo API host (no MantleDB).

Personal login: `?room=...&login=<token>`

Francky backup code: `8197` (unchanged).

Shared list storage lives on Zo Computer under `server/data/` — no MantleDB daily cap.

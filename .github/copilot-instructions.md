# Project Rules — Ayam Jukut Cabe Ijo WA Bot

- Runtime: Node.js 20+ ESM (`"type": "module"`). Never use `require()` or CommonJS except `ecosystem.config.cjs`.
- No Docker. Code must run on both Windows (dev) and Ubuntu + PM2 (production). Always use `path.join()`.
- Keep code simple, modular, and concise. Avoid unnecessary abstractions, extra dependencies, or boilerplate.
- Never hardcode secrets, phone numbers, group JIDs, or tokens; always read from `.env`.
- All WhatsApp replies, logs, and comments must be concise natural Indonesian with minimal/no emojis.
- Anti-ban defaults: FIFO message queue, 2–4.5s random composing delay, per-chat cooldown, group whitelist.
- Before adding files or changing structure outside the requested scope, ask first.
- Keep responses short: state what changed and the exact command to run next.
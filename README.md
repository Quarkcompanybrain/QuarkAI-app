# Quark AI

Company brain: org-wide AI workspace for files, projects, and chat over your team's knowledge. See [PRODUCT_PLAN.md](PRODUCT_PLAN.md) for the full architecture and data model.

## Setup

### 1. Backend

```bash
cd backend
npm install
cp .env.example .env
```

Fill in `.env`:
- `MONGODB_URI` — a MongoDB **Atlas** cluster (required — Atlas Vector Search powers retrieval, a local/self-hosted Mongo won't support it)
- `JWT_SECRET` — any long random string
- `GMAIL_USER` / `GMAIL_APP_PASSWORD` — for OTP and invite emails ([create an app password](https://myaccount.google.com/apppasswords))
- `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `S3_BUCKET_NAME` / `AWS_REGION` — for file storage
- `ANTHROPIC_API_KEY` — powers chat (Sonnet) and file chunking (Haiku)
- `OPENAI_API_KEY` — powers embeddings and low-cost WhatsApp ingestion decisions
- `INTEGRATION_ENCRYPTION_KEY` — 64-char hex string (32 bytes), encrypts stored integration credentials (e.g. WhatsApp session data) at rest. Generate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

```bash
npm run dev   # http://localhost:4000
```

The Atlas Vector Search index on `chunks` is created automatically on startup if it doesn't exist yet (see `ensureVectorIndex` in `src/config/db.js`) — Atlas takes a couple of minutes to finish building it in the background after that; chat retrieval returns zero results (not an error) until it's ready. Check status any time with:

```bash
node -e "require('dotenv').config();require('mongoose').connect(process.env.MONGODB_URI).then(async m=>{console.log(await m.connection.db.collection('chunks').listSearchIndexes().toArray());process.exit(0)})"
```

### 2. Frontend

```bash
cd frontend
npm install
cp .env.example .env   # defaults to http://localhost:4000/api, adjust if needed
npm run dev             # http://localhost:5173
```

### Production: SSE behind Nginx

The WhatsApp connection screen uses Server-Sent Events (SSE) to deliver the QR code and connection status. The backend sends an immediate SSE heartbeat and disables Nginx buffering with `X-Accel-Buffering: no`; the EC2 Nginx proxy must also avoid WebSocket-only headers and response buffering.

For `/etc/nginx/sites-available/quark-backend`, use this proxy block inside the HTTPS server:

```nginx
location / {
    proxy_pass http://127.0.0.1:4000;
    proxy_http_version 1.1;

    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";

    proxy_buffering off;
    proxy_request_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
```

Do not set `Upgrade` or `Connection 'upgrade'` for this SSE proxy. After updating the server configuration, run:

```bash
sudo nginx -t
sudo systemctl reload nginx
pm2 restart <backend-app-name> --update-env
```

## What's built

- Auth: OTP email signup, login, JWT sessions, multi-org support with an active-org switcher
- Orgs: creation, email invites, admin/member roles
- Projects: any org member can create projects (up to 10 per person per org) through a dedicated flow for name, website, relevance description, and up to 10 initial context files; membership, org-member invites, and creator-only soft deletion with confirmation
- Files: upload to S3, then the configurable OpenAI ingestion model (`OPENAI_INGESTION_MODEL`, default `gpt-5.4-mini`) processes PDF/image inputs natively and extracted DOCX/PPTX/XLSX/XLS/CSV/TXT/Markdown text before knowledge ingestion
- Chat: personal or project-scoped RAG retrieval, Claude Sonnet responses streamed via SSE, with formatted assistant responses
- Daily brief: opt-in per user (Profile → Daily brief, off by default). Once per org per day (at or after `DAILY_REPORT_HOUR` in `DAILY_REPORT_TIMEZONE`, default 09:00 Asia/Kolkata), everyone who turned it on gets one short email covering only the projects they are a member of (people with the same projects share one generated brief, each gets their own email): an executive summary of the 5 most important things across projects (items needing the admin's action first, then key updates), followed by a brief of at most 3 sentences per active project. It is written in a single Claude call (`ANTHROPIC_REPORT_MODEL`) with token limits per project section and for the whole prompt and response (see the budgets at the top of `dailyReport.service.js`; projects beyond the limits are listed with counts only), from the project memories captured or updated since the previous brief, plus WhatsApp, file, and chat activity counts (only messages with text or a file; reactions and other system events aren't counted). Personal-scope data is never included. A project appears only when something was learned or added; a day with none sends nothing. A `DailyReport` record per org and date makes the send idempotent across PM2 processes and retries failures up to 3 times. Preview any org's brief without sending it: `npm run report:daily -- --org <orgId> [--hours 24] [--as member@example.com] [--to you@example.com | --send]`
- Three-tier data isolation (org → project/personal) enforced in shared middleware, soft delete everywhere
- Integrations: WhatsApp (via Baileys — unofficial, see warning below), connected per-user with session credentials encrypted at rest. On the Integrations page the owner turns on the chats and groups Quark AI may read (a cached catalog of chats populated by the connection; up to 100 readable chats). Every live received and sent message is retained with plaintext text/caption plus sender, chat/group, reply, mention, and timestamp metadata. Nothing is linked per project: each message in a readable chat is routed once to the one project it is about among the projects the account owner is a member of (in every org they belong to), or none, by `OPENAI_ROUTING_MODEL` (default `gpt-5.4-mini`, stored on the message as `routing`). Routing runs per chat batch with the chat's recent messages and where its earlier messages were filed as context; replies follow the message they answer. Messages are coalesced durably per chat for routing, then per chat and project for ingestion (default: 5 minutes, 30 messages, or 12k characters) before one OpenAI ingestion-model decision; all source-message IDs are retained on resulting memory. A MongoDB worker atomically claims batches, retries failures, and recovers interrupted work after restart without an external queue. Files and WhatsApp ingestion use the configurable OpenAI model (`OPENAI_INGESTION_MODEL`, default `gpt-5.4-mini`), while Claude is reserved for product chat, chat titles and the daily brief (`ANTHROPIC_CHAT_MODEL` / `ANTHROPIC_REPORT_MODEL`, default `claude-sonnet-5-5`; `ANTHROPIC_CHAT_TITLE_MODEL`, default `claude-haiku-5-5`). Memories are written as attributed facts: senders and @mentions are resolved to names, the connected account's own messages are attributed to its owner by name, and internal ids are kept out of memory text. Each WhatsApp reply is shown together with the message(s) it replies to (up to 3 levels), and during ingestion the AI can fetch specific messages by id or run focused, scoped MongoDB queries over earlier messages in the same chat (date, sender, direction, type, reply, mention, full-text/literal text, and ingestion filters) to obtain complete discussion context. Supported WhatsApp attachments (images, PDF, DOCX, PPTX, XLSX/XLS, CSV, TXT, Markdown) are uploaded to S3 when they arrive (WhatsApp media can't be fetched later), routed with the chat, and enter the same OpenAI file-processing pipeline in the routed project; audio and video binaries are intentionally skipped. Sockets reconnect automatically after restart without re-scanning the QR code. Auth-key counts and encrypted size are tracked per connection, but active Signal keys are never auto-pruned.

- Integrations: Email (IMAP). Each user can connect up to 5 mailboxes with an app password; credentials are checked with a real IMAP sign-in, then stored encrypted at rest. The IMAP server is detected from the address or its MX records (Gmail/Google Workspace, Zoho, Yahoo, iCloud, Titan, GoDaddy, Hostinger), or entered manually. Outlook/Microsoft 365 isn't supported, because Microsoft no longer allows password-based IMAP. A connected mailbox is read whole: each email is routed to the one of the owner's projects it is about (or none), as with WhatsApp messages; a reply follows its thread when the thread is already filed.
  - **Network:** mail servers are always reached over IPv4 (the EC2 host has no IPv6 route). A network error is only reported to Sentry once a mailbox has failed 3 polls in a row; one-off timeouts are logged and retried on the next poll.
  - **Sync:** a poller (`EMAIL_SYNC_POLL_MS`, default 2 min, leased per mailbox so PM2 processes don't overlap) reads new mail from INBOX and the Sent folder after the mailbox is connected. There's no backfill, and messages are never marked as read. Mailboxes whose owner belongs to no project are never fetched.
  - **Filtering and threading:** newsletters, mailing lists, and auto-replies are detected from their headers or a no-reply / newsletter / notification / invoice style sender address, stored, and skipped. Quoted reply history is stripped so each message is evaluated once; forwarded content is kept. Threads are grouped by Gmail thread ID or the `References` header.
  - **Ingestion:** a durable worker (`EMAIL_INGESTION_POLL_MS`) routes new emails in batches per mailbox, then runs one memory decision per email in its routed project, with the previous messages in the thread as context. It retries failures and recovers interrupted claims. Supported attachments are uploaded to S3 once and go through the same file pipeline as uploads.

- Integrations: Cheerio AI (webhook). A user creates a Cheerio connection on the Integrations page and gets a secret webhook URL (`/api/webhooks/cheerio/<token>`; only a hash of the token is used for lookup, and the token itself is stored encrypted). The page walks the customer through adding a "Send webhook" step to their Cheerio workflows, with a suggested JSON body (`event_id`, `channel`, `direction`, `contact_name`, `contact_phone`, `message`, `timestamp`). Cheerio lets customers write that body themselves, so common alternative field names are also recognised, and a body with no message field is kept as key/value text. Like mailboxes, a connection is read whole and each event is routed to one of the owner's projects (events in an already-filed conversation follow it); calls for a connection whose owner belongs to no project are acknowledged but not stored. Each event is stored once (deduplicated by event id, or by a hash of the body) and a durable worker runs one memory decision per event in its routed project, with the previous events from the same contact as context. Set `PUBLIC_API_URL` in production so the URL shown is the public one.

- Requeueing old failures: `node scripts/migrations/requeue-failed-ingestion.js [--apply]` puts WhatsApp, file, and email ingestion that failed on credits, rate limits, or since-fixed request bugs back in the queue. It only changes status fields and never deletes anything.
- Ingestion retries: temporary AI failures (rate limits, 5xx, network errors, and running out of credits) put the WhatsApp, email, Cheerio, or file work back to pending with exponential backoff (1 min doubling to 1 h, up to 6 attempts); permanent errors fail straight away. When the OpenAI account is out of credits, every ingestion worker in that process pauses for 10 minutes and those retries don't use up attempts, so an outage can't burn through the backlog or flood Sentry. Files whose processing was interrupted (a crash or restart) are picked up again by a file worker.

- Storage: chunk embeddings are 512-dimension `text-embedding-3-small` vectors (`OPENAI_EMBEDDING_DIMENSIONS`) stored as BSON float32 binaries in `chunks.vector`, indexed by `VECTOR_SEARCH_INDEX` (default `chunk_vector_index_512`). That is about 2 KB per chunk instead of ~20 KB for 1536 numbers stored as doubles, for roughly a 1% drop in retrieval quality. Changing the dimensions means re-embedding every chunk: `node scripts/migrations/embeddings-512.js` re-embeds anything missing a vector, and `--finalize` then removes the old `embedding` field and index.
- Storage: WhatsApp messages from chats Quark AI may not read are deleted after `WHATSAPP_UNLINKED_MESSAGE_RETENTION_DAYS` (default 30) by a TTL index; turning reading on for the chat keeps its history as lookup context (earlier messages aren't ingested). The AI's chat-context lookup searches message text with regex within one chat, so there's no full-text index on message content.

  **⚠️ WhatsApp risk**: Baileys automates WhatsApp Web, which is against WhatsApp's Terms of Service and carries a real risk of the connected number being flagged or banned. The Integrations page shows this warning to users; consider using a spare/secondary number rather than a primary line, in dev and in production.

- Google Sheets & Docs in chat: paste a Sheet or Doc link and the chat AI can read it, and append/overwrite sheet cells or append/replace doc text when asked. Access goes through one server-wide Google service account (`GOOGLE_SERVICE_ACCOUNT_KEY_BASE64`): users share each file with its email (Viewer to read, Editor to change), shown on the Integrations page. The AI can only open links the user pasted in that chat, and the first org to use a file claims it, so other orgs that obtain the link are refused.

## On hold

- **Email reply drafting**: deciding whether a new email deserves a reply, drafting one from project memory, and saving it as a draft in the user's mailbox. Paused until email ingestion has run in production for a while. With IMAP, a draft can be saved by appending to the Drafts folder with `In-Reply-To`/`References` headers so it threads correctly.

## Verified so far

- Backend: all files pass `node --check` (syntax-clean); full request flow not yet exercised against a live Atlas cluster (needs your credentials)
- Frontend: `tsc --noEmit` and `vite build` both pass clean; Login/Signup/protected-route redirect confirmed visually in-browser

Once your `.env` is filled in, walking through signup → create org → invite a teammate → create a project → upload a file → chat is the natural first end-to-end test.

**WhatsApp integration specifically**: verified end-to-end through a real Baileys connection generating a scannable QR code over SSE, plus disconnect/cleanup. Before relying on it in production, run a paired-account check for inbound/outbound text and one supported attachment to confirm your WhatsApp account, S3, Atlas, Anthropic, and OpenAI configuration work together.

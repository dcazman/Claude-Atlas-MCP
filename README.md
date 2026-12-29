# Claude-Atlas-MCP

Self-hosted MCP server that gives Claude persistent memory across conversations — **entities**, **observations**, **history**, **timed reminders**, plus a **tray** for things that arrive and a **shelf** for ideas — in a lightweight Node/SQLite backend you run yourself.

Point Claude at it as an MCP connector and it can remember what you're working on from one conversation to the next: ongoing projects, decisions and their rationale, facts about you and your setup, and things to resurface on a future date.

## Why

Claude forgets everything when a conversation ends. Atlas is a small, boring, durable memory layer you own end to end — no third-party service, no vendor lock-in. It's a single Node process backed by one SQLite file. Run it on a home server, a VPS, or your laptop.

It starts blank on purpose. There is no schema of *your* life baked in, no assumed job, no required issue tracker — just a shape that fills in as you use it.

## Quick start

```bash
git clone https://github.com/dcazman/Claude-Atlas-MCP.git
cd Claude-Atlas-MCP
docker compose up -d --build
docker compose logs atlas-mcp
```

No `.env`, no token, no config. On first start Atlas creates the database, generates one token per scope, and prints them:

```
    work     3f2a…   (caller "work-client")
    personal 9c41…   (caller "personal-client")
    shared   b7e0…   (caller "shared-client")

  Connect a client to:  http://localhost:7784/atlas-mcp?token=<one of the above>
```

The tokens are saved next to the database and reused on every restart. Data lives in `./data`, a single SQLite file. That's the whole setup.

**Check it worked:**

```bash
curl -s localhost:7784/health
# {"ok":true,"service":"atlas-mcp","version":2,"port":"7784"}

TOKEN=<one of the tokens printed above>
curl -s -X POST localhost:7784/atlas-mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H "x-atlas-token: $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":
       {"name":"add_observation","arguments":
        {"section":"work","entity":"Atlas","content":"Installed today."}}}'
```

If that returns an `observation_id`, the whole stack works: your first memory is on disk and Claude can read it back.

<details>
<summary>Prebuilt image, bare Node, or your own tokens</summary>

CI publishes an image on every push to `main` and one per release (swap `latest` for a tag such as `v6.0.0` to pin it), if you'd rather not build:

```bash
docker run -d --name atlas -p 7784:7784 -v "$PWD/atlas-data:/app/data" \
  ghcr.io/dcazman/claude-atlas-mcp:latest
docker logs atlas
```

Bare Node — 22.13+ for built-in `node:sqlite`. No native dependencies, nothing to compile:

```bash
npm install
npm start
```

To choose your own tokens, timezone, or groom hour instead of the defaults,
`cp .env.example .env` and uncomment what you want. Copying it unedited changes
nothing — every line is commented out on purpose.
</details>

### Upgrading

Back up the `data` folder, then:

```bash
git pull
docker compose up -d --build
```

Database migrations run by themselves on the first start. There is no
downgrade path, which is what the backup is for. Read the
[changelog](CHANGELOG.md) for behavior changes first.

## Data model

| Concept | What it is |
|---------|-----------|
| **Entity** | A topic or project you want Claude to track (e.g. "Home Network", "Q3 Planning"). Has a name, a one-line summary, and a **core** flag (see below). |
| **Observation** | A single fact attached to an entity ("switched the router to the 6E band on 2026-06-01"). The atomic unit of memory. Editable in place, and markable **protected** so it can be corrected but never deleted. |
| **History event** | A notable thing that happened, logged to the timeline for later recall. |
| **Reminder** | A note with a `trigger_date`. Once the date arrives it auto-surfaces at the start of a conversation and stays until dismissed. Add a `trigger_time` and it becomes a **timed** reminder meant to be delivered once, by something that polls for it. |
| **Tray item** | Something that arrived and needs triage but shouldn't derail what you're doing. Capture now, decide later. |
| **Shelf item** | One of your own ideas. No date, no pressure, no aging. |
| **Section** | A top-level namespace — `work`, `personal`, or `shared`. Every tool call takes a `section`. `shared` is a handoff channel both `work`- and `personal`-scoped tokens can reach; `get_landscape` merges it into whichever section you pull. |

### The funnel

Three surfaces, in increasing order of commitment:

```
  shelf  ──graduate──▶  tray  ──promote──▶  memory
 (ideas)              (triage)          (observations)
```

- **The shelf** holds things you thought of. An idea sitting there for a year isn't a backlog failure — it's the shelf working. Ideas leave by graduating to the tray or by being killed on purpose, with the reason kept.
- **The tray** holds things that arrived. It's a queue, not a pile: capture, then promote, merge, or dismiss.
- **Memory** is the part Claude reads back at the start of a conversation.

Nothing is destroyed on the way through. Resolved items stop showing up but keep their history, including what they turned into.

### The core memory tier

Every entity has a **core** flag, off by default. `get_landscape` only returns core entities — that's the bounded "working memory" view, not a full dump of everything you've ever recorded. `promote_entity` and `evict_entity` move an entity into or out of that view, explicitly; nothing gets promoted automatically just by being touched or created. Eviction never deletes anything — an evicted entity is still fully there, just reachable by name (`get_entity`) or keyword (`search`) instead of showing up unasked.

The reasoning: the default boot call should stay small and predictable no matter how much history you've piled up, and what's in it should be a deliberate choice, so nothing enters or leaves core on its own. (Sleep, below, is separate: it applies only to entities outside core.) When you genuinely need everything, `get_landscape` takes `all: true`, and `list_entities` gives you a lightweight name/summary/core-flag/observation-count sweep over the whole section without dragging every observation along, for a browse pass before you decide what to promote or evict.

### The 30-day rule

Memory that only grows gets slower and noisier to use, and most of what gets recorded is never looked at again. So an entity nobody has touched for 30 days **goes to sleep**: it keeps its name and id, its summary becomes a one-line `[ASLEEP since …]` stub, and its observations move to an archive under their own ids. Nothing is deleted.

- **A touch** is any edit, opening it (`get_entity`, `get_observation`), or being in the top three results of a `search`. Sync jobs can read without touching (`no_touch`, or `ATLAS_NO_TOUCH_CALLERS`).
- **Waking is automatic and whole.** Opening a sleeper, or a search landing on it, puts every observation back exactly as it was and says so (`woke`). Search looks through sleeping text too, ranked just below an equally good live match, so a sleeping detail is still findable.
- **Some things never sleep:** an entity holding a protected observation, a core entity, an entity with an open reminder, and the Groom Report.
- **Nobody has to sort anything.** Coming back to a topic keeps it awake; silence lets it sleep. There is no keep/kill prompt.

This is the one thing Atlas does on its own, and it is built to be safe to leave on: it is lossless and self-reversing, the nightly groom lists what it *would* put to sleep for a week before it starts (`ATLAS_SLEEP_REPORT_ONLY_DAYS`), it works in small nightly batches, and every run is written to the Groom Report. Set `ATLAS_SLEEP_DAYS=0` to turn it off.

The companion tool is `condense_observation`: rewrite a long, diary-style fact shorter and the original is kept in the same archive, still searchable, with `restore_observation` to put it back. The Groom Report lists what is worth condensing (`FAT` lines).

**How you actually see this stuff.** `get_landscape` is the one call Claude makes at the start of a conversation, so anything that needs your attention has to come back in it:

| Surface | In the landscape | Why |
|---|---|---|
| Memory | **core entities only** | it's the context the conversation runs on, but bounded — see "The core memory tier" above; `all: true` still gets you everything |
| Due reminders | in full | the whole point is resurfacing unasked |
| **Tray** | **in full** | an untriaged capture is waiting on a decision from you |
| **Shelf** | **a count only** | reciting every idea each conversation would turn a no-pressure shelf into a nagging backlog — the count says "there's something here", `research_list` shows it when you ask |

So "capture now, decide later" works: whatever you drop in the tray mid-conversation comes back at the start of the next one, without you remembering it exists.

## Tools

38 MCP tools.

**Reading**
- `get_landscape` — the bounded view of a section (with `shared` merged in): core entities with their observations, due reminders, untriaged tray items, and a count of open shelf ideas. Call at the start of a conversation to get oriented. Pass `all: true` for the old full-dump behavior.
- `search` — ranked keyword search across entities, observations, and history, in your section and `shared`. Finds the exact phrase, or every word of the query in any order and any form ("deploying" finds "deployed"). Sleeping entities are searched too, with a small ranking penalty, marked `asleep` (or `woke`).
- `recall` — the same ranking in trimmed rows for a hook or sync job: nothing is touched, woken, or audited.
- `get_entity` — one entity and its observations by name. Opening it resets its 30-day clock and wakes it if it was asleep.
- `list_entities` — every entity in a section, core or not, with name/summary/core flag/observation count only — a lightweight full-coverage sweep, never observation bodies.
- `get_observation` — fetch up to 20 observations directly by id. Ids are stable and never reused, which makes them a cheap way to hand specific facts from one conversation to the next.
- `get_history` — the timeline of logged events.
- `get_time` — current time plus how long since this token's last call.

**Writing**
- `upsert_entity` — create or update an entity's name/summary. Redirects silently through a known alias; flags `similar_entities` on a merely-similar new name (never blocks).
- `add_observation` — attach a fact to an entity. Same alias/similarity gate as `upsert_entity` on creation.
- `update_observation` — edit a fact in place; the id stays stable. Works on protected rows.
- `remove_observation` — drop a fact that's stale or done (refuses if protected).
- `condense_observation` / `restore_observation` — rewrite a long observation shorter while keeping the original in the archive (still searchable), or put the original back. Never allowed on protected observations.
- `protect_observation` / `unprotect_observation` — mark a fact undeletable, or lift that.
- `remove_entity` — delete an entity and its observations (refuses if any is protected).
- `merge_entity` — fold a duplicate entity into the one you're keeping; moves its observations over and records the duplicate name as a permanent alias.
- `promote_entity` / `evict_entity` — move an entity into or out of the core memory tier (see above). Eviction never deletes — the entity stays reachable via `get_entity`/`search`.
- `log_event` — record a notable event to history.

**Reminders**
- `create_reminder` — a note with a `trigger_date`, an optional `trigger_time`, and an optional entity link.
- `list_reminders` — everything scheduled, due or not.
- `list_due_reminders` — everything due right now. This is what a notifier polls.
- `mark_reminder_fired` — stamp a timed reminder as delivered so it never fires twice.
- `dismiss_reminder` — mark a reminder handled (it stops surfacing).
- `remove_reminder` — delete a reminder outright.

**Tray**
- `pending_add` — capture something that arrived.
- `pending_list` — what still needs triage, oldest first.
- `pending_promote` — turn a capture into an observation on an entity.
- `pending_merge` — fold a duplicate into the one you're keeping.
- `pending_dismiss` — decide it needs nothing, with the reason kept.
- `pending_reopen` — undo any of the above.

**Shelf**
- `research_add` — park an idea.
- `research_list` — open ideas, oldest first.
- `research_promote` — graduate an idea into the tray.
- `research_kill` — retire an idea on purpose, with the reason.
- `research_reopen` — put it back.

Every tool response carries a small time footer — current server time in your
configured timezone, plus elapsed time since that token's last call — so the
model never has to guess or do date math from a stale mental clock.

## Getting notified

Atlas never pushes anything on its own — it has no idea where you'd want to be
reached. Instead, `list_due_reminders` is the contract for anything that does:

1. Poll `list_due_reminders` on whatever interval suits you.
2. Deliver the rows that carry a `trigger_time` (the passive ones are just waiting to be seen in the landscape).
3. Call `mark_reminder_fired` on each one you delivered.

Step 3 is what makes delivery exactly-once: the stamp is guarded in SQL, so
two overlapping pollers can't double-send. A dozen lines of cron-driven script
is enough to wire this to email, a chat webhook, or a phone notification.

## Groom worker

`src/groom.js` runs nightly inside the server process (no host cron needed), or
on demand with `npm run groom`. It's intentionally mechanical — no LLM calls,
no deletion of your data — and, apart from the 30-day rule, report-only:

- opens each report with a `SIZE` line (live text, entity and observation counts, how many are asleep)
- flags `FAT` entities (over 10K characters of unprotected text) and observations (over 2K) as candidates for `condense_observation`
- applies the 30-day rule: lists what it *would* put to sleep for the first week, then puts at most 25 entities per section to sleep each night (see above)
- flags likely near-duplicate observations within an entity
- flags dormant entities (60+ days untouched) as archive/compress candidates
- flags long-dismissed reminders (90+ days) as removal candidates
- rotates its own `audit_log` (90+ days) — the only thing it actually deletes (sleeping moves text to the archive; it deletes nothing)
- skips entities untouched since the last run, so repeat runs are cheap

Findings land in a per-section "Groom Report" entity for you (or Claude) to act on.
It runs at `ATLAS_GROOM_HOUR` (default 4am) in your timezone, and self-heals: a
window missed because the container was down runs at the next check.

## Connecting Claude

Atlas speaks MCP over streamable HTTP at `POST /atlas-mcp`. Add it as a connector using the server's URL with your token:

```
https://<your-host>/atlas-mcp?token=<your-secret>
```

The token is the **secret** half of an `ATLAS_TOKEN` triple (see Configuration). You can also pass it as an `X-Atlas-Token` header or a `Bearer` token instead of the query string.

There's no `section` in the URL — every tool takes a `section` argument, and which one a given conversation should default to is best set in your Claude project's custom instructions (e.g. *"Your Atlas section is personal"*). A `GET /health` endpoint is available for liveness checks.

For real use you'll want it behind HTTPS — a reverse proxy or a tunnel (Cloudflare Tunnel, Tailscale, nginx, etc.) in front of the container. The token is the only auth, so **do not expose the port publicly without TLS.**

Once connected, a good habit is to have Claude call `get_landscape` at the start of each conversation and keep entries updated as things change. The server ships instructions saying exactly that, so most clients pick it up without you writing anything.

## Securing it

Atlas's built-in auth is a shared token — fine behind a private network or tunnel, but thin if you're exposing it to the internet. For real access control, put a dedicated auth gateway in front rather than hardening this server yourself.

[**mcp-auth-proxy**](https://github.com/sigbit/mcp-auth-proxy) is a drop-in OAuth 2.1 / OIDC gateway for MCP servers — no code changes to Atlas:

- Authenticate against your own IdP (Google, GitHub, Okta, Auth0, Azure AD, Keycloak, any OIDC provider), with an optional password.
- Authorize users by exact match or glob (e.g. `*@yourcompany.com`).
- Terminates TLS and proxies HTTP transports through as-is, verified across Claude, Claude Code, ChatGPT, Copilot, and Cursor.

Roughly, you'd point it at Atlas's HTTP endpoint:

```bash
./mcp-auth-proxy \
  --external-url https://<your-domain> \
  --tls-accept-tos \
  -- http://localhost:7784/atlas-mcp
```

See its [documentation](https://github.com/sigbit/mcp-auth-proxy) for IdP setup and configuration. (Not affiliated — just a clean fit for self-hosted MCP servers like this one.)

## Configuration

All optional. Set via `.env` (see `.env.example`) or the environment:

| Variable | Purpose |
|----------|---------|
| `ATLAS_TOKEN` | One or more `caller:secret:scope` triples, comma-separated. Scope is mandatory — `work` (reaches `work`+`shared`), `personal` (reaches `personal`+`shared`), or `shared` (reaches `shared` only). Enforced server-side on every call; out-of-scope requests get a 403 and are logged. **If unset, Atlas generates a token per scope on first start and saves them to `first-run-tokens.txt` in the data directory.** |
| `ATLAS_TZ` | IANA timezone for reminders, the time footer, and the groom window (e.g. `America/Chicago`, `Europe/Berlin`). Defaults to the host TZ, then UTC. |
| `ATLAS_GROOM_HOUR` | Hour of the local day the nightly groom may start (0–23, default 4). |
| `ATLAS_SLEEP_DAYS` | Days untouched before an entity goes to sleep (default 30). `0` turns the 30-day rule off. |
| `ATLAS_SLEEP_BATCH` | Most entities put to sleep per section per night (default 25). |
| `ATLAS_SLEEP_REPORT_ONLY_DAYS` | After the rule's first run, days it only reports before it starts sleeping anything (default 7). |
| `ATLAS_SEARCH_TOUCH_TOP` | How many top search results count as a touch, and how many sleepers one search may wake (default 3). |
| `ATLAS_NO_TOUCH_CALLERS` | Token caller names whose reads never touch or wake anything — for sync or export jobs (default `groom-worker`). |
| `ATLAS_AUDIT_SKIP_TOOLS` | Read-only polls that are answered but not written to `audit_log` (default `list_due_reminders,pending_list,recall`). Set it empty to log every call. Denied calls are always logged. |
| `ATLAS_FAT_ENTITY_CHARS` / `ATLAS_FAT_OBS_CHARS` | Size at which the groom flags an entity / an observation as FAT (defaults 10000 / 2000). |
| `PORT` | Listen port (default 7784). |
| `ATLAS_DB_PATH` | Path to the SQLite file (default `../data/atlas.db` relative to `src/`; the Docker image uses `/app/data/atlas.db`). |

## Making it yours

The design is deliberately small so you can extend it without fighting it.

- **Add a tool.** Everything lives in `src/tools.js`, registered through one `guarded()` wrapper that does the scope check and the audit write. A new tool is a `guarded(name, {description, inputSchema}, handler)` block plus a function in `src/db.js`. The description matters more than the code — it's what Claude reads to decide when to reach for it.
- **Add a table.** Migrations are a `PRAGMA user_version` ladder in `src/db.js`: bump the number, write additive SQL guarded by it, done. Every migration is idempotent and runs at boot, so upgrading is just restarting.
- **Push rules into the database.** The house style here is that a rule you have to remember is a rule that gets broken — so `resolved_at` is stamped by a trigger, scope is enforced server-side, and protected rows are protected in SQL. Follow the pattern and your additions inherit it.
- **Change the sections.** `work`/`personal`/`shared` are fixed in the schema's CHECK constraints and the scope map in `src/server.js`. Renaming them is a migration plus a two-line map edit — worth doing if the vocabulary doesn't fit your life.

## Tests

```bash
npm test
```

Every run starts from an empty database, so the suite doubles as the blank-slate
check: schema builds from nothing, the token scope matrix holds (including that
out-of-scope ids are indistinguishable from nonexistent ones), timed reminders
fire exactly once, the funnel moves items the way it claims to, search ranks
as described and its index never drifts, and putting an entity to sleep and
waking it again loses nothing.

## Security

See [SECURITY.md](SECURITY.md) for the threat model, deployment hardening notes, and how to report a vulnerability.

## Changes

See [CHANGELOG.md](CHANGELOG.md). The short version: v6 replaced plain
matching with ranked full-text search and shortened the tool descriptions; v5
added the 30-day rule (untouched entities sleep and wake themselves) and
condense/restore; v4 bounded `get_landscape` to a core memory tier and added entity merge/dedup tooling; v3 added the tray,
the shelf, timed reminders, observation-id addressing, and a zero-config start.

## License

MIT — see [LICENSE](LICENSE).

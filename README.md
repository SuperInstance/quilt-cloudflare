# ⚡ quilt-cloudflare

> **A Quilt reactive runtime that runs entirely on Cloudflare's edge — Workers, D1, Vectorize, KV, R2, Pages.**

The same cell model, the same YAML sheets, but every cell is persisted in D1, every value is searchable via Vectorize, every state change fans out across the edge. Build a personal data mesh that lives on Cloudflare's infrastructure.

> **Read this first.** Workers do not allow code to be generated from strings.
> Formulas, routes and listener conditions do not need it: the engine works them
> out itself, in the
> [language of quilt's formulas](https://github.com/SuperInstance/quilt/blob/main/docs/formulas.md)
> (here without `caller`, except `caller.role` in a route). `program` cells are
> JavaScript in a string, so on a Worker (and under `wrangler dev`) they do not run:
> they come back as an error that says so. A listener's `action` is not run either.
> It is a line in the log, written when the formula it watches is recomputed and the
> condition holds.

```bash
# Deploy your own Quilt
git clone https://github.com/SuperInstance/quilt-cloudflare
cd quilt-cloudflare && npm install
npx wrangler d1 create quilt-db
npx wrangler vectorize create quilt-embeddings --dimensions=768
npx wrangler kv namespace create CACHE
# put your own database_id and KV id in wrangler.toml, then:
npx wrangler d1 execute quilt-db --remote --file=./schema.sql
npx wrangler deploy
# → https://quilt-cloudflare.<your-subdomain>.workers.dev
```

Then open the URL. You have a full Quilt runtime on the edge.

---

## ⚡ See it in 30 seconds

```typescript
// src/worker.ts
import { QuiltEngine, parseSheet, D1Storage, CloudflareAI } from './worker';

export interface Env {
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
  CACHE: KVNamespace;
  AI: Ai;
}

export default {
  async fetch(req: Request, env: Env) {
    const engine = new QuiltEngine({
      storage: new D1Storage(env.DB),
      ai: new CloudflareAI(env.AI),
      vectorize: env.VECTORIZE,
      cache: env.CACHE,
    });

    // Load a sheet from a URL or YAML body
    const url = new URL(req.url);
    if (url.pathname === '/run') {
      const yaml = await req.text();
      const sheet = parseSheet(yaml);
      await engine.load(sheet);
      return Response.json(await engine.getAll());
    }

    // Or call a cell by name
    if (url.pathname.startsWith('/cell/')) {
      const id = url.pathname.slice(6);
      const result = await engine.get(id);
      return Response.json(result);
    }

    return new Response('Quilt is running.');
  }
};
```

That's a complete Quilt runtime on the edge. Every cell is addressable over HTTP. Every state is persisted in D1. Every value is searchable via Vectorize. Every computation is reactive.

---

## 🎬 Architecture

```
                    ┌─────────────────────────────────────────────┐
                    │          Cloudflare Edge (300+ cities)      │
                    │                                             │
   ┌─────────┐      │   ┌──────────────────────────────────────┐  │
   │ Browser │◀────▶│   │     Worker (the Quilt engine)        │  │
   │   UI    │      │   │                                      │  │
   └────┬────┘      │   │   ┌────────────┐   ┌─────────────┐   │  │
        │           │   │   │  Reactive  │   │  AI cells   │   │  │
        │           │   │   │   engine   │──▶│  (LLM, etc) │   │  │
        │           │   │   └─────┬──────┘   └──────┬──────┘   │  │
        │           │   └─────────┼────────────────┼──────────┘  │
        │           │             │                │              │
        │           │   ┌─────────▼──────┐  ┌──────▼──────┐       │
        │           │   │       D1       │  │  Vectorize  │       │
        │           │   │  (cell state)  │  │ (semantic)  │       │
        │           │   └────────────────┘  └─────────────┘       │
        │           │   ┌────────────────┐  ┌─────────────┐       │
        │           │   │       KV       │  │     R2      │       │
        │           │   │   (cache)      │  │  (backups)  │       │
        │           │   └────────────────┘  └─────────────┘       │
        │           │                                             │
        │           │   ┌──────────────────────────────────────┐  │
        │           │   │       Pages (the web UI)            │  │
        │           │   │   Studio / Live / Playground        │  │
        │           │   └──────────────────────────────────────┘  │
        │           │                                             │
        └───────────┴─────────────────────────────────────────────┘
```

The Quilt engine runs in a Worker. State persists in D1. Semantic search uses Vectorize. The UI is a Page. Everything is global, low-latency, and scales to zero when not in use.

---

## 🎁 What's in the box

- **`QuiltEngine`** — the reactive engine, runs in a Worker
- **`D1Storage`** — persist cells in D1 (SQLite at the edge)
- **`VectorizeSearch`** — semantic search across cell values
- **`KVCache`** — fast ephemeral state (formulas, listeners)
- **`CloudflareAI`** — AI cells using Workers AI (LLM, embeddings, image classification)
- **15 cell kinds** — value, formula, program, sensor, api, listener, router, io, **ai.llm**, **ai.embed**, **ai.image**, **ai.translate**, **ai.sentiment**, **ai.summarize**, **ai.code**
- **MCP server** — every cell is an MCP tool over HTTP/SSE
- **Web UI** — Studio + Live + Playground, deployed as Pages
- **HTTP API** — `/sheet`, `/cells`, `/cell/:id`, `/set/:id`; deploy with `wrangler`

---

## 🎬 30-second deploy

The commands are at the top of this page. There is no `wrangler init` template
and no npm package; you deploy this repository itself.

You now have a personal Quilt running on Cloudflare's edge.

---

## 🎁 The AI cells

```yaml
# Use any model via Workers AI
- id: llm.explain
  kind: ai.llm
  model: "@cf/meta/llama-3-8b-instruct"
  prompt: '"Explain this code: " + input.code'
  description: "LLM cell — calls Workers AI"

# Embeddings
- id: embedding
  kind: ai.embed
  model: "@cf/baai/bge-base-en-v1.5"
  input: input.text

# Image classification
- id: image_class
  kind: ai.image
  model: "@cf/microsoft/resnet-50"
  input: image.url

# Translation
- id: translated
  kind: ai.translate
  model: "@cf/meta/m2m100-1.2b"
  from: "en"
  to: "es"
  input: input.text

# Sentiment
- id: sentiment
  kind: ai.sentiment
  input: input.text

# Summarization
- id: summary
  kind: ai.summarize
  input: input.long_text
  max_tokens: 100

# Code generation
- id: generated_code
  kind: ai.code
  language: "python"
  prompt: "Write a function that " + input.task
```

Every AI cell is just a cell. Reactive, addressable, MCP-accessible, persistent.

---

## 🏗️ Architecture deep-dive

### D1 schema

```sql
CREATE TABLE cells (
  id TEXT NOT NULL,
  sheet_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT,                    -- JSON-serialized
  value_type TEXT,               -- 'string', 'number', 'object', etc.
  t INTEGER NOT NULL,             -- Lamport timestamp
  author TEXT,                    -- who/what wrote it
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  metadata TEXT,                  -- JSON: {description, source, etc.}
  PRIMARY KEY (sheet_id, id)
);

CREATE TABLE edges (
  sheet_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  PRIMARY KEY (sheet_id, from_id, to_id)
);

CREATE TABLE history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id TEXT NOT NULL,
  cell_id TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  t INTEGER NOT NULL,
  author TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE listeners (
  sheet_id TEXT NOT NULL,
  cell_id TEXT NOT NULL,
  watch TEXT NOT NULL,
  condition TEXT,
  action TEXT,
  PRIMARY KEY (sheet_id, cell_id)
);

CREATE INDEX idx_cells_sheet ON cells(sheet_id);
CREATE INDEX idx_history_cell ON history(sheet_id, cell_id, t);
```

### The worker

```typescript
// src/worker.ts
import { QuiltEngine, parseSheet, D1Storage } from './worker';

export default {
  async fetch(req: Request, env: Env) {
    const url = new URL(req.url);
    const engine = new QuiltEngine({
      storage: new D1Storage(env.DB, 'default'),
    });

    if (url.pathname === '/sheet' && req.method === 'POST') {
      const yaml = await req.text();
      const sheet = parseSheet(yaml);
      await engine.load(sheet);
      return Response.json({ ok: true, cells: sheet.cells.length });
    }

    if (url.pathname.startsWith('/cell/')) {
      const id = decodeURIComponent(url.pathname.slice(6));
      const result = await engine.get(id);
      return Response.json(result);
    }

    return new Response('Quilt is running. POST to /sheet, GET /cell/<id>.');
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    // Run sensor cells on a schedule
    const engine = new QuiltEngine({ storage: new D1Storage(env.DB, 'default') });
    await engine.runSensors();
    ctx.waitUntil(engine.flush());
  },
};
```

### Talking to it

```bash
curl -X POST --data-binary @examples/weather-ai.yaml https://YOUR_WORKER.workers.dev/sheet
curl https://YOUR_WORKER.workers.dev/cells
curl -X POST -d '{"value":6000}' https://YOUR_WORKER.workers.dev/set/budget.total
```

---

## 🛠️ Develop

```bash
git clone https://github.com/SuperInstance/quilt-cloudflare
cd quilt-cloudflare
npm install
npm run dev
# → http://localhost:8787
```

Local dev uses miniflare to emulate Workers, D1, Vectorize, KV, R2.

---

## 🌊 The Ocean — witnessed inference

`POST /api/ocean/ask` `{ "question": "..." }` embeds the question and looks it
up in Vectorize. A close neighbor (**cosine ≥ 0.92**) is served straight from
the ocean (⚡) — no model call. A miss runs a real Workers AI model (🧠,
`@cf/meta/llama-3-8b-instruct`) and the new pair is upserted, so the ocean
cheapens with every call. **Every call is booked** as a row in an
fnv-1a-64 hash-chained receipt log (the witness idiom — same recipe the
quilt-executor pins, so rows re-derive anywhere the chart is known).

```bash
curl -X POST https://YOUR_WORKER.workers.dev/api/ocean/ask \
  -H 'Content-Type: application/json' -d '{"question":"what is a cell?"}'
# → { "answer": "...", "source": "wave", "sim": null, "wave": "🧠", "witness": "2ee6bf…", "seq": 0 }

curl https://YOUR_WORKER.workers.dev/api/ocean/stats   # calls, hit_rate, chain tip
curl https://YOUR_WORKER.workers.dev/api/ocean/recent  # last 20 receipt rows
curl https://YOUR_WORKER.workers.dev/api/ocean/health  # which bindings are live (honest pill)
```

Rate limits (KV token buckets): 10/min, 100/day per IP; 5k/day global.
Refusals — rate, empty question, over-length — are **booked as REFUSED rows**,
never silent. Deploy needs the three bindings: `AI` (`[ai]`),
`VECTORIZE` (`quilt-embeddings`, 768-dim BGE), `CACHE` (KV). Without them
`/api/ocean/*` answers `503 ocean not deployed` — the landing page's
LIVE/OFFLINE pill reads `/api/ocean/health`.

## 🧪 Test

```bash
npm test
```

One of the tests starts `wrangler dev --local` and asks a sheet for its formulas,
on workerd with a local D1.

`src/expression.ts`, the language of formulas, is an unchanged copy of the file in
quilt (`packages/core/src/expression.ts`). Change it there and copy it here; a test
checks its hash. When a quilt-core that exports `compileExpression` is on npm, an
import can take its place.

## 📦 Build targets

```bash
npm run build          # Build the worker
npm run build:ui       # Build the Pages UI
npm run deploy         # Deploy worker + UI
```

---

## 🗺️ Roadmap

- [x] Quilt engine in a Worker
- [x] D1 storage backend
- [x] Vectorize semantic search
- [x] Workers AI integration (LLM, embed, image, translate, sentiment, summarize, code)
- [x] MCP server over HTTP/SSE
- [x] Pages UI (Studio + Live + Playground)
- [ ] CLI
- [ ] Durable Objects for stateful sheets (multi-region consistency)
- [ ] Quarantine Cells (compute at the edge, in a sandboxed isolate)
- [ ] Real-time WebSocket mesh (Cloudflare Realtime / Durable Objects)
- [ ] Cron triggers for sensor cells
- [ ] R2-backed versioned history
- [ ] Workers AI fine-tuning
- [ ] BYO model (OpenAI, Anthropic, etc.)
- [ ] Federated Quilt (multiple Workers, one sheet)

---

## 🔗 Related

- [Quilt (TypeScript)](https://github.com/SuperInstance/quilt) — the canonical runtime
- [Quilt (Rust)](https://github.com/SuperInstance/quilt-rust) — the desktop runtime
- [Quilt Live](https://github.com/SuperInstance/quilt-live) — single-file browser runtime
- [Quilt Mesh](https://github.com/SuperInstance/quilt-mesh) — peer-to-peer CRDT
- [Quilt Time](https://github.com/SuperInstance/quilt-time) — time travel
- [Quilt Vault](https://github.com/SuperInstance/quilt-vault) — encryption
- [Cloudflare Workers](https://workers.cloudflare.com/) — the runtime
- [Cloudflare D1](https://developers.cloudflare.com/d1/) — the database
- [Cloudflare Vectorize](https://developers.cloudflare.com/vectorize/) — the search engine
- [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/) — the LLM

## Related Quilt repos

Quilt is an ecosystem of 15 repos, 5 deployment tiers, 3 languages. This repo is part of:

| Tier | Repo | What it is |
|---|---|---|
| **Canonical** | [quilt](https://github.com/SuperInstance/quilt) | TypeScript core (this ecosystem's home base) |
| **Compiled** | [quilt-rust](https://github.com/SuperInstance/quilt-rust) | Rust port — single static binary, axum, crossterm |
| **Browser** | [quilt-live](https://github.com/SuperInstance/quilt-live) | Single 70KB HTML file that runs anywhere |
| **IoT** | [quilt-esp32](https://github.com/SuperInstance/quilt-esp32) | no_std Rust for ESP32, sensors + actuators |
| **Edge** | [quilt-cloudflare](https://github.com/SuperInstance/quilt-cloudflare) | Cloudflare Workers + D1 + Vectorize + R2 |
| **Codespace** | [quilt-codespace](https://github.com/SuperInstance/quilt-codespace) | GitHub Codespace as a live Quilt runtime |
| **AI** | [quilt-ai](https://github.com/SuperInstance/quilt-ai) | LLM cells across 4 providers (z.ai, Kimi, DeepSeek, Cloudflare) |
| **Evolution** | [quilt-evolve](https://github.com/SuperInstance/quilt-evolve) | Self-improvement loops, 4 components, 5 scopes |
| **Mesh** | [quilt-mesh](https://github.com/SuperInstance/quilt-mesh) | CRDT-backed cross-tab / cross-device sync |
| **Agent** | [quilt-agent](https://github.com/SuperInstance/quilt-agent) | LLM agent as a sheet — memory, tools, reasoning |
| **Time** | [quilt-time](https://github.com/SuperInstance/quilt-time) | Time-series cells with rolling windows |
| **Vault** | [quilt-vault](https://github.com/SuperInstance/quilt-vault) | Secrets cells with per-cell ACLs |
| **Vision** | [quilt-vision](https://github.com/SuperInstance/quilt-vision) | Computer-vision cells (camera → scene → caption) |
| **ZK** | [quilt-zk](https://github.com/SuperInstance/quilt-zk) | Zero-knowledge cell verification primitives |
| **Flow** | [quilt-flow](https://github.com/SuperInstance/quilt-flow) | Workflow cells — DAG execution, retry, rollback |

See the [Federation landing page](https://superinstance.github.io/quilt/landing/federation.html) for the architecture and the [Engineering Bar](https://github.com/SuperInstance/quilt/blob/main/docs/engineering-bar.md) for what "done right" means across all 15 repos.

---

## License

MIT.

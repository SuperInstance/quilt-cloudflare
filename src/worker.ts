// =============================================================================
//  quilt-cloudflare — the Quilt engine for Cloudflare Workers
// =============================================================================
//  This module is the core of the Cloudflare-native Quilt. It exports:
//
//   - QuiltEngine   — the reactive cell engine
//   - parseSheet    — parse a YAML sheet
//   - D1Storage     — persist cells in D1
//   - KVCache       — fast ephemeral state in KV
//   - VectorizeSearch — semantic search via Vectorize
//   - CloudflareAI  — AI cells via Workers AI
//   - MCPHandler    — MCP over HTTP/SSE
//
//  All of this runs in a Worker. The state persists in D1. The semantic
//  search is in Vectorize. The cache is in KV. The LLM is Workers AI.
//
//  This file is part of the quilt-cloudflare package. The whole package
//  is designed to be deployed to Cloudflare's edge with `wrangler deploy`.
// =============================================================================

import { handleLiveKeys } from './livekeys.ts';
// The language of formulas, an unchanged copy of quilt's packages/core/src/expression.ts
import { compileExpression, FORMULA_HELPERS, referencedIds, rewriteIds, UnsupportedFormulaError } from './expression.ts';

// ============================================================================
//  Cell kinds
// ============================================================================

export const CellKind = {
  // Core kinds
  Value: 'value',
  Formula: 'formula',
  Program: 'program',
  Sensor: 'sensor',
  Api: 'api',
  Listener: 'listener',
  Router: 'router',
  Io: 'io',
  // AI kinds (Cloudflare-specific)
  AiLlm: 'ai.llm',
  AiEmbed: 'ai.embed',
  AiImage: 'ai.image',
  AiTranslate: 'ai.translate',
  AiSentiment: 'ai.sentiment',
  AiSummarize: 'ai.summarize',
  AiCode: 'ai.code',
} as const;

export type CellKindType = typeof CellKind[keyof typeof CellKind];

export interface Cell {
  id: string;
  kind: CellKindType;
  value?: any;
  config: {
    expr?: string;
    code?: string;
    source?: string;
    endpoint?: string;
    method?: string;
    watch?: string;
    condition?: string;
    action?: string;
    port?: string;
    direction?: 'in' | 'out';
    routes?: Array<{ when: string; expr: string }>;
    model?: string;
    prompt?: string;
    input?: string;
    from?: string;
    to?: string;
    language?: string;
    max_tokens?: number;
    poll_ms?: number;
    default?: any;
    description?: string;
  };
}

export interface Sheet {
  id: string;
  title?: string;
  version?: string;
  cells: Cell[];
  edges?: [string, string][];
}

export interface CellResult<T = any> {
  data: T;
  status: 'ready' | 'pending' | 'error';
  error?: { message: string; stack?: string };
  computedAt: number;
  t: number;
  author: string;
}

export interface CellEvent {
  cellId: string;
  oldValue: any;
  newValue: any;
  t: number;
  author: string;
  timestamp: number;
}

// ============================================================================
//  Storage interface
// ============================================================================

export interface CellStorage {
  load(sheetId: string): Promise<{ cells: Cell[]; edges: [string, string][] }>;
  save(sheetId: string, cells: Cell[]): Promise<void>;
  getValue(sheetId: string, cellId: string): Promise<{ value: any; t: number } | null>;
  setValue(sheetId: string, cellId: string, value: any, t: number, author: string): Promise<void>;
  appendHistory(sheetId: string, cellId: string, oldValue: any, newValue: any, t: number, author: string): Promise<void>;
  getHistory(sheetId: string, cellId: string, limit?: number): Promise<CellEvent[]>;
  listCells(sheetId: string): Promise<string[]>;
  listSheets(): Promise<string[]>;
}

// ============================================================================
//  D1 storage backend
// ============================================================================

export class D1Storage implements CellStorage {
  constructor(private db: D1Database, private author = 'cloudflare') {}

  async load(sheetId: string): Promise<{ cells: Cell[]; edges: [string, string][] }> {
    const cellsRes = await this.db
      .prepare('SELECT id, kind, value, value_type, t, metadata FROM cells WHERE sheet_id = ?')
      .bind(sheetId)
      .all();
    const cells: Cell[] = (cellsRes.results || []).map((row: any) => {
      // NULL means the cell has no value of its own (a formula, say)
      let value: any = row.value ?? undefined;
      try { if (value !== undefined) value = JSON.parse(value); } catch {}
      let metadata: any = {};
      try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch {}
      return {
        id: row.id,
        kind: row.kind as CellKindType,
        value,
        config: metadata.config || {},
      };
    });
    const edgesRes = await this.db
      .prepare('SELECT from_id, to_id FROM edges WHERE sheet_id = ?')
      .bind(sheetId)
      .all();
    const edges: [string, string][] = (edgesRes.results || []).map((row: any) => [row.from_id, row.to_id]);
    return { cells, edges };
  }

  async save(sheetId: string, cells: Cell[]): Promise<void> {
    const now = Date.now();
    for (const cell of cells) {
      await this.db
        .prepare(`INSERT OR REPLACE INTO cells (sheet_id, id, kind, value, value_type, t, author, created_at, updated_at, metadata)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          sheetId,
          cell.id,
          cell.kind,
          // D1 refuses undefined
          cell.value === undefined ? null : JSON.stringify(cell.value),
          typeof cell.value,
          cell.config.t || 0,
          cell.config.author || this.author,
          now,
          now,
          JSON.stringify({ config: cell.config })
        )
        .run();
    }
    // Replace edges
    await this.db.prepare('DELETE FROM edges WHERE sheet_id = ?').bind(sheetId).run();
    const ids = cells.map(c => c.id);
    for (const [from, to] of cells.flatMap(c => findDeps(c, ids).map(d => [d, c.id] as [string, string]))) {
      await this.db
        .prepare('INSERT OR REPLACE INTO edges (sheet_id, from_id, to_id) VALUES (?, ?, ?)')
        .bind(sheetId, from, to)
        .run();
    }
  }

  async getValue(sheetId: string, cellId: string): Promise<{ value: any; t: number } | null> {
    const res = await this.db
      .prepare('SELECT value, t FROM cells WHERE sheet_id = ? AND id = ?')
      .bind(sheetId, cellId)
      .first();
    if (!res) return null;
    try { return { value: JSON.parse((res as any).value), t: (res as any).t }; }
    catch { return { value: (res as any).value, t: (res as any).t }; }
  }

  async setValue(sheetId: string, cellId: string, value: any, t: number, author: string): Promise<void> {
    const now = Date.now();
    const existing = await this.getValue(sheetId, cellId);
    await this.db
      .prepare(`UPDATE cells SET value = ?, value_type = ?, t = ?, author = ?, updated_at = ? WHERE sheet_id = ? AND id = ?`)
      .bind(JSON.stringify(value), typeof value, t, author, now, sheetId, cellId)
      .run();
    if (existing) {
      await this.appendHistory(sheetId, cellId, existing.value, value, t, author);
    }
  }

  async appendHistory(sheetId: string, cellId: string, oldValue: any, newValue: any, t: number, author: string): Promise<void> {
    await this.db
      .prepare(`INSERT INTO history (sheet_id, cell_id, old_value, new_value, t, author, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(sheetId, cellId, JSON.stringify(oldValue), JSON.stringify(newValue), t, author, Date.now())
      .run();
  }

  async getHistory(sheetId: string, cellId: string, limit = 100): Promise<CellEvent[]> {
    const res = await this.db
      .prepare('SELECT old_value, new_value, t, author, created_at FROM history WHERE sheet_id = ? AND cell_id = ? ORDER BY t DESC LIMIT ?')
      .bind(sheetId, cellId, limit)
      .all();
    return (res.results || []).map((row: any) => {
      let oldValue: any, newValue: any;
      try { oldValue = JSON.parse(row.old_value); } catch { oldValue = row.old_value; }
      try { newValue = JSON.parse(row.new_value); } catch { newValue = row.new_value; }
      return {
        cellId,
        oldValue,
        newValue,
        t: row.t,
        author: row.author,
        timestamp: row.created_at,
      };
    });
  }

  async listCells(sheetId: string): Promise<string[]> {
    const res = await this.db
      .prepare('SELECT id FROM cells WHERE sheet_id = ? ORDER BY id')
      .bind(sheetId)
      .all();
    return (res.results || []).map((row: any) => row.id);
  }

  async listSheets(): Promise<string[]> {
    const res = await this.db
      .prepare('SELECT DISTINCT sheet_id FROM cells ORDER BY sheet_id')
      .all();
    return (res.results || []).map((row: any) => row.sheet_id);
  }
}

// ============================================================================
//  KV cache (ephemeral state)
// ============================================================================

export class KVCache {
  constructor(private kv: KVNamespace) {}

  async get<T = any>(key: string): Promise<T | null> {
    const v = await this.kv.get(key, 'json');
    return v as T;
  }

  async set(key: string, value: any, ttl = 60): Promise<void> {
    await this.kv.put(key, JSON.stringify(value), { expirationTtl: ttl });
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(key);
  }
}

// ============================================================================
//  Vectorize semantic search
// ============================================================================

export class VectorizeSearch {
  constructor(private index: VectorizeIndex) {}

  async index(sheetId: string, cellId: string, value: any, vector: number[]): Promise<void> {
    const id = `${sheetId}::${cellId}`;
    await this.index.upsert([{
      id,
      values: vector,
      metadata: { sheetId, cellId, value: JSON.stringify(value).slice(0, 1000) },
    }]);
  }

  async search(sheetId: string, query: number[], topK = 5): Promise<Array<{ cellId: string; score: number; value: any }>> {
    const results = await this.index.query(query, { topK, filter: { sheetId } });
    return (results.matches || []).map((m: any) => ({
      cellId: m.metadata?.cellId,
      score: m.score,
      value: m.metadata?.value,
    }));
  }
}

// ============================================================================
//  Cloudflare AI (Workers AI)
// ============================================================================

export class CloudflareAI {
  constructor(private ai: Ai) {}

  async run(model: string, inputs: any): Promise<any> {
    return await this.ai.run(model as any, inputs);
  }

  async llm(model: string, prompt: string, maxTokens = 500): Promise<string> {
    const res: any = await this.ai.run(model as any, {
      messages: [{ role: 'user', content: prompt }],
      max_tokens: maxTokens,
    });
    return res.response || res.output || JSON.stringify(res);
  }

  async embed(model: string, text: string): Promise<number[]> {
    const res: any = await this.ai.run(model as any, { text });
    return res.data?.[0] || res.embedding || res.vector || [];
  }

  async classify(model: string, image: string | ArrayBuffer): Promise<any> {
    const res: any = await this.ai.run(model as any, { image });
    return res;
  }

  async translate(model: string, text: string, from: string, to: string): Promise<string> {
    const res: any = await this.ai.run(model as any, { text, source_lang: from, target_lang: to });
    return res.translated_text || res.response || JSON.stringify(res);
  }

  async summarize(model: string, text: string, maxTokens = 200): Promise<string> {
    const res: any = await this.ai.run(model as any, { input_text: text, max_length: maxTokens });
    return res.summary || res.response || JSON.stringify(res);
  }

  async sentiment(model: string, text: string): Promise<number> {
    const res: any = await this.ai.run(model as any, { text });
    return res.score || res.sentiment || 0;
  }
}

// ============================================================================
//  YAML sheet parser (subset)
// ============================================================================

function scalar(text: string): any {
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  return text !== '' && !isNaN(Number(text)) ? Number(text) : unquote(text);
}

/** The text in a pair of quotes. A quote on one side only is part of the text: `name + '!'`. */
function unquote(text: string): string {
  const [, quote, inside] = text.match(/^(["'])(.*)\1$/) || [];
  if (quote === undefined) return text;
  return quote === '"' ? inside.replace(/\\(["\\])/g, '$1') : inside.replace(/''/g, "'");
}

export function parseSheet(yaml: string): Sheet {
  const lines = yaml.split('\n');
  const cells: Cell[] = [];
  const edges: [string, string][] = [];
  let current: Cell | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) { i++; continue; }

    const idMatch = line.match(/^\s*-\s*id:\s*(.+?)\s*$/);
    if (idMatch) {
      if (current) cells.push(current);
      current = { id: unquote(idMatch[1]), kind: 'value', config: {} };
      i++;
      continue;
    }

    if (current) {
      const km = line.match(/^\s+kind:\s*(.+?)\s*$/);
      if (km) {
        current.kind = km[1].trim() as CellKindType;
        i++;
        continue;
      }

      const em = line.match(/^\s+expr:\s*(.+?)\s*$/);
      if (em) { current.config.expr = unquote(em[1]); i++; continue; }

      const cm = line.match(/^\s+code:\s*[|>]-?\s*$/);
      if (cm) {
        const indent = line.match(/^(\s+)/)![1].length;
        let ml = '';
        i++;
        while (i < lines.length) {
          const l = lines[i];
          const m = l.match(/^(\s+)(.*)$/);
          if (!m || m[1].length <= indent || !m[2].trim()) {
            if (m && !m[2].trim()) { i++; continue; }
            break;
          }
          ml += m[2] + '\n';
          i++;
        }
        current.config.code = ml.trim();
        continue;
      }

      const dm = line.match(/^\s+default:\s*(.+?)\s*$/);
      if (dm) { current.config.default = scalar(dm[1]); i++; continue; }

      const vm = line.match(/^\s+value:\s*(.+?)\s*$/);
      if (vm) {
        const v = scalar(vm[1]);
        current.value = v;
        current.config.value = v;
        i++;
        continue;
      }

      const rm = line.match(/^\s+routes:\s*$/);
      if (rm) {
        const indent = line.match(/^(\s+)/)![1].length;
        const routes: Array<{ when: string; expr: string }> = [];
        i++;
        while (i < lines.length) {
          const l = lines[i];
          if (!l.trim()) { i++; continue; }
          const lm = l.match(/^(\s*)-\s*when:\s*(.+?)\s*$/);
          if (!lm || lm[1].length <= indent) break;
          const when = unquote(lm[2]);
          i++;
          let expr = '';
          if (i < lines.length) {
            const em2 = lines[i].match(/^\s+expr:\s*(.+?)\s*$/);
            if (em2) { expr = unquote(em2[1]); i++; }
          }
          routes.push({ when, expr });
        }
        current.config.routes = routes;
        continue;
      }

      const pm = line.match(/^\s+prompt:\s*(.+?)\s*$/);
      if (pm) { current.config.prompt = unquote(pm[1]); i++; continue; }

      const modm = line.match(/^\s+model:\s*(.+?)\s*$/);
      if (modm) { current.config.model = unquote(modm[1]); i++; continue; }

      const wm = line.match(/^\s+watch:\s*(.+?)\s*$/);
      if (wm) { current.config.watch = unquote(wm[1]); i++; continue; }

      const cdm = line.match(/^\s+condition:\s*(.+?)\s*$/);
      if (cdm) { current.config.condition = unquote(cdm[1]); i++; continue; }

      const am = line.match(/^\s+action:\s*(.+?)\s*$/);
      if (am) { current.config.action = unquote(am[1]); i++; continue; }

      const dsc = line.match(/^\s+description:\s*(.+?)\s*$/);
      if (dsc) { current.config.description = unquote(dsc[1]); i++; continue; }
    }
    i++;
  }
  if (current) cells.push(current);

  // Compute edges from formula deps
  const ids = cells.map(c => c.id);
  for (const cell of cells) {
    for (const dep of findDeps(cell, ids)) edges.push([dep, cell.id]);
    if (cell.config.watch && cell.config.watch !== cell.id) {
      edges.push([cell.config.watch, cell.id]);
    }
    if (cell.config.input && cells.some(c => c.id === cell.config.input)) {
      edges.push([cell.config.input, cell.id]);
    }
  }

  return { id: 'default', cells, edges };
}

/** The other cells that a formula or the routes of a router read. */
function findDeps(cell: Cell, ids: Iterable<string>): string[] {
  const { expr, routes } = cell.config;
  const deps = new Set<string>();
  for (const text of [expr, ...(routes || []).flatMap(route => [route.when, route.expr])]) {
    if (text) for (const id of referencedIds(text, ids)) deps.add(id);
  }
  deps.delete(cell.id);
  return [...deps];
}

/** Formulas that read each other in a circle. */
class CircularReference extends Error {}

// ============================================================================
//  The Quilt engine
// ============================================================================

export interface EngineOptions {
  storage: CellStorage;
  ai?: CloudflareAI;
  cache?: KVCache;
  vectorize?: VectorizeSearch;
  sheetId?: string;
  author?: string;
}

export class QuiltEngine {
  private cells = new Map<string, Cell>();
  private values = new Map<string, { value: any; t: number; author: string; error?: string }>();
  private listeners: Array<{ cell: Cell; watch: string; condition?: string; action?: string }> = [];
  private edges: [string, string][] = [];
  private eventLog: CellEvent[] = [];
  private lamport = 0;
  private sheetId: string;
  private author: string;

  constructor(private opts: EngineOptions) {
    this.sheetId = opts.sheetId || 'default';
    this.author = opts.author || 'cloudflare';
  }

  async load(sheet: Sheet): Promise<void> {
    for (const cell of sheet.cells) {
      this.cells.set(cell.id, cell);
      if (cell.value !== undefined) {
        this.values.set(cell.id, { value: cell.value, t: 0, author: this.author });
      }
    }
    this.edges = sheet.edges || [];
    for (const cell of sheet.cells) {
      if (cell.kind === CellKind.Listener && cell.config.watch) {
        this.listeners.push({ cell, watch: cell.config.watch, condition: cell.config.condition, action: cell.config.action });
      }
    }
    await this.opts.storage.save(this.sheetId, sheet.cells);
  }

  async loadFromStorage(): Promise<void> {
    const { cells, edges } = await this.opts.storage.load(this.sheetId);
    for (const cell of cells) {
      this.cells.set(cell.id, cell);
      if (cell.value !== undefined) {
        this.values.set(cell.id, { value: cell.value, t: 0, author: this.author });
      }
    }
    this.edges = edges;
    for (const cell of cells) {
      if (cell.kind === CellKind.Listener && cell.config.watch) {
        this.listeners.push({ cell, watch: cell.config.watch, condition: cell.config.condition, action: cell.config.action });
      }
    }
  }

  tick(): number { return ++this.lamport; }

  async set(id: string, value: any, author = this.author): Promise<void> {
    const cell = this.cells.get(id);
    if (!cell) throw new Error(`cell not found: ${id}`);
    const t = this.tick();
    const oldValue = this.values.get(id)?.value;
    this.values.set(id, { value, t, author });
    const event: CellEvent = { cellId: id, oldValue, newValue: value, t, author, timestamp: Date.now() };
    this.eventLog.push(event);
    if (this.opts.storage) {
      await this.opts.storage.setValue(this.sheetId, id, value, t, author);
    }
    // Cascade
    await this.cascade(id);
  }

  async get(id: string): Promise<CellResult> {
    // Compute if not yet computed
    if (!this.values.has(id)) {
      await this.compute(id);
    }
    const entry = this.values.get(id);
    if (!entry) return { data: null, status: 'error', error: { message: 'not found' }, computedAt: Date.now(), t: 0, author: this.author };
    if (entry.error !== undefined) {
      return { data: null, status: 'error', error: { message: entry.error }, computedAt: Date.now(), t: entry.t, author: entry.author };
    }
    return { data: entry.value, status: 'ready', computedAt: Date.now(), t: entry.t, author: entry.author };
  }

  async getAll(): Promise<Record<string, CellResult>> {
    const out: Record<string, CellResult> = {};
    for (const id of this.cells.keys()) {
      out[id] = await this.get(id);
    }
    return out;
  }

  /** Recompute everything downstream of a cell, each cell once and after the cells it reads. */
  async cascade(rootId: string): Promise<void> {
    const seen = new Set<string>();
    const order: string[] = [];
    const visit = (id: string): void => {
      if (seen.has(id)) return;
      seen.add(id);
      for (const [from, to] of this.edges) if (from === id) visit(to);
      order.unshift(id);
    };
    visit(rootId);
    for (const id of order) if (id !== rootId) await this.compute(id);
  }

  /** @param path - the formulas that are waiting for this cell */
  async compute(id: string, path: string[] = []): Promise<any> {
    const cell = this.cells.get(id);
    if (!cell) return null;

    try {
      let value: any;
      switch (cell.kind) {
        case CellKind.Value:
          value = cell.value !== undefined ? cell.value : this.values.get(id)?.value;
          break;
        case CellKind.Formula:
          await this.computeDeps(cell, path);
          value = this.evalFormula(cell);
          break;
        case CellKind.Program:
          value = await this.evalProgram(cell);
          break;
        case CellKind.AiLlm:
          value = await this.evalAiLlm(cell);
          break;
        case CellKind.AiEmbed:
          value = await this.evalAiEmbed(cell);
          break;
        case CellKind.AiImage:
          value = await this.evalAiImage(cell);
          break;
        case CellKind.AiTranslate:
          value = await this.evalAiTranslate(cell);
          break;
        case CellKind.AiSentiment:
          value = await this.evalAiSentiment(cell);
          break;
        case CellKind.AiSummarize:
          value = await this.evalAiSummarize(cell);
          break;
        case CellKind.AiCode:
          value = await this.evalAiCode(cell);
          break;
        case CellKind.Router:
          await this.computeDeps(cell, path);
          value = this.evalRouter(cell);
          break;
        default:
          value = cell.value ?? cell.config.default ?? null;
      }
      const t = this.tick();
      this.values.set(id, { value, t, author: this.author });
      // Fire listeners
      for (const listener of this.listeners) {
        if (listener.watch === id) {
          this.fireListener(listener);
        }
      }
      return value;
    } catch (e: any) {
      const message = e instanceof Error ? e.message : String(e);
      this.values.set(id, { value: undefined, t: 0, author: this.author, error: message });
      // Every formula in the circle, and every formula that reads it, has no value.
      if (e instanceof CircularReference && path.length > 0) throw e;
      return { data: null, status: 'error', error: { message }, computedAt: Date.now(), t: 0, author: this.author };
    }
  }

  /** A formula reads the values that the cells have, so they must have one. */
  private async computeDeps(cell: Cell, path: string[]): Promise<void> {
    const here = [...path, cell.id];
    for (const dep of findDeps(cell, this.cells.keys())) {
      if (here.includes(dep)) {
        throw new CircularReference(`circular reference: ${[...here.slice(here.indexOf(dep)), dep].join(' -> ')}`);
      }
      const known = this.values.get(dep);
      if (!known || known.error !== undefined) await this.compute(dep, here);
    }
  }

  /** Work out one expression over the values of the cells. */
  private evaluate(expr: string, names: Record<string, unknown> = {}): any {
    const cells: Record<string, unknown> = {};
    for (const [id, entry] of this.values) cells[id] = entry.value;
    const text = expr.startsWith('=') ? expr.slice(1) : expr;
    return compileExpression(rewriteIds(text, this.cells.keys()))({ ...FORMULA_HELPERS, ...names, cells });
  }

  private evalFormula(cell: Cell): any {
    return cell.config.expr ? this.evaluate(cell.config.expr) : null;
  }

  private async evalProgram(cell: Cell): Promise<any> {
    if (!cell.config.code) return null;
    const runtime = {
      get: (id: string) => this.values.get(id)?.value,
      set: async (id: string, v: any) => { await this.set(id, v); },
      call: async (id: string, _args?: any) => this.values.get(id)?.value,
      cells: new Proxy({}, { get: (_, k: string) => this.values.get(k as string)?.value }),
      log: (...args: any[]) => console.log(...args),
      fetch: (url: string, opts?: any) => fetch(url, opts),
    };
    const fn = new Function('runtime', `return (async () => { ${cell.config.code} })();`);
    return await fn(runtime);
  }

  private async evalAiLlm(cell: Cell): Promise<any> {
    if (!this.opts.ai) throw new Error('AI not configured');
    const prompt = this.resolveTemplate(cell.config.prompt || '');
    const model = cell.config.model || '@cf/meta/llama-3.1-8b-instruct-fp8';
    return await this.opts.ai.llm(model, prompt, cell.config.max_tokens);
  }

  private async evalAiEmbed(cell: Cell): Promise<any> {
    if (!this.opts.ai) throw new Error('AI not configured');
    const input = this.resolveInput(cell.config.input || '');
    const model = cell.config.model || '@cf/baai/bge-base-en-v1.5';
    return await this.opts.ai.embed(model, input);
  }

  private async evalAiImage(cell: Cell): Promise<any> {
    if (!this.opts.ai) throw new Error('AI not configured');
    const input = this.resolveInput(cell.config.input || '');
    const model = cell.config.model || '@cf/microsoft/resnet-50';
    return await this.opts.ai.classify(model, input);
  }

  private async evalAiTranslate(cell: Cell): Promise<any> {
    if (!this.opts.ai) throw new Error('AI not configured');
    const input = this.resolveInput(cell.config.input || '');
    const model = cell.config.model || '@cf/meta/m2m100-1.2b';
    return await this.opts.ai.translate(model, input, cell.config.from || 'en', cell.config.to || 'es');
  }

  private async evalAiSentiment(cell: Cell): Promise<any> {
    if (!this.opts.ai) throw new Error('AI not configured');
    const input = this.resolveInput(cell.config.input || '');
    return await this.opts.ai.sentiment('@cf/huggingface/distilbert-sst-2-int8', input);
  }

  private async evalAiSummarize(cell: Cell): Promise<any> {
    if (!this.opts.ai) throw new Error('AI not configured');
    const input = this.resolveInput(cell.config.input || '');
    return await this.opts.ai.summarize('@cf/summarization/distilbart-cnn-12-6', input, cell.config.max_tokens || 200);
  }

  private async evalAiCode(cell: Cell): Promise<any> {
    if (!this.opts.ai) throw new Error('AI not configured');
    const prompt = this.resolveTemplate(cell.config.prompt || '');
    const lang = cell.config.language || 'python';
    const fullPrompt = `Generate ${lang} code for: ${prompt}. Return only the code, no explanation.`;
    return await this.opts.ai.llm('@cf/meta/llama-3.1-8b-instruct-fp8', fullPrompt, cell.config.max_tokens || 500);
  }

  private evalRouter(cell: Cell): any {
    if (!cell.config.routes) return null;
    const caller = { role: 'caller' };
    for (const route of cell.config.routes) {
      try {
        if (this.evaluate(route.when, { caller })) return this.evaluate(route.expr, { caller });
      } catch (e) {
        // Nobody knows if this route matches, so the next one may be wrong.
        if (e instanceof UnsupportedFormulaError) throw e;
      }
    }
    return null;
  }

  private resolveTemplate(template: string): string {
    return template.replace(/([a-zA-Z_][a-zA-Z0-9_.]*)/g, (m) => {
      const v = this.values.get(m);
      if (v !== undefined) return JSON.stringify(v.value);
      return m;
    });
  }

  private resolveInput(input: string): string {
    return this.resolveTemplate(input);
  }

  private fireListener(listener: { cell: Cell; condition?: string; action?: string }): void {
    const { cell, condition, action } = listener;
    try {
      if ((!condition || this.evaluate(condition)) && action) console.log(`[listener:${cell.id}] ${action}`);
    } catch (e: any) {
      console.warn(`[listener:${cell.id}] did not fire: ${e.message}`);
    }
  }

  listCells(): string[] { return [...this.cells.keys()]; }
  listEdges(): [string, string][] { return this.edges; }
  getEventLog(): CellEvent[] { return this.eventLog; }
}

// ============================================================================
//  Worker entry point
// ============================================================================

import {
  oceanAsk, oceanStats, oceanRecent, checkRate, tideStats, drainBottles,
  OCEAN_MODEL, type OceanAI, type OceanVector,
} from './ocean.ts';

export interface Env {
  DB: D1Database;
  VECTORIZE?: VectorizeIndex;
  CACHE?: KVNamespace;
  R2?: R2Bucket;
  AI?: Ai;
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const storage = new D1Storage(env.DB);
    const ai = env.AI ? new CloudflareAI(env.AI) : undefined;
    const cache = env.CACHE ? new KVCache(env.CACHE) : undefined;
    const vectorize = env.VECTORIZE ? new VectorizeSearch(env.VECTORIZE) : undefined;
    const engine = new QuiltEngine({ storage, ai, cache, vectorize });

    // CORS
    if (req.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders() });
    }

    try {
      if (url.pathname === '/' || url.pathname === '') {
        return new Response(HTML_INDEX, { headers: { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() } });
      }

      if (url.pathname === '/sheet' && req.method === 'POST') {
        const yaml = await req.text();
        const sheet = parseSheet(yaml);
        sheet.id = url.searchParams.get('id') || 'default';
        await engine.load(sheet);
        return Response.json({ ok: true, sheetId: sheet.id, cells: sheet.cells.length, edges: sheet.edges?.length || 0 }, { headers: corsHeaders() });
      }

      if (url.pathname === '/sheets' && req.method === 'GET') {
        const sheets = await storage.listSheets();
        return Response.json({ sheets }, { headers: corsHeaders() });
      }

      if (url.pathname.startsWith('/cell/')) {
        const id = decodeURIComponent(url.pathname.slice(6));
        await engine.loadFromStorage();
        const result = await engine.get(id);
        return Response.json(result, { headers: corsHeaders() });
      }

      if (url.pathname === '/cells' && req.method === 'GET') {
        await engine.loadFromStorage();
        const all = await engine.getAll();
        return Response.json(all, { headers: corsHeaders() });
      }

      if (url.pathname.startsWith('/set/') && req.method === 'POST') {
        const id = decodeURIComponent(url.pathname.slice(5));
        const body = await req.json() as { value: any };
        await engine.loadFromStorage();
        await engine.set(id, body.value);
        return Response.json({ ok: true }, { headers: corsHeaders() });
      }

      if (url.pathname === '/mcp' && req.method === 'POST') {
        return handleMCP(req, env, ctx);
      }

      if (url.pathname.startsWith('/api/ocean/')) {
        return handleOcean(req, env, url, ctx);
      }

      if (url.pathname === '/mcp/sse') {
        return handleMCPStream(req, env, ctx);
      }

      // Live-key proxies (typesafe SystemOne + Moth quantum) — returns null
      // for paths that aren't theirs, so fall through is preserved.
      const lk = await handleLiveKeys(req, env);
      if (lk) return lk;

      return new Response('Not found: ' + url.pathname, { status: 404, headers: corsHeaders() });
    } catch (e: any) {
      return Response.json({ error: e.message, stack: e.stack }, { status: 500, headers: corsHeaders() });
    }
  },

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext): Promise<void> {
    // Run sensor cells on a schedule (cron trigger)
    const storage = new D1Storage(env.DB);
    const engine = new QuiltEngine({ storage });
    await engine.loadFromStorage();
    // For each sensor cell, refresh
    // (simplified — in production, you'd call the appropriate adapter)
  },
};

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

// --- The Ocean: witnessed inference surface ---------------------------------

function oceanAI(ai: Ai): OceanAI {
  return {
    async embed(text: string) {
      const res = await ai.run('@cf/baai/bge-base-en-v1.5', { text: [text] });
      return (res as any).data[0] as number[];
    },
    async complete(prompt: string) {
      const res = await ai.run(OCEAN_MODEL, {
        messages: [
          { role: 'system', content: 'You are the Ocean, a concise helpful assistant aboard the Quilt. Answer in at most three sentences.' },
          { role: 'user', content: prompt },
        ],
      });
      return (res as any).response as string;
    },
  };
}

function oceanVector(index: VectorizeIndex): OceanVector {
  return {
    async query(vec: number[], topK: number) {
      const res = await index.query(vec, { topK, returnMetadata: 'all' });
      // Vectorize id is fnv1a64(answer) (64-byte id cap); the answer text
      // rides home in the vector's metadata.
      return res.matches.map((m: any) => ({ id: m.id, score: m.score, metadata: m.metadata }));
    },
    async insert(id: string, vec: number[], metadata: Record<string, unknown>) {
      await index.insert([{ id, values: vec, metadata }]);
    },
  };
}

function oceanKV(kv: KVNamespace) {
  return {
    get: (key: string) => kv.get(key),
    put: (key: string, value: string) => kv.put(key, value),
  };
}

async function handleOcean(req: Request, env: Env, url: URL, ctx?: ExecutionContext): Promise<Response> {
  const kv = env.CACHE ? oceanKV(env.CACHE) : undefined;

  // Health: what bindings does this ocean actually have? Honest, not hopeful.
  if (url.pathname === '/api/ocean/health' && req.method === 'GET') {
    return Response.json({
      ok: true,
      live: Boolean(env.AI && env.VECTORIZE && env.CACHE),
      bindings: { ai: Boolean(env.AI), vectorize: Boolean(env.VECTORIZE), kv: Boolean(env.CACHE) },
      model: OCEAN_MODEL,
    }, { headers: corsHeaders() });
  }

  if (!env.AI || !env.VECTORIZE || !env.CACHE) {
    return Response.json({ error: 'ocean not deployed: needs AI + VECTORIZE + CACHE bindings' }, { status: 503, headers: corsHeaders() });
  }

  if (url.pathname === '/api/ocean/stats' && req.method === 'GET') {
    const s = await oceanStats(kv!);
    const log = JSON.parse(await kv!.get('ocean_calls') ?? '[]') as Array<{ ms: number; source: string }>;
    const tide = await tideStats(kv!);
    return Response.json({
      // landing-page contract (landing/ocean.html in SuperInstance/quilt)
      calls_total: s.calls,
      ocean_size: s.waves,             // entries taught to the ocean
      hit_rate: s.hit_rate,
      tokens_saved_estimate: s.ocean_hits * 800, // ⚡ rows never ran the model
      cost_curve: log.slice(-30).map(r => r.ms),
      // the tide, best-effort: never 500s (tideStats swallows its own errors)
      hourly_cap_usd: tide.hourly_cap_usd,
      budget_window_usd: tide.budget_window_usd,
      budget_remaining_usd: tide.budget_remaining_usd,
      window_reset_in_seconds: tide.window_reset_in_seconds,
      window_minutes: tide.window_minutes,
      // witness-native fields
      refusals: s.refusals,
      tip: s.tip,
      // the ledger (rough µ$ estimate): net < 0 means the ocean is profitable
      saved_micro_usd: s.saved_micro_usd,
      spent_micro_usd: s.spent_micro_usd,
      net_micro_usd: s.net_micro_usd,
      bottles_waiting: s.bottles_waiting,
      bottles_drained: s.bottles_drained,
    }, { headers: corsHeaders() });
  }

  if (url.pathname === '/api/ocean/recent' && req.method === 'GET') {
    const n = Math.min(Number(url.searchParams.get('n') ?? '20') || 20, 100);
    return Response.json(await oceanRecent(kv!, n), { headers: corsHeaders() });
  }

  if (url.pathname === '/api/ocean/bottles' && req.method === 'GET') {
    const s = await oceanStats(kv!);
    return Response.json({
      waiting: s.bottles_waiting,
      drained_total: s.bottles_drained,
    }, { headers: corsHeaders() });
  }

  // /near — look INTO the ocean's memory without asking it: embed q, query
  // the index raw, and return what the fabric actually holds. Ops surface
  // for the witness: what would a hit even look like right now?
  if (url.pathname === '/api/ocean/near' && req.method === 'GET') {
    const q = url.searchParams.get('q') ?? '';
    const k = Math.min(Number(url.searchParams.get('k') ?? '3') || 3, 20);
    if (!q.trim()) return Response.json({ error: 'need ?q=' }, { status: 400, headers: corsHeaders() });
    const vec = await oceanAI(env.AI).embed(q);
    const index = env.VECTORIZE!;
    const described = await (index as any).describe().catch((e: Error) => ({ error: String(e) }));
    const res = await index.query(vec, { topK: k, returnMetadata: 'all' }).catch((e: Error) => ({ error: String(e), matches: [] }));
    return Response.json({
      q,
      dims: vec.length,
      index_describe: described,
      raw_matches: (res as any).matches ?? [],
      error: (res as any).error,
    }, { headers: corsHeaders() });
  }

  if (url.pathname === '/api/ocean/ask' && req.method === 'POST') {
    const body = await req.json().catch(() => ({})) as { question?: string; prompt?: string };
    const question = body.question ?? body.prompt ?? '';
    const ip = req.headers.get('cf-connecting-ip') ?? 'unknown';
    const rate = await checkRate(kv!, ip);
    const result = await oceanAsk(
      { ai: oceanAI(env.AI), vector: oceanVector(env.VECTORIZE), kv: kv! },
      question,
      rate,
    );
    if ('refused' in result) {
      // Tide-out is its own contract: the landing page keys on error==='tide_out'
      // to show the "ocean still answers from memory" line.
      if (result.tide) {
        return Response.json({
          error: 'tide_out',
          retry_after_seconds: result.tide.retry_after_seconds,
          budget_window_usd: result.tide.budget_window_usd,
          hourly_cap_usd: result.tide.hourly_cap_usd,
          // the question was bottled — it answers into the ocean when the tide returns
          ...(result.bottled ? { bottled: result.bottled } : {}),
        }, { status: 429, headers: corsHeaders() });
      }
      const status = result.reason === 'empty question' || result.reason === 'question too long' ? 400 : 429;
      return Response.json({
        refused: true,
        reason: result.reason,
        row: result.row,
        retry_after_seconds: status === 429 ? 60 : undefined,
      }, { status, headers: corsHeaders() });
    }
    // Pay the ferryman: one drained bottle per successful ask, only while
    // the tide is in (drainBottles no-ops otherwise). Deferred questions
    // become ocean waves for everyone, at a rate the traffic itself sets.
    ctx?.waitUntil(drainBottles({ ai: oceanAI(env.AI), vector: oceanVector(env.VECTORIZE), kv: kv! }).catch(() => {}));
    return Response.json({
      // landing-page contract
      answer: result.answer,
      served: result.source,
      similarity: result.sim,
      model: OCEAN_MODEL,
      witness: result.row.row_hash,
      // native fields
      source: result.source,
      sim: result.sim,
      wave: result.source === 'ocean' ? '⚡' : '🧠',
      seq: result.row.seq,
      // present only when a ⚡ hit was served with the tide out
      ...(result.tide ? { tide: result.tide } : {}),
    }, { headers: corsHeaders() });
  }

  return new Response('Not found: ' + url.pathname, { status: 404, headers: corsHeaders() });
}

async function handleMCP(req: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const body = await req.json() as any;
  const { method, params, id } = body;
  const storage = new D1Storage(env.DB);
  const engine = new QuiltEngine({ storage });

  if (method === 'tools/list') {
    await engine.loadFromStorage();
    const tools = engine.listCells().map(cellId => ({
      name: cellId,
      description: `Quilt cell: ${cellId}`,
      inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
    }));
    return Response.json({ jsonrpc: '2.0', id, result: { tools } }, { headers: corsHeaders() });
  }

  if (method === 'tools/call') {
    const { name, arguments: args } = params;
    await engine.loadFromStorage();
    if (args?.value !== undefined) {
      await engine.set(name, args.value);
    }
    const result = await engine.get(name);
    return Response.json({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(result.data) }],
        isError: result.status === 'error',
      },
    }, { headers: corsHeaders() });
  }

  return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }, { headers: corsHeaders() });
}

async function handleMCPStream(req: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, data: any) => {
        controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      send('endpoint', { uri: '/mcp' });
      // Keep alive
      const interval = setInterval(() => send('ping', {}), 30000);
      // Close on abort
      req.signal.addEventListener('abort', () => {
        clearInterval(interval);
        controller.close();
      });
    },
  });
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', ...corsHeaders() },
  });
}

const HTML_INDEX = `<!DOCTYPE html>
<html><head><title>Quilt on Cloudflare</title></head>
<body>
<h1>Quilt on Cloudflare</h1>
<p>The reactive runtime, running on the edge.</p>
<h2>Try it</h2>
<pre>
# Load a sheet
curl -X POST https://YOUR_WORKER.workers.dev/sheet -d "$(cat weather.yaml)"

# Get a cell
curl https://YOUR_WORKER.workers.dev/cell/sensor.temp

# Set a cell
curl -X POST https://YOUR_WORKER.workers.dev/set/sensor.temp -H "Content-Type: application/json" -d '{"value": 25}'
</pre>
</body></html>`;

/**
 * @file expression.ts
 * @module @quilt/core
 *
 * =====================================================================
 *  THE EXPRESSION EVALUATOR — what a formula can say
 * =====================================================================
 *
 * A formula is one JavaScript expression. This file reads it and works it
 * out itself, without turning text into code, so it runs where that is not
 * allowed (Cloudflare Workers, pages with a strict content policy), and a
 * formula reaches only what is listed here.
 *
 *   - What it accepts gives the same result as JavaScript.
 *   - What it does not accept is an UnsupportedFormulaError that names the
 *     thing, never a different answer.
 *   - The work is bounded: a formula ends, with a value or an error.
 *
 * The words of the language, in the order of this file:
 *
 *   1. budget     — steps, and the size of texts
 *   2. text       — the cost of turning a value into text
 *   3. regex      — which regular expressions have a bounded cost
 *   4. methods    — the methods each type of value has
 *   5. globals    — Math, JSON, Date and the others
 *   6. operators  — + == < and property access
 *   7. tokens     — text to words
 *   8. parser     — words to a function
 *   9. cell ids   — `compass.heading` to `cells["compass.heading"]`
 *
 * The parser builds closures as it reads: `a + b` becomes a function that
 * calls the one for `a` and the one for `b`. So a formula is parsed once.
 *
 * This file has no imports. quilt-cloudflare carries an unchanged copy.
 *
 * =====================================================================
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- the values of a dynamic language */

/** The formula asks for something that the evaluator does not have. */
export class UnsupportedFormulaError extends Error {
  /** The thing it asked for: "assignment (`=`)", "the name `fetch`". */
  readonly what: string;
  constructor(what: string) {
    super(`a formula cannot use ${what}`);
    this.name = 'UnsupportedFormulaError';
    this.what = what;
  }
}

function refuse(what: string): never {
  throw new UnsupportedFormulaError(what);
}

type Fn = (...args: any[]) => any;

// =====================================================================
//  1. BUDGET
// =====================================================================

/** Work per evaluation. One step is about one small operation. */
const MAX_STEPS = 10_000_000;
/** Characters in one text that a formula builds. */
const MAX_TEXT = 2 ** 24;
/** Formula functions that call each other. */
const MAX_CALLS = 400;
/** Brackets inside brackets. */
const MAX_NESTING = 200;
/** Characters in a formula, and parameters of one arrow function. */
const MAX_SOURCE = 50_000;
const MAX_PARAMETERS = 100;

let running = false;
let stepsLeft = 0;
let calls = 0;

function charge(steps: number): void {
  stepsLeft -= steps;
  // Written so that NaN counts as too much.
  if (!(stepsLeft >= 0)) refuse(`more than ${MAX_STEPS} steps of work`);
}

/** Pay for a text before it is built. */
function chargeText(length: number): void {
  if (!(length <= MAX_TEXT)) refuse(`a text longer than ${MAX_TEXT} characters`);
  charge(1 + (length >> 3));
}

function withBudget<T>(work: () => T): T {
  const saved = [running, stepsLeft, calls] as const;
  running = true;
  stepsLeft = MAX_STEPS;
  calls = 0;
  try {
    return work();
  } finally {
    [running, stepsLeft, calls] = saved;
  }
}

// =====================================================================
//  2. TEXT
// =====================================================================

/** Functions that formulas made. */
const closures = new WeakSet<Fn>();

const isObject = (v: unknown): v is object => (typeof v === 'object' && v !== null) || typeof v === 'function';
const own = (o: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(o, key);

/**
 * Pay for turning a value into text or a number, which walks through all of
 * an array, and for JSON all of an object. Called before JavaScript does it.
 */
function weigh(v: unknown, json = false, indent = false, depth = 0): void {
  charge(indent ? depth + 1 : 1);
  if (typeof v === 'string') return charge(v.length >> 3);
  if (typeof v === 'function') return json ? undefined : refuse('a function as a text or a number');
  if (typeof v !== 'object' || v === null) return;
  if (depth > 1000) refuse('more than 1000 levels of nested data');
  // A hidden method would do work of its own in the middle of the walk.
  for (const name of json ? ['toJSON'] : ['toString', 'valueOf']) {
    if (own(v, name) && closures.has((v as any)[name])) refuse(`an object with its own \`${name}\``);
  }
  if (Array.isArray(v)) {
    charge(v.length);
    for (const item of v) weigh(item, json, indent, depth + 1);
  } else if (json) {
    for (const key of Object.keys(v)) {
      charge(key.length >> 3);
      weigh((v as any)[key], json, indent, depth + 1);
    }
  }
}

function weighObject(v: unknown): void {
  if (isObject(v)) weigh(v);
}

/** The items of `[...v]`, paid for one by one. */
function spread(v: any): unknown[] {
  if (typeof v === 'string' || Array.isArray(v)) {
    charge(v.length);
    return [...v];
  }
  if (typeof v?.[Symbol.iterator] !== 'function') throw new TypeError(`${describe(v)} is not iterable`);
  const items: unknown[] = [];
  for (const item of v) {
    charge(1);
    items.push(item);
  }
  return items;
}

const describe = (v: unknown): string => (isObject(v) ? typeof v : String(v));

// =====================================================================
//  3. REGULAR EXPRESSIONS
// =====================================================================
//
// JavaScript's own engine runs them. It tries every way to divide the text
// among the repeats, so the time can grow as text length to the power of the
// number of repeats, or worse when a repeat holds a repeat. We count the ways
// from the pattern: `ways * length ** power`. Repeats of something that itself
// varies are refused; the others are paid for with the length of the text.

interface RegexCost { ways: number; power: number; atoms: number; anchored: boolean }

const regexCosts = new Map<string, RegexCost>();

function regexCost(re: RegExp): RegexCost {
  const key = `${re.flags}/${re.source}`;
  let cost = regexCosts.get(key);
  if (!cost) {
    cost = readPattern(re.source, re.flags);
    if (regexCosts.size > 500) regexCosts.clear();
    regexCosts.set(key, cost);
  }
  return cost;
}

function chargeRegex(re: RegExp, length: number): void {
  const { ways, power, atoms, anchored } = regexCost(re);
  const starts = anchored ? 1 : length + 1;
  charge(1 + Math.floor((length + starts * ways * (length + 1) ** power * atoms) / 64));
}

interface Repeat { min: number; max: number; body?: Repeat[][]; anchor?: boolean; look?: boolean }

function readPattern(source: string, flags: string): RegexCost {
  if (flags.includes('v')) refuse('the `v` flag of a regular expression');
  let i = 0;
  let atoms = 1;
  const shown = `/${source.length > 60 ? `${source.slice(0, 60)}…` : source}/`;

  const take = (re: RegExp): RegExpExecArray | null => {
    re.lastIndex = i;
    const m = re.exec(source);
    if (m) i += m[0].length;
    return m;
  };

  function branches(depth: number): Repeat[][] {
    if (depth > 50) refuse(`a regular expression this deeply nested: ${shown}`);
    const all: Repeat[][] = [[]];
    while (i < source.length && source[i] !== ')') {
      if (take(/\|/y)) {
        all.push([]);
        continue;
      }
      let item: Repeat = { min: 1, max: 1 };
      const before = atoms;
      const group = take(/\((?:\?(?:[:=!]|<[=!]|<[^=!>]+>))?/y);
      if (group) {
        if (source[i] === '?') refuse(`this group in a regular expression: ${shown}`);
        item = { ...item, body: branches(depth + 1), look: /[=!]$/.test(group[0]) };
        i++; // the closing bracket
      } else if (take(/\\(?:[1-9]|k<)/y)) refuse(`a back-reference in a regular expression: ${shown}`);
      else if (take(/\^/y)) item.anchor = !flags.includes('m');
      else take(/\[(?:[^\]\\]|\\[^])*\]|\\[pPu]\{[^}]*\}|\\[^]|[^]/y);

      const q = take(/([*+?])\??|\{(\d+)(,?)(\d*)\}\??/y);
      if (q) {
        item.min = q[1] ? Number(q[1] === '+') : Number(q[2]);
        item.max = q[1] ? (q[1] === '?' ? 1 : Infinity) : q[4] ? Number(q[4]) : q[3] ? Infinity : item.min;
      }
      const times = item.max === Infinity ? Math.max(item.min, 1) : item.max;
      atoms = before + times * Math.max(atoms - before, 1);
      all[all.length - 1]!.push(item);
    }
    return all;
  }

  /** [ways, power]. `last`: nothing comes after it, so its first way is the answer. */
  function choices(all: Repeat[][], last: boolean): [number, number] {
    let ways = 0;
    let power = 0;
    for (const branch of all) {
      let w = 1;
      let p = 0;
      branch.forEach((item, n) => {
        const end = last && n === branch.length - 1;
        const inner = item.body ? choices(item.body, end && item.max <= 1 && !item.look) : [1, 0] as const;
        if (item.max === Infinity) {
          if (inner[0] > 1 || inner[1] > 0) {
            refuse(`a regular expression that repeats a part which itself varies: ${shown}`);
          }
          if (!end) p += 1;
        } else {
          w *= (item.max - item.min + 1) * inner[0] ** item.max;
          p += inner[1] * item.max;
        }
      });
      ways += w;
      power = Math.max(power, p);
    }
    return [ways, power];
  }

  const all = branches(0);
  const [ways, power] = choices(all, true);
  return { ways, power, atoms, anchored: all.every((branch) => branch[0]?.anchor === true) };
}

/** What `replace` puts in, for a replacement text with `$1`, `$&` and so on. */
function expandReplacement(template: string, match: unknown[]): string {
  const named = isObject(match.at(-1)) ? match.pop() as Record<string, string | undefined> : undefined;
  const text = match.pop() as string;
  const at = match.pop() as number;
  const [whole, ...groups] = match as Array<string | undefined>;
  const marks = named ? /\$(?:([$&`'])|(\d\d?)|<([^>]*)>)/g : /\$(?:([$&`'])|(\d\d?))/g;
  return template.replace(marks, (all, sign?: string, digits?: string, name?: unknown) => {
    let out = all;
    if (sign === '$') out = '$';
    else if (sign === '&') out = whole!;
    else if (sign === '`') out = text.slice(0, at);
    else if (sign === "'") out = text.slice(at + whole!.length);
    else if (named && typeof name === 'string') out = named[name] ?? '';
    else if (digits) {
      // `$12` is group 12, or group 1 and a 2 when there is no group 12.
      const n = Number(digits);
      if (n >= 1 && n <= groups.length) out = groups[n - 1] ?? '';
      else if (digits.length === 2 && Number(digits[0]) >= 1 && Number(digits[0]) <= groups.length) {
        out = (groups[Number(digits[0]) - 1] ?? '') + digits[1];
      }
    }
    chargeText(out.length);
    return out;
  });
}

// =====================================================================
//  4. METHODS
// =====================================================================

/** Pays for the call, and may replace arguments that it had to look at. */
type Cost = (self: any, args: any[]) => void;
interface Method { run: Fn; cost: Cost }
type Methods = Map<string, Method>;

const weighArgs: Cost = (_self, args) => args.forEach((a) => weigh(a));
const LOCALE_STEPS = 1000;

function methods(proto: object, ...groups: Array<[names: string, cost: Cost]>): Methods {
  const table: Methods = new Map();
  for (const [names, cost] of groups) {
    for (const name of names.split(' ')) {
      const run = (proto as any)[name];
      if (typeof run === 'function') table.set(name, { run, cost });
    }
  }
  return table;
}

const textCost: Cost = (self: string, args) => {
  charge(1 + (self.length >> 3));
  weighArgs(self, args);
};

/** A text searched for another text. */
const searchCost: Cost = (self: string, args) => {
  textCost(self, args);
  if (typeof args[0] === 'string') charge(Math.floor((self.length * args[0].length) / 128));
};

/** `match`, `search`, `split`, `replace`: a regular expression, or a text. */
const patternCost = (name: string): Cost => (self: string, args) => {
  charge(self.length);
  if (name === 'split') weigh(args[1]);
  if (!(args[0] instanceof RegExp)) {
    if (name === 'match' || name === 'matchAll' || name === 'search') {
      weigh(args[0]);
      args[0] = new RegExp(args[0], name === 'matchAll' ? 'g' : '');
    } else {
      searchCost(self, args.slice(0, 1));
    }
  }
  if (args[0] instanceof RegExp) chargeRegex(args[0], self.length);
  if (!name.startsWith('replace')) return;

  const by = args[1];
  if (typeof by !== 'function') weigh(by);
  let total = self.length;
  args[1] = (...match: unknown[]) => {
    const out: unknown = typeof by === 'function' ? by(...match) : expandReplacement(String(by), match);
    weigh(out);
    const text = String(out);
    total += text.length;
    if (total > MAX_TEXT) chargeText(total);
    return text;
  };
};

const STRING = methods(String.prototype,
  ['at charAt charCodeAt codePointAt slice substring substr', weighArgs],
  ['toLowerCase toUpperCase trim trimStart trimEnd toString valueOf normalize', textCost],
  ['includes indexOf lastIndexOf startsWith endsWith', searchCost],
  ['toLocaleLowerCase toLocaleUpperCase localeCompare', (self, args) => {
    textCost(self, args);
    charge(LOCALE_STEPS + self.length);
  }],
  ['repeat', (self: string, args) => {
    weighArgs(self, args);
    const n = args[0] = Number(args[0]);
    if (n >= 0 && n < Infinity) chargeText(self.length * n);
  }],
  ['padStart padEnd', (self: string, args) => {
    weighArgs(self, args);
    const n = args[0] = Number(args[0]);
    if (n > self.length) chargeText(n);
  }],
  ['concat', (self: string, args) => {
    weighArgs(self, args);
    chargeText(args.reduce((n, a) => n + String(a).length, self.length));
  }],
);
for (const name of ['match', 'matchAll', 'search', 'split', 'replace', 'replaceAll'] as const) {
  STRING.set(name, { run: String.prototype[name] as Fn, cost: patternCost(name) });
}

const eachItem: Cost = (self: unknown[]) => charge(self.length);

const ARRAY = methods(Array.prototype,
  ['map filter reduce reduceRight find findIndex findLast findLastIndex some every forEach', eachItem],
  ['reverse toReversed keys values entries', eachItem],
  ['at', weighArgs],
  ['slice', (self, args) => {
    eachItem(self, args);
    weighArgs(self, args);
  }],
  ['includes indexOf lastIndexOf', (self: unknown[], args) => {
    weighArgs(self, args.slice(1));
    charge(self.length * (typeof args[0] === 'string' ? 1 + (args[0].length >> 10) : 1));
  }],
  ['fill', (self, args) => {
    eachItem(self, args);
    weighArgs(self, args.slice(1));
  }],
  ['with', (self, args) => {
    eachItem(self, args);
    weigh(args[0]);
  }],
  ['toSpliced', (self, args) => {
    charge(self.length + args.length);
    weighArgs(self, args.slice(0, 2));
  }],
  ['concat', (self, args) => {
    for (const a of [self, ...args]) charge(Array.isArray(a) ? a.length : 1);
  }],
  ['join', (self, args) => {
    weigh(self);
    weighArgs(self, args);
    chargeText(self.length * (args[0] === undefined ? 1 : String(args[0]).length));
  }],
  ['toString', (self) => weigh(self)],
  ['toLocaleString', (self, args) => {
    weigh(self);
    weighArgs(self, args);
    charge(self.length * LOCALE_STEPS);
  }],
  ['flat', (self, args) => {
    weighArgs(self, args);
    flatCost(self);
  }],
  ['flatMap', (self, args) => {
    eachItem(self, args);
    const by = args[0];
    if (typeof by !== 'function') return;
    args[0] = (...a: unknown[]) => {
      const out: unknown = by(...a);
      if (Array.isArray(out)) charge(out.length);
      return out;
    };
  }],
  ['sort toSorted', (self, args) => {
    eachItem(self, args);
    if (args[0] === undefined) weigh(self);
  }],
);

function flatCost(items: unknown[], depth = 0): void {
  charge(1 + items.length);
  if (depth > 1000) refuse('more than 1000 levels of nested data');
  for (const item of items) if (Array.isArray(item)) flatCost(item, depth + 1);
}

const localeCost: Cost = (self, args) => {
  weighArgs(self, args);
  charge(LOCALE_STEPS);
};
const NUMBER = methods(Number.prototype,
  ['toFixed toString toPrecision toExponential valueOf', weighArgs], ['toLocaleString', localeCost]);
const BOOLEAN = methods(Boolean.prototype, ['toString valueOf', weighArgs]);
const BIGINT = methods(BigInt.prototype, ['toString valueOf', weighArgs], ['toLocaleString', localeCost]);
const DATE = methods(Date.prototype,
  [['', 'UTC'].map((utc) => ['FullYear', 'Month', 'Date', 'Day', 'Hours', 'Minutes', 'Seconds', 'Milliseconds']
    .map((part) => `get${utc}${part}`).join(' ')).join(' '), weighArgs],
  ['getTime getTimezoneOffset valueOf toISOString toJSON toString toDateString toTimeString toUTCString', weighArgs],
  ['toLocaleString toLocaleDateString toLocaleTimeString', localeCost]);
const keyed: Cost = (self: Map<unknown, unknown>) => charge(self.size);
const MAP = methods(Map.prototype, ['get has', () => charge(1)], ['keys values entries forEach', keyed]);
const SET = methods(Set.prototype, ['has', () => charge(1)], ['keys values entries forEach', keyed]);
const matchCost: Cost = (self: RegExp, args) => {
  weigh(args[0]);
  args[0] = String(args[0]);
  chargeRegex(self, args[0].length);
};
const REGEXP = methods(RegExp.prototype, ['test exec', matchCost], ['toString', weighArgs]);
const OBJECT = methods(Object.prototype, ['toString toLocaleString valueOf hasOwnProperty', weighArgs]);

/** Properties that are neither the object's own nor a method. */
const GETTERS = new Map<Methods, string[]>([
  [MAP, ['size']], [SET, ['size']],
  [REGEXP, ['source', 'flags', 'global', 'ignoreCase', 'multiline', 'sticky', 'unicode', 'dotAll', 'hasIndices']],
]);

function methodsOf(v: unknown): Methods | undefined {
  switch (typeof v) {
    case 'string': return STRING;
    case 'number': return NUMBER;
    case 'boolean': return BOOLEAN;
    case 'bigint': return BIGINT;
    case 'object':
      if (Array.isArray(v)) return ARRAY;
      if (v instanceof Date) return DATE;
      if (v instanceof Map) return MAP;
      if (v instanceof Set) return SET;
      if (v instanceof RegExp) return REGEXP;
      return OBJECT;
    default: return undefined;
  }
}

// =====================================================================
//  5. GLOBALS
// =====================================================================
//
// A global is given as a wrapper that pays first, also when a formula hands
// it on: `xs.map(String)`.

/** The wrappers whose own properties a formula may read: `Date.now`. */
const wrappers = new WeakSet<Fn>();
/** What `new X(...)` makes. */
const makers = new Map<unknown, Fn>();
/** The real class behind a wrapper, for `instanceof`. */
const classes = new Map<unknown, any>();

/** `coerced`: how many arguments it turns into text or numbers itself. */
function wrap(run: Fn, coerced = run.length, cost = (args: any[]): void => args.slice(0, coerced).forEach((a) => weigh(a))): Fn {
  const wrapper = (...args: any[]): unknown => {
    const pay = (): unknown => {
      charge(1 + args.length);
      cost(args);
      return run(...args);
    };
    return running ? pay() : withBudget(pay);
  };
  wrappers.add(wrapper);
  return wrapper;
}

function members<T extends object>(target: T, props: Record<string, unknown>): T {
  for (const [name, value] of Object.entries(props)) Object.defineProperty(target, name, { value });
  return target;
}

const constants = (from: any, names: string): Record<string, unknown> =>
  Object.fromEntries(names.split(' ').map((n) => [n, from[n]]));
const ALL = /^(?:max|min|hypot|fromCharCode|fromCodePoint|UTC)$/;
const statics = (from: any, names: string): Record<string, unknown> =>
  Object.fromEntries(names.split(' ').filter((n) => typeof from[n] === 'function')
    .map((n) => [n, wrap((...args) => from[n](...args), ALL.test(n) ? Infinity : from[n].length)]));

function arrayFrom(source: any, by?: Fn): unknown[] {
  let list = source;
  if (source !== null && source !== undefined) {
    if (typeof source[Symbol.iterator] === 'function') list = spread(source);
    else if (isObject(source)) {
      const { length } = source as { length?: unknown };
      if (isObject(length)) refuse('an object as a length');
      charge(Math.max(0, Number(length) || 0));
    }
  }
  return by === undefined ? Array.from(list) : Array.from(list, by as (v: unknown) => unknown);
}

function makeArray(...args: unknown[]): unknown[] {
  if (typeof args[0] === 'number' && args.length === 1 && args[0] > 0) charge(args[0]);
  return Array(...args);
}

function stringify(value: unknown, replacer?: any, space?: any): string | undefined {
  const indent = space !== undefined;
  weigh(value, true, indent);
  if (typeof replacer !== 'function') return JSON.stringify(value, replacer, space);
  return JSON.stringify(value, (key, v) => {
    const out: unknown = replacer(key, v);
    weigh(out, true, indent);
    return out;
  }, space);
}

function fromEntries(entries: any): unknown {
  const list = spread(entries);
  for (const entry of list) weighObject((entry as any)?.[0]);
  return Object.fromEntries(list as Array<[string, unknown]>);
}

const counted = (run: (v: any) => unknown[]): Fn => (v) => {
  if (typeof v === 'string' || Array.isArray(v)) charge(v.length);
  const out = run(v);
  charge(out.length);
  return out;
};
const needsNew = (name: string): Fn => wrap(() => { throw new TypeError(`Constructor ${name} requires 'new'`); });

const NumberFn = members(wrap(Number), {
  ...statics(Number, 'isInteger isFinite isNaN isSafeInteger parseInt parseFloat'),
  ...constants(Number, 'EPSILON MAX_SAFE_INTEGER MIN_SAFE_INTEGER MAX_VALUE MIN_VALUE POSITIVE_INFINITY NEGATIVE_INFINITY NaN'),
});
const StringFn = members(wrap(String), statics(String, 'fromCharCode fromCodePoint'));
const BooleanFn = wrap(Boolean, 0);
const ArrayFn = members(wrap(makeArray), {
  isArray: wrap(Array.isArray, 0), of: wrap((...list) => list), from: wrap(arrayFrom, 0),
});
const ObjectFn = members(wrap((v) => (isObject(v) ? v : refuse('`Object(…)`')), 0), {
  keys: wrap(counted(Object.keys), 0), values: wrap(counted(Object.values), 0),
  entries: wrap(counted(Object.entries), 0), fromEntries: wrap(fromEntries, 0),
});
const DateFn = members(wrap(() => Date()), statics(Date, 'now parse UTC'));
const SetFn = needsNew('Set');
const MapFn = needsNew('Map');

const items = (v: unknown): unknown[] => (v === undefined || v === null ? [] : spread(v));
makers.set(ArrayFn, makeArray);
makers.set(DateFn, (...args) => {
  weighArgs(undefined, args);
  return new (Date as any)(...args);
});
makers.set(SetFn, (v) => new Set(items(v)));
makers.set(MapFn, (v) => new Map(items(v) as Array<[unknown, unknown]>));
for (const [wrapper, real] of [
  [ArrayFn, Array], [DateFn, Date], [SetFn, Set], [MapFn, Map], [ObjectFn, Object],
  [NumberFn, Number], [StringFn, String], [BooleanFn, Boolean],
] as const) classes.set(wrapper, real);

const GLOBALS: Record<string, unknown> = Object.assign(Object.create(null), {
  undefined, NaN, Infinity,
  Math: members({}, {
    ...statics(Math, Object.getOwnPropertyNames(Math).join(' ')),
    ...constants(Math, 'E LN10 LN2 LOG10E LOG2E PI SQRT1_2 SQRT2'),
  }),
  JSON: members({}, { parse: wrap((text, by) => JSON.parse(text, by), 1), stringify: wrap(stringify, 0) }),
  Number: NumberFn, String: StringFn, Boolean: BooleanFn, Array: ArrayFn, Object: ObjectFn,
  Date: DateFn, Set: SetFn, Map: MapFn,
  parseInt: wrap(parseInt), parseFloat: wrap(parseFloat), isNaN: wrap(isNaN), isFinite: wrap(isFinite),
  encodeURIComponent: wrap(encodeURIComponent), decodeURIComponent: wrap(decodeURIComponent),
  encodeURI: wrap(encodeURI), decodeURI: wrap(decodeURI),
});

/** The short names that every formula has, beside the globals. */
export const FORMULA_HELPERS: Readonly<Record<'abs' | 'min' | 'max' | 'clamp', Fn>> = Object.freeze({
  abs: wrap(Math.abs),
  min: wrap(Math.min, Infinity),
  max: wrap(Math.max, Infinity),
  clamp: wrap((n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), hi)),
});

function globalValue(name: string): unknown {
  if (name in GLOBALS) return GLOBALS[name];
  if (name in globalThis) refuse(`the name \`${name}\``);
  throw new ReferenceError(`${name} is not defined`);
}

// =====================================================================
//  6. OPERATORS
// =====================================================================

/** Never read or written, whoever they belong to. */
const HIDDEN = new Set([
  'constructor', 'prototype', '__proto__',
  '__defineGetter__', '__defineSetter__', '__lookupGetter__', '__lookupSetter__',
]);

/** A property name, turned into text once. */
function toKey(key: unknown): string | number {
  if (typeof key === 'number') return key;
  if (typeof key === 'symbol') refuse('a symbol as a property name');
  weighObject(key);
  const name = String(key);
  if (HIDDEN.has(name)) refuse(`the property \`${name}\``);
  return name;
}

function read(o: any, k: unknown): unknown {
  if (o === null || o === undefined) {
    throw new TypeError(`Cannot read properties of ${o} (reading '${describe(k)}')`);
  }
  const key = toKey(k);
  if (typeof o === 'string') {
    if (key === 'length' || typeof key === 'number' || own(Object(o), key)) return o[key as number];
  } else if (isObject(o) && own(o, key) && (typeof o !== 'function' || wrappers.has(o as Fn))) {
    return (o as any)[key];
  }
  const table = methodsOf(o);
  if (table && GETTERS.get(table)?.includes(String(key))) return o[key];
  if (table?.has(String(key))) refuse(`the method \`.${key}\` without calling it`);
  if (typeof o === 'function' || key in Object(o)) refuse(`the property \`${key}\``);
  return undefined;
}

/** The function that `o.key(...)` calls. */
function methodOf(o: any, k: unknown): Fn {
  if (o === null || o === undefined) read(o, k);
  const key = toKey(k);
  if (isObject(o) && own(o, key)) {
    const value = read(o, key);
    return (...args) => callValue(value, args, key, o);
  }
  const table = methodsOf(o);
  const method = table?.get(String(key));
  // An object of some class may have its own idea of `toString`.
  if (!method || (table === OBJECT && o[key] !== method.run)) {
    if (typeof o === 'function' || key in Object(o)) refuse(`the method \`.${key}()\``);
    return () => { throw new TypeError(`.${key} is not a function`); };
  }
  return (...args) => {
    charge(1 + args.length);
    method.cost(o, args);
    return method.run.apply(o, args);
  };
}

function callValue(fn: unknown, args: unknown[], name: unknown, self?: unknown): unknown {
  if (typeof fn !== 'function') throw new TypeError(`${describe(name)} is not a function`);
  charge(1 + args.length);
  return Reflect.apply(fn, self, args);
}

function construct(fn: unknown, args: unknown[], name: string): unknown {
  const make = makers.get(fn);
  if (!make) refuse(`\`new ${name}\``);
  charge(1 + args.length);
  return make!(...args);
}

function joined(text: string): string {
  if (text.length > MAX_TEXT) chargeText(text.length);
  charge(1 + (text.length >> 8));
  return text;
}

function add(a: any, b: any): unknown {
  if (typeof a === 'number' && typeof b === 'number') return a + b;
  weighObject(a);
  weighObject(b);
  const sum = a + b;
  return typeof sum === 'string' ? joined(sum) : fits(sum);
}

/** Host cells may hold BigInt. It can grow without end, so it has a limit too. */
const BIG = 2n ** 4096n;
function fits<T>(v: T): T {
  if (typeof v === 'bigint' && (v > BIG || v < -BIG)) refuse('a BigInt of more than 4096 bits');
  return v;
}

const arithmetic = (op: (a: any, b: any) => unknown) => (a: unknown, b: unknown): unknown => {
  if (typeof a === 'number' && typeof b === 'number') return op(a, b);
  weigh(a);
  weigh(b);
  return fits(op(a, b));
};
const growing = (op: (a: any, b: any) => unknown) => arithmetic((a, b) => {
  if (typeof b === 'bigint' && (b > 4096n || b < -4096n)) refuse('a BigInt of more than 4096 bits');
  return op(a, b);
});

function compared(a: unknown, b: unknown): void {
  if (typeof a === 'string' && typeof b === 'string') {
    charge(1 + (Math.min(a.length, b.length) >> 10));
  } else {
    weigh(a);
    weigh(b);
  }
}
const relation = (op: (a: any, b: any) => boolean) => (a: unknown, b: unknown): boolean => {
  if (typeof a !== 'number' || typeof b !== 'number') compared(a, b);
  return op(a, b);
};
function looseEqual(a: unknown, b: unknown): boolean {
  const missing = a === null || a === undefined || b === null || b === undefined;
  // Two objects are compared by identity; one object is turned into text.
  if (!missing && !(isObject(a) && isObject(b))) compared(a, b);
  // eslint-disable-next-line eqeqeq -- the formula said ==
  return a == b;
}
function same(a: unknown, b: unknown): boolean {
  if (typeof a === 'string' && typeof b === 'string') compared(a, b);
  return a === b;
}

const BINARY: Record<string, [precedence: number, run: (a: any, b: any) => unknown]> = {
  '|': [4, arithmetic((a, b) => a | b)],
  '^': [5, arithmetic((a, b) => a ^ b)],
  '&': [6, arithmetic((a, b) => a & b)],
  '===': [7, same], '!==': [7, (a, b) => !same(a, b)],
  '==': [7, looseEqual], '!=': [7, (a, b) => !looseEqual(a, b)],
  '<': [8, relation((a, b) => a < b)], '>': [8, relation((a, b) => a > b)],
  '<=': [8, relation((a, b) => a <= b)], '>=': [8, relation((a, b) => a >= b)],
  instanceof: [8, (a, b) => (classes.has(b) ? a instanceof classes.get(b) : refuse('`instanceof` with this name'))],
  in: [8, (a, b) => {
    if (!isObject(b)) throw new TypeError("Cannot use 'in' operator to search in a value that is not an object");
    if (typeof b === 'function') refuse('`in` with a function');
    return toKey(a) in b;
  }],
  '<<': [9, growing((a, b) => a << b)], '>>': [9, growing((a, b) => a >> b)], '>>>': [9, arithmetic((a, b) => a >>> b)],
  '+': [10, add], '-': [10, arithmetic((a, b) => a - b)],
  '*': [11, arithmetic((a, b) => a * b)], '/': [11, arithmetic((a, b) => a / b)], '%': [11, arithmetic((a, b) => a % b)],
  '**': [12, growing((a, b) => a ** b)],
};
const LOGICAL: Record<string, number> = { '??': 1, '||': 2, '&&': 3 };

const UNARY: Record<string, (v: any) => unknown> = {
  '!': (v) => !v,
  '-': (v) => { weigh(v); return -v; },
  '+': (v) => { weigh(v); return +v; },
  '~': (v) => { weigh(v); return ~v; },
  typeof: (v) => typeof v,
};

// =====================================================================
//  7. TOKENS
// =====================================================================

type Token =
  | { type: 'number'; value: number; text: string }
  | { type: 'string' | 'name' | 'sign' | 'end'; text: string; newline?: boolean }
  | { type: 'regex'; text: string; flags: string }
  | { type: 'template'; text: string; texts: string[]; parts: Token[][] };

const SPACE = /(?:[\s\uFEFF]|\/\*[^]*?\*\/)+/y;
const NUMBER_TOKEN = /0[xX][\da-fA-F]+(?:_[\da-fA-F]+)*|0[bB][01]+(?:_[01]+)*|0[oO][0-7]+(?:_[0-7]+)*|(?:\d+(?:_\d+)*(?:\.(?:\d+(?:_\d+)*)?)?|\.\d+(?:_\d+)*)(?:[eE][+-]?\d+(?:_\d+)*)?/y;
const NAME = /[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/uy;
const REGEX = /\/(?!\*)((?:[^/\\[\n\r]|\\[^\n\r]|\[(?:[^\]\\\n\r]|\\[^\n\r]){0,2000}\]){1,2000})\/([a-z]*)/y;
const SIGN = />>>=|\.\.\.|===|!==|\*\*=|<<=|>>=|>>>|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.(?!\d)|\*\*|\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<|>>|[{}()[\],.:;?<>+\-*/%&|^!~=]/y;
const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };

function tokenize(source: string): Token[] {
  let i = 0;

  function match(re: RegExp): RegExpExecArray | null {
    re.lastIndex = i;
    const m = re.exec(source);
    if (m) i += m[0].length;
    return m;
  }

  /** After a backslash. */
  function escape(): string {
    const m = match(/u\{([\da-fA-F]+)\}|u([\da-fA-F]{4})|x([\da-fA-F]{2})|\r\n|[^]/y);
    if (!m) throw new SyntaxError('a text that does not end');
    const code = m[1] ?? m[2] ?? m[3];
    if (code) return m[1] ? String.fromCodePoint(parseInt(code, 16)) : String.fromCharCode(parseInt(code, 16));
    const ch = m[0];
    if (/^[\r\n\u2028\u2029]/.test(ch)) return '';
    if (ch === 'u' || ch === 'x') throw new SyntaxError(`a wrong escape: \\${ch}`);
    if (/[1-9]/.test(ch) || (ch === '0' && /\d/.test(source[i] ?? ''))) refuse('a number after a backslash in a text');
    return ESCAPES[ch] ?? ch;
  }

  function quoted(quote: string): string {
    let text = '';
    while (source[i] !== quote) {
      const ch = source[i++];
      if (ch === undefined || ch === '\n' || ch === '\r') throw new SyntaxError('a text that does not end');
      text += ch === '\\' ? escape() : ch;
    }
    i++;
    return text;
  }

  function template(depth: number): Token {
    const texts = [''];
    const parts: Token[][] = [];
    while (source[i] !== '`') {
      const ch = source[i++];
      if (ch === undefined) throw new SyntaxError('a template that does not end');
      if (ch === '$' && source[i] === '{') {
        i++;
        parts.push(list(depth + 1));
        texts.push('');
      } else if (ch === '\r') {
        // A line break in a template is always \n.
        if (source[i] === '\n') i++;
        texts[texts.length - 1] += '\n';
      } else {
        texts[texts.length - 1] += ch === '\\' ? escape() : ch;
      }
    }
    i++;
    return { type: 'template', text: '`', texts, parts };
  }

  /** Tokens to the end, or to the brace that closes a `${`. */
  function list(depth: number): Token[] {
    if (depth > MAX_NESTING) refuse(`more than ${MAX_NESTING} levels of brackets`);
    const tokens: Token[] = [];
    let braces = 0;
    for (;;) {
      const newline = /[\n\r]/.test(match(SPACE)?.[0] ?? '');
      if (source.startsWith('/*', i)) throw new SyntaxError('a comment that does not end');
      const ch = source[i];
      const last = tokens.at(-1);
      let m: RegExpExecArray | null;
      if (ch === undefined) {
        if (depth > 0) throw new SyntaxError('a template that does not end');
        tokens.push({ type: 'end', text: 'the end' });
        return tokens;
      }
      if (ch === '}' && depth > 0 && braces === 0) {
        i++;
        tokens.push({ type: 'end', text: '}' });
        return tokens;
      }
      if (ch === '"' || ch === "'") {
        i++;
        tokens.push({ type: 'string', text: quoted(ch) });
      } else if (ch === '`') {
        i++;
        tokens.push(template(depth));
      } else if ((m = match(NUMBER_TOKEN))) {
        if (/^0\d/.test(m[0])) refuse('a number that starts with 0');
        if (source[i] === 'n') refuse('a BigInt');
        if (match(NAME)) throw new SyntaxError(`a wrong number: ${m[0]}…`);
        tokens.push({ type: 'number', text: m[0], value: Number(m[0].replaceAll('_', '')) });
      } else if ((m = match(NAME))) {
        tokens.push({ type: 'name', text: m[0], newline });
      } else if (ch === '/' && startsValue(last) && (m = match(REGEX))) {
        tokens.push({ type: 'regex', text: m[1]!, flags: m[2]! });
      } else if ((m = match(SIGN))) {
        if (m[0] === '{') braces++;
        if (m[0] === '}') braces--;
        tokens.push({ type: 'sign', text: m[0], newline });
      } else {
        throw new SyntaxError(`unexpected ${JSON.stringify(ch)}`);
      }
    }
  }
  return list(0);
}

/** After this token, does a `/` start a regular expression? */
function startsValue(last: Token | undefined): boolean {
  if (!last) return true;
  if (last.type === 'name') return ['typeof', 'in', 'instanceof', 'void', 'delete', 'new'].includes(last.text);
  return last.type === 'sign' && ![')', ']', '}'].includes(last.text);
}

// =====================================================================
//  8. PARSER
// =====================================================================

/** The variables of one arrow function: [the frame outside, ...values]. */
type Frame = [outer: Frame | undefined, ...values: unknown[]];
type Eval = (frame: Frame) => unknown;
type Bind = (frame: Frame, value: unknown) => void;

/** The names that an expression can use, beside the globals. */
export type Scope = Readonly<Record<string, unknown>>;
export type CompiledExpression = (scope: Scope) => unknown;

/** Words that JavaScript allows in an expression, and formulas do not. */
const WORDS = new Set(['this', 'function', 'class', 'super', 'import', 'void', 'delete', 'yield', 'await', 'async', 'arguments', 'eval']);
const STATEMENTS = new Set(['if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'return', 'throw', 'try', 'catch',
  'finally', 'let', 'var', 'const', 'with', 'break', 'continue', 'debugger', 'enum', 'export', 'extends']);

/** What a chain gives when `?.` ends it early. */
const STOPPED = Symbol('stopped');
/** A parameter that has no value yet. */
const UNSET = Symbol('unset');

function parse(source: string): Eval {
  let tokens = tokenize(source);
  let at = 0;
  let nesting = 0;
  /**
   * The arrow functions around this point, innermost first. `early`: while
   * the parameters are read, the names that were looked for outside.
   */
  let frames: Array<{ names: string[]; early?: Set<string> }> = [];
  /** How much was parsed; the price of one run of an arrow function. */
  let size = 0;
  // Two things that JavaScript refuses without brackets: -a ** b and a ?? b || c.
  let signed = false;
  let logical = '';

  const peek = (): Token => tokens[at]!;
  const next = (): Token => tokens[at++]!;
  const isSign = (text: string, token = peek()): boolean => token.type === 'sign' && token.text === text;
  const skip = (text: string): boolean => {
    const found = isSign(text);
    if (found) at++;
    return found;
  };
  const expect = (text: string): void => {
    if (!skip(text)) unexpected(text);
  };

  function unexpected(wanted?: string): never {
    const token = peek();
    const { text } = token;
    if (token.type === 'sign') {
      if (/^(?:[-+*/%&|^]|\*\*|<<|>>>?|&&|\|\||\?\?)?=$/.test(text)) refuse(`assignment (\`${text}\`)`);
      if (text === '++' || text === '--') refuse(`assignment (\`${text}\`)`);
      if (text === ';') throw new SyntaxError('a formula is one expression, without `;`');
      if (text === '=>') throw new SyntaxError('the names before `=>` must be plain names, and not the id of a cell');
    }
    if (token.type === 'name') plain(text);
    throw new SyntaxError(`expected ${wanted ? `\`${wanted}\`` : 'a value'}, found ${token.type === 'end' ? text : `\`${text}\``}`);
  }

  function plain(name: string): void {
    if (WORDS.has(name)) refuse(`\`${name}\``);
    if (STATEMENTS.has(name)) throw new SyntaxError(`a formula is one expression, without \`${name}\``);
  }

  function nested<T>(work: () => T): T {
    if (++nesting > MAX_NESTING) refuse(`more than ${MAX_NESTING} levels of brackets`);
    size++;
    const out = work();
    nesting--;
    return out;
  }

  // --- names ---------------------------------------------------------

  function variable(name: string): Eval {
    plain(name);
    const depth = frames.findIndex((frame) => {
      const found = frame.names.includes(name);
      if (!found) frame.early?.add(name);
      return found;
    });
    if (depth < 0) {
      const outside = frames.length;
      return (frame) => {
        for (let n = outside; n > 0; n--) frame = frame[0]!;
        const scope = frame[1] as Scope;
        return own(scope, name) ? scope[name] : globalValue(name);
      };
    }
    const slot = frames[depth]!.names.indexOf(name) + 1;
    return (frame) => {
      for (let n = depth; n > 0; n--) frame = frame[0]!;
      const value = frame[slot];
      if (value === UNSET) throw new ReferenceError(`Cannot access '${name}' before initialization`);
      return value;
    };
  }

  // --- expressions ---------------------------------------------------

  function expression(): Eval {
    return nested(() => {
      const arrow = arrowFunction();
      if (arrow) return arrow;
      const test = binary(1);
      if (!skip('?')) return test;
      const yes = expression();
      expect(':');
      const no = expression();
      return (f) => (test(f) ? yes(f) : no(f));
    });
  }

  function binary(lowest: number): Eval {
    let left = unary();
    for (;;) {
      const token = peek();
      const op = token.type === 'sign' || token.type === 'name' ? token.text : '';
      const logic = own(LOGICAL, op) ? LOGICAL[op]! : 0;
      const [precedence, run] = own(BINARY, op) ? BINARY[op]! : [logic, undefined];
      if (precedence === 0 || precedence < lowest) return left;
      if (op === '**' && signed) throw new SyntaxError('put brackets around the sign before `**`');
      const before = logical;
      at++;
      size++;
      const a = left;
      const b = binary(op === '**' ? precedence : precedence + 1);
      signed = false;
      if (run) {
        left = (f) => run(a(f), b(f));
        logical = '';
        continue;
      }
      if ([before, logical].some((o) => o !== '' && (o === '??') !== (op === '??'))) {
        throw new SyntaxError('put brackets around `??` when it stands beside `||` or `&&`');
      }
      if (op === '&&') left = (f) => a(f) && b(f);
      else if (op === '||') left = (f) => a(f) || b(f);
      else left = (f) => a(f) ?? b(f);
      logical = op;
    }
  }

  function unary(): Eval {
    const token = peek();
    if ((token.type !== 'sign' && token.type !== 'name') || !own(UNARY, token.text)) return postfix();
    const run = UNARY[token.text]!;
    return nested(() => {
      at++;
      const start = at;
      const value = unary();
      signed = true;
      logical = '';
      // `typeof x` is the one way to ask about a name that does not exist.
      if (token.text === 'typeof' && at === start + 1 && tokens[start]!.type === 'name') {
        return (f) => {
          try {
            return typeof value(f);
          } catch (err) {
            if (err instanceof ReferenceError) return 'undefined';
            throw err;
          }
        };
      }
      return (f) => run(value(f));
    });
  }

  function values(close: string): Eval {
    const list: Array<{ value: Eval; spread: boolean }> = [];
    while (!skip(close)) {
      if (isSign(',')) refuse('an array with an empty place');
      const many = skip('...');
      list.push({ value: expression(), spread: many });
      if (!isSign(close)) expect(',');
    }
    if (!list.some((item) => item.spread)) return (f) => list.map((item) => item.value(f));
    return (f) => {
      const out: unknown[] = [];
      for (const item of list) {
        const value = item.value(f);
        if (item.spread) for (const v of spread(value)) out.push(v);
        else out.push(value);
      }
      return out;
    };
  }

  function postfix(): Eval {
    const first = peek();
    let value = primary();
    signed = false;
    logical = '';
    let member: { object: Eval; key: Eval; optional: boolean } | undefined;
    let chain = false;
    let name = first.text;
    // A cell may have any id, so `cells[...]` looks at the cells and nowhere else.
    let ofCells = first.type === 'name' && name === 'cells' && !frames.some((frame) => frame.names.includes(name));
    for (;;) {
      const token = peek();
      if (token.type === 'template') refuse('a tagged template');
      const optional = skip('?.');
      chain ||= optional;
      if (isSign('(')) {
        at++;
        size++;
        value = callOf(value, member, optional, values(')') as (f: Frame) => unknown[], name);
        member = undefined;
      } else if (optional || isSign('.') || isSign('[')) {
        let key: Eval;
        if (skip('[')) {
          key = expression();
          expect(']');
        } else {
          if (!optional) at++;
          const { type, text } = next();
          if (type !== 'name') {
            at--;
            unexpected();
          }
          if (HIDDEN.has(text)) refuse(`the property \`${text}\``);
          key = () => text;
          name = text;
        }
        size++;
        const object = value;
        member = ofCells ? undefined : { object, key, optional };
        value = member ? memberOf(member) : (f) => cell(object(f), key(f));
      } else {
        break;
      }
      ofCells = false;
    }
    if (!chain) return value;
    const last = value;
    return (f) => {
      const out = last(f);
      return out === STOPPED ? undefined : out;
    };
  }

  function memberOf({ object, key, optional }: { object: Eval; key: Eval; optional: boolean }): Eval {
    return (f) => {
      const o = object(f);
      if (o === STOPPED || (optional && (o === null || o === undefined))) return STOPPED;
      return read(o, key(f));
    };
  }

  function callOf(
    value: Eval, member: { object: Eval; key: Eval; optional: boolean } | undefined,
    optional: boolean, args: (f: Frame) => unknown[], name: string,
  ): Eval {
    if (!member) {
      return (f) => {
        const fn = value(f);
        if (fn === STOPPED || (optional && (fn === null || fn === undefined))) return STOPPED;
        return callValue(fn, args(f), name);
      };
    }
    return (f) => {
      const o = member.object(f) as any;
      if (o === STOPPED || (member.optional && (o === null || o === undefined))) return STOPPED;
      const key = member.key(f);
      // `o.maybe?.()`: only a property can be missing, a listed method is there.
      if (optional && !methodsOf(o)?.has(String(key))) {
        const fn = read(o, key);
        if (fn === null || fn === undefined) return STOPPED;
      }
      return methodOf(o, key)(...args(f));
    };
  }

  function primary(): Eval {
    const token = next();
    switch (token.type) {
      case 'number': {
        const { value } = token;
        return () => value;
      }
      case 'string': {
        const { text } = token;
        return () => text;
      }
      case 'regex': return regex(token.text, token.flags);
      case 'template': return template(token.texts, token.parts);
      case 'name':
        if (token.text === 'true') return () => true;
        if (token.text === 'false') return () => false;
        if (token.text === 'null') return () => null;
        if (token.text === 'new') return newObject();
        return variable(token.text);
      case 'sign':
        if (token.text === '(') {
          const inner = expression();
          if (isSign(',')) refuse('the comma operator');
          expect(')');
          return inner;
        }
        if (token.text === '[') return values(']');
        if (token.text === '{') return object();
      // falls through
      default:
        at--;
        return unexpected();
    }
  }

  function regex(source: string, flags: string): Eval {
    regexCost(new RegExp(source, flags));
    return () => new RegExp(source, flags);
  }

  function template(texts: string[], parts: Token[][]): Eval {
    const outside = [tokens, at] as const;
    const list = parts.map((part) => {
      [tokens, at] = [part, 0];
      const value = expression();
      if (peek().type !== 'end') unexpected('}');
      return value;
    });
    [tokens, at] = outside;
    return (f) => {
      let out = texts[0]!;
      list.forEach((value, n) => {
        const v = value(f);
        weighObject(v);
        out = joined(`${out}${v}${texts[n + 1]}`);
      });
      return out;
    };
  }

  function newObject(): Eval {
    const token = next();
    if (token.type !== 'name') refuse('`new` with this expression');
    if (!makers.has(GLOBALS[token.text])) refuse(`\`new ${token.text}\``);
    const make = variable(token.text);
    if (isSign('.') || isSign('[')) refuse(`\`new ${token.text}${peek().text}\``);
    const args = skip('(') ? values(')') as (f: Frame) => unknown[] : () => [];
    return (f) => construct(make(f), args(f), token.text);
  }

  /** A property name in `{ }`, or in a pattern. */
  function propertyName(): { key: Eval; name?: string } {
    const token = next();
    if (token.type === 'sign' && token.text === '[') {
      const key = expression();
      expect(']');
      return { key };
    }
    if (token.type !== 'name' && token.type !== 'string' && token.type !== 'number') {
      at--;
      unexpected();
    }
    const text = token.type === 'number' ? String(token.value) : token.text;
    if (HIDDEN.has(text)) refuse(`the property \`${text}\``);
    if (token.type === 'name' && isSign('[')) throw new SyntaxError('a name in `{ }` that is also the id of a cell needs quotes');
    return { key: () => text, name: token.type === 'name' ? text : undefined };
  }

  function object(): Eval {
    const parts: Array<(f: Frame, out: Record<string, unknown>) => Record<string, unknown>> = [];
    while (!skip('}')) {
      if (skip('...')) {
        const value = expression();
        parts.push((f, out) => {
          const more = value(f) as object;
          const both = { ...out, ...more };
          charge(Object.keys(both).length);
          return both;
        });
      } else {
        const { key, name } = propertyName();
        if (isSign('(') || (name && peek().type === 'name')) refuse('a method in `{ }`');
        const value = skip(':') ? expression() : name !== undefined && (isSign(',') || isSign('}')) ? variable(name) : undefined;
        if (!value) unexpected(':');
        parts.push((f, out) => {
          out[toKey(key(f))] = value!(f);
          return out;
        });
      }
      if (!isSign('}')) expect(',');
    }
    return (f) => parts.reduce((out, part) => part(f, out), {});
  }

  // --- arrow functions -----------------------------------------------

  /** Reads `(a, b) => …` or `a => …`, if that is what comes. */
  function arrowFunction(): Eval | undefined {
    const token = peek();
    let arrow = at + 1;
    if (isSign('(')) {
      let open = 0;
      arrow = at;
      do {
        const t = tokens[arrow]!;
        if (t.type === 'end') return undefined;
        if (t.type === 'sign' && '([{'.includes(t.text)) open++;
        if (t.type === 'sign' && ')]}'.includes(t.text)) open--;
        arrow++;
      } while (open > 0);
    } else if (token.type !== 'name') {
      return undefined;
    }
    const sign = tokens[arrow];
    if (!sign || !isSign('=>', sign) || (sign.type === 'sign' && sign.newline)) return undefined;

    const names: string[] = [];
    const frame = { names, early: new Set<string>() as Set<string> | undefined };
    frames = [frame, ...frames];
    const before = size;
    const params: Array<{ bind: Bind; rest: boolean }> = [];
    /** Most parameters are: no pattern, no default, no `...`. */
    let plainNames = true;
    if (token.type === 'name') {
      at++;
      params.push({ bind: declare(token.text, names), rest: false });
    } else {
      at++;
      while (!skip(')')) {
        const rest = skip('...');
        plainNames &&= !rest && peek().type === 'name' && !isSign('=', tokens[at + 1]);
        params.push({ bind: rest ? pattern(names) : withDefault(names), rest });
        if (!isSign(')')) {
          if (rest) unexpected(')');
          expect(',');
        }
      }
    }
    expect('=>');
    if (names.some((name) => frame.early!.has(name))) refuse('a parameter before it has a value');
    frame.early = undefined;
    if (isSign('{')) refuse('an arrow function with a `{ }` body');
    const body = expression();
    frames = frames.slice(1);
    const price = size - before + params.length;

    return (outer) => {
      const run = (args: unknown[]): unknown => {
        charge(price);
        if (++calls > MAX_CALLS) refuse(`more than ${MAX_CALLS} functions inside each other`);
        const inner: Frame = [outer];
        if (plainNames) {
          for (let n = 0; n < names.length; n++) inner.push(args[n]);
        } else {
          for (let n = 0; n < names.length; n++) inner.push(UNSET);
          params.forEach(({ bind, rest }, n) => bind(inner, rest ? args.slice(n) : args[n]));
        }
        const out = body(inner);
        calls--;
        return out;
      };
      const closure = (...args: unknown[]): unknown => (running ? run(args) : withBudget(() => run(args)));
      closures.add(closure);
      return closure;
    };
  }

  function declare(name: string, names: string[]): Bind {
    plain(name);
    if (['true', 'false', 'null', 'new', 'typeof', 'in', 'instanceof'].includes(name)) {
      throw new SyntaxError(`\`${name}\` cannot be the name of a parameter`);
    }
    if (names.includes(name)) throw new SyntaxError(`two parameters are called \`${name}\``);
    if (names.length >= MAX_PARAMETERS) refuse(`more than ${MAX_PARAMETERS} parameters`);
    const slot = names.push(name);
    return (frame, value) => { frame[slot] = value; };
  }

  function withDefault(names: string[]): Bind {
    const bind = pattern(names);
    if (!skip('=')) return bind;
    const value = expression();
    return (frame, v) => bind(frame, v === undefined ? value(frame) : v);
  }

  function pattern(names: string[]): Bind {
    return nested(() => {
      if (skip('[')) return arrayPattern(names);
      if (skip('{')) return objectPattern(names);
      const token = peek();
      if (token.type !== 'name') unexpected();
      at++;
      if (isSign('[')) throw new SyntaxError('the names before `=>` must be plain names, and not the id of a cell');
      return declare(token.text, names);
    });
  }

  function arrayPattern(names: string[]): Bind {
    const binds: Array<{ bind?: Bind; rest: boolean }> = [];
    while (!skip(']')) {
      if (skip(',')) {
        binds.push({ rest: false });
        continue;
      }
      const rest = skip('...');
      binds.push({ bind: rest ? pattern(names) : withDefault(names), rest });
      if (!isSign(']')) {
        if (rest) unexpected(']');
        expect(',');
      }
    }
    return (frame, value) => {
      const list = Array.isArray(value) ? value : spread(value);
      binds.forEach(({ bind, rest }, n) => {
        if (rest) charge(list.length);
        bind?.(frame, rest ? [...list.slice(n)] : list[n]);
      });
    };
  }

  function objectPattern(names: string[]): Bind {
    const binds: Array<{ key: Eval; bind: Bind }> = [];
    let rest: Bind | undefined;
    while (!skip('}')) {
      if (skip('...')) {
        rest = pattern(names);
        if (!isSign('}')) unexpected('}');
        continue;
      }
      const { key, name } = propertyName();
      if (skip(':')) binds.push({ key, bind: withDefault(names) });
      else {
        if (name === undefined) unexpected(':');
        at--;
        binds.push({ key, bind: withDefault(names) });
      }
      if (!isSign('}')) expect(',');
    }
    return (frame, value) => {
      if (value === null || value === undefined) throw new TypeError(`Cannot destructure '${value}'`);
      const taken = binds.map(({ key, bind }) => {
        const k = toKey(key(frame));
        bind(frame, read(value, k));
        return k;
      });
      if (!rest) return;
      const others: Record<string, unknown> = { ...value as object };
      charge(Object.keys(others).length);
      for (const k of taken) delete others[k];
      rest(frame, others);
    };
  }

  const root = expression();
  if (isSign(',')) refuse('the comma operator');
  if (peek().type !== 'end') unexpected('the end');
  return root;
}

function cell(cells: any, id: unknown): unknown {
  if (typeof id !== 'string') weighObject(id);
  const key = String(id);
  return own(Object(cells), key) ? cells[key] : undefined;
}

const compiled = new Map<string, CompiledExpression>();

/**
 * Read an expression once, and get a function that works it out for a scope:
 *
 *   compileExpression('a + max(b, 1)')({ a: 1, b: 2, ...FORMULA_HELPERS }) // 3
 *
 * A name is looked up in the scope's own properties, then among the globals
 * above. `cells["any id"]` reads an own property of `scope.cells`, whatever
 * the id is.
 *
 * @throws UnsupportedFormulaError for what JavaScript has and formulas do not
 * @throws SyntaxError for what JavaScript does not have either
 */
export function compileExpression(source: string): CompiledExpression {
  let run = compiled.get(source);
  if (!run) {
    if (source.length > MAX_SOURCE) refuse(`more than ${MAX_SOURCE} characters`);
    const root = parse(source);
    run = (scope) => withBudget(() => root([undefined, scope]));
    if (compiled.size >= 1000) compiled.delete(compiled.keys().next().value!);
    compiled.set(source, run);
  }
  return run;
}

// =====================================================================
//  9. CELL IDS
// =====================================================================

/**
 * The pattern for "one of these cell ids, as a whole token": not part of a
 * longer identifier. `\b` would not do, because an id may begin or end with
 * a character that is not a word character. Longest first, so that
 * `compass.heading` wins over `compass`.
 */
function idPattern(ids: Iterable<string>, flags: string): RegExp {
  const alternatives = Array.from(ids)
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`(?<![A-Za-z0-9_])(?:${alternatives.join('|')})(?![A-Za-z0-9_])`, flags);
}

/**
 * Replace each known cell id in the expression with `cells["the.id"]`.
 *
 * One pass over the text, so a replacement is never itself rewritten.
 * Text inside quotes is left alone, and so is a property name after a
 * dot: with a cell called `row`, `caller.row` still means the caller's.
 * Regular expressions and comments are left alone too.
 */
export function rewriteIds(expr: string, knownIds: Iterable<string>, onId?: (id: string) => void): string {
  const id = idPattern(knownIds, 'y');
  const quoted = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/ys;
  const comment = /\/\*(?:.*?\*\/|.*)/ys;
  let out = '';
  /** The last three characters that are not spaces. */
  let before = '';
  let i = 0;
  // Open braces and templates around the current position. Inside a
  // template we copy text until `${`, then we are back in code.
  const open: Array<'{' | '`'> = [];

  const take = (re: RegExp): string | undefined => {
    re.lastIndex = i;
    return re.exec(expr)?.[0];
  };

  while (i < expr.length) {
    const ch = expr[i]!;
    let text = ch;
    let replacement: string | undefined;
    if (open.at(-1) === '`') {
      if (ch === '\\') text = expr.slice(i, i + 2);
      else if (ch === '`') open.pop();
      else if (expr.startsWith('${', i)) {
        text = '${';
        open.push('{');
      }
    } else if (ch === '`') open.push('`');
    else if (ch === '{') open.push('{');
    else if (ch === '}') open.pop();
    else if (ch === "'" || ch === '"') text = take(quoted) ?? ch;
    else if (ch === '/') text = take(comment) ?? (/[(,=:[!&|?{+\-*%<>~^]$|^$/.test(before) ? take(REGEX) : undefined) ?? ch;
    else if (!before.endsWith('.') || before.endsWith('...')) {
      const found = take(id);
      if (found) {
        text = found;
        replacement = `cells[${JSON.stringify(found)}]`;
        onId?.(found);
      }
    }
    const written = replacement ?? text;
    out += written;
    if (written.trim() !== '' && !written.startsWith('/*')) before = (before + written.trim()).slice(-3);
    i += text.length;
  }
  return out;
}

/** The known cell ids that a formula reads. */
export function referencedIds(expr: string, knownIds: Iterable<string>): Set<string> {
  const found = new Set<string>();
  rewriteIds(expr, knownIds, (id) => found.add(id));
  return found;
}

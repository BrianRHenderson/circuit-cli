import { z } from 'zod';
import { rewriteSpecial } from './asymmetric.js';
import { executionSchema } from './records.js';
import { ENGINE_ID_SOURCE } from './runner/types.js';

export interface Redaction {
  keys?: string[];
  secrets?: string[];
}

const tokens = [/\b(Bearer\s+|Basic\s+)[\w.~+/-]+=*/gi, /\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|AKIA[A-Z0-9]{16})\b/g];
/** Names whose value is a credential, as text spells them. */
const credentialNames =
  'password|passwd|(?:client[_-]?)?secret|(?:(?:access|id|refresh)[_-]?)?token|(?:x[_-]?)?api[_-]?key|' +
  'private[_-]?key|session[_-]?id|credentials?|(?:set[_-]?)?cookie';
/** Without quotes, a value after `authorization:` starts with its scheme, so `assignment` leaves that name out. */
const sensitiveNames = credentialNames + '|(?:proxy[_-]?)?authorization';
/** For the name of a property, without its `-` and `_`. */
const sensitive = new RegExp(`^(?:${sensitiveNames})$`, 'i');
/** `name=value` and `name: value`. A value in quotes can have spaces, so `quotedAssignments` masks it. */
const assignment = new RegExp(String.raw`\b((?:${credentialNames})\s*[:=]\s*)(?!\\*["'\x60])[^\s,;]+`, 'gi');

/**
 * Properties inside text, where the key rules can't see them: an assertion message with
 * `{ apiKey: 'a b' }`, or an error with `{"apiKey":"a b"}`. The quotes stay, so what is left is as readable
 * as it was, and a second redaction finds the same span. Without a closing quote, the rest of the line goes.
 * A `custom` name is whole: `order` isn't in `pre-order`, but `password` is in `db-password`.
 */
function quotedAssignments(names: string, custom = false) {
  const quote = String.raw`["'\x60]`;
  const quoted = String.raw`${quote}(?:${names})\\*${quote}`;
  const boundary = custom ? String.raw`(?<![\p{L}\p{N}_$.-])` : String.raw`(?<![\p{L}\p{N}_$])\$?`;
  const bare = boundary + '(?:' + names + ')';
  return [
    new RegExp(String.raw`((?:${quoted}|${bare})\s*[:=]\s*(?<slashes>\\*)(?<quote>${quote}))`, 'giu'),
    new RegExp(String.raw`(${quoted}\s*[:=]\s*)(?!\\*${quote})(?:\[REDACTED\]|[^\s,;}\]]+)`, 'giu'),
  ];
}
const textPatterns = [...tokens, assignment, ...quotedAssignments(sensitiveNames)];
const literal = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** Each literal backslash at the end of a value adds two slashes, or four inside another JSON string. */
function scanQuote(text: string, start: number, escapes: number, quote: string) {
  let lineEnd: number | undefined;
  let slashes = 0;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === '\n' || char === '\r') lineEnd ??= i;
    if (char === quote && slashes % (2 * (escapes + 1)) === escapes) return { close: i, lineEnd };
    slashes = char === '\\' ? slashes + 1 : 0;
  }
  return { close: -1, lineEnd };
}

function quoteEnd(text: string, prefix: RegExp, escapes: number, quote: string) {
  const { close, lineEnd } = scanQuote(text, prefix.lastIndex, escapes, quote);
  if (close < 0) return lineEnd ?? text.length;
  if (lineEnd !== undefined) {
    // A complete assignment inside a multiline credential belongs to it. If a later assignment
    // opens at the apparent closing quote or continues past it, let the next pass mask it separately.
    const lines = text.slice(lineEnd, close + 1);
    prefix.lastIndex = 0;
    for (let next; (next = prefix.exec(lines));) {
      const inner = scanQuote(lines, prefix.lastIndex, next.groups!.slashes!.length, next.groups!.quote!);
      if (inner.close < 0) return lineEnd;
      prefix.lastIndex = inner.close + 1;
    }
  }
  return close - escapes;
}

// KMP retains the longest matching prefix after each hit, including overlapping hits.
function compileLiteral(secret: string) {
  const prefixes = new Uint32Array(secret.length);
  function advance(length: number, char: string) {
    while (length && secret[length] !== char) length = prefixes[length - 1]!;
    return secret[length] === char ? length + 1 : 0;
  }
  for (let i = 1; i < secret.length; i++) prefixes[i] = advance(prefixes[i - 1]!, secret[i]!);

  return (text: string, mark: (start: number, end: number) => void) => {
    if (text.length < secret.length) return;
    let length = 0;
    for (let i = 0; i < text.length; i++) {
      length = advance(length, text[i]!);
      if (length === secret.length) {
        mark(i + 1 - length, i + 1);
        length = prefixes[length - 1]!;
      }
    }
  };
}

function mask(value: string, secrets: ReturnType<typeof compileLiteral>[], patterns: readonly RegExp[] = []) {
  // Accumulate interval boundaries on the original text, even for overlapping matches.
  let changes: Int32Array | undefined;
  function mark(start: number, end: number) {
    changes ??= new Int32Array(value.length + 1);
    changes[start]!++;
    changes[end]!--;
  }
  for (const match of secrets) match(value, mark);
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    for (let match; (match = pattern.exec(value));) {
      const start = match.index + (match[1]?.length ?? 0);
      // Quoted assignments match the prefix only. Skip the value before looking for another assignment.
      if (match.groups?.quote)
        pattern.lastIndex = quoteEnd(value, pattern, match.groups.slashes!.length, match.groups.quote);
      mark(start, pattern.lastIndex);
    }
  }
  if (!changes) return value;
  let depth = 0,
    end = 0,
    result = '';
  for (let i = 0; i < changes.length; i++) {
    const delta = changes[i]!;
    if (!delta) continue;
    if (!depth) result += value.slice(end, i) + '[REDACTED]';
    depth += delta;
    if (!depth) end = i;
  }
  return result + value.slice(end);
}

type Policy = 'dynamic' | 'fixed' | 'constant' | 'report' | ((value: object, key: string) => Policy);

export function redactionPolicy(schema: z.ZodType): Policy {
  if (schema.meta()?.redaction === 'dynamic') return 'dynamic';
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable)
    return redactionPolicy(schema.unwrap() as z.ZodType);
  if (schema instanceof z.ZodArray) {
    const element = redactionPolicy(schema.element as z.ZodType);
    return () => element;
  }
  if (schema instanceof z.ZodObject) {
    const fields = new Map<string, Policy>();
    for (const [key, child] of Object.entries(schema.shape)) fields.set(key, redactionPolicy(child as z.ZodType));
    return (_, key) => fields.get(key) ?? 'dynamic';
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const variants = new Map<unknown, Policy>();
    for (const option of schema.options) {
      if (!(option instanceof z.ZodObject) || !(option.shape.type instanceof z.ZodLiteral))
        throw Error('Expected a literal event or response type.');
      const policy = redactionPolicy(option);
      for (const type of option.shape.type.values) variants.set(type, policy);
    }
    return (value, key) => {
      const variant = variants.get('type' in value ? value.type : undefined);
      if (typeof variant !== 'function') throw Error('Unknown evidence variant.');
      return variant(value, key);
    };
  }
  if (schema instanceof z.ZodUnion) {
    if (schema.options.every((option) => redactionPolicy(option as z.ZodType) === 'fixed')) return 'fixed';
  }
  if (schema.type === 'enum' || schema.type === 'literal') return 'constant';
  if (['string', 'number', 'boolean'].includes(schema.type)) return 'fixed';
  throw Error('Missing redaction policy for ' + schema.type);
}

const executionPolicy = redactionPolicy(executionSchema);
const recordsPolicy: Policy = () => executionPolicy;

// These are protocol values consumed by JUnit, rerun and the saved report reader.
// The same fields inside user data (including matcher values) still get masked.
const reportConstants = new Map<string, readonly string[]>([
  ['verdict', ['pass', 'fail', 'error', 'inconclusive', 'skip']],
  ['idSource', ['stable', ENGINE_ID_SOURCE]],
  ['status', ['overturned', 'upheld', 'skipped']],
  ['reason', ['budget']],
  ['stage', ['model-call']],
  ['kind', ['rejected', 'connection', 'timeout', 'unknown']],
]);

function childPolicy(policy: Policy, value: object, key: string, child?: unknown): Policy {
  if (typeof policy === 'function') return policy(value, key);
  if (policy !== 'report') return policy;
  if (key === 'records') return recordsPolicy;
  if (key === 'expected' || key === 'actual' || key === 'value') return 'dynamic';
  if (typeof child === 'string' && reportConstants.get(key)?.includes(child)) return 'constant';
  return 'report';
}

/** Whether redaction replaced something in a value, or in a key. Two such values may be equal without being the same. */
export function hasMask(value: unknown): boolean {
  return typeof value === 'string'
    ? value.includes('[REDACTED]')
    : !!value &&
        typeof value === 'object' &&
        Object.entries(value).some(([key, item]) => hasMask(key) || hasMask(item));
}

export function redact(value: unknown, options?: Redaction) {
  return traverse(value, options, 'dynamic');
}

export function redactExecution(value: unknown, options?: Redaction) {
  return traverse(value, options, executionPolicy);
}

export function redactRecord(value: unknown, options?: Redaction) {
  return traverse(value, options, 'report');
}

/** A matcher with what it holds redacted, ready to be turned into text, where key rules can't see. */
export function redactMatcher(matcher: object, options?: Redaction) {
  return traverse(matcher, options, 'dynamic', rewriteSpecial);
}

// In valid JSON each colon outside a string introduces one member. JSON.parse drops
// earlier duplicate members, even when one spelling of the name uses Unicode escapes.
function memberCount(json: string) {
  let count = 0,
    quoted = false;
  for (let i = 0; i < json.length; i++) {
    if (json[i] === '\\') i++;
    else if (json[i] === '"') quoted = !quoted;
    else if (!quoted && json[i] === ':') count++;
  }
  return count;
}

// A rewrite can destroy a match that crossed a delimiter, leaving its other half visible.
// Each literal reports hits in order, so even overlapping hits need only one scan of the JSON.
function spansJsonSyntax(json: string, secrets: ReturnType<typeof compileLiteral>[]) {
  return secrets.some((match) => {
    let cursor = 0,
      lastSyntax = -1,
      quoted = false,
      found = false;
    match(json, (start, end) => {
      while (cursor < end) {
        const char = json[cursor]!;
        if (char === '\\') {
          cursor += 2;
          continue;
        }
        if (char === '"') {
          quoted = !quoted;
          lastSyntax = cursor;
        } else if (!quoted && /[{}[\],:\s]/.test(char)) lastSyntax = cursor;
        cursor++;
      }
      if (lastSyntax >= start) found = true;
    });
    return found;
  });
}

function traverse(value: unknown, options: Redaction = {}, root: Policy, special?: typeof rewriteSpecial) {
  const keys = new Set(options.keys?.map((k) => k.toLowerCase()));
  const secrets = [...new Set(options.secrets?.filter(Boolean))].map(compileLiteral);
  const names = [...keys].filter(Boolean).map(literal);
  const patterns = names.length ? [...textPatterns, ...quotedAssignments(names.join('|'), true)] : textPatterns;
  const active = new WeakSet<object>();
  // SDKs encode tool inputs and outputs as JSON strings. Only rewrite when masking
  // is necessary, so unchanged payloads keep their original whitespace and ordering.
  let encodedDepth = 0;
  const hasSecret = (text: string) => mask(text, secrets) !== text;
  function maskText(value: string): string {
    const start = value.trimStart()[0];
    if (start !== '[' && start !== '{') return mask(value, secrets, patterns);
    if (encodedDepth >= 8) return '[REDACTED]';
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return mask(value, secrets, patterns);
    }
    encodedDepth++;
    try {
      const canonical = JSON.stringify(parsed);
      if (memberCount(value) !== memberCount(canonical)) return '[REDACTED]';
      const safe = JSON.stringify(visit(parsed, 'dynamic'));
      const result = safe === canonical ? value : safe;
      // A remaining literal can span JSON syntax or match an escape. Never splice the serialized document.
      return hasSecret(result) || (result !== value && spansJsonSyntax(value, secrets))
        ? JSON.stringify('[REDACTED]')
        : result;
    } finally {
      encodedDepth--;
    }
  }
  function visit(v: unknown, policy: Policy): unknown {
    if (typeof v === 'string') return policy === 'constant' ? v : maskText(v);
    if (v === null || typeof v !== 'object')
      return encodedDepth && secrets.length && hasSecret(String(v)) ? '[REDACTED]' : v;
    if (active.has(v)) throw Error('Cannot redact circular evidence.');
    active.add(v);
    const handled = special?.(v, (inner) => visit(inner, policy));
    const result = handled ? handled.value : walk(v, policy);
    active.delete(v);
    return result;
  }
  function walk(v: object, policy: Policy) {
    if (Array.isArray(v)) return v.map((item) => visit(item, childPolicy(policy, v, '')));
    const entries: [string, unknown][] = [];
    const seen = new Set<string>();
    for (const [key, child] of Object.entries(v)) {
      const safeKey = policy === 'dynamic' ? mask(key, secrets, encodedDepth ? patterns : []) : key;
      if (seen.has(safeKey)) throw Error('Redaction would merge object keys.');
      seen.add(safeKey);
      entries.push([
        safeKey,
        keys.has(key.toLowerCase()) || sensitive.test(key.replace(/[-_]/g, ''))
          ? '[REDACTED]'
          : visit(child, childPolicy(policy, v, key, child)),
      ]);
    }
    return Object.fromEntries(entries);
  }
  return visit(value, root);
}

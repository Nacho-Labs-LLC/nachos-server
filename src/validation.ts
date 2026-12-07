export class InputError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); }
}

// String limits are JS UTF-16 code units; the transport independently caps bytes.
export const LIMITS = Object.freeze({ requestBytes: 262144, key: 256, title: 512, summary: 4096,
  category: 128, body: 131072, query: 2048, page: 100, search: 100 });

export function object(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('expected an object');
  const result = value as Record<string, unknown>;
  if (Object.keys(result).some((key) => !allowed.includes(key))) throw new InputError('unknown field');
  return result;
}

export function text(value: unknown, name: keyof typeof LIMITS, nonempty = false): string {
  if (typeof value !== 'string' || value.length > LIMITS[name] || value.includes('\0') || (nonempty && !value.trim())) {
    throw new InputError(`invalid ${name} (maximum ${LIMITS[name]} characters)`);
  }
  return value;
}

export function visibility(value: unknown): 'private' | 'team' | 'common' {
  if (value !== 'private' && value !== 'team' && value !== 'common') throw new InputError('visibility must be private, team, or common');
  return value;
}

export function integer(value: unknown, max: number, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string' && !/^[1-9][0-9]*$/.test(value)) throw new InputError('limit must be a positive integer');
  const n = typeof value === 'string' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > max) throw new InputError(`limit must be 1..${max}`);
  return n;
}

export function putInput(value: unknown) {
  const obj = object(value, ['key', 'title', 'summary', 'category', 'body', 'visibility']);
  return { key: text(obj.key, 'key', true), title: text(obj.title, 'title', true),
    summary: text(obj.summary, 'summary'), category: text(obj.category, 'category'), body: text(obj.body, 'body'),
    ...(obj.visibility === undefined ? {} : { visibility: visibility(obj.visibility) }) };
}

import { SESSION_STATUSES, TASK_STATUSES, TASK_TYPES } from './types';

export class ValidationError extends Error {
  constructor(public readonly field: string, message: string) {
    super(`${field}: ${message}`);
  }
}

type Obj = Record<string, unknown>;

export function asObject(input: unknown): Obj {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new ValidationError('body', 'expected a JSON object');
  }
  return input as Obj;
}

/**
 * Field readers. Each returns `undefined` when the key is absent (so PATCH can tell
 * "not provided" from "set to null"), `null` when explicitly null/empty, or the value.
 */
export const read = {
  string(o: Obj, key: string, opts: { required?: boolean; max?: number } = {}): string | null | undefined {
    const v = o[key];
    if (v === undefined) {
      if (opts.required) throw new ValidationError(key, 'is required');
      return undefined;
    }
    if (v === null || v === '') {
      if (opts.required) throw new ValidationError(key, 'must not be empty');
      return null;
    }
    if (typeof v !== 'string') throw new ValidationError(key, 'must be a string');
    const s = v.trim();
    if (opts.required && !s) throw new ValidationError(key, 'must not be empty');
    if (opts.max && s.length > opts.max) throw new ValidationError(key, `must be at most ${opts.max} characters`);
    return s || null;
  },

  int(o: Obj, key: string, opts: { min?: number; max?: number } = {}): number | null | undefined {
    const v = o[key];
    if (v === undefined) return undefined;
    if (v === null || v === '') return null;
    if (typeof v !== 'number' || !Number.isInteger(v)) throw new ValidationError(key, 'must be an integer');
    if (opts.min !== undefined && v < opts.min) throw new ValidationError(key, `must be ≥ ${opts.min}`);
    if (opts.max !== undefined && v > opts.max) throw new ValidationError(key, `must be ≤ ${opts.max}`);
    return v;
  },

  instant(o: Obj, key: string, opts: { required?: boolean } = {}): string | null | undefined {
    const v = read.string(o, key, opts);
    if (v === undefined || v === null) return v;
    const d = new Date(v);
    // Require an explicit offset or Z so the instant is unambiguous.
    if (Number.isNaN(d.getTime()) || !/(Z|[+-]\d{2}:\d{2})$/.test(v)) {
      throw new ValidationError(key, 'must be an ISO-8601 instant with timezone');
    }
    return d.toISOString();
  },

  localDate(o: Obj, key: string, opts: { required?: boolean } = {}): string | null | undefined {
    const v = read.string(o, key, opts);
    if (v === undefined || v === null) return v;
    if (!isLocalDate(v)) throw new ValidationError(key, 'must be YYYY-MM-DD');
    return v;
  },

  localTime(o: Obj, key: string): string | null | undefined {
    const v = read.string(o, key);
    if (v === undefined || v === null) return v;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new ValidationError(key, 'must be HH:MM');
    return v;
  },

  url(o: Obj, key: string): string | null | undefined {
    const v = read.string(o, key, { max: 2048 });
    if (v === undefined || v === null) return v;
    let u: URL;
    try {
      u = new URL(v);
    } catch {
      throw new ValidationError(key, 'must be a valid URL');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ValidationError(key, 'must be http(s)');
    return u.toString();
  },

  oneOf<T extends string>(o: Obj, key: string, values: readonly T[], opts: { required?: boolean } = {}): T | undefined {
    const v = o[key];
    if (v === undefined || v === null) {
      if (opts.required) throw new ValidationError(key, 'is required');
      return undefined;
    }
    if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) {
      throw new ValidationError(key, `must be one of ${values.join(', ')}`);
    }
    return v as T;
  },

  color(o: Obj, key: string): string | undefined {
    const v = o[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new ValidationError(key, 'must be #RRGGBB');
    return v.toLowerCase();
  },
};

export function isLocalDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export const taskType = (o: Obj, required = false) => read.oneOf(o, 'type', TASK_TYPES, { required });
export const taskStatus = (o: Obj) => read.oneOf(o, 'status', TASK_STATUSES);
export const sessionStatus = (o: Obj) => read.oneOf(o, 'status', SESSION_STATUSES);

/** Removes keys whose value is undefined (i.e. not provided). */
export function defined<T extends Obj>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

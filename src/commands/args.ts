import { UsageError } from '../util/errors.js';

export type FlagType = 'boolean' | 'string';

export interface FlagSpec {
  type: FlagType;
  alias?: string;
  multiple?: boolean;
  description?: string;
}

export type FlagValue = string | boolean | string[] | undefined;

export interface ParsedFlags {
  positionals: string[];
  values: Map<string, FlagValue>;
}

export interface ParseOptions {
  /** Stop parsing flags after the first positional (useful for `logs <run>`). */
  stopAtPositional?: boolean;
}

/**
 * Small flag parser: supports `--flag`, `--flag=value`, `--flag value`,
 * aliases, repeated flags, and `--` as an end-of-flags marker. Unknown flags
 * are usage errors.
 */
export function parseFlags(argv: string[], spec: Record<string, FlagSpec>, options: ParseOptions = {}): ParsedFlags {
  const aliases = new Map<string, string>();
  for (const [name, definition] of Object.entries(spec)) {
    if (definition.alias) aliases.set(definition.alias, name);
  }

  const values = new Map<string, FlagValue>();
  const positionals: string[] = [];
  let sawPositional = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      sawPositional = true;
      continue;
    }
    if (options.stopAtPositional && sawPositional) {
      positionals.push(...argv.slice(index));
      break;
    }

    let name: string;
    let inlineValue: string | undefined;
    if (token.startsWith('--')) {
      const separator = token.indexOf('=');
      name = separator === -1 ? token.slice(2) : token.slice(2, separator);
      inlineValue = separator === -1 ? undefined : token.slice(separator + 1);
    } else {
      const short = token.slice(1);
      if (short.length !== 1) {
        throw new UsageError(`unknown flag "${token}"`);
      }
      const resolved = aliases.get(short);
      if (!resolved) throw new UsageError(`unknown flag "-${short}"`);
      name = resolved;
    }

    const definition = spec[name];
    if (!definition) throw new UsageError(`unknown flag "--${name}"`);

    if (definition.type === 'boolean') {
      if (inlineValue !== undefined) throw new UsageError(`flag "--${name}" does not take a value`);
      values.set(name, true);
      continue;
    }

    let value = inlineValue;
    if (value === undefined) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new UsageError(`flag "--${name}" requires a value`);
      }
      value = next;
      index += 1;
    }
    if (definition.multiple) {
      const existing = values.get(name);
      const list = Array.isArray(existing) ? existing : [];
      list.push(value);
      values.set(name, list);
    } else {
      values.set(name, value);
    }
  }

  return { positionals, values };
}

export function stringFlag(parsed: ParsedFlags, name: string): string | undefined {
  const value = parsed.values.get(name);
  return typeof value === 'string' ? value : undefined;
}

export function booleanFlag(parsed: ParsedFlags, name: string): boolean {
  return parsed.values.get(name) === true;
}

export function numberFlag(parsed: ParsedFlags, name: string): number | undefined {
  const value = stringFlag(parsed, name);
  if (value === undefined) return undefined;
  const parsedNumber = Number(value);
  if (!Number.isFinite(parsedNumber)) throw new UsageError(`flag "--${name}" must be a number`);
  return parsedNumber;
}

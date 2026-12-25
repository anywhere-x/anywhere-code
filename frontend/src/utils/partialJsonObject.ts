/**
 * Partial JSON object parsing: extract stable leaf fields from the visible prefix of streaming
 * argument text.
 *
 * The engine only appends raw argument text to `arguments_text` in batches; field-level display
 * (Edit/Write's `file_path`, `old_string`, `content` and so on) is derived by these frontend pure
 * functions after folding, with the same semantics as the backend's older parser:
 *
 * * the `complete` flag is correct at any split point (a closing quote means the field is complete;
 *   a truncated string has `complete=false` and carries the decoded prefix value);
 * * an incomplete key never exposes an unowned value (`fields` stays empty);
 * * object/array values enter `value` only after the closing bracket (the `complete` / `value`
 *   double gate);
 * * escapes, unicode, nested objects and array paths (paths containing array indices) are all
 *   supported.
 *
 * Zero third-party dependencies, zero side effects: a crash or malformed input only leaves the
 * result incomplete, it never throws.
 */

export type JsonPathPart = string | number;

export type JsonValueKind =
  | "string"
  | "number"
  | "boolean"
  | "null"
  | "object"
  | "array";

export interface JsonFieldPrefix {
  path: JsonPathPart[];
  value: unknown;
  value_kind: JsonValueKind;
  complete: boolean;
}

export interface PartialJsonObject {
  fields: JsonFieldPrefix[];
  complete: boolean;
  value: Record<string, unknown> | null;
}

const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

const PRIMITIVE_TERMINATORS = new Set([",", "]", "}", " ", "\t", "\r", "\n"]);

function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function decodePrefix(raw: string): string {
  let out = "";
  let index = 0;
  while (index < raw.length) {
    const char = raw[index];
    if (char !== "\\") {
      out += char;
      index += 1;
      continue;
    }
    if (index + 1 >= raw.length) break;
    const escape = raw[index + 1];
    if (escape in SIMPLE_ESCAPES) {
      out += SIMPLE_ESCAPES[escape];
      index += 2;
      continue;
    }
    if (escape === "u") {
      const digits = raw.slice(index + 2, index + 6);
      if (digits.length < 4 || !/^[0-9a-fA-F]{4}$/.test(digits)) {
        out += raw.slice(index);
        break;
      }
      const codepoint = parseInt(digits, 16);
      if (codepoint >= 0xd800 && codepoint <= 0xdfff) {
        // Lone surrogate: keep the raw text (JSON cannot express it on its own either).
        out += raw.slice(index, index + 6);
      } else {
        out += String.fromCodePoint(codepoint);
      }
      index += 6;
      continue;
    }
    out += escape;
    index += 2;
  }
  return out;
}

class PrefixParser {
  private readonly text: string;
  private readonly length: number;
  readonly fields: JsonFieldPrefix[] = [];

  constructor(text: string) {
    this.text = text;
    this.length = text.length;
  }

  parse(): PartialJsonObject {
    let index = this.skip(0);
    const [value, end, complete] = this.value(index, []);
    index = this.skip(end);
    const documentComplete =
      complete && index === this.length && isPlainObject(value);
    return {
      fields: this.fields,
      complete: documentComplete,
      value: documentComplete ? (toObject(value) as Record<string, unknown>) : null,
    };
  }

  private skip(index: number): number {
    let cursor = index;
    while (cursor < this.length && isWhitespace(this.text[cursor])) cursor += 1;
    return cursor;
  }

  private value(
    index: number,
    path: JsonPathPart[],
  ): [unknown, number, boolean] {
    const start = this.skip(index);
    if (start >= this.length) return [null, start, false];
    const marker = this.text[start];
    if (marker === "{") return this.object(start, path);
    if (marker === "[") return this.array(start, path);
    if (marker === '"') {
      const [text, end, complete] = this.string(start);
      if (path.length > 0) {
        this.fields.push({
          path: [...path],
          value: text,
          value_kind: "string",
          complete,
        });
      }
      return [text, end, complete];
    }
    return this.primitive(start, path);
  }

  private object(
    index: number,
    path: JsonPathPart[],
  ): [Record<string, unknown>, number, boolean] {
    const result: Record<string, unknown> = {};
    let cursor = this.skip(index + 1);
    if (cursor < this.length && this.text[cursor] === "}") {
      if (path.length > 0) {
        this.fields.push({
          path: [...path],
          value: {},
          value_kind: "object",
          complete: true,
        });
      }
      return [result, cursor + 1, true];
    }
    while (cursor < this.length) {
      if (this.text[cursor] !== '"') return [result, cursor, false];
      const [key, afterKey, keyComplete] = this.string(cursor);
      if (!keyComplete) return [result, afterKey, false];
      cursor = this.skip(afterKey);
      if (cursor >= this.length || this.text[cursor] !== ":") {
        return [result, cursor, false];
      }
      const [child, afterChild, childComplete] = this.value(cursor + 1, [
        ...path,
        key,
      ]);
      if (childComplete) result[key] = child;
      if (!childComplete) return [result, afterChild, false];
      cursor = this.skip(afterChild);
      if (cursor >= this.length) return [result, cursor, false];
      if (this.text[cursor] === "}") return [result, cursor + 1, true];
      if (this.text[cursor] !== ",") return [result, cursor, false];
      cursor = this.skip(cursor + 1);
    }
    return [result, cursor, false];
  }

  private array(
    index: number,
    path: JsonPathPart[],
  ): [unknown[], number, boolean] {
    const result: unknown[] = [];
    let cursor = this.skip(index + 1);
    if (cursor < this.length && this.text[cursor] === "]") {
      if (path.length > 0) {
        this.fields.push({
          path: [...path],
          value: [],
          value_kind: "array",
          complete: true,
        });
      }
      return [result, cursor + 1, true];
    }
    let itemIndex = 0;
    while (cursor < this.length) {
      const [child, afterChild, childComplete] = this.value(cursor, [
        ...path,
        itemIndex,
      ]);
      if (childComplete) result.push(child);
      if (!childComplete) return [result, afterChild, false];
      cursor = this.skip(afterChild);
      if (cursor >= this.length) return [result, cursor, false];
      if (this.text[cursor] === "]") return [result, cursor + 1, true];
      if (this.text[cursor] !== ",") return [result, cursor, false];
      itemIndex += 1;
      cursor = this.skip(cursor + 1);
    }
    return [result, cursor, false];
  }

  private string(index: number): [string, number, boolean] {
    const start = index + 1;
    let cursor = start;
    let escaped = false;
    while (cursor < this.length) {
      const char = this.text[cursor];
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        const raw = this.text.slice(start, cursor);
        try {
          return [JSON.parse(`"${raw}"`) as string, cursor + 1, true];
        } catch {
          return [decodePrefix(raw), cursor + 1, false];
        }
      }
      cursor += 1;
    }
    return [decodePrefix(this.text.slice(start)), this.length, false];
  }

  private primitive(
    index: number,
    path: JsonPathPart[],
  ): [unknown, number, boolean] {
    const start = index;
    let cursor = index;
    while (
      cursor < this.length &&
      !PRIMITIVE_TERMINATORS.has(this.text[cursor])
    ) {
      cursor += 1;
    }
    const token = this.text.slice(start, cursor);
    let complete = cursor < this.length;
    let value: unknown = token;
    let kind: JsonValueKind = "number";
    if (complete) {
      try {
        value = JSON.parse(token);
      } catch {
        complete = false;
      }
    }
    if (value === null) kind = "null";
    else if (typeof value === "boolean") kind = "boolean";
    if (path.length > 0 && token) {
      this.fields.push({
        path: [...path],
        value,
        value_kind: kind,
        complete,
      });
    }
    return [value, cursor, complete];
  }
}

function isPlainObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toObject(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>;
}

export function parsePartialJsonObject(text: string): PartialJsonObject {
  return new PrefixParser(text || "").parse();
}

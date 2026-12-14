/**
 * .env 읽기·쓰기 규칙(순수) — 비밀값 전달이 쓴다. ★오류 문구에는 이름·줄 번호만 — 값은 한 글자도 싣지 않는다.
 *
 * 다루는 줄: `KEY=VALUE` 한 줄(앞의 `export ` 허용). 값은 셋 중 하나 —
 *   맨 값     `#`·따옴표·백틱·공백이 없는 글(앞뒤 공백은 지운다)
 *   '…'      안에 ' 가 없는 글 그대로(셸·dotenv·docker 모두 글자 그대로 읽는다)
 *   "…"      안에 " · \ 가 없는 글 그대로
 * 여러 줄 값·이스케이프·변수 치환·줄 끝 주석은 다루지 않는다 — 읽는 도구마다 뜻이 달라 «다른 값이 조용히 건너가는» 길이 된다.
 * ★여러 줄 대입(닫히지 않은 따옴표)이 «어느 줄에든» 있는 파일은 통째로 거절한다 — 그 안의 `KEY=` 를 따로 읽거나 그 안에 쓰지 않게(리뷰 r1 P0-3).
 *   읽기·요청 전 검사·병합이 모두 {@link assertSingleLineAssignments} 하나로 판정한다.
 * ★글은 UTF-8 만 — 엄격하게 풀고({@link decodeEnvBytes}) 아니면 거절한다(다시 쓸 때 원래 바이트를 잃지 않게 · 리뷰 r1 P0-4).
 * 쓰기는 같은 규칙으로 되읽히는 가장 단순한 꼴을 고른다(맨 값 → '…' → "…"). 그 어느 것도 안 되면 거절.
 */

export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LINE_KEY = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const PLAIN_SAFE = /^[A-Za-z0-9_\-.:/@+=,%]*$/;

export class EnvFileError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** 파일 글에서 요청한 이름의 값만 읽는다 — 없음·두 번·모호한 값이면 거절(이름·줄 번호만). */
export function readEnvValues(text: string, keys: readonly string[], label: string): Record<string, string> {
  assertSingleLineAssignments(text, label);
  const found = new Map<string, { line: number; value: string }>();
  text.split(/\r?\n/).forEach((line, index) => {
    const match = LINE_KEY.exec(line);
    const key = match?.[2];
    if (!match || key === undefined || !keys.includes(key)) return;
    const previous = found.get(key);
    if (previous) {
      throw new EnvFileError("ENV_DUPLICATE_KEY", `${key} appears twice in ${label} (lines ${previous.line} and ${index + 1}) — keep one.`);
    }
    const value = parseValue(line.slice(match[0].length).trim());
    if (value === undefined) {
      throw new EnvFileError("ENV_VALUE_UNSUPPORTED", `${label} line ${index + 1}: the value of ${key} is not a plain, '…' or "…" single-line value `
        + "(no #, escapes, inner quotes or line breaks).");
    }
    found.set(key, { line: index + 1, value });
  });
  const missing = keys.filter((key) => !found.has(key));
  if (missing.length > 0) {
    throw new EnvFileError("ENV_KEY_MISSING", `${missing.join(", ")} not found in ${label}.`);
  }
  return Object.fromEntries(keys.map((key) => [key, found.get(key)?.value ?? ""]));
}

/** 이미 있는 이름이면 overwrite 일 때만 통과 — 요청 전(빨리 거절)과 쓰기 직전({@link mergeEnv})이 같은 판정을 쓴다. */
export function assertEnvWritable(text: string, keys: readonly string[], options: { overwrite: boolean; label: string }): void {
  assertSingleLineAssignments(text, options.label);
  const present = envKeysIn(text);
  const clashing = keys.filter((key) => present.has(key));
  if (clashing.length > 0 && !options.overwrite) {
    throw new EnvFileError("ENV_KEY_EXISTS", `${clashing.join(", ")} already set in ${options.label} — add --overwrite to replace.`);
  }
}

/** 파일 바이트 → 글 — UTF-8 이 아니면 거절(이름·경로만). */
export function decodeEnvBytes(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new EnvFileError("ENV_NOT_UTF8", `${label} is not UTF-8 text — it was left unchanged.`);
  }
}

/** 따옴표로 시작한 값이 그 줄에서 닫히지 않는 대입문(여러 줄 값)이 있으면 거절 — 줄 번호만. */
export function assertSingleLineAssignments(text: string, label: string): void {
  text.split(/\r?\n/).forEach((line, index) => {
    const match = LINE_KEY.exec(line);
    if (!match) return;
    const raw = line.slice(match[0].length).trimStart();
    const quote = raw[0];
    if (quote !== "'" && quote !== "\"" && quote !== "`") return;
    const rest = raw.slice(1);
    const closed = quote === "\"" ? /(^|[^\\])"/.test(rest) : rest.includes(quote);
    if (!closed) {
      throw new EnvFileError("ENV_MULTILINE", `${label} line ${index + 1}: a quoted value continues onto the next line — multi-line values are not supported.`);
    }
  });
}

function envKeysIn(text: string): Set<string> {
  const keys = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const key = LINE_KEY.exec(line)?.[2];
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

/** `KEY=…` 한 줄 — {@link readEnvValues} 가 같은 값으로 되읽는 꼴. 쓸 수 없는 값이면 거절(이름만). */
export function envLine(key: string, value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new EnvFileError("ENV_VALUE_UNSUPPORTED", `The value of ${key} has a line break — it cannot be written as one .env line.`);
  }
  if (PLAIN_SAFE.test(value)) return `${key}=${value}`;
  if (!value.includes("'")) return `${key}='${value}'`;
  if (!/["\\$`]/.test(value)) return `${key}="${value}"`;
  throw new EnvFileError("ENV_VALUE_UNSUPPORTED", `The value of ${key} has both quote kinds — it cannot be written safely as one .env line.`);
}

/**
 * 기존 글에 값을 넣은 새 글 — 없는 이름은 끝에 붙이고, 있는 이름은 overwrite 일 때만 첫 줄을 바꾸고 뒤의 같은 이름 줄은 지운다.
 * 줄 끝은 기존 파일을 따른다(CRLF 면 CRLF).
 */
export function mergeEnv(text: string, values: Readonly<Record<string, string>>, options: { overwrite: boolean; label: string }): string {
  const names = Object.keys(values);
  assertEnvWritable(text, names, options);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text === "" ? [] : text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  // 같은 이름 줄 중 하나라도 export 였으면 합친 한 줄도 export 로 둔다(자식 프로세스가 값을 받게 · 리뷰 r1 P0-6).
  const exported = new Set<string>();
  for (const line of lines) {
    const match = LINE_KEY.exec(line);
    if (match?.[1] && match[2] !== undefined) exported.add(match[2]);
  }
  const written = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const key = LINE_KEY.exec(line)?.[2];
    if (key === undefined || !(key in values)) {
      out.push(line);
    } else if (!written.has(key)) {
      out.push(`${exported.has(key) ? "export " : ""}${envLine(key, values[key] ?? "")}`);
      written.add(key);
    }
  }
  for (const key of names) {
    if (!written.has(key)) out.push(envLine(key, values[key] ?? ""));
  }
  return `${out.join(eol)}${eol}`;
}

function parseValue(raw: string): string | undefined {
  const quote = raw[0];
  if (quote === "'" || quote === "\"") {
    const inner = raw.slice(1, -1);
    const closed = raw.length >= 2 && raw.endsWith(quote) && !inner.includes(quote);
    return closed && (quote === "'" || !inner.includes("\\")) ? inner : undefined;
  }
  return /[#'"`\s]/.test(raw) ? undefined : raw;
}

/**
 * .env 읽기·쓰기 규칙(순수) — 비밀값 전달이 쓴다. ★오류 문구에는 이름·줄 번호만 — 값은 한 글자도 싣지 않는다.
 *
 * ★화이트리스트(리뷰 r2 P0-3): 빈 줄·`#` 주석 줄을 빼면 ★모든 줄이 아래 한 줄 문법에 맞아야 한다. 하나라도 안 맞으면 파일 전체를
 * 송신·요청 전에 거절한다(줄 번호만). 여러 줄 값·이스케이프·변수 치환·줄 끝 주석·`=` 앞뒤 공백·이름 규칙 밖 키는 모두 «안 맞음»이다 —
 * 읽는 도구마다 뜻이 달라 «다른 값이 조용히 건너가는» 길이 되기 때문이다.
 *
 *   `^(export )?KEY=VALUE$`   KEY = [A-Za-z_][A-Za-z0-9_]*
 *   VALUE  맨 값   공백·`#`·따옴표·백틱·역슬래시가 없는 글(셸에서 줄 끝 `\` 는 다음 줄을 앞 값에 붙인다 · 리뷰 r3 P0-4)
 *          '…'    안에 ' 가 없는 글 그대로
 *          "…"    안에 " · \ 가 없는 글 그대로
 *
 * 글은 UTF-8 만 — 엄격하게 풀고 NUL 이 하나라도 있으면 거절한다(UTF-16 등 · 리뷰 r1 P0-4 · r2 P0-4). 선두 U+FEFF 는 지우지 않는다
 * (값의 첫 글자일 수 있다 · r2 P0-5). 파일 맨 앞 BOM 은 파일의 것이라 문법 검사에서 떼고, 다시 쓸 때 그대로 붙인다.
 * 쓰기는 같은 문법으로 되읽히는 가장 단순한 꼴을 고른다(맨 값 → '…' → "…"). 그 어느 것도 안 되면 거절.
 */

export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ASSIGNMENT = /^(export )?([A-Za-z_][A-Za-z0-9_]*)=([^\s#'"`\\]*|'[^']*'|"[^"\\]*")$/;
const IGNORABLE = /^\s*(#.*)?$/;
const PLAIN_SAFE = /^[A-Za-z0-9_\-.:/@+=,%]*$/;
const BOM = "\uFEFF";

export class EnvFileError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

interface Assignment {
  line: number;
  exported: boolean;
  key: string;
  value: string;
}

/** 바이트 → 글 — UTF-8 이 아니거나 NUL 이 있으면 거절(이름·경로만). 선두 U+FEFF 는 남긴다. */
export function decodeEnvBytes(bytes: Uint8Array, label: string): string {
  try {
    if (bytes.includes(0)) throw new Error("NUL");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new EnvFileError("ENV_NOT_UTF8", `${label} is not UTF-8 text — it was left unchanged.`);
  }
}

/** 파일 글에서 요청한 이름의 값만 읽는다 — 파일 문법 밖·없음·두 번이면 거절(이름·줄 번호만). */
export function readEnvValues(text: string, keys: readonly string[], label: string): Record<string, string> {
  const found = new Map<string, Assignment>();
  for (const item of assignments(text, label)) {
    if (!keys.includes(item.key)) continue;
    const previous = found.get(item.key);
    if (previous) {
      throw new EnvFileError("ENV_DUPLICATE_KEY", `${item.key} appears twice in ${label} (lines ${previous.line} and ${item.line}) — keep one.`);
    }
    found.set(item.key, item);
  }
  const missing = keys.filter((key) => !found.has(key));
  if (missing.length > 0) {
    throw new EnvFileError("ENV_KEY_MISSING", `${missing.join(", ")} not found in ${label}.`);
  }
  return Object.fromEntries(keys.map((key) => [key, found.get(key)?.value ?? ""]));
}

/** 파일 문법을 지키고, 이미 있는 이름이면 overwrite 일 때만 통과 — 요청 전(빨리 거절)과 쓰기 직전({@link mergeEnv})이 같은 판정. */
export function assertEnvWritable(text: string, keys: readonly string[], options: { overwrite: boolean; label: string }): void {
  const present = new Set(assignments(text, options.label).map((item) => item.key));
  const clashing = keys.filter((key) => present.has(key));
  if (clashing.length > 0 && !options.overwrite) {
    throw new EnvFileError("ENV_KEY_EXISTS", `${clashing.join(", ")} already set in ${options.label} — add --overwrite to replace.`);
  }
}

/** `KEY=…` 한 줄 — 같은 문법으로 같은 값이 되읽히는 꼴. 쓸 수 없는 값이면 거절(이름만). */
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
 * 같은 이름 줄 중 하나라도 export 였으면 합친 줄도 export(자식 프로세스가 값을 받게). 줄 끝은 기존 파일을 따르고(CRLF 면 CRLF),
 * 맨 앞 BOM 은 그대로 둔다.
 */
export function mergeEnv(text: string, values: Readonly<Record<string, string>>, options: { overwrite: boolean; label: string }): string {
  const names = Object.keys(values);
  assertEnvWritable(text, names, options);
  const { bom, body } = splitBom(text);
  const exported = new Set(assignments(text, options.label).filter((item) => item.exported).map((item) => item.key));
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body === "" ? [] : body.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const written = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const key = ASSIGNMENT.exec(line)?.[2];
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
  return `${bom}${out.join(eol)}${eol}`;
}

/** 파일 전체를 한 줄 문법으로 읽는다 — 빈 줄·주석 밖의 줄이 하나라도 안 맞으면 거절(줄 번호만). */
function assignments(text: string, label: string): Assignment[] {
  const out: Assignment[] = [];
  splitBom(text).body.split(/\r?\n/).forEach((line, index) => {
    if (IGNORABLE.test(line)) return;
    const match = ASSIGNMENT.exec(line);
    const key = match?.[2];
    const raw = match?.[3];
    if (!match || key === undefined || raw === undefined) {
      throw new EnvFileError("ENV_LINE_UNSUPPORTED", `${label} line ${index + 1} is not a one-line KEY=value (plain, '…' or "…" without \\) — `
        + "this file is not supported as a whole.");
    }
    const quoted = raw.startsWith("'") || raw.startsWith("\"");
    out.push({ line: index + 1, exported: match[1] !== undefined, key, value: quoted ? raw.slice(1, -1) : raw });
  });
  return out;
}

function splitBom(text: string): { bom: string; body: string } {
  return text.startsWith(BOM) ? { bom: BOM, body: text.slice(BOM.length) } : { bom: "", body: text };
}

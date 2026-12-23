import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { tomlString } from "../agent/codexArgs";
import { SHORT_WRITE_LOCK } from "../fs/fileLock";
import { isNodeError } from "../fs/privateFiles";
import { userHome } from "./paths";
import type { TermAgentTool } from "./termRules";

/**
 * `--worktree` 로 만든 폴더의 신뢰를 도구를 띄우기 직전에 그 도구의 설정에 미리 적는다(Ryan 12-23 «오르카처럼 해줘» · 오르카 v1.4.312 src/main/agent-launch/trust).
 * 적지 않으면 새 폴더마다 신뢰 창에서 멈춰 과제가 들어가지 않는다. 무엇을 어느 파일에 적었는지는 {@link TrustNote} 로 돌려주어 사용자에게 알린다.
 *   claude  `.claude.json` 의 projects — 그 폴더와 원래 저장소(Claude 는 저장소 단위로 본다). 오르카처럼 지울 때 빼지 않는다.
 *   codex   `config.toml` 의 `[projects."<폴더>"]` — 폴더를 지울 때 뺀다.
 *   agy     `settings.json` 의 trustedWorkspaces — 폴더를 지울 때 뺀다.
 * ★사용자의 파일이다 — 신뢰 항목 자리에만 글을 끼워 넣고 나머지 글자·권한·링크는 그대로 둔다. 파일이 없거나, 읽지 못하거나, 모양이 다르거나, 그 사이 바뀌었으면
 *   고치지 않는다(도구가 창으로 묻는다). 고치기는 모두 {@link edit} 한 곳에서 파일마다 한 번에 하나씩이다 — 작업자를 한꺼번에 여럿 열고 지워도 서로 덮지 않는다. 파일의 다른 내용은 오류 글에도 싣지 않는다. 로그인·권한 승인은 다루지 않는다.
 */
export interface TrustNote {
  tool: TermAgentTool;
  file: string;
  folders: string[];
}

/** 고치지 않은 까닭 — 파일의 내용이 섞이지 않게 정한 글만 쓴다. */
class TrustSkipped extends Error {}

interface JsonNode {
  start: number;
  end: number;
  /** 객체·배열의 항목 — from 은 항목이 시작하는 자리(객체면 열쇠). */
  children?: { from: number; key?: string; node: JsonNode }[];
  object?: true;
}

/** 이미 JSON.parse 를 지난 글에서 값 하나의 자리를 읽는다. 순수 함수. */
function scan(text: string, from: number): JsonNode {
  const skip = (at: number): number => {
    while (/\s/.test(text[at] ?? "")) at += 1;
    return at;
  };
  const start = skip(from);
  let at = start + 1;
  if (text[start] === '"') {
    while (text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    return { start, end: at + 1 };
  }
  if (text[start] !== "{" && text[start] !== "[") {
    while (at < text.length && !/[\s,\]}]/.test(text[at]!)) at += 1;
    return { start, end: at };
  }
  const object = text[start] === "{";
  const children: NonNullable<JsonNode["children"]> = [];
  for (at = skip(at); text[at] !== "}" && text[at] !== "]";) {
    const first = at;
    let key: string | undefined;
    if (object) {
      const name = scan(text, at);
      key = JSON.parse(text.slice(name.start, name.end)) as string;
      at = skip(name.end) + 1;
    }
    const node = scan(text, at);
    children.push({ from: first, ...(key !== undefined ? { key } : {}), node });
    at = skip(node.end);
    if (text[at] === ",") at = skip(at + 1);
  }
  return { start, end: at + 1, children, ...(object ? { object: true as const } : {}) };
}

/** 객체에서 그 열쇠의 값 — 객체가 아니면 모양이 다른 것이다. 같은 열쇠가 둘이면 JSON 처럼 나중 것. */
function member(node: JsonNode, key: string): JsonNode | undefined {
  if (!node.object) throw new TrustSkipped("its settings file has an unexpected shape");
  return node.children!.filter((child) => child.key === key).at(-1)?.node;
}

/** 객체·배열 끝에 항목 하나 — 줄바꿈·들여쓰기는 첫 항목 앞의 것을 따라 쓴다. */
function append(text: string, box: JsonNode, item: string): string {
  const last = box.children!.at(-1);
  const at = last ? last.node.end : box.start + 1;
  return text.slice(0, at) + (last ? `,${text.slice(box.start + 1, box.children![0]!.from)}` : "") + item + text.slice(at);
}

/** 글을 고친 결과가 «신뢰만 바뀐 같은 값»인지 되읽어 확인한다. */
function verified(text: string, expected: unknown): string {
  if (!isDeepStrictEqual(JSON.parse(text), expected)) throw new TrustSkipped("its settings file has an unexpected shape");
  return text;
}

const ACCEPTED = "hasTrustDialogAccepted";

/** Claude 설정 글에 그 폴더들의 신뢰를 — 이미 다 있으면 받은 글 그대로. 순수 함수. */
export function trustInClaude(text: string, folders: readonly string[]): string {
  // 먼저 되읽는다 — 자리 읽기(scan)는 올바른 JSON 만 다룬다.
  const expected = JSON.parse(text) as { projects?: Record<string, object> };
  let now = text;
  for (const folder of folders) {
    const root = scan(now, 0);
    const projects = member(root, "projects");
    const project = projects && member(projects, folder);
    const accepted = project && member(project, ACCEPTED);
    const entry = `${JSON.stringify(folder)}: {"${ACCEPTED}": true}`;
    if (accepted) now = now.slice(0, accepted.start) + "true" + now.slice(accepted.end);
    else if (project) now = append(now, project, `"${ACCEPTED}": true`);
    else now = projects ? append(now, projects, entry) : append(now, root, `"projects": {${entry}}`);
  }
  const projects = { ...expected.projects };
  for (const folder of folders) projects[folder] = { ...projects[folder], [ACCEPTED]: true };
  return verified(now, { ...expected, projects });
}

/** agy 설정 글의 trustedWorkspaces 에 폴더 하나를 — 이미 있으면 받은 글 그대로. 순수 함수. */
export function trustInAgy(text: string, folder: string): string {
  const value = JSON.parse(text) as { trustedWorkspaces?: unknown };
  const root = scan(text, 0);
  const list = member(root, "trustedWorkspaces");
  if (list && (list.object || !list.children)) throw new TrustSkipped("its settings file has an unexpected shape");
  const now = (value.trustedWorkspaces ?? []) as unknown[];
  if (now.includes(folder)) return text;
  const item = JSON.stringify(folder);
  return verified(list ? append(text, list, item) : append(text, root, `"trustedWorkspaces": [${item}]`), { ...value, trustedWorkspaces: [...now, folder] });
}

/** {@link trustInAgy} 가 더한 폴더 하나를 뺀다 — 없으면 받은 글 그대로. 순수 함수. */
export function untrustInAgy(text: string, folder: string): string {
  const value = JSON.parse(text) as { trustedWorkspaces: unknown[] };
  const list = member(scan(text, 0), "trustedWorkspaces");
  const items = list && !list.object ? list.children ?? [] : [];
  const index = items.findIndex(({ node }) => text[node.start] === '"' && JSON.parse(text.slice(node.start, node.end)) === folder);
  const item = items[index];
  if (!item) return text;
  const [from, to] = index > 0 ? [items[index - 1]!.node.end, item.node.end] : [item.from, items[1]?.from ?? item.node.end];
  return verified(text.slice(0, from) + text.slice(to), { ...value, trustedWorkspaces: value.trustedWorkspaces.filter((_, at) => at !== index) });
}

const codexTable = (folder: string, eol: string): string => `[projects.${tomlString(folder)}]${eol}trust_level = "trusted"${eol}`;

/**
 * Codex 설정 글 끝에 그 폴더의 표를 — 같은 폴더가 이미 적혀 있으면 받은 글 그대로(사용자의 «신뢰하지 않음»도 바꾸지 않는다). 순수 함수.
 * projects 를 표가 아니라 값(`projects = {…}`·`projects."…" = …`·`[[projects]]`)으로 적은 파일에 표를 더하면 파일 전체를 못 읽게 된다 — 고치지 않는다.
 */
export function trustInCodex(text: string, folder: string): string {
  if (text.includes(tomlString(folder)) || text.includes(`'${folder}'`)) return text;
  if (/^[ \t]*(?:\[\[[ \t]*["']?projects["']?|["']?projects["']?[ \t]*[.=])/m.test(text)) throw new TrustSkipped("its settings file has an unexpected shape");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return `${text}${text === "" ? "" : text.endsWith(eol) ? eol : eol + eol}${codexTable(folder, eol)}`;
}

/** {@link trustInCodex} 가 더한 표를 뺀다 — 그 표에 다른 줄이 붙었거나 글자가 달라졌으면 우리 것이 아니다(받은 글 그대로). 순수 함수. */
export function untrustInCodex(text: string, folder: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const table = codexTable(folder, eol);
  const at = text.indexOf(table);
  if (at < 0 || (at > 0 && text[at - 1] !== "\n") || text.indexOf(table, at + 1) >= 0) return text;
  const rest = text.slice(at + table.length);
  if (!/^(?:[ \t]*(?:#[^\n]*)?\r?\n)*[ \t]*(?:\[|#[^\n]*$|$)/.test(rest)) return text;
  // 앞의 빈 줄은 우리가 띄운 것이다 — 뒤에 다른 표가 이어지면 사이를 남긴다.
  const before = text.slice(0, at);
  return (rest === "" && before.endsWith(eol + eol) ? before.slice(0, -eol.length) : before) + rest;
}

/** 파일 하나를 고친다 — 읽기부터 바꿔치기까지 우리끼리는 한 줄로 선다(잠금은 링크를 푼 진짜 파일 옆에). 바뀐 것이 있으면 참. */
async function edit(file: string, change: (text: string) => string): Promise<boolean> {
  const target = await realpath(file).catch((error: unknown) => {
    throw new TrustSkipped(isNodeError(error, "ENOENT") ? "it has no settings file yet" : "its settings file could not be read");
  });
  return await underLock(`${target}.ainecto.lock`, () => replace(target, change));
}

/** 읽은 뒤 그대로일 때만 임시 파일로 바꿔치기한다(권한·링크 유지) — 도구 자신은 우리 잠금을 모른다. */
async function replace(target: string, change: (text: string) => string): Promise<boolean> {
  const before = await readFile(target);
  const text = before.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(before)) throw new TrustSkipped("its settings file has an unexpected shape");
  let after: string;
  try {
    after = change(text);
  } catch (error) {
    // JSON.parse 의 오류 글에는 파일의 내용이 들어 있다 — 싣지 않는다.
    throw error instanceof TrustSkipped ? error : new TrustSkipped("its settings file has an unexpected shape");
  }
  if (after === text) return false;
  const mode = (await stat(target)).mode & 0o777;
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, after, { mode, flag: "wx" });
    await chmod(temporary, mode);
    if (!(await readFile(target)).equals(before)) throw new TrustSkipped("its settings file was being changed");
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return true;
}

/** 잠금 폴더 하나를 잡고 — 기다려도 못 잡으면 고치지 않는다. 남의 잠금은 치우지 않는다. */
async function underLock<T>(lock: string, run: () => Promise<T>): Promise<T> {
  const until = Date.now() + SHORT_WRITE_LOCK.waitMs;
  for (;;) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      if (isNodeError(error, "ENOENT")) throw new TrustSkipped("it has no settings file yet");
      if (!isNodeError(error, "EEXIST") || Date.now() >= until) throw new TrustSkipped("its settings file is in use");
    }
    await new Promise((done) => setTimeout(done, SHORT_WRITE_LOCK.pollMs));
  }
  try {
    return await run();
  } finally {
    await rmdir(lock);
  }
}

/** 이 환경의 Claude 가 읽는 설정 파일 — 계정별 폴더(CLAUDE_CONFIG_DIR)와 옛 이름(.config.json)까지 Claude 2.1 이 고르는 차례대로. */
async function claudeFile(env: Record<string, string | undefined>, cwd: string): Promise<string> {
  const own = env.CLAUDE_CONFIG_DIR ? resolve(cwd, env.CLAUDE_CONFIG_DIR) : undefined;
  const legacy = join(own ?? join(userHome(env), ".claude"), ".config.json");
  if (await stat(legacy).then((info) => info.isFile() && info.size > 0, () => false)) return legacy;
  return join(own ?? userHome(env), `.claude${env.CLAUDE_CODE_CUSTOM_OAUTH_URL ? "-custom-oauth" : ""}.json`);
}

/** 그 폴더의 신뢰를 적는다 — env 는 작업자가 받을 환경. 이미 적혀 있으면 note 가 없고, 적지 못했으면 까닭만. 던지지 않는다(도구가 창으로 묻는다). */
export async function grantTrust(tool: TermAgentTool, folder: string, commonGitDir: string, env: Record<string, string | undefined>):
  Promise<{ note?: TrustNote; skipped?: string }> {
  try {
    if (tool === "claude") {
      const file = await claudeFile(env, folder);
      const common = await realpath(commonGitDir);
      const repository = basename(common) === ".git" ? dirname(common) : common;
      // 홈이나 그 윗 폴더가 저장소면 신뢰가 그 아래 전부로 번진다 — 저장소는 적지 않는다.
      const broad = `${await realpath(userHome(env))}${sep}`.startsWith(repository.endsWith(sep) ? repository : `${repository}${sep}`);
      const folders = [folder, ...(broad ? [] : [repository])];
      // Claude 자신이 설정을 쓸 때 잡는 잠금(`<설정>.lock` 폴더) 안에서 — 도는 Claude 의 쓰기와 서로 덮지 않게.
      const changed = await underLock(`${file}.lock`, () => edit(file, (text) => trustInClaude(text, folders.map((path) => path.normalize("NFC").split(sep).join("/")))));
      return changed ? { note: { tool, file, folders } } : {};
    }
    const file = tool === "codex" ? join(env.CODEX_HOME ? resolve(folder, env.CODEX_HOME) : join(userHome(env), ".codex"), "config.toml")
      : join(userHome(env), ".gemini", "antigravity-cli", "settings.json");
    const changed = await edit(file, (text) => (tool === "codex" ? trustInCodex(text, folder) : trustInAgy(text, folder)));
    return changed ? { note: { tool, file, folders: [folder] } } : {};
  } catch (error) {
    return { skipped: error instanceof TrustSkipped ? error.message : "its settings file could not be changed" };
  }
}

/** 적어 둔 신뢰를 뺀다 — 우리가 적은 항목만(codex·agy). 뺐거나 이미 없으면 참. */
export async function revokeTrust({ tool, file, folders }: TrustNote): Promise<boolean> {
  if (tool === "claude") return false;
  try {
    await edit(file, (text) => folders.reduce(tool === "codex" ? untrustInCodex : untrustInAgy, text));
    return true;
  } catch {
    return false;
  }
}

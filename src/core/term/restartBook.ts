import { readFile } from "node:fs/promises";
import { isNodeError, writePrivateFileAtomic } from "../fs/privateFiles";
import { acquireRestartBookLock } from "./daemonLock";
import { TermError } from "./errors";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";
import { isEntry, type ManifestEntry, type ReopenFacts } from "./manifest";
import type { TermPaths } from "./paths";

/**
 * «모든 세션 다시 시작»의 기록 `sessions.restart.json`(0600) — ★되살릴 목록의 진실은 이 파일 하나이고, 쓰는 길은 {@link changeRestartBook} 하나다.
 *
 * <pre>
 * requested  PC 연결이 도우미를 부르기 직전에 쓴다 — 도우미는 이 번호가 맞을 때만 일한다. 아무것도 닫지 않았다.
 * closing    도우미가 첫 세션을 닫기 «전에» 되살릴 목록과 함께 쓴다. ★이 단계의 파일을 본 새 holder 는 뜨자마자 스스로 다시 연다 —
 *            도우미가 닫은 직후 죽어도, 다음에 누가 holder 를 띄우든 이어진다.
 * retrying   못 연 것을 한 번 더 여는 중(웹 «다시 열기»).
 * done       다 열어 봤다 — 모든 줄에 결과가 있다.
 * failed     닫기 전에 그만뒀다(reason) — 세션은 그대로다.
 * </pre>
 * 명령 배열이 들어 있으므로(옵션뿐이지만) 로그와 오류에는 이 파일의 내용을 싣지 않는다.
 */
const PHASES = ["requested", "closing", "retrying", "done", "failed"] as const;
export type RestartPhase = (typeof PHASES)[number];

export interface RestartBook {
  /** 요청 하나의 번호 — 웹이 정하고(확인 창의 번호), 결과를 물을 때 쓴다. */
  id: string;
  phase: RestartPhase;
  /** 이 단계로 바뀐 때. */
  at: string;
  sessions: RestartEntry[];
  /** 세션이 0개라 저절로 하는 것 — 웹에 알리지 않는다. */
  idle?: true;
  /** closing — 닫던 holder(uuid). 이것이 아직 살아 있으면 새 holder 는 뜨지 않았다. */
  holder?: string;
  /** failed 의 까닭 — 로그용 영어 한 줄. */
  reason?: string;
}

/** 되살릴 세션 하나 — instance 는 닫은 세션의 것. */
export interface RestartEntry extends ManifestEntry {
  instance: string;
  reopen: ReopenFacts;
  how: Reopening;
  /** resume 이 바로 끝나 버리면 이것으로 한 번 더 — 그 도구의 대화 목록. */
  list?: string[];
  /** 도구가 돌던 세션인데 셸로만 연다 — 웹이 이름을 알린다. */
  tool?: true;
  /** 도우미가 정말 닫았다 — closing 의 목록에서 이것이 있는 줄만 저절로 다시 연다. */
  closed?: true;
  /** 다시 연 결과 — 열렸거나 못 열었거나 하나뿐이다. 아직이면 없다. */
  result?: RestartResult;
}

/** opened: 새 세션의 instance · as: 실제로 앞에 뜬 것(도구를 열었는데 셸만 남았으면 shell) · failed: 오류 코드 — 그 줄은 복원 목록(매니페스트)에 남는다. */
export type RestartResult = { opened: string; as: Reopening } | { failed: string };

/** resume: 그 대화 · list: 대화 목록(번호를 모른다) · fresh: 아직 대화가 없어 새로 · shell: 그 폴더의 셸(도구가 아니던 것). */
const REOPENINGS = ["resume", "list", "fresh", "shell"] as const;
export type Reopening = (typeof REOPENINGS)[number];

/** 새로 시작해도 되는가 — 기록이 없거나 끝났다. */
export function settled(book: RestartBook | undefined): boolean {
  return book === undefined || book.phase === "done" || book.phase === "failed";
}

/** 없으면 undefined. 못 읽거나 모양이 틀리면 고정된 오류를 던진다(파싱 오류에는 파일의 글이 섞인다) — 되살릴 목록이 들어 있을 수 있어 아무도 덮지 않는다. */
export async function readRestartBook(path: string): Promise<RestartBook | undefined> {
  let book: unknown;
  try {
    book = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    book = undefined;
  }
  if (!isBook(book)) throw new TermError("TERM_RESTART_UNREADABLE", "The record of the last session restart (sessions.restart.json) cannot be read; it was left as it is.");
  return book;
}

/**
 * 기록을 바꾼다 — ★쓰는 곳은 여기뿐이다. 잠금을 쥐고 지금 기록을 읽어, 부른 쪽이 아는 그 요청의 그 단계일 때만(new 는 {@link settled} 일 때만) 쓴다.
 * 그 사이 다른 요청이나 다른 단계가 됐으면 TERM_RESTART_MOVED 로 던지고 아무것도 바꾸지 않는다 — 늦게 온 쓰기가 새 요청의 목록을 덮지 않는다.
 */
export async function changeRestartBook(paths: TermPaths, expected: "new" | { id: string; phases: readonly RestartPhase[] },
  change: (book: RestartBook | undefined) => Omit<RestartBook, "at">): Promise<RestartBook> {
  const lock = await acquireRestartBookLock(paths, DAEMON_RESPONSE_TIMEOUT_MS);
  if (!lock) throw new TermError("TERM_RESTART_MOVED", "The record of the session restart is in use by another program; it was not changed.");
  try {
    const book = await readRestartBook(paths.restart);
    if (expected === "new" ? !settled(book) : book?.id !== expected.id || !expected.phases.includes(book.phase)) {
      throw new TermError("TERM_RESTART_MOVED", "Another restart of the terminal sessions has begun or this one has moved on; its record was not changed.");
    }
    const next: RestartBook = { ...change(book), at: new Date().toISOString() };
    if (!isBook(next)) throw new TermError("TERM_INTERNAL", "The new record of the session restart is not valid; it was not written.");
    await writePrivateFileAtomic(paths.restart, `${JSON.stringify(next, null, 2)}\n`);
    return next;
  } finally {
    lock.release();
  }
}

/** 못 연 줄을 매니페스트에 남기는 모양 — instance 는 닫은 세션의 것이다: 나중에 복원한 것이 어느 줄인지 이것으로 안다. */
export function manifestLine({ name, cwd, command, createdAt, label, project, reopen, instance }: RestartEntry): ManifestEntry {
  return { name, cwd, command, createdAt, kind: "user", ...(label !== undefined ? { label } : {}), ...(project !== undefined ? { project } : {}), reopen, instance };
}

function isBook(value: unknown): value is RestartBook {
  if (!value || typeof value !== "object") return false;
  const { id, phase, at, sessions, reason, idle, holder } = value as Record<string, unknown>;
  return typeof id === "string" && typeof at === "string" && (reason === undefined || typeof reason === "string")
    && (idle === undefined || idle === true) && (holder === undefined || typeof holder === "string") && PHASES.some((known) => known === phase)
    && Array.isArray(sessions) && sessions.every(isRestartEntry) && new Set(sessions.map((entry) => entry.instance)).size === sessions.length
    && (phase !== "done" || sessions.every((entry) => entry.result !== undefined));
}

function isRestartEntry(value: unknown): value is RestartEntry {
  if (!isEntry(value) || !value.instance || value.reopen === undefined) return false;
  const { how, list, tool, closed, result } = value as ManifestEntry & Record<string, unknown>;
  return isReopening(how) && (tool === undefined || tool === true) && (closed === undefined || closed === true) && (list === undefined || (Array.isArray(list) && list.length > 0 && list.every((word) => typeof word === "string")))
    && (result === undefined || isResult(result));
}

function isResult(value: unknown): value is RestartResult {
  if (!value || typeof value !== "object") return false;
  const { opened, as, failed } = value as Record<string, unknown>;
  return failed === undefined ? typeof opened === "string" && isReopening(as) : typeof failed === "string" && opened === undefined;
}

function isReopening(value: unknown): value is Reopening {
  return REOPENINGS.some((known) => known === value);
}

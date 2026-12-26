import { readFile } from "node:fs/promises";
import { isNodeError, writePrivateFileAtomic } from "../fs/privateFiles";
import { isEntry, type ManifestEntry, type ReopenFacts } from "./manifest";

/**
 * «모든 세션 다시 시작»의 기록 `sessions.restart.json`(0600) — ★되살릴 목록의 진실은 이 파일 하나다. 한 번에 한 벌만 있다.
 *
 * <pre>
 * requested  PC 연결이 도우미를 부르기 직전에 쓴다 — 도우미는 이 번호가 맞을 때만 일한다. 아무것도 닫지 않았다.
 * closing    도우미가 첫 세션을 닫기 «전에» 되살릴 목록과 함께 쓴다. ★이 단계의 파일을 본 새 holder 는 뜨자마자 스스로 다시 연다 —
 *            도우미가 닫은 직후 죽어도, 다음에 누가 holder 를 띄우든 이어진다.
 * done       다 열어 봤다 — 옛 번호와 새 번호의 짝, 못 연 것.
 * failed     닫기 전에 그만뒀다(reason) — 세션은 그대로다.
 * </pre>
 * 쓰는 쪽은 늘 하나다: requested 는 PC 연결, closing 은 도우미, 그 뒤로는 새 holder. 옛 holder 가 살아 있는 동안 새 holder 는 뜰 수 없다(잠금).
 * 명령 배열이 들어 있으므로(옵션뿐이지만) 로그에는 이 파일의 내용을 싣지 않는다.
 */
export type RestartPhase = "requested" | "closing" | "done" | "failed";

export interface RestartBook {
  /** 요청 하나의 번호 — 웹이 결과를 물을 때 쓴다. */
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
  /** 다시 연 세션의 instance. */
  opened?: string;
  /** 못 연 까닭(오류 코드) — 그 줄은 복원 목록(매니페스트)에 남는다. */
  failed?: string;
}

/** 무엇으로 다시 여나 — resume: 그 대화 · list: 대화 목록(번호를 모른다) · fresh: 아직 대화가 없어 새로 · command: 도구가 아니다(셸·그 밖의 명령). */
export type Reopening = "resume" | "list" | "fresh" | "command";

/** 없으면 undefined. 모양이 틀리면 던진다(부른 쪽이 남기고 넘어간다 — 덮지 않는다). */
export async function readRestartBook(path: string): Promise<RestartBook | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw error;
  }
  const book: unknown = JSON.parse(raw);
  if (!isBook(book)) throw new Error(`${path} is not a session restart record.`);
  return book;
}

export async function writeRestartBook(path: string, book: RestartBook): Promise<void> {
  await writePrivateFileAtomic(path, `${JSON.stringify(book, null, 2)}\n`);
}

function isBook(value: unknown): value is RestartBook {
  if (!value || typeof value !== "object") return false;
  const { id, phase, at, sessions, reason, idle, holder } = value as Record<string, unknown>;
  return typeof id === "string" && typeof at === "string" && (reason === undefined || typeof reason === "string")
    && (idle === undefined || idle === true) && (holder === undefined || typeof holder === "string")
    && (phase === "requested" || phase === "closing" || phase === "done" || phase === "failed")
    && Array.isArray(sessions) && sessions.every(isRestartEntry);
}

function isRestartEntry(value: unknown): value is RestartEntry {
  if (!isEntry(value) || value.instance === undefined || value.reopen === undefined) return false;
  const { how, opened, failed } = value as unknown as Record<string, unknown>;
  return (how === "resume" || how === "list" || how === "fresh" || how === "command")
    && (opened === undefined || typeof opened === "string") && (failed === undefined || typeof failed === "string");
}

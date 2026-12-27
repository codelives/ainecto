import { readFile, rename, writeFile } from "node:fs/promises";
import { isNodeError, PRIVATE_FILE_MODE } from "../fs/privateFiles";
import { isAccount, type AccountFolders } from "../os/launch";
import { isOwner, type SessionKind, type SessionOwner } from "./protocol";
import { notifyFilter, type NotifyFilter } from "./webNotify";

/**
 * 복원 매니페스트 `sessions.json` — 데몬이 죽거나 재부팅된 뒤 `ainecto term restore` 가 다시 띄울 목록(설계 2-6).
 * ★쓰는 것은 잠금을 쥔 데몬 하나뿐이다. 환경변수 값은 싣지 않는다(비밀이 지나갈 수 있다) — 복원 때는
 *   `restore` 를 부른 셸의 환경으로 띄운다. 단 하나의 예외는 계정 폴더 두 값({@link ReopenFacts.account} — 경로일 뿐이고, 빠뜨리면 다른 계정으로 열린다).
 */
export interface ManifestEntry {
  name: string;
  cwd: string;
  /** 없으면 로그인 셸. */
  command: string[] | null;
  createdAt: string;
  /** 보이는 이름(term label) — 없으면 칸 없음. 옛 데몬은 이 칸을 모르고 그냥 읽는다. */
  label?: string;
  /** 프로젝트 꼬리표(KAN-1238) — 없으면 칸 없음. 옛 파일·옛 데몬은 이 칸 없이 그대로 읽힌다. */
  project?: string;
  /** 입력을 받지 않는 명령이면 "none"(launch.ts LaunchInput — 이 PC 연결 세션). 없으면 받는다. 옛 데몬·옛 파일은 이 칸 없이 그대로. */
  input?: "none";
  /** 만들 때 받은 종류 — restore 가 그대로 되살린다. 없이 만든 줄(옛 CLI·옛 파일)은 칸 없음. */
  kind?: SessionKind;
  /** 그 줄을 만든 세션의 uuid — 지우기·label 은 이 열쇠로 맞춘다(세션 유지 구조 G6). 옛 파일은 칸 없음 · restore 가 새 uuid 를 단다. */
  instance?: string;
  /** «모든 세션 다시 시작»이 다시 열었거나 못 연 줄에만 — restore 가 이것까지 되살린다. ★파일에는 명령을 이 칸 안에 적는다({@link writeManifest}). */
  reopen?: ReopenFacts;
}

/** 닫기 전 세션에 있었지만 보통의 줄에는 없는 것 — 다시 시작(restartBook.ts)만 쓴다. */
export interface ReopenFacts {
  /** 묶인 세션의 소유자 — 빠뜨리면 다른 계정의 웹에도 보인다. */
  owner?: SessionOwner;
  /** 총괄로 다시 연다. */
  main?: true;
  /** 우편 도구가 붙어 있었다 — 그때만 다시 붙인다. */
  mail?: true;
  /** 그 세션의 프로세스가 쓰던 계정 폴더 — 도구로 여는 줄에는 늘 있다(모르면 셸로 연다). */
  account?: AccountFolders;
  notify?: { filter: NotifyFilter; ownAgent?: string };
  cols?: number;
  rows?: number;
}

export async function readManifest(path: string): Promise<ManifestEntry[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNodeError(error, "ENOENT")) {
      return [];
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  const sessions = (parsed as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(sessions)) {
    throw new Error(`${path} is not a session manifest.`);
  }
  return sessions.map(lifted).filter(isEntry);
}

/** 파일의 줄 → 쓰는 모양: reopen 안에 적힌 명령을 제자리로. */
function lifted(line: unknown): unknown {
  const { reopen, ...entry } = (line ?? {}) as { reopen?: { command?: unknown } };
  if (!reopen || typeof reopen !== "object") return line;
  const { command, ...facts } = reopen;
  return { ...entry, command, reopen: facts };
}

/**
 * 통째로 바꿔 쓴다(임시 파일 → rename) — 중간에 죽어도 반쪽 파일이 남지 않는다.
 * ★reopen 이 있는 줄은 명령을 그 안에 적어 줄의 command 칸을 없앤다 — 소유자를 모르는 옛 판(0.27.0 까지)은 command 칸이 없는 줄을 읽지 않아, 다른 계정에 보이게 열지 못한다.
 */
export async function writeManifest(path: string, sessions: readonly ManifestEntry[]): Promise<void> {
  const tmpPath = `${path}.${process.pid}.tmp`;
  const file = { sessions: sessions.map(({ command, reopen, ...entry }) => reopen ? { ...entry, reopen: { ...reopen, command } } : { ...entry, command }) };
  await writeFile(tmpPath, `${JSON.stringify(file, null, 2)}\n`, { mode: PRIVATE_FILE_MODE });
  await rename(tmpPath, path);
}

/** 매니페스트 줄 하나의 모양 — 다시 시작 기록(restartBook)의 줄도 이것을 지난다. */
export function isEntry(value: unknown): value is ManifestEntry {
  if (!value || typeof value !== "object") {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return typeof entry.name === "string"
    && typeof entry.cwd === "string"
    && typeof entry.createdAt === "string"
    && (entry.label === undefined || typeof entry.label === "string")
    && (entry.project === undefined || typeof entry.project === "string")
    && (entry.input === undefined || entry.input === "none")
    && (entry.kind === undefined || entry.kind === "user" || entry.kind === "pc-bridge")
    && (entry.instance === undefined || typeof entry.instance === "string")
    && (entry.reopen === undefined || isReopen(entry.reopen))
    && (entry.command === null || isWords(entry.command));
}

function isReopen(value: unknown): value is ReopenFacts {
  if (!value || typeof value !== "object") return false;
  const { owner, main, mail, account, notify, cols, rows } = value as Record<string, unknown>;
  return (owner === undefined || isOwner(owner)) && (main === undefined || main === true) && (mail === undefined || mail === true) && (account === undefined || isAccount(account))
    && (notify === undefined || (!!notify && typeof notify === "object" && notifyFilter((notify as Record<string, unknown>).filter) !== undefined))
    && [cols, rows].every((size) => size === undefined || (Number.isInteger(size) && (size as number) > 0));
}

function isWords(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

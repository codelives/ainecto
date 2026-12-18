import type { Socket } from "node:net";
import { userInfo } from "node:os";
import { controllingTerminal, processTable } from "../os/launch";
import { TermError } from "./errors";
import { peerPid } from "./ipc";
import type { OwnerProof, SessionKind } from "./protocol";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";

/**
 * 우편 호출자 판정(term 우편함 04 · 설계 «2 주소와 접근 범위») — «내 우편함»은 호출 프로세스가 속한 살아 있는 PTY 로 찾는다.
 *   바깥: 운영체제에서 연결 상대 pid(ipc.peerPid) → 부모 계보(pid·생성 시점) 를 holder 에 싣는다.
 *   holder: 계보에서 가장 가까운 «holder 가 등록한 PTY 자식»의 pid·생성 시점을 등록 때 기록과 맞추고, 처리 직전에 다시 확인한다.
 * ★호출자가 보낸 pid·이름(AINECTO_TERM_SESSION)·--from 은 쓰지 않는다. 확인 수단이 없거나 계보가 끊기면(분리된 도구) 판정을 거절한다 —
 *   이름을 따라 다른 세션의 본문을 내주는 대체 경로는 없다. 같은 OS 사용자의 셸·파일을 격리하는 보안 장치는 아니다.
 */

/** 계보 한 칸 — 자기부터 위로. started = 그 프로세스의 생성 시점(macOS ps lstart UTC · Linux /proc 시작 틱 — launch.processTable). */
export interface LineageEntry {
  pid: number;
  started: string;
}

/** 프로세스 표(`pid ppid 생성시점`) → pid 별 부모·생성 시점. 모양이 틀린 줄은 뺀다. 순수 함수. */
export function parseProcessTable(text: string): Map<number, { ppid: number; started: string }> {
  const table = new Map<number, { ppid: number; started: string }>();
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S(?:.*\S)?)\s*$/.exec(line);
    if (match) table.set(Number(match[1]), { ppid: Number(match[2]), started: match[3]! });
  }
  return table;
}

/**
 * pid 부터 위로 — 표에 없는 부모·고리·pid 0 에서 멈춘다. 순수 함수.
 * ★pid 0 은 프로세스가 아니다(Windows 의 System Idle · System 의 부모 · 끊은 부모) — 계보에 넣으면 holder 가 그 줄을 거절하고 답 없이 연결을 닫는다.
 */
export function lineageOf(table: ReadonlyMap<number, { ppid: number; started: string }>, pid: number): LineageEntry[] {
  const lineage: LineageEntry[] = [];
  const seen = new Set<number>();
  for (let current = pid; current > 0 && !seen.has(current); ) {
    const row = table.get(current);
    if (!row) break;
    seen.add(current);
    lineage.push({ pid: current, started: row.started });
    current = row.ppid;
  }
  return lineage;
}

export type CallerMatch<T> = { ok: true; session: T } | { ok: false; reason: "outside" | "replaced" };

/**
 * 계보에서 가장 가까운 세션(중첩이면 안쪽만). 그 pid 의 생성 시각이 세션 등록 때 기록과 다르거나 기록이 없으면 «replaced» —
 * 바깥 세션으로 넘어가지 않는다(PID 재사용). 순수 함수.
 */
export function matchCaller<T extends { pid: number; started: string | undefined }>(lineage: readonly LineageEntry[], sessions: readonly T[]): CallerMatch<T> {
  for (const entry of lineage) {
    const session = sessions.find((candidate) => candidate.pid === entry.pid);
    if (!session) continue;
    return session.started !== undefined && session.started === entry.started ? { ok: true, session } : { ok: false, reason: "replaced" };
  }
  return { ok: false, reason: "outside" };
}

/** 바깥 — 이 연결을 낸 프로세스의 계보. 판정할 수 없으면 TERM_MAIL_CALLER_UNVERIFIED(어느 단계에서 왜 — 사유를 글에 싣는다: 로그에 남는다). */
export async function callerLineage(socket: Socket): Promise<LineageEntry[]> {
  // 둘은 서로 기다리지 않는다(Windows 는 둘 다 powershell 이라 차례로 하면 응답 기한을 많이 먹는다) — 연결 상대는 이미 살아 있어 표에 있다.
  const [peer, table] = await Promise.all([peerPid(socket), processTable(undefined, DAEMON_RESPONSE_TIMEOUT_MS)]);
  if (!peer.ok) {
    throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", `Could not tell which process is calling on this OS, so no mailbox is opened (peer lookup: ${peer.reason}).`);
  }
  if (!table.ok) {
    throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", `Could not read the calling process and its parents, so no mailbox is opened (process table: ${table.reason}).`);
  }
  const lineage = lineageOf(parseProcessTable(table.text), peer.pid);
  if (lineage.length === 0) {
    throw new TermError("TERM_MAIL_CALLER_UNVERIFIED", `Could not read the calling process and its parents, so no mailbox is opened (pid ${peer.pid} is not in the process table).`);
  }
  return lineage;
}

/** holder — 지금 그 pid 의 생성 시점. 없거나 모르면 started 없이 사유만(세션 등록 뒤 첫 확인 때와 우편 처리 직전에 같은 프로세스인지 본다). */
export async function processStarted(pid: number): Promise<{ started?: string; reason?: string }> {
  if (pid <= 0) return { reason: `pid ${pid} is not known yet` };
  const table = await processTable(pid, DAEMON_RESPONSE_TIMEOUT_MS);
  if (!table.ok) return { reason: `process table: ${table.reason}` };
  const started = parseProcessTable(table.text).get(pid)?.started;
  return started === undefined ? { reason: `pid ${pid} is not running` } : { started };
}

/** 세션의 역할(07) — holder 가 만들 때 정한다. 표준 실행의 총괄(main)·작업자(sub)·그 밖(plain). 이름·환경변수·호출자 주장으로 바꾸지 않는다. */
export type SessionRole = "main" | "sub" | "plain";

/** 호출자 세션(matchCaller 결과)의 역할 판정 재료. */
export interface RoleFacts {
  instance: string;
  role: SessionRole;
  kind?: SessionKind;
  accepting: boolean;
  alive: boolean;
}

/** 살아 있는 자기 총괄인가(07 «5.1» 2) — instance 가 지정한 부모와 같고 role=main·kind=user·수신·생존. 아니면 TERM_MAIN_REQUIRED. 순수 함수. */
export function mainCaller(caller: RoleFacts, parentInstance: string): TermError | undefined {
  if (caller.role === "main" && caller.kind === "user" && caller.instance === parentInstance && caller.accepting && caller.alive) return undefined;
  return new TermError("TERM_MAIN_REQUIRED", "Only the live coordinator session named as --parent can do this; nothing was started or changed.");
}

/** 그 시도의 현재 작업자인가 — role=sub·같은 인스턴스·수신·생존. 아니면 TERM_MAIL_WORKER_ONLY. 순수 함수. */
export function workerCaller(caller: RoleFacts, workerInstance: string): TermError | undefined {
  if (caller.role === "sub" && caller.instance === workerInstance && caller.accepting && caller.alive) return undefined;
  return new TermError("TERM_MAIL_WORKER_ONLY", "Only the current worker of this attempt can send this; nothing was stored.");
}

/** 이 프로세스의 OS 주체 — POSIX uid · 그 밖은 사용자 이름. 바깥과 holder 가 같은 값을 낸다(같은 사용자의 전용 소켓). */
export function ownerPrincipal(): string {
  const info = userInfo();
  return info.uid >= 0 ? String(info.uid) : info.username;
}

/**
 * 바깥 — 사람 전용 op(결정·검토·--owner 조회)의 소유자 확인(07 «5.1» 4). 연결 상대의 계보와 제어 터미널을 OS 에서 잰다.
 * 제어 터미널이 없거나 확인할 수 없으면 TERM_OWNER_REQUIRED — 표준 입력이 파이프여도 제어 터미널로 본다. 관리 PTY 와 겹치는지는 holder 가 본다.
 * ★같은 OS 사용자의 임의 프로그램에 대한 완전한 사람 인증은 아니다.
 */
export async function ownerProof(lineage: readonly LineageEntry[]): Promise<OwnerProof> {
  const self = lineage[0];
  if (!self) throw new TermError("TERM_OWNER_REQUIRED", "The calling process could not be identified, so this person-only command was refused.");
  const tty = await controllingTerminal(self.pid, DAEMON_RESPONSE_TIMEOUT_MS);
  if (!tty.ok) throw new TermError("TERM_OWNER_REQUIRED", `Could not check the terminal of this command (${tty.reason}); run it yourself in a terminal.`);
  if (tty.terminal === undefined) {
    throw new TermError("TERM_OWNER_REQUIRED", "This command has no terminal, so it is not treated as a person; run it yourself in a terminal.");
  }
  return { principal: ownerPrincipal(), pid: self.pid, started: self.started, terminal: tty.terminal };
}

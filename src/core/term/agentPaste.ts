import type { ForegroundProbe } from "../os/launch";
import { errorCode } from "./errors";
import { encodeMailJson, type InsertResult } from "./mailbox";
import type { AgentState } from "./programStatus";

/**
 * 에이전트에 자료 한 줄 넣기(term 우편함 05b · 설계 _workspace/design/ainecto-term-mail-05-impl-design.md «5.2·5.3·5.6») — 05 우편과 07 첫 입력이 같이 쓴다.
 * 순수 함수만 — 웹·OS·우편함을 직접 읽지 않는다. 실제 두 쓰기는 TermSession.submitAgentInput 한 곳.
 *
 * 넣기 직전 확인은 두 가지뿐이다: ① 지금 전경이 상태를 보고한 그 에이전트인가 ② 권한 확인을 기다리지 않는가(OSC 7501 집계).
 * 화면·입력칸 판독, 앱 버전 목록, 제목 추측, 훅 설치, 도구별 분기는 두지 않는다. 한쪽이라도 불명이면 그 쓰기를 하지 않는다.
 */

/** 구분자 — 사람이 기존 초안과 우편을 구별하게 JSON 양 끝에 한 번씩(공백·개행 없음). Ryan 컨펌 12-18. 05·07 이 여기 한 곳에서 읽는다. */
export const AGENT_PASTE_OPEN = "<<<";
export const AGENT_PASTE_CLOSE = ">>>";

/**
 * 자료 → 구분자로 감싼 한 줄. 우편 공통 직렬화기(encodeMailJson)의 끝 LF 를 떼고, 안의 `<`·`>` 를 `<`·`>` 로 — 본문의 가짜 끝 표지가
 * 바깥 경계를 닫지 못한다. CR·LF·ESC·DEL·C1·방향 제어·붙여넣기 끝 시퀀스는 직렬화기가 이미 이스케이프한다(키로 남지 않는다). 되읽으면 원문.
 */
export function encodeAgentData(value: unknown): string {
  const json = encodeMailJson(value).slice(0, -1).replace(/[<>]/g, (char) => (char === "<" ? "\\u003c" : "\\u003e"));
  return `${AGENT_PASTE_OPEN}${json}${AGENT_PASTE_CLOSE}`;
}

/** 프로세스 하나의 신원 — pid·생성 시점·실행 파일(macOS ps comm · Linux /proc/<pid>/exe). 셋이 같아야 같은 프로세스다. startedBy 는 시작 시각 상한(epoch ms). */
export interface ForegroundId {
  pid: number;
  started: string;
  startedBy: number;
  exe: string;
}

/** 이 PTY 의 전경 그룹과 그 안의 살아 있는 구성원 전부(pid 순). */
export interface ForegroundGroup {
  group: number;
  members: ForegroundId[];
}

/** 한 번 본 전경 — 모르면 왜 모르는지 한 줄. */
export type Sight = { ok: true; group: ForegroundGroup } | { ok: false; reason: string };

/**
 * OS 관찰(launch.foregroundProcesses) → 이 PTY 의 전경 그룹 구성원. ★holder 가 등록한 PTY 자식에서 이어지는 계보만 인정한다 —
 * 구성원이 없거나, 다른 터미널의 전경이거나, 실행 파일을 못 읽었거나, 계보가 그 PTY 자식에 닿지 않는 구성원이 하나라도 있으면 관찰 실패.
 */
export function foregroundOf(probe: ForegroundProbe, ptyPid: number): Sight {
  if (!probe.ok) return probe;
  const table = new Map(probe.rows.map((row) => [row.pid, row]));
  const pty = table.get(ptyPid);
  if (!pty) return { ok: false, reason: `the session process ${ptyPid} is not running` };
  const group = pty.tpgid;
  if (group <= 0) return { ok: false, reason: "the terminal has no foreground process group" };
  const members = probe.rows.filter((row) => row.pgid === group).sort((a, b) => a.pid - b.pid);
  if (members.length === 0) return { ok: false, reason: `no process is left in the foreground group ${group}` };
  for (const member of members) {
    if (member.tpgid !== group) return { ok: false, reason: `process ${member.pid} is not in front of this terminal` };
    if (member.exe === "") return { ok: false, reason: `the executable of process ${member.pid} could not be read` };
    if (!descends(table, member.pid, ptyPid)) return { ok: false, reason: `process ${member.pid} was not started from this session` };
  }
  return { ok: true, group: { group, members: members.map(({ pid, started, startedBy, exe }) => ({ pid, started, startedBy, exe })) } };
}

/** 보고 세대의 신원 — 루트 보고가 새로 시작된 시각(epoch ms)과 그 뒤 한 번 본 전경 그룹·구성원. */
export interface ReporterIdentity {
  reportedAt: number;
  sight: Sight;
}

/** pid 가 root 자신이거나 그 자손인가 — 표에 없는 부모·고리·pid 1 이하에서 멈춘다. */
function descends(table: ReadonlyMap<number, { ppid: number }>, pid: number, root: number): boolean {
  const seen = new Set<number>();
  for (let current = pid; current > 1 && !seen.has(current); current = table.get(current)?.ppid ?? 0) {
    if (current === root) return true;
    seen.add(current);
  }
  return false;
}

/**
 * 이 세션에서 띄운 명령이 아직 도는가(저절로 닫기) — PTY 자식의 자손 중 이 터미널을 떠난 것(전경 그룹이 PTY 와 다르다)이 하나라도 있으면 참. 관찰하지 못했으면
 * 모르는 것이라 참이다. 12-23 실측(Claude 2.1.356 · Codex 0.178.0): 둘 다 명령을 새 세션으로 띄우고(tpgid 0 · Codex 의 tty 명령은 자기 PTY), 늘 떠 있는
 * 우편 도구·MCP 서버·caffeinate 는 이 터미널에 남는다. 순수 함수.
 * alone = 명령을 어떻게 띄우는지 확인하지 못한 도구(agy) — 도구 말고 자손이나 이 터미널에 남은 프로세스(`명령 &` 의 고아 — 닫으면 함께 끝난다)가 하나라도 있으면
 * 참이다. 늘 떠 있는 MCP 서버가 있으면 안 닫힐 뿐이다.
 */
export function commandsRunning(probe: ForegroundProbe, ptyPid: number, alone = false): boolean {
  if (!probe.ok) return true;
  const table = new Map(probe.rows.map((row) => [row.pid, row]));
  const pty = table.get(ptyPid);
  if (pty === undefined) return true;
  return probe.rows.some(({ pid, tpgid }) => {
    const here = tpgid === pty.tpgid;
    return pid !== ptyPid && (alone ? here || descends(table, pid, ptyPid) : !here && descends(table, pid, ptyPid));
  });
}

export interface AgentInputFacts {
  /**
   * 보고한 도구의 신원 — 루트 보고가 새로 시작될 때(보고 세대의 시작) 한 번 본 전경 그룹(판정은 그 우두머리). 같은 세대 안의 상태 변화로는 다시 정하지 않는다.
   * Enter 직전에는 본문 때 쓴 그 신원을 그대로 넘긴다. 보고가 없으면 undefined.
   */
  identity: ReporterIdentity | undefined;
  /** 지금 전경. */
  now: Sight;
  /** 셸로 연 세션(명령 없음)의 PTY 자식 pid — 그 셸이 든 그룹은 신원이 될 수 없다. 명령으로 연 세션은 undefined. */
  shellRoot?: number;
  /**
   * holder 가 도구를 셸·포장 없이 직접 실행한 세션(07 역할 생성 — SessionSpec.launch)의 PTY 자식 pid. 우두머리가 이 프로세스면 그 아래 보고 뒤에 든
   * 구성원은 도구 자신의 자식이다(실측 12-18: claude 의 caffeinate). 그 밖의 세션은 undefined(보고 뒤 구성원을 지금처럼 거절).
   */
  launchRoot?: number;
  /** OSC 7501 집계(ProgramStatus.agentState — 어느 id 든 blocked 면 blocked). */
  state: AgentState;
  /** 보고하던 앱의 상태를 잃었나(리셋·잘림·해석 불가). */
  lost: boolean;
  /** 확인을 시작한 뒤(본문 전) 또는 본문을 쓴 뒤(Enter 전) 차단·상태 상실을 한 번이라도 봤나 — 지금 풀렸어도 거절한다. */
  troubled: boolean;
  ended: boolean;
}

export type AgentVerdict = { ok: true } | { ok: false; code: string; why: string };

/**
 * 넣기 직전 두 확인 — 통과면 ok. ★헷갈리면 거절한다: 신원으로 고정한 전경 그룹 우두머리(pid·생성 시점·실행 파일)가 지금 같은 전경 그룹의 우두머리가 아니면
 * (끝남·백그라운드·PID 재사용·exec 교체·다른 그룹) 거절. 고정 때 있던 비우두머리 구성원이 사라진 것(도구의 짧은 자식)·보고 전부터 있던 자식은 거절 사유가 아니다.
 * 거절 코드는 03 사용자 제출과 같은 뜻이면 같은 코드. 순수 함수.
 */
export function evaluateAgentInput(facts: AgentInputFacts): AgentVerdict {
  if (facts.ended) return { ok: false, code: "TERM_SESSION_ENDED", why: "the session ended" };
  const front = reporterInFront(facts);
  if (!front.ok) return front;
  if (facts.troubled) return { ok: false, code: "TERM_SUBMIT_CHANGED", why: "the app asked for an answer or lost its state while this was being checked" };
  if (facts.state === "blocked") return { ok: false, code: "TERM_SUBMIT_BLOCKED", why: "the app is waiting for an answer" };
  if (facts.state === "error") return { ok: false, code: "TERM_SUBMIT_APP_ERROR", why: "the app reported an error" };
  if (facts.state === "unknown" || facts.lost) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "the app state could not be confirmed" };
  return { ok: true };
}

/**
 * 보고한 그 프로그램이 지금도 전경인가 — {@link evaluateAgentInput} 의 전경 비교만(05·07 과 03 질문 답이 같이 쓴다 · 0.21.3). 통과면 그 우두머리.
 * 셸이 전경·신원 없음·우두머리 교체·보고 뒤 합류했을 수 있는 구성원은 거절한다. 순수 함수.
 */
export function reporterInFront(facts: Pick<AgentInputFacts, "identity" | "now" | "shellRoot" | "launchRoot"> & {
  /**
   * 우두머리의 실행 파일이 그 도구 자신인가(03 질문 답 — Claude). 그렇다면 포장이 없다 — 늦게 든 구성원은 그 도구의 자식이다(launchRoot 와 같은 근거 ·
   * 12-19 실측: Claude 우두머리 아래 보고 뒤에 든 caffeinate·ps). 없으면 지금처럼 늦게 든 구성원을 거절한다.
   */
  toolLeader?: (exe: string) => boolean;
}): { ok: true; leader: ForegroundId } | { ok: false; code: string; why: string } {
  if (!facts.now.ok) return { ok: false, code: "TERM_AGENT_NOT_FRONT", why: `the program in front could not be seen (${facts.now.reason})` };
  const shell = (sight: ForegroundGroup): boolean => facts.shellRoot !== undefined && sight.members.some((member) => member.pid === facts.shellRoot);
  if (shell(facts.now.group)) return { ok: false, code: "TERM_AGENT_NOT_FRONT", why: "the session's shell is in front, not an agent" };
  if (!facts.identity) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "no app on this session reported its state" };
  const { reportedAt, sight: reported } = facts.identity;
  if (!reported.ok) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: `the program that reported its state could not be seen (${reported.reason})` };
  if (shell(reported.group)) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "the session's shell was in front when the app reported its state" };
  const [was, now] = [reported.group, facts.now.group];
  const leader = was.members.find((member) => member.pid === was.group);
  if (!leader) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "the leader of the program in front had already exited when the app reported its state" };
  if (was.group !== now.group || !now.members.some((alive) => alive.pid === leader.pid && alive.started === leader.started && alive.exe === leader.exe)) {
    return { ok: false, code: "TERM_AGENT_NOT_FRONT",
      why: "the program in front is not the one that reported its state (it exited, went to the background or was replaced)" };
  }
  // ★OSC 는 누가 냈는지 모른다 — 보고 뒤에 그룹에 들어왔을 수 있는 구성원(해상도 안 애매함 포함)이 있으면, 보고한 프로그램이 끝나고 같은 그룹의 다른
  //   프로그램(포장 아래 cat 등)이 남았을 수 있다. 우두머리는 그룹을 만든 프로세스라 늦게 든 손님일 수 없다.
  //   ★holder 가 직접 실행한 도구가 우두머리면 포장이 없다 — 늦게 든 구성원은 그 도구의 자식이라 거절하지 않는다(0.21.0 실물: 작업자 첫 제출이 매번 거절될 수 있었다).
  const own = leader.pid === facts.launchRoot || facts.toolLeader?.(leader.exe) === true;
  const late = own ? undefined : now.members.find((member) => member.pid !== now.group && member.startedBy > reportedAt);
  if (late) {
    return { ok: false, code: "TERM_AGENT_NOT_FRONT", why: `process ${late.pid} may have joined the program in front after the app reported, so it cannot be told apart` };
  }
  return { ok: true, leader };
}

/**
 * 넣기 한 건의 끝 → 결과(05 우편 넣기·07 작업자 첫 입력 공통 · 설계 05 «5.4»·07 «7.3»). 오류 없음 = submitted · 본문 뒤 Enter 못 씀 = partial ·
 * 쓰기가 던짐 = unknown · 그 밖(쓰기 전 거절·준비 실패) = not-sent. 순수 함수.
 */
export function agentInputResult(error: unknown): { result: InsertResult; code?: string } {
  if (error === undefined) return { result: "submitted" };
  const code = errorCode(error);
  return { result: code === "TERM_SUBMIT_PARTIAL" ? "partial" : code === "TERM_SUBMIT_UNKNOWN" ? "unknown" : "not-sent", code };
}

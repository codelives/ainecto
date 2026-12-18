import type { ForegroundProbe } from "../os/launch";
import { encodeMailJson } from "./mailbox";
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

/** 전경 그룹의 우두머리 — pid·생성 시점·실행 파일(macOS 실행 이름 · Linux /proc/<pid>/exe). 셋이 같아야 같은 프로세스다. */
export interface ForegroundId {
  pid: number;
  started: string;
  exe: string;
}

/** 한 번 본 전경 — 모르면 왜 모르는지 한 줄. */
export type Sight = { ok: true; id: ForegroundId } | { ok: false; reason: string };

/**
 * OS 관찰(launch.foregroundChain) → 전경 우두머리. ★holder 가 등록한 PTY 자식에서 이어지는 계보만 인정한다 — 우두머리가 없거나(끝남·그룹만 남음),
 * 이 PTY 의 전경 그룹이 아니거나, 계보가 그 PTY 자식에 닿지 않으면 관찰 실패.
 */
export function foregroundOf(probe: ForegroundProbe, ptyPid: number): Sight {
  if (!probe.ok) return probe;
  const group = probe.pty.tpgid;
  const leader = probe.chain[0];
  if (group <= 0) return { ok: false, reason: "the terminal has no foreground process group" };
  if (!leader || leader.pid !== group) return { ok: false, reason: `the leader of the foreground group ${group} is not running` };
  if (leader.pgid !== group || leader.tpgid !== group) return { ok: false, reason: `process ${leader.pid} is not in front of this terminal` };
  if (probe.chain.at(-1)?.pid !== ptyPid) return { ok: false, reason: `process ${leader.pid} was not started from this session` };
  return { ok: true, id: { pid: leader.pid, started: leader.started, exe: leader.exe } };
}

export interface AgentInputFacts {
  /** 마지막 상태 보고 때 본 전경 — 보고가 없으면 undefined. 보고한 «그 도구»의 신원이다. */
  reporter: Sight | undefined;
  /** 지금 전경. */
  now: Sight;
  /** 셸로 연 세션(명령 없음)의 PTY 자식 pid — 그 셸 자신은 에이전트가 아니다. 명령으로 연 세션은 undefined. */
  shellRoot?: number;
  /** OSC 7501 집계(ProgramStatus.agentState — 어느 id 든 blocked 면 blocked). */
  state: AgentState;
  /** 보고하던 앱의 상태를 잃었나(리셋·잘림·해석 불가). */
  lost: boolean;
  /** 확인을 시작한 뒤(본문 전) 또는 본문을 쓴 뒤(Enter 전) 차단·상태 상실을 한 번이라도 봤나 — 지금 풀렸어도 거절한다. */
  troubled: boolean;
  ended: boolean;
}

export type AgentVerdict = { ok: true } | { ok: false; code: string; why: string };

/** 넣기 직전 두 확인 — 통과면 ok. 거절 코드는 03 사용자 제출과 같은 뜻이면 같은 코드를 쓴다. 순수 함수. */
export function evaluateAgentInput(facts: AgentInputFacts): AgentVerdict {
  if (facts.ended) return { ok: false, code: "TERM_SESSION_ENDED", why: "the session ended" };
  if (!facts.now.ok) return { ok: false, code: "TERM_AGENT_NOT_FRONT", why: `the program in front could not be seen (${facts.now.reason})` };
  if (facts.shellRoot !== undefined && facts.now.id.pid === facts.shellRoot) {
    return { ok: false, code: "TERM_AGENT_NOT_FRONT", why: "the session's shell is in front, not an agent" };
  }
  if (!facts.reporter) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "no app on this session reported its state" };
  if (!facts.reporter.ok) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: `the program that reported its state could not be seen (${facts.reporter.reason})` };
  const [was, now] = [facts.reporter.id, facts.now.id];
  if (was.pid !== now.pid || was.started !== now.started || was.exe !== now.exe) {
    return { ok: false, code: "TERM_AGENT_NOT_FRONT", why: "the program in front is not the one that reported its state (it exited, went to the background or was replaced)" };
  }
  if (facts.troubled) return { ok: false, code: "TERM_SUBMIT_CHANGED", why: "the app asked for an answer or lost its state while this was being checked" };
  if (facts.state === "blocked") return { ok: false, code: "TERM_SUBMIT_BLOCKED", why: "the app is waiting for an answer" };
  if (facts.state === "error") return { ok: false, code: "TERM_SUBMIT_APP_ERROR", why: "the app reported an error" };
  if (facts.state === "unknown" || facts.lost) return { ok: false, code: "TERM_SUBMIT_UNVERIFIED", why: "the app state could not be confirmed" };
  return { ok: true };
}

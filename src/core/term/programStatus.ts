import type { BoundaryEvent } from "./queryFilter";

/**
 * 앱 상태(OSC 7501 program status) — 세션마다 하나, 세션 경계 필터(queryFilter.ts)가 끝낸 시퀀스만 받는다(순수 — 입출력 없음).
 * 설계: _workspace/design/ainecto-term-session-mailbox-design.md «5 어떤 화면을 믿을 수 있는가» · «14 01».
 * 명세: https://www.superlogical.com/rex/docs/build/program-status — 질의 `OSC 7501 ; ? ST` 에 같은 꼴로 답하면 앱이 보고를 보낸다.
 *
 * ★상태는 출력·제목·화면 문구에서 추측하지 않는다 — 이 보고만 본다. `msg`·`title` 의 글은 검사만 하고 저장·표시·로그에 쓰지 않는다.
 * ★루트(id 없음)와 하위 id 를 따로 둔다 — 하위 blocked 를 루트 idle 이 덮지 않는다(명세 «A child's state does not replace its parent's»).
 * ★해석하지 못한 보고·상한을 넘어 잘린 보고·화면 초기화(RIS)·셸 프롬프트(OSC 133 A)는 그때까지의 증거를 모두 버린다 → «상태 모름».
 *   (명세는 해석 못 한 보고를 무시하지만, 설계는 잘린 기록·초과·리셋을 상태 불명으로 둔다 — 놓친 blocked 를 옛 상태로 가리지 않는다.)
 */

/** 앱이 보고하는 상태(명세의 state 값 — clear 는 상태가 아니라 동작). */
type ReportedState = "idle" | "working" | "done" | "blocked" | "error";

/** `term ls --json` 의 agentState — 보고한 상태 다섯에 «상태 모름»(보고 없음·구 holder·증거 폐기). */
export type AgentState = ReportedState | "unknown";

export const AGENT_STATES: readonly AgentState[] = ["idle", "working", "done", "blocked", "error", "unknown"];

export function isAgentState(value: unknown): value is AgentState {
  return typeof value === "string" && (AGENT_STATES as readonly string[]).includes(value);
}

/** 앱이 보내는 지원 질의의 OSC 본문 — 세션 경계에서 holder 가 한 번 답하고, 어느 화면에도 보내지 않는다(queryFilter.ts). */
export const PROGRAM_STATUS_QUERY = "7501;?";

const REPORT_PREFIX = "7501;";
const REPORTED_STATES: readonly string[] = ["idle", "working", "done", "blocked", "error"];

/** 명세의 상한(«Limits») — 우리가 정한 값이 아니라 명세 문법이다. 시퀀스 4096 바이트에서 머리(ESC ])·끝(ESC \)을 뺀 것이 본문 상한. */
const SPEC_LIMITS = {
  payloadBytes: 4096 - 4,
  keyBytes: 16,
  idBytes: 128,
  idDepth: 8,
  msg: { encoded: 2732, decoded: 2048 },
  title: { encoded: 256, decoded: 192 },
  /** 터미널 하나의 기록 수 — 넘치면 «초과»로 증거를 버린다(명세는 오래된 것부터 내보내지만 설계는 초과를 상태 불명으로 둔다). */
  records: 256,
} as const;

const KEY = /^[a-z]+$/;
const VALUE = /^[A-Za-z0-9_.,+/=-]*$/;
const ID_SEGMENT = /^[A-Za-z0-9_.+-]{1,32}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

type Report = { action: "set"; id: string; state: ReportedState } | { action: "clear"; id: string | undefined };

export class ProgramStatus {
  /** id → 상태. 루트는 "". */
  private readonly records = new Map<string, ReportedState>();
  /** 상태 판본 — 기록이 실제로 바뀔 때마다 오른다(사용자 제출이 본문과 Enter 사이의 변화를 본다 — term 우편함 03). */
  private changes = 0;
  /** 보고하던 앱의 증거를 리셋·잘림·해석 불가로 잃었다(상태 모름이 «처음부터 보고 없는 셸»이 아니다). 셸 프롬프트·새 보고가 풀어 준다. */
  private evidenceLost = false;

  /** 세션 경계가 끝낸 시퀀스 하나 — 지원 질의면 PTY 로 돌려줄 답을 돌려준다(그 밖은 undefined). */
  observe(event: BoundaryEvent): string | undefined {
    const before = this.snapshot();
    const reply = this.take(event);
    if (this.snapshot() !== before) this.changes += 1;
    return reply;
  }

  /** 상태 판본 — 같으면 그 사이 기록(어느 id 든)이 한 번도 바뀌지 않았다. */
  revision(): number {
    return this.changes;
  }

  /** 지금 상태를 보고하는 앱이 있나(어느 id 든 기록이 있다) — 처음부터 보고 없는 셸·셸 프롬프트 뒤·앱이 스스로 지운 뒤는 false. */
  reporting(): boolean {
    return this.records.size > 0;
  }

  /** 보고하던 앱의 상태를 잃었나 — 처음부터 보고 없는 셸·셸 프롬프트 뒤·앱이 스스로 지운 뒤는 false. */
  lost(): boolean {
    return this.evidenceLost;
  }

  private snapshot(): string {
    return `${this.evidenceLost}|${[...this.records].map(([id, state]) => `${id}=${state}`).join(",")}`;
  }

  /** 증거를 버린다 — 보고하던 앱이 있었으면 «상태 상실». */
  private discard(): void {
    if (this.records.size > 0) this.evidenceLost = true;
    this.records.clear();
  }

  private take(event: BoundaryEvent): string | undefined {
    switch (event.kind) {
      case "reset":
        this.discard();
        return undefined;
      case "osc-truncated":
        if (event.head.startsWith(REPORT_PREFIX)) {
          this.discard();
        }
        return undefined;
      case "osc":
        if (event.payload === PROGRAM_STATUS_QUERY) {
          // 질의의 종결 글자를 따른다 — BEL 이면 BEL, 그 밖(ESC \ · C1 ST)은 7비트 ST.
          return `\x1b]${PROGRAM_STATUS_QUERY}${event.terminator === "\x07" ? "\x07" : "\x1b\\"}`;
        }
        if (/^133;A(;|$)/.test(event.payload)) {
          // 새 셸 프롬프트 — 앱이 끝나고 셸로 돌아왔다(상태 없는 셸 — 상실이 아니다).
          this.records.clear();
          this.evidenceLost = false;
        } else if (event.payload.startsWith(REPORT_PREFIX)) {
          this.apply(parseReport(event.payload.slice(REPORT_PREFIX.length)));
        }
        return undefined;
    }
  }

  /** 어느 id 든 blocked 면 blocked(응답 필요), 아니면 루트 상태, 루트 보고가 없으면 상태 모름. */
  agentState(): AgentState {
    for (const state of this.records.values()) {
      if (state === "blocked") {
        return "blocked";
      }
    }
    return this.rootState();
  }

  /** 루트(id 없음)의 상태만 — 직접 입력 보호가 «새 루트 턴»을 본다(inputQueue.ts). 하위 id 는 보지 않는다. */
  rootState(): AgentState {
    return this.records.get("") ?? "unknown";
  }

  private apply(report: Report | undefined): void {
    if (report === undefined) {
      this.discard();
      return;
    }
    if (report.action === "clear") {
      if (report.id === undefined) {
        this.records.clear();
        return;
      }
      for (const id of [...this.records.keys()]) {
        if (id === report.id || id.startsWith(`${report.id}/`)) {
          this.records.delete(id);
        }
      }
      return;
    }
    this.records.set(report.id, report.state);
    this.evidenceLost = false;
    if (this.records.size > SPEC_LIMITS.records) {
      this.discard();
    }
  }
}

/** 보고 본문(`7501;` 뒤) → 보고. 명세가 «보고 전체를 버린다»고 한 꼴이면 undefined. 잘못된 짝 하나는 건너뛰고, 같은 열쇠는 마지막 값. */
function parseReport(body: string): Report | undefined {
  if (Buffer.byteLength(body, "utf8") + REPORT_PREFIX.length > SPEC_LIMITS.payloadBytes) {
    return undefined;
  }
  const pairs = new Map<string, string>();
  for (const pair of body.split(":")) {
    const equals = pair.indexOf("=");
    const key = pair.slice(0, equals);
    const value = pair.slice(equals + 1);
    if (equals > 0 && KEY.test(key) && key.length <= SPEC_LIMITS.keyBytes && VALUE.test(value)) {
      pairs.set(key, value);
    }
  }
  if (!validText(pairs.get("msg"), SPEC_LIMITS.msg) || !validText(pairs.get("title"), SPEC_LIMITS.title)) {
    return undefined;
  }
  const rawId = pairs.get("id");
  if (rawId !== undefined && !validId(rawId)) {
    return undefined;
  }
  const state = pairs.get("state");
  if (state === "clear") {
    return { action: "clear", id: rawId };
  }
  if (state === undefined || !REPORTED_STATES.includes(state)) {
    return undefined;
  }
  return { action: "set", id: rawId ?? "", state: state as ReportedState };
}

function validId(id: string): boolean {
  const segments = id.split("/");
  return id.length <= SPEC_LIMITS.idBytes && segments.length <= SPEC_LIMITS.idDepth && segments.every((segment) => ID_SEGMENT.test(segment));
}

/** base64 UTF-8(채움 생략 가능) · 상한 · 풀린 글에 제어 문자 없음. 없으면 통과. */
function validText(value: string | undefined, limit: { encoded: number; decoded: number }): boolean {
  if (value === undefined) {
    return true;
  }
  if (value.length > limit.encoded || !BASE64.test(value) || value.replace(/=+$/, "").length % 4 === 1) {
    return false;
  }
  const bytes = Buffer.from(value, "base64");
  const text = bytes.toString("utf8");
  return bytes.length <= limit.decoded && !text.includes("�") && !/[\u0000-\u001f\u007f-\u009f]/.test(text);
}

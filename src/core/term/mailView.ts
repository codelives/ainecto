import type { MailCounts } from "./mailbox";
import { MAIL_SKIPS, type MailSkip } from "./mailLaunch";
import { isUuid } from "./paths";
import type { AgentState } from "./programStatus";
import { TERM_AGENT_TOOLS, type TermAgentTool } from "./termRules";

/**
 * 웹 우편 조작의 계약(term 우편함 05c · 설계 _workspace/design/ainecto-term-mail-05-impl-design.md «6.1») — 순수 함수만. HTTP·데몬·우편함 I/O 0.
 * 화면(frame)에 싣는 {@link MailView}, 봉인 답({@link mailAnswer}), holder 실패 코드 → 사유({@link mailReasonOf}) 를 여기 한 곳에서 만든다.
 * ★우편 본문·붙여넣기 바이트는 어느 값에도 없다 — 웹은 대상·건수·사유·결과만 안다.
 * 세 저장소 공통 예시: test/fixtures/mail05c-contract.json(api·front 와 같은 파일).
 */
/**
 * 사유 허용값(계약 G — api·front 와 같은 목록). ★"locked" 는 이 holder 가 더는 만들지 않는다(0.21.6 화면 확인 잠금 제거) — 남기는 까닭은 둘:
 * 세 저장소 공통 계약 파일이 그 값을 싣고, 아직 도는 0.21.5 이하 holder 의 화면·답이 그 값을 실어 오면 다리가 받아야 한다(모르는 값이면 우편 칸을 버린다).
 */
export const MAIL_REASONS = ["empty", "available", "not-agent", "blocked", "unverified", "sending", "submitted", "partial", "unknown", "locked"] as const;
export type MailReason = (typeof MAIL_REASONS)[number];

export type MailAction = "insert" | "drop";
/** insert → submitted·partial·unknown·stale·not-sent · drop → dropped·stale·not-sent·unknown. */
export type MailOutcome = "submitted" | "partial" | "unknown" | "stale" | "not-sent" | "dropped";

/** 봉인 화면의 우편 칸 — 그 채널·인스턴스의 지금 판. opId 는 조작할 수 있을 때만 있는 일회용 표. */
export interface MailView {
  revision: number;
  pending: number;
  /** 미해결 결정에서만 파생한다 — 07 전에는 늘 false. */
  needsUser: boolean;
  droppableCount: number;
  reason: MailReason;
  canInsert: boolean;
  canDrop: boolean;
  opId?: string;
}

/**
 * 봉인 화면의 우편 진행 칸(`mailFlow` · 총괄 자동 수신 설계 «8») — 총괄·작업자 세션에만. 자동 수신 준비와 수, 입력칸에 걸린 안내. 업무·사유 글·본문은 없다.
 * 기존 엄격한 {@link MailView} 옆의 선택 칸이라 모르는 웹은 무시한다. 공통 예시: test/fixtures/mail-flow-contract.json(front 와 같은 파일).
 */
export interface MailFlowView extends MailCounts {
  tool: "ready" | "starting" | "manual";
  reason?: MailSkip;
}

/** 연결에서 사람이 봐야 할 것 — unhandled: 알리고 10분이 지나도 안 읽었다 · mismatch: 마지막 답이 물은 것과 맞지 않아 거절됐다 · decision: 상대가 사람의 판단이 필요하다고 답했다. */
export const PAIR_NOTES = ["unhandled", "mismatch", "decision"] as const;
export type PairNote = (typeof PAIR_NOTES)[number];

/** 세션을 이을 수 없는 까닭 — access: 우편을 명령으로 읽는 agy 를 «모두 허용»이 아닌 권한으로 열었다 · 그 밖은 우편을 붙이지 못한 까닭 그대로. */
export type PairSkip = MailSkip | "access";

/**
 * 봉인 화면의 세션 연결 칸(`mailPair` · 세션 연결 설계 «10») — 이 세션의 우편 준비와 상대들. pairId 가 있으면 이어진 상대(waiting = 그 상대가 아직 안 읽은 글), 없으면 고를 수
 * 있는 상대다. 준비되지 않은 상대에는 까닭 하나(full: 그 상대의 함이 참 · own-full: 이 세션의 함이 참). readOnly: 웹에서 누르는 잇기·끊기가 거절될 PC 연결 — 이어진 상대만 있다.
 * 글·규칙은 없다. 공통 예시: test/fixtures/mail-pair-contract.json(front 와 같은 파일). ★까닭은 늘어날 수 있다 — 읽는 쪽은 모르는 까닭으로 칸을 버리지 않는다.
 */
export interface PairView {
  tool: MailFlowView["tool"];
  reason?: PairSkip;
  readOnly?: true;
  peers: Array<{ instance: string; name: string; label?: string; tool: TermAgentTool | null; ready: boolean; reason?: PairSkip | "starting" | "full" | "own-full"; pairId?: string;
    waiting?: number; note?: PairNote }>;
}

/** 화면 자료를 만드는 사실 — 우편함 판·건수·맨 앞 건의 넣기 상태 + OSC 7501 집계. */
export interface MailFacts {
  revision: number;
  pending: number;
  droppable: number;
  /** 맨 앞 건 — 넣는 중이거나 이미 넣은 결과(없으면 아직 안 넣음). */
  head?: "sending" | "submitted" | "partial" | "unknown";
  state: AgentState;
  /** 루트 보고가 있나 — 없으면 에이전트가 전경이라고 볼 근거가 없다. */
  rooted: boolean;
  lost: boolean;
}

/**
 * 사유 규칙(계약 G) — 빈 우편함 → 맨 앞 건의 넣기 상태 → 차단 → 보고 없음 → 오류·상태 상실 → 가능. ★허용값 자체로 넣기 직전 두 확인을
 * 통과시키지 않는다(holder 가 쓰기 직전에 다시 본다). 폐기는 PTY 를 쓰지 않으므로 상태와 상관없이 버릴 수 있는 건수만 본다.
 */
export function mailView(facts: MailFacts): MailView {
  const reason: MailReason = facts.pending === 0 ? "empty"
    : facts.head !== undefined ? facts.head
      : facts.state === "blocked" ? "blocked"
        : !facts.rooted ? "not-agent"
          : facts.state === "error" || facts.state === "unknown" || facts.lost ? "unverified"
            : "available";
  return { revision: facts.revision, pending: facts.pending, needsUser: false, droppableCount: facts.droppable, reason,
    canInsert: reason === "available", canDrop: facts.droppable > 0 };
}

/** holder 의 실패·실행권 코드 → 사유. 모르는 코드(판 어긋남·표 소비 등)는 사유 없음. */
export function mailReasonOf(code: string): MailReason | undefined {
  switch (code) {
    case "empty":
      return "empty";
    case "busy":
      return "sending";
    case "TERM_AGENT_NOT_FRONT":
      return "not-agent";
    case "TERM_SUBMIT_BLOCKED":
    case "TERM_SUBMIT_CHANGED":
      return "blocked";
    case "TERM_SUBMIT_UNVERIFIED":
    case "TERM_SUBMIT_APP_ERROR":
      return "unverified";
    case "TERM_SUBMIT_PARTIAL":
      return "partial";
    case "TERM_SUBMIT_UNKNOWN":
      return "unknown";
    default:
      return undefined;
  }
}

/** holder `mail-action` 의 결과(다리가 봉인 답으로 옮긴다). */
export interface MailResult {
  action: MailAction;
  outcome: MailOutcome;
  /** 적용 뒤 우편함 판. */
  revision: number;
  reason?: MailReason;
  /** 실제로 버린 건수 — dropped 에만. */
  count?: number;
}

const INSERT_OUTCOMES: readonly MailOutcome[] = ["submitted", "partial", "unknown", "stale", "not-sent"];
const DROP_OUTCOMES: readonly MailOutcome[] = ["dropped", "stale", "not-sent", "unknown"];

/**
 * holder `mail-action` 답 → 결과(순수). 그 조작의 결과 종류·정수 범위·count(dropped 에만 ≥1)·사유가 맞을 때만. 아니면 undefined —
 * 다리는 «모름»(unknown)으로 답한다(이미 들어갔을 수 있다 · 다시 보내지 않는다).
 */
export function readMailResult(data: unknown, action: MailAction): MailResult | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  const outcome = record.outcome as MailOutcome;
  if (record.action !== action || !(action === "insert" ? INSERT_OUTCOMES : DROP_OUTCOMES).includes(outcome) || !isCount(record.revision)) return undefined;
  const dropped = outcome === "dropped";
  if (dropped !== (record.count !== undefined) || (dropped && !(isCount(record.count) && record.count >= 1))) return undefined;
  if (record.reason !== undefined && !(MAIL_REASONS as readonly unknown[]).includes(record.reason)) return undefined;
  return { action, outcome, revision: record.revision, ...(record.reason !== undefined ? { reason: record.reason as MailReason } : {}),
    ...(dropped ? { count: record.count as number } : {}) };
}

/**
 * holder 에 닿지 못했거나 거절된 조작의 결과(순수) — 답을 못 받은 것(unknown = 이미 했을 수 있다)과 쓰기 전 거절(not-sent)만 가른다.
 * revision 은 holder 답이 없으니 웹이 보낸 판 그대로.
 */
export function mailFailure(action: MailAction, revision: number, code: string, unanswered: boolean): MailResult {
  const reason = mailReasonOf(code);
  return { action, outcome: unanswered ? "unknown" : "not-sent", revision, ...(reason !== undefined ? { reason } : {}) };
}

/** 봉인 답 본문(계약 E) — ok 는 submitted·dropped 에만 참. 사유는 성공이 아닐 때만, count 는 dropped 에만. requestN = 그 조작의 웹→PC 번호. */
export function mailAnswer(sent: { opId: string; session: string; instance: string; n: number }, result: MailResult): Record<string, unknown> {
  const ok = result.outcome === "submitted" || result.outcome === "dropped";
  return {
    kind: "mail",
    opId: sent.opId,
    session: sent.session,
    instance: sent.instance,
    ok,
    result: {
      action: result.action,
      requestN: sent.n,
      revision: result.revision,
      outcome: result.outcome,
      ...(!ok && result.reason !== undefined ? { reason: result.reason } : {}),
      ...(result.outcome === "dropped" && result.count !== undefined ? { count: result.count } : {}),
    },
  };
}

/** 연결 조작의 봉인 답 본문 — done: 그렇게 됐다(이미 그랬어도) · refused: 이을 수 없어 바뀐 것이 없다 · unknown: 답을 못 받아 모른다(화면이 진실이다). */
export function pairAnswer(sent: { opId: string; session: string; instance: string; n: number; action: "pair" | "unpair" }, outcome: "done" | "refused" | "unknown"): Record<string, unknown> {
  return { kind: "mail", opId: sent.opId, session: sent.session, instance: sent.instance, ok: outcome === "done",
    result: { action: sent.action, requestN: sent.n, outcome } };
}

const VIEW_KEYS = ["revision", "pending", "needsUser", "droppableCount", "reason", "canInsert", "canDrop"];

/**
 * holder `read` 답의 mail 칸 → 화면 자료(계약 F). 정의한 칸만·범위·관계(버릴 수 ≤ 대기, 버리기면 1건 이상, 넣기면 대기 1건 이상, 조작할 수 있으면 표)가
 * 맞을 때만. 아니면 undefined — 다리는 그 칸 없이 보낸다(웹은 조작을 닫는다).
 */
export function readMailView(data: unknown): MailView | undefined {
  if (!data || typeof data !== "object" || !("mail" in data)) return undefined;
  const value = (data as { mail: unknown }).mail;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const view = value as Record<string, unknown>;
  const keys = Object.keys(view);
  if (!VIEW_KEYS.every((key) => keys.includes(key)) || !keys.every((key) => VIEW_KEYS.includes(key) || key === "opId")) return undefined;
  const count = (key: string): boolean => isCount(view[key]);
  if (!count("revision") || !count("pending") || !count("droppableCount")) return undefined;
  const { pending, droppableCount, canInsert, canDrop, needsUser, reason, opId } = view as unknown as MailView;
  if (typeof needsUser !== "boolean" || typeof canInsert !== "boolean" || typeof canDrop !== "boolean") return undefined;
  if (!(MAIL_REASONS as readonly unknown[]).includes(reason) || droppableCount > pending) return undefined;
  if ((canDrop && droppableCount === 0) || (canInsert && pending === 0)) return undefined;
  if (opId !== undefined && (typeof opId !== "string" || opId === "")) return undefined;
  if ((canInsert || canDrop) !== (opId !== undefined)) return undefined;
  return view as unknown as MailView;
}

const FLOW_COUNTS = ["stored", "notified", "taken", "progress", "results", "decisions"] as const;

/** holder `read` 답의 mailFlow 칸 → 화면 자료. 정의한 칸만·범위·준비와 사유의 짝이 맞을 때만. 아니면 undefined(그 칸 없이 보낸다). */
export function readMailFlow(data: unknown): MailFlowView | undefined {
  if (!data || typeof data !== "object" || !("mailFlow" in data)) return undefined;
  const value = (data as { mailFlow: unknown }).mailFlow;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const view = value as Record<string, unknown>;
  const { tool, reason, notice } = view;
  if (!Object.keys(view).every((key) => key === "tool" || key === "reason" || key === "notice" || (FLOW_COUNTS as readonly string[]).includes(key))) return undefined;
  if (!FLOW_COUNTS.every((key) => isCount(view[key]))) return undefined;
  if (tool !== "ready" && tool !== "starting" && tool !== "manual") return undefined;
  if (tool === "manual" ? !(MAIL_SKIPS as readonly unknown[]).includes(reason) : reason !== undefined) return undefined;
  if (notice !== undefined && notice !== "held" && notice !== "leftover" && notice !== "unknown") return undefined;
  return view as unknown as MailFlowView;
}

const PEER_KEYS = ["instance", "name", "label", "tool", "ready", "reason", "pairId", "waiting", "note"];

/** holder `read` 답의 mailPair 칸 → 화면 자료. 정의한 칸만·이어진 상대에만 있는 칸(waiting·note)의 짝이 맞을 때만. 아니면 undefined(그 칸 없이 보낸다). */
export function readMailPair(data: unknown): PairView | undefined {
  if (!data || typeof data !== "object" || !("mailPair" in data)) return undefined;
  const value = (data as { mailPair: unknown }).mailPair;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { tool, reason, readOnly, peers, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || !Array.isArray(peers) || (tool !== "ready" && tool !== "starting" && tool !== "manual")) return undefined;
  if (tool === "manual" ? typeof reason !== "string" : reason !== undefined) return undefined;
  if (readOnly !== undefined && readOnly !== true) return undefined;
  const sound = peers.every((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const peer = item as Record<string, unknown>;
    const paired = peer.pairId !== undefined;
    return Object.keys(peer).every((name) => PEER_KEYS.includes(name)) && isUuid(String(peer.instance)) && typeof peer.name === "string" && typeof peer.ready === "boolean"
      && (peer.reason === undefined || (!peer.ready && typeof peer.reason === "string")) && (paired || !readOnly)
      && (peer.label === undefined || typeof peer.label === "string") && (peer.tool === null || (TERM_AGENT_TOOLS as readonly unknown[]).includes(peer.tool))
      && (!paired || isUuid(String(peer.pairId))) && (paired ? isCount(peer.waiting) : peer.waiting === undefined)
      && (peer.note === undefined || (paired && (PAIR_NOTES as readonly unknown[]).includes(peer.note)));
  });
  return sound ? value as PairView : undefined;
}

/** 0 이상의 안전한 정수(판·건수). */
function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

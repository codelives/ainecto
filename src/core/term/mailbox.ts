import { createHash, randomBytes, randomUUID } from "node:crypto";
import { TermError } from "./errors";
import { MAIL_ESCALATE_AFTER_MS, MAIL_MAX_BYTES, MAIL_REMIND_AFTER_MS, MAILBOX_MAX_ITEMS } from "./limits";
import { sameOwner, type SessionOwner } from "./protocol";
import type { WebPointer } from "./webNotify";
import type { WorkerStop } from "./workerStops";

/**
 * 세션 우편함(term 우편함 04 · 설계 _workspace/design/ainecto-term-session-mailbox-design.md «2·3»). ★받은 우편과 읽음 상태의 유일한 원본.
 * 세션(TermSession)이 생길 때 빈 우편함이 함께 생기고 세션이 끝나면 본문·수령표·송신 기록째 사라진다 — holder 메모리에만 있다(영구 파일 0).
 * 주소 = 세션 인스턴스 UUID. 이름은 표시용이다. 누가 부르는지(호출자 판정)는 holder 가 정하고 여기는 «이 우편함의 일»만 한다.
 *
 *   저장: 송신 번호는 송신 세션별 1부터 차례대로. 같은 번호·같은 내용은 처음 영수증 · 같은 번호의 다른 내용은 충돌 · 작은 번호는 과거 ·
 *         건너뛴 번호는 순서 오류. 새 번호는 한 동기 구간에서 대상·용량·답장 대상을 본 뒤 수신함 삽입과 송신 기록 갱신을 끝낸다(실패하면 번호를 쓰지 않는다).
 *   읽음: check 는 가장 오래된 한 건을 소비하지 않고 그 건의 수령표와 함께 준다(같은 건 = 같은 표). ack 는 그 표 한 건만 뺀다 —
 *         직전 성공 답은 다시 주고, 기록이 없으면 gone.
 *   넣기(05b · 설계 05 «5.1»): check 와 같은 맨 앞 한 건만 claim 으로 한 요청에 실행권을 준다. 쓰기에 들어선(markWritten) 판본은 결과와 상관없이
 *         다시 넣지 않는다 — ack·폐기로 그 건이 사라질 때 풀린다. 쓰기 전에 끝난 요청(not-sent)은 실행권만 놓는다. 본문 복사본·과거 ID 목록은 두지 않는다.
 *         ★04 의 글은 바뀌지 않으므로 mailId 가 곧 판본이다(같은 ID 의 본문 교체가 생기면 그때 판본을 더한다).
 *   폐기(05b · «5.5»): snapshot 이 센 버릴 수 있는 N건을, 같은 판·같은 건수일 때만 한 동기 구간에서 지운다. 넣는 중인 건은 보호한다.
 *   ★보이는 상태가 바뀌는 곳은 모두 changed() 한 곳을 거친다 — 판을 올리고 알린다.
 *   07(설계 _workspace/design/ainecto-term-mail-07-impl-design.md «8»): 작업자 결과(done)·사람 결정 질문(needsUser)도 같은 송신 번호 순서를 쓴다.
 *         점유 = 미확인 ∪ 열린 결정(겹치면 한 자리). 결과는 자리가 없으면 시도에만 보류(deferred)했다가 빈자리가 나는 공통 경로에서 같은 ID 로 승격한다.
 *   자동 안내(총괄 자동 수신 설계 «2»): 시도 관계의 글만 claimNotice 로 ID·항목 판을 묶어 선점한다 — 웹 넣기와 같은 insert 표시라 둘이 같은 건을 쓰지 못한다.
 *         본문·수령표는 take 가 제출된 묶음에서 한 건씩 준다(수령 기록). check 가 먼저 본 건은 수동으로 넘긴다. 보류 결과의 수령은 승격 뒤에도 같은 표로 잇는다.
 *         수신함에 넣는 곳은 deliver 한 곳이다. 시도 상태는 holder(workerAttempt)가 갖고, 여기는 guard·results 로만 묻는다.
 *   세션 연결(원본은 pairDesk.ts): 사람이 이은 두 세션 사이의 글은 pairId 를 달고 자동 안내된다. 질문은 답을 저장하는
 *         순간 닫힌다(답 없이는 ack 하지 못한다). 물을 때 답 한 건의 자리도 물은 쪽에 잡는다(asked) — 두 함이 질문으로 차도 답은 들어간다.
 *         답은 그 질문이 온 연결이 살아 있는 동안에만 받는다. 연결이 끝나면 표시만 떼어 일반 우편으로 남긴다(unlink).
 *   웹 알림(06): 알림마다 받을 때의 PC 연결 주체(owner)를 붙인다. 연결이 다른 주체로 바뀐 동안은 막힌다(relink) — 이미 붙인 안내로도 못 읽고 세지도 않는다.
 */
export type MailType = "report" | "question";
/** 수신함 항목의 종류 — 04 일반 둘 + 작업자 결과 + 웹 알림(06 — PC 다리가 넣는다. 세션이 보낼 수 없다). */
export type MailKind = MailType | "done" | "notification";
export type Outcome = "succeeded" | "failed";

/** 보내는 한 건 — 송신자는 holder 가 판정한 세션이다(여기 칸이 아니다). */
export interface Letter {
  to: string;
  seq: number;
  type: MailType;
  body: string;
  /** 답장 대상 — 내 우편함에 있는, 받는 쪽이 보낸 질문의 mailId. */
  replyTo?: string;
  /** 시도 관계의 글(총괄 ↔ 그 작업자) — holder 가 확인한 값. 없으면 04 일반 우편(자동 수신 대상 아님). */
  attempt?: { taskId: string; attemptId: string };
  /** 끼어들기로 보냈다 — 재전송 판정에만 쓴다(같은 번호로 이 칸만 바꾸면 다른 글). 실제로 끼어드는 것은 MailWake. */
  interrupt?: true;
  /** 사람이 이은 상대에게(pairDesk) — 연결 번호(지금 이어져 있지 않으면 없음)와 받는 쪽에 보일 보낸 세션의 이름. asksUser = 사람의 판단이 필요하다는 표시(화면용). */
  pair?: { pairId?: string; fromName: string; asksUser?: true };
}

/** 작업자의 사람 결정 질문(07) — 시도 메타데이터는 holder 가 찾은 값. */
export interface DecisionLetter {
  to: string;
  seq: number;
  type: "question";
  needsUser: true;
  taskId: string;
  attemptId: string;
  body: string;
}

/** 작업자 결과(07) — body 는 `{"result","evidence"}` JSON 원문({@link parseResultBody}). */
export interface ResultLetter {
  to: string;
  seq: number;
  type: "done";
  taskId: string;
  attemptId: string;
  outcome: Outcome;
  body: string;
}

export type AnyLetter = Letter | DecisionLetter | ResultLetter;

export interface ResultData {
  result: string;
  evidence: string;
}

/** 시도 결과 — 작업자의 done 또는 보고 없는 종료(holder 출처). */
export type Finding = { kind: "done"; outcome: Outcome; data: ResultData } | { kind: "unconfirmed"; reason: "missing-result" };

/** 결과 참조 — 확정 때 한 번 배정한 수신 순서·ID 와 반영 상태(시도에 산다). */
export interface Notice {
  mailId: string;
  order: number;
  delivery: "deferred" | "queued" | "cleared";
}

/** 결과 참조를 수신함 항목으로 만들 재료. */
export interface ResultRef {
  from: string;
  taskId: string;
  attemptId: string;
  finding: Finding;
}

/** 총괄 우편함이 holder 의 시도 기록에 묻는 곳 — 보류 결과 목록(version = 그 시도의 판), 승격·읽음 알림. */
export interface ResultSource {
  deferred(): Array<{ notice: Notice; ref: ResultRef; version: number }>;
  promoted(mailId: string): void;
  cleared(mailId: string): void;
}

/** 저장 영수증 — 아직 상대가 읽었다는 뜻은 없다. 시도 관계의 글이면 시도, 결과면 그때의 반영(queued·deferred — 뒤에 바뀌지 않는다). */
export interface StoredReceipt {
  status: "stored";
  mailId: string;
  to: string;
  seq: number;
  attemptId?: string;
  delivery?: "queued" | "deferred";
}

/** 한 건의 자료 — 글·작업자 결과·웹 알림을 가리키는 값. */
export type MailData = { body: string } | ResultData | WebPointer;

/** 에이전트에 넣는 자료 — check 한 건에서 수령표·주소·메타데이터를 뺀 것(설계 05 «5.2»). 송신자 글은 data 아래 문자열. */
export interface AgentMail {
  kind: MailKind;
  trusted: false;
  data: MailData;
}

/** 넣기 결과(설계 05 «5.4») — submitted: 두 쓰기 반환 · partial: 본문만(Enter 0) · unknown: 쓰기가 던짐 · not-sent: 쓰기 전에 끝남. */
export type InsertResult = "submitted" | "partial" | "unknown" | "not-sent";

/** 실행권 — 받았거나, 왜 못 받았는지(판이 다름·빈 우편함·다른 요청이 넣는 중·이미 넣은 판본). */
export type ClaimResult = { ok: true; mailId: string; value: AgentMail } | { ok: false; reason: "revision" | "empty" | "busy" | "inserted" };

/** {@link Mailbox.snapshot} — 넣기 결과가 not-sent 면 실행권을 놓으므로 head 에 not-sent 는 없다. */
export interface MailSnapshot {
  revision: number;
  pending: number;
  droppable: number;
  head?: "sending" | Exclude<InsertResult, "not-sent">;
}

export type DropResult = { status: "dropped"; count: number; remaining: number } | { status: "stale" };

/** check 한 건 — 송신자 글은 항상 data 아래 문자열이다. from·replyTo 는 holder 가 정한 메타데이터. */
export interface CheckedMail extends MailExtras {
  kind: MailKind;
  mailId: string;
  receipt: string;
  trusted: false;
  from: string;
  replyTo?: string;
  data: MailData;
  /** 연결한 상대의 질문에만 — 받은 쪽이 할 일({@link ANSWER_PEER}). 상대의 글이 아니라 holder 의 안내다. */
  next?: string;
  /** 이번 한 건을 뺀 대기 수. */
  remaining: number;
}

/** 자동 안내가 아직 제출되지 않은 건 — 상태만(본문·수령표는 제출 뒤 take 나 check 로). */
export interface PendingNotice {
  notice: { noticeId: string; state: NoticeState };
  remaining: number;
}

export type CheckResult = CheckedMail | PendingNotice | { empty: true; remaining: 0 };

/**
 * 자동 안내 한 묶음의 진행(설계 «2») — claimed: 선점(0바이트) · held: 붙였고 Enter 는 아직 · submitted: Enter 뒤 입력칸을 떠남(또는 수령) ·
 * leftover: Enter 뒤에도 입력칸에 남음(제출 누락) · unknown: 제출 여부를 확인할 수 없음. 뒤의 셋은 다시 넣지 않는다.
 */
export type NoticeState = "claimed" | "held" | "submitted" | "leftover" | "unknown";

/** 안내가 고정한 한 건 — 항목 판(보류 결과면 시도 판). */
export interface MailRef {
  mailId: string;
  version: number;
}

/** 자동 안내의 후보 한 건(아직 누구도 선점하지 않은 시도 관계의 미확인·웹 알림) — 본문 없이 관계와 깨움 판단에 쓰는 메타데이터만. */
export interface WakeCandidate extends MailRef, Omit<MailExtras, "taskId" | "attemptId"> {
  kind: MailKind;
  from: string;
  replyTo?: string;
  /** 웹 알림·연결한 상대의 글에는 없다. */
  attemptId?: string;
  pairId?: string;
}

/** 봉인 화면에 싣는 수 — 한 건은 저장·알림·수령 중 하나이고, 진행·결과는 그것과 겹쳐 센다. */
export interface MailCounts {
  stored: number;
  notified: number;
  taken: number;
  progress: number;
  results: number;
  decisions: number;
  notice?: "held" | "leftover" | "unknown";
}

/** 안내의 지금 — 아직 유효한 건과 수령 여부(status 가 보여 준다). */
export interface NoticeView {
  noticeId: string;
  state: NoticeState;
  mails: Array<{ mailId: string; taken: boolean }>;
}

/**
 * take 의 답 — mail: 다음 유효한 한 건(수령 기록) · taken: 이미 준 건의 중복 호출(본문 없음 — 직전 수령 ID) · pending: 아직 제출되지 않은 안내 ·
 * done: 그 묶음에 남은 건이 없음 · gone: 모르는 안내.
 */
export type TakeResult =
  | { status: "mail"; noticeId: string; mail: Omit<CheckedMail, "remaining">; remaining: number }
  | { status: "taken"; noticeId: string; mailId: string }
  | { status: "pending" | "done" | "gone"; noticeId: string };

export type AckResult = { status: "acked"; mailId: string; remaining: number } | { status: "gone" };

export interface MailStatus {
  address: string;
  nextSeq: number;
  pending: number;
  /** 대기 집합이 바뀔 때마다 오른다(도착·확인) — 조회는 올리지 않는다. */
  revision: number;
  /** 다른 세션의 우편을 받는가 — 제어용(PC 연결)·입력 없는 세션은 받지 않는다. */
  accepting: boolean;
}

/** 결정 질문의 답이 온 길 — owner: 사람이 자기 터미널에서(decide) · relayed-user-answer: 사용자가 한 말을 총괄이 그대로 전함(relay). */
export type DecisionSource = "owner" | "relayed-user-answer";

/** 07 메타데이터 — holder 가 정한 값만(외부 입력으로 source·reason·decision 을 정하지 못한다). */
interface MailExtras {
  source?: "holder" | DecisionSource;
  reason?: "missing-result";
  /** 멈춘 작업자 알림의 종류(source=holder · workerStops). */
  stop?: WorkerStop;
  needsUser?: true;
  decision?: "closed";
  taskId?: string;
  attemptId?: string;
  outcome?: Outcome;
  /** 이 질문에 이미 저장한 답의 ID(시도 관계) — 응답 유실 뒤 같은 답을 다시 만들지 않게. */
  answeredBy?: string;
  /** 연결한 상대의 이름(표시용 — 주소는 from) · 연결됐다는 holder 의 알림. */
  fromName?: string;
  link?: "paired";
}

/** 열린 결정 질문 한 건(status --decisions) — 읽음은 바꾸지 않는다. */
export interface DecisionView {
  mailId: string;
  version: number;
  from: string;
  taskId: string;
  attemptId: string;
  unread: boolean;
  trusted: false;
  data: { body: string };
}

/** 닫힌 결정 질문 한 건(status --decisions) — 누가 어떻게 닫았나. 질문·답의 글은 싣지 않는다. */
export interface ClosedDecision {
  mailId: string;
  from: string;
  taskId: string;
  attemptId: string;
  status: "answered" | "dismissed";
  source: DecisionSource;
}

export type DecideAction = { kind: "answer"; body: string } | { kind: "dismiss" };
export type DecideResult = { mailId: string; status: "answered"; replyId: string } | { mailId: string; status: "dismissed" };

/** 한 건의 처리 표시 — 보류 결과는 승격 전부터 갖고, 승격하면 그대로 항목에 옮긴다. */
interface Marks {
  receipt: string;
  /** 넣기 실행권(05b · 자동 안내는 opId = 안내 번호) — 쥔 요청 · 쓰기에 들어섰나 · 끝난 결과(없으면 넣는 중). */
  insert?: { opId: string; written: boolean; result?: InsertResult };
  /** 전용 도구가 가져갔다(take). */
  taken?: true;
}

interface Mail extends Omit<MailExtras, "decision">, Marks {
  mailId: string;
  kind: MailKind;
  from: string;
  replyTo?: string;
  /** 일반 글·질문의 글(결과는 data). */
  body: string;
  data?: ResultData;
  /** 웹 알림이면 가리키는 값(body 는 빈 글)과 그 알림을 받은 PC 연결의 주체. */
  pointer?: WebPointer;
  owner?: SessionOwner;
  /** PC 가 지금 다른 주체로 연결돼 있다 — 읽히지도 안내되지도 세어지지도 않는다({@link Mailbox.relink}). */
  blocked?: true;
  /** 사람이 이은 연결의 글 — 연결이 끝나면 뗀다({@link Mailbox.unlink}). */
  pairId?: string;
  /** check 로 먼저 읽었다 — 자동 안내에서 뺀다(수동 처리). */
  manual?: true;
  /** 본문이 이 세션에 닿았다({@link Mailbox.give}) — 안내에 실린 것만으로는 아니다. */
  given?: true;
  /** 미확인 — ack 가 끈다. 열린 결정 질문은 읽어도 남는다. */
  unread: boolean;
  /** 항목 판본 — 결정이 닫혀 수령표를 바꿀 때 오른다. */
  version: number;
  decision?: "open" | "closed";
}

/** 자동 안내 한 묶음의 기록. */
interface Announced {
  refs: MailRef[];
  state: NoticeState;
  last?: string;
  /** Enter 전에 실린 글을 거뒀다({@link Mailbox.recalled}). */
  recalled?: true;
  /** 실린 글이 온 연결들 — 글을 답하거나 처리해 함에서 사라져도 안내가 끝날 때까지 남는다: 끊긴 연결의 줄인지 원래 글이 있는지에 기대지 않고 안다. */
  pairs: ReadonlySet<string>;
  /** 그중 하나가 끝났다({@link Mailbox.unlink}). */
  cut?: true;
  /** 처음 제출이 확인된 때. */
  at?: number;
  /** 한 번 더 알렸다 — typed: 그 줄이 입력칸에 있고 Enter 는 아직 · done: 끝났다. */
  reminded?: "typed" | "done";
}

const newReceipt = (): string => randomBytes(18).toString("base64url");

/** 아직 Enter 를 누르지 않은 안내인가 — 그 건은 상태만 보여 주고 본문을 주지 않는다. */
const unsent = (state: NoticeState): boolean => state === "claimed" || state === "held";

/** 그 안내의 줄이 입력칸에 있고 Enter 를 누르지 않았나 — 처음이든 한 번 더 알린 것이든. */
const inBox = ({ state, reminded }: Announced): boolean => unsent(state) || reminded === "typed";

/** 처음 알린 지 {@link MAIL_ESCALATE_AFTER_MS} 가 지났나 — 그 뒤로는 화면으로만 알린다. */
const late = (at: number | undefined): boolean => at !== undefined && Date.now() - at >= MAIL_ESCALATE_AFTER_MS;

/** 읽을 수 있는 미확인 — 다른 주체의 웹 알림은 없는 것과 같다. */
const waiting = (mail: Mail): boolean => mail.unread && !mail.blocked;

/** 이미 끊긴 연결의 글인가 — 이름(fromName)은 연결 우편에만 있고, 연결이 끝나면 번호만 뗀다({@link Mailbox.unlink}). */
const cutOff = (mail: Mail): boolean => mail.fromName !== undefined && mail.pairId === undefined;

/** 웹의 넣기·버리기가 다루는 미확인 — 연결한 상대의 글은 뺀다: 본문만 넣거나 버리면 물은 쪽이 끝없이 기다린다. */
const byHand = (mail: Mail): boolean => waiting(mail) && mail.pairId === undefined;

/** 결과 참조(작업자 done·보고 없는 종료) — 시도의 근거라 버리지 않는다. */
function isResult(mail: Mail): boolean {
  return mail.kind === "done" || mail.source === "holder";
}

/** 폐기가 지우는 글 — 미확인 일반 글 중 넣는 중이 아닌 것. 결과 참조·열린 결정 질문은 지우지 않는다. */
function isDroppable(mail: Mail): boolean {
  return byHand(mail) && !isResult(mail) && mail.decision !== "open" && (mail.insert === undefined || mail.insert.result !== undefined);
}

/** 안내의 Enter 뒤 제출이 확인되지 않았을 때의 고정 안내(holder 출처 question). */
const NOTICE_UNCONFIRMED = "A mail notice for this worker was typed and Enter was pressed, but it was not confirmed as submitted; it may still be in the worker's input box. "
  + "The mail itself is stored. Check status --attempt first. If the worker does not take it, ask the user to look at its screen. Do not send the same instruction again.";

/**
 * 연결한 상대가 물었을 때 할 일 — ★이 글 한 곳. 연결 알림·status 의 규칙(pairDesk)·질문 곁의 next·우편 도구의 설명(mailBridge)이 모두 이것을 싣는다:
 * 회신은 바로, 요청한 행동은 맡은 범위에서만, 사람의 결정이 필요하면 사유를 답한다, 되묻지 않는다.
 */
export const PEER_DUTY = "Answer now and do not ask whether to answer. Do what it asks only within what your user already gave this session to do (such as reading and running checks). "
  + "If that needs your user's decision (merging, deploying, paying and deleting always do) or you could not do it, answer with the reason. Do not send the same question back.";

/** 연결한 상대의 질문 곁에 늘 싣는다 — 연결 알림을 잊었거나(대화 압축) 규칙을 조심스럽게 읽은 앱이 «답해도 되나»를 사용자에게 되묻고 멈춘다(실물 12-24 Codex 0.178.0). */
const ANSWER_PEER = `The user connected this session with the sender. ${PEER_DUTY} The answer is a report to the sender with this mailId as the reply target.`;

/** 연결한 상대에게 일반 우편으로 묻거나 답하려 했다 — 그러면 상대가 깨지 않고 질문도 닫히지 않는다. */
export const usePeerMail = (to: string): TermError => new TermError("TERM_BAD_REQUEST", `The user connected this session with ${to}. Send this with --peer `
  + "(ainecto term mail send --peer) so that it is announced there; nothing was stored.");

/** 보고 없는 종료의 고정 안내(holder 출처 report). */
const MISSING_RESULT = "The worker ended before sending a result. Exit does not prove success; treat the task as unconfirmed and check its records.";

export class Mailbox {
  private items: Mail[] = [];
  private revisionValue = 0;
  /** 이 세션이 보낸 마지막 성공 — 번호·정규화한 요청의 지문·처음 영수증. */
  private sent: { seq: number; fingerprint: string; receipt: StoredReceipt } | undefined;
  /** 직전 성공 ack — 같은 표를 다시 내면 같은 답. */
  private lastAck: { receipt: string; result: AckResult } | undefined;
  private closed = false;
  /** 닫힌 결정 질문의 기록 — 오래된 것부터 MAILBOX_MAX_ITEMS 건까지. */
  private closedDecisions: ClosedDecision[] = [];
  /** 결과 참조에 배정한 마지막 수신 순서. */
  private orders = 0;
  /** 총괄 우편함이면 holder 의 시도 기록(07c 가 단다) — 빈자리 승격·읽음 알림. */
  results: ResultSource | undefined;
  /** 자동 안내 번호 → 고정한 건·진행·직전 수령({@link Announced}). 유효한 건이 없어지고 줄이 입력칸을 떠나면 지운다. */
  private readonly notices = new Map<string, Announced>();
  /** 연결한 상대에게 묻고 아직 답을 받지 못한 질문 → 그 연결. 답 한 건씩의 자리를 잡아 둔다({@link room}) — 두 함이 질문으로 차도 서로 답할 수 있다. */
  private readonly asked = new Map<string, string>();
  /** 연결한 상대의 글을 지금 다뤄도 되나(pairDesk 가 단다) — 이 PC 가 세션의 소유자로 연결돼 있지 않은 동안은 없는 것과 같다. */
  peersOpen: () => boolean = () => true;
  /** 우편 도구 없이 명령으로 답하는 세션이면 그 명령(pairDesk 가 단다) — 연결한 상대의 질문 곁에 답하는 법을 그대로 싣는다. */
  peerCli: string | undefined;
  /** 마지막으로 다 처리한 안내 — 뒤따르는 take 에 done 으로 답한다. */
  private finishedNotice: string | undefined;
  /** 시도 → 그 시도의 글 중 이 세션에 본문이 닿은 수({@link give}). */
  private readonly heardCounts = new Map<string, number>();
  /** 아직 보류(deferred)인 결과의 처리 표시 — 승격 때 항목으로 옮긴다. */
  private readonly early = new Map<string, Marks>();

  constructor(
    /** 주소 = 세션 인스턴스 UUID. */
    readonly address: string,
    readonly accepting: boolean,
    /** 보이는 상태가 바뀌었다(changed) — 세션이 화면·목록을 보는 쪽에 알린다. */
    private readonly onChange?: () => void,
  ) {}

  status(): MailStatus {
    return { address: this.address, nextSeq: (this.sent?.seq ?? 0) + 1, pending: this.unread(), revision: this.revisionValue, accepting: this.accepting };
  }

  /**
   * 이 우편함(송신자)에서 `recipient` 로 한 건 — 없는 주소면 recipient 는 undefined. 일반 글·결정 질문·결과가 송신 번호 한 순서를 쓴다.
   * guard(07) — 번호·대상·형식 검사를 통과한 뒤, 무엇이든 바꾸기 전에 holder 가 시도를 확인한다(던지면 저장 0·번호 그대로). 결과면 배정할 참조를 받는다.
   */
  send(recipient: Mailbox | undefined, letter: AnyLetter, guard?: (notice: Notice | undefined) => void): StoredReceipt {
    const data = letter.type === "done" ? parseResultBody(letter.body) : undefined;
    const fingerprint = createHash("sha256").update(JSON.stringify([letter.to, letter.type, "replyTo" in letter ? letter.replyTo ?? null : null,
      "needsUser" in letter ? true : null, "attemptId" in letter ? letter.attemptId : "attempt" in letter ? letter.attempt?.attemptId ?? null : null, letter.type === "done" ? letter.outcome : null, "interrupt" in letter,
      // 연결 번호는 넣지 않는다 — 이미 저장한 글의 재전송은 그 뒤 끊었거나 다시 이었어도 처음 영수증이다.
      "pair" in letter ? [letter.pair?.asksUser === true] : null,
      data ? [data.result, data.evidence] : letter.body])).digest("hex");
    const earlier = this.admit(letter.seq, fingerprint);
    if (earlier) return earlier;
    if (letter.to === this.address) throw new TermError("TERM_MAIL_SELF", "You cannot send mail to your own session.");
    const peer = "pair" in letter ? letter.pair : undefined;
    if (peer && peer.pairId === undefined) {
      throw new TermError("TERM_MAIL_NO_RECIPIENT", `You are not connected with ${letter.to}; nothing was stored. Only the user connects sessions. If they disconnected you, `
        + "do not send this another way.");
    }
    if (!recipient || recipient.closed) {
      throw new TermError("TERM_MAIL_NO_RECIPIENT", `No running session in this term holder has the address ${letter.to}; nothing was stored.`);
    }
    if (!recipient.accepting) throw new TermError("TERM_MAIL_NOT_ACCEPTED", `The session ${letter.to} does not receive mail; nothing was stored.`);
    if (!data) checkBody(letter.body);
    if ("replyTo" in letter && letter.replyTo !== undefined) {
      const question = this.items.find((item) => item.mailId === letter.replyTo);
      if (letter.type !== "report" || !question || question.kind !== "question" || question.from !== letter.to) {
        throw new TermError("TERM_MAIL_BAD_REPLY", "--reply-to must name a question in your mailbox sent by the session you reply to, "
          + "and the reply must be a report; nothing was stored.");
      }
      if (letter.attempt) checkAttemptReply(question, letter.attempt.attemptId);
      else checkPeerReply(question, peer?.pairId);
    }
    const notice = letter.type === "done" ? recipient.nextNotice() : undefined;
    // 연결한 상대의 답은 물을 때 잡아 둔 자리에 들어간다.
    const reserved = "replyTo" in letter && letter.replyTo !== undefined && recipient.asked.has(letter.replyTo);
    if (!notice && !reserved && recipient.room() === 0) {
      throw new TermError("TERM_MAIL_FULL", `The mailbox of ${letter.to} is full (${MAILBOX_MAX_ITEMS} mails, counting the answers it waits for); nothing was stored. Try again after it reads some.`);
    }
    if (peer && letter.type === "question" && this.room() === 0) {
      throw new TermError("TERM_MAIL_FULL", "Your own mailbox has no room for the answer; nothing was stored. Read and handle some mail first.");
    }
    guard?.(notice);
    let receipt: StoredReceipt;
    if (letter.type === "done") {
      if (!notice || !data) throw new TermError("TERM_INTERNAL", "The result was not prepared; nothing was stored.");
      recipient.placeResult(notice, { from: this.address, taskId: letter.taskId, attemptId: letter.attemptId, finding: { kind: "done", outcome: letter.outcome, data } });
      receipt = { status: "stored", mailId: notice.mailId, to: letter.to, seq: letter.seq, attemptId: letter.attemptId,
        delivery: notice.delivery === "deferred" ? "deferred" : "queued" };
    } else {
      if (reserved && "replyTo" in letter) recipient.asked.delete(letter.replyTo!);
      const mailId = recipient.deliver("needsUser" in letter
        ? { kind: "question", from: this.address, body: letter.body, needsUser: true, decision: "open", taskId: letter.taskId, attemptId: letter.attemptId }
        : { kind: letter.type, from: this.address, body: letter.body, ...(letter.replyTo !== undefined ? { replyTo: letter.replyTo } : {}), ...letter.attempt,
          ...(peer?.pairId !== undefined ? { pairId: peer.pairId, fromName: peer.fromName, ...(peer.asksUser ? { needsUser: true as const } : {}) } : {}) });
      if (peer?.pairId !== undefined && letter.type === "question") this.asked.set(mailId, peer.pairId);
      const attempt = "attempt" in letter ? letter.attempt : undefined;
      receipt = { status: "stored", mailId, to: letter.to, seq: letter.seq, ...(attempt ? { attemptId: attempt.attemptId } : {}) };
      const question = "replyTo" in letter && letter.replyTo !== undefined ? this.items.find((item) => item.mailId === letter.replyTo) : undefined;
      if (question && attempt) question.answeredBy = mailId;
      if (question && peer) this.answered(question);
    }
    this.sent = { seq: letter.seq, fingerprint, receipt };
    return receipt;
  }

  /** 연결한 상대의 질문은 답을 저장하는 순간 닫힌다(오르카와 같다) — 습관으로 뒤따르는 ack 에는 처리했다고 답한다. */
  private answered(question: Mail): void {
    this.items = this.items.filter((item) => item !== question);
    this.changed();
    this.freed();
    this.lastAck = { receipt: question.receipt, result: { status: "acked", mailId: question.mailId, remaining: this.unread() } };
  }

  /** 송신 번호 판정(04) — 같은 번호·같은 지문이면 처음 영수증(대상 재조회 전), 다른 지문·과거·건너뜀은 던진다, 새 번호면 undefined. */
  private admit(seq: number, fingerprint: string): StoredReceipt | undefined {
    const last = this.sent?.seq ?? 0;
    // ★중복 번호에 먼저 답한다 — 같은 번호·같은 내용은 수신자가 읽었거나 끝났어도 처음 결과.
    if (this.sent && seq === last) {
      if (this.sent.fingerprint === fingerprint) return this.sent.receipt;
      throw new TermError("TERM_MAIL_SEQ_CONFLICT", `Send number ${seq} was already used for a different mail; nothing was stored. `
        + "Run `ainecto term mail status` for the next number.");
    }
    if (seq <= last) throw new TermError("TERM_MAIL_SEQ_STALE", `Send number ${seq} is older than your last stored mail (${last}); nothing was stored.`);
    if (seq !== last + 1) throw new TermError("TERM_MAIL_SEQ_GAP", `The next send number is ${last + 1}, not ${seq}; nothing was stored.`);
    return undefined;
  }

  /**
   * holder 가 확정한 결과 한 건(보고 없는 종료 등 — 송신 번호 없음)을 이 우편함에. 참조를 배정해 settle 에 먼저 넘기고(던지면 아무것도 안 바뀐다), 자리가 있으면 넣는다.
   */
  deliverResult(ref: ResultRef, settle: (notice: Notice) => void): Notice {
    if (this.closed) throw new TermError("TERM_MAIL_NO_RECIPIENT", `The session ${this.address} has ended; nothing was stored.`);
    const notice = this.nextNotice();
    settle(notice);
    this.placeResult(notice, ref);
    return notice;
  }

  /**
   * holder 의 전달 확인 질문(총괄 자동 수신 설계 «2» Enter 뒤) — 작업자의 말도 사람 결정도 아니다. 자리가 없거나 닫혔으면 넣지 않고 거짓(부르는 쪽이 기록한다).
   */
  deliverCheck(ref: Pick<ResultRef, "from" | "taskId" | "attemptId">): boolean {
    if (this.closed || this.room() === 0) return false;
    this.deliver({ kind: "question", source: "holder", ...ref, body: NOTICE_UNCONFIRMED });
    return true;
  }

  /** 멈춘 작업자 알림 한 건(workerStops) — 넣은 우편의 ID. 자리가 없거나 닫혔으면 넣지 않고 undefined. */
  deliverStop(ref: Pick<ResultRef, "from" | "taskId" | "attemptId">, stop: WorkerStop, body: string): string | undefined {
    if (this.closed || this.room() === 0) return undefined;
    return this.deliver({ kind: stop === "prompt-closed" ? "report" : "question", source: "holder", stop, ...ref, body });
  }

  /** 이 세션이 그 세션과 이어졌다는 알림 한 건 — 부르는 쪽(pairDesk)이 양쪽의 자리({@link room})를 먼저 본다. */
  deliverLink(pairId: string, peer: { address: string; name: string }, body: string): void {
    this.deliver({ kind: "report", source: "holder", link: "paired", pairId, from: peer.address, fromName: peer.name, body });
  }

  /**
   * 연결이 끝났다 — 아직 안 읽은 연결 알림은 없애고, 나머지는 일반 우편으로 남긴다(저절로 안내하지 않고, 답 없이 확인할 수 있다). 이미 안내에 실렸으면 뺀다({@link recall}).
   * 그 연결에 물은 답의 자리도 놓는다. ended = 해제가 아니라 상대 세션이 끝났다 — 이미 온 답은 계속 안내한다(물은 쪽이 끝없이 기다리지 않게).
   */
  unlink(pairId: string, ended: boolean): void {
    const linked = this.items.filter((item) => item.pairId === pairId && !(ended && item.kind === "report" && item.link === undefined));
    const waitedFor = [...this.asked].filter(([, asked]) => asked === pairId);
    const announced = [...this.notices.values()].filter((notice) => notice.pairs.has(pairId));
    if (linked.length === 0 && waitedFor.length === 0 && announced.length === 0) return;
    for (const notice of announced) notice.cut = true;
    for (const [mailId] of waitedFor) this.asked.delete(mailId);
    for (const item of linked) {
      this.recall(item);
      delete item.pairId;
    }
    this.items = this.items.filter((item) => !(linked.includes(item) && item.link !== undefined && !item.given));
    this.changed();
    this.freed();
  }

  /** 그 연결의 상대가 보낸 미확인 — 수(연결 알림은 세지 않는다) · 사람의 판단이 필요하다는 표시 · 알리고 {@link MAIL_ESCALATE_AFTER_MS} 가 지나도 안 읽은 것이 있나(화면·`term mail pairs`). */
  fromPeer(pairId: string): { waiting: number; asksUser: boolean; overdue: boolean } {
    const mails = this.items.filter((item) => waiting(item) && item.pairId === pairId);
    return { waiting: mails.filter((item) => item.link === undefined).length, asksUser: mails.some((item) => item.needsUser === true), overdue: mails.some((item) => {
      return !item.taken && !item.manual && item.insert !== undefined && late(this.notices.get(item.insert.opId)?.at);
    }) };
  }

  /** 그 안내에 아직 받아 가지 않은 연결 우편이 있나. */
  untaken(noticeId: string): boolean {
    return this.noticeRefs(noticeId).some(({ mailId }) => this.items.some((item) => item.mailId === mailId && item.pairId !== undefined && !item.taken));
  }

  /** 지금 한 번 더 알릴 안내 — 처음 제출하고 {@link MAIL_REMIND_AFTER_MS} 가 지났고 아직 다시 알리지 않은 연결 우편({@link remindable}). */
  reminder(): string | undefined {
    return [...this.notices].find(([noticeId, { at, reminded }]) => at !== undefined && reminded === undefined && Date.now() - at >= MAIL_REMIND_AFTER_MS
      && this.remindable(noticeId))?.[0];
  }

  /** 그 안내를 한 번 더 알려도 되나 — 안 받아 간 연결 우편이 있고 처음 제출한 지 {@link MAIL_ESCALATE_AFTER_MS} 전이다. 붙일 때와 Enter 직전에 본다. */
  remindable(noticeId: string): boolean {
    const at = this.notices.get(noticeId)?.at;
    return at !== undefined && !late(at) && this.untaken(noticeId);
  }

  /** 그 안내를 한 번 더 붙였다 — 결과와 상관없이 다시 하지 않는다. */
  markReminded(noticeId: string): void {
    const notice = this.notices.get(noticeId);
    if (!notice) return;
    notice.reminded = "typed";
    this.changed();
  }

  /** 한 번 더 붙인 줄이 입력칸을 떠났다 — 붙이지 못하고 끝났으면 할 일이 없다. */
  reminderGone(noticeId: string): void {
    const notice = this.notices.get(noticeId);
    if (notice?.reminded !== "typed") return;
    notice.reminded = "done";
    this.changed();
  }

  /** 까닭이 사라진 멈춤 알림을 거둔다 — 본문이 아직 닿지 않았을 때만. 안내에 이미 실렸으면 그 안내에서도 뺀다({@link recall}). 거뒀으면 참. */
  withdraw(mailId: string): boolean {
    const mail = this.items.find((item) => item.mailId === mailId && item.stop !== undefined && !item.given);
    if (!mail) return false;
    this.recall(mail);
    this.items = this.items.filter((item) => item !== mail);
    this.changed();
    this.freed();
    return true;
  }

  /** 봉인 화면의 우편 진행(본문 없음) — 저장·알림·수령·진행·결과·사람 확인 대기의 수와 입력칸에 걸린 안내. */
  flow(): MailCounts {
    const open = this.items.filter(waiting);
    const deferred = this.deferredMails();
    const marks = [...open, ...deferred.map(({ mail }) => this.early.get(mail.mailId))];
    const results = open.filter((item) => item.kind === "done" || item.reason !== undefined).length + deferred.length;
    // 다시는 누르지 않을 줄은 사람이 봐야 한다 — «남음»으로 보인다.
    const states = [...this.notices].map(([noticeId, notice]) => (this.stray(noticeId) ? "leftover" : notice.reminded === "typed" ? "held" : notice.state));
    const stuck = (["leftover", "unknown", "held"] as const).find((state) => states.includes(state));
    return { stored: marks.filter((mark) => !mark?.insert && !mark?.taken).length, notified: marks.filter((mark) => mark?.insert && !mark.taken).length,
      taken: marks.filter((mark) => mark?.taken).length, progress: open.filter((item) => item.kind === "report" && item.reason === undefined && item.pairId === undefined).length,
      results, decisions: this.decisions().length, ...(stuck ? { notice: stuck } : {}) };
  }

  /** status --decisions 의 답 — 열린 질문과, 닫힌 질문이 닫힌 길. */
  decisionLog(): { decisions: DecisionView[]; closed: ClosedDecision[] } {
    return { decisions: this.decisions(), closed: this.closedDecisions };
  }

  /** 열린 결정 질문들 — 수신 순서. 읽음은 바꾸지 않는다. */
  decisions(): DecisionView[] {
    return this.items.filter((item) => item.decision === "open").map((item) => ({ mailId: item.mailId, version: item.version, from: item.from,
      taskId: item.taskId ?? "", attemptId: item.attemptId ?? "", unread: item.unread, trusted: false, data: { body: item.body } }));
  }

  /**
   * 사람의 결정(07 «8.2») — 열린 질문 하나를 답(작업자 수신함에 owner 출처 report 저장)과 함께 또는 답 없이 닫는다. 한 동기 구간 — 실패하면 열린 채.
   * attemptId = holder 가 본 그 작업자의 현재 시도. 읽은 질문은 지우고, 미확인 질문은 닫힌 채 남겨 판본·수령표를 바꾼다.
   * source 가 relayed-user-answer 면 총괄 자신이 닫은 것이라 미확인이어도 지운다(그 수령표의 ack 는 gone).
   */
  resolveDecision(mailId: string, action: DecideAction, worker: Mailbox | undefined, attemptId: string, source: DecisionSource = "owner"): DecideResult {
    const question = this.items.find((item) => item.mailId === mailId && item.decision === "open");
    if (!question) throw new TermError("TERM_MAIL_GONE", `No open decision has the id ${mailId}; nothing was changed.`);
    if (question.attemptId !== attemptId) throw new TermError("TERM_ATTEMPT_STALE", "The question belongs to an earlier attempt; nothing was changed.");
    let replyId: string | undefined;
    if (action.kind === "answer") {
      if (!worker || worker.closed || !worker.accepting || worker.address !== question.from) {
        throw new TermError("TERM_MAIL_NO_RECIPIENT", `The worker ${question.from} is not running; close the question with --dismiss instead.`);
      }
      checkBody(action.body);
      if (worker.room() === 0) {
        throw new TermError("TERM_MAIL_FULL", `The worker ${question.from} already has ${MAILBOX_MAX_ITEMS} unread mails; the question stays open.`);
      }
      replyId = worker.deliver({ kind: "report", source, from: this.address, replyTo: mailId, attemptId, body: action.body });
    }
    if (question.unread && source === "owner") {
      question.decision = "closed";
      question.version += 1;
      question.receipt = newReceipt();
      // 새 판본이다 — 옛 판본에 준 실행권·수령은 무효(쥔 쪽은 holds 로 안다).
      delete question.insert;
      delete question.taken;
      delete question.manual;
    } else {
      this.items = this.items.filter((item) => item !== question);
    }
    this.closedDecisions = [...this.closedDecisions, { mailId, from: question.from, taskId: question.taskId ?? "", attemptId,
      status: replyId === undefined ? "dismissed" as const : "answered" as const, source }].slice(-MAILBOX_MAX_ITEMS);
    this.changed();
    this.freed();
    return replyId === undefined ? { mailId, status: "dismissed" } : { mailId, status: "answered", replyId };
  }

  /** 새 글이 쓸 수 있는 빈자리 — 용량에서 가진 글과 기다리는 답({@link asked})의 자리를 뺀 것. ★용량 판정은 모두 여기 한 곳이다. 웹 알림의 다리는 이만큼만 읽는다. */
  room(): number {
    return Math.max(0, MAILBOX_MAX_ITEMS - this.items.length - this.asked.size);
  }

  /** 웹 알림 한 쪽(06) — 부르는 쪽이 자리({@link room})를 먼저 본다. owner = 받은 PC 연결의 주체. 안 읽은 같은 알림은 새 판으로 바꿔 맨 뒤로(옛 수령표·실행권은 무효). */
  arrive(pointers: readonly WebPointer[], owner: SessionOwner): void {
    for (const pointer of pointers) {
      const old = this.items.find((item) => item.pointer?.id === pointer.id);
      this.items = [...this.items.filter((item) => item !== old), { kind: "notification", from: "web", body: "", pointer, owner, mailId: old?.mailId ?? randomUUID(),
        receipt: newReceipt(), unread: true, version: (old?.version ?? 0) + 1 }];
    }
    if (pointers.length > 0) this.changed();
  }

  /** 구독을 껐거나(모두) 다른 주체로 바꿨다(keep 의 것만 남긴다) — 알림 우편을 이미 안내에 붙인 것까지 버리고 그 수를 준다. */
  dropNotifications(keep?: SessionOwner): number {
    const dropped = this.items.filter((item) => item.owner && !(keep && sameOwner(item.owner, keep)));
    if (dropped.length === 0) return 0;
    for (const item of dropped) this.recall(item);
    this.items = this.items.filter((item) => !dropped.includes(item));
    this.changed();
    this.freed();
    return dropped.length;
  }

  /**
   * PC 연결의 주체가 정해졌다 — 다른 주체의 알림은 막고, 그 주체의 것은 다시 연다(새로 안내된다). 이미 받아 간 알림은 표시를 남겨 처리했다고(ack) 할 수 있고
   * 돌아와도 다시 안내하지 않는다.
   */
  relink(owner: SessionOwner): void {
    const turned = this.items.filter((item) => item.owner && sameOwner(item.owner, owner) === (item.blocked === true));
    if (turned.length === 0) return;
    for (const item of turned) {
      if (item.blocked) delete item.blocked;
      else {
        item.blocked = true;
        this.recall(item);
      }
    }
    this.changed();
  }

  /** 자동 안내가 고정한 알림(웹 알림·멈춘 작업자)을 도로 거둔다 — 아직 받아 가지 않은 건은 그 안내에서 빠지고, Enter 전이면 그 안내에 적는다. */
  private recall(item: Mail): void {
    const notice = item.insert && this.notices.get(item.insert.opId);
    if (!notice || item.taken || item.manual) return;
    delete item.insert;
    if (unsent(notice.state)) notice.recalled = true;
  }

  /** 거둔 뒤 읽을 것이 남지 않은 안내인가 — 붙어 있어도 Enter 를 누를 까닭이 없다. */
  recalled(noticeId: string): boolean {
    return this.notices.get(noticeId)?.recalled === true && this.noticeRefs(noticeId).length === 0;
  }

  /**
   * 입력칸에 남았지만 어떤 까닭으로도(다른 우편이 기다려도) Enter 를 누르지 않을 줄인가 — 사람이 지워야 다음 안내가 들어간다:
   * 끊긴 연결의 줄인데 그 줄로 읽을 다른 글이 없다 · 처음 알린 지 10분이 지난 재알림이다({@link late}).
   */
  stray(noticeId: string): boolean {
    const notice = this.notices.get(noticeId);
    if (!notice || !inBox(notice)) return false;
    return (notice.reminded === "typed" && late(notice.at)) || (notice.cut === true && this.noticeRefs(noticeId).every(({ mailId }) => this.marksOf(mailId)?.taken === true));
  }

  /** 다음 결과 참조 — 바꾸지 않고 계산만(배정은 {@link placeResult}). */
  private nextNotice(): Notice {
    return { mailId: randomUUID(), order: this.orders + 1, delivery: this.room() > 0 ? "queued" : "deferred" };
  }

  /** 배정을 확정한다 — 자리가 있었으면 넣고, 없으면 보류(시도에만)로 판만 올린다. */
  private placeResult(notice: Notice, ref: ResultRef): void {
    this.orders = notice.order;
    if (notice.delivery === "queued") this.deliver(resultMail(notice.mailId, ref));
    else this.changed();
  }

  /** 수신함에 넣는 한 곳 — 수령표·미확인·판본 1 을 붙이고 판을 올린다. */
  private deliver(mail: Omit<Mail, "mailId" | "receipt" | "unread" | "version"> & { mailId?: string; receipt?: string }): string {
    const mailId = mail.mailId ?? randomUUID();
    this.items.push({ receipt: newReceipt(), ...mail, mailId, unread: true, version: 1 });
    this.changed();
    return mailId;
  }

  /** 빈자리 회복(07 «8.2») — 점유가 줄어드는 공통 경로(ack·결정 종료·폐기)에서 동기로. 보류 결과를 이른 순서부터 같은 ID 로 넣는다(새 글보다 먼저). */
  private freed(): void {
    if (!this.results) return;
    for (const { notice, ref } of [...this.results.deferred()].sort((a, b) => a.notice.order - b.notice.order)) {
      if (this.room() === 0) return;
      // 보류 중에 선점·수령했으면 그 표시를 잇는다 — 안내가 고정한 판도 항목 판(1)으로 옮긴다.
      const marks = this.early.get(notice.mailId);
      this.early.delete(notice.mailId);
      for (const held of this.notices.values()) {
        held.refs = held.refs.map((item) => (item.mailId === notice.mailId ? { ...item, version: 1 } : item));
      }
      this.results.promoted(notice.mailId);
      this.deliver({ ...resultMail(notice.mailId, ref), ...marks });
    }
  }

  /** 본문을 이 세션에 준다(check · take · 웹의 넣기) — 그 뒤로는 거둘 수 없고, 한 건을 한 번만 센다({@link heard}). */
  private give(mail: Mail): void {
    if (mail.given) return;
    mail.given = true;
    if (mail.attemptId !== undefined) this.heardCounts.set(mail.attemptId, this.heard(mail.attemptId) + 1);
  }

  /** 그 시도의 글을 이 세션이 몇 건 받아 보았나(workerStops) — 저장했거나 안내만 들어간 글은 세지 않는다. */
  heard(attemptId: string): number {
    return this.heardCounts.get(attemptId) ?? 0;
  }

  /** 가장 오래된 한 건 — 소비하지 않는다. 먼저 본 건은 자동 안내에서 빼고(수동), 자동 안내가 아직 넣는 중이면 상태만 준다. */
  check(): CheckResult {
    const mail = this.peekPending();
    if (!mail) {
      if (this.items.some(waiting)) throw peersPaused();
      return { empty: true, remaining: 0 };
    }
    const remaining = this.unread() - 1;
    const notice = mail.insert && this.notices.get(mail.insert.opId);
    if (mail.insert && notice && unsent(notice.state)) return { notice: { noticeId: mail.insert.opId, state: notice.state }, remaining };
    mail.manual = true;
    this.give(mail);
    const given = checkedOf(mail);
    return { ...given, ...(given.next !== undefined && this.peerCli !== undefined ? { next: `${given.next} Put the answer on standard input. Send it with: ${this.peerCli} term mail send --peer `
      + `--to ${mail.from} --seq ${this.status().nextSeq} --type report --reply-to ${mail.mailId} --stdin` } : {}), remaining };
  }

  /** 자동 안내의 후보 — 시도 관계의 미확인·연결한 상대의 글·웹 알림 중 아무도 선점·수동 처리하지 않은 것. 수신 순서 그대로, 보류 결과는 그 뒤에 배정 순서로. */
  candidates(): WakeCandidate[] {
    const open = this.items.filter((item) => waiting(item) && !item.insert && !item.manual).map((item) => ({ mail: item, version: item.version }));
    const deferred = this.deferredMails().filter(({ mail }) => !this.early.has(mail.mailId));
    return [...open, ...deferred].flatMap(({ mail, version }) => {
      const { taskId: _task, attemptId, ...extras } = extrasOf(mail);
      return attemptId === undefined && mail.pairId === undefined && mail.kind !== "notification" ? [] : [{ mailId: mail.mailId, version, kind: mail.kind, from: mail.from,
        ...(attemptId !== undefined ? { attemptId } : {}), ...(mail.pairId !== undefined ? { pairId: mail.pairId } : {}),
        ...(mail.replyTo !== undefined ? { replyTo: mail.replyTo } : {}), ...extras }];
    });
  }

  /** 자동 안내 한 묶음을 선점한다(동기) — 지금도 같은 판의 후보인 건만 안내 번호에 고정한다. 남는 건이 없으면 undefined. */
  claimNotice(refs: readonly MailRef[]): string | undefined {
    const open = new Map(this.candidates().map((item) => [item.mailId, item.version]));
    const held = refs.filter((ref) => open.get(ref.mailId) === ref.version).map(({ mailId, version }) => ({ mailId, version }));
    if (held.length === 0) return undefined;
    const noticeId = randomUUID();
    const pairs = new Set<string>();
    for (const { mailId } of held) {
      const insert = { opId: noticeId, written: false };
      const item = this.items.find((candidate) => candidate.mailId === mailId);
      if (item?.pairId !== undefined) pairs.add(item.pairId);
      if (item) item.insert = insert;
      else this.early.set(mailId, { receipt: newReceipt(), insert });
    }
    this.notices.set(noticeId, { refs: held, state: "claimed", pairs });
    this.changed();
    return noticeId;
  }

  /** 안내가 고정한 건 중 아직 유효한 것 — 확인·폐기·결정 변경·수동 처리로 빠진 건은 없다. 모르는 안내면 빈 목록. */
  noticeRefs(noticeId: string): MailRef[] {
    return (this.notices.get(noticeId)?.refs ?? []).filter((ref) => this.heldMail(noticeId, ref) !== undefined);
  }

  /** 안내의 진행을 적는다 — 붙인 순간(held)부터는 결과와 상관없이 다시 넣지 않는다. */
  markNotice(noticeId: string, state: Exclude<NoticeState, "claimed">): void {
    const notice = this.notices.get(noticeId);
    if (!notice || notice.state === state) return;
    notice.state = state;
    if (state === "submitted") notice.at ??= Date.now();
    for (const ref of this.noticeRefs(noticeId)) {
      const insert = this.marksOf(ref.mailId)?.insert;
      if (!insert) continue;
      insert.written = true;
      if (state !== "held") insert.result = state === "submitted" ? "submitted" : "unknown";
    }
    this.changed();
  }

  /** 전달되지 않은 것이 확실한 안내를 놓는다(0바이트, 또는 제출 전에 지워진 것을 확인) — 그 건들은 다시 후보가 된다. */
  releaseNotice(noticeId: string): void {
    if (!this.notices.delete(noticeId)) return;
    for (const item of this.items) if (item.insert?.opId === noticeId) delete item.insert;
    for (const [mailId, marks] of [...this.early]) if (marks.insert?.opId === noticeId) this.early.delete(mailId);
    this.changed();
  }

  /** status 에 싣는 안내 — 지금 다룰 수 없는 연결 우편({@link readable})은 번호도 싣지 않고, 그래서 남는 건이 없으면 그 안내도 뺀다. */
  shownNotices(): NoticeView[] {
    if (this.peersOpen()) return this.noticeViews();
    const hidden = new Set(this.items.filter((item) => !this.readable(item)).map((item) => item.mailId));
    return this.noticeViews().map((view) => ({ ...view, mails: view.mails.filter(({ mailId }) => !hidden.has(mailId)) })).filter((view) => view.mails.length > 0);
  }

  /** 안내의 지금 상태들. */
  noticeViews(): NoticeView[] {
    return [...this.notices].map(([noticeId, { state }]) => ({ noticeId, state,
      mails: this.noticeRefs(noticeId).map(({ mailId }) => ({ mailId, taken: this.marksOf(mailId)?.taken === true })) }));
  }

  /**
   * 제출된 안내에서 다음 유효한 한 건 — 돌려주기 직전에 수령을 기록한다. after = 직전에 받은 mailId(처음이면 없음). 직전 수령과 다르면
   * 중복 호출이라 상태만 준다(원문은 status·check 로 대조한다).
   */
  take(noticeId: string, after?: string): TakeResult {
    const notice = this.notices.get(noticeId);
    if (!notice) return { status: this.finishedNotice === noticeId ? "done" : "gone", noticeId };
    if (unsent(notice.state)) return { status: "pending", noticeId };
    if (notice.last !== undefined && notice.last !== after) return { status: "taken", noticeId, mailId: notice.last };
    const open = this.noticeRefs(noticeId).filter(({ mailId }) => !this.marksOf(mailId)?.taken);
    const mail = open[0] && this.heldMail(noticeId, open[0]);
    const marks = mail && this.marksOf(mail.mailId);
    if (!mail || !marks) return { status: "done", noticeId };
    marks.taken = true;
    const item = this.items.find(({ mailId }) => mailId === mail.mailId);
    if (item) this.give(item);
    notice.last = mail.mailId;
    // 도구가 받았다 — 입력칸에서 확인하지 못했어도 제출된 것이다.
    notice.state = "submitted";
    notice.at ??= Date.now();
    const given = checkedOf({ ...mail, ...marks });
    this.changed();
    return { status: "mail", noticeId, mail: given, remaining: open.length - 1 };
  }

  /** 그 안내가 고정한 판의 글(본문 포함) — 이미 빠진 건이면 undefined. */
  private heldMail(noticeId: string, ref: MailRef): Omit<Mail, keyof Marks | "unread" | "version"> | undefined {
    if (this.marksOf(ref.mailId)?.insert?.opId !== noticeId) return undefined;
    const item = this.items.find((candidate) => candidate.mailId === ref.mailId);
    if (item) return item.unread && !item.manual && item.version === ref.version ? item : undefined;
    return this.deferredMails().find(({ mail, version }) => mail.mailId === ref.mailId && version === ref.version)?.mail;
  }

  private marksOf(mailId: string): Marks | undefined {
    return this.items.find((item) => item.mailId === mailId) ?? this.early.get(mailId);
  }

  /** 보류 결과를 수신함 항목 모양으로 — 배정 순서. */
  private deferredMails(): Array<{ mail: ReturnType<typeof resultMail>; version: number }> {
    return [...(this.results?.deferred() ?? [])].sort((a, b) => a.notice.order - b.notice.order)
      .map(({ notice, ref, version }) => ({ mail: resultMail(notice.mailId, ref), version }));
  }

  /** 수령표 한 건을 미확인에서 뺀다(읽은 일반 글은 버린다). */
  ack(receipt: string): AckResult {
    if (this.lastAck?.receipt === receipt) return this.lastAck.result;
    const mail = this.items.find((item) => item.unread && item.receipt === receipt);
    if (!mail) return this.ackDeferred(receipt);
    if (!this.readable(mail)) throw peersPaused();
    if (mail.pairId !== undefined && mail.kind === "question") {
      throw new TermError("TERM_MAIL_UNANSWERED", "A connected session is waiting for your answer to this question. Send it a report with this mailId as the reply target "
        + "(say so if you could not do it); storing the answer closes the question. Nothing was changed.");
    }
    // 열린 결정 질문은 미확인만 해제하고 남긴다(같은 항목·본문).
    if (mail.decision === "open") mail.unread = false;
    else this.items = this.items.filter((item) => item !== mail);
    this.changed();
    if (isResult(mail)) this.results?.cleared(mail.mailId);
    this.freed();
    const result: AckResult = { status: "acked", mailId: mail.mailId, remaining: this.unread() };
    this.lastAck = { receipt, result };
    return result;
  }

  /** 아직 보류인 결과를 전용 도구로 받아 처리했다 — 그 참조만 정리한다(자리를 쓰지 않았으니 승격할 것도 없다). */
  private ackDeferred(receipt: string): AckResult {
    const mailId = [...this.early].find(([, marks]) => marks.taken && marks.receipt === receipt)?.[0];
    if (mailId === undefined) return { status: "gone" };
    this.early.delete(mailId);
    this.results?.cleared(mailId);
    this.changed();
    const result: AckResult = { status: "acked", mailId, remaining: this.unread() };
    this.lastAck = { receipt, result };
    return result;
  }

  /**
   * 넣기 실행권 — 본 판(revision)이 지금과 같고 맨 앞 미확인 건이 넣는 중도, 이미 넣은 판본도 아닐 때만 이 요청(opId)에 준다. 동기 전이.
   */
  claim(revision: number, opId: string): ClaimResult {
    if (revision !== this.revisionValue) return { ok: false, reason: "revision" };
    const mail = this.items.find(byHand);
    if (!mail) return { ok: false, reason: "empty" };
    if (mail.insert?.written) return { ok: false, reason: "inserted" };
    if (mail.insert) return { ok: false, reason: "busy" };
    mail.insert = { opId, written: false };
    this.changed();
    return { ok: true, mailId: mail.mailId, value: { kind: mail.kind, trusted: false, data: dataOf(mail) } };
  }

  /** 그 요청이 아직 그 건의 실행권을 쥐었나(쓰기 직전) — ack·폐기로 사라졌거나 막혔으면 false. */
  holds(mailId: string, opId: string): boolean {
    return this.items.some((item) => item.mailId === mailId && item.insert?.opId === opId && !item.blocked);
  }

  /** 쓰기에 들어선다 — 이 순간부터 그 판본은 결과와 상관없이 다시 넣지 않는다. */
  markWritten(mailId: string, opId: string): void {
    const mail = this.items.find((item) => item.mailId === mailId && item.insert?.opId === opId);
    if (!mail?.insert) return;
    mail.insert.written = true;
    this.give(mail);
  }

  /** 그 요청의 결과 — 쓰기 전에 끝났으면(not-sent) 실행권을 놓고, 아니면 결과를 남긴다(다시 넣지 않음 유지). 이미 사라진 건이면 아무것도 안 한다. */
  finish(mailId: string, opId: string, result: InsertResult): void {
    const mail = this.items.find((item) => item.mailId === mailId && item.insert?.opId === opId);
    if (!mail?.insert) return;
    if (mail.insert.written) mail.insert.result = result;
    else delete mail.insert;
    this.changed();
  }

  /** 폐기 확인·웹 화면용(05c) — 지금 판·미확인 수(연결한 상대의 글은 뺀다 — {@link byHand})·버릴 수 있는 수 · 맨 앞 건의 넣기 상태(넣는 중 sending · 이미 넣은 결과 · 없으면 칸 없음). */
  snapshot(): MailSnapshot {
    const head = this.items.find(byHand)?.insert;
    return { revision: this.revisionValue, pending: this.items.filter(byHand).length, droppable: this.items.filter(isDroppable).length,
      // 쓰기에 들어선 건만 결과가 남는다 — 그 결과가 not-sent 일 수는 없지만(쓴 뒤 실패는 partial·unknown) 혹시 있으면 모르는 쪽으로 본다.
      ...(head ? { head: head.result === undefined ? "sending" : head.result === "not-sent" ? "unknown" : head.result } : {}) };
  }

  /** 버리기 — 본 판과 건수가 지금과 같을 때만 버릴 수 있는 글을 모두 지운다(그 수령표는 gone). 아니면 stale(새 도착·다른 탭의 선점·교체). */
  drop(revision: number, count: number): DropResult {
    const droppable = this.items.filter(isDroppable);
    if (revision !== this.revisionValue || count !== droppable.length) return { status: "stale" };
    this.items = this.items.filter((item) => !isDroppable(item));
    this.changed();
    this.freed();
    return { status: "dropped", count, remaining: this.unread() };
  }

  /** 지금 이 세션이 다룰 수 있는 글인가 — 연결한 상대의 글은 그 연결을 쓸 수 있을 때만({@link peersOpen}). */
  private readable(mail: Mail): boolean {
    return mail.pairId === undefined || this.peersOpen();
  }

  /** check 가 보는 맨 앞 미확인 건 — 끊긴 연결의 글은 맨 뒤다: 안내를 받고 check 로 읽는 앱(agy)이 알린 글보다 옛 질문을 먼저 집지 않게. */
  private peekPending(): Mail | undefined {
    const open = this.items.filter((item) => waiting(item) && this.readable(item));
    return open.find((item) => !cutOff(item)) ?? open[0];
  }

  /** 미확인 수(pending·remaining) — 읽은 열린 질문은 세지 않는다. */
  private unread(): number {
    return this.items.filter((item) => waiting(item) && this.readable(item)).length;
  }

  /** 보이는 상태가 바뀌었다 — 판을 올리고 알린다(한 곳). */
  private changed(): void {
    for (const [noticeId, notice] of [...this.notices]) {
      if (inBox(notice) || this.noticeRefs(noticeId).length > 0) continue;
      this.notices.delete(noticeId);
      this.finishedNotice = noticeId;
    }
    this.revisionValue += 1;
    this.onChange?.();
  }

  /** 세션이 끝났다 — 수신을 닫고 본문·수령표·송신 기록을 없앤다. */
  close(): void {
    this.closed = true;
    this.items = [];
    this.sent = undefined;
    this.lastAck = undefined;
    this.closedDecisions = [];
    this.notices.clear();
    this.asked.clear();
    this.early.clear();
    this.heardCounts.clear();
    this.finishedNotice = undefined;
  }
}

/** 시도 관계의 답장 — 같은 시도의, 총괄이 답할 수 있는(사람 결정이 아닌) 질문에 한 번. 뒤따르는 말은 새 지시로 보낸다. */
function checkAttemptReply(question: Mail, attemptId: string): void {
  const refuse = (why: string): TermError => new TermError("TERM_MAIL_BAD_REPLY", `${why}; nothing was stored.`);
  if (question.attemptId !== attemptId) throw refuse("That question belongs to another attempt");
  if (question.source === "holder") throw refuse("That question came from the term holder, not the worker. Check the worker, then ack it");
  if (question.needsUser) throw refuse("Only the user can answer that question. Ask the user, then pass on their exact words with relay (term mail relay). "
    + "Send what is pending without --reply-to");
  if (question.answeredBy !== undefined) throw refuse(`That question already has the answer ${question.answeredBy}. Send further instructions without --reply-to`);
}

/**
 * 연결한 상대의 질문에는 그 질문이 온 연결로만 답한다 — 끊긴 연결의 질문(같은 두 세션을 다시 이었어도)과 잇기 전의 일반 질문은 지금 연결의 답으로 닫히지 않는다.
 * pairId = 이 답이 가는 연결(일반 우편이면 없음).
 */
function checkPeerReply(question: Mail, pairId: string | undefined): void {
  if (question.pairId === pairId && !cutOff(question)) return;
  if (question.pairId !== undefined && pairId === undefined) throw usePeerMail(question.from);
  throw new TermError("TERM_MAIL_GONE", "That question did not come through your current connection: it was sent before you were connected, or the user ended the connection it came through. "
    + "Nothing was stored; read it if you need it, then ack it.");
}

/** 이 PC 가 세션의 소유자로 연결돼 있지 않다 — 우편 도구(workerDesk.flow)와 같은 답. */
function peersPaused(): TermError {
  return new TermError("TERM_MAIL_CALLER_UNVERIFIED", "This PC is not connected as the owner of this session now, so mail from connected sessions waits; nothing was read or changed.");
}

/** 일반 글·질문·사람 답의 글 검사(04) — 비었거나 MAIL_MAX_BYTES 를 넘으면 던진다. */
function checkBody(body: string): void {
  if (body.length === 0) throw new TermError("TERM_MAIL_EMPTY", "The mail body (standard input) is empty; nothing was stored.");
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > MAIL_MAX_BYTES) {
    throw new TermError("TERM_MAIL_TOO_LARGE", `The mail body is ${bytes} bytes; the limit is ${MAIL_MAX_BYTES}. Leave long output in a file and send its path.`);
  }
}

/** 결과 참조 → 수신함 항목(같은 ID). */
function resultMail(mailId: string, ref: ResultRef): Omit<Mail, "receipt" | "unread" | "version"> {
  const { from, taskId, attemptId, finding } = ref;
  return finding.kind === "done"
    ? { mailId, kind: "done", from, taskId, attemptId, outcome: finding.outcome, data: finding.data, body: "" }
    : { mailId, kind: "report", source: "holder", reason: finding.reason, from, taskId, attemptId, body: MISSING_RESULT };
}

/** 읽는 쪽에 주는 한 건(남은 수 제외) — check 와 take 가 같은 모양을 준다. */
function checkedOf(mail: Omit<Mail, "unread" | "version">): Omit<CheckedMail, "remaining"> {
  return { kind: mail.kind, mailId: mail.mailId, receipt: mail.receipt, trusted: false, from: mail.from,
    ...(mail.replyTo !== undefined ? { replyTo: mail.replyTo } : {}), ...extrasOf(mail), data: dataOf(mail),
    ...(mail.pairId !== undefined && mail.kind === "question" ? { next: ANSWER_PEER } : {}) };
}

function dataOf(mail: Pick<Mail, "data" | "body" | "pointer">): MailData {
  if (mail.pointer) return mail.pointer;
  return mail.data ? { result: mail.data.result, evidence: mail.data.evidence } : { body: mail.body };
}

function extrasOf(mail: Omit<Mail, "unread" | "version" | "receipt">): MailExtras {
  const { source, reason, stop, needsUser, taskId, attemptId, outcome, answeredBy, fromName, link } = mail;
  return { ...(source ? { source } : {}), ...(reason ? { reason } : {}), ...(stop ? { stop } : {}), ...(needsUser ? { needsUser } : {}),
    ...(mail.decision === "closed" ? { decision: "closed" as const } : {}), ...(taskId ? { taskId } : {}), ...(attemptId ? { attemptId } : {}),
    ...(outcome ? { outcome } : {}), ...(answeredBy ? { answeredBy } : {}),
    ...(fromName !== undefined ? { fromName } : {}), ...(link ? { link } : {}) };
}

/** 짝 없는 서로게이트가 없는 글인가 — UTF-8 로 옮길 수 있다(잘못된 UTF-8 을 받은 흔적이 없다). 과제·결과가 같이 쓴다. */
export function isWellFormedText(text: string): boolean {
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
}

/**
 * 작업자 결과 본문(07 «3.2») — UTF-8 JSON 객체 하나, 정확히 result·evidence 두 키, 각각 공백만이 아닌 문자열. 중복 키·추가 키·배열은 거절.
 * 원문과 디코딩한 두 문자열의 UTF-8 합계 모두 MAIL_MAX_BYTES 이내. CLI 와 holder 가 같은 파서를 쓴다.
 */
export function parseResultBody(body: string): ResultData {
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > MAIL_MAX_BYTES) throw new TermError("TERM_MAIL_TOO_LARGE", `The result is ${bytes} bytes; the limit is ${MAIL_MAX_BYTES}. Point to long evidence instead.`);
  const bad = new TermError("TERM_BAD_REQUEST", "The result must be one JSON object with exactly two non-empty strings, result and evidence; nothing was stored.");
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw bad;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const { result, evidence } = record;
  if (keys.join(",") !== "evidence,result" || topLevelKeyCount(body) !== 2 || typeof result !== "string" || typeof evidence !== "string") throw bad;
  if (result.trim() === "" || evidence.trim() === "" || !isWellFormedText(result) || !isWellFormedText(evidence)) throw bad;
  if (Buffer.byteLength(result, "utf8") + Buffer.byteLength(evidence, "utf8") > MAIL_MAX_BYTES) {
    throw new TermError("TERM_MAIL_TOO_LARGE", `The result and evidence together exceed ${MAIL_MAX_BYTES} bytes. Point to long evidence instead.`);
  }
  return { result, evidence };
}

/** JSON 원문의 최상위 객체 키 수(중복 키 판별 — JSON.parse 는 뒤 값으로 덮는다). 문자열 안의 괄호·이스케이프는 건너뛴다. */
function topLevelKeyCount(text: string): number {
  let depth = 0;
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (depth === 1 && /^\s*:/.test(text.slice(end + 1))) count += 1;
      index = end;
    } else if (char === "{" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === "]") {
      depth -= 1;
    }
  }
  return count;
}

/** JSON.stringify 가 날것으로 두는 위험 글자 — DEL·C1·방향 제어·줄 구분자. (C0·따옴표·역슬래시는 JSON.stringify 가 이스케이프한다.) */
const RAW_UNSAFE = /[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * 우편 출력의 공통 직렬화기 — 한 줄 JSON 한 객체. 따옴표·개행·ESC·제어 문자·방향 제어 문자를 이스케이프한다(설계 «3 본문을 데이터로만»).
 * 원문 출력 모드·서식 해석은 없다. 순수 함수.
 */
export function encodeMailJson(value: unknown): string {
  return `${JSON.stringify(value).replace(RAW_UNSAFE, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}

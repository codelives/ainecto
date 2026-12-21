import { createHash, randomBytes, randomUUID } from "node:crypto";
import { TermError } from "./errors";
import { MAIL_MAX_BYTES, MAILBOX_MAX_ITEMS } from "./limits";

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
 *         수신함에 넣는 곳은 deliver 한 곳이다. 시도 상태는 holder(workerAttempt)가 갖고, 여기는 guard·results 로만 묻는다.
 */
export type MailType = "report" | "question";
/** 수신함 항목의 종류 — 04 일반 둘 + 작업자 결과. */
export type MailKind = MailType | "done";
export type Outcome = "succeeded" | "failed";

/** 보내는 한 건 — 송신자는 holder 가 판정한 세션이다(여기 칸이 아니다). */
export interface Letter {
  to: string;
  seq: number;
  type: MailType;
  body: string;
  /** 답장 대상 — 내 우편함에 있는, 받는 쪽이 보낸 질문의 mailId. */
  replyTo?: string;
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

/** 총괄 우편함이 holder 의 시도 기록에 묻는 곳 — 보류 결과 목록, 승격·읽음 알림. */
export interface ResultSource {
  deferred(): Array<{ notice: Notice; ref: ResultRef }>;
  promoted(mailId: string): void;
  cleared(mailId: string): void;
}

/** 저장 영수증 — 아직 상대가 읽었다는 뜻은 없다. 결과면 시도와 그때의 반영(queued·deferred — 뒤에 바뀌지 않는다). */
export interface StoredReceipt {
  status: "stored";
  mailId: string;
  to: string;
  seq: number;
  attemptId?: string;
  delivery?: "queued" | "deferred";
}

/** 에이전트에 넣는 자료 — check 한 건에서 수령표·주소·메타데이터를 뺀 것(설계 05 «5.2»). 송신자 글은 data 아래 문자열. */
export interface AgentMail {
  kind: MailKind;
  trusted: false;
  data: { body: string } | ResultData;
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
  data: { body: string } | ResultData;
  /** 이번 한 건을 뺀 대기 수. */
  remaining: number;
}

export type CheckResult = CheckedMail | { empty: true; remaining: 0 };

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

/** 07 메타데이터 — holder 가 정한 값만(외부 입력으로 source·reason·decision 을 정하지 못한다). */
interface MailExtras {
  source?: "holder" | "owner";
  reason?: "missing-result";
  needsUser?: true;
  decision?: "closed";
  taskId?: string;
  attemptId?: string;
  outcome?: Outcome;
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

export type DecideAction = { kind: "answer"; body: string } | { kind: "dismiss" };
export type DecideResult = { mailId: string; status: "answered"; replyId: string } | { mailId: string; status: "dismissed" };

interface Mail extends Omit<MailExtras, "decision"> {
  mailId: string;
  kind: MailKind;
  from: string;
  replyTo?: string;
  /** 일반 글·질문의 글(결과는 data). */
  body: string;
  data?: ResultData;
  receipt: string;
  /** 미확인 — ack 가 끈다. 열린 결정 질문은 읽어도 남는다. */
  unread: boolean;
  /** 항목 판본 — 결정이 닫혀 수령표를 바꿀 때 오른다. */
  version: number;
  decision?: "open" | "closed";
  /** 넣기 실행권(05b) — 쥔 요청 · 쓰기에 들어섰나 · 끝난 결과(없으면 넣는 중). */
  insert?: { opId: string; written: boolean; result?: InsertResult };
}

/** 결과 참조(작업자 done·보고 없는 종료) — 시도의 근거라 버리지 않는다. */
function isResult(mail: Mail): boolean {
  return mail.kind === "done" || mail.source === "holder";
}

/** 폐기가 지우는 글 — 미확인 일반 글 중 넣는 중이 아닌 것. 결과 참조·열린 결정 질문은 지우지 않는다. */
function isDroppable(mail: Mail): boolean {
  return mail.unread && !isResult(mail) && mail.decision !== "open" && (mail.insert === undefined || mail.insert.result !== undefined);
}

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
  /** 결과 참조에 배정한 마지막 수신 순서. */
  private orders = 0;
  /** 총괄 우편함이면 holder 의 시도 기록(07c 가 단다) — 빈자리 승격·읽음 알림. */
  results: ResultSource | undefined;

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
      "needsUser" in letter ? true : null, "attemptId" in letter ? letter.attemptId : null, letter.type === "done" ? letter.outcome : null,
      data ? [data.result, data.evidence] : letter.body])).digest("hex");
    const earlier = this.admit(letter.seq, fingerprint);
    if (earlier) return earlier;
    if (letter.to === this.address) throw new TermError("TERM_MAIL_SELF", "You cannot send mail to your own session.");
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
    }
    const notice = letter.type === "done" ? recipient.nextNotice() : undefined;
    if (!notice && recipient.items.length >= MAILBOX_MAX_ITEMS) {
      throw new TermError("TERM_MAIL_FULL", `The session ${letter.to} already has ${MAILBOX_MAX_ITEMS} unread mails; nothing was stored. Try again after it reads some.`);
    }
    guard?.(notice);
    let receipt: StoredReceipt;
    if (letter.type === "done") {
      if (!notice || !data) throw new TermError("TERM_INTERNAL", "The result was not prepared; nothing was stored.");
      recipient.placeResult(notice, { from: this.address, taskId: letter.taskId, attemptId: letter.attemptId, finding: { kind: "done", outcome: letter.outcome, data } });
      receipt = { status: "stored", mailId: notice.mailId, to: letter.to, seq: letter.seq, attemptId: letter.attemptId,
        delivery: notice.delivery === "deferred" ? "deferred" : "queued" };
    } else {
      const mailId = recipient.deliver("needsUser" in letter
        ? { kind: "question", from: this.address, body: letter.body, needsUser: true, decision: "open", taskId: letter.taskId, attemptId: letter.attemptId }
        : { kind: letter.type, from: this.address, body: letter.body, ...(letter.replyTo !== undefined ? { replyTo: letter.replyTo } : {}) });
      receipt = { status: "stored", mailId, to: letter.to, seq: letter.seq };
    }
    this.sent = { seq: letter.seq, fingerprint, receipt };
    return receipt;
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

  /** 열린 결정 질문들 — 수신 순서. 읽음은 바꾸지 않는다. */
  decisions(): DecisionView[] {
    return this.items.filter((item) => item.decision === "open").map((item) => ({ mailId: item.mailId, version: item.version, from: item.from,
      taskId: item.taskId ?? "", attemptId: item.attemptId ?? "", unread: item.unread, trusted: false, data: { body: item.body } }));
  }

  /**
   * 사람의 결정(07 «8.2») — 열린 질문 하나를 답(작업자 수신함에 owner 출처 report 저장)과 함께 또는 답 없이 닫는다. 한 동기 구간 — 실패하면 열린 채.
   * attemptId = holder 가 본 그 작업자의 현재 시도. 읽은 질문은 지우고, 미확인 질문은 닫힌 채 남겨 판본·수령표를 바꾼다.
   */
  resolveDecision(mailId: string, action: DecideAction, worker: Mailbox | undefined, attemptId: string): DecideResult {
    const question = this.items.find((item) => item.mailId === mailId && item.decision === "open");
    if (!question) throw new TermError("TERM_MAIL_GONE", `No open decision has the id ${mailId}; nothing was changed.`);
    if (question.attemptId !== attemptId) throw new TermError("TERM_ATTEMPT_STALE", "The question belongs to an earlier attempt; nothing was changed.");
    let replyId: string | undefined;
    if (action.kind === "answer") {
      if (!worker || worker.closed || !worker.accepting || worker.address !== question.from) {
        throw new TermError("TERM_MAIL_NO_RECIPIENT", `The worker ${question.from} is not running; close the question with --dismiss instead.`);
      }
      checkBody(action.body);
      if (worker.items.length >= MAILBOX_MAX_ITEMS) {
        throw new TermError("TERM_MAIL_FULL", `The worker ${question.from} already has ${MAILBOX_MAX_ITEMS} unread mails; the question stays open.`);
      }
      replyId = worker.deliver({ kind: "report", source: "owner", from: this.address, replyTo: mailId, attemptId, body: action.body });
    }
    if (question.unread) {
      question.decision = "closed";
      question.version += 1;
      question.receipt = randomBytes(18).toString("base64url");
    } else {
      this.items = this.items.filter((item) => item !== question);
    }
    this.changed();
    this.freed();
    return replyId === undefined ? { mailId, status: "dismissed" } : { mailId, status: "answered", replyId };
  }

  /** 다음 결과 참조 — 바꾸지 않고 계산만(배정은 {@link placeResult}). */
  private nextNotice(): Notice {
    return { mailId: randomUUID(), order: this.orders + 1, delivery: this.items.length < MAILBOX_MAX_ITEMS ? "queued" : "deferred" };
  }

  /** 배정을 확정한다 — 자리가 있었으면 넣고, 없으면 보류(시도에만)로 판만 올린다. */
  private placeResult(notice: Notice, ref: ResultRef): void {
    this.orders = notice.order;
    if (notice.delivery === "queued") this.deliver(resultMail(notice.mailId, ref));
    else this.changed();
  }

  /** 수신함에 넣는 한 곳 — 수령표·미확인·판본 1 을 붙이고 판을 올린다. */
  private deliver(mail: Omit<Mail, "mailId" | "receipt" | "unread" | "version"> & { mailId?: string }): string {
    const mailId = mail.mailId ?? randomUUID();
    this.items.push({ ...mail, mailId, receipt: randomBytes(18).toString("base64url"), unread: true, version: 1 });
    this.changed();
    return mailId;
  }

  /** 빈자리 회복(07 «8.2») — 점유가 줄어드는 공통 경로(ack·결정 종료·폐기)에서 동기로. 보류 결과를 이른 순서부터 같은 ID 로 넣는다(새 글보다 먼저). */
  private freed(): void {
    if (!this.results) return;
    for (const { notice, ref } of [...this.results.deferred()].sort((a, b) => a.notice.order - b.notice.order)) {
      if (this.items.length >= MAILBOX_MAX_ITEMS) return;
      this.deliver(resultMail(notice.mailId, ref));
      this.results.promoted(notice.mailId);
    }
  }

  /** 가장 오래된 한 건 — 소비하지 않는다. */
  check(): CheckResult {
    const mail = this.peekPending();
    if (!mail) return { empty: true, remaining: 0 };
    return { kind: mail.kind, mailId: mail.mailId, receipt: mail.receipt, trusted: false, from: mail.from,
      ...(mail.replyTo !== undefined ? { replyTo: mail.replyTo } : {}), ...extrasOf(mail), data: dataOf(mail), remaining: this.unread() - 1 };
  }

  /** 수령표 한 건을 미확인에서 뺀다(읽은 일반 글은 버린다). */
  ack(receipt: string): AckResult {
    if (this.lastAck?.receipt === receipt) return this.lastAck.result;
    const mail = this.items.find((item) => item.unread && item.receipt === receipt);
    if (!mail) return { status: "gone" };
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

  /**
   * 넣기 실행권 — 본 판(revision)이 지금과 같고 맨 앞 미확인 건이 넣는 중도, 이미 넣은 판본도 아닐 때만 이 요청(opId)에 준다. 동기 전이.
   */
  claim(revision: number, opId: string): ClaimResult {
    if (revision !== this.revisionValue) return { ok: false, reason: "revision" };
    const mail = this.peekPending();
    if (!mail) return { ok: false, reason: "empty" };
    if (mail.insert?.written) return { ok: false, reason: "inserted" };
    if (mail.insert) return { ok: false, reason: "busy" };
    mail.insert = { opId, written: false };
    this.changed();
    return { ok: true, mailId: mail.mailId, value: { kind: mail.kind, trusted: false, data: dataOf(mail) } };
  }

  /** 그 요청이 아직 그 건의 실행권을 쥐었나(쓰기 직전) — ack·폐기로 사라졌으면 false. */
  holds(mailId: string, opId: string): boolean {
    return this.items.some((item) => item.mailId === mailId && item.insert?.opId === opId);
  }

  /** 쓰기에 들어선다 — 이 순간부터 그 판본은 결과와 상관없이 다시 넣지 않는다. */
  markWritten(mailId: string, opId: string): void {
    const mail = this.items.find((item) => item.mailId === mailId && item.insert?.opId === opId);
    if (mail?.insert) mail.insert.written = true;
  }

  /** 그 요청의 결과 — 쓰기 전에 끝났으면(not-sent) 실행권을 놓고, 아니면 결과를 남긴다(다시 넣지 않음 유지). 이미 사라진 건이면 아무것도 안 한다. */
  finish(mailId: string, opId: string, result: InsertResult): void {
    const mail = this.items.find((item) => item.mailId === mailId && item.insert?.opId === opId);
    if (!mail?.insert) return;
    if (mail.insert.written) mail.insert.result = result;
    else delete mail.insert;
    this.changed();
  }

  /** 폐기 확인·웹 화면용(05c) — 지금 판·미확인 수·버릴 수 있는 수 · 맨 앞 건의 넣기 상태(넣는 중 sending · 이미 넣은 결과 · 없으면 칸 없음). */
  snapshot(): MailSnapshot {
    const head = this.peekPending()?.insert;
    return { revision: this.revisionValue, pending: this.unread(), droppable: this.items.filter(isDroppable).length,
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

  /** check·claim 이 같이 보는 맨 앞 미확인 건. */
  private peekPending(): Mail | undefined {
    return this.items.find((item) => item.unread);
  }

  /** 미확인 수(pending·remaining) — 읽은 열린 질문은 세지 않는다. */
  private unread(): number {
    return this.items.filter((item) => item.unread).length;
  }

  /** 보이는 상태가 바뀌었다 — 판을 올리고 알린다(한 곳). */
  private changed(): void {
    this.revisionValue += 1;
    this.onChange?.();
  }

  /** 세션이 끝났다 — 수신을 닫고 본문·수령표·송신 기록을 없앤다. */
  close(): void {
    this.closed = true;
    this.items = [];
    this.sent = undefined;
    this.lastAck = undefined;
  }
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

function dataOf(mail: Mail): { body: string } | ResultData {
  return mail.data ? { result: mail.data.result, evidence: mail.data.evidence } : { body: mail.body };
}

function extrasOf(mail: Mail): MailExtras {
  const { source, reason, needsUser, taskId, attemptId, outcome } = mail;
  return { ...(source ? { source } : {}), ...(reason ? { reason } : {}), ...(needsUser ? { needsUser } : {}),
    ...(mail.decision === "closed" ? { decision: "closed" as const } : {}), ...(taskId ? { taskId } : {}), ...(attemptId ? { attemptId } : {}),
    ...(outcome ? { outcome } : {}) };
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

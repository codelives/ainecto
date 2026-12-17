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
 * ★작업자 전용 `done` 과 사람 결정 질문(needsUser)은 07단위(승인된 작업자) 전에는 종류에 없다.
 */
export type MailType = "report" | "question";

/** 보내는 한 건 — 송신자는 holder 가 판정한 세션이다(여기 칸이 아니다). */
export interface Letter {
  to: string;
  seq: number;
  type: MailType;
  body: string;
  /** 답장 대상 — 내 우편함에 있는, 받는 쪽이 보낸 질문의 mailId. */
  replyTo?: string;
}

/** 저장 영수증 — 아직 상대가 읽었다는 뜻은 없다. */
export interface StoredReceipt {
  status: "stored";
  mailId: string;
  to: string;
  seq: number;
}

/** check 한 건 — 송신자 글은 항상 data 아래 문자열이다. from·replyTo 는 holder 가 정한 메타데이터. */
export interface CheckedMail {
  kind: MailType;
  mailId: string;
  receipt: string;
  trusted: false;
  from: string;
  replyTo?: string;
  data: { body: string };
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

interface Mail {
  mailId: string;
  kind: MailType;
  from: string;
  replyTo?: string;
  body: string;
  receipt: string;
}

export class Mailbox {
  private items: Mail[] = [];
  private revisionValue = 0;
  /** 이 세션이 보낸 마지막 성공 — 번호·정규화한 요청의 지문·처음 영수증. */
  private sent: { seq: number; fingerprint: string; receipt: StoredReceipt } | undefined;
  /** 직전 성공 ack — 같은 표를 다시 내면 같은 답. */
  private lastAck: { receipt: string; result: AckResult } | undefined;
  private closed = false;

  constructor(
    /** 주소 = 세션 인스턴스 UUID. */
    readonly address: string,
    readonly accepting: boolean,
  ) {}

  status(): MailStatus {
    return { address: this.address, nextSeq: (this.sent?.seq ?? 0) + 1, pending: this.items.length, revision: this.revisionValue, accepting: this.accepting };
  }

  /** 이 우편함(송신자)에서 `recipient` 로 한 건 — 없는 주소면 recipient 는 undefined. */
  send(recipient: Mailbox | undefined, letter: Letter): StoredReceipt {
    const fingerprint = createHash("sha256").update(JSON.stringify([letter.to, letter.type, letter.replyTo ?? null, letter.body])).digest("hex");
    const last = this.sent?.seq ?? 0;
    // ★중복 번호에 먼저 답한다 — 같은 번호·같은 내용은 수신자가 읽었거나 끝났어도 처음 결과.
    if (this.sent && letter.seq === last) {
      if (this.sent.fingerprint === fingerprint) return this.sent.receipt;
      throw new TermError("TERM_MAIL_SEQ_CONFLICT", `Send number ${letter.seq} was already used for a different mail; nothing was stored. `
        + "Run `ainecto term mail status` for the next number.");
    }
    if (letter.seq <= last) {
      throw new TermError("TERM_MAIL_SEQ_STALE", `Send number ${letter.seq} is older than your last stored mail (${last}); nothing was stored.`);
    }
    if (letter.seq !== last + 1) {
      throw new TermError("TERM_MAIL_SEQ_GAP", `The next send number is ${last + 1}, not ${letter.seq}; nothing was stored.`);
    }
    if (letter.to === this.address) throw new TermError("TERM_MAIL_SELF", "You cannot send mail to your own session.");
    if (!recipient || recipient.closed) {
      throw new TermError("TERM_MAIL_NO_RECIPIENT", `No running session in this term holder has the address ${letter.to}; nothing was stored.`);
    }
    if (!recipient.accepting) throw new TermError("TERM_MAIL_NOT_ACCEPTED", `The session ${letter.to} does not receive mail; nothing was stored.`);
    if (letter.body.length === 0) throw new TermError("TERM_MAIL_EMPTY", "The mail body (standard input) is empty; nothing was stored.");
    const bytes = Buffer.byteLength(letter.body, "utf8");
    if (bytes > MAIL_MAX_BYTES) {
      throw new TermError("TERM_MAIL_TOO_LARGE", `The mail body is ${bytes} bytes; the limit is ${MAIL_MAX_BYTES}. Leave long output in a file and send its path.`);
    }
    if (letter.replyTo !== undefined) {
      const question = this.items.find((item) => item.mailId === letter.replyTo);
      if (letter.type !== "report" || !question || question.kind !== "question" || question.from !== letter.to) {
        throw new TermError("TERM_MAIL_BAD_REPLY", "--reply-to must name a question in your mailbox sent by the session you reply to, "
          + "and the reply must be a report; nothing was stored.");
      }
    }
    if (recipient.items.length >= MAILBOX_MAX_ITEMS) {
      throw new TermError("TERM_MAIL_FULL", `The session ${letter.to} already has ${MAILBOX_MAX_ITEMS} unread mails; nothing was stored. Try again after it reads some.`);
    }
    const mailId = randomUUID();
    recipient.items.push({ mailId, kind: letter.type, from: this.address, ...(letter.replyTo !== undefined ? { replyTo: letter.replyTo } : {}),
      body: letter.body, receipt: randomBytes(18).toString("base64url") });
    recipient.revisionValue += 1;
    const receipt: StoredReceipt = { status: "stored", mailId, to: letter.to, seq: letter.seq };
    this.sent = { seq: letter.seq, fingerprint, receipt };
    return receipt;
  }

  /** 가장 오래된 한 건 — 소비하지 않는다. */
  check(): CheckResult {
    const mail = this.items[0];
    if (!mail) return { empty: true, remaining: 0 };
    return { kind: mail.kind, mailId: mail.mailId, receipt: mail.receipt, trusted: false, from: mail.from,
      ...(mail.replyTo !== undefined ? { replyTo: mail.replyTo } : {}), data: { body: mail.body }, remaining: this.items.length - 1 };
  }

  /** 수령표 한 건을 미확인에서 뺀다(읽은 일반 글은 버린다). */
  ack(receipt: string): AckResult {
    if (this.lastAck?.receipt === receipt) return this.lastAck.result;
    const index = this.items.findIndex((item) => item.receipt === receipt);
    if (index === -1) return { status: "gone" };
    const [mail] = this.items.splice(index, 1);
    this.revisionValue += 1;
    const result: AckResult = { status: "acked", mailId: mail!.mailId, remaining: this.items.length };
    this.lastAck = { receipt, result };
    return result;
  }

  /** 세션이 끝났다 — 수신을 닫고 본문·수령표·송신 기록을 없앤다. */
  close(): void {
    this.closed = true;
    this.items = [];
    this.sent = undefined;
    this.lastAck = undefined;
  }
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

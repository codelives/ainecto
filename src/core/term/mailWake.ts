import type { MailRef, WakeCandidate } from "./mailbox";
import { heldStep, mailPointer, type NoticeHold, type NoticeOutcome, type Pointer } from "./mailPointer";
import type { InputOrigin, TermSession } from "./session";
import { errorMessage, TermError } from "./errors";

/**
 * 우편 자동 깨우기(총괄 자동 수신 설계 «2») — 알릴 건이 생기거나 막던 조건이 풀리면 그 세션의 빈 입력칸에 안내 한 줄을 넣는다.
 * 무엇이 깨움 사유인지·누구에게 갈 수 있는지는 WorkerDesk 가 정한다({@link WakeHost}). 여기는 세션마다 한 번에 한 쓰기와 보류한 안내만 안다.
 * ★주기 조회·타이머·횟수 제한이 없다 — 세션과 holder 가 변화를 알릴 때({@link look}·{@link all})만 다시 본다.
 */
export interface WakeHost {
  sessions(): Iterable<TermSession>;
  /** 지금 이 세션에 쓸 수 있는 관계인가 — 준비된 우편 도구 · 같은 소유자의 연결 · 첫 과제 전달이 끝남. */
  receives(session: TermSession): boolean;
  /** 지금 알릴 묶음(수신 순서) — 깨움 사유가 하나도 없으면 빈 목록. */
  batch(session: TermSession): WakeCandidate[];
  /** 이 건들에 아직 깨움 사유가 있나 — 붙이기 직전에 다시 본다. */
  wakes(session: TermSession, items: readonly WakeCandidate[]): boolean;
  /** 지금 임대의 입력원 — 임대가 없으면 undefined. */
  origin(): InputOrigin | undefined;
  /** 안내의 결과 한 줄(로그). */
  settled(session: TermSession, noticeId: string, outcome: NoticeOutcome): void;
  /** Enter 를 쓴 안내가 제출됐는지 확인되지 않는다 — 작업자면 총괄에게 한 번 알린다. */
  missed(session: TermSession, items: readonly WakeCandidate[]): void;
  failed(session: TermSession, message: string): void;
}

interface Slot {
  scheduled: boolean;
  busy: boolean;
  /** 붙였고 아직 Enter 를 누르지 않은 안내. */
  held?: { pointer: Pointer; items: readonly WakeCandidate[] };
  /** 쓰기 직전에 거절된 때의 입력 조건(session.noticeMark) — 그대로면 다시 시도하지 않는다. */
  refused?: string;
}

export class MailWake {
  private readonly slots = new WeakMap<TermSession, Slot>();

  constructor(private readonly host: WakeHost) {}

  /** 이 세션의 무언가가 바뀌었다 — 지금 동기 구간이 끝난 뒤 한 번 본다(우편함·큐가 바뀌는 도중에 끼어들지 않게). */
  look(session: TermSession): void {
    const slot = this.slot(session);
    if (slot.scheduled) return;
    slot.scheduled = true;
    queueMicrotask(() => {
      slot.scheduled = false;
      this.step(session, slot);
    });
  }

  /** 임대·연결·관계·계산 모듈이 바뀌었다 — 거절 기억을 버리고 모두 다시 본다. */
  all(): void {
    for (const session of this.host.sessions()) {
      delete this.slot(session).refused;
      this.look(session);
    }
  }

  private slot(session: TermSession): Slot {
    let slot = this.slots.get(session);
    if (!slot) this.slots.set(session, slot = { scheduled: false, busy: false });
    return slot;
  }

  private step(session: TermSession, slot: Slot): void {
    if (slot.busy || !session.alive) return;
    const work = slot.held ? this.resume(session, slot, slot.held) : this.start(session, slot);
    if (!work) return;
    slot.busy = true;
    void work.catch((error: unknown) => this.host.failed(session, errorMessage(error))).finally(() => {
      slot.busy = false;
      // 쓰는 동안의 변화는 여기서 한 번에 본다.
      this.look(session);
    });
  }

  /** 새 묶음 — 선점하고 붙인다. 할 일이 없거나 아직 쓸 수 없으면 undefined. */
  private start(session: TermSession, slot: Slot): Promise<void> | undefined {
    const items = this.host.batch(session);
    if (items.length === 0 || !this.host.receives(session) || !session.noticeReady()) return undefined;
    if (!rested(session)) return undefined;
    const mark = session.noticeMark();
    const origin = this.host.origin();
    if (slot.refused === mark || !origin) return undefined;
    const noticeId = session.mailbox.claimNotice(items);
    if (noticeId === undefined) return undefined;
    const pointer = mailPointer(session.mailbox.noticeRefs(noticeId).length, noticeId, readsByCli(session));
    return session.typeNotice(pointer, origin, this.hold(session, pointer, items)).then((outcome) => this.settle(session, slot, { pointer, items }, outcome, mark));
  }

  /** 보류한 안내 — 온전히 남아 있고 막던 것이 풀렸으면 Enter 만, 지워졌으면 정리한다. 붙인 뒤 사람이 손댔으면 누르지 않고 보류로 둔다. */
  private resume(session: TermSession, slot: Slot, held: NonNullable<Slot["held"]>): Promise<void> | undefined {
    const { pointer, items } = held;
    const step = heldStep(session.pointerSight(pointer), pointer, session.enterCount(), session.noticeTouched(pointer));
    if (step === "wait") return undefined;
    if (step === "release") {
      this.settle(session, slot, held, { state: "not-sent" });
      return undefined;
    }
    if (step === "unknown") {
      this.settle(session, slot, held, { state: "unknown" });
      return undefined;
    }
    const mark = session.noticeMark();
    const origin = this.host.origin();
    if (!rested(session) || !session.noticeOpen() || !this.host.receives(session) || slot.refused === mark || !origin) return undefined;
    return session.pressNotice(pointer, origin, this.hold(session, pointer, items, true)).then((outcome) => this.settle(session, slot, held, outcome, mark));
  }

  /** 두 쓰기 직전의 관계 재확인과 시도 기록. 붙인 뒤에는 사유가 사라졌어도 그 줄의 Enter 는 이어 간다(take 는 유효한 것만 준다). */
  private hold(session: TermSession, pointer: Pointer, items: readonly WakeCandidate[], typed = false): NoticeHold {
    const { mailbox } = session;
    return {
      check: () => {
        if (!this.host.receives(session)) throw new TermError("TERM_MAIL_NOT_ACCEPTED", "the session can no longer receive this mail");
        if (!rested(session)) throw new TermError("TERM_SUBMIT_CHANGED", "the app started working again; the notice waits for its turn to end");
        if (!typed && !this.host.wakes(session, valid(items, mailbox.noticeRefs(pointer.noticeId)))) {
          throw new TermError("TERM_MAIL_GONE", "the mail was handled before the notice was typed");
        }
      },
      typed: () => {
        typed = true;
        mailbox.markNotice(pointer.noticeId, "held");
      },
      // 확인되기 전까지는 «모름» — 앱이 확인보다 먼저 take 하면 우편함이 submitted 로 올린다.
      pressing: () => mailbox.markNotice(pointer.noticeId, "unknown"),
    };
  }

  private settle(session: TermSession, slot: Slot, held: NonNullable<Slot["held"]>, outcome: NoticeOutcome, mark?: string): void {
    const { mailbox } = session;
    const { noticeId } = held.pointer;
    this.host.settled(session, noticeId, outcome);
    if (outcome.state === "held") {
      // 이미 보류 중이던 안내의 Enter 가 거절됐다 — 같은 조건에서 되풀이하지 않는다.
      if (slot.held) slot.refused = mark;
      slot.held = held;
      return;
    }
    delete slot.held;
    if (outcome.state === "not-sent") {
      if (mark !== undefined) slot.refused = mark;
      mailbox.releaseNotice(noticeId);
      return;
    }
    // 이미 도구가 받아 갔거나 다 처리했으면 제출된 것이다.
    const state = mailbox.noticeViews().find((view) => view.noticeId === noticeId)?.state;
    if (state === undefined || state === "submitted") return;
    mailbox.markNotice(noticeId, outcome.state);
    if (outcome.state !== "submitted") this.host.missed(session, held.items);
  }
}

/** 우편 도구 없이 CLI 로 읽는 세션인가(agy — mailLaunch). */
function readsByCli(session: TermSession): boolean {
  const { mail } = session.spec;
  return mail !== undefined && "cli" in mail;
}

/** 지금 써도 되는 차례인가 — agy 에는 쉴 때만 쓴다(오르카 antigravity-mail-readiness 와 같다). Claude·Codex 는 작업 중에도 쓴다. */
function rested(session: TermSession): boolean {
  return !readsByCli(session) || session.turnEnded();
}

/** 안내가 고정한 건 중 아직 유효한 것. */
function valid(items: readonly WakeCandidate[], refs: readonly MailRef[]): WakeCandidate[] {
  const ids = new Set(refs.map((ref) => ref.mailId));
  return items.filter((item) => ids.has(item.mailId));
}

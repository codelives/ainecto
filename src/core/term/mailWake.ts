import type { MailRef, WakeCandidate } from "./mailbox";
import { heldStep, mailPointer, type NoticeHold, type NoticeOutcome, type Pointer } from "./mailPointer";
import type { InputOrigin, TermSession } from "./session";
import { agentInputResult } from "./agentPaste";
import { errorCode, errorMessage, TermError } from "./errors";
import { INPUT_REFLECT_WAIT_MS, MAIL_ESCALATE_AFTER_MS, MAIL_REMIND_AFTER_MS } from "./limits";

/**
 * 우편 자동 깨우기(총괄 자동 수신 설계 «2») — 알릴 건이 생기거나 막던 조건이 풀리면 그 세션의 빈 입력칸에 안내 한 줄을 넣는다.
 * 무엇이 깨움 사유인지·누구에게 갈 수 있는지는 WorkerDesk 가 정한다({@link WakeHost}). 여기는 세션마다 한 번에 한 쓰기와 보류한 안내만 안다.
 * ★주기 조회·횟수 제한이 없다 — 세션과 holder 가 변화를 알릴 때({@link look}·{@link all})만 다시 본다. 타이머는 연결한 상대의 우편을 제출한 뒤 두 번뿐이다({@link watch}).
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
  /** 안내를 막던 소식 카드(agy)에 Esc 를 눌렀다 — code 가 있으면 누르지 못한 까닭(로그). */
  cardDismissed(session: TermSession, code?: string): void;
  /** Enter 를 쓴 안내가 제출됐는지 확인되지 않는다 — 작업자면 총괄에게 한 번 알린다. */
  missed(session: TermSession, items: readonly WakeCandidate[]): void;
  /** 연결한 상대의 우편을 알린 지 오래됐다 — 아직 안 읽었으면 화면이 그렇게 보인다. */
  overdue(session: TermSession): void;
  failed(session: TermSession, message: string): void;
}

/**
 * 끼어들기의 영수증 — stopped: 차례가 끝났고 그 우편의 안내가 다음 입력으로 들어갔다 · normal-mail: 멈추지 않았고 보통 우편으로 간다 ·
 * unknown: 멈추는 키를 눌렀지만(또는 눌렀을 수 있지만) 끝이나 안내 제출을 확인하지 못했다. 어느 쪽이든 우편은 저장돼 있다.
 */
export interface InterruptReceipt {
  interrupt: "stopped" | "normal-mail" | "unknown";
  interruptReason?: string;
}

const normalMail = (interruptReason: string): InterruptReceipt => ({ interrupt: "normal-mail", interruptReason });
const unconfirmed = (interruptReason: string): InterruptReceipt => ({ interrupt: "unknown", interruptReason });

/** 붙였고 아직 Enter 를 누르지 않은 안내 — again = 이미 제출했던 안내를 한 번 더(우편함의 진행 표시는 건드리지 않는다). */
interface Held {
  pointer: Pointer;
  items: readonly WakeCandidate[];
  again?: true;
}

interface Slot {
  scheduled: boolean;
  busy: boolean;
  held?: Held;
  /** 쓰기 직전에 거절된 때의 입력 조건(session.noticeMark) — 그대로면 다시 시도하지 않는다. */
  refused?: string;
  /** 쓰는 중(busy)에 온 변화의 수 · 그 다음 변화를 기다리는 끼어들기({@link MailWake.nextChange}). */
  changes: number;
  changed?: () => void;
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

  /**
   * 이 세션을 깨우는 일을 우편이 맡고 있나(workerStops) — 안내를 쓰는 중이거나 보류했거나, 알릴 우편이 남아 있다(쓰던 글·붙은 터미널이 막고 있으면 사람이 거기 있다).
   * 제출을 확인하지 못한 안내도 참이다 — 그 일은 이미 따로 알렸다({@link WakeHost.missed}).
   */
  due(session: TermSession): boolean {
    const slot = this.slot(session);
    return slot.busy || slot.held !== undefined || session.mailbox.noticeViews().some(({ state }) => state === "leftover" || state === "unknown")
      || (this.host.receives(session) && this.host.batch(session).length > 0);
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
    if (!slot) this.slots.set(session, slot = { scheduled: false, busy: false, changes: 0 });
    return slot;
  }

  /**
   * 방금 저장한 우편 한 건으로 끼어든다(설계 _workspace/design/ainecto-term-interrupt-design.md) — 멈추는 키 한 번 → 차례 끝 → 자동 안내.
   * ★저장과 같은 동기 구간에서 부른다: 첫 await 전에 이 세션의 자동 쓰기를 붙잡아, 안내가 도는 차례에 먼저 들어가지 않는다. 기다림은 deadline(보낸 쪽의
   * 응답 기한) 안이고 끝나면 놓는다 — 확인하지 못한 우편은 보통 때처럼 안내된다.
   */
  async interrupt(session: TermSession, mailId: string, deadline: number): Promise<InterruptReceipt> {
    const slot = this.slot(session);
    if (!this.host.receives(session)) return normalMail("this worker does not take mail notices automatically");
    if (slot.busy || slot.held) return normalMail("an earlier mail notice is still being typed into this worker");
    const refused = session.stopRefusal();
    if (refused !== undefined) return normalMail(refused);
    const origin = this.host.origin();
    if (!origin) return normalMail("the term daemon is being replaced");
    slot.busy = true;
    try {
      // 답이 보낸 쪽의 기한보다 먼저 닿게 반영 대기만큼 남긴다.
      return await this.stopThenNotify(session, slot, mailId, origin, deadline - INPUT_REFLECT_WAIT_MS);
    } catch (error) {
      this.host.failed(session, errorMessage(error));
      return unconfirmed("the interruption failed part way; check this worker's screen");
    } finally {
      slot.busy = false;
      this.look(session);
    }
  }

  private async stopThenNotify(session: TermSession, slot: Slot, mailId: string, origin: InputOrigin, until: number): Promise<InterruptReceipt> {
    const others = session.others();
    const waiting = (): boolean => session.mailbox.candidates().some((item) => item.mailId === mailId);
    const pressed = await session.stopTurn({ ...origin, remaining: until - Date.now() }, () => {
      if (!this.host.receives(session) || !waiting()) throw new TermError("TERM_MAIL_GONE", "the worker already read this mail or can no longer receive it");
    }).then(() => undefined, (error: unknown) => error);
    if (agentInputResult(pressed).result === "not-sent") return normalMail(errorMessage(pressed));
    for (;;) {
      const seen = slot.changes;
      if (!session.alive) return unconfirmed("the worker session ended");
      if (session.turnEnded()) {
        // 답을 내기 전에 멈추면 앱이 방금 낸 입력을 칸에 도로 내놓는다 — 그 뒤에 안내를 붙여 한 입력으로 낸다.
        await this.start(session, slot, session.inputReturned(others) ? others : undefined);
        if (session.alive && notified(session, mailId)) return { interrupt: "stopped" };
        if (slot.held) return unconfirmed("the turn stopped, but the mail notice is still in the input box");
      }
      if (!(await this.nextChange(slot, seen, until))) {
        return unconfirmed(!session.turnEnded() ? "the stop key was pressed, but the turn did not end in time"
          : session.inputReturned(others) ? "the turn stopped, but its input is back in the worker's input box and was not submitted; ask the user to look at its screen"
            : "the turn stopped, but the mail notice was not submitted yet");
      }
    }
  }

  /** seen 뒤의 다음 변화까지(이미 있었으면 바로) — 기한이 먼저면 거짓. 변화는 {@link look} 이 알린다(주기 조회 없음). */
  private async nextChange(slot: Slot, seen: number, until: number): Promise<boolean> {
    if (Date.now() >= until) return false;
    if (slot.changes !== seen) return true;
    return await new Promise((resolve) => {
      const finish = (changed: boolean): void => {
        clearTimeout(timer);
        delete slot.changed;
        resolve(changed);
      };
      const timer = setTimeout(() => finish(false), until - Date.now());
      slot.changed = () => finish(true);
    });
  }

  private step(session: TermSession, slot: Slot): void {
    if (slot.busy) {
      slot.changes += 1;
      slot.changed?.();
      return;
    }
    if (!session.alive) return;
    const work = slot.held ? this.resume(session, slot, slot.held) : this.start(session, slot) ?? this.remind(session, slot);
    if (!work) return;
    slot.busy = true;
    void work.catch((error: unknown) => this.host.failed(session, errorMessage(error))).finally(() => {
      slot.busy = false;
      // 쓰는 동안의 변화는 여기서 한 번에 본다.
      this.look(session);
    });
  }

  /** 새 묶음 — 선점하고 붙인다. 할 일이 없거나 아직 쓸 수 없으면 undefined. returned = 앱이 도로 내놓은 입력 뒤에 붙일 때(끼어들기 — TermSession.typeNotice). */
  private start(session: TermSession, slot: Slot, returned?: number): Promise<void> | undefined {
    const items = this.host.batch(session);
    if (items.length === 0 || !this.host.receives(session)) return undefined;
    if (returned === undefined && !session.noticeReady()) return this.clearCard(session, slot);
    if (!rested(session)) return undefined;
    const mark = session.noticeMark();
    const origin = this.host.origin();
    if (slot.refused === mark || !origin) return undefined;
    const noticeId = session.mailbox.claimNotice(items);
    if (noticeId === undefined) return undefined;
    const held = { pointer: mailPointer(session.mailbox.noticeRefs(noticeId).length, noticeId, readsByCli(session)), items };
    return session.typeNotice(held.pointer, origin, this.hold(session, held), returned).then((outcome) => this.settle(session, slot, held, outcome, mark));
  }

  /** 연결한 상대의 우편을 알렸는데 오래 안 읽었다 — 차례가 끝난 빈칸에 같은 안내를 한 번만 더 넣는다. 어느 도구든 쉬는 중에만. */
  private remind(session: TermSession, slot: Slot): Promise<void> | undefined {
    const noticeId = session.mailbox.reminder();
    if (noticeId === undefined || !this.host.receives(session) || !session.turnEnded() || !session.noticeReady()) return undefined;
    const mark = session.noticeMark();
    const origin = this.host.origin();
    if (slot.refused === mark || !origin) return undefined;
    const held: Held = { pointer: mailPointer(session.mailbox.noticeRefs(noticeId).length, noticeId, readsByCli(session)), items: [], again: true };
    return session.typeNotice(held.pointer, origin, this.hold(session, held)).then((outcome) => this.settle(session, slot, held, outcome, mark));
  }

  /** 처음 제출한 연결 우편 — 한 번 더 알릴 때와 화면에 남길 때 한 번씩 다시 본다. 그 전에 읽었으면 그때 할 일이 없다. */
  private watch(session: TermSession): void {
    setTimeout(() => this.look(session), MAIL_REMIND_AFTER_MS).unref();
    setTimeout(() => this.host.overdue(session), MAIL_ESCALATE_AFTER_MS).unref();
  }

  /**
   * 알릴 우편이 있는데 agy 의 소식 카드가 빈칸을 가리면 Esc 로 하나 치운다(오르카와 같다) — 안내는 앱이 다시 그린 뒤의 변화에서 붙는다. 치울 카드가 없거나 아직 쓸 수
   * 없으면 undefined.
   */
  private clearCard(session: TermSession, slot: Slot): Promise<void> | undefined {
    if (!session.cardWaiting()) return undefined;
    const mark = session.noticeMark();
    const origin = this.host.origin();
    if (slot.refused === mark || !origin) return undefined;
    return session.dismissCard(origin, () => {
      if (!this.host.receives(session) || this.host.batch(session).length === 0) throw new TermError("TERM_MAIL_GONE", "the mail was handled before the notice card was dismissed");
    }).then(() => this.host.cardDismissed(session), (error: unknown) => {
      slot.refused = mark;
      this.host.cardDismissed(session, errorCode(error));
    });
  }

  /** 보류한 안내 — 온전히 남아 있고 막던 것이 풀렸으면 Enter 만, 지워졌으면 정리한다. 붙인 뒤 사람이 손댔으면 누르지 않고 보류로 둔다. */
  private resume(session: TermSession, slot: Slot, held: Held): Promise<void> | undefined {
    const { pointer } = held;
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
    if (!rested(session, held) || !session.noticeOpen() || !this.host.receives(session) || this.idle(session, held) || slot.refused === mark || !origin) return undefined;
    return session.pressNotice(pointer, origin, this.hold(session, held, true)).then((outcome) => this.settle(session, slot, held, outcome, mark));
  }

  /**
   * 누를 까닭이 없는 줄인가 — 끊긴 연결의 줄과 때가 지난 재알림은 늘 그렇다(mailbox.stray): 다른 우편이 기다려도 누르지 않고 화면에 남았다고
   * 보인다(MailCounts.notice — 사람이 지우면 다음 안내가 들어간다). 거둔 알림뿐인 안내(웹 알림의 주체가 바뀌었거나 껐다 · 멈췄던 작업자가 풀렸다)와 연결이 살아 있는데 그 사이
   * 읽은 재알림은, 알릴 다른 우편이 있으면 누른다: 읽을 것이 없는 줄이 그 우편을 막지 않게.
   */
  private idle(session: TermSession, { pointer: { noticeId }, again }: Held): boolean {
    const { mailbox } = session;
    return mailbox.stray(noticeId) || ((again ? !mailbox.remindable(noticeId) : mailbox.recalled(noticeId)) && this.host.batch(session).length === 0);
  }

  /** 두 쓰기 직전의 관계 재확인과 시도 기록. 붙인 뒤에는 사유가 사라졌어도 그 줄의 Enter 는 이어 간다(take 는 유효한 것만 준다) — 거둔 알림뿐이면({@link idle}) 아니다. */
  private hold(session: TermSession, held: Held, typed = false): NoticeHold {
    const { mailbox } = session;
    const { pointer, items, again } = held;
    return {
      check: () => {
        if (!this.host.receives(session)) throw new TermError("TERM_MAIL_NOT_ACCEPTED", "the session can no longer receive this mail");
        if (!rested(session, held)) throw new TermError("TERM_SUBMIT_CHANGED", "the app started working again; the notice waits for its turn to end");
        if (!typed && !(again ? mailbox.reminder() === pointer.noticeId : this.host.wakes(session, valid(items, mailbox.noticeRefs(pointer.noticeId))))) {
          throw new TermError("TERM_MAIL_GONE", "the mail was handled before the notice was typed");
        }
        if (typed && this.idle(session, held)) throw new TermError("TERM_MAIL_GONE", "everything in this notice was taken back before it was read");
      },
      typed: () => {
        typed = true;
        if (again) mailbox.markReminded(pointer.noticeId);
        else mailbox.markNotice(pointer.noticeId, "held");
      },
      // 확인되기 전까지는 «모름» — 앱이 확인보다 먼저 take 하면 우편함이 submitted 로 올린다.
      pressing: () => {
        if (!again) mailbox.markNotice(pointer.noticeId, "unknown");
      },
    };
  }

  private settle(session: TermSession, slot: Slot, held: Held, outcome: NoticeOutcome, mark?: string): void {
    const { mailbox } = session;
    const { noticeId } = held.pointer;
    this.host.settled(session, noticeId, outcome);
    // 실을 우편이 사라져 물러난 것은 입력 조건 탓이 아니다 — 다음 우편까지 막지 않는다.
    const refused = outcome.code === "TERM_MAIL_GONE" ? undefined : mark;
    if (outcome.state === "held") {
      // 이미 보류 중이던 안내의 Enter 가 거절됐다 — 같은 조건에서 되풀이하지 않는다.
      if (slot.held && refused !== undefined) slot.refused = refused;
      slot.held = held;
      return;
    }
    delete slot.held;
    if (outcome.state === "not-sent" && refused !== undefined) slot.refused = refused;
    if (held.again) {
      mailbox.reminderGone(noticeId);
      return;
    }
    if (outcome.state === "not-sent") {
      mailbox.releaseNotice(noticeId);
      return;
    }
    // 이미 도구가 받아 갔거나 다 처리했으면 제출된 것이다.
    const state = mailbox.noticeViews().find((view) => view.noticeId === noticeId)?.state;
    if (state === undefined) return;
    if (state !== "submitted") {
      mailbox.markNotice(noticeId, outcome.state);
      if (outcome.state !== "submitted") {
        this.host.missed(session, held.items);
        return;
      }
    }
    if (mailbox.untaken(noticeId)) this.watch(session);
  }
}

/** 우편 도구 없이 CLI 로 읽는 세션인가(agy — mailLaunch). */
export function readsByCli(session: TermSession): boolean {
  const { mail } = session.spec;
  return mail !== undefined && "cli" in mail;
}

/** 지금 써도 되는 차례인가 — agy 에는 쉴 때만 쓴다(오르카 antigravity-mail-readiness 와 같다). Claude·Codex 는 작업 중에도 쓴다. 한 번 더 알리는 것은 모두 쉴 때만. */
function rested(session: TermSession, held?: Held): boolean {
  return (!readsByCli(session) && !held?.again) || session.turnEnded();
}

/** 그 우편의 안내가 제출됐나 — 이미 받아 처리했으면 안내도 후보도 남지 않는다. */
function notified(session: TermSession, mailId: string): boolean {
  const view = session.mailbox.noticeViews().find((notice) => notice.mails.some((mail) => mail.mailId === mailId));
  return view ? view.state === "submitted" : !session.mailbox.candidates().some((item) => item.mailId === mailId);
}

/** 안내가 고정한 건 중 아직 유효한 것. */
function valid(items: readonly WakeCandidate[], refs: readonly MailRef[]): WakeCandidate[] {
  const ids = new Set(refs.map((ref) => ref.mailId));
  return items.filter((item) => ids.has(item.mailId));
}

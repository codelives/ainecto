import { inputCancelled, inputExpired, screenCheck, submitPartial, submitUnknown, TermError } from "./errors";
import { DAEMON_RESPONSE_TIMEOUT_MS, INPUT_QUEUE_MAX_BYTES, INPUT_QUEUE_MAX_ITEMS, INPUT_REFLECT_WAIT_MS } from "./limits";
import type { AgentState } from "./programStatus";

/**
 * 세션 입력 실행자(term 우편함 02) — 한 세션의 PTY 쓰기 순서를 여기 한 곳이 정한다.
 * 설계: _workspace/design/ainecto-term-session-mailbox-design.md «5 한 실행자와 보호 조건»·«준비·실행·재검사» · «14 02»,
 *       _workspace/design/ainecto-term-input-queue-design.md «3 holder 의 두 큐와 실행 규칙»(추천안 d).
 *
 * - 사용자 입력(send·key·attach raw)은 holder 가 받은 순서 그대로(FIFO) 한 건씩 쓴다. ★첫 await «전»에 줄에 선다 — 도착 순서가 곧 쓰기 순서.
 *   한 건 = 한 조각 — 건 사이 바이트를 합치거나 쪼개지 않는다. raw 는 줄이 비었으면 그 자리에서 쓴다(직접 키에 타이머 없음).
 * - 시스템 항목(우편 표시)은 낮은 우선순위로 한 개만 — 사용자 줄이 비고, 실행 중인 건이 없고, 직접 입력 보호가 풀렸을 때만 준비한다.
 *   준비 = 화면을 다 그린 뒤 검사 → 반영 대기 → 다시 다 그린 뒤 검사 → (await 없이) 쓰기. 그 사이 사람 입력·크기 변경·상태 변화가 한 번이라도 있으면 취소.
 *   오래 기다려도 승격하지 않는다. 다시 검사하는 때는 사건(도착·상태 전환·사용자 줄 소진·invalidate·새 항목)뿐 — 같은 상태에서 되풀이하지 않는다.
 * - 직접 입력 보호: 사용자 입력을 실제로 쓰면 «작성 중일 수 있다»로 본다. 그 뒤 새 루트 working 진입 → 그 루트의 done/idle 을 순서대로 봐야 푼다.
 *   쓰기 전부터 하던 작업의 끝·시간 경과로는 풀지 않는다.
 * - 수명(입력 큐 설계 «3.4 수명·상한»): 사용자 입력은 입력원(연결 하나)·유효성(임대 세대)·마감을 지닌다. 마감은 보낸 CLI 가 정한 응답 기한의
 *   남은 시간(없으면 데몬 응답 기한 전체)을 받은 때부터 단조 시계로 잰다 — 이미 지났으면 받지 않는다.
 *   쓰기 직전에 마감·유효성을 다시 보고, 입력원이 끊기면 그 미실행분만 거절한다. 세션 끝은 화면을 기다리던 건까지 바로 거절한다.
 *   «미실행» = 아직 쓰지 않은 건 — 화면을 기다리는 건도 포함한다. 이미 쓴 건은 되돌리지 않는다.
 * - 답이 없는 흐름(attach raw · settle false)은 한 조각이라도 못 쓰면 그 입력원을 닫는다 — 줄 선 나머지와 뒤에 올 조각을 모두 거절한다
 *   (중간이 빠진 채 뒤의 Enter 를 잇지 않는다). holder 는 그 거절을 받으면 연결을 끊는다.
 * - 웹 사용자 제출(term 우편함 03 · 입력 큐 설계 «4»): 본문 → (본문을 쓴 때부터) 반영 대기 → 다시 다 그린 뒤 Enter 까지가 «한 건»이다.
 *   그 사이 온 입력은 모두 Enter 뒤에 쓴다. 본문을 쓴 뒤에는 보낸 연결이 끊겨도 끝내고(받은 한 건은 원래 인스턴스에서), 세션 끝·Enter 직전
 *   검사 거절이면 partial · 쓰기가 던지면 unknown 으로 거절한다 — 어느 쪽도 다시 쓰거나 지우지 않는다.
 * - 화면 확인(입력 큐 설계 «3.4»): 제출이 partial·unknown 으로 끝나면(빈 제출의 Enter 도) 곧바로 «화면 확인 필요»로 바꾸고 확인 번호를 올린다 —
 *   기다리던 입력은 모두 미실행 거절, 확인 전 새 입력도 거절(남은 글을 다른 탭의 Enter 가 제출하지 않게). 푸는 것은 둘뿐 — 로컬 터미널 입력(사람이
 *   화면 앞)과 웹의 «확인 후 직접 입력»({@link InputQueue.confirmCheck} — 본 번호가 지금 번호와 같을 때만 · 쓰기 0). 풀면 번호가 또 오른다.
 *   입력이 확인 번호(누른 순간 본 값)를 달고 오면 지금 번호와 같아야 쓴다 — 늦게 온 옛 키를 재생하지 않는다.
 *   (원격 다리는 번호 없는 구형 웹 입력을 0 으로 싣는다 — 번호가 한 번이라도 바뀐 인스턴스에서는 쓰지 않는다.)
 * - 본문이 있는 제출은 직전 사용자 쓰기의 반영 대기가 끝난 뒤에 검사·본문을 쓴다 — 방금 친 직접 키가 화면에 오기 전의 입력칸을 빈칸으로 보지 않게
 *   (입력 큐 설계 «4» 4).
 * 실제 PTY 쓰기와 조건(붙은 화면·앱 상태·입력칸)은 세션이 넘긴다 — 이 파일은 순서·취소·보호만 안다.
 */

/** 사용자 입력 한 건. */
export interface UserInput {
  /** 대기 상한에 세는 크기(바이트). */
  bytes: number;
  /** true 면 밀린 출력을 다 그린 뒤 쓴다 — 화면 모드로 바이트를 정하는 입력(키 이름·붙여넣기). raw(답이 없는 attach 흐름)는 false. */
  settle: boolean;
  /** 입력원 — holder 의 연결 하나. 끊기면 {@link InputQueue.cancel} 로 그 미실행분을 거절한다. */
  source: object;
  /** 쓰기 직전에 본다 — false 면(받은 뒤 임대가 바뀜) 쓰지 않고 거절한다. */
  valid(): boolean;
  /** 응답 기한까지 남은 ms(보낸 CLI 가 정한 기한 − 지금). 없으면(attach raw · 기한 없는 구 바깥) 데몬 응답 기한 전체. 0 이하면 받지 않는다. */
  remaining?: number;
  /** 쓰기 직전에 본다(동기) — 던지면 쓰지 않고 그 오류로 거절한다(미실행 확정). */
  check?(): void;
  /** 보낸 사람이 키를 누른 순간 본 확인 번호(웹 — term 우편함 03). 지금 번호와 다르면 쓰지 않는다. 없으면(로컬·CLI·구형 웹) 보지 않는다. */
  checkNo?: number;
  /** 로컬 터미널(attach)의 날것 입력 — 사람이 화면 앞에 있다. 화면 확인을 풀고 쓴다. */
  local?: true;
  /** 웹 사용자 제출(빈 제출 포함) — 쓰기가 던지면 unknown 으로 끝내고 화면 확인으로 잠근다(Enter 한 번도 이미 들어갔을 수 있다). */
  submit?: true;
  /** PTY 에 쓴다(동기). 던지면 그 건만 실패한다. */
  write(): void;
  /**
   * 본문 뒤 Enter(웹 사용자 제출 — term 우편함 03). 있으면 write() 를 쓴 때부터 반영 대기 → 다 그린 뒤 check → write 까지 한 건이다.
   * check 가 던지면 Enter 를 쓰지 않는다(partial).
   */
  enter?: { check(): void; write(): void };
}

/** 시스템 항목 한 개(우편 표시). */
export interface SystemInput {
  /** 지금 써도 되나 — 화면을 다 그린 뒤 동기로 본다(붙은 화면·앱 상태·입력칸 같은 이 큐 밖의 조건). */
  ready(): boolean;
  /** PTY 에 쓴다(동기) — 마지막 검사와 이 호출 사이에 await 가 없다. */
  write(): void;
}

export interface InputQueueHost {
  /** 지금까지 받은 출력을 헤드리스 화면이 다 그릴 때까지. */
  settled(): Promise<void>;
  /** 시스템 항목의 검사·쓰기가 던졌다 — 돌려줄 요청이 없으니 남긴다(항목은 버린다). */
  failed(what: string, error: unknown): void;
  /** 화면 확인 상태·번호가 바뀌었다 — 화면을 보는 쪽(웹 frame)에 새 번호를 알린다. */
  checkChanged?(): void;
}

interface Pending {
  input: UserInput;
  /** 본문을 썼고 Enter 를 기다린다(웹 사용자 제출) — 그 반영 대기 타이머. */
  enterTimer?: NodeJS.Timeout;
  /** 이 단조 시각(performance.now)을 넘기면 쓰지 않는다 — 받은 때 + 남은 응답 기한(그 뒤엔 보낸 쪽이 이미 «응답 없음»으로 끝냈다). */
  deadline: number;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** 직접 입력 보호 — clear(풀림) · working(새 루트 working 을 기다림) · end(그 루트의 done/idle 을 기다림). */
type Guard = "clear" | "working" | "end";

export class InputQueue {
  private readonly user: Pending[] = [];
  private queuedBytes = 0;
  /** settle 하는 사용자 건 하나가 화면을 기다리는 중 — 취소되면 undefined 로 바꾸고, 기다리던 쪽은 자기 건이 아직 이것인지 본다. */
  private running: Pending | undefined;
  /** 닫힌 입력원 — 답이 없는 흐름에서 한 조각을 못 썼거나 연결이 끊겼다. 이후 그 입력원의 제출은 거절한다. */
  private readonly closedSources = new WeakSet<object>();
  private guard: Guard = "clear";
  private system: SystemInput | undefined;
  /** 진행 중인 준비 — 취소하면 undefined 로 바꾸고, 준비 쪽은 자기 표가 아직 이것인지 매 await 뒤에 본다. */
  private preparing: { timer?: NodeJS.Timeout } | undefined;
  private closed = false;
  /** 화면 확인 번호 — 확인 상태에 들어가고 나올 때마다 오른다. */
  private checkNo = 0;
  private checkNeeded = false;
  /** 마지막 사용자 쓰기의 단조 시각 — 본문이 있는 제출은 이때부터 반영 대기가 지난 뒤에 검사한다. */
  private lastWriteAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly host: InputQueueHost) {}

  /**
   * 사용자 입력 한 건 — 쓰면 풀리고, 상한 초과·세션 끝·입력원 닫힘·마감·무효·쓰기 실패면 거절된다(거절은 쓰기 전).
   * ★상한 초과·입력원 닫힘의 판정은 이 호출 안에서 동기로 끝난다 — 같은 읽기의 다음 줄은 이미 닫힌 입력원으로 온다.
   */
  submit(input: UserInput): Promise<void> {
    if (this.closed) {
      return Promise.reject(ended());
    }
    if (this.closedSources.has(input.source)) {
      return Promise.reject(inputCancelled("its connection already lost earlier input"));
    }
    const refused = this.checkRefusal(input);
    if (refused) {
      if (!input.settle) this.closeSource(input.source, "its connection lost earlier input");
      return Promise.reject(refused);
    }
    // 남은 기한 — 보낸 쪽의 값이라도 데몬 응답 기한보다 길게 기다리지 않는다.
    const remaining = Math.min(input.remaining ?? DAEMON_RESPONSE_TIMEOUT_MS, DAEMON_RESPONSE_TIMEOUT_MS);
    if (remaining <= 0) {
      return Promise.reject(inputExpired());
    }
    if (this.user.length >= INPUT_QUEUE_MAX_ITEMS || this.queuedBytes + input.bytes > INPUT_QUEUE_MAX_BYTES) {
      const full = new TermError("TERM_INPUT_QUEUE_FULL",
        `This session already has ${this.user.length} inputs waiting (limit ${INPUT_QUEUE_MAX_ITEMS} or ${INPUT_QUEUE_MAX_BYTES} bytes); nothing was sent. Try again.`);
      if (!input.settle) this.closeSource(input.source, "its connection lost earlier input");
      this.drain();
      return Promise.reject(full);
    }
    // ★입력이 «도착»하면 준비를 바로 취소한다 — 실제 쓰기 때 보호를 다시 건다.
    this.cancelPrepare();
    return new Promise<void>((resolve, reject) => {
      this.user.push({ input, deadline: performance.now() + remaining, resolve, reject });
      this.queuedBytes += input.bytes;
      this.drain();
    });
  }

  /** 화면 확인 상태 — 화면(웹 frame)에 실어 보낸다. */
  screenCheck(): { no: number; needed: boolean } {
    return { no: this.checkNo, needed: this.checkNeeded };
  }

  /**
   * 웹의 «확인 후 직접 입력»(사용자가 화면을 보고 누름) — 잠금 중이고 본 번호가 지금 번호와 같을 때만 풀고 번호를 올린다. PTY 에 쓰지 않고
   * 기다리던 입력을 되살리지 않는다(잠글 때 이미 모두 미실행으로 끝냈다). 아니면 TERM_SCREEN_CHECK.
   */
  confirmCheck(seen: number): void {
    if (!this.checkNeeded || seen !== this.checkNo) {
      throw screenCheck(this.checkNeeded ? "the screen check changed since it was shown" : "the screen does not need a check");
    }
    this.checkNeeded = false;
    this.checkNo += 1;
    this.host.checkChanged?.();
  }

  /** 입력원(연결)이 끊겼다 — 그 입력원의 미실행분(화면을 기다리던 건 포함)을 쓰지 않고 거절하고, 이후 제출도 거절한다. */
  cancel(source: object): void {
    this.closeSource(source, "its connection closed");
    this.drain();
  }

  /** 시스템 항목을 둔다(있던 것은 바꾼다 — 새 우편이 오면 묶음이 바뀐다). undefined 면 치운다. 준비 중이었으면 처음부터. */
  offer(item: SystemInput | undefined): void {
    if (this.closed) return;
    this.system = item;
    this.cancelPrepare();
    this.wake();
  }

  /** 앱 상태가 바뀌었다(루트 상태 — 바뀔 때만 부른다). 보호를 한 단계 진행하고, 준비 중이었으면 처음부터 다시 본다. */
  observe(root: AgentState): void {
    if (this.guard === "working" && root === "working") this.guard = "end";
    else if (this.guard === "end" && (root === "done" || root === "idle")) this.guard = "clear";
    this.invalidate();
  }

  /** 화면 조건이 바뀌었다(크기 변경·붙음·뗌·중간 차단) — 준비를 취소하고 처음부터 다시 본다. */
  invalidate(): void {
    this.cancelPrepare();
    this.wake();
  }

  /** 세션 끝(kill 수락·PTY 끝 — 여러 번 불러도 같다) — 화면을 기다리던 건까지 미실행 사용자 입력은 쓰지 않고 바로 거절, 시스템 항목은 버린다. */
  close(): void {
    this.closed = true;
    this.cancelPrepare();
    this.system = undefined;
    const running = this.running;
    this.running = undefined;
    if (running?.enterTimer !== undefined) {
      clearTimeout(running.enterTimer);
      running.reject(submitPartial("the session ended"));
    } else {
      running?.reject(ended());
    }
    for (const pending of this.user.splice(0)) pending.reject(ended());
    this.queuedBytes = 0;
  }

  private drain(): void {
    while (this.running === undefined && !this.closed) {
      const next = this.user.shift();
      if (!next) {
        this.wake();
        return;
      }
      this.queuedBytes -= next.input.bytes;
      if (!next.input.settle) {
        this.writeUser(next);
        continue;
      }
      this.running = next;
      void this.host.settled().then(async () => {
        // 기다리는 동안 취소됐다(세션 끝·입력원 끊김) — 이미 거절했고 다음 건이 돌고 있을 수 있다.
        if (this.running !== next) return;
        // 본문이 있는 제출 — 직전 사용자 쓰기가 아직 반영 대기 안이면 남은 만큼 기다렸다가 다시 다 그린 뒤 본다.
        const left = next.input.enter ? this.lastWriteAt + INPUT_REFLECT_WAIT_MS - performance.now() : 0;
        if (left > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, left));
          if (this.running !== next) return;
          await this.host.settled();
          if (this.running !== next) return;
        }
        this.running = undefined;
        this.writeUser(next);
        this.drain();
      });
    }
  }

  /**
   * 화면 확인 판정 — 확인이 필요하면 로컬 입력만 풀고 지나가고 나머지는 거절, 번호를 단 입력은 지금 번호와 같아야. 거절이면 그 오류.
   * 받을 때와 쓰기 직전에 본다(기다리는 사이 번호가 바뀔 수 있다).
   */
  private checkRefusal(input: UserInput): TermError | undefined {
    if (this.checkNeeded) {
      if (!input.local) return screenCheck("an earlier submit may have left text on the screen");
      this.checkNeeded = false;
      this.checkNo += 1;
      this.host.checkChanged?.();
      return undefined;
    }
    if (input.checkNo !== undefined && input.checkNo !== this.checkNo) {
      return screenCheck("it was typed before the screen check changed");
    }
    return undefined;
  }

  /** 제출이 partial·unknown 으로 끝났다 — 화면 확인으로 바꾸고 기다리던 입력을 모두 미실행으로 끝낸다(재생하지 않는다). */
  private needCheck(): void {
    if (!this.checkNeeded) {
      this.checkNeeded = true;
      this.checkNo += 1;
      this.host.checkChanged?.();
    }
    for (const pending of this.user.splice(0)) {
      if (!pending.input.settle) this.closedSources.add(pending.input.source);
      pending.reject(screenCheck("an earlier submit may have left text on the screen"));
    }
    this.queuedBytes = 0;
  }

  /** 쓰기 직전 — 마감·유효성을 다시 보고 쓴다. 못 쓰는 건은 {@link fail} 로. */
  private writeUser(pending: Pending): void {
    if (performance.now() > pending.deadline) {
      this.fail(pending, inputExpired());
      return;
    }
    if (!pending.input.valid()) {
      this.fail(pending, inputCancelled("the term daemon that sent it no longer holds the holder lease"));
      return;
    }
    const refused = this.checkRefusal(pending.input);
    if (refused) {
      this.fail(pending, refused);
      return;
    }
    try {
      pending.input.check?.();
    } catch (error) {
      this.fail(pending, error);
      return;
    }
    this.guard = "working";
    const enter = pending.input.enter;
    const submitted = pending.input.submit === true || enter !== undefined;
    try {
      pending.input.write();
    } catch (error) {
      this.fail(pending, submitted ? submitUnknown(error) : error);
      if (submitted) this.needCheck();
      return;
    } finally {
      this.lastWriteAt = performance.now();
    }
    if (!enter) {
      pending.resolve();
      return;
    }
    // 본문을 썼다 — Enter 까지 이 건이 줄을 쥔다(drain 은 running 이 비어야 다음 건을 쓴다).
    this.running = pending;
    pending.enterTimer = setTimeout(() => {
      void this.host.settled().then(() => {
        if (this.running !== pending) return;   // 그 사이 세션 끝 — close 가 partial 로 거절했다
        this.running = undefined;
        try {
          enter.check();
        } catch (error) {
          pending.reject(submitPartial(error instanceof Error ? error.message : String(error)));
          this.needCheck();
          this.drain();
          return;
        }
        try {
          enter.write();
          pending.resolve();
        } catch (error) {
          pending.reject(submitUnknown(error));
          this.needCheck();
        } finally {
          this.lastWriteAt = performance.now();
        }
        this.drain();
      });
    }, INPUT_REFLECT_WAIT_MS);
  }

  /** 한 건을 못 썼다 — 거절하고, 답이 없는 흐름이면 그 입력원을 닫는다(뒤 조각을 잇지 않는다). */
  private fail(pending: Pending, error: unknown): void {
    pending.reject(error);
    if (!pending.input.settle) this.closeSource(pending.input.source, "its connection lost earlier input");
  }

  /** 입력원을 닫는다 — 그 입력원의 미실행분(화면을 기다리던 건 포함)을 거절한다. 다음 건을 이어 쓰는 것은 부른 쪽(drain). */
  private closeSource(source: object, why: string): void {
    if (this.closedSources.has(source)) return;
    this.closedSources.add(source);
    // 본문을 쓴 제출은 끝낸다(받은 한 건은 원래 인스턴스에서 — 입력 큐 설계 «4» 6).
    if (this.running?.input.source === source && this.running.enterTimer === undefined) {
      const running = this.running;
      this.running = undefined;
      running.reject(inputCancelled(why));
    }
    for (let index = this.user.length - 1; index >= 0; index -= 1) {
      const pending = this.user[index]!;
      if (pending.input.source !== source) continue;
      this.user.splice(index, 1);
      this.queuedBytes -= pending.input.bytes;
      pending.reject(inputCancelled(why));
    }
  }

  private wake(): void {
    if (this.closed || this.system === undefined || this.preparing || this.running !== undefined || this.user.length > 0 || this.guard !== "clear") return;
    const ticket: { timer?: NodeJS.Timeout } = {};
    this.preparing = ticket;
    this.prepare(ticket).catch((error: unknown) => {
      if (this.preparing === ticket) this.preparing = undefined;
      this.system = undefined;
      this.host.failed("system input", error);
    });
  }

  private async prepare(ticket: { timer?: NodeJS.Timeout }): Promise<void> {
    const current = () => this.preparing === ticket;
    await this.host.settled();
    if (!current()) return;
    if (!this.system?.ready()) {
      this.preparing = undefined;
      return;
    }
    await new Promise<void>((resolve) => {
      ticket.timer = setTimeout(resolve, INPUT_REFLECT_WAIT_MS);
    });
    if (!current()) return;
    await this.host.settled();
    if (!current()) return;
    this.preparing = undefined;
    const item = this.system;
    if (!item?.ready()) return;
    this.system = undefined;
    item.write();
  }

  private cancelPrepare(): void {
    if (this.preparing?.timer !== undefined) clearTimeout(this.preparing.timer);
    this.preparing = undefined;
  }
}

function ended(): TermError {
  return new TermError("TERM_SESSION_ENDED", "The session ended before this input was written; nothing was sent.");
}

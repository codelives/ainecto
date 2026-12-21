import { inputCancelled, inputExpired, submitPartial, submitUnknown, TermError } from "./errors";
import { DAEMON_RESPONSE_TIMEOUT_MS, INPUT_QUEUE_MAX_BYTES, INPUT_QUEUE_MAX_ITEMS, INPUT_REFLECT_WAIT_MS } from "./limits";

/**
 * 세션 입력 실행자(term 우편함 02) — 한 세션의 PTY 쓰기 순서를 여기 한 곳이 정한다.
 * 설계: _workspace/design/ainecto-term-session-mailbox-design.md «5 한 실행자와 보호 조건»·«준비·실행·재검사» · «14 02»,
 *       _workspace/design/ainecto-term-input-queue-design.md «3 holder 의 두 큐와 실행 규칙»(추천안 d).
 *
 * - 사용자 입력(send·key·attach raw)은 holder 가 받은 순서 그대로(FIFO) 한 건씩 쓴다. ★첫 await «전»에 줄에 선다 — 도착 순서가 곧 쓰기 순서.
 *   한 건 = 한 조각 — 건 사이 바이트를 합치거나 쪼개지 않는다. raw 는 줄이 비었으면 그 자리에서 쓴다(직접 키에 타이머 없음).
 * - 도착만으로 쓰는 자동 항목은 없다. 우편 본문(05)·작업자 첫 입력(07)도 사람 요청 한 건으로 이 줄에 선다(아래 «에이전트 넣기»).
 * - 수명(입력 큐 설계 «3.4 수명·상한»): 사용자 입력은 입력원(연결 하나)·유효성(임대 세대)·마감을 지닌다. 마감은 보낸 CLI 가 정한 응답 기한의
 *   남은 시간(없으면 데몬 응답 기한 전체)을 받은 때부터 단조 시계로 잰다 — 이미 지났으면 받지 않는다.
 *   쓰기 직전에 마감·유효성을 다시 보고, 입력원이 끊기면 그 미실행분만 거절한다. 세션 끝은 화면을 기다리던 건까지 바로 거절한다.
 *   «미실행» = 아직 쓰지 않은 건 — 화면을 기다리는 건도 포함한다. 이미 쓴 건은 되돌리지 않는다.
 * - 답이 없는 흐름(attach raw · settle false)은 한 조각이라도 못 쓰면 그 입력원을 닫는다 — 줄 선 나머지와 뒤에 올 조각을 모두 거절한다
 *   (중간이 빠진 채 뒤의 Enter 를 잇지 않는다). holder 는 그 거절을 받으면 연결을 끊는다.
 * - 웹 사용자 제출(term 우편함 03 · 입력 큐 설계 «4»): 본문 → (본문을 쓴 때부터) 반영 대기 → 다시 다 그린 뒤 Enter 까지가 «한 건»이다.
 *   그 사이 온 입력은 모두 Enter 뒤에 쓴다. 본문을 쓴 뒤에는 보낸 연결이 끊겨도 끝내고(받은 한 건은 원래 인스턴스에서), 세션 끝·Enter 직전
 *   검사 거절이면 partial · 쓰기가 던지면 unknown 으로 거절한다 — 어느 쪽도 다시 쓰거나 지우지 않는다.
 *   ★partial·unknown 은 그 한 건의 결과일 뿐이다 — 세션을 잠그지 않고, 기다리던 입력·뒤에 올 입력은 그대로 쓴다(0.21.6 화면 확인 잠금 제거 · Ryan 12-20).
 * - 본문이 있는 제출은 직전 사용자 쓰기의 반영 대기가 끝난 뒤에 검사·본문을 쓴다 — 방금 친 직접 키가 화면에 오기 전의 입력칸을 빈칸으로 보지 않게
 *   (입력 큐 설계 «4» 4).
 * - 에이전트 넣기(term 우편함 05b · 설계 05 «5.4 실행자 접점»): 두 쓰기 직전의 비동기 관찰(inspect)을 큐가 같은 항목을 쥔 채 기다린다.
 *   관찰이 끝나면 취소·종료를 다시 보고, 다음 양보 없이 동기 check → write. 본문 전 관찰 실패는 미실행, Enter 전 실패는 partial.
 * - 질문 답(0.21.3 · 설계 _workspace/astra-dialog-answer-design.md «4»): 본문 전에 방향키를 한 번씩 쓸 수 있다(move). 키마다 반영 대기 → 다 그린 뒤
 *   관찰·검사를 다시 거친다. 쓴 단계를 건이 기억한다 — 첫 쓰기 전 / 이동만 씀 / 본문 씀. 이동만 쓴 뒤의 거절·끊김·끝은 partial(글·Enter 0회)이다.
 * 실제 PTY 쓰기와 조건(전경·앱 상태·입력칸)은 세션이 넘긴다 — 이 파일은 순서·취소만 안다.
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
  /** check 직전에 기다리는 관찰(에이전트 넣기 — 전경 확인). 그동안 이 건이 줄을 쥔다. 던지면 쓰지 않고 그 오류로 거절한다(미실행 확정). */
  inspect?(): Promise<void>;
  /** 쓰기 직전에 본다(동기) — 던지면 쓰지 않고 그 오류로 거절한다(미실행 확정 · 이동을 쓴 뒤면 partial). left = 마감까지 남은 ms. */
  check?(left: number): void;
  /**
   * 본문 전 이동(질문 답 — 0.21.3). check 를 통과할 때마다 본문 전에 부른다(동기). 쓸 키가 있으면 그 쓰기를 돌려준다 — 큐가 쓰고(이동만 씀) 반영 대기 →
   * 다 그린 뒤 inspect·check·move 를 다시 거친다. undefined 면 본문(write)으로 간다. 던지면 쓰지 않는다(이동을 쓴 뒤면 partial).
   */
  move?(): (() => void) | undefined;
  /** 본문 없는 쓰기도 직전 사용자 쓰기의 반영 대기가 끝난 뒤에 본다(보류한 자동 안내의 Enter — 방금 친 키가 화면에 오기 전의 칸을 보지 않게). */
  reflect?: true;
  /** 웹 사용자 제출(빈 제출 포함) — 쓰기가 던지면 unknown 으로 끝낸다(Enter 한 번도 이미 들어갔을 수 있다). */
  submit?: true;
  /** PTY 에 쓴다(동기). 던지면 그 건만 실패한다. */
  write(): void;
  /**
   * 본문 뒤 Enter(웹 사용자 제출 — term 우편함 03). 있으면 write() 를 쓴 때부터 반영 대기 → 다 그린 뒤 check → write 까지 한 건이다.
   * inspect(있으면)·check 가 던지면 Enter 를 쓰지 않는다(partial).
   */
  enter?: { inspect?(): Promise<void>; check(): void; write(): void };
}

export interface InputQueueHost {
  /** 지금까지 받은 출력을 헤드리스 화면이 다 그릴 때까지. */
  settled(): Promise<void>;
  /** 입력 한 건을 줄에 세웠다 — 작업자 첫 입력의 준비 대기가 «다른 입력 접수»를 사건으로 본다(07 «7.2» 4). */
  accepted?(): void;
  /** 쓰는 중·기다리는 입력이 모두 없어졌다 — 자동 안내가 다시 본다. */
  idle?(): void;
}

interface Pending {
  input: UserInput;
  /** 본문을 썼고 Enter 를 기다린다(웹 사용자 제출) — 그 반영 대기 타이머. */
  enterTimer?: NodeJS.Timeout;
  /** 방향키를 하나 이상 썼다(질문 답) — 이후의 거절은 partial. */
  moved?: true;
  /** 방향키를 쓰고 반영을 기다린다 — 그 타이머. */
  moveTimer?: NodeJS.Timeout;
  /** 이 단조 시각(performance.now)을 넘기면 쓰지 않는다 — 받은 때 + 남은 응답 기한(그 뒤엔 보낸 쪽이 이미 «응답 없음»으로 끝냈다). */
  deadline: number;
  resolve: () => void;
  reject: (error: unknown) => void;
}

export class InputQueue {
  private readonly user: Pending[] = [];
  private queuedBytes = 0;
  /** settle 하는 사용자 건 하나가 화면을 기다리는 중 — 취소되면 undefined 로 바꾸고, 기다리던 쪽은 자기 건이 아직 이것인지 본다. */
  private running: Pending | undefined;
  /** 닫힌 입력원 — 답이 없는 흐름에서 한 조각을 못 썼거나 연결이 끊겼다. 이후 그 입력원의 제출은 거절한다. */
  private readonly closedSources = new WeakSet<object>();
  private closed = false;
  /** 마지막 사용자 쓰기의 단조 시각 — 본문이 있는 제출은 이때부터 반영 대기가 지난 뒤에 검사한다. */
  private lastWriteAt = Number.NEGATIVE_INFINITY;
  /** 줄에 세운 입력의 누계 — 값이 같으면 그 사이 받은 입력이 없다(07 경합 차단). */
  private acceptedCount = 0;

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
    return new Promise<void>((resolve, reject) => {
      this.user.push({ input, deadline: performance.now() + remaining, resolve, reject });
      this.queuedBytes += input.bytes;
      this.acceptedCount += 1;
      this.host.accepted?.();
      this.drain();
    });
  }

  /** 줄에 세운 입력의 누계(07 경합 차단 — 표시값 비교만). */
  accepted(): number {
    return this.acceptedCount;
  }

  /** 쓰는 중이거나 기다리는 입력이 있다(07 — 먼저 줄 선 입력이 있으면 위임을 쓰지 않는다). */
  busy(): boolean {
    return this.running !== undefined || this.user.length > 0;
  }

  /** 입력원(연결)이 끊겼다 — 그 입력원의 미실행분(화면을 기다리던 건 포함)을 쓰지 않고 거절하고, 이후 제출도 거절한다. */
  cancel(source: object): void {
    this.closeSource(source, "its connection closed");
    this.drain();
  }

  /** 세션 끝(kill 수락·PTY 끝 — 여러 번 불러도 같다) — 화면을 기다리던 건까지 미실행 사용자 입력은 쓰지 않고 바로 거절한다. */
  close(): void {
    this.closed = true;
    const running = this.running;
    this.running = undefined;
    if (running?.enterTimer !== undefined) {
      clearTimeout(running.enterTimer);
      running.reject(submitPartial("the session ended"));
    } else if (running?.moved) {
      clearTimeout(running.moveTimer);
      running.reject(submitPartial("the session ended", "moved"));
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
        this.host.idle?.();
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
        const left = next.input.enter || next.input.reflect ? this.lastWriteAt + INPUT_REFLECT_WAIT_MS - performance.now() : 0;
        if (left > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, left));
          if (this.running !== next) return;
          await this.host.settled();
          if (this.running !== next) return;
        }
        // 에이전트 넣기 — 관찰을 이 건이 줄을 쥔 채 기다린다. 실패는 미실행(쓰기 0).
        if (next.input.inspect) {
          const seen = await next.input.inspect().then(() => undefined, (error: unknown) => ({ error }));
          if (this.running !== next) return;
          if (seen) {
            this.running = undefined;
            this.fail(next, seen.error);
            this.drain();
            return;
          }
        }
        this.running = undefined;
        this.writeUser(next);
        this.drain();
      });
    }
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
    try {
      pending.input.check?.(pending.deadline - performance.now());
    } catch (error) {
      this.fail(pending, error);
      return;
    }
    let move: (() => void) | undefined;
    try {
      move = pending.input.move?.();
    } catch (error) {
      this.fail(pending, error);
      return;
    }
    if (move) {
      this.writeMove(pending, move);
      return;
    }
    const enter = pending.input.enter;
    const submitted = pending.input.submit === true || enter !== undefined;
    try {
      pending.input.write();
    } catch (error) {
      this.fail(pending, submitted ? submitUnknown(error) : error);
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
      void this.host.settled().then(async () => {
        if (this.running !== pending) return;   // 그 사이 세션 끝 — close 가 partial 로 거절했다
        // Enter 직전 관찰(에이전트 넣기) — 실패면 아래 check 실패와 같이 partial.
        const seen = enter.inspect ? await enter.inspect().then(() => undefined, (error: unknown) => ({ error })) : undefined;
        if (this.running !== pending) return;
        this.running = undefined;
        try {
          if (seen) throw seen.error;
          enter.check();
        } catch (error) {
          pending.reject(submitPartial(error instanceof Error ? error.message : String(error)));
          this.drain();
          return;
        }
        try {
          enter.write();
          pending.resolve();
        } catch (error) {
          pending.reject(submitUnknown(error));
        } finally {
          this.lastWriteAt = performance.now();
        }
        this.drain();
      });
    }, INPUT_REFLECT_WAIT_MS);
  }

  /**
   * 방향키 한 번(질문 답) — 쓰고 이 건이 줄을 쥔 채 반영 대기 → 다 그린 뒤 관찰 → 다시 쓰기 직전 검사부터({@link writeUser}).
   * 쓰기가 던지면 unknown · 관찰 실패는 partial(이동만).
   */
  private writeMove(pending: Pending, move: () => void): void {
    try {
      move();
    } catch (error) {
      pending.reject(submitUnknown(error));
      return;
    } finally {
      this.lastWriteAt = performance.now();
    }
    pending.moved = true;
    this.running = pending;
    pending.moveTimer = setTimeout(() => {
      void this.host.settled().then(async () => {
        if (this.running !== pending) return;   // 그 사이 세션 끝·입력원 끊김 — 이미 partial 로 거절했다
        const seen = pending.input.inspect ? await pending.input.inspect().then(() => undefined, (error: unknown) => ({ error })) : undefined;
        if (this.running !== pending) return;
        this.running = undefined;
        pending.moveTimer = undefined;
        if (seen) this.fail(pending, seen.error);
        else this.writeUser(pending);
        this.drain();
      });
    }, INPUT_REFLECT_WAIT_MS);
  }

  /** 한 건을 못 썼다 — 거절하고, 답이 없는 흐름이면 그 입력원을 닫는다(뒤 조각을 잇지 않는다). 방향키를 쓴 뒤면 partial(이동만). */
  private fail(pending: Pending, error: unknown): void {
    if (pending.moved) {
      pending.reject(submitPartial(error instanceof Error ? error.message : String(error), "moved"));
      return;
    }
    pending.reject(error);
    if (!pending.input.settle) this.closeSource(pending.input.source, "its connection lost earlier input");
  }

  /** 입력원을 닫는다 — 그 입력원의 미실행분(화면을 기다리던 건 포함)을 거절한다. 다음 건을 이어 쓰는 것은 부른 쪽(drain). */
  private closeSource(source: object, why: string): void {
    if (this.closedSources.has(source)) return;
    this.closedSources.add(source);
    // 본문을 쓴 제출은 끝낸다(받은 한 건은 원래 인스턴스에서 — 입력 큐 설계 «4» 6). 방향키만 쓴 질문 답은 새 본문을 시작하지 않고 partial 로 끝낸다.
    if (this.running?.input.source === source && this.running.enterTimer === undefined) {
      const running = this.running;
      this.running = undefined;
      if (running.moved) {
        clearTimeout(running.moveTimer);
        running.reject(submitPartial(why, "moved"));
      } else {
        running.reject(inputCancelled(why));
      }
    }
    for (let index = this.user.length - 1; index >= 0; index -= 1) {
      const pending = this.user[index]!;
      if (pending.input.source !== source) continue;
      this.user.splice(index, 1);
      this.queuedBytes -= pending.input.bytes;
      pending.reject(inputCancelled(why));
    }
  }
}

function ended(): TermError {
  return new TermError("TERM_SESSION_ENDED", "The session ended before this input was written; nothing was sent.");
}

import { TermError } from "./errors";
import { INPUT_QUEUE_MAX_BYTES, INPUT_QUEUE_MAX_ITEMS, INPUT_REFLECT_WAIT_MS } from "./limits";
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
 * 실제 PTY 쓰기와 조건(붙은 화면·앱 상태·입력칸)은 세션이 넘긴다 — 이 파일은 순서·취소·보호만 안다.
 */

/** 사용자 입력 한 건. */
export interface UserInput {
  /** 대기 상한에 세는 크기(바이트). */
  bytes: number;
  /** true 면 밀린 출력을 다 그린 뒤 쓴다 — 화면 모드로 바이트를 정하는 입력(키 이름·붙여넣기). raw 는 false. */
  settle: boolean;
  /** PTY 에 쓴다(동기). 던지면 그 건만 실패한다. */
  write(): void;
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
}

interface Pending {
  input: UserInput;
  resolve: () => void;
  reject: (error: unknown) => void;
}

/** 직접 입력 보호 — clear(풀림) · working(새 루트 working 을 기다림) · end(그 루트의 done/idle 을 기다림). */
type Guard = "clear" | "working" | "end";

export class InputQueue {
  private readonly user: Pending[] = [];
  private queuedBytes = 0;
  /** settle 하는 사용자 건 하나가 실행 중. */
  private busy = false;
  private guard: Guard = "clear";
  private system: SystemInput | undefined;
  /** 진행 중인 준비 — 취소하면 undefined 로 바꾸고, 준비 쪽은 자기 표가 아직 이것인지 매 await 뒤에 본다. */
  private preparing: { timer?: NodeJS.Timeout } | undefined;
  private closed = false;

  constructor(private readonly host: InputQueueHost) {}

  /** 사용자 입력 한 건 — 쓰면 풀리고, 상한 초과·세션 끝·쓰기 실패면 거절된다(거절은 쓰기 전). */
  submit(input: UserInput): Promise<void> {
    if (this.closed) {
      return Promise.reject(ended());
    }
    if (this.user.length >= INPUT_QUEUE_MAX_ITEMS || this.queuedBytes + input.bytes > INPUT_QUEUE_MAX_BYTES) {
      return Promise.reject(new TermError("TERM_INPUT_QUEUE_FULL",
        `This session already has ${this.user.length} inputs waiting (limit ${INPUT_QUEUE_MAX_ITEMS} or ${INPUT_QUEUE_MAX_BYTES} bytes); nothing was sent. Try again.`));
    }
    // ★입력이 «도착»하면 준비를 바로 취소한다 — 실제 쓰기 때 보호를 다시 건다.
    this.cancelPrepare();
    return new Promise<void>((resolve, reject) => {
      this.user.push({ input, resolve, reject });
      this.queuedBytes += input.bytes;
      this.drain();
    });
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

  /** 세션 끝 — 대기 중인 사용자 입력은 쓰지 않고 거절, 시스템 항목은 버린다. */
  close(): void {
    this.closed = true;
    this.cancelPrepare();
    this.system = undefined;
    for (const pending of this.user.splice(0)) pending.reject(ended());
    this.queuedBytes = 0;
  }

  private drain(): void {
    while (!this.busy && !this.closed) {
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
      this.busy = true;
      void this.host.settled().then(() => {
        this.busy = false;
        if (this.closed) next.reject(ended());
        else this.writeUser(next);
        this.drain();
      });
    }
  }

  private writeUser(pending: Pending): void {
    this.guard = "working";
    try {
      pending.input.write();
      pending.resolve();
    } catch (error) {
      pending.reject(error);
    }
  }

  private wake(): void {
    if (this.closed || this.system === undefined || this.preparing || this.busy || this.user.length > 0 || this.guard !== "clear") return;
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

import { USAGE_LIMIT } from "../agent/reply";
import { errorMessage } from "./errors";
import { WORKER_DONE_QUIET_MS, WORKER_SIGN_IN_QUIET_MS, WORKER_START_WAIT_MS } from "./limits";
import type { TurnSight } from "./programStatus";
import type { TermSession } from "./session";
import type { Attempt } from "./workerAttempt";

/**
 * 멈춘 작업자를 총괄에게 알리기(오르카 v1.4.312 `workers/turn-stops`·`workers/approvals` 의 동작을 따른다) — 결과 없이 차례를 끝냈거나, 오류로 멈췄거나, 사람의 승인을
 * 기다리거나, 과제를 넣었는데 시작하지 않는 작업자. 무엇이 지켜볼 작업자인지는 WorkerDesk 가, 지금 모양은 도구 자신의 상태 보고(TermSession.turnSight)가 정한다.
 * 여기는 «언제 한 번 알리고 언제 풀리나»만 안다.
 * ★세션과 장부가 변화를 알릴 때({@link look}·{@link all})만 본다. 타이머는 모양이 그대로인지 한 번 더 볼 때까지의 기다림과, 뒤에서 도는 일 때문에
 *   보류한 동안의 다시 보기뿐이다 — Codex 가 남긴 명령은 끝나도 상태도 화면도 바뀌지 않을 수 있다.
 * ★창의 내용·화면 글은 싣지 않는다(명령에 비밀값이 있을 수 있다). 승인·거절을 대신하는 길도 없다.
 */

/**
 * finished: 결과도 질문도 없이 차례를 끝냄 · errored: 오류로 멈춤 · usage-limit: 그 둘 중 화면에 한도 문구가 있음 · needs-input: 승인·질문 창에서 기다림 ·
 * prompt-closed: 알린 그 창이 닫힘 · start-unconfirmed: 과제를 넣었는데 차례가 시작되지 않음 · start-ready: 과제를 못 넣은(notSent) 도구가 이제 준비됨.
 */
export type WorkerStop = "finished" | "errored" | "usage-limit" | "needs-input" | "prompt-closed" | "start-unconfirmed" | "start-ready";

/** 지켜볼 작업자의 지금 일 — 실행 중인 시도와 살아 있는 총괄 · 작업자가 그 시도에서 받아 본 총괄의 글 수(Mailbox.heard). */
export interface Errand {
  attempt: Extract<Attempt, { stage: "running" }>;
  main: TermSession;
  heard: number;
}

/** 다 되었는데도 알리지 않은 까닭 — question: 답을 기다리는 질문이 있음 · mail: 깨우는 일을 우편이 맡고 있음 · background: 뒤에서 도는 일이 있음 · repeated: 이미 알렸고 그 뒤 새로 받아 본 글이 없음 · full: 총괄 우편함이 참. */
export type StopHold = "question" | "mail" | "background" | "repeated" | "full";

export interface StopsHost {
  /** 그 작업자의 지금 일 — 사람이 직접 연 세션·총괄·결과를 낸 작업자면 undefined. */
  errand(worker: TermSession): Errand | undefined;
  /** 이 작업자를 깨우는 일을 우편이 맡고 있나(MailWake.due). */
  due(worker: TermSession): boolean;
  /** 알림·풀림·보류의 한 줄(로그). */
  noted(worker: TermSession, note: { stop: WorkerStop; state: "told" | "withdrawn" } | { stop: WorkerStop; state: "held"; why: StopHold }): void;
  failed(worker: TermSession, message: string): void;
}

interface Watch {
  readonly attemptId: string;
  readonly main: TermSession;
  /** 마지막으로 본 시도의 판본 — 과제 전달이 나아가면 오른다. */
  version: number;
  /** 마지막으로 본 모양(상태 모름은 앞 모양을 바꾸지 않는다) · 모양이 바뀔 때마다 오르는 번호. */
  seen: TurnSight;
  turn: number;
  /** 기다림을 버릴 때마다 오르는 번호 — 뒤를 확인하는 사이 올랐으면 그 판정은 버린다. */
  round: number;
  /** 과제를 받은 뒤 일하는 것을 봤다. */
  worked: boolean;
  /** 과제를 못 넣었다(notSent)는 것을 본 때의 turn — 그 뒤에 모양이 바뀌어야 «이제 준비됨»이다. */
  refused?: number;
  /** 아직 풀리지 않은 알림. before = 거두면 되돌릴 {@link reported}. */
  told?: { stop: WorkerStop; mailId: string; before: number };
  /**
   * 차례 끝을 마지막으로 알렸을 때까지 작업자가 받아 본 총괄의 글 수 — 그 뒤 새로 받아 본 것이 없으면 다시 알리지 않는다(오르카 reportedMailCount).
   * 저장했거나 안내만 들어간 글은 그것을 읽을 다음 차례의 몫이다.
   */
  reported: number;
  timer?: NodeJS.Timeout;
  /** 기다리기 시작한 때까지 작업자에 쓴 Enter 의 누계 — 그 뒤 늘었으면 새 입력을 냈다({@link WorkerStops.entered}). */
  enters: number;
  /** 뒤에서 도는 일로 보류했다 — 그 일이 아무 변화 없이 끝날 수 있어 다시 볼 때. */
  recheck?: NodeJS.Timeout;
  /** 확인하는 중 · 그 사이 변화가 더 있었다. */
  checking: boolean;
  again: boolean;
  /** 마지막으로 적은 보류 — 같은 줄을 되풀이하지 않는다. */
  held?: string;
}

const prompting = (seen: TurnSight): boolean => seen === "blocked" || seen === "sign-in";

/** 지금 모양에서 알릴 것과 그 전에 기다릴 시간 — 없으면 undefined. 순수 함수. */
export function stopOf(watch: Pick<Watch, "seen" | "turn" | "worked" | "refused">, dispatch: Errand["attempt"]["dispatch"]["state"]): { stop: WorkerStop; wait: number } | undefined {
  if (dispatch === "waiting" || dispatch === "submitting") return undefined;
  if (dispatch === "notSent") {
    // 못 넣은 까닭은 총괄이 그 답으로 이미 안다 — 그 뒤에 준비된 것만 새 소식이다.
    return watch.seen === "rest" && watch.refused !== undefined && watch.turn > watch.refused ? { stop: "start-ready", wait: WORKER_DONE_QUIET_MS } : undefined;
  }
  switch (watch.seen) {
    case "blocked":
      return { stop: "needs-input", wait: 0 };
    case "sign-in":
      return { stop: "needs-input", wait: WORKER_SIGN_IN_QUIET_MS };
    case "error":
      return { stop: "errored", wait: WORKER_DONE_QUIET_MS };
    case "rest":
      if (watch.worked) return { stop: "finished", wait: WORKER_DONE_QUIET_MS };
      // 넣다 만 것(partial·unknown)은 총괄이 그 답으로 이미 안다.
      return dispatch === "submitted" ? { stop: "start-unconfirmed", wait: WORKER_START_WAIT_MS } : undefined;
    default:
      return undefined;
  }
}

/** 보이는 화면에 도구의 사용 한도 문구로 시작하는 줄이 있나(앞의 기호는 건너뛴다) — 이미 멈춘 작업자의 까닭을 가를 때만 쓴다. 순수 함수. */
export function limitShown(lines: readonly string[]): boolean {
  return lines.some((line) => {
    const text = line.replace(/^[^\p{L}]+/u, "");
    return USAGE_LIMIT.some((sentence) => text.startsWith(sentence) && /^(?:$|\s|\.(?:\s|$))/.test(text.slice(sentence.length)));
  });
}

export class WorkerStops {
  private readonly watches = new Map<TermSession, Watch>();
  /** 총괄 우편함에 쓰는 중 — 그 변화가 {@link look} 으로 되돌아와 같은 알림을 또 넣지 않게. */
  private writing = false;

  constructor(private readonly host: StopsHost) {}

  /** 이 세션의 무언가가 바뀌었다 — 작업자면 자기 자신, 총괄이면 그 작업자들(결과를 받았거나 질문을 닫았다). */
  look(session: TermSession): void {
    if (session.role === "sub") return this.inspect(session);
    if (session.role !== "main") return;
    for (const [worker, watch] of [...this.watches]) if (watch.main === session) this.inspect(worker);
  }

  /** 장부가 바뀌었다(첫 제출이 끝남·세션이 끝남) — 지켜보던 작업자를 모두 다시 본다. */
  all(): void {
    for (const worker of [...this.watches.keys()]) this.inspect(worker);
  }

  private inspect(worker: TermSession): void {
    if (this.writing) return;
    const errand = this.host.errand(worker);
    let watch = this.watches.get(worker);
    if (watch && watch.attemptId !== errand?.attempt.attemptId) {
      this.close(worker, watch);
      watch = undefined;
    }
    if (!errand) return;
    const { attemptId, version, dispatch } = errand.attempt;
    const seen = worker.turnSight();
    if (!watch) {
      watch = { attemptId, main: errand.main, version, seen, turn: 0, round: 0, worked: seen === "working", reported: -1, enters: 0, checking: false, again: false };
      this.watches.set(worker, watch);
    } else if (version !== watch.version) {
      this.delivered(worker, watch, version);
    }
    if (dispatch.state === "notSent") watch.refused ??= watch.turn;
    // 상태를 잃었다 — 기다리던 판정은 버리고 다시 보고하면 거기서부터 새로 기다린다(오르카 stillStopped). 이미 알린 것은 그대로다.
    if (seen === "unknown") return this.drop(watch);
    if (seen !== watch.seen) this.moved(worker, watch, errand, seen);
    this.judge(worker, watch, errand);
  }

  /** 시도가 끝났거나 바뀌었다 — 기다림을 버리고, 아직 안 읽힌 알림은 거둔다. */
  private close(worker: TermSession, watch: Watch): void {
    this.watches.delete(worker);
    this.drop(watch);
    if (watch.told) this.withdraw(worker, watch, watch.told);
  }

  /** 기다리던 판정을 버린다. */
  private drop(watch: Watch): void {
    watch.round += 1;
    clearTimeout(watch.timer);
    delete watch.timer;
    clearTimeout(watch.recheck);
  }

  /** 과제 전달이 나아갔다 — 못 넣었던 과제를 다시 넣는 것이면 준비 알림은 풀리고, 시작했는지는 새 제출부터 본다(그 앞의 차례는 이 과제의 것이 아니다). */
  private delivered(worker: TermSession, watch: Watch, version: number): void {
    watch.version = version;
    if (watch.refused === undefined) return;
    delete watch.refused;
    watch.worked = watch.seen === "working";
    this.drop(watch);
    const { told } = watch;
    delete watch.told;
    if (told) this.withdraw(worker, watch, told);
  }

  /** 모양이 바뀌었다 — 앞 모양의 알림은 풀린다. 총괄이 이미 읽은 창만 닫혔다고 알린다. 같은 창에서 이어 기다리는 것(로그인 확인 → 권한)은 그대로다. */
  private moved(worker: TermSession, watch: Watch, errand: Errand, seen: TurnSight): void {
    const { told } = watch;
    watch.seen = seen;
    watch.turn += 1;
    this.drop(watch);
    if (seen === "working") watch.worked = true;
    if (!told || (told.stop === "needs-input" && prompting(seen))) return;
    delete watch.told;
    if (!this.withdraw(worker, watch, told) && told.stop === "needs-input") this.tell(worker, watch, errand, "prompt-closed");
  }

  private withdraw(worker: TermSession, watch: Watch, told: NonNullable<Watch["told"]>): boolean {
    if (!this.write(() => watch.main.mailbox.withdraw(told.mailId))) return false;
    watch.reported = told.before;
    this.host.noted(worker, { stop: told.stop, state: "withdrawn" });
    return true;
  }

  private judge(worker: TermSession, watch: Watch, errand: Errand): void {
    if (watch.checking) {
      watch.again = true;
      return;
    }
    if (watch.told || watch.timer) return;
    const next = stopOf(watch, errand.attempt.dispatch.state);
    if (!next) return;
    clearTimeout(watch.recheck);
    if (next.wait === 0) return this.tell(worker, watch, errand, next.stop);
    watch.enters = worker.enterCount();
    watch.timer = setTimeout(() => {
      delete watch.timer;
      watch.checking = true;
      void this.confirm(worker, watch).catch((error: unknown) => this.host.failed(worker, errorMessage(error))).finally(() => {
        watch.checking = false;
        if (!watch.again) return;
        watch.again = false;
        if (this.watches.get(worker) === watch) this.inspect(worker);
      });
    }, next.wait).unref();
  }

  /** 기다린 뒤에도 그대로인가 — 바깥을 읽는 동안 다시 움직였으면 물러난다. 마지막 판정과 알림은 한 동기 구간이다. */
  private async confirm(worker: TermSession, watch: Watch): Promise<void> {
    const { round } = watch;
    const now = (): { errand: Errand; stop: WorkerStop } | undefined => {
      const errand = this.watches.get(worker) === watch && watch.round === round ? this.host.errand(worker) : undefined;
      const next = errand && errand.attempt.attemptId === watch.attemptId ? stopOf(watch, errand.attempt.dispatch.state) : undefined;
      return errand && next && { errand, stop: next.stop };
    };
    const first = now();
    if (!first || this.entered(worker, watch)) return;
    const early = this.holding(worker, watch, first.errand, first.stop);
    if (early) return this.hold(worker, watch, first.stop, early);
    const background = first.stop === "finished" && await worker.busyBehind();
    const limited = (first.stop === "finished" || first.stop === "errored") && limitShown(await worker.read({ scrollback: false }));
    const last = now();
    if (!last || this.entered(worker, watch)) return;
    const why = background ? "background" : this.holding(worker, watch, last.errand, last.stop);
    if (background) watch.recheck = setTimeout(() => this.inspect(worker), WORKER_START_WAIT_MS).unref();
    if (why) return this.hold(worker, watch, last.stop, why);
    this.tell(worker, watch, last.errand, limited ? "usage-limit" : last.stop);
  }

  /**
   * 기다리는 사이 새 입력을 냈나(답·지시의 안내 · 사람) — 그 차례가 시작되기까지 처음부터 다시 기다린다(확인이 끝나면 새 타이머를 건다). 앱은 입력칸을 비운 뒤
   * 조금 늦게 «일하는 중»을 알릴 수 있다. 오르카는 차례가 끝난 순간에만 판정해 이 틈이 없고, 우리는 쉬는 동안의 변화에서도 판정한다.
   */
  private entered(worker: TermSession, watch: Watch): boolean {
    if (worker.enterCount() === watch.enters) return false;
    watch.again = true;
    return true;
  }

  /**
   * 멈춘 것이 아니라 기다리는 것인가 — 우편이 깨울 것이거나, 차례 끝이면 답을 기다리는 질문이 있거나 이미 알린 뒤 새로 받아 본 글이 없다.
   * 오류로 멈춘 앱에는 우편 안내를 넣지 않으므로(TermSession.noticeOpen) 우편이 있어도 알린다.
   */
  private holding(worker: TermSession, watch: Watch, { attempt, heard }: Errand, stop: WorkerStop): StopHold | undefined {
    if (stop === "finished") {
      if (attempt.asked !== undefined) return "question";
      if (heard <= watch.reported) return "repeated";
    }
    return (stop === "finished" || stop === "start-unconfirmed") && this.host.due(worker) ? "mail" : undefined;
  }

  private hold(worker: TermSession, watch: Watch, stop: WorkerStop, why: StopHold): void {
    const line = `${watch.turn} ${stop} ${why}`;
    if (watch.held === line) return;
    watch.held = line;
    this.host.noted(worker, { stop, state: "held", why });
  }

  private tell(worker: TermSession, watch: Watch, { attempt, main, heard }: Errand, stop: WorkerStop): void {
    const { taskId, attemptId } = attempt;
    const mailId = this.write(() => main.mailbox.deliverStop({ from: worker.instance, taskId, attemptId }, stop, stopText(stop, worker.name, attempt)));
    // 자리가 없다 — 이 작업자의 다음 변화에서 다시 본다.
    if (mailId === undefined) return this.hold(worker, watch, stop, "full");
    if (stop !== "prompt-closed") watch.told = { stop, mailId, before: watch.reported };
    if (stop === "finished" || stop === "usage-limit") watch.reported = heard;
    this.host.noted(worker, { stop, state: "told" });
  }

  private write<T>(change: () => T): T {
    this.writing = true;
    try {
      return change();
    } finally {
      this.writing = false;
    }
  }
}

/** 총괄이 읽는 고정 글 — 작업자나 화면의 글은 들어가지 않는다. */
function stopText(stop: WorkerStop, name: string, { attemptId, version }: Errand["attempt"]): string {
  const look = `Look at its screen with ainecto term read ${name}`;
  const next = "Then send it new instructions, ask the user, or close it and start another worker for the task.";
  switch (stop) {
    case "finished":
      return `The worker ${name} ended its turn without sending a result or a question, and nothing was seen that would wake it. The task is still open. ${look}. ${next} `
        + "You are not told again until it has read something new from you.";
    case "errored":
      return `The worker ${name} stopped on an error without sending a result. The task is still open. ${look}. ${next}`;
    case "usage-limit":
      return `The worker ${name} stopped without sending a result, and its screen shows a usage-limit message. The task is still open. ${look} for the reset time. `
        + "Then wait for the reset, or ask the user whether to give the task to another tool.";
    case "needs-input":
      return `The worker ${name} is waiting on its own screen for a person: a permission request, a question or a sign-in. Mail does not answer it. Tell the user to answer it `
        + "in that session. Never answer or approve it for them. Go on with other work; you are told when it closes.";
    case "prompt-closed":
      return `The prompt that the worker ${name} was waiting on has closed. How it was answered is not known. There is nothing to do unless the worker stops again.`;
    case "start-unconfirmed":
      return `The task was typed into the worker ${name} and Enter was pressed, but its turn was not seen to start; the text may still be in its input box. ${look} and ask the user to `
        + "check it. Do not send the task again. If it starts, it reports as usual.";
    case "start-ready":
      return `The worker ${name} can take input now, but its task was never delivered. Deliver it with ainecto term mail dispatch --attempt ${attemptId} --version ${version}.`;
  }
}

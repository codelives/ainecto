import type { DaemonLog } from "./daemonLog";
import { errorCode, errorMessage, TermError } from "./errors";
import type { RestartBook, RestartEntry, Reopening, RestartPhase, RestartResult } from "./restartBook";
import type { TermSession } from "./session";

/**
 * 새 holder 가 «모든 세션 다시 시작»의 목록(restartBook)을 차례대로 다시 여는 일 — 도우미가 없어도 여기서 끝난다.
 * 다 열어 보고 나서야 결과를 쓴다(done). 그 전에 이 holder 까지 죽으면 연 세션도 함께 죽으므로, 다음 holder 가 closing 의 목록을 처음부터 다시 연다 — 산 세션이 둘 생기는 일은 없다.
 */
export interface ReopenHost {
  /** 세션 하나를 연다 — 이름은 {@link ReopenDesk.reserves} 가 잡아 둔 것이다. */
  open(entry: RestartEntry, command: string[] | null): Promise<TermSession>;
  /** 연 도구가 정말 돌고 있나 — 볼 수 없으면 아니라고 한다. */
  toolRuns(session: TermSession): Promise<boolean>;
  /** 못 연 줄을 복원 목록(매니페스트)에 남긴다. */
  keep(entry: RestartEntry): void;
  /** 기록을 바꾼다 — 지금 이 요청의 from 단계일 때만, 그때 파일에 있는 것에서(restartBook.changeRestartBook). */
  write(id: string, from: RestartPhase, change: (book: RestartBook) => RestartBook): Promise<RestartBook>;
  /** 다 끝났다 — 세션도 연결도 없으면 holder 가 끝날 차례다. */
  settled(): void;
  log: DaemonLog;
  /** holder 가 끝나는 중이면 더 열지 않는다. */
  signal: AbortSignal;
}

/**
 * 연 도구가 이만큼 살아 있으면 열린 것으로 본다. 없는 대화 번호를 받은 도구는 오류 한 줄을 찍고 끝난다. 짧으면 «열었다»고 잘못 말하고, 길면 그만큼 결과가 늦다.
 * 없는 번호로 열어 재 보니 Claude 2.1.358 은 1.1초, Codex 0.178.0 은 1.8초에 끝났다(M 시리즈 맥 · 한 번씩) — 느린 PC 를 보아 그 두세 배로 둔다.
 */
const SETTLE_MS = 5_000;

/** 연 세션 하나 — ended 는 지켜보는 사이 끝났다. */
interface Watched {
  entry: RestartEntry;
  as: Reopening;
  session: TermSession;
  ended: boolean;
}

export class ReopenDesk {
  /** 지금 다시 여는 중인 줄 — 아직 안 연 이름은 남이 쓰지 못한다. */
  private readonly waiting = new Set<string>();
  /** 막 연 도구 세션 — 바로 끝나는지 본다. */
  private watched: Watched[] = [];
  private running = false;

  constructor(private readonly host: ReopenHost, private book: RestartBook | undefined, private readonly settleMs = SETTLE_MS) {
    // ★듣기 «전에» 이름을 잡는다 — 붙자마자 온 요청이 같은 이름의 세션을 먼저 만들지 못하게.
    if (book?.phase === "closing") this.begin(book.sessions);
  }

  get busy(): boolean {
    return this.running;
  }

  reserves(name: string): boolean {
    return this.waiting.has(name);
  }

  /** holder 가 뜬 뒤 한 번 — 닫힌 세션들을 다시 연다. */
  async start(): Promise<void> {
    if (this.running) await this.openAll(this.book!.sessions);
    // 한 번 더 여는 중에 앞 holder 가 죽었다 — 못 연 것으로 끝낸다(그 줄은 복원 목록에도 있다).
    else if (this.book?.phase === "retrying") await this.finish("retrying", new Map());
  }

  /** 앞서 못 연 것들을 한 번 더(웹 «다시 열기») — «여는 중»을 기록한 뒤에 다시 열 수를 주고, 여는 것은 기다리지 않는다. request 는 보고 있던 결과의 번호다. */
  async retry(request: string): Promise<number> {
    const { book } = this;
    if (book?.id !== request || this.running || book.phase !== "done") throw new TermError("TERM_RESTART_MOVED", "Another restart of the terminal sessions has begun since then; nothing was reopened.");
    const failed = book.sessions.filter((entry) => entry.result !== undefined && "failed" in entry.result);
    if (failed.length === 0) return 0;
    this.begin(failed);
    try {
      this.book = await this.host.write(book.id, "done", (now) => ({ ...now, phase: "retrying",
        sessions: now.sessions.map(({ result, ...entry }) => ({ ...entry, ...(result && "opened" in result ? { result } : {}) })) }));
    } catch (error) {
      this.end();
      throw error;
    }
    void this.openAll(this.book!.sessions.filter((entry) => entry.result === undefined));
    return failed.length;
  }

  /** 세션이 끝났다 — 막 연 도구 세션이면 참(끝난 세션으로 세지 않고 한 번 더 연다). */
  ended(session: TermSession): boolean {
    const watched = this.watched.find((item) => item.session === session);
    if (watched) watched.ended = true;
    return watched !== undefined;
  }

  /** 사람이 PC 에서 `term restore` 로 연 줄 — 못 연 것에서 뺀다. closed 는 그 줄이 적어 둔 닫은 세션의 instance 다: 이름은 다른 세션의 것과 같을 수 있다. */
  async restored(closed: string | undefined, instance: string): Promise<void> {
    const entry = this.book?.phase === "done" ? this.book.sessions.find((item) => item.instance === closed && item.result !== undefined && "failed" in item.result) : undefined;
    if (entry) await this.finish("done", new Map([[entry.instance, { opened: instance, as: entry.how }]]));
  }

  /** 사람이 모든 세션을 끝냈다(kill-server) — 다음 holder 가 다시 열지 않게 여기서 끝낸다. */
  async abandon(): Promise<void> {
    if (this.running) await this.finish(this.book!.phase, new Map());
  }

  private begin(entries: readonly RestartEntry[]): void {
    this.running = true;
    for (const entry of entries) this.waiting.add(entry.name);
  }

  private end(): void {
    this.running = false;
    this.waiting.clear();
    this.watched = [];
    this.host.settled();
  }

  private async openAll(entries: readonly RestartEntry[]): Promise<void> {
    const { id, phase } = this.book!;
    const results = new Map<string, RestartResult>();
    this.host.log.write({ event: "restart_reopen", id, count: entries.length });
    try {
      for (const entry of entries) {
        // 닫던 도우미가 끊긴 뒤 사람이 닫았거나 재부팅으로 사라졌을 수 있다 — 그 사이 대화와 권한이 바뀌었을 수 있어 저절로 열지 않는다. «다시 열기»로 남는다.
        if (phase === "closing" && !entry.closed) this.fail(entry, "TERM_RESTART_NOT_CLOSED", "the restart did not confirm that it closed this session", results);
        else await this.openOne(entry, entry.command, entry.how, results);
      }
      const again = await this.settle(results);
      for (const { list, ...entry } of again) {
        if (list && entry.how === "resume") await this.openOne(entry, list, "list", results);
        else this.fail(entry, "TERM_ENDED_AT_ONCE", "the tool ended right after it started", results);
      }
      for (const entry of await this.settle(results)) this.fail(entry, "TERM_ENDED_AT_ONCE", "its conversation list ended right after it started", results);
      // 끝나는 중이면 그대로 둔다 — 다음 holder 가 이어서 연다. 사람이 끝냈으면(abandon) 이미 적었다.
      if (this.host.signal.aborted || this.book!.phase !== phase) return;
      await this.finish(phase, results);
      const failed = [...results.values()].filter((result) => "failed" in result).length;
      this.host.log.write({ event: "restart_reopened", id, opened: results.size - failed, failed });
    } finally {
      this.end();
    }
  }

  private async openOne(entry: RestartEntry, command: string[] | null, as: Reopening, results: Map<string, RestartResult>): Promise<void> {
    if (this.host.signal.aborted) return;
    this.waiting.add(entry.name);
    try {
      const session = await this.host.open(entry, command);
      // 셸은 사람이 바로 끝낼 수 있다 — 지켜보지 않는다. 여는 사이 이미 끝났으면 끝 처리가 먼저 지나갔다.
      if (as === "shell") results.set(entry.instance, { opened: session.instance, as });
      else this.watched.push({ entry, as, session, ended: !session.alive });
    } catch (error) {
      this.fail(entry, errorCode(error), errorMessage(error), results);
    } finally {
      this.waiting.delete(entry.name);
    }
  }

  /** 마지막으로 연 것까지 {@link SETTLE_MS} 를 살았는지 보고 결과를 적는다 — 그 전에 끝난 줄들을 준다. */
  private async settle(results: Map<string, RestartResult>): Promise<RestartEntry[]> {
    const { signal } = this.host;
    if (this.watched.some((item) => !item.ended) && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.settleMs);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
    const watched = this.watched;
    this.watched = [];
    if (signal.aborted) return [];
    // 셸에서 띄우던 도구는 도구가 끝나도 셸이 남는다 — 앞에 도구가 없으면 열린 것은 셸이다.
    await Promise.all(watched.filter((item) => !item.ended).map(async ({ entry, as, session }) => {
      results.set(entry.instance, { opened: session.instance, as: await this.host.toolRuns(session) ? as : "shell" });
    }));
    return watched.filter((item) => item.ended).map((item) => item.entry);
  }

  private fail(entry: RestartEntry, code: string, message: string, results: Map<string, RestartResult>): void {
    results.set(entry.instance, { failed: code });
    this.host.keep(entry);
    this.host.log.write({ event: "restart_reopen_failed", name: entry.name, code, message });
  }

  /** done 으로 — 지금 파일의 줄에 결과만 얹는다. 결과가 없는 줄은 holder 가 끝나 못 연 것이다. 못 써도 세션은 열려 있다: 웹에 보일 결과가 낡을 뿐이다. */
  private async finish(from: RestartPhase, results: ReadonlyMap<string, RestartResult>): Promise<void> {
    try {
      this.book = await this.host.write(this.book!.id, from, (now) => ({ ...now, phase: "done",
        sessions: now.sessions.map((entry) => ({ ...entry, result: results.get(entry.instance) ?? entry.result ?? { failed: "TERM_HOLDER_STOPPED" } })) }));
    } catch (error) {
      this.host.log.write({ event: "restart_book_error", message: `${errorCode(error)}: ${errorMessage(error)}` });
    }
  }
}

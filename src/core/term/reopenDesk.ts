import type { DaemonLog } from "./daemonLog";
import { errorCode, errorMessage } from "./errors";
import type { ManifestEntry } from "./manifest";
import type { RestartBook, RestartEntry } from "./restartBook";
import { OPTIONS_UNCLEAR } from "./restartPlan";
import type { TermSession } from "./session";

/**
 * 새 holder 가 «모든 세션 다시 시작»의 목록(restartBook)을 차례대로 다시 여는 일 — 도우미가 없어도 여기서 끝난다.
 * ★하나를 열 때마다 기록을 쓴다. 이 holder 까지 죽으면 연 세션도 함께 죽으므로, 다음 holder 가 closing 의 목록을 처음부터 다시 연다 — 산 세션이 둘 생기는 일은 없다.
 */
export interface ReopenHost {
  /** 세션 하나를 연다 — 이름은 {@link ReopenDesk.reserves} 가 잡아 둔 것이다. */
  open(entry: RestartEntry, command: string[] | null): Promise<TermSession>;
  /** 못 연 줄을 복원 목록(매니페스트)에 남긴다. */
  keep(entry: ManifestEntry): void;
  write(book: RestartBook): Promise<void>;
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

export class ReopenDesk {
  /** 지금 다시 여는 중인 줄 — 아직 안 연 이름은 남이 쓰지 못한다. */
  private readonly waiting = new Set<string>();
  /** 막 연 도구 세션(instance → 줄) — 바로 끝나는지 본다. */
  private readonly fresh = new Map<string, RestartEntry>();
  private readonly early = new Set<RestartEntry>();
  private running = false;

  constructor(private readonly host: ReopenHost, private readonly book: RestartBook | undefined) {
    // ★듣기 «전에» 이름을 잡는다 — 붙자마자 온 요청이 같은 이름의 세션을 먼저 만들지 못하게.
    if (book?.phase === "closing") {
      this.running = true;
      for (const entry of book.sessions) this.waiting.add(entry.name);
    }
    // 한 번 더 여는 중에 앞 holder 가 죽었다 — 못 연 것으로 돌려놓는다(그 줄은 복원 목록에도 있다).
    if (book?.phase === "done") {
      for (const entry of book.sessions) if (entry.opened === undefined) entry.failed ??= "TERM_HOLDER_STOPPED";
    }
  }

  get busy(): boolean {
    return this.running;
  }

  reserves(name: string): boolean {
    return this.waiting.has(name);
  }

  /** holder 가 뜬 뒤 한 번 — 닫힌 세션들을 다시 연다. */
  async start(): Promise<void> {
    if (!this.book) return;
    if (!this.running) return await this.save(this.book);
    this.host.log.write({ event: "restart_reopen", id: this.book.id, count: this.book.sessions.length });
    await this.openAll(this.book, this.book.sessions);
  }

  /** 앞서 못 연 것들을 한 번 더(웹 «다시 열기») — 기다리지 않는다. 결과는 기록에 남는다. 다시 열 수를 준다. */
  retry(): number {
    if (!this.book || this.running) return 0;
    const failed = this.book.sessions.filter((entry) => entry.failed !== undefined);
    if (failed.length === 0) return 0;
    this.running = true;
    for (const entry of failed) {
      delete entry.failed;
      this.waiting.add(entry.name);
    }
    this.host.log.write({ event: "restart_retry", id: this.book.id, count: failed.length });
    void this.openAll(this.book, failed);
    return failed.length;
  }

  /** 세션이 끝났다 — 막 연 도구 세션이면 참(끝난 세션으로 세지 않고 한 번 더 연다). */
  ended(session: TermSession): boolean {
    const entry = this.fresh.get(session.instance);
    if (!entry) return false;
    this.fresh.delete(session.instance);
    this.early.add(entry);
    return true;
  }

  /** 사람이 PC 에서 `term restore` 로 연 줄 — 못 연 것에서 뺀다. */
  restored(name: string, instance: string): void {
    const entry = this.book?.sessions.find((item) => item.name === name && item.failed !== undefined);
    if (!this.book || !entry) return;
    delete entry.failed;
    entry.opened = instance;
    void this.save(this.book);
  }

  /** 사람이 모든 세션을 끝냈다(kill-server) — 다음 holder 가 다시 열지 않게 여기서 끝낸다. */
  async abandon(): Promise<void> {
    if (!this.book || !this.running) return;
    this.book.phase = "done";
    this.book.at = new Date().toISOString();
    await this.save(this.book);
  }

  private async openAll(book: RestartBook, entries: readonly RestartEntry[]): Promise<void> {
    try {
      for (const entry of entries) await this.openOne(book, entry, entry.command);
      const again = await this.settle();
      for (const entry of again) {
        if (entry.reopen.list) await this.openOne(book, entry, entry.reopen.list);
        else this.fail(entry, "TERM_ENDED_AT_ONCE", "the tool ended right after it started");
      }
      for (const entry of await this.settle()) this.fail(entry, "TERM_ENDED_AT_ONCE", "its conversation list ended right after it started");
      // 끝나는 중이면 closing 그대로 둔다 — 다음 holder 가 이어서 연다.
      if (this.host.signal.aborted) return;
      book.phase = "done";
      book.at = new Date().toISOString();
      await this.save(book);
      this.host.log.write({ event: "restart_reopened", id: book.id, opened: entries.filter((entry) => entry.opened !== undefined).length,
        failed: entries.filter((entry) => entry.failed !== undefined).length });
    } finally {
      this.running = false;
      this.waiting.clear();
      this.fresh.clear();
      this.host.settled();
    }
  }

  private async openOne(book: RestartBook, entry: RestartEntry, command: string[] | null): Promise<void> {
    if (this.host.signal.aborted) return;
    delete entry.opened;
    if (entry.failed === OPTIONS_UNCLEAR) {
      this.waiting.delete(entry.name);
      this.fail(entry, OPTIONS_UNCLEAR, "its options could not be carried over, so the tool was not started");
      return await this.save(book);
    }
    this.waiting.add(entry.name);
    try {
      const session = await this.host.open(entry, command);
      entry.opened = session.instance;
      // 셸·그 밖의 명령은 제 할 일을 마치고 바로 끝날 수 있다 — 지켜보지 않는다. 여는 사이 이미 끝났으면 끝 처리가 먼저 지나갔다.
      if (entry.how !== "command") {
        if (session.alive) this.fresh.set(session.instance, entry);
        else this.early.add(entry);
      }
    } catch (error) {
      this.fail(entry, errorCode(error), errorMessage(error));
    } finally {
      this.waiting.delete(entry.name);
    }
    await this.save(book);
  }

  /** 마지막으로 연 것까지 {@link SETTLE_MS} 를 살았는지 보고, 그 전에 끝난 줄들을 준다. */
  private async settle(): Promise<RestartEntry[]> {
    if (this.fresh.size > 0 && !this.host.signal.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, SETTLE_MS);
        this.host.signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    }
    this.fresh.clear();
    const early = [...this.early];
    this.early.clear();
    return this.host.signal.aborted ? [] : early;
  }

  private fail(entry: RestartEntry, code: string, message: string): void {
    delete entry.opened;
    entry.failed = code;
    const { how: _how, opened: _opened, failed: _failed, instance: _instance, ...line } = entry;
    this.host.keep(line);
    this.host.log.write({ event: "restart_reopen_failed", name: entry.name, code, message });
  }

  private async save(book: RestartBook): Promise<void> {
    try {
      await this.host.write(book);
    } catch (error) {
      // 세션은 열린다 — 이 holder 가 죽었을 때 이어 여는 목록과 웹에 보일 결과가 낡을 뿐이다.
      this.host.log.write({ event: "restart_book_error", message: errorMessage(error) });
    }
  }
}

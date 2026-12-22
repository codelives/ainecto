import { errorMessage } from "./errors";
import { INPUT_REFLECT_WAIT_MS } from "./limits";
import type { TermSession } from "./session";

/**
 * 끝난 작업자를 저절로 닫기(설계 _workspace/design/ainecto-term-auto-close-design.md · 오르카 v1.4.312 «Ended») — 무엇이 끝난 작업자인지는 WorkerDesk 가,
 * 그 세션이 조용한지는 TermSession.quietMark 가 정한다. 여기는 «두 번 보고 닫기»만 안다.
 * ★주기 조회·유예 시간이 없다 — 세션이 변화를 알릴 때({@link look})만 본다. 하나라도 확인되지 않으면 닫지 않는다(안 닫힐 뿐이다).
 */
export interface CloseHost {
  /** 이 세션의 변화로 지금 닫을 후보 — 작업자면 자기 자신, 총괄이면 그 총괄의 작업자들. */
  finished(session: TermSession): TermSession[];
  close(session: TermSession): void;
  failed(session: TermSession, message: string): void;
}

export class AutoClose {
  /** 확인 중인 작업자 → 그 확인을 시작한 뒤 변화가 더 있었나. */
  private readonly checking = new WeakMap<TermSession, boolean>();

  constructor(private readonly host: CloseHost) {}

  look(session: TermSession): void {
    for (const worker of this.host.finished(session)) {
      if (this.checking.has(worker)) {
        this.checking.set(worker, true);
        continue;
      }
      if (worker.quietMark() === undefined) continue;
      this.checking.set(worker, false);
      void this.confirm(worker).catch((error: unknown) => this.host.failed(worker, errorMessage(error))).finally(() => this.checking.delete(worker));
    }
  }

  /**
   * 상태 보고를 화면이 따라올 시간(반영 대기) 뒤에도 그대로 조용하고 뒤에서 도는 명령도 없을 때만 — 줄 선 말로 곧바로 다음 턴에 들어가는 앱을 닫지 않게.
   * 마지막 판정과 닫기는 한 동기 구간이다. 명령이 돌면 물러나고 다음 변화에서 다시 본다(명령이 끝나면 앱이 화면을 다시 그린다) — 보는 사이 온 변화는 놓치지 않는다.
   */
  private async confirm(worker: TermSession): Promise<void> {
    for (;;) {
      const mark = worker.quietMark();
      if (mark === undefined || !this.host.finished(worker).includes(worker)) return;
      this.checking.set(worker, false);
      await new Promise<void>((resolve) => setTimeout(resolve, INPUT_REFLECT_WAIT_MS));
      const done = await worker.commandsDone();
      if (worker.quietMark() !== mark || !this.host.finished(worker).includes(worker)) continue;
      if (done) return this.host.close(worker);
      if (!this.checking.get(worker)) return;
    }
  }
}

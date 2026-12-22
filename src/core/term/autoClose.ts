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
  private readonly checking = new WeakSet<TermSession>();

  constructor(private readonly host: CloseHost) {}

  look(session: TermSession): void {
    for (const worker of this.host.finished(session)) {
      if (this.checking.has(worker) || worker.quietMark() === undefined) continue;
      this.checking.add(worker);
      void this.confirm(worker).catch((error: unknown) => this.host.failed(worker, errorMessage(error))).finally(() => this.checking.delete(worker));
    }
  }

  /** 상태 보고를 화면이 따라올 시간(반영 대기) 뒤에도 그대로 조용할 때만 — 줄 선 말로 곧바로 다음 턴에 들어가는 앱을 닫지 않게. 마지막 판정과 닫기는 한 동기 구간이다. */
  private async confirm(worker: TermSession): Promise<void> {
    for (;;) {
      const mark = worker.quietMark();
      if (mark === undefined || !this.host.finished(worker).includes(worker)) return;
      await new Promise<void>((resolve) => setTimeout(resolve, INPUT_REFLECT_WAIT_MS));
      if (worker.quietMark() !== mark || !this.host.finished(worker).includes(worker)) continue;
      this.host.close(worker);
      return;
    }
  }
}

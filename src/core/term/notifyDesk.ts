import { randomUUID } from "node:crypto";
import { TermError } from "./errors";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "./limits";
import { sameOwner, type SessionOwner } from "./protocol";
import type { TermSession } from "./session";
import type { NotifyChange, NotifyFilter, NotifyState, NotifyView } from "./webNotify";

/**
 * 웹 알림 구독의 원본(term 우편함 06) — 세션마다 많아야 하나, holder 메모리에만(세션이 끝나면 함께 사라진다). 어느 서버·사용자·에이전트의 알림인지는
 * ★켤 때의 PC 연결 소유자로 고정한다 — 연결이 다른 소유자로 바뀐 동안에는 그 다리에 보이지도, 적히지도 않는다.
 */
interface Subscription {
  id: string;
  owner: SessionOwner;
  filter: NotifyFilter;
  state: NotifyState;
  cursor?: string;
  problem?: string;
  /** 시작 위치나 못 듣는 까닭이 처음 정해졌다. */
  settled: Promise<void>;
  settle(): void;
}

export interface NotifyHost {
  /** 지금 살아 있는 PC 연결의 소유자. */
  linkOwner(): SessionOwner | undefined;
  /** 구독이 바뀌었다 — 목록 구독자(다리)에게. */
  changed(): void;
}

export class NotifyDesk {
  private readonly subscriptions = new WeakMap<TermSession, Subscription>();

  constructor(private readonly host: NotifyHost) {}

  /**
   * 켜기·바꾸기(filter) 또는 끄기. 같은 조건으로 이미 듣고 있으면 그대로 둔다. 앞 구독의 안 읽은 알림 우편은 버린다(원본은 웹 알림함에 있다) — 그 수를 준다.
   * 켜면 시작 위치가 정해질 때까지 잠깐 기다린다 — 못 정하면 starting 그대로 답한다(다리가 이어서 정한다).
   */
  async set(session: TermSession, filter: NotifyFilter | undefined): Promise<{ notify?: NotifyView; dropped: number }> {
    const now = this.subscriptions.get(session);
    if (!filter) {
      this.subscriptions.delete(session);
      const dropped = now ? session.mailbox.dropNotifications() : 0;
      this.host.changed();
      return { dropped };
    }
    const owner = this.host.linkOwner();
    if (!owner) throw new TermError("TERM_NOTIFY_NOT_CONNECTED", "This PC is not connected to AiNecto now, so nothing can be delivered; nothing was changed. Run `ainecto` first.");
    if (session.owner && !sameOwner(session.owner, owner)) {
      throw new TermError("TERM_NOTIFY_NOT_CONNECTED", "This session belongs to another account or agent than the one this PC is connected as; nothing was changed.");
    }
    if (!session.mailbox.accepting) throw new TermError("TERM_MAIL_NOT_ACCEPTED", `${session.name} does not receive mail; nothing was changed.`);
    if (now && now.state !== "stopped" && sameOwner(now.owner, owner) && JSON.stringify(now.filter) === JSON.stringify(filter)) {
      return { notify: this.shown(session, now), dropped: 0 };
    }
    let settle = (): void => undefined;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    const next: Subscription = { id: randomUUID(), owner, filter, state: "starting", settled, settle };
    this.subscriptions.set(session, next);
    const dropped = now ? session.mailbox.dropNotifications() : 0;
    this.host.changed();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([settled, new Promise<void>((resolve) => { timer = setTimeout(resolve, DAEMON_RESPONSE_TIMEOUT_MS / 2); })]);
    clearTimeout(timer);
    return { notify: this.shown(session, next), dropped };
  }

  /**
   * 다리가 적는다 — 그 구독의 소유자 다리만. page 는 앞 위치가 같을 때만, 우편과 새 위치를 한 동기 구간에서(자리가 모자라면 둘 다 그대로).
   * 답 = 지금의 구독(적지 않았으면 그대로 — 다리가 위치를 견준다) · 그 구독이 없으면 undefined.
   */
  put(session: TermSession, viewer: SessionOwner | undefined, id: string, change: NotifyChange): NotifyView | undefined {
    const now = this.subscriptions.get(session);
    if (!now || now.id !== id || !viewer || !sameOwner(now.owner, viewer)) return undefined;
    if (change.kind === "problem") {
      now.problem = change.code;
      if (change.stop) now.state = "stopped";
    } else if (change.expected === (now.cursor ?? null) && change.items.length <= session.mailbox.room()) {
      now.cursor = change.cursor;
      now.state = "on";
      delete now.problem;
      session.mailbox.arrive(change.items);
    }
    now.settle();
    return { ...this.shown(session, now), ...(now.cursor !== undefined ? { cursor: now.cursor } : {}) };
  }

  /** 목록 줄의 notify 칸 — 로컬 명령("all")과 같은 소유자의 다리에만. 위치는 다리에만. */
  listing(session: TermSession, viewer: SessionOwner | "all" | undefined): { notify?: NotifyView } {
    const now = this.subscriptions.get(session);
    if (!now || viewer === undefined || (viewer !== "all" && !sameOwner(now.owner, viewer))) return {};
    return { notify: { ...this.shown(session, now), ...(viewer !== "all" && now.cursor !== undefined ? { cursor: now.cursor } : {}) } };
  }

  has(session: TermSession): boolean {
    return this.subscriptions.has(session);
  }

  /** 지금 이 세션을 알림 우편으로 깨워도 되나 — 구독한 소유자로 PC 가 연결돼 있을 때만. */
  hears(session: TermSession): boolean {
    const now = this.subscriptions.get(session);
    const owner = this.host.linkOwner();
    return now !== undefined && owner !== undefined && sameOwner(now.owner, owner);
  }

  private shown(session: TermSession, { id, filter, state, problem }: Subscription): NotifyView {
    return { id, filter, state, room: session.mailbox.room(), ...(problem !== undefined ? { problem } : {}) };
  }
}

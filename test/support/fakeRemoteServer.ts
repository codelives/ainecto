import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** 웹 알림 대역이 가리키는 카드 — UUID 에 줄표가 없다(진짜 서버의 카드·문서 모양). */
export const WEB_CARD = "75b91163c83f48718d4bf8f7df971ae3";
export const WEB_CARD_URL = `https://ainecto.test/app/docs/6eb1ea5b61a04cdd92ef12b6cb3a8c5f?card=${WEB_CARD}`;

/** PC 가 올린 봉인 화면(§14-4) — 서버는 c 를 모른다. */
export interface WireFrame { linkId: string; channelId: string; session: string; cols: number; rows: number; n: number; c: string }

/**
 * api PC 계약(설계 terminal-e2e §14 · A1~A7 — open·sessions·poll·frame·answer·close·welcome·channel/close)의 대역 — 프로세스 안 실제 HTTP.
 * poll 은 붙잡았다가 항목·상태가 바뀌면 깬다. open 마다 새 linkId·토큰 · 다른(또는 재시작으로 잊은) linkId·토큰이면 404 REMOTE_NOT_FOUND.
 * ★서버처럼 암호문을 해석하지 않는다 — 웹 쪽(시험 브라우저, support/fakeWeb)이 항목을 밀어 넣고 결과를 읽는다.
 */
export class FakeRemoteServer {
  server!: Server;
  endpoint = "";
  readonly calls: Array<{ op: string; token?: string; body: Record<string, unknown>; raw: string }> = [];
  readonly frames: WireFrame[] = [];
  readonly answers: Array<Record<string, unknown>> = [];
  /** channelId → PC 가 보낸 welcome 본문({welcome} 또는 {refuse}). */
  readonly welcomes = new Map<string, Record<string, unknown>>();
  /** PC 가 닫은 채널(channel/close). */
  readonly closedByPc: Array<{ channelId: string; reason: string }> = [];
  linkId = "";
  linkToken = "";
  remote = "on";
  /** PC 가 마지막으로 올린 목록(open·sessions). */
  listed: Array<Record<string, unknown>> = [];
  private known = false;
  /** 채널마다 보는 세션 — watch 항목은 늘 전체 목록(A1). */
  private readonly watching = new Map<string, string[]>();
  private items: Array<Record<string, unknown>> = [];
  private closedReason: string | undefined;
  private readonly replies: string[] = [];
  pollError: { status: number; code: string } | undefined;
  /** 있으면 sessions 를 이 오류로 거절한다(일시 장애 흉내 — 끝 기록은 책에 남아야 한다). */
  sessionsError: { status: number; code: string } | undefined;
  /** 이 수만큼 sessions 를 답 없이 붙잡는다(목록 올리기가 막힌 동안 다리의 마지막 목록이 낡은 채로 남게). */
  hangSessions = 0;
  /** 화면 밖 본문 상한(api C4) — open 답 limits.bodyMaxBytes 로 알리고, 넘으면 413 BODY_TOO_LARGE {maxBytes}. */
  bodyMaxBytes = 64 * 1024;
  /** 다음 open 을 이 오류로 거절한다(옛 서버 흉내 — 400 INVALID). */
  openError: { status: number; code: string } | undefined;
  /**
   * 옛 서버 흉내 — open 에 이 칸 중 하나라도 있으면 400 INVALID(없으면 받는다).
   * 직전 api(devices 는 알고 images 는 모름) = ["images"] · 그 전 api = ["devices", "images"].
   */
  refuseFields: string[] = [];
  /** open 답의 features(서버가 아는 기능 — term 우편함 03 submitV1). undefined 면 칸 없음(옛 서버). */
  features: string[] | undefined;
  /** open 답의 principal(term 우편함 05a — 이 링크의 인증 주체). undefined 면 칸 없음(옛 서버). */
  principal: Record<string, unknown> | undefined;
  /** PC 가 마지막으로 올린 sessions 본문의 submitV1 칸(사용 의사). */
  submitV1: unknown;
  /** PC 가 마지막으로 올린 sessions 본문의 mailV1 칸(term 우편함 05c 사용 의사). */
  mailV1: unknown;
  /** PC 가 마지막으로 올린 sessions 본문의 holderOutdated 칸(옛 holder 세대 안내). */
  holderOutdated: unknown;
  /** 참이면 mailV1 을 실은 sessions 를 400 INVALID 로 거절한다(옛 모양만 받는 서버 · 설계 «7.1 5»). */
  refuseMail = false;
  /** PC 가 마지막으로 올린 sessions 본문의 termRulesV1 칸(웹 총괄 생성 사용 의사 · 총괄 웹·resume «5.2»). */
  termRulesV1: unknown;
  /** 참이면 termRulesV1 을 실은 sessions 를 400 INVALID 로 거절한다(«5.2» 5). */
  refuseRules = false;
  /** PC 가 마지막으로 올린 sessions 본문의 agentLaunchV1 칸(기본 Agent 광고 · KAN-2042). */
  agentLaunchV1: unknown;
  /** 있으면 agentLaunchV1 을 실은 sessions 를 400 INVALID 로 거절한다 — 값은 오류 본문의 violations(틀린 칸을 알려 주지 않는 서버면 빈 목록). */
  refuseAgents: Array<{ path: string; message: string }> | undefined;
  /** 있으면 parentInstance 를 실은 줄이 있는 sessions 를 이 오류로 거절한다(작업자의 총괄 표시). */
  refuseParents: { status: number; code: string } | undefined;
  /** npm 꼬리표(계약 1절) — 있으면 OPEN poll 응답에 cli 칸으로. */
  cli: Record<string, string> | undefined;
  hangPolls = 0;
  /** 웹 알림함(term 우편함 06) — /mail 이 커서(= 읽은 seq 의 글자) 다음부터 준다. 넣는 곳은 {@link notifyWeb}. */
  readonly inbox: Array<Record<string, unknown> & { seq: string }> = [];
  /** 있으면 /mail 을 이 오류로 거절한다 — when 이 있으면 그 요청만. 진짜 서버는 못 보는 곳을 적은 요청만 거절한다: 모두 거절하면 되살아난 앞 구독까지 멈춘다. */
  mailError: { status: number; code: string; when?: (body: Record<string, unknown>) => boolean } | undefined;
  /** 시작 답에 싣는 이름(uuid → 이름). */
  names: Record<string, string> = {};
  private listens = false;
  private inboxChanged = false;
  /** poll 답을 만든 뒤 이만큼 늦게 보낸다(전송 지연 흉내 — 답 기한은 만든 때의 값 그대로). */
  pollReplyDelayMs = 0;
  private held: Array<{ wake: () => void; res: ServerResponse }> = [];
  private hanging: ServerResponse[] = [];

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => this.handle(req, res, body));
    });
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", () => done()));
    this.endpoint = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`;
  }

  async stop(): Promise<void> {
    for (const res of this.hanging) res.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((done) => this.server.close(() => done()));
  }

  /** poll 항목을 넣는다(hello·cmd·channel-closed) — 받은 순서 그대로 넘긴다. */
  push(item: Record<string, unknown>): void {
    this.items.push(item);
    this.wake();
  }

  /** 새 웹 알림이 커밋됐다 — 듣는 PC 의 poll 을 한 비트로 깨운다. 제목은 PC 로 가면 안 되는 글(표지). */
  notifyWeb(kind = "CARD_COMMENTED", id: string = randomUUID()): string {
    this.inbox.push({ id, seq: String(this.inbox.length + 1), kind, count: 1, title: "WEBMARK-제목",
      target: { type: "KANBAN_CARD", uuid: WEB_CARD, commentId: 7, title: "WEBMARK-제목" }, url: WEB_CARD_URL });
    this.inboxChanged = this.listens;
    if (this.listens) this.wake();
    return id;
  }

  /** 한 채널이 보는 세션을 바꾼다 — 전체 목록을 watch 항목 하나로. */
  watch(channelId: string, ...sessions: string[]): void {
    this.watching.set(channelId, sessions);
    this.push({ type: "watch", channels: [...this.watching].flatMap(([id, names]) => names.map((session) => ({ channelId: id, session }))) });
  }

  /** 웹이 채널을 닫았다(A2). */
  webClose(channelId: string): void {
    this.watching.delete(channelId);
    this.push({ type: "channel-closed", channelId });
  }

  webOff(): void { this.remote = "off-by-web"; this.wake(); }
  replace(): void { this.closedReason = "REPLACED"; this.wake(); }
  /** api 재시작 — 링크를 잊고 붙잡힌 poll 의 연결은 끊긴다. */
  restart(): void {
    this.known = false;
    this.watching.clear();
    const held = this.held;
    this.held = [];
    for (const { res } of held) res.destroy();
  }
  ops(): string[] { return this.calls.map((call) => call.op); }
  listedNames(): string[] { return this.listed.map((s) => String(s.name)); }
  answerFor(requestId: string): Record<string, unknown> | undefined { return this.answers.find((a) => a.requestId === requestId); }
  closedReasonOf(channelId: string): string | undefined { return this.closedByPc.find((c) => c.channelId === channelId)?.reason; }
  /** PC 와 주고받은 모든 HTTP 본문(요청·응답) — 표지 문자열 검사용. */
  wireText(): string { return [...this.calls.map((call) => call.raw), ...this.replies].join("\n"); }

  private wake(): void {
    const held = this.held;
    this.held = [];
    for (const { wake } of held) wake();
  }

  private handle(req: IncomingMessage, res: ServerResponse, raw: string): void {
    const op = (req.url ?? "").replace("/mcp/term/pc/", "");
    const body = JSON.parse(raw) as Record<string, unknown>;
    const token = req.headers["x-remote-token"];
    this.calls.push({ op, token: typeof token === "string" ? token : undefined, body, raw });
    const reply = (status: number, out: unknown) => {
      const text = JSON.stringify(out);
      this.replies.push(text);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(text);
    };
    if (op !== "frame" && Buffer.byteLength(raw, "utf8") > this.bodyMaxBytes) {
      reply(413, { code: "BODY_TOO_LARGE", message: "too large", maxBytes: this.bodyMaxBytes });
      return;
    }
    if (op !== "open" && (!this.known || body.linkId !== this.linkId || token !== this.linkToken)) {
      reply(404, { code: "REMOTE_NOT_FOUND", message: "No such open remote terminal." });
      return;
    }
    switch (op) {
      case "open":
        if (this.openError) {
          reply(this.openError.status, { code: this.openError.code, message: "refused" });
          return;
        }
        if (this.refuseFields.some((field) => body[field] !== undefined)) {
          reply(400, { code: "INVALID", message: "Invalid request body." });
          return;
        }
        this.linkId = randomUUID();
        this.linkToken = `tok-${randomUUID()}`;
        this.known = true;
        this.closedReason = undefined;
        this.items = [];
        this.listens = false;
        this.inboxChanged = false;
        // api 와 같다 — 끈 채 offByWeb 을 실으면 off-by-web 으로 시작(W07).
        this.remote = body.remoteEnabled === true ? "on" : body.offByWeb === true ? "off-by-web" : "off-by-pc";
        this.listed = body.sessions as Array<Record<string, unknown>>;
        this.submitV1 = undefined;
        this.mailV1 = undefined;
        this.holderOutdated = undefined;
        this.termRulesV1 = undefined;
        this.agentLaunchV1 = undefined;
        reply(201, { linkId: this.linkId, linkToken: this.linkToken,
          limits: { pollHoldSeconds: 1, frameMaxBytes: 1024 * 1024, bodyMaxBytes: this.bodyMaxBytes },
          ...(this.features ? { features: this.features } : {}), ...(this.principal ? { principal: this.principal } : {}) });
        return;
      case "sessions":
        if (this.hangSessions > 0) {
          this.hangSessions -= 1;
          this.hanging.push(res);
          return;
        }
        if (this.sessionsError) {
          reply(this.sessionsError.status, { code: this.sessionsError.code, message: "unavailable" });
          return;
        }
        if ((this.refuseMail && body.mailV1 !== undefined) || (this.refuseRules && body.termRulesV1 !== undefined)) {
          reply(400, { code: "INVALID", message: "Invalid request body." });
          return;
        }
        if (this.refuseAgents && body.agentLaunchV1 !== undefined) {
          reply(400, { code: "INVALID", message: "Invalid request body.", ...(this.refuseAgents.length > 0 ? { violations: this.refuseAgents } : {}) });
          return;
        }
        if (this.refuseParents && (body.sessions as Array<Record<string, unknown>>).some((row) => row.parentInstance !== undefined)) {
          reply(this.refuseParents.status, { code: this.refuseParents.code, message: "refused" });
          return;
        }
        this.listed = body.sessions as Array<Record<string, unknown>>;
        this.submitV1 = body.submitV1;
        this.mailV1 = body.mailV1;
        this.holderOutdated = body.holderOutdated;
        this.termRulesV1 = body.termRulesV1;
        this.agentLaunchV1 = body.agentLaunchV1;
        reply(200, {});
        return;
      case "poll": {
        if (this.hangPolls > 0) {
          this.hangPolls -= 1;
          this.hanging.push(res);
          return;
        }
        const answer = () => {
          if (this.pollError) reply(this.pollError.status, { code: this.pollError.code, message: "refused" });
          else if (this.closedReason) reply(200, { state: "CLOSED", reason: this.closedReason });
          else {
            const payload = { state: "OPEN", remote: this.remote, commands: this.items.splice(0), ...(this.cli ? { cli: this.cli } : {}),
              ...(this.inboxChanged ? { mailChanged: true } : {}) };
            this.inboxChanged = false;
            if (this.pollReplyDelayMs > 0) setTimeout(() => reply(200, payload), this.pollReplyDelayMs);
            else reply(200, payload);
          }
        };
        if (this.pollError || this.closedReason || this.items.length > 0 || this.inboxChanged) {
          answer();
          return;
        }
        const timer = setTimeout(() => {
          this.held = this.held.filter((h) => h.wake !== wakeUp);
          answer();
        }, 1_000);
        const wakeUp = () => {
          clearTimeout(timer);
          answer();
        };
        this.held.push({ wake: wakeUp, res });
        // 끊긴 poll(재시작·PC 의 중단)은 자리를 비운다 — 진짜 서버(HeldResponses 의 release)와 같다. 타이머가 남으면 다음 링크의 항목을 삼킨다.
        res.on("close", () => {
          clearTimeout(timer);
          this.held = this.held.filter((h) => h.wake !== wakeUp);
        });
        return;
      }
      case "mail": {
        if (this.mailError && (this.mailError.when?.(body) ?? true)) {
          reply(this.mailError.status, { code: this.mailError.code, message: "refused" });
          return;
        }
        this.listens = true;
        if (body.kind === "snapshot") {
          reply(200, { nextCursor: String(this.inbox.length), names: this.names });
          return;
        }
        const kinds = body.kinds as string[] | undefined;
        const after = this.inbox.slice(Number(body.cursor)).filter((item) => !kinds || kinds.includes(String(item.kind)));
        const items = after.slice(0, Number(body.limit));
        const hasMore = after.length > items.length;
        reply(200, { items, nextCursor: hasMore ? items.at(-1)!.seq : String(this.inbox.length), hasMore });
        return;
      }
      case "frame":
        this.frames.push({ linkId: String(body.linkId), channelId: String(body.channelId), session: String(body.session), cols: Number(body.cols),
          rows: Number(body.rows), n: Number(body.n), c: String(body.c) });
        reply(200, { version: this.frames.length });
        return;
      case "answer":
        this.answers.push(body);
        reply(200, {});
        return;
      case "welcome":
        this.welcomes.set(String(body.channelId), body);
        reply(200, {});
        return;
      case "channel/close":
        this.closedByPc.push({ channelId: String(body.channelId), reason: String(body.reason) });
        this.watching.delete(String(body.channelId));
        reply(200, {});
        return;
      case "close":
        reply(200, {});
        return;
      default:
        reply(404, { code: "NOPE" });
    }
  }
}

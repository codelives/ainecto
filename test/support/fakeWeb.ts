import { randomUUID } from "node:crypto";
import { loadPcKeys, updatePcKeys, withBrowser } from "../../src/core/pc/pcKeys";
import { generateSigningJwk, MAX_MESSAGES_PER_KEY, publicJwkOf } from "../../src/core/term/e2e";
import { TestBrowser, type BrowserChannel, type CmdMeta, type SealedCmd } from "./e2eBrowser";
import type { FakeRemoteServer } from "./fakeRemoteServer";

/** 웹이 연 화면 한 장(복호한 것). */
export interface OpenedFrame {
  session: string;
  n: number;
  cols: number;
  rows: number;
  text: string;
  modes?: Record<string, boolean>;
  /** 글자 속성(새 CLI) — 봉인 본문 그대로. */
  styles?: Record<string, unknown>[];
  runs?: number[][];
  cursor?: { row: number; col: number };
  /** 본 화면·화면 첫 행(0.16.9 계산) — 웹 클릭 이름이 싣는다. */
  view?: string;
  top?: number;
  /** 화면 확인 칸 — 0.21.6 다리는 우편 칸이 있을 때만 늘 0·false 로 싣는다(웹 호환). */
  check?: { no: number; needed: boolean };
  /** 우편 칸(term 우편함 05c — mailV1 링크의 묶인 세션) — 봉인 본문 그대로. */
  mail?: Record<string, unknown>;
  /** 총괄·작업자의 우편 진행 칸(총괄 자동 수신) — 봉인 본문 그대로. */
  mailFlow?: Record<string, unknown>;
  mailPair?: { tool: string; peers: Array<Record<string, unknown>> };
  instance: string;
  executedThrough: number;
}

/**
 * 웹 쪽 대역 = 시험 브라우저(진짜 암호) + 가짜 서버. front 가 할 일을 그대로 한다 — hello → welcome 검증 → confirm → 봉인 명령 → 화면·답 열기.
 * pc-keys.json 에 이 브라우저를 핀해 두는 것(PC 앞 짝짓기의 결과)도 여기서 한다.
 */
export class FakeWeb {
  private constructor(
    readonly fake: FakeRemoteServer,
    readonly browser: TestBrowser,
    private readonly ids: { userId: string; pcId: string; keysPath: string; accountKey: string },
  ) {}

  static async create(fake: FakeRemoteServer, ids: { userId: string; pcId: string; keysPath: string; accountKey: string },
    options: { pin?: boolean; name?: string } = {}): Promise<FakeWeb> {
    const browser = await TestBrowser.create(options.name);
    const web = new FakeWeb(fake, browser, ids);
    if (options.pin !== false) await web.pin();
    return web;
  }

  /** PC 앞 짝짓기의 결과 — 이 계정의 PC 키(없으면 새로)와 이 브라우저 핀. */
  async pin(): Promise<void> {
    const pcKey = (await loadPcKeys(this.ids.keysPath)).accounts[this.ids.accountKey]?.pcKey ?? await generateSigningJwk();
    await updatePcKeys(this.ids.keysPath, (keys) => withBrowser(keys, this.ids.accountKey, pcKey, this.browser.paired()));
  }

  /** hello 를 넣고 welcome 을 기다린다 — 거절이면 {refused}. confirm 은 하지 않는다. */
  async hello(tab: string = randomUUID()): Promise<WebChannel | { refused: string; channelId: string } | { closed: string; channelId: string }> {
    const channelId = randomUUID();
    const started = await this.browser.hello({ userId: this.ids.userId, pcId: this.ids.pcId, tab });
    this.fake.push({ type: "hello", channelId, hello: started.hello });
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const answer = this.fake.welcomes.get(channelId);
      if (answer) {
        if (typeof answer.refuse === "string") return { refused: answer.refuse, channelId };
        const pcKey = (await loadPcKeys(this.ids.keysPath)).accounts[this.ids.accountKey]?.pcKey;
        if (!pcKey) throw new Error("no PC key");
        return new WebChannel(this.fake, channelId, await started.finish(answer.welcome as never, publicJwkOf(pcKey)));
      }
      const closed = this.fake.closedReasonOf(channelId);
      if (closed) return { closed, channelId };
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error("no welcome");
  }

  /** hello → welcome → confirm 까지. */
  async connect(tab: string = randomUUID()): Promise<WebChannel> {
    const channel = await this.hello(tab);
    if (!(channel instanceof WebChannel)) throw new Error(`hello was not welcomed: ${JSON.stringify(channel)}`);
    await channel.confirm();
    return channel;
  }
}

export class WebChannel {
  private readonly opened = new Map<number, OpenedFrame>();
  /** 이미지 번호 하한(웹 ChannelCipher 와 같다) — 처음 2^32(아직 안 씀) · 이미지마다 하나씩 내려간다. */
  private imageLowest = MAX_MESSAGES_PER_KEY;

  constructor(
    readonly fake: FakeRemoteServer,
    readonly id: string,
    readonly channel: BrowserChannel,
  ) {}

  /** 봉인한 명령을 넣는다 — CRUD 는 서버 상관 id(requestId)를 붙여 돌려준다. */
  push(sealed: SealedCmd, requestId?: string): void {
    this.fake.push({ type: "cmd", channelId: this.id, ...sealed, ...(requestId ? { requestId } : {}) });
  }

  async send(kind: string, body: unknown, meta: CmdMeta = {}, requestId?: string): Promise<SealedCmd> {
    const sealed = await this.channel.seal(kind, body, meta);
    this.push(sealed, requestId);
    return sealed;
  }

  async confirm(): Promise<void> {
    await this.send("confirm", {});
  }

  watch(...sessions: string[]): void {
    this.fake.watch(this.id, ...sessions);
  }

  async input(session: string, instance: string, text: string): Promise<SealedCmd> {
    return await this.send("input", { session, instance, d: Buffer.from(text, "utf8").toString("base64") }, { session });
  }

  async key(session: string, instance: string, key: string): Promise<SealedCmd> {
    return await this.send("key", { session, instance, key }, { session });
  }

  async resize(session: string, instance: string, cols: number, rows: number): Promise<SealedCmd> {
    return await this.send("resize", { session, instance, cols, rows }, { session });
  }

  /** 만들기 — {opId, requestId, meta}. */
  async create(body: { name: string; projectUuid?: string; cwd?: string; command?: string; argv?: string[] }): Promise<Crud> {
    const opId = randomUUID();
    const requestId = randomUUID();
    const meta = { session: body.name, opId, ...(body.projectUuid ? { projectUuid: body.projectUuid } : {}) };
    await this.send("create", { opId, ...body }, meta, requestId);
    return { opId, requestId, meta };
  }

  /** 웹 표준 선택을 총괄로(총괄 웹·resume «3.1») — 선 위는 create 와 같고 봉인 본문은 {opId,name,tool,mode,model?,effort?,projectUuid?}. */
  async createMain(body: { name: string; tool: string; mode: string; model?: string; effort?: string; projectUuid?: string } & Record<string, unknown>,
    options: { answerMs?: number } = { answerMs: 30_000 }): Promise<Crud> {
    const opId = randomUUID();
    const requestId = randomUUID();
    const meta = { session: body.name, opId, ...(body.projectUuid ? { projectUuid: body.projectUuid } : {}) };
    const sealed = await this.channel.seal("create-main", { opId, ...body }, meta);
    this.fake.push({ type: "cmd", channelId: this.id, ...sealed, requestId, ...(options.answerMs !== undefined ? { answerMs: options.answerMs } : {}) });
    return { opId, requestId, meta };
  }

  /** 기본 Agent 후보 조회(KAN-2042 «4.2») — 선 위에 session 없음 · 봉인 본문 {opId, createId, projectUuid?, agent, mode}. */
  async agentOptions(body: { createId: string; agent: string; mode?: string; projectUuid?: string } & Record<string, unknown>,
    options: { answerMs?: number } = { answerMs: 30_000 }): Promise<Crud> {
    const opId = randomUUID();
    return await this.agentLaunch("agentOptions", { mode: "mine", ...body, opId }, { opId, ...(body.projectUuid ? { projectUuid: body.projectUuid } : {}) }, options);
  }

  /** 기본 Agent 만들기 — 선 위는 create 와 같다. opId = 조회 때의 createId. */
  async agentCreate(body: { opId?: string; name: string; agent: string; mode?: string; projectUuid?: string } & Record<string, unknown>,
    options: { answerMs?: number } = { answerMs: 30_000 }): Promise<Crud> {
    const opId = body.opId ?? randomUUID();
    return await this.agentLaunch("agentCreate", { mode: "mine", ...body, opId },
      { session: body.name, opId, ...(body.projectUuid ? { projectUuid: body.projectUuid } : {}) }, options);
  }

  private async agentLaunch(kind: string, body: unknown, meta: CmdMeta & { opId: string }, options: { answerMs?: number }): Promise<Crud> {
    const requestId = randomUUID();
    const sealed = await this.channel.seal(kind, body, meta);
    this.fake.push({ type: "cmd", channelId: this.id, ...sealed, requestId, ...(options.answerMs !== undefined ? { answerMs: options.answerMs } : {}) });
    return { opId: meta.opId, requestId, meta };
  }

  async kill(session: string, instance: string): Promise<Crud> {
    const opId = randomUUID();
    const requestId = randomUUID();
    await this.send("kill", { opId, session, instance }, { session, opId }, requestId);
    return { opId, requestId, meta: { session, opId } };
  }

  async label(session: string, instance: string, label: string): Promise<Crud> {
    const opId = randomUUID();
    const requestId = randomUUID();
    await this.send("label", { opId, session, instance, label }, { session, opId }, requestId);
    return { opId, requestId, meta: { session, opId } };
  }

  /** 사용자 제출(term 우편함 03) — kill 과 같은 선 위 칸 · 봉인 본문 {opId, session, instance, parts}. */
  async submit(session: string, instance: string, parts: unknown, options: { check?: number; answerMs?: number } = {}): Promise<Crud> {
    const opId = randomUUID();
    const requestId = randomUUID();
    const sealed = await this.channel.seal("submit", { opId, session, instance, parts, ...(options.check !== undefined ? { check: options.check } : {}) },
      { session, opId });
    this.fake.push({ type: "cmd", channelId: this.id, ...sealed, requestId, ...(options.answerMs !== undefined ? { answerMs: options.answerMs } : {}) });
    return { opId, requestId, meta: { session, opId } };
  }

  /**
   * 웹 우편 조작(term 우편함 05c 계약 C·D) — 화면 우편 칸의 opId 가 선 위 opId · 봉인 본문 {opId, session, instance, revision, check, action[, droppableCount]}.
   * fields 로 칸을 덮어 모양이 틀린 본문도 만든다.
   */
  async mail(session: string, instance: string, opId: string, body: { action: "insert" | "drop"; revision: number; check: number; droppableCount?: number },
    options: { answerMs?: number } = {}): Promise<Crud> {
    const requestId = randomUUID();
    const sealed = await this.channel.seal("mail", { opId, session, instance, ...body }, { session, opId });
    this.fake.push({ type: "cmd", channelId: this.id, ...sealed, requestId, ...(options.answerMs !== undefined ? { answerMs: options.answerMs } : {}) });
    return { opId, requestId, meta: { session, opId } };
  }

  /** 두 세션 잇기·끊기(세션 연결 설계 «10») — 선 위는 우편 조작과 같고 봉인 본문은 {opId, session, instance, action, peer}. */
  async pair(session: string, instance: string, action: "pair" | "unpair", peer: string): Promise<Crud> {
    const opId = randomUUID();
    const requestId = randomUUID();
    await this.send("mail", { opId, session, instance, action, peer }, { session, opId }, requestId);
    return { opId, requestId, meta: { session, opId } };
  }

  /** 이미지 붙여넣기(계약 §1) — kill 과 같은 선 위 칸 · 봉인 본문 {opId, session, instance, mime, d}. */
  async image(session: string, instance: string, mime: string, bytes: Uint8Array): Promise<ImageCrud> {
    return await this.imageFields(session, instance, { mime, d: Buffer.from(bytes).toString("base64") });
  }

  /** 봉인 본문의 이미지 칸(mime·d)을 그대로 — 모양이 틀린 본문 시험용. sealed 는 다시 넣기(재생) 시험용. */
  async imageFields(session: string, instance: string, fields: Record<string, unknown>): Promise<ImageCrud> {
    const opId = randomUUID();
    const requestId = randomUUID();
    const sealed = await this.sealImage({ opId, session, instance, ...fields }, { session, opId });
    this.push(sealed, requestId);
    return { opId, requestId, meta: { session, opId }, sealed };
  }

  /** 이미지 봉인(계약 B-1) — 입력 줄 밖 번호: 2^32−1 부터 하나씩 내려간다(같은 번호 두 번 없음). n 을 주면 그 번호로. */
  async sealImage(body: unknown, meta: CmdMeta, n?: number): Promise<SealedCmd> {
    return await this.channel.seal("image", body, meta, { n: n ?? --this.imageLowest });
  }

  /** 기기 관리(approve-new-device §3-4) — 세션 없음 · 봉인 안 action. */
  async device(body: Record<string, unknown>): Promise<Crud> {
    const opId = randomUUID();
    const requestId = randomUUID();
    await this.send("device", { opId, ...body }, { opId }, requestId);
    return { opId, requestId, meta: { opId } };
  }

  /** 이 채널에 온 화면 전부(복호) — 순서대로. */
  async frames(): Promise<OpenedFrame[]> {
    const mine = this.fake.frames.filter((frame) => frame.channelId === this.id);
    for (const frame of mine) {
      if (this.opened.has(frame.n)) continue;
      const body = await this.channel.open("frame", frame.n, frame.c, { session: frame.session });
      this.opened.set(frame.n, {
        session: frame.session, n: frame.n, cols: frame.cols, rows: frame.rows,
        text: Buffer.from(String(body.d), "base64").toString("utf8"),
        ...(body.modes ? { modes: body.modes as Record<string, boolean> } : {}),
        ...(body.styles ? { styles: body.styles as Record<string, unknown>[] } : {}),
        ...(body.runs ? { runs: body.runs as number[][] } : {}),
        ...(body.cursor ? { cursor: body.cursor as { row: number; col: number } } : {}),
        ...(typeof body.view === "string" ? { view: body.view } : {}),
        ...(typeof body.top === "number" ? { top: body.top } : {}),
        ...(body.check ? { check: body.check as { no: number; needed: boolean } } : {}),
        ...(body.mail ? { mail: body.mail as Record<string, unknown> } : {}),
        ...(body.mailFlow ? { mailFlow: body.mailFlow as Record<string, unknown> } : {}),
        ...(body.mailPair ? { mailPair: body.mailPair as NonNullable<OpenedFrame["mailPair"]> } : {}),
        instance: String(body.instance),
        executedThrough: Number(body.executedThrough),
      });
    }
    return [...this.opened.values()].sort((a, b) => a.n - b.n);
  }

  async latest(session: string): Promise<OpenedFrame | undefined> {
    return (await this.frames()).filter((frame) => frame.session === session).at(-1);
  }

  /** CRUD 답 — 바깥(서버가 보는 것)과 봉인 본문(복호). 아직 없으면 undefined. */
  async answer(crud: Crud): Promise<{ outer: Record<string, unknown>; sealed: Record<string, unknown> } | undefined> {
    const outer = this.fake.answerFor(crud.requestId);
    if (!outer) return undefined;
    return { outer, sealed: await this.channel.open("answer", Number(outer.n), String(outer.c), crud.meta) };
  }

  closedReason(): string | undefined {
    return this.fake.closedReasonOf(this.id);
  }
}

export interface Crud {
  opId: string;
  requestId: string;
  meta: CmdMeta;
}

export interface ImageCrud extends Crud {
  sealed: SealedCmd;
}

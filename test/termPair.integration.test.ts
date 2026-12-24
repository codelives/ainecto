import { existsSync } from "node:fs";
import { agentFile, call, firstArgs, inside, LONG, mode, noticed, ok, pastes, personCli, runs, runsCli, sleep, tool, typed, until, useAgentRig, useTermRig, VERIFIED } from "./termRig";

/**
 * 두 세션 연결 — 진짜 CLI·바깥·holder·PTY 와 가짜 도구 셋(claude·codex·agy 자리). 판정표는 termPair.test.ts, 실제 모델의 왕복은 docs/term-mail-wake-field-results.md 의 몫이다.
 */
useTermRig();
useAgentRig();

const ID = "0f088a0f-44e8-4ded-9287-39c063c919be";
/** 안내가 «오지 않음»을 볼 때 기다리는 시간. */
const QUIET_MS = 700;

/** 표준 도구 명령으로 일반 세션 하나 — 사람이 자기 터미널에서 여는 자리. 주소를 준다. */
async function open(name: string, ...command: string[]): Promise<string> {
  const made = JSON.parse(await ok("--json", "term", "new", name, "--", ...command));
  expect(made, name).toMatchObject({ ok: true, data: { role: "plain", command } });
  await until(() => existsSync(agentFile(name, "args")), `${name} started`);
  return (made.data as { instance: string }).instance;
}
const pair = (action: "pair" | "unpair" | "pairs", ...names: string[]): any => personCli(["term", "mail", action, ...names]);
/** 우편 도구가 등록돼 이을 수 있을 때까지. */
async function link(a: string, b: string): Promise<string> {
  let made: any;
  await until(() => {
    made = pair("pair", a, b);
    return made.ok === true || !/has not started yet/.test(made.error?.message ?? "");
  }, `${a} and ${b} connected`);
  expect(made).toMatchObject({ ok: true, data: { created: true } });
  return made.data.pairId as string;
}
/** 연결 알림을 읽고 확인한다. */
async function greeted(session: string, nth = 1): Promise<any> {
  const { mail } = await tool(session, { action: "take", noticeId: await noticed(session, nth) }, true);
  expect(await tool(session, { action: "ack", receipt: mail.receipt }, true)).toMatchObject({ status: "acked", remaining: 0 });
  return mail;
}

describe.runIf(VERIFIED)("두 세션 연결 — 진짜 PTY", () => {
  it("이어서 연 Claude 와 Codex — 안내 → 질문 → 답 → 재개를 두 방향으로 · 세션 안에서는 스스로 잇지 못한다", async () => {
    const dev = await open("dev", "claude", "--continue");
    const tester = await open("tester", "codex", "resume", ID);
    expect(firstArgs("dev")).toEqual(["--continue", "--mcp-config", expect.any(String), "--allowedTools", expect.any(String)]);
    expect((firstArgs("tester") as string[]).slice(0, 2)).toEqual(["resume", "--no-daemon"]);
    expect((firstArgs("tester") as string[]).at(-1)).toBe(ID);
    await until(() => existsSync(agentFile("dev", "tools")) && existsSync(agentFile("tester", "tools")), "mail tools listed");
    expect((await inside("dev", ["term", "mail", "pair", "dev", "tester"])).err).toMatchObject({ ok: false, error: { code: "TERM_OWNER_REQUIRED" } });
    expect(pair("pairs")).toMatchObject({ ok: true, data: { pairs: [] } });

    await link("dev", "tester");
    expect(await greeted("dev")).toMatchObject({ link: "paired", from: tester, fromName: "tester" });
    expect(await greeted("tester")).toMatchObject({ link: "paired", from: dev, fromName: "dev" });
    expect(await tool("dev", { action: "status" }, true)).toMatchObject({ role: "plain", mailTool: { state: "ready" }, peers: [{ address: tester, name: "tester", tool: "codex", ready: true }] });

    for (const [from, to, address, back] of [["dev", "tester", tester, dev], ["tester", "dev", dev, tester]] as const) {
      const round = from === "dev" ? 1 : 2;
      const asked = await tool(from, { action: "send", to: address, seq: 1 + (round - 1), type: "question", body: `표지-${from}` }, true);
      expect(asked).toMatchObject({ status: "stored" });
      const { mail } = await tool(to, { action: "take", noticeId: await noticed(to, round === 1 ? 2 : 3) }, true);
      expect(mail).toMatchObject({ kind: "question", mailId: asked.mailId, fromName: from, data: { body: `표지-${from}` } });
      expect(typed(to)).not.toContain(`표지-${from}`);
      expect(await tool(to, { action: "ack", receipt: mail.receipt }, true)).toContain("TERM_MAIL_UNANSWERED");
      expect(await tool(to, { action: "send", to: back, seq: round, type: "report", replyTo: mail.mailId, body: "근거" }, true)).toMatchObject({ status: "stored" });
      const answer = await tool(from, { action: "take", noticeId: await noticed(from, round === 1 ? 2 : 3) }, true);
      expect(answer.mail).toMatchObject({ kind: "report", replyTo: asked.mailId, fromName: to });
      expect(await tool(from, { action: "ack", receipt: answer.mail.receipt }, true)).toMatchObject({ remaining: 0 });
    }
  }, LONG * 2);

  it("agy — 명령으로 읽고 답한다 · 해제하면 붙어 있던 안내에 Enter 를 누르지 않고 글은 일반 우편으로 남는다", async () => {
    const dev = await open("dev", "claude", "--continue");
    await open("gem", "agy", "--continue");
    expect(firstArgs("gem")).toEqual(["--no-server", "--continue"]);
    await link("dev", "gem");
    await greeted("dev");
    const gem = (await tool("dev", { action: "status" }, true)).peers[0].address as string;
    await noticed("gem");
    const hello = await runs("gem", { op: "mail-check" }) as { data: any };
    expect(hello.data).toMatchObject({ link: "paired", from: dev });
    expect(await runs("gem", { op: "mail-ack", receipt: hello.data.receipt })).toMatchObject({ ok: true, data: { remaining: 0 } });

    const asked = await tool("dev", { action: "send", to: gem, seq: 1, type: "question", body: "표지-질문" }, true);
    await noticed("gem", 2);
    const read = await runs("gem", { op: "mail-check" }) as { data: any };
    expect(read.data).toMatchObject({ mailId: asked.mailId, fromName: "dev", data: { body: "표지-질문" } });
    expect(await runsCli("gem", ["term", "mail", "send", "--peer", "--to", dev, "--seq", "1", "--type", "report", "--reply-to", asked.mailId, "--stdin"], "근거"))
      .toMatchObject({ ok: true, data: { status: "stored" } });
    const { mail } = await tool("dev", { action: "take", noticeId: await noticed("dev", 2) }, true);
    expect(mail).toMatchObject({ replyTo: asked.mailId, fromName: "gem" });
    await tool("dev", { action: "ack", receipt: mail.receipt }, true);

    // 붙이는 순간 묻는 창이 떠 Enter 가 미뤄진 사이에 끊는다.
    mode("dev", "ask");
    expect(await runs("gem", { op: "mail-send", to: dev, seq: 2, type: "question", body: "표지-늦음" }), "일반 우편으로는 묻지 않는다").toMatchObject({ ok: false, code: "TERM_BAD_REQUEST" });
    expect(await runsCli("gem", ["term", "mail", "send", "--peer", "--to", dev, "--seq", "2", "--type", "question", "--stdin"], "표지-늦음")).toMatchObject({ ok: true });
    await until(() => pastes("dev").filter((paste) => paste.includes("[Mail]")).length === 3, "third notice pasted");
    expect(pair("unpair", "gem", "dev")).toMatchObject({ ok: true, data: { unpaired: true } });
    mode("dev", "");
    await sleep(QUIET_MS);
    expect(pastes("dev").at(-1)).not.toMatch(/\r$/);
    expect(await tool("dev", { action: "send", to: gem, seq: 2, type: "question", body: "x" }, true)).toContain("TERM_MAIL_NO_RECIPIENT");
    const left = await call("gem", { op: "mail-status" });
    expect(left).toMatchObject({ ok: true, data: { pending: 0 } });
    expect(await tool("dev", { action: "status" }, true)).toMatchObject({ pending: 1 });
  }, LONG * 2);

  it("agy — 읽은 뒤 해제되면 어떤 명령으로도 답이 들어가지 않는다 · 다시 이어도 옛 질문에는 답할 수 없다 · 되묻는 글은 답으로 바뀌지 않는다", async () => {
    const dev = await open("dev", "claude", "--continue");
    const gem = await open("gem", "agy", "--continue");
    await link("dev", "gem");
    await greeted("dev");
    await noticed("gem");
    const hello = await runsCli("gem", ["term", "mail", "check"]);
    await runsCli("gem", ["term", "mail", "ack", hello.data.receipt]);
    const pending = async (): Promise<number> => (await tool("dev", { action: "status" }, true)).pending;

    const first = await tool("dev", { action: "send", to: gem, seq: 1, type: "question", body: "표지-첫째" }, true);
    await noticed("gem", 2);
    expect(await runsCli("gem", ["term", "mail", "check"])).toMatchObject({ data: { mailId: first.mailId } });
    const send = (type: string, ...rest: string[]): Promise<any> => runsCli("gem", ["term", "mail", "send", "--to", dev, "--seq", "1", "--type", type, ...rest, "--stdin"], "근거");
    // 되묻는 글에 원 질문을 달았다 — 답이 아니다. 질문은 그대로 남는다.
    for (const how of [[], ["--peer"]]) expect(await send("question", "--reply-to", first.mailId, ...how), how.join()).toMatchObject({ ok: false });
    expect(await runsCli("gem", ["term", "mail", "status"])).toMatchObject({ data: { pending: 1, nextSeq: 1 } });

    expect(pair("unpair", "gem", "dev")).toMatchObject({ ok: true, data: { unpaired: true } });
    expect(await send("report", "--reply-to", first.mailId)).toMatchObject({ ok: false, error: { code: "TERM_MAIL_GONE" } });
    expect(await send("report", "--reply-to", first.mailId, "--peer")).toMatchObject({ ok: false, error: { code: "TERM_MAIL_NO_RECIPIENT" } });
    expect(await send("question", "--peer")).toMatchObject({ ok: false, error: { code: "TERM_MAIL_NO_RECIPIENT" } });
    expect(await pending()).toBe(0);

    await link("dev", "gem");
    await greeted("dev", 2);
    expect(await send("report", "--reply-to", first.mailId, "--peer")).toMatchObject({ ok: false, error: { code: "TERM_MAIL_GONE" } });
    expect(await pending()).toBe(0);
    // 새 연결의 질문에는 답한다 — 끊긴 연결의 옛 질문보다 먼저 읽힌다.
    await noticed("gem", 3);
    const again = await runsCli("gem", ["term", "mail", "check"]);
    expect(again.data).toMatchObject({ link: "paired" });
    await runsCli("gem", ["term", "mail", "ack", again.data.receipt]);
    const second = await tool("dev", { action: "send", to: gem, seq: 2, type: "question", body: "표지-둘째" }, true);
    await noticed("gem", 4);
    expect(await runsCli("gem", ["term", "mail", "check"])).toMatchObject({ data: { mailId: second.mailId } });
    expect(await send("report", "--reply-to", second.mailId, "--peer")).toMatchObject({ ok: true, data: { status: "stored" } });
    const { mail } = await tool("dev", { action: "take", noticeId: await noticed("dev", 3) }, true);
    expect(mail).toMatchObject({ kind: "report", replyTo: second.mailId, fromName: "gem" });
  }, LONG * 3);

  it("상대가 끝나도 이미 온 답은 받는다 · 모르는 낱말이 든 명령과 셸은 이을 수 없고 까닭을 말한다", async () => {
    const dev = await open("dev", "claude", "--continue");
    const tester = await open("tester", "codex", "resume", ID);
    await ok("term", "new", "loose", "--", "claude", "이거 고쳐 줘");
    await ok("term", "new", "sh1", "--", "/bin/sh");
    await link("dev", "tester");
    for (const other of ["loose", "sh1"]) {
      expect(pair("pair", "dev", other)).toMatchObject({ ok: false, error: { code: "TERM_PAIR_REFUSED", message: expect.stringContaining("was not opened with mail") } });
    }
    await greeted("dev");
    await greeted("tester");
    const asked = await tool("dev", { action: "send", to: tester, seq: 1, type: "question", body: "q" }, true);
    // 물은 쪽에는 쓰던 글이 있다 — 답이 와도 아직 알리지 못한다.
    await ok("term", "send", "dev", "--", "쓰던 글");
    const { mail } = await tool("tester", { action: "take", noticeId: await noticed("tester", 2) }, true);
    expect(await tool("tester", { action: "send", to: dev, seq: 1, type: "report", replyTo: mail.mailId, body: "근거" }, true)).toMatchObject({ status: "stored" });
    await ok("term", "kill", "tester");
    await until(() => pair("pairs").data.pairs.length === 0, "connection ended");
    await ok("term", "send", "dev", "--", "\x15");
    const answer = await tool("dev", { action: "take", noticeId: await noticed("dev", 2) }, true);
    expect(answer.mail).toMatchObject({ kind: "report", replyTo: asked.mailId, fromName: "tester" });
  }, LONG * 2);
});

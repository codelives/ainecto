import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MAILBOX_MAX_ITEMS } from "../src/core/term/limits";
import { termPaths } from "../src/core/term/paths";
import { agentFile, call, firstArgs, inside, LONG, mode, noticed, ok, pastes, personCli, ROOT, rig, runs, runsCli, runsLine, sessions, sleep, tool, typed, until,
  useAgentRig, USER_CLIS, userCli, useTermRig, VERIFIED } from "./termRig";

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
    await open("gem", "agy", "--dangerously-skip-permissions", "--continue");
    expect(firstArgs("gem")).toEqual(["--no-server", "--dangerously-skip-permissions", "--continue"]);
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
    const gem = await open("gem", "agy", "--dangerously-skip-permissions", "--continue");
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

  /** 끝내라고 했지만 아직 끝나지 않은 세션 — 목록에는 없다. 돌려주는 함수가 끝나게 둔다. */
  async function lingering(name: string): Promise<() => Promise<void>> {
    const { pid } = (await sessions()).find((session) => session.name === name)!;
    const alive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    mode(name, "linger");
    await ok("term", "kill", name);
    expect((await sessions()).map((session) => session.name)).not.toContain(name);
    expect(alive(), `${name} is still closing`).toBe(true);
    return async () => {
      expect(alive(), `${name} was still closing until now`).toBe(true);
      mode(name, "");
      await until(() => !alive(), `${name} ended`);
    };
  }

  it("답 128건을 기다리다 상대를 끝내면 — 그 앱이 늦게 끝나도 자리를 바로 놓는다: 같은 이름으로 다시 연 세션과 이어지고 이미 온 답은 남는다", async () => {
    const dev = await open("dev", "claude", "--continue");
    const tester = await open("tester", "codex", "resume", ID);
    await link("dev", "tester");
    await greeted("dev");
    await greeted("tester");
    const asked = await tool("dev", { action: "send", to: tester, seq: 1, type: "question", body: "표지-첫째" }, true);
    const { mail } = await tool("tester", { action: "take", noticeId: await noticed("tester", 2) }, true);
    await tool("tester", { action: "send", to: dev, seq: 1, type: "report", replyTo: mail.mailId, body: "근거" }, true);
    for (let seq = 2; seq <= MAILBOX_MAX_ITEMS; seq += 1) await tool("dev", { action: "send", to: tester, seq, type: "question", body: `q${seq}` }, true);
    expect(await tool("dev", { action: "send", to: tester, seq: MAILBOX_MAX_ITEMS + 1, type: "question", body: "x" }, true)).toContain("TERM_MAIL_FULL");
    const finish = await lingering("tester");
    const again = await open("tester", "codex", "resume", ID);
    expect(again).not.toBe(tester);
    await link("dev", "tester");
    const answer = await tool("dev", { action: "take", noticeId: await noticed("dev", 2) }, true);
    expect(answer.mail).toMatchObject({ kind: "report", replyTo: asked.mailId, fromName: "tester" });
    await finish();
    expect(pair("pairs").data.pairs, "늦은 끝이 새 연결을 건드리지 않는다").toMatchObject([{ sessions: [{ address: dev }, { address: again }] }]);
  }, LONG * 3);

  it("물은 상대를 끝내면 — 그 앱이 늦게 끝나도 그 질문이 다른 상대의 질문을 가리지 않고, 답 없이 확인할 수 있다", async () => {
    const dev = await open("dev", "claude", "--continue");
    await open("other", "claude", "--continue");
    const gem = await open("gem", "agy", "--dangerously-skip-permissions", "--continue");
    for (const [index, name] of ["dev", "other"].entries()) {
      await link(name, "gem");
      await noticed("gem", index + 1);
      const hello = await runsCli("gem", ["term", "mail", "check"]);
      await runsCli("gem", ["term", "mail", "ack", hello.data.receipt]);
    }
    const old = await tool("dev", { action: "send", to: gem, seq: 1, type: "question", body: "표지-끝난 상대" }, true);
    await noticed("gem", 3);
    const finish = await lingering("dev");
    const fresh = await tool("other", { action: "send", to: gem, seq: 1, type: "question", body: "표지-산 상대" }, true);
    await noticed("gem", 4);
    expect(await runsCli("gem", ["term", "mail", "check"])).toMatchObject({ data: { mailId: fresh.mailId, fromName: "other" } });
    const other = (await runsCli("gem", ["term", "mail", "status"])).data.peers[0].address;
    expect(await runsCli("gem", ["term", "mail", "send", "--peer", "--to", other, "--seq", "1", "--type", "report", "--reply-to", fresh.mailId, "--stdin"], "근거")).toMatchObject({ ok: true });
    const left = await runsCli("gem", ["term", "mail", "check"]);
    expect(left).toMatchObject({ data: { mailId: old.mailId, from: dev } });
    expect(await runsCli("gem", ["term", "mail", "ack", left.data.receipt])).toMatchObject({ ok: true, data: { status: "acked", remaining: 0 } });
    await finish();
  }, LONG * 2);

  it("세션 표에서 빼는 곳은 holder 의 한 함수뿐이다 — 어느 길로 빠져도 연결 정리가 따라온다", () => {
    const source = readFileSync(join(ROOT, "src/core/term/holder.ts"), "utf8");
    expect(source.match(/this\.sessions\.(?:delete|clear)\(/g)).toEqual(["this.sessions.delete("]);
    expect(source.match(/this\.pairs\.ended\(/g)).toHaveLength(1);
  });

  it("«모두 허용»이 아닌 agy — 우편 준비 없이 연 세션처럼 거절하고 바뀐 것 0 · 같은 대화를 «모두 허용»으로 열면 이어진다", async () => {
    const dev = await open("dev", "claude", "--continue");
    for (const [name, args] of [["own", ["--continue"]], ["auto", ["--mode", "auto", "--continue"]], ["edits", ["--mode", "accept-edits"]]] as const) await open(name, "agy", ...args);
    await open("gem", "agy", "--dangerously-skip-permissions", "--continue");
    await link("dev", "gem");
    for (const name of ["own", "auto", "edits"]) {
      for (const names of [["dev", name], [name, "gem"]]) {
        expect(pair("pair", ...names), names.join()).toMatchObject({ ok: false, error: { code: "TERM_PAIR_REFUSED", message: expect.stringContaining(`"${name}" was not opened with mail (agy)`) } });
      }
    }
    expect(pair("pairs").data.pairs).toMatchObject([{ sessions: [{ address: dev, ready: true }, { name: "gem", ready: true }] }]);
    await noticed("gem");
    await sleep(QUIET_MS);
    for (const name of ["own", "auto", "edits"]) expect(pastes(name), name).toEqual([]);
  }, LONG * 2);

  it.each(USER_CLIS)("agy 가 `ainecto …` 로 줄여 쳐도 — 사용자의 ainecto 가 %s 일 때, 읽고 답하고 먼저 묻는다 · 나머지 명령은 사용자의 것이 받는다", async (version) => {
    userCli(version);
    const dev = await open("dev", "claude", "--continue");
    const gem = await open("gem", "agy", "--dangerously-skip-permissions", "--continue");
    await link("dev", "gem");
    await greeted("dev");
    await noticed("gem");
    const mail = async (line: string, stdin = ""): Promise<any> => {
      const { code, text } = await runsLine("gem", `ainecto term mail ${line}`, stdin);
      expect({ line, code, text }).toMatchObject({ code: 0 });
      return JSON.parse(text);
    };
    const hello = await mail("check");
    expect(hello).toMatchObject({ link: "paired", from: dev });
    await mail(`ack ${hello.receipt}`);

    const asked = await tool("dev", { action: "send", to: gem, seq: 1, type: "question", body: "표지-질문" }, true);
    await noticed("gem", 2);
    expect(await mail("check")).toMatchObject({ mailId: asked.mailId, data: { body: "표지-질문" } });
    expect(await mail(`send --peer --to ${dev} --seq ${(await mail("status")).nextSeq} --type report --reply-to ${asked.mailId} --stdin`, "근거")).toMatchObject({ status: "stored" });
    expect((await tool("dev", { action: "take", noticeId: await noticed("dev", 2) }, true)).mail).toMatchObject({ kind: "report", replyTo: asked.mailId, data: { body: "근거" } });
    expect(await mail(`send --peer --to ${dev} --seq 2 --type question --stdin`, "표지-되물음")).toMatchObject({ status: "stored" });
    expect((await tool("dev", { action: "take", noticeId: await noticed("dev", 3) }, true)).mail).toMatchObject({ kind: "question", data: { body: "표지-되물음" } });

    // 우편이 아닌 명령은 사용자의 ainecto 가, 사용자의 PATH 그대로 받는다 — 거기서 연 세션에 이 폴더가 물려 가지 않는다.
    const other = await runsLine("gem", "ainecto open 'a  b'");
    expect(other).toEqual(version === "none" ? { code: 127, text: expect.stringContaining("not found") }
      : { code: 0, text: `user ainecto: open a  b\n${rig.env.PATH}\n` });
  }, LONG * 2);

  it.each(["claude", "codex", "agy"])("holder 를 띄운 Node 가 지워진 뒤 연 %s — PATH 의 Node 가 같은 판을 돌려 우편이 된다", async (app) => {
    // 사용자가 Node 를 새로 깔면 옛 실행 파일이 사라진다 — holder 는 이미 떠 있어 계속 산다.
    const node = join(rig.home, "old node", "node");
    mkdirSync(join(node, ".."));
    copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
    execFileSync(node, [...rig.nodeArgs, "term", "new", "keep", "--", "cat"], { env: rig.env, cwd: rig.home });
    rmSync(node);
    const address = await open("one", app, "--model", "m");
    const status = app === "agy" ? JSON.parse((await runsLine("one", "ainecto term mail status")).text) : await tool("one", { action: "status" }, true);
    expect(status).toMatchObject({ address, name: "one" });
  }, LONG);

  it("agy 안에서 CLI 의 절대 경로로 연 세션은 작은 `ainecto` 의 자리를 물려받지 않는다 — 다시 연 agy 에만 맨 앞에 하나", async () => {
    const { mailBin } = termPaths(rig.home);
    await open("gem", "agy", "--dangerously-skip-permissions");
    const inherited = (await runsLine("gem", 'echo "$PATH"')).text.trim();
    expect(inherited).toBe(`${mailBin}:${rig.env.PATH}`);
    const out = join(rig.home, "shell-path");
    expect(await runsCli("gem", ["term", "new", "sh", "--", "/bin/sh", "-c", `echo "$PATH" > '${out}.tmp'; mv '${out}.tmp' '${out}'; exec cat`])).toMatchObject({ ok: true });
    expect(await runsCli("gem", ["term", "new", "again", "--", "agy", "--dangerously-skip-permissions"])).toMatchObject({ ok: true });
    await until(() => existsSync(out) && existsSync(agentFile("again", "args")), "both sessions started");
    expect(readFileSync(out, "utf8").trim()).toBe(rig.env.PATH);
    expect((await runsLine("again", 'echo "$PATH"')).text.trim()).toBe(inherited);
  }, LONG);

  it.each(["none", "0.25.0·0.26.0"] as const)("작은 `ainecto` 를 못 만들었을 때 — 사용자의 ainecto 가 %s: 실행할 것이 없으면 준비된 것이 아니라 잇지 않고, 있으면 그것으로 읽는다", async (version) => {
    userCli(version);
    // 그 자리에 폴더가 있어 파일로 바꿔 쓰지 못한다.
    mkdirSync(join(termPaths(rig.home).mailBin, "ainecto"), { recursive: true, mode: 0o700 });
    await open("dev", "claude", "--continue");
    await open("gem", "agy", "--dangerously-skip-permissions");
    expect(readFileSync(termPaths(rig.home).holderLog, "utf8")).toContain('"mail_bin_error"');
    if (version === "none") {
      await tool("dev", { action: "status" }, true);
      expect(pair("pair", "dev", "gem")).toMatchObject({ ok: false, error: { code: "TERM_PAIR_REFUSED", message: expect.stringContaining('"gem" was not opened with mail (agy)') } });
      expect((await runsLine("gem", "ainecto term mail check")).code).toBe(127);
      await sleep(QUIET_MS);
      expect(pastes("gem")).toEqual([]);
      return;
    }
    await link("dev", "gem");
    await noticed("gem");
    expect(JSON.parse((await runsLine("gem", "ainecto term mail check")).text)).toMatchObject({ link: "paired" });
  }, LONG);
});

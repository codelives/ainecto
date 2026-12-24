import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { termRequestAfterCaps } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";
import { accountKey } from "../src/core/pc/pcSettings";
import { FakeRemoteServer } from "./support/fakeRemoteServer";
import { FakeWeb, type Crud, type OpenedFrame, type WebChannel } from "./support/fakeWeb";
import { agentFile, env, firstArgs, LONG, noticed, ok, pcBridgeSession, rig, ROOT, sessions, TSX, until, useAgentRig, useTermRig, VERIFIED } from "./termRig";

/**
 * 웹에서 두 세션 잇기(세션 연결 설계 «3»·«10») — 진짜 CLI·바깥·holder·PTY·다리 + 서버 대역 + 시험 브라우저(진짜 암호). 서버에 새로 알리거나 바꾸는 칸은 없다.
 */
useTermRig();
useAgentRig();

const USER_ID = "5b1f2c9e-0a7d-4e63-8f41-9c2d7b6a3e10";
const PC_ID = "6f2c1d3e-0000-4000-8000-000000000001";
let fake: FakeRemoteServer;
beforeEach(async () => {
  fake = new FakeRemoteServer();
  await fake.start();
  fake.features = ["mailV1"];
  fake.principal = { userId: USER_ID, callerAgentUuid: null, pcId: PC_ID };
});
afterEach(async () => {
  await fake.stop();
});

async function tab(agent: string | null = null): Promise<WebChannel> {
  const keysPath = join(rig.home, ".ainecto", "pc-keys.json");
  const key = accountKey(fake.endpoint, USER_ID);
  const browser = await FakeWeb.create(fake, { userId: USER_ID, pcId: PC_ID, keysPath, accountKey: key });
  await ok("term", "new", "keep", "--", "cat");
  await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/bridgeAt.ts"), fake.endpoint, PC_ID, USER_ID, String(agent),
    JSON.stringify({ keysPath, accountKey: key, userId: USER_ID.toUpperCase() })]);
  await until(() => fake.mailV1 === true, "mailV1 advertised");
  return await browser.connect();
}
async function answered(channel: WebChannel, crud: Crud): Promise<Record<string, any>> {
  await until(async () => (await channel.answer(crud)) !== undefined, `answer ${crud.opId}`);
  return (await channel.answer(crud))!.sealed;
}
/** 그 세션의 가장 새 화면이 조건을 채울 때까지. */
async function shows(channel: WebChannel, session: string, check: (pair: NonNullable<OpenedFrame["mailPair"]>) => boolean, what: string): Promise<NonNullable<OpenedFrame["mailPair"]>> {
  let last: OpenedFrame | undefined;
  await until(async () => {
    last = (await channel.frames()).filter((frame) => frame.session === session).at(-1);
    return last?.mailPair !== undefined && check(last.mailPair);
  }, what, undefined, () => JSON.stringify(last?.mailPair));
  return last!.mailPair!;
}
const commandOf = async (name: string): Promise<string[] | null | undefined> => (await sessions()).find((row) => row.name === name)?.command;

describe.runIf(VERIFIED)("웹에서 두 세션 잇기 — 가짜 서버 한 바퀴", () => {
  it("argv 로 만든 두 세션은 우편 준비가 붙고 화면에 고를 상대로 보인다 → 잇기 → 양쪽 안내·화면 → 끊기 · 남의 세션은 못 잇는다", async () => {
    const web = await tab();
    const made = async (name: string, argv: string[]): Promise<string> => {
      const answer = await answered(web, await web.create({ name, command: argv.join(" "), argv }));
      expect(answer).toMatchObject({ ok: true, kind: "create" });
      return answer.instance as string;
    };
    const dev = await made("dev", ["claude", "--permission-mode", "bypassPermissions"]);
    const gem = await made("gem", ["agy", "--dangerously-skip-permissions", "--continue"]);
    expect(await commandOf("dev")).toEqual(["claude", "--permission-mode", "bypassPermissions"]);
    await until(() => existsSync(agentFile("dev", "tools")), "dev mail tool listed");
    expect(firstArgs("gem")).toEqual(["--no-server", "--dangerously-skip-permissions", "--continue"]);

    web.watch("dev");
    expect(await shows(web, "dev", (pair) => pair.tool === "ready" && pair.peers.some((peer) => peer.ready === true), "gem offered"))
      .toEqual({ tool: "ready", peers: [{ instance: gem, name: "gem", tool: "agy", ready: true }] });
    const paired = await web.pair("dev", dev, "pair", gem);
    expect(await answered(web, paired)).toMatchObject({ kind: "mail", ok: true, session: "dev", instance: dev, result: { action: "pair", outcome: "done" } });
    await shows(web, "dev", (pair) => pair.peers[0]?.pairId !== undefined, "connected on screen");
    await noticed("dev");
    await noticed("gem");
    expect(JSON.stringify(fake.calls), "서버가 보는 칸에는 연결이 없다").not.toMatch(/mailPair|pairId/);

    // 로컬에서 연 세션(소유자 없음)·없는 주소 — 바뀐 것 0.
    const keep = (await sessions() as unknown as Array<{ name: string; instance: string }>).find((row) => row.name === "keep")!.instance;
    for (const other of [keep, "99999999-9999-4999-8999-999999999999"]) {
      expect(await answered(web, await web.pair("dev", dev, "pair", other))).toMatchObject({ ok: false, result: { outcome: "refused" } });
    }
    expect(await answered(web, await web.pair("dev", dev, "unpair", gem))).toMatchObject({ ok: true, result: { action: "unpair", outcome: "done" } });
    expect((await shows(web, "dev", (pair) => pair.peers[0]?.pairId === undefined, "disconnected on screen")).peers).toHaveLength(1);
  }, LONG * 2);

  it("에이전트의 PC 연결 — 화면에 연결 칸이 없고(우편 칸은 있다) 눌러도 거절된다 · 총괄 만들기와 같이 알리지 않는다", async () => {
    const agent = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    fake.principal = { userId: USER_ID, callerAgentUuid: agent, pcId: PC_ID };
    const web = await tab(agent);
    const made = async (name: string): Promise<string> => {
      const argv = ["agy", "--dangerously-skip-permissions", "--continue"];
      return (await answered(web, await web.create({ name, command: argv.join(" "), argv }))).instance as string;
    };
    const [dev, gem] = [await made("dev"), await made("gem")];
    web.watch("dev");
    let last: OpenedFrame | undefined;
    await until(async () => {
      last = (await web.frames()).filter((frame) => frame.session === "dev").at(-1);
      return last?.mail !== undefined;
    }, "mail on screen");
    expect(last).not.toHaveProperty("mailPair");
    expect(await answered(web, await web.pair("dev", dev, "pair", gem))).toMatchObject({ ok: false, result: { outcome: "refused" } });
  }, LONG);

  it("잇기·끊기는 지금 등록된 «사람» 다리가 낸 것만 — 에이전트 연결 · 같은 표를 쥔 다른 프로세스 · 교체된 다리의 표는 거절하고 바뀐 것 0", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const owner = (subject: string) => ({ endpoint: "https://ainecto.test", userId: "user-a", subject, pcId: PC_ID });
    const open = (name: string) => ({ token: "link", body: { op: "rules-new", name, cwd: rig.home, tool: "agy", env: env(), intent: { kind: "plain", args: ["--dangerously-skip-permissions", "--continue"] } } });
    const act = (kind: string, a: string, b: string) => ({ op: "mail-pair", web: true, action: { kind, a, b } });
    /** PC 연결 세션 안의 고정물 — 등록하고 단계를 돌린 뒤 연결을 쥐고 있는다. */
    const bridge = async (run: string, subject: string, steps: object[]): Promise<{ token: string; results: any[] }> => {
      const out = join(rig.home, `${run}.json`);
      writeFileSync(`${out}.plan`, JSON.stringify({ link: { owner: owner(subject), linkId: run }, steps, hold: true }));
      await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, join(ROOT, "test/fixtures/webMainCall.ts"), out, `${out}.plan`]);
      await until(() => existsSync(out), `bridge ${run}`);
      return JSON.parse(readFileSync(out, "utf8"));
    };
    const unlink = async (): Promise<void> => {
      await ok("term", "kill", "ainecto-pc");
      await until(async () => !(await sessions()).some((row) => row.name === "ainecto-pc"), "bridge gone");
    };
    const direct = async (token: string, body: object): Promise<unknown> => await termRequestAfterCaps(termPaths(rig.home), { start: false, scope: { kind: "remote", token } },
      (caps) => ({ ...body, holder: caps!.holder }) as never).then(() => "done", (error: { code: string }) => error.code);

    const agent = await bridge("agent", "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b", [open("g1"), open("g2"), { token: "link", body: act("pair", "@0", "@1") }]);
    expect(agent.results).toMatchObject([{ ok: true }, { ok: true }, { ok: false, code: "TERM_BAD_REQUEST" }]);
    await unlink();
    const person = await bridge("person", "person", [open("p1"), open("p2"), { token: "link", body: act("pair", "@0", "@1") }, { token: "link", body: act("unpair", "@0", "@1") }]);
    expect(person.results).toMatchObject([{ ok: true }, { ok: true }, { ok: true, data: { created: true } }, { ok: true, data: { unpaired: true } }]);
    const [a, b] = person.results.map((result) => result.data.instance as string);
    expect(await direct(person.token, act("pair", a!, b!)), "표를 쥔 다른 프로세스").toBe("TERM_BAD_REQUEST");
    await unlink();
    const later = await bridge("later", "person", [{ token: "link", body: act("pair", a!, b!) }, { token: person.token, body: act("unpair", a!, b!) }]);
    expect(later.results, "새 다리는 되고 앞 다리의 표는 안 된다").toMatchObject([{ ok: true, data: { created: true } }, { ok: false, code: "TERM_BAD_REQUEST" }]);
  }, LONG * 2);

  it("argv 를 바로 띄울 수 없으면 command 를 지금처럼 셸로 연다 — 모르는 낱말 · 이 연결의 PATH 에 없는 도구 · argv 없음", async () => {
    rmSync(join(rig.home, "bin", "codex"));
    rig.env.PATH = `${join(rig.home, "bin")}:/usr/bin:/bin`;
    const web = await tab();
    for (const [name, argv] of [["loose", ["claude", "이거 고쳐 줘"]], ["gone", ["codex", "-s", "read-only"]], ["plain", undefined]] as const) {
      const command = `echo ${name}; exec sleep 60`;
      expect(await answered(web, await web.create({ name, command, ...(argv ? { argv: [...argv] } : {}) })), name).toMatchObject({ ok: true });
      expect((await commandOf(name))?.slice(-2), name).toEqual(["-lc", command]);
    }
    expect(readFileSync(join(rig.home, ".ainecto/term/holder.log"), "utf8")).not.toContain('"intent":"plain"');
  }, LONG);
});

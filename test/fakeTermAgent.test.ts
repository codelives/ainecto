import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pasteBytes } from "../src/core/term/keys";
import { TermSession } from "../src/core/term/session";
import { replaceFile } from "./support/replaceFile";
import { until } from "./termRig";

/**
 * 가짜 도구(fixtures/fakeTermAgent.mjs)가 받은 바이트를 읽는 법 — 쓴 쪽이 따로 쓴 것도 도구가 늦게 읽으면 한 덩어리로 온다(PTY 는 쓰기의 경계를 지키지 않는다).
 * 덩어리가 어떻게 나뉘든 같은 입력이면 같은 일을 해야 통합 시험이 PC 의 빠르기에 기대지 않는다.
 */
const ORIGIN = { source: {}, valid: () => true };
const NOTICE = "[Mail] 1 messages. Run mail_exchange take 0f088a0f-44e8-4ded-9287-39c063c919be";

async function agent(mode = "") {
  const home = await mkdtemp(join(await realpath(tmpdir()), "term-fake-agent-"));
  replaceFile(join(home, "agent-a.mode"), mode);
  const session = await TermSession.start({ name: "a", cwd: home, command: ["claude"], launch: [process.execPath, join(process.cwd(), "test/fixtures/fakeTermAgent.mjs")],
    env: { ...process.env, HOME: home, TERM: "xterm-256color" } as Record<string, string>, createdAt: new Date().toISOString(), cols: 100, rows: 20 }, () => undefined);
  const screen = async (): Promise<string> => (await session.read({ scrollback: false })).join("\n");
  await until(async () => session.info().agentState === "idle" && (await screen()).includes("❯"), "agent ready");
  return { home, session, screen, write: (bytes: string) => session.send(bytes, false, ORIGIN), got: () => readFileSync(join(home, "agent-a.in"), "utf8"),
    end: async () => {
      session.kill();
      await rm(home, { recursive: true, force: true });
    } };
}

describe("가짜 도구 — 덩어리로 온 입력", () => {
  it("안내의 Enter 와 그 뒤에 친 명령이 한 덩어리로 와도 안내는 제출되고 명령은 그대로 돈다", async () => {
    const a = await agent();
    const ran = join(a.home, "ran");
    await a.write(pasteBytes(NOTICE, true));
    await until(async () => (await a.screen()).includes("[Mail]"), "notice drawn");
    await a.write(`\r/usr/bin/touch ${ran}`);
    await until(async () => (await a.screen()).includes("/usr/bin/touch"), "command drawn");
    expect(await a.screen(), "안내는 이미 제출됐다").not.toContain("[Mail]");
    await a.write("\r");
    await until(() => existsSync(ran), "command ran");
    await a.end();
  }, 30_000);

  it("붙여넣기·Enter·이어 친 글이 모두 한 덩어리여도 붙인 것만 제출되고 글은 칸에 남는다 · 붙여넣기 속 줄바꿈은 Enter 가 아니다", async () => {
    const a = await agent("working");
    const bytes = `\x1b[200~첫 줄\r둘째 줄\x1b[201~\r다음 글`;
    await a.write(bytes);
    await until(async () => (await a.screen()).includes("다음 글"), "typed text drawn");
    expect(a.session.info().agentState).toBe("working");
    expect(await a.screen()).not.toContain("둘째 줄");
    expect(a.got()).toBe(bytes);
    await a.end();
  }, 30_000);
});

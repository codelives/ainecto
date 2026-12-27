import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensurePrivateDir } from "../src/core/fs/privateFiles";
import type { DaemonLog } from "../src/core/term/daemonLog";
import { TermError } from "../src/core/term/errors";
import { readManifest, writeManifest } from "../src/core/term/manifest";
import { termPaths, type TermPaths } from "../src/core/term/paths";
import { ReopenDesk } from "../src/core/term/reopenDesk";
import { changeRestartBook, manifestLine, readRestartBook, type RestartBook, type RestartEntry } from "../src/core/term/restartBook";
import type { TermSession } from "../src/core/term/session";

/** «모든 세션 다시 시작»의 기록과 다시 여는 차례 — 파일은 임시 폴더의 진짜 파일, 세션을 여는 것만 대역. [번호] 는 이 시험이 막는 결함의 번호다. */
let home = "";
let paths: TermPaths;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "aterm-book-"));
  paths = termPaths(home);
  await ensurePrivateDir(paths.dir);
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const row = (name: string, over: Partial<RestartEntry> = {}): RestartEntry => ({ name, cwd: "/w", command: ["claude", "--resume", name], createdAt: "2026", kind: "user", instance: `old-${name}`, reopen: {}, how: "resume", closed: true,
  list: ["claude", "--resume"], ...over });
const put = async (book: Partial<RestartBook>): Promise<RestartBook> => {
  const full: RestartBook = { id: "R2", phase: "closing", at: "2026", sessions: [], ...book };
  await writeFile(paths.restart, JSON.stringify(full));
  return full;
};
const saved = async (): Promise<RestartBook> => (await readRestartBook(paths.restart))!;
const code = async (work: Promise<unknown>): Promise<string> => await work.then(() => "ok", (error: unknown) => (error as TermError).code);

/** 세션 여는 대역 — how 가 그 명령의 운명을 정한다: 던짐 · 바로 끝남 · 셸만 남음 · 열림. */
function desk(book: RestartBook, how: (command: string[] | null, entry: RestartEntry) => "open" | "ends" | "bare" | Error) {
  const kept: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const bare = new Set<unknown>();
  const commands: (string[] | null)[] = [];
  let made = 0;
  const one = new ReopenDesk({
    open: async (entry, command) => {
      const fate = how(command, entry);
      commands.push(command);
      if (fate instanceof Error) throw fate;
      made += 1;
      const session = { instance: `new-${made}`, alive: fate !== "ends" } as TermSession;
      if (fate === "bare") bare.add(session);
      return session;
    },
    toolRuns: async (session) => !bare.has(session),
    keep: (entry) => void kept.push(entry.name),
    write: async (id, from, change) => await changeRestartBook(paths, { id, phases: [from] }, (now) => change(now!)),
    settled: () => undefined,
    log: { write: (line: Record<string, unknown>) => void logs.push(line) } as unknown as DaemonLog,
    signal: new AbortController().signal,
  }, book, 60);
  return { one, kept, logs, commands };
}
const results = async () => Object.fromEntries((await saved()).sessions.map((entry) => [entry.name, entry.result && ("failed" in entry.result ? entry.result.failed : entry.result.as)]));

describe("기록 — 쓰는 길 하나", () => {
  it("[09] 앞 요청의 늦은 쓰기가 새 요청의 목록을 덮지 않는다 · 단계가 지나간 쓰기도 그렇다", async () => {
    const old = desk(await put({ id: "R2", phase: "done", sessions: [row("a", { result: { failed: "X" } })] }), () => "open");
    await put({ id: "R3", phase: "closing", sessions: [row("b")] });
    await old.one.restored("old-a", "new-a");
    expect(await saved()).toMatchObject({ id: "R3", phase: "closing", sessions: [{ name: "b" }] });
    expect(old.logs).toEqual([{ event: "restart_book_error", message: expect.stringContaining("TERM_RESTART_MOVED") }]);
    expect(await code(old.one.retry("R2"))).toBe("TERM_RESTART_MOVED");
    expect(await code(changeRestartBook(paths, { id: "R3", phases: ["requested"] }, (book) => ({ ...book!, phase: "failed" })))).toBe("TERM_RESTART_MOVED");
    expect(await code(changeRestartBook(paths, "new", () => ({ id: "R4", phase: "requested", sessions: [] })))).toBe("TERM_RESTART_MOVED");
    expect((await saved()).id).toBe("R3");
  });

  it("[09] 동시에 온 쓰기는 하나씩 — 둘 다 새 요청이면 하나만 들어간다", async () => {
    const both = await Promise.all(["R1", "R2", "R3"].map((id) => code(changeRestartBook(paths, "new", () => ({ id, phase: "requested", sessions: [] })))));
    expect(both.sort()).toEqual(["TERM_RESTART_MOVED", "TERM_RESTART_MOVED", "ok"]);
    expect((await stat(paths.restart)).mode & 0o777).toBe(0o600);
  });

  it("[R16] 읽을 수 없게 될 기록은 쓰지 않는다 — 원래 것이 남는다", async () => {
    await put({ id: "R2", phase: "closing", sessions: [row("a")] });
    for (const sessions of [[row("a", { instance: "" })], [row("a"), row("b", { instance: "old-a" })]]) {
      expect(await code(changeRestartBook(paths, { id: "R2", phases: ["closing"] }, (book) => ({ ...book!, sessions })))).toBe("TERM_INTERNAL");
    }
    expect((await saved()).sessions).toEqual([row("a")]);
  });

  it("[10] 못 읽는 파일은 원본을 그대로 두고 어떤 쓰기도 막는다 — 오류에 파일의 글이 섞이지 않는다", async () => {
    for (const broken of ['{"id":"R2","phase":"closing","sessions":[{"name":비밀이름,"command":["claude","비밀명령"]}]}', '{"id":"R2"}',
      JSON.stringify({ id: "R2", phase: "done", at: "", sessions: [row("비밀이름")] }), JSON.stringify({ id: "R2", phase: "closing", at: "", sessions: [row("비밀이름"), row("비밀이름")] })]) {
      await writeFile(paths.restart, broken);
      const error = await readRestartBook(paths.restart).catch((thrown: unknown) => thrown) as TermError;
      expect(error).toMatchObject({ code: "TERM_RESTART_UNREADABLE" });
      expect(error.message).not.toContain("비밀");
      expect(await code(changeRestartBook(paths, "new", () => ({ id: "R3", phase: "requested", sessions: [] })))).toBe("TERM_RESTART_UNREADABLE");
      expect(await readFile(paths.restart, "utf8")).toBe(broken);
    }
  });

  it("[14] 한 줄이 «열림»이면서 «못 엶»일 수 없다 — 그런 파일은 읽지 않는다", async () => {
    await writeFile(paths.restart, JSON.stringify({ id: "R", phase: "done", at: "", sessions: [{ ...row("a"), result: { opened: "x", as: "resume", failed: "X" } }] }));
    expect(await code(readRestartBook(paths.restart))).toBe("TERM_RESTART_UNREADABLE");
  });

  it("[07·R5] 매니페스트 줄 — 소유자·계정·역할·명령이 그대로 돌아온다 · 이 칸을 모르는 옛 판(0.25.0~0.27.0)은 그 줄을 읽지 않는다", async () => {
    const owner = { endpoint: "https://ainecto.test/mcp", userId: "me", subject: "person" as const, pcId: "pc" };
    const reopen = { owner, main: true as const, mail: true as const, account: { CLAUDE_CONFIG_DIR: "/a", CODEX_HOME: null } };
    const plain = { name: "b", cwd: "/w", command: null, createdAt: "2026" };
    await writeManifest(paths.manifest, [manifestLine(row("a", { reopen })), plain]);
    const lines = await readManifest(paths.manifest);
    expect(lines).toEqual([{ name: "a", cwd: "/w", command: ["claude", "--resume", "a"], createdAt: "2026", kind: "user", instance: "old-a", reopen }, plain]);
    // 세 판의 manifest.isEntry 가 명령에서 보는 것 — null 도 배열도 아니면 그 줄을 버린다.
    const file = JSON.parse(await readFile(paths.manifest, "utf8")) as { sessions: Record<string, unknown>[] };
    expect(file.sessions.filter((line) => line.command === null || Array.isArray(line.command)).map((line) => line.name)).toEqual(["b"]);
  });
});

describe("다시 여는 차례", () => {
  it("[16] 실제로 뜬 것을 적는다 — 대화 · 바로 끝나 목록 · 도구가 안 떠 셸만 · 못 엶 · 원래 셸", async () => {
    const book = await put({ sessions: [row("talk"), row("gone"), row("bare"), row("dead"), row("bad"), row("shell", { command: null, how: "shell", list: undefined })] });
    const { one, kept, commands } = desk(book, (command, { name }) => name === "bad" ? new TermError("TERM_BAD_CWD", "x") : name === "bare" ? "bare"
      : name === "dead" || (name === "gone" && command?.[2] !== undefined) ? "ends" : "open");
    await one.start();
    expect(await saved()).toMatchObject({ phase: "done" });
    expect(await results()).toEqual({ talk: "resume", gone: "list", bare: "shell", dead: "TERM_ENDED_AT_ONCE", bad: "TERM_BAD_CWD", shell: "shell" });
    expect(kept.sort()).toEqual(["bad", "dead"]);
    expect(commands.slice(-2)).toEqual([["claude", "--resume"], ["claude", "--resume"]]);
  });

  it("[13] 다시 열기 — «여는 중»을 적은 뒤에 답하고, 끝까지 보기 전에는 done 이 아니다 · [14] 열린 줄에 앞의 실패가 남지 않는다", async () => {
    const book = await put({ phase: "done", sessions: [row("a", { result: { failed: "X" } }), row("b", { result: { opened: "new-b", as: "resume" } })] });
    const { one } = desk(book, () => "open");
    expect(await one.retry("R2")).toBe(1);
    expect(await saved()).toMatchObject({ phase: "retrying", sessions: [{ name: "a" }, { name: "b", result: { opened: "new-b" } }] });
    expect((await saved()).sessions[0]).not.toHaveProperty("result");
    expect(one.busy).toBe(true);
    expect(one.reserves("b")).toBe(false);
    expect(await code(one.retry("R2")), "여는 중에 또 누름").toBe("TERM_RESTART_MOVED");
    await vi.waitFor(async () => expect((await saved()).phase).toBe("done"));
    expect(await results()).toEqual({ a: "resume", b: "resume" });
    expect(await one.retry("R2")).toBe(0);
  });

  it("[14] 끊긴 closing 을 다음 holder 가 이어 열면 앞의 결과는 남지 않는다 · 한 번 더 여는 중에 끊겼으면 못 연 것으로 끝낸다", async () => {
    await desk(await put({ sessions: [row("a", { result: { failed: "TERM_BAD_CWD" } })] }), () => "open").one.start();
    expect(await results()).toEqual({ a: "resume" });
    await desk(await put({ phase: "retrying", sessions: [row("a"), row("b", { result: { opened: "x", as: "resume" } })] }), () => "open").one.start();
    expect(await saved()).toMatchObject({ phase: "done" });
    expect(await results()).toEqual({ a: "TERM_HOLDER_STOPPED", b: "resume" });
  });

  it("[R6] 중단된 뒤 — 우리가 닫은 줄만 저절로 연다 · 닫았는지 모르는 줄은 «다시 열기»로 남고, 누르면 열린다", async () => {
    const { one, kept, commands } = desk(await put({ sessions: [row("ours"), row("gone", { closed: undefined })] }), () => "open");
    await one.start();
    expect(await results()).toEqual({ ours: "resume", gone: "TERM_RESTART_NOT_CLOSED" });
    expect(commands).toEqual([["claude", "--resume", "ours"]]);
    expect(kept).toEqual(["gone"]);
    expect(await one.retry("R2")).toBe(1);
    await vi.waitFor(async () => expect((await saved()).phase).toBe("done"));
    expect(await results()).toEqual({ ours: "resume", gone: "resume" });
  });

  it("[R7] PC 에서 복원한 것은 닫은 세션의 번호로 짝짓는다 — 이름이 같은 다른 줄의 실패를 지우지 않는다", async () => {
    const book = await put({ phase: "done", sessions: [row("a", { result: { opened: "new-1", as: "resume" } }), row("a", { instance: "old-2", result: { failed: "TERM_NAME_TAKEN" } })] });
    const { one } = desk(book, () => "open");
    await one.restored("new-1", "again-1");
    expect((await saved()).sessions.map((entry) => entry.result)).toEqual([{ opened: "new-1", as: "resume" }, { failed: "TERM_NAME_TAKEN" }]);
    await one.restored("old-2", "again-2");
    expect((await saved()).sessions[1]!.result).toEqual({ opened: "again-2", as: "resume" });
  });

  it("[R15] 두 줄의 복원이 겹쳐도 둘 다 남는다", async () => {
    const { one } = desk(await put({ phase: "done", sessions: [row("a", { result: { failed: "X" } }), row("b", { result: { failed: "X" } })] }), () => "open");
    await Promise.all([one.restored("old-a", "new-a"), one.restored("old-b", "new-b")]);
    expect((await saved()).sessions.map((entry) => entry.result)).toEqual([{ opened: "new-a", as: "resume" }, { opened: "new-b", as: "resume" }]);
  });

  it("[20] 같은 이름이 둘이어도 한 줄의 결과가 다른 줄로 가지 않는다", async () => {
    const book = await put({ sessions: [row("a"), row("a", { instance: "old-2" })] });
    const { one } = desk(book, (_command, { instance }) => instance === "old-2" ? new TermError("TERM_NAME_TAKEN", "x") : "open");
    await one.start();
    expect((await saved()).sessions.map((entry) => entry.result)).toEqual([{ opened: "new-1", as: "resume" }, { failed: "TERM_NAME_TAKEN" }]);
  });
});

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processAccountFolders, processFolder, processWords, type ForegroundProbe } from "../src/core/os/launch";
import type { ListedSession } from "../src/core/term/protocol";
import { directTool, frontTool, OPTIONS_UNCLEAR, planRestart, toolOptions, withoutTool, type RestartProbe } from "../src/core/term/restartPlan";

/** «모든 세션 다시 시작»에서 무엇으로 다시 열지 — 대화 번호 찾기와 다시 열 명령. 프로세스에서 읽는 것만 대역, 도구의 자료 폴더는 진짜 파일. */
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const START = Date.parse("2026-12-26T09:00:00Z");
let home = "";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "arplan-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const row = (pid: number, ppid: number, pgid: number, tpgid: number, exe: string) => ({ pid, ppid, pgid, tpgid, exe, started: "s", startedBy: START + 1000 });
/** 도구를 바로 띄운 세션의 프로세스 표. */
const direct = (pid: number, exe: string): ForegroundProbe => ({ ok: true, rows: [row(pid, 1, pid, pid, exe)] });
/** 셸(pid)에서 띄운 도구(pid + 1). */
const inShell = (pid: number, exe: string): ForegroundProbe => ({ ok: true, rows: [row(pid, 1, pid, pid + 1, "-zsh"), row(pid + 1, pid, pid + 1, pid + 1, exe)] });

const session = (over: Partial<ListedSession>): ListedSession => ({ name: "s", pid: 100, clients: 0, cols: 120, rows: 40, cwd: "/work", command: ["claude"], instance: `i-${over.pid ?? 100}`,
  createdAt: new Date(START).toISOString(), agentState: "idle", ...over });

function probe(over: Partial<RestartProbe> & { tables?: Record<number, ForegroundProbe>; open?: Record<number, string[]> }): RestartProbe {
  return { home, env: { SHELL: "/bin/zsh" }, foreground: async (pid) => over.tables?.[pid] ?? { ok: false, reason: "no table" }, words: async () => undefined, account: async () => undefined,
    files: async (pid) => over.open?.[pid] ?? [], folder: async () => "/work", ...over };
}

async function file(path: string, text: string, at?: number): Promise<string> {
  const full = join(home, path);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, text);
  if (at !== undefined) await utimes(full, new Date(at), new Date(at));
  return full;
}

const claudeNow = (pid: number, id: string, startedAt = START + 500, folder = ".claude") => file(`${folder}/sessions/${pid}.json`, JSON.stringify({ pid, sessionId: id, startedAt }));
const claudeTalk = (id: string, folder = ".claude") => file(`${folder}/projects/-work/${id}.jsonl`, "{}\n");
const rollout = (id: string, meta: object = {}, changed = START + 5000, folder = ".codex") =>
  file(`${folder}/sessions/2026/12/26/rollout-2026-12-26T18-00-00-${id}.jsonl`,
    `${JSON.stringify({ type: "session_meta", payload: { id, cwd: "/work", timestamp: new Date(START + 800).toISOString(), source: "cli", base_instructions: "가".repeat(40_000), ...meta } })}\n{}\n`, changed);

const plan = async (one: ListedSession, given: RestartProbe) => {
  const [entry] = await planRestart([one], given);
  return { command: entry!.command, how: entry!.how, list: entry!.reopen.list };
};

describe("Claude — 지금 대화 번호", () => {
  const at = { tables: { 100: direct(100, "claude") } };

  it("프로세스가 적어 둔 번호로 · 옵션은 그대로 · 첫 질문은 뺀다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({ command: ["claude", "--resume", B, "--permission-mode", "plan", "--disallowedTools", "Bash", "Edit", "--model", "opus", "고쳐 줘"] }), probe(at))).toEqual({
      command: ["claude", "--resume", A, "--permission-mode", "plan", "--disallowedTools", "Bash", "Edit", "--model", "opus"], how: "resume",
      list: ["claude", "--resume", "--permission-mode", "plan", "--disallowedTools", "Bash", "Edit", "--model", "opus"] });
  });

  it("번호는 있는데 말을 건 적이 없으면 새로 · 이어 열고 말을 안 걸었으면 청한 그 대화", async () => {
    await claudeNow(100, A);
    expect(await plan(session({ command: ["claude", "--effort", "high"] }), probe(at))).toEqual({ command: ["claude", "--effort", "high"], how: "fresh", list: undefined });
    await claudeTalk(B);
    expect(await plan(session({ command: ["claude", "--resume", B] }), probe(at))).toMatchObject({ command: ["claude", "--resume", B], how: "resume" });
  });

  it("번호를 모르면 새로 열지 않고 대화 목록 — 기록 없음 · 앞서 같은 pid 를 쓰던 프로세스의 기록 · 깨진 기록", async () => {
    const list = { command: ["claude", "--resume"], how: "list" };
    expect(await plan(session({}), probe(at))).toMatchObject(list);
    await claudeTalk(A);
    await claudeNow(100, A, START - 60_000);
    expect(await plan(session({}), probe(at))).toMatchObject(list);
    await file(".claude/sessions/100.json", "{");
    expect(await plan(session({}), probe(at))).toMatchObject(list);
  });

  it("다른 계정 폴더의 Claude 는 그 폴더에서 찾고 그 폴더로 다시 연다 · 못 읽었으면 기록하지 않는다", async () => {
    const folder = join(home, "other");
    await claudeNow(100, A, undefined, "other");
    await claudeTalk(A, "other");
    const account = { CLAUDE_CONFIG_DIR: folder, CODEX_HOME: null };
    const [entry] = await planRestart([session({})], probe({ ...at, account: async () => account }));
    expect(entry).toMatchObject({ how: "resume", reopen: { account } });
    expect((await planRestart([session({})], probe(at)))[0]!.reopen).not.toHaveProperty("account");
  });

  it("앞을 볼 수 없는 곳(Windows)에서도 세션 프로세스의 기록으로 찾는다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({}), probe({}))).toMatchObject({ how: "resume" });
  });
});

describe("Codex — 지금 대화 번호", () => {
  const at = { tables: { 100: direct(100, "/opt/codex"), 200: direct(200, "/opt/codex") } };
  const codex = (over: Partial<ListedSession> = {}) => session({ command: ["codex", "-s", "read-only"], ...over });

  it("연 대화 파일이 하나면 그것", async () => {
    const path = await rollout(A, { cwd: "/elsewhere" });
    expect(await plan(codex(), probe({ ...at, open: { 100: ["/dev/null", path] } }))).toEqual({ command: ["codex", "resume", A, "-s", "read-only"], how: "resume",
      list: ["codex", "resume", "-s", "read-only"] });
  });

  it("안 열어 뒀으면 — 뜬 뒤에 바뀐 같은 폴더의 사람 대화가 하나일 때만 · 그 밖은 목록", async () => {
    await rollout(A);
    await rollout(B, { source: "exec" });
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "resume", command: ["codex", "resume", A, "-s", "read-only"] });
    await rollout(B);
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "list", command: ["codex", "resume", "-s", "read-only"] });
  });

  it("쓰기 잠금을 쥐었으면 그 번호 — 대화 파일이 없으면 아직 말을 안 건 것(같은 폴더의 다른 대화와 섞이지 않는다)", async () => {
    await rollout(A);
    const lock = (id: string) => ({ ...at, open: { 100: [`/h/.codex/thread-writer-locks/${id}.lock`] } });
    expect(await plan(codex(), probe(lock(A)))).toMatchObject({ how: "resume", command: ["codex", "resume", A, "-s", "read-only"] });
    expect(await plan(codex(), probe(lock(B)))).toMatchObject({ how: "fresh" });
    expect(await plan(codex({ command: ["codex", "resume", B] }), probe(lock(B)))).toMatchObject({ how: "list" });
  });

  it("공용 서버를 거친 화면의 대화(source 가 vscode)도 사람 대화다 · 하위 에이전트의 것은 아니다 · -C 로 옮긴 폴더에서 찾는다", async () => {
    await rollout(A, { source: "vscode" });
    await rollout(B, { source: { subagent: {} } });
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "resume", command: ["codex", "resume", A, "-s", "read-only"] });
    // 그 서버가 대화를 잠시 더 쥔다 — 서버 밖에서 열지 않게 표시한다. 스스로 쥔 것과 새로 여는 것에는 없다.
    const shared = async (id: number[], given: RestartProbe) => (await planRestart(id.map((pid) => codex({ pid })), given)).map((entry) => entry.reopen.shared);
    expect(await shared([100], probe(at))).toEqual([true]);
    expect(await shared([100], probe({ ...at, open: { 100: [`/h/.codex/thread-writer-locks/${A}.lock`] } }))).toEqual([undefined]);
    expect(await shared([100], probe({ ...at, open: { 100: [`/h/.codex/thread-writer-locks/${B.replace("b", "c")}.lock`] } }))).toEqual([undefined]);
    await rollout(A, { cwd: "/work/sub" });
    expect(await plan(codex({ command: ["codex", "-C", "sub"] }), probe(at))).toMatchObject({ how: "resume", command: ["codex", "resume", A, "-C", "sub"] });
  });

  it("같은 폴더에 공용 서버의 Codex 가 여럿 — 시작 시각으로 주인을 가린다 · 말을 안 건 것이 남의 대화를 잡지 않는다 · 안에서 새 대화를 열었거나 비슷한 때 떴으면 목록", async () => {
    const later = 60_000;
    const began = (id: string, after: number) => rollout(id, { source: "vscode", timestamp: new Date(START + after).toISOString() }, START + 90_000);
    const tables = { 100: direct(100, "codex"), 200: { ok: true as const, rows: [{ ...row(200, 1, 200, 200, "codex"), startedBy: START + later + 1000 }] } };
    const both = async (second: Partial<ListedSession> = {}) => (await planRestart([codex(), codex({ name: "t", pid: 200, ...second })], probe({ tables })))
      .map(({ how, command }) => [how, command!.find((word) => word === A || word === B)]);
    await began(B, later + 1200);
    expect(await both(), "첫째는 말을 안 걸었다").toEqual([["fresh", undefined], ["resume", B]]);
    await began(A, 1200);
    expect(await both()).toEqual([["resume", A], ["resume", B]]);
    expect(await both({ command: ["codex", "resume", B] }), "이어 연 것은 청한 번호로").toEqual([["resume", A], ["resume", B]]);
    await began("cccccccc-3333-4333-8333-333333333333", 30_000);
    expect(await both(), "주인 모를 대화가 하나 더").toEqual([["list", undefined], ["list", undefined]]);
    await rm(join(home, ".codex"), { recursive: true });
    await began(A, 30_000);
    expect(await both(), "이 터미널 밖의 것").toEqual([["list", undefined], ["list", undefined]]);
    await began(A, 2500);
    tables[200].rows[0]!.startedBy = START + 2000;
    expect(await both(), "비슷한 때").toEqual([["list", undefined], ["list", undefined]]);
  });

  it("같은 폴더에 둘이어도 하나가 자기 파일을 열어 뒀으면 나머지도 정해진다", async () => {
    const path = await rollout(A);
    await rollout(B);
    const entries = await planRestart([codex(), codex({ name: "t", pid: 200 })], probe({ ...at, open: { 100: [path] } }));
    expect(entries.map((entry) => entry.command![2])).toEqual([A, B]);
  });

  it("뜬 뒤에 바뀐 대화가 없으면 아직 말을 안 건 것 — 새로 · 이어 연 것이면 청한 그 대화", async () => {
    await rollout(A, {}, START - 60_000);
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "fresh", command: ["codex", "-s", "read-only"] });
    expect(await plan(codex({ command: ["codex", "resume", A] }), probe(at))).toMatchObject({ how: "resume", command: ["codex", "resume", A] });
    expect(await plan(codex({ command: ["codex", "resume", B] }), probe(at))).toMatchObject({ how: "list" });
    // 목록에서 골라 이어 연 것은 번호를 모른다 — «아직 말을 안 건 것»이 아니다.
    expect(await plan(codex({ command: ["codex", "resume", "-s", "read-only"] }), probe(at))).toMatchObject({ how: "list", command: ["codex", "resume", "-s", "read-only"] });
  });

  it("먼저 시작한 대화 하나만 바뀌었으면 — 청한 번호와 같을 때만 믿는다", async () => {
    await rollout(A, { timestamp: new Date(START - 3_600_000).toISOString() });
    expect(await plan(codex(), probe(at))).toMatchObject({ how: "list" });
    expect(await plan(codex({ command: ["codex", "resume", A] }), probe(at))).toMatchObject({ how: "resume" });
  });

  it("연 파일을 못 보면 목록", async () => {
    await rollout(A);
    expect(await plan(codex(), probe({ ...at, files: async () => undefined }))).toMatchObject({ how: "list" });
  });
});

describe("agy · 셸 · 그 밖의 명령", () => {
  const lock = (id: string) => `/u/.gemini/antigravity-cli/presence/${id}.lock`;

  it("agy — 연 대화가 하나면 그것 · 없거나 여럿이면 대화 목록 화면 · 목록이 못 받는 제한이 있으면 열지 않는다", async () => {
    const agy = session({ command: ["agy", "--dangerously-skip-permissions", "--model", "m"] });
    const at = { tables: { 100: direct(100, "/opt/agy") } };
    expect(await plan(agy, probe({ ...at, open: { 100: [lock(A)] } }))).toEqual({ command: ["agy", "--conversation", A, "--dangerously-skip-permissions", "--model", "m"], how: "resume",
      list: ["agy", "agentview"] });
    for (const open of [[], [lock(A), lock(B)]]) expect(await plan(agy, probe({ ...at, open: { 100: open } }))).toMatchObject({ command: ["agy", "agentview"], how: "list" });
    const limited = session({ command: ["agy", "--sandbox"] });
    expect(await plan(limited, probe({ ...at, open: { 100: [lock(A)] } }))).toEqual({ command: ["agy", "--conversation", A, "--sandbox"], how: "resume", list: undefined });
    expect((await planRestart([limited], probe(at)))[0]).toMatchObject({ command: null, failed: OPTIONS_UNCLEAR });
  });

  it("셸에서 띄운 도구 — 그 대화로 열고 끝나면 셸로 · 제한은 남고, 질문에 적힌 옵션은 읽지 않는다", async () => {
    await claudeNow(101, A);
    await claudeTalk(A);
    const words = async (): Promise<string[]> => ["claude", "왜 --dangerously-skip-permissions 가", "--disallowedTools", "Bash(git *)"];
    expect(await plan(session({ command: null }), probe({ tables: { 100: inShell(100, "claude") }, words }))).toMatchObject({ how: "resume",
      command: ["/bin/zsh", "-lic", `claude --resume ${A} --disallowedTools 'Bash(git *)'; exec /bin/zsh -l`] });
  });

  it("셸에서 폴더를 옮긴 뒤 띄운 도구 — 그 폴더에서 찾고 그 폴더에서 다시 연다 · 폴더를 못 보면 열지 않는다", async () => {
    await rollout(A, { cwd: "/moved" });
    const at = { tables: { 100: inShell(100, "/opt/codex") }, words: async () => ["codex"] };
    expect((await planRestart([session({ command: null })], probe({ ...at, folder: async () => "/moved" })))[0]).toMatchObject({ how: "resume", cwd: "/moved" });
    expect((await planRestart([session({ command: null })], probe({ ...at, folder: async () => undefined })))[0]).toMatchObject({ command: null, cwd: "/work", failed: OPTIONS_UNCLEAR });
  });

  it("로그인 셸 한 줄로 연 도구(웹의 기본 Agent) — 같은 셸 모양 그대로", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    expect(await plan(session({ command: ["/bin/zsh", "-lc", "claude"] }), probe({ tables: { 100: direct(100, "claude") } }))).toMatchObject({ command: ["/bin/zsh", "-lc", `claude --resume ${A}`] });
  });

  it("작업자 — 제품이 따로 붙인 권한을 도는 프로세스에서 읽는다 · 못 읽으면 열지 않는다 · 총괄 관계는 옮기지 않는다", async () => {
    await claudeNow(100, A);
    await claudeTalk(A);
    const words = async (): Promise<string[]> => ["claude", "--session-id", A, "--permission-mode", "bypassPermissions", "--mcp-config", '{"mcpServers":{"ainecto_mail_1":{}}}', "--allowedTools",
      "mcp__ainecto_mail_1__mail_exchange"];
    const worker = session({ role: "sub", parentInstance: B });
    const at = { tables: { 100: direct(100, "claude") } };
    const [entry] = await planRestart([worker], probe({ ...at, words }));
    expect(entry).toMatchObject({ command: ["claude", "--resume", A, "--permission-mode", "bypassPermissions"], reopen: { cols: 120, rows: 40 } });
    expect(entry!.reopen).not.toHaveProperty("main");
    expect((await planRestart([worker], probe(at)))[0]).toMatchObject({ command: null, how: "command", failed: OPTIONS_UNCLEAR });
  });

  it("도구가 아닌 것 — 셸은 셸로, 명령은 그 명령으로 · 도구 이름이 든 셸 줄은 다시 돌리지 않는다", async () => {
    expect(await plan(session({ command: null }), probe({ tables: { 100: direct(100, "-zsh") } }))).toMatchObject({ command: null, how: "command" });
    expect(withoutTool(["npm", "run", "dev"])).toEqual(["npm", "run", "dev"]);
    expect(withoutTool(["/bin/zsh", "-lc", "npm test && echo ok"])).toEqual(["/bin/zsh", "-lc", "npm test && echo ok"]);
    expect(withoutTool(["/bin/zsh", "-lic", `claude --resume ${A}; exec /bin/zsh -l`])).toBeNull();
  });
});

describe("읽기 — 순수 함수", () => {
  it("toolOptions — 대화 고르기·첫 질문·제품이 붙인 것은 빼고 옵션은 그대로 · `--` 뒤는 질문이다", () => {
    expect(toolOptions("codex", ["-s", "read-only", "resume", "--no-daemon", "-c", "mcp_servers.ainecto_mail_1.command=\"x\"", A, "-c", "a=\"b c\"", "-i", "x.png", "y.png", "--", "-s", "x"]))
      .toEqual({ options: ["-s", "read-only", "-c", "a=\"b c\""], asked: A });
    expect(toolOptions("claude", [`--resume=${A}`, "--fork-session", "--tools", "", "--settings={\"a\": 1}", "--append-system-prompt", "- 짧게", "해 줘"]))
      .toEqual({ options: ["--tools", "", "--settings={\"a\": 1}", "--append-system-prompt", "- 짧게"], asked: A });
    expect(toolOptions("claude", ["-r", "보고서 정리"])).toEqual({ options: [], asked: null });
    expect(toolOptions("agy", ["--no-server", "--conversation", A, "--mode", "plan", "-i", "--sandbox"])).toEqual({ options: ["--mode", "plan"], asked: A });
  });

  it("toolOptions — 세 도구의 제한 옵션이 하나도 빠지지 않는다", () => {
    const limits: [Parameters<typeof toolOptions>[0], string[]][] = [
      ["claude", ["--permission-mode", "plan", "--disallowed-tools", "Bash", "WebFetch", "--allowedTools", "Read", "--tools", "Read,Grep", "--restricted", "--strict-mcp-config", "--mcp-config", "a.json",
        "--settings", "s.json", "--setting-sources", "project", "--add-dir", "../a", "../b", "--safe-mode"]],
      ["codex", ["-s", "read-only", "-a", "on-request", "-c", "sandbox_mode=\"read-only\"", "-p", "careful", "--disable", "shell", "--add-dir", "../a", "-C", "sub"]],
      ["agy", ["--mode", "plan", "--sandbox", "--settings", "s.json", "--add-dir", "../a"]],
    ];
    for (const [tool, words] of limits) expect(toolOptions(tool, [...words, "--", "질문"])).toEqual({ options: words });
  });

  it("toolOptions — 모르는 옵션은 그대로 넘기고, 뒤의 글이 값인지 질문인지 모르거나 다른 자리에서 새로 시작하는 것이면 열지 않는다", () => {
    expect(toolOptions("claude", ["--new-limit", "--other=1", "--model", "opus"])).toEqual({ options: ["--new-limit", "--other=1", "--model", "opus"] });
    expect(toolOptions("claude", ["--new-limit", "Bash"])).toBeUndefined();
    expect(toolOptions("claude", ["--worktree"])).toBeUndefined();
    expect(toolOptions("codex", ["--worktree", "-s", "read-only"])).toBeUndefined();
  });

  it("directTool — 따옴표·연산자가 든 셸 줄은 바로 띄운 것으로 보지 않는다", () => {
    expect(directTool(["/usr/local/bin/claude", "x"])?.tool).toBe("claude");
    expect(directTool(["cmd.exe", "/d", "/s", "/c", "codex -m gpt"])).toMatchObject({ tool: "codex", words: ["-m", "gpt"] });
    for (const line of ["claude 'fix it'", "claude; ls", "cd x && claude"]) expect(directTool(["/bin/zsh", "-lc", line])).toBeUndefined();
    expect(directTool(null)).toBeUndefined();
  });

  it("frontTool — npm 으로 깐 Codex(node 껍데기)는 본체까지 · 다른 node 프로그램은 도구가 아니다", () => {
    const rows = [row(100, 1, 100, 100, "/usr/bin/node"), row(101, 100, 100, 100, "/x/codex")];
    expect(frontTool({ ok: true, rows }, 100)).toMatchObject({ tool: "codex", processes: [{ pid: 100 }, { pid: 101 }] });
    expect(frontTool({ ok: true, rows: rows.slice(0, 1) }, 100)).toBeUndefined();
  });

  it.runIf(process.platform !== "win32")("도는 프로세스의 낱말과 계정 폴더 — 공백·빈 낱말까지 그대로 · 다른 환경 값은 오지 않는다", async () => {
    const words = ["-e", "console.log('up'); setInterval(() => undefined, 1000)", "--", "왜 --model x", "", "CODEX_HOME=/in/words"];
    const child = spawn(process.execPath, words, { cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: "/a/my dir", OTHER: "1" }, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await once(child.stdout, "data");
      expect((await processWords(child.pid!, 5000))!.slice(1)).toEqual(words);
      expect(await processAccountFolders(child.pid!, 5000)).toEqual({ CLAUDE_CONFIG_DIR: "/a/my dir", CODEX_HOME: null });
      expect(await processFolder(child.pid!, 5000)).toBe(await realpath(home));
    } finally {
      child.kill("SIGKILL");
    }
  });
});

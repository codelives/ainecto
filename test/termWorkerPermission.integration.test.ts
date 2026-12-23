import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT, agentFile, call, coordinator, FULL_WAIT, handleAll, inside, LONG, quote, rig, sessions, tool, typed, until, useAgentRig, useTermRig, VERIFIED } from "./termRig";

/**
 * 작업자의 권한(Ryan 12-23 «웹, 세션 모두 모두허용으로») — 적지 않으면 «모두 허용», `--permission <웹의 방식 이름>` 으로 고른다. 진짜 CLI·바깥·holder·PTY,
 * 도구 자리만 대역(fakeTermAgent). 진짜 도구를 «모두 허용»으로 띄우지 않는다 — 여기서 보는 것은 실행 인자다.
 */
useTermRig();
useAgentRig();

const FULL = { claude: ["--permission-mode", "bypassPermissions"], codex: ["--dangerously-bypass-approvals-and-sandbox"], agy: ["--dangerously-skip-permissions"] } as const;
type Tool = keyof typeof FULL;
/** 띄울 때마다의 실행 인자. */
const runs = (name: string): string[][] => (existsSync(agentFile(name, "args")) ? readFileSync(agentFile(name, "args"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]) : []);
/** 권한 인자만 — 대화 번호·우편 도구 인자는 뺀다. */
const permissionOf = (args: string[]): string[] => args.flatMap((arg, index) => (["--permission-mode", "--mode", "-s", "-a"].includes(arg) ? [arg, args[index + 1]!] : arg.startsWith("--dangerously") ? [arg] : []));

describe.runIf(VERIFIED)("작업자의 권한", () => {
  let lead: string;
  const start = (name: string, agent: Tool, extra: string[] = [], task: string = randomUUID(), limitMs?: number) =>
    inside("lead", ["term", "new", name, "--parent", lead, "--task", task, ...extra, "--", agent], "일", undefined, limitMs);
  beforeEach(async () => {
    lead = await coordinator();
  });

  it("적지 않으면 세 도구 모두 «모두 허용» · mine 이면 권한 인자 0 · 그 밖은 웹의 방식 그대로 · 결과에 연 권한이 있다", async () => {
    for (const agent of ["claude", "codex", "agy"] as const) {
      const made = await start(`full-${agent}`, agent);
      expect(made, agent).toMatchObject({ code: 0, out: { data: { permission: agent === "codex" ? "fullAccess" : "bypassPermissions", dispatch: { state: "submitted" } } } });
      expect(permissionOf(runs(`full-${agent}`)[0]!), agent).toEqual(FULL[agent]);
      expect(await start(`mine-${agent}`, agent, ["--permission", "mine"]), agent).toMatchObject({ code: 0, out: { data: { permission: "mine" } } });
      expect(permissionOf(runs(`mine-${agent}`)[0]!), agent).toEqual([]);
    }
    expect(await start("ro", "codex", ["--permission", "readOnly"])).toMatchObject({ code: 0, out: { data: { permission: "readOnly" } } });
    expect(permissionOf(runs("ro")[0]!)).toEqual(["-s", "read-only", "-a", "on-request"]);
    expect(await start("no", "codex", ["--permission", "bypassPermissions"])).toMatchObject({ code: 1, err: { error: { code: "TERM_USAGE", message: expect.stringContaining("fullAccess") } } });
    expect((await sessions()).some((row) => row.name === "no")).toBe(false);
  }, LONG * 2);

  it("도움말에 --dangerously-skip-permissions 가 없는 agy — 지금처럼 자기 설정으로 열고 그렇게 알린다", async () => {
    writeFileSync(join(rig.home, "bin", "agy"), `#!/bin/sh\n[ "$1" = --help ] && { echo "  --no-server   Run with an embedded language server" >&2; exit 0; }\n`
      + `exec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
    expect(await start("w", "agy")).toMatchObject({ code: 0, out: { data: { permission: "mine", dispatch: { state: "submitted" } } } });
    expect(runs("w")).toEqual([["--no-server"]]);
  }, LONG);

  it("닫힌 작업자를 다시 열 때 처음 고른 권한을 이어 쓴다 — 적지 않은 것도 고른 것도", async () => {
    for (const [name, extra, expected] of [["full", [], FULL.claude], ["plan", ["--permission", "plan"], ["--permission-mode", "plan"]]] as const) {
      const taskId = randomUUID();
      const made = await start(name, "claude", [...extra], taskId);
      const attemptId = made.out.data.attemptId as string;
      expect(await tool(name, { action: "send", seq: 1, type: "done", attemptId, outcome: "succeeded", result: "끝", evidence: "근거" }, true)).toMatchObject({ status: "stored" });
      await handleAll();
      await until(async () => !(await sessions()).some((row) => row.name === name), `${name} closed`);
      await until(async () => (await call("lead", { op: "worker-continue", taskId, attemptId, brief: "이어서" })).ok, `${name} reopened`);
      expect(runs(name).map(permissionOf), name).toEqual([expected, expected]);
      expect(runs(name)[1]![0]).toBe("--resume");
    }
  }, LONG * 3);

  it("도구가 먼저 묻는 창(권한 확인 없이 돌아도 되나)이 뜨면 아무것도 누르지 않고 notSent 와 까닭을 알린다", async () => {
    writeFileSync(join(rig.home, "bin", "claude"), `#!/bin/sh\nprintf 'WARNING: Claude Code running in Bypass Permissions mode\\n\\n> 1. No, exit\\n  2. Yes, I accept\\n'\nexec cat > "$HOME/asked.in"\n`);
    expect(await start("w", "claude", [], undefined, FULL_WAIT)).toMatchObject({ code: 0, out: { data: { permission: "bypassPermissions", dispatch: { state: "notSent", code: expect.any(String) } } } });
    expect(readFileSync(join(rig.home, "asked.in"), "utf8")).toBe("");
    expect(typed("w")).toBe("");
  }, LONG);
});

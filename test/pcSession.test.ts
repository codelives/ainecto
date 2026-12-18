import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAinectoCli } from "../src/adapters/cli/ainectoCli";
import {
  daemonPlan,
  npxCliCommand,
  pcAction,
  pcOutcome,
  PC_OUTCOME_PATTERN,
  pcReadyDeadlineMs,
  pcRunArgs,
  pcStatusView,
  pcStopDeadlineMs,
  pcVersionLabel,
  remoteOffByWeb,
  runningPcs,
} from "../src/core/pc/pcSession";
import { HOLDER_TALK } from "../src/core/term/holderTalk";
import { REMOTE_OFF_BY_WEB_LINE, REMOTE_STATE_PREFIX } from "../src/core/term/remote";
import { agentMissing, lastServeStop } from "../src/core/agent/log";
import { AGENT_MISSING_LINE } from "../src/core/agent/serve";

const pcCommand = (spec: string) => ["npx", "-y", "--package", spec, "ainecto", "pc", "run", "--env", "dev"];

describe("이 PC 연결 — 순수 함수", () => {
  it("Agent 없이 다리만 — 다리 연결 줄도 «연결됨» · Agent 없음 줄이 있으면 그것까지 알린다", () => {
    expect(pcOutcome([`${REMOTE_STATE_PREFIX}on — 2 session(s) from mac are listed`])).toEqual({ kind: "connected" });
    expect(pcOutcome([AGENT_MISSING_LINE, `${REMOTE_STATE_PREFIX}on — 0 session(s)`])).toEqual({ kind: "connected", agentMissing: true });
    expect(pcOutcome([AGENT_MISSING_LINE])).toBeUndefined();
  });

  it("status — 지금 도는 pc 에 Agent 가 없으면 그 한 줄 · agent.log 의 «마지막» serve 기록으로 본다", () => {
    const line = (event: string, reason?: string) => JSON.stringify({ ts: "2026-11-17T00:00:00Z", event, ...(reason ? { reason } : {}) });
    expect(agentMissing([line("serve_start"), line("serve_stop", "no_agents")].join("\n"))).toBe(true);
    expect(agentMissing([line("serve_stop", "no_agents"), line("serve_start")].join("\n"))).toBe(false);
    expect(agentMissing("")).toBe(false);
    const sessions = [{ name: "ainecto-pc", cwd: "/h", command: pcCommand("@ainecto/mcp@1.0.0") }];
    expect(pcStatusView({ sessions, approval: undefined, agentLog: "l", termProblem: undefined, agentMissing: true }).agent)
      .toBe(AGENT_MISSING_LINE);
    expect(pcStatusView({ sessions, approval: undefined, agentLog: "l", termProblem: undefined, agentMissing: false }).agent).toBeUndefined();
  });

  it("원격이 웹에서 꺼졌나 — pc 화면의 «마지막» 원격 상태 줄로(다시 켜진 뒤면 아니다)", () => {
    expect(remoteOffByWeb([`${REMOTE_STATE_PREFIX}on — 2 session(s)`, `${REMOTE_OFF_BY_WEB_LINE} Run it again.`])).toBe(true);
    expect(remoteOffByWeb([`${REMOTE_OFF_BY_WEB_LINE} Run it again.`, `${REMOTE_STATE_PREFIX}on.`])).toBe(false);
    expect(remoteOffByWeb(["Connected to AiNecto as h."])).toBe(false);
  });

  it("세션 명령 — 이 판으로 고정한 npx --package 의 ainecto 실행 파일(주 이름의 기본 실행 파일은 MCP 브리지다) · 플래그 그대로", () => {
    expect(npxCliCommand(pcRunArgs({ env: "dev" }), "0.14.0")).toEqual(pcCommand("@ainecto/mcp@0.14.0"));
    expect(npxCliCommand(pcRunArgs({ endpoint: "https://x.test/mcp" }), "dev"))
      .toEqual(["npx", "-y", "--package", "@ainecto/mcp", "ainecto", "pc", "run", "--endpoint", "https://x.test/mcp"]);
  });

  // ★기준 바뀜(장부 CLI 단위 · 설계 term-ledger-cli-unit-prep 2-1 · 재리뷰 r3 P0-1) — 예전 기대는 «이름이 아니라 명령으로»였다.
  //   그 규칙은 이름이 다른 사용자 작업(`node … pc run`)도 PC 연결로 세어 stopPc 가 끄게 했다. `pc run` 과 이름 ainecto-pc 는 같은 커밋
  //   (717024b)에서 함께 생겨, 낸 판의 PC 연결 세션은 모두 그 이름이다 — 둘 다 요구해도 놓치는 진짜 연결이 없다.
  it("도는 것은 종류로 찾는다 — kind 칸 · 없으면(옛 CLI) 이름 ainecto-pc + 명령 pc run 둘 다 · 판은 --package 값", () => {
    const found = runningPcs([
      { name: "ainecto-pc", cwd: "/w", command: pcCommand("@ainecto/mcp@0.14.0") },
      { name: "whatever", cwd: "/v", command: pcCommand("@ainecto/mcp@0.14.0") },
      { name: "ainecto-pc-x", cwd: "/x", command: null },
      { name: "shell", cwd: "/y", command: ["zsh", "-lc", "echo pc run"] },
      { name: "stamped", cwd: "/z", command: ["/usr/bin/node", "-e", "…", "pc", "run"], kind: "pc-bridge" },
    ]);
    expect(found).toEqual([
      { session: "ainecto-pc", cwd: "/w", packageSpec: "@ainecto/mcp@0.14.0" },
      { session: "stamped", cwd: "/z" },
    ]);
    expect(found.map(pcVersionLabel)).toEqual(["0.14.0", "unpinned"]);
  });

  it("시작 판정 — 없음 start · 같은 판 하나 already · 옛 판·고정 안 됨·여러 개 replace · dev 끼리는 already", () => {
    const at = (spec?: string) => ({ session: "ainecto-pc", cwd: "/w", ...(spec ? { packageSpec: spec } : {}) });
    expect(pcAction([], "0.14.0")).toEqual({ kind: "start" });
    expect(pcAction([at("@ainecto/mcp@0.14.0")], "0.14.0")).toEqual({ kind: "already", pc: at("@ainecto/mcp@0.14.0") });
    expect(pcAction([at("@ainecto/mcp@0.13.1")], "0.14.0").kind).toBe("replace");
    expect(pcAction([at()], "0.14.0").kind).toBe("replace");
    expect(pcAction([at("@ainecto/mcp@0.14.0"), at("@ainecto/mcp@0.14.0")], "0.14.0").kind).toBe("replace");
    expect(pcAction([at("@ainecto/mcp")], "dev").kind).toBe("already");
  });

  it("연결 기다림 = 기존 기한의 합(Agent 준비 확인 + open + 401 갱신 뒤 한 번 더 — B1×3) · 화면 줄 → 연결됨/실패/모름", () => {
    expect(pcReadyDeadlineMs()).toBe(10_000 * 3);
    expect(pcOutcome(["npx: installing", "Connected to AiNecto as mac. Requests to «My agent» …"])).toEqual({ kind: "connected" });
    expect(pcOutcome(["AiNecto lost this connection (it may have restarted); connected again."])).toEqual({ kind: "connected" });
    expect(pcOutcome(["Error: Unknown command \"pc\"."])).toEqual({ kind: "failed", line: "Error: Unknown command \"pc\"." });
    expect(pcOutcome(["Claude Code: runs on your subscription login"])).toBeUndefined();
    expect(PC_OUTCOME_PATTERN.test("Connected to AiNecto as mac.")).toBe(true);
    expect(PC_OUTCOME_PATTERN.test("Error: x")).toBe(true);
    expect(PC_OUTCOME_PATTERN.test("  Connected to AiNecto as mac.")).toBe(false);
  });

  it("끄기 기다림 = 기존 기한의 합(Agent 멈추기 B6×4 + 서버 close 호출 B1·원격 C10 중 큰 것) — 새 숫자 0", () => {
    expect(pcStopDeadlineMs()).toBe(5_000 * 4 + 10_000);
  });

  it("status 칸 — 연결·판·폴더 · 동의·원격 허용 · 터미널 세션(연결 세션은 뺀다) · term 못 쓰는 기기", () => {
    const sessions = [
      { name: "ainecto-pc", cwd: "/w", command: pcCommand("@ainecto/mcp@0.14.0") },
      { name: "work", cwd: "/w", command: null },
    ];
    expect(pcStatusView({ sessions, approval: { consentedAt: "t", remoteTerminal: false }, agentLog: "/h/agent.log", termProblem: undefined })).toEqual({
      connected: true, session: "ainecto-pc", folder: "/w", version: "0.14.0", log: "/h/agent.log",
      approved: true, remoteTerminal: "blocked", terminalSessions: ["work"],
    });
    expect(pcStatusView({ sessions: [], approval: undefined, agentLog: "l", termProblem: undefined }))
      .toEqual({ connected: false, approved: false, terminalSessions: [] });
    // 연결이 없으면 마지막으로 끊긴 사유 — 다른 PC 가 가져갔으면 풀어 쓴다.
    expect(pcStatusView({ sessions: [], approval: undefined, agentLog: "l", termProblem: undefined, lastStop: { at: "t", reason: "replaced" } }).lastStop)
      .toEqual({ at: "t", reason: "replaced", note: "another PC took over your AiNecto agent — run `ainecto` here to take it back" });
    expect(pcStatusView({ sessions, approval: undefined, agentLog: "l", termProblem: undefined, lastStop: { at: "t", reason: "replaced" } }).lastStop)
      .toBeUndefined();
    // 마지막 자동 업그레이드 — 연결 여부와 상관없이 한 줄.
    const upgrade = { at: "t", result: "refused", from: "0.14.0-next.10", to: "0.14.0-next.11", reason: "workflow-differs" } as const;
    expect(pcStatusView({ sessions, approval: undefined, agentLog: "l", termProblem: undefined, lastUpgrade: upgrade }).lastUpgrade).toEqual(upgrade);
    expect(pcStatusView({ sessions: [], approval: undefined, agentLog: "l", termProblem: undefined, lastUpgrade: upgrade }).lastUpgrade).toEqual(upgrade);
    expect(lastServeStop([
      JSON.stringify({ ts: "a", event: "serve_stop", pid: 1, reason: "signal" }),
      JSON.stringify({ ts: "b", event: "serve_stop", pid: 2, reason: "replaced" }),
      JSON.stringify({ ts: "c", event: "serve_start", pid: 3 }),
      "{broken",
    ].join("\n"))).toEqual({ at: "b", reason: "replaced" });
    expect(lastServeStop("")).toBeUndefined();
    expect(pcStatusView({ sessions: [], approval: undefined, agentLog: "l", termProblem: "not on win32" }))
      .toEqual({ connected: false, unsupported: "not on win32" });
  });
});

describe("CLI 입구 — 인자 없음·start·agent serve", () => {
  let home: string;
  let originalHome: string | undefined;
  let originalCwd: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ainecto-pc-"));
    originalHome = process.env.HOME;
    process.env.HOME = home;
    originalCwd = process.cwd();
    process.chdir(home);
  });

  afterEach(async () => {
    process.chdir(originalCwd);
    process.env.HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  const run = async (argv: string[], tty: boolean) => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: { isTTY: tty, write: (text: string) => { out.push(text); return true; } },
      stderr: { write: (text: string) => { err.push(text); return true; } },
      stdin: { isTTY: tty, on: () => undefined, resume: () => undefined },
    } as unknown as Parameters<typeof runAinectoCli>[1];
    const code = await runAinectoCli(argv, io);
    return { code, out: out.join(""), err: err.join("") };
  };

  it("인자 없음 + 파이프(AI 에이전트·스크립트) — 도움말 그대로, 아무것도 띄우지 않는다", async () => {
    const result = await run([], false);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Usage:");
    expect(result.out).toContain("ainecto start [--env prod|dev]");
    expect(result.out).toContain("ainecto stop [--forget]");
    expect(result.out).toContain("ainecto remote on|off");
    expect(result.out).not.toContain("ainecto agent serve");
  });

  it("터미널이어도 --help·--json 이면 도움말", async () => {
    expect((await run(["--help"], true)).out).toContain("Usage:");
    expect((await run(["--json"], true)).out).toContain("Usage:");
  });

  it("agent serve 는 안내 한 줄로 끝난다(두 방식 금지)", async () => {
    const result = await run(["agent", "serve"], false);
    expect(result.code).toBe(1);
    expect(result.err).toContain("`ainecto agent serve` is now `ainecto start`");
  });

  it("start 에 모르는 인자 — 사용법", async () => {
    const result = await run(["start", "now"], false);
    expect(result.code).toBe(1);
    expect(result.err).toContain("Usage: ainecto start");
  });
});

describe("daemonPlan — term 데몬을 이 판으로(세션 유지 구조 3-4·3-6·5절)", () => {
  const caps = (version: string, talk: Record<string, string[]> = { ...HOLDER_TALK } as Record<string, string[]>) =>
    ({ outer: "o", version, holder: "h", holderVersion: version, holderPid: 1, talk });
  const pc = { name: "ainecto-pc", kind: "pc-bridge" as const };
  const shell = { name: "work", kind: "user" as const };
  const plan = (structure: ReturnType<typeof caps> | "old", sessions: Array<{ name: string; kind?: "user" | "pc-bridge" }>, inside = false) =>
    daemonPlan({ structure, cliVersion: "0.16.8", sessions, insideTermSession: inside });

  it("새 구조: 바깥이 낮은 판 → handover(사용자 세션이 있어도 · 터미널 세션 안에서도 — 닫히지 않는다) · 같은/높은 판·판 모름 → keep", () => {
    expect(plan(caps("0.16.7"), [pc, shell])).toEqual({ kind: "handover" });
    expect(plan(caps("0.16.7"), [pc, shell], true)).toEqual({ kind: "handover" });
    expect(plan(caps("0.16.8"), [pc, shell])).toEqual({ kind: "keep" });
    expect(plan(caps("0.16.9"), [shell])).toEqual({ kind: "keep" });
    expect(plan(caps("dev"), [shell])).toEqual({ kind: "keep" });
  });

  it("새 구조: holder 말이 모자람 + 사용자 세션 0 → retire(그 holder) · 사용자 세션이 있거나(종류 비면 user) 터미널 세션 안이면 retire 하지 않음", () => {
    const older = caps("0.16.7", { ...HOLDER_TALK, retire: [] } as Record<string, string[]>);   // retire 의 holder 칸을 모르는 holder
    expect(plan(older, [pc])).toEqual({ kind: "retire" });
    expect(plan(older, [])).toEqual({ kind: "retire" });
    expect(plan(older, [pc, shell])).toEqual({ kind: "handover" });
    expect(plan(older, [pc, { name: "no-kind" }])).toEqual({ kind: "handover" });
    expect(plan(older, [pc], true)).toEqual({ kind: "handover" });
  });

  it("새 구조: holder 판 < CLI 판(말은 같음 — 0.21.1 처럼 holder 안 코드만 고친 판) + 사용자 세션 0 → retire · 사용자 세션 있음·판 같음·터미널 세션 안 → 지금 동작 · 바깥 판과 섞지 않는다", () => {
    const lowHolder = { ...caps("0.16.8"), holderVersion: "0.16.7" };   // 바깥은 이 판(넘기기 끝) · holder 만 낮다
    expect(plan(lowHolder, [pc])).toEqual({ kind: "retire" });
    expect(plan(lowHolder, [])).toEqual({ kind: "retire" });
    expect(plan(lowHolder, [pc, shell])).toEqual({ kind: "keep" });
    expect(plan(lowHolder, [pc, { name: "no-kind" }])).toEqual({ kind: "keep" });
    expect(plan(lowHolder, [pc], true)).toEqual({ kind: "keep" });
    expect(plan(caps("0.16.8"), [pc])).toEqual({ kind: "keep" });
    expect(plan({ ...caps("0.16.8"), holderVersion: "0.16.9" }, [pc])).toEqual({ kind: "keep" });
    expect(plan({ ...caps("0.16.8"), holderVersion: "dev" }, [pc])).toEqual({ kind: "keep" });
    // 바깥만 낮고 holder 판은 같다 → 넘기기(retire 아님) · 둘 다 낮고 사용자 0 → retire · 사용자 있으면 넘기기
    expect(plan({ ...caps("0.16.7"), holderVersion: "0.16.8" }, [pc])).toEqual({ kind: "handover" });
    expect(plan(caps("0.16.7"), [pc])).toEqual({ kind: "retire" });
    expect(plan(caps("0.16.7"), [pc, shell])).toEqual({ kind: "handover" });
  });

  it("옛 구조: 모든 세션(PC 연결 세션 포함 · 종류로 가려내지 않는다)으로 switch · 세션 0 도 switch · 터미널 세션 안 → keep", () => {
    expect(plan("old", [pc, shell, { name: "old-cli" }])).toEqual({ kind: "switch",
      sessions: [{ name: "ainecto-pc", kind: "pc-bridge" }, { name: "work", kind: "user" }, { name: "old-cli" }] });
    expect(plan("old", [])).toEqual({ kind: "switch", sessions: [] });
    expect(plan("old", [shell], true)).toEqual({ kind: "keep" });
  });
});

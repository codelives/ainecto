import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import headless from "@xterm/headless";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSpawn } from "../src/core/agent/child";
import { AGENT_LAUNCH_ADAPTERS, queryAgentOptions } from "../src/core/term/agentLaunch";
import { agentLaunchArgv, helpDeclares, judgeAgentLaunch, selectionArgs, type AgentOptions, type AgentProgram } from "../src/core/term/agentLaunchModel";
import { resolveAgentProgram, type AgentLaunchLogRecord } from "../src/core/term/agentLaunchRun";
import { agyOptionsFrom } from "../src/core/term/agentLaunchAgy";
import { codexModesAllowedBy, codexOptionsFrom } from "../src/core/term/agentLaunchCodex";
import { compute } from "../src/core/term/compute";
import { isStatusSight, trackScreenFlags } from "../src/core/term/screen";
import { claudeIdle, CODEX_BLANK, codexRule, codexUltra, paint } from "./fixtures/fullScreenPrompts";

/**
 * KAN-2042 순서 1 — 기본 Agent 어댑터(Codex → agy → Claude). 명령 대역(fixtures/fakeAgentLaunch.mjs)이 진짜 자식 프로세스로 돈다.
 * 무입력·오류·중단·페이지·중복·원본 순서·기본값 생략·변형 중복 방지를 본다(설계 _workspace/kan2042-design.md 7절 1행).
 */
const FAKE = join(__dirname, "fixtures", "fakeAgentLaunch.mjs");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function world(scenario: string, extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "kan2042-"));
  roots.push(root);
  const launchLog = join(root, "launch.log");
  const records: AgentLaunchLogRecord[] = [];
  const spawned: string[][] = [];
  const spawnImpl: AgentSpawn = (command, args, opts) => {
    spawned.push([command, ...args]);
    return spawn(process.execPath, [FAKE, ...args], { cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"] });
  };
  const env = { ...process.env, FAKE_LAUNCH_SCENARIO: scenario, FAKE_LAUNCH_LOG: launchLog, ...extraEnv };
  const run = (deadlineMs = 5_000, signal?: AbortSignal) => ({
    spawnImpl, cwd: root, env, deadlineAt: Date.now() + deadlineMs, opId: "op-1", log: (r: AgentLaunchLogRecord) => records.push(r),
    ...(signal ? { signal } : {}),
  });
  const program = (agent: AgentProgram["agent"]): AgentProgram =>
    ({ agent, command: agent, path: `/fake/bin/${agent}`, realPath: `/fake/real/${agent}`, version: "9.9.9" });
  const fakeLog = () => (existsSync(launchLog) ? readFileSync(launchLog, "utf8").trim().split("\n") : []);
  const methods = () => fakeLog().filter((l) => l.startsWith("method ")).map((l) => l.split(" ")[1]);
  const pids = () => fakeLog().filter((l) => l.startsWith("pid ")).map((l) => Number(l.split(" ")[1]));
  return { root, run, program, records, spawned, fakeLog, methods, pids };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const ready = (options: AgentOptions) => {
  if (options.state !== "ready") throw new Error(`not ready: ${JSON.stringify(options)}`);
  return options;
};

describe("Codex 어댑터 — app-server 읽기 전용 조회", () => {
  const codex = AGENT_LAUNCH_ADAPTERS.codex;

  it("3페이지를 원래 순서로 이어 받고, 단계 없는 행(추론 기본값) 뒤에 원래 단계 순서 · 대화 시작 요청 0", async () => {
    const w = world("ok");
    const options = ready(await queryAgentOptions(codex, w.program("codex"), w.run()));
    expect(options.models.map((m) => m.id)).toEqual(["m-one", "m-two", "m-three", "m-four"]);
    expect(options.models[0]).toEqual({ id: "m-one", label: "M-ONE", choices: [
      { args: ["-m", "m-one"] },
      { effort: "low", args: ["-m", "m-one", "-c", "model_reasoning_effort=low"] },
      { effort: "medium", args: ["-m", "m-one", "-c", "model_reasoning_effort=medium"] },
      { effort: "high", args: ["-m", "m-one", "-c", "model_reasoning_effort=high"] },
      { effort: "persistent", args: ["-m", "m-one", "-c", "model_reasoning_effort=persistent"] },
    ] });
    expect(options.models[3]!.choices).toEqual([{ args: ["-m", "m-four"] }]);
    expect(w.methods()).toEqual(["initialize", "initialized", "account/read", "config/read", "configRequirements/read",
      "model/list", "model/list", "model/list"]);
    const lists = w.fakeLog().filter((l) => l.startsWith("method model/list")).map((l) => JSON.parse(l.slice("method model/list ".length)));
    expect(lists).toEqual([{ includeHidden: false }, { includeHidden: false, cursor: "c1" }, { includeHidden: false, cursor: "c2" }]);
    expect(w.spawned[0]).toEqual(["/fake/bin/codex", "app-server"]);
    expect(options.modes.map((m) => m.id)).toEqual(["mine", "readOnly", "workspace", "network", "approveForMe", "fullAccess"]);
    for (const pid of w.pids()) expect(alive(pid)).toBe(false);
  });

  it("설정의 공급자가 있으면 model/list 에 같은 값을 싣는다", async () => {
    const w = world("provider");
    ready(await queryAgentOptions(codex, w.program("codex"), w.run()));
    const first = w.fakeLog().find((l) => l.startsWith("method model/list"))!;
    expect(JSON.parse(first.slice("method model/list ".length))).toEqual({ includeHidden: false, modelProvider: "my-provider" });
  });

  it("반복 cursor · 중간 페이지 오류는 전체 실패(일부 목록을 내지 않는다)", async () => {
    const repeat = await queryAgentOptions(codex, world("repeat-cursor").program("codex"), world("repeat-cursor").run());
    expect(repeat).toMatchObject({ state: "failed", reason: "repeatedCursor" });
    const w = world("page-error");
    expect(await queryAgentOptions(codex, w.program("codex"), w.run())).toMatchObject({ state: "failed", reason: "rpc:model/list:-32600" });
  });

  it("빈 목록은 정상 조회의 unsupported · 로그인 없음은 authRequired(모델 조회 안 함)", async () => {
    const empty = world("empty");
    expect(await queryAgentOptions(codex, empty.program("codex"), empty.run())).toMatchObject({ state: "unsupported", reason: "noModels" });
    const w = world("no-account");
    expect(await queryAgentOptions(codex, w.program("codex"), w.run())).toMatchObject({ state: "authRequired" });
    expect(w.methods()).not.toContain("model/list");
  });

  it("바로 끝나는 프로세스 → failed · 멈춘 조회 → 기한에 timeout 과 자식 종료 · 취소 → aborted 와 자식 종료", async () => {
    const crash = world("crash");
    expect(await queryAgentOptions(codex, crash.program("codex"), crash.run())).toMatchObject({ state: "failed" });
    const hang = world("hang");
    expect(await queryAgentOptions(codex, hang.program("codex"), hang.run(400))).toMatchObject({ state: "timeout" });
    expect(hang.pids().every((pid) => !alive(pid))).toBe(true);
    const cancel = world("hang");
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 300);
    expect(await queryAgentOptions(codex, cancel.program("codex"), cancel.run(5_000, abort.signal)))
      .toMatchObject({ state: "failed", reason: "aborted" });
    expect(cancel.pids().every((pid) => !alive(pid))).toBe(true);
  });

  it("기한이 이미 지났거나 이미 취소됐으면 띄우지 않는다", async () => {
    const w = world("ok");
    expect(await queryAgentOptions(codex, w.program("codex"), w.run(0))).toMatchObject({ state: "timeout" });
    const abort = new AbortController();
    abort.abort();
    expect(await queryAgentOptions(codex, w.program("codex"), w.run(5_000, abort.signal))).toMatchObject({ state: "failed", reason: "aborted" });
    expect(w.spawned).toEqual([]);
  });

  it("요청 1줄 + 응답 1줄 — 성공·실패·띄우기 전 거절 모두 같은 opId", async () => {
    for (const [scenario, deadline] of [["ok", 5_000], ["hang", 300], ["crash", 5_000], ["ok", 0]] as const) {
      const w = world(scenario);
      await queryAgentOptions(codex, w.program("codex"), w.run(deadline));
      expect(w.records.map((r) => [r.event, r.opId, r.agent])).toEqual([
        ["agent_options", "op-1", "codex"], ["agent_options_response", "op-1", "codex"]]);
    }
  });

  it("정규화(순수) — 중복 id·중복 단계·id≠model·숨김·옵션 꼴 값·쓸 수 없는 단계를 거른다", () => {
    const entry = (id: string, efforts: string[], extra: Record<string, unknown> = {}) => ({ id, model: id, displayName: id, hidden: false,
      supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })), ...extra });
    const options = ready(codexOptionsFrom([
      entry("a", ["low", "low", "high"]), entry("a", ["max"]), entry("b", ["low"], { model: "c" }), entry("d", ["low"], { hidden: true }),
      entry("-x", ["low"]), entry("e", ["low", "x y", ""]), "garbage", entry("f", [], { displayName: "" }),
    ], null));
    expect(options.models).toEqual([
      { id: "a", label: "a", choices: [{ args: ["-m", "a"] }, { effort: "low", args: ["-m", "a", "-c", "model_reasoning_effort=low"] },
        { effort: "high", args: ["-m", "a", "-c", "model_reasoning_effort=high"] }] },
      { id: "e", label: "e", choices: [{ args: ["-m", "e"] }, { effort: "low", args: ["-m", "e", "-c", "model_reasoning_effort=low"] }] },
      { id: "f", label: "f", choices: [{ args: ["-m", "f"] }] },
    ]);
  });

  it("정책 요구가 있으면 허용된 샌드박스·승인 조합의 권한만(확인 못 하는 AI 검토는 뺀다) · 요구 없으면 전부", () => {
    expect(codexModesAllowedBy({ allowedSandboxModes: ["read-only"], allowedApprovalPolicies: ["on-request"] }).map((m) => m.id))
      .toEqual(["mine", "readOnly"]);
    expect(codexModesAllowedBy({ allowedSandboxModes: null }).map((m) => m.id))
      .toEqual(["mine", "readOnly", "workspace", "network", "fullAccess"]);
    expect(codexModesAllowedBy(null).map((m) => m.id)).toEqual(["mine", "readOnly", "workspace", "network", "approveForMe", "fullAccess"]);
  });

  it("조회 결과의 권한도 정책을 따른다", async () => {
    const w = world("policy");
    expect(ready(await queryAgentOptions(codex, w.program("codex"), w.run())).modes.map((m) => m.id)).toEqual(["mine", "readOnly"]);
  });
});

describe("agy 어댑터 — `agy models` 읽기 전용 조회", () => {
  const agy = AGENT_LAUNCH_ADAPTERS.antigravity;
  const ROWS = ["g-hydro-high\tG Hydro (High)", "g-hydro-xhigh\tG Hydro (XHigh)", "g-hydro-medium\tG Hydro (Medium)", "g-hydro-low\tG Hydro (Low)"];

  it("ID·표시명 양쪽에서 단계가 명확한 변형만 한 모델로 묶는다 — 원래 순서 · 단계 없는 행 없음(단계 선택 필수) · stderr 무시", async () => {
    const w = world("ok", { FAKE_AGY_ROWS: JSON.stringify(ROWS) });
    const options = ready(await queryAgentOptions(agy, w.program("antigravity"), w.run()));
    expect(w.spawned[0]).toEqual(["/fake/bin/antigravity", "models"]);
    expect(options.models).toEqual([{ id: "g-hydro-high", label: "G Hydro", choices: [
      { effort: "high", args: ["--model", "g-hydro-high"] }, { effort: "xhigh", args: ["--model", "g-hydro-xhigh"] },
      { effort: "medium", args: ["--model", "g-hydro-medium"] }, { effort: "low", args: ["--model", "g-hydro-low"] },
    ] }]);
    expect(options.modes.map((m) => m.id)).toEqual(["mine", "plan", "acceptEdits", "bypassPermissions"]);
  });

  it("변형 하나면 단계가 든 표시명 한 줄 · 애매한 행은 원본 그대로 · 중복 행은 한 번 · 접미사를 조립하지 않는다", () => {
    const options = ready(agyOptionsFrom([
      "solo-high\tSolo (High)",
      "mix-high\tMix (High)", "mix-low\tOther (Low)",      // 표시명 계열이 다르다 → 묶지 않는다
      "odd-fast\tOdd (Slow)",                               // ID·표시명 단계가 다르다
      "plain\tPlain", "plain\tPlain again", "  ", "notab",
    ]));
    expect(options.models).toEqual([
      { id: "solo-high", label: "Solo (High)", choices: [{ args: ["--model", "solo-high"] }] },
      { id: "mix-high", label: "Mix (High)", choices: [{ args: ["--model", "mix-high"] }] },
      { id: "mix-low", label: "Other (Low)", choices: [{ args: ["--model", "mix-low"] }] },
      { id: "odd-fast", label: "Odd (Slow)", choices: [{ args: ["--model", "odd-fast"] }] },
      { id: "plain", label: "Plain", choices: [{ args: ["--model", "plain"] }] },
      { id: "notab", label: "notab", choices: [{ args: ["--model", "notab"] }] },
    ]);
  });

  it("변형 중복 방지 — 묶인 변형은 따로 다시 나오지 않고, argv 에 --effort 를 덧붙이지 않는다", async () => {
    const w = world("ok", { FAKE_AGY_ROWS: JSON.stringify(ROWS) });
    const options = ready(await queryAgentOptions(agy, w.program("antigravity"), w.run()));
    expect(options.models.flatMap((m) => m.choices.map((c) => c.args[1]))).toEqual(["g-hydro-high", "g-hydro-xhigh", "g-hydro-medium", "g-hydro-low"]);
    const argv = agentLaunchArgv("/bin/agy", options.modes, options.models, { mode: "plan", selection: { model: "g-hydro-high", effort: "low" } });
    expect(argv).toEqual({ ok: true, argv: ["/bin/agy", "--mode", "plan", "--model", "g-hydro-low"] });
    expect(agentLaunchArgv("/bin/agy", options.modes, options.models, { mode: "mine", selection: { model: "g-hydro-high" } }))
      .toEqual({ ok: false, field: "effort" });
    // 이름으로 고르기(term new --model) — 묶음 키 + 단계, 또는 그 단계의 원본 ID 그대로. 없는 모델·단계는 없음.
    expect(selectionArgs(options.models, { model: "g-hydro-high", effort: "low" })).toEqual(["--model", "g-hydro-low"]);
    for (const id of ["g-hydro-low", "g-hydro-high"]) expect(selectionArgs(options.models, { model: id })).toEqual(["--model", id]);
    for (const wrong of [{ model: "g-none" }, { model: "g-hydro-low", effort: "low" }, { model: "g-hydro-high", effort: "max" }]) expect(selectionArgs(options.models, wrong)).toBeUndefined();
  });

  it("무입력(빈 출력) → unsupported · 종료 코드 1 → failed · 멈춤 → timeout 과 자식 종료", async () => {
    const empty = world("empty");
    expect(await queryAgentOptions(agy, empty.program("antigravity"), empty.run())).toMatchObject({ state: "unsupported", reason: "noModels" });
    const bad = world("exit1");
    expect(await queryAgentOptions(agy, bad.program("antigravity"), bad.run())).toMatchObject({ state: "failed", reason: "exit:1" });
    const hang = world("hang");
    expect(await queryAgentOptions(agy, hang.program("antigravity"), hang.run(400))).toMatchObject({ state: "timeout" });
    expect(hang.pids().every((pid) => !alive(pid))).toBe(true);
    expect(hang.records.map((r) => r.event)).toEqual(["agent_options", "agent_options_response"]);
  });
});

describe("Claude 어댑터 — 안전한 조회 조건 미검증이라 기본 실행만", () => {
  it("모델 조회는 프로세스를 띄우지 않고 unsupported · 권한에 auto 없음(supportsAutoMode 근거 없음)", async () => {
    const w = world("ok");
    const options = await queryAgentOptions(AGENT_LAUNCH_ADAPTERS["claude-code"], w.program("claude-code"), w.run());
    expect(options).toMatchObject({ state: "unsupported" });
    expect(w.spawned).toEqual([]);
    expect(options.state === "unsupported" && options.modes.map((m) => m.id)).toEqual(["mine", "manual", "plan", "acceptEdits", "bypassPermissions"]);
    expect(w.records.map((r) => r.event)).toEqual(["agent_options", "agent_options_response"]);
  });
});

describe("argv 생성(순수) — 프로그램 · 권한 · 선택한 한 행", () => {
  const codexOptions = ready(codexOptionsFrom([{ id: "m", model: "m", displayName: "M", hidden: false,
    supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], null));

  it("기본 실행은 실행 파일 하나 · 모델만 고르면 추론 인자 생략 · 첫 모델 직접 선택도 명시", () => {
    expect(agentLaunchArgv("/bin/codex", codexOptions.modes, codexOptions.models, { mode: "mine" })).toEqual({ ok: true, argv: ["/bin/codex"] });
    expect(agentLaunchArgv("/bin/codex", codexOptions.modes, codexOptions.models, { mode: "readOnly", selection: { model: "m" } }))
      .toEqual({ ok: true, argv: ["/bin/codex", "-s", "read-only", "-a", "on-request", "-m", "m"] });
    expect(agentLaunchArgv("/bin/codex", codexOptions.modes, codexOptions.models, { mode: "mine", selection: { model: "m", effort: "low" } }))
      .toEqual({ ok: true, argv: ["/bin/codex", "-m", "m", "-c", "model_reasoning_effort=low"] });
  });

  it("모르는 권한·모델·단계는 거절", () => {
    expect(agentLaunchArgv("/bin/codex", codexOptions.modes, codexOptions.models, { mode: "auto" })).toEqual({ ok: false, field: "mode" });
    expect(agentLaunchArgv("/bin/codex", codexOptions.modes, codexOptions.models, { mode: "mine", selection: { model: "zz" } }))
      .toEqual({ ok: false, field: "model" });
    expect(agentLaunchArgv("/bin/codex", codexOptions.modes, codexOptions.models, { mode: "mine", selection: { model: "m", effort: "max" } }))
      .toEqual({ ok: false, field: "effort" });
  });
});

describe("적용 판정(순수)과 판독 수단", () => {
  it("제약 없는 기본 실행 = started · 판독값 없음·못 읽은 칸 = unverified · 읽었는데 다르면 mismatch · 같으면 verified", () => {
    expect(judgeAgentLaunch({ mode: "mine" }, undefined)).toEqual({ state: "started" });
    expect(judgeAgentLaunch({ mode: "readOnly" }, undefined)).toEqual({ state: "unverified" });
    expect(judgeAgentLaunch({ mode: "mine", selection: { model: "m", effort: "low" } }, { model: "m", effort: "medium" }))
      .toEqual({ state: "mismatch", field: "effort", requested: "low", actual: "medium" });
    expect(judgeAgentLaunch({ mode: "readOnly", selection: { model: "m" } }, { model: "m" })).toEqual({ state: "unverified", field: "mode" });
    expect(judgeAgentLaunch({ mode: "readOnly", selection: { model: "m" } }, { model: "z", mode: "readOnly" }))
      .toEqual({ state: "mismatch", field: "model", requested: "m", actual: "z" });
    // 화면이 그리지 않는 권한(agy «모두 허용») — 권한은 대조하지 않고 모델·단계는 그대로 대조한다. 상태줄을 못 읽었으면 그대로 확인 못 함.
    const undrawn = ["all"];
    expect(judgeAgentLaunch({ mode: "all", selection: { model: "m" } }, { model: "m", mode: "acceptEdits" }, undrawn)).toEqual({ state: "verified", actual: { model: "m", mode: "acceptEdits" } });
    expect(judgeAgentLaunch({ mode: "all", selection: { model: "m" } }, { model: "z" }, undrawn)).toMatchObject({ state: "mismatch", field: "model" });
    expect(judgeAgentLaunch({ mode: "all" }, {}, undrawn)).toEqual({ state: "verified", actual: {} });
    expect(judgeAgentLaunch({ mode: "all" }, undefined, undrawn)).toEqual({ state: "unverified" });
    expect(judgeAgentLaunch({ mode: "readOnly", selection: { model: "m" } }, { model: "m", mode: "readOnly" }))
      .toEqual({ state: "verified", actual: { model: "m", mode: "readOnly" } });
  });

  // 아래 화면 글은 2026-12-18·22 이 Mac 에서 새 PTY(node-pty + @xterm/headless)에 띄우고 입력 0 으로 읽은 줄(앞뒤 줄 일부 · 개인 값 뺌).
  // ★화면 전체를 실제 터미널에 그려 계산 모듈의 상태줄 판독을 지난 뒤에만 어댑터가 읽는다 — holder 와 같은 길이다.
  type Options = Parameters<typeof AGENT_LAUNCH_ADAPTERS.codex.readActual>[1];
  const readOn = (agent: AgentProgram["agent"]) => async ({ cols, rows, output }: { cols: number; rows: number; output: string }, options: Options) => {
    const terminal = new headless.Terminal({ cols, rows, allowProposedApi: true });
    const flags = trackScreenFlags(terminal);
    await new Promise<void>((resolve) => terminal.write(output, resolve));
    const sight = compute.inspectPrompt!({ terminal, flags }, "status");
    terminal.dispose();
    return isStatusSight(sight) ? AGENT_LAUNCH_ADAPTERS[agent].readActual(sight.lines, options) : undefined;
  };
  const right = (line: string, cols: number, left = "") => `${left}${line.padStart(cols - left.length)}`;

  /** agy 입력칸 화면(신뢰된 폴더) — 상태줄은 단축키 안내와 같은 줄이거나(대기) 홀로 있다(글을 친 뒤). */
  const agyBox = (status: string, { hint = "? for shortcuts", body = [] as string[] } = {}) => {
    const lines = ["  Antigravity CLI", ...body, "─".repeat(120), "> \x1b[2mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[0m", "─".repeat(120), right(status, 120, hint)];
    return { cols: 120, rows: 24, output: `${lines.join("\r\n")}\x1b[${lines.length - 2};3H` };
  };
  /** agy 신뢰 창(새 폴더 — 웹 세션은 늘 이것) — 커서가 숨고 상태줄이 키 안내 바로 아래다. */
  const agyTrust = (status: string, cols = 120, keys = "  ↑/↓ Navigate · enter Confirm") => ({ cols, rows: 24, output: `\x1b[?1049h\x1b[?25l${["Accessing workspace:", "", "/w/new", "",
    "Do you trust the contents of this project?", "", "> Yes, I trust this folder", "  No, exit", "", keys, ...(status ? [right(status, cols)] : [])].join("\r\n")}` });

  it("agy — 상태줄 «모드 · 계열 · 단계»를 후보와 이어 원본 변형·권한을 읽는다(신뢰 창에서도) · 없으면 undefined", async () => {
    const options = ready(agyOptionsFrom(["g-hydro-high\tG Hydro (High)", "g-hydro-low\tG Hydro (Low)", "solo-max\tSolo (Max)"]));
    const read = readOn("antigravity");
    for (const cols of [48, 60, 120]) {
      expect(await read(agyTrust("plan · G Hydro · low", cols), options), String(cols)).toEqual({ mode: "plan", model: "g-hydro-high", effort: "low" });
    }
    expect(await read(agyBox("auto · G Hydro · high"), options)).toEqual({ model: "g-hydro-high", effort: "high" });
    expect(await read(agyBox("auto · G Hydro · high", { hint: "" }), options)).toEqual({ model: "g-hydro-high", effort: "high" });
    expect(await read(agyBox("accept-edits · Solo · Max"), options)).toEqual({ mode: "acceptEdits", model: "solo-max" });
    expect(await read(agyBox("plan · Other · low"), options)).toEqual({ mode: "plan" });
    // 소식 창이 떠 있어도(실측 1.6.1 «Auto is now the default agent mode») 입력칸에 딸린 상태줄은 같은 자리다.
    expect(await read(agyBox("plan · G Hydro · low", { body: ["", " ┃ Auto is now the default agent mode", " ┃ esc to dismiss"] }), options)).toEqual({ mode: "plan", model: "g-hydro-high", effort: "low" });
    expect(await read(agyTrust(""), options)).toBeUndefined();
    // 총괄 정의(--agent)로 띄우면 계열·단계가 정의 이름 뒤 괄호로 간다(실측 1.6.1).
    expect(await read(agyTrust("plan · ainecto-main-probe (G Hydro · low)  /agents"), options)).toEqual({ mode: "plan", model: "g-hydro-high", effort: "low" });
    expect(await read(agyBox("plan · ainecto-main-probe (G Hydro · low)  /agents"), options)).toEqual({ mode: "plan", model: "g-hydro-high", effort: "low" });
    expect(judgeAgentLaunch({ mode: "plan", selection: { model: "g-hydro-high", effort: "low" } },
      await read(agyBox("plan · G Hydro · high"), options))).toEqual({ state: "mismatch", field: "effort", requested: "low", actual: "high" });
  });

  it("agy — 본문의 같은 글은 상태줄이 아니다(검토1 P0 3) · 진짜 상태줄이 늦으면 읽지 못한 것이다", async () => {
    const options = ready(agyOptionsFrom(["g-hydro-high\tG Hydro (High)", "g-hydro-low\tG Hydro (Low)"]));
    const read = readOn("antigravity");
    const body = ["plan · G Hydro · low", right("plan · G Hydro · low", 120)];
    expect(await read(agyBox("", { body }), options)).toBeUndefined();
    expect(await read(agyBox("", { body, hint: "" }), options)).toBeUndefined();
    expect(await read(agyBox("auto · G Hydro · high", { body }), options)).toEqual({ model: "g-hydro-high", effort: "high" });
    // 입력칸도 신뢰 창도 없는 시작 중 화면 · 신뢰 창 밖(다른 창·커서가 보이는 화면)의 마지막 줄.
    expect(await read({ cols: 120, rows: 24, output: body.join("\r\n") }, options)).toBeUndefined();
    expect(await read(agyTrust("plan · G Hydro · low", 120, "  ↑/↓ Navigate · enter Select"), options)).toBeUndefined();
    const shown = agyTrust("plan · G Hydro · low");
    expect(await read({ ...shown, output: `${shown.output}\x1b[?25h` }, options)).toBeUndefined();
  });

  /** Codex 화면 — 아래에서부터 단축키 안내 · 상태줄(좁으면 여러 줄) · 입력칸. */
  const codexScreen = (status: string[], { cols = 80, body = [] as string[], footer = "  ← for agents · ? for shortcuts" } = {}) => {
    const rows = 24;
    const top = rows - 1 - status.length - 3;
    const lines: Record<number, string> = { 1: "  >_ OpenAI Codex", [top]: codexRule(cols), [top + 1]: CODEX_BLANK, [top + 2]: codexRule(cols), [rows - 1]: footer };
    body.forEach((line, index) => { lines[3 + index] = line; });
    status.forEach((line, index) => { lines[top + 3 + index] = line; });
    return { cols, rows, output: paint(cols, rows, lines, [top + 1, 2]) };
  };

  it("Codex — 상태줄 «표시명 단계 · 폴더»를 가장 긴 표시명으로 잇는다 · 권한 칸이 없으면 명시 권한은 unverified", async () => {
    const options = ready(codexOptionsFrom([
      { id: "m-sol", model: "m-sol", displayName: "M-6.1-Sol", supportedReasoningEfforts: [{ reasoningEffort: "low" }] },
      { id: "m-6", model: "m-6", displayName: "M-6", supportedReasoningEfforts: [] },
      { id: "m-61", model: "m-61", displayName: "M-6.1", supportedReasoningEfforts: [] },   // «M-6.1 Terra» 의 앞부분
      { id: "m-terra", model: "m-terra", displayName: "M-6.1 Terra", supportedReasoningEfforts: [{ reasoningEffort: "high" }] },
    ], null));
    const read = readOn("codex");
    expect(await read(codexScreen(["  M-6.1-Sol low · ~/project/workspace/codelive"]), options)).toEqual({ model: "m-sol", effort: "low" });
    // 좁은 폭 — 하단 안내가 잘려도(실측 40칸) 입력칸 바로 아래 줄은 읽힌다.
    expect(await read(codexScreen(["  M-6.1-Sol low · /private/tmp/claude-", "  501/w1"], { cols: 40, footer: "  ← for agents                 ⚠ 2 · f2" }), options)).toEqual({ model: "m-sol", effort: "low" });
    expect(await read(codexScreen(["  M-6.1 Terra high · ~/w"]), options)).toEqual({ model: "m-terra", effort: "high" });
    expect(await read(codexScreen(["  M-6 · ~/w"]), options)).toEqual({ model: "m-6" });
    expect(await read(codexScreen([]), options)).toBeUndefined();
    // 서버 설정이 오기 전 잠깐 «default» — 읽은 것으로 치지 않는다(실행 인자의 모델을 그대로 그린 화면이다).
    expect(await read(codexScreen(["  M-6.1-Sol default · ~/w"]), options)).toBeUndefined();
    const actual = await read(codexScreen(["  M-6.1-Sol low · ~/w"]), options);
    expect(judgeAgentLaunch({ mode: "mine", selection: { model: "m-sol", effort: "low" } }, actual)).toEqual({ state: "verified", actual });
    expect(judgeAgentLaunch({ mode: "readOnly", selection: { model: "m-sol", effort: "low" } }, actual)).toEqual({ state: "unverified", field: "mode" });
  });

  it("Codex 추론 단계 ultra(검토3 P0) — 입력칸 화살표가 «»»여도 상태줄을 읽어 고른 값을 확인한다(전체 화면·좁은 폭·일반 화면) · 본문의 같은 글은 여전히 아니다", async () => {
    const options = ready(codexOptionsFrom([{ id: "m-sol", model: "m-sol", displayName: "M-6.1-Sol", supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "ultra" }] }], null));
    const read = readOn("codex");
    const ultra = (...screen: Parameters<typeof codexScreen>) => { const shot = codexScreen(...screen); return { ...shot, output: codexUltra(shot.output) }; };
    const actual = { model: "m-sol", effort: "ultra", mode: "readOnly" };
    const line = "  M-6.1-Sol ultra · Read Only · Ask for approval · /w";
    expect(await read(ultra([line]), options)).toEqual(actual);
    expect(judgeAgentLaunch({ mode: "readOnly", selection: { model: "m-sol", effort: "ultra" } }, await read(ultra([line]), options))).toEqual({ state: "verified", actual });
    expect(await read(ultra(["  M-6.1-Sol ultra · Read Only · Ask for", "  approval · /w"], { cols: 48, footer: "  ← for agents        ⚠ 2 warnings · f2 to view" }), options))
      .toEqual({ model: "m-sol", effort: "ultra" });
    // 일반 화면(`--no-alt-screen`)의 Codex 도 같은 화살표를 그린다(12-22 실측).
    const inline = ["  >_ OpenAI Codex", "", codexRule(80), codexUltra(CODEX_BLANK), codexRule(80), line, "  ← for agents · ? for shortcuts"];
    expect(await read({ cols: 80, rows: 24, output: `${inline.join("\r\n")}\x1b[4;3H` }, options)).toEqual(actual);
    expect(await read(ultra([], { body: ["─".repeat(80), line] }), options)).toBeUndefined();
  });

  it("Codex 권한(실측 0.178.0 12-22) — 우리 상태줄의 두 칸이 아는 짝일 때만 읽는다 · 좁은 폭·긴 폴더·신뢰 창·사용자 설정 권한·시작 중은 틀린 권한으로 읽지 않는다", async () => {
    const none = { modes: [], models: [] };
    const options = ready(codexOptionsFrom([{ id: "m-sol", model: "m-sol", displayName: "M-6.1-Sol", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], null));
    const { modes } = AGENT_LAUNCH_ADAPTERS.codex;
    const read = readOn("codex");
    expect(modes.map((mode) => mode.id)).toEqual(["mine", "readOnly", "workspace", "fullAccess"]);
    const under = (...status: string[]) => codexScreen(status, { footer: "  ← for agents · ? for shortcuts        ⚠ 2 warnings · f2 to view" });
    // 웹 세션 폴더는 길어 80칸에서 세 줄이 된다.
    const folder = ["/Users/someone/", "  .ainecto/projects/0a1b2c3d-4e5f-4607-8899-aabbccddeeff/sessions/", "  1b2c3d4e-5f60-4718-8293-a4b5c6d7e8f9"] as const;
    const line = (permissions: string) => under(`  M-6.1-Sol low · ${permissions} · ${folder[0]}`, folder[1], folder[2]);
    for (const [permissions, mode] of [["Read Only · Ask for approval", "readOnly"], ["Workspace · Ask for approval", "workspace"], ["Full Access · never", "fullAccess"]] as const) {
      expect(await read(line(permissions), none), permissions).toEqual({ mode });
      expect(await read(line(permissions), options), permissions).toEqual({ model: "m-sol", effort: "low", mode });
    }
    // 아는 짝이 아니다 — 네트워크를 연 권한, 자동 검토, 세분 승인, 섞인 짝, 시작 중.
    for (const permissions of ["Custom permissions · Ask for approval", "Custom permissions · Approve for me", "Workspace · granular", "Full Access · Ask for approval",
      "Workspace · Approve for me", "Read Only · never", "Permissions unknown · Approval mode unknown"]) {
      expect(await read(line(permissions), none), permissions).toBeUndefined();
      expect(judgeAgentLaunch({ mode: "workspace", selection: { model: "m-sol", effort: "low" } }, await read(line(permissions), options)), permissions)
        .toEqual({ state: "unverified", field: "mode" });
    }
    // 폭이 좁아 칸이 넘어가거나 잘렸다(실측 52·44·36칸 모양).
    for (const status of [["  M-6.1-Sol low · Read Only · Ask for", "  approval · /private/tmp/"], ["  M-6.1-Sol low · Full Access ·", "  never · /private/tmp/"],
      ["  M-6.1-Sol low · Full Access · never"], ["  M-6.1-Sol low · Read Only · Ask for approv…"], ["  M-6.1-Sol low · Full Acc…"]]) {
      expect(await read(under(...status), none), status[0]).toBeUndefined();
    }
    // 폴더 이름이 권한처럼 생겨 다음 줄로 넘어왔다 — 선 바로 밑 줄만 권한이다.
    const spoof = under("  M-6.1-Sol low · Read Only · Ask for approval · /w/a", "  M-6.1-Sol low · Full Access · never · b");
    expect(await read(spoof, none)).toEqual({ mode: "readOnly" });
    expect(judgeAgentLaunch({ mode: "fullAccess", selection: { model: "m-sol", effort: "low" } }, await read(spoof, options)).state).not.toBe("verified");
    // 신뢰 창 — 상태줄이 없다.
    expect(await read({ cols: 80, rows: 24, output: ["  Folder access", "  /w/repo", "  Trust this folder? Codex can read, edit, and run files here, subject to your", "› 1. Trust and continue",
      "  2. Back to Agent Command Center", "  enter continue · esc back · ⌃c quit"].join("\r\n") }, none)).toBeUndefined();
  });

  it("Codex — 본문의 같은 글은 권한도 모델도 아니다(검토1 P0 2 · P1 5) · 진짜 상태줄이 없거나 잘렸으면 읽지 못한 것이다", async () => {
    const none = { modes: [], models: [] };
    const options = ready(codexOptionsFrom([{ id: "m-sol", model: "m-sol", displayName: "M-6.1-Sol", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], null));
    const read = readOn("codex");
    const fake = "  M-6.1-Sol low · Read Only · Ask for approval · /old";
    for (const cols of [80, 60]) {
      const body = ["─".repeat(cols), fake, "─".repeat(cols)];
      expect(await read(codexScreen([], { cols, body }), options), String(cols)).toBeUndefined();
      expect(await read(codexScreen(["  M-6.1-Sol default · Permissions unknown · /w"], { cols, body }), options), String(cols)).toBeUndefined();
      expect(await read(codexScreen(["  M-6.1-Sol low · Full Access · never · /w"], { cols, body }), none), String(cols)).toEqual({ mode: "fullAccess" });
    }
    // 36칸 — 승인 뒤 구분점이 다음 줄로 넘어갔다.
    const narrow = codexScreen(["  M-6.1-Sol low · Full Access · never", "  · /private/tmp/w"], { cols: 38, body: ["─".repeat(38), "  M-6.1-Sol low · Read Only · Ask for approval · /old"], footer: "  ← for agents" });
    expect(await read(narrow, none)).toBeUndefined();
    // 사용자가 꾸민 상태줄에 모델이 없다 — 본문에 고른 모델이 적혀 있어도 모델을 확인한 것이 아니다.
    expect(await read(codexScreen(["  42% left"], { body: ["  M-6.1-Sol low · example"] }), options)).toBeUndefined();
    // 입력칸이 아직 없다(커서가 칸 밖).
    expect(await read({ cols: 80, rows: 24, output: ["─".repeat(80), fake].join("\r\n") }, options)).toBeUndefined();
  });

  it("Claude — 권한 줄 네 가지를 권한 id 로 · auto(목록 밖)는 칸 없음 · 줄이 없거나 본문에만 있으면 undefined", async () => {
    const w = world("ok");
    const options = await queryAgentOptions(AGENT_LAUNCH_ADAPTERS["claude-code"], w.program("claude-code"), w.run());
    const modes = options.state === "unsupported" ? options.modes : [];
    const read = readOn("claude-code");
    const at = (line: string, history: Record<number, string> = {}) => read({ cols: 80, rows: 24, output: claudeIdle(line, history) }, { modes, models: [] });
    expect(await at("  ⏸ plan mode on (shift+tab to cycle)")).toEqual({ mode: "plan" });
    expect(await at("  ⏵⏵ accept edits on (shift+tab to cycle)")).toEqual({ mode: "acceptEdits" });
    expect(await at("  ⏸ manual mode on")).toEqual({ mode: "manual" });
    expect(await at("  ⏵⏵ bypass permissions on (shift+tab to cycle)")).toEqual({ mode: "bypassPermissions" });
    expect(await at("  ⏵⏵ auto mode on (shift+tab to cycle)")).toEqual({});
    expect(await at("")).toBeUndefined();
    expect(await at("", { 3: "  ⏸ plan mode on (shift+tab to cycle)" })).toBeUndefined();
  });
});

describe("도움말의 권한 선언(순수)", () => {
  it("그 플래그의 설명 묶음 안에 값이 낱말로 있을 때만 · 다른 옵션의 설명·앞부분만 같은 플래그는 세지 않는다", () => {
    const help = ["  --mode-x <m>  plan", "  -m, --mode <mode>   Mode (choices: \"acceptEdits\",", "                      \"plan\")", "  --other   manual or auto"].join("\n");
    expect(helpDeclares(help, [])).toBe(true);
    expect(helpDeclares(help, ["--mode", "plan"])).toBe(true);
    expect(helpDeclares(help, ["--mode", "accept"])).toBe(false);
    expect(helpDeclares(help, ["--mode", "manual"])).toBe(false);
    expect(helpDeclares(help, ["--missing", "plan"])).toBe(false);
    // 값 없는 옵션은 그 줄이 있으면 된다 — 설명 속 언급·앞부분만 같은 옵션은 세지 않는다.
    const agyHelp = ["  --dangerously-skip-permissions  Auto-approve all tool permission requests", "  --sandbox-all   see --sandbox"].join("\n");
    expect(helpDeclares(agyHelp, ["--dangerously-skip-permissions"])).toBe(true);
    expect(helpDeclares(agyHelp, ["--sandbox"])).toBe(false);
  });
});

describe("실제 환경 해석 — PATH 의 실행 파일 · 실경로 · 판", () => {
  it("PATH 에서 찾고 심볼릭 링크를 풀며 --version 첫 줄을 판으로 · 없으면 undefined · 요청·응답 줄", async () => {
    const w = world("ok");
    const bin = join(w.root, "bin");
    const real = join(w.root, "real-codex");
    mkdirSync(bin);
    writeFileSync(real, "#!/bin/sh\n");
    chmodSync(real, 0o755);
    symlinkSync(real, join(bin, "codex"));
    const run = { ...w.run(), env: { ...w.run().env, PATH: bin } };
    const program = await resolveAgentProgram("codex", run);
    expect(program).toEqual({ agent: "codex", command: "codex", path: join(bin, "codex"), realPath: realpathSync(real),
      version: "fake 9.9.9" });
    expect(w.spawned).toEqual([[join(bin, "codex"), "--version"]]);
    expect(await resolveAgentProgram("antigravity", run)).toBeUndefined();
    expect(w.records.map((r) => [r.event, r.agent])).toEqual([
      ["agent_program", "codex"], ["agent_program_response", "codex"], ["agent_program", "antigravity"], ["agent_program_response", "antigravity"]]);
  });
});

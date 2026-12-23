import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, daemonPids, env, holderPids, LONG, MAIL_TOOL_ARGS, ok, outside, pcBridgeSession, rig, ROOT, sessions, sleep, TSX, until, useTermRig, VERIFIED } from "./termRig";
import { openTermClient } from "../src/core/term/client";
import { shellLineCommand } from "../src/core/os/launch";
import { termPaths } from "../src/core/term/paths";
import { renderTermRules } from "../src/core/term/termRules";
import { fakeAgents } from "./support/fakeAgents";

/**
 * KAN-2042 순서 2 — 기본 Agent 의 권한 보고·조회·만들기. 진짜 CLI·바깥·holder·PTY, 도구 자리만 대역(조회 = fakeAgentLaunch · 화면 = fakeAgentTui).
 * 종료 조건(설계 7절 2행): 조회 때 PTY·매니페스트·이력 0 · 확인 전 입력 0 · 이름 경합·취소·조기 종료·권한 소실·불일치 때 공개 0 · 정상이면 instance 하나.
 */
useTermRig();
beforeEach(fakeAgents);

const CALL = join(ROOT, "test/fixtures/webMainCall.ts");
type Data = Record<string, any>;
const home = (file: string): string => join(rig.home, file);
const read = (file: string): string => (existsSync(home(file)) ? readFileSync(home(file), "utf8") : "");
const lines = (file: string): string[] => read(file).split("\n").filter(Boolean);
const mode = (words: string): void => writeFileSync(home("tui.mode"), words);

/** 세션 화면을 띄운 기록(대역 TUI). */
const spawned = (): { pid: number; name: string; args: string[] }[] => lines("tui.log").map((line) => JSON.parse(line));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const manifest = (): string => read(".ainecto/term/sessions.json");
const names = async (): Promise<string[]> => (await sessions()).map((row) => row.name).filter((name) => name !== "keep").sort();
/** 공개 0 — 목록·매니페스트·끝 기록에 없고, 띄운 것이 있으면 끝났고, 받은 입력이 없다. */
async function nothingPublic(name: string): Promise<void> {
  expect(await names()).toEqual([]);
  expect(manifest()).not.toContain(`"${name}"`);
  expect(read(".ainecto/term/ended.json")).not.toContain(`"${name}"`);
  await until(() => spawned().every(({ pid }) => !alive(pid)), "unlisted agent gone");
  expect(read(`tui-${name}.in`)).toBe("");
}

async function connect() {
  const client = await openTermClient(termPaths(rig.home), { start: false });
  if (!client) throw new Error("no term daemon");
  const channel = randomUUID();
  const at = () => ({ channel, cwd: rig.home, env: env() });
  const query = (agent: string, agentMode = "mine", createId: string = randomUUID(), ms = 9_000): Promise<Data> =>
    client.request({ op: "agent-options", agent, mode: agentMode, createId, ...at(), deadline: Date.now() + ms } as never) as Promise<Data>;
  const create = (name: string, agent: string, body: Data = {}, ms = 9_000): Promise<Data> =>
    client.request({ op: "agent-create", name, agent, mode: "mine", createId: randomUUID(), ...at(), deadline: Date.now() + ms, ...body } as never) as Promise<Data>;
  /** 조회한 뒤 그 참조로 만들 본문. */
  const chosen = async (agent: string, model: string, effort?: string, agentMode = "mine"): Promise<Data> => {
    const options = await query(agent, agentMode);
    expect(options).toMatchObject({ state: "ready" });
    return { mode: agentMode, createId: options.createId, selection: { context: options.context, model, ...(effort ? { effort } : {}) } };
  };
  return { client, query, create, chosen };
}

describe.runIf(VERIFIED)("기본 Agent — 권한 보고와 조회는 읽기만", () => {
  beforeEach(() => ok("term", "new", "keep", "--", "cat"));

  it("권한 보고 — 첫 입력 전에 대조되는 권한만 · 모델 조회 0 · 설치 안 된 Agent 는 칸 없음", async () => {
    const { client } = await connect();
    const report = (extra: Data = {}) => client.request({ op: "agent-capabilities", cwd: rig.home, env: { ...env(), ...extra }, deadline: Date.now() + 9_000 } as never);
    expect(await report()).toEqual({
      "claude-code": { modes: ["mine"], advanced: false },
      codex: { modes: ["mine", "readOnly", "workspace", "fullAccess"], advanced: true },
      antigravity: { modes: ["mine", "plan", "acceptEdits", "bypassPermissions"], advanced: true },
    });
    writeFileSync(home("help-agy"), "  --mode     Set the agent execution mode (auto, plan)\n");
    expect(await report()).toMatchObject({ antigravity: { modes: ["mine", "plan"] } });
    expect(await report({ PATH: "/usr/bin:/bin" })).toEqual({});
    expect(lines("calls.log").filter((line) => / (models|app-server)$/.test(line))).toEqual([]);
    client.close();
  }, LONG);

  it("권한 보고 — 판·도움말을 못 읽어 줄어든 칸만 unread · 도움말에 권한이 없는 판과 판이 상관없는 Claude 는 아니다", async () => {
    const { client } = await connect();
    const report = () => client.request({ op: "agent-capabilities", cwd: rig.home, env: env(), deadline: Date.now() + 9_000 } as never);
    for (const tool of ["claude", "codex"]) chmodSync(home(`bin/${tool}`), 0o644);
    writeFileSync(home("help-agy"), "  --model    Model\n");
    expect(await report()).toEqual({
      "claude-code": { modes: ["mine"], advanced: false },
      codex: { modes: ["mine"], advanced: false, unread: true },
      antigravity: { modes: ["mine"], advanced: true },
    });
    // 판은 읽었는데 도움말만 못 읽었다(cat 이 실패한다).
    chmodSync(home("bin/codex"), 0o755);
    rmSync(home("help-codex"));
    expect(await report()).toMatchObject({ codex: { modes: ["mine"], advanced: true, unread: true } });
    client.close();
  }, LONG);

  it("조회 — 후보와 참조를 주고, 세션·매니페스트·대화 시작 0 · 다시 조회하면 새 참조", async () => {
    const { client, query } = await connect();
    const before = manifest();
    const codex = await query("codex");
    expect(codex).toMatchObject({ agent: "codex", state: "ready" });
    // 미리보기 인자에는 판독용 상태줄이 없다.
    expect(codex.modes).toEqual([{ id: "mine", args: [] }, { id: "readOnly", args: ["-s", "read-only", "-a", "on-request"] },
      { id: "workspace", args: ["-s", "workspace-write", "-a", "on-request"] }, { id: "fullAccess", args: ["-s", "danger-full-access", "-a", "never"], danger: true }]);
    expect(codex.models.map((model: Data) => model.id)).toEqual(["m-one", "m-two", "m-three", "m-four"]);
    expect(Object.keys(codex).sort()).toEqual(["agent", "context", "createId", "models", "modes", "state"]);
    expect((await query("codex")).context).not.toBe(codex.context);
    expect(await query("antigravity", "plan")).toMatchObject({ state: "ready", models: [{ id: "g-hydro-high", label: "G Hydro" }] });
    expect(await query("claude-code")).toMatchObject({ state: "unsupported", reason: "sdkUnverified" });
    expect(spawned()).toEqual([]);
    expect(manifest()).toBe(before);
    expect(await names()).toEqual([]);
    expect(lines("launch.log").filter((line) => /thread|turn/.test(line))).toEqual([]);
    client.close();
  }, LONG);
});

describe.runIf(VERIFIED)("기본 Agent — 고른 설정을 확인하기 전에는 공개 0", () => {
  beforeEach(() => ok("term", "new", "keep", "--", "cat"));

  it("확인을 기다리는 동안 목록·알림·입력·붙기·읽기·끝내기·같은 이름이 모두 막히고, 확인되면 instance 하나로 열린다", async () => {
    const { client, create, chosen } = await connect();
    const watcher = await connect();
    let told = 0;
    watcher.client.onEvent(() => { told += 1; });
    await watcher.client.request({ op: "watch-sessions" });
    mode("gate");
    const pending = create("review", "codex", await chosen("codex", "m-one", "low"));
    await until(() => spawned().length === 1, "agent spawned");
    await sleep(300);
    expect(await names()).toEqual([]);
    expect(manifest()).not.toContain("review");
    expect(told).toBe(0);
    for (const args of [["send", "review", "--", "몰래"], ["key", "review", "Enter"], ["read", "review"], ["kill", "review"]]) {
      expect((await cli("--json", "term", ...args)).stderr, args[0]).toContain("TERM_NO_SESSION");
    }
    await expect(watcher.client.request({ op: "attach", name: "review", cols: 80, rows: 24 })).rejects.toMatchObject({ code: "TERM_NO_SESSION" });
    await expect(watcher.create("review", "antigravity", { mode: "plan" })).rejects.toMatchObject({ code: "TERM_SESSION_EXISTS" });
    expect((await cli("--json", "term", "new", "review", "--", "cat")).stderr).toContain("TERM_SESSION_EXISTS");
    // 그동안의 로컬 총괄 만들기는 일반으로 낮아지지 않는다(확인 중인 PTY 를 안다).
    expect(await outside({ op: "rules-new", name: "lead", cwd: rig.home, tool: "claude", env: env() })).toMatchObject({ ok: true, data: { role: "main" } });
    writeFileSync(home("tui.go"), "");
    const made = await pending;
    expect(made).toMatchObject({ name: "review", state: "verified", actual: { model: "m-one", effort: "low" }, role: "plain", kind: "user",
      command: ["codex", "-m", "m-one", "-c", "model_reasoning_effort=low"] });
    expect(read("tui-review.in")).toBe("");
    expect(await names()).toEqual(["lead", "review"]);
    expect(spawned().filter(({ name }) => name === "review")).toHaveLength(1);
    const row = (JSON.parse(manifest()) as Data).sessions?.find((entry: Data) => entry.name === "review") ?? (JSON.parse(manifest()) as Data[]).find?.((entry) => entry.name === "review");
    expect(row).toMatchObject({ instance: made.instance, command: made.command });
    expect(told).toBeGreaterThan(0);
    await ok("term", "send", "review", "--", "첫 입력");
    await until(() => read("tui-review.in") === "첫 입력", "first input");
    client.close();
    watcher.client.close();
  }, LONG);

  it("agy — 권한과 원본 변형을 함께 확인 · 권한만 고르면 모델 조회 없이 확인", async () => {
    const { client, create, chosen } = await connect();
    expect(await create("a1", "antigravity", await chosen("antigravity", "g-hydro-high", "low", "plan"))).toMatchObject({ state: "verified",
      actual: { mode: "plan", model: "g-hydro-high", effort: "low" }, command: ["agy", "--mode", "plan", "--model", "g-hydro-low"] });
    const models = lines("calls.log").filter((line) => line === "agy models").length;
    expect(await create("a2", "antigravity", { mode: "acceptEdits" })).toMatchObject({ state: "verified", command: ["agy", "--mode", "accept-edits"] });
    expect(lines("calls.log").filter((line) => line === "agy models")).toHaveLength(models);
    client.close();
  }, LONG);

  it("agy «모두 허용»(Ryan 12-23) — 상태줄이 그리지 않는 권한이라 모델·단계만 대조한다 · 모델이 다르면 mismatch · 상태줄이 없으면 unverified", async () => {
    const { client, create, chosen } = await connect();
    const flag = "--dangerously-skip-permissions";
    expect(await create("b1", "antigravity", await chosen("antigravity", "g-hydro-high", "low", "bypassPermissions"))).toMatchObject({ state: "verified",
      actual: { model: "g-hydro-high", effort: "low" }, command: ["agy", flag, "--model", "g-hydro-low"] });
    expect(await create("b2", "antigravity", { mode: "bypassPermissions" })).toMatchObject({ state: "verified", command: ["agy", flag] });
    expect(spawned().map(({ args }) => args)).toEqual([[flag, "--model", "g-hydro-low"], [flag]]);
    mode("other");
    expect(await create("b3", "antigravity", await chosen("antigravity", "g-hydro-high", "low", "bypassPermissions"), 2_000)).toMatchObject({ state: "mismatch", field: "effort" });
    mode("blank");
    expect(await create("b3", "antigravity", { mode: "bypassPermissions" }, 2_000)).toEqual({ state: "unverified" });
    // 도움말에 없는 판이면 고를 수 없다.
    mode("");
    writeFileSync(home("help-agy"), "  --mode     Set the agent execution mode (auto, plan)\n");
    expect(await create("b3", "antigravity", { mode: "bypassPermissions" })).toEqual({ state: "changed", field: "mode" });
    expect(await names()).toEqual(["b1", "b2"]);
    client.close();
  }, LONG);

  it("Codex 권한(Ryan 12-22) — 이번 실행에만 상태줄을 붙여 확인한다(원래 명령에는 없음) · 모델과 함께도 · 사용자 설정 권한이면 unverified · 다른 권한이면 mismatch", async () => {
    const { client, create, chosen } = await connect();
    const display = ["-c", 'tui.status_line=["model-with-reasoning","permissions","approval-mode","current-dir"]'];
    const readOnly = ["-s", "read-only", "-a", "on-request"];
    expect(await create("c1", "codex", { mode: "readOnly" })).toMatchObject({ state: "verified", actual: { mode: "readOnly" }, command: ["codex", ...readOnly] });
    const model = ["-m", "m-one", "-c", "model_reasoning_effort=low"];
    expect(await create("c2", "codex", await chosen("codex", "m-one", "low", "fullAccess"))).toMatchObject({ state: "verified",
      actual: { mode: "fullAccess", model: "m-one", effort: "low" }, command: ["codex", "-s", "danger-full-access", "-a", "never", ...model] });
    expect(await create("c3", "codex", await chosen("codex", "m-one", "low"))).toMatchObject({ state: "verified" });
    expect(spawned().map(({ args }) => args)).toEqual([[...readOnly, ...display], ["-s", "danger-full-access", "-a", "never", ...model, ...display], model]);
    expect(manifest()).not.toContain("status_line");
    mode("custom");
    expect(await create("c4", "codex", { mode: "workspace" }, 2_000)).toEqual({ state: "unverified" });
    mode("looser");
    expect(await create("c4", "codex", { mode: "readOnly" }, 2_000)).toEqual({ state: "mismatch", field: "mode", requested: "readOnly", actual: "fullAccess" });
    expect(await names()).toEqual(["c1", "c2", "c3"]);
    client.close();
  }, LONG);

  it("Codex 추론 단계 ultra(검토3 P0) — 입력칸 화살표가 «»»로 바뀌어도 고른 값을 확인해 연다 · 권한과 함께도", async () => {
    const { client, create, chosen } = await connect();
    const actual = { model: "m-two", effort: "ultra" };
    expect(await create("u1", "codex", await chosen("codex", "m-two", "ultra"), 3_000)).toMatchObject({ state: "verified", actual });
    expect(await create("u2", "codex", await chosen("codex", "m-two", "ultra", "readOnly"), 3_000)).toMatchObject({ state: "verified", actual: { ...actual, mode: "readOnly" } });
    expect(await names()).toEqual(["u1", "u2"]);
    client.close();
  }, LONG);

  it("Codex — 본문의 글은 상태줄이 아니다(검토1 P0 2): 본문에 고른 권한과 같은 줄이 있어도 입력칸에 딸린 진짜 상태줄로만 판정해 다르면 치운다", async () => {
    const { client, create } = await connect();
    mode("body");
    expect(await create("s", "codex", { mode: "readOnly" }, 3_000)).toEqual({ state: "mismatch", field: "mode", requested: "readOnly", actual: "fullAccess" });
    await nothingPublic("s");
    client.close();
  }, LONG);

  it("agy — 본문의 글은 상태줄이 아니다(검토1 P0 3): 진짜 상태줄이 늦게 나와도 그때까지 공개하지 않는다", async () => {
    const { client, create, chosen } = await connect();
    mode("body");
    expect(await create("s", "antigravity", await chosen("antigravity", "g-hydro-high", "low", "plan"), 3_000)).toEqual({ state: "unverified", field: "mode" });
    await nothingPublic("s");
    client.close();
  }, LONG);

  it("agy 신뢰된 폴더 — 신뢰 창 없이 입력칸이 뜨면 단축키 안내와 같은 줄의 상태줄에서 확인한다", async () => {
    const { client, create, chosen } = await connect();
    mode("trusted");
    expect(await create("t", "antigravity", await chosen("antigravity", "g-hydro-high", "low", "plan"), 4_000)).toMatchObject({ state: "verified",
      actual: { mode: "plan", model: "g-hydro-high", effort: "low" } });
    mode("trusted other");
    expect(await create("s", "antigravity", await chosen("antigravity", "g-hydro-high", "low", "plan"), 2_000)).toEqual({ state: "mismatch", field: "effort", requested: "low", actual: "high" });
    client.close();
  }, LONG);

  it("다름·못 읽음·일찍 끝남 — 그 칸을 답하고 띄운 것만 치운다 · 이름은 바로 다시 쓸 수 있다", async () => {
    const { client, create, chosen } = await connect();
    mode("other");
    expect(await create("s", "codex", await chosen("codex", "m-one", "low"), 3_000)).toEqual({ state: "mismatch", field: "effort", requested: "low", actual: "high" });
    await nothingPublic("s");
    mode("blank");
    expect(await create("s", "antigravity", { mode: "plan" }, 2_000)).toEqual({ state: "unverified" });
    await nothingPublic("s");
    mode("exit");
    expect(await create("s", "claude-code", { mode: "plan" })).toEqual({ state: "failed", reason: "exited" });
    await nothingPublic("s");
    const before = spawned().length;
    // Codex 의 네트워크 권한은 화면으로 가를 수 없어 알리지 않는다 — 띄우지 않고 답한다.
    expect(await create("s", "codex", { mode: "network" })).toEqual({ state: "changed", field: "mode" });
    expect(spawned()).toHaveLength(before);
    mode("");
    expect(await create("s", "claude-code", { mode: "plan" })).toMatchObject({ state: "verified", actual: { mode: "plan" }, name: "s" });
    client.close();
  }, LONG);

  it("조회 뒤 달라짐 — 참조·만들기 id·권한·다른 연결·다시 쓴 참조·사라진 모델·사라진 권한은 띄우지 않는다", async () => {
    const { client, create, chosen, query } = await connect();
    const other = await connect();
    const context = { state: "changed", field: "context" };
    const body = await chosen("codex", "m-one", "low");
    expect(await create("s", "codex", { ...body, selection: { ...body.selection, context: randomUUID() } })).toEqual(context);
    expect(await create("s", "codex", body), "앞 시도가 참조를 썼다").toEqual(context);
    expect(await create("s", "codex", { ...await chosen("codex", "m-one"), createId: randomUUID() })).toEqual(context);
    expect(await create("s", "antigravity", { ...await chosen("antigravity", "g-hydro-high", "low"), mode: "plan" })).toEqual(context);
    expect(await other.create("s", "codex", await chosen("codex", "m-one"))).toEqual(context);
    const old = await chosen("codex", "m-one");
    await query("codex");
    expect(await create("s", "codex", old), "새 조회가 앞 참조를 버렸다").toEqual(context);
    expect(await create("s", "codex", await chosen("codex", "no-such"))).toEqual({ state: "changed", field: "model" });
    expect(await create("s", "codex", await chosen("codex", "m-two", "max"))).toEqual({ state: "changed", field: "effort" });
    writeFileSync(home("help-agy"), "  --mode     (auto)\n");
    expect(await create("s", "antigravity", { mode: "plan" })).toEqual({ state: "changed", field: "mode" });
    // 계정·정책이 바뀌면(조회 비교값) 같은 모델이 있어도 띄우지 않는다.
    const signedIn = await chosen("codex", "m-one");
    expect(await create("s", "codex", { ...signedIn, env: { ...env(), FAKE_LAUNCH_SCENARIO: "provider" } })).toEqual(context);
    const again = await chosen("codex", "m-one");
    expect(await create("s", "codex", { ...again, env: { ...env(), FAKE_LAUNCH_SCENARIO: "no-account" } })).toMatchObject({ state: "authRequired" });
    expect(spawned()).toEqual([]);
    await nothingPublic("s");
    client.close();
    other.client.close();
  }, LONG);

  it("취소 — 확인 중에 요청한 쪽이 떠나거나 holder 를 끄면 띄운 것을 바로 치우고 공개하지 않는다", async () => {
    const { client, create } = await connect();
    mode("blank");
    const left = create("s", "antigravity", { mode: "plan" }).catch((error: { code: string }) => error.code);
    await until(() => spawned().length === 1, "agent spawned");
    client.close();
    await left;
    await nothingPublic("s");
    const second = await connect();
    const stopped = second.create("s", "antigravity", { mode: "plan" }).catch((error: { code: string }) => error.code);
    await until(() => spawned().length === 2, "second agent spawned");
    const started = Date.now();
    await ok("term", "kill-server");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await stopped).not.toMatchObject({ state: "verified" });
    await until(() => holderPids().length === 0 && daemonPids().length === 0, "holder gone");
    expect(spawned().every(({ pid }) => !alive(pid))).toBe(true);
    second.client.close();
  }, LONG);

  it("지난 기한은 아무것도 띄우지 않고, 기한 없는 요청은 실행하지 않는다", async () => {
    const { client, create, query } = await connect();
    await expect(create("s", "antigravity", { mode: "plan" }, -1)).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    await expect(query("codex", "mine", randomUUID(), -1)).rejects.toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    await expect(create("s", "antigravity", { mode: "plan", deadline: undefined })).rejects.toBeDefined();
    expect(lines("calls.log")).toEqual([]);
    client.close();
  }, LONG);
});

describe.runIf(VERIFIED)("기본 Agent — 기본값과 총괄", () => {
  it("고른 것이 없으면 지금 만들기 그대로 — 같은 셸 명령 · 외부 조회 0 · started", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const { client, create } = await connect();
    const made = await create("plain", "codex");
    const command = shellLineCommand("codex", env());
    expect(made).toMatchObject({ name: "plain", state: "started", command, role: "plain" });
    const same = await client.request({ op: "new", name: "today", cwd: rig.home, command, env: env(), kind: "user" }) as Data;
    const { state, ...rest } = made;
    expect(Object.keys(rest).sort()).toEqual(Object.keys(same).sort());
    await until(() => spawned().length === 2, "both started");
    expect(spawned().map(({ args }) => args)).toEqual([[], []]);
    expect(lines("calls.log").filter((line) => /--version|--help|app-server/.test(line))).toEqual([]);
    client.close();
  }, LONG);

  it("기본 지휘 규칙이 켜진 Claude·agy 는 확인한 뒤 웹 총괄과 같은 총괄이 된다(자동 수신 도구 등록 포함) · Codex·로컬 연결은 거절", async () => {
    await ok("term", "new", "keep", "--", "cat");
    const owner = { endpoint: "https://ainecto.test", userId: "user-a", subject: "person", pcId: "0b9a8c7d-1111-4222-8333-444455556666" };
    const body = (name: string, agent: string, agentMode: string): Data => ({ op: "agent-create", name, agent, mode: agentMode, main: true, channel: "c", createId: randomUUID(),
      cwd: rig.home, env: env(), deadline: Date.now() + 40_000 });
    const out = home("web.json");
    const holderLog = (): Data[] => lines(".ainecto/term/holder.log").map((line) => JSON.parse(line));
    mode("gate");
    writeFileSync(`${out}.plan`, JSON.stringify({ link: { owner, linkId: "l1" }, hold: true, steps: [
      { body: body("lead", "claude-code", "plan"), token: "link" },
      { body: body("agent", "antigravity", "acceptEdits"), token: "link" },
      { body: body("lead0", "claude-code", "mine"), token: "link" },
      { body: body("no", "codex", "mine"), token: "link" },
      { body: body("no", "claude-code", "plan") },
    ] }));
    await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, CALL, out, `${out}.plan`]);
    // 도구가 시작할 때 한 번뿐인 등록 요청이 확인 중에 온 뒤에야 상태줄을 그린다 — 그때까지 우편함은 열리지 않는다.
    await until(() => holderLog().some((record) => record.event === "request" && record.op === "mail-flow"), "mail tool asked while unlisted");
    expect(await names()).toEqual(["ainecto-pc"]);
    expect(holderLog().filter((record) => record.event === "response" && record.op === "mail-flow")).toEqual([]);
    writeFileSync(home("tui.go"), "");
    await until(() => existsSync(out), "bridge run");
    const { results } = JSON.parse(readFileSync(out, "utf8")) as { results: { ok: boolean; code?: string; data?: Data }[] };
    const rules = { role: "main", channel: "system", version: 1, applied: true };
    expect(results[0]).toMatchObject({ ok: true, data: { state: "verified", actual: { mode: "plan" }, role: "main", owner, rules, command: ["claude", "--permission-mode", "plan"] } });
    expect(results[1]).toMatchObject({ ok: true, data: { state: "verified", actual: { mode: "acceptEdits" }, role: "main", owner, rules, command: ["agy", "--mode", "accept-edits"], cols: 80, rows: 24 } });
    expect(results[2]).toMatchObject({ ok: true, data: { state: "started", role: "main", owner, rules, command: ["claude"] } });
    expect(results.slice(3)).toEqual([{ ok: false, code: "TERM_BAD_REQUEST" }, { ok: false, code: "TERM_BAD_REQUEST" }]);
    const argsOf = (name: string) => spawned().find((entry) => entry.name === name)!.args;
    expect(argsOf("lead")).toEqual(["--permission-mode", "plan", "--append-system-prompt", renderTermRules("main"), ...MAIL_TOOL_ARGS]);
    expect(argsOf("agent").slice(0, 3)).toEqual(["--mode", "accept-edits", "--add-dir"]);
    // 기다리던 등록이 공개 뒤 이어져 자동 수신이 켜진다.
    const registered = () => holderLog().filter((record) => record.event === "response" && record.op === "mail-flow" && record.ok).length;
    await until(() => registered() >= 2, "both Claude coordinators registered their mail tool");
    expect(holderLog().filter((record) => record.event === "response" && record.op === "mail-flow" && !record.ok)).toEqual([]);
    expect(holderLog().filter((record) => record.event === "agent_create").map(({ name, state }) => [name, state])).toEqual([["lead", "verified"], ["agent", "verified"]]);
    expect(manifest()).not.toContain("append-system-prompt");
  }, LONG);
});

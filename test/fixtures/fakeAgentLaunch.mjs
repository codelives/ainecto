// 시험용 기본 Agent 조회 대역(KAN-2042 순서 1) — 진짜 자식 프로세스. 첫 인자로 흉내 낼 프로그램을 고른다.
//   codex app-server      → 줄 하나 = JSON-RPC 하나(실측 모양: jsonrpc 칸 없음). 받은 method 를 FAKE_LAUNCH_LOG 에 한 줄씩 남긴다.
//   models                → agy models — stdout 에 FAKE_AGY_ROWS(JSON 배열의 «ID\t표시명» 줄), stderr 에 진행 안내.
//   --version             → 한 줄.
// FAKE_LAUNCH_SCENARIO(없으면 $HOME/scenario 의 낱말)로 동작을 고른다:
//   codex: ok(3페이지) · provider(config.model_provider 있음) · repeat-cursor · page-error · empty · no-account · crash · hang · policy · dirty
//   agy  : ok · exit1 · hang · empty
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const chosen = join(homedir(), "scenario");
const scenario = process.env.FAKE_LAUNCH_SCENARIO ?? ((existsSync(chosen) && readFileSync(chosen, "utf8").trim()) || "ok");
const log = (line) => { if (process.env.FAKE_LAUNCH_LOG) appendFileSync(process.env.FAKE_LAUNCH_LOG, `${line}\n`); };
log(`pid ${process.pid} ${JSON.stringify(args)}`);

if (args[0] === "--version") {
  process.stdout.write("fake 9.9.9\n");
  process.exit(0);
}

if (args[0] === "models") {
  process.stderr.write("Loading models...\n");
  if (scenario === "hang") setInterval(() => {}, 1000);
  else if (scenario === "exit1") { process.stderr.write("boom\n"); process.exit(1); }
  else {
    const rows = scenario === "empty" ? [] : JSON.parse(process.env.FAKE_AGY_ROWS ?? "[]");
    process.stdout.write(rows.map((row) => `${row}\n`).join(""));
    process.exit(0);
  }
} else if (args[0] === "app-server") {
  if (scenario === "crash") process.exit(3);
  const effort = (...names) => names.map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort }));
  const model = (id, efforts, extra = {}) => ({ id, model: id, displayName: id.toUpperCase(), hidden: false, isDefault: false,
    defaultReasoningEffort: "medium", supportedReasoningEfforts: effort(...efforts), ...extra });
  const PAGES = {
    "": { data: [model("m-one", ["low", "medium", "high", "persistent"]), model("m-two", ["low", "high", "ultra"])], nextCursor: "c1" },
    c1: { data: [model("m-three", ["medium"])], nextCursor: "c2" },
    c2: { data: [model("m-four", [])], nextCursor: null },
  };
  const DIRTY = { data: [
    model("m-one", ["low", "low", "high"]),
    model("m-one", ["max"]),                                   // 같은 id 다시 — 앞의 것만
    model("m-alias", ["low"], { model: "m-real" }),            // id ≠ model — 검증된 매핑 없음
    model("m-hidden", ["low"], { hidden: true }),
    model("-m-dash", ["low"]),                                 // 옵션으로 읽힐 값
    model("m-bad-effort", ["low", "x y", ""]),
  ], nextCursor: null };
  const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  createInterface({ input: process.stdin }).on("line", (line) => {
    const message = JSON.parse(line);
    log(`method ${message.method} ${JSON.stringify(message.params ?? {})}`);
    if (message.id === undefined) return;
    const answer = (result) => out({ id: message.id, result });
    const fail = (code, text) => out({ id: message.id, error: { code, message: text } });
    switch (message.method) {
      case "initialize": return answer({ userAgent: "fake" });
      case "account/read":
        return answer(scenario === "no-account" ? { account: null, requiresOpenaiAuth: true }
          : { account: { type: "chatgpt", planType: "pro" }, requiresOpenaiAuth: true });
      case "config/read":
        return answer({ config: { model_provider: scenario === "provider" ? "my-provider" : null }, origins: {} });
      case "configRequirements/read":
        return answer({ requirements: scenario === "policy"
          ? { allowedSandboxModes: ["read-only"], allowedApprovalPolicies: ["on-request"] } : null });
      case "model/list": {
        if (scenario === "hang") return;
        if (scenario === "empty") return answer({ data: [], nextCursor: null });
        if (scenario === "dirty") return answer(DIRTY);
        const cursor = message.params?.cursor ?? "";
        if (scenario === "repeat-cursor") return answer({ data: [model(`m-${cursor || "first"}`, [])], nextCursor: "same" });
        if (scenario === "page-error" && cursor === "c1") return fail(-32600, "invalid cursor");
        const page = PAGES[cursor];
        return page ? answer(page) : fail(-32600, "invalid cursor");
      }
      default: return fail(-32601, `unexpected ${message.method}`);
    }
  });
} else {
  process.exit(2);
}

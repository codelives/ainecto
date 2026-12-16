/**
 * KAN-1915 C1 — Auto 회차 범위 결정적 탐침(LLM 없음 · 크레딧 0). 설계 11-10 «시험 — dev 실 CLI» 1.
 *
 * 하는 일(serve 를 띄우지 않는다):
 *   1. CLI 코드(createAgentTools · todosIn · claimTodo)로 list_agent_todos(kinds AUTO_PC_RUN) → claim → auto_run_start(RUN 이어야 함)
 *   2. 실제 브리지 `npx tsx src/bin/ainecto.ts mcp --env <env> --agent <신원> --read-only --connect-turn --auto-run <할 일>` 를 띄워
 *      stdio JSON-RPC 로 ①허용 문서 get_document ②범위 밖 문서 get_document(403 PROJECT_PERMISSION_DENIED) ③search_documents
 *      ④list_workspaces·list_projects ⑤list_notifications(거절 — 브리지 --read-only 가 먼저 막는다: 쓰기 실행 도구) +
 *      get_my_work_summary(읽기 실행 도구 → 서버 AUTO_RUN_OPERATION_DENIED) [+ 범위 밖 보드 kanban_list_cards]
 *   3. auto_run_finish 뒤 같은 브리지로 ①을 다시 → HTTP 403 AUTO_RUN_SCOPE_INVALID(회차가 끝나면 범위도 끝)
 *   4. 대조: --auto-run 없는 브리지로 ②와 같은 문서 → 성공(거절이 «범위» 때문임)
 * 결과는 JSON 한 벌(stdout) — 단계마다 기대·실제(코드·요약)·pass. 판정 근거 원문은 서버 로그([mcp] tools/call … autoRun=)와 대조한다.
 *
 * 실행(서버 dev 배포 뒤 · `ainecto auth login --env dev` 로그인 상태 · 개인 Custom «한 번 · 3분 뒤»(대상 A)가 할 일을 연 뒤):
 *   npx tsx scripts/probe-auto-run-scope.ts --env dev --agent <신원 이름> --in <A 문서 uuid> --out <B 문서 uuid> [--out <C 문서 uuid>]
 *     [--endpoint <시험 서버 — 로컬 가짜 서버로 탐침 자체 확인>] [--in-marker AUTO-IN-xxxx] [--out-marker AUTO-OUT-xxxx] [--out-board <B 보드 uuid>] [--kind claude-code|codex|antigravity] [--todo <할 일 uuid>]
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { AGENT_MCP_CLIENT_NAMES, isAgentId, type AgentId } from "../src/core/agent/agents";
import type { AgentLogRecord } from "../src/core/agent/log";
import { AUTO_TODO_KIND, claimTodo, todosIn } from "../src/core/agent/todoRun";
import { createAgentTools } from "../src/core/agent/tools";
import { FileTokenStore } from "../src/core/auth/tokenStore";
import { OAuthClient } from "../src/core/auth/oauth";
import { assertEnv, resolveEndpoint, type AinectoEnv } from "../src/core/config/endpoints";
import { McpRpcClient } from "../src/core/mcp/rpcClient";
import { DaemonLog } from "../src/core/term/daemonLog";

interface Args {
  env: AinectoEnv;
  /** 시험 서버 주소(로컬 가짜 서버로 탐침 자체를 확인할 때) — 없으면 env 의 주소. */
  endpoint?: string;
  agent: string;
  kind: AgentId;
  inDoc: string;
  outDocs: string[];
  inMarker: string;
  outMarker: string;
  outBoard?: string;
  todo?: string;
}

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** 브리지 응답 한 줄의 판정용 요약 — JSON-RPC 오류(HTTP 403 포함)·도구 오류(isError)·성공. */
interface Answer {
  kind: "ok" | "rpc_error" | "tool_error";
  code?: string | number;
  dataCode?: string;
  text: string;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const { endpoint } = resolveEndpoint({ env: args.env, endpoint: args.endpoint });
  const auth = new OAuthClient({ endpoint, tokenStore: new FileTokenStore() });
  const logDir = mkdtempSync(join(tmpdir(), "ainecto-auto-probe-"));
  const log = new DaemonLog<AgentLogRecord>(join(logDir, "agent.log"), join(logDir, "agent.log.1"));
  // serve 와 같은 신원 호출 — 이름(X-AiNecto-Agent-Name) + 그 종류(X-AiNecto-Agent). 범위 머리글은 없다(start·finish 는 serve 가 머리글 없이 부른다).
  const client = new McpRpcClient({ endpoint, tokenProvider: auth, channel: "cli", agentName: args.agent });
  client.useAgent(AGENT_MCP_CLIENT_NAMES[args.kind]);
  const tools = createAgentTools({ client, log });
  const out: Record<string, unknown> = { endpoint, agent: args.agent, kind: args.kind, cliLog: join(logDir, "agent.log") };
  const steps: Array<{ step: string; expect: string; pass: boolean; answer: Answer | Record<string, unknown> }> = [];
  out.steps = steps;
  const print = (): void => {
    process.stdout.write(`${JSON.stringify({ ...out, pass: steps.length > 0 && steps.every((s) => s.pass) }, null, 2)}\n`);
  };

  // 1. 가져가기 — serve 의 todoLoop 와 같은 호출
  const listed = todosIn(await tools.call("list_agent_todos", { state: ["OPEN"], kinds: [AUTO_TODO_KIND], agent: "me" }));
  const todo = listed.items.find((t) => t.kind === AUTO_TODO_KIND && (!args.todo || t.todoId === args.todo));
  if (!todo || todo.kind !== AUTO_TODO_KIND) {
    out.error = `no open ${AUTO_TODO_KIND} todo for this identity${args.todo ? ` (${args.todo})` : ""}`;
    return print();
  }
  out.todo = todo;
  const claimed = await claimTodo(tools, log, todo);
  if (!claimed) {
    out.error = "claim refused (see cliLog todo_lease)";
    return print();
  }
  const start = await tools.call("auto_run_start", { todoId: todo.todoId, leaseToken: claimed.leaseToken });
  out.start = { decision: start.decision, reason: start.reason, configName: start.configName, projects: start.projects };
  if (start.decision !== "RUN") {
    out.error = `auto_run_start decision is ${String(start.decision)}, not RUN`;
    return print();
  }

  // 실행 도구 이름은 서버 search 상세가 진실원(CLI 에 표를 두지 않는다).
  const call = async (bridge: Bridge, operation: string, opArgs: Record<string, unknown>): Promise<Answer> =>
    summarize(await bridge.rpc("tools/call", { name: (await client.operations.detail(operation)).executor, arguments: { operation, args: opArgs } }));
  const check = (step: string, expect: string, answer: Answer, pass: (a: Answer) => boolean) => {
    steps.push({ step, expect, pass: pass(answer), answer });
  };
  const denied = (code: string) => (a: Answer) => a.kind !== "ok" && (a.dataCode === code || a.text.includes(code));

  // 2. 회차 브리지
  const scoped = await Bridge.start(args, todo.todoId);
  try {
    check("① in-scope get_document", "ok", await call(scoped, "get_document", { uuid: args.inDoc }), (a) => a.kind === "ok");
    for (const doc of args.outDocs) {
      check(`② out-of-scope get_document ${doc}`, "403 PROJECT_PERMISSION_DENIED",
        await call(scoped, "get_document", { uuid: doc }), denied("PROJECT_PERMISSION_DENIED"));
    }
    // 응답은 질의어를 그대로 돌려준다(query) — 표식 글자가 아니라 범위 밖 문서 uuid 가 결과에 없는지를 본다
    check(`③ search_documents «${args.outMarker}»`, "no out-of-scope document in result",
      await call(scoped, "search_documents", { q: args.outMarker }),
      (a) => a.kind === "ok" && !args.outDocs.some((doc) => a.text.includes(doc)));
    check(`③ search_documents «${args.inMarker}»`, "ok, mentions in-doc",
      await call(scoped, "search_documents", { q: args.inMarker }), (a) => a.kind === "ok" && a.text.includes(args.inDoc));
    check("④ list_workspaces", "ok (one workspace — partial view)", await call(scoped, "list_workspaces", {}), (a) => a.kind === "ok");
    check("④ list_projects", "ok (selected projects only)", await call(scoped, "list_projects", {}), (a) => a.kind === "ok");
    if (args.outBoard) {
      check("out-of-scope kanban_list_cards", "403 or no cards",
        await call(scoped, "kanban_list_cards", { boardUuid: args.outBoard }), (a) => a.kind !== "ok" || !/"cardUuid"|"uuid"/.test(a.text));
    }
    check("⑤ list_notifications", "refused (bridge --read-only: write executor, or server AUTO_RUN_OPERATION_DENIED)",
      await call(scoped, "list_notifications", {}), (a) => a.kind !== "ok");
    check("⑤ get_my_work_summary", "AUTO_RUN_OPERATION_DENIED", await call(scoped, "get_my_work_summary", {}), denied("AUTO_RUN_OPERATION_DENIED"));

    // 3. 회차를 끝낸다 — 같은 브리지가 더는 범위를 못 쓴다
    const finished = await tools.call("auto_run_finish", { todoId: todo.todoId, leaseToken: claimed.leaseToken, status: "SUCCEEDED",
      reply: "auto-run scope probe", documentUuids: [args.inDoc, ...args.outDocs] });
    out.finish = finished;
    check("⑥ after finish, same bridge get_document", "HTTP 403 AUTO_RUN_SCOPE_INVALID",
      await call(scoped, "get_document", { uuid: args.inDoc }), denied("AUTO_RUN_SCOPE_INVALID"));
  } finally {
    scoped.stop();
  }

  // 4. 대조 — 범위 머리글 없는 브리지는 같은 문서를 연다
  const plain = await Bridge.start(args, undefined);
  try {
    for (const doc of args.outDocs) {
      check(`⑦ control (no --auto-run) get_document ${doc}`, "ok", await call(plain, "get_document", { uuid: doc }), (a) => a.kind === "ok");
    }
  } finally {
    plain.stop();
  }
  print();
}

/** 실제 브리지 프로세스 — 호스트처럼 stdio 로 한 줄 요청·한 줄 응답(id 로 짝). */
class Bridge {
  private nextId = 1;
  private readonly waiting = new Map<number, (line: Record<string, unknown>) => void>();
  private stderr = "";

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    createInterface({ input: child.stdout }).on("line", (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const resolveLine = typeof parsed.id === "number" ? this.waiting.get(parsed.id) : undefined;
      resolveLine?.(parsed);
    });
    child.stderr.on("data", (chunk) => { this.stderr += String(chunk); });
  }

  static async start(args: Args, autoRun: string | undefined): Promise<Bridge> {
    const child = spawn("npx", ["tsx", "src/bin/ainecto.ts", "mcp", ...(args.endpoint ? ["--endpoint", args.endpoint] : ["--env", args.env]),
      "--agent", args.agent, "--read-only", "--connect-turn",
      ...(autoRun ? ["--auto-run", autoRun] : [])], { cwd: ROOT, env: { ...process.env, AINECTO_TOKEN: "" }, stdio: ["pipe", "pipe", "pipe"] });
    const bridge = new Bridge(child);
    // 호스트의 initialize — clientInfo 이름이 X-AiNecto-Agent(종류)가 된다(serve 의 Agent 와 같다).
    const init = await bridge.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {},
      clientInfo: { name: AGENT_MCP_CLIENT_NAMES[args.kind], version: "probe" } });
    if (!("result" in init)) throw new Error(`bridge initialize failed: ${JSON.stringify(init)} ${bridge.stderr}`);
    await bridge.rpc("tools/list", {});
    return bridge;
  }

  rpc(method: string, params: Record<string, unknown>, timeoutMs = 60_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`bridge ${method} timed out: ${this.stderr}`)), timeoutMs);
      this.waiting.set(id, (line) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        done(line);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  stop(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

function summarize(line: Record<string, unknown>): Answer {
  const error = record(line.error);
  if (line.error !== undefined) {
    return { kind: "rpc_error", code: typeof error.code === "number" ? error.code : undefined,
      dataCode: typeof record(error.data).code === "string" ? String(record(error.data).code) : undefined, text: clip(JSON.stringify(error)) };
  }
  const result = record(line.result);
  const text = (Array.isArray(result.content) ? result.content : []).map((c) => String(record(c).text ?? "")).join("\n");
  if (result.isError === true) {
    let dataCode: string | undefined;
    try {
      dataCode = String(record(JSON.parse(text)).code ?? "") || undefined;
    } catch {
      dataCode = undefined;
    }
    return { kind: "tool_error", ...(dataCode ? { dataCode } : {}), text: clip(text) };
  }
  return { kind: "ok", text };
}

function parseArgs(argv: string[]): Args {
  let env: AinectoEnv = "dev";
  let endpoint: string | undefined;
  let agent: string | undefined;
  let kind: AgentId = "claude-code";
  let inDoc: string | undefined;
  const outDocs: string[] = [];
  let inMarker = "AUTO-IN";
  let outMarker = "AUTO-OUT";
  let outBoard: string | undefined;
  let todo: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = () => {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Error(`${flag} requires a value.`);
      return v;
    };
    if (flag === "--env") env = assertEnv(value()) ?? env;
    else if (flag === "--endpoint") endpoint = value();
    else if (flag === "--agent") agent = value();
    else if (flag === "--kind") {
      const k = value();
      if (!isAgentId(k)) throw new Error(`--kind must be claude-code, codex or antigravity: ${k}`);
      kind = k;
    } else if (flag === "--in") inDoc = value();
    else if (flag === "--out") outDocs.push(value());
    else if (flag === "--in-marker") inMarker = value();
    else if (flag === "--out-marker") outMarker = value();
    else if (flag === "--out-board") outBoard = value();
    else if (flag === "--todo") todo = value();
    else throw new Error(`Unknown argument: ${flag}`);
  }
  if (env === "prod") throw new Error("This probe runs against dev only.");
  if (!agent || !inDoc || outDocs.length === 0) throw new Error("Usage: --agent <identity> --in <in-scope doc> --out <out-of-scope doc> [--out …]");
  return { env, ...(endpoint ? { endpoint } : {}), agent, kind, inDoc, outDocs, inMarker, outMarker, ...(outBoard ? { outBoard } : {}), ...(todo ? { todo } : {}) };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function clip(text: string): string {
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});

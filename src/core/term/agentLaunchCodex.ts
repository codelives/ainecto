import { codexAuthFromAccount, codexInitializeParams } from "../agent/codexArgs";
import { CLI_VERSION } from "../version";
import { isLaunchValue, MODE_MINE, screenLinesFromBottom, type AgentActualReader, type AgentLaunchAdapter, type AgentMode, type AgentModel,
  type AgentOptions } from "./agentLaunchModel";
import { stoppedOptions, superviseChild, type ChildIo } from "./agentLaunchRun";

/**
 * Codex 기본 Agent 어댑터(KAN-2042 순서 1 — 첫 구현 대상). 조회 = 별도 `codex app-server` stdio 에서
 * initialize → initialized → account/read{refreshToken:false} → config/read → configRequirements/read → model/list(끝까지) 뒤 stdin 을 닫는다.
 * ★thread/start · thread/resume · turn/start 는 부르지 않는다(대화·이력 0 — 설계 2.2 · 2.4). 사용자 config.toml 을 쓰지 않는다.
 */

/** 권한 — 웹이 쓰던 결재 목록(Ryan 11-30 · RES 5590ee65 · 12-17)을 PC 로 옮긴 것. sandbox·approval 은 정책 대조용 사실. */
interface CodexMode extends AgentMode {
  /** 정책(allowedSandboxModes · allowedApprovalPolicies)과 대조할 값. 없으면 정책이 있을 때 확인할 수 없어 뺀다. */
  policy?: { sandbox: string; approval: string };
  /** 이 권한일 때 {@link CODEX_DISPLAY} 상태줄에 그려지는 «권한»·«승인» 글(실측 0.178.0). 없으면 화면으로 이 권한이라고 확인할 수 없어 알리지 않는다. */
  shown?: readonly [permissions: string, approval: string];
}

const NETWORK = ["-c", "sandbox_workspace_write.network_access=true"] as const;

const CODEX_MODES: readonly CodexMode[] = [
  { id: MODE_MINE, args: [] },
  { id: "readOnly", args: ["-s", "read-only", "-a", "on-request"], policy: { sandbox: "read-only", approval: "on-request" },
    shown: ["Read Only", "Ask for approval"] },
  { id: "workspace", args: ["-s", "workspace-write", "-a", "on-request"], policy: { sandbox: "workspace-write", approval: "on-request" },
    shown: ["Workspace", "Ask for approval"] },
  // 네트워크를 연 두 권한은 «Custom permissions» 로만 그려진다 — 사용자 설정이 만든 다른 권한과 가를 수 없어 shown 이 없다.
  { id: "network", args: ["-s", "workspace-write", "-a", "on-request", ...NETWORK], notes: ["otherTerminal"],
    policy: { sandbox: "workspace-write", approval: "on-request" } },
  // AI 검토 — 승인 경로가 자동 검토(approvals_reviewer)라 정책의 승인 목록과 대조할 값이 없다.
  { id: "approveForMe", args: ["--approve-for-me", ...NETWORK], notes: ["otherTerminal", "reviewUsage"] },
  { id: "fullAccess", args: ["-s", "danger-full-access", "-a", "never"], danger: true, policy: { sandbox: "danger-full-access", approval: "never" },
    shown: ["Full Access", "never"] },
];

/**
 * 고른 권한을 첫 화면에서 읽으려고 이번 실행에만 붙이는 상태줄(Ryan 12-22 결정) — 사용자 config.toml 은 쓰지 않는다. 권한·승인을 폴더 앞에 둔다: 웹 세션 폴더는 길어서
 * (100자 안팎) 80칸이면 폴더가 다음 줄로 넘어간다.
 */
const CODEX_DISPLAY = ["-c", 'tui.status_line=["model-with-reasoning","permissions","approval-mode","current-dir"]'] as const;

/**
 * configRequirements/read 의 requirements → 허용되는 권한(순수). 요구가 없으면(null) 전부.
 * 요구가 있으면 «기존 설정 사용»과, 샌드박스·승인이 둘 다 허용 목록 안(목록이 null 이면 그 축은 제한 없음)인 권한만. 대조할 값이 없는 권한은 뺀다.
 */
export function codexModesAllowedBy(requirements: unknown): AgentMode[] {
  const strip = ({ id, args, danger, notes }: CodexMode): AgentMode => ({ id, args, ...(danger ? { danger } : {}), ...(notes ? { notes } : {}) });
  if (!requirements || typeof requirements !== "object") return CODEX_MODES.map(strip);
  const { allowedSandboxModes, allowedApprovalPolicies } = requirements as { allowedSandboxModes?: unknown; allowedApprovalPolicies?: unknown };
  const allows = (list: unknown, value: string) => !Array.isArray(list) || list.includes(value);
  return CODEX_MODES.filter((mode) => mode.id === MODE_MINE
    || (mode.policy !== undefined && allows(allowedSandboxModes, mode.policy.sandbox) && allows(allowedApprovalPolicies, mode.policy.approval)))
    .map(strip);
}

/** 단계 값 — 설정 값(`model_reasoning_effort=<값>`)으로 넘기므로 낱말 글자만. */
const EFFORT = /^[A-Za-z0-9_-]+$/;

/**
 * model/list 의 data(모든 페이지를 원래 순서로 이은 것) → 후보(순수). 숨김·id≠model(검증된 매핑 없음)·argv 로 못 넘기는 값·같은 id 재등장은 버린다.
 * 단계는 원래 순서 · 중복 한 번. 추천값(isDefault · defaultReasoningEffort)은 선택값으로 채우지 않는다 — 단계 없는 행이 «추론 수준 기본값»이다.
 */
export function codexOptionsFrom(entries: readonly unknown[], requirements: unknown): AgentOptions {
  const modes = codexModesAllowedBy(requirements);
  const models: AgentModel[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const { id, model, displayName, hidden, supportedReasoningEfforts } = entry as Record<string, unknown>;
    if (hidden === true || id !== model || !isLaunchValue(model) || models.some((known) => known.id === model)) continue;
    const efforts = (Array.isArray(supportedReasoningEfforts) ? supportedReasoningEfforts : [])
      .map((option) => (option && typeof option === "object" ? (option as { reasoningEffort?: unknown }).reasoningEffort : undefined))
      .filter((effort): effort is string => typeof effort === "string" && EFFORT.test(effort))
      .filter((effort, index, all) => all.indexOf(effort) === index);
    models.push({
      id: model,
      label: typeof displayName === "string" && displayName.trim() !== "" ? displayName : model,
      choices: [{ args: ["-m", model] }, ...efforts.map((effort) => ({ effort, args: ["-m", model, "-c", `model_reasoning_effort=${effort}`] }))],
    });
  }
  return models.length === 0 ? { state: "unsupported", modes, reason: "noModels" } : { state: "ready", modes, models };
}

class RpcError extends Error {
  constructor(readonly method: string, readonly code: number | string) {
    super(`${method} failed (${code})`);
  }
}

/** 줄 하나 = JSON-RPC 하나(jsonrpc 칸 없음 — 실측 모양). Codex 가 묻는 요청은 이 조회에서 답할 것이 없어 거절한다. */
class LineRpc {
  private nextId = 0;
  private readonly waiting = new Map<number, { method: string; resolve(result: Record<string, unknown>): void; reject(error: Error): void }>();

  constructor(private readonly write: (message: unknown) => boolean) {}

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.nextId += 1;
    const id = this.nextId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { method, resolve, reject });
      if (!this.write({ id, method, ...(params ? { params } : {}) })) this.settle(id, new RpcError(method, "notRunning"));
    });
  }

  notify(method: string): void {
    this.write({ method });
  }

  onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.id !== undefined && typeof message.method === "string") {
      this.write({ id: message.id, error: { code: -32601, message: "agent option query does not answer requests" } });
      return;
    }
    if (typeof message.id !== "number") return;
    const waiting = this.waiting.get(message.id);
    const error = message.error as { code?: unknown } | undefined;
    if (error) this.settle(message.id, new RpcError(waiting?.method ?? "?", typeof error.code === "number" ? error.code : "error"));
    else this.settle(message.id, undefined, message.result && typeof message.result === "object" ? (message.result as Record<string, unknown>) : {});
  }

  failAll(reason: string): void {
    for (const [id, waiting] of [...this.waiting]) this.settle(id, new RpcError(waiting.method, reason));
  }

  private settle(id: number, error: Error | undefined, result?: Record<string, unknown>): void {
    const waiting = this.waiting.get(id);
    if (!waiting) return;
    this.waiting.delete(id);
    if (error) waiting.reject(error);
    else waiting.resolve(result ?? {});
  }
}

async function listAll(rpc: LineRpc, cwd: string): Promise<AgentOptions> {
  await rpc.request("initialize", codexInitializeParams(CLI_VERSION));
  rpc.notify("initialized");
  const account = await rpc.request("account/read", { refreshToken: false });
  const auth = codexAuthFromAccount(account);
  if (!auth.ready) return { state: "authRequired", reason: "notSignedIn" };
  const config = (await rpc.request("config/read", { cwd, includeLayers: false })).config as { model_provider?: unknown } | undefined;
  const provider = typeof config?.model_provider === "string" ? config.model_provider : undefined;
  const { requirements } = await rpc.request("configRequirements/read");
  const entries: unknown[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await rpc.request("model/list", { includeHidden: false, ...(provider ? { modelProvider: provider } : {}), ...(cursor ? { cursor } : {}) });
    if (Array.isArray(page.data)) entries.push(...(page.data as unknown[]));
    cursor = typeof page.nextCursor === "string" && page.nextCursor !== "" ? page.nextCursor : undefined;
    if (cursor !== undefined) {
      if (seen.has(cursor)) return { state: "failed", reason: "repeatedCursor" };
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  const options = codexOptionsFrom(entries, requirements);
  return options.state === "ready" ? { ...options, basis: JSON.stringify([account, provider ?? null, requirements ?? null]) } : options;
}

function start(io: ChildIo, cwd: string): { line(line: string): void; done: Promise<AgentOptions> } {
  const rpc = new LineRpc((message) => io.write(message));
  const exited = io.exited.then((exit): AgentOptions => {
    rpc.failAll("exited");
    return { state: "failed", reason: exit.spawnError ? `spawn:${exit.spawnError}` : `exit:${exit.code ?? exit.signal}` };
  });
  const listed = listAll(rpc, cwd).catch((error: unknown): AgentOptions =>
    ({ state: "failed", reason: error instanceof RpcError ? `rpc:${error.method}:${error.code}` : "error" }));
  return { line: (line) => rpc.onLine(line), done: Promise.race([listed, exited]) };
}

/**
 * 첫 입력 전 판독(순수) — TUI 입력 칸 아래 상태줄 «<표시명> <단계> · <폴더>»(실측 0.178.0: 기본 «GPT-6.3-Astra high · ~/…» ·
 * `-m gpt-6.1-sol -c model_reasoning_effort=low` 이면 «GPT-6.1-Sol low · ~/…»). 표시명은 이번 조회의 displayName(=label)과 가장 긴 일치로 잇는다
 * (공백 든 표시명 포함 · 같은 표시명 둘이면 못 읽음). ★단계 자리의 낱말이 그 모델의 단계에 없으면 아직 읽지 않은 것이다 — 서버 설정이 오기 전
 * 0.1초쯤 실행 인자의 모델과 «default» 를 먼저 그린다(실측 0.178.0). 권한은 {@link CODEX_DISPLAY} 를 붙인 실행에서만 나온다({@link shownMode}) — 권한만
 * 골랐으면 후보 모델이 없어 권한만 읽는다.
 */
export const codexReadActual: AgentActualReader = (screen, { models }) => {
  const lines = screenLinesFromBottom(screen);
  for (const [index, line] of lines.entries()) {
    const text = line.trimStart();
    const mode = shownMode(text, lines[index + 1]);
    const matches = models.filter((model) => text.startsWith(`${model.label} `));
    if (matches.length === 0) {
      if (mode) return { mode };
      continue;
    }
    const longest = Math.max(...matches.map((model) => model.label.length));
    const best = matches.filter((model) => model.label.length === longest);
    const rest = /^(?:(\S+) )?· /.exec(text.slice(longest + 1));
    if (!rest) continue;
    if (best.length !== 1) return mode ? { mode } : {};
    const efforts = best[0]!.choices.flatMap((choice) => choice.effort ?? []);
    if (rest[1] && efforts.length > 0 && !efforts.includes(rest[1])) return undefined;
    return { model: best[0]!.id, ...(rest[1] ? { effort: rest[1] } : {}), ...(mode ? { mode } : {}) };
  }
  return undefined;
};

/**
 * 상태줄 «<모델 단계> · <권한> · <승인> · <폴더>» 의 권한 id(순수) — ★입력 칸 아래 선 바로 밑 줄만 본다(넘어온 폴더 줄의 글을 권한으로 읽지 않는다).
 * 두 칸이 아는 짝과 글자까지 같고 뒤에 구분점이 있을 때만 — 좁은 폭에서 넘어가거나 잘린 칸, 아직 «Permissions unknown», 사용자 설정 권한은 읽지 못한 것이다.
 */
function shownMode(text: string, above: string | undefined): string | undefined {
  if (!/^─+$/.test(above?.trim() ?? "")) return undefined;
  const [, permissions, approval, ...rest] = `${text.trimEnd()} `.split(" · ");
  return rest.length === 0 ? undefined : CODEX_MODES.find(({ shown }) => shown?.[0] === permissions && shown?.[1] === approval)?.id;
}

export const codexLaunchAdapter: AgentLaunchAdapter = {
  agent: "codex",
  modes: codexModesAllowedBy(null).filter(({ id }) => id === MODE_MINE || CODEX_MODES.some((mode) => mode.id === id && mode.shown)),
  display: CODEX_DISPLAY,
  async query(program, run) {
    const result = await superviseChild(run, program.path, ["app-server"], (io) => start(io, run.cwd));
    return result.ok ? result.value : stoppedOptions(result.stopped);
  },
  readActual: codexReadActual,
  reads: ["model", "effort", "mode"],
  readsBeforeTrust: true,
};

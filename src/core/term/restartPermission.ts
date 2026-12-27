import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { agyReadActual } from "./agentLaunchAgy";
import { claudeReadActual } from "./agentLaunchClaude";
import { agyStatusOf } from "./agyPrompt";
import type { TermAgentTool } from "./termRules";
import { webModeArgs, webModeIds } from "./webLaunch";

/**
 * «모든 세션 다시 시작»의 권한 — 그 세션의 «지금» 권한을 읽고, 처음 준 옵션과 견주어 다시 열 때 줄 옵션을 정한다. ★전보다 넓게 열지 않는다: 못 읽었거나 어느 쪽이 좁은지
 * 모르면 undefined 이고, 그 세션이 있으면 아무것도 닫지 않는다(restartPlan). 권한의 이름과 인자는 webLaunch 의 표 그대로다.
 *
 * 어디서 읽나(Claude 2.1.358 · Codex 0.178.0 · agy 1.6.4 실측):
 *   Claude  입력 칸 아래 권한 줄 — 안에서 바꾸는 즉시 바뀐다. 대화 파일의 `permission-mode` 는 다음 말을 걸 때와 끝날 때에야 적혀, 도는 동안에는 낡은 값일 수 있다.
 *   Codex   대화 파일의 `thread_settings_applied` — 바꾸는 즉시 붙는다. 말을 안 걸어 파일이 없으면 화면 머리로 «안 바꿨다»만 안다.
 *   agy     입력 칸 아래 상태줄의 모드 낱말. «모두 허용»(`--dangerously-skip-permissions`)은 모드와 따로인 옵션이다.
 */
export type PermissionNow = string | typeof UNCHANGED | undefined;

/** 이 프로세스가 뜬 뒤로 안에서 바꾸지 않았다 — 처음 준 그대로다. */
export const UNCHANGED = Symbol("unchanged");

/** 좁은 것부터 넓은 것까지. */
const WIDTH: Readonly<Record<TermAgentTool, Readonly<Record<string, number>>>> = {
  claude: { plan: 0, manual: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4 },
  codex: { readOnly: 0, workspace: 1, network: 2, approveForMe: 3, fullAccess: 4 },
  agy: { plan: 0, acceptEdits: 1, auto: 2 },
};

/** 처음 준 권한 옵션과 지금 권한 → 다시 열 때 줄 권한 옵션. 모르면 undefined. 순수 함수. */
export function permissionWords(tool: TermAgentTool, given: readonly string[], now: PermissionNow): string[] | undefined {
  if (now === UNCHANGED) return [...given];
  const to = now === undefined ? undefined : WIDTH[tool][now];
  if (now === undefined || to === undefined) return undefined;
  const start = startMode(tool, given);
  const from = start === undefined ? undefined : WIDTH[tool][start];
  if (given.length > 0 && from === undefined) return undefined;
  if (from !== undefined && from <= to) return [...given];
  const words = webModeArgs(tool, now);
  return words.length > 0 ? [...words] : undefined;
}

/** 처음 준 권한 옵션의 이름 — 표의 것과 뜻이 같다고 아는 모양만. 순수 함수. */
function startMode(tool: TermAgentTool, given: readonly string[]): string | undefined {
  const text = given.join(" ");
  switch (tool) {
    case "claude":
      return text === "--dangerously-skip-permissions" ? "bypassPermissions" : /^--permission-mode (\w+)$/.exec(text)?.[1]?.replace(/^default$/, "manual");
    case "agy":
      return webModeIds("agy").find((id) => id !== "mine" && webModeArgs("agy", id).join(" ") === text);
    case "codex": {
      const at = given.findIndex((word) => word === "-s" || word === "--sandbox");
      const asks = given.findIndex((word) => word === "-a" || word === "--ask-for-approval");
      if (at < 0) return webModeIds("codex").find((id) => id !== "mine" && webModeArgs("codex", id).join(" ") === text);
      // 승인을 따로 안 줬으면 Codex 의 기본(on-request) — 사용자 설정이 다르게 정했으면 지금 권한 쪽이 모르는 모양으로 걸린다.
      const pair = ["-s", given[at + 1], "-a", asks < 0 ? "on-request" : given[asks + 1]];
      const others = given.filter((_word, index) => ![at, at + 1, ...(asks < 0 ? [] : [asks, asks + 1])].includes(index));
      const words = [...pair, ...others].join(" ");
      return words === "-s danger-full-access -a never" ? "fullAccess" : webModeIds("codex").find((id) => id !== "mine" && webModeArgs("codex", id).join(" ") === words);
    }
  }
}

/** 화면의 글에서 — 입력 칸 아래의 권한 줄(Claude)·상태줄(agy). 창이 떠서 입력 칸이 없으면 undefined. 순수 함수. */
export function shownPermission(tool: "claude" | "agy", screen: readonly string[]): string | undefined {
  const under = underInput(screen, tool === "claude" ? "❯" : ">");
  const known = { models: [], modes: webModeIds(tool).map((id) => ({ id, args: webModeArgs(tool, id) })) };
  if (!under) return undefined;
  return tool === "claude" ? claudeReadActual(under, known)?.mode : agyReadActual([agyStatusOf(under) ?? ""], known)?.mode;
}

/** 맨 아래 입력 칸(두 선 사이, 화살표로 시작) 밑의 줄들. */
function underInput(screen: readonly string[], caret: string): string[] | undefined {
  const rule = (row: string): boolean => /^─{8,}/.test(row.trim());
  const rules = screen.flatMap((row, at) => rule(row) ? [at] : []);
  const [top = -1, bottom = -1] = rules.slice(-2);
  return top < 0 || !screen[top + 1]!.trimStart().startsWith(caret) ? undefined : screen.slice(bottom + 1).map((row) => row.trim()).filter((row) => row !== "");
}

/**
 * Codex 의 지금 권한 — 대화 파일이 있으면 이 프로세스가 뜬 뒤(since)의 마지막 기록. 뜬 뒤에 기록이 없으면 말도 안 걸고 바꾸지도 않은 것이다. 파일이 없으면 화면에
 * 처음의 머리(`permissions: …`)가 남아 있고 권한을 고른 흔적이 없을 때만 «안 바꿨다»고 한다.
 */
export async function codexPermission(rollout: string | undefined, since: number, screen: readonly string[] | undefined): Promise<PermissionNow> {
  if (rollout === undefined) {
    return screen?.some((row) => /^\W*permissions:\s+\S/.test(row)) && !screen.some((row) => /^\s*•.*\bpermission/i.test(row)) ? UNCHANGED : undefined;
  }
  let now: PermissionNow = UNCHANGED;
  for await (const line of createInterface({ input: createReadStream(rollout, "utf8"), crlfDelay: Infinity })) {
    if (!line.includes('"thread_settings_applied"')) continue;
    const record = JSON.parse(line) as { timestamp?: unknown; type?: unknown; payload?: { type?: unknown; thread_settings?: unknown } };
    if (record.type !== "event_msg" || record.payload?.type !== "thread_settings_applied") continue;
    const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
    if (Number.isNaN(at)) return undefined;
    if (at >= since) now = codexMode(record.payload.thread_settings);
  }
  return now;
}

/**
 * Codex 기록 한 줄의 권한 → 표의 이름. 표의 다섯 권한이 만드는 모양 그대로일 때만(0.178.0 실측) — 사용자가 정한 다른 권한 묶음은 다시 만들 수 없어 undefined. 순수 함수.
 */
export function codexMode(settings: unknown): string | undefined {
  const { approval_policy: approval, approvals_reviewer: reviewer, permission_profile: profile } = (settings ?? {}) as Record<string, unknown>;
  const { type, network, file_system: files } = (profile ?? {}) as { type?: unknown; network?: unknown; file_system?: { type?: unknown; entries?: unknown } };
  if (type === "disabled") return approval === "never" ? "fullAccess" : undefined;
  if (type !== "managed" || approval !== "on-request" || files?.type !== "restricted" || !Array.isArray(files.entries)) return undefined;
  const entries = files.entries as { access?: unknown; path?: { type?: unknown; value?: { kind?: unknown } } }[];
  const special = (access: string): unknown[] => entries.filter((entry) => entry.access === access && entry.path?.type === "special").map((entry) => entry.path!.value?.kind);
  if (!special("read").includes("root") || special("write").includes("root") || !entries.every(({ access }) => access === "read" || access === "write")) return undefined;
  const open = network === "enabled";
  if (!open && network !== "restricted") return undefined;
  if (entries.every(({ access }) => access === "read")) return entries.length === 1 && !open && reviewer === "user" ? "readOnly" : undefined;
  if (!["slash_tmp", "tmpdir"].every((kind) => special("write").includes(kind))) return undefined;
  return reviewer === "user" ? (open ? "network" : "workspace") : reviewer === "auto_review" && open ? "approveForMe" : undefined;
}

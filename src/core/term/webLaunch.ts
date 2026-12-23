/**
 * 웹 표준 실행의 옵션 한 벌(총괄 웹·resume 설계 «2.1» · 결재 1) — 도구별 허용 모드·모델·추론 수준의 검증과 실제 argv 를 여기 한 곳에서 만든다.
 * 다리(remoteChannel 봉인 본문)·holder(rules-new.intent 파서·실행 계획)가 같은 함수를 쓴다. 셸 문자열을 만들지 않는다 — 실제 OS 인용과 길이는
 * launch.planLaunch 가 본다. 순수 모듈(I/O 없음).
 */

import type { TermAgentTool } from "./termRules";

/** 웹에서 총괄로 열 수 있는 도구 — Codex 는 사용자 설정 덮어쓰기를 피하는 기존 정책대로 웹 총괄이 없다. */
export const WEB_MAIN_TOOLS = ["claude", "agy"] as const;
export type WebMainTool = (typeof WEB_MAIN_TOOLS)[number];

const CODEX_NETWORK = ["-c", "sandbox_workspace_write.network_access=true"] as const;

/**
 * 화면의 mode ID → 도구 인자(«mine» = 사용자 설정 그대로 · 인자 없음). front SESSION_TOOL_OPTIONS 와 계약 시험으로 맞춘다. 작업 세션(`term new --permission`)도 이 표다.
 * ★codex 의 fullAccess 만 웹(agentLaunchCodex)과 글이 다르다 — 작업 세션은 오르카와 같은 옵션 하나로, 웹은 첫 화면 대조를 실측한 `-s`·`-a` 로 연다(뜻은 같다).
 */
const MODE_ARGS: Readonly<Record<TermAgentTool, Readonly<Record<string, readonly string[]>>>> = {
  claude: {
    mine: [],
    manual: ["--permission-mode", "manual"],
    plan: ["--permission-mode", "plan"],
    acceptEdits: ["--permission-mode", "acceptEdits"],
    auto: ["--permission-mode", "auto"],
    bypassPermissions: ["--permission-mode", "bypassPermissions"],
  },
  codex: {
    mine: [],
    readOnly: ["-s", "read-only", "-a", "on-request"],
    workspace: ["-s", "workspace-write", "-a", "on-request"],
    network: ["-s", "workspace-write", "-a", "on-request", ...CODEX_NETWORK],
    approveForMe: ["--approve-for-me", ...CODEX_NETWORK],
    fullAccess: ["--dangerously-bypass-approvals-and-sandbox"],
  },
  agy: {
    mine: [],
    plan: ["--mode", "plan"],
    acceptEdits: ["--mode", "accept-edits"],
    auto: ["--mode", "auto"],
    bypassPermissions: ["--dangerously-skip-permissions"],
  },
};

/** 그 도구의 실행 권한 인자 — 웹 총괄({@link webCommand})·기본 Agent 어댑터(agentLaunch*)·작업 세션(workerDesk)이 같은 표를 쓴다. 순수 함수. */
export function webModeArgs(tool: TermAgentTool, mode: string): readonly string[] {
  return MODE_ARGS[tool][mode] ?? [];
}

/** 그 도구의 mode ID 전부. 순수 함수. */
export function webModeIds(tool: TermAgentTool): string[] {
  return Object.keys(MODE_ARGS[tool]);
}

/** 그 도구의 «모두 허용» — 작업 세션의 기본(Ryan 12-23 «셋 모두 바꾸기»). 순수 함수. */
export function fullAccessMode(tool: TermAgentTool): string {
  return tool === "codex" ? "fullAccess" : "bypassPermissions";
}

/** 추론 수준(두 도구 공통 `--effort`). */
export const WEB_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type WebEffort = (typeof WEB_EFFORTS)[number];

/** 사용자 명령 상한(결재 1) — 웹 미리보기(front isCommandLine)와 같은 2,000자. */
export const WEB_COMMAND_MAX_CHARS = 2000;

/** 모델 이름 — ASCII 영숫자와 `. _ : / @ [ ] -` · 첫 글자 `-` 금지(front modelWord 와 같은 문법). */
const MODEL_WORD = /^[A-Za-z0-9._:/@[\]][A-Za-z0-9._:/@[\]-]*$/;

/** 웹이 고른 옵션(봉인 본문·rules-new.intent 의 web 갈래가 같이 쓴다). */
export interface WebOptions {
  mode: string;
  model?: string;
  effort?: WebEffort;
}

export function isWebMainTool(value: unknown): value is WebMainTool {
  return WEB_MAIN_TOOLS.some((tool) => tool === value);
}

/**
 * 옵션 검증 — 그 도구가 받는 mode · 모델 문법 · 추론 수준 · 완성 명령 2,000자. 틀리면 무엇이 틀렸는지 한 줄, 맞으면 undefined. 순수 함수.
 * 모델은 받은 값 그대로 본다(앞뒤 공백·빈 값은 보내는 쪽이 정리한다 — 여기서 고쳐 받지 않는다).
 */
export function webOptionsProblem(tool: WebMainTool, options: WebOptions): string | undefined {
  if (!Object.hasOwn(MODE_ARGS[tool], options.mode)) return `"mode" must be one of ${webModeIds(tool).join(", ")} for ${tool}`;
  if (options.model !== undefined && (typeof options.model !== "string" || !MODEL_WORD.test(options.model))) {
    return `"model" must be one word of letters, digits and . _ : / @ [ ] - (not starting with -)`;
  }
  if (options.effort !== undefined && !WEB_EFFORTS.includes(options.effort)) return `"effort" must be one of ${WEB_EFFORTS.join(", ")}`;
  if (webCommand(tool, options).join(" ").length > WEB_COMMAND_MAX_CHARS) return `the command is longer than ${WEB_COMMAND_MAX_CHARS} characters`;
  return undefined;
}

/** 원래 명령(사용자가 고른 것 그대로 — 매니페스트·restore 에 남는다): `[tool, …mode, --model M, --effort E]`. 검증은 {@link webOptionsProblem}. 순수 함수. */
export function webCommand(tool: WebMainTool, options: WebOptions): string[] {
  return [tool, ...webModeArgs(tool, options.mode), ...(options.model !== undefined ? ["--model", options.model] : []),
    ...(options.effort !== undefined ? ["--effort", options.effort] : [])];
}

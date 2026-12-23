import type { AgentId } from "../agent/agents";
import type { AgentLaunchRun } from "./agentLaunchRun";

/**
 * ★기본 Agent 실행 설정의 꼴과 순수 판정 — 한 곳(KAN-2042 설계 `_workspace/kan2042-design.md` 4.2 · 7절 순서 1).
 * 후보는 PC 원본(조회 응답)에서만 나온다. 모델 이름·단계 목록을 코드에 두지 않는다. 웹은 고른 식별자만 보내고,
 * 실행 인자는 holder 가 여기 {@link agentLaunchArgv} 로 새로 계산한다(웹이 args·셸 문자열을 정하지 않는다).
 */

/** 권한 «기존 설정 사용» — 인자 없음. 이것에 모델 선택도 없으면 제약 없는 원래 기본 실행이다({@link judgeAgentLaunch} 의 started). */
export const MODE_MINE = "mine";

/** 이 PC 에서 띄울 기본 Agent 실행 파일 — PATH 에서 찾은 경로와 실경로·판(조회와 PTY 가 같은 것을 쓴다 · 설계 4.3-2). */
export interface AgentProgram {
  agent: AgentId;
  /** 실행 이름(claude · codex · agy). */
  command: string;
  /** PATH 에서 찾은 실행 파일 — 조회와 PTY 의 argv[0]. */
  path: string;
  /** 심볼릭 링크를 푼 실경로 — 환경 비교용(조회 뒤 바뀌었는지). */
  realPath: string;
  /** `--version` 첫 줄 — 못 읽었으면 undefined. */
  version: string | undefined;
}

/** 권한 안내 — otherTerminal = 다른 터미널 권한으로 실행될 수 있음 · reviewUsage = 자동 검토로 AI 사용량 추가(웹 문구 열쇠와 같은 글). */
export type AgentModeNote = "otherTerminal" | "reviewUsage";

/** 실행 권한 하나 — id 는 웹 문구 열쇠이자 고른 값. args 는 프로그램 이름 바로 뒤에 붙는다. */
export interface AgentMode {
  id: string;
  args: readonly string[];
  /** 확인 없이 실행 — 고른 동안 경고. */
  danger?: true;
  notes?: readonly AgentModeNote[];
}

/** 모델 하나의 실행 조합 — effort 가 없는 행이 «추론 수준 기본값»이다. 그런 행이 없으면 단계 선택이 필수다. */
export interface AgentChoice {
  effort?: string;
  args: readonly string[];
}

export interface AgentModel {
  /** 화면 키(원본 ID). */
  id: string;
  label: string;
  /** 원래 순서. */
  choices: readonly AgentChoice[];
}

/** 조회 상태 — 설계 4.2 `ready / unsupported / authRequired / timeout / failed`. reason 은 PC 로그·진단용 짧은 이름(원문 아님). */
export type AgentOptions =
  /** basis = 조회 때의 계정·제공자·정책 비교값(PC 안에서만 견준다 — 밖으로 싣지 않는다). 없으면 고른 값을 받지 않는다(설계 4.2 context). */
  | { state: "ready"; modes: readonly AgentMode[]; models: readonly AgentModel[]; basis?: string }
  /** 빈 목록·미지원도 정상 조회다 — 권한은 그대로 고를 수 있다. */
  | { state: "unsupported"; modes: readonly AgentMode[]; reason: string }
  | { state: "authRequired" | "timeout" | "failed"; reason: string };

/** 고른 값 — 권한만이면 selection 생략, 모델만이면 effort 생략(설계 4.2). 모델 없는 추론은 꼴로 막는다. */
export interface AgentLaunchRequest {
  mode: string;
  selection?: { model: string; effort?: string };
}

export type AgentArgvResult = { ok: true; argv: string[] } | { ok: false; field: "mode" | "model" | "effort" };

/** 실제로 적용된 값 — 첫 입력 전에 같은 PTY 에서 독립적으로 읽은 것만. 못 읽은 칸은 비운다. */
export interface AgentActual {
  model?: string;
  effort?: string;
  mode?: string;
}

export type AgentLaunchVerdict =
  | { state: "started" }
  /** field = 요청했지만 판독값에서 읽지 못한 칸(«확인할 수 없음») · 판독값 자체가 없으면 비운다. */
  | { state: "unverified"; field?: keyof AgentActual }
  | { state: "verified"; actual: AgentActual }
  | { state: "mismatch"; field: keyof AgentActual; requested: string; actual: string | undefined };

/**
 * 첫 입력 전 판독 — 같은 PTY 의 «지금 입력칸에 딸린» 상태줄(session.readStatus)에서만 실제 값을 읽는다. ★본문의 글은 여기 오지 않는다.
 * 표시 글 → 원본 ID 는 이번 조회 후보로만 잇는다(이름 목록 없음). 판독 줄이 아직 없으면 undefined. 읽은 줄에서 못 읽은 칸은 비운다.
 */
export type AgentActualReader = (status: readonly string[], candidates: { modes: readonly AgentMode[]; models: readonly AgentModel[] }) => AgentActual | undefined;

/**
 * 기본 Agent 어댑터 하나 — ★실제 환경 해석(agentLaunchRun.resolveAgentProgram) · 읽기 전용 후보 조회({@link query}) ·
 * 정규화·조합 검사(각 어댑터의 순수 함수) · argv 생성({@link agentLaunchArgv}) · 실제 값 판독({@link readActual})을 나눈다.
 */
export interface AgentLaunchAdapter {
  readonly agent: AgentId;
  /** 이 Agent 의 권한 전부(정책·도움말로 거르기 전). */
  readonly modes: readonly AgentMode[];
  /** 후보 조회(부수효과 — 외부 프로그램). 대화·이력·설정 파일을 만들지 않는 읽기만. 기한·취소·로그는 run 이 정한다. */
  query(program: AgentProgram, run: AgentLaunchRun): Promise<AgentOptions>;
  readonly readActual: AgentActualReader;
  /**
   * 고른 권한을 첫 화면에 그리게 하는 인자 — 권한을 골랐을 때 이번 실행에만 덧붙인다. 원래 명령(매니페스트·restore)과 웹 미리보기에는 없다. 없으면 그 앱이 늘 그린다.
   */
  readonly display?: readonly string[];
  /** 첫 입력 전에 화면에서 읽히는 칸 — 여기 없는 칸을 고르면 띄우지 않고 unverified 다. */
  readonly reads: readonly (keyof AgentActual)[];
  /**
   * 화면에 그려지지 않는 «모두 허용» 권한 id — 대조하지 않는다. 실행 인자는 도움말의 선언을 보고 붙였고, 적용되지 않았다면 더 묻는 쪽이라 고른 것보다 넓어지지 않는다.
   * ★더 좁은 권한은 넣지 않는다(적용되지 않으면 고른 것보다 넓다).
   */
  readonly undrawn?: readonly string[];
  /** 신뢰한 적 없는 폴더에서도 읽히는가 — 웹의 새 세션 폴더는 늘 그렇다. 아니면 권한을 광고하지 않는다(설계 4.3-5 «사람의 입력이 먼저 필요한 조합»). */
  readonly readsBeforeTrust: boolean;
}

/**
 * 도움말이 이 권한 인자([플래그, 값])를 «선언»하는가(순수) — 그 플래그의 줄부터 다음 옵션 줄 전까지에 값이 낱말로 있다. 값 없는 플래그면 그 줄이 있으면
 * 되고, 인자가 없으면(기존 설정) 늘 참.
 */
export function helpDeclares(help: string, args: readonly string[]): boolean {
  const [flag, value] = args;
  if (flag === undefined) return true;
  const lines = help.split("\n");
  const start = lines.findIndex((line) => new RegExp(`^\\s*(?:-\\w, )?${flag}(?![\\w-])`).test(line));
  if (start < 0) return false;
  if (value === undefined) return true;
  const next = lines.findIndex((line, index) => index > start && /^\s*-/.test(line));
  return new RegExp(`(?<![\\w-])${value}(?![\\w-])`).test(lines.slice(start, next < 0 ? undefined : next).join("\n"));
}

/**
 * argv 한 칸으로 넘겨도 되는 원본 값(모델 ID · 단계) — 비지 않고 · `-` 로 시작하지 않고(옵션으로 읽힘) · 공백·제어 문자 없음.
 * argv 배열이라 셸 해석은 없다. 이 꼴이 아니면 그 후보를 버린다(고치지 않는다).
 */
export function isLaunchValue(value: unknown): value is string {
  return typeof value === "string" && /^[^\s\-\u0000-\u001f\u007f][^\s\u0000-\u001f\u007f]*$/.test(value);
}

/**
 * 프로그램 · 권한 args · 고른 한 행의 args 순서로 argv 를 만든다(순수). 미리보기와 실행이 이 결과 하나다.
 * 모르는 권한·모델, 그 모델에 없는 단계(단계 없는 행이 없는 모델에서 단계 생략 포함)는 거절한다.
 */
export function agentLaunchArgv(program: string, modes: readonly AgentMode[], models: readonly AgentModel[],
  request: AgentLaunchRequest): AgentArgvResult {
  const mode = modes.find((candidate) => candidate.id === request.mode);
  if (!mode) return { ok: false, field: "mode" };
  const argv = [program, ...mode.args];
  if (!request.selection) return { ok: true, argv };
  const { model: modelId, effort } = request.selection;
  const model = models.find((candidate) => candidate.id === modelId);
  if (!model) return { ok: false, field: "model" };
  const choice = model.choices.find((candidate) => candidate.effort === effort);
  if (!choice) return { ok: false, field: "effort" };
  return { ok: true, argv: [...argv, ...choice.args] };
}

/**
 * 이름으로 고른 모델 하나의 인자(순수 · 작업자의 `--model`·`--effort`) — 후보에 있는 조합만, 없으면 undefined. 단계마다 원본 ID 가 따로인 앱(agy)은
 * 단계 없이 그 원본 ID 를 그대로 적어도 그 행이다.
 */
export function selectionArgs(models: readonly AgentModel[], { model, effort }: NonNullable<AgentLaunchRequest["selection"]>): readonly string[] | undefined {
  const listed = models.find((candidate) => candidate.id === model)?.choices.find((choice) => choice.effort === effort);
  return (listed ?? (effort === undefined ? models.flatMap((candidate) => candidate.choices).find((choice) => choice.args.at(-1) === model) : undefined))?.args;
}

/**
 * 요청값과 판독값 대조(순수) — 제약 없는 기본 실행은 started(모델을 확인했다고 하지 않는다) · 판독값이 없으면 unverified ·
 * 요청한 칸(권한 · 모델 · 단계)을 차례로 보고, 읽었는데 다르면 mismatch · 못 읽었으면 그 칸의 unverified · 모두 같으면 verified.
 * 명시한 권한도 대조한다 — 화면이 그리지 않는 권한(undrawn)만 뺀다.
 */
export function judgeAgentLaunch(request: AgentLaunchRequest, actual: AgentActual | undefined, undrawn: readonly string[] = []): AgentLaunchVerdict {
  if (request.mode === MODE_MINE && !request.selection) return { state: "started" };
  if (!actual) return { state: "unverified" };
  const requested: Array<[keyof AgentActual, string | undefined]> = [
    ["mode", request.mode === MODE_MINE || undrawn.includes(request.mode) ? undefined : request.mode],
    ["model", request.selection?.model],
    ["effort", request.selection?.effort],
  ];
  for (const [field, value] of requested) {
    if (value === undefined) continue;
    if (actual[field] === undefined) return { state: "unverified", field };
    if (actual[field] !== value) return { state: "mismatch", field, requested: value, actual: actual[field] };
  }
  return { state: "verified", actual };
}

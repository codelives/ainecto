import { MODE_MINE } from "../../core/term/agentLaunchModel";
import { TermError } from "../../core/term/errors";
import { isUuid } from "../../core/term/paths";
import type { WorkerQuery } from "../../core/term/protocol";
import { plainTool, TERM_AGENT_TOOLS, type TermAgentTool } from "../../core/term/termRules";
import { webModeArgs, webModeIds } from "../../core/term/webLaunch";

/**
 * `term` 명령의 인자 나누기와 07 명령 모양(term 우편함 07c · 설계 «3.1~3.3»). 순수 함수 — 데몬·표준 입력을 보지 않는다.
 * 작업자 생성과 07 우편 명령은 엄격하다: 중복·값 누락·동작별 허용 밖 옵션·우편 명령의 `--` 뒤 자료를 거절한다. 일반 명령의 `--` 뒤 인자는 그대로 둔다.
 */

export type FlagKind = "string" | "count" | "boolean";

export interface ParsedTermArgs {
  positionals: string[];
  flags: Record<string, string | number | boolean | undefined>;
  /** `--` 뒤 — 명령·글자 그대로. */
  afterDashes: string[];
  /** 두 번 이상 나온 옵션 — 일반 명령은 나중 값을 쓰고, 엄격한 명령은 거절한다. */
  repeated: string[];
}

export function splitArgs(argv: string[], spec: Record<string, FlagKind>): ParsedTermArgs {
  const result: ParsedTermArgs = { positionals: [], flags: {}, afterDashes: [], repeated: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--") {
      result.afterDashes = argv.slice(index + 1);
      break;
    }
    if (!arg.startsWith("--")) {
      result.positionals.push(arg);
      continue;
    }
    const flag = arg.slice(2);
    const kind = spec[flag];
    if (!kind) {
      throw new TermError("TERM_USAGE", `Unknown option ${arg}. To pass it on, put it after --.`);
    }
    if (result.flags[flag] !== undefined) result.repeated.push(arg);
    if (kind === "boolean") {
      result.flags[flag] = true;
      continue;
    }
    const value = argv[++index];
    if (value === undefined) {
      throw new TermError("TERM_USAGE", `${arg} requires a value.`);
    }
    if (kind === "count") {
      const count = Number(value);
      if (!Number.isInteger(count) || count < 1) {
        throw new TermError("TERM_USAGE", `${arg} must be a positive whole number.`);
      }
      result.flags[flag] = count;
    } else {
      result.flags[flag] = value;
    }
  }
  return result;
}

const NEW_WORKER_USAGE = "term new <name> --parent <coordinatorUUID> --task <taskUUID> [--cwd DIR] [--worktree [--base-branch REF]] [--project UUID] [--after <attemptUUID>] [--model ID [--effort LEVEL]] [--permission MODE] [--keep-open] -- claude|codex|agy"
  + "   (the task is read from standard input)";

/**
 * `term new` 의 갈래 — 일반(표준 도구 한 단어면 총괄 후보 tool · 지정 Claude 재개면 tool claude + resume · 아는 옵션만 쓴 도구 명령이면 tool + options) 또는 작업자.
 * 이름·폴더·프로젝트는 호출하는 쪽이 읽는다.
 */
export type NewCommand =
  | { kind: "plain"; command: string[] | null; tool?: TermAgentTool; resume?: string; options?: string[] }
  | { kind: "worker"; parent: string; task: string; after?: string; keepOpen?: true; worktree?: { base?: string }; model?: string; effort?: string; permission?: string; tool: TermAgentTool };

/**
 * 갈래 고르기(총괄 웹·resume 설계 «4.1» 표 — 위에서부터 한 갈래): 1 작업자 옵션 → 작업자(엄격) · 2 `--no-rules` → 원래 명령 그대로 ·
 * 3 도구 한 단어 → 07 · 4 정확히 `["claude","--resume",<소문자 전체 UUID>]` → 지정 재개 · 5 아는 옵션만 쓴 도구 명령(plainTool) → 우편 준비만 붙인 일반 세션 ·
 * 6 그 밖 → 원래 명령 그대로. `--` 뒤 토큰 배열 전체를 비교한다 — 셸 인용을 다시 풀거나 일부를 찾지 않는다(`-r`·`--resume=`·첫 질문·대문자 UUID 는 6).
 */
export function newCommandKind(args: ParsedTermArgs): NewCommand {
  const { flags, afterDashes } = args;
  const tool = afterDashes.length === 1 ? TERM_AGENT_TOOLS.find((item) => item === afterDashes[0]) : undefined;
  if (["parent", "task", "after", "keep-open", "worktree", "base-branch", "model", "effort", "permission"].every((flag) => flags[flag] === undefined)) {
    const command = afterDashes.length > 0 ? afterDashes : null;
    if (flags["no-rules"] === true) return { kind: "plain", command };
    if (tool) return { kind: "plain", command, tool };
    const [first, second, id] = afterDashes;
    if (afterDashes.length === 3 && first === "claude" && second === "--resume" && isUuid(id!)) return { kind: "plain", command, tool: "claude", resume: id! };
    const plain = plainTool(afterDashes);
    return plain ? { kind: "plain", command, tool: plain, options: afterDashes.slice(1) } : { kind: "plain", command };
  }
  // ★--parent·--task·--after·--keep-open·--worktree·--base-branch·--model·--effort·--permission 중 하나라도 있으면 작업자로 고정한다 — 일반 생성으로 떨어지지 않는다.
  if (args.repeated.length > 0 || flags["no-rules"] === true || !tool || (flags.effort !== undefined && flags.model === undefined)
    || (flags["base-branch"] !== undefined && flags.worktree === undefined)) throw usage(NEW_WORKER_USAGE);
  const parent = uuidFlag("--parent", flags.parent);
  const task = uuidFlag("--task", flags.task);
  const permission = webModeIds(tool).find((mode) => mode === flags.permission);
  if (flags.permission !== undefined && permission === undefined) throw new TermError("TERM_USAGE", `--permission for ${tool} must be one of ${webModeIds(tool).join(", ")}.`);
  return { kind: "worker", parent, task, ...(flags.after !== undefined ? { after: uuidFlag("--after", flags.after) } : {}),
    // 새 폴더의 작업자는 저절로 닫지 않는다(오르카 v1.4.312 «new-workspace ones stay open for the user»).
    ...(flags["keep-open"] === true || flags.worktree === true ? { keepOpen: true as const } : {}),
    ...(flags.worktree === true ? { worktree: typeof flags["base-branch"] === "string" ? { base: flags["base-branch"] } : {} } : {}),
    ...(typeof flags.model === "string" ? { model: flags.model } : {}), ...(typeof flags.effort === "string" ? { effort: flags.effort } : {}),
    ...(permission !== undefined ? { permission } : {}), tool };
}

/**
 * 바란 권한과 다르게 열렸으면 그 까닭 한 줄(앞에 줄바꿈), 같으면 빈 글. opened = 답의 permission — 칸이 없으면 그 칸을 모르는 옛 서비스가 도구의 설정대로 열었다. 순수 함수.
 */
export function permissionNote(tool: TermAgentTool, wanted: string, opened: string | undefined): string {
  if ((opened ?? MODE_MINE) === wanted) return "";
  return `\nStarted with ${tool}'s own permission settings, not full access: ${opened === undefined
    ? "the running term service is older. It switches to the new version once you close all terminal sessions and run `ainecto` again."
    : `this ${tool} does not list ${webModeArgs(tool, wanted).join(" ")} in its help.`}`;
}

const MAIL_USAGE = "term mail status [--attempt <attemptUUID> | --decisions] [--owner <coordinatorUUID>] | check | ack <receipt>"
  + " | pair <session> <session> | unpair <session> <session> | pairs"
  + " | send --peer --to <connectedUUID> --seq N --type question --stdin"
  + " | send --peer --to <connectedUUID> --seq N --type report --reply-to <questionUUID> [--needs-user] --stdin"
  + " | send --to <uuid> --seq N --type report|question [--attempt <attemptUUID>] [--reply-to <mailId>] --stdin"
  + " | send --to <workerUUID> --seq N --type report --attempt <attemptUUID> [--reply-to <mailId>] --interrupt --stdin"
  + " | send --to <coordinatorUUID> --seq N --type question --needs-user --attempt <attemptUUID> --stdin"
  + " | send --to <coordinatorUUID> --seq N --type done --attempt <attemptUUID> --outcome succeeded|failed --stdin"
  + " | decide --to <coordinatorUUID> <questionUUID> --stdin|--dismiss"
  + " | relay --attempt <attemptUUID> --reply-to <questionUUID> --stdin"
  + " | continue --task <taskUUID> --attempt <attemptUUID> --stdin | dispatch --attempt <attemptUUID> --version N";

/** `term mail` 한 동작 — 04 op 그대로 또는 07 전용 op(본문은 표준 입력에서 호출하는 쪽이 읽는다). */
export type MailCommand =
  | { op: "mail-status" }
  | { op: "mail-check" }
  | { op: "mail-ack"; receipt: string }
  | { op: "mail-send"; to: string; seq: number; type: "report" | "question"; replyTo?: string }
  /** 두 세션 연결 — sessions = 사람이 적은 두 이름이나 UUID(보내기 전에 지금 목록에서 푼다). */
  | { op: "mail-pair"; action: "list" }
  | { op: "mail-pair"; action: "pair" | "unpair"; sessions: [string, string] }
  /** 사람이 이은 상대에게(--peer) — 연결이 없으면 holder 가 거절한다. 종류·답할 질문의 조합은 우편 도구와 같은 파서가 본다(protocol.parseMailFlowAction). */
  | { op: "mail-peer"; to: string; seq: number; type: string; replyTo?: string; needsUser?: true }
  | { op: "mail-flow"; to: string; seq: number; type: "report" | "question"; attemptId: string; replyTo?: string; interrupt?: true }
  | { op: "worker-status"; query: WorkerQuery }
  | { op: "worker-question"; to: string; seq: number; attemptId: string }
  | { op: "worker-done"; to: string; seq: number; attemptId: string; outcome: "succeeded" | "failed" }
  | { op: "worker-decide"; parentInstance: string; mailId: string; action: "answer" | "dismiss" }
  | { op: "worker-relay"; attemptId: string; replyTo: string }
  | { op: "worker-continue"; taskId: string; attemptId: string }
  | { op: "worker-dispatch"; attemptId: string; version: number };

export function parseMailCommand(args: ParsedTermArgs): MailCommand {
  const [action, ...rest] = args.positionals;
  const { flags } = args;
  // 동작마다 받는 옵션만 — 그 밖·중복·`--` 뒤 자료는 거절한다.
  const only = (allowed: readonly string[], positionals = 0): void => {
    const extra = Object.keys(flags).filter((flag) => flags[flag] !== undefined && !allowed.includes(flag));
    if (extra.length > 0 || args.repeated.length > 0 || args.afterDashes.length > 0 || rest.length !== positionals) throw usage(MAIL_USAGE);
  };
  const stdin = (): void => {
    if (flags.stdin !== true) throw usage(MAIL_USAGE);
  };
  const seq = (): number => {
    if (typeof flags.seq !== "number") throw usage(MAIL_USAGE);
    return flags.seq;
  };
  switch (action) {
    case "status": {
      only(["attempt", "decisions", "owner"]);
      if (flags.attempt !== undefined && flags.decisions === true) throw usage(MAIL_USAGE);
      const owner = flags.owner !== undefined ? { ownerMain: uuidFlag("--owner", flags.owner) } : {};
      if (flags.attempt !== undefined) return { op: "worker-status", query: { kind: "attempt", attemptId: uuidFlag("--attempt", flags.attempt), ...owner } };
      if (flags.decisions === true) return { op: "worker-status", query: { kind: "decisions", ...owner } };
      return flags.owner !== undefined ? { op: "worker-status", query: { kind: "summary", ...owner } } : { op: "mail-status" };
    }
    case "check":
      only([]);
      return { op: "mail-check" };
    case "ack":
      only([], 1);
      return { op: "mail-ack", receipt: rest[0]! };
    case "send": {
      only(["to", "seq", "type", "reply-to", "stdin", "needs-user", "attempt", "outcome", "interrupt", "peer"]);
      stdin();
      // 끼어들기는 총괄이 그 시도의 작업자에게 보내는 글(report)에만.
      if (flags.interrupt === true && (flags.type !== "report" || flags.attempt === undefined)) throw usage(MAIL_USAGE);
      const to = uuidFlag("--to", flags.to);
      const number = seq();
      const replyTo = flags["reply-to"];
      if (flags.peer === true) {
        if (typeof flags.type !== "string" || flags.attempt !== undefined || flags.outcome !== undefined || flags.interrupt === true) throw usage(MAIL_USAGE);
        return { op: "mail-peer", to, seq: number, type: flags.type, ...(replyTo !== undefined ? { replyTo: uuidFlag("--reply-to", replyTo) } : {}),
          ...(flags["needs-user"] === true ? { needsUser: true } : {}) };
      }
      if (flags.type === "done") {
        if (replyTo !== undefined || flags["needs-user"] === true || (flags.outcome !== "succeeded" && flags.outcome !== "failed")) throw usage(MAIL_USAGE);
        return { op: "worker-done", to, seq: number, attemptId: uuidFlag("--attempt", flags.attempt), outcome: flags.outcome };
      }
      if (flags.type === "question" && flags["needs-user"] === true) {
        if (replyTo !== undefined || flags.outcome !== undefined) throw usage(MAIL_USAGE);
        return { op: "worker-question", to, seq: number, attemptId: uuidFlag("--attempt", flags.attempt) };
      }
      if ((flags.type !== "report" && flags.type !== "question") || flags["needs-user"] === true || flags.outcome !== undefined) throw usage(MAIL_USAGE);
      const type: "report" | "question" = flags.type;
      const letter = { to, seq: number, type, ...(replyTo !== undefined ? { replyTo: uuidFlag("--reply-to", replyTo) } : {}) };
      return flags.attempt === undefined ? { op: "mail-send", ...letter }
        : { op: "mail-flow", ...letter, attemptId: uuidFlag("--attempt", flags.attempt), ...(flags.interrupt === true ? { interrupt: true } : {}) };
    }
    case "pair":
    case "unpair":
      only([], 2);
      return { op: "mail-pair", action, sessions: [rest[0]!, rest[1]!] };
    case "pairs":
      only([]);
      return { op: "mail-pair", action: "list" };
    case "decide":
      only(["to", "stdin", "dismiss"], 1);
      if ((flags.stdin === true) === (flags.dismiss === true)) throw usage(MAIL_USAGE);
      return { op: "worker-decide", parentInstance: uuidFlag("--to", flags.to), mailId: uuidFlag("<questionUUID>", rest[0]),
        action: flags.dismiss === true ? "dismiss" : "answer" };
    case "relay":
      only(["attempt", "reply-to", "stdin"]);
      stdin();
      return { op: "worker-relay", attemptId: uuidFlag("--attempt", flags.attempt), replyTo: uuidFlag("--reply-to", flags["reply-to"]) };
    case "continue":
      only(["task", "attempt", "stdin"]);
      stdin();
      return { op: "worker-continue", taskId: uuidFlag("--task", flags.task), attemptId: uuidFlag("--attempt", flags.attempt) };
    case "dispatch":
      only(["attempt", "version"]);
      if (typeof flags.version !== "number") throw usage(MAIL_USAGE);
      return { op: "worker-dispatch", attemptId: uuidFlag("--attempt", flags.attempt), version: flags.version };
    default:
      throw usage(MAIL_USAGE);
  }
}

/** 주소·작업·시도는 UUID 전체만 — 대문자는 소문자로(IPC 는 정규형만 받는다). 이름·접두어는 받지 않는다. */
export function uuidFlag(flag: string, value: string | number | boolean | undefined): string {
  const uuid = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!isUuid(uuid)) {
    throw new TermError("TERM_USAGE", `${flag} needs a full UUID (see \`ainecto term ls\` · \`ainecto term mail status\`), not "${String(value ?? "")}".`);
  }
  return uuid;
}

function usage(text: string): TermError {
  return new TermError("TERM_USAGE", `Usage: ainecto ${text}`);
}

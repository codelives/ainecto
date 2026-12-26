import { closeSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { MODE_MINE } from "../../core/term/agentLaunchModel";
import { daemonCaps, LOCAL_SCOPE, openTermClient, resultUnknown, termRequest, termRequestAfterCaps } from "../../core/term/client";
import { installedComputeFile, runDaemon } from "../../core/term/daemon";
import { runHolder, type DaemonReadiness } from "../../core/term/holder";
import { DETACH_HINT, DetachKeyScanner } from "../../core/term/detachKey";
import { FULL_TERMINAL_RESET } from "../../core/term/screen";
import { errorCode, errorMessage, noSession, TermError } from "../../core/term/errors";
import { KEY_NAMES } from "../../core/term/keys";
import { appHome, isUuid, termPaths, type TermPaths } from "../../core/term/paths";
import {
  agyMainReady, delegationRefusal, keepOpenBlocked, keepOpenRoute, outdatedHolder, outdatedHolderText, supportsPairs, supportsRulesIntent, supportsWorkerV2, type OuterCaps,
} from "../../core/term/holderTalk";
import { listedSessions, type TermRequestBody } from "../../core/term/protocol";
import { checkWorkerBrief, renderTermRules, TERM_RULES_VERSION } from "../../core/term/termRules";
import { lookupTarget } from "../../core/term/target";
import { waitForMatch } from "../../core/term/wait";
import { fullAccessMode } from "../../core/term/webLaunch";
import { createWorktree, removeWorktree, type WorkerFolder } from "../../core/term/workerWorktree";
import { onStopSignals } from "../../core/async/stopSignals";
import { renderSuccess } from "../../core/output/render";
import { renderTable } from "../../core/output/table";
import { envNameKey } from "../../core/os/launch";
import { CLI_VERSION } from "../../core/version";
import type { CliIO } from "./ainectoCli";
import { CliCommandError } from "./errors";
import { executeTermMailCommand, readStdin, TERM_MAIL_FLAGS, TERM_MAIL_HELP_LINES } from "./termMailCommand";
import { executeTermNotifyCommand, TERM_NOTIFY_FLAGS, TERM_NOTIFY_HELP_LINES } from "./termNotifyCommand";
import { newCommandKind, permissionNote, splitArgs } from "./termWorkerArgs";

/** 도움말 — 전역 도움말이 이 줄들을 싣는다. */
export const TERM_HELP_LINES: readonly string[] = [
  "  ainecto term new <name> [--cwd DIR] [--project UUID] [--no-rules] [-- command args…]   start a session (default: your login shell); AINECTO_TERM_SESSION=<name> inside; --project files it under that AiNecto project on the web",
  "      `-- claude` or `-- agy` alone starts a coordinator that may start workers (see `term rules show --role main`), in your own terminal or inside a session;",
  "      --no-rules, extra arguments, or starting it inside a worker keeps the tool as it is. `-- codex` starts Codex as it is (it can still be a worker)",
  "      `-- claude --resume <conversation UUID>` (full lowercase UUID, conversation already closed) reopens it as a coordinator: Claude then rebuilds its",
  "      system prompt on every request (--system-prompt-snapshot off), so text only an earlier run added may not stay. --no-rules reopens it as it is",
  "      (it does not remove rules Claude saved earlier). Any other resume form (-c, -r, --continue, extra arguments) opens as it is.",
  "      To turn a running session into a coordinator, run `term kill` and then this from another session or terminal — a session cannot do it to itself:",
  "      ending it also ends the command that would start it again",
  "  ainecto term new <name> --parent <coordinatorUUID> --task <taskUUID> [--after <attemptUUID>] [--model ID [--effort LEVEL]] [--permission MODE] [--keep-open] [--cwd DIR] [--worktree [--base-branch REF]] -- claude|codex|agy   (inside a coordinator) start a worker;",
  "      the task comes from standard input and is typed in once with the worker rules — it is not retried; check `term mail status --attempt <attemptUUID>`",
  "      --model and --effort choose the worker's AI model and reasoning level; without them the tool uses its own settings. For Codex and Antigravity a value",
  "      this PC does not offer is refused before anything starts, with the list to choose from",
  "      a worker starts with full access: the tool does not ask before it runs commands, changes files or uses the network, and Codex runs without its sandbox.",
  "      --permission mine starts it with the tool's own settings instead. Other modes, named as on the web — claude: manual, plan, acceptEdits, auto;",
  "      codex: readOnly, workspace, network, approveForMe; agy: plan, acceptEdits, auto. A worker opened again keeps the mode it started with",
  "      a worker closes on its own once it has reported, the coordinator has handled the report and nobody is using it; --keep-open keeps it open",
  "      --worktree makes a new git worktree and branch, both named after the session, and starts the worker there. It starts from the current commit of --cwd",
  "      (default: the coordinator's folder) or from --base-branch; uncommitted changes stay where they are. Only gitignored paths listed one per line in a",
  "      .worktreeinclude file are copied. The worker stays open after it reports, and the folder is never removed on its own",
  "      so that the tool does not stop to ask, the folder is marked as trusted in that tool's own settings before it starts: .claude.json (the folder and its",
  "      repository) for Claude Code, config.toml for Codex, antigravity-cli/settings.json for Antigravity. The result names the file. Nothing else in it changes",
  "  ainecto term worktree rm <folder>                         remove a folder that --worktree made, and its branch. Nothing is removed while it has uncommitted changes,",
  "      commits that are in no other branch, tag or remote, or an open session or running program; other gitignored files in it are removed with it.",
  "      The trust written for the folder is taken back for Codex and Antigravity; what was written for Claude Code stays",
  "  ainecto term keep-open <uuid|name>                        keep a worker that is already running open after it reports",
  "  ainecto term rules show --role main|sub [--json]          the fixed coordinator or worker rules (no daemon needed)",
  "  ainecto term ls [--json]                                  list sessions (name · uuid · kind …)",
  "  ainecto term send <uuid|name> [--paste] [--] <text>       type text (no Enter; --paste wraps it as a bracketed paste when the app asked for it)",
  `  ainecto term key <uuid|name> <key>                        press one key: ${KEY_NAMES.join(", ")}`,
  "  ainecto term read <uuid|name> [--lines N] [--scrollback] [--json]   the screen as text",
  "  ainecto term wait <uuid|name> --match REGEX [--timeout SECONDS] [--lines N] [--scrollback]   until a screen line matches",
  `  ainecto term attach <uuid|name>                           watch and type in your terminal; detach with ${DETACH_HINT}`,
  "  ainecto term kill <uuid|name> · ainecto term kill-server   (a name must match exactly one session; otherwise use its uuid)",
  "  ainecto term restore [--json]                             start again the sessions that were running when the daemon or the machine stopped",
  ...TERM_NOTIFY_HELP_LINES,
  ...TERM_MAIL_HELP_LINES,
];

interface TermCommandInput {
  argv: string[];
  json: boolean;
  io: CliIO;
}

/**
 * `ainecto term …` — 서버·로그인 없이 이 기기 안에서만 돈다. 오류는 던지면 상위(runAinectoCli)의 renderError 한 곳이 낸다.
 */
export async function executeTermCommand(input: TermCommandInput): Promise<number> {
  const [action, ...rest] = input.argv;
  const paths = termPaths();
  switch (action) {
    case "new":
      return await newSession(paths, rest, input);
    case "ls":
      return await listSessions(paths, rest, input);
    case "send": {
      const args = splitArgs(rest, { paste: "boolean" });
      const [ref, ...words] = args.positionals;
      const text = [...words, ...args.afterDashes].join(" ");
      if (!ref || text.length === 0) {
        throw usage("term send <uuid|name> [--paste] [--] <text>");
      }
      const target = await lookupTarget(paths, ref);
      const data = await onSession(paths, ref, { op: "send", ...target, text, paste: args.flags.paste === true });
      return print(input, data, `Sent ${text.length} characters to ${target.name}.`);
    }
    case "key": {
      const { positionals } = splitArgs(rest, {});
      const [ref, key] = positionals;
      if (!ref || !key || positionals.length > 2) {
        throw usage(`term key <uuid|name> <key>   (${KEY_NAMES.join(", ")})`);
      }
      const target = await lookupTarget(paths, ref);
      const data = await onSession(paths, ref, { op: "key", ...target, key });
      return print(input, data, `Pressed ${key} in ${target.name}.`);
    }
    case "read": {
      const args = splitArgs(rest, { lines: "count", scrollback: "boolean" });
      // 대시로 시작하는 label(`--nightly` — 웹에서 허용)은 `term read -- --nightly` 로 겨눈다(BL-G-2) — 구분자 뒤 값도 대상으로 받는다.
      const ref = singleName([...args.positionals, ...args.afterDashes], "term read <uuid|name> [--lines N] [--scrollback]");
      const target = await lookupTarget(paths, ref);
      const data = await onSession(paths, ref, { op: "read", ...target, scrollback: args.flags.scrollback === true, lines: countFlag(args.flags.lines) });
      return print(input, data, linesField(data).join("\n"));
    }
    case "wait":
      return await waitCommand(paths, rest, input);
    case "kill": {
      const ref = singleName(splitArgs(rest, {}).positionals, "term kill <uuid|name>");
      const target = await lookupTarget(paths, ref);
      const data = await onSession(paths, ref, { op: "kill", ...target });
      return print(input, data, `Killed ${target.name}.`);
    }
    case "keep-open": {
      const ref = singleName(splitArgs(rest, {}).positionals, "term keep-open <uuid|name>");
      const target = await lookupTarget(paths, ref);
      const found = await daemonCaps(paths);
      const caps = found.daemon ? found.caps : undefined;
      if (caps && keepOpenRoute(caps) === "blocked") throw new TermError("TERM_MAIL_UNSUPPORTED", keepOpenBlocked(caps, "was changed"));
      if (found.daemon && !(caps && keepOpenRoute(caps) === "send")) {
        throw new TermError("TERM_BAD_REQUEST", "The running term service does not close workers on its own, so there is nothing to keep open; nothing was changed.");
      }
      const data = await onSession(paths, ref, { op: "keep-open", ...target });
      return print(input, data, `${target.name} stays open after it reports. Close it with: ainecto term kill ${target.name}`);
    }
    case "worktree": {
      const { positionals } = splitArgs(rest, {});
      if (positionals[0] !== "rm" || !positionals[1] || positionals.length > 2) throw usage("term worktree rm <folder>");
      const listed = await termRequest(paths, { op: "ls" }, { start: false, scope: LOCAL_SCOPE });
      const removed = await removeWorktree(resolve(positionals[1]), listed.daemon ? listedSessions(listed.data) : []);
      return print(input, removed, `Removed ${removed.folder}${removed.branchDeleted ? ` and its branch ${removed.branch}` : ""}.`
        + (removed.branchDeleted ? "" : `\n${removed.branchKept ?? `No branch was deleted: there is no branch ${removed.branch} any more.`}`)
        + removed.untrusted.map((note) => `\nTook the folder out of the trusted folders in ${note.file}.`).join("")
        + removed.stillTrusted.map((note) => `\nStill marked as trusted in ${note.file}: ${note.folders.join(", ")}`).join(""));
    }
    case "kill-server": {
      // ★끌 holder 의 uuid 를 기능 묻기로 받아 싣는다(설계 3-4) — 옛 구조 데몬(첫 전환 전)은 칸 없이 그대로.
      const found = await daemonCaps(paths);
      const body: TermRequestBody = found.daemon && found.caps ? { op: "kill-server", holder: found.caps.holder } : { op: "kill-server" };
      const result = found.daemon ? await termRequest(paths, body, { start: false, scope: LOCAL_SCOPE }) : { daemon: false as const };
      const data = result.daemon ? result.data : { killed: [] };
      return print(input, data, result.daemon ? "Stopped the term daemon and its sessions." : "No term daemon is running.");
    }
    case "restore": {
      const result = await termRequest(paths, { op: "restore", env: stringEnv() }, { start: true, scope: LOCAL_SCOPE });
      return print(input, result.daemon ? result.data : undefined, restoreSummary(result.daemon ? result.data : undefined));
    }
    case "attach":
      return await attach(paths, singleName(splitArgs(rest, {}).positionals, "term attach <uuid|name>"), input.io);
    case "mail":
      return await executeTermMailCommand(paths, splitArgs(rest, TERM_MAIL_FLAGS), input);
    case "notify":
      return await executeTermNotifyCommand(paths, splitArgs(rest, TERM_NOTIFY_FLAGS), {
        target: (ref) => lookupTarget(paths, ref),
        send: (ref, body) => onSession(paths, ref, body),
        list: async () => {
          const result = await termRequest(paths, { op: "ls" }, { start: false, scope: LOCAL_SCOPE });
          return result.daemon ? result.data : undefined;
        },
        print: (data, human) => print(input, data, human),
      });
    case "rules":
      return rulesShow(rest, input);
    case "daemon":
      return await residentCommand(paths, rest, runDaemon);
    case "holder":
      // 숨은 명령(세션 유지 구조 설계 8절) — 바깥(term daemon)이 띄운다. 세션·PTY 를 쥔 holder 한 벌.
      return await residentCommand(paths, rest, (options) => runHolder({ ...options, env: stringEnv() }));
    case "remote":
      // ★두 방식 금지 — 다리는 이 PC 연결(`ainecto`) 안에서 PC 당 하나다. 따로 띄우면 같은 PC 의 다리끼리 서로 밀어낸다.
      throw new CliCommandError("MOVED", "`ainecto term remote` is now part of the PC connection: run `ainecto` (it lists every term session "
        + "of this PC in AiNecto on the web). Allow terminals from the web with `ainecto remote on`.");
    default:
      throw usage(`term new|ls|send|key|read|wait|attach|kill|keep-open|worktree|kill-server|restore|notify|mail — see ainecto --help`);
  }
}

/** `term rules show --role main|sub` — 데몬 없이 시작문 고정 원문(설계 07 «3.1»). 동적 과제·주소는 없다. */
function rulesShow(argv: string[], input: TermCommandInput): number {
  const args = splitArgs(argv, { role: "string" });
  const role = args.flags.role;
  if (args.positionals.join(" ") !== "show" || (role !== "main" && role !== "sub") || args.afterDashes.length > 0 || args.repeated.length > 0) {
    throw usage("term rules show --role main|sub [--json]");
  }
  const rules = renderTermRules(role);
  return print(input, { role, version: TERM_RULES_VERSION, rules }, rules);
}

async function newSession(paths: TermPaths, argv: string[], input: TermCommandInput): Promise<number> {
  const args = splitArgs(argv, { cwd: "string", project: "string", "no-rules": "boolean", parent: "string", task: "string", after: "string",
    "keep-open": "boolean", worktree: "boolean", "base-branch": "string", model: "string", effort: "string", permission: "string" });
  const name = singleName(args.positionals, "term new <name> [--cwd DIR] [--project UUID] [--no-rules] [-- command args…]");
  const project = typeof args.flags.project === "string" ? projectFlag(args.flags.project) : undefined;
  const tty = input.io.stdout.isTTY ? { cols: input.io.stdout.columns, rows: input.io.stdout.rows } : {};
  const kind = newCommandKind(args);
  if (kind.kind === "worker") return await newWorker(paths, { name, kind, project, tty, cwd: args.flags.cwd }, input);
  const cwd = resolve(typeof args.flags.cwd === "string" ? args.flags.cwd : process.cwd());
  const plain: TermRequestBody = {
    op: "new",
    name,
    cwd,
    command: kind.command,
    env: stringEnv(),
    ...tty,
    ...(project ? { project } : {}),
    // 사람이 만드는 세션은 종류를 찍는다 — 이름·인자가 옛 판별식(ainecto-pc + pc run)에 걸려도 PC 연결로 보지 않는다(리뷰 0.16.6 P1-4). 옛 데몬은 버린다.
    kind: "user",
  };
  // 표준 도구 한 단어(--no-rules 없음)는 07 을 아는 조합에서만 총괄 시작문을 붙여 연다(rules-new) — 아니면 주입 없이 원래 new 한 번(설계 07 «4.1» 4).
  // 지정 Claude 재개는 바깥·holder 양쪽이 rules-new.intent 를 알 때만(총괄 웹·resume 설계 «5.1») — 아니면 원래 명령의 new 한 번.
  // 아는 옵션만 쓴 도구 명령은 세션 연결을 아는 조합에서만 우편 준비를 붙인다 — 아니면 원래 명령의 new 한 번.
  const { tool, resume, options } = kind;
  const result = tool === undefined
    ? await termRequest(paths, plain, { start: true, scope: LOCAL_SCOPE })
    : await termRequestAfterCaps(paths, { start: true, scope: LOCAL_SCOPE }, (caps) => {
      const ready = caps !== undefined && (options !== undefined ? supportsPairs(caps) : resume !== undefined ? supportsRulesIntent(caps) : supportsWorkerV2(caps) && (tool !== "agy" || agyMainReady(caps)));
      return ready ? { op: "rules-new", holder: caps.holder, name, cwd, tool, env: stringEnv(), ...tty, ...(project ? { project } : {}),
        ...(resume !== undefined ? { intent: { kind: "resume" as const, id: resume } } : options !== undefined ? { intent: { kind: "plain" as const, args: options } } : {}) } : plain;
    });
  const data = result.daemon ? result.data : undefined;
  // ★0.15.4 앞의 데몬은 project 칸을 모르고 버린다(protocol.ts) — 세션은 꼬리표 없이 뜬다. 조용히 넘기지 않고 한 줄로 알린다.
  const dropped = project !== undefined && keptProject(data) !== project;
  const started = `Started ${name}. Attach with: ainecto term attach ${name}`;
  const lines = [started, ...(tool !== undefined && options === undefined ? [rulesLine(data)] : []), ...(dropped
    ? ["The running term background process is older and did not keep --project; the session has no project. "
      + "Run `ainecto term kill-server` when no session needs it, then start the session again."] : [])];
  return print(input, data, lines.join("\n"));
}

/**
 * 총괄 후보의 결과 한 줄(설계 «4.2») — 응답의 rules 가 main·applied 일 때만 «총괄». 규칙 증거가 없는 응답(구판·주입 없는 new)은 적용됐다고 하지 않는다.
 */
function rulesLine(data: unknown): string {
  const rules = data && typeof data === "object" ? (data as { rules?: { role?: unknown; applied?: unknown; reason?: unknown } }).rules : undefined;
  if (rules?.role === "main" && rules.applied === true) return "Opened as a coordinator: it may start workers (see `ainecto term rules show --role main`).";
  const why = typeof rules?.reason === "string" ? rules.reason : "the running term service does not support it";
  return `Opened as a plain session; coordinator rules were not added (${why}).`;
}

/**
 * 작업자 생성(설계 07 «3.1»·«4.2») — 과제는 표준 입력에서 EOF 까지(터미널이면 사용법 오류) · 같은 연결의 holder 에 고정한 worker-start 한 번.
 * 프로세스는 만들었으나 과제를 못 넣었으면 그 사유와 작업자·시도 UUID 를 알린다. 결과를 모르면(응답 유실) 다시 보내지 말고 조회하라고 알린다.
 */
async function newWorker(paths: TermPaths, request: { name: string; kind: Extract<ReturnType<typeof newCommandKind>, { kind: "worker" }>; project?: string;
  tty: { cols?: number; rows?: number }; cwd: string | number | boolean | undefined }, input: TermCommandInput): Promise<number> {
  const brief = await readStdin(input.io.stdin, true);
  checkWorkerBrief(brief);
  const { kind } = request;
  const noHolder = (): TermError => new TermError("TERM_MAIL_NOT_IN_SESSION", "No term holder is running, so this command is not inside a coordinator session.");
  const permission = kind.permission ?? fullAccessMode(kind.tool);
  const knows = (caps: OuterCaps, field: string): boolean => [caps.talk, caps.outerTalk].every((talk) => talk?.["worker-start"]?.includes(field));
  const supported = (caps: OuterCaps | undefined): { caps: OuterCaps; keep: ReturnType<typeof keepOpenRoute> | undefined } => {
    // 모델·가지·고른 권한 칸을 모르는 서비스에 보내면 다른 뜻(기본 모델 · 기록 없는 폴더 · 도구의 설정)으로 열린다 — 보내지 않는다.
    // 권한을 고르지 않았으면 위임을 막지 않고 도구의 설정대로 연 뒤 결과에 알린다(permissionNote) — 옛 서비스는 세션을 모두 닫아야 바뀐다.
    const fields = [...(kind.model !== undefined ? ["model"] : []), ...(kind.worktree ? ["branch"] : []),
      ...(kind.permission !== undefined && kind.permission !== MODE_MINE ? ["permission"] : [])];
    if (!caps || !supportsWorkerV2(caps) || !fields.every((field) => knows(caps, field))) {
      throw new TermError("TERM_MAIL_UNSUPPORTED", delegationRefusal(caps, "was started", CLI_VERSION));
    }
    const keep = kind.keepOpen ? keepOpenRoute(caps) : undefined;
    if (keep === "blocked") throw new TermError("TERM_MAIL_UNSUPPORTED", keepOpenBlocked(caps, "was started"));
    return { caps, keep };
  };
  let cwd = typeof request.cwd === "string" ? resolve(request.cwd) : undefined;
  let worktree: Awaited<ReturnType<typeof createWorktree>> | undefined;
  if (kind.worktree) {
    // 폴더를 만들기 «전에» 서비스가 가지 칸을 아는지 본다. 바탕은 --cwd, 없으면 총괄 세션의 폴더(작업자의 기본 폴더와 같은 곳)다.
    const found = await daemonCaps(paths);
    if (!found.daemon) throw noHolder();
    supported(found.caps);
    if (cwd === undefined) {
      const listed = await termRequest(paths, { op: "ls" }, { start: false, scope: LOCAL_SCOPE });
      cwd = (listed.daemon ? listedSessions(listed.data) : []).find((session) => session.instance === kind.parent)?.cwd;
      if (cwd === undefined) throw new TermError("TERM_MAIN_REQUIRED", `No live coordinator session has the address ${kind.parent}; nothing was started.`);
    }
    const stop = new AbortController();
    const off = onStopSignals(() => stop.abort());
    try {
      worktree = await createWorktree({ name: request.name, from: cwd, home: appHome(), ...kind.worktree }, stop.signal);
    } finally {
      off();
    }
    cwd = worktree.made.folder;
  }
  let result: Awaited<ReturnType<typeof termRequestAfterCaps>>;
  try {
    result = await termRequestAfterCaps(paths, { start: false }, (found) => {
      const { caps, keep } = supported(found);
      return { op: "worker-start", holder: caps.holder, parentInstance: kind.parent, taskId: kind.task, name: request.name, tool: kind.tool, brief,
        ...(cwd !== undefined ? { cwd } : {}), ...(worktree ? { branch: worktree.made.branch } : {}), ...(request.project ? { project: request.project } : {}),
        ...(kind.after !== undefined ? { after: kind.after } : {}), ...request.tty,
        ...(kind.model !== undefined ? { model: kind.model } : {}), ...(kind.effort !== undefined ? { effort: kind.effort } : {}),
        ...(knows(caps, "permission") ? { permission } : {}),
        ...(keep === "send" ? { keepOpen: true as const } : {}) };
    });
    if (!result.daemon) throw noHolder();
  } catch (error) {
    if (error instanceof TermError && resultUnknown(error.code)) {
      throw new TermError(error.code, `${error.message} The worker may or may not have started — do not run this again; check \`ainecto term mail status\` for task ${kind.task}.`
        + (worktree ? ` Its new folder ${worktree.made.folder} was kept.` : ""));
    }
    // 작업자가 만들어지지 않았다 — 방금 만든 폴더와 가지를 되돌린다. 못 되돌렸으면 어떤 오류였든 남은 경로를 함께 알린다.
    const left = await worktree?.undo();
    if (!left) throw error;
    throw new TermError(errorCode(error), `${errorMessage(error)}${left}`);
  }
  const data = { ...(result.data as { instance?: string; attemptId?: string; version?: number; permission?: string; worktree?: WorkerFolder; dispatch?: { state?: string; code?: string } }) };
  const note = permissionNote(kind.tool, permission, data.permission);
  data.permission ??= MODE_MINE;
  if (worktree) data.worktree = { ...data.worktree, ...worktree.made };
  const state = data.dispatch?.state;
  const folder = note + (worktree ? `\nFolder: ${worktree.made.folder} (new branch ${worktree.made.branch})${worktree.made.skipped.map((item) =>
    `\nNot copied from .worktreeinclude: ${item.path} (${item.reason})`).join("")}${data.worktree?.trusted
    ? `\nMarked as trusted for ${kind.tool} in ${data.worktree.trusted.file}: ${data.worktree.trusted.folders.join(", ")}` : ""}${data.worktree?.untrusted !== undefined
    ? `\nNot marked as trusted for ${kind.tool} (${data.worktree.untrusted}); it may ask on its screen` : ""}` : "");
  return print(input, data, state === "submitted"
    ? `Started ${request.name} (${data.instance}) for task ${kind.task}; the task was typed in (attempt ${data.attemptId}).${folder}`
    : `Started ${request.name} (${data.instance}) for task ${kind.task}, but the task was not delivered (${state}${data.dispatch?.code ? `: ${data.dispatch.code}` : ""}). `
      + `Attempt ${data.attemptId} keeps the worker; see \`ainecto term mail status --attempt ${data.attemptId}\`.${state === "notSent"
        ? ` Nothing was typed. ${kind.tool} may be asking something on its screen first, such as whether to trust the folder or to run without asking: the user answers it in that session, `
          + `and then run \`ainecto term mail dispatch --attempt ${data.attemptId} --version ${data.version}\`.` : ""}${folder}`);
}

/** --project — AiNecto 프로젝트 UUID(웹 주소의 projects/<uuid>). 대문자도 받아 소문자로(데몬은 소문자만 받는다 — protocol.ts projectField). */
function projectFlag(value: string): string {
  const uuid = value.trim().toLowerCase();
  if (!isUuid(uuid)) {
    throw new TermError("TERM_USAGE", `--project needs an AiNecto project UUID (the part after projects/ in its web address), not "${value}".`);
  }
  return uuid;
}

async function listSessions(paths: TermPaths, argv: string[], input: TermCommandInput): Promise<number> {
  splitArgs(argv, {});
  const result = await termRequest(paths, { op: "ls" }, { start: false, scope: LOCAL_SCOPE });
  const data = result.daemon ? result.data : { sessions: [] };
  // holder 가 이전 세대면 그 안내(옛 holder 세대 · 세션은 그대로) — 옛 구조 데몬·그 사이 끝난 데몬이면 없음.
  //   안내일 뿐이라 기능 묻기가 거절돼도 목록은 그대로 보인다(그 요청·응답 줄은 데몬 로그에 남는다).
  const found = result.daemon ? await daemonCaps(paths).catch(() => undefined) : undefined;
  const outdated = found?.daemon && found.caps ? outdatedHolder(found.caps, CLI_VERSION) : undefined;
  const sessions = listedSessions(data);
  const human = sessions.length === 0
    ? "No term sessions."
    : renderTable(sessions.map((session) => ({
      name: session.name,
      // uuid·종류(세션 유지 구조 원칙 1) — 명령은 uuid 로도 겨눈다. 옛 구조 데몬이면 칸이 비어 있다.
      uuid: session.instance ?? "",
      kind: session.kind ?? "",
      label: session.label ?? "",
      pid: session.pid,
      clients: session.clients,
      size: `${session.cols}x${session.rows}`,
      cwd: session.cwd,
      command: session.command ? session.command.join(" ") : "(login shell)",
    })), { columns: ["name", "uuid", "kind", "label", "pid", "clients", "size", "cwd", "command"] }) ?? "";
  // --json 은 읽어 낸 줄을 싣는다 — 구 holder 가 보내지 않은 agentState 도 "unknown" 으로 채워진다(protocol.listedSessions 한 곳).
  return print(input, { ...(data && typeof data === "object" ? data : {}), sessions, ...(outdated ? { holderOutdated: outdated } : {}) },
    outdated ? `${human}\n${outdatedHolderText(outdated.holderVersion)}` : human);
}

async function waitCommand(paths: TermPaths, argv: string[], input: TermCommandInput): Promise<number> {
  const args = splitArgs(argv, { match: "string", timeout: "count", lines: "count", scrollback: "boolean" });
  const ref = singleName(args.positionals, "term wait <uuid|name> --match REGEX [--timeout SECONDS]");
  if (typeof args.flags.match !== "string") {
    throw usage("term wait <uuid|name> --match REGEX [--timeout SECONDS]");
  }
  let pattern: RegExp;
  try {
    pattern = new RegExp(args.flags.match);
  } catch (error) {
    throw new TermError("TERM_USAGE", `--match is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`);
  }
  const timeout = countFlag(args.flags.timeout);
  // ★처음 푼 인스턴스만 본다 — 기다리는 사이 같은 이름 새 세션이 생겨도 그것을 보지 않는다(G7). 넘기기로 연결이 끊겨도 그 인스턴스로 다시 붙는다.
  const target = await lookupTarget(paths, ref);
  const result = await waitForMatch(
    paths,
    target.name,
    pattern,
    { scrollback: args.flags.scrollback === true, lines: countFlag(args.flags.lines) },
    timeout === undefined ? undefined : timeout * 1000,
    target.instance,
  );
  return print(input, result, result.line);
}

/**
 * attach — 사용자 터미널을 raw 로 바꾸고 표준입력 → 세션, 세션 출력 → 표준출력(설계 2-5).
 * 처음에 화면을 지우고 직렬화 화면을 한 번 그린 뒤 원시 출력만 흘린다. 떼거나 세션이 끝나면 세션 앱이 켜 둔
 * 모드(마우스·alternate 화면 등)를 데몬이 알려 준 글자로 되돌린다.
 */
async function attach(paths: TermPaths, ref: string, io: CliIO): Promise<number> {
  if (!io.stdin.isTTY || !io.stdout.isTTY) {
    throw new TermError("TERM_NOT_A_TTY", "term attach needs an interactive terminal. Use term read / term send from scripts.");
  }
  const target = await lookupTarget(paths, ref);
  const { name } = target;
  const client = await openTermClient(paths, { start: false, scope: LOCAL_SCOPE });
  if (!client) {
    throw noSession(name);
  }
  const scanner = new DetachKeyScanner();
  let finished = false;
  /** reset = 데몬이 알려 준 되돌림 글자(base64). 없으면(연결이 끊김) 모든 모드를 끄는 글자. */
  let finish: (code: number, reset: string | undefined, note: string) => void = () => undefined;
  const done = new Promise<number>((resolveDone) => {
    finish = (code, reset, note) => {
      if (finished) {
        return;
      }
      finished = true;
      io.stdin.off("data", onInput);
      io.stdout.off("resize", onResize);
      io.stdin.setRawMode(false);
      io.stdin.pause();
      io.stdout.write(reset === undefined ? FULL_TERMINAL_RESET : Buffer.from(reset, "base64"));
      io.stderr.write(`\r\n[${note}]\r\n`);
      client.close();
      resolveDone(code);
    };
  });
  const onInput = (chunk: Buffer): void => {
    const scanned = scanner.scan(chunk);
    if (scanned.forward.length > 0) {
      client.stream({ op: "in", d: scanned.forward.toString("base64") });
    }
    if (scanned.detach) {
      client.request({ op: "detach" }).then(
        (data) => finish(0, resetField(data), `detached from ${name}`),
        (error: unknown) => finish(1, undefined, `detach failed: ${error instanceof Error ? error.message : String(error)}`),
      );
    }
  };
  const onResize = (): void => {
    client.stream({ op: "resize", cols: io.stdout.columns, rows: io.stdout.rows });
  };
  client.onEvent((event) => {
    if (event.event === "screen") {
      io.stdout.write("\x1b[H\x1b[2J");
      io.stdout.write(Buffer.from(event.d, "base64"));
    } else if (event.event === "out") {
      io.stdout.write(Buffer.from(event.d, "base64"));
    } else if (event.event === "exit") {
      finish(0, event.reset, `${name} exited (${event.signal ? `signal ${event.signal}` : `code ${event.exitCode}`})`);
    }
  });
  client.onClose(() => finish(1, undefined, "lost the connection to the term daemon"));
  try {
    await client.request({ op: "attach", ...target, cols: io.stdout.columns, rows: io.stdout.rows });
  } catch (error) {
    client.close();
    throw error;
  }
  io.stdin.setRawMode(true);
  io.stdin.resume();
  io.stdin.on("data", onInput);
  io.stdout.on("resize", onResize);
  return await done;
}

/** 내부 명령(term daemon · term holder) — 띄운 쪽이 detached 로 띄운다. `--ready-fd` 로 준비 한 줄을 돌려준다. */
async function residentCommand(paths: TermPaths, argv: string[],
  run: (options: { paths: TermPaths; version: string; ready: (readiness: DaemonReadiness) => void; compute?: string }) => Promise<number>): Promise<number> {
  const args = splitArgs(argv, { "ready-fd": "count" });
  const readyFd = countFlag(args.flags["ready-fd"]);
  let channelOpen = readyFd !== undefined;
  /** 준비 한 줄 — 채널은 한 번만 쓰고 닫는다. 띄운 쪽이 떠났으면 쓰기가 실패하고(EPIPE) 그 오류를 부른 쪽이 다룬다. */
  const ready = (readiness: DaemonReadiness): void => {
    if (readyFd === undefined) {
      process.stderr.write(`${readiness.status === "locked" ? "Another term daemon is already running." : readiness.status}\n`);
      return;
    }
    if (!channelOpen) {
      return;
    }
    channelOpen = false;
    try {
      writeSync(readyFd, `${JSON.stringify(readiness)}\n`);
    } finally {
      closeSync(readyFd);
    }
  };
  let code: number;
  try {
    const compute = installedComputeFile();
    code = await run({ paths, version: CLI_VERSION, ready, ...(compute ? { compute } : {}) });
  } catch (error) {
    try {
      ready({ status: "error", message: error instanceof Error ? error.message : String(error) });
    } catch (notifyError) {
      // 띄운 쪽이 이미 떠났다 — stderr 는 daemon.log 로 간다.
      process.stderr.write(`ainecto term daemon: could not report the start failure: ${notifyError instanceof Error ? notifyError.message : String(notifyError)}\n`);
    }
    throw error;
  }
  // PTY 소켓 등 남은 핸들이 프로세스를 붙잡지 않게 끝낸다 — 정리는 runDaemon 이 마쳤다.
  process.exit(code);
}

/** 세션이 있어야 하는 요청 — 데몬이 없으면 «그런 세션 없음». */
async function onSession(paths: TermPaths, name: string, body: TermRequestBody): Promise<unknown> {
  const result = await termRequest(paths, body, { start: false, scope: LOCAL_SCOPE });
  if (!result.daemon) {
    throw noSession(name);
  }
  return result.data;
}

function print(input: TermCommandInput, data: unknown, human: string): number {
  input.io.stdout.write(input.json ? renderSuccess(data, { json: true }) : `${human}\n`);
  return 0;
}

function usage(text: string): TermError {
  return new TermError("TERM_USAGE", `Usage: ainecto ${text}`);
}

/**
 * 새 세션에 넘기지 않는 환경 이름(W13 · Ryan 12-03 «낸다») — 부모 Agent 세션에 딸린 표지. Agent 안에서 `term new` 하면 이것이 물려
 * 새 claude 가 «Transcript saving is off» 가 됐다(11-27 실측). 이름은 Claude Code·Codex 셸에서 실측(12-03).
 * ★낱개로만 — 계정·사용자 설정(CLAUDE_CONFIG_DIR · CLAUDE_CODE_USE_BEDROCK 같은 CLAUDE_CODE_* 설정 · OPENAI_API_KEY)은 넘긴다.
 */
const PARENT_AGENT_ENV: ReadonlySet<string> = new Set([
  "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_EXECPATH", "CLAUDE_PID", "CLAUDE_EFFORT",
  "CODEX_CI", "CODEX_SESSION_ID", "CODEX_THREAD_ID", "CODEX_TOOL_CALL_ID", "CODEX_VERSION",
]);

/**
 * 세션이 받을 환경 — 명령을 친 셸의 환경(값이 문자열인 것만) · 부모 Agent 세션의 표지({@link PARENT_AGENT_ENV})는 뺀다.
 * Windows 는 변수 이름의 대소문자를 가리지 않으므로 거기서만 대문자로 맞춰 대조한다(묶음 G r1 P1-1 · 판정은 launch.ts envNameKey) — 넘기는 키·값은 원문 그대로.
 */
export function stringEnv(source: NodeJS.ProcessEnv = process.env, platform?: NodeJS.Platform): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string" && !PARENT_AGENT_ENV.has(envNameKey(key, platform))) {
      env[key] = value;
    }
  }
  return env;
}

function singleName(positionals: string[], usageText: string): string {
  const [name] = positionals;
  if (!name || positionals.length > 1) {
    throw usage(usageText);
  }
  return name;
}

function countFlag(value: string | number | boolean | undefined): number | undefined {
  return typeof value === "number" ? value : undefined;
}

function linesField(data: unknown): string[] {
  if (data && typeof data === "object" && "lines" in data && Array.isArray(data.lines)) {
    return data.lines.filter((line): line is string => typeof line === "string");
  }
  return [];
}

function keptProject(data: unknown): string | undefined {
  return data && typeof data === "object" && "project" in data && typeof data.project === "string" ? data.project : undefined;
}

function resetField(data: unknown): string | undefined {
  return data && typeof data === "object" && "reset" in data && typeof data.reset === "string" ? data.reset : undefined;
}

function restoreSummary(data: unknown): string {
  const record = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const names = (key: string): string[] => (Array.isArray(record[key]) ? record[key].filter((item): item is string => typeof item === "string") : []);
  const failed = Array.isArray(record.failed) ? record.failed : [];
  const parts = [
    names("restored").length ? `Restored: ${names("restored").join(", ")}` : "",
    names("running").length ? `Already running: ${names("running").join(", ")}` : "",
    ...failed.map((failure: unknown) => {
      const item = failure && typeof failure === "object" ? (failure as Record<string, unknown>) : {};
      return `Could not restore ${String(item.name)}: ${String(item.message)}`;
    }),
  ].filter(Boolean);
  return parts.length ? parts.join("\n") : "Nothing to restore.";
}

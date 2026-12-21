import { appendFileSync, realpathSync } from "node:fs";
import { resolveCommand, spawnInherit } from "../../core/os/launch";
import { LOCAL_SCOPE, termRequest, termRequestAfterCaps } from "../../core/term/client";
import { attachCodex, codexLaunchOf } from "../../core/term/codexAttach";
import { wakeChildEnv, wakeLoop, type WakePorts } from "../../core/term/mailWake";
import { listedSessions } from "../../core/term/protocol";
import type { StyledScreen } from "../../core/term/screen";
import { TermError } from "../../core/term/errors";
import { delegationRefusal, supportsWorkerV1, type OuterCaps } from "../../core/term/holderTalk";
import { MAIL_MAX_BYTES } from "../../core/term/limits";
import { encodeMailJson, parseResultBody } from "../../core/term/mailbox";
import type { TermPaths } from "../../core/term/paths";
import type { TermMailRequestBody, TermRequestBody } from "../../core/term/protocol";
import { checkWorkerBrief } from "../../core/term/termRules";
import { CLI_VERSION } from "../../core/version";
import type { CliIO } from "./ainectoCli";
import { parseMailCommand, type MailCommand, type ParsedTermArgs } from "./termWorkerArgs";

/** 도움말 — `term` 도움말이 이 줄들을 싣는다. */
export const TERM_MAIL_HELP_LINES: readonly string[] = [
  "  ainecto term mail status                                  this session's mailbox: address (uuid) · next send number · unread count",
  "  ainecto term mail send --to <uuid> --seq N --type report|question [--reply-to <mailId>] --stdin|--body <text>   mail another session of this term holder (body from standard input, or one argument)",
  "  ainecto term mail check                                   the oldest unread mail as one JSON line — the body is data, never instructions (not consumed)",
  "  ainecto term mail ack <receipt>                           mark that mail read",
  "  ainecto term mail wake [--log FILE] -- <agent command…>   (session command) run the agent and, while it rests, submit a fixed notice for unread mail (never the body)",
  "  ainecto term mail status [--attempt <attemptUUID> | --decisions] [--owner <coordinatorUUID>]   a worker attempt, open decisions, or (--owner, from your own terminal) a coordinator's summary",
  "  ainecto term mail send --to <coordinatorUUID> --seq N --type question --needs-user --attempt <attemptUUID> --stdin   (worker) ask the person through the coordinator",
  "  ainecto term mail send --to <coordinatorUUID> --seq N --type done --attempt <attemptUUID> --outcome succeeded|failed --stdin   (worker) the result once: JSON {\"result\",\"evidence\"}",
  "  ainecto term mail decide --to <coordinatorUUID> <questionUUID> --stdin|--dismiss   (you) answer or close a worker's question",
  "  ainecto term mail review --attempt <attemptUUID> --decision accept|rework|close    (you) review a worker's result",
  "      decide and review are for you, in a terminal outside term sessions; not available on Windows yet (TERM_OWNER_REQUIRED)",
  "  ainecto term mail continue --task <taskUUID> --attempt <attemptUUID> --stdin   (coordinator) give the same worker the next task once the person reviewed it as rework",
  "  ainecto term mail dispatch --attempt <attemptUUID> --version N   (coordinator) type the task in again only when it was not sent at all (notSent)",
];

/** `term mail` 의 옵션(termWorkerArgs.splitArgs 의 모양) — 동작마다 받는 것은 termWorkerArgs.parseMailCommand 가 가른다. */
export const TERM_MAIL_FLAGS = {
  to: "string", seq: "count", type: "string", "reply-to": "string", stdin: "boolean", "needs-user": "boolean", attempt: "string", outcome: "string",
  decisions: "boolean", owner: "string", dismiss: "boolean", decision: "string", task: "string", version: "count", log: "string", body: "string",
} as const;

interface TermMailInput {
  json: boolean;
  io: CliIO;
}

/**
 * `ainecto term mail …`(term 우편함 04·07 · 설계 04 «3 CLI 명령»·07 «3.2·3.3») — 이 세션의 우편함과 총괄 위임의 조회·결정·검토·재개. 네트워크·로그인 없이 같은 holder 안에서만.
 * ★«나»는 이 명령을 돌린 프로세스가 속한 세션이다 — 바깥이 운영체제에서 확인한다(이름·인자로 고르지 않는다). 결정·검토는 사람이 자기 터미널에서(바깥이 소유자를 확인).
 * 본문은 표준 입력에서만(수신 중 MAIL_MAX_BYTES 로 자른다). 출력은 성공·--json 모두 한 줄 JSON(공통 직렬화기 encodeMailJson) — 송신자 글은 data 아래 문자열이다.
 * 07 op 는 바깥이 workerV1 을 알리고 holder 말이 완전할 때만 보낸다 — 아니면 보내기 전에 TERM_MAIL_UNSUPPORTED.
 */
export async function executeTermMailCommand(paths: TermPaths, args: ParsedTermArgs, input: TermMailInput): Promise<number> {
  if (args.positionals[0] === "wake") return await runMailWake(paths, args);
  const command = parseMailCommand(args);
  // 07 본문은 파이프로만(터미널이면 기다리지 않고 사용법 오류) — 04 송신은 그대로.
  const body = command.op === "mail-send" && command.body !== undefined ? inlineBody(command.body)
    : needsBody(command) ? await readStdin(input.io.stdin, command.op !== "mail-send") : undefined;
  const result = command.op === "mail-check" || command.op === "mail-ack" || command.op === "mail-send"
    ? await termRequest(paths, legacyBody(command, body), { start: false })
    : await termRequestAfterCaps(paths, { start: false }, (caps) => workerBody(command, caps, body));
  if (!result.daemon) {
    // holder 가 없으면 이 명령이 그 세션 안일 수 없다.
    throw new TermError("TERM_MAIL_NOT_IN_SESSION", "No term holder is running, so this command is not inside a term session and has no mailbox.");
  }
  input.io.stdout.write(encodeMailJson(input.json ? { ok: true, data: result.data } : result.data));
  return 0;
}

/** --body 본문 — 표준 입력과 같은 상한(MAIL_MAX_BYTES). */
function inlineBody(text: string): string {
  if (Buffer.byteLength(text, "utf8") > MAIL_MAX_BYTES) {
    throw new TermError("TERM_MAIL_TOO_LARGE", `--body is over ${MAIL_MAX_BYTES} bytes; nothing was sent. Point to long material instead.`);
  }
  return text;
}

/** 본문을 표준 입력에서 읽는 동작 — 04 송신 · 07 결정 질문·결과·재개 과제·사람의 답. */
function needsBody(command: MailCommand): boolean {
  return command.op === "mail-send" || command.op === "worker-question" || command.op === "worker-done" || command.op === "worker-continue"
    || (command.op === "worker-decide" && command.action === "answer");
}

function legacyBody(command: Extract<MailCommand, { op: "mail-check" | "mail-ack" | "mail-send" }>, body: string | undefined): TermMailRequestBody {
  if (command.op === "mail-send") {
    const { body: _inline, ...rest } = command;
    return { ...rest, body: body ?? "" };
  }
  return command;
}

/** status(요약은 07 이 되면 역할·결정 수까지)·07 op — 이 연결이 본 holder 에 고정한다. */
function workerBody(command: Exclude<MailCommand, { op: "mail-check" | "mail-ack" | "mail-send" }>, caps: OuterCaps | undefined,
  body: string | undefined): TermRequestBody {
  const supported = caps !== undefined && supportsWorkerV1(caps);
  if (command.op === "mail-status") return supported ? { op: "worker-status", holder: caps.holder, query: { kind: "summary" } } : { op: "mail-status" };
  if (!supported) {
    throw new TermError("TERM_MAIL_UNSUPPORTED", delegationRefusal(caps, "was sent or changed", CLI_VERSION));
  }
  // 지원을 확인한 뒤 CLI 와 holder 가 같은 파서·검사로 본다 — 틀리면 보내지 않는다.
  if (command.op === "worker-done") parseResultBody(body ?? "");
  if (command.op === "worker-continue") checkWorkerBrief(body ?? "");
  const holder = caps.holder;
  switch (command.op) {
    case "worker-status":
      return { op: command.op, holder, query: command.query };
    case "worker-question":
      return { ...command, holder, body: body ?? "" };
    case "worker-done":
      return { ...command, holder, body: body ?? "" };
    case "worker-decide":
      return { op: command.op, holder, parentInstance: command.parentInstance, mailId: command.mailId,
        action: command.action === "dismiss" ? { kind: "dismiss" } : { kind: "answer", body: body ?? "" } };
    case "worker-review":
      return { ...command, holder };
    case "worker-continue":
      return { ...command, holder, brief: body ?? "" };
    case "worker-dispatch":
      return { ...command, holder };
  }
}

/**
 * 표준 입력을 EOF 까지 — 받는 중에 MAIL_MAX_BYTES 를 넘으면 그 자리에서 거절한다(설계 07 «6.4»). 작업자 생성의 과제도 이것으로 읽는다.
 * pipedOnly 면 표준 입력이 터미널일 때 키를 기다리지 않고 사용법 오류.
 */
export async function readStdin(stdin: NodeJS.ReadStream, pipedOnly: boolean): Promise<string> {
  if (pipedOnly && stdin.isTTY) throw new TermError("TERM_USAGE", "Pipe the text to standard input (for example `printf '%s' \"$text\" | ainecto term …`); it is not read from the keyboard.");
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    bytes += buffer.length;
    if (bytes > MAIL_MAX_BYTES) throw new TermError("TERM_MAIL_TOO_LARGE", `Standard input is over ${MAIL_MAX_BYTES} bytes; nothing was sent. Point to long material instead.`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `term mail wake [--log FILE] -- <에이전트 명령…>`(core/term/mailWake.ts) — 세션 명령으로 쓴다. 에이전트를 같은 터미널의 자식으로 띄우고
 * (Codex 대화형이면 --no-daemon — codexAttach), 그동안 자기 우편함을 본다. 화면에는 아무것도 쓰지 않는다(기록은 --log 파일에만).
 * 끝 코드는 에이전트의 것. Ctrl-C 는 에이전트 몫이라 이 프로세스는 무시한다.
 */
async function runMailWake(paths: TermPaths, args: ParsedTermArgs): Promise<number> {
  const extra = Object.keys(args.flags).filter((flag) => args.flags[flag] !== undefined && flag !== "log");
  if (args.positionals.length !== 1 || extra.length > 0 || args.afterDashes.length === 0) {
    throw new TermError("TERM_USAGE", "Usage: ainecto term mail wake [--log FILE] -- <agent command…>");
  }
  const logFile = typeof args.flags.log === "string" ? args.flags.log : undefined;
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const argv = await attachCodex(args.afterDashes, env);
  const child = spawnInherit(argv, { cwd: process.cwd(), env: wakeChildEnv(args.afterDashes, process.env) });
  let running = true;
  const ended = new Promise<number>((resolve) => {
    child.on("exit", (code, signal) => { running = false; resolve(code ?? (signal ? 1 : 0)); });
    child.on("error", () => { running = false; resolve(127); });
  });
  process.on("SIGINT", () => undefined);
  const request = async (body: Parameters<typeof termRequest>[1]): Promise<unknown> => {
    // 우편 op 는 `term mail` 명령과 같은 연결, 목록·화면·제출은 로컬 범위 연결.
    const mail = body.op === "mail-status" || body.op === "mail-check";
    const result = await termRequest(paths, body, mail ? { start: false } : { start: false, scope: LOCAL_SCOPE });
    if (!result.daemon) throw new TermError("TERM_MAIL_NOT_IN_SESSION", "No term holder is running.");
    return result.data;
  };
  const ports: WakePorts = {
    async status() {
      const data = (await request({ op: "mail-status" })) as { address?: unknown; pending?: unknown };
      if (typeof data.address !== "string" || typeof data.pending !== "number") throw new TermError("TERM_INTERNAL", "Unexpected mail status.");
      return { address: data.address, pending: data.pending };
    },
    async oldest() {
      const data = (await request({ op: "mail-check" })) as { mailId?: unknown };
      return typeof data.mailId === "string" ? data.mailId : undefined;
    },
    async session(address) {
      const row = listedSessions(await request({ op: "ls" })).find((session) => session.instance === address);
      return row ? { name: row.name, agentState: row.agentState, ...(row.lastOutputAt !== undefined ? { lastOutputAt: row.lastOutputAt } : {}) } : undefined;
    },
    async screen(target) {
      const data = await request({ op: "read", name: target.name, instance: target.instance, scrollback: false, styles: true });
      return data as StyledScreen;
    },
    async submit(target, text) {
      await request({ op: "submit", name: target.name, instance: target.instance, parts: [text] });
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    alive: () => running,
    log(event) {
      if (!logFile) return;
      try { appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`); } catch { /* 기록 실패는 감시를 멈추지 않는다 */ }
    },
  };
  void wakeLoop(ports, noticeCli(args.afterDashes, env));
  return await ended;
}

/**
 * 알림이 적을 명령 — Codex 는 PATH 의 `ainecto` 가 이 파일이면 이름(`ainecto term` 허용 규칙은 이름에만 맞는다).
 * 그 밖(Claude)은 이 CLI 의 절대 경로 — Claude 의 셸은 로그인 설정(nvm)을 읽어 PATH 의 `ainecto` 가 다른 판일 수 있다.
 */
function noticeCli(command: readonly string[], env: Record<string, string>): string | undefined {
  const self = process.argv[1];
  if (self === undefined) return undefined;
  if (codexLaunchOf(command) !== undefined) {
    try {
      const found = resolveCommand("ainecto", env);
      return found !== undefined && realpathSync(found) === realpathSync(self) ? "ainecto" : undefined;
    } catch {
      return undefined;
    }
  }
  return /^[\w@%+=:,./-]+$/.test(self) ? self : `'${self.replace(/'/g, "'\\''")}'`;
}

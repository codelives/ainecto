import { daemonCaps, termRequest } from "../../core/term/client";
import { TermError } from "../../core/term/errors";
import { delegationRefusal, relaysFully } from "../../core/term/holderTalk";
import type { TermPaths } from "../../core/term/paths";
import { listedSessions, type TermRequestBody } from "../../core/term/protocol";
import { notifyFilter, notifyView, type NotifyFilter, type NotifyView } from "../../core/term/webNotify";
import { CLI_VERSION } from "../../core/version";
import { renderTable } from "../../core/output/table";
import type { ParsedTermArgs } from "./termWorkerArgs";

/** 도움말 — `term` 도움말이 이 줄들을 싣는다. */
export const TERM_NOTIFY_HELP_LINES: readonly string[] = [
  "  ainecto term notify on <uuid|name> --project <UUID>[,<UUID>…] [--kinds A,B] [--direct-only]   deliver new AiNecto notifications of those projects to that session's mailbox",
  "      from now on, and wake it when it is idle with an empty input box. Off unless you turn it on; it ends with the session. Notifications stay unread on the web",
  "  ainecto term notify ls                                    which sessions listen, to what, and why one is not listening",
  "  ainecto term notify off <uuid|name>                       stop, and drop that session's unread notification mail",
];

export const TERM_NOTIFY_FLAGS = { project: "string", kinds: "string", "direct-only": "boolean" } as const;

const USAGE = "Usage: ainecto term notify on <uuid|name> --project <UUID>[,<UUID>…] [--kinds A,B] [--direct-only] | ls | off <uuid|name>";

/** 못 듣는 까닭(코드) → 사람이 할 일. 모르는 코드는 코드 그대로 보인다. */
const PROBLEMS: Readonly<Record<string, string>> = {
  SERVER_TOO_OLD: "the AiNecto server does not support this yet; it starts by itself once the server does",
  REMOTE_OFF: "the remote terminal is off for this PC; it continues once you turn it on (ainecto remote on)",
  PROJECT_NOT_FOUND: "a project does not exist or you cannot read it now; turn it on again with projects you can read",
  CURSOR_INVALID: "the reading position is no longer valid; turn it on again (it starts from now)",
  INVALID: "the server refused these options; check --kinds, then turn it on again",
};

interface NotifyCommandHost {
  /** uuid·이름 → 그 세션(이름이 여럿이면 던진다). */
  target(ref: string): Promise<{ name: string; instance?: string }>;
  send(ref: string, body: TermRequestBody): Promise<unknown>;
  list(): Promise<unknown>;
  print(data: unknown, human: string): number;
}

/** `ainecto term notify on|ls|off`(term 우편함 06) — 이 PC 의 세션 하나가 웹 알림을 우편으로 받게 한다. 서버를 부르는 것은 PC 연결(다리)이다. */
export async function executeTermNotifyCommand(paths: TermPaths, args: ParsedTermArgs, host: NotifyCommandHost): Promise<number> {
  const [action, ref, ...extra] = args.positionals;
  const flagged = Object.keys(args.flags).length > 0;
  if (args.afterDashes.length > 0 || args.repeated.length > 0 || extra.length > 0) throw usage();
  if (action === "ls" && ref === undefined && !flagged) {
    const rows = listedSessions(await host.list()).flatMap(({ name, instance, notify }) => (notify ? [{ session: name, uuid: instance ?? "", notify }] : []));
    return host.print({ subscriptions: rows }, rows.length === 0 ? "No session listens to AiNecto notifications."
      : renderTable(rows.map(({ session, uuid, notify }) => ({ session, uuid, state: stateText(notify), listens: filterText(notify.filter) })),
        { columns: ["session", "uuid", "state", "listens"] }) ?? "");
  }
  if ((action !== "on" && action !== "off") || !ref || (action === "off" && flagged)) throw usage();
  const filter = action === "on" ? filterOf(args) : undefined;
  const target = await host.target(ref);
  const found = await daemonCaps(paths);
  if (found.daemon && !(found.caps && relaysFully(found.caps, ["notify-set", "notify-put"]))) {
    throw new TermError("TERM_NOTIFY_UNSUPPORTED", delegationRefusal(found.caps, "was changed", CLI_VERSION));
  }
  const data = await host.send(ref, { op: "notify-set", ...target, ...(filter ? { filter } : {}) });
  const answer = (data ?? {}) as { dropped?: number; notify?: unknown; mailTool?: { state?: string } };
  const dropped = answer.dropped ? ` Dropped ${answer.dropped} unread notification mail(s); they are still in your AiNecto inbox.` : "";
  if (!filter) return host.print(data, `${target.name} no longer receives AiNecto notifications.${dropped}`);
  const notify = notifyView(answer.notify);
  if (!notify) throw new TermError("TERM_INTERNAL", "The term holder answered without the subscription.");
  const wakes = answer.mailTool?.state === "manual"
    ? ` ${target.name} has no mail tool, so it is not woken; read with \`ainecto term mail check\` inside it.` : "";
  return host.print(data, `${target.name}: ${stateText(notify)} — ${filterText(notify.filter)}.${wakes}${dropped}`);
}

/** 조건 — 형식은 선 위 파서(webNotify.notifyFilter)와 같은 한 곳이 본다. */
function filterOf({ flags }: ParsedTermArgs): NotifyFilter {
  const list = (value: unknown): string[] | undefined => (typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : undefined);
  const kinds = list(flags.kinds);
  const filter = notifyFilter({ projects: list(flags.project)?.map((item) => item.toLowerCase()), ...(kinds ? { kinds } : {}),
    ...(flags["direct-only"] === true ? { directOnly: true } : {}) });
  if (!filter) throw usage();
  return filter;
}

function stateText({ state, problem }: NotifyView): string {
  const why = problem === undefined ? "" : ` (${PROBLEMS[problem] ?? problem})`;
  if (state === "on") return problem === undefined ? "listening" : `waiting${why}`;
  return state === "stopped" ? `stopped${why}` : `starting${why || " (check again with `ainecto term notify ls`)"}`;
}

function filterText({ projects, kinds, directOnly }: NotifyFilter): string {
  return [`projects ${projects.join(", ")}`, ...(kinds ? [`kinds ${kinds.join(", ")}`] : []), ...(directOnly ? ["direct only"] : [])].join("; ");
}

function usage(): TermError {
  return new TermError("TERM_USAGE", USAGE);
}

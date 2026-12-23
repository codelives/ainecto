import { existsSync } from "node:fs";
import { readAgentName } from "../../core/harness/agentName";
import { daemonCaps, termRequest } from "../../core/term/client";
import { TermError } from "../../core/term/errors";
import { delegationRefusal, relaysFully } from "../../core/term/holderTalk";
import type { TermPaths } from "../../core/term/paths";
import { listedSessions, type TermRequestBody } from "../../core/term/protocol";
import { notifyFilter, notifyProblem, notifyView, type NotifyFilter, type NotifyView } from "../../core/term/webNotify";
import { CLI_VERSION } from "../../core/version";
import { renderTable } from "../../core/output/table";
import type { ParsedTermArgs } from "./termWorkerArgs";

/** 도움말 — `term` 도움말이 이 줄들을 싣는다. */
export const TERM_NOTIFY_HELP_LINES: readonly string[] = [
  "  ainecto term notify on <uuid|name> (--project <UUID>[,<UUID>…] | --workspace <UUID>[,…] | --all) [--agent me|person|all|<agentUUID>] [--kinds A,B] [--direct-only] [--include-backlog]",
  "      deliver new AiNecto notifications to that session's mailbox from now on, and wake it when its input box is empty. The options mean what they mean in the web inbox;",
  "      all given options must match. --agent: whose notifications (default me; person = yours, not your agents'). Run it again with other options to change them: it",
  "      continues where it was. Off unless you turn it on; it ends with the session. Notifications stay unread on the web. UUIDs: ainecto projects|workspaces|agents list",
  "  ainecto term notify ls                                    which sessions listen, to what, and why one is not listening or not woken",
  "  ainecto term notify off <uuid|name>                       stop, and drop that session's unread notification mail",
];

export const TERM_NOTIFY_FLAGS = { project: "string", workspace: "string", all: "boolean", agent: "string", kinds: "string", "direct-only": "boolean",
  "include-backlog": "boolean" } as const;

const USAGE = "Usage: ainecto term notify on <uuid|name> (--project <UUID>[,<UUID>…] | --workspace <UUID>[,…] | --all) [--agent me|person|all|<agentUUID>] "
  + "[--kinds A,B] [--direct-only] [--include-backlog] | ls | off <uuid|name>. Find the UUIDs with `ainecto projects list`, `ainecto workspaces list` and `ainecto agents list`.";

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
      : renderTable(rows.map(({ session, uuid, notify }) => ({ session, uuid, state: stateText(notify) + (notify.manual ? ", not woken" : ""), listens: filterText(notify) })),
        { columns: ["session", "uuid", "state", "listens"] }) ?? "");
  }
  if ((action !== "on" && action !== "off") || !ref || (action === "off" && flagged)) throw usage();
  const filter = action === "on" ? filterOf(args) : undefined;
  const target = await host.target(ref);
  const found = await daemonCaps(paths);
  if (found.daemon && !(found.caps && relaysFully(found.caps, ["notify-set", "notify-put"]))) {
    throw new TermError("TERM_NOTIFY_UNSUPPORTED", delegationRefusal(found.caps, "was changed", CLI_VERSION));
  }
  // 이 세션의 도구가 폴더의 에이전트 이름으로 접속하면 PC 연결과 다른 에이전트다 — 그 이름도 알려 자기가 한 일로 깨지 않게 한다.
  const cwd = filter ? listedSessions(await host.list()).find(({ name }) => name === target.name)?.cwd : undefined;
  const ownAgent = cwd !== undefined && existsSync(cwd) ? await readAgentName(cwd) : undefined;
  const data = await host.send(ref, { op: "notify-set", ...target, ...(filter ? { filter } : {}), ...(ownAgent !== undefined ? { ownAgent } : {}) });
  const answer = (data ?? {}) as { dropped?: number; notify?: unknown };
  const dropped = answer.dropped ? ` Dropped ${answer.dropped} unread notification mail(s); they are still in your AiNecto inbox.` : "";
  if (!filter) return host.print(data, `${target.name} no longer receives AiNecto notifications.${dropped}`);
  const notify = notifyView(answer.notify);
  if (!notify) throw new TermError("TERM_INTERNAL", "The term holder answered without the subscription.");
  const wakes = notify.manual ? ` ${target.name} is not woken by itself; read with \`ainecto term mail check\` inside it.` : "";
  return host.print(data, `${target.name}: ${stateText(notify)} — ${filterText(notify)}.${wakes}${dropped}`);
}

/** 조건 — 형식은 선 위 파서(webNotify.notifyFilter)와 같은 한 곳이 본다. */
function filterOf({ flags }: ParsedTermArgs): NotifyFilter {
  const list = (value: unknown): string[] | undefined => (typeof value === "string" ? value.split(",").map((item) => item.trim()).filter(Boolean) : undefined);
  const uuids = (value: unknown): string[] | undefined => list(value)?.map((item) => item.toLowerCase());
  const [projects, workspaces, kinds] = [uuids(flags.project), uuids(flags.workspace), list(flags.kinds)];
  const agent = typeof flags.agent === "string" ? flags.agent.trim().toLowerCase() : "me";
  // 범위는 셋 중 하나를 꼭 고른다 — 빠뜨린 것이 «전부»가 되지 않게.
  if ((flags.all === true) === (projects !== undefined || workspaces !== undefined)) throw usage();
  const filter = notifyFilter({ ...(projects ? { projects } : {}), ...(workspaces ? { workspaces } : {}), ...(agent === "me" ? {} : { agent }), ...(kinds ? { kinds } : {}),
    ...(flags["direct-only"] === true ? { directOnly: true } : {}), ...(flags["include-backlog"] === true ? { includeBacklog: true } : {}) });
  if (!filter) throw usage();
  return filter;
}

function stateText({ state, problem, unreadable }: NotifyView): string {
  const why = problem === undefined ? "" : ` (${notifyProblem(problem)})`;
  const lost = unreadable ? `, ${unreadable} notification(s) could not be read (see your AiNecto inbox on the web)` : "";
  if (state === "on") return (problem === undefined ? "listening" : `waiting${why}`) + lost;
  return (state === "stopped" ? `stopped${why}` : `starting${why || " (check again with `ainecto term notify ls`)"}`) + lost;
}

/** 조건 — 서버가 준 이름으로, 이름을 모르면 UUID 로. */
function filterText({ filter: { workspaces, projects, agent, kinds, directOnly, includeBacklog }, names }: NotifyView): string {
  const named = (uuids: string[]): string => uuids.map((uuid) => names?.[uuid] ?? uuid).join(", ");
  return [...(workspaces ? [`workspaces ${named(workspaces)}`] : []), ...(projects ? [`projects ${named(projects)}`] : []), ...(workspaces || projects ? [] : ["everything you can read"]),
    ...(agent === "person" ? ["for you, not your agents"] : agent === "all" ? ["for you and all your agents"] : agent !== undefined ? [`for agent ${named([agent])}`] : []),
    ...(kinds ? [`kinds ${kinds.join(", ")}`] : []), ...(directOnly ? ["direct only"] : []), ...(includeBacklog ? ["with backlog"] : [])].join("; ");
}

function usage(): TermError {
  return new TermError("TERM_USAGE", USAGE);
}

import { basename } from "node:path";
import { helpMentions } from "../os/launch";

/**
 * Codex 를 세션 PTY 아래에 붙여 띄운다(터미널 우편 수신 — 12-20 TESTER-CODEX 실측).
 *
 * 우편함은 호출 프로세스의 계보에서 holder 가 등록한 PTY 자식을 찾는다(caller.ts · 이름·환경 변수는 보지 않는다).
 * 그런데 Codex 0.179 의 대화형 TUI 는 이미 떠 있는 공용 app-server 데몬(`codex app-server --managed-daemon`)에 붙어,
 * 도구 명령을 그 데몬의 자식으로 실행한다 — 세션 PTY 밖이다. 실측: TUI(PTY 자식)는 자식이 없고, 우편 명령의 계보는
 * `5138 < 7547(codex app-server --managed-daemon) < 77503 < 1` 이라 TERM_MAIL_NOT_IN_SESSION 으로 거절됐다. 그 명령의 환경도
 * 데몬을 처음 띄운 다른 세션의 것(AINECTO_TERM_SESSION=PM2)이었다 — 환경으로 세션을 정하면 남의 우편함이 열린다.
 *
 * 그래서 판정 규칙은 그대로 두고, 실행할 때만 `--no-daemon`(Codex 도움말: «Run without the shared background server, even if it is
 * already running»)을 붙여 도구 명령이 세션 PTY 의 자손이 되게 한다. 원래 명령(spec.command)·매니페스트·ls 는 그대로다.
 *
 * 붙이는 경우: 첫 낱말이 codex 인 명령 배열 · 또는 로그인 셸 `-lc`/`-c` 한 줄이 `codex` 로 시작하고 셸 제어 글자가 없을 때.
 * 대화형(하위 명령 없음 · resume · fork)일 때만, 이미 --no-daemon·--remote 가 있으면 그대로. 설치된 codex 의 그 도움말에
 * --no-daemon 이 있을 때만(옛 판·찾지 못함·시간 초과면 그대로 — 고치기 전과 같다). Windows 는 그대로(이 경로는 macOS·Linux 에서 확인했다).
 */

export const CODEX_NO_DAEMON = "--no-daemon";

/** 대화형 TUI 를 여는 하위 명령 — 여기에만 붙인다. */
const ATTACHABLE = new Set(["resume", "fork"]);
/** 그 밖의 하위 명령(codex 0.179 `--help` Commands) — 대화형 TUI 가 아니라 그대로 둔다. */
const OTHER_SUBCOMMANDS = new Set([
  "agents", "exec", "e", "review", "login", "logout", "mcp", "plugin", "app-server", "remote-control", "app", "completion", "update", "doctor",
  "sandbox", "debug", "archive", "delete", "migrate-rollouts", "migrate-nfs-db", "unarchive", "exec-server", "features", "help", "mcp-server",
  "apply", "a", "cloud", "responses-api-proxy", "stdio-to-uds", "generate-ts",
]);
/** 이미 데몬을 고른 명령 — 사용자가 정한 것이라 그대로. */
const DAEMON_CHOSEN = new Set([CODEX_NO_DAEMON, "--remote", "--remote-auth-token-env"]);
/** 셸이 다른 명령을 함께 돌릴 수 있는 글자 — 있으면 줄을 고치지 않는다. */
const SHELL_CONTROL = /[;&|<>`$()\n\\]/;

/** 붙일 자리 — words(codex 뒤 낱말들) 안의 위치와 그때 도움말을 볼 하위 명령. 붙이지 않으면 undefined. 순수 함수. */
export function noDaemonSlot(words: readonly string[]): { at: number; sub: "tui" | "resume" | "fork" } | undefined {
  if (words.some((word) => DAEMON_CHOSEN.has(word.split("=")[0]!))) return undefined;
  const index = words.findIndex((word) => ATTACHABLE.has(word) || OTHER_SUBCOMMANDS.has(word));
  if (index < 0) return { at: 0, sub: "tui" };
  const sub = words[index]!;
  return ATTACHABLE.has(sub) ? { at: index + 1, sub: sub as "resume" | "fork" } : undefined;
}

export type CodexLaunch =
  | { form: "argv"; argv: string[]; slot: number; sub: "tui" | "resume" | "fork" }
  | { form: "line"; argv: string[]; line: string; offset: number; sub: "tui" | "resume" | "fork" };

/** 이 실행 배열이 붙일 수 있는 Codex 실행인가 — 아니면 undefined. 순수 함수. */
export function codexLaunchOf(argv: readonly string[]): CodexLaunch | undefined {
  const [command, ...rest] = argv;
  if (command === undefined) return undefined;
  if (basename(command) === "codex") {
    const slot = noDaemonSlot(rest);
    return slot ? { form: "argv", argv: [...argv], slot: slot.at + 1, sub: slot.sub } : undefined;
  }
  // 로그인 셸 한 줄(launch.shellLineCommand 의 [셸, -lc, 줄] · 셸 -c 줄)
  if (argv.length !== 3 || (argv[1] !== "-lc" && argv[1] !== "-c")) return undefined;
  const line = argv[2]!;
  if (SHELL_CONTROL.test(line)) return undefined;
  const tokens = [...line.matchAll(/\S+/g)];
  if (tokens[0]?.[0] !== "codex") return undefined;
  const slot = noDaemonSlot(tokens.slice(1).map((token) => token[0]));
  if (!slot) return undefined;
  // 붙일 낱말 바로 앞 낱말의 끝 — 그 뒤에 « --no-daemon» 을 넣는다(따옴표·간격은 그대로)
  const before = tokens[slot.at]!;
  return { form: "line", argv: [...argv], line, offset: before.index! + before[0].length, sub: slot.sub };
}

/** --no-daemon 을 넣은 실행 배열. 순수 함수. */
export function withNoDaemon(launch: CodexLaunch): string[] {
  if (launch.form === "argv") return [...launch.argv.slice(0, launch.slot), CODEX_NO_DAEMON, ...launch.argv.slice(launch.slot)];
  const line = `${launch.line.slice(0, launch.offset)} ${CODEX_NO_DAEMON}${launch.line.slice(launch.offset)}`;
  return [launch.argv[0]!, launch.argv[1]!, line];
}

/** 설치된 codex 가 그 하위 명령에서 --no-daemon 을 아는가 — 도움말에 있으면 true. 찾지 못함·오류·시간 초과는 false. */
export type NoDaemonProbe = (file: string, sub: "tui" | "resume" | "fork", env: Record<string, string>) => Promise<boolean>;

export const probeNoDaemon: NoDaemonProbe = (file, sub, env) =>
  helpMentions(file, sub === "tui" ? ["--help"] : [sub, "--help"], CODEX_NO_DAEMON, env, 3_000);

/** 세션을 띄울 실행 배열 — 붙일 수 있고 codex 가 지원하면 --no-daemon 을 넣고, 아니면 받은 그대로(Windows 는 probe 가 false). */
export async function attachCodex(argv: readonly string[], env: Record<string, string>, probe: NoDaemonProbe = probeNoDaemon): Promise<readonly string[]> {
  const launch = codexLaunchOf(argv);
  if (!launch) return argv;
  const file = launch.form === "argv" ? launch.argv[0]! : "codex";
  return (await probe(file, launch.sub, env)) ? withNoDaemon(launch) : argv;
}

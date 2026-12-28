import { mkdtemp, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { executePcRestart, idleRestartWatch, launchRestartHelper, WebRestart } from "../../src/adapters/cli/pcRestart";
import { startPcSession, type PcDeps } from "../../src/adapters/cli/pcCommand";
import { stringEnv } from "../../src/adapters/cli/termCommand";
import type { AgentLogRecord } from "../../src/core/agent/log";
import { SERVE_CONNECTED_PREFIX } from "../../src/core/agent/serve";
import { DaemonLog } from "../../src/core/term/daemonLog";
import { termPaths } from "../../src/core/term/paths";
import type { BridgeAnswer } from "../../src/core/term/remote";
import type { RestartAction } from "../../src/core/term/remoteChannel";
import { systemRestartProbe } from "../../src/core/term/restartPlan";
import { replaceFile } from "../support/replaceFile";

/**
 * 시험용 진입 — «모든 세션 다시 시작»의 도우미를 진짜 프로세스로 돌린다. PC 연결의 명령만 대역이다(Ctrl+C 에 0 으로 끝나는 «연결됨» 프로그램 — 서버·npx 없음).
 *   `restartAt.ts pc`              PC 연결 하나를 띄운다
 *   `restartAt.ts restart <번호>`   도우미(제품이 띄우는 모양 `pc restart --request <번호>` 도 받는다)
 *   `restartAt.ts web`             단추가 있는 PC 연결 — `$HOME/restart-web` 가 있으면 위 «PC 연결 하나»가 이것이다({@link serveWeb})
 * `$HOME/restart-late` 가 있으면 PC 연결을 끄는 바로 그때 세션 «late» 하나가 생긴다 · `$HOME/restart-die` 가 있으면 도우미가 세션을 다 닫고 새로 띄우기 직전에 SIGKILL 로 죽는다 · `$HOME/restart-broken` 이면 새 판이 돌지 않는다 ·
 * `$HOME/restart-busy` 이면 시험 삼아 띄운 폴더를 지울 수 없다(Windows 는 막 끝난 프로그램의 폴더를 잠깐 못 지운다).
 */
if (!/a(term|win)-/.test(homedir())) throw new Error("This fixture only runs in a test HOME.");
const script = process.argv[1]!;
const given = process.argv.slice(2);
const [what, request] = given[1] === "restart" ? ["restart", given[3]] : given;
// 상주 프로세스는 이 프로세스의 진입 파일로 뜬다 — 진짜 CLI 로.
process.argv[1] = fileURLToPath(new URL("../../src/bin/ainecto.ts", import.meta.url));
const LINE = `${SERVE_CONNECTED_PREFIX}test-host.`;
const CONNECTED = `if (process.argv.includes('--version')) process.exit(0); process.on('SIGINT', () => process.exit(0)); console.log(${JSON.stringify(LINE)}); setInterval(() => undefined, 1000);`;
const agentLog = join(homedir(), "agent.log");
const log = new DaemonLog<AgentLogRecord>(agentLog, `${agentLog}.1`);
const flagged = (name: string): boolean => existsSync(join(homedir(), name));
const pc = {
  io: { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr },
  json: false,
  interactive: false,
  paths: termPaths(),
  cwd: homedir(),
  sessionEnv: stringEnv(),
  flags: {},
  cliVersion: "0.28.0",
  managedCommand: (args: string[]) => {
    if (args[0] === "pc" && what === "restart" && flagged("restart-die")) process.kill(process.pid, "SIGKILL");
    const program = flagged("restart-web") ? [...process.execArgv, script, "web"] : ["-e", CONNECTED];
    return [process.execPath, ...program, "--", "--package", "@ainecto/mcp@0.28.0", "ainecto", ...args];
  },
  runner: async () => ({ exitCode: flagged("restart-broken") ? 1 : 0, stdout: "", stderr: "boom", missing: false }),
  agentLog,
  get stopDeadlineMs() {
    if (flagged("restart-late")) {
      rmSync(join(homedir(), "restart-late"));
      execFileSync(process.execPath, [...process.execArgv, process.argv[1]!, "term", "new", "late", "--", "cat"]);
    }
    return 10_000;
  },
  readyDeadlineMs: 10_000,
} as unknown as PcDeps;
const probe = systemRestartProbe(homedir(), pc.sessionEnv);

/**
 * 웹이 보내는 명령을 봉인 채널 대신 `$HOME/restart-ask` 로 받아 `$HOME/restart-answer` 로 답하는 PC 연결. 명령을 처리하고 도우미를 띄우는 것은 제품 코드 그대로다 —
 * 도우미는 이 세션 «안»에서 떠서 이 세션을 닫는다. 세션이 0개일 때 저절로 바꾸는 것도 본다.
 */
function serveWeb(): void {
  process.argv[1] = script;
  const [asked, answer] = [join(homedir(), "restart-ask"), join(homedir(), "restart-answer")];
  const deps = { paths: pc.paths, log, launch: launchRestartHelper({ flags: {}, log }) };
  const web = new WebRestart({ ...deps, probe });
  const idle = idleRestartWatch({ ...deps, cliVersion: pc.cliVersion, agentBusy: () => false });
  let busy = false;
  const tick = async (): Promise<void> => {
    idle({ watching: 0, remote: "on" } as BridgeAnswer);
    if (busy || !existsSync(asked)) return;
    busy = true;
    const action = JSON.parse(readFileSync(asked, "utf8")) as RestartAction;
    const result = await web.command(action, { endpoint: "https://ainecto.test/mcp", userId: "me", subject: "person", pcId: "pc" }).catch((error: unknown) => ({ error: String(error) }));
    // 답하기 전에 꺼지면 청한 것이 남아 다음 PC 연결이 답한다.
    rmSync(asked);
    replaceFile(answer, JSON.stringify(result));
    busy = false;
  };
  process.on("SIGINT", () => process.exit(0));
  console.log(LINE);
  setInterval(() => void tick(), 100);
}

if (what === "web") {
  serveWeb();
} else if (what === "restart") {
  process.exitCode = await executePcRestart({ request, pc, probe, log, makeTempDir: () => mkdtemp(join(tmpdir(), "art-")),
    removeDir: async (path) => {
      await rm(path, { recursive: true, force: true });
      if (flagged("restart-busy")) throw Object.assign(new Error("EBUSY: resource busy or locked, rmdir"), { code: "EBUSY" });
    } });
} else {
  await startPcSession(pc);
}
if (what !== "web") process.exit();

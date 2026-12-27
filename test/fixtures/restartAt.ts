import { mkdtemp, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { executePcRestart } from "../../src/adapters/cli/pcRestart";
import { startPcSession, type PcDeps } from "../../src/adapters/cli/pcCommand";
import { stringEnv } from "../../src/adapters/cli/termCommand";
import type { AgentLogRecord } from "../../src/core/agent/log";
import { SERVE_CONNECTED_PREFIX } from "../../src/core/agent/serve";
import { DaemonLog } from "../../src/core/term/daemonLog";
import { termPaths } from "../../src/core/term/paths";
import { systemRestartProbe } from "../../src/core/term/restartPlan";

/**
 * 시험용 진입 — «모든 세션 다시 시작»의 도우미를 진짜 프로세스로 돌린다. PC 연결의 명령만 대역이다(Ctrl+C 에 0 으로 끝나는 «연결됨» 프로그램 — 서버·npx 없음).
 *   `restartAt.ts pc`              PC 연결 하나를 띄운다
 *   `restartAt.ts restart <번호>`   도우미
 * `$HOME/restart-late` 가 있으면 PC 연결을 끄는 바로 그때 세션 «late» 하나가 생긴다 · `$HOME/restart-die` 가 있으면 도우미가 세션을 다 닫고 새로 띄우기 직전에 SIGKILL 로 죽는다 · `$HOME/restart-broken` 이면 새 판이 돌지 않는다.
 */
if (!homedir().includes("aterm-")) throw new Error("This fixture only runs in a test HOME.");
const [, , what, request] = process.argv;
// 상주 프로세스는 이 프로세스의 진입 파일로 뜬다 — 진짜 CLI 로.
process.argv[1] = fileURLToPath(new URL("../../src/bin/ainecto.ts", import.meta.url));
const CONNECTED = "if (process.argv.includes('--version')) process.exit(0); process.on('SIGINT', () => process.exit(0));"
  + ` console.log(${JSON.stringify(`${SERVE_CONNECTED_PREFIX}test-host.`)}); setInterval(() => undefined, 1000);`;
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
    return [process.execPath, "-e", CONNECTED, "--", "--package", "@ainecto/mcp@0.28.0", "ainecto", ...args];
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
if (what === "restart") {
  process.exitCode = await executePcRestart({ request, pc, probe, log, makeTempDir: () => mkdtemp(join(tmpdir(), "art-")),
    removeDir: (path) => rm(path, { recursive: true, force: true }) });
} else {
  await startPcSession(pc);
}
process.exit();

import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { WebRestart } from "../../src/adapters/cli/pcRestart";
import { systemRestartProbe } from "../../src/core/term/restartPlan";
import { openAgentLog } from "../../src/core/agent/log";
import { createPcNotifier } from "../../src/core/pc/pcNotify";
import { termPaths } from "../../src/core/term/paths";
import { createRemoteHttp, openRemoteLog, runRemoteBridge } from "../../src/core/term/remote";

/**
 * 시험 전용 — 원격 다리를 PC 연결(pc-bridge) 세션 «안»에서 돌린다(term 우편함 05a). 운영의 `pc run` 처럼 다리의 계보가 그 세션이라 holder 가 연결 주체
 * 등록을 받는다. 인자: 서버 주소 · pcId · 기대 userId · 기대 에이전트(사람이면 "null") · (선택) 신뢰 JSON {keysPath, accountKey, userId} — 주면 시험 브라우저의
 * 봉인 채널을 받는다(05c). 세션을 지우면 끝난다. «모든 세션 다시 시작»의 도우미는 띄우지 않고 그 번호를 `restart-launched` 에 적기만 한다.
 */
const [endpoint, pcId, userId, agent, trust] = process.argv.slice(2) as [string, string, string, string, string | undefined];
const paths = termPaths();
const log = openRemoteLog(paths);
const stop = new AbortController();
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) process.on(signal, () => stop.abort());
void runRemoteBridge({
  paths,
  http: createRemoteHttp({ endpoint, tokenProvider: { getAccessToken: async () => "t", refreshAfterUnauthorized: async () => "t" }, log }),
  log,
  pcId,
  hostName: "test-host",
  cliVersion: "dev",
  remoteEnabled: true,
  trust: trust === undefined ? undefined : JSON.parse(trust) as { keysPath: string; accountKey: string; userId: string },
  destination: `${endpoint}#${userId}`,
  notifier: createPcNotifier({ log, platform: "darwin", run: async () => undefined }),
  sessionEnv: Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string")),
  appHome: join(paths.dir, "app"),
  signal: stop.signal,
  print: () => undefined,
  owner: { endpoint, userId, callerAgentUuid: agent === "null" ? null : agent },
  restarter: new WebRestart({ paths, log: openAgentLog({ log: join(paths.dir, "agent.log"), previousLog: join(paths.dir, "agent.log.1") } as Parameters<typeof openAgentLog>[0]),
    probe: systemRestartProbe(homedir(), {}), launch: (id) => appendFileSync(join(paths.dir, "restart-launched"), `${id}\n`) }),
}).then(() => process.exit(0));

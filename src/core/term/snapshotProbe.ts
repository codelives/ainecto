import { AGENT_STOP_WAIT_MS } from "../agent/limits";
import { killTree, resolveCommand, spawnCapture } from "../os/launch";
import { helpDeclares } from "./agentLaunchModel";
import { helpDeclaresNoDaemon, helpDeclaresNoServer, type AgySupport, type CodexSupport } from "./mailLaunch";
import { helpDeclaresSnapshotOff, type TermAgentTool } from "./termRules";
import { fullAccessMode, webModeArgs } from "./webLaunch";

/**
 * 지정 Claude 재개의 기능 확인(총괄 웹·resume 설계 «4.2» · 결재 3) — 재개할 세션과 같은 cwd·env 에서 `claude --help` 를 비대화식으로 한 번.
 * 명령행에 대화 ID·규칙 원문을 넣지 않고, 출력은 판정에만 쓰고 저장·로그하지 않는다. 남은 응답 기한 안에서만 돌고, 연결이 끊기면(signal) 조회를 끈다.
 * 검사한 실행 파일(exe)을 그대로 실행에도 쓴다. 확정 판정: 정상 종료 + 두 옵션 선언 = off true · 정상 종료 + 선언 없음 = off false.
 * 그 밖(실행 파일 없음·띄우기 실패·0 아닌 종료·기한·취소)은 undefined(미확인 — 원래 명령의 plain 으로 연다).
 */
export interface SnapshotSupport {
  exe: string;
  off: boolean;
}

export async function probeSnapshotOff(options: ProbeOptions): Promise<SnapshotSupport | undefined> {
  const probe = await probeHelp("claude", options);
  return probe && { exe: probe.exe, off: helpDeclaresSnapshotOff(probe.help) };
}

/** Codex 작업자에 우편 도구를 붙일 수 있나(총괄 자동 수신 설계 «3») — 같은 실행 파일의 `codex --help` 가 `--no-daemon` 을 선언하는가. 미확인이면 undefined. */
export async function probeCodexNoDaemon(options: ProbeOptions): Promise<CodexSupport | undefined> {
  const probe = await probeHelp("codex", options);
  return probe && { exe: probe.exe, noDaemon: helpDeclaresNoDaemon(probe.help) };
}

/** agy 를 CLI 우편으로 깨울 수 있나(`--no-server`)와 «모두 허용»으로 띄울 수 있나 — 같은 실행 파일의 `agy --help` 가 선언하는가. 미확인이면 undefined. */
export async function probeAgy(options: ProbeOptions): Promise<AgySupport | undefined> {
  const probe = await probeHelp("agy", options);
  return probe && { exe: probe.exe, noServer: helpDeclaresNoServer(probe.help), fullAccess: helpDeclares(probe.help, webModeArgs("agy", fullAccessMode("agy"))) };
}

interface ProbeOptions {
  cwd: string;
  env: Record<string, string>;
  remainingMs: number;
  signal: AbortSignal;
}

/** 그 도구의 `--help` 를 세션과 같은 cwd·env 에서 한 번 — 정상 종료면 실행 파일과 출력(agy 는 도움말을 표준 오류로 낸다), 그 밖(없음·띄우기 실패·0 아닌 종료·기한·취소)은 undefined. */
function probeHelp(tool: TermAgentTool, options: ProbeOptions): Promise<{ exe: string; help: string } | undefined> {
  const exe = resolveCommand(tool, options.env);
  if (exe === undefined || options.remainingMs <= 0 || options.signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let child: ReturnType<typeof spawnCapture>;
    const finish = (result: { exe: string; help: string } | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal.removeEventListener("abort", stop);
      resolve(result);
    };
    const stop = (): void => {
      void killTree(child, AGENT_STOP_WAIT_MS).finally(() => finish(undefined));
    };
    const timer = setTimeout(stop, options.remainingMs);
    try {
      child = spawnCapture([exe, "--help"], { cwd: options.cwd, env: options.env });
    } catch {
      finish(undefined);
      return;
    }
    options.signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", () => finish(undefined));
    child.on("close", (code) => finish(code === 0 ? { exe, help: `${stdout}\n${stderr}` } : undefined));
  });
}

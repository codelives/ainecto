import { randomUUID } from "node:crypto";
import { tomlString } from "../agent/codexArgs";
import type { TermAgentTool, TermLaunch } from "./termRules";

/**
 * 세션 전용 우편 도구의 실행 인자(총괄 자동 수신 설계 «3») — 총괄·작업자의 실행 배열에 그 실행만의 MCP 서버 하나(`term mail bridge`)를 더한다. 순수 함수.
 *   Claude  `--mcp-config <JSON> --allowedTools mcp__<서버>__mail_exchange`
 *   Codex   `--no-daemon` + `-c mcp_servers.<서버>.*`(고정 command·args · 이 도구만 · 이 도구만 승인 생략) — 같은 실행 파일의 도움말이 `--no-daemon` 을 선언할 때만.
 *           공용 백그라운드 서버에 붙으면 이 실행의 `-c` 가 듣지 않는다.
 *   agy     붙이지 않는다 — 한 세션만의 등록을 아직 입증하지 못했다(설계 «4»).
 * ★원래 명령(spec.command)·매니페스트는 바꾸지 않는다. 사용자 설정·프로젝트 파일·다른 도구의 승인도 건드리지 않는다.
 */
export const MAIL_TOOL = "mail_exchange";

/** 우편 도구를 붙이지 않은 사유 — 그 세션은 CLI 로 수동 확인한다. agy: 자동 수신 미지원 · plain: 역할 없는 실행. */
export const MAIL_SKIPS = ["agy", "plain", "unsupported", "unverified"] as const;
export type MailSkip = (typeof MAIL_SKIPS)[number];

/** 세션의 우편 도구 준비 — 붙였으면 이 실행만의 서버 이름. */
export type MailSetup = { server: string } | { skip: MailSkip };

/** 도움말로 확인한 Codex 실행 파일(helpProbe) — 검사한 그 파일을 띄운다. */
export interface CodexSupport {
  exe: string;
  noDaemon: boolean;
}

export interface MailLaunchFacts {
  /** 이 실행만의 서버 이름({@link newMailServer}). */
  server: string;
  /** holder 가 지금 도는 번들의 실행 배열(holderImage.runningCommand). */
  command: readonly string[];
  codex?: CodexSupport;
}

/** 실행별 서버 이름 — 사용자 설정의 서버·다른 세션과 겹치지 않는다. */
export function newMailServer(): string {
  return `ainecto_mail_${randomUUID().slice(0, 8)}`;
}

/** `codex --help` 가 `--no-daemon` 을 «선언»하는가 — 줄 머리의 옵션만 본다(설명 속 언급은 세지 않는다). */
export function helpDeclaresNoDaemon(help: string): boolean {
  return /^\s*(?:-[A-Za-z], )?--no-daemon\s*$/m.test(help);
}

/** 역할이 붙은 실행 배열에 우편 도구를 더한다 — 미지원이면 배열을 그대로 두고 사유만. */
export function withMailTool(launch: TermLaunch, tool: TermAgentTool, facts: MailLaunchFacts): TermLaunch & { mail: MailSetup } {
  const skip = (reason: MailSkip): TermLaunch & { mail: MailSetup } => ({ ...launch, mail: { skip: reason } });
  const { server } = facts;
  const [command = "", ...head] = facts.command;
  const args = [...head, "term", "mail", "bridge", server];
  const mail = { server };
  switch (tool) {
    case "claude":
      return { ...launch, mail, argv: [...launch.argv, "--mcp-config", JSON.stringify({ mcpServers: { [server]: { command, args } } }),
        "--allowedTools", `mcp__${server}__${MAIL_TOOL}`] };
    case "codex": {
      if (!facts.codex) return skip("unverified");
      if (!facts.codex.noDaemon) return skip("unsupported");
      const key = `mcp_servers.${server}`;
      const config = [
        `${key}.command=${tomlString(command)}`,
        `${key}.args=[${args.map(tomlString).join(",")}]`,
        `${key}.enabled_tools=[${tomlString(MAIL_TOOL)}]`,
        `${key}.tools.${MAIL_TOOL}.approval_mode="approve"`,
      ];
      return { ...launch, mail, argv: [facts.codex.exe, "--no-daemon", ...config.flatMap((entry) => ["-c", entry]), ...launch.argv.slice(1)] };
    }
    case "agy":
      return skip("agy");
  }
}

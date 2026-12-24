import { randomUUID } from "node:crypto";
import { tomlString } from "../agent/codexArgs";
import type { TermAgentTool, TermLaunch } from "./termRules";

/**
 * 세션 전용 우편 도구의 실행 인자(총괄 자동 수신 설계 «3») — 총괄·작업자·표준 도구로 연 일반 세션(세션 연결 설계 «3»)의 실행 배열에 그 실행만의 MCP 서버 하나(`term mail bridge`)를 더한다. 순수 함수.
 *   Claude  `--mcp-config <JSON> --allowedTools mcp__<서버>__mail_exchange`
 *   Codex   `--no-daemon` + `-c mcp_servers.<서버>.*`(고정 command·args · 이 도구만 · 이 도구만 승인 생략) — 같은 실행 파일의 도움말이 `--no-daemon` 을 선언할 때만.
 *           공용 백그라운드 서버에 붙으면 이 실행의 `-c` 가 듣지 않는다. `codex resume` 이면 그 뒤에 넣는다(하위 명령이 자기 옵션으로 받는다).
 *   agy     도구는 붙이지 않는다(한 세션만의 등록이 없다 — `--settings` 가 `mcpServers` 를 거절한다 · 1.6.2 실측). 대신 `--no-server` 로 띄워 CLI(`term mail check`)로 깨운다 —
 *           같은 실행 파일의 도움말이 선언할 때만(1.6.0 부터). 공용 서버에 붙으면 명령이 이 세션의 자손이 아니라 우편함도, 뒤에서 도는 명령도 알 수 없다.
 * ★원래 명령(spec.command)·매니페스트는 바꾸지 않는다. 사용자 설정·프로젝트 파일·다른 도구의 승인도 건드리지 않는다.
 */
export const MAIL_TOOL = "mail_exchange";

/** 우편 도구를 붙이지 않은 사유 — 그 세션은 CLI 로 수동 확인한다. agy: `--no-server` 를 모르는 agy, 부를 `ainecto` 가 없는 agy(holder.launchSession) · plain: 셸·모르는 옵션이 든 명령·`--no-rules`·작업자가 연 세션·restore. */
export const MAIL_SKIPS = ["agy", "plain", "unsupported", "unverified"] as const;
export type MailSkip = (typeof MAIL_SKIPS)[number];

/** 세션의 우편 도구 준비 — 붙였으면 이 실행만의 서버 이름 · cli: 도구 없이 CLI 로 읽으라고 깨운다(agy). */
export type MailSetup = { server: string } | { cli: true } | { skip: MailSkip };

/** 도움말로 확인한 Codex 실행 파일(helpProbe) — 검사한 그 파일을 띄운다. */
export interface CodexSupport {
  exe: string;
  noDaemon: boolean;
}

/** 도움말로 확인한 agy 실행 파일(helpProbe) — 검사한 그 파일을 띄운다. */
export interface AgySupport {
  exe: string;
  noServer: boolean;
  /** «모두 허용» 옵션을 아는 판인가 — 모르면 작업 세션에 붙이지 않는다(workerDesk). */
  fullAccess: boolean;
}

export interface MailLaunchFacts {
  /** 이 실행만의 서버 이름({@link newMailServer}). */
  server: string;
  /** holder 가 지금 도는 번들의 실행 배열(holderImage.runningCommand). */
  command: readonly string[];
  codex?: CodexSupport;
  agy?: AgySupport;
}

/** 실행별 서버 이름 — 사용자 설정의 서버·다른 세션과 겹치지 않는다. */
export function newMailServer(): string {
  return `ainecto_mail_${randomUUID().slice(0, 8)}`;
}

/** `codex --help` 가 `--no-daemon` 을 «선언»하는가 — 줄 머리의 옵션만 본다(설명 속 언급은 세지 않는다). */
export function helpDeclaresNoDaemon(help: string): boolean {
  return /^\s*(?:-[A-Za-z], )?--no-daemon\s*$/m.test(help);
}

/** `agy --help` 가 `--no-server` 를 «선언»하는가 — 줄 머리의 옵션만 본다(그 줄에 설명이 이어진다). */
export function helpDeclaresNoServer(help: string): boolean {
  return /^\s*--no-server(?:\s{2,}\S.*)?$/m.test(help);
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
      const before = launch.argv[1] === "resume" ? 2 : 1;
      return { ...launch, mail, argv: [facts.codex.exe, ...launch.argv.slice(1, before), "--no-daemon", ...config.flatMap((entry) => ["-c", entry]), ...launch.argv.slice(before)] };
    }
    case "agy":
      if (!facts.agy?.noServer) return skip("agy");
      return { ...launch, mail: { cli: true }, argv: [facts.agy.exe, "--no-server", ...launch.argv.slice(1)] };
  }
}

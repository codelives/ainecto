import { exchangeJsonLines } from "../os/launch";
import type { MainFacts } from "./termRules";

/**
 * Codex 총괄 시작문을 실행 설정(-c developer_instructions=…)으로 붙여도 되나 — 사용자 값을 덮지 않으려고 먼저 본다(term 우편함 07d · 설계 «6.1»).
 * 같은 실행 파일·폴더·환경으로 로컬 app-server 를 잠깐 띄워 config/read 한 번(전역·신뢰된 프로젝트 층을 반영한 실제 값). 모델·로그인과 무관하다.
 * 판정할 수 없으면 "unknown" — 총괄은 시작문 없이 원래 codex 로 연다(planMainLaunch 의 unverified).
 */
export type CodexSetting = MainFacts["codexSetting"];

/** config/read 응답 → 판정. 칸이 있고 null 이면 없음, 문자열(빈 문자열 포함)이면 있음, 그 밖(칸 없음·오류·모양 다름)은 판정 불가. 순수 함수. */
export function codexSettingFrom(message: unknown): CodexSetting {
  const result = (message as { result?: unknown } | undefined)?.result;
  const config = (result as { config?: unknown } | null | undefined)?.config;
  if (!config || typeof config !== "object" || Array.isArray(config) || !Object.hasOwn(config, "developer_instructions")) return "unknown";
  const value = (config as Record<string, unknown>).developer_instructions;
  if (value === null) return "absent";
  return typeof value === "string" ? "present" : "unknown";
}

/** codex(해석된 실행 파일)의 사용자 developer_instructions 를 묻는다 — 초기화 → initialized → config/read(cwd). deadline 이 지나면 판정 불가. */
export async function readCodexSetting(command: string, options: { cwd: string; env: Record<string, string>; deadline: number }): Promise<CodexSetting> {
  const answered = await exchangeJsonLines([command, "app-server"], options,
    [{ id: 1, method: "initialize", params: { clientInfo: { name: "ainecto-term", version: "1" } } }],
    (message, send) => {
      const id = (message as { id?: unknown } | null)?.id;
      if (id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "config/read", params: { cwd: options.cwd } });
        return undefined;
      }
      return id === 2 ? codexSettingFrom(message) : undefined;
    });
  return answered ?? "unknown";
}

import { MODE_MINE, screenLinesFromBottom, type AgentActualReader, type AgentLaunchAdapter, type AgentMode } from "./agentLaunchModel";

/**
 * Claude Code 기본 Agent 어댑터(KAN-2042 순서 1) — ★모델 조회를 하지 않는다. 명세 경로(Agent SDK supportedModels())의 허용 인증·
 * 동일 환경·부작용 조건이 검증되지 않았고, 원본 CLI 의 내부 제어 메시지는 제품 계약으로 채택하지 않는다(설계 2.1 · 6절 표 마지막 행).
 * 그래서 후보는 늘 unsupported(권한만) — 원래 CLI 의 기본 실행만 제공한다.
 */

/**
 * 권한 — 웹이 쓰던 결재 목록을 PC 로 옮긴 것(`--permission-mode <값>`).
 * ★auto 는 선택 모델의 supportsAutoMode 근거가 필요한데 모델 조회를 하지 않으므로 넣지 않는다(설계 4.1).
 */
const CLAUDE_MODES: readonly AgentMode[] = [
  { id: MODE_MINE, args: [] },
  ...["manual", "plan", "acceptEdits"].map((id) => ({ id, args: ["--permission-mode", id] })),
  { id: "bypassPermissions", args: ["--permission-mode", "bypassPermissions"], danger: true },
];

/**
 * 첫 입력 전 판독(순수) — 입력 칸 아래 권한 줄 «⏸ plan mode on» · «⏵⏵ accept edits on» · «⏸ manual mode on» · «⏵⏵ bypass permissions on»
 * (실측 2.1.352 · 기본은 사용자 설정대로 «⏵⏵ auto mode on»). 낱말을 붙이고 끝의 «mode» 를 뗀 글을 권한 id 와 대소문자 무시로 잇는다.
 * 모델·단계는 고를 수 없으므로(조회 안 함) 읽지 않는다.
 */
export const claudeReadActual: AgentActualReader = (screen, { modes }) => {
  for (const line of screenLinesFromBottom(screen)) {
    const status = /^\s*(?:⏸|⏵⏵)\s+(.+?) on\b/.exec(line);
    if (!status) continue;
    const key = status[1]!.replace(/\s+/g, "").toLowerCase().replace(/mode$/, "");
    const mode = modes.find((candidate) => candidate.id.toLowerCase() === key);
    return mode ? { mode: mode.id } : {};
  }
  return undefined;
};

export const claudeLaunchAdapter: AgentLaunchAdapter = {
  agent: "claude-code",
  query: async () => ({ state: "unsupported", modes: CLAUDE_MODES, reason: "sdkUnverified" }),
  readActual: claudeReadActual,
};

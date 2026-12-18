import { MODE_MINE, type AgentLaunchAdapter, type AgentMode } from "./agentLaunchModel";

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

export const claudeLaunchAdapter: AgentLaunchAdapter = {
  agent: "claude-code",
  query: async () => ({ state: "unsupported", modes: CLAUDE_MODES, reason: "sdkUnverified" }),
  // 첫 입력 전 같은 PTY 에서 별칭이 가리키는 실제 모델·effort·권한을 독립적으로 읽는 수단이 아직 입증되지 않았다(설계 7절).
  readActual: null,
};

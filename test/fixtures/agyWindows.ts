/**
 * agy 가 입력란 자리를 대신 차지하는 창(모양은 오르카 v1.4.312 의 agy 1.5.x 녹화) — 화면 판독(termAgyPrompt)과 실물 holder(termInterrupt.integration)가 같은 글을 쓴다.
 * 위에는 앞선 입력의 선과 `>` 줄이 남아 있다({@link agyWindow}).
 */
export const agyWindows = (rule: string): Record<string, string[]> => ({
  permission: ["Command", rule, "Requesting permission for:", "   curl -sI https://example.com", "Run this command?", "> 1. Yes, run command", "  2. No, cancel",
    "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command", "esc to cancel                    accept-edits · Model · high"],
  // 명령 글에 입력란처럼 생긴 줄이 들어 있어도 속지 않는다.
  spoofed: ["Command", rule, "Requesting permission for:", "   printf '", rule, "> ", rule, "Run this command?", "> 1. Yes, run command", "  2. No, cancel",
    "  ↑/↓ Navigate · tab Amend", "esc to cancel"],
  question: ["Question", rule, "Question 1/1: Which one?", "> 1. Option A (Recommended)", "  2. Option B", "  ↑/↓ Navigate · enter Select · esc Skip", "esc to cancel"],
  trust: ["Accessing workspace:", "", "/w", "", "Do you trust the contents of this project?", "", "> Yes, I trust this folder", "  No, exit", "",
    "  ↑/↓ Navigate · enter Confirm", "auto · Model · high"],
  survey: ["How's the CLI experience so far? Help us improve:", "[1] Good  [2] Fine  [3] Bad  [0] Skip", "? for shortcuts"],
});

/** 창이 뜬 화면의 줄 — 앞선 입력 아래에 창. */
export const agyWindow = (rule: string, rows: string[]): string[] => [rule, "> Run it", "● Ran (ls)", ...rows];

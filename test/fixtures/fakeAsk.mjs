// 시험용 «Claude 단일 질문 창»(0.21.3) — 진짜 PTY 자식. 설정 JSON(argv[2])의 화면(frames)을 그리고 루트 `state=blocked:kind=question` 을 보고한다.
// 받은 바이트는 그대로 out 파일에 덧붙인다. ↓ 마다 다음 보기(마지막 보기 다음은 직접 입력의 빈 편집 «blank»), 붙여넣기가 answer 와 같으면 «typed»,
// Enter 면 «done» + state=working. variant 로 어긋난 앱을 만든다:
//   stuck  → ↓ 를 받아도 다시 그리지 않는다          skip → ↓ 한 번에 두 칸
//   swap   → 첫 ↓ 에 다른 질문(«other»)              permission → 첫 ↓ 에 kind=permission 보고 + 권한 화면
//   menu-after-paste → 붙여넣기 뒤 보고는 그대로 두고 권한 화면을 그린다
import { appendFileSync, readFileSync } from "node:fs";

const cfg = JSON.parse(readFileSync(process.argv[2], "utf8"));
const osc = (body) => `\x1b]7501;${body}\x07`;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
let focus = cfg.start;
let downs = 0;
const frame = (at) => (typeof at === "number" ? `o${at}` : at);
const draw = (name) => process.stdout.write(cfg.frames[name]);
draw(frame(focus));
process.stdout.write(osc("state=blocked:app=claude-code:kind=question"));
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  appendFileSync(cfg.out, text);
  if (text === "\x1b[B" || text === "\x1bOB") {
    downs += 1;
    if (cfg.variant === "stuck") return;
    if (cfg.variant === "swap" && downs === 1) return draw("other");
    if (cfg.variant === "permission" && downs === 1) {
      process.stdout.write(osc("state=blocked:app=claude-code:kind=permission"));
      return draw("permission");
    }
    if (typeof focus === "number") focus += cfg.variant === "skip" ? 2 : 1;
    if (typeof focus === "number" && focus > cfg.k) focus = "blank";
    return draw(frame(focus));
  }
  if (text.startsWith("\x1b[200~")) {
    if (cfg.variant === "menu-after-paste") return draw("permission");
    if (text.slice(6, text.indexOf("\x1b[201~")) === cfg.answer) draw("typed");
    return;
  }
  if (text === "\r") {
    draw("done");
    process.stdout.write(osc("state=working:app=claude-code"));
  }
});

// 시험용 «도구»(term 우편함 07c) — claude·codex·agy 자리에 놓는 node 전경 프로그램(셸이 아니다). OSC 7501 로 idle 을 알린다.
// 실행 인자는 $HOME/agent-<세션>.args 에 JSON 한 줄, 받은 바이트는 $HOME/agent-<세션>.in 에 그대로 덧붙인다(세션 이름 = AINECTO_TERM_SESSION).
// 붙여넣기(ESC[200~ … ESC[201~) 뒤 Enter 면 working → idle 을 알린다. 붙여넣기 밖에서 친 한 줄(끝 CR)은 /bin/sh -c 로 자식에서 실행한다 —
// 세션 안 계보에서 07 요청을 보내는 자리(총괄·작업자의 명령). 승인창·모델은 없다.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const name = process.env.AINECTO_TERM_SESSION ?? "unknown";
const file = (suffix) => join(homedir(), `agent-${name}.${suffix}`);
appendFileSync(file("args"), `${JSON.stringify(process.argv.slice(2))}\n`);
const report = (state) => process.stdout.write(`\x1b]7501;state=${state}\x07`);

process.stdin.setRawMode(true);
let pending = "";
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  appendFileSync(file("in"), text);
  pending += text;
  if (!pending.endsWith("\r")) return;
  const line = pending;
  pending = "";
  if (line.includes("\x1b[200~")) {
    report("working");
    report("idle");
    return;
  }
  try {
    execFileSync("/bin/sh", ["-c", line.slice(0, -1)], { stdio: "ignore" });
  } catch {
    // 명령의 실패는 그 명령의 결과 파일이 말한다.
  }
  report("idle");
});
report("idle");

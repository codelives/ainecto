import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { quote, rig, ROOT } from "../termRig";

const FAKE = join(ROOT, "test/fixtures/fakeAgentLaunch.mjs");
const TUI = join(ROOT, "test/fixtures/fakeAgentTui.mjs");
const ROWS = ["g-hydro-high\tG Hydro (High)", "g-hydro-low\tG Hydro (Low)"];
const HELP: Record<string, string> = {
  claude: `  --permission-mode <mode>  Permission mode to use (choices: "acceptEdits",\n                            "bypassPermissions", "manual", "plan")\n  --model <model>`,
  codex: "  -s, --sandbox <SANDBOX_MODE>\n          [possible values: read-only, workspace-write, danger-full-access]\n\n      --approve-for-me",
  agy: "  --mode     Set the agent execution mode for this session (accept-edits, auto, plan)\n  --model    Model\n  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting",
};

/**
 * 기본 Agent 세 도구의 대역을 이 시험 HOME 의 PATH 앞에 둔다(KAN-2042) — 조회 = fakeAgentLaunch · 화면 = fakeAgentTui. 부른 것은 $HOME/calls.log 에 한 줄씩.
 * 조회 동작은 $HOME/scenario 의 낱말(없으면 ok), 화면 동작은 $HOME/tui.mode 로 고른다.
 */
export function fakeAgents(): void {
  const home = (file: string): string => join(rig.home, file);
  const bin = home("bin");
  mkdirSync(bin);
  for (const tool of ["claude", "codex", "agy"]) {
    const node = quote(process.execPath);
    writeFileSync(home(`help-${tool}`), `${HELP[tool]}\n`);
    writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $1" >> "$HOME/calls.log"\ncase "$1" in\n--help) exec cat "$HOME/help-${tool}"${tool === "agy" ? " >&2" : ""};;\n`
      + `--version|models|app-server) exec ${node} ${quote(FAKE)} "$@";;\nesac\nexec ${node} ${quote(TUI)} ${tool} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  rig.env.PATH = `${bin}:${rig.env.PATH}`;
  // 기본 만들기는 로그인 셸을 지난다 — 셸이 PATH 를 다시 짜도 대역이 먼저다(이 PC 의 진짜 도구를 띄우지 않는다).
  for (const profile of [".zprofile", ".bash_profile", ".profile"]) writeFileSync(home(profile), `export PATH="$HOME/bin:$PATH"\n`);
  rig.env.FAKE_AGY_ROWS = JSON.stringify(ROWS);
  rig.env.FAKE_LAUNCH_LOG = home("launch.log");
  writeFileSync(home("scenario"), "");
}

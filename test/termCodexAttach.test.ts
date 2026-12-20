import { helpMentions } from "../src/core/os/launch";
import { attachCodex, codexLaunchOf, noDaemonSlot, withNoDaemon, type NoDaemonProbe } from "../src/core/term/codexAttach";
import { lineageOf, matchCaller, parseProcessTable } from "../src/core/term/caller";

/**
 * Codex 를 세션 PTY 아래에 붙여 띄운다(터미널 우편 수신 — 12-20 TESTER-CODEX 실측: 공용 데몬의 자식이라 TERM_MAIL_NOT_IN_SESSION).
 * 판정 규칙(caller.ts)은 그대로 — 실행할 때 --no-daemon 만 붙인다.
 */
const yes: NoDaemonProbe = async () => true;
const no: NoDaemonProbe = async () => false;
const ENV = { PATH: "/usr/bin" };

describe("붙일 자리", () => {
  it("하위 명령 없음(대화형 TUI) → codex 바로 뒤 · resume·fork → 하위 명령 바로 뒤", () => {
    expect(noDaemonSlot([])).toEqual({ at: 0, sub: "tui" });
    expect(noDaemonSlot(["-s", "workspace-write", "-a", "on-request"])).toEqual({ at: 0, sub: "tui" });
    expect(noDaemonSlot(["resume", "--sandbox", "workspace-write", "01a27319-e2a1-7a02-9158-7d8dafbebc62"])).toEqual({ at: 1, sub: "resume" });
    expect(noDaemonSlot(["-m", "gpt", "fork", "--last"])).toEqual({ at: 3, sub: "fork" });
  });

  it("대화형이 아닌 하위 명령 · 이미 데몬을 고른 명령은 그대로", () => {
    expect(noDaemonSlot(["exec", "do it"])).toBeUndefined();
    expect(noDaemonSlot(["app-server", "--listen", "unix://"])).toBeUndefined();
    expect(noDaemonSlot(["resume", "--no-daemon", "x"])).toBeUndefined();
    expect(noDaemonSlot(["--remote", "ws://127.0.0.1:1"])).toBeUndefined();
    expect(noDaemonSlot(["--remote=ws://127.0.0.1:1"])).toBeUndefined();
  });
});

describe("실행 배열", () => {
  it("TESTER-CODEX 의 명령(codex resume … <id>) → resume 뒤에 --no-daemon", () => {
    const argv = ["codex", "resume", "--sandbox", "workspace-write", "--ask-for-approval", "on-request", "01a27319-e2a1-7a02-9158-7d8dafbebc62"];
    expect(withNoDaemon(codexLaunchOf(argv)!)).toEqual(["codex", "resume", "--no-daemon", "--sandbox", "workspace-write", "--ask-for-approval", "on-request", "01a27319-e2a1-7a02-9158-7d8dafbebc62"]);
    expect(argv[2]).toBe("--sandbox");
  });

  it("경로로 준 codex · 로그인 셸 한 줄(웹 «+ 새 세션»)", () => {
    expect(withNoDaemon(codexLaunchOf(["/opt/homebrew/bin/codex"])!)).toEqual(["/opt/homebrew/bin/codex", "--no-daemon"]);
    expect(withNoDaemon(codexLaunchOf(["/bin/zsh", "-lc", "codex"])!)).toEqual(["/bin/zsh", "-lc", "codex --no-daemon"]);
    expect(withNoDaemon(codexLaunchOf(["/bin/zsh", "-lc", "codex -s workspace-write -a on-request -m \"gpt-5[1]\""])!))
      .toEqual(["/bin/zsh", "-lc", "codex --no-daemon -s workspace-write -a on-request -m \"gpt-5[1]\""]);
    expect(withNoDaemon(codexLaunchOf(["/bin/zsh", "-lc", "codex resume --all"])!)).toEqual(["/bin/zsh", "-lc", "codex resume --no-daemon --all"]);
  });

  it("codex 가 아닌 명령 · 셸 제어 글자가 있는 줄 · 다른 도구는 그대로", () => {
    expect(codexLaunchOf(["claude", "--resume", "x"])).toBeUndefined();
    expect(codexLaunchOf(["/bin/zsh", "-l"])).toBeUndefined();
    expect(codexLaunchOf(["/bin/zsh", "-lc", "claude"])).toBeUndefined();
    expect(codexLaunchOf(["/bin/zsh", "-lc", "codex; rm -rf x"])).toBeUndefined();
    expect(codexLaunchOf(["/bin/zsh", "-lc", "codex $(echo x)"])).toBeUndefined();
    expect(codexLaunchOf(["/bin/zsh", "-lc", "codexx"])).toBeUndefined();
    expect(codexLaunchOf(["/bin/zsh", "-lc", "codex exec hi"])).toBeUndefined();
  });
});

describe("attachCodex", () => {
  it("지원하면 붙이고, 지원하지 않으면(옛 판·없음·Windows) 받은 그대로", async () => {
    const argv = ["codex", "resume", "x"];
    expect(await attachCodex(argv, ENV, yes)).toEqual(["codex", "resume", "--no-daemon", "x"]);
    expect(await attachCodex(argv, ENV, no)).toBe(argv);
    const shell = ["/bin/zsh", "-l"];
    expect(await attachCodex(shell, ENV, yes)).toBe(shell);
  });

  it("도움말은 그 하위 명령으로 본다", async () => {
    const seen: string[] = [];
    const probe: NoDaemonProbe = async (file, sub) => { seen.push(`${file} ${sub}`); return true; };
    await attachCodex(["codex", "fork", "--last"], ENV, probe);
    await attachCodex(["/bin/zsh", "-lc", "codex"], ENV, probe);
    expect(seen).toEqual(["codex fork", "codex tui"]);
  });
});

describe("도움말 확인", () => {
  it("옵션이 낱말로 있을 때만 · 없는 프로그램·Windows 는 false", async () => {
    expect(await helpMentions(process.execPath, ["-e", "console.log('  --no-daemon  Run without')"], "--no-daemon", { PATH: "" }, 3_000, "darwin")).toBe(true);
    expect(await helpMentions(process.execPath, ["-e", "console.log('  --no-daemonize')"], "--no-daemon", { PATH: "" }, 3_000, "darwin")).toBe(false);
    expect(await helpMentions("/nonexistent/codex", ["--help"], "--no-daemon", { PATH: "" }, 3_000, "darwin")).toBe(false);
    expect(await helpMentions(process.execPath, ["-e", "console.log('--no-daemon')"], "--no-daemon", { PATH: "" }, 3_000, "win32")).toBe(false);
  });
});

describe("우편함 격리 회귀 — 판정 규칙은 그대로", () => {
  // 12-20 실측 계보: 우편 명령 5138 < 공용 데몬 7547 < 77503 < 1 · TESTER-CODEX PTY 자식 98258(자식 없음)
  const TABLE = [
    "    1     0 Thu Dec 10 14:00:00 2026",
    "77503     1 Thu Dec 10 14:02:44 2026",
    " 7547 77503 Fri Dec 18 08:40:47 2026",
    " 5138  7547 Sun Dec 20 04:59:33 2026",
    "97373     1 Sun Dec 20 03:00:00 2026",
    "98258 97373 Sun Dec 20 03:10:00 2026",
    "98246 97373 Sun Dec 20 03:09:00 2026",
    " 7300 98258 Sun Dec 20 05:10:00 2026",
    " 7301  7300 Sun Dec 20 05:10:01 2026",
  ].join("\n");
  const sessions = [
    { name: "TESTER-CODEX", pid: 98258, started: "Sun Dec 20 03:10:00 2026" },
    { name: "Claude-Dev", pid: 98246, started: "Sun Dec 20 03:09:00 2026" },
  ];

  it("공용 데몬 아래의 명령은 여전히 어느 세션의 우편함도 열지 못한다(outside)", () => {
    expect(matchCaller(lineageOf(parseProcessTable(TABLE), 5138), sessions)).toEqual({ ok: false, reason: "outside" });
  });

  it("--no-daemon 으로 띄운 Codex 의 명령(PTY 자손)은 그 세션만 — 다른 세션이 아니다", () => {
    const match = matchCaller(lineageOf(parseProcessTable(TABLE), 7301), sessions);
    expect(match.ok && match.session.name).toBe("TESTER-CODEX");
  });

  it("PID 가 같아도 생성 시각이 다르면 열지 않는다(replaced)", () => {
    const reused = sessions.map((s) => (s.name === "TESTER-CODEX" ? { ...s, started: "Sat Dec 19 01:00:00 2026" } : s));
    expect(matchCaller(lineageOf(parseProcessTable(TABLE), 7301), reused)).toEqual({ ok: false, reason: "replaced" });
  });
});

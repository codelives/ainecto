import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { cli, LONG, ok, rig, ROOT, TSX, until, useWinRig, WINDOWS, type Run } from "./winRig";

/**
 * 우편 호출자 판정 불가(Windows · term 우편함 04 P0-1) — 명명 파이프의 상대 pid 를 아직 확인할 수단이 없다(Node 공개 API 에 없음).
 * 판정이 불완전하면 네 명령 모두 본문·수령표 없이 거절하고, 저장·읽음은 일어나지 않으며, 일반 입력은 그대로다.
 */
function mail(args: string[], body?: string): Promise<Run> {
  return new Promise((done) => {
    const child = execFile(process.execPath, ["--import", TSX, join(ROOT, "src/bin/ainecto.ts"), "term", "mail", ...args, "--json"],
      { env: rig.env, cwd: rig.home, windowsHide: true }, (error, stdout, stderr) => {
        done({ code: error && typeof error.code === "number" ? error.code : 0, stdout, stderr });
      });
    child.stdin?.end(body ?? "");
  });
}

describe.runIf(WINDOWS)("Windows term mail — 호출자 판정 불가", () => {
  useWinRig();

  it("status·send·check·ack 모두 TERM_MAIL_CALLER_UNVERIFIED · 표준 출력 0 · 로그에 본문 0 · 같은 세션의 입력·화면은 그대로", async () => {
    await ok("term", "new", "a", "--", rig.shell);
    const listed = JSON.parse(await ok("term", "ls", "--json")) as { data: { sessions: { name: string; instance: string }[] } };
    const address = listed.data.sessions.find((session) => session.name === "a")!.instance;
    const runs = [
      await mail(["status"]),
      await mail(["send", "--to", address, "--seq", "1", "--type", "report", "--stdin"], "WINMAILMARK"),
      await mail(["check"]),
      await mail(["ack", "not-a-receipt"]),
    ];
    for (const run of runs) {
      expect(run.code).not.toBe(0);
      expect(run.stdout).toBe("");
      expect((JSON.parse(run.stderr) as { error: { code: string } }).error.code).toBe("TERM_MAIL_CALLER_UNVERIFIED");
    }
    await ok("term", "send", "a", "--", "echo still-typing");
    await ok("term", "key", "a", "enter");
    await until(async () => {
      const screen = JSON.parse((await cli("term", "read", "a", "--json")).stdout) as { data: { lines: string[] } };
      return screen.data.lines.some((line) => /^still-typing\s*$/.test(line));
    }, "plain input after refusals");
    for (const log of [rig.paths.log, rig.paths.holderLog]) {
      expect(await readFile(log, "utf8").catch(() => "")).not.toContain("WINMAILMARK");
    }
  }, LONG);
});

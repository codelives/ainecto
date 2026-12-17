import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { alive, cli, forceKill, LONG, ok, outerPid, rig, ROOT, TSX, until, useWinRig, WINDOWS } from "./winRig";

/**
 * Windows 우편 호출자 판정(term 우편함 04) — 진짜 CLI·바깥·holder·ConPTY. 우편 명령은 «세션 안의 cmd»가 친다:
 * 바깥이 받은 명명 파이프의 상대 pid(GetNamedPipeClientProcessId — powershell Add-Type)를 읽고, 부모 pid·생성 시각(Win32_Process)으로
 * 그 세션의 PTY 자식까지 잇는다. 판정이 불완전하면(조회 수단이 없음 등) 네 명령 모두 본문·수령표 없이 거절한다.
 */
let counter = 0;

type Mail = { ok: true; data: Record<string, unknown> } | { ok: false; code: string; message: string; stdout: string };

/**
 * 실패 진단 — 바깥·holder 로그의 끝 줄들을 거르지 않고(bad_message·daemon_stop 처럼 «실패» 낱말이 없는 줄도 원인이다).
 * 로그에는 사유 코드·글·길이만 있다(본문·비밀값 없음). CI 로그에서 원인을 바로 읽게.
 */
async function diagnostics(): Promise<string> {
  const tails = await Promise.all([rig.paths.log, rig.paths.holderLog].map(async (log) => (await readFile(log, "utf8").catch(() => ""))
    .split("\n").filter((line) => line.length > 0).slice(-12).join("\n")));
  return `\n--- daemon.log ---\n${tails[0]}\n--- holder.log ---\n${tails[1]}`;
}

/** 세션 안의 cmd 에서 `ainecto term mail … --json` 을 한 번 친다 — 표준 입력·출력은 파일로. */
async function inside(session: string, args: string[], body?: string): Promise<Mail> {
  counter += 1;
  const file = (suffix: string): string => join(rig.home, `mail-${counter}.${suffix}`);
  if (body !== undefined) writeFileSync(file("in"), body);
  const command = [`"${process.execPath}"`, "--import", `"${TSX}"`, `"${join(ROOT, "src/bin/ainecto.ts")}"`, "term", "mail", ...args, "--json"].join(" ")
    + ` < ${body !== undefined ? `"${file("in")}"` : "NUL"} > "${file("out")}" 2> "${file("err")}" & echo done> "${file("flag")}"`;
  await ok("term", "send", session, "--", command);
  await ok("term", "key", session, "enter");
  await until(() => existsSync(file("flag")), `term mail ${args.join(" ")} in ${session}`, 60_000);
  const stdout = readFileSync(file("out"), "utf8");
  if (stdout.trim().length > 0) {
    expect(stdout.trim().split("\n")).toHaveLength(1);
    return { ok: true, data: (JSON.parse(stdout) as { data: Record<string, unknown> }).data };
  }
  const error = (JSON.parse(readFileSync(file("err"), "utf8")) as { error: { code: string; message: string } }).error;
  return { ok: false, code: error.code, message: error.message, stdout };
}

async function stored(session: string, args: string[], body?: string): Promise<Record<string, unknown>> {
  const result = await inside(session, args, body);
  if (!result.ok) throw new Error(`term mail ${args.join(" ")} failed: ${result.code} — ${result.message}${await diagnostics()}`);
  return result.data;
}

async function refused(session: string, args: string[], body?: string): Promise<string> {
  const result = await inside(session, args, body);
  if (result.ok) throw new Error(`term mail ${args.join(" ")} should fail: ${JSON.stringify(result.data)}`);
  expect(result.stdout).toBe("");
  return result.code;
}

async function shells(...names: string[]): Promise<Record<string, string>> {
  for (const name of names) await ok("term", "new", name, "--", rig.shell);
  const listed = JSON.parse(await ok("term", "ls", "--json")) as { data: { sessions: { name: string; instance: string }[] } };
  return Object.fromEntries(names.map((name) => [name, listed.data.sessions.find((session) => session.name === name)!.instance]));
}

const send = (to: string, seq: number): string[] => ["send", "--to", to, "--seq", String(seq), "--type", "report", "--stdin"];

/** 바깥만 강제로 끈다 — holder·세션·우편은 그대로, 다음 CLI 가 rig.env 로 새 바깥을 띄운다. */
async function restartOuter(): Promise<void> {
  const outer = outerPid();
  forceKill(outer);
  if (outer !== undefined) await until(() => !alive(outer), "outer gone");
}

describe.runIf(WINDOWS)("Windows term mail — 호출자 판정", () => {
  useWinRig();

  it("성공: 세션 안의 cmd 는 자기 주소 · a→b 저장 → b 가 check(같은 본문) → ack · 세션 밖(시험 프로세스)은 본문 없이 NOT_IN_SESSION", async () => {
    const id = await shells("a", "b");
    expect(await stored("a", ["status"])).toMatchObject({ address: id.a, name: "a", nextSeq: 1, pending: 0 });
    expect(await stored("a", send(id.b!, 1), "윈도우 우편 WINMAILMARK")).toMatchObject({ status: "stored", to: id.b, seq: 1 });
    const mail = await stored("b", ["check"]);
    expect(mail).toMatchObject({ kind: "report", from: id.a, data: { body: "윈도우 우편 WINMAILMARK" }, remaining: 0 });
    expect(await stored("b", ["ack", String(mail.receipt)])).toMatchObject({ status: "acked", mailId: mail.mailId, remaining: 0 });

    const outside = await cli("term", "mail", "check", "--json");
    expect(outside.code).not.toBe(0);
    expect(outside.stdout).toBe("");
    expect((JSON.parse(outside.stderr) as { error: { code: string } }).error.code).toBe("TERM_MAIL_NOT_IN_SESSION");
    for (const log of [rig.paths.log, rig.paths.holderLog]) {
      expect(await readFile(log, "utf8").catch(() => "")).not.toContain("WINMAILMARK");
    }
  }, LONG * 2);

  it("판정 불가: 바깥에 조회 수단(powershell)이 없으면 status·send·check·ack 모두 본문·수령표 없이 거절 · 저장·읽음 변화 0 · 일반 입력은 그대로", async () => {
    const id = await shells("a", "b");
    await stored("a", send(id.b!, 1), "판정 불가 WINMAILMARK");
    const before = await stored("b", ["check"]);

    await restartOuter();
    const pathKey = Object.keys(rig.env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
    const path = rig.env[pathKey];
    rig.env[pathKey] = join(rig.home, "no-tools");
    try {
      expect(await refused("b", ["status"])).toBe("TERM_MAIL_CALLER_UNVERIFIED");
      expect(await refused("b", ["check"])).toBe("TERM_MAIL_CALLER_UNVERIFIED");
      expect(await refused("b", ["ack", String(before.receipt)])).toBe("TERM_MAIL_CALLER_UNVERIFIED");
      expect(await refused("a", send(id.b!, 2), "판정 불가 중 WINMAILMARK")).toBe("TERM_MAIL_CALLER_UNVERIFIED");
      await ok("term", "send", "a", "--", "echo still-typing");
      await ok("term", "key", "a", "enter");
      await until(async () => {
        const screen = JSON.parse((await cli("term", "read", "a", "--json")).stdout) as { data: { lines: string[] } };
        return screen.data.lines.some((line) => /^still-typing\s*$/.test(line));
      }, "plain input after refusals");
    } finally {
      await restartOuter();
      rig.env[pathKey] = path;
    }

    expect(await stored("b", ["check"])).toEqual(before);
    expect(await stored("a", ["status"])).toMatchObject({ nextSeq: 2 });
    for (const log of [rig.paths.log, rig.paths.holderLog]) {
      expect(await readFile(log, "utf8").catch(() => "")).not.toContain("WINMAILMARK");
    }
  }, LONG * 2);
});

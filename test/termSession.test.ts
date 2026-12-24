import { readFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import headless from "@xterm/headless";
import type { TermEvent } from "../src/core/term/protocol";
import { agentInputResult, encodeAgentData, foregroundOf } from "../src/core/term/agentPaste";
import { TermError } from "../src/core/term/errors";
import { buildWorkerInput } from "../src/core/term/termRules";
import { pasteBytes } from "../src/core/term/keys";
import { Mailbox } from "../src/core/term/mailbox";
import { AutoClose } from "../src/core/term/autoClose";
import { heldStep, mailPointer, type NoticeHold } from "../src/core/term/mailPointer";
import { foregroundProcesses, type ForegroundProbe, type TtyProcess } from "../src/core/os/launch";
import { TermSession, type AgentInputHold, type SessionSink, type SessionSpec } from "../src/core/term/session";
import { replaceFile } from "./support/replaceFile";
import { AUTO_MODE, PROBED, claudeIdle, paint } from "./fixtures/fullScreenPrompts";
import { askShot } from "./fixtures/askPrompts";
import { compute, type ComputeView } from "../src/core/term/compute";

/** 세션 하나를 데몬 없이 직접 — 진짜 PTY + 헤드리스 화면 + 직렬화(설계 2-2·2-3). */
async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await check()) {
      return;
    }
    await new Promise((done) => setTimeout(done, 50));
  }
  throw new Error(`timed out waiting for: ${what}`);
}

/** 세션은 명령을 친 셸의 환경을 받는다 — 시험도 같게(LANG 이 없으면 셸이 한글 입력을 메타 키로 읽는다). */
const ENV = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));

/** 입력원 — holder 는 연결마다 하나(임대 세대가 그대로인 동안 유효). 시험은 늘 유효한 입력원 하나. */
const ORIGIN = { source: {}, valid: () => true };
const always = (): boolean => true;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const RULE = "─".repeat(20);
/** 상태를 보고하는 앱의 빈 입력칸(지원 프롬프트 ❯ · 커서는 입력 시작점) + 루트 idle 보고. */
const BLANK_PROMPT_IDLE = `printf '\\033[2J\\033[H%s\\r\\n❯ \\r\\n%s\\033[2;3H\\033]7501;state=idle\\007' '${RULE}' '${RULE}'`;

class RecordingSink implements SessionSink {
  readonly events: TermEvent[] = [];
  send(event: TermEvent): void {
    this.events.push(event);
  }
}

describe("TermSession (real PTY)", () => {
  it("runs the command with the session name in the environment, reads the screen, and ends with the exit code", async () => {
    const exits: number[] = [];
    const session = await TermSession.start(
      { name: "unit", cwd: await realpath(tmpdir()), command: ["/bin/sh"], env: ENV, createdAt: new Date().toISOString() },
      (_ended, exitCode) => exits.push(exitCode),
    );
    await session.send('echo "세션=$AINECTO_TERM_SESSION"', false, ORIGIN);
    await session.key("enter", ORIGIN);
    await until(async () => (await session.read({ scrollback: false })).includes("세션=unit"), "echo output");

    await session.send("exit 7", false, ORIGIN);
    await session.key("enter", ORIGIN);
    await until(() => exits.length === 1, "session exit");
    expect(exits).toEqual([7]);
  }, 30_000);

  it("TERM 이 비었거나 dumb 이면 xterm-256color 로 띄운다 — 맞는 값과 실행 명령에 적은 값은 그대로 · 입력을 받지 않는 관리 명령은 받은 그대로", async () => {
    const show = 'printf "TERM=[%s]" "$TERM"; sleep 30';
    const { TERM: _inherited, ...bare } = ENV;
    const cases: { env: Record<string, string>; command?: string[]; input?: "none"; shown: string }[] = [
      { env: { ...bare, TERM: "dumb" }, shown: "xterm-256color" },
      { env: { ...bare, TERM: "" }, shown: "xterm-256color" },
      { env: bare, shown: "xterm-256color" },
      { env: { ...bare, TERM: "screen-256color" }, shown: "screen-256color" },
      { env: { ...bare, TERM: "dumb" }, command: ["/usr/bin/env", "TERM=vt100", "/bin/sh", "-c", show], shown: "vt100" },
      { env: { ...bare, TERM: "dumb" }, input: "none", shown: "dumb" },
    ];
    for (const item of cases) {
      const session = await TermSession.start({ name: "termtype", cwd: await realpath(tmpdir()), command: item.command ?? ["/bin/sh", "-c", show], env: item.env,
        ...(item.input ? { input: item.input } : {}), createdAt: new Date().toISOString() }, () => undefined);
      const screen = async (): Promise<string> => (await session.read({ scrollback: false })).join("");
      await until(async () => (await screen()).includes("]"), "TERM printed");
      expect(await screen(), JSON.stringify({ given: item.env.TERM, command: item.command, input: item.input })).toBe(`TERM=[${item.shown}]`);
      expect(session.spec.env, "세션이 받은 환경은 그대로 — 작업 세션·도구 확인이 이것을 이어 쓴다").toBe(item.env);
      session.kill();
    }
  }, 30_000);

  it("an attach gets the serialized screen first, then only newer output", async () => {
    const session = await TermSession.start(
      { name: "attach", cwd: await realpath(tmpdir()), command: ["/bin/sh"], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    await session.send("printf '\\033[1;32mGREEN-BEFORE\\033[0m\\n'", false, ORIGIN);
    await session.key("enter", ORIGIN);
    await until(async () => (await session.read({ scrollback: false })).includes("GREEN-BEFORE"), "first output");

    const sink = new RecordingSink();
    session.attach(sink, 80, 24);
    await session.send("echo AFTER-ATTACH", false, ORIGIN);
    await session.key("enter", ORIGIN);
    await until(async () => (await session.read({ scrollback: false })).includes("AFTER-ATTACH"), "second output");

    expect(sink.events[0]?.event).toBe("screen");
    const view = new headless.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    for (const event of sink.events) {
      if (event.event === "screen" || event.event === "out") {
        await new Promise<void>((done) => view.write(Buffer.from(event.d, "base64").toString("utf8"), done));
      }
    }
    const lines: string[] = [];
    for (let index = 0; index < view.buffer.active.length; index += 1) {
      lines.push(view.buffer.active.getLine(index)?.translateToString(true) ?? "");
    }
    expect(lines.filter((line) => line === "GREEN-BEFORE")).toHaveLength(1);
    expect(lines).toContain("AFTER-ATTACH");
    const green = view.buffer.active.getLine(lines.indexOf("GREEN-BEFORE"))?.getCell(0);
    expect(green?.isBold()).toBeTruthy();
    expect(green?.getFgColor()).toBe(2);
    session.kill();
  }, 30_000);

  it("OSC 7501(term 우편함 01) — holder 가 질의에 한 번, DA 보다 먼저 답하고 붙은 어느 화면에도 질의를 보내지 않는다 · 보고는 agentState 로", async () => {
    // 앱 흉내: 날것 모드에서 질의(ST 종결) + DA 를 한 번에 쓰고, 돌아온 바이트 17개(7501 답 10 + DA 답 7)를 16진으로 찍는다.
    const script = [
      "sleep 1", "stty raw -echo",
      "printf '\\033]7501;?\\033\\\\\\033[c'",
      "dd bs=1 count=17 2>/dev/null | od -An -tx1 | tr -s ' \\n' ' '",
      "printf '\\033]7501;state=working\\007\\033]7501;state=blocked:kind=question:id=startup/update\\033\\\\\\033]7501;state=idle\\007'",
      "printf ' REPORTED'", "stty sane", "sleep 30",
    ].join("; ");
    const session = await TermSession.start(
      { name: "status", cwd: await realpath(tmpdir()), command: ["/bin/sh", "-c", script], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    expect(session.info().agentState).toBe("unknown");
    // 두 화면이 붙었다가 나중에 붙은 주인(크기 주인)만 뗀다 — 남은 화면은 주인이 아니고, DA 는 헤드리스가 답한다.
    const other = new RecordingSink();
    const owner = new RecordingSink();
    session.attach(other, 80, 24);
    session.attach(owner, 80, 24);
    session.detach(owner);
    await until(async () => (await session.read({ scrollback: false })).join("").includes("REPORTED"), "reports");
    const screen = (await session.read({ scrollback: false })).join("");
    // 7501 답(1b 5d 37 35 30 31 3b 3f 1b 5c)이 DA 답(1b 5b 3f …)보다 먼저, 한 번.
    expect(screen).toMatch(/1b 5d 37 35 30 31 3b 3f 1b 5c 1b 5b 3f/);
    expect(screen.match(/37 35 30 31/g)).toHaveLength(1);
    const seen = other.events.flatMap((event) => (event.event === "out" ? [Buffer.from(event.d, "base64").toString("utf8")] : [])).join("");
    expect(seen).not.toContain("7501;?");
    expect(seen).toContain("7501;state=blocked");
    // 하위 blocked 는 루트 idle 로 덮이지 않는다.
    expect(session.info().agentState).toBe("blocked");
    session.kill();
  }, 30_000);

  it("입력 실행자(term 우편함 02) — 앞선 send 가 화면을 기다리는 동안 온 raw 키는 그 뒤에 쓴다(도착 순서)", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-order-"));
    const out = join(dir, "got");
    const session = await TermSession.start(
      { name: "order", cwd: dir, command: ["/bin/sh", "-c", `stty raw -echo; head -c 2 > '${out}'; sleep 30`], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    const sink = new RecordingSink();
    session.attach(sink, 80, 24);
    await new Promise((done) => setTimeout(done, 500));
    const sent = session.send("a", false, ORIGIN);
    await session.input(sink, Buffer.from("b"), always);
    await sent;
    await until(async () => (await readFile(out, "utf8").catch(() => "")).length === 2, "two bytes");
    expect(await readFile(out, "utf8")).toBe("ab");
    session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("kill(P0-3) — 수락한 순간 미실행 입력을 거절하고 우편함을 닫는다: 끝 콜백이 늦어도(HUP 무시) 화면을 기다리던 send·key 를 뒤늦게 쓰지 않는다", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-kill-"));
    const out = join(dir, "got");
    const session = await TermSession.start(
      { name: "kill", cwd: dir, command: ["/bin/sh", "-c", `trap '' HUP; stty raw -echo; cat > '${out}'`], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    await sleep(500);
    const sender = new Mailbox("00000000-0000-4000-8000-0000000000aa", true);
    sender.send(session.mailbox, { to: session.instance, seq: 1, type: "report", body: "before kill" });
    const sent = session.send("one", false, ORIGIN).catch((error: unknown) => error);
    const key = session.key("enter", ORIGIN).catch((error: unknown) => error);
    session.kill();
    expect(await sent).toMatchObject({ code: "TERM_SESSION_ENDED" });
    expect(await key).toMatchObject({ code: "TERM_SESSION_ENDED" });
    // 우편함도 kill 을 수락한 순간 닫힌다(끝 콜백 전) — 본문은 사라지고 새 우편은 받지 않는다.
    expect(session.mailbox.check()).toEqual({ empty: true, remaining: 0 });
    expect(() => sender.send(session.mailbox, { to: session.instance, seq: 2, type: "report", body: "after kill" })).toThrow(expect.objectContaining({ code: "TERM_MAIL_NO_RECIPIENT" }));
    await sleep(500);
    expect(await readFile(out, "utf8").catch(() => "")).toBe("");
    process.kill(-session.info().pid, "SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("연결 끊김(P0-3) — forget 한 연결의 줄 선 날것 입력은 쓰지 않고 거절한다(앞선 다른 입력원의 send 는 그대로)", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-forget-"));
    const out = join(dir, "got");
    const session = await TermSession.start(
      { name: "forget", cwd: dir, command: ["/bin/sh", "-c", `stty raw -echo; cat > '${out}'`], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    const sink = new RecordingSink();
    session.attach(sink, 80, 24);
    await sleep(500);
    const sent = session.send("a", false, ORIGIN);
    const raw = session.input(sink, Buffer.from("b"), always).catch((error: unknown) => error);
    session.forget(sink);
    await sent;
    expect(await raw).toMatchObject({ code: "TERM_INPUT_CANCELLED" });
    await until(async () => (await readFile(out, "utf8").catch(() => "")).length >= 1, "first byte");
    await sleep(300);
    expect(await readFile(out, "utf8")).toBe("a");
    session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("사용자 제출(term 우편함 03) — 조각을 붙여넣기 규칙으로 잇고 Enter 는 따로, 그 사이 온 날것 키는 Enter 뒤 · 붙은 화면이 있으면 쓰기 전에 거절", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-submit-"));
    const out = join(dir, "got");
    const session = await TermSession.start(
      { name: "submit", cwd: dir, command: ["/bin/sh", "-c", `stty raw -echo; head -c 6 > '${out}'; sleep 30`], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    await sleep(500);
    const sink = new RecordingSink();
    session.attach(sink, 80, 24);
    await expect(session.submit(["ab"], ORIGIN)).rejects.toMatchObject({ code: "TERM_SUBMIT_ATTACHED" });
    session.detach(sink);
    const done = session.submit(["ab", "cd"], ORIGIN);
    await sleep(100);
    await session.send("x", false, ORIGIN);
    await done;
    await until(async () => (await readFile(out, "utf8").catch(() => "")).length === 6, "six bytes");
    expect(await readFile(out, "utf8")).toBe("abcd\rx");
    session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("막지 않는다(0.21.5 · Ryan 12-19) — 질문 보고·오류·상태 상실·초안·입력란 없음·보고 없는 대체 화면·승인 메뉴여도 본문+Enter · 본문 뒤 상태·화면이 바뀌어도 Enter · 빈 제출은 Enter 한 번 · 잠금 없음", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-submit-open-"));
    const file = async (name: string, text: string): Promise<string> => {
      const path = join(dir, `${name}.screen`);
      await writeFile(path, text);
      return path;
    };
    const IDLE = "printf '\\033]7501;state=idle\\007'";
    const ALT = "printf '\\033[?1049hfull screen'";
    const menu = await file("menu", claudeIdle(AUTO_MODE, { 13: "Do you want to proceed?", 14: "❯ 1. Yes", 15: "  2. No", 17: "Esc to cancel · Tab to amend" }));
    const probed = await file("probed", PROBED.find((item) => item.name === "claude blank (measured footer)")!.output);
    const slash = await file("slash", PROBED.find((item) => item.name === "claude / list (selected row)")!.output);
    const draft = `printf '\\033[2J\\033[H%s\\r\\n❯ DRAFT\\r\\n%s\\033[2;8H\\033]7501;state=idle\\007' '${RULE}' '${RULE}'`;
    // before = 보내기 전 화면·보고 · after(있으면) = 본문을 받은 뒤 바꾸는 것(본문 바이트 수를 알아야 해 붙여넣기 모드를 적는다).
    const cases: { name: string; before: string; after?: { change: string; bracketed: boolean }; parts?: string[] }[] = [
      { name: "question", before: "printf '\\033]7501;state=blocked:kind=question\\007'" },
      { name: "error", before: "printf '\\033]7501;state=error\\007'" },
      { name: "lost", before: `${IDLE}; printf '\\033c'` },
      { name: "draft", before: draft },
      { name: "nobox", before: "printf '\\033[2J\\033[Hworking on it\\033]7501;state=idle\\007'" },
      { name: "alt", before: ALT },
      { name: "menu", before: `cat '${menu}'; ${IDLE}` },
      { name: "blink-after", before: BLANK_PROMPT_IDLE, after: { change: "printf '\\033]7501;state=blocked:id=q\\007\\033]7501;state=clear:id=q\\007'", bracketed: false } },
      { name: "reset-after", before: BLANK_PROMPT_IDLE, after: { change: "printf '\\033c'", bracketed: false } },
      { name: "slash-after", before: `cat '${probed}'; ${IDLE}`, after: { change: `cat '${slash}'`, bracketed: true } },
      { name: "empty-agent", before: BLANK_PROMPT_IDLE, parts: [] },
      { name: "empty-alt", before: ALT, parts: [] },
    ];
    const started = await Promise.all(cases.map(async (item) => {
      const out = join(dir, `${item.name}.got`);
      const wait = item.after ? `head -c ${Buffer.byteLength(pasteBytes("BODY", item.after.bracketed))} > '${out}'; ${item.after.change}; cat >> '${out}'` : `cat > '${out}'`;
      const session = await TermSession.start({ name: item.name, cwd: dir, env: ENV, createdAt: new Date().toISOString(), cols: 80, rows: 24,
        command: ["/bin/sh", "-c", `stty raw -echo; ${item.before}; ${wait}`] }, () => undefined);
      return { ...item, out, session };
    }));
    await sleep(600);
    const results = await Promise.allSettled(started.map(async ({ session, parts }) => {
      const bracketed = (await session.modes()).bracketedPaste;
      await session.submit(parts ?? ["BODY"], ORIGIN);
      return bracketed;
    }));
    await sleep(400);
    for (const [index, { name, out, session, parts }] of started.entries()) {
      const result = results[index]!;
      expect(result, name).toMatchObject({ status: "fulfilled" });
      const body = parts ?? ["BODY"];
      const want = `${body.map((part) => pasteBytes(part, (result as PromiseFulfilledResult<boolean>).value)).join("")}\r`;
      expect(await readFile(out, "utf8"), name).toBe(want);
      session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it("잠금 없음(0.21.6 · Ryan 12-20) — 본문 뒤 붙은 화면이 생겨 partial 이어도 다른 탭이 기다리던 Enter 는 그 뒤 쓰고, 뒤에 온 새 입력도 쓴다", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-submit-check-"));
    const out = join(dir, "got");
    const session = await TermSession.start(
      { name: "check", cwd: dir, command: ["/bin/sh", "-c", `stty raw -echo; head -c 4 > '${out}'; cat >> '${out}'`], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    await sleep(400);
    const tabA = { source: {}, valid: always };
    const tabB = { source: {}, valid: always };
    const a = session.submit(["abcd"], tabA);
    await until(async () => (await readFile(out, "utf8").catch(() => "")) === "abcd", "body");
    const b = session.key("enter", tabB);
    const sink = new RecordingSink();
    session.attach(sink, 80, 24);
    await expect(a).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
    await b;
    session.detach(sink);
    await session.send("z", false, tabB);
    await until(async () => (await readFile(out, "utf8")) === "abcd\rz", "waiting Enter and the next input");
    session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);
});


/**
 * 우편 넣기(term 우편함 05b · 설계 05 «5.3·5.4»·«8 시험 계획» 전송·전경·대화상자·미확정 줄) — 진짜 PTY 에 가짜 전경 관찰을 끼운다.
 * PTY 의 /bin/sh 가 «에이전트»다(상태 보고는 스크립트의 printf). 전경은 시험이 정한다 — 본문이 파일에 닿기 전/후로 바꿔 두 쓰기 직전을 각각 재현한다.
 * 실기 전경(tcgetpgrp) 관찰은 launch.foregroundProcesses 을 셸 PTY 의 sleep 으로 따로 본다(맨 아래).
 */
describe("TermSession — 우편 넣기(05b)", () => {
  const BODY = "한글 <<<가짜 시작 >>>가짜 끝\r\n줄 \x1b[31m색 \x1b[201~붙여넣기 끝 \u202e방향";
  const LINE = encodeAgentData({ kind: "report", trusted: false, data: { body: BODY } });
  const PASTE = pasteBytes(LINE, true);
  const PASTE_BYTES = Buffer.byteLength(PASTE, "utf8");
  const IDLE = "printf '\\033]7501;state=idle\\007'";
  const READY = "printf READY";

  type Front = "agent" | "shell" | "exit" | "background" | "pid-reuse" | "exe-swap" | "probe-failed";
  /** 가짜 전경 — 전경 그룹 구성원을 바꿔 여섯 상황을 만든다. PTY 자식(pid)이 에이전트(명령으로 연 세션). */
  function probeOf(pid: number, front: Front): ForegroundProbe {
    const row = (extra: Partial<TtyProcess>): TtyProcess => ({ pid, ppid: 1, pgid: pid, tpgid: pid, started: "T0", startedBy: 0, exe: "agent", ...extra });
    const other = (exe: string): TtyProcess => row({ pid: pid + 1, ppid: pid, pgid: pid + 1, tpgid: pid + 1, exe });
    switch (front) {
      case "agent": return { ok: true, rows: [row({})] };
      case "shell": return { ok: true, rows: [row({ tpgid: pid + 1 }), other("sh")] };
      case "exit": return { ok: true, rows: [row({ tpgid: pid + 1 })] };
      case "background": return { ok: true, rows: [row({ tpgid: pid + 1 }), other("vim")] };
      case "pid-reuse": return { ok: true, rows: [row({ started: "T1" })] };
      case "exe-swap": return { ok: true, rows: [row({ exe: "other" })] };
      case "probe-failed": return { ok: false, reason: "ps failed" };
    }
  }

  /**
   * 세션 하나 — script 를 PTY 에서 돌리고 out 에 받은 바이트를 남긴다. front = 전경(armed: 시험이 넣기를 요청했나 · written: 본문이 파일에 닿았나).
   * 상태 보고 때(요청 전)는 늘 에이전트가 전경이다.
   */
  async function agentSession(dir: string, name: string, script: string, front: (at: { armed: boolean; written: boolean }) => Front = () => "agent") {
    let armed = false;
    const out = join(dir, name);
    const written = (): boolean => {
      try {
        return readFileSync(out).length > 0;
      } catch {
        return false;
      }
    };
    const session = await TermSession.start(
      { name, cwd: dir, command: ["/bin/sh", "-c", script.replaceAll("OUT", `'${out}'`)], env: ENV, createdAt: new Date().toISOString() },
      () => undefined, undefined, async (pid) => probeOf(pid, armed ? front({ armed, written: written() }) : "agent"),
    );
    const sender = new Mailbox("00000000-0000-4000-8000-0000000000bb", true);
    let seq = 0;
    const mail = (body: string): void => {
      seq += 1;
      sender.send(session.mailbox, { to: session.instance, seq, type: "report", body });
    };
    const got = async (): Promise<string> => await readFile(out, "utf8").catch(() => "");
    const insert = (opId: string) => (armed = true) && session.insertMail({ revision: session.mailbox.status().revision, opId }, ORIGIN);
    return { session, out, mail, got, insert };
  }

  it("전송 — 사람 요청 전 0회 · 첫 한 건만 구분자로 감싼 한 줄을 bracketed paste · 반영 대기 뒤 Enter 한 번 · 읽음은 그대로 · 같은 판본 두 번째 쓰기 0", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-agent-send-"));
    const a = await agentSession(dir, "send", `stty raw -echo; ${IDLE}; cat > OUT`);
    await until(() => a.session.info().agentState === "idle", "idle report");
    a.mail(BODY);
    a.mail("둘째");
    a.mail("셋째");
    await sleep(400);
    expect(await a.got(), "도착만으로는 쓰지 않는다").toBe("");
    const before = a.session.mailbox.check();

    const done = a.insert("op-1");
    const twin = a.insert("op-1");
    const other = a.insert("op-2");
    await until(async () => Buffer.byteLength(await a.got(), "utf8") >= PASTE_BYTES, "pasted line");
    expect(await a.got(), "Enter 는 반영 대기 뒤").toBe(PASTE);
    expect(await done).toEqual({ result: "submitted" });
    expect(await twin).toMatchObject({ result: "stale" });
    expect(await other).toMatchObject({ result: "stale" });
    await until(async () => (await a.got()) === `${PASTE}\r`, "enter once");
    const text = await a.got();
    expect(text.startsWith("\x1b[200~<<<")).toBe(true);
    expect(text.split("\x1b[201~")).toHaveLength(2);
    expect(JSON.parse(text.slice("\x1b[200~<<<".length, -">>>\x1b[201~\r".length))).toEqual({ kind: "report", trusted: false, data: { body: BODY } });
    expect(a.session.mailbox.check(), "넣기는 읽음을 바꾸지 않는다").toEqual(before);
    expect(a.session.mailbox.status().pending).toBe(3);

    // 같은 opId·다른 요청·추가 도착 뒤에도 같은 판본은 다시 넣지 않는다.
    expect(await a.insert("op-1")).toMatchObject({ result: "stale", code: "inserted" });
    a.mail("넷째");
    expect(await a.insert("op-3")).toMatchObject({ result: "stale", code: "inserted" });
    // 판이 다르면 stale.
    expect(await a.session.insertMail({ revision: 0, opId: "op-4" }, ORIGIN)).toMatchObject({ result: "stale" });
    await sleep(400);
    expect(await a.got()).toBe(`${PASTE}\r`);
    // ack 로 첫 건이 사라지면 다음 글을 넣는다.
    if (!("receipt" in before)) throw new Error("expected mail");
    a.session.mailbox.ack(before.receipt);
    expect(await a.insert("op-6")).toEqual({ result: "submitted" });
    a.session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("전경 — 셸 복귀·종료·백그라운드·PID 재사용·실행 파일 교체·관찰 실패: 본문 전이면 0바이트(not-sent) · 본문 뒤면 Enter 0회와 partial", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-agent-front-"));
    const fronts: Front[] = ["shell", "exit", "background", "pid-reuse", "exe-swap", "probe-failed"];
    const runs = await Promise.all(fronts.flatMap((front) => [
      agentSession(dir, `${front}-body`, `stty raw -echo; ${IDLE}; cat > OUT`, () => front).then((rig) => ({ rig, front, at: "body" as const })),
      agentSession(dir, `${front}-enter`, `stty raw -echo; ${IDLE}; cat > OUT`, ({ written }) => (written ? front : "agent")).then((rig) => ({ rig, front, at: "enter" as const })),
    ]));
    for (const { rig } of runs) await until(() => rig.session.info().agentState === "idle", "idle report");
    // 보고 때 전경(에이전트)을 고정한 뒤 — 본문 전 케이스는 이미 전경이 바뀌어 있다.
    // 관찰 1 — 본문을 받은 A 가 끝나고 다른 프로그램 B 가 done 을 보고해도 Enter 는 본문 때 신원과 비교한다(B 로 가지 않는다).
    const handover = await agentSession(dir, "handover", `stty raw -echo; ${IDLE}; head -c ${PASTE_BYTES} > OUT; printf '\\033]7501;state=done\\007'; cat >> OUT`,
      ({ written }) => (written ? "background" : "agent"));
    await until(() => handover.session.info().agentState === "idle", "idle report");
    handover.mail(BODY);
    const handed = handover.insert("op");
    const results = await Promise.all(runs.map(async ({ rig }) => {
      rig.mail(BODY);
      return await rig.insert("op");
    }));
    expect(await handed).toMatchObject({ result: "partial" });
    await sleep(500);
    expect(await handover.got()).toBe(PASTE);
    handover.session.kill();
    for (const [index, { rig, front, at }] of runs.entries()) {
      const label = `${front} before ${at}`;
      if (at === "body") {
        expect(results[index], label).toMatchObject({ result: "not-sent", code: "TERM_AGENT_NOT_FRONT" });
        expect(await rig.got(), label).toBe("");
        // 실행권을 놓았다 — 원인이 사라지면 다시 넣을 수 있다(자동 재시도는 없다).
        expect(rig.session.mailbox.snapshot().droppable, label).toBe(1);
      } else {
        expect(results[index], label).toMatchObject({ result: "partial" });
        expect(await rig.got(), label).toBe(PASTE);
        // 재입력 0회 · 같은 판본은 다시 넣지 않는다.
        expect(await rig.insert("op-again"), label).toMatchObject({ result: "stale", code: "inserted" });
      }
      rig.session.kill();
    }
    await sleep(300);
    for (const { rig, at } of runs) expect(await rig.got()).toBe(at === "body" ? "" : PASTE);
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it("대화상자 — blocked(하위 id)·미보고·error·clear 는 본문 전 0바이트 · 본문 뒤 blocked·잠깐 blocked·error·clear·리셋이면 Enter 0회와 partial · 정상 working 은 넣는다", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-agent-dialog-"));
    const osc = (body: string): string => `printf '\\033]7501;${body}\\007'`;
    const before: Record<string, string> = {
      blocked: `${IDLE}; ${osc("state=blocked:id=startup")}`,
      silent: "true",
      error: osc("state=error"),
      clear: `${IDLE}; ${osc("state=clear")}`,
    };
    const after: Record<string, string> = {
      blocked: osc("state=blocked:kind=permission"),
      blink: `${osc("state=blocked:id=q")}; ${osc("state=clear:id=q")}`,
      error: osc("state=error"),
      clear: osc("state=clear"),
      reset: "printf '\\033c'",
    };
    const runs = await Promise.all([
      ...Object.entries(before).map(async ([name, setup]) =>
        ({ name: `before-${name}`, rig: await agentSession(dir, `before-${name}`, `stty raw -echo; ${setup}; ${READY}; cat > OUT`), want: "not-sent" })),
      ...Object.entries(after).map(async ([name, change]) =>
        ({ name: `after-${name}`, rig: await agentSession(dir, `after-${name}`, `stty raw -echo; ${IDLE}; ${READY}; head -c ${PASTE_BYTES} > OUT; ${change}; cat >> OUT`), want: "partial" })),
      { name: "working", rig: await agentSession(dir, "working", `stty raw -echo; ${osc("state=working")}; ${READY}; cat > OUT`), want: "submitted" },
    ]);
    // 준비 표지가 화면에 보일 때까지 — 그 앞의 상태 보고는 모두 처리됐다(부하에서 고정 대기 대신).
    for (const { name, rig } of runs) await until(async () => (await rig.session.read({ scrollback: false })).join("").includes("READY"), `${name} ready`);
    const results = await Promise.all(runs.map(async ({ rig }) => {
      rig.mail(BODY);
      return await rig.insert("op");
    }));
    await sleep(500);
    for (const [index, { name, rig, want }] of runs.entries()) {
      expect(results[index], name).toMatchObject({ result: want });
      expect(await rig.got(), name).toBe(want === "not-sent" ? "" : want === "partial" ? PASTE : `${PASTE}\r`);
      rig.session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 60_000);
});

/**
 * 실기 전경 관찰(05b) — 가짜 PTY 시험과 따로, 셸 PTY 에서 무해한 sleep 으로 OS 의 전경 그룹을 읽는다(launch.foregroundProcesses · Linux 는 같은 코드가 /proc 를 읽는다).
 * 셸 → sleep 이 전경 → 끝나면 셸 · 백그라운드 sleep 은 전경이 아니다. Windows 는 확인 수단이 없어 «확인 불가»여야 한다.
 */
describe.skipIf(process.platform === "win32")("TermSession — 실기 전경 관찰(05b)", () => {
  it("셸이 전경 → 전경 sleep 이 우두머리(계보는 셸에서) → 끝나면 다시 셸 · 백그라운드 sleep 은 전경이 아니다", async () => {
    const session = await TermSession.start(
      { name: "front", cwd: await realpath(tmpdir()), command: ["/bin/sh"], env: ENV, createdAt: new Date().toISOString() }, () => undefined);
    const pid = session.info().pid;
    const front = async () => foregroundOf(await foregroundProcesses(pid, 10_000), pid);
    await sleep(500);
    const leader = async (): Promise<number | undefined> => {
      const seen = await front();
      return seen.ok ? seen.group.group : undefined;
    };
    expect(await leader()).toBe(pid);

    await session.send("sleep 2", false, ORIGIN);
    await session.key("enter", ORIGIN);
    let during: Awaited<ReturnType<typeof front>> | undefined;
    await until(async () => {
      during = await front();
      return during.ok && during.group.group !== pid;
    }, "sleep in front");
    expect(during).toMatchObject({ ok: true, group: { members: [{ exe: expect.stringMatching(/sleep$/) }] } });
    await until(async () => (await leader()) === pid, "shell back in front");

    await session.send("sleep 5 &", false, ORIGIN);
    await session.key("enter", ORIGIN);
    await sleep(500);
    expect(await leader(), "백그라운드 sleep 은 전경이 아니다").toBe(pid);
    session.kill();
  }, 30_000);

  /**
   * 검토 P0 재현(astra-term-mail-05b-review) — 진짜 OS 전경 관찰로. 에이전트가 상태를 보고하고 끝난 뒤 셸·같은 그룹의 다른 프로그램이 전경이면 넣지 않는다.
   * 셸에 들어갈 수 있는 줄이라 본문은 구문 오류로만 끝나는 글이다(실행되는 명령 없음).
   */
  const SH_ENV = { ...ENV, SHELL: "/bin/sh" };
  const idleThenDone = `sh -c 'printf "\\033]7501;state=idle\\007"; sleep 1; printf "\\033]7501;state=done\\007"'`;
  async function shellRig(command: string[] | null) {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-agent-real-"));
    const session = await TermSession.start({ name: "real", cwd: dir, command, env: SH_ENV, createdAt: new Date().toISOString() }, () => undefined);
    const sender = new Mailbox("00000000-0000-4000-8000-0000000000cc", true);
    const line = async (text: string): Promise<void> => {
      await session.send(text, false, ORIGIN);
      await session.key("enter", ORIGIN);
    };
    const insert = async () => {
      sender.send(session.mailbox, { to: session.instance, seq: 1, type: "report", body: "보고" });
      return await session.insertMail({ revision: session.mailbox.status().revision, opId: "op" }, ORIGIN);
    };
    const pid = session.info().pid;
    const shellInFront = async (): Promise<boolean> => {
      const seen = foregroundOf(await foregroundProcesses(pid, 10_000), pid);
      return seen.ok && seen.group.members.some((member) => member.pid === pid);
    };
    return { dir, session, line, insert, shellInFront };
  }

  it("P0-1 명령 세션 /bin/sh — 안에서 idle→done 보고 뒤 끝난 sh -c 대신 셸이 전경이면 넣지 않는다(0바이트)", async () => {
    const r = await shellRig(["/bin/sh"]);
    await sleep(300);
    await r.line(idleThenDone);
    await until(() => r.session.info().agentState === "done", "done report");
    await until(r.shellInFront, "shell back in front");
    expect(await r.insert()).toMatchObject({ result: "not-sent" });
    await sleep(300);
    expect((await r.session.read({ scrollback: true })).join("\n")).not.toContain("<<<");
    r.session.kill();
    await rm(r.dir, { recursive: true, force: true });
  }, 30_000);

  it("P0-1 셸 안 sh — 기본 셸 안에서 한 겹 더 띄운 sh 가 전경으로 돌아와도 넣지 않는다", async () => {
    const r = await shellRig(null);
    await sleep(300);
    await r.line("/bin/sh");
    await sleep(300);
    await r.line(idleThenDone);
    await until(() => r.session.info().agentState === "done", "done report");
    await sleep(500);
    expect(await r.insert()).toMatchObject({ result: "not-sent" });
    await sleep(300);
    expect((await r.session.read({ scrollback: true })).join("\n")).not.toContain("<<<");
    r.session.kill();
    await rm(r.dir, { recursive: true, force: true });
  }, 30_000);

  it("P0-2 sh -c 포장 — 보고한 안쪽 프로그램이 끝나고 같은 그룹의 cat 이 남으면 넣지 않는다(cat 0바이트)", async () => {
    const r = await shellRig(null);
    const out = join(r.dir, "W");
    await sleep(300);
    await r.line(`sh -c 'sh -c "printf \\"\\033]7501;state=idle\\007\\""; stty raw -echo; cat > ${out}'`);
    await until(() => r.session.info().agentState === "idle", "idle report");
    await sleep(500);
    expect(await r.insert()).toMatchObject({ result: "not-sent" });
    await sleep(300);
    expect(await readFile(out, "utf8").catch(() => "")).toBe("");
    r.session.kill();
    await rm(r.dir, { recursive: true, force: true });
  }, 30_000);

  it("Windows 처럼 수단이 없는 플랫폼은 확인 불가", async () => {
    expect(await foregroundProcesses(process.pid, 10_000, "win32")).toMatchObject({ ok: false });
  });
});

/**
 * 작업자 첫 입력(term 우편함 07a · 설계 07 «7.2 준비 대기·경합 차단»·«7.3»·«10.2») — 05 공통 넣기 위에 준비 대기와 경합 차단만 더한다.
 * PTY 의 /bin/sh 가 «작업자 도구»다(상태 보고는 printf). 전경은 늘 그 도구(가짜 관찰) — 전경·대화상자 판정은 05b 시험이 본다.
 */
describe("TermSession — 작업자 첫 입력(07a)", () => {
  const LINE = buildWorkerInput({ parentInstance: "515b0d28-c37b-4719-b5ff-58b37ec42b6f", taskId: "55309d5a-e24c-4f99-b012-521f252dccde",
    attemptId: "fc2482af-932b-491e-9952-11ea63906744" }, "빈 경로 오류를 재현한다.\n근거를 남긴다.");
  const PASTE = pasteBytes(LINE, true);
  const IDLE = "printf '\\033]7501;state=idle\\007'";
  const agent = (pid: number): ForegroundProbe => ({ ok: true, rows: [{ pid, ppid: 1, pgid: pid, tpgid: pid, started: "T0", startedBy: 0, exe: "agent" }] });
  const pass: AgentInputHold = { check: () => undefined, written: () => undefined };

  async function workerRig(dir: string, name: string, script: string) {
    const out = join(dir, name);
    const session = await TermSession.start(
      { name, cwd: dir, command: ["/bin/sh", "-c", script.replaceAll("OUT", `'${out}'`)], env: ENV, createdAt: new Date().toISOString() },
      () => undefined, undefined, async (pid) => agent(pid));
    const got = async (): Promise<string> => await readFile(out, "utf8").catch(() => "");
    /** 준비 대기 → 공통 넣기 한 건. 어느 단계든 거절이면 그 코드. */
    const dispatch = async (hold = pass, remaining = 5_000, signal = new AbortController().signal) => {
      try {
        const ready = await session.awaitAgentReady(remaining, signal);
        await session.submitWorkerInput(LINE, ORIGIN, ready.mark, hold);
        return agentInputResult(undefined);
      } catch (error) {
        return agentInputResult(error);
      }
    };
    return { session, got, dispatch };
  }

  it("늦게 뜬 도구 — 첫 상태 보고 전 0바이트 · 보고 뒤 규칙+과제 한 줄을 붙여넣기 한 번과 Enter 한 번", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-worker-late-"));
    const r = await workerRig(dir, "late", `stty raw -echo; sleep 1; ${IDLE}; cat > OUT`);
    const done = r.dispatch();
    await sleep(600);
    expect(await r.got(), "보고 전에는 쓰지 않는다").toBe("");
    expect(await done).toEqual({ result: "submitted" });
    await until(async () => (await r.got()) === `${PASTE}\r`, "paste + enter once");
    await sleep(400);
    expect(await r.got()).toBe(`${PASTE}\r`);
    r.session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  const BLOCKED = "printf '\\033]7501;state=blocked:kind=auth\\007'";

  it("켜질 때 잠깐 막힌 도구(agy 의 로그인 확인) — 막힌 동안 0바이트 · 풀리면 한 번 넣는다", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-worker-boot-"));
    const r = await workerRig(dir, "boot", `stty raw -echo; ${BLOCKED}; sleep 1; ${IDLE}; cat > OUT`);
    const done = r.dispatch();
    await until(() => r.session.info().agentState === "blocked", "blocked report");
    await sleep(500);
    expect(await r.got(), "막힌 동안").toBe("");
    expect(await done).toEqual({ result: "submitted" });
    await until(async () => (await r.got()) === `${PASTE}\r`, "paste + enter once");
    await sleep(400);
    expect(await r.got()).toBe(`${PASTE}\r`);
    r.session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("풀리지 않는 창(신뢰·승인) — 기한까지 기다린 뒤 막혔다는 까닭의 0바이트 not-sent · 기다리는 중 사람이 답하면 그 입력만 · 과제를 받은 뒤의 막힘은 기다리지 않는다", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-worker-asking-"));
    const script = `stty raw -echo; ${BLOCKED}; cat > OUT`;
    const [asking, answered, later] = await Promise.all([workerRig(dir, "asking", script), workerRig(dir, "answered", script),
      workerRig(dir, "later", `stty raw -echo; ${IDLE}; dd bs=1 count=${Buffer.byteLength(PASTE) + 1} of=OUT 2>/dev/null; ${BLOCKED}; cat >> OUT`)]);
    await until(() => [asking, answered].every((r) => r.session.info().agentState === "blocked"), "blocked reports");
    const startedAt = Date.now();
    const results = Promise.all([asking.dispatch(pass, 800), answered.dispatch()]);
    await sleep(300);
    await answered.session.send("1", false, ORIGIN);
    expect(await results).toEqual([{ result: "not-sent", code: "TERM_SUBMIT_BLOCKED" }, { result: "not-sent", code: "TERM_INPUT_CANCELLED" }]);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(790);

    expect(await later.dispatch()).toEqual({ result: "submitted" });
    await until(() => later.session.info().agentState === "blocked", "blocked after its task");
    const ready = later.session.awaitAgentReady(5_000, new AbortController().signal).then(() => "now");
    expect(await Promise.race([ready, sleep(1_000).then(() => "waits")])).toBe("now");
    await sleep(400);
    expect([await asking.got(), await answered.got(), await later.got()]).toEqual(["", "1", `${PASTE}\r`]);
    for (const r of [asking, answered, later]) r.session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("보고 없음·기한 지남·연결 취소·세션 끝은 0바이트 not-sent", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-worker-none-"));
    const silent = await workerRig(dir, "silent", "stty raw -echo; cat > OUT");
    const abort = new AbortController();
    const aborted = await workerRig(dir, "aborted", "stty raw -echo; cat > OUT");
    const ended = await workerRig(dir, "ended", "stty raw -echo; cat > OUT");
    const results = Promise.all([silent.dispatch(pass, 500), aborted.dispatch(pass, 5_000, abort.signal), ended.dispatch()]);
    await sleep(200);
    abort.abort();
    ended.session.kill();
    expect(await results).toEqual([
      { result: "not-sent", code: "TERM_INPUT_CANCELLED" },
      { result: "not-sent", code: "TERM_INPUT_CANCELLED" },
      { result: "not-sent", code: "TERM_SESSION_ENDED" },
    ]);
    for (const r of [silent, aborted]) {
      expect(await r.got()).toBe("");
      r.session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("경합 — 붙은 터미널·기다리는 중 붙음·다른 입력 접수·먼저 줄 선 입력·본문 직전 접수는 위임을 쓰지 않는다(사람 입력은 그대로)", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-worker-race-"));
    const script = `stty raw -echo; sleep 0.5; ${IDLE}; cat > OUT`;
    const [attached, attaching, typed, queued, late] = await Promise.all([workerRig(dir, "attached", script), workerRig(dir, "attaching", script),
      workerRig(dir, "typed", script), workerRig(dir, "queued", script), workerRig(dir, "late", script)]);
    attached.session.attach(new RecordingSink(), 80, 24);
    const results = [attached.dispatch(), attaching.dispatch(), typed.dispatch()];
    await sleep(100);
    attaching.session.attach(new RecordingSink(), 80, 24);
    void typed.session.send("사람", false, ORIGIN);
    // 먼저 줄 선 입력 — 준비가 끝난 뒤 넣기 전에 다른 입력이 줄에 있다.
    await until(() => queued.session.info().agentState === "idle", "idle report");
    const ready = await queued.session.awaitAgentReady(5_000, new AbortController().signal);
    const human = queued.session.send("앞선", false, ORIGIN);
    results.push(queued.session.submitWorkerInput(LINE, ORIGIN, ready.mark, pass).then(
      () => agentInputResult(undefined), (error: unknown) => agentInputResult(error)));
    await human;
    // 본문 직전 접수 — 넣기가 줄을 쥔 뒤(화면·전경 관찰 중) 사람이 친다.
    await until(() => late.session.info().agentState === "idle", "idle report");
    const lateReady = await late.session.awaitAgentReady(5_000, new AbortController().signal);
    results.push(late.session.submitWorkerInput(LINE, ORIGIN, lateReady.mark, pass).then(
      () => agentInputResult(undefined), (error: unknown) => agentInputResult(error)));
    void late.session.send("늦은", false, ORIGIN);
    expect(await Promise.all(results)).toEqual([
      { result: "not-sent", code: "TERM_SUBMIT_ATTACHED" },
      { result: "not-sent", code: "TERM_SUBMIT_ATTACHED" },
      { result: "not-sent", code: "TERM_INPUT_CANCELLED" },
      { result: "not-sent", code: "TERM_INPUT_CANCELLED" },
      { result: "not-sent", code: "TERM_INPUT_CANCELLED" },
    ]);
    await sleep(400);
    expect(await typed.got()).toBe("사람");
    expect(await queued.got()).toBe("앞선");
    expect(await late.got()).toBe("늦은");
    for (const r of [attached, attaching, typed, queued, late]) {
      expect(await r.got()).not.toContain("<<<");
      r.session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("가드 — 본문 직전 거절은 0바이트 · Enter 직전 거절(총괄 종료)은 Enter 0회 partial", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-worker-guard-"));
    const before = await workerRig(dir, "before", `stty raw -echo; ${IDLE}; cat > OUT`);
    const enter = await workerRig(dir, "enter", `stty raw -echo; ${IDLE}; cat > OUT`);
    const gone = (): void => {
      throw new TermError("TERM_MAIN_REQUIRED", "the coordinator ended");
    };
    expect(await before.dispatch({ check: gone, written: () => undefined })).toEqual({ result: "not-sent", code: "TERM_MAIN_REQUIRED" });
    let written = 0;
    expect(await enter.dispatch({ check: () => undefined, written: () => void (written += 1), enter: gone })).toEqual({ result: "partial", code: "TERM_SUBMIT_PARTIAL" });
    expect(written).toBe(1);
    await sleep(400);
    expect(await before.got()).toBe("");
    expect(await enter.got()).toBe(PASTE);
    for (const r of [before, enter]) r.session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  /**
   * 0.21.0 실물 확인(12-18) — 실제 Claude 작업자의 첫 제출이 TERM_AGENT_NOT_FRONT 였다. 위 시험들은 전경을 «도구 하나뿐»으로 꾸며(가짜 관찰)
   * 도구가 보고 뒤에 자기 그룹에 자식을 두는 경우(실측: claude 의 caffeinate)를 보지 못했다. 여기는 실기 OS 관찰 — 도구(sh)가 보고 뒤에 같은 그룹에 자식을 둔다.
   */
  it("실기 전경 — holder 가 직접 실행한 도구(launch)가 보고 뒤에 자기 그룹에 자식을 두어도 넣는다 · 직접 실행이 아니면 지금처럼 거절", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-worker-child-"));
    const start = async (name: string, direct: boolean) => {
      const out = join(dir, name);
      const argv = ["/bin/sh", "-c", `stty raw -echo; ${IDLE}; sleep 5 & cat > '${out}'`];
      const session = await TermSession.start({ name, cwd: dir, command: argv, ...(direct ? { launch: argv, role: "sub" as const } : {}), env: ENV,
        createdAt: new Date().toISOString() }, () => undefined);
      const ready = await session.awaitAgentReady(5_000, new AbortController().signal);
      await sleep(300);
      const result = await session.submitWorkerInput(LINE, ORIGIN, ready.mark, pass).then(() => agentInputResult(undefined), agentInputResult);
      return { session, result, got: async () => await readFile(out, "utf8").catch(() => "") };
    };
    const direct = await start("direct", true);
    const plain = await start("plain", false);
    expect(direct.result).toEqual({ result: "submitted" });
    await until(async () => (await direct.got()) === `${PASTE}\r`, "paste + enter once");
    expect(plain.result).toEqual({ result: "not-sent", code: "TERM_AGENT_NOT_FRONT" });
    expect(await plain.got()).toBe("");
    for (const r of [direct, plain]) r.session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);
});

describe("TermSession — 질문 답(0.21.3 · 단일 질문 창의 직접 입력)", () => {
  const FAKE_ASK = join(process.cwd(), "test", "fixtures", "fakeAsk.mjs");
  const DOWN = "\x1b[B";
  /** 커서가 보이는 화면은 다시 보이게 — 실측 고정본은 보임이 기본값이라 «숨김 뒤 보임»을 싣지 않았다. */
  const shown = (output: string): string => (output.endsWith("\x1b[?25l") ? output : `${output}\x1b[?25h`);
  const A = { o1: askShot("A 80x24 first option"), o2: askShot("A second option"), blank: askShot("A answer box blank"), typed: askShot("A typed «1»") };
  const C = { o1: askShot("C wrapped details first option"), o2: askShot("C second"), blank: askShot("C answer box blank"),
    typed: askShot("C typed «2. 먼저 설명»") };
  const shared = { other: askShot("C wrapped details first option"), permission: askShot("D command permission"),
    done: { output: paint(80, 24, { 0: "⏺ Synthetic answer received." }, [1, 0]) } };
  type Case = { name: string; set?: "A" | "C"; start?: number | "blank"; answer?: string; variant?: string; draftStart?: true; exe?: string;
    parts?: string[]; oldCompute?: true };
  /** 상세 조회를 모르는 옛 계산 모듈 — 인자를 버리고 일반 판정 문자열만 돌려준다. */
  const OLD_COMPUTE = { module: () => ({ ...compute, inspectPrompt: (view: ComputeView) => compute.inspectPrompt!(view) }),
    failed: () => undefined };

  /** 가짜 질문 앱 세션 하나 — 전경은 «claude» 실행 파일(exe 로 바꾼다). out = 앱이 받은 바이트. */
  async function askSession(dir: string, item: Case) {
    const set = item.set === "C" ? C : A;
    const frames: Record<string, string> = Object.fromEntries(Object.entries({ ...shared, ...set }).map(([key, shot]) => [key, shown(shot.output)]));
    if (item.draftStart) frames.o2 = shown(askShot("D draft in the answer box, option focused").output);
    const out = join(dir, `${item.name}.got`);
    const config = join(dir, `${item.name}.json`);
    await writeFile(config, JSON.stringify({ frames, k: 2, start: item.start ?? 1, answer: item.answer ?? "1", variant: item.variant, out }));
    await writeFile(out, "");
    const session = await TermSession.start(
      { name: item.name, cwd: dir, command: [process.execPath, FAKE_ASK, config], env: ENV, createdAt: new Date().toISOString(), cols: 80, rows: 24 },
      () => undefined, item.oldCompute ? OLD_COMPUTE : undefined, async (pid) => ({ ok: true, rows: [
        { pid, ppid: 1, pgid: pid, tpgid: pid, started: "T0", startedBy: 0, exe: item.exe ?? "/opt/tool/bin/claude" }] }),
    );
    return { session, got: async (): Promise<string> => await readFile(out, "utf8").catch(() => "") };
  }

  it("성공 — 첫 보기에서 ↓ 두 번(보기 확인 → 빈 편집 확인) → 붙여넣기 한 번 → Enter 한 번 · 이미 빈 편집이면 이동 0회", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-ask-ok-"));
    const cases: Case[] = [{ name: "first", answer: "1" }, { name: "blank", set: "C", start: "blank", answer: "2. 먼저 설명" }];
    const started = await Promise.all(cases.map(async (item) => ({ item, ...(await askSession(dir, item)) })));
    for (const { session } of started) await until(() => session.info().agentState === "blocked", "question report");
    await sleep(200);
    for (const { item, session, got } of started) {
      await session.submit([item.answer!], ORIGIN);
      const moves = item.start === "blank" ? "" : DOWN + DOWN;
      const want = `${moves}${pasteBytes(item.answer!, true)}\r`;
      await until(async () => (await got()).length >= want.length, `${item.name} — bytes`);
      expect(await got(), item.name).toBe(want);
      session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it("이동 뒤 어긋남 — 무반영·두 칸 이동·다른 질문·권한 창 보고는 ↓ 한 번만 쓰고 partial(글·Enter 0) · 붙인 뒤 권한 창이면 Enter 0회 partial", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-ask-stop-"));
    const cases: (Case & { got: string; moved: boolean })[] = [
      { name: "stuck", variant: "stuck", got: DOWN, moved: true },
      { name: "skip", variant: "skip", got: DOWN, moved: true },
      { name: "swap", variant: "swap", got: DOWN, moved: true },
      { name: "permission", variant: "permission", got: DOWN, moved: true },
      { name: "menu-after-paste", variant: "menu-after-paste", got: `${DOWN}${DOWN}${pasteBytes("1", true)}`, moved: false },
    ];
    const started = await Promise.all(cases.map(async (item) => ({ item, ...(await askSession(dir, item)) })));
    for (const { session } of started) await until(() => session.info().agentState === "blocked", "question report");
    await sleep(200);
    const results = await Promise.allSettled(started.map(({ session }) => session.submit(["1"], ORIGIN)));
    await sleep(400);
    for (const [index, { item, session, got }] of started.entries()) {
      expect(results[index], item.name).toMatchObject({ status: "rejected", reason: { code: "TERM_SUBMIT_PARTIAL",
        message: expect.stringContaining(item.moved ? "the text and Enter were not sent" : "The text was typed but Enter was not sent") } });
      expect(await got(), item.name).toBe(item.got);
      session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it("못 알아보거나 답으로 붙일 수 없으면 일반 보내기(본문+Enter) — 기존 초안 · Claude 가 아닌 전경 · 두 조각 · 여러 줄 · 경로 · 옛 계산 모듈", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-ask-plain-"));
    const cases: Case[] = [
      { name: "draft", draftStart: true, start: 2 },
      { name: "not-claude", exe: "/usr/bin/vim" },
      { name: "two-parts", parts: ["1", "/tmp/00000000-0000-4000-8000-000000000000.png"] },
      { name: "two-lines", parts: ["a\nb"] },
      { name: "path", parts: ["/tmp/a.png"] },
      { name: "old-compute", oldCompute: true },
    ];
    const started = await Promise.all(cases.map(async (item) => ({ item, ...(await askSession(dir, item)) })));
    for (const { session } of started) await until(() => session.info().agentState === "blocked", "question report");
    await sleep(200);
    const results = await Promise.allSettled(started.map(async ({ item, session }) => {
      const bracketed = (await session.modes()).bracketedPaste;
      await session.submit(item.parts ?? ["1"], ORIGIN);
      return bracketed;
    }));
    await sleep(600);
    for (const [index, { item, session, got }] of started.entries()) {
      const result = results[index]!;
      expect(result, item.name).toMatchObject({ status: "fulfilled" });
      const bracketed = (result as PromiseFulfilledResult<boolean>).value;
      expect(await got(), item.name).toBe(`${(item.parts ?? ["1"]).map((part) => pasteBytes(part, bracketed)).join("")}\r`);
      session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 60_000);

  it("보고 없는 대체 화면(질문 창이 보이지만 OSC 보고 없음)·보고 없는 일반 셸 — 둘 다 본문+Enter", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-ask-unreported-"));
    const screen = join(dir, "question.screen");
    await writeFile(screen, askShot("A 80x24 first option").output);
    for (const item of [{ name: "alt-question", script: `cat '${screen}'; cat > OUT` }, { name: "plain-shell", script: "cat > OUT" }]) {
      const out = join(dir, `${item.name}.got`);
      const session = await TermSession.start({ name: item.name, cwd: dir, command: ["/bin/sh", "-c", `stty raw -echo; ${item.script.replace("OUT", `'${out}'`)}`],
        env: ENV, createdAt: new Date().toISOString(), cols: 80, rows: 24 }, () => undefined);
      await sleep(400);
      const bracketed = (await session.modes()).bracketedPaste;
      await session.submit(["BODY"], ORIGIN);
      await sleep(400);
      expect(await readFile(out, "utf8").catch(() => ""), item.name).toBe(`${pasteBytes("BODY", bracketed)}\r`);
      session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 30_000);
});

describe("TermSession — 자동 안내(총괄 자동 수신 «2»)", () => {
  const AGENT = join(process.cwd(), "test", "fixtures", "fakeTermAgent.mjs");
  const NOTICE = "0f088a0f-44e8-4ded-9287-39c063c919be";

  /** 입력칸을 그리는 가짜 도구 하나. mode = 변형(fakeTermAgent 머리말), tool = 세션이 띄웠다고 적힌 도구. got = 받은 바이트. */
  async function boxRig(name: string, mode = "", tool = "claude", args: readonly string[] = [], mail?: SessionSpec["mail"], cards = 0) {
    const home = await mkdtemp(join(await realpath(tmpdir()), `term-notice-${name}-`));
    const setMode = async (value: string): Promise<void> => replaceFile(join(home, `agent-${name}.mode`), value);
    await setMode(mode);
    if (cards > 0) await writeFile(join(home, `agent-${name}.cards`), String(cards));
    const session = await TermSession.start({ name, cwd: home, command: [tool], launch: [process.execPath, AGENT, ...args], env: { ...ENV, HOME: home },
      createdAt: new Date().toISOString(), cols: tool === "agy" ? 100 : 60, rows: 20, ...(mail ? { mail } : {}) }, () => undefined);
    const calls: string[] = [];
    const hold: NoticeHold = { check: () => undefined, typed: () => void calls.push("typed"), pressing: () => void calls.push("pressing") };
    const pointer = mailPointer(2, NOTICE, tool === "agy");
    const screen = async (): Promise<string> => (await session.read({ scrollback: false })).join("\n");
    await until(async () => session.info().agentState === "idle" && /[❯›»]|^> /m.test(await screen()), "box");
    return { session, screen, hold, calls, pointer, setMode, paste: pasteBytes(pointer.line, true),
      got: async (): Promise<string> => await readFile(join(home, `agent-${name}.in`), "utf8").catch(() => ""),
      type: () => session.typeNotice(pointer, ORIGIN, hold), press: () => session.pressNotice(pointer, ORIGIN, hold),
      end: async () => {
        session.kill();
        await rm(home, { recursive: true, force: true });
      } };
  }

  it("빈칸 — 안내 한 줄 붙여넣기 한 번 + Enter 한 번, 입력칸을 떠나면 submitted(접힌 줄도) · 앱이 작업 중이어도 칸이 비면 다음 안내", async () => {
    const r = await boxRig("ok", "working");
    expect(r.session.noticeReady()).toBe(true);
    expect(await r.type()).toEqual({ state: "submitted" });
    expect(await r.got()).toBe(`${r.paste}\r`);
    expect(r.calls).toEqual(["typed", "pressing"]);
    expect(r.session.info().agentState).toBe("working");
    expect(r.session.noticeReady()).toBe(true);
    expect(await r.type()).toEqual({ state: "submitted" });
    expect(await r.got()).toBe(`${r.paste}\r${r.paste}\r`);
    await r.end();
  }, 30_000);

  it("0바이트 — 쓰던 글(P0 내용 유실) · 붙은 터미널 · 다른 도구의 칸 · 실행권 상실", async () => {
    const [draft, attached, other, gone] = await Promise.all([boxRig("draft"), boxRig("attached"), boxRig("other", "", "codex"), boxRig("gone")]);
    await draft.session.send("DRAFT-표지", false, ORIGIN);
    await until(async () => (await draft.screen()).includes("DRAFT-표지"), "draft");
    attached.session.attach(new RecordingSink(), 60, 20);
    for (const r of [draft, attached, other]) expect(r.session.noticeReady()).toBe(false);
    const lost = gone.session.typeNotice(gone.pointer, ORIGIN, { ...gone.hold, check: () => {
      throw new TermError("TERM_MAIN_REQUIRED", "the relation ended");
    } });
    expect(await Promise.all([draft.type(), attached.type(), other.type(), lost])).toEqual([
      { state: "not-sent", code: "TERM_SUBMIT_CHANGED" }, { state: "not-sent", code: "TERM_SUBMIT_ATTACHED" },
      { state: "not-sent", code: "TERM_SUBMIT_CHANGED" }, { state: "not-sent", code: "TERM_MAIN_REQUIRED" }]);
    expect(await draft.got()).toBe("DRAFT-표지");
    expect(await draft.screen()).toContain("DRAFT-표지");
    for (const r of [attached, other, gone]) expect(await r.got()).toBe("");
    for (const r of [draft, attached, other, gone]) {
      expect(r.calls).toEqual([]);
      await r.end();
    }
  }, 30_000);

  it("끼어들기 — 일하는 차례에 Esc 한 번이면 끝나고 다음 안내가 들어간다 · 같은 차례에 두 번은 없다 · 새 차례면 다시 된다 · 프로그램은 살아 있다", async () => {
    const r = await boxRig("stop", "turn");
    expect(r.session.stopRefusal(), "쉬는 중").toMatch(/not in the middle of a turn/);
    await expect(r.session.stopTurn(ORIGIN, () => undefined)).rejects.toMatchObject({ code: "TERM_SUBMIT_CHANGED" });
    expect(await r.got()).toBe("");
    expect(await r.type()).toEqual({ state: "submitted" });
    expect(r.session.stopRefusal()).toBeUndefined();
    const people = r.session.others();
    // Esc 를 무시하는 앱 — 같은 차례에는 다시 누르지 않는다.
    await r.setMode("turn deaf");
    await r.session.stopTurn(ORIGIN, () => undefined);
    await until(async () => (await r.got()).endsWith("\x1b"), "stop key reached the app");
    expect(r.session.stopRefusal()).toMatch(/already stopped once/);
    await expect(r.session.stopTurn(ORIGIN, () => undefined)).rejects.toMatchObject({ code: "TERM_SUBMIT_CHANGED" });
    await r.setMode("");
    await until(() => r.session.turnEnded(), "stopped");
    await r.setMode("turn");
    expect(await r.got(), "Esc 한 번").toBe(`${r.paste}\r\x1b`);
    expect(r.session.others(), "멈춤 키는 사람 입력이 아니다").toBe(people);
    expect(await r.type()).toEqual({ state: "submitted" });
    expect(await r.got()).toBe(`${r.paste}\r\x1b${r.paste}\r`);
    await r.session.stopTurn(ORIGIN, () => undefined);
    await until(() => r.session.turnEnded(), "stopped again");
    await r.end();
  }, 30_000);

  it("끼어들기 0바이트 — 묻는 창(blocked)·쓰던 글·차례 안에 다른 입력·붙은 터미널·상태 모름·다른 도구의 칸·실행권 상실·막 뜬 창", async () => {
    const names = ["blocked", "draft", "queued", "attached", "lost", "gone", "late"] as const;
    const rigs = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await boxRig(name, "turn")]))) as Record<(typeof names)[number], Awaited<ReturnType<typeof boxRig>>>;
    await Promise.all(Object.values(rigs).map((r) => r.type()));
    const say = (r: Awaited<ReturnType<typeof boxRig>>, bytes: string): void => (r.session as unknown as { handleOutput(data: string): void }).handleOutput(bytes);
    say(rigs.blocked, "\x1b]7501;state=blocked:kind=permission\x07");
    await rigs.draft.session.send("쓰던 글", false, ORIGIN);
    await until(async () => (await rigs.draft.screen()).includes("쓰던 글"), "draft");
    await rigs.queued.session.send("x", false, ORIGIN);
    await rigs.queued.session.send("\x7f", false, ORIGIN);
    await until(async () => (await rigs.queued.got()).endsWith("\x7f") && rigs.queued.session.noticeReady(), "blank again");
    rigs.attached.session.attach(new RecordingSink(), 60, 20);
    say(rigs.lost, "\x1bc");
    const before = Object.fromEntries(await Promise.all(names.map(async (name) => [name, await rigs[name].got()])));
    for (const name of ["blocked", "draft", "queued", "attached", "lost"] as const) expect(rigs[name].session.stopRefusal(), name).toBeTypeOf("string");
    // 줄에 선 뒤 쓰기 직전에 권한 창이 떴다 — Esc 는 «거절»이 되므로 누르지 않는다.
    expect(rigs.late.session.stopRefusal()).toBeUndefined();
    const late = rigs.late.session.stopTurn(ORIGIN, () => undefined);
    say(rigs.late, "\x1b]7501;state=blocked:kind=permission\x07");
    const results = await Promise.allSettled([...(["blocked", "draft", "queued", "attached", "lost"] as const).map((name) => rigs[name].session.stopTurn(ORIGIN, () => undefined)), late,
      rigs.gone.session.stopTurn(ORIGIN, () => {
        throw new TermError("TERM_MAIL_GONE", "read already");
      })]);
    expect(results.map((result) => result.status)).toEqual(Array(7).fill("rejected"));
    for (const name of names) {
      expect(await rigs[name].got(), name).toBe(before[name]);
      await rigs[name].end();
    }
  }, 30_000);

  it("끼어들기 — 앱이 방금 낸 입력을 칸에 도로 내놓으면 그 뒤에 안내를 붙여 한 번에 낸다(접힌 긴 글도) · 그 사이 사람이 손댔으면 누르지 않는다", async () => {
    const [app, person] = await Promise.all([boxRig("app", "turn returns"), boxRig("person", "turn returns")]);
    const TASK = `TASK ${"long text ".repeat(20)}end`;
    for (const r of [app, person]) {
      const { mark } = await r.session.awaitAgentReady(5000, new AbortController().signal);
      await r.session.submitWorkerInput(TASK, ORIGIN, mark, { check: () => undefined, written: () => undefined });
      await until(() => r.session.info().agentState === "working", "working");
      const others = r.session.others();
      expect(r.session.inputReturned(others), "아직 도는 차례").toBe(false);
      await r.session.stopTurn(ORIGIN, () => undefined);
      await until(() => r.session.inputReturned(others), "input returned");
      if (r === person) await r.session.send("사람", false, ORIGIN);
      const outcome = await r.session.typeNotice(r.pointer, ORIGIN, r.hold, others);
      expect(outcome).toMatchObject(r === person ? { state: "not-sent", code: "TERM_SUBMIT_CHANGED" } : { state: "submitted" });
    }
    const task = pasteBytes(TASK, true);
    expect(await app.got()).toBe(`${task}\r\x1b${pasteBytes(` ${app.pointer.line}`, true)}\r`);
    await until(async () => (await person.got()).endsWith("사람"), "person typed");
    expect(await person.got()).toBe(`${task}\r\x1b사람`);
    for (const r of [app, person]) await r.end();
  }, 30_000);

  it("저절로 닫기의 조용함(quietMark) — 쉬고 빈칸이고 아무도 안 볼 때만 · 쓰던 글·붙은 터미널·보는 화면·다른 도구의 칸·일하는 중이면 아니다", async () => {
    const [quiet, draft, attached, seen, other, busy] = await Promise.all([boxRig("quiet"), boxRig("draft"), boxRig("attached"), boxRig("seen"), boxRig("other", "", "codex"),
      boxRig("busy", "turn")]);
    await draft.session.send("쓰던 글", false, ORIGIN);
    await until(async () => (await draft.screen()).includes("쓰던 글"), "draft");
    const sink = new RecordingSink();
    attached.session.attach(sink, 60, 20);
    seen.session.watch(sink);
    await busy.type();
    expect(busy.session.info().agentState).toBe("working");
    expect(quiet.session.quietMark()).toBeDefined();
    for (const r of [draft, attached, seen, other, busy]) expect(r.session.quietMark(), r.session.name).toBeUndefined();
    seen.session.forget(sink);
    expect(seen.session.quietMark()).toBeDefined();
    for (const r of [quiet, draft, attached, seen, other, busy]) await r.end();
  }, 30_000);

  it("저절로 닫기 — 한 번 조용해 보여도 반영 대기 안에 다시 일하면 닫지 않는다 · 계속 조용하면 한 번 닫는다", async () => {
    const [again, rest] = await Promise.all([boxRig("again", "turn"), boxRig("rest")]);
    const shut: string[] = [];
    const closer = new AutoClose({ finished: (session) => (shut.includes(session.name) ? [] : [session]), close: (session) => void shut.push(session.name), failed: (_session, message) => void shut.push(message) });
    for (const r of [again, rest]) closer.look(r.session);
    await again.type();
    expect(again.session.info().agentState).toBe("working");
    for (const r of [again, rest]) closer.look(r.session);
    await until(() => shut.length > 0, "closed");
    await new Promise((done) => setTimeout(done, 700));
    expect(shut).toEqual(["rest"]);
    for (const r of [again, rest]) await r.end();
  }, 30_000);

  it("저절로 닫기 — 명령이 돌면 물러나 다음 변화를 기다린다 · 보는 사이 온 변화(명령이 막 끝남)는 놓치지 않고 한 번 더 본다", async () => {
    const answers: ((done: boolean) => void)[] = [];
    const worker = { quietMark: () => "1", commandsDone: () => new Promise<boolean>((done) => void answers.push(done)) } as unknown as TermSession;
    let shut = 0;
    const closer = new AutoClose({ finished: () => (shut > 0 ? [] : [worker]), close: () => void (shut += 1), failed: () => undefined });
    closer.look(worker);
    await until(() => answers.length === 1, "first look");
    answers[0]!(false);
    await new Promise((done) => setTimeout(done, 700));
    expect(answers, "변화가 없으면 되풀이해 묻지 않는다").toHaveLength(1);
    closer.look(worker);
    await until(() => answers.length === 2, "second look");
    closer.look(worker);
    answers[1]!(false);
    await until(() => answers.length === 3, "looked again");
    answers[2]!(true);
    await until(() => shut === 1, "closed");
  }, 30_000);

  it("저절로 닫기 — 사람이 넣은 입력(handled)에 과제와 자동 안내는 들지 않는다 · 공용 서버에 붙는 실행(우편 도구 없는 Codex · agy)은 뒤에서 도는 명령을 알 수 없다", async () => {
    const [r, bare, agy] = await Promise.all([boxRig("counted"), boxRig("bare", "", "codex"), boxRig("shared", "", "agy")]);
    const ready = await r.session.awaitAgentReady(5_000, new AbortController().signal);
    await r.session.submitWorkerInput("과제", ORIGIN, ready.mark, { check: () => undefined, written: () => undefined });
    await until(() => r.session.noticeReady(), "blank again");
    expect(await r.type()).toEqual({ state: "submitted" });
    expect(r.session.handled()).toBe(0);
    await r.session.send("사람", false, ORIGIN);
    await r.session.key("ctrl-u", ORIGIN);
    expect(r.session.handled()).toBe(2);
    expect(await r.session.commandsDone()).toBe(true);
    expect([await bare.session.commandsDone(), await agy.session.commandsDone()]).toEqual([false, false]);
    // `--no-server` 로 띄운 agy 는 자손을 볼 수 있다.
    const alone = await boxRig("alone", "", "agy", ["--no-server"], { cli: true });
    expect(await alone.session.commandsDone()).toBe(true);
    expect(alone.session.quietMark()).toBeDefined();
    for (const each of [r, bare, agy, alone]) await each.end();
  }, 30_000);

  it("agy 의 소식 카드 — Esc 하나에 하나씩 치우고(앱이 다시 그린 뒤에만 다음) 다섯 번까지 · 치운 뒤 안내가 들어간다 · 사람 입력이 아니다 · 카드가 떠 있어도 닫을 만큼 조용하다", async () => {
    const agy = (name: string, mode: string, cards: number) => boxRig(name, mode, "agy", ["--no-server"], { cli: true }, cards);
    const [two, sticky, silent, none] = await Promise.all([agy("two", "", 2), agy("sticky", "sticky", 1), agy("silent", "quiet", 1), agy("none", "", 0)]);
    expect([two.session.noticeReady(), two.session.cardWaiting()]).toEqual([false, true]);
    expect(two.session.quietMark()).toBeDefined();
    for (let count = 1; count <= 2; count += 1) {
      await until(() => two.session.cardWaiting(), `card ${count}`);
      await two.session.dismissCard(ORIGIN, () => undefined);
    }
    await until(() => two.session.noticeReady(), "blank");
    expect(await two.type()).toEqual({ state: "submitted" });
    expect(await two.got()).toBe(`\x1b\x1b${two.paste}\r`);
    expect(two.session.handled()).toBe(0);

    for (let count = 1; count <= 5; count += 1) {
      await until(() => sticky.session.cardWaiting(), `sticky ${count}`);
      await sticky.session.dismissCard(ORIGIN, () => undefined);
    }
    await silent.session.dismissCard(ORIGIN, () => undefined);
    await sleep(600);
    // 다섯 번을 다 썼다 · 앞 Esc 뒤에 다시 그리지 않았다 · 카드가 없다.
    for (const r of [sticky, silent, none]) {
      expect(r.session.cardWaiting()).toBe(false);
      await expect(r.session.dismissCard(ORIGIN, () => undefined)).rejects.toMatchObject({ code: "TERM_SUBMIT_CHANGED" });
    }
    expect([await sticky.got(), await silent.got(), await none.got()]).toEqual(["\x1b".repeat(5), "\x1b", ""]);
    for (const r of [two, sticky, silent, none]) await r.end();
  }, 30_000);

  it("소식 카드가 보여도 Esc 를 누르지 않는다(0바이트) — 앱이 일하는 중·묻는 중·오류·상태 모름 · 쓰던 글 · 붙은 터미널 · 실행권 상실 · 누르기 직전에 차례가 시작됨", async () => {
    const home = await mkdtemp(join(await realpath(tmpdir()), "term-card-"));
    const rule = "─".repeat(80);
    await writeFile(join(home, "card"), `\x1b[?2004h\x1b[H\x1b[2J ┃ News\r\n ┃ esc to dismiss\r\n${rule}\r\n> \r\n${rule}\r\n? for shortcuts\x1b[4;3H`);
    /** 화면은 늘 같은 카드이고 앱이 알리는 상태만 다르다 · after = 첫 바이트를 받은 뒤 하는 일. */
    const show = async (name: string, state: string, after = "") => {
      const out = join(home, name);
      const script = `stty raw -echo; cat '${home}/card'; ${state === "" ? "" : `printf '\\033]7501;state=${state}\\007';`} ${after ? `dd bs=1 count=1 of='${out}' 2>/dev/null; ${after};` : ""} cat >> '${out}'`;
      const session = await TermSession.start({ name, cwd: home, command: ["agy"], launch: ["/bin/sh", "-c", script], role: "sub", mail: { cli: true }, env: ENV,
        createdAt: new Date().toISOString(), cols: 80, rows: 24 }, () => undefined);
      await until(async () => (await session.read({ scrollback: false })).includes("? for shortcuts") && session.info().agentState === (state || "unknown"), name);
      return { session, got: async () => await readFile(out, "utf8").catch(() => "") };
    };
    const press = (session: TermSession, check = (): void => undefined): Promise<unknown> => session.dismissCard(ORIGIN, check).then(() => "pressed", (error: TermError) => error.code);
    const [idle, working, blocked, failed, silent, draft, attached, lost, started] = await Promise.all([show("idle", "idle"), show("working", "working"), show("blocked", "blocked"),
      show("error", "error"), show("silent", ""), show("draft", "idle"), show("attached", "idle"), show("lost", "idle"), show("started", "idle", "printf '\\033]7501;state=working\\007'")]);
    expect(idle.session.cardWaiting(), "견줄 화면").toBe(true);
    expect(await press(idle.session)).toBe("pressed");
    await until(async () => (await idle.got()) === "\x1b", "one Esc");

    for (const r of [working, blocked, failed, silent]) {
      expect(r.session.cardWaiting()).toBe(false);
      expect(await press(r.session)).toBe("TERM_SUBMIT_CHANGED");
    }
    await draft.session.send("글", false, ORIGIN);
    attached.session.attach(new RecordingSink(), 80, 24);
    for (const r of [draft, attached]) expect(await press(r.session)).toBe("TERM_SUBMIT_CHANGED");
    expect(await press(lost.session, () => {
      throw new TermError("TERM_MAIL_GONE", "read");
    })).toBe("TERM_MAIL_GONE");
    // 키 하나가 차례를 시작시킨다 — 줄을 설 때는 카드였지만 누르기 직전에는 아니다.
    const typed = started.session.key("ctrl-u", ORIGIN);
    const late = press(started.session);
    await typed;
    expect(await late).toBe("TERM_SUBMIT_CHANGED");
    await sleep(300);
    expect(await Promise.all([working, blocked, failed, silent, draft, attached, lost, started].map((r) => r.got()))).toEqual(["", "", "", "", "글", "", "", "\x15"]);
    for (const r of [idle, working, blocked, failed, silent, draft, attached, lost, started]) r.session.kill();
    await rm(home, { recursive: true, force: true });
  }, 30_000);

  it("agy — 빈칸에 붙이고 Enter 한 번(접혀도) · 작업 중(`esc to cancel`)인 칸도 빈칸으로 읽되 차례는 끝나지 않았다", async () => {
    const [r, busy] = await Promise.all([boxRig("calm", "", "agy", ["--no-server"]), boxRig("busy", "turn", "agy", ["--no-server"])]);
    expect(r.session.noticeReady()).toBe(true);
    expect(await r.type()).toEqual({ state: "submitted" });
    expect(await r.got()).toBe(`${r.paste}\r`);
    expect(await busy.type()).toEqual({ state: "submitted" });
    await until(async () => busy.session.info().agentState === "working" && (await busy.screen()).includes("esc to cancel"), "agy busy");
    expect([busy.session.noticeReady(), busy.session.turnEnded()]).toEqual([true, false]);
    await busy.setMode("");
    await until(() => busy.session.turnEnded(), "agy idle again");
    expect(busy.session.noticeReady()).toBe(true);
    for (const each of [r, busy]) await each.end();
  }, 30_000);

  it("Enter 보류 — 붙인 뒤 사람 입력·차단이면 held(Enter 0), 사람 글은 그대로 통과 · 안내만 다시 온전하면 Enter 만 한 번", async () => {
    const [typed, ask] = await Promise.all([boxRig("typed"), boxRig("ask", "ask")]);
    const first = typed.type();
    await until(async () => (await typed.got()).includes(NOTICE), "pasted");
    await typed.session.send("사람", false, ORIGIN);
    expect(await first).toMatchObject({ state: "held" });
    await until(async () => (await typed.got()).length > typed.paste.length, "human input reached the app");
    expect(await typed.got()).toBe(`${typed.paste}사람`);
    expect(await typed.press(), "안내에 글이 섞였다").toMatchObject({ state: "held" });
    expect(typed.calls).toEqual(["typed"]);
    // 사람이 지워 안내만 남아 보여도 누르지 않는다(가 P0-1 — 그 사이 화면 반영이 늦으면 사람 글이 함께 제출된다).
    await typed.session.send("\x7f\x7f", false, ORIGIN);
    await until(async () => !(await typed.screen()).includes("사람"), "erased");
    expect(typed.session.pointerSight(typed.pointer)).toBe("alone");
    expect(await typed.press(), "사람이 손댄 안내").toMatchObject({ state: "held", code: "TERM_SUBMIT_CHANGED" });
    expect(await typed.got()).toBe(`${typed.paste}사람\x7f\x7f`);

    expect(await ask.type()).toMatchObject({ state: "held" });
    expect(await ask.press(), "차단 중").toMatchObject({ state: "held" });
    await ask.setMode("");
    await until(() => ask.session.info().agentState === "idle", "idle again");
    expect(await ask.press()).toEqual({ state: "submitted" });
    expect(await ask.got()).toBe(`${ask.paste}\r`);
    expect(ask.calls).toEqual(["typed", "pressing"]);
    for (const r of [typed, ask]) await r.end();
  }, 30_000);

  it("사람 글이 Enter 와 가장 가까이 닿아도 그 글 뒤에는 Enter 가 없다(P0) — 마지막 검사 직전이면 누르지 않고, 누르는 순간이면 안내만 나가고 글은 칸에 남는다 · 바로 누를 때도 보류했다 누를 때도", async () => {
    const round = async (path: "direct" | "held", at: "before" | "during"): Promise<void> => {
      const r = await boxRig(`${path}-${at}`, path === "held" ? "ask" : "");
      let human: Promise<void> | undefined;
      const type = (): void => void (human ??= r.session.send("사람", false, ORIGIN));
      /** Enter 앞의 마지막 기다림(전경 읽기)이 끝난 순간 — 이 뒤로 검사와 쓰기는 한 동기 구간이다. */
      const beforeCheck = (): void => {
        const seat = r.session as unknown as { foreground(pid: number): Promise<unknown> };
        const read = seat.foreground;
        seat.foreground = async (pid) => {
          const seen = await read(pid);
          type();
          return seen;
        };
      };
      const arm = (): void => {
        if (at === "before") beforeCheck();
        else r.hold.pressing = type;
      };
      if (path === "held") {
        expect(await r.type()).toMatchObject({ state: "held" });
        await r.setMode("");
        await until(() => r.session.info().agentState === "idle", "prompt closed");
        arm();
        await r.press();
      } else {
        r.hold.typed = arm;
        await r.type();
      }
      await human;
      const label = `${path} ${at}`;
      const expected = `${r.paste}${at === "before" ? "" : "\r"}사람`;
      await until(async () => (await r.got()).length >= expected.length, `${label} human input reached the app`);
      expect(await r.got(), label).toBe(expected);
      await until(async () => (await r.screen()).includes("사람"), `${label} still in the box`);
      await r.end();
    };
    await Promise.all([round("direct", "before"), round("direct", "during"), round("held", "before"), round("held", "during")]);
  }, 30_000);

  it("화면 반영이 늦은 앱(가 P0-1) — 보류 중 친 글이 아직 안 보여도 Enter 0 · 붙이기 직전 친 글이 안 보이면 붙이지 않고, 다시 그린 빈칸에서 한 번", async () => {
    const [held, late] = await Promise.all([boxRig("held", "ask"), boxRig("late", "lag")]);
    expect(await held.type()).toMatchObject({ state: "held" });
    await held.setMode("lag");
    await held.session.send("DRAFT", false, ORIGIN);
    await until(() => held.session.info().agentState === "idle", "unblocked");
    expect(held.session.pointerSight(held.pointer), "아직 그리지 않았다").toBe("alone");
    expect(await held.press()).toMatchObject({ state: "held", code: "TERM_SUBMIT_CHANGED" });
    expect(await held.got()).toBe(`${held.paste}DRAFT`);

    await late.session.send("DRAFT", false, ORIGIN);
    expect(late.session.noticeReady(), "친 글이 아직 그려지지 않았다").toBe(false);
    expect(await late.type()).toEqual({ state: "not-sent", code: "TERM_SUBMIT_CHANGED" });
    await until(async () => (await late.screen()).includes("DRAFT"), "drawn late");
    expect(late.session.noticeReady()).toBe(false);
    await late.setMode("");
    await late.session.send("\x15", false, ORIGIN);
    await until(() => late.session.noticeReady(), "blank again");
    expect(await late.type()).toEqual({ state: "submitted" });
    expect(await late.got()).toBe(`DRAFT\x15${late.paste}\r`);
    for (const r of [held, late]) await r.end();
  }, 30_000);

  it("살아 있는 작업자의 후속 과제(가 P0-3) — 칸에 쓰던 글이 있거나 반영 전이면 0바이트 not-sent · 첫 과제는 그대로 · 비면 넣는다", async () => {
    const r = await boxRig("follow");
    const give = async (line: string) => {
      try {
        const ready = await r.session.awaitAgentReady(5_000, new AbortController().signal);
        await r.session.submitWorkerInput(line, ORIGIN, ready.mark, { check: () => undefined, written: () => undefined });
        return agentInputResult(undefined);
      } catch (error) {
        return agentInputResult(error);
      }
    };
    expect(await give("과제-1")).toEqual({ result: "submitted" });
    await until(() => r.session.noticeReady(), "submitted and blank");
    await r.session.send("DRAFT", false, ORIGIN);
    await until(async () => (await r.screen()).includes("DRAFT"), "draft");
    expect(await give("과제-2")).toEqual({ result: "not-sent", code: "TERM_SUBMIT_CHANGED" });
    expect(await r.got()).toBe(`${pasteBytes("과제-1", true)}\rDRAFT`);
    await r.session.send("\x15", false, ORIGIN);
    await until(() => r.session.noticeReady(), "blank again");
    expect(await give("과제-3")).toEqual({ result: "submitted" });
    await until(async () => (await r.got()) === `${pasteBytes("과제-1", true)}\rDRAFT\x15${pasteBytes("과제-3", true)}\r`, "draft kept apart from the task");
    await r.end();
  }, 30_000);

  it("출력을 내지 않는 키(재검토 P1) — 빈칸에서 글 없는 키만 눌렀으면 반영 대기 뒤 안내를 넣는다 · 친 글이 아직 안 보이면 그 뒤 글 없는 키가 와도 넣지 않는다", async () => {
    const [quiet, late] = await Promise.all([boxRig("quiet", "quiet"), boxRig("late2")]);
    await quiet.session.key("ctrl-u", ORIGIN);
    await until(async () => (await quiet.got()) === "\x15", "key reached the app");
    expect(quiet.session.noticeReady()).toBe(true);
    expect(await quiet.type()).toEqual({ state: "submitted" });
    expect(await quiet.got()).toBe(`\x15${quiet.paste}\r`);

    await late.setMode("lag");
    await late.session.send("DRAFT", false, ORIGIN);
    await late.session.key("backspace", ORIGIN);
    expect(late.session.noticeReady()).toBe(false);
    expect(await late.type()).toEqual({ state: "not-sent", code: "TERM_SUBMIT_CHANGED" });
    for (const r of [quiet, late]) await r.end();
  }, 30_000);

  it("초안에 붙여 넣은 터미널 화면(재검토 P0 3) — 초안 속 선과 프롬프트를 입력칸으로 보지 않는다: 안내·후속 과제 0바이트", async () => {
    for (const [tool, mark, ...args] of [["claude", "❯"], ["codex", "›", "mcp_servers.x"], ["codex", "»", "mcp_servers.x", "model_reasoning_effort=ultra"]] as const) {
      const r = await boxRig(`pasted-${tool}${args.length}`, "", tool, args);
      const give = async (line: string) => {
        try {
          const ready = await r.session.awaitAgentReady(5_000, new AbortController().signal);
          await r.session.submitWorkerInput(line, ORIGIN, ready.mark, { check: () => undefined, written: () => undefined });
          return agentInputResult(undefined);
        } catch (error) {
          return agentInputResult(error);
        }
      };
      expect(await give("과제-1")).toEqual({ result: "submitted" });
      await until(() => r.session.noticeReady(), "blank");
      await r.session.send(`DRAFT\n────────\n${mark} `, true, ORIGIN);
      await until(async () => (await r.screen()).includes("DRAFT"), "draft drawn");
      const before = await r.got();
      expect(r.session.noticeReady(), tool).toBe(false);
      expect(await r.type()).toEqual({ state: "not-sent", code: "TERM_SUBMIT_CHANGED" });
      expect(await give("과제-2")).toEqual({ result: "not-sent", code: "TERM_SUBMIT_CHANGED" });
      expect(await r.got()).toBe(before);
      await r.end();
    }
  }, 30_000);

  it.each([["high", []], ["ultra(화살표 «»»)", ["model_reasoning_effort=ultra"]]] as const)("경고 0개 Codex 전체 화면 · %s — 붙인 안내만 있으면 Enter 한 번 · 목록이 떠 있으면 Enter 0 · 보류된 안내를 Ctrl+U 로 지우면 release", async (_, effort) => {
    const codex = ["mcp_servers.x", ...effort];
    const [ok, list, erased] = await Promise.all([boxRig("bare", "full", "codex", codex), boxRig("bare-list", "full list", "codex", codex),
      boxRig("bare-erased", "full ask", "codex", codex)]);
    expect(await ok.type()).toEqual({ state: "submitted" });
    expect(await ok.got()).toBe(`${ok.paste}\r`);
    expect(await list.type()).toMatchObject({ state: "held" });
    expect(list.session.pointerSight(list.pointer)).toBe("unreadable");
    expect(await list.got()).toBe(list.paste);
    expect(await erased.type()).toMatchObject({ state: "held" });
    const step = () => heldStep(erased.session.pointerSight(erased.pointer), erased.pointer, erased.session.enterCount(), erased.session.noticeTouched(erased.pointer));
    expect(step()).toBe("press");
    await erased.session.send("\x15", false, ORIGIN);
    await until(async () => !(await erased.screen()).includes("[Mail]"), "gone");
    expect(step()).toBe("release");
    expect(await erased.got()).toBe(`${erased.paste}\x15`);
    for (const r of [ok, list, erased]) await r.end();
  }, 30_000);

  it("보류 중 사라짐 — 지웠으면 release(아무도 Enter 를 쓰지 않음), 사람이 Enter 로 보냈으면 unknown · Enter 뒤에도 남으면 leftover(다시 누르지 않음)", async () => {
    const [erased, sent, stuck] = await Promise.all([boxRig("erased", "ask"), boxRig("sent", "ask"), boxRig("stuck", "stuck")]);
    const step = async (r: typeof erased) => heldStep(r.session.pointerSight(r.pointer), r.pointer, r.session.enterCount(), r.session.noticeTouched(r.pointer));
    for (const r of [erased, sent]) {
      expect(await r.type()).toMatchObject({ state: "held" });
      expect(await step(r)).toBe("press");
    }
    await erased.session.send("\x15", false, ORIGIN);
    await sent.session.key("enter", ORIGIN);
    for (const r of [erased, sent]) await until(async () => !(await r.screen()).includes("[Mail]"), "gone");
    expect(await step(erased)).toBe("release");
    expect(await step(sent)).toBe("unknown");
    expect(await stuck.type()).toEqual({ state: "leftover" });
    expect(await stuck.got()).toBe(`${stuck.paste}\r`);
    for (const r of [erased, sent, stuck]) await r.end();
  }, 30_000);
});

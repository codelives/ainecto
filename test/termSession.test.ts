import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import headless from "@xterm/headless";
import type { TermEvent } from "../src/core/term/protocol";
import { Mailbox } from "../src/core/term/mailbox";
import { TermSession, type SessionSink } from "../src/core/term/session";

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

  it("입력 실행자(term 우편함 02) — 시스템 항목은 붙은 화면이 있으면 보류하고, 뗀 뒤 루트 idle·빈 입력칸에서 한 번만 쓴다", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-system-"));
    const out = join(dir, "got");
    const rule = "─".repeat(20);
    const script = [
      "stty raw -echo", `printf '\\033[2J\\033[H%s\\r\\n❯ \\r\\n%s\\033[2;3H\\033]7501;state=idle\\007' '${rule}' '${rule}'`,
      `head -c 4 > '${out}'`, "sleep 30",
    ].join("; ");
    const session = await TermSession.start(
      { name: "system", cwd: dir, command: ["/bin/sh", "-c", script], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    await until(() => session.info().agentState === "idle", "idle report");
    const sink = new RecordingSink();
    session.attach(sink, 80, 24);
    session.offerSystemInput("MAIL");
    await new Promise((done) => setTimeout(done, 1_000));
    expect(await readFile(out, "utf8").catch(() => "")).toBe("");

    session.detach(sink);
    await until(async () => (await readFile(out, "utf8").catch(() => "")).length === 4, "system input");
    expect(await readFile(out, "utf8")).toBe("MAIL");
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

  it("사용자 제출(term 우편함 03) — 어느 id 든 blocked 면 지연 Enter 가 붙는 제출은 본문 전에 거절(0바이트) · 빈 제출(Enter 한 번)은 그대로", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-submit-blocked-"));
    const out = join(dir, "got");
    const script = ["stty raw -echo", "printf '\\033]7501;state=blocked:kind=question\\007'", `head -c 1 > '${out}'`, "sleep 30"].join("; ");
    const session = await TermSession.start(
      { name: "blocked", cwd: dir, command: ["/bin/sh", "-c", script], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    await until(() => session.info().agentState === "blocked", "blocked report");
    await expect(session.submit(["yes"], ORIGIN)).rejects.toMatchObject({ code: "TERM_SUBMIT_BLOCKED" });
    await session.submit([], ORIGIN);
    await until(async () => (await readFile(out, "utf8").catch(() => "")).length === 1, "one byte");
    expect(await readFile(out, "utf8")).toBe("\r");
    session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("화면 확인(term 우편함 03 P0-1) — 본문 뒤 차단으로 partial 이면 다른 탭이 기다리던 Enter 는 미실행 거절(남은 글 제출 0) · 확인 전 새 입력 거절 · 웹 확인(번호가 맞을 때만)이 PTY 0바이트로 풀고 새 번호의 입력은 쓴다", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-submit-check-"));
    const out = join(dir, "got");
    const script = ["stty raw -echo", BLANK_PROMPT_IDLE, `head -c 4 > '${out}'`,
      "printf '\\033]7501;state=blocked:kind=question\\007'", `cat >> '${out}'`].join("; ");
    const session = await TermSession.start(
      { name: "check", cwd: dir, command: ["/bin/sh", "-c", script], env: ENV, createdAt: new Date().toISOString() },
      () => undefined,
    );
    await until(() => session.info().agentState === "idle", "idle report");
    const tabA = { source: {}, valid: always };
    const tabB = { source: {}, valid: always };
    const a = session.submit(["abcd"], tabA);
    await sleep(50);
    const b = session.key("enter", tabB);
    await expect(a).rejects.toMatchObject({ code: "TERM_SUBMIT_PARTIAL" });
    await expect(b).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    expect(session.screenCheck().needed).toBe(true);
    await expect(session.send("x", false, tabB)).rejects.toMatchObject({ code: "TERM_SCREEN_CHECK" });
    await sleep(300);
    expect(await readFile(out, "utf8"), "본문만 — 다른 탭의 Enter 가 제출하지 않았다").toBe("abcd");
    // 재확인 P0-1 — 웹의 «확인 후 직접 입력»: 번호가 맞아야 풀린다 · PTY 0바이트 · 번호가 오른다.
    const locked = session.screenCheck();
    expect(() => session.confirmCheck(locked.no - 1)).toThrow(expect.objectContaining({ code: "TERM_SCREEN_CHECK" }));
    session.confirmCheck(locked.no);
    expect(session.screenCheck()).toEqual({ no: locked.no + 1, needed: false });
    await sleep(300);
    expect(await readFile(out, "utf8"), "풀기는 쓰지 않는다").toBe("abcd");
    await session.send("z", false, { ...tabB, checkNo: locked.no + 1 });
    await until(async () => (await readFile(out, "utf8")) === "abcdz", "input after the check");
    session.kill();
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("본문 뒤 상태 변화(term 우편함 03 P0-2) — 일시 차단(blocked→idle)·오류·셸 복귀·화면 리셋이면 Enter 를 쓰지 않고 partial · 처음부터 오류이거나 상태를 잃은 지원 앱은 본문 전에 거절", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-submit-change-"));
    const idle = "printf '\\033]7501;state=idle\\007'";
    const changes: Record<string, string> = {
      blink: "printf '\\033]7501;state=blocked:id=q\\007\\033]7501;state=clear:id=q\\007'",
      error: "printf '\\033]7501;state=error\\007'",
      shell: "printf '\\033]133;A\\007'",
      reset: "printf '\\033c'",
    };
    const started = await Promise.all(Object.entries(changes).map(async ([name, change]) => {
      const out = join(dir, name);
      const script = ["stty raw -echo", BLANK_PROMPT_IDLE, `head -c 4 > '${out}'`, change, `cat >> '${out}'`].join("; ");
      const session = await TermSession.start(
        { name, cwd: dir, command: ["/bin/sh", "-c", script], env: ENV, createdAt: new Date().toISOString() }, () => undefined);
      return { name, out, session };
    }));
    for (const { session } of started) await until(() => session.info().agentState === "idle", "idle report");
    const results = await Promise.allSettled(started.map(({ session }) => session.submit(["BODY"], ORIGIN)));
    await sleep(300);
    for (const [index, { name, out, session }] of started.entries()) {
      expect(results[index], name).toMatchObject({ status: "rejected", reason: { code: "TERM_SUBMIT_PARTIAL" } });
      expect(await readFile(out, "utf8"), name).toBe("BODY");
      session.kill();
    }

    const before = async (name: string, script: string, code: string) => {
      const out = join(dir, `${name}-before`);
      const session = await TermSession.start(
        { name, cwd: dir, command: ["/bin/sh", "-c", `stty raw -echo; ${script}; cat > '${out}'`], env: ENV, createdAt: new Date().toISOString() }, () => undefined);
      await sleep(400);
      await expect(session.submit(["x"], ORIGIN), name).rejects.toMatchObject({ code });
      await sleep(400);
      expect(await readFile(out, "utf8").catch(() => ""), name).toBe("");
      session.kill();
    };
    await before("error", "printf '\\033]7501;state=error\\007'", "TERM_SUBMIT_APP_ERROR");
    await before("lost", `${idle}; printf '\\033c'`, "TERM_SUBMIT_UNVERIFIED");
    await rm(dir, { recursive: true, force: true });
  }, 60_000);
  it("재확인 P0-4 — 상태를 보고하는 앱: 입력칸에 직접 친 초안이 있거나 입력칸을 판정할 수 없으면 본문 전에 거절(0바이트) · 빈칸에서 본문 뒤 대체 화면·질문 화면으로 바뀌면 Enter 를 쓰지 않고 partial", async () => {
    const dir = await mkdtemp(join(await realpath(tmpdir()), "term-submit-prompt-"));
    const start = async (name: string, script: string) => TermSession.start(
      { name, cwd: dir, command: ["/bin/sh", "-c", `stty raw -echo; ${script}`], env: ENV, createdAt: new Date().toISOString() }, () => undefined);
    const draft = `printf '\\033[2J\\033[H%s\\r\\n❯ DRAFT\\r\\n%s\\033[2;8H\\033]7501;state=idle\\007' '${RULE}' '${RULE}'`;
    const noBox = "printf '\\033[2J\\033[Hworking on it\\033]7501;state=idle\\007'";
    for (const [name, script, code] of [["draft", draft, "TERM_SUBMIT_DRAFT"], ["nobox", noBox, "TERM_SUBMIT_UNVERIFIED"]] as const) {
      const out = join(dir, name);
      const session = await start(name, `${script}; cat > '${out}'`);
      await until(() => session.info().agentState === "idle", `${name} idle`);
      await expect(session.submit(["BODY"], ORIGIN), name).rejects.toMatchObject({ code });
      await sleep(400);
      expect(await readFile(out, "utf8").catch(() => ""), name).toBe("");
      session.kill();
    }
    const after: Record<string, string> = {
      alt: "printf '\\033[?1049h'",
      question: "printf '\\033[2J\\033[HAllow this action? (y/n)'",
      same: "true",
    };
    const started = await Promise.all(Object.entries(after).map(async ([name, change]) => {
      const out = join(dir, name);
      const session = await start(name, `${BLANK_PROMPT_IDLE}; head -c 4 > '${out}'; ${change}; cat >> '${out}'`);
      return { name, out, session };
    }));
    for (const { session } of started) await until(() => session.info().agentState === "idle", "idle report");
    const results = await Promise.allSettled(started.map(({ session }) => session.submit(["BODY"], ORIGIN)));
    await sleep(300);
    for (const [index, { name, out, session }] of started.entries()) {
      if (name === "same") {
        expect(results[index], name).toMatchObject({ status: "fulfilled" });
        expect(await readFile(out, "utf8"), name).toBe("BODY\r");
      } else {
        expect(results[index], name).toMatchObject({ status: "rejected", reason: { code: "TERM_SUBMIT_PARTIAL" } });
        expect(await readFile(out, "utf8"), name).toBe("BODY");
        expect(session.screenCheck().needed, name).toBe(true);
      }
      session.kill();
    }
    await rm(dir, { recursive: true, force: true });
  }, 60_000);
});

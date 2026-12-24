import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import headless from "@xterm/headless";
import * as nodePty from "node-pty";
import { openTermClient, termRequest, termRequestAfterCaps } from "../src/core/term/client";
import { DAEMON_RESPONSE_TIMEOUT_MS } from "../src/core/term/limits";
import { termPaths } from "../src/core/term/paths";
import { replaceFile } from "./support/replaceFile";

/**
 * `ainecto term` 실물 시험의 공용 틀 — 진짜 CLI 프로세스·진짜 데몬·진짜 PTY. 가짜·호출 횟수 세기 없음.
 * 시험마다 HOME 을 새로 만들어 데몬·소켓·매니페스트가 섞이지 않는다({@link useTermRig} 가 훅을 건다).
 * CLI 는 tsx 로 소스를 바로 돌린다(빌드 전에도 돈다). `--conditions=<표지>` 는 아무 일도 하지 않는 Node 실행 인자로,
 * 데몬이 같은 실행 인자로 떠서 `ps` 에 표지가 보인다 — 이 시험의 데몬만 센다.
 */
export const ROOT = resolve(__dirname, "..");
export const ENTRY = join(ROOT, "src/bin/ainecto.ts");
export const TSX = execFileSync(process.execPath, ["--input-type=module", "-e", "console.log(import.meta.resolve('tsx'))"], { cwd: ROOT, encoding: "utf8" }).trim();
export const LONG = 60_000;
/** 제품이 요청 기한을 거의 다 쓰고 답하는 호출의 한도(첫 과제를 못 넣음 — workerDispatch 의 준비 대기). 기한에 CLI 가 켜지는 시간이 더 든다. */
export const FULL_WAIT = 2 * DAEMON_RESPONSE_TIMEOUT_MS;

export interface Rig {
  home: string;
  marker: string;
  env: NodeJS.ProcessEnv;
  nodeArgs: string[];
}

export interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

export let rig: Rig;

/** 이 파일의 시험마다 새 HOME 과 표지를 만들고, 끝나면 이 시험의 데몬을 죽이고 지운다. */
export function useTermRig(): void {
  beforeEach(async () => {
    // 실제 경로로 — 맥의 /var 는 /private/var 의 링크라 CLI 가 보고하는 cwd 와 글자가 다르다.
    const home = await realpath(await mkdtemp(join(tmpdir(), "aterm-")));
    const marker = `aterm-${randomUUID().slice(0, 8)}`;
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.AINECTO_TERM_SESSION;
    rig = { home, marker, env, nodeArgs: ["--import", TSX, `--conditions=${marker}`, ENTRY] };
  });

  afterEach(async () => {
    // 표지가 든 프로세스 전부 — 바깥·holder 에 더해 세션 안의 시험 자식(원격 다리 bridgeAt 등)까지. 다리는 holder 가 죽은 뒤 바깥을 다시 띄울 수 있어
    // (그렇게 남은 바깥이 지워진 HOME 에서 돌았다) 다 없어질 때까지 매번 다시 찾아 죽인다. holder 가 남으면 세션(PTY)이 시험 HOME 을 붙잡는다.
    await until(() => {
      const left = markedPids("");
      for (const pid of left) {
        // 목록을 읽은 뒤 스스로 끝난 프로세스는 ESRCH — 이미 없는 것이니 넘긴다(다음 회차가 «다 없음»을 다시 본다).
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      return left.length === 0;
    }, "test processes gone");
    await rm(rig.home, { recursive: true, force: true });
  });
}

export function cli(...args: string[]): Promise<Run> {
  return new Promise((done) => {
    execFile(process.execPath, [...rig.nodeArgs, ...args], { env: rig.env, cwd: rig.home }, (error, stdout, stderr) => {
      const code = error && typeof error.code === "number" ? error.code : 0;
      done({ code, stdout, stderr });
    });
  });
}

export async function ok(...args: string[]): Promise<string> {
  const run = await cli(...args);
  expect(run.stderr, `ainecto ${args.join(" ")}`).toBe("");
  expect(run.code, `ainecto ${args.join(" ")}`).toBe(0);
  return run.stdout;
}

export async function json(...args: string[]): Promise<Record<string, unknown>> {
  const run = await cli(...args, "--json");
  return JSON.parse(run.code === 0 ? run.stdout : run.stderr) as Record<string, unknown>;
}

export async function sessions(): Promise<{ name: string; pid: number; cwd: string; command: string[] | null; clients: number; cols: number; rows: number;
  label?: string; project?: string; lastOutputAt?: string; agentState?: string }[]> {
  const result = await json("term", "ls");
  return (result.data as { sessions: never[] }).sessions;
}

export async function screen(name: string): Promise<string[]> {
  const result = await json("term", "read", name);
  return (result.data as { lines: string[] }).lines;
}

/** 이 시험의 데몬(바깥) pid — 실행 인자에 표지와 `term daemon` 이 있는 프로세스. */
export function daemonPids(): number[] {
  return markedPids("term daemon");
}

/** 이 시험의 holder pid — 실행 인자에 표지와 `term holder` 가 있는 프로세스(세션 유지 구조 — 세션은 여기 산다). */
export function holderPids(): number[] {
  return markedPids("term holder");
}

function markedPids(role: string): number[] {
  const table = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
  return table.split("\n")
    .filter((line) => line.includes(rig.marker) && line.includes(role))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}

/**
 * ps 표(`pid args`) 중 이 시험이 띄운 상주 프로세스(`term daemon`·`term holder`)의 pid — 순수 함수.
 * ★빈 폴더 이름은 버린다 — 준비(빌드·복사)가 폴더를 정하기 전에 끊기면 빈 문자열이 모든 줄에 맞아 남의 프로세스까지 죽였다(리뷰 r1 P0-1).
 */
export function ownResidents(table: string, roots: readonly string[], self: number): number[] {
  const mine = roots.filter((root) => root.length > 0);
  if (mine.length === 0) return [];
  return table.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) return [];
    const pid = Number(match[1]);
    const args = match[2]!;
    const resident = args.includes(" term daemon") || args.includes(" term holder");
    return resident && pid !== self && mine.some((root) => args.includes(root)) ? [pid] : [];
  });
}

/** detail = 끝내 안 됐을 때 오류에 덧붙일 그 순간의 사실. */
export async function until(check: () => boolean | Promise<boolean>, what: string, limitMs = 10_000, detail?: () => string): Promise<void> {
  for (let attempt = 0; attempt < limitMs / 50; attempt += 1) {
    if (await check()) {
      return;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for: ${what}${detail ? ` — ${detail()}` : ""}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

export function exited(child: ChildProcess): Promise<number | null> {
  return new Promise((done) => {
    if (child.exitCode !== null) {
      done(child.exitCode);
      return;
    }
    child.once("exit", (code) => done(code));
  });
}

/** daemon.log — 요청마다 같은 id 의 응답 줄이 있다(설계 7 ⑤). */
export async function assertLogPairs(): Promise<void> {
  const records = (await readFile(join(rig.home, ".ainecto/term/daemon.log"), "utf8"))
    .trim().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { event: string; id?: string });
  const requests = records.filter((record) => record.event === "request").map((record) => record.id);
  const responses = new Set(records.filter((record) => record.event === "response").map((record) => record.id));
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((id) => !responses.has(id))).toEqual([]);
}

/** 사람이 쓰는 터미널 대신 진짜 PTY 안에서 `term attach` 를 돌리고, 그 화면을 헤드리스 터미널로 본다. */
export function attachInPty(name: string, cols: number, rows: number) {
  const view = new headless.Terminal({ cols, rows, allowProposedApi: true });
  let raw = "";
  const pty = nodePty.spawn(process.execPath, [...rig.nodeArgs, "term", "attach", name], {
    cols,
    rows,
    cwd: rig.home,
    env: Object.fromEntries(Object.entries(rig.env).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
  });
  pty.onData((data) => {
    raw += data;
    view.write(data);
  });
  // 진짜 터미널처럼 — 앱이 보낸 질의(커서 위치 등)에 이 화면이 답한다.
  view.onData((answer) => pty.write(answer));
  // 헤드리스는 팔레트를 들고 있지 않다 — 진짜 터미널처럼 OSC 4 설정을 적용하고 «?» 에 답한다(리뷰 #82 Q2).
  const palette = new Map<number, string>();
  view.parser.registerOscHandler(4, (data) => {
    const fields = data.split(";");
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const slot = Number(fields[index]);
      const spec = fields[index + 1] ?? "";
      if (spec === "?") {
        pty.write(`\x1b]4;${slot};${palette.get(slot) ?? "rgb:0000/0000/0000"}\x07`);
      } else {
        palette.set(slot, spec);
      }
    }
    return true;
  });
  const exit = new Promise<number>((done) => pty.onExit(({ exitCode }) => done(exitCode)));
  return {
    pty,
    exit,
    raw: () => raw,
    bufferType: () => view.buffer.active.type,
    modes: () => view.modes,
    palette: () => palette,
    /** 보이는 칸마다 글자·색·속성 — 화면끼리 속성까지 대조한다. */
    cells: () => {
      const buffer = view.buffer.active;
      const out: string[] = [];
      for (let row = 0; row < rows; row += 1) {
        const line = buffer.getLine(buffer.viewportY + row);
        for (let col = 0; col < cols; col += 1) {
          const cell = line?.getCell(col);
          out.push(cell
            ? [cell.getChars(), cell.getFgColorMode(), cell.getFgColor(), cell.getBgColorMode(), cell.getBgColor(), cell.isBold(), cell.isItalic(), cell.isUnderline(), cell.isInverse()].join("|")
            : "");
        }
      }
      return out;
    },
    text: () => {
      const buffer = view.buffer.active;
      const lines: string[] = [];
      for (let index = 0; index < buffer.length; index += 1) {
        lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
      }
      return lines.join("\n");
    },
  };
}

/**
 * PC 연결 세션 — 이 판 CLI 의 launchPc 처럼 종류 `pc-bridge` 를 실어 만든다(세션 유지 구조: holder 는 종류 없는 요청을 user 로 적는다 —
 * 이름·명령으로 짐작하지 않는다. 설계 원칙 1·2). 진짜 브리지 대신 같은 이름·명령의 잠자는 셸.
 */
export async function pcBridgeSession(command: string[] = ["/bin/sh", "-c", "sleep 600", "pc", "run"]): Promise<void> {
  // 시험 프로세스는 CLI 진입이 아니라 데몬을 못 띄운다 — CLI 로 잠깐 세션 하나를 만들어 데몬을 띄우고 지운다.
  // ★다리를 만들기 «전에» 지운다 — 나중에 지우면 다리가 그 세션을 이미 올렸을 때만 끝 기록이 다리의 목록에 섞인다(0.23.0 게시 시험이 그 순서로 떨어졌다).
  //   한 연결로 지우고 만든다 — 그 사이 세션이 0개여도 연결이 있어 holder 가 끝나지 않는다.
  await ok("term", "new", "pc-fixture-warm", "--", "/bin/sh", "-c", "sleep 600");
  const env = Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
  const client = await openTermClient(termPaths(rig.home), { start: false });
  if (!client) throw new Error("no term daemon after pc-fixture-warm");
  try {
    await client.request({ op: "kill", name: "pc-fixture-warm" });
    await client.request({ op: "new", name: "ainecto-pc", cwd: rig.home, command, env, kind: "pc-bridge" });
  } finally {
    client.close();
  }
}

/** 판을 파일로 고르는 시험 진입(fixtures/termAt.ts) — 같은 소스로 판 N·N+1 의 바깥을 띄운다. */
export const TERM_AT = join(ROOT, "test/fixtures/termAt.ts");

/** 판 `version` 의 바깥을 띄우고 준비 한 줄과 pid 를 받는다(바깥이 holder 도 같은 진입·같은 판으로 띄운다). */
export async function startOuterAt(version: string): Promise<{ status: string; pid: number }> {
  writeFileSync(join(rig.home, "term-version"), `${version}\n`);
  const child = spawn(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, TERM_AT, "term", "daemon", "--ready-fd", "3"], {
    cwd: rig.home, env: rig.env, stdio: ["ignore", "ignore", "pipe", "pipe"], detached: true,
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  const line = await new Promise<string>((resolve, reject) => {
    let text = "";
    child.stdio[3]!.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      if (text.includes("\n")) resolve(text.split("\n")[0]!);
    });
    child.once("exit", (code) => reject(new Error(`outer ${version} exited ${code} before ready: ${stderr}`)));
  });
  child.unref();
  return { ...(JSON.parse(line) as { status: string }), pid: child.pid! };
}

// ── 가짜 도구가 든 세션(총괄·작업자) — 도구 자리(claude·codex·agy)는 fixtures/fakeTermAgent.mjs, 07 요청은 그 도구가 자식으로 친다 ──

export const AGENT = join(ROOT, "test/fixtures/fakeTermAgent.mjs");
const CALL = join(ROOT, "test/fixtures/workerCall.ts");
export const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
export const VERIFIED = process.platform === "darwin" || process.platform === "linux";
export type Reply = { ok: true; data: Record<string, any> } | { ok: false; code: string; message: string };

/** 우편 도구 인자(총괄 자동 수신 «3») — 서버 이름은 실행마다 다르다. */
export const MAIL_TOOL_ARGS = ["--mcp-config", expect.stringMatching(/^{"mcpServers":{"ainecto_mail_[0-9a-f]{8}":/), "--allowedTools",
  expect.stringMatching(/^mcp__ainecto_mail_[0-9a-f]{8}__mail_exchange$/)];

let counter = 0;

/** 시험마다 세 도구 자리에 가짜 도구를 놓는다 — {@link useTermRig} 다음에 건다. */
export function useAgentRig(): void {
  beforeEach(agentBin);
}

function agentBin(): void {
  counter = 0;
  // 세 도구 자리 — PATH 맨 앞의 가짜 도구(세션 환경은 만드는 명령의 환경이다).
  const bin = join(rig.home, "bin");
  mkdirSync(bin);
  for (const tool of ["claude", "codex", "agy"]) {
    // codex app-server 는 띄운 횟수만 남기고 응답 없이 잠든다(느린 사용자 설정 자리) — 나머지는 가짜 도구.
    const appServer = tool === "codex" ? `[ "$1" = app-server ] && { echo 1 >> "$HOME/codex-app-server.count"; exec sleep 600; }\n` : "";
    writeFileSync(join(bin, tool), `#!/bin/sh\n${appServer}exec ${quote(process.execPath)} ${quote(AGENT)} "$@"\n`);
    chmodSync(join(bin, tool), 0o755);
  }
  rig.env.PATH = `${bin}:${rig.env.PATH}`;
}

export const env = (): Record<string, string> => Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
/** 본문은 파일로 넘긴다 — 세션 셸에 치는 줄은 짧게(Linux 의 dash 는 정규 모드 tty 라 한 줄 4095바이트를 넘으면 잘려 요청이 안 나간다 · env 를 실은 rules-new). */
export const callLine = (out: string, body: object): string => {
  writeFileSync(`${out}.body`, JSON.stringify(body));
  return [process.execPath, "--import", TSX, `--conditions=${rig.marker}`, CALL, out, `${out}.body`].map(quote).join(" ");
};
export const agentFile = (session: string, suffix: string): string => join(rig.home, `agent-${session}.${suffix}`);
/** 가짜 도구의 변형(fakeTermAgent 머리말의 낱말들)을 바꾼다 — 도는 중에도. */
export const mode = (session: string, words: string): void => replaceFile(agentFile(session, "mode"), words);
export const typed = (session: string): string => (existsSync(agentFile(session, "in")) ? readFileSync(agentFile(session, "in"), "utf8") : "");
/** 그 세션의 도구가 마지막에 받은 바이트 — 친 명령의 답이 오지 않았을 때 무엇이 어떤 순서로 닿았는지 오류만 보고 안다. */
const lastTyped = (session: string) => (): string => `${session} received …${JSON.stringify(typed(session).slice(-600))}`;
/** 받은 바이트 중 붙여넣기(+ 바로 뒤 Enter) 덩어리만 — 그 세션이 스스로 친 명령 줄은 뺀다. */
export const pastes = (session: string): string[] => typed(session).match(/\x1b\[200~[\s\S]*?\x1b\[201~\r?/g) ?? [];

/** 세션 안의 가짜 도구가 07 요청 하나를 자식으로 친다. */
export async function call(session: string, body: object, limitMs?: number): Promise<Reply> {
  counter += 1;
  const out = join(rig.home, `call-${counter}.json`);
  await ok("term", "send", session, "--", callLine(out, body));
  await ok("term", "key", session, "Enter");
  await until(() => existsSync(out), `${JSON.stringify(body).slice(0, 60)} in ${session}`, limitMs, lastTyped(session));
  return JSON.parse(readFileSync(out, "utf8")) as Reply;
}

/** 그 세션이 받은 자동 안내(붙여넣기 한 번 + Enter 한 번 · agy 는 CLI 로 읽으라는 줄)가 nth 건이 될 때까지 — 마지막 안내 번호. */
export async function noticed(session: string, nth = 1): Promise<string> {
  const ids = (): string[] => [...typed(session)
    .matchAll(/\x1b\[200~\[Mail\] \d+ messages(?:\. Run mail_exchange take ([0-9a-f-]{36})| \(notice ([0-9a-f-]{36})\)\. Run ainecto term mail check)\x1b\[201~\r/g)]
    .map((found) => (found[1] ?? found[2])!);
  await until(() => ids().length >= nth, `mail notice ${nth} in ${session}`, undefined, lastTyped(session));
  expect(ids()).toHaveLength(nth);
  return ids().at(-1)!;
}

/**
 * 총괄(lead)이 온 우편을 모두 읽고 확인한다. 자동 안내를 붙이는 중(Enter 전)이면 check 는 수령표 없이 그 상태만 준다(mailbox.check 의 계약) — 제출된 뒤 다시 본다.
 * 결과를 보고한 직후에 부르면 PC 의 빠르기에 따라 그 순간에 걸린다.
 */
export async function handleAll(): Promise<void> {
  await until(async () => {
    const mail = await call("lead", { op: "mail-check" });
    expect(mail).toMatchObject({ ok: true });
    if (!mail.ok || mail.data.empty) return true;
    if (mail.data.notice === undefined) expect(await call("lead", { op: "mail-ack", receipt: mail.data.receipt })).toMatchObject({ ok: true });
    return false;
  }, "lead handled its mail");
}

/** 그 세션의 도구가 자기 우편 도구(실행 인자의 MCP 자식)를 한 번 부른다 — 결과 JSON 또는 오류 글. own = 세션에 치지 않고 도구가 스스로(사람의 입력으로 세지 않는다). */
export async function tool(session: string, args: object, own = false): Promise<any> {
  counter += 1;
  const out = join(rig.home, `tool-${counter}.json`);
  writeFileSync(`${out}.args`, JSON.stringify(args));
  await until(() => existsSync(agentFile(session, "tools")), `${session} mail tool listed`);
  if (own) {
    replaceFile(agentFile(session, "call"), `${out} ${out}.args`);
  } else {
    await ok("term", "send", session, "--", `@mcp ${out} ${out}.args`);
    await ok("term", "key", session, "Enter");
  }
  await until(() => existsSync(out), `${JSON.stringify(args).slice(0, 60)} tool in ${session}`, undefined, lastTyped(session));
  const { isError, content } = JSON.parse(readFileSync(out, "utf8")) as { isError?: boolean; content: [{ text: string }] };
  return isError ? content[0].text : JSON.parse(content[0].text);
}

/** 그 세션의 agy 가 스스로 07 요청 하나를 명령으로 돌린다 — 세션에 치지 않으므로 사람의 입력이 아니다. */
export async function runs(session: string, body: object): Promise<Reply> {
  counter += 1;
  const out = join(rig.home, `run-${counter}.json`);
  replaceFile(agentFile(session, "run"), callLine(out, body));
  await until(() => existsSync(out), `${JSON.stringify(body).slice(0, 60)} run by ${session}`);
  return JSON.parse(readFileSync(out, "utf8")) as Reply;
}

/** 그 세션의 agy 가 스스로 진짜 CLI 한 번을 돌린다(--json) — {@link runs} 처럼 사람의 입력이 아니다. 성공이면 표준 출력, 아니면 표준 오류의 JSON. */
export async function runsCli(session: string, argv: string[], stdin = ""): Promise<any> {
  return JSON.parse((await runsLine(session, [process.execPath, ...rig.nodeArgs, "--json", ...argv].map(quote).join(" "), stdin)).text);
}

/** 그 세션의 agy 가 셸 한 줄을 그대로 돌린다 — 모델이 `ainecto …` 로 줄여 치는 자리. 종료 코드와 나온 글(오류 포함). */
export async function runsLine(session: string, line: string, stdin = ""): Promise<{ code: number; text: string }> {
  counter += 1;
  const file = (suffix: string): string => join(rig.home, `own-${counter}.${suffix}`);
  writeFileSync(file("in"), stdin);
  replaceFile(agentFile(session, "run"), `(${line}) < ${quote(file("in"))} > ${quote(file("text"))} 2>&1; echo $? > ${quote(file("tmp"))}; mv ${quote(file("tmp"))} ${quote(file("code"))}`);
  await until(() => existsSync(file("code")), `${line.slice(-60)} run by ${session}`);
  return { code: Number(readFileSync(file("code"), "utf8")), text: readFileSync(file("text"), "utf8") };
}

/** 사용자의 PATH 에 있는 `ainecto` — 0.7.0 은 `term` 을 모르고, 0.25.0·0.26.0 은 연결 우편의 `--peer` 만 모른다. none 은 설치하지 않은 PC(npx 만 쓴다). */
export const USER_CLIS = ["0.7.0", "0.25.0·0.26.0", "none"] as const;

/** 그 판의 `ainecto` 만 사용자의 PATH 에 둔다(빈칸이 든 폴더) — {@link useAgentRig} 다음, 세션을 열기 전에. `term` 이 아닌 명령에는 받은 인자와 PATH 를 적는다. */
export function userCli(version: (typeof USER_CLIS)[number]): void {
  const folder = join(rig.home, "user bin");
  rig.env.PATH = `${join(rig.home, "bin")}:${folder}:/usr/bin:/bin`;
  if (version === "none") return;
  mkdirSync(folder);
  const term = version === "0.7.0" ? `echo 'Error: Unknown command "term".'; exit 1`
    : `for arg in "$@"; do [ "$arg" = --peer ] && { echo "TERM_USAGE: Unknown option --peer."; exit 1; }; done; exec ${[process.execPath, ...rig.nodeArgs].map(quote).join(" ")} "$@"`;
  writeFileSync(join(folder, "ainecto"), `#!/bin/sh\n[ "$1" = term ] && { ${term}; }\necho "user ainecto: $*"; echo "$PATH"\n`);
  chmodSync(join(folder, "ainecto"), 0o755);
}

/** 관리 PTY 밖(이 시험 프로세스)에서 한 번 — 사용자가 연 표준 새 실행 자리. */
export async function outside(body: object): Promise<Reply> {
  try {
    const result = await termRequestAfterCaps(termPaths(rig.home), { start: false }, (caps) => ({ ...body, holder: caps!.holder }) as never);
    return { ok: true, data: (result.daemon ? result.data : {}) as Record<string, any> };
  } catch (error) {
    return { ok: false, code: (error as { code: string }).code, message: (error as Error).message };
  }
}

/** 세션 안에서 진짜 CLI 한 번(--json · 과제·본문은 파일에서 표준 입력으로) — 종료 코드·표준 출력·표준 오류. entry = 다른 판의 CLI 진입(구판 조합). */
export async function inside(session: string, argv: string[], stdin?: string, entry = ENTRY, limitMs?: number): Promise<{ code: number; out?: any; err?: any }> {
  counter += 1;
  const file = (suffix: string): string => join(rig.home, `cli-${counter}.${suffix}`);
  writeFileSync(file("in"), stdin ?? "");
  const line = [process.execPath, ...rig.nodeArgs.slice(0, -1), entry, "--json", ...argv].map(quote).join(" ");
  await ok("term", "send", session, "--", `${line} < ${quote(file("in"))} > ${quote(file("out"))} 2> ${quote(file("err"))}; echo $? > ${quote(file("code.tmp"))}; `
    + `mv ${quote(file("code.tmp"))} ${quote(file("code"))}`);
  await ok("term", "key", session, "Enter");
  await until(() => existsSync(file("code")), `${argv.slice(0, 3).join(" ")} in ${session}`, limitMs, lastTyped(session));
  const parse = (text: string): unknown => (text.trim() === "" ? undefined : JSON.parse(text));
  return { code: Number(readFileSync(file("code"), "utf8").trim()), out: parse(readFileSync(file("out"), "utf8")), err: parse(readFileSync(file("err"), "utf8")) };
}

/** 사람의 터미널에서 진짜 CLI 한 번(관리 PTY 밖의 새 가상 터미널 — 결정의 소유자 확인) — 성공이면 표준 출력, 아니면 표준 오류의 JSON. */
export function personCli(argv: string[], stdin = ""): unknown {
  counter += 1;
  const out = join(rig.home, `person-cli-${counter}`);
  writeFileSync(`${out}.in`, stdin);
  const line = `${[process.execPath, ...rig.nodeArgs, "--json", ...argv].map(quote).join(" ")} < ${quote(`${out}.in`)} > ${quote(`${out}.out`)} 2> ${quote(`${out}.err`)}; true`;
  if (process.platform === "darwin") execFileSync("script", ["-q", "/dev/null", "/bin/sh", "-c", line], { env: rig.env, stdio: "ignore" });
  else execFileSync("script", ["-qec", line, "/dev/null"], { env: rig.env, stdio: "ignore" });
  const text = readFileSync(`${out}.out`, "utf8").trim() || readFileSync(`${out}.err`, "utf8");
  return JSON.parse(text);
}

export const firstArgs = (session: string): unknown => JSON.parse(readFileSync(agentFile(session, "args"), "utf8").split("\n")[0]!);

/** 표준 새 총괄 하나(rules-new · 관리 PTY 밖) — 데몬을 살려 둘 일반 세션과 함께. */
export async function coordinator(tool = "claude"): Promise<string> {
  await ok("term", "new", "keep", "--", "cat");
  const lead = await outside({ op: "rules-new", name: "lead", cwd: rig.home, tool, env: env() });
  if (!lead.ok) throw new Error(`rules-new failed: ${lead.code} ${lead.message}`);
  expect(lead.data).toMatchObject({ name: "lead", role: "main", command: [tool], rules: { role: "main", channel: "system", version: 1, applied: true } });
  await until(() => existsSync(agentFile("lead", "args")), "lead started");
  return lead.data.instance as string;
}

import { execFile, execFileSync, spawn } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SERVE_CONNECTED_PREFIX } from "../src/core/agent/serve";
import { daemonCaps, termRequest } from "../src/core/term/client";
import { readManifest } from "../src/core/term/manifest";
import { termPaths } from "../src/core/term/paths";
import { cli, daemonPids, holderPids, LONG, ok, rig, ROOT, sessions, TERM_AT, TSX, until, useTermRig } from "./termRig";

/**
 * 옛 holder 세대(Edwin 3947 · Ryan «안내만») — 실제 0.20.0 holder(07 op 없음) + 이 판 CLI.
 *   사용자 세션 0 이면 PC 연결을 다시 실행할 때 새 holder 로 확실히 바뀌고(복원 대기 항목은 그대로), 세션이 남으면 옛 holder 를 두고 한 가지 신호로 알린다.
 * 격리 HOME 의 임시 holder 만 쓴다. PC 연결 명령은 대역(Ctrl+C 에 0 으로 끝남).
 */
useTermRig();

/** 0.20.0(origin/release/latest-0.20.0) — 우편 04·05 는 있고 07(작업자) op 가 없는 holder 의 실제 코드. */
const OLD_COMMIT = "665e250";
let oldRoot = "";

beforeAll(async () => {
  oldRoot = await mkdtemp(join(tmpdir(), "aterm-gen-old-"));
  execFileSync("/bin/sh", ["-c", `git -C "${ROOT}" archive ${OLD_COMMIT} | tar -x -C "${oldRoot}"`]);
  symlinkSync(join(ROOT, "node_modules"), join(oldRoot, "node_modules"));
});

afterAll(async () => {
  if (oldRoot) await rm(oldRoot, { recursive: true, force: true });
});

const CONNECTED = `console.log(${JSON.stringify(`${SERVE_CONNECTED_PREFIX}test-host.`)});`;
const GRACEFUL = "if (process.argv.includes('--version')) process.exit(0);"
  + `process.on('SIGINT', () => process.exit(0)); ${CONNECTED} setInterval(() => undefined, 1000);`;
const PC_COMMAND = (version: string): string[] => [process.execPath, "-e", GRACEFUL, "--", "--package", `@ainecto/mcp@${version}`, "ainecto", "pc", "run"];

/** 옛 holder(0.20.0)를 직접 띄운다 — 준비 줄까지. */
async function startOldHolder(): Promise<number> {
  const child = spawn(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, join(oldRoot, "src/bin/ainecto.ts"), "term", "holder", "--ready-fd", "3"], {
    cwd: rig.home, env: rig.env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.stdio[3]!.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`old holder exited ${code}`)));
  });
  child.unref();
  return child.pid!;
}

/**
 * 옛 holder + 옛 판 PC 연결(종류 pc-bridge). dormant 면 먼저 «nap» 을 만들고 holder 를 강제로 끝내 복원 대기 항목으로 남긴다(재부팅 뒤 restore 안 함 자리).
 * users 면 사용자 세션 «work» 를 하나 둔다.
 */
async function oldHolderWithPc(options: { dormant: boolean; users: boolean }): Promise<number> {
  if (options.dormant) {
    await startOldHolder();
    await ok("term", "new", "nap", "--", "/bin/sh");
    for (const pid of [...holderPids(), ...daemonPids()]) process.kill(pid, "SIGKILL");
    await until(() => holderPids().length + daemonPids().length === 0, "old holder killed");
  }
  const pid = await startOldHolder();
  // 바깥은 CLI 가 띄운다(시험 프로세스 안에서는 띄울 진입이 없다) · 세션 0 이면 holder 가 스스로 끝나므로 임시 세션으로 붙잡고 PC 연결을 만든다.
  await ok("term", "new", "hold", "--", "cat");
  await termRequest(termPaths(rig.home), { op: "new", name: "ainecto-pc", cwd: rig.home, kind: "pc-bridge", env: {}, command: PC_COMMAND("0.20.0") },
    { start: false });
  await ok("term", "kill", "hold");
  if (options.users) await ok("term", "new", "work", "--", "cat");
  const caps = await daemonCaps(termPaths(rig.home));
  expect(caps.daemon && caps.caps?.talk["worker-start"]).toBeUndefined();
  expect(holderPids()).toEqual([pid]);
  return pid;
}

/** 이 판(0.21.0) CLI 의 연결 명령 앞단계(upgradeDaemon · 비대화 · term 밖) 하나 — 별도 프로세스(fixtures/termAt.ts upgrade). 안내 줄. */
function upgradeNow(): Promise<string[]> {
  writeFileSync(join(rig.home, "term-version"), "0.21.0\n");
  return new Promise((done, fail) => {
    execFile(process.execPath, ["--import", TSX, `--conditions=${rig.marker}`, TERM_AT, "upgrade"], { env: rig.env, cwd: rig.home }, (error, stdout, stderr) => {
      if (error) fail(new Error(`upgrade failed: ${stderr}`));
      else done((JSON.parse(stdout.trim().split("\n").pop()!) as { notes: string[] }).notes);
    });
  });
}

describe("옛 holder 세대 — 세션 0 이면 새 holder 로 확실히", () => {
  it("사용자 세션 0(PC 연결만) · 복원 대기 1 → 연결 다시 실행 → 새 holder(07 op 앎) · 복원 대기 항목 그대로 · 다음 세션은 새 holder 에", async () => {
    const oldPid = await oldHolderWithPc({ dormant: true, users: false });
    expect((await readManifest(termPaths(rig.home).manifest)).map((entry) => entry.name).sort()).toEqual(["ainecto-pc", "nap"]);
    expect(await upgradeNow()).toEqual(["Updating the AiNecto terminal service on this PC (no open terminal sessions)…"]);
    await until(() => !holderPids().includes(oldPid), "old holder ended");
    // 다음 연결 명령이 새 holder 를 띄운다(PC 연결 다시 띄우기와 같은 생성 길).
    await ok("term", "new", "fresh", "--", "cat");
    const caps = await daemonCaps(termPaths(rig.home));
    expect(caps.daemon && caps.caps?.talk["worker-start"]).toBeDefined();
    expect((await sessions()).map((session) => session.name)).toEqual(["fresh"]);
    // 복원 대기 «nap» 은 매니페스트에 남아 restore 로 돌아온다.
    expect((await readManifest(termPaths(rig.home).manifest)).map((entry) => entry.name).sort()).toEqual(["fresh", "nap"]);
    expect(JSON.parse(await ok("--json", "term", "restore"))).toMatchObject({ ok: true, data: { restored: ["nap"] } });
  }, LONG * 2);
});

describe("옛 holder 세대 — 세션이 남으면 옛 holder 그대로 + 한 가지 신호", () => {
  it("사용자 세션 있음 → 연결 다시 실행해도 옛 holder · term ls 와 작업자 명령 거절이 «이전 버전 · 모든 세션을 닫으면 바뀜»을 알린다", async () => {
    const oldPid = await oldHolderWithPc({ dormant: false, users: true });
    expect(await upgradeNow()).toEqual([]);
    expect(holderPids()).toEqual([oldPid]);
    const ls = await ok("term", "ls");
    expect(ls).toContain("older AiNecto terminal service");
    expect(ls).toContain("close all terminal sessions");
    const listed = JSON.parse(await ok("--json", "term", "ls")) as { data: { holderOutdated?: unknown } };
    // 옛 트리를 소스로 띄워 판은 dev(설치본이면 0.20.0).
    expect(listed.data.holderOutdated).toEqual({ holderVersion: "dev" });
    const refused = await cli("--json", "term", "mail", "status", "--decisions");
    expect(JSON.parse(refused.stderr)).toMatchObject({ error: { code: "TERM_MAIL_UNSUPPORTED" } });
    expect(refused.stderr).toContain("close all terminal sessions");
  }, LONG * 2);
});

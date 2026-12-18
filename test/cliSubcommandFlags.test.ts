import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAinectoCli } from "../src/adapters/cli/ainectoCli";
import { renderTermRules } from "../src/core/term/termRules";

/**
 * 0.21.0 실물 확인(2026-12-18) — 진입점의 전역 인자 해석이 하위 명령의 `--role`·`--version` 을 먹었다.
 * `term rules show --role main` 은 TERM_USAGE, `term mail dispatch --version 3` 은 CLI 판만 찍고 끝났다.
 * (term 명령 시험은 executeTermCommand 를 바로 불러 진입점을 지나지 않았다 — 그래서 통과했다.) 여기서는 진입점부터 돈다.
 */
describe("진입점 — term 하위 명령의 옵션은 하위 명령이 읽는다", () => {
  let home: string;
  let originalHome: string | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const io = {
    stdout: { write: (text: string) => { out.push(text); return true; } },
    stderr: { write: (text: string) => { err.push(text); return true; } },
    stdin: { on: () => undefined, resume: () => undefined },
  } as unknown as Parameters<typeof runAinectoCli>[1];

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ainecto-subflags-"));
    originalHome = process.env.HOME;
    process.env.HOME = home;
    out.length = 0;
    err.length = 0;
  });

  afterEach(async () => {
    process.env.HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  it("term rules show --role main|sub — 고정 원문이 나온다(전역 --role 로 먹지 않는다)", async () => {
    expect(await runAinectoCli(["term", "rules", "show", "--role", "main"], io)).toBe(0);
    expect(out.join("")).toBe(`${renderTermRules("main")}\n`);
    out.length = 0;
    expect(await runAinectoCli(["term", "rules", "show", "--role", "sub", "--json"], io)).toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ ok: true, data: { role: "sub" } });
  });

  it("term mail dispatch --version N — CLI 판을 찍지 않고 우편 명령으로 간다(holder 없음 → 그 오류)", async () => {
    const attempt = "fc2482af-932b-491e-9952-11ea63906744";
    expect(await runAinectoCli(["term", "mail", "dispatch", "--attempt", attempt, "--version", "3", "--json"], io)).toBe(1);
    expect(out.join("")).not.toContain("version");
    expect(err.join("")).toContain("TERM_MAIL_NOT_IN_SESSION");
  });

  it("term send 의 -v·--version 은 글자다 — 판을 찍지 않는다 · 전역 --json·--help 는 그대로 전역", async () => {
    expect(await runAinectoCli(["term", "send", "nobody", "-v"], io)).toBe(1);
    expect(out.join("")).toBe("");
    out.length = 0;
    expect(await runAinectoCli(["term", "rules", "show", "--help"], io)).toBe(0);
    expect(out.join("")).toContain("ainecto term rules show --role main|sub");
    out.length = 0;
    // term 앞의 전역 플래그는 그대로 전역이다.
    expect(await runAinectoCli(["--version", "--json"], io)).toBe(0);
    expect(JSON.parse(out.join("")).data.version).toBeTypeOf("string");
  });
});

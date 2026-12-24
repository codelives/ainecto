import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runningCommand } from "../src/core/term/holderImage";
import { writeMailBin } from "../src/core/term/mailBin";
import { termPaths } from "../src/core/term/paths";

/** agy 의 PATH 맨 앞에 두는 `ainecto`(mailBin.ts) — 진짜 셸로 돌린다. 세션 안의 한 바퀴는 termPair.integration · termMailWake.integration 의 몫이다. */
describe.runIf(process.platform !== "win32")("우편을 명령으로 읽는 세션의 ainecto", () => {
  let home = "";
  /** holder 의 판·사용자의 판 자리 — 받은 인자를 한 줄에 하나씩, 표준 입력과 PATH 까지 적는다. */
  const program = (file: string, who: string): string => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `#!/bin/sh\necho ${who}\nfor word do echo "[$word]"; done\necho "in=$(/bin/cat)"\necho "path=$PATH"\nexit 3\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const place = async (): Promise<string> => (await writeMailBin(termPaths(home), [program(join(home, "it's holder", "node"), "holder"), "--flag=a b", "/it's/ainecto.js"]))!;
  const run = (line: string, path: string[], options: { shell?: string; cwd?: string } = {}) => {
    const { status, stdout, stderr } = spawnSync(options.shell ?? "/bin/sh", ["-c", line], { cwd: options.cwd ?? home, env: { PATH: path.join(":") }, input: "본문", encoding: "utf8", timeout: 10_000 });
    return { status, stdout, stderr };
  };
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "it's a home ")));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("`term mail` 은 holder 의 판이 인자·표준 입력·종료 코드 그대로 받는다 — 경로에 빈칸과 작은따옴표가 있어도 · --json 이 어디에 있어도", async () => {
    const [bin, user] = [await place(), join(home, "user bin")];
    program(join(user, "ainecto"), "user");
    const path = [bin, user, "/usr/bin", "/bin"];
    const expected = (...words: string[]) => ({ status: 3, stderr: "", stdout: `holder\n${["--flag=a b", "/it's/ainecto.js", ...words].map((word) => `[${word}]\n`).join("")}in=본문\npath=${path.join(":")}\n` });
    expect(run(`ainecto term mail send --to 'a  b' '*' "it's"`, path)).toEqual(expected("term", "mail", "send", "--to", "a  b", "*", "it's"));
    expect(run("ainecto term mail", path)).toEqual(expected("term", "mail"));
    expect(run("ainecto --json term mail check", path)).toEqual(expected("--json", "term", "mail", "check"));
    expect(run("ainecto term --json mail check", path)).toEqual(expected("term", "--json", "mail", "check"));
  });

  it("나머지는 사용자의 ainecto 가 받는다 — PATH 에서 이 자리만 빠지고 순서는 그대로 · 겹쳐 있거나 링크로 적혀 있거나 뒤에 있어도 제 자신을 다시 부르지 않는다", async () => {
    const [bin, user] = [await place(), join(home, "user bin")];
    program(join(user, "ainecto"), "user");
    symlinkSync(bin, join(home, "linked"));
    const rest = [user, "/usr/bin", "/no such *", "/bin"];
    for (const path of [[bin, ...rest], [bin, bin, join(home, "linked"), ...rest], [join(home, "linked"), ...rest], [`${bin}/`, ...rest.slice(0, 2), bin, ...rest.slice(2)]]) {
      for (const [line, words] of [["ainecto", []], ["ainecto --version", ["--version"]], ["ainecto term new w -- claude", ["term", "new", "w", "--", "claude"]],
        ["ainecto term mailbox", ["term", "mailbox"]], ["ainecto term send w -- 'term mail check'", ["term", "send", "w", "--", "term mail check"]]] as const) {
        expect(run(line, path), `${line} · ${path.join(":")}`).toEqual({ status: 3, stderr: "", stdout: `user\n${words.map((word) => `[${word}]\n`).join("")}in=본문\npath=${rest.join(":")}\n` });
      }
    }
    // 이 폴더 안에서, 지금 폴더를 뜻하는 빈 자리로 불러도 돌지 않는다.
    expect(run("ainecto x", ["", user, "/bin"], { cwd: bin })).toMatchObject({ status: 3, stdout: expect.stringContaining("user\n[x]\n") });
  });

  it("사용자에게 ainecto 가 없으면 — 우편은 되고, 나머지는 없는 명령(127)이다", async () => {
    const path = [await place(), "/usr/bin", "/bin"];
    expect(run("ainecto term mail check", path)).toMatchObject({ status: 3, stdout: expect.stringContaining("holder\n") });
    expect(run("ainecto --version", path)).toMatchObject({ status: 127, stderr: expect.stringContaining("not found") });
  });

  it("holder 를 띄운 Node 가 사라졌으면 PATH 의 Node 가 같은 인자·표준 입력을 받는다 — 남아 있으면 그것만, 실패해도 다시 돌리지 않는다 · 어디에도 없으면 127", async () => {
    const real = process.execPath;
    const own = program(join(home, "it's old", "node"), "own node");
    program(join(home, "new", "node"), "new node");
    try {
      process.execPath = own;
      const bin = (await writeMailBin(termPaths(home), runningCommand()))!;
      const send = (...path: string[]) => run("ainecto term mail send --stdin 'a  b'", [bin, ...path]);
      const rest = (who: string, ...path: string[]) => ({ status: 3, stderr: "", stdout: `${who}\n${[...process.execArgv, process.argv[1], "term", "mail", "send", "--stdin", "a  b"].map((word) => `[${word}]\n`).join("")}in=본문\npath=${[bin, ...path].join(":")}\n` });
      expect(send(join(home, "new"), "/bin")).toEqual(rest("own node", join(home, "new"), "/bin"));
      rmSync(own);
      expect(send(join(home, "new"), "/bin")).toEqual(rest("new node", join(home, "new"), "/bin"));
      expect(send("/bin")).toMatchObject({ status: 127, stdout: "" });
    } finally {
      process.execPath = real;
    }
  });

  it.each(["/bin/sh", "/bin/dash", "/bin/bash", "/bin/ksh"].filter((shell) => existsSync(shell)))("그 셸이 %s 여도 같다", async (shell) => {
    const [bin, user] = [await place(), join(home, "user bin")];
    program(join(user, "ainecto"), "user");
    const direct = (words: string) => run(`exec ${shell} '${join(bin, "ainecto").replace(/'/g, "'\\''")}' ${words}`, [bin, user, "/usr/bin", "/bin"]);
    expect(direct("term mail check").stdout).toMatch(/^holder\n/);
    expect(direct("--version").stdout).toBe(`user\n[--version]\nin=본문\npath=${user}:/usr/bin:/bin\n`);
  });

  it("이 사용자만 읽고 고친다 — 남에게 열린 옛 파일도 제 것으로 바꾼다 · 폴더 자리가 링크면 쓰지 않는다 · 파일은 늘 하나 · Windows 에는 두지 않는다", async () => {
    const { mailBin } = termPaths(home);
    mkdirSync(mailBin, { recursive: true, mode: 0o777 });
    writeFileSync(join(mailBin, "ainecto"), "#!/bin/sh\necho old\n");
    for (const path of [mailBin, join(mailBin, "ainecto")]) chmodSync(path, 0o777);
    expect(await place()).toBe(mailBin);
    await place();
    expect(readdirSync(mailBin)).toEqual(["ainecto"]);
    expect([mailBin, join(mailBin, "ainecto")].map((path) => statSync(path).mode & 0o777)).toEqual([0o700, 0o700]);
    expect(run("ainecto term mail", [mailBin, "/bin"]).stdout).toMatch(/^holder\n/);

    rmSync(mailBin, { recursive: true });
    mkdirSync(join(home, "elsewhere"));
    symlinkSync(join(home, "elsewhere"), mailBin);
    await expect(place()).rejects.toThrow(/must be a real directory/);
    expect(lstatSync(mailBin).isSymbolicLink()).toBe(true);
    expect(readdirSync(join(home, "elsewhere"))).toEqual([]);
    expect(await writeMailBin(termPaths(home), ["node"], "win32")).toBeUndefined();
  });
});

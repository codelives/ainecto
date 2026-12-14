import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { executeSecret, type SecretDeps } from "../src/adapters/cli/secretCommand";
import { envLine, mergeEnv, readEnvValues } from "../src/core/secret/envFile";
import { createSecretRelay } from "../src/core/secret/relay";
import { systemCommandRunner } from "../src/core/setup/commandRunner";
import { DaemonLog } from "../src/core/term/daemonLog";
import type { RemoteLogRecord } from "../src/core/term/remote";

/** 표지 값 — 어떤 출력·로그·서버 본문에도 나오면 안 된다. */
const VALUE = "s3cr3t-Hunter2-#not-in-output";
const USER = "dbuser_ryan";

/** /mcp/secret/{request,lookup,send,receive} 의 가짜 — 실제 HTTP · 받은 본문을 모두 남긴다(평문이 서버로 가지 않았는지 본다). */
class FakeSecretServer {
  server!: Server;
  endpoint = "";
  readonly bodies: string[] = [];
  private entry: { code: string; publicKey: string; keys: string[]; sealed?: { ephemeralPublicKey: string; ciphertext: string } } | undefined;
  private waiting: ServerResponse | undefined;

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((done) => this.server.listen(0, "127.0.0.1", done));
    this.endpoint = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/mcp`;
  }

  async stop(): Promise<void> {
    this.waiting?.end();
    await new Promise<void>((done) => this.server.close(() => done()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    this.bodies.push(text);
    const body = JSON.parse(text) as Record<string, unknown>;
    const reply = (status: number, value: unknown): void => {
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    };
    const op = req.url?.replace("/mcp/secret/", "");
    if (op === "request") {
      this.entry = { code: "0f1e2d3c-4b5a-4968-8776-655443322110", publicKey: String(body.publicKey), keys: body.keys as string[] };
      reply(201, { code: this.entry.code, expiresAt: "2026-12-14T06:10:00Z", pollHoldSeconds: 1 });
    } else if (op === "lookup") {
      if (!this.entry || body.code !== this.entry.code) return reply(404, { code: "SECRET_NOT_FOUND", message: "No such secret request." });
      reply(200, { requesterName: "Edwin", publicKey: this.entry.publicKey, keys: this.entry.keys, expiresAt: "2026-12-14T06:10:00Z" });
    } else if (op === "send") {
      if (!this.entry) return reply(404, { code: "SECRET_NOT_FOUND", message: "No such secret request." });
      this.entry.sealed = { ephemeralPublicKey: String(body.ephemeralPublicKey), ciphertext: String(body.ciphertext) };
      reply(202, {});
      if (this.waiting) this.deliver(this.waiting);
    } else if (op === "receive") {
      if (!this.entry) return reply(404, { code: "SECRET_NOT_FOUND", message: "No such secret request." });
      if (this.entry.sealed) return this.deliver(res);
      this.waiting = res;
    } else {
      reply(404, { code: "NOT_FOUND", message: "?" });
    }
  }

  private deliver(res: ServerResponse): void {
    const sealed = this.entry?.sealed;
    this.entry = undefined;   // 받는 순간 지운다
    this.waiting = undefined;
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ state: "DELIVERED", senderName: "Ryan", ...sealed }));
  }

  /** 기다리는 receive 가 붙었나. */
  get hasWaiter(): boolean {
    return this.waiting !== undefined;
  }
}

describe("secret relay CLI", () => {
  let dir: string;
  let server: FakeSecretServer;
  let logPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ainecto-secret-"));
    logPath = join(dir, "remote.log");
    server = new FakeSecretServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  function deps(input: { cwd: string; stdin?: string; envVars?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): SecretDeps & { out: () => string } {
    let out = "";
    const sink = { write: (text: string) => { out += text; return true; } } as unknown as NodeJS.WriteStream;
    return {
      io: { stdout: sink, stderr: sink, stdin: Readable.from(input.stdin === undefined ? [] : [input.stdin]) as unknown as NodeJS.ReadStream },
      json: false,
      cwd: input.cwd,
      envVars: input.envVars ?? {},
      relay: async () => createSecretRelay({
        endpoint: server.endpoint,
        tokenProvider: { getAccessToken: async () => "token", refreshAfterUnauthorized: async () => "token" },
        log: new DaemonLog<RemoteLogRecord>(logPath, `${logPath}.1`),
      }),
      runner: (cwd, env) => systemCommandRunner({ cwd, env }),
      ownerOnlyFileModes: input.platform !== "win32",
      sendCommand: "npx -y ainecto@latest",
      interrupt: () => ({ signal: new AbortController().signal, dispose: () => undefined }),
      out: () => out,
    };
  }

  async function untilWaiting(): Promise<void> {
    for (let i = 0; i < 200 && !server.hasWaiter; i += 1) await new Promise((done) => setTimeout(done, 10));
    expect(server.hasWaiter).toBe(true);
  }

  it("moves values from the sender's .env into the receiver's .env without printing, logging or uploading them", async () => {
    const receiverDir = join(dir, "receiver");
    const senderDir = join(dir, "sender");
    await mkdir(receiverDir);
    await mkdir(senderDir);
    await writeFile(join(receiverDir, ".env"), "# local\nAPP_PORT=8080\n");
    await writeFile(join(senderDir, ".env"), `export DB_USER=${USER}\nDB_PASSWORD='${VALUE}'\nOTHER=x\n`);

    const receiver = deps({ cwd: receiverDir });
    const receiving = executeSecret(receiver, ["request", "--key", "DB_PASSWORD", "--key", "DB_USER", "--into", ".env"]);
    await untilWaiting();
    const sender = deps({ cwd: senderDir });
    expect(await executeSecret(sender, ["send", "0f1e2d3c-4b5a-4968-8776-655443322110", "--from-env-file", ".env"])).toBe(0);
    expect(await receiving).toBe(0);

    const written = await readFile(join(receiverDir, ".env"), "utf8");
    expect(written).toBe(`# local\nAPP_PORT=8080\nDB_PASSWORD='${VALUE}'\nDB_USER=${USER}\n`);
    expect(readEnvValues(written, ["DB_PASSWORD", "DB_USER"], ".env")).toEqual({ DB_PASSWORD: VALUE, DB_USER: USER });
    if (process.platform !== "win32") expect((await stat(join(receiverDir, ".env"))).mode & 0o777).toBe(0o600);

    expect(receiver.out()).toContain("Received DB_PASSWORD, DB_USER from Ryan");
    expect(sender.out()).toContain("Sent DB_PASSWORD, DB_USER to Edwin");
    for (const leak of [receiver.out(), sender.out(), await readFile(logPath, "utf8"), ...server.bodies]) {
      expect(leak).not.toContain(VALUE);
      expect(leak).not.toContain(USER);
    }
  });

  it("refuses a git-tracked target before asking the server", async () => {
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    await writeFile(join(repo, ".env"), "A=1\n");
    execFileSync("git", ["-C", repo, "add", ".env"]);

    await expect(executeSecret(deps({ cwd: repo }), ["request", "--key", "DB_PASSWORD", "--into", ".env"]))
      .rejects.toMatchObject({ code: "SECRET_TARGET_NOT_IGNORED" });
    expect(server.bodies).toEqual([]);
  });

  it("refuses an existing key unless --overwrite, then replaces it", async () => {
    await writeFile(join(dir, ".env"), "DB_PASSWORD=old\nDB_PASSWORD=older\nKEEP=1\n");
    await expect(executeSecret(deps({ cwd: dir }), ["request", "--key", "DB_PASSWORD", "--into", ".env"]))
      .rejects.toMatchObject({ code: "ENV_KEY_EXISTS" });
    expect(server.bodies).toEqual([]);

    const receiving = executeSecret(deps({ cwd: dir }), ["request", "--key", "DB_PASSWORD", "--into", ".env", "--overwrite"]);
    await untilWaiting();
    const sender = deps({ cwd: dir, stdin: `${VALUE}\n` });
    expect(await executeSecret(sender, ["send", "0f1e2d3c-4b5a-4968-8776-655443322110", "--from-stdin", "--key", "DB_PASSWORD"])).toBe(0);
    expect(await receiving).toBe(0);
    expect(await readFile(join(dir, ".env"), "utf8")).toBe(`DB_PASSWORD='${VALUE}'\nKEEP=1\n`);
    expect(sender.out()).not.toContain(VALUE);
  });

  it("never echoes a stray argument (it may be a value typed by mistake)", async () => {
    const attempt = executeSecret(deps({ cwd: dir }), ["send", "0f1e2d3c-4b5a-4968-8776-655443322110", VALUE]);
    await expect(attempt).rejects.toMatchObject({ code: "USAGE" });
    await expect(attempt).rejects.not.toHaveProperty("message", expect.stringContaining(VALUE));
    await expect(executeSecret(deps({ cwd: dir }), ["send", "0f1e2d3c-4b5a-4968-8776-655443322110", "--from-env", VALUE]))
      .rejects.not.toHaveProperty("message", expect.stringContaining(VALUE));
    expect(server.bodies).toEqual([]);
  });

  it("sends from an env var and refuses names the request did not ask for", async () => {
    await writeFile(join(dir, ".env"), "");
    const receiving = executeSecret(deps({ cwd: dir }), ["request", "--key", "DB_PASSWORD", "--into", ".env"]);
    await untilWaiting();
    await expect(executeSecret(deps({ cwd: dir, envVars: { DB_USER: USER } }), ["send", "0f1e2d3c-4b5a-4968-8776-655443322110", "--from-env", "DB_USER"]))
      .rejects.toMatchObject({ code: "SECRET_KEYS_MISMATCH" });
    expect(await executeSecret(deps({ cwd: dir, envVars: { DB_PASSWORD: VALUE } }),
      ["send", "0f1e2d3c-4b5a-4968-8776-655443322110", "--from-env", "DB_PASSWORD"])).toBe(0);
    expect(await receiving).toBe(0);
    expect(readEnvValues(await readFile(join(dir, ".env"), "utf8"), ["DB_PASSWORD"], ".env")).toEqual({ DB_PASSWORD: VALUE });
  });
});

describe("secret relay CLI — review r1 P0", () => {
  let dir: string;
  let server: FakeSecretServer;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ainecto-secret-p0-"));
    server = new FakeSecretServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  function deps(input: { cwd: string; envVars?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): SecretDeps & { out: () => string } {
    let out = "";
    const sink = { write: (text: string) => { out += text; return true; } } as unknown as NodeJS.WriteStream;
    return {
      io: { stdout: sink, stderr: sink, stdin: Readable.from([]) as unknown as NodeJS.ReadStream },
      json: false,
      cwd: input.cwd,
      envVars: input.envVars ?? {},
      relay: async () => createSecretRelay({
        endpoint: server.endpoint,
        tokenProvider: { getAccessToken: async () => "token", refreshAfterUnauthorized: async () => "token" },
        log: new DaemonLog<RemoteLogRecord>(join(dir, "remote.log"), join(dir, "remote.log.1")),
      }),
      runner: (cwd, env) => systemCommandRunner({ cwd, env }),
      ownerOnlyFileModes: input.platform !== "win32",
      sendCommand: "npx -y ainecto@latest",
      interrupt: () => ({ signal: new AbortController().signal, dispose: () => undefined }),
      out: () => out,
    };
  }

  async function trackedRepo(): Promise<string> {
    const repo = join(dir, "repo");
    execFileSync("git", ["init", "-q", repo]);
    await writeFile(join(repo, ".env"), "A=1\n");
    execFileSync("git", ["-C", repo, "add", ".env"]);
    return repo;
  }

  const request = (d: SecretDeps, ...extra: string[]) => executeSecret(d, ["request", "--key", "PASS", "--into", ".env", ...extra]);

  it("1 refuses when Node stream tracing is on (it would print raw input bytes)", async () => {
    await expect(request(deps({ cwd: dir, envVars: { NODE_DEBUG: "fs,STR*" } }))).rejects.toMatchObject({ code: "SECRET_NODE_DEBUG" });
    expect(server.bodies).toEqual([]);
  });

  it.skipIf(process.platform === "linux")("2 finds a tracked file through a differently cased name (case-insensitive volume)", async () => {
    const repo = await trackedRepo();
    await expect(executeSecret(deps({ cwd: repo }), ["request", "--key", "PASS", "--into", ".ENV"])).rejects.toMatchObject({ code: "SECRET_TARGET_NOT_IGNORED" });
    expect(server.bodies).toEqual([]);
  });

  it("2 ignores inherited GIT_DIR / GIT_INDEX_FILE", async () => {
    const repo = await trackedRepo();
    const saved = { dir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = join(dir, "nowhere");
    process.env.GIT_INDEX_FILE = join(dir, "other-index");
    try {
      await expect(request(deps({ cwd: repo, envVars: { ...process.env } }))).rejects.toMatchObject({ code: "SECRET_TARGET_NOT_IGNORED" });
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved.dir;
      if (saved.index === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = saved.index;
    }
    expect(server.bodies).toEqual([]);
  });

  it("2 stops when git cannot tell (broken index)", async () => {
    const repo = await trackedRepo();
    await writeFile(join(repo, ".git", "index"), "garbage");
    await expect(request(deps({ cwd: repo }))).rejects.toMatchObject({ code: "SECRET_TARGET_NOT_IGNORED" });
    expect(server.bodies).toEqual([]);
  });

  it("2 git not installed and no .git above → outside a repository, writes", async () => {
    const noGit = join(dir, "empty-bin");
    await mkdir(noGit);
    const work = join(dir, "work");
    await mkdir(work);
    const receiver = deps({ cwd: work, envVars: { PATH: noGit } });
    const receiving = request(receiver);
    for (let i = 0; i < 200 && !server.hasWaiter; i += 1) await new Promise((done) => setTimeout(done, 10));
    expect(await executeSecret(deps({ cwd: work, envVars: { PASS: VALUE } }), ["send", "0f1e2d3c-4b5a-4968-8776-655443322110", "--from-env", "PASS"])).toBe(0);
    expect(await receiving).toBe(0);
    expect(readEnvValues(await readFile(join(work, ".env"), "utf8"), ["PASS"], ".env")).toEqual({ PASS: VALUE });
  });

  it("2 git not installed but a .git above → stops", async () => {
    const noGit = join(dir, "empty-bin");
    await mkdir(noGit);
    const work = join(dir, "repo-like", "sub");
    await mkdir(work, { recursive: true });
    await writeFile(join(dir, "repo-like", ".git"), "gitdir: /elsewhere\n");   // worktree·submodule 은 파일
    await expect(request(deps({ cwd: work, envVars: { PATH: noGit } })))
      .rejects.toMatchObject({ code: "SECRET_TARGET_NOT_IGNORED", message: expect.stringMatching(/\.git found/) });
    expect(server.bodies).toEqual([]);
  });

  it("3 refuses a file with a multi-line value before asking the server", async () => {
    await writeFile(join(dir, ".env"), 'NOTES="first\nPASS=inner\nlast"\nKEEP=1\n');
    await expect(request(deps({ cwd: dir }), "--overwrite")).rejects.toMatchObject({ code: "ENV_LINE_UNSUPPORTED" });
    expect(() => readEnvValues('NOTES="first\nPASS=inner\nlast"\n', ["PASS"], "f")).toThrow(expect.objectContaining({ code: "ENV_LINE_UNSUPPORTED" }));
    expect(server.bodies).toEqual([]);
  });

  it("4 refuses a file that is not UTF-8 and leaves its bytes alone", async () => {
    const bytes = Buffer.concat([Buffer.from("KEEP="), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]);
    await writeFile(join(dir, ".env"), bytes);
    await expect(request(deps({ cwd: dir }))).rejects.toMatchObject({ code: "ENV_NOT_UTF8" });
    expect(await readFile(join(dir, ".env"))).toEqual(bytes);
    expect(server.bodies).toEqual([]);
  });

  it("5 refuses a symbolic-link target", async () => {
    await writeFile(join(dir, "real.env"), "A=1\n");
    await symlink("real.env", join(dir, ".env"));
    await expect(request(deps({ cwd: dir }))).rejects.toMatchObject({ code: "SECRET_TARGET_LINK" });
    expect(server.bodies).toEqual([]);
  });

  it("7 does not claim 0600 on Windows", async () => {
    const receiver = deps({ cwd: dir, platform: "win32" });
    const receiving = request(receiver);
    for (let i = 0; i < 200 && !server.hasWaiter; i += 1) await new Promise((done) => setTimeout(done, 10));
    expect(await executeSecret(deps({ cwd: dir, envVars: { PASS: VALUE } }), ["send", "0f1e2d3c-4b5a-4968-8776-655443322110", "--from-env", "PASS"])).toBe(0);
    expect(await receiving).toBe(0);
    expect(receiver.out()).toContain("Received PASS from Ryan");
    expect(receiver.out()).not.toContain("0600");
  });
});

describe("secret relay CLI — review r2 P0", () => {
  let dir: string;
  let server: FakeSecretServer;
  const CODE = "0f1e2d3c-4b5a-4968-8776-655443322110";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ainecto-secret-r2-"));
    server = new FakeSecretServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    await rm(dir, { recursive: true, force: true });
  });

  function deps(input: { cwd: string; envVars?: NodeJS.ProcessEnv; stdin?: string; gitEnvs?: NodeJS.ProcessEnv[] }): SecretDeps & { out: () => string } {
    let out = "";
    const sink = { write: (text: string) => { out += text; return true; } } as unknown as NodeJS.WriteStream;
    return {
      io: { stdout: sink, stderr: sink, stdin: Readable.from(input.stdin === undefined ? [] : [Buffer.from(input.stdin, "utf8")]) as unknown as NodeJS.ReadStream },
      json: false,
      cwd: input.cwd,
      envVars: input.envVars ?? { PATH: process.env.PATH, HOME: process.env.HOME },
      relay: async () => createSecretRelay({
        endpoint: server.endpoint,
        tokenProvider: { getAccessToken: async () => "token", refreshAfterUnauthorized: async () => "token" },
        log: new DaemonLog<RemoteLogRecord>(join(dir, "remote.log"), join(dir, "remote.log.1")),
      }),
      runner: (cwd, env) => {
        input.gitEnvs?.push(env);
        return systemCommandRunner({ cwd, env });
      },
      ownerOnlyFileModes: true,
      sendCommand: "npx -y ainecto@latest",
      interrupt: () => ({ signal: new AbortController().signal, dispose: () => undefined }),
      out: () => out,
    };
  }

  const request = (d: SecretDeps, ...extra: string[]) => executeSecret(d, ["request", "--key", "PASS", "--into", ".env", ...extra]);

  async function waiting(): Promise<void> {
    for (let i = 0; i < 200 && !server.hasWaiter; i += 1) await new Promise((done) => setTimeout(done, 10));
    expect(server.hasWaiter).toBe(true);
  }

  async function repo(): Promise<string> {
    const root = join(dir, "repo");
    execFileSync("git", ["init", "-q", root]);
    await writeFile(join(root, ".env"), "A=1\n");
    execFileSync("git", ["-C", root, "add", ".env"]);
    return root;
  }

  it("1 refuses any NODE_DEBUG (child_process tracing prints the git child's environment)", async () => {
    const root = await repo();
    await expect(request(deps({ cwd: root, envVars: { PATH: process.env.PATH, NODE_DEBUG: "child_process" } })))
      .rejects.toMatchObject({ code: "SECRET_NODE_DEBUG" });
    expect(server.bodies).toEqual([]);
  });

  it("1 gives git only the minimal environment (no tokens)", async () => {
    const root = await repo();
    const gitEnvs: NodeJS.ProcessEnv[] = [];
    await expect(request(deps({ cwd: root, gitEnvs, envVars: { PATH: process.env.PATH, HOME: process.env.HOME, AINECTO_TOKEN: "tok-xyz", MY_SECRET: "v" } })))
      .rejects.toThrow();
    expect(gitEnvs.length).toBeGreaterThan(0);
    for (const env of gitEnvs) {
      expect(env).not.toHaveProperty("AINECTO_TOKEN");
      expect(env).not.toHaveProperty("MY_SECRET");
    }
  });

  it.skipIf(process.platform === "linux")("2 stops when only the index has .env and the target is spelled .ENV", async () => {
    const root = await repo();
    await rm(join(root, ".env"));
    await expect(executeSecret(deps({ cwd: root }), ["request", "--key", "PASS", "--into", ".ENV"])).rejects.toMatchObject({ code: "SECRET_TARGET_NOT_IGNORED" });
    expect(server.bodies).toEqual([]);
  });

  it("2 stops when git does not recognise the repository (.git/HEAD missing)", async () => {
    const root = await repo();
    await rm(join(root, ".git", "HEAD"));
    await expect(request(deps({ cwd: root }))).rejects.toMatchObject({ code: "SECRET_TARGET_NOT_IGNORED" });
    expect(server.bodies).toEqual([]);
  });

  it("2 writes inside a repository only when git ignores the file", async () => {
    const root = join(dir, "ignored");
    execFileSync("git", ["init", "-q", root]);
    await writeFile(join(root, ".gitignore"), ".env\n");
    const receiving = request(deps({ cwd: root }));
    await waiting();
    expect(await executeSecret(deps({ cwd: root, envVars: { PASS: VALUE } }), ["send", CODE, "--from-env", "PASS"])).toBe(0);
    expect(await receiving).toBe(0);
  });

  it("3 refuses a file with any line outside the one-line grammar (APP-NOTES multi-line)", async () => {
    const text = 'APP-NOTES="first\nPASS=inner\nlast"\nKEEP=1\n';
    await writeFile(join(dir, ".env"), text);
    await expect(request(deps({ cwd: dir }), "--overwrite")).rejects.toMatchObject({ code: "ENV_LINE_UNSUPPORTED" });
    expect(() => readEnvValues(text, ["PASS"], "f")).toThrow(expect.objectContaining({ code: "ENV_LINE_UNSUPPORTED" }));
    expect(() => readEnvValues('NOTES=prefix"first\nPASS=inner\nlast"\n', ["PASS"], "f")).toThrow(expect.objectContaining({ code: "ENV_LINE_UNSUPPORTED" }));
    expect(server.bodies).toEqual([]);
  });

  it("r3-4 send refuses a plain value ending in a backslash (it joins the next line in a shell)", async () => {
    const receiving = request(deps({ cwd: dir }));
    receiving.catch(() => undefined);
    await waiting();
    const senderDir = join(dir, "sender");
    await mkdir(senderDir);
    await writeFile(join(senderDir, ".env"), "NOTES=first\\\nPASS=inner\n");
    await expect(executeSecret(deps({ cwd: senderDir }), ["send", CODE, "--from-env-file", ".env"])).rejects.toMatchObject({ code: "ENV_LINE_UNSUPPORTED" });
    expect(server.bodies.some((body) => body.includes("ciphertext"))).toBe(false);
  });

  it("r3-4 request refuses a target whose plain value ends in a backslash", async () => {
    await writeFile(join(dir, ".env"), "NOTES=first\\\n");
    await expect(request(deps({ cwd: dir }))).rejects.toMatchObject({ code: "ENV_LINE_UNSUPPORTED" });
    expect(server.bodies).toEqual([]);
  });

  it("4 refuses a UTF-16LE file without BOM (NUL bytes) and leaves it alone", async () => {
    const bytes = Buffer.from("KEEP=1\r\nPASS=old\r\n", "utf16le");
    await writeFile(join(dir, ".env"), bytes);
    await expect(request(deps({ cwd: dir }))).rejects.toMatchObject({ code: "ENV_NOT_UTF8" });
    expect(await readFile(join(dir, ".env"))).toEqual(bytes);
    expect(server.bodies).toEqual([]);
  });

  it("5 keeps a leading U+FEFF in a stdin value and the target file's BOM", async () => {
    await writeFile(join(dir, ".env"), "\uFEFFKEEP=1\n");
    const receiving = request(deps({ cwd: dir }));
    await waiting();
    expect(await executeSecret(deps({ cwd: dir, stdin: `\uFEFF${VALUE}\n` }), ["send", CODE, "--from-stdin", "--key", "PASS"])).toBe(0);
    expect(await receiving).toBe(0);
    const written = await readFile(join(dir, ".env"), "utf8");
    expect(written.startsWith("\uFEFFKEEP=1\n")).toBe(true);
    expect(readEnvValues(written, ["PASS"], ".env")).toEqual({ PASS: `\uFEFF${VALUE}` });
  });
});

describe(".env rules", () => {
  it("6 keeps export when overwriting (and when folding duplicates)", () => {
    expect(mergeEnv("export PASS=old\nPASS=dup\n", { PASS: "new" }, { overwrite: true, label: "f" })).toBe("export PASS=new\n");
  });

  it("reads plain, quoted and export lines, and names only the line on a bad value", () => {
    expect(readEnvValues("export A=1\nB='x y'\nC=\"p$q\"\n", ["A", "B", "C"], "f")).toEqual({ A: "1", B: "x y", C: "p$q" });
    const bad = () => readEnvValues(`A=${VALUE}\n`, ["A"], "f");
    expect(bad).toThrow(/line 1/);
    expect(bad).not.toThrow(new RegExp(VALUE));
    expect(() => readEnvValues("A=1\nA=2\n", ["A"], "f")).toThrow(/lines 1 and 2/);
    expect(() => readEnvValues("A=1\n", ["A", "B"], "f")).toThrow(/B not found/);
  });

  it("writes the simplest form that reads back the same, and refuses what cannot", () => {
    for (const value of ["plain-1.2:3/4@5", "has space", "it's", "", "a$b"]) {
      expect(readEnvValues(envLine("K", value), ["K"], "f")).toEqual({ K: value });
    }
    expect(() => envLine("K", "two\nlines")).toThrow(/line break/);
    expect(() => envLine("K", `both'"`)).toThrow(/both quote kinds/);
    expect(mergeEnv("A=1\r\n", { B: "2" }, { overwrite: false, label: "f" })).toBe("A=1\r\nB=2\r\n");
  });
});

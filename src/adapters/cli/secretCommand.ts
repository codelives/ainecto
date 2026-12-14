import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { isNodeError, replacePrivateFile } from "../../core/fs/privateFiles";
import { PcCallError } from "../../core/http/pcHttp";
import { renderSuccess } from "../../core/output/render";
import { assertEnvWritable, decodeEnvBytes, ENV_KEY_PATTERN, envLine, mergeEnv, readEnvValues } from "../../core/secret/envFile";
import type { SecretRelay } from "../../core/secret/relay";
import { newReceiveKey, openSecret, sealSecret } from "../../core/secret/seal";
import type { CommandRunner } from "../../core/setup/commandRunner";
import type { CliIO } from "./ainectoCli";
import { CliCommandError } from "./errors";

/**
 * `ainecto secret request|send` — 비밀값 전달(메모리 방식 · Ryan 2026-12-14). 값은 사람 화면·AI 문맥·명령 인자를 한 번도 지나지 않는다.
 *   request  받는 사람: 임시 키를 만들고 서버에 요청(공개키 · 키 이름) → 코드를 알리고 기다린다(서버 TTL 10분) → 받아서 .env 에 바로 쓴다.
 *   send     보내는 사람: 코드로 요청을 보고 값을 파일·환경변수·stdin 에서만 읽어 받는 임시 키로 봉인해 올린다.
 * ★찍는 것: 코드 · 키 이름 · 경로 · 상대 이름 · 결과. 값·암호문은 stdout·stderr·오류·로그 어디에도 싣지 않는다.
 * ★모르는 인자는 되풀이해 찍지 않는다 — 실수로 친 값일 수 있다.
 * 진행 줄(코드·안내)은 stderr, 결과는 stdout(로그인 URL 과 같은 규칙 · --json 이면 JSON 한 줄).
 */
export interface SecretDeps {
  io: CliIO;
  json: boolean;
  cwd: string;
  envVars: NodeJS.ProcessEnv;
  relay: () => Promise<SecretRelay>;
  /** 외부 명령(git)의 단일 지점 — 그 폴더·그 환경(상속한 GIT_* 를 뺀 것)에서 돈다. */
  runner: (cwd: string, env: NodeJS.ProcessEnv) => CommandRunner;
  /** 0600 이 소유자 전용을 보장하는가(paths.ownerOnlyFileModes) — 아니면(Windows) «0600» 이라고 말하지 않는다(리뷰 r1 P0-7 · 한계). */
  ownerOnlyFileModes: boolean;
  /** 보내는 사람에게 알려 줄 명령의 앞부분(서버 선택 플래그 포함) — 예: `npx -y ainecto@latest --env dev`. */
  sendCommand: string;
  interrupt: () => { signal: AbortSignal; dispose: () => void };
}

const USAGE = [
  "Usage:",
  "  ainecto secret request --key NAME [--key NAME2 ...] --into <path/.env> [--overwrite]",
  "  ainecto secret send <code> --from-env-file <file>",
  "  ainecto secret send <code> --from-env NAME [--from-env NAME2 ...]",
  "  ainecto secret send <code> --from-stdin --key NAME",
].join("\n");

export const SECRET_HELP_LINES = [
  "  ainecto secret request --key NAME [--key ...] --into <path/.env> [--overwrite]   wait (10 min) for a value and write it straight into that .env",
  "  ainecto secret send <code> --from-env-file <file> | --from-env NAME | --from-stdin --key NAME   send values for a request (never as arguments)",
];

const CODE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface Flags {
  positionals: string[];
  keys: string[];
  into?: string;
  overwrite: boolean;
  envFile?: string;
  envNames: string[];
  stdin: boolean;
}

export async function executeSecret(deps: SecretDeps, argv: string[]): Promise<number> {
  assertNoStreamTrace(deps.envVars);
  const [sub, ...rest] = argv;
  if (sub === "request") return await request(deps, flagsOf(rest));
  if (sub === "send") return await send(deps, flagsOf(rest));
  throw usage();
}

async function request(deps: SecretDeps, flags: Flags): Promise<number> {
  if (flags.positionals.length > 0 || flags.keys.length === 0 || !flags.into || flags.envFile || flags.envNames.length > 0 || flags.stdin) throw usage();
  const keys = distinctKeys(flags.keys);
  const into = resolve(deps.cwd, flags.into);
  const label = into;
  await assertDirectory(dirname(into));
  await assertTarget(deps, into);
  assertEnvWritable(await readText(into), keys, { overwrite: flags.overwrite, label });

  const { key, publicKey } = await newReceiveKey();
  const relay = await deps.relay();
  const opened = await relay.request(publicKey, keys);
  const sendHint = `${deps.sendCommand} secret send ${opened.code} --from-env-file <path to your .env>`;
  deps.io.stderr.write(deps.json
    ? `${JSON.stringify({ event: "secret_request", code: opened.code, keys, into, expiresAt: opened.expiresAt, send: sendHint })}\n`
    : [`Secret request ${opened.code}`, `  keys: ${keys.join(", ")} -> ${into}`, `  expires: ${opened.expiresAt}`,
      "Ask the sender to run (values are read from a file, an env var or stdin — never typed or pasted):", `  ${sendHint}`,
      "Waiting for the value... (Ctrl+C stops waiting)", ""].join("\n"));

  const { signal, dispose } = deps.interrupt();
  try {
    for (;;) {
      const got = await relay.receive(opened.code, { holdMs: opened.pollHoldSeconds * 1000, signal });
      if (got.state === "WAITING") continue;
      const values = await openSecret({ code: opened.code, own: key, keys, sealed: got.sealed });
      // 기다리는 사이 바뀌었을 수 있다 — 쓰기 직전에 다시 본다.
      await assertTarget(deps, into);
      await replacePrivateFile(into, mergeEnv(await readText(into), values, { overwrite: flags.overwrite, label }));
      const windows = !deps.ownerOnlyFileModes;
      const data = { received: keys, from: got.senderName, into, mode: windows ? "folder default (Windows)" : "0600" };
      deps.io.stdout.write(deps.json ? renderSuccess(data, { json: true })
        : `Received ${keys.join(", ")} from ${got.senderName} and wrote them into ${into} `
          + `(${windows ? "on Windows its access follows the folder's permissions" : "0600"}).\n`);
      return 0;
    }
  } catch (error) {
    if (signal.aborted) throw new CliCommandError("SECRET_CANCELLED", "Stopped waiting. The request expires on AiNecto by itself.");
    if (error instanceof PcCallError && error.code === "SECRET_NOT_FOUND") {
      throw new CliCommandError("SECRET_EXPIRED", "The request expired (10 minutes) or was replaced before a value arrived. Run `ainecto secret request` again.");
    }
    throw error;
  } finally {
    dispose();
  }
}

async function send(deps: SecretDeps, flags: Flags): Promise<number> {
  const [code, ...extra] = flags.positionals;
  const sources = Number(flags.envFile !== undefined) + Number(flags.envNames.length > 0) + Number(flags.stdin);
  if (code === undefined || extra.length > 0 || sources !== 1 || flags.into || flags.overwrite) throw usage();
  if (!CODE_PATTERN.test(code)) throw new CliCommandError("USAGE", "The request code must look like 1f2e3d4c-…  (copy it from `ainecto secret request`).");
  if (flags.stdin && flags.keys.length !== 1) throw new CliCommandError("USAGE", "--from-stdin sends one value: add exactly one --key NAME.");

  const relay = await deps.relay();
  const found = await relay.lookup(code);
  const wanted = flags.stdin ? flags.keys : flags.envNames.length > 0 ? flags.envNames : flags.keys.length > 0 ? flags.keys : found.keys;
  if (!sameNames(wanted, found.keys)) {
    // 사용자가 친 이름은 되풀이하지 않는다 — 이름 꼴의 값을 잘못 넣었을 수 있다.
    throw new CliCommandError("SECRET_KEYS_MISMATCH", `This request asks for ${found.keys.join(", ")} — send exactly those names.`);
  }
  const values = await readValues(deps, flags, found.keys);
  for (const key of found.keys) envLine(key, values[key] ?? "");   // 받는 쪽이 한 줄로 못 쓰는 값은 보내기 전에 거절
  const sealed = await sealSecret({ code, receiverPublicKey: found.publicKey, keys: found.keys, values });
  await relay.send(code, sealed);
  const data = { sent: found.keys, to: found.requesterName, code };
  deps.io.stdout.write(deps.json ? renderSuccess(data, { json: true }) : `Sent ${found.keys.join(", ")} to ${found.requesterName} (request ${code}).\n`);
  return 0;
}

async function readValues(deps: SecretDeps, flags: Flags, keys: readonly string[]): Promise<Record<string, string>> {
  if (flags.envFile !== undefined) {
    const path = resolve(deps.cwd, flags.envFile);
    return readEnvValues(decodeEnvBytes(await readFile(path), path), keys, path);
  }
  if (flags.envNames.length > 0) {
    const unset = keys.filter((key) => deps.envVars[key] === undefined);
    if (unset.length > 0) throw new CliCommandError("SECRET_ENV_UNSET", `${unset.join(", ")} not set in this environment.`);
    return Object.fromEntries(keys.map((key) => [key, deps.envVars[key] ?? ""]));
  }
  // stdin — 사람이 치면(터미널) 화면에 남는다. 파이프만 받는다.
  if (deps.io.stdin.isTTY === true) {
    throw new CliCommandError("SECRET_STDIN_TTY", "--from-stdin reads a piped value only (for example `printenv NAME | ainecto secret send …`), not typing.");
  }
  const chunks: Buffer[] = [];
  for await (const chunk of deps.io.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  const raw = Buffer.concat(chunks);
  try {
    return { [keys[0] ?? ""]: decodeEnvBytes(raw, "stdin").replace(/\r?\n$/, "") };
  } finally {
    raw.fill(0);
    for (const chunk of chunks) chunk.fill(0);
  }
}

/**
 * 받을 .env 검사 — 요청 전과 쓰기 직전에 같은 판정.
 *   심볼릭 링크면 거절(rename 이 링크를 일반 파일로 바꿔 버린다 · 리뷰 r1 P0-5).
 *   git 이 추적하면 거절(값이 커밋되는 길). 판정은 실제 폴더(realpath)·실제 항목 이름(대소문자 무시 볼륨)으로, 상속한 GIT_* 없이.
 *   추적 안 함(1)·저장소 밖만 통과 — 그 밖(깨진 저장소 등 판정 불가)은 쓰기 전에 멈춘다(리뷰 r1 P0-2).
 *   git 미설치: 실제 폴더부터 위쪽 어디에도 `.git`(폴더 또는 파일)이 없으면 저장소 밖으로 보고 통과, 있으면 멈춘다(Ryan 12-14).
 */
async function assertTarget(deps: SecretDeps, path: string): Promise<void> {
  const info = await lstat(path).catch((error: unknown) => {
    if (isNodeError(error, "ENOENT")) return undefined;
    throw error;
  });
  if (info?.isSymbolicLink()) {
    throw new CliCommandError("SECRET_TARGET_LINK", `${path} is a symbolic link — write to the real file instead.`);
  }
  const dir = await realpath(dirname(path));
  const name = await entryName(dir, basename(path));
  const result = await deps.runner(dir, gitEnv(deps.envVars))("git", ["ls-files", "--error-unmatch", "--", name]);
  if (result.exitCode === 1) return;
  if (result.exitCode === 128 && /not a git repository \(or any/.test(result.stderr)) return;
  if (result.missing) {
    const repo = await gitMarkerAbove(dir);
    if (repo === undefined) return;
    throw new CliCommandError("SECRET_GIT_CHECK_FAILED", `git is not installed, but ${repo} (.git found) puts ${path} inside a git repository `
      + "— cannot tell whether it is tracked, so nothing was written.");
  }
  if (result.exitCode === 0) {
    throw new CliCommandError("SECRET_TARGET_TRACKED", `${path} is tracked by git — values written there would be committed. Use an untracked (ignored) file.`);
  }
  throw new CliCommandError("SECRET_GIT_CHECK_FAILED", `Could not tell whether ${path} is tracked by git (git exit ${result.exitCode}) — nothing was written.`);
}

/** dir 부터 위로 `.git`(폴더 또는 worktree·submodule 의 파일)이 있는 첫 경로 — 없으면 undefined. */
async function gitMarkerAbove(dir: string): Promise<string | undefined> {
  for (let current = dir; ; current = dirname(current)) {
    const marker = resolve(current, ".git");
    if (await lstat(marker).then(() => true, () => false)) return marker;
    if (dirname(current) === current) return undefined;
  }
}

/** 그 이름으로 열리는데 폴더 목록에 같은 철자가 없으면(대소문자 무시 볼륨) 목록의 실제 이름을 쓴다. */
async function entryName(dir: string, name: string): Promise<string> {
  const entries = await readdir(dir);
  if (entries.includes(name)) return name;
  const exists = await stat(resolve(dir, name)).then(() => true, () => false);
  const actual = exists ? entries.filter((entry) => entry.toLowerCase() === name.toLowerCase()) : [];
  return actual.length === 1 && actual[0] !== undefined ? actual[0] : name;
}

/** git 호출 환경 — 상속한 GIT_*(GIT_DIR·GIT_INDEX_FILE·GIT_WORK_TREE …)를 빼고, 판정에 쓰는 메시지를 영어로 고정. */
function gitEnv(envVars: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(envVars).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  return { ...env, LC_ALL: "C", LANGUAGE: "C" };
}

/**
 * Node 스트림 추적(NODE_DEBUG 에 stream·* 류)이 켜져 있으면 stdin 원문 바이트가 stderr 에 찍힌다 — 값을 읽기 전에 거절(리뷰 r1 P0-1).
 * Node debuglog 와 같은 규칙(쉼표 목록 · * 와일드카드 · 대소문자 무시).
 */
function assertNoStreamTrace(envVars: NodeJS.ProcessEnv): void {
  const traced = (envVars.NODE_DEBUG ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)
    .some((entry) => new RegExp(`^${entry.replace(/[|\\{}()[\]^$+?.]/g, "\\$&").replace(/\*/g, ".*")}$`, "i").test("stream"));
  if (traced) {
    throw new CliCommandError("SECRET_NODE_DEBUG", "NODE_DEBUG turns on stream tracing, which would print input bytes. Unset NODE_DEBUG and run again.");
  }
}

async function assertDirectory(path: string): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isDirectory()) throw new CliCommandError("SECRET_TARGET_DIR", `${path} is not an existing folder.`);
}

async function readText(path: string): Promise<string> {
  try {
    return decodeEnvBytes(await readFile(path), path);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return "";
    throw error;
  }
}

function flagsOf(argv: string[]): Flags {
  const flags: Flags = { positionals: [], keys: [], overwrite: false, envNames: [], stdin: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new CliCommandError("USAGE", `${arg} needs a value.\n${USAGE}`);
      index += 1;
      return next;
    };
    if (arg === "--key") flags.keys.push(keyName(value()));
    else if (arg === "--from-env") flags.envNames.push(keyName(value()));
    else if (arg === "--into") flags.into = value();
    else if (arg === "--from-env-file") flags.envFile = value();
    else if (arg === "--overwrite") flags.overwrite = true;
    else if (arg === "--from-stdin") flags.stdin = true;
    else if (arg.startsWith("--")) throw usage();
    else flags.positionals.push(arg);
  }
  return flags;
}

/** 이름 규칙 밖이면 거절 — ★받은 글은 찍지 않는다(이름 자리에 값을 넣는 실수). */
function keyName(name: string): string {
  if (!ENV_KEY_PATTERN.test(name)) throw new CliCommandError("USAGE", "A key must be a name like DB_PASSWORD (letters, digits, _; not starting with a digit).");
  return name;
}

function distinctKeys(keys: readonly string[]): string[] {
  return [...new Set(keys)];
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  return left.size === new Set(b).size && b.every((key) => left.has(key));
}

/** 사용법 오류 — 받은 인자는 되풀이하지 않는다. */
function usage(): CliCommandError {
  return new CliCommandError("USAGE", USAGE);
}

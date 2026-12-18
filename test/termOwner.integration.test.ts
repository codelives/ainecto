import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LONG, ok, pcBridgeSession, rig, ROOT, sessions, TSX, until, useTermRig } from "./termRig";
import { termRequest, type TermScope } from "../src/core/term/client";
import { termPaths } from "../src/core/term/paths";

/**
 * 소유자와 접근 경계(term 우편함 05a · 설계 4) — 진짜 CLI·바깥·holder·PTY. 웹 다리는 PC 연결(pc-bridge) 세션 안에서만 연결 주체를 등록하고(remote-link),
 * 그 표로 연 연결(remote-join)만 그 주체의 세션을 본다. 로컬 `term` 명령은 모두를 보고(local-join), 범위를 걸지 않은 연결(구판 CLI·구판 다리)은
 * 묶인 세션을 못 본다. 같은 PC 에서 계정이나 에이전트가 바뀌면 앞 주체의 세션은 목록·이름 접근·화면·끝 기록·우편 어디에도 없다.
 */
useTermRig();

const PC = "0b9a8c7d-1111-4222-8333-444455556666";
const ENDPOINT = "https://ainecto.test";
const owner = (userId: string, subject = "person") => ({ endpoint: ENDPOINT, userId, subject, pcId: PC });
const A = owner("user-a");
const B = owner("user-b");
const AGENT_X = owner("user-a", "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b");
const FIXTURE = join(ROOT, "test/fixtures/remoteLink.ts");

let links = 0;
/** PC 연결 세션 안에서 remote-link 한 번 — 결과(token 또는 error). */
async function link(who: ReturnType<typeof owner>): Promise<{ token?: string; error?: string }> {
  links += 1;
  const out = join(rig.home, `link-${links}.json`);
  await pcBridgeSession([process.execPath, "--import", TSX, `--conditions=${rig.marker}`, FIXTURE, out, JSON.stringify(who), `link-${links}`]);
  await until(() => existsSync(out), `remote-link ${links}`);
  await until(async () => !(await sessions()).some((session) => session.name === "ainecto-pc"), "pc fixture exited");
  return JSON.parse(readFileSync(out, "utf8")) as { token?: string; error?: string };
}

const remote = (token: string): TermScope => ({ kind: "remote", token });
async function request(body: Parameters<typeof termRequest>[1], scope?: TermScope): Promise<Record<string, unknown>> {
  const result = await termRequest(termPaths(rig.home), body, { start: false, ...(scope ? { scope } : {}) });
  if (!result.daemon) throw new Error("no daemon");
  return result.data as Record<string, unknown>;
}
async function refused(body: Parameters<typeof termRequest>[1], scope?: TermScope): Promise<string> {
  try {
    await request(body, scope);
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error(`${body.op} should be refused`);
}
type Row = { name: string; instance: string; owner?: unknown };
async function ls(scope?: TermScope): Promise<{ names: string[]; rows: Row[]; ended: Array<Row & { reason: string }> }> {
  const data = await request({ op: "ls" }, scope) as { sessions: Row[]; ended: Array<Row & { reason: string }> };
  const rows = data.sessions.filter((session) => session.name !== "ainecto-pc");
  return { names: rows.map((session) => session.name).sort(), rows, ended: data.ended.filter((record) => record.name !== "ainecto-pc") };
}

let counter = 0;
const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
/** 세션 안의 셸에서 `ainecto term mail …` 한 번(termMail.integration 과 같은 방식) — 실패면 오류 코드. */
async function mailInside(session: string, args: string[], body: string): Promise<string> {
  counter += 1;
  const file = (suffix: string): string => join(rig.home, `mail-${counter}.${suffix}`);
  writeFileSync(file("in"), body);
  const command = [process.execPath, ...rig.nodeArgs, "term", "mail", ...args, "--json"].map(quote).join(" ")
    + ` < ${quote(file("in"))} > ${quote(file("out"))} 2> ${quote(file("err"))}; echo $? > ${quote(file("tmp"))}; mv ${quote(file("tmp"))} ${quote(file("code"))}`;
  await ok("term", "send", session, "--", command);
  await ok("term", "key", session, "Enter");
  await until(() => existsSync(file("code")), `term mail in ${session}`);
  if (Number(readFileSync(file("code"), "utf8").trim()) === 0) return "stored";
  return (JSON.parse(readFileSync(file("err"), "utf8")) as { error: { code: string } }).error.code;
}

const VERIFIED = process.platform === "darwin" || process.platform === "linux";

describe.runIf(VERIFIED)("term 소유자 경계(05a)", () => {
  it("계정 A 가 웹으로 만든 세션 → 계정 B·같은 계정의 다른 에이전트·범위 없는 연결에는 목록·이름 접근·화면·끝 기록·우편 0건 · 로컬 명령과 A 는 그대로", async () => {
    await ok("term", "new", "a", "--", "/bin/sh");
    const first = await link(A);
    expect(first.token).toEqual(expect.any(String));
    const env = Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
    const made = await request({ op: "new", name: "w", cwd: rig.home, command: ["/bin/sh"], env, kind: "user" }, remote(first.token!));
    expect(made).toMatchObject({ name: "w", owner: A });
    const w = String(made.instance);

    // A 의 다리 — 자기 세션은 owner 와 함께, 일반 세션도 그대로
    const asA = await ls(remote(first.token!));
    expect(asA.names).toEqual(["a", "w"]);
    expect(asA.rows.find((row) => row.name === "a")).not.toHaveProperty("owner");
    // 로컬 명령(CLI) — 모두
    expect((await sessions()).map((session) => session.name)).toEqual(expect.arrayContaining(["a", "w"]));
    // 범위 없는 연결(구판 CLI 0.19.0·구판 다리) — 묶인 세션은 없다
    expect((await ls()).names).toEqual(["a"]);
    expect(await refused({ op: "read", name: "w", scrollback: false })).toBe("TERM_NO_SESSION");

    // 계정 전환 — 같은 PC 연결이 B 로 다시 등록한다
    const second = await link(B);
    const asB = remote(second.token!);
    expect((await ls(asB)).names).toEqual(["a"]);
    for (const body of [
      { op: "read", name: "w", scrollback: true, instance: w },
      { op: "send", name: "w", text: "echo leak", paste: false },
      { op: "key", name: "w", key: "Enter" },
      { op: "watch", name: "w" },
      { op: "set-size", name: "w", cols: 90, rows: 30 },
      { op: "label", name: "w", label: "stolen" },
      { op: "kill", name: "w", instance: w },
    ] as const) {
      expect({ op: body.op, code: await refused(body, asB) }).toEqual({ op: body.op, code: "TERM_NO_SESSION" });
    }
    // 앞 주체의 표는 더 이상 그 주체가 아니다(범위 없음과 같다)
    expect((await ls(remote(first.token!))).names).toEqual(["a"]);
    // 같은 계정의 다른 에이전트도 남이다
    const third = await link(AGENT_X);
    expect((await ls(remote(third.token!))).names).toEqual(["a"]);

    // 우편 — 묶인 세션과 일반 세션 사이는 번호 소모 없이 «받을 세션 없음»
    const shells = await sessions() as { name: string; instance?: string }[];
    const a = shells.find((session) => session.name === "a")!.instance!;
    expect(await mailInside("a", ["send", "--to", w, "--seq", "1", "--type", "report", "--stdin"], "섞임")).toBe("TERM_MAIL_NO_RECIPIENT");
    expect(await mailInside("w", ["send", "--to", a, "--seq", "1", "--type", "report", "--stdin"], "섞임")).toBe("TERM_MAIL_NO_RECIPIENT");
    expect(await mailInside("a", ["send", "--to", w, "--seq", "1", "--type", "report", "--stdin"], "다시")).toBe("TERM_MAIL_NO_RECIPIENT");

    // 끝 기록 — A 의 세션이 끝나면 그 기록은 A 의 것: 다른 주체·범위 없는 연결은 보지도 지우지도 못한다
    await ok("term", "kill", "w");
    const asX = remote(third.token!);
    expect((await ls(asX)).ended.map((record) => record.instance)).not.toContain(w);
    expect((await ls()).ended.map((record) => record.instance)).not.toContain(w);
    expect(await request({ op: "ended-ack", instances: [w] }, asX)).toEqual({ acked: 0 });
    expect(await request({ op: "ended-ack", instances: [w] })).toEqual({ acked: 0 });
    const back = await link(A);
    const again = await ls(remote(back.token!));
    expect(again.ended.find((record) => record.instance === w)).toMatchObject({ name: "w", reason: "killed", owner: A });
    expect(await request({ op: "ended-ack", instances: [w] }, remote(back.token!))).toEqual({ acked: 1 });
  }, LONG);

  it("remote-link 는 PC 연결 세션 안에서만 — 세션 밖·일반 세션의 요청은 거절 · 범위 없이 만든 세션은 묶이지 않는다", async () => {
    await ok("term", "new", "x", "--", "/bin/sh");
    expect(await refused({ op: "remote-link", owner: A, linkId: "outside" })).toBe("TERM_BAD_REQUEST");
    const token = randomUUID();
    const env = Object.fromEntries(Object.entries(rig.env).filter((e): e is [string, string] => typeof e[1] === "string"));
    // 아무도 등록하지 않은 표로 연 연결 = 범위 없음 — 만든 세션은 일반 세션
    const made = await request({ op: "new", name: "plain", cwd: rig.home, command: ["/bin/sh"], env, kind: "user" }, remote(token));
    expect(made).not.toHaveProperty("owner");
    expect((await ls()).names).toEqual(["plain", "x"]);
  }, LONG);
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerBrowserOnStart, type BrowserRegisterDeps, type PcDeps } from "../src/adapters/cli/pcCommand";
import { loadPcKeys, updatePcKeys, withBrowser } from "../src/core/pc/pcKeys";
import { PAIR_WAIT_MS, type PairTransport } from "../src/core/pc/pcPairing";
import { accountKey, normalizePcSettings, savePcSettings, withConsent } from "../src/core/pc/pcSettings";
import {
  assertCommitment,
  browserKeyIdOf,
  generateSigningJwk,
  macEquals,
  pairDoneInput,
  pairTranscript,
  publicJwkFromRaw,
  publicJwkOf,
  publicRawFromJwk,
  randomBytes,
  registerKeys,
  registerOfferMac,
  registerRevealMac,
  registerTag,
  verifyBytes,
} from "../src/core/term/e2e";

/**
 * 브라우저 자동 등록(auto-register-0.15.2 §1·§1-1·§4) — 조건 분기와 한 번의 성공. 중계는 가짜지만 브라우저는 «연 주소의 fragment» 에서 S 를 꺼내
 * 진짜 암호로 macB 를 달고 macP·done 을 검증한다. 파일은 임시 HOME 의 실제 pc.json·pc-keys.json.
 */
const ENDPOINT = "https://dev.ainecto.com/mcp";
const USER_ID = "5B1F2C9E-0A7D-4E63-8F41-9C2D7B6A3E10";
const KEY = accountKey(ENDPOINT, USER_ID);

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "autoreg-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const settingsPath = (): string => join(home, ".ainecto", "pc.json");
const keysPath = (): string => join(home, ".ainecto", "pc-keys.json");

async function approve(remoteTerminal = true): Promise<string> {
  const settings = withConsent(normalizePcSettings(undefined, "test-host"), KEY, remoteTerminal, new Date("2026-11-23T00:00:00Z"));
  await savePcSettings(settingsPath(), settings);
  return settings.pcId;
}

/** 연 주소를 받아 S 로 움직이는 브라우저 + 중계. */
function secretBrowser() {
  /** browserKey = 이 브라우저의 서명 키 — 처음 offer 때 만들고, 같은 브라우저가 다시 등록하는 시험은 미리 채운다. */
  const state: { url?: string; done: boolean; macP: boolean; browserKey?: Awaited<ReturnType<typeof generateSigningJwk>> } = { done: false, macP: false };
  let commit: Uint8Array | undefined;
  let pcPub: Uint8Array | undefined;
  let transcript: Uint8Array | undefined;
  let keys: Awaited<ReturnType<typeof registerKeys>> | undefined;
  let ownPub: Uint8Array | undefined;
  const nB = randomBytes(32);
  const transport: PairTransport = {
    async offer(sent) {
      commit = sent;
      const [version, , , s] = (state.url?.split("#")[1] ?? "").split(".");
      if (version !== "1" || !s) throw new Error("bad register url");
      keys = await registerKeys(new Uint8Array(Buffer.from(s, "base64url")));
      state.browserKey ??= await generateSigningJwk();
      ownPub = publicRawFromJwk(publicJwkOf(state.browserKey));
      const keyId = await browserKeyIdOf(ownPub);
      const name = "Chrome · macOS";
      const macB = await registerOfferMac(keys.browser, { userId: USER_ID.toLowerCase(), pcId: (state.url?.split("#")[1] ?? "").split(".")[1] ?? "",
        attemptId: "attempt-1", commit: sent, browserPublicRaw: ownPub, keyId, nB, name });
      return { keyId, publicRaw: ownPub, nB, name, macB, attemptId: "attempt-1" };
    },
    async reveal(pub, nP, _signal, macP) {
      await assertCommitment(commit!, pub, nP);
      pcPub = pub;
      const pcId = (state.url?.split("#")[1] ?? "").split(".")[1] ?? "";
      transcript = await pairTranscript({ userId: USER_ID.toLowerCase(), pcId, pcPublicRaw: pub, browserPublicRaw: ownPub!, nP, nB });
      state.macP = macP !== undefined && macEquals(macP, await registerRevealMac(keys!.pc, { transcript, attemptId: "attempt-1" }));
    },
    async done(signature) {
      state.done = state.macP && await verifyBytes(publicJwkFromRaw(pcPub!), signature, pairDoneInput(transcript!));
    },
    async abort() {},
  };
  return { transport, state };
}

/** answer = [y/N] 질문에 사람이 칠 한 줄(없으면 입력이 끝난 것 — 빈 답). */
function deps(over: Partial<PcDeps> = {}, register: Partial<BrowserRegisterDeps> = {}, answer?: string) {
  let out = "";
  let err = "";
  const opened: string[] = [];
  const notified: string[] = [];
  const browser = secretBrowser();
  const stdin = new PassThrough();
  if (answer === undefined) stdin.end();
  else stdin.end(`${answer}\n`);
  const value: Pick<PcDeps, "io" | "json" | "interactive" | "settingsPath" | "hostName" | "keysPath" | "endpoint" | "register"> = {
    io: {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: { write: (text: string) => { out += text; return true; } } as unknown as NodeJS.WriteStream,
      stderr: { write: (text: string) => { err += text; return true; } } as unknown as NodeJS.WriteStream,
    },
    json: false,
    interactive: true,
    settingsPath: settingsPath(),
    hostName: "test-host",
    keysPath: keysPath(),
    endpoint: ENDPOINT,
    register: {
      insideTermSession: false,
      overSsh: false,
      openBrowser: async (url) => { opened.push(url); browser.state.url = url; },
      transport: () => browser.transport,
      notifyPaired: async (item) => { notified.push(item.name); },
      waitMs: PAIR_WAIT_MS,
      interrupt: () => ({ signal: new AbortController().signal, dispose: () => undefined }),
      now: () => new Date("2026-11-23T09:00:00Z"),
      ...register,
    },
    ...over,
  };
  return { deps: value, out: () => out, err: () => err, opened, notified, browser };
}

describe("브라우저 자동 등록 — registerBrowserOnStart(§1-1 조건 넷 · §4)", () => {
  it("조건이 다 맞으면 api 등록 페이지(#1.<pcId>.<tag>.<S>)를 열고 secret 방식으로 등록 → 핀 1 · 알림 · 출력에 S 없음", async () => {
    const pcId = await approve();
    const run = deps();
    await registerBrowserOnStart(run.deps, { key: KEY, userId: USER_ID });
    expect(run.opened).toHaveLength(1);
    const url = run.opened[0] ?? "";
    expect(url).toMatch(new RegExp(`^https://dev\\.ainecto\\.com/api/v1/public/term-register#1\\.${pcId}\\.[A-Za-z0-9_-]{11}\\.[A-Za-z0-9_-]{43}$`));
    const [, , tag, s] = (url.split("#")[1] ?? "").split(".");
    expect(tag).toBe(await registerTag((await registerKeys(new Uint8Array(Buffer.from(s ?? "", "base64url")))).account, USER_ID.toLowerCase()));
    expect(run.browser.state.done).toBe(true);
    expect((await loadPcKeys(keysPath())).accounts[KEY]?.browsers.map((item) => item.name)).toEqual(["Chrome · macOS"]);
    expect(run.notified).toEqual(["Chrome · macOS"]);
    expect(run.err()).toContain("Finish in the browser that just opened (up to 5 min · Ctrl+C to skip)");
    expect(run.out()).toContain('Registered "Chrome · macOS"');
    expect(run.out() + run.err()).not.toContain(s);
  });

  it("비대화형(파이프·--json)이면 · 터미널 세션 안이면 · 원격이 꺼져 있으면 — 묻지도 등록하지도 않는다(등록 브라우저가 있어도)", async () => {
    await approve();
    const pcKey = await generateSigningJwk();
    const nothing = async (run: ReturnType<typeof deps>) => {
      await registerBrowserOnStart(run.deps, { key: KEY, userId: USER_ID });
      expect(run.opened).toEqual([]);
      expect(run.out() + run.err()).toBe("");
    };
    await nothing(deps({ interactive: false }));
    await nothing(deps({ json: true }));
    await nothing(deps({}, { insideTermSession: true }));
    await nothing(deps({ register: undefined }));
    await updatePcKeys(keysPath(), (keys) => withBrowser(keys, KEY, pcKey,
      { keyId: "c0495cf983e314e307b0406063614409", publicJwk: publicJwkOf(pcKey), name: "Safari · macOS", pairedAt: "2026-11-22T00:00:00Z" }));
    await nothing(deps({ interactive: false }));
    await nothing(deps({ json: true }));
    await nothing(deps({}, { insideTermSession: true }));
    await rm(keysPath());
    await approve(false);
    await nothing(deps());
  });

  // KAN-1738(Ryan 12-02 «다시 등록 길 열기») — 등록한 브라우저가 있어도 PC 앞(대화형·ssh 아님·세션 밖)이면 묻지 않고 자동 등록을 한 번 연다.
  //   전에는 «This PC trusts N browser…» 한 줄뿐이라, 그 등록 브라우저가 핀을 잃으면(저장소 지움·pcId 바뀜) 빠져나갈 길이 없었다.
  it("KAN-1738 — 다른 브라우저 등록이 있어도 PC 앞이면 묻지 않고 자동 등록을 연다 · 기존 등록은 그대로 둔다", async () => {
    const pcId = await approve();
    const pcKey = await generateSigningJwk();
    await updatePcKeys(keysPath(), (keys) => withBrowser(keys, KEY, pcKey,
      { keyId: "d0495cf983e314e307b0406063614409", publicJwk: publicJwkOf(pcKey), name: "Chrome · Windows", pairedAt: "2026-11-23T00:00:00Z" }));
    const run = deps();
    await registerBrowserOnStart(run.deps, { key: KEY, userId: USER_ID });
    expect(run.opened).toHaveLength(1);
    expect(run.opened[0]).toContain(`#1.${pcId}.`);
    expect(run.err()).not.toContain("trusts");
    expect(run.browser.state.done).toBe(true);
    const stored = (await loadPcKeys(keysPath())).accounts[KEY];
    expect(stored?.browsers.map((item) => item.name)).toEqual(["Chrome · Windows", "Chrome · macOS"]);
    expect(stored?.pcKey.d, "PC 키는 그대로 — 다른 브라우저의 핀이 깨지지 않는다").toBe(pcKey.d);
    expect(run.out()).toContain('Registered "Chrome · macOS"');
  });

  it("KAN-1738 — 이미 등록된 브라우저가 다시 등록하다 done 을 못 보내면 그 브라우저의 원래 등록을 되살린다(지우지 않는다)", async () => {
    await approve();
    const run = deps();
    await registerBrowserOnStart(run.deps, { key: KEY, userId: USER_ID });
    const first = (await loadPcKeys(keysPath())).accounts[KEY]?.browsers ?? [];
    expect(first).toHaveLength(1);
    const again = deps({}, { now: () => new Date("2026-12-02T09:00:00Z") });
    again.browser.state.browserKey = run.browser.state.browserKey; // 같은 브라우저(같은 키 → 같은 keyId)
    again.browser.transport.done = async () => { throw new Error("relay closed"); };
    await registerBrowserOnStart(again.deps, { key: KEY, userId: USER_ID });
    expect(again.opened).toHaveLength(1);
    expect((await loadPcKeys(keysPath())).accounts[KEY]?.browsers).toEqual(first);
  });

  // 리뷰 r1 P0-1 — A 가 브라우저를 연 뒤 B(같은 PC 의 다른 실행)가 같은 브라우저를 먼저 등록·완료하고, A 가 같은 키를 쓰고 done 에 실패하면
  //   A 는 자기가 덮어쓴 B 의 행으로 되돌린다(브라우저를 열기 전에 읽은 «없음»으로 되돌려 B 의 성공을 지우지 않는다).
  it("KAN-1738 — 다른 실행이 그사이 같은 브라우저 등록을 끝냈으면 이 시도의 done 실패가 그 등록을 지우지 않는다", async () => {
    await approve();
    const pcKey = await generateSigningJwk();
    await updatePcKeys(keysPath(), (keys) => withBrowser(keys, KEY, pcKey,
      { keyId: "d0495cf983e314e307b0406063614409", publicJwk: publicJwkOf(pcKey), name: "Chrome · Windows", pairedAt: "2026-11-23T00:00:00Z" }));
    const browserKey = await generateSigningJwk(); // 같은 브라우저(같은 키 → 같은 keyId)
    const a = deps({}, { now: () => new Date("2026-12-02T09:00:05Z") });
    const b = deps({}, { now: () => new Date("2026-12-02T09:00:01Z") });
    a.browser.state.browserKey = browserKey;
    b.browser.state.browserKey = browserKey;
    a.browser.transport.done = async () => { throw new Error("relay closed"); };
    const openA = a.deps.register!.openBrowser;
    a.deps.register!.openBrowser = async (url) => {
      await openA(url);
      await registerBrowserOnStart(b.deps, { key: KEY, userId: USER_ID }); // A 가 브라우저를 연 사이 B 가 끝난다
    };
    await registerBrowserOnStart(a.deps, { key: KEY, userId: USER_ID });
    expect(b.out()).toContain('Registered "Chrome · macOS"');
    expect(a.err()).toContain("did not get the confirmation (relay closed)");
    const stored = (await loadPcKeys(keysPath())).accounts[KEY];
    expect(stored?.browsers.map((item) => [item.name, item.pairedAt])).toEqual([
      ["Chrome · Windows", "2026-11-23T00:00:00Z"],
      ["Chrome · macOS", "2026-12-02T09:00:01.000Z"],
    ]);
    expect(stored?.pcKey.d).toBe(pcKey.d);
  });

  it("ssh 이거나 브라우저를 못 열면 — «PC 화면의 터미널에서 npx 다시» 한 줄만(pair 아님 · 종료 없음 · 던지지 않음)", async () => {
    await approve();
    const ssh = deps({}, { overSsh: true });
    await registerBrowserOnStart(ssh.deps, { key: KEY, userId: USER_ID });
    expect(ssh.opened).toEqual([]);
    expect(ssh.err()).toContain("Run `npx -y ainecto@latest` in a terminal on this PC's own screen");
    expect(ssh.err()).not.toContain("pair");
    // W49 — 등록한 브라우저가 있어도 ssh 면 같은 한 줄(KAN-1738 PC 앞 동작과 맞춤 — 그 브라우저가 핀을 잃어도 길이 보인다).
    const pcKey = await generateSigningJwk();
    await updatePcKeys(keysPath(), (keys) => withBrowser(keys, KEY, pcKey,
      { keyId: "e0495cf983e314e307b0406063614409", publicJwk: publicJwkOf(pcKey), name: "Safari · macOS", pairedAt: "2026-11-22T00:00:00Z" }));
    const sshAgain = deps({}, { overSsh: true });
    await registerBrowserOnStart(sshAgain.deps, { key: KEY, userId: USER_ID });
    expect(sshAgain.opened).toEqual([]);
    expect(sshAgain.err()).toContain("Run `npx -y ainecto@latest` in a terminal on this PC's own screen");
    expect(sshAgain.out()).toBe("");
    await rm(keysPath());
    const fail = deps({}, { openBrowser: async () => { throw new Error("no xdg-open"); } });
    await registerBrowserOnStart(fail.deps, { key: KEY, userId: USER_ID });
    expect(fail.err()).toContain("Run `npx -y ainecto@latest` in a terminal on this PC's own screen");
    expect((await loadPcKeys(keysPath())).accounts[KEY]?.browsers ?? []).toEqual([]);
  });

  it("done 을 못 보내면 핀을 거둔다 — 다음 `ainecto` 에서 다시 자동 등록된다", async () => {
    await approve();
    const run = deps();
    run.browser.transport.done = async () => { throw new Error("relay closed"); };
    await registerBrowserOnStart(run.deps, { key: KEY, userId: USER_ID });
    expect(run.err()).toContain("did not get the confirmation (relay closed)");
    expect((await loadPcKeys(keysPath())).accounts[KEY]?.browsers ?? []).toEqual([]);
    expect(run.notified).toEqual([]);
  });

  // W57(terminal-e2e impl-5 P2) — 다른 브라우저가 같은 이름이면 « (2)» 로 저장된다. 성공 안내·알림도 그 저장된 이름(브라우저가 낸 이름이 아니다).
  it("★W57 — 같은 이름의 다른 브라우저가 있으면 저장된 이름 «… (2)» 를 안내·알림에 쓴다", async () => {
    await approve();
    const pcKey = await generateSigningJwk();
    await updatePcKeys(keysPath(), (keys) => withBrowser(keys, KEY, pcKey,
      { keyId: "f0495cf983e314e307b0406063614409", publicJwk: publicJwkOf(pcKey), name: "Chrome · macOS", pairedAt: "2026-11-23T00:00:00Z" }));
    const run = deps();
    await registerBrowserOnStart(run.deps, { key: KEY, userId: USER_ID });
    expect((await loadPcKeys(keysPath())).accounts[KEY]?.browsers.map((item) => item.name)).toEqual(["Chrome · macOS", "Chrome · macOS (2)"]);
    expect(run.out()).toContain('Registered "Chrome · macOS (2)" with this PC.');
    expect(run.notified).toEqual(["Chrome · macOS (2)"]);
  });

  it("W57 비교 — 이름이 겹치지 않거나(운영판과 같은 입력) 같은 브라우저가 다시 등록하면 제 이름 그대로", async () => {
    await approve();
    const run = deps();
    await registerBrowserOnStart(run.deps, { key: KEY, userId: USER_ID });
    expect(run.out()).toContain('Registered "Chrome · macOS" with this PC.');
    expect(run.notified).toEqual(["Chrome · macOS"]);
    const again = deps({}, { now: () => new Date("2026-12-02T09:00:00Z") });
    again.browser.state.browserKey = run.browser.state.browserKey; // 같은 키 → 같은 keyId — 제 이름과는 겹치지 않는다
    await registerBrowserOnStart(again.deps, { key: KEY, userId: USER_ID });
    expect((await loadPcKeys(keysPath())).accounts[KEY]?.browsers.map((item) => item.name)).toEqual(["Chrome · macOS"]);
    expect(again.out()).toContain('Registered "Chrome · macOS" with this PC.');
    expect(again.notified).toEqual(["Chrome · macOS"]);
  });
});

import { FakeRemoteServer } from "./support/fakeRemoteServer";

/** 서버 대역이 진짜 서버와 같아야 하는 곳 — 끊긴 poll 은 자리를 비운다(api HeldResponses 의 release). */
describe("원격 터미널 서버 대역", () => {
  const fake = new FakeRemoteServer();
  beforeAll(() => fake.start());
  afterAll(() => fake.stop());

  const call = async (op: string, body: object, signal?: AbortSignal): Promise<Record<string, unknown>> =>
    await (await fetch(`${fake.endpoint}/term/pc/${op}`, { method: "POST", headers: { "X-Remote-Token": fake.linkToken }, body: JSON.stringify(body), signal })).json() as Record<string, unknown>;
  const polls = (): number => fake.ops().filter((op) => op === "poll").length;
  /** 붙잡힌 poll 하나를 만들고 끊는다. */
  async function cutPoll(cut: (stop: AbortController) => void): Promise<void> {
    await call("open", { remoteEnabled: true, sessions: [] });
    const [stop, before] = [new AbortController(), polls()];
    const held = call("poll", { linkId: fake.linkId }, stop.signal);
    held.catch(() => undefined);
    await vi.waitFor(() => expect(polls()).toBe(before + 1));
    cut(stop);
    await expect(held).rejects.toThrow();
  }

  it.each([["api 재시작", () => fake.restart()], ["PC 가 끊음", (stop: AbortController) => stop.abort()]] as const)(
    "끊긴 poll(%s)은 다음 링크의 항목을 가져가지 않는다 — 붙잡는 시간(1초)이 지난 뒤에도", async (_name, cut) => {
      await cutPoll(cut);
      await call("open", { remoteEnabled: true, sessions: [] });
      const item = { type: "watch", channels: [{ channelId: "c", session: "a" }] };
      fake.push(item);
      await new Promise((done) => setTimeout(done, 1_100));
      expect((await call("poll", { linkId: fake.linkId })).commands).toEqual([item]);
    });
});

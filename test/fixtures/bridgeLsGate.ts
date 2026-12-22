import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { TermClient } from "../../src/core/term/client";

/**
 * 시험 전용 — bridgeAt.ts 와 같은 다리(PC 연결 세션 안 · 같은 인자)에 «ls 답 늦추기»를 하나 더한다(검토 P0-1 재현).
 * 첫 인자 = 문 폴더. 그 안에 hold-ls 가 생긴 뒤 처음 받은 ls 답 하나를 release-ls 가 생길 때까지 다리에 넘기지 않는다(붙잡으면 held-ls 를 만든다).
 * 요청은 그때의 연결(범위)로 보내고 답만 늦춘다 — 다른 ls 는 그대로 지나간다.
 */
const gate = process.argv.splice(2, 1)[0]!;
const request = TermClient.prototype.request;
let armed = true;
TermClient.prototype.request = async function (this: TermClient, body) {
  const holding = body.op === "ls" && armed && existsSync(join(gate, "hold-ls"));
  if (holding) armed = false;
  const data = await request.call(this, body);
  if (holding) {
    writeFileSync(join(gate, "held-ls"), "");
    while (!existsSync(join(gate, "release-ls"))) await sleep(20);
  }
  return data;
};
await import("./bridgeAt");

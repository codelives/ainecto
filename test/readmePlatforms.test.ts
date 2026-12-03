import { readFileSync } from "node:fs";
import { join } from "node:path";

/** W60 — npm 페이지(README)의 term «Platforms» 줄은 정한 지원 범위(Windows 11 만 · 공개 문서 11-22)와 같다. */
describe("README Platforms", () => {
  it("Windows 는 11 만 — «Windows 10 version 1809» 를 말하지 않는다", () => {
    const line = readFileSync(join(__dirname, "..", "README.md"), "utf8").split("\n").find((text) => text.startsWith("- Platforms:"));
    expect(line).toBe("- Platforms: macOS; Linux with glibc on Node.js 20.8.0 or newer; Windows 11 on x64");
  });
});

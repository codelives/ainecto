import { codexSettingFrom } from "../src/core/term/codexSetting";

/**
 * Codex 사용자 developer_instructions 판정(term 우편함 07d · 설계 «6.1») — config/read 응답만 보고 정한다. 순수 함수.
 * 실측(codex-cli 0.178.0): 값이 없으면 칸이 null 로 온다 · 빈 문자열은 사용자가 정한 값 · 신뢰된 프로젝트 층도 반영 · 옛 profile 설정은 오류.
 */
describe("codexSettingFrom", () => {
  const read = (config: Record<string, unknown>) => ({ id: 2, result: { config, origins: {} } });

  it("칸이 있고 null 이면 없음 · 문자열(빈 문자열 포함)이면 있음", () => {
    expect(codexSettingFrom(read({ model: null, developer_instructions: null }))).toBe("absent");
    expect(codexSettingFrom(read({ developer_instructions: "USER-DEV" }))).toBe("present");
    expect(codexSettingFrom(read({ developer_instructions: "" }))).toBe("present");
  });

  it("칸이 안 보이거나·모양이 다르거나·오류면 판정 불가 — 보이지 않는 것만으로 없음으로 정하지 않는다", () => {
    expect(codexSettingFrom(read({ model: null }))).toBe("unknown");
    expect(codexSettingFrom(read({ developer_instructions: 3 }))).toBe("unknown");
    expect(codexSettingFrom({ id: 2, error: { code: -32603, message: "legacy profile" } })).toBe("unknown");
    expect(codexSettingFrom({ id: 2, result: null })).toBe("unknown");
    expect(codexSettingFrom(undefined)).toBe("unknown");
  });
});

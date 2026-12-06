import { describe, expect, it } from "vite-plus/test";
import { companyForOpenChat, nextCompanySelection } from "./companySelection";

const acme = { id: "acme", projectIds: ["p-acme"] };
const northwind = { id: "northwind", projectIds: ["p-northwind"] };
const companies = [acme, northwind];

describe("companyForOpenChat", () => {
  it("switches to the chat's company when another one is selected", () => {
    expect(companyForOpenChat(companies, northwind, "p-acme")).toBe("acme");
  });
  it("does nothing when the chat already belongs to the selected company", () => {
    expect(companyForOpenChat(companies, acme, "p-acme")).toBeNull();
  });
  it("does nothing when no chat is open", () => {
    expect(companyForOpenChat(companies, acme, undefined)).toBeNull();
  });
  it("never waits on a chat no company holds", () => {
    expect(companyForOpenChat(companies, acme, "p-gone")).toBeNull();
  });
});

describe("nextCompanySelection", () => {
  it("keeps this window's choice on the poll when another window saved a different one", () => {
    expect(nextCompanySelection(companies, "acme", "northwind", false)).toBe("acme");
  });
  it("takes the saved choice on first read and on this window's change", () => {
    expect(nextCompanySelection(companies, null, "northwind", true)).toBe("northwind");
    expect(nextCompanySelection(companies, "acme", "northwind", true)).toBe("northwind");
  });
  it("falls back past a saved choice that no longer exists", () => {
    expect(nextCompanySelection(companies, "acme", "company-old", true)).toBe("acme");
    expect(nextCompanySelection(companies, null, "company-old", true)).toBe("acme");
  });
  it("falls back to the first company when nothing chosen exists", () => {
    expect(nextCompanySelection(companies, "gone", null, false)).toBe("acme");
    expect(nextCompanySelection([], "gone", null, false)).toBeNull();
  });
});

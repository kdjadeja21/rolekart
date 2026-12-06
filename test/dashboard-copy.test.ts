import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatSearchLabel, formatSegmentKey, matchesEmptyCopy } from "../src/lib/labels.ts";

describe("formatSegmentKey", () => {
  it("turns a role|locations|stack key into a readable label", () => {
    expect(formatSegmentKey("internship|ahmedabad,remote|fullstack")).toBe(
      "Internship · Ahmedabad, Remote · Full-stack",
    );
  });
  it("uses role and stack labels and title-cases locations", () => {
    expect(formatSegmentKey("full_time|bengaluru,gandhinagar|backend")).toBe(
      "Full-time · Bengaluru, Gandhinagar · Backend",
    );
  });
  it("falls back without inventing structure for odd keys", () => {
    expect(formatSegmentKey("custom-group")).toBe("Custom-group");
  });
});

describe("formatSearchLabel", () => {
  it("lists formatted shared segments", () => {
    expect(formatSearchLabel("segment", ["internship|ahmedabad,remote|fullstack"])).toBe(
      "Shared: Internship · Ahmedabad, Remote · Full-stack",
    );
  });
  it("explains own search when there is no segment", () => {
    expect(formatSearchLabel("fallback_search", [])).toBe(
      "Own search (add skills to join a shared search)",
    );
  });
});

describe("matches empty copy", () => {
  it("tells the user they are caught up when Only new is on", () => {
    expect(matchesEmptyCopy(true)).toBe("You're all caught up. No new matches right now.");
  });
  it("prompts a first run when there are no matches at all", () => {
    expect(matchesEmptyCopy(false)).toBe(
      "No matches yet. Press Run now, or wait for the next overnight run.",
    );
  });
});

describe("match list rendering rules", () => {
  const src = readFileSync(new URL("../src/client/MatchList.tsx", import.meta.url), "utf8");
  it("does not show 'X: not found' when a company has no handle", () => {
    expect(src).not.toMatch(/X: not found/);
    expect(src).toMatch(/m\.company\.x_handle \?/);
  });
  it("uses the distinct Only-new empty copy", () => {
    expect(src).toMatch(/matchesEmptyCopy\(onlyNew\)/);
  });
});

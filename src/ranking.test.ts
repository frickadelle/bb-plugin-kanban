import { describe, expect, it } from "vitest";
import {
  compactRanks,
  needsRankCompaction,
  rankForInsert,
} from "./ranking";

describe("rankForInsert", () => {
  it("assigns the first rank in an empty lane", () => {
    expect(rankForInsert([], null)).toBe(1024);
  });

  it("places a card before the first card when there is room", () => {
    expect(rankForInsert([{ threadId: "a", rank: 1024 }], "a")).toBe(512);
  });

  it("places a card between neighboring ranks", () => {
    expect(
      rankForInsert(
        [
          { threadId: "a", rank: 1024 },
          { threadId: "b", rank: 2048 },
        ],
        "b",
      ),
    ).toBe(1536);
  });

  it("places a card after the last card when no target card is provided", () => {
    expect(
      rankForInsert(
        [
          { threadId: "a", rank: 1024 },
          { threadId: "b", rank: 2048 },
        ],
        null,
      ),
    ).toBe(3072);
  });
});

describe("compactRanks", () => {
  it("reassigns ranks in the current order using 1024 spacing", () => {
    expect(
      compactRanks([
        { threadId: "a", rank: 10 },
        { threadId: "b", rank: 11 },
      ]),
    ).toEqual([
      { threadId: "a", rank: 1024 },
      { threadId: "b", rank: 2048 },
    ]);
  });
});

describe("needsRankCompaction", () => {
  it("detects when there is no integer midpoint before a target card", () => {
    expect(
      needsRankCompaction(
        [
          { threadId: "a", rank: 1 },
          { threadId: "b", rank: 2 },
        ],
        "b",
      ),
    ).toBe(true);
  });

  it("does not request compaction when a midpoint exists", () => {
    expect(
      needsRankCompaction(
        [
          { threadId: "a", rank: 1024 },
          { threadId: "b", rank: 2048 },
        ],
        "b",
      ),
    ).toBe(false);
  });
});

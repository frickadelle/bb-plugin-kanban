import { describe, expect, it } from "vitest";
import { deriveAutomaticTransition, type AutomaticTransitionInput } from "./transitions";

describe("deriveAutomaticTransition", () => {
  it.each([
    [{ runtime: "active", pullRequest: "none" }, "working", "runtime"],
    [{ runtime: "failed", pullRequest: "open" }, "blocked", "runtime"],
    [{ runtime: "idle", pullRequest: "merged" }, "done", "pull_request"],
    [{ runtime: "idle", pullRequest: "open" }, "review", "pull_request"],
    [{ runtime: "idle", pullRequest: "draft" }, "review", "pull_request"],
    [{ runtime: "idle", pullRequest: "closed_unmerged" }, "blocked", "pull_request"],
    [{ runtime: "idle", pullRequest: "none" }, "waiting", "runtime"],
    [{ runtime: "created", pullRequest: "none" }, "queued", "runtime"],
  ] as const)("maps %o to %s", (input, status, source) => {
    expect(deriveAutomaticTransition(input)).toMatchObject({ status, source });
  });

  it("explains blocked idle threads when the pull request closed without merge", () => {
    expect(
      deriveAutomaticTransition({
        runtime: "idle",
        pullRequest: "closed_unmerged",
      }),
    ).toEqual({
      status: "blocked",
      source: "pull_request",
      reason: "Pull request closed without merge",
    });
  });

  it("does not move a card when pull-request data is stale", () => {
    const input = {
      runtime: "idle",
      pullRequest: "unavailable",
      currentStatus: "review",
    } satisfies AutomaticTransitionInput;

    expect(deriveAutomaticTransition(input)).toEqual({
      status: "review",
      source: "pull_request",
      reason: "Pull request data unavailable",
    });
  });

  it("preserves supplied status when pull-request data is unavailable during created runtime", () => {
    const input = {
      runtime: "created",
      pullRequest: "unavailable",
      currentStatus: "queued",
    } satisfies AutomaticTransitionInput;

    expect(deriveAutomaticTransition(input)).toEqual({
      status: "queued",
      source: "pull_request",
      reason: "Pull request data unavailable",
    });
  });

  it("still prioritizes active runtime over unavailable pull-request data", () => {
    const input = {
      runtime: "active",
      pullRequest: "unavailable",
      currentStatus: "review",
    } satisfies AutomaticTransitionInput;

    expect(deriveAutomaticTransition(input)).toEqual({
      status: "working",
      source: "runtime",
      reason: null,
    });
  });

  it("requires current status when pull-request data is unavailable", () => {
    // @ts-expect-error stale PR data must preserve an explicit current status
    deriveAutomaticTransition({
      runtime: "idle",
      pullRequest: "unavailable",
    });
  });
});

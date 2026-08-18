import type { Lane, PullRequestState, RuntimeState, Transition } from "./domain";

interface AutomaticTransitionBase {
  runtime: RuntimeState;
  pullRequest: PullRequestState;
}

export type AutomaticTransitionInput =
  | (AutomaticTransitionBase & {
      pullRequest: "unavailable";
      currentStatus: Lane;
    })
  | (AutomaticTransitionBase & {
      pullRequest: Exclude<PullRequestState, "unavailable">;
      currentStatus?: never;
    });

export function deriveAutomaticTransition(
  input: AutomaticTransitionInput,
): Transition {
  if (input.runtime === "active") {
    return { status: "working", source: "runtime", reason: null };
  }

  if (input.runtime === "failed") {
    return { status: "blocked", source: "runtime", reason: null };
  }

  if (input.pullRequest === "unavailable") {
    return {
      status: input.currentStatus,
      source: "pull_request",
      reason: "Pull request data unavailable",
    };
  }

  if (input.runtime === "idle") {
    if (input.pullRequest === "merged") {
      return { status: "done", source: "pull_request", reason: null };
    }

    if (input.pullRequest === "open" || input.pullRequest === "draft") {
      return { status: "review", source: "pull_request", reason: null };
    }

    if (input.pullRequest === "closed_unmerged") {
      return {
        status: "blocked",
        source: "pull_request",
        reason: "Pull request closed without merge",
      };
    }

    if (input.pullRequest === "none") {
      return { status: "waiting", source: "runtime", reason: null };
    }

  }

  if (input.runtime === "created" && input.pullRequest === "none") {
    return { status: "queued", source: "runtime", reason: null };
  }

  return { status: "waiting", source: "runtime", reason: null };
}

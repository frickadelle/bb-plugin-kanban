// @vitest-environment jsdom
import { installTestPluginRuntime, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BoardSnapshot, CardProjection } from "../domain";
import type { rpcContract } from "../rpc-contract";

const NOW = 1_726_389_600_000;
let KanbanPanel: typeof import("./kanban-panel").KanbanPanel;
let useBoard: typeof import("../hooks/use-board").useBoard;

installTestPluginRuntime();

beforeAll(async () => {
  ({ KanbanPanel } = await import("./kanban-panel"));
  ({ useBoard } = await import("../hooks/use-board"));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function makeCard(
  threadId: string,
  overrides: Partial<CardProjection> = {},
): CardProjection {
  return {
    threadId,
    projectId: overrides.projectId ?? "project-alpha",
    environmentId: overrides.environmentId ?? `env-${threadId}`,
    title: overrides.title ?? `Thread ${threadId}`,
    providerId: overrides.providerId ?? "openai",
    runtimeState: overrides.runtimeState ?? "idle",
    effectiveStatus: overrides.effectiveStatus ?? "waiting",
    transitionSource: overrides.transitionSource ?? "runtime",
    transitionReason: overrides.transitionReason ?? null,
    rank: overrides.rank ?? 1024,
    threadUpdatedAt: overrides.threadUpdatedAt ?? NOW - 60_000,
    pullRequest: overrides.pullRequest ?? null,
  };
}

function makeSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    revision: overrides.revision ?? 3,
    generatedAt: overrides.generatedAt ?? NOW,
    health: overrides.health ?? "fresh",
    projects: overrides.projects ?? [
      { id: "project-alpha", name: "Alpha" },
      { id: "project-beta", name: "Beta" },
    ],
    cards: overrides.cards ?? [
      makeCard("thread-working", {
        title: "Active run",
        effectiveStatus: "working",
        runtimeState: "active",
        rank: 1024,
      }),
      makeCard("thread-review", {
        title: "PR open",
        effectiveStatus: "review",
        rank: 2048,
        pullRequest: {
          environmentId: "env-thread-review",
          number: 42,
          title: "Improve review flow",
          url: "https://example.com/pr/42",
          state: "open",
          isDraft: false,
          health: "fresh",
          fetchedAt: NOW,
          lastError: null,
        },
      }),
      makeCard("thread-blocked", {
        title: "Needs credentials",
        effectiveStatus: "blocked",
        transitionReason: "Waiting for credentials",
        projectId: "project-beta",
        rank: 3072,
        pullRequest: {
          environmentId: "env-thread-blocked",
          number: 7,
          title: "Investigate auth flow",
          url: "https://example.com/pr/7",
          state: "unavailable",
          isDraft: false,
          health: "unavailable",
          fetchedAt: NOW - 120_000,
          lastError: "GitHub unavailable",
        },
      }),
      makeCard("thread-done", {
        title: "Merged cleanup",
        effectiveStatus: "done",
        rank: 4096,
        pullRequest: {
          environmentId: "env-thread-done",
          number: 99,
          title: "Cleanup",
          url: "https://example.com/pr/99",
          state: "merged",
          isDraft: false,
          health: "stale",
          fetchedAt: NOW - 600_000,
          lastError: "Reconnect pending",
        },
      }),
    ],
  };
}

function renderPanel(options?: {
  snapshot?: BoardSnapshot;
  getBoard?: (input: unknown) => Promise<BoardSnapshot> | BoardSnapshot;
  moveCard?: (input: {
    threadId: string;
    status: CardProjection["effectiveStatus"];
    beforeThreadId?: string | null;
  }) => Promise<{ revision: number }>;
  refreshBoard?: () => Promise<{ revision: number }>;
  realtimeConnectionState?: "connecting" | "connected" | "reconnecting";
}) {
  return renderSlot<{ subPath: string }, typeof rpcContract>(
    { component: KanbanPanel },
    { subPath: "" },
    {
      rpc: {
        getBoard: options?.getBoard ?? (() => options?.snapshot ?? makeSnapshot()),
        moveCard: options?.moveCard ?? (async () => ({ revision: 4 })),
        refreshBoard: options?.refreshBoard ?? (async () => ({ revision: 4 })),
      },
      realtimeConnectionState: options?.realtimeConnectionState,
    },
  );
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

function UseBoardHarness() {
  const { snapshot, moveCard, refresh, error, loading } = useBoard({});

  return (
    <div>
      <div>{snapshot?.revision ?? "no-revision"}</div>
      <div>{snapshot?.cards[0]?.title ?? "no-title"}</div>
      <div>{snapshot?.cards[0]?.effectiveStatus ?? "no-status"}</div>
      <div>{snapshot?.cards[0]?.transitionSource ?? "no-source"}</div>
      <div>{snapshot?.cards[0]?.transitionReason ?? "no-reason"}</div>
      <div>{snapshot?.cards[0]?.rank ?? "no-rank"}</div>
      <div>{error ?? "no-error"}</div>
      <div>{loading ? "loading" : "idle"}</div>
      <button
        type="button"
        onClick={() => {
          void moveCard("thread-1", "done").catch(() => undefined);
        }}
      >
        Trigger move
      </button>
      <button
        type="button"
        onClick={() => {
          void refresh();
        }}
      >
        Trigger refresh
      </button>
    </div>
  );
}

describe("KanbanPanel", () => {
  it("shows a loading state before the first snapshot arrives", () => {
    const slot = renderPanel({
      getBoard: () => new Promise(() => undefined),
    });

    expect(slot.getByText("Loading board")).toBeTruthy();
  });

  it("shows a retryable error state when loading fails", async () => {
    const slot = renderPanel({
      getBoard: async () => {
        throw new Error("RPC unavailable");
      },
    });

    await slot.findByText("Unable to load the board");
    expect(slot.getByRole("button", { name: "Retry" }).hasAttribute("disabled")).toBe(false);
  });

  it("renders the degraded health badge and freshness copy", async () => {
    const slot = renderPanel({
      snapshot: makeSnapshot({ health: "unavailable" }),
    });

    await slot.findByText("PR data degraded");
    expect(slot.getByText(/Snapshot updated/)).toBeTruthy();
  });

  it("passes project, attention, and query filters through rpc", async () => {
    const user = userEvent.setup();
    const getBoard = vi
      .fn()
      .mockImplementation(async (input?: { query?: string }) => {
        if (input?.query === "claude") {
          return makeSnapshot({
            cards: [
              makeCard("thread-claude", {
                title: "Claude provider match",
                providerId: "claude",
                effectiveStatus: "working",
                runtimeState: "active",
              }),
            ],
          });
        }

        return makeSnapshot();
      });
    const slot = renderPanel({ getBoard });

    await slot.findByText("Active run");
    await user.selectOptions(slot.getByRole("combobox", { name: "Project" }), "project-beta");
    await user.click(slot.getByRole("button", { name: "Needs attention" }));
    await user.clear(slot.getByRole("textbox", { name: "Search threads" }));
    await user.type(slot.getByRole("textbox", { name: "Search threads" }), "claude");

    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenLastCalledWith({
        projectId: "project-beta",
        attentionOnly: true,
        query: "claude",
      });
    });

    await slot.findByText("Claude provider match");
  });

  it("renders lane counts for the wide board", async () => {
    const slot = renderPanel();

    await slot.findByText("Queued");
    expect(slot.getByText("Working")).toBeTruthy();
    expect(slot.getByText("Review")).toBeTruthy();
    expect(slot.getByText("Blocked")).toBeTruthy();
    expect(slot.getByText("Done")).toBeTruthy();
    expect(slot.getAllByText("1")).not.toHaveLength(0);
  });

  it("renders project names from snapshot metadata instead of raw project ids", async () => {
    const slot = renderPanel({
      snapshot: makeSnapshot({
        cards: [
          makeCard("thread-project-name", {
            title: "Named project card",
            projectId: "project-alpha",
            effectiveStatus: "working",
          }),
        ],
      }),
    });

    await slot.findByText("Named project card");
    expect(within(slot.getByRole("region", { name: "Kanban board" })).getByText("Alpha")).toBeTruthy();
    expect(slot.queryByText("project-alpha")).toBeNull();
  });

  it("switches compact lane selection when the viewport is narrow", async () => {
    vi.stubGlobal("matchMedia", vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("max-width"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })));

    const user = userEvent.setup();
    const slot = renderPanel();

    await slot.findByRole("tab", { name: "Working 1" });
    const workingTab = slot.getByRole("tab", { name: "Working 1" });
    const waitingTab = slot.getByRole("tab", { name: "Waiting 0" });
    const reviewTab = slot.getByRole("tab", { name: "Review 1" });

    expect(workingTab.getAttribute("aria-selected")).toBe("true");
    expect(workingTab.getAttribute("tabindex")).toBe("0");
    expect(waitingTab.getAttribute("tabindex")).toBe("-1");
    expect(workingTab.getAttribute("aria-controls")).toBeTruthy();
    expect(waitingTab.hasAttribute("aria-controls")).toBe(false);

    workingTab.focus();
    await user.keyboard("{ArrowRight}");

    expect(waitingTab.getAttribute("aria-selected")).toBe("true");
    expect(waitingTab.getAttribute("tabindex")).toBe("0");
    expect(waitingTab.getAttribute("aria-controls")).toBeTruthy();
    expect(workingTab.hasAttribute("aria-controls")).toBe(false);

    await user.click(reviewTab);
    expect(slot.getByText("PR open")).toBeTruthy();
    expect(slot.queryByText("Active run")).toBeNull();
    expect(slot.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(reviewTab.id);
  });

  it("refetches after reconnecting back to connected", async () => {
    const getBoard = vi
      .fn()
      .mockResolvedValue(makeSnapshot({ revision: 1 }))
      .mockResolvedValueOnce(makeSnapshot({ revision: 1 }))
      .mockResolvedValueOnce(makeSnapshot({ revision: 2 }));
    const slot = renderPanel({
      getBoard,
      realtimeConnectionState: "reconnecting",
    });

    await slot.findByText("Reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");

    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenCalledTimes(2);
    });
  });

  it("refetches only on newer board revisions", async () => {
    const getBoard = vi
      .fn()
      .mockResolvedValue(makeSnapshot({ revision: 5 }))
      .mockResolvedValueOnce(makeSnapshot({ revision: 5 }))
      .mockResolvedValueOnce(makeSnapshot({ revision: 6 }));
    const slot = renderPanel({ getBoard });

    await slot.findByText("Active run");
    await slot.behavior.emitRealtime("board.changed", { revision: 5 });
    await slot.behavior.emitRealtime("board.changed", { revision: 6 });

    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenCalledTimes(2);
    });
  });

  it("opens threads and PRs without triggering movement RPCs", async () => {
    const user = userEvent.setup();
    const moveCard = vi.fn().mockResolvedValue({ revision: 4 });
    const slot = renderPanel({ moveCard });

    await slot.findByText("Active run");
    await user.click(slot.getByRole("button", { name: "Open thread Active run" }));
    await user.click(slot.getByRole("link", { name: "PR #42" }));

    expect(slot.inspection.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thread-working",
    });
    expect(slot.inspection.navigateCalls).toHaveLength(1);
    expect(moveCard).toHaveBeenCalledTimes(0);
  });

  it("distinguishes no PR, unavailable PR, and stale PR states", async () => {
    const slot = renderPanel();

    await slot.findByText("Active run");
    expect(slot.getAllByText("No PR").length).toBeGreaterThan(0);
    expect(slot.getByText("PR unavailable")).toBeTruthy();
    expect(slot.getByText("Stale PR #99")).toBeTruthy();
  });

  it("renders No PR when a snapshot carries an explicit absent PR state", async () => {
    const slot = renderPanel({
      snapshot: makeSnapshot({
        cards: [
          makeCard("thread-none", {
            title: "No request yet",
            pullRequest: {
              environmentId: "env-none",
              number: null,
              title: null,
              url: null,
              state: "none",
              isDraft: false,
              health: "fresh",
              fetchedAt: NOW,
              lastError: null,
            },
          }),
        ],
      }),
    });

    await slot.findByText("No request yet");
    expect(slot.getByText("No PR")).toBeTruthy();
    expect(slot.queryByText(/^PR$/)).toBeNull();
  });

  it("shows a compact empty state when no cards match", async () => {
    const slot = renderPanel({
      snapshot: makeSnapshot({ cards: [] }),
    });

    await slot.findByText("No cards match these filters");
  });

  it("does not roll back over a newer snapshot when optimistic move fails", async () => {
    const moveDeferred = createDeferred<{ revision: number }>();
    const refreshDeferred = createDeferred<BoardSnapshot>();
    const getBoard = vi
      .fn()
      .mockResolvedValueOnce(
        makeSnapshot({
          revision: 1,
          cards: [
            makeCard("thread-1", {
              title: "Initial board",
              effectiveStatus: "waiting",
            }),
          ],
        }),
      )
      .mockImplementationOnce(() => refreshDeferred.promise);

    const slot = renderSlot<{}, typeof rpcContract>(
      { component: UseBoardHarness },
      {},
      {
        rpc: {
          getBoard,
          moveCard: () => moveDeferred.promise,
          refreshBoard: async () => ({ revision: 2 }),
        },
      },
    );

    await slot.findByText("Initial board");
    await userEvent.setup().click(slot.getByRole("button", { name: "Trigger move" }));
    await slot.findByText("done");

    await slot.behavior.emitRealtime("board.changed", { revision: 2 });
    refreshDeferred.resolve(
      makeSnapshot({
        revision: 2,
        cards: [
          makeCard("thread-1", {
            title: "Fresh realtime board",
            effectiveStatus: "review",
          }),
        ],
      }),
    );
    await slot.findByText("Fresh realtime board");
    await slot.findByText("review");

    moveDeferred.reject(new Error("move failed"));

    await vi.waitFor(() => {
      expect(slot.getByText("Fresh realtime board")).toBeTruthy();
      expect(slot.getByText("review")).toBeTruthy();
    });
  });

  it("refetches authoritative board data after move success and ignores stale move fetches", async () => {
    const moveDeferred = createDeferred<{ revision: number }>();
    const moveFetchDeferred = createDeferred<BoardSnapshot>();
    const realtimeFetchDeferred = createDeferred<BoardSnapshot>();
    const getBoard = vi
      .fn()
      .mockResolvedValueOnce(
        makeSnapshot({
          revision: 1,
          cards: [
            makeCard("thread-1", {
              title: "Initial board",
              effectiveStatus: "waiting",
              transitionSource: "runtime",
              transitionReason: null,
              rank: 1024,
            }),
          ],
        }),
      )
      .mockImplementationOnce(() => moveFetchDeferred.promise)
      .mockImplementationOnce(() => realtimeFetchDeferred.promise);

    const slot = renderSlot<{}, typeof rpcContract>(
      { component: UseBoardHarness },
      {},
      {
        rpc: {
          getBoard,
          moveCard: () => moveDeferred.promise,
          refreshBoard: async () => ({ revision: 2 }),
        },
      },
    );

    await slot.findByText("Initial board");
    await userEvent.setup().click(slot.getByRole("button", { name: "Trigger move" }));
    await slot.findByText("done");
    await slot.findByText("human");

    moveDeferred.resolve({ revision: 2 });
    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenCalledTimes(2);
    });

    await slot.behavior.emitRealtime("board.changed", { revision: 2 });
    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenCalledTimes(3);
    });

    realtimeFetchDeferred.resolve(
      makeSnapshot({
        revision: 2,
        cards: [
          makeCard("thread-1", {
            title: "Authoritative board",
            effectiveStatus: "review",
            transitionSource: "pull_request",
            transitionReason: "Pull request closed without merge",
            rank: 4096,
          }),
        ],
      }),
    );
    await slot.findByText("Authoritative board");
    await slot.findByText("pull_request");
    await slot.findByText("Pull request closed without merge");
    await slot.findByText("4096");

    moveFetchDeferred.resolve(
      makeSnapshot({
        revision: 2,
        cards: [
          makeCard("thread-1", {
            title: "Stale move fetch",
            effectiveStatus: "done",
            transitionSource: "human",
            transitionReason: null,
            rank: 2048,
          }),
        ],
      }),
    );

    await vi.waitFor(() => {
      expect(slot.getByText("Authoritative board")).toBeTruthy();
      expect(slot.queryByText("Stale move fetch")).toBeNull();
    });
  });

  it("uses refreshBoard only for manual refresh and coalesces repeated refresh clicks", async () => {
    const user = userEvent.setup();
    const refreshDeferred = createDeferred<{ revision: number }>();
    const getBoard = vi
      .fn()
      .mockResolvedValueOnce(makeSnapshot({ revision: 1 }))
      .mockResolvedValueOnce(makeSnapshot({ revision: 2 }));
    const refreshBoard = vi
      .fn()
      .mockImplementation(() => refreshDeferred.promise);
    const slot = renderPanel({ getBoard, refreshBoard });

    await slot.findByText("Active run");
    await user.click(slot.getByRole("button", { name: "Refresh" }));
    await vi.waitFor(() => {
      expect(slot.getByRole("button", { name: "Refreshing…" })).toBeTruthy();
    });
    await user.click(slot.getByRole("button", { name: "Refreshing…" }));

    expect(refreshBoard).toHaveBeenCalledTimes(1);
    expect(getBoard).toHaveBeenCalledTimes(1);

    refreshDeferred.resolve({ revision: 2 });

    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenCalledTimes(2);
    });
    expect(refreshBoard.mock.invocationCallOrder[0]).toBeLessThan(getBoard.mock.invocationCallOrder[1]!);
  });

  it("keeps the current snapshot visible when a manual refresh fetch fails", async () => {
    const user = userEvent.setup();
    const getBoard = vi
      .fn()
      .mockResolvedValueOnce(
        makeSnapshot({
          revision: 1,
          cards: [makeCard("thread-1", { title: "Stable board", effectiveStatus: "review" })],
        }),
      )
      .mockRejectedValueOnce(new Error("refresh fetch failed"));
    const refreshBoard = vi.fn().mockResolvedValue({ revision: 2 });
    const slot = renderPanel({ getBoard, refreshBoard });

    await slot.findByText("Stable board");
    await user.click(slot.getByRole("button", { name: "Refresh" }));

    await slot.findByText("Stable board");
    await slot.findByText("refresh fetch failed");
    expect(slot.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(slot.getByRole("button", { name: "Refresh" })).toBeTruthy();
  });

  it("uses the latest filters for authoritative post-move fetches", async () => {
    const user = userEvent.setup();
    const getBoard = vi.fn().mockImplementation(async (input?: {
      projectId?: string;
      attentionOnly?: boolean;
      query?: string;
    }) => {
      if (input?.projectId === "project-beta" && input?.attentionOnly && input?.query === "beta") {
        return makeSnapshot({
          revision: 3,
          cards: [
            makeCard("thread-beta", {
              projectId: "project-beta",
              title: "Beta authoritative board",
              effectiveStatus: "review",
              transitionSource: "pull_request",
              transitionReason: "Pull request closed without merge",
              rank: 4096,
            }),
          ],
        });
      }

      return makeSnapshot({
        revision: 1,
        cards: [
          makeCard("thread-working", {
            title: "Alpha old filter card",
            projectId: "project-alpha",
            effectiveStatus: "working",
          }),
        ],
      });
    });
    const moveCard = vi.fn().mockResolvedValue({ revision: 2 });
    const slot = renderPanel({ getBoard, moveCard });

    await slot.findByText("Alpha old filter card");
    await user.selectOptions(slot.getByRole("combobox", { name: "Project" }), "project-beta");
    await user.click(slot.getByRole("button", { name: "Needs attention" }));
    await user.clear(slot.getByRole("textbox", { name: "Search threads" }));
    await user.type(slot.getByRole("textbox", { name: "Search threads" }), "beta");

    await slot.findByText("Beta authoritative board");
    await user.click(slot.getByRole("button", { name: "Move right Beta authoritative board" }));

    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenLastCalledWith({
        projectId: "project-beta",
        attentionOnly: true,
        query: "beta",
      });
    });
    expect(slot.getByText("Beta authoritative board")).toBeTruthy();
    expect(slot.queryByText("Alpha old filter card")).toBeNull();
  });

  it("ignores equal self-echoed board.changed revisions during manual refresh", async () => {
    const user = userEvent.setup();
    const refreshDeferred = createDeferred<{ revision: number }>();
    const finalFetchDeferred = createDeferred<BoardSnapshot>();
    const getBoard = vi
      .fn()
      .mockResolvedValueOnce(makeSnapshot({ revision: 1 }))
      .mockImplementationOnce(() => finalFetchDeferred.promise);
    const refreshBoard = vi.fn().mockImplementation(() => refreshDeferred.promise);
    const slot = renderPanel({ getBoard, refreshBoard });

    await slot.findByText("Active run");
    await user.click(slot.getByRole("button", { name: "Refresh" }));

    refreshDeferred.resolve({ revision: 2 });
    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenCalledTimes(2);
    });

    await slot.behavior.emitRealtime("board.changed", { revision: 2 });
    expect(getBoard).toHaveBeenCalledTimes(2);

    finalFetchDeferred.resolve(
      makeSnapshot({
        revision: 2,
        cards: [makeCard("thread-working", { title: "Refreshed board", effectiveStatus: "working" })],
      }),
    );

    await slot.findByText("Refreshed board");
    expect(getBoard).toHaveBeenCalledTimes(2);
  });

  it("buffers newer board.changed revisions during manual refresh and performs one follow-up fetch", async () => {
    const user = userEvent.setup();
    const refreshDeferred = createDeferred<{ revision: number }>();
    const firstFetchDeferred = createDeferred<BoardSnapshot>();
    const followUpFetchDeferred = createDeferred<BoardSnapshot>();
    const getBoard = vi
      .fn()
      .mockResolvedValueOnce(makeSnapshot({ revision: 1 }))
      .mockImplementationOnce(() => firstFetchDeferred.promise)
      .mockImplementationOnce(() => followUpFetchDeferred.promise);
    const refreshBoard = vi.fn().mockImplementation(() => refreshDeferred.promise);
    const slot = renderPanel({ getBoard, refreshBoard });

    await slot.findByText("Active run");
    await user.click(slot.getByRole("button", { name: "Refresh" }));

    refreshDeferred.resolve({ revision: 2 });
    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenCalledTimes(2);
    });

    await slot.behavior.emitRealtime("board.changed", { revision: 3 });
    expect(getBoard).toHaveBeenCalledTimes(2);

    firstFetchDeferred.resolve(
      makeSnapshot({
        revision: 2,
        cards: [makeCard("thread-working", { title: "Refresh snapshot", effectiveStatus: "working" })],
      }),
    );

    await vi.waitFor(() => {
      expect(getBoard).toHaveBeenCalledTimes(3);
    });

    followUpFetchDeferred.resolve(
      makeSnapshot({
        revision: 3,
        cards: [makeCard("thread-working", { title: "Buffered follow-up snapshot", effectiveStatus: "working" })],
      }),
    );

    await slot.findByText("Buffered follow-up snapshot");
    expect(getBoard).toHaveBeenCalledTimes(3);
  });
});

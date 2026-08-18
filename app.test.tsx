// @vitest-environment jsdom
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, it, vi } from "vitest";
import type { BoardSnapshot } from "./src/domain";
import type { rpcContract } from "./src/rpc-contract";

const NOW = 1_726_389_600_000;

function makeSnapshot(overrides: Partial<BoardSnapshot> = {}): BoardSnapshot {
  return {
    revision: overrides.revision ?? 7,
    generatedAt: overrides.generatedAt ?? NOW,
    health: overrides.health ?? "fresh",
    projects: overrides.projects ?? [
      { id: "project-alpha", name: "Alpha" },
      { id: "project-beta", name: "Beta" },
    ],
    cards: overrides.cards ?? [
      {
        threadId: "thread-1",
        projectId: "project-alpha",
        environmentId: "env-1",
        title: "Review billing lane",
        providerId: "openai",
        runtimeState: "active",
        effectiveStatus: "working",
        transitionSource: "runtime",
        transitionReason: null,
        rank: 1024,
        threadUpdatedAt: NOW - 60_000,
        pullRequest: null,
      },
    ],
  };
}

describe("app.tsx", () => {
  it("registers the kanban nav panel at board", async () => {
    const app = await loadPluginApp(() => import("./app"));

    expect(app.navPanels[0]).toMatchObject({
      id: "board",
      title: "Kanban",
      path: "board",
      icon: "Columns",
    });
  });

  it("renders the nav panel and fetches the board snapshot", async () => {
    const app = await loadPluginApp(() => import("./app"));
    const slot = renderSlot<{ subPath: string }, typeof rpcContract>(
      app.navPanels[0],
      { subPath: "" },
      {
        rpc: {
          getBoard: () => makeSnapshot(),
          moveCard: async () => ({ revision: 8 }),
          refreshBoard: async () => ({ revision: 8 }),
        },
      },
    );

    await slot.findByText("Working");
    expect(slot.inspection.rpcCalls[0]).toMatchObject({ method: "getBoard" });
  });

  it("keeps the sidebar attention count in sync across realtime and reconnect fetches", async () => {
    const { AttentionCount } = await import("./app");
    const getBoard = vi
      .fn()
      .mockResolvedValueOnce(
        makeSnapshot({
          revision: 1,
          cards: [
            {
              threadId: "thread-review",
              projectId: "project-alpha",
              environmentId: "env-review",
              title: "Review lane",
              providerId: "openai",
              runtimeState: "idle",
              effectiveStatus: "review",
              transitionSource: "pull_request",
              transitionReason: null,
              rank: 1024,
              threadUpdatedAt: NOW - 60_000,
              pullRequest: null,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSnapshot({
          revision: 2,
          cards: [
            {
              threadId: "thread-review",
              projectId: "project-alpha",
              environmentId: "env-review",
              title: "Review lane",
              providerId: "openai",
              runtimeState: "idle",
              effectiveStatus: "review",
              transitionSource: "pull_request",
              transitionReason: null,
              rank: 1024,
              threadUpdatedAt: NOW - 60_000,
              pullRequest: null,
            },
            {
              threadId: "thread-blocked",
              projectId: "project-alpha",
              environmentId: "env-blocked",
              title: "Blocked lane",
              providerId: "openai",
              runtimeState: "failed",
              effectiveStatus: "blocked",
              transitionSource: "runtime",
              transitionReason: null,
              rank: 2048,
              threadUpdatedAt: NOW - 30_000,
              pullRequest: null,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeSnapshot({
          revision: 3,
          cards: [
            {
              threadId: "thread-blocked",
              projectId: "project-alpha",
              environmentId: "env-blocked",
              title: "Blocked lane",
              providerId: "openai",
              runtimeState: "failed",
              effectiveStatus: "blocked",
              transitionSource: "runtime",
              transitionReason: null,
              rank: 2048,
              threadUpdatedAt: NOW - 30_000,
              pullRequest: null,
            },
          ],
        }),
      );

    const slot = renderSlot<{}, typeof rpcContract>(
      { component: AttentionCount },
      {},
      {
        rpc: {
          getBoard,
          moveCard: async () => ({ revision: 8 }),
          refreshBoard: async () => ({ revision: 8 }),
        },
        realtimeConnectionState: "connected",
      },
    );

    await vi.waitFor(() => {
      expect(slot.getByLabelText("Attention count").textContent).toBe("1");
    });
    await slot.behavior.emitRealtime("board.changed", { revision: 2 });
    await vi.waitFor(() => {
      expect(slot.getByLabelText("Attention count").textContent).toBe("2");
    });
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await vi.waitFor(() => {
      expect(slot.getByLabelText("Attention count").textContent).toBe("1");
    });

    expect(getBoard).toHaveBeenNthCalledWith(1, { attentionOnly: true });
    expect(getBoard).toHaveBeenNthCalledWith(2, { attentionOnly: true });
    expect(getBoard).toHaveBeenNthCalledWith(3, { attentionOnly: true });
  });
});

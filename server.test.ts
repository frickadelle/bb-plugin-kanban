import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHost,
  type FakeSdkOverrides,
} from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardRepository } from "./src/repository";
import plugin from "./server";

const NOW = 1_726_000_000_000;
const hostsToDispose: FakePluginHost[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(hostsToDispose.splice(0).map((host) => host.harness.dispose()));
});

function createHost(sdk?: FakeSdkOverrides) {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  const host = createFakePluginHost({ pluginId: "kanban", sdk });
  hostsToDispose.push(host);
  return host;
}

function createRepository(host: FakePluginHost) {
  return new BoardRepository(host.bb, () => NOW);
}

function makeCard(threadId: string, overrides: Partial<Parameters<BoardRepository["upsertCard"]>[0]> = {}) {
  return {
    threadId,
    projectId: overrides.projectId ?? "project-alpha",
    environmentId: overrides.environmentId ?? `env-${threadId}`,
    title: overrides.title ?? `Card ${threadId}`,
    providerId: overrides.providerId ?? "openai",
    runtimeState: overrides.runtimeState ?? "created",
    effectiveStatus: overrides.effectiveStatus ?? "queued",
    transitionSource: overrides.transitionSource ?? "runtime",
    transitionReason: overrides.transitionReason ?? null,
    threadUpdatedAt: overrides.threadUpdatedAt ?? NOW - 1000,
  };
}

function makeSdk(options?: {
  projects?: Array<{ id: string; kind?: "standard" | "personal"; name?: string }>;
  threadsByProject?: Record<string, Array<Record<string, unknown>>>;
  threadsById?: Record<string, Record<string, unknown> | Error | null>;
  pullRequestsByEnvironment?: Record<
    string,
    | { outcome: "absent" }
    | { outcome: "unavailable"; message: string }
    | {
        outcome: "available";
        pullRequest: {
          number: number;
          title: string;
          state: "merged" | "draft" | "open" | "closed";
          url: string;
        };
      }
  >;
}): FakeSdkOverrides {
  const projects = options?.projects ?? [];
  const threadsByProject = options?.threadsByProject ?? {};
  const threadsById = options?.threadsById ?? {};
  const pullRequestsByEnvironment = options?.pullRequestsByEnvironment ?? {};

  return {
    projects: {
      list: vi.fn().mockImplementation(async () =>
        projects.map((project) => ({
          id: project.id,
          kind: project.kind ?? "standard",
          name: project.name ?? project.id,
        })),
      ),
    },
    threads: {
      list: vi.fn().mockImplementation(async ({ projectId, offset, limit }) =>
        (threadsByProject[projectId] ?? []).slice(offset, offset + limit),
      ),
      get: vi.fn().mockImplementation(async ({ threadId }) => {
        const thread = threadsById[threadId];
        if (thread instanceof Error) {
          throw thread;
        }
        if (thread === null || thread === undefined) {
          throw new Error(`thread ${threadId} not stubbed`);
        }
        return thread;
      }),
    },
    environments: {
      pullRequest: vi.fn().mockImplementation(async ({ environmentId }) => {
        return pullRequestsByEnvironment[environmentId] ?? { outcome: "absent" };
      }),
    },
  };
}

function makeSdkThread(overrides: Partial<Record<string, unknown>> & { id: string; projectId?: string } = { id: "thread-1" }) {
  return {
    id: overrides.id,
    projectId: overrides.projectId ?? "project-alpha",
    environmentId: overrides.environmentId ?? `env-${overrides.id}`,
    title: overrides.title ?? `Thread ${overrides.id}`,
    titleFallback: overrides.titleFallback ?? null,
    providerId: overrides.providerId ?? "openai",
    updatedAt: overrides.updatedAt ?? NOW - 500,
    visibility: overrides.visibility ?? "visible",
    archivedAt: overrides.archivedAt ?? null,
    deletedAt: overrides.deletedAt ?? null,
    runtime: overrides.runtime ?? { displayStatus: "idle" },
    status: overrides.status ?? "idle",
  };
}

function makeAgentContext(
  overrides: Partial<PluginAgentConfigurationContext> = {},
): PluginAgentConfigurationContext {
  return {
    thread: {
      id: overrides.thread?.id ?? "thread-1",
      title: overrides.thread?.title ?? "Thread 1",
      parentThreadId: overrides.thread?.parentThreadId ?? null,
      sourceThreadId: overrides.thread?.sourceThreadId ?? null,
    },
    project: {
      id: overrides.project?.id ?? "project-alpha",
      kind: overrides.project?.kind ?? "standard",
      name: overrides.project?.name ?? "Alpha",
      gitRemoteUrl: overrides.project?.gitRemoteUrl ?? null,
    },
    environment: {
      id: overrides.environment?.id ?? "env-1",
      name: overrides.environment?.name ?? "Env 1",
      path: overrides.environment?.path ?? null,
      workspaceProvisionType: overrides.environment?.workspaceProvisionType ?? "managed-worktree",
      branchName: overrides.environment?.branchName ?? "main",
    },
    host: {
      id: overrides.host?.id ?? "host-1",
      name: overrides.host?.name ?? "Host 1",
    },
    provider: {
      id: overrides.provider?.id ?? "provider-1",
      model: overrides.provider?.model ?? "test-model",
    },
    origin: {
      kind: overrides.origin?.kind ?? null,
      pluginId: overrides.origin?.pluginId ?? null,
    },
  };
}

async function waitForDetachedWork() {
  await vi.waitFor(() => {
    expect(true).toBe(true);
  });
}

describe("kanban plugin server", () => {
  it("registers rpc methods, lifecycle handlers, reconcile service, and transition tool", async () => {
    const host = createHost();

    await plugin(host.bb);

    expect(host.harness.inspection.registrations.rpcMethods).toEqual(
      expect.arrayContaining(["getBoard", "moveCard", "refreshBoard"]),
    );
    expect(host.harness.inspection.registrations.services.map((service) => service.name)).toEqual(
      expect.arrayContaining(["reconcile"]),
    );
    expect(host.harness.inspection.registrations.agentTools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["kanban_transition"]),
    );
    expect(host.harness.inspection.registrations.threadEventHandlers).toMatchObject({
      "thread.created": 1,
      "thread.active": 1,
      "thread.idle": 1,
      "thread.failed": 1,
      "thread.archived": 1,
      "thread.deleted": 1,
    });
    expect(host.harness.inspection.registrations.agentTools[0]?.experimentalStatusLabels).toBeNull();
  });

  it("filters board snapshots through rpc output validation", async () => {
    const host = createHost();
    const repository = createRepository(host);

    await plugin(host.bb);

    await repository.replaceProjects(
      [
        { id: "project-alpha", name: "Alpha" },
        { id: "project-beta", name: "Beta" },
      ],
      NOW,
    );
    await repository.upsertCard(
      makeCard("thread-1", {
        title: "Review this",
        effectiveStatus: "review",
        runtimeState: "idle",
        projectId: "project-alpha",
      }),
    );
    await repository.replacePullRequest({
      environmentId: "env-thread-1",
      number: 42,
      title: "Open PR",
      url: "https://example.com/pr/42",
      state: "open",
      isDraft: false,
      health: "fresh",
      fetchedAt: NOW,
    });
    await repository.upsertCard(
      makeCard("thread-2", {
        title: "Needs help",
        effectiveStatus: "blocked",
        environmentId: "env-thread-2",
        projectId: "project-beta",
      }),
    );
    await repository.markPullRequestUnhealthy(
      "env-thread-2",
      "unavailable",
      "PR backend down",
    );

    await expect(
      host.harness.behavior.callRpc("getBoard", {
        projectId: "project-beta",
        attentionOnly: true,
        query: "help",
      }),
    ).resolves.toEqual({
      revision: repository.getRevision(),
      generatedAt: NOW,
      health: "unavailable",
      projects: [
        { id: "project-alpha", name: "Alpha" },
        { id: "project-beta", name: "Beta" },
      ],
      cards: [
        {
          threadId: "thread-2",
          projectId: "project-beta",
          environmentId: "env-thread-2",
          title: "Needs help",
          providerId: "openai",
          runtimeState: "created",
          effectiveStatus: "blocked",
          transitionSource: "runtime",
          transitionReason: null,
          rank: expect.any(Number),
          threadUpdatedAt: NOW - 1000,
          pullRequest: {
            environmentId: "env-thread-2",
            number: null,
            title: null,
            url: null,
            state: "unavailable",
            isDraft: false,
            health: "unavailable",
            fetchedAt: NOW,
            lastError: "PR backend down",
          },
        },
      ],
    });
  });

  it("moves cards through rpc with human source and publishes only on revision changes", async () => {
    const host = createHost();
    const repository = createRepository(host);

    await plugin(host.bb);
    await repository.upsertCard(makeCard("thread-1"));

    await expect(
      host.harness.behavior.callRpc("moveCard", {
        threadId: "thread-1",
        status: "review",
      }),
    ).resolves.toEqual({ revision: 2 });
    expect(repository.getBoard({}).cards[0]).toMatchObject({
      threadId: "thread-1",
      effectiveStatus: "review",
      transitionSource: "human",
      transitionReason: null,
    });
    expect(host.harness.inspection.realtimeSignals).toEqual([
      { channel: "board.changed", payload: { revision: 2 } },
    ]);

    await expect(
      host.harness.behavior.callRpc("moveCard", {
        threadId: "thread-1",
        status: "review",
      }),
    ).resolves.toEqual({ revision: 2 });
    expect(host.harness.inspection.realtimeSignals).toEqual([
      { channel: "board.changed", payload: { revision: 2 } },
    ]);

    await expect(
      host.harness.behavior.callRpc("moveCard", {
        threadId: "missing-thread",
        status: "done",
      }),
    ).rejects.toThrow("This thread is not present on the active Kanban board.");
  });

  it("refreshes the board through the reconciler and does not double-publish", async () => {
    const host = createHost(
      makeSdk({
        projects: [{ id: "project-alpha", name: "Alpha" }],
        threadsByProject: {
          "project-alpha": [makeSdkThread({ id: "thread-1", runtime: { displayStatus: "active" } })],
        },
        threadsById: {
          "thread-1": makeSdkThread({ id: "thread-1", runtime: { displayStatus: "active" } }),
        },
      }),
    );

    await plugin(host.bb);

    const result = await host.harness.behavior.callRpc("refreshBoard", null);

    expect(result).toEqual({ revision: 3 });
    expect(host.harness.inspection.realtimeSignals).toEqual([
      { channel: "board.changed", payload: { revision: 3 } },
    ]);
  });

  it("reconciles on created active idle and failed events, and logs detached failures", async () => {
    const host = createHost(
      makeSdk({
        projects: [{ id: "project-alpha", name: "Alpha" }],
        threadsById: {
          "thread-created": makeSdkThread({ id: "thread-created", runtime: { displayStatus: "idle" } }),
          "thread-active": makeSdkThread({ id: "thread-active", runtime: { displayStatus: "active" } }),
          "thread-idle": makeSdkThread({ id: "thread-idle", runtime: { displayStatus: "idle" } }),
          "thread-failed": makeSdkThread({ id: "thread-failed", runtime: { displayStatus: "error" } }),
          "thread-error": new Error("thread lookup exploded"),
        },
      }),
    );
    const repository = createRepository(host);

    await plugin(host.bb);

    await host.harness.behavior.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({ id: "thread-created" }),
    });
    await host.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thread-active" }),
    });
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thread-idle" }),
      lastAssistantText: null,
    });
    await host.harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "thread-failed" }),
      error: "boom",
    });
    await vi.waitFor(() => {
      expect(host.harness.inspection.realtimeSignals.length).toBeGreaterThan(0);
    });
    const signalCountBeforeFailure = host.harness.inspection.realtimeSignals.length;
    const failureResult = await host.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thread-error" }),
    });

    expect(failureResult.errors).toEqual([]);
    await vi.waitFor(() => {
      const cards = repository.getBoard({}).cards;
      expect(cards.map((card) => card.threadId).sort()).toEqual([
        "thread-active",
        "thread-created",
        "thread-failed",
        "thread-idle",
      ]);
    });
    expect(repository.getBoard({}).cards.find((card) => card.threadId === "thread-active"))
      .toMatchObject({ effectiveStatus: "working" });
    expect(repository.getBoard({}).cards.find((card) => card.threadId === "thread-failed"))
      .toMatchObject({ effectiveStatus: "blocked" });
    await vi.waitFor(() => {
      expect(
        host.harness.inspection.logEntries.some(
          (entry) =>
            entry.level === "error" &&
            entry.message.includes("thread.active reconciliation failed: thread lookup exploded"),
        ),
      ).toBe(true);
    });
    expect(host.harness.inspection.realtimeSignals).toHaveLength(signalCountBeforeFailure);
  });

  it("does not publish board.changed after a failed detached reconciliation that only updates sync metadata", async () => {
    const host = createHost(
      makeSdk({
        threadsById: {
          "thread-error": new Error("thread lookup exploded"),
        },
      }),
    );
    const repository = createRepository(host);

    await plugin(host.bb);
    await repository.upsertCard(makeCard("thread-stable"));
    const revisionBeforeFailure = repository.getRevision();

    await host.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thread-error" }),
    });

    await vi.waitFor(() => {
      expect(
        host.harness.inspection.logEntries.some(
          (entry) =>
            entry.level === "error" &&
            entry.message.includes("thread.active reconciliation failed: thread lookup exploded"),
        ),
      ).toBe(true);
    });
    expect(repository.getRevision()).toBe(revisionBeforeFailure);
    expect(repository.getBoard({}).cards).toHaveLength(1);
    expect(host.harness.inspection.realtimeSignals).toEqual([]);
  });

  it("treats archived and deleted events as authoritative removals without thread lookups", async () => {
    const host = createHost(
      makeSdk({
        threadsById: {
          "thread-lookup": makeSdkThread({ id: "thread-lookup" }),
        },
      }),
    );
    const repository = createRepository(host);

    await plugin(host.bb);
    await repository.upsertCard(makeCard("thread-archive"));
    await repository.upsertCard(makeCard("thread-delete"));

    await host.harness.behavior.emitThreadEvent("thread.archived", {
      thread: makeThreadResponse({ id: "thread-archive" }),
    });
    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thread-delete" }),
    });

    await vi.waitFor(() => {
      expect(repository.getBoard({}).cards).toHaveLength(0);
    });
    expect(host.harness.inspection.sdk.callsTo("threads.get")).toEqual([]);
    expect(host.harness.inspection.realtimeSignals).toEqual([
      { channel: "board.changed", payload: { revision: 3 } },
      { channel: "board.changed", payload: { revision: 4 } },
    ]);
  });

  it("runs the reconcile service immediately, waits without overlap, and aborts cleanly", async () => {
    vi.useFakeTimers();
    const firstPass = Promise.withResolvers<Array<{ id: string; kind: "standard"; name: string }>>();
    const projectList = vi
      .fn()
      .mockImplementationOnce(() => firstPass.promise)
      .mockResolvedValue([]);
    const host = createHost({
      projects: { list: projectList },
      threads: {
        list: vi.fn().mockResolvedValue([]),
        get: vi.fn(),
      },
      environments: {
        pullRequest: vi.fn(),
      },
    });

    await plugin(host.bb);

    const service = host.harness.behavior.runService("reconcile");
    expect(projectList).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(300_000);
    expect(projectList).toHaveBeenCalledTimes(1);

    firstPass.resolve([{ id: "project-alpha", kind: "standard", name: "Alpha" }]);
    await Promise.resolve();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(300_000);
    expect(projectList).toHaveBeenCalledTimes(2);

    service.controller.abort();
    await expect(service.done).resolves.toBeUndefined();
  });

  it("logs service iteration failures and host disposal aborts it without stale follow-up calls", async () => {
    vi.useFakeTimers();
    const projectList = vi
      .fn()
      .mockRejectedValueOnce(new Error("sync failed"))
      .mockResolvedValue([]);
    const host = createHost({
      projects: { list: projectList },
      threads: {
        list: vi.fn().mockResolvedValue([]),
        get: vi.fn(),
      },
      environments: {
        pullRequest: vi.fn(),
      },
    });

    await plugin(host.bb);

    const service = host.harness.behavior.runService("reconcile");
    await Promise.resolve();
    await Promise.resolve();
    await vi.waitFor(() => {
      expect(
        host.harness.inspection.logEntries.some(
          (entry) =>
            entry.level === "error" &&
            entry.message.includes('reconcile service iteration failed: sync failed'),
        ),
      ).toBe(true);
    });

    await host.harness.lifecycle.dispose();
    await vi.advanceTimersByTimeAsync(300_000);
    await expect(service.done).resolves.toBeUndefined();
    expect(projectList).toHaveBeenCalledTimes(1);
  });

  it("registers a thread-scoped transition tool with exact missing-thread behavior", async () => {
    const host = createHost();
    const repository = createRepository(host);

    await plugin(host.bb);
    await repository.upsertCard(makeCard("thread-1"));
    await repository.upsertCard(makeCard("thread-2"));

    await expect(
      host.harness.behavior.callAgentTool(
        "kanban_transition",
        { status: "review", reason: "Ready for review" },
        { threadId: "thread-1", projectId: "project-alpha" },
      ),
    ).resolves.toBe("Moved thread-1 to review. Revision 3.");
    expect(repository.getBoard({}).cards.find((card) => card.threadId === "thread-1"))
      .toMatchObject({
        effectiveStatus: "review",
        transitionSource: "agent",
        transitionReason: "Ready for review",
      });
    expect(repository.getBoard({}).cards.find((card) => card.threadId === "thread-2"))
      .toMatchObject({ effectiveStatus: "queued" });

    await expect(
      host.harness.behavior.callAgentTool(
        "kanban_transition",
        { status: "blocked" },
        { threadId: "", projectId: "project-alpha" },
      ),
    ).rejects.toThrow("This tool can only transition its current BB thread.");
    await expect(
      host.harness.behavior.callAgentTool(
        "kanban_transition",
        { status: "done" },
        { threadId: "missing-thread", projectId: "project-alpha" },
      ),
    ).rejects.toThrow("This thread is not present on the active Kanban board.");
    await expect(
      host.harness.behavior.callAgentTool(
        "kanban_transition",
        { status: "done", threadId: "thread-2" },
        { threadId: "thread-1", projectId: "project-alpha" },
      ),
    ).rejects.toThrow(/tool "kanban_transition" arguments are invalid/);
    await expect(
      host.harness.behavior.callAgentTool(
        "kanban_transition",
        { status: "waiting", reason: "x".repeat(501) },
        { threadId: "thread-1", projectId: "project-alpha" },
      ),
    ).rejects.toThrow(/tool "kanban_transition" arguments are invalid/);
  });

  it("configures the transition tool only for standard projects", async () => {
    const host = createHost();

    await plugin(host.bb);

    const standard = await host.harness.behavior.resolveAgentConfiguration(
      makeAgentContext(),
    );
    expect(standard.tools.map((tool) => tool.name)).toEqual(["kanban_transition"]);
    expect(standard.instructions).toContain("Use kanban_transition");

    const personal = await host.harness.behavior.resolveAgentConfiguration(
      makeAgentContext({
        project: {
          id: "project-personal",
          kind: "personal",
          name: "Personal",
          gitRemoteUrl: null,
        },
      }),
    );
    expect(personal.tools).toEqual([]);
    expect(personal.instructions).toBeNull();

    const projectless = await host.harness.behavior.resolveAgentConfiguration(
      makeAgentContext({
        project: {
          id: "",
          kind: "standard",
          name: "No Project",
          gitRemoteUrl: null,
        },
      }),
    );
    expect(projectless.tools).toEqual([]);
    expect(projectless.instructions).toBeNull();
  });

  it("publishes only revision payloads", async () => {
    const host = createHost();
    const repository = createRepository(host);

    await plugin(host.bb);
    await repository.upsertCard(makeCard("thread-1"));
    await host.harness.behavior.callRpc("moveCard", {
      threadId: "thread-1",
      status: "done",
    });
    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: "thread-1" }),
    });

    await vi.waitFor(() => {
      expect(host.harness.inspection.realtimeSignals).toHaveLength(2);
    });
    expect(host.harness.inspection.realtimeSignals).toEqual(
      host.harness.inspection.realtimeSignals.map((signal) => ({
        channel: "board.changed",
        payload: { revision: expect.any(Number) },
      })),
    );
  });
});

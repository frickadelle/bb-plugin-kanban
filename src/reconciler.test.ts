import { createFakePluginHost, type FakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PullRequestState, RuntimeState } from "./domain";
import { BoardRepository } from "./repository";
import { createReconciler } from "./reconciler";
import { createBbDataSource, type BoardDataSource, type SourcePullRequest, type SourceThread } from "./server-adapter";

const NOW = 1_726_000_000_000;

const hostsToDispose: FakePluginHost[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(hostsToDispose.splice(0).map((host) => host.harness.dispose()));
});

function createRepositoryHarness(now: () => number = () => NOW) {
  const host = createFakePluginHost({ pluginId: "kanban" });
  hostsToDispose.push(host);
  return {
    host,
    repository: new BoardRepository(host.bb, now),
  };
}

function makeThread(overrides: Partial<SourceThread> & Pick<SourceThread, "id" | "projectId">): SourceThread {
  return {
    id: overrides.id,
    projectId: overrides.projectId,
    environmentId: overrides.environmentId ?? null,
    title: overrides.title ?? `Thread ${overrides.id}`,
    providerId: overrides.providerId ?? "openai",
    runtimeState: overrides.runtimeState ?? "created",
    updatedAt: overrides.updatedAt ?? NOW - 1000,
    visible: overrides.visible ?? true,
    archived: overrides.archived ?? false,
  };
}

function makePullRequest(
  overrides: Partial<SourcePullRequest> & Pick<SourcePullRequest, "environmentId" | "number" | "title" | "url" | "state" | "isDraft">,
): SourcePullRequest {
  return {
    environmentId: overrides.environmentId,
    number: overrides.number,
    title: overrides.title,
    url: overrides.url,
    state: overrides.state,
    isDraft: overrides.isDraft,
  };
}

class FakeBoardDataSource implements BoardDataSource {
  projects: Array<{ id: string; name: string }> = [];
  eligibleProjectIds: Set<string> | null = null;
  threadsByProject = new Map<string, SourceThread[]>();
  threadsById = new Map<string, SourceThread | null>();
  pullRequests = new Map<string, SourcePullRequest | null>();
  projectError: Error | null = null;
  threadListErrors = new Map<string, Error>();
  threadGetErrors = new Map<string, Error>();
  pullRequestErrors = new Map<string, Error>();
  projectCalls = 0;
  threadListCalls: string[] = [];
  threadGetCalls: string[] = [];
  pullRequestCalls: string[] = [];
  inFlightPullRequests = 0;
  maxConcurrentPullRequests = 0;
  blockPullRequests = false;
  private blockedPullRequests = new Map<string, Promise<void>>();
  private releasePullRequestResolvers = new Map<string, () => void>();

  async listProjects() {
    this.projectCalls += 1;
    if (this.projectError) {
      throw this.projectError;
    }

    return [...this.projects];
  }

  async isProjectEligible(projectId: string) {
    return this.eligibleProjectIds?.has(projectId) ?? true;
  }

  async listThreads(projectId: string) {
    this.threadListCalls.push(projectId);
    const error = this.threadListErrors.get(projectId);
    if (error) {
      throw error;
    }

    return [...(this.threadsByProject.get(projectId) ?? [])];
  }

  async getThread(threadId: string) {
    this.threadGetCalls.push(threadId);
    const error = this.threadGetErrors.get(threadId);
    if (error) {
      throw error;
    }

    return this.threadsById.has(threadId) ? this.threadsById.get(threadId)! : null;
  }

  async getPullRequest(environmentId: string) {
    this.pullRequestCalls.push(environmentId);
    this.inFlightPullRequests += 1;
    this.maxConcurrentPullRequests = Math.max(
      this.maxConcurrentPullRequests,
      this.inFlightPullRequests,
    );

    try {
      if (this.blockPullRequests) {
        let release = this.releasePullRequestResolvers.get(environmentId);
        if (!release) {
          const blocked = new Promise<void>((resolve) => {
            release = resolve;
          });
          this.blockedPullRequests.set(environmentId, blocked);
          this.releasePullRequestResolvers.set(environmentId, release!);
        }

        await this.blockedPullRequests.get(environmentId);
      }

      const error = this.pullRequestErrors.get(environmentId);
      if (error) {
        throw error;
      }

      return this.pullRequests.has(environmentId)
        ? this.pullRequests.get(environmentId)!
        : null;
    } finally {
      this.inFlightPullRequests -= 1;
    }
  }

  waitForBlockedPullRequests(count: number) {
    return vi.waitFor(() => {
      expect(this.releasePullRequestResolvers.size).toBe(count);
    });
  }

  releasePullRequests() {
    for (const release of this.releasePullRequestResolvers.values()) {
      release();
    }
    this.blockPullRequests = false;
  }
}

function getCard(repository: BoardRepository, threadId: string) {
  return repository.getBoard({}).cards.find((card) => card.threadId === threadId) ?? null;
}

describe("createBbDataSource", () => {
  it("requests visible non-archived threads and still maps defensive visibility fields", async () => {
    const sdk = {
      projects: {
        list: vi.fn().mockResolvedValue([
          { id: "project-standard", kind: "standard", name: "Standard" },
          { id: "project-personal", kind: "personal", name: "Personal" },
        ]),
      },
      threads: {
        list: vi
          .fn()
          .mockImplementation(({ projectId, offset = 0, limit = 100 }) => {
            if (projectId !== "project-standard") {
              return Promise.resolve([]);
            }

            const all = Array.from({ length: 101 }, (_, index) => ({
              id: `thread-${index + 1}`,
              projectId: "project-standard",
              environmentId: index === 0 ? "env-1" : null,
              providerId: index === 0 ? "openai" : "claude",
              title: index === 0 ? "First" : null,
              titleFallback: index === 0 ? "First fallback" : `Thread fallback ${index + 1}`,
              runtime: { displayStatus: index === 0 ? "active" : "waiting-for-host" },
              updatedAt: NOW - 10 + index,
              visibility: index === 100 ? "hidden" : "visible",
              archivedAt: index === 100 ? NOW - 1 : null,
              deletedAt: null,
            }));

            return Promise.resolve(all.slice(offset, offset + limit));
          }),
        get: vi.fn(),
      },
      environments: {
        pullRequest: vi.fn(),
      },
    };

    const source = createBbDataSource(sdk);

    await expect(source.listProjects()).resolves.toEqual([
      { id: "project-standard", name: "Standard" },
    ]);
    const threads = await source.listThreads("project-standard");
    expect(threads).toHaveLength(101);
    expect(threads[0]).toEqual({
      id: "thread-1",
      projectId: "project-standard",
      environmentId: "env-1",
      title: "First",
      providerId: "openai",
      runtimeState: "active",
      updatedAt: NOW - 10,
      visible: true,
      archived: false,
    });
    expect(threads[100]).toEqual({
      id: "thread-101",
      projectId: "project-standard",
      environmentId: null,
      title: "Thread fallback 101",
      providerId: "claude",
      runtimeState: "created",
      updatedAt: NOW + 90,
      visible: false,
      archived: true,
    });

    expect(sdk.projects.list).toHaveBeenCalledWith();
    expect(sdk.threads.list).toHaveBeenCalledTimes(2);
    expect(sdk.threads.list).toHaveBeenNthCalledWith(1, {
      projectId: "project-standard",
      includeHidden: false,
      archived: false,
      limit: 100,
      offset: 0,
    });
    expect(sdk.threads.list).toHaveBeenNthCalledWith(2, {
      projectId: "project-standard",
      includeHidden: false,
      archived: false,
      limit: 100,
      offset: 100,
    });
  });

  it("propagates thread get errors instead of converting them to null", async () => {
    const sdk = {
      projects: { list: vi.fn() },
      threads: {
        list: vi.fn(),
        get: vi.fn().mockRejectedValue(new Error("transport failure")),
      },
      environments: {
        pullRequest: vi.fn(),
      },
    };

    const source = createBbDataSource(sdk);

    await expect(source.getThread("thread-1")).rejects.toThrow("transport failure");
  });
});

describe("createReconciler", () => {
  it("deduplicates PR lookups across projects and materializes eligible cards", async () => {
    const source = new FakeBoardDataSource();
    source.projects = [
      { id: "project-a", name: "Alpha" },
      { id: "project-b", name: "Beta" },
    ];
    source.threadsByProject.set("project-a", [
      makeThread({ id: "thread-a1", projectId: "project-a", environmentId: "env-shared", runtimeState: "idle" }),
      makeThread({ id: "thread-a2", projectId: "project-a", environmentId: "env-2", runtimeState: "active" }),
      makeThread({ id: "thread-a3", projectId: "project-a", visible: false }),
    ]);
    source.threadsByProject.set("project-b", [
      makeThread({ id: "thread-b1", projectId: "project-b", environmentId: "env-shared", runtimeState: "idle" }),
      makeThread({ id: "thread-b2", projectId: "project-b", archived: true }),
    ]);
    source.pullRequests.set(
      "env-shared",
      makePullRequest({
        environmentId: "env-shared",
        number: 14,
        title: "Shared PR",
        url: "https://example.com/pr/14",
        state: "open",
        isDraft: false,
      }),
    );
    source.pullRequests.set(
      "env-2",
      makePullRequest({
        environmentId: "env-2",
        number: 15,
        title: "Second PR",
        url: "https://example.com/pr/15",
        state: "draft",
        isDraft: true,
      }),
    );

    const { repository } = createRepositoryHarness();
    const publishChanged = vi.fn();
    const reconciler = createReconciler({ source, repository, publishChanged, now: () => NOW });

    await reconciler.reconcileAll();

    expect(repository.getBoard({}).projects).toEqual([
      { id: "project-a", name: "Alpha" },
      { id: "project-b", name: "Beta" },
    ]);
    expect(repository.getBoard({}).cards.map((card) => card.threadId)).toEqual(
      expect.arrayContaining(["thread-a2", "thread-a1", "thread-b1"]),
    );
    expect(source.pullRequestCalls.sort()).toEqual(["env-2", "env-shared"]);
    expect(publishChanged).toHaveBeenCalledTimes(1);
  });

  it("populates the board from visible non-archived sdk threads while excluding hidden and archived ones", async () => {
    const sdk = {
      projects: {
        list: vi.fn().mockResolvedValue([
          { id: "project-standard", kind: "standard", name: "Standard" },
        ]),
      },
      threads: {
        list: vi.fn().mockResolvedValue([
          {
            id: "thread-visible",
            projectId: "project-standard",
            environmentId: null,
            providerId: "openai",
            title: "Visible thread",
            titleFallback: null,
            runtime: { displayStatus: "idle" },
            updatedAt: NOW,
            visibility: "visible",
            archivedAt: null,
            deletedAt: null,
          },
          {
            id: "thread-hidden",
            projectId: "project-standard",
            environmentId: null,
            providerId: "openai",
            title: "Hidden thread",
            titleFallback: null,
            runtime: { displayStatus: "idle" },
            updatedAt: NOW,
            visibility: "hidden",
            archivedAt: null,
            deletedAt: null,
          },
          {
            id: "thread-archived",
            projectId: "project-standard",
            environmentId: null,
            providerId: "openai",
            title: "Archived thread",
            titleFallback: null,
            runtime: { displayStatus: "idle" },
            updatedAt: NOW,
            visibility: "visible",
            archivedAt: NOW - 1,
            deletedAt: null,
          },
        ]),
        get: vi.fn(),
      },
      environments: {
        pullRequest: vi.fn(),
      },
    };

    const source = createBbDataSource(sdk);
    const { repository } = createRepositoryHarness();
    const reconciler = createReconciler({
      source,
      repository,
      publishChanged: vi.fn(),
      now: () => NOW,
    });

    await reconciler.reconcileAll();

    expect(repository.getBoard({}).cards.map((card) => card.threadId)).toEqual(["thread-visible"]);
    expect(sdk.threads.list).toHaveBeenCalledWith({
      projectId: "project-standard",
      includeHidden: false,
      archived: false,
      limit: 100,
      offset: 0,
    });
  });

  it("does not add personal-project threads during per-thread reconciliation", async () => {
    const sdk = {
      projects: {
        list: vi.fn().mockResolvedValue([
          { id: "project-standard", kind: "standard", name: "Standard" },
          { id: "project-personal", kind: "personal", name: "Personal" },
        ]),
      },
      threads: {
        list: vi.fn(),
        get: vi.fn().mockResolvedValue({
          id: "thread-personal",
          projectId: "project-personal",
          environmentId: null,
          providerId: "openai",
          title: "Personal thread",
          titleFallback: null,
          runtime: { displayStatus: "idle" },
          updatedAt: NOW,
          visibility: "visible",
          archivedAt: null,
          deletedAt: null,
        }),
      },
      environments: {
        pullRequest: vi.fn(),
      },
    };

    const source = createBbDataSource(sdk);
    const { repository } = createRepositoryHarness();
    const reconciler = createReconciler({
      source,
      repository,
      publishChanged: vi.fn(),
      now: () => NOW,
    });

    await reconciler.reconcileThread("thread-personal");

    expect(repository.getBoard({}).cards).toEqual([]);
  });

  it("removes stale personal-project cards during per-thread reconciliation", async () => {
    const sdk = {
      projects: {
        list: vi.fn().mockResolvedValue([
          { id: "project-standard", kind: "standard", name: "Standard" },
          { id: "project-personal", kind: "personal", name: "Personal" },
        ]),
      },
      threads: {
        list: vi.fn(),
        get: vi.fn().mockResolvedValue({
          id: "thread-personal",
          projectId: "project-personal",
          environmentId: null,
          providerId: "openai",
          title: "Personal thread",
          titleFallback: null,
          runtime: { displayStatus: "idle" },
          updatedAt: NOW,
          visibility: "visible",
          archivedAt: null,
          deletedAt: null,
        }),
      },
      environments: {
        pullRequest: vi.fn(),
      },
    };

    const source = createBbDataSource(sdk);
    const { repository } = createRepositoryHarness();
    await repository.upsertCard({
      threadId: "thread-personal",
      projectId: "project-personal",
      environmentId: null,
      title: "Personal thread",
      providerId: "openai",
      runtimeState: "idle",
      effectiveStatus: "waiting",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    const reconciler = createReconciler({
      source,
      repository,
      publishChanged: vi.fn(),
      now: () => NOW,
    });

    await reconciler.reconcileThread("thread-personal");

    expect(getCard(repository, "thread-personal")).toBeNull();
  });

  it("limits PR lookups to four concurrent calls during full reconcile", async () => {
    const source = new FakeBoardDataSource();
    source.projects = [{ id: "project-a", name: "Alpha" }];
    source.threadsByProject.set(
      "project-a",
      Array.from({ length: 6 }, (_, index) =>
        makeThread({
          id: `thread-${index}`,
          projectId: "project-a",
          environmentId: `env-${index}`,
          runtimeState: "idle",
        }),
      ),
    );
    for (let index = 0; index < 6; index += 1) {
      source.pullRequests.set(
        `env-${index}`,
        makePullRequest({
          environmentId: `env-${index}`,
          number: index,
          title: `PR ${index}`,
          url: `https://example.com/pr/${index}`,
          state: "open",
          isDraft: false,
        }),
      );
    }
    source.blockPullRequests = true;

    const { repository } = createRepositoryHarness();
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    const pending = reconciler.reconcileAll();
    await source.waitForBlockedPullRequests(4);

    expect(source.maxConcurrentPullRequests).toBe(4);

    source.releasePullRequests();
    await pending;
  });

  it("serializes overlapping reconcileThread calls and rereads current source state", async () => {
    const source = new FakeBoardDataSource();
    source.threadsById.set(
      "thread-1",
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "created",
      }),
    );
    source.pullRequests.set("env-1", null);

    const { repository } = createRepositoryHarness();
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    const first = reconciler.reconcileThread("thread-1");
    source.threadsById.set(
      "thread-1",
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "active",
        updatedAt: NOW,
      }),
    );
    const second = reconciler.reconcileThread("thread-1");

    await Promise.all([first, second]);

    expect(source.threadGetCalls).toEqual(["thread-1", "thread-1"]);
    expect(getCard(repository, "thread-1")).toMatchObject({
      runtimeState: "active",
      effectiveStatus: "working",
    });
  });

  it.each([
    ["active", null, "working"],
    ["failed", null, "blocked"],
    ["idle", "open", "review"],
    ["idle", "draft", "review"],
    ["idle", "merged", "done"],
    ["idle", null, "waiting"],
    ["idle", "closed_unmerged", "blocked"],
  ] as const)(
    "derives %s runtime and %s PR into %s",
    async (runtimeState, prState, expectedLane) => {
      const source = new FakeBoardDataSource();
      source.threadsById.set(
        "thread-1",
        makeThread({
          id: "thread-1",
          projectId: "project-a",
          environmentId: "env-1",
          runtimeState: runtimeState as RuntimeState,
        }),
      );
      source.pullRequests.set(
        "env-1",
        prState === null
          ? null
          : makePullRequest({
              environmentId: "env-1",
              number: 11,
              title: "PR",
              url: "https://example.com/pr/11",
              state: prState as Exclude<PullRequestState, "none" | "unavailable">,
              isDraft: prState === "draft",
            }),
      );

      const { repository } = createRepositoryHarness();
      const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

      await reconciler.reconcileThread("thread-1");

      expect(getCard(repository, "thread-1")).toMatchObject({
        effectiveStatus: expectedLane,
      });
    },
  );

  it("stores a closed-without-merge explanation when an idle thread becomes blocked from PR state", async () => {
    const source = new FakeBoardDataSource();
    source.threadsById.set(
      "thread-1",
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "idle",
      }),
    );
    source.pullRequests.set(
      "env-1",
      makePullRequest({
        environmentId: "env-1",
        number: 11,
        title: "Closed PR",
        url: "https://example.com/pr/11",
        state: "closed_unmerged",
        isDraft: false,
      }),
    );

    const { repository } = createRepositoryHarness();
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    await reconciler.reconcileThread("thread-1");

    expect(getCard(repository, "thread-1")).toMatchObject({
      effectiveStatus: "blocked",
      transitionSource: "pull_request",
      transitionReason: "Pull request closed without merge",
    });
  });

  it("keeps stale PR details and the current lane when lookup fails after a previous snapshot", async () => {
    const source = new FakeBoardDataSource();
    source.threadsById.set(
      "thread-1",
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "idle",
      }),
    );
    source.pullRequests.set(
      "env-1",
      makePullRequest({
        environmentId: "env-1",
        number: 22,
        title: "Existing PR",
        url: "https://example.com/pr/22",
        state: "open",
        isDraft: false,
      }),
    );

    const { repository } = createRepositoryHarness();
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    await reconciler.reconcileThread("thread-1");
    source.pullRequestErrors.set("env-1", new Error("timeout"));

    await reconciler.reconcileThread("thread-1");

    expect(getCard(repository, "thread-1")).toMatchObject({
      effectiveStatus: "review",
      pullRequest: expect.objectContaining({
        number: 22,
        title: "Existing PR",
        health: "stale",
        lastError: "timeout",
      }),
    });
  });

  it("marks PR health unavailable without prior snapshot and preserves the current lane", async () => {
    const source = new FakeBoardDataSource();
    const { repository } = createRepositoryHarness();
    await repository.upsertCard({
      threadId: "thread-1",
      projectId: "project-a",
      environmentId: "env-1",
      title: "Thread thread-1",
      providerId: "openai",
      runtimeState: "created",
      effectiveStatus: "queued",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    source.threadsById.set(
      "thread-1",
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "created",
      }),
    );
    source.pullRequestErrors.set("env-1", new Error("offline"));

    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    await reconciler.reconcileThread("thread-1");

    expect(getCard(repository, "thread-1")).toMatchObject({
      effectiveStatus: "queued",
      pullRequest: expect.objectContaining({
        state: "unavailable",
        health: "unavailable",
        lastError: "offline",
      }),
    });
  });

  it("treats an invalid PR URL as lookup failure", async () => {
    const source = new FakeBoardDataSource();
    source.threadsById.set(
      "thread-1",
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "idle",
      }),
    );
    source.pullRequests.set(
      "env-1",
      makePullRequest({
        environmentId: "env-1",
        number: 44,
        title: "Bad URL",
        url: "notaurl",
        state: "open",
        isDraft: false,
      }),
    );

    const { repository } = createRepositoryHarness();
    await repository.upsertCard({
      threadId: "thread-1",
      projectId: "project-a",
      environmentId: "env-1",
      title: "Thread thread-1",
      providerId: "openai",
      runtimeState: "idle",
      effectiveStatus: "waiting",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    await reconciler.reconcileThread("thread-1");

    expect(getCard(repository, "thread-1")).toMatchObject({
      effectiveStatus: "waiting",
      pullRequest: expect.objectContaining({
        health: "unavailable",
      }),
    });
  });

  it("does not bump revision or publish for duplicate idempotent reconciliation", async () => {
    const source = new FakeBoardDataSource();
    source.projects = [{ id: "project-a", name: "Alpha" }];
    source.threadsByProject.set("project-a", [
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "idle",
      }),
    ]);
    source.pullRequests.set(
      "env-1",
      makePullRequest({
        environmentId: "env-1",
        number: 55,
        title: "Same PR",
        url: "https://example.com/pr/55",
        state: "open",
        isDraft: false,
      }),
    );

    const { repository } = createRepositoryHarness();
    const publishChanged = vi.fn();
    const reconciler = createReconciler({ source, repository, publishChanged, now: () => NOW });

    const firstRevision = await reconciler.reconcileAll();
    publishChanged.mockClear();

    const secondRevision = await reconciler.reconcileAll();

    expect(secondRevision).toBe(firstRevision);
    expect(publishChanged).not.toHaveBeenCalled();
  });

  it("does not bump revision or publish for duplicate reconcileAll under an advancing clock", async () => {
    const source = new FakeBoardDataSource();
    source.projects = [{ id: "project-a", name: "Alpha" }];
    source.threadsByProject.set("project-a", [
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "idle",
      }),
    ]);
    source.pullRequests.set(
      "env-1",
      makePullRequest({
        environmentId: "env-1",
        number: 55,
        title: "Same PR",
        url: "https://example.com/pr/55",
        state: "open",
        isDraft: false,
      }),
    );

    let now = NOW;
    const { repository } = createRepositoryHarness(() => now);
    const publishChanged = vi.fn();
    const reconciler = createReconciler({ source, repository, publishChanged, now: () => now });

    const firstRevision = await reconciler.reconcileAll();
    publishChanged.mockClear();

    now += 60_000;
    const secondRevision = await reconciler.reconcileAll();

    expect(secondRevision).toBe(firstRevision);
    expect(publishChanged).not.toHaveBeenCalled();
  });

  it("does not bump revision or publish for duplicate reconcileThread under an advancing clock", async () => {
    const source = new FakeBoardDataSource();
    source.threadsById.set(
      "thread-1",
      makeThread({
        id: "thread-1",
        projectId: "project-a",
        environmentId: "env-1",
        runtimeState: "idle",
      }),
    );
    source.pullRequests.set(
      "env-1",
      makePullRequest({
        environmentId: "env-1",
        number: 77,
        title: "Stable PR",
        url: "https://example.com/pr/77",
        state: "open",
        isDraft: false,
      }),
    );

    let now = NOW;
    const { repository } = createRepositoryHarness(() => now);
    const publishChanged = vi.fn();
    const reconciler = createReconciler({ source, repository, publishChanged, now: () => now });

    const firstRevision = await reconciler.reconcileThread("thread-1");
    publishChanged.mockClear();

    now += 60_000;
    const secondRevision = await reconciler.reconcileThread("thread-1");

    expect(secondRevision).toBe(firstRevision);
    expect(publishChanged).not.toHaveBeenCalled();
  });

  it("preserves unseen cards and records failure when full reconciliation is incomplete", async () => {
    const source = new FakeBoardDataSource();
    source.projects = [{ id: "project-a", name: "Alpha" }];
    source.threadsByProject.set("project-a", [
      makeThread({ id: "thread-a", projectId: "project-a" }),
    ]);
    source.threadListErrors.set("project-a", new Error("project scan failed"));

    const { host, repository } = createRepositoryHarness();
    await repository.upsertCard({
      threadId: "existing-thread",
      projectId: "project-z",
      environmentId: null,
      title: "Existing",
      providerId: "openai",
      runtimeState: "created",
      effectiveStatus: "queued",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    await expect(reconciler.reconcileAll()).rejects.toThrow("project scan failed");

    expect(repository.getBoard({}).cards.map((card) => card.threadId)).toContain("existing-thread");
    const syncRow = host.bb.storage
      .database()
      .prepare("select last_reconcile_error from sync_state where id = 1")
      .get() as { last_reconcile_error: string | null };
    expect(syncRow.last_reconcile_error).toBe("project scan failed");
  });

  it("removes unseen cards after a successful full reconcile", async () => {
    const source = new FakeBoardDataSource();
    source.projects = [{ id: "project-a", name: "Alpha" }];
    source.threadsByProject.set("project-a", [
      makeThread({ id: "thread-a", projectId: "project-a" }),
    ]);

    const { repository } = createRepositoryHarness();
    await repository.upsertCard({
      threadId: "stale-thread",
      projectId: "project-old",
      environmentId: null,
      title: "Old",
      providerId: "openai",
      runtimeState: "created",
      effectiveStatus: "queued",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    await reconciler.reconcileAll();

    expect(repository.getBoard({}).cards.map((card) => card.threadId)).toEqual(["thread-a"]);
  });

  it("removes cards for missing, archived, or invisible per-thread sources", async () => {
    const source = new FakeBoardDataSource();
    const { repository } = createRepositoryHarness();
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn(), now: () => NOW });

    await repository.upsertCard({
      threadId: "thread-1",
      projectId: "project-a",
      environmentId: null,
      title: "Thread 1",
      providerId: "openai",
      runtimeState: "created",
      effectiveStatus: "queued",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });

    await reconciler.reconcileThread("thread-1");
    expect(getCard(repository, "thread-1")).toBeNull();

    await repository.upsertCard({
      threadId: "thread-2",
      projectId: "project-a",
      environmentId: null,
      title: "Thread 2",
      providerId: "openai",
      runtimeState: "created",
      effectiveStatus: "queued",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    source.threadsById.set("thread-2", makeThread({ id: "thread-2", projectId: "project-a", archived: true }));
    await reconciler.reconcileThread("thread-2");
    expect(getCard(repository, "thread-2")).toBeNull();

    await repository.upsertCard({
      threadId: "thread-3",
      projectId: "project-a",
      environmentId: null,
      title: "Thread 3",
      providerId: "openai",
      runtimeState: "created",
      effectiveStatus: "queued",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    source.threadsById.set("thread-3", makeThread({ id: "thread-3", projectId: "project-a", visible: false }));
    await reconciler.reconcileThread("thread-3");
    expect(getCard(repository, "thread-3")).toBeNull();
  });

  it("preserves the card and records failure when getThread throws", async () => {
    const source = new FakeBoardDataSource();
    const { host, repository } = createRepositoryHarness();
    await repository.upsertCard({
      threadId: "thread-1",
      projectId: "project-a",
      environmentId: "env-1",
      title: "Existing thread",
      providerId: "openai",
      runtimeState: "idle",
      effectiveStatus: "review",
      transitionSource: "pull_request",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    await repository.replacePullRequest({
      environmentId: "env-1",
      number: 12,
      title: "Existing PR",
      url: "https://example.com/pr/12",
      state: "open",
      isDraft: false,
      health: "fresh",
      fetchedAt: NOW - 1000,
    });
    source.threadGetErrors.set("thread-1", new Error("transport failure"));

    const publishChanged = vi.fn();
    const reconciler = createReconciler({ source, repository, publishChanged, now: () => NOW });

    await expect(reconciler.reconcileThread("thread-1")).rejects.toThrow("transport failure");

    expect(getCard(repository, "thread-1")).toMatchObject({
      threadId: "thread-1",
      effectiveStatus: "review",
      pullRequest: expect.objectContaining({
        number: 12,
        health: "fresh",
      }),
    });
    const syncRow = host.bb.storage
      .database()
      .prepare("select last_reconcile_error from sync_state where id = 1")
      .get() as { last_reconcile_error: string | null };
    expect(syncRow.last_reconcile_error).toBe("transport failure");
    expect(publishChanged).not.toHaveBeenCalled();
  });

  it("refreshes one environment once, reconciles every dependent card, and publishes once after commit", async () => {
    const source = new FakeBoardDataSource();
    const { repository } = createRepositoryHarness();
    await repository.upsertCard({
      threadId: "thread-a",
      projectId: "project-a",
      environmentId: "env-1",
      title: "Thread A",
      providerId: "openai",
      runtimeState: "idle",
      effectiveStatus: "waiting",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    await repository.upsertCard({
      threadId: "thread-b",
      projectId: "project-b",
      environmentId: "env-1",
      title: "Thread B",
      providerId: "openai",
      runtimeState: "idle",
      effectiveStatus: "waiting",
      transitionSource: "runtime",
      transitionReason: null,
      threadUpdatedAt: NOW - 1000,
    });
    source.pullRequests.set(
      "env-1",
      makePullRequest({
        environmentId: "env-1",
        number: 88,
        title: "Shared refresh",
        url: "https://example.com/pr/88",
        state: "merged",
        isDraft: false,
      }),
    );
    source.threadsById.set(
      "thread-a",
      makeThread({ id: "thread-a", projectId: "project-a", environmentId: "env-1", runtimeState: "idle" }),
    );
    source.threadsById.set(
      "thread-b",
      makeThread({ id: "thread-b", projectId: "project-b", environmentId: "env-1", runtimeState: "idle" }),
    );

    const publishOrder: number[] = [];
    const repositorySpy = vi.spyOn(repository, "replacePullRequest");
    const publishChanged = vi.fn(({ revision }: { revision: number }) => {
      expect(repositorySpy).toHaveBeenCalled();
      expect(repository.getRevision()).toBe(revision);
      publishOrder.push(revision);
    });
    const reconciler = createReconciler({ source, repository, publishChanged, now: () => NOW });

    await reconciler.refreshEnvironment("env-1");

    expect(source.pullRequestCalls).toEqual(["env-1"]);
    expect(getCard(repository, "thread-a")).toMatchObject({ effectiveStatus: "done" });
    expect(getCard(repository, "thread-b")).toMatchObject({ effectiveStatus: "done" });
    expect(publishChanged).toHaveBeenCalledTimes(1);
    expect(publishOrder).toHaveLength(1);
  });

  it("keeps repeated lookup failures unavailable until the first successful lookup", async () => {
    const source = new FakeBoardDataSource();
    source.projects = [{ id: "p", name: "Project" }];
    source.threadsByProject.set("p", [
      makeThread({ id: "t", projectId: "p", environmentId: "e", runtimeState: "idle" }),
    ]);
    source.pullRequestErrors.set("e", new Error("offline"));
    const { repository } = createRepositoryHarness();
    const publishChanged = vi.fn();
    const reconciler = createReconciler({ source, repository, publishChanged });

    await reconciler.reconcileAll();
    const first = repository.getBoard({});
    await reconciler.reconcileAll();
    expect(repository.getBoard({}).health).toBe("unavailable");
    expect(repository.getBoard({})).toEqual(first);
    expect(publishChanged).toHaveBeenCalledTimes(1);

    source.pullRequestErrors.clear();
    await reconciler.reconcileAll();
    expect(repository.getBoard({}).health).toBe("fresh");
  });

  it("reconciles without building full UI snapshots for individual lookups", async () => {
    const source = new FakeBoardDataSource();
    source.projects = [{ id: "p", name: "Project" }];
    const thread = makeThread({ id: "t", projectId: "p", environmentId: "e" });
    source.threadsByProject.set("p", [thread]);
    source.threadsById.set("t", thread);
    source.pullRequestErrors.set("e", new Error("offline"));
    const { repository } = createRepositoryHarness();
    const getBoard = vi.spyOn(repository, "getBoard");
    const reconciler = createReconciler({ source, repository, publishChanged: vi.fn() });

    await reconciler.reconcileAll();
    await reconciler.reconcileThread("t");
    expect(getBoard).not.toHaveBeenCalled();
  });
});

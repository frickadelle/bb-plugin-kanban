import { createFakePluginHost, type FakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import type { DataHealth, Lane, RuntimeState, TransitionSource } from "./domain";
import { BoardRepository } from "./repository";

const GENERATED_AT = 1_726_000_000_000;

interface TestCardInput {
  threadId: string;
  projectId?: string;
  environmentId?: string | null;
  title?: string;
  providerId?: string | null;
  runtimeState?: RuntimeState;
  effectiveStatus?: Lane;
  transitionSource?: TransitionSource;
  transitionReason?: string | null;
  threadUpdatedAt?: number;
}

const hostsToDispose: FakePluginHost[] = [];

afterEach(async () => {
  await Promise.all(hostsToDispose.splice(0).map((host) => host.harness.dispose()));
});

function createRepositoryHarness() {
  const host = createFakePluginHost({ pluginId: "kanban" });
  hostsToDispose.push(host);
  const repository = new BoardRepository(host.bb, () => GENERATED_AT);
  return { host, repository };
}

function makeCard(input: TestCardInput) {
  return {
    threadId: input.threadId,
    projectId: input.projectId ?? "project-alpha",
    environmentId: input.environmentId ?? null,
    title: input.title ?? `Card ${input.threadId}`,
    providerId: input.providerId ?? "openai",
    runtimeState: input.runtimeState ?? "created",
    effectiveStatus: input.effectiveStatus ?? "queued",
    transitionSource: input.transitionSource ?? "runtime",
    transitionReason: input.transitionReason ?? null,
    threadUpdatedAt: input.threadUpdatedAt ?? GENERATED_AT - 1000,
  };
}

function getTableNames(host: FakePluginHost) {
  return host.bb.storage
    .database()
    .prepare("select name from sqlite_master where type = 'table' order by name")
    .all() as Array<{ name: string }>;
}

describe("BoardRepository", () => {
  it("creates all tables and the singleton sync row during migration", () => {
    const { host, repository } = createRepositoryHarness();

    expect(getTableNames(host)).toEqual(
      expect.arrayContaining([
        { name: "_bb_migrations" },
        { name: "card_projection" },
        { name: "pr_snapshot" },
        { name: "project_catalog" },
        { name: "sync_state" },
      ]),
    );

    const syncRow = host.bb.storage
      .database()
      .prepare(
        "select id, revision, last_full_reconcile_at, last_successful_reconcile_at, last_reconcile_error from sync_state",
      )
      .get() as {
      id: number;
      revision: number;
      last_full_reconcile_at: number | null;
      last_successful_reconcile_at: number | null;
      last_reconcile_error: string | null;
    };

    expect(syncRow).toEqual({
      id: 1,
      revision: 0,
      last_full_reconcile_at: null,
      last_successful_reconcile_at: null,
      last_reconcile_error: null,
    });
    expect(repository.getRevision()).toBe(0);
  });

  it("upserts cards and maps them back into a board snapshot", async () => {
    const { repository } = createRepositoryHarness();

    await repository.replaceProjects([{ id: "project-alpha", name: "Alpha" }], GENERATED_AT);
    await repository.upsertCard(
      makeCard({
        threadId: "thread-1",
        environmentId: "env-1",
        title: "Ship ranking",
        providerId: "claude",
        runtimeState: "idle",
        effectiveStatus: "waiting",
      }),
    );

    expect(repository.getBoard({})).toEqual({
      revision: 2,
      generatedAt: GENERATED_AT,
      health: "fresh",
      projects: [{ id: "project-alpha", name: "Alpha" }],
      cards: [
        {
          threadId: "thread-1",
          projectId: "project-alpha",
          environmentId: "env-1",
          title: "Ship ranking",
          providerId: "claude",
          runtimeState: "idle",
          effectiveStatus: "waiting",
          transitionSource: "runtime",
          transitionReason: null,
          rank: 1024,
          threadUpdatedAt: GENERATED_AT - 1000,
          pullRequest: null,
        },
      ],
    });
  });

  it("treats an identical card upsert at a later wall-clock as a true no-op", async () => {
    const host = createFakePluginHost({ pluginId: "kanban" });
    hostsToDispose.push(host);
    let now = GENERATED_AT;
    const repository = new BoardRepository(host.bb, () => now);

    await repository.upsertCard(
      makeCard({
        threadId: "thread-1",
        environmentId: "env-1",
        runtimeState: "idle",
        effectiveStatus: "waiting",
      }),
    );

    const firstRevision = repository.getRevision();
    const firstRow = host.bb.storage
      .database()
      .prepare("select last_seen_at, updated_at from card_projection where thread_id = ?")
      .get("thread-1") as { last_seen_at: number; updated_at: number };

    now += 60_000;

    await repository.upsertCard(
      makeCard({
        threadId: "thread-1",
        environmentId: "env-1",
        runtimeState: "idle",
        effectiveStatus: "waiting",
      }),
    );

    const secondRow = host.bb.storage
      .database()
      .prepare("select last_seen_at, updated_at from card_projection where thread_id = ?")
      .get("thread-1") as { last_seen_at: number; updated_at: number };

    expect(repository.getRevision()).toBe(firstRevision);
    expect(secondRow).toEqual(firstRow);
  });

  it("increments revision exactly once for a persisted transition and stores source and reason", async () => {
    const { repository } = createRepositoryHarness();
    const sourceCard = makeCard({
      threadId: "thread-1",
      effectiveStatus: "queued",
    });

    await repository.upsertCard(sourceCard);
    const firstRevision = repository.getRevision();

    await repository.applyTransition("thread-1", {
      status: "blocked",
      source: "agent",
      reason: "Waiting for credentials",
    });

    expect(repository.getRevision()).toBe(firstRevision + 1);
    expect(repository.getBoard({}).cards[0]).toMatchObject({
      threadId: "thread-1",
      effectiveStatus: "blocked",
      transitionSource: "agent",
      transitionReason: "Waiting for credentials",
    });
  });

  it("places transitions at the top of a lane or before a requested card", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(makeCard({ threadId: "thread-a", effectiveStatus: "review" }));
    await repository.upsertCard(makeCard({ threadId: "thread-b", effectiveStatus: "review" }));
    await repository.upsertCard(makeCard({ threadId: "thread-c", effectiveStatus: "queued" }));

    await repository.applyTransition("thread-c", {
      status: "review",
      source: "agent",
      reason: null,
    });

    let reviewCards = repository
      .getBoard({})
      .cards.filter((card) => card.effectiveStatus === "review");
    expect(reviewCards.map((card) => card.threadId)).toEqual([
      "thread-c",
      "thread-a",
      "thread-b",
    ]);

    await repository.upsertCard(makeCard({ threadId: "thread-d", effectiveStatus: "queued" }));
    await repository.applyTransition(
      "thread-d",
      {
        status: "review",
        source: "human",
        reason: "Manual reorder",
      },
      "thread-b",
    );

    reviewCards = repository
      .getBoard({})
      .cards.filter((card) => card.effectiveStatus === "review");
    expect(reviewCards.map((card) => card.threadId)).toEqual([
      "thread-c",
      "thread-a",
      "thread-d",
      "thread-b",
    ]);
  });

  it("treats repeated same-lane apply on the top card as a true no-op", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(makeCard({ threadId: "thread-a", effectiveStatus: "review" }));
    await repository.upsertCard(makeCard({ threadId: "thread-b", effectiveStatus: "review" }));
    await repository.upsertCard(makeCard({ threadId: "thread-c", effectiveStatus: "queued" }));

    await repository.applyTransition("thread-c", {
      status: "review",
      source: "agent",
      reason: null,
    });

    const firstBoard = repository.getBoard({});
    const firstRevision = repository.getRevision();
    const firstTopCard = firstBoard.cards.find((card) => card.threadId === "thread-c");

    await repository.applyTransition("thread-c", {
      status: "review",
      source: "agent",
      reason: null,
    });

    const secondBoard = repository.getBoard({});
    const secondTopCard = secondBoard.cards.find((card) => card.threadId === "thread-c");

    expect(secondTopCard?.rank).toBe(firstTopCard?.rank);
    expect(repository.getRevision()).toBe(firstRevision);
    expect(
      secondBoard.cards
        .filter((card) => card.effectiveStatus === "review")
        .map((card) => card.threadId),
    ).toEqual(["thread-c", "thread-a", "thread-b"]);
  });

  it("preserves rank for same-lane metadata updates without explicit reordering", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(makeCard({ threadId: "thread-a", effectiveStatus: "review" }));
    await repository.upsertCard(makeCard({ threadId: "thread-b", effectiveStatus: "review" }));

    const beforeBoard = repository.getBoard({});
    const beforeCard = beforeBoard.cards.find((card) => card.threadId === "thread-b");
    const beforeRevision = repository.getRevision();

    await repository.applyTransition("thread-b", {
      status: "review",
      source: "human",
      reason: "Need reviewer",
    });

    const afterBoard = repository.getBoard({});
    const afterCard = afterBoard.cards.find((card) => card.threadId === "thread-b");

    expect(afterCard).toMatchObject({
      threadId: "thread-b",
      effectiveStatus: "review",
      transitionSource: "human",
      transitionReason: "Need reviewer",
      rank: beforeCard?.rank,
    });
    expect(repository.getRevision()).toBe(beforeRevision + 1);
    expect(
      afterBoard.cards
        .filter((card) => card.effectiveStatus === "review")
        .map((card) => card.threadId),
    ).toEqual(["thread-a", "thread-b"]);
  });

  it("compacts tight ranks transactionally before inserting into a crowded lane", async () => {
    const { host, repository } = createRepositoryHarness();

    await repository.upsertCard(makeCard({ threadId: "thread-a", effectiveStatus: "waiting" }));
    await repository.upsertCard(makeCard({ threadId: "thread-b", effectiveStatus: "waiting" }));
    await repository.upsertCard(makeCard({ threadId: "thread-c", effectiveStatus: "queued" }));

    host.bb.storage
      .database()
      .prepare("update card_projection set rank = case thread_id when 'thread-a' then 1 when 'thread-b' then 2 end where thread_id in ('thread-a', 'thread-b')")
      .run();

    await repository.applyTransition(
      "thread-c",
      {
        status: "waiting",
        source: "human",
        reason: "Manual priority",
      },
      "thread-b",
    );

    const waitingCards = repository
      .getBoard({})
      .cards.filter((card) => card.effectiveStatus === "waiting");
    expect(waitingCards).toMatchObject([
      { threadId: "thread-a", rank: 1024 },
      { threadId: "thread-c", rank: 1536 },
      { threadId: "thread-b", rank: 2048 },
    ]);
  });

  it("joins pull-request snapshots by environment id", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(
      makeCard({
        threadId: "thread-1",
        environmentId: "env-1",
        effectiveStatus: "review",
      }),
    );
    await repository.replacePullRequest({
      environmentId: "env-1",
      number: 42,
      title: "Add repository",
      url: "https://example.com/pr/42",
      state: "open",
      isDraft: false,
      health: "fresh",
      fetchedAt: GENERATED_AT - 10,
    });

    expect(repository.getBoard({}).cards[0].pullRequest).toEqual({
      environmentId: "env-1",
      number: 42,
      title: "Add repository",
      url: "https://example.com/pr/42",
      state: "open",
      isDraft: false,
      health: "fresh",
      fetchedAt: GENERATED_AT - 10,
      lastError: null,
    });
  });

  it("retains previous pull-request details when marking a snapshot unhealthy", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(
      makeCard({
        threadId: "thread-1",
        environmentId: "env-1",
        effectiveStatus: "review",
      }),
    );
    await repository.replacePullRequest({
      environmentId: "env-1",
      number: 7,
      title: "Keep existing details",
      url: "https://example.com/pr/7",
      state: "draft",
      isDraft: true,
      health: "fresh",
      fetchedAt: GENERATED_AT - 50,
    });

    await repository.markPullRequestUnhealthy("env-1", "stale", "Timed out");

    expect(repository.getBoard({}).cards[0].pullRequest).toEqual({
      environmentId: "env-1",
      number: 7,
      title: "Keep existing details",
      url: "https://example.com/pr/7",
      state: "draft",
      isDraft: true,
      health: "stale",
      fetchedAt: GENERATED_AT,
      lastError: "Timed out",
    });
  });

  it("represents unavailable pull-request data without fabricating missing details", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(
      makeCard({
        threadId: "thread-1",
        environmentId: "env-404",
        effectiveStatus: "waiting",
      }),
    );

    await repository.markPullRequestUnhealthy("env-404", "unavailable", "Provider offline");

    expect(repository.getBoard({}).cards[0].pullRequest).toEqual({
      environmentId: "env-404",
      number: null,
      title: null,
      url: null,
      state: "unavailable",
      isDraft: false,
      health: "unavailable",
      fetchedAt: GENERATED_AT,
      lastError: "Provider offline",
    });
  });

  it("represents an absent pull request without fabricating placeholder details", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(
      makeCard({
        threadId: "thread-1",
        environmentId: "env-none",
        effectiveStatus: "waiting",
      }),
    );

    await repository.replacePullRequest({
      environmentId: "env-none",
      number: 0,
      title: "",
      url: "",
      state: "none",
      isDraft: false,
      health: "fresh",
      fetchedAt: GENERATED_AT,
    });

    expect(repository.getBoard({}).cards[0].pullRequest).toEqual({
      environmentId: "env-none",
      number: null,
      title: null,
      url: null,
      state: "none",
      isDraft: false,
      health: "fresh",
      fetchedAt: GENERATED_AT,
      lastError: null,
    });
  });

  it("filters cards by project id", async () => {
    const { repository } = createRepositoryHarness();

    await repository.replaceProjects(
      [
        { id: "project-alpha", name: "Alpha" },
        { id: "project-beta", name: "Beta" },
      ],
      GENERATED_AT,
    );
    await repository.upsertCard(makeCard({ threadId: "thread-a", projectId: "project-alpha" }));
    await repository.upsertCard(makeCard({ threadId: "thread-b", projectId: "project-beta" }));

    expect(repository.getBoard({ projectId: "project-beta" }).cards.map((card) => card.threadId)).toEqual([
      "thread-b",
    ]);
  });

  it("filters attention cards to review and blocked lanes only", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(
      makeCard({
        threadId: "blocked-thread",
        effectiveStatus: "blocked",
      }),
    );
    await repository.upsertCard(
      makeCard({
        threadId: "review-thread",
        environmentId: "env-review",
        effectiveStatus: "review",
      }),
    );
    await repository.upsertCard(
      makeCard({
        threadId: "waiting-thread",
        environmentId: "env-waiting",
        effectiveStatus: "waiting",
      }),
    );
    await repository.replacePullRequest({
      environmentId: "env-waiting",
      number: 1,
      title: "Unavailable but not attention",
      url: "https://example.com/pr/1",
      state: "open",
      isDraft: false,
      health: "unavailable",
      fetchedAt: GENERATED_AT,
    });

    expect(repository.getBoard({ attentionOnly: true }).cards.map((card) => card.threadId)).toEqual([
      "review-thread",
      "blocked-thread",
    ]);
  });

  it("matches queries case-insensitively against title, project metadata, and provider", async () => {
    const { repository } = createRepositoryHarness();

    await repository.replaceProjects(
      [
        { id: "project-alpha", name: "Alpha Squad" },
        { id: "project-beta", name: "Operations Desk" },
      ],
      GENERATED_AT,
    );
    await repository.upsertCard(
      makeCard({
        threadId: "thread-a",
        title: "Alpha Feature",
        projectId: "project-alpha",
        providerId: "openai",
      }),
    );
    await repository.upsertCard(
      makeCard({
        threadId: "thread-b",
        title: "Beta Feature",
        projectId: "project-beta",
        providerId: "anthropic",
      }),
    );

    expect(repository.getBoard({ query: "alpha" }).cards.map((card) => card.threadId)).toEqual([
      "thread-a",
    ]);
    expect(repository.getBoard({ query: "operations" }).cards.map((card) => card.threadId)).toEqual([
      "thread-b",
    ]);
    expect(repository.getBoard({ query: "anthropic" }).cards.map((card) => card.threadId)).toEqual([
      "thread-b",
    ]);
  });

  it("orders cards by lane and then by rank", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(makeCard({ threadId: "done-thread", effectiveStatus: "done" }));
    await repository.upsertCard(makeCard({ threadId: "queued-thread", effectiveStatus: "queued" }));
    await repository.upsertCard(makeCard({ threadId: "review-a", effectiveStatus: "review" }));
    await repository.upsertCard(makeCard({ threadId: "review-b", effectiveStatus: "review" }));

    const cards = repository.getBoard({}).cards;
    expect(cards.map((card) => card.threadId)).toEqual([
      "queued-thread",
      "review-a",
      "review-b",
      "done-thread",
    ]);
  });

  it("preserves unseen cards when a full reconcile fails", async () => {
    const { host, repository } = createRepositoryHarness();

    await repository.upsertCard(makeCard({ threadId: "thread-a" }));
    await repository.upsertCard(makeCard({ threadId: "thread-b" }));
    const revisionBeforeFailure = repository.getRevision();

    await repository.recordReconcileFailure("API timeout");

    expect(repository.getBoard({}).cards.map((card) => card.threadId)).toEqual([
      "thread-a",
      "thread-b",
    ]);
    expect(repository.getRevision()).toBe(revisionBeforeFailure);

    const syncRow = host.bb.storage
      .database()
      .prepare("select last_reconcile_error from sync_state where id = 1")
      .get() as { last_reconcile_error: string | null };
    expect(syncRow.last_reconcile_error).toBe("API timeout");
  });

  it("does not bump revision when recording a reconcile failure repeatedly or clearing only the stored sync error", async () => {
    const host = createFakePluginHost({ pluginId: "kanban" });
    hostsToDispose.push(host);
    let now = GENERATED_AT;
    const repository = new BoardRepository(host.bb, () => now);

    await repository.upsertCard(makeCard({ threadId: "thread-a" }));
    const revisionAfterCardInsert = repository.getRevision();

    await repository.recordReconcileFailure("API timeout");
    const revisionAfterFailure = repository.getRevision();
    expect(revisionAfterFailure).toBe(revisionAfterCardInsert);

    now += 60_000;
    await repository.recordReconcileFailure("API timeout");
    expect(repository.getRevision()).toBe(revisionAfterFailure);

    now += 60_000;
    await repository.completeFullReconcile(["thread-a"], now);
    expect(repository.getRevision()).toBe(revisionAfterFailure);

    const syncRow = host.bb.storage
      .database()
      .prepare(
        "select last_full_reconcile_at, last_successful_reconcile_at, last_reconcile_error from sync_state where id = 1",
      )
      .get() as {
      last_full_reconcile_at: number | null;
      last_successful_reconcile_at: number | null;
      last_reconcile_error: string | null;
    };
    expect(syncRow).toEqual({
      last_full_reconcile_at: now,
      last_successful_reconcile_at: now,
      last_reconcile_error: null,
    });
  });

  it("does not bump revision when replacing identical projects at a later wall-clock", async () => {
    const host = createFakePluginHost({ pluginId: "kanban" });
    hostsToDispose.push(host);
    let now = GENERATED_AT;
    const repository = new BoardRepository(host.bb, () => now);

    await repository.replaceProjects([{ id: "project-alpha", name: "Alpha" }], now);

    const firstRevision = repository.getRevision();
    const firstRow = host.bb.storage
      .database()
      .prepare("select project_id, name, last_seen_at from project_catalog where project_id = ?")
      .get("project-alpha") as { project_id: string; name: string; last_seen_at: number };

    now += 60_000;
    await repository.replaceProjects([{ id: "project-alpha", name: "Alpha" }], now);

    const secondRow = host.bb.storage
      .database()
      .prepare("select project_id, name, last_seen_at from project_catalog where project_id = ?")
      .get("project-alpha") as { project_id: string; name: string; last_seen_at: number };

    expect(repository.getRevision()).toBe(firstRevision);
    expect(secondRow).toEqual(firstRow);
  });

  it("removes unseen cards after a successful full reconcile", async () => {
    const { host, repository } = createRepositoryHarness();

    await repository.upsertCard(makeCard({ threadId: "thread-a" }));
    await repository.upsertCard(makeCard({ threadId: "thread-b" }));

    await repository.completeFullReconcile(["thread-a"], GENERATED_AT + 500);

    expect(repository.getBoard({}).cards.map((card) => card.threadId)).toEqual([
      "thread-a",
    ]);

    const syncRow = host.bb.storage
      .database()
      .prepare(
        "select last_full_reconcile_at, last_successful_reconcile_at, last_reconcile_error from sync_state where id = 1",
      )
      .get() as {
      last_full_reconcile_at: number | null;
      last_successful_reconcile_at: number | null;
      last_reconcile_error: string | null;
    };
    expect(syncRow).toEqual({
      last_full_reconcile_at: GENERATED_AT + 500,
      last_successful_reconcile_at: GENERATED_AT + 500,
      last_reconcile_error: null,
    });
  });

  it("does not bump revision when completing an identical full reconcile at a later wall-clock", async () => {
    const host = createFakePluginHost({ pluginId: "kanban" });
    hostsToDispose.push(host);
    let now = GENERATED_AT;
    const repository = new BoardRepository(host.bb, () => now);

    await repository.upsertCard(makeCard({ threadId: "thread-a" }));
    const revisionAfterCardInsert = repository.getRevision();

    await repository.completeFullReconcile(["thread-a"], now);
    const firstRevision = repository.getRevision();
    expect(firstRevision).toBe(revisionAfterCardInsert);

    const firstSync = host.bb.storage
      .database()
      .prepare(
        "select last_full_reconcile_at, last_successful_reconcile_at, last_reconcile_error from sync_state where id = 1",
      )
      .get() as {
      last_full_reconcile_at: number | null;
      last_successful_reconcile_at: number | null;
      last_reconcile_error: string | null;
    };

    now += 60_000;
    await repository.completeFullReconcile(["thread-a"], now);

    const secondSync = host.bb.storage
      .database()
      .prepare(
        "select last_full_reconcile_at, last_successful_reconcile_at, last_reconcile_error from sync_state where id = 1",
      )
      .get() as {
      last_full_reconcile_at: number | null;
      last_successful_reconcile_at: number | null;
      last_reconcile_error: string | null;
    };

    expect(repository.getRevision()).toBe(firstRevision);
    expect(firstSync).toEqual({
      last_full_reconcile_at: GENERATED_AT,
      last_successful_reconcile_at: GENERATED_AT,
      last_reconcile_error: null,
    });
    expect(secondSync).toEqual({
      last_full_reconcile_at: now,
      last_successful_reconcile_at: now,
      last_reconcile_error: null,
    });
  });

  it("does not bump revision when replacing an identical pull request at a later wall-clock", async () => {
    const host = createFakePluginHost({ pluginId: "kanban" });
    hostsToDispose.push(host);
    let now = GENERATED_AT;
    const repository = new BoardRepository(host.bb, () => now);

    await repository.replacePullRequest({
      environmentId: "env-1",
      number: 42,
      title: "Same PR",
      url: "https://example.com/pr/42",
      state: "open",
      isDraft: false,
      health: "fresh",
      fetchedAt: now,
    });

    const firstRevision = repository.getRevision();
    const firstRow = host.bb.storage
      .database()
      .prepare(
        "select environment_id, number, title, url, state, is_draft, health, fetched_at, last_error from pr_snapshot where environment_id = ?",
      )
      .get("env-1") as {
      environment_id: string;
      number: number;
      title: string;
      url: string;
      state: string;
      is_draft: number;
      health: string;
      fetched_at: number;
      last_error: string | null;
    };

    now += 60_000;
    await repository.replacePullRequest({
      environmentId: "env-1",
      number: 42,
      title: "Same PR",
      url: "https://example.com/pr/42",
      state: "open",
      isDraft: false,
      health: "fresh",
      fetchedAt: now,
    });

    const secondRow = host.bb.storage
      .database()
      .prepare(
        "select environment_id, number, title, url, state, is_draft, health, fetched_at, last_error from pr_snapshot where environment_id = ?",
      )
      .get("env-1") as {
      environment_id: string;
      number: number;
      title: string;
      url: string;
      state: string;
      is_draft: number;
      health: string;
      fetched_at: number;
      last_error: string | null;
    };

    expect(repository.getRevision()).toBe(firstRevision);
    expect(secondRow).toEqual(firstRow);
  });

  it("removes cards idempotently", async () => {
    const { repository } = createRepositoryHarness();

    await repository.upsertCard(makeCard({ threadId: "thread-a" }));
    const revisionAfterInsert = repository.getRevision();

    await repository.removeCard("thread-a");
    const revisionAfterFirstRemove = repository.getRevision();
    await repository.removeCard("thread-a");

    expect(revisionAfterFirstRemove).toBe(revisionAfterInsert + 1);
    expect(repository.getRevision()).toBe(revisionAfterFirstRemove);
    expect(repository.getBoard({}).cards).toEqual([]);
  });
});

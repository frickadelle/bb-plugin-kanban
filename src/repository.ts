import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import {
  LANES,
  type BoardProject,
  type BoardSnapshot,
  type CardProjection,
  type DataHealth,
  type Lane,
  type PullRequestSnapshot,
  type RuntimeState,
  type Transition,
  type TransitionSource,
} from "./domain";
import {
  compactRanks,
  needsRankCompaction,
  rankForInsert,
  type RankedCard,
} from "./ranking";

const UNAVAILABLE_PR_SENTINELS = {
  number: 0,
  title: "",
  url: "",
} as const;

const MIGRATIONS = [
  `
    create table if not exists project_catalog (
      project_id text primary key,
      name text not null,
      last_seen_at integer not null
    )
  `,
  `
    create table if not exists card_projection (
      thread_id text primary key,
      project_id text not null,
      environment_id text,
      title text not null,
      provider_id text,
      runtime_state text not null,
      effective_status text not null,
      transition_source text not null,
      transition_reason text,
      rank integer not null,
      thread_updated_at integer not null,
      last_seen_at integer not null,
      created_at integer not null,
      updated_at integer not null
    )
  `,
  `
    create table if not exists pr_snapshot (
      environment_id text primary key,
      number integer not null,
      title text not null,
      url text not null,
      state text not null,
      is_draft integer not null,
      health text not null,
      fetched_at integer not null,
      last_error text
    )
  `,
  `
    create table if not exists sync_state (
      id integer primary key check (id = 1),
      revision integer not null,
      last_full_reconcile_at integer,
      last_successful_reconcile_at integer,
      last_reconcile_error text
    )
  `,
  `
    insert or ignore into sync_state (
      id,
      revision,
      last_full_reconcile_at,
      last_successful_reconcile_at,
      last_reconcile_error
    ) values (1, 0, null, null, null)
  `,
] as const;

export interface BoardFilters {
  projectId?: string;
  attentionOnly?: boolean;
  query?: string;
}

export interface UpsertCardInput {
  threadId: string;
  projectId: string;
  environmentId: string | null;
  title: string;
  providerId: string | null;
  runtimeState: RuntimeState;
  effectiveStatus: Lane;
  transitionSource: TransitionSource;
  transitionReason: string | null;
  threadUpdatedAt: number;
}

export interface ReplacePullRequestInput {
  environmentId: string;
  number: number;
  title: string;
  url: string;
  state: PullRequestSnapshot["state"];
  isDraft: boolean;
  health: DataHealth;
  fetchedAt: number;
}

interface CardRow {
  thread_id: string;
  project_id: string;
  environment_id: string | null;
  title: string;
  provider_id: string | null;
  runtime_state: RuntimeState;
  effective_status: Lane;
  transition_source: TransitionSource;
  transition_reason: string | null;
  rank: number;
  thread_updated_at: number;
}

interface PullRequestRow {
  environment_id: string;
  number: number;
  title: string;
  url: string;
  state: PullRequestSnapshot["state"];
  is_draft: number;
  health: DataHealth;
  fetched_at: number;
  last_error: string | null;
}

interface SyncStateRow {
  revision: number;
  last_full_reconcile_at: number | null;
  last_successful_reconcile_at: number | null;
  last_reconcile_error: string | null;
}

export class BoardRepository {
  private readonly db: Database.Database;

  constructor(
    bb: Pick<BbPluginApi, "storage">,
    private readonly now: () => number = Date.now,
  ) {
    this.db = bb.storage.database();
    bb.storage.migrate(this.db, [...MIGRATIONS]);
  }

  async upsertCard(card: UpsertCardInput): Promise<void> {
    const now = this.now();
    const existing = this.getCardRow(card.threadId);
    const rank =
      existing?.rank ??
      rankForInsert(this.getLaneRanks(card.effectiveStatus), null);

    const nextRow = {
      thread_id: card.threadId,
      project_id: card.projectId,
      environment_id: card.environmentId,
      title: card.title,
      provider_id: card.providerId,
      runtime_state: card.runtimeState,
      effective_status: card.effectiveStatus,
      transition_source: card.transitionSource,
      transition_reason: card.transitionReason,
      rank,
      thread_updated_at: card.threadUpdatedAt,
      last_seen_at: now,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    if (
      existing &&
      existing.project_id === nextRow.project_id &&
      existing.environment_id === nextRow.environment_id &&
      existing.title === nextRow.title &&
      existing.provider_id === nextRow.provider_id &&
      existing.runtime_state === nextRow.runtime_state &&
      existing.effective_status === nextRow.effective_status &&
      existing.transition_source === nextRow.transition_source &&
      existing.transition_reason === nextRow.transition_reason &&
      existing.rank === nextRow.rank &&
      existing.thread_updated_at === nextRow.thread_updated_at
    ) {
      return;
    }

    this.transaction(() => {
      this.db
        .prepare(
          `
            insert into card_projection (
              thread_id,
              project_id,
              environment_id,
              title,
              provider_id,
              runtime_state,
              effective_status,
              transition_source,
              transition_reason,
              rank,
              thread_updated_at,
              last_seen_at,
              created_at,
              updated_at
            ) values (
              @thread_id,
              @project_id,
              @environment_id,
              @title,
              @provider_id,
              @runtime_state,
              @effective_status,
              @transition_source,
              @transition_reason,
              @rank,
              @thread_updated_at,
              @last_seen_at,
              @created_at,
              @updated_at
            )
            on conflict(thread_id) do update set
              project_id = excluded.project_id,
              environment_id = excluded.environment_id,
              title = excluded.title,
              provider_id = excluded.provider_id,
              runtime_state = excluded.runtime_state,
              effective_status = excluded.effective_status,
              transition_source = excluded.transition_source,
              transition_reason = excluded.transition_reason,
              rank = excluded.rank,
              thread_updated_at = excluded.thread_updated_at,
              last_seen_at = excluded.last_seen_at,
              updated_at = excluded.updated_at
          `,
        )
        .run(nextRow);
      this.bumpRevision();
    });
  }

  async replaceProjects(projects: readonly BoardProject[], seenAt: number): Promise<void> {
    const existing = this.db
      .prepare(
        "select project_id, name, last_seen_at from project_catalog order by project_id",
      )
      .all() as Array<{ project_id: string; name: string; last_seen_at: number }>;
    const existingSemantic = existing.map(({ project_id, name }) => ({
      project_id,
      name,
    }));
    const next = [...projects]
      .map((project) => ({
        project_id: project.id,
        name: project.name,
        last_seen_at: seenAt,
      }))
      .sort((left, right) => left.project_id.localeCompare(right.project_id));
    const nextSemantic = next.map(({ project_id, name }) => ({
      project_id,
      name,
    }));

    if (JSON.stringify(existingSemantic) === JSON.stringify(nextSemantic)) {
      return;
    }

    this.transaction(() => {
      this.db.prepare("delete from project_catalog").run();
      const insert = this.db.prepare(
        "insert into project_catalog (project_id, name, last_seen_at) values (@project_id, @name, @last_seen_at)",
      );
      for (const project of next) {
        insert.run(project);
      }
      this.bumpRevision();
    });
  }

  async applyTransition(
    threadId: string,
    transition: Transition,
    beforeThreadId?: string,
  ): Promise<void> {
    const existing = this.getCardRow(threadId);
    if (!existing) {
      return;
    }

    this.transaction(() => {
      const preservesRank =
        existing.effective_status === transition.status &&
        beforeThreadId === undefined;
      let nextRank = existing.rank;

      if (!preservesRank) {
        const targetBeforeThreadId =
          beforeThreadId ?? this.getLaneRanks(transition.status, threadId)[0]?.threadId ?? null;
        let laneCards = this.getLaneRanks(transition.status, threadId);

        if (needsRankCompaction(laneCards, targetBeforeThreadId)) {
          laneCards = this.rewriteLaneRanks(transition.status, laneCards);
        }

        nextRank = rankForInsert(laneCards, targetBeforeThreadId);
      }

      const changed =
        existing.effective_status !== transition.status ||
        existing.transition_source !== transition.source ||
        existing.transition_reason !== transition.reason ||
        existing.rank !== nextRank;

      if (!changed) {
        return;
      }

      this.db
        .prepare(
          `
            update card_projection
            set effective_status = ?,
                transition_source = ?,
                transition_reason = ?,
                rank = ?,
                updated_at = ?
            where thread_id = ?
          `,
        )
        .run(
          transition.status,
          transition.source,
          transition.reason,
          nextRank,
          this.now(),
          threadId,
        );
      this.bumpRevision();
    });
  }

  async replacePullRequest(snapshot: ReplacePullRequestInput): Promise<void> {
    const existing = this.getPullRequestRow(snapshot.environmentId);
    const nextRow = {
      environment_id: snapshot.environmentId,
      number: snapshot.number,
      title: snapshot.title,
      url: snapshot.url,
      state: snapshot.state,
      is_draft: snapshot.isDraft ? 1 : 0,
      health: snapshot.health,
      fetched_at: snapshot.fetchedAt,
      last_error: null,
    };

    if (
      existing &&
      existing.number === nextRow.number &&
      existing.title === nextRow.title &&
      existing.url === nextRow.url &&
      existing.state === nextRow.state &&
      existing.is_draft === nextRow.is_draft &&
      existing.health === nextRow.health &&
      existing.last_error === nextRow.last_error
    ) {
      return;
    }

    this.transaction(() => {
      this.db
        .prepare(
          `
            insert into pr_snapshot (
              environment_id,
              number,
              title,
              url,
              state,
              is_draft,
              health,
              fetched_at,
              last_error
            ) values (
              @environment_id,
              @number,
              @title,
              @url,
              @state,
              @is_draft,
              @health,
              @fetched_at,
              @last_error
            )
            on conflict(environment_id) do update set
              number = excluded.number,
              title = excluded.title,
              url = excluded.url,
              state = excluded.state,
              is_draft = excluded.is_draft,
              health = excluded.health,
              fetched_at = excluded.fetched_at,
              last_error = excluded.last_error
          `,
        )
        .run(nextRow);
      this.bumpRevision();
    });
  }

  async markPullRequestUnhealthy(
    environmentId: string,
    health: DataHealth,
    error: string,
  ): Promise<void> {
    const existing = this.getPullRequestRow(environmentId);
    const nextRow = {
      environment_id: environmentId,
      number: existing?.number ?? UNAVAILABLE_PR_SENTINELS.number,
      title: existing?.title ?? UNAVAILABLE_PR_SENTINELS.title,
      url: existing?.url ?? UNAVAILABLE_PR_SENTINELS.url,
      state: existing?.state ?? "unavailable",
      is_draft: existing?.is_draft ?? 0,
      health,
      fetched_at: this.now(),
      last_error: error,
    };

    if (
      existing &&
      existing.number === nextRow.number &&
      existing.title === nextRow.title &&
      existing.url === nextRow.url &&
      existing.state === nextRow.state &&
      existing.is_draft === nextRow.is_draft &&
      existing.health === nextRow.health &&
      existing.last_error === nextRow.last_error
    ) {
      return;
    }

    this.transaction(() => {
      this.db
        .prepare(
          `
            insert into pr_snapshot (
              environment_id,
              number,
              title,
              url,
              state,
              is_draft,
              health,
              fetched_at,
              last_error
            ) values (
              @environment_id,
              @number,
              @title,
              @url,
              @state,
              @is_draft,
              @health,
              @fetched_at,
              @last_error
            )
            on conflict(environment_id) do update set
              number = excluded.number,
              title = excluded.title,
              url = excluded.url,
              state = excluded.state,
              is_draft = excluded.is_draft,
              health = excluded.health,
              fetched_at = excluded.fetched_at,
              last_error = excluded.last_error
          `,
        )
        .run(nextRow);
      this.bumpRevision();
    });
  }

  async removeCard(threadId: string): Promise<void> {
    const result = this.transaction(() => {
      const info = this.db
        .prepare("delete from card_projection where thread_id = ?")
        .run(threadId);
      if (info.changes === 0) {
        return 0;
      }
      this.bumpRevision();
      return info.changes;
    });

    void result;
  }

  async completeFullReconcile(
    seenThreadIds: readonly string[],
    completedAt: number,
  ): Promise<void> {
    const seen = new Set(seenThreadIds);
    this.transaction(() => {
      let removed = 0;
      if (seen.size === 0) {
        removed = this.db.prepare("delete from card_projection").run().changes;
      } else {
        const rows = this.db
          .prepare("select thread_id from card_projection")
          .all() as Array<{ thread_id: string }>;
        const remove = this.db.prepare("delete from card_projection where thread_id = ?");
        for (const row of rows) {
          if (!seen.has(row.thread_id)) {
            removed += remove.run(row.thread_id).changes;
          }
        }
      }

      const sync = this.getSyncState();
      const hasSyncMetadataChange =
        sync.last_full_reconcile_at !== completedAt ||
        sync.last_successful_reconcile_at !== completedAt ||
        sync.last_reconcile_error !== null;
      if (!hasSyncMetadataChange && removed === 0) {
        return;
      }

      this.db
        .prepare(
          `
            update sync_state
            set last_full_reconcile_at = ?,
                last_successful_reconcile_at = ?,
                last_reconcile_error = null
            where id = 1
          `,
        )
        .run(completedAt, completedAt);

      if (removed > 0) {
        this.bumpRevision();
      }
    });
  }

  async recordReconcileFailure(error: string): Promise<void> {
    this.transaction(() => {
      const sync = this.getSyncState();
      if (sync.last_reconcile_error === error) {
        return;
      }

      this.db
        .prepare("update sync_state set last_reconcile_error = ? where id = 1")
        .run(error);
    });
  }

  getBoard(filters: BoardFilters): BoardSnapshot {
    const projects = (this.db
      .prepare(
        "select project_id, name from project_catalog order by name collate nocase, project_id",
      )
      .all() as Array<{ project_id: string; name: string }>).map((project) => ({
      id: project.project_id,
      name: project.name,
    }));
    const projectNamesById = new Map(projects.map((project) => [project.id, project.name]));

    const cards = this.loadCards()
      .filter((card) => this.matchesProject(card, filters.projectId))
      .filter((card) => this.matchesAttention(card, filters.attentionOnly))
      .filter((card) => this.matchesQuery(card, filters.query, projectNamesById.get(card.projectId)))
      .sort((left, right) => {
        const laneOrder =
          LANES.indexOf(left.effectiveStatus) - LANES.indexOf(right.effectiveStatus);
        if (laneOrder !== 0) {
          return laneOrder;
        }

        if (left.rank !== right.rank) {
          return left.rank - right.rank;
        }

        return left.threadId.localeCompare(right.threadId);
      });

    return {
      revision: this.getRevision(),
      generatedAt: this.now(),
      health: aggregateHealth(cards.map((card) => card.pullRequest?.health ?? "fresh")),
      projects,
      cards,
    };
  }

  getRevision(): number {
    return this.getSyncState().revision;
  }

  private getCardRow(threadId: string): (CardRow & {
    last_seen_at: number;
    created_at: number;
    updated_at: number;
  }) | undefined {
    return this.db
      .prepare("select * from card_projection where thread_id = ?")
      .get(threadId) as
      | (CardRow & { last_seen_at: number; created_at: number; updated_at: number })
      | undefined;
  }

  private getPullRequestRow(environmentId: string): PullRequestRow | undefined {
    return this.db
      .prepare("select * from pr_snapshot where environment_id = ?")
      .get(environmentId) as PullRequestRow | undefined;
  }

  private getSyncState(): SyncStateRow {
    return this.db
      .prepare(
        `
          select revision, last_full_reconcile_at, last_successful_reconcile_at, last_reconcile_error
          from sync_state
          where id = 1
        `,
      )
      .get() as SyncStateRow;
  }

  private loadCards(): CardProjection[] {
    const rows = this.db
      .prepare(
        `
          select
            c.thread_id,
            c.project_id,
            c.environment_id,
            c.title,
            c.provider_id,
            c.runtime_state,
            c.effective_status,
            c.transition_source,
            c.transition_reason,
            c.rank,
            c.thread_updated_at,
            p.environment_id as pr_environment_id,
            p.number as pr_number,
            p.title as pr_title,
            p.url as pr_url,
            p.state as pr_state,
            p.is_draft as pr_is_draft,
            p.health as pr_health,
            p.fetched_at as pr_fetched_at,
            p.last_error as pr_last_error
          from card_projection c
          left join pr_snapshot p on p.environment_id = c.environment_id
        `,
      )
      .all() as Array<
      CardRow & {
        pr_environment_id: string | null;
        pr_number: number | null;
        pr_title: string | null;
        pr_url: string | null;
        pr_state: PullRequestSnapshot["state"] | null;
        pr_is_draft: number | null;
        pr_health: DataHealth | null;
        pr_fetched_at: number | null;
        pr_last_error: string | null;
      }
    >;

    return rows.map((row) => ({
      ...(() => {
        const hasPlaceholderPullRequest =
          (row.pr_state === "unavailable" || row.pr_state === "none") &&
          row.pr_number === UNAVAILABLE_PR_SENTINELS.number &&
          row.pr_title === UNAVAILABLE_PR_SENTINELS.title &&
          row.pr_url === UNAVAILABLE_PR_SENTINELS.url;

        return {
      threadId: row.thread_id,
      projectId: row.project_id,
      environmentId: row.environment_id,
      title: row.title,
      providerId: row.provider_id,
      runtimeState: row.runtime_state,
      effectiveStatus: row.effective_status,
      transitionSource: row.transition_source,
      transitionReason: row.transition_reason,
      rank: row.rank,
      threadUpdatedAt: row.thread_updated_at,
      pullRequest:
        row.pr_environment_id === null
          ? null
          : {
              environmentId: row.pr_environment_id,
              number: hasPlaceholderPullRequest ? null : row.pr_number,
              title: hasPlaceholderPullRequest ? null : row.pr_title,
              url: hasPlaceholderPullRequest ? null : row.pr_url,
              state: row.pr_state!,
              isDraft: Boolean(row.pr_is_draft),
              health: row.pr_health!,
              fetchedAt: row.pr_fetched_at!,
              lastError: row.pr_last_error,
            },
        };
      })(),
    }));
  }

  private getLaneRanks(status: Lane, excludeThreadId?: string): RankedCard[] {
    return (this.db
      .prepare(
        `
          select thread_id, rank
          from card_projection
          where effective_status = ?
            and (? is null or thread_id != ?)
          order by rank, thread_id
        `,
      )
      .all(status, excludeThreadId ?? null, excludeThreadId ?? null) as Array<{
      thread_id: string;
      rank: number;
    }>).map((row) => ({
      threadId: row.thread_id,
      rank: row.rank,
    }));
  }

  private rewriteLaneRanks(status: Lane, laneCards: RankedCard[]): RankedCard[] {
    const compacted = compactRanks(laneCards);
    const update = this.db.prepare(
      "update card_projection set rank = ?, updated_at = ? where thread_id = ?",
    );
    const now = this.now();
    for (const card of compacted) {
      update.run(card.rank, now, card.threadId);
    }
    return compacted;
  }

  private bumpRevision(): void {
    this.db
      .prepare("update sync_state set revision = revision + 1 where id = 1")
      .run();
  }

  private transaction<T>(work: () => T): T {
    return this.db.transaction(work)();
  }

  private matchesProject(card: CardProjection, projectId: string | undefined): boolean {
    return projectId === undefined || card.projectId === projectId;
  }

  private matchesAttention(
    card: CardProjection,
    attentionOnly: boolean | undefined,
  ): boolean {
    if (!attentionOnly) {
      return true;
    }

    return card.effectiveStatus === "review" || card.effectiveStatus === "blocked";
  }

  private matchesQuery(
    card: CardProjection,
    query: string | undefined,
    projectName: string | undefined,
  ): boolean {
    if (!query) {
      return true;
    }

    const normalizedQuery = query.toLocaleLowerCase();
    return (
      card.title.toLocaleLowerCase().includes(normalizedQuery) ||
      card.projectId.toLocaleLowerCase().includes(normalizedQuery) ||
      (projectName?.toLocaleLowerCase().includes(normalizedQuery) ?? false) ||
      (card.providerId?.toLocaleLowerCase().includes(normalizedQuery) ?? false)
    );
  }
}

function aggregateHealth(healths: readonly DataHealth[]): DataHealth {
  if (healths.includes("unavailable")) {
    return "unavailable";
  }

  if (healths.includes("stale")) {
    return "stale";
  }

  return "fresh";
}

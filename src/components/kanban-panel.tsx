import { useMemo, useState } from "react";
import { Button } from "../../components/ui/button";
import type { Lane } from "../domain";
import { KanbanBoard } from "./kanban-board";
import { BoardToolbar } from "./board-toolbar";
import { useBoard } from "../hooks/use-board";

export function KanbanPanel() {
  const [projectId, setProjectId] = useState("");
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [query, setQuery] = useState("");
  const [compactLane, setCompactLane] = useState<Lane>("working");
  const {
    snapshot,
    loading,
    refreshing,
    error,
    refresh,
    moveCard,
    navigate,
    connectionState,
  } = useBoard({
    projectId: projectId || undefined,
    attentionOnly,
    query,
  });

  const cards = snapshot?.cards ?? [];
  const projects = snapshot?.projects ?? [];
  const projectNames = useMemo(
    () => Object.fromEntries(projects.map((project) => [project.id, project.name])),
    [projects],
  );
  const boardHealth = snapshot?.health ?? "fresh";
  const generatedAt = snapshot?.generatedAt ?? null;
  const hasCards = cards.length > 0;

  const emptyMessage = useMemo(() => {
    if (loading) {
      return "Loading board";
    }
    if (error) {
      return "Unable to load the board";
    }
    if (!hasCards) {
      return "No cards match these filters";
    }
    return null;
  }, [error, hasCards, loading]);

  return (
    <main className="kanban-shell">
      <BoardToolbar
        projects={projects}
        projectId={projectId}
        attentionOnly={attentionOnly}
        query={query}
        onProjectChange={setProjectId}
        onAttentionToggle={() => setAttentionOnly((value) => !value)}
        onQueryChange={setQuery}
        connectionState={connectionState}
        health={boardHealth}
        generatedAt={generatedAt}
        onRefresh={() => {
          void refresh();
        }}
        refreshing={refreshing}
      />
      {error && snapshot === null ? (
        <section className="kanban-state" aria-live="polite">
          <h1 className="kanban-state__title">{emptyMessage}</h1>
          <p className="kanban-state__copy">{error}</p>
          <Button variant="outline" size="sm" type="button" onClick={() => void refresh()}>
            Retry
          </Button>
        </section>
      ) : loading && snapshot === null ? (
        <section className="kanban-state" aria-live="polite">
          <h1 className="kanban-state__title">Loading board</h1>
          <p className="kanban-state__copy">Fetching live thread state and pull requests.</p>
        </section>
      ) : (
        <>
          {error ? (
            <section className="kanban-state" aria-live="polite">
              <h1 className="kanban-state__title">Unable to refresh the board</h1>
              <p className="kanban-state__copy">{error}</p>
              <Button variant="outline" size="sm" type="button" onClick={() => void refresh()}>
                Retry
              </Button>
            </section>
          ) : null}
          {!hasCards ? (
        <section className="kanban-state" aria-live="polite">
          <h1 className="kanban-state__title">No cards match these filters</h1>
          <p className="kanban-state__copy">Try widening the project, attention, or search scope.</p>
        </section>
          ) : (
            <KanbanBoard
              cards={cards}
              projectNames={projectNames}
              compactLane={compactLane}
              onCompactLaneChange={setCompactLane}
              onMoveCard={moveCard}
              onOpenThread={(threadId) => navigate.toThread(threadId)}
            />
          )}
        </>
      )}
    </main>
  );
}

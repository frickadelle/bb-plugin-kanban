import { useDroppable } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy, useSortable } from "@dnd-kit/sortable";
import type { CardProjection, Lane } from "../domain";
import { LANES } from "../domain";
import { AgentCard } from "./agent-card";

interface KanbanLaneProps {
  lane: Lane;
  title: string;
  cards: CardProjection[];
  projectNames: Record<string, string>;
  onOpenThread: (threadId: string) => void;
  onMoveCard: (threadId: string, status: Lane, beforeThreadId?: string | null) => Promise<void>;
}

export function KanbanLane({
  lane,
  title,
  cards,
  projectNames,
  onOpenThread,
  onMoveCard,
}: KanbanLaneProps) {
  const { setNodeRef } = useDroppable({
    id: `lane:${lane}`,
  });

  return (
    <section className="kanban-lane" data-lane={lane} aria-labelledby={`kanban-lane-${lane}`}>
      <header className="kanban-lane__header">
        <h2 id={`kanban-lane-${lane}`} className="kanban-lane__title">
          {title}
        </h2>
        <span className="kanban-lane__count">{cards.length}</span>
      </header>
      <SortableContext items={cards.map((card) => card.threadId)} strategy={verticalListSortingStrategy}>
        <ol ref={setNodeRef} className="kanban-lane__list" data-lane={lane}>
          {cards.map((card) => (
            <SortableAgentCard
              key={card.threadId}
              card={card}
              projectName={projectNames[card.projectId] ?? card.projectId}
              onOpenThread={onOpenThread}
              onMoveCard={onMoveCard}
            />
          ))}
        </ol>
      </SortableContext>
    </section>
  );
}

function SortableAgentCard({
  card,
  projectName,
  onOpenThread,
  onMoveCard,
}: {
  card: CardProjection;
  projectName: string;
  onOpenThread: (threadId: string) => void;
  onMoveCard: (threadId: string, status: Lane, beforeThreadId?: string | null) => Promise<void>;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id: card.threadId,
  });

  const laneIndex = LANES.indexOf(card.effectiveStatus);

  return (
    <AgentCard
      card={card}
      projectName={projectName}
      onOpenThread={onOpenThread}
      onMoveLeft={() => void onMoveCard(card.threadId, LANES[laneIndex - 1]!, null)}
      onMoveRight={() => void onMoveCard(card.threadId, LANES[laneIndex + 1]!, null)}
      canMoveLeft={laneIndex > 0}
      canMoveRight={laneIndex < LANES.length - 1}
      setNodeRef={setNodeRef}
      setActivatorNodeRef={setActivatorNodeRef}
      dragAttributes={attributes}
      dragListeners={listeners}
      isDragging={isDragging}
      transform={transform}
      transition={transition}
    />
  );
}

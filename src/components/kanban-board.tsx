import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  type DragEndEvent,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useEffect, useRef, useState } from "react";
import { Button } from "../../components/ui/button";
import { useIsCompactViewport } from "../../components/ui/hooks/use-compact-viewport";
import type { CardProjection, Lane } from "../domain";
import { LANES } from "../domain";
import { KanbanLane } from "./kanban-lane";

const LANE_TITLES: Record<Lane, string> = {
  queued: "Queued",
  working: "Working",
  waiting: "Waiting",
  review: "Review",
  blocked: "Blocked",
  done: "Done",
};

interface KanbanBoardProps {
  cards: CardProjection[];
  projectNames: Record<string, string>;
  compactLane: Lane;
  onCompactLaneChange: (lane: Lane) => void;
  onOpenThread: (threadId: string) => void;
  onMoveCard: (threadId: string, status: Lane, beforeThreadId?: string | null) => Promise<void>;
}

interface ResolvedMove {
  threadId: string;
  status: Lane;
  beforeThreadId: string | null;
}

export function resolveMoveFromDrag({
  activeThreadId,
  overId,
  cards,
}: {
  activeThreadId: string;
  overId: string | null;
  cards: CardProjection[];
}): ResolvedMove | null {
  if (!overId || overId === activeThreadId) {
    return null;
  }

  if (overId.startsWith("lane:")) {
    return {
      threadId: activeThreadId,
      status: overId.replace("lane:", "") as Lane,
      beforeThreadId: null,
    };
  }

  const overCard = cards.find((card) => card.threadId === overId);
  if (!overCard) {
    return null;
  }

  return {
    threadId: activeThreadId,
    status: overCard.effectiveStatus,
    beforeThreadId: overCard.threadId,
  };
}

export function KanbanBoard({
  cards,
  projectNames,
  compactLane,
  onCompactLaneChange,
  onOpenThread,
  onMoveCard,
}: KanbanBoardProps) {
  const isCompactViewport = useIsCompactViewport();
  const [announcement, setAnnouncement] = useState("");
  const initializedCompactLane = useRef(false);
  const previousCards = useRef(cards);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 120, tolerance: 8 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const lanes = LANES.map((lane) => ({
    lane,
    title: LANE_TITLES[lane],
    cards: cards.filter((card) => card.effectiveStatus === lane),
  }));
  const visibleCards = isCompactViewport
    ? cards.filter((card) => card.effectiveStatus === compactLane)
    : cards;

  useEffect(() => {
    const cardsChanged = previousCards.current !== cards;
    previousCards.current = cards;

    if (!isCompactViewport) {
      initializedCompactLane.current = false;
      return;
    }

    const selectedLaneHasCards = cards.some(
      (card) => card.effectiveStatus === compactLane,
    );
    const shouldSelectInitialLane = !initializedCompactLane.current;
    const shouldRecoverAfterDataChange = cardsChanged && !selectedLaneHasCards;

    if (
      cards.length === 0 ||
      (!shouldSelectInitialLane && !shouldRecoverAfterDataChange)
    ) {
      return;
    }

    initializedCompactLane.current = true;
    if (selectedLaneHasCards) {
      return;
    }

    const firstPopulatedLane = LANES.find((lane) =>
      cards.some((card) => card.effectiveStatus === lane),
    );
    if (firstPopulatedLane) {
      onCompactLaneChange(firstPopulatedLane);
    }
  }, [cards, compactLane, isCompactViewport, onCompactLaneChange]);

  async function performMove(threadId: string, status: Lane, beforeThreadId?: string | null) {
    const card = cards.find((entry) => entry.threadId === threadId);
    if (!card) {
      return;
    }

    try {
      await onMoveCard(threadId, status, beforeThreadId ?? null);
      setAnnouncement(`Moved ${card.title} to ${LANE_TITLES[status]}`);
    } catch (cause) {
      setAnnouncement(cause instanceof Error ? cause.message : "Move failed");
      requestAnimationFrame(() => {
        document.getElementById(`kanban-card-open-${threadId}`)?.focus();
      });
    }
  }

  async function handleDragEnd(event: DragEndEvent) {
    const resolved = resolveMoveFromDrag({
      activeThreadId: String(event.active.id),
      overId: event.over ? String(event.over.id) : null,
      cards: visibleCards,
    });

    if (!resolved) {
      return;
    }

    await performMove(
      resolved.threadId,
      resolved.status,
      resolved.beforeThreadId,
    );
  }

  if (isCompactViewport) {
    const selectedLane = lanes.find((entry) => entry.lane === compactLane) ?? lanes[0];
    const tabPanelId = `kanban-panel-${selectedLane.lane}`;

    function focusLane(nextIndex: number) {
      const nextLane = lanes[(nextIndex + lanes.length) % lanes.length];
      onCompactLaneChange(nextLane.lane);
      requestAnimationFrame(() => {
        document.getElementById(`kanban-tab-${nextLane.lane}`)?.focus();
      });
    }

    return (
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <div className="kanban-board kanban-board--compact">
          <div className="kanban-board__selector" role="tablist" aria-label="Lane selector">
            {lanes.map((entry, index) => (
              <Button
                key={entry.lane}
                id={`kanban-tab-${entry.lane}`}
                type="button"
                size="sm"
                variant={entry.lane === selectedLane.lane ? "secondary" : "ghost"}
                role="tab"
                aria-selected={entry.lane === selectedLane.lane}
                aria-controls={entry.lane === selectedLane.lane ? tabPanelId : undefined}
                tabIndex={entry.lane === selectedLane.lane ? 0 : -1}
                onClick={() => onCompactLaneChange(entry.lane)}
                onKeyDown={(event) => {
                  if (event.key === "ArrowRight") {
                    event.preventDefault();
                    focusLane(index + 1);
                  } else if (event.key === "ArrowLeft") {
                    event.preventDefault();
                    focusLane(index - 1);
                  } else if (event.key === "Home") {
                    event.preventDefault();
                    focusLane(0);
                  } else if (event.key === "End") {
                    event.preventDefault();
                    focusLane(lanes.length - 1);
                  }
                }}
              >
                {entry.title} {entry.cards.length}
              </Button>
            ))}
          </div>
          <div
            id={tabPanelId}
            role="tabpanel"
            aria-labelledby={`kanban-tab-${selectedLane.lane}`}
            tabIndex={0}
          >
            <KanbanLane
              lane={selectedLane.lane}
              title={selectedLane.title}
              cards={selectedLane.cards}
              projectNames={projectNames}
              onOpenThread={onOpenThread}
              onMoveCard={performMove}
            />
          </div>
          <p className="kanban-live-region" aria-live="polite">
            {announcement}
          </p>
        </div>
      </DndContext>
    );
  }

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
      <div className="kanban-board" role="region" aria-label="Kanban board">
        {lanes.map((entry) => (
          <KanbanLane
            key={entry.lane}
            lane={entry.lane}
            title={entry.title}
            cards={entry.cards}
            projectNames={projectNames}
            onOpenThread={onOpenThread}
            onMoveCard={performMove}
          />
        ))}
      </div>
      <p className="kanban-live-region" aria-live="polite">
        {announcement}
      </p>
    </DndContext>
  );
}

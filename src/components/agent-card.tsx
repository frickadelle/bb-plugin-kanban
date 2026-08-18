import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { Button } from "../../components/ui/button";
import { COARSE_POINTER_COMPACT_ICON_BUTTON_CLASS } from "../../components/ui/coarse-pointer-sizing";
import { Icon } from "../../components/ui/icon";
import type { CardProjection } from "../domain";
import type { Lane } from "../domain";

interface AgentCardProps {
  card: CardProjection;
  projectName: string;
  onOpenThread: (threadId: string) => void;
  onMoveLeft: (card: CardProjection) => void;
  onMoveRight: (card: CardProjection) => void;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  setNodeRef?: (element: HTMLElement | null) => void;
  setActivatorNodeRef?: (element: HTMLElement | null) => void;
  dragAttributes?: DraggableAttributes;
  dragListeners?: DraggableSyntheticListeners;
  isDragging?: boolean;
  transform?: Parameters<typeof CSS.Transform.toString>[0];
  transition?: string | null;
}

function formatRuntimeLabel(runtimeState: CardProjection["runtimeState"]) {
  return runtimeState.replaceAll("_", " ");
}

function formatPrLabel(card: CardProjection) {
  if (card.pullRequest === null || card.pullRequest.state === "none") {
    return { kind: "plain" as const, text: "No PR", href: null };
  }

  if (card.pullRequest.health === "unavailable" || card.pullRequest.state === "unavailable") {
    return { kind: "plain" as const, text: "PR unavailable", href: null };
  }

  const base = card.pullRequest.number === null ? "PR" : `PR #${card.pullRequest.number}`;
  if (card.pullRequest.health === "stale") {
    return { kind: "plain" as const, text: `Stale ${base}`, href: null };
  }

  return {
    kind: "link" as const,
    text: base,
    href: card.pullRequest.url,
  };
}

export function AgentCard({
  card,
  projectName,
  onOpenThread,
  onMoveLeft,
  onMoveRight,
  canMoveLeft,
  canMoveRight,
  setNodeRef,
  setActivatorNodeRef,
  dragAttributes,
  dragListeners,
  isDragging = false,
  transform,
  transition,
}: AgentCardProps) {
  const pr = formatPrLabel(card);
  const style = {
    transform: CSS.Transform.toString(transform ?? null),
    transition: transition ?? undefined,
  };

  return (
    <li
      ref={setNodeRef}
      className={`kanban-card${isDragging ? " kanban-card--dragging" : ""}`}
      style={style}
    >
      <div className="kanban-card__header">
        <Button
          id={`kanban-card-open-${card.threadId}`}
          type="button"
          variant="ghost"
          size="sm"
          className="kanban-card__open"
          aria-label={`Open thread ${card.title}`}
          onClick={() => onOpenThread(card.threadId)}
        >
          {card.title}
        </Button>
        <Button
          ref={setActivatorNodeRef}
          type="button"
          variant="ghost"
          size="icon"
          className={`kanban-card__drag-handle ${COARSE_POINTER_COMPACT_ICON_BUTTON_CLASS}`}
          aria-label={`Drag ${card.title}`}
          {...dragAttributes}
          {...dragListeners}
        >
          <Icon name="DragDropVertical" aria-hidden />
        </Button>
      </div>
      <div className="kanban-card__meta">
        <div className="kanban-card__details">
          <span className="kanban-card__project">{projectName}</span>
          <div className="kanban-card__badges" aria-label={`Runtime ${formatRuntimeLabel(card.runtimeState)}`}>
            {card.providerId ? (
              <span className="kanban-card__meta-badge">{card.providerId}</span>
            ) : null}
            <span className="kanban-card__meta-badge">{formatRuntimeLabel(card.runtimeState)}</span>
          </div>
          {pr.kind === "link" && pr.href ? (
            <a
              className="kanban-card__chip"
              href={pr.href}
              target="_blank"
              rel="noreferrer"
              aria-label={pr.text}
              onClick={(event) => {
                event.stopPropagation();
              }}
            >
              {pr.text}
            </a>
          ) : (
            <span className="kanban-card__chip kanban-card__chip--muted">{pr.text}</span>
          )}
        </div>
        <div className="kanban-card__actions">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={`kanban-card__move-button ${COARSE_POINTER_COMPACT_ICON_BUTTON_CLASS}`}
            aria-label={`Move left ${card.title}`}
            disabled={!canMoveLeft}
            onClick={() => onMoveLeft(card)}
          >
            <Icon name="ChevronLeft" aria-hidden />
            <span className="sr-only">Move left</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={`kanban-card__move-button ${COARSE_POINTER_COMPACT_ICON_BUTTON_CLASS}`}
            aria-label={`Move right ${card.title}`}
            disabled={!canMoveRight}
            onClick={() => onMoveRight(card)}
          >
            <Icon name="ChevronRight" aria-hidden />
            <span className="sr-only">Move right</span>
          </Button>
        </div>
      </div>
      {card.transitionReason ? (
        <p className="kanban-card__reason">{card.transitionReason}</p>
      ) : null}
    </li>
  );
}

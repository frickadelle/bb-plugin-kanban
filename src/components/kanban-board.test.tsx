// @vitest-environment jsdom
import { CompactViewportOverrideProvider } from "../../components/ui/hooks/use-compact-viewport";
import { render, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CardProjection, Lane } from "../domain";
import { KanbanBoard, resolveMoveFromDrag } from "./kanban-board";

const NOW = 1_726_476_000_000;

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
    threadUpdatedAt: overrides.threadUpdatedAt ?? NOW,
    pullRequest: overrides.pullRequest ?? null,
  };
}

function applyMove(
  cards: CardProjection[],
  threadId: string,
  status: Lane,
  beforeThreadId: string | null,
) {
  const next = [...cards];
  const currentIndex = next.findIndex((card) => card.threadId === threadId);
  const [card] = next.splice(currentIndex, 1);
  const moved = { ...card, effectiveStatus: status };
  const destination = beforeThreadId
    ? next.findIndex((entry) => entry.threadId === beforeThreadId)
    : next.reduce((lastIndex, entry, index) => {
        return entry.effectiveStatus === status ? index : lastIndex;
      }, -1) + 1;
  next.splice(destination, 0, moved);
  return next;
}

function BoardHarness({
  initialCards,
  compact = false,
  moveImpl,
  onOpenThread = vi.fn(),
}: {
  initialCards: CardProjection[];
  compact?: boolean;
  moveImpl: (threadId: string, status: Lane, beforeThreadId: string | null) => Promise<void>;
  onOpenThread?: (threadId: string) => void;
}) {
  const [cards, setCards] = React.useState(initialCards);
  const [compactLane, setCompactLane] = React.useState<Lane>("working");

  async function handleMove(threadId: string, status: Lane, beforeThreadId?: string | null) {
    const previous = cards;
    const normalizedBefore = beforeThreadId ?? null;
    setCards(applyMove(previous, threadId, status, normalizedBefore));
    try {
      await moveImpl(threadId, status, normalizedBefore);
    } catch (error) {
      setCards(previous);
      throw error;
    }
  }

  return (
    <CompactViewportOverrideProvider isCompactViewport={compact}>
      <KanbanBoard
        cards={cards}
        projectNames={{ "project-alpha": "Alpha", "project-beta": "Beta" }}
        compactLane={compactLane}
        onCompactLaneChange={setCompactLane}
        onMoveCard={handleMove}
        onOpenThread={onOpenThread}
      />
    </CompactViewportOverrideProvider>
  );
}

function CompactSnapshotHarness() {
  const [cards, setCards] = React.useState([
    makeCard("thread-working", { title: "Working item", effectiveStatus: "working" }),
  ]);
  const [compactLane, setCompactLane] = React.useState<Lane>("working");

  return (
    <CompactViewportOverrideProvider isCompactViewport>
      <button
        type="button"
        onClick={() =>
          setCards([
            makeCard("thread-waiting", { title: "Waiting item", effectiveStatus: "waiting" }),
          ])
        }
      >
        Replace snapshot
      </button>
      <KanbanBoard
        cards={cards}
        projectNames={{ "project-alpha": "Alpha" }}
        compactLane={compactLane}
        onCompactLaneChange={setCompactLane}
        onMoveCard={vi.fn().mockResolvedValue(undefined)}
        onOpenThread={vi.fn()}
      />
    </CompactViewportOverrideProvider>
  );
}

function ManualCompactSelectionHarness() {
  const [cards, setCards] = React.useState([
    makeCard("thread-working", { title: "Working item", effectiveStatus: "working" }),
    makeCard("thread-waiting", { title: "Waiting item", effectiveStatus: "waiting" }),
  ]);
  const [compactLane, setCompactLane] = React.useState<Lane>("working");

  return (
    <CompactViewportOverrideProvider isCompactViewport>
      <button
        type="button"
        onClick={() => setCards((current) => current.map((card) => ({ ...card })))}
      >
        Refresh snapshot
      </button>
      <KanbanBoard
        cards={cards}
        projectNames={{ "project-alpha": "Alpha" }}
        compactLane={compactLane}
        onCompactLaneChange={setCompactLane}
        onMoveCard={vi.fn().mockResolvedValue(undefined)}
        onOpenThread={vi.fn()}
      />
    </CompactViewportOverrideProvider>
  );
}

import * as React from "react";

afterEach(() => {
  cleanup();
});

describe("resolveMoveFromDrag", () => {
  it("maps a lane drop to a move with a null beforeThreadId", () => {
    const move = resolveMoveFromDrag({
      activeThreadId: "thread-1",
      overId: "lane:review",
      cards: [makeCard("thread-1", { effectiveStatus: "working" })],
    });

    expect(move).toEqual({
      threadId: "thread-1",
      status: "review",
      beforeThreadId: null,
    });
  });

  it("maps an item drop to a move before that card", () => {
    const move = resolveMoveFromDrag({
      activeThreadId: "thread-1",
      overId: "thread-2",
      cards: [
        makeCard("thread-1", { effectiveStatus: "working" }),
        makeCard("thread-2", { effectiveStatus: "review" }),
      ],
    });

    expect(move).toEqual({
      threadId: "thread-1",
      status: "review",
      beforeThreadId: "thread-2",
    });
  });
});

describe("KanbanBoard movement", () => {
  it("opens compact mode on the first populated lane", async () => {
    const view = render(
      <BoardHarness
        compact
        moveImpl={vi.fn().mockResolvedValue(undefined)}
        initialCards={[makeCard("thread-1", { title: "Waiting work", effectiveStatus: "waiting" })]}
      />,
    );

    await vi.waitFor(() => {
      expect(view.getByRole("tab", { name: "Waiting 1" }).getAttribute("aria-selected")).toBe("true");
      expect(view.getByText("Waiting work")).toBeTruthy();
    });
  });

  it("moves compact mode to populated work after a snapshot change", async () => {
    const user = userEvent.setup();
    const view = render(<CompactSnapshotHarness />);

    expect(view.getByRole("tab", { name: "Working 1" }).getAttribute("aria-selected")).toBe("true");
    await user.click(view.getByRole("button", { name: "Replace snapshot" }));

    await vi.waitFor(() => {
      expect(view.getByRole("tab", { name: "Waiting 1" }).getAttribute("aria-selected")).toBe("true");
      expect(view.getByText("Waiting item")).toBeTruthy();
    });
  });

  it("preserves a populated manual compact lane after a snapshot refresh", async () => {
    const user = userEvent.setup();
    const view = render(<ManualCompactSelectionHarness />);
    const waitingTab = view.getByRole("tab", { name: "Waiting 1" });

    await user.click(waitingTab);
    expect(waitingTab.getAttribute("aria-selected")).toBe("true");
    await user.click(view.getByRole("button", { name: "Refresh snapshot" }));

    await vi.waitFor(() => {
      expect(waitingTab.getAttribute("aria-selected")).toBe("true");
      expect(view.getByText("Waiting item")).toBeTruthy();
    });
  });

  it("calls moveCard once when Move right is pressed", async () => {
    const user = userEvent.setup();
    const moveImpl = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <BoardHarness
        moveImpl={moveImpl}
        initialCards={[makeCard("thread-1", { title: "Queue job", effectiveStatus: "working" })]}
      />,
    );

    await user.click(view.getByRole("button", { name: "Move right Queue job" }));

    expect(moveImpl).toHaveBeenCalledTimes(1);
    expect(moveImpl).toHaveBeenCalledWith("thread-1", "waiting", null);
    expect(view.getByText("Moved Queue job to Waiting")).toBeTruthy();
  });

  it("disables movement at the lane boundaries", () => {
    const moveImpl = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <BoardHarness
        moveImpl={moveImpl}
        initialCards={[
          makeCard("thread-queued", { title: "Queued item", effectiveStatus: "queued" }),
          makeCard("thread-done", { title: "Done item", effectiveStatus: "done" }),
        ]}
      />,
    );

    expect(view.getByRole("button", { name: "Move left Queued item" }).hasAttribute("disabled")).toBe(true);
    expect(view.getByRole("button", { name: "Move right Done item" }).hasAttribute("disabled")).toBe(true);
  });

  it("restores the original lane and focus when movement fails", async () => {
    const user = userEvent.setup();
    const moveImpl = vi.fn().mockRejectedValue(new Error("Server rejected move"));
    const view = render(
      <BoardHarness
        moveImpl={moveImpl}
        initialCards={[makeCard("thread-1", { title: "Needs review", effectiveStatus: "waiting" })]}
      />,
    );

    await user.click(view.getByRole("button", { name: "Move right Needs review" }));

    await vi.waitFor(() => {
      expect(view.getByText("Server rejected move")).toBeTruthy();
      expect(view.getByRole("button", { name: "Open thread Needs review" })).toBe(document.activeElement);
      expect(view.getByText("Waiting")).toBeTruthy();
    });
  });

  it("keeps thread and PR activation isolated", async () => {
    const user = userEvent.setup();
    const moveImpl = vi.fn().mockResolvedValue(undefined);
    const onOpenThread = vi.fn();
    const view = render(
      <BoardHarness
        moveImpl={moveImpl}
        onOpenThread={onOpenThread}
        initialCards={[
          makeCard("thread-1", {
            title: "Review card",
            effectiveStatus: "review",
            pullRequest: {
              environmentId: "env-1",
              number: 42,
              title: "Review card PR",
              url: "https://example.com/pr/42",
              state: "open",
              isDraft: false,
              health: "fresh",
              fetchedAt: NOW,
              lastError: null,
            },
          }),
        ]}
      />,
    );

    await user.click(view.getByRole("button", { name: "Open thread Review card" }));
    await user.click(view.getByRole("link", { name: "PR #42" }));

    expect(onOpenThread).toHaveBeenCalledTimes(1);
    expect(onOpenThread).toHaveBeenCalledWith("thread-1");
  });

  it("preserves accessible labels for thread, drag, and movement actions", () => {
    const moveImpl = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <BoardHarness
        moveImpl={moveImpl}
        initialCards={[makeCard("thread-1", { title: "Accessible card", effectiveStatus: "review" })]}
      />,
    );

    expect(view.getByRole("button", { name: "Open thread Accessible card" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Drag Accessible card" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Move left Accessible card" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Move right Accessible card" })).toBeTruthy();
    expect(
      view.getByRole("button", { name: "Move left Accessible card" }).closest(".kanban-card__meta"),
    ).toBeTruthy();
    expect(
      view.getByRole("heading", { name: "Review" }).closest("[data-lane]")?.getAttribute("data-lane"),
    ).toBe("review");
  });
});

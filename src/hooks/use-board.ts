import { useBbNavigate, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BoardSnapshot, CardProjection, Lane } from "../domain";
import type { rpcContract } from "../rpc-contract";

export interface BoardFilters {
  projectId?: string;
  attentionOnly?: boolean;
  query?: string;
}

interface UseBoardResult {
  snapshot: BoardSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  moveCard: (
    threadId: string,
    status: Lane,
    beforeThreadId?: string | null,
  ) => Promise<void>;
  navigate: ReturnType<typeof useBbNavigate>;
  connectionState: ReturnType<typeof useRealtimeConnectionState>;
}

function normalizeFilters(filters: BoardFilters) {
  const normalized: BoardFilters = {};
  if (filters.projectId) {
    normalized.projectId = filters.projectId;
  }
  if (filters.attentionOnly) {
    normalized.attentionOnly = true;
  }
  if (filters.query?.trim()) {
    normalized.query = filters.query.trim();
  }
  return normalized;
}

function isAttentionLane(status: Lane) {
  return status === "review" || status === "blocked";
}

function moveCardInSnapshot(
  snapshot: BoardSnapshot,
  threadId: string,
  status: Lane,
  beforeThreadId?: string | null,
): BoardSnapshot {
  const cards = [...snapshot.cards];
  const currentIndex = cards.findIndex((card) => card.threadId === threadId);
  if (currentIndex === -1) {
    return snapshot;
  }

  const currentCard = cards[currentIndex];
  const movedCard: CardProjection = {
    ...currentCard,
    effectiveStatus: status,
    transitionSource: "human",
    transitionReason: currentCard.transitionReason,
  };

  cards.splice(currentIndex, 1);
  const sameLane = cards.filter((card) => card.effectiveStatus === status);
  const beforeIndex = beforeThreadId
    ? sameLane.findIndex((card) => card.threadId === beforeThreadId)
    : -1;

  if (beforeIndex >= 0) {
    const targetThreadId = sameLane[beforeIndex]?.threadId;
    const insertAt = cards.findIndex((card) => card.threadId === targetThreadId);
    cards.splice(insertAt, 0, movedCard);
  } else {
    const lastLaneIndex = cards.reduce((lastIndex, card, index) => {
      return card.effectiveStatus === status ? index : lastIndex;
    }, -1);
    cards.splice(lastLaneIndex + 1, 0, movedCard);
  }

  return {
    ...snapshot,
    cards,
  };
}

export function useBoard(filters: BoardFilters): UseBoardResult {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const connectionState = useRealtimeConnectionState();
  const [snapshot, setSnapshot] = useState<BoardSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const snapshotRef = useRef<BoardSnapshot | null>(null);
  const prevConnectionStateRef = useRef(connectionState);
  const optimisticOperationRef = useRef(0);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  const refreshRealtimeBufferRef = useRef<number | null>(null);
  const refreshInFlightRef = useRef(false);
  const normalizedFilters = useMemo(() => normalizeFilters(filters), [
    filters.attentionOnly,
    filters.projectId,
    filters.query,
  ]);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  const fetchBoard = useCallback(async (): Promise<BoardSnapshot | null> => {
    const requestId = ++requestIdRef.current;
    setLoading(snapshotRef.current === null);
    setError(null);

    try {
      const nextSnapshot = await rpc.call("getBoard", normalizedFilters);
      if (requestId !== requestIdRef.current) {
        return null;
      }
      optimisticOperationRef.current = 0;
      setSnapshot(nextSnapshot);
      return nextSnapshot;
    } catch (cause) {
      if (requestId !== requestIdRef.current) {
        return null;
      }
      setError(cause instanceof Error ? cause.message : "Unknown board error");
      return null;
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [normalizedFilters, rpc]);

  useEffect(() => {
    void fetchBoard();
  }, [fetchBoard]);

  const refresh = useCallback(async () => {
    if (refreshPromiseRef.current) {
      return refreshPromiseRef.current;
    }

    setRefreshing(true);
    setError(null);
    refreshInFlightRef.current = true;
    refreshRealtimeBufferRef.current = null;

    let refreshPromise: Promise<void> | null = null;
    refreshPromise = (async () => {
      try {
        await rpc.call("refreshBoard", null);
        let latestSnapshot = await fetchBoard();

        while (true) {
          const bufferedRevision = refreshRealtimeBufferRef.current;
          const currentRevision =
            latestSnapshot?.revision ?? snapshotRef.current?.revision ?? -1;

          if (bufferedRevision === null || bufferedRevision <= currentRevision) {
            break;
          }

          refreshRealtimeBufferRef.current = null;
          const followUpSnapshot = await fetchBoard();
          if (followUpSnapshot !== null) {
            latestSnapshot = followUpSnapshot;
          }
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Unknown board error");
      } finally {
        setRefreshing(false);
        refreshInFlightRef.current = false;
        refreshRealtimeBufferRef.current = null;
        if (refreshPromiseRef.current === refreshPromise) {
          refreshPromiseRef.current = null;
        }
      }
    })();

    refreshPromiseRef.current = refreshPromise;
    return refreshPromise;
  }, [fetchBoard, rpc]);

  useRealtime("board.changed", (payload) => {
    const revision =
      typeof payload === "object" &&
      payload !== null &&
      "revision" in payload &&
      typeof payload.revision === "number"
        ? payload.revision
        : null;

    if (revision === null) {
      return;
    }

    const currentRevision = snapshotRef.current?.revision ?? -1;
    if (revision <= currentRevision) {
      return;
    }

    if (refreshInFlightRef.current) {
      refreshRealtimeBufferRef.current = Math.max(
        refreshRealtimeBufferRef.current ?? revision,
        revision,
      );
      return;
    }

    if (revision > currentRevision) {
      void fetchBoard();
    }
  });

  useEffect(() => {
    if (
      prevConnectionStateRef.current === "reconnecting" &&
      connectionState === "connected"
    ) {
      void fetchBoard();
    }
    prevConnectionStateRef.current = connectionState;
  }, [connectionState, fetchBoard]);

  const moveCard = useCallback(
    async (threadId: string, status: Lane, beforeThreadId?: string | null) => {
      const previousSnapshot = snapshotRef.current;
      const operationId = optimisticOperationRef.current + 1;
      optimisticOperationRef.current = operationId;
      if (previousSnapshot) {
        setSnapshot(moveCardInSnapshot(previousSnapshot, threadId, status, beforeThreadId));
      }

      try {
        await rpc.call("moveCard", {
          threadId,
          status,
          beforeThreadId: beforeThreadId ?? null,
        });
        if (optimisticOperationRef.current === operationId) {
          await fetchBoard();
        }
      } catch (cause) {
        if (previousSnapshot && optimisticOperationRef.current === operationId) {
          optimisticOperationRef.current = 0;
          setSnapshot(previousSnapshot);
        }
        throw cause;
      }
    },
    [fetchBoard, rpc],
  );

  return {
    snapshot,
    loading,
    refreshing,
    error,
    refresh,
    moveCard,
    navigate,
    connectionState,
  };
}

export { isAttentionLane };

export interface RankedCard {
  threadId: string;
  rank: number;
}

const RANK_STEP = 1024;

export function rankForInsert(
  cards: readonly RankedCard[],
  beforeThreadId: string | null,
): number {
  if (cards.length === 0) {
    return RANK_STEP;
  }

  if (beforeThreadId === null) {
    return cards[cards.length - 1]!.rank + RANK_STEP;
  }

  const targetIndex = cards.findIndex((card) => card.threadId === beforeThreadId);
  if (targetIndex === -1) {
    return cards[cards.length - 1]!.rank + RANK_STEP;
  }

  const nextRank = cards[targetIndex]!.rank;
  const previousRank = targetIndex === 0 ? 0 : cards[targetIndex - 1]!.rank;
  return Math.floor((previousRank + nextRank) / 2);
}

export function compactRanks(cards: readonly RankedCard[]): RankedCard[] {
  return cards.map((card, index) => ({
    threadId: card.threadId,
    rank: (index + 1) * RANK_STEP,
  }));
}

export function needsRankCompaction(
  cards: readonly RankedCard[],
  beforeThreadId: string | null,
): boolean {
  if (cards.length === 0) {
    return false;
  }

  if (beforeThreadId === null) {
    return false;
  }

  const targetIndex = cards.findIndex((card) => card.threadId === beforeThreadId);
  if (targetIndex === -1) {
    return false;
  }

  if (targetIndex === 0) {
    return cards[0]!.rank < 2;
  }

  return cards[targetIndex]!.rank - cards[targetIndex - 1]!.rank < 2;
}

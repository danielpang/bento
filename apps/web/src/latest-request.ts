/** Drops replies to an earlier request once a newer one has started. */
export function createRequestGate() {
  let current = 0;
  return {
    next(): number {
      current += 1;
      return current;
    },
    isCurrent(seq: number): boolean {
      return seq === current;
    },
  };
}

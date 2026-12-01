/** Enlarge touch-tablet controls without coupling their size to rendering pixel density. */
export function uiScale(width: number, height: number, coarsePointer: boolean): number {
  return coarsePointer ? Math.max(1, Math.min(1.5, Math.min(width, height) / 600)) : 1;
}

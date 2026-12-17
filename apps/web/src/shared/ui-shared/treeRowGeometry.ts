import type { CSSProperties } from "react";

// Rails and row padding share a step that leaves room for names at large text sizes.
const INDENT = "min(24px, 4cqi)";
const BASE = 8;
const SLOT_CENTER = 12;

export const TREE_ROW_CONTENT_STYLE = { columnGap: "8px" } satisfies CSSProperties;
export const TREE_DISCLOSURE_CLASS = "relative -mx-[8px] inline-flex w-[40px] shrink-0 items-center justify-center self-stretch max-md:w-[44px] pointer-coarse:w-[44px]";

/**
 * Vertical slot a tree host row reserves for its quick-action controls.
 *
 * Those controls mount only on row hover/focus so the scoped launch queries stay
 * dormant until then; their box is `min-h-11` below the `md` breakpoint and on
 * coarse pointers, `min-h-8` above it with a fine pointer. Reserving the same
 * height in the row's name line keeps every row at its final size before,
 * during and after the pointer visit, so a hover cannot move the following rows.
 */
export const TREE_ROW_ACTION_SLOT_CLASS = "min-h-11 md:min-h-8 [@media(pointer:coarse)]:min-h-11";

export function treeRowStyle(depth: number): CSSProperties {
  return { ...TREE_ROW_CONTENT_STYLE, paddingLeft: `calc(${BASE}px + ${depth} * ${INDENT})` };
}

export function treeGuideLeft(depth: number): string {
  return `calc(${BASE + SLOT_CENTER}px + ${depth} * ${INDENT})`;
}

export function treeGuideWidth(): string {
  return INDENT;
}

// Calculate from the complete visible preorder, before slicing virtual rows.
// A flag at level N continues that rail below this row only while the next row
// remains inside the level-N node's subtree. The final flag starts this row's
// own rail when it has visible descendants.
export function treeRowPaths(depths: number[]): boolean[][] {
  return depths.map((depth, index) => {
    const nextDepth = depths[index + 1] ?? -1;
    return Array.from({ length: depth + 1 }, (_, level) => nextDepth > level);
  });
}

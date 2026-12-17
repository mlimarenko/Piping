/**
 * Interactive height of an ordinary form control: 36px, touch-sized below the
 * `md` breakpoint and on coarse pointers.
 *
 * Owned here so a text input, a select trigger and a combo trigger in the same
 * row cannot drift apart. Dense surfaces may still set a smaller desktop height
 * (`h-8`); the touch height from this token keeps applying at narrow widths.
 */
export const CONTROL_HEIGHT = "h-9 max-md:h-11 pointer-coarse:h-11";

/** Square counterpart of {@link CONTROL_HEIGHT} for a control-sized icon box. */
export const CONTROL_BOX = "size-9 max-md:size-11 pointer-coarse:size-11";

/** An icon target stays usable without taking the space needed by enlarged text. */
export const COMPACT_ICON_BOX = "size-[clamp(32px,2rem,44px)] shrink-0 p-0 max-md:min-h-[44px] max-md:min-w-[44px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]";

/** Reserve the inset button's full target plus a gap before the typed value. */
export const INPUT_ACTION_SPACE = "pr-10 max-md:pr-12 pointer-coarse:pr-12";
export const INPUT_ACTION = `${CONTROL_BOX} absolute right-0 top-0 rounded-l-none text-muted-foreground`;

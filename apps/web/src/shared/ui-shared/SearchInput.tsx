import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { useTranslation } from "react-i18next";
import { Search, X } from "lucide-react";
import { Input } from "@/shared/ui-primitives/input";
import { useSearchPlaceholder } from "@/shared/hooks/useSearchPlaceholder";
import { cn } from "@/shared/lib/utils";

type ClearButtonProps = Pick<ComponentPropsWithoutRef<"button">, "onKeyDown"> & {
  label: string;
  onClear: () => void;
};

export function SearchClearButton({ label, onClear, onKeyDown }: ClearButtonProps) {
  return (
    <button
      type="button"
      aria-label={label}
      onKeyDown={onKeyDown}
      onMouseDown={event => event.preventDefault()}
      onClick={onClear}
      className="absolute inset-y-0 right-0 my-auto flex h-full max-h-[44px] w-[44px] cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-foreground active:bg-accent"
    >
      <X aria-hidden className="size-[min(1rem,22px)]" />
    </button>
  );
}

export interface SearchInputProps
  extends Omit<ComponentPropsWithoutRef<typeof Input>, "value" | "onChange" | "type"> {
  value: string;
  onValueChange: (value: string) => void;
  /** Override when clearing also resets related filters. */
  onClear?: () => void;
  /** Wrapper styling (e.g. `flex-1 max-w-xs`). The wrapper is always `relative`. */
  containerClassName?: string;
  /** aria-label for the trailing clear button. */
  clearLabel?: string;
}

const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(
  ({ value, onValueChange, onClear = () => onValueChange(""), containerClassName, clearLabel, className, placeholder, "aria-label": ariaLabel, ...rest }, ref) => {
    const { t } = useTranslation();
    const { input, hint } = useSearchPlaceholder(ref, placeholder, className);
    const showClear = value.length > 0 && !rest.disabled && !rest.readOnly;
    return (
      <div data-slot="search-input" className={cn("@container/search relative min-w-0 w-full max-w-full sm:w-72", containerClassName)}>
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground @max-[10rem]/search:hidden" />
        <Input
          ref={input}
          // A native search field adds a second clear button and can consume Escape inside dialogs.
          type="text"
          placeholder={hint}
          aria-label={ariaLabel ?? placeholder ?? t("search")}
          value={value}
          onChange={(event) => onValueChange(event.target.value)}
          className={cn(
            "pl-9 @max-[10rem]/search:pl-[8px] pointer-coarse:min-h-[44px]",
            showClear ? "pr-[48px]" : "@max-[10rem]/search:pr-[8px]",
            className,
          )}
          {...rest}
        />
        {showClear && (
          <SearchClearButton
            label={clearLabel ?? t("clear")}
            onClear={() => {
              input.current?.focus({ preventScroll: true });
              onClear();
            }}
          />
        )}
      </div>
    );
  },
);
SearchInput.displayName = "SearchInput";

export default SearchInput;

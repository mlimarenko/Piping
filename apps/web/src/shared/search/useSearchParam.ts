import { startTransition, useOptimistic } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";

// Echo keystrokes immediately while the router commits the URL, including during rapid edits.
export function useUrlInput(value: string, commit: (next: string) => void) {
  const [text, show] = useOptimistic(value);
  const change = (next: string) => startTransition(() => {
    show(next);
    commit(next);
  });
  return [text, change] as const;
}

export function useSearchParam(key: string, ...resetKeys: string[]) {
  const [params] = useSearchParams();
  const { pathname, hash } = useLocation();
  const navigate = useNavigate();
  const search = params.get(key) ?? "";
  const [value, onValueChange] = useUrlInput(search, text => {
    const next = new URLSearchParams(params);
    if (text) next.set(key, text);
    else next.delete(key);
    for (const reset of resetKeys) next.delete(reset);
    void navigate({ pathname, search: next.toString(), hash }, { replace: true, preventScrollReset: true });
  });
  // Filtering and URL normalization must use the same committed snapshot.
  return { search, searchField: { value, onValueChange } };
}

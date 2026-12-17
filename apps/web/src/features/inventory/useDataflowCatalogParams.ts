import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useSearchParam } from "@/shared/search/useSearchParam";

type Changes = Record<string, string | null>;

export function useDataflowCatalogParams() {
  const [params] = useSearchParams();
  const { search, searchField } = useSearchParam("q");
  const location = useLocation();
  const navigate = useNavigate();
  const focusUnavailable = (location.state as { topologyFocusUnavailable?: boolean } | null)?.topologyFocusUnavailable === true;
  const target = (changes: Changes) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    return { pathname: location.pathname, search: next.toString(), hash: location.hash };
  };
  const changeParams = (changes: Changes, replace = false, nextState?: { topologyFocusUnavailable: true }) => {
    const next = target(changes);
    const sameSearch = next.search === params.toString();
    if (sameSearch && focusUnavailable === Boolean(nextState)) return;
    void navigate(next, { replace: replace || sameSearch, state: nextState });
  };
  return { params, search, searchField, focusUnavailable, target, changeParams };
}

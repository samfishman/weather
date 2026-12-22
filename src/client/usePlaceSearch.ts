// The search box behind the top bar and the map: results as you type, and Enter that waits for them.

import { useEffect, useRef, useState } from 'preact/hooks';
import { searchPlaces, type SearchResult } from './location';

export function usePlaceSearch(onPick: (r: SearchResult) => void) {
  const [query, setQueryState] = useState('');
  /** `list` is null when the search failed. */
  const [found, setFound] = useState<{ query: string; list: SearchResult[] | null } | null>(null);
  const pickFirst = useRef(false);

  const setQuery = (q: string) => {
    pickFirst.current = false;
    setQueryState(q);
  };

  const pick = (r: SearchResult) => {
    setQuery('');
    setFound(null);
    onPick(r);
  };

  useEffect(() => {
    if (query.trim().length < 2) {
      setFound(null);
      return;
    }
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      const list = await searchPlaces(query, ctrl.signal).catch(() => null);
      if (ctrl.signal.aborted) return;
      if (pickFirst.current && list?.length) pick(list[0]);
      else setFound({ query, list });
    }, 220);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [query]);

  /** Enter: go to the highlighted result, or, when the results for what was typed aren't in yet, to the first one once they are. */
  const submit = (index = 0) => {
    if (found?.query !== query) pickFirst.current = true;
    else if (found.list?.[index]) pick(found.list[index]);
  };

  return { query, setQuery, found, close: () => setFound(null), pick, submit };
}

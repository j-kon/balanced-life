import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useApp } from "../context/AppContext";

/**
 * Fetches JSON from the API while keeping previously loaded data visible during
 * background `reload()` calls for the same authenticated user and path
 * (preventing jarring full-page loading flashes after mutations).
 * Automatically clears cached state whenever the route path, authenticated
 * account (`user.id`), or request authorization fails so stale data is never
 * exposed across accounts or after sign-out.
 */
export function useData<T>(path: string) {
  const { user } = useApp();
  const scopeKey = `${user?.id ?? "guest"}:${path}`;
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);
  const lastScopeRef = useRef<string>(scopeKey);

  useEffect(() => {
    let live = true;
    const scopeChanged = lastScopeRef.current !== scopeKey;
    lastScopeRef.current = scopeKey;

    setError("");
    if (scopeChanged) {
      setData(null);
    } else {
      setRefreshing(true);
    }

    api<T>(path)
      .then((d) => {
        if (live) setData(d);
      })
      .catch((e) => {
        if (live) {
          setData(null);
          setError((e as Error).message);
        }
      })
      .finally(() => {
        if (live) setRefreshing(false);
      });

    return () => {
      live = false;
    };
  }, [path, scopeKey, version]);

  return {
    data,
    error,
    refreshing,
    reload: () => setVersion((v) => v + 1),
  };
}

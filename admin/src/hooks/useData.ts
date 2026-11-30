import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { useAdminAuth } from "../context/AdminAuthContext";

/**
 * Fetches JSON from the Admin API while preserving rendered data during
 * `reload()` calls for the same authenticated admin and path so tables,
 * modals, and scroll position stay stable. Automatically clears state when
 * the path or authenticated admin (`admin.id`) changes or when a request
 * fails so stale data is never exposed across admin accounts or after logout.
 */
export function useData<T>(path: string) {
  const { admin } = useAdminAuth();
  const scopeKey = `${admin?.id ?? "guest"}:${path}`;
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

import { useEffect, useState } from "react";
import {
  api,
  getApiSessionEpoch,
  isStaleSessionError,
  setApiSessionScope,
} from "../api";
import { useApp } from "../context/AppContext";

/**
 * Fetches JSON from the API while keeping previously loaded data visible during
 * background `reload()` calls for the same authenticated user and path
 * (preserving a zero-flash refresh experience after mutations).
 *
 * Rendered `data` and `error` are synchronously gated by `scopeKey`
 * (`${accountKey}:${path}`), ensuring data belonging to a previous account can
 * NEVER render — even for a single frame before `useEffect` executes.
 */
export function useData<T>(path: string) {
  const { user } = useApp();
  const accountKey = user ? `user:${user.id}` : "guest";
  const scopeKey = `${accountKey}:${path}`;

  const [entry, setEntry] = useState<{ scopeKey: string; data: T } | null>(
    null,
  );
  const [errorState, setErrorState] = useState<{
    scopeKey: string;
    message: string;
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);

  const data = entry && entry.scopeKey === scopeKey ? entry.data : null;
  const error =
    errorState && errorState.scopeKey === scopeKey ? errorState.message : "";

  useEffect(() => {
    let live = true;
    const requestScopeKey = scopeKey;
    const requestEpoch = setApiSessionScope(accountKey);

    setErrorState((prev) =>
      prev && prev.scopeKey === requestScopeKey ? null : prev,
    );
    setRefreshing(true);

    api<T>(path)
      .then((d) => {
        if (!live || getApiSessionEpoch() !== requestEpoch) return;
        setEntry({ scopeKey: requestScopeKey, data: d });
      })
      .catch((e) => {
        if (
          !live ||
          getApiSessionEpoch() !== requestEpoch ||
          isStaleSessionError(e)
        ) {
          return;
        }
        setEntry((prev) =>
          prev && prev.scopeKey === requestScopeKey ? null : prev,
        );
        setErrorState({
          scopeKey: requestScopeKey,
          message: (e as Error).message,
        });
      })
      .finally(() => {
        if (live) setRefreshing(false);
      });

    return () => {
      live = false;
    };
  }, [accountKey, path, scopeKey, version]);

  return {
    data,
    error,
    refreshing,
    reload: () => setVersion((v) => v + 1),
  };
}

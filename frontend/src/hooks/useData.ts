import { useEffect, useRef, useState } from "react";
import { api } from "../api";

/**
 * Fetches JSON from the API while keeping previously loaded data visible during
 * background `reload()` calls (preventing jarring full-page loading flashes after
 * mutations like completing a reading, bookmarking, or saving a journal entry).
 */
export function useData<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [version, setVersion] = useState(0);
  const lastPathRef = useRef<string>(path);

  useEffect(() => {
    let live = true;
    const pathChanged = lastPathRef.current !== path;
    lastPathRef.current = path;

    setError("");
    if (pathChanged) {
      setData(null);
    } else {
      setRefreshing(true);
    }

    api<T>(path)
      .then((d) => {
        if (live) setData(d);
      })
      .catch((e) => {
        if (live) setError((e as Error).message);
      })
      .finally(() => {
        if (live) setRefreshing(false);
      });

    return () => {
      live = false;
    };
  }, [path, version]);

  return {
    data,
    error,
    refreshing,
    reload: () => setVersion((v) => v + 1),
  };
}

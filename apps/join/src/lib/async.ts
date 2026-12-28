import { useCallback, useEffect, useRef, useState } from "react";

export type Load<T> =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; data: T };

/**
 * Loads `load()` whenever `key` changes. `reload` refetches in place: the
 * previous data stays on screen until the new data arrives.
 */
export function useLoad<T>(key: string | null, load: () => Promise<T>): [Load<T>, () => Promise<void>] {
  const [state, setState] = useState<{ key: string | null; load: Load<T> }>({ key, load: { status: "loading" } });
  const latest = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  const reload = useCallback(async () => {
    if (key === null) return;
    const run = ++latest.current;
    try {
      const data = await loadRef.current();
      if (run === latest.current) setState({ key, load: { status: "ready", data } });
    } catch (error) {
      console.error(error);
      if (run === latest.current) setState({ key, load: { status: "error" } });
    }
  }, [key]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return [state.key === key ? state.load : { status: "loading" }, reload];
}

/** One in-flight action at a time, with the message of the last failure. */
export function useAction(): {
  pending: boolean;
  error: string | null;
  run: (failureMessage: string, action: () => Promise<void>) => Promise<void>;
} {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(async (failureMessage: string, action: () => Promise<void>) => {
    setPending(true);
    setError(null);
    try {
      await action();
    } catch (error) {
      console.error(error);
      setError(failureMessage);
    } finally {
      setPending(false);
    }
  }, []);

  return { pending, error, run };
}

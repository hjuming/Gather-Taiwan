import { useCallback, useEffect, useRef, useState } from "react";

export type Load<T> =
  | { status: "loading" }
  | { status: "error" }
  /** `stale`: the last refresh failed, so `data` may no longer be true. */
  | { status: "ready"; data: T; stale: boolean };

/**
 * Loads `load()` whenever `key` changes. `reload` refetches in place and
 * resolves to whether it worked: the previous data stays on screen while
 * it runs, and stays (marked stale) when it fails.
 */
export function useLoad<T>(key: string | null, load: () => Promise<T>): [Load<T>, () => Promise<boolean>] {
  const [state, setState] = useState<{ key: string | null; load: Load<T> }>({ key, load: { status: "loading" } });
  const latest = useRef(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  const reload = useCallback(async () => {
    if (key === null) return false;
    const run = ++latest.current;
    try {
      const data = await loadRef.current();
      if (run === latest.current) setState({ key, load: { status: "ready", data, stale: false } });
      return true;
    } catch (error) {
      console.error(error);
      if (run === latest.current) {
        setState((previous) =>
          previous.key === key && previous.load.status === "ready"
            ? { key, load: { ...previous.load, stale: true } }
            : { key, load: { status: "error" } },
        );
      }
      return false;
    }
  }, [key]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return [state.key === key ? state.load : { status: "loading" }, reload];
}

/** A failure whose message is meant for the person, as is. */
export class Notice extends Error {}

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
      if (!(error instanceof Notice)) console.error(error);
      setError(error instanceof Notice ? error.message : failureMessage);
    } finally {
      setPending(false);
    }
  }, []);

  return { pending, error, run };
}

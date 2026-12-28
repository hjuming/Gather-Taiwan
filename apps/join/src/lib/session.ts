import { useSyncExternalStore } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "./supabase";

// One auth subscription for the whole app. `undefined` means the stored
// session has not been read yet.
let current: Session | null | undefined;
const listeners = new Set<() => void>();
let subscribed = false;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!subscribed) {
    subscribed = true;
    supabase.auth.onAuthStateChange((_event, session) => {
      current = session;
      listeners.forEach((notify) => notify());
    });
  }
  return () => listeners.delete(listener);
}

export function useSession(): { session: Session | null; loading: boolean } {
  const session = useSyncExternalStore(subscribe, () => current, () => undefined);
  return { session: session ?? null, loading: session === undefined };
}

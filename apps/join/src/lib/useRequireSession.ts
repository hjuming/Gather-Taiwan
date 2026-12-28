import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { Session } from "@supabase/supabase-js";
import { useSession } from "./session";

/** The session, or null while it loads or while redirecting to sign-in. */
export function useRequireSession(): Session | null {
  const { session, loading } = useSession();
  const navigate = useNavigate();
  const { pathname } = useLocation();

  useEffect(() => {
    if (!loading && !session) navigate(`/auth?redirect=${encodeURIComponent(pathname)}`, { replace: true });
  }, [loading, session, navigate, pathname]);

  return session;
}

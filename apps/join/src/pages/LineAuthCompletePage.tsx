import { useEffect, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { supabase, verifyMagicLinkToken } from "../lib/supabase";
import { ensureUserProfile } from "../lib/api";

export default function LineAuthCompletePage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const tokenHash = searchParams.get("token_hash");
    const redirectTo = searchParams.get("redirect") || "/";

    if (!tokenHash) {
      setError("登入連結不完整，請重新登入");
      return;
    }

    (async () => {
      let lineUser;
      try {
        lineUser = await verifyMagicLinkToken(tokenHash);
      } catch (verifyError) {
        setError(verifyError instanceof Error ? verifyError.message : "登入驗證失敗");
        return;
      }

      const lineName =
        (lineUser?.user_metadata?.name as string | undefined) ?? lineUser?.email ?? "LINE 使用者";
      try {
        await ensureUserProfile(lineName);
        await supabase.rpc("sync_verified_email");
      } catch {
        // best-effort safety net; LINE callback already provisioned the profile
      }

      navigate(redirectTo, { replace: true });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!error) return <h1>登入中…</h1>;
  return (
    <div className="stack">
      <p className="error" role="alert">{error}</p>
      <Link to="/auth" className="btn">重新登入</Link>
    </div>
  );
}

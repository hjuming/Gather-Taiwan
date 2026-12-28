import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { cancelRegistration, getMyRegistrations } from "../lib/api";
import { useSession } from "../lib/useSession";
import { REGISTRATION_STATUS_LABEL, type EventRow, type RegistrationRow } from "../lib/types";
import { formatTaipeiDateTimeRange } from "../lib/date-time";

type RegistrationView = "active" | "past";

function formatRegistrationDate(event: EventRow): string {
  return formatTaipeiDateTimeRange(event.starts_at, event.ends_at);
}

export default function MyRegistrationsPage() {
  const { session, loading } = useSession();
  const navigate = useNavigate();
  const [rows, setRows] = useState<(RegistrationRow & { events: EventRow })[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [view, setView] = useState<RegistrationView>("active");

  async function load() {
    try {
      setRows(await getMyRegistrations());
    } catch (err) {
      setError(err instanceof Error ? err.message : "讀取失敗");
    }
  }

  useEffect(() => {
    if (session) load();
  }, [session]);

  useEffect(() => {
    if (!loading && !session) {
      navigate(`/auth?redirect=${encodeURIComponent("/me/registrations")}`, { replace: true });
    }
  }, [loading, session, navigate]);

  if (loading || !session) return null;

  const active = rows.filter((r) =>
    ["offered", "pending_organizer_confirmation", "confirmed", "waitlisted"].includes(r.status),
  );
  const past = rows.filter((r) => !active.includes(r));

  async function handleCancel(registrationId: string) {
    setBusyId(registrationId);
    setError(null);
    try {
      await cancelRegistration(registrationId);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "取消失敗");
    } finally {
      setBusyId(null);
    }
  }

  const visibleRows = view === "active" ? active : past;

  return (
    <div className="page page--wide registrations-page">
      <h1>我的報名</h1>

      {error && <div className="banner banner--error" role="alert">{error}</div>}

      {active.length === 0 && past.length === 0 ? (
        <p className="empty-state">還沒有任何報名紀錄。</p>
      ) : (
        <>
          <div className="scroll-tabs" role="tablist" aria-label="報名紀錄篩選">
            <button type="button" role="tab" aria-selected={view === "active"} className={view === "active" ? "is-active" : ""} onClick={() => setView("active")}>即將到來<span>{active.length}</span></button>
            <button type="button" role="tab" aria-selected={view === "past"} className={view === "past" ? "is-active" : ""} onClick={() => setView("past")}>已結束<span>{past.length}</span></button>
          </div>
          <div className="registration-list">
            {visibleRows.length === 0 && <p className="empty-state">這個分類目前沒有紀錄。</p>}
            {visibleRows.map((r) => (
              <article key={r.id} className="card registration-card">
                <div className="registration-card__head">
                  <h2><Link to={`/e/${r.events.slug}`}>{r.events.title}</Link></h2>
                  <span className={`status-pill ${r.status === "confirmed" ? "status-pill--confirmed" : "status-pill--muted"}`}>
                    {REGISTRATION_STATUS_LABEL[r.status]}
                  </span>
                </div>
                <p className="registration-card__meta">
                  {[formatRegistrationDate(r.events), r.events.location_name].filter(Boolean).join("・")}
                </p>
                {view === "active" && (
                  <div className="actions registration-card__actions">
                    <button type="button" className="btn-text" onClick={() => handleCancel(r.id)} disabled={busyId === r.id}>
                      {busyId === r.id ? "取消中…" : "取消報名"}
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

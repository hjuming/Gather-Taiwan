import { useEffect, useState, type FormEvent } from "react";
import { useNavigate, useParams } from "react-router-dom";
import {
  acceptOffer,
  cancelEvent,
  cancelRegistration,
  declarePayment,
  declineOffer,
  getEventBySlug,
  getEventFields,
  getHeadcounts,
  getRegistrations,
  isEventHost,
  registerForEvent,
  reportPaymentInstructions,
} from "../lib/api";
import { useAction, useLoad } from "../lib/async";
import EventFields from "../components/EventFields";
import Roster from "../components/Roster";
import { validateEventAnswers, type EventAnswer } from "../lib/event-fields";
import { copyText, getEventShareText, getEventShareUrl, getGoogleMapsSearchUrl } from "../lib/event-links";
import { countSeats, seatState } from "../lib/event-state";
import { formatCount, formatFee, formatWhen } from "../lib/format";
import { useSession } from "../lib/session";
import { ACTIVE_STATUSES, type EventRow } from "../lib/types";

/** Everything about attendance; reloaded whenever someone joins or leaves. */
async function loadAttendance(event: EventRow) {
  const [registrations, isHost, counts, fields] = await Promise.all([
    getRegistrations(event.id),
    isEventHost(event.organizer_id),
    getHeadcounts([event.id]),
    getEventFields(event.id),
  ]);
  return { registrations, isHost, headcount: counts.get(event.id) ?? null, fields };
}

export default function EventPage() {
  const { slug = "" } = useParams<{ slug: string }>();
  const { session, loading } = useSession();
  const userId = session?.user.id ?? null;
  const [loaded] = useLoad(loading ? null : `${slug}:${userId}`, () => getEventBySlug(slug));

  if (loaded.status === "loading") return null;
  if (loaded.status === "error") return <p className="error" role="alert">讀取失敗，請重新整理。</p>;
  if (!loaded.data) return <h1>找不到這場聚會</h1>;
  return <Gathering key={loaded.data.id} event={loaded.data} userId={userId} />;
}

function Gathering({ event, userId }: { event: EventRow; userId: string | null }) {
  const navigate = useNavigate();
  const [attendance, reload] = useLoad(`${event.id}:${userId}`, () => loadAttendance(event));
  const { pending, error, run } = useAction();
  const [answers, setAnswers] = useState<Record<string, EventAnswer>>({});
  const [answerError, setAnswerError] = useState<string | null>(null);
  const [shared, setShared] = useState(false);
  const [reported, setReported] = useState(false);
  const [cancelled, setCancelled] = useState(false);

  useEffect(() => {
    document.title = `${event.title}｜聚場台灣`;
  }, [event.title]);

  const { registrations, isHost, headcount, fields } =
    attendance.status === "ready" ? attendance.data : { registrations: [], isHost: false, headcount: null, fields: [] };
  const roster = registrations.filter((row) => ACTIVE_STATUSES.includes(row.status));
  const mine = roster.find((row) => row.user_id !== null && row.user_id === userId) ?? null;
  // Hosts count their own roster; everyone else sees the count only when the event shares it.
  const going = isHost ? countSeats(roster, "confirmed") : (headcount?.going ?? null);
  const waitlisted = isHost ? countSeats(roster, "waitlisted") : (headcount?.waitlisted ?? 0);
  const awaitingHost = countSeats(roster, "pending_organizer_confirmation");
  const seat = seatState(cancelled ? { ...event, status: "cancelled" } : event, mine, going, new Date());

  const act = (failureMessage: string, action: () => Promise<unknown>) =>
    void run(failureMessage, async () => {
      await action();
      await reload();
    });

  function handleRegister(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (!userId) {
      navigate(`/auth?redirect=${encodeURIComponent(`/e/${event.slug}`)}`);
      return;
    }
    const invalid = validateEventAnswers(fields, answers);
    setAnswerError(invalid);
    if (!invalid) act("報名失敗，請再試一次。", () => registerForEvent(event.id, answers));
  }

  async function handleShare() {
    const text = getEventShareText(event, getEventShareUrl(event.slug));
    try {
      if (navigator.share) await navigator.share({ title: event.title, text });
      else {
        await copyText(text);
        setShared(true);
      }
    } catch {
      // Dismissing the share sheet is not an error.
    }
  }

  const mapsUrl = getGoogleMapsSearchUrl(event);
  const fee = formatFee(event.fee_amount);
  const place = [event.location_name, event.location_address].filter(Boolean).join("　");

  return (
    <>
      <header>
        <h1>{event.title}</h1>
        <p className="lead">{formatWhen(event.starts_at, event.ends_at)}</p>
        {place && <p className="lead">{mapsUrl ? <a href={mapsUrl} target="_blank" rel="noreferrer">{place}</a> : place}</p>}
        {fee && <p className="lead">每人 {fee}</p>}
      </header>

      <section className="stack">
        {going !== null && (
          <p className="count" aria-label="出席人數">
            <strong>{formatCount(going, event.capacity)}</strong> 人出席
            {(waitlisted > 0 || (isHost && awaitingHost > 0)) && (
              <span className="muted">
                {[isHost && awaitingHost > 0 && `待確認 ${awaitingHost}`, waitlisted > 0 && `候補 ${waitlisted}`]
                  .filter(Boolean)
                  .join("　")}
              </span>
            )}
          </p>
        )}

        {seat.kind === "cancelled" && <p className="lead">這場聚會已取消</p>}
        {seat.kind === "ended" && <p className="lead">這場聚會已結束</p>}
        {seat.kind === "closed" && <p className="lead">報名已截止</p>}

        {seat.kind === "open" && attendance.status === "ready" && (
          <form className="stack" onSubmit={handleRegister}>
            {userId && <EventFields fields={fields} answers={answers} onChange={(key, value) => setAnswers((previous) => ({ ...previous, [key]: value }))} />}
            {answerError && <p className="error" role="alert">{answerError}</p>}
            <button type="submit" className="btn" disabled={pending}>{seat.full ? "排候補" : "我要參加"}</button>
          </form>
        )}

        {(seat.kind === "going" || seat.kind === "awaiting_host" || seat.kind === "waitlisted") && (
          <div className="row">
            <strong>{{ going: "你已報名", awaiting_host: "等主辦確認中", waitlisted: "你在候補名單" }[seat.kind]}</strong>
            {fee && seat.kind === "going" && !seat.registration.payment_declared_at && (
              <button type="button" className="link" disabled={pending} onClick={() => act("操作失敗，請再試一次。", () => declarePayment(seat.registration.id))}>
                我已付款
              </button>
            )}
            <button type="button" className="link" disabled={pending} onClick={() => act("取消失敗，請再試一次。", () => cancelRegistration(seat.registration.id))}>
              取消報名
            </button>
          </div>
        )}

        {seat.kind === "offered" && (
          <div className="row">
            <strong>有位子了</strong>
            <button type="button" className="btn" disabled={pending} onClick={() => act("確認失敗，請再試一次。", () => acceptOffer(seat.registration.id))}>
              確認出席
            </button>
            <button type="button" className="link" disabled={pending} onClick={() => act("操作失敗，請再試一次。", () => declineOffer(seat.registration.id))}>
              不去了
            </button>
          </div>
        )}

        {error && <p className="error" role="alert">{error}</p>}
        {seat.kind !== "cancelled" && seat.kind !== "ended" && (
          <button type="button" className="btn btn--quiet" onClick={handleShare}>{shared ? "已複製邀請" : "分享"}</button>
        )}
      </section>

      {event.description && <p className="prose">{event.description}</p>}

      {event.payment_instructions && (
        <section>
          <h2>付款方式</h2>
          <p className="prose">{event.payment_instructions}</p>
          {userId && !isHost && (
            <button
              type="button"
              className="link"
              disabled={pending || reported}
              onClick={() => void run("檢舉失敗，請再試一次。", async () => {
                await reportPaymentInstructions(event.id);
                setReported(true);
              })}
            >
              {reported ? "已檢舉" : "檢舉"}
            </button>
          )}
        </section>
      )}

      {isHost && seat.kind !== "cancelled" && (
        <>
          <Roster eventId={event.id} rows={roster} pending={pending} act={act} />
          <button
            type="button"
            className="link"
            disabled={pending}
            onClick={() => {
              if (!window.confirm("取消整場聚會？")) return;
              void run("取消失敗，請再試一次。", async () => {
                await cancelEvent(event.id);
                setCancelled(true);
              });
            }}
          >
            取消這場聚會
          </button>
        </>
      )}
    </>
  );
}

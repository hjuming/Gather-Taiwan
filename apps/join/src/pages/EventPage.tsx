import { useEffect, useRef, useState, type FormEvent } from "react";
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
  unlockEvent,
  wasRefused,
} from "../lib/api";
import { Notice, useAction, useLoad } from "../lib/async";
import EventFields from "../components/EventFields";
import LoadError from "../components/LoadError";
import Roster from "../components/Roster";
import { validateEventAnswers, type EventAnswer } from "../lib/event-fields";
import { copyText, getEventShareText, getEventShareUrl, getGoogleMapsSearchUrl } from "../lib/event-links";
import { countHeld, countSeats, seatState } from "../lib/event-state";
import { formatCount, formatFee, formatWhen } from "../lib/format";
import { useSession } from "../lib/session";
import { ACTIVE_STATUSES, type EventRow } from "../lib/types";

/**
 * Everything about attendance; reloaded whenever someone joins or leaves.
 * The roster and the sign-up questions are needed to offer any action, so a
 * failure of either fails the load. A missing headcount only hides the count.
 */
async function loadAttendance(event: EventRow) {
  const [registrations, isHost, counts, fields] = await Promise.all([
    getRegistrations(event.id),
    isEventHost(event.organizer_id),
    getHeadcounts([event.id]),
    getEventFields(event.id),
  ]);
  return { registrations, isHost, headcount: counts.get(event.id) ?? null, fields };
}

/** A sign-up answered 23505; the roster read after it says what that meant. */
class Collided extends Error {}

export type ActionOutcome = "done" | "refused" | "unknown";

/** Why the database turned a sign-up down; null when there is nothing to say. */
function registerRefusal(error: unknown): string | null {
  const message = String((error as { message?: unknown } | null)?.message ?? "");
  if (message.includes("already exists")) return null;
  if (message.includes("requires an invitation")) return "這場聚會僅限受邀者。";
  if (message.includes("birth date")) return "這裡無法驗證年齡，報名請聯絡主辦人。";
  if (message.includes("minimum age")) return "未達這場聚會的年齡限制。";
  if (message.includes("not open")) return "報名已截止。";
  if (message.includes("required field")) return "請填寫必填欄位。";
  if (message.includes("does not fit")) return "有欄位的答案格式不對。";
  if (message.includes("not available")) return "無法報名這場聚會。";
  return "報名失敗，請再試一次。";
}

export default function EventPage() {
  const { slug = "" } = useParams<{ slug: string }>();
  const { session, loading } = useSession();
  const userId = session?.user.id ?? null;
  const [loaded, reload] = useLoad(loading ? null : `${slug}:${userId}`, () => getEventBySlug(slug));

  if (loaded.status === "loading") return <Reading />;
  if (loaded.status === "error") return <LoadError retry={reload} />;
  if (!loaded.data) return <Locked slug={slug} signedIn={userId !== null} onUnlocked={reload} />;
  return <Gathering key={loaded.data.id} event={loaded.data} userId={userId} />;
}

/** Shown while waiting, instead of a blank page; never a guessed count or a button. */
function Reading() {
  return <p className="lead" role="status">正在讀取聚會</p>;
}

/**
 * A gathering the visitor cannot see looks the same as one that does not
 * exist, so the password box is always offered.
 */
function Locked({ slug, signedIn, onUnlocked }: { slug: string; signedIn: boolean; onUnlocked: () => Promise<boolean> }) {
  const navigate = useNavigate();
  const { pending, error, run } = useAction();
  const [password, setPassword] = useState("");

  function handleUnlock(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (!signedIn) {
      navigate(`/auth?redirect=${encodeURIComponent(`/e/${slug}`)}`);
      return;
    }
    void run("解鎖失敗，請再試一次。", async () => {
      if (!(await unlockEvent(slug, password))) throw new Notice("密碼不對。");
      if (!(await onUnlocked())) throw new Notice("已解鎖，但讀取失敗，請再試一次。");
    });
  }

  return (
    <>
      <h1>找不到這場聚會</h1>
      <form className="row" onSubmit={handleUnlock}>
        <input
          className="field--grow"
          type="password"
          aria-label="聚會密碼"
          placeholder="聚會密碼"
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
        <button type="submit" className="btn btn--quiet" disabled={pending}>解鎖</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
    </>
  );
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
  // The last sign-up was answered 23505 and the read after it has come
  // back. What that means is read off the latest roster; once a
  // registration has been seen the question is closed for good.
  const [collided, setCollided] = useState(false);

  useEffect(() => {
    document.title = `${event.title}｜聚場台灣`;
  }, [event.title]);

  // One sign-up attempt keeps one idempotency key, so sending it again after
  // a lost response cannot create a second registration. `before` is which
  // registrations the visitor had when it started: a new one means it landed.
  const attempt = useRef<{ answers: string; key: string; before: string[] } | null>(null);

  const { registrations, isHost, headcount, fields } =
    attendance.status === "ready" ? attendance.data : { registrations: [], isHost: false, headcount: null, fields: [] };
  // Actions are offered only on a roster known to be current.
  const current = attendance.status === "ready" && !attendance.stale;
  const roster = registrations.filter((row) => ACTIVE_STATUSES.includes(row.status));
  const mine = roster.find((row) => row.user_id !== null && row.user_id === userId) ?? null;
  // Hosts count their own roster; everyone else sees the count only when the event shares it.
  const going = isHost ? countSeats(roster, "confirmed") : (headcount?.going ?? null);
  const waitlisted = isHost ? countSeats(roster, "waitlisted") : (headcount?.waitlisted ?? 0);
  const awaitingHost = countSeats(roster, "pending_organizer_confirmation");
  const now = new Date();
  const held = isHost ? countHeld(roster, now) : (headcount?.held ?? null);
  const seat = seatState(cancelled ? { ...event, status: "cancelled" } : event, mine, held, now);

  useEffect(() => {
    // An attempt is over once a current roster shows a registration it
    // made, whatever became of that registration since (it may already be
    // cancelled elsewhere). Signing up after that is a new attempt with a
    // new key; until then the same key is sent again.
    const started = attempt.current;
    if (started && current && registrations.some((row) => row.user_id === userId && !started.before.includes(row.id))) {
      attempt.current = null;
    }
    if (current && mine) setCollided(false);
  }, [registrations, current, userId, mine]);

  /**
   * Runs an action, then reads the roster back whatever happened, because a
   * request that failed on the way back may still have gone through.
   * Resolves to "done" or "refused" when the server answered, "unknown"
   * when it did not. `settles`: the caller reports an unknown outcome
   * itself, so no message is shown for it here.
   */
  async function act(
    failureMessage: string,
    action: () => Promise<unknown>,
    { refusal = () => failureMessage, settles = false }: { refusal?: (error: unknown) => string | null; settles?: boolean } = {},
  ): Promise<ActionOutcome> {
    let outcome: ActionOutcome = "done";
    await run(failureMessage, async () => {
      let failure: unknown = null;
      try {
        await action();
      } catch (error) {
        console.error(error);
        failure = error ?? new Error("failed");
        outcome = wasRefused(failure) ? "refused" : "unknown";
      }
      const fresh = await reload();
      if (!failure) return;
      // Refused: say why. Outcome unknown but roster fresh: the screen now
      // shows what happened. Roster not fresh: the stale notice takes over.
      const message = wasRefused(failure) ? refusal(failure) : fresh && !settles && !(failure instanceof Collided) ? "連線中斷，以上是目前的狀態。" : null;
      if (message) throw new Notice(message);
    });
    return outcome;
  }

  function handleRegister(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (!userId) {
      navigate(`/auth?redirect=${encodeURIComponent(`/e/${event.slug}`)}`);
      return;
    }
    const invalid = validateEventAnswers(fields, answers);
    setAnswerError(invalid);
    if (invalid) return;
    const sent = JSON.stringify(answers);
    if (attempt.current?.answers !== sent) {
      const before = registrations.filter((row) => row.user_id === userId).map((row) => row.id);
      attempt.current = { answers: sent, key: crypto.randomUUID(), before };
    }
    const started = attempt.current;
    setCollided(false);
    let hit = false;
    const signUp = async () => {
      try {
        await registerForEvent(event.id, answers, started.key);
      } catch (error) {
        // 23505: this request collided with its own twin (the same key
        // arriving twice) or with a registration that already exists.
        // Either way the answer is the registration itself, and the read
        // that follows every action is what looks for it. Rethrown without
        // its code so the outcome counts as unknown and the key is kept.
        if ((error as { code?: unknown } | null)?.code !== "23505") throw error;
        hit = true;
        throw new Collided();
      }
    };
    void act("報名失敗，請再試一次。", signUp, { refusal: registerRefusal }).then((outcome) => {
      // Answered either way: this attempt is over.
      if (outcome !== "unknown" && attempt.current === started) attempt.current = null;
      // Said only now, when the read that followed is back.
      setCollided(hit);
    });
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
  const terms = [
    fee && `每人 ${fee}`,
    // The site has no way to check anyone's age; say so next to the limit.
    event.min_age !== null && `${event.min_age} 歲以上（無法線上驗證年齡）`,
    event.invite_only && "僅限受邀",
  ].filter(Boolean);
  const place = [event.location_name, event.location_address].filter(Boolean).join("　");

  return (
    <>
      <header>
        <h1>{event.title}</h1>
        <p className="lead">{formatWhen(event.starts_at, event.ends_at)}</p>
        {place && <p className="lead">{mapsUrl ? <a href={mapsUrl} target="_blank" rel="noreferrer">{place}</a> : place}</p>}
        {terms.length > 0 && <p className="lead">{terms.join("　")}</p>}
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

        {attendance.status === "loading" && <Reading />}
        {attendance.status === "error" && <LoadError retry={reload} />}
        {attendance.status === "ready" && attendance.stale && <LoadError retry={reload}>讀不到最新狀態。</LoadError>}

        {seat.kind === "open" && current && (
          <form className="stack" onSubmit={handleRegister}>
            {userId && <EventFields fields={fields} answers={answers} onChange={(key, value) => setAnswers((previous) => ({ ...previous, [key]: value }))} />}
            {answerError && <p className="error" role="alert">{answerError}</p>}
            <button type="submit" className="btn" disabled={pending}>{seat.full ? "排候補" : "我要參加"}</button>
          </form>
        )}

        {current && (seat.kind === "going" || seat.kind === "awaiting_host" || seat.kind === "waitlisted") && (
          <div className="row">
            <strong>{{ going: "你已報名", awaiting_host: "等主辦確認中", waitlisted: "你在候補名單" }[seat.kind]}</strong>
            {fee && seat.kind === "going" && !seat.registration.payment_declared_at && (
              <button type="button" className="link" disabled={pending} onClick={() => void act("操作失敗，請再試一次。", () => declarePayment(seat.registration.id))}>
                我已付款
              </button>
            )}
            <button type="button" className="link" disabled={pending} onClick={() => void act("取消失敗，請再試一次。", () => cancelRegistration(seat.registration.id))}>
              取消報名
            </button>
          </div>
        )}

        {current && seat.kind === "offered" && (
          <div className="row">
            <strong>有位子了</strong>
            <button type="button" className="btn" disabled={pending} onClick={() => void act("確認失敗，請再試一次。", () => acceptOffer(seat.registration.id))}>
              確認出席
            </button>
            <button type="button" className="link" disabled={pending} onClick={() => void act("操作失敗，請再試一次。", () => declineOffer(seat.registration.id))}>
              不去了
            </button>
          </div>
        )}

        {error && <p className="error" role="alert">{error}</p>}
        {collided && current && seat.kind === "open" && <p className="error" role="alert">報名還沒確認，請再按一次。</p>}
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
          <Roster eventId={event.id} rows={roster} current={current} pending={pending} act={act} />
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

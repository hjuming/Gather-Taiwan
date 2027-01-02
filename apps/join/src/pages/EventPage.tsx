import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { classifySignUpFailure, signUpAttempt, SIGN_UP_UNCONFIRMED, type SignUpAttempt } from "../lib/sign-up";
import { useNavigate, useParams } from "react-router-dom";
import {
  cancelEvent,
  cancelRegistration,
  declarePayment,
  getEventBySlug,
  getEventFields,
  getGuestInvitationEvent,
  getPublicEventSummary,
  getMyRegistrationForEvent,
  registerForEvent,
  respondToGuestInvitation,
  reportPaymentInstructions,
  verifyEventPasswordBySlug,
} from "../lib/api";
import { supabase } from "../lib/supabase";
import { useSession } from "../lib/useSession";
import { SafeRichText } from "../security/security";
import { REGISTRATION_STATUS_LABEL, type EventFieldRow, type EventRow, type RegistrationRow } from "../lib/types";
import type { PublicEventSummary } from "../lib/api";
import RosterManager from "../components/RosterManager";
import InvitationManager from "../components/InvitationManager";
import PrivateEventInlineEditor from "../components/PrivateEventInlineEditor";
import { validateEventAnswers, type EventAnswer } from "../lib/event-fields";
import {
  copyText,
  getEventShareText,
  getEventShareUrl,
  getGoogleMapsEmbedUrl,
  getGoogleMapsSearchUrl,
  getLineShareUrl,
} from "../lib/event-links";
import { getGatheringTypeLabel, resolveCoverImage } from "../lib/gathering-types";
import { formatTaipeiDateTimeRange } from "../lib/date-time";
import { formatEventFee } from "../lib/event-fee";
import {
  consumeInviteeTokenFragment,
  getStoredInviteeToken,
  mergeGuestInvitationInvitee,
  type GuestInvitationEvent,
  type GuestInvitationInvitee,
  type GuestInvitationRosterResponse,
} from "../lib/guest-invitations";

const VISIBILITY_LABEL: Record<EventRow["visibility"], string> = {
  public: "公開活動",
  unlisted: "不公開列表",
  private: "私密活動",
};

function formatDateRange(startsAt: string, endsAt: string): string {
  return formatTaipeiDateTimeRange(startsAt, endsAt);
}

export default function EventPage() {
  const { slug } = useParams<{ slug: string }>();
  const navigate = useNavigate();
  const { session, loading: sessionLoading } = useSession();

  const [event, setEvent] = useState<EventRow | null | "not-found">(null);
  const [guestInvitation, setGuestInvitation] = useState<GuestInvitationEvent | null>(null);
  const [publicSummary, setPublicSummary] = useState<PublicEventSummary | null>(null);
  // The count under the title could not be read: said, not left blank.
  const [summaryUnread, setSummaryUnread] = useState(false);
  const [fields, setFields] = useState<EventFieldRow[]>([]);
  const [answers, setAnswers] = useState<Record<string, EventAnswer>>({});
  const [myRegistration, setMyRegistration] = useState<RegistrationRow | null>(null);
  // The idempotency key of the sign-up in progress; see lib/sign-up.ts.
  const attempt = useRef<SignUpAttempt | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  // Whether the sign-up form, the visitor's own registration and their
  // role have been read. Until they have, the page shows what it knows of
  // the gathering and offers no action that depends on the rest.
  const [details, setDetails] = useState<"reading" | "ready" | "failed">("reading");
  // A sign-up was sent and neither its answer nor the read-back arrived.
  const [outcomeUnknown, setOutcomeUnknown] = useState(false);
  const [isOrganizerAdmin, setIsOrganizerAdmin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [updatingInviteeId, setUpdatingInviteeId] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [reportNote, setReportNote] = useState("");
  const [showReportField, setShowReportField] = useState(false);
  const [coverExpanded, setCoverExpanded] = useState(false);
  const [showInlineEditor, setShowInlineEditor] = useState(false);

  const load = useCallback(async () => {
    if (!slug) return;
    const fragmentToken = consumeInviteeTokenFragment(slug);
    const tokenForSlug = fragmentToken ?? getStoredInviteeToken(slug);
    let eventShown = false;
    setDetails("reading");
    try {
      const row = await getEventBySlug(slug);
      setPublicSummary(null);
      setSummaryUnread(false);
      setFields([]);
      setAnswers({});
      setGuestInvitation(null);
      setIsOrganizerAdmin(false);
      if (!row) {
        const guestEvent = await getGuestInvitationEvent(slug, tokenForSlug).catch(() => null);
        if (guestEvent) {
          setGuestInvitation(guestEvent);
          setPublicSummary({
            organizerDisplayName: guestEvent.organizer_display_name,
            registrationCount: guestEvent.attending_count,
            capacity: guestEvent.capacity,
            showCapacity: guestEvent.capacity !== null,
          });
          setEvent(guestEvent as unknown as EventRow);
          setDetails("ready");
          return;
        }
        setEvent("not-found");
        return;
      }
      setEvent(row);
      eventShown = true;
      if (row) {
        const [eventFields, summary] = await Promise.all([
          getEventFields(row.id),
          getPublicEventSummary(row.slug).catch(() => undefined),
        ]);
        setFields(eventFields);
        setPublicSummary(summary ?? null);
        setSummaryUnread(summary === undefined);
      }
      if (row && session) {
        const reg = await getMyRegistrationForEvent(row.id);
        setMyRegistration(reg);

        const { data: adminCheck, error: adminError } = await supabase.rpc("is_organizer_admin", {
          p_organizer_id: row.organizer_id,
        });
        if (adminError) throw adminError;
        const isAdmin = Boolean(adminCheck);
        setIsOrganizerAdmin(isAdmin);
        if (isAdmin && row.visibility === "private" && row.invite_only) {
          const hostGuestEvent = await getGuestInvitationEvent(
            row.slug,
            null,
          ).catch(() => null);
          if (hostGuestEvent) setGuestInvitation(hostGuestEvent);
        }
      }
      setDetails("ready");
    } catch (err) {
      // The gathering itself is on screen: say what is missing there,
      // next to the retry, instead of a page-level error.
      if (eventShown) setDetails("failed");
      else setError(err instanceof Error ? err.message : "讀取活動失敗");
    }
  }, [slug, session]);

  // Reading before the session is known would read twice, once signed out
  // and once signed in, and the slower answer would win.
  useEffect(() => {
    if (!sessionLoading) load();
  }, [load, sessionLoading]);

  // Once a registration has been seen the question is settled, also for
  // the form that comes back after cancelling it.
  useEffect(() => {
    if (myRegistration) {
      setUnconfirmed(false);
      attempt.current = null;
    }
  }, [myRegistration]);

  // Until the gathering has been read there is nothing true to show about
  // it: no count, no sign-up button. A read that failed says so and can be
  // tried again, rather than leaving a blank page.
  if (sessionLoading || event === null) {
    return (
      <div className="page">
        {error ? (
          <>
            <div className="banner banner--error" role="alert">沒有讀到聚會：{error}</div>
            <button type="button" className="btn-secondary" onClick={() => { setError(null); load(); }}>再讀一次</button>
          </>
        ) : (
          <p role="status">正在讀取聚會</p>
        )}
      </div>
    );
  }

  if (event === "not-found") {
    return (
      <div className="page">
        <h1>找不到這個活動</h1>
        <p className="hint">連結可能失效、活動是私密的，或需要密碼。</p>
        <div className="stack card">
          <div className="field">
            <label htmlFor="password">輸入活動密碼</label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
          {error && <div className="banner banner--error">{error}</div>}
          <div className="actions">
            <button
              type="button"
              className="btn-primary"
              onClick={async () => {
                if (!slug) return;
                if (!session) {
                  navigate(`/auth?redirect=${encodeURIComponent(`/e/${slug}`)}`);
                  return;
                }
                setError(null);
                setBusy(true);
                try {
                  const ok = await verifyEventPasswordBySlug(slug, password);
                  if (ok) {
                    await load();
                  } else {
                    setError("密碼錯誤，或此活動不需要密碼");
                  }
                } catch (err) {
                  setError(err instanceof Error ? err.message : "驗證失敗");
                } finally {
                  setBusy(false);
                }
              }}
              disabled={busy}
            >
              確認密碼
            </button>
          </div>
          {!session && (
            <p className="hint">需要先登入才能解鎖私密活動；登入後回到這頁再輸入密碼。</p>
          )}
        </div>
      </div>
    );
  }

  const isOpen = event.status === "published";
  const isCancelled = event.status === "cancelled";
  const isGuestInvitation = guestInvitation !== null;

  async function handleRegister(formEvent: FormEvent) {
    formEvent.preventDefault();
    if (!session) {
      navigate(`/auth?redirect=${encodeURIComponent(`/e/${slug}`)}`);
      return;
    }
    const answerError = validateEventAnswers(fields, answers);
    if (answerError) {
      setError(answerError);
      return;
    }
    setError(null);
    setUnconfirmed(false);
    setBusy(true);
    const eventId = (event as EventRow).id;
    attempt.current = signUpAttempt(attempt.current, answers, () => crypto.randomUUID());
    try {
      await registerForEvent(eventId, answers, attempt.current.key);
      attempt.current = null;
      setNotice("報名已送出");
      await load();
    } catch (err) {
      const failure = classifySignUpFailure(err);
      if (failure.kind === "refused") {
        attempt.current = null;
        setError(failure.message);
        return;
      }
      // Already recorded, or no answer came back: what is true is whatever
      // the registration read says once it has finished. Only then, and
      // only when it found nothing, is the visitor asked to press again
      // (the same key goes out, so it cannot register twice).
      try {
        const registration = await getMyRegistrationForEvent(eventId);
        if (registration) {
          attempt.current = null;
          setMyRegistration(registration);
          setNotice("報名已送出");
        } else {
          setUnconfirmed(true);
        }
      } catch {
        // Nothing is known: the sign-up may stand. Pressing "sign up"
        // again is not offered until a read has settled it.
        setOutcomeUnknown(true);
      }
    } finally {
      setBusy(false);
    }
  }

  /** Reads the visitor's registration again after an unknown outcome. */
  async function handleRecheck() {
    setBusy(true);
    try {
      const registration = await getMyRegistrationForEvent((event as EventRow).id);
      setOutcomeUnknown(false);
      if (registration) {
        attempt.current = null;
        setMyRegistration(registration);
        setNotice("報名已送出");
      } else {
        setUnconfirmed(true);
      }
    } catch {
      setOutcomeUnknown(true);
    } finally {
      setBusy(false);
    }
  }

  /** The roster changed: the count under the title is read again. */
  function refreshSummary() {
    if (!slug) return;
    getPublicEventSummary(slug)
      .then((summary) => { setPublicSummary(summary); setSummaryUnread(false); })
      .catch(() => setSummaryUnread(true));
  }

  async function handleCancelRegistration() {
    if (!myRegistration) return;
    setError(null);
    setBusy(true);
    try {
      await cancelRegistration(myRegistration.id);
      setNotice("已取消報名");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "取消失敗");
    } finally {
      setBusy(false);
    }
  }

  async function handleDeclarePayment() {
    if (!myRegistration) return;
    setError(null);
    setBusy(true);
    try {
      await declarePayment(myRegistration.id);
      setNotice("已標記完成付款聲明");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失敗");
    } finally {
      setBusy(false);
    }
  }

  async function handleCancelEvent() {
    if (!window.confirm("確定要取消整場活動嗎？所有報名者都會收到通知。")) return;
    setError(null);
    setBusy(true);
    try {
      await cancelEvent((event as EventRow).id);
      setNotice("活動已取消");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "取消活動失敗");
    } finally {
      setBusy(false);
    }
  }

  async function handleReport(formEvent: FormEvent) {
    formEvent.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await reportPaymentInstructions((event as EventRow).id, reportNote);
      setNotice("已送出檢舉，感謝回報");
      setShowReportField(false);
      setReportNote("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "送出失敗");
    } finally {
      setBusy(false);
    }
  }

  async function handleCopyLink() {
    setError(null);
    try {
      await copyText(getEventShareUrl((event as EventRow).slug));
      // 成功提示的橫幅在頁面最上方，但這顆按鈕在頁面中段——按下去看不到任何回饋。
      // 直接在按鈕上回報，兩秒後復原。
      setLinkCopied(true);
      window.setTimeout(() => setLinkCopied(false), 2000);
    } catch {
      setError("複製失敗，請手動複製瀏覽器網址");
    }
  }

  const eventUrl = getEventShareUrl(event.slug);
  const mapsUrl = getGoogleMapsSearchUrl(event);
  const mapEmbedUrl = getGoogleMapsEmbedUrl(event);
  const shareText = getEventShareText(event, eventUrl);
  const gatheringTypeLabel = getGatheringTypeLabel(event.gathering_type);

  function handleGuestUpdated(result: {
    id: string;
    guest_response: GuestInvitationRosterResponse;
    guest_display_name: string;
    attending_count: number;
  }) {
    setGuestInvitation((previous) => {
      if (!previous) return previous;
      const updatedInvitee: GuestInvitationInvitee = {
        id: result.id,
        display_name: result.guest_display_name,
        response: result.guest_response,
      };
      const invitees = mergeGuestInvitationInvitee(previous.invitees ?? [], updatedInvitee);
      return {
        ...previous,
        invitees,
        guest_response: result.guest_response,
        guest_display_name: result.guest_display_name,
        attending_count: result.attending_count,
      };
    });
    setPublicSummary((previous) => previous ? { ...previous, registrationCount: result.attending_count } : previous);
    setNotice(
      result.guest_response === "attending"
        ? "已確認出席。"
        : result.guest_response === "declined"
          ? "已記下不克出席。"
          : "已改為邀請中。",
    );
  }

  async function handleGuestStatusChange(invitee: GuestInvitationInvitee) {
    if (!guestInvitation) return;
    const nextResponse: GuestInvitationRosterResponse = {
      pending: "attending",
      attending: "declined",
      declined: "pending",
    }[invitee.response] as GuestInvitationRosterResponse;
    setUpdatingInviteeId(invitee.id);
    setError(null);
    try {
      const tokenForSlug = getStoredInviteeToken(guestInvitation.slug);
      if (!tokenForSlug || guestInvitation.guest_invitee_id !== invitee.id) {
        throw new Error("這個邀請連結只能回覆自己的出席狀態");
      }
      const result = await respondToGuestInvitation(guestInvitation.slug, tokenForSlug, nextResponse);
      handleGuestUpdated(result);
      const refreshed = await getGuestInvitationEvent(
        guestInvitation.slug,
        tokenForSlug,
      ).catch(() => null);
      if (refreshed) {
        setGuestInvitation(refreshed);
        setPublicSummary((previous) => previous ? { ...previous, registrationCount: refreshed.attending_count } : previous);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新出席狀態失敗");
    } finally {
      setUpdatingInviteeId(null);
    }
  }

  async function handleInlineEventSaved(updated: EventRow) {
    setEvent(updated);
    setShowInlineEditor(false);
    const refreshed = await getGuestInvitationEvent(
      updated.slug,
        getStoredInviteeToken(updated.slug),
    ).catch(() => null);
    if (refreshed) {
      setGuestInvitation(refreshed);
      setPublicSummary((previous) => previous ? {
        ...previous,
        organizerDisplayName: refreshed.organizer_display_name,
        registrationCount: refreshed.attending_count,
        capacity: refreshed.capacity,
        showCapacity: refreshed.capacity !== null,
      } : previous);
    }
    setNotice("已儲存，這個頁面就是可以直接分享的邀請頁。");
  }

  async function handleCopyGuestShare() {
    try {
      await copyText(shareText);
      setShareCopied(true);
      window.setTimeout(() => setShareCopied(false), 2000);
    } catch {
      setError("複製失敗，請手動複製聚會資訊");
    }
  }

  if (isGuestInvitation && guestInvitation) {
    const invitees = guestInvitation.invitees ?? [];
    const pendingCount = invitees.filter((invitee) => invitee.response === "pending").length;
    const declinedCount = invitees.filter((invitee) => invitee.response === "declined").length;

    const responseLabel = {
      attending: "已確認",
      pending: "邀請中",
      declined: "不克出席",
    } as const;

    return (
      <div className="event-page guest-invitation-page">
        {notice && <div className="banner banner--success" aria-live="polite">{notice}</div>}
        {error && <div className="banner banner--error" role="alert">{error}</div>}

        <section className="event-hero guest-invitation-hero" aria-labelledby="guest-event-title">
          <button
            type="button"
            className="btn-text guest-invitation-cover"
            onClick={() => setCoverExpanded(true)}
            aria-label="放大活動代表圖"
          >
            <img src={resolveCoverImage(guestInvitation)} alt={`${guestInvitation.title}代表圖`} />
          </button>
          <div className="event-hero__veil" />
          <div className="event-hero__copy">
            <h1 id="guest-event-title">{guestInvitation.title}</h1>
            <p>{guestInvitation.summary || "相招來聚會"}</p>
          </div>
        </section>

        <div className="event-page__body">
          <section className="guest-invitation-summary" aria-label="聚會資訊">
            <strong><span aria-hidden="true">📅</span> {formatDateRange(guestInvitation.starts_at, guestInvitation.ends_at)}</strong>
            <div className="guest-invitation-summary__location">
              <div className="guest-invitation-summary__location-copy">
                <strong><span aria-hidden="true">📍</span> {guestInvitation.location_name || "尚未提供地點"}</strong>
                {guestInvitation.location_address && mapsUrl ? (
                  <a className="guest-invitation-summary__address" href={mapsUrl} target="_blank" rel="noreferrer">
                    {guestInvitation.location_address}
                  </a>
                ) : guestInvitation.location_address ? (
                  <span className="guest-invitation-summary__address">{guestInvitation.location_address}</span>
                ) : null}
              </div>
            </div>
            <strong><span aria-hidden="true">💰</span> {formatEventFee(guestInvitation)}</strong>
            <div className="guest-invitation-summary__people">
              <strong>
                <span aria-hidden="true">👥</span>{" "}
                {guestInvitation.capacity !== null
                  ? `${guestInvitation.attending_count} / ${guestInvitation.capacity} 人`
                  : `${guestInvitation.attending_count} 人`}
              </strong>
            </div>
          </section>

          <div
            className={`guest-invitation-summary__actions${session && isOrganizerAdmin ? " guest-invitation-summary__actions--host" : ""}`}
            aria-label="聚會操作"
          >
            {session && isOrganizerAdmin && (
              <button
                type="button"
                className="btn-text guest-invitation-summary__action guest-invitation-summary__action--edit"
                onClick={() => setShowInlineEditor((previous) => !previous)}
                aria-label={showInlineEditor ? "關閉編輯" : "編輯聚會"}
                title={showInlineEditor ? "關閉編輯" : "編輯聚會"}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="m4 16-.8 4.8L8 20l11.5-11.5a2.8 2.8 0 0 0-4-4L4 16Z" />
                  <path d="m13.5 6.5 4 4" />
                  <path d="M4 20h5" />
                </svg>
              </button>
            )}
            {mapsUrl && (
              <a
                className="btn-text guest-invitation-summary__action guest-invitation-summary__action--nav"
                href={mapsUrl}
                target="_blank"
                rel="noreferrer"
                aria-label="在地圖查看位置"
                title="在地圖查看位置"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  <path d="m3 11 18-8-8 18-2-7-8-3Z" />
                  <path d="m11 14 4-4" />
                </svg>
              </a>
            )}
            <button
              type="button"
              className="btn-text guest-invitation-summary__action guest-invitation-summary__share"
              onClick={handleCopyGuestShare}
              aria-label={shareCopied ? "已複製聚會資訊" : "分享聚會資訊"}
              title={shareCopied ? "已複製聚會資訊" : "分享聚會資訊"}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                {shareCopied ? (
                  <path d="m5 12 4 4L19 6" />
                ) : (
                  <>
                    <path d="M12 16V3m0 0 4 4m-4-4L8 7" />
                    <path d="M5 12v8h14v-8" />
                  </>
                )}
              </svg>
            </button>
          </div>

          {session && isOrganizerAdmin && showInlineEditor && (
            <section className="guest-invitation-host-tools" aria-label="主辦人設定">
              <PrivateEventInlineEditor event={event} onSaved={handleInlineEventSaved} onCancel={() => setShowInlineEditor(false)} />
            </section>
          )}

          <section className="guest-invitation-roster" aria-label="出席狀況">
            {session && isOrganizerAdmin && showInlineEditor ? (
              <InvitationManager
                eventId={event.id}
                slug={event.slug}
                capacity={event.capacity}
                embedded
                onChanged={async () => {
                  const refreshed = await getGuestInvitationEvent(
                    event.slug,
                    getStoredInviteeToken(event.slug),
                  ).catch(() => null);
                  if (refreshed) setGuestInvitation(refreshed);
                }}
              />
            ) : invitees.length > 0 ? (
              <>
                <p className="guest-invitation-roster__hint">
                  {guestInvitation.guest_invitee_id
                    ? "這是你的個人邀請連結；可再次用原始連結開啟並修改，主辦人重發後舊連結會失效。"
                    : "此連結可查看名單與出席狀況；請使用個人邀請連結回覆。"}
                </p>
                <ul className="guest-invitation-roster__list">
                  {invitees.map((invitee) => (
                    <li key={invitee.id}>
                      <strong>{invitee.display_name}</strong>
                      {guestInvitation.guest_invitee_id === invitee.id ? (
                        <button
                          type="button"
                          className={`status-pill guest-invitation-roster__status ${invitee.response === "attending" ? "status-pill--confirmed" : invitee.response === "declined" ? "status-pill--declined" : "status-pill--muted"}`}
                          onClick={() => handleGuestStatusChange(invitee)}
                          disabled={updatingInviteeId !== null}
                          aria-label={`${invitee.display_name}目前${responseLabel[invitee.response]}，點選切換狀態`}
                        >
                          {responseLabel[invitee.response]}
                        </button>
                      ) : (
                        <span className={`status-pill ${invitee.response === "attending" ? "status-pill--confirmed" : invitee.response === "declined" ? "status-pill--declined" : "status-pill--muted"}`}>
                          {responseLabel[invitee.response]}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </>
            ) : <p className="hint">受邀名單尚未建立。</p>}
            {!(session && isOrganizerAdmin && showInlineEditor) && invitees.length > 0 && (
              <p className="guest-invitation-roster__stats">
                出席人數 {guestInvitation.attending_count}{guestInvitation.capacity !== null ? ` / ${guestInvitation.capacity}` : ""}
                （邀請中 {pendingCount} · 不克出席 {declinedCount}）
              </p>
            )}
          </section>
        </div>

        {coverExpanded && (
          <div className="guest-invitation-lightbox" role="dialog" aria-modal="true" aria-label="活動代表圖">
            <button type="button" className="guest-invitation-lightbox__backdrop" onClick={() => setCoverExpanded(false)} aria-label="關閉代表圖" />
            <button type="button" className="btn-text guest-invitation-lightbox__close" onClick={() => setCoverExpanded(false)}>關閉</button>
            <img src={resolveCoverImage(guestInvitation)} alt={`${guestInvitation.title}代表圖`} />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="event-page">
      <section className="event-hero" aria-labelledby="event-title">
        <img src={resolveCoverImage(event)} alt="" width="1672" height="941" fetchPriority="high" />
        <div className="event-hero__veil" />
        <div className="event-hero__copy">
          <h1 id="event-title">{event.title}</h1>
          {event.summary && <p>{event.summary}</p>}
          {publicSummary?.showCapacity && publicSummary.registrationCount !== null && (
            <p className="event-register__details" aria-label="出席人數">
              {publicSummary.capacity === null
                ? <>已有 <strong>{publicSummary.registrationCount}</strong> 人</>
                : <><strong>{publicSummary.registrationCount} / {publicSummary.capacity}</strong> 人</>}
            </p>
          )}
          {summaryUnread && (
            <p className="event-register__details" role="status">
              人數沒有讀到。{" "}
              <button type="button" className="btn-secondary" onClick={refreshSummary}>重讀人數</button>
            </p>
          )}
          <p className="hint">
            {[publicSummary?.organizerDisplayName && `${publicSummary.organizerDisplayName} 發起`, VISIBILITY_LABEL[event.visibility], gatheringTypeLabel].filter(Boolean).join("・")}
          </p>
        </div>
      </section>

      <div className="event-page__body">
        {notice && <div className="banner banner--success" aria-live="polite">{notice}</div>}
        {error && <div className="banner banner--error" role="alert">{error}</div>}
        {isCancelled && <div className="banner banner--error">此活動已由主辦人取消</div>}


        <section id="event-details" className="event-facts" aria-label="活動基本資料">
          <div className="event-fact event-fact--wide">
            <span className="event-fact__label">日期與時間</span>
            <strong>{formatDateRange(event.starts_at, event.ends_at)}</strong>
          </div>
          <div className="event-fact event-fact--wide">
            <span className="event-fact__label">地點</span>
            {event.location_name ? (
              <a href={mapsUrl ?? undefined} target="_blank" rel="noreferrer">
                {event.location_name}
              </a>
            ) : (
              <strong>尚未提供</strong>
            )}
            {event.location_address && <span>{event.location_address}</span>}
            {mapEmbedUrl && (
              <div className="event-map">
                <iframe src={mapEmbedUrl} title="活動地點地圖" loading="lazy" referrerPolicy="no-referrer-when-downgrade" />
                <a href={mapsUrl ?? undefined} target="_blank" rel="noreferrer" className="event-map__link">
                  在 Google 地圖開啟 ↗
                </a>
              </div>
            )}
          </div>
          <div className="event-fact">
            <span className="event-fact__label">費用</span>
            <strong>{formatEventFee(event)}</strong>
          </div>
          <div className="event-fact">
            <span className="event-fact__label">人數上限</span>
            <strong>{event.capacity ? `${event.capacity} 人` : "不限人數"}</strong>
          </div>
          {event.min_age && (
            <div className="event-fact">
              <span className="event-fact__label">年齡限制</span>
              <strong>{event.min_age} 歲以上（無法線上驗證年齡）</strong>
            </div>
          )}
        </section>

        {/* 分享只留兩個出口：一個主要（LINE，帶完整活動資訊）、一個備用（複製連結）。
            原本的「分享活動」「複製分享內容」與這兩個功能重疊，已移除以免選擇困難。 */}
        <section className="event-share event-share--full" aria-label="分享活動">
          <a className="btn-primary" href={getLineShareUrl(shareText)} target="_blank" rel="noreferrer">
            分享到 LINE
          </a>
          <button type="button" className="btn-secondary" onClick={handleCopyLink} aria-live="polite">
            {linkCopied ? "已複製 ✓" : "複製連結"}
          </button>
        </section>

        {event.description && (
          <section id="event-description" className="event-section">
            <h2>活動說明</h2>
            <div className="event-richtext"><SafeRichText html={event.description} /></div>
          </section>
        )}

        {event.payment_instructions && (
          <section id="event-payment" className="event-section event-section--quiet">
            <h2>收款說明</h2>
            <div className="event-richtext"><SafeRichText html={event.payment_instructions} /></div>
            {/* 主辦人是這段文字的作者，不該看到「檢舉我自己」。 */}
            {details === "ready" && session && !isOrganizerAdmin && !showReportField && (
              <button type="button" className="btn-text" onClick={() => setShowReportField(true)}>
                檢舉這則收款說明
              </button>
            )}
            {showReportField && (
              <form className="stack--tight" onSubmit={handleReport}>
                <textarea value={reportNote} onChange={(e) => setReportNote(e.target.value)} placeholder="說明可疑之處（選填）" />
                <button type="submit" className="btn-secondary" disabled={busy}>送出檢舉</button>
              </form>
            )}
          </section>
        )}

        <section className="event-register" aria-labelledby="registration-title">
          <h2 id="registration-title">報名</h2>
          {session && isOrganizerAdmin && !isCancelled && (
            <div className="actions">
                <>
                  <button type="button" className="btn-secondary" onClick={() => setShowInlineEditor((previous) => !previous)}>
                    {showInlineEditor ? "關閉編輯" : "編輯聚會"}
                  </button>
                  <button type="button" className="btn-text" onClick={handleCancelEvent} disabled={busy}>取消整場活動</button>
                </>
            </div>
          )}

          {session && isOrganizerAdmin && showInlineEditor && !isCancelled && (
            <PrivateEventInlineEditor event={event} onSaved={handleInlineEventSaved} onCancel={() => setShowInlineEditor(false)} />
          )}

          {details === "reading" ? (
            <p role="status">正在讀取報名狀態</p>
          ) : details === "failed" ? (
            <>
              <div className="banner banner--error" role="alert">報名狀態沒有讀到。</div>
              <button type="button" className="btn-secondary" onClick={() => load()}>再讀一次</button>
            </>
          ) : outcomeUnknown ? (
            <>
              <div className="banner banner--error" role="alert">連線中斷，還不知道報名有沒有成立。</div>
              <button type="button" className="btn-secondary" onClick={handleRecheck} disabled={busy}>{busy ? "查詢中" : "重查"}</button>
            </>
          ) : myRegistration ? (
            <div className="stack">
              <span className={`status-pill ${myRegistration.status === "confirmed" ? "status-pill--confirmed" : ""}`}>
                {REGISTRATION_STATUS_LABEL[myRegistration.status]}
              </span>
              {["offered", "pending_organizer_confirmation", "confirmed", "waitlisted"].includes(myRegistration.status) && (
                <div className="actions">
                  {Number(event.fee_amount) > 0 && !myRegistration.payment_declared_at && (
                    <button type="button" className="btn-secondary" onClick={handleDeclarePayment} disabled={busy}>我已完成付款</button>
                  )}
                  <button type="button" className="btn-secondary" onClick={handleCancelRegistration} disabled={busy}>取消我的報名</button>
                </div>
              )}
              {myRegistration.payment_declared_at && <p className="hint">已聲明付款：{new Date(myRegistration.payment_declared_at).toLocaleString("zh-TW")}</p>}
            </div>
          ) : isOpen ? (
            <form onSubmit={handleRegister} className="stack">
              {session && fields.length > 0 && (
                <div className="stack--tight">
                  <h3>報名資料</h3>
                  {fields.map((field) => (
                    <EventFieldInput key={field.id} field={field} value={answers[field.field_key]} onChange={(value) => setAnswers((previous) => ({ ...previous, [field.field_key]: value }))} />
                  ))}
                </div>
              )}
              {unconfirmed && <div className="banner banner--error" role="alert">{SIGN_UP_UNCONFIRMED}</div>}
              <button type="submit" className="btn-primary event-register__cta" disabled={busy}>{busy ? "送出中…" : session ? "我要報名" : "登入後報名"}</button>
            </form>
          ) : <p className="hint">目前未開放報名</p>}
        </section>

        <a href={`/contact/?event=${encodeURIComponent(event.slug)}`}>聯絡聚場台灣</a>

        {session && isOrganizerAdmin && (
          <section id="roster-title" className="event-section roster-section">
            <h2>名單</h2>
            {event.visibility === "private" && event.invite_only && (
              <>
                <h3>共用邀請回覆</h3>
                <InvitationManager eventId={event.id} slug={event.slug} capacity={event.capacity} />
              </>
            )}
            <RosterManager eventId={event.id} capacity={event.capacity} onChanged={refreshSummary} />
          </section>
        )}
      </div>

    </div>
  );
}

function EventFieldInput({
  field,
  value,
  onChange,
}: {
  field: EventFieldRow;
  value: EventAnswer;
  onChange: (value: EventAnswer) => void;
}) {
  const fieldId = `event-field-${field.id}`;
  const requiredLabel = field.is_required ? "（必填）" : "（選填）";

  if (field.field_type === "short_text" || field.field_type === "long_text") {
    return (
      <div className="field">
        <label htmlFor={fieldId}>
          {field.label} {requiredLabel}
        </label>
        {field.field_type === "long_text" ? (
          <textarea
            id={fieldId}
            value={typeof value === "string" ? value : ""}
            onChange={(event) => onChange(event.target.value)}
          />
        ) : (
          <input
            id={fieldId}
            type="text"
            value={typeof value === "string" ? value : ""}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </div>
    );
  }

  if (field.field_type === "single_choice") {
    return (
      <div className="field">
        <label htmlFor={fieldId}>
          {field.label} {requiredLabel}
        </label>
        <select id={fieldId} value={typeof value === "string" ? value : ""} onChange={(event) => onChange(event.target.value)}>
          <option value="">請選擇</option>
          {(field.options ?? []).map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      </div>
    );
  }

  if (field.field_type === "multiple_choice") {
    const selected = Array.isArray(value) ? value : [];
    return (
      <fieldset className="field fieldset-reset">
        <legend>
          {field.label} {requiredLabel}
        </legend>
        <div className="choice-list">
          {(field.options ?? []).map((option) => (
            <label key={option} className="check-field">
              <input
                type="checkbox"
                checked={selected.includes(option)}
                onChange={(event) =>
                  onChange(
                    event.target.checked ? [...selected, option] : selected.filter((item) => item !== option),
                  )
                }
              />
              {option}
            </label>
          ))}
        </div>
      </fieldset>
    );
  }

  return (
    <label className="check-field" htmlFor={fieldId}>
      <input
        id={fieldId}
        type="checkbox"
        checked={value === true}
        onChange={(event) => onChange(event.target.checked)}
      />
      {field.label} {requiredLabel}
    </label>
  );
}

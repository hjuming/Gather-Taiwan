import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import {
  createEvent,
  getEventBySlug,
  createOrganizer,
  getMyOrganizers,
  updateEventCover,
  type OrganizerMembership,
} from "../lib/api";
import { useSession } from "../lib/useSession";
import { createEventSlug, createSlug } from "../lib/slug";
import { DEFAULT_GATHERING_TYPE } from "../lib/gathering-types";
import { useErrorFocus } from "../lib/useErrorFocus";
import { removeEventCover, uploadEventCover, validateEventCoverFile } from "../lib/event-covers";
import DateTimeField from "../components/DateTimeField";
import GatheringTypeField from "../components/GatheringTypeField";
import LocationSearchField from "../components/LocationSearchField";
import {
  addTaipeiDays,
  dateTimePartsToTaipeiIso,
  dateTimePartsToTimestamp,
  daysBetween,
  getDefaultEventDateTime,
  getTaipeiDateTimeParts,
  isValidTime,
  isFutureDateTime,
  type DateTimeParts,
} from "../lib/date-time";

export default function EventCreatePage() {
  const { session, loading } = useSession();
  const navigate = useNavigate();

  const [organizers, setOrganizers] = useState<OrganizerMembership[]>([]);
  const [organizerId, setOrganizerId] = useState("");
  const [newOrganizerName, setNewOrganizerName] = useState("");
  const [creatingOrganizer, setCreatingOrganizer] = useState(false);

  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [description, setDescription] = useState("");
  // 預設保守：同學會、家族聚餐這類場合多半不想被陌生人搜到，想公開的人自己改。
  const [visibility, setVisibility] = useState<"public" | "unlisted" | "private">("unlisted");
  const [confirmationMode, setConfirmationMode] = useState<"instant" | "organizer_confirmed">("instant");
  const [startsAt, setStartsAt] = useState<DateTimeParts>(() => getDefaultEventDateTime().startsAt);
  const [endsAt, setEndsAt] = useState<DateTimeParts>(() => getDefaultEventDateTime().endsAt);
  const [locationName, setLocationName] = useState("");
  const [locationAddress, setLocationAddress] = useState("");
  const [hasCapacity, setHasCapacity] = useState(true);
  const [capacity, setCapacity] = useState(20);
  const [feeMode, setFeeMode] = useState<"free" | "fixed" | "on_site_split">("free");
  const [feeAmountInput, setFeeAmountInput] = useState("0");
  const [paymentInstructions, setPaymentInstructions] = useState("");
  const [hasMinAge, setHasMinAge] = useState(false);
  const [minAge, setMinAge] = useState(18);
  const [inviteOnly, setInviteOnly] = useState(false);
  const [showHeadcount, setShowHeadcount] = useState(true);
  const [gatheringType, setGatheringType] = useState<string>(DEFAULT_GATHERING_TYPE);
  // null 代表沿用類型預設圖；主辦人自選後才寫入實際路徑。
  const [coverImageUrl, setCoverImageUrl] = useState<string | null>(null);
  const [coverFile, setCoverFile] = useState<File | null>(null);

  const attempt = useRef<{ form: string; slug: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useErrorFocus(error);


  useEffect(() => {
    if (!session) return;
    getMyOrganizers()
      .then((rows) => {
        setOrganizers(rows);
        if (rows.length > 0) setOrganizerId(rows[0].organizer_id);
      })
      .catch((err) => setError(err instanceof Error ? err.message : "讀取主辦身份失敗"));
  }, [session]);

  useEffect(() => {
    if (!loading && !session) {
      navigate(`/auth?redirect=${encodeURIComponent("/events/new")}`, { replace: true });
    }
  }, [loading, session, navigate]);

  if (loading || !session) return null;

  async function handleCreateOrganizer(event: FormEvent) {
    event.preventDefault();
    setError(null);
    if (!newOrganizerName.trim()) {
      setError("請輸入主辦名稱");
      return;
    }
    setCreatingOrganizer(true);
    try {
      const slug = createSlug(newOrganizerName, "organizer", 63);
      const id = await createOrganizer(slug, newOrganizerName.trim());
      const rows = await getMyOrganizers();
      setOrganizers(rows);
      setOrganizerId(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "建立主辦身份失敗");
    } finally {
      setCreatingOrganizer(false);
    }
  }

  /**
   * 改開始日期時，結束日期跟著移動同樣的天數（沿用原本的時長）。
   * 不這樣做的話，改了開始日期就會留下「結束早於開始」的組合，
   * 而右側預覽只顯示開始日期，看不出來哪裡錯。
   */
  function handleStartsAtChange(next: DateTimeParts) {
    const dayShift = daysBetween(startsAt.date, next.date);
    if (dayShift !== 0) {
      setEndsAt((previous) => ({ ...previous, date: addTaipeiDays(previous.date, dayShift) }));
    }
    setStartsAt(next);
  }

  /**
   * Uploads the chosen picture for a gathering that exists, then opens it.
   * When the upload fails the edit page opens instead and says so; the
   * gathering is never made again for the sake of its picture.
   */
  async function finishWithCover(created: { id: string; slug: string }) {
    if (coverFile) {
      let uploadedCoverUrl: string | null = null;
      try {
        uploadedCoverUrl = await uploadEventCover(created.id, coverFile);
        await updateEventCover(created.id, uploadedCoverUrl);
      } catch {
        if (uploadedCoverUrl) await removeEventCover(uploadedCoverUrl).catch(() => undefined);
        navigate(`/e/${created.slug}/edit?coverUpload=failed`, { replace: true });
        return;
      }
    }
    navigate(`/e/${created.slug}`);
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);

    if (!organizerId) {
      setError("請先建立或選擇主辦身份");
      return;
    }
    if (!title.trim()) {
      setError("請輸入活動名稱");
      return;
    }
    if (!locationName.trim()) {
      setError("請輸入地點名稱");
      return;
    }
    if (!isValidTime(startsAt.time) || !isValidTime(endsAt.time)) {
      setError("請選擇有效的 24 小時制時間");
      return;
    }
    if (!isFutureDateTime(startsAt)) {
      setError("新的聚會不能使用過去的開始時間，請改選未來的日期或時間");
      return;
    }
    if (dateTimePartsToTimestamp(startsAt) >= dateTimePartsToTimestamp(endsAt)) {
      setError("結束時間必須晚於開始時間");
      return;
    }

    const feeAmount = feeMode === "fixed" && feeAmountInput !== "" ? Number(feeAmountInput) : 0;
    if (feeMode === "fixed" && (!Number.isSafeInteger(feeAmount) || feeAmount <= 0)) {
      setError("固定費用請填寫正整數；現場分攤請改選對應方式");
      return;
    }

    if (coverFile) {
      const coverError = await validateEventCoverFile(coverFile);
      if (coverError) {
        setError(coverError);
        return;
      }
    }

    setBusy(true);
    try {
      // The same form sent again keeps its link, so a gathering whose
      // "created" answer was lost is found again instead of made twice.
      const formKey = JSON.stringify([organizerId, title.trim(), startsAt, endsAt]);
      if (attempt.current?.form !== formKey) {
        attempt.current = { form: formKey, slug: createEventSlug(title, startsAt.date, 95) };
      }
      const slug = attempt.current.slug;
      const event_ = await createEvent({
        organizerId,
        slug,
        title: title.trim(),
        summary: summary.trim(),
        description: description.trim(),
        visibility,
        confirmationMode,
        timezone: "Asia/Taipei",
        startsAt: dateTimePartsToTaipeiIso(startsAt),
        endsAt: dateTimePartsToTaipeiIso(endsAt),
        locationName: locationName.trim(),
        locationAddress: locationAddress.trim(),
        capacity: hasCapacity ? capacity : null,
        feeAmount,
        feeMode,
        paymentInstructions: paymentInstructions.trim(),
        minAge: hasMinAge ? minAge : null,
        inviteOnly,
        showHeadcount,
        gatheringType,
        coverImageUrl: coverFile ? null : coverImageUrl,
      });
      await finishWithCover(event_);
    } catch (err) {
      // No answer does not mean no gathering: look for the one this form
      // would have made, and carry on from there instead of making another.
      const slug = attempt.current?.slug;
      const existing = slug ? await getEventBySlug(slug).catch(() => null) : null;
      if (existing && existing.organizer_id === organizerId) {
        await finishWithCover(existing);
        return;
      }
      setError(err instanceof Error ? err.message : "建立活動失敗");
    } finally {
      setBusy(false);
    }
  }

  if (organizers.length === 0) {
    return (
      <div className="page">
        <h1>主辦名稱</h1>
        {error && <div className="banner banner--error">{error}</div>}
        <form className="stack card" onSubmit={handleCreateOrganizer}>
          <div className="field">
            <label htmlFor="organizerName">參加者會看到的名字</label>
            <input
              id="organizerName"
              type="text"
              value={newOrganizerName}
              onChange={(event) => setNewOrganizerName(event.target.value)}
              required
            />
          </div>
          <div className="actions">
            <button type="submit" className="btn-primary" disabled={creatingOrganizer}>
              {creatingOrganizer ? "儲存中" : "下一步"}
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="page page--wide create-page">
      <h1>發起一場聚會</h1>

      {error && (
        <div className="banner banner--error" role="alert" tabIndex={-1} ref={errorRef}>
          {error}
        </div>
      )}

      <form className="create-form" onSubmit={handleSubmit}>
        <div className="create-form__main stack">
        {organizers.length > 1 && (
          <div className="field">
            <label htmlFor="organizer">主辦身分</label>
            <select id="organizer" value={organizerId} onChange={(event) => setOrganizerId(event.target.value)}>
              {organizers.map((o) => (
                <option key={o.organizer_id} value={o.organizer_id}>
                  {o.organizers.display_name}
                </option>
              ))}
            </select>
          </div>
        )}

        <section id="create-basics" className="card stack form-section">
          <h2>聚會</h2>
          <div className="field">
            <label htmlFor="title">活動名稱</label>
            <input id="title" type="text" value={title} onChange={(event) => setTitle(event.target.value)} required />
          </div>
          <div className="field">
            <label htmlFor="summary">一句話簡介</label>
            <input id="summary" type="text" value={summary} onChange={(event) => setSummary(event.target.value)} />
          </div>
          <GatheringTypeField
            gatheringType={gatheringType}
            coverImageUrl={coverImageUrl}
            coverFile={coverFile}
            onTypeChange={setGatheringType}
            onCoverChange={setCoverImageUrl}
            onCoverFileChange={setCoverFile}
          />
          <div className="field">
            <label htmlFor="description">活動說明</label>
            <textarea
              id="description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
          <LocationSearchField
            locationName={locationName}
            locationAddress={locationAddress}
            onLocationNameChange={setLocationName}
            onLocationAddressChange={setLocationAddress}
          />
        </section>

        <section id="create-time" className="card stack form-section">
          <h2>時間</h2>
          <DateTimeField id="startsAt" label="開始時間" value={startsAt} onChange={handleStartsAtChange} minDate={getTaipeiDateTimeParts().date} />
          <DateTimeField id="endsAt" label="結束時間" value={endsAt} onChange={setEndsAt} minDate={getTaipeiDateTimeParts().date} />
        </section>

        <section id="create-access" className="card stack form-section">
          <h2>誰可以來</h2>
          <div className="field">
            <label htmlFor="visibility">公開範圍</label>
            <select
              id="visibility"
              value={visibility}
              onChange={(event) => setVisibility(event.target.value as typeof visibility)}
            >
              <option value="public">公開（任何人可搜尋到）</option>
              <option value="unlisted">不公開列表（有連結才能看到）</option>
              <option value="private">私密（僅受邀者可看到）</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="confirmationMode">確認方式</label>
            <select
              id="confirmationMode"
              value={confirmationMode}
              onChange={(event) => setConfirmationMode(event.target.value as typeof confirmationMode)}
            >
              <option value="instant">立即確認（額滿前自動確認）</option>
              <option value="organizer_confirmed">由你親自確認每一位</option>
            </select>
          </div>
          <div className="check-field">
            <input
              id="inviteOnly"
              type="checkbox"
              checked={inviteOnly}
              onChange={(event) => setInviteOnly(event.target.checked)}
            />
            <label htmlFor="inviteOnly">僅受邀者可報名</label>
          </div>
          <div className="check-field">
            <input
              id="showHeadcount"
              type="checkbox"
              checked={showHeadcount}
              onChange={(event) => setShowHeadcount(event.target.checked)}
            />
            <label htmlFor="showHeadcount">顯示人數</label>
          </div>
          <div className="check-field">
            <input
              id="hasCapacity"
              type="checkbox"
              checked={hasCapacity}
              onChange={(event) => setHasCapacity(event.target.checked)}
            />
            <label htmlFor="hasCapacity">設定人數上限</label>
          </div>
          {hasCapacity && (
            <div className="field">
              <label htmlFor="capacity">人數上限</label>
              <input
                id="capacity"
                type="number"
                min={1}
                value={capacity}
                onChange={(event) => setCapacity(Number(event.target.value))}
              />
            </div>
          )}
          <div className="check-field">
            <input
              id="hasMinAge"
              type="checkbox"
              checked={hasMinAge}
              onChange={(event) => setHasMinAge(event.target.checked)}
            />
            <label htmlFor="hasMinAge">設定最低年齡限制</label>
          </div>
          {hasMinAge && (
            <div className="field">
              <label htmlFor="minAge">最低年齡</label>
              <input
                id="minAge"
                type="number"
                min={0}
                max={120}
                value={minAge}
                onChange={(event) => setMinAge(Number(event.target.value))}
              />
            </div>
          )}
        </section>

        <section id="create-fee" className="card stack form-section">
          <h2>費用</h2>
          <div className="field">
            <label htmlFor="feeMode">費用方式</label>
            <select
              id="feeMode"
              value={feeMode}
              onChange={(event) => {
                const nextMode = event.target.value as typeof feeMode;
                setFeeMode(nextMode);
                if (nextMode !== "fixed") setFeeAmountInput("0");
              }}
            >
              <option value="free">免費</option>
              <option value="fixed">固定費用</option>
              <option value="on_site_split">現場結算後分攤</option>
            </select>
          </div>
          {feeMode === "fixed" && (
          <div className="field">
            <label htmlFor="feeAmount">每人費用（TWD）</label>
            <input
              id="feeAmount"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              value={feeAmountInput}
              onChange={(event) => setFeeAmountInput(event.target.value.replace(/[^0-9]/g, ""))}
            />
          </div>
          )}
          <div className="field">
            <label htmlFor="paymentInstructions">收款說明（平台不代收）</label>
            <textarea
              id="paymentInstructions"
              value={paymentInstructions}
              onChange={(event) => setPaymentInstructions(event.target.value)}
            />
          </div>
        </section>

        <div className="actions create-submit">
          <button type="submit" className="btn-primary" disabled={busy}>
            {busy ? "建立中" : "建立聚會"}
          </button>
        </div>
        </div>
      </form>
    </div>
  );
}

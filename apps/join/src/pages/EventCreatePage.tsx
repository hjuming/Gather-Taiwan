import { useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import LoadError from "../components/LoadError";
import { createEvent, findOwnEvent, getHostIdentities, HostChoiceNeeded, OutcomeUnknown } from "../lib/api";
import { Notice, useAction, useLoad } from "../lib/async";
import { addDays, defaultEventDate, taipeiToIso } from "../lib/format";
import { createEventSlug } from "../lib/slug";
import { useRequireSession } from "../lib/useRequireSession";

const TIMES = Array.from({ length: 96 }, (_, index) => {
  const hour = String(Math.floor(index / 4)).padStart(2, "0");
  const minute = String((index % 4) * 15).padStart(2, "0");
  return `${hour}:${minute}`;
});

const UNSURE = "不確定有沒有建立成功，請再按一次確認。";

function wholeNumber(value: string): number | null {
  return /^\d+$/.test(value) ? Number(value) : null;
}

export default function EventCreatePage() {
  const session = useRequireSession();
  const navigate = useNavigate();
  const { pending, error, run } = useAction();

  const [title, setTitle] = useState("");
  const [date, setDate] = useState(defaultEventDate);
  const [start, setStart] = useState("18:30");
  const [end, setEnd] = useState("21:30");
  const [locationName, setLocationName] = useState("");
  const [locationAddress, setLocationAddress] = useState("");
  const [capacity, setCapacity] = useState("");
  const [fee, setFee] = useState("");
  const [paymentInstructions, setPaymentInstructions] = useState("");
  const [description, setDescription] = useState("");
  const [listed, setListed] = useState(false);
  const [chosenHost, setChosenHost] = useState("");

  // Someone who can host for several organizers has to say which one.
  const [hosts, reloadHosts] = useLoad(session ? `hosts:${session.user.id}` : null, getHostIdentities);
  const identities = hosts.status === "ready" ? hosts.data : [];
  const hostId = identities.length === 1 ? identities[0].id : chosenHost || null;

  // The last try that did not end in a gathering. Its slug is kept so the
  // same form sent again cannot create a second gathering.
  const attempt = useRef<{ sent: string; slug: string } | null>(null);
  // An earlier try turned out to have made a gathering, and the form has
  // been changed since: shown as it is, never swapped in for the new form.
  const [made, setMade] = useState<{ slug: string; listed: boolean } | null>(null);

  if (!session) return null;

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    const feeAmount = wholeNumber(fee) ?? 0;
    // An end time at or before the start means the gathering runs past midnight.
    const endDate = end > start ? date : addDays(date, 1);
    const input = {
      title: title.trim(),
      description: description.trim(),
      startsAt: taipeiToIso(date, start),
      endsAt: taipeiToIso(endDate, end),
      locationName: locationName.trim(),
      locationAddress: locationAddress.trim(),
      capacity: wholeNumber(capacity),
      feeAmount,
      paymentInstructions: feeAmount > 0 ? paymentInstructions.trim() : "",
      listed,
    };
    const sent = JSON.stringify([input, hostId]);

    void run("建立失敗，請再試一次。", async () => {
      setMade(null);
      const earlier = attempt.current;
      // An earlier try may have gone through without us hearing back.
      const existing = earlier ? await findOwnEvent(earlier.slug).catch(() => { throw new Notice(UNSURE); }) : null;
      if (earlier && existing) {
        // Exactly what is on the form: that is the gathering asked for.
        if (earlier.sent === sent) navigate(`/e/${earlier.slug}`);
        // Otherwise it holds the earlier contents. Nothing is rewritten and
        // no second gathering is made; the form stays for the host to keep.
        else setMade({ slug: earlier.slug, listed: existing.listed });
        return;
      }
      const slug = earlier?.sent === sent ? earlier.slug : createEventSlug(title, date, 95);
      attempt.current = { sent, slug };
      try {
        await createEvent(input, slug, hostId);
      } catch (error) {
        // An identity may exist now that did not when the page loaded.
        void reloadHosts();
        if (error instanceof HostChoiceNeeded) throw new Notice("請選擇主辦身分。");
        if (error instanceof OutcomeUnknown) throw new Notice(UNSURE);
        throw error;
      }
      navigate(`/e/${slug}`);
    });
  }

  return (
    <form className="stack" onSubmit={handleSubmit}>
      <h1>發起一場聚會</h1>

      {identities.length > 1 && (
        <label className="field">
          主辦身分
          <select value={chosenHost} onChange={(e) => setChosenHost(e.target.value)} required>
            <option value="" disabled>請選擇</option>
            {identities.map((identity) => <option key={identity.id} value={identity.id}>{identity.name}</option>)}
          </select>
        </label>
      )}

      <label className="field">
        名稱
        <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={80} />
      </label>

      <div className="row">
        <label className="field field--grow">
          日期
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
        </label>
        <label className="field">
          開始
          <select value={start} onChange={(e) => setStart(e.target.value)}>
            {TIMES.map((time) => <option key={time}>{time}</option>)}
          </select>
        </label>
        <label className="field">
          結束
          <select value={end} onChange={(e) => setEnd(e.target.value)}>
            {TIMES.map((time) => <option key={time}>{time}</option>)}
          </select>
        </label>
      </div>

      <label className="field">
        地點
        <input type="text" value={locationName} onChange={(e) => setLocationName(e.target.value)} required />
      </label>
      <label className="field">
        地址（選填）
        <input type="text" value={locationAddress} onChange={(e) => setLocationAddress(e.target.value)} />
      </label>

      <div className="row">
        <label className="field field--grow">
          人數上限（選填）
          <input
            type="text"
            inputMode="numeric"
            value={capacity}
            onChange={(e) => setCapacity(e.target.value.replace(/\D/g, "").replace(/^0+/, ""))}
          />
        </label>
        <label className="field field--grow">
          每人費用 NT$（選填）
          <input
            type="text"
            inputMode="numeric"
            value={fee}
            onChange={(e) => setFee(e.target.value.replace(/\D/g, "").replace(/^0+/, ""))}
          />
        </label>
      </div>

      {fee !== "" && (
        <label className="field">
          付款方式
          <textarea value={paymentInstructions} onChange={(e) => setPaymentInstructions(e.target.value)} rows={2} />
        </label>
      )}

      <label className="field">
        說明（選填）
        <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
      </label>

      <label className="check">
        <input type="checkbox" checked={listed} onChange={(e) => setListed(e.target.checked)} />
        公開在聚場地圖
      </label>

      {error && <p className="error" role="alert">{error}</p>}
      {made && (
        <p className="error" role="alert">
          這場聚會先前已經建立（{made.listed ? "公開在聚場地圖" : "未公開"}），這次的修改沒有套用。
          <Link className="link" to={`/e/${made.slug}`}>前往聚會</Link>
        </p>
      )}
      {hosts.status === "error" && <LoadError retry={reloadHosts} />}
      <button type="submit" className="btn" disabled={pending || hosts.status !== "ready"}>建立聚會</button>
    </form>
  );
}

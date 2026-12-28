import { useState, type FormEvent } from "react";
import { hostAddGuest, hostConfirm, hostDecline, hostRemove } from "../lib/api";
import type { RegistrationRow, RegistrationStatus } from "../lib/types";

const ROSTER_STATUS: Partial<Record<RegistrationStatus, string>> = {
  pending_organizer_confirmation: "待確認",
  waitlisted: "候補",
  offered: "等對方回覆",
};

/** The host's list of everyone holding or waiting for a seat. */
export default function Roster({
  eventId,
  rows,
  current,
  pending: acting,
  act,
}: {
  eventId: string;
  rows: RegistrationRow[];
  /** False while the list on screen may be out of date. */
  current: boolean;
  pending: boolean;
  act: (
    failureMessage: string,
    action: () => Promise<unknown>,
    /** `settles`: this caller reports an unanswered action itself. */
    options?: { settles?: boolean },
  ) => Promise<"done" | "refused" | "unknown">;
}) {
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  // The last add got no answer. Whether it went through cannot be worked
  // out from the list: another page may have added someone with the same
  // name. So the input stays and the host checks the list.
  const [unsure, setUnsure] = useState(false);
  // Nothing may be sent from a list that might be out of date.
  const pending = acting || !current;

  function handleAdd(event: FormEvent) {
    event.preventDefault();
    const typed = { name, contact };
    setUnsure(false);
    void act("加入失敗，請再試一次。", () => hostAddGuest(eventId, name.trim(), contact.trim()), { settles: true }).then((outcome) => {
      if (outcome === "done") {
        // Clear only what was sent: the next guest may already be typed in.
        setName((now) => (now === typed.name ? "" : now));
        setContact((now) => (now === typed.contact ? "" : now));
      } else if (outcome === "unknown") {
        setUnsure(true);
      }
    });
  }

  return (
    <section>
      <h2>名單</h2>
      <form className="row" onSubmit={handleAdd}>
        <input
          className="field--grow"
          type="text"
          aria-label="姓名"
          placeholder="姓名"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
        />
        <input
          className="field--grow"
          type="text"
          aria-label="聯絡方式（選填）"
          placeholder="聯絡方式"
          value={contact}
          onChange={(e) => setContact(e.target.value)}
        />
        <button type="submit" className="btn btn--quiet" disabled={pending}>加入</button>
      </form>
      {unsure && current && <p className="error" role="alert">不確定有沒有加入，請先核對名單。</p>}
      <ul className="list">
        {rows.map((row) => {
          const rowName = row.manual_display_name ?? row.display_name_snapshot ?? "未具名";
          const detail = [ROSTER_STATUS[row.status], row.manual_contact].filter(Boolean).join("　");
          return (
            <li key={row.id} className="item">
              <span>
                <strong>{rowName}</strong>
                {detail && <span className="muted">{detail}</span>}
              </span>
              <span className="row">
                {row.status === "pending_organizer_confirmation" && row.user_id !== null && (
                  <>
                    <button type="button" className="link" disabled={pending} onClick={() => void act("確認失敗，請再試一次。", () => hostConfirm(row.id))}>
                      確認
                    </button>
                    <button type="button" className="link" disabled={pending} onClick={() => void act("操作失敗，請再試一次。", () => hostDecline(row.id))}>
                      婉拒
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="link"
                  disabled={pending}
                  aria-label={`移除${rowName}`}
                  onClick={() => {
                    if (window.confirm(`把${rowName}從名單移除？`)) void act("移除失敗，請再試一次。", () => hostRemove(row));
                  }}
                >
                  移除
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

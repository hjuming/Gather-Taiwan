import { useEffect, useState, type FormEvent } from "react";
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
    options?: { settles?: boolean },
  ) => Promise<"done" | "refused" | "unknown">;
}) {
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");
  // An add the server never answered: what was sent, and which rows existed.
  const [unsettled, setUnsettled] = useState<{ name: string; contact: string; before: string[] } | null>(null);
  const [notSent, setNotSent] = useState(false);
  // Nothing may be sent from a list that might be out of date.
  const pending = acting || !current;

  useEffect(() => {
    // Settle an unanswered add from the list itself, once it is current: a
    // row that was not there before and carries what was sent is that add.
    // Matching on new rows only is what lets two people share a name.
    if (!unsettled || !current) return;
    const landed = rows.some(
      (row) =>
        !unsettled.before.includes(row.id) &&
        row.user_id === null &&
        row.manual_display_name === unsettled.name &&
        (row.manual_contact ?? "") === unsettled.contact,
    );
    if (landed) {
      setName((typed) => (typed.trim() === unsettled.name ? "" : typed));
      setContact((typed) => (typed.trim() === unsettled.contact ? "" : typed));
    } else {
      setNotSent(true);
    }
    setUnsettled(null);
  }, [unsettled, current, rows]);

  function handleAdd(event: FormEvent) {
    event.preventDefault();
    const sent = { name: name.trim(), contact: contact.trim(), before: rows.map((row) => row.id) };
    setNotSent(false);
    void act("加入失敗，請再試一次。", () => hostAddGuest(eventId, sent.name, sent.contact), { settles: true }).then((outcome) => {
      // Keep what was typed unless the guest is known to be on the list.
      if (outcome === "done") {
        setName("");
        setContact("");
      } else if (outcome === "unknown") {
        setUnsettled(sent);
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
        <button type="submit" className="btn btn--quiet" disabled={pending || unsettled !== null}>加入</button>
      </form>
      {notSent && <p className="error" role="alert">沒有送出，請再試一次。</p>}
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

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
  pending,
  act,
}: {
  eventId: string;
  rows: RegistrationRow[];
  pending: boolean;
  act: (failureMessage: string, action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [contact, setContact] = useState("");

  function handleAdd(event: FormEvent) {
    event.preventDefault();
    void act("加入失敗，請再試一次。", () => hostAddGuest(eventId, name.trim(), contact.trim())).then((added) => {
      // Keep what was typed unless the guest is known to be on the list.
      if (!added) return;
      setName("");
      setContact("");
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

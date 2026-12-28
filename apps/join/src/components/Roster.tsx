import { useState, type FormEvent } from "react";
import { hostAddGuest, hostConfirm, hostDecline, hostReleaseHold, hostRemove } from "../lib/api";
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
  // An add that got no answer. Whether it went through cannot be worked
  // out from the list: another page may have added someone with the same
  // name. So the host looks and says which it is, and until then nothing
  // can be added: sending the same thing again unasked would make a second
  // guest whenever the first did go through.
  const [unsettled, setUnsettled] = useState<{ name: string; contact: string } | null>(null);
  // Nothing may be sent from a list that might be out of date.
  const pending = acting || !current;

  /** Clears the draft only if it is still what was sent: the next guest may already be typed in. */
  function clearDraft(sent: { name: string; contact: string }) {
    setName((now) => (now === sent.name ? "" : now));
    setContact((now) => (now === sent.contact ? "" : now));
  }

  function send(sent: { name: string; contact: string }) {
    void act("加入失敗，請再試一次。", () => hostAddGuest(eventId, sent.name.trim(), sent.contact.trim()), { settles: true }).then((outcome) => {
      if (outcome === "unknown") {
        setUnsettled(sent);
      } else {
        setUnsettled(null);
        if (outcome === "done") clearDraft(sent);
      }
    });
  }

  function handleAdd(event: FormEvent) {
    event.preventDefault();
    if (pending || unsettled) return;
    send({ name, contact });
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
      {unsettled && current && (
        <p className="error" role="alert">
          不確定「{unsettled.name.trim()}」有沒有加入，請核對名單。
          <button
            type="button"
            className="link"
            disabled={pending}
            onClick={() => {
              clearDraft(unsettled);
              setUnsettled(null);
            }}
          >
            已在名單上
          </button>
          <button type="button" className="link" disabled={pending} onClick={() => send(unsettled)}>
            不在名單上，再加一次
          </button>
        </p>
      )}
      <ul className="list">
        {rows.map((row) => {
          const rowName = row.manual_display_name ?? row.display_name_snapshot ?? "未具名";
          const detail = [ROSTER_STATUS[row.status], row.manual_contact].filter(Boolean).join("　");
          // A host-added entry whose turn came: its seat is held until the
          // host confirms it or releases it to the next in line.
          const held = row.user_id === null && row.status === "pending_organizer_confirmation";
          return (
            <li key={row.id} className="item">
              <span>
                <strong>{rowName}</strong>
                {detail && <span className="muted">{detail}</span>}
              </span>
              <span className="row">
                {row.status === "pending_organizer_confirmation" && (
                  <button type="button" className="link" disabled={pending} onClick={() => void act("確認失敗，請再試一次。", () => hostConfirm(row))}>
                    確認
                  </button>
                )}
                {row.status === "pending_organizer_confirmation" && row.user_id !== null && (
                  <button type="button" className="link" disabled={pending} onClick={() => void act("操作失敗，請再試一次。", () => hostDecline(row.id))}>
                    婉拒
                  </button>
                )}
                <button
                  type="button"
                  className="link"
                  disabled={pending}
                  aria-label={`${held ? "釋出" : "移除"}${rowName}`}
                  onClick={() => {
                    if (held) {
                      if (window.confirm(`釋出${rowName}的名額，讓下一位遞補？`)) {
                        void act("沒有釋出，請看更新後的名單。", () => hostReleaseHold(row.id));
                      }
                    } else if (window.confirm(`把${rowName}從名單移除？`)) {
                      void act("移除失敗，請再試一次。", () => hostRemove(row));
                    }
                  }}
                >
                  {held ? "釋出" : "移除"}
                </button>
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

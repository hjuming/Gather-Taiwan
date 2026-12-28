import { Link } from "react-router-dom";
import { getMyGatherings, type MyGatherings } from "../lib/api";
import LoadError from "../components/LoadError";
import { useLoad } from "../lib/async";
import { formatCount, formatWhen } from "../lib/format";
import { useSession } from "../lib/session";
import { supabase } from "../lib/supabase";
import type { EventRow, RegistrationStatus } from "../lib/types";

const MY_STATUS: Partial<Record<RegistrationStatus, string>> = {
  confirmed: "已報名",
  waitlisted: "候補中",
  offered: "有位子了",
  pending_organizer_confirmation: "等主辦確認",
};

function isOver(event: EventRow, now: number): boolean {
  return event.status === "cancelled" || new Date(event.ends_at).getTime() < now;
}

export default function HomePage() {
  const { session, loading } = useSession();
  const [gatherings, reload] = useLoad(session ? session.user.id : null, getMyGatherings);

  if (loading) return null;

  if (!session) {
    return (
      <>
        <h1 className="hero">相招，聚一場。</h1>
        <Link to="/events/new" className="btn">發起一場聚會</Link>
      </>
    );
  }

  return (
    <>
      <div className="row row--between">
        <h1>我的聚會</h1>
        <Link to="/events/new" className="btn">發起一場聚會</Link>
      </div>
      {gatherings.status === "error" && <LoadError retry={reload} />}
      {gatherings.status === "ready" && <Gatherings {...gatherings.data} />}
      <button type="button" className="link" onClick={() => supabase.auth.signOut()}>登出</button>
    </>
  );
}

function Gatherings({ hosted, attending, counts }: MyGatherings) {
  const now = Date.now();
  const upcomingHosted = hosted.filter((event) => !isOver(event, now));
  const upcomingAttending = attending.filter((row) => !isOver(row.events, now));
  const over = hosted.filter((event) => isOver(event, now)).reverse();

  const count = (event: EventRow) => {
    const headcount = counts.get(event.id);
    return headcount ? `${formatCount(headcount.going, event.capacity)} 人` : null;
  };

  return (
    <>
      {upcomingHosted.length > 0 && (
        <section>
          <h2>我發起的</h2>
          <ul className="list">
            {upcomingHosted.map((event) => <EventItem key={event.id} event={event} aside={count(event)} />)}
          </ul>
        </section>
      )}
      {upcomingAttending.length > 0 && (
        <section>
          <h2>我參加的</h2>
          <ul className="list">
            {upcomingAttending.map((row) => (
              <EventItem key={row.id} event={row.events} aside={MY_STATUS[row.status] ?? null} />
            ))}
          </ul>
        </section>
      )}
      {over.length > 0 && (
        <details>
          <summary>已結束 {over.length}</summary>
          <ul className="list">
            {over.map((event) => (
              <EventItem key={event.id} event={event} aside={event.status === "cancelled" ? "已取消" : count(event)} />
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

function EventItem({ event, aside }: { event: EventRow; aside: string | null }) {
  return (
    <li>
      <Link to={`/e/${event.slug}`} className="item">
        <span>
          <strong>{event.title}</strong>
          <span className="muted">{formatWhen(event.starts_at, event.ends_at)}</span>
        </span>
        {aside && <strong>{aside}</strong>}
      </Link>
    </li>
  );
}

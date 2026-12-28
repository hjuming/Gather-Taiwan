import { Link } from "react-router-dom";
import { useSession } from "../lib/useSession";

export default function HomePage() {
  const { session } = useSession();

  return (
    <div className="page">
      <h1>發起一場聚會，看誰會來</h1>
      <div className="actions">
        <Link to="/events/new" className="btn-primary">發起一場聚會</Link>
        {session ? (
          <>
            <Link to="/me/hosting" className="btn-secondary">我發起的聚會</Link>
            <Link to="/me/registrations" className="btn-secondary">我的報名</Link>
          </>
        ) : (
          <Link to="/auth" className="btn-secondary">登入</Link>
        )}
      </div>
    </div>
  );
}

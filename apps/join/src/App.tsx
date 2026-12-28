import { BrowserRouter, Link, Navigate, Route, Routes } from "react-router-dom";
import { useSession } from "./lib/session";
import HomePage from "./pages/HomePage";
import AuthPage from "./pages/AuthPage";
import EventCreatePage from "./pages/EventCreatePage";
import EventPage from "./pages/EventPage";
import LineAuthCompletePage from "./pages/LineAuthCompletePage";

export default function App() {
  const { session, loading } = useSession();

  return (
    <BrowserRouter basename={import.meta.env.BASE_URL}>
      <header className="nav">
        <a href="/" className="brand">聚場台灣</a>
        {!loading && (session ? <Link to="/">我的聚會</Link> : <Link to="/auth">登入</Link>)}
      </header>
      <main className="page">
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/auth" element={<AuthPage />} />
          <Route path="/auth/line/complete" element={<LineAuthCompletePage />} />
          <Route path="/events/new" element={<EventCreatePage />} />
          <Route path="/e/:slug" element={<EventPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
      <footer className="footer">
        <a href="/gatherings/">聚場地圖</a>
        <a href="/contact/">聯絡我們</a>
      </footer>
    </BrowserRouter>
  );
}

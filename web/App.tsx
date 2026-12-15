import { useEffect, useState } from "react";
import { AgentPage } from "./pages/AgentPage.tsx";
import { RadarPage } from "./pages/RadarPage.tsx";
import { ReportsPage } from "./pages/ReportsPage.tsx";
import { ResearchPage } from "./pages/ResearchPage.tsx";
import { TokenPage } from "./pages/TokenPage.tsx";
import { Link, parseRoute, researchHref, tokenHref, useLocationPath } from "./router.tsx";
import { shortAddr } from "./format.ts";

type Theme = "dark" | "light";
const readTheme = (): Theme => {
  try {
    return window.localStorage?.getItem("lt-theme") === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
};

export function App() {
  const route = parseRoute(useLocationPath());
  const mint = route.page === "token" || route.page === "research" ? route.mint : null;
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage?.setItem("lt-theme", theme);
    } catch {
      /* storage unavailable */
    }
  }, [theme]);
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">
          <span className="brand-mark">LT</span>
          <span>LongTail</span>
          <span className="brand-sub">Research terminal</span>
        </Link>
        <nav className="nav">
          <Link to="/" className={route.page === "radar" ? "on" : ""}>
            Radar
          </Link>
          {mint && (
            <>
              <span className="nav-sep mono">{shortAddr(mint)}</span>
              <Link to={tokenHref(mint)} className={route.page === "token" ? "on" : ""}>
                Analysis
              </Link>
              <Link to={researchHref(mint)} className={route.page === "research" ? "on" : ""}>
                Research
              </Link>
            </>
          )}
          <Link to="/agent" className={route.page === "agent" ? "on" : ""}>
            Research Agent
          </Link>
          <Link to="/reports" className={route.page === "reports" ? "on" : ""}>
            Reports
          </Link>
        </nav>
        <div className="topbar-right">
          <button className="btn btn-small btn-ghost" onClick={() => setTheme(theme === "dark" ? "light" : "dark")} aria-label="Toggle colour theme">
            {theme === "dark" ? "Light" : "Dark"}
          </button>
        </div>
      </header>
      <main>
        {route.page === "radar" && <RadarPage />}
        {route.page === "token" && <TokenPage key={route.mint} mint={route.mint} />}
        {route.page === "research" && <ResearchPage key={route.mint} mint={route.mint} />}
        {route.page === "reports" && <ReportsPage />}
        {route.page === "agent" && <AgentPage />}
        {route.page === "notfound" && (
          <div className="page">
            <h1>Not found</h1>
            <p className="muted">
              No page at <code>{route.path}</code>. <Link to="/">Back to radar</Link>
            </p>
          </div>
        )}
      </main>
      <footer className="footer">Research tool for Solana long-tail tokens. Quote-stage and reported data only; not investment advice. No wallet, no signing, no trading.</footer>
    </div>
  );
}

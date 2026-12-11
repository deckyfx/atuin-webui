import React, { useEffect } from "react";
import ReactDOM from "react-dom/client";
import { Sidebar } from "./components/Sidebar";
import { TopRibbon } from "./components/TopRibbon";
import { ToastStack } from "./components/ToastStack";
import { SetupGate } from "./components/SetupGate";
import { DashboardPage } from "./pages/DashboardPage";
import { AnalysisPage } from "./pages/AnalysisPage";
import { InsightsPage } from "./pages/InsightsPage";
import { HistoryPage } from "./pages/HistoryPage";
import { PrunePage } from "./pages/PrunePage";
import { SecretsPage } from "./pages/SecretsPage";
import { AuditPage } from "./pages/AuditPage";
import { DoctorPage } from "./pages/DoctorPage";
import { UsersPage } from "./pages/UsersPage";
import { SessionsPage } from "./pages/SessionsPage";
import { ActivityPage } from "./pages/ActivityPage";
import { ProfilePage } from "./pages/ProfilePage";
import { useRouteStore } from "./stores/route-store";
import type { Section } from "./stores/route-store";
import { useThemeStore } from "./stores/theme-store";

function App() {
  const section = useRouteStore((s) => s.route.section);
  const initRoute = useRouteStore((s) => s.init);
  const initTheme = useThemeStore((s) => s.init);

  // Both subscribe to browser-level events (hashchange, cross-tab storage)
  // and return their own teardown.
  useEffect(() => initRoute(), [initRoute]);
  useEffect(() => initTheme(), [initTheme]);

  // A total map over Section: adding a section to the route store without a
  // page here is a compile error rather than a blank screen at runtime.
  const pages: Record<Section, React.ReactNode> = {
    overview: <DashboardPage />,
    analysis: <AnalysisPage />,
    insights: <InsightsPage />,
    history: <HistoryPage />,
    prune: <PrunePage />,
    secrets: <SecretsPage />,
    audit: <AuditPage />,
    doctor: <DoctorPage />,
    users: <UsersPage />,
    sessions: <SessionsPage />,
    activity: <ActivityPage />,
    profile: <ProfilePage />,
  };
  const content = pages[section];

  return (
    <SetupGate>
      <div className="flex min-h-screen bg-surface text-ink">
        <Sidebar />
        <div className="flex-1 flex flex-col min-w-0">
          <TopRibbon />
          {/* The focus target after a section change (route-store), and the
              one element named for the view transition, so only the page
              content animates. tabIndex -1: focusable by script, not a tab
              stop; its outline is suppressed because a ring around the whole
              page communicates nothing a heading would not. */}
          <main id="main" tabIndex={-1} className="page-content flex-1 min-w-0 focus:outline-none">
            {content}
          </main>
        </div>
      </div>
      <ToastStack />
    </SetupGate>
  );
}

const root = document.getElementById("root");
if (root) {
  ReactDOM.createRoot(root).render(<App />);
}

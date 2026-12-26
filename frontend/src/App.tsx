import { useEffect } from "react";
import { Link, Route, Routes, useLocation } from "react-router";

import { applyPageMeta, pageMetaFor } from "./lib/pageMeta";

import { LandingPage } from "./pages/landing/LandingPage";
import { DiscoverPage } from "./pages/discover/DiscoverPage";
import { ProviderProfilePage } from "./pages/provider/ProviderProfilePage";
import { ProfileEditorPage } from "./pages/panel/ProfileEditorPage";
import { AvailabilityPage } from "./pages/panel/AvailabilityPage";
import { BookingsPage } from "./pages/panel/BookingsPage";
import { CashOutPage } from "./pages/panel/CashOutPage";
import { StaffPage } from "./pages/panel/StaffPage";
import { BookingPage } from "./pages/booking/BookingPage";
import { ProofPage } from "./pages/proof/ProofPage";
import { MyBookingsPage } from "./pages/my-bookings/MyBookingsPage";
import { EventsPage } from "./pages/me-events/EventsPage";
import { SessionsPage } from "./pages/me-sessions/SessionsPage";
import { ResolutionsPage } from "./pages/admin/ResolutionsPage";
import { ApplicationsPage } from "./pages/admin/ApplicationsPage";
import { ApplyPage } from "./pages/apply/ApplyPage";
import { ReviewReportsPage } from "./pages/admin/ReviewReportsPage";
import { OperationsPage } from "./pages/admin/OperationsPage";
import { useBookingStreamSession } from "./api/hooks";
import { RequireAdmin, RequireSession } from "./session/SessionProvider";

/** Keeps the document title and the robots tag in step with the route
 * (issue #361), so client-side navigation matches what the server sent. */
function PageMetaSync() {
  const { pathname } = useLocation();
  useEffect(() => {
    const meta = pageMetaFor(pathname);
    // A shop page sets its own title once the shop has loaded.
    if (/^\/providers\/(?!apply\/?$)[^/]+\/?$/.test(pathname)) {
      applyPageMeta(document, { ...meta, title: document.title });
      return;
    }
    applyPageMeta(document, meta);
  }, [pathname]);
  return null;
}

/** The minimal top bar every screen shares (Task list): brand, and the
 * escrow-provenance note DESIGN.md/EXPERIENCE.md require to be visible
 * even before any booking exists. */
function TopBar() {
  return (
    <div className="top-bar">
      <Link to="/" className="top-bar__brand">
        Pactly
      </Link>
      <span className="top-bar__escrow-note">Deposits held in escrow by Trustless Work</span>
      <nav className="top-bar__nav">
        <Link to="/discover">Discover</Link>
        <Link to="/me/bookings">My bookings</Link>
        <Link to="/me/events">My events</Link>
        <Link to="/me/sessions">Devices</Link>
        <Link to="/panel/bookings">Provider panel</Link>
        <Link to="/providers/apply" className="button-ghost">
          List your shop
        </Link>
      </nav>
    </div>
  );
}

export function App() {
  useBookingStreamSession();
  return (
    <>
      <PageMetaSync />
      <TopBar />
      <Routes>
        <Route path="/" element={<LandingPage />} />
        <Route path="/discover" element={<DiscoverPage />} />
        <Route path="/providers/apply" element={<ApplyPage />} />
        <Route path="/providers/:id" element={<ProviderProfilePage />} />
        <Route path="/book/:providerId" element={<BookingPage />} />
        <Route path="/bookings/:bookingId/resume" element={<RequireSession><BookingPage /></RequireSession>} />
        <Route path="/proof/:id" element={<ProofPage />} />
        <Route path="/me/bookings" element={<RequireSession><MyBookingsPage /></RequireSession>} />
        <Route path="/me/events" element={<RequireSession><EventsPage /></RequireSession>} />
        <Route path="/me/sessions" element={<RequireSession><SessionsPage /></RequireSession>} />
        <Route path="/panel/profile" element={<RequireSession><ProfileEditorPage /></RequireSession>} />
        <Route path="/panel/availability" element={<RequireSession><AvailabilityPage /></RequireSession>} />
        <Route path="/panel/bookings" element={<RequireSession><BookingsPage /></RequireSession>} />
        <Route path="/panel/cash-out" element={<RequireSession><CashOutPage /></RequireSession>} />
        <Route path="/panel/staff" element={<RequireSession><StaffPage /></RequireSession>} />
        <Route path="/admin/resolutions" element={<RequireAdmin><ResolutionsPage /></RequireAdmin>} />
        <Route path="/admin/applications" element={<RequireAdmin><ApplicationsPage /></RequireAdmin>} />
        <Route path="/admin/review-reports" element={<RequireAdmin><ReviewReportsPage /></RequireAdmin>} />
        <Route path="/admin/operations" element={<RequireAdmin><OperationsPage /></RequireAdmin>} />
      </Routes>
    </>
  );
}

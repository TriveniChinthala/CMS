import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShieldAlert, LogOut, Loader2, Menu } from "lucide-react";
import AppSidebar from "@/components/app-sidebar";
import GlobalSearch from "@/components/global-search";
import { DocumentFiltersProvider } from "@/components/documents/document-filters";
import { useAuth } from "@/context/AuthContext";
import { exitImpersonation } from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { pageAllowed } from "@/lib/tenantMenu";

function ImpersonationBanner() {
  const { user, tenant, refresh } = useAuth();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [exiting, setExiting] = useState(false);

  const onExit = async () => {
    setExiting(true);
    try {
      await exitImpersonation();
      await refresh();
      navigate("/platform-admin");
    } catch {
      toast({ title: "Failed to exit impersonation", variant: "destructive" });
      setExiting(false);
    }
  };

  return (
    <div
      className="flex items-center justify-between gap-3 bg-amber-500 px-4 py-1.5 text-amber-950"
      data-testid="banner-impersonation"
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        <ShieldAlert className="h-4 w-4 shrink-0" />
        <span>
          Super admin - viewing as{" "}
          <strong>{user?.effective_display_name || user?.name || user?.email}</strong>
          {tenant ? <> in <strong>{tenant.name}</strong></> : null}
        </span>
      </div>
      <Button
        size="sm"
        variant="outline"
        className="h-7 gap-1.5 border-amber-700/40 bg-amber-50 text-amber-950 hover:bg-amber-100"
        onClick={onExit}
        disabled={exiting}
        data-testid="button-exit-impersonation"
      >
        {exiting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogOut className="h-3.5 w-3.5" />}
        Exit
      </Button>
    </div>
  );
}

// CMS-264: a page whose menu item is not switched on for this tenant.
function PageNotEnabled() {
  return (
    <div className="flex h-full items-center justify-center p-8" data-testid="page-not-enabled">
      <div className="max-w-sm text-center space-y-2">
        <h1 className="text-lg font-semibold">This page isn't available</h1>
        <p className="text-sm text-muted-foreground">
          It hasn't been enabled for your organisation. Contact your administrator if you need it.
        </p>
        <Link to="/app/tasks" className="inline-block text-sm text-primary underline underline-offset-4">
          Go to My Tasks
        </Link>
      </div>
    </div>
  );
}

export default function AppLayout() {
  const { impersonating, tenant } = useAuth();
  const { t } = useTranslation();
  const location = useLocation();
  // Roadmap #17 — below lg the sidebar is an off-canvas drawer (see
  // components/app-sidebar.tsx). At lg and up this state is simply unused.
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  // Close on navigation. The nav closes itself when a link inside it is tapped,
  // but a route change can also come from a card, a breadcrumb or the back
  // button, and a drawer left open over the new page is a trap.
  useEffect(() => { setMobileNavOpen(false); }, [location.pathname]);

  // Escape closes it, the same as the backdrop.
  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMobileNavOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mobileNavOpen]);

  
    const hostname = typeof window !== 'undefined' ? window.location.hostname.toLowerCase() : '';
  const isDev = hostname.includes('dev');
  const isBeta = hostname.includes('beta');
  return (
    <div className="flex h-screen flex-col overflow-hidden bg-background">
      {impersonating && <ImpersonationBanner />}
      <DocumentFiltersProvider>
        <div className="flex flex-1 overflow-hidden">
          <AppSidebar mobileOpen={mobileNavOpen} onMobileClose={() => setMobileNavOpen(false)} />
          {/* min-w-0 is load-bearing: without it a flex child refuses to shrink
              below its content's intrinsic width, and one wide table or a long
              document title would push the whole page sideways on a phone. */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
            <header className="flex h-14 shrink-0 items-center gap-2 border-b border-[#030460] bg-[#030460] px-3 sm:px-4">
              <button
                type="button"
                className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-white/90 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 lg:hidden"
                onClick={() => setMobileNavOpen(true)}
                aria-label={t("nav.openMenu")}
                aria-expanded={mobileNavOpen}
                data-testid="button-open-mobile-nav"
              >
                <Menu className="h-5 w-5" />
              </button>
              <div className="flex min-w-0 flex-1 justify-center">
                <GlobalSearch />
              </div>
              {/* Balances the hamburger so the search stays optically centred. */}
              <div className="h-11 w-11 shrink-0 lg:hidden" aria-hidden />
               {(isDev || isBeta) && (
                <div 
                  style={{
                    position: 'absolute',
                    right: '1rem',
                    color: 'RED'
                  }}
                >
                  {isDev ? 'DEV' : 'BETA'}
                </div>
              )}
            </header>
            <main className="flex-1 min-h-0 overflow-y-auto">
              {tenant && !pageAllowed(location.pathname, tenant.enabled_menu_items) ? <PageNotEnabled /> : <Outlet />}
            </main>
          </div>
        </div>
      </DocumentFiltersProvider>
    </div>
  );
}

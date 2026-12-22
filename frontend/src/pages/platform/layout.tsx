import { NavLink, Outlet, useNavigate } from "react-router-dom";
import { LayoutDashboard, Building2, Tag, LogOut, ScrollText, AlertCircle, Plug, BarChart3 } from "lucide-react";
import { useAuth } from "@/context/AuthContext";
import { cn } from "@/lib/utils";
import { AppVersionLabel } from "@/components/AppVersionLabel";

const NAV = [
  { to: "/platform-admin", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/platform-admin/tenants", label: "Tenants", icon: Building2, end: false },
  { to: "/platform-admin/adoption", label: "Adoption Analytics", icon: BarChart3, end: false },
  { to: "/platform-admin/storage", label: "Storage Analytics", icon: BarChart3, end: false },
  { to: "/platform-admin/integrations", label: "Integrations", icon: Plug, end: false },
  { to: "/platform-admin/audit-log", label: "Audit Log", icon: ScrollText, end: false },
  { to: "/platform-admin/error-log", label: "Error Log", icon: AlertCircle, end: false },
  { to: "/platform-admin/app-version", label: "App Version", icon: Tag, end: false },
];

export default function PlatformLayout() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const handleLogout = async () => {
    await logout();
    navigate("/login", { replace: true });
  };

  return (
    <div className="flex h-screen overflow-hidden bg-muted/30">
      <aside className="flex h-full w-60 shrink-0 flex-col overflow-y-auto border-r border-border bg-card">
        <div className="px-5 py-5 border-b border-border flex flex-col gap-2">
          <div className="flex items-center gap-3">
            <img src="/assets/sciagen-logo.png" alt="Sciagen CMS" className="h-9 w-9 object-contain" />
            <div className="leading-tight">
              <div className="text-sm font-bold tracking-tight text-foreground">Sciagen CMS</div>
              <div className="text-[10px] text-muted-foreground tracking-widest uppercase">
                Platform Admin
              </div>
            </div>
          </div>
          <AppVersionLabel className="pl-12" withLabel />
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1">
          {NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              data-testid={`nav-${item.label.toLowerCase()}`}
              className={({ isActive }) =>
                cn(
                  "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
                  isActive
                    ? "bg-primary/10 text-primary"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )
              }
            >
              <item.icon className="h-4 w-4" />
              {item.label}
            </NavLink>
          ))}
        </nav>

        <div className="border-t border-border p-3">
          <div className="px-2 pb-3">
            <div className="text-xs font-medium text-foreground truncate">{user?.name}</div>
            <div className="text-[11px] text-muted-foreground truncate">{user?.email}</div>
            <AppVersionLabel className="mt-1 block" withLabel />
          </div>
          <button
            type="button"
            data-testid="button-logout"
            onClick={handleLogout}
            className="flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            <LogOut className="h-4 w-4" />
            Logout
          </button>
        </div>
      </aside>

      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden">
        <Outlet />
      </main>
    </div>
  );
}

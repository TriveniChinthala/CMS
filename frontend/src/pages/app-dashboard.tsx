import { useNavigate } from "react-router-dom";
import { LogOut, Building2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/context/AuthContext";

export default function AppDashboard() {
  const { user, tenant, logout } = useAuth();
  const navigate = useNavigate();

  const handleLogout = async () => {
    await logout();
    navigate("/login", { replace: true });
  };

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border bg-card px-6 py-4 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <img src="/assets/sciagen-logo.png" alt="Sciagen CMS" className="h-8 w-8 object-contain" />
          <span className="text-sm font-bold tracking-tight text-foreground">Sciagen CMS</span>
        </div>
        <div className="flex items-center gap-3">
          <span data-testid="text-user-name" className="text-xs text-muted-foreground">
            {user?.email}
          </span>
          <Button
            data-testid="button-logout"
            variant="outline"
            size="sm"
            onClick={handleLogout}
            className="gap-2 text-xs"
          >
            <LogOut className="h-3.5 w-3.5" />
            Sign Out
          </Button>
        </div>
      </header>

      <main className="flex flex-col items-center justify-center min-h-[calc(100vh-65px)] px-4">
        <div className="text-center max-w-md">
          <div className="h-14 w-14 rounded-2xl bg-primary/10 flex items-center justify-center mx-auto mb-4">
            <Building2 className="h-8 w-8 text-primary" />
          </div>
          <h1
            data-testid="text-welcome-heading"
            className="text-2xl font-bold text-foreground mb-2"
          >
            Welcome, {user?.name}
          </h1>
          <p data-testid="text-tenant-name" className="text-sm text-muted-foreground">
            {tenant?.name}  |  Tenant Dashboard
          </p>
          <p className="mt-4 text-xs text-muted-foreground border border-border rounded-md px-4 py-3 bg-card">
            Full platform features coming in the next release.
          </p>
        </div>
      </main>
    </div>
  );
}

import { useState, useEffect } from "react";
import { useNavigate, Link } from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { useAuth, clearTenantTheme } from "@/context/AuthContext";
import { AppVersionLabel } from "@/components/AppVersionLabel";

const adminLoginSchema = z.object({
  email: z.string().email("Invalid email address"),
  password: z.string().min(1, "Password is required"),
});

type AdminLoginForm = z.infer<typeof adminLoginSchema>;

export default function AdminLogin() {
  const navigate = useNavigate();
  const { refresh, userType, loading } = useAuth();
  const [serverError, setServerError] = useState<string | null>(null);

  const form = useForm<AdminLoginForm>({
    resolver: zodResolver(adminLoginSchema),
    defaultValues: { email: "", password: "" },
  });

  // Platform admin login must ALWAYS render in the static Sciagen CMS theme -
  // strip any tenant overrides left over from a prior tenant login/preview.
  useEffect(() => {
    clearTenantTheme();
  }, []);

  useEffect(() => {
    if (loading) return;
    if (userType === "admin") navigate("/platform-admin", { replace: true });
    else if (userType === "user") navigate("/app", { replace: true });
  }, [loading, userType, navigate]);

  const onSubmit = async (values: AdminLoginForm) => {
    setServerError(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ ...values, admin: true }),
      });
      const data = await res.json();
      if (!res.ok) {
        setServerError(
          data.error === "invalid_credentials"
            ? "Invalid email or password."
            : "Login failed. Please try again.",
        );
        return;
      }
      await refresh();
      navigate("/platform-admin", { replace: true });
    } catch {
      setServerError("Network error. Please try again.");
    }
  };

  return (
    <div className="min-h-screen flex items-start justify-center bg-background px-4 py-8 sm:py-12 overflow-x-hidden">
      <div className="w-full max-w-sm">
        <div className="flex flex-col items-center gap-2 mb-6">
          <img src="/assets/sciagen-logo.png" alt="Sciagen CMS" className="h-12 w-12 object-contain" />
          <h1 className="text-xl font-bold tracking-tight text-foreground">Sciagen CMS</h1>
          <p className="text-xs text-muted-foreground tracking-widest uppercase">Platform Administration</p>
          <AppVersionLabel className="mt-1 opacity-80" withLabel />
        </div>

        <div className="rounded-lg border border-border bg-card p-5 sm:p-6 shadow-sm">
          <h2 className="text-sm font-semibold text-foreground mb-1">Administrator Sign In</h2>
          <p className="text-xs text-muted-foreground mb-5">Platform-level access only.</p>

          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              <FormField
                control={form.control}
                name="email"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-xs">Email</FormLabel>
                    <FormControl>
                      <Input
                        data-testid="input-admin-email"
                        type="email"
                        placeholder="superadmin@sciagen.ai"
                        autoComplete="email"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage className="text-xs" />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="password"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-xs">Password</FormLabel>
                    <FormControl>
                      <Input
                        data-testid="input-admin-password"
                        type="password"
                        autoComplete="current-password"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage className="text-xs" />
                  </FormItem>
                )}
              />

              {serverError && (
                <p data-testid="text-admin-login-error" className="text-xs text-destructive">
                  {serverError}
                </p>
              )}

              <Button
                data-testid="button-admin-login"
                type="submit"
                className="w-full"
                disabled={form.formState.isSubmitting}
              >
                {form.formState.isSubmitting ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  "Sign In"
                )}
              </Button>
            </form>
          </Form>
        </div>

        <p className="mt-4 text-center text-xs text-muted-foreground">
          Tenant user?{" "}
          <Link to="/login" className="text-primary hover:underline" data-testid="link-tenant-login">
            Sign in here
          </Link>
        </p>
      </div>
    </div>
  );
}

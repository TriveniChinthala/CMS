import { useHealthCheck } from "@workspace/api-client-react";
import { Activity, ServerCrash, Clock } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

export default function Home() {
  const { data, isLoading, isError } = useHealthCheck();

  return (
    <div className="min-h-screen w-full flex flex-col items-center justify-center bg-background p-6">
      <div className="w-full max-w-md space-y-8">
        
        {/* Branding */}
        <div className="flex flex-col items-center justify-center space-y-4 text-center">
          <img src="/assets/sciagen-logo.png" alt="Sciagen CMS" className="h-16 w-16 object-contain" />
          <div>
            <h1 className="text-3xl font-bold tracking-tight text-foreground" data-testid="text-brand-name">Sciagen CMS</h1>
            <p className="text-sm text-muted-foreground mt-1 tracking-wide uppercase font-medium">Content Management System</p>
          </div>
        </div>

        {/* Status Card */}
        <Card className="shadow-md border-border/50 bg-card overflow-hidden" data-testid="card-status">
          <CardHeader className="bg-muted/30 border-b border-border/50 pb-4">
            <div className="flex items-center justify-between">
              <CardTitle className="text-sm font-semibold flex items-center gap-2 text-foreground uppercase tracking-wider">
                <Activity className="w-4 h-4 text-primary" />
                System Status
              </CardTitle>
              {isLoading ? (
                <Badge variant="outline" className="bg-muted/50 text-muted-foreground animate-pulse" data-testid="badge-status-loading">
                  Checking...
                </Badge>
              ) : isError ? (
                <Badge variant="destructive" className="flex gap-1" data-testid="badge-status-error">
                  <ServerCrash className="w-3 h-3" />
                  Offline
                </Badge>
              ) : (
                <Badge variant="default" className="bg-emerald-600 hover:bg-emerald-700 text-white flex gap-1" data-testid="badge-status-healthy">
                  <div className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
                  Healthy
                </Badge>
              )}
            </div>
          </CardHeader>
          
          <CardContent className="pt-6">
            <div className="space-y-6">
              
              {/* Status Details */}
              <div className="rounded-md bg-muted/50 p-4 border border-border/50">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide">API Endpoint</p>
                    <p className="text-sm font-mono text-foreground font-medium" data-testid="text-endpoint">/api/healthz</p>
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground font-medium uppercase tracking-wide">Environment</p>
                    <p className="text-sm font-mono text-foreground font-medium" data-testid="text-environment">Production</p>
                  </div>
                </div>
              </div>

              {/* Timestamp Section */}
              <div className="flex items-start gap-3">
                <div className="p-2 bg-primary/10 rounded-md mt-0.5">
                  <Clock className="w-4 h-4 text-primary" />
                </div>
                <div className="space-y-1 w-full">
                  <p className="text-sm font-medium text-foreground">Server Timestamp</p>
                  {isLoading ? (
                    <div className="h-5 w-3/4 bg-muted rounded animate-pulse" data-testid="skeleton-timestamp" />
                  ) : isError ? (
                    <p className="text-sm text-destructive" data-testid="text-timestamp-error">Unable to fetch timestamp</p>
                  ) : (
                    <p className="text-sm text-muted-foreground font-mono" data-testid="text-timestamp-success">
                      {data?.time ? new Date(data.time).toLocaleString() : 'N/A'}
                    </p>
                  )}
                </div>
              </div>

            </div>
          </CardContent>
        </Card>

        <p className="text-center text-xs text-muted-foreground/60" data-testid="text-footer">
          Sciagen CMS Secure Gateway v1.0.0
        </p>

      </div>
    </div>
  );
}

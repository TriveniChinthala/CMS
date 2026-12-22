import { Link } from "react-router-dom";
import { ChevronLeft } from "lucide-react";
import { MfaPrivacyPolicyDocument } from "@/components/MfaPrivacyPolicy";

export default function AdminMfaPolicyPage() {
  return (
    <div className="mx-auto p-6 max-w-5xl space-y-6">
      <Link
        to="/app/admin/security"
        data-testid="link-back-login-security"
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
      >
        <ChevronLeft className="h-3.5 w-3.5" />
        Login Security
      </Link>
      <MfaPrivacyPolicyDocument defaultAudience="administrators" />
    </div>
  );
}

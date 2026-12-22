import { MfaPrivacyPolicyDocument, MfaPolicyPublicChrome } from "@/components/MfaPrivacyPolicy";

export default function MfaPrivacyPage() {
  return (
    <MfaPolicyPublicChrome>
      <MfaPrivacyPolicyDocument defaultAudience="users" />
    </MfaPolicyPublicChrome>
  );
}

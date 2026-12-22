/**
 * "Design a new layout" from the New CRM email template dialog: the dialog creates the layout, opens the email
 * designer on it, and comes back to where the author left off once the layout is published. What the author had
 * chosen (brand, documents or SKU, language, name) waits here for the trip; sessionStorage, so it stays in this tab.
 */
export interface NewEmailWizardState {
  brand: string;
  kind: "template" | "fragment";
  sourceId: number | null;
  attach: string[];
  withoutDocs: boolean;
  skuId: number | null;
  language: "English" | "Hindi" | "Other";
  name: string;
  nameTouched: boolean;
  /** The layout being designed for this email. */
  layoutId: number;
  /** Where the dialog lives (path + query), so the author returns to the same page. */
  returnTo: string;
}

const KEY = "crm-new-email-wizard";
/** Query flag on the return address that reopens the dialog. */
export const RESUME_PARAM = "resumeNewEmail";
/** Query flag on the designer address: this layout is for an email being created. */
export const FOR_NEW_EMAIL_PARAM = "for";
export const FOR_NEW_EMAIL_VALUE = "new-email";

export function saveNewEmailWizard(state: NewEmailWizardState): void {
  try { sessionStorage.setItem(KEY, JSON.stringify(state)); } catch { /* private mode: the trip just starts over */ }
}

export function loadNewEmailWizard(): NewEmailWizardState | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as NewEmailWizardState;
    return Number.isInteger(s.layoutId) && typeof s.returnTo === "string" ? s : null;
  } catch {
    return null;
  }
}

export function clearNewEmailWizard(): void {
  try { sessionStorage.removeItem(KEY); } catch { /* ignore */ }
}

/** The page to go back to, with the flag that reopens the dialog. */
export function resumeNewEmailUrl(state: NewEmailWizardState): string {
  const [path, query = ""] = state.returnTo.split("?");
  const q = new URLSearchParams(query);
  q.set(RESUME_PARAM, "1");
  return `${path}?${q.toString()}`;
}

import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import type { CrmTemplateField } from "../crm-metadata-form";
import type { Content } from "./types";

export interface LivePreview {
  subject: string;
  html: string;
}

interface Options {
  /** The brand theme id, or "" for the plain email. */
  themeId: string;
  /** Link text of each document, in order: shown as buttons where {{attachments}} sits. */
  documents: string[];
  /** The template's brand: some brands have their own logo. */
  brand: string;
  /** The designer's footer lines; empty = the standard address. */
  footer: string;
  /** The rep fields (picklists, text inputs): the preview shows a sample where each {{key}} sits. */
  fields?: CrmTemplateField[];
  /** The option the author picked in the preview for each picklist (field key -> option value). */
  choices?: Record<string, string>;
  /** "rep": each field drawn as the rep sees it (a dropdown, a text box); "doctor": the text the doctor gets. */
  mode?: "rep" | "doctor";
}

/**
 * The server-rendered preview of the draft, refreshed 500 ms after the last edit. It is drawn by the same code that
 * builds the email sent to Salesforce, so the brand theme looks here exactly as the doctor sees it.
 * A slow response never overwrites a newer one, and a failure keeps the last good preview on screen
 * (with `isError` set so the pane can offer a retry).
 */
export function useLivePreview(content: Content | null, { themeId, documents, brand, footer, fields, choices, mode }: Options) {
  const [preview, setPreview] = useState<LivePreview | null>(null);
  const [isPending, setPending] = useState(false);
  const [isError, setError] = useState(false);
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);

  const subject = content?.subject;
  const bodyHtml = content?.bodyHtml;
  const headline = content?.headline;
  const preheader = content?.preheader;
  const ready = content !== null;
  const documentsKey = documents.join("\u0000");
  // `fields` is a new array whenever the editor re-renders; its content stands for it.
  const fieldsKey = JSON.stringify(fields ?? []);
  const choicesKey = JSON.stringify(choices ?? {});

  useEffect(() => {
    if (!ready) return;
    const t = setTimeout(() => {
      const mine = ++seq.current;
      setPending(true);
      apiFetch<LivePreview>("/api/admin/crm-email-templates/preview", {
        method: "POST",
        body: JSON.stringify({ themeId, brand, footer, subject, headline, preheader, bodyHtml, documents, fields: JSON.parse(fieldsKey), choices: JSON.parse(choicesKey), mode: mode ?? "doctor" }),
      })
        .then((r) => {
          if (mine !== seq.current) return;
          setPreview({ subject: r.subject, html: r.html });
          setError(false);
        })
        .catch(() => mine === seq.current && setError(true))
        .finally(() => mine === seq.current && setPending(false));
    }, 500);
    return () => clearTimeout(t);
    // `documents` is a new array every render; its key stands for it.
  }, [ready, subject, bodyHtml, headline, preheader, themeId, brand, footer, documentsKey, fieldsKey, choicesKey, mode, nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const retry = useCallback(() => setNonce((n) => n + 1), []);
  return { preview, isPending, isError, retry };
}

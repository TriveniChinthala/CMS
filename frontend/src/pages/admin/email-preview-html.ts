/**
 * The HTML shown in the live-preview iframe of the email template editors: the
 * rendered email wrapped so it fits any screen width. Shared by the general
 * Email Templates page and the CRM Email editor.
 */
/**
 * Fixed script for the rep view: a dropdown the author changes inside the preview tells the editor which option was picked
 * (the frame has no access to the editor, it can only post this one message). Not built from any email content.
 */
export const PICK_BRIDGE =
  '<script>document.addEventListener("change",function(e){var t=e.target;' +
  'if(t&&t.getAttribute&&t.getAttribute("data-pick")){parent.postMessage({cmsPreviewPick:true,key:t.getAttribute("data-pick"),value:t.value},"*");}});</script>';

export function buildResponsivePreviewHtml(html: string | undefined | null, opts: { pickBridge?: boolean } = {}): string {
  if (!html) {
    return `<!doctype html><html><body style="margin:0;padding:48px 20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#6b7280;text-align:center;background:#ffffff;">
      <div style="font-size:14px;color:#9ca3af;">Rendering preview…</div>
    </body></html>`;
  }

  const responsiveInjectedStyles = `
    <style id="cms-responsive-preview">
      html, body {
        width: 100% !important;
        margin: 0 !important;
        padding: 16px 8px !important;
        background: #f8fafc !important;
        -webkit-text-size-adjust: 100%;
        box-sizing: border-box !important;
      }
      *, *:before, *:after {
        box-sizing: border-box !important;
      }
      table {
        max-width: 100% !important;
      }
      /* Constrain email container to 600px and center cleanly */
      table[width="600"], .email-container {
        width: 100% !important;
        max-width: 600px !important;
        margin: 8px auto !important;
        background: #ffffff !important;
        border-radius: 8px !important;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.04) !important;
      }
      /* Proportional compact padding for email shell sections */
      table[style*="padding:32px 12px"] {
        padding: 8px 4px !important;
        background: transparent !important;
      }
      td[style*="padding:20px 32px 4px 32px"] {
        padding: 16px 24px 4px 24px !important;
      }
      td[style*="padding:24px 32px 28px 32px"] {
        padding: 16px 24px 20px 24px !important;
      }
      td[style*="padding:16px 32px 0 32px"],
      td[style*="padding:12px 32px 0 32px"],
      td[style*="padding:4px 32px 0 32px"] {
        padding-left: 24px !important;
        padding-right: 24px !important;
      }
      /* Word break for all content elements */
      td, th, p, span, h1, h2, h3, div, a {
        word-break: break-word !important;
        overflow-wrap: anywhere !important;
      }
      /* Logos & images */
      img {
        max-width: 100% !important;
        height: auto !important;
        object-fit: contain !important;
      }
      img[height="60"], img[src*="logo"], img[alt*="logo"] {
        max-height: 44px !important;
        width: auto !important;
        object-fit: contain !important;
      }
      /* Graceful fallback for broken/missing images */
      img:not([src]), img[src=""], img[src="null"], img[src="undefined"] {
        display: none !important;
      }
      @media only screen and (max-width: 480px) {
        html, body {
          padding: 4px !important;
        }
        td[style*="padding"] {
          padding-left: 14px !important;
          padding-right: 14px !important;
        }
      }
    </style>
  `;

  const injected = responsiveInjectedStyles + (opts.pickBridge ? PICK_BRIDGE : "");
  if (html.includes("</head>")) {
    return html.replace("</head>", () => `${injected}</head>`);
  }
  return injected + html;
}

// Per-content-type guidance for the "Generate from Brief" wizard — what a
// brand/product manager should have ready before writing the brief, and what
// makes a good one for that specific channel. Keyed by content_taxonomy's
// type_code (the same value design_templates.subtype_code matches against),
// scoped to the subtypes that currently have a standard design template.
export interface BriefGuidance {
  overview: string;
  tips: string[];
}

export const BRIEF_GUIDANCE: Record<string, BriefGuidance> = {
  electronic_detail_aid: {
    overview:
      "An Electronic Detail Aid (eDetail) is an interactive presentation a rep walks an HCP through on a tablet. Plan a narrative across several slides: brand + indication first, efficacy and evidence in the middle, safety information on the last slide.",
    tips: [
      "Name the physician specialty — it sets the clinical depth and terminology level.",
      "Pick 2-4 approved claims that build a single narrative arc, not an exhaustive list.",
      "Keep the brief itself to one sentence; the claims and PI references carry the substance.",
    ],
  },
  email: {
    overview:
      "Emails are short, single-message HTML sends to HCPs or patients. One idea, one call to action — the subject line and first line matter more than anything below the fold.",
    tips: [
      "Pick ONE primary claim to build the email around — a second message dilutes the CTA.",
      "Keep the brief focused on a single action you want the reader to take.",
    ],
  },
  brochure: {
    overview:
      "A brochure is a multi-page piece with a hierarchical message structure: one primary message, a few supporting ones, each backed by a claim. Every page should earn its place.",
    tips: [
      "Select claims in priority order — the first one you check becomes the lead message.",
      "For a 2-page brochure, 2-4 claims (one clear safety pairing) reads better than a long list.",
    ],
  },
  promotional_aid: {
    overview:
      "A visual aid is a leave-behind or in-office reference — dense enough to substantiate, clean enough to scan in a few minutes.",
    tips: ["Favor claims with a strong visual hook (a chart-worthy statistic) over dense narrative text."],
  },
  presentation: {
    overview:
      "A slide deck for congresses, speaker programs, or internal training. Each slide should carry one message a viewer could get from a 3-second glance.",
    tips: [
      "Name the audience (HCP specialty vs. internal) — it changes how much clinical depth belongs on-slide.",
      "3-5 claims spread across an efficacy → safety → summary arc works better than one dense slide.",
    ],
  },
  social_media: {
    overview:
      "Social posts are the most compressed format here — one message, a striking visual, and safety information that must appear in the post text itself, not just the image.",
    tips: [
      "Pick exactly one claim. If the brief needs \"and\", it's two posts.",
      "Always include a safety/dosing claim alongside an efficacy one — Fair Balance applies to the post text.",
    ],
  },
  print_advertising: {
    overview:
      "A journal ad balances compelling creative against the ISI/brief summary, which typically takes 40-60% of the page. Design the creative to work with that space, not against it.",
    tips: ["Choose claims that read clearly next to a large safety block — dense efficacy copy competes for the same space."],
  },
  video: {
    overview:
      "Video briefs are really storyboard briefs — think in scenes. The first 5 seconds decide whether the message lands at all.",
    tips: ["State the single takeaway the opening scene should deliver — everything else supports it."],
  },
  mailing_letter: {
    overview: "A direct mail letter should feel personal and give one clear next step (visit a site, call a rep, request a sample).",
    tips: ["One claim, one CTA — a mailer with two asks usually gets neither."],
  },
  press_release: {
    overview: "A press release leads with the newsworthy fact, then substantiates it — structure the brief the same way.",
    tips: ["Lead with the claim that is genuinely newsworthy (a new indication, new data), not the most detailed one."],
  },
  text_communication: {
    overview:
      "SMS is capped at 160 characters. There's no room for a clinical claim — the message exists to drive a click to approved content.",
    tips: ["Keep the brief to the single action you want (a link to click), not a message to communicate."],
  },
  website: {
    overview:
      "Web content should scale from a scannable summary to on-click detail, and work on both desktop and mobile.",
    tips: ["Pick a primary claim for the page's headline, and let the rest support it further down."],
  },
};

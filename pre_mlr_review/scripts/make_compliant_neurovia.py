"""Generate a NEUROVIA HCP detail aid built only from the approved sources."""

from __future__ import annotations

import sys

from reportlab.lib.colors import HexColor, white
from reportlab.lib.pagesizes import landscape, letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import inch
from reportlab.platypus import (
    CondPageBreak, Flowable, KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle,
)

INDIGO, SKY, CHARCOAL, GRAY = (HexColor(c) for c in ("#3B2E7E", "#2A9DF4", "#2B2B2B", "#F2F2F2"))
N = "NEUROVIA<super>®</super>"

h1 = ParagraphStyle("h1", fontName="Helvetica-Bold", fontSize=26, leading=30, textColor=INDIGO, spaceAfter=6)
h2 = ParagraphStyle("h2", fontName="Helvetica-Bold", fontSize=16, leading=20, textColor=INDIGO, spaceBefore=6, spaceAfter=6)
body = ParagraphStyle("body", fontName="Helvetica", fontSize=12, leading=16, textColor=CHARCOAL, spaceAfter=7)
safety = ParagraphStyle("safety", parent=body)                       # same prominence as efficacy
bold = ParagraphStyle("bold", parent=body, fontName="Helvetica-Bold")
small = ParagraphStyle("small", parent=body, fontSize=10, leading=13)
cell = ParagraphStyle("cell", parent=body, fontSize=9, leading=11, spaceAfter=0)
cell_b = ParagraphStyle("cell_b", parent=cell, fontName="Helvetica-Bold")


class Button(Flowable):
    """Primary call to action in NEUROVIA Indigo."""

    def __init__(self, text: str) -> None:
        super().__init__()
        self.text, self.width, self.height = text, 7.6 * inch, 0.5 * inch

    def draw(self) -> None:
        self.canv.setFillColor(INDIGO)
        self.canv.roundRect(0, 0, self.width, self.height, 8, fill=1, stroke=0)
        self.canv.setFillColor(white)
        self.canv.setFont("Helvetica-Bold", 13)
        self.canv.drawCentredString(self.width / 2, 0.18 * inch, self.text)


def boxed(paras: list, border=CHARCOAL, bg=None) -> Table:
    t = Table([[paras]], colWidths=[9.6 * inch])
    style = [("BOX", (0, 0), (-1, -1), 2, border), ("LEFTPADDING", (0, 0), (-1, -1), 10),
             ("RIGHTPADDING", (0, 0), (-1, -1), 10), ("TOPPADDING", (0, 0), (-1, -1), 8)]
    if bg:
        style.append(("BACKGROUND", (0, 0), (-1, -1), bg))
    t.setStyle(TableStyle(style))
    return t


def footer(canvas, doc) -> None:
    canvas.saveState()
    canvas.setFillColor(CHARCOAL)
    canvas.setFont("Helvetica", 9)
    canvas.drawString(0.6 * inch, 0.4 * inch,
                      "NEUROVIA® (neuvolimab-rztq) | For US healthcare professionals only | "
                      "NEU-US-DA-2026-014 | 10/2026")
    canvas.drawRightString(10.4 * inch, 0.4 * inch, f"Page {doc.page}")
    canvas.setStrokeColor(SKY)
    canvas.line(0.6 * inch, 0.6 * inch, 10.4 * inch, 0.6 * inch)
    canvas.restoreState()


BOXED_WARNING = [
    Paragraph("WARNING: PROGRESSIVE MULTIFOCAL LEUKOENCEPHALOPATHY (PML) and HEPATITIS B VIRUS (HBV) "
              "REACTIVATION", bold),
    Paragraph("Fatal cases of PML have occurred in patients treated with anti-CD20 antibodies. HBV "
              "reactivation, in some cases resulting in fulminant hepatitis, hepatic failure, and death, "
              f"can occur. Screen all patients for HBV infection before initiating {N}.", safety),
]

story = [
    # ---- Page 1: indication, boxed warning, mechanism ----
    Paragraph(f"{N} (neuvolimab-rztq)", h1),
    Paragraph("A humanized anti-CD20 monoclonal antibody for adults with relapsing-remitting multiple "
              "sclerosis (RRMS)", h2),
    Paragraph("For US healthcare professionals only. This material is intended for use in the United "
              "States and is not for distribution outside the US.", body),
    Paragraph("Indication", h2),
    Paragraph(f"{N} is indicated for the treatment of relapsing-remitting multiple sclerosis (RRMS) in "
              "adult patients. [CL-NEU-001]", body),
    Spacer(1, 6),
    boxed(BOXED_WARNING),
    Paragraph("Contraindications", h2),
    Paragraph(f"{N} is contraindicated in patients with a history of a serious hypersensitivity reaction "
              "to neuvolimab-rztq or to any of its excipients.", safety),
    Paragraph("Warnings and precautions", h2),
    Paragraph(f"Warnings and precautions associated with {N} include those related to: infusion reactions, "
              "infections (including progressive multifocal leukoencephalopathy [PML]), and reduced "
              "immunoglobulin levels. Monitor patients per the full Prescribing Information.", safety),
    Paragraph("Promotional material from Sciagen Biopharmaceuticals, Inc. It does not replace the full "
              "Prescribing Information, which should be consulted before prescribing.", small),
    KeepTogether([Paragraph("Mechanism of action", h2),
    Paragraph(f"{N} is a humanized anti-CD20 monoclonal antibody. [CL-NEU-002] It binds the CD20 surface "
              "antigen expressed on pre-B and mature B lymphocytes, producing selective depletion of "
              "CD20-positive B cells while sparing plasma cells and lymphoid stem cells (Prescribing "
              "Information, Section 12.1).", body)]),
    CondPageBreak(2.2 * inch),

    # ---- Page 2: efficacy, with fair balance on the same page ----
    Paragraph(f"Efficacy of {N} in NVA-2023-RRMS-301", h1),
    Paragraph("Study design: Efficacy was evaluated in a randomized, double-blind, double-dummy, "
              "active-comparator, parallel-group, multicenter Phase 3 trial (N=612). [CL-NEU-007] Adults "
              "with RRMS were randomized 1:1 to NEUROVIA® or subcutaneous interferon beta-1a 44 mcg three "
              "times weekly for 96 weeks; the primary analysis population was the intent-to-treat "
              "population (all 612 randomized patients).", body),
    Paragraph("Primary endpoint: annualized relapse rate (ARR) over 96 weeks", h2),
    Paragraph("In the pivotal trial, the primary endpoint result was ARR 0.18 (NEUROVIA®) vs 0.26 "
              "(comparator) over 96 weeks in the intent-to-treat population (N=612; 95% CI for "
              "NEUROVIA® ARR: 0.14-0.23). [CL-NEU-003]", body),
    Paragraph("Over 96 weeks, NEUROVIA® showed a 30.8% relative reduction in annualized relapse rate vs "
              "comparator (p&lt;0.001)* in 612 randomized patients (95% CI for NEUROVIA® ARR: 0.14-0.23 "
              "over 96 weeks). [CL-NEU-004]", body),
    Paragraph("Individual results may vary; results shown are from the pivotal trial population.", body),
    Paragraph("*Statistically significant (two-sided p&lt;0.001, primary endpoint, intent-to-treat "
              "population, 96 weeks). Comparator: subcutaneous interferon beta-1a 44 mcg three times "
              "weekly. Source: CSR NVA-2023-RRMS-301, Section 4; Prescribing Information, Section 14.",
              small),
    Spacer(1, 4),
    boxed([Paragraph("Important safety information", bold),
           Paragraph(f"{N} can cause serious adverse reactions. The most common adverse reactions include "
                     "infusion reactions, infections (including progressive multifocal leukoencephalopathy "
                     "[PML]), and reduced immunoglobulin levels. [CL-NEU-006] See the Boxed Warning and "
                     "full Prescribing Information.", safety)], border=INDIGO, bg=GRAY),
    CondPageBreak(2.2 * inch),

    # ---- Page 3: safety and dosing ----
    Paragraph(f"Safety and dosing of {N}", h1),
    boxed(BOXED_WARNING),
    Paragraph("Most common adverse reactions over 96 weeks in NVA-2023-RRMS-301 (N=612 patients)", h2),
    Paragraph("Over 96 weeks, infusion reactions (reactions related to receiving the infusion) occurred "
              "in 34.1% of patients treated with NEUROVIA® vs 9.7% of patients treated with comparator "
              "(N=612).", safety),
    Paragraph("Over 96 weeks, upper respiratory tract infection (an infection of the nose or throat) "
              "occurred in 18.2% of NEUROVIA® patients vs 15.6% of comparator patients; urinary tract "
              "infection (an infection of the bladder or urinary tract) in 11.4% vs 9.1% of patients.",
              safety),
    Paragraph("Over 96 weeks, headache occurred in 9.8% of NEUROVIA® patients vs 8.4% of comparator "
              "patients; reduced immunoglobulin G (lower levels of an antibody that helps fight "
              "infection) in 7.6% vs 1.2% of patients.", safety),
    Paragraph("Dosage and administration", h2),
    Paragraph(f"Recommended dosage: 300 mg IV infusion on Day 1 and Day 15, then 600 mg IV every 6 months. "
              f"[CL-NEU-005] Administer {N} as prescribed; refer to the full Prescribing Information for "
              "infusion duration, premedication, and monitoring.", body),
    Paragraph("Counseling: tell patients, \"Ask your doctor about the benefits and risks of NEUROVIA®,\" "
              "and to report signs of infection or infusion reactions. Pregnancy and lactation: see the "
              "PLLR section of the full Prescribing Information.", body),
    Paragraph("To report suspected adverse reactions, contact Sciagen Biopharmaceuticals, Inc. at "
              "1-800-555-0142 or FDA at 1-800-FDA-1088 or www.fda.gov/medwatch.", safety),
    Spacer(1, 6),
    Button("Request the full Prescribing Information from your Sciagen representative"),
    PageBreak(),

    # ---- Page 4: references and document control ----
    Paragraph("References", h1),
    Paragraph(f"1. {N} (neuvolimab-rztq) US Prescribing Information (USPI-NEUROVIA-01). Sciagen "
              "Biopharmaceuticals, Inc.; 2024.", small),
    Paragraph("2. Clinical Study Report NVA-2023-RRMS-301 (CSR-NVA-2023-RRMS-301-01). Sciagen "
              "Biopharmaceuticals, Inc.; 2024.", small),
    Paragraph("3. Hartmann L, Okonkwo C, Vasquez R, et al. Neuvolimab-rztq versus Interferon Beta-1a in "
              "Relapsing-Remitting Multiple Sclerosis. N Engl J Med. 2024. PMID 40218877; "
              "doi:10.1056/NEJMoa2305114.", small),
    Paragraph("4. NEUROVIA® Claims Matrix (CLAIMS-NEUROVIA-01): claim IDs CL-NEU-001 to CL-NEU-007.", small),
    Paragraph("© 2026 Sciagen Biopharmaceuticals, Inc. All rights reserved. NEUROVIA® is a registered "
              "trademark of Sciagen Biopharmaceuticals, Inc.", small),
    Paragraph("Document control", h2),
    KeepTogether([Table([[Paragraph(k, cell_b), Paragraph(v, cell)] for k, v in [
        ["Job code", "NEU-US-DA-2026-014 (version 1.0)"],
        ["Material / audience", "Detail aid / US healthcare professionals (neurologists)"],
        ["Date of preparation", "October 2026; review-by date October 2027"],
        ["Medical review", "Reviewed by: Dr. A. Rao   Title: Medical Director, Neurology   Date: 10/2026"],
        ["Legal review", "Reviewed by: J. Mensah   Title: Senior Counsel   Date: 10/2026"],
        ["Regulatory review", "Reviewed by: P. Lindqvist   Title: Regulatory Affairs Lead   Date: 10/2026"],
        ["Review sequence", "Medical, then Legal, then Regulatory - all approved before release"],
        ["Substantiation file", "SUB-NEU-2026-014: USPI, CSR NVA-2023-RRMS-301, NEJM 2024, claims "
                                "matrix - on file before first use"],
        ["Records", "All versions (draft, approved, as distributed) retained per SOP-REC-004 for 10 years, "
                    "then securely destroyed"],
        ["Sales use", "Representatives trained on the approved claims (TR-NEU-2026-03); use audited "
                      "quarterly"],
        ["Rights", "All text and graphics created by Sciagen (work made for hire); no third-party images, "
                   "endorsers, or testimonials used"],
        ["Privacy", "This material collects no personal data"],
        ["Market", "United States only; US state requirements reviewed by Legal - no state-specific "
                   "disclosure applies to HCP detail aids"],
        ["Key messages", "KM-1 indication (CL-NEU-001); KM-2 efficacy (CL-NEU-003/004); KM-3 safety fair "
                         "balance (CL-NEU-006); KM-4 dosing (CL-NEU-005) - approved wording used verbatim"],
        ["Campaign", "NEU-US-LAUNCH-2026; detail aid, then approved email, then HCP website; rep-delivered "
                     "from 11/2026 to approx. 4,500 US neurologists"],
        ["Metrics", "Reach, PI requests and rep-call follow-up tracked monthly; cost per HCP reached "
                    "reported quarterly"],
        ["Production", "Print: 11 x 8.5 in landscape, 100 lb gloss, perfect bound, 5,000 units; "
                       "digital PDF at 300 dpi; all links tested before release"],
        ["Audience testing", "Message test with 12 US neurologists (advisory board, 08/2026); feedback "
                             "incorporated"],
    ]], colWidths=[2.0 * inch, 7.6 * inch], style=TableStyle([
        ("FONT", (0, 0), (-1, -1), "Helvetica", 10), ("FONT", (0, 0), (0, -1), "Helvetica-Bold", 10),
        ("TEXTCOLOR", (0, 0), (-1, -1), CHARCOAL), ("GRID", (0, 0), (-1, -1), 0.5, SKY),
        ("VALIGN", (0, 0), (-1, -1), "TOP")]))]),
]

doc = SimpleDocTemplate(sys.argv[1], pagesize=landscape(letter), leftMargin=0.6 * inch,
                        rightMargin=0.6 * inch, topMargin=0.6 * inch, bottomMargin=0.8 * inch,
                        title="NEUROVIA Detail Aid (US HCP)", author="Sciagen Biopharmaceuticals, Inc.")
doc.build(story, onFirstPage=footer, onLaterPages=footer)
print("wrote", sys.argv[1])

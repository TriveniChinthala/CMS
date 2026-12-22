"""The content-group taxonomy used to classify promotional blocks."""

from __future__ import annotations

from enum import Enum


class Group(str, Enum):
    """Semantic content groups a block can be tagged with (~35)."""

    EFFICACY_CLAIM = "efficacy_claim"
    SAFETY_INFORMATION = "safety_information"
    INDICATION_STATEMENT = "indication_statement"
    DOSING_ADMINISTRATION = "dosing_administration"
    MECHANISM_OF_ACTION = "mechanism_of_action"
    COMPARATIVE_CLAIM = "comparative_claim"
    STATISTICAL_DATA = "statistical_data"
    CITATION_REFERENCE = "citation_reference"
    SUPERLATIVE_LANGUAGE = "superlative_language"
    HEADLINE_KEY_MESSAGE = "headline_key_message"
    BOXED_WARNING = "boxed_warning"
    TRADEMARK_BRAND = "trademark_brand"
    COPYRIGHT_NOTICE = "copyright_notice"
    DISCLAIMER = "disclaimer"
    FOOTER_METADATA = "footer_metadata"
    PATIENT_INSTRUCTION = "patient_instruction"
    TESTIMONIAL_ENDORSEMENT = "testimonial_endorsement"
    GRAPH_CHART_CAPTION = "graph_chart_caption"
    DRUG_INTERACTION = "drug_interaction"
    SPECIAL_POPULATION = "special_population"
    OFFLABEL_RISK_FLAG = "offlabel_risk_flag"

    # New groups for enhanced medical agent architecture
    PATIENT_POPULATION = "patient_population"
    CONTRAINDICATION = "contraindication"
    MOA_CLAIM = "moa_claim"
    VISUAL_MECHANISM = "visual_mechanism"
    CITATION = "citation"
    FOOTNOTE = "footnote"
    BIBLIOGRAPHY = "bibliography"
    GRAPH = "graph"
    TABLE = "table"
    CHART_LEGEND = "chart_legend"
    DISEASE_TERM = "disease_term"
    SPEAKER_SLIDE = "speaker_slide"
    DIGITAL_LINK = "digital_link"
    PATIENT_EDUCATION = "patient_education"

    # Legal compliance groups (used by the LEG-* agents)
    PRIVACY_DATA = "privacy_data"
    THIRD_PARTY_ASSET = "third_party_asset"
    CONTRACTUAL_REFERENCE = "contractual_reference"
    DIGITAL_COMPLIANCE = "digital_compliance"

    # Not classifier-produced: carries extracted style facts to the formatting check.
    STYLE_FORMATTING = "style_formatting"


# Checklist-derived definitions injected into the classifier prompt so the LLM
# applies consistent labels.
GROUP_DESCRIPTIONS: dict[Group, str] = {
    Group.EFFICACY_CLAIM: "Statements that say or imply the product provides a clinical benefit. This includes outcome, endpoint, symptom, response, survival, biomarker, or disease-control claims that Medical must verify against the approved label, trial evidence, studied population, timeframe, and statistics.\n",
    Group.SAFETY_INFORMATION: "Content that communicates product risks or safety balance. Classify adverse events, contraindications, warnings, precautions, tolerability statements, ISI, and serious risk language here when reviewers need to confirm the safety information is complete, accurate, prominent, and not minimized.\n",
    Group.INDICATION_STATEMENT: "Content describing what the product is approved or intended to treat and in whom. This group covers disease, population, line of therapy, geography, and clinical-use statements that Regulatory must compare to the exact approved indication and off-label boundaries.\n",
    Group.DOSING_ADMINISTRATION: "Content telling an HCP or patient how the product is used. Assign this group to dose amount, route, frequency, loading or maintenance schedule, titration, infusion timing, administration conditions, or dose-adjustment statements that must match the approved label.\n",
    Group.MECHANISM_OF_ACTION: "Content explaining how the product works biologically or pharmacologically. Use this for pathway language, MOA visuals, pharmacology explanations, or mechanism comparisons when Medical must confirm the explanation is supported and not speculative.\n",
    Group.COMPARATIVE_CLAIM: "Content that positions the product against another treatment, placebo, standard of care, or alternative. This includes direct and implied comparisons of efficacy, safety, dosing, convenience, value, or cost that require fair, like-for-like supporting evidence.\n",
    Group.STATISTICAL_DATA: "Content whose meaning depends on clinical or safety numbers. Use this for percentages, sample sizes, p-values, confidence intervals, endpoints, timepoints, subgroup results, incidence rates, and risk measures that must be checked for accuracy, context, and non-misleading presentation.\n",
    Group.CITATION_REFERENCE: "Content that points to the evidence behind a claim. Classify study IDs, PMIDs, journal references, footnotes, label citations, reference numbers, and source identifiers here so reviewers can confirm the source is retrievable and actually supports the nearby claim.\n",
    Group.SUPERLATIVE_LANGUAGE: "Promotional wording that intensifies or guarantees a claim. Use this for terms such as first, only, leading, superior, proven, cures, safe, no side effects, or works for everyone when Legal, Medical, or Regulatory must assess whether the wording is misleading or supportable.\n",
    Group.HEADLINE_KEY_MESSAGE: "Prominent language designed to shape the reader's main takeaway. This includes headlines, taglines, callouts, hero claims, and emphasized messages whose net impression may overstate benefit, imply superiority, broaden use, or make risk information seem less important.\n",
    Group.BOXED_WARNING: "Content containing or referring to the product's highest-level warnings. Use this for boxed warning, black box warning, serious risk, contraindication, or mandatory warning language that must appear clearly and with sufficient prominence when benefits are discussed.\n",
    Group.TRADEMARK_BRAND: "Content involving protected brand identity. Assign product names, brand names, logos, trademark symbols, competitor marks, and trade dress here when Legal must verify proper marking, ownership, attribution, and permission to use the asset.\n",
    Group.COPYRIGHT_NOTICE: "Content involving ownership or reuse of protected creative material. Use this for copyright notices, third-party images, reproduced graphs or tables, licensed content, attribution language, and permission-dependent material that Legal must clear.\n",
    Group.DISCLAIMER: "Content that qualifies, limits, or contextualizes claims or liability. This includes PI/ISI references, consult-your-physician statements, not-medical-advice language, evidence limitations, results-may-vary language, and other disclaimers whose placement, readability, and sufficiency matter.\n",
    Group.FOOTER_METADATA: "Administrative and lifecycle information for the promotional material. Use this for material codes, tracking numbers, version, preparation date, review or expiry date, audience, market, approval status, and MLR system identifiers required for process, filing, or audit control.\n",
    Group.PATIENT_INSTRUCTION: "Patient-facing guidance about what the patient should do or understand. This includes adherence instructions, warning symptoms, when to contact a doctor, ask-your-doctor language, and self-care guidance that must be plain, accurate, and not presented as medical advice.\n",
    Group.TESTIMONIAL_ENDORSEMENT: "Content based on a person or organization endorsing, describing, or implying experience with the product. Use this for patient stories, HCP or KOL quotes, speaker claims, influencer content, case studies, and user-generated content requiring consent, disclosure, typicality, and substantiation review.\n",
    Group.GRAPH_CHART_CAPTION: "Text that explains or labels a visual data display. Classify chart titles, graph captions, axes, legends, table headers, figure notes, endpoint labels, denominators, and visual data explanations here when reviewers must check whether the visual presentation is complete and non-misleading.\n",
    Group.DRUG_INTERACTION: "Content about how the product interacts with other medicines, foods, or substances. Use this when the material discusses CYP or transporter effects, contraindicated combinations, coadministration, monitoring, or dose adjustment that must reflect label interaction guidance.\n",
    Group.SPECIAL_POPULATION: "Content about use in a specific patient subgroup. This includes pediatric, elderly, pregnant, nursing, renal or hepatic impairment, comorbid, vulnerable, or subgroup populations where reviewers must confirm the claim stays within studied and approved limits.\n",
    Group.OFFLABEL_RISK_FLAG: "Content that may directly or indirectly suggest use outside approval. Apply this when a block implies an unapproved indication, population, dose, route, geography, disease scenario, pediatric or pregnancy use, or unsupported clinical setting that could create off-label promotion risk.\n",
    Group.PATIENT_POPULATION: "Content defining the patient cohort for whom the treatment is intended. This includes demographic characteristics, disease severity, line of therapy, biomarkers, comorbidities, age ranges, or inclusion/exclusion criteria that must align with the studied and approved population.\n",
    Group.CONTRAINDICATION: "Content explicitly stating when the product must not be used. This includes absolute contraindications, conditions where use is prohibited, specific patient groups who cannot receive the product, and situations requiring the product to be withheld for safety reasons.\n",
    Group.MOA_CLAIM: "Content explaining the biological or pharmacological mechanism by which the product works. This covers receptor binding, pathway modulation, cellular effects, pharmacodynamics, and mechanistic rationale that must be clinically supported and not speculative.\n",
    Group.VISUAL_MECHANISM: "Visual representations of biological or pharmacological mechanisms. This includes pathway diagrams, cellular interaction graphics, receptor binding illustrations, and MOA schematics that must accurately reflect established science.\n",
    Group.CITATION: "Inline references to supporting evidence. This includes numbered citations, author-year references, study identifiers, and inline source attributions that must be verifiable and accurately support adjacent claims.\n",
    Group.FOOTNOTE: "Supplementary clarifying information at the bottom of pages or sections. This includes explanatory notes, abbreviation definitions, data qualifications, and context that must be complete and not used to hide material information.\n",
    Group.BIBLIOGRAPHY: "Comprehensive reference lists providing full source details. This includes complete citations with authors, titles, journals, dates, DOIs, and other bibliographic information that must be accurate and retrievable.\n",
    Group.GRAPH: "Visual data displays using axes and plotted values. This includes line graphs, bar charts, scatter plots, and survival curves that must have complete labels, scales, error indicators, and non-misleading presentation.\n",
    Group.TABLE: "Structured data presented in rows and columns. This includes efficacy tables, safety summaries, demographic tables, and comparative data that must have complete headers, denominators, footnotes, and all relevant arms or outcomes.\n",
    Group.CHART_LEGEND: "Explanatory keys for visual data elements. This includes color coding, symbol definitions, line style meanings, and categorical labels that must be complete, clear, and accurately match the visual elements.\n",
    Group.DISEASE_TERM: "Medical terminology describing conditions, diagnoses, or disease states. This includes disease names, staging classifications, severity descriptors, and clinical terminology that must match approved nomenclature and not broaden indication scope.\n",
    Group.SPEAKER_SLIDE: "Content designed for oral presentation by speakers or representatives. This includes slide text, speaker notes, and presentation materials that must remain consistent with source data and not misrepresent published findings.\n",
    Group.DIGITAL_LINK: "Interactive elements directing users to additional content. This includes URLs, QR codes, click-through links, and digital navigation that must ensure balanced information access, particularly ISI availability when efficacy is presented.\n",
    Group.PATIENT_EDUCATION: "Content teaching patients about their condition or treatment. This includes plain-language explanations, self-care guidance, symptom monitoring, and adherence support that must be accurate, appropriate for the audience, and avoid acting as medical advice.\n",
    Group.PRIVACY_DATA: "Content that collects, uses, or describes personal or health data. This includes sign-up and contact forms, data-use and consent statements, privacy notices, opt-in/opt-out language, and HIPAA/GDPR references that Legal must check for required privacy disclosures.\n",
    Group.THIRD_PARTY_ASSET: "Material owned by someone other than the brand. This includes stock photos, licensed illustrations, reproduced or adapted charts and figures, third-party logos or trademarks, and credit or attribution lines that Legal must confirm are authorized and properly attributed.\n",
    Group.CONTRACTUAL_REFERENCE: "Content that relies on or refers to an agreement or entitlement. This includes licensing and co-promotion statements, partner or alliance attributions, terms and conditions, savings-program eligibility terms, and 'used under license' language that must match the underlying agreement.\n",
    Group.DIGITAL_COMPLIANCE: "Compliance elements specific to digital channels. This includes cookie and tracking notices, unsubscribe and email-preference links, website terms of use, accessibility statements, and digital record or retention notices required for web, email, and app materials.\n",
}

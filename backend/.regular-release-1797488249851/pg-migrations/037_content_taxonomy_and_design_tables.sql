-- Standard Template system, part 1: content taxonomy + design/brand tables.
--
-- "content_subtypes" from the spec IS content_taxonomy (001_baseline.sql) —
-- already has type_code/type_label/description/category/display_order/
-- is_active/is_standard/content_type_flag, already has a public read route
-- (routes/content-types.ts) and an admin CRUD route
-- (routes/admin/reference/content-types.ts) and admin page
-- (pages/admin/content-types.tsx). No new table needed; this migration only
-- seeds it with the 33 real subtypes from
-- docs/reference/Commercial-Content-Taxonomy-for-Life-Sciences.xlsx (the
-- source lists 33, not the 32 originally estimated — it has an extra
-- Reference subtype, "Instructions for Use", the source doesn't call out).
-- "doc_type" (Material/Reference/Component/Template) is stored in category.
--
-- design_templates / design_instances / brand_design_guidelines are new,
-- tenant-scoped tables (added to TENANT_SCOPED_TABLES in tenantDb.ts).
-- design_template_zones deliberately has NO tenant_id of its own — it's
-- always reached through a tenant-checked design_templates row (template_id
-- FK), same non-scoped-child pattern as e.g. claim_pi_sections; every query
-- against it must first verify template ownership at the service layer
-- (see services/designTemplates.ts) since tenantDb has no column to scope on.

INSERT INTO content_taxonomy (tenant_id, type_code, type_label, description, category, display_order, is_standard)
SELECT t.id, c.code, c.label, c.description, c.category, c.sort_order, 1
FROM tenants t
CROSS JOIN (VALUES
  ('app', 'App', 'A software package created for mobile or desktop device. This could also be called Application, Application/Software, Mobile App, Mobile Apps, Mobile Devices and Apps, Screen Saver, Digital Program / e-Module, and Device Application.', 'Material', 1),
  ('article_reprint', 'Article/Reprint', 'An individually bound copy of an article in a publication or the carrier or folder that is used to contain the reprinted material. This could also be called Clinical Paper/Reprint, Journal Article, Publication, Reprints, Reprint Carrier, Reprint Folder, Reprint Material, Scientific Publication, and Publication Journal Reprint.', 'Material', 2),
  ('broadcast', 'Broadcast', 'Audio-visual materials created for distribution through television, radio, podcasts or other media. This could also be called Audio / Radio, Broadcast (TV / Radio), Podcast, and Radio.', 'Material', 3),
  ('brochure', 'Brochure', 'A booklet, brochure or an electronic document containing product information. This could also be called Sales Aid, Detail Aid, Leavepiece, Monograph, Flyer, Booklet, Leaflet, Flashcard, and Leave Piece.', 'Material', 4),
  ('digital_advertising', 'Digital Advertising', 'All digital advertising including web banners, paid search and search optimization. This could also be called Banner, Banner Ad, Search Engine, SEM/SEO, Search Engine Marketing, and Search Engine Marketing with Keywords.', 'Material', 5),
  ('electronic_detail_aid', 'Electronic Detail Aid', 'Interactive, dynamic HTML content created to be used through a CRM. This could also be called CLM Content, CLM presentation, Core Sales Aid / Visual Aid, Digital Sales Aid, iDetail Aid, Interactive Visual Aid, Self Detail Presentation, and Electronic Detail Aid/IVA.', 'Material', 6),
  ('email', 'Email', 'Electronic mail communication and attachments. Includes marketing automation email, Veeva approved email, templates, and fragments. This could also be called E-Mails, Emails, Fragments, Header, Mass Email, Newsletters, Rep triggered Email, Rep triggered letter, and VAE.', 'Material', 7),
  ('event_resources', 'Event Resources', 'All materials and resources created for events such as congresses, conventions, symposia, or sales meetings (internal and external). Resources includes booths, exhibition panels and layouts. This could also be called Booth panel, Booth, Convention Panel, Conference Booths, Congress Materials, Convention Material, Exhibit/Convention, Exhibit Stand Materials, Stage Panel, Stand, Event Item, Display Material, Invites, Agendas, and Posters.', 'Material', 8),
  ('mailing_letter', 'Mailing/Letter', 'Advertising or marketing announcements sent by mail. Includes content and envelope / wrappers. This could also be called Direct Mail, Mail, Mailings, Reply Card, and Letters.', 'Material', 9),
  ('print_advertising', 'Print Advertising', 'An advertisement created specifically to be placed in paid magazine or journal media. This could also be called Literature Advertising, Journal/Magazine Advertisement, Journal Ad, Advertorial, and Journal Advertising.', 'Material', 10),
  ('presentation', 'Presentation', 'Slide-based presentations typically in Microsoft PowerPoint or Google Slides format. May be published directly to a CRM, website, or used as a standalone presentation. This could also be called Multi Slide Document, Oral Presentation, Slide Deck, Slide Kit, Slides Content, and Presentations.', 'Material', 11),
  ('press_release', 'Press Release', 'Documents created for the news media. This could also be called Media, Media Release, PR Materials, Press Kit, Multi-Media Release, Public Relations.', 'Material', 12),
  ('promotional_aid', 'Promotional Aid', 'Customized items such as books, pens, or other paraphernalia, typically used as brand reminders. This could also be called Books, Pens, Brand Reminder, Gimmicks, Giveaway, Reminder Item, and Branding Elements.', 'Material', 13),
  ('social_media', 'Social Media', 'Digital media content (text, images, video, gifs) used on a social media platform. This could also be called Social Media Content and Social Post.', 'Material', 14),
  ('text_communication', 'Text Communication', 'Text that will be published through a communication channels such as SMS or Approved Chat or chatbots. This could also be called Electronic Messaging, Text Messages (SMS), Text, Modular Text, and Mobile Message.', 'Material', 15),
  ('video', 'Video', 'Audio visual content in a video format. This could also be called Video / Audio, CD/DVD, and Animation Video.', 'Material', 16),
  ('brand_guidelines', 'Brand Guidelines', 'Documents that outline a brand''s visual and verbal identity.', 'Material', 17),
  ('website', 'Website', 'All types of websites and portals that include text, graphics and hypertext links accessed with a web browser or by typing a unique address. Usually includes a home page and layers of supporting pages. This could also be called Web, Digitool, Wireframe / Schematic, Microsite, and Portals.', 'Material', 18),
  ('publication', 'Publication', 'A clinical or scientific study available in a publication. May include the full article and/or the abstract. This could also be called Clinical Articles, Clinical Guidelines, Clinical Material, Clinical Study, Clinical Study Report, Clinical Trial Report, Clinical Trials Report, Literature Reference, Abstract, Text, and Textbook.', 'Reference', 19),
  ('data_on_file', 'Data on File', 'Document containing information that is not in the public domain.', 'Reference', 20),
  ('labeling', 'Labeling', 'Prescription labeling documentation that identifies the contents of the drug and provides specific instructions and warnings regarding its administration, storage, and disposal. Includes Patient Information Leaflet (PIL), Package Insert, Patient Information, Prescribing information (PI), Medication Guides, and SMPCs', 'Reference', 21),
  ('government_authority_report', 'Government/Authority Report', 'Reports or guidelines issued by authorities.', 'Reference', 22),
  ('ref_website', 'Website', 'A website that is used for substantiation.', 'Reference', 23),
  ('monograph', 'Monograph', 'A detailed document created to explain the approved use of the drug and contains any other information that may be required related to the drug. This could also be called Product Monograph and Monograph/Dossier.', 'Reference', 24),
  ('instructions_for_use', 'Instructions for Use', 'IFU. Primarily for medical devices, instructions for use are information provided by the manufacturer to inform the user of a device''s intended purpose, proper use, and any precautions.', 'Reference', 25),
  ('important_safety_information', 'Important Safety Information', 'ISI. Important safety information will typically contain the name of the drug, approved uses for the drug, and the risks and side effects of the drug.', 'Reference', 26),
  ('graph', 'Graph', 'Data presented in a graphical format.', 'Component', 27),
  ('logo', 'Logo', 'Images, texts, shapes, or a combination of the three that depict the name and purpose of a brand, company or program.', 'Component', 28),
  ('photo', 'Photo', 'Photographs.', 'Component', 29),
  ('image', 'Image', 'A picture that is not a logo or photograph.', 'Component', 30),
  ('audio', 'Audio', 'A sound file, including music or voice recordings.', 'Component', 31),
  ('video_component', 'Video', 'A video file, including animations or live recordings.', 'Component', 32),
  ('template', 'Template', 'A template that is used to create final materials.', 'Template', 33)
) AS c(code, label, description, category, sort_order)
ON CONFLICT (tenant_id, type_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS design_templates (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id       integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name            text NOT NULL,
  subtype_code    text NOT NULL,
  page_width_mm   double precision NOT NULL DEFAULT 210,
  page_height_mm  double precision NOT NULL DEFAULT 297,
  page_count      integer NOT NULL DEFAULT 1,
  orientation     text NOT NULL DEFAULT 'portrait' CHECK (orientation IN ('portrait', 'landscape')),
  template_data   jsonb NOT NULL DEFAULT '{}'::jsonb,
  brand_id        integer REFERENCES brands(id) ON DELETE SET NULL,
  is_standard     integer NOT NULL DEFAULT 1 CHECK (is_standard IN (0, 1)),
  thumbnail_path  text,
  is_active       integer NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_by      integer REFERENCES users(id) ON DELETE SET NULL,
  version         integer NOT NULL DEFAULT 1,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Lets the standard-template seed (migration 038) use ON CONFLICT DO
  -- NOTHING to stay idempotent; a custom template a designer names the same
  -- as an existing one for the same subtype is the one realistic case this
  -- also protects against.
  UNIQUE (tenant_id, subtype_code, name)
);

CREATE INDEX IF NOT EXISTS idx_design_templates_tenant_subtype ON design_templates (tenant_id, subtype_code);
CREATE INDEX IF NOT EXISTS idx_design_templates_brand ON design_templates (tenant_id, brand_id);

CREATE TABLE IF NOT EXISTS design_template_zones (
  id              integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  template_id     integer NOT NULL REFERENCES design_templates(id) ON DELETE CASCADE,
  zone_name       text NOT NULL,
  zone_type       text NOT NULL,
  page_number     integer NOT NULL DEFAULT 1,
  x               double precision NOT NULL,
  y               double precision NOT NULL,
  width           double precision NOT NULL,
  height          double precision NOT NULL,
  is_editable     integer NOT NULL DEFAULT 1 CHECK (is_editable IN (0, 1)),
  is_required     integer NOT NULL DEFAULT 0 CHECK (is_required IN (0, 1)),
  constraints     jsonb NOT NULL DEFAULT '{}'::jsonb,
  default_content jsonb,
  help_text       text,
  mlr_checks      jsonb NOT NULL DEFAULT '[]'::jsonb,
  sort_order      integer NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_design_template_zones_template ON design_template_zones (template_id, page_number, sort_order);

CREATE TABLE IF NOT EXISTS design_instances (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id         integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  document_id       integer NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  template_id       integer NOT NULL REFERENCES design_templates(id),
  canvas_data       jsonb NOT NULL DEFAULT '[]'::jsonb,
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted')),
  version           integer NOT NULL DEFAULT 1,
  mlr_check_results jsonb NOT NULL DEFAULT '{}'::jsonb,
  last_saved_by     integer REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id)
);

CREATE INDEX IF NOT EXISTS idx_design_instances_tenant ON design_instances (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS brand_design_guidelines (
  id                     integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id              integer NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  brand_id               integer REFERENCES brands(id) ON DELETE CASCADE,
  primary_color          text NOT NULL DEFAULT '#0B2545',
  secondary_color        text NOT NULL DEFAULT '#13A89E',
  accent_color           text DEFAULT '#EE6C4D',
  background_color       text DEFAULT '#FFFFFF',
  text_color             text DEFAULT '#333333',
  approved_colors        jsonb NOT NULL DEFAULT '["#0B2545","#13A89E","#EE6C4D","#FFFFFF","#F5F5F5"]'::jsonb,
  primary_font           text NOT NULL DEFAULT 'Arial',
  secondary_font         text DEFAULT 'Georgia',
  approved_fonts         jsonb NOT NULL DEFAULT '["Arial","Georgia","Calibri"]'::jsonb,
  heading1_size          integer NOT NULL DEFAULT 36,
  heading2_size          integer NOT NULL DEFAULT 26,
  heading3_size          integer NOT NULL DEFAULT 22,
  body_size              integer NOT NULL DEFAULT 18,
  caption_size           integer NOT NULL DEFAULT 14,
  footnote_size          integer NOT NULL DEFAULT 12,
  logo_path              text,
  logo_width_mm          double precision NOT NULL DEFAULT 30,
  logo_position          text NOT NULL DEFAULT 'top-left' CHECK (logo_position IN ('top-left', 'top-right', 'top-center')),
  header_height_mm       double precision NOT NULL DEFAULT 20,
  footer_height_mm       double precision NOT NULL DEFAULT 15,
  safety_section_min_pct double precision NOT NULL DEFAULT 20,
  approval_code_position text NOT NULL DEFAULT 'footer-right',
  disclaimer_text        text,
  copyright_text         text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, brand_id)
);

-- Partial unique index: Postgres treats every NULL as distinct, so the table
-- UNIQUE(tenant_id, brand_id) constraint above does NOT stop a tenant from
-- getting more than one brand_id IS NULL "tenant-wide default" row. This
-- enforces the single-default invariant the app relies on.
CREATE UNIQUE INDEX IF NOT EXISTS idx_brand_design_guidelines_one_default
  ON brand_design_guidelines (tenant_id) WHERE brand_id IS NULL;

-- One tenant-wide default per existing tenant.
INSERT INTO brand_design_guidelines (tenant_id, brand_id)
SELECT t.id, NULL FROM tenants t
ON CONFLICT DO NOTHING;

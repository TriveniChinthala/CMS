-- Step 27 follow-up: replace the 17-type content_taxonomy with the new
-- 33-type DocType/SubType/Description structure (Material, Reference,
-- Component, Template). The shape of `content_taxonomy` is unchanged —
-- only the row contents are replaced. Tenant-managed customisations
-- (is_standard=0) are preserved.

-- 1. Drop existing FK references from documents to the standard rows we are
-- about to delete. Backfill (step 4) re-points every doc to a sensible
-- default in the new taxonomy.
UPDATE documents
   SET content_type_id = NULL
 WHERE content_type_id IN (SELECT id FROM content_taxonomy WHERE is_standard = 1);

-- 2. Wipe the prior standard rows. Tenant customisations (is_standard=0) stay.
DELETE FROM content_taxonomy WHERE is_standard = 1;

-- 3. Insert the new 33-row taxonomy for the live dev tenant (id=1).
-- New tenants get the same set via seedStep27ContentTaxonomy() at provision time.
INSERT INTO content_taxonomy (tenant_id, type_code, type_label, description, category, display_order, is_active, is_standard) VALUES
  -- Material (18)
  (1, 'app',                     'App',                     'A software package created for mobile or desktop device. Also called Application, Application/Software, Mobile App, Mobile Devices.', 'Material', 100, 1, 1),
  (1, 'article_reprint',         'Article/Reprint',         'An individually bound copy of an article in a publication or the carrier/folder used to contain the reprinted material. Also called Clinical Reprint.', 'Material', 110, 1, 1),
  (1, 'broadcast',               'Broadcast',               'Audio-visual materials created for distribution through television, radio, podcasts or other media. Also called Audio/Radio, Broadcast (TV/Radio).', 'Material', 120, 1, 1),
  (1, 'brochure',                'Brochure',                'A booklet, brochure or electronic document containing product information. Also called Sales Aid, Detail Aid, Leavepiece, Monograph, Flyer, Booklet.', 'Material', 130, 1, 1),
  (1, 'digital_advertising',     'Digital Advertising',     'All digital advertising including web banners, paid search and search engine optimization. Also called Banner, Banner Ad, SEM/SEO, Search.', 'Material', 140, 1, 1),
  (1, 'electronic_detail_aid',   'Electronic Detail Aid',   'Interactive, dynamic HTML content created to be used through a CRM. Also called CLM Content, CLM Presentation, Core Sales Aid / Visual Aid, Digital Detail Aid.', 'Material', 150, 1, 1),
  (1, 'email',                   'Email',                   'Electronic mail communication and attachments. Includes marketing automation email, approved emails, templates, and fragments. Also called E-mail.', 'Material', 160, 1, 1),
  (1, 'event_resources',         'Event Resources',         'Materials and resources created for events such as congresses, conventions, symposia, or sales meetings (internal and external). Includes booths.', 'Material', 170, 1, 1),
  (1, 'mailing_letter',          'Mailing/Letter',          'Advertising or marketing announcements sent by mail. Includes content and envelope/wrappers. Also called Direct Mail, Mailings, Reply Card.', 'Material', 180, 1, 1),
  (1, 'print_advertising',       'Print Advertising',       'An advertisement created specifically to be placed in paid magazine or journal media. Also called Literature Advertising, Journal/Magazine Ad.', 'Material', 190, 1, 1),
  (1, 'presentation',            'Presentation',            'Slide-based presentations typically in Microsoft PowerPoint or Google Slides format. May be published directly to a CRM, website, or used as a standalone deck.', 'Material', 200, 1, 1),
  (1, 'press_release',           'Press Release',           'Documents created for the news media. Also called Media Release, PR Materials, Press Kit, Multi-Media Release, Public Relations.', 'Material', 210, 1, 1),
  (1, 'promotional_aid',         'Promotional Aid',         'Customized items such as books, pens, or other paraphernalia, typically used as brand reminders. Also called Brand Reminder, Gimmicks, Giveaways.', 'Material', 220, 1, 1),
  (1, 'social_media',            'Social Media',            'Digital media content (text, images, video, gifs) used on a social media platform. Also called Social Media Content, Social Post.', 'Material', 230, 1, 1),
  (1, 'text_communication',      'Text Communication',      'Text published through communication channels such as SMS or Approved Chat/chatbots. Also called Electronic Messaging, Text Messaging.', 'Material', 240, 1, 1),
  (1, 'video',                   'Video',                   'Audio visual content in a video format. Also called Video/Audio, CD/DVD, Animation Video.', 'Material', 250, 1, 1),
  (1, 'brand_guidelines',        'Brand Guidelines',        'Documents that outline a brand''s visual and verbal identity.', 'Material', 260, 1, 1),
  (1, 'website',                 'Website',                 'All types of websites and portals that include text, graphics and hypertext links accessed with a web browser or unique address. Usually includes a homepage.', 'Material', 270, 1, 1),

  -- Reference (8)
  (1, 'publication',             'Publication',             'A clinical or scientific study available in a publication. May include the full article and/or the abstract. Also called Clinical Articles, Clinical Guidelines.', 'Reference', 300, 1, 1),
  (1, 'data_on_file',            'Data on File',            'Document containing information that is not in the public domain.', 'Reference', 310, 1, 1),
  (1, 'labeling',                'Labeling',                'Prescription labeling documentation that identifies the contents of the drug and provides instructions and warnings regarding administration, storage, and use.', 'Reference', 320, 1, 1),
  (1, 'government_authority_report', 'Government/Authority Report', 'Reports or guidelines issued by authorities.', 'Reference', 330, 1, 1),
  (1, 'website_reference',       'Website (Reference)',     'A website that is used for substantiation.', 'Reference', 340, 1, 1),
  (1, 'monograph',               'Monograph',               'A detailed document created to explain the approved use of the drug and any other required related information.', 'Reference', 350, 1, 1),
  (1, 'instructions_for_use',    'Instructions for Use',    'IFU. Primarily for medical devices — information provided by the manufacturer to inform the user of a device''s intended purpose and proper use.', 'Reference', 360, 1, 1),
  (1, 'important_safety_information', 'Important Safety Information', 'ISI. Important safety information containing the name of the drug, approved uses, and the risks and side effects of the drug.', 'Reference', 370, 1, 1),

  -- Component (6)
  (1, 'graph',                   'Graph',                   'Data presented in a graphical format.', 'Component', 400, 1, 1),
  (1, 'logo',                    'Logo',                    'Images, texts, shapes, or a combination of the three that depict the name and purpose of a brand, company or program.', 'Component', 410, 1, 1),
  (1, 'photo',                   'Photo',                   'Photographs.', 'Component', 420, 1, 1),
  (1, 'image',                   'Image',                   'A picture that is not a logo or photograph.', 'Component', 430, 1, 1),
  (1, 'audio',                   'Audio',                   'A sound file, including music or voice recordings.', 'Component', 440, 1, 1),
  (1, 'video_component',         'Video (Component)',       'A video file, including animations or live recordings.', 'Component', 450, 1, 1),

  -- Template (1)
  (1, 'template',                'Template',                'A template that is used to create final materials.', 'Template', 500, 1, 1);

-- 4. Backfill: re-point every NULL doc to the most common in-use type for the
-- demo dataset (Electronic Detail Aid). The old asset-type→type mapping
-- (VA→eDA, VL→mailing_letter, LB→brochure, PR→promotional_aid) all still
-- resolve to type_codes that exist in the new taxonomy, but doing the
-- per-doc data_json walk in SQL is awkward; for the dev seed all 16 docs
-- are EDAs anyway, so a single UPDATE matches the seed's resolveStep27CtId
-- behaviour exactly.
UPDATE documents
   SET content_type_id = (
     SELECT id FROM content_taxonomy
      WHERE tenant_id = documents.tenant_id
        AND type_code = 'electronic_detail_aid'
      LIMIT 1
   )
 WHERE content_type_id IS NULL
   AND tenant_id = 1;

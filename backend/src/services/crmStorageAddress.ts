// ---------------------------------------------------------------------------
// Storage addresses in an Approved Email.
//
// The rule of the Approved Email: every document a doctor can open is reached through the CMS preview link
// (https://<cms>/v/<token>). A storage address (an S3 / cloud bucket link) is unsigned or expires, carries no
// watermark, cannot be recalled and is never seen by the CMS, so it must not appear in what a doctor receives.
//
// This only finds such addresses in text the CMS is about to send (or has sent). It is a check, not a filter: nothing
// is rewritten.
//
// The one exception is the brand pictures of a themed email (logo, header image): they are copied to the tenant's
// bucket under `brand/` on purpose and loaded as images. A picture under a `brand/` folder is not reported.
// ---------------------------------------------------------------------------

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg)$/i;

/** Hosts that are object storage or a CDN in front of it. */
function isStorageHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    /(^|\.)amazonaws\.com$/.test(h) ||
    /(^|\.)s3[.-]/.test(h) ||
    h === "storage.googleapis.com" ||
    /(^|\.)storage\.googleapis\.com$/.test(h) ||
    /\.blob\.core\.windows\.net$/.test(h) ||
    /(^|\.)cloudfront\.net$/.test(h) ||
    /(^|\.)digitaloceanspaces\.com$/.test(h)
  );
}

/** A signed storage link carries its signature in the query, whatever its host is called. */
function isSignedStorageQuery(search: string): boolean {
  return /[?&](x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature)=/i.test(search);
}

/** A brand picture the CMS placed on purpose: an image under a `brand/` folder. */
function isBrandPicture(pathname: string): boolean {
  return /(^|\/)brand\//i.test(pathname) && IMAGE_EXT_RE.test(pathname);
}

/**
 * The storage addresses found in `text` (each once, in order of appearance). Brand pictures under a `brand/` folder
 * are not reported. Addresses on any other host (the CMS, a normal website) are not reported either.
 */
export function findStorageAddresses(text: string | null | undefined): string[] {
  if (!text) return [];
  const found: string[] = [];
  for (const raw of text.match(URL_RE) ?? []) {
    const candidate = raw.replace(/[.,;:!?]+$/, "");
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      continue;
    }
    const storage = isStorageHost(url.hostname) || isSignedStorageQuery(url.search);
    if (!storage || isBrandPicture(url.pathname)) continue;
    if (!found.includes(candidate)) found.push(candidate);
  }
  return found;
}

/** A short, readable list for a message: the host and the start of the path, at most `max` of them. */
export function describeStorageAddresses(addresses: string[], max = 3): string {
  const shown = addresses.slice(0, max).map((a) => {
    try {
      const u = new URL(a);
      const path = u.pathname.length > 24 ? `${u.pathname.slice(0, 24)}…` : u.pathname;
      return `${u.hostname}${path}`;
    } catch {
      return a.slice(0, 40);
    }
  });
  return shown.join(", ") + (addresses.length > max ? ` and ${addresses.length - max} more` : "");
}

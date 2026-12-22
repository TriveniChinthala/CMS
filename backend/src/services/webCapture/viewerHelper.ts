import fs from "node:fs";

// A saved page keeps the DOM as it was when captured, without the site's
// scripts. Four things then go wrong in the viewer, and this small style and
// script, added to every capture, fix them. The page content itself is untouched.
//
// 0. Scroll-reveal content (Elementor entrance animations, AOS, WOW.js,
//    ScrollReveal) is hidden until the site's script sees it scrolled into
//    view, so whatever it had not revealed yet stays hidden for good
//    (wockhardt.com: the hero banner and Media Coverage). The style shows it,
//    as scrolling would on the live site.
// 1. A gate the site shows first (HCP confirmation, cookie consent, pop-up) is
//    saved open and its buttons do nothing: the page behind stays covered,
//    scroll-locked and often `inert`. A click on such an overlay's button now
//    closes it the way the live site would. An overlay is a fixed element
//    covering at least half the viewport, or a fixed cookie/consent banner.
//    ponytail: a size and name heuristic, not per-site rules; add names to
//    `consent` if a site's banner is missed.
// 2. A link would load the LIVE site inside the viewer, where nothing shows it
//    is no longer the saved copy. Links to the same page (#section) scroll the
//    copy; any other link stays put and a short note shows its address.
// 3. The viewer draws annotations on its own layer over this frame
//    (AssetPreviewModal HtmlPagePlane). It needs the page's full size and
//    scroll position to keep marks on the content, and asks the page to
//    scroll while a tool holds the mouse. ponytail: window scrolling only;
//    a page that scrolls an inner box instead (smooth-scroll libraries) keeps
//    reporting 0, and marks there stay put while it scrolls.
//
// 4. `fitContent` (an email, shown whole in a frame that grows to its height): the height reported is the
//    content's own, not the document's scroll height. A scroll height is never less than the frame, so a
//    frame that once grew a little too tall (a zoom step rounding up, a picture that loaded late) would stay
//    tall, and since marks are stored as a fraction of the height they would slide down the email.
export function viewerHelper(pageUrl: string, opts: { fitContent?: boolean } = {}): string {
  // JSON in a <script>: escape "<" so the URL can never close the tag.
  const page = JSON.stringify(pageUrl).replace(/</g, "\\u003c");
  const fit = opts.fitContent === true;
  return `<!-- Sciagen CMS: shows scroll-reveal content, closes saved pop-ups on click, keeps links inside the saved copy and tells the viewer where the page is scrolled; not part of the captured page -->
<style>.elementor-invisible,.wow,[data-sr-id]{visibility:visible!important}[data-aos]:not(.aos-animate),[data-sr-id]{opacity:1!important;transform:none!important}</style>
<script>(function () {
  var page = ${page}.split("#")[0];
  var consent = /cookie|consent|gdpr|onetrust|didomi|cmp-|privacy-banner/i;
  function big(el) { var r = el.getBoundingClientRect(); return r.width * r.height >= innerWidth * innerHeight * 0.5; }
  function isOverlay(el) {
    var s = getComputedStyle(el);
    if (s.position !== "fixed" || s.display === "none" || s.visibility === "hidden" || s.opacity === "0") return false;
    return big(el) || consent.test(el.id + " " + el.getAttribute("class"));
  }
  function overlays() { return Array.prototype.filter.call(document.querySelectorAll("body *"), isOverlay); }
  function unlock() {
    if (overlays().some(big)) return;
    [document.documentElement, document.body].forEach(function (el) {
      if (/hidden|clip/.test(getComputedStyle(el).overflowY)) el.style.setProperty("overflow", "auto", "important");
    });
    Array.prototype.forEach.call(document.querySelectorAll("[inert]"), function (el) { el.removeAttribute("inert"); });
  }
  var note, noteTimer;
  function tell(text) {
    if (!note) {
      note = document.createElement("div");
      note.setAttribute("style", "position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:2147483647;max-width:90vw;padding:8px 14px;border-radius:6px;background:#1f2937;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3);overflow-wrap:anywhere");
      document.body.appendChild(note);
    }
    note.textContent = text;
    note.style.display = "block";
    clearTimeout(noteTimer);
    noteTimer = setTimeout(function () { note.style.display = "none"; }, 4000);
  }
  var queued = false;
  var fit = ${fit ? "true" : "false"};
  function contentHeight() {
    var b = document.body;
    if (!b) return document.documentElement.scrollHeight;
    var s = getComputedStyle(b);
    return Math.ceil(b.getBoundingClientRect().height + (parseFloat(s.marginTop) || 0) + (parseFloat(s.marginBottom) || 0));
  }
  function report() {
    queued = false;
    var d = document.documentElement;
    parent.postMessage({ type: "sciagen-capture-view", sx: scrollX, sy: scrollY, w: d.scrollWidth, h: fit ? contentHeight() : d.scrollHeight }, "*");
  }
  function schedule() { if (!queued) { queued = true; requestAnimationFrame(report); } }
  addEventListener("scroll", schedule, { passive: true });
  addEventListener("resize", schedule);
  addEventListener("load", schedule);
  if (window.ResizeObserver) new ResizeObserver(schedule).observe(document.documentElement);
  // The content itself (a picture loading changes the email's height without resizing the frame).
  if (fit && window.ResizeObserver) {
    var watchBody = function () { if (document.body) new ResizeObserver(schedule).observe(document.body); };
    if (document.body) watchBody(); else document.addEventListener("DOMContentLoaded", watchBody);
  }
  addEventListener("message", function (e) {
    var m = e.data;
    if (e.source !== parent || !m) return;
    if (m.type === "sciagen-scroll-by") scrollBy(+m.dx || 0, +m.dy || 0);
    if (m.type === "sciagen-scroll-to") {
      // nx/ny: a point as a fraction of the page, centred once the page has its full size.
      var go = function () {
        var d = document.documentElement;
        scrollTo((+m.nx || 0) * d.scrollWidth - innerWidth / 2, (+m.ny || 0) * d.scrollHeight - innerHeight / 2);
      };
      if (document.readyState === "complete") go(); else addEventListener("load", go);
    }
  });
  function start() {
    unlock();
    schedule();
    document.addEventListener("click", function (e) {
      var hit = e.target.closest && e.target.closest("a, button, [role=button], input[type=button], input[type=submit]");
      if (!hit) return;
      var box = overlays().filter(function (el) { return el.contains(hit) && el !== note; })[0];
      if (box) {
        e.preventDefault();
        e.stopPropagation();
        box.style.setProperty("display", "none", "important");
        overlays().forEach(function (el) { if (!el.textContent.trim()) el.style.setProperty("display", "none", "important"); });
        unlock();
        return;
      }
      var raw = hit.localName === "a" && (hit.getAttribute("href") || hit.getAttribute("xlink:href"));
      if (!raw) return;
      e.preventDefault();
      var href = new URL(raw, document.baseURI).href;
      if (/^javascript:/i.test(href)) return;
      var to = href.split("#"), id = to[1] && decodeURIComponent(to[1]);
      if (to[0] === page || raw.charAt(0) === "#") {
        var target = id && (document.getElementById(id) || document.getElementsByName(id)[0]);
        if (target) target.scrollIntoView(); else if (!id) scrollTo(0, 0);
        return;
      }
      tell("This is a saved copy of the page, so links do not open. Link: " + href);
    }, true);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();</script>`;
}

/** Adds viewerHelper(pageUrl) to a saved page (before its last </body>, else at the end); returns the new size in bytes. */
export async function addViewerHelper(filePath: string, pageUrl: string): Promise<number> {
  const html = await fs.promises.readFile(filePath, "utf8");
  const helper = viewerHelper(pageUrl);
  const at = html.toLowerCase().lastIndexOf("</body>");
  const out = at === -1 ? html + helper : html.slice(0, at) + helper + html.slice(at);
  await fs.promises.writeFile(filePath, out);
  return Buffer.byteLength(out);
}

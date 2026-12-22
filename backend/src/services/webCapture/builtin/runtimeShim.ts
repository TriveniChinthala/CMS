/**
 * The script that lets a saved 3D page run offline. Placed first in <head> of an interactive 3D page:
 * the scene's run-time files (models, textures, wasm) are served from `runtime` instead of the network, and the
 * still image preparePage put over a WebGL canvas gives way to the live canvas once the scene starts.
 */

/** JSON inside a <script>: "<" escaped so it can never end the element, U+2028/2029 so it stays one line of JavaScript. */
export const scriptJson = (v: unknown) =>
  JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

/**
 * <script> placed first in <head> of a 3D page: serves fetch(), XMLHttpRequest and HTMLImageElement/
 * HTMLSourceElement src from `runtime` (absolute URL -> data: URI, also matched by URL resolved against pageUrl),
 * and hides each [data-sciagen-still] image once page script gets a WebGL context. Anything
 * not in the map fails like an offline request. JSON in the script escapes "<" (same rule as viewerHelper).
 *
 * ponytail: Worker/importScripts, srcset and setAttribute("src") are not patched; the fixture and the sites tried
 * need none of them. Add them here when a real scene does.
 */
export function runtimeShim(pageUrl: string, runtime: Map<string, string>): string {
  return `<script>(function () {
  var page = ${scriptJson(pageUrl)}, files = ${scriptJson(Object.fromEntries(runtime))};
  // No CSP directive covers WebRTC: a peer connection could send STUN/UDP traffic anywhere. Known limit: a child frame (srcdoc) gets a fresh window this shim never ran in; closing that needs the viewer sandbox, not page JS.
  window.RTCPeerConnection = window.webkitRTCPeerConnection = window.RTCDataChannel = undefined;
  // Not in the saved file: a blob: URL that was never created fails like a request with no network, and touches none.
  var OFFLINE = "blob:null/00000000-0000-0000-0000-000000000000";
  function abs(u) { try { var a = new URL(String(u), page); a.hash = ""; return a.href; } catch (e) { return null; } }
  function saved(u) { var a = abs(u); return a !== null && Object.prototype.hasOwnProperty.call(files, a) ? files[a] : null; }
  function local(u) { return /^(data|blob):/i.test(String(u).trim()); }
  function serve(u) { return local(u) ? String(u) : saved(u) || OFFLINE; }

  var realFetch = window.fetch;
  window.fetch = function (input, init) {
    var u = input instanceof Request ? input.url : String(input);
    if (local(u)) return realFetch.apply(window, arguments);
    var d = saved(u);
    if (!d) return Promise.reject(new TypeError("Failed to fetch"));
    return realFetch.call(window, d, init || (input instanceof Request ? { method: input.method, headers: input.headers } : undefined));
  };
  // A Request made from a relative URL would be resolved against the viewer's address, not the page's.
  var RealRequest = window.Request;
  window.Request = function Request(input, init) {
    return new RealRequest(typeof input === "string" || input instanceof URL ? (local(input) ? String(input) : abs(input) || String(input)) : input, init);
  };
  window.Request.prototype = RealRequest.prototype;

  var open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = serve(url);
    return open.apply(this, args);
  };
  [HTMLImageElement, HTMLSourceElement].forEach(function (C) {
    var d = Object.getOwnPropertyDescriptor(C.prototype, "src");
    Object.defineProperty(C.prototype, "src", { configurable: true, enumerable: d.enumerable, get: d.get,
      set: function (u) { d.set.call(this, serve(u)); } });
  });

  // Two frames after page script gets a WebGL context on a canvas, that canvas shows instead of its still.
  var live = new WeakSet();
  var getContext = HTMLCanvasElement.prototype.getContext;
  function hide(el) { el.style.setProperty("display", "none", "important"); }
  function show(c, tries) {
    var n = c.getAttribute("data-sciagen-canvas");
    if (n) {
      c.style.visibility = "";
      document.querySelectorAll('[data-sciagen-still="' + CSS.escape(n) + '"]').forEach(hide);
    } else if (c.parentNode) {
      // A canvas the page made itself: the stills next to it, and the captured canvases they covered, give way to it.
      Array.prototype.forEach.call(c.parentNode.children, function (el) {
        if (el.hasAttribute("data-sciagen-still") || (el.hasAttribute("data-sciagen-canvas") && !live.has(el))) hide(el);
      });
    } else if (tries < 60) {
      requestAnimationFrame(function () { show(c, tries + 1); }); // not in the page yet
    }
  }
  HTMLCanvasElement.prototype.getContext = function (type) {
    var ctx = getContext.apply(this, arguments);
    if (ctx && /^(webgl2?|experimental-webgl)$/.test(type) && !live.has(this)) {
      live.add(this);
      var c = this;
      requestAnimationFrame(function () { requestAnimationFrame(function () { show(c, 0); }); });
    }
    return ctx;
  };
})();</script>`;
}

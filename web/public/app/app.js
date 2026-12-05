// /app download page: fills in size, date and SHA-256 from /apk.json.
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };

  var host = $("site-host");
  if (host) host.textContent = location.host;

  function mib(bytes) {
    return (bytes / 1048576).toFixed(1) + " MB";
  }

  function unavailable() {
    var dl = $("download");
    dl.classList.add("is-disabled");
    dl.removeAttribute("href");
    dl.setAttribute("aria-disabled", "true");
    $("download-label").textContent = "Not available";
    $("meta").classList.add("hidden");
    $("unavailable").classList.remove("hidden");
  }

  fetch("/apk.json", { cache: "no-cache" })
    .then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    })
    .then(function (info) {
      if (!info || typeof info.size !== "number" || typeof info.sha256 !== "string") throw new Error("bad apk.json");
      var parts = ["Android 10+", mib(info.size)];
      var d = new Date(info.builtAt);
      if (!isNaN(d.getTime())) {
        parts.push("updated " + d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }));
      }
      $("meta").textContent = parts.join(" · ");
      // Group the hash in 8-char blocks so it wraps cleanly on a phone.
      $("sha").textContent = info.sha256.toLowerCase().replace(/(.{8})(?!$)/g, "$1 ");
      $("hash").classList.remove("hidden");
    })
    .catch(unavailable);
})();

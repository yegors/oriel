// Shows the code from /p/NNNNNN so it can be typed into the app by hand.
(function () {
  var m = /^\/p\/(\d{6})\/?$/.exec(location.pathname);
  if (!m) return;
  var el = document.getElementById("code");
  var wrap = document.getElementById("manual");
  if (!el || !wrap) return;
  el.textContent = m[1].slice(0, 3) + " " + m[1].slice(3);
  wrap.hidden = false;
})();

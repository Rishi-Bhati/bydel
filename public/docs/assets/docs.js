// Bydel docs: small progressive enhancements. Every page works without this script.
//
// 1. On narrow screens the page list starts collapsed (it is open in the HTML, so it is usable without
//    JavaScript). The script tag sits right after the list, so this runs before the content paints.
// 2. Code blocks get a Copy button.
(function () {
  var nav = document.getElementById("docs-nav");
  var narrow = window.matchMedia ? window.matchMedia("(max-width: 860px)") : null;

  function syncNav() {
    if (!nav || !narrow) return;
    if (narrow.matches) nav.removeAttribute("open");
    else nav.setAttribute("open", "");
  }
  syncNav();
  if (narrow) {
    if (narrow.addEventListener) narrow.addEventListener("change", syncNav);
    else if (narrow.addListener) narrow.addListener(syncNav);
  }

  function addCopyButtons() {
    if (!navigator.clipboard || !navigator.clipboard.writeText) return;
    var blocks = document.querySelectorAll(".code-block");
    if (!blocks.length) return;
    var status = document.createElement("div");
    status.className = "visually-hidden";
    status.setAttribute("role", "status");
    document.body.appendChild(status);
    for (var i = 0; i < blocks.length; i++) {
      (function (block) {
        var code = block.querySelector("pre code");
        if (!code) return;
        var button = document.createElement("button");
        button.type = "button";
        button.className = "code-copy";
        button.textContent = "Copy";
        var timer = 0;
        button.addEventListener("click", function () {
          navigator.clipboard.writeText(code.textContent.replace(/\n$/, "")).then(
            function () { flash("Copied"); },
            function () { flash("Copy failed"); }
          );
        });
        function flash(label) {
          button.textContent = label;
          status.textContent = label === "Copied" ? "Code copied to the clipboard" : "Could not copy the code";
          clearTimeout(timer);
          timer = setTimeout(function () { button.textContent = "Copy"; }, 1600);
        }
        block.appendChild(button);
      })(blocks[i]);
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", addCopyButtons);
  else addCopyButtons();
})();

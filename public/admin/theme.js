// Applies the viewer's stored theme before the page paints, so there is no flash of the wrong theme.
// "auto" (or nothing stored) follows the system setting; see ui.js for the switch.
(function () {
  try {
    var t = localStorage.getItem("bydel-theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch (e) {
    /* storage blocked: follow the system */
  }
})();

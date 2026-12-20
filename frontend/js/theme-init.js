// Runs before the page is drawn, so it never flashes the wrong theme.
// The saved choice ("light" or "dark") wins; otherwise the system setting is followed.
(function () {
  var saved = null;
  try {
    saved = localStorage.getItem("audiobook.theme");
  } catch (e) {
    // storage blocked: follow the system
  }
  var system = window.matchMedia("(prefers-color-scheme: dark)");
  function apply() {
    var theme = saved === "light" || saved === "dark" ? saved : system.matches ? "dark" : "light";
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }
  apply();
  system.addEventListener("change", function () {
    if (saved !== "light" && saved !== "dark") apply();
  });
  window.__setTheme = function (theme) {
    saved = theme;
    try {
      localStorage.setItem("audiobook.theme", theme);
    } catch (e) {
      // not remembered, still applied
    }
    apply();
  };
})();

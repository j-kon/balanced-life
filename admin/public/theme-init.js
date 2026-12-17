(function () {
  try {
    var pref = localStorage.getItem("bl_admin_theme") || "system";
    var prefersDark =
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches;
    var resolved =
      pref === "dark" || (pref === "system" && prefersDark) ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", resolved);
    document.documentElement.style.colorScheme = resolved;
  } catch {
    // Ignore storage access errors in restricted browsing contexts.
  }
})();

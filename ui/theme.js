// Light or dark theme. Loaded in <head>, before the first paint, so the page never
// flashes the wrong colours. (Its own file: the Content-Security-Policy blocks inline scripts.)
(() => {
  const KEY = "typeorm-studio:theme";
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  let chosen = null; // "light" | "dark", or null to follow the system
  const read = () => { try { const v = JSON.parse(localStorage.getItem(KEY)); chosen = v === "light" || v === "dark" ? v : null; } catch { chosen = null; } };
  const systemTheme = () => (system.matches ? "dark" : "light");
  const current = () => chosen || systemTheme();
  const apply = () => {
    document.documentElement.dataset.theme = current();
    window.dispatchEvent(new Event("themechange"));
  };
  read();
  apply();
  system.addEventListener("change", apply);
  // another Studio tab changed it
  window.addEventListener("storage", (e) => { if (e.key === KEY || e.key === null) { read(); apply(); } });
  window.StudioTheme = {
    current,
    /** Switches theme. Going back to the system's own theme follows the system again. */
    toggle() {
      const next = current() === "dark" ? "light" : "dark";
      chosen = next === systemTheme() ? null : next;
      try { if (chosen) localStorage.setItem(KEY, JSON.stringify(chosen)); else localStorage.removeItem(KEY); } catch { /* storage unavailable */ }
      apply();
    },
  };
})();

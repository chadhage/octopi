(() => {
  const root = document.documentElement;
  const themeButton = document.querySelector("[data-theme-toggle]");
  const menuButton = document.querySelector("[data-menu-toggle]");
  const navigation = document.getElementById("primary-navigation");
  const navigationLinks = [...navigation.querySelectorAll("a")];
  const copyButton = document.querySelector("[data-copy-setup]");
  const copyLabel = document.querySelector("[data-copy-label]");
  const copyFeedback = document.getElementById("copy-feedback");
  let copyTimer;

  function describeTheme() {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    themeButton.setAttribute("aria-label", `Switch to ${next} theme`);
    themeButton.setAttribute("title", `Switch to ${next} theme`);
  }
  describeTheme();
  themeButton.addEventListener("click", () => {
    const next = root.dataset.theme === "dark" ? "light" : "dark";
    root.dataset.theme = next;
    const url = new URL(window.location.href);
    url.searchParams.set("clawpilotTheme", next);
    window.history.replaceState(null, "", url);
    describeTheme();
  });

  function setMenu(open) {
    navigation.dataset.open = String(open);
    menuButton.setAttribute("aria-expanded", String(open));
  }
  menuButton.addEventListener("click", () => setMenu(menuButton.getAttribute("aria-expanded") !== "true"));
  navigationLinks.forEach(link => link.addEventListener("click", () => setMenu(false)));
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && menuButton.getAttribute("aria-expanded") === "true") {
      setMenu(false);
      menuButton.focus();
    }
  });
  window.matchMedia("(min-width: 801px)").addEventListener("change", event => {
    if (event.matches) setMenu(false);
  });

  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        navigationLinks.forEach(link => {
          if (link.hash === `#${entry.target.id}`) link.setAttribute("aria-current", "location");
          else link.removeAttribute("aria-current");
        });
      }
    }, { rootMargin: "-15% 0px -65% 0px", threshold: 0 });
    document.querySelectorAll("main .section[id]").forEach(section => observer.observe(section));
  }

  copyButton.addEventListener("click", async () => {
    clearTimeout(copyTimer);
    copyButton.disabled = true;
    copyFeedback.textContent = "";
    try {
      await navigator.clipboard.writeText(document.getElementById("setup-commands").textContent.trim());
      copyLabel.textContent = "Copied";
      copyFeedback.textContent = "Setup commands copied. Review them before running.";
      copyTimer = setTimeout(() => { copyLabel.textContent = "Copy commands"; }, 3000);
    } catch (error) {
      copyLabel.textContent = "Copy commands";
      copyFeedback.textContent = "Clipboard access is unavailable. Select the commands above and copy them manually.";
      console.warn("Could not copy the Octopi setup commands.", error);
    } finally {
      copyButton.disabled = false;
    }
  });
})();

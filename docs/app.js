(function () {
  "use strict";

  var root = document.documentElement;
  var $ = function (id) { return document.getElementById(id); };
  var live = $("live");

  function announce(message) {
    live.textContent = "";
    window.setTimeout(function () { live.textContent = message; }, 30);
  }

  /* Theme */
  var themeToggle = $("theme-toggle");
  function syncTheme() {
    var light = root.getAttribute("data-theme") === "light";
    var label = light ? "Alternar para tema escuro" : "Alternar para tema claro";
    themeToggle.setAttribute("aria-label", label);
    themeToggle.setAttribute("title", label);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", light ? "#ffffff" : "#09090b");
  }
  themeToggle.addEventListener("click", function () {
    var next = root.getAttribute("data-theme") === "light" ? "dark" : "light";
    root.setAttribute("data-theme", next);
    try { localStorage.setItem("severance-docs-theme", next); } catch (e) {}
    syncTheme();
  });
  syncTheme();

  /* Mobile drawer */
  var menuBtn = $("menu-btn");
  var sidebar = $("sidebar");
  var backdrop = $("backdrop");
  var mobile = window.matchMedia("(max-width: 960px)");

  function setMenu(open, restoreFocus) {
    document.body.classList.toggle("menu-open", open);
    menuBtn.setAttribute("aria-expanded", String(open));
    menuBtn.setAttribute("aria-label", open ? "Fechar menu" : "Abrir menu");
    backdrop.hidden = !open;
    if (mobile.matches) sidebar.inert = !open;
    else sidebar.inert = false;
    if (open) {
      var first = sidebar.querySelector("a.active") || sidebar.querySelector("a");
      if (first) first.focus();
    } else if (restoreFocus) {
      menuBtn.focus();
    }
  }
  menuBtn.addEventListener("click", function () {
    setMenu(!document.body.classList.contains("menu-open"), true);
  });
  backdrop.addEventListener("click", function () { setMenu(false, true); });
  sidebar.addEventListener("click", function (event) {
    if (event.target.closest("a") && mobile.matches) setMenu(false, false);
  });
  mobile.addEventListener("change", function () { setMenu(false, false); });
  setMenu(false, false);

  document.addEventListener("keydown", function (event) {
    if (!document.body.classList.contains("menu-open")) return;
    if (event.key === "Escape") {
      setMenu(false, true);
    } else if (event.key === "Tab") {
      var links = Array.prototype.slice.call(sidebar.querySelectorAll("a")).filter(function (a) {
        return a.offsetParent !== null;
      });
      if (!links.length) return;
      var first = links[0], last = links[links.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first.focus();
      }
    }
  });

  /* Clipboard */
  function fallbackCopy(text) {
    var area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) {}
    document.body.removeChild(area);
    return ok ? Promise.resolve() : Promise.reject(new Error("copy failed"));
  }
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).catch(function () { return fallbackCopy(text); });
    }
    return fallbackCopy(text);
  }
  document.addEventListener("click", function (event) {
    var button = event.target.closest(".copy");
    if (!button) return;
    var code = button.closest(".codeblock").querySelector("code");
    var label = button.querySelector("span");
    copyText(code.textContent).then(function () {
      label.textContent = "Copiado";
      button.classList.add("copied");
      announce("Código copiado para a área de transferência.");
    }).catch(function () {
      label.textContent = "Falhou";
      announce("Não foi possível copiar o código.");
    }).then(function () {
      window.clearTimeout(button._timer);
      button._timer = window.setTimeout(function () {
        label.textContent = "Copiar";
        button.classList.remove("copied");
      }, 1600);
    });
  });

  /* Scrollspy */
  var sections = Array.prototype.slice.call(document.querySelectorAll(".doc-section"));
  var headings = Array.prototype.slice.call(document.querySelectorAll(".doc-section h2[id], .doc-section h3[id]"));
  var navLinks = Array.prototype.slice.call(sidebar.querySelectorAll("a"));
  var toc = $("toc-links");
  var currentSection = null;
  var currentHeading = null;

  function headingText(el) {
    var clone = el.cloneNode(true);
    var anchor = clone.querySelector(".anchor");
    if (anchor) anchor.remove();
    return clone.textContent.trim();
  }

  function renderToc(section) {
    toc.textContent = "";
    section.querySelectorAll("h2[id]").forEach(function (h) {
      if (h.classList.contains("section-title")) return;
      var a = document.createElement("a");
      a.href = "#" + h.id;
      a.textContent = headingText(h);
      toc.appendChild(a);
    });
  }

  function updateSpy() {
    var offset = 110;
    var activeSection = sections[0];
    sections.forEach(function (s) {
      if (s.getBoundingClientRect().top <= offset) activeSection = s;
    });
    var activeHeading = null;
    headings.forEach(function (h) {
      if (h.classList.contains("section-title")) return;
      if (h.closest(".doc-section") === activeSection && h.getBoundingClientRect().top <= offset) activeHeading = h;
    });
    if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) {
      activeSection = sections[sections.length - 1];
      var lastHeadings = activeSection.querySelectorAll("h2[id]:not(.section-title)");
      if (lastHeadings.length) activeHeading = lastHeadings[lastHeadings.length - 1];
    }
    var sectionChanged = currentSection !== activeSection;
    currentSection = activeSection;
    currentHeading = activeHeading;
    if (sectionChanged) renderToc(activeSection);

    navLinks.forEach(function (a) {
      var href = a.getAttribute("href");
      var group = a.closest(".nav-group");
      var inSection = group && group.querySelector(".nav-main").getAttribute("href") === "#" + activeSection.id;
      if (group) group.classList.toggle("open", !!inSection);
      var active = href === "#" + activeSection.id || (activeHeading && href === "#" + activeHeading.id);
      a.classList.toggle("active", !!active);
      if (active && (a.classList.contains("sub") || !activeHeading)) a.setAttribute("aria-current", "location");
      else a.removeAttribute("aria-current");
    });
    Array.prototype.forEach.call(toc.querySelectorAll("a"), function (a) {
      a.classList.toggle("active", !!activeHeading && a.getAttribute("href") === "#" + activeHeading.id);
    });

    if (sectionChanged) {
      var activeMain = sidebar.querySelector(".nav-main.active");
      if (activeMain) {
        var sr = sidebar.getBoundingClientRect();
        var ar = activeMain.getBoundingClientRect();
        if (ar.top < sr.top + 20 || ar.bottom > sr.bottom - 80) {
          sidebar.scrollTop += ar.top - sr.top - 40;
        }
      }
    }
  }
  var ticking = false;
  window.addEventListener("scroll", function () {
    if (ticking) return;
    ticking = true;
    window.requestAnimationFrame(function () { updateSpy(); ticking = false; });
  }, { passive: true });
  window.addEventListener("resize", updateSpy);
  updateSpy();

  /* Search */
  function normalize(text) {
    return text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }

  var index = [];
  sections.forEach(function (section) {
    var sectionTitle = section.getAttribute("data-title");
    var entry = { id: section.id, title: sectionTitle, section: sectionTitle, text: "", command: false };
    index.push(entry);
    Array.prototype.forEach.call(section.children, function (child) {
      if (/^H[23]$/.test(child.tagName) && child.id && !child.classList.contains("section-title")) {
        entry = {
          id: child.id,
          title: headingText(child),
          section: sectionTitle,
          text: "",
          command: child.id.indexOf("cli-") === 0
        };
        index.push(entry);
      } else if (child.classList.contains("hero")) {
        entry.text += " " + child.querySelector(".hero-lead").textContent;
      } else {
        entry.text += " " + child.textContent;
      }
    });
  });
  index.forEach(function (e) {
    e.text = e.text.replace(/\s+/g, " ").trim();
    e.nTitle = normalize(e.title);
    e.nText = normalize(e.text + " " + e.section);
  });

  var dialog = $("search-dialog");
  var input = $("search-input");
  var results = $("search-results");
  var selected = 0;
  var matches = [];
  var lastFocus = null;

  if (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) {
    $("search-kbd").textContent = "⌘ K";
  }

  function search(query) {
    var q = normalize(query.trim());
    if (!q) {
      return index.filter(function (e) {
        return ["instalacao", "simulador", "cli-run", "cli-verify", "configuracao", "guards-tabela"].indexOf(e.id) !== -1;
      });
    }
    var terms = q.split(/\s+/);
    return index.map(function (e) {
      var score = 0;
      for (var i = 0; i < terms.length; i++) {
        var t = terms[i];
        var inTitle = e.nTitle.indexOf(t) !== -1;
        var inText = e.nText.indexOf(t) !== -1;
        if (!inTitle && !inText) return null;
        score += inTitle ? 12 : 2;
      }
      if (e.nTitle === q) score += 60;
      else if (e.nTitle.indexOf(q) !== -1) score += 25;
      if (e.command && (e.nTitle === "sev " + q || e.nTitle === q)) score += 50;
      if (e.command) score += 2;
      return { e: e, score: score };
    }).filter(Boolean).sort(function (a, b) { return b.score - a.score; })
      .slice(0, 12).map(function (r) { return r.e; });
  }

  function snippet(e, query) {
    var text = e.text;
    var q = normalize(query.trim().split(/\s+/)[0] || "");
    var pos = q ? normalize(text).indexOf(q) : -1;
    var start = Math.max(0, pos - 45);
    var out = text.slice(start, start + 150);
    return (start > 0 ? "…" : "") + out + (start + 150 < text.length ? "…" : "");
  }

  function renderSearch() {
    var query = input.value;
    matches = search(query);
    selected = 0;
    results.textContent = "";
    if (!matches.length) {
      var empty = document.createElement("p");
      empty.className = "search-empty";
      empty.textContent = "Nenhum resultado para “" + query.trim() + "”.";
      results.appendChild(empty);
      input.removeAttribute("aria-activedescendant");
      return;
    }
    matches.forEach(function (e, i) {
      var a = document.createElement("a");
      a.href = "#" + e.id;
      a.id = "search-result-" + i;
      a.className = "search-result";
      a.setAttribute("role", "option");
      var meta = document.createElement("span");
      meta.className = "search-meta";
      meta.textContent = e.command ? "CLI · " + e.section : e.section;
      var title = document.createElement("strong");
      title.textContent = e.title;
      var desc = document.createElement("span");
      desc.className = "search-snippet";
      desc.textContent = snippet(e, query);
      a.appendChild(meta);
      a.appendChild(title);
      a.appendChild(desc);
      a.addEventListener("click", function (event) {
        event.preventDefault();
        go(e.id);
      });
      a.addEventListener("mousemove", function () {
        if (selected !== i) { selected = i; markSelected(false); }
      });
      results.appendChild(a);
    });
    markSelected(false);
  }

  function markSelected(scroll) {
    Array.prototype.forEach.call(results.children, function (el, i) {
      el.classList.toggle("selected", i === selected);
      el.setAttribute("aria-selected", String(i === selected));
      if (i === selected) {
        input.setAttribute("aria-activedescendant", el.id);
        if (scroll) el.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function openSearch() {
    if (dialog.open) { input.focus(); return; }
    lastFocus = document.activeElement;
    if (document.body.classList.contains("menu-open")) setMenu(false, false);
    dialog.showModal();
    input.value = "";
    renderSearch();
    input.focus();
  }
  function closeSearch(restore) {
    if (!dialog.open) return;
    dialog.close();
    if (restore !== false && lastFocus && lastFocus.focus) lastFocus.focus();
  }
  function go(id) {
    closeSearch(false);
    var target = $(id);
    if (!target) return;
    history.pushState(null, "", "#" + id);
    target.scrollIntoView({ behavior: "auto", block: "start" });
    if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
    target.focus({ preventScroll: true });
    target.classList.remove("flash");
    void target.offsetWidth;
    target.classList.add("flash");
    updateSpy();
  }

  $("search-open").addEventListener("click", openSearch);
  $("search-close").addEventListener("click", function () { closeSearch(); });
  dialog.addEventListener("click", function (event) {
    if (event.target === dialog) closeSearch();
  });
  input.addEventListener("input", renderSearch);
  input.addEventListener("keydown", function (event) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!matches.length) return;
      selected = (selected + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
      markSelected(true);
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (matches[selected]) go(matches[selected].id);
    }
  });
  document.addEventListener("keydown", function (event) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (dialog.open) closeSearch(); else openSearch();
    } else if (event.key === "/" && !dialog.open) {
      var tag = (event.target.tagName || "").toLowerCase();
      if (tag !== "input" && tag !== "textarea" && tag !== "select" && !event.target.isContentEditable) {
        event.preventDefault();
        openSearch();
      }
    }
  });

  /* Simulator */
  var scenarios = window.SEV_SCENARIOS;
  var tabs = Array.prototype.slice.call(document.querySelectorAll(".sim-tabs [role=tab]"));
  var scenarioKey = "simple";
  var stepIndex = 0;
  var timer = null;

  function stopPlay() {
    if (timer) window.clearInterval(timer);
    timer = null;
    $("sim-play").textContent = "Reproduzir";
  }

  function renderConfig() {
    var s = scenarios[scenarioKey];
    var wrap = $("sim-config-wrap");
    var holder = $("sim-config");
    holder.textContent = "";
    wrap.hidden = !s.config;
    if (!s.config) return;
    var block = document.querySelector(".sim-command").cloneNode(true);
    block.classList.remove("sim-command");
    block.querySelector(".code-head > span").textContent = "workflow.config.json";
    var code = block.querySelector("code");
    code.removeAttribute("id");
    code.textContent = JSON.stringify(s.config, null, 2);
    holder.appendChild(block);
  }

  function renderSim() {
    var s = scenarios[scenarioKey];
    var step = s.steps[stepIndex];
    $("sim-summary").textContent = s.summary;
    $("sim-command").textContent = s.command;
    $("sim-phase").textContent = step.phase;
    $("sim-title").textContent = step.title;
    $("sim-input").textContent = step.input;
    $("sim-action").textContent = step.action;
    var status = $("sim-status");
    status.textContent = step.label;
    status.className = "status " + step.status;
    $("sim-evidence-label").textContent = step.evidenceLabel;
    $("sim-evidence").textContent = step.evidence;

    var artifacts = $("sim-artifacts");
    artifacts.textContent = "";
    if (!step.artifacts.length) {
      var none = document.createElement("span");
      none.className = "muted";
      none.textContent = "Nenhum artefato novo nesta etapa.";
      artifacts.appendChild(none);
    }
    step.artifacts.forEach(function (path) {
      var c = document.createElement("code");
      c.textContent = path;
      artifacts.appendChild(c);
    });

    var list = $("sim-steps");
    list.textContent = "";
    s.steps.forEach(function (st, i) {
      var li = document.createElement("li");
      var b = document.createElement("button");
      b.type = "button";
      b.className = (i === stepIndex ? "current " : "") + (i < stepIndex ? "done " : "") + st.status;
      if (i === stepIndex) b.setAttribute("aria-current", "step");
      var n = document.createElement("span");
      n.textContent = String(i + 1);
      var t = document.createElement("span");
      t.textContent = st.phase;
      b.appendChild(n);
      b.appendChild(t);
      b.title = st.title;
      b.addEventListener("click", function () {
        stopPlay();
        stepIndex = i;
        renderSim();
        var current = list.querySelector(".current");
        if (current) current.focus();
      });
      li.appendChild(b);
      list.appendChild(li);
    });

    var last = stepIndex === s.steps.length - 1;
    $("sim-prev").disabled = stepIndex === 0;
    $("sim-next").disabled = last;
    $("sim-counter").textContent = (stepIndex + 1) + " / " + s.steps.length;
    var final = $("sim-final");
    final.hidden = !last;
    final.textContent = "";
    if (last) {
      var title = document.createElement("strong");
      title.textContent = "Veredito final: " + s.final.title;
      var p = document.createElement("p");
      p.textContent = s.final.text;
      final.appendChild(title);
      final.appendChild(p);
    }
  }

  function selectScenario(key, focus) {
    stopPlay();
    scenarioKey = key;
    stepIndex = 0;
    tabs.forEach(function (tab) {
      var active = tab.getAttribute("data-scenario") === key;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active) {
        $("sim-panel").setAttribute("aria-labelledby", tab.id);
        if (focus) tab.focus();
      }
    });
    renderConfig();
    renderSim();
  }

  tabs.forEach(function (tab, i) {
    tab.addEventListener("click", function () { selectScenario(tab.getAttribute("data-scenario"), false); });
    tab.addEventListener("keydown", function (event) {
      var next = null;
      if (event.key === "ArrowRight") next = (i + 1) % tabs.length;
      if (event.key === "ArrowLeft") next = (i - 1 + tabs.length) % tabs.length;
      if (event.key === "Home") next = 0;
      if (event.key === "End") next = tabs.length - 1;
      if (next !== null) {
        event.preventDefault();
        selectScenario(tabs[next].getAttribute("data-scenario"), true);
      }
    });
  });

  $("sim-prev").addEventListener("click", function () {
    stopPlay();
    if (stepIndex > 0) stepIndex--;
    renderSim();
  });
  $("sim-next").addEventListener("click", function () {
    stopPlay();
    if (stepIndex < scenarios[scenarioKey].steps.length - 1) stepIndex++;
    renderSim();
  });
  $("sim-reset").addEventListener("click", function () {
    stopPlay();
    stepIndex = 0;
    renderSim();
  });
  $("sim-play").addEventListener("click", function () {
    if (timer) { stopPlay(); return; }
    if (stepIndex === scenarios[scenarioKey].steps.length - 1) {
      stepIndex = 0;
      renderSim();
    }
    $("sim-play").textContent = "Pausar";
    timer = window.setInterval(function () {
      if (stepIndex < scenarios[scenarioKey].steps.length - 1) {
        stepIndex++;
        renderSim();
      }
      if (stepIndex === scenarios[scenarioKey].steps.length - 1) stopPlay();
    }, 2800);
  });

  selectScenario("simple", false);
})();

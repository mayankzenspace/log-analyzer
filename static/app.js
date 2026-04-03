(() => {
  const $ = (sel) => document.querySelector(sel);
  const STORAGE_KEY = "log_intel_instances_v1";
  const API_BASE = (typeof window !== "undefined" && window.__API_BASE__) || "";
  function apiUrl(path) {
    const p = path.startsWith("/") ? path : `/${path}`;
    const base = String(API_BASE).replace(/\/$/, "");
    return `${base}${p}`;
  }

  const charts = { timeline: null, levels: null, sources: null, segments: null };

  const levelColors = {
    TRACE: "#94a3b8",
    DEBUG: "#64748b",
    INFO: "#38bdf8",
    NOTICE: "#22d3ee",
    WARN: "#fbbf24",
    WARNING: "#fbbf24",
    ERROR: "#fb7185",
    CRITICAL: "#f472b6",
    UNKNOWN: "#a78bfa",
    NEUTRAL: "#94a3b8",
    OTHER: "#818cf8",
  };

  const VALID_TEMPLATES = new Set(["auto", "jsonl", "access", "syslog", "plain"]);

  const TEMPLATE_HINTS = {
    auto: "Best for mixed pipelines. Re-analyzes uploads when you change template if a file is already loaded in this tab.",
    jsonl: "Optimizes for newline-delimited JSON; non-JSON lines fall back to plain text heuristics.",
    access: "Prioritizes combined / nginx-style access lines, then plain text.",
    syslog: "Optimizes for syslog-style prefixes and free-text timestamps (same path as generic text fallback).",
    plain: "Ignores JSON object and access-log patterns — useful when braces or IP tokens would confuse parsing.",
  };

  /** @type {{ instances: Array<{ id: string, label: string, template: string, intel: object | null }>, activeId: string | null, _files: Record<string, File> }} */
  const state = {
    instances: [],
    activeId: null,
    _files: {},
  };

  function uid() {
    return crypto.randomUUID ? crypto.randomUUID() : `t-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function deepClone(o) {
    return JSON.parse(JSON.stringify(o));
  }

  function getActive() {
    return state.instances.find((i) => i.id === state.activeId) || null;
  }

  function persist() {
    try {
      const payload = {
        activeId: state.activeId,
        instances: state.instances.map(({ id, label, template, intel }) => ({
          id,
          label,
          template,
          intel,
        })),
      };
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      /* quota or private mode */
    }
  }

  function loadPersisted() {
    try {
      const raw = sessionStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const d = JSON.parse(raw);
      if (!Array.isArray(d.instances) || !d.instances.length) return false;
      state.instances = d.instances.map((x) => ({
        id: x.id || uid(),
        label: x.label || "Instance",
        template: VALID_TEMPLATES.has(x.template) ? x.template : "auto",
        intel: x.intel || null,
      }));
      state.activeId = d.activeId && state.instances.some((i) => i.id === d.activeId) ? d.activeId : state.instances[0].id;
      state._files = {};
      return true;
    } catch {
      return false;
    }
  }

  function newInstance(label) {
    return { id: uid(), label, template: "auto", intel: null };
  }

  function ensureInitialState() {
    if (!loadPersisted()) {
      const first = newInstance("Log 1");
      state.instances = [first];
      state.activeId = first.id;
      state._files = {};
    }
  }

  function destroyChart(key) {
    if (charts[key]) {
      charts[key].destroy();
      charts[key] = null;
    }
  }

  function destroyAllCharts() {
    destroyChart("timeline");
    destroyChart("levels");
    destroyChart("sources");
    destroyChart("segments");
  }

  function chartDefaults() {
    Chart.defaults.color = "rgba(220,230,255,0.65)";
    Chart.defaults.borderColor = "rgba(120,160,255,0.15)";
    Chart.defaults.font.family = "'DM Sans', sans-serif";
  }

  function fmtPct(n) {
    return `${Math.round(n * 1000) / 10}%`;
  }

  function fmtTs(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
  }

  function showError(msg) {
    const el = $("#error-banner");
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function clearError() {
    $("#error-banner").classList.add("hidden");
  }

  function setLoading(on) {
    const inst = getActive();
    const hint = inst ? `${inst.label}: ` : "";
    $("#file-meta").textContent = on ? `${hint}reading and analyzing…` : $("#file-meta").textContent;
  }

  function updateTemplateHint() {
    const inst = getActive();
    const t = inst?.template || "auto";
    $("#template-hint").textContent = TEMPLATE_HINTS[t] || "";
    const sel = $("#template-select");
    if (sel && inst) sel.value = inst.template;
  }

  function renderTabs() {
    const strip = $("#tab-strip");
    strip.innerHTML = "";
    const canClose = state.instances.length > 1;

    state.instances.forEach((inst) => {
      const tab = document.createElement("div");
      tab.className = "tab";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", inst.id === state.activeId ? "true" : "false");
      tab.dataset.id = inst.id;

      const lab = document.createElement("span");
      lab.className = "tab-label";
      lab.textContent = inst.label;
      lab.title = "Double-click to rename";

      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab-close";
      close.innerHTML = "×";
      close.setAttribute("aria-label", `Close ${inst.label}`);
      close.disabled = !canClose;
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        closeInstance(inst.id);
      });

      tab.appendChild(lab);
      tab.appendChild(close);
      tab.addEventListener("click", () => activateTab(inst.id));
      lab.addEventListener("dblclick", (e) => {
        e.stopPropagation();
        renameInstance(inst.id);
      });
      strip.appendChild(tab);
    });

    updateTemplateHint();
  }

  function activateTab(id) {
    if (!state.instances.some((i) => i.id === id)) return;
    state.activeId = id;
    persist();
    renderTabs();
    refreshView();
  }

  function closeInstance(id) {
    if (state.instances.length <= 1) return;
    const idx = state.instances.findIndex((i) => i.id === id);
    if (idx < 0) return;
    state.instances.splice(idx, 1);
    delete state._files[id];
    if (state.activeId === id) {
      const fallback = state.instances[Math.max(0, idx - 1)] || state.instances[0];
      state.activeId = fallback.id;
    }
    persist();
    renderTabs();
    refreshView();
  }

  function renameInstance(id) {
    const inst = state.instances.find((i) => i.id === id);
    if (!inst) return;
    const next = window.prompt("Instance name", inst.label);
    if (next === null) return;
    const trimmed = next.trim();
    if (trimmed) inst.label = trimmed.slice(0, 64);
    persist();
    renderTabs();
    refreshView();
  }

  function addInstance() {
    const n = state.instances.length + 1;
    const inst = newInstance(`Log ${n}`);
    state.instances.push(inst);
    state.activeId = inst.id;
    persist();
    renderTabs();
    refreshView();
  }

  function clearDashboardView() {
    destroyAllCharts();
    $("#empty-state").classList.remove("hidden");
    $("#dashboard").classList.add("hidden");
    const inst = getActive();
    $("#file-meta").textContent = inst
      ? `${inst.label}: no log loaded — drop a file or load the sample for this instance only.`
      : "";
  }

  function refreshView() {
    clearError();
    const inst = getActive();
    if (!inst) {
      clearDashboardView();
      return;
    }
    updateTemplateHint();
    if (inst.intel) {
      applyIntelligence(inst.intel, { writeState: false });
    } else {
      clearDashboardView();
    }
  }

  function applyIntelligence(data, { writeState = true } = {}) {
    clearError();
    const inst = getActive();
    if (writeState && inst) {
      inst.intel = deepClone(data);
      persist();
    }

    const intel = data;
    const sum = intel.summary || {};
    $("#empty-state").classList.add("hidden");
    $("#dashboard").classList.remove("hidden");

    const total = sum.total_lines ?? 0;
    const withTs = sum.with_timestamp ?? 0;
    const cov = total ? withTs / total : 0;
    $("#kpi-total").textContent = total.toLocaleString();
    $("#kpi-ts-cov").textContent = fmtPct(cov);

    const tr = sum.time_range || {};
    $("#kpi-span").textContent =
      tr.start && tr.end ? `${fmtTs(tr.start)} → ${fmtTs(tr.end)}` : "No unified timeline";

    const pulse = (sum.pulse && sum.pulse.healthy_ratio) ?? 1;
    $("#kpi-pulse").textContent = fmtPct(pulse);
    $("#pulse-fill").style.width = `${Math.min(100, Math.max(0, pulse * 100))}%`;

    const fn = intel.filename_suggestion || "your log";
    const prefix = inst ? `${inst.label} · ` : "";
    const prof = intel.profile ? ` · template: ${intel.profile}` : "";
    $("#file-meta").textContent = `${prefix}Showing intelligence for ${fn}${prof}`;

    chartDefaults();

    const tl = intel.timeline || {};
    const labels = tl.labels || [];
    const datasets = (tl.datasets || []).map((ds) => ({
      ...ds,
      fill: true,
    }));

    destroyChart("timeline");
    const ctxTl = document.getElementById("chart-timeline");
    if (labels.length && datasets.length) {
      charts.timeline = new Chart(ctxTl, {
        type: "line",
        data: { labels, datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: "index", intersect: false },
          scales: {
            x: {
              stacked: true,
              ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 10 },
            },
            y: { stacked: true, beginAtZero: true },
          },
          plugins: { legend: { position: "bottom", labels: { boxWidth: 10 } } },
        },
      });
    }

    const ld = intel.levels_doughnut || {};
    const ldLabels = ld.labels || [];
    const ldData = ld.data || [];
    destroyChart("levels");
    const bg = ldLabels.map((l) => (levelColors[l] || "#94a3b8") + "cc");
    const border = ldLabels.map((l) => levelColors[l] || "#94a3b8");
    charts.levels = new Chart(document.getElementById("chart-levels"), {
      type: "doughnut",
      data: {
        labels: ldLabels,
        datasets: [
          {
            data: ldData,
            backgroundColor: bg,
            borderColor: border,
            borderWidth: 2,
            hoverOffset: 8,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: "bottom", labels: { boxWidth: 10 } } },
      },
    });

    const src = intel.sources_bar || {};
    const rowSrc = $("#row-sources");
    if (src.labels && src.labels.length) {
      rowSrc.classList.remove("hidden");
      destroyChart("sources");
      charts.sources = new Chart(document.getElementById("chart-sources"), {
        type: "bar",
        data: {
          labels: src.labels,
          datasets: [
            {
              label: "Events",
              data: src.data,
              backgroundColor: "rgba(125,211,252,0.45)",
              borderColor: "rgba(125,211,252,0.9)",
              borderWidth: 1,
              borderRadius: 8,
            },
          ],
        },
        options: {
          indexAxis: "y",
          responsive: true,
          maintainAspectRatio: false,
          scales: { x: { beginAtZero: true } },
          plugins: { legend: { display: false } },
        },
      });
    } else {
      rowSrc.classList.add("hidden");
      destroyChart("sources");
    }

    const seg = intel.line_index_histogram || {};
    const rowSeg = $("#row-segment");
    if (seg.data && seg.data.length && seg.data.some((n) => n > 0)) {
      rowSeg.classList.remove("hidden");
      destroyChart("segments");
      charts.segments = new Chart(document.getElementById("chart-segments"), {
        type: "bar",
        data: {
          labels: seg.labels,
          datasets: [
            {
              label: "Lines",
              data: seg.data,
              backgroundColor: "rgba(192,132,252,0.35)",
              borderColor: "rgba(192,132,252,0.85)",
              borderWidth: 1,
              borderRadius: 6,
            },
          ],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: { y: { beginAtZero: true } },
          plugins: { legend: { display: false } },
        },
      });
    } else {
      rowSeg.classList.add("hidden");
      destroyChart("segments");
    }

    const pl = $("#list-patterns");
    pl.innerHTML = "";
    (intel.top_messages || []).forEach((row) => {
      const li = document.createElement("li");
      li.innerHTML = `<span>${escapeHtml(row.text)}</span><span class="count">${row.count}×</span>`;
      pl.appendChild(li);
    });

    const tc = $("#token-cloud");
    tc.innerHTML = "";
    (intel.top_tokens || []).forEach((t) => {
      const s = document.createElement("span");
      s.className = "token";
      s.innerHTML = `<strong>${escapeHtml(t.word)}</strong> ${t.count}`;
      tc.appendChild(s);
    });

    const ef = $("#error-feed");
    ef.innerHTML = "";
    const errs = intel.errors_recent || [];
    if (!errs.length) {
      const p = document.createElement("p");
      p.className = "muted small";
      p.textContent = "No explicit ERROR / CRITICAL lines detected in this slice.";
      ef.appendChild(p);
    } else {
      errs.forEach((e) => {
        const div = document.createElement("div");
        div.className = "error-item";
        div.innerHTML = `<div class="meta">Line ${e.line ?? "—"} · ${e.time ? fmtTs(e.time) : "no time"} · ${e.level}</div><div>${escapeHtml(
          e.message || ""
        )}</div>`;
        ef.appendChild(div);
      });
    }

    const tb = $("#tail-table").querySelector("tbody");
    tb.innerHTML = "";
    (intel.tail_preview || []).forEach((r) => {
      const tr = document.createElement("tr");
      const lvl = (r.level || "—").toString();
      const cls =
        lvl.toUpperCase().startsWith("E") || lvl.toUpperCase() === "CRITICAL"
          ? "lvl-e"
          : lvl.toUpperCase().startsWith("W")
            ? "lvl-w"
            : lvl.toUpperCase().startsWith("I")
              ? "lvl-i"
              : "";
      tr.innerHTML = `<td>${r.line}</td><td>${r.timestamp ? fmtTs(r.timestamp) : "—"}</td><td class="lvl ${cls}">${escapeHtml(
        lvl
      )}</td><td>${escapeHtml(r.message)}</td>`;
      tb.appendChild(tr);
    });
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function activeProfile() {
    return getActive()?.template || "auto";
  }

  async function postFile(file) {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("profile", activeProfile());
    const res = await fetch(apiUrl("/api/analyze"), { method: "POST", body: fd });
    if (!res.ok) {
      const t = await res.text();
      throw new Error(t || res.statusText);
    }
    return res.json();
  }

  async function reanalyzeIfCachedFile() {
    const inst = getActive();
    if (!inst) return;
    const f = state._files[inst.id];
    if (!f) return;
    setLoading(true);
    clearError();
    try {
      const data = await postFile(f);
      inst.intel = deepClone(data);
      persist();
      applyIntelligence(data, { writeState: false });
    } catch (e) {
      showError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function loadSample() {
    const inst = getActive();
    setLoading(true);
    clearError();
    try {
      const p = encodeURIComponent(activeProfile());
      const res = await fetch(apiUrl(`/api/sample?profile=${p}`));
      if (!res.ok) throw new Error("Sample not available");
      const data = await res.json();
      if (inst) {
        delete state._files[inst.id];
        inst.intel = deepClone(data);
        persist();
      }
      applyIntelligence(data, { writeState: false });
    } catch (e) {
      showError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  function wireDrop() {
    const panel = $("#drop-panel");
    const inner = $("#drop-inner");
    const input = $("#file-input");

    $("#btn-browse").addEventListener("click", () => input.click());
    inner.addEventListener("click", () => input.click());

    ["dragenter", "dragover"].forEach((ev) =>
      panel.addEventListener(ev, (e) => {
        e.preventDefault();
        panel.classList.add("drag");
      })
    );
    ["dragleave", "drop"].forEach((ev) =>
      panel.addEventListener(ev, (e) => {
        e.preventDefault();
        panel.classList.remove("drag");
      })
    );
    panel.addEventListener("drop", async (e) => {
      const f = e.dataTransfer.files[0];
      if (!f) return;
      const inst = getActive();
      setLoading(true);
      clearError();
      try {
        const data = await postFile(f);
        if (inst) {
          state._files[inst.id] = f;
          inst.intel = deepClone(data);
          persist();
        }
        applyIntelligence(data, { writeState: false });
      } catch (err) {
        showError(err.message);
      } finally {
        setLoading(false);
      }
    });

    input.addEventListener("change", async () => {
      const f = input.files[0];
      if (!f) return;
      const inst = getActive();
      setLoading(true);
      clearError();
      try {
        const data = await postFile(f);
        if (inst) {
          state._files[inst.id] = f;
          inst.intel = deepClone(data);
          persist();
        }
        applyIntelligence(data, { writeState: false });
      } catch (err) {
        showError(err.message);
      } finally {
        setLoading(false);
        input.value = "";
      }
    });

    $("#btn-sample").addEventListener("click", loadSample);
    $("#btn-add-tab").addEventListener("click", addInstance);

    $("#template-select").addEventListener("change", () => {
      const inst = getActive();
      if (!inst) return;
      inst.template = $("#template-select").value;
      persist();
      updateTemplateHint();
      void reanalyzeIfCachedFile();
    });
  }

  window.addEventListener("DOMContentLoaded", () => {
    ensureInitialState();
    renderTabs();
    wireDrop();
    refreshView();
  });
})();

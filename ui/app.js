const { invoke, Channel } = window.__TAURI__.core;

let apps = [];
let currentView = "all";
let currentCategory = "all";
let currentPkgFilter = "all";
let currentSort = "default";
let searchQuery = "";

// appId -> { phase, progress, detail }
const activeJobs = new Map();
const completedJobs = [];

function pkgLabel(pkg) {
  if (pkg === "msi") return "MSI Installer";
  if (pkg === "setup_exe") return "Setup .exe";
  return "Portable .exe";
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function showToast(msg, tone = "primary") {
  const bar = document.getElementById("toastBar");
  const dot = document.getElementById("toastDot");
  document.getElementById("toastText").textContent = msg;
  dot.style.background =
    tone === "success" ? "var(--success)" : tone === "error" ? "var(--error)" : "var(--primary)";
  bar.classList.remove("hidden");
}

async function syncCatalog() {
  const syncBtn = document.getElementById("syncBtn");
  const loading = document.getElementById("loadingState");
  syncBtn.disabled = true;
  if (apps.length === 0) loading.classList.remove("hidden");

  try {
    apps = await invoke("sync_catalog");
    loading.classList.add("hidden");
    showToast(`Synced ${apps.length} programs from design-demo.co.uk`, "success");
    renderAll();
  } catch (err) {
    loading.textContent = `Failed to load catalog: ${err}`;
    showToast(`Catalog sync failed: ${err}`, "error");
  } finally {
    syncBtn.disabled = false;
  }
}

async function installApp(appId) {
  const app = apps.find((a) => a.id === appId);
  if (!app || activeJobs.has(appId)) return;

  activeJobs.set(appId, {
    app,
    phase: "Starting",
    progress: 0,
    detail: "Connecting to design-demo.co.uk..."
  });
  renderAll();

  const onEvent = new Channel();
  onEvent.onmessage = (msg) => {
    const job = activeJobs.get(appId);
    if (!job) return;

    if (msg.event === "downloading") {
      const { downloadedBytes, totalBytes, speedBps } = msg.data;
      const pct = totalBytes ? Math.min(95, Math.round((downloadedBytes / totalBytes) * 100)) : 50;
      job.phase = "Downloading";
      job.progress = pct;
      job.detail = totalBytes
        ? `${formatMB(downloadedBytes)} / ${formatMB(totalBytes)} MB • ${formatMB(speedBps)} MB/s`
        : `${formatMB(downloadedBytes)} MB • ${formatMB(speedBps)} MB/s`;
    } else if (msg.event === "verifying") {
      job.phase = "Verifying";
      job.progress = 96;
      job.detail = "Verifying file integrity (SHA-256)...";
    } else if (msg.event === "installing") {
      job.phase = "Installing";
      job.progress = 98;
      job.detail = msg.data.detail;
    } else if (msg.event === "finished") {
      job.phase = "Done";
      job.progress = 100;
    }
    renderAll();
  };

  try {
    apps = await invoke("install_app", { appId, onEvent });
    activeJobs.delete(appId);
    completedJobs.unshift({
      title: app.title,
      version: app.version,
      file: app.file,
      time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    });
    showToast(`${app.title} v${app.version} installed successfully.`, "success");
  } catch (err) {
    activeJobs.delete(appId);
    showToast(`Install failed for ${app.title}: ${err}`, "error");
  }
  renderAll();
}

async function uninstallApp(appId) {
  const app = apps.find((a) => a.id === appId);
  if (!app) return;
  try {
    apps = await invoke("uninstall_app", { appId });
    showToast(`Uninstalled ${app.title}.`, "success");
  } catch (err) {
    showToast(`Uninstall failed for ${app.title}: ${err}`, "error");
  }
  renderAll();
}

async function launchApp(appId) {
  const app = apps.find((a) => a.id === appId);
  try {
    await invoke("launch_app", { appId });
    showToast(`Launched ${app?.title || appId}.`, "primary");
  } catch (err) {
    showToast(`Could not launch ${app?.title || appId}: ${err}`, "error");
  }
}

async function batchInstallAll() {
  const targets = apps.filter(
    (a) => (a.status === "not_installed" || a.status === "update_available") && !activeJobs.has(a.id)
  );
  if (targets.length === 0) {
    showToast("All programs are already installed and up to date.", "success");
    return;
  }
  showToast(`Starting installation for ${targets.length} program(s)...`, "primary");
  for (const app of targets) {
    await installApp(app.id);
  }
}

async function loadSettingsForm() {
  try {
    const cfg = await invoke("get_config");
    document.getElementById("cfgCatalogUrl").value = cfg.catalogUrl;
    document.getElementById("cfgPortableDir").value = cfg.portableInstallDir;
    document.getElementById("cfgShortcuts").checked = cfg.createShortcuts;
    document.getElementById("catalogUrlReadout").textContent = cfg.catalogUrl.replace(/^https?:\/\//, "");
  } catch (err) {
    console.error("Failed to load config:", err);
  }
}

function renderSidebar() {
  const installedCount = apps.filter((a) => a.status !== "not_installed").length;
  const updateCount = apps.filter((a) => a.status === "update_available").length;
  const totalDownloads = apps.reduce((sum, a) => sum + (a.downloads || 0), 0);

  const views = [
    { id: "all", label: "All Programs", count: apps.length },
    { id: "installed", label: "Installed", count: installedCount },
    { id: "updates", label: "Updates", count: updateCount },
    { id: "downloads", label: "Downloads", count: activeJobs.size },
    { id: "settings", label: "Settings", count: null }
  ];

  const categories = ["all", "Creative & 3D", "Media & Capture", "Productivity", "Local AI"];

  const viewNav = document.getElementById("viewNav");
  viewNav.innerHTML = views
    .map(
      (v) => `
      <button class="nav-item ${currentView === v.id ? "active" : ""}" data-view="${v.id}">
        <span>${v.label}</span>
        ${v.count !== null ? `<span class="nav-count">${v.count}</span>` : ""}
      </button>`
    )
    .join("");

  const catNav = document.getElementById("categoryNav");
  catNav.innerHTML = categories
    .map((c) => {
      const count = c === "all" ? apps.length : apps.filter((a) => a.category === c).length;
      const active = currentCategory === c && ["all", "installed", "updates"].includes(currentView);
      return `
        <button class="nav-item ${active ? "active" : ""}" data-cat="${c}">
          <span>${c === "all" ? "All Categories" : c}</span>
          <span class="nav-count">${count}</span>
        </button>`;
    })
    .join("");

  document.getElementById("sidebarInstalledStat").textContent = `${installedCount} / ${apps.length}`;
  document.getElementById("sidebarTotalDownloads").innerHTML = `
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
    ${totalDownloads.toLocaleString()}
  `;

  const pending = apps.filter((a) => a.status !== "installed").length;
  document.getElementById("batchBtnLabel").textContent =
    pending > 0 ? `Install All (${pending})` : "All Installed";

  viewNav.querySelectorAll(".nav-item").forEach((btn) => {
    btn.onclick = () => {
      currentView = btn.dataset.view;
      if (currentView === "settings") loadSettingsForm();
      renderAll();
    };
  });

  catNav.querySelectorAll(".nav-item").forEach((btn) => {
    btn.onclick = () => {
      currentCategory = btn.dataset.cat;
      if (currentView === "downloads" || currentView === "settings") currentView = "all";
      renderAll();
    };
  });
}

function renderGrid() {
  const grid = document.getElementById("appGrid");
  const empty = document.getElementById("emptyState");

  let filtered = apps.filter((app) => {
    if (currentView === "installed" && app.status === "not_installed") return false;
    if (currentView === "updates" && app.status !== "update_available") return false;
    if (currentCategory !== "all" && app.category !== currentCategory) return false;
    if (currentPkgFilter !== "all" && app.packageType !== currentPkgFilter) return false;
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const hay = `${app.title} ${app.summary} ${app.category} ${app.file}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (currentSort === "downloads") {
    filtered = [...filtered].sort((a, b) => (b.downloads || 0) - (a.downloads || 0));
  } else if (currentSort === "name") {
    filtered = [...filtered].sort((a, b) => a.title.localeCompare(b.title));
  }

  if (filtered.length === 0 && apps.length > 0) {
    grid.innerHTML = "";
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");

  grid.innerHTML = filtered
    .map((app) => {
      const job = activeJobs.get(app.id);

      let badge = `<span class="status-badge status-new">v${app.version}</span>`;
      if (job) {
        badge = `<span class="status-badge status-busy">${job.phase}...</span>`;
      } else if (app.status === "installed") {
        badge = `<span class="status-badge status-installed">Installed</span>`;
      } else if (app.status === "update_available") {
        badge = `<span class="status-badge status-update">v${app.installedVersion} → v${app.version}</span>`;
      }

      let footer = "";
      if (job) {
        footer = `
          <div class="progress-wrap">
            <div class="progress-info">
              <span>${job.detail}</span>
              <span>${job.progress}%</span>
            </div>
            <div class="progress-track"><div class="progress-fill" style="width:${job.progress}%"></div></div>
          </div>`;
      } else if (app.status === "installed") {
        footer = `
          ${app.canLaunch ? `<button class="btn btn-primary btn-grow card-act" data-act="launch" data-id="${app.id}">Launch</button>` : `<button class="btn btn-secondary btn-grow" disabled>Installed</button>`}
          ${app.canUninstall ? `<button class="btn btn-danger card-act" data-act="uninstall" data-id="${app.id}">Uninstall</button>` : ""}
        `;
      } else if (app.status === "update_available") {
        footer = `
          <button class="btn btn-warning btn-grow card-act" data-act="install" data-id="${app.id}">Update to v${app.version}</button>
          ${app.canLaunch ? `<button class="btn btn-secondary card-act" data-act="launch" data-id="${app.id}">Open</button>` : ""}
        `;
      } else {
        footer = `
          <button class="btn btn-primary btn-grow card-act" data-act="install" data-id="${app.id}">Install</button>
        `;
      }

      return `
        <article class="app-card" data-open-id="${app.id}">
          ${app.imageUrl ? `<div class="card-banner"><img src="${app.imageUrl}" alt="${app.title}" loading="lazy" /></div>` : ""}
          <div class="card-body">
            <div class="card-top">
              <div>
                <h3 class="card-title">${app.title}</h3>
                <div class="card-cat">${app.category}</div>
              </div>
              ${badge}
            </div>

            <p class="card-summary">${app.summary}</p>

            <div class="card-meta">
              <span class="tag">${pkgLabel(app.packageType)}</span>
              <span class="tag ${app.requiresElevation ? "" : "tag-nouac"}">${app.requiresElevation ? "UAC" : "No UAC"}</span>
              <span class="dl-badge" title="Total downloads on design-demo.co.uk">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                ${(app.downloads || 0).toLocaleString()}
              </span>
            </div>

            <div class="card-footer">${footer}</div>
          </div>
        </article>`;
    })
    .join("");

  grid.querySelectorAll(".app-card").forEach((card) => {
    card.onclick = (e) => {
      if (e.target.closest(".card-act")) return;
      openDetailModal(card.dataset.openId);
    };
  });

  grid.querySelectorAll(".card-act").forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const { act, id } = btn.dataset;
      if (act === "install") installApp(id);
      else if (act === "launch") launchApp(id);
      else if (act === "uninstall") uninstallApp(id);
    };
  });
}

function renderDownloads() {
  const list = document.getElementById("queueList");
  const active = Array.from(activeJobs.values());

  if (active.length === 0 && completedJobs.length === 0) {
    list.innerHTML = `<div class="empty-state">No downloads in progress. Click <strong>Install</strong> on any app to start.</div>`;
    return;
  }

  let html = active
    .map(
      (job) => `
      <div class="queue-card">
        <div class="card-top">
          <div>
            <strong>${job.app.title}</strong> <span class="mono-small">v${job.app.version} • ${job.app.file}</span>
          </div>
          <span class="status-badge status-busy">${job.phase}</span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${job.progress}%"></div></div>
        <div class="progress-info"><span>${job.detail}</span><span>${job.progress}%</span></div>
      </div>`
    )
    .join("");

  html += completedJobs
    .map(
      (c) => `
      <div class="queue-card">
        <div class="card-top">
          <div><strong>${c.title}</strong> <span class="mono-small">v${c.version} • ${c.file}</span></div>
          <span class="status-badge status-installed">Installed • ${c.time}</span>
        </div>
      </div>`
    )
    .join("");

  list.innerHTML = html;
}

function openDetailModal(appId) {
  const app = apps.find((a) => a.id === appId);
  if (!app) return;

  document.getElementById("modalTitle").textContent = app.title;
  document.getElementById("modalBadges").innerHTML = `
    <span class="tag">v${app.version}</span>
    <span class="tag">${app.category}</span>
    <span class="tag">${pkgLabel(app.packageType)}</span>
  `;

  const imgWrap = document.getElementById("modalImageWrap");
  if (app.imageUrl) {
    document.getElementById("modalImage").src = app.imageUrl;
    imgWrap.classList.remove("hidden");
  } else {
    imgWrap.classList.add("hidden");
  }

  document.getElementById("modalDesc").textContent = app.description;
  document.getElementById("modalFile").textContent = app.file;
  document.getElementById("modalDate").textContent = app.date || "—";
  document.getElementById("modalDownloads").textContent = (app.downloads || 0).toLocaleString();
  document.getElementById("modalUac").textContent = app.requiresElevation ? "Admin (UAC)" : "None (User AppData)";

  const actions = document.getElementById("modalActions");
  const busy = activeJobs.has(app.id);
  if (app.status === "installed") {
    actions.innerHTML = `
      ${app.canUninstall ? `<button id="mUninst" class="btn btn-danger">Uninstall</button>` : ""}
      ${app.canLaunch ? `<button id="mLaunch" class="btn btn-primary">Launch ${app.title}</button>` : ""}
    `;
    const l = document.getElementById("mLaunch");
    if (l) l.onclick = () => { launchApp(app.id); closeDetailModal(); };
    const u = document.getElementById("mUninst");
    if (u) u.onclick = () => { uninstallApp(app.id); closeDetailModal(); };
  } else {
    actions.innerHTML = `
      <button id="mInstall" class="btn btn-primary" ${busy ? "disabled" : ""}>
        ${busy ? "Installing..." : app.status === "update_available" ? `Update to v${app.version}` : `Install ${app.title}`}
      </button>
    `;
    document.getElementById("mInstall").onclick = () => { installApp(app.id); closeDetailModal(); };
  }

  document.getElementById("detailModal").classList.remove("hidden");
}

function closeDetailModal() {
  document.getElementById("detailModal").classList.add("hidden");
}

function renderAll() {
  renderSidebar();

  const titles = {
    all: [currentCategory === "all" ? "All Programs" : currentCategory, "Live catalog from design-demo.co.uk/programs/index.json"],
    installed: ["Installed Applications", "Detected automatically via Windows Registry & AppData"],
    updates: ["Available Updates", "Installed apps with newer versions available"],
    downloads: ["Downloads & Install Queue", "Streaming downloads, SHA-256 verification, and silent installers"],
    settings: ["Hub Settings", "Local paths and catalog configuration"]
  };

  document.getElementById("viewTitle").textContent = titles[currentView][0];
  document.getElementById("viewSubtitle").textContent = titles[currentView][1];

  const isCatalog = ["all", "installed", "updates"].includes(currentView);
  document.getElementById("gridSection").classList.toggle("hidden", !isCatalog);
  document.getElementById("filterBar").classList.toggle("hidden", !isCatalog);
  document.getElementById("downloadsSection").classList.toggle("hidden", currentView !== "downloads");
  document.getElementById("settingsSection").classList.toggle("hidden", currentView !== "settings");

  document.querySelectorAll(".pkg-pill").forEach((p) => {
    p.classList.toggle("active", p.dataset.pkg === currentPkgFilter);
  });

  if (isCatalog) renderGrid();
  if (currentView === "downloads") renderDownloads();
}

// Event wiring
document.getElementById("searchInput").oninput = (e) => {
  searchQuery = e.target.value.trim();
  if (!["all", "installed", "updates"].includes(currentView)) currentView = "all";
  renderAll();
};

document.querySelectorAll(".pkg-pill").forEach((pill) => {
  pill.onclick = () => {
    currentPkgFilter = pill.dataset.pkg;
    renderAll();
  };
});

document.getElementById("sortSelect").onchange = (e) => {
  currentSort = e.target.value;
  renderAll();
};

document.getElementById("syncBtn").onclick = syncCatalog;
document.getElementById("batchBtn").onclick = batchInstallAll;
document.getElementById("toastClose").onclick = () => document.getElementById("toastBar").classList.add("hidden");
document.getElementById("closeModalBtn").onclick = closeDetailModal;
document.getElementById("detailBackdrop").onclick = closeDetailModal;

document.getElementById("settingsForm").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const cfg = await invoke("get_config");
    cfg.catalogUrl = document.getElementById("cfgCatalogUrl").value.trim();
    cfg.portableInstallDir = document.getElementById("cfgPortableDir").value.trim();
    cfg.createShortcuts = document.getElementById("cfgShortcuts").checked;
    await invoke("save_config", { config: cfg });
    document.getElementById("catalogUrlReadout").textContent = cfg.catalogUrl.replace(/^https?:\/\//, "");
    showToast("Settings saved.", "success");
  } catch (err) {
    showToast(`Failed to save settings: ${err}`, "error");
  }
};

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeDetailModal();
});

// Boot
loadSettingsForm();
syncCatalog();

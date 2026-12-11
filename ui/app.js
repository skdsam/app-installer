const { invoke, Channel } = window.__TAURI__.core;

let apps = [];
let currentView = "all";
let currentCategory = "all";
let currentPkgFilter = "all";
let currentSort = "default";
let searchQuery = "";

const activeJobs = new Map();
const completedJobs = [];
const hubInstallBtn = document.getElementById("hubInstallBtn");

const NAV_ICONS = {
  all: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>`,
  installed: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/></svg>`,
  updates: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>`,
  downloads: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
  settings: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`
};

function pkgShort(pkg) {
  if (pkg === "msi") return "MSI";
  if (pkg === "setup_exe") return "Setup";
  return "Portable";
}

function formatMB(bytes) {
  return (bytes / (1024 * 1024)).toFixed(1);
}

let toastTimer = null;
function showToast(msg, tone = "accent") {
  const bar = document.getElementById("toastBar");
  const dot = document.getElementById("toastDot");
  document.getElementById("toastText").textContent = msg;
  dot.style.background =
    tone === "success" ? "var(--success)" : tone === "error" ? "var(--danger)" : "var(--accent)";
  bar.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => bar.classList.add("hidden"), 4500);
}

async function syncCatalog(silent = false) {
  const syncBtn = document.getElementById("syncBtn");
  const loading = document.getElementById("loadingState");
  syncBtn.disabled = true;
  if (apps.length === 0) loading.classList.remove("hidden");

  try {
    const catalog = await invoke("sync_catalog");
    apps = catalog.apps;
    document.getElementById("hubVersion").textContent = catalog.hubUpdateVersion
      ? `v${catalog.hubVersion} · v${catalog.hubUpdateVersion} available`
      : `App Hub · v${catalog.hubVersion}`;
    hubInstallBtn.classList.toggle("hidden", !catalog.hubUpdateVersion);
    loading.classList.add("hidden");
    if (!silent) showToast(`Synced ${apps.length} programs`, "success");
    renderAll();
  } catch (err) {
    loading.textContent = `Could not reach catalog: ${err}`;
    showToast(`Sync failed: ${err}`, "error");
  } finally {
    syncBtn.disabled = false;
  }
}

hubInstallBtn.onclick = async () => {
  if (hubInstallBtn.disabled) return;
  hubInstallBtn.disabled = true;
  hubInstallBtn.textContent = "Downloading…";

  const onEvent = new Channel();
  onEvent.onmessage = ({ event, data }) => {
    if (event === "downloading" && data.totalBytes) {
      const percent = Math.min(100, Math.floor(data.downloadedBytes / data.totalBytes * 100));
      hubInstallBtn.textContent = `Downloading ${percent}%`;
    } else if (event === "verifying") {
      hubInstallBtn.textContent = "Checking installer…";
    } else if (event === "installing") {
      hubInstallBtn.textContent = "Opening installer…";
    }
  };

  try {
    await invoke("install_hub_update", { onEvent });
  } catch (err) {
    hubInstallBtn.disabled = false;
    hubInstallBtn.textContent = "Install";
    showToast(`Hub update failed: ${err}`, "error");
  }
};

async function installApp(appId) {
  const app = apps.find((a) => a.id === appId);
  if (!app || activeJobs.has(appId)) return;

  activeJobs.set(appId, {
    app,
    phase: "Connecting",
    progress: 0,
    detail: "Preparing download…"
  });
  renderAll();

  const onEvent = new Channel();
  onEvent.onmessage = (msg) => {
    const job = activeJobs.get(appId);
    if (!job) return;

    if (msg.event === "downloading") {
      const { downloadedBytes, totalBytes, speedBps } = msg.data;
      const pct = totalBytes ? Math.min(94, Math.round((downloadedBytes / totalBytes) * 100)) : 50;
      job.phase = "Downloading";
      job.progress = pct;
      job.detail = totalBytes
        ? `${formatMB(downloadedBytes)} / ${formatMB(totalBytes)} MB • ${formatMB(speedBps)} MB/s`
        : `${formatMB(downloadedBytes)} MB • ${formatMB(speedBps)} MB/s`;
    } else if (msg.event === "verifying") {
      job.phase = "Verifying";
      job.progress = 96;
      job.detail = "Verifying SHA-256…";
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
    showToast(`${app.title} installed`, "success");
  } catch (err) {
    activeJobs.delete(appId);
    showToast(`${app.title}: ${err}`, "error");
  }
  renderAll();
}

async function uninstallApp(appId) {
  const app = apps.find((a) => a.id === appId);
  if (!app) return;
  try {
    apps = await invoke("uninstall_app", { appId });
    showToast(`Removed ${app.title}`, "success");
  } catch (err) {
    showToast(`Uninstall failed: ${err}`, "error");
  }
  renderAll();
}

async function launchApp(appId) {
  const app = apps.find((a) => a.id === appId);
  try {
    await invoke("launch_app", { appId });
    showToast(`Opening ${app?.title || appId}…`, "accent");
  } catch (err) {
    showToast(`Could not launch: ${err}`, "error");
  }
}

async function batchInstallAll() {
  const targets = apps.filter(
    (a) => (a.status === "not_installed" || a.status === "update_available") && !activeJobs.has(a.id)
  );
  if (targets.length === 0) {
    showToast("Everything is up to date", "success");
    return;
  }
  showToast(`Installing ${targets.length} application(s)…`, "accent");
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
  } catch (err) {
    console.error("Failed to load config:", err);
  }
}

function renderSidebar() {
  const installedCount = apps.filter((a) => a.status !== "not_installed").length;
  const updateCount = apps.filter((a) => a.status === "update_available").length;
  const totalDownloads = apps.reduce((sum, a) => sum + (a.downloads || 0), 0);

  const views = [
    { id: "all", label: "Discover", count: null },
    { id: "installed", label: "Installed", count: installedCount || null },
    { id: "updates", label: "Updates", count: updateCount || null, accent: updateCount > 0 },
    { id: "downloads", label: "Downloads", count: activeJobs.size || null, accent: activeJobs.size > 0 },
    { id: "settings", label: "Settings", count: null }
  ];

  const categories = ["all", "Creative & 3D", "Media & Capture", "Productivity", "Local AI"];

  const viewNav = document.getElementById("viewNav");
  viewNav.innerHTML = views
    .map(
      (v) => `
      <button class="nav-btn ${currentView === v.id ? "active" : ""}" data-view="${v.id}">
        <span class="nav-btn-left">${NAV_ICONS[v.id]}<span>${v.label}</span></span>
        ${v.count !== null ? `<span class="nav-badge ${v.accent ? "accent" : ""}">${v.count}</span>` : ""}
      </button>`
    )
    .join("");

  const catNav = document.getElementById("categoryNav");
  catNav.innerHTML = categories
    .map((c) => {
      const count = c === "all" ? apps.length : apps.filter((a) => a.category === c).length;
      const active = currentCategory === c && ["all", "installed", "updates"].includes(currentView);
      return `
        <button class="nav-btn ${active ? "active" : ""}" data-cat="${c}">
          <span>${c === "all" ? "All Categories" : c}</span>
          <span class="nav-badge">${count}</span>
        </button>`;
    })
    .join("");

  document.getElementById("sidebarInstalledStat").textContent = `${installedCount} / ${apps.length}`;
  document.getElementById("sidebarTotalDownloads").textContent = totalDownloads.toLocaleString();

  const pending = apps.filter((a) => a.status !== "installed").length;
  const batchBtn = document.getElementById("batchBtn");
  document.getElementById("batchBtnLabel").textContent =
    pending > 0 ? `Install All (${pending})` : "All Installed";
  batchBtn.disabled = pending === 0;

  viewNav.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.onclick = () => {
      currentView = btn.dataset.view;
      if (currentView === "settings") loadSettingsForm();
      renderAll();
    };
  });

  catNav.querySelectorAll(".nav-btn").forEach((btn) => {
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

      let actionBtn = "";
      if (job) {
        actionBtn = `<button class="pill-btn pill-neutral" disabled>${job.progress}%</button>`;
      } else if (app.status === "installed") {
        actionBtn = app.canLaunch
          ? `<button class="pill-btn pill-soft card-act" data-act="launch" data-id="${app.id}">Open</button>`
          : `<button class="pill-btn pill-neutral" disabled>Installed</button>`;
      } else if (app.status === "update_available") {
        actionBtn = `<button class="pill-btn pill-primary card-act" data-act="install" data-id="${app.id}">Update</button>`;
      } else {
        actionBtn = `<button class="pill-btn pill-soft card-act" data-act="install" data-id="${app.id}">Get</button>`;
      }

      const progressBlock = job
        ? `<div class="progress-box">
             <div class="progress-meta"><span>${job.detail}</span><span>${job.progress}%</span></div>
             <div class="progress-track"><div class="progress-bar" style="width:${job.progress}%"></div></div>
           </div>`
        : "";

      return `
        <article class="app-card" data-open-id="${app.id}">
          ${app.imageUrl ? `<div class="card-media"><img src="${app.imageUrl}" alt="${app.title}" loading="lazy" /></div>` : ""}
          <div class="card-content">
            <div class="card-row">
              <div class="card-title-group">
                <h3 class="card-title">${app.title}</h3>
                <div class="card-cat">${app.category}</div>
              </div>
              ${actionBtn}
            </div>

            <p class="card-summary">${app.summary}</p>
            ${progressBlock}

            <div class="card-meta-line">
              <span class="meta-left">
                <span>v${app.version}</span>
                <span class="meta-dot">•</span>
                <span>${pkgShort(app.packageType)}</span>
              </span>
              <span class="dl-inline" title="Total downloads">
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
                ${(app.downloads || 0).toLocaleString()}
              </span>
            </div>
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
    list.innerHTML = `<div class="empty-card">No active downloads. Click <strong>Get</strong> on any application to begin.</div>`;
    return;
  }

  let html = active
    .map(
      (job) => `
      <div class="queue-item">
        <div class="queue-top">
          <div>
            <div class="queue-name">${job.app.title}</div>
            <div class="queue-file">v${job.app.version} • ${job.app.file}</div>
          </div>
          <span class="queue-status">${job.phase}</span>
        </div>
        <div class="progress-track"><div class="progress-bar" style="width:${job.progress}%"></div></div>
        <div class="progress-meta"><span>${job.detail}</span><span>${job.progress}%</span></div>
      </div>`
    )
    .join("");

  html += completedJobs
    .map(
      (c) => `
      <div class="queue-item">
        <div class="queue-top">
          <div>
            <div class="queue-name">${c.title}</div>
            <div class="queue-file">v${c.version} • ${c.file}</div>
          </div>
          <span class="queue-status done">Installed • ${c.time}</span>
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
  document.getElementById("modalCategory").textContent = app.category;
  document.getElementById("modalVersion").textContent = `v${app.version}`;
  document.getElementById("modalDownloads").textContent = (app.downloads || 0).toLocaleString();
  document.getElementById("modalPkg").textContent = pkgShort(app.packageType);
  document.getElementById("modalDate").textContent = app.date || "—";

  const imgWrap = document.getElementById("modalImageWrap");
  if (app.imageUrl) {
    document.getElementById("modalImage").src = app.imageUrl;
    imgWrap.classList.remove("hidden");
  } else {
    imgWrap.classList.add("hidden");
  }

  document.getElementById("modalDesc").textContent = app.description;
  document.getElementById("modalFile").textContent = app.file;
  document.getElementById("modalUac").textContent = app.requiresElevation
    ? "Requires Windows Admin (UAC)"
    : "User AppData (No UAC)";

  const actions = document.getElementById("modalActions");
  const busy = activeJobs.has(app.id);
  if (app.status === "installed") {
    actions.innerHTML = `
      ${app.canUninstall ? `<button id="mUninst" class="pill-btn pill-danger">Uninstall</button>` : ""}
      ${app.canLaunch ? `<button id="mLaunch" class="pill-btn pill-primary">Open</button>` : ""}
    `;
    const l = document.getElementById("mLaunch");
    if (l) l.onclick = () => { launchApp(app.id); closeDetailModal(); };
    const u = document.getElementById("mUninst");
    if (u) u.onclick = () => { uninstallApp(app.id); closeDetailModal(); };
  } else {
    actions.innerHTML = `
      <button id="mInstall" class="pill-btn pill-primary" ${busy ? "disabled" : ""}>
        ${busy ? "Installing…" : app.status === "update_available" ? "Update" : "Get"}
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
    all: [currentCategory === "all" ? "Discover" : currentCategory, "Windows applications from design-demo.co.uk"],
    installed: ["Installed", "Detected locally via Windows Registry and AppData"],
    updates: ["Updates", "Newer versions ready to install"],
    downloads: ["Downloads", "Live download progress and installation history"],
    settings: ["Settings", "Manage catalog source and installation preferences"]
  };

  document.getElementById("viewTitle").textContent = titles[currentView][0];
  document.getElementById("viewSubtitle").textContent = titles[currentView][1];

  const isCatalog = ["all", "installed", "updates"].includes(currentView);
  document.getElementById("gridSection").classList.toggle("hidden", !isCatalog);
  document.getElementById("filterBar").classList.toggle("hidden", !isCatalog);
  document.getElementById("batchBtn").classList.toggle("hidden", !isCatalog);
  document.getElementById("downloadsSection").classList.toggle("hidden", currentView !== "downloads");
  document.getElementById("settingsSection").classList.toggle("hidden", currentView !== "settings");

  document.querySelectorAll(".seg-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.pkg === currentPkgFilter);
  });

  if (isCatalog) renderGrid();
  if (currentView === "downloads") renderDownloads();
}

// Theme toggle (Dark / Light)
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("dd-hub-theme", theme);
  document.getElementById("themeLabel").textContent = theme === "dark" ? "Light" : "Dark";
}

const savedTheme = localStorage.getItem("dd-hub-theme") || "dark";
applyTheme(savedTheme);

document.getElementById("themeBtn").onclick = () => {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  applyTheme(cur === "dark" ? "light" : "dark");
};

// Event bindings
document.getElementById("searchInput").oninput = (e) => {
  searchQuery = e.target.value.trim();
  if (!["all", "installed", "updates"].includes(currentView)) currentView = "all";
  renderAll();
};

document.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.onclick = () => {
    currentPkgFilter = btn.dataset.pkg;
    renderAll();
  };
});

document.getElementById("sortSelect").onchange = (e) => {
  currentSort = e.target.value;
  renderAll();
};

document.getElementById("syncBtn").onclick = () => syncCatalog(false);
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
    showToast("Settings saved", "success");
  } catch (err) {
    showToast(`Failed to save: ${err}`, "error");
  }
};

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeDetailModal();
});

// Disable default browser right-click context menu (keep copy/paste inside text inputs)
document.addEventListener("contextmenu", (e) => {
  const tag = e.target?.tagName;
  if (tag !== "INPUT" && tag !== "TEXTAREA") {
    e.preventDefault();
  }
});

// Boot
loadSettingsForm();
syncCatalog(true);

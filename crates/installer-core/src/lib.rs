pub mod catalog;
pub mod download;
pub mod error;
pub mod install;
pub mod os;
pub mod state;

use catalog::{fetch_catalog, CatalogApp, PackageType};
use error::{InstallerError, Result};
use install::{install_app, uninstall_app, InstallEvent};
use os::{launch_executable, match_registry_app, scan_installed_registry_apps};
use semver::Version;
use serde::Serialize;
use state::{load_state, save_state, HubConfig, InstalledRecord, LocalState};

const HUB_APP_ID: &str = "design-demo-hub";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AppStatus {
    NotInstalled,
    Installed,
    UpdateAvailable,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppView {
    #[serde(flatten)]
    pub app: CatalogApp,
    pub status: AppStatus,
    pub installed_version: Option<String>,
    pub can_launch: bool,
    pub can_uninstall: bool,
}

pub struct HubEngine {
    client: reqwest::Client,
    catalog: Vec<CatalogApp>,
    hub_release: Option<(Version, CatalogApp)>,
    state: LocalState,
}

impl HubEngine {
    pub fn new() -> Result<Self> {
        let client = reqwest::Client::builder()
            .user_agent("DesignDemoHub/1.0.0")
            .build()?;
        let state = load_state().unwrap_or_default();
        Ok(Self {
            client,
            catalog: Vec::new(),
            hub_release: None,
            state,
        })
    }

    pub fn config(&self) -> HubConfig {
        self.state.config.clone()
    }

    pub fn update_config(&mut self, config: HubConfig) -> Result<HubConfig> {
        if self.state.config.catalog_url != config.catalog_url {
            self.hub_release = None;
        }
        self.state.config = config.clone();
        save_state(&self.state)?;
        Ok(config)
    }

    pub async fn sync_catalog(&mut self) -> Result<(Vec<AppView>, Option<Version>)> {
        let mut apps = fetch_catalog(&self.client, &self.state.config.catalog_url).await?;
        self.hub_release = apps
            .iter()
            .filter(|app| app.id == HUB_APP_ID)
            .filter_map(|app| Some((Version::parse(app.version.trim()).ok()?, app)))
            .max_by(|(a, _), (b, _)| a.cmp_precedence(b))
            .map(|(version, app)| (version, app.clone()));
        apps.retain(|app| app.id != HUB_APP_ID);
        self.catalog = apps;
        self.reconcile_installed();
        let _ = save_state(&self.state);
        Ok((self.list_apps(), self.hub_release.as_ref().map(|(version, _)| version.clone())))
    }

    pub fn get_hub_update(&self, current: &Version) -> Result<(CatalogApp, reqwest::Client)> {
        self.hub_release
            .as_ref()
            .filter(|(version, _)| version.cmp_precedence(current).is_gt())
            .map(|(_, app)| (app.clone(), self.client.clone()))
            .ok_or_else(|| InstallerError::Other("No newer Hub version is available. Sync and try again.".into()))
    }

    pub fn list_apps(&self) -> Vec<AppView> {
        self.catalog
            .iter()
            .map(|app| {
                let rec = self.state.installed.get(&app.id);
                let (status, installed_version, can_launch, can_uninstall) = match rec {
                    Some(r) => {
                        let st = if is_newer(&app.version, &r.version) {
                            AppStatus::UpdateAvailable
                        } else {
                            AppStatus::Installed
                        };
                        let launchable = r
                            .executable_path
                            .as_ref()
                            .map(|p| p.is_file())
                            .unwrap_or(false);
                        let uninstallable = r.uninstall_command.is_some()
                            || r.install_path.as_ref().map(|p| p.exists()).unwrap_or(false);
                        (st, Some(r.version.clone()), launchable, uninstallable)
                    }
                    None => (AppStatus::NotInstalled, None, false, false),
                };

                AppView {
                    app: app.clone(),
                    status,
                    installed_version,
                    can_launch,
                    can_uninstall,
                }
            })
            .collect()
    }

    pub fn get_app_for_install(&self, app_id: &str) -> Result<(CatalogApp, HubConfig, reqwest::Client)> {
        let app = self
            .catalog
            .iter()
            .find(|a| a.id == app_id)
            .cloned()
            .ok_or_else(|| InstallerError::NotFound(app_id.to_string()))?;
        Ok((app, self.state.config.clone(), self.client.clone()))
    }

    pub fn record_installed(&mut self, app_id: &str, record: InstalledRecord) -> Result<()> {
        self.state.installed.insert(app_id.to_string(), record);
        // Optimistically bump local download count
        if let Some(app) = self.catalog.iter_mut().find(|a| a.id == app_id) {
            app.downloads += 1;
        }
        save_state(&self.state)
    }

    pub fn record_uninstalled(&mut self, app_id: &str) -> Result<()> {
        self.state.installed.remove(app_id);
        save_state(&self.state)
    }

    pub fn get_installed_record(&self, app_id: &str) -> Result<InstalledRecord> {
        if app_id == HUB_APP_ID {
            return Err(InstallerError::NotFound(app_id.to_string()));
        }
        self.state
            .installed
            .get(app_id)
            .cloned()
            .ok_or_else(|| InstallerError::Other(format!("{app_id} is not installed")))
    }

    pub fn launch_app(&self, app_id: &str) -> Result<()> {
        let rec = self.get_installed_record(app_id)?;
        let exe = rec
            .executable_path
            .as_ref()
            .ok_or_else(|| InstallerError::Other(format!("Executable path unknown for {}", rec.title)))?;
        launch_executable(exe)
    }

    /// Reconciles local state with Windows Uninstall Registry & portable files on disk
    fn reconcile_installed(&mut self) {
        let reg_apps = scan_installed_registry_apps();

        for app in &self.catalog {
            // 1. Check Windows Registry for MSI / Setup EXE installs
            if let Some(reg_rec) = match_registry_app(app, &reg_apps) {
                self.state.installed.insert(app.id.clone(), reg_rec);
                continue;
            }

            // Only portable copies can have a valid hub record without a registry entry.
            let stale = self.state.installed.get(&app.id).is_some_and(|record| {
                if record.source == "registry" {
                    return true;
                }
                record.source == "hub"
                    && record.uninstall_command.is_none()
                    && (app.package_type != PackageType::PortableExe
                        || !record.executable_path.as_ref().is_some_and(|path| path.is_file()))
            });
            if stale {
                self.state.installed.remove(&app.id);
            }
        }
    }
}

pub async fn run_install<F>(
    client: &reqwest::Client,
    app: &CatalogApp,
    config: &HubConfig,
    on_event: F,
) -> Result<InstalledRecord>
where
    F: FnMut(InstallEvent),
{
    install_app(client, app, config, on_event).await
}

pub async fn run_uninstall(record: &InstalledRecord) -> Result<()> {
    uninstall_app(record).await
}

fn is_newer(remote: &str, local: &str) -> bool {
    match (Version::parse(remote.trim()), Version::parse(local.trim())) {
        (Ok(r), Ok(l)) => r > l,
        _ => remote.trim() != local.trim(),
    }
}

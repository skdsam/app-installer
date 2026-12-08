use crate::catalog::DEFAULT_CATALOG_URL;
use crate::error::{InstallerError, Result};
use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubConfig {
    pub catalog_url: String,
    pub portable_install_dir: PathBuf,
    pub create_shortcuts: bool,
    pub max_concurrent_downloads: usize,
}

impl Default for HubConfig {
    fn default() -> Self {
        let base = data_dir().unwrap_or_else(|_| PathBuf::from("."));
        Self {
            catalog_url: DEFAULT_CATALOG_URL.to_string(),
            portable_install_dir: base.join("apps"),
            create_shortcuts: true,
            max_concurrent_downloads: 2,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledRecord {
    pub id: String,
    pub title: String,
    pub version: String,
    pub install_path: Option<PathBuf>,
    pub executable_path: Option<PathBuf>,
    pub uninstall_command: Option<String>,
    pub source: String, // "hub" | "registry"
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalState {
    pub config: HubConfig,
    pub installed: HashMap<String, InstalledRecord>,
}

pub fn data_dir() -> Result<PathBuf> {
    let dirs = ProjectDirs::from("uk", "DesignDemo", "DesignDemoHub")
        .ok_or_else(|| InstallerError::Other("Could not determine local AppData directory".into()))?;
    let path = dirs.data_local_dir().to_path_buf();
    std::fs::create_dir_all(&path)?;
    Ok(path)
}

pub fn cache_dir() -> Result<PathBuf> {
    let dir = data_dir()?.join("cache");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn state_file_path() -> Result<PathBuf> {
    Ok(data_dir()?.join("state.json"))
}

pub fn load_state() -> Result<LocalState> {
    let path = state_file_path()?;
    if !path.exists() {
        return Ok(LocalState::default());
    }
    let raw = std::fs::read_to_string(&path)?;
    let state: LocalState = serde_json::from_str(&raw).unwrap_or_default();
    Ok(state)
}

pub fn save_state(state: &LocalState) -> Result<()> {
    let path = state_file_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(state)?;
    atomic_write(&path, json.as_bytes())?;
    Ok(())
}

fn atomic_write(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, bytes)?;
    if path.exists() {
        let _ = std::fs::remove_file(path);
    }
    std::fs::rename(tmp, path)?;
    Ok(())
}

use crate::catalog::CatalogApp;
use crate::error::{InstallerError, Result};
use crate::state::InstalledRecord;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct RegistryAppInfo {
    pub display_name: String,
    pub display_version: String,
    pub install_location: Option<PathBuf>,
    pub display_icon: Option<PathBuf>,
    pub uninstall_string: Option<String>,
}

/// Scans Windows Uninstall registry hives (HKCU + HKLM 64-bit & 32-bit)
#[cfg(windows)]
pub fn scan_installed_registry_apps() -> Vec<RegistryAppInfo> {
    use winreg::enums::*;
    use winreg::RegKey;

    let mut found = Vec::new();
    let targets = [
        (HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Uninstall"),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall"),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"),
    ];

    for (hive, subkey_path) in targets {
        let root = RegKey::predef(hive);
        let Ok(uninstall_key) = root.open_subkey(subkey_path) else {
            continue;
        };
        for name in uninstall_key.enum_keys().flatten() {
            let Ok(app_key) = uninstall_key.open_subkey(&name) else {
                continue;
            };
            let Ok(display_name) = app_key.get_value::<String, _>("DisplayName") else {
                continue;
            };
            let display_version = app_key
                .get_value::<String, _>("DisplayVersion")
                .unwrap_or_default();
            let install_location = app_key
                .get_value::<String, _>("InstallLocation")
                .ok()
                .map(|s| s.trim().trim_matches('"').to_string())
                .filter(|s| !s.is_empty())
                .map(PathBuf::from);
            let display_icon = app_key
                .get_value::<String, _>("DisplayIcon")
                .ok()
                .map(|s| s.split(',').next().unwrap_or("").trim().trim_matches('"').to_string())
                .filter(|s| s.to_lowercase().ends_with(".exe"))
                .map(PathBuf::from);
            let uninstall_string = app_key
                .get_value::<String, _>("QuietUninstallString")
                .or_else(|_| app_key.get_value::<String, _>("UninstallString"))
                .ok()
                .filter(|s| !s.trim().is_empty());

            found.push(RegistryAppInfo {
                display_name,
                display_version,
                install_location,
                display_icon,
                uninstall_string,
            });
        }
    }
    found
}

#[cfg(not(windows))]
pub fn scan_installed_registry_apps() -> Vec<RegistryAppInfo> {
    Vec::new()
}

/// Attempts to match a CatalogApp against Windows Uninstall registry entries
pub fn match_registry_app(app: &CatalogApp, registry_apps: &[RegistryAppInfo]) -> Option<InstalledRecord> {
    let target_title = normalize_name(&app.title);
    let target_id = normalize_name(&app.id);

    let matched = registry_apps.iter().find(|entry| {
        let reg_name = normalize_name(&entry.display_name);
        reg_name == target_title || reg_name == target_id || reg_name.starts_with(&target_title)
    })?;

    let executable_path = matched
        .display_icon
        .clone()
        .filter(|p| p.exists())
        .or_else(|| {
            matched
                .install_location
                .as_ref()
                .and_then(|dir| find_main_exe(dir, &app.title))
        });

    Some(InstalledRecord {
        id: app.id.clone(),
        title: app.title.clone(),
        version: if matched.display_version.is_empty() {
            app.version.clone()
        } else {
            matched.display_version.clone()
        },
        install_path: matched.install_location.clone(),
        executable_path,
        uninstall_command: matched.uninstall_string.clone(),
        source: "registry".to_string(),
    })
}

fn normalize_name(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

pub fn find_main_exe(dir: &Path, title: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    let target = normalize_name(title);
    let mut fallback: Option<PathBuf> = None;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()).map(|e| e.eq_ignore_ascii_case("exe")).unwrap_or(false) {
            let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("");
            let norm = normalize_name(stem);
            if norm.contains("unins") {
                continue;
            }
            if norm == target {
                return Some(path);
            }
            if fallback.is_none() {
                fallback = Some(path);
            }
        }
    }
    fallback
}

/// Runs a Windows executable (optionally elevated via UAC RunAs) and returns its exit code.
#[cfg(windows)]
pub async fn run_windows_command(program: &str, args: &[String], elevate: bool) -> Result<i32> {
    if !elevate {
        let status = tokio::process::Command::new(program)
            .args(args)
            .status()
            .await?;
        return Ok(status.code().unwrap_or(-1));
    }

    // Use PowerShell Start-Process -Verb RunAs -Wait -PassThru to trigger UAC cleanly and capture ExitCode
    let escaped_program = program.replace('\'', "''");
    let arg_list = args
        .iter()
        .map(|a| format!("'{}'", a.replace('\'', "''")))
        .collect::<Vec<_>>()
        .join(", ");

    let ps_script = if args.is_empty() {
        format!(
            "$p = Start-Process -FilePath '{escaped_program}' -Verb RunAs -Wait -PassThru; exit $p.ExitCode"
        )
    } else {
        format!(
            "$p = Start-Process -FilePath '{escaped_program}' -ArgumentList @({arg_list}) -Verb RunAs -Wait -PassThru; exit $p.ExitCode"
        )
    };

    let status = tokio::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &ps_script])
        .status()
        .await?;

    Ok(status.code().unwrap_or(-1))
}

#[cfg(not(windows))]
pub async fn run_windows_command(_program: &str, _args: &[String], _elevate: bool) -> Result<i32> {
    Err(InstallerError::Other("Windows installer execution is only supported on Windows".into()))
}

#[cfg(windows)]
pub async fn create_start_menu_shortcut(app_name: &str, target_exe: &Path) -> Result<()> {
    let appdata = std::env::var("APPDATA")
        .map_err(|_| InstallerError::Other("APPDATA environment variable not set".into()))?;
    let folder = PathBuf::from(appdata)
        .join("Microsoft")
        .join("Windows")
        .join("Start Menu")
        .join("Programs")
        .join("Design Demo");
    tokio::fs::create_dir_all(&folder).await?;

    let shortcut_path = folder.join(format!("{app_name}.lnk"));
    let working_dir = target_exe.parent().unwrap_or_else(|| Path::new("."));

    let sc = shortcut_path.to_string_lossy().replace('\'', "''");
    let tgt = target_exe.to_string_lossy().replace('\'', "''");
    let wd = working_dir.to_string_lossy().replace('\'', "''");

    let script = format!(
        "$ws = New-Object -ComObject WScript.Shell; \
         $s = $ws.CreateShortcut('{sc}'); \
         $s.TargetPath = '{tgt}'; \
         $s.WorkingDirectory = '{wd}'; \
         $s.Save()"
    );

    let _ = tokio::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
        .status()
        .await?;

    Ok(())
}

#[cfg(not(windows))]
pub async fn create_start_menu_shortcut(_app_name: &str, _target_exe: &Path) -> Result<()> {
    Ok(())
}

#[cfg(windows)]
pub async fn remove_start_menu_shortcut(app_name: &str) {
    if let Ok(appdata) = std::env::var("APPDATA") {
        let shortcut_path = PathBuf::from(appdata)
            .join("Microsoft")
            .join("Windows")
            .join("Start Menu")
            .join("Programs")
            .join("Design Demo")
            .join(format!("{app_name}.lnk"));
        let _ = tokio::fs::remove_file(shortcut_path).await;
    }
}

#[cfg(not(windows))]
pub async fn remove_start_menu_shortcut(_app_name: &str) {}

pub fn launch_executable(exe_path: &Path) -> Result<()> {
    if !exe_path.exists() {
        return Err(InstallerError::Other(format!(
            "Executable not found at {}",
            exe_path.display()
        )));
    }
    let mut cmd = std::process::Command::new(exe_path);
    if let Some(parent) = exe_path.parent() {
        cmd.current_dir(parent);
    }
    cmd.spawn()?;
    Ok(())
}

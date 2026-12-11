use crate::catalog::{CatalogApp, PackageType};
use crate::download::download_file;
use crate::error::{InstallerError, Result};
use crate::os::{
    create_start_menu_shortcut, match_registry_app, remove_start_menu_shortcut,
    run_windows_command, scan_installed_registry_apps,
};
use crate::state::{cache_dir, HubConfig, InstalledRecord};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "event", content = "data")]
pub enum InstallEvent {
    #[serde(rename_all = "camelCase")]
    Downloading {
        app_id: String,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
        speed_bps: f64,
    },
    #[serde(rename_all = "camelCase")]
    Verifying {
        app_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Installing {
        app_id: String,
        detail: String,
    },
    #[serde(rename_all = "camelCase")]
    Finished {
        app_id: String,
        version: String,
    },
    #[serde(rename_all = "camelCase")]
    Failed {
        app_id: String,
        error: String,
    },
}

#[cfg(windows)]
pub async fn start_hub_update<F>(
    client: &reqwest::Client,
    app: &CatalogApp,
    mut on_event: F,
) -> Result<()>
where
    F: FnMut(InstallEvent),
{
    if app.package_type != PackageType::Msi {
        return Err(InstallerError::Other("The Hub update must be a Windows MSI package.".into()));
    }

    let dest = cache_dir()?.join(format!("hub-update-{}.msi", std::process::id()));
    let result = async {
        download_file(client, &app.download_url, &dest, app.sha256.as_deref(), |p| {
            on_event(InstallEvent::Downloading {
                app_id: app.id.clone(),
                downloaded_bytes: p.downloaded_bytes,
                total_bytes: p.total_bytes,
                speed_bps: p.speed_bps,
            });
        })
        .await?;
        on_event(InstallEvent::Verifying { app_id: app.id.clone() });

        let output = tokio::process::Command::new("powershell.exe")
            .creation_flags(0x08000000) // CREATE_NO_WINDOW
            .env("DESIGN_DEMO_HUB_UPDATE_MSI", &dest)
            .args(["-NoProfile", "-NonInteractive", "-Command", r#"
                $ErrorActionPreference = 'Stop'
                $msi = New-Object -ComObject WindowsInstaller.Installer
                $db = $msi.GetType().InvokeMember('OpenDatabase', 'InvokeMethod', $null, $msi, [object[]]@($env:DESIGN_DEMO_HUB_UPDATE_MSI, [int]0))
                $query = 'SELECT * FROM Property WHERE Property = ''ProductVersion'''
                $view = $db.GetType().InvokeMember('OpenView', 'InvokeMethod', $null, $db, @($query))
                $view.GetType().InvokeMember('Execute', 'InvokeMethod', $null, $view, $null)
                $record = $view.GetType().InvokeMember('Fetch', 'InvokeMethod', $null, $view, $null)
                $record.GetType().InvokeMember('StringData', 'GetProperty', $null, $record, @([int]2))
            "#])
            .output()
            .await?;
        if !output.status.success() {
            return Err(InstallerError::Other("Windows could not read the Hub update MSI.".into()));
        }
        let version = String::from_utf8_lossy(&output.stdout);
        if version.trim() != app.version.trim() {
            return Err(InstallerError::Other(format!(
                "The catalog lists v{}, but the installer contains v{}.",
                app.version.trim(),
                version.trim()
            )));
        }

        on_event(InstallEvent::Installing {
            app_id: app.id.clone(),
            detail: "Opening Windows Installer…".into(),
        });
        std::process::Command::new("msiexec.exe")
            .arg("/i")
            .arg(&dest)
            .arg("/norestart")
            .spawn()?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&dest).await;
        let _ = tokio::fs::remove_file(dest.with_extension("part")).await;
    }
    result
}

pub async fn install_app<F>(
    client: &reqwest::Client,
    app: &CatalogApp,
    config: &HubConfig,
    mut on_event: F,
) -> Result<InstalledRecord>
where
    F: FnMut(InstallEvent),
{
    let dest_file = cache_dir()?.join(&app.file);

    // 1. Stream download & compute SHA-256
    let app_id = app.id.clone();
    let _hash = download_file(
        client,
        &app.download_url,
        &dest_file,
        app.sha256.as_deref(),
        |p| {
            on_event(InstallEvent::Downloading {
                app_id: app_id.clone(),
                downloaded_bytes: p.downloaded_bytes,
                total_bytes: p.total_bytes,
                speed_bps: p.speed_bps,
            });
        },
    )
    .await?;

    on_event(InstallEvent::Verifying {
        app_id: app.id.clone(),
    });

    // 2. Install according to package type
    let record = match app.package_type {
        PackageType::PortableExe => {
            on_event(InstallEvent::Installing {
                app_id: app.id.clone(),
                detail: "Copying portable executable & creating Start Menu shortcut...".into(),
            });

            let target_dir = config.portable_install_dir.join(&app.id);
            tokio::fs::create_dir_all(&target_dir).await?;
            let target_exe = target_dir.join(&app.file);
            tokio::fs::copy(&dest_file, &target_exe).await?;

            if config.create_shortcuts {
                let _ = create_start_menu_shortcut(&app.title, &target_exe).await;
            }

            Ok(InstalledRecord {
                id: app.id.clone(),
                title: app.title.clone(),
                version: app.version.clone(),
                install_path: Some(target_dir),
                executable_path: Some(target_exe),
                uninstall_command: None,
                source: "hub".to_string(),
            })
        }
        PackageType::Msi => {
            on_event(InstallEvent::Installing {
                app_id: app.id.clone(),
                detail: "Running Windows Installer (msiexec /qn)...".into(),
            });

            let args = vec![
                "/i".to_string(),
                dest_file.to_string_lossy().to_string(),
                "/qn".to_string(),
                "/norestart".to_string(),
            ];
            let code = run_windows_command("msiexec.exe", &args, true).await?;
            if code != 0 && code != 3010 {
                return Err(InstallerError::InstallFailed {
                    code,
                    message: "msiexec failed or UAC was cancelled".into(),
                });
            }

            confirm_windows_install(app)
        }
        PackageType::SetupExe => {
            on_event(InstallEvent::Installing {
                app_id: app.id.clone(),
                detail: "Running silent setup installer (/S)...".into(),
            });

            let args = vec!["/S".to_string()];
            let code = run_windows_command(&dest_file.to_string_lossy(), &args, true).await?;
            if code != 0 && code != 3010 {
                return Err(InstallerError::InstallFailed {
                    code,
                    message: "Setup installer failed or UAC was cancelled".into(),
                });
            }

            confirm_windows_install(app)
        }
    };

    // Clean up cached installer file after install
    let _ = tokio::fs::remove_file(&dest_file).await;
    let record = record?;

    on_event(InstallEvent::Finished {
        app_id: app.id.clone(),
        version: record.version.clone(),
    });

    Ok(record)
}

fn confirm_windows_install(app: &CatalogApp) -> Result<InstalledRecord> {
    match_registry_app(app, &scan_installed_registry_apps())
        .filter(|record| !crate::is_newer(&app.version, &record.version))
        .ok_or_else(|| {
            InstallerError::Other(
                "Windows could not confirm the requested installation. Setup may have been cancelled."
                    .into(),
            )
        })
}

pub async fn uninstall_app(record: &InstalledRecord) -> Result<()> {
    if let Some(cmd_str) = &record.uninstall_command {
        // Run registry uninstall string through cmd /C (elevated)
        let args = vec!["/C".to_string(), cmd_str.clone()];
        let code = run_windows_command("cmd.exe", &args, true).await?;
        if code != 0 && code != 3010 {
            return Err(InstallerError::InstallFailed {
                code,
                message: "Uninstaller exited with non-zero status".into(),
            });
        }
    } else if let Some(dir) = &record.install_path {
        if dir.exists() {
            tokio::fs::remove_dir_all(dir).await?;
        }
        remove_start_menu_shortcut(&record.title).await;
    } else {
        return Err(InstallerError::Other(
            "No uninstall command or install directory recorded for this app".into(),
        ));
    }
    Ok(())
}

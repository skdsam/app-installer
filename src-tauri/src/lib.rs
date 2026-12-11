use installer_core::error::Result;
use installer_core::install::InstallEvent;
use installer_core::state::HubConfig;
use installer_core::{run_install, run_uninstall, AppView, HubEngine};
use tauri::{ipc::Channel, Manager, State};
use tokio::sync::Mutex;

pub struct AppState(pub Mutex<HubEngine>);

#[derive(Default)]
struct HubUpdateLock(Mutex<()>);

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CatalogSync {
    apps: Vec<AppView>,
    hub_version: String,
    hub_update_version: Option<String>,
}

#[tauri::command]
async fn sync_catalog(app: tauri::AppHandle, state: State<'_, AppState>) -> Result<CatalogSync> {
    let mut engine = state.0.lock().await;
    let (apps, latest_hub_version) = engine.sync_catalog().await?;
    let hub_version = &app.package_info().version;
    Ok(CatalogSync {
        apps,
        hub_version: hub_version.to_string(),
        hub_update_version: latest_hub_version
            .filter(|version| version.cmp_precedence(hub_version).is_gt())
            .map(|version| version.to_string()),
    })
}

#[tauri::command]
async fn list_apps(state: State<'_, AppState>) -> Result<Vec<AppView>> {
    let engine = state.0.lock().await;
    Ok(engine.list_apps())
}

#[cfg(windows)]
#[tauri::command]
async fn install_hub_update(
    app: tauri::AppHandle,
    on_event: Channel<InstallEvent>,
    state: State<'_, AppState>,
    update_lock: State<'_, HubUpdateLock>,
) -> Result<()> {
    let _guard = update_lock.0.try_lock().map_err(|_| {
        installer_core::error::InstallerError::Other("A Hub update is already in progress.".into())
    })?;
    let (release, client) = state.0.lock().await.get_hub_update(&app.package_info().version)?;
    installer_core::install::start_hub_update(&client, &release, |event| {
        let _ = on_event.send(event);
    })
    .await?;
    app.exit(0);
    Ok(())
}

#[cfg(not(windows))]
#[tauri::command]
async fn install_hub_update(_on_event: Channel<InstallEvent>) -> Result<()> {
    Err(installer_core::error::InstallerError::Other(
        "Hub updates are supported on Windows.".into(),
    ))
}

#[tauri::command]
async fn install_app(
    app_id: String,
    on_event: Channel<InstallEvent>,
    state: State<'_, AppState>,
) -> Result<Vec<AppView>> {
    let (app, config, client) = {
        let engine = state.0.lock().await;
        engine.get_app_for_install(&app_id)?
    };

    let result = run_install(&client, &app, &config, |ev| {
        let _ = on_event.send(ev);
    })
    .await;

    match result {
        Ok(record) => {
            let mut engine = state.0.lock().await;
            engine.record_installed(&app_id, record)?;
            Ok(engine.list_apps())
        }
        Err(err) => {
            let _ = on_event.send(InstallEvent::Failed {
                app_id,
                error: err.to_string(),
            });
            Err(err)
        }
    }
}

#[tauri::command]
async fn uninstall_app(app_id: String, state: State<'_, AppState>) -> Result<Vec<AppView>> {
    let record = {
        let engine = state.0.lock().await;
        engine.get_installed_record(&app_id)?
    };

    run_uninstall(&record).await?;

    let mut engine = state.0.lock().await;
    engine.record_uninstalled(&app_id)?;
    Ok(engine.list_apps())
}

#[tauri::command]
async fn launch_app(app_id: String, state: State<'_, AppState>) -> Result<()> {
    let engine = state.0.lock().await;
    engine.launch_app(&app_id)
}

#[tauri::command]
async fn get_config(state: State<'_, AppState>) -> Result<HubConfig> {
    let engine = state.0.lock().await;
    Ok(engine.config())
}

#[tauri::command]
async fn save_config(config: HubConfig, state: State<'_, AppState>) -> Result<HubConfig> {
    let mut engine = state.0.lock().await;
    engine.update_config(config)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let engine = HubEngine::new().expect("failed to initialize Design Demo Hub engine");

    tauri::Builder::default()
        .manage(AppState(Mutex::new(engine)))
        .manage(HubUpdateLock::default())
        .setup(|app| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.show();
                let _ = win.set_focus();
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            sync_catalog,
            list_apps,
            install_hub_update,
            install_app,
            uninstall_app,
            launch_app,
            get_config,
            save_config
        ])
        .run(tauri::generate_context!())
        .expect("error while running Design Demo Hub");
}

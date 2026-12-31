use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::{ipc::Response, AppHandle, Manager};
mod data_contract;
mod local_store;
use local_store::{atomic_write, lock_file, LocalStore, SaveResult, Snapshot};

const TARGET_PREFIX: &str = "特气每日用量记录表";
const MAX_WORKBOOK_BYTES: u64 = 50 * 1024 * 1024;

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppConfig {
    source_directory: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkbookInfo {
    name: String,
    last_modified: u128,
    size: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppStatus {
    ok: bool,
    source_directory: Option<String>,
    latest_workbook: Option<WorkbookInfo>,
    has_saved_data: bool,
    warning: Option<String>,
}

fn app_config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|error| format!("无法定位配置目录：{error}"))
}

fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|error| format!("无法定位数据目录：{error}"))
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_config_dir(app)?.join("config.json"))
}

fn data_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("gas_report_data.json"))
}

fn read_config(app: &AppHandle) -> AppConfig {
    let Ok(path) = config_path(app) else {
        return AppConfig::default();
    };
    let Ok(file) = fs::File::open(path) else {
        return AppConfig::default();
    };
    let mut text = String::new();
    if file.take(1024 * 1024).read_to_string(&mut text).is_err() {
        return AppConfig::default();
    }
    serde_json::from_str(&text).unwrap_or_default()
}

fn write_config(app: &AppHandle, config: &AppConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let text = serde_json::to_string_pretty(config).map_err(|error| error.to_string())?;
    atomic_write(&path, text.as_bytes()).map_err(|error| format!("无法写入配置：{error}"))
}

fn workbook_year(path: &Path) -> Option<u16> {
    let name = path.file_name()?.to_str()?;
    let (stem, extension) = name.rsplit_once('.')?;
    if !matches!(
        extension.to_ascii_lowercase().as_str(),
        "xlsx" | "xlsm" | "xls"
    ) {
        return None;
    }
    let (year, suffix) = stem.strip_prefix(TARGET_PREFIX)?.split_once("年最新版")?;
    if year.len() != 4 || !year.starts_with("20") || !year.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    if !suffix.is_empty() {
        let digits = suffix.trim_start().strip_prefix('(')?.strip_suffix(')')?;
        if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
    }
    year.parse().ok()
}

fn workbook_info(path: &Path) -> Result<WorkbookInfo, String> {
    let metadata = fs::metadata(path).map_err(|error| format!("无法读取文件信息：{error}"))?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    Ok(WorkbookInfo {
        name: path
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or_default()
            .to_string(),
        last_modified: modified,
        size: metadata.len(),
    })
}

fn matching_workbooks(directory: &Path) -> Result<Vec<PathBuf>, String> {
    if !directory.exists() || !directory.is_dir() {
        return Err(format!("不是有效目录：{}", directory.display()));
    }
    let mut files = Vec::new();
    for entry in fs::read_dir(directory).map_err(|error| format!("无法读取目录：{error}"))? {
        let path = entry.map_err(|error| error.to_string())?.path();
        if let Some(year) = workbook_year(&path) {
            if let Ok(meta) = fs::metadata(&path) {
                if meta.is_file() {
                    files.push((year, meta.modified().ok(), path));
                }
            }
        }
    }
    files.sort_by(|a, b| b.cmp(a));
    Ok(files.into_iter().map(|(_, _, path)| path).collect())
}

fn latest_workbook(directory: &Path) -> Result<Option<PathBuf>, String> {
    Ok(matching_workbooks(directory)?.into_iter().next())
}

fn app_status(app: &AppHandle) -> Result<AppStatus, String> {
    let config = read_config(app);
    let lookup = config
        .source_directory
        .as_deref()
        .map(|directory| {
            latest_workbook(Path::new(directory))?
                .map(|path| workbook_info(&path))
                .transpose()
        })
        .transpose();
    let (latest, warning) = match lookup {
        Ok(value) => (value.flatten(), None),
        Err(error) => (None, Some(error)),
    };
    Ok(AppStatus {
        ok: true,
        source_directory: config.source_directory,
        latest_workbook: latest,
        has_saved_data: data_path(app).map(|path| path.exists()).unwrap_or(false),
        warning,
    })
}

#[tauri::command]
async fn get_app_status(app: AppHandle) -> Result<AppStatus, String> {
    tauri::async_runtime::spawn_blocking(move || app_status(&app))
        .await
        .map_err(|error| format!("读取来源任务未完成：{error}"))?
}

#[tauri::command]
async fn set_source_directory(app: AppHandle, path: String) -> Result<AppStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let directory = PathBuf::from(path.trim());
        if !directory.exists() || !directory.is_dir() {
            return Err(format!("不是有效目录：{}", directory.display()));
        }
        let _lock = lock_file(&config_path(&app)?.with_extension("lock"))?;
        let mut config = read_config(&app);
        config.source_directory = Some(directory.to_string_lossy().to_string());
        write_config(&app, &config)?;
        app_status(&app)
    })
    .await
    .map_err(|error| format!("保存来源任务未完成：{error}"))?
}

#[tauri::command]
async fn read_latest_workbook(app: AppHandle) -> Result<Response, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let config = read_config(&app);
        let source = config
            .source_directory
            .ok_or_else(|| "尚未选择下载目录".to_string())?;
        let latest = latest_workbook(&PathBuf::from(source))?
            .ok_or_else(|| "未找到特气每日用量记录表（20xx年最新版）".to_string())?;
        let size = fs::metadata(&latest)
            .map_err(|error| format!("无法读取 Excel 信息：{error}"))?
            .len();
        if size > MAX_WORKBOOK_BYTES {
            return Err("Excel 文件超过 50 MB，请精简后重新导入".to_string());
        }
        let mut bytes = Vec::new();
        fs::File::open(&latest)
            .map_err(|error| format!("无法读取 Excel：{error}"))?
            .take(MAX_WORKBOOK_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|error| error.to_string())?;
        if bytes.len() as u64 > MAX_WORKBOOK_BYTES {
            return Err("Excel 文件超过 50 MB，请精简后重新导入".to_string());
        }
        Ok(Response::new(bytes))
    })
    .await
    .map_err(|error| format!("读取表格任务未完成：{error}"))?
}

#[tauri::command]
async fn save_parsed_data(
    app: AppHandle,
    data: serde_json::Value,
    expected_revision: u64,
) -> Result<SaveResult, String> {
    // Validation, lock waits and disk I/O must not block the window's event loop.
    tauri::async_runtime::spawn_blocking(move || {
        LocalStore {
            path: data_path(&app)?,
        }
        .save(data, expected_revision)
    })
    .await
    .map_err(|error| format!("保存任务未完成：{error}"))?
}

#[tauri::command]
async fn load_saved_data(app: AppHandle) -> Result<Snapshot, String> {
    tauri::async_runtime::spawn_blocking(move || {
        LocalStore {
            path: data_path(&app)?,
        }
        .load()
    })
    .await
    .map_err(|error| format!("加载任务未完成：{error}"))?
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![
            get_app_status,
            set_source_directory,
            read_latest_workbook,
            save_parsed_data,
            load_saved_data,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GasReport");
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn directory_prefers_year_then_modification_time() {
        let root = std::env::temp_dir().join(format!(
            "gasreport-year-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let expected = "特气每日用量记录表2027年最新版 (2).xlsx";
        for (index, name) in [
            "特气每日用量记录表2027年最新版.xlsx",
            expected,
            "特气每日用量记录表2026年最新版.xlsx",
        ]
        .iter()
        .enumerate()
        {
            let file = fs::File::create(root.join(name)).unwrap();
            file.set_modified(
                UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000 + index as u64 * 10),
            )
            .unwrap();
        }
        let found = latest_workbook(&root).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(found, Some(root.join(expected)));
    }

    #[test]
    fn workbook_names_match_browser_rules() {
        for (name, year) in [
            ("特气每日用量记录表2026年最新版.xlsx", 2026),
            ("特气每日用量记录表2027年最新版 (2).XLSX", 2027),
            ("特气每日用量记录表2030年最新版(10).xlsm", 2030),
            ("特气每日用量记录表2099年最新版.xls", 2099),
        ] {
            assert_eq!(workbook_year(Path::new(name)), Some(year));
        }
        for name in [
            "特气每日用量记录表2027年最新版(backup).xlsx",
            "~$特气每日用量记录表2026年最新版.xlsx",
            "特气每日用量记录表2026年最新版() .xlsx",
            "特气每日用量记录表2026年最新版(2)extra.xlsx",
            "特气每日用量记录表26年最新版.xlsx",
            "特气每日用量记录表2100年最新版.xlsx",
            "特气每日用量记录表20甲年最新版.xlsx",
        ] {
            assert_eq!(workbook_year(Path::new(name)), None);
        }
    }
}

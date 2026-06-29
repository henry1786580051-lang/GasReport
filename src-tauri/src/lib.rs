use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::{ipc::Response, AppHandle, Manager};

const TARGET_PREFIX: &str = "特气每日用量记录表2026年最新版";
const DATA_ALGORITHM_VERSION: u64 = 2;
const MAX_WORKBOOK_BYTES: u64 = 50 * 1024 * 1024;
const MAX_SAVED_DATA_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppConfig {
    source_directory: Option<String>,
    last_workbook_name: Option<String>,
    last_imported_at: Option<String>,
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
    let Ok(text) = fs::read_to_string(path) else {
        return AppConfig::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

fn write_file_safely(path: &Path, contents: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建目录：{error}"))?;
    }
    let temporary = path.with_extension("tmp");
    fs::write(&temporary, contents).map_err(|error| format!("无法写入临时文件：{error}"))?;
    if let Err(first_error) = fs::rename(&temporary, path) {
        // Windows cannot replace an existing file with rename. The completed
        // temporary file is retained until the old cache has been removed.
        if path.exists() {
            fs::remove_file(path).map_err(|error| format!("无法替换旧文件：{error}"))?;
            fs::rename(&temporary, path).map_err(|error| format!("无法保存文件：{error}"))?;
        } else {
            return Err(format!("无法保存文件：{first_error}"));
        }
    }
    Ok(())
}

fn write_config(app: &AppHandle, config: &AppConfig) -> Result<(), String> {
    let path = config_path(app)?;
    let text = serde_json::to_string_pretty(config).map_err(|error| error.to_string())?;
    write_file_safely(&path, text.as_bytes()).map_err(|error| format!("无法写入配置：{error}"))
}

fn is_target_workbook(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    if name.starts_with("~$") {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let valid_ext = lower.ends_with(".xlsx") || lower.ends_with(".xlsm") || lower.ends_with(".xls");
    if !valid_ext {
        return false;
    }
    let stem = name.rsplit_once('.').map(|pair| pair.0).unwrap_or(name);
    stem == TARGET_PREFIX
        || (stem.starts_with(TARGET_PREFIX)
            && stem[TARGET_PREFIX.len()..].trim_start().starts_with('(')
            && stem.trim_end().ends_with(')'))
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
        if path.is_file() && is_target_workbook(&path) {
            files.push(path);
        }
    }
    files.sort_by(|a, b| {
        let a_modified = fs::metadata(a).and_then(|meta| meta.modified()).ok();
        let b_modified = fs::metadata(b).and_then(|meta| meta.modified()).ok();
        b_modified
            .cmp(&a_modified)
            .then_with(|| b.file_name().cmp(&a.file_name()))
    });
    Ok(files)
}

fn latest_workbook(directory: &Path) -> Result<Option<PathBuf>, String> {
    Ok(matching_workbooks(directory)?.into_iter().next())
}

#[tauri::command]
fn get_app_status(app: AppHandle) -> Result<AppStatus, String> {
    let config = read_config(&app);
    let latest = config
        .source_directory
        .as_deref()
        .map(PathBuf::from)
        .and_then(|directory| latest_workbook(&directory).ok().flatten())
        .and_then(|path| workbook_info(&path).ok());
    Ok(AppStatus {
        ok: true,
        source_directory: config.source_directory,
        latest_workbook: latest,
        has_saved_data: data_path(&app).map(|path| path.exists()).unwrap_or(false),
    })
}

#[tauri::command]
fn set_source_directory(app: AppHandle, path: String) -> Result<AppStatus, String> {
    let directory = PathBuf::from(path.trim());
    if !directory.exists() || !directory.is_dir() {
        return Err(format!("不是有效目录：{}", directory.display()));
    }
    let mut config = read_config(&app);
    config.source_directory = Some(directory.to_string_lossy().to_string());
    write_config(&app, &config)?;
    get_app_status(app)
}

#[tauri::command]
fn read_latest_workbook(app: AppHandle) -> Result<Response, String> {
    let config = read_config(&app);
    let source = config
        .source_directory
        .ok_or_else(|| "尚未选择下载目录".to_string())?;
    let latest = latest_workbook(&PathBuf::from(source))?
        .ok_or_else(|| "未找到特气每日用量记录表2026年最新版".to_string())?;
    let size = fs::metadata(&latest)
        .map_err(|error| format!("无法读取 Excel 信息：{error}"))?
        .len();
    if size > MAX_WORKBOOK_BYTES {
        return Err("Excel 文件超过 50 MB，请精简后重新导入".to_string());
    }
    let bytes = fs::read(&latest).map_err(|error| format!("无法读取 Excel：{error}"))?;
    Ok(Response::new(bytes))
}

fn validate_parsed_data(data: &serde_json::Value) -> Result<(), String> {
    if data
        .get("algorithmVersion")
        .and_then(|value| value.as_u64())
        != Some(DATA_ALGORITHM_VERSION)
    {
        return Err("数据算法版本不受支持".to_string());
    }
    for key in ["gases", "daily", "inventory", "units", "months", "years"] {
        if !data.get(key).is_some_and(serde_json::Value::is_array) {
            return Err(format!("解析数据缺少有效字段：{key}"));
        }
    }
    if data
        .get("gases")
        .and_then(|value| value.as_array())
        .is_none_or(Vec::is_empty)
        || data
            .get("daily")
            .and_then(|value| value.as_array())
            .is_none_or(Vec::is_empty)
    {
        return Err("解析数据为空，拒绝覆盖本地缓存".to_string());
    }
    Ok(())
}

#[tauri::command]
fn save_parsed_data(app: AppHandle, data: serde_json::Value) -> Result<(), String> {
    validate_parsed_data(&data)?;
    let path = data_path(&app)?;
    let text = serde_json::to_string_pretty(&data).map_err(|error| error.to_string())?;
    if text.len() > MAX_SAVED_DATA_BYTES {
        return Err("解析数据超过 32 MB，拒绝写入本地缓存".to_string());
    }
    write_file_safely(&path, text.as_bytes())
        .map_err(|error| format!("无法保存解析数据：{error}"))?;

    let mut config = read_config(&app);
    config.last_workbook_name = data
        .get("sourceWorkbook")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    config.last_imported_at = data
        .get("generatedAt")
        .and_then(|value| value.as_str())
        .map(|value| value.to_string());
    write_config(&app, &config)
}

#[tauri::command]
fn load_saved_data(app: AppHandle) -> Result<Option<serde_json::Value>, String> {
    let path = data_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(path).map_err(|error| format!("无法读取本地数据：{error}"))?;
    let data = serde_json::from_str(&text).map_err(|error| format!("本地数据格式错误：{error}"))?;
    Ok(Some(data))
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

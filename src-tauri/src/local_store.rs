use crate::data_contract::{validate_data, MAX_DATA_BYTES};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

pub fn lock_file(path: &Path) -> Result<File, String> {
    fs::create_dir_all(path.parent().ok_or("无法定位数据目录")?).map_err(|e| e.to_string())?;
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|e| e.to_string())?;
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25))
            }
            Err(error) => return Err(format!("本地数据正在保存或不可锁定：{error}")),
        }
    }
}

pub fn atomic_write(path: &Path, contents: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or("无法定位保存目录")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let temporary = parent.join(format!(
        ".gasreport-{}-{}-{}.tmp",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
        file.write_all(contents).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        drop(file);
        // std::fs::rename replaces on both Unix and Windows. Never delete the
        // destination on failure: it may be another instance's committed data.
        fs::rename(&temporary, path).map_err(|e| format!("无法原子保存文件，原数据已保留：{e}"))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn read_value(path: &Path) -> Result<Value, String> {
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(|e| e.to_string())?
        .take((MAX_DATA_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_DATA_BYTES {
        return Err("本地数据超过 64 MiB，已停止加载".into());
    }
    serde_json::from_slice(&bytes).map_err(|e| e.to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub storage_version: u32,
    pub revision: u64,
    pub data: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SaveResult {
    pub ok: bool,
    pub revision: u64,
}

pub struct LocalStore {
    pub path: PathBuf,
}

impl LocalStore {
    fn backup(&self) -> PathBuf {
        self.path.with_extension("backup.json")
    }
    fn read_snapshot(path: &Path) -> Result<Snapshot, String> {
        let value = read_value(path)?;
        let snapshot = if value.get("storageVersion").is_some() {
            if value.get("data").is_none() {
                return Err("本地快照缺少数据字段".into());
            }
            serde_json::from_value::<Snapshot>(value).map_err(|e| e.to_string())?
        } else {
            // v5 used a bare data object. Keep all local corrections during migration.
            Snapshot {
                storage_version: 1,
                revision: 1,
                data: Some(value),
                warning: None,
            }
        };
        if snapshot.storage_version != 1
            || snapshot.revision == 0
            || snapshot.revision > 9_007_199_254_740_991
        {
            return Err("本地快照修订号无效".into());
        }
        if let Some(data) = &snapshot.data {
            validate_data(data, true)?;
        }
        Ok(snapshot)
    }
    fn read_locked(&self) -> Result<Snapshot, String> {
        if !self.path.exists() && !self.backup().exists() {
            return Ok(Snapshot {
                storage_version: 1,
                revision: 0,
                data: None,
                warning: None,
            });
        }
        if self.path.exists() {
            if let Ok(snapshot) = Self::read_snapshot(&self.path) {
                return Ok(snapshot);
            }
        }
        let backup = Self::read_snapshot(&self.backup()).ok();
        let revision = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        if self.path.exists() {
            // Preserve the damaged file, then establish a new revision so old
            // instances cannot overwrite a recovered snapshot using a stale token.
            fs::copy(
                &self.path,
                self.path.with_extension(format!("corrupt-{revision}")),
            )
            .map_err(|e| format!("无法保留损坏缓存：{e}"))?;
        }
        let restored = backup.as_ref().is_some_and(|s| s.data.is_some());
        let snapshot = Snapshot {
            storage_version: 1,
            revision: revision.max(backup.as_ref().map_or(0, |s| s.revision) + 1),
            data: backup.and_then(|s| s.data),
            warning: Some(
                if restored {
                    "缓存不兼容或损坏，已恢复上一份有效备份；请核对最新日期。"
                } else {
                    "缓存不兼容或损坏，已隔离保留原文件，请重新导入 Excel。"
                }
                .into(),
            ),
        };
        atomic_write(
            &self.path,
            &serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?,
        )?;
        Ok(snapshot)
    }
    pub fn load(&self) -> Result<Snapshot, String> {
        let _lock = lock_file(&self.path.with_extension("lock"))?;
        self.read_locked()
    }
    pub fn save(&self, data: Value, expected_revision: u64) -> Result<SaveResult, String> {
        validate_data(&data, false)?;
        let _lock = lock_file(&self.path.with_extension("lock"))?;
        let current = self.read_locked()?;
        if expected_revision != current.revision {
            return Err(
                "REVISION_CONFLICT: 本地数据已被其他窗口更新，本次未覆盖。请重新加载后再操作。"
                    .into(),
            );
        }
        if current.revision >= 9_007_199_254_740_991 {
            return Err("本地修订号超出有效范围，请恢复备份".into());
        }
        let snapshot = Snapshot {
            storage_version: 1,
            revision: current.revision + 1,
            data: Some(data),
            warning: None,
        };
        let bytes = serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?;
        if bytes.len() > MAX_DATA_BYTES {
            return Err("解析数据超过 64 MiB，拒绝写入本地缓存".into());
        }
        if current.data.is_some() {
            atomic_write(
                &self.backup(),
                &serde_json::to_vec(&current).map_err(|e| e.to_string())?,
            )?;
        }
        atomic_write(&self.path, &bytes)?;
        // All metadata travels with the snapshot. No fallible writes occur after commit.
        Ok(SaveResult {
            ok: true,
            revision: snapshot.revision,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Barrier};
    static TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);
    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "gasreport-tests-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            // Clock resolution alone cannot isolate concurrently running tests.
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn store(&self) -> LocalStore {
            LocalStore {
                path: self.0.join("state.json"),
            }
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn fixture() -> Value {
        serde_json::from_str(include_str!("../../tests/fixtures/snapshot.json")).unwrap()
    }

    #[test]
    fn parallel_tests_have_exclusive_directories() {
        let gate = Arc::new(Barrier::new(32));
        let workers: Vec<_> = (0..32)
            .map(|_| {
                let gate = Arc::clone(&gate);
                std::thread::spawn(move || {
                    gate.wait();
                    TestDir::new()
                })
            })
            .collect();
        let directories: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        let paths: std::collections::HashSet<_> = directories.iter().map(|dir| &dir.0).collect();
        assert_eq!(paths.len(), directories.len());
    }

    #[test]
    fn concurrent_atomic_writes_never_remove_committed_file() {
        let directory = TestDir::new();
        for _ in 0..100 {
            let gate = Arc::new(Barrier::new(2));
            let mut workers = Vec::new();
            for byte in [b'A', b'B'] {
                let gate = Arc::clone(&gate);
                let path = directory.0.join("race.json");
                workers.push(std::thread::spawn(move || {
                    gate.wait();
                    atomic_write(&path, &vec![byte; 65_536])
                }));
            }
            for worker in workers {
                worker.join().unwrap().unwrap();
            }
            let bytes = fs::read(directory.0.join("race.json")).unwrap();
            assert_eq!(bytes.len(), 65_536);
            assert!(bytes.iter().all(|byte| *byte == bytes[0]));
        }
    }

    #[test]
    fn competing_snapshots_have_one_winner() {
        let directory = TestDir::new();
        let gate = Arc::new(Barrier::new(2));
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let gate = Arc::clone(&gate);
                let store = directory.store();
                std::thread::spawn(move || {
                    gate.wait();
                    store.save(fixture(), 0)
                })
            })
            .collect();
        let outcomes: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
        assert!(outcomes
            .iter()
            .filter_map(|result| result.as_ref().err())
            .all(|e| e.contains("REVISION_CONFLICT")));
        assert_eq!(directory.store().load().unwrap().revision, 1);
    }

    #[test]
    fn stale_snapshot_cannot_overwrite_decisions() {
        let directory = TestDir::new();
        let store = directory.store();
        store.save(fixture(), 0).unwrap();
        let mut newer = fixture();
        newer["sourceWorkbook"] = "synthetic-newer.xlsx".into();
        store.save(newer.clone(), 1).unwrap();
        assert!(store
            .save(fixture(), 1)
            .unwrap_err()
            .contains("REVISION_CONFLICT"));
        assert_eq!(store.load().unwrap().data.unwrap(), newer);
    }

    #[test]
    fn failed_backup_leaves_primary_untouched() {
        let directory = TestDir::new();
        let store = directory.store();
        store.save(fixture(), 0).unwrap();
        let before = fs::read(&store.path).unwrap();
        fs::create_dir(store.backup()).unwrap();
        assert!(store.save(fixture(), 1).is_err());
        assert_eq!(fs::read(&store.path).unwrap(), before);
    }

    #[test]
    fn corrupted_cache_recovers_backup_and_invalidates_old_revisions() {
        let directory = TestDir::new();
        let store = directory.store();
        store.save(fixture(), 0).unwrap();
        store.save(fixture(), 1).unwrap();
        fs::write(&store.path, b"broken").unwrap();
        let recovered = store.load().unwrap();
        assert!(recovered.revision > 2);
        assert_eq!(recovered.data.unwrap(), fixture());
        assert!(recovered.warning.is_some());
        assert!(store.save(fixture(), 2).is_err());
        assert!(store.save(fixture(), recovered.revision).is_ok());
    }

    #[test]
    fn broken_cache_without_backup_still_allows_import() {
        let directory = TestDir::new();
        let store = directory.store();
        fs::write(&store.path, b"broken").unwrap();
        let empty = store.load().unwrap();
        assert!(empty.data.is_none());
        assert!(empty.warning.is_some());
        assert!(store.save(fixture(), empty.revision).is_ok());
    }

    #[test]
    fn snapshot_missing_data_is_not_treated_as_an_empty_database() {
        let directory = TestDir::new();
        let store = directory.store();
        store.save(fixture(), 0).unwrap();
        store.save(fixture(), 1).unwrap();
        fs::write(&store.path, br#"{"storageVersion":1,"revision":2}"#).unwrap();
        let recovered = store.load().unwrap();
        assert_eq!(recovered.data.unwrap(), fixture());
        assert!(recovered.warning.is_some());
    }

    #[test]
    fn legacy_data_and_corrections_survive_migration() {
        let directory = TestDir::new();
        let store = directory.store();
        let mut data = fixture();
        data["algorithmVersion"] = 5.into();
        let correction: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/correction.json")).unwrap();
        data["dataCorrections"] = serde_json::json!([correction]);
        fs::write(&store.path, serde_json::to_vec(&data).unwrap()).unwrap();
        let snapshot = store.load().unwrap();
        assert_eq!(snapshot.revision, 1);
        assert_eq!(snapshot.data.unwrap(), data);
    }

    #[test]
    fn child_writer() {
        if let Ok(path) = std::env::var("GASREPORT_TEST_STORE") {
            let result = LocalStore {
                path: PathBuf::from(path),
            }
            .save(fixture(), 0);
            assert!(result.is_ok() || result.unwrap_err().contains("REVISION_CONFLICT"));
        }
    }

    #[test]
    fn independent_processes_share_revision_lock() {
        let directory = TestDir::new();
        let executable = std::env::current_exe().unwrap();
        let mut children: Vec<_> = (0..2)
            .map(|_| {
                std::process::Command::new(&executable)
                    .args(["--exact", "local_store::tests::child_writer"])
                    .env("GASREPORT_TEST_STORE", directory.store().path)
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .unwrap()
            })
            .collect();
        for child in &mut children {
            assert!(child.wait().unwrap().success());
        }
        assert_eq!(directory.store().load().unwrap().revision, 1);
    }
}

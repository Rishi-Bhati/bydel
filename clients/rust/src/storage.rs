//! Storage adapters for the single JSON blob described in the client spec.

use std::fmt;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// Persists the client's JSON state blob.
///
/// Implementations are synchronous: the client loads the blob once when it is
/// constructed and keeps a copy in memory, so [`crate::Bydel::state`] and
/// [`crate::Bydel::prompt`] never block on I/O. `set` is called after every
/// state change. A storage failure must not panic; the in-memory state stays
/// authoritative for the current run.
pub trait Storage {
    /// Return the stored blob, or `None` when nothing is stored yet.
    fn get(&self) -> Option<String>;

    /// Replace the stored blob.
    fn set(&self, value: &str);
}

impl Storage for Arc<dyn Storage> {
    fn get(&self) -> Option<String> {
        (**self).get()
    }

    fn set(&self, value: &str) {
        (**self).set(value);
    }
}

/// In-memory storage, useful for tests, short-lived processes, and previews.
///
/// Its `Debug` output leaves out the blob, which holds the sign-up token.
#[derive(Default, Clone)]
pub struct MemoryStorage {
    value: Arc<Mutex<Option<String>>>,
}

impl fmt::Debug for MemoryStorage {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("MemoryStorage")
            .finish_non_exhaustive()
    }
}

impl MemoryStorage {
    /// An empty store.
    pub fn new() -> Self {
        Self::default()
    }

    /// A store pre-seeded with a JSON blob (as stored by a previous run).
    pub fn with_value(value: impl Into<String>) -> Self {
        Self {
            value: Arc::new(Mutex::new(Some(value.into()))),
        }
    }

    /// Read the current blob, for assertions in tests and diagnostics.
    pub fn snapshot(&self) -> Option<String> {
        self.lock().clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.value
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }
}

impl Storage for MemoryStorage {
    fn get(&self) -> Option<String> {
        self.snapshot()
    }

    fn set(&self, value: &str) {
        *self.lock() = Some(value.to_owned());
    }
}

/// Stores the blob as a JSON file, creating parent directories as needed.
///
/// Writes go to a temporary file next to the target and are then renamed, so a
/// crash or a full disk cannot leave a truncated blob behind. On Unix only the file's
/// owner may read and write it, because the blob holds the sign-up token.
#[derive(Debug, Clone)]
pub struct FileStorage {
    path: PathBuf,
}

impl FileStorage {
    /// Store the blob at `path`.
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// The file this adapter reads and writes.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Storage for FileStorage {
    fn get(&self) -> Option<String> {
        fs::read_to_string(&self.path).ok()
    }

    fn set(&self, value: &str) {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                let _ = fs::create_dir_all(parent);
            }
        }

        // Threads and processes may write at the same time, each to a file of its own.
        static WRITES: AtomicUsize = AtomicUsize::new(0);
        let mut temporary = self.path.clone().into_os_string();
        temporary.push(format!(
            ".tmp-{}-{}",
            std::process::id(),
            WRITES.fetch_add(1, Ordering::Relaxed)
        ));
        let temporary = PathBuf::from(temporary);

        if write_private(&temporary, value).is_err() {
            // No room, say. A direct write would empty the last good state first.
            let _ = fs::remove_file(&temporary);
            return;
        }
        if fs::rename(&temporary, &self.path).is_err() {
            // Windows refuses while another program has the file open. The disk had
            // room a moment ago, so write directly rather than lose the update.
            let _ = write_private(&self.path, value);
            let _ = fs::remove_file(&temporary);
        }
    }
}

fn write_private(path: &Path, value: &str) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    // The mode above only counts for a new file. Some file systems have no
    // permissions to set, and there the state must still be saved.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = file.set_permissions(fs::Permissions::from_mode(0o600));
    }
    file.write_all(value.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_storage_round_trips() {
        let storage = MemoryStorage::new();
        assert_eq!(storage.get(), None);
        storage.set("{\"schema_version\":1}");
        assert_eq!(storage.get().as_deref(), Some("{\"schema_version\":1}"));
    }

    fn test_directory() -> PathBuf {
        std::env::temp_dir().join(format!(
            "bydel-storage-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    #[cfg(unix)]
    #[test]
    fn file_storage_is_private_to_its_owner() {
        use std::os::unix::fs::PermissionsExt;

        let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let open_to_all = |path: &Path| {
            fs::write(path, "{}").unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
        };
        let directory = test_directory();
        fs::create_dir_all(&directory).unwrap();

        // Some file systems (NTFS, FAT) ignore permissions: nothing to test there.
        let probe = directory.join("probe");
        fs::write(&probe, "").unwrap();
        let _ = fs::set_permissions(&probe, fs::Permissions::from_mode(0o600));
        if mode(&probe) != 0o600 {
            eprintln!("skipped: {} has no permissions", directory.display());
            let _ = fs::remove_dir_all(&directory);
            return;
        }

        let created = directory.join("new.json");
        FileStorage::new(&created).set("{}");
        assert_eq!(mode(&created), 0o600);

        // Written by an older version.
        let replaced = directory.join("old.json");
        open_to_all(&replaced);
        FileStorage::new(&replaced).set("{\"schema_version\":1}");
        assert_eq!(mode(&replaced), 0o600);

        // The direct write used when the rename fails.
        let direct = directory.join("direct.json");
        open_to_all(&direct);
        write_private(&direct, "{}").unwrap();
        assert_eq!(mode(&direct), 0o600);

        let _ = fs::remove_dir_all(&directory);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn file_storage_keeps_the_last_state_when_it_cannot_write_a_new_one() {
        // File names end at 255 bytes: this one fits, a temporary file next to it does not.
        let directory = test_directory();
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("s".repeat(250));
        fs::write(&path, "last good state").unwrap();
        FileStorage::new(&path).set("new state");
        assert_eq!(fs::read_to_string(&path).unwrap(), "last good state");
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn file_storage_survives_writes_from_many_threads() {
        let directory = test_directory();
        let path = directory.join("bydel.json");
        let threads: Vec<_> = (1..=8)
            .map(|n: usize| {
                let storage = FileStorage::new(&path);
                std::thread::spawn(move || {
                    let value = n.to_string().repeat(n * 20_000);
                    for _ in 0..50 {
                        storage.set(&value);
                        // Some file systems (NTFS on Linux) hide the file for a
                        // moment while it is replaced.
                        let Some(stored) = storage.get() else {
                            continue;
                        };
                        let first = &stored[..1];
                        let size = first.parse::<usize>().unwrap() * 20_000;
                        assert_eq!(stored.len(), size);
                        assert!(stored.chars().all(|c| first.starts_with(c)));
                    }
                })
            })
            .collect();
        for thread in threads {
            thread.join().unwrap();
        }
        // One whole state is left, and no temporary file.
        assert!(FileStorage::new(&path).get().unwrap().len() >= 20_000);
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);
        let _ = fs::remove_dir_all(&directory);
    }

    #[test]
    fn file_storage_round_trips() {
        let directory = test_directory();
        let path = directory.join("nested").join("bydel.json");
        let storage = FileStorage::new(&path);
        assert_eq!(storage.get(), None);
        storage.set("{\"schema_version\":1}");
        assert_eq!(storage.get().as_deref(), Some("{\"schema_version\":1}"));
        assert_eq!(storage.path(), path.as_path());
        let _ = fs::remove_dir_all(&directory);
    }
}

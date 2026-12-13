//! Storage adapters for the single JSON blob described in the client spec.

use std::fs;
use std::path::{Path, PathBuf};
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
#[derive(Debug, Default, Clone)]
pub struct MemoryStorage {
    value: Arc<Mutex<Option<String>>>,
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
/// crash mid-write cannot leave a truncated blob behind.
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

        let mut temporary = self.path.clone().into_os_string();
        temporary.push(format!(".tmp-{}", std::process::id()));
        let temporary = PathBuf::from(temporary);

        if fs::write(&temporary, value).is_ok() {
            if fs::rename(&temporary, &self.path).is_ok() {
                return;
            }
            let _ = fs::remove_file(&temporary);
        }
        // Rename can fail on some platforms when the target exists; fall back to
        // a direct write rather than losing the update.
        let _ = fs::write(&self.path, value);
    }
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

    #[test]
    fn file_storage_round_trips() {
        let directory = std::env::temp_dir().join(format!(
            "bydel-storage-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = directory.join("nested").join("bydel.json");
        let storage = FileStorage::new(&path);
        assert_eq!(storage.get(), None);
        storage.set("{\"schema_version\":1}");
        assert_eq!(storage.get().as_deref(), Some("{\"schema_version\":1}"));
        assert_eq!(storage.path(), path.as_path());
        let _ = fs::remove_dir_all(&directory);
    }
}

use crate::Result;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rusqlite::Connection;
use std::{
    fs::OpenOptions,
    io::Read,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    time::Duration,
};

const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

pub fn open(path: &Path, encoded_key: Option<&str>) -> Result<Connection> {
    let key = encoded_key.map(decode_key).transpose()?;
    let mut file = OpenOptions::new()
        .create(true)
        .read(true)
        .append(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| "storage_failed")?;
    let metadata = file.metadata().map_err(|_| "storage_failed")?;
    if !metadata.is_file() || metadata.permissions().mode() & 0o077 != 0 {
        return Err("private_storage_required");
    }
    if metadata.len() > 0 {
        let mut header = [0; SQLITE_HEADER.len()];
        file.read_exact(&mut header)
            .map_err(|_| "state_database_invalid")?;
        match (&header == SQLITE_HEADER, key.is_some()) {
            (true, true) => return Err("state_migration_required"),
            (false, false) => return Err("state_key_required"),
            _ => {}
        }
    }
    drop(file);

    let connection = Connection::open(path).map_err(|_| "storage_failed")?;
    connection
        .busy_timeout(Duration::from_millis(1500))
        .map_err(|_| "storage_failed")?;
    if let Some(key) = key {
        let version = connection
            .query_row("PRAGMA cipher_version", [], |row| row.get::<_, String>(0))
            .map_err(|_| "state_cipher_unavailable")?;
        if version.is_empty() {
            return Err("state_cipher_unavailable");
        }
        connection
            .pragma_update(None, "key", key)
            .map_err(|_| "state_unlock_failed")?;
        connection
            .pragma_update(None, "cipher_memory_security", true)
            .map_err(|_| "state_cipher_unavailable")?;
    }
    // SQLCipher checks the supplied key on the first read of a database page.
    connection
        .query_row("SELECT COUNT(*) FROM sqlite_schema", [], |row| {
            row.get::<_, i64>(0)
        })
        .map_err(|_| {
            if encoded_key.is_some() {
                "state_unlock_failed"
            } else {
                "storage_failed"
            }
        })?;
    connection
        .pragma_update(None, "secure_delete", true)
        .map_err(|_| "storage_failed")?;
    Ok(connection)
}

pub(crate) fn decode_key(value: &str) -> Result<String> {
    let key = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| "state_key_invalid")?;
    if key.len() != 32 {
        return Err("state_key_invalid");
    }
    let hex: String = key.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("x'{hex}'"))
}

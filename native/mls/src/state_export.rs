use crate::{MAX_INPUT, Result, secret_service_keys, state_database};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::{File, symlink_metadata},
    io::{self, ErrorKind, Read},
    os::unix::fs::PermissionsExt,
    path::Path,
};
use tempfile::NamedTempFile;
use url::Url;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Keys {
    device_id: Option<String>,
    source_key: Option<String>,
    source_keyring_entry: Option<String>,
    target_key: Option<String>,
    target_keyring_entry: Option<String>,
}

pub fn run(source: &Path, target: &Path) -> Result<Value> {
    let keys: Keys =
        serde_json::from_reader(io::stdin().take(MAX_INPUT)).map_err(|_| "invalid_request")?;
    let device_id = keys.device_id.as_deref().unwrap_or_default();
    let source_material = secret_service_keys::resolve(
        device_id,
        keys.source_key.as_deref(),
        keys.source_keyring_entry.as_deref(),
    )?;
    let target_material = secret_service_keys::resolve(
        device_id,
        keys.target_key.as_deref(),
        keys.target_keyring_entry.as_deref(),
    )?
    .ok_or("export_key_required")?;
    let source_key = source_material
        .as_ref()
        .map(|key| key.as_str())
        .map(state_database::decode_key)
        .transpose()?
        .unwrap_or_default();
    let target_key = state_database::decode_key(&target_material)?;
    let source_meta = symlink_metadata(source).map_err(|_| "source_unavailable")?;
    let parent = target.parent().ok_or("export_path_required")?;
    let parent_meta = symlink_metadata(parent).map_err(|_| "export_path_required")?;
    if !source_meta.is_file()
        || source_meta.permissions().mode() & 0o077 != 0
        || !parent_meta.is_dir()
        || parent_meta.permissions().mode() & 0o077 != 0
    {
        return Err("private_storage_required");
    }
    match symlink_metadata(target) {
        Ok(_) => return Err("export_exists"),
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(_) => return Err("export_failed"),
    }

    let mut source_uri = Url::from_file_path(source).map_err(|_| "invalid_source_path")?;
    source_uri.query_pairs_mut().append_pair("mode", "ro");
    let temporary = NamedTempFile::new_in(parent).map_err(|_| "export_failed")?;
    let temporary_path = temporary.path().to_str().ok_or("invalid_export_path")?;
    let db = Connection::open_in_memory().map_err(|_| "export_failed")?;
    db.pragma_update(None, "cipher_memory_security", true)
        .map_err(|_| "state_cipher_unavailable")?;
    db.execute(
        "ATTACH DATABASE ?1 AS source KEY ?2",
        params![source_uri.as_str(), source_key],
    )
    .map_err(|_| "source_unlock_failed")?;
    if !db.is_readonly("source").map_err(|_| "source_unavailable")? {
        return Err("source_not_read_only");
    }
    db.query_row("SELECT COUNT(*) FROM source.sqlite_schema", [], |_| Ok(()))
        .map_err(|_| "source_unlock_failed")?;
    db.query_row(
        "SELECT COUNT(*) FROM source.openmls_sqlite_storage_migrations",
        [],
        |row| row.get::<_, i64>(0),
    )
    .map_err(|_| "source_not_mls_state")?;
    let epochs = db
        .query_row("SELECT COUNT(*) FROM source.roster_epochs", [], |row| {
            row.get::<_, i64>(0)
        })
        .map_err(|_| "source_not_mls_state")?;
    db.execute(
        "ATTACH DATABASE ?1 AS exported KEY ?2",
        params![temporary_path, target_key],
    )
    .map_err(|_| "export_failed")?;
    db.query_row("SELECT sqlcipher_export('exported', 'source')", [], |_| {
        Ok(())
    })
    .map_err(|_| "export_failed")?;
    for name in ["user_version", "application_id"] {
        let original = db
            .pragma_query_value(Some("source"), name, |row| row.get::<_, i64>(0))
            .map_err(|_| "export_failed")?;
        db.pragma_update(Some("exported"), name, original)
            .map_err(|_| "export_failed")?;
    }
    db.execute_batch("DETACH DATABASE exported; DETACH DATABASE source;")
        .map_err(|_| "export_failed")?;
    drop(db);

    let validation = state_database::open(temporary.path(), Some(&target_material))
        .map_err(|_| "export_validation_failed")?;
    let integrity = validation
        .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
        .map_err(|_| "export_validation_failed")?;
    let exported_epochs = validation
        .query_row("SELECT COUNT(*) FROM roster_epochs", [], |row| {
            row.get::<_, i64>(0)
        })
        .map_err(|_| "export_validation_failed")?;
    if integrity != "ok" || exported_epochs != epochs {
        return Err("export_validation_failed");
    }
    drop(validation);

    temporary
        .as_file()
        .sync_all()
        .map_err(|_| "export_failed")?;
    temporary.persist_noclobber(target).map_err(|error| {
        if error.error.kind() == ErrorKind::AlreadyExists {
            "export_exists"
        } else {
            "export_failed"
        }
    })?;
    File::open(parent)
        .and_then(|directory| directory.sync_all())
        .map_err(|_| "export_directory_sync_failed")?;
    Ok(json!({ "exported": true, "epochs": epochs }))
}

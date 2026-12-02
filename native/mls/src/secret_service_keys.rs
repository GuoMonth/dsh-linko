use crate::Result;
use zeroize::Zeroizing;

pub fn resolve(
    device_id: &str,
    raw: Option<&str>,
    entry: Option<&str>,
) -> Result<Option<Zeroizing<String>>> {
    match (raw, entry) {
        (Some(_), Some(_)) => Err("multiple_key_sources"),
        (Some(value), None) => Ok(Some(Zeroizing::new(value.to_owned()))),
        (None, Some(entry)) => lookup(device_id, entry).map(Some),
        (None, None) => Ok(None),
    }
}

#[cfg(target_os = "linux")]
fn lookup(device_id: &str, entry: &str) -> Result<Zeroizing<String>> {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use secret_service::{EncryptionType, blocking::SecretService};
    use std::{collections::HashMap, env, str};

    if device_id.trim().is_empty()
        || device_id.len() > 1024
        || !(1..=128).contains(&entry.len())
        || !entry
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
    {
        return Err("keyring_entry_invalid");
    }
    let address =
        env::var("DBUS_SESSION_BUS_ADDRESS").map_err(|_| "keyring_session_unavailable")?;
    if !address
        .split(';')
        .all(|endpoint| endpoint.starts_with("unix:"))
    {
        return Err("keyring_session_unavailable");
    }

    let service =
        SecretService::connect(EncryptionType::Dh).map_err(|_| "keyring_session_unavailable")?;
    let matches = service
        .search_items(HashMap::from([
            ("application", "dsh-linko"),
            ("device", device_id),
            ("entry", entry),
        ]))
        .map_err(|_| "keyring_entry_unavailable")?;
    let item = match (matches.unlocked.as_slice(), matches.locked.as_slice()) {
        ([item], []) => item,
        ([], [_]) => return Err("keyring_entry_locked"),
        ([], []) => return Err("keyring_entry_unavailable"),
        _ => return Err("ambiguous_keyring_entry"),
    };
    let secret = Zeroizing::new(item.get_secret().map_err(|_| "keyring_entry_unavailable")?);
    let value = str::from_utf8(&secret).map_err(|_| "keyring_key_invalid")?;
    if value.len() != 43 {
        return Err("keyring_key_invalid");
    }
    let decoded = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(value)
            .map_err(|_| "keyring_key_invalid")?,
    );
    if decoded.len() != 32 {
        return Err("keyring_key_invalid");
    }
    Ok(Zeroizing::new(value.to_owned()))
}

#[cfg(not(target_os = "linux"))]
fn lookup(_device_id: &str, _entry: &str) -> Result<Zeroizing<String>> {
    Err("keyring_unsupported")
}

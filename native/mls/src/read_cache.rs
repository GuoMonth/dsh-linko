use crate::Result;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use openmls_rust_crypto::RustCrypto;
use openmls_traits::{
    crypto::OpenMlsCrypto,
    random::OpenMlsRand,
    types::{AeadType, HashType},
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ENTRIES: u32 = 128;
const RETRY_SECONDS: i64 = 15 * 60;
const AEAD: AeadType = AeadType::Aes256Gcm;

pub fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS read_cache_key (
            id INTEGER PRIMARY KEY CHECK(id = 1), digest BLOB NOT NULL
        );
        CREATE TABLE IF NOT EXISTS opened_messages (
            group_id TEXT NOT NULL, event_id TEXT NOT NULL, head_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL, nonce BLOB NOT NULL, sealed BLOB NOT NULL,
            PRIMARY KEY (group_id, event_id)
        );",
    )
    .map_err(|_| "storage_failed")
}

pub fn keep_epoch(db: &Connection, group_id: &str, head_hash: &str) -> Result<()> {
    db.execute(
        "DELETE FROM opened_messages WHERE group_id = ?1 AND head_hash <> ?2",
        params![group_id, head_hash],
    )
    .map_err(|_| "storage_failed")?;
    Ok(())
}

pub fn now() -> Result<i64> {
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "read_clock_unavailable")?
        .as_secs();
    i64::try_from(seconds).map_err(|_| "read_clock_unavailable")
}

#[derive(Serialize)]
pub struct ReadScope<'a> {
    pub device_id: &'a str,
    pub group_id: &'a str,
    pub sequence: u64,
    pub head_hash: &'a str,
    pub event_id: &'a str,
    pub sender: &'a str,
}

pub struct ReadCache<'a> {
    db: &'a Connection,
    crypto: &'a RustCrypto,
    scope: ReadScope<'a>,
    key: Vec<u8>,
    binding: Vec<u8>,
    now: i64,
}

impl<'a> ReadCache<'a> {
    pub fn new(
        db: &'a Connection,
        crypto: &'a RustCrypto,
        scope: ReadScope<'a>,
        wire: &str,
        key: &str,
        now: i64,
    ) -> Result<Self> {
        let key = URL_SAFE_NO_PAD
            .decode(key)
            .map_err(|_| "read_key_invalid")?;
        if key.len() != AEAD.key_size() {
            return Err("read_key_invalid");
        }
        let key_digest = crypto
            .hash(HashType::Sha2_256, &key)
            .map_err(|_| "read_cache_failed")?;
        db.execute(
            "INSERT OR IGNORE INTO read_cache_key (id, digest) VALUES (1, ?1)",
            [&key_digest],
        )
        .map_err(|_| "storage_failed")?;
        let saved: Vec<u8> = db
            .query_row(
                "SELECT digest FROM read_cache_key WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .map_err(|_| "storage_failed")?;
        if saved != key_digest {
            return Err("read_key_mismatch");
        }

        let wire_digest = crypto
            .hash(HashType::Sha2_256, wire.as_bytes())
            .map_err(|_| "read_cache_failed")?;
        let binding = serde_json::to_vec(&("linko.mls.read-cache.v1", &scope, wire_digest))
            .map_err(|_| "serialization_failed")?;
        Ok(Self {
            db,
            crypto,
            scope,
            key,
            binding,
            now,
        })
    }

    fn aad(&self, expires_at: i64) -> Vec<u8> {
        [self.binding.as_slice(), &expires_at.to_be_bytes()].concat()
    }

    pub fn get(&self) -> Result<Option<Vec<u8>>> {
        let row = self
            .db
            .query_row(
                "SELECT expires_at, nonce, sealed FROM opened_messages
             WHERE group_id = ?1 AND event_id = ?2 AND head_hash = ?3 AND expires_at > ?4",
                params![
                    self.scope.group_id,
                    self.scope.event_id,
                    self.scope.head_hash,
                    self.now
                ],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, Vec<u8>>(1)?,
                        row.get::<_, Vec<u8>>(2)?,
                    ))
                },
            )
            .optional()
            .map_err(|_| "storage_failed")?;
        let Some((expires_at, nonce, sealed)) = row else {
            return Ok(None);
        };
        if nonce.len() != AEAD.nonce_size() {
            return Err("read_cache_integrity");
        }
        self.crypto
            .aead_decrypt(AEAD, &self.key, &sealed, &nonce, &self.aad(expires_at))
            .map(Some)
            .map_err(|_| "read_cache_integrity")
    }

    pub fn reserve(&self) -> Result<()> {
        self.db
            .execute(
                "DELETE FROM opened_messages WHERE expires_at <= ?1",
                [self.now],
            )
            .map_err(|_| "storage_failed")?;
        let count: u32 = self
            .db
            .query_row("SELECT COUNT(*) FROM opened_messages", [], |row| row.get(0))
            .map_err(|_| "storage_failed")?;
        if count >= MAX_ENTRIES {
            return Err("read_cache_full");
        }
        Ok(())
    }

    pub fn store(&self, payload: &[u8]) -> Result<()> {
        let expires_at = self
            .now
            .checked_add(RETRY_SECONDS)
            .ok_or("read_clock_unavailable")?;
        let nonce = self
            .crypto
            .random_array::<12>()
            .map_err(|_| "read_cache_failed")?;
        let sealed = self
            .crypto
            .aead_encrypt(AEAD, &self.key, payload, &nonce, &self.aad(expires_at))
            .map_err(|_| "read_cache_failed")?;
        self.db.execute(
            "INSERT INTO opened_messages (group_id, event_id, head_hash, expires_at, nonce, sealed)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![self.scope.group_id, self.scope.event_id, self.scope.head_hash, expires_at, nonce.as_slice(), sealed],
        ).map_err(|_| "storage_failed")?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope(event_id: &str) -> ReadScope<'_> {
        ReadScope {
            device_id: "reader",
            group_id: "group",
            sequence: 1,
            head_hash: "head",
            event_id,
            sender: "sender",
        }
    }

    #[test]
    fn results_expire_and_capacity_reopens_without_evicting_live_reads() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let crypto = RustCrypto::default();
        let key = URL_SAFE_NO_PAD.encode([42; 32]);
        for index in 0..MAX_ENTRIES {
            let id = format!("event-{index}");
            let cache = ReadCache::new(&db, &crypto, scope(&id), "wire", &key, 10).unwrap();
            cache.reserve().unwrap();
            cache.store(b"event payload").unwrap();
        }

        let nearing_expiry = ReadCache::new(
            &db,
            &crypto,
            scope("event-0"),
            "wire",
            &key,
            10 + RETRY_SECONDS - 1,
        )
        .unwrap();
        assert_eq!(
            nearing_expiry.get().unwrap().as_deref(),
            Some(b"event payload".as_slice())
        );
        assert_eq!(nearing_expiry.reserve(), Err("read_cache_full"));
        let expired = ReadCache::new(
            &db,
            &crypto,
            scope("event-0"),
            "wire",
            &key,
            10 + RETRY_SECONDS,
        )
        .unwrap();
        assert!(expired.get().unwrap().is_none());
        expired.reserve().unwrap();
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM opened_messages", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn reads_require_the_original_key_and_message_binding() {
        let db = Connection::open_in_memory().unwrap();
        initialize(&db).unwrap();
        let crypto = RustCrypto::default();
        let key = URL_SAFE_NO_PAD.encode([42; 32]);
        let cache = ReadCache::new(&db, &crypto, scope("event"), "wire", &key, 10).unwrap();
        cache.reserve().unwrap();
        cache.store(b"event payload").unwrap();
        let changed_wire = ReadCache::new(&db, &crypto, scope("event"), "wrong", &key, 11).unwrap();
        assert_eq!(changed_wire.get(), Err("read_cache_integrity"));
        let wrong_key = URL_SAFE_NO_PAD.encode([3; 32]);
        assert!(matches!(
            ReadCache::new(&db, &crypto, scope("other event"), "wire", &wrong_key, 11),
            Err("read_key_mismatch")
        ));
        db.execute("UPDATE opened_messages SET expires_at = expires_at + 1", [])
            .unwrap();
        assert_eq!(cache.get(), Err("read_cache_integrity"));
    }
}

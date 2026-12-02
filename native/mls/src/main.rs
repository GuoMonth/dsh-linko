use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::RustCrypto;
use openmls_sqlite_storage::{Codec, SqliteStorageProvider};
use openmls_traits::OpenMlsProvider;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    env,
    io::{self, Read},
    path::Path,
};
use tls_codec::Deserialize as TlsDeserialize;

mod read_cache;
mod secret_service_keys;
mod state_database;
mod state_export;
use read_cache::{ReadCache, ReadScope};

const SUITE: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;
const MAX_INPUT: u64 = 512 * 1024;
const MAX_CONTENT: usize = 64 * 1024;
const CONTROL_HISTORY: u64 = 8;
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Default)]
struct JsonCodec;
impl Codec for JsonCodec {
    type Error = serde_json::Error;

    fn to_vec<T: Serialize>(value: &T) -> std::result::Result<Vec<u8>, Self::Error> {
        serde_json::to_vec(value)
    }

    fn from_slice<T: DeserializeOwned>(slice: &[u8]) -> std::result::Result<T, Self::Error> {
        serde_json::from_slice(slice)
    }
}

struct Provider<'db> {
    db: &'db Connection,
    crypto: RustCrypto,
    storage: SqliteStorageProvider<JsonCodec, &'db Connection>,
}

impl<'db> OpenMlsProvider for Provider<'db> {
    type CryptoProvider = RustCrypto;
    type RandProvider = RustCrypto;
    type StorageProvider = SqliteStorageProvider<JsonCodec, &'db Connection>;

    fn storage(&self) -> &Self::StorageProvider {
        &self.storage
    }
    fn crypto(&self) -> &Self::CryptoProvider {
        &self.crypto
    }
    fn rand(&self) -> &Self::RandProvider {
        &self.crypto
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    group_id: String,
    sequence: u64,
    head_hash: String,
    parent_hash: Option<String>,
    rejoin_device_id: Option<String>,
    coordinator: String,
    device_id: String,
    signing_seed: String,
    state_key: Option<String>,
    state_keyring_entry: Option<String>,
    read_keyring_entry: Option<String>,
    members: Vec<DeviceKey>,
    #[serde(flatten)]
    command: Command,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceKey {
    device_id: String,
    public_key: String,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
enum Command {
    KeyPackage,
    Create {
        packages: Vec<String>,
    },
    Join {
        welcome: String,
    },
    Remove,
    Add {
        #[serde(rename = "keyPackage")]
        key_package: String,
    },
    Apply {
        commit: String,
    },
    Status,
    ExportBootstrap,
    ExportRemoval,
    ExportAddition,
    Encrypt {
        content: Value,
    },
    Open {
        sender: String,
        ciphertext: String,
        #[serde(rename = "eventId")]
        event_id: String,
        #[serde(rename = "readKey")]
        read_key: Option<String>,
    },
}

struct Epoch {
    sequence: u64,
    head_hash: String,
    input: String,
    output: String,
}

fn wire(value: &str) -> Result<MlsMessageIn> {
    let bytes = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| "invalid_mls_message")?;
    MlsMessageIn::tls_deserialize_exact(bytes).map_err(|_| "invalid_mls_message")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MailboxMessage {
    group_id: String,
    sequence: u64,
    ciphertext: String,
}

fn check_mailbox_message() -> Result<Value> {
    let message: MailboxMessage =
        serde_json::from_reader(io::stdin().take(MAX_INPUT)).map_err(|_| "invalid_request")?;
    let protocol = wire(&message.ciphertext)?
        .try_into_protocol_message()
        .map_err(|_| "invalid_mls_message")?;
    if protocol.wire_format() != WireFormat::PrivateMessage
        || protocol.content_type() != ContentType::Application
        || protocol.group_id().as_slice() != message.group_id.as_bytes()
        || protocol.epoch().as_u64() != message.sequence
    {
        return Err("invalid_mls_message");
    }
    Ok(json!({ "valid": true }))
}

fn verified_package(provider: &Provider, value: &str) -> Result<KeyPackage> {
    let MlsMessageBodyIn::KeyPackage(package) = wire(value)?.extract() else {
        return Err("invalid_mls_message");
    };
    package
        .validate(provider.crypto(), ProtocolVersion::Mls10)
        .map_err(|_| "invalid_key_package")
}

fn encode(message: MlsMessageOut) -> Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(message.to_bytes().map_err(|_| "serialization_failed")?))
}

fn config() -> MlsGroupCreateConfig {
    MlsGroupCreateConfig::builder()
        .ciphersuite(SUITE)
        .use_ratchet_tree_extension(true)
        .max_past_epochs(0)
        .build()
}

impl Request {
    fn group(&self) -> GroupId {
        GroupId::from_slice(self.group_id.as_bytes())
    }

    fn joining_device(&self) -> bool {
        self.device_id != self.coordinator
            && (self.sequence == 1 || self.rejoin_device_id.as_deref() == Some(&self.device_id))
    }

    fn matches_key(&self, id: &[u8], key: &[u8]) -> bool {
        self.members.iter().any(|member| {
            id == member.device_id.as_bytes() && URL_SAFE_NO_PAD.encode(key) == member.public_key
        })
    }

    fn check_roster(&self, members: impl Iterator<Item = Member>) -> Result<()> {
        let mut count = 0;
        let mut identities = std::collections::BTreeSet::new();
        for member in members {
            let id = member.credential.serialized_content();
            if member.credential.credential_type() != CredentialType::Basic
                || !self.matches_key(id, &member.signature_key)
                || !identities.insert(id.to_vec())
            {
                return Err("roster_mismatch");
            }
            count += 1;
        }
        if count == self.members.len() {
            Ok(())
        } else {
            Err("roster_mismatch")
        }
    }

    fn load(&self, provider: &Provider) -> Result<MlsGroup> {
        MlsGroup::load(provider.storage(), &self.group())
            .map_err(|_| "storage_failed")?
            .filter(MlsGroup::is_active)
            .ok_or("state_required")
    }

    fn key_package(
        &self,
        provider: &Provider,
        signer: &SignatureKeyPair,
        credential: CredentialWithKey,
    ) -> Result<Value> {
        let db = provider.db;
        if !self.joining_device() || self.epoch(db)?.is_some() {
            return Err("bootstrap_required");
        }
        if let Some(package) = db
            .query_row(
                "SELECT package FROM pending_key_packages WHERE group_id = ?1",
                [&self.group_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|_| "storage_failed")?
        {
            return Ok(json!({ "keyPackage": package }));
        }
        let bundle = KeyPackage::builder()
            .build(SUITE, provider, signer, credential)
            .map_err(|_| "key_package_failed")?;
        let package = encode(bundle.key_package().clone().into())?;
        db.execute(
            "INSERT INTO pending_key_packages VALUES (?1, ?2)",
            [&self.group_id, &package],
        )
        .map_err(|_| "storage_failed")?;
        Ok(json!({ "keyPackage": package }))
    }

    fn epoch(&self, db: &Connection) -> Result<Option<Epoch>> {
        db.query_row(
            "SELECT sequence, head_hash, input, output FROM roster_epochs WHERE group_id = ?1",
            [&self.group_id],
            |row| {
                Ok(Epoch {
                    sequence: row.get(0)?,
                    head_hash: row.get(1)?,
                    input: row.get(2)?,
                    output: row.get(3)?,
                })
            },
        )
        .optional()
        .map_err(|_| "storage_failed")
    }

    fn save_epoch(&self, db: &Connection, response: Value) -> Result<Value> {
        db.execute(
            "INSERT INTO roster_epochs VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(group_id) DO UPDATE SET sequence = excluded.sequence, head_hash = excluded.head_hash,
             input = excluded.input, output = excluded.output",
            rusqlite::params![self.group_id, self.sequence, self.head_hash, self.control_input()?, response.to_string()],
        ).map_err(|_| "storage_failed")?;
        read_cache::keep_epoch(db, &self.group_id, &self.head_hash)?;
        Ok(response)
    }

    fn create(
        &self,
        provider: &Provider,
        signer: &SignatureKeyPair,
        credential: CredentialWithKey,
        packages: &[String],
    ) -> Result<Value> {
        let db = provider.db;
        if self.device_id != self.coordinator || self.sequence != 1 {
            return Err("coordinator_or_bootstrap_required");
        }
        if let Some(epoch) = self.epoch(db)? {
            return self.repeat_epoch(&epoch);
        }
        if packages.len() + 1 != self.members.len() {
            return Err("roster_mismatch");
        }
        let mut verified = Vec::with_capacity(packages.len());
        for package in packages {
            verified.push(verified_package(provider, package)?);
        }
        let mut group =
            MlsGroup::new_with_group_id(provider, signer, &config(), self.group(), credential)
                .map_err(|_| "create_failed")?;
        let (_, welcome, _) = group
            .add_members(provider, signer, &verified)
            .map_err(|_| "add_failed")?;
        group
            .merge_pending_commit(provider)
            .map_err(|_| "commit_failed")?;
        self.check_roster(group.members())?;
        self.save_epoch(db, json!({ "welcome": encode(welcome)? }))
    }

    fn join(&self, provider: &Provider, welcome: &str) -> Result<Value> {
        let db = provider.db;
        if !self.joining_device() {
            return Err("bootstrap_required");
        }
        if let Some(epoch) = self.epoch(db)? {
            return self.repeat_epoch(&epoch);
        }
        let MlsMessageBodyIn::Welcome(welcome) = wire(welcome)?.extract() else {
            return Err("invalid_mls_message");
        };
        let staged =
            StagedWelcome::new_from_welcome(provider, config().join_config(), welcome, None)
                .map_err(|_| "welcome_rejected")?;
        let sender = staged.welcome_sender().map_err(|_| "welcome_rejected")?;
        let own = staged.own_leaf_node().ok_or("welcome_rejected")?;
        if staged.group_context().group_id() != &self.group()
            || staged.group_context().epoch().as_u64() != self.sequence
            || sender.credential().serialized_content() != self.coordinator.as_bytes()
            || !self.matches_key(
                self.coordinator.as_bytes(),
                sender.signature_key().as_slice(),
            )
            || own.credential().serialized_content() != self.device_id.as_bytes()
            || !self.matches_key(self.device_id.as_bytes(), own.signature_key().as_slice())
        {
            return Err("welcome_rejected");
        }
        self.check_roster(staged.members())?;
        staged
            .into_group(provider)
            .map_err(|_| "welcome_rejected")?;
        db.execute(
            "DELETE FROM pending_key_packages WHERE group_id = ?1",
            [&self.group_id],
        )
        .map_err(|_| "storage_failed")?;
        self.save_epoch(db, json!({ "epoch": self.sequence }))
    }

    fn control_input(&self) -> Result<String> {
        serde_json::to_string(&self.command).map_err(|_| "serialization_failed")
    }

    fn repeat_epoch(&self, epoch: &Epoch) -> Result<Value> {
        if epoch.sequence != self.sequence || epoch.head_hash != self.head_hash {
            return Err("epoch_mismatch");
        }
        if epoch.input != self.control_input()? {
            return Err("epoch_control_conflict");
        }
        serde_json::from_str(&epoch.output).map_err(|_| "storage_failed")
    }

    fn advance(&self, provider: &Provider, signer: &SignatureKeyPair) -> Result<Value> {
        let db = provider.db;
        let epoch = self.epoch(db)?.ok_or("state_required")?;
        if !matches!(self.command, Command::Apply { .. }) && self.device_id != self.coordinator {
            return Err("coordinator_required");
        }
        if epoch.sequence == self.sequence {
            return self.repeat_epoch(&epoch);
        }
        if epoch.sequence > self.sequence && matches!(self.command, Command::Add { .. }) {
            let archived = self.control_epoch(provider, "addition_unavailable", true)?;
            return self.repeat_epoch(&archived);
        }
        if epoch.sequence.checked_add(1) != Some(self.sequence)
            || self.parent_hash.as_deref() != Some(epoch.head_hash.as_str())
        {
            return Err("epoch_mismatch");
        }
        let mut group = self.load(provider)?;
        if group.epoch().as_u64() != epoch.sequence {
            return Err("epoch_mismatch");
        }
        if self.members.len() > group.members().count() && self.rejoin_device_id.is_none() {
            return Err("rejoin_required");
        }
        let response = match &self.command {
            Command::Apply { commit } => {
                let protocol = wire(commit)?
                    .try_into_protocol_message()
                    .map_err(|_| "invalid_mls_message")?;
                let processed = group
                    .process_message(provider, protocol)
                    .map_err(|_| "commit_rejected")?;
                if processed.credential().serialized_content() != self.coordinator.as_bytes()
                    || processed.aad() != self.head_hash.as_bytes()
                {
                    return Err("commit_rejected");
                }
                let ProcessedMessageContent::StagedCommitMessage(staged) = processed.into_content()
                else {
                    return Err("commit_rejected");
                };
                group
                    .merge_staged_commit(provider, *staged)
                    .map_err(|_| "commit_rejected")?;
                json!({ "epoch": self.sequence })
            }
            Command::Remove => {
                let removed: Vec<_> = group
                    .members()
                    .filter(|member| {
                        !self.matches_key(
                            member.credential.serialized_content(),
                            &member.signature_key,
                        )
                    })
                    .map(|member| member.index)
                    .collect();
                if removed.is_empty() {
                    return Err("removal_required");
                }
                group.set_aad(self.head_hash.as_bytes().to_vec());
                let (commit, welcome, _) = group
                    .remove_members(provider, signer, &removed)
                    .map_err(|_| "commit_failed")?;
                if welcome.is_some() {
                    return Err("unexpected_welcome");
                }
                group
                    .merge_pending_commit(provider)
                    .map_err(|_| "commit_failed")?;
                json!({ "commit": encode(commit)? })
            }
            Command::Add { key_package } => {
                let device = self.rejoin_device_id.as_deref().ok_or("rejoin_required")?;
                let package = verified_package(provider, key_package)?;
                let leaf = package.leaf_node();
                if leaf.credential().credential_type() != CredentialType::Basic
                    || leaf.credential().serialized_content() != device.as_bytes()
                    || !self.matches_key(device.as_bytes(), leaf.signature_key().as_slice())
                {
                    return Err("rejoin_key_mismatch");
                }
                group.set_aad(self.head_hash.as_bytes().to_vec());
                let (commit, welcome, _) = group
                    .add_members(provider, signer, &[package])
                    .map_err(|_| "add_failed")?;
                group
                    .merge_pending_commit(provider)
                    .map_err(|_| "commit_failed")?;
                json!({ "commit": encode(commit)?, "welcome": encode(welcome)? })
            }
            _ => return Err("invalid_operation"),
        };
        self.check_roster(group.members())?;
        self.retain_previous_control(db, &epoch)?;
        self.save_epoch(db, response)
    }

    fn message(
        &self,
        provider: &Provider,
        signer: &SignatureKeyPair,
        read_key: Option<&str>,
    ) -> Result<Value> {
        let epoch = self.epoch(provider.db)?.ok_or("state_required")?;
        let mut group = self.load(provider)?;
        if epoch.sequence != self.sequence
            || epoch.head_hash != self.head_hash
            || group.epoch().as_u64() != self.sequence
        {
            return Err("epoch_mismatch");
        }
        self.check_roster(group.members())?;
        match &self.command {
            Command::Encrypt { content } => {
                let payload = serde_json::to_vec(content).map_err(|_| "invalid_content")?;
                if payload.len() > MAX_CONTENT {
                    return Err("content_too_large");
                }
                group.set_aad(self.head_hash.as_bytes().to_vec());
                let message = group
                    .create_message(provider, signer, &payload)
                    .map_err(|_| "encryption_failed")?;
                Ok(json!({ "ciphertext": encode(message)? }))
            }
            Command::Open {
                sender,
                ciphertext,
                event_id,
                ..
            } => {
                if !event_id.strip_prefix("sha256:").is_some_and(|hash| {
                    hash.len() == 64
                        && hash
                            .bytes()
                            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                }) {
                    return Err("invalid_event_id");
                }
                let scope = ReadScope {
                    device_id: &self.device_id,
                    group_id: &self.group_id,
                    sequence: self.sequence,
                    head_hash: &self.head_hash,
                    event_id,
                    sender,
                };
                let cache = ReadCache::new(
                    provider.db,
                    provider.crypto(),
                    scope,
                    ciphertext,
                    read_key.ok_or("read_key_required")?,
                    read_cache::now()?,
                )?;
                if let Some(bytes) = cache.get()? {
                    let content = serde_json::from_slice::<Value>(&bytes)
                        .map_err(|_| "read_cache_integrity")?;
                    return Ok(json!({ "content": content }));
                }
                cache.reserve()?;
                let protocol = wire(ciphertext)?
                    .try_into_protocol_message()
                    .map_err(|_| "invalid_mls_message")?;
                if protocol.wire_format() != WireFormat::PrivateMessage {
                    return Err("message_rejected");
                }
                let processed = group
                    .process_message(provider, protocol)
                    .map_err(|_| "message_rejected")?;
                if processed.credential().serialized_content() != sender.as_bytes()
                    || processed.aad() != self.head_hash.as_bytes()
                {
                    return Err("message_rejected");
                }
                let ProcessedMessageContent::ApplicationMessage(message) = processed.into_content()
                else {
                    return Err("message_rejected");
                };
                let bytes = message.into_bytes();
                if bytes.len() > MAX_CONTENT {
                    return Err("content_too_large");
                }
                let content =
                    serde_json::from_slice::<Value>(&bytes).map_err(|_| "invalid_content")?;
                cache.store(&bytes)?;
                Ok(json!({ "content": content }))
            }
            _ => Err("invalid_operation"),
        }
    }

    fn status(&self, provider: &Provider) -> Result<Value> {
        let Some(epoch) = self.epoch(provider.db)? else {
            return Ok(json!({ "sequence": 0, "headHash": null }));
        };
        let group = self.load(provider)?;
        if group.epoch().as_u64() != epoch.sequence {
            return Err("epoch_mismatch");
        }
        if epoch.head_hash == self.head_hash && epoch.sequence == self.sequence {
            self.check_roster(group.members())?;
        }
        Ok(json!({ "sequence": epoch.sequence, "headHash": epoch.head_hash }))
    }

    fn retain_previous_control(&self, db: &Connection, epoch: &Epoch) -> Result<()> {
        if self.device_id != self.coordinator {
            return Ok(());
        }
        if matches!(
            serde_json::from_str::<Command>(&epoch.input),
            Ok(Command::Remove | Command::Add { .. })
        ) {
            db.execute(
                "INSERT INTO mls_control_archive (group_id, sequence, head_hash, input, output)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    self.group_id,
                    epoch.sequence,
                    epoch.head_hash,
                    epoch.input,
                    epoch.output
                ],
            )
            .map_err(|_| "storage_failed")?;
        }
        let keep_from = self.sequence.saturating_sub(CONTROL_HISTORY);
        db.execute(
            "DELETE FROM mls_control_archive WHERE group_id = ?1 AND sequence < ?2",
            rusqlite::params![self.group_id, keep_from],
        )
        .map_err(|_| "storage_failed")?;
        if keep_from > 2 {
            db.execute(
                "DELETE FROM removal_controls WHERE group_id = ?1",
                [&self.group_id],
            )
            .map_err(|_| "storage_failed")?;
        }
        Ok(())
    }

    fn control_epoch(
        &self,
        provider: &Provider,
        unavailable: &'static str,
        historical: bool,
    ) -> Result<Epoch> {
        let current = self.epoch(provider.db)?.ok_or(unavailable)?;
        if current.sequence == self.sequence && current.head_hash == self.head_hash {
            let group = self.load(provider)?;
            if group.epoch().as_u64() != current.sequence {
                return Err("epoch_mismatch");
            }
            self.check_roster(group.members())?;
            return Ok(current);
        }
        if !historical
            || !current
                .sequence
                .checked_sub(self.sequence)
                .is_some_and(|age| (1..=CONTROL_HISTORY).contains(&age))
        {
            return Err(unavailable);
        }
        let archived = provider
            .db
            .query_row(
                "SELECT input, output FROM mls_control_archive
             WHERE group_id = ?1 AND sequence = ?2 AND head_hash = ?3",
                rusqlite::params![self.group_id, self.sequence, self.head_hash],
                |row| {
                    Ok(Epoch {
                        sequence: self.sequence,
                        head_hash: self.head_hash.clone(),
                        input: row.get(0)?,
                        output: row.get(1)?,
                    })
                },
            )
            .optional()
            .map_err(|_| "storage_failed")?;
        if let Some(epoch) = archived {
            return Ok(epoch);
        }
        // A database that advanced with the earlier two-transition profile
        // may already have a retained epoch-two removal in this table.
        if self.sequence == 2 {
            let output = provider
                .db
                .query_row(
                    "SELECT output FROM removal_controls WHERE group_id = ?1 AND head_hash = ?2",
                    [&self.group_id, &self.head_hash],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|_| "storage_failed")?;
            if let Some(output) = output {
                return Ok(Epoch {
                    sequence: self.sequence,
                    head_hash: self.head_hash.clone(),
                    input: serde_json::to_string(&Command::Remove)
                        .map_err(|_| "serialization_failed")?,
                    output,
                });
            }
        }
        Err(unavailable)
    }

    fn export_control(&self, provider: &Provider) -> Result<Value> {
        if self.device_id != self.coordinator {
            return Err("coordinator_required");
        }
        let (unavailable, historical) = match self.command {
            Command::ExportBootstrap => ("bootstrap_unavailable", false),
            Command::ExportRemoval => ("removal_unavailable", true),
            Command::ExportAddition => ("addition_unavailable", true),
            _ => return Err("invalid_operation"),
        };
        let epoch = self.control_epoch(provider, unavailable, historical)?;
        let field = match (&self.command, serde_json::from_str::<Command>(&epoch.input)) {
            (Command::ExportBootstrap, Ok(Command::Create { .. })) => "welcome",
            (Command::ExportRemoval, Ok(Command::Remove))
            | (Command::ExportAddition, Ok(Command::Add { .. })) => "commit",
            _ => return Err(unavailable),
        };
        let output: Value = serde_json::from_str(&epoch.output).map_err(|_| "storage_failed")?;
        let artifact = output[field].as_str().ok_or("storage_failed")?;
        Ok(json!({ (field): artifact }))
    }

    fn execute(&self, provider: &Provider, read_key: Option<&str>) -> Result<Value> {
        if !(2..=3).contains(&self.members.len())
            || self.sequence == 0
            || !self
                .members
                .iter()
                .any(|member| member.device_id == self.coordinator)
        {
            return Err("invalid_roster");
        }
        let local = self
            .members
            .iter()
            .find(|member| member.device_id == self.device_id)
            .ok_or("invalid_roster")?;
        let public = URL_SAFE_NO_PAD
            .decode(&local.public_key)
            .map_err(|_| "invalid_key")?;
        let private = URL_SAFE_NO_PAD
            .decode(&self.signing_seed)
            .map_err(|_| "invalid_key")?;
        if public.len() != 32 || private.len() != 32 {
            return Err("invalid_key");
        }
        let signer = SignatureKeyPair::from_raw(SUITE.signature_algorithm(), private, public);
        let credential = CredentialWithKey {
            credential: BasicCredential::new(self.device_id.as_bytes().to_vec()).into(),
            signature_key: signer.to_public_vec().into(),
        };
        match &self.command {
            Command::KeyPackage => self.key_package(provider, &signer, credential),
            Command::Create { packages } => self.create(provider, &signer, credential, packages),
            Command::Join { welcome } => self.join(provider, welcome),
            Command::Remove | Command::Add { .. } | Command::Apply { .. } => {
                self.advance(provider, &signer)
            }
            Command::Status => self.status(provider),
            Command::ExportBootstrap | Command::ExportAddition | Command::ExportRemoval => {
                self.export_control(provider)
            }
            Command::Encrypt { .. } | Command::Open { .. } => {
                self.message(provider, &signer, read_key)
            }
        }
    }
}

fn run() -> Result<Value> {
    let mut args = env::args_os().skip(1);
    let path = args.next().ok_or("state_path_required")?;
    if path == "--check-mailbox-message" {
        if args.next().is_some() {
            return Err("invalid_arguments");
        }
        return check_mailbox_message();
    }
    if path == "--export-state" {
        let source = args.next().ok_or("state_path_required")?;
        let target = args.next().ok_or("export_path_required")?;
        if args.next().is_some() {
            return Err("invalid_arguments");
        }
        return state_export::run(Path::new(&source), Path::new(&target));
    }
    let request: Request =
        serde_json::from_reader(io::stdin().take(MAX_INPUT)).map_err(|_| "invalid_request")?;
    let state_key = secret_service_keys::resolve(
        &request.device_id,
        request.state_key.as_deref(),
        request.state_keyring_entry.as_deref(),
    )?;
    let read_key = if let Command::Open { read_key, .. } = &request.command {
        let key = secret_service_keys::resolve(
            &request.device_id,
            read_key.as_deref(),
            request.read_keyring_entry.as_deref(),
        )?
        .ok_or("read_key_required")?;
        if state_key
            .as_ref()
            .is_some_and(|state| state.as_str() == key.as_str())
        {
            return Err("key_reuse");
        }
        Some(key)
    } else {
        None
    };
    let mut db =
        state_database::open(Path::new(&path), state_key.as_ref().map(|key| key.as_str()))?;
    SqliteStorageProvider::<JsonCodec, _>::new(&mut db)
        .run_migrations()
        .map_err(|_| "storage_failed")?;
    db.execute_batch("CREATE TABLE IF NOT EXISTS roster_epochs (
        group_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL, head_hash TEXT NOT NULL,
        input TEXT NOT NULL, output TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pending_key_packages (group_id TEXT PRIMARY KEY, package TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS mls_control_archive (
        group_id TEXT NOT NULL, sequence INTEGER NOT NULL, head_hash TEXT NOT NULL,
        input TEXT NOT NULL, output TEXT NOT NULL, PRIMARY KEY(group_id, sequence)
    );
    CREATE TABLE IF NOT EXISTS removal_controls (
        group_id TEXT PRIMARY KEY, head_hash TEXT NOT NULL, output TEXT NOT NULL
    );")
        .map_err(|_| "storage_failed")?;
    read_cache::initialize(&db)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|_| "storage_failed")?;
    let provider = Provider {
        db: &tx,
        crypto: RustCrypto::default(),
        storage: SqliteStorageProvider::new(&*tx),
    };
    let response = request.execute(&provider, read_key.as_ref().map(|key| key.as_str()))?;
    tx.commit().map_err(|_| "storage_failed")?;
    Ok(response)
}

fn main() {
    let output = match run() {
        Ok(result) => json!({ "result": result }),
        Err(code) => json!({ "error": code }),
    };
    println!("{output}");
}

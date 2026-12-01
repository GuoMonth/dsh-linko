use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::OpenMlsProvider;
use tls_codec::Deserialize;

const SUITE: Ciphersuite = Ciphersuite::MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519;

struct Device {
    provider: OpenMlsRustCrypto,
    signer: SignatureKeyPair,
    credential: CredentialWithKey,
}

impl Device {
    fn new(id: &[u8]) -> Self {
        let provider = OpenMlsRustCrypto::default();
        let signer = SignatureKeyPair::new(SUITE.signature_algorithm()).unwrap();
        signer.store(provider.storage()).unwrap();
        let credential = CredentialWithKey {
            credential: BasicCredential::new(id.to_vec()).into(),
            signature_key: signer.to_public_vec().into(),
        };
        Self {
            provider,
            signer,
            credential,
        }
    }

    fn key_package(&self) -> KeyPackage {
        KeyPackage::builder()
            .build(SUITE, &self.provider, &self.signer, self.credential.clone())
            .unwrap()
            .key_package()
            .clone()
    }

    fn join(&self, welcome: &[u8], config: &MlsGroupJoinConfig) -> MlsGroup {
        let message = MlsMessageIn::tls_deserialize_exact(welcome).unwrap();
        let MlsMessageBodyIn::Welcome(welcome) = message.extract() else {
            panic!("expected a Welcome");
        };
        StagedWelcome::new_from_welcome(&self.provider, config, welcome, None)
            .unwrap()
            .into_group(&self.provider)
            .unwrap()
    }

    fn apply_commit(&self, group: &mut MlsGroup, commit: &[u8]) {
        let message = MlsMessageIn::tls_deserialize_exact(commit)
            .unwrap()
            .try_into_protocol_message()
            .unwrap();
        let processed = group.process_message(&self.provider, message).unwrap();
        let ProcessedMessageContent::StagedCommitMessage(commit) = processed.into_content() else {
            panic!("expected an epoch commit");
        };
        group.merge_staged_commit(&self.provider, *commit).unwrap();
    }

    fn encrypt(&self, group: &mut MlsGroup, payload: &[u8]) -> Vec<u8> {
        group
            .create_message(&self.provider, &self.signer, payload)
            .unwrap()
            .to_bytes()
            .unwrap()
    }

    fn decrypt(&self, group: &mut MlsGroup, wire: &[u8]) -> Option<Vec<u8>> {
        let protocol = MlsMessageIn::tls_deserialize_exact(wire)
            .ok()?
            .try_into_protocol_message()
            .ok()?;
        let processed = group.process_message(&self.provider, protocol).ok()?;
        match processed.into_content() {
            ProcessedMessageContent::ApplicationMessage(application) => {
                Some(application.into_bytes())
            }
            _ => None,
        }
    }
}

#[test]
fn serialised_epochs_support_offline_catchup_removal_and_rejoin() {
    let alice = Device::new(b"alice");
    let bob = Device::new(b"bob");
    let charlie = Device::new(b"charlie");
    let config = MlsGroupCreateConfig::builder()
        .ciphersuite(SUITE)
        .use_ratchet_tree_extension(true)
        .max_past_epochs(0)
        .build();
    let mut group_a = MlsGroup::new(
        &alice.provider,
        &alice.signer,
        &config,
        alice.credential.clone(),
    )
    .unwrap();
    let (_, welcome, _) = group_a
        .add_members(
            &alice.provider,
            &alice.signer,
            &[bob.key_package(), charlie.key_package()],
        )
        .unwrap();
    group_a.merge_pending_commit(&alice.provider).unwrap();
    let welcome = welcome.to_bytes().unwrap();
    let mut group_b = bob.join(&welcome, config.join_config());
    let mut group_c = charlie.join(&welcome, config.join_config());
    assert_eq!(group_b.epoch(), group_a.epoch());
    assert_eq!(group_c.members().count(), 3);
    let first = alice.encrypt(&mut group_a, b"initial group post");
    assert_eq!(
        bob.decrypt(&mut group_b, &first).as_deref(),
        Some(b"initial group post".as_slice())
    );

    let stale = charlie.encrypt(&mut group_c, b"message from the old epoch");
    let (removal, welcome, _) = group_a
        .remove_members(&alice.provider, &alice.signer, &[group_c.own_leaf_index()])
        .unwrap();
    assert!(welcome.is_none());
    group_a.merge_pending_commit(&alice.provider).unwrap();
    let removal = removal.to_bytes().unwrap();
    let plaintext = b"application payload including confidential cover, body and surface";
    let protected = alice.encrypt(&mut group_a, plaintext);
    assert!(matches!(
        MlsMessageIn::tls_deserialize_exact(&protected)
            .unwrap()
            .extract(),
        MlsMessageBodyIn::PrivateMessage(_)
    ));
    assert!(
        !protected
            .windows(plaintext.len())
            .any(|window| window == plaintext)
    );
    assert!(bob.decrypt(&mut group_b, &protected).is_none());
    assert!(charlie.decrypt(&mut group_c, &protected).is_none());

    bob.apply_commit(&mut group_b, &removal);
    assert_eq!(group_b.epoch(), group_a.epoch());
    assert_eq!(
        bob.decrypt(&mut group_b, &protected).as_deref(),
        Some(plaintext.as_slice())
    );
    assert!(bob.decrypt(&mut group_b, &stale).is_none());
    charlie.apply_commit(&mut group_c, &removal);
    assert!(!group_c.is_active());
    assert!(
        group_c
            .create_message(&charlie.provider, &charlie.signer, b"evicted")
            .is_err()
    );

    let rejoined = Device::new(b"charlie");
    let (addition, welcome, _) = group_a
        .add_members(&alice.provider, &alice.signer, &[rejoined.key_package()])
        .unwrap();
    group_a.merge_pending_commit(&alice.provider).unwrap();
    bob.apply_commit(&mut group_b, &addition.to_bytes().unwrap());
    let mut rejoined_group = rejoined.join(&welcome.to_bytes().unwrap(), config.join_config());
    assert!(rejoined.decrypt(&mut rejoined_group, &protected).is_none());
    let latest = alice.encrypt(&mut group_a, b"post after rejoin");
    assert_eq!(
        rejoined.decrypt(&mut rejoined_group, &latest).as_deref(),
        Some(b"post after rejoin".as_slice())
    );
}

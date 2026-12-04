import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const paired = [
  'README.md',
  'ROADMAP.md',
  'CONTRIBUTING.md',
  'SAFETY.md',
  'docs/README.md',
  'docs/architecture.md',
  'docs/seo.md',
  'docs/specs/README.md',
  'docs/specs/0001-product-scope.md',
  'docs/specs/0002-message-envelope.md',
  'docs/specs/0003-lan-sync-and-transport.md',
  'docs/specs/0004-group-chat-and-e2ee.md',
  'docs/specs/0005-state-and-storage.md',
  'docs/specs/0007-group-membership-state-machine.md',
  'docs/specs/0008-action-policy-boundary.md',
  'docs/review.md',
  'packages/web/DESIGN.md',
  'packages/web/README.md',
  'packages/node/README.md',
  'packages/bridge/README.md',
  'docs/decisions/README.md',
  'docs/decisions/0001-clean-room-reference.md',
  'docs/decisions/0002-local-first-cognitive-ledger.md',
  'docs/decisions/0003-bounded-gossip.md',
  'docs/decisions/0004-wasm-boundary.md',
  'docs/decisions/0005-local-node-rest-sync-websocket.md',
  'docs/decisions/0006-lan-discovery-and-transport-profile.md',
  'docs/decisions/0007-group-chat-and-e2ee-boundary.md',
  'docs/decisions/0008-minimal-kernel-and-verification.md',
  'docs/decisions/0009-deterministic-group-membership-reducer.md',
  'docs/decisions/0010-wss-live-session-and-recovery.md',
  'docs/decisions/0011-paired-certificate-lifecycle.md',
  'docs/decisions/0012-local-agent-approval-policy.md',
  'docs/decisions/0013-paired-group-delivery.md',
  'docs/decisions/0014-per-recipient-outbox.md',
  'docs/decisions/0015-signed-membership-catchup.md',
  'docs/decisions/0016-lan-discovery-hints.md',
  'docs/decisions/0017-restartable-mls-experiment.md',
  'docs/decisions/0018-automatic-mls-removal-catchup.md',
  'docs/decisions/0019-retryable-mls-reads.md',
  'docs/decisions/0020-bounded-group-outbox-admission.md',
  'docs/decisions/0021-mls-fresh-device-rejoin.md',
  'docs/decisions/0022-sqlcipher-mls-state.md',
  'docs/decisions/0023-encrypted-mls-state-export.md',
  'docs/decisions/0024-automatic-mls-rejoin.md',
  'docs/decisions/0025-automatic-mls-bootstrap.md',
  'docs/decisions/0026-configured-dns-rendezvous.md',
  'docs/decisions/0027-bounded-peer-exchange.md',
  'docs/decisions/0028-mls-secret-service-custody.md',
  'docs/decisions/0029-mls-ciphertext-mailbox.md',
  'docs/decisions/0030-bounded-mls-control-history.md',
  'docs/decisions/0031-stale-mls-state-recovery.md',
  'experiments/mls-offline/README.md'
];

const missing = [];
const invalid = [];
for (const english of paired) {
  const chinese = english.replace(/\.md$/, '.zh.md');
  try {
    const [englishText, chineseText] = await Promise.all([
      readFile(join(root, english), 'utf8'),
      readFile(join(root, chinese), 'utf8')
    ]);
    if (chineseText.trim().length < 80) {
      invalid.push(`${chinese} is empty or too short`);
    }
    const englishHeadings = englishText.match(/^#{1,6} /gm) ?? [];
    const chineseHeadings = chineseText.match(/^#{1,6} /gm) ?? [];
    if (englishHeadings.length !== chineseHeadings.length) {
      invalid.push(`${english} and ${chinese} have different heading counts`);
    }
  } catch {
    missing.push(chinese);
  }
}

if (missing.length > 0) {
  console.error('Missing paired documents:\n' + missing.map((file) => '- ' + file).join('\n'));
  process.exitCode = 1;
}
if (invalid.length > 0) {
  console.error('Invalid paired documents:\n' + invalid.map((file) => '- ' + file).join('\n'));
  process.exitCode = 1;
}
if (missing.length === 0 && invalid.length === 0) {
  console.log('Checked ' + paired.length + ' bilingual document pairs with content and heading parity.');
}

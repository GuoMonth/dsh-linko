# 0027 Bounded peer exchange

English | [中文](0027-bounded-peer-exchange.zh.md)

Accepted as an opt-in discovery profile on paired HTTPS.

## Decision

An owner-only configuration names the paired sources to poll and the endpoints to share with each authorized paired reader. Advertisements use addresses from the operator's configured peer directory. Responses carry only IPv4 address, HTTPS port, and lifetime. Pairing retains ownership of identity and credentials. Received hints stay advisory and are never forwarded as advertisements.

Poll at most four sources with one HTTPS request at a time and a jittered interval. Each response holds at most sixteen endpoints with a sixty-second lifetime. A publisher authorizes up to thirty-two readers and accepts one snapshot request per reader in twenty seconds. Use the existing certificate pin and bearer validation.

## Evidence

The paired HTTPS fixture imports a narrowly shared endpoint and checks denial to an unlisted paired reader, invalid scope, and repeated access under the rate limit. It confirms the receiver's paired peer directory and advertisements stay independent of imported hints. Representative LAN/Wi-Fi recovery and capacity measurements remain field work. [Transport specification](../specs/0003-lan-sync-and-transport.md#bounded-peer-exchange)

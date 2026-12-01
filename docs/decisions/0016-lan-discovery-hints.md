# 0016 LAN discovery hints

English | [中文](0016-lan-discovery-hints.zh.md)

Accepted for the IPv4 prototype.

## Decision

Enable discovery only when the operator selects a local IPv4 interface for the TLS peer listener. Advertise an ephemeral instance, endpoint and protocol version on `_linko._tcp.local`. Require the complete PTR, SRV, TXT and A record set in one response and check that the advertised address matches the sender address. Keep up to 64 transient hints. Coalesce queries into at most one reply per second and handle up to 64 input packets per second. The loopback API exposes hints for inspection. Explicit pairing still owns peer identity and credentials.

## Evidence

The Docker fixture exercises multicast on an isolated IPv4 bridge and verifies that each node discovers the other with an empty peer directory. Field measurements still need representative wired and Wi-Fi networks. [Transport specification](../specs/0003-lan-sync-and-transport.md#pairing-and-discovery) · [mDNS](https://www.rfc-editor.org/rfc/rfc6762) · [DNS-SD](https://www.rfc-editor.org/rfc/rfc6763)

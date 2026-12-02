# 0016 LAN discovery hints

English | [中文](0016-lan-discovery-hints.zh.md)

Accepted for the IPv4 prototype.

## Decision

Enable discovery only when the operator selects a local IPv4 interface for the TLS peer listener. Run the Rust `mdns-sd` library in an optional local helper. It manages DNS-SD publication and browsing, multicast sockets, protocol timers, and record expiry. Advertise an ephemeral instance, the selected address and HTTPS port, and the protocol version on `_linko._tcp.local`. Use only resolved IPv4 endpoints on the selected interface and subnet.

The Node process owns up to 64 untrusted hints, deduplicated by endpoint. The helper reports service removal or expiry through stdio. The node clears its hints when the helper exits. The helper receives the selected interface and endpoint, with no inherited environment or pairing configuration. The loopback API exposes hints for inspection. Explicit pairing still owns peer identity and credentials.

## Evidence

The Docker fixture exercises multicast on two isolated IPv4 bridges. A node attached to both discovers and is discovered by a node on the selected bridge. A third node can reach its TLS endpoint on the second bridge and receives no hint there. Discovery leaves the peer directories empty. Field measurements still need representative wired and Wi-Fi networks. [Transport specification](../specs/0003-lan-sync-and-transport.md#pairing-and-discovery) · [mdns-sd](https://docs.rs/mdns-sd/) · [DNS-SD](https://www.rfc-editor.org/rfc/rfc6763)

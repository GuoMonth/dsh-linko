# 0026 Configured DNS rendezvous

English | [中文](0026-configured-dns-rendezvous.zh.md)

Accepted for optional IPv4 endpoint discovery across routed segments.

## Decision

Use unicast DNS-SD with a numeric IPv4 resolver and an explicitly configured discovery domain. Use the Rust Hickory Resolver for DNS queries, response parsing, retries, and record lifetimes. Resolve `_linko._tcp` under the configured domain using PTR, SRV, TXT, and IPv4 A records. An operator-managed zone provides the records. Accept endpoints whose instance and target stay in that zone and whose TXT record advertises `v=1`.

Browse up to eight qualifying instances and keep up to sixteen deduplicated HTTPS endpoints. Each hint expires at the earliest record expiry, capped at 120 seconds. Apply startup jitter, a refresh interval of 30 to 35 seconds after each attempt, and one helper operation at a time. Expose the result as an advisory snapshot beside local multicast discovery. Explicit pairing retains control of peer identity and credentials.

## Evidence

The native fixture uses Hickory DNS messages over a loopback resolver socket. It verifies out-of-domain rejection, version matching, duplicate endpoints, and query and lifetime bounds. In a separate loopback run with dnsmasq, a hint expired during DNS loss. The same Linko process kept serving its local API and recovered a changed hint when the authority restarted. Representative routed LAN and Wi-Fi measurements remain field work. [Transport specification](../specs/0003-lan-sync-and-transport.md#configured-dns-rendezvous) · [DNS-SD](https://www.rfc-editor.org/rfc/rfc6763) · [Hickory Resolver](https://docs.rs/hickory-resolver)

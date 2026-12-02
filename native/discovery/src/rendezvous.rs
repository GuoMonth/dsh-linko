use hickory_resolver::{
    TokioResolver,
    config::{NameServerConfig, ResolveHosts, ResolverConfig},
    lookup::Lookup,
    net::{NetError, runtime::TokioRuntimeProvider},
    proto::rr::{Name, RData, RecordType},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    error::Error,
    net::{Ipv4Addr, SocketAddrV4},
    time::{Duration, Instant},
};

const MAX_INSTANCES: usize = 8;
const MAX_ADDRESSES: usize = 2;
const MAX_TTL: Duration = Duration::from_secs(120);
const TOTAL_TIMEOUT: Duration = Duration::from_secs(4);

pub fn resolve(server: &str, domain: &str) -> Result<Value, Box<dyn Error>> {
    let server = server.parse::<SocketAddrV4>()?;
    if server.port() == 0 || !usable_unicast(*server.ip()) {
        return Err("rendezvous requires a unicast IPv4 DNS server and port".into());
    }
    let domain = Name::from_ascii(domain)?;
    if !domain.is_fqdn() || domain.num_labels() < 2 {
        return Err("rendezvous requires a fully qualified discovery domain".into());
    }
    let service = Name::from_ascii(format!("_linko._tcp.{domain}"))?;

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let resolver = resolver(server)?;
        let hints =
            tokio::time::timeout(TOTAL_TIMEOUT, discover(&resolver, domain, service)).await??;
        Ok(json!({ "hints": hints }))
    })
}

fn resolver(server: SocketAddrV4) -> Result<TokioResolver, NetError> {
    let mut name_server = NameServerConfig::udp_and_tcp((*server.ip()).into());
    for connection in &mut name_server.connections {
        connection.port = server.port();
    }
    let mut config = ResolverConfig::default();
    config.add_name_server(name_server);
    let mut builder = TokioResolver::builder_with_config(config, TokioRuntimeProvider::new());
    let options = builder.options_mut();
    options.use_hosts_file = ResolveHosts::Never;
    options.attempts = 1;
    options.timeout = Duration::from_millis(500);
    options.num_concurrent_reqs = 1;
    options.positive_max_ttl = Some(MAX_TTL);
    builder.build()
}

async fn discover(
    resolver: &TokioResolver,
    domain: Name,
    service: Name,
) -> Result<Vec<Value>, NetError> {
    let pointers = match resolver.lookup(service.clone(), RecordType::PTR).await {
        Ok(pointers) => pointers,
        Err(error) if error.is_no_records_found() => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut instances = BTreeSet::new();
    for record in pointers.answers() {
        let RData::PTR(pointer) = &record.data else {
            continue;
        };
        if record.name == service
            && pointer.0.num_labels() == service.num_labels() + 1
            && service.zone_of(&pointer.0)
        {
            instances.insert(pointer.0.clone());
            if instances.len() == MAX_INSTANCES {
                break;
            }
        }
    }

    let mut endpoints = BTreeMap::new();
    for instance in instances {
        if let Some((addresses, port, expires)) =
            resolve_instance(resolver, &domain, instance).await
        {
            for address in addresses {
                let expires = expires.min(pointers.valid_until());
                endpoints
                    .entry(SocketAddrV4::new(address, port))
                    .and_modify(|previous: &mut Instant| *previous = (*previous).min(expires))
                    .or_insert(expires);
            }
        }
    }
    let now = Instant::now();
    Ok(endpoints
        .into_iter()
        .filter_map(|(endpoint, expires)| {
            let ttl = expires
                .saturating_duration_since(now)
                .min(MAX_TTL)
                .as_millis();
            (ttl > 0)
                .then(|| json!({ "address": endpoint.ip(), "port": endpoint.port(), "ttlMs": ttl }))
        })
        .collect())
}

async fn resolve_instance(
    resolver: &TokioResolver,
    domain: &Name,
    instance: Name,
) -> Option<(Vec<Ipv4Addr>, u16, Instant)> {
    let services = resolver
        .lookup(instance.clone(), RecordType::SRV)
        .await
        .ok()?;
    let mut srv_records = services
        .answers()
        .iter()
        .filter_map(|record| match &record.data {
            RData::SRV(srv) if record.name == instance => Some(srv),
            _ => None,
        });
    let srv = srv_records.next()?;
    let host = &srv.target;
    if srv_records.next().is_some() || srv.port == 0 || host == domain || !domain.zone_of(host) {
        return None;
    }
    let metadata = resolver
        .lookup(instance.clone(), RecordType::TXT)
        .await
        .ok()?;
    if !supports_version(&metadata, &instance) {
        return None;
    }
    let addresses = resolver.lookup(host.clone(), RecordType::A).await.ok()?;
    let resolved = addresses
        .answers()
        .iter()
        .filter_map(|record| match &record.data {
            RData::A(a)
                if &record.name == host
                    && usable_unicast(a.0)
                    && !a.0.is_loopback()
                    && !a.0.is_link_local() =>
            {
                Some(a.0)
            }
            _ => None,
        })
        .take(MAX_ADDRESSES)
        .collect();
    let expires = services
        .valid_until()
        .min(metadata.valid_until())
        .min(addresses.valid_until());
    Some((resolved, srv.port, expires))
}

fn supports_version(lookup: &Lookup, instance: &Name) -> bool {
    let mut versions = lookup
        .answers()
        .iter()
        .filter_map(|record| match &record.data {
            RData::TXT(txt) if &record.name == instance => Some(txt.txt_data.iter()),
            _ => None,
        })
        .flatten()
        .filter(|part| {
            part.get(..2)
                .is_some_and(|key| key.eq_ignore_ascii_case(b"v="))
        });
    versions
        .next()
        .is_some_and(|part| part.eq_ignore_ascii_case(b"v=1"))
        && versions.next().is_none()
}

fn usable_unicast(address: Ipv4Addr) -> bool {
    (1..224).contains(&address.octets()[0])
}

#[cfg(test)]
mod tests {
    use super::*;
    use hickory_resolver::proto::{
        op::Message,
        rr::{
            Record,
            rdata::{A, PTR, SRV, TXT},
        },
    };
    use std::{
        net::SocketAddr,
        sync::{Arc, Mutex},
    };
    use tokio::net::UdpSocket;

    fn name(value: &str) -> Name {
        Name::from_ascii(value).unwrap()
    }

    fn records() -> Vec<Record> {
        let browse = name("_linko._tcp.mesh.test.");
        let mut records = vec![
            Record::from_rdata(
                browse.clone(),
                30,
                RData::PTR(PTR(name("other._linko._tcp.outside.test."))),
            ),
            Record::from_rdata(
                name("node.mesh.test."),
                30,
                RData::A(A(Ipv4Addr::new(10, 0, 2, 5))),
            ),
            Record::from_rdata(
                name("loop.mesh.test."),
                30,
                RData::A(A(Ipv4Addr::LOCALHOST)),
            ),
        ];
        for (instance, host, port, version) in [
            ("one", "node.mesh.test.", 8788, "1"),
            ("duplicate", "node.mesh.test.", 8788, "1"),
            ("outside", "remote.outside.test.", 8789, "1"),
            ("wrong-version", "node.mesh.test.", 8790, "2"),
            ("loopback", "loop.mesh.test.", 8791, "1"),
        ] {
            let instance = name(&format!("{instance}._linko._tcp.mesh.test."));
            records.push(Record::from_rdata(
                browse.clone(),
                30,
                RData::PTR(PTR(instance.clone())),
            ));
            records.push(Record::from_rdata(
                instance.clone(),
                30,
                RData::SRV(SRV::new(0, 0, port, name(host))),
            ));
            let text = TXT::try_new(std::iter::once(format!("v={version}").into_bytes())).unwrap();
            records.push(Record::from_rdata(instance, 1, RData::TXT(text)));
        }
        for ordinal in 0..MAX_INSTANCES {
            let extra = name(&format!("extra-{ordinal}._linko._tcp.mesh.test."));
            records.push(Record::from_rdata(
                browse.clone(),
                30,
                RData::PTR(PTR(extra)),
            ));
        }
        records
    }

    #[test]
    fn configured_dns_returns_only_scoped_versioned_endpoints_with_bounded_ttl() {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let listener = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
                let SocketAddr::V4(server) = listener.local_addr().unwrap() else {
                    unreachable!()
                };
                let queries = Arc::new(Mutex::new(Vec::new()));
                let observed = Arc::clone(&queries);
                let fixture = tokio::spawn(async move {
                    let records = records();
                    let mut wire = [0; 2048];
                    loop {
                        let (size, peer) = listener.recv_from(&mut wire).await.unwrap();
                        let message = Message::from_vec(&wire[..size]).unwrap();
                        let question = &message.queries[0];
                        observed.lock().unwrap().push(question.name().clone());
                        let mut reply =
                            Message::response(message.metadata.id, message.metadata.op_code);
                        reply.metadata.authoritative = true;
                        reply.metadata.recursion_desired = message.metadata.recursion_desired;
                        reply.metadata.recursion_available = true;
                        reply.add_query(question.clone());
                        reply.add_answers(
                            records
                                .iter()
                                .filter(|record| {
                                    &record.name == question.name()
                                        && record.record_type() == question.query_type()
                                })
                                .cloned(),
                        );
                        listener
                            .send_to(&reply.to_vec().unwrap(), peer)
                            .await
                            .unwrap();
                    }
                });

                let resolver = resolver(server).unwrap();
                let domain = name("mesh.test.");
                let result = tokio::time::timeout(
                    TOTAL_TIMEOUT,
                    discover(&resolver, domain.clone(), name("_linko._tcp.mesh.test.")),
                )
                .await
                .unwrap()
                .unwrap();
                assert_eq!(result.len(), 1);
                assert_eq!(result[0]["address"], "10.0.2.5");
                assert_eq!(result[0]["port"], 8788);
                assert!((1..=1_000).contains(&result[0]["ttlMs"].as_u64().unwrap()));
                let queries = queries.lock().unwrap();
                assert!(queries.iter().all(|query| domain.zone_of(query)));
                assert!(queries.len() <= 1 + 3 * MAX_INSTANCES);
                assert!(!queries.contains(&name("extra-7._linko._tcp.mesh.test.")));
                fixture.abort();
            });
    }
}

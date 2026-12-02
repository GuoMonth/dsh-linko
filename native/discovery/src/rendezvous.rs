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

    #[derive(Default)]
    struct DnsTrace {
        queries: Vec<Name>,
        received_bytes: usize,
        sent_bytes: usize,
    }

    async fn serve_catalog(
        records: Vec<Record>,
    ) -> (
        SocketAddrV4,
        Arc<Mutex<DnsTrace>>,
        tokio::task::JoinHandle<()>,
    ) {
        let listener = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let SocketAddr::V4(server) = listener.local_addr().unwrap() else {
            unreachable!()
        };
        let mut indexed = BTreeMap::<_, Vec<_>>::new();
        for record in records {
            indexed
                .entry((record.name.clone(), record.record_type()))
                .or_default()
                .push(record);
        }
        let trace = Arc::new(Mutex::new(DnsTrace::default()));
        let recorded = Arc::clone(&trace);
        let task = tokio::spawn(async move {
            let mut wire = [0; 2048];
            loop {
                let (size, peer) = listener.recv_from(&mut wire).await.unwrap();
                let request = Message::from_vec(&wire[..size]).unwrap();
                let question = &request.queries[0];
                let mut reply = Message::response(request.metadata.id, request.metadata.op_code);
                reply.metadata.authoritative = true;
                reply.metadata.recursion_desired = request.metadata.recursion_desired;
                reply.metadata.recursion_available = true;
                reply.add_query(question.clone());
                if let Some(records) =
                    indexed.get(&(question.name().clone(), question.query_type()))
                {
                    reply.add_answers(records.iter().cloned());
                }
                let response = reply.to_vec().unwrap();
                {
                    let mut counts = recorded.lock().unwrap();
                    counts.queries.push(question.name().clone());
                    counts.received_bytes += size;
                    counts.sent_bytes += response.len();
                }
                listener.send_to(&response, peer).await.unwrap();
            }
        });
        (server, trace, task)
    }

    fn scoped_catalog(participants: usize) -> (Vec<(Name, Vec<Ipv4Addr>)>, Vec<Record>) {
        const PARTICIPANTS_PER_SCOPE: usize = 10;
        let mut domains = Vec::new();
        let mut records = Vec::new();
        for scope in 0..participants / PARTICIPANTS_PER_SCOPE {
            let domain = name(&format!("scope-{scope}.mesh.test."));
            let service = name(&format!("_linko._tcp.{domain}"));
            let mut addresses = Vec::new();
            for number in 0..PARTICIPANTS_PER_SCOPE {
                let instance = name(&format!("node-{number}.{service}"));
                let host = name(&format!("node-{number}.{domain}"));
                let ordinal = scope * PARTICIPANTS_PER_SCOPE + number;
                let address =
                    Ipv4Addr::new(10, 75, (ordinal / 250) as u8, (ordinal % 250 + 1) as u8);
                addresses.push(address);
                records.extend([
                    Record::from_rdata(service.clone(), 60, RData::PTR(PTR(instance.clone()))),
                    Record::from_rdata(
                        instance.clone(),
                        60,
                        RData::SRV(SRV::new(0, 0, 8788, host.clone())),
                    ),
                    Record::from_rdata(
                        instance,
                        60,
                        RData::TXT(TXT::try_new(std::iter::once(b"v=1".to_vec())).unwrap()),
                    ),
                    Record::from_rdata(host, 60, RData::A(A(address))),
                ]);
            }
            domains.push((domain, addresses));
        }
        (domains, records)
    }

    #[test]
    fn scoped_rendezvous_catalog_at_scale() {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                for participants in [100, 1_000, 10_000, 20_000] {
                    let started = Instant::now();
                    let (domains, records) = scoped_catalog(participants);
                    let (server, trace, task) = serve_catalog(records).await;
                    let resolver = resolver(server).unwrap();
                    let mut last_query = 0;
                    let mut peak_hints = 0;
                    for (domain, addresses) in &domains {
                        let service = name(&format!("_linko._tcp.{domain}"));
                        let result = tokio::time::timeout(
                            TOTAL_TIMEOUT,
                            discover(&resolver, domain.clone(), service),
                        )
                        .await
                        .unwrap()
                        .unwrap();
                        assert_eq!(result.len(), 8);
                        peak_hints = peak_hints.max(result.len());
                        let observed: BTreeSet<_> = result
                            .iter()
                            .map(|hint| {
                                hint["address"]
                                    .as_str()
                                    .unwrap()
                                    .parse::<Ipv4Addr>()
                                    .unwrap()
                            })
                            .collect();
                        assert_eq!(observed.len(), 8);
                        assert!(observed.iter().all(|address| addresses.contains(address)));
                        assert!(result.iter().all(|hint| hint["port"] == 8788
                            && (1..=60_000).contains(&hint["ttlMs"].as_u64().unwrap())));
                        let state = trace.lock().unwrap();
                        let queries = &state.queries[last_query..];
                        assert!(!queries.is_empty() && queries.len() <= 25);
                        assert!(queries.iter().all(|query| domain.zone_of(query)));
                        last_query = state.queries.len();
                    }
                    task.abort();
                    let state = trace.lock().unwrap();
                    println!(
                        "{}",
                        json!({
                            "participants": participants,
                            "scopes": domains.len(),
                            "maxHintsPerScope": peak_hints,
                            "udpQueries": state.queries.len(),
                            "udpQueryBytes": state.received_bytes,
                            "udpReplyBytes": state.sent_bytes,
                            "elapsedMs": started.elapsed().as_millis(),
                        })
                    );
                }
            });
    }

    #[test]
    fn configured_dns_returns_only_scoped_versioned_endpoints_with_bounded_ttl() {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let (server, trace, fixture) = serve_catalog(records()).await;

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
                let trace = trace.lock().unwrap();
                let queries = &trace.queries;
                assert!(queries.iter().all(|query| domain.zone_of(query)));
                assert!(queries.len() <= 1 + 3 * MAX_INSTANCES);
                assert!(!queries.contains(&name("extra-7._linko._tcp.mesh.test.")));
                fixture.abort();
            });
    }
}

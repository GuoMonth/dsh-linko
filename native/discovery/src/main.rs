use mdns_sd::{
    DaemonStatus, IfKind, IfPredicate, RecvTimeoutError, ResolvedService, ScopedIp, ServiceDaemon,
    ServiceEvent, ServiceInfo,
};
use serde_json::{Value, json};
use std::{
    env,
    error::Error,
    io::{self, Read, Write},
    net::{IpAddr, Ipv4Addr},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

const SERVICE: &str = "_linko._tcp.local.";
const STOP_WAIT: Duration = Duration::from_millis(400);

mod rendezvous;

struct Interface {
    name: String,
    address: Ipv4Addr,
    mask: u32,
}

impl Interface {
    fn contains(&self, address: Ipv4Addr) -> bool {
        let host = u32::from(address);
        let network = u32::from(self.address) & self.mask;
        host & self.mask == network
            && !address.is_unspecified()
            && !address.is_broadcast()
            && !address.is_loopback()
            && !address.is_multicast()
            && (self.mask >= u32::MAX - 1 || (host != network && host != (network | !self.mask)))
    }

    fn resolve(&self, service: &ResolvedService) -> Option<Ipv4Addr> {
        if service.get_port() == 0 || service.get_property_val_str("v") != Some("1") {
            return None;
        }
        let mut addresses = service.get_addresses().iter().filter_map(|scoped| {
            let ScopedIp::V4(v4) = scoped else {
                return None;
            };
            let address = *v4.addr();
            (self.contains(address)
                && v4
                    .interface_ids()
                    .iter()
                    .any(|scope| scope.name == self.name))
            .then_some(address)
        });
        let first = addresses.next()?;
        addresses.all(|address| address == first).then_some(first)
    }
}

fn send(output: &mut impl Write, message: Value) -> io::Result<()> {
    serde_json::to_writer(&mut *output, &message)?;
    output.write_all(b"\n")?;
    output.flush()
}

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    if let [mode, server, domain] = args.as_slice()
        && mode == "--rendezvous"
    {
        let result = rendezvous::resolve(server, domain)?;
        return Ok(send(&mut io::stdout().lock(), result)?);
    }
    let [name, address, mask, port, label]: [String; 5] = args
        .try_into()
        .map_err(|_| "expected an interface, IPv4 address, mask, port and instance label")?;
    let interface = Interface {
        name,
        address: address.parse()?,
        mask: u32::from(mask.parse::<Ipv4Addr>()?),
    };
    let port = port.parse::<u16>()?;
    if port == 0
        || !interface.contains(interface.address)
        || !label.starts_with("linko-")
        || label.len() != 30
        || !label.as_bytes()[6..].iter().all(u8::is_ascii_hexdigit)
    {
        return Err("invalid discovery endpoint or instance label".into());
    }

    let daemon = ServiceDaemon::new()?;
    daemon.disable_interface(IfKind::All)?;
    let name = interface.name.clone();
    let address = IpAddr::V4(interface.address);
    daemon.enable_interface(IfKind::Predicate(IfPredicate::new(move |candidate| {
        candidate.name == name && candidate.ip() == address
    })))?;
    let DaemonStatus::Running(state) = daemon.status()?.recv_timeout(Duration::from_secs(2))?
    else {
        return Err("mDNS daemon is inactive".into());
    };
    let [selected] = state.enabled_intfs() else {
        return Err("mDNS enabled an unexpected set of interfaces".into());
    };
    let joined = selected
        .ipv4()
        .is_some_and(|membership| membership.is_joined() && membership.addrs() == [address]);
    if selected.name() != interface.name || selected.ipv6().is_some() || !joined {
        return Err("mDNS could not join the selected IPv4 interface".into());
    }
    let service = ServiceInfo::new(
        SERVICE,
        &label,
        &format!("{label}.local."),
        IpAddr::V4(interface.address),
        port,
        &[("v", "1")][..],
    )?;
    let own_instance = service.get_fullname().to_ascii_lowercase();
    daemon.register(service)?;
    let events = daemon.browse(SERVICE)?;
    let stopped = Arc::new(AtomicBool::new(false));
    let parent_closed = Arc::clone(&stopped);
    thread::spawn(move || {
        let _ = io::stdin().read(&mut [0]);
        parent_closed.store(true, Ordering::Release);
    });

    let result = (|| -> Result<(), Box<dyn Error>> {
        let mut output = io::stdout().lock();
        send(&mut output, json!({"kind": "ready"}))?;
        while !stopped.load(Ordering::Acquire) {
            let event = match events.recv_timeout(Duration::from_millis(100)) {
                Ok(event) => event,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(error) => return Err(error.into()),
            };
            let (instance, target) = match event {
                ServiceEvent::ServiceResolved(service) => (
                    service.get_fullname().to_ascii_lowercase(),
                    interface
                        .resolve(&service)
                        .map(|address| (address, service.get_port())),
                ),
                ServiceEvent::ServiceRemoved(_, instance) => (instance.to_ascii_lowercase(), None),
                _ => continue,
            };
            if instance == own_instance || instance.len() > 256 {
                continue;
            }
            let message = match target {
                Some((address, port)) => {
                    json!({"kind": "resolved", "instance": instance, "address": address, "port": port})
                }
                None => json!({"kind": "removed", "instance": instance}),
            };
            send(&mut output, message)?;
        }
        Ok(())
    })();
    let _ = daemon.stop_browse(SERVICE);
    if let Ok(reply) = daemon.unregister(&own_instance) {
        let _ = reply.recv_timeout(STOP_WAIT);
    }
    if let Ok(reply) = daemon.shutdown() {
        let _ = reply.recv_timeout(STOP_WAIT);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_accepts_only_usable_ipv4_hosts_on_the_selected_subnet() {
        let link = Interface {
            name: "fixture".into(),
            address: Ipv4Addr::new(192, 0, 2, 15),
            mask: u32::from(Ipv4Addr::new(255, 255, 255, 0)),
        };
        assert!(link.contains(Ipv4Addr::new(192, 0, 2, 16)));
        assert!(!link.contains(Ipv4Addr::new(192, 0, 2, 0)));
        assert!(!link.contains(Ipv4Addr::new(192, 0, 2, 255)));
        assert!(!link.contains(Ipv4Addr::new(192, 0, 3, 16)));
        assert!(!link.contains(Ipv4Addr::new(224, 0, 0, 251)));
    }
}

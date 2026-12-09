use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use std::sync::{Arc, Mutex, MutexGuard};
use time::{Duration, OffsetDateTime};

// Each certificate spends one period advertised and one period serving.
// It is still valid for a day at the end of those twelve days.
const PERIOD: Duration = Duration::days(6);
const BACKDATE: Duration = Duration::hours(6);

#[derive(Debug)]
struct Certificate {
    key: Arc<CertifiedKey>,
    hash: [u8; 32],
}

impl Certificate {
    fn generate(now: OffsetDateTime) -> Result<Self, String> {
        let key = rcgen::KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)
            .map_err(|e| format!("cannot generate WebTransport key: {e}"))?;
        let mut params = rcgen::CertificateParams::new(vec!["localhost".into()])
            .map_err(|e| format!("cannot create WebTransport certificate: {e}"))?;
        params.not_before = now - BACKDATE;
        params.not_after = now + Duration::days(13);
        let cert = params
            .self_signed(&key)
            .map_err(|e| format!("cannot sign WebTransport certificate: {e}"))?;
        let hash = certificate_hash(cert.der());
        let certified = CertifiedKey::from_der(
            vec![cert.der().clone()],
            rustls_pki_types::PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
            &web_transport_quinn::crypto::default_provider(),
        )
        .map_err(|e| format!("cannot load generated WebTransport key: {e}"))?;
        Ok(Self {
            key: Arc::new(certified),
            hash,
        })
    }
}

pub(super) fn certificate_hash(cert: &[u8]) -> [u8; 32] {
    ring::digest::digest(&ring::digest::SHA256, cert)
        .as_ref()
        .try_into()
        .unwrap()
}

#[derive(Debug)]
struct Certificates {
    current: Certificate,
    next: Certificate,
    since: OffsetDateTime,
}

impl Certificates {
    fn new(now: OffsetDateTime) -> Result<Self, String> {
        Ok(Self {
            current: Certificate::generate(now)?,
            next: Certificate::generate(now)?,
            since: now,
        })
    }

    fn refresh(&mut self, now: OffsetDateTime) -> Result<(), String> {
        let age = now - self.since;
        if age < -BACKDATE || age >= PERIOD * 2 {
            // A clock change or long suspend can outlive both pins.
            *self = Self::new(now)?;
        } else if age >= PERIOD {
            self.current = std::mem::replace(&mut self.next, Certificate::generate(now)?);
            self.since += PERIOD;
        }
        Ok(())
    }
}

/// Discovery and TLS select from the same certificates, including immediately
/// after a host resumes, before its maintenance timer has run.
#[derive(Debug)]
pub(super) struct RotatingIdentity(Mutex<Certificates>);

impl RotatingIdentity {
    pub(super) fn new() -> Result<Self, String> {
        Ok(Self(Mutex::new(Certificates::new(
            OffsetDateTime::now_utc(),
        )?)))
    }

    fn certificates(&self) -> Result<MutexGuard<'_, Certificates>, String> {
        let mut certs = self.0.lock().unwrap();
        certs.refresh(OffsetDateTime::now_utc())?;
        Ok(certs)
    }

    pub(super) fn hashes(&self) -> Result<[[u8; 32]; 2], String> {
        let certs = self.certificates()?;
        Ok([certs.current.hash, certs.next.hash])
    }
}

impl ResolvesServerCert for RotatingIdentity {
    fn resolve(&self, _: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        self.certificates()
            .map(|certs| certs.current.key.clone())
            .map_err(|e| {
                eprintln!("YAS edge: {e}");
            })
            .ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{WebTransportOptions, WebTransportPins, prepare_web_transport};
    use web_transport_quinn::{ClientBuilder, Server, Session};

    #[test]
    fn catches_up_after_sleep_or_a_clock_reset() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let now = OffsetDateTime::now_utc();
        let mut certs = Certificates::new(now).unwrap();
        let initial = certs.current.hash;
        let staged = certs.next.hash;
        certs.refresh(now + PERIOD - Duration::seconds(1)).unwrap();
        assert_eq!(certs.current.hash, initial);
        certs.refresh(now + PERIOD + Duration::days(4)).unwrap();
        assert_eq!(certs.current.hash, staged);
        let next = certs.next.hash;
        certs.refresh(now + PERIOD * 2).unwrap();
        assert_eq!(certs.current.hash, next);
        let stale = certs.next.hash;
        certs.refresh(now + Duration::days(40)).unwrap();
        assert_ne!(certs.current.hash, stale);
        assert_ne!(certs.current.hash, next);
        let future = certs.current.hash;
        certs.refresh(now).unwrap();
        assert_ne!(certs.current.hash, future);
        assert_eq!(certs.since, now);
    }

    async fn open_with_pin(server: &mut Server, pin: [u8; 32]) -> (Session, Session) {
        let client = ClientBuilder::new()
            .with_server_certificate_hashes(vec![pin.to_vec()])
            .unwrap();
        let url =
            url::Url::parse(&format!("https://{}/edge", server.local_addr().unwrap())).unwrap();
        let (local, remote) = tokio::join!(client.connect(url), async {
            server.accept().await.unwrap().ok().await.unwrap()
        },);
        (local.unwrap(), remote)
    }

    #[tokio::test]
    async fn advertised_successor_works_at_rollover_with_the_previous_session_still_open() {
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let options = WebTransportOptions {
                addr: "127.0.0.1:0".into(),
                public_port: 443,
                certificate: None,
                private_key: None,
                pin_certificate: false,
            };
            let (mut server, advertisement, _) = prepare_web_transport(Some(options)).unwrap().unwrap();
            let WebTransportPins::Managed(identity) = &advertisement.pins else {
                panic!("expected managed certificates");
            };
            let [current, next] = identity.hashes().unwrap();
            assert_eq!(advertisement.json().unwrap(), format!(
                r#"{{"webTransport":{{"port":443,"certificateHash":"{}","nextCertificateHash":"{}"}}}}"#,
                crate::hex(&current), crate::hex(&next)
            ));
            let (first, peer) = open_with_pin(&mut server, current).await;
            identity.0.lock().unwrap().since -= PERIOD;
            let _second = open_with_pin(&mut server, next).await;
            let [active, successor] = identity.hashes().unwrap();
            assert_eq!(active, next);
            assert_ne!(successor, current);
            assert_ne!(successor, active);

            let mut send = first.open_uni().await.unwrap();
            send.write_all(b"ok").await.unwrap();
            let mut recv = peer.accept_uni().await.unwrap();
            let mut data = [0; 2];
            recv.read_exact(&mut data).await.unwrap();
            assert_eq!(&data, b"ok");
        })
        .await
        .expect("pinned WebTransport handshakes and original session");
    }
}

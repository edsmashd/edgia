use crate::paths::{atomic_write, EdgierPaths};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use chrono::{Datelike, Duration as ChronoDuration, Utc};
use moka::sync::Cache;
use rcgen::{
    BasicConstraints, Certificate, CertificateParams, DnType, ExtendedKeyUsagePurpose, Ia5String,
    IsCa, KeyPair, KeyUsagePurpose, SanType, PKCS_ECDSA_P256_SHA256,
};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::server::{ClientHello, ResolvesServerCert};
use rustls::sign::CertifiedKey;
use sha2::{Digest, Sha256};
use std::fs;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

#[derive(Debug)]
struct SingleCertResolver(Arc<CertifiedKey>);

impl ResolvesServerCert for SingleCertResolver {
    fn resolve(&self, _client_hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(Arc::clone(&self.0))
    }
}

pub struct TlsCa {
    ca_cert: Certificate,
    ca_key: KeyPair,
    ca_der: CertificateDer<'static>,
    shared_leaf_key: KeyPair,
    shared_signing_key: Arc<dyn rustls::sign::SigningKey>,
    pub ca_spki_b64: String,
    pub ca_trusted: bool,
    leaf_cache: Cache<String, Arc<CertifiedKey>>,
    server_cfg_cache: Cache<String, Arc<rustls::ServerConfig>>,
}

impl TlsCa {
    pub fn load_or_create(paths: &EdgierPaths) -> anyhow::Result<Self> {
        paths.ensure_dirs()?;
        let pem_path = paths.ca_pem_path();
        let key_path = paths.ca_key_path();
        let cer_path = paths.ca_cer_path();
        let spki_path = paths.ca_spki_path();

        let (ca_cert, ca_key, ca_der) = if pem_path.exists() && key_path.exists() {
            let pem_str = fs::read_to_string(&pem_path)?;
            let key_str = fs::read_to_string(&key_path)?;
            let ca_key = KeyPair::from_pem(&key_str)?;
            let ca_params = CertificateParams::from_ca_cert_pem(&pem_str)?;
            let ca_cert = ca_params.self_signed(&ca_key)?;
            let ca_der = if cer_path.exists() {
                CertificateDer::from(fs::read(&cer_path)?)
            } else {
                let mut reader = std::io::Cursor::new(pem_str.as_bytes());
                let parsed = rustls_pemfile::certs(&mut reader)
                    .next()
                    .transpose()?
                    .unwrap_or_else(|| ca_cert.der().clone());
                atomic_write(&cer_path, parsed.as_ref())?;
                parsed
            };
            (ca_cert, ca_key, ca_der)
        } else {
            let ca_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)?;
            let mut params = CertificateParams::new(Vec::new())?;
            params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
            params.key_usages = vec![
                KeyUsagePurpose::KeyCertSign,
                KeyUsagePurpose::CrlSign,
                KeyUsagePurpose::DigitalSignature,
            ];
            params
                .distinguished_name
                .push(DnType::CommonName, "Edgier Local Root CA");
            params
                .distinguished_name
                .push(DnType::OrganizationName, "Project Edgier");

            let now = Utc::now();
            let before = now - ChronoDuration::days(1);
            let after = now + ChronoDuration::days(3650);
            params.not_before = rcgen::date_time_ymd(
                before.year(),
                before.month() as u8,
                before.day() as u8,
            );
            params.not_after = rcgen::date_time_ymd(
                after.year(),
                after.month() as u8,
                after.day() as u8,
            );

            let ca_cert = params.self_signed(&ca_key)?;
            let pem = ca_cert.pem();
            let key_pem = ca_key.serialize_pem();
            let der = ca_cert.der().clone();

            atomic_write(&pem_path, pem.as_bytes())?;
            atomic_write(&key_path, key_pem.as_bytes())?;
            atomic_write(&cer_path, der.as_ref())?;
            (ca_cert, ca_key, der)
        };

        let spki_hash = Sha256::digest(ca_key.public_key_der());
        let ca_spki_b64 = B64.encode(spki_hash);
        if !spki_path.exists()
            || fs::read_to_string(&spki_path)
                .map(|s| s.trim() != ca_spki_b64)
                .unwrap_or(true)
        {
            atomic_write(&spki_path, ca_spki_b64.as_bytes())?;
        }

        let shared_leaf_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256)?;
        let shared_pkcs8 = PrivatePkcs8KeyDer::from(shared_leaf_key.serialize_der());
        let shared_signing_key =
            rustls::crypto::ring::sign::any_supported_type(&PrivateKeyDer::Pkcs8(shared_pkcs8))
                .map_err(|e| anyhow::anyhow!("failed to build shared leaf signing key: {e:?}"))?;

        let ca_trusted = detect_ca_trusted(ca_der.as_ref());
        let leaf_cache = Cache::builder()
            .max_capacity(2048)
            .time_to_live(Duration::from_secs(24 * 3600))
            .build();
        let server_cfg_cache = Cache::builder()
            .max_capacity(2048)
            .time_to_live(Duration::from_secs(24 * 3600))
            .build();

        Ok(Self {
            ca_cert,
            ca_key,
            ca_der,
            shared_leaf_key,
            shared_signing_key,
            ca_spki_b64,
            ca_trusted,
            leaf_cache,
            server_cfg_cache,
        })
    }

    pub fn ca_pem_bytes(&self) -> String {
        self.ca_cert.pem()
    }

    pub fn get_or_create_leaf(&self, raw_host: &str) -> anyhow::Result<Arc<CertifiedKey>> {
        let host = normalize_cert_host(raw_host);
        self.leaf_cache
            .try_get_with(host.clone(), || -> anyhow::Result<Arc<CertifiedKey>> {
                let mut params = CertificateParams::new(Vec::new())?;
                params.is_ca = IsCa::NoCa;
                params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
                params.key_usages = vec![
                    KeyUsagePurpose::DigitalSignature,
                    KeyUsagePurpose::KeyEncipherment,
                ];
                params
                    .distinguished_name
                    .push(DnType::CommonName, host.clone());

                if let Ok(ip) = host.parse::<IpAddr>() {
                    params.subject_alt_names.push(SanType::IpAddress(ip));
                } else {
                    let ia5 = Ia5String::try_from(host.clone())?;
                    params.subject_alt_names.push(SanType::DnsName(ia5));
                }

                let now = Utc::now();
                let before = now - ChronoDuration::days(1);
                let after = now + ChronoDuration::days(30);
                params.not_before = rcgen::date_time_ymd(
                    before.year(),
                    before.month() as u8,
                    before.day() as u8,
                );
                params.not_after = rcgen::date_time_ymd(
                    after.year(),
                    after.month() as u8,
                    after.day() as u8,
                );

                // Reuse pre-generated ECDSA P-256 leaf key so cold-host handshakes never stall on keygen.
                let leaf_cert =
                    params.signed_by(&self.shared_leaf_key, &self.ca_cert, &self.ca_key)?;
                let certs = vec![leaf_cert.der().clone(), self.ca_der.clone()];
                Ok(Arc::new(CertifiedKey::new(
                    certs,
                    Arc::clone(&self.shared_signing_key),
                )))
            })
            .map_err(|e| anyhow::anyhow!("leaf cert mint error for {host}: {e}"))
    }

    pub fn server_config_for_host(&self, host: &str) -> anyhow::Result<Arc<rustls::ServerConfig>> {
        let norm = normalize_cert_host(host);
        self.server_cfg_cache
            .try_get_with(norm.clone(), || -> anyhow::Result<Arc<rustls::ServerConfig>> {
                let certified = self.get_or_create_leaf(&norm)?;
                let provider = Arc::new(rustls::crypto::ring::default_provider());
                let mut cfg = rustls::ServerConfig::builder_with_provider(provider)
                    .with_safe_default_protocol_versions()?
                    .with_no_client_auth()
                    .with_cert_resolver(Arc::new(SingleCertResolver(certified)));
                cfg.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
                Ok(Arc::new(cfg))
            })
            .map_err(|e| anyhow::anyhow!("server config error for {norm}: {e}"))
    }

    pub fn cached_server_config_for_host(&self, host: &str) -> Option<Arc<rustls::ServerConfig>> {
        let norm = normalize_cert_host(host);
        self.server_cfg_cache.get(&norm)
    }
}

fn normalize_cert_host(raw: &str) -> String {
    let trimmed = raw.trim().trim_start_matches('[').trim_end_matches(']');
    trimmed.to_ascii_lowercase()
}

fn detect_ca_trusted(ca_der: &[u8]) -> bool {
    if std::env::var("EDGIER_CA_TRUSTED").ok().as_deref() == Some("1") {
        return true;
    }
    if std::env::var("EDGIER_DATA_DIR")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
    {
        return false;
    }
    #[cfg(windows)]
    {
        use std::ffi::c_void;
        use std::ptr::null;

        const X509_ASN_ENCODING: u32 = 0x0000_0001;
        const PKCS_7_ASN_ENCODING: u32 = 0x0001_0000;
        const CERT_FIND_SHA1_HASH: u32 = 0x0001_0000;

        #[repr(C)]
        struct CryptHashBlob {
            cb_data: u32,
            pb_data: *const u8,
        }

        #[link(name = "crypt32")]
        extern "system" {
            fn CertOpenSystemStoreW(hprov: usize, sz_subsystem_protocol: *const u16) -> *mut c_void;
            fn CertFindCertificateInStore(
                h_cert_store: *mut c_void,
                dw_cert_encoding_type: u32,
                dw_find_flags: u32,
                dw_find_type: u32,
                pv_find_para: *const c_void,
                p_prev_cert_context: *const c_void,
            ) -> *const c_void;
            fn CertFreeCertificateContext(p_cert_context: *const c_void) -> i32;
            fn CertCloseStore(h_cert_store: *mut c_void, dw_flags: u32) -> i32;
        }

        let digest = ring::digest::digest(&ring::digest::SHA1_FOR_LEGACY_USE_ONLY, ca_der);
        let sha1_bytes = digest.as_ref();
        let store_name: [u16; 5] = [b'R' as u16, b'O' as u16, b'O' as u16, b'T' as u16, 0];
        unsafe {
            let store = CertOpenSystemStoreW(0, store_name.as_ptr());
            if store.is_null() {
                return false;
            }
            let blob = CryptHashBlob {
                cb_data: sha1_bytes.len() as u32,
                pb_data: sha1_bytes.as_ptr(),
            };
            let ctx = CertFindCertificateInStore(
                store,
                X509_ASN_ENCODING | PKCS_7_ASN_ENCODING,
                0,
                CERT_FIND_SHA1_HASH,
                &blob as *const CryptHashBlob as *const c_void,
                null(),
            );
            let found = !ctx.is_null();
            if found {
                let _ = CertFreeCertificateContext(ctx);
            }
            let _ = CertCloseStore(store, 0);
            return found;
        }
    }
    #[cfg(not(windows))]
    {
        let _ = ca_der;
        false
    }
}

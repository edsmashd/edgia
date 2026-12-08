use bytes::Bytes;
use chrono::{Duration as ChronoDuration, Utc};
use edgier_core::api::bind_api;
use edgier_core::auth::{DecisionTokenError, DecisionTokenStore};
use edgier_core::cname::CnameResolver;
use edgier_core::filter::{BlockKind, FilterEngine, FilterVerdict, PureFilterEngine};
use edgier_core::media_accel::reorder_hls_master_for_height;
use edgier_core::paths::EdgierPaths;
use edgier_core::protocol::{BlocklistOverrides, EdgierConfig, QuarantineReason, VaultEntryInput, ZapRule, ZapRuleSource, ZapRuleType};
use edgier_core::proxy::bind_proxy;
use edgier_core::quarantine::QuarantineEngine;
use edgier_core::scrub::{decode_body, scrub_html, update_scrubbed_headers};
use edgier_core::state::AppState;
use edgier_core::vault::{VaultError, VaultManager, VAULT_MAGIC};
use flate2::write::GzEncoder;
use flate2::Compression;
use http::{HeaderMap, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Empty, Full};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rcgen::{
    BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, Ia5String, IsCa,
    KeyPair, KeyUsagePurpose, SanType, PKCS_ECDSA_P256_SHA256,
};
use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer, ServerName};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio_rustls::{TlsAcceptor, TlsConnector};

// Serialize env-var-sensitive integration tests so parallel test threads do not clobber EDGIER_TEST_* vars.
static ENV_TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn vault_argon2id_aes_gcm_tamper_wrong_password_and_origin_isolation() {
    let dir = tempfile::tempdir().unwrap();
    let vault_path = dir.path().join("vault.enc");
    let vm = VaultManager::new(vault_path.clone(), 900);

    vm.init("correct-horse-battery-staple").unwrap();
    let raw = fs::read(&vault_path).unwrap();
    assert_eq!(&raw[0..8], VAULT_MAGIC);
    let m_kib = u32::from_le_bytes(raw[36..40].try_into().unwrap());
    let t_cost = u32::from_le_bytes(raw[40..44].try_into().unwrap());
    let p_cost = u32::from_le_bytes(raw[44..48].try_into().unwrap());
    assert_eq!((m_kib, t_cost, p_cost), (19456, 2, 1));

    vm.upsert(VaultEntryInput {
        id: None,
        origin: "https://login.example.com:443/signin".to_string(),
        username: "alice@example.com".to_string(),
        password: "S3cr3t!Password".to_string(),
        totp_secret: Some("JBSWY3DPEHPK3PXP".to_string()),
        notes: Some("primary".to_string()),
    })
    .unwrap();

    // Exact origin match without include_secret omits password.
    let q_no_secret = vm.query("https://login.example.com", false).unwrap();
    assert_eq!(q_no_secret.exact_matches.len(), 1);
    assert!(!q_no_secret.has_subdomain_warning);
    assert_eq!(q_no_secret.exact_matches[0].password, None);

    // Exact origin match with include_secret returns password.
    let q_secret = vm.query("https://login.example.com:443", true).unwrap();
    assert_eq!(q_secret.exact_matches.len(), 1);
    assert_eq!(
        q_secret.exact_matches[0].password.as_deref(),
        Some("S3cr3t!Password")
    );

    // Subdomain phishing mismatch returns 0 entries + warning flag.
    let q_sub = vm.query("https://evil.login.example.com", true).unwrap();
    assert!(q_sub.exact_matches.is_empty());
    assert!(q_sub.has_subdomain_warning);

    // Lookalike / parent domain mismatch returns 0 entries + warning flag.
    let q_parent = vm.query("https://example.com", true).unwrap();
    assert!(q_parent.exact_matches.is_empty());
    assert!(q_parent.has_subdomain_warning);

    // Export CSV and JSON before locking.
    let csv_out = vm.export_data("csv").unwrap();
    assert!(csv_out.contains("login_uri,login_username,login_password"));
    assert!(csv_out.contains("https://login.example.com"));
    let json_out = vm.export_data("json").unwrap();
    assert!(json_out.contains("alice@example.com"));

    // Lock & verify locked error.
    vm.lock();
    assert!(matches!(
        vm.query("https://login.example.com", false),
        Err(VaultError::Locked)
    ));

    // Wrong password fails.
    assert!(matches!(
        vm.unlock("wrong-password"),
        Err(VaultError::InvalidPasswordOrCorrupt)
    ));

    // Correct password succeeds and imports Bitwarden CSV cleanly.
    let count = vm.unlock("correct-horse-battery-staple").unwrap();
    assert_eq!(count, 1);

    let bw_csv = "folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n\
                  ,,login,Portal,work,,0,https://portal.corp.test/login,bob,BobPass99,\n";
    let imported = vm.import_data("csv", bw_csv).unwrap();
    assert_eq!(imported, 1);
    let q_bob = vm.query("https://portal.corp.test", true).unwrap();
    assert_eq!(q_bob.exact_matches.len(), 1);
    assert_eq!(q_bob.exact_matches[0].password.as_deref(), Some("BobPass99"));

    // Tamper ciphertext byte -> must reject on unlock.
    vm.lock();
    let mut tampered = fs::read(&vault_path).unwrap();
    let last = tampered.len() - 1;
    tampered[last] ^= 0xFF;
    fs::write(&vault_path, tampered).unwrap();
    assert!(matches!(
        vm.unlock("correct-horse-battery-staple"),
        Err(VaultError::InvalidPasswordOrCorrupt)
    ));
}

#[test]
fn filter_tracker_param_stripping_preserves_other_params_and_hash() {
    let filter = PureFilterEngine::from_bundled();

    let (cleaned, count) = filter
        .strip_tracking_params(
            "https://news.example.com/article?id=42&utm_source=newsletter&fbclid=abc123&page=2#comments",
        )
        .unwrap();
    assert_eq!(count, 2);
    assert_eq!(
        cleaned,
        "https://news.example.com/article?id=42&page=2#comments"
    );

    let (cleaned2, count2) = filter
        .strip_tracking_params("https://news.example.com/article?gclid=xyz#section")
        .unwrap();
    assert_eq!(count2, 1);
    assert_eq!(cleaned2, "https://news.example.com/article#section");

    assert!(filter
        .strip_tracking_params("https://news.example.com/article?id=42#top")
        .is_none());
}

#[test]
fn scrub_lol_html_shadow_scripts_pixels_and_gzip_csp() {
    let filter = PureFilterEngine::from_bundled();
    let zap_rules = vec![ZapRule {
        id: "z1".to_string(),
        domain: "site.test.local".to_string(),
        selector: Some("custom_zap_beacon".to_string()),
        url_pattern: None,
        rule_type: ZapRuleType::ScriptSig,
        source: ZapRuleSource::Heuristic,
        enabled: true,
        created_at: "2026-01-01T00:00:00Z".to_string(),
    }];
    let overrides = BlocklistOverrides::default();

    let raw_html = r#"<!doctype html><html><head>
<script src="https://ads.test.local/banner.js"></script>
<script data-edgier-ad="1">console.log("shadow");</script>
<script>window.adsbygoogle = window.adsbygoogle || [];</script>
<script>custom_zap_beacon.send();</script>
<script>window.appReady = true;</script>
</head><body>
<h1>Hello Edgier</h1>
<img src="https://pixel.test.local/p.gif" />
<img src="/beacon.png" width="1" height="1" />
<img src="/logo.png" width="120" height="40" />
</body></html>"#;

    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(raw_html.as_bytes()).unwrap();
    let gzipped = encoder.finish().unwrap();

    let decoded = decode_body(&gzipped, Some("gzip")).unwrap();
    assert_eq!(decoded, raw_html.as_bytes());

    let (scrubbed, stats) = scrub_html(
        &decoded,
        "https://site.test.local/home",
        "site.test.local",
        &filter,
        &zap_rules,
        &overrides,
    );
    let out_str = String::from_utf8(scrubbed.clone()).unwrap();

    assert!(!out_str.contains("ads.test.local"));
    assert!(!out_str.contains("data-edgier-ad"));
    assert!(!out_str.contains("adsbygoogle"));
    assert!(!out_str.contains("custom_zap_beacon"));
    assert!(!out_str.contains("pixel.test.local"));
    assert!(!out_str.contains("/beacon.png"));
    assert!(out_str.contains("window.appReady = true;"));
    assert!(out_str.contains("/logo.png"));
    assert!(stats.shadow_scripts_stripped >= 4);
    assert!(stats.trackers_blocked >= 2);
    assert!(stats.bytes_saved > 0);
    assert!(stats.inline_scrubbed);

    let mut headers = HeaderMap::new();
    headers.insert("content-encoding", HeaderValue::from_static("gzip"));
    headers.insert(
        "content-security-policy",
        HeaderValue::from_static("script-src 'sha256-abc'"),
    );
    update_scrubbed_headers(&mut headers, scrubbed.len(), stats.inline_scrubbed);
    assert!(!headers.contains_key("content-encoding"));
    assert!(!headers.contains_key("content-security-policy"));
    assert_eq!(
        headers.get("content-length").unwrap().to_str().unwrap(),
        scrubbed.len().to_string()
    );
}

#[tokio::test]
async fn cname_uncloaking_deterministic_map_and_filter_hit() {
    let mut map = HashMap::new();
    map.insert("metrics.site.test.local".to_string(), "hop.edge.local".to_string());
    map.insert("hop.edge.local".to_string(), "tracker.evil.local".to_string());

    let resolver = CnameResolver::with_override_map(map).unwrap();
    let canonical = resolver.resolve_canonical("metrics.site.test.local").await;
    assert_eq!(canonical.as_deref(), Some("tracker.evil.local"));

    let filter = PureFilterEngine::from_bundled();
    let verdict = filter.check_url(
        "https://tracker.evil.local/collect.js",
        canonical.as_deref().unwrap(),
        &[],
        &BlocklistOverrides::default(),
    );
    assert!(matches!(
        verdict,
        FilterVerdict::Block {
            kind: BlockKind::Tracker,
            ..
        }
    ));
}

#[tokio::test]
async fn quarantine_nrd_rdap_mock_and_hmac_single_use() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();

    // Start local mock RDAP server.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let rdap_addr = listener.local_addr().unwrap();
    let recent_date = (Utc::now() - ChronoDuration::days(2)).to_rfc3339();
    let old_date = (Utc::now() - ChronoDuration::days(400)).to_rfc3339();

    let rdap_handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let recent = recent_date.clone();
            let old = old_date.clone();
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let recent = recent.clone();
                    let old = old.clone();
                    async move {
                        let path = req.uri().path();
                        let date = if path.contains("fresh-nrd.test.local") {
                            recent
                        } else {
                            old
                        };
                        let body = serde_json::json!({
                            "events": [
                                { "eventAction": "registration", "eventDate": date }
                            ]
                        })
                        .to_string();
                        Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "application/rdap+json")
                                .body(Full::new(Bytes::from(body)))
                                .unwrap(),
                        )
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    std::env::set_var(
        "EDGIER_RDAP_BASE_URL",
        format!("http://{rdap_addr}/rdap/domain/"),
    );

    let qe = QuarantineEngine::load(&dir.path().join("rdap-cache.json"));
    let filter = PureFilterEngine::from_bundled();
    let cfg = EdgierConfig::default();
    let overrides = BlocklistOverrides::default();

    let hit = qe
        .check_host("fresh-nrd.test.local", None, &cfg, &overrides, &filter, true)
        .await
        .expect("fresh NRD must be quarantined");
    assert_eq!(hit.reason, QuarantineReason::Nrd);
    assert!(hit.domain_age_days.unwrap() < cfg.nrd_threshold_days);

    let miss = qe
        .check_host("old-site.test.local", None, &cfg, &overrides, &filter, true)
        .await;
    assert!(miss.is_none());

    std::env::remove_var("EDGIER_RDAP_BASE_URL");
    rdap_handle.abort();

    // Test DecisionTokenStore single-use + host verification.
    let store = DecisionTokenStore::new().unwrap();
    let token = store
        .issue(
            "fresh-nrd.test.local",
            None,
            QuarantineReason::Nrd,
            "https://fresh-nrd.test.local/",
            Duration::from_secs(60),
        )
        .unwrap();

    assert!(matches!(
        store.verify_and_consume(&token, "other.host"),
        Err(DecisionTokenError::HostMismatch)
    ));
    let rec = store
        .verify_and_consume(&token, "fresh-nrd.test.local")
        .unwrap();
    assert_eq!(rec.target_url, "https://fresh-nrd.test.local/");
    assert!(matches!(
        store.verify_and_consume(&token, "fresh-nrd.test.local"),
        Err(DecisionTokenError::InvalidOrUsed)
    ));
}

#[tokio::test]
async fn live_http_and_https_mitm_proxy_and_control_api_round_trip() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    paths.ensure_dirs().unwrap();

    // Build an upstream test CA + leaf cert covering *.test.local.
    let upstream_ca_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut ca_params = CertificateParams::new(Vec::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "Fixture Upstream CA");
    let upstream_ca_cert = ca_params.self_signed(&upstream_ca_key).unwrap();
    let upstream_ca_path = dir.path().join("upstream-ca.pem");
    fs::write(&upstream_ca_path, upstream_ca_cert.pem()).unwrap();

    let leaf_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut leaf_params = CertificateParams::new(Vec::new()).unwrap();
    leaf_params.is_ca = IsCa::NoCa;
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    for host in ["site.test.local", "fresh-nrd.test.local"] {
        leaf_params
            .subject_alt_names
            .push(SanType::DnsName(Ia5String::try_from(host).unwrap()));
    }
    let leaf_cert = leaf_params
        .signed_by(&leaf_key, &upstream_ca_cert, &upstream_ca_key)
        .unwrap();

    let server_tls_cfg = Arc::new(
        rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf_cert.der().clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
        )
        .unwrap(),
    );

    // Start local HTTP + HTTPS upstream fixture servers.
    let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_upstream_addr = http_listener.local_addr().unwrap();
    let http_upstream_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = http_listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let svc = service_fn(|req: Request<Incoming>| async move {
                    let uri = req.uri().to_string();
                    let body = format!(
                        "<html><body><p>HTTP OK {uri}</p><script data-edgier-ad=\"1\">ad()</script><img src=\"/p\" width=\"1\" height=\"1\" /></body></html>"
                    );
                    Ok::<_, hyper::Error>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", "text/html; charset=utf-8")
                            .body(Full::new(Bytes::from(body)))
                            .unwrap(),
                    )
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    let https_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let https_upstream_addr = https_listener.local_addr().unwrap();
    let tls_acceptor = TlsAcceptor::from(server_tls_cfg);
    let https_upstream_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = https_listener.accept().await else {
                break;
            };
            let acceptor = tls_acceptor.clone();
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(stream).await else {
                    return;
                };
                let svc = service_fn(|req: Request<Incoming>| async move {
                    let uri = req.uri().to_string();
                    let body = format!(
                        "<html><body><p>HTTPS OK {uri}</p><script src=\"https://ads.test.local/bad.js\"></script><script>window.clean=1;</script></body></html>"
                    );
                    Ok::<_, hyper::Error>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", "text/html; charset=utf-8")
                            .body(Full::new(Bytes::from(body)))
                            .unwrap(),
                    )
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(tls), svc)
                    .await;
            });
        }
    });

    std::env::set_var("EDGIER_TEST_UPSTREAM_CA", &upstream_ca_path);
    std::env::set_var(
        "EDGIER_TEST_HOST_MAP",
        serde_json::json!({
            "site.test.local": https_upstream_addr.to_string(),
            "fresh-nrd.test.local": https_upstream_addr.to_string(),
            "http-site.test.local": http_upstream_addr.to_string()
        })
        .to_string(),
    );
    std::env::set_var(
        "EDGIER_TEST_CNAME_MAP",
        r#"{"cloaked.test.local":"tracker.evil.local"}"#,
    );
    std::env::set_var("EDGIER_TEST_NRD_HOSTS", "fresh-nrd.test.local");

    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (proxy_addr, proxy_fut) = bind_proxy(
        Arc::clone(&state),
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
    )
    .await
    .unwrap();
    let (api_addr, api_fut) = bind_api(
        Arc::clone(&state),
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
    )
    .await
    .unwrap();

    // Update api_port on a wrapper? Actually AppState.api_port is set at bootstrap; let's verify /health and API directly on api_addr!
    let proxy_handle = tokio::spawn(proxy_fut);
    let api_handle = tokio::spawn(api_fut);

    // 1. Check /health (unauthenticated) and /v1/stats (requires Bearer).
    let (st, health_body) = send_api(api_addr, Method::GET, "/health", None, None).await;
    assert_eq!(st, StatusCode::OK);
    let health_json: serde_json::Value = serde_json::from_slice(&health_body).unwrap();
    assert_eq!(health_json["ok"], true);

    let (st_unauth, _) = send_api(api_addr, Method::GET, "/v1/stats", None, None).await;
    assert_eq!(st_unauth, StatusCode::UNAUTHORIZED);

    // 2. Plain HTTP proxy: top-level navigate with tracker query params -> 307 redirect.
    let tcp_http = TcpStream::connect(proxy_addr).await.unwrap();
    let (mut http_sender, http_conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(tcp_http))
            .await
            .unwrap();
    tokio::spawn(async move {
        let _ = http_conn.await;
    });

    let nav_req = Request::builder()
        .method(Method::GET)
        .uri("http://http-site.test.local/news?id=7&utm_source=x&fbclid=99")
        .header("Host", "http-site.test.local")
        .header("Accept", "text/html")
        .body(Empty::<Bytes>::new())
        .unwrap();
    let nav_resp = http_sender.send_request(nav_req).await.unwrap();
    assert_eq!(nav_resp.status(), StatusCode::TEMPORARY_REDIRECT);
    assert_eq!(
        nav_resp.headers().get("location").unwrap().to_str().unwrap(),
        "http://http-site.test.local/news?id=7"
    );

    // Plain HTTP proxy: clean fetch -> HTML scrubbed!
    let clean_req = Request::builder()
        .method(Method::GET)
        .uri("http://http-site.test.local/news?id=7")
        .header("Host", "http-site.test.local")
        .body(Empty::<Bytes>::new())
        .unwrap();
    let clean_resp = http_sender.send_request(clean_req).await.unwrap();
    assert_eq!(clean_resp.status(), StatusCode::OK);
    let clean_body = String::from_utf8(
        clean_resp
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .to_vec(),
    )
    .unwrap();
    assert!(clean_body.contains("HTTP OK /news?id=7"));
    assert!(!clean_body.contains("data-edgier-ad"));
    assert!(!clean_body.contains("width=\"1\""));

    // 3. Build TLS client trusting Edgier Root CA for HTTPS MITM tests.
    let mut edgier_roots = rustls::RootCertStore::empty();
    let mut ca_reader = std::io::Cursor::new(state.tls_ca.ca_pem_bytes().into_bytes());
    for cert in rustls_pemfile::certs(&mut ca_reader) {
        edgier_roots.add(cert.unwrap()).unwrap();
    }
    let client_tls_cfg = Arc::new(
        rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(edgier_roots)
        .with_no_client_auth(),
    );

    // 3a. HTTPS MITM on site.test.local -> 200 OK, ad script stripped, benign script intact.
    let (status_site, body_site) = https_via_proxy(
        proxy_addr,
        Arc::clone(&client_tls_cfg),
        "site.test.local",
        https_upstream_addr.port(),
        "/app",
    )
    .await;
    assert_eq!(status_site, StatusCode::OK);
    let site_html = String::from_utf8(body_site).unwrap();
    assert!(site_html.contains("HTTPS OK /app"));
    assert!(!site_html.contains("ads.test.local"));
    assert!(site_html.contains("window.clean=1;"));

    // 3b. HTTPS MITM on ads.test.local -> 403 Forbidden.
    let (status_ad, _) = https_via_proxy(
        proxy_addr,
        Arc::clone(&client_tls_cfg),
        "ads.test.local",
        443,
        "/banner.js",
    )
    .await;
    assert_eq!(status_ad, StatusCode::FORBIDDEN);

    // 3c. HTTPS MITM on cloaked.test.local (CNAME -> tracker.evil.local) -> 403 Forbidden.
    let (status_cname, _) = https_via_proxy(
        proxy_addr,
        Arc::clone(&client_tls_cfg),
        "cloaked.test.local",
        443,
        "/metrics.js",
    )
    .await;
    assert_eq!(status_cname, StatusCode::FORBIDDEN);

    // 3d. HTTPS MITM on fresh-nrd.test.local -> 200 OK Quarantine Interstitial HTML.
    let (status_nrd, body_nrd) = https_via_proxy(
        proxy_addr,
        Arc::clone(&client_tls_cfg),
        "fresh-nrd.test.local",
        https_upstream_addr.port(),
        "/",
    )
    .await;
    assert_eq!(status_nrd, StatusCode::OK);
    let nrd_html = String::from_utf8(body_nrd).unwrap();
    assert!(nrd_html.contains("data-edgier-quarantine=\"true\""));

    // Extract decision token from Quarantine HTML and test /v1/quarantine/decide single-use.
    let marker = "name=\"token\" value=\"";
    let start = nrd_html.find(marker).unwrap() + marker.len();
    let end = nrd_html[start..].find('"').unwrap() + start;
    let token = &nrd_html[start..end];

    let decide_payload = serde_json::json!({
        "token": token,
        "host": "fresh-nrd.test.local",
        "reason": "nrd",
        "action": "proceed_once"
    })
    .to_string();
    let (dec_st, dec_body) = send_api(
        api_addr,
        Method::POST,
        "/v1/quarantine/decide",
        None,
        Some(decide_payload.clone()),
    )
    .await;
    assert_eq!(dec_st, StatusCode::OK);
    let dec_json: serde_json::Value = serde_json::from_slice(&dec_body).unwrap();
    assert_eq!(dec_json["ok"], true);
    assert_eq!(dec_json["action"], "proceed_once");

    // Replay of same decision token must fail!
    let (dec_replay_st, _) = send_api(
        api_addr,
        Method::POST,
        "/v1/quarantine/decide",
        None,
        Some(decide_payload),
    )
    .await;
    assert_eq!(dec_replay_st, StatusCode::FORBIDDEN);

    // Subsequent visit to fresh-nrd.test.local now succeeds through MITM!
    let (status_nrd_after, body_nrd_after) = https_via_proxy(
        proxy_addr,
        Arc::clone(&client_tls_cfg),
        "fresh-nrd.test.local",
        https_upstream_addr.port(),
        "/",
    )
    .await;
    assert_eq!(status_nrd_after, StatusCode::OK);
    assert!(String::from_utf8(body_nrd_after)
        .unwrap()
        .contains("HTTPS OK /"));

    // 4. Verify /v1/stats counters & PIN API.
    let (st_stats, stats_body) = send_api(
        api_addr,
        Method::GET,
        "/v1/stats",
        Some(&state.auth_token),
        None,
    )
    .await;
    assert_eq!(st_stats, StatusCode::OK);
    let stats_json: serde_json::Value = serde_json::from_slice(&stats_body).unwrap();
    assert!(stats_json["cnames_uncloaked"].as_u64().unwrap() >= 1);
    assert!(stats_json["params_stripped"].as_u64().unwrap() >= 2);
    assert!(stats_json["shadow_scripts_stripped"].as_u64().unwrap() >= 2);
    assert!(stats_json["quarantined_total"].as_u64().unwrap() >= 1);

    let (pin_st0, pin_body0) = send_api(
        api_addr,
        Method::GET,
        "/v1/pin/status",
        Some(&state.auth_token),
        None,
    )
    .await;
    assert_eq!(pin_st0, StatusCode::OK);
    let pin_json0: serde_json::Value = serde_json::from_slice(&pin_body0).unwrap();
    assert_eq!(pin_json0["enabled"], false);
    assert_eq!(pin_json0["configured"], false);

    let (pin_set_st, _) = send_api(
        api_addr,
        Method::POST,
        "/v1/pin/set",
        Some(&state.auth_token),
        Some(r#"{"pin":"2468"}"#.to_string()),
    )
    .await;
    assert_eq!(pin_set_st, StatusCode::OK);

    // Changing an active PIN without current_pin must be rejected (403)
    let (pin_change_denied, _) = send_api(
        api_addr,
        Method::POST,
        "/v1/pin/set",
        Some(&state.auth_token),
        Some(r#"{"pin":"9999"}"#.to_string()),
    )
    .await;
    assert_eq!(pin_change_denied, StatusCode::FORBIDDEN);

    let (pin_ok_st, pin_ok_body) = send_api(
        api_addr,
        Method::POST,
        "/v1/pin/verify",
        Some(&state.auth_token),
        Some(r#"{"pin":"2468"}"#.to_string()),
    )
    .await;
    assert_eq!(pin_ok_st, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&pin_ok_body).unwrap()["valid"],
        true
    );

    let (pin_bad_st, pin_bad_body) = send_api(
        api_addr,
        Method::POST,
        "/v1/pin/verify",
        Some(&state.auth_token),
        Some(r#"{"pin":"0000"}"#.to_string()),
    )
    .await;
    assert_eq!(pin_bad_st, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&pin_bad_body).unwrap()["valid"],
        false
    );

    // Disabling with wrong PIN must fail (403); right PIN disables and clears PIN cleanly (200)
    let (pin_dis_bad, _) = send_api(
        api_addr,
        Method::POST,
        "/v1/pin/disable",
        Some(&state.auth_token),
        Some(r#"{"pin":"0000"}"#.to_string()),
    )
    .await;
    assert_eq!(pin_dis_bad, StatusCode::FORBIDDEN);

    let (pin_dis_ok, pin_dis_body) = send_api(
        api_addr,
        Method::POST,
        "/v1/pin/disable",
        Some(&state.auth_token),
        Some(r#"{"pin":"2468"}"#.to_string()),
    )
    .await;
    assert_eq!(pin_dis_ok, StatusCode::OK);
    let pin_dis_json: serde_json::Value = serde_json::from_slice(&pin_dis_body).unwrap();
    assert_eq!(pin_dis_json["enabled"], false);
    assert_eq!(pin_dis_json["configured"], false);

    // Verify /v1/qos/video endpoint transitions cleanly
    let (vid_qos_st, vid_qos_body) = send_api(
        api_addr,
        Method::POST,
        "/v1/qos/video",
        Some(&state.auth_token),
        Some(r#"{"state":"fullscreen"}"#.to_string()),
    )
    .await;
    assert_eq!(vid_qos_st, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&vid_qos_body).unwrap()["video_qos_state"],
        "fullscreen"
    );

    // Cleanup env & background tasks.
    std::env::remove_var("EDGIER_TEST_UPSTREAM_CA");
    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    std::env::remove_var("EDGIER_TEST_CNAME_MAP");
    std::env::remove_var("EDGIER_TEST_NRD_HOSTS");
    proxy_handle.abort();
    api_handle.abort();
    http_upstream_task.abort();
    https_upstream_task.abort();
}

async fn send_api(
    addr: SocketAddr,
    method: Method,
    path: &str,
    bearer: Option<&str>,
    json_body: Option<String>,
) -> (StatusCode, Vec<u8>) {
    let stream = TcpStream::connect(addr).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("Host", addr.to_string());
    if let Some(tok) = bearer {
        builder = builder.header("Authorization", format!("Bearer {tok}"));
    }
    let body_bytes = match json_body {
        Some(s) => {
            builder = builder.header("Content-Type", "application/json");
            Bytes::from(s)
        }
        None => Bytes::new(),
    };
    let req = builder.body(Full::new(body_bytes)).unwrap();
    let resp = sender.send_request(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, bytes)
}

async fn https_via_proxy(
    proxy_addr: SocketAddr,
    client_tls_cfg: Arc<rustls::ClientConfig>,
    host: &str,
    port: u16,
    path: &str,
) -> (StatusCode, Vec<u8>) {
    let stream = TcpStream::connect(proxy_addr).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    let conn_handle = tokio::spawn(async move { conn.with_upgrades().await });

    let authority = format!("{host}:{port}");
    let connect_req = Request::builder()
        .method(Method::CONNECT)
        .uri(&authority)
        .header("Host", &authority)
        .body(Empty::<Bytes>::new())
        .unwrap();
    let connect_resp = sender.send_request(connect_req).await.unwrap();
    assert_eq!(connect_resp.status(), StatusCode::OK);

    let upgraded = hyper::upgrade::on(connect_resp).await.unwrap();
    drop(sender);
    let connector = TlsConnector::from(client_tls_cfg);
    let server_name = ServerName::try_from(host.to_string()).unwrap();
    let tls_stream = connector
        .connect(server_name, TokioIo::new(upgraded))
        .await
        .unwrap();

    let (mut inner_sender, inner_conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(tls_stream))
            .await
            .unwrap();
    tokio::spawn(async move {
        let _ = inner_conn.await;
    });

    let req = Request::builder()
        .method(Method::GET)
        .uri(path)
        .header("Host", &authority)
        .body(Empty::<Bytes>::new())
        .unwrap();
    let resp = inner_sender.send_request(req).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes().to_vec();
    conn_handle.abort();
    (status, bytes)
}

#[test]
fn filter_loads_community_lists_hosts_adblock_and_plain_domains() {
    let dir = tempfile::tempdir().unwrap();
    let lists_dir = dir.path().join("lists");
    fs::create_dir_all(&lists_dir).unwrap();
    fs::write(
        lists_dir.join("community.txt"),
        r#"
# Comment line
! Adblock comment
0.0.0.0 localhost
0.0.0.0 ad.example.org # inline comment
127.0.0.1 track.example.net
||promo.example.com^
||ads.example.io/banner.js
plain-ad.example.biz
@@||allow.example.com^
||scoped.example.com^$third-party
"#,
    )
    .unwrap();

    let engine = PureFilterEngine::from_bundled_and_dir(&lists_dir);
    let overrides = BlocklistOverrides::default();

    assert!(matches!(
        engine.check_url("https://ad.example.org/js", "ad.example.org", &[], &overrides),
        FilterVerdict::Block { .. }
    ));
    assert!(matches!(
        engine.check_url("https://sub.track.example.net/p", "sub.track.example.net", &[], &overrides),
        FilterVerdict::Block { .. }
    ));
    assert!(matches!(
        engine.check_url("https://promo.example.com/", "promo.example.com", &[], &overrides),
        FilterVerdict::Block { .. }
    ));
    assert!(matches!(
        engine.check_url("https://ads.example.io/banner.js", "ads.example.io", &[], &overrides),
        FilterVerdict::Block { .. }
    ));
    assert!(matches!(
        engine.check_url("https://plain-ad.example.biz/", "plain-ad.example.biz", &[], &overrides),
        FilterVerdict::Block { .. }
    ));
    assert!(matches!(
        engine.check_url("https://localhost/", "localhost", &[], &overrides),
        FilterVerdict::Allow
    ));
    assert!(matches!(
        engine.check_url("https://scoped.example.com/", "scoped.example.com", &[], &overrides),
        FilterVerdict::Allow
    ));
}

#[tokio::test]
async fn media_streaming_range_prefetch_parallel_download_and_drm_rejection() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let dl_dir = tempfile::tempdir().unwrap();
    std::env::set_var("EDGIER_DOWNLOADS_DIR", dl_dir.path());

    // Build deterministic 8 MiB synthetic MP4 payload
    let total_size: usize = 8 * 1024 * 1024;
    let payload: Vec<u8> = (0..total_size)
        .map(|i| ((i.wrapping_mul(31) ^ (i >> 8)) & 0xff) as u8)
        .collect();
    let expected_sha = hex::encode(Sha256::digest(&payload));
    let payload = Arc::new(payload);
    let range_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let media_addr = listener.local_addr().unwrap();
    let payload_srv = Arc::clone(&payload);
    let hits_srv = Arc::clone(&range_hits);

    let srv_handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let p_c = Arc::clone(&payload_srv);
            let h_c = Arc::clone(&hits_srv);
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let p_inner = Arc::clone(&p_c);
                    let h_inner = Arc::clone(&h_c);
                    async move {
                        let path = req.uri().path().to_string();
                        if path == "/drm.m3u8" {
                            let m3u8 = "#EXTM3U\n#EXT-X-VERSION:4\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"https://license.test/key\"\n#EXTINF:6.0,\nseg0.ts\n#EXT-X-ENDLIST\n";
                            return Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header("Content-Type", "application/vnd.apple.mpegurl")
                                    .body(Full::new(Bytes::from(m3u8)))
                                    .unwrap(),
                            );
                        }
                        if path == "/sample-4k.mp4" {
                            h_inner.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            if let Some(raw_r) = req.headers().get(http::header::RANGE).and_then(|v| v.to_str().ok()) {
                                if let Some(rest) = raw_r.strip_prefix("bytes=") {
                                    if let Some((s, e)) = rest.split_once('-') {
                                        let start: usize = s.parse().unwrap_or(0);
                                        let end: usize = if e.is_empty() {
                                            p_inner.len() - 1
                                        } else {
                                            e.parse::<usize>().unwrap_or(p_inner.len() - 1).min(p_inner.len() - 1)
                                        };
                                        let slice = Bytes::copy_from_slice(&p_inner[start..=end]);
                                        return Ok(Response::builder()
                                            .status(StatusCode::PARTIAL_CONTENT)
                                            .header("Content-Type", "video/mp4")
                                            .header("Accept-Ranges", "bytes")
                                            .header("Content-Range", format!("bytes {start}-{end}/{}", p_inner.len()))
                                            .header("Content-Length", slice.len().to_string())
                                            .body(Full::new(slice))
                                            .unwrap());
                                    }
                                }
                            }
                            return Ok(Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "video/mp4")
                                .header("Accept-Ranges", "bytes")
                                .header("Content-Length", p_inner.len().to_string())
                                .body(Full::new(Bytes::copy_from_slice(&p_inner)))
                                .unwrap());
                        }
                        Ok(Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Full::new(Bytes::from_static(b"not found")))
                            .unwrap())
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (proxy_addr, proxy_fut) = bind_proxy(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let (api_addr, api_fut) = bind_api(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let proxy_task = tokio::spawn(proxy_fut);
    let api_task = tokio::spawn(api_fut);

    let host_map = serde_json::json!({ "cdn-eu.test.local": media_addr.to_string() }).to_string();
    std::env::set_var("EDGIER_TEST_HOST_MAP", host_map);

    let mp4_url = format!("http://cdn-eu.test.local:{}/sample-4k.mp4", media_addr.port());
    let drm_url = format!("http://cdn-eu.test.local:{}/drm.m3u8", media_addr.port());

    // 1. Request first 4 MiB chunk through proxy -> triggers background prefetch of chunk 1 (4..8 MiB)
    let (st0, hdr0, body0) = proxy_http_get_with_range(proxy_addr, &mp4_url, Some("bytes=0-4194303")).await;
    assert_eq!(st0, StatusCode::PARTIAL_CONTENT);
    assert_eq!(body0.len(), 4 * 1024 * 1024);
    assert!(hdr0.get("content-range").is_some());

    // Wait for background prefetch of chunk 1 to settle
    let mut chunk1_warm = false;
    for _ in 0..30 {
        if state
            .media_accel
            .try_serve_cached_range(&mp4_url, 4 * 1024 * 1024, Some(8 * 1024 * 1024 - 1))
            .is_some()
        {
            chunk1_warm = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(chunk1_warm, "Expected chunk 1 to be prefetched in background");

    let hits_before_chunk1 = range_hits.load(std::sync::atomic::Ordering::SeqCst);
    let (st1, hdr1, body1) =
        proxy_http_get_with_range(proxy_addr, &mp4_url, Some("bytes=4194304-8388607")).await;
    assert_eq!(st1, StatusCode::PARTIAL_CONTENT);
    assert_eq!(body1.len(), 4 * 1024 * 1024);
    assert_eq!(
        hdr1.get("x-edgier-cache").and_then(|v| v.to_str().ok()),
        Some("HIT")
    );
    assert_eq!(
        range_hits.load(std::sync::atomic::Ordering::SeqCst),
        hits_before_chunk1,
        "Warm chunk 1 must be served from localhost RAM with 0 upstream hits"
    );

    // 2. Verify /v1/media/detected lists the MP4
    let (det_st, det_bytes) = send_api(api_addr, Method::GET, "/v1/media/detected", Some(&state.auth_token), None).await;
    assert_eq!(det_st, StatusCode::OK);
    let det_json: serde_json::Value = serde_json::from_slice(&det_bytes).unwrap();
    let items = det_json["items"].as_array().unwrap();
    let mp4_item = items.iter().find(|i| i["url"].as_str() == Some(&mp4_url)).unwrap();
    let media_id = mp4_item["id"].as_str().unwrap().to_string();

    // 3. Trigger 6-connection parallel download via POST /v1/media/download and verify SHA-256 + Scarlet sidecar
    let (dl_st, dl_bytes) = send_api(
        api_addr,
        Method::POST,
        "/v1/media/download",
        Some(&state.auth_token),
        Some(serde_json::json!({ "media_id": media_id }).to_string()),
    )
    .await;
    assert_eq!(dl_st, StatusCode::OK);
    let dl_json: serde_json::Value = serde_json::from_slice(&dl_bytes).unwrap();
    let job_id = dl_json["job"]["id"].as_str().unwrap().to_string();

    let mut finished_job = None;
    for _ in 0..80 {
        let (_, jobs_bytes) = send_api(api_addr, Method::GET, "/v1/media/downloads", Some(&state.auth_token), None).await;
        let jobs_json: serde_json::Value = serde_json::from_slice(&jobs_bytes).unwrap();
        if let Some(j) = jobs_json["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|j| j["id"].as_str() == Some(&job_id))
        {
            let status = j["status"].as_str().unwrap_or("");
            if status == "completed" {
                finished_job = Some(j.clone());
                break;
            }
            if status == "failed" {
                panic!("Download job failed: {j}");
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let finished_job = finished_job.expect("Parallel download job did not complete in time");
    let saved_path = finished_job["saved_path"].as_str().unwrap();
    let sidecar_path = finished_job["sidecar_path"].as_str().unwrap();
    let disk_bytes = fs::read(saved_path).unwrap();
    assert_eq!(hex::encode(Sha256::digest(&disk_bytes)), expected_sha);
    let sidecar: serde_json::Value = serde_json::from_slice(&fs::read(sidecar_path).unwrap()).unwrap();
    assert_eq!(sidecar["ready_for_scarlet"], true);
    assert_eq!(sidecar["bytes"], total_size as u64);

    // 4. Verify DRM playlist is flagged drm=true and rejected from download
    let (drm_st, _, _) = proxy_http_get_with_range(proxy_addr, &drm_url, None).await;
    assert_eq!(drm_st, StatusCode::OK);
    let (_, det2_bytes) = send_api(api_addr, Method::GET, "/v1/media/detected", Some(&state.auth_token), None).await;
    let det2_json: serde_json::Value = serde_json::from_slice(&det2_bytes).unwrap();
    let drm_item = det2_json["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["url"].as_str() == Some(&drm_url))
        .unwrap();
    assert_eq!(drm_item["drm"], true);

    let (rej_st, _) = send_api(
        api_addr,
        Method::POST,
        "/v1/media/download",
        Some(&state.auth_token),
        Some(serde_json::json!({ "media_id": drm_item["id"].as_str().unwrap() }).to_string()),
    )
    .await;
    assert_eq!(rej_st, StatusCode::BAD_REQUEST);

    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    std::env::remove_var("EDGIER_DOWNLOADS_DIR");
    proxy_task.abort();
    api_task.abort();
    srv_handle.abort();
}

async fn proxy_http_get_with_range(
    proxy_addr: SocketAddr,
    url: &str,
    range_hdr: Option<&str>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let stream = TcpStream::connect(proxy_addr).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let parsed = url::Url::parse(url).unwrap();
    let mut b = Request::builder()
        .method(Method::GET)
        .uri(url)
        .header("Host", parsed.host_str().unwrap());
    if let Some(r) = range_hdr {
        b = b.header("Range", r);
    }
    let resp = sender.send_request(b.body(Empty::<Bytes>::new()).unwrap()).await.unwrap();
    let status = resp.status();
    let hdrs = resp.headers().clone();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes().to_vec();
    (status, hdrs, bytes)
}

#[test]
fn hls_master_reorders_to_preferred_1080p_and_preserves_variants() {
    let master = "\
#EXTM3U
#EXT-X-VERSION:4
#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160
2160p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480
480p/index.m3u8
";
    let rewritten = reorder_hls_master_for_height(master, 1080).expect("should reorder 1080p first");
    let uris: Vec<&str> = rewritten
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .collect();
    assert_eq!(
        uris,
        vec![
            "1080p/index.m3u8",
            "2160p/index.m3u8",
            "720p/index.m3u8",
            "480p/index.m3u8"
        ]
    );

    let no_1080 = "\
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480
480p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
720p/index.m3u8
";
    let fallback = reorder_hls_master_for_height(no_1080, 1080).expect("should pick 720p closest <= 1080p");
    let fb_uris: Vec<&str> = fallback
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.starts_with('#'))
        .collect();
    assert_eq!(fb_uris, vec!["720p/index.m3u8", "480p/index.m3u8"]);

    assert!(reorder_hls_master_for_height(master, 0).is_none());
}

#[tokio::test]
async fn qos_meet_priority_toggles_stats_and_pauses_background_prefetch() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("EDGIER_DATA_DIR", dir.path());

    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (api_addr, api_fut) = bind_api(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let api_task = tokio::spawn(api_fut);

    let (st_on, on_bytes) = send_api(
        api_addr,
        Method::POST,
        "/v1/qos/meet",
        Some(&state.auth_token),
        Some(r#"{"active":true}"#.to_string()),
    )
    .await;
    assert_eq!(st_on, StatusCode::OK);
    let on_json: serde_json::Value = serde_json::from_slice(&on_bytes).unwrap();
    assert_eq!(on_json["meet_priority_active"], true);

    let (_, stats_bytes) = send_api(
        api_addr,
        Method::GET,
        "/v1/stats",
        Some(&state.auth_token),
        None,
    )
    .await;
    let stats_json: serde_json::Value = serde_json::from_slice(&stats_bytes).unwrap();
    assert_eq!(stats_json["meet_priority_active"], true);

    let (st_off, off_bytes) = send_api(
        api_addr,
        Method::POST,
        "/v1/qos/meet",
        Some(&state.auth_token),
        Some(r#"{"active":false}"#.to_string()),
    )
    .await;
    assert_eq!(st_off, StatusCode::OK);
    let off_json: serde_json::Value = serde_json::from_slice(&off_bytes).unwrap();
    assert_eq!(off_json["meet_priority_active"], false);

    std::env::remove_var("EDGIER_DATA_DIR");
    api_task.abort();
}

#[tokio::test]
async fn media_downloader_saves_image_asset_with_sidecar() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let dl_dir = dir.path().join("dl");
    std::env::set_var("EDGIER_DATA_DIR", dir.path());
    std::env::set_var("EDGIER_DOWNLOADS_DIR", &dl_dir);

    let png_bytes: &'static [u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x02\x00\x00\x00\x90wS\xde";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let media_addr = listener.local_addr().unwrap();
    let srv_handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<hyper::body::Incoming>| async move {
                    if req.uri().path() == "/hero.png" {
                        Ok::<_, std::convert::Infallible>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "image/png")
                                .header("Content-Length", png_bytes.len().to_string())
                                .body(Full::new(Bytes::from_static(png_bytes)))
                                .unwrap(),
                        )
                    } else {
                        Ok::<_, std::convert::Infallible>(
                            Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::from_static(b"missing")))
                                .unwrap(),
                        )
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (api_addr, api_fut) = bind_api(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let api_task = tokio::spawn(api_fut);

    let host_map = serde_json::json!({ "img-cdn.test.local": media_addr.to_string() }).to_string();
    std::env::set_var("EDGIER_TEST_HOST_MAP", host_map);

    let img_url = format!("http://img-cdn.test.local:{}/hero.png", media_addr.port());
    let (dl_st, dl_bytes) = send_api(
        api_addr,
        Method::POST,
        "/v1/media/download",
        Some(&state.auth_token),
        Some(serde_json::json!({ "url": img_url, "kind": "image" }).to_string()),
    )
    .await;
    assert_eq!(dl_st, StatusCode::OK);
    let dl_json: serde_json::Value = serde_json::from_slice(&dl_bytes).unwrap();
    let job_id = dl_json["job"]["id"].as_str().unwrap().to_string();
    assert!(dl_json["job"]["filename"].as_str().unwrap().ends_with(".png"));

    let mut finished_job = None;
    for _ in 0..80 {
        let (_, jobs_bytes) =
            send_api(api_addr, Method::GET, "/v1/media/downloads", Some(&state.auth_token), None)
                .await;
        let jobs_json: serde_json::Value = serde_json::from_slice(&jobs_bytes).unwrap();
        if let Some(j) = jobs_json["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|j| j["id"].as_str() == Some(&job_id))
        {
            if j["status"].as_str() == Some("completed") {
                finished_job = Some(j.clone());
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let job = finished_job.expect("Expected image download job to complete");
    let saved_path = job["saved_path"].as_str().unwrap();
    let sidecar_path = job["sidecar_path"].as_str().unwrap();
    assert!(saved_path.ends_with(".png"));
    assert_eq!(std::fs::read(saved_path).unwrap(), png_bytes);
    let sidecar: serde_json::Value =
        serde_json::from_slice(&std::fs::read(sidecar_path).unwrap()).unwrap();
    assert_eq!(sidecar["ready_for_scarlet"], true);

    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    std::env::remove_var("EDGIER_DOWNLOADS_DIR");
    std::env::remove_var("EDGIER_DATA_DIR");
    api_task.abort();
    srv_handle.abort();
}

#[tokio::test]
async fn preconnect_endpoint_accepts_startup_urls_and_skips_loopback() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("EDGIER_DATA_DIR", dir.path());

    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (api_addr, api_fut) = bind_api(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let api_task = tokio::spawn(api_fut);

    let payload = serde_json::json!({
        "urls": [
            "http://127.0.0.1:9999/",
            "https://mail.google.com/mail/u/0/#inbox",
            "https://chatgpt.com/",
            "https://chatgpt.com/c/123"
        ]
    });
    let (st, bytes) = send_api(
        api_addr,
        Method::POST,
        "/v1/preconnect",
        Some(&state.auth_token),
        Some(payload.to_string()),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["count"], 2);

    std::env::remove_var("EDGIER_DATA_DIR");
    api_task.abort();
}

#[tokio::test]
async fn system_startup_endpoint_reads_and_patches_isolated_config() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    std::env::set_var("EDGIER_DATA_DIR", dir.path());

    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (api_addr, api_fut) = bind_api(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let api_task = tokio::spawn(api_fut);

    let (st, bytes) = send_api(
        api_addr,
        Method::GET,
        "/v1/system/startup",
        Some(&state.auth_token),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let initial: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(initial["ok"], true);
    assert_eq!(initial["registry_backed"], false);
    assert_eq!(initial["startup_boost_enabled"], true);
    assert_eq!(initial["background_mode_enabled"], true);
    assert_eq!(initial["startup_pinned_urls"].as_array().unwrap().len(), 0);

    let patch_body = serde_json::json!({
        "startup_boost_enabled": false,
        "background_mode_enabled": false,
        "startup_pinned_urls": [
            "https://mail.google.com/mail/u/0/#inbox",
            "https://chatgpt.com/",
            "not-a-valid-url"
        ]
    });
    let (pst, pbytes) = send_api(
        api_addr,
        Method::PATCH,
        "/v1/system/startup",
        Some(&state.auth_token),
        Some(patch_body.to_string()),
    )
    .await;
    assert_eq!(pst, StatusCode::OK);
    let patched: serde_json::Value = serde_json::from_slice(&pbytes).unwrap();
    assert_eq!(patched["ok"], true);
    assert_eq!(patched["startup_boost_enabled"], false);
    assert_eq!(patched["background_mode_enabled"], false);
    assert_eq!(
        patched["startup_pinned_urls"],
        serde_json::json!(["https://mail.google.com/mail/u/0/#inbox", "https://chatgpt.com/"])
    );

    let (st2, bytes2) = send_api(
        api_addr,
        Method::GET,
        "/v1/system/startup",
        Some(&state.auth_token),
        None,
    )
    .await;
    assert_eq!(st2, StatusCode::OK);
    let persisted: serde_json::Value = serde_json::from_slice(&bytes2).unwrap();
    assert_eq!(persisted["startup_boost_enabled"], false);
    assert_eq!(persisted["background_mode_enabled"], false);
    assert_eq!(persisted["startup_pinned_urls"].as_array().unwrap().len(), 2);

    std::env::remove_var("EDGIER_DATA_DIR");
    api_task.abort();
}

#[test]
fn filter_allows_trusted_redirectors_even_when_in_hosts_blocklist() {
    let rules = "\
127.0.0.1 t.co
0.0.0.0 bit.ly
127.0.0.1 youtu.be
127.0.0.1 ads.example.com
";
    let engine = PureFilterEngine::new(rules, Vec::new());
    let default_overrides = BlocklistOverrides::default();

    assert_eq!(
        engine.check_url("https://t.co/abc123", "t.co", &[], &default_overrides),
        FilterVerdict::Allow
    );
    assert_eq!(engine.is_blocked_host("t.co", &default_overrides), None);
    assert_eq!(engine.is_blocked_host("bit.ly", &default_overrides), None);
    assert_eq!(engine.is_blocked_host("youtu.be", &default_overrides), None);
    assert!(engine.is_blocked_host("ads.example.com", &default_overrides).is_some());

    let mut force_block = BlocklistOverrides::default();
    force_block.block_forever = vec!["t.co".to_string()];
    assert!(matches!(
        engine.check_url("https://t.co/abc123", "t.co", &[], &force_block),
        FilterVerdict::Block { .. }
    ));
    assert!(engine.is_blocked_host("t.co", &force_block).is_some());
}

#[tokio::test]
async fn http2_multi_cookie_frames_joined_with_semicolon_for_http1_upstream() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    paths.ensure_dirs().unwrap();

    // Upstream fixture CA + leaf cert for h2test.test.local.
    let upstream_ca_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut ca_params = CertificateParams::new(Vec::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "H2 Fixture CA");
    let upstream_ca_cert = ca_params.self_signed(&upstream_ca_key).unwrap();
    let upstream_ca_path = dir.path().join("h2-upstream-ca.pem");
    fs::write(&upstream_ca_path, upstream_ca_cert.pem()).unwrap();

    let leaf_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut leaf_params = CertificateParams::new(Vec::new()).unwrap();
    leaf_params.is_ca = IsCa::NoCa;
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    leaf_params
        .subject_alt_names
        .push(SanType::DnsName(Ia5String::try_from("h2test.test.local").unwrap()));
    let leaf_cert = leaf_params
        .signed_by(&leaf_key, &upstream_ca_cert, &upstream_ca_key)
        .unwrap();

    let server_tls_cfg = Arc::new(
        rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf_cert.der().clone()],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
        )
        .unwrap(),
    );

    let https_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let https_upstream_addr = https_listener.local_addr().unwrap();
    let tls_acceptor = TlsAcceptor::from(server_tls_cfg);
    let upstream_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = https_listener.accept().await else {
                break;
            };
            let acceptor = tls_acceptor.clone();
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(stream).await else {
                    return;
                };
                let svc = service_fn(|req: Request<Incoming>| async move {
                    let cookies: Vec<String> = req
                        .headers()
                        .get_all(http::header::COOKIE)
                        .iter()
                        .filter_map(|v| v.to_str().ok().map(ToString::to_string))
                        .collect();
                    let accept_enc = req
                        .headers()
                        .get(http::header::ACCEPT_ENCODING)
                        .and_then(|v| v.to_str().ok())
                        .map(ToString::to_string);
                    let payload = serde_json::json!({
                        "cookies": cookies,
                        "accept_encoding": accept_enc,
                    });
                    Ok::<_, hyper::Error>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", "application/json")
                            .header("Alt-Svc", "h3=\":443\"; ma=86400")
                            .body(Full::new(Bytes::from(payload.to_string())))
                            .unwrap(),
                    )
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(tls), svc)
                    .await;
            });
        }
    });

    std::env::set_var("EDGIER_TEST_UPSTREAM_CA", &upstream_ca_path);
    std::env::set_var(
        "EDGIER_TEST_HOST_MAP",
        serde_json::json!({ "h2test.test.local": https_upstream_addr.to_string() }).to_string(),
    );

    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (proxy_addr, proxy_fut) = bind_proxy(
        Arc::clone(&state),
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
    )
    .await
    .unwrap();
    let proxy_task = tokio::spawn(proxy_fut);

    let mut edgier_roots = rustls::RootCertStore::empty();
    let mut ca_reader = std::io::Cursor::new(state.tls_ca.ca_pem_bytes().into_bytes());
    for cert in rustls_pemfile::certs(&mut ca_reader) {
        edgier_roots.add(cert.unwrap()).unwrap();
    }
    let mut client_tls_raw = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(edgier_roots)
    .with_no_client_auth();
    client_tls_raw.alpn_protocols = vec![b"h2".to_vec()];
    let client_tls_cfg = Arc::new(client_tls_raw);

    let tcp = TcpStream::connect(proxy_addr).await.unwrap();
    let (mut h1_sender, h1_conn) =
        hyper::client::conn::http1::handshake(TokioIo::new(tcp))
            .await
            .unwrap();
    tokio::spawn(async move {
        let _ = h1_conn.with_upgrades().await;
    });
    let connect_req = Request::builder()
        .method(Method::CONNECT)
        .uri("h2test.test.local:443")
        .header("Host", "h2test.test.local:443")
        .body(Empty::<Bytes>::new())
        .unwrap();
    let mut connect_resp = h1_sender.send_request(connect_req).await.unwrap();
    assert_eq!(connect_resp.status(), StatusCode::OK);
    let upgraded = hyper::upgrade::on(&mut connect_resp).await.unwrap();

    let connector = TlsConnector::from(client_tls_cfg);
    let tls_stream = connector
        .connect(
            ServerName::try_from("h2test.test.local".to_string()).unwrap(),
            TokioIo::new(upgraded),
        )
        .await
        .unwrap();

    let (mut h2_sender, h2_conn) = hyper::client::conn::http2::handshake(
        hyper_util::rt::TokioExecutor::new(),
        TokioIo::new(tls_stream),
    )
    .await
    .unwrap();
    tokio::spawn(async move {
        let _ = h2_conn.await;
    });

    // Request 1: 4 separate HTTP/2 cookie headers + zstd in Accept-Encoding.
    let req1 = Request::builder()
        .method(Method::GET)
        .uri("https://h2test.test.local/youtubei/v1/guide")
        .header("cookie", "SID=s1")
        .header("cookie", "HSID=h2")
        .header("cookie", "SAPISID=sp3")
        .header("cookie", "LOGIN_INFO=li4")
        .header("accept-encoding", "gzip, deflate, br, zstd")
        .body(Empty::<Bytes>::new())
        .unwrap();
    let resp1 = h2_sender.send_request(req1).await.unwrap();
    assert_eq!(resp1.status(), StatusCode::OK);
    assert!(resp1.headers().get("alt-svc").is_none());
    let body1 = resp1.into_body().collect().await.unwrap().to_bytes();
    let json1: serde_json::Value = serde_json::from_slice(&body1).unwrap();
    assert_eq!(
        json1["cookies"],
        serde_json::json!(["SID=s1; HSID=h2; SAPISID=sp3; LOGIN_INFO=li4"])
    );
    assert_eq!(json1["accept_encoding"], "gzip, deflate, br");

    // Request 2: no Accept-Encoding -> upstream sees null (never injected).
    let req2 = Request::builder()
        .method(Method::GET)
        .uri("https://h2test.test.local/plain")
        .body(Empty::<Bytes>::new())
        .unwrap();
    let resp2 = h2_sender.send_request(req2).await.unwrap();
    assert_eq!(resp2.status(), StatusCode::OK);
    let body2 = resp2.into_body().collect().await.unwrap().to_bytes();
    let json2: serde_json::Value = serde_json::from_slice(&body2).unwrap();
    assert!(json2["accept_encoding"].is_null());

    std::env::remove_var("EDGIER_TEST_UPSTREAM_CA");
    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    proxy_task.abort();
    upstream_task.abort();
}

#[tokio::test]
async fn http2_upstream_large_response_headers_over_16kib_succeed() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    paths.ensure_dirs().unwrap();

    let upstream_ca_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut ca_params = CertificateParams::new(Vec::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "H2 BigHdr CA");
    let upstream_ca_cert = ca_params.self_signed(&upstream_ca_key).unwrap();
    let upstream_ca_path = dir.path().join("h2-bighdr-ca.pem");
    fs::write(&upstream_ca_path, upstream_ca_cert.pem()).unwrap();

    let leaf_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut leaf_params = CertificateParams::new(Vec::new()).unwrap();
    leaf_params.is_ca = IsCa::NoCa;
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    leaf_params
        .subject_alt_names
        .push(SanType::DnsName(Ia5String::try_from("bighdr.test.local").unwrap()));
    let leaf_cert = leaf_params
        .signed_by(&leaf_key, &upstream_ca_cert, &upstream_ca_key)
        .unwrap();

    let mut srv_tls = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![leaf_cert.der().clone()],
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
    )
    .unwrap();
    srv_tls.alpn_protocols = vec![b"h2".to_vec()];
    let server_tls_cfg = Arc::new(srv_tls);

    let https_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let https_upstream_addr = https_listener.local_addr().unwrap();
    let tls_acceptor = TlsAcceptor::from(server_tls_cfg);
    let large_csp = format!("default-src 'self'; img-src {};", "a".repeat(32 * 1024));
    let large_csp_clone = large_csp.clone();

    let upstream_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = https_listener.accept().await else {
                break;
            };
            let acceptor = tls_acceptor.clone();
            let csp = large_csp_clone.clone();
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(stream).await else {
                    return;
                };
                let svc = service_fn(move |_req: Request<Incoming>| {
                    let csp_val = csp.clone();
                    async move {
                        Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "text/html; charset=utf-8")
                                .header("Content-Security-Policy", csp_val)
                                .body(Full::new(Bytes::from("<html><body>OK BigHdr</body></html>")))
                                .unwrap(),
                        )
                    }
                });
                let mut h2_srv = hyper::server::conn::http2::Builder::new(
                    hyper_util::rt::TokioExecutor::new(),
                );
                h2_srv.max_header_list_size(128 * 1024);
                let _ = h2_srv.serve_connection(TokioIo::new(tls), svc).await;
            });
        }
    });

    std::env::set_var("EDGIER_TEST_UPSTREAM_CA", &upstream_ca_path);
    std::env::set_var(
        "EDGIER_TEST_HOST_MAP",
        serde_json::json!({ "bighdr.test.local": https_upstream_addr.to_string() }).to_string(),
    );

    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (proxy_addr, proxy_fut) = bind_proxy(
        Arc::clone(&state),
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
    )
    .await
    .unwrap();
    let proxy_task = tokio::spawn(proxy_fut);

    let mut edgier_roots = rustls::RootCertStore::empty();
    let mut ca_reader = std::io::Cursor::new(state.tls_ca.ca_pem_bytes().into_bytes());
    for cert in rustls_pemfile::certs(&mut ca_reader) {
        edgier_roots.add(cert.unwrap()).unwrap();
    }
    let client_tls_cfg = Arc::new(
        rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(edgier_roots)
        .with_no_client_auth(),
    );

    let (status, body) = https_via_proxy(
        proxy_addr,
        client_tls_cfg,
        "bighdr.test.local",
        https_upstream_addr.port(),
        "/",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&body).contains("OK BigHdr"));

    std::env::remove_var("EDGIER_TEST_UPSTREAM_CA");
    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    proxy_task.abort();
    upstream_task.abort();
}

#[tokio::test]
async fn microsoft_edge_ntp_is_replaced_with_edgier_dark_ntp_locally() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();

    let (proxy_addr, proxy_fut) =
        bind_proxy(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
            .await
            .unwrap();
    let proxy_task = tokio::spawn(proxy_fut);

    let upstream_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let hits_srv = Arc::clone(&upstream_hits);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let fake_msn_addr = listener.local_addr().unwrap();
    let srv_handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let hits = Arc::clone(&hits_srv);
            tokio::spawn(async move {
                let svc = service_fn(move |_req: Request<Incoming>| {
                    hits.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    async move {
                        Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .body(Full::new(Bytes::from_static(b"UPSTREAM_MSN")))
                                .unwrap(),
                        )
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    std::env::set_var(
        "EDGIER_TEST_HOST_MAP",
        serde_json::json!({ "ntp.msn.com": fake_msn_addr.to_string() }).to_string(),
    );

    let url = format!(
        "http://ntp.msn.com:{}/edge/ntp?locale=en-US&title=New%20tab&dsp=1",
        fake_msn_addr.port()
    );
    let (status, headers, body) = proxy_http_get_with_range(proxy_addr, &url, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get("x-edgier-ntp").and_then(|v| v.to_str().ok()),
        Some("1")
    );
    let html = String::from_utf8_lossy(&body);
    assert!(html.contains("Search DuckDuckGo or enter URL"));
    assert!(!html.contains("UPSTREAM_MSN"));
    assert_eq!(
        upstream_hits.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "Microsoft Edge NTP request must be served locally without contacting upstream MSN"
    );

    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    proxy_task.abort();
    srv_handle.abort();
}

#[tokio::test]
async fn media_cache_preserves_cors_rolling_hls_and_cross_boundary_range() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();

    // Deterministic 8 MiB MP4 payload + 9 HLS segments (seg0..seg8)
    let total_size: usize = 8 * 1024 * 1024;
    let mp4_payload: Arc<Vec<u8>> = Arc::new(
        (0..total_size)
            .map(|i| ((i.wrapping_mul(17) ^ (i >> 9)) & 0xff) as u8)
            .collect(),
    );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let media_addr = listener.local_addr().unwrap();
    let mp4_srv = Arc::clone(&mp4_payload);

    let srv_handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let p_c = Arc::clone(&mp4_srv);
            tokio::spawn(async move {
                let svc = service_fn(move |req: Request<Incoming>| {
                    let p_inner = Arc::clone(&p_c);
                    async move {
                        let path = req.uri().path().to_string();
                        if path == "/playlist.m3u8" {
                            let mut body = String::from("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n");
                            for idx in 0..9 {
                                body.push_str(&format!("#EXTINF:4.0,\n/seg{idx}.ts\n"));
                            }
                            body.push_str("#EXT-X-ENDLIST\n");
                            return Ok::<_, hyper::Error>(
                                Response::builder()
                                    .status(StatusCode::OK)
                                    .header("Content-Type", "application/vnd.apple.mpegurl")
                                    .header("Access-Control-Allow-Origin", "https://player.test")
                                    .body(Full::new(Bytes::from(body)))
                                    .unwrap(),
                            );
                        }
                        if path.starts_with("/seg") && path.ends_with(".ts") {
                            let seg_body = format!("SEG_DATA:{path}");
                            return Ok(Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "video/mp2t")
                                .header("Access-Control-Allow-Origin", "https://player.test")
                                .header("Access-Control-Expose-Headers", "Content-Length, X-Seg")
                                .body(Full::new(Bytes::from(seg_body)))
                                .unwrap());
                        }
                        if path == "/video-cors.mp4" {
                            if let Some(raw_r) = req.headers().get(http::header::RANGE).and_then(|v| v.to_str().ok()) {
                                if let Some((s, e)) = raw_r.strip_prefix("bytes=").and_then(|x| x.split_once('-')) {
                                    let start: usize = s.parse().unwrap_or(0);
                                    let end: usize = if e.is_empty() {
                                        p_inner.len() - 1
                                    } else {
                                        e.parse::<usize>().unwrap_or(p_inner.len() - 1).min(p_inner.len() - 1)
                                    };
                                    let slice = Bytes::copy_from_slice(&p_inner[start..=end]);
                                    return Ok(Response::builder()
                                        .status(StatusCode::PARTIAL_CONTENT)
                                        .header("Content-Type", "video/mp4")
                                        .header("Accept-Ranges", "bytes")
                                        .header("Content-Range", format!("bytes {start}-{end}/{}", p_inner.len()))
                                        .header("Content-Length", slice.len().to_string())
                                        .header("Access-Control-Allow-Origin", "https://player.test")
                                        .header("Access-Control-Expose-Headers", "Content-Range, Content-Length")
                                        .body(Full::new(slice))
                                        .unwrap());
                                }
                            }
                        }
                        if path == "/broken-range.mp4" {
                            // Ignores Range and returns 200 OK full byte-0 payload
                            return Ok(Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "video/mp4")
                                .header("Content-Length", "1024")
                                .body(Full::new(Bytes::from(vec![0xAAu8; 1024])))
                                .unwrap());
                        }
                        Ok(Response::builder()
                            .status(StatusCode::NOT_FOUND)
                            .body(Full::new(Bytes::from_static(b"not found")))
                            .unwrap())
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (proxy_addr, proxy_fut) = bind_proxy(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let proxy_task = tokio::spawn(proxy_fut);

    let host_map = serde_json::json!({ "media-cors.test.local": media_addr.to_string() }).to_string();
    std::env::set_var("EDGIER_TEST_HOST_MAP", host_map);

    let m3u8_url = format!("http://media-cors.test.local:{}/playlist.m3u8", media_addr.port());
    let seg1_url = format!("http://media-cors.test.local:{}/seg1.ts", media_addr.port());
    let seg6_url = format!("http://media-cors.test.local:{}/seg6.ts", media_addr.port());
    let mp4_url = format!("http://media-cors.test.local:{}/video-cors.mp4", media_addr.port());
    let broken_url = format!("http://media-cors.test.local:{}/broken-range.mp4", media_addr.port());

    // 1. Fetch HLS playlist -> seg0..seg5 prefetch; wait for seg1 warm
    let (pl_st, _, _) = proxy_http_get_with_range(proxy_addr, &m3u8_url, None).await;
    assert_eq!(pl_st, StatusCode::OK);

    let mut seg1_warm = false;
    for _ in 0..40 {
        if state.media_accel.try_get_hls_segment(&seg1_url).is_some() {
            seg1_warm = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(seg1_warm, "Expected seg1.ts to be prebuffered from playlist");

    // 2. Request cached seg1.ts -> must carry CORS headers AND slide window to prefetch seg6.ts
    let (s1_st, s1_hdr, s1_body) = proxy_http_get_with_range(proxy_addr, &seg1_url, None).await;
    assert_eq!(s1_st, StatusCode::OK);
    assert_eq!(s1_hdr.get("x-edgier-cache").and_then(|v| v.to_str().ok()), Some("HIT"));
    assert_eq!(
        s1_hdr.get("access-control-allow-origin").and_then(|v| v.to_str().ok()),
        Some("https://player.test")
    );
    assert_eq!(
        s1_hdr.get("access-control-expose-headers").and_then(|v| v.to_str().ok()),
        Some("Content-Length, X-Seg")
    );
    assert_eq!(String::from_utf8_lossy(&s1_body), "SEG_DATA:/seg1.ts");

    let mut seg6_warm = false;
    for _ in 0..40 {
        if state.media_accel.try_get_hls_segment(&seg6_url).is_some() {
            seg6_warm = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(seg6_warm, "Expected rolling HLS prefetch to warm seg6.ts beyond initial window");

    // 3. MP4 chunk 0 + wait for chunk 1 -> closed Range straddling 4 MiB boundary must stitch cleanly with CORS
    let (r0_st, _, _) = proxy_http_get_with_range(proxy_addr, &mp4_url, Some("bytes=0-4194303")).await;
    assert_eq!(r0_st, StatusCode::PARTIAL_CONTENT);
    let mut c1_warm = false;
    for _ in 0..40 {
        if state
            .media_accel
            .try_serve_cached_range(&mp4_url, 4194000, Some(4194600))
            .is_some()
        {
            c1_warm = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    assert!(c1_warm, "Expected cross-boundary chunk 0 + chunk 1 to both be warm");

    let (rb_st, rb_hdr, rb_body) =
        proxy_http_get_with_range(proxy_addr, &mp4_url, Some("bytes=4194000-4194600")).await;
    assert_eq!(rb_st, StatusCode::PARTIAL_CONTENT);
    assert_eq!(rb_hdr.get("x-edgier-cache").and_then(|v| v.to_str().ok()), Some("HIT"));
    assert_eq!(
        rb_hdr.get("access-control-allow-origin").and_then(|v| v.to_str().ok()),
        Some("https://player.test")
    );
    assert_eq!(
        rb_hdr.get("content-range").and_then(|v| v.to_str().ok()),
        Some("bytes 4194000-4194600/8388608")
    );
    assert_eq!(rb_body.len(), 601);
    assert_eq!(&rb_body[..], &mp4_payload[4194000..=4194600]);

    // 4. Upstream returning 200 OK instead of 206 Partial Content must NOT poison chunk 1
    state
        .media_accel
        .record_meta(&broken_url, total_size as u64, "video/mp4");
    edgier_core::media_accel::spawn_range_prefetch(
        Arc::clone(&state.media_accel),
        broken_url.clone(),
        0,
        total_size as u64,
        edgier_core::media_accel::RequestContextHeaders::default(),
        None,
    );
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        state
            .media_accel
            .try_serve_cached_range(&broken_url, 4 * 1024 * 1024, Some(4 * 1024 * 1024 + 100))
            .is_none(),
        "Upstream 200 OK must never poison non-zero Range chunks"
    );

    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    proxy_task.abort();
    srv_handle.abort();
}

#[tokio::test]
async fn https_mitm_websocket_upgrade_101_bidirectional_relay() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    paths.ensure_dirs().unwrap();

    let upstream_ca_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut ca_params = CertificateParams::new(Vec::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![KeyUsagePurpose::KeyCertSign];
    ca_params
        .distinguished_name
        .push(DnType::CommonName, "WS Test CA");
    let upstream_ca_cert = ca_params.self_signed(&upstream_ca_key).unwrap();
    let upstream_ca_path = dir.path().join("ws-upstream-ca.pem");
    fs::write(&upstream_ca_path, upstream_ca_cert.pem()).unwrap();

    let leaf_key = KeyPair::generate_for(&PKCS_ECDSA_P256_SHA256).unwrap();
    let mut leaf_params = CertificateParams::new(Vec::new()).unwrap();
    leaf_params.is_ca = IsCa::NoCa;
    leaf_params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    leaf_params
        .subject_alt_names
        .push(SanType::DnsName(Ia5String::try_from("ws-app.test.local").unwrap()));
    let leaf_cert = leaf_params
        .signed_by(&leaf_key, &upstream_ca_cert, &upstream_ca_key)
        .unwrap();

    let mut srv_tls = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![leaf_cert.der().clone()],
        PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
    )
    .unwrap();
    srv_tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let upstream_addr = listener.local_addr().unwrap();
    let tls_acceptor = TlsAcceptor::from(Arc::new(srv_tls));

    let upstream_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            let acceptor = tls_acceptor.clone();
            tokio::spawn(async move {
                let Ok(tls) = acceptor.accept(stream).await else {
                    return;
                };
                let svc = service_fn(|req: Request<Incoming>| async move {
                    let pq = req
                        .uri()
                        .path_and_query()
                        .map(|p| p.as_str().to_string())
                        .unwrap_or_default();
                    let is_ws = req
                        .headers()
                        .get(http::header::UPGRADE)
                        .and_then(|v| v.to_str().ok())
                        .map(|s| s.eq_ignore_ascii_case("websocket"))
                        .unwrap_or(false);
                    if is_ws {
                        let key = req
                            .headers()
                            .get("sec-websocket-key")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or("")
                            .to_string();
                        assert_eq!(pq, "/ws?si=keep_token");
                        assert!(!key.is_empty());
                        let mut upgrade_req = req;
                        tokio::spawn(async move {
                            if let Ok(upgraded) = hyper::upgrade::on(&mut upgrade_req).await {
                                let mut io = TokioIo::new(upgraded);
                                let mut buf = [0u8; 64];
                                if let Ok(n) = io.read(&mut buf).await {
                                    if n > 0 {
                                        let mut reply = b"echo:".to_vec();
                                        reply.extend_from_slice(&buf[..n]);
                                        let _ = io.write_all(&reply).await;
                                        let _ = io.flush().await;
                                    }
                                }
                            }
                        });
                        return Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::SWITCHING_PROTOCOLS)
                                .header(http::header::CONNECTION, "Upgrade")
                                .header(http::header::UPGRADE, "websocket")
                                .header("Sec-WebSocket-Accept", "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
                                .body(Full::new(Bytes::new()))
                                .unwrap(),
                        );
                    }

                    let body = req.into_body().collect().await.unwrap().to_bytes();
                    let payload = serde_json::json!({
                        "pq": pq,
                        "body": String::from_utf8_lossy(&body),
                    });
                    Ok::<_, hyper::Error>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", "application/json")
                            .body(Full::new(Bytes::from(payload.to_string())))
                            .unwrap(),
                    )
                });
                let _ = hyper_util::server::conn::auto::Builder::new(
                    hyper_util::rt::TokioExecutor::new(),
                )
                .serve_connection_with_upgrades(TokioIo::new(tls), svc)
                .await;
            });
        }
    });

    std::env::set_var("EDGIER_TEST_UPSTREAM_CA", &upstream_ca_path);
    std::env::set_var(
        "EDGIER_TEST_HOST_MAP",
        serde_json::json!({ "ws-app.test.local": upstream_addr.to_string() }).to_string(),
    );

    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let (proxy_addr, proxy_fut) = bind_proxy(
        Arc::clone(&state),
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
    )
    .await
    .unwrap();
    let proxy_task = tokio::spawn(proxy_fut);

    let mut edgier_roots = rustls::RootCertStore::empty();
    let mut ca_reader = std::io::Cursor::new(state.tls_ca.ca_pem_bytes().into_bytes());
    for cert in rustls_pemfile::certs(&mut ca_reader) {
        edgier_roots.add(cert.unwrap()).unwrap();
    }
    let mut client_tls_raw = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_root_certificates(edgier_roots)
    .with_no_client_auth();
    client_tls_raw.alpn_protocols = vec![b"http/1.1".to_vec()];
    let client_tls_cfg = Arc::new(client_tls_raw);

    // Helper: open CONNECT + MITM TLS HTTP/1.1 connection
    let open_mitm_h1 = || async {
        let tcp = TcpStream::connect(proxy_addr).await.unwrap();
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tcp))
            .await
            .unwrap();
        tokio::spawn(async move {
            let _ = conn.with_upgrades().await;
        });
        let connect_req = Request::builder()
            .method(Method::CONNECT)
            .uri("ws-app.test.local:443")
            .header("Host", "ws-app.test.local:443")
            .body(Empty::<Bytes>::new())
            .unwrap();
        let mut connect_resp = sender.send_request(connect_req).await.unwrap();
        assert_eq!(connect_resp.status(), StatusCode::OK);
        let upgraded = hyper::upgrade::on(&mut connect_resp).await.unwrap();
        let tls_stream = TlsConnector::from(Arc::clone(&client_tls_cfg))
            .connect(
                ServerName::try_from("ws-app.test.local".to_string()).unwrap(),
                TokioIo::new(upgraded),
            )
            .await
            .unwrap();
        hyper::client::conn::http1::Builder::new()
            .preserve_header_case(true)
            .title_case_headers(true)
            .handshake::<_, Full<Bytes>>(TokioIo::new(tls_stream))
            .await
            .unwrap()
    };

    // 1. Verify POST preserves ?si= query parameter and JSON body
    let (mut post_sender, post_conn) = open_mitm_h1().await;
    tokio::spawn(async move {
        let _ = post_conn.with_upgrades().await;
    });
    let post_req = Request::builder()
        .method(Method::POST)
        .uri("/channels/1/messages?si=keep_post")
        .header("Host", "ws-app.test.local")
        .header("Content-Type", "application/json")
        .body(Full::new(Bytes::from(r#"{"content":"hello"}"#)))
        .unwrap();
    let post_resp = post_sender.send_request(post_req).await.unwrap();
    assert_eq!(post_resp.status(), StatusCode::OK);
    let post_body = post_resp.into_body().collect().await.unwrap().to_bytes();
    let post_json: serde_json::Value = serde_json::from_slice(&post_body).unwrap();
    assert_eq!(post_json["pq"], "/channels/1/messages?si=keep_post");
    assert_eq!(post_json["body"], r#"{"content":"hello"}"#);

    // 2. Verify HTTPS MITM WebSocket 101 Switching Protocols + bidirectional tunnel
    let (mut ws_sender, ws_conn) = open_mitm_h1().await;
    tokio::spawn(async move {
        let _ = ws_conn.with_upgrades().await;
    });
    let ws_req = Request::builder()
        .method(Method::GET)
        .uri("/ws?si=keep_token")
        .header("Host", "ws-app.test.local")
        .header(http::header::CONNECTION, "Upgrade")
        .header(http::header::UPGRADE, "websocket")
        .header("Sec-WebSocket-Key", "dGhlIHNhbXBsZSBub25jZQ==")
        .header("Sec-WebSocket-Version", "13")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let mut ws_resp = ws_sender.send_request(ws_req).await.unwrap();
    assert_eq!(ws_resp.status(), StatusCode::SWITCHING_PROTOCOLS);
    assert_eq!(
        ws_resp
            .headers()
            .get(http::header::UPGRADE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_ascii_lowercase),
        Some("websocket".to_string())
    );
    assert_eq!(
        ws_resp
            .headers()
            .get("sec-websocket-accept")
            .and_then(|v| v.to_str().ok()),
        Some("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=")
    );

    let upgraded_ws = hyper::upgrade::on(&mut ws_resp).await.unwrap();
    let mut ws_io = TokioIo::new(upgraded_ws);
    ws_io.write_all(b"hello-echo").await.unwrap();
    ws_io.flush().await.unwrap();
    let mut echoed = vec![0u8; 16];
    let n = ws_io.read(&mut echoed).await.unwrap();
    assert_eq!(&echoed[..n], b"echo:hello-echo");

    std::env::remove_var("EDGIER_TEST_UPSTREAM_CA");
    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    proxy_task.abort();
    upstream_task.abort();
}

#[tokio::test]
async fn site_protection_levels_aggressive_lighter_normal_native() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    paths.ensure_dirs().unwrap();

    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let upstream_addr = listener.local_addr().unwrap();
    let upstream_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let svc = service_fn(|req: Request<Incoming>| async move {
                    let pq = req
                        .uri()
                        .path_and_query()
                        .map(|v| v.as_str().to_string())
                        .unwrap_or_default();
                    if req.uri().path().starts_with("/page") {
                        let html = format!(
                            "<html><body><script src=\"https://ads.test.local/ad.js\"></script><p>{pq}</p></body></html>"
                        );
                        return Ok::<_, hyper::Error>(
                            Response::builder()
                                .status(StatusCode::OK)
                                .header("Content-Type", "text/html; charset=utf-8")
                                .body(Full::new(Bytes::from(html)))
                                .unwrap(),
                        );
                    }
                    Ok::<_, hyper::Error>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", "application/json")
                            .body(Full::new(Bytes::from(format!(r#"{{"pq":"{pq}"}}"#))))
                            .unwrap(),
                    )
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    std::env::set_var(
        "EDGIER_TEST_HOST_MAP",
        serde_json::json!({
            "app.example.com": upstream_addr.to_string(),
            "www.app.example.com": upstream_addr.to_string(),
            "ct.app.example.com": upstream_addr.to_string(),
            "pixel.test.local": upstream_addr.to_string(),
            "ads.test.local": upstream_addr.to_string()
        })
        .to_string(),
    );

    fs::write(
        paths.lists_dir().join("custom-site-tuning.txt"),
        "||ct.app.example.com^\n",
    )
    .unwrap();
    let state = AppState::bootstrap(paths, 0, 0).unwrap();

    let (proxy_addr, proxy_fut) = bind_proxy(
        Arc::clone(&state),
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
    )
    .await
    .unwrap();
    let proxy_task = tokio::spawn(proxy_fut);

    let send_proxy_http = |uri: &'static str, referer: Option<&'static str>, doc: bool| async move {
        let tcp = TcpStream::connect(proxy_addr).await.unwrap();
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(tcp))
            .await
            .unwrap();
        tokio::spawn(async move {
            let _ = conn.await;
        });
        let parsed = url::Url::parse(uri).unwrap();
        let mut b = Request::builder()
            .method(Method::GET)
            .uri(uri)
            .header("Host", parsed.host_str().unwrap());
        if let Some(r) = referer {
            b = b.header("Referer", r);
        }
        if doc {
            b = b
                .header("Accept", "text/html")
                .header("Sec-Fetch-Dest", "document")
                .header("Sec-Fetch-Mode", "navigate");
        }
        let resp = sender
            .send_request(b.body(Empty::<Bytes>::new()).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        (status, String::from_utf8_lossy(&body).to_string())
    };

    // 1. Default (Aggressive): strips utm_source + blocks 1p telemetry, 3p tracker, and 3p ads
    let (st_doc_agg, _) = send_proxy_http("http://app.example.com/page?utm_source=x", None, true).await;
    assert_eq!(st_doc_agg, StatusCode::TEMPORARY_REDIRECT);
    let (st_1p_agg, _) = send_proxy_http("http://ct.app.example.com/ev", Some("http://app.example.com/"), false).await;
    assert_eq!(st_1p_agg, StatusCode::FORBIDDEN);
    let (st_tr_agg, _) = send_proxy_http("http://pixel.test.local/tr", Some("http://app.example.com/"), false).await;
    assert_eq!(st_tr_agg, StatusCode::NO_CONTENT);
    let (st_ad_agg, _) = send_proxy_http("http://ads.test.local/ad", Some("http://app.example.com/"), false).await;
    assert_eq!(st_ad_agg, StatusCode::FORBIDDEN);

    // 2. Lighter (`www.app.example.com` normalizes to `app.example.com`)
    let mut patch_map = HashMap::new();
    patch_map.insert(
        "www.app.example.com".to_string(),
        edgier_core::protocol::SiteProtectionLevel::Lighter,
    );
    let cfg_lighter = state
        .patch_config(edgier_core::protocol::ConfigPatch {
            site_profiles: Some(patch_map),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        cfg_lighter.site_profiles.get("app.example.com").copied(),
        Some(edgier_core::protocol::SiteProtectionLevel::Lighter)
    );

    let (st_doc_light, body_doc_light) =
        send_proxy_http("http://app.example.com/page?utm_source=x", None, true).await;
    assert_eq!(st_doc_light, StatusCode::OK);
    assert!(body_doc_light.contains("ads.test.local/ad.js"));
    assert!(body_doc_light.contains("utm_source=x"));
    let (st_1p_light, _) = send_proxy_http("http://ct.app.example.com/ev", Some("http://www.app.example.com/"), false).await;
    assert_eq!(st_1p_light, StatusCode::OK);
    let (st_tr_light, _) = send_proxy_http("http://pixel.test.local/tr", Some("http://app.example.com/"), false).await;
    assert_eq!(st_tr_light, StatusCode::NO_CONTENT);
    let (st_ad_light, _) = send_proxy_http("http://ads.test.local/ad", Some("http://app.example.com/"), false).await;
    assert_eq!(st_ad_light, StatusCode::FORBIDDEN);

    // 3. Normal (Ad blocking only: 3p trackers allowed, 3p ads blocked)
    let mut normal_map = HashMap::new();
    normal_map.insert(
        "app.example.com".to_string(),
        edgier_core::protocol::SiteProtectionLevel::Normal,
    );
    state
        .patch_config(edgier_core::protocol::ConfigPatch {
            site_profiles: Some(normal_map),
            ..Default::default()
        })
        .unwrap();
    let (st_tr_norm, _) = send_proxy_http("http://pixel.test.local/tr", Some("http://app.example.com/"), false).await;
    assert_eq!(st_tr_norm, StatusCode::OK);
    let (st_ad_norm, _) = send_proxy_http("http://ads.test.local/ad", Some("http://app.example.com/"), false).await;
    assert_eq!(st_ad_norm, StatusCode::FORBIDDEN);

    // 4. Native (No restrictions: even 3p ads pass + CONNECT tunnels directly)
    let mut native_map = HashMap::new();
    native_map.insert(
        "app.example.com".to_string(),
        edgier_core::protocol::SiteProtectionLevel::Native,
    );
    state
        .patch_config(edgier_core::protocol::ConfigPatch {
            site_profiles: Some(native_map),
            ..Default::default()
        })
        .unwrap();
    let (st_ad_native, _) = send_proxy_http("http://ads.test.local/ad", Some("http://app.example.com/"), false).await;
    assert_eq!(st_ad_native, StatusCode::OK);

    // Verify CONNECT for native site tunnels raw TCP bytes directly without TLS MITM
    let raw_listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let raw_addr = raw_listener.local_addr().unwrap();
    let raw_srv = tokio::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        if let Ok((mut s, _)) = raw_listener.accept().await {
            let mut buf = [0u8; 16];
            if let Ok(n) = s.read(&mut buf).await {
                let _ = s.write_all(&buf[..n]).await;
            }
        }
    });
    std::env::set_var(
        "EDGIER_TEST_HOST_MAP",
        serde_json::json!({ "native-tcp.app.example.com": raw_addr.to_string() }).to_string(),
    );
    let tcp = TcpStream::connect(proxy_addr).await.unwrap();
    let (mut h1_sender, h1_conn) = hyper::client::conn::http1::handshake(TokioIo::new(tcp))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = h1_conn.with_upgrades().await;
    });
    let conn_req = Request::builder()
        .method(Method::CONNECT)
        .uri("native-tcp.app.example.com:443")
        .header("Host", "native-tcp.app.example.com:443")
        .body(Empty::<Bytes>::new())
        .unwrap();
    let mut conn_resp = h1_sender.send_request(conn_req).await.unwrap();
    assert_eq!(conn_resp.status(), StatusCode::OK);
    let upgraded = hyper::upgrade::on(&mut conn_resp).await.unwrap();
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut io = TokioIo::new(upgraded);
        io.write_all(b"RAW_DIRECT").await.unwrap();
        io.flush().await.unwrap();
        let mut back = [0u8; 16];
        let n = io.read(&mut back).await.unwrap();
        assert_eq!(&back[..n], b"RAW_DIRECT");
    }

    std::env::remove_var("EDGIER_TEST_HOST_MAP");
    raw_srv.abort();
    proxy_task.abort();
    upstream_task.abort();
}

#[tokio::test]
async fn isolated_account_profiles_api_lifecycle() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    std::env::set_var("EDGIER_TEST_NO_SPAWN", "1");

    let dir = tempfile::tempdir().unwrap();
    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let token = state.auth_token.clone();

    let (api_addr, api_fut) = bind_api(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let api_task = tokio::spawn(api_fut);

    // 1. Initially empty
    let (st_list0, body_list0) =
        send_api(api_addr, Method::GET, "/v1/accounts", Some(&token), None).await;
    assert_eq!(st_list0, StatusCode::OK);
    let json_list0: serde_json::Value = serde_json::from_slice(&body_list0).unwrap();
    assert_eq!(json_list0["accounts"].as_array().unwrap().len(), 0);

    // 2. Reject unsafe javascript: URL
    let bad_payload = serde_json::json!({
        "url": "javascript:alert(1)",
        "label": "Work",
        "create_new": true
    })
    .to_string();
    let (st_bad, _) =
        send_api(api_addr, Method::POST, "/v1/accounts/open", Some(&token), Some(bad_payload)).await;
    assert_eq!(st_bad, StatusCode::BAD_REQUEST);

    // 3. Create & open Work account (spawning skipped via EDGIER_TEST_NO_SPAWN=1)
    let open_payload = serde_json::json!({
        "url": "https://mail.google.com/",
        "label": "Work",
        "create_new": true,
        "bounds": { "left": 40, "top": 40, "width": 1200, "height": 800 }
    })
    .to_string();
    let (st_open, body_open) =
        send_api(api_addr, Method::POST, "/v1/accounts/open", Some(&token), Some(open_payload)).await;
    assert_eq!(st_open, StatusCode::OK);
    let json_open: serde_json::Value = serde_json::from_slice(&body_open).unwrap();
    let acct_id = json_open["account"]["id"].as_str().unwrap().to_string();
    assert_eq!(json_open["account"]["label"], "Work");
    assert_eq!(json_open["account"]["profile_dir"], "EdgiaAccount-work");
    assert!(dir
        .path()
        .join("profile")
        .join("EdgiaAccount-work")
        .join("Preferences")
        .is_file());

    // 4. Recent spawn whoami returns Work account
    let (st_who, body_who) =
        send_api(api_addr, Method::GET, "/v1/accounts/whoami", Some(&token), None).await;
    assert_eq!(st_who, StatusCode::OK);
    let json_who: serde_json::Value = serde_json::from_slice(&body_who).unwrap();
    assert_eq!(json_who["account"]["id"], acct_id);

    // 4b. Rename account via PATCH and verify Preferences updated
    let (st_bad_rename, _) = send_api(
        api_addr,
        Method::PATCH,
        &format!("/v1/accounts/{acct_id}"),
        Some(&token),
        Some(serde_json::json!({ "label": "   " }).to_string()),
    )
    .await;
    assert_eq!(st_bad_rename, StatusCode::BAD_REQUEST);

    let (st_rename, body_rename) = send_api(
        api_addr,
        Method::PATCH,
        &format!("/v1/accounts/{acct_id}"),
        Some(&token),
        Some(serde_json::json!({ "label": "Work Studio" }).to_string()),
    )
    .await;
    assert_eq!(st_rename, StatusCode::OK);
    let json_rename: serde_json::Value = serde_json::from_slice(&body_rename).unwrap();
    assert_eq!(json_rename["account"]["label"], "Work Studio");
    let pref_json: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(
            dir.path()
                .join("profile")
                .join("EdgiaAccount-work")
                .join("Preferences"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_eq!(pref_json["profile"]["name"], "Work Studio");

    // 5. Delete account cleanly
    let (st_del, _) = send_api(
        api_addr,
        Method::DELETE,
        &format!("/v1/accounts/{acct_id}"),
        Some(&token),
        None,
    )
    .await;
    assert_eq!(st_del, StatusCode::OK);

    let (st_list1, body_list1) =
        send_api(api_addr, Method::GET, "/v1/accounts", Some(&token), None).await;
    assert_eq!(st_list1, StatusCode::OK);
    let json_list1: serde_json::Value = serde_json::from_slice(&body_list1).unwrap();
    assert_eq!(json_list1["accounts"].as_array().unwrap().len(), 0);

    std::env::remove_var("EDGIER_TEST_NO_SPAWN");
    api_task.abort();
}

#[tokio::test]
async fn filter_lists_status_and_hot_reload_update() {
    let _env_guard = ENV_TEST_LOCK.lock().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let paths = EdgierPaths::from_root(dir.path().to_path_buf());
    let state = AppState::bootstrap(paths, 0, 0).unwrap();
    let token = state.auth_token.clone();

    let list_body: &'static [u8] = b"# test list\n||fresh-ad-network.example^\n";
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let srv_addr = listener.local_addr().unwrap();
    let srv_handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let svc = service_fn(move |_req: Request<hyper::body::Incoming>| async move {
                    Ok::<_, std::convert::Infallible>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header("Content-Type", "text/plain; charset=utf-8")
                            .body(Full::new(Bytes::from_static(list_body)))
                            .unwrap(),
                    )
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), svc)
                    .await;
            });
        }
    });

    let (api_addr, api_fut) = bind_api(Arc::clone(&state), SocketAddr::from(([127, 0, 0, 1], 0)))
        .await
        .unwrap();
    let api_task = tokio::spawn(api_fut);

    let overrides = edgier_core::protocol::BlocklistOverrides::default();
    assert!(state
        .filter_snapshot()
        .is_blocked_host("fresh-ad-network.example", &overrides)
        .is_none());

    let (st0, body0) = send_api(
        api_addr,
        Method::GET,
        "/v1/rules/lists/status",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(st0, StatusCode::OK);
    let json0: serde_json::Value = serde_json::from_slice(&body0).unwrap();
    assert_eq!(json0["lists"].as_array().unwrap().len(), 0);

    std::env::set_var(
        "EDGIER_TEST_LIST_SOURCES",
        serde_json::json!({
            "test-live.txt": format!("http://{srv_addr}/list.txt")
        })
        .to_string(),
    );

    let (st1, body1) = send_api(
        api_addr,
        Method::POST,
        "/v1/rules/lists/update",
        Some(&token),
        None,
    )
    .await;
    assert_eq!(st1, StatusCode::OK);
    let json1: serde_json::Value = serde_json::from_slice(&body1).unwrap();
    assert_eq!(json1["ok"], true);
    assert_eq!(json1["updated"].as_array().unwrap().len(), 1);
    assert_eq!(json1["lists"].as_array().unwrap().len(), 1);
    assert_eq!(json1["lists"][0]["name"], "test-live.txt");

    // Hot-reloaded filter immediately blocks the newly fetched host
    assert!(state
        .filter_snapshot()
        .is_blocked_host("fresh-ad-network.example", &overrides)
        .is_some());

    std::env::remove_var("EDGIER_TEST_LIST_SOURCES");
    api_task.abort();
    srv_handle.abort();
}

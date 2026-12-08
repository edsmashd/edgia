use edgier_core::api::bind_api;
use edgier_core::paths::{api_port_from_env, proxy_port_from_env, EdgierPaths};
use edgier_core::proxy::bind_proxy;
use edgier_core::state::AppState;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;
use tracing_subscriber::EnvFilter;

#[cfg(windows)]
fn elevate_shield_priority() {
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> *mut core::ffi::c_void;
        fn SetPriorityClass(h_process: *mut core::ffi::c_void, dw_priority_class: u32) -> i32;
    }
    // ABOVE_NORMAL_PRIORITY_CLASS = 0x00008000: prevents Task Scheduler (BelowNormal) or
    // heavy browser renderer tabs from starving the local proxy / Control API.
    const ABOVE_NORMAL_PRIORITY_CLASS: u32 = 0x0000_8000;
    unsafe {
        let _ = SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS);
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    #[cfg(windows)]
    elevate_shield_priority();
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let paths = EdgierPaths::resolve();
    let proxy_port = proxy_port_from_env();
    let api_port = api_port_from_env();

    let state = AppState::bootstrap(paths.clone(), proxy_port, api_port)?;

    let proxy_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), proxy_port);
    let api_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), api_port);

    let (bound_proxy, proxy_fut) = bind_proxy(Arc::clone(&state), proxy_addr).await?;
    let (bound_api, api_fut) = bind_api(Arc::clone(&state), api_addr).await?;

    tracing::info!(
        "edgier-shield started: data_dir={} proxy={} api={}",
        paths.root.display(),
        bound_proxy,
        bound_api
    );

    edgier_core::win_taskbar::spawn_taskbar_identity_watcher();
    let qos_handle = edgier_core::win_qos::spawn_qos_daemon(Arc::clone(&state));

    let mut warm_urls = Arc::clone(&*state.config.read().expect("config lock poisoned"))
        .startup_pinned_urls
        .clone();
    warm_urls.push("https://www.youtube.com/".to_string());
    edgier_core::proxy::spawn_preconnect_urls(warm_urls);

    let reaper_state = Arc::clone(&state);
    let reaper_handle = tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        loop {
            tick.tick().await;
            if reaper_state.vault.reap_if_expired() {
                tracing::info!("vault idle timeout reached; zeroized and locked");
                reaper_state.notify_stats();
            }
        }
    });

    let updater_handle = edgier_core::updater::spawn_update_scheduler(Arc::clone(&state));

    let proxy_handle = tokio::spawn(proxy_fut);
    let api_handle = tokio::spawn(api_fut);

    tokio::select! {
        _ = tokio::signal::ctrl_c() => {
            tracing::info!("Ctrl-C received, shutting down edgier-shield cleanly");
        }
        _ = proxy_handle => {
            tracing::warn!("proxy server task exited");
        }
        _ = api_handle => {
            tracing::warn!("API server task exited");
        }
    }

    reaper_handle.abort();
    updater_handle.abort();
    qos_handle.abort();
    state.vault.lock();
    Ok(())
}

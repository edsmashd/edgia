use crate::state::AppState;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VideoQosMode {
    Idle = 0,
    Playing = 1,
    Fullscreen = 2,
}

impl VideoQosMode {
    pub fn from_u8(v: u8) -> Self {
        match v {
            2 => Self::Fullscreen,
            1 => Self::Playing,
            _ => Self::Idle,
        }
    }

    pub fn parse_str(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "fullscreen" => Self::Fullscreen,
            "playing" => Self::Playing,
            _ => Self::Idle,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Playing => "playing",
            Self::Fullscreen => "fullscreen",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeProcessRole {
    Browser,
    Gpu,
    AudioService,
    NetworkService,
    MediaUtility,
    Renderer,
    Other,
}

/// Classifies an Edge process by its command line.
pub fn classify_edge_command_line(cmd: &str) -> EdgeProcessRole {
    let lower = cmd.to_ascii_lowercase();
    if !lower.contains("--type=") {
        return EdgeProcessRole::Browser;
    }
    if lower.contains("--type=gpu-process") {
        return EdgeProcessRole::Gpu;
    }
    if lower.contains("audio.mojom.audioservice") {
        return EdgeProcessRole::AudioService;
    }
    if lower.contains("network.mojom.networkservice") {
        return EdgeProcessRole::NetworkService;
    }
    if lower.contains("media.mojom.")
        || lower.contains("video_capture.mojom.")
        || lower.contains("cdm.mojom.")
        || lower.contains("media_foundation")
    {
        return EdgeProcessRole::MediaUtility;
    }
    if lower.contains("--type=renderer") {
        return EdgeProcessRole::Renderer;
    }
    EdgeProcessRole::Other
}

/// Returns true only for Edge processes belonging to Edgia's isolated profile.
pub fn is_edgier_profile_cmdline(cmd: &str) -> bool {
    let lower = cmd.to_ascii_lowercase();
    lower.contains("edgier\\profile") || lower.contains("edgier/profile")
}

/// Returns true when a dual-GPU system should route Chromium's GPU process to the discrete GPU:
/// - Plugged into AC power (desktop or docked laptop), OR
/// - Multiple monitors connected (external displays on hybrid laptops are typically wired to the dGPU,
///   avoiding cross-adapter 4K PCIe copies, 512 MB iGPU VRAM exhaustion, and iGPU VCN encoder deadlocks).
/// Unplugged single-screen laptops stay on the iGPU to preserve battery life; single-GPU systems treat
/// `--force_high_performance_gpu` as a harmless no-op.
pub fn should_prefer_high_performance_gpu(on_ac_power: bool, monitor_count: i32) -> bool {
    on_ac_power || monitor_count > 1
}

#[cfg(windows)]
pub fn detect_prefer_high_performance_gpu() -> bool {
    #[repr(C)]
    #[derive(Default)]
    struct SystemPowerStatus {
        ac_line_status: u8,
        battery_flag: u8,
        battery_life_percent: u8,
        system_status_flag: u8,
        battery_life_time: u32,
        battery_full_life_time: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetSystemPowerStatus(lp_system_power_status: *mut SystemPowerStatus) -> i32;
    }
    #[link(name = "user32")]
    extern "system" {
        fn GetSystemMetrics(n_index: i32) -> i32;
    }
    const SM_CMONITORS: i32 = 80;
    let mut sps = SystemPowerStatus::default();
    let on_ac = unsafe {
        if GetSystemPowerStatus(&mut sps) != 0 {
            // 1 = Online (AC), 255 = Unknown (desktop without battery)
            sps.ac_line_status != 0
        } else {
            true
        }
    };
    let monitors = unsafe { GetSystemMetrics(SM_CMONITORS) }.max(1);
    should_prefer_high_performance_gpu(on_ac, monitors)
}

#[cfg(not(windows))]
pub fn detect_prefer_high_performance_gpu() -> bool {
    false
}

/// Returns true when a high-priority real-time session (Google Meet or Fullscreen video) is active.
pub fn is_high_priority_session(state: &AppState) -> bool {
    state.meet_priority_active.load(Ordering::Relaxed)
        || VideoQosMode::from_u8(state.video_qos_mode.load(Ordering::Relaxed))
            == VideoQosMode::Fullscreen
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct QosSweepStats {
    pub inspected: usize,
    pub core_boosted: usize,
    pub renderers_boosted: usize,
    pub dormant_eco_throttled: usize,
    pub native_fullscreen_detected: bool,
    pub inferred_audio_active: bool,
    pub high_priority_active: bool,
    pub renderers_demoted: usize,
}

#[allow(dead_code)]
const MAX_HIGH_PRIORITY_RENDERERS: usize = 3;
const AUDIO_ACTIVE_HOLD: Duration = Duration::from_secs(6);
const MIN_CPU_DELTA_SAMPLE_WINDOW: Duration = Duration::from_millis(250);

/// Pure CPU-delta tracker used to identify active video-decoding renderers and OS-level
/// AudioService playback (including InPrivate windows without extension signals).
#[derive(Debug, Default)]
pub struct QosCpuTracker {
    last_sample_at: Option<Instant>,
    last_cpu_ticks: HashMap<u32, u64>,
    last_deltas: HashMap<u32, u64>,
    last_elapsed_100ns: u64,
    audio_hold_until: Option<Instant>,
    configured_core_pids: HashSet<u32>,
    unthrottled_renderer_pids: HashSet<u32>,
}

impl QosCpuTracker {
    /// Updates per-PID 100ns CPU deltas and returns `(elapsed_100ns, inferred_audio_active)`.
    /// Rapid back-to-back calls (`< 250ms`) reuse the previous delta window so burst triggers
    /// never skew CPU utilization estimates.
    pub fn update_samples(
        &mut self,
        now: Instant,
        current_ticks: &HashMap<u32, u64>,
        audio_pids: &[u32],
    ) -> (u64, bool) {
        let mut audio_busy = false;

        if let Some(prev_at) = self.last_sample_at {
            let elapsed = now.saturating_duration_since(prev_at);
            if elapsed >= MIN_CPU_DELTA_SAMPLE_WINDOW {
                let elapsed_100ns = (elapsed.as_nanos() / 100).max(1) as u64;
                let mut deltas = HashMap::with_capacity(current_ticks.len());
                for (&pid, &ticks) in current_ticks {
                    let delta = self
                        .last_cpu_ticks
                        .get(&pid)
                        .map(|&prev| ticks.saturating_sub(prev))
                        .unwrap_or(0);
                    deltas.insert(pid, delta);
                }
                for &apid in audio_pids {
                    let d = deltas.get(&apid).copied().unwrap_or(0);
                    // >= 1.5% of a single core in AudioService indicates active media audio mixing.
                    if d.saturating_mul(1000) >= elapsed_100ns.saturating_mul(15) {
                        audio_busy = true;
                        break;
                    }
                }
                self.last_sample_at = Some(now);
                self.last_cpu_ticks = current_ticks.clone();
                self.last_deltas = deltas;
                self.last_elapsed_100ns = elapsed_100ns;
            } else {
                for &apid in audio_pids {
                    let d = self.last_deltas.get(&apid).copied().unwrap_or(0);
                    if self.last_elapsed_100ns > 0
                        && d.saturating_mul(1000) >= self.last_elapsed_100ns.saturating_mul(15)
                    {
                        audio_busy = true;
                        break;
                    }
                }
            }
        } else {
            self.last_sample_at = Some(now);
            self.last_cpu_ticks = current_ticks.clone();
            self.last_deltas.clear();
            self.last_elapsed_100ns = 0;
        }

        if audio_busy {
            self.audio_hold_until = Some(now + AUDIO_ACTIVE_HOLD);
        }
        let inferred_audio_active = self
            .audio_hold_until
            .map(|until| now < until)
            .unwrap_or(false);
        (self.last_elapsed_100ns, inferred_audio_active)
    }

    pub fn delta_for(&self, pid: u32) -> u64 {
        self.last_deltas.get(&pid).copied().unwrap_or(0)
    }
}

/// Selects up to `max_count` active video-decoding renderer PIDs to promote to HIGH_PRIORITY_CLASS.
///
/// Safety guarantees (100% hardware-agnostic):
/// - Requires active decoding/compositing (`>= 2.0%` of a single core), which also rescues
///   unfocused multi-monitor video tabs that Chromium demoted to `IDLE_PRIORITY_CLASS`.
/// - Caps any single runaway renderer burning `>= 50%` of total machine CPU out of `HIGH`
///   priority so a frozen JS infinite loop can never starve the OS desktop/input.
pub fn select_high_priority_renderers(
    renderer_deltas: &[(u32, u64)],
    elapsed_100ns: u64,
    logical_cpus: usize,
    max_count: usize,
) -> (HashSet<u32>, HashSet<u32>) {
    let mut high_pids = HashSet::new();
    let mut runaway_pids = HashSet::new();
    if elapsed_100ns == 0 || max_count == 0 {
        return (high_pids, runaway_pids);
    }

    let min_active_ticks = elapsed_100ns.saturating_mul(20) / 1000; // 2.0% of 1 core
    let machine_capacity = elapsed_100ns.saturating_mul(logical_cpus.max(1) as u64);

    let mut eligible: Vec<(u32, u64)> = Vec::new();
    for &(pid, delta) in renderer_deltas {
        if delta < min_active_ticks {
            continue;
        }
        if delta.saturating_mul(2) >= machine_capacity {
            runaway_pids.insert(pid);
            continue;
        }
        eligible.push((pid, delta));
    }

    eligible.sort_by(|a, b| b.1.cmp(&a.1));
    for (pid, _) in eligible.into_iter().take(max_count) {
        high_pids.insert(pid);
    }
    (high_pids, runaway_pids)
}

fn global_cpu_tracker() -> &'static Mutex<QosCpuTracker> {
    static TRACKER: OnceLock<Mutex<QosCpuTracker>> = OnceLock::new();
    TRACKER.get_or_init(|| Mutex::new(QosCpuTracker::default()))
}

/// Spawns the lightweight native Win32 QoS daemon (zero PowerShell / zero WMI).
/// Maintains `#1` CPU priority (`HIGH_PRIORITY_CLASS` + 1ms timer lock + normal memory priority)
/// for the active video pipeline while playback or Meet is running, and drops cleanly back to
/// `AboveNormal`/`Normal` when idle.
pub fn spawn_qos_daemon(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let is_test_sandbox = std::env::var_os("EDGIER_DATA_DIR").is_some();
        if is_test_sandbox {
            return;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        loop {
            let meet = state.meet_priority_active.load(Ordering::Relaxed);
            let mode = VideoQosMode::from_u8(state.video_qos_mode.load(Ordering::Relaxed));
            let stats = tokio::task::spawn_blocking(move || apply_edgier_qos_sweep(meet, mode))
                .await
                .unwrap_or_default();
            let sleep_secs = if stats.high_priority_active || meet || mode != VideoQosMode::Idle {
                2
            } else {
                5
            };
            tokio::time::sleep(Duration::from_secs(sleep_secs)).await;
        }
    })
}

/// Triggers an immediate one-shot native Win32 QoS sweep (called on Meet/Video state transitions).
pub fn trigger_qos_sweep_async(state: &AppState) {
    if cfg!(test) || std::env::var_os("EDGIER_DATA_DIR").is_some() {
        return;
    }
    let meet = state.meet_priority_active.load(Ordering::Relaxed);
    let mode = VideoQosMode::from_u8(state.video_qos_mode.load(Ordering::Relaxed));
    tokio::task::spawn_blocking(move || {
        let _ = apply_edgier_qos_sweep(meet, mode);
    });
}

#[cfg(windows)]
pub fn apply_edgier_qos_sweep(meet_active: bool, video_mode: VideoQosMode) -> QosSweepStats {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_SET_INFORMATION: u32 = 0x0200;
    const HIGH_PRIORITY_CLASS: u32 = 0x0000_0080;
    const ABOVE_NORMAL_PRIORITY_CLASS: u32 = 0x0000_8000;
    const NORMAL_PRIORITY_CLASS: u32 = 0x0000_0020;
    const PROCESS_MEMORY_PRIORITY: i32 = 0;
    const MEMORY_PRIORITY_NORMAL: u32 = 5;
    const PROCESS_POWER_THROTTLING: i32 = 4;
    const PROCESS_POWER_THROTTLING_CURRENT_VERSION: u32 = 1;
    const PROCESS_POWER_THROTTLING_EXECUTION_SPEED: u32 = 0x1;
    const PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION: u32 = 0x4;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    const MONITOR_DEFAULTTONEAREST: u32 = 2;

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    #[repr(C)]
    struct ProcessPowerThrottlingState {
        version: u32,
        control_mask: u32,
        state_mask: u32,
    }

    #[repr(C)]
    struct MemoryPriorityInformation {
        memory_priority: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct FileTime {
        dw_low_date_time: u32,
        dw_high_date_time: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct MonitorInfo {
        cb_size: u32,
        rc_monitor: Rect,
        rc_work: Rect,
        dw_flags: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> isize;
        fn Process32FirstW(h_snapshot: isize, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: isize, lppe: *mut ProcessEntry32W) -> i32;
        fn OpenProcess(dwDesiredAccess: u32, bInheritHandle: i32, dwProcessId: u32) -> isize;
        fn GetCurrentProcess() -> isize;
        fn CloseHandle(hObject: isize) -> i32;
        fn GetPriorityClass(h_process: isize) -> u32;
        fn SetPriorityClass(h_process: isize, dw_priority_class: u32) -> i32;
        fn SetProcessPriorityBoost(h_process: isize, b_disable_priority_boost: i32) -> i32;
        fn GetProcessTimes(
            h_process: isize,
            lp_creation_time: *mut FileTime,
            lp_exit_time: *mut FileTime,
            lp_kernel_time: *mut FileTime,
            lp_user_time: *mut FileTime,
        ) -> i32;
        fn SetProcessInformation(
            h_process: isize,
            process_information_class: i32,
            process_information: *const c_void,
            process_information_size: u32,
        ) -> i32;
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            ProcessHandle: isize,
            ProcessInformationClass: u32,
            ProcessInformation: *mut c_void,
            ProcessInformationLength: u32,
            ReturnLength: *mut u32,
        ) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> isize;
        fn GetWindowThreadProcessId(hwnd: isize, lpdwProcessId: *mut u32) -> u32;
        fn GetWindowRect(hwnd: isize, lp_rect: *mut Rect) -> i32;
        fn MonitorFromWindow(hwnd: isize, dw_flags: u32) -> isize;
        fn GetMonitorInfoW(h_monitor: isize, lpmi: *mut MonitorInfo) -> i32;
    }

    unsafe fn query_process_cmdline(handle: isize) -> Option<String> {
        let mut buf = vec![0u8; 8192];
        let mut ret_len: u32 = 0;
        let status = NtQueryInformationProcess(
            handle,
            PROCESS_COMMAND_LINE_INFORMATION,
            buf.as_mut_ptr() as *mut c_void,
            buf.len() as u32,
            &mut ret_len,
        );
        if status < 0 {
            return None;
        }
        if buf.len() < size_of::<UnicodeString>() {
            return None;
        }
        let us = &*(buf.as_ptr() as *const UnicodeString);
        if us.buffer.is_null() || us.length == 0 {
            return None;
        }
        let u16_len = (us.length / 2) as usize;
        let slice = std::slice::from_raw_parts(us.buffer, u16_len);
        Some(String::from_utf16_lossy(slice))
    }

    unsafe fn query_process_cpu_ticks(handle: isize) -> Option<u64> {
        let mut creation = FileTime::default();
        let mut exit = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        if GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) == 0 {
            return None;
        }
        let k = ((kernel.dw_high_date_time as u64) << 32) | (kernel.dw_low_date_time as u64);
        let u = ((user.dw_high_date_time as u64) << 32) | (user.dw_low_date_time as u64);
        Some(k.saturating_add(u))
    }

    unsafe fn set_eco_qos(handle: isize, control_mask: u32, state_mask: u32) -> bool {
        let state = ProcessPowerThrottlingState {
            version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            control_mask,
            state_mask,
        };
        SetProcessInformation(
            handle,
            PROCESS_POWER_THROTTLING,
            &state as *const ProcessPowerThrottlingState as *const c_void,
            size_of::<ProcessPowerThrottlingState>() as u32,
        ) != 0
    }

    /// Disables both EcoQoS speed throttling AND Windows 11's 15.6ms timer-resolution
    /// throttling for unfocused/secondary-monitor video windows (falls back cleanly on Win10).
    unsafe fn disable_throttling_and_timer_cap(handle: isize) {
        let full_mask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED
            | PROCESS_POWER_THROTTLING_IGNORE_TIMER_RESOLUTION;
        if !set_eco_qos(handle, full_mask, 0) {
            let _ = set_eco_qos(handle, PROCESS_POWER_THROTTLING_EXECUTION_SPEED, 0);
        }
        let mem = MemoryPriorityInformation {
            memory_priority: MEMORY_PRIORITY_NORMAL,
        };
        let _ = SetProcessInformation(
            handle,
            PROCESS_MEMORY_PRIORITY,
            &mem as *const MemoryPriorityInformation as *const c_void,
            size_of::<MemoryPriorityInformation>() as u32,
        );
        let _ = SetProcessPriorityBoost(handle, 0);
    }

    unsafe fn detect_fullscreen_pid() -> Option<u32> {
        let hwnd = GetForegroundWindow();
        if hwnd == 0 {
            return None;
        }
        let mut rect: Rect = zeroed();
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return None;
        }
        let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if mon == 0 {
            return None;
        }
        let mut mi: MonitorInfo = zeroed();
        mi.cb_size = size_of::<MonitorInfo>() as u32;
        if GetMonitorInfoW(mon, &mut mi) == 0 {
            return None;
        }
        let covers_monitor = rect.left <= mi.rc_monitor.left
            && rect.top <= mi.rc_monitor.top
            && rect.right >= mi.rc_monitor.right
            && rect.bottom >= mi.rc_monitor.bottom;
        if !covers_monitor {
            return None;
        }
        let mut pid: u32 = 0;
        let _ = GetWindowThreadProcessId(hwnd, &mut pid);
        if pid > 0 { Some(pid) } else { None }
    }

    let mut stats = QosSweepStats::default();
    let invalid_handle: isize = -1;

    unsafe {
        let fs_pid = detect_fullscreen_pid();
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap == 0 || snap == invalid_handle {
            return stats;
        }

        let mut pe: ProcessEntry32W = zeroed();
        pe.dw_size = size_of::<ProcessEntry32W>() as u32;

        // First pass: collect all Edgia msedge.exe PIDs, roles, and CPU tick totals.
        let mut edgia_procs: Vec<(u32, EdgeProcessRole)> = Vec::new();
        let mut cpu_ticks: HashMap<u32, u64> = HashMap::new();
        let mut audio_pids: Vec<u32> = Vec::new();
        if Process32FirstW(snap, &mut pe) != 0 {
            loop {
                let end = pe
                    .sz_exe_file
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(pe.sz_exe_file.len());
                let exe_name = String::from_utf16_lossy(&pe.sz_exe_file[..end]);
                if exe_name.eq_ignore_ascii_case("msedge.exe") {
                    let h = OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION,
                        0,
                        pe.th32_process_id,
                    );
                    if h != 0 {
                        if let Some(cmd) = query_process_cmdline(h) {
                            if is_edgier_profile_cmdline(&cmd) {
                                let role = classify_edge_command_line(&cmd);
                                if fs_pid == Some(pe.th32_process_id) {
                                    stats.native_fullscreen_detected = true;
                                }
                                if role == EdgeProcessRole::AudioService {
                                    audio_pids.push(pe.th32_process_id);
                                }
                                if role == EdgeProcessRole::AudioService
                                    || role == EdgeProcessRole::Renderer
                                {
                                    if let Some(ticks) = query_process_cpu_ticks(h) {
                                        cpu_ticks.insert(pe.th32_process_id, ticks);
                                    }
                                }
                                edgia_procs.push((pe.th32_process_id, role));
                            }
                        }
                        let _ = CloseHandle(h);
                    }
                }
                if Process32NextW(snap, &mut pe) == 0 {
                    break;
                }
            }
        }
        let _ = CloseHandle(snap);

        let now = Instant::now();
        let (_elapsed_100ns, inferred_audio_active) = {
            let mut tracker = global_cpu_tracker()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            tracker.update_samples(now, &cpu_ticks, &audio_pids)
        };

        stats.inferred_audio_active = inferred_audio_active;
        let fullscreen_active =
            video_mode == VideoQosMode::Fullscreen || stats.native_fullscreen_detected;
        let playback_active = meet_active
            || fullscreen_active
            || video_mode == VideoQosMode::Playing
            || inferred_audio_active;
        stats.high_priority_active = playback_active;

        // NEVER use HIGH_PRIORITY_CLASS (13) for browser/proxy processes: Windows dwm.exe
        // runs at priority 13, so promoting 6-9 Edge/Shield processes to High fights the
        // desktop compositor and starves newly focused Normal (8) tabs.
        // Instead keep the lean real-time media core cleanly at ABOVE_NORMAL (10) (strictly
        // below dwm.exe, strictly above Normal/BelowNormal background workloads) and let
        // Chromium's own native foreground/audible scheduler manage Renderer priorities.
        let core_target_prio = ABOVE_NORMAL_PRIORITY_CLASS;

        let live_pids: HashSet<u32> = edgia_procs.iter().map(|(pid, _)| *pid).collect();
        let (prev_core_configured, prev_unthrottled_renderers) = {
            let mut tracker = global_cpu_tracker()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            tracker.configured_core_pids.retain(|pid| live_pids.contains(pid));
            tracker.unthrottled_renderer_pids.retain(|pid| live_pids.contains(pid));
            (
                tracker.configured_core_pids.clone(),
                tracker.unthrottled_renderer_pids.clone(),
            )
        };
        let mut next_core_configured = prev_core_configured;
        let mut next_unthrottled_renderers = prev_unthrottled_renderers;

        // Keep edgier-shield.exe itself at AboveNormal + unthrottled (only apply once).
        let self_handle = GetCurrentProcess();
        let self_pid = std::process::id();
        if GetPriorityClass(self_handle) != core_target_prio {
            let _ = SetPriorityClass(self_handle, core_target_prio);
        }
        if !next_core_configured.contains(&self_pid) {
            disable_throttling_and_timer_cap(self_handle);
            next_core_configured.insert(self_pid);
        }

        for (pid, role) in edgia_procs {
            stats.inspected += 1;
            match role {
                EdgeProcessRole::Browser
                | EdgeProcessRole::Gpu
                | EdgeProcessRole::AudioService
                | EdgeProcessRole::NetworkService
                | EdgeProcessRole::MediaUtility => {
                    let needs_config = !next_core_configured.contains(&pid);
                    let h = OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION,
                        0,
                        pid,
                    );
                    if h == 0 {
                        continue;
                    }
                    if GetPriorityClass(h) != core_target_prio {
                        let _ = SetPriorityClass(h, core_target_prio);
                        disable_throttling_and_timer_cap(h);
                        next_core_configured.insert(pid);
                    } else if needs_config {
                        disable_throttling_and_timer_cap(h);
                        next_core_configured.insert(pid);
                    }
                    stats.core_boosted += 1;
                    let _ = CloseHandle(h);
                }
                EdgeProcessRole::Renderer => {
                    let was_unthrottled = next_unthrottled_renderers.contains(&pid);
                    let h = OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION,
                        0,
                        pid,
                    );
                    if h == 0 {
                        continue;
                    }
                    let cur_prio = GetPriorityClass(h);
                    // Keep core real-time media processes (Gpu, AudioService, NetworkService,
                    // MediaUtility/VideoCaptureService, Browser) strictly ABOVE renderers at
                    // ABOVE_NORMAL (10), even during Meet calls, so background tabs can never
                    // preempt GPU video decode/encode or camera/screen-share pipelines.
                    if cur_prio == HIGH_PRIORITY_CLASS || cur_prio == ABOVE_NORMAL_PRIORITY_CLASS {
                        let _ = SetPriorityClass(h, NORMAL_PRIORITY_CLASS);
                        stats.renderers_demoted += 1;
                    }
                    if playback_active && cur_prio != HIGH_PRIORITY_CLASS {
                        if !was_unthrottled {
                            disable_throttling_and_timer_cap(h);
                            next_unthrottled_renderers.insert(pid);
                        }
                        stats.renderers_boosted += 1;
                    } else if was_unthrottled {
                        let _ = set_eco_qos(h, 0, 0);
                        next_unthrottled_renderers.remove(&pid);
                    }
                    let _ = CloseHandle(h);
                }
                EdgeProcessRole::Other => {}
            }
        }

        {
            let mut tracker = global_cpu_tracker()
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            tracker.configured_core_pids = next_core_configured;
            tracker.unthrottled_renderer_pids = next_unthrottled_renderers;
        }
    }

    stats
}

#[cfg(not(windows))]
pub fn apply_edgier_qos_sweep(_meet_active: bool, _video_mode: VideoQosMode) -> QosSweepStats {
    QosSweepStats::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_edge_roles_accurately() {
        assert_eq!(
            classify_edge_command_line(r#""msedge.exe" --user-data-dir="C:\Edgier\profile""#),
            EdgeProcessRole::Browser
        );
        assert_eq!(
            classify_edge_command_line(r#""msedge.exe" --type=gpu-process --user-data-dir="C:\Edgier\profile""#),
            EdgeProcessRole::Gpu
        );
        assert_eq!(
            classify_edge_command_line(r#""msedge.exe" --type=utility --utility-sub-type=audio.mojom.AudioService"#),
            EdgeProcessRole::AudioService
        );
        assert_eq!(
            classify_edge_command_line(r#""msedge.exe" --type=utility --utility-sub-type=network.mojom.NetworkService"#),
            EdgeProcessRole::NetworkService
        );
        assert_eq!(
            classify_edge_command_line(r#""msedge.exe" --type=utility --utility-sub-type=video_capture.mojom.VideoCaptureService"#),
            EdgeProcessRole::MediaUtility
        );
        assert_eq!(
            classify_edge_command_line(r#""msedge.exe" --type=utility --utility-sub-type=media.mojom.MediaFoundationService"#),
            EdgeProcessRole::MediaUtility
        );
        assert_eq!(
            classify_edge_command_line(r#""msedge.exe" --type=renderer --lang=en-US"#),
            EdgeProcessRole::Renderer
        );
    }

    #[test]
    fn filters_strictly_to_edgier_profile() {
        assert!(is_edgier_profile_cmdline(r#"msedge.exe --user-data-dir="D:\TestData\Edgier\profile""#));
        assert!(!is_edgier_profile_cmdline(r#"msedge.exe --user-data-dir="D:\TestData\Microsoft\Edge\User Data""#));
    }

    #[test]
    fn selects_active_video_renderers_and_guards_against_runaway_js() {
        let elapsed_2s = 20_000_000u64; // 2.0s in 100ns ticks
        let samples = vec![
            (101, 100_000),       // 0.5% of 1 core -> idle, ignore
            (102, 2_000_000),     // 10% of 1 core -> active video tab #2
            (103, 5_000_000),     // 25% of 1 core -> active video tab #1
            (104, 1_000_000),     // 5% of 1 core -> active video tab #3
            (105, 600_000),       // 3% of 1 core -> 4th active, exceeds max_count=3
            (106, 100_000_000),   // 500% of 1 core on 8-core box (62.5% machine) -> runaway guard!
        ];
        let (high, runaway) = select_high_priority_renderers(&samples, elapsed_2s, 8, 3);
        assert!(high.contains(&103));
        assert!(high.contains(&102));
        assert!(high.contains(&104));
        assert!(!high.contains(&101));
        assert!(!high.contains(&105));
        assert!(!high.contains(&106));
        assert!(runaway.contains(&106));
    }

    #[test]
    fn infers_audio_playback_with_hysteresis_and_expires_cleanly() {
        let mut tracker = QosCpuTracker::default();
        let t0 = Instant::now();

        let mut s0 = HashMap::new();
        s0.insert(500, 10_000_000);
        let (e0, a0) = tracker.update_samples(t0, &s0, &[500]);
        assert_eq!(e0, 0);
        assert!(!a0);

        // 2s later: AudioService burned 0.10s (5% of 1 core) -> playback inferred!
        let mut s1 = HashMap::new();
        s1.insert(500, 11_000_000);
        let (e1, a1) = tracker.update_samples(t0 + Duration::from_secs(2), &s1, &[500]);
        assert!(e1 > 0);
        assert!(a1);

        // 3s later (still within 6s hold): AudioService silent -> still held briefly
        let (_, a2) = tracker.update_samples(t0 + Duration::from_secs(5), &s1, &[500]);
        assert!(a2);

        // 7s after active burst: hold expired -> drops back to idle
        let (_, a3) = tracker.update_samples(t0 + Duration::from_secs(9), &s1, &[500]);
        assert!(!a3);
    }

    #[test]
    fn gpu_preference_enables_dgpu_when_plugged_in_or_multi_monitor() {
        assert!(should_prefer_high_performance_gpu(true, 1));
        assert!(should_prefer_high_performance_gpu(true, 3));
        assert!(should_prefer_high_performance_gpu(false, 2));
        // Unplugged single-screen laptop preserves battery on iGPU
        assert!(!should_prefer_high_performance_gpu(false, 1));
    }
}

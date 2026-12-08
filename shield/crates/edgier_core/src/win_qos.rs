use crate::state::AppState;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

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
}

/// Spawns the lightweight native Win32 QoS daemon (zero PowerShell / zero WMI).
/// Every 5 seconds it heals Edge process priorities & Windows 11 EcoQoS flags so Chromium's
/// `ChildProcessLauncher` or GPU process restarts can never drop core media services to Normal.
pub fn spawn_qos_daemon(state: Arc<AppState>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let is_test_sandbox = std::env::var_os("EDGIER_DATA_DIR").is_some();
        if is_test_sandbox {
            return;
        }
        // Run an initial sweep quickly after boot, then maintain every 5 seconds.
        tokio::time::sleep(Duration::from_secs(2)).await;
        let mut tick = tokio::time::interval(Duration::from_secs(5));
        loop {
            tick.tick().await;
            let meet = state.meet_priority_active.load(Ordering::Relaxed);
            let mode = VideoQosMode::from_u8(state.video_qos_mode.load(Ordering::Relaxed));
            let _ = tokio::task::spawn_blocking(move || apply_edgier_qos_sweep(meet, mode)).await;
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
    const ABOVE_NORMAL_PRIORITY_CLASS: u32 = 0x0000_8000;
    const NORMAL_PRIORITY_CLASS: u32 = 0x0000_0020;
    const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
    const IDLE_PRIORITY_CLASS: u32 = 0x0000_0040;
    const PROCESS_POWER_THROTTLING: i32 = 4;
    const PROCESS_POWER_THROTTLING_CURRENT_VERSION: u32 = 1;
    const PROCESS_POWER_THROTTLING_EXECUTION_SPEED: u32 = 0x1;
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
        fn CloseHandle(hObject: isize) -> i32;
        fn GetPriorityClass(h_process: isize) -> u32;
        fn SetPriorityClass(h_process: isize, dw_priority_class: u32) -> i32;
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

    unsafe fn set_eco_qos(handle: isize, control_mask: u32, state_mask: u32) {
        let state = ProcessPowerThrottlingState {
            version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
            control_mask,
            state_mask,
        };
        let _ = SetProcessInformation(
            handle,
            PROCESS_POWER_THROTTLING,
            &state as *const ProcessPowerThrottlingState as *const c_void,
            size_of::<ProcessPowerThrottlingState>() as u32,
        );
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

        // First pass: collect all Edgia msedge.exe PIDs and their roles.
        let mut edgia_procs: Vec<(u32, EdgeProcessRole)> = Vec::new();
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

        let fullscreen_active =
            video_mode == VideoQosMode::Fullscreen || stats.native_fullscreen_detected;
        let playing_or_fs = fullscreen_active || video_mode == VideoQosMode::Playing;

        for (pid, role) in edgia_procs {
            stats.inspected += 1;
            let h = OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_INFORMATION,
                0,
                pid,
            );
            if h == 0 {
                continue;
            }
            match role {
                EdgeProcessRole::Browser
                | EdgeProcessRole::Gpu
                | EdgeProcessRole::AudioService
                | EdgeProcessRole::NetworkService => {
                    // Permanently protect Edgia's browser shell, GPU decoder/compositor, audio,
                    // and network stack at AboveNormal + EcoQoS OFF (immune to background CPU load).
                    if GetPriorityClass(h) != ABOVE_NORMAL_PRIORITY_CLASS {
                        let _ = SetPriorityClass(h, ABOVE_NORMAL_PRIORITY_CLASS);
                    }
                    set_eco_qos(h, PROCESS_POWER_THROTTLING_EXECUTION_SPEED, 0);
                    stats.core_boosted += 1;
                }
                EdgeProcessRole::Renderer => {
                    let cur_prio = GetPriorityClass(h);
                    if meet_active {
                        if cur_prio != ABOVE_NORMAL_PRIORITY_CLASS {
                            let _ = SetPriorityClass(h, ABOVE_NORMAL_PRIORITY_CLASS);
                        }
                        set_eco_qos(h, PROCESS_POWER_THROTTLING_EXECUTION_SPEED, 0);
                        stats.renderers_boosted += 1;
                    } else if fullscreen_active {
                        // In fullscreen video: Chromium already marks dormant background tabs at
                        // IDLE or BELOW_NORMAL priority; put those into Windows 11 EcoQoS ON so
                        // P-cores and thermal headroom stay dedicated to the fullscreen video!
                        if cur_prio == IDLE_PRIORITY_CLASS || cur_prio == BELOW_NORMAL_PRIORITY_CLASS {
                            set_eco_qos(
                                h,
                                PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
                                PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
                            );
                            stats.dormant_eco_throttled += 1;
                        } else {
                            set_eco_qos(h, PROCESS_POWER_THROTTLING_EXECUTION_SPEED, 0);
                            stats.renderers_boosted += 1;
                        }
                    } else if playing_or_fs {
                        // Active windowed video: ensure foreground renderer is not EcoQoS-throttled.
                        if cur_prio == NORMAL_PRIORITY_CLASS || cur_prio == ABOVE_NORMAL_PRIORITY_CLASS {
                            set_eco_qos(h, PROCESS_POWER_THROTTLING_EXECUTION_SPEED, 0);
                        }
                    } else {
                        // Idle: return renderer EcoQoS control back to Windows/Chromium defaults.
                        if cur_prio == ABOVE_NORMAL_PRIORITY_CLASS {
                            let _ = SetPriorityClass(h, NORMAL_PRIORITY_CLASS);
                        }
                        set_eco_qos(h, 0, 0);
                    }
                }
                EdgeProcessRole::Other => {}
            }
            let _ = CloseHandle(h);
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
            classify_edge_command_line(r#""msedge.exe" --type=renderer --lang=en-US"#),
            EdgeProcessRole::Renderer
        );
    }

    #[test]
    fn filters_strictly_to_edgier_profile() {
        assert!(is_edgier_profile_cmdline(r#"msedge.exe --user-data-dir="C:\Profiles\x\AppData\Local\Edgier\profile""#));
        assert!(!is_edgier_profile_cmdline(r#"msedge.exe --user-data-dir="C:\Profiles\x\AppData\Local\Microsoft\Edge\User Data""#));
    }
}

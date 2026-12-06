use std::path::{Path, PathBuf};

pub fn build_relaunch_command(launcher_exe: &Path) -> String {
    format!("\"{}\"", launcher_exe.display())
}

pub fn find_launcher_assets() -> (Option<PathBuf>, Option<PathBuf>) {
    let Ok(exe) = std::env::current_exe() else {
        return (None, None);
    };
    let launcher_exe = exe
        .parent()
        .map(|d| d.join(if cfg!(windows) { "edgier-launcher.exe" } else { "edgier-launcher" }))
        .filter(|p| p.is_file());

    let mut ico_path = None;
    for ancestor in exe.ancestors() {
        let candidate = ancestor.join("launcher").join("edgier.ico");
        if candidate.is_file() {
            ico_path = Some(candidate);
            break;
        }
    }
    (launcher_exe, ico_path)
}

#[cfg(windows)]
pub fn current_desktop_name() -> Option<String> {
    win32_impl::current_desktop_name()
}

#[cfg(not(windows))]
pub fn current_desktop_name() -> Option<String> {
    None
}

#[cfg(windows)]
pub fn spawn_taskbar_identity_watcher() {
    let is_isolated_test = std::env::var("EDGIER_DATA_DIR")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if is_isolated_test {
        return;
    }

    crate::win_tray::spawn_tray_icon();

    std::thread::Builder::new()
        .name("edgier-taskbar-stamper".to_string())
        .spawn(move || {
            win32_impl::run_watcher_loop();
        })
        .ok();
}

#[cfg(not(windows))]
pub fn spawn_taskbar_identity_watcher() {}

#[cfg(windows)]
mod win32_impl {
    use super::{build_relaunch_command, find_launcher_assets};
    use std::collections::{HashMap, HashSet};
    use std::ffi::c_void;
    use std::path::Path;
    use std::ptr::null_mut;
    use std::time::Duration;

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    const WM_SETICON: u32 = 0x0080;
    const ICON_SMALL: usize = 0;
    const ICON_BIG: usize = 1;
    const IMAGE_ICON: u32 = 1;
    const LR_LOADFROMFILE: u32 = 0x00000010;
    const SMTO_ABORTIFHUNG: u32 = 0x0002;
    const VT_LPWSTR: u16 = 31;

    #[repr(C)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C)]
    struct PropertyKey {
        fmtid: Guid,
        pid: u32,
    }

    const FMTID_APP_USER_MODEL: Guid = Guid {
        data1: 0x9F4C2855,
        data2: 0x9F79,
        data3: 0x4B39,
        data4: [0xA8, 0xD0, 0xE1, 0xD4, 0x2D, 0xE1, 0xD5, 0xF3],
    };

    const PKEY_RELAUNCH_COMMAND: PropertyKey = PropertyKey {
        fmtid: FMTID_APP_USER_MODEL,
        pid: 2,
    };
    const PKEY_RELAUNCH_ICON: PropertyKey = PropertyKey {
        fmtid: FMTID_APP_USER_MODEL,
        pid: 3,
    };
    const PKEY_RELAUNCH_DISPLAY_NAME: PropertyKey = PropertyKey {
        fmtid: FMTID_APP_USER_MODEL,
        pid: 4,
    };
    const PKEY_APP_ID: PropertyKey = PropertyKey {
        fmtid: FMTID_APP_USER_MODEL,
        pid: 5,
    };

    const IID_IPROPERTY_STORE: Guid = Guid {
        data1: 0x886D8EEB,
        data2: 0x8CF2,
        data3: 0x4446,
        data4: [0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99],
    };

    #[repr(C)]
    struct PropVariant {
        vt: u16,
        reserved1: u16,
        reserved2: u16,
        reserved3: u16,
        val: usize,
        extra: usize,
    }

    #[repr(C)]
    struct IPropertyStoreVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        get_count: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        get_at: unsafe extern "system" fn(*mut c_void, u32, *mut PropertyKey) -> i32,
        get_value: unsafe extern "system" fn(*mut c_void, *const PropertyKey, *mut PropVariant) -> i32,
        set_value: unsafe extern "system" fn(*mut c_void, *const PropertyKey, *const PropVariant) -> i32,
        commit: unsafe extern "system" fn(*mut c_void) -> i32,
    }

    #[repr(C)]
    struct IPropertyStore {
        vtbl: *const IPropertyStoreVtbl,
    }

    #[repr(C)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
        fn OpenProcess(dwDesiredAccess: u32, bInheritHandle: i32, dwProcessId: u32) -> isize;
        fn CloseHandle(hObject: isize) -> i32;
        fn QueryFullProcessImageNameW(
            hProcess: isize,
            dwFlags: u32,
            lpExeName: *mut u16,
            lpdwSize: *mut u32,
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
        fn EnumWindows(lpEnumFunc: unsafe extern "system" fn(isize, isize) -> i32, lParam: isize) -> i32;
        fn IsWindowVisible(hwnd: isize) -> i32;
        fn GetClassNameW(hwnd: isize, lpClassName: *mut u16, nMaxCount: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: isize, lpdwProcessId: *mut u32) -> u32;
        fn GetThreadDesktop(dwThreadId: u32) -> isize;
        fn GetUserObjectInformationW(
            hObj: isize,
            nIndex: i32,
            pvInfo: *mut c_void,
            nLength: u32,
            lpnLengthNeeded: *mut u32,
        ) -> i32;
        fn LoadImageW(
            hInst: *mut c_void,
            name: *const u16,
            r#type: u32,
            cx: i32,
            cy: i32,
            fuLoad: u32,
        ) -> isize;
        fn SendMessageTimeoutW(
            hwnd: isize,
            msg: u32,
            wParam: usize,
            lParam: isize,
            fuFlags: u32,
            uTimeout: u32,
            lpdwResult: *mut usize,
        ) -> isize;
        fn GetAsyncKeyState(vKey: i32) -> i16;
    }

    const VK_LBUTTON: i32 = 0x01;

    fn is_left_mouse_button_down() -> bool {
        unsafe { (GetAsyncKeyState(VK_LBUTTON) as u16 & 0x8000) != 0 }
    }

    const UOI_NAME: i32 = 2;

    pub fn current_desktop_name() -> Option<String> {
        unsafe {
            let desktop = GetThreadDesktop(GetCurrentThreadId());
            if desktop == 0 {
                return None;
            }
            let mut buf = [0u16; 128];
            let mut needed: u32 = 0;
            let ok = GetUserObjectInformationW(
                desktop,
                UOI_NAME,
                buf.as_mut_ptr() as *mut c_void,
                (buf.len() * std::mem::size_of::<u16>()) as u32,
                &mut needed as *mut u32,
            );
            if ok == 0 {
                return None;
            }
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            let name = String::from_utf16_lossy(&buf[..len]);
            if name.is_empty() {
                None
            } else {
                Some(name)
            }
        }
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHGetPropertyStoreForWindow(
            hwnd: isize,
            riid: *const Guid,
            ppv: *mut *mut c_void,
        ) -> i32;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pvReserved: *mut c_void, dwCoInit: u32) -> i32;
        fn CoTaskMemAlloc(cb: usize) -> *mut c_void;
        fn PropVariantClear(pvar: *mut PropVariant) -> i32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        let mut w: Vec<u16> = s.encode_utf16().collect();
        w.push(0);
        w
    }

    unsafe fn get_prop_str(store: *mut IPropertyStore, key: &PropertyKey) -> Option<String> {
        let mut pv = PropVariant {
            vt: 0,
            reserved1: 0,
            reserved2: 0,
            reserved3: 0,
            val: 0,
            extra: 0,
        };
        let vtbl = &*(*store).vtbl;
        let hr = (vtbl.get_value)(store as *mut c_void, key as *const PropertyKey, &mut pv as *mut PropVariant);
        if hr < 0 {
            return None;
        }
        let out = if pv.vt == VT_LPWSTR && pv.val != 0 {
            let ptr = pv.val as *const u16;
            let mut len = 0usize;
            while *ptr.add(len) != 0 {
                len += 1;
            }
            Some(String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len)))
        } else {
            None
        };
        let _ = PropVariantClear(&mut pv as *mut PropVariant);
        out
    }

    unsafe fn set_prop_str(store: *mut IPropertyStore, key: &PropertyKey, val: &str) -> bool {
        let wide = to_wide(val);
        let byte_len = wide.len() * std::mem::size_of::<u16>();
        let ptr = CoTaskMemAlloc(byte_len) as *mut u16;
        if ptr.is_null() {
            return false;
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), ptr, wide.len());
        let mut pv = PropVariant {
            vt: VT_LPWSTR,
            reserved1: 0,
            reserved2: 0,
            reserved3: 0,
            val: ptr as usize,
            extra: 0,
        };
        let vtbl = &*(*store).vtbl;
        let hr = (vtbl.set_value)(store as *mut c_void, key as *const PropertyKey, &pv as *const PropVariant);
        let _ = PropVariantClear(&mut pv as *mut PropVariant);
        hr >= 0
    }

    unsafe extern "system" fn enum_cb(hwnd: isize, lparam: isize) -> i32 {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut class_buf = [0u16; 64];
        let len = GetClassNameW(hwnd, class_buf.as_mut_ptr(), class_buf.len() as i32);
        if len <= 0 {
            return 1;
        }
        let cls = String::from_utf16_lossy(&class_buf[..len as usize]);
        if cls != "Chrome_WidgetWin_1" {
            return 1;
        }
        let mut pid: u32 = 0;
        let _ = GetWindowThreadProcessId(hwnd, &mut pid as *mut u32);
        if pid != 0 {
            let list = &mut *(lparam as *mut Vec<(isize, u32)>);
            list.push((hwnd, pid));
        }
        1
    }

    fn is_edgier_browser_pid_native(pid: u32) -> bool {
        const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC0000004u32 as i32;
        const STATUS_BUFFER_TOO_SMALL: i32 = 0xC0000023u32 as i32;
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle == 0 {
                return false;
            }
            let mut is_edgier = false;
            let mut img_buf = [0u16; 512];
            let mut img_len = img_buf.len() as u32;
            if QueryFullProcessImageNameW(handle, 0, img_buf.as_mut_ptr(), &mut img_len) != 0
                && img_len > 0
            {
                let exe = String::from_utf16_lossy(&img_buf[..img_len as usize]).to_ascii_lowercase();
                if exe.ends_with("\\msedge.exe") {
                    let mut needed: u32 = 0;
                    let probe_status = NtQueryInformationProcess(
                        handle,
                        PROCESS_COMMAND_LINE_INFORMATION,
                        null_mut(),
                        0,
                        &mut needed,
                    );
                    let probe_ok = probe_status >= 0
                        || probe_status == STATUS_INFO_LENGTH_MISMATCH
                        || probe_status == STATUS_BUFFER_TOO_SMALL;
                    let alloc_bytes = needed as usize;
                    if probe_ok
                        && alloc_bytes >= std::mem::size_of::<UnicodeString>()
                        && alloc_bytes <= 65536
                    {
                        // 8-byte aligned backing allocation for UNICODE_STRING and its UTF-16 payload
                        let word_count = alloc_bytes.div_ceil(std::mem::size_of::<u64>());
                        let mut buf = vec![0u64; word_count];
                        let buf_cap_bytes = word_count * std::mem::size_of::<u64>();
                        let mut ret_len: u32 = 0;
                        let status = NtQueryInformationProcess(
                            handle,
                            PROCESS_COMMAND_LINE_INFORMATION,
                            buf.as_mut_ptr() as *mut c_void,
                            buf_cap_bytes as u32,
                            &mut ret_len,
                        );
                        if status >= 0 {
                            let us = &*(buf.as_ptr() as *const UnicodeString);
                            let byte_len = us.length as usize;
                            let ptr_addr = us.buffer as usize;
                            let buf_start = buf.as_ptr() as usize;
                            let buf_end = buf_start.saturating_add(buf_cap_bytes);
                            if !us.buffer.is_null()
                                && byte_len > 0
                                && byte_len % 2 == 0
                                && ptr_addr % std::mem::align_of::<u16>() == 0
                                && ptr_addr >= buf_start
                                && ptr_addr
                                    .checked_add(byte_len)
                                    .is_some_and(|end| end <= buf_end)
                            {
                                let char_count = byte_len / 2;
                                let slice = std::slice::from_raw_parts(us.buffer, char_count);
                                let cmd = String::from_utf16_lossy(slice).to_ascii_lowercase();
                                is_edgier = cmd.contains("edgier")
                                    && cmd.contains("profile")
                                    && !cmd.contains("--type=");
                            }
                        }
                    }
                }
            }
            let _ = CloseHandle(handle);
            is_edgier
        }
    }

    fn ensure_hwnd_stamped(
        hwnd: isize,
        pid: u32,
        relaunch_cmd: Option<&str>,
        icon_res: Option<&str>,
        hicon_big: isize,
        hicon_small: isize,
        icon_applied_hwnds: &mut HashSet<(isize, u32)>,
    ) {
        // Fast O(1) skip: never issue cross-process Shell COM / SendMessage RPC on already-stamped HWNDs
        if icon_applied_hwnds.contains(&(hwnd, pid)) {
            return;
        }
        unsafe {
            let mut raw_store: *mut c_void = null_mut();
            let hr = SHGetPropertyStoreForWindow(
                hwnd,
                &IID_IPROPERTY_STORE as *const Guid,
                &mut raw_store as *mut *mut c_void,
            );
            if hr < 0 || raw_store.is_null() {
                tracing::warn!("SHGetPropertyStoreForWindow failed for HWND {hwnd:#x} (pid={pid}): hr={hr:#x}");
                return;
            }
            let store = raw_store as *mut IPropertyStore;
            let vtbl = &*(*store).vtbl;

            let cur_id = get_prop_str(store, &PKEY_APP_ID);
            let cur_icon = get_prop_str(store, &PKEY_RELAUNCH_ICON);
            let cur_name = get_prop_str(store, &PKEY_RELAUNCH_DISPLAY_NAME);
            let props_match = cur_id.as_deref() == Some("Edgier.Browser")
                && cur_name.as_deref() == Some("Edgia")
                && match icon_res {
                    Some(expected) => cur_icon.as_deref() == Some(expected),
                    None => true,
                };
            if props_match && icon_applied_hwnds.contains(&(hwnd, pid)) {
                (vtbl.release)(store as *mut c_void);
                return;
            }

            let (ok, commit_hr) = if !props_match {
                let mut ok = set_prop_str(store, &PKEY_APP_ID, "Edgier.Browser");
                if let Some(cmd) = relaunch_cmd {
                    ok &= set_prop_str(store, &PKEY_RELAUNCH_COMMAND, cmd);
                }
                if let Some(ico) = icon_res {
                    ok &= set_prop_str(store, &PKEY_RELAUNCH_ICON, ico);
                }
                ok &= set_prop_str(store, &PKEY_RELAUNCH_DISPLAY_NAME, "Edgia");
                let commit_hr = (vtbl.commit)(store as *mut c_void);
                (ok, commit_hr)
            } else {
                (true, 0)
            };
            (vtbl.release)(store as *mut c_void);

            if hicon_big != 0 {
                let mut res: usize = 0;
                let _ = SendMessageTimeoutW(
                    hwnd,
                    WM_SETICON,
                    ICON_BIG,
                    hicon_big,
                    SMTO_ABORTIFHUNG,
                    200,
                    &mut res as *mut usize,
                );
            }
            if hicon_small != 0 {
                let mut res: usize = 0;
                let _ = SendMessageTimeoutW(
                    hwnd,
                    WM_SETICON,
                    ICON_SMALL,
                    hicon_small,
                    SMTO_ABORTIFHUNG,
                    200,
                    &mut res as *mut usize,
                );
            }
            icon_applied_hwnds.insert((hwnd, pid));

            if ok && commit_hr >= 0 {
                if !props_match {
                    tracing::info!(
                        "stamped Edgier taskbar identity on HWND {hwnd:#x} (pid={pid}, prev_id={:?})",
                        cur_id
                    );
                }
            } else {
                tracing::warn!(
                    "failed committing Edgier taskbar identity on HWND {hwnd:#x} (pid={pid}, ok={ok}, commit_hr={commit_hr:#x})"
                );
            }
        }
    }

    fn load_hicon(ico: &Path, size: i32) -> isize {
        let wide = to_wide(&ico.to_string_lossy());
        unsafe {
            LoadImageW(
                null_mut(),
                wide.as_ptr(),
                IMAGE_ICON,
                size,
                size,
                LR_LOADFROMFILE,
            )
        }
    }

    pub fn run_watcher_loop() {
        unsafe {
            let _ = CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED);
        }
        let (launcher_exe, ico_path) = find_launcher_assets();
        tracing::info!(
            "taskbar stamper active: launcher={:?} ico={:?}",
            launcher_exe,
            ico_path
        );
        let relaunch_cmd = launcher_exe.as_deref().map(build_relaunch_command);
        let icon_res = ico_path
            .as_deref()
            .map(|p| format!("{},0", p.display()));
        let hicon_big = ico_path.as_deref().map(|p| load_hicon(p, 32)).unwrap_or(0);
        let hicon_small = ico_path.as_deref().map(|p| load_hicon(p, 16)).unwrap_or(0);

        let mut pid_cache: HashMap<u32, bool> = HashMap::new();
        let mut icon_applied_hwnds: HashSet<(isize, u32)> = HashSet::new();
        let mut first_seen_hwnds: HashMap<isize, std::time::Instant> = HashMap::new();

        loop {
            // Never stamp or send WM_SETICON while the user is actively dragging a tab/window!
            // Cross-process SHGetPropertyStoreForWindow + SendMessageTimeoutW during WM_ENTERSIZEMOVE
            // stalls Edge's modal drag loop and causes severe tab tear-off lag.
            if is_left_mouse_button_down() {
                std::thread::sleep(Duration::from_millis(250));
                continue;
            }

            let mut candidates: Vec<(isize, u32)> = Vec::new();
            unsafe {
                let _ = EnumWindows(enum_cb, &mut candidates as *mut Vec<(isize, u32)> as isize);
            }

            let active_pids: HashSet<u32> = candidates.iter().map(|(_, p)| *p).collect();
            pid_cache.retain(|p, _| active_pids.contains(p));
            let active_hwnds: HashSet<(isize, u32)> = candidates.iter().copied().collect();
            icon_applied_hwnds.retain(|pair| active_hwnds.contains(pair));
            let active_hwnd_ids: HashSet<isize> = candidates.iter().map(|(h, _)| *h).collect();
            first_seen_hwnds.retain(|h, _| active_hwnd_ids.contains(h));

            for &(_, pid) in &candidates {
                pid_cache
                    .entry(pid)
                    .or_insert_with(|| is_edgier_browser_pid_native(pid));
            }

            let now = std::time::Instant::now();
            for (hwnd, pid) in candidates {
                if !pid_cache.get(&pid).copied().unwrap_or(false) {
                    continue;
                }
                if icon_applied_hwnds.contains(&(hwnd, pid)) {
                    continue;
                }
                // Let newly torn-out windows settle for 400ms before stamping taskbar identity
                let seen_at = *first_seen_hwnds.entry(hwnd).or_insert(now);
                if now.duration_since(seen_at) < Duration::from_millis(400) {
                    continue;
                }
                if is_left_mouse_button_down() {
                    break;
                }
                ensure_hwnd_stamped(
                    hwnd,
                    pid,
                    relaunch_cmd.as_deref(),
                    icon_res.as_deref(),
                    hicon_big,
                    hicon_small,
                    &mut icon_applied_hwnds,
                );
            }

            std::thread::sleep(Duration::from_millis(750));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{build_relaunch_command, current_desktop_name};
    use std::path::Path;

    #[test]
    fn relaunch_command_quotes_launcher_path() {
        let p = Path::new(r"C:\Program Files\Edgier\edgier-launcher.exe");
        assert_eq!(
            build_relaunch_command(p),
            r#""C:\Program Files\Edgier\edgier-launcher.exe""#
        );
    }

    #[cfg(windows)]
    #[test]
    fn current_desktop_name_is_non_empty_on_windows() {
        let name = current_desktop_name();
        assert!(matches!(name, Some(ref s) if !s.is_empty()));
    }
}

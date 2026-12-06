use std::collections::HashSet;

#[cfg(windows)]
pub fn stamp_edgier_windows_after_launch(before_hwnds: &HashSet<isize>) {
    win32_impl::stamp_edgier_windows_after_launch(before_hwnds);
}

#[cfg(not(windows))]
pub fn stamp_edgier_windows_after_launch(_before_hwnds: &HashSet<isize>) {}

#[cfg(windows)]
pub fn list_visible_chrome_hwnds() -> HashSet<isize> {
    win32_impl::list_visible_chrome_hwnds()
}

#[cfg(not(windows))]
pub fn list_visible_chrome_hwnds() -> HashSet<isize> {
    HashSet::new()
}

#[cfg(windows)]
pub fn has_visible_edgier_window() -> bool {
    win32_impl::has_visible_edgier_window()
}

#[cfg(not(windows))]
pub fn has_visible_edgier_window() -> bool {
    false
}

#[cfg(windows)]
pub fn is_edgier_profile_edge_running() -> bool {
    win32_impl::is_edgier_profile_edge_running()
}

#[cfg(not(windows))]
pub fn is_edgier_profile_edge_running() -> bool {
    false
}

#[cfg(windows)]
mod win32_impl {
    use std::collections::{HashMap, HashSet};
    use std::env;
    use std::ffi::c_void;
    use std::path::{Path, PathBuf};
    use std::ptr::null_mut;
    use std::time::{Duration, Instant};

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

    fn find_ico_path(exe: &Path) -> Option<PathBuf> {
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join("launcher").join("edgier.ico");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        None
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
                let safe_img_len = (img_len as usize).min(img_buf.len());
                let exe = String::from_utf16_lossy(&img_buf[..safe_img_len]).to_ascii_lowercase();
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

    pub fn is_edgier_profile_edge_running() -> bool {
        let mut candidates: Vec<(isize, u32)> = Vec::new();
        unsafe {
            let _ = EnumWindows(enum_cb, &mut candidates as *mut Vec<(isize, u32)> as isize);
        }
        let mut checked = HashSet::new();
        for (_, pid) in candidates {
            if checked.insert(pid) && is_edgier_browser_pid_native(pid) {
                return true;
            }
        }
        false
    }

    fn stamp_hwnd(
        hwnd: isize,
        relaunch_cmd: &str,
        icon_res: Option<&str>,
        hicon_big: isize,
        hicon_small: isize,
    ) -> bool {
        unsafe {
            let mut raw_store: *mut c_void = null_mut();
            let hr = SHGetPropertyStoreForWindow(
                hwnd,
                &IID_IPROPERTY_STORE as *const Guid,
                &mut raw_store as *mut *mut c_void,
            );
            if hr < 0 || raw_store.is_null() {
                return false;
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

            let mut ok = true;
            if !props_match {
                ok &= set_prop_str(store, &PKEY_APP_ID, "Edgier.Browser");
                ok &= set_prop_str(store, &PKEY_RELAUNCH_COMMAND, relaunch_cmd);
                if let Some(ico) = icon_res {
                    ok &= set_prop_str(store, &PKEY_RELAUNCH_ICON, ico);
                }
                ok &= set_prop_str(store, &PKEY_RELAUNCH_DISPLAY_NAME, "Edgia");
                let commit_hr = (vtbl.commit)(store as *mut c_void);
                ok &= commit_hr >= 0;
            }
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
            ok
        }
    }

    pub fn list_visible_chrome_hwnds() -> HashSet<isize> {
        let mut candidates: Vec<(isize, u32)> = Vec::new();
        unsafe {
            let _ = EnumWindows(enum_cb, &mut candidates as *mut Vec<(isize, u32)> as isize);
        }
        candidates.into_iter().map(|(hwnd, _)| hwnd).collect()
    }

    pub fn stamp_edgier_windows_after_launch(before_hwnds: &HashSet<isize>) {
        let Ok(exe) = env::current_exe() else {
            return;
        };
        let relaunch_cmd = format!("\"{}\"", exe.display());
        let ico_path = find_ico_path(&exe);
        let icon_res = ico_path.as_deref().map(|p| format!("{},0", p.display()));

        unsafe {
            let _ = CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED);
        }

        let hicon_big = ico_path.as_deref().map(|p| load_hicon(p, 32)).unwrap_or(0);
        let hicon_small = ico_path.as_deref().map(|p| load_hicon(p, 16)).unwrap_or(0);

        let start = Instant::now();
        let max_duration = Duration::from_secs(10);
        let grace_after_stamp = Duration::from_millis(1000);
        let wait_for_new = !before_hwnds.is_empty();
        let mut first_stamped_at: Option<Instant> = None;
        let mut pid_cache: HashMap<u32, bool> = HashMap::new();

        while start.elapsed() < max_duration {
            if let Some(stamped_at) = first_stamped_at {
                if stamped_at.elapsed() >= grace_after_stamp {
                    break;
                }
            }

            let mut candidates: Vec<(isize, u32)> = Vec::new();
            unsafe {
                let _ = EnumWindows(enum_cb, &mut candidates as *mut Vec<(isize, u32)> as isize);
            }

            let active_pids: HashSet<u32> = candidates.iter().map(|(_, p)| *p).collect();
            pid_cache.retain(|p, _| active_pids.contains(p));

            for &(_, pid) in &candidates {
                pid_cache
                    .entry(pid)
                    .or_insert_with(|| is_edgier_browser_pid_native(pid));
            }

            for (hwnd, pid) in candidates {
                if !pid_cache.get(&pid).copied().unwrap_or(false) {
                    continue;
                }
                if stamp_hwnd(hwnd, &relaunch_cmd, icon_res.as_deref(), hicon_big, hicon_small)
                    && first_stamped_at.is_none()
                    && (!wait_for_new || !before_hwnds.contains(&hwnd))
                {
                    first_stamped_at = Some(Instant::now());
                }
            }

            std::thread::sleep(Duration::from_millis(50));
        }
    }

    pub fn has_visible_edgier_window() -> bool {
        unsafe {
            let _ = CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED);
        }

        let mut candidates: Vec<(isize, u32)> = Vec::new();
        unsafe {
            let _ = EnumWindows(enum_cb, &mut candidates as *mut Vec<(isize, u32)> as isize);
        }

        for (hwnd, _) in candidates {
            unsafe {
                let mut raw_store: *mut c_void = null_mut();
                let hr = SHGetPropertyStoreForWindow(
                    hwnd,
                    &IID_IPROPERTY_STORE as *const Guid,
                    &mut raw_store as *mut *mut c_void,
                );
                if hr < 0 || raw_store.is_null() {
                    continue;
                }
                let store = raw_store as *mut IPropertyStore;
                let vtbl = &*(*store).vtbl;
                let cur_id = get_prop_str(store, &PKEY_APP_ID);
                (vtbl.release)(store as *mut c_void);
                if cur_id.as_deref() == Some("Edgier.Browser") {
                    return true;
                }
            }
        }
        false
    }
}

use crate::win_taskbar::{current_desktop_name, find_launcher_assets};

#[cfg(windows)]
pub fn spawn_tray_icon() {
    let is_isolated_test = std::env::var("EDGIER_DATA_DIR")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    if is_isolated_test {
        return;
    }
    if current_desktop_name().as_deref() != Some("Default") {
        return;
    }

    std::thread::Builder::new()
        .name("edgier-tray-icon".to_string())
        .spawn(move || {
            win32_impl::run_tray_loop();
        })
        .ok();
}

#[cfg(not(windows))]
pub fn spawn_tray_icon() {}

#[cfg(windows)]
mod win32_impl {
    use super::find_launcher_assets;
    use std::ffi::c_void;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::OnceLock;

    const WM_NULL: u32 = 0x0000;
    const WM_DESTROY: u32 = 0x0002;
    const WM_APP: u32 = 0x8000;
    const WM_TRAYICON: u32 = WM_APP + 1;
    const WM_LBUTTONUP: u32 = 0x0202;
    const WM_RBUTTONUP: u32 = 0x0205;
    const WM_CONTEXTMENU: u32 = 0x007B;

    const NIM_ADD: u32 = 0x0000_0000;
    const NIM_DELETE: u32 = 0x0000_0002;
    const NIF_MESSAGE: u32 = 0x0000_0001;
    const NIF_ICON: u32 = 0x0000_0002;
    const NIF_TIP: u32 = 0x0000_0004;

    const IMAGE_ICON: u32 = 1;
    const LR_LOADFROMFILE: u32 = 0x0000_0010;
    const MF_STRING: u32 = 0x0000_0000;
    const TPM_RIGHTBUTTON: u32 = 0x0002;
    const TPM_NONOTIFY: u32 = 0x0080;
    const TPM_RETURNCMD: u32 = 0x0100;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    const TRAY_UID: u32 = 1;
    const CMD_OPEN_EDGIA: usize = 1001;
    const CMD_BLANK_WINDOW: usize = 1002;
    const CMD_ISOLATED_WINDOW: usize = 1003;
    const CMD_INPRIVATE_WINDOW: usize = 1004;

    static TASKBAR_CREATED_MSG: AtomicU32 = AtomicU32::new(0);
    static TRAY_LAUNCHER_PATH: OnceLock<PathBuf> = OnceLock::new();
    static TRAY_ICON_HANDLE: std::sync::atomic::AtomicIsize =
        std::sync::atomic::AtomicIsize::new(0);

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    struct Msg {
        hwnd: isize,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        pt: Point,
        lprivate: u32,
    }

    #[repr(C)]
    struct WndClassExW {
        cb_size: u32,
        style: u32,
        lpfn_wnd_proc: unsafe extern "system" fn(isize, u32, usize, isize) -> isize,
        cb_cls_extra: i32,
        cb_wnd_extra: i32,
        h_instance: isize,
        h_icon: isize,
        h_cursor: isize,
        hbr_background: isize,
        lpsz_menu_name: *const u16,
        lpsz_class_name: *const u16,
        h_icon_sm: isize,
    }

    #[repr(C)]
    pub(super) struct NotifyIconDataW {
        cb_size: u32,
        hwnd: isize,
        u_id: u32,
        u_flags: u32,
        u_callback_message: u32,
        h_icon: isize,
        sz_tip: [u16; 128],
        dw_state: u32,
        dw_state_mask: u32,
        sz_info: [u16; 256],
        u_timeout_or_version: u32,
        sz_info_title: [u16; 64],
        dw_info_flags: u32,
        guid_item: Guid,
        h_balloon_icon: isize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetModuleHandleW(lp_module_name: *const u16) -> isize;
    }

    #[link(name = "user32")]
    extern "system" {
        fn RegisterClassExW(lpwcx: *const WndClassExW) -> u16;
        fn CreateWindowExW(
            dw_ex_style: u32,
            lp_class_name: *const u16,
            lp_window_name: *const u16,
            dw_style: u32,
            x: i32,
            y: i32,
            n_width: i32,
            n_height: i32,
            hwnd_parent: isize,
            h_menu: isize,
            h_instance: isize,
            lp_param: *mut c_void,
        ) -> isize;
        fn DefWindowProcW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn GetMessageW(lp_msg: *mut Msg, hwnd: isize, min: u32, max: u32) -> i32;
        fn TranslateMessage(lp_msg: *const Msg) -> i32;
        fn DispatchMessageW(lp_msg: *const Msg) -> isize;
        fn RegisterWindowMessageW(lp_string: *const u16) -> u32;
        fn LoadImageW(
            h_inst: *mut c_void,
            name: *const u16,
            r#type: u32,
            cx: i32,
            cy: i32,
            fu_load: u32,
        ) -> isize;
        fn CreatePopupMenu() -> isize;
        fn AppendMenuW(h_menu: isize, u_flags: u32, u_id_new_item: usize, lp_new_item: *const u16) -> i32;
        fn TrackPopupMenu(
            h_menu: isize,
            u_flags: u32,
            x: i32,
            y: i32,
            n_reserved: i32,
            hwnd: isize,
            prc_rect: *const c_void,
        ) -> i32;
        fn DestroyMenu(h_menu: isize) -> i32;
        fn GetCursorPos(lp_point: *mut Point) -> i32;
        fn SetForegroundWindow(hwnd: isize) -> i32;
        fn PostMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn Shell_NotifyIconW(dw_message: u32, lp_data: *const NotifyIconDataW) -> i32;
    }

    fn to_wide(s: &str) -> Vec<u16> {
        let mut w: Vec<u16> = s.encode_utf16().collect();
        w.push(0);
        w
    }

    fn build_nid(hwnd: isize, hicon: isize) -> NotifyIconDataW {
        let mut tip = [0u16; 128];
        for (dst, src) in tip.iter_mut().zip("Edgia".encode_utf16()) {
            *dst = src;
        }
        NotifyIconDataW {
            cb_size: std::mem::size_of::<NotifyIconDataW>() as u32,
            hwnd,
            u_id: TRAY_UID,
            u_flags: NIF_MESSAGE | NIF_ICON | NIF_TIP,
            u_callback_message: WM_TRAYICON,
            h_icon: hicon,
            sz_tip: tip,
            dw_state: 0,
            dw_state_mask: 0,
            sz_info: [0u16; 256],
            u_timeout_or_version: 0,
            sz_info_title: [0u16; 64],
            dw_info_flags: 0,
            guid_item: Guid::default(),
            h_balloon_icon: 0,
        }
    }

    fn add_tray_icon(hwnd: isize) {
        let hicon = TRAY_ICON_HANDLE.load(Ordering::Relaxed);
        let nid = build_nid(hwnd, hicon);
        unsafe {
            let _ = Shell_NotifyIconW(NIM_ADD, &nid);
        }
    }

    fn remove_tray_icon(hwnd: isize) {
        let nid = build_nid(hwnd, 0);
        unsafe {
            let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
        }
    }

    fn launch_edgia(arg: Option<&str>) {
        let Some(launcher) = TRAY_LAUNCHER_PATH.get() else {
            return;
        };
        let mut cmd = Command::new(launcher);
        if let Some(a) = arg {
            cmd.arg(a);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.spawn();
    }

    fn show_tray_menu(hwnd: isize) {
        unsafe {
            let hmenu = CreatePopupMenu();
            if hmenu == 0 {
                return;
            }
            let items: [(usize, &str); 4] = [
                (CMD_OPEN_EDGIA, "Open Edgia"),
                (CMD_BLANK_WINDOW, "Blank Window"),
                (CMD_ISOLATED_WINDOW, "Isolated Window"),
                (CMD_INPRIVATE_WINDOW, "InPrivate Window"),
            ];
            for (id, label) in items {
                let w = to_wide(label);
                let _ = AppendMenuW(hmenu, MF_STRING, id, w.as_ptr());
            }

            let mut pt = Point { x: 0, y: 0 };
            let _ = GetCursorPos(&mut pt);
            let _ = SetForegroundWindow(hwnd);
            let selected = TrackPopupMenu(
                hmenu,
                TPM_RIGHTBUTTON | TPM_NONOTIFY | TPM_RETURNCMD,
                pt.x,
                pt.y,
                0,
                hwnd,
                null(),
            ) as usize;
            let _ = PostMessageW(hwnd, WM_NULL, 0, 0);
            let _ = DestroyMenu(hmenu);

            match selected {
                CMD_OPEN_EDGIA => launch_edgia(None),
                CMD_BLANK_WINDOW => launch_edgia(Some("--blank-window")),
                CMD_ISOLATED_WINDOW => launch_edgia(Some("--isolated-window")),
                CMD_INPRIVATE_WINDOW => launch_edgia(Some("--inprivate")),
                _ => {}
            }
        }
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: isize,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        let tb_msg = TASKBAR_CREATED_MSG.load(Ordering::Relaxed);
        if tb_msg != 0 && msg == tb_msg {
            add_tray_icon(hwnd);
            return 0;
        }
        match msg {
            WM_TRAYICON => {
                let event = (lparam as u32) & 0xFFFF;
                if event == WM_LBUTTONUP {
                    launch_edgia(None);
                } else if event == WM_RBUTTONUP || event == WM_CONTEXTMENU {
                    show_tray_menu(hwnd);
                }
                0
            }
            WM_DESTROY => {
                remove_tray_icon(hwnd);
                0
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn load_tray_icon(ico: &Path) -> isize {
        let wide = to_wide(&ico.to_string_lossy());
        unsafe {
            LoadImageW(
                null_mut(),
                wide.as_ptr(),
                IMAGE_ICON,
                16,
                16,
                LR_LOADFROMFILE,
            )
        }
    }

    pub fn run_tray_loop() {
        let (launcher_opt, ico_opt) = find_launcher_assets();
        if let Some(launcher) = launcher_opt {
            let _ = TRAY_LAUNCHER_PATH.set(launcher);
        }
        let hicon = ico_opt.as_deref().map(load_tray_icon).unwrap_or(0);
        TRAY_ICON_HANDLE.store(hicon, Ordering::Relaxed);

        unsafe {
            let hinst = GetModuleHandleW(null());
            let class_name = to_wide("EdgiaTrayIconWindow");
            let tb_name = to_wide("TaskbarCreated");
            TASKBAR_CREATED_MSG.store(RegisterWindowMessageW(tb_name.as_ptr()), Ordering::Relaxed);

            let wc = WndClassExW {
                cb_size: std::mem::size_of::<WndClassExW>() as u32,
                style: 0,
                lpfn_wnd_proc: wnd_proc,
                cb_cls_extra: 0,
                cb_wnd_extra: 0,
                h_instance: hinst,
                h_icon: hicon,
                h_cursor: 0,
                hbr_background: 0,
                lpsz_menu_name: null(),
                lpsz_class_name: class_name.as_ptr(),
                h_icon_sm: hicon,
            };
            let _ = RegisterClassExW(&wc);

            let title = to_wide("Edgia");
            let hwnd = CreateWindowExW(
                0,
                class_name.as_ptr(),
                title.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                hinst,
                null_mut(),
            );
            if hwnd == 0 {
                return;
            }

            add_tray_icon(hwnd);

            let mut msg: Msg = std::mem::zeroed();
            while GetMessageW(&mut msg, 0, 0, 0) > 0 {
                let _ = TranslateMessage(&msg);
                let _ = DispatchMessageW(&msg);
            }
            remove_tray_icon(hwnd);
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    #[test]
    fn notify_icon_data_w_size_matches_win32_abi() {
        #[cfg(target_pointer_width = "64")]
        assert_eq!(std::mem::size_of::<super::win32_impl::NotifyIconDataW>(), 976);
    }
}

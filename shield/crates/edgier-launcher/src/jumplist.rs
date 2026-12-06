#[cfg(windows)]
pub fn register_edgier_jumplist() -> bool {
    win32_impl::register_edgier_jumplist()
}

#[cfg(not(windows))]
pub fn register_edgier_jumplist() -> bool {
    false
}

#[cfg(windows)]
mod win32_impl {
    use std::env;
    use std::ffi::c_void;
    use std::path::{Path, PathBuf};
    use std::ptr::{null, null_mut};

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const CLSCTX_INPROC_SERVER: u32 = 0x1;
    const VT_LPWSTR: u16 = 31;

    #[repr(C)]
    #[derive(Clone, Copy)]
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

    #[repr(C)]
    struct PropVariant {
        vt: u16,
        reserved1: u16,
        reserved2: u16,
        reserved3: u16,
        val: usize,
        extra: usize,
    }

    // CLSID_DestinationList: {77f10cf0-3db5-4966-b520-b7c54fd35ed6}
    const CLSID_DESTINATION_LIST: Guid = Guid {
        data1: 0x77f10cf0,
        data2: 0x3db5,
        data3: 0x4966,
        data4: [0xb5, 0x20, 0xb7, 0xc5, 0x4f, 0xd3, 0x5e, 0xd6],
    };

    // IID_ICustomDestinationList: {6332debf-87b5-4670-90c0-5e57b408a49e}
    const IID_ICUSTOM_DESTINATION_LIST: Guid = Guid {
        data1: 0x6332debf,
        data2: 0x87b5,
        data3: 0x4670,
        data4: [0x90, 0xc0, 0x5e, 0x57, 0xb4, 0x08, 0xa4, 0x9e],
    };

    // CLSID_EnumerableObjectCollection: {2d3468c1-36a7-43b6-ac24-d3f02fd9607a}
    const CLSID_ENUMERABLE_OBJECT_COLLECTION: Guid = Guid {
        data1: 0x2d3468c1,
        data2: 0x36a7,
        data3: 0x43b6,
        data4: [0xac, 0x24, 0xd3, 0xf0, 0x2f, 0xd9, 0x60, 0x7a],
    };

    // IID_IObjectCollection: {5632b1a4-e38a-400a-928a-d4cd63230295}
    const IID_IOBJECT_COLLECTION: Guid = Guid {
        data1: 0x5632b1a4,
        data2: 0xe38a,
        data3: 0x400a,
        data4: [0x92, 0x8a, 0xd4, 0xcd, 0x63, 0x23, 0x02, 0x95],
    };

    // IID_IObjectArray: {92ca9dcd-5622-4bba-a805-5e9f541bd8c9}
    const IID_IOBJECT_ARRAY: Guid = Guid {
        data1: 0x92ca9dcd,
        data2: 0x5622,
        data3: 0x4bba,
        data4: [0xa8, 0x05, 0x5e, 0x9f, 0x54, 0x1b, 0xd8, 0xc9],
    };

    // CLSID_ShellLink: {00021401-0000-0000-C000-000000000046}
    const CLSID_SHELL_LINK: Guid = Guid {
        data1: 0x00021401,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };

    // IID_IShellLinkW: {000214F9-0000-0000-C000-000000000046}
    const IID_ISHELL_LINK_W: Guid = Guid {
        data1: 0x000214F9,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };

    // IID_IPropertyStore: {886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99}
    const IID_IPROPERTY_STORE: Guid = Guid {
        data1: 0x886D8EEB,
        data2: 0x8CF2,
        data3: 0x4446,
        data4: [0x8D, 0x02, 0xCD, 0xBA, 0x1D, 0xBD, 0xCF, 0x99],
    };

    // PKEY_Title: {F29F85E0-4FF9-1068-AB91-08002B27B3D9}, pid 2
    const PKEY_TITLE: PropertyKey = PropertyKey {
        fmtid: Guid {
            data1: 0xF29F85E0,
            data2: 0x4FF9,
            data3: 0x1068,
            data4: [0xAB, 0x91, 0x08, 0x00, 0x2B, 0x27, 0xB3, 0xD9],
        },
        pid: 2,
    };

    #[repr(C)]
    struct ICustomDestinationListVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        set_app_id: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        begin_list: unsafe extern "system" fn(*mut c_void, *mut u32, *const Guid, *mut *mut c_void) -> i32,
        append_category: unsafe extern "system" fn(*mut c_void, *const u16, *mut c_void) -> i32,
        append_known_category: unsafe extern "system" fn(*mut c_void, i32) -> i32,
        add_user_tasks: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        commit_list: unsafe extern "system" fn(*mut c_void) -> i32,
        get_removed_destinations: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        delete_list: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        abort_list: unsafe extern "system" fn(*mut c_void) -> i32,
    }

    #[repr(C)]
    struct ICustomDestinationList {
        vtbl: *const ICustomDestinationListVtbl,
    }

    #[repr(C)]
    struct IObjectCollectionVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        get_count: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        get_at: unsafe extern "system" fn(*mut c_void, u32, *const Guid, *mut *mut c_void) -> i32,
        add_object: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        add_from_array: unsafe extern "system" fn(*mut c_void, *mut c_void) -> i32,
        remove_object_at: unsafe extern "system" fn(*mut c_void, u32) -> i32,
        clear: unsafe extern "system" fn(*mut c_void) -> i32,
    }

    #[repr(C)]
    struct IObjectCollection {
        vtbl: *const IObjectCollectionVtbl,
    }

    #[repr(C)]
    struct IShellLinkWVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
        get_path: unsafe extern "system" fn(*mut c_void, *mut u16, i32, *mut c_void, u32) -> i32,
        get_id_list: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        set_id_list: unsafe extern "system" fn(*mut c_void, *const c_void) -> i32,
        get_description: unsafe extern "system" fn(*mut c_void, *mut u16, i32) -> i32,
        set_description: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        get_working_directory: unsafe extern "system" fn(*mut c_void, *mut u16, i32) -> i32,
        set_working_directory: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        get_arguments: unsafe extern "system" fn(*mut c_void, *mut u16, i32) -> i32,
        set_arguments: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
        get_hotkey: unsafe extern "system" fn(*mut c_void, *mut u16) -> i32,
        set_hotkey: unsafe extern "system" fn(*mut c_void, u16) -> i32,
        get_show_cmd: unsafe extern "system" fn(*mut c_void, *mut i32) -> i32,
        set_show_cmd: unsafe extern "system" fn(*mut c_void, i32) -> i32,
        get_icon_location: unsafe extern "system" fn(*mut c_void, *mut u16, i32, *mut i32) -> i32,
        set_icon_location: unsafe extern "system" fn(*mut c_void, *const u16, i32) -> i32,
        set_relative_path: unsafe extern "system" fn(*mut c_void, *const u16, u32) -> i32,
        resolve: unsafe extern "system" fn(*mut c_void, isize, u32) -> i32,
        set_path: unsafe extern "system" fn(*mut c_void, *const u16) -> i32,
    }

    #[repr(C)]
    struct IShellLinkW {
        vtbl: *const IShellLinkWVtbl,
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
    struct IUnknownVtbl {
        query_interface: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    #[repr(C)]
    struct IUnknown {
        vtbl: *const IUnknownVtbl,
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pvReserved: *mut c_void, dwCoInit: u32) -> i32;
        fn CoCreateInstance(
            rclsid: *const Guid,
            pUnkOuter: *mut c_void,
            dwClsContext: u32,
            riid: *const Guid,
            ppv: *mut *mut c_void,
        ) -> i32;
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

    unsafe fn release_com(ptr: *mut c_void) {
        if !ptr.is_null() {
            let unk = ptr as *mut IUnknown;
            let vtbl = &*(*unk).vtbl;
            (vtbl.release)(ptr);
        }
    }

    unsafe fn create_task_link(
        exe_path: &Path,
        args: &str,
        title: &str,
        description: &str,
        icon_path: &Path,
    ) -> *mut c_void {
        let mut raw_link: *mut c_void = null_mut();
        let hr = CoCreateInstance(
            &CLSID_SHELL_LINK,
            null_mut(),
            CLSCTX_INPROC_SERVER,
            &IID_ISHELL_LINK_W,
            &mut raw_link,
        );
        if hr < 0 || raw_link.is_null() {
            return null_mut();
        }
        let link = raw_link as *mut IShellLinkW;
        let vtbl = &*(*link).vtbl;

        let exe_w = to_wide(&exe_path.to_string_lossy());
        let args_w = to_wide(args);
        let desc_w = to_wide(description);
        let icon_w = to_wide(&icon_path.to_string_lossy());

        let mut ok = (vtbl.set_path)(raw_link, exe_w.as_ptr()) >= 0;
        if !args.is_empty() {
            ok &= (vtbl.set_arguments)(raw_link, args_w.as_ptr()) >= 0;
        }
        ok &= (vtbl.set_description)(raw_link, desc_w.as_ptr()) >= 0;
        ok &= (vtbl.set_icon_location)(raw_link, icon_w.as_ptr(), 0) >= 0;

        if ok {
            let mut raw_store: *mut c_void = null_mut();
            if (vtbl.query_interface)(raw_link, &IID_IPROPERTY_STORE, &mut raw_store) >= 0
                && !raw_store.is_null()
            {
                let store = raw_store as *mut IPropertyStore;
                let svtbl = &*(*store).vtbl;
                let title_w = to_wide(title);
                let byte_len = title_w.len() * std::mem::size_of::<u16>();
                let mem = CoTaskMemAlloc(byte_len) as *mut u16;
                if !mem.is_null() {
                    std::ptr::copy_nonoverlapping(title_w.as_ptr(), mem, title_w.len());
                    let mut pv = PropVariant {
                        vt: VT_LPWSTR,
                        reserved1: 0,
                        reserved2: 0,
                        reserved3: 0,
                        val: mem as usize,
                        extra: 0,
                    };
                    ok &= (svtbl.set_value)(raw_store, &PKEY_TITLE, &pv) >= 0;
                    ok &= (svtbl.commit)(raw_store) >= 0;
                    let _ = PropVariantClear(&mut pv);
                } else {
                    ok = false;
                }
                (svtbl.release)(raw_store);
            } else {
                ok = false;
            }
        }

        if !ok {
            release_com(raw_link);
            return null_mut();
        }
        raw_link
    }

    pub fn register_edgier_jumplist() -> bool {
        let Ok(exe) = env::current_exe() else {
            return false;
        };
        let icon_path = find_ico_path(&exe).unwrap_or_else(|| exe.clone());

        unsafe {
            let _ = CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED);

            let mut raw_cdl: *mut c_void = null_mut();
            if CoCreateInstance(
                &CLSID_DESTINATION_LIST,
                null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_ICUSTOM_DESTINATION_LIST,
                &mut raw_cdl,
            ) < 0
                || raw_cdl.is_null()
            {
                return false;
            }
            let cdl = raw_cdl as *mut ICustomDestinationList;
            let cdl_vtbl = &*(*cdl).vtbl;

            let app_id_w = to_wide("Edgier.Browser");
            if (cdl_vtbl.set_app_id)(raw_cdl, app_id_w.as_ptr()) < 0 {
                release_com(raw_cdl);
                return false;
            }

            let mut min_slots: u32 = 0;
            let mut raw_removed: *mut c_void = null_mut();
            if (cdl_vtbl.begin_list)(
                raw_cdl,
                &mut min_slots,
                &IID_IOBJECT_ARRAY,
                &mut raw_removed,
            ) < 0
            {
                release_com(raw_cdl);
                return false;
            }
            release_com(raw_removed);

            let mut raw_coll: *mut c_void = null_mut();
            if CoCreateInstance(
                &CLSID_ENUMERABLE_OBJECT_COLLECTION,
                null_mut(),
                CLSCTX_INPROC_SERVER,
                &IID_IOBJECT_COLLECTION,
                &mut raw_coll,
            ) < 0
                || raw_coll.is_null()
            {
                let _ = (cdl_vtbl.abort_list)(raw_cdl);
                release_com(raw_cdl);
                return false;
            }
            let coll = raw_coll as *mut IObjectCollection;
            let coll_vtbl = &*(*coll).vtbl;

            let tasks: [(&str, &str, &str); 4] = [
                (
                    "",
                    "Open Edgia",
                    "Open your normal Edgia workspace with pinned tabs",
                ),
                (
                    "--blank-window",
                    "Blank Window",
                    "Open a clean single tab using your main logins without pinned or restored tabs",
                ),
                (
                    "--isolated-window",
                    "Isolated Window",
                    "Open a separate isolated profile window with zero shared cookies or logins",
                ),
                (
                    "--inprivate",
                    "InPrivate Window",
                    "Open an InPrivate Edgia window with Shield and extensions active",
                ),
            ];

            let mut added_all = true;
            for (args, title, desc) in tasks {
                let link = create_task_link(&exe, args, title, desc, &icon_path);
                if link.is_null() {
                    added_all = false;
                    break;
                }
                let hr = (coll_vtbl.add_object)(raw_coll, link);
                release_com(link);
                if hr < 0 {
                    added_all = false;
                    break;
                }
            }

            let mut committed = false;
            if added_all {
                let mut raw_arr: *mut c_void = null_mut();
                if (coll_vtbl.query_interface)(raw_coll, &IID_IOBJECT_ARRAY, &mut raw_arr) >= 0
                    && !raw_arr.is_null()
                {
                    if (cdl_vtbl.add_user_tasks)(raw_cdl, raw_arr) >= 0
                        && (cdl_vtbl.commit_list)(raw_cdl) >= 0
                    {
                        committed = true;
                    }
                    release_com(raw_arr);
                }
            }

            if !committed {
                let _ = (cdl_vtbl.abort_list)(raw_cdl);
            }
            release_com(raw_coll);
            release_com(raw_cdl);
            let _ = null::<u16>();
            committed
        }
    }
}

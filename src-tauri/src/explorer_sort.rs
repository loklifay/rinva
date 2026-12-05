//! Sort order of a folder from an open Explorer window: when a file is opened through a file
//! association, viewer navigation follows the order the user sees in the folder.

use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplorerSort {
    pub by: &'static str,          // name | date | created | taken | type | size
    pub order: &'static str,       // asc | desc
    pub group_by: &'static str,    // none | name | date | type | size
    pub group_order: &'static str, // asc | desc
}

#[tauri::command]
pub async fn get_explorer_sort(directory: String) -> Option<ExplorerSort> {
    tokio::task::spawn_blocking(move || detect(&directory))
        .await
        .unwrap_or_else(|e| {
            tracing::error!("Explorer sort detection task failed: {e}");
            None
        })
}

/// Name ranks from `StrCmpLogicalW`, matching Explorer's order. `ranks[i]` is the sorted position
/// of `names[i]`.
#[tauri::command]
pub async fn get_natural_name_order(names: Vec<String>) -> Vec<u32> {
    tokio::task::spawn_blocking(move || natural_name_order(&names))
        .await
        .unwrap_or_else(|e| {
            tracing::error!("Natural name order task failed: {e}");
            Vec::new()
        })
}

#[cfg(windows)]
fn natural_name_order(names: &[String]) -> Vec<u32> {
    use windows::Win32::UI::Shell::StrCmpLogicalW;
    use windows::core::HSTRING;

    let wide: Vec<HSTRING> = names.iter().map(HSTRING::from).collect();
    let mut indices: Vec<usize> = (0..names.len()).collect();
    merge_sort_by(&mut indices, |&a, &b| {
        match (wide.get(a), wide.get(b)) {
            // SAFETY: `StrCmpLogicalW` reads two null-terminated strings and writes nothing.
            // `HSTRING` is null-terminated by definition, and both references outlive the call.
            (Some(left), Some(right)) => unsafe { StrCmpLogicalW(left, right).cmp(&0) },
            _ => std::cmp::Ordering::Equal,
        }
    });

    ranks_from(&indices, names.len())
}

#[cfg(not(windows))]
fn natural_name_order(names: &[String]) -> Vec<u32> {
    let lowered: Vec<String> = names.iter().map(|n| n.to_lowercase()).collect();
    let mut indices: Vec<usize> = (0..names.len()).collect();
    merge_sort_by(&mut indices, |&a, &b| {
        match (lowered.get(a), lowered.get(b)) {
            (Some(left), Some(right)) => left.cmp(right),
            _ => std::cmp::Ordering::Equal,
        }
    });

    ranks_from(&indices, names.len())
}

/// Inverts a sorted index order into `ranks[i]`, the position of `names[i]` in the sorted list.
fn ranks_from(indices: &[usize], len: usize) -> Vec<u32> {
    let mut ranks = vec![0u32; len];
    for (rank, &idx) in indices.iter().enumerate() {
        if let Some(slot) = ranks.get_mut(idx) {
            *slot = rank as u32;
        }
    }
    ranks
}

/// Stable merge sort that survives non-total orders like [`StrCmpLogicalW`].
///
/// [`StrCmpLogicalW`]: https://learn.microsoft.com/windows/win32/api/shlwapi/nf-shlwapi-strcmplogicalw
fn merge_sort_by<T: Copy>(items: &mut [T], compare: impl Fn(&T, &T) -> std::cmp::Ordering) {
    let len = items.len();
    if len < 2 {
        return;
    }

    let mut buffer = items.to_vec();
    let mut width = 1usize;
    while width < len {
        let mut start = 0usize;
        while start < len {
            let mid = start.saturating_add(width).min(len);
            let end = start.saturating_add(width * 2).min(len);
            let (left, right) = items[start..end].split_at(mid - start);
            if let Some(out) = buffer.get_mut(start..end) {
                merge(left, right, out, &compare);
            }
            start = end;
        }
        items.copy_from_slice(&buffer);
        width *= 2;
    }
}

fn merge<T: Copy>(
    left: &[T],
    right: &[T],
    out: &mut [T],
    compare: &impl Fn(&T, &T) -> std::cmp::Ordering,
) {
    let (mut i, mut j) = (0usize, 0usize);
    for slot in out.iter_mut() {
        match (left.get(i), right.get(j)) {
            // Equal elements are taken from the left; this is what keeps the sort stable.
            (Some(l), Some(r)) if compare(l, r) == std::cmp::Ordering::Greater => {
                *slot = *r;
                j += 1;
            }
            (Some(l), _) => {
                *slot = *l;
                i += 1;
            }
            (None, Some(r)) => {
                *slot = *r;
                j += 1;
            }
            (None, None) => break,
        }
    }
}

/// How long to wait for Explorer; on timeout the folder keeps its own order.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(400);

type SortRequest = (String, std::sync::mpsc::Sender<Option<ExplorerSort>>);

/// One STA thread per process, since a hung Explorer would strand per-request threads. Channel
/// capacity is one: zero would lose the first `try_send` before the thread reaches `recv`.
static SORT_PROBE: std::sync::LazyLock<std::sync::mpsc::SyncSender<SortRequest>> =
    std::sync::LazyLock::new(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<SortRequest>(1);
        if let Err(e) = std::thread::Builder::new()
            .name("explorer-sort".to_string())
            .spawn(move || {
                while let Ok((directory, reply)) = rx.recv() {
                    let _ = reply.send(imp::detect_sta(&directory));
                }
            })
        {
            tracing::warn!("Explorer polling thread not created: {e}");
        }
        tx
    });

/// Sort order of the Explorer window showing the folder; `None` if absent, slow or busy.
pub fn detect(directory: &str) -> Option<ExplorerSort> {
    let (reply_tx, reply_rx) = std::sync::mpsc::channel();
    SORT_PROBE
        .try_send((directory.to_string(), reply_tx))
        .ok()?;
    reply_rx.recv_timeout(PROBE_TIMEOUT).ok().flatten()
}

#[cfg(windows)]
pub(crate) use imp::with_apartment_com;

#[cfg(windows)]
mod imp {
    use super::ExplorerSort;
    use windows::Win32::Foundation::PROPERTYKEY;
    use windows::Win32::System::Com::{
        CLSCTX_LOCAL_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoTaskMemFree, CoUninitialize, IServiceProvider,
    };
    use windows::Win32::System::Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_I4};
    use windows::Win32::UI::Shell::{
        IFolderView2, IPersistFolder2, IShellBrowser, IShellWindows, SHGetPathFromIDListW,
        SID_STopLevelBrowser, SORTCOLUMN, ShellWindows,
    };
    #[cfg(test)]
    use windows::Win32::UI::Shell::{ILCombine, ILFree, SVGIO_ALLVIEW};
    use windows::core::{GUID, Interface};

    fn variant_i32(value: i32) -> VARIANT {
        VARIANT {
            Anonymous: VARIANT_0 {
                Anonymous: std::mem::ManuallyDrop::new(VARIANT_0_0 {
                    vt: VT_I4,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: VARIANT_0_0_0 { lVal: value },
                }),
            },
        }
    }

    // System.ItemNameDisplay / System.Size / System.DateModified
    const FMTID_STORAGE: GUID = GUID::from_u128(0xB725F130_47EF_101A_A5F1_02608C9EEBAC);
    // System.Photo.DateTaken: EXIF tag 36867, DateTimeOriginal.
    const FMTID_PHOTO_DATE_TAKEN: GUID = GUID::from_u128(0x14B81DA1_0135_4D31_96D9_6CBFC9671A99);
    const PID_PHOTO_DATE_TAKEN: u32 = 36867;

    /// `System.ItemDate` has no key: it places undated photos by the earlier of creation and
    /// modification time, which the capture date reader cannot match file for file.
    pub(super) fn map_sort_column(key: &PROPERTYKEY) -> Option<&'static str> {
        if key.fmtid == FMTID_PHOTO_DATE_TAKEN && key.pid == PID_PHOTO_DATE_TAKEN {
            return Some("taken");
        }
        if key.fmtid != FMTID_STORAGE {
            return None;
        }
        match key.pid {
            // 4 is System.ItemTypeText ("PNG File"), 11 is System.ItemType (extension). They
            // share one order.
            4 | 11 => Some("type"),
            10 => Some("name"),
            12 => Some("size"),
            14 => Some("date"),
            15 => Some("created"),
            _ => None,
        }
    }

    /// Grouping has no capture or creation date mode, so such a column yields no groups.
    pub(super) fn map_group_column(key: &PROPERTYKEY) -> Option<&'static str> {
        map_sort_column(key).filter(|&by| !matches!(by, "taken" | "created"))
    }

    /// Runs `work` in this thread's COM STA apartment; `CoUninitialize` follows a successful init.
    pub(crate) fn with_apartment_com<R>(work: impl FnOnce() -> R) -> R {
        // SAFETY: `CoInitializeEx` and `CoUninitialize` are paired, run on one thread and wrap
        // all COM work; `CoUninitialize` is called exactly when initialization succeeded.
        unsafe {
            let init = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let result = work();
            if init.is_ok() {
                CoUninitialize();
            }
            result
        }
    }

    /// Visible order of items in the Explorer window, including grouping; for the diagnostic
    /// ignored tests.
    #[cfg(test)]
    pub fn view_order_sta(directory: &str) -> Option<Vec<String>> {
        // SAFETY: `view_order_inner` needs an initialized COM apartment, which
        // `with_apartment_com` holds for the duration of the call.
        with_apartment_com(|| unsafe { view_order_inner(directory) })
    }

    #[cfg(test)]
    unsafe fn view_order_inner(directory: &str) -> Option<Vec<String>> {
        // SAFETY: the caller holds the STA apartment. PIDL pointers come from the shell and are
        // freed by the allocator that issued them: `ILFree` for `Item`/`ILCombine` results,
        // `CoTaskMemFree` for `GetCurFolder`. Each is null-checked before use, and the path buffer
        // is passed to `SHGetPathFromIDListW` with its length. `windows-rs` counts COM objects and
        // releases them in `Drop`.
        unsafe {
            let view = find_folder_view(directory)?;

            let persist: IPersistFolder2 = view.GetFolder().ok()?;
            let folder_pidl = persist.GetCurFolder().ok()?;

            let item_count = view.ItemCount(SVGIO_ALLVIEW).unwrap_or(0);
            let mut names = Vec::with_capacity(item_count as usize);
            for idx in 0..item_count {
                let Ok(child) = view.Item(idx) else {
                    continue;
                };
                if child.is_null() {
                    continue;
                }
                let abs = ILCombine(Some(folder_pidl), Some(child));
                if !abs.is_null() {
                    let mut buf = [0u16; 260];
                    if SHGetPathFromIDListW(abs, &mut buf).as_bool() {
                        let full = crate::utils::string_from_wide(&buf);
                        if let Some(name) = std::path::Path::new(&full).file_name() {
                            names.push(name.to_string_lossy().into_owned());
                        }
                    }
                    ILFree(Some(abs));
                }
                ILFree(Some(child));
            }
            CoTaskMemFree(Some(folder_pidl as *const core::ffi::c_void));
            Some(names)
        }
    }

    pub fn detect_sta(directory: &str) -> Option<ExplorerSort> {
        // SAFETY: `enumerate_windows` needs an initialized COM apartment, which
        // `with_apartment_com` holds for the duration of the call.
        with_apartment_com(|| unsafe { enumerate_windows(directory) })
    }

    unsafe fn view_folder_path(view: &IFolderView2) -> Option<String> {
        // SAFETY: the PIDL comes from `GetCurFolder` and is freed exactly once before returning,
        // by the same `CoTaskMemFree` the shell allocated it with. The path buffer is passed with
        // its length, so `SHGetPathFromIDListW` stays within its bounds.
        unsafe {
            let persist: IPersistFolder2 = view.GetFolder().ok()?;
            let pidl = persist.GetCurFolder().ok()?;
            let mut buf = [0u16; 260];
            let ok = SHGetPathFromIDListW(pidl, &mut buf).as_bool();
            CoTaskMemFree(Some(pidl as *const core::ffi::c_void));
            if !ok {
                return None;
            }
            Some(crate::utils::string_from_wide(&buf))
        }
    }

    /// Canonicalization resolves symlinks and junctions (`D:\Downloads` to `E:\Archive`):
    /// Explorer reports the real path while the file is opened through the link.
    fn canonical_dir(path: &str) -> String {
        std::fs::canonicalize(path.trim_end_matches(['/', '\\']))
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| path.to_string())
    }

    fn same_dir(a: &str, b: &str) -> bool {
        let norm = |s: &str| {
            canonical_dir(s)
                .trim_end_matches(['/', '\\'])
                .to_lowercase()
        };
        norm(a) == norm(b)
    }

    /// First Explorer window showing `directory`, as [`IFolderView2`].
    /// The caller must hold an initialized COM STA apartment.
    unsafe fn find_folder_view(directory: &str) -> Option<IFolderView2> {
        // SAFETY: the caller holds the STA apartment; `windows-rs` counts COM objects and drops
        // their references in `Drop`. The PIDL used by `view_folder_path` is freed there.
        unsafe {
            let shell_windows: IShellWindows =
                CoCreateInstance(&ShellWindows, None, CLSCTX_LOCAL_SERVER).ok()?;
            let count = shell_windows.Count().ok()?;
            tracing::debug!("shell windows: {count}");

            for i in 0..count {
                let Ok(disp) = shell_windows.Item(&variant_i32(i)) else {
                    tracing::debug!("{i}: Item failed");
                    continue;
                };
                let Ok(provider) = disp.cast::<IServiceProvider>() else {
                    tracing::debug!("{i}: not IServiceProvider");
                    continue;
                };
                let Ok(browser) = provider.QueryService::<IShellBrowser>(&SID_STopLevelBrowser)
                else {
                    tracing::debug!("{i}: no IShellBrowser");
                    continue;
                };
                let Ok(shell_view) = browser.QueryActiveShellView() else {
                    tracing::debug!("{i}: no active shell view");
                    continue;
                };
                let Ok(view) = shell_view.cast::<IFolderView2>() else {
                    tracing::debug!("{i}: not IFolderView2");
                    continue;
                };
                let Some(path) = view_folder_path(&view) else {
                    tracing::debug!("{i}: no folder path");
                    continue;
                };
                tracing::debug!("{i}: path = {path}");
                if same_dir(&path, directory) {
                    return Some(view);
                }
            }
            None
        }
    }

    unsafe fn enumerate_windows(directory: &str) -> Option<ExplorerSort> {
        // SAFETY: the caller holds the STA apartment; `windows-rs` counts COM objects and drops
        // their references in `Drop`.
        unsafe {
            let view = find_folder_view(directory)?;

            let mut columns = [SORTCOLUMN::default()];
            if let Err(e) = view.GetSortColumns(&mut columns) {
                tracing::debug!("GetSortColumns failed: {e:?}");
                return None;
            }
            tracing::debug!(
                "sort key fmtid={:?} pid={} dir={}",
                columns[0].propkey.fmtid,
                columns[0].propkey.pid,
                columns[0].direction.0
            );
            let by = map_sort_column(&columns[0].propkey)?;
            let order = if columns[0].direction.0 < 0 {
                "desc"
            } else {
                "asc"
            };

            // Grouping by other keys (for example "Tags") is unsupported and yields no groups.
            let mut group_key = PROPERTYKEY::default();
            let mut ascending = windows::core::BOOL(1);
            let group_ok = view
                .GetGroupBy(&mut group_key, Some(&mut ascending))
                .is_ok();
            tracing::debug!(
                "group ok={group_ok} fmtid={:?} pid={} asc={}",
                group_key.fmtid,
                group_key.pid,
                ascending.as_bool()
            );
            let (group_by, group_order) =
                match group_ok.then(|| map_group_column(&group_key)).flatten() {
                    Some(key) => (key, if ascending.as_bool() { "asc" } else { "desc" }),
                    None => ("none", "desc"),
                };

            Some(ExplorerSort {
                by,
                order,
                group_by,
                group_order,
            })
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn detect_sta(_directory: &str) -> Option<super::ExplorerSort> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cmp::Ordering;

    #[test]
    fn merge_sort_orders_and_stays_stable() {
        let mut items: Vec<u32> = vec![5, 1, 4, 1, 3, 2, 5, 0];
        merge_sort_by(&mut items, |a, b| a.cmp(b));
        assert_eq!(items, vec![0, 1, 1, 2, 3, 4, 5, 5]);

        // Stability: equal keys keep their original order.
        let mut pairs: Vec<(u32, char)> = vec![(1, 'a'), (0, 'b'), (1, 'c'), (0, 'd')];
        merge_sort_by(&mut pairs, |a, b| a.0.cmp(&b.0));
        assert_eq!(pairs, vec![(0, 'b'), (0, 'd'), (1, 'a'), (1, 'c')]);
    }

    #[test]
    fn merge_sort_survives_a_comparator_without_a_total_order() {
        let mut items: Vec<u32> = (0..64).collect();
        // Transitivity is broken on purpose.
        merge_sort_by(&mut items, |a, b| match (a % 3).cmp(&(b % 3)) {
            Ordering::Equal => b.cmp(a),
            other => other.reverse(),
        });

        let mut seen = items.clone();
        seen.sort_unstable();
        assert_eq!(
            seen,
            (0..64).collect::<Vec<u32>>(),
            "the elements must be preserved"
        );
    }

    #[test]
    fn ranks_invert_the_sorted_order() {
        assert_eq!(ranks_from(&[2, 0, 1], 3), vec![1, 2, 0]);
    }

    #[cfg(windows)]
    #[test]
    fn explorer_date_columns_map_to_their_own_dates_except_item_date() {
        use windows::Win32::Foundation::PROPERTYKEY;
        use windows::core::GUID;

        let key = |fmtid: u128, pid: u32| PROPERTYKEY {
            fmtid: GUID::from_u128(fmtid),
            pid,
        };
        let storage = 0xB725F130_47EF_101A_A5F1_02608C9EEBAC;
        let modified = key(storage, 14);
        let created = key(storage, 15);
        let item_date = key(0xF7DB74B4_4287_4103_AFBA_F1B13DCD75CF, 100);
        let date_taken = key(0x14B81DA1_0135_4D31_96D9_6CBFC9671A99, 36867);

        assert_eq!(imp::map_sort_column(&modified), Some("date"));
        assert_eq!(imp::map_sort_column(&created), Some("created"));
        assert_eq!(imp::map_sort_column(&item_date), None);
        assert_eq!(imp::map_sort_column(&date_taken), Some("taken"));
        assert_eq!(imp::map_group_column(&date_taken), None);
        assert_eq!(imp::map_group_column(&created), None);
        assert_eq!(imp::map_group_column(&modified), Some("date"));
    }

    #[test]
    fn natural_order_sorts_numbers_as_numbers() {
        let names: Vec<String> = ["img10.jpg", "img2.jpg", "img1.jpg"]
            .iter()
            .map(|s| s.to_string())
            .collect();

        // Ranks: img1 first, img2 second, img10 third.
        assert_eq!(natural_name_order(&names), vec![2, 1, 0]);
    }

    /// Run: `cargo test --release --lib -- --ignored --nocapture profile_natural_order`.
    #[test]
    #[ignore = "diagnostics: cost of the name order on 50,000 files"]
    fn profile_natural_order() {
        let names: Vec<String> = (0..50_000u32).map(|i| format!("IMG_{i:05}.jpg")).collect();

        let started = std::time::Instant::now();
        let ranks = natural_name_order(&names);
        println!(
            "natural_name_order(50,000): {} ms (guard {})",
            started.elapsed().as_millis(),
            ranks.first().copied().unwrap_or_default()
        );
    }

    #[test]
    #[ignore = "diagnostics: needs an open Explorer window and RINVA_PROBE_DIR"]
    fn probe_explorer_sort() {
        let dir = std::env::var("RINVA_PROBE_DIR").expect("set RINVA_PROBE_DIR");
        println!("explorer sort for {dir}: {:?}", super::detect(&dir));
    }

    #[test]
    #[ignore = "diagnostics: the actual visible order of the Explorer window"]
    fn probe_explorer_view_order() {
        let dir = std::env::var("RINVA_PROBE_DIR").expect("set RINVA_PROBE_DIR");
        let (tx, rx) = std::sync::mpsc::channel();
        let d = dir.clone();
        std::thread::spawn(move || {
            let _ = tx.send(super::imp::view_order_sta(&d));
        });
        let order = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .ok()
            .flatten()
            .expect("no explorer window for dir");
        for (i, name) in order.iter().enumerate() {
            let mtime = std::fs::metadata(std::path::Path::new(&dir).join(name))
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            println!("{i:3}: mtime={mtime} {name}");
        }
    }
}

//! In-process COM server for a shell extension: `.svg` thumbnails in Windows Explorer.
//! The content arrives as a stream through [`IInitializeWithStream`]; the provider never opens
//! the file.
//!
//! The app registers the DLL under `HKCU\Software\Classes`; Explorer loads it into the
//! `dllhost.exe` surrogate.

#![cfg(windows)]

mod embedded_raster;
mod raster;
mod svg_settings;

use std::ffi::c_void;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Mutex, PoisonError};

use windows::Win32::Foundation::{
    CLASS_E_CLASSNOTAVAILABLE, CLASS_E_NOAGGREGATION, E_FAIL, E_POINTER, E_UNEXPECTED, S_FALSE,
    S_OK,
};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateDIBSection, DIB_RGB_COLORS, DeleteObject, HBITMAP,
};
use windows::Win32::System::Com::{
    IClassFactory, IClassFactory_Impl, IStream, STATFLAG_NONAME, STATSTG,
};
use windows::Win32::UI::Shell::PropertiesSystem::{
    IInitializeWithStream, IInitializeWithStream_Impl,
};
use windows::Win32::UI::Shell::{
    IThumbnailProvider, IThumbnailProvider_Impl, WTS_ALPHATYPE, WTSAT_ARGB,
};
use windows::core::{
    AgileReference, BOOL, GUID, HRESULT, IUnknown, Interface, Ref, Result, implement,
};

/// Must not change: existing registry keys on user machines refer to it.
pub const CLSID_SVG_THUMBNAIL: GUID = GUID::from_u128(0x10871f66_63cf_43e3_a90e_c51d31925724);

/// Live COM objects plus server locks; [`DllCanUnloadNow`] refuses to unload while non-zero.
static MODULE_REFCOUNT: AtomicIsize = AtomicIsize::new(0);

fn module_lock() {
    MODULE_REFCOUNT.fetch_add(1, Ordering::Release);
}

fn module_unlock() {
    MODULE_REFCOUNT.fetch_sub(1, Ordering::Release);
}

#[implement(IInitializeWithStream, IThumbnailProvider)]
struct SvgThumbnailProvider {
    /// The object is agile: `GetThumbnail` may run in another apartment than `Initialize`.
    stream: Mutex<Option<AgileReference<IStream>>>,
}

impl SvgThumbnailProvider {
    fn new() -> Self {
        module_lock();
        Self {
            stream: Mutex::new(None),
        }
    }
}

impl Drop for SvgThumbnailProvider {
    fn drop(&mut self) {
        module_unlock();
    }
}

impl IInitializeWithStream_Impl for SvgThumbnailProvider_Impl {
    fn Initialize(&self, pstream: Ref<IStream>, _grfmode: u32) -> Result<()> {
        let stream = AgileReference::new(pstream.ok()?)?;
        *self.stream.lock().unwrap_or_else(PoisonError::into_inner) = Some(stream);
        Ok(())
    }
}

impl IThumbnailProvider_Impl for SvgThumbnailProvider_Impl {
    fn GetThumbnail(
        &self,
        cx: u32,
        phbmp: *mut HBITMAP,
        pdwalpha: *mut WTS_ALPHATYPE,
    ) -> Result<()> {
        if phbmp.is_null() || pdwalpha.is_null() {
            return Err(E_POINTER.into());
        }

        let stream = self
            .stream
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .ok_or_else(|| windows::core::Error::from(E_UNEXPECTED))?
            .resolve()?;

        let svg = read_stream(&stream)?;
        let thumbnail =
            raster::render(&svg, cx).ok_or_else(|| windows::core::Error::from(E_FAIL))?;
        let hbitmap = create_hbitmap(&thumbnail)?;

        // SAFETY: both pointers are null-checked at the start of the method; Explorer passes
        // the addresses of its result variables.
        unsafe {
            *phbmp = hbitmap;
            *pdwalpha = WTSAT_ARGB;
        }
        Ok(())
    }
}

fn read_stream(stream: &IStream) -> Result<Vec<u8>> {
    let mut stat = STATSTG::default();
    // SAFETY: `stream` is a valid COM pointer and `stat` lives for the whole call;
    // STATFLAG_NONAME skips allocating a name that would need freeing.
    unsafe { stream.Stat(&mut stat, STATFLAG_NONAME)? };

    if stat.cbSize > svg_settings::MAX_SVG_SIZE {
        return Err(E_FAIL.into());
    }

    let mut buffer = vec![0u8; stat.cbSize as usize];
    let mut filled = 0usize;
    while filled < buffer.len() {
        let mut read = 0u32;
        let remaining = buffer.len() - filled;
        // SAFETY: writes into the `remaining` bytes starting at `filled`, exactly the buffer
        // tail; `read` receives the number of bytes actually read.
        let hr = unsafe {
            stream.Read(
                buffer[filled..].as_mut_ptr().cast::<c_void>(),
                remaining as u32,
                Some(&mut read),
            )
        };
        if hr.is_err() {
            return Err(hr.into());
        }
        if read == 0 {
            break;
        }
        filled += read as usize;
    }
    buffer.truncate(filled);
    Ok(buffer)
}

fn create_hbitmap(thumbnail: &raster::Thumbnail) -> Result<HBITMAP> {
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: thumbnail.width as i32,
            // A negative height makes the DIB top-down, matching the resvg pixel order.
            biHeight: -(thumbnail.height as i32),
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };

    let mut bits: *mut c_void = std::ptr::null_mut();
    // SAFETY: `info` describes a valid 32-bit top-down DIB; `bits` receives the pixel buffer
    // pointer, which is filled below with exactly width*height*4 bytes. DIB_RGB_COLORS needs
    // no hdc or hsection.
    let hbitmap = unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0)? };

    if bits.is_null() {
        // SAFETY: `hbitmap` is a valid handle from a successful CreateDIBSection.
        unsafe {
            let _ = DeleteObject(hbitmap.into());
        }
        return Err(E_FAIL.into());
    }

    // SAFETY: CreateDIBSection allocated width*height*4 bytes at `bits`, and `thumbnail.bgra`
    // has exactly that many (guaranteed by raster::render), so the copy stays in bounds.
    unsafe {
        std::ptr::copy_nonoverlapping(
            thumbnail.bgra.as_ptr(),
            bits.cast::<u8>(),
            thumbnail.bgra.len(),
        );
    }

    Ok(hbitmap)
}

/// Holds a module lock while alive.
#[implement(IClassFactory)]
struct ClassFactory;

impl ClassFactory {
    fn new() -> Self {
        module_lock();
        Self
    }
}

impl Drop for ClassFactory {
    fn drop(&mut self) {
        module_unlock();
    }
}

impl IClassFactory_Impl for ClassFactory_Impl {
    fn CreateInstance(
        &self,
        punkouter: Ref<IUnknown>,
        riid: *const GUID,
        ppvobject: *mut *mut c_void,
    ) -> Result<()> {
        if ppvobject.is_null() {
            return Err(E_POINTER.into());
        }
        // SAFETY: COM guarantees a valid result pointer.
        unsafe { *ppvobject = std::ptr::null_mut() };

        if !punkouter.is_null() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }

        let provider: IUnknown = SvgThumbnailProvider::new().into();
        // SAFETY: `riid` and `ppvobject` come from COM; `query` calls QueryInterface into the
        // provided slot and takes ownership on success.
        unsafe { provider.query(riid, ppvobject).ok() }
    }

    fn LockServer(&self, flock: BOOL) -> Result<()> {
        if flock.as_bool() {
            module_lock();
        } else {
            module_unlock();
        }
        Ok(())
    }
}

/// # Safety
/// Called by the COM runtime; `rclsid`, `riid` and `ppv` are valid pointers.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn DllGetClassObject(
    rclsid: *const GUID,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    if ppv.is_null() || rclsid.is_null() || riid.is_null() {
        return E_POINTER;
    }
    // SAFETY: the pointers are null-checked; COM passes valid addresses.
    unsafe { *ppv = std::ptr::null_mut() };

    // SAFETY: `rclsid` is valid (checked above).
    if unsafe { *rclsid } != CLSID_SVG_THUMBNAIL {
        return CLASS_E_CLASSNOTAVAILABLE;
    }

    let factory: IClassFactory = ClassFactory::new().into();
    // SAFETY: `riid` and `ppv` come from COM; `query` writes the interface into the slot.
    unsafe { factory.query(riid, ppv) }
}

#[unsafe(no_mangle)]
pub extern "system" fn DllCanUnloadNow() -> HRESULT {
    if MODULE_REFCOUNT.load(Ordering::Acquire) == 0 {
        S_OK
    } else {
        S_FALSE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_held_class_factory_keeps_the_module_loaded() {
        let mut slot: *mut c_void = std::ptr::null_mut();
        // SAFETY: both GUIDs are live locals and `slot` is a valid out-pointer for the interface.
        let status =
            unsafe { DllGetClassObject(&CLSID_SVG_THUMBNAIL, &IClassFactory::IID, &raw mut slot) };
        assert_eq!(status, S_OK);
        assert_eq!(DllCanUnloadNow(), S_FALSE);

        // SAFETY: `DllGetClassObject` succeeded, so `slot` owns one reference to an `IClassFactory`.
        drop(unsafe { IClassFactory::from_raw(slot) });
        assert_eq!(DllCanUnloadNow(), S_OK);
    }
}

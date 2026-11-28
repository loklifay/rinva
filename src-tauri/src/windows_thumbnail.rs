use image::DynamicImage;
use windows::{
    Win32::Foundation::SIZE,
    Win32::Graphics::Gdi::*,
    Win32::Graphics::Imaging::{CLSID_WICImagingFactory, IWICImagingFactory},
    Win32::System::Com::*,
    Win32::UI::Shell::*,
    core::{Interface, PCWSTR},
};

/// Thread COM lifetime and what it bounds. The WIC factory lives here because a COM object must
/// not outlive `CoUninitialize` and separate `thread_local`s drop in unspecified order.
struct ComGuard {
    wic: std::cell::RefCell<Option<IWICImagingFactory>>,
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        // Fields drop only after this body, so the factory is released explicitly first.
        self.wic.borrow_mut().take();

        // SAFETY: the guard is created only after a successful `CoInitializeEx` and lives in a
        // thread_local of the same thread, so uninitialization is paired and happens on the
        // thread that initialized.
        unsafe {
            CoUninitialize();
        }
    }
}

thread_local! {
    static COM_GUARD: std::cell::RefCell<Option<ComGuard>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn ensure_com_initialized() -> Result<(), String> {
    COM_GUARD.with(|guard| {
        if guard.borrow().is_none() {
            // SAFETY: there is exactly one initialization per thread, guarded by the thread_local,
            // and `ComGuard` makes the paired `CoUninitialize`. MTA is deliberate: `trash` uses
            // the same apartment, and a mismatch would make it panic.
            unsafe {
                let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
                if hr.is_err() {
                    return Err(format!("COM initialization failed: {:?}", hr));
                }
            }
            *guard.borrow_mut() = Some(ComGuard {
                wic: std::cell::RefCell::new(None),
            });
        }
        Ok(())
    })
}

/// This thread's WIC factory, created once because creation is costly (a CLSID registry lookup).
/// Returns a clone, as the thread re-enters for frame dimensions during decoding.
pub(crate) fn wic_factory() -> Result<IWICImagingFactory, String> {
    ensure_com_initialized()?;

    COM_GUARD.with(|guard| {
        let borrowed = guard.borrow();
        let com = borrowed
            .as_ref()
            .ok_or_else(|| "COM initialization failed".to_string())?;

        if let Some(existing) = com.wic.borrow().as_ref() {
            return Ok(existing.clone());
        }

        // SAFETY: COM is initialized on this thread by the call above; the `windows-rs` wrapper
        // does the reference counting.
        let factory: IWICImagingFactory =
            unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
                .map_err(|e| format!("WIC factory: {e}"))?;

        *com.wic.borrow_mut() = Some(factory.clone());
        Ok(factory)
    })
}

/// Thumbnail from the system cache or by extraction, forced opaque (sources without alpha only).
/// `SIIGBF_THUMBNAILONLY` makes a provider lacking the codec fail instead of returning an icon.
pub fn get_shell_thumbnail_image(
    path: &str,
    width: u32,
    height: u32,
) -> Result<DynamicImage, String> {
    get_image(
        path,
        width,
        height,
        SIIGBF(SIIGBF_RESIZETOFIT.0 | SIIGBF_BIGGERSIZEOK.0 | SIIGBF_THUMBNAILONLY.0),
    )
}

fn get_image(path: &str, width: u32, height: u32, flags: SIIGBF) -> Result<DynamicImage, String> {
    ensure_com_initialized()?;

    // SAFETY: COM is initialized on this thread by the call above. `wide_path` is NUL-terminated
    // and outlives the call. `windows-rs` counts COM objects, and the one resource without such
    // accounting, the HBITMAP, is freed right after reading, before the result is examined.
    unsafe {
        let wide_path = crate::utils::wide_null(path);

        let shell_item: IShellItem = SHCreateItemFromParsingName(PCWSTR(wide_path.as_ptr()), None)
            .map_err(|e| format!("Failed to create shell item: {}", e))?;

        let factory: IShellItemImageFactory = shell_item
            .cast()
            .map_err(|e| format!("Failed to get image factory: {}", e))?;

        let size = SIZE {
            cx: width as i32,
            cy: height as i32,
        };

        let hbitmap = factory
            .GetImage(size, flags)
            .map_err(|e| format!("Failed to get thumbnail: {}", e))?;

        let result = extract_hbitmap_data(hbitmap);
        let _ = DeleteObject(hbitmap.into());
        let bitmap_data = result?;

        let img =
            image::RgbaImage::from_raw(bitmap_data.width, bitmap_data.height, bitmap_data.data)
                .ok_or_else(|| "Failed to create image from bitmap data".to_string())?;

        Ok(DynamicImage::ImageRgba8(img))
    }
}

struct BitmapData {
    data: Vec<u8>,
    width: u32,
    height: u32,
}

/// Reads pixels with `GetDIBits` only: direct DIB bit access is faster, but `GetObjectW` reports a
/// positive `biHeight` even for top-down sections, hiding the row order.
unsafe fn extract_hbitmap_data(hbitmap: HBITMAP) -> Result<BitmapData, String> {
    // SAFETY: `hbitmap` is valid, since `GetImage` just returned it and its owner deletes it only
    // after this function returns. The device context is deleted on every exit path. The pixel
    // buffer is sized from the info request of the same `GetDIBits`, and the same structure is
    // passed to the second call, so it cannot write more.
    unsafe {
        let hdc = CreateCompatibleDC(None);
        if hdc.is_invalid() {
            return Err("Failed to create DC".to_string());
        }

        // The info request needs biBitCount=0, or it fails with ERROR_INVALID_PARAMETER.
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biPlanes: 1,
                biBitCount: 0,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            bmiColors: [RGBQUAD::default()],
        };

        let result = GetDIBits(hdc, hbitmap, 0, 0, None, &mut bmi, DIB_RGB_COLORS);
        if result == 0 || bmi.bmiHeader.biWidth <= 0 {
            let _ = DeleteDC(hdc);
            return Err("Failed to get bitmap info".to_string());
        }

        let width = bmi.bmiHeader.biWidth as u32;
        let height = bmi.bmiHeader.biHeight.unsigned_abs();

        // Dimensions come from a third-party provider, and an allocation failure under
        // `panic = "abort"` kills the process without a log line.
        if !crate::utils::fits_decode_budget(width, height) {
            let _ = DeleteDC(hdc);
            return Err(format!(
                "Shell thumbnail {width}x{height} exceeds the memory budget"
            ));
        }

        let size = width as usize * 4 * height as usize;
        let mut buffer = vec![0u8; size];

        bmi.bmiHeader.biHeight = -(height as i32);
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;
        bmi.bmiHeader.biSizeImage = 0;

        let result = GetDIBits(
            hdc,
            hbitmap,
            0,
            height,
            Some(buffer.as_mut_ptr() as *mut _),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        let _ = DeleteDC(hdc);

        if result == 0 {
            return Err("Failed to get bitmap data".to_string());
        }

        // A provider may leave alpha zero, and this path serves only sources without transparency.
        for chunk in buffer.as_chunks_mut::<4>().0 {
            chunk.swap(0, 2);
            chunk[3] = 255;
        }

        Ok(BitmapData {
            data: buffer,
            width,
            height,
        })
    }
}

pub fn supports_shell_thumbnail(extension: &str) -> bool {
    matches!(
        extension.to_lowercase().as_str(),
        "jpg" | "jpeg" | "png" | "gif" | "bmp" | "webp" | "ico" | "tiff" | "tif"
    )
}

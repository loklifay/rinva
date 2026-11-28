include!("src/dark_icon_resource.rs");

/// The dark icon is a second exe icon resource, so Windows picks the `.ico` frame by size and
/// both tones load through `Image::from_icon_resource`.
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest_dir = std::env::var("CARGO_MANIFEST_DIR")?;
    let icon_path = std::path::Path::new(&manifest_dir).join("icons/icon-dark.ico");
    let escaped_path = icon_path.to_string_lossy().replace('\\', "\\\\");
    println!("cargo:rerun-if-changed=icons/icon-dark.ico");
    println!("cargo:rerun-if-changed=src/dark_icon_resource.rs");

    let windows = tauri_build::WindowsAttributes::new()
        .append_rc_content(format!("{DARK_ICON_RESOURCE_ID} ICON \"{escaped_path}\""));
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))?;
    Ok(())
}

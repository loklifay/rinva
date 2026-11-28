#[cfg(not(target_os = "windows"))]
use crate::error::{CommandError, ErrorCode};
use crate::error::{CommandResult, ErrorContext};

#[cfg(target_os = "windows")]
use base64::{Engine, engine::general_purpose::STANDARD};

/// Shared wrapper over `CryptProtectData`/`CryptUnprotectData`. The system allocates the result
/// with `LocalAlloc`; it must be released with `LocalFree`.
#[cfg(target_os = "windows")]
fn dpapi_run(
    data: &[u8],
    what: &str,
    call: impl FnOnce(
        &windows::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB,
        &mut windows::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB,
    ) -> windows::core::Result<()>,
) -> CommandResult<Vec<u8>> {
    use windows::Win32::Foundation::{HLOCAL, LocalFree};
    use windows::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB;

    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        // The Win32 type requires `*mut`, but DPAPI only reads its input.
        pbData: data.as_ptr() as *mut u8,
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };

    call(&input, &mut output).context(what)?;

    // SAFETY: on success the system wrote into `output` a pointer to a `LocalAlloc` buffer of
    // `cbData` bytes; it is copied and immediately released with the paired `LocalFree`.
    unsafe {
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        let _ = LocalFree(Some(HLOCAL(output.pbData as *mut _)));
        Ok(result)
    }
}

#[cfg(target_os = "windows")]
fn dpapi_protect(data: &[u8]) -> CommandResult<Vec<u8>> {
    use windows::Win32::Security::Cryptography::{CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData};

    dpapi_run(data, "CryptProtectData failed", |input, output| {
        // SAFETY: `input` points at the valid slice `data` for the duration of the call, `output`
        // at our own struct; the system allocates the result buffer.
        unsafe {
            CryptProtectData(
                input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                output,
            )
        }
    })
}

#[cfg(target_os = "windows")]
fn dpapi_unprotect(data: &[u8]) -> CommandResult<Vec<u8>> {
    use windows::Win32::Security::Cryptography::{CRYPTPROTECT_UI_FORBIDDEN, CryptUnprotectData};

    dpapi_run(data, "CryptUnprotectData failed", |input, output| {
        // SAFETY: `input` points at the valid slice `data` for the duration of the call, `output`
        // at our own struct; the system allocates the result buffer.
        unsafe {
            CryptUnprotectData(
                input,
                None,
                None,
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                output,
            )
        }
    })
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub fn encrypt_secret(plaintext: String) -> CommandResult<String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    let encrypted = dpapi_protect(plaintext.as_bytes())?;
    Ok(STANDARD.encode(encrypted))
}

/// Decrypts a secret. Deliberately not a command: the plaintext API key must not reach the
/// WebView.
#[cfg(target_os = "windows")]
pub fn decrypt_secret(encrypted: String) -> CommandResult<String> {
    if encrypted.is_empty() {
        return Ok(String::new());
    }
    let blob = STANDARD.decode(&encrypted).context("Invalid base64")?;
    let decrypted = dpapi_unprotect(&blob)?;
    String::from_utf8(decrypted).context("Decrypted data is not valid UTF-8")
}

// Without DPAPI the command fails; a stub returning plaintext would store the API key as is.
#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub fn encrypt_secret(plaintext: String) -> CommandResult<String> {
    if plaintext.is_empty() {
        return Ok(String::new());
    }
    Err(unsupported_platform())
}

#[cfg(not(target_os = "windows"))]
pub fn decrypt_secret(encrypted: String) -> CommandResult<String> {
    if encrypted.is_empty() {
        return Ok(String::new());
    }
    Err(unsupported_platform())
}

#[cfg(not(target_os = "windows"))]
fn unsupported_platform() -> CommandError {
    CommandError::new(ErrorCode::Internal, "Secret storage requires Windows DPAPI")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypt_empty_returns_empty() {
        assert_eq!(encrypt_secret(String::new()).unwrap(), "");
    }

    #[test]
    fn decrypt_empty_returns_empty() {
        assert_eq!(decrypt_secret(String::new()).unwrap(), "");
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn encrypt_decrypt_roundtrip() {
        let original = "hello world".to_string();
        let encrypted = encrypt_secret(original.clone()).unwrap();
        let decrypted = decrypt_secret(encrypted).unwrap();
        assert_eq!(decrypted, original);
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn encrypt_decrypt_unicode() {
        let original = "Привет мир 🌍".to_string();
        let encrypted = encrypt_secret(original.clone()).unwrap();
        let decrypted = decrypt_secret(encrypted).unwrap();
        assert_eq!(decrypted, original);
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn encrypt_produces_different_output() {
        let plaintext = "sensitive data".to_string();
        let encrypted = encrypt_secret(plaintext.clone()).unwrap();
        assert_ne!(encrypted, plaintext);
    }

    #[test]
    #[cfg(not(target_os = "windows"))]
    fn secrets_are_refused_without_dpapi() {
        assert!(encrypt_secret("sensitive data".to_string()).is_err());
        assert!(decrypt_secret("stored".to_string()).is_err());
    }

    #[test]
    #[cfg(target_os = "windows")]
    fn decrypt_invalid_base64_fails() {
        assert!(decrypt_secret("not-valid-base64!!!".to_string()).is_err());
    }
}

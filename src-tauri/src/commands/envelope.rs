//! Binary envelope of designer commands: `[u32 LE JSON length][JSON params][raw bytes]`.
//!
//! Bytes travel raw: JSON arrays cost about 4x and base64 33 %.

use crate::error::CommandResult;
use tauri::ipc::{InvokeBody, Request};

const HEADER_LEN: usize = 4;

pub(crate) fn split_payload(body: &[u8]) -> CommandResult<(&[u8], &[u8])> {
    let header: [u8; HEADER_LEN] = body
        .get(..HEADER_LEN)
        .and_then(|b| b.try_into().ok())
        .ok_or("Designer payload is shorter than its header")?;
    let json_end = HEADER_LEN
        .checked_add(u32::from_le_bytes(header) as usize)
        .ok_or("Designer payload declares an impossible parameter length")?;
    let json = body
        .get(HEADER_LEN..json_end)
        .ok_or("Designer payload is shorter than its declared parameters")?;
    Ok((json, &body[json_end..]))
}

/// Parses a request envelope. The tail is copied: [`Request`] only borrows the body, while
/// `spawn_blocking` needs owned bytes.
pub(crate) fn unpack_call<T: serde::de::DeserializeOwned>(
    request: &Request<'_>,
) -> CommandResult<(T, Vec<u8>)> {
    unpack_call_checked(request, |_, _| Ok(()))
}

/// Like [`unpack_call`], but `check` validates the params against the tail before the tail is
/// copied, so a rejection by declared sizes does not double the received bytes in memory.
pub(crate) fn unpack_call_checked<T: serde::de::DeserializeOwned>(
    request: &Request<'_>,
    check: impl FnOnce(&T, &[u8]) -> CommandResult<()>,
) -> CommandResult<(T, Vec<u8>)> {
    let InvokeBody::Raw(body) = request.body() else {
        return Err("Designer commands expect a binary payload, got JSON".into());
    };
    let (json, tail) = split_payload(body)?;
    let args = serde_json::from_slice::<T>(json)?;
    check(&args, tail)?;
    Ok((args, tail.to_vec()))
}

/// Cuts a tail into consecutive parts of the declared lengths, which must cover it exactly.
pub(crate) fn split_parts(
    tail: &[u8],
    lengths: impl IntoIterator<Item = usize>,
) -> CommandResult<Vec<&[u8]>> {
    let mut rest = tail;
    let mut parts = Vec::new();
    for length in lengths {
        let (part, after) = rest
            .split_at_checked(length)
            .ok_or("Designer payload is shorter than its declared parts")?;
        parts.push(part);
        rest = after;
    }
    if !rest.is_empty() {
        return Err("Designer payload is longer than its declared parts".into());
    }
    Ok(parts)
}

/// Builds the reply in one buffer; `fill` must append exactly `tail_len` bytes. A failed
/// reservation is an error, not an abort.
pub(crate) fn pack_reply_with<T: serde::Serialize>(
    value: &T,
    tail_len: usize,
    fill: impl FnOnce(&mut Vec<u8>) -> CommandResult<()>,
) -> CommandResult<Vec<u8>> {
    let json = serde_json::to_vec(value)?;
    let len = u32::try_from(json.len()).map_err(|_| "Reply parameters are too large")?;
    let total = HEADER_LEN
        .checked_add(json.len())
        .and_then(|head| head.checked_add(tail_len))
        .ok_or("Reply is too large")?;
    let mut out = Vec::new();
    out.try_reserve_exact(total)
        .map_err(|_| "Not enough memory for the reply")?;
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(&json);
    fill(&mut out)?;
    if out.len() != total {
        return Err("Reply tail does not match its declared length".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    // The reference bytes are duplicated in the frontend test designerService.test.ts.
    #[test]
    fn envelope_splits_params_and_image() {
        let payload: Vec<u8> = vec![
            2, 0, 0, 0, // JSON length
            b'{', b'}', // JSON params
            0x89, b'P', b'N', b'G', // image bytes
        ];

        let (json, image) = split_payload(&payload).expect("split");
        assert_eq!(json, b"{}");
        assert_eq!(image, &[0x89, b'P', b'N', b'G']);
    }

    #[test]
    fn envelope_allows_an_empty_image_block() {
        let payload: Vec<u8> = vec![2, 0, 0, 0, b'{', b'}'];
        let (json, image) = split_payload(&payload).expect("split");
        assert_eq!(json, b"{}");
        assert!(
            image.is_empty(),
            "an empty image is the decoder's concern, not the envelope's"
        );
    }

    #[test]
    fn envelope_rejects_truncated_payloads() {
        assert!(
            split_payload(&[1, 2, 3]).is_err(),
            "shorter than the header"
        );

        let mut short = 32u32.to_le_bytes().to_vec();
        short.extend_from_slice(b"{}");
        assert!(
            split_payload(&short).is_err(),
            "the declared parameter length exceeds the envelope itself"
        );
    }

    #[test]
    fn parts_must_cover_the_tail_exactly() {
        assert_eq!(
            split_parts(b"onetwo", [3, 0, 3]).expect("split"),
            [&b"one"[..], b"", b"two"]
        );
        assert!(split_parts(b"onetwo", [3, 4]).is_err());
        assert!(split_parts(b"onetwo", [3, 2]).is_err(), "one byte is left");
        assert!(split_parts(b"onetwo", [3, usize::MAX]).is_err());
    }

    #[test]
    fn reply_round_trips_through_the_same_split() {
        let packed = pack_reply_with(&serde_json::json!({ "ok": true }), 4, |out| {
            out.extend_from_slice(b"tail");
            Ok(())
        })
        .expect("pack");
        let (json, tail) = split_payload(&packed).expect("split");
        assert_eq!(json, br#"{"ok":true}"#);
        assert_eq!(tail, b"tail");
    }

    #[test]
    fn reply_rejects_a_tail_of_another_length() {
        for written in [&b"tai"[..], &b"tails"[..]] {
            let packed = pack_reply_with(&serde_json::json!({}), 4, |out| {
                out.extend_from_slice(written);
                Ok(())
            });
            assert!(
                packed.is_err(),
                "tail of length {} where 4 were declared",
                written.len()
            );
        }
    }
}

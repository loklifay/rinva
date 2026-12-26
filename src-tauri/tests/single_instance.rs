// Clippy treats only `#[test]` functions as test code, so helpers need the allow.
#![allow(clippy::expect_used, clippy::unwrap_used)]

use rinva_lib::single_instance::{Launch, MAX_MESSAGE_BYTES, Request, claim, instance_key};

fn request(name: &str) -> Request {
    Request {
        cwd: r"C:\Фото\входящие".to_string(),
        args: vec![
            r"C:\Program Files\Rinva\rinva.exe".to_string(),
            name.to_string(),
            String::new(),
        ],
    }
}

#[test]
fn a_request_survives_encoding() {
    let request = request("снимок 1.png");

    assert_eq!(Request::decode(&request.encode()), Ok(request));
}

#[cfg(windows)]
#[test]
fn an_argument_with_an_unpaired_surrogate_is_skipped() {
    use std::os::windows::ffi::OsStringExt;

    let unpaired = std::ffi::OsString::from_wide(&[0x61, 0xd800, 0x2e, 0x70, 0x6e, 0x67]);

    let request = Request::new(
        std::path::Path::new(r"C:\Фото"),
        [unpaired.clone(), unpaired, "снимок.png".into()],
    );

    assert_eq!(request.cwd, r"C:\Фото");
    assert_eq!(request.args, ["a\u{fffd}.png", "снимок.png"]);
}

#[test]
fn every_truncated_or_extended_message_is_rejected() {
    let message = request("a.png").encode();

    for length in 0..message.len() {
        assert!(
            Request::decode(&message[..length]).is_err(),
            "a prefix of {length} bytes must not decode"
        );
    }
    let mut extended = message.clone();
    extended.push(0);
    assert!(Request::decode(&extended).is_err());
}

#[test]
fn garbage_is_rejected_without_allocating_from_its_header() {
    let mut huge_count = b"RNV1".to_vec();
    huge_count.extend_from_slice(&u32::MAX.to_le_bytes());
    let mut invalid_text = b"RNV1".to_vec();
    invalid_text.extend_from_slice(&1u32.to_le_bytes());
    invalid_text.extend_from_slice(&2u32.to_le_bytes());
    invalid_text.extend_from_slice(&[0xff, 0xfe]);
    let mut no_strings = b"RNV1".to_vec();
    no_strings.extend_from_slice(&0u32.to_le_bytes());

    for garbage in [
        b"GET / HTTP/1.1\r\n\r\n".to_vec(),
        huge_count,
        invalid_text,
        no_strings,
        vec![0; MAX_MESSAGE_BYTES + 1],
    ] {
        assert!(Request::decode(&garbage).is_err(), "{garbage:?}");
    }
}

#[test]
fn a_message_over_the_limit_is_rejected_even_if_well_formed() {
    let request = request(&"a".repeat(MAX_MESSAGE_BYTES));

    assert!(Request::decode(&request.encode()).is_err());
}

#[test]
fn different_roots_get_different_instances() {
    let dir = tempfile::tempdir().expect("tempdir");
    let installed = dir.path().join("installed");
    let portable = dir.path().join("portable").join("data");
    std::fs::create_dir_all(&installed).expect("create installed root");

    assert_ne!(
        instance_key(&installed).expect("installed key"),
        instance_key(&portable).expect("portable key")
    );
}

#[cfg(windows)]
#[test]
fn every_spelling_of_a_root_gets_the_same_instance() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().join("Portable").join("data");
    let key = instance_key(&root).expect("key before the root exists");

    std::fs::create_dir_all(&root).expect("create root");

    for spelling in [
        root.clone(),
        root.to_string_lossy().to_uppercase().into(),
        root.to_string_lossy().replace('\\', "/").into(),
        root.join("..").join("DATA"),
    ] {
        assert_eq!(
            instance_key(&spelling).expect("key"),
            key,
            "{}",
            spelling.display()
        );
    }
}

/// Each launch runs on its own thread because a mutex belongs to the thread that took it.
#[cfg(windows)]
#[test]
fn a_launch_with_the_same_root_reaches_the_owner() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().to_path_buf();
    let Launch::Primary(mut owner) = claim(&root, &request("owner.png")) else {
        panic!("the first launch must own the root");
    };
    let requests = owner.take_requests().expect("the owner listens");

    let launches: Vec<_> = (0..4)
        .map(|index| {
            let root = root.clone();
            std::thread::spawn(move || {
                matches!(
                    claim(&root, &request(&format!("{index}.png"))),
                    Launch::Forwarded
                )
            })
        })
        .collect();
    for launch in launches {
        assert!(
            launch.join().expect("launch thread"),
            "the launch must forward"
        );
    }

    let mut received: Vec<_> = (0..4)
        .map(|_| {
            requests
                .recv_timeout(std::time::Duration::from_secs(5))
                .expect("forwarded request")
                .args[1]
                .clone()
        })
        .collect();
    received.sort();
    assert_eq!(received, ["0.png", "1.png", "2.png", "3.png"]);
}

#[cfg(windows)]
#[test]
fn a_launch_with_another_root_runs_on_its_own() {
    let dir = tempfile::tempdir().expect("tempdir");
    let installed = dir.path().join("installed");
    let portable = dir.path().join("portable");
    let Launch::Primary(_owner) = claim(&installed, &request("a.png")) else {
        panic!("the first launch must own its root");
    };

    let other = std::thread::spawn(move || {
        matches!(claim(&portable, &request("b.png")), Launch::Primary(_))
    });

    assert!(other.join().expect("launch thread"));
}

#[cfg(windows)]
#[test]
fn a_root_left_by_an_ended_owner_is_taken_over() {
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path().to_path_buf();
    let ended_root = root.clone();
    // Leaking keeps the mutex unreleased when the owner thread ends, as in a crashed process.
    let owned = std::thread::spawn(move || match claim(&ended_root, &request("a.png")) {
        Launch::Primary(owner) => {
            Box::leak(Box::new(owner));
            true
        }
        Launch::Forwarded => false,
    });
    assert!(
        owned.join().expect("owner thread"),
        "the first launch must own the root"
    );

    let next =
        std::thread::spawn(move || matches!(claim(&root, &request("b.png")), Launch::Primary(_)));

    assert!(next.join().expect("launch thread"));
}

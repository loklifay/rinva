//! One running process per storage root. A launch whose root is already owned hands its command
//! line to the owner and exits, so an installed and a portable copy run side by side.

use sha2::{Digest, Sha256};
use std::ffi::OsString;
use std::path::Path;
use std::sync::mpsc;

/// Above any real launch: a command line and a working directory of 32,767 UTF-16 units each.
pub const MAX_MESSAGE_BYTES: usize = 256 * 1024;

const MAGIC: &[u8; 4] = b"RNV1";

/// Command line of a launch that found its root already owned.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub cwd: String,
    /// Argument zero is the executable.
    pub args: Vec<String>,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("malformed instance request: {0}")]
pub struct MalformedRequest(&'static str);

impl Request {
    /// The command line and working directory of this process.
    pub fn current() -> Self {
        Self::new(
            &std::env::current_dir().unwrap_or_default(),
            std::env::args_os(),
        )
    }

    /// Skips arguments that are not valid Unicode: paths are passed around as UTF-8 text.
    pub fn new(cwd: &Path, args: impl IntoIterator<Item = OsString>) -> Self {
        let mut args = args.into_iter();
        let executable = args
            .next()
            .map(|executable| executable.to_string_lossy().into_owned());
        let files = args.filter_map(|arg| {
            arg.into_string()
                .inspect_err(|arg| {
                    tracing::warn!("skipped a launch argument that is not valid Unicode: {arg:?}");
                })
                .ok()
        });
        Self {
            cwd: cwd.to_string_lossy().into_owned(),
            args: executable.into_iter().chain(files).collect(),
        }
    }

    /// Magic, string count, then each string as a little-endian `u32` length and UTF-8 bytes.
    /// The working directory comes first.
    pub fn encode(&self) -> Vec<u8> {
        let strings = std::iter::once(&self.cwd).chain(&self.args);
        let mut bytes = MAGIC.to_vec();
        push_length(&mut bytes, self.args.len() + 1);
        for string in strings {
            push_length(&mut bytes, string.len());
            bytes.extend_from_slice(string.as_bytes());
        }
        bytes
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, MalformedRequest> {
        if bytes.len() > MAX_MESSAGE_BYTES {
            return Err(MalformedRequest("too long"));
        }
        let mut rest = bytes
            .strip_prefix(MAGIC.as_slice())
            .ok_or(MalformedRequest("unknown format"))?;
        let count = take_length(&mut rest)?;
        // The count is untrusted, so nothing is reserved from it: each string consumes input.
        let mut strings = Vec::new();
        for _ in 0..count {
            let length = take_length(&mut rest)?;
            let (text, tail) = rest
                .split_at_checked(length)
                .ok_or(MalformedRequest("truncated string"))?;
            let text = std::str::from_utf8(text).map_err(|_| MalformedRequest("invalid UTF-8"))?;
            strings.push(text.to_owned());
            rest = tail;
        }
        if !rest.is_empty() {
            return Err(MalformedRequest("trailing bytes"));
        }
        let mut strings = strings.into_iter();
        let cwd = strings
            .next()
            .ok_or(MalformedRequest("no working directory"))?;
        Ok(Self {
            cwd,
            args: strings.collect(),
        })
    }
}

/// A length beyond `u32` saturates and makes the message malformed for the receiver.
fn push_length(bytes: &mut Vec<u8>, length: usize) {
    let length = u32::try_from(length).unwrap_or(u32::MAX);
    bytes.extend_from_slice(&length.to_le_bytes());
}

fn take_length(rest: &mut &[u8]) -> Result<usize, MalformedRequest> {
    let (head, tail) = rest
        .split_first_chunk::<4>()
        .ok_or(MalformedRequest("truncated length"))?;
    *rest = tail;
    usize::try_from(u32::from_le_bytes(*head)).map_err(|_| MalformedRequest("length overflow"))
}

#[must_use]
pub enum Launch {
    /// This process owns the root and runs the application.
    Primary(Instance),
    /// The owner received the command line, or could not be reached in time. The process exits.
    Forwarded,
}

/// Ownership of the root for the life of the process.
pub struct Instance {
    _guard: Option<platform::Guard>,
    requests: Option<mpsc::Receiver<Request>>,
}

impl Instance {
    /// Runs without ownership when the platform objects cannot be created.
    pub fn unguarded() -> Self {
        Self {
            _guard: None,
            requests: None,
        }
    }

    /// Requests from later launches. Those that arrive before this is taken stay queued.
    pub fn take_requests(&mut self) -> Option<mpsc::Receiver<Request>> {
        self.requests.take()
    }
}

/// Becomes the owner of `root` or hands `request` to the process that owns it.
pub fn claim(root: &Path, request: &Request) -> Launch {
    platform::claim(root, request)
}

/// Name suffix shared by every spelling of `root` for the current user and session.
pub fn instance_key(root: &Path) -> std::io::Result<String> {
    platform::scope().map(|scope| key_for(&scope, root))
}

fn key_for(scope: &str, root: &Path) -> String {
    let digest = Sha256::digest(format!("{scope}\n{}", normalized_root(root)).as_bytes());
    digest
        .iter()
        .take(16)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Resolves links, short names and case. The root may not exist yet, so the nearest existing
/// ancestor is canonicalized and the rest appended.
fn normalized_root(root: &Path) -> String {
    let absolute = std::path::absolute(root).unwrap_or_else(|_| root.to_path_buf());
    let resolved = absolute
        .ancestors()
        .find_map(|ancestor| {
            let canonical = std::fs::canonicalize(ancestor).ok()?;
            let tail = absolute.strip_prefix(ancestor).ok()?;
            // `join("")` appends a separator, which would split the key of an existing root.
            Some(if tail.as_os_str().is_empty() {
                canonical
            } else {
                canonical.join(tail)
            })
        })
        .unwrap_or(absolute);
    crate::utils::path_compare_key(&resolved)
}

#[cfg(windows)]
pub(crate) use platform::current_user_sid;

#[cfg(windows)]
mod platform {
    use super::{Instance, Launch, MAX_MESSAGE_BYTES, Request, key_for};
    use std::fs::File;
    use std::io::{Read, Write};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::Path;
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{
        ERROR_NO_DATA, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, LocalFree, WAIT_ABANDONED,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    };
    use windows::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND, SECURITY_IDENTIFICATION,
    };
    use windows::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeServerProcessId, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };
    use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    use windows::Win32::System::Threading::{
        CreateMutexW, GetCurrentProcess, GetCurrentProcessId, OpenProcessToken, ReleaseMutex,
        WaitForSingleObject,
    };
    use windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow;
    use windows::core::{HSTRING, Owned, PWSTR};

    /// How long a launch keeps trying to reach the owner, which may still be starting.
    const FORWARD_TIMEOUT: Duration = Duration::from_secs(5);

    const RETRY_INTERVAL: Duration = Duration::from_millis(20);

    const PIPE_BUFFER_BYTES: u32 = 64 * 1024;

    /// Owns the named mutex. One left abandoned by a crashed process is taken over.
    pub struct Guard {
        mutex: Owned<HANDLE>,
    }

    impl Drop for Guard {
        fn drop(&mut self) {
            // SAFETY: the handle stays open while `Owned` holds it. On a thread that does not own
            // the mutex the call fails harmlessly and `Owned` still closes the handle.
            let _ = unsafe { ReleaseMutex(*self.mutex) };
        }
    }

    pub fn scope() -> std::io::Result<String> {
        scope_of(&current_user_sid()?)
    }

    /// The pipe namespace is shared by all sessions, so the session joins the user in the key.
    fn scope_of(user: &str) -> std::io::Result<String> {
        let mut session = 0;
        // SAFETY: `session` is a local `u32` that the call fills.
        unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) }?;
        Ok(format!("{user}\n{session}"))
    }

    pub fn claim(root: &Path, request: &Request) -> Launch {
        let (user, scope) =
            match current_user_sid().and_then(|user| scope_of(&user).map(|scope| (user, scope))) {
                Ok(identity) => identity,
                Err(error) => return unguarded(&error),
            };
        let key = key_for(&scope, root);
        let mutex_name = HSTRING::from(format!(r"Local\rinva-instance-{key}"));
        let pipe_name = HSTRING::from(format!(r"\\.\pipe\rinva-instance-{key}"));

        // SAFETY: the name is a NUL-terminated `HSTRING` that outlives the call, and the
        // returned handle goes straight to `Owned`, which closes it once.
        let mutex = match unsafe {
            CreateMutexW(None, false, &mutex_name).map(|mutex| Owned::new(mutex))
        } {
            Ok(mutex) => mutex,
            Err(error) => return unguarded(&error),
        };
        let message = request.encode();
        let deadline = Instant::now() + FORWARD_TIMEOUT;
        loop {
            // SAFETY: the mutex handle is open while `Owned` holds it. A zero timeout only polls.
            let waited = unsafe { WaitForSingleObject(*mutex, 0) };
            if waited == WAIT_OBJECT_0 || waited == WAIT_ABANDONED {
                if waited == WAIT_ABANDONED {
                    tracing::info!(
                        "the previous instance of this profile ended without releasing it"
                    );
                }
                return Launch::Primary(own(mutex, &pipe_name, &user));
            }
            if waited != WAIT_TIMEOUT {
                return unguarded(&windows::core::Error::from_thread());
            }
            let delivered = match connect(&pipe_name) {
                Ok(pipe) => deliver(pipe, message.clone(), deadline),
                Err(error) => Err(Delivery::Retry(error)),
            };
            match delivered {
                Ok(()) => return Launch::Forwarded,
                Err(Delivery::TimedOut) => {
                    tracing::warn!("the running instance did not take the command line in time");
                    return Launch::Forwarded;
                }
                Err(Delivery::Retry(error)) if Instant::now() >= deadline => {
                    tracing::warn!(
                        "the running instance cannot be reached, the launch is dropped: {error}"
                    );
                    return Launch::Forwarded;
                }
                Err(Delivery::Retry(_)) => std::thread::sleep(RETRY_INTERVAL),
            }
        }
    }

    fn unguarded(error: &dyn std::fmt::Display) -> Launch {
        tracing::warn!("single-instance check is unavailable, running unguarded: {error}");
        Launch::Primary(Instance::unguarded())
    }

    fn own(mutex: Owned<HANDLE>, pipe_name: &HSTRING, user: &str) -> Instance {
        let requests = match create_pipe(pipe_name, user, true) {
            Ok(pipe) => listen(pipe, pipe_name.clone(), user.to_owned()),
            Err(error) => {
                tracing::warn!(
                    "cannot open the instance channel, later launches of this profile will not reach this window: {error}"
                );
                None
            }
        };
        Instance {
            _guard: Some(Guard { mutex }),
            requests,
        }
    }

    /// Only the current user may connect, and only from this machine.
    fn create_pipe(name: &HSTRING, user: &str, first: bool) -> windows::core::Result<OwnedHandle> {
        let sddl = HSTRING::from(format!("D:P(A;;GA;;;{user})"));
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        // SAFETY: the SDDL string is a NUL-terminated `HSTRING` that outlives the call.
        // `descriptor` receives a `LocalAlloc` buffer, freed below.
        unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                &sddl,
                SDDL_REVISION_1,
                &mut descriptor,
                None,
            )
        }?;
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: false.into(),
        };
        let mut open_mode = PIPE_ACCESS_INBOUND;
        // Fails if any process already holds the name, so the channel cannot be preempted.
        if first {
            open_mode |= FILE_FLAG_FIRST_PIPE_INSTANCE;
        }
        // SAFETY: the name is a NUL-terminated `HSTRING` and `attributes` points to a descriptor
        // that stays allocated for the call. The kernel copies the descriptor into the pipe.
        let pipe = unsafe {
            CreateNamedPipeW(
                name,
                open_mode,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                0,
                PIPE_BUFFER_BYTES,
                0,
                Some(&attributes),
            )
        };
        let created = if pipe.is_invalid() {
            Err(windows::core::Error::from_thread())
        } else {
            Ok(pipe)
        };
        // SAFETY: the descriptor came from the conversion above and nothing refers to it after
        // `CreateNamedPipeW` returned.
        unsafe { LocalFree(Some(HLOCAL(descriptor.0))) };
        // SAFETY: the handle is a fresh pipe instance that nothing else owns.
        created.map(|pipe| unsafe { OwnedHandle::from_raw_handle(pipe.0) })
    }

    fn listen(first: OwnedHandle, name: HSTRING, user: String) -> Option<mpsc::Receiver<Request>> {
        let (sender, receiver) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("instance-channel".into())
            .spawn(move || serve(first, &name, &user, &sender));
        match spawned {
            Ok(_) => Some(receiver),
            Err(error) => {
                tracing::warn!("failed to start the instance channel thread: {error}");
                None
            }
        }
    }

    /// Runs for the life of the process. The next pipe instance exists before the current one is read.
    fn serve(mut pipe: OwnedHandle, name: &HSTRING, user: &str, sender: &mpsc::Sender<Request>) {
        loop {
            // SAFETY: `pipe` is an open synchronous pipe instance, so no `OVERLAPPED` is needed.
            let connected = unsafe { ConnectNamedPipe(HANDLE(pipe.as_raw_handle()), None) };
            let next = match create_pipe(name, user, false) {
                Ok(next) => next,
                Err(error) => {
                    tracing::warn!("the instance channel stopped: {error}");
                    return;
                }
            };
            let client = std::mem::replace(&mut pipe, next);
            match connected {
                Ok(()) => receive(File::from(client), sender),
                Err(error) if error.code() == ERROR_PIPE_CONNECTED.to_hresult() => {
                    receive(File::from(client), sender);
                }
                // The client closed before the owner accepted it.
                Err(error) if error.code() == ERROR_NO_DATA.to_hresult() => {}
                Err(error) => {
                    tracing::warn!("the instance channel stopped: {error}");
                    return;
                }
            }
        }
    }

    fn receive(client: File, sender: &mpsc::Sender<Request>) {
        let mut bytes = Vec::new();
        if let Err(error) = client
            .take(MAX_MESSAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
        {
            tracing::warn!("failed to read a forwarded launch: {error}");
            return;
        }
        match Request::decode(&bytes) {
            Ok(request) => {
                let _ = sender.send(request);
            }
            Err(error) => tracing::warn!("ignored a forwarded launch: {error}"),
        }
    }

    enum Delivery {
        Retry(std::io::Error),
        TimedOut,
    }

    fn connect(name: &HSTRING) -> std::io::Result<File> {
        // Identification level keeps a server that is not the owner from acting as this user.
        let pipe = std::fs::OpenOptions::new()
            .write(true)
            .security_qos_flags(SECURITY_IDENTIFICATION.0)
            .open(name.to_os_string())?;
        let mut owner = 0;
        // SAFETY: the handle is an open pipe client and `owner` is a local `u32` the call fills.
        if unsafe { GetNamedPipeServerProcessId(HANDLE(pipe.as_raw_handle()), &mut owner) }.is_ok()
        {
            // SAFETY: the call takes a process id by value. Failure leaves focus to Windows.
            let _ = unsafe { AllowSetForegroundWindow(owner) };
        }
        Ok(pipe)
    }

    /// Writes on its own thread: a stalled owner would block it without limit.
    fn deliver(mut pipe: File, message: Vec<u8>, deadline: Instant) -> Result<(), Delivery> {
        let (done, outcome) = mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("instance-forward".into())
            .spawn(move || {
                // `sync_all` returns once the owner has read the whole message.
                let written = pipe.write_all(&message).and_then(|()| pipe.sync_all());
                let _ = done.send(written);
            });
        if let Err(error) = spawned {
            return Err(Delivery::Retry(error));
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        match outcome.recv_timeout(remaining.max(RETRY_INTERVAL)) {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(Delivery::Retry(error)),
            Err(_) => Err(Delivery::TimedOut),
        }
    }

    pub fn current_user_sid() -> std::io::Result<String> {
        let mut token = HANDLE::default();
        // SAFETY: the pseudo handle of the current process needs no closing. The token handle
        // goes straight to `Owned`, which closes it once.
        let token = unsafe {
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)?;
            Owned::new(token)
        };
        let mut length = 0;
        // SAFETY: an empty buffer only asks for the size, so the expected failure is ignored.
        let _ = unsafe { GetTokenInformation(*token, TokenUser, None, 0, &mut length) };
        // `u64` elements align the buffer for the pointers inside `TOKEN_USER`.
        let mut buffer = vec![0u64; (length as usize).div_ceil(size_of::<u64>())];
        // SAFETY: the buffer holds at least `length` bytes and is 8-byte aligned.
        unsafe {
            GetTokenInformation(
                *token,
                TokenUser,
                Some(buffer.as_mut_ptr().cast()),
                length,
                &mut length,
            )
        }?;
        // SAFETY: the call filled the buffer with a `TOKEN_USER` whose SID points into the same
        // buffer, which lives until the end of the function.
        let sid = unsafe { (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid };
        let mut text = PWSTR::null();
        // SAFETY: the SID is valid as above. `text` receives a `LocalAlloc` string, freed below.
        unsafe { ConvertSidToStringSidW(sid, &mut text) }?;
        // SAFETY: the conversion returned a NUL-terminated UTF-16 string.
        let converted = unsafe { text.to_string() };
        // SAFETY: the string came from the conversion and is not used after this call.
        unsafe { LocalFree(Some(HLOCAL(text.0.cast()))) };
        converted.map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))
    }
}

#[cfg(not(windows))]
mod platform {
    use super::{Instance, Launch, Request};
    use std::path::Path;

    pub struct Guard;

    pub fn scope() -> std::io::Result<String> {
        Ok(String::new())
    }

    pub fn claim(_root: &Path, _request: &Request) -> Launch {
        Launch::Primary(Instance::unguarded())
    }
}

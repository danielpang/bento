//! An SSH tunnel to a machine's Bento: `ssh -N -L <local>:127.0.0.1:<remote>`
//! on a free loopback port, restarted with backoff when it drops, killed when
//! dropped. The login shell's PATH finds the person's ssh, and ssh reads their
//! own config and agent, so a host that works in Terminal works here.

use std::io::Read;
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::shell_env;

/// How long ssh gets to connect, authenticate and open the forward.
const CONNECT_LIMIT: Duration = Duration::from_secs(30);
const MAX_BACKOFF: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Failure {
    /// The host's key changed or cannot be checked: only the person can decide.
    HostKey,
    /// No key or agent the host accepts.
    Auth,
    Unresolved,
    Refused,
    TimedOut,
    /// Anything else ssh said, last line first.
    Other(String),
}

impl Failure {
    /// Retrying cannot help these until the person changes something.
    pub fn needs_person(&self) -> bool {
        matches!(self, Failure::HostKey | Failure::Auth)
    }

    pub fn sentence(&self, target: &str) -> String {
        match self {
            Failure::HostKey => format!("The host key for {target} does not match the one this Mac knows. Check it in Terminal with ssh {target}."),
            Failure::Auth => format!("{target} refused this Mac's SSH keys. Check that ssh {target} works in Terminal without a password."),
            Failure::Unresolved => format!("Could not find {target}. Check the host name."),
            Failure::Refused => format!("{target} refused the SSH connection. Is SSH running there?"),
            Failure::TimedOut => format!("{target} did not answer over SSH."),
            Failure::Other(line) if line.is_empty() => "The SSH connection closed.".into(),
            Failure::Other(line) => format!("SSH stopped: {line}"),
        }
    }
}

/// Reads ssh's stderr. The last line is usually the reason.
pub fn classify(stderr: &str) -> Failure {
    let text = stderr.to_ascii_lowercase();
    if text.contains("host key verification failed") || text.contains("remote host identification has changed") {
        Failure::HostKey
    } else if text.contains("permission denied") || text.contains("too many authentication failures") {
        Failure::Auth
    } else if text.contains("could not resolve hostname") || text.contains("name or service not known") {
        Failure::Unresolved
    } else if text.contains("connection refused") && !text.contains("channel") {
        Failure::Refused
    } else if text.contains("timed out") {
        Failure::TimedOut
    } else {
        let last = stderr.lines().map(str::trim).rfind(|l| !l.is_empty() && !l.starts_with("Warning: Permanently added")).unwrap_or("");
        Failure::Other(last.to_owned())
    }
}

/// A target ssh would read as an option, or that hides a second argument, is refused.
pub fn valid_target(target: &str) -> bool {
    !target.is_empty() && !target.starts_with('-') && !target.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// `user@host` or `user@host:port`. The port, when given, is ssh's own.
pub fn split_target(target: &str) -> (&str, Option<u16>) {
    match target.rsplit_once(':') {
        Some((host, port)) if !host.contains(':') => match port.parse::<u16>() {
            Ok(p) => (host, Some(p)),
            Err(_) => (target, None),
        },
        _ => (target, None),
    }
}

pub fn ssh_args(target: &str, local_port: u16, remote_port: u16) -> Vec<String> {
    let (host, ssh_port) = split_target(target);
    let mut args: Vec<String> = vec![
        "-N".into(),
        "-L".into(),
        format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"),
        "-o".into(),
        "ExitOnForwardFailure=yes".into(),
        "-o".into(),
        "BatchMode=yes".into(),
        "-o".into(),
        "ServerAliveInterval=15".into(),
        "-o".into(),
        "ConnectTimeout=15".into(),
        // A first connection is trusted as Terminal's "yes" would trust it; a changed key never is.
        "-o".into(),
        "StrictHostKeyChecking=accept-new".into(),
    ];
    if let Some(p) = ssh_port {
        args.push("-p".into());
        args.push(p.to_string());
    }
    // Ends option parsing, so a host can never be read as a flag.
    args.push("--".into());
    args.push(host.to_owned());
    args
}

/// 1, 2, 4, ... seconds, at most a minute; back to one once the tunnel stays up.
#[derive(Debug, Default)]
pub struct Backoff {
    attempt: u32,
}

impl Backoff {
    pub fn next(&mut self) -> Duration {
        let wait = Duration::from_secs(1u64 << self.attempt.min(6)).min(MAX_BACKOFF);
        self.attempt += 1;
        wait
    }

    pub fn reset(&mut self) {
        self.attempt = 0;
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    Connecting,
    Up(u16),
    /// `retry_in` is None when the tunnel gave up and waits for the person.
    Down { failure: Failure, retry_in: Option<Duration> },
}

pub struct Tunnel {
    stop: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
}

impl Tunnel {
    pub fn start(target: String, remote_port: u16, on_event: impl Fn(Event) + Send + 'static) -> Tunnel {
        let stop = Arc::new(AtomicBool::new(false));
        let child: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));
        let (stopped, held) = (stop.clone(), child.clone());
        let _ = std::thread::Builder::new().name("bento-ssh".into()).spawn(move || run(&target, remote_port, &stopped, &held, &on_event));
        Tunnel { stop, child }
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(mut c) = self.child.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        self.stop();
    }
}

fn free_port() -> Option<u16> {
    TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).ok()?.local_addr().ok().map(|a| a.port())
}

fn run(target: &str, remote_port: u16, stop: &AtomicBool, held: &Mutex<Option<Child>>, on_event: &dyn Fn(Event)) {
    let mut backoff = Backoff::default();
    while !stop.load(Ordering::SeqCst) {
        on_event(Event::Connecting);
        let failure = match free_port() {
            Some(port) => attempt(target, port, remote_port, stop, held, on_event, &mut backoff),
            None => Failure::Other("no free local port".into()),
        };
        if stop.load(Ordering::SeqCst) {
            return;
        }
        if failure.needs_person() {
            on_event(Event::Down { failure, retry_in: None });
            return;
        }
        let wait = backoff.next();
        on_event(Event::Down { failure, retry_in: Some(wait) });
        let until = Instant::now() + wait;
        while Instant::now() < until && !stop.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

/// One ssh process, from spawn to exit. Returns why it ended.
fn attempt(target: &str, port: u16, remote_port: u16, stop: &AtomicBool, held: &Mutex<Option<Child>>, on_event: &dyn Fn(Event), backoff: &mut Backoff) -> Failure {
    let mut cmd = Command::new("ssh");
    cmd.args(ssh_args(target, port, remote_port)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    cmd.env("PATH", shell_env::path());
    if std::env::var_os("HOME").is_none()
        && let Some(home) = shell_env::home()
    {
        cmd.env("HOME", home);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return Failure::Other(format!("could not start ssh: {e}")),
    };
    let stderr = Arc::new(Mutex::new(String::new()));
    if let Some(mut pipe) = child.stderr.take() {
        let sink = stderr.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 1024];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let mut s = sink.lock().unwrap_or_else(|e| e.into_inner());
                s.push_str(&String::from_utf8_lossy(&buf[..n]));
                // Only the tail says why it ended.
                if s.len() > 8192 {
                    let cut = s.len() - 4096;
                    let cut = (cut..s.len()).find(|&i| s.is_char_boundary(i)).unwrap_or(s.len());
                    s.drain(..cut);
                }
            }
        });
    }
    *held.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
    let exited = |held: &Mutex<Option<Child>>| -> bool {
        match held.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            Some(c) => !matches!(c.try_wait(), Ok(None)),
            None => true,
        }
    };
    let ended = |stderr: &Mutex<String>| {
        // The reader may still be draining the last line.
        std::thread::sleep(Duration::from_millis(100));
        classify(&stderr.lock().unwrap_or_else(|e| e.into_inner()))
    };

    let started = Instant::now();
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    loop {
        if stop.load(Ordering::SeqCst) {
            return Failure::Other(String::new());
        }
        if exited(held) {
            return ended(&stderr);
        }
        if TcpStream::connect_timeout(&address, Duration::from_millis(200)).is_ok() {
            break;
        }
        if started.elapsed() > CONNECT_LIMIT {
            if let Some(mut c) = held.lock().unwrap_or_else(|e| e.into_inner()).take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            return Failure::TimedOut;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    backoff.reset();
    on_event(Event::Up(port));
    while !stop.load(Ordering::SeqCst) && !exited(held) {
        std::thread::sleep(Duration::from_millis(250));
    }
    if let Some(mut c) = held.lock().unwrap_or_else(|e| e.into_inner()).take() {
        let _ = c.kill();
        let _ = c.wait();
    }
    ended(&stderr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_forward_is_loopback_to_loopback_and_never_prompts() {
        let args = ssh_args("me@devbox", 50123, 4400);
        assert_eq!(&args[..3], ["-N", "-L", "127.0.0.1:50123:127.0.0.1:4400"]);
        for option in ["ExitOnForwardFailure=yes", "BatchMode=yes", "ServerAliveInterval=15", "StrictHostKeyChecking=accept-new"] {
            assert!(args.windows(2).any(|w| w[0] == "-o" && w[1] == option), "{option}");
        }
        assert_eq!(&args[args.len() - 2..], ["--", "me@devbox"]);
        let with_port = ssh_args("me@devbox:2222", 1, 2);
        assert!(with_port.windows(2).any(|w| w[0] == "-p" && w[1] == "2222"));
        assert_eq!(with_port.last().map(String::as_str), Some("me@devbox"));
    }

    #[test]
    fn a_target_cannot_smuggle_an_option() {
        assert!(valid_target("me@devbox"));
        assert!(valid_target("devbox.tail1234.ts.net"));
        assert!(!valid_target("-oProxyCommand=sh"));
        assert!(!valid_target("me@devbox -p 1"));
        assert!(!valid_target(""));
        assert_eq!(split_target("me@devbox:2222"), ("me@devbox", Some(2222)));
        assert_eq!(split_target("me@devbox"), ("me@devbox", None));
        assert_eq!(split_target("me@devbox:ssh"), ("me@devbox:ssh", None));
    }

    #[test]
    fn ssh_failures_read_as_what_the_person_can_do() {
        assert_eq!(classify("nobody@127.0.0.1: Permission denied (publickey,password).\n"), Failure::Auth);
        assert_eq!(classify("@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.\n"), Failure::HostKey);
        assert_eq!(classify("ssh: Could not resolve hostname nope: Name or service not known\n"), Failure::Unresolved);
        assert_eq!(classify("ssh: connect to host 10.0.0.9 port 22: Connection refused\n"), Failure::Refused);
        assert_eq!(classify("ssh: connect to host 10.0.0.9 port 22: Operation timed out\n"), Failure::TimedOut);
        assert_eq!(classify("channel 2: open failed: connect failed: Connection refused\nbind [127.0.0.1]:5: Address already in use\n"), Failure::Other("bind [127.0.0.1]:5: Address already in use".into()));
        assert!(Failure::Auth.needs_person() && Failure::HostKey.needs_person());
        assert!(!Failure::Refused.needs_person());
        assert!(Failure::Auth.sentence("me@devbox").contains("ssh me@devbox"));
    }

    #[test]
    fn backoff_doubles_to_a_minute_and_resets() {
        let mut b = Backoff::default();
        let waits: Vec<u64> = (0..8).map(|_| b.next().as_secs()).collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 32, 60, 60]);
        b.reset();
        assert_eq!(b.next().as_secs(), 1);
    }

    /// Only with BENTO_SSH_TEST_TARGET set (for example root@127.0.0.1:2222)
    /// and something listening on BENTO_SSH_TEST_PORT on that host.
    #[test]
    fn a_real_tunnel_comes_up_and_goes_down() {
        let (Ok(target), Ok(port)) = (std::env::var("BENTO_SSH_TEST_TARGET"), std::env::var("BENTO_SSH_TEST_PORT")) else { return };
        let (tx, rx) = std::sync::mpsc::channel();
        let tunnel = Tunnel::start(target, port.parse().unwrap(), move |e| {
            let _ = tx.send(e);
        });
        let up = loop {
            match rx.recv_timeout(Duration::from_secs(40)).expect("an event") {
                Event::Up(p) => break p,
                Event::Down { failure, .. } => panic!("{failure:?}"),
                Event::Connecting => {}
            }
        };
        let mut s = TcpStream::connect((Ipv4Addr::LOCALHOST, up)).unwrap();
        use std::io::Write;
        write!(s, "GET /api/health HTTP/1.0\r\n\r\n").unwrap();
        let mut body = String::new();
        let _ = s.read_to_string(&mut body);
        assert!(body.contains("\"ok\":true"), "{body}");
        drop(tunnel);
        std::thread::sleep(Duration::from_millis(300));
        assert!(TcpStream::connect_timeout(&SocketAddr::from((Ipv4Addr::LOCALHOST, up)), Duration::from_millis(300)).is_err(), "the forward closed with the tunnel");
    }
}

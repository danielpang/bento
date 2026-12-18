//! Machine access tokens. On a Mac they live in the login Keychain, written
//! through `security -i` on stdin so a token never appears in a process list.
//! Elsewhere (the Linux build that renders scenes) a 0600 file stands in.

#[cfg(target_os = "macos")]
const SERVICE: &str = "ai.bento.machine-token";

/// A token is written into a `security` command line, so only its own alphabet is accepted.
pub fn valid_token(token: &str) -> bool {
    token.starts_with("bnt_") && token.len() > 8 && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn valid_account(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

#[cfg(target_os = "macos")]
mod store {
    use std::io::Write;
    use std::process::{Command, Stdio};

    use super::SERVICE;

    pub fn save(id: &str, token: &str) -> Result<(), String> {
        let mut child = Command::new("/usr/bin/security")
            .arg("-i")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Could not open the Keychain: {e}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            writeln!(stdin, "add-generic-password -U -s {SERVICE} -a {id} -l \"Bento machine token\" -w {token}").map_err(|e| e.to_string())?;
        }
        let out = child.wait_with_output().map_err(|e| e.to_string())?;
        let said = String::from_utf8_lossy(&out.stderr);
        // Interactive mode exits 0 even when a command fails, so its words are the answer.
        if out.status.success() && !said.contains("SecKeychain") && !said.to_ascii_lowercase().contains("error") {
            Ok(())
        } else {
            Err(format!("Could not save the token to the Keychain: {}", said.trim()))
        }
    }

    pub fn read(id: &str) -> Option<String> {
        let out = Command::new("/usr/bin/security").args(["find-generic-password", "-s", SERVICE, "-a", id, "-w"]).stderr(Stdio::null()).output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned()).filter(|t| !t.is_empty())
    }

    pub fn remove(id: &str) {
        let _ = Command::new("/usr/bin/security").args(["delete-generic-password", "-s", SERVICE, "-a", id]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

#[cfg(not(target_os = "macos"))]
mod store {
    use std::path::PathBuf;

    fn file(id: &str) -> PathBuf {
        crate::data::data_dir().join("mac-app").join("machine-tokens").join(id)
    }

    pub fn save(id: &str, token: &str) -> Result<(), String> {
        let path = file(id);
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut f = options.open(&path).map_err(|e| e.to_string())?;
        std::io::Write::write_all(&mut f, token.as_bytes()).map_err(|e| e.to_string())
    }

    pub fn read(id: &str) -> Option<String> {
        std::fs::read_to_string(file(id)).ok().map(|t| t.trim().to_owned()).filter(|t| !t.is_empty())
    }

    pub fn remove(id: &str) {
        let _ = std::fs::remove_file(file(id));
    }
}

pub fn save(id: &str, token: &str) -> Result<(), String> {
    if !valid_account(id) {
        return Err("That machine has an id the Keychain cannot hold.".into());
    }
    if !valid_token(token) {
        return Err("That is not a Bento access token. It starts with bnt_.".into());
    }
    store::save(id, token)
}

pub fn read(id: &str) -> Option<String> {
    valid_account(id).then(|| store::read(id)).flatten()
}

pub fn remove(id: &str) {
    if valid_account(id) {
        store::remove(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_bento_token_reaches_the_keychain_command() {
        assert!(valid_token("bnt_Abc-123_xyzXYZ"));
        assert!(!valid_token("bnt_ab -w other"));
        assert!(!valid_token("bnt_ab\"; delete"));
        assert!(!valid_token("sk-ant-123456789"));
        assert!(!valid_account("m-1 -s x"));
        assert!(valid_account("m-18c2f1"));
    }
}

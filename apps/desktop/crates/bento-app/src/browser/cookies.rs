//! Reads the cookies another browser on this computer keeps. Chrome and the
//! browsers built on it encrypt each value with a key in the person's
//! keychain; Firefox keeps them as they are.

use std::path::{Path, PathBuf};

use aes::cipher::{BlockDecryptMut, KeyIvInit, block_padding::Pkcs7};
use rusqlite::{Connection, OpenFlags, Row};

#[derive(Clone, Debug, PartialEq)]
pub struct Cookie {
    pub name: String,
    pub value: String,
    pub domain: String,
    pub path: String,
    /// Unix seconds. None lasts until the app quits.
    pub expires: Option<i64>,
    pub secure: bool,
    pub http_only: bool,
    pub same_site: SameSite,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SameSite {
    Unset,
    Lax,
    Strict,
}

impl SameSite {
    /// The number both Chrome and Firefox keep.
    fn of(n: i64) -> SameSite {
        match n {
            1 => SameSite::Lax,
            2 => SameSite::Strict,
            _ => SameSite::Unset,
        }
    }
}

const UNREADABLE: &str = "Its cookies could not be read";

fn unreadable(e: impl std::fmt::Display) -> String {
    format!("{UNREADABLE}: {e}")
}

/// Works on a private copy: the browser may be running and writing to its own.
fn open_copy<T>(database: &Path, read: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
    let dir = tempfile::tempdir().map_err(unreadable)?;
    let copy = dir.path().join("cookies");
    std::fs::copy(database, &copy).map_err(unreadable)?;
    for tail in ["-wal", "-journal"] {
        let beside = |p: &Path| PathBuf::from(format!("{}{tail}", p.display()));
        if beside(database).exists() {
            std::fs::copy(beside(database), beside(&copy)).map_err(unreadable)?;
        }
    }
    let db = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(unreadable)?;
    read(&db).map_err(unreadable)
}

fn rows<T>(db: &Connection, sql: &str, f: impl FnMut(&Row) -> rusqlite::Result<T>) -> rusqlite::Result<Vec<T>> {
    db.prepare(sql)?.query_map([], f)?.collect()
}

fn has_column(db: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    db.query_row("select count(*) from pragma_table_info(?1) where name = ?2", [table, column], |r| r.get::<_, i64>(0)).map(|n| n > 0)
}

/// Every cookie in a Chrome family profile. `password` is what its keychain item holds.
pub fn chrome(database: &Path, password: &str) -> Result<Vec<Cookie>, String> {
    let key = chrome_key(password);
    let (found, version) = open_copy(database, |db| {
        let version: i64 = db.query_row("select value from meta where key = 'version'", [], |r| r.get::<_, String>(0))?.parse().unwrap_or(0);
        // A cookie kept for one site inside another cannot be carried over as an ordinary one.
        let whole = if has_column(db, "cookies", "top_frame_site_key")? { "where top_frame_site_key = ''" } else { "" };
        let sql = format!("select name, value, encrypted_value, host_key, path, expires_utc, is_secure, is_httponly, samesite from cookies {whole}");
        let found = rows(db, &sql, |r| {
            let cookie = Cookie {
                name: r.get(0)?,
                value: r.get(1)?,
                domain: r.get(3)?,
                path: r.get(4)?,
                expires: chrome_time(r.get(5)?),
                secure: r.get(6)?,
                http_only: r.get(7)?,
                same_site: SameSite::of(r.get(8)?),
            };
            Ok((cookie, r.get::<_, Vec<u8>>(2)?))
        })?;
        Ok((found, version))
    })?;
    let total = found.len();
    let cookies: Vec<Cookie> = found
        .into_iter()
        .filter_map(|(cookie, sealed)| match sealed.is_empty() {
            true => Some(cookie),
            false => Some(Cookie { value: unseal(&sealed, &key, version)?, ..cookie }),
        })
        .collect();
    if cookies.is_empty() && total > 0 {
        return Err(format!("{UNREADABLE}: the key in your keychain does not open them."));
    }
    Ok(cookies)
}

/// Chrome counts microseconds from 1601.
fn chrome_time(at: i64) -> Option<i64> {
    (at != 0).then(|| at / 1_000_000 - 11_644_473_600)
}

fn chrome_key(password: &str) -> [u8; 16] {
    pbkdf2::pbkdf2_hmac_array::<sha1::Sha1, 16>(password.as_bytes(), b"saltysalt", 1003)
}

/// From this version of its database Chrome puts a hash of the site before the value.
const HASHED_FROM: i64 = 24;
const HASH_LEN: usize = 32;

fn unseal(sealed: &[u8], key: &[u8; 16], version: i64) -> Option<String> {
    let body = sealed.strip_prefix(b"v10")?;
    let plain = cbc::Decryptor::<aes::Aes128>::new(key.into(), &[b' '; 16].into()).decrypt_padded_vec_mut::<Pkcs7>(body).ok()?;
    let value = if version >= HASHED_FROM { plain.get(HASH_LEN..)? } else { &plain };
    String::from_utf8(value.to_vec()).ok()
}

pub fn firefox(database: &Path) -> Result<Vec<Cookie>, String> {
    open_copy(database, |db| {
        // Containers and private windows keep theirs apart, under other attributes.
        rows(db, "select name, value, host, path, expiry, isSecure, isHttpOnly, sameSite from moz_cookies where originAttributes = ''", |r| {
            let expiry: i64 = r.get(4)?;
            Ok(Cookie {
                name: r.get(0)?,
                value: r.get(1)?,
                domain: r.get(2)?,
                path: r.get(3)?,
                // Newer versions count milliseconds.
                expires: Some(if expiry > 100_000_000_000 { expiry / 1000 } else { expiry }),
                secure: r.get(5)?,
                http_only: r.get(6)?,
                same_site: SameSite::of(r.get(7)?),
            })
        })
    })
}

#[cfg(test)]
mod tests {
    use aes::cipher::BlockEncryptMut;

    use super::*;

    fn seal(value: &[u8], password: &str) -> Vec<u8> {
        let body = cbc::Encryptor::<aes::Aes128>::new(&chrome_key(password).into(), &[b' '; 16].into()).encrypt_padded_vec_mut::<Pkcs7>(value);
        [b"v10".as_slice(), &body].concat()
    }

    fn chrome_file(dir: &Path, version: i64, sealed: &[u8]) -> PathBuf {
        let path = dir.join("Cookies");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "create table meta (key text, value text);
             create table cookies (host_key text, top_frame_site_key text, name text, value text, encrypted_value blob, path text, expires_utc integer, is_secure integer, is_httponly integer, samesite integer);",
        )
        .unwrap();
        db.execute("insert into meta values ('version', ?1)", [version.to_string()]).unwrap();
        let add = "insert into cookies values ('.a.test', ?1, ?2, '', ?3, '/', 13400000000000000, 1, 1, 1)";
        db.execute(add, rusqlite::params!["", "session", sealed]).unwrap();
        db.execute(add, rusqlite::params!["https://other.test", "partitioned", sealed]).unwrap();
        path
    }

    #[test]
    fn chromes_cookies_open_with_the_keychains_password() {
        let dir = tempfile::tempdir().unwrap();
        let hashed = [&[7u8; HASH_LEN], b"signed-in".as_slice()].concat();
        let file = chrome_file(dir.path(), HASHED_FROM, &seal(&hashed, "peanuts"));
        let found = chrome(&file, "peanuts").unwrap();
        assert_eq!(found.len(), 1, "a partitioned cookie is left behind");
        let expected = Cookie {
            name: "session".into(),
            value: "signed-in".into(),
            domain: ".a.test".into(),
            path: "/".into(),
            expires: Some(1_755_526_400),
            secure: true,
            http_only: true,
            same_site: SameSite::Lax,
        };
        assert_eq!(found[0], expected);
        assert!(chrome(&file, "wrong").unwrap_err().contains("keychain"));
    }

    #[test]
    fn an_older_chrome_keeps_the_value_alone() {
        let dir = tempfile::tempdir().unwrap();
        let file = chrome_file(dir.path(), 20, &seal(b"plain", "peanuts"));
        assert_eq!(chrome(&file, "peanuts").unwrap()[0].value, "plain");
    }

    #[test]
    fn firefoxs_cookies_are_read_in_either_unit_of_time() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cookies.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "create table moz_cookies (name text, value text, host text, path text, expiry integer, isSecure integer, isHttpOnly integer, sameSite integer, originAttributes text);
             insert into moz_cookies values ('a', '1', 'a.test', '/', 1800000000, 0, 0, 0, ''), ('b', '2', 'a.test', '/', 1800000000000, 0, 0, 2, ''), ('c', '3', 'a.test', '/', 1, 0, 0, 0, '^userContextId=1');",
        )
        .unwrap();
        let found = firefox(&path).unwrap();
        assert_eq!(found.iter().map(|c| (c.name.as_str(), c.expires)).collect::<Vec<_>>(), [("a", Some(1_800_000_000)), ("b", Some(1_800_000_000))]);
        assert_eq!(found[1].same_site, SameSite::Strict);
    }
}

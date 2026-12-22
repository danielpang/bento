use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use rune::{Image, ImageCache};
use scraper::{Html, Selector};
use url::Url;

pub const INVALID_LINK: &str = "Paste a link to an Unsplash photo, illustration, or image.";
const NO_IMAGE: &str = "Bento could not find a public image at that link. Try another Unsplash link.";
const FETCH_ERROR: &str = "Bento could not reach Unsplash. Check your connection and try again.";
const SAVE_ERROR: &str = "Bento could not save the background picture.";
const MAX_BYTES: &str = "33554432";

#[derive(Debug, PartialEq, Eq)]
pub enum Link {
    Page(Url),
    Image(String),
}

fn is_host(url: &Url, hosts: &[&str]) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some_and(|host| hosts.contains(&host))
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
}

pub fn valid_image_id(id: &str) -> bool {
    id.len() <= 160
        && id.strip_prefix("photo-").or_else(|| id.strip_prefix("vector-")).is_some_and(|tail| !tail.is_empty())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

fn image_id(url: &Url) -> Option<&str> {
    let id = url.path().strip_prefix('/')?;
    (is_host(url, &["images.unsplash.com"]) && valid_image_id(id)).then_some(id)
}

pub fn parse(text: &str) -> Option<Link> {
    let mut url = Url::parse(text.trim()).ok()?;
    if let Some(id) = image_id(&url) {
        return Some(Link::Image(id.to_owned()));
    }
    if !is_host(&url, &["unsplash.com", "www.unsplash.com"]) {
        return None;
    }
    let segments: Vec<_> = url.path().trim_end_matches('/').split('/').collect();
    let photo_page = match segments.as_slice() {
        ["", "photos" | "illustrations", slug] => !slug.is_empty(),
        ["", locale, category, slug] => {
            // Localized links translate the category and slug but keep the same image ID suffix.
            let suffix = slug.get(slug.len().saturating_sub(11)..).unwrap_or_default();
            locale.len() == 2 && locale.bytes().all(|b| b.is_ascii_lowercase()) && !category.is_empty()
                && suffix.len() == 11 && suffix.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
                && (slug.len() == 11 || slug.as_bytes().get(slug.len() - 12) == Some(&b'-'))
        }
        _ => false,
    };
    if !photo_page {
        return None;
    }
    url.set_query(None);
    url.set_fragment(None);
    Some(Link::Page(url))
}

fn page_image(html: &str) -> Option<String> {
    let selector = Selector::parse(r#"meta[property="og:image"][content]"#).expect("valid selector");
    let doc = Html::parse_document(html);
    doc.select(&selector).find_map(|meta| {
        let url = Url::parse(meta.attr("content")?).ok()?;
        image_id(&url).map(str::to_owned)
    })
}

pub fn import(link: Link, folder: &Path, cache: &ImageCache) -> Result<(String, Image), &'static str> {
    let id = match link {
        Link::Image(id) => id,
        Link::Page(page) => page_image(&String::from_utf8_lossy(&fetch(page, true)?)).ok_or(NO_IMAGE)?,
    };
    let path = file(folder, &id);
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(image) = decode(cache, bytes.into()) {
            return Ok((id, image));
        }
    }
    // The page's Open Graph URL adds social-card crops and overlays. Use the original image ID.
    let url = Url::parse(&url(&id)).expect("validated image ID");
    let bytes: Arc<[u8]> = fetch(url, false)?.into();
    let image = decode(cache, bytes.clone())?;
    std::fs::create_dir_all(folder).map_err(|_| SAVE_ERROR)?;
    let mut part = tempfile::NamedTempFile::new_in(folder).map_err(|_| SAVE_ERROR)?;
    part.write_all(&bytes).map_err(|_| SAVE_ERROR)?;
    part.persist(path).map_err(|_| SAVE_ERROR)?;
    Ok((id, image))
}

/// Where a picture is had at full size.
pub fn url(id: &str) -> String {
    let px = super::PICTURE_PX;
    format!("https://images.unsplash.com/{id}?fit=max&w={px}&h={px}&fm=jpg&q=80")
}

pub fn file(folder: &Path, id: &str) -> PathBuf {
    folder.join(format!("{id}.jpg"))
}

fn decode(cache: &ImageCache, bytes: Arc<[u8]>) -> Result<Image, &'static str> {
    if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err(NO_IMAGE);
    }
    let image = cache.load(bytes);
    image.wait().map_err(|_| NO_IMAGE)?;
    Ok(image)
}

fn fetch(mut url: Url, page: bool) -> Result<Vec<u8>, &'static str> {
    let body = tempfile::NamedTempFile::new().map_err(|_| SAVE_ERROR)?;
    for _ in 0..=3 {
        let response = Command::new("/usr/bin/curl")
            .args(["-q", "--silent", "--globoff", "--proto", "=https", "--max-time", if page { "15" } else { "60" }, "--max-filesize", MAX_BYTES, "--write-out", "%{http_code}\n%{redirect_url}\n", "--output"])
            .arg(body.path())
            .arg(url.as_str())
            .output()
            .map_err(|_| FETCH_ERROR)?;
        if !response.status.success() {
            return Err(FETCH_ERROR);
        }
        let status = String::from_utf8_lossy(&response.stdout);
        let mut lines = status.lines();
        match lines.next() {
            Some("200") => return std::fs::read(body.path()).map_err(|_| FETCH_ERROR),
            Some("301" | "302" | "303" | "307" | "308") if page => {
                // Validate every hop before contacting it, including localized photo pages.
                url = lines.next().and_then(|next| Url::parse(next).ok())
                    .filter(|next| is_host(next, &["unsplash.com", "www.unsplash.com"]))
                    .ok_or(NO_IMAGE)?;
            }
            Some("404" | "410") => return Err(NO_IMAGE),
            _ => return Err(FETCH_ERROR),
        }
    }
    Err(NO_IMAGE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_public_pages_and_image_links() {
        let expected = Url::parse("https://unsplash.com/photos/mountain-abc_123").unwrap();
        assert_eq!(parse(" https://unsplash.com/photos/mountain-abc_123?utm_source=share#photo\n"), Some(Link::Page(expected)));
        assert!(matches!(parse("https://www.unsplash.com/illustrations/sunset-vlhTe4FKKyA"), Some(Link::Page(_))));
        assert!(matches!(parse("https://unsplash.com/de/grafiken/pixel-art-landschaft-mit-niedriger-sonne-vlhTe4FKKyA"), Some(Link::Page(_))));
        assert_eq!(parse("https://images.unsplash.com/photo-123-abcd?w=480"), Some(Link::Image("photo-123-abcd".into())));
    }

    #[test]
    fn rejects_other_hosts_and_non_image_paths() {
        for invalid in [
            "https://unsplash.com.evil.example/photos/cat", "https://unsplash.com@evil.example/photos/cat",
            "https://person@unsplash.com/photos/cat", "https://unsplash.com:444/photos/cat",
            "http://unsplash.com/photos/cat", "https://unsplash.com", "https://unsplash.com/photos/cat/download",
            "https://images.unsplash.com/photo-%2F..", "https://images.unsplash.com/opengraph/logo.png",
        ] {
            assert_eq!(parse(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn reads_image_metadata_without_social_transforms() {
        let html = r#"<meta content='https://example.com/photo-bad' property='og:image'>
            <meta content='https://images.unsplash.com/vector-123-abcd?mark=logo&amp;w=1200' property='og:image'>"#;
        assert_eq!(page_image(html).as_deref(), Some("vector-123-abcd"));
        assert_eq!(page_image(r#"<meta property="og:image" content="https://plus.unsplash.com/premium_photo-123">"#), None);
        assert_eq!(page_image("<title>Not found</title>"), None);
    }

    #[test]
    fn refuses_invalid_jpeg_before_saving() {
        let cache = ImageCache::new(Arc::new(|| {}));
        assert!(decode(&cache, Arc::from(&b"<html>Not found</html>"[..])).is_err());
        assert!(decode(&cache, Arc::from(&[0xff, 0xd8, 0xff][..])).is_err());
    }
}

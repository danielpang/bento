use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rune::{Image, ImageCache};

pub const EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp"];
const MAX_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub struct LocalPicture {
    pub path: PathBuf,
    pub name: String,
}

pub fn file_name(path: &Path) -> String {
    path.file_stem().and_then(|n| super::picture_name(&n.to_string_lossy())).unwrap_or_else(|| "Your picture".into())
}

pub fn import(path: &Path, folder: &Path, cache: &ImageCache) -> Result<(LocalPicture, Image), String> {
    let ext = path.extension().and_then(|ext| ext.to_str()).unwrap_or_default().to_ascii_lowercase();
    if !EXTENSIONS.contains(&ext.as_str()) {
        return Err("Choose a PNG, JPEG, GIF, WebP, or BMP picture.".into());
    }
    let file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err("Choose a picture file.".into());
    }
    let mut bytes = Vec::new();
    file.take(MAX_BYTES + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("Choose a picture smaller than 64 MB.".into());
    }
    if !(bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.starts_with(b"\xff\xd8\xff")
        || bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") || bytes.starts_with(b"BM")
        || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"))) {
        return Err("Bento could not read this picture.".into());
    }
    let bytes: Arc<[u8]> = bytes.into();
    let image = cache.load(bytes.clone());
    image.wait().map_err(|_| "Bento could not read this picture.")?;
    std::fs::create_dir_all(folder).map_err(|e| e.to_string())?;
    let mut copy = tempfile::Builder::new().prefix("picture-").suffix(&format!(".{ext}")).tempfile_in(folder).map_err(|e| e.to_string())?;
    copy.write_all(&bytes).map_err(|e| e.to_string())?;
    let (_, stored) = copy.keep().map_err(|e| e.to_string())?;
    Ok((LocalPicture { path: stored, name: file_name(path) }, image))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_keeps_a_copy_and_rejects_invalid_images() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("My photo.bmp");
        let folder = dir.path().join("copies");
        let cache = ImageCache::new(Arc::new(|| {}));
        std::fs::write(&source, b"BM not an image").unwrap();
        assert!(import(&source, &folder, &cache).is_err());
        assert!(!folder.exists());

        let mut bmp = [0u8; 58];
        bmp[..2].copy_from_slice(b"BM");
        bmp[2] = 58;
        bmp[10] = 54;
        bmp[14] = 40;
        bmp[18] = 1;
        bmp[22] = 1;
        bmp[26] = 1;
        bmp[28] = 24;
        bmp[34] = 4;
        std::fs::write(&source, bmp).unwrap();
        let (picture, image) = import(&source, &folder, &cache).unwrap();
        std::fs::remove_file(source).unwrap();
        assert_eq!(picture.name, "My photo");
        assert_eq!(image.size(), Some([1, 1]));
        assert_eq!(std::fs::read(picture.path).unwrap(), bmp);
    }
}

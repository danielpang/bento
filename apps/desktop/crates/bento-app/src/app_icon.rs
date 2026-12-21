//! The app's icon: Daybreak in one of four colors, picked in Appearance. Only a Mac can change
//! it, for the Dock while Bento runs and for Finder and the Dock once it quits.

use std::collections::HashMap;

use crate::data;
use crate::state::State;

pub struct Icon {
    pub id: &'static str,
    pub name: &'static str,
    full: &'static [u8],
    thumb: &'static [u8],
}

macro_rules! icon {
    ($id:literal, $name:literal) => {
        Icon {
            id: $id,
            name: $name,
            full: include_bytes!(concat!("../assets/app-icons/", $id, ".png")),
            thumb: include_bytes!(concat!("../assets/app-icons/", $id, "-thumb.png")),
        }
    };
}

/// The first is the default, and the one the bundle is built with.
pub const ICONS: [Icon; 4] = [icon!("cobalt", "Cobalt"), icon!("midnight", "Midnight"), icon!("porcelain", "Porcelain"), icon!("tangerine", "Tangerine")];

/// Whether this platform can change its own icon. A headless scene draws the picker too.
pub fn supported() -> bool {
    cfg!(target_os = "macos") || rune::is_headless()
}

pub struct AppIcon {
    pub chosen: &'static str,
    thumbs: HashMap<&'static str, rune::Image>,
}

impl Default for AppIcon {
    fn default() -> Self {
        AppIcon { chosen: ICONS[0].id, thumbs: HashMap::new() }
    }
}

impl AppIcon {
    pub fn thumb(&self, id: &str) -> Option<&rune::Image> {
        self.thumbs.get(id).filter(|i| i.size().is_some())
    }
}

fn find(id: &str) -> Option<&'static Icon> {
    ICONS.iter().find(|i| i.id == id)
}

fn file() -> std::path::PathBuf {
    data::data_dir().join("mac-app").join("app-icon")
}

/// Reads the saved choice and, when it is not the default, puts it on the Dock and the bundle,
/// since an update replaces the bundle and its icon with it.
pub fn load(s: &mut State) {
    let saved = std::fs::read_to_string(file()).unwrap_or_default();
    let icon = find(saved.trim()).unwrap_or(&ICONS[0]);
    s.app_icon.chosen = icon.id;
    if icon.id != ICONS[0].id {
        platform::set(Some(icon.full));
    }
}

pub fn choose(s: &mut State, id: &'static str) {
    let Some(icon) = find(id) else { return };
    if s.app_icon.chosen == id {
        return;
    }
    s.app_icon.chosen = id;
    let default = id == ICONS[0].id;
    let path = file();
    let saved = if default {
        std::fs::remove_file(&path).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) })
    } else {
        path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&path, id))
    };
    if let Err(e) = saved {
        s.toast(e.to_string());
    }
    platform::set((!default).then_some(icon.full));
}

/// Decodes the picker's thumbnails the first time it is drawn.
pub fn want_thumbs(s: &mut State) {
    for icon in &ICONS {
        if !s.app_icon.thumbs.contains_key(icon.id) {
            let image = crate::backdrop::image_cache(s).load(icon.thumb.to_vec());
            s.app_icon.thumbs.insert(icon.id, image);
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use objc2::rc::{Allocated, Retained};
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{MainThreadMarker, msg_send};
    use objc2_foundation::{NSBundle, NSData};

    /// `None` goes back to the bundle's own icon.
    pub fn set(png: Option<&'static [u8]>) {
        if MainThreadMarker::new().is_none() {
            eprintln!("app icon: must be set on the main thread");
            return;
        }
        let (Some(images), Some(apps), Some(workspaces)) = (AnyClass::get(c"NSImage"), AnyClass::get(c"NSApplication"), AnyClass::get(c"NSWorkspace")) else {
            return;
        };
        let image: Option<Retained<AnyObject>> = png.and_then(|bytes| {
            let data = NSData::with_bytes(bytes);
            let image: Allocated<AnyObject> = unsafe { msg_send![images, alloc] };
            unsafe { msg_send![image, initWithData: &*data] }
        });
        if png.is_some() && image.is_none() {
            eprintln!("app icon: the picture did not decode");
            return;
        }
        let app: Retained<AnyObject> = unsafe { msg_send![apps, sharedApplication] };
        let () = unsafe { msg_send![&app, setApplicationIconImage: image.as_deref()] };
        // The bundle's icon is what Finder, Launchpad and the Dock show while Bento is not running.
        let bundle = NSBundle::mainBundle().bundlePath();
        if !bundle.to_string().ends_with(".app") {
            return;
        }
        let workspace: Retained<AnyObject> = unsafe { msg_send![workspaces, sharedWorkspace] };
        let done: bool = unsafe { msg_send![&workspace, setIcon: image.as_deref(), forFile: &*bundle, options: 0usize] };
        if !done {
            eprintln!("app icon: could not change the icon of {bundle}");
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    pub fn set(_png: Option<&'static [u8]>) {}
}

/// Scene fixtures: the picker's thumbnails decoded before the frame.
pub mod fixtures {
    use super::*;

    pub fn chosen(s: &mut State, id: &'static str) {
        s.app_icon.chosen = id;
        want_thumbs(s);
        for image in s.app_icon.thumbs.values() {
            let _ = image.wait();
        }
    }
}

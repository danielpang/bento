//! Linux has no Dock, so closing the window would leave the server and its agents running out
//! of sight. The tray icon brings the window back and quits. Launching Bento again also brings
//! the window forward (`instance.rs`), which is the way back where no tray host runs.

use rune::{AppHandle, Tray, TrayEvent, TrayIcon, TrayItem, TraySpec};

use crate::state::State;

const PNG: &[u8] = include_bytes!("../assets/linux/tray.png");

fn icon() -> Option<TrayIcon> {
    let mut reader = png::Decoder::new(std::io::Cursor::new(PNG)).read_info().ok()?;
    let mut rgba = vec![0; reader.output_buffer_size()?];
    let frame = reader.next_frame(&mut rgba).ok()?;
    (frame.color_type == png::ColorType::Rgba && frame.bit_depth == png::BitDepth::Eight)
        .then(|| TrayIcon::rgba(frame.width, frame.height, rgba[..frame.buffer_size()].to_vec()))
}

/// The tray icon, kept for the life of the app. `None` when it could not be made.
pub fn start(handle: AppHandle<State>) -> Option<Tray> {
    let spec = TraySpec::new("ai.usebento.native", "Bento Native", icon()?)
        .tooltip("Bento Native")
        .icon_name("bento-native")
        .menu(vec![TrayItem::action("open", "Open Bento"), TrayItem::Separator, TrayItem::action("quit", "Quit Bento")]);
    let handle = std::sync::Mutex::new(handle);
    let tray = Tray::new(spec, move |event| {
        let handle = handle.lock().unwrap_or_else(|e| e.into_inner());
        match event {
            TrayEvent::Activate { token: Some(token) } => handle.activate(token),
            TrayEvent::Menu(id) if id == "quit" => handle.quit(),
            _ => handle.open(),
        }
    });
    tray.map_err(|e| eprintln!("tray: {e}")).ok()
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_icon_decodes() {
        assert!(super::icon().is_some());
    }
}

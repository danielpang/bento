//! `bento_view::report` for the server, which is not Rust: an agent's view is checked by the
//! reader the app draws it with. Built by `scripts/views-for-server.sh`, and empty elsewhere.

#![cfg(target_arch = "wasm32")]

/// Room for `len` bytes, which the host fills and hands to [`view_report`].
#[unsafe(no_mangle)]
pub extern "C" fn view_alloc(len: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; len].into_boxed_slice()).cast()
}

/// Gives back what [`view_alloc`] or [`view_report`] handed out.
///
/// # Safety
/// `ptr` and `len` are exactly what one of them returned, and are not used again.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn view_free(ptr: *mut u8, len: usize) {
    drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)) });
}

/// The report on the view at `ptr`, as the address of its text in the high half and its
/// length in the low half. The host frees it with [`view_free`].
///
/// # Safety
/// `ptr` holds `len` bytes from [`view_alloc`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn view_report(ptr: *const u8, len: usize) -> u64 {
    let src = String::from_utf8_lossy(unsafe { std::slice::from_raw_parts(ptr, len) });
    let said = bento_view::report(&src).into_bytes().into_boxed_slice();
    let len = said.len() as u64;
    ((Box::into_raw(said).cast::<u8>() as u64) << 32) | len
}

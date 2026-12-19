mod decoder;
#[cfg(not(target_arch = "wasm32"))]
mod stream;
use decoder::{Decoder, Failure};
use std::cell::RefCell;
#[cfg(not(target_arch = "wasm32"))]
pub use stream::ZstdReader;

thread_local! {
    static DECODER: RefCell<Decoder> = RefCell::new(Decoder::default());
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn input() -> *const u8 {
    DECODER.with_borrow(|d| d.input[d.end..].as_ptr())
}
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn space() -> usize {
    DECODER.with_borrow(|d| d.input.len() - d.end)
}
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn output() -> *const u8 {
    DECODER.with_borrow(|d| d.output.as_ptr())
}
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn decode(added: usize, eof: bool) -> i32 {
    DECODER.with_borrow_mut(|d| match d.advance(added, eof) {
        Ok(n) => n as i32,
        Err(Failure::Limit) => -2,
        Err(Failure::Invalid) => -1,
    })
}

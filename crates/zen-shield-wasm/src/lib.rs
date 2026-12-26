#![deny(unsafe_code)]

//! Minimal WebAssembly linear-memory ABI for `zen-shield-core`.
//!
//! Exports three C ABI functions:
//! - `alloc(len) -> ptr`: allocate a byte buffer in WASM linear memory for JS input.
//! - `dealloc(ptr, len)`: free a buffer allocated by `alloc` or returned by `shield_call`.
//! - `shield_call(ptr, len) -> u64`: evaluate a JSON `ShieldRequest` and return
//!   `((out_ptr as u64) << 32) | (out_len as u64)`.

use std::cell::RefCell;

use zen_shield_core::ShieldEngine;

thread_local! {
    static ENGINE: RefCell<ShieldEngine> = RefCell::new(ShieldEngine::new());
}

fn dispatch_json(input: &str) -> String {
    ENGINE.with(|cell| cell.borrow_mut().handle_json(input))
}

#[allow(unsafe_code)]
mod ffi {
    use super::dispatch_json;

    #[no_mangle]
    pub extern "C" fn alloc(len: usize) -> *mut u8 {
        if len == 0 {
            return std::ptr::null_mut();
        }
        let mut buf: Vec<u8> = Vec::with_capacity(len);
        let ptr = buf.as_mut_ptr();
        std::mem::forget(buf);
        ptr
    }

    #[no_mangle]
    pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
        if ptr.is_null() || len == 0 {
            return;
        }
        // SAFETY: `ptr` and `len` originate from `alloc(len)` or a `Box<[u8]>` leaked by `shield_call`.
        unsafe {
            drop(Vec::from_raw_parts(ptr, len, len));
        }
    }

    #[no_mangle]
    pub extern "C" fn shield_call(ptr: *const u8, len: usize) -> u64 {
        let input = if ptr.is_null() || len == 0 {
            ""
        } else {
            // SAFETY: caller allocated `len` initialized UTF-8 bytes via `alloc(len)`.
            let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
            std::str::from_utf8(slice).unwrap_or("")
        };

        let out = dispatch_json(input).into_bytes();
        let out_len = out.len();
        let mut boxed = out.into_boxed_slice();
        let out_ptr = boxed.as_mut_ptr();
        std::mem::forget(boxed);

        ((out_ptr as u64) << 32) | (out_len as u64)
    }
}

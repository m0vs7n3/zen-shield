#![deny(unsafe_code)]

//! Minimal WebAssembly linear-memory ABI for `zen-shield-core`.
//!
//! Exports three C ABI functions:
//! - `alloc(len) -> ptr`: allocate an exact-size `Box<[u8]>` in WASM linear
//!   memory for JS input.
//! - `dealloc(ptr, len)`: free the exact-size box allocated by `alloc` or
//!   returned by `shield_call`.
//! - `shield_call(ptr, len) -> u64`: evaluate a JSON `ShieldRequest` and return
//!   `((out_ptr as u64) << 32) | (out_len as u64)` for an exact-size
//!   `Box<[u8]>` holding the JSON response.

use std::cell::RefCell;

use zen_shield_core::ShieldEngine;

thread_local! {
    static ENGINE: RefCell<ShieldEngine> = RefCell::new(ShieldEngine::new());
}

fn dispatch_json(input: &str) -> String {
    ENGINE.with(|cell| cell.borrow_mut().handle_json(input))
}

/// Evaluate a JSON request and return an exact-size boxed UTF-8 response,
/// matching the buffer `shield_call` hands back to JavaScript.
fn call_json(input: &str) -> Box<[u8]> {
    dispatch_json(input).into_bytes().into_boxed_slice()
}

#[allow(unsafe_code)]
mod ffi {
    use super::call_json;

    /// Allocate `len` zeroed bytes as an exact-size `Box<[u8]>`.
    /// Returns null for a zero-length request.
    #[no_mangle]
    pub extern "C" fn alloc(len: usize) -> *mut u8 {
        if len == 0 {
            return std::ptr::null_mut();
        }
        let boxed: Box<[u8]> = vec![0u8; len].into_boxed_slice();
        Box::into_raw(boxed) as *mut u8
    }

    /// Free a buffer allocated by `alloc(len)` or returned by `shield_call`.
    #[no_mangle]
    pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
        if ptr.is_null() || len == 0 {
            return;
        }
        // SAFETY: `ptr`/`len` originate from `alloc(len)` or `shield_call`'s
        // exact-size `Box<[u8]>`; reconstructing the same `Box<[u8]>` frees it.
        unsafe {
            let slice = std::ptr::slice_from_raw_parts_mut(ptr, len);
            drop(Box::from_raw(slice));
        }
    }

    /// Evaluate a JSON request and return the packed pointer/length pair of
    /// the response's exact-size `Box<[u8]>`.
    #[no_mangle]
    pub extern "C" fn shield_call(ptr: *const u8, len: usize) -> u64 {
        let input = if ptr.is_null() || len == 0 {
            ""
        } else {
            // SAFETY: caller allocated `len` initialized UTF-8 bytes via `alloc(len)`.
            let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
            std::str::from_utf8(slice).unwrap_or("")
        };

        let out = call_json(input);
        let out_len = out.len();
        let out_ptr = out.as_ptr() as *mut u8;
        std::mem::forget(out);

        ((out_ptr as u64) << 32) | (out_len as u64)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn alloc_and_dealloc_exact_size_buffer() {
            let len = 32;
            let ptr = alloc(len);
            assert!(!ptr.is_null());
            // SAFETY: `ptr` points to `len` writable bytes.
            unsafe {
                std::ptr::write_bytes(ptr, 0x5a, len);
                assert_eq!(*ptr, 0x5a);
            }
            dealloc(ptr, len);
        }

        #[test]
        fn zero_length_alloc_and_dealloc_are_noops() {
            let null = alloc(0);
            assert!(null.is_null());
            dealloc(null, 0);
            dealloc(null, 4);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(payload: &str) -> String {
        let out = call_json(payload);
        String::from_utf8(out.into_vec()).expect("utf8 response")
    }

    #[test]
    fn json_roundtrip_init_get_state_and_malformed_input() {
        let init = call(r#"{"cmd":"init"}"#);
        assert!(init.contains("\"ok\":true"), "init response: {init}");

        let state = call(r#"{"cmd":"get_state","third_party_domains":[]}"#);
        assert!(state.contains("\"ok\":true"), "state response: {state}");

        let bad = call("not json");
        assert!(bad.contains("\"ok\":false"), "malformed response: {bad}");
        assert!(bad.contains("\"error\""), "malformed response: {bad}");
    }
}

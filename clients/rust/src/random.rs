//! Randomness: install ids (UUID v4) and jitter, from the OS CSPRNG.
//!
//! The install id is generated locally and never derived from device or account
//! identifiers. On Unix and Windows the bytes come from the operating system's
//! cryptographically secure generator; the time-based fallback only exists so the
//! crate still compiles on unusual targets.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Generate an install id matching `^[a-zA-Z0-9-]{8,64}$` as a random UUID v4.
pub(crate) fn generate_install_id() -> String {
    let mut bytes = [0_u8; 16];
    if !os_random(&mut bytes) {
        fill_fallback(&mut bytes);
    }

    // Version 4 (random) and RFC 4122 variant.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;

    let mut out = String::with_capacity(36);
    for (index, byte) in bytes.iter().enumerate() {
        if matches!(index, 4 | 6 | 8 | 10) {
            out.push('-');
        }
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// A uniform value in `[0, 1)` from the OS CSPRNG, used when the app injects no RNG.
pub(crate) fn default_rng() -> f64 {
    let mut bytes = [0_u8; 8];
    if !os_random(&mut bytes) {
        fill_fallback(&mut bytes);
    }
    // Use the top 53 bits so every value is exactly representable.
    let value = u64::from_le_bytes(bytes) >> 11;
    value as f64 / (1_u64 << 53) as f64
}

/// The current Unix time in milliseconds, used when the app injects no clock.
pub(crate) fn system_now_ms() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => duration.as_millis().min(i64::MAX as u128) as i64,
        Err(error) => -(error.duration().as_millis().min(i64::MAX as u128) as i64),
    }
}

#[cfg(unix)]
fn os_random(buffer: &mut [u8]) -> bool {
    use std::io::Read;
    match std::fs::File::open("/dev/urandom") {
        Ok(mut file) => file.read_exact(buffer).is_ok(),
        Err(_) => false,
    }
}

#[cfg(windows)]
fn os_random(buffer: &mut [u8]) -> bool {
    // BCryptGenRandom with BCRYPT_USE_SYSTEM_PREFERRED_RNG.
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut core::ffi::c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }
    const SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            SYSTEM_PREFERRED_RNG,
        ) == 0
    }
}

#[cfg(not(any(unix, windows)))]
fn os_random(_buffer: &mut [u8]) -> bool {
    false
}

fn fill_fallback(buffer: &mut [u8]) {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut state = system_now_ms() as u64
        ^ (u64::from(std::process::id()) << 32)
        ^ COUNTER
            .fetch_add(1, Ordering::Relaxed)
            .wrapping_mul(0x9e37_79b9_7f4a_7c15);
    for chunk in buffer.chunks_mut(8) {
        // SplitMix64.
        state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut value = state;
        value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        value ^= value >> 31;
        let bytes = value.to_le_bytes();
        chunk.copy_from_slice(&bytes[..chunk.len()]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_ids_are_uuid_v4() {
        let id = generate_install_id();
        assert_eq!(id.len(), 36);
        assert_eq!(id.as_bytes()[8], b'-');
        assert_eq!(id.as_bytes()[13], b'-');
        assert_eq!(id.as_bytes()[18], b'-');
        assert_eq!(id.as_bytes()[23], b'-');
        assert_eq!(id.as_bytes()[14], b'4');
        assert!(matches!(id.as_bytes()[19], b'8' | b'9' | b'a' | b'b'));
        assert!(id
            .chars()
            .all(|character| character.is_ascii_hexdigit() || character == '-'));
        assert_ne!(id, generate_install_id());
    }

    #[test]
    fn rng_stays_in_range() {
        for _ in 0..100 {
            let value = default_rng();
            assert!((0.0..1.0).contains(&value));
        }
    }

    #[test]
    fn clock_is_plausible() {
        assert!(system_now_ms() > 1_600_000_000_000);
    }
}

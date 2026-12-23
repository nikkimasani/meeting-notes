// Build from repository root with sh rust/build.sh
// One 100 ms block of 16 kHz mono samples. The JS caller owns this buffer
// exclusively during each synchronous call.
static mut INPUT: [i16; 1600] = [0; 1600];

#[no_mangle]
pub extern "C" fn input() -> *mut i16 {
    core::ptr::addr_of_mut!(INPUT).cast()
}

fn amplitude(samples: &[i16]) -> u32 {
    samples.iter().map(|s| s.unsigned_abs() as u32).max().unwrap_or(0)
}

#[no_mangle]
pub extern "C" fn peak(len: usize) -> u32 {
    // SAFETY: static aligned buffer, bounded length, single-threaded Wasm instance.
    amplitude(unsafe { core::slice::from_raw_parts(input(), len.min(1600)) })
}

#[test]
fn measures_full_range() {
    assert_eq!(amplitude(&[0, -32768, 32767]), 32768);
    assert_eq!(amplitude(&[]), 0);
    assert_eq!(amplitude(&[0, -123, 8]), 123);
}

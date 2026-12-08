//! Print the profile this machine reports, so a hardware change can be checked by eye.
fn main() {
    println!(
        "{}",
        serde_json::to_string_pretty(&hardware_probe::probe()).unwrap()
    );
}

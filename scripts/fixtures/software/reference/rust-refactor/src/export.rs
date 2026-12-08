use crate::{cursor, Event};
pub fn export_after(events: &[Event], after: Option<u64>, limit: usize) -> Vec<String> {
    cursor::select(events, after, limit)
        .into_iter()
        .map(|event| event.value)
        .collect()
}

use crate::Event;
pub fn export_after(events: &[Event], after: Option<u64>, limit: usize) -> Vec<String> {
    events
        .iter()
        .filter(|event| after.is_none_or(|cursor| event.sequence > cursor))
        .take(limit)
        .map(|event| event.value.clone())
        .collect()
}

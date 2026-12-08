use crate::Event;
pub fn select(events: &[Event], after: Option<u64>, limit: usize) -> Vec<Event> {
    events
        .iter()
        .filter(|event| after.is_none_or(|cursor| event.sequence > cursor))
        .take(limit)
        .cloned()
        .collect()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Event {
    pub sequence: u64,
    pub value: String,
}
pub mod export;
pub fn page(events: &[Event], after: Option<u64>, limit: usize) -> Vec<Event> {
    events
        .iter()
        .filter(|event| after.is_none_or(|cursor| event.sequence >= cursor))
        .take(limit)
        .cloned()
        .collect()
}

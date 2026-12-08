#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Event {
    pub sequence: u64,
    pub value: String,
}
pub mod cursor;
pub mod export;
pub fn page(events: &[Event], after: Option<u64>, limit: usize) -> Vec<Event> {
    cursor::select(events, after, limit)
}

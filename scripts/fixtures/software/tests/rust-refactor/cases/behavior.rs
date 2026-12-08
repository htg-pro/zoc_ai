use fixture_cursor::{export::export_after, page, Event};
fn events() -> Vec<Event> {
    (1..=4)
        .map(|sequence| Event {
            sequence,
            value: sequence.to_string(),
        })
        .collect()
}
#[test]
fn cursor_excludes_the_previously_seen_event() {
    assert_eq!(
        page(&events(), Some(2), 2)
            .iter()
            .map(|e| e.sequence)
            .collect::<Vec<_>>(),
        vec![3, 4]
    );
}
#[test]
fn first_page_has_bounded_size() {
    assert_eq!(page(&events(), None, 2).len(), 2);
}
#[test]
fn zero_limit_is_empty() {
    assert!(page(&events(), None, 0).is_empty());
}
#[test]
fn empty_input_stays_empty() {
    assert!(page(&[], None, 10).is_empty());
}
#[test]
fn exhausted_cursor_is_empty() {
    assert!(page(&events(), Some(4), 2).is_empty());
}
#[test]
fn maximum_cursor_never_overflows() {
    assert!(page(
        &[Event {
            sequence: u64::MAX,
            value: "end".into()
        }],
        Some(u64::MAX),
        1
    )
    .is_empty());
}
#[test]
fn pagination_does_not_mutate_the_input() {
    let source = events();
    let original = source.clone();
    page(&source, Some(1), 2);
    assert_eq!(source, original);
}
#[test]
fn export_obeys_the_same_cursor() {
    assert_eq!(export_after(&events(), Some(2), 2), vec!["3", "4"]);
}
#[test]
fn shared_cursor_api_and_both_callers_are_used() {
    assert_eq!(
        fixture_cursor::cursor::select(&events(), Some(2), 2),
        page(&events(), Some(2), 2)
    );
    assert!(std::fs::read_to_string(
        std::path::Path::new(&std::env::var("FIXTURE_SOURCE_ROOT").unwrap()).join("lib.rs")
    )
    .unwrap()
    .contains("cursor::select"));
    assert!(std::fs::read_to_string(
        std::path::Path::new(&std::env::var("FIXTURE_SOURCE_ROOT").unwrap()).join("export.rs")
    )
    .unwrap()
    .contains("cursor::select"));
}

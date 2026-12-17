//! The canonical host `comments` append rule.
//!
//! Device and VirtualMachine store their comment thread in the same
//! `comments` text column. One append keeps the stored text as an exact prefix
//! and adds the new segment on its own line, so concurrent writers that
//! serialize on the row lock leave every addition in the order the lock was
//! granted. Both repositories share this rule instead of composing the text in
//! two SQL statements.

use crate::errors::AppError;
use crate::inventory::domain::native::catalog::MAX_TEXT_CHARS;

/// Upper bound of one appended comment segment: the shared 4000-character
/// free-text bound of the Inventory text fields.
pub const MAX_APPENDED_COMMENT_CHARS: usize = MAX_TEXT_CHARS;

/// Validate one `append_comments` segment and return its trimmed text.
///
/// Leading and trailing whitespace is removed; a segment that is empty after
/// trimming, or longer than [`MAX_APPENDED_COMMENT_CHARS`], is refused. The
/// writer calls this before it opens the mutation transaction so an invalid
/// request never takes the graph or row locks.
///
/// # Errors
///
/// [`AppError::Validation`] for an empty or oversized segment.
pub fn normalize_append_segment(segment: &str) -> Result<String, AppError> {
    let trimmed = segment.trim();
    if trimmed.is_empty() {
        return Err(AppError::Validation(
            "append_comments must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_APPENDED_COMMENT_CHARS {
        return Err(AppError::Validation(format!(
            "append_comments must contain at most {MAX_APPENDED_COMMENT_CHARS} characters"
        )));
    }
    Ok(trimmed.to_owned())
}

/// Compose the stored `comments` text from its current value and one normalized
/// segment.
///
/// The current text is never rewritten: it stays an exact prefix. An empty
/// current value receives the segment alone; otherwise the segment becomes a
/// new line, and an existing trailing newline is not doubled.
pub fn append_comment_segment(current: &str, segment: &str) -> String {
    if current.is_empty() {
        return segment.to_owned();
    }
    if current.ends_with('\n') {
        return format!("{current}{segment}");
    }
    format!("{current}\n{segment}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_current_value_receives_the_segment_alone() {
        assert_eq!(append_comment_segment("", "first"), "first");
    }

    #[test]
    fn each_append_adds_one_line_after_the_stored_text() {
        assert_eq!(append_comment_segment("first", "second"), "first\nsecond");
        assert_eq!(
            append_comment_segment("first\nsecond", "third"),
            "first\nsecond\nthird"
        );
    }

    #[test]
    fn an_existing_trailing_newline_is_not_doubled() {
        assert_eq!(append_comment_segment("first\n", "second"), "first\nsecond");
    }

    #[test]
    fn segment_is_trimmed_and_an_empty_one_is_refused() {
        assert_eq!(
            normalize_append_segment("  second\n").expect("valid segment"),
            "second"
        );
        for empty in ["", "   ", "\n\t"] {
            assert!(matches!(
                normalize_append_segment(empty),
                Err(AppError::Validation(_))
            ));
        }
    }

    #[test]
    fn segment_bound_is_the_shared_text_bound() {
        let at_bound = "x".repeat(MAX_APPENDED_COMMENT_CHARS);
        assert!(normalize_append_segment(&at_bound).is_ok());
        let over_bound = "x".repeat(MAX_APPENDED_COMMENT_CHARS + 1);
        assert!(matches!(
            normalize_append_segment(&over_bound),
            Err(AppError::Validation(_))
        ));
    }
}

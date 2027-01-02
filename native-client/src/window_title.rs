//! The exact application caption in both display languages. The window-policy
//! finder must still identify this process/thread's unique application window.
pub(crate) const ZH: &str = "吉吉 · 团队协同";
pub(crate) const EN: &str = "Jiji · Team collaboration";
#[allow(dead_code)]
pub(crate) fn title(english: bool) -> &'static str {
    if english { EN } else { ZH }
}
#[allow(dead_code)]
pub(crate) fn matches(candidate: &str) -> bool {
    matches!(candidate, ZH | EN)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_exact_own_product_captions_match() {
        assert!(matches(title(true)));
        assert!(matches(title(false)));
        assert!(!matches("吉吉"));
        assert!(!matches("Jiji"));
        assert!(!matches("Jiji · Team collaboration - another window"));
    }
}

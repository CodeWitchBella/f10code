//! The compiled scope vocabulary and subset checks. `packages/contracts/src/scopes.parity.test.ts`
//! fails when these lists drift from `AuthGrantScope` and `authScopeResponse` in contracts.

/// Every scope a device or pairing link can hold (`AuthGrantScope`: the retired
/// `review:write`/`relay:*` grant nothing and are never issued).
pub const GRANT_SCOPES: &[&str] = &[
    "orchestration:read",
    "orchestration:operate",
    "settings:write",
    "providers:manage",
    "environment:maintain",
    "preview:operate",
    "diagnostics:read",
    "terminal:read",
    "terminal:operate",
    "filesystem:read",
    "filesystem:write",
    "source-control:write",
    "access:read",
    "access:write",
];

/// The `scopes` field of `authScopeResponse` keeps only these (older clients read it);
/// `permissions` carries everything.
pub const LEGACY_RESPONSE_SCOPES: &[&str] = &[
    "orchestration:read",
    "orchestration:operate",
    "terminal:operate",
    "review:write",
    "access:read",
    "access:write",
    "relay:read",
    "relay:write",
];

pub const ACCESS_READ: &str = "access:read";
pub const ACCESS_WRITE: &str = "access:write";
pub const ORCHESTRATION_READ: &str = "orchestration:read";

pub fn is_grant_scope(scope: &str) -> bool {
    GRANT_SCOPES.contains(&scope)
}

/// Whether every scope in `wanted` is held.
pub fn is_subset<S: AsRef<str>>(wanted: &[S], held: &[S]) -> bool {
    wanted
        .iter()
        .all(|scope| held.iter().any(|h| h.as_ref() == scope.as_ref()))
}

pub fn holds<S: AsRef<str>>(held: &[S], scope: &str) -> bool {
    held.iter().any(|h| h.as_ref() == scope)
}

/// `scopes` deduplicated in `GRANT_SCOPES` order, or `None` if any is not a grant scope.
pub fn normalize<S: AsRef<str>>(scopes: &[S]) -> Option<Vec<String>> {
    if !scopes.iter().all(|scope| is_grant_scope(scope.as_ref())) {
        return None;
    }
    Some(
        GRANT_SCOPES
            .iter()
            .filter(|known| scopes.iter().any(|scope| scope.as_ref() == **known))
            .map(|scope| (*scope).to_owned())
            .collect(),
    )
}

pub fn all_grant_scopes() -> Vec<String> {
    GRANT_SCOPES
        .iter()
        .map(|scope| (*scope).to_owned())
        .collect()
}

/// `authScopeResponse(scopes).scopes`.
pub fn legacy_response_scopes(scopes: &[String]) -> Vec<String> {
    scopes
        .iter()
        .filter(|scope| LEGACY_RESPONSE_SCOPES.contains(&scope.as_str()))
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_orders_dedupes_and_refuses_unknown() {
        assert_eq!(
            normalize(&["access:write", "orchestration:read", "access:write"]),
            Some(vec![
                "orchestration:read".to_owned(),
                "access:write".to_owned()
            ])
        );
        assert_eq!(normalize(&["review:write"]), None);
        assert_eq!(normalize(&["relay:read"]), None);
        assert_eq!(normalize(&["ACCESS:WRITE"]), None);
    }

    #[test]
    fn subset() {
        assert!(is_subset(&["a"], &["a", "b"]));
        assert!(!is_subset(&["a", "c"], &["a", "b"]));
        assert!(is_subset::<&str>(&[], &["a"]));
    }
}

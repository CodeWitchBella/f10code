//! The caller's subordinate ids, read as shadow-utils' newuidmap reads them, and the host ids a
//! slot maps to.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Range {
    pub start: u64,
    pub count: u64,
}

/// The first name `/etc/passwd` gives `uid`, as getpwuid with the files backend answers.
pub fn passwd_name(passwd: &str, uid: u32) -> Option<&str> {
    passwd.lines().find_map(|line| {
        let mut fields = line.split(':');
        let name = fields.next()?;
        let _password = fields.next()?;
        let id = parse_id(fields.next()?)?;
        (id == u64::from(uid) && !name.is_empty()).then_some(name)
    })
}

/// Decimal digits only, as shadow-utils parses ids.
fn parse_id(field: &str) -> Option<u64> {
    if field.is_empty() || field.len() > 10 || !field.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    field.parse().ok()
}

fn parse_line(line: &str) -> Option<(&str, Range)> {
    let mut fields = line.split(':');
    let owner = fields.next()?;
    let start = parse_id(fields.next()?)?;
    let count = parse_id(fields.next()?)?;
    if fields.next().is_some() || owner.is_empty() || count == 0 {
        return None;
    }
    // Ids are 32-bit and (uid_t)-1 is never one.
    if start + count > u64::from(u32::MAX) {
        return None;
    }
    Some((owner, Range { start, count }))
}

/// The caller's line of `/etc/subuid` or `/etc/subgid`: as shadow-utils matches an owner, the
/// first line naming the user, else the first whose owner is the uid in digits.
pub fn subordinate_range(content: &str, name: Option<&str>, uid: u32) -> Option<Range> {
    let lines = || content.lines().filter_map(parse_line);
    let by_name = name.and_then(|name| lines().find(|(owner, _)| *owner == name));
    by_name
        .or_else(|| lines().find(|(owner, _)| parse_id(owner) == Some(u64::from(uid))))
        .map(|(_, range)| range)
}

/// The host id of `slot`'s VM: counted down from the top of the range, so it rarely meets the ids
/// container tools hand out from the bottom. Slots take the lower half of the range's size only.
pub fn host_id(range: Range, slot: u64) -> Option<u32> {
    if slot >= range.count / 2 {
        return None;
    }
    u32::try_from(range.start + range.count - 1 - slot).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASSWD: &str = "root:x:0:0:root:/root:/bin/bash\n\
        isabella:x:1000:1000::/home/isabella:/bin/bash\n\
        alias:x:1000:1000::/home/alias:/bin/sh\n\
        broken:x:12a:1::/:/bin/sh\n";

    #[test]
    fn passwd_names_the_first_line_with_the_uid() {
        assert_eq!(passwd_name(PASSWD, 1000), Some("isabella"));
        assert_eq!(passwd_name(PASSWD, 0), Some("root"));
        assert_eq!(passwd_name(PASSWD, 12), None);
        assert_eq!(passwd_name(PASSWD, 4242), None);
    }

    const SUBUID: &str = "podman:100000:65536\n\
        isabella:524288:65536\n\
        isabella:1000000:65536\n\
        1001:200000:65536\n\
        bad:1:2:3\n\
        neg:-5:10\n\
        zero:300000:0\n\
        big:4294967000:1000\n\
        \n\
        # comment:1:1\n";

    #[test]
    fn matches_by_name_first() {
        assert_eq!(
            subordinate_range(SUBUID, Some("isabella"), 1000),
            Some(Range {
                start: 524288,
                count: 65536
            })
        );
    }

    #[test]
    fn matches_by_uid_in_digits_when_no_line_names_the_user() {
        assert_eq!(
            subordinate_range(SUBUID, Some("sssd-user"), 1001),
            Some(Range {
                start: 200000,
                count: 65536
            })
        );
        assert_eq!(
            subordinate_range(SUBUID, None, 1001),
            Some(Range {
                start: 200000,
                count: 65536
            })
        );
    }

    #[test]
    fn never_matches_someone_else_or_a_malformed_line() {
        assert_eq!(subordinate_range(SUBUID, Some("nobody"), 4242), None);
        assert_eq!(subordinate_range(SUBUID, Some("bad"), 1), None);
        assert_eq!(subordinate_range(SUBUID, Some("neg"), 1), None);
        assert_eq!(subordinate_range(SUBUID, Some("zero"), 1), None);
        assert_eq!(subordinate_range(SUBUID, Some("big"), 1), None);
        // A name that is a prefix of a line's owner is not that owner.
        assert_eq!(subordinate_range(SUBUID, Some("isa"), 4242), None);
        // Name matching wins over a uid line for the same account.
        assert_eq!(
            subordinate_range("1000:5:10\nme:100:10\n", Some("me"), 1000)
                .unwrap()
                .start,
            100
        );
    }

    #[test]
    fn host_ids_count_down_from_the_top_of_the_lower_half() {
        let range = Range {
            start: 524288,
            count: 65536,
        };
        assert_eq!(host_id(range, 0), Some(589823));
        assert_eq!(host_id(range, 1), Some(589822));
        assert_eq!(host_id(range, 32767), Some(557056));
        assert_eq!(host_id(range, 32768), None);
        assert_eq!(host_id(range, u64::MAX), None);
        assert_eq!(
            host_id(
                Range {
                    start: 10,
                    count: 1
                },
                0
            ),
            None
        );
        assert_eq!(
            host_id(
                Range {
                    start: 10,
                    count: 2
                },
                0
            ),
            Some(11)
        );
        assert_eq!(
            host_id(
                Range {
                    start: 10,
                    count: 2
                },
                1
            ),
            None
        );
    }
}

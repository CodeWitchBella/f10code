//! The little JSON the broker speaks: requests are one flat object of strings, small whole numbers
//! and booleans, and anything else is refused, never guessed at. The slot map nests objects of
//! the same values (`parse_object`).

#[derive(Debug, PartialEq, Eq)]
pub enum Value {
    String(String),
    Number(u64),
    Bool(bool),
}

/// A value or an object of them, as the slot map nests them.
#[derive(Debug, PartialEq, Eq)]
pub enum Node {
    Value(Value),
    Object(Vec<(String, Node)>),
}

/// Whole numbers up to this many digits; nothing the protocol carries needs more.
const MAX_DIGITS: usize = 15;

struct Parser<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Parser<'_> {
    fn skip_space(&mut self) {
        while matches!(self.bytes.get(self.at), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn expect(&mut self, byte: u8) -> Result<(), String> {
        self.skip_space();
        if self.bytes.get(self.at) == Some(&byte) {
            self.at += 1;
            Ok(())
        } else {
            Err(format!("expected {:?} at byte {}", byte as char, self.at))
        }
    }

    fn peek(&mut self) -> Option<u8> {
        self.skip_space();
        self.bytes.get(self.at).copied()
    }

    fn hex4(&mut self) -> Result<u32, String> {
        let digits = self
            .bytes
            .get(self.at..self.at + 4)
            .and_then(|digits| std::str::from_utf8(digits).ok())
            .filter(|digits| digits.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or("a \\u escape needs four hex digits")?;
        self.at += 4;
        Ok(u32::from_str_radix(digits, 16).expect("checked hex digits"))
    }

    fn string(&mut self) -> Result<String, String> {
        self.expect(b'"')?;
        let mut out = Vec::new();
        loop {
            let byte = *self.bytes.get(self.at).ok_or("unterminated string")?;
            self.at += 1;
            match byte {
                b'"' => break,
                b'\\' => {
                    let escape = *self.bytes.get(self.at).ok_or("unterminated string")?;
                    self.at += 1;
                    let decoded = match escape {
                        b'"' => '"',
                        b'\\' => '\\',
                        b'/' => '/',
                        b'b' => '\u{8}',
                        b'f' => '\u{c}',
                        b'n' => '\n',
                        b'r' => '\r',
                        b't' => '\t',
                        b'u' => char::from_u32(self.hex4()?)
                            .ok_or("a \\u escape names a lone surrogate")?,
                        _ => return Err("unknown string escape".into()),
                    };
                    out.extend_from_slice(decoded.encode_utf8(&mut [0; 4]).as_bytes());
                }
                0..=0x1f => return Err("control character in a string".into()),
                _ => out.push(byte),
            }
        }
        String::from_utf8(out).map_err(|_| "a string is not UTF-8".into())
    }

    fn number(&mut self) -> Result<u64, String> {
        let start = self.at;
        while self.bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
            self.at += 1;
        }
        let digits = &self.bytes[start..self.at];
        let next = self.bytes.get(self.at);
        if digits.is_empty()
            || digits.len() > MAX_DIGITS
            || (digits.len() > 1 && digits[0] == b'0')
            || matches!(next, Some(b'.' | b'e' | b'E'))
        {
            return Err("numbers must be whole, non-negative and short".into());
        }
        Ok(digits
            .iter()
            .fold(0, |n, digit| n * 10 + u64::from(digit - b'0')))
    }

    fn word(&mut self, word: &[u8]) -> bool {
        if self.bytes[self.at..].starts_with(word) {
            self.at += word.len();
            true
        } else {
            false
        }
    }

    fn value(&mut self) -> Result<Value, String> {
        match self.peek() {
            Some(b'"') => self.string().map(Value::String),
            Some(b'0'..=b'9') => self.number().map(Value::Number),
            Some(b't') if self.word(b"true") => Ok(Value::Bool(true)),
            Some(b'f') if self.word(b"false") => Ok(Value::Bool(false)),
            _ => Err(format!(
                "values are strings, whole numbers or booleans (byte {})",
                self.at
            )),
        }
    }

    /// An object, with objects in it down to `depth` more levels.
    fn object(&mut self, depth: usize) -> Result<Vec<(String, Node)>, String> {
        self.expect(b'{')?;
        let mut fields: Vec<(String, Node)> = Vec::new();
        if self.peek() == Some(b'}') {
            self.at += 1;
            return Ok(fields);
        }
        loop {
            let key = self.string()?;
            if fields.iter().any(|(seen, _)| *seen == key) {
                return Err(format!("{key} given twice"));
            }
            self.expect(b':')?;
            let node = if depth > 0 && self.peek() == Some(b'{') {
                Node::Object(self.object(depth - 1)?)
            } else {
                Node::Value(self.value()?)
            };
            fields.push((key, node));
            match self.peek() {
                Some(b',') => self.at += 1,
                Some(b'}') => {
                    self.at += 1;
                    return Ok(fields);
                }
                _ => return Err(format!("expected , or }} at byte {}", self.at)),
            }
        }
    }
}

/// One object nesting objects down to `depth` levels, each key at most once in each.
pub fn parse_object(bytes: &[u8], depth: usize) -> Result<Vec<(String, Node)>, String> {
    let mut parser = Parser { bytes, at: 0 };
    let fields = parser.object(depth)?;
    parser.skip_space();
    if parser.at != bytes.len() {
        return Err("text after the object".into());
    }
    Ok(fields)
}

/// One object of plain values, each key at most once.
pub fn parse_flat_object(bytes: &[u8]) -> Result<Vec<(String, Value)>, String> {
    Ok(parse_object(bytes, 0)?
        .into_iter()
        .filter_map(|(key, node)| match node {
            Node::Value(value) => Some((key, value)),
            Node::Object(_) => None,
        })
        .collect())
}

/// `text` as a JSON string, quotes included.
pub fn string(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c == '\u{2028}' || c == '\u{2029}' => {
                out.push_str(&format!("\\u{:04x}", c as u32))
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_flat_object() {
        assert_eq!(
            parse_flat_object(
                br#" { "op" : "start", "slot":7, "wait":false, "x":"a\"\u00e9\n" } "#
            ),
            Ok(vec![
                ("op".into(), Value::String("start".into())),
                ("slot".into(), Value::Number(7)),
                ("wait".into(), Value::Bool(false)),
                ("x".into(), Value::String("a\"é\n".into())),
            ])
        );
        assert_eq!(parse_flat_object(b"{}"), Ok(vec![]));
    }

    #[test]
    fn refuses_anything_else() {
        for bad in [
            "",
            "[]",
            "{",
            r#"{"a":1,}"#,
            r#"{"a":1}{}"#,
            r#"{"a":1} x"#,
            r#"{"a":{}}"#,
            r#"{"a":[1]}"#,
            r#"{"a":null}"#,
            r#"{"a":-1}"#,
            r#"{"a":1.5}"#,
            r#"{"a":1e3}"#,
            r#"{"a":01}"#,
            r#"{"a":1234567890123456}"#,
            r#"{"a":"\ud800"}"#,
            r#"{"a":"\x"}"#,
            "{\"a\":\"\u{1}\"}",
            r#"{"a":1,"a":2}"#,
            r#"{a:1}"#,
            r#"{"a":True}"#,
        ] {
            assert!(parse_flat_object(bad.as_bytes()).is_err(), "{bad:?}");
        }
        assert!(parse_flat_object(b"{\"a\":\"\xff\"}").is_err());
    }

    #[test]
    fn nests_objects_only_as_deep_as_asked() {
        assert_eq!(
            parse_object(br#"{"v":1,"s":{"a":{"x":"y"},"b":{}}}"#, 2),
            Ok(vec![
                ("v".into(), Node::Value(Value::Number(1))),
                (
                    "s".into(),
                    Node::Object(vec![
                        (
                            "a".into(),
                            Node::Object(vec![(
                                "x".into(),
                                Node::Value(Value::String("y".into()))
                            )])
                        ),
                        ("b".into(), Node::Object(vec![])),
                    ])
                ),
            ])
        );
        assert!(parse_object(br#"{"s":{"a":{"x":{}}}}"#, 2).is_err());
        assert!(parse_object(br#"{"s":{"a":1,"a":2}}"#, 2).is_err());
        assert!(parse_object(br#"{"s":{"a":[1]}}"#, 2).is_err());
    }

    #[test]
    fn writes_strings_any_parser_reads_back() {
        assert_eq!(string("a\"b\\c\nd\u{1}é"), r#""a\"b\\c\nd\u0001é""#);
        let written = format!("{{\"k\":{}}}", string("x\"\\\n\u{7}y"));
        assert_eq!(
            parse_flat_object(written.as_bytes()),
            Ok(vec![("k".into(), Value::String("x\"\\\n\u{7}y".into()))])
        );
    }
}

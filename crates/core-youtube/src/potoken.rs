#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PoTokenSignal {
    Ready(u64),
    InitErr(String),
    MintOk { req_id: u64, token: String },
    MintErr { req_id: u64, error: String },
}

pub fn parse_potoken_title(title: &str) -> Option<PoTokenSignal> {
    let rest = title.strip_prefix("__BC_POT__:")?;
    let (_seq, after_seq) = rest.split_once(':')?;
    let (kind, payload) = after_seq.split_once(':')?;
    match kind {
        "READY" => {
            let ttl = payload.parse::<u64>().ok().filter(|&v| v > 0)?;
            Some(PoTokenSignal::Ready(ttl))
        }
        "INIT_ERR" => Some(PoTokenSignal::InitErr(payload.to_string())),
        "OK" => {
            let (id_str, token) = payload.split_once(':')?;
            let req_id = id_str.parse::<u64>().ok()?;
            if token.is_empty() {
                return None;
            }
            Some(PoTokenSignal::MintOk {
                req_id,
                token: token.to_string(),
            })
        }
        "ERR" => {
            let (id_str, error) = payload.split_once(':')?;
            let req_id = id_str.parse::<u64>().ok()?;
            Some(PoTokenSignal::MintErr {
                req_id,
                error: error.to_string(),
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ready_signal() {
        assert_eq!(
            parse_potoken_title("__BC_POT__:1:READY:43200"),
            Some(PoTokenSignal::Ready(43200))
        );
        assert_eq!(parse_potoken_title("__BC_POT__:1:READY:0"), None);
        assert_eq!(parse_potoken_title("__BC_POT__:1:READY:nope"), None);
    }

    #[test]
    fn parses_init_err_signal_with_colons() {
        assert_eq!(
            parse_potoken_title("__BC_POT__:2:INIT_ERR:Create failed: status 403"),
            Some(PoTokenSignal::InitErr(
                "Create failed: status 403".to_string()
            ))
        );
    }

    #[test]
    fn parses_mint_ok_and_err_signals() {
        assert_eq!(
            parse_potoken_title("__BC_POT__:3:OK:42:abc-def_123=="),
            Some(PoTokenSignal::MintOk {
                req_id: 42,
                token: "abc-def_123==".to_string()
            })
        );
        assert_eq!(
            parse_potoken_title("__BC_POT__:4:OK:7:tok:with:colon"),
            Some(PoTokenSignal::MintOk {
                req_id: 7,
                token: "tok:with:colon".to_string()
            })
        );
        assert_eq!(
            parse_potoken_title("__BC_POT__:5:ERR:9:MNT:Failed"),
            Some(PoTokenSignal::MintErr {
                req_id: 9,
                error: "MNT:Failed".to_string()
            })
        );
    }

    #[test]
    fn ignores_unrelated_titles() {
        assert_eq!(parse_potoken_title("BitChord PoToken"), None);
        assert_eq!(parse_potoken_title("robots.txt"), None);
        assert_eq!(parse_potoken_title("__BC_POT__:1:OK:3:"), None);
    }
}

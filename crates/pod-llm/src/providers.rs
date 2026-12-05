//! The provider table: one entry per OpenAI-compatible service Rustel calls.
//!
//! The studio's pod pane, the Android host and any script read this list, so a
//! player names a provider by [`ProviderPreset::id`] instead of typing a base
//! URL and a model name. Each entry carries the base the client appends
//! `/chat/completions` to, the model to start with, and whether the service
//! needs a key.

use super::Endpoint;

/// One OpenAI-compatible provider a player can pick.
///
/// `endpoint` is the part ahead of `/chat/completions`: a scheme, a host and
/// the provider's version prefix, with no trailing slash. `needs_key` false
/// means the service answers without a key, which only the local servers do,
/// and the caller then passes an empty key to [`Endpoint`]. `note` is short
/// text for the player, empty when a preset has nothing to say.
#[derive(Clone, Copy, Debug)]
pub struct ProviderPreset {
    /// The stable name a settings file, a command line and the Android host
    /// share: lowercase ASCII, digits and `-`.
    pub id: &'static str,
    /// The name the player sees.
    pub label: &'static str,
    /// The base URL the client appends `/chat/completions` to.
    pub endpoint: &'static str,
    /// The model to start with, empty for a server whose loaded model the
    /// player must name.
    pub model: &'static str,
    /// Whether the service needs an API key.
    pub needs_key: bool,
    /// One line for the player, empty when there is nothing to say.
    pub note: &'static str,
}

impl ProviderPreset {
    /// The endpoint this preset describes, called with the caller's `key`.
    pub fn to_endpoint(&self, key: impl Into<String>) -> Endpoint {
        Endpoint::new(self.endpoint, self.model, key)
    }
}

/// The providers, in the order a picker shows them.
pub const PROVIDERS: &[ProviderPreset] = &[
    ProviderPreset {
        id: "lunaroute",
        label: "Lunaroute",
        endpoint: "https://gw.lunaroute.com/v1",
        model: "deepseek-4.1-flash",
        needs_key: true,
        // One line a wide sheet can hold: the sheet's wrapped block is
        // dropped once the row itself has room for its longest explanation,
        // so a longer note would be cut on that width. The 2048-token detail
        // lives in docs/studio.md's table.
        note: "Other models are selectable, for example glm-5.3-flash; a \
               deep reasoning model can return no score.",
    },
    ProviderPreset {
        id: "openai",
        label: "OpenAI",
        endpoint: "https://api.openai.com/v1",
        model: "gpt-4o-mini",
        needs_key: true,
        note: "",
    },
    ProviderPreset {
        id: "deepseek",
        label: "DeepSeek",
        endpoint: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        needs_key: true,
        note: "",
    },
    ProviderPreset {
        id: "openrouter",
        label: "OpenRouter",
        endpoint: "https://openrouter.ai/api/v1",
        model: "deepseek/deepseek-chat",
        needs_key: true,
        note: "The model is a full vendor/model id, for example \
               deepseek/deepseek-chat.",
    },
    ProviderPreset {
        id: "groq",
        label: "Groq",
        endpoint: "https://api.groq.com/openai/v1",
        model: "llama-3.3-70b-versatile",
        needs_key: true,
        note: "",
    },
    ProviderPreset {
        id: "mistral",
        label: "Mistral",
        endpoint: "https://api.mistral.ai/v1",
        model: "mistral-large-latest",
        needs_key: true,
        note: "",
    },
    ProviderPreset {
        id: "together",
        label: "Together",
        endpoint: "https://api.together.xyz/v1",
        model: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
        needs_key: true,
        note: "",
    },
    ProviderPreset {
        id: "ollama",
        label: "Ollama",
        endpoint: "http://localhost:11434/v1",
        model: "llama3.2",
        needs_key: false,
        note: "A local server: no key is needed.",
    },
    ProviderPreset {
        id: "lmstudio",
        label: "LM Studio",
        endpoint: "http://localhost:1234/v1",
        model: "",
        needs_key: false,
        note: "A local server: name the id of the model it has loaded.",
    },
];

/// The whole table, [`PROVIDERS`], for a caller that iterates it.
pub fn presets() -> &'static [ProviderPreset] {
    PROVIDERS
}

/// The preset with this [`id`](ProviderPreset::id), or `None` when the table
/// has no such provider.
pub fn preset(id: &str) -> Option<&'static ProviderPreset> {
    PROVIDERS.iter().find(|preset| preset.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::HashSet;

    /// An absolute HTTP URL split the way the client uses it.
    struct ParsedUrl<'a> {
        scheme: &'a str,
        host: &'a str,
        path: &'a str,
    }

    /// Splits `url` without a URL library. An endpoint here carries no user
    /// info, query or fragment, so the first `/` after the scheme ends the
    /// authority.
    fn parse_url(url: &str) -> ParsedUrl<'_> {
        let (scheme, rest) = url
            .split_once("://")
            .unwrap_or_else(|| panic!("{url} carries no scheme separator"));
        let (authority, path) = match rest.find('/') {
            Some(at) => (&rest[..at], &rest[at..]),
            None => (rest, ""),
        };
        ParsedUrl {
            scheme,
            host: host_of(authority),
            path,
        }
    }

    /// The host of an `authority`, without the port when one is spelled with
    /// digits.
    fn host_of(authority: &str) -> &str {
        match authority.rsplit_once(':') {
            Some((host, port)) if port.chars().all(|c| c.is_ascii_digit()) => host,
            _ => authority,
        }
    }

    /// The servers that run on the machine the player is sitting at.
    fn is_local(host: &str) -> bool {
        matches!(host, "localhost" | "127.0.0.1" | "[::1]")
    }

    #[test]
    fn every_endpoint_is_a_prefix_the_client_can_append_to() {
        for preset in presets() {
            let base = parse_url(preset.endpoint);
            assert!(
                !preset.endpoint.ends_with('/'),
                "{}: no trailing slash, so appending one keeps a single slash: {}",
                preset.id,
                preset.endpoint
            );
            assert!(
                !preset
                    .endpoint
                    .to_ascii_lowercase()
                    .contains("/chat/completions"),
                "{}: the client appends the path itself: {}",
                preset.id,
                preset.endpoint
            );
            assert!(
                !preset.endpoint.contains([' ', '\t', '?', '#']),
                "{}: a base URL carries no space, query or fragment: {}",
                preset.id,
                preset.endpoint
            );
            assert!(
                matches!(base.scheme, "http" | "https"),
                "{}: {} is an HTTP URL, not {}",
                preset.id,
                preset.endpoint,
                base.scheme
            );
            assert!(
                !base.host.is_empty()
                    && base
                        .host
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-'),
                "{}: {} names a host and nothing before the path",
                preset.id,
                preset.endpoint
            );
            assert!(
                base.path.starts_with('/') && base.path.len() > 1,
                "{}: {} ends with the provider's version prefix, which every \
                 OpenAI-compatible path follows",
                preset.id,
                preset.endpoint
            );

            let request_url = format!("{}/chat/completions", preset.endpoint);
            let request = parse_url(&request_url);
            assert_eq!(
                request.path,
                format!("{}/chat/completions", base.path),
                "{}: the appended path is the only thing after the base",
                preset.id
            );
            assert_eq!(request.host, base.host, "{}", preset.id);
            assert_eq!(request.scheme, base.scheme, "{}", preset.id);
        }
    }

    #[test]
    fn only_a_local_server_is_plain_http_and_keyless() {
        for preset in presets() {
            let base = parse_url(preset.endpoint);
            let local = is_local(base.host);
            if !local {
                assert_eq!(
                    base.scheme, "https",
                    "{}: a key and the score travel only over TLS unless the \
                     server is this machine",
                    preset.id
                );
            }
            assert_eq!(
                preset.needs_key, !local,
                "{}: only a server on this machine answers without a key",
                preset.id
            );
        }
    }

    #[test]
    fn ids_are_unique_lowercase_and_reach_their_preset() {
        let mut seen = HashSet::new();
        for preset in presets() {
            assert!(
                !preset.id.is_empty(),
                "an id names a preset in a settings file"
            );
            assert!(
                preset
                    .id
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-'),
                "{}: an id reads the same in a settings file and on a command line",
                preset.id
            );
            assert!(seen.insert(preset.id), "{} appears once", preset.id);
            assert_eq!(
                crate::preset(preset.id).map(|found| found.label),
                Some(preset.label),
                "{} looks up by its own id",
                preset.id
            );
        }
        for id in [
            "lunaroute",
            "openai",
            "deepseek",
            "openrouter",
            "groq",
            "mistral",
            "together",
            "ollama",
            "lmstudio",
        ] {
            assert!(preset(id).is_some(), "{id} stays in the table");
        }
        assert!(preset("no-such-provider").is_none());
        assert_eq!(presets().len(), PROVIDERS.len());
    }

    #[test]
    fn labels_are_distinct_and_trimmed() {
        let mut seen = HashSet::new();
        for preset in presets() {
            assert!(!preset.label.is_empty(), "{} has a label", preset.id);
            assert_eq!(preset.label.trim(), preset.label, "{}", preset.id);
            assert!(seen.insert(preset.label), "{} appears once", preset.label);
        }
    }

    /// A note is text for one row: the sheet wraps it itself, so a run of
    /// spaces or a newline inside it means a broken string literal, not
    /// spacing the player asked for.
    #[test]
    fn notes_are_single_spaced_one_liners() {
        for preset in presets() {
            let note = preset.note;
            assert_eq!(note.trim(), note, "{}: {note:?}", preset.id);
            assert!(!note.contains('\n'), "{}: {note:?}", preset.id);
            assert!(!note.contains("  "), "{}: {note:?}", preset.id);
        }
    }

    /// A preset is a usable starting point: its model and base URL reach the
    /// request, and a preset that needs no key takes an empty one.
    #[test]
    fn a_preset_builds_the_request_the_client_sends() {
        for preset in presets() {
            let key = if preset.needs_key { "test-key" } else { "" };
            let body = preset
                .to_endpoint(key)
                .request_body("system text", "user text");
            assert_eq!(body["model"], preset.model, "{} names its model", preset.id);
            assert_eq!(body["stream"], false, "{}", preset.id);
            if preset.id != "lmstudio" {
                assert!(
                    !preset.model.trim().is_empty(),
                    "{} names a model to start with",
                    preset.id
                );
            }
        }
        // The one server that has no default model asks the player for the id
        // it loaded.
        assert_eq!(preset("lmstudio").map(|preset| preset.model), Some(""));
    }
}

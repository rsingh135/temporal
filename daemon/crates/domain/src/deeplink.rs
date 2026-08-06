//! Deep-link enrichment: turn a speculative catalog *app launch* into a launch
//! of a concrete web target, when the summon pool holds a relevant URL for that
//! app's domain. "Work on the app UI" that would merely open Figma becomes
//! "open the Figma file you were last in"; "review the PR" opens the PR page
//! rather than a blank browser.
//!
//! Scope is deliberately web-only: the target is always an `http(s)` URL that
//! rehydrates through the existing Chrome path (and its URL-scheme allowlist),
//! so no new launch mechanism or trust surface is introduced. The targets are
//! drawn only from URLs the user has actually observed (live desktop + history)
//! — never synthesized — so enrichment can't invent a destination.
//!
//! Everything here is pure and deterministic: no models, no network, no clock.

use std::collections::HashSet;

/// A web URL observed in the summon pool, with its relevance to the intent.
/// `host` is the lowercased registrable host (no port, no `www.`), precomputed
/// so matching stays allocation-light.
#[derive(Debug, Clone, PartialEq)]
pub struct PoolUrl {
    pub url: String,
    pub host: String,
    pub score: f64,
}

/// Minimum intent relevance for a URL to be worth attaching. Set below the
/// summon item-node cutoff (0.62) on purpose: enrichment's whole job is to
/// rescue a URL that was relevant but missed the bar to become its own node.
/// Still high enough that unrelated pool noise is not attached.
pub const DEEPLINK_MIN_SCORE: f64 = 0.40;

/// The web destinations an app's capabilities point at. Host lists are owned
/// (of `&'static str` literals) so combining several capabilities allocates
/// nothing beyond a small `Vec` that drops at the end of the call.
#[derive(Debug, Clone, PartialEq)]
pub enum WebAffinity {
    /// A browser: any web URL is a valid target.
    Any,
    /// A domain-specific app: only URLs on these hosts are valid targets.
    Hosts(Vec<&'static str>),
    /// No web target (a purely native app, e.g. a terminal or database GUI).
    /// Web-only enrichment leaves these as bare launches.
    None,
}

/// Web destinations for a single capability. Kept narrow and precise: a wrong
/// deep link is more jarring than a bare launch, so only well-known first-party
/// hosts are mapped. Hosts are matched as registrable-domain suffixes, so
/// `figma.com` also matches `www.figma.com`.
fn hosts_for_capability(cap: &str) -> &'static [&'static str] {
    match cap {
        "vcs" => &["github.com", "gitlab.com", "bitbucket.org"],
        "design" => &["figma.com", "sketch.com"],
        "planning" => &["linear.app", "atlassian.net", "trello.com", "asana.com"],
        "notes" => &["notion.so", "notion.site"],
        "ai-chat" => &["chatgpt.com", "chat.openai.com", "claude.ai"],
        _ => &[],
    }
}

/// Combined web affinity for an app with several capabilities. `browser`
/// subsumes everything (any URL); otherwise the per-capability host sets union.
fn affinity_for(capabilities: &[String]) -> WebAffinity {
    if capabilities.iter().any(|c| c == "browser") {
        return WebAffinity::Any;
    }
    let mut hosts: Vec<&'static str> = Vec::new();
    for cap in capabilities {
        for host in hosts_for_capability(cap) {
            if !hosts.contains(host) {
                hosts.push(host);
            }
        }
    }
    if hosts.is_empty() {
        WebAffinity::None
    } else {
        WebAffinity::Hosts(hosts)
    }
}

/// The best web URL to attach to a catalog launch for an app with these
/// capabilities, or `None` to keep it a bare launch. Chooses the
/// highest-scoring pool URL that (1) clears `DEEPLINK_MIN_SCORE`, (2) matches
/// the app's web affinity, and (3) is not already excluded (already a node, or
/// consumed by an earlier pick). Deterministic: ties break on the URL string.
pub fn enrich_launch(
    capabilities: &[String],
    pool: &[PoolUrl],
    exclude: &HashSet<String>,
) -> Option<String> {
    let affinity = affinity_for(capabilities);
    if matches!(affinity, WebAffinity::None) {
        return None;
    }
    pool.iter()
        .filter(|p| p.score >= DEEPLINK_MIN_SCORE)
        .filter(|p| !exclude.contains(&p.url))
        .filter(|p| affinity_matches(&affinity, &p.host))
        .max_by(|a, b| {
            a.score
                .partial_cmp(&b.score)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| b.url.cmp(&a.url))
        })
        .map(|p| p.url.clone())
}

fn affinity_matches(affinity: &WebAffinity, host: &str) -> bool {
    match affinity {
        WebAffinity::Any => true,
        WebAffinity::Hosts(hosts) => hosts.iter().any(|h| host_matches(host, h)),
        WebAffinity::None => false,
    }
}

/// True if `host` is `domain` or a subdomain of it (suffix match on a dot
/// boundary), so `www.figma.com` matches `figma.com` but `notfigma.com` does
/// not.
fn host_matches(host: &str, domain: &str) -> bool {
    host == domain || host.strip_suffix(domain).is_some_and(|p| p.ends_with('.'))
}

/// Lowercased host of an `http(s)` URL with any `www.` prefix and port stripped,
/// or `None` if the URL is not http(s) or has no host. Used to precompute
/// `PoolUrl::host` at the call site.
pub fn web_host(url: &str) -> Option<String> {
    let rest = url.strip_prefix("http://").or_else(|| url.strip_prefix("https://"))?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or(rest);
    // Drop userinfo and port.
    let host = authority.rsplit('@').next().unwrap_or(authority);
    let host = host.split(':').next().unwrap_or(host);
    let host = host.strip_prefix("www.").unwrap_or(host).to_ascii_lowercase();
    if host.is_empty() {
        None
    } else {
        Some(host)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pool_url(url: &str, score: f64) -> PoolUrl {
        PoolUrl { url: url.into(), host: web_host(url).unwrap_or_default(), score }
    }

    #[test]
    fn web_host_extracts_and_normalizes() {
        assert_eq!(web_host("https://www.figma.com/file/abc?x=1"), Some("figma.com".into()));
        assert_eq!(web_host("http://localhost:3000/app"), Some("localhost".into()));
        assert_eq!(web_host("https://api.github.com/repos"), Some("api.github.com".into()));
        assert_eq!(web_host("ftp://x.com"), None);
        assert_eq!(web_host("chrome://settings"), None);
    }

    #[test]
    fn host_suffix_matching_respects_dot_boundary() {
        assert!(host_matches("figma.com", "figma.com"));
        assert!(host_matches("www.figma.com", "figma.com"));
        assert!(!host_matches("notfigma.com", "figma.com"));
        assert!(!host_matches("figma.com.evil.com", "figma.com"));
    }

    #[test]
    fn browser_takes_the_top_scoring_url_regardless_of_host() {
        let pool = vec![
            pool_url("http://localhost:3000/", 0.71),
            pool_url("https://example.com/docs", 0.55),
        ];
        let got = enrich_launch(&["browser".into()], &pool, &HashSet::new());
        assert_eq!(got, Some("http://localhost:3000/".into()));
    }

    #[test]
    fn design_only_matches_its_hosts() {
        let pool = vec![
            pool_url("https://news.ycombinator.com/", 0.9), // high but wrong host
            pool_url("https://www.figma.com/file/abc", 0.5),
        ];
        let got = enrich_launch(&["design".into()], &pool, &HashSet::new());
        assert_eq!(got, Some("https://www.figma.com/file/abc".into()));
    }

    #[test]
    fn vcs_opens_the_pull_request() {
        let pool = vec![pool_url("https://github.com/o/r/pull/2", 0.68)];
        let got = enrich_launch(&["vcs".into()], &pool, &HashSet::new());
        assert_eq!(got, Some("https://github.com/o/r/pull/2".into()));
    }

    #[test]
    fn native_only_app_is_never_enriched() {
        let pool = vec![pool_url("https://figma.com/file/abc", 0.9)];
        // A terminal/database app has no web affinity.
        assert_eq!(enrich_launch(&["terminal".into()], &pool, &HashSet::new()), None);
    }

    #[test]
    fn below_floor_is_not_attached() {
        let pool = vec![pool_url("https://github.com/o/r/pull/2", 0.30)];
        assert_eq!(enrich_launch(&["vcs".into()], &pool, &HashSet::new()), None);
    }

    #[test]
    fn excluded_urls_are_skipped() {
        let pool = vec![
            pool_url("https://github.com/o/r/pull/2", 0.7),
            pool_url("https://github.com/o/r/issues/9", 0.6),
        ];
        let exclude: HashSet<String> = ["https://github.com/o/r/pull/2".into()].into_iter().collect();
        let got = enrich_launch(&["vcs".into()], &pool, &exclude);
        assert_eq!(got, Some("https://github.com/o/r/issues/9".into()));
    }

    #[test]
    fn multi_capability_unions_hosts() {
        let pool = vec![pool_url("https://linear.app/team/issue/1", 0.5)];
        // design + planning: planning contributes linear.app.
        let got = enrich_launch(&["design".into(), "planning".into()], &pool, &HashSet::new());
        assert_eq!(got, Some("https://linear.app/team/issue/1".into()));
    }

    #[test]
    fn no_match_leaves_bare_launch() {
        let pool = vec![pool_url("https://example.com/", 0.9)];
        assert_eq!(enrich_launch(&["vcs".into()], &pool, &HashSet::new()), None);
    }
}

//! Desktop model visibility (docs/host.md#model-visibility): the app-wide `modelVisibility` policy
//! stored in settings.json, the GPT/Claude generation classifier, catalog evaluation and the
//! in-memory pending proposals that only a GUI approval turns into the stored policy.
//!
//! Identities are exact `provider` + `id` pairs (ids may contain `/`); nothing here joins or
//! splits them. A model whose generation cannot be read with certainty stays visible: only an
//! explicit `hide` override hides it.

use std::collections::HashSet;
use std::sync::Mutex;

use serde_json::{Map, Value, json};

/// settings.json key of the approved policy. Host-owned: `settings.set` keeps the stored value.
pub const SETTINGS_KEY: &str = "modelVisibility";
/// Largest accepted `minimumGeneration`.
pub const MAX_GENERATION: u32 = 99;
/// Pending proposals kept at once; further `propose` calls fail until some are resolved.
pub const MAX_PROPOSALS: usize = 16;
/// Longest kept proposal summary (characters).
pub const MAX_SUMMARY_CHARS: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Family {
    Gpt,
    Claude,
}

impl Family {
    pub fn as_str(self) -> &'static str {
        match self {
            Family::Gpt => "gpt",
            Family::Claude => "claude",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Family::Gpt => "GPT",
            Family::Claude => "Claude",
        }
    }

    /// Model-level vendor classes (`model.list` `vendor`) of this family's maker.
    fn vendor_member(self, vendor: &str) -> bool {
        let vendor = vendor.to_ascii_lowercase();
        match self {
            Family::Gpt => vendor == "openai" || vendor == "gpt-oss",
            Family::Claude => vendor == "anthropic",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rule {
    pub family: Family,
    pub minimum_generation: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Visibility {
    Hide,
    Keep,
}

impl Visibility {
    fn as_str(self) -> &'static str {
        match self {
            Visibility::Hide => "hide",
            Visibility::Keep => "keep",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Override {
    pub provider: String,
    pub id: String,
    pub visibility: Visibility,
}

/// A validated policy in canonical order (rules by family, overrides by provider then id), so two
/// policies with the same meaning compare and serialize equal.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Policy {
    pub rules: Vec<Rule>,
    pub overrides: Vec<Override>,
}

fn only_keys(obj: &Map<String, Value>, what: &str, allowed: &[&str]) -> Result<(), String> {
    match obj.keys().find(|k| !allowed.contains(&k.as_str())) {
        Some(key) => Err(format!("{what} has unknown field \"{key}\"")),
        None => Ok(()),
    }
}

fn identity_part<'a>(
    obj: &'a Map<String, Value>,
    what: &str,
    key: &str,
) -> Result<&'a str, String> {
    obj.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("{what}.{key} must be a non-empty string"))
}

impl Policy {
    /// Strict parse: unknown fields, duplicate rules or identities and out-of-range generations
    /// are errors rather than guesses about which entry wins.
    pub fn parse(v: &Value) -> Result<Policy, String> {
        let obj = v.as_object().ok_or("policy must be an object")?;
        only_keys(obj, "policy", &["v", "rules", "overrides"])?;
        if obj.get("v").and_then(Value::as_u64) != Some(1) {
            return Err("policy.v must be 1".into());
        }
        let rules = obj
            .get("rules")
            .and_then(Value::as_array)
            .ok_or("policy.rules must be an array")?;
        let overrides = obj
            .get("overrides")
            .and_then(Value::as_array)
            .ok_or("policy.overrides must be an array")?;

        let mut policy = Policy::default();
        let mut families = HashSet::new();
        for (i, rule) in rules.iter().enumerate() {
            let what = format!("rules[{i}]");
            let rule = rule
                .as_object()
                .ok_or_else(|| format!("{what} must be an object"))?;
            only_keys(rule, &what, &["family", "minimumGeneration"])?;
            let family = match rule.get("family").and_then(Value::as_str) {
                Some("gpt") => Family::Gpt,
                Some("claude") => Family::Claude,
                _ => return Err(format!("{what}.family must be \"gpt\" or \"claude\"")),
            };
            let minimum_generation = rule
                .get("minimumGeneration")
                .and_then(Value::as_u64)
                .filter(|n| (1..=u64::from(MAX_GENERATION)).contains(n))
                .ok_or_else(|| {
                    format!(
                        "{what}.minimumGeneration must be an integer from 1 to {MAX_GENERATION}"
                    )
                })? as u32;
            if !families.insert(family) {
                return Err(format!(
                    "more than one rule for family \"{}\"",
                    family.as_str()
                ));
            }
            policy.rules.push(Rule {
                family,
                minimum_generation,
            });
        }
        let mut identities = HashSet::new();
        for (i, entry) in overrides.iter().enumerate() {
            let what = format!("overrides[{i}]");
            let entry = entry
                .as_object()
                .ok_or_else(|| format!("{what} must be an object"))?;
            only_keys(entry, &what, &["provider", "id", "visibility"])?;
            let provider = identity_part(entry, &what, "provider")?;
            let id = identity_part(entry, &what, "id")?;
            let visibility = match entry.get("visibility").and_then(Value::as_str) {
                Some("hide") => Visibility::Hide,
                Some("keep") => Visibility::Keep,
                _ => return Err(format!("{what}.visibility must be \"hide\" or \"keep\"")),
            };
            if !identities.insert((provider, id)) {
                return Err(format!(
                    "more than one override for provider \"{provider}\" id \"{id}\""
                ));
            }
            policy.overrides.push(Override {
                provider: provider.to_owned(),
                id: id.to_owned(),
                visibility,
            });
        }
        policy.rules.sort_by_key(|r| r.family);
        policy
            .overrides
            .sort_by(|a, b| (&a.provider, &a.id).cmp(&(&b.provider, &b.id)));
        Ok(policy)
    }

    pub fn to_value(&self) -> Value {
        json!({
            "v": 1,
            "rules": self.rules.iter().map(|r| json!({
                "family": r.family.as_str(),
                "minimumGeneration": r.minimum_generation,
            })).collect::<Vec<_>>(),
            "overrides": self.overrides.iter().map(|o| json!({
                "provider": o.provider,
                "id": o.id,
                "visibility": o.visibility.as_str(),
            })).collect::<Vec<_>>(),
        })
    }

    fn rule(&self, family: Family) -> Option<&Rule> {
        self.rules.iter().find(|r| r.family == family)
    }

    fn override_for(&self, provider: &str, id: &str) -> Option<&Override> {
        self.overrides
            .iter()
            .find(|o| o.provider == provider && o.id == id)
    }
}

/// The approved policy in a settings object: absent or `null` is the default (no rules, no
/// overrides). An invalid stored value is ignored (default policy) and reported as the second
/// element, so the GUI can show it; the next approval replaces it.
pub fn stored(settings: &Value) -> (Policy, Option<String>) {
    match settings.get(SETTINGS_KEY) {
        None | Some(Value::Null) => (Policy::default(), None),
        Some(v) => match Policy::parse(v) {
            Ok(policy) => (policy, None),
            Err(err) => (
                Policy::default(),
                Some(format!(
                    "settings.json {SETTINGS_KEY} is invalid and ignored: {err}"
                )),
            ),
        },
    }
}

/// `settings.set`: the incoming whole-settings object with `modelVisibility` replaced by the stored
/// one (or removed when none is stored). Only an approval writes the key, so a GUI save made from a
/// stale settings copy cannot roll an approved policy back. A non-object passes through unchanged
/// (the settings write rejects it).
pub fn keep_stored(mut incoming: Value, stored: &Value) -> Value {
    if let Some(obj) = incoming.as_object_mut() {
        match stored.get(SETTINGS_KEY) {
            Some(policy) => {
                obj.insert(SETTINGS_KEY.to_owned(), policy.clone());
            }
            None => {
                obj.remove(SETTINGS_KEY);
            }
        }
    }
    incoming
}

// ── classification ──────────────────────────────────────────────────────────────────────

/// A model's relation to one family.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Class {
    /// Not a model of this family (nothing in its id, name or vendor says so).
    NotMember,
    /// Major generation read from the id (and not contradicted by the name).
    Generation(u32),
    /// Possibly of this family, but no single generation can be read: never hidden by a rule.
    Uncertain(String),
}

/// What one family-token occurrence says.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Mention {
    Generation(u32),
    Unclear(String),
}

/// Every family-token occurrence of one text (id or name): the distinct generations read, and
/// the first occurrence without a readable generation. Kept apart so a name that names two
/// generations (`GPT-4o / GPT-5`) is a conflict, while an unversioned one (`GPT Codex`) is not.
#[derive(Debug, Default)]
struct Mentions {
    generations: Vec<u32>,
    unclear: Option<String>,
}

impl Mentions {
    fn is_empty(&self) -> bool {
        self.generations.is_empty() && self.unclear.is_none()
    }

    fn add(&mut self, mention: Mention) {
        match mention {
            Mention::Generation(g) if !self.generations.contains(&g) => self.generations.push(g),
            Mention::Generation(_) => {}
            Mention::Unclear(reason) if self.unclear.is_none() => self.unclear = Some(reason),
            Mention::Unclear(_) => {}
        }
    }
}

/// Claude tier words that may stand between `claude` and the version (`claude-sonnet-4-5`).
const CLAUDE_TIERS: &[&str] = &["opus", "sonnet", "haiku", "instant"];

/// The generation token right after a family token. Generations are single digits 1–9: longer
/// numbers are dates, Azure-style `35` (3.5) names or future versions, and stay uncertain.
fn mention_after(family: Family, rest: &str) -> Mention {
    let label = family.label();
    let mut tokens = rest
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty());
    let generation = |token: &str| -> Option<Mention> {
        let digits = token.trim_end_matches(|c: char| !c.is_ascii_digit());
        let suffix = &token[digits.len()..];
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        // `gpt-4o`: the omni suffix belongs to the generation token.
        if !(suffix.is_empty() || (family == Family::Gpt && suffix == "o")) {
            return Some(Mention::Unclear(format!(
                "{label} version \"{token}\" is not a plain generation number"
            )));
        }
        Some(match digits.parse::<u32>() {
            Ok(n @ 1..=9) if digits.len() == 1 => Mention::Generation(n),
            _ => Mention::Unclear(format!(
                "{label} version \"{digits}\" is not a single-digit generation"
            )),
        })
    };
    match family {
        Family::Gpt => match tokens.next() {
            None => Mention::Unclear("GPT without a version".into()),
            Some("oss") => {
                Mention::Unclear("GPT-OSS open-weight models have no GPT generation".into())
            }
            Some(token) => generation(token).unwrap_or_else(|| {
                Mention::Unclear(format!(
                    "no GPT generation after \"gpt\" (found \"{token}\")"
                ))
            }),
        },
        Family::Claude => {
            for token in tokens {
                if CLAUDE_TIERS.contains(&token) {
                    continue;
                }
                return generation(token).unwrap_or_else(|| {
                    Mention::Unclear(format!(
                        "no Claude generation after \"claude\" (found \"{token}\")"
                    ))
                });
            }
            Mention::Unclear("Claude without a version".into())
        }
    }
}

/// Every occurrence of the family token in `text` (lowercase): `gpt` / `claude` starting a word
/// (`chatgpt` counts as `gpt`) and followed by a separator, a digit or the end.
fn mentions(family: Family, text: &str) -> Mentions {
    let token = family.as_str();
    let mut result = Mentions::default();
    let mut from = 0;
    while let Some(offset) = text[from..].find(token) {
        let at = from + offset;
        let end = at + token.len();
        from = end;
        let before = &text[..at];
        let before = match family {
            Family::Gpt => before.strip_suffix("chat").unwrap_or(before),
            Family::Claude => before,
        };
        let starts_word = before
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_alphanumeric());
        let ends_word = text[end..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_alphabetic());
        if starts_word && ends_word {
            result.add(mention_after(family, &text[end..]));
        }
    }
    result
}

/// Classify one catalog model for `family`. The id is authoritative: a generation only in the
/// display name, an id naming several generations, or a name naming any generation other than
/// the id's, is uncertain; an unversioned family word in the name (`GPT Codex`) is not a
/// conflict. A model of the family's vendor whose id and name carry no family mention
/// (o-series, Codex, image models) is uncertain too.
pub fn classify(family: Family, id: &str, name: &str, vendor: &str) -> Class {
    let label = family.label();
    let by_id = mentions(family, &id.to_ascii_lowercase());
    let by_name = mentions(family, &name.to_ascii_lowercase());
    if by_id.is_empty() {
        return if !by_name.is_empty() {
            Class::Uncertain(format!(
                "only the display name mentions {label}, the id does not"
            ))
        } else if family.vendor_member(vendor) {
            Class::Uncertain(format!(
                "{vendor} model without a {label} generation in its id or name"
            ))
        } else {
            Class::NotMember
        };
    }
    if let Some(reason) = by_id.unclear {
        return Class::Uncertain(reason);
    }
    let g = match by_id.generations[..] {
        [g] => g,
        _ => {
            return Class::Uncertain(format!("the id mentions several {label} generations"));
        }
    };
    match by_name.generations.iter().find(|n| **n != g) {
        Some(n) => Class::Uncertain(format!(
            "the id says {label} {g} but the name also says {label} {n}"
        )),
        None => Class::Generation(g),
    }
}

// ── evaluation ──────────────────────────────────────────────────────────────────────────

/// The fields of a `model.list` row the policy reads.
#[derive(Debug, Clone, Copy)]
pub struct CatalogModel<'a> {
    pub provider: &'a str,
    pub id: &'a str,
    pub name: &'a str,
    pub vendor: &'a str,
}

/// The rows of a bridge `model.list` result. A result without a `models` array, or a row without
/// a provider or id, is an error: never an empty (everything-visible) catalog.
pub fn catalog_models(catalog: &Value) -> Result<Vec<CatalogModel<'_>>, String> {
    let models = catalog
        .get("models")
        .and_then(Value::as_array)
        .ok_or("the session's model.list result has no models array")?;
    models
        .iter()
        .enumerate()
        .map(|(i, m)| {
            let text = |key: &str| m.get(key).and_then(Value::as_str).filter(|s| !s.is_empty());
            let provider = text("provider")
                .ok_or_else(|| format!("model.list models[{i}] has no provider"))?;
            let id = text("id").ok_or_else(|| format!("model.list models[{i}] has no id"))?;
            Ok(CatalogModel {
                provider,
                id,
                name: text("name").unwrap_or(id),
                vendor: text("vendor").unwrap_or("unknown"),
            })
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Uncertain {
    pub provider: String,
    pub id: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Evaluation {
    /// Exact identities hidden by a `hide` override or a rule, in catalog order.
    pub hidden: Vec<(String, String)>,
    /// Models a rule's family may cover but whose generation is unknown (they stay visible).
    /// Only families with a rule are considered; overridden models are never uncertain.
    pub uncertain: Vec<Uncertain>,
}

pub fn evaluate(policy: &Policy, models: &[CatalogModel<'_>]) -> Evaluation {
    let mut out = Evaluation::default();
    for m in models {
        if let Some(entry) = policy.override_for(m.provider, m.id) {
            if entry.visibility == Visibility::Hide {
                out.hidden.push((m.provider.to_owned(), m.id.to_owned()));
            }
            continue;
        }
        let mut hide = false;
        let mut reasons = Vec::new();
        for rule in &policy.rules {
            match classify(rule.family, m.id, m.name, m.vendor) {
                Class::Generation(g) if g < rule.minimum_generation => hide = true,
                Class::Generation(_) | Class::NotMember => {}
                Class::Uncertain(reason) => reasons.push(reason),
            }
        }
        if hide {
            out.hidden.push((m.provider.to_owned(), m.id.to_owned()));
        } else if !reasons.is_empty() {
            out.uncertain.push(Uncertain {
                provider: m.provider.to_owned(),
                id: m.id.to_owned(),
                reason: reasons.join("; "),
            });
        }
    }
    out
}

/// A proposal may keep, change or drop the approved overrides (other profiles' models), but a new
/// override must name a model of the catalog it was made from: no invented identities.
pub fn check_new_overrides(
    base: &Policy,
    proposed: &Policy,
    models: &[CatalogModel<'_>],
) -> Result<(), String> {
    for entry in &proposed.overrides {
        let approved = base.override_for(&entry.provider, &entry.id).is_some();
        let listed = models
            .iter()
            .any(|m| m.provider == entry.provider && m.id == entry.id);
        if !approved && !listed {
            return Err(format!(
                "override for provider \"{}\" id \"{}\" names a model that is not in this session's catalog",
                entry.provider, entry.id
            ));
        }
    }
    Ok(())
}

/// `CatalogResult` (protocol.md#models-catalog): the unchanged `model.list` result plus the
/// decisions of `policy` over it.
pub fn catalog_result(catalog: Value, policy: &Policy, source: Value) -> Result<Value, String> {
    let evaluation = evaluate(policy, &catalog_models(&catalog)?);
    let mut result = json!({
        "policy": policy.to_value(),
        "hidden": evaluation.hidden.iter().map(|(provider, id)| json!({
            "provider": provider,
            "id": id,
        })).collect::<Vec<_>>(),
        "uncertain": evaluation.uncertain.iter().map(|u| json!({
            "provider": u.provider,
            "id": u.id,
            "reason": u.reason,
        })).collect::<Vec<_>>(),
    });
    // Moved in, not serialized again: the catalog can hold hundreds of models.
    result["catalog"] = catalog;
    result["source"] = source;
    Ok(result)
}

/// Default proposal summary: the rule and override changes from `base` to `proposed`.
pub fn describe_change(base: &Policy, proposed: &Policy) -> String {
    let mut parts = Vec::new();
    for family in [Family::Gpt, Family::Claude] {
        let label = family.label();
        match (base.rule(family), proposed.rule(family)) {
            (None, Some(new)) => parts.push(format!(
                "hide {label} below generation {}",
                new.minimum_generation
            )),
            (Some(old), Some(new)) if old != new => parts.push(format!(
                "{label} minimum generation {} → {}",
                old.minimum_generation, new.minimum_generation
            )),
            (Some(_), None) => parts.push(format!("remove the {label} rule")),
            _ => {}
        }
    }
    for entry in &proposed.overrides {
        let old = base.override_for(&entry.provider, &entry.id);
        if old.map(|o| o.visibility) != Some(entry.visibility) {
            let verb = match entry.visibility {
                Visibility::Hide => "always hide",
                Visibility::Keep => "always keep",
            };
            parts.push(format!("{verb} {} {}", entry.provider, entry.id));
        }
    }
    for entry in &base.overrides {
        if proposed.override_for(&entry.provider, &entry.id).is_none() {
            parts.push(format!(
                "reset {} {} to automatic",
                entry.provider, entry.id
            ));
        }
    }
    if parts.is_empty() {
        return "No change".into();
    }
    let mut summary = parts.join("; ");
    if let Some(first) = summary.get(..1) {
        summary = first.to_ascii_uppercase() + &summary[1..];
    }
    summary
}

/// A caller's summary: trimmed and capped; blank means none.
pub fn clean_summary(summary: &str) -> Option<String> {
    let summary = summary.trim();
    (!summary.is_empty()).then(|| summary.chars().take(MAX_SUMMARY_CHARS).collect())
}

// ── pending proposals ───────────────────────────────────────────────────────────────────

/// A frozen proposal: approving it writes exactly `policy`, and only while the approved policy is
/// still `base`.
#[derive(Debug, Clone)]
pub struct Proposal {
    pub id: String,
    pub base: Policy,
    pub policy: Policy,
    /// Wire `VisibilityProposal`.
    pub wire: Value,
}

/// In-memory pending proposals (lost on host restart), oldest first.
#[derive(Default)]
pub struct Proposals {
    pending: Mutex<Vec<Proposal>>,
}

impl Proposals {
    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Proposal>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn wire(&self) -> Vec<Value> {
        self.lock().iter().map(|p| p.wire.clone()).collect()
    }

    /// `false` (nothing stored) when [`MAX_PROPOSALS`] are already pending.
    pub fn insert(&self, proposal: Proposal) -> bool {
        let mut pending = self.lock();
        if pending.len() >= MAX_PROPOSALS {
            return false;
        }
        pending.push(proposal);
        true
    }

    pub fn get(&self, id: &str) -> Option<Proposal> {
        self.lock().iter().find(|p| p.id == id).cloned()
    }

    pub fn remove(&self, id: &str) -> bool {
        let mut pending = self.lock();
        let before = pending.len();
        pending.retain(|p| p.id != id);
        pending.len() != before
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gpt(id: &str) -> Class {
        classify(Family::Gpt, id, id, "unknown")
    }

    fn claude(id: &str) -> Class {
        classify(Family::Claude, id, id, "unknown")
    }

    fn uncertain(c: &Class) -> bool {
        matches!(c, Class::Uncertain(_))
    }

    #[test]
    fn gpt_generations_from_observed_ids() {
        for (id, g) in [
            ("gpt-4o", 4),
            ("gpt-4o-mini", 4),
            ("gpt-4o-2024-08-06", 4),
            ("gpt-4.1", 4),
            ("gpt-4.1-nano", 4),
            ("gpt-4-turbo", 4),
            ("gpt-4-0613", 4),
            ("gpt-3.5-turbo", 3),
            ("gpt-5", 5),
            ("gpt-5-mini", 5),
            ("gpt-5-codex", 5),
            ("gpt-5.1-codex-max", 5),
            ("gpt-5.2", 5),
            ("openai/gpt-5", 5),
            ("openai/gpt-4o-mini", 4),
            ("chatgpt-4o-latest", 4),
            ("GPT-4o", 4),
            ("gpt4o", 4),
        ] {
            assert_eq!(gpt(id), Class::Generation(g), "{id}");
        }
    }

    #[test]
    fn gpt_lookalikes_are_uncertain_or_not_gpt() {
        // Open-weight, Azure `35`, non-numbered and dated names: no guessed generation.
        for id in [
            "gpt-oss-120b",
            "openai/gpt-oss-20b",
            "openai.gpt-oss-120b-1:0",
            "gpt-35-turbo",
            "gpt-image-1",
            "gpt-realtime",
            "gpt-audio",
            "gpt-4v",
            "gpt-10",
            "gpt",
        ] {
            assert!(uncertain(&gpt(id)), "{id}: {:?}", gpt(id));
        }
        for id in [
            "o3-mini",
            "o1",
            "codex-mini-latest",
            "mygpt-4",
            "gptq-llama",
            "llama-3",
        ] {
            assert_eq!(gpt(id), Class::NotMember, "{id}");
        }
        // The same o-series ids from OpenAI are possibly in scope, so they are surfaced.
        assert!(uncertain(&classify(
            Family::Gpt,
            "o3-mini",
            "o3-mini",
            "openai"
        )));
        assert!(uncertain(&classify(
            Family::Gpt,
            "o4-mini",
            "o4-mini",
            "OpenAI"
        )));
    }

    #[test]
    fn display_names_never_decide_alone() {
        // Custom deployment: only the name says GPT.
        assert!(uncertain(&classify(
            Family::Gpt,
            "corp-deploy",
            "GPT-4o",
            "unknown"
        )));
        // Conflicting id and name.
        assert!(uncertain(&classify(
            Family::Gpt,
            "gpt-5",
            "GPT-4o",
            "openai"
        )));
        // A name that adds nothing does not override the id.
        assert_eq!(
            classify(Family::Gpt, "gpt-5-codex", "GPT Codex", "openai"),
            Class::Generation(5)
        );
        assert_eq!(
            classify(
                Family::Claude,
                "claude-sonnet-4-5",
                "Claude Sonnet 4.5",
                "anthropic"
            ),
            Class::Generation(4)
        );
        // An unversioned family word next to the matching generation is still no conflict.
        assert_eq!(
            classify(
                Family::Gpt,
                "gpt-4o",
                "GPT-4o (GPT Image capable)",
                "openai"
            ),
            Class::Generation(4)
        );
    }

    #[test]
    fn names_naming_another_generation_stay_visible() {
        // The id agrees with one of the name's generations, but the name also names another.
        for name in ["GPT-4o / GPT-5", "GPT-5 / GPT Image / GPT-4o"] {
            assert!(
                uncertain(&classify(Family::Gpt, "openai/gpt-4o", name, "openai")),
                "{name}"
            );
        }
        let policy = Policy::parse(&json!({"v": 1,
            "rules": [{"family": "gpt", "minimumGeneration": 5}], "overrides": []}))
        .unwrap();
        let models = [CatalogModel {
            provider: "openrouter",
            id: "openai/gpt-4o",
            name: "GPT-4o / GPT-5",
            vendor: "openai",
        }];
        let e = evaluate(&policy, &models);
        assert!(e.hidden.is_empty(), "{:?}", e.hidden);
        assert_eq!(e.uncertain.len(), 1);
        // An id naming two generations is uncertain as well.
        assert!(uncertain(&gpt("gpt-4o-vs-gpt-5")));
    }

    #[test]
    fn claude_generations_from_dotted_and_dashed_ids() {
        for (id, g) in [
            ("claude-3-5-sonnet-20241022", 3),
            ("claude-3-5-haiku-latest", 3),
            ("claude-3-opus-20240229", 3),
            ("claude-3.7-sonnet", 3),
            ("claude-3.7-sonnet-thought", 3),
            ("claude-sonnet-4-20250514", 4),
            ("claude-sonnet-4.5", 4),
            ("claude-opus-4-1@20250805", 4),
            ("claude-3-5-sonnet-v2@20241022", 3),
            ("us.anthropic.claude-3-7-sonnet-20250219-v1:0", 3),
            ("global.anthropic.claude-opus-4-5-20251101-v1:0", 4),
            ("anthropic/claude-sonnet-4.5", 4),
            ("anthropic/claude-3.5-sonnet:beta", 3),
            ("claude-instant-1.2", 1),
            ("claude-2.1", 2),
            ("Claude Haiku 4.5", 4),
        ] {
            assert_eq!(claude(id), Class::Generation(g), "{id}");
        }
        for id in ["claude-sonnet-latest", "claude-code", "claude-v1", "claude"] {
            assert!(uncertain(&claude(id)), "{id}: {:?}", claude(id));
        }
        assert_eq!(claude("claudette-3"), Class::NotMember);
        assert!(uncertain(&classify(
            Family::Claude,
            "team-alias",
            "team-alias",
            "anthropic"
        )));
    }

    fn parse(v: Value) -> Result<Policy, String> {
        Policy::parse(&v)
    }

    #[test]
    fn policy_rejects_ambiguous_or_invalid_input() {
        let bad = [
            json!(null),
            json!({"v": 2, "rules": [], "overrides": []}),
            json!({"v": 1, "rules": []}),
            json!({"v": 1, "rules": [], "overrides": [], "extra": 1}),
            json!({"v": 1, "rules": [{"family": "gemini", "minimumGeneration": 2}], "overrides": []}),
            json!({"v": 1, "rules": [{"family": "gpt", "minimumGeneration": 0}], "overrides": []}),
            json!({"v": 1, "rules": [{"family": "gpt", "minimumGeneration": 4.5}], "overrides": []}),
            json!({"v": 1, "rules": [{"family": "gpt", "minimumGeneration": "5"}], "overrides": []}),
            json!({"v": 1, "rules": [{"family": "gpt", "minimumGeneration": 100}], "overrides": []}),
            json!({"v": 1, "rules": [
                {"family": "gpt", "minimumGeneration": 4},
                {"family": "gpt", "minimumGeneration": 5}], "overrides": []}),
            json!({"v": 1, "rules": [], "overrides": [{"provider": "p", "id": "", "visibility": "hide"}]}),
            json!({"v": 1, "rules": [], "overrides": [{"provider": "p", "id": "m", "visibility": "show"}]}),
            json!({"v": 1, "rules": [], "overrides": [
                {"provider": "p", "id": "m", "visibility": "hide"},
                {"provider": "p", "id": "m", "visibility": "keep"}]}),
        ];
        for v in bad {
            assert!(parse(v.clone()).is_err(), "{v}");
        }
    }

    #[test]
    fn policy_is_canonical_and_keeps_slashed_ids_whole() {
        let a = parse(json!({"v": 1,
            "rules": [{"family": "claude", "minimumGeneration": 4}, {"family": "gpt", "minimumGeneration": 5}],
            "overrides": [
                {"provider": "openrouter", "id": "openai/gpt-4o", "visibility": "keep"},
                {"provider": "openai", "id": "gpt-4o", "visibility": "hide"}]}))
        .unwrap();
        let b = parse(a.to_value()).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.rules[0].family, Family::Gpt);
        assert_eq!(
            (a.overrides[1].provider.as_str(), a.overrides[1].id.as_str()),
            ("openrouter", "openai/gpt-4o")
        );
    }

    fn model<'a>(provider: &'a str, id: &'a str) -> CatalogModel<'a> {
        CatalogModel {
            provider,
            id,
            name: id,
            vendor: "unknown",
        }
    }

    #[test]
    fn overrides_win_and_unknowns_stay_visible() {
        let policy = parse(json!({"v": 1,
            "rules": [{"family": "gpt", "minimumGeneration": 5}],
            "overrides": [
                {"provider": "openai", "id": "gpt-4.1", "visibility": "keep"},
                {"provider": "local", "id": "my-finetune", "visibility": "hide"},
                {"provider": "openrouter", "id": "openai/gpt-5", "visibility": "hide"}]}))
        .unwrap();
        let models = [
            model("openai", "gpt-4o"),
            model("openai", "gpt-4.1"),
            model("openai", "gpt-5"),
            model("openrouter", "openai/gpt-4o"),
            model("openrouter", "openai/gpt-5"),
            model("openai", "gpt-oss-120b"),
            model("anthropic", "claude-3-5-sonnet-20241022"),
            model("local", "my-finetune"),
        ];
        let e = evaluate(&policy, &models);
        let hidden: Vec<_> = e.hidden.iter().map(|(p, i)| format!("{p}|{i}")).collect();
        assert_eq!(
            hidden,
            [
                "openai|gpt-4o",
                "openrouter|openai/gpt-4o",
                "openrouter|openai/gpt-5",
                "local|my-finetune"
            ]
        );
        // GPT-OSS is reported, not hidden; Claude has no rule, so it is neither.
        assert_eq!(e.uncertain.len(), 1);
        assert_eq!(e.uncertain[0].id, "gpt-oss-120b");

        // Default policy: nothing hidden, nothing flagged.
        assert_eq!(evaluate(&Policy::default(), &models), Evaluation::default());
    }

    #[test]
    fn proposals_cannot_invent_identities() {
        let base = parse(json!({"v": 1, "rules": [], "overrides": [
            {"provider": "other-profile", "id": "x", "visibility": "hide"}]}))
        .unwrap();
        let models = [model("openai", "gpt-4o")];
        // Keeping or flipping an approved override of a model this catalog lacks is fine.
        let flipped = parse(json!({"v": 1, "rules": [], "overrides": [
            {"provider": "other-profile", "id": "x", "visibility": "keep"},
            {"provider": "openai", "id": "gpt-4o", "visibility": "hide"}]}))
        .unwrap();
        assert!(check_new_overrides(&base, &flipped, &models).is_ok());
        let invented = parse(json!({"v": 1, "rules": [], "overrides": [
            {"provider": "openai", "id": "gpt-4", "visibility": "hide"}]}))
        .unwrap();
        assert!(check_new_overrides(&base, &invented, &models).is_err());
    }

    #[test]
    fn catalog_without_models_is_an_error() {
        assert!(catalog_models(&json!({})).is_err());
        assert!(catalog_models(&json!({"models": [{"id": "x"}]})).is_err());
        let ok = json!({"models": [{"provider": "p", "id": "a/b"}]});
        let rows = catalog_models(&ok).unwrap();
        assert_eq!((rows[0].name, rows[0].vendor), ("a/b", "unknown"));
    }

    #[test]
    fn whole_settings_saves_keep_the_stored_policy() {
        let approved =
            json!({"v": 1, "rules": [{"family": "gpt", "minimumGeneration": 5}], "overrides": []});
        let stored_settings = json!({"theme": "dark", "modelVisibility": approved});
        let stale =
            json!({"theme": "light", "modelVisibility": {"v": 1, "rules": [], "overrides": []}});
        assert_eq!(
            keep_stored(stale, &stored_settings),
            json!({"theme": "light", "modelVisibility": approved})
        );
        let injected = json!({"modelVisibility": approved});
        assert_eq!(keep_stored(injected, &json!({})), json!({}));
        let (policy, err) = stored(&json!({"modelVisibility": {"v": 9}}));
        assert_eq!(policy, Policy::default());
        assert!(err.is_some());
    }
}

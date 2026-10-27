//! Unread indicator (`LiveSession.unread`): the agent finished a turn while no GUI was showing the
//! session; cleared once a GUI shows it.
//!
//! - Turn end: bridge `agent_end` that will not continue (bridged sessions), else the registry
//!   `busy` true→false edge of an unbridged row. Signals for one session within
//!   [`TURN_DEBOUNCE`] are one turn. Only edges count: nothing is marked at startup.
//! - Viewed: some GUI connection reports the row's instance selected in a focused, visible window
//!   (`ui.viewing`). A turn that ends while viewed stays read; becoming viewed clears the mark.
//! - Marks are keyed by sessionId (they survive room rotations and instance churn), persisted to
//!   `<data dir>\unread.json`, and dropped once the session has been absent from the live list for
//!   [`PRUNE_AFTER`].

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::{Value, json};

use crate::secrets::write_atomic;
use crate::sessions::LiveSession;

/// Marks of sessions absent from the live list this long are dropped.
pub const PRUNE_AFTER: Duration = Duration::from_secs(5 * 60);
/// Turn-end signals for one session closer together than this count as one turn.
pub const TURN_DEBOUNCE: Duration = Duration::from_secs(2);

/// Bridge event that ends a turn: `agent_end` unless the agent continues on its own.
pub fn is_turn_end(event: &Value) -> bool {
    event.get("name").and_then(Value::as_str) == Some("agent_end")
        && event.get("willContinue").and_then(Value::as_bool) != Some(true)
}

#[derive(Default)]
struct State {
    /// Unread sessionId → when it was last in the live list (load time for persisted marks).
    unread: HashMap<String, Instant>,
    /// GUI connection → (selected instanceId, window focused and visible).
    views: HashMap<u64, (Option<String>, bool)>,
    /// instanceId → sessionId of the last observed live list.
    rows: HashMap<String, String>,
    /// Last registry `busy` of unbridged sessions (the fallback turn-end edge).
    busy: HashMap<String, bool>,
    /// Last turn end per session (debounce).
    turn_end: HashMap<String, Instant>,
}

impl State {
    /// Sessions some GUI shows in a focused, visible window.
    fn viewed(&self) -> HashSet<String> {
        self.views
            .values()
            .filter(|(_, focused)| *focused)
            .filter_map(|(instance, _)| self.rows.get(instance.as_deref()?))
            .cloned()
            .collect()
    }

    /// Whether some GUI shows `instance_id` (or another instance of its session) in a focused,
    /// visible window.
    fn viewing(&self, instance_id: &str) -> bool {
        let session = self.rows.get(instance_id);
        self.views.values().any(|(selected, focused)| {
            *focused
                && selected.as_deref().is_some_and(|s| {
                    s == instance_id || session.is_some_and(|id| self.rows.get(s) == Some(id))
                })
        })
    }

    /// A turn-end signal: false when it belongs to the turn signalled within [`TURN_DEBOUNCE`].
    fn new_turn(&mut self, session_id: &str, now: Instant) -> bool {
        if self
            .turn_end
            .get(session_id)
            .is_some_and(|t| now.saturating_duration_since(*t) < TURN_DEBOUNCE)
        {
            return false;
        }
        self.turn_end.insert(session_id.to_owned(), now);
        true
    }

    /// A new turn ended: unread unless a GUI shows the session. True when the set changed.
    fn mark(&mut self, session_id: &str, now: Instant) -> bool {
        if self.unread.contains_key(session_id) || self.viewed().contains(session_id) {
            return false;
        }
        self.unread.insert(session_id.to_owned(), now);
        true
    }

    /// One turn ended: unread unless a GUI shows the session. True when the set changed.
    fn turn_ended(&mut self, session_id: &str, now: Instant) -> bool {
        self.new_turn(session_id, now) && self.mark(session_id, now)
    }

    /// Drops the marks of sessions a GUI shows. True when the set changed.
    fn clear_viewed(&mut self) -> bool {
        let before = self.unread.len();
        let viewed = self.viewed();
        self.unread.retain(|id, _| !viewed.contains(id));
        self.unread.len() != before
    }
}

pub struct Unread {
    file: PathBuf,
    state: Mutex<State>,
    /// Serializes saves; holds the last saved (sorted) ids so unchanged sets are not rewritten.
    saved: Mutex<Vec<String>>,
}

impl Unread {
    /// Loads persisted marks (a missing or malformed file means none).
    pub fn load(file: PathBuf) -> Unread {
        let now = Instant::now();
        let mut ids: Vec<String> = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| match v.get("unread") {
                Some(Value::Array(ids)) => Some(
                    ids.iter()
                        .filter_map(Value::as_str)
                        .filter(|id| !id.is_empty())
                        .map(str::to_owned)
                        .collect(),
                ),
                _ => None,
            })
            .unwrap_or_default();
        ids.sort();
        ids.dedup();
        let state = State {
            unread: ids.iter().map(|id| (id.clone(), now)).collect(),
            ..State::default()
        };
        Unread {
            file,
            state: Mutex::new(state),
            saved: Mutex::new(ids),
        }
    }

    /// Bridge turn end for `session_id`. True when the session became unread.
    pub fn turn_ended(&self, session_id: &str, now: Instant) -> bool {
        let changed = self.state.lock().turn_ended(session_id, now);
        if changed {
            self.save();
        }
        changed
    }

    /// `ui.viewing` from GUI connection `conn`. True when a mark was cleared.
    pub fn set_viewing(&self, conn: u64, instance_id: Option<String>, focused: bool) -> bool {
        let changed = {
            let mut st = self.state.lock();
            st.views.insert(conn, (instance_id, focused));
            st.clear_viewed()
        };
        if changed {
            self.save();
        }
        changed
    }

    /// The GUI connection closed: it no longer views anything.
    pub fn remove_viewer(&self, conn: u64) {
        self.state.lock().views.remove(&conn);
    }

    /// Whether a focused, visible GUI shows `instance_id` (or another instance of its session,
    /// as of the last observed live list).
    pub fn viewing(&self, instance_id: &str) -> bool {
        self.state.lock().viewing(instance_id)
    }

    /// The live instance a GUI shows: a focused connection's selection first, else any
    /// connection's (the newest connection wins a tie).
    pub fn selected_instance(&self) -> Option<String> {
        let st = self.state.lock();
        let newest = |focused_only: bool| {
            st.views
                .iter()
                .filter(|(_, (instance, focused))| {
                    instance.is_some() && (*focused || !focused_only)
                })
                .max_by_key(|(conn, _)| **conn)
                .and_then(|(_, (instance, _))| instance.clone())
        };
        newest(true).or_else(|| newest(false))
    }

    /// Per merged live list: registry busy edges of unbridged rows, clears viewed sessions,
    /// prunes long-absent marks, and sets every row's `unread` flag. Returns the instanceIds
    /// whose unbridged turn just ended (one per turn, viewed or not).
    pub fn observe(&self, live: &mut [LiveSession], now: Instant) -> Vec<String> {
        let mut finished = Vec::new();
        let changed = {
            let mut st = self.state.lock();
            st.rows = live
                .iter()
                .filter_map(|s| Some((s.instance_id.clone(), s.session_id.clone()?)))
                .collect();
            let mut changed = false;
            let mut busy = HashMap::new();
            // A bridged row's turns end with `agent_end`; its busy is never an edge source, and a
            // row that loses its bridge starts a fresh baseline.
            for s in live.iter().filter(|s| s.bridge_conn.is_none()) {
                let (Some(id), Some(now_busy)) = (&s.session_id, s.busy) else {
                    continue;
                };
                if !now_busy && st.busy.get(id) == Some(&true) && st.new_turn(id, now) {
                    finished.push(s.instance_id.clone());
                    changed |= st.mark(id, now);
                }
                busy.insert(id.clone(), now_busy);
            }
            st.busy = busy;
            changed |= st.clear_viewed();

            let listed: HashSet<&str> = live
                .iter()
                .filter_map(|s| s.session_id.as_deref())
                .collect();
            let before = st.unread.len();
            st.unread.retain(|id, seen| {
                if listed.contains(id.as_str()) {
                    *seen = now;
                }
                now.saturating_duration_since(*seen) <= PRUNE_AFTER
            });
            changed |= st.unread.len() != before;
            st.turn_end
                .retain(|_, t| now.saturating_duration_since(*t) < TURN_DEBOUNCE);

            for s in live.iter_mut() {
                s.unread = s
                    .session_id
                    .as_ref()
                    .is_some_and(|id| st.unread.contains_key(id));
            }
            changed
        };
        if changed {
            self.save();
        }
        finished
    }

    /// Atomically rewrites `unread.json` when the set differs from the last save.
    fn save(&self) {
        let mut saved = self.saved.lock();
        let mut ids: Vec<String> = self.state.lock().unread.keys().cloned().collect();
        ids.sort();
        if *saved == ids {
            return;
        }
        let body = json!({"v": 1, "unread": ids}).to_string();
        match write_atomic(&self.file, body.as_bytes()) {
            Ok(()) => *saved = ids,
            Err(err) => tracing::warn!("cannot save unread marks: {err:#}"),
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    struct TempFile(PathBuf);

    impl TempFile {
        fn new(name: &str) -> TempFile {
            let dir =
                std::env::temp_dir().join(format!("omp-host-unread-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            TempFile(dir.join("unread.json"))
        }
    }

    impl Drop for TempFile {
        fn drop(&mut self) {
            if let Some(dir) = self.0.parent() {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }

    pub(crate) fn row(
        instance: &str,
        session: &str,
        busy: Option<bool>,
        bridged: bool,
    ) -> LiveSession {
        LiveSession {
            instance_id: instance.into(),
            generation: 1,
            pid: 1,
            session_id: Some(session.into()),
            name: None,
            cwd: "C:\\w".into(),
            model: None,
            started_at: 0.0,
            participants: 1.0,
            relay_connected: true,
            busy,
            input_required: false,
            access: "control",
            profile: "default".into(),
            bridge: None,
            pty_id: None,
            status: "live",
            unread: false,
            handoff: None,
            bridge_conn: bridged.then_some(7),
        }
    }

    /// Observes `rows` and returns the unread instanceIds.
    fn flags(u: &Unread, rows: &mut [LiveSession], now: Instant) -> Vec<String> {
        u.observe(rows, now);
        rows.iter()
            .filter(|r| r.unread)
            .map(|r| r.instance_id.clone())
            .collect()
    }

    fn saved_ids(file: &TempFile) -> Value {
        let bytes = std::fs::read(&file.0).unwrap();
        serde_json::from_slice::<Value>(&bytes).unwrap()["unread"].clone()
    }

    #[test]
    fn turn_end_events() {
        assert!(is_turn_end(
            &json!({"name": "agent_end", "willContinue": false})
        ));
        assert!(is_turn_end(
            &json!({"name": "agent_end", "willContinue": false, "stopReason": "error", "error": "x"})
        ));
        assert!(!is_turn_end(
            &json!({"name": "agent_end", "willContinue": true})
        ));
        assert!(!is_turn_end(&json!({"name": "agent_start"})));
        assert!(!is_turn_end(
            &json!({"name": "cost", "willContinue": false})
        ));
    }

    #[test]
    fn bridge_agent_end_marks_until_viewed() {
        let f = TempFile::new("bridge");
        let u = Unread::load(f.0.clone());
        let t0 = Instant::now();
        let mut rows = vec![
            row("A", "sa", Some(false), true),
            row("B", "sb", Some(false), true),
        ];
        assert!(flags(&u, &mut rows, t0).is_empty());
        // GUI shows A; B finishes a turn.
        assert!(!u.set_viewing(1, Some("A".into()), true));
        assert!(u.turn_ended("sb", t0));
        assert_eq!(flags(&u, &mut rows, t0), ["B"]);
        // Opening B clears it.
        assert!(u.set_viewing(1, Some("B".into()), true));
        assert!(flags(&u, &mut rows, t0).is_empty());
    }

    #[test]
    fn turn_ending_while_viewed_stays_read() {
        let f = TempFile::new("viewed");
        let u = Unread::load(f.0.clone());
        let t0 = Instant::now();
        let mut rows = vec![row("A", "sa", Some(true), true)];
        u.observe(&mut rows, t0);
        u.set_viewing(1, Some("A".into()), true);
        assert!(!u.turn_ended("sa", t0));
        assert!(flags(&u, &mut rows, t0).is_empty());
    }

    #[test]
    fn selected_but_unfocused_marks_and_focus_clears() {
        let f = TempFile::new("unfocused");
        let u = Unread::load(f.0.clone());
        let t0 = Instant::now();
        let mut rows = vec![row("A", "sa", Some(true), true)];
        u.observe(&mut rows, t0);
        u.set_viewing(1, Some("A".into()), false);
        assert!(u.turn_ended("sa", t0));
        assert_eq!(flags(&u, &mut rows, t0), ["A"]);
        assert!(u.set_viewing(1, Some("A".into()), true));
        assert!(flags(&u, &mut rows, t0).is_empty());
    }

    #[test]
    fn disconnected_gui_views_nothing() {
        let f = TempFile::new("disconnect");
        let u = Unread::load(f.0.clone());
        let t0 = Instant::now();
        let mut rows = vec![row("A", "sa", None, true)];
        u.observe(&mut rows, t0);
        u.set_viewing(1, Some("A".into()), true);
        u.set_viewing(2, None, false);
        u.remove_viewer(1);
        assert!(u.turn_ended("sa", t0));
        assert_eq!(flags(&u, &mut rows, t0), ["A"]);
    }

    #[test]
    fn selected_instance_prefers_a_focused_view() {
        let f = TempFile::new("selected");
        let u = Unread::load(f.0.clone());
        assert_eq!(u.selected_instance(), None);
        u.set_viewing(1, Some("A".into()), false);
        assert_eq!(u.selected_instance().as_deref(), Some("A"));
        u.set_viewing(2, Some("B".into()), true);
        u.set_viewing(3, Some("C".into()), false);
        u.set_viewing(4, None, true);
        assert_eq!(u.selected_instance().as_deref(), Some("B"));
        u.remove_viewer(2);
        // No focused selection left: the newest connection that selects something.
        assert_eq!(u.selected_instance().as_deref(), Some("C"));
    }

    #[test]
    fn registry_busy_edge_marks_unbridged_rows() {
        let f = TempFile::new("busy");
        let u = Unread::load(f.0.clone());
        let t0 = Instant::now();
        // Startup baseline: already idle or busy, nothing marked.
        let mut rows = vec![
            row("A", "sa", Some(true), false),
            row("B", "sb", Some(false), false),
        ];
        assert!(flags(&u, &mut rows, t0).is_empty());
        // A: true → false is a turn end.
        rows[0].busy = Some(false);
        assert_eq!(flags(&u, &mut rows, t0), ["A"]);
        // B: false → unknown → false is not an edge; false → true → false is.
        rows[1].busy = None;
        assert_eq!(flags(&u, &mut rows, t0), ["A"]);
        rows[1].busy = Some(false);
        assert_eq!(flags(&u, &mut rows, t0), ["A"]);
        rows[1].busy = Some(true);
        assert_eq!(flags(&u, &mut rows, t0), ["A"]);
        rows[1].busy = Some(false);
        assert_eq!(flags(&u, &mut rows, t0), ["A", "B"]);
    }

    #[test]
    fn unbridged_busy_edges_report_finished_turns() {
        let f = TempFile::new("finished");
        let u = Unread::load(f.0.clone());
        let t0 = Instant::now();
        let mut rows = vec![
            row("A", "sa", Some(true), false),
            row("B", "sb", Some(true), true),
        ];
        assert!(u.observe(&mut rows, t0).is_empty());
        // A unbridged finishes; B's busy edge is not a source (its agent_end is).
        rows[0].busy = Some(false);
        rows[1].busy = Some(false);
        assert_eq!(u.observe(&mut rows, t0), ["A"]);
        // Reported once per edge, and once per debounced turn.
        assert!(u.observe(&mut rows, t0).is_empty());
        rows[0].busy = Some(true);
        u.observe(&mut rows, t0);
        rows[0].busy = Some(false);
        assert!(u.observe(&mut rows, t0 + Duration::from_secs(1)).is_empty());
        // The next turn reports again, even though A is still unread and even while viewed
        // (the toast decides about viewing).
        u.set_viewing(1, Some("A".into()), true);
        rows[0].busy = Some(true);
        u.observe(&mut rows, t0 + TURN_DEBOUNCE);
        rows[0].busy = Some(false);
        let later = t0 + TURN_DEBOUNCE + Duration::from_secs(1);
        assert_eq!(u.observe(&mut rows, later), ["A"]);
    }

    #[test]
    fn viewing_needs_a_focused_view_of_the_instance_or_its_session() {
        let f = TempFile::new("viewing");
        let u = Unread::load(f.0.clone());
        let mut rows = vec![
            row("A", "sa", None, true),
            row("A2", "sa", None, true),
            row("B", "sb", None, true),
        ];
        u.observe(&mut rows, Instant::now());
        assert!(!u.viewing("A"));
        // Selected but unfocused (minimized, other app in front): not viewed.
        u.set_viewing(1, Some("A".into()), false);
        assert!(!u.viewing("A"));
        u.set_viewing(1, Some("A".into()), true);
        assert!(u.viewing("A"));
        // Another instance of the same session (room rotation) counts; other sessions do not.
        assert!(u.viewing("A2"));
        assert!(!u.viewing("B"));
        // A not-yet-observed instance matches only itself.
        u.set_viewing(2, Some("pty:9".into()), true);
        assert!(u.viewing("pty:9"));
        u.remove_viewer(1);
        assert!(!u.viewing("A"));
    }

    #[test]
    fn bridged_busy_is_not_an_edge_and_one_turn_marks_once() {
        let f = TempFile::new("debounce");
        let u = Unread::load(f.0.clone());
        let t0 = Instant::now();
        // Bridged rows: busy edges are ignored (agent_end is authoritative).
        let mut rows = vec![row("A", "sa", Some(true), true)];
        u.observe(&mut rows, t0);
        rows[0].busy = Some(false);
        assert!(flags(&u, &mut rows, t0).is_empty());
        // A row that loses its bridge mid-turn starts a fresh baseline: no edge.
        rows[0].busy = Some(true);
        u.observe(&mut rows, t0);
        rows[0].bridge_conn = None;
        rows[0].busy = Some(false);
        assert!(flags(&u, &mut rows, t0).is_empty());

        // agent_end, viewed (cleared), then a late duplicate signal of the same turn: stays read.
        assert!(u.turn_ended("sa", t0));
        u.set_viewing(1, Some("A".into()), true);
        u.set_viewing(1, None, true);
        assert!(!u.turn_ended("sa", t0 + Duration::from_millis(1500)));
        assert!(flags(&u, &mut rows, t0 + Duration::from_millis(1500)).is_empty());
        // The next turn marks again.
        assert!(u.turn_ended("sa", t0 + TURN_DEBOUNCE + Duration::from_secs(1)));
    }

    #[test]
    fn persistence_round_trip() {
        let f = TempFile::new("persist");
        let t0 = Instant::now();
        {
            let u = Unread::load(f.0.clone());
            assert!(u.turn_ended("sb", t0));
            assert!(u.turn_ended("sa", t0));
        }
        assert_eq!(saved_ids(&f), json!(["sa", "sb"]));
        // Restart: marks survive and apply to the live rows; viewing one rewrites the file.
        let u = Unread::load(f.0.clone());
        let mut rows = vec![
            row("A", "sa", Some(false), true),
            row("B", "sb", Some(false), true),
        ];
        assert_eq!(flags(&u, &mut rows, Instant::now()), ["A", "B"]);
        u.set_viewing(3, Some("B".into()), true);
        assert_eq!(saved_ids(&f), json!(["sa"]));
        assert_eq!(Unread::load(f.0.clone()).saved.lock().as_slice(), ["sa"]);
        // Malformed files mean no marks.
        std::fs::write(&f.0, b"{not json").unwrap();
        let mut rows = vec![row("A", "sa", Some(false), true)];
        assert!(flags(&Unread::load(f.0.clone()), &mut rows, Instant::now()).is_empty());
    }

    #[test]
    fn marks_of_long_absent_sessions_are_pruned() {
        let f = TempFile::new("prune");
        let u = Unread::load(f.0.clone());
        let t0 = Instant::now();
        let mut rows = vec![row("A", "sa", None, true), row("B", "sb", None, true)];
        u.observe(&mut rows, t0);
        assert!(u.turn_ended("sa", t0));
        assert!(u.turn_ended("sb", t0));
        // Only A stays listed; B vanished (registry gap, ended session).
        let mut only_a = vec![row("A", "sa", None, true)];
        let t1 = t0 + PRUNE_AFTER - Duration::from_secs(1);
        assert_eq!(flags(&u, &mut only_a, t1), ["A"]);
        // B is back within the window (room rotation: new instance, same session): kept.
        let mut rotated = vec![row("A", "sa", None, true), row("B2", "sb", None, true)];
        assert_eq!(flags(&u, &mut rotated, t1), ["A", "B2"]);
        // Then absent for longer than the window: pruned and the file rewritten.
        let t2 = t1 + PRUNE_AFTER + Duration::from_secs(1);
        assert_eq!(flags(&u, &mut only_a, t2), ["A"]);
        assert_eq!(saved_ids(&f), json!(["sa"]));
        let mut back = vec![row("B2", "sb", None, true)];
        assert!(flags(&u, &mut back, t2).is_empty());
    }
}

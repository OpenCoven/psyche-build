use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate};

// sysinfo reports process start times in whole seconds, so allow a narrow
// one-second window around the spawn-time identity captured by the caller.
const PROCESS_START_IDENTITY_TOLERANCE_SECS: u64 = 1;

#[derive(Clone, Debug, PartialEq)]
struct ProcessSample {
    pid: u32,
    parent: Option<u32>,
    start_time_unix_secs: u64,
    name: String,
    cpu_percent: f32,
    memory_bytes: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TrackedPty {
    pub thread_id: String,
    pub pid: u32,
    pub spawn_time_unix_secs: u64,
}

impl TrackedPty {
    pub(crate) fn new(thread_id: impl Into<String>, pid: u32, spawn_time_unix_secs: u64) -> Self {
        Self {
            thread_id: thread_id.into(),
            pid,
            spawn_time_unix_secs,
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MetricsScope {
    pub thread_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProcessMetrics {
    pub thread_id: String,
    pub process_name: String,
    pub pid: u32,
    pub cpu_percent: f32,
    pub memory_bytes: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AggregateMetrics {
    pub cpu_percent: f32,
    pub memory_bytes: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MetricsSnapshot {
    pub sampled_at_ms: u64,
    pub total_memory_bytes: u64,
    pub used_memory_bytes: u64,
    /// Portable proxy: used/total system memory ratio, not an OS-native pressure signal.
    pub memory_pressure_percent: f32,
    pub workspace: AggregateMetrics,
    pub processes: Vec<ProcessMetrics>,
}

/// Shared, long-lived collector for repeated snapshots. `snapshot` may wait for
/// the remaining `sysinfo::MINIMUM_CPU_UPDATE_INTERVAL` before refreshing CPU data.
#[derive(Default)]
pub(crate) struct MetricsCollector {
    sampler: Option<SystemSampler>,
}

impl MetricsCollector {
    pub(crate) fn snapshot(
        &mut self,
        app_pid: u32,
        tracked: &[TrackedPty],
        scope: MetricsScope,
    ) -> Result<MetricsSnapshot, String> {
        let sampler = match self.sampler.as_mut() {
            Some(sampler) => sampler,
            None => self.sampler.insert(SystemSampler::new()?),
        };
        Ok(sampler.snapshot(app_pid, tracked, scope))
    }
}

struct SystemSampler {
    system: sysinfo::System,
    last_process_refresh_at: Option<Instant>,
}

impl SystemSampler {
    fn new() -> Result<Self, String> {
        let mut system =
            sysinfo::System::new_all().map_err(|_| "system metrics unavailable".to_owned())?;
        system.refresh_memory();
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        Ok(Self {
            system,
            last_process_refresh_at: Some(Instant::now()),
        })
    }

    fn snapshot(
        &mut self,
        app_pid: u32,
        tracked: &[TrackedPty],
        scope: MetricsScope,
    ) -> MetricsSnapshot {
        self.system.refresh_memory();
        let now = Instant::now();
        let wait_duration = remaining_cpu_refresh_wait(
            self.last_process_refresh_at,
            now,
            sysinfo::MINIMUM_CPU_UPDATE_INTERVAL,
        );
        if !wait_duration.is_zero() {
            std::thread::sleep(wait_duration);
        }
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        self.last_process_refresh_at = Some(Instant::now());

        let samples = self
            .system
            .processes()
            .iter()
            .map(|(pid, process)| ProcessSample {
                pid: pid.as_u32(),
                parent: process.parent().map(|parent| parent.as_u32()),
                start_time_unix_secs: process.start_time(),
                name: process.name().to_string_lossy().into_owned(),
                cpu_percent: process.cpu_usage(),
                memory_bytes: process.memory(),
            })
            .collect::<Vec<_>>();

        let mut snapshot = aggregate_samples(
            &samples,
            app_pid,
            tracked,
            scope.thread_id.as_deref(),
            self.system.cpus().len(),
        );
        let sampled_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        snapshot.sampled_at_ms = sampled_at_ms;
        snapshot.total_memory_bytes = self.system.total_memory();
        snapshot.used_memory_bytes = self.system.used_memory();
        snapshot.memory_pressure_percent = if snapshot.total_memory_bytes == 0 {
            0.0
        } else {
            (snapshot.used_memory_bytes as f32 / snapshot.total_memory_bytes as f32) * 100.0
        };
        snapshot
    }
}

fn remaining_cpu_refresh_wait(
    last_process_refresh_at: Option<Instant>,
    now: Instant,
    minimum_interval: Duration,
) -> Duration {
    last_process_refresh_at
        .map(|last_refresh_at| {
            minimum_interval.saturating_sub(now.saturating_duration_since(last_refresh_at))
        })
        .unwrap_or_default()
}

fn descendants(samples: &[ProcessSample], root: u32) -> HashSet<u32> {
    let present = samples.iter().any(|sample| sample.pid == root);
    if !present {
        return HashSet::new();
    }

    let mut children_by_parent = HashMap::<u32, Vec<u32>>::new();
    for sample in samples {
        if let Some(parent) = sample.parent {
            children_by_parent
                .entry(parent)
                .or_default()
                .push(sample.pid);
        }
    }

    let mut seen = HashSet::new();
    let mut stack = vec![root];
    while let Some(pid) = stack.pop() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(children) = children_by_parent.get(&pid) {
            stack.extend(children.iter().copied());
        }
    }

    seen
}

fn aggregate_set(
    samples: &[ProcessSample],
    pids: &HashSet<u32>,
    cpu_count: usize,
) -> AggregateMetrics {
    let divisor = cpu_count.max(1) as f32;
    let (cpu_percent, memory_bytes) = samples
        .iter()
        .filter(|sample| pids.contains(&sample.pid))
        .fold((0.0, 0_u64), |(cpu_total, memory_total), sample| {
            (
                cpu_total + sample.cpu_percent,
                memory_total + sample.memory_bytes,
            )
        });

    AggregateMetrics {
        cpu_percent: cpu_percent / divisor,
        memory_bytes,
    }
}

struct ValidTrackedRoot<'a> {
    pty: &'a TrackedPty,
    root: &'a ProcessSample,
    pids: HashSet<u32>,
}

fn tracked_root_matches_identity(root: &ProcessSample, pty: &TrackedPty) -> bool {
    root.start_time_unix_secs.abs_diff(pty.spawn_time_unix_secs)
        <= PROCESS_START_IDENTITY_TOLERANCE_SECS
}

fn aggregate_samples(
    samples: &[ProcessSample],
    app_pid: u32,
    tracked: &[TrackedPty],
    focused_thread_id: Option<&str>,
    cpu_count: usize,
) -> MetricsSnapshot {
    let sample_by_pid = samples
        .iter()
        .map(|sample| (sample.pid, sample))
        .collect::<HashMap<_, _>>();

    let valid_tracked_roots = tracked
        .iter()
        .filter_map(|pty| {
            let root = *sample_by_pid.get(&pty.pid)?;
            if !tracked_root_matches_identity(root, pty) {
                return None;
            }
            let pids = descendants(samples, pty.pid);
            if pids.is_empty() {
                return None;
            }
            Some(ValidTrackedRoot { pty, root, pids })
        })
        .collect::<Vec<_>>();

    let process_rows = valid_tracked_roots
        .iter()
        .filter(|tracked_root| {
            focused_thread_id
                .map(|focused| tracked_root.pty.thread_id == focused)
                .unwrap_or(true)
        })
        .map(|tracked_root| {
            let aggregate = aggregate_set(samples, &tracked_root.pids, cpu_count);
            ProcessMetrics {
                thread_id: tracked_root.pty.thread_id.clone(),
                process_name: tracked_root.root.name.clone(),
                pid: tracked_root.pty.pid,
                cpu_percent: aggregate.cpu_percent,
                memory_bytes: aggregate.memory_bytes,
            }
        })
        .collect::<Vec<_>>();

    let workspace_pids = if let Some(focused_thread_id) = focused_thread_id {
        valid_tracked_roots
            .iter()
            .filter(|tracked_root| tracked_root.pty.thread_id == focused_thread_id)
            .fold(HashSet::new(), |mut pids, tracked_root| {
                pids.extend(tracked_root.pids.iter().copied());
                pids
            })
    } else {
        let mut pids = descendants(samples, app_pid);
        for tracked_root in &valid_tracked_roots {
            pids.extend(tracked_root.pids.iter().copied());
        }
        pids
    };

    let mut processes = process_rows;
    processes.sort_by(|left, right| {
        left.thread_id
            .cmp(&right.thread_id)
            .then_with(|| left.pid.cmp(&right.pid))
    });

    MetricsSnapshot {
        sampled_at_ms: 0,
        total_memory_bytes: 0,
        used_memory_bytes: 0,
        memory_pressure_percent: 0.0,
        workspace: aggregate_set(samples, &workspace_pids, cpu_count),
        processes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn sample(
        pid: u32,
        parent: Option<u32>,
        start_time_unix_secs: u64,
        name: &str,
        cpu_percent: f32,
        memory_bytes: u64,
    ) -> ProcessSample {
        ProcessSample {
            pid,
            parent,
            start_time_unix_secs,
            name: name.to_string(),
            cpu_percent,
            memory_bytes,
        }
    }

    fn tracked(thread_id: &str, pid: u32, spawn_time_unix_secs: u64) -> TrackedPty {
        TrackedPty::new(thread_id, pid, spawn_time_unix_secs)
    }

    #[test]
    fn aggregate_samples_builds_workspace_and_focus_views() {
        let samples = vec![
            sample(10, None, 100, "app", 40.0, 100),
            sample(20, Some(10), 100, "pty-a", 20.0, 200),
            sample(21, Some(20), 100, "child-a", 80.0, 300),
            sample(30, Some(10), 100, "pty-b", 60.0, 400),
        ];
        let tracked = vec![tracked("b", 30, 100), tracked("a", 20, 100)];

        let workspace = aggregate_samples(&samples, 10, &tracked, None, 4);

        assert_eq!(workspace.sampled_at_ms, 0);
        assert_eq!(workspace.total_memory_bytes, 0);
        assert_eq!(workspace.used_memory_bytes, 0);
        assert_eq!(workspace.memory_pressure_percent, 0.0);
        assert_eq!(workspace.workspace.memory_bytes, 1_000);
        assert!((workspace.workspace.cpu_percent - 50.0).abs() < f32::EPSILON);
        assert_eq!(workspace.processes.len(), 2);
        assert_eq!(workspace.processes[0].thread_id, "a");
        assert_eq!(workspace.processes[0].memory_bytes, 500);
        assert_eq!(workspace.processes[1].thread_id, "b");

        let focused = aggregate_samples(&samples, 10, &tracked, Some("a"), 4);

        assert_eq!(focused.workspace.memory_bytes, 500);
        assert!((focused.workspace.cpu_percent - 25.0).abs() < f32::EPSILON);
        assert_eq!(focused.processes.len(), 1);
        assert_eq!(focused.processes[0].thread_id, "a");
    }

    #[test]
    fn aggregate_samples_omits_missing_tracked_roots() {
        let samples = vec![
            sample(10, None, 100, "app", 40.0, 100),
            sample(20, Some(10), 100, "pty-a", 20.0, 200),
        ];
        let tracked = vec![tracked("missing", 999, 100), tracked("a", 20, 100)];

        let snapshot = aggregate_samples(&samples, 10, &tracked, None, 4);

        assert_eq!(snapshot.processes.len(), 1);
        assert_eq!(snapshot.processes[0].thread_id, "a");
    }

    #[test]
    fn descendants_returns_root_and_descendants_recursively() {
        let samples = vec![
            sample(1, None, 100, "root", 0.0, 0),
            sample(2, Some(1), 100, "child", 0.0, 0),
            sample(3, Some(2), 100, "grandchild", 0.0, 0),
            sample(4, Some(1), 100, "sibling", 0.0, 0),
        ];

        let result = descendants(&samples, 1);

        assert_eq!(result, HashSet::from([1, 2, 3, 4]));
    }

    #[test]
    fn aggregate_set_uses_minimum_cpu_divisor_of_one() {
        let samples = vec![sample(7, None, 100, "proc", 12.5, 64)];
        let pids = HashSet::from([7]);

        let aggregate = aggregate_set(&samples, &pids, 0);

        assert_eq!(
            aggregate,
            AggregateMetrics {
                cpu_percent: 12.5,
                memory_bytes: 64,
            }
        );
    }

    #[test]
    fn aggregate_samples_omits_stale_pid_reuse_when_spawn_time_mismatches() {
        let samples = vec![
            sample(10, None, 100, "app", 40.0, 100),
            sample(20, None, 105, "reused-pid", 20.0, 200),
        ];
        let tracked = vec![tracked("stale", 20, 100)];

        let snapshot = aggregate_samples(&samples, 10, &tracked, Some("stale"), 4);

        assert!(snapshot.processes.is_empty());
        assert_eq!(snapshot.workspace, AggregateMetrics::default());
    }

    #[test]
    fn aggregate_samples_unions_all_focused_roots_with_same_thread_id() {
        let samples = vec![
            sample(10, None, 100, "app", 20.0, 100),
            sample(20, Some(10), 100, "pty-a-1", 40.0, 200),
            sample(21, Some(20), 100, "pty-a-1-child", 20.0, 100),
            sample(30, Some(10), 100, "pty-a-2", 80.0, 300),
            sample(31, Some(30), 100, "pty-a-2-child", 20.0, 400),
        ];
        let tracked = vec![tracked("a", 20, 100), tracked("a", 30, 100)];

        let snapshot = aggregate_samples(&samples, 10, &tracked, Some("a"), 4);

        assert_eq!(snapshot.processes.len(), 2);
        assert_eq!(snapshot.processes[0].pid, 20);
        assert_eq!(snapshot.processes[1].pid, 30);
        assert_eq!(snapshot.workspace.memory_bytes, 1_000);
        assert!((snapshot.workspace.cpu_percent - 40.0).abs() < f32::EPSILON);
    }

    #[test]
    fn aggregate_samples_keeps_tracked_root_within_spawn_time_tolerance() {
        let samples = vec![
            sample(10, None, 100, "app", 20.0, 100),
            sample(20, Some(10), 101, "pty-a", 40.0, 200),
        ];
        let tracked = vec![tracked("a", 20, 100)];

        let snapshot = aggregate_samples(&samples, 10, &tracked, Some("a"), 4);

        assert_eq!(snapshot.processes.len(), 1);
        assert_eq!(snapshot.processes[0].thread_id, "a");
    }

    #[test]
    fn aggregate_samples_omits_tracked_root_outside_spawn_time_tolerance() {
        let samples = vec![
            sample(10, None, 100, "app", 20.0, 100),
            sample(20, Some(10), 102, "pty-a", 40.0, 200),
        ];
        let tracked = vec![tracked("a", 20, 100)];

        let snapshot = aggregate_samples(&samples, 10, &tracked, Some("a"), 4);

        assert!(snapshot.processes.is_empty());
        assert_eq!(snapshot.workspace, AggregateMetrics::default());
    }

    #[test]
    fn remaining_cpu_refresh_wait_returns_zero_without_prior_refresh() {
        let now = Instant::now();

        assert_eq!(
            remaining_cpu_refresh_wait(None, now, Duration::from_millis(200)),
            Duration::ZERO
        );
    }

    #[test]
    fn remaining_cpu_refresh_wait_returns_remaining_interval() {
        let now = Instant::now();
        let last_refresh_at = now.checked_sub(Duration::from_millis(50)).unwrap();

        assert_eq!(
            remaining_cpu_refresh_wait(Some(last_refresh_at), now, Duration::from_millis(200),),
            Duration::from_millis(150)
        );
    }

    #[test]
    fn remaining_cpu_refresh_wait_returns_zero_after_minimum_interval() {
        let now = Instant::now();
        let last_refresh_at = now.checked_sub(Duration::from_millis(250)).unwrap();

        assert_eq!(
            remaining_cpu_refresh_wait(Some(last_refresh_at), now, Duration::from_millis(200),),
            Duration::ZERO
        );
    }
}

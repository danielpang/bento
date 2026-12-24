//! The reader with a file in it, for the scenes.

use super::{FileRead, Load, Msg, Reading};
use crate::state::State;

const ASKED: &str = "apps/server/src/infra-failures.ts";

const TEXT: &str = r#"import { SANDBOX_UNAVAILABLE_MESSAGE } from "./orchestrator/sandbox-driver.js";

/**
 * Failures that are the sandbox's and not the work's. A swarm run that
 * died of one is started again without the planner hearing about it.
 */
export interface InfraFailureRule {
  /** Shown in analytics. */
  name: string;
  matches(error: string): boolean;
}

const startsWith = (prefix: string) => (error: string) => error.startsWith(prefix);

export const SANDBOX_STALLED_AGENT_PREFIX = "The sandbox stopped answering before the agent said anything";
export const SANDBOX_STOPPED_AGENT_PREFIX = "The sandbox stopped while the agent was working";

export const INFRA_FAILURE_RULES: InfraFailureRule[] = [
  { name: "sandbox_unavailable", matches: startsWith(SANDBOX_UNAVAILABLE_MESSAGE) },
  { name: "sandbox_stalled", matches: startsWith(SANDBOX_STALLED_AGENT_PREFIX) },
  { name: "sandbox_stopped", matches: startsWith(SANDBOX_STOPPED_AGENT_PREFIX) },
  { name: "exec_stream_dropped", matches: (error) => /exec stream (closed|dropped)/i.test(error) },
];

/** How many times the coordinator starts a run again before the planner is told. */
export const MAX_SANDBOX_RESTARTS = 3;

export function infraFailure(error: string | null): InfraFailureRule | null {
  if (!error) return null;
  return INFRA_FAILURE_RULES.find((rule) => rule.matches(error)) ?? null;
}

export function restartsLeft(restarts: number): number {
  return Math.max(0, MAX_SANDBOX_RESTARTS - restarts);
}
"#;

fn asked(s: &mut State) {
    let feature = crate::pages::sessions::showing(s).open.as_ref().map(|o| o.feature.clone()).unwrap_or_default();
    s.reader.show(Reading::File(FileRead { feature, asked: ASKED.into(), line: Some(26), load: Load::Loading }));
}

pub fn file(s: &mut State) {
    asked(s);
    let Some(Reading::File(read)) = &s.reader.shown else { return };
    let found = bento_client::CardFile { repository: "bento".into(), path: ASKED.into(), text: TEXT.into(), host_path: Some(format!("/tmp/{ASKED}")) };
    super::apply(s, Msg::File { feature: read.feature.clone(), asked: ASKED.into(), result: Ok(found) });
}

/// A file long enough that the line asked for is far below the first screen.
pub fn long_file(s: &mut State) {
    asked(s);
    let Some(Reading::File(read)) = s.reader.shown.as_mut() else { return };
    read.line = Some(180);
    let feature = read.feature.clone();
    let text: String = (1..=400).map(|n| if n == 180 { "export const MAX_SANDBOX_RESTARTS = 3;\n".to_owned() } else { format!("export const rule{n} = startsWith(\"prefix {n}\");\n") }).collect();
    let found = bento_client::CardFile { repository: "bento".into(), path: ASKED.into(), text, host_path: None };
    super::apply(s, Msg::File { feature, asked: ASKED.into(), result: Ok(found) });
}

pub fn missing(s: &mut State) {
    asked(s);
    if let Some(Reading::File(read)) = s.reader.shown.as_mut() {
        read.load = Load::Missing;
    }
}

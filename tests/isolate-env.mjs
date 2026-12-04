// Preloaded by `npm test` (`node --import`) before any test file runs.
//
// The OTLP exporter reads its target from the environment, and a developer who
// has metrics set up keeps PI_OTEL_ENABLE and PI_OTEL_EXPORTER_OTLP_ENDPOINT in
// the shell. Every test that finishes a tracked job then pushed a real export,
// with the real bearer token, to the developer's collector — one full run sent
// 34 of them — and the otel tests that bring their own collector lost to
// PI_OTEL_EXPORTER_OTLP_ENDPOINT, which outranks the standard OTEL_* they set.
// Clearing the variables here, in the runner process, reaches every test file:
// each runs in a child that inherits this environment. Tests that want the
// exporter on set it themselves.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("PI_OTEL_") || key.startsWith("OTEL_EXPORTER")) delete process.env[key];
}

// The work store is process-global on purpose — two harnesses read one
// directory — which is exactly why a test run must not inherit the developer's.
// With PI_COMPANION_WORK_ID (or a session binding) in the shell, every test that
// creates a job record appended its fake job ids to the owner's real work
// records. The store itself is pointed at a fixture by the tests that use it;
// here the inheritance is cut before anything reads it.
for (const key of ["PI_COMPANION_WORK_ID", "PI_COMPANION_SESSION_ID", "PI_COMPANION_HARNESS", "WORK_CONTEXT_DIR"]) {
  delete process.env[key];
}

// The personal config moved to `$XDG_CONFIG_HOME/pia/config.json`, and a test
// that isolates HOME by itself would still read the developer's real fleet when
// the shell exports XDG_CONFIG_HOME. Clearing it here makes the HOME a test sets
// the whole answer; tests that exercise the XDG path set it themselves.
delete process.env.XDG_CONFIG_HOME;

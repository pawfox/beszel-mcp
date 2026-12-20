import { ToolError } from "./errors.js";

/**
 * Alert types Beszel can store in its `alerts` collection.
 *
 * Source of truth (henrygd/beszel):
 * - names: select field `name` in internal/migrations/0_collections_snapshot_0_20_0.go
 *   plus NetworkMonitorCert from internal/migrations/1791926360_network_monitor_cert_alert.go,
 *   Inodes from 1791955800_alerts_inodes.go and Reboot from 1797606010_alerts_reboot.go
 * - semantics and units: internal/alerts/alerts_system.go (HandleSystemAlerts),
 *   internal/alerts/alerts_status.go, internal/site/src/lib/alerts.ts (alertInfo)
 * - network monitor thresholds: internal/alerts/alerts_network_monitors.go
 */

interface AlertTypeInfo {
  /** What the alert watches, shown in the tool description. */
  summary: string;
  /** Unit of `value`, empty when the alert has no threshold. */
  unit: string;
  /** false: Beszel ignores `value` (binary alert). */
  hasThreshold: boolean;
  /** false: Beszel ignores `min` (the alert fires on first observation). */
  hasDuration: boolean;
  /** Lowest allowed threshold. */
  low?: number;
  /** Whether `low` itself is allowed. */
  lowInclusive?: boolean;
  /** Highest allowed threshold. */
  high?: number;
  integerValue?: boolean;
}

export const ALERT_TYPES = {
  Status: {
    summary: "system goes down (no value; min = minutes down before alerting)",
    unit: "",
    hasThreshold: false,
    hasDuration: true,
  },
  CPU: {
    summary: "CPU usage above value percent",
    unit: "%",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 100,
  },
  CPUIOWait: {
    summary: "CPU I/O wait above value percent",
    unit: "%",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 100,
  },
  CPUSteal: {
    summary: "CPU steal time above value percent",
    unit: "%",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 100,
  },
  Memory: {
    summary: "memory usage above value percent",
    unit: "%",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 100,
  },
  Disk: {
    summary: "usage of any disk above value percent",
    unit: "%",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 100,
  },
  Inodes: {
    summary: "inode usage of any filesystem above value percent",
    unit: "%",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 100,
  },
  Bandwidth: {
    summary: "combined network up and down above value MB/s",
    unit: "MB/s",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 5120,
  },
  GPU: {
    summary: "GPU usage above value percent",
    unit: "%",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 100,
  },
  Temperature: {
    summary: "any temperature sensor above value degrees Celsius",
    unit: "°C",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 200,
  },
  LoadAvg1: {
    summary: "1 minute load average above value",
    unit: "",
    hasThreshold: true,
    hasDuration: true,
    low: 0.1,
    lowInclusive: true,
    high: 1000,
  },
  LoadAvg5: {
    summary: "5 minute load average above value",
    unit: "",
    hasThreshold: true,
    hasDuration: true,
    low: 0.1,
    lowInclusive: true,
    high: 1000,
  },
  LoadAvg15: {
    summary: "15 minute load average above value",
    unit: "",
    hasThreshold: true,
    hasDuration: true,
    low: 0.1,
    lowInclusive: true,
    high: 1000,
  },
  Battery: {
    summary: "battery charge BELOW value percent (inverted)",
    unit: "%",
    hasThreshold: true,
    hasDuration: true,
    low: 0,
    high: 100,
  },
  ContainerHealth: {
    summary: "a container health check reports unhealthy (no value)",
    unit: "",
    hasThreshold: false,
    hasDuration: true,
  },
  SystemdFailed: {
    summary: "a systemd service enters the failed state (no value, no min)",
    unit: "",
    hasThreshold: false,
    hasDuration: false,
  },
  NetworkMonitorLoss: {
    summary: "network monitor packet loss above value percent (no min)",
    unit: "%",
    hasThreshold: true,
    hasDuration: false,
    low: 0,
    lowInclusive: true,
    high: 99.9,
  },
  NetworkMonitorCert: {
    summary:
      "HTTPS certificate expires within value days (whole days, no min)",
    unit: "days",
    hasThreshold: true,
    hasDuration: false,
    low: 1,
    lowInclusive: true,
    high: 365,
    integerValue: true,
  },
  Reboot: {
    summary: "the system restarts (no value, no min)",
    unit: "",
    hasThreshold: false,
    hasDuration: false,
  },
} as const satisfies Record<string, AlertTypeInfo>;

export type AlertName = keyof typeof ALERT_TYPES;

export const ALERT_NAMES = Object.keys(ALERT_TYPES) as [
  AlertName,
  ...AlertName[],
];

/** Same default the Beszel web UI uses for the duration of an alert. */
export const DEFAULT_MIN_MINUTES = 10;

export const MIN_MINUTES_RANGE = { low: 1, high: 60 } as const;

export function isAlertName(name: unknown): name is AlertName {
  return typeof name === "string" && Object.hasOwn(ALERT_TYPES, name);
}

function info(name: AlertName): AlertTypeInfo {
  return ALERT_TYPES[name];
}

function checkThreshold(name: AlertName, value: number): void {
  const t = info(name);
  if (!Number.isFinite(value)) {
    throw new ToolError(`value for ${name} must be a finite number.`);
  }
  const low = t.low ?? 0;
  const lowOk = t.lowInclusive ? value >= low : value > low;
  const high = t.high ?? Number.POSITIVE_INFINITY;
  if (!lowOk || value > high) {
    const lowText = t.lowInclusive ? `>= ${low}` : `> ${low}`;
    throw new ToolError(
      `value for ${name} must be ${lowText} and <= ${high}${t.unit ? ` ${t.unit}` : ""}.`,
    );
  }
  if (t.integerValue && !Number.isInteger(value)) {
    throw new ToolError(`value for ${name} must be a whole number.`);
  }
}

function checkMinutes(name: AlertName, min: number): void {
  if (
    !Number.isInteger(min) ||
    min < MIN_MINUTES_RANGE.low ||
    min > MIN_MINUTES_RANGE.high
  ) {
    throw new ToolError(
      `min for ${name} must be a whole number of minutes from ${MIN_MINUTES_RANGE.low} to ${MIN_MINUTES_RANGE.high}.`,
    );
  }
}

export interface AlertSettings {
  value: number;
  min: number;
}

/**
 * Validate `value` and `min` for one alert type and fill in what Beszel
 * expects for fields the type does not use (0). Fails closed: a missing
 * threshold is an error, and so is a field the type ignores.
 */
export function resolveAlertSettings(
  name: AlertName,
  value: number | undefined,
  min: number | undefined,
): AlertSettings {
  const t = info(name);

  let finalValue = 0;
  if (t.hasThreshold) {
    if (value === undefined) {
      throw new ToolError(
        `${name} needs a value (${t.summary}). Beszel has no default for it.`,
      );
    }
    checkThreshold(name, value);
    finalValue = value;
  } else if (value !== undefined) {
    throw new ToolError(
      `${name} has no threshold: omit value (Beszel ignores it for this alert type).`,
    );
  }

  let finalMin = 0;
  if (t.hasDuration) {
    finalMin = min ?? DEFAULT_MIN_MINUTES;
    checkMinutes(name, finalMin);
  } else if (min !== undefined) {
    throw new ToolError(
      `${name} has no duration: omit min (Beszel ignores it for this alert type).`,
    );
  }

  return { value: finalValue, min: finalMin };
}

/**
 * Validate a change to an existing alert. Only the fields that are passed are
 * checked against the alert type; the rest stay as stored.
 */
export function validateAlertUpdate(
  name: AlertName,
  value: number | undefined,
  min: number | undefined,
): void {
  const t = info(name);
  if (value !== undefined) {
    if (!t.hasThreshold) {
      throw new ToolError(
        `${name} has no threshold: value cannot be changed for this alert type.`,
      );
    }
    checkThreshold(name, value);
  }
  if (min !== undefined) {
    if (!t.hasDuration) {
      throw new ToolError(
        `${name} has no duration: min cannot be changed for this alert type.`,
      );
    }
    checkMinutes(name, min);
  }
}

/** One line per alert type for tool descriptions. */
export function describeAlertTypes(): string {
  return ALERT_NAMES.map((name) => `${name}: ${info(name).summary}`).join(
    "; ",
  );
}

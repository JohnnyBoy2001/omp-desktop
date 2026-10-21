/**
 * Composer quota meter: the active model's subscription windows (5h, 1d, 7d, mo) as used percents with reset
 * countdowns, the desktop twin of omp's status-line `usage` segment. Data: `useBridgeUsage` (bridge `usage` feed).
 */
import { Gauge } from "lucide-react";
import type { ReactNode } from "react";
import { memo, useEffect, useState } from "react";
import type { UsageInfo } from "../host";

/** Display order and policy per window, as in omp's segment: monthly floors, short windows reset in minutes. */
const WINDOWS = [
	{ key: "fiveHour", label: "5h", name: "5-hour", resetUnit: "m", floor: false },
	{ key: "daily", label: "1d", name: "Daily", resetUnit: "m", floor: false },
	{ key: "sevenDay", label: "7d", name: "Weekly", resetUnit: "h", floor: false },
	{ key: "monthly", label: "mo", name: "Monthly", resetUnit: "h", floor: true },
] as const;

/** Countdown repaint cadence; the bridge pushes only when the quota itself changes. */
const TICK_MS = 30_000;

/** omp's `formatUsageReset`: `2h 13m` for short windows, `3d 4h` for long ones. */
export function formatReset(ms: number, unit: "m" | "h"): string {
	if (unit === "m") {
		const minutes = Math.max(0, Math.round(ms / 60_000));
		if (minutes < 60) return `${minutes}m`;
		const rest = minutes % 60;
		return rest > 0 ? `${Math.floor(minutes / 60)}h ${rest}m` : `${minutes / 60}h`;
	}
	const hours = Math.max(0, Math.round(ms / 3_600_000));
	if (hours < 24) return `${hours}h`;
	const rest = hours % 24;
	return rest > 0 ? `${Math.floor(hours / 24)}d ${rest}h` : `${hours / 24}d`;
}

export const UsageMeter = memo(function UsageMeter({ usage }: { usage: UsageInfo }): ReactNode {
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = window.setInterval(() => setTick(tick => tick + 1), TICK_MS);
		return () => window.clearInterval(timer);
	}, []);

	const now = Date.now();
	const shown = WINDOWS.flatMap(spec => {
		const quota = usage[spec.key];
		if (!quota) return [];
		const whole = spec.floor ? Math.floor(quota.percent) : Math.round(quota.percent);
		const reset = quota.resetsAt === null ? null : formatReset(quota.resetsAt - now, spec.resetUnit);
		return [{ spec, quota, whole, reset }];
	});
	if (shown.length === 0) return null;

	const title = [
		`${usage.provider ?? "Provider"}${usage.tier ? ` · ${usage.tier}` : ""} subscription usage`,
		...shown.map(
			({ spec, quota, whole, reset }) =>
				`${spec.name}: ${whole}% used` +
				(reset !== null && quota.resetsAt !== null
					? ` · resets in ${reset} (${new Date(quota.resetsAt).toLocaleString()})`
					: ""),
		),
		...(usage.fetchedAt === null
			? []
			: [now - usage.fetchedAt < 60_000 ? "Updated just now" : `Updated ${formatReset(now - usage.fetchedAt, "m")} ago`]),
	].join("\n");

	return (
		<span className="sv-usage" title={title} aria-label={title}>
			<Gauge size={13} aria-hidden />
			{usage.tier && <span className="sv-usage-tier">{usage.tier}</span>}
			{shown.map(({ spec, quota, whole, reset }) => (
				<span key={spec.key} className="sv-usage-win">
					{spec.label}{" "}
					<span
						className={
							quota.percent >= 80 ? "sv-usage-pct--danger" : quota.percent >= 50 ? "sv-usage-pct--warn" : undefined
						}
					>
						{whole}%
					</span>
					{reset !== null && <span className="sv-usage-reset"> ({reset})</span>}
				</span>
			))}
		</span>
	);
});

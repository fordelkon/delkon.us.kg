import { siteConfig } from "@/site.config";

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

/** Formats dates as tabular numeric receipt stamps (YYYY-MM-DD, MM-DD, or YYYY-MM-DD HH:mm). */
export function getFormattedDate(
	date: Date | undefined,
	options?: Intl.DateTimeFormatOptions,
): string {
	if (date === undefined || Number.isNaN(date.getTime())) {
		return "Invalid Date";
	}

	const resolved: Intl.DateTimeFormatOptions = {
		...siteConfig.date.options,
		...options,
	};

	const month = pad2(date.getMonth() + 1);
	const day = pad2(date.getDate());

	const datePart =
		resolved.year === undefined ? `${month}-${day}` : `${date.getFullYear()}-${month}-${day}`;

	if (resolved.hour !== undefined || resolved.minute !== undefined) {
		const hours = pad2(date.getHours());
		const minutes = pad2(date.getMinutes());

		return `${datePart} ${hours}:${minutes}`;
	}

	return datePart;
}

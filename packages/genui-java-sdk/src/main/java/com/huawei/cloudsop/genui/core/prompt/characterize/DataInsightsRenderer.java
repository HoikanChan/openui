/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import java.math.BigDecimal;
import java.time.Clock;
import java.time.Duration;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;

/**
 * Renders extracted full-dataset {@link DataValueRange} entries into a compact prompt block
 * accompanied by concise summarization rules.
 *
 * <p>Returns {@code null} when no ranges are available so callers omit the block completely and
 * preserve byte-identical prompts for trivial or non-range payloads.
 *
 * @since 2026
 */
public final class DataInsightsRenderer {
    private static final long SECONDS_PER_MINUTE = 60L;
    private static final long SECONDS_PER_HOUR = 3600L;
    private static final long SECONDS_PER_DAY = 86_400L;

    private DataInsightsRenderer() {}

    /**
     * Renders the extracted value ranges into a Markdown-style section suitable for inclusion in
     * {@code ## Data Model}, assuming the JSON payload was not downsampled.
     *
     * @param ranges extracted value ranges; empty or {@code null} yields {@code null}
     * @param clock reference clock used for the UTC reference date when temporal ranges exist;
     *     {@code null} defaults to {@link Clock#systemUTC()}
     * @return rendered block text, or {@code null} when there are no ranges to display
     */
    public static String render(List<DataValueRange> ranges, Clock clock) {
        return render(ranges, clock, false);
    }

    /**
     * Renders the extracted value ranges into a Markdown-style section suitable for inclusion in
     * {@code ## Data Model}.
     *
     * @param ranges extracted value ranges; empty or {@code null} yields {@code null}
     * @param clock reference clock used for the UTC reference date when temporal ranges exist;
     *     {@code null} defaults to {@link Clock#systemUTC()}
     * @param jsonSampled {@code true} when the JSON block above was downsampled/characterized
     *     (emits the truncation warning), {@code false} when the full raw JSON is shown
     * @return rendered block text, or {@code null} when there are no ranges to display
     */
    public static String render(List<DataValueRange> ranges, Clock clock, boolean jsonSampled) {
        if (ranges == null || ranges.isEmpty()) {
            return null;
        }
        Clock effectiveClock = clock == null ? Clock.systemUTC() : clock;
        boolean hasTime = false;
        boolean hasFormatDateTime = false;
        boolean hasNumeric = false;
        for (DataValueRange range : ranges) {
            if (range instanceof DataValueRange.TimeRange time) {
                hasTime = true;
                if (time.kind().requiresFormatDate()) {
                    hasFormatDateTime = true;
                }
            } else if (range instanceof DataValueRange.NumericRange) {
                hasNumeric = true;
            }
        }

        List<String> lines = new ArrayList<>();
        if (hasTime) {
            LocalDate refDate = effectiveClock.instant().atZone(ZoneOffset.UTC).toLocalDate();
            lines.add("Data value ranges (full dataset, reference date UTC: " + refDate + "):");
        } else {
            lines.add("Data value ranges (full dataset):");
        }

        for (DataValueRange range : ranges) {
            lines.add(renderEntry(range));
        }

        appendRules(lines, hasTime, hasFormatDateTime, hasNumeric, jsonSampled);
        return String.join("\n", lines);
    }

    private static String renderEntry(DataValueRange range) {
        return switch (range) {
            case DataValueRange.TimeRange time -> renderTimeRange(time);
            case DataValueRange.NumericRange num -> renderNumericRange(num);
            case DataValueRange.EnumRange en -> renderEnumRange(en);
        };
    }

    private static String renderTimeRange(DataValueRange.TimeRange time) {
        if (time.singleValue()) {
            return renderSingleTime(time);
        }
        StringBuilder out = new StringBuilder();
        String label = time.kind().requiresFormatDate() ? "time" : "date";
        out.append("- `")
                .append(time.path())
                .append("` (")
                .append(label)
                .append(", n=")
                .append(time.count())
                .append("): ");
        if (time.minInstant().equals(time.maxInstant())) {
            out.append('`').append(formatRawLiteral(time.minRaw())).append('`');
            if (time.kind().requiresFormatDate()) {
                out.append(" (UTC ref: ").append(time.minInstant()).append(')');
            }
            return out.toString();
        }
        out.append('`')
                .append(formatRawLiteral(time.minRaw()))
                .append("` .. `")
                .append(formatRawLiteral(time.maxRaw()))
                .append('`');

        Duration span = Duration.between(time.minInstant(), time.maxInstant());
        String spanText = formatSpan(span);
        if (time.kind().requiresFormatDate()) {
            out.append(" (UTC ref: ")
                    .append(time.minInstant())
                    .append(" .. ")
                    .append(time.maxInstant())
                    .append(", span ")
                    .append(spanText)
                    .append(')');
        } else {
            out.append(" (span ").append(spanText).append(')');
        }
        return out.toString();
    }

    private static String renderSingleTime(DataValueRange.TimeRange time) {
        StringBuilder out = new StringBuilder();
        String label = time.kind().requiresFormatDate() ? "time" : "date";
        out.append("- `")
                .append(time.path())
                .append("` (")
                .append(label)
                .append("): `")
                .append(formatRawLiteral(time.minRaw()))
                .append('`');
        if (time.kind().requiresFormatDate()) {
            out.append(" (UTC ref: ").append(time.minInstant()).append(')');
        }
        return out.toString();
    }

    private static String renderNumericRange(DataValueRange.NumericRange num) {
        return "- `"
                + num.path()
                + "` (number, n="
                + num.count()
                + "): `"
                + formatNumber(num.min())
                + "` .. `"
                + formatNumber(num.max())
                + "`";
    }

    private static String renderEnumRange(DataValueRange.EnumRange en) {
        StringBuilder out = new StringBuilder();
        out.append("- `").append(en.path()).append("` (enum): ");
        for (int i = 0; i < en.values().size(); i++) {
            if (i > 0) {
                out.append(", ");
            }
            out.append('"').append(escapeQuotes(en.values().get(i))).append('"');
        }
        return out.toString();
    }

    private static void appendRules(
            List<String> lines,
            boolean hasTime,
            boolean hasFormatDateTime,
            boolean hasNumeric,
            boolean jsonSampled) {
        List<String> ruleLines = new ArrayList<>();
        if (jsonSampled) {
            ruleLines.add(
                    hasNumeric
                            ? "- Sample JSON above may be truncated; use the full-dataset ranges"
                                    + " above (citing numeric ranges in summary text is allowed)."
                            : "- Sample JSON above may be truncated; use the full-dataset ranges"
                                    + " above instead of guessing from sample rows.");
        } else if (hasNumeric) {
            ruleLines.add("- Citing the numeric ranges above in summary text is allowed.");
        }
        if (hasFormatDateTime) {
            ruleLines.add(
                    "- For epoch/zoned timestamps, NEVER copy the UTC reference text into UI"
                            + " output — render the raw timestamps above via"
                            + " `@FormatDate(<rawTs>, \"dateTime\")` (e.g."
                            + " `@FormatDate(1710000000000, \"dateTime\") + \" ~ \" +"
                            + " @FormatDate(1710259200000, \"dateTime\")`). Passing these raw"
                            + " timestamp literals to `@FormatDate(...)` is explicitly allowed.");
        }
        if (hasTime) {
            ruleLines.add(
                    "- Compare the data dates against the reference date above; do NOT describe"
                            + " past dates as \"recent\" or \"last N days\" (\"最近 N 天 / 近期\").");
        }
        if (!ruleLines.isEmpty()) {
            lines.add("");
            lines.add("Rules for summarizing data:");
            lines.addAll(ruleLines);
        }
    }

    private static String formatSpan(Duration span) {
        long totalSeconds = Math.max(0L, span.getSeconds());
        if (totalSeconds < SECONDS_PER_MINUTE) {
            return totalSeconds + "s";
        }
        if (totalSeconds < SECONDS_PER_HOUR) {
            return (totalSeconds / SECONDS_PER_MINUTE) + "m";
        }
        if (totalSeconds < SECONDS_PER_DAY) {
            long hours = totalSeconds / SECONDS_PER_HOUR;
            long mins = (totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE;
            return mins == 0L ? hours + "h" : hours + "h " + mins + "m";
        }
        long days = totalSeconds / SECONDS_PER_DAY;
        long hours = (totalSeconds % SECONDS_PER_DAY) / SECONDS_PER_HOUR;
        return hours == 0L ? days + "d" : days + "d " + hours + "h";
    }

    private static String formatRawLiteral(Object raw) {
        if (raw instanceof String s) {
            return "\"" + escapeQuotes(s) + "\"";
        }
        return String.valueOf(raw);
    }

    private static String formatNumber(Number value) {
        if (value instanceof Long || value instanceof Integer) {
            return value.toString();
        }
        if (value instanceof BigDecimal bd) {
            return bd.compareTo(BigDecimal.ZERO) == 0
                    ? "0"
                    : bd.stripTrailingZeros().toPlainString();
        }
        double d = value.doubleValue();
        if (!Double.isFinite(d)) {
            return Double.toString(d);
        }
        BigDecimal bd = BigDecimal.valueOf(d);
        return bd.compareTo(BigDecimal.ZERO) == 0 ? "0" : bd.stripTrailingZeros().toPlainString();
    }

    private static String escapeQuotes(String value) {
        return value.replace("\\", "\\\\").replace("\"", "\\\"");
    }
}

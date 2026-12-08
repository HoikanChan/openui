/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import java.math.BigDecimal;
import java.math.BigInteger;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * High-precision temporal parser and field-name classifier for full-dataset value-range insights.
 *
 * <p>Covers the four high-frequency formats: 13-digit epoch milliseconds, 10-digit epoch seconds,
 * timezone-aware ISO-8601 strings, and {@code YYYY-MM-DD} / {@code YYYY-MM-DD HH:mm:ss} strings.
 * Ambiguous formats (month-day without year, quarters, weekday names, natural language dates) are
 * deliberately rejected to avoid false positives.
 *
 * @since 2026
 */
final class TemporalParser {
    /** 2000-01-01T00:00:00Z in Unix seconds. */
    private static final long MIN_EPOCH_SECONDS = 946_684_800L;

    /** 2100-01-01T00:00:00Z in Unix seconds. */
    private static final long MAX_EPOCH_SECONDS = 4_102_444_800L;

    /** 2000-01-01T00:00:00Z in Unix milliseconds. */
    private static final long MIN_EPOCH_MILLIS = 946_684_800_000L;

    /** 2100-01-01T00:00:00Z in Unix milliseconds. */
    private static final long MAX_EPOCH_MILLIS = 4_102_444_800_000L;

    private static final int MIN_DATE_STRING_LEN = 10;
    private static final int MAX_DATE_STRING_LEN = 35;
    private static final int COMPACT_OFFSET_LEN = 5;
    private static final int OFFSET_COLON_FROM_END = 3;

    private static final Pattern LOCAL_DATE_PATTERN = Pattern.compile("^\\d{4}-\\d{2}-\\d{2}$");
    private static final Pattern ISO_ZONED_PATTERN =
            Pattern.compile(
                    "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?(Z|[+-]\\d{2}:?\\d{2})$");
    private static final Pattern LOCAL_DATE_TIME_PATTERN =
            Pattern.compile("^\\d{4}-\\d{2}-\\d{2}[ T]\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,9})?$");
    private static final DateTimeFormatter SPACE_DATE_TIME =
            DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    private static final Set<String> TIME_TOKENS =
            Set.of(
                    "time",
                    "times",
                    "ts",
                    "timestamp",
                    "timestamps",
                    "date",
                    "dates",
                    "datetime",
                    "datetimes",
                    "epoch",
                    "created",
                    "updated",
                    "modified",
                    "started",
                    "ended",
                    "occurred",
                    "reported",
                    "joined",
                    "expired",
                    "published",
                    "collected",
                    "sampled",
                    "synced",
                    "logged",
                    "resolved");

    private static final Set<String> TIME_SUFFIX_TOKENS = Set.of("at", "time", "date", "ts");

    private static final Set<String> NON_INSTANT_TOKENS =
            Set.of(
                    "duration",
                    "elapsed",
                    "timeout",
                    "interval",
                    "latency",
                    "delay",
                    "age",
                    "days",
                    "hours",
                    "minutes",
                    "seconds",
                    "millis",
                    "ms",
                    "count",
                    "cnt",
                    "rate",
                    "ratio",
                    "percent",
                    "avg",
                    "mean",
                    "sum",
                    "total");

    private static final Set<String> ID_TOKENS =
            Set.of("id", "uid", "uuid", "guid", "esn", "sn", "port", "pid", "tid", "seq", "code");

    private static final Set<String> ID_EXACT_NAMES = Set.of("index", "idx");

    private TemporalParser() {}

    /**
     * Parsed temporal instant paired with its original representation and detected encoding kind.
     *
     * @param instant normalized UTC instant used for ordering and span calculation
     * @param raw original JSON value preserved verbatim for prompt rendering
     * @param kind recognized temporal format
     * @since 2026
     */
    record ParsedTemporal(Instant instant, Object raw, TemporalKind kind) {}

    /**
     * Parses a numeric Unix timestamp (10-digit seconds or 13-digit milliseconds in 2000..2100).
     *
     * @param value candidate numeric value
     * @return parsed temporal instant, or {@code null} if outside valid epoch ranges or fractional
     */
    static ParsedTemporal parseEpoch(Number value) {
        Long whole = toExactLong(value);
        if (whole == null) {
            return null;
        }
        long epoch = whole;
        if (epoch >= MIN_EPOCH_MILLIS && epoch <= MAX_EPOCH_MILLIS) {
            return new ParsedTemporal(
                    Instant.ofEpochMilli(epoch), whole, TemporalKind.EPOCH_MILLIS);
        }
        if (epoch >= MIN_EPOCH_SECONDS && epoch <= MAX_EPOCH_SECONDS) {
            return new ParsedTemporal(
                    Instant.ofEpochSecond(epoch), whole, TemporalKind.EPOCH_SECONDS);
        }
        return null;
    }

    /**
     * Parses a self-describing temporal string (ISO-8601 with timezone, {@code YYYY-MM-DD}, or
     * {@code YYYY-MM-DD HH:mm:ss}).
     *
     * @param raw candidate string value
     * @return parsed temporal instant, or {@code null} when not a supported date/time format
     */
    static ParsedTemporal parseString(String raw) {
        if (raw == null) {
            return null;
        }
        int len = raw.length();
        if (len < MIN_DATE_STRING_LEN || len > MAX_DATE_STRING_LEN) {
            return null;
        }
        char first = raw.charAt(0);
        if (first < '0' || first > '9') {
            return null;
        }
        if (LOCAL_DATE_PATTERN.matcher(raw).matches()) {
            return parseLocalDate(raw);
        }
        if (ISO_ZONED_PATTERN.matcher(raw).matches()) {
            return parseIsoZoned(raw);
        }
        if (LOCAL_DATE_TIME_PATTERN.matcher(raw).matches()) {
            return parseLocalDateTime(raw);
        }
        return null;
    }

    /**
     * Checks whether a field name semantically indicates a point-in-time value.
     *
     * @param fieldName JSON object key
     * @return {@code true} if the key names a timestamp or date field and not a duration/metric
     */
    static boolean isTimeFieldName(String fieldName) {
        if (fieldName == null || fieldName.isBlank()) {
            return false;
        }
        if (fieldName.contains("时间") || fieldName.contains("日期") || fieldName.contains("时刻")) {
            return !fieldName.contains("时长") && !fieldName.contains("耗时");
        }
        List<String> tokens = splitTokens(fieldName);
        if (tokens.isEmpty()) {
            return false;
        }
        for (String token : tokens) {
            if (NON_INSTANT_TOKENS.contains(token)) {
                return false;
            }
        }
        String last = tokens.get(tokens.size() - 1);
        if (TIME_SUFFIX_TOKENS.contains(last)) {
            return true;
        }
        for (String token : tokens) {
            if (TIME_TOKENS.contains(token)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Checks whether a field name indicates an identifier or code column whose numeric range is
     * noise rather than a meaningful measurement.
     *
     * @param fieldName JSON object key
     * @return {@code true} when numeric min/max should be suppressed for this field
     */
    static boolean isIdFieldName(String fieldName) {
        if (fieldName == null || fieldName.isBlank()) {
            return false;
        }
        String lower = fieldName.toLowerCase(Locale.ROOT);
        if (ID_EXACT_NAMES.contains(lower)) {
            return true;
        }
        List<String> tokens = splitTokens(fieldName);
        if (tokens.isEmpty()) {
            return false;
        }
        String last = tokens.get(tokens.size() - 1);
        return ID_TOKENS.contains(last);
    }

    private static ParsedTemporal parseLocalDate(String raw) {
        try {
            LocalDate date = LocalDate.parse(raw);
            return new ParsedTemporal(
                    date.atStartOfDay(ZoneOffset.UTC).toInstant(), raw, TemporalKind.LOCAL_DATE);
        } catch (DateTimeParseException ignored) {
            return null;
        }
    }

    private static ParsedTemporal parseIsoZoned(String raw) {
        try {
            String normalized = normalizeOffset(raw);
            Instant instant = OffsetDateTime.parse(normalized).toInstant();
            return new ParsedTemporal(instant, raw, TemporalKind.ISO_ZONED);
        } catch (DateTimeParseException ignored) {
            return null;
        }
    }

    private static ParsedTemporal parseLocalDateTime(String raw) {
        try {
            LocalDateTime ldt =
                    raw.indexOf('T') >= 0
                            ? LocalDateTime.parse(raw)
                            : LocalDateTime.parse(
                                    raw.indexOf('.') >= 0 ? raw.replace(' ', 'T') : raw,
                                    raw.indexOf('.') >= 0
                                            ? DateTimeFormatter.ISO_LOCAL_DATE_TIME
                                            : SPACE_DATE_TIME);
            return new ParsedTemporal(
                    ldt.toInstant(ZoneOffset.UTC), raw, TemporalKind.LOCAL_DATE_TIME);
        } catch (DateTimeParseException ignored) {
            return null;
        }
    }

    private static String normalizeOffset(String raw) {
        int len = raw.length();
        if (len >= COMPACT_OFFSET_LEN) {
            char sign = raw.charAt(len - COMPACT_OFFSET_LEN);
            if ((sign == '+' || sign == '-') && raw.charAt(len - OFFSET_COLON_FROM_END) != ':') {
                return raw.substring(0, len - 2) + ":" + raw.substring(len - 2);
            }
        }
        return raw;
    }

    private static Long toExactLong(Number value) {
        if (value instanceof Long l) {
            return l;
        }
        if (value instanceof Integer i) {
            return i.longValue();
        }
        if (value instanceof BigInteger bi) {
            try {
                return bi.longValueExact();
            } catch (ArithmeticException ignored) {
                return null;
            }
        }
        if (value instanceof Double d) {
            if (!Double.isFinite(d)) {
                return null;
            }
            try {
                return BigDecimal.valueOf(d).longValueExact();
            } catch (ArithmeticException ignored) {
                return null;
            }
        }
        if (value instanceof BigDecimal bd) {
            try {
                return bd.longValueExact();
            } catch (ArithmeticException ignored) {
                return null;
            }
        }
        return null;
    }

    private static List<String> splitTokens(String key) {
        List<String> tokens = new ArrayList<>();
        StringBuilder current = new StringBuilder();
        for (int i = 0; i < key.length(); i++) {
            char c = key.charAt(i);
            if (!Character.isLetterOrDigit(c)) {
                flushToken(tokens, current);
                continue;
            }
            if (Character.isUpperCase(c) && !current.isEmpty()) {
                char prev = key.charAt(i - 1);
                if (Character.isLowerCase(prev) || Character.isDigit(prev)) {
                    flushToken(tokens, current);
                }
            }
            current.append(Character.toLowerCase(c));
        }
        flushToken(tokens, current);
        return tokens;
    }

    private static void flushToken(List<String> tokens, StringBuilder current) {
        if (!current.isEmpty()) {
            tokens.add(current.toString());
            current.setLength(0);
        }
    }
}

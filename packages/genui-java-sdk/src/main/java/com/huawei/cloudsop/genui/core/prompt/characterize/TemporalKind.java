/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

/**
 * Classifies recognized temporal encodings extracted from host data models.
 *
 * @since 2026
 */
public enum TemporalKind {
    /** 10-digit Unix timestamp in seconds (requires {@code @FormatDate} for user-timezone UI). */
    EPOCH_SECONDS(true),

    /** 13-digit Unix timestamp in milliseconds (requires {@code @FormatDate}). */
    EPOCH_MILLIS(true),

    /** ISO-8601 timestamp carrying explicit UTC ({@code Z}) or offset timezone. */
    ISO_ZONED(true),

    /** Calendar date string ({@code YYYY-MM-DD}) without timezone offset. */
    LOCAL_DATE(false),

    /** Timezone-naive date-time string ({@code YYYY-MM-DD HH:mm:ss} or {@code T}-separated). */
    LOCAL_DATE_TIME(false);

    private final boolean requiresFormatDate;

    TemporalKind(boolean requiresFormatDate) {
        this.requiresFormatDate = requiresFormatDate;
    }

    /**
     * Returns whether values of this kind should be formatted via {@code @FormatDate} so the
     * frontend renders them in the user's local timezone.
     *
     * @return {@code true} for epoch timestamps and timezone-aware ISO-8601 strings
     */
    public boolean requiresFormatDate() {
        return requiresFormatDate;
    }
}

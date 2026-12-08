/*
 * Copyright (c) Huawei Technologies Co., Ltd. 2026-2026. All rights reserved.
 */

package com.huawei.cloudsop.genui.core.prompt.characterize;

import java.time.Instant;
import java.util.List;

/**
 * Full-dataset value range extracted from a host data model for prompt summarization accuracy.
 *
 * @since 2026
 */
public sealed interface DataValueRange
        permits DataValueRange.TimeRange, DataValueRange.NumericRange, DataValueRange.EnumRange {

    /**
     * Dot/bracket path rooted at {@code data} locating this field or array column.
     *
     * @return path such as {@code data.metrics[].ts} or {@code data.points[][0]}
     */
    String path();

    /**
     * Time range (or single timestamp scalar) extracted from a temporal field or array column.
     *
     * @param path path rooted at {@code data}
     * @param count number of non-null temporal values observed
     * @param minRaw verbatim raw JSON value of the earliest timestamp
     * @param maxRaw verbatim raw JSON value of the latest timestamp
     * @param minInstant UTC instant corresponding to {@code minRaw}
     * @param maxInstant UTC instant corresponding to {@code maxRaw}
     * @param kind recognized temporal encoding kind
     * @param singleValue {@code true} when extracted from a single object scalar field
     * @since 2026
     */
    record TimeRange(
            String path,
            long count,
            Object minRaw,
            Object maxRaw,
            Instant minInstant,
            Instant maxInstant,
            TemporalKind kind,
            boolean singleValue)
            implements DataValueRange {}

    /**
     * Numeric min/max range extracted from a non-ID, non-constant numeric array column.
     *
     * @param path path rooted at {@code data}
     * @param count number of non-null numeric values observed
     * @param min minimum observed value
     * @param max maximum observed value
     * @since 2026
     */
    record NumericRange(String path, long count, Number min, Number max)
            implements DataValueRange {}

    /**
     * Complete lexicographically sorted enum domain extracted from a low-cardinality string column.
     *
     * @param path path rooted at {@code data}
     * @param count number of non-null string values observed
     * @param values sorted immutable list of distinct values
     * @since 2026
     */
    record EnumRange(String path, long count, List<String> values) implements DataValueRange {
        /** Defensively copies the distinct value list so this record is immutable. */
        public EnumRange {
            values = values == null ? List.of() : List.copyOf(values);
        }
    }
}
